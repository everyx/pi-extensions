/**
 * Integration: the quota queue, wired through the real extension entry.
 *
 * Three things are pinned here, and none of them is a unit in isolation:
 *
 *   1. WHO frees a slot — the registry's completion policy (finished, stopped,
 *      failed, resident-idle) is the only party that knows, so the pump hangs
 *      off its seam rather than off each caller. A missed freeing path shows up
 *      as a queue that never moves.
 *   2. agent_spawn's queued return path — the tool must hand back a place in
 *      line and MUST NOT start anything (a queued spawn has no child process;
 *      that is why its client is deferred).
 *   3. agent_stop / agent_send against a waiting agent — the two things a
 *      caller does next. Both must find the queue entry, not a dead child.
 *
 * Entries are fakes on purpose (a real AgentProcess would spawn `pi`): what the
 * queue needs from the wiring is `launch()` or a message, and the real client is
 * agent-process.test.ts's business.
 */

import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { AgentCompletion } from "../agent-process.js";
import { SUBAGENT_MODEL_ENV, SUBAGENT_THINKING_ENV } from "../model.js";
import { MAX_AGENTS_ENV, type QueueEntry } from "../quota.js";
import type { RegisteredAgent } from "../registry.js";
import { runSpawnSession, type SpawnOutcome, type SpawnSessionAgent } from "../spawn-session.js";
import { clearState, shared } from "../state.js";
import { AgentWidget } from "../widget.js";

// index.ts resolves this process's identity and depth ONCE, at import time. A
// delegated session (PI_SUBAGENT_DEPTH ≥ its max) has no agent_spawn tool at
// all, so the tool path below has to run as a root session — and the from-prefix
// assertions want no identity injected. Both are fixed before the dynamic
// import, which is why it is dynamic.
process.env.PI_SUBAGENT_DEPTH = "0";
delete process.env.PI_SUBAGENT_AGENT_ID;
// index reads these env defaults/depth at import, so a developer's valid shell
// exports must not change/disable what these tests exercise.
delete process.env.PI_SUBAGENT_MAX_DEPTH;
delete process.env[SUBAGENT_MODEL_ENV];
delete process.env[SUBAGENT_THINKING_ENV];
const { default: extension, pumpQueue, startSpawn } = (await import("../index.js")) as typeof import("../index.js");

type ToolResult = { content: Array<{ type: "text"; text: string }>; details?: unknown; isError?: boolean };
type Tool = {
	execute: (
		toolCallId: string,
		params: unknown,
		signal?: unknown,
		onUpdate?: unknown,
		ctx?: unknown,
	) => Promise<ToolResult>;
};
type Handler = (event: unknown, ctx: unknown) => Promise<void> | void;

const theme = {
	fg: (_c: string, s: string): string => s,
	bold: (s: string): string => s,
	italic: (s: string): string => s,
} as never;
const tui = { requestRender: (): void => {} };

/** A pi that records tools and handlers, plus a TUI host that renders. */
function host(): {
	pi: ExtensionAPI;
	tools: Map<string, Tool>;
	ui: Record<string, unknown>;
	lines: () => string[];
	fire: (event: string, payload?: unknown, ctx?: unknown) => Promise<void>;
} {
	const tools = new Map<string, Tool>();
	const handlers = new Map<string, Handler[]>();
	const map = new Map<string, (t: unknown, th: unknown) => { render(width: number): string[] }>();
	const ui = {
		setWidget: (key: string, value: unknown): void => {
			if (typeof value === "function") map.set(key, value as never);
			else map.delete(key);
		},
		setStatus: (): void => {},
		requestRender: (): void => {},
	};
	const pi = {
		on: (event: string, handler: Handler): void => {
			handlers.set(event, [...(handlers.get(event) ?? []), handler]);
		},
		registerTool: (tool: { name: string; execute: Tool["execute"] }): void => {
			tools.set(tool.name, tool);
		},
		registerMessageRenderer: (): void => {},
		sendMessage: (): void => {},
		getThinkingLevel: (): string => "off",
	} as unknown as ExtensionAPI;
	const lines = (): string[] => [...map.values()].flatMap((factory) => factory(tui, theme).render(80));
	const fire = async (event: string, payload: unknown = {}, ctx: unknown = {}): Promise<void> => {
		for (const handler of handlers.get(event) ?? []) await handler(payload, ctx);
	};
	return { pi, tools, ui, lines, fire };
}

