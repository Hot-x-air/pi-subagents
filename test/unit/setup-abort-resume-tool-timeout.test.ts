import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { setupAbortResumeParams } from "../../src/workflows/scripted-workflow.ts";
import { prepareWorkflowLaunchParams } from "../../src/runs/foreground/subagent-executor.ts";

const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } };

test("automatic resume keeps the 90-second tool deadline with the child deadline", () => {
	const resumed = setupAbortResumeParams(
		{ agent: "echo", task: "Review the current diff", timeoutMs: 1_200_000, toolTimeoutMs: 90_000 },
		{
			ok: false,
			runId: "run-setup-abort",
			error: "This operation was aborted",
			results: [{ error: "This operation was aborted", usage: zero, messages: [] }],
		} as never,
		new AbortController().signal,
	);
	assert.equal(resumed?.resume, "run-setup-abort");
	assert.equal(resumed?.timeoutMs, 1_200_000);
	assert.equal(resumed?.toolTimeoutMs, 90_000);
});

test("revival boundary keeps the 90-second tool deadline for lane and judge", () => {
	for (const key of ["lane", "judge"]) {
		const initial = { agent: "echo", task: key, timeoutMs: 1_200_000, toolTimeoutMs: 90_000 };
		assert.equal(prepareWorkflowLaunchParams({}, initial, "workflow-1", key).toolTimeoutMs, 90_000);
		const recovery = setupAbortResumeParams(initial, {
			ok: false,
			runId: "first-child",
			error: "This operation was aborted",
			results: [{ error: "This operation was aborted", usage: zero, messages: [] }],
		} as never, new AbortController().signal);
		assert.equal(recovery?.toolTimeoutMs, 90_000);
		const revival = prepareWorkflowLaunchParams({}, recovery!, "workflow-1", key);
		assert.equal(revival.action, "resume");
		assert.equal(revival.timeoutMs, 1_200_000);
		assert.equal(revival.toolTimeoutMs, 90_000);
	}
});

test("revival options forward toolTimeoutMs beside timeoutMs", () => {
	const source = readFileSync(new URL("../../src/runs/foreground/subagent-executor.ts", import.meta.url), "utf8");
	const at = source.indexOf("...(resumeTimeout.timeoutMs !== undefined ? { timeoutMs: resumeTimeout.timeoutMs } : {}),");
	assert.notEqual(at, -1);
	assert.match(source.slice(at, at + 280), /toolTimeoutMs: input\.params\.toolTimeoutMs/);
});
