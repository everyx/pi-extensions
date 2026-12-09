/**
 * pi-subagent — AgentRegistry.
 *
 * Owns the set of running background agents and the "what happens when an
 * agent finishes" policy — bookkeeping that used to live inline in index.ts
 * tool executes (registry map + widget row + child process kept in sync in
 * three call sites: agent_spawn.execute, agent_stop.execute, session_shutdown).
 *
 * The registry depends on narrow seams — a notify callback and a widget
 * surface — so the completion policy is unit-testable without a pi API or a
 * TUI. AgentProcess satisfies RegisteredAgent structurally; index.ts adapts
 * the TUI widget via WidgetSurface.
 *
 * Policy (mirroring the previous inline wiring):
 *   - agent_stop is a deliberate user action → no notification (B6).
 *   - Timeout/hard-stop completions still notify with status "stopped" (B5).
 *   - Every terminal path cleans up exactly once (remove is idempotent).
 * Ordering note: the original wiring stopped the child *before* notifying on
 * the spawn-failure path (D15) but *after* notifying on the completion path;
 * complete() unifies both to notify → cleanup — no observable difference.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { WidgetResult } from "@everyx/pi-ui/widget.js";
import type { AgentCompletion, AgentStatus } from "./agent-process.js";
import { randomAgentName } from "./name-gen.js";
import { type AgentMessage, type RouteDecision, routeMessage } from "./protocol.js";

/** Narrow agent surface the registry needs — AgentProcess satisfies it. */
export interface RegisteredAgent {
	readonly agentId: string;
	readonly label: string;
	readonly model?: string;
	readonly thinking?: string;
	/** Resident after completion (idle) — explicit opt-in; complete() keeps it. */
	readonly persistent?: boolean;
	/** When this agent started. Reported up with a status change, so the row
	 *  above shows a real elapsed time even if it has to build the row from that
	 *  report. Optional: a fake in a test does not have to carry one. */
	readonly startedAt?: number;
	/** Lifecycle state (AgentProcess.status). The periodic usage sweep bills only
	 *  `running` agents: an idle resident has spent nothing since its wake was
	 *  billed, and a terminal one was billed on the way out. Optional for a
	 *  stand-in that has no lifecycle of its own. */
	readonly status?: AgentStatus;
	/** Deliver one in-tree message to this agent (AgentProcess.sendMessage). */
	sendMessage?: (text: string) => Promise<boolean>;
	stoppedByControl: boolean;
	/** Bill this agent's unaccounted spend through a caller-held handle
	 *  (AgentProcess.accountUsage): session shutdown needs it after the shared
	 *  handle is gone. Optional only for a stand-in with no session behind it. */
	accountUsage?: (sink?: ExtensionAPI, timeoutMs?: number) => Promise<void>;
	stop(): Promise<void>;
}

/** Narrow widget surface — index.ts adapts the TUI AgentWidget to it. */
export interface WidgetSurface {
	/** `status` = the row's lifecycle state at registration (background settle = running;
	 *  foreground resident = idle; waiting for a quota slot = queued — never a
	 *  terminal status: the widget's terminal cleanup removes such rows immediately).
	 *  `ahead` is the queue position, meaningful only for `queued`. */
	add(agent: RegisteredAgent, status?: "running" | "idle" | "queued", ahead?: number): void;
	/** `result` feeds the widget's lifetime progress meta; undefined = unknown. */
	remove(agentId: string, result?: WidgetResult): void;
	/** In-place status update (idle ⇄ running ⇄ queued for persistent agents). */
	setStatus?(agentId: string, status: "idle" | "running" | "queued"): void;
	/** Rewrite a waiting agent's queue line; undefined clears it. */
	setQueueNote?(agentId: string, ahead: number | undefined): void;
	/** A queued spawn was admitted: running, with its clock restarted. */
	setRunning?(agentId: string, startedAt: number): void;
	dispose(): void;
}

interface AgentRegistryDeps {
	/** Deliver a completion notification (index.ts wraps pi.sendMessage). */
	notify: (agent: RegisteredAgent, completion: AgentCompletion) => Promise<void> | void;
	/** Lazy surface access. Always present: lifecycle bookkeeping must not
	 *  depend on a TUI existing (the surface decides what it can draw). */
	getWidget?: () => WidgetSurface | null;
	/** This process is itself a child agent ("@parent" is deliverable upward). */
	hasParent?: boolean;
	/** A sub-agent slot was released (ended, stopped, or went idle). The quota
	 *  queue (index.ts) pumps here — the registry is the one place that knows a
	 *  run stopped occupying its pool, so every freeing path reports through one
	 *  seam instead of each caller remembering to. */
	onSlotFree?: () => void;
}

