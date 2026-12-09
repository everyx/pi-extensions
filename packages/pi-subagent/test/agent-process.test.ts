/**
 * Tests for AgentProcess semantics (agent-process.ts).
 *
 * The stateful transport (rpc-client.ts) is NOT tested — a fake client is
 * injected via the `createClient` seam so we can drive the state machine
 * deterministically: spawnAndSend → settle → completion,
 * hard abort, external stop, and failure paths.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { AgentProcess, type AgentProcessOptions } from "../agent-process.js";
import type { AgentActivity } from "../event-interpret.js";
import type { RpcClientOptions } from "../rpc-client.js";
import { clearState, readState, writeState } from "../state.js";
import { resetUsageSwitch } from "../usage-accounting.js";

/** Programmable fake standing in for RpcClient. */
class FakeClient {
	commands: Array<{ type: string; message?: string }> = [];
	endInputCalls = 0;
	killCalls = 0;
	exitCode: number | null = null;
	isClosed = false;
	/** argv captured at construction (--model/--tools/--session-dir). */
	args: string[] = [];
	/** env captured at construction (identity injection). */
	env: NodeJS.ProcessEnv | undefined;

	private onEvent?: (event: { type: string }) => void;
	private onExit?: () => void;
	private exitResolve!: (v: { code: number | null; signal: string | null }) => void;
	private exitPromise = new Promise<{ code: number | null; signal: string | null }>((r) => {
		this.exitResolve = r;
	});

	/** Simulated session stats returned by get_session_stats. */
	stats: { tokens: number; toolCalls: number } = { tokens: 100, toolCalls: 2 };
	/** Simulated session entries returned by get_entries. */
	entries: unknown[] = [];
	/** When true, get_entries fails (a timeout, a dead child, or an id the child
	 *  does not know — the three failures a billing read has to survive). */
	entriesFail = false;
	/** Held get_entries responses: the test decides when the read comes back. */
	entriesGate: Promise<void> | null = null;
	/** Held get_state responses: the spawn's second round-trip, after the prompt
	 *  was accepted — the window a stop() can land in. */
	stateGate: Promise<void> | null = null;
	/** Per command, the timeout the caller asked for (undefined = client default). */
	timeouts: Array<{ type: string; timeoutMs: number | undefined }> = [];
	/** Everything the agent did to the child, in order — commands and the
	 *  stdin EOF alike, so a "before the child dies" rule is observable. */
	log: string[] = [];
	/** Simulated preflight result. */
	promptOk = true;
	/** Simulated last assistant text. */
	lastText = "final answer";
	/** Simulated captured stderr (crash root cause). */
	stderrText = "";
	/** sessionFile/sessionId returned by get_state. */
	sessionFile = "/tmp/fake.jsonl";
	sessionId = "sess-1";

	/** The options the AgentProcess built this client with — the wiring itself. */
	options: RpcClientOptions | undefined;

	constructor(options: RpcClientOptions) {
		this.options = options;
		this.onEvent = options.onEvent;
		this.onExit = options.onExit;
		this.args = options.args;
		this.env = options.env;
	}

	async sendCommand(command: { type: string; message?: string; since?: string }, timeoutMs?: number) {
		this.commands.push(command);
		this.timeouts.push({ type: command.type, timeoutMs });
		this.log.push(command.type);
		switch (command.type) {
			case "prompt":
				return this.promptOk
					? { type: "response", command: "prompt", success: true }
					: { type: "response", command: "prompt", success: false, error: "preflight failed" };
			case "get_state":
				if (this.stateGate) await this.stateGate;
				return {
					type: "response",
					command: "get_state",
					success: true,
					data: { sessionFile: this.sessionFile, sessionId: this.sessionId },
				};
			case "get_session_stats":
				return {
					type: "response",
					command: "get_session_stats",
					success: true,
					data: { tokens: { total: this.stats.tokens }, toolCalls: this.stats.toolCalls },
				};
			case "get_last_assistant_text":
				return {
					type: "response",
					command: "get_last_assistant_text",
					success: true,
					data: { text: this.lastText },
				};
			case "get_entries": {
				if (this.entriesGate) await this.entriesGate;
				if (this.entriesFail) {
					return { type: "response", command: "get_entries", success: false, error: "Entry not found: gone" };
				}
				// `since` as pi implements it (rpc-mode.js): the entries AFTER that
				// id, and an error when the id is unknown. Omitted = the whole
				// session.
				const since = (command as { since?: string }).since;
				if (since === undefined) {
					return {
						type: "response",
						command: "get_entries",
						success: true,
						data: { entries: this.entries, leafId: null },
					};
				}
				const at = this.entries.findIndex((e) => (e as { id?: string }).id === since);
				if (at === -1) {
					return { type: "response", command: "get_entries", success: false, error: `Entry not found: ${since}` };
				}
				return {
					type: "response",
					command: "get_entries",
					success: true,
					data: { entries: this.entries.slice(at + 1), leafId: null },
				};
			}
			case "abort":
				return { type: "response", command: command.type, success: true };
			default:
				return { type: "response", command: command.type, success: true };
		}
	}

	emitSettled(): void {
		this.onEvent?.({ type: "agent_settled" });
	}

	emitEvent(event: {
		type: string;
		/** auto_retry_start payload (pi emits it before the backoff sleep). */
		attempt?: number;
		maxAttempts?: number;
		delayMs?: number;
		errorMessage?: unknown;
		assistantMessageEvent?: {
			type: string;
			delta?: unknown;
			toolCall?: { id?: unknown; name?: unknown; arguments?: unknown };
		};
		messages?: Array<{ role?: string; stopReason?: string; errorMessage?: unknown; content?: unknown[] }>;
		/** extension_ui_request setStatus payload (in-tree telemetry keys). */
		method?: string;
		statusKey?: string;
		statusText?: string;
		message?: {
			content?: Array<{
				type?: string;
				text?: unknown;
				thinking?: unknown;
				name?: unknown;
				arguments?: unknown;
				id?: unknown;
			}>;
		};
	}): void {
		this.onEvent?.(event as never);
	}

	emitExit(code: number): void {
		this.exitCode = code;
		this.isClosed = true;
		this.onExit?.();
		this.exitResolve({ code, signal: null });
	}

	endInput(): void {
		this.endInputCalls++;
		this.log.push("endInput");
		this.emitExit(0);
	}

	kill(): void {
		this.killCalls++;
	}

	waitForExit(): Promise<{ code: number | null; signal: string | null }> {
		return this.exitPromise;
	}
}

