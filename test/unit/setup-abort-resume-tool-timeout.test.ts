import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { setupAbortResumeParams } from "../../src/workflows/scripted-workflow.ts";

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

test("revival options forward toolTimeoutMs beside timeoutMs", () => {
	const source = readFileSync(new URL("../../src/runs/foreground/subagent-executor.ts", import.meta.url), "utf8");
	const at = source.indexOf("...(input.params.timeoutMs !== undefined ? { timeoutMs: input.params.timeoutMs } : {}),");
	assert.notEqual(at, -1);
	assert.match(source.slice(at, at + 280), /toolTimeoutMs: input\.params\.toolTimeoutMs/);
});
