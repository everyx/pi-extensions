/**
 * pi-subagent — RPC JSONL protocol (pure functions).
 *
 * Framing matches pi's own rpc mode (`dist/modes/rpc/jsonl.js`): one JSON
 * object per line, split on `\n` only — never on U+2028/U+2029.
 *
 * We speak only the subset of the pi rpc protocol this extension needs:
 *   prompt / abort / get_last_assistant_text / get_state / get_session_stats /
 *   get_entries
 *
 * This module is deliberately free of process/stream I/O so it can be unit
 * tested standalone. All stateful wiring lives in rpc-client.ts.
 */

// ─── Commands we send on stdin ──────────────────────────────
//
// Commands carry NO caller-supplied id: RpcClient assigns a unique command
// id per request (correlation key for the pending map / response echo). The
// child (pi rpc-mode) only echoes command.id back — it never routes on it.

export interface RpcCommandPrompt {
	type: "prompt";
	message: string;
	/** When the child is streaming, queue instead of erroring
	 *  ("steer" = delivered after the current turn; "followUp" = after
	 *  everything settles). Omitted → idle starts a new turn, streaming errors. */
	streamingBehavior?: "steer" | "followUp";
}

interface RpcCommandAbort {
	type: "abort";
}

interface RpcCommandGetLastAssistantText {
	type: "get_last_assistant_text";
}

interface RpcCommandGetState {
	type: "get_state";
}

interface RpcCommandGetSessionStats {
	type: "get_session_stats";
}

/** Response is `{ entries: SessionEntry[], leafId }` — untyped here because we
 *  only inspect the two entry shapes we bill (usage-accounting.ts). */
interface RpcCommandGetEntries {
	type: "get_entries";
	/** Answer with the entries AFTER this entry id (pi: `slice(idx + 1)`). An id
	 *  the child does not know is an error, not an empty tail — the caller must
	 *  not move its cursor on it. Omitted = the whole session. */
	since?: string;
}

export type RpcCommand =
	| RpcCommandPrompt
	| RpcCommandAbort
	| RpcCommandGetLastAssistantText
	| RpcCommandGetState
	| RpcCommandGetSessionStats
	| RpcCommandGetEntries;

// ─── Responses and events we read from stdout ──────────────

interface RpcResponseSuccess<T = unknown> {
	id?: string;
	type: "response";
	command: string;
	success: true;
	data?: T;
}

interface RpcResponseError {
	id?: string;
	type: "response";
	command: string;
	success: false;
	error: string;
}

export type RpcResponse = RpcResponseSuccess | RpcResponseError;

/** Session events (agent_settled, agent_end, message_update, …) plus extension_* messages. */
export type RpcEvent = { type: string } & Record<string, unknown>;

type ParsedLine = { kind: "response"; response: RpcResponse } | { kind: "event"; event: RpcEvent };

// ─── In-tree messaging (agent_send) ────────────────────────

/** One agent_send payload — flows child→parent over the event stream
 * (extension_ui_request) and parent→child as an rpc prompt. */
export interface AgentMessage {
	/** Routing target: a direct-child id ("max") or "@parent". */
	to: string;
	/** Sender's agent id ("" for the root session). */
	from: string;
	/** Message text (LLM-visible content). */
	message: string;
}

/** Routing decision for one message at one process. */
export type RouteDecision =
	| { kind: "parent"; message: AgentMessage }
	| { kind: "child"; childId: string; message: AgentMessage }
	| { kind: "error"; reason: string };

/**
 * Route one message against the local view — the mechanism is a pure point-
 * to-point deliverer, routing is the LLM's job: it only ever addresses agents
 * it knows (my direct children, or "@parent"). Anything else is an explicit
 * error — no automatic forwarding, no mechanism-level pathfinding.
 *
 *   "@parent"  → deliver to my parent's LLM (error at root)
 *   a direct child → deliver to that child
 *   anything else → error (the LLM routes via known ids, hop by hop)
 */
export function routeMessage(message: AgentMessage, childIds: readonly string[], hasParent: boolean): RouteDecision {
	if (message.to === "@parent") {
		return hasParent ? { kind: "parent", message } : { kind: "error", reason: "root session has no parent" };
	}
	// We teach the @ reference form in the UI/content — honour it when it
	// comes back as an argument (the guidance's side of the bargain).
	const target = message.to.startsWith("@") ? message.to.slice(1) : message.to;
	if (childIds.includes(target)) {
		return { kind: "child", childId: target, message };
	}
	// An id we do not know is never a typo to retry: agents are addressed by
	// ids we handed out, and an id that is gone is gone (finished, stopped, or
	// from a previous session — a session-end note says which). Saying what to
	// do next is what stops the retry loop.
	return { kind: "error", reason: `${message.to} is not running any more — spawn a new agent instead.` };
}

/**
 * The `@id` form the UI teaches, normalised back into the id the registry keys
 * on: surrounding space goes (a caller quoting an id may pad it) and one leading
 * `@` is stripped. Nothing else — an id that comes back unknown stays unknown,
 * because "repairing" it would address something the caller did not name.
 *
 * Deliberately NOT used by `agent_send`: there `@parent` is a route, and
 * stripping its `@` would turn the upward corridor into a child named "parent".
 */
export function stripIdRef(raw: string): string {
	return raw.trim().replace(/^@/, "");
}

/** LLM-visible sender prefix: "[from max] " (root session: ""). */
export function formatFrom(from: string): string {
	return from ? `[from ${from}] ` : "";
}

// ─── Pure helpers ──────────────────────────────────────────

/** Serialize a command to a single JSONL line (LF-terminated). */
export function serializeCommand(command: RpcCommand): string {
	return `${JSON.stringify(command)}\n`;
}

/**
 * Classify a single JSONL line as a response or an event.
 * Returns null for empty lines, unparseable JSON, and malformed records.
 */
export function parseLine(line: string): ParsedLine | null {
	const trimmed = line.trim();
	if (!trimmed) return null;

	let value: unknown;
	try {
		value = JSON.parse(trimmed);
	} catch {
		return null;
	}
	if (typeof value !== "object" || value === null) return null;

	const obj = value as Record<string, unknown>;

	if (obj.type === "response") {
		if (typeof obj.command !== "string" || typeof obj.success !== "boolean") return null;
		return { kind: "response", response: value as RpcResponse };
	}

	if (typeof obj.type === "string") {
		return { kind: "event", event: value as RpcEvent };
	}

	return null;
}