function makeAgent(
	options: Partial<AgentProcessOptions> & { cwd: string },
	deps: { now?: () => number } = {},
): { agent: AgentProcess; fake: FakeClient; clientBuilds: () => number } {
	let fake!: FakeClient;
	let builds = 0;
	const agent = new AgentProcess(
		{ ...options, agentId: options.agentId ?? "a1", label: options.label ?? "test agent" },
		{
			createClient: (opts: RpcClientOptions) => {
				builds++;
				fake = new FakeClient(opts);
				return fake as never;
			},
			now: deps.now,
		},
	);
	return { agent, fake, clientBuilds: () => builds };
}

describe("AgentProcess — spawnAndSend", () => {
	it("moves to running and captures session info on prompt ack", async () => {
		const { agent, fake } = makeAgent({ cwd: "/tmp", label: "my task" });
		const started = await agent.spawnAndSend("do it");
		assert.deepEqual(started, { ok: true });
		assert.equal(agent.status, "running");
		assert.equal(agent.sessionPath, "/tmp/fake.jsonl");
		assert.equal(agent.sessionId, "sess-1");
		assert.ok(agent.agentId.length > 0);
		// prompt + get_state commands were sent
		assert.deepEqual(
			fake.commands.map((c) => c.type),
			["prompt", "get_state"],
		);
	});

	it("fails with the preflight error and stays failed", async () => {
		const { agent, fake } = makeAgent({ cwd: "/tmp" });
		fake.promptOk = false;
		const started = await agent.spawnAndSend("do it");
		assert.deepEqual(started, { ok: false, error: "preflight failed" });
		assert.equal(agent.status, "failed");
	});

	it("passes model/tools/sessionDir through and sets --name when label is given", () => {
		const { fake } = makeAgent({
			cwd: "/tmp",
			model: "google/gemini-x",
			tools: ["read", "grep"],
			label: "explore",
			sessionDir: "/home/u/.pi/agent/subagent-sessions",
		});
		assert.deepEqual(fake.args, [
			"--model",
			"google/gemini-x",
			"--tools",
			"read,grep,agent_send,agent_stop,agent_spawn",
			"--name",
			"explore",
			"--session-dir",
			"/home/u/.pi/agent/subagent-sessions",
		]);
	});

	it("passes thinking level through as --thinking", () => {
		const { fake } = makeAgent({ cwd: "/tmp", model: "google/gemini-x", label: "explore", thinking: "high" });
		assert.deepEqual(fake.args, ["--model", "google/gemini-x", "--thinking", "high", "--name", "explore"]);
	});

	it("omits --thinking when no level is given (inherit main session)", () => {
		const { fake } = makeAgent({ cwd: "/tmp", model: "google/gemini-x", label: "explore" });
		assert.deepEqual(fake.args, ["--model", "google/gemini-x", "--name", "explore"]);
	});

	it("a stopped agent refuses to spawn: no child, no half-started state", async () => {
		// The queued-spawn cancel path: stop() takes the never-admitted branch
		// (status stopped, done), and a later admission must not create the child
		// anyway — a running process behind a terminal status is a process
		// nothing would ever stop.
		const { agent, clientBuilds } = makeAgent({ cwd: "/tmp", deferClient: true });
		await agent.stop();
		assert.equal(agent.status, "stopped");

		assert.deepEqual(await agent.spawnAndSend("do it"), {
			ok: false,
			error: "agent was stopped before it started",
		});
		assert.equal(clientBuilds(), 0, "no child process was created");
		assert.equal(agent.status, "stopped", "and nothing resurrected it");
		// Not started also means not billable: there is no session behind it.
		await agent.accountUsage();
		assert.equal(clientBuilds(), 0);
	});

	it("a stop landing mid round trip wins over the late 'running'", async () => {
		// The prompt was accepted, get_state is still in flight — and the user
		// stops the agent now. The tail of spawnAndSend must not resurrect it:
		// the turn it would report never ran, and a persistent agent would go
		// idle (and keep a row) instead of ending.
		let release!: () => void;
		const gate = new Promise<void>((r) => {
			release = r;
		});
		const idle: string[] = [];
		const { agent, fake } = makeAgent({ cwd: "/tmp", persistent: true, onIdle: (outcome) => idle.push(outcome) });
		fake.stateGate = gate;
		const spawning = agent.spawnAndSend("do it");
		await new Promise((r) => setTimeout(r, 0)); // the prompt ack is through, get_state waits
		await agent.stop();
		release();

		assert.deepEqual(await spawning, { ok: true }, "the prompt did reach the child");
		assert.equal(agent.status, "stopped");
		assert.equal(agent.stoppedByControl, true);
		fake.emitSettled();
		assert.deepEqual(idle, [], "a stopped agent is not an idle resident");
		assert.equal(agent.status, "stopped", "the late settle does not turn it into a completed turn");
		assert.equal((await agent.waitForCompletion()).status, "stopped");
	});
});