const ctx = (ui: unknown): unknown => ({ mode: "tui", ui, cwd: "/tmp", modelRegistry: {} });

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const done: AgentCompletion = { status: "completed", output: "done", stats: { tokens: 0, toolUses: 0, durationMs: 1 } };

interface FakeAgent extends RegisteredAgent {
	status: "queued" | "running" | "completed" | "failed" | "stopped";
	stopCalls: number;
	delivered: string[];
	/** What AgentWidget.add reads for a running row's excerpt. */
	getLatestActivity: () => undefined;
}

/** A fake tracked agent: `status` is what the quota counts, `display` is only
 *  the widget row's state at registration. */
function fakeAgent(agentId: string, opts: { persistent?: boolean; status?: FakeAgent["status"] } = {}): FakeAgent {
	const record: FakeAgent = {
		agentId,
		label: agentId,
		persistent: opts.persistent === true,
		stoppedByControl: false,
		status: opts.status ?? "running",
		stopCalls: 0,
		delivered: [],
		getLatestActivity: (): undefined => undefined,
		async sendMessage(text: string): Promise<boolean> {
			record.delivered.push(text);
			record.status = "running";
			return true;
		},
		async stop(): Promise<void> {
			record.stopCalls++;
			record.status = "stopped";
		},
	};
	return record;
}

/** One fake queued spawn. `launch` does what the real onStarted wiring does:
 *  records the start and marks the agent running (so the next pump sees it). */
function queuedSpawn(agent: FakeAgent, launches: string[], fails?: string): QueueEntry {
	return {
		kind: "spawn",
		agent,
		launch: async (): Promise<SpawnOutcome> => {
			launches.push(agent.agentId);
			if (fails) return { kind: "spawn-failed", error: fails };
			agent.status = "running";
			return { kind: "started", agent: agent as never, startedAt: 1 };
		},
	};
}

/** A stand-in `AgentProcess` for the REAL admission wiring (`startSpawn`): the
 *  surface runSpawnSession and the registry read. `spawnAndSend` does what the
 *  real one does at admission — restarts the clock, then reports running. */
function fakeSession(
	agentId: string,
	opts: { startedAt?: number; persistent?: boolean } = {},
): SpawnSessionAgent & { getLatestActivity(): undefined } {
	const record = {
		agentId,
		label: agentId,
		persistent: opts.persistent === true,
		status: "queued" as SpawnSessionAgent["status"],
		stoppedByControl: false,
		startedAt: opts.startedAt ?? Date.now(),
		getLatestActivity: (): undefined => undefined,
		getEvents: () => [],
		async spawnAndSend(): Promise<{ ok: true }> {
			record.startedAt = Date.now();
			record.status = "running";
			return { ok: true };
		},
		// Nothing completes in these cases: this is about the admission moment.
		waitForCompletion: () => new Promise<AgentCompletion>(() => {}),
		async stop(): Promise<void> {
			record.status = "stopped";
			record.stoppedByControl = true;
		},
	};
	return record;
}

/** Environment + a fresh state per case: the cap is read when the state is built. */
function setup(cap: string | undefined): ReturnType<typeof host> {
	if (cap === undefined) delete process.env[MAX_AGENTS_ENV];
	else process.env[MAX_AGENTS_ENV] = cap;
	clearState();
	const h = host();
	extension(h.pi);
	return h;
}

afterEach(() => {
	delete process.env[MAX_AGENTS_ENV];
	clearState();
});

