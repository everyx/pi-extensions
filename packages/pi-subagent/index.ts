/**
 * pi-subagent — spawn isolated sub‑agent pi instances + in-tree messaging.
 *
 * Architecture:
 *   index.ts          — tool registration (agent_spawn / agent_stop / agent_send) + routing glue
 *   protocol.ts       — pure JSONL protocol layer + in-tree routing (tested)
 *   rpc-client.ts     — stateful thin JSONL client (spawn + transport)
 *   event-interpret.ts— raw RpcEvent → AgentEvent adapter (pure, tested)
 *   agent-process.ts  — AgentProcess: one resident `pi --mode rpc` child, semantic API
 *   registry.ts       — AgentRegistry: lifecycle + completion policy + routing (tested)
 *   model.ts          — model-spec → ResolvedModel (testable)
 *   name-gen.ts       — short human-readable agent ids (tested)
 *   spawn-session.ts  — spawn lifecycle (fg/bg/persistent) + outcome classification (tested)
 *   tree-anchor.ts    — where a tree event lands: forward or widget (tested)
 *   tree-display.ts   — subtree display anchor: fold / forward / widget (显示面统一规则)
 *   completion.ts     — handing a report to the conversation that owns it
 *                       (deliverNotification / notifyWake / finishFailedWake)
 *   notification.ts   — completion-notification payloads (notifyCompletion)
 *   pending.ts        — queued-report lines: a notification that pi has not
 *                       delivered yet (tested)
 *   types.ts          — shared tool-output / notification shapes
 *   views.ts          — tool card views (single source for the three cards)
 *   card.ts           — notification card wrappers (via pi-ui)
 *   render.ts         — notification card renderer (message surface)
 *   widget.ts         — Agents status widget
 *
 * Every sub‑agent is a resident `pi --mode rpc` child with a persisted
 * session. agent_spawn returns an agent_id immediately and the result arrives
 * as a completion notification (`customType: "subagent-notification"`,
 * deliverAs "steer"). agent_send messages flow along tree edges
 * (parent↔child); persistent agents stay resident (idle, zero token) and can
 * be woken by a message.
 */

import * as os from "node:os";
import * as path from "node:path";
import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	type AgentCompletion,
	AgentProcess,
	canDelegate,
	childEnv,
	readDepth,
	resumePathError,
} from "./agent-process.js";
import { deliverNotification, finishFailedWake, notifyWake, reconcileReports } from "./completion.js";
import { canceledWakeResult, notStartedError, queuedSpawnResult, queuedWakeResult, TOOL_COPY } from "./copy.js";
import { MSG_STATUS_KEY } from "./event-interpret.js";
import { createLiveChannels } from "./live-output.js";
import { createLiveTree } from "./live-tree.js";
import { resolveSpawnSelection, SUBAGENT_MODEL_ENV, SUBAGENT_THINKING_ENV, THINKING_LEVELS } from "./model.js";
import { NOTIFICATION_CUSTOM_TYPE } from "./notification.js";
import { PendingReports } from "./pending.js";
import { type AgentMessage, formatFrom, stripIdRef } from "./protocol.js";
import { MAX_AGENTS_ENV, type QueueClaim, type QueueEntry, readMaxAgents, SpawnQueue } from "./quota.js";
import { AgentRegistry, type RegisteredAgent, type WidgetSurface } from "./registry.js";
import { renderNotification, renderSubagentMessage } from "./render.js";
import { resolveSpawnId, writeIdentity } from "./session-identity.js";
import {
	CANCELED_BEFORE_START,
	finishWhenDrained,
	runSpawnSession,
	type SpawnOutcome,
	type SpawnSessionAgent,
} from "./spawn-session.js";
import { ownedByConversation, readState, type StatusSink, type SubagentState, shared, writeState } from "./state.js";
import { completionReport, createSubtreeDisplay, createTreeTelemetry } from "./tree-display.js";
import type { SubagentDetails } from "./types.js";
import { usageEnabled } from "./usage-accounting.js";
import { atId, sendView, spawnVerb, spawnView, stopView } from "./views.js";
import { AgentWidget } from "./widget.js";

// ─── Running background agents registry ─────────────────────

/** Expand a leading `~` (pi's own expandTildePath only normalizes). */
function expandTilde(p: string): string {
	return p === "~" || p.startsWith("~/") ? path.join(os.homedir(), p.slice(2)) : p;
}

/**
 * Agent sessions directory: `<agentDir>/subagent-sessions` by default
 * (agentDir honors PI_CODING_AGENT_DIR like pi itself), overridable via
 * PI_SUBAGENT_SESSION_DIR. Kept outside pi's standard session tree so
 * `pi -r` stays clean; resume goes through the main session via the
 * session path on the notification / tool result.
 */
function resolveSubagentSessionDir(): string {
	const override = process.env.PI_SUBAGENT_SESSION_DIR;
	if (override) return expandTilde(override);
	const agentDir = process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
	return path.join(expandTilde(agentDir), "subagent-sessions");
}

const SUBAGENT_SESSION_DIR = resolveSubagentSessionDir();

// ─── In-tree identity ──────────────────────────────────────

/** This process's agent id ("" = root session). Injected by the parent at spawn. */
const MY_AGENT_ID = process.env.PI_SUBAGENT_AGENT_ID ?? "";
/** I am a child agent when an identity was injected (root children get "a1"…). */
const HAS_PARENT = MY_AGENT_ID !== "";

/** How deep this session sits in a delegation tree (root = 0). */
const MY_DEPTH = readDepth(process.env.PI_SUBAGENT_DEPTH);
/** How deep delegation may go. Default 1: the parent delegates, the child
 *  executes — a child that re-delegates turns one task into an unbounded tree
 *  nobody is watching. Raise it deliberately with PI_SUBAGENT_MAX_DEPTH. */
const MAX_DEPTH = readDepth(process.env.PI_SUBAGENT_MAX_DEPTH, 1);

/** Default child model/thinking; read once at process start like the other env knobs. */
const ENV_DEFAULT_MODEL = process.env[SUBAGENT_MODEL_ENV];
const ENV_DEFAULT_THINKING = process.env[SUBAGENT_THINKING_ENV];

/** How long to let pi hand settle-time messages to the model before deciding a
 *  report was lost — long enough for a queued delivery to land and settle its
 *  line, short enough that a lost report arrives in the same breath. */
const REDELIVERY_DELAY_MS = 500;

/** How often a running agent's spend is swept into the parent's totals.
 *
 *  The reader is a footer a human looks at, so the period is set by human
 *  patience, not by the write: 5s is fast enough that a long child never looks
 *  like it is spending nothing, and slow enough that a 20-minute child costs 240
 *  cheap reads instead of thousands. Cheap is literal — every read carries the
 *  ledger's cursor (`since`), so the child answers with the turn's tail rather
 *  than the whole session, and a sweep of an agent that spent nothing since the
 *  last one writes no record at all. */
const USAGE_SCAN_INTERVAL_MS = 5000;

/** How long one sweep may spend reading a single child.
 *
 *  A missed cycle costs one period, not a record (the cursor does not move on a
 *  failed read, so the next sweep asks again) — which makes the sweep the most
 *  impatient caller there can be. It is not as short as the terminal paths'
 *  1500ms because a child's first sweep is still a whole-session read; it is not
 *  as long as the RPC's 10s default because sweeps queue in front of a
 *  completion (one bill at a time per agent) and `setInterval` enqueues whether
 *  or not the previous read came back — so the bound that matters is "a couple
 *  of sweeps plus the terminal bill's own 1500ms", not the 5s period. */
const USAGE_SCAN_TIMEOUT_MS = 2000;

/** How long a detached state waits for its successor before giving up on it.
 *  A reload normally adopts within milliseconds, but a reload can also install
 *  packages first — and if the new version no longer ships pi-subagent, nobody
 *  is coming. Agents left running past that point are unreachable: alive,
 *  burning tokens, unreadable from any session, so they stop. Generous on
 *  purpose: the failure it prevents is a leak, not a stall. */