describe("AgentProcess — waitForCompletion", () => {
	it("completes after the first settle", async () => {
		const { agent, fake } = makeAgent({ cwd: "/tmp" });
		await agent.spawnAndSend("do it");

		const completionPromise = agent.waitForCompletion();
		fake.emitSettled();

		const completion = await completionPromise;
		assert.equal(completion.status, "completed");
		assert.equal(completion.output, "final answer");
		assert.equal(completion.stats.tokens, 100);
		assert.equal(completion.stats.toolUses, 2);
		assert.ok(completion.stats.durationMs >= 0);
		assert.equal(completion.sessionPath, "/tmp/fake.jsonl");
	});

	it("hard-stops a child that never settles after timeout", async () => {
		const { agent, fake } = makeAgent({
			cwd: "/tmp",
			timeoutMs: 30,
			abortSettleGraceMs: 20,
		});
		await agent.spawnAndSend("do it");

		const completionPromise = agent.waitForCompletion(); // no settle ever arrives

		const completion = await completionPromise;
		assert.equal(completion.status, "stopped");
		assert.ok(
			fake.commands.some((c) => c.type === "abort"),
			"abort was sent",
		);
		assert.equal(fake.endInputCalls, 1, "child was hard-stopped via stdin EOF");
		assert.equal(agent.stoppedByControl, false, "timeout escalation is not a user-controlled stop");
		// Issue #51: a bare "stopped" left the parent guessing why, and it
		// re-spawned the task from scratch instead of resuming this session.
		assert.match(completion.output, /^final answer\n\nStopped: the 30ms timeout expired\./);
		assert.match(completion.output, /`resume`/);
	});

	it("does not hard-stop when the child settles within the abort grace window", async () => {
		const { agent, fake } = makeAgent({ cwd: "/tmp", timeoutMs: 30, abortSettleGraceMs: 500 });
		await agent.spawnAndSend("do it");

		const completionPromise = agent.waitForCompletion();
		await new Promise((r) => setTimeout(r, 40)); // deadline passes → abort
		fake.emitSettled(); // settles inside the grace window

		const completion = await completionPromise;
		assert.equal(completion.status, "stopped");
		assert.equal(fake.endInputCalls, 0, "grace settle avoids the hard stop");
		// Partial work survives the note — it is appended, never replaced.
		assert.match(completion.output, /^final answer\n\nStopped: the 30ms timeout expired\./);
	});

	it("waits forever when no timeoutMs is given (no hidden deadline)", async () => {
		const { agent, fake } = makeAgent({ cwd: "/tmp" });
		await agent.spawnAndSend("do it");

		// No settle, no explicit timeout — the wait must stay pending rather
		// than escalating to an abort/stop. Probe for a spell, then release.
		let resolved = false;
		const completionPromise = agent.waitForCompletion().then((c) => {
			resolved = true;
			return c;
		});
		await new Promise((r) => setTimeout(r, 120));
		assert.equal(resolved, false, "no deadline → no automatic stop");
		assert.ok(!fake.commands.some((c) => c.type === "abort"), "no abort was sent");

		fake.emitSettled();
		const completion = await completionPromise;
		assert.equal(completion.status, "completed");
	});

	it("marks failed when the child exits non-zero without settling", async () => {
		const { agent, fake } = makeAgent({ cwd: "/tmp" });
		await agent.spawnAndSend("do it");

		const completionPromise = agent.waitForCompletion();
		fake.emitExit(1); // crash — no settle, onExit releases waiters

		const completion = await completionPromise;
		assert.equal(completion.status, "failed");
	});

	it("surfaces captured stderr as the output when a failed child left no text", async () => {
		const { agent, fake } = makeAgent({ cwd: "/tmp" });
		await agent.spawnAndSend("do it");
		fake.lastText = ""; // no assistant output before the crash
		fake.stderrText = "FATAL: bad API key";

		const completionPromise = agent.waitForCompletion();
		fake.emitExit(1);

		const completion = await completionPromise;
		assert.equal(completion.status, "failed");
		assert.match(completion.output, /^Failed: FATAL: bad API key\./);
		assert.match(completion.output, /`resume`/);
	});
});

describe("AgentProcess — onDelta", () => {
	it("streams text_delta events from message_update", async () => {
		const deltas: string[] = [];
		const { fake } = makeAgent({ cwd: "/tmp", onDelta: (d) => deltas.push(d) });

		fake.emitEvent({
			type: "message_update",
			assistantMessageEvent: { type: "text_delta", delta: "Hello " },
		});
		fake.emitEvent({
			type: "message_update",
			assistantMessageEvent: { type: "text_delta", delta: "World" },
		});
		fake.emitEvent({ type: "agent_settled" });

		assert.deepEqual(deltas, ["Hello ", "World"]);
	});

	it("ignores non-delta message updates", async () => {
		const deltas: string[] = [];
		const { fake } = makeAgent({ cwd: "/tmp", onDelta: (d) => deltas.push(d) });
		fake.emitEvent({ type: "message_update", assistantMessageEvent: { type: "text_end" } });
		assert.deepEqual(deltas, []);
	});
});

describe("AgentProcess — agent API errors", () => {
	it("marks failed with the API error when agent_end reports stopReason error", async () => {
		const { agent, fake } = makeAgent({ cwd: "/tmp" });
		await agent.spawnAndSend("do it");
		fake.lastText = ""; // error turn produces no assistant text

		const completionPromise = agent.waitForCompletion();
		fake.emitEvent({
			type: "agent_end",
			messages: [
				{ role: "user", content: [{ type: "text", text: "hi" }] },
				{ role: "assistant", content: [], stopReason: "error", errorMessage: "429 Rate limited" },
			],
		});
		fake.emitSettled();

		const completion = await completionPromise;
		assert.equal(completion.status, "failed");
		assert.match(completion.output, /^Failed: 429 Rate limited\./);
		assert.match(completion.output, /`resume`/);
	});

	it("stays completed when agent_end has no error stop reason", async () => {
		const { agent, fake } = makeAgent({ cwd: "/tmp" });
		await agent.spawnAndSend("do it");

		const completionPromise = agent.waitForCompletion();
		fake.emitEvent({
			type: "agent_end",
			messages: [{ role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "end_turn" }],
		});
		fake.emitSettled();

		const completion = await completionPromise;
		assert.equal(completion.status, "completed");
	});
});