describe("the quota queue — agent_spawn's third return path", () => {
	it("cap=1 with the slot taken: returns queued and starts nothing", async () => {
		const h = setup("1");
		shared().registry.register(fakeAgent("busy"), "running");
		shared().widget = new AgentWidget(h.ui as never);

		const result = await (h.tools.get("agent_spawn") as Tool).execute(
			"c1",
			{ prompt: "work", label: "second" },
			undefined,
			undefined,
			ctx(h.ui),
		);

		assert.equal(result.isError, undefined, "a queued spawn is not a failure");
		assert.match(result.content[0]?.text ?? "", /Queued @.* \(0 ahead\)\. It starts when a sub-agent finishes\./);
		const agent = shared()
			.registry.tracked()
			.find((a) => a.label === "second");
		assert.ok(agent, "the queued spawn is tracked (agent_stop / agent_send must find it)");
		assert.equal(agent.status, "queued", "not admitted: it holds no slot");
		assert.equal(shared().queue.size(), 1);
		assert.equal(shared().queue.head()?.kind, "spawn");
		// Nothing was started: no child, and no live-tree entry (the tree decides
		// who keeps an ancestor upright, and a waiting agent is not alive).
		assert.deepEqual(shared().liveTree.liveIds(), ["busy"]);
		const lines = h.lines().join("\n");
		assert.match(lines, /\(off · queued\)/, "the row says it is waiting and carries resolved identity meta");
		assert.match(lines, /queued \(0 ahead\)/);
	});

	it("rewrites every position when the line moves", async () => {
		const h = setup("1");
		shared().registry.register(fakeAgent("busy"), "running");
		shared().widget = new AgentWidget(h.ui as never);
		const launches: string[] = [];
		const a = fakeAgent("a", { status: "queued" });
		const b = fakeAgent("b", { status: "queued" });
		shared().registry.register(a, "queued", 0);
		shared().registry.register(b, "queued", 1);
		shared().queue.enqueue(queuedSpawn(a, launches));
		shared().queue.enqueue(queuedSpawn(b, launches));

		assert.match(h.lines().join("\n"), /queued \(1 ahead\)/, "b starts two places back");
		await shared().registry.stopAndRemove("busy");
		assert.deepEqual(launches, ["a"], "the head started");
		await sleep(0);
		assert.match(h.lines().join("\n"), /queued \(0 ahead\)/, "b moved up to the front");
	});

	it("a spawn the registry already stopped is skipped, not launched", () => {
		// Defensive: the entry is external input (a reload adopts it from the
		// shared state), so the pump asks the agent itself instead of trusting
		// that the entry's presence still means "waiting".
		setup("1");
		const launches: string[] = [];
		const buried = fakeAgent("buried", { status: "stopped" });
		shared().registry.register(buried, "queued", 0);
		shared().queue.enqueue(queuedSpawn(buried, launches));
		const next = fakeAgent("next", { status: "queued" });
		shared().registry.register(next, "queued", 1);
		shared().queue.enqueue(queuedSpawn(next, launches));

		pumpQueue();
		assert.deepEqual(launches, ["next"], "the stopped entry is skipped and its reservation freed");
		assert.equal(shared().queue.size(), 0);
	});

	it("a queued spawn that cannot start is reported, not lost", async () => {
		const h = setup("1");
		shared().registry.register(fakeAgent("busy"), "running");
		const sent: unknown[] = [];
		(h.pi as unknown as { sendMessage: (m: unknown) => void }).sendMessage = (m: unknown): void => {
			sent.push(m);
		};
		const failing = fakeAgent("doomed", { status: "queued" });
		shared().registry.register(failing, "queued", 0);
		shared().queue.enqueue(queuedSpawn(failing, [], "no such model"));
		await shared().registry.stopAndRemove("busy");
		await sleep(0);
		assert.equal(shared().queue.size(), 0);
		assert.equal(shared().registry.lookup("doomed"), undefined, "the completion policy forgot it");
		// The model was told "queued", so the failure has to land as a report.
		assert.equal(
			sent.some((m) => JSON.stringify(m).includes("Agent did not start: no such model")),
			true,
		);
	});
});

