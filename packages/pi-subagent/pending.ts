/**
 * pi-subagent — pending reports: completion reports awaiting confirmation
 * that pi accepted them into the conversation.
 *
 * A notification reaches pi as a steer message, and pi hands it to the model
 * at the parent's next tool boundary — not the moment the child finishes. In
 * that window the report exists but nobody has read it: the widget row is
 * already gone (the agent finished) and the card is not there yet. Left
 * unsaid, the two events look like one thing happening twice.
 *
 * pi shows its own queued messages in exactly that window (`Steering:` /
 * `Follow-up:` lines above the editor, gone when delivered). Our notification
 * rides pi's agent-level steering queue, which that block does not read — so
 * we render the same idea ourselves: one dim line per unconfirmed report,
 * removed the moment its card lands.
 */

import type { ExtensionUIContext, Theme } from "@earendil-works/pi-coding-agent";
import { capPlain, structRow } from "@everyx/pi-ui/width.js";
import type { AgentCompletion } from "./agent-process.js";
import { NOTIFICATION_CUSTOM_TYPE, type NotificationAgent } from "./notification.js";
import { agentTitle } from "./views.js";

/** Own widget key — the agent rows live under pi-ui's, so both can coexist. */
const WIDGET_KEY = "pi-subagent-pending";

/** Longest content slice a queued line keeps: the render layer clips to the
 *  terminal anyway, and a report can be huge — flattening it on every frame
 *  would not. */
const HEAD_MAX = 200;

type CompletionStatus = AgentCompletion["status"];

/** A report that is not a plain completion says how it ended; a completed one
 *  needs no word — the report's own existence is the word. Same vocabulary as
 *  the card's status tail (agent-process statuses are those words). */
function outcomeWord(status: CompletionStatus): string | undefined {
	return status === "completed" ? undefined : status;
}

/** First non-empty line of the report — the line is an indicator, not a
 *  reading surface (the card that follows carries the full output). */
function head(output: string): string {
	for (const line of output.split(/\r?\n/)) {
		const text = line.trim();
		if (text) return text;
	}
	return "";
}

/**
 * One queued report, as the user reads it while it waits:
 *
 *   Agent @abe — counter (queued): bg done
 *   Agent @abe — counter (failed · queued): <first line of the error>
 *
 * `(queued)` is the state of this report, the colon introduces what the agent
 * said — the same grammar as the widget row and the card tail. The word is
 * pi's queue vocabulary, so the line reads as a member of pi's own queued
 * block, one row above it.
 */
export function pendingLine(
	agent: { agentId: string; label: string },
	completion: { status: CompletionStatus; output: string },
): string {
	const state = [outcomeWord(completion.status), "queued"].filter((part) => part !== undefined).join(" · ");
	const title = `Agent ${agentTitle(agent.agentId, agent.label)} (${state})`;
	const text = capPlain(head(completion.output), HEAD_MAX);
	return text ? `${title}: ${text}` : title;
}

/**
 * Which report a transcript message is — undefined when it is not one of our
 * notification cards. The identity is the `report_id` we put in `details` when
 * the report was handed to pi: an agent can report more than once (a resident
 * agent reports every turn), so the agent id alone cannot say which line a
 * landing card settles.
 */
export function reportOf(message: unknown): string | undefined {
	const m = message as { role?: unknown; customType?: unknown; details?: { report_id?: unknown } } | undefined;
	if (m?.role !== "custom" || m.customType !== NOTIFICATION_CUSTOM_TYPE) return undefined;
	return typeof m.details?.report_id === "string" ? m.details.report_id : undefined;
}

/** The slice of pi's session manager we read: the entries, and nothing else. */
export type Transcript = { getEntries(): readonly unknown[] };