const ORPHAN_GRACE_MS = 120_000;

/** How long session shutdown waits for each running agent to report its last
 *  turn's spend. Deliberately well under the 10s RPC default: exit is stuck on
 *  this path, one call per agent, and the numbers it recovers are a
 *  convenience for `/session` — a wedged child must not add 10s per agent to
 *  the user's exit. 1.5s covers a healthy child's incremental `get_entries`; a
 *  child too big or too wedged to answer in that window loses the record, and
 *  losing it is what this bound buys. */
const SHUTDOWN_BILL_TIMEOUT_MS = 1500;

/**
 * Hard ceiling on the whole billing step above.
 *
 * `Promise.all` already bounds it at 1.5s — but only as long as every
 * implementation of the seam honours the timeout it is given. This is the
 * structural version: however `accountUsage` is written (a promise that never
 * settles, a future caller that forgets the bound), the session still stops its
 * agents within ~2s of shutdown starting.
 */
const SHUTDOWN_BILL_WAIT_MS = 2000;

/**
 * The widget, the queued lines and the child→parent UI handle live on the
 * shared state rather than in module bindings — `/reload` re-imports this
 * module while the objects themselves keep running (state.ts has the why).
 * Same lazy doctrine as before: created on first use, tui mode only.
 */
function ensurePending(ctx: { mode: string; ui: unknown }): void {
	const s = shared();
	if (s.pending || ctx.mode !== "tui") return;
	// biome-ignore lint/suspicious/noExplicitAny: ExtensionUIContext shape from pi
	s.pending = new PendingReports(ctx.ui as any);
}

function ensureWidget(ctx: { mode: string; ui: unknown }): AgentWidget | null {
	// Only call this where the ctx is fresh (a tool execute). Reading `ctx.ui`
	// after a reload throws "extension ctx is stale", so callers that may run
	// outside an execute — the tree seam — read `shared().widget` instead.
	captureUi(ctx);
	const s = shared();
	if (s.widget) return s.widget;
	if (ctx.mode !== "tui") return null;
	// biome-ignore lint/suspicious/noExplicitAny: ExtensionUIContext shape from pi
	s.widget = new AgentWidget(ctx.ui as any);
	return s.widget;
}

/**
 * Refresh the child→parent handle from any tool execute. Every execute runs
 * with a UI context (rpc children too — their setStatus emits the
 * extension_ui_request event stream the parent consumes), and a sub-agent
 * must have run its own execute before it can spawn children, so the ref
 * is always warm before any inbound @parent message needs to go up.
 */
function captureUi(ctx: { mode: string; ui: unknown }): void {
	shared().ui = ctx.ui as StatusSink;
}

/**
 * Registry seam. Lifecycle always runs — the live tree is updated whether or
 * not a TUI exists — and drawing is the only part that needs a widget.
 *
 * Keeping these together (rather than skipping the whole adapter in rpc mode)
 * is what makes the drain rule mode-independent: every sub-agent runs headless
 * and would otherwise never forget a dead child, waiting on it forever.
 */
function widgetSurface(): WidgetSurface {
	const s = shared();
	const w = s.widget;
	return {
		add: (agent, status = "running", ahead) => {
			// A queued agent is not alive yet: it has no child, so it must not
			// enter the live tree (whose whole job is to decide whether an agent's
			// subtree keeps it held). Its row is the only surface it belongs to.
			if (status !== "queued") s.liveTree.add(agent.agentId, MY_AGENT_ID);
			w?.add(agent as AgentProcess, status, ahead);
		},
		// A dead agent's whole subtree is dead: the processes die with it and
		// never report their own removal, so row cleanup follows the same
		// cascade the live tree just computed.
		remove: (agentId, result) => {
			const ids = s.liveTree.remove(agentId);
			if (!w) return;
			// The agent's own row goes even when the tree never held it: a queued
			// spawn is tracked (it has a row) but is not alive (no tree entry), so
			// the cascade alone would leave its row behind.
			w.remove(agentId, result);
			for (const id of ids) if (id !== agentId) w.remove(id, "stopped");
		},
		setStatus: (agentId, status) => {
			w?.setStatus(agentId, status);
			// `queued` is a display-only state: a not-yet-started agent has nothing
			// to report upward (the tree above only hears about agents that exist).
			if (status === "queued") return;
			// A resident agent's row outlives its turn, so a status change is news
			// for the tree above: idle when the turn ended, running when a message
			// woke it. Only agents we still track — a row for one we let go is not a
			// state change anyone should hear about (and `add` would invent one).
			//
			// No conversation generation here, unlike every other long-lived path,
			// because of two facts that hold today: a root (`hasParent === false`)
			// returns on the first line of `add`, so its `tracked` never fills; and
			// the only process that does report upward is an rpc child, which cannot
			// switch sessions — its parent only ever sends prompt/steer/get_*. If rpc
			// children ever gain `new_session` (today only a third-party command can
			// reach `ctx.reload()`), this must take the same `convGen` as
			// `ownedByConversation`, or an old conversation's rows would be reported
			// into the next one.
			const agent = s.registry.lookup(agentId);
			// The real start time, not `Date.now()`: a row that has to be built from
			// this report would otherwise show (0.0s) — a wrong number that today
			// only goes unnoticed because an existing row keeps its own.
			if (agent) {
				s.tree.add(
					{
						agentId,
						label: agent.label,
						startedAt: agent.startedAt ?? Date.now(),
						model: agent.model,
						thinking: agent.thinking,
					},
					status,
				);
			}
		},
		setQueueNote: (agentId, ahead) => w?.setQueueNote(agentId, ahead),
		setRunning: (agentId, startedAt) => w?.setRunning(agentId, startedAt),
		dispose: () => w?.dispose(),
	};
}

/**
 * The tree seam's widget source: the live widget, or nothing.
 *
 * Deliberately ctx-free. A child's telemetry arrives on an rpc stdout
 * callback that outlives the execute that wired it, and after a reload any
 * captured tool ctx throws "extension ctx is stale" — an uncaught throw there
 * ends the host process. `shared().widget` is already the whole answer;
 * creating it is agent_spawn's job, where a fresh ctx exists.
 */
export function treeWidget(): AgentWidget | undefined {
	return shared().widget ?? undefined;
}

// ─── Tool parameter schemas ──────────────────────────────

/** agent_spawn tool params (schema static shape). */
interface SpawnParams {
	prompt: string;
	label: string;
	model?: string;
	thinking?: string;
	tools?: string[];
	timeoutMs?: number;
	persistent?: boolean;
	/** Existing session file to continue (see agent_spawn.resume). */
	resume?: string;
}

/** agent_stop tool params. */
interface StopParams {
	agent_id: string;
}

/** agent_send tool params. */
interface SendParams {
	to: string;
	message: string;
}

// agent_spawn parameter fields — one set, every session. Descriptions live in
// copy.ts (one reviewable block); a parameter whose name says it all has none.
const spawnCopy = TOOL_COPY.agent_spawn;
const SpawnPromptField = Type.String();
const SpawnLabelField = Type.String();
const SpawnModelField = Type.Optional(Type.String({ description: spawnCopy.paramDescriptions.model }));
const SpawnThinkingField = Type.Optional(
	StringEnum(THINKING_LEVELS, {
		description: spawnCopy.paramDescriptions.thinking,
	}),
);
const SpawnToolsField = Type.Optional(Type.Array(Type.String(), { description: spawnCopy.paramDescriptions.tools }));
const SpawnTimeoutField = Type.Optional(
	Type.Integer({ minimum: 1, description: spawnCopy.paramDescriptions.timeoutMs }),
);

/**
 * Every spawn returns immediately: the call hands back an agent id and the
 * result arrives as a notification. Nothing waits on a child, so the caller's
 * turn never blocks on a sub-agent — the same shape at every depth.
 *
 * `persistent` is orthogonal: it decides what happens AFTER a result (stay
 * resident for follow-ups vs exit), not whether the spawn waits. A sub-agent's
 * residents live as long as the sub-agent does.
 */