describe("admission — a waiting row becomes a running one (the real wiring)", () => {
	it("leaves the queue: no (queued), no (N ahead), the clock starts at admission", async () => {
		const h = setup("1");
		shared().widget = new AgentWidget(h.ui as never);
		shared().registry.register(fakeAgent("busy"), "running");
		// Constructed an hour ago, the way a queued spawn is built: that wait is
		// not the agent's run time.
		const waiting = fakeSession("wait", { startedAt: Date.now() - 3_600_000 });
		shared().registry.register(waiting, "queued", 0);
		shared().queue.enqueue({
			kind: "spawn",
			agent: waiting,
			// runSpawnSession + the extension's own startSpawn: the hook the tool
			// path really uses. The other cases' `launch` flips the status itself,
			// which is exactly why a wiring bug hid behind them.
			launch: () =>
				runSpawnSession(waiting, { task: "work", hooks: { onStarted: (a) => startSpawn(a, shared().convGen) } }),
		});

		const before = h.lines().join("\n");
		assert.match(before, /\(queued\)/, "waiting: the row says so with no clock");
		assert.match(before, /queued \(0 ahead\)/);

		await shared().registry.stopAndRemove("busy");
		await sleep(0);
		const after = h.lines().join("\n");
		assert.equal(after.includes("(queued)"), false, "admitted: the queue word and its clock are gone");
		assert.equal(after.includes("ahead"), false, "and the position line with it");
		assert.match(after, /\(0\.\ds\)/, "elapsed counts from admission");
		assert.equal(after.includes("60m"), false, "the hour of waiting is not the agent's run time");
	});

	it("a launch that lands after the conversation switched is stopped, never registered", async () => {
		// The session ends while the child's prompt is still in flight. Registering
		// it now would put a row in the NEXT conversation that no completion chain
		// ever removes (the chain drops itself on the generation check), and
		// nothing would stop the child: shutdown() already walked the agents it
		// knew about.
		const h = setup("1");
		shared().widget = new AgentWidget(h.ui as never);
		const gen = shared().convGen;
		const late = fakeSession("late", { persistent: true });
		await h.fire("session_shutdown", { reason: "new" }, { mode: "tui", ui: h.ui });

		startSpawn(late, gen);
		assert.equal(shared().registry.lookup("late"), undefined, "not registered into the next conversation");
		assert.equal(late.status, "stopped", "the abandoned child was stopped");
		assert.equal(h.lines().join("\n").includes("late"), false, "and left no ghost row");
	});
});

describe("the slots a run frees — every ending pumps the queue", () => {
	/** Cap 1, one occupied slot, one waiting fake spawn. */
	function occupied(): { launches: string[]; agent: FakeAgent } {
		setup("1");
		const agent = fakeAgent("busy");
		shared().registry.register(agent, "running");
		const launches: string[] = [];
		const waiting = fakeAgent("next", { status: "queued" });
		shared().registry.register(waiting, "queued", 0);
		shared().queue.enqueue(queuedSpawn(waiting, launches));
		return { launches, agent };
	}

	it("completion (completed)", async () => {
		const { launches, agent } = occupied();
		await shared().registry.complete(agent, done);
		assert.deepEqual(launches, ["next"]);
	});

	it("completion (failed)", async () => {
		const { launches, agent } = occupied();
		await shared().registry.complete(agent, { ...done, status: "failed" });
		assert.deepEqual(launches, ["next"]);
	});

	it("agent_stop (stopped)", async () => {
		const { launches, agent } = occupied();
		await shared().registry.stopAndRemove(agent.agentId);
		assert.deepEqual(launches, ["next"]);
	});

	it("a resident finishing its turn (the slot went idle)", async () => {
		setup("1");
		const resident = fakeAgent("res", { persistent: true });
		shared().registry.register(resident, "running");
		const launches: string[] = [];
		const waiting = fakeAgent("next", { status: "queued" });
		shared().registry.register(waiting, "queued", 0);
		shared().queue.enqueue(queuedSpawn(waiting, launches));
		// A turn ends before the finish chain runs (agent-process.ts sets the
		// status, then the wiring reports) — that is what frees the slot.
		resident.status = "completed";
		await shared().registry.complete(resident, done);
		assert.deepEqual(launches, ["next"]);
		assert.ok(shared().registry.lookup("res"), "the resident stays addressable");
	});

	it("a finished wake (markIdle)", () => {
		setup("1");
		const resident = fakeAgent("res", { persistent: true });
		shared().registry.register(resident, "running");
		const launches: string[] = [];
		const waiting = fakeAgent("next", { status: "queued" });
		shared().registry.register(waiting, "queued", 0);
		shared().queue.enqueue(queuedSpawn(waiting, launches));
		// A finished wake: the turn ended (status completed), then the row goes idle.
		resident.status = "completed";
		shared().registry.markIdle("res");
		assert.deepEqual(launches, ["next"]);
	});

	it("starts one at a time, in FIFO order", async () => {
		setup("1");
		const launches: string[] = [];
		const first = fakeAgent("first", { status: "queued" });
		const second = fakeAgent("second", { status: "queued" });
		shared().registry.register(first, "queued", 0);
		shared().registry.register(second, "queued", 1);
		shared().queue.enqueue(queuedSpawn(first, launches));
		shared().queue.enqueue(queuedSpawn(second, launches));
		shared().registry.register(fakeAgent("busy"), "running");
		pumpQueue();
		assert.deepEqual(launches, [], "the running agent holds the only slot");
		await shared().registry.stopAndRemove("busy");
		assert.deepEqual(launches, ["first"], "one start per freed slot, head first");
		// first now holds the slot (the fake launch marks it running, like the
		// real wiring does); its end frees the next one.
		await shared().registry.stopAndRemove("first");
		await sleep(0);
		assert.deepEqual(launches, ["first", "second"], "the one behind it starts next");
	});

	it("a spawn whose launch throws synchronously still frees its reservation", async () => {
		// The entry is already out of the queue when launch() runs, so this is the
		// only place that could settle it — without the guard the slot is lost for
		// the life of the session.
		setup("1");
		shared().registry.register(fakeAgent("busy"), "running");
		const broken = fakeAgent("broken", { status: "queued" });
		shared().registry.register(broken, "queued", 0);
		shared().queue.enqueue({
			kind: "spawn",
			agent: broken,
			launch: (): never => {
				throw new Error("boom");
			},
		});
		const launches: string[] = [];
		const next = fakeAgent("next", { status: "queued" });
		shared().registry.register(next, "queued", 1);
		shared().queue.enqueue(queuedSpawn(next, launches));

		await shared().registry.stopAndRemove("busy");
		await sleep(0);
		assert.deepEqual(launches, ["next"], "the reservation the throw left behind is gone");
		assert.equal(shared().queue.size(), 0);
	});

	it("a cap of two admits two in order", async () => {
		setup("2");
		const launches: string[] = [];
		const first = fakeAgent("first", { status: "queued" });
		const second = fakeAgent("second", { status: "queued" });
		shared().registry.register(first, "queued", 0);
		shared().registry.register(second, "queued", 1);
		shared().queue.enqueue(queuedSpawn(first, launches));
		shared().queue.enqueue(queuedSpawn(second, launches));
		pumpQueue();
		await sleep(0); // each start settles in a microtask before the next is claimed
		assert.deepEqual(launches, ["first", "second"], "free slots are filled head-first");
	});
});

