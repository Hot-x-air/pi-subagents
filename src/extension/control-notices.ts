import type { ExtensionAPI, SessionEntry } from "@earendil-works/pi-coding-agent";
import { ownerSessionIds } from "../runs/shared/run-ownership.ts";
import { controlNotificationKey, DEFAULT_RUNTIME_NOTICE_AFTER_MS, formatControlNoticeMessage } from "../runs/shared/subagent-control.ts";
import type { ControlEvent, SubagentState } from "../shared/types.ts";

export const SUBAGENT_CONTROL_MESSAGE_TYPE = "subagent_control_notice";

export interface SubagentControlMessageDetails {
	event: ControlEvent;
	source?: "foreground" | "async" | "goal";
	asyncDir?: string;
	childIntercomTarget?: string;
	noticeText?: string;
	/** Status-only copy of a supervisor request; the tracker sends the notice later if the request is still unanswered. */
	noticeDeferred?: boolean;
}

function deliverControlNotice(input: {
	pi: Pick<ExtensionAPI, "sendMessage">;
	visibleControlNotices: Set<string>;
	details: SubagentControlMessageDetails;
}): void {
	const childIntercomTarget = input.details.childIntercomTarget;
	const key = controlNotificationKey(input.details.event, childIntercomTarget);
	if (input.visibleControlNotices.has(key)) return;
	input.visibleControlNotices.add(key);
	const noticeText = input.details.noticeText ?? formatControlNoticeMessage(input.details.event, childIntercomTarget);
	input.pi.sendMessage(
		{
			customType: SUBAGENT_CONTROL_MESSAGE_TYPE,
			content: noticeText,
			display: true,
			details: { ...input.details, childIntercomTarget, noticeText },
		},
		{ triggerTurn: input.details.source === "async" },
	);
}

export function handleSubagentControlNotice(input: {
	pi: Pick<ExtensionAPI, "sendMessage">;
	state: SubagentState;
	visibleControlNotices: Set<string>;
	details: SubagentControlMessageDetails;
}): void {
	const event = input.details?.event;
	if (!event || input.details.noticeDeferred) return;
	if (event.type === "active_long_running") return;
	if (input.details.source === "foreground") {
		// A foreground tool blocks Pi from displaying this message. The run can
		// finish before Pi flushes it, and queued messages cannot be withdrawn.
		// Foreground control remains available through the live tool and fleet state.
		return;
	}
	deliverControlNotice(input);
}

export const RUNTIME_NOTICE_RECEIPT_TYPE = "subagent-runtime-notice-receipt";

export function createRuntimeNoticeDelivery(
	pi: Pick<ExtensionAPI, "appendEntry" | "sendMessage">,
	state: Pick<SubagentState, "asyncJobs" | "currentSessionId">,
	intervalMs = DEFAULT_RUNTIME_NOTICE_AFTER_MS,
) {
	let lastNoticeAt: number | undefined;
	return {
		restore(entries: readonly SessionEntry[]) {
			lastNoticeAt = undefined;
			for (const entry of entries) {
				if (entry.type !== "custom" || entry.customType !== RUNTIME_NOTICE_RECEIPT_TYPE) continue;
				const notice = entry.data as { sessionId: string; sentAt: number } | undefined;
				if (notice?.sessionId === state.currentSessionId && Number.isFinite(notice.sentAt)) {
					lastNoticeAt = Math.max(lastNoticeAt ?? notice.sentAt, notice.sentAt);
				}
			}
		},
		deliver(now: number) {
			const sessionId = state.currentSessionId;
			if (!sessionId || (lastNoticeAt !== undefined && now - lastNoticeAt < intervalMs)) return;
			const owners = ownerSessionIds(sessionId);
			const children: string[] = [];
			for (const job of state.asyncJobs.values()) {
				if (job.status !== "running" || !owners.has(job.sessionId)) continue;
				for (const [index, step] of (job.steps ?? []).entries()) {
					if (step.status !== "running" || step.activityState === "needs_attention" || step.runtimeNoticeEligible !== true) continue;
					children.push(`- ${step.agent} (run ${job.asyncId}, step ${(step.index ?? index) + 1})`);
				}
			}
			if (!children.length) return;
			lastNoticeAt = now;
			try {
				// Record the cooldown before Pi queues the waking message, which may not persist before a reload.
				pi.appendEntry(RUNTIME_NOTICE_RECEIPT_TYPE, { sessionId, sentAt: now });
				pi.sendMessage({
					customType: SUBAGENT_CONTROL_MESSAGE_TYPE,
					content: [`Still running: ${children.length} background ${children.length === 1 ? "child" : "children"}`, ...children, "Check subagent status before intervening."].join("\n"),
					display: true,
					details: { runtimeNotice: { childCount: children.length } },
				}, { triggerTurn: true });
			} catch (error) {
				console.error("Failed to deliver subagent runtime notice:", error);
			}
		},
	};
}