export function buildSpawnParamsSchema(): ReturnType<typeof Type.Object> {
	return Type.Object({
		prompt: SpawnPromptField,
		label: SpawnLabelField,
		model: SpawnModelField,
		thinking: SpawnThinkingField,
		tools: SpawnToolsField,
		timeoutMs: SpawnTimeoutField,
		resume: Type.Optional(Type.String({ description: spawnCopy.paramDescriptions.resume })),
		persistent: Type.Optional(Type.Boolean({ description: spawnCopy.paramDescriptions.persistent })),
	});
}

const SpawnParamsSchema = buildSpawnParamsSchema();

const StopParamsSchema = Type.Object({
	agent_id: Type.String({ description: TOOL_COPY.agent_stop.paramDescriptions.agent_id }),
});

const SendParamsSchema = Type.Object({
	to: Type.String({ description: TOOL_COPY.agent_send.paramDescriptions.to }),
	message: Type.String(),
});

// ─── Helpers ─────────────────────────────────────────────────

function toErrorResult(err: unknown): {
	content: { type: "text"; text: string }[];
	details: Record<string, unknown>;
	isError: true;
} {
	const message = err instanceof Error ? err.message : String(err);
	return {
		content: [{ type: "text", text: message }],
		details: { error: message },
		isError: true,
	};
}

/** Spawn-failure tool result: isError + the reason (LLM + user card share it). */
function spawnErrorResult(
	started: { error: string },
	extra: Record<string, unknown> = {},
): { content: { type: "text"; text: string }[]; details: Record<string, unknown>; isError: true } {
	return {
		content: [{ type: "text", text: started.error }],
		details: { error: started.error, ...extra },
		isError: true as const,
	};
}

/**
 * Route one in-tree message through the tree (per-hop O(1) against my
 * direct children). Shared by the agent_send tool (outbound: the caller
 * gets a synchronous result) and the inbound handler (child→parent: no
 * return path, so errors are delivered back to the sender as messages).
 *
 *   direct child → rpc prompt + steer (wakes idle, queues on running)
 *   "@parent"   → the parent injects it into its LLM (or mine, inbound)
 *   unknown     → explicit error (routing is the LLM's job, hop by hop);
 *                 on the inbound path the sender is told best-effort
 */
async function handleMessage(
	pi: ExtensionAPI,
	registry: AgentRegistry,
	msg: AgentMessage,
	outbound: boolean,
): Promise<{ ok: boolean; verb?: "delivered" | "queued"; ahead?: number; error?: string }> {
	// A spawn the quota made wait is tracked but not admitted: it has no child,
	// so there is no channel to steer. Name the reason instead of letting the
	// router report it as "not running any more" — the next action is to wait
	// for the queue, not to spawn again.
	if (msg.to !== "@parent") {
		const queuedId = msg.to.startsWith("@") ? msg.to.slice(1) : msg.to;
		if (registry.lookup(queuedId)?.status === "queued") {
			return { ok: false, error: notStartedError(queuedId) };
		}
	}
	const d = registry.route(msg);
	switch (d.kind) {
		case "child": {
			// Point-to-point delivery to a direct child. Cross-level coordination
			// is the LLM's job: it addresses only ids it knows, hop by hop.
			const text = `${formatFrom(d.message.from)}${d.message.message}`;
			const target = registry.lookup(d.childId);
			// Waking an idle persistent agent runs a turn, so it is an admission
			// like any spawn (SPEC: 唤醒也要过配额): with no room, the message
			// waits in the same FIFO and the agent stays idle (it holds nothing).
			if (target?.persistent && target.status === "completed") {
				const s = shared();
				const claim = s.queue.claim(registry.admitted());
				if (!claim) {
					// One waiting agent holds one entry: a second message joins the first
					// (both are delivered together, each with its own from-prefix), so one
					// cancel cancels the whole pending delivery rather than half of it.
					const waiting = s.queue.find(d.childId);
					if (waiting?.kind === "wake") {
						waiting.message += `\n${text}`;
						return { ok: true, verb: "queued", ahead: s.queue.aheadOf(d.childId) };
					}
					const ahead = s.queue.enqueue({ kind: "wake", agentId: d.childId, message: text });
					registry.markQueued(d.childId);
					refreshQueueNotes();
					return { ok: true, verb: "queued", ahead };
				}
				try {
					const ok = await registry.deliver(d.childId, text);
					return ok ? { ok: true, verb: "delivered" } : { ok: false, error: `delivery to ${d.childId} failed` };
				} finally {
					s.queue.settle(claim);
					pumpQueue();
				}
			}
			const ok = await registry.deliver(d.childId, text);
			return ok ? { ok: true, verb: "delivered" } : { ok: false, error: `delivery to ${d.childId} failed` };
		}
		case "parent": {
			if (outbound) {
				// I am addressing my own parent — point-to-point up; the parent's
				// extension injects it into its LLM session.
				shared().ui?.setStatus(MSG_STATUS_KEY, JSON.stringify(d.message));
				return { ok: true, verb: "delivered" };
			}
			// My child addressed "@parent" (= me): inject into my session.
			pi.sendMessage(
				{
					customType: "subagent-message",
					content: `${formatFrom(d.message.from)}${d.message.message}`,
					display: true,
					details: { from: d.message.from, message: d.message.message },
				},
				{ deliverAs: "steer", triggerTurn: true },
			);
			return { ok: true, verb: "delivered" };
		}
		case "error": {
			if (!outbound && msg.from) {
				// Inbound path, no return channel: tell the sender (best-effort).
				void registry.deliver(msg.from, `[pi-subagent] agent_send to ${msg.to} failed: ${d.reason}`);
			}
			return { ok: false, error: d.reason };
		}
	}
}

/** Inbound messages (a child addresses @parent, forwards a sibling's message,
 *  or reports an unroutable target) land here from its rpc event stream and
 *  re-enter the router on this hop. Same reload rule as deliverNotification. */
export function onChildMessage(msg: AgentMessage): void {
	const s = shared();
	if (s.ended) return; // the conversation that could route this is gone
	if (!s.pi) {
		s.deferred.push(() => onChildMessage(msg));
		return;
	}
	void handleMessage(s.pi, s.registry, msg, false);
}

/**
 * Stop what nobody adopted. Scheduled by the departing instance, cancelled
 * implicitly by an adopting one (which flips `adopted`).
 *
 * The generation is what makes it safe to schedule one per reload: reloading
 * again within the grace period would otherwise let the FIRST timer fire
 * during the SECOND swap's window — `adopted` is false there too, and it
 * would stop agents a successor is about to adopt. `graceMs` is a parameter so
 * that window can be exercised without waiting two minutes.
 */
export function scheduleOrphanFallback(s: SubagentState, generation: number, graceMs = ORPHAN_GRACE_MS): void {
	setTimeout(() => {
		if (s.adopted || s.detachGen !== generation) return;
		// Nobody is coming: the agents stop and the queue is dropped rather than
		// started under a code path that is no longer loaded.
		s.queue.clear();
		void s.registry.shutdown();
		s.pending?.dispose();
	}, graceMs).unref();
}

/**
 * Take over the state a previous instance left behind, or build the first one.
 * A fresh process always builds; after `/reload` the same process finds the
 * parked state and only re-points it at this instance.
 */