describe("a waiting agent can be interrupted", () => {
	it("agent_stop of a queued spawn cancels it (nothing starts)", async () => {
		const h = setup("1");
		shared().widget = new AgentWidget(h.ui as never);
		shared().registry.register(fakeAgent("busy"), "running");
		const launches: string[] = [];
		const waiting = fakeAgent("wait", { status: "queued" });
		shared().registry.register(waiting, "queued", 0);
		shared().queue.enqueue(queuedSpawn(waiting, launches));

		const result = await (h.tools.get("agent_stop") as Tool).execute("c2", { agent_id: "@wait" });
		assert.equal(result.isError, undefined);
		assert.match(result.content[0]?.text ?? "", /Stopped agent @wait\./);
		assert.deepEqual(launches, [], "a canceled spawn never starts");
		assert.equal(waiting.stopCalls, 1, "stop() takes the never-spawned branch, not a child");
		assert.equal(shared().queue.size(), 0);
		assert.equal(shared().registry.lookup("wait"), undefined, "the row and the id are gone");
		assert.equal(h.lines().join("\n").includes("wait"), false);
	});

	it("agent_send to a queued spawn is an explicit error, not a silent drop", async () => {
		const h = setup("1");
		shared().widget = new AgentWidget(h.ui as never);
		shared().registry.register(fakeAgent("busy"), "running");
		const launches: string[] = [];
		const waiting = fakeAgent("wait", { status: "queued" });
		shared().registry.register(waiting, "queued", 0);
		shared().queue.enqueue(queuedSpawn(waiting, launches));

		const result = await (h.tools.get("agent_send") as Tool).execute(
			"c3",
			{ to: "@wait", message: "hello" },
			undefined,
			undefined,
			ctx(h.ui),
		);
		assert.equal(result.isError, true);
		assert.match(result.content[0]?.text ?? "", /@wait is queued and has not started yet\./);
		assert.deepEqual(launches, [], "nothing was started");
		assert.deepEqual(waiting.delivered, [], "and nothing was delivered");
	});
});

