/**
 * pi-subagent — completion notification payload construction.
 *
 * One module owns every rule about what a completion notification says and
 * to whom: the LLM-visible JSON (capped, stash-marked), the user-side
 * details card (full output, never enters LLM context), and the context
 * budget helpers shared with foreground results (truncateForContext /
 * maybeWriteFullOutput). render.ts reads the same NotificationDetails —
 * the shape has a single producer, so it cannot drift by hand.
 */

import { randomUUID } from "node:crypto";
import { type ExtensionAPI, truncateTail } from "@earendil-works/pi-coding-agent";
import { stashOverflow, truncationMarker } from "@everyx/pi-ui/context.js";
import type { AgentCompletion } from "./agent-process.js";
import type { NotificationDetails } from "./types.js";
import { agentTitle } from "./views.js";

/**
 * LLM-visible output cap: details.events stay complete, so folding/expansion
 * never loses content for the user; the session file has everything. Single
 * exit for every path that produces LLM-visible output (foreground result,
 * background notification).
 */
export function truncateForContext(text: string): string {
	return truncateTail(text).content;
}

/**
 * When an output exceeds the context cap, stash the full text (shared
 * primitive in pi-ui/context.ts) and return the LLM-visible marker embedded
 * in the result: the model reads the truncated preview and knows the full
 * output is one `read` away. Returns the marker when truncated, "" otherwise.
 */
export function maybeWriteFullOutput(agentId: string, output: string): string {
	const { stashPath } = stashOverflow(output, agentId, { keep: "tail" });
	return stashPath ? truncationMarker(stashPath) : "";
}

/** The notification message type — one spelling, read by the renderer
 *  registration, the payload below, and the pending-report line that tracks
 *  this message until its card lands (pending.ts). */
export const NOTIFICATION_CUSTOM_TYPE = "subagent-notification";

/** What a notification needs to know about the agent it reports on. The live
 *  process is not on the list — which is what lets an undelivered report be
 *  handed to pi again after the agent itself is long gone. */
export interface NotificationAgent {
	agentId: string;
	label: string;
	model?: string;
	thinking?: string;
	persistent?: boolean;
}

/** A report's identity: unique per delivery, stable across its retries, and
 *  never shown to the model (it rides `details`).
 *
 *  The tag is random rather than a clock reading because `/reload` re-imports
 *  this module in the same process while the pending list survives the swap
 *  (state.ts) and the transcript keeps every old entry: a tag that repeated
 *  would let a fresh report match an entry already in the transcript, and the
 *  retry would then retire a report that was never delivered. */
const PROCESS_TAG = randomUUID();
let reportSeq = 0;

export function nextReportId(agentId: string): string {
	return `${agentId}:${PROCESS_TAG}:${++reportSeq}`;
}

/** Deliver a completion notification: LLM JSON as a steer message + user card. */
export function notifyCompletion(
	pi: ExtensionAPI,
	agent: NotificationAgent,
	completion: AgentCompletion,
	reportId: string,
): void {
	const details: NotificationDetails = {
		// What the transcript will carry once this lands — the retry reads it back
		// (pending.ts landedReports) instead of assuming a silent report was lost.
		report_id: reportId,
		status: completion.status,
		agent_id: agent.agentId,
		label: agentTitle(agent.agentId, agent.label),
		model: agent.model,
		thinking: agent.thinking,
		// Card body (never enters LLM context — verified against convertToLlm).
		// The full output; the LLM-visible content below is capped (truncateTail).
		result: completion.output,
		// Persistent agent completed → resident (idle); a failed follow-up is
		// reported and cleaned up, so the idle marker must not appear there.
		idle: agent.persistent && completion.status === "completed" ? true : undefined,
		usage: {
			tokens: completion.stats.tokens || null,
			toolUses: completion.stats.toolUses || null,
			durationMs: completion.stats.durationMs || null,
		},
		sessionPath: completion.sessionPath,
		sessionId: completion.sessionId,
	};

	pi.sendMessage(
		{
			customType: NOTIFICATION_CUSTOM_TYPE,
			content: JSON.stringify({
				status: completion.status,
				agent_id: `@${agent.agentId}`,
				// LLM-context protection: cap the visible result (tail 2000 lines /
				// 50KB, bash parity) — the full text lives in details.result (card
				// body, never enters LLM context) and the session file.
				result: truncateForContext(completion.output) + maybeWriteFullOutput(agent.agentId, completion.output),
				// Only a completed persistent agent stays resident (idle) — a
				// failed follow-up is cleaned up, so no idle claim.
				idle: agent.persistent && completion.status === "completed" ? true : undefined,
				// Resume entry point: sub-agent sessions live outside `pi -r`;
				// attach with `pi --session <path>`.
				session_path: completion.sessionPath ?? null,
			}),
			display: true,
			details,
		},
		// Steer, not followUp: followUps are drained only when the model stops
		// calling tools, and a model waiting on this agent does exactly that
		// never. Steering arrives at the next tool boundary instead.
		{ deliverAs: "steer", triggerTurn: true },
	);
}
