/**
 * pi-subagent — event interpretation (raw RpcEvent → AgentEvent).
 *
 * The only place pi's rpc protocol vocabulary is mapped onto our domain
 * vocabulary. protocol.ts only classifies lines as response vs event; this
 * module gives events *meaning*: settle notifications, streamed text deltas,
 * thinking/tool-call activity, model API errors, and the auto-retry backoff pi
 * announces before it sleeps.
 *
 * Since pi v0.84.0 the rpc `message_update` event carries only
 * `assistantMessageEvent` deltas — the cumulative `message` snapshot and the
 * `partial` field were removed (quadratic-output fix). So activity is derived
 * from deltas: `thinking_delta` marks reasoning, `toolcall_end` is the
 * authoritative tool-call (the wire streams the name on `toolcall_start` and
 * arguments on `toolcall_delta`, but only the end event carries the complete
 * call — the earlier events are deliberately ignored), and text arrives as
 * `text_delta`.
 *
 * Pure and side-effect free — unit-tested against raw event shapes as they
 * arrive off the wire. AgentProcess.onEvent is a thin switch over the result.
 */

import type { WidgetResult } from "@everyx/pi-ui/widget.js";
import type { AgentMessage, RpcEvent } from "./protocol.js";

/**
 * One unit of sub-agent activity — thinking, streamed text, a tool call, a
 * wait for the model API to accept a retry, or a wait for a slot of its agent
 * dir's request cap.
 * Produced here (the semantic layer), consumed by AgentProcess as the event
 * fold and the widget excerpt; consumers decide how to display it (the card
 * body rows in views.ts assemble the "name: args" label).
 *
 * `throttled` is deliberately an activity and not a state: it is the answer to
 * "what is this agent doing right now" (waiting, not computing), which is
 * exactly what the widget's activity line claims. It is not a card event —
 * the card body is a replayable activity stream, and a backoff wait has no
 * replay meaning (issue #86). `gated` follows the same rule for the same
 * reason: it is a wait this machine imposed, not a step of the session.
 */
export type AgentActivity =
	| { kind: "thinking"; text: string }
	| { kind: "text"; text: string }
	| { kind: "tool"; name: string; args: string; id?: string }
	| { kind: "throttled"; attempt: number; maxAttempts: number; delayMs: number; reason: string }
	| { kind: "gated"; held: number; max: number };

/** Closed union of interpreted events — the domain vocabulary. */
export type AgentEvent =
	| { type: "settled" }
	| { type: "thinking" }
	| { type: "tool_call"; activity: Extract<AgentActivity, { kind: "tool" }> }
	| { type: "text_delta"; delta: string }
	| { type: "throttled"; activity: Extract<AgentActivity, { kind: "throttled" }> }
	| { type: "slot_wait"; held: number; max: number }
	| { type: "slot_clear" }
	| { type: "agent_failed"; error: string }
	| { type: "agent_msg"; message: AgentMessage }
	| { type: "agent_tree"; event: AgentTreeEvent };

/** Status key that carries agent_send messages over extension_ui_request. */
export const MSG_STATUS_KEY = "pi-subagent-msg";

/** Status key that carries tree telemetry over extension_ui_request. */
export const TREE_STATUS_KEY = "pi-subagent-tree";

/** Status key that carries request-slot gating (child → parent, request-slots.ts). */
export const GATE_STATUS_KEY = "pi-subagent-gate";

/**
 * Tree telemetry — one hop of the spawn tree reporting a nested agent's state
 * upward. Emitted by a node for its own children — ALL spawns, foreground and
 * background alike (depth starts at 1); every intermediate node forwards
 * verbatim with depth + 1. Consumption is decided at the anchor boundary: the
 * root applies background-child events to the widget and folds foreground-
 * child events into that card's nested meta counters — one subtree, one
 * surface. Ids are globally unique (name-gen), so activity/remove need no
 * depth.
 *
 * Orphan note: when a reporting node is stopped its descendants die with it
 * (stdin EOF cascades down the process tree) — but the node that would have
 * reported their removal is the one that died. Every add therefore carries
 * the direct parent's id (`parent`, stable through forwarding), so the
 * surface owning the row can take the whole subtree down with it.
 */
export type AgentTreeEvent =
	| {
			op: "add";
			id: string;
			label: string;
			startedAt: number;
			depth: number;
			status: "running" | "idle";
			/** Direct parent's agent id (the reporting node). Absent when the
			 *  reporter predates this field — the row then simply has no parent. */
			parent?: string;
	  }
	| { op: "activity"; id: string; activity: AgentActivity }
	| { op: "remove"; id: string; status: WidgetResult };

/**
 * Summarize tool-call arguments into a one-line excerpt: the friendly arg
 * key when the tool has one (bash→command, read/write/edit→path,
 * grep/find→pattern), otherwise the JSON with a truncated tail.
 */