describe("a cancelled tool call never becomes a child", () => {
	/** AgentProcess's client is private — no client is the observable "no child
	 *  process": the process is spawned by the client's constructor. */
	const clientOf = (agent: object): unknown => (agent as unknown as { client: unknown }).client;

	it("aborting the call while the spawn waits dequeues it and starts nothing", async () => {
		const h = setup("1");
		shared().widget = new AgentWidget(h.ui as never);
		shared().registry.register(fakeAgent("busy"), "running");

		// Esc on the tool call: pi hands the execute an AbortSignal and aborts it
		// when the user cancels. The queued spawn must not survive that.
		const controller = new AbortController();
		const result = await (h.tools.get("agent_spawn") as Tool).execute(
			"c8",
			{ prompt: "work", label: "second" },
			controller.signal,
			undefined,
			ctx(h.ui),
		);
		assert.match(result.content[0]?.text ?? "", /Queued @/);
		const agentId = (result.details as { agentId: string }).agentId;
		assert.equal(shared().queue.size(), 1);
		const waiting = shared().registry.lookup(agentId);
		assert.ok(waiting, "queued: addressable while it waits");
		assert.equal(clientOf(waiting), null, "a waiting spawn has no child yet");

		controller.abort();
		await sleep(0);

		assert.equal(shared().queue.size(), 0, "out of the line the moment the call is cancelled");
		assert.equal(shared().registry.lookup(agentId), undefined, "and out of the registry");
		assert.equal(waiting.status, "stopped", "stopped, not merely forgotten");
		assert.equal(waiting.stoppedByControl, true, "a cancellation is a deliberate stop");
		assert.equal(clientOf(waiting), null, "nothing was ever created to stop");
		assert.equal(h.lines().join("\n").includes("second"), false, "the row went with it");

		// The slot frees later — the cancelled spawn is not there to take it, and
		// nothing wakes up to start it.
		await shared().registry.stopAndRemove("busy");
		await sleep(0);
		assert.equal(shared().queue.size(), 0);
		assert.equal(clientOf(waiting), null, "no child process was created by the pump");
		assert.equal(waiting.status, "stopped");
		assert.deepEqual(shared().liveTree.liveIds(), [], "no ghost in the tree");
	});

	it("a call that is already cancelled never enters the queue", async () => {
		const h = setup("1");
		shared().widget = new AgentWidget(h.ui as never);
		shared().registry.register(fakeAgent("busy"), "running");

		const controller = new AbortController();
		controller.abort();
		const result = await (h.tools.get("agent_spawn") as Tool).execute(
			"c9",
			{ prompt: "work", label: "second" },
			controller.signal,
			undefined,
			ctx(h.ui),
		);
		assert.equal(result.isError, true);
		assert.equal(result.content[0]?.text, "cancelled before start");
		assert.equal(shared().queue.size(), 0, "nothing waits: a freed slot could start it");
		assert.deepEqual(
			shared()
				.registry.tracked()
				.map((a) => a.agentId),
			["busy"],
			"not registered, so agent_stop/agent_send cannot find a spawn that will never run",
		);
		assert.equal(h.lines().join("\n").includes("second"), false, "no row");

		await shared().registry.stopAndRemove("busy");
		await sleep(0);
		assert.deepEqual(shared().liveTree.liveIds(), [], "and no child started when the slot freed");
	});
});