function adoptOrCreate(pi: ExtensionAPI): SubagentState {
	const parked = readState();
	if (parked) {
		parked.pi = pi;
		// A successor (reload) or a new session's instance (new/resume/fork):
		// either way this state has an owner again, so deliveries are allowed.
		parked.ended = false;
		return parked;
	}
	// Both seams read the state through `shared()` at call time, so they can be
	// built before the state is parked — nothing runs until an agent acts.
	const registry = new AgentRegistry({
		notify: (agent, completion) => deliverNotification(agent, completion),
		getWidget: () => widgetSurface(),
		hasParent: HAS_PARENT,
		// The registry is the one place that knows a run stopped occupying the pool
		// (finished, stopped, or went idle), so the queue pumps from its seam rather
		// than from every caller that happens to free a slot.
		onSlotFree: () => pumpQueue(),
	});
	const s: SubagentState = {
		pi,
		registry,
		// The knob, read once per process: `PI_SUBAGENT_MAX_AGENTS` is an
		// environment variable, so nothing can change it at runtime — and the
		// quota that lives in this process dies with it (SPEC: 子代理数量配额).
		queue: new SpawnQueue(readMaxAgents(process.env[MAX_AGENTS_ENV])),
		liveTree: createLiveTree(),
		tree: createTreeTelemetry(HAS_PARENT, MY_AGENT_ID),
		widget: null,
		pending: null,
		ui: undefined,
		deferred: [],
		adopted: true,
		detachGen: 0,
		ended: false,
		convGen: 0,
	};
	writeState(s);
	return s;
}

// ─── The quota queue ──────────────────────────────────
//
// Everything above the queue is bookkeeping (quota.ts); this is where a waiting
// entry actually starts or is given up on. Two entries share one FIFO and one
// pool because both need the same thing — a sub-agent that is not running:
//
//   spawn → the roster's onStarted wiring runs the child (the tool call's own
//           admission is `launch()` called directly)
//   wake  → deliver the message that was waiting, which starts a turn
//
// The registry reports every released slot through `onSlotFree` (completion,
// agent_stop, idle), so a pump happens exactly when the count can have changed.
// Session shutdown clears the queue instead of pumping it: those agents end
// with the conversation (SPEC: 子代理数量配额).

/**
 * Start as many waiting entries as the quota allows, then rewrite every
 * waiting row's position. Called from `onSlotFree`, from a spawn that released
 * its own reservation, and from a reload that adopted a still-queued state.
 */
export function pumpQueue(): void {
	const s = readState();
	if (!s) return;
	for (;;) {
		const head = s.queue.head();
		if (!head) break;
		// Nothing to start yet: every entry after this one waits for it too.
		const claim = s.queue.claim(s.registry.admitted());
		if (!claim) break;
		s.queue.shift();
		startQueueEntry(s, head, claim);
	}
	refreshQueueNotes();
}

/**
 * The queue moved, so every position did: one pass over the waiting list, not a
 * patch per change. `ahead` is the number of entries before it — the same
 * number the tool result said at enqueue time, kept honest now.
 */
function refreshQueueNotes(): void {
	const s = readState();
	if (!s) return;
	s.queue.entries().forEach((entry, at) => {
		const id = entry.kind === "spawn" ? entry.agent.agentId : entry.agentId;
		s.registry.markAhead(id, at);
	});
}

function settleAndPump(s: SubagentState, claim: QueueClaim): void {
	s.queue.settle(claim);
	refreshQueueNotes();
	pumpQueue();
}

/**
 * Cancel a spawn that is still waiting for a slot: out of the line, out of the
 * registry, nothing to signal.
 *
 * This is the queued-spawn half of agent_stop, and it is one function because a
 * tool call can be cancelled (`Esc`) while its spawn waits — the abort is the
 * caller's own stop, so it must leave exactly the state an explicit stop would.
 * No child exists yet (agent-process.ts defers the client until admission), so
 * `stop()` takes its never-admitted branch: status stopped, nothing signalled.
 *
 * A missing queue entry means the spawn is no longer waiting — the pump already
 * took it, and from there `runSpawnSession` owns the cancel (its own abort
 * listener plus spawnAndSend's refusal), not this function.
 */
function cancelQueuedSpawn(agentId: string): void {
	const s = shared();
	if (!s.queue.remove(agentId)) return;
	refreshQueueNotes();
	const agent = s.registry.lookup(agentId);
	if (!agent) return;
	s.tree.remove(agentId, "stopped");
	void s.registry.stopAndRemove(agentId).catch(() => {});
}

/**
 * The wiring a spawn's child gets the moment it accepts its task: registry row,
 * identity sidecar, tree telemetry, completion chain. One function for both
 * admission paths (the tool call's own launch and the queue's later one), so
 * neither can drift — and the only place a `queued` row becomes a running one.
 *
 * It takes no ctx: a queued spawn is launched long after the execute that built
 * it returned (possibly after a reload), so the surfaces were built at spawn
 * time and this wiring must not touch one.
 *
 * `gen` is the conversation the spawn was built in. A launch still in flight
 * when the conversation switches belongs to nobody: it is stopped here instead
 * of registered — shutdown() already walked the agents it knew about, so nothing
 * else would ever stop this child, and a row in the next session would be a
 * ghost no completion chain could remove.
 */
export function startSpawn(a: SpawnSessionAgent, gen: number): void {
	const s = shared();
	if (s.convGen !== gen) {
		// The name was claimed for a spawn the next conversation never hears
		// about, so it goes back to the pool rather than staying reserved for the
		// life of the process.
		s.registry.releaseAgentId(a.agentId);
		void a.stop().catch(() => {});
		return;
	}
	const registry = s.registry;
	const tree = s.tree;
	registry.register(a as AgentProcess);
	// A spawn the quota made wait arrives here with a `queued` row: admission is
	// this moment, so the same call restarts its clock. Idempotent — a directly
	// launched spawn's row is already running from the timestamp it reports.
	registry.markRunning(a.agentId);
	// Record the id beside the session, so a later resume can take it back
	// instead of inventing a new one. Written here because this is the first
	// moment the child's session path exists; failure is not worth reporting
	// (the spawn worked).
	if (a.sessionPath) {
		writeIdentity(a.sessionPath, {
			agentId: a.agentId,
			label: a.label,
			model: a.model,
			startedAt: a.startedAt,
		});
	}
	tree.add(a, "running"); // up-report: my child exists
	void a
		.waitForCompletion()
		.then((completion) =>
			finishWhenDrained({
				agentId: a.agentId,
				live: s.liveTree,
				onHeld: () => registry.markIdle(a.agentId),
				finish: () => {
					// Second lock, redundant today: a released waiter runs in a
					// microtask off shutdown, while `ended` is still true, so the
					// delivery gates would drop this report anyway. Kept because
					// that is an ordering accident, not a guarantee — this is the
					// check that already knows if shutdown's shape ever changes.
					if (shared().convGen !== gen) return;
					// What to report is a decision (tree-display.ts); this is
					// the only place that applies it.
					const report = completionReport(a, completion);
					if (report.op === "add") tree.add(a, report.status);
					else tree.remove(a.agentId, report.status);
					// Nothing awaits this closure's body (the library calls it and
					// moves on), so an async rejection here has no catcher by
					// construction — it would surface as an uncaught crash.
					void registry.complete(a as AgentProcess, completion).catch(() => {});
				},
			}),
		)
		// Defensive: waitForCompletion is deadline-bounded and never rejects
		// today — if it ever does, clean up without notifying.
		.catch(() => {
			tree.remove(a.agentId, "stopped");
			registry.stopAndRemove(a.agentId);
		});
}

/** One entry leaves the queue: start the child, or deliver the message. */
function startQueueEntry(s: SubagentState, entry: QueueEntry, claim: QueueClaim): void {
	if (entry.kind === "wake") {
		const agent = s.registry.lookup(entry.agentId);
		// Gone: the agent was stopped while its message waited. The message has
		// nowhere to go, which is exactly what that stop asked for.
		if (!agent) {
			settleAndPump(s, claim);
			return;
		}
		void s.registry
			.deliver(entry.agentId, entry.message)
			.then((ok) => {
				if (!ok) failQueuedWake(s, agent);
			})
			.catch(() => {}) // delivery failure is reported, never thrown out of a queue
			.finally(() => settleAndPump(s, claim));
		return;
	}
	// A spawn the agent itself has already put to a terminal state must not be
	// started: this entry is external input (a reload adopts it from the shared
	// state), and a child behind a "stopped" status is a process nothing owns.
	// `stoppedByControl` is the other half of that fact for an agent stopped
	// between the queue and here.
	const status = entry.agent.status;
	if (status === "stopped" || status === "completed" || status === "failed" || entry.agent.stoppedByControl) {
		settleAndPump(s, claim);
		return;
	}
	let launched: Promise<SpawnOutcome>;
	try {
		launched = entry.launch();
	} catch {
		// A synchronous throw would leak the reservation for good: the entry is
		// already out of the queue, so this is the only place that could settle it.
		settleAndPump(s, claim);
		return;
	}
	void launched
		.then((outcome) => {
			if (outcome.kind === "spawn-failed") return reportQueuedSpawnFailure(s, entry.agent, outcome.error);
			return undefined;
		})
		.catch(() => {}) // a throw already stopped the agent (runSpawnSession)
		.finally(() => settleAndPump(s, claim));
}

