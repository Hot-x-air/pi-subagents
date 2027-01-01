import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";

export type EvidenceLookup = {
	key: string;
	source: string;
	term: string;
};

export type EvidencePacketStatus = "ok" | "not-found" | "unreadable" | "ambiguous";

export type EvidencePacket = {
	key: string;
	source: string;
	term: string;
	status: EvidencePacketStatus;
	sha256: string | null;
	checkedAt: string;
	reused: boolean;
	excerpt: string;
	message?: string;
};

export type EvidenceCache = Map<string, EvidencePacket>;

export const MAX_EVIDENCE_BYTES = 256 * 1024;
export const MAX_EXCERPT_LINES = 9;
const BEFORE_LINES = 2;
const AFTER_LINES = 6;

export type PrefetchEvidenceOptions = {
	root: string;
	lookups: EvidenceLookup[];
	cache?: EvidenceCache;
	now?: () => Date;
};

function cacheKey(root: string, source: string, term: string): string {
	return JSON.stringify([root, source, term]);
}

function isInside(root: string, target: string): boolean {
	const relative = path.relative(root, target);
	if (relative.length === 0 || path.isAbsolute(relative)) return false;
	return relative !== ".." && !relative.startsWith(`..${path.sep}`);
}

function extractExcerpt(text: string, term: string): string {
	if (term.length === 0) return "";
	const lines = text.split(/\r?\n/);
	if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
	const matchIndex = lines.findIndex((line) => line.includes(term));
	if (matchIndex < 0) return "";
	const start = Math.max(0, matchIndex - BEFORE_LINES);
	const end = Math.min(lines.length - 1, matchIndex + AFTER_LINES);
	const excerptLines: string[] = [];
	for (let i = start; i <= end && excerptLines.length < MAX_EXCERPT_LINES; i++) {
		excerptLines.push(`${i + 1}: ${lines[i] ?? ""}`);
	}
	return excerptLines.join("\n");
}

function decodeUtf8(bytes: Buffer): string | null {
	try {
		return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
	} catch {
		return null;
	}
}

type BoundedRead = { ok: true; bytes: Buffer } | { ok: false; message: string };

async function readBoundedFile(target: string): Promise<BoundedRead> {
	let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
	try {
		// O_NOFOLLOW closes the final-component swap after realpath; the handle binds stat and reads to one object.
		handle = await fs.open(target, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
		const stat = await handle.stat();
		if (!stat.isFile()) return { ok: false, message: "source is not a regular file" };
		if (stat.size > MAX_EVIDENCE_BYTES) return { ok: false, message: "source exceeds the size limit" };
		const chunks: Buffer[] = [];
		let total = 0;
		while (true) {
			const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, MAX_EVIDENCE_BYTES + 1 - total));
			const { bytesRead } = await handle.read(chunk, 0, chunk.length, total);
			if (bytesRead === 0) break;
			total += bytesRead;
			if (total > MAX_EVIDENCE_BYTES) return { ok: false, message: "source exceeds the size limit" };
			chunks.push(chunk.subarray(0, bytesRead));
		}
		return { ok: true, bytes: Buffer.concat(chunks, total) };
	} catch {
		return { ok: false, message: "source is unreadable" };
	} finally {
		await handle?.close().catch(() => {});
	}
}

export async function prefetchEvidence(options: PrefetchEvidenceOptions): Promise<EvidencePacket[]> {
	const now = options.now ?? (() => new Date());
	const checkedAt = now().toISOString();
	const cache = options.cache;

	// Duplicate lookup keys with different targets are ambiguous.
	const targetsByKey = new Map<string, Set<string>>();
	for (const lookup of options.lookups) {
		const set = targetsByKey.get(lookup.key) ?? new Set<string>();
		set.add(JSON.stringify([lookup.source, lookup.term]));
		targetsByKey.set(lookup.key, set);
	}

	let rootReal: string | null = null;
	try {
		rootReal = await fs.realpath(options.root);
	} catch {
		rootReal = null;
	}

	const packets: EvidencePacket[] = [];
	for (const lookup of options.lookups) {
		const base = {
			key: lookup.key,
			source: lookup.source,
			term: lookup.term,
			checkedAt,
			reused: false,
		};
		const key = rootReal !== null ? cacheKey(rootReal, lookup.source, lookup.term) : "";

		if ((targetsByKey.get(lookup.key)?.size ?? 0) > 1) {
			packets.push({ ...base, status: "ambiguous", sha256: null, excerpt: "", message: "duplicate lookup key with different targets" });
			continue;
		}

		const unreadable = (message: string): EvidencePacket => {
			cache?.delete(key);
			return { ...base, status: "unreadable", sha256: null, excerpt: "", message };
		};

		if (rootReal === null) {
			packets.push(unreadable("root path is unreadable"));
			continue;
		}

		let target: string;
		try {
			target = await fs.realpath(path.resolve(rootReal, lookup.source));
		} catch {
			packets.push(unreadable("source not found"));
			continue;
		}
		if (!isInside(rootReal, target)) {
			packets.push(unreadable("source is outside the root"));
			continue;
		}

		const read = await readBoundedFile(target);
		if (!read.ok) {
			packets.push(unreadable(read.message));
			continue;
		}
		const bytes = read.bytes;
		const text = decodeUtf8(bytes);
		if (text === null) {
			packets.push(unreadable("source is not valid UTF-8"));
			continue;
		}

		const sha256 = createHash("sha256").update(bytes).digest("hex");
		const cached = cache?.get(key);
		if (cached && cached.status === "ok" && cached.source === lookup.source && cached.term === lookup.term && cached.sha256 === sha256) {
			packets.push({ ...cached, key: lookup.key, checkedAt, reused: true });
			continue;
		}

		const excerpt = extractExcerpt(text, lookup.term);
		if (excerpt === "") {
			cache?.delete(key);
			packets.push({ ...base, status: "not-found", sha256, excerpt: "" });
			continue;
		}
		const packet: EvidencePacket = { ...base, status: "ok", sha256, excerpt };
		cache?.set(key, packet);
		packets.push(packet);
	}

	return packets;
}
