/**
 * pi-subagent — AgentProcess.
 *
 * One resident `pi --mode rpc` child, wrapped behind Agent-tool semantics.
 * The parent extension holds N AgentProcess instances (foreground: one at a
 * time; background: several).
 *
 * Lifecycle:
 *   constructed (queued) → spawnAndSend(prompt) → running
 *   [ optional: steer(msg) / abort() while running ]
 *   waitForCompletion()  → terminal (completed / failed / stopped)
 *   stop()               → graceful stdin EOF, SIGTERM fallback
 *
 * A constructed instance may wait for a quota slot before it is admitted
 * (`deferClient`): then it has no child process at all — the client, which
 * spawns the child, is built by spawnAndSend — and stop()/sendMessage() must
 * not touch one. `startedAt` is the admission time, so the wait costs neither
 * process nor timeout budget (SPEC: 子代理数量配额).
 *
 * Token limits: none. A timeoutMs (if set) triggers a hard abort → graceful
 *   settle within the grace window → hard-stop if it never settles. Otherwise
 *   the child runs until it finishes or is stopped via agent_stop.
 */

import { existsSync, statSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { AgentTreeEvent } from "./event-interpret.js";
import { type AgentActivity, interpretEvent } from "./event-interpret.js";
import type { AgentMessage, RpcCommand, RpcEvent } from "./protocol.js";
import { parseDigits } from "./quota.js";
import { RpcClient, type RpcClientOptions } from "./rpc-client.js";
import { readState } from "./state.js";
import type { RenderEvent } from "./types.js";
import { UsageLedger, usageEnabled } from "./usage-accounting.js";

/**
 * What ended the run, for the endings that cannot say so themselves.
 *
 * A completion carries its answer; a deadline stop and a failure carry
 * nothing — the child was killed or cut off before it could speak. Left as a
 * bare `"status":"stopped"` the parent reads an unexplained death, guesses,
 * and spawns the task over from scratch; the session it already paid for is
 * one `resume` away (issue #51: 30 minutes re-run by hand). So every ending
 * other than "it finished" names its cause and says the run is resumable.
 */
export interface Ending {
	status: AgentStatus;
	/** The deadline fired and we killed it (as opposed to a user stop). */
	hardAborted: boolean;
	timeoutMs?: number;
	agentError?: string;
	exitCode: number | null;
	stderr?: string;
}

const RESUMABLE = "Continue the same session with `resume`.";

export function endingNote(e: Ending): string | undefined {
	if (e.hardAborted && e.timeoutMs !== undefined) {
		return `Stopped: the ${e.timeoutMs}ms timeout expired. ${RESUMABLE}`;
	}
	if (e.status === "failed") {
		const cause = sentence(
			e.agentError?.trim()
				? oneLine(e.agentError)
				: e.stderr?.trim()
					? oneLine(e.stderr)
					: e.exitCode !== null
						? `pi exited (code ${e.exitCode})`
						: "the run ended with an error",
		);
		return `Failed: ${cause} ${RESUMABLE}`;
	}
	if (e.status === "stopped") return `Stopped before it finished. ${RESUMABLE}`;
	return undefined;
}

/** The child's own words, then why it stopped — one paragraph each. */
export function withEnding(said: string, note: string | undefined): string {
	if (!note) return said;
	return said.trim() ? `${said}\n\n${note}` : note;
}

/** One sentence, one period: causes arrive with their own punctuation. */
function sentence(cause: string): string {
	return `${cause.replace(/[.\s]+$/, "")}.`;
}

/** The one line worth carrying: the last one that says something — errors
 *  end with their cause, not with the stack that led to it — capped so a
 *  trace cannot flood the parent's context. */
function oneLine(text: string): string {
	const lines = text.split(/\r?\n/).filter((line) => line.trim());
	for (let i = lines.length - 1; i >= 0; i--) {
		const line = lines[i].trim();
		if (!isFrame(line)) return cap(line);
	}
	// Nothing but frames: the last one beats saying nothing.
	return cap(lines.at(-1)?.trim() ?? "");
}

/** A location, not a cause: `at f (x.js:1:1)`, `File "x.py", line 3`,
 *  `... 5 more`. A trailing run of these is the part worth skipping. */
const FRAME = /^(at\s|File "|\.{3}(\s*\d|\s*$))/;

function isFrame(line: string): boolean {
	return FRAME.test(line);
}

function cap(line: string): string {
	return line.length > 200 ? `${line.slice(0, 200)}\u2026` : line;
}

/** Lifecycle state of one child. Exported because the narrow `RegisteredAgent`
 *  seam names it: the periodic usage sweep bills only `running` agents and has
 *  to say so in a type the registry can express. */
export type AgentStatus = "queued" | "running" | "completed" | "failed" | "stopped";

/** A depth from the environment: the fallback when unset, blank, or
 *  malformed — never NaN (a NaN cap would silently grant or deny delegation
 *  for a whole session), and never 0 for an empty string (`Number("")` is 0,
 *  which would quietly lock delegation out). Digits-only parsing is shared with
 *  the quota knob (quota.ts); the default and the "0 is legal" floor are this
 *  reader's own. */
export function readDepth(raw: string | undefined, fallback = 0): number {
	return parseDigits(raw) ?? fallback;
}

/** Whether a session at `depth` may delegate at all. A child at the cap gets
 *  no delegation tool — the capability is absent, not refused. */
export function canDelegate(depth: number, maxDepth: number): boolean {
	return depth < maxDepth;
}

/**
 * The environment that tells a child where it sits: its id, and its depth.
 *
 * Depth is what makes "the parent delegates, the child executes" structural
 * rather than advisory — a child at the cap has no delegation tool at all, so
 * the division of labour never depends on the model choosing to respect it.
 */
export function childEnv(agentId: string, parentDepth: number): Record<string, string> {
	return { PI_SUBAGENT_AGENT_ID: agentId, PI_SUBAGENT_DEPTH: String(parentDepth + 1) };
}

type TerminalStatus = Exclude<AgentStatus, "queued" | "running">;

interface AgentStats {
	tokens: number;
	toolUses: number;
	durationMs: number;
}

export interface AgentCompletion {
	status: TerminalStatus;
	output: string;
	stats: AgentStats;
	sessionPath?: string;
	sessionId?: string;
}

export interface AgentProcessOptions {
	cwd: string;
	/** Resolved "provider/id" model string, or inherit when omitted. */
	model?: string;
	/** Reasoning intensity ("off"…"max"), passed as --thinking. */
	thinking?: string;
	/** Tool allowlist (comma-joined into --tools). */
	tools?: string[];
	/** Short task label (notification card). */
	label: string;
	/** Short human-readable id ("max", "zoe") assigned by the registry (name-gen.ts). */
	agentId: string;
	/** Custom session storage dir (--session-dir) — keeps sub-agent sessions out of `pi -r`. */
	sessionDir?: string;
	/** Existing session file to continue (--session). The child loads that
	 *  history and runs the new prompt on top of it — the only way to pick up
	 *  work after the previous host exited. Ignored when omitted. */
	resumeSessionPath?: string;
	/** Total wall-clock timeout for the whole task (incl. multi-turn).
	 *  Omitted = no limit (the default): the child runs until it finishes
	 *  or is stopped — there is no token limit (SPEC: token 无任何限制). */
	timeoutMs?: number;
	/** After an abort, how long to wait for the child to settle before hard-stopping it. */
	abortSettleGraceMs?: number;
	/** Streamed assistant text deltas (rpc message_update/text_delta) — for live tool-card output. */
	onDelta?: (delta: string) => void;
	/** Thinking/tool activity transitions (no text delta involved) — for live tool-card rows. */
	onActivityChange?: (activity: AgentActivity | undefined) => void;
	/** In-tree message received from this child (extension_ui_request under the reserved key). */
	onMessage?: (message: AgentMessage) => void;
	/** Tree telemetry from this child's own spawns (extension_ui_request, tree key) — forward or apply. */
	onTreeEvent?: (event: AgentTreeEvent) => void;
	/** A woken persistent agent settled: "completed" → idle, "failed" → report + clean up. */
	onIdle?: (outcome: "completed" | "failed") => void;
	/** Resident after completion (idle, zero token) — explicit opt-in, default off. */
	persistent?: boolean;
	/** Construct without a child: the client (which spawns it) is built on
	 *  admission. Set for a spawn the quota made wait — a queued agent has no
	 *  process and must not have one (SPEC: 子代理数量配额). */
	deferClient?: boolean;
	/** Extra child environment (identity injection: PI_SUBAGENT_AGENT_ID / PI_SUBAGENT_PARENT). */
	env?: NodeJS.ProcessEnv;
}

interface AgentProcessDeps {
	/** Test seam: override client creation (defaults to a real RpcClient). */
	createClient?: (options: RpcClientOptions) => RpcClient;
	/** Test seam: the clock behind `startedAt` and the deadline (admission time). */
	now?: () => number;
}

const DEFAULT_ABORT_SETTLE_GRACE_MS = 30_000;
const STOP_GRACE_MS = 5_000;

/**
 * How long an INCREMENTAL usage read (`get_entries` with `since`) may take.
 *
 * A healthy child answers in a few round-trips because the answer is only the
 * tail. The FIRST read of a session has no cursor to send, so it is the whole
 * file and keeps the RPC default (10s) — its size, not our patience, decides.
 */
const USAGE_INCREMENTAL_TIMEOUT_MS = 1_500;

/** Ceiling for a bill that runs where the child may not answer at all
 *  (`agent_stop`, session shutdown). Measured: a dropped response here used to
 *  cost 10s of `agent_stop` plus 5s of stop grace, with nothing billed. */
const USAGE_STOP_TIMEOUT_MS = 1_500;

/**
 * Line cap for the child's stdout, raised from the client's 1 MiB default.
 *
 * `get_entries` is the one command whose response is proportional to the
 * session file (pi serializes it as a single JSONL line). Measured: a 1.17 MB
 * session exceeded the default cap, the line was dropped, and the read timed
 * out — so the children that spent the MOST were the ones never billed (68 of
 * 1769 local sessions are over 1 MiB, the largest 14.8 MB). 64 MiB covers the
 * largest session seen with room for a very long transcript, while still
 * bounding a runaway child.
 */
const MAX_RESPONSE_LINE_CHARS = 64 * 1024 * 1024;

// The only task-level limit is the opt-in timeoutMs: the Agent tool passes
// it when the caller wants a bound — the default is no limit (a Pi extension
// should not impose hidden deadlines on sub-agents).

/**
 * Why this session path cannot be resumed, or undefined when it looks usable.
 *
 * Deliberately shallow — pi owns the session format, and a corrupt file gets a
 * clear error from pi itself ("Session file is not a valid pi session: …"). The
 * two cases worth catching here are the ones pi handles badly or silently:
 *
 *   - a directory: pi fails with a bare `EISDIR` that names neither the file
 *     nor the parameter;
 *   - an empty file: pi accepts it and starts a FRESH session, so the caller
 *     believes it resumed while the context is empty — a wrong answer, not a
 *     bad message.
 *
 * Permission errors are left to pi too: only the process that owns the file
 * knows what it can read.
 */
export function resumePathError(path: string): string | undefined {
	if (!existsSync(path)) return `session not found: ${path}`;
	let stat: ReturnType<typeof statSync>;
	try {
		stat = statSync(path);
	} catch {
		return `cannot read session file: ${path}`;
	}
	if (!stat.isFile()) return `not a session file: ${path}`;
	if (stat.size === 0) return `session file is empty (nothing to resume): ${path}`;
	return undefined;
}

/**
 * argv for the child `pi --mode rpc` (the mode itself is added by RpcClient).
 *
 * A resumed session gets `--session <path>` and no `--session-dir`: the file
 * already knows where it lives, and pointing both at once would be two
 * sources for one decision.
 *
 * Pure and exported so the flag wiring is testable without spawning anything.
 */
/**
 * The control surface this extension owns. A plain `--tools` list replaces the
 * whole selection, and that selection includes these — so a whitelist meant to
 * narrow a child's work would silently take them away too. We tell a stuck
 * sub-agent to ask its parent (`agent_send @parent`); removing the asking tool
 * leaves it holding a rule it cannot follow, and the rule disappears with the
 * tool, so it never learns it had a way to ask.
 *
 * Restoring all three keeps one rule — the whitelist narrows what a child may
 * do, never which of these it keeps — and lets the depth cap stay the only
 * thing deciding whether a child may delegate: at the cap `agent_spawn` is not
 * registered, and a name in `--tools` that matches nothing is simply skipped
 * (verified against pi).
 *
 * This is a guardrail, not a sandbox. A whitelist shapes what a task needs; a
 * child that escapes it would reach the same machine through bash anyway.
 */
const PLUMBING_TOOLS = ["agent_send", "agent_stop", "agent_spawn"];

/** Restore the child's transport to an explicit tool whitelist. */
export function withPlumbing(tools: string[]): string[] {
	// pi's additive syntax starts from the default set and applies the caller's
	// own additions and removals. Rewriting that list would override choices
	// made on purpose, and pi rejects mixing the two forms anyway.
	if (tools.some((t) => t.startsWith("+") || t.startsWith("-"))) return tools;
	return [...tools, ...PLUMBING_TOOLS.filter((t) => !tools.includes(t))];
}

export function buildChildArgs(options: {
	model?: string;
	thinking?: string;
	tools?: string[];
	label: string;
	sessionDir?: string;
	resumeSessionPath?: string;
}): string[] {
	const args: string[] = [];
	if (options.model) args.push("--model", options.model);
	if (options.thinking) args.push("--thinking", options.thinking);
	if (options.tools && options.tools.length > 0) args.push("--tools", withPlumbing(options.tools).join(","));
	// Label names the session (--name, capped at 80 chars).
	args.push("--name", options.label.slice(0, 80));
	if (options.resumeSessionPath) args.push("--session", options.resumeSessionPath);
	else if (options.sessionDir) args.push("--session-dir", options.sessionDir);
	return args;
}

export class AgentProcess {
	readonly agentId: string;
	readonly label: string;
	/** When this run was ADMITTED (spawnAndSend), not when it was built. A
	 *  queued agent is constructed earlier, and that wait belongs to neither the
	 *  `timeoutMs` budget nor the row's elapsed time — so the clock starts here. */
	startedAt: number;
	readonly model: string | undefined;
	readonly thinking: string | undefined;
	/** Resident after completion (idle, zero token) — explicit opt-in. */
	readonly persistent: boolean;

	status: AgentStatus = "queued";

	/** True when stop() was called via agent_stop (deliberate user action → no notification). */
	stoppedByControl = false;

	/** Null until admitted: a queued agent has no child, and everything that
	 *  talks to one must handle "no client" instead of assuming it. */
	private client: RpcClient | null;
	private readonly clientOptions: RpcClientOptions;
	private readonly createClient: (options: RpcClientOptions) => RpcClient;
	private readonly now: () => number;
	/** spawnAndSend has been called: there is (or was) a child to talk to. */
	private started = false;
	private readonly timeoutMs: number | undefined;
	private readonly abortSettleGraceMs: number;

	private settleWaiters = new Set<() => void>();
	/** Total agent_settled events seen; lets awaitSettled skip settles that
	 *  arrived while no waiter was attached (synchronous test emit pattern). */
	private settleCount = 0;
	/** settleCount observed at the last awaitSettled() call. */
	private lastSettledCount = 0;
	private done = false;
	private hardAborted = false;
	/** Model API error captured from agent_end (stopReason "error"). */
	private agentError: string | null = null;
	/** Latest activity excerpt for the widget. */
	private latestActivity: AgentActivity | null = null;
	/** Ordered activity stream — accumulated from RPC events at the source. */
	private events: RenderEvent[] = [];
	/** Tail of the one-at-a-time bill queue (accountUsage). */
	private usageChain: Promise<void> = Promise.resolve();
	/** The conversation this process was spawned in. A bill that comes back under
	 *  a different generation belongs to a session file that is no longer ours. */
	private readonly convGen: number | undefined;
	/** This child session's billing cursor — how far into it the parent's totals
	 *  have been billed (usage-accounting.ts). */
	private readonly usage: UsageLedger;
	/** This child continues an existing session file (its history is billed
	 *  elsewhere — see spawnAndSend). */
	private readonly resumed: boolean;

	sessionPath?: string;
	sessionId?: string;

	constructor(options: AgentProcessOptions, deps: AgentProcessDeps = {}) {
		this.agentId = options.agentId;
		this.label = options.label;
		this.usage = new UsageLedger(options.label);
		this.convGen = readState()?.convGen;
		this.resumed = Boolean(options.resumeSessionPath);
		this.timeoutMs = options.timeoutMs;
		this.abortSettleGraceMs = options.abortSettleGraceMs ?? DEFAULT_ABORT_SETTLE_GRACE_MS;
		this.model = options.model;
		this.thinking = options.thinking;
		this.persistent = options.persistent ?? false;
		this.onDelta = options.onDelta;
		this.onActivityChange = options.onActivityChange;
		this.onMessage = options.onMessage;
		this.onTreeEvent = options.onTreeEvent;
		this.onIdle = options.onIdle;

		const args = buildChildArgs(options);

		this.now = deps.now ?? Date.now;
		this.startedAt = this.now();
		this.createClient = deps.createClient ?? ((options: RpcClientOptions) => new RpcClient(options));
		this.clientOptions = {
			args,
			cwd: options.cwd,
			env: options.env,
			maxLineChars: MAX_RESPONSE_LINE_CHARS,
			onEvent: (event) => this.onEvent(event),
			onExit: () => {
				// Process died (any reason): release everyone waiting on settle.
				this.settle();
				this.done = true;
			},
		};
		// A queued spawn is built WITHOUT a child: the process is spawned by the
		// client's constructor, so constructing it here would mean a resident pi
		// per waiting agent — the opposite of what the queue is for.
		this.client = options.deferClient ? null : this.createClient(this.clientOptions);
	}

	// ── Public API ─────────────────────────────────────────

	/**
	 * Spawn + send the prompt; resolves once the prompt preflight succeeded.
	 *
	 * This call IS the admission: the clock behind `timeoutMs` and the row's
	 * elapsed time starts here, and a queued agent's client (hence its child
	 * process) is created here too.
	 */
	async spawnAndSend(prompt: string): Promise<{ ok: true } | { ok: false; error: string }> {
		// A cancelled queued spawn must not produce a child: the state machine
		// already said "stopped" (stop() on a never-admitted agent), and creating
		// the client here would put a running process behind that status.
		// Checked before `started` / `startedAt` move, so a refusal leaves no
		// half-started state behind.
		if (this.done || this.stoppedByControl) return { ok: false, error: "agent was stopped before it started" };
		this.started = true;
		this.startedAt = this.now();
		const client = this.ensureClient();

		const response = await client.sendCommand({ type: "prompt", message: prompt }).catch((err: Error) => ({
			type: "response" as const,
			command: "prompt",
			success: false as const,
			error: err.message,
		}));

		if (!response.success) {
			this.status = "failed";
			return { ok: false, error: response.error };
		}

		// Best-effort session info for the notification / attach (issue #10).
		const data = await this.sendData<{ sessionFile?: string; sessionId?: string }>({ type: "get_state" });
		if (data) {
			this.sessionPath = data.sessionFile;
			this.sessionId = data.sessionId;
		}

		// A resumed session was billed where it ran; only what THIS run adds
		// belongs to this conversation. Read now, before the first assistant
		// message lands — the prompt is already out, so this is the earliest
		// moment the session exists, and a fast child could still beat us (an
		// under-count of one turn, the harmless direction).
		// Nothing to baseline while the chain is off — the read is the whole
		// session, and its only purpose is to place a cursor that will never be
		// used. `PI_SUBAGENT_USAGE` is fixed for the life of the process (it is an
		// environment variable; nothing at runtime can change it), so "off at spawn"
		// means "off for this run": there is no later moment that would need it.
		if (this.resumed && usageEnabled()) {
			const entries = await this.sendData<{ entries?: unknown[] }>({ type: "get_entries" });
			if (entries && Array.isArray(entries.entries)) {
				this.usage.baseline(entries.entries);
			} else {
				// Fail closed. Without a baseline the first bill counts the whole
				// resumed history as this run's spend — measured: 300 cached input
				// tokens of history plus 7 new ones written out as 307. No bill at
				// all is the direction that stays correct.
				this.usage.disable();
			}
		}

		// Admission, not construction: a queued agent was built long before it
		// started, and that wait must not count. A stop that landed during this
		// round trip wins — overwriting it here would report a completed turn for
		// an agent the user already stopped (and flip a persistent one to idle).
		if (!this.stoppedByControl && !this.done) this.status = "running";
		return { ok: true };
	}

	/** Hard-interrupt the current turn. */
	async abort(): Promise<void> {
		await this.client?.sendCommand({ type: "abort" }).catch(() => {});
	}

	/**
	 * Deliver one in-tree message to this agent (parent→child): a prompt
	 * with streamingBehavior "steer" — idle starts a new turn (wake), a
	 * running child queues it (delivered after the turn). Resolves whether
	 * the prompt preflight accepted the message. Waking an idle persistent
	 * agent flips it back to running.
	 *
	 * A queued agent has no child yet, so there is nothing to steer: returns
	 * false rather than pretending the message was taken (the tool layer names
	 * the reason — a queue is not a silent drop).
	 */
	async sendMessage(text: string): Promise<boolean> {
		const client = this.client;
		if (!client) return false;
		const response = await client
			.sendCommand({ type: "prompt", message: text, streamingBehavior: "steer" })
			.catch((err: Error) => ({
				type: "response" as const,
				command: "prompt" as const,
				success: false as const,
				error: err.message,
			}));
		if (!response.success) return false;
		// Woke an idle persistent agent — activity resumes.
		if (this.status === "completed") this.status = "running";
		return true;
	}

	/** Current final assistant text (rpc get_last_assistant_text). */
	async lastOutput(): Promise<string> {
		const data = await this.sendData<{ text?: string | null }>({ type: "get_last_assistant_text" });
		return data?.text ?? "";
	}

	/** Best-effort token/tool stats from get_session_stats. */
	async getStats(): Promise<{ tokens: number; toolUses: number } | null> {
		const data = await this.sendData<{ tokens?: { total?: number }; toolCalls?: number }>({
			type: "get_session_stats",
		});
		if (!data) return null;
		return {
			tokens: data.tokens?.total ?? 0,
			toolUses: data.toolCalls ?? 0,
		};
	}

	/**
	 * Bill the model usage this child's own session recorded into the parent's
	 * session totals (usage-accounting.ts owns what that means).
	 *
	 * Reads the child, so it only works while the child is alive — and it is
	 * idempotent by cursor (`since` + `lastId`), which is what lets every
	 * terminal path call it without worrying about which one gets there first.
	 *
	 * `sink` is for the one caller whose handle is about to disappear: session
	 * shutdown writes through the handle it captured, because the shared state
	 * has none by then (usage-accounting.ts says why that write is legal).
	 * `timeoutMs` bounds the read, so a wedged child cannot hold the exit.
	 *
	 * One bill at a time, and that is what keeps "never billed twice" a property
	 * of the code rather than of the transport. Two terminal paths really do meet
	 * here — a completion is still fetching `get_stats` when a stop starts, and
	 * shutdown runs alongside both — so two reads can be in flight against the
	 * same cursor. Sequential answers happen to make the second one a no-op, but
	 * that is an ordering guarantee of the child's stdout, not of this ledger;
	 * queueing instead means every read is issued against the cursor the previous
	 * bill left behind.
	 */
	accountUsage(sink?: ExtensionAPI, timeoutMs?: number): Promise<void> {
		// Nothing ran, nothing to bill: a queued agent has no child and no session,
		// and the shutdown path bills every tracked agent (queued ones included).
		if (!this.started) return Promise.resolve();
		// One gate at the single entry every billing path shares (both terminal
		// paths, the wake, shutdown, the periodic sweep), so `off` cannot mean
		// "some paths still write": nothing is read from the child, nothing is
		// appended to the parent. Checked here rather than in the callers because
		// a caller added later must not have to know the switch exists.
		if (!usageEnabled()) return Promise.resolve();
		const next = this.usageChain.then(() => this.billUsage(sink, timeoutMs));
		// Keep the chain alive after a rejection: this method is called from
		// floating promises, and a poisoned chain would silently stop billing.
		this.usageChain = next.catch(() => {});
		return next;
	}

	/** The serialized body of a bill (see accountUsage). */
	private async billUsage(sink?: ExtensionAPI, timeoutMs?: number): Promise<void> {
		if (!this.mayBill(sink)) return;
		try {
			const since = this.usage.since;
			const command: RpcCommand = since === undefined ? { type: "get_entries" } : { type: "get_entries", since };
			const data = await this.sendData<{ entries?: unknown[] }>(
				command,
				timeoutMs ?? (since === undefined ? undefined : USAGE_INCREMENTAL_TIMEOUT_MS),
			);
			// A read that failed (timeout, dead child, an id the child does not
			// know) leaves the cursor exactly where it was: the next read asks from
			// the same id, so nothing is billed twice and nothing is dropped
			// silently.
			if (!data || !Array.isArray(data.entries)) return;
			// Asked again AFTER the round trip, not just before it: the read is the
			// window in which a session switch happens (5s for a sweep), and the
			// write below goes through whatever handle is live at that moment.
			// Checking once, on the way in, is what let a swept read bill the old
			// conversation's spend into the new conversation's file.
			if (!this.mayBill(sink)) return;
			this.usage.account(data.entries, sink);
		} catch {
			// Callers await this in front of work that matters more than the
			// record (a report, a stop, pi's exit); the ledger already swallows
			// its own failures, so only a surprise lands here.
		}
	}

	/**
	 * Whether this bill may still reach the session it was started for.
	 *
	 * `sink` means the caller holds a handle valid for THIS session and is already
	 * inside a path that knows the conversation is ending (shutdown) — the one
	 * caller that outlives the shared state on purpose. Every other caller has to
	 * prove the conversation is still the same one: no `ended` (the exit path has
	 * already billed this agent through the handle it captured, so the answer
	 * would be thrown away; measured, every tracked agent was read twice at quit),
	 * and no generation change (`ended` alone is not enough — the successor RESETS
	 * it while adopting, so a read that outlives a session switch would come back
	 * to a live state and bill one conversation's spend into the next one's file).
	 *
	 * Also false once this run has given billing up: reading a whole session only
	 * to throw it away costs a timeout per terminal path on exactly the sessions
	 * large enough to fail.
	 */
	private mayBill(sink?: ExtensionAPI): boolean {
		if (this.usage.disabled) return false;
		if (sink) return true;
		const state = readState();
		if (!state) return true;
		return !state.ended && state.convGen === this.convGen;
	}

	/** sendCommand → typed response payload (null on failure/timeout/empty).
	 *  Never creates the client: there is nothing to ask before admission. */
	private async sendData<T>(command: RpcCommand, timeoutMs?: number): Promise<T | null> {
		const client = this.client;
		if (!client) return null;
		const response = await client.sendCommand(command, timeoutMs).catch(() => null);
		if (!response?.success || !response.data) return null;
		return response.data as T;
	}

	/**
	 * Wait until the agent reaches a terminal state.
	 *
	 * The wait is bounded by the overall deadline: a child stuck in a hung
	 * model call would otherwise make us wait forever (issue #10, session
	 * 019fc63c: sub-agent completed but never settled; only a user interrupt
	 * released the wait). On deadline we abort, give the child a grace window
	 * to settle, then hard-stop it.
	 */
	async waitForCompletion(): Promise<AgentCompletion> {
		// The budget starts at ADMISSION, not at this call and not at the
		// construct: a queued agent may have waited minutes for its slot, and that
		// wait must not eat the deadline the caller asked for.
		// No deadline when timeoutMs is omitted — the child runs until it
		// settles or is stopped (no token limit exists). `deadline` stays
		// undefined so `remaining` is undefined and awaitSettled waits forever
		// (its own `timeoutMs !== undefined` guard skips the timer).
		const deadline = this.timeoutMs === undefined ? undefined : this.startedAt + this.timeoutMs;
		const client = this.client;
		// Defensive: nothing to wait for before admission (the wiring calls this
		// right after spawnAndSend, which creates the client).
		if (!client) return { status: "stopped", output: "", stats: { tokens: 0, toolUses: 0, durationMs: 0 } };

		// Wait for the first settle to resolve, the child to exit (onExit flips
		// `done`), or the deadline. A deadline with neither is outright stuck:
		// abort and give the child a bound to settle, hard-stopping if it can't.
		if (this.status === "running" && !this.done) {
			const remaining = deadline === undefined ? undefined : Math.max(0, deadline - Date.now());
			const settled = await this.awaitSettled(remaining);
			if (!this.done && !settled) {
				this.hardAborted = true;
				await this.abortAndWait();
			}
		}

		this.done = true;
		if (this.status === "stopped") {
			// Already stopped externally (agent_stop) — keep it.
		} else if (this.hardAborted) {
			this.status = "stopped";
		} else if (this.agentError) {
			this.status = "failed";
		} else if (client.exitCode !== null && client.exitCode !== 0) {
			this.status = "failed";
		} else {
			this.status = "completed";
		}

		// The failed/stopped endings have no words of their own — the reason
		// rides in a note, after whatever the child did manage to say.
		const finalOutput = withEnding(
			await this.lastOutput(),
			endingNote({
				status: this.status,
				hardAborted: this.hardAborted,
				timeoutMs: this.timeoutMs,
				agentError: this.agentError ?? undefined,
				exitCode: client.exitCode,
				stderr: client.stderrText,
			}),
		);
		const stats = await this.getStats();
		// A turn ended: what it spent belongs to the parent's totals (issue #80).
		await this.accountUsage();
		return {
			status: this.status,
			output: finalOutput,
			stats: {
				tokens: stats?.tokens ?? 0,
				toolUses: stats?.toolUses ?? 0,
				durationMs: this.now() - this.startedAt,
			},
			sessionPath: this.sessionPath,
			sessionId: this.sessionId,
		};
	}

	/**
	 * Graceful stop: stdin EOF → pi rpc shutdown(). If the child doesn't
	 * exit within STOP_GRACE_MS, SIGTERM as a fallback. Flags the stop as
	 * user-controlled (agent_stop / cancel) — suppresses notifications.
	 */
	async stop(): Promise<void> {
		const client = this.client;
		if (client === null) {
			// Never admitted (queued): there is no child to signal, no session to
			// bill and nothing to release. Leave a terminal state so the queue, the
			// registry and every finish path agree this agent will not run.
			this.stoppedByControl = true;
			this.status = "stopped";
			this.done = true;
			this.settle();
			return;
		}
		if (this.done) {
			// Terminal already — but "done" is not "idle": an agent the drain
			// rule held kept working after its turn, and this is the last moment
			// its session is readable. Bill whatever arrived since, then let go —
			// on the same bound as the hard stop, because a caller waiting on
			// `agent_stop` must not inherit an unresponsive child's timeout.
			await this.accountUsage(undefined, USAGE_STOP_TIMEOUT_MS);
			client.endInput();
			return;
		}
		this.stoppedByControl = true;
		await this.hardStop();
	}

	/** stdin EOF + SIGTERM fallback; waits for the child to exit. */
	private async hardStop(): Promise<void> {
		const client = this.client;
		if (!client) return; // only reachable from an admitted run (see stop)
		// Here too, because the timeout escalation reaches the hard stop without
		// passing through stop(): bill the child while it can still answer — and
		// on a bound, since a child that does not answer is WHY this path exists.
		await this.accountUsage(undefined, USAGE_STOP_TIMEOUT_MS);
		this.status = "stopped";
		this.done = true;
		client.endInput();
		this.settle();
		await Promise.race([client.waitForExit(), new Promise((resolve) => setTimeout(resolve, STOP_GRACE_MS))]);
		if (!client.isClosed) client.kill("SIGTERM");
	}

	/** The child, created on admission — the one path that may spawn a process. */
	private ensureClient(): RpcClient {
		if (!this.client) this.client = this.createClient(this.clientOptions);
		return this.client;
	}

	/** Latest activity excerpt for the widget (undefined until the first message_update). */
	getLatestActivity(): AgentActivity | undefined {
		return this.latestActivity ?? undefined;
	}

	/**
	 * Ordered activity stream accumulated from every RPC event this agent
	 * processed. Thinking and tool-call activity are recorded as they arrive;
	 * text_delta events are folded into the current text event (consecutive
	 * deltas append). The stream mirrors pi's session replay order.
	 */
	getEvents(): RenderEvent[] {
		return this.events;
	}

	// ── Internal ───────────────────────────────────────────

	private readonly onDelta: ((delta: string) => void) | undefined;
	private readonly onActivityChange: ((activity: AgentActivity | undefined) => void) | undefined;
	private readonly onMessage: ((message: AgentMessage) => void) | undefined;
	private readonly onTreeEvent: ((event: AgentTreeEvent) => void) | undefined;
	private readonly onIdle: ((outcome: "completed" | "failed") => void) | undefined;

	private onEvent(event: RpcEvent): void {
		// Raw protocol shapes are interpreted in event-interpret.ts — the only
		// place pi's event vocabulary is mapped onto ours. Since v0.84.0 the
		// wire carries only assistantMessageEvent deltas, so each event maps to
		// a discrete marker here: the policy surface is settle bookkeeping,
		// thinking/tool activity push, streamed text folding, and in-tree
		// message delivery.
		for (const ev of interpretEvent(event)) {
			switch (ev.type) {
				case "settled":
					this.settle();
					// Persistent agent woke by sendMessage finished its follow-up
					// turn — completed goes back to idle; a model error is reported
					// honestly (never disguised as idle).
					if (this.done && this.persistent && this.status === "running") {
						this.status = this.agentError ? "failed" : "completed";
						this.onIdle?.(this.agentError ? "failed" : "completed");
					}
					break;
				case "thinking":
					// Collapse consecutive thinking deltas into one marker.
					if (this.events[this.events.length - 1]?.kind !== "thinking") {
						this.events.push({ kind: "thinking" });
						const activity: AgentActivity = { kind: "thinking", text: "" };
						this.latestActivity = activity;
						this.onActivityChange?.(activity);
					}
					break;
				case "tool_call": {
					// toolcall_end is the authoritative tool call: the wire streams
					// the name on toolcall_start and the arguments on toolcall_delta,
					// but only the end event carries the complete call, so the earlier
					// events are deliberately ignored. The row stays visible while the
					// tool actually executes, mirroring the pre-v0.84 card.
					this.events.push(ev.activity);
					this.latestActivity = ev.activity;
					this.onActivityChange?.(ev.activity);
					break;
				}
				case "text_delta": {
					// Fold consecutive text deltas into the current text event.
					const last = this.events[this.events.length - 1];
					if (last?.kind === "text") {
						last.text += ev.delta;
					} else {
						this.events.push({ kind: "text", text: ev.delta });
					}
					// Widget excerpt reflects the latest streamed text.
					this.latestActivity = { kind: "text", text: last?.kind === "text" ? last.text : ev.delta };
					this.onDelta?.(ev.delta);
					break;
				}
				case "throttled":
					// Waiting, not computing — see AgentActivity in event-interpret.ts for
					// why this is the latest activity and never a card event.
					this.latestActivity = ev.activity;
					this.onActivityChange?.(ev.activity);
					break;
				case "agent_failed":
					this.agentError = ev.error;
					break;
				case "agent_msg":
					this.onMessage?.(ev.message);
					break;
				case "agent_tree":
					this.onTreeEvent?.(ev.event);
					break;
			}
		}
	}

	private settle(): void {
		// Count-based: agent_settled fires when the child's run loop finishes —
		// a steer re-runs the loop and settles again, so each post-steer/
		// post-abort turn must be awaited (no one-shot latch). The count also
		// survives settles that arrive while no waiter is attached.
		this.settleCount++;
		for (const waiter of this.settleWaiters) waiter();
		this.settleWaiters.clear();
	}

	/**
	 * Resolve true on the next settle, or false after timeoutMs (no timeout
	 * when omitted). The waiter is removed from the set on either path so a
	 * late settle can't double-resolve.
	 */
	private awaitSettled(timeoutMs?: number): Promise<boolean> {
		if (this.done) return Promise.resolve(true);
		// A settle arrived since our last wait — pass through immediately.
		if (this.settleCount > this.lastSettledCount) {
			this.lastSettledCount = this.settleCount;
			return Promise.resolve(true);
		}
		return new Promise((resolve) => {
			let timer: NodeJS.Timeout | undefined;
			const onSettle = () => {
				if (timer) clearTimeout(timer);
				this.settleWaiters.delete(onSettle);
				this.lastSettledCount = this.settleCount;
				resolve(true);
			};
			if (timeoutMs !== undefined) {
				timer = setTimeout(() => {
					this.settleWaiters.delete(onSettle);
					resolve(false);
				}, timeoutMs);
			}
			this.settleWaiters.add(onSettle);
		});
	}

	/**
	 * Abort the child and wait (bounded) for its settle. An abort can be
	 * ineffective when the child is stuck — hung model call, wedged run loop:
	 * if no settle arrives within the grace window, hard-stop the child (stdin
	 * EOF + SIGTERM fallback) so waitForCompletion can never hang forever.
	 */
	private async abortAndWait(): Promise<void> {
		await this.abort().catch(() => {});
		const settled = await this.awaitSettled(this.abortSettleGraceMs);
		if (!settled && !this.done && this.client?.exitCode === null) {
			// Timeout/limit escalation, NOT a user-controlled stop — hard-stop
			// without flagging stoppedByControl so background notifications still fire.
			await this.hardStop();
		}
	}
}
