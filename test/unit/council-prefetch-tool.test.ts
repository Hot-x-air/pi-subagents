import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it } from "node:test";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Value } from "typebox/value";
import { registerCouncilPrefetchTool } from "../../src/extension/council-prefetch-tool.ts";
import { rareFronts } from "../../src/extension/rare-tools.ts";
import type { EvidencePacket } from "../../src/shared/evidence-prefetch.ts";
import { createTempDir, removeTempDir } from "../support/helpers.ts";

type Handler = (event: unknown, ctx?: unknown) => unknown;

function fakePi() {
	const tools = new Map<string, ToolDefinition>();
	const handlers = new Map<string, Handler[]>();
	const pi = {
		registerTool: (tool: ToolDefinition) => { tools.set(tool.name, tool); },
		on: (event: string, handler: Handler) => {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
		},
	};
	return {
		pi: pi as unknown as ExtensionAPI,
		tool: () => tools.get("subagent_prefetch")!,
		emit: (event: string) => { for (const handler of handlers.get(event) ?? []) handler({}); },
	};
}

function makeRoot(): { root: string; packageJson: string } {
	const root = createTempDir("pi-council-prefetch-tool-");
	const packageJson = `${JSON.stringify({ name: "fixture", version: "8.12.4" }, null, 2)}\n`;
	fs.writeFileSync(path.join(root, "package.json"), packageJson);
	fs.writeFileSync(path.join(root, "test.yml"), "services:\n  - name: native-nested-wait\n    native-nested-wait: 10\n");
	return { root, packageJson };
}

async function callTool(tool: ToolDefinition, cwd: string, lookups: Array<{ key: string; source: string; term: string }>) {
	const result = await tool.execute("call-1", { lookups }, undefined, undefined, { cwd } as never);
	const text = result.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n");
	const packets = (JSON.parse(text) as { packets: EvidencePacket[] }).packets;
	return { packets, details: result.details as { packets: EvidencePacket[] } };
}

const sha256Of = (bytes: string) => createHash("sha256").update(bytes).digest("hex");

describe("subagent_prefetch tool", () => {
	it("registers subagent_prefetch deferred in the existing subagents namespace", () => {
		const { pi, tool } = fakePi();
		registerCouncilPrefetchTool(pi);
		const registered = tool();
		assert.equal(registered.exposure, "deferred");
		assert.equal(registered.namespace?.name, "subagents");
		assert.equal(registered.namespace?.description, rareFronts(undefined)[0]?.namespace?.description);
		assert.equal(registered.annotations?.readOnlyHint, true);
		assert.equal(registered.annotations?.destructiveHint, false);
	});

	it("execute returns packets as JSON text and reuses the cache across calls", async () => {
		const { root, packageJson } = makeRoot();
		const { pi, tool } = fakePi();
		registerCouncilPrefetchTool(pi);
		const lookups = [{ key: "pkg", source: "package.json", term: "8.12.4" }];
		try {
			const first = await callTool(tool(), root, lookups);
			assert.deepEqual(first.details, { packets: first.packets });
			assert.equal(first.packets.length, 1);
			assert.equal(first.packets[0]?.status, "ok");
			assert.equal(first.packets[0]?.reused, false);
			assert.equal(first.packets[0]?.sha256, sha256Of(packageJson));
			assert.match(first.packets[0]?.excerpt ?? "", /8\.12\.4/);

			const second = await callTool(tool(), root, lookups);
			assert.equal(second.packets[0]?.reused, true);
			assert.equal(second.packets[0]?.sha256, first.packets[0]?.sha256);

			const changed = `${JSON.stringify({ name: "fixture", version: "8.12.4", extra: true }, null, 2)}\n`;
			fs.writeFileSync(path.join(root, "package.json"), changed);
			const third = await callTool(tool(), root, lookups);
			assert.equal(third.packets[0]?.reused, false);
			assert.equal(third.packets[0]?.sha256, sha256Of(changed));
			assert.notEqual(third.packets[0]?.sha256, first.packets[0]?.sha256);
		} finally {
			removeTempDir(root);
		}
	});

	it("session_start and session_shutdown clear cached packets", async () => {
		const { root } = makeRoot();
		const { pi, tool, emit } = fakePi();
		registerCouncilPrefetchTool(pi);
		const lookups = [{ key: "pkg", source: "package.json", term: "8.12.4" }];
		try {
			const first = await callTool(tool(), root, lookups);
			assert.equal(first.packets[0]?.reused, false);
			const cached = await callTool(tool(), root, lookups);
			assert.equal(cached.packets[0]?.reused, true);

			emit("session_start");
			const afterStart = await callTool(tool(), root, lookups);
			assert.equal(afterStart.packets[0]?.reused, false);
			const cachedAgain = await callTool(tool(), root, lookups);
			assert.equal(cachedAgain.packets[0]?.reused, true);

			emit("session_shutdown");
			const afterShutdown = await callTool(tool(), root, lookups);
			assert.equal(afterShutdown.packets[0]?.reused, false);
		} finally {
			removeTempDir(root);
		}
	});

	it("tool schema rejects empty lookups and extra fields", () => {
		const { pi, tool } = fakePi();
		registerCouncilPrefetchTool(pi);
		const schema = tool().parameters;
		const lookup = { key: "pkg", source: "package.json", term: "8.12.4" };
		assert.equal(Value.Check(schema, { lookups: [lookup] }), true);
		assert.equal(Value.Check(schema, { lookups: [] }), false);
		assert.equal(Value.Check(schema, { lookups: [lookup], extra: true }), false);
		assert.equal(Value.Check(schema, { lookups: [{ ...lookup, term: "" }] }), false);
		assert.equal(Value.Check(schema, { lookups: [{ ...lookup, extra: true }] }), false);
		assert.equal(Value.Check(schema, { lookups: [{ key: "pkg", source: "package.json" }] }), false);
		assert.equal(Value.Check(schema, { lookups: Array.from({ length: 9 }, (_, index) => ({ ...lookup, key: `k${index}` })) }), false);
	});
});
