/**
 * pi-subagent — AgentWidget.
 *
 * Persistent above-editor widget showing one status line per tracked agent:
 * `⠋ label (42.0s)`, plus a latest-activity excerpt line aligned under the
 * label. Backed by the shared pi-ui StatusWidget (generic foreground
 * indicator for background work); the agent-specific part is the row data
 * (AgentProcess → WidgetItem) and the activity excerpt.
 *
 * Tracked: background agents (direct or nested under a background ancestor)
 * and persistent foreground agents. A foreground card's whole subtree is
 * folded into that card's meta counters instead — one subtree, one surface.
 */

import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import type { WidgetResult, WidgetRow, WidgetStatus } from "@everyx/pi-ui/widget.js";
import { StatusWidget } from "@everyx/pi-ui/widget.js";
import { normalizeMeta } from "@everyx/pi-ui/width.js";
import type { AgentProcess } from "./agent-process.js";
import type { AgentActivity } from "./event-interpret.js";
import { agentTitle } from "./views.js";

/** The line under a waiting agent's row: how far it is from the slot it is
 *  waiting for. Short on purpose — the row is tail-truncated, and `(2 ahead)`
 *  is the half that has to survive on a narrow terminal. */
export function queuedRows(ahead: number): WidgetRow[] {
	return [{ style: "thinking", content: `queued (${ahead} ahead)` }];
}

/** Identity meta for a widget row: resolved model then thinking, skipping blanks. */
function agentMeta(model?: string, thinking?: string): string[] | undefined {
	return normalizeMeta([typeof model === "string" ? model : "", typeof thinking === "string" ? thinking : ""]);
}

export class AgentWidget {
	private readonly widget: StatusWidget;

	constructor(ui: ExtensionUIContext) {
		// Widget title marks the strip as the Agent plugin's background tasks
		// (v1.2.0 style) so users recognize it at a glance.
		this.widget = new StatusWidget(ui, "Agents");
	}

	/** Hand the rows to another ui after a reload (see StatusWidget.rebind).
	 *  Undefined detaches: the rows stay, drawing stops. */
	rebind(ui: ExtensionUIContext | undefined): void {
		this.widget.rebind(ui);
	}

	/** Track an agent row. `status` is the row's lifecycle state at
	 * registration — the caller knows it (background settle = running,
	 * foreground resident = idle, waiting for a quota slot = queued). `ahead`
	 * is the queue position, used only for `queued`. Never derived from
	 * agent.status: at resident time the process is already "completed", and a
	 * terminal row status is removed by the widget's terminal cleanup on the
	 * spot. No-op when the row is already present. */
	add(agent: AgentProcess, status: "running" | "idle" | "queued" = "running", ahead?: number): void {
		const meta = agentMeta(agent.model, agent.thinking);
		this.widget.add({
			id: agent.agentId,
			title: agentTitle(agent.agentId, agent.label),
			startedAt: agent.startedAt,
			status,
			...(meta ? { meta } : {}),
			// idle means there is no live output right now — a fragment left over
			// from before the pause reads as current work, which is the opposite of
			// what the row is saying. The name row still carries addressability.
			// queued follows the same rule (there is no work yet): its one line is
			// the queue position, rewritten by setQueueNote as the queue moves.
			rows:
				status === "idle"
					? []
					: status === "queued"
						? queuedRows(ahead ?? 0)
						: activityToRows(agent.getLatestActivity()),
		});
	}

	/** Track a nested agent (tree telemetry from a descendant's own spawns):
	 *  pure data — no local AgentProcess behind the row. Upsert, not add: a
	 *  persistent descendant is reported twice (running when its spawn settles,
	 *  idle when it goes resident), and the second report is the row's state. */
	addNested(agent: {
		agentId: string;
		label: string;
		startedAt: number;
		indent: number;
		status: "running" | "idle";
		/** Direct parent's agent id — absent when the reporter predates the field. */
		parentId?: string;
		/** Resolved identity carried by telemetry — absent from older reporters. */
		model?: string;
		thinking?: string;
	}): void {
		const idle = agent.status === "idle";
		const meta = agentMeta(agent.model, agent.thinking);
		this.widget.upsert({
			id: agent.agentId,
			title: agentTitle(agent.agentId, agent.label),
			startedAt: agent.startedAt,
			status: idle ? "idle" : "running",
			indent: agent.indent,
			...(meta ? { meta } : {}),
			// Same rule as add(): a descendant reported idle keeps its activity
			// lines from the running phase otherwise, because upsert() only replaces
			// rows it is given. Empty is explicit here — undefined would keep them.
			...(idle ? { rows: [] } : {}),
		});
	}