/**
 * The reports the transcript proves were delivered.
 *
 * This is the fact the retry needs, and it is the reason this module no longer
 * mistakes "no observer reported a landing" for "lost". pi persists a custom
 * message as a `custom_message` entry (with our `details`) at the moment it
 * hands it to the model — the same moment the card appears — so the transcript
 * answers the question by itself, whether or not any handler of ours was
 * listening. A refactor that drops a subscription can cost an immediate line
 * update; it can no longer cost a report.
 *
 * A session with no transcript handle (an older host, a test that did not wire
 * one) yields nothing: unprovable, and the caller sends nothing rather than
 * guess — see reconcileReports.
 */
export function landedReports(session: Transcript | undefined): Set<string> {
	const landed = new Set<string>();
	if (!session) return landed;
	for (const entry of session.getEntries()) {
		const e = entry as { type?: unknown; customType?: unknown; details?: { report_id?: unknown } };
		if (e?.type !== "custom_message" || e.customType !== NOTIFICATION_CUSTOM_TYPE) continue;
		const id = e.details?.report_id;
		if (typeof id === "string") landed.add(id);
	}
	return landed;
}

interface PendingEntry {
	/** What the transcript will say once this report lands (notification.ts
	 *  stamps the same id into its `details`). */
	reportId: string;
	line: string;
	/** The report itself, kept so it can be handed to pi again: the line is
	 *  what the user sees, this is what the model must eventually receive. */
	report: PendingReport;
	/** When it was queued — a delivery started after a settle is still in
	 *  flight, and re-sending it would report the same result twice. */
	queuedAt: number;
	/** When it was last handed back for delivery, so a burst of settles inside
	 *  the retry delay cannot send the same report twice. */
	retriedAt?: number;
}

/** A retry is given this long to reach the transcript before the next settle is
 *  allowed to send it again: long enough that a landed card has settled its
 *  line, short enough that a lost retry is not waited on forever. */
const RETRY_COOLDOWN_MS = 5_000;

/** A report awaiting delivery, in the only shape driving it again needs. */
export interface PendingReport {
	/** Identifies the delivered message in the transcript (see landedReports). */
	reportId: string;
	agent: NotificationAgent;
	completion: AgentCompletion;
}

/**
 * The queued-report lines above the editor.
 *
 * One line per delivered-but-unconfirmed report, in completion order; a line
 * goes away when its card lands. Nothing else removes a line: a session that
 * dies mid-flight takes the widget with it.
 */
export class PendingReports {
	/** Null while detached between a reload's shutdown and its successor. */
	private ui: ExtensionUIContext | undefined;
	/** Insertion-ordered; the key exists so a report can be settled by id. */
	private readonly entries = new Map<number, PendingEntry>();
	private nextId = 1;
	private registered = false;
	private tui: { requestRender(): void } | undefined;

	private readonly retryCooldownMs: number;

	constructor(ui: ExtensionUIContext, opts: { retryCooldownMs?: number } = {}) {
		this.ui = ui;
		this.retryCooldownMs = opts.retryCooldownMs ?? RETRY_COOLDOWN_MS;
	}

	/** Whether anything is waiting — the caller's cue to skip reading the
	 *  transcript at all, which is the common case on every settle. */
	hasPending(): boolean {
		return this.entries.size > 0;
	}

	/** Show a report as queued — called the moment the notification is handed
	 *  to pi, i.e. before pi can have rendered its card. */
	add(agent: NotificationAgent, completion: AgentCompletion, reportId: string): void {
		this.entries.set(this.nextId++, {
			reportId,
			line: pendingLine(agent, completion),
			report: { reportId, agent, completion },
			queuedAt: Date.now(),
		});
		this.refresh();
	}