function summarizeArgs(name: string, args: unknown): string {
	if (args && typeof args === "object") {
		const a = args as Record<string, unknown>;
		const key =
			name === "bash"
				? "command"
				: name === "read" || name === "write" || name === "edit"
					? "path"
					: name === "grep" || name === "find"
						? "pattern"
						: undefined;
		if (key && typeof a[key] === "string" && a[key]) return a[key];
		const json = JSON.stringify(a);
		if (json.length > 80) {
			// Code-point-safe truncation — slicing a UTF-16 string at 80 could
			// split a surrogate pair (emoji) and emit U+FFFD garbage.
			return `${Array.from(json).slice(0, 80).join("")}\u2026`;
		}
		return json;
	}
	return "";
}

/**
 * Interpret one raw RpcEvent. A single message_update carries exactly one
 * assistantMessageEvent delta, so the result is a list (empty when nothing
 * maps). Events the extension doesn't care about map to nothing, like pi's
 * own jsonl layer ignores unknown records.
 */
export function interpretEvent(raw: RpcEvent): AgentEvent[] {
	if (raw.type === "agent_settled") return [{ type: "settled" }];

	if (raw.type === "auto_retry_start") {
		// pi emits this BEFORE the backoff sleep (agent-session.js _prepareRetry),
		// so the wait is observable while it is happening — which is the whole
		// point: an agent that says nothing looks hung, not throttled.
		const attempt = raw.attempt;
		const maxAttempts = raw.maxAttempts;
		const delayMs = raw.delayMs;
		// `attempt <= maxAttempts` because a self-contradicting row (`retry 5/3`)
		// is garbage even though pi never emits it: this layer already rejects
		// invented numbers, so it rejects invented shapes too.
		if (!isCount(attempt) || !isCount(maxAttempts) || attempt > maxAttempts || !isNonNegativeNumber(delayMs)) return [];
		return [
			{
				type: "throttled",
				activity: { kind: "throttled", attempt, maxAttempts, delayMs, reason: firstLine(raw.errorMessage) },
			},
		];
	}

	if (raw.type === "auto_retry_end") {
		// Nothing to do — deliberately, not by omission:
		//   - success: the retried run resumes with real activity (thinking, text
		//     or a tool call) that overwrites the wait on its own;
		//   - budget spent: agent_end was emitted BEFORE this event — it comes out
		//     of agent.prompt() inside the run (agent-session.js:1535), while this
		//     one is emitted by _handlePostAgentRun afterwards (:1638) — so the
		//     existing agent_end → agent_failed path already reports the failure;
		//   - stopped: the row is removed by the settle/stop path.
		// A reset here would only be a second writer racing the real activity.
		return [];
	}

	if (raw.type === "message_update") {
		const ae = raw.assistantMessageEvent as
			| { type?: string; delta?: unknown; toolCall?: { name?: unknown; arguments?: unknown; id?: unknown } }
			| undefined;
		if (ae?.type === "text_delta" && typeof ae.delta === "string") {
			return [{ type: "text_delta", delta: ae.delta }];
		}
		if (ae?.type === "thinking_delta") {
			return [{ type: "thinking" }];
		}
		if (ae?.type === "toolcall_end" && typeof ae.toolCall?.name === "string") {
			const activity: Extract<AgentActivity, { kind: "tool" }> = {
				kind: "tool",
				name: ae.toolCall.name,
				args: summarizeArgs(ae.toolCall.name, ae.toolCall.arguments),
			};
			if (typeof ae.toolCall.id === "string") activity.id = ae.toolCall.id;
			return [{ type: "tool_call", activity }];
		}
		return [];
	}

	if (raw.type === "extension_ui_request") {
		// In-tree channels: the sender's extension emits a setStatus carrying a
		// JSON payload under one of our reserved keys (rpc-mode forwards
		// extension_ui_request verbatim, no throttling). Anything else in the
		// extension_ui_request namespace is not ours — ignore.
		if (typeof raw.statusText !== "string") return [];
		if (raw.method === "setStatus" && raw.statusKey === MSG_STATUS_KEY) {
			try {
				const parsed = JSON.parse(raw.statusText) as { to?: unknown; from?: unknown; message?: unknown };
				if (typeof parsed.to === "string" && typeof parsed.message === "string") {
					return [
						{
							type: "agent_msg" as const,
							message: {
								to: parsed.to,
								from: typeof parsed.from === "string" ? parsed.from : "",
								message: parsed.message,
							},
						},
					];
				}
			} catch {
				/* malformed payload — ignore */
			}
			return [];
		}
		// Request-slot gating: the child was queued behind the shared cap
		// (request-slots.ts) and says so, so its row can too. `acquired` carries no
		// numbers — the next real activity is the cleanup mechanism (same rule as
		// the retry wait above).
		if (raw.method === "setStatus" && raw.statusKey === GATE_STATUS_KEY) {
			try {
				const parsed = JSON.parse(raw.statusText) as { op?: unknown; held?: unknown; max?: unknown };
				if (parsed.op === "acquired") return [{ type: "slot_clear" }];
				if (parsed.op === "wait") {
					const held = parsed.held;
					const max = parsed.max;
					// Defensive: a row that says `(4/2)` is garbage whatever produced it,
					// and this layer already rejects invented numbers.
					if (!isCount(max) || !isNonNegativeNumber(held) || held > max) return [];
					return [{ type: "slot_wait", held, max }];
				}
			} catch {
				/* malformed payload — ignore */
			}
			return [];
		}
		// Tree telemetry: same transport, own reserved key, validated per-op.
		if (raw.method === "setStatus" && raw.statusKey === TREE_STATUS_KEY) {
			try {
				return [{ type: "agent_tree" as const, event: parseTreeEvent(JSON.parse(raw.statusText)) }].filter(
					(e) => e.event !== undefined,
				) as [{ type: "agent_tree"; event: AgentTreeEvent }];
			} catch {
				return []; // malformed payload — ignore
			}
		}
		return [];
	}

	if (raw.type === "agent_end") {
		// pi marks an agent_end with `willRetry: true` when it will transparently
		// retry the turn (e.g. transient API errors). That first error is not a
		// failure — the final agent_end decides. Without this gate the stale
		// error would land in agentError, which has no reset path, and a
		// retried-and-successful sub-agent would report failed.
		if (raw.willRetry === true) return [];
		const messages = raw.messages as Array<{ role?: string; stopReason?: string; errorMessage?: unknown }> | undefined;
		if (Array.isArray(messages)) {
			for (let i = messages.length - 1; i >= 0; i--) {
				const m = messages[i];
				if (m?.role === "assistant" && m.stopReason === "error") {
					return [
						{
							type: "agent_failed",
							error: typeof m.errorMessage === "string" && m.errorMessage ? m.errorMessage : "Agent model API error",
						},
					];
				}
			}
		}
		return [];
	}

	return [];
}

