import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it } from "node:test";
import {
	MAX_EVIDENCE_BYTES,
	MAX_EXCERPT_LINES,
	prefetchEvidence,
	type EvidenceCache,
} from "../../src/shared/evidence-prefetch.ts";
import { createTempDir, removeTempDir } from "../support/helpers.ts";

const now = () => new Date("2026-12-28T13:00:00Z");

function sha256Of(bytes: Buffer | string): string {
	return createHash("sha256").update(bytes).digest("hex");
}

function makeRoot(): { root: string; packageJson: string; testYml: string } {
	const root = createTempDir("pi-evidence-prefetch-");
	const packageJson = `${JSON.stringify({ name: "fixture", version: "8.12.4" }, null, 2)}\n`;
	const testYml = "services:\n  - name: native-nested-wait\n    native-nested-wait: 10\n";
	fs.writeFileSync(path.join(root, "package.json"), packageJson);
	fs.writeFileSync(path.join(root, "test.yml"), testYml);
	return { root, packageJson, testYml };
}

describe("prefetchEvidence", () => {
	it("live source returns ok packet with sha256 and bounded excerpt", async () => {
		const { root, packageJson } = makeRoot();
		try {
			const packets = await prefetchEvidence({
				root,
				lookups: [{ key: "pkg-version", source: "package.json", term: "8.12.4" }],
				now,
			});
			assert.equal(packets.length, 1);
			const packet = packets[0];
			assert.ok(packet);
			assert.equal(packet.status, "ok");
			assert.equal(packet.sha256, sha256Of(packageJson));
			assert.equal(packet.reused, false);
			assert.equal(packet.checkedAt, "2026-12-28T13:00:00.000Z");
			assert.ok(packet.excerpt.includes("8.12.4"));
			const lines = packet.excerpt.split("\n");
			assert.ok(lines.length <= MAX_EXCERPT_LINES);
			assert.match(lines[0] ?? "", /^\d+: /);
		} finally {
			removeTempDir(root);
		}
	});

	it("cached packet is reused only while live sha256 matches and changed file refreshes", async () => {
		const { root } = makeRoot();
		const cache: EvidenceCache = new Map();
		const lookups = [{ key: "pkg-version", source: "package.json", term: "8.12.4" }];
		try {
			const first = await prefetchEvidence({ root, lookups, cache, now });
			assert.equal(first[0]?.reused, false);
			assert.equal(first[0]?.status, "ok");

			const second = await prefetchEvidence({ root, lookups, cache, now });
			assert.equal(second[0]?.reused, true);
			assert.equal(second[0]?.sha256, first[0]?.sha256);
			assert.equal(second[0]?.excerpt, first[0]?.excerpt);

			const changed = `${JSON.stringify({ name: "fixture", version: "8.12.4", extra: true }, null, 2)}\n`;
			fs.writeFileSync(path.join(root, "package.json"), changed);
			const third = await prefetchEvidence({ root, lookups, cache, now });
			assert.equal(third[0]?.reused, false);
			assert.equal(third[0]?.status, "ok");
			assert.equal(third[0]?.sha256, sha256Of(changed));
			assert.notEqual(third[0]?.sha256, first[0]?.sha256);
		} finally {
			removeTempDir(root);
		}
	});

	it("duplicate lookup keys with different sources are ambiguous and never cached", async () => {
		const { root } = makeRoot();
		const cache: EvidenceCache = new Map();
		try {
			const packets = await prefetchEvidence({
				root,
				cache,
				now,
				lookups: [
					{ key: "dup", source: "package.json", term: "8.12.4" },
					{ key: "dup", source: "test.yml", term: "native-nested-wait" },
				],
			});
			assert.equal(packets.length, 2);
			for (const packet of packets) {
				assert.equal(packet.status, "ambiguous");
				assert.equal(packet.sha256, null);
				assert.equal(packet.excerpt, "");
				assert.equal(packet.reused, false);
			}
			assert.equal(cache.size, 0);
		} finally {
			removeTempDir(root);
		}
	});

	it("outside-root path, symlink escape, oversized and invalid UTF-8 sources are unreadable", async () => {
		const { root } = makeRoot();
		const outside = createTempDir("pi-evidence-outside-");
		try {
			const outsideFile = path.join(outside, "outside.txt");
			fs.writeFileSync(outsideFile, "outside secret\n");
			fs.symlinkSync(outsideFile, path.join(root, "escape.txt"));
			fs.writeFileSync(path.join(root, "oversized.txt"), Buffer.alloc(MAX_EVIDENCE_BYTES + 1, "a"));
			fs.writeFileSync(path.join(root, "invalid.bin"), Buffer.from([0xff, 0xfe, 0xfd]));
			const relativeOutside = path.relative(root, outsideFile);

			const packets = await prefetchEvidence({
				root,
				now,
				lookups: [
					{ key: "outside", source: relativeOutside, term: "secret" },
					{ key: "escape", source: "escape.txt", term: "secret" },
					{ key: "oversized", source: "oversized.txt", term: "aaa" },
					{ key: "invalid-utf8", source: "invalid.bin", term: "x" },
				],
			});
			for (const packet of packets) {
				assert.equal(packet.status, "unreadable", packet.key);
				assert.equal(packet.sha256, null, packet.key);
				assert.equal(packet.excerpt, "", packet.key);
				assert.equal(packet.reused, false, packet.key);
			}
		} finally {
			removeTempDir(root);
			removeTempDir(outside);
		}
	});

	it("missing term is not-found with live sha256 and empty excerpt", async () => {
		const { root, testYml } = makeRoot();
		try {
			const packets = await prefetchEvidence({
				root,
				now,
				lookups: [{ key: "missing", source: "test.yml", term: "no-such-term" }],
			});
			const packet = packets[0];
			assert.ok(packet);
			assert.equal(packet.status, "not-found");
			assert.equal(packet.sha256, sha256Of(testYml));
			assert.equal(packet.excerpt, "");
			assert.equal(packet.reused, false);
		} finally {
			removeTempDir(root);
		}
	});

	it("an unreadable file never returns a previously cached ok packet", async () => {
		const { root } = makeRoot();
		const cache: EvidenceCache = new Map();
		const lookups = [{ key: "pkg-version", source: "package.json", term: "8.12.4" }];
		try {
			const first = await prefetchEvidence({ root, lookups, cache, now });
			assert.equal(first[0]?.status, "ok");

			fs.rmSync(path.join(root, "package.json"));
			const second = await prefetchEvidence({ root, lookups, cache, now });
			const packet = second[0];
			assert.ok(packet);
			assert.equal(packet.status, "unreadable");
			assert.equal(packet.sha256, null);
			assert.equal(packet.excerpt, "");
			assert.equal(packet.reused, false);
			assert.equal(cache.size, 0);
		} finally {
			removeTempDir(root);
		}
	});

	it("the excerpt includes a value several lines below its key", async () => {
		const root = createTempDir("pi-evidence-prefetch-");
		// A structured file whose value sits six lines below the term match, as test.yml's
		// native-nested-wait job puts timeout-minutes after the strategy and runs-on keys.
		const text =
			"  native-nested-wait:\n" +
			"    strategy:\n" +
			"      matrix:\n" +
			"        os: [ubuntu-latest, windows-latest]\n" +
			"      fail-fast: false\n" +
			"    runs-on: x\n" +
			"    timeout-minutes: 10\n" +
			"    steps:\n" +
			"      - uses: y\n";
		fs.writeFileSync(path.join(root, "test.yml"), text);
		try {
			const packets = await prefetchEvidence({
				root,
				now,
				lookups: [{ key: "fact9", source: "test.yml", term: "native-nested-wait" }],
			});
			const packet = packets[0];
			assert.ok(packet);
			assert.equal(packet.status, "ok");
			assert.equal(packet.sha256, sha256Of(text));
			assert.match(packet.excerpt, /timeout-minutes: 10/);
			const lines = packet.excerpt.split("\n");
			assert.ok(lines.length <= MAX_EXCERPT_LINES);
		} finally {
			removeTempDir(root);
		}
	});

	it("keeps the excerpt to nine lines so trailing context does not bloat the packet", async () => {
		const root = createTempDir("pi-evidence-prefetch-");
		const text = [
			"# context line one",
			"# context line two",
			"  native-nested-wait:",
			"    strategy:",
			"      matrix:",
			"        os: [ubuntu-latest, windows-latest]",
			"      fail-fast: false",
			"    runs-on: x",
			"    timeout-minutes: 10",
			"    steps:",
			"      - uses: actions/checkout@v5",
			"      - uses: actions/setup-node@v5",
			"        with:",
			"          node-version: 24",
			"      - run: npm ci --ignore-scripts",
			"      - name: Install native Pi SDK",
			"        run: npm install --prefix /tmp/native-host",
			"      - name: Next step",
		].join("\n");
		fs.writeFileSync(path.join(root, "test.yml"), text);
		try {
			const packets = await prefetchEvidence({
				root,
				now,
				lookups: [{ key: "fact", source: "test.yml", term: "native-nested-wait" }],
			});
			const packet = packets[0];
			assert.ok(packet);
			assert.match(packet.excerpt, /timeout-minutes: 10/);
			assert.equal(packet.excerpt.split("\n").length, 9);
		} finally {
			removeTempDir(root);
		}
	});

	it("empty term is not-found", async () => {
		const { root } = makeRoot();
		try {
			const packets = await prefetchEvidence({
				root,
				now,
				lookups: [{ key: "empty", source: "package.json", term: "" }],
			});
			assert.equal(packets[0]?.status, "not-found");
			assert.equal(packets[0]?.excerpt, "");
		} finally {
			removeTempDir(root);
		}
	});

	it("a trailing newline does not add a numbered line past the file", async () => {
		const root = createTempDir("pi-evidence-prefetch-");
		fs.writeFileSync(path.join(root, "test.txt"), "first\nlast\n");
		try {
			const packets = await prefetchEvidence({
				root,
				now,
				lookups: [{ key: "eof", source: "test.txt", term: "last" }],
			});
			assert.equal(packets[0]?.status, "ok");
			assert.equal(packets[0]?.excerpt, "1: first\n2: last");
		} finally {
			removeTempDir(root);
		}
	});

	it("accepts in-root file names beginning with two dots", async () => {
		const root = createTempDir("pi-evidence-prefetch-");
		fs.writeFileSync(path.join(root, "..notes"), "needle here\n");
		try {
			const packets = await prefetchEvidence({
				root,
				now,
				lookups: [{ key: "dots", source: "..notes", term: "needle" }],
			});
			assert.equal(packets[0]?.status, "ok");
			assert.match(packets[0]?.excerpt ?? "", /needle here/);
		} finally {
			removeTempDir(root);
		}
	});
});
