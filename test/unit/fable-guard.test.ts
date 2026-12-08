import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { discoverAgents } from "../../src/agents/agents.ts";
import { createChildSafeState } from "../../src/extension/fanout-child.ts";
import { createSubagentExecutor } from "../../src/runs/foreground/subagent-executor.ts";
import { resolveClaudeCodeOverride } from "../../src/runs/shared/claude-code-adapter.ts";
import { resolveEffectiveSubagentModel, resolveModelSelection } from "../../src/runs/shared/model-resolution.ts";
import { fableChildLaunchError, fableRefusal, isFableModel } from "../../src/shared/fable-guard.ts";
import { makeMinimalCtx } from "../support/helpers.ts";

const FABLE = "anthropic/claude-fable-5-2";
const OPUS = "anthropic/claude-opus-5";
const registry = [
	{ provider: "anthropic", id: "claude-fable-5-2" },
	{ provider: "anthropic", id: "claude-opus-5" },
	{ provider: "openai", id: "gpt-5" },
];
const models = registry.map((model) => ({ ...model, fullId: `${model.provider}/${model.id}` }));
const REFUSAL = /Fable subagents are not allowed \(Storm, 2026-12-08\)/;

function assertRefusal(message: string): void {
	assert.match(message, REFUSAL);
	assert.match(message, /explicit/);
	assert.match(message, /anthropic\/claude-opus-5/, "names a valid choice");
	assert.match(message, /openai\/gpt-5/, "names a valid choice");
	const choices = message.slice(message.indexOf("explicit"));
	assert.doesNotMatch(choices, /claude-fable-5-2(?!['])\b.*,/, "does not offer Fable as a choice");
}

describe("isFableModel", () => {
	it("matches Fable ids with any provider prefix, case and thinking suffix", () => {
		for (const model of [FABLE, "claude-fable-5-2", "Anthropic/Claude-FABLE-5-2", "openrouter/anthropic/claude-fable-5-2", `${FABLE}:high`, "fable", " fable:low "]) {
			assert.equal(isFableModel(model), true, model);
		}
	});
	it("does not match other models or empty input", () => {
		for (const model of [OPUS, "openai/gpt-5:high", "inherit", "", undefined]) assert.equal(isFableModel(model), false, String(model));
	});
});

describe("fableRefusal", () => {
	it("lists the refused model's provider first, never Fable, and caps the list", () => {
		const many = [{ fullId: "alpha/a" }, { fullId: "zeta/claude-fable-5" }, { fullId: "zeta/b" }, ...Array.from({ length: 25 }, (_, index) => ({ fullId: `beta/m${String(index).padStart(2, "0")}` }))];
		const message = fableRefusal("this child", "zeta/claude-fable-5-2", many);
		assert.match(message, /Valid choices: zeta\/b, alpha\/a, beta\/m00,/);
		assert.match(message, /and 7 more \(subagent action "models" lists them all\)\.$/);
		assert.doesNotMatch(message.slice(message.indexOf("Valid choices")), /fable/i);
	});
});

describe("fableChildLaunchError", () => {
	const fabler = { model: FABLE };
	const opusAgent = { model: OPUS };
	it("treats an explicit inherit as the parent's model, as launch does", () => {
		assert.equal(fableChildLaunchError({ subject: "c", model: "inherit", agent: fabler, parentModel: { provider: "anthropic", id: "claude-opus-5" } }), undefined);
		assert.match(fableChildLaunchError({ subject: "c", model: "inherit", agent: opusAgent, parentModel: { provider: "anthropic", id: "claude-fable-5-2" } }) ?? "", REFUSAL);
		assert.match(fableChildLaunchError({ subject: "c", agent: fabler, parentModel: { provider: "anthropic", id: "claude-opus-5" } }) ?? "", REFUSAL);
		assert.equal(fableChildLaunchError({ subject: "c", agent: opusAgent, parentModel: { provider: "anthropic", id: "claude-fable-5-2" } }), undefined);
	});
	it("ignores subagents.defaultModel for an external CLI child, which never uses it", () => {
		const external = { model: FABLE, modelSource: { type: "subagents.defaultModel" }, runner: { type: "external-cli" } };
		assert.equal(fableChildLaunchError({ subject: "c", agent: external }), undefined);
		assert.match(fableChildLaunchError({ subject: "c", agent: { ...external, modelSource: undefined } }) ?? "", REFUSAL);
	});
});

describe("model resolution refuses Fable children", () => {
	it("refuses a caller-passed Fable model, with or without a thinking suffix", () => {
		for (const model of [FABLE, "claude-fable-5-2:high", "ANTHROPIC/claude-fable-5-2"]) {
			assert.throws(() => resolveModelSelection(model, models, undefined, { origin: "explicit" }), (error: Error) => {
				assertRefusal(error.message);
				return true;
			});
		}
	});
	it("refuses an agent-definition Fable model", () => {
		const primary = resolveEffectiveSubagentModel(undefined, FABLE, undefined, models, undefined, { source: "inherited" });
		assert.throws(() => resolveModelSelection(primary, models, undefined, { origin: "configured" }), REFUSAL);
	});
	it("refuses a model inherited from a Fable parent", () => {
		const primary = resolveEffectiveSubagentModel(undefined, undefined, { provider: "anthropic", id: "claude-fable-5-2" }, models);
		assert.throws(() => resolveModelSelection(primary, models, undefined, { origin: "inherited", primaryModelFromParent: true }), REFUSAL);
	});
	it("still resolves non-Fable models as before", () => {
		assert.deepEqual(resolveModelSelection(OPUS, models, undefined, { origin: "explicit" }), { model: OPUS, requestedModel: OPUS });
		const primary = resolveEffectiveSubagentModel(undefined, undefined, { provider: "anthropic", id: "claude-opus-5" }, models);
		assert.deepEqual(resolveModelSelection(primary, models, undefined, { origin: "inherited", primaryModelFromParent: true }), { model: OPUS });
	});
	it("refuses a Fable model for a Claude Code child, from the caller or the agent", () => {
		assert.throws(() => resolveClaudeCodeOverride({ model: "claude-fable-5-2" }), /Fable subagents are not allowed \(Storm, 2026-12-08\)[\s\S]*Valid choices: opus, sonnet\./);
		assert.throws(() => resolveClaudeCodeOverride({ agent: { model: "claude-fable-5-2:high" } }), REFUSAL);
		assert.deepEqual(resolveClaudeCodeOverride({ model: "opus" })?.model, "opus");
	});
});

let tempHome = "";
let tempProject = "";
const originalHome = process.env.HOME;
const originalUserProfile = process.env.USERPROFILE;

function launch(params: Record<string, unknown>, parent: { provider: string; id: string } | undefined, internal = false) {
	const executor = createSubagentExecutor({
		pi: { events: { emit() {}, on() { return () => {}; } }, getSessionName() { return "parent"; } } as never,
		state: createChildSafeState(),
		config: { maxSubagentDepth: 2, control: {}, intercomBridge: {} } as never,
		asyncByDefault: false,
		tempArtifactsDir: tempHome,
		getSubagentSessionRoot: () => tempHome,
		expandTilde: (value) => value,
		discoverAgents: (cwd, scope) => discoverAgents(cwd, scope),
	});
	const ctx = { ...makeMinimalCtx(tempProject), model: parent, modelRegistry: { getAvailable: () => registry, getAll: () => registry } };
	return (internal ? executor.execute : executor.executePublic)("launch", params as never, new AbortController().signal, undefined, ctx as never);
}

const text = (result: { content: Array<{ text?: string }> }) => result.content.map((part) => part.text ?? "").join("\n");

describe("subagent launches refuse Fable children before any child starts", () => {
	beforeEach(() => {
		tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "pi-fable-home-"));
		tempProject = fs.mkdtempSync(path.join(os.tmpdir(), "pi-fable-project-"));
		process.env.HOME = tempHome;
		process.env.USERPROFILE = tempHome;
		const agentsDir = path.join(tempHome, ".pi", "agent", "agents");
		fs.mkdirSync(agentsDir, { recursive: true });
		fs.writeFileSync(path.join(agentsDir, "fabler.md"), `---\nname: fabler\ndescription: Pins Fable\nmodel: ${FABLE}\n---\nDo the task.\n`);
	});
	afterEach(() => {
		if (originalHome === undefined) delete process.env.HOME;
		else process.env.HOME = originalHome;
		if (originalUserProfile === undefined) delete process.env.USERPROFILE;
		else process.env.USERPROFILE = originalUserProfile;
		fs.rmSync(tempHome, { recursive: true, force: true });
		fs.rmSync(tempProject, { recursive: true, force: true });
	});

	it("refuses a parallel launch whole when one task passes a Fable model, naming that task", async () => {
		const result = await launch({ async: false, workflow: "parallel", args: { tasks: [
			{ agent: "worker", task: "A", model: OPUS },
			{ agent: "reviewer", task: "B", model: `${FABLE}:high` },
		] } }, { provider: "anthropic", id: "claude-opus-5" });
		assert.equal(result.isError, true);
		assertRefusal(text(result));
		assert.match(text(result), /"ok":false/);
		assert.match(text(result), /runs\.all item 1 \(agent 'reviewer'\)/);
		assert.doesNotMatch(text(result), /item 0/);
	});

	it("refuses a parallel workflow whose children would inherit a Fable parent", async () => {
		const result = await launch({ async: false, workflow: "parallel", args: { tasks: [{ agent: "worker", task: "A" }] } }, { provider: "anthropic", id: "claude-fable-5-2" });
		assert.equal(result.isError, true);
		assertRefusal(text(result));
		assert.match(text(result), /inheriting the parent session's model/);
	});

	it("refuses a child whose agent definition names Fable", async () => {
		const result = await launch({ async: false, workflow: "parallel", args: { tasks: [{ agent: "fabler", task: "A" }] } }, { provider: "anthropic", id: "claude-opus-5" });
		assert.equal(result.isError, true);
		assert.match(text(result), REFUSAL);
		assert.match(text(result), /agent 'fabler'/);
	});

	it("refuses a single child that would inherit a Fable parent", async () => {
		const result = await launch({ async: false, agent: "worker", task: "A" }, { provider: "anthropic", id: "claude-fable-5-2" });
		assert.equal(result.isError, true);
		assertRefusal(text(result));
	});

	it("refuses an external CLI child given a Fable model, and still inherits nothing for it", async () => {
		const refused = await launch({ agent: "claude-code", task: "A", model: "claude-fable-5-2" }, { provider: "anthropic", id: "claude-opus-5" });
		assert.equal(refused.isError, true);
		assert.match(text(refused), /Fable subagents are not allowed \(Storm, 2026-12-08\): this child \(agent 'claude-code'\)/);
		const validated = await launch({ action: "validate", workflowScript: 'return runs.run("a", { agent: "claude-code", task: "A" });' }, { provider: "anthropic", id: "claude-fable-5-2" });
		assert.doesNotMatch(text(validated), REFUSAL, "an external CLI child does not inherit the parent's Fable model");
	});

	it("refuses runs.run and runs.lanes children before launch, naming them", async () => {
		const single = text(await launch({ async: false, workflowScript: `return runs.run("plan", { agent: "worker", task: "A", model: "${FABLE}" });` }, { provider: "anthropic", id: "claude-opus-5" }));
		assert.match(single, /runs\.run 'plan' \(agent 'worker'\)/);
		assert.match(single, REFUSAL);
		const lanes = text(await launch({ async: false, workflowScript: `return runs.lanes([{ key: "a", stages: [{ agent: "worker", task: "A", model: "${OPUS}" }, { agent: "fabler", task: "B" }] }]);` }, { provider: "anthropic", id: "claude-opus-5" }));
		assert.match(lanes, /runs\.lanes lane 0 stage 1 \(agent 'fabler'\), through its agent definition/);
	});

	it("checks a child with its own cwd, and uses the workflow's top-level model as the children's default", async () => {
		const withCwd = await launch({ async: false, workflow: "parallel", args: { tasks: [{ agent: "worker", task: "A", model: OPUS }, { agent: "worker", task: "B", cwd: "." }] } }, { provider: "anthropic", id: "claude-fable-5-2" });
		assert.match(text(withCwd), /runs\.all item 1 \(agent 'worker'\), inheriting the parent session's model/);
		const script = 'return runs.run("a", { agent: "worker", task: "A" });';
		assert.doesNotMatch(text(await launch({ action: "validate", model: OPUS, workflowScript: script }, { provider: "anthropic", id: "claude-fable-5-2" })), REFUSAL);
		assert.match(text(await launch({ action: "validate", model: FABLE, workflowScript: script }, { provider: "anthropic", id: "claude-opus-5" })), REFUSAL);
	});

	it("refuses an internal tasks launch whole, naming the task", async () => {
		const result = await launch({ async: false, tasks: [
			{ agent: "worker", task: "A", model: OPUS },
			{ agent: "worker", task: "B", model: FABLE },
		] }, { provider: "anthropic", id: "claude-opus-5" }, true);
		assert.equal(result.isError, true);
		assert.match(text(result), REFUSAL);
		assert.match(text(result), /task 1 \(agent 'worker'\)[\s\S]*No children launched/);
	});
});
