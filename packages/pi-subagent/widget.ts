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
import type { AgentProcess } from "./agent-process.js";
import type { AgentActivity } from "./event-interpret.js";
import { agentTitle } from "./views.js";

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
	 * foreground resident = idle). Never derived from agent.status: at
	 * resident time the process is already "completed", and a terminal row
	 * status is removed by the widget's terminal cleanup on the spot.
	 * No-op when the row is already present. */
	add(agent: AgentProcess, status: "running" | "idle" = "running"): void {
		this.widget.add({
			id: agent.agentId,
			title: agentTitle(agent.agentId, agent.label),
			startedAt: agent.startedAt,
			status,
			// idle means there is no live output right now — a fragment left over
			// from before the pause reads as current work, which is the opposite of
			// what the row is saying. The name row still carries addressability.
			rows: status === "idle" ? [] : activityToRows(agent.getLatestActivity()),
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
	}): void {
		const idle = agent.status === "idle";
		this.widget.upsert({
			id: agent.agentId,
			title: agentTitle(agent.agentId, agent.label),
			startedAt: agent.startedAt,
			status: idle ? "idle" : "running",
			indent: agent.indent,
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

	/** Update one row's status in place (idle ⇄ running for persistent agents). */
	setStatus(agentId: string, status: WidgetStatus): void {
		// Going idle drops the live-output line: it describes work that is not
		// running any more, so keeping it shows the reader something that is both
		// stale and misleading. Cleared here, at the data layer, rather than in the
		// renderer: waking the agent must not flip the old text back on before it
		// has produced anything new.
		if (status === "idle") this.widget.updateRows(agentId, []);
		this.widget.updateStatus(agentId, status);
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
	// A slot wait is this machine's queue, not the provider's backoff, but it is
	// the same kind of fact: waiting, not working. The numbers say how crowded
	// the cap is, so a stuck-looking row is legible as a queue. Kept short on
	// purpose — the row is tail-truncated, and `(2/3)` is the part that must
	// survive on a narrow terminal.
	if (activity.kind === "gated") {
		return [{ style: "thinking", content: `waiting: slot ${activity.held}/${activity.max}` }];
	}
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
