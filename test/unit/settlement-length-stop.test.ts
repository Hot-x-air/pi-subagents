import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it } from "node:test";
import { TRUNCATED_RESPONSE_ERROR, chooseSettlementError } from "../../src/shared/utils.ts";

const root = path.resolve(import.meta.dirname, "../..");

function toolError(toolName: string, text: string): Record<string, unknown> {
	return {
		role: "toolResult",
		toolCallId: "call-read",
		toolName,
		content: [{ type: "text", text }],
		isError: true,
	};
}

function lengthStop(): Record<string, unknown> {
	return {
		role: "assistant",
		content: [{ type: "thinking", thinking: "draft still inside reasoning" }],
		stopReason: "length",
		api: "test",
		provider: "test",
		model: "test",
	};
}

describe("chooseSettlementError", () => {
	it("reports truncation when a length stop follows a failed read", () => {
		const messages = [
			toolError("read", "ENOENT: no such file or directory, access 'previous.md'"),
			lengthStop(),
		];
		const result = chooseSettlementError({ messages: messages as never });
		assert.equal(result?.error, TRUNCATED_RESPONSE_ERROR);
		assert.equal(result?.exitCode, 1);
		assert.equal(result?.error.includes("previous.md"), false);
	});

	it("still reports a failed read when no later assistant message exists", () => {
		const messages = [
			toolError("read", "ENOENT: no such file or directory, access 'previous.md'"),
		];
		const result = chooseSettlementError({ messages: messages as never });
		assert.match(result?.error ?? "", /^read failed \(exit 1\): ENOENT/);
		assert.equal(result?.exitCode, 1);
	});

	it("is the settlement both runners call", () => {
		for (const relative of [
			"src/runs/background/subagent-runner.ts",
			"src/runs/foreground/execution.ts",
		]) {
			const source = fs.readFileSync(path.join(root, relative), "utf8");
			assert.match(source, /chooseSettlementError\(/);
		}
	});
});
