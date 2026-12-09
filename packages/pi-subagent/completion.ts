/**
 * pi-subagent — delivering a report into the conversation that owns it.
 *
 * Everything here outlives the call that started it: an agent finishes, a wake
 * turn ends, a settled run retries. Between the start and the delivery there is
 * at least one RPC round-trip to the child (`last_output`, `get_session_stats`),
 * and a conversation switch does not wait for those to come back — it ends the
 * conversation, restarts the extension instance in the same process, and the
 * successor adopts the state.
 *
 * That is why the entrance is not enough: `ownedByConversation` (state.ts) keeps
 * a callback from *starting* in a dead conversation, but a callback that already
 * started and is parked on a round-trip resumes inside a state that now belongs
 * to someone else. So each hop that writes shared state re-checks the
 * generation it was born with, and drops itself if the answer changed.
 *
 * `ended` is a different question with a different lifetime: it says "nobody can
 * read a report right now" and is reset when an instance adopts the state;
 * `convGen` says "the conversation this work belongs to is over" and never goes
 * back.
 */

import type { AgentCompletion } from "./agent-process.js";
import { type NotificationAgent, nextReportId, notifyCompletion } from "./notification.js";
import { landedReports, type PendingReport } from "./pending.js";
import { shared } from "./state.js";

/** What a wake report needs from a live process — the three RPC calls included. */
export interface WakeAgent extends NotificationAgent {
	readonly startedAt: number;
	readonly sessionPath?: string;
	readonly sessionId?: string;
	lastOutput(): Promise<string>;
	getStats(): Promise<{ tokens: number; toolUses: number } | null>;
	/** Bill the turn's spend into the parent's totals (AgentProcess.accountUsage).
	 *  A rejection here must never cost the report — the caller swallows it. */
	accountUsage(): Promise<void>;
}

/** Where a failed wake turn's leftovers are cleaned up. */
export interface FailureSeams {
	/** Drop the agent's row (and report it upward, at depth). */
	removeRow(agentId: string): void;
	/** Stop the child and forget it. */
	stop(agentId: string): Promise<unknown>;
}

/**
 * Hand a completion notification to pi and show it as queued until its card
 * lands. The two are one delivery: pending.ts owns why the gap exists, pi
 * owns when it closes (message_end).
 *
 * Module-independent on purpose: this outlives the extension instance that
 * created it (an agent's completion, a settled run's retry), so it reads the
 * live handle from the shared state instead of capturing one — a captured
 * handle throws "extension ctx is stale" after a reload, and an uncaught
 * throw out of a timer takes the host process with it.
 *
 * Takes the narrow `NotificationAgent` rather than the live process: a
 * retried report may be handed to pi long after the agent is gone.
 */
export function deliverNotification(agent: NotificationAgent, completion: AgentCompletion): void {
	const s = shared();
	// The conversation is over: nobody is left to read this, and `deferred` is
	// reserved for a reload — reusing it here would replay the report into a
	// brand-new conversation, which is worse than losing it. Also unreachable
	// via the stale handle below: pi invalidates the old runner as soon as this
	// shutdown returns, so sending would throw out of a floating promise.
	if (s.ended) return;
	if (!s.pi) {
		// Between a reload's shutdown and its successor: the child finished, no
		// instance can speak yet. Replay on adoption rather than drop the report.
		s.deferred.push(() => deliverNotification(agent, completion));
		return;
	}
	const reportId = nextReportId(agent.agentId);
	s.pending?.add(agent, completion, reportId);
	notifyCompletion(s.pi, agent, completion, reportId);
}

/**
 * Ask the transcript which reports arrived, and act on the answer: retire the
 * lines whose cards are there, hand the rest back for delivery.
 *
 * Reports still tracked after the message event need transcript evidence
 * before a retry. Missing our event must not replay a report pi already
 * recorded; either the event or this reconciliation can retire its line.
 *
 * Runs on a timer armed by agent_settled, so it reads the live handle and
 * refuses when no instance owns the state or the conversation ended.
 */
export function reconcileReports(settledAt: number): void {
	const s = shared();
	if (s.ended || !s.pi) return;
	// No transcript, no confirmation — in either direction. A report still on
	// the list is neither re-sent nor retired: with nothing to read, a guess in
	// the "must be lost" direction is what armed the loop, and a guess in the
	// other direction would silently drop it. The stale line is the cheaper
	// failure.
	if (!s.transcript) return;
	const pending = s.pending;
	// Reading the transcript copies every entry in the session, and a settle
	// ends every turn while a waiting report is the rare case — so ask whether
	// there is anything to reconcile before paying for the answer.
	if (!pending?.hasPending()) return;
	pending.reconcile(landedReports(s.transcript), settledAt, redeliverReport);
}

/**
 * Re-hand a report that never landed. Same stale-handle rule as
 * deliverNotification — read the live handle, defer while nobody owns the
 * state — but only the delivery half: this report's queued line is already on
 * screen (that is why it is being retried), and queueing it again would leave
 * a second line that no card can ever settle.
 */
export function redeliverReport(report: PendingReport): void {
	const s = shared();
	if (s.ended) return; // same rule as deliverNotification: no reader, no replay
	if (!s.pi) {
		s.deferred.push(() => redeliverReport(report));
		return;
	}
	notifyCompletion(s.pi, report.agent, report.completion, report.reportId);
}

/**
 * Report a wake turn's ending. The entrance check keeps a call that starts too
 * late from ever leaving, and the check after the round-trip keeps a call that
 * started in time from landing in the next conversation: the child answers
 * `last_output`/`get_session_stats` at its own pace, and a switch during that
 * wait would otherwise deliver an old conversation's answer to the new one.
 */
export async function notifyWake(agent: WakeAgent, status: "completed" | "failed", gen: number): Promise<void> {
	if (shared().convGen !== gen) return;
	// The bill is a third independent round-trip, so it goes out WITH the other
	// two instead of adding a serial hop to every wake turn. A wake turn is a
	// terminal state like any other and this is the only place it gets billed
	// (issue #80); the swallowed rejection is what keeps a failed bill from
	// costing the report, which is the thing the user is waiting for.
	const [, output, stats] = await Promise.all([
		agent.accountUsage().catch(() => {}),
		agent.lastOutput(),
		agent.getStats(),
	]);
	if (shared().convGen !== gen) return;
	deliverNotification(agent, {
		status,
		output: output || (status === "failed" ? "Follow-up turn failed (model API error)." : output),
		stats: {
			tokens: stats?.tokens ?? 0,
			toolUses: stats?.toolUses ?? 0,
			durationMs: Date.now() - agent.startedAt,
		},
		sessionPath: agent.sessionPath,
		sessionId: agent.sessionId,
	});
}

/**
 * A failed wake turn: report it, then clean up after it. Everything here runs
 * after the same round-trip as notifyWake, so the generation is checked again
 * before touching state that may now belong to another conversation. One check
 * after the report covers the row removal as well — that call is synchronous,
 * so nothing can interleave between them. The check before the stop is defence
 * in depth, not a second window. Both bail with `return`, never `throw`: the
 * caller treats a rejection as one more failure to report.
 */
export async function finishFailedWake(agent: WakeAgent, gen: number, seams: FailureSeams): Promise<void> {
	await notifyWake(agent, "failed", gen);
	if (shared().convGen !== gen) return;
	seams.removeRow(agent.agentId);
	if (shared().convGen !== gen) return;
	await seams.stop(agent.agentId);
}
