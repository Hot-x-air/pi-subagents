import { createHash } from "node:crypto";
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
export const MAX_EXCERPT_LINES = 16;
const BEFORE_LINES = 2;
const AFTER_LINES = 12;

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
	return relative.length > 0 && !relative.startsWith("..") && !path.isAbsolute(relative);
}

function extractExcerpt(text: string, term: string): string {
	const lines = text.split(/\r?\n/);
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

		let bytes: Buffer;
		try {
			const stat = await fs.stat(target);
			if (!stat.isFile()) {
				packets.push(unreadable("source is not a regular file"));
				continue;
			}
			if (stat.size > MAX_EVIDENCE_BYTES) {
				packets.push(unreadable("source exceeds the size limit"));
				continue;
			}
			bytes = await fs.readFile(target);
		} catch {
			packets.push(unreadable("source is unreadable"));
			continue;
		}
		if (bytes.byteLength > MAX_EVIDENCE_BYTES) {
			packets.push(unreadable("source exceeds the size limit"));
			continue;
		}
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
