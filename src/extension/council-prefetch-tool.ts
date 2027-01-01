import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { prefetchEvidence, type EvidenceCache, type EvidencePacket } from "../shared/evidence-prefetch.ts";

// Same namespace and description as the rare tools in rare-tools.ts; keep them in sync.
const SUBAGENTS_NAMESPACE = {
	name: "subagents",
	description: "pi-subagents: schedules, missions, worktrees and lanes, agent files, watchdog, panes, spawn budget, child commands",
};

const parameters = Type.Object({
	lookups: Type.Array(
		Type.Object({
			key: Type.String(),
			source: Type.String(),
			term: Type.String({ minLength: 1 }),
		}, { additionalProperties: false }),
		{ minItems: 1, maxItems: 8 },
	),
}, { additionalProperties: false });

/** Registers the read-only live-checked evidence prefetch tool as a deferred subagents tool. */
export function registerCouncilPrefetchTool(pi: ExtensionAPI, cache: EvidenceCache = new Map<string, EvidencePacket>()): void {
	pi.registerTool({
		name: "subagent_prefetch",
		label: "Subagent prefetch",
		description: "Read bounded named source files live, hash them with SHA-256 and return verified evidence packets; a cached packet is reused only while its live hash still matches.",
		parameters,
		exposure: "deferred",
		namespace: SUBAGENTS_NAMESPACE,
		annotations: { readOnlyHint: true, destructiveHint: false },
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const packets = await prefetchEvidence({ root: ctx.cwd, lookups: params.lookups, cache });
			return { content: [{ type: "text", text: JSON.stringify({ packets }) }], details: { packets } };
		},
	});
	pi.on("session_start", () => { cache.clear(); });
	pi.on("session_shutdown", () => { cache.clear(); });
}