/** A positive attempt counter: a missing/zero/NaN one would render as `0/0`. */
function isCount(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function isNonNegativeNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/**
 * The first line that says something, capped for a one-line widget row.
 *
 * Errors arrive as paragraphs (a provider message plus its own explanation);
 * the first line is the head that names the cause. The cap exists so the whole
 * `retry n/m in Xs: reason` sentence stays inside a normal terminal width: the
 * widget's activity row is TAIL-truncated (pi-ui widget.ts, keep: "tail"), so
 * an over-long reason would eat the head — the `retry n/m in Xs:` half that
 * tells the reader it is waiting rather than stuck.
 */
function firstLine(text: unknown, max = 40): string {
	const lines = typeof text === "string" ? text.split(/\r?\n/) : [];
	const line = lines.map((l) => l.trim()).find((l) => l) ?? "";
	// Code-point-safe, like summarizeArgs: slicing UTF-16 at the cap can split a
	// surrogate pair and emit U+FFFD.
	const chars = Array.from(line);
	return chars.length > max ? `${chars.slice(0, max - 1).join("")}\u2026` : line;
}

/** Validate an untrusted tree-event payload, op by op. Undefined = malformed. */
function parseTreeEvent(value: unknown): AgentTreeEvent | undefined {
	if (!value || typeof value !== "object") return undefined;
	const v = value as Record<string, unknown>;
	if (typeof v.id !== "string" || !v.id) return undefined;
	switch (v.op) {
		case "add":
			if (typeof v.label !== "string" || typeof v.startedAt !== "number" || typeof v.depth !== "number") {
				return undefined;
			}
			if (v.status !== "running" && v.status !== "idle") return undefined;
			return {
				op: "add",
				id: v.id,
				label: v.label,
				startedAt: v.startedAt,
				depth: v.depth,
				status: v.status,
				// Omitted when absent (older reporter) rather than defaulted — an
				// unknown parent must not be invented.
				...(typeof v.parent === "string" && v.parent ? { parent: v.parent } : {}),
			};
		case "activity":
			return isActivity(v.activity) ? { op: "activity", id: v.id, activity: v.activity } : undefined;
		case "remove":
			if (v.status !== "done" && v.status !== "failed" && v.status !== "stopped") return undefined;
			return { op: "remove", id: v.id, status: v.status as WidgetResult };
		default:
			return undefined;
	}
}

function isActivity(value: unknown): value is AgentActivity {
	if (!value || typeof value !== "object") return false;
	const v = value as Record<string, unknown>;
	if (v.kind === "thinking" || v.kind === "text") return typeof v.text === "string";
	if (v.kind === "tool") return typeof v.name === "string" && typeof v.args === "string";
	// Forwarded retry waits (a nested agent's own child): same row, same surface.
	if (v.kind === "throttled") {
		return (
			isCount(v.attempt) &&
			isCount(v.maxAttempts) &&
			v.attempt <= v.maxAttempts &&
			isNonNegativeNumber(v.delayMs) &&
			typeof v.reason === "string"
		);
	}
	// Forwarded slot waits (a nested agent queued behind the machine cap).
	if (v.kind === "gated") {
		return isCount(v.max) && isNonNegativeNumber(v.held) && v.held <= v.max;
	}
	return false;
}