export class AgentRegistry {
	private readonly agents = new Map<string, RegisteredAgent>();
	private readonly notify: AgentRegistryDeps["notify"];
	private readonly getWidget: NonNullable<AgentRegistryDeps["getWidget"]>;
	private readonly hasParent: boolean;
	private readonly onSlotFree: () => void;
	/** Names handed out this session — re-roll on collision (pool ~200). */
	private readonly usedNames = new Set<string>();
	/** Ids taken by a spawn that has not registered yet (`claimAgentId`). */
	private readonly pendingClaims = new Set<string>();

	constructor(deps: AgentRegistryDeps) {
		this.notify = deps.notify;
		this.getWidget = deps.getWidget ?? (() => null);
		this.hasParent = deps.hasParent ?? false;
		this.onSlotFree = deps.onSlotFree ?? (() => {});
	}

	/**
	 * Short human-name id (max, zoe, kai…) — the LLM-facing agent reference
	 * for this session (agent_send targets, notification JSON). Names read
	 * as names (not machine codes) and cost ~1 token each; uniqueness is
	 * this session's live set (re-roll on collision).
	 */
	nextAgentId(): string {
		const name = randomAgentName(this.usedNames);
		this.usedNames.add(name);
		this.pendingClaims.add(name);
		return name;
	}

	/**
	 * Take `agentId` for a spawn that has not produced an agent yet.
	 *
	 * `lookup()` alone cannot answer this: pi runs the tool calls of one
	 * assistant message concurrently, and two resumes of the same session read
	 * the same sidecar id, so both would find it free (neither has registered
	 * yet) and the second `register()` would silently overwrite the first — an
	 * agent nobody can address or stop, whose completion removes the other one.
	 * A synchronous claim closes that window: whoever takes it first wins, and
	 * the loser falls back to a generated id.
	 *
	 * Availability stays "alive or in flight", never "ever used": a finished
	 * agent's id stays reusable, which is the whole point here.
	 */
	claimAgentId(agentId: string): boolean {
		if (this.agents.has(agentId) || this.pendingClaims.has(agentId)) return false;
		this.pendingClaims.add(agentId);
		// Keep it out of the random pool, so a later generated id cannot land on
		// a name that is already spoken for.
		this.usedNames.add(agentId);
		return true;
	}

	/** Hand back a claim whose spawn never produced an agent (failed, aborted,
	 *  threw) — otherwise a name stays reserved for the life of the process by a
	 *  spawn that never happened.
	 *
	 *  The name is deliberately NOT returned to the random pool: a generated id
	 *  that got mentioned in a failed call should not reappear later for something
	 *  else. Availability is the claim set, and that is what gets cleared. */
	releaseAgentId(agentId: string): void {
		this.pendingClaims.delete(agentId);
	}

	/** Track a background agent: registry entry + widget row. The claim taken at
	 *  spawn time ends here — the map is the authority from now on.
	 *
	 *  `queued` is a real tracked state: a spawn the quota made wait is
	 *  addressable (agent_stop/agent_send must find it) and visible (the widget
	 *  says `queued (n ahead)`), but it is NOT admitted — it has no child, so the
	 *  quota count (admitted()) skips it until spawnAndSend runs. */
	register(agent: RegisteredAgent, status: "running" | "idle" | "queued" = "running", ahead?: number): void {
		this.pendingClaims.delete(agent.agentId);
		this.agents.set(agent.agentId, agent);
		this.getWidget()?.add(agent, status, ahead);
	}

	lookup(agentId: string): RegisteredAgent | undefined {
		return this.agents.get(agentId);
	}

	/**
	 * Completion policy + cleanup, single choke point. Notifies unless the
	 * stop was user-controlled; always removes the bookkeeping and stops the
	 * child (idempotent — safe for never-registered spawn failures and for
	 * completions arriving after stopAndRemove). A persistent agent that
	 * completed stays registered (idle, process resident) — agent_stop
	 * removes it later.
	 */
	async complete(agent: RegisteredAgent, completion: AgentCompletion): Promise<void> {
		const notify = () => (agent.stoppedByControl ? Promise.resolve() : this.notify(agent, completion));
		if (agent.persistent && completion.status === "completed") {
			try {
				// A failed notification must never kill a resident agent — the
				// idle row stays (addressable), the agent stays up.
				await Promise.resolve(notify()).catch(() => {});
			} finally {
				// Resident — no remove, no stop. The widget row flips to idle so
				// the agent stays addressable (agent_stop removes it later).
				this.getWidget()?.setStatus?.(agent.agentId, "idle");
				// Its turn is over: the slot it held goes back to the pool, exactly as
				// it does when a non-persistent agent is removed below.
				this.onSlotFree();
			}
			return;
		}
		try {
			await notify();
		} finally {
			this.remove(agent.agentId, completion.status === "completed" ? "done" : completion.status);
			await agent.stop().catch(() => {});
		}
	}

