/**
 * A resumed or recovered run keeps its tool limit: the launch call's toolTimeoutMs, else what the agent,
 * the config or PI_SUBAGENT_TOOL_TIMEOUT_MS set at the time of the resume.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { events, makeAgent, makeMinimalCtx } from "../support/helpers.ts";
import { recoveryDescriptorPath } from "../../src/runs/shared/run-launch-folder.ts";
import { TOOL_TIMEOUT_ENV } from "../../src/runs/shared/tool-timeout.ts";
import {
	installAsyncExecutionHooks, available, isAsyncAvailable, readStatus, ASYNC_DIR, tempDir, mockPi, readAsyncPayload, makeAsyncExecutor,
} from "../support/async-execution-fixture.ts";

describe("tool limit on resume", { skip: !available ? "pi packages not available" : undefined }, () => {
	installAsyncExecutionHooks();

	const forkCtx = (name: string) => {
		const parentSessionFile = path.join(tempDir, `${name}-parent.jsonl`);
		const sessionFile = path.join(tempDir, `${name}-child.jsonl`);
		const header = JSON.stringify({ type: "session", version: 1, id: name, cwd: fs.realpathSync(tempDir) });
		fs.writeFileSync(parentSessionFile, `${header}\n`);
		fs.writeFileSync(sessionFile, `${header}\n`);
		return { ...makeMinimalCtx(tempDir), sessionManager: { getSessionId: () => `${name}-session`, getSessionFile: () => parentSessionFile, getLeafId: () => "leaf", openSession: () => ({ createBranchedSession: () => sessionFile }) } };
	};
	const signal = () => new AbortController().signal;
	const hungBash = { steps: [{ jsonl: [events.toolStart("bash", { command: "never runs" })] }, { delay: 8_000 }] };
	const limitMessage = (ms: number) => new RegExp(`Tool 'bash' exceeded its timeout of ${ms}ms`);
	const savedLimit = (runId: string) => (JSON.parse(fs.readFileSync(recoveryDescriptorPath(ASYNC_DIR, runId), "utf-8")) as { toolTimeoutMs?: number }).toolTimeoutMs;
	const opts = { timeout: 60_000, skip: !isAsyncAvailable() ? "jiti not available" : undefined };

	const cases = [
		{ name: "the launch call over agent, config and environment", launch: 310, agent: 320, config: 330, env: 340, expected: 310 },
		{ name: "the resume call over the launch call", launch: 310, resume: 350, config: 330, expected: 350 },
		{ name: "the agent over config and environment", agent: 320, config: 330, env: 340, expected: 320 },
		{ name: "the config over the environment", config: 330, env: 340, expected: 330 },
	];
	for (const [index, row] of cases.entries()) {
		it(`a resumed run takes its limit from ${row.name}`, opts, async () => {
			const ctx = forkCtx(`limit-${index}`);
			const agent = makeAgent("worker", row.agent === undefined ? {} : { defaultToolTimeoutMs: row.agent });
			const executor = makeAsyncExecutor([agent], row.config === undefined ? {} : { toolTimeoutMs: row.config });
			const previousEnv = process.env[TOOL_TIMEOUT_ENV];
			if (row.env === undefined) delete process.env[TOOL_TIMEOUT_ENV];
			else process.env[TOOL_TIMEOUT_ENV] = String(row.env);
			try {
				mockPi.onCall({ output: "first run" });
				const launch = await executor.execute("launch", { agent: "worker", task: "Work", async: true, context: "fork", acceptance: false, ...(row.launch ? { toolTimeoutMs: row.launch } : {}) }, signal(), undefined, ctx);
				assert.equal(launch.isError, undefined, launch.content[0]?.text);
				assert.equal((await readAsyncPayload(launch.details.asyncId!)).success, true);
				assert.equal(savedLimit(launch.details.asyncId!), row.launch);

				mockPi.onCall(hungBash);
				const resumed = await executor.execute("resume", { action: "resume", id: launch.details.asyncId!, message: "Continue", acceptance: false, ...(row.resume ? { toolTimeoutMs: row.resume } : {}) }, signal(), undefined, ctx);
				assert.equal(resumed.isError, undefined, resumed.content[0]?.text);
				assert.match(JSON.stringify(await readAsyncPayload(resumed.details.asyncId!)), limitMessage(row.expected));
				// Only a call's own value is saved, so a later resume still reads the current config.
				assert.equal(savedLimit(resumed.details.asyncId!), row.resume ?? row.launch);
			} finally {
				if (previousEnv === undefined) delete process.env[TOOL_TIMEOUT_ENV];
				else process.env[TOOL_TIMEOUT_ENV] = previousEnv;
			}
		});
	}

	it("steering recovery keeps the launch call's limit", opts, async () => {
		const ctx = forkCtx("limit-steer");
		const executor = makeAsyncExecutor([makeAgent("worker")], { toolTimeoutMs: 5_000 });
		mockPi.onCall({ steps: [{ delay: 30_000 }], stallSteer: true });
		const launch = await executor.execute("launch", { agent: "worker", task: "Work", async: true, context: "fork", acceptance: false, toolTimeoutMs: 360 }, signal(), undefined, ctx);
		assert.equal(launch.isError, undefined, launch.content[0]?.text);
		const sourceId = launch.details.asyncId!;
		const deadline = Date.now() + 15_000;
		while (mockPi.callCount() < 1 || readStatus(path.join(ASYNC_DIR, sourceId))?.steps?.[0]?.status !== "running") {
			assert.ok(Date.now() < deadline, "the source child did not start");
			await new Promise((resolve) => setTimeout(resolve, 25));
		}

		mockPi.onCall(hungBash);
		const steered = await executor.execute("steer", { action: "steer", id: sourceId, message: "Change course" }, signal(), undefined, ctx);
		assert.equal(steered.details.steering?.state, "recovered", steered.content[0]?.text);
		assert.match(JSON.stringify(await readAsyncPayload(steered.details.steering!.replacementRunId!)), limitMessage(360));
	});

	it("resumes a run whose descriptor was written before the limit was saved", opts, async () => {
		const ctx = forkCtx("limit-old");
		const executor = makeAsyncExecutor([makeAgent("worker")], { toolTimeoutMs: 370 });
		mockPi.onCall({ output: "first run" });
		const launch = await executor.execute("launch", { agent: "worker", task: "Work", async: true, context: "fork", acceptance: false }, signal(), undefined, ctx);
		assert.equal((await readAsyncPayload(launch.details.asyncId!)).success, true);
		assert.equal(Object.hasOwn(JSON.parse(fs.readFileSync(recoveryDescriptorPath(ASYNC_DIR, launch.details.asyncId!), "utf-8")) as object, "toolTimeoutMs"), false);

		mockPi.onCall(hungBash);
		const resumed = await executor.execute("resume", { action: "resume", id: launch.details.asyncId!, message: "Continue", acceptance: false }, signal(), undefined, ctx);
		assert.equal(resumed.isError, undefined, resumed.content[0]?.text);
		assert.match(JSON.stringify(await readAsyncPayload(resumed.details.asyncId!)), limitMessage(370));
	});
});
