/**
 * pi-subagent — live output routing: where a running agent's output goes.
 *
 * Every update goes to the root widget (which owns the row) and to the tree
 * telemetry (which forwards it up or applies it, per the 显示面统一规则).
 * Both ignore agents outside their surface, so telling them unconditionally
 * costs nothing — and gating them on how the agent was spawned is the bug
 * this module exists to prevent.
 */

import type { AgentActivity } from "./event-interpret.js";

export interface LiveAgent {
	agentId: string;
	getLatestActivity(): AgentActivity | undefined;
}

export interface LiveSurfaces {
	/** The widget that holds the agent's row — a GETTER, because the widget is
	 *  created on first use (lazily, once per session): a captured reference
	 *  would be null for every update before that. */
	getWidget?: () => { updateActivity(agentId: string, activity: AgentActivity | undefined): void } | undefined;
	/** Telemetry for the agent's subtree (fold / forward / widget). */
	tree: { activity(agent: LiveAgent): void };
}

/** What the card body may be told about a running agent's activity. Waits
 *  imposed by a retry backoff or by the shared request-slot cap are excluded:
 *  the card body is a replayable activity stream and a wait has no replay
 *  meaning (event-interpret.ts). `NOT_FOR_CARD` is the runtime half of the same
 *  statement — the filter below reads it instead of re-listing kinds. */
export type CardActivity = Exclude<AgentActivity, { kind: "throttled" } | { kind: "gated" }>;

/** Kinds that never reach the card body: text arrives through onDelta, and a
 *  wait (retry backoff, slot queue) has no replay meaning. */
const NOT_FOR_CARD = new Set<AgentActivity["kind"]>(["text", "throttled", "gated"]);

/** The spawn tool's own card. Absent for a background spawn: no card exists. */
export interface CardSink {
	/** A streamed text delta (the card keeps its own accumulation). */
	delta(text: string): void;
	/** A thinking/tool transition. */
	activity(activity: CardActivity): void;
}

export interface LiveChannels {
	onDelta(agent: LiveAgent, delta: string): void;
	/** `undefined` retracts the row's transient activity (a cleared wait). */
	onActivity(agent: LiveAgent, activity: AgentActivity | undefined): void;
}

/** The runtime half of `CardActivity`: true when the card body can use this
 *  activity. The set is the single list of excluded kinds. */
function reachesCard(activity: AgentActivity): activity is CardActivity {
	return !NOT_FOR_CARD.has(activity.kind);
}

export function createLiveChannels(opts: { surfaces: LiveSurfaces; card?: CardSink }): LiveChannels {
	/** Both surfaces, every update, whatever the spawn looked like. */
	const publish = (agent: LiveAgent, activity: AgentActivity | undefined): void => {
		opts.surfaces.getWidget?.()?.updateActivity(agent.agentId, activity);
		opts.surfaces.tree.activity(agent);
	};

	return {
		onDelta(agent, delta) {
			publish(agent, agent.getLatestActivity());
			opts.card?.delta(delta);
		},
		onActivity(agent, activity) {
			publish(agent, activity);
			// Text arrives through onDelta — the card does not need it twice — and
			// waits are not activity; `undefined` has nothing to say either.
			if (activity && reachesCard(activity)) opts.card?.activity(activity);
		},
	};
}