/**
 * A queued spawn could not start. The model was told it was queued, so the
 * failure has to reach it the same way a completion does — through the
 * registry's completion policy (report, then forget).
 */
async function reportQueuedSpawnFailure(s: SubagentState, agent: RegisteredAgent, error: string): Promise<void> {
	const completion: AgentCompletion = {
		status: "failed",
		output: `Agent did not start: ${error}`,
		stats: { tokens: 0, toolUses: 0, durationMs: 0 },
	};
	await s.registry.complete(agent, completion).catch(() => {});
}

/**
 * A queued wake could not be delivered. Same shape a failed wake takes: report
 * it, drop the row, and let the agent go — an agent that cannot take a message
 * is not addressable, and leaving it idle would only invite another try that
 * fails the same way.
 */
function failQueuedWake(s: SubagentState, agent: RegisteredAgent): void {
	s.tree.remove(agent.agentId, "failed");
	void s.registry
		.complete(agent, {
			status: "failed",
			output: "Could not deliver the queued message.",
			stats: { tokens: 0, toolUses: 0, durationMs: 0 },
		})
		.catch(() => {});
}

// ─── Live usage accounting ─────────────────────────────────
//
// Billing used to happen only at the end of a turn, so a child that runs for
// half an hour showed up in the parent's footer for the first time when it was
// already finished. What makes it live is not a new channel: the records land
// in the parent's own session, and the footer sums that session — so sweeping
// the child periodically is the whole feature.
//
// Overlap with the terminal bills is free: `accountUsage` is serialized per
// agent and idempotent by cursor, so a sweep that meets a completion bills each
// entry once and the second caller finds nothing new. Failures stay swallowed
// for the same reason they always were (a timer has no catcher).

/**
 * One sweep: ask every running agent to bill what it has spent since its last
 * bill. Never awaited and never throwing — it runs off a timer.
 *
 * Only `running`: an idle resident spent nothing since its wake was billed (that
 * path bills on its own) and a terminal agent was billed on the way out, so
 * sweeping either is a round-trip that cannot find anything.
 */
export function scanRunningUsage(agents: readonly RegisteredAgent[]): void {
	for (const agent of agents) {
		if (agent.status !== "running") continue;
		const bill = agent.accountUsage;
		if (!bill) continue;
		// Isolated per agent, twice over: `then` turns a synchronous throw from a
		// non-async implementation into a rejection, and `catch` keeps the
		// rejection out of the timer (the promise the call returns is returned
		// from `then` for exactly that reason — a bare `void` would leave it
		// floating, and a floating rejection ends the process).
		void Promise.resolve()
			.then(() => bill.call(agent, undefined, USAGE_SCAN_TIMEOUT_MS))
			.catch(() => {});
	}
}

/**
 * One guarded sweep — the timer's body, separated so the guards are testable
 * without waiting out a period.
 *
 * Nothing to bill into means nothing to ask: `ended` is a conversation that is
 * over (its agents are being torn down with it), and a missing handle is the
 * reload gap, where a sweep would only cost a round-trip — the successor sweeps
 * again in one period anyway.
 */
export function sweepUsage(): void {
	const s = readState();
	if (!s || s.ended || !s.pi) return;
	scanRunningUsage(s.registry.tracked());
}

/**
 * Arm the periodic sweep. Idempotent, and deliberately so across instances: the
 * handle lives on the shared state, so a successor that finds a sweep already
 * running leaves it alone. Two timers would mean two `since` reads per agent per
 * period to produce the same one write.
 *
 * `off` means off from the start: no timer, so no read and no record.
 */
export function startUsageScan(): void {
	if (!usageEnabled()) return;
	const s = readState();
	if (!s || s.usageScan) return;
	const timer = setInterval(sweepUsage, USAGE_SCAN_INTERVAL_MS);
	// Bookkeeping must never be the reason this process cannot exit — the same
	// rule the orphan fallback timer follows.
	timer.unref();
	s.usageScan = timer;
}

/** Disarm the sweep (session shutdown, and before a successor arms its own). */
export function stopUsageScan(): void {
	const s = readState();
	if (!s?.usageScan) return;
	clearInterval(s.usageScan);
	s.usageScan = undefined;
}

// ─── Default export (pi extension entry) ───────────────────────