describe("AgentProcess — latest activity", () => {
	it("tracks streamed text as the latest activity", async () => {
		const { agent, fake } = makeAgent({ cwd: "/tmp" });
		fake.emitEvent({
			type: "message_update",
			assistantMessageEvent: { type: "text_delta", delta: "Found 5 files" },
		});
		assert.deepEqual(agent.getLatestActivity(), { kind: "text", text: "Found 5 files" });
	});

	it("tracks thinking while the agent is reasoning", async () => {
		const { agent, fake } = makeAgent({ cwd: "/tmp" });
		fake.emitEvent({
			type: "message_update",
			assistantMessageEvent: { type: "thinking_delta", delta: "Let me analyze the structure" },
		});
		assert.deepEqual(agent.getLatestActivity(), { kind: "thinking", text: "" });
	});

	it("summarizes tool calls with the friendly argument key", async () => {
		const { agent, fake } = makeAgent({ cwd: "/tmp" });
		fake.emitEvent({
			type: "message_update",
			assistantMessageEvent: {
				type: "toolcall_end",
				toolCall: { name: "bash", arguments: { command: "sleep 20" } },
			},
		});
		assert.deepEqual(agent.getLatestActivity(), { kind: "tool", name: "bash", args: "sleep 20" });
	});

	it("summarizes tool calls with JSON when no friendly key exists", async () => {
		const { agent, fake } = makeAgent({ cwd: "/tmp" });
		fake.emitEvent({
			type: "message_update",
			assistantMessageEvent: {
				type: "toolcall_end",
				toolCall: { name: "custom_tool", arguments: { foo: 1 } },
			},
		});
		assert.deepEqual(agent.getLatestActivity(), { kind: "tool", name: "custom_tool", args: '{"foo":1}' });
	});

	it("returns undefined before any message_update", async () => {
		const { agent } = makeAgent({ cwd: "/tmp" });
		assert.equal(agent.getLatestActivity(), undefined);
	});

	it("shows a retry wait while pi is backing off, and drops it on the next real activity", () => {
		// pi emits auto_retry_start BEFORE the sleep, so this is the only signal
		// that says "waiting" rather than "stuck".
		const events: Array<AgentActivity | undefined> = [];
		const { agent, fake } = makeAgent({ cwd: "/tmp", onActivityChange: (a) => events.push(a) });

		fake.emitEvent({
			type: "auto_retry_start",
			attempt: 2,
			maxAttempts: 3,
			delayMs: 4000,
			errorMessage: "429 Rate limited",
		});

		const throttled = { kind: "throttled", attempt: 2, maxAttempts: 3, delayMs: 4000, reason: "429 Rate limited" };
		assert.deepEqual(events, [throttled], "the widget row is told what it is waiting for");
		assert.deepEqual(agent.getLatestActivity(), throttled);
		// NOT a card event: the persistent activity stream is the session replay,
		// and a backoff wait has no replay meaning.
		assert.deepEqual(agent.getEvents(), []);

		// A successful retry resumes with real activity (thinking/text/tool), which
		// overwrites the row — that is the whole cleanup rule, no explicit reset.
		fake.emitEvent({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "back" } });
		assert.deepEqual(agent.getLatestActivity(), { kind: "text", text: "back" });
	});

	it("fires onActivityChange for thinking and tool transitions", async () => {
		const events: Array<AgentActivity | undefined> = [];
		const { fake } = makeAgent({ cwd: "/tmp", onActivityChange: (a) => events.push(a) });

		fake.emitEvent({
			type: "message_update",
			assistantMessageEvent: { type: "thinking_delta", delta: "analyzing…" },
		});
		fake.emitEvent({
			type: "message_update",
			assistantMessageEvent: { type: "toolcall_end", toolCall: { name: "bash", arguments: { command: "ls" } } },
		});
		fake.emitEvent({
			type: "message_update",
			assistantMessageEvent: { type: "text_delta", delta: "done" },
		});

		assert.deepEqual(events, [
			{ kind: "thinking", text: "" },
			{ kind: "tool", name: "bash", args: "ls" },
		]);
	});

	it("records every tool call and collapses consecutive thinking", async () => {
		const events: Array<AgentActivity | undefined> = [];
		const { agent, fake } = makeAgent({ cwd: "/tmp", onActivityChange: (a) => events.push(a) });

		// Two thinking_delta deltas → one thinking marker (dedup).
		fake.emitEvent({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "one" } });
		fake.emitEvent({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "two" } });
		// Two bash calls → two tool rows, both recorded.
		fake.emitEvent({
			type: "message_update",
			assistantMessageEvent: { type: "toolcall_end", toolCall: { name: "read", arguments: { path: "a.ts" } } },
		});
		fake.emitEvent({
			type: "message_update",
			assistantMessageEvent: { type: "toolcall_end", toolCall: { name: "read", arguments: { path: "b.ts" } } },
		});

		assert.deepEqual(events, [
			{ kind: "thinking", text: "" },
			{ kind: "tool", name: "read", args: "a.ts" },
			{ kind: "tool", name: "read", args: "b.ts" },
		]);
		assert.deepEqual(
			agent.getEvents().map((e) => e.kind),
			["thinking", "tool", "tool"],
		);
	});

	it("accumulates thinking, tool, and text events in order", async () => {
		const { agent, fake } = makeAgent({ cwd: "/tmp" });
		const starter = agent.spawnAndSend("prompt");
		fake.emitEvent({ type: "agent_settled" }); // acks spawn
		await starter;

		fake.emitEvent({
			type: "message_update",
			assistantMessageEvent: { type: "thinking_delta", delta: "reasoning..." },
		});
		fake.emitEvent({
			type: "message_update",
			assistantMessageEvent: { type: "toolcall_end", toolCall: { name: "bash", arguments: { command: "ls" } } },
		});
		fake.emitEvent({
			type: "message_update",
			assistantMessageEvent: { type: "text_delta", delta: "hello" },
		});
		fake.emitEvent({
			type: "message_update",
			assistantMessageEvent: { type: "text_delta", delta: " world" },
		});

		assert.deepEqual(agent.getEvents(), [
			{ kind: "thinking" },
			{ kind: "tool", name: "bash", args: "ls" },
			{ kind: "text", text: "hello world" },
		]);
	});

	it("records each toolcall_end as its own tool event", async () => {
		const { agent, fake } = makeAgent({ cwd: "/tmp" });
		const starter = agent.spawnAndSend("prompt");
		fake.emitEvent({ type: "agent_settled" }); // acks spawn
		await starter;

		// Each tool call arrives as one authoritative toolcall_end (v0.84 — no
		// incremental snapshots to merge anymore); text deltas interleave.
		fake.emitEvent({
			type: "message_update",
			assistantMessageEvent: {
				type: "toolcall_end",
				toolCall: { id: "call_1", name: "bash", arguments: { command: "echo hi" } },
			},
		});
		fake.emitEvent({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "x" } });
		fake.emitEvent({
			type: "message_update",
			assistantMessageEvent: {
				type: "toolcall_end",
				toolCall: { id: "call_2", name: "read", arguments: { path: "a.ts" } },
			},
		});
		fake.emitEvent({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "y" } });

		assert.deepEqual(agent.getEvents(), [
			{ kind: "tool", name: "bash", args: "echo hi", id: "call_1" },
			{ kind: "text", text: "x" },
			{ kind: "tool", name: "read", args: "a.ts", id: "call_2" },
			{ kind: "text", text: "y" },
		]);
	});
});