describe("waking a resident is an admission too", () => {
	it("cap full: agent_send queues the message and the agent stays idle", async () => {
		const h = setup("1");
		// The widget exists before the agents (agent_spawn builds it with a fresh
		// ctx; the rows come from registering), so the queued note has a row to land on.
		shared().widget = new AgentWidget(h.ui as never);
		shared().registry.register(fakeAgent("busy"), "running");
		// `status` (not the row's) is what the quota counts: a completed turn is
		// an idle resident that holds no slot.
		const resident = fakeAgent("res", { persistent: true, status: "completed" });
		shared().registry.register(resident, "running");

		const result = await (h.tools.get("agent_send") as Tool).execute(
			"c4",
			{ to: "@res", message: "follow up" },
			undefined,
			undefined,
			ctx(h.ui),
		);
		assert.equal(result.isError, undefined);
		assert.match(result.content[0]?.text ?? "", /Queued the message to @res \(0 ahead\)\./);
		assert.deepEqual(resident.delivered, [], "nothing is delivered while it waits");
		assert.equal(shared().queue.size(), 1);
		assert.equal(shared().queue.head()?.kind, "wake");
		assert.match(h.lines().join("\n"), /queued \(0 ahead\)/);

		// The occupier finishes: the waiting message is delivered, and the agent
		// runs again — it now holds the slot.
		await shared().registry.stopAndRemove("busy");
		await sleep(0);
		assert.deepEqual(resident.delivered, ["follow up"]);
		assert.equal(resident.status, "running");
		assert.equal(shared().queue.size(), 0);
	});

	it("cap room: a wake is delivered immediately (the old behaviour)", async () => {
		const h = setup("1");
		const resident = fakeAgent("res", { persistent: true, status: "completed" });
		shared().registry.register(resident, "running");
		const result = await (h.tools.get("agent_send") as Tool).execute(
			"c5",
			{ to: "@res", message: "hi" },
			undefined,
			undefined,
			ctx(h.ui),
		);
		assert.equal(result.isError, undefined);
		assert.match(result.content[0]?.text ?? "", /delivered to @res\./);
		assert.deepEqual(resident.delivered, ["hi"]);
		assert.equal(shared().queue.size(), 0);
	});

	it("agent_stop cancels a waiting delivery but keeps the agent idle", async () => {
		const h = setup("1");
		shared().widget = new AgentWidget(h.ui as never);
		shared().registry.register(fakeAgent("busy"), "running");
		const resident = fakeAgent("res", { persistent: true, status: "completed" });
		shared().registry.register(resident, "running");
		await (h.tools.get("agent_send") as Tool).execute(
			"c6",
			{ to: "@res", message: "later" },
			undefined,
			undefined,
			ctx(h.ui),
		);

		const result = await (h.tools.get("agent_stop") as Tool).execute("c7", { agent_id: "@res" });
		assert.equal(result.isError, undefined);
		assert.match(result.content[0]?.text ?? "", /Cancelled the queued message to @res; the agent stays idle\./);
		assert.equal(resident.stopCalls, 0, "the agent itself is not stopped");
		assert.deepEqual(resident.delivered, []);
		assert.equal(shared().queue.size(), 0);
		assert.ok(shared().registry.lookup("res"), "still addressable");
		assert.equal(h.lines().join("\n").includes("queued ("), false, "the row is back to idle");
	});
});

describe("no cap — nothing is queued, nothing is built", () => {
	it("leaves the queue empty and admits any number", () => {
		setup(undefined);
		assert.equal(shared().queue.max, undefined);
		shared().registry.register(fakeAgent("a"), "running");
		shared().registry.register(fakeAgent("b"), "running");
		const claim = shared().queue.claim(2);
		assert.ok(claim, "unlimited: never waits");
		shared().queue.settle(claim);
		assert.equal(shared().queue.size(), 0);
	});

	it("a bad value is unlimited too", () => {
		setup("nope");
		assert.equal(shared().queue.max, undefined);
	});
});

describe("reload — the queue belongs to the state, not to the module instance", () => {
	it("is handed to the successor, which starts it when a slot frees", async () => {
		const a = setup("1");
		shared().registry.register(fakeAgent("busy"), "running");
		const launches: string[] = [];
		const waiting = fakeAgent("wait", { status: "queued" });
		shared().registry.register(waiting, "queued", 0);
		shared().queue.enqueue(queuedSpawn(waiting, launches));

		// No child behind a queued entry, so a reload has nothing to detach: the
		// queue waits on the shared state for the successor.
		await a.fire("session_shutdown", { reason: "reload" }, { mode: "tui", ui: a.ui });
		assert.equal(shared().queue.size(), 1, "the queue survived the detach");

		const b = host();
		extension(b.pi);
		await b.fire("session_start", { reason: "reload" }, ctx(b.ui));
		assert.deepEqual(launches, [], "still occupied — the successor does not invent a slot");
		await shared().registry.stopAndRemove("busy");
		assert.deepEqual(launches, ["wait"], "and the queue is live under the new instance");
	});

	it("is cleared by a session switch (those agents end with the conversation)", async () => {
		const h = setup("1");
		const waiting = fakeAgent("wait", { status: "queued" });
		shared().registry.register(waiting, "queued", 0);
		shared().queue.enqueue(queuedSpawn(waiting, []));
		shared().registry.register(fakeAgent("busy"), "running");
		await h.fire("session_shutdown", { reason: "new" }, { mode: "tui", ui: h.ui });
		assert.equal(shared().queue.size(), 0);
		assert.equal(shared().registry.lookup("busy"), undefined);
		assert.equal(shared().registry.lookup("wait"), undefined);
	});
});
