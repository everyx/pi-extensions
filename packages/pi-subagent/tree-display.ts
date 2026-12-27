/**
 * pi-subagent — subtree display: where a child's telemetry lands.
 *
 * Every tree event resolves to exactly one surface:
 *   - forward → verbatim to my parent (depth + 1)
 *   - widget  → rows on the root widget
 *
 * There is no third "fold into the open card" case: every spawn is
 * non-blocking, so no card is ever open while its subtree runs.
 *
 * The interface is the test surface: drive events through onTreeEvent with
 * fake seams and assert forwarding and widget application.
 */

import { type AgentActivity, type AgentTreeEvent, TREE_STATUS_KEY } from "./event-interpret.js";
import type { LiveTree } from "./live-tree.js";
import { shared } from "./state.js";
import { resolveTreeAnchor } from "./tree-anchor.js";
import type { AgentWidget } from "./widget.js";

/** Apply an event to the local widget (pure data rows). `remove` is handled
 *  by the caller, which owns the cascade. */
function applyTreeEvent(widget: AgentWidget, event: AgentTreeEvent): void {
	switch (event.op) {
		case "add":
			widget.addNested({
				agentId: event.id,
				label: event.label,
				startedAt: event.startedAt,
				indent: event.depth,
				status: event.status,
				parentId: event.parent,
				model: event.model,
				thinking: event.thinking,
			});
			break;
		case "activity":
			widget.updateActivity(event.id, event.activity);
			break;
	}
}

interface SubtreeDisplay {
	/** Anchor + deliver one telemetry event to its single surface. */
	onTreeEvent(event: AgentTreeEvent): void;
}

export function createSubtreeDisplay(opts: {
	hasParent: boolean;
	/** Authoritative lifecycle state — updated for EVERY event, whatever the
	 *  display anchor. A sub-agent has no widget (rpc mode) but still must
	 *  know its own subtree is alive to decide its own teardown. */
	live: LiveTree;
	/** Widget access — the live one; undefined in non-TUI and before the first
	 *  spawn has built it. Must NOT create it: this seam outlives the execute
	 *  that wired it (a live child keeps reporting after spawn returned), so it
	 *  cannot hold a tool ctx — after a reload that ctx throws, and the throw
	 *  would surface inside an rpc stdout callback. Creation belongs to
	 *  agent_spawn's execute, the one place with a fresh ctx in hand. */
	getWidget(): AgentWidget | undefined;
	/** Parent seam: report verbatim upward (non-root only). */
	forward(event: AgentTreeEvent): void;
}): SubtreeDisplay {
	return {
		onTreeEvent(event: AgentTreeEvent): void {
			// Lifecycle first, and unconditionally: display routing must never
			// decide whether an agent is allowed to be torn down.
			const { removed } = opts.live.observe(event);
			switch (resolveTreeAnchor({ hasParent: opts.hasParent })) {
				case "forward":
					opts.forward(event.op === "add" ? { ...event, depth: event.depth + 1 } : event);
					return;
				case "widget": {
					const widget = opts.getWidget();
					if (!widget) return;
					if (event.op === "remove") {
						for (const id of removed) widget.remove(id, id === event.id ? event.status : "stopped");
						return;
					}
					applyTreeEvent(widget, event);
				}
			}
		},
	};
}

// ── Upward telemetry ─────────────────────────────────────
//
// A sub-agent's own spawns are invisible to the user: the only TUI is the root
// session's. Every node reports all its spawns upward over the same setStatus
// transport as @parent messages; intermediate nodes forward verbatim (depth + 1)
// and only the root applies them, as widget rows (SPEC: 显示面统一规则).

/** What an ended turn looks like on the tree above this process. */
export type CompletionReport = { op: "add"; status: "idle" } | { op: "remove"; status: "done" | "failed" | "stopped" };

/**
 * What to report upward when an agent's turn ends.
 *
 * A persistent agent that completed has not gone anywhere: its process stays
 * resident and `agent_send` can wake it. Removing its row would say the opposite
 * of the truth — the root would show nothing while a reachable agent idles
 * behind it — so it is reported as an `add` that flips the row to idle instead.
 * Everything else really is gone (stopped, failed, or a one-shot agent that
 * exited), and that is a `remove`.
 */
export function completionReport(
	agent: { persistent?: boolean },
	completion: { status: "completed" | "failed" | "stopped" },
): CompletionReport {
	if (agent.persistent && completion.status === "completed") return { op: "add", status: "idle" };
	return { op: "remove", status: completion.status === "completed" ? "done" : completion.status };
}

/** The upwards channel this process owns (see createTreeTelemetry). */
export interface TreeTelemetry {
	report(event: AgentTreeEvent): void;
	add(
		agent: { agentId: string; label: string; startedAt: number; model?: string; thinking?: string },
		status: "running" | "idle",
	): void;
	activity(agent: { agentId: string; getLatestActivity(): AgentActivity | undefined }): void;
	remove(agentId: string, status: "done" | "failed" | "stopped"): void;
}

export function createTreeTelemetry(hasParent: boolean, myAgentId: string): TreeTelemetry {
	/** The last status each id was reported with. Doubles as the gate for
	 *  activity/remove (an id we never reported upward has nothing to update),
	 *  and it is what keeps a status from being reported twice — a persistent
	 *  agent's completion and the idle flip that follows it are one fact, not
	 *  two. */
	const tracked = new Map<string, "running" | "idle">();
	const report = (event: AgentTreeEvent): void => {
		shared().ui?.setStatus(TREE_STATUS_KEY, JSON.stringify(event));
	};
	return {
		report,
		add(agent, status) {
			if (!hasParent) return;
			if (tracked.get(agent.agentId) === status) return;
			tracked.set(agent.agentId, status);
			const model = typeof agent.model === "string" ? agent.model.trim() : "";
			const thinking = typeof agent.thinking === "string" ? agent.thinking.trim() : "";
			// `parent` is my own id: I am the direct parent of every child I spawn.
			// Forwarding nodes pass the event through verbatim, so the link stays
			// anchored at the real parent however deep the chain runs.
			report({
				op: "add",
				id: agent.agentId,
				label: agent.label,
				startedAt: agent.startedAt,
				depth: 1,
				status,
				parent: myAgentId,
				...(model ? { model } : {}),
				...(thinking ? { thinking } : {}),
			});
		},
		activity(agent) {
			if (!tracked.has(agent.agentId)) return;
			const activity = agent.getLatestActivity();
			if (!activity) return;
			report({ op: "activity", id: agent.agentId, activity });
		},
		remove(agentId, status) {
			if (!tracked.delete(agentId)) return;
			report({ op: "remove", id: agentId, status });
		},
	};
}
