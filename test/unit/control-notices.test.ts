import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createRuntimeNoticeDelivery, handleSubagentControlNotice, RUNTIME_NOTICE_RECEIPT_TYPE } from "../../src/extension/control-notices.ts";
import type { ControlEvent, SubagentState } from "../../src/shared/types.ts";

function makeState(): SubagentState {
	return {
		baseCwd: "/tmp/project",
		currentSessionId: null,
		asyncJobs: new Map(),
		foregroundControls: new Map(),
		lastForegroundControlId: null,
		cleanupTimers: new Map(),
		lastUiContext: null,
		poller: null,
		completionSeen: new Map(),
		watcher: null,
		watcherRestartTimer: null,
		resultFileCoalescer: { schedule: () => false, clear: () => {} },
	};
}

function needsAttentionEvent(overrides: Partial<ControlEvent> = {}): ControlEvent {
	return {
		type: "needs_attention",
		to: "needs_attention",
		ts: 1,
		runId: "run-1",
		agent: "worker",
		index: 0,
		message: "worker needs attention",
		reason: "idle",
		...overrides,
	};
}

function makeRecorder() {
	const sent: Array<{ message: unknown; options: unknown }> = [];
	return {
		sent,
		pi: {
			sendMessage(message: unknown, options: unknown) {
				sent.push({ message, options });
			},
		},
	};
}

describe("subagent control notice delivery", () => {
	it("delivers async needs-attention notices immediately", () => {
		const state = makeState();
		const recorder = makeRecorder();

		handleSubagentControlNotice({
			pi: recorder.pi,
			state,
			visibleControlNotices: new Set(),
			details: { source: "async", event: needsAttentionEvent() },
		});

		assert.equal(recorder.sent.length, 1);
		assert.deepEqual(recorder.sent[0]?.options, { triggerTurn: true });
	});

	it("does not deliver individual elapsed, turn or token events to chat", () => {
		const recorder = makeRecorder();
		const input = { pi: recorder.pi, state: makeState(), visibleControlNotices: new Set<string>() };
		for (const reason of ["time_threshold", "turn_threshold", "token_threshold"] as const) {
			const event = needsAttentionEvent({ type: "active_long_running", to: "active_long_running", reason });
			handleSubagentControlNotice({ ...input, details: { source: "async", event } });
		}
		assert.deepEqual(recorder.sent, []);
	});

	it("restores the session interval and lists only currently eligible children on the next sweep", () => {
		const recorder = makeRecorder();
		const state = makeState();
		state.currentSessionId = "owner";
		state.asyncJobs.set("run-1", { asyncId: "run-1", asyncDir: "/tmp/run-1", status: "running", sessionId: "owner", steps: [
			{ agent: "still-working", status: "running", runtimeNoticeEligible: true },
			{ agent: "has-finished", status: "complete", runtimeNoticeEligible: true },
			{ agent: "already-needs-attention", status: "running", activityState: "needs_attention", runtimeNoticeEligible: true },
			{ agent: "below-threshold", status: "running", activityState: "active_long_running" },
		] });
		const receipts: unknown[] = [];
		const delivery = createRuntimeNoticeDelivery({ ...recorder.pi, appendEntry: (type, data) => { receipts.push({ type, data }); } }, state, 2_000);
		delivery.restore([
			{ type: "custom", id: "notice", parentId: null, timestamp: new Date(1_000).toISOString(), customType: RUNTIME_NOTICE_RECEIPT_TYPE,
				data: { sessionId: "owner", sentAt: 1_000 } },
		]);
		delivery.deliver(2_999);
		assert.equal(recorder.sent.length, 0);
		delivery.deliver(3_000);
		delivery.deliver(4_999);
		assert.equal(recorder.sent.length, 1);
		assert.match((recorder.sent[0]?.message as { content: string }).content, /^Still running: 1 background child\n- still-working \(run run-1, step 1\)\n/);
		assert.doesNotMatch((recorder.sent[0]?.message as { content: string }).content, /has-finished|already-needs-attention|below-threshold/);
		assert.deepEqual(receipts, [{ type: RUNTIME_NOTICE_RECEIPT_TYPE, data: { sessionId: "owner", sentAt: 3_000 } }]);
		delivery.deliver(5_000);
		assert.equal(recorder.sent.length, 2);
	});

	it("delivers goal notices without starting a new turn", () => {
		const state = makeState();
		const recorder = makeRecorder();

		handleSubagentControlNotice({
			pi: recorder.pi,
			state,
			visibleControlNotices: new Set(),
			details: { source: "goal", event: needsAttentionEvent(), noticeText: "Goal is ready." },
		});

		assert.equal(recorder.sent.length, 1);
		assert.deepEqual(recorder.sent[0]?.options, { triggerTurn: false });
	});

	it("sends nothing for a deferred supervisor-request status event", () => {
		const recorder = makeRecorder();
		handleSubagentControlNotice({ pi: recorder.pi, state: makeState(), visibleControlNotices: new Set(), details: { source: "async", event: needsAttentionEvent({ reason: "supervisor_request" }), noticeDeferred: true } });
		assert.deepEqual(recorder.sent, []);
	});

	it("does not queue a foreground notice that Pi could flush after completion", () => {
		const state = makeState();
		state.foregroundControls.set("run-1", {
			runId: "run-1",
			mode: "parallel",
			startedAt: 0,
			updatedAt: 0,
			currentAgent: "worker",
			currentIndex: 0,
			currentActivityState: "needs_attention",
		});
		const queued: Array<{ message: unknown; options: unknown }> = [];
		const visible: Array<{ message: unknown; options: unknown }> = [];
		const pi = {
			sendMessage(message: unknown, options: unknown) {
				queued.push({ message, options });
			},
		};

		handleSubagentControlNotice({
			pi,
			state,
			visibleControlNotices: new Set(),
			details: { source: "foreground", event: needsAttentionEvent() },
		});
		state.foregroundControls.delete("run-1");
		visible.push(...queued);

		assert.deepEqual(visible, []);
	});
});