	/** Drop one row. Cascading is NOT this surface's job: which agents die
	 *  together is lifecycle truth (live-tree.ts), and a view only draws what
	 *  it is told to draw. */
	remove(agentId: string, result?: WidgetResult): void {
		this.widget.remove(agentId, result);
	}

	/** Update one row's status in place (idle ⇄ running ⇄ queued — the last one
	 *  for a persistent agent whose message is waiting for a quota slot). */
	setStatus(agentId: string, status: WidgetStatus): void {
		// Going idle drops the live-output line: it describes work that is not
		// running any more, so keeping it shows the reader something that is both
		// stale and misleading. Cleared here, at the data layer, rather than in the
		// renderer: waking the agent must not flip the old text back on before it
		// has produced anything new.
		if (status === "idle") this.widget.updateRows(agentId, []);
		this.widget.updateStatus(agentId, status);
	}

	/**
	 * A queued row's position changed, or it left the queue: `undefined` clears
	 * the note. One list feeds every row, so when the head leaves, every entry
	 * behind it moves up — the caller rewrites them from their positions after
	 * a pump instead of trying to keep a counter.
	 */
	setQueueNote(agentId: string, ahead: number | undefined): void {
		this.widget.updateRows(agentId, ahead === undefined ? [] : queuedRows(ahead));
	}

	/**
	 * A queued spawn was admitted: flip the row to running and restart its clock.
	 * The wait before the child accepted its task is not the agent's run time —
	 * and `timeoutMs` does not include it either (agent-process.ts starts that
	 * clock at admission).
	 */
	setRunning(agentId: string, startedAt: number): void {
		this.widget.updateRows(agentId, []);
		this.widget.start(agentId, startedAt);
	}

	/** Update one row's live working output (activity excerpt). */
	updateActivity(agentId: string, activity: AgentActivity | undefined): void {
		this.widget.updateRows(agentId, activityToRows(activity));
	}

	/** Clear everything (session shutdown). */
	dispose(): void {
		this.widget.dispose();
	}
}

/** Map the latest activity to structured widget rows (pure data, not
 *  formatted). Width is unknown here — the widget render layer clips to the
 *  terminal width (width-aware tail truncation). Tool args are flattened to
 *  one line at this layer; text activity is passed through as-is (its
 *  newlines are flattened by clipTail at render time — both paths keep the
 *  zero-width-\n over-wide collapse impossible). */
export function activityToRows(activity: AgentActivity | undefined): WidgetRow[] {
	if (!activity) return [];
	if (activity.kind === "thinking") return [{ style: "thinking", content: "Thinking..." }];
	// A retry backoff is waiting, not working — the row says so, so silence is
	// not read as a hung agent. Seconds, because the row is read at a glance
	// and milliseconds are noise there.
	if (activity.kind === "throttled") {
		const secs = Math.round(activity.delayMs / 1000);
		// `baseDelayMs: 0` is a legal config: "in 0s" is a wait with no wait in
		// it, so the phrase is dropped rather than printed as a zero.
		const wait = secs > 0 ? ` in ${secs}s` : "";
		const why = activity.reason ? `: ${activity.reason}` : "";
		return [
			{
				style: "thinking",
				content: `retry ${activity.attempt}/${activity.maxAttempts}${wait}${why}`,
			},
		];
	}
	// Tool args can carry multi-line payloads (e.g. write) — flatten newlines
	// into a single excerpt line (tail truncation happens at render time).
	if (activity.kind === "tool")
		return [{ style: "tool", content: `${activity.name}: ${activity.args.replace(/\s+/g, " ")}` }];
	return [{ style: "text", content: activity.text }];
}