describe("AgentProcess — persistent / in-tree messages", () => {
	it("persistent flags through to the process", () => {
		const { agent } = makeAgent({ cwd: "/tmp", persistent: true });
		assert.equal(agent.persistent, true);
		const { agent: plain } = makeAgent({ cwd: "/tmp" });
		assert.equal(plain.persistent, false);
	});

	it("sendMessage delivers a prompt with streamingBehavior steer (unified delivery)", async () => {
		const { agent, fake } = makeAgent({ cwd: "/tmp" });
		const ok = await agent.sendMessage("[from ] focus on errors");
		assert.equal(ok, true);
		const last = fake.commands[fake.commands.length - 1];
		assert.equal(last?.type, "prompt");
		assert.equal((last as { streamingBehavior?: string })?.streamingBehavior, "steer");
		assert.equal((last as { message?: string })?.message, "[from ] focus on errors");
	});

	it("sendMessage returns false on a failed preflight", async () => {
		const { agent, fake } = makeAgent({ cwd: "/tmp" });
		fake.promptOk = false;
		assert.equal(await agent.sendMessage("hi"), false);
	});

	it("sendMessage wakes an idle persistent agent back to running", async () => {
		const { agent, fake } = makeAgent({ cwd: "/tmp", persistent: true });
		await agent.spawnAndSend("do it");
		const done = agent.waitForCompletion();
		fake.emitSettled();
		await done; // → completed, process kept (persistent)
		assert.equal(agent.status, "completed");
		assert.equal(await agent.sendMessage("continue"), true);
		assert.equal(agent.status, "running");
	});

	it("a woken agent streams its follow-up output (issue #30: the widget excerpt must move)", async () => {
		const deltas: string[] = [];
		const { agent, fake } = makeAgent({ cwd: "/tmp", persistent: true, onDelta: (d) => deltas.push(d) });
		await agent.spawnAndSend("count to 3");
		const done = agent.waitForCompletion();
		fake.emitSettled();
		await done;

		// No deltas for the first turn: everything asserted below came from the wake.
		await agent.sendMessage("count to 5");
		fake.emitEvent({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "1 2 3" } });
		fake.emitEvent({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: " 4 5" } });

		assert.deepEqual(deltas, ["1 2 3", " 4 5"], "唤醒轮的增量必须送出来");
		assert.deepEqual(agent.getLatestActivity(), { kind: "text", text: "1 2 3 4 5" }, "摘要要跟上，widget 才有内容");
	});

	it("a settle after wake returns the persistent agent to completed (idle)", async () => {
		const { agent, fake } = makeAgent({ cwd: "/tmp", persistent: true });
		await agent.spawnAndSend("do it");
		const done = agent.waitForCompletion();
		fake.emitSettled();
		await done;
		await agent.sendMessage("continue");
		fake.emitSettled();
		assert.equal(agent.status, "completed");
	});

	it("onIdle fires with completed when a woken persistent agent settles", async () => {
		const outcomes: string[] = [];
		const { agent, fake } = makeAgent({ cwd: "/tmp", persistent: true, onIdle: (o) => outcomes.push(o) });
		await agent.spawnAndSend("do it");
		const done = agent.waitForCompletion();
		fake.emitSettled();
		await done;
		assert.deepEqual(outcomes, [], "no onIdle before a wake");
		await agent.sendMessage("continue");
		fake.emitSettled();
		assert.deepEqual(outcomes, ["completed"], "completed on a clean follow-up settle");
	});

	it("a failed follow-up reports failed — never disguised as idle", async () => {
		const outcomes: string[] = [];
		const { agent, fake } = makeAgent({ cwd: "/tmp", persistent: true, onIdle: (o) => outcomes.push(o) });
		await agent.spawnAndSend("do it");
		const done = agent.waitForCompletion();
		fake.emitSettled();
		await done;
		await agent.sendMessage("continue");
		// agent_end with a model error → agentError set → the follow-up failed.
		fake.emitEvent({
			type: "agent_end",
			messages: [{ role: "assistant", stopReason: "error", errorMessage: "API boom" }],
		} as never);
		fake.emitSettled();
		assert.deepEqual(outcomes, ["failed"]);
		assert.equal(agent.status, "failed");
	});

	it("in-tree messages from the child fire onMessage", () => {
		const received: Array<{ to: string; from: string; message: string }> = [];
		const { fake } = makeAgent({ cwd: "/tmp", onMessage: (m) => received.push(m) });
		fake.emitEvent({
			type: "extension_ui_request",
			method: "setStatus",
			statusKey: "pi-subagent-msg",
			statusText: JSON.stringify({ to: "@parent", from: "a1", message: "need help" }),
		} as never);
		assert.deepEqual(received, [{ to: "@parent", from: "a1", message: "need help" }]);
	});

	it("identity env is passed to the child", () => {
		const { fake } = makeAgent({ cwd: "/tmp", env: { PI_SUBAGENT_AGENT_ID: "a1", PI_SUBAGENT_PARENT: "" } });
		assert.ok(fake.env);
		assert.equal(fake.env.PI_SUBAGENT_AGENT_ID, "a1");
	});
});

describe("AgentProcess — stop", () => {
	it("graceful stop flags stoppedByControl and ends stdin", async () => {
		const { agent, fake } = makeAgent({ cwd: "/tmp" });
		await agent.spawnAndSend("do it");

		await agent.stop();
		assert.equal(agent.status, "stopped");
		assert.equal(agent.stoppedByControl, true);
		assert.equal(fake.endInputCalls, 1);
	});

	it("interrupts a pending waitForCompletion with status stopped", async () => {
		const { agent } = makeAgent({ cwd: "/tmp" });
		await agent.spawnAndSend("do it");

		const completionPromise = agent.waitForCompletion();
		await agent.stop(); // endInput → fake exits → onExit releases settle

		const completion = await completionPromise;
		assert.equal(completion.status, "stopped");
	});
});