export default function (pi: ExtensionAPI) {
	// pi's agent-core drops the execute() isError flag when a tool returns
	// normally (bash gets its error background by throwing instead) — see
	// agent-core executePreparedToolCall. Re-attach it for our tools by
	// marking every error path in `details.error`; the handler restores
	// isError so failed calls render with toolErrorBg like bash, while
	// keeping the details (status line) intact.
	pi.on("tool_result", async (event) => {
		if (event.toolName !== "agent_spawn" && event.toolName !== "agent_stop" && event.toolName !== "agent_send") {
			return undefined;
		}
		const details = event.details as { error?: unknown } | undefined;
		if (!details || details.error === undefined) return undefined;
		return { isError: true };
	});

	// One registry per *process*, not per session: `/reload` re-imports this
	// module but the agents it tracks keep running, so the successor adopts the
	// same registry. Its seams (notify / getWidget) are module closures that
	// read the shared state at call time, so they need no re-pointing.
	const s = adoptOrCreate(pi);
	const registry = s.registry;

	// Tree telemetry for this node's own children (up-report) and forwarding
	// of deeper events. Lives at extension scope: the tracked-set must span
	// executes (a background child reports activity long after its execute returned).
	const tree = s.tree;

	// ── agent_spawn ────────────────────────────────────
	// No delegation tool at the depth cap: the capability is absent, not merely
	// discouraged, so the model cannot burn a turn discovering the refusal.
	if (canDelegate(MY_DEPTH, MAX_DEPTH))
		pi.registerTool({
			name: "agent_spawn",
			label: "Agent Spawn",
			description: spawnCopy.description,
			promptSnippet: spawnCopy.snippet,
			promptGuidelines: [...spawnCopy.guidelines],
			parameters: SpawnParamsSchema,

			async execute(_toolCallId, raw, signal, onUpdate, ctx) {
				captureUi(ctx);
				const params = raw as unknown as SpawnParams;
				// Label is cosmetic — it names the session, card, and notifications,
				// and never changes what the agent does.
				const label = params.label?.trim();
				if (!label) {
					return {
						content: [{ type: "text", text: "`label` is required." }],
						details: { error: "`label` is required." },
						isError: true,
					};
				}
				const task = params.prompt?.trim();
				if (!task) {
					return {
						content: [{ type: "text", text: "`prompt` is required." }],
						details: { error: "`prompt` is required." },
						isError: true,
					};
				}

				// Resume: continue an existing session file (the path a previous
				// completion notification reported). Validated here so the model gets
				// one clear error instead of a child that dies on startup.
				const resume = params.resume?.trim();
				const resumeError =
					resume === undefined
						? undefined
						: resume === ""
							? "`resume` must be a session file path"
							: resumePathError(resume);
				if (resumeError) {
					return {
						content: [{ type: "text", text: resumeError }],
						details: { error: resumeError },
						isError: true,
					};
				}

				const selection = resolveSpawnSelection({
					registry: ctx.modelRegistry,
					parentModel: ctx.model,
					parentThinking: pi.getThinkingLevel(),
					paramModel: params.model,
					paramThinking: params.thinking,
					envModel: ENV_DEFAULT_MODEL,
					envThinking: ENV_DEFAULT_THINKING,
				});
				if (!selection.ok) {
					// Background: render as the status line `Agent <label> start failed:
					// <reason>` (the id never exists yet — spawn didn't happen).
					return {
						content: [{ type: "text", text: selection.error }],
						details: { error: selection.detail },
						isError: true,
					};
				}

				// Where my child's subtree telemetry lands: forward to my parent, or
				// surface on the root widget. One module owns the decision.
				const subtree = createSubtreeDisplay({
					hasParent: HAS_PARENT,
					live: s.liveTree,
					getWidget: treeWidget,
					forward: (event) => tree.report(event),
				});
				// The handle everyone uses later (@id in cards, notifications, agent_send).
				// A resume takes back the id recorded beside its session, so the model
				// keeps addressing what it just continued; the claim is atomic, because
				// two resumes of one session read the same recorded id
				// (session-identity.ts owns both halves).
				const agentId = resolveSpawnId(resume, registry);
				// A resume continues an existing session, and the card says so in all
				// three of its moments (views.ts spawnVerb owns the wording).
				const resumed = Boolean(resume);
				const live = createLiveChannels({
					// getWidget, not widget: the widget is created on first use, so a
					// captured reference would be null for every update before that.
					surfaces: { getWidget: () => shared().widget ?? undefined, tree },
				});

				// The conversation this agent belongs to. Every callback it holds is
				// bound to it: a switch does not wait for the child's last bytes, so a
				// late event must find itself orphaned rather than write into the state
				// a successor has already adopted.
				const gen = shared().convGen;
				// The surfaces are built HERE, with a fresh ctx, because a queued spawn
				// starts later — possibly after a reload, when no execute ctx exists and
				// any captured one throws. Nothing in the admission wiring needs a ctx.
				ensureWidget(ctx); // widget row added via the registry (non-TUI: no-op)
				ensurePending(ctx);
				// Reserve the slot NOW: pi runs one message's tool calls concurrently, so
				// "the count says there is room" and "the agent is registered running"
				// are two moments apart (quota.ts). No room = this spawn waits.
				const claim = s.queue.claim(registry.admitted());
				let agent: AgentProcess;
				let outcome: SpawnOutcome | undefined;
				try {
					agent = new AgentProcess(
						ownedByConversation(gen, {
							agentId,
							cwd: ctx.cwd,
							model: selection.model,
							thinking: selection.thinking,
							tools: params.tools,
							label,
							sessionDir: SUBAGENT_SESSION_DIR,
							resumeSessionPath: resume,
							timeoutMs: params.timeoutMs,
							// Resident after completion (idle, zero token) — explicit opt-in.
							persistent: params.persistent,
							// A queued spawn has no child process yet: the client (which spawns
							// it) is built on admission, so waiting costs no process and no token.
							deferClient: !claim,
							// Identity for in-tree messaging: PI_SUBAGENT_AGENT_ID marks this
							// process as a child (agent_send is registered on every instance).
							env: childEnv(agentId, MY_DEPTH),
							// Child→parent messages re-enter the router on this hop. Tree telemetry
							// from deeper spawns forwards up (depth + 1) or lands on the root widget.
							onMessage: onChildMessage,
							onTreeEvent: (event) => subtree.onTreeEvent(event),
							// A wake finished. Completed: its output must reach this spawner's
							// context — symmetric with the first-completion notification, an
							// agent_send "delivered" alone would leave the answer unread.
							// Deliberate stops stay silent (stoppedByControl). A failed
							// follow-up is reported (abnormal end) then cleaned up.
							onIdle: (outcome) => {
								if (outcome === "completed") {
									if (!agent.stoppedByControl) {
										void notifyWake(agent, "completed", gen).catch(() => {}); // best-effort: must not crash the host
									}
									registry.markIdle(agentId);
									return;
								}
								// The report and the cleanup both wait on a round-trip to the
								// child, so both re-check the generation (completion.ts).
								void finishFailedWake(agent, gen, {
									removeRow: (id) => tree.remove(id, "failed"),
									stop: (id) => registry.stopAndRemove(id),
								}).catch(() => {}); // best-effort: a cleanup failure must not crash the host
							},
							// Where live output goes lives in live-output.ts: the widget row and
							// the tree telemetry hear about every update.
							onDelta: (delta) => live.onDelta(agent, delta),
							onActivityChange: (activity) => live.onActivity(agent, activity),
						}),
					);
					/**
					 * The one admission wiring, shared by the tool call (room now) and the
					 * queue (room later). Reusing it is what keeps the widget row, the
					 * registry entry, the identity sidecar, the tree and the completion chain
					 * from existing twice — and it is why the queue only has to know how to
					 * call `launch()`.
					 */
					const launch = (starting?: () => void): Promise<SpawnOutcome> =>
						runSpawnSession(agent, {
							task,
							signal,
							hooks: {
								onStarting: () => starting?.(),
								onStarted: (a) => startSpawn(a, gen),
							},
						});

					if (!claim) {
						// The call was already cancelled when the spawn was built. Don't queue
						// it at all (a slot could free a millisecond later and start it):
						// the same cancel path as an abort during the wait, minus the entry.
						if (signal?.aborted) {
							await agent.stop().catch(() => {});
							registry.releaseAgentId(agentId);
							return spawnErrorResult({ error: CANCELED_BEFORE_START }, { label: agent.label });
						}
						// No slot: hand the built-but-not-started agent to the queue and
						// return now — agent_spawn never blocks (SPEC: spawn 不阻塞). It is
						// registered as `queued` so agent_stop/agent_send can find it and the
						// widget can show it, but it holds no slot and no child.
						//
						// Waiting is the one moment this spawn can be cancelled from outside
						// (Esc on the tool call): the tool execute is gone, so the queue entry
						// is the only handle left. The listener therefore lives exactly as long
						// as the entry does — `onLeave` fires when it starts, is removed or is
						// dropped with the pool, so a late abort cannot reach an agent that is
						// already running and the listener cannot outlive the wait.
						const onAbort = () => cancelQueuedSpawn(agent.agentId);
						signal?.addEventListener("abort", onAbort, { once: true });
						const ahead = s.queue.enqueue({
							kind: "spawn",
							agent,
							launch,
							onLeave: signal ? () => signal.removeEventListener("abort", onAbort) : undefined,
						});
						registry.register(agent, "queued", ahead);
						refreshQueueNotes();
						return {
							content: [{ type: "text", text: queuedSpawnResult(agent.agentId, ahead) }],
							details: {
								label: agent.label,
								model: agent.model,
								thinking: agent.thinking,
								agentId: agent.agentId,
								task,
								queued: true,
							} satisfies SubagentDetails,
						};
					}

					outcome = await launch(() =>
						onUpdate?.({
							content: [{ type: "text", text: `${spawnVerb(resumed, "ing")} ${agent.label}\u2026` }],
							details: {
								label: agent.label,
								model: agent.model,
								thinking: agent.thinking,
							} satisfies SubagentDetails,
						}),
					);
				} catch (err) {
					// Neither the constructor nor the spawn produced an agent, so the
					// claimed id is free again. The constructor is inside this try for
					// the same reason: a throw before `register()` would otherwise keep
					// the name unusable for the life of the process.
					registry.releaseAgentId(agentId);
					return toErrorResult(err);
				} finally {
					// The reservation is over either way: the agent registered (admitted()
					// counts it now) or the spawn failed (the slot was never taken). Pumping
					// here is what lets the queue move when a reservation, not a run, held
					// the last slot.
					if (claim) settleAndPump(s, claim);
				}

				if (!outcome) return toErrorResult(new Error("spawn produced no outcome"));

				switch (outcome.kind) {
					case "spawn-failed":
						// The isError return carries the failure to the LLM and the status
						// line shows it to the user — no follow-up notification on top.
						// Nothing registered, so the claimed id goes back.
						registry.releaseAgentId(agentId);
						return spawnErrorResult(outcome, { label: agent.label });

					case "started": {
						const settled: SubagentDetails = {
							label: agent.label,
							model: agent.model,
							thinking: agent.thinking,
							// Admission time, not construction time (agent-process.ts).
							startedAt: agent.startedAt,
						};
						onUpdate?.({
							content: [{ type: "text", text: `${spawnVerb(resumed, "ed")} ${agent.label}` }],
							details: settled,
						});
						return {
							content: [
								{
									type: "text",
									// A resume always names the handle it got: either it is the old
									// id (nothing to correct) or the session's identity was taken
									// and the model must stop using the one it remembers.
									text: resumed
										? `Resumed as ${atId(agent.agentId)}. Its result arrives as a notification.`
										: `Started agent ${atId(agent.agentId)}. Its result arrives as a notification.`,
								},
							],
							details: settled,
						};
					}
				}
			},

			...spawnView,
		});

	// ── agent_stop ───────────────────────────────────────
	pi.registerTool({
		name: "agent_stop",
		label: "Stop Agent",
		description: TOOL_COPY.agent_stop.description,
		promptSnippet: TOOL_COPY.agent_stop.snippet,
		promptGuidelines: [...TOOL_COPY.agent_stop.guidelines],
		parameters: StopParamsSchema,

		async execute(_toolCallId, raw, _signal, onUpdate) {
			// No captureUi here: agent_stop never sends upward (no child→parent path).
			const params = raw as StopParams;
			// Honour the @ reference form we teach — strip once, use everywhere
			// (lookup, stopAndRemove, details) so no @@ double prefix appears.
			// stripIdRef touches outer whitespace and one leading `@` only
			// (`"  @kane  "` → `kane`), which is what a caller padding a quoted id
			// looks like. An inner space (`"@ kane"`) is NOT repaired: an id we do
			// not recognise stays unrecognised, rather than guessing who was meant.
			//
			// This is deliberately not `agent_send`'s normalisation: that one keeps
			// `@parent`, because there the `@` marks the upward route rather than a
			// name. Two shapes, two rules — see protocol.ts stripIdRef.
			const agentId = stripIdRef(params.agent_id);
			// A waiting agent lives in the queue, not in a running child: take it out
			// first, so a stop never has to say "had already finished" about an agent
			// that never began. A queued WAKE is only a pending message — the agent
			// itself is idle and stays idle (the user cancelled this one delivery, not
			// the agent). A queued SPAWN is cancelled like any stop: never started, no
			// child to signal, its row and id go away below.
			const queued = shared().queue.remove(agentId);
			const agent = registry.lookup(agentId);
			if (queued?.kind === "wake") {
				// Back to idle first, then renumber: the row we just freed is not a
				// waiting row any more.
				registry.markIdle(agentId);
				refreshQueueNotes();
				return {
					content: [{ type: "text", text: canceledWakeResult(agentId) }],
					details: { agentId, label: agent?.label, canceled: true },
				};
			}
			if (queued) refreshQueueNotes();

			if (!agent) {
				// Card title needs the id: details.agentId drives titleFrom (the
				// args key is snake_case agent_id, which titleFrom does not read).
				return {
					content: [{ type: "text", text: `agent ${params.agent_id} is not running any more.` }],
					details: { agentId, error: `agent ${params.agent_id} is not running any more` },
					isError: true,
				};
			}

			// Partial update first — drives the `⠋ agent_stop <label> stopping…`
			// spinner line while the child is being stopped.
			onUpdate?.({
				content: [{ type: "text", text: `Stopping ${agent.label}\u2026` }],
				details: { label: agent.label, agentId },
			});
			try {
				const stopped = await registry.stopAndRemove(agentId);
				if (stopped) tree.remove(agentId, "stopped");
				if (!stopped) {
					// Finished between lookup and removal (rare) — don't claim
					// a stop that never happened.
					const message = `agent ${params.agent_id} had already finished.`;
					return {
						content: [{ type: "text", text: message }],
						details: { agentId, label: agent.label, error: message },
						isError: true,
					};
				}
				return {
					content: [{ type: "text", text: `Stopped agent @${agentId}.` }],
					details: { agentId, label: agent.label },
				};
			} catch (err) {
				// Child died mid-stop (e.g. write-after-end): surface it as a
				// proper status line, not a bare thrown error.
				const message = err instanceof Error ? err.message : String(err);
				return {
					content: [{ type: "text", text: message }],
					details: { agentId, label: agent.label, error: message },
					isError: true,
				};
			}
		},

		...stopView,
	});

	// ── agent_send ──────────────────────────────────────
	pi.registerTool({
		name: "agent_send",
		label: "Send Message",
		description: TOOL_COPY.agent_send.description,
		promptSnippet: TOOL_COPY.agent_send.snippet,
		promptGuidelines: [...TOOL_COPY.agent_send.guidelines],
		parameters: SendParamsSchema,

		async execute(_toolCallId, raw, _signal, onUpdate, ctx) {
			captureUi(ctx);
			// A wake reports through the notification path — its cards queue the
			// same way a background spawn's do.
			ensurePending(ctx);
			const params = raw as SendParams;
			const to = params.to?.trim();
			const message = params.message?.trim();
			// Honour the @ reference form we teach — but never strip @parent
			// (the protocol layer routes on the literal value). Plain agent
			// ids get stripped once, so lookup and the card title resolve and
			// no @@ double prefix appears.
			const target = to ? (to === "@parent" ? to : to.replace(/^@/, "")) : to;
			if (!to) {
				return {
					content: [{ type: "text", text: "`to` is required." }],
					details: { error: "`to` is required." },
					isError: true,
				};
			}
			if (!message) {
				return {
					content: [{ type: "text", text: "`message` is required." }],
					details: { error: "`message` is required." },
					isError: true,
				};
			}

			onUpdate?.({
				content: [{ type: "text", text: `Sending to ${atId(target)}\u2026` }],
				details: { to: target },
			});
			const r = await handleMessage(pi, registry, { to: target, from: MY_AGENT_ID, message }, true);
			if (!r.ok) {
				return {
					content: [{ type: "text", text: r.error ?? "delivery failed" }],
					details: { to: target, error: r.error },
					isError: true,
				};
			}
			const details = {
				to: target,
				message,
				// Card title shows @id — target label (uniform with agent_stop).
				label: registry.lookup(target)?.label,
				agentId: registry.lookup(target)?.agentId,
			};
			if (r.verb === "queued") {
				// The message is in the FIFO, not in the child: the agent stays idle
				// until a slot frees (SPEC: 唤醒也要过配额).
				return {
					content: [{ type: "text", text: queuedWakeResult(target, r.ahead ?? 0) }],
					details: { ...details, queued: true },
				};
			}
			return {
				content: [{ type: "text", text: `${r.verb} to ${atId(target)}.` }],
				details,
			};
		},

		...sendView,
	});

	// ── Notification card (user side) ───────────────────
	pi.registerMessageRenderer(NOTIFICATION_CUSTOM_TYPE, renderNotification);
	// Child→parent messages: default rendering unless compact mode collapses
	// them to one line (renderSubagentMessage returns undefined otherwise).
	pi.registerMessageRenderer("subagent-message", renderSubagentMessage);

	// Confirm promptly so the queued line disappears with the report card,
	// not at the end of the parent's run. This retires tracking immediately;
	// reconcileReports confirms from the transcript if we missed the event.
	// Neither path guarantees model consumption or repairs external rewrites.
	pi.on("message_end", async (event) => {
		shared().pending?.settle(event.message);
	});

	// A report that never landed gets another chance. pi settles a run only
	// when nothing queued will run, so a report still missing from the transcript
	// once the run is over was lost, not delayed: Esc wipes the queue it was
	// riding (restoreQueuedMessagesToEditor → agent.clearAllQueues, and our message
	// is not in the session-level list it restores to the editor), and a run that
	// fails to start drops it before it is ever queued. Neither is observable from
	// an extension — so the retry does not guess from silence: it reads the
	// transcript, which pi writes at the moment the message lands.
	pi.on("agent_settled", async () => {
		const settledAt = Date.now();
		const gen = shared().convGen;
		// Deferred: pi hands settle-time messages to the model immediately after
		// this event, and re-sending ahead of that would report the same result
		// twice. One turn of the event loop is too early; this is not.
		// The timer outlives this instance (a reload can land inside the delay),
		// so it goes through the same live-handle rule as every other delivery
		// rather than capturing `pi` — a stale handle throws, and the throw would
		// be uncaught.
		setTimeout(() => {
			// Second lock, redundant today: the shutdown that ends a conversation also
			// disposes `pending`, and the settle-time filter drops older entries — two
			// accidents that happen to be enough. This is what ties the timer to a
			// conversation on purpose rather than by luck.
			if (shared().convGen !== gen) return;
			reconcileReports(settledAt);
		}, REDELIVERY_DELAY_MS);
	});

	// ── Reload: keep the agents, hand the state to the successor ─────────
	//
	// `/reload` does not restart pi. It fires session_shutdown on the running
	// extension, invalidates that runner, re-imports this module with an empty
	// module cache and starts a second instance in the same process
	// (agent-session.ts reload()). The agents are separate `pi` child
	// processes whose only tie to us is a stdio pipe, so they live through the
	// swap exactly as long as something keeps referencing that pipe — which is
	// why state.ts parks them on globalThis. Here we detach; the successor
	// adopts on session_start(reason "reload").
	pi.on("session_start", async (event, ctx) => {
		// The child→parent status channel must be warm before any tool execute
		// (state.ts explains why `ui` lives on the shared state rather than in
		// this closure): telemetry from running children arrives on rpc stdout,
		// not from a tool call.
		captureUi(ctx);
		// The transcript belongs to this conversation, like the handle: the retry
		// reads it to learn whether a report landed (pending.ts landedReports).
		shared().transcript = ctx.sessionManager;
		// Every session start arms exactly one sweep: the first one of a process,
		// the one of a session switch (new/resume/fork), and the reload's
		// successor (whose departing instance cleared the handle). The guard inside
		// is what makes a second call — not a second sweep.
		startUsageScan();
		if (event.reason !== "reload") return;
		const s = shared();
		s.adopted = true;
		s.pi = pi;
		s.ui = ctx.ui as StatusSink;
		// The surfaces kept their rows; they only need a host that is not stale.
		const ui = ctx.mode === "tui" ? (ctx.ui as ExtensionUIContext) : undefined;
		s.widget?.rebind(ui);
		s.pending?.rebind(ui);
		// Anything that finished while nobody owned the state goes out now. One
		// failing job must not swallow the rest: these reports have no other way
		// to reach the model, and a stuck queue would hold them all forever.
		while (s.deferred.length > 0) {
			const job = s.deferred.shift();
			if (!job) break;
			try {
				await job();
			} catch {
				// Dropped on purpose: retrying in place would spin.
			}
		}
		// The queue outlived the swap (its entries have no child, so nothing to
		// detach): a spawn that was waiting when the module reloaded starts here,
		// under the successor, with the slots the registry still reports.
		pumpQueue();
	});

	// ── Cleanup on exit ─────────────────────────────────
	pi.on("session_shutdown", async (event) => {
		// Both branches end this conversation's sweep: a reload hands the state to
		// a successor that arms its own (or none, when accounting is off), and any
		// other reason ends the agents the sweep was billing.
		stopUsageScan();
		// Reload is the one case where the agents outlive this instance: detach
		// and let the successor adopt (see state.ts). Everything else — quit,
		// and the session switches new/resume/fork — ends the conversation these
		// agents belong to, so they stop with it.
		if (event.reason === "reload") {
			const s = shared();
			s.pi = null;
			s.adopted = false;
			s.ui = undefined;
			s.transcript = undefined;
			s.widget?.rebind(undefined);
			s.pending?.rebind(undefined);
			s.detachGen++;
			scheduleOrphanFallback(s, s.detachGen);
			return;
		}

		// Every tracked agent is about to die with this process, and the model
		// is the only party who does not know: its context still says these
		// agents are running. Write that fact into the transcript as a custom
		// message — the same shape pi uses for compaction summaries, and for
		// the same reason: a session-scoped fact that must still be true when
		// the session comes back. display:false keeps it out of the user's
		// view; it costs ~15 tokens once, and only when it is not empty.
		const survivors = registry.survivors();
		if (survivors.length > 0) {
			pi.sendMessage(
				{
					customType: "subagent-session-end",
					content: `These agents ended with the session and are no longer addressable: ${survivors.join(", ")}.`,
					display: false,
				},
				{ triggerTurn: false },
			);
		}

		// Before stopping anything: this conversation is over, so its completions
		// must die with it. Stopping an agent runs its finish chain (a held agent's
		// waiter is released by liveTree.clear() below), and that chain would
		// otherwise notify a runner pi has already invalidated.
		const s = shared();
		// The queue dies with the conversation it belongs to: every entry is a
		// cancel (nothing was started, so there is nothing to stop) and the agents
		// behind them are registered, so registry.shutdown() takes them down below.
		// Reload is the exception and returns above: there the queue is handed on.
		s.queue.clear();
		// The handle is still good for the instant the bills below need, so it is
		// captured before the state gives it up. Order matters three ways:
		// `ended`/`convGen` must flip first (their job is to suppress notifications
		// into a conversation that is over, and stop()'s own finish chains rely on
		// it), `s.pi` must be gone before the next session adopts (nobody may route
		// through a dead runner), and the billing must still happen — which is only
		// possible because writeBuckets takes this handle explicitly instead of
		// reading a state that, by then, no longer has one.
		const handle = s.pi;
		s.ended = true;
		s.pi = null;
		s.transcript = undefined;
		// The next conversation gets its own generation: callbacks born in this one
		// (a child's last stdout bytes, a held agent's finish chain, a pending
		// retry) must not act on state that has since been adopted and reset.
		s.convGen++;

		// A still-running agent's current turn is billed HERE, through the captured
		// handle: by the time stop() runs, the shared state has no handle to write
		// through and the child's session is about to become unreadable. A
		// completed turn was already billed on its completion path, and the cursor
		// makes a second attempt a no-op. Bounded twice — the timeout passed here
		// and the race below — and failures swallowed: exit waits on this, and a
		// lost record is the cheaper failure.
		if (handle) {
			const running = registry.tracked();
			const bills = Promise.all(
				running.map((a) => (a.accountUsage?.(handle, SHUTDOWN_BILL_TIMEOUT_MS) ?? Promise.resolve()).catch(() => {})),
			);
			// Racing the bills, not relying on them: exit must not be held by an
			// implementation that never settles (see SHUTDOWN_BILL_WAIT_MS).
			let timer: NodeJS.Timeout | undefined;
			await Promise.race([
				bills,
				new Promise((resolve) => {
					timer = setTimeout(resolve, SHUTDOWN_BILL_WAIT_MS);
				}),
			]);
			clearTimeout(timer);
		}

		// Graceful stop of every tracked agent. Children exit on their own
		// (stdin EOF → rpc shutdown) even if the parent dies first, because
		// the pipe closes — no tmux, no disk cleanup, no signals.
		await registry.shutdown();
		// The tree outlives the module (state.ts) but must not outlive the
		// conversation: a session switch keeps this process running, so nothing
		// will ever report the removals for the agents that just died with it.
		// Left alone, their ids stay "alive" for the next session and every
		// whenDrained() waiter keeps a dead subtree awake, forever. Reload is the
		// opposite case: its agents are still running and the successor keeps
		// draining the same tree, so that branch must not come here.
		shared().liveTree.clear();
		shared().pending?.dispose();
	});
}