	/**
	 * Settle up with the transcript: retire what landed, hand back what did not.
	 *
	 * `landed` is the transcript's answer (landedReports), not our own memory of
	 * who reported in — which is the whole point. The retry exists because a
	 * delivery can be lost (Esc wipes the queue it rode, a run that fails to
	 * start drops it before it is queued), and neither loss is observable from
	 * an extension. Inferring "lost" from "we were not told" is what turned a
	 * missing observer into an endless loop; asking the transcript makes the
	 * report's presence the evidence and its absence the only reason to re-send.
	 *
	 * Two things keep one report from being sent twice. A report queued after
	 * the settle is on a delivery that has not had its turn yet, and a report
	 * retried moments ago may be on one right now — settles can arrive in bursts,
	 * and each arms its own timer.
	 *
	 * A retry cannot collide with a first attempt that is merely slow: a settle
	 * means the queue is empty (`_handlePostAgentRun` continues while
	 * `hasQueuedMessages()`), so a message still waiting in it never gets this
	 * far. The one exception is an aborted run outside the TUI, where abort
	 * leaves the queue alone — there the same result can be reported twice, which
	 * is the cheaper failure than a parent that never hears back.
	 */
	reconcile(
		landed: ReadonlySet<string>,
		queuedBefore: number,
		deliver: (report: PendingReport) => void,
	): { retired: number; handed: number } {
		const now = Date.now();
		let retired = 0;
		let handed = 0;
		for (const [id, entry] of this.entries) {
			if (landed.has(entry.reportId)) {
				this.entries.delete(id);
				retired++;
				continue;
			}
			if (entry.queuedAt > queuedBefore) continue;
			if (entry.retriedAt !== undefined && now - entry.retriedAt < this.retryCooldownMs) continue;
			entry.retriedAt = now;
			deliver(entry.report);
			handed++;
		}
		if (retired > 0) this.refresh();
		return { retired, handed };
	}

	/** Confirm from the message event immediately so the line disappears with
	 *  its card. This ends tracking, not just display; reconciliation is the
	 *  alternative confirmation path when the event is missed. */
	settle(message: unknown): void {
		const reportId = reportOf(message);
		if (!reportId) return;
		for (const [id, entry] of this.entries) {
			if (entry.reportId !== reportId) continue;
			this.entries.delete(id);
			this.refresh();
			return;
		}
	}

	/** Session shutdown: the widget goes with the session. */
	dispose(): void {
		this.entries.clear();
		this.releaseWidget();
	}

	/** Point the queued lines at another ui — same entries, new host.
	 *  `/reload` invalidates the old ui but not this list: a report queued
	 *  before the reload is still waiting for its card after it. Undefined
	 *  detaches (draw nothing) while no instance owns the state. */
	rebind(ui: ExtensionUIContext | undefined): void {
		this.releaseWidget();
		this.ui = ui;
		this.refresh();
	}

	private releaseWidget(): void {
		if (this.registered && this.ui) {
			try {
				this.ui.setWidget(WIDGET_KEY, undefined);
			} catch {
				// Stale runtime: its widgets went with it.
			}
		}
		this.registered = false;
		this.tui = undefined;
	}

	/** Register while lines exist, unregister when the last one lands. */
	private refresh(): void {
		if (!this.ui) return;
		if (this.entries.size === 0) {
			this.releaseWidget();
			return;
		}
		if (!this.registered) {
			this.ui.setWidget(
				WIDGET_KEY,
				(tui: unknown, theme: Theme) => {
					this.tui = tui as { requestRender(): void };
					return {
						render: (width: number) => this.render(theme, width),
						invalidate: () => {
							this.registered = false;
							this.tui = undefined;
						},
					};
				},
				{ placement: "aboveEditor" },
			);
			this.registered = true;
		}
		this.tui?.requestRender();
	}

	/** One dim line per queued report — pi's queued-message shape: single
	 *  physical line, capped to the terminal width. */
	private render(theme: Theme, width: number): string[] {
		return [...this.entries.values()].map((entry) =>
			structRow({
				prefix: " ",
				content: entry.line,
				width,
				styleContent: (capped) => theme.fg("dim", capped),
			}),
		);
	}
}