// Issue #80: a child's own spend is only readable from its own session, and
// only while it is alive — so WHAT gets asked and WHEN is the whole wiring.
describe("AgentProcess — usage accounting", () => {
	// Session entries carry an id in pi; it is the billing cursor (`since`), so
	// a fixture without one would read as "cannot be positioned" and bill nothing.
	let seq = 0;
	const settledTurn = () => ({
		id: `t${++seq}`,
		type: "message",
		message: { role: "assistant", provider: "p", model: "m" },
	});

	/** One record as pi receives it (the appendUsage argument). */
	type Appended = { kind: string; provider: string; model: string; usage: unknown; note?: string };

	/** A turn that actually spent something — a zero-usage turn writes no bucket. */
	const spentTurn = () => ({
		id: `t${++seq}`,
		type: "message",
		message: {
			role: "assistant",
			provider: "p",
			model: "m",
			usage: {
				input: 10,
				output: 2,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 12,
				cost: { input: 0.01, output: 0.01, cacheRead: 0, cacheWrite: 0, total: 0.02 },
			},
		},
	});

	/** A turn whose input tokens are exactly `input` — what the cursor tests
	 *  count, so the assertions read as token numbers rather than as ids. */
	const spend = (input: number) => ({
		id: `s${++seq}`,
		type: "message",
		message: {
			role: "assistant",
			provider: "p",
			model: "m",
			usage: {
				input,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: input,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		},
	});

	/** A handle that only records — the billing write is what these tests read. */
	const sinkFor = (records: Appended[]) =>
		({
			appendUsage: (record: Appended): void => {
				records.push(record);
			},
		}) as never;

	it("gives the client a line cap big enough for a whole session", async () => {
		const { agent, fake } = makeAgent({ cwd: "/tmp" });
		await agent.spawnAndSend("do it");

		// `get_entries` answers with the entire session in ONE line; the 1 MiB
		// default dropped it and the read timed out (measured at 1.17 MB). This
		// is the wiring, not the option — deleting the line breaks billing only
		// on sessions big enough that no small test would notice.
		assert.equal(fake.options?.maxLineChars, 64 * 1024 * 1024);
	});

	it("drops a bill whose read outlived the conversation", async () => {
		const first = { appendUsage: (): void => void written.push("old") };
		const second = { appendUsage: (): void => void written.push("new") };
		const written: string[] = [];
		writeState({ ended: false, pi: first, convGen: 7 } as unknown as never);
		try {
			const { agent, fake } = makeAgent({ cwd: "/tmp" });
			await agent.spawnAndSend("do it");
			fake.entries = [spend(10)];

			// Hold the read open across a session switch: the conversation is over,
			// the successor has adopted (which RESETS `ended`), and the state now has
			// the next conversation's handle. A bill that only checked before the
			// await would write this conversation's spend into the next one's file.
			let release!: () => void;
			fake.entriesGate = new Promise<void>((resolve) => {
				release = resolve;
			});
			const bill = agent.accountUsage();
			await new Promise((r) => setTimeout(r, 5));

			const state = readState();
			assert.ok(state);
			state.convGen = 8;
			state.pi = second as never;
			release();
			await bill;

			assert.deepEqual(written, [], "neither conversation gets the money");
		} finally {
			clearState();
		}
	});

	it("does not bill into a later conversation", async () => {
		writeState({ ended: false, pi: {} } as unknown as never);
		try {
			const { agent, fake } = makeAgent({ cwd: "/tmp" });
			await agent.spawnAndSend("do it");
			fake.entries = [spend(10)];

			// A read that was already in flight when the session was replaced comes
			// back to a state whose `ended` was reset by the successor. `ended` cannot
			// tell those apart; the generation can — and without it this bill lands in
			// the NEXT conversation's file.
			const state = readState();
			assert.ok(state, "the fixture wrote a state for the spawn");
			state.convGen++;
			fake.log.length = 0;
			// No sink: a sink means "this handle is valid for this session", which
			// is exactly what a stale conversation cannot claim.
			await agent.accountUsage();

			assert.deepEqual(fake.log, [], "no read for a conversation that is gone");
		} finally {
			clearState();
		}
	});

	it("reads the child's session when a turn ends", async () => {
		const { agent, fake } = makeAgent({ cwd: "/tmp" });
		await agent.spawnAndSend("do it");
		fake.entries = [settledTurn()];
		fake.log.length = 0;

		const completionPromise = agent.waitForCompletion();
		fake.emitSettled();
		await completionPromise;

		assert.ok(fake.log.includes("get_entries"), "the completion path bills what the turn spent");
	});

	it("reads the child before its stdin is closed (agent_stop)", async () => {
		const { agent, fake } = makeAgent({ cwd: "/tmp" });
		await agent.spawnAndSend("do it");
		fake.entries = [settledTurn()];
		fake.log.length = 0;

		await agent.stop();

		// Order is the point: after endInput the child has no session to read.
		assert.deepEqual(fake.log, ["get_entries", "endInput"]);
	});

	it("still reads a terminal agent's session at stop (drain-held leftovers)", async () => {
		const { agent, fake } = makeAgent({ cwd: "/tmp" });
		await agent.spawnAndSend("do it");
		const completionPromise = agent.waitForCompletion();
		fake.emitSettled();
		await completionPromise; // done, but grandchildren may still have spent

		fake.entries = [settledTurn(), settledTurn()];
		fake.log.length = 0;
		await agent.stop();

		// The terminal branch used to be a bare `endInput()`: what the subtree
		// billed into this child after its turn would be lost for good.
		assert.deepEqual(fake.log, ["get_entries", "endInput"]);
	});

	it("reads the session's history when resuming (so it is not billed twice)", async () => {
		const { agent, fake } = makeAgent({ cwd: "/tmp", resumeSessionPath: "/tmp/fake.jsonl" });
		fake.entries = [settledTurn(), settledTurn()];

		await agent.spawnAndSend("do it");

		assert.deepEqual(fake.log, ["prompt", "get_state", "get_entries"]);
	});

	it("does not read the session at spawn when the agent is fresh", async () => {
		const { agent, fake } = makeAgent({ cwd: "/tmp" });
		await agent.spawnAndSend("do it");
		assert.deepEqual(fake.log, ["prompt", "get_state"]);
	});

	// ── PI_SUBAGENT_USAGE=off ──────────────────────────
	// Two paths must both die, and they are asserted separately because a switch
	// wired into only one of them is a switch that lies: the sweep could stop
	// while the terminal bills kept appending.
	describe("PI_SUBAGENT_USAGE", () => {
		const withSwitch = async (value: string, body: () => Promise<void>): Promise<void> => {
			const before = process.env.PI_SUBAGENT_USAGE;
			process.env.PI_SUBAGENT_USAGE = value;
			// The switch resolves once per process; a test that changes the
			// environment is the one thing that has to ask for a re-read.
			resetUsageSwitch();
			try {
				await body();
			} finally {
				if (before === undefined) delete process.env.PI_SUBAGENT_USAGE;
				else process.env.PI_SUBAGENT_USAGE = before;
				resetUsageSwitch();
			}
		};

		it("=off: the terminal bill reads nothing and writes nothing", async () => {
			await withSwitch("off", async () => {
				const { agent, fake } = makeAgent({ cwd: "/tmp" });
				await agent.spawnAndSend("do it");
				fake.entries = [spentTurn()];
				fake.log.length = 0;
				const records: Appended[] = [];

				await agent.accountUsage(sinkFor(records));
				assert.deepEqual(fake.log, [], "not even the RPC goes out");
				assert.deepEqual(records, [], "and nothing is appended to the parent");

				// The completion path too, not just an explicit call: this is the one
				// that writes a record on every ordinary spawn.
				const done = agent.waitForCompletion();
				fake.emitSettled();
				await done;
				assert.deepEqual(
					fake.log.filter((c) => c === "get_entries"),
					[],
					"a finished turn is not read either",
				);
				assert.deepEqual(records, []);
			});
		});

		it("=off: a resumed spawn does not even read the baseline", async () => {
			await withSwitch(" off ", async () => {
				const { agent, fake } = makeAgent({ cwd: "/tmp", resumeSessionPath: "/tmp/fake.jsonl" });
				fake.entries = [settledTurn(), settledTurn()];

				await agent.spawnAndSend("do it");

				// The baseline read exists to place a cursor the bill would use; with
				// the chain off it is a whole-session round-trip for nothing.
				assert.deepEqual(fake.log, ["prompt", "get_state"]);
			});
		});

		it("an unreadable value is not `off` — billing stays on", async () => {
			// A typo must be visible, not silent: read as "off" it would subtract the
			// whole subtree from the totals with no trace anywhere.
			await withSwitch("false", async () => {
				const { agent, fake } = makeAgent({ cwd: "/tmp" });
				await agent.spawnAndSend("do it");
				fake.entries = [spentTurn()];
				const records: Appended[] = [];

				await agent.accountUsage(sinkFor(records));

				assert.equal(records.length, 1, "only the documented spelling turns it off");
			});
		});
	});

	// session_shutdown bills one last turn with a handle it captured itself, on
	// a bound of its own choosing — both are the caller's, not the state's.
	it("writes through an explicit sink (the handle shutdown still holds)", async () => {
		const { agent, fake } = makeAgent({ cwd: "/tmp" });
		await agent.spawnAndSend("do it");
		fake.entries = [spentTurn()];

		const records: Appended[] = [];
		await agent.accountUsage({
			appendUsage: (record: Appended): void => {
				records.push(record);
			},
		} as never);

		assert.equal(records.length, 1);
		assert.equal(records[0].provider, "p");
		assert.equal(records[0].model, "m");
	});

	it("passes its timeout to the RPC (a wedged child cannot hold the exit)", async () => {
		const { agent, fake } = makeAgent({ cwd: "/tmp" });
		await agent.spawnAndSend("do it");
		fake.entries = [spentTurn()];
		fake.timeouts.length = 0;

		await agent.accountUsage(undefined, 1500);

		assert.deepEqual(fake.timeouts, [{ type: "get_entries", timeoutMs: 1500 }]);
	});

	it("sends `since` for the second read and bills only what came after it", async () => {
		const { agent, fake } = makeAgent({ cwd: "/tmp" });
		await agent.spawnAndSend("do it");
		const first = spend(10);
		fake.entries = [first];

		const records: Appended[] = [];
		await agent.accountUsage(sinkFor(records));
		assert.equal(records.length, 1);
		assert.equal((records[0].usage as { input: number }).input, 10);

		// The turn spent more; the child hands back only the tail (as pi does).
		fake.entries = [first, spend(7)];
		await agent.accountUsage(sinkFor(records));

		const reads = fake.commands.filter((c) => c.type === "get_entries") as Array<{ since?: string }>;
		assert.deepEqual(
			reads.map((c) => c.since),
			[undefined, (first as { id: string }).id],
			"the first read is whole, every later one starts at the cursor",
		);
		assert.equal(records.length, 2);
		assert.equal((records[1].usage as { input: number }).input, 7, "the history is not read again");
	});

	it("bounds an incremental read at 1.5s and leaves the first (whole) read at the default", async () => {
		const { agent, fake } = makeAgent({ cwd: "/tmp" });
		await agent.spawnAndSend("do it");
		const first = spend(10);
		fake.entries = [first];

		fake.timeouts.length = 0;
		await agent.accountUsage();
		fake.entries = [first, spend(7)];
		await agent.accountUsage();

		assert.deepEqual(fake.timeouts, [
			{ type: "get_entries", timeoutMs: undefined },
			{ type: "get_entries", timeoutMs: 1500 },
		]);
	});

	it("bills nothing when the same tail comes back twice", async () => {
		const { agent, fake } = makeAgent({ cwd: "/tmp" });
		await agent.spawnAndSend("do it");
		const [a, b] = [spend(10), spend(5)];
		fake.entries = [a, b];

		const records: Appended[] = [];
		await agent.accountUsage(sinkFor(records));
		assert.equal((records[0].usage as { input: number }).input, 15);

		// Cursor sits at the END of the answer: the child ignored `since`, or the
		// same tail was handed to us twice. Nothing after it, nothing to bill.
		await agent.accountUsage(sinkFor(records));
		assert.equal(records.length, 1, "the tail is not billed twice");
	});

	it("bills only what follows a cursor that sits mid-list", async () => {
		const { agent, fake } = makeAgent({ cwd: "/tmp" });
		await agent.spawnAndSend("do it");

		// First read: two turns, so the cursor ends up on the SECOND one — never
		// at index 0, which is the only position a "does the first entry equal the
		// cursor" implementation can recognise.
		const [older, cursor] = [spend(1), spend(2)];
		fake.entries = [older, cursor];

		const records: Appended[] = [];
		await agent.accountUsage(sinkFor(records));
		assert.equal((records[0].usage as { input: number }).input, 3);

		// A full answer whose cursor sits in the middle (the child ignored
		// `since`): everything up to and including it is history; only the tail
		// is new.
		fake.entries = [older, cursor, spend(7)];
		await agent.accountUsage(sinkFor(records));
		assert.equal(records.length, 2);
		assert.equal((records[1].usage as { input: number }).input, 7);
	});
	it("bills once when two terminal paths call it at the same time", async () => {
		const { agent, fake } = makeAgent({ cwd: "/tmp" });
		await agent.spawnAndSend("do it");
		const [a, b] = [spend(10), spend(5)];
		fake.entries = [a, b];

		const records: Appended[] = [];
		// A completion is still fetching stats when a stop begins; both end up
		// here while the cursor is still undefined. Serialized, the second read is
		// issued after the first bill advanced it, so it asks from `b` and gets a
		// tail — not the same pair again.
		await Promise.all([agent.accountUsage(sinkFor(records)), agent.accountUsage(sinkFor(records))]);

		assert.equal(records.length, 1, "one tail, one bill");
		assert.equal((records[0].usage as { input: number }).input, 15);
		const reads = fake.commands.filter((c) => c.type === "get_entries") as Array<{ since?: string }>;
		assert.equal(reads.length, 2);
		assert.equal(reads[1].since, (b as { id: string }).id, "the second read starts where the first stopped");
	});

	it("bills nothing and keeps the cursor when an incremental read fails", async () => {
		const { agent, fake } = makeAgent({ cwd: "/tmp" });
		await agent.spawnAndSend("do it");
		const first = spend(10);
		fake.entries = [first];

		const records: Appended[] = [];
		await agent.accountUsage(sinkFor(records));
		assert.equal(records.length, 1);

		fake.entries = [first, spend(7)];
		fake.entriesFail = true;
		await agent.accountUsage(sinkFor(records));
		assert.equal(records.length, 1, "a failed read bills nothing");

		// The next read asks from the SAME cursor and bills only 7 — not 10 + 7.
		fake.entriesFail = false;
		await agent.accountUsage(sinkFor(records));
		assert.equal(records.length, 2);
		assert.equal((records[1].usage as { input: number }).input, 7);
	});

	// F2, measured: a resumed session's baseline read that fails left the cursor
	// at zero, so the first bill wrote the whole history out again (history 300
	// input + this turn 7 → 307). Fail closed instead.
	it("bills nothing for the whole run when the resume baseline cannot be read", async () => {
		const { agent, fake } = makeAgent({ cwd: "/tmp", resumeSessionPath: "/tmp/fake.jsonl" });
		fake.entriesFail = true;
		fake.entries = [spend(300)];

		const started = await agent.spawnAndSend("do it");
		assert.deepEqual(started, { ok: true }, "a baseline failure is not a spawn failure");

		// This run's own turn lands; the read still fails (or works, it must not
		// matter: the baseline is gone for good).
		fake.entriesFail = false;
		fake.entries = [spend(300), spend(7)];
		const records: Appended[] = [];
		await agent.accountUsage(sinkFor(records));
		await agent.accountUsage(sinkFor(records));

		assert.equal(records.length, 0, "no baseline, no bill — the history would be counted twice");
	});

	// F2's sibling: the baseline read times out instead of erroring.
	it("gives the run up when the resume baseline times out", async () => {
		const { agent, fake } = makeAgent({ cwd: "/tmp", resumeSessionPath: "/tmp/fake.jsonl" });
		fake.entries = [spend(300)];
		const original = fake.sendCommand.bind(fake);
		fake.sendCommand = async (command: { type: string; message?: string; since?: string }) => {
			if (command.type === "get_entries") throw new Error('RPC timeout waiting for "get_entries" response');
			return original(command);
		};

		await agent.spawnAndSend("do it");
		const records: Appended[] = [];
		await agent.accountUsage(sinkFor(records));
		assert.equal(records.length, 0);
	});

	// S3: the exit path bills every tracked agent through the handle it captured,
	// then stops them (hardStop → accountUsage). That second read is pointless —
	// without a handle the write is dropped anyway — so it must not happen.
	it("does not read a dead conversation's child when it has no handle to write through", async () => {
		writeState({ ended: true, pi: null } as unknown as never);
		try {
			const { agent, fake } = makeAgent({ cwd: "/tmp" });
			await agent.spawnAndSend("do it");
			fake.entries = [spend(10)];
			fake.log.length = 0;

			await agent.accountUsage();

			assert.deepEqual(fake.log, [], "the exit path already billed this agent");
		} finally {
			clearState();
		}
	});

	// …but the reload window looks like "no handle" too, and there the write is
	// parked in `deferred` for the successor: the read must happen.
	it("still reads during a reload's detached window (no handle, not ended)", async () => {
		writeState({ ended: false, pi: null } as unknown as never);
		try {
			const { agent, fake } = makeAgent({ cwd: "/tmp" });
			await agent.spawnAndSend("do it");
			fake.entries = [spend(10)];
			fake.log.length = 0;

			await agent.accountUsage();

			assert.deepEqual(fake.log, ["get_entries"]);
		} finally {
			clearState();
		}
	});

	it("still reads with a caller-held sink, even when the conversation is over", async () => {
		writeState({ ended: true, pi: null } as unknown as never);
		try {
			const { agent, fake } = makeAgent({ cwd: "/tmp" });
			await agent.spawnAndSend("do it");
			fake.entries = [spend(10)];
			fake.log.length = 0;

			const records: Appended[] = [];
			await agent.accountUsage(sinkFor(records));

			assert.deepEqual(fake.log, ["get_entries"]);
			assert.equal(records.length, 1);
		} finally {
			clearState();
		}
	});
});

describe("AgentProcess — a queued agent has no child yet", () => {
	it("builds no client at construction, and nothing touches one before admission", async () => {
		const { agent, clientBuilds } = makeAgent({ cwd: "/tmp", deferClient: true });
		assert.equal(clientBuilds(), 0, "a waiting spawn must not cost a pi process");

		// agent_stop on a queued spawn: terminal, and not a client call in sight.
		await agent.stop();
		assert.equal(agent.status, "stopped");
		assert.equal(agent.stoppedByControl, true);
		assert.equal(clientBuilds(), 0, "stop() does not conjure a client to signal");

		const other = makeAgent({ cwd: "/tmp", deferClient: true });
		assert.equal(await other.agent.sendMessage("hi"), false, "there is no child to steer yet");
		assert.equal(other.clientBuilds(), 0);
		await other.agent.accountUsage(); // nothing ran, nothing to bill
		assert.equal(other.clientBuilds(), 0);
	});

	it("builds the client on admission", async () => {
		const { agent, clientBuilds } = makeAgent({ cwd: "/tmp", deferClient: true });
		await agent.spawnAndSend("do it");
		assert.equal(clientBuilds(), 1, "admission is the moment the child exists");
	});

	it("starts its clock at admission, not at construction", async () => {
		const clock = { t: 1_000 };
		const { agent } = makeAgent({ cwd: "/tmp", deferClient: true }, { now: () => clock.t });
		// It sits in the queue for a while...
		clock.t = 61_000;
		await agent.spawnAndSend("do it");
		// ...and the budget starts when it runs, not when it was built.
		assert.equal(agent.startedAt, 61_000);
	});

	it("measures the timeoutMs deadline from admission, so queue time does not eat it", async () => {
		const { agent, fake } = makeAgent({ cwd: "/tmp", timeoutMs: 200, abortSettleGraceMs: 50 });
		await agent.spawnAndSend("do it");
		// Admission happened a while back (the queue): the budget is spent, even
		// though waitForCompletion is called now.
		agent.startedAt = Date.now() - 1_000;

		const completionPromise = agent.waitForCompletion();
		// A settle that would arrive well inside a 200ms window measured from the
		// CALL. Measuring from admission, the deadline is already gone, so the wait
		// escalates to abort and stops the run.
		await new Promise((r) => setTimeout(r, 30));
		fake.emitSettled();

		const completion = await completionPromise;
		assert.equal(completion.status, "stopped", "the deadline ran from admission");
		assert.ok(fake.commands.some((c) => c.type === "abort"));
	});
});