	/**
	 * Route one message against my direct children (pure; the caller — the
	 * agent_send execute or the inbound handler — acts on the decision:
	 * deliver to a child / inject the parent LLM / error).
	 */
	route(msg: AgentMessage): RouteDecision {
		return routeMessage(msg, [...this.agents.keys()], this.hasParent);
	}

	/** Point-to-point delivery to a direct child by exact id. */
	async deliver(target: string, text: string): Promise<boolean> {
		const agent = this.agents.get(target);
		if (!agent?.sendMessage) return false;
		const ok = await agent.sendMessage(text);
		// A delivered message woke an idle persistent agent — the widget row
		// flips back to running (spinner resumes), and any queued-delivery note
		// goes away: the message is not waiting for anything any more.
		if (ok) {
			this.getWidget()?.setQueueNote?.(target, undefined);
			this.getWidget()?.setStatus?.(target, "running");
		}
		return ok;
	}

	/** The agents the quota counts: `running` (first turn under way, or a woken
	 *  resident). A queued spawn, an idle resident and a terminal agent are not
	 *  admitted — none of them is driving a model request (SPEC: 子代理数量配额). */
	admitted(): number {
		let n = 0;
		for (const agent of this.agents.values()) if (agent.status === "running") n++;
		return n;
	}

	/** A queued spawn was admitted: its row leaves the queue for the running
	 *  state, with its clock restarted at admission (agent-process.ts). */
	markRunning(agentId: string): void {
		this.getWidget()?.setQueueNote?.(agentId, undefined);
		this.getWidget()?.setRunning?.(agentId, this.agents.get(agentId)?.startedAt ?? Date.now());
	}

	/** An idle persistent agent's message is waiting for a slot: the agent
	 *  itself stays idle (it is not running and holds nothing) — only the row
	 *  says a delivery is pending. */
	markQueued(agentId: string): void {
		this.getWidget()?.setStatus?.(agentId, "queued");
	}

	/** Rewrite one waiting agent's queue position (a pump moved the line). */
	markAhead(agentId: string, ahead: number): void {
		this.getWidget()?.setQueueNote?.(agentId, ahead);
	}

	/** Flip a persistent agent's widget row back to idle (wake finished). A
	 *  canceled queued delivery lands here too, so the note goes with it. */
	markIdle(agentId: string): void {
		this.getWidget()?.setQueueNote?.(agentId, undefined);
		this.getWidget()?.setStatus?.(agentId, "idle");
		this.onSlotFree();
	}

	/** agent_stop path: graceful stop + removal (no notification).
	 *  Returns whether an agent was actually stopped (false when it finished
	 *  between lookup and removal). A rejecting stop() propagates — the
	 *  caller (agent_stop.execute) surfaces it as a tool error, matching
	 *  the original wiring. */
	async stopAndRemove(agentId: string): Promise<boolean> {
		const agent = this.agents.get(agentId);
		if (!agent) return false;
		await agent.stop();
		this.remove(agentId, "stopped");
		return true;
	}

	/** Agents still tracked, as `@id — label` — what a session end would take
	 *  down. Read before shutdown() so the fact can outlive the processes. */
	survivors(): string[] {
		return [...this.agents.values()].map((a) => `@${a.agentId} — ${a.label}`);
	}

	/** Every tracked agent (the same set shutdown() stops). Session shutdown
	 *  bills each one's last turn before it lets them go. */
	tracked(): RegisteredAgent[] {
		return [...this.agents.values()];
	}

	/** Stop everything (session shutdown). */
	async shutdown(): Promise<void> {
		for (const agent of this.agents.values()) {
			void agent.stop();
		}
		this.agents.clear();
		this.getWidget()?.dispose();
	}

	private remove(agentId: string, result?: WidgetResult): void {
		// Only touch the widget for agents we actually tracked — a spawn-
		// failure completion never registered, so delete() returns false and
		// the widget stays untouched (no spurious requestRender).
		if (!this.agents.delete(agentId)) return;
		this.getWidget()?.remove(agentId, result);
		// Whatever this agent was holding goes back to the pool.
		this.onSlotFree();
	}
}
