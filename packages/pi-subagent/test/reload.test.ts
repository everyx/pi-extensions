/**
 * `/reload` in the same process: what happens to running agents.
 *
 * The extension module is re-imported with an empty module cache, so every
 * binding dies while the child processes keep running. These tests pin the
 * handoff end to end: the departing instance detaches instead of stopping, the
 * successor adopts, the surfaces move to the new ui, and a report that lands in
 * the gap still reaches the model.
 *
 * The fake runtime throws from `sendMessage` once `stale()` is called, which is
 * what pi does to an invalidated runner (`assertActive` → "extension ctx is
 * stale"). A seam that still holds the dead handle therefore fails here the
 * same way it fails in a real process.
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { afterEach, describe, it } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { AgentCompletion } from "../agent-process.js";
import { finishFailedWake, notifyWake, redeliverReport, type WakeAgent } from "../completion.js";
import type { AgentTreeEvent } from "../event-interpret.js";
import extension, { onChildMessage, scheduleOrphanFallback, treeWidget } from "../index.js";
import { NOTIFICATION_CUSTOM_TYPE } from "../notification.js";
import { PendingReports } from "../pending.js";
import type { RegisteredAgent } from "../registry.js";
import { clearState, ownedByConversation, readState, shared } from "../state.js";
import { createSubtreeDisplay } from "../tree-display.js";
import { AgentWidget } from "../widget.js";

type Handler = (event: unknown, ctx: unknown) => unknown;
type UiCall = { key: string; value: unknown };

/** pi hands the widget factory a theme; the real one is a singleton. Rendering
 *  is what the assertions read, so colors collapse to the text itself. */
const theme = {
	fg: (_color: string, s: string): string => s,
	bold: (s: string): string => s,
	italic: (s: string): string => s,
} as never;
const tui = { requestRender: (): void => {} };

const done: AgentCompletion = {
	status: "completed",
	output: "bg done",
	stats: { tokens: 0, toolUses: 0, durationMs: 1 },
};

function host(): {
	pi: ExtensionAPI;
	sent: unknown[];
	/** Make this instance's handle behave like an invalidated runner. */
	stale: () => void;
	fire: (event: string, payload?: unknown, ctx?: unknown) => Promise<void>;
} {
	const handlers = new Map<string, Handler[]>();
	const sent: unknown[] = [];
	let dead = false;
	const pi = {
		on: (event: string, handler: Handler): void => {
			handlers.set(event, [...(handlers.get(event) ?? []), handler]);
		},
		registerTool: (): void => {},
		registerMessageRenderer: (): void => {},
		sendMessage: (message: unknown): void => {
			if (dead) throw new Error("This extension ctx is stale after session replacement or reload.");
			sent.push(message);
		},
		getThinkingLevel: (): string => "off",
	} as unknown as ExtensionAPI;
	const fire = async (event: string, payload: unknown = {}, ctx: unknown = {}): Promise<void> => {
		for (const handler of handlers.get(event) ?? []) await handler(payload, ctx);
	};
	return {
		pi,
		sent,
		stale: () => {
			dead = true;
		},
		fire,
	};
}

/** A TUI host: keyed widget map like pi's interactive mode (a key holds one
 *  widget; undefined removes it), plus what it renders right now. */
function tuiHost(): {
	ui: Record<string, unknown>;
	calls: UiCall[];
	/** Widget keys currently registered on this host. */
	live: () => string[];
	lines: () => string[];
} {
	const calls: UiCall[] = [];
	const map = new Map<string, (t: unknown, th: unknown) => { render(width: number): string[] }>();
	const ui = {
		setWidget: (key: string, value: unknown): void => {
			calls.push({ key, value });
			if (typeof value === "function") map.set(key, value as never);
			else map.delete(key);
		},
		setStatus: (): void => {},
		requestRender: (): void => {},
	};
	const lines = (): string[] => [...map.values()].flatMap((factory) => factory(tui, theme).render(80));
	return { ui, calls, live: () => [...map.keys()], lines };
}

/** The transcript the retry reads: empty here, so every report is "unproven"
 *  and the delivery path under test is the one that matters. */
const transcript = { getEntries: (): readonly unknown[] => [] };

const ctx = (ui: unknown): unknown => ({ mode: "tui", ui, cwd: "/tmp", sessionManager: transcript });

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function trackedAgent(stop: () => void): RegisteredAgent {
	return {
		agentId: "abe",
		label: "counter",
		stoppedByControl: false,
		// Resident, so complete() notifies without removing and stopping it.
		persistent: true,
		stop: async () => stop(),
	};
}

/** An agent row without a process behind it — what the widget needs to draw. */
const agentRow = {
	agentId: "abe",
	label: "counter",
	startedAt: Date.now(),
	getLatestActivity: (): undefined => undefined,
};

describe("reload — the agents outlive the extension instance", () => {
	afterEach(() => {
		clearState();
	});

	it("hands them over instead of stopping them", async () => {
		const a = host();
		extension(a.pi);
		let stopped = 0;
		shared().registry.register(
			trackedAgent(() => stopped++),
			"running",
		);

		await a.fire("session_shutdown", { reason: "reload" });

		assert.equal(stopped, 0, "a reload must not stop the agents");
		assert.equal(readState()?.pi, null, "no owner between the two instances");
		assert.ok(readState()?.registry.lookup("abe"), "the registry kept the agent");
		// The tree is shared state too, but a reload is the one shutdown that must
		// leave it alone: those agents are still running and the successor keeps
		// draining this very tree.
		assert.deepEqual(readState()?.liveTree.liveIds(), ["abe"], "a reload keeps the tree");
	});

	it("carries a report that lands in the gap to the next instance", async () => {
		const a = host();
		extension(a.pi);
		const agent = trackedAgent(() => {});
		shared().registry.register(agent, "running");

		await a.fire("session_shutdown", { reason: "reload" });
		// A child finishes while the module is being swapped: the old handle is
		// stale, so the report has to wait rather than throw or vanish.
		await shared().registry.complete(agent, done);
		assert.equal(a.sent.length, 0, "nothing is delivered while no instance owns the state");

		const b = host();
		const { ui } = tuiHost();
		extension(b.pi);
		await b.fire("session_start", { reason: "reload" }, ctx(ui));

		assert.equal(b.sent.length, 1, "the successor delivers it");
		assert.equal(readState()?.adopted, true);
		assert.equal(readState()?.pi, b.pi, "the shared handle points at the live instance");
		assert.ok(shared().registry.lookup("abe"), "still the same registry");
	});

	it("moves both surfaces to the successor's ui, rows and queued lines intact", async () => {
		const a = host();
		extension(a.pi);
		const uiA = tuiHost();
		const widget = new AgentWidget(uiA.ui as never);
		widget.add(agentRow as never, "running");
		const pending = new PendingReports(uiA.ui as never);
		pending.add({ agentId: "abe", label: "counter" }, done, "abe:1");
		shared().widget = widget;
		shared().pending = pending;
		assert.deepEqual(uiA.live(), ["pi-ui-status", "pi-subagent-pending"], "both surfaces draw on the first instance");

		await a.fire("session_shutdown", { reason: "reload" });
		assert.deepEqual(uiA.live(), [], "the departing instance lets go of its host");

		const b = host();
		extension(b.pi);
		const uiB = tuiHost();
		await b.fire("session_start", { reason: "reload" }, ctx(uiB.ui));

		assert.deepEqual(uiB.live(), ["pi-ui-status", "pi-subagent-pending"], "both re-register on the new ui");
		const lines = uiB.lines().join("\n");
		assert.match(lines, /@abe — counter/, "the agent row survived the swap");
		assert.match(lines, /\(queued\): bg done/, "so did the queued report line");
		// Still deliverable, not silently dropped by the swap: a report queued
		// before the reload is still waiting for the card the reload interrupted.
		let handed = 0;
		assert.deepEqual(
			shared().pending?.reconcile(new Set(), Date.now() + 1, () => handed++),
			{ retired: 0, handed: 1 },
			"the unconfirmed report is still there to hand over",
		);
		assert.equal(handed, 1);
	});

	it("retries an undelivered report without touching the dead handle", async () => {
		const a = host();
		extension(a.pi);
		const ui = tuiHost();
		const pending = new PendingReports(ui.ui as never);
		pending.add({ agentId: "abe", label: "counter" }, done, "abe:1");
		shared().pending = pending;

		// A run settles and arms the retry timer; the reload lands inside the
		// delay, so the timer fires against an instance that no longer owns the
		// state. It must deliver through the successor, not the stale capture.
		await a.fire("agent_settled");
		await a.fire("session_shutdown", { reason: "reload" });
		a.stale();

		const b = host();
		extension(b.pi);
		const uiB = tuiHost();
		await b.fire("session_start", { reason: "reload" }, ctx(uiB.ui));
		await sleep(700); // REDELIVERY_DELAY_MS (500) plus slack

		assert.equal(a.sent.length, 0, "the dead handle is never used");
		assert.equal(b.sent.length, 1, "the successor delivers the report");
		assert.equal(
			uiB.lines().filter((line) => line.includes("(queued)")).length,
			1,
			"a retry must not queue a second line no card can settle",
		);
	});

	it("replays every deferred report even when one throws", async () => {
		const a = host();
		extension(a.pi);
		const s = shared();
		await a.fire("session_shutdown", { reason: "reload" });
		const replayed: string[] = [];
		s.deferred.push(() => {
			throw new Error("boom");
		});
		s.deferred.push(() => void replayed.push("second"));

		const b = host();
		extension(b.pi);
		await b.fire("session_start", { reason: "reload" }, ctx(tuiHost().ui));

		assert.deepEqual(replayed, ["second"], "one bad job must not swallow the rest");
		assert.equal(s.deferred.length, 0);
	});

	it("a grace timer from an earlier reload cannot stop a later one's agents", async () => {
		const a = host();
		extension(a.pi);
		let stopped = 0;
		shared().registry.register(
			trackedAgent(() => stopped++),
			"running",
		);
		await a.fire("session_shutdown", { reason: "reload" });
		const s = shared();
		// Reload #1's timer (generation before this detach) fires while reload #2
		// is mid-swap: `adopted` is false here too, so only the generation tells
		// the two windows apart.
		const staleGeneration = s.detachGen - 1;
		scheduleOrphanFallback(s, staleGeneration, 5);
		await sleep(40);

		assert.equal(stopped, 0, "the earlier timer must not act on a later window");
		assert.ok(s.registry.lookup("abe"), "the agents are still there for the successor");

		// The current generation's timer does its job.
		scheduleOrphanFallback(s, s.detachGen, 5);
		await sleep(40);
		assert.equal(stopped, 1, "nobody adopted: the agents stop");
	});

	it("treeWidget() reads the live widget and never builds one", () => {
		extension(host().pi);
		// No ctx anywhere in reach: after a reload any captured tool ctx throws,
		// and this seam runs on an rpc stdout callback where a throw is fatal.
		assert.equal(treeWidget(), undefined, "nothing to report to yet");
		assert.equal(readState()?.widget, null, "asking must not create a widget");

		const ui = tuiHost();
		const widget = new AgentWidget(ui.ui as never);
		shared().widget = widget;
		assert.equal(treeWidget(), widget, "the live widget is the answer");
	});

	// The reload is a *fresh module instance* in the same process, not a second
	// call into the one that is already loaded: the successor finds the parked
	// state through `Symbol.for` (state.ts), never through a shared binding.
	// Calling `extension()` twice from the static import cannot tell those two
	// worlds apart — a query suffix gives a real second instance to check.
	it("a second module instance adopts the state the first one parked", async () => {
		const stateUrl = new URL("../state.ts", import.meta.url).href;
		const indexUrl = new URL("../index.ts", import.meta.url).href;

		const a = host();
		extension(a.pi); // instance #1 — the static import
		let stopped = 0;
		shared().registry.register(
			trackedAgent(() => stopped++),
			"running",
		);

		// (1) Both module instances resolve to one parked object. The state module
		// is imported fresh too: comparing two functions of ONE instance would be
		// a tautology (and would still pass if the state lived in a module-level
		// `let`), so the identity check below is what makes this test worth having.
		const freshState = (await import(`${stateUrl}?fresh=1`)) as typeof import("../state.js");
		assert.notEqual(freshState.shared, shared, "the query-suffixed import is a second module instance");
		assert.equal(freshState.shared(), shared(), "one parked state, two module instances");

		// The swap: the old instance detaches, then a child finishes in the gap.
		// The object that exists now is what a successor must adopt — captured
		// before the swap so "it adopted" can be told from "it built a new one":
		// two reads of one globalThis slot would agree no matter what happened.
		const parkedBefore = shared();
		await a.fire("session_shutdown", { reason: "reload" });
		const agent = shared().registry.lookup("abe");
		assert.ok(agent);
		await shared().registry.complete(agent, done);
		assert.equal(a.sent.length, 0, "nothing can be delivered while no instance owns the state");

		// (2) A's agent is still addressable from the other module instance.
		const fresh = (await import(`${indexUrl}?fresh=1`)) as typeof import("../index.js");
		assert.ok(freshState.readState()?.registry.lookup("abe"), "same registry, seen from the new instance");

		// (3) The successor adopts (that object, not a new one) and speaks through
		// ITS handle only.
		const b = host();
		fresh.default(b.pi);
		assert.equal(freshState.readState(), parkedBefore, "the successor adopted the parked state");
		await b.fire("session_start", { reason: "reload" }, ctx(tuiHost().ui));

		assert.equal(b.sent.length, 1, "the successor's handle delivers the report");
		assert.equal(a.sent.length, 0, "the departed instance never speaks again");
		assert.equal(stopped, 0, "and the agents were never stopped");
	});

	// The tree is parked on the shared state (state.ts), so unlike before the
	// reload work it survives the module — and a session switch keeps the same
	// process running. Nothing will ever report the removals for the agents that
	// died with the conversation, so the tree has to be wound down by hand.
	it("ends the live tree with the conversation that owned it", async () => {
		const a = host();
		extension(a.pi);
		shared().registry.register(
			trackedAgent(() => {}),
			"running",
		);
		// abe spawned a grandchild: only telemetry knows it exists, and its process
		// dies with abe's, so no `remove` for it will ever arrive here.
		shared().liveTree.add("abe", "");
		shared().liveTree.add("kid", "abe");
		const drained = shared().liveTree.whenDrained("abe");

		await a.fire("session_shutdown", { reason: "new" });

		// Raced, not awaited: an unfixed tree would hang the case rather than fail it.
		assert.equal(
			await Promise.race([drained, sleep(50).then(() => "pending")]),
			undefined,
			"the waiter is released when the conversation ends",
		);
		assert.deepEqual(shared().liveTree.liveIds(), [], "no id outlives the conversation");
	});

	// A held agent's finish chain runs after the session is already gone: clear()
	// releases its waiter on a microtask, and that chain notifies. The runner pi
	// has invalidated by then throws, so the report has to be dropped here — and
	// dropped, not parked: `deferred` replays into a successor of the SAME
	// conversation, and this one is over.
	it("drops a completion that arrives after the conversation ended", async () => {
		const a = host();
		extension(a.pi);
		const agent = trackedAgent(() => {});
		shared().registry.register(agent, "running");
		const pending = new PendingReports(tuiHost().ui as never);
		shared().pending = pending;
		// abe's grandchild exists only as telemetry and dies with abe's process,
		// so a held abe waits on a removal that can never arrive.
		shared().liveTree.add("abe", "");
		shared().liveTree.add("kid", "abe");
		const held = shared().liveTree.whenDrained("abe");

		await a.fire("session_shutdown", { reason: "new" });
		a.stale(); // what pi does to the runner the moment this handler returns
		await held; // clear() released the waiter — its finish chain runs now
		shared().registry.complete(agent, done);
		await Promise.resolve();

		assert.equal(
			(a.sent as { customType?: string }[]).filter((m) => m.customType === NOTIFICATION_CUSTOM_TYPE).length,
			0,
			"the ended conversation's handle is not used for a report",
		);
		assert.equal(shared().deferred.length, 0, "nothing is parked for a future conversation");
		assert.deepEqual(
			pending.reconcile(new Set(), Date.now() + 1, () => {}),
			{ retired: 0, handed: 0 },
			"and no queued line is left behind",
		);
		// Without this the state keeps a handle pi has already invalidated, which
		// every future reader of `s.pi` would only survive by remembering `ended`.
		assert.equal(readState()?.pi, null, "no owner survives the conversation");
	});

	it("lets the next conversation deliver again", async () => {
		const a = host();
		extension(a.pi);
		await a.fire("session_shutdown", { reason: "new" });
		assert.equal(readState()?.ended, true, "the ended conversation is closed");

		// pi re-runs the factory for the new session (same module instance).
		const b = host();
		extension(b.pi);
		assert.equal(readState()?.ended, false, "a new conversation has an owner again");

		// The flag alone proves nothing: a report has to go out. Silent for good is
		// the failure mode here — every delivery path returns on its first line.
		const agent = trackedAgent(() => {});
		shared().registry.register(agent, "running");
		await shared().registry.complete(agent, done);
		assert.equal(
			(b.sent as { customType?: string }[]).filter((m) => m.customType === NOTIFICATION_CUSTOM_TYPE).length,
			1,
			"the new conversation receives its reports",
		);
	});

	// Both of these would otherwise park the report in `deferred`, which the next
	// /reload replays into a conversation that never heard of this agent.
	it("a retry after the conversation ended parks nothing", async () => {
		const a = host();
		extension(a.pi);
		await a.fire("session_shutdown", { reason: "new" });

		redeliverReport({ reportId: "abe:1", agent: { agentId: "abe", label: "counter" }, completion: done });

		assert.equal(shared().deferred.length, 0, "an unreadable report is dropped, not queued");
	});

	it("an inbound message after the conversation ended parks nothing", async () => {
		const a = host();
		extension(a.pi);
		await a.fire("session_shutdown", { reason: "new" });

		onChildMessage({ to: "@parent", from: "abe", message: "need a decision" });

		assert.equal(shared().deferred.length, 0, "an unroutable message is dropped, not queued");
	});

	// A spawned agent's callbacks outlive the spawn: the child's last stdout bytes
	// are still in the pipe when the conversation ends, and shutdown only asks it
	// to stop. Those bytes can be dispatched after the next session's instance has
	// adopted the state — which resets `ended` — so the only thing that can tell
	// them apart is the generation they were born in.
	it("every callback bound to a dead conversation drops itself", async () => {
		const a = host();
		extension(a.pi);
		const calls: string[] = [];
		const handlers = ownedByConversation(shared().convGen, {
			onMessage: () => void calls.push("onMessage"),
			onTreeEvent: () => void calls.push("onTreeEvent"),
			onIdle: () => void calls.push("onIdle"),
			onDelta: () => void calls.push("onDelta"),
			onActivityChange: () => void calls.push("onActivityChange"),
		});
		// Walk the object instead of a list of names: a property the wrapper failed
		// to cover would still be reachable here, and would show up as an extra call.
		const callAll = (): void => {
			for (const value of Object.values(handlers)) {
				assert.equal(typeof value, "function");
				(value as () => void)();
			}
		};

		callAll();
		assert.deepEqual(
			calls,
			["onMessage", "onTreeEvent", "onIdle", "onDelta", "onActivityChange"],
			"all of them work while the conversation lives",
		);

		calls.length = 0;
		await a.fire("session_shutdown", { reason: "new" });
		const b = host();
		extension(b.pi); // a new conversation — and `ended` is false again
		assert.equal(readState()?.ended, false, "so `ended` alone would let them through");

		callAll();
		assert.deepEqual(calls, [], "and none of them after it ended");
	});

	it("a late tree event cannot resurrect a dead conversation's rows", async () => {
		const a = host();
		extension(a.pi);
		const uiA = tuiHost();
		const widget = new AgentWidget(uiA.ui as never);
		shared().widget = widget;
		shared().liveTree.add("abe", "");
		widget.add(agentRow as never, "running");
		assert.deepEqual(uiA.live(), ["pi-ui-status"], "the agent has a row");

		// The wiring agent_spawn hands to AgentProcess: tree events land on the live
		// tree and, at the root, on the widget.
		const subtree = createSubtreeDisplay({
			hasParent: false,
			live: shared().liveTree,
			getWidget: treeWidget,
			forward: () => {},
		});
		const late = ownedByConversation(shared().convGen, {
			onTreeEvent: (event: AgentTreeEvent) => subtree.onTreeEvent(event),
		});

		await a.fire("session_shutdown", { reason: "new" });
		const b = host();
		extension(b.pi);
		assert.deepEqual(uiA.live(), [], "the dead session took its row with it");

		late.onTreeEvent({
			op: "add",
			id: "late-kid",
			label: "late",
			startedAt: Date.now(),
			depth: 1,
			status: "running",
			parent: "abe",
		});

		assert.deepEqual(shared().liveTree.liveIds(), [], "no id comes back into the new conversation");
		assert.deepEqual(uiA.live(), [], "and the disposed widget is not re-registered (the ghost row)");
	});

	// The entrance guard is not enough for these: the work they do is behind an
	// RPC round-trip to the child (`last_output`, `get_session_stats`), and a
	// switch does not wait for it to come back. So the callback is outlived by its
	// own await, and only the generation can tell it that the ship has sailed.
	const wakeAgent = (lastOutput: () => Promise<string>): WakeAgent => ({
		agentId: "abe",
		label: "counter",
		startedAt: Date.now(),
		lastOutput,
		getStats: async () => ({ tokens: 7, toolUses: 2 }),
		accountUsage: async () => {},
	});

	const notifications = (sent: unknown[]): number =>
		(sent as { customType?: string }[]).filter((m) => m.customType === NOTIFICATION_CUSTOM_TYPE).length;

	it("a wake report whose round-trip outlives the conversation is dropped", async () => {
		const a = host();
		extension(a.pi);
		const gen = shared().convGen;
		let release: (text: string) => void = () => {};
		const slow = new Promise<string>((resolve) => {
			release = resolve;
		});
		const pending = notifyWake(
			wakeAgent(() => slow),
			"completed",
			gen,
		);
		await Promise.resolve(); // let it park on the round-trip

		// The switch happens while the child is still answering.
		await a.fire("session_shutdown", { reason: "new" });
		const b = host();
		extension(b.pi); // a new conversation, `ended` false again
		assert.ok(readState()?.pi, "the successor owns the state");

		release("the answer nobody is waiting for any more");
		await pending;

		assert.equal(notifications(b.sent), 0, "the new conversation does not receive it");
		assert.equal(notifications(a.sent), 0, "and the dead one cannot either");
		assert.equal(shared().deferred.length, 0, "nor is it parked for later");
	});

	it("a wake report that starts too late never reaches the child", async () => {
		const a = host();
		extension(a.pi);
		const gen = shared().convGen;
		await a.fire("session_shutdown", { reason: "new" });
		const b = host();
		extension(b.pi);

		let asked = 0;
		await notifyWake(
			wakeAgent(async () => {
				asked++;
				return "late";
			}),
			"completed",
			gen,
		);

		assert.equal(asked, 0, "the entrance check keeps it from even asking the child");
		assert.equal(notifications(b.sent), 0);
	});

	it("still reports when the conversation survived the round-trip", async () => {
		const a = host();
		extension(a.pi);
		const agent = wakeAgent(async () => "the answer");
		shared().registry.register(
			trackedAgent(() => {}),
			"running",
		);
		await notifyWake(agent, "completed", shared().convGen);
		assert.equal(notifications(a.sent), 1, "the guard must not cost a normal report");
	});

	it("a failed wake cleans up only inside its own conversation", async () => {
		const a = host();
		extension(a.pi);
		const gen = shared().convGen;
		const seen: string[] = [];
		const seams = {
			removeRow: (id: string) => void seen.push(`remove:${id}`),
			stop: async (id: string) => void seen.push(`stop:${id}`),
		};
		// Park it on the round-trip, then end the conversation under it.
		const pending = finishFailedWake(
			wakeAgent(async () => "boom"),
			gen,
			seams,
		);
		await a.fire("session_shutdown", { reason: "new" });
		const b = host();
		extension(b.pi);
		await pending;

		assert.deepEqual(seen, [], "no row removed, no agent stopped in the new conversation");
		assert.deepEqual(shared().liveTree.liveIds(), [], "the new tree stays empty");
		assert.ok(!shared().registry.lookup("abe"), "and no agent is resurrected");
		assert.equal(notifications(b.sent), 0);

		// The same chain inside its own conversation does clean up — otherwise the
		// assertion above would hold for the wrong reason.
		const survivor: string[] = [];
		await finishFailedWake(
			wakeAgent(async () => "boom"),
			shared().convGen,
			{
				removeRow: (id) => void survivor.push(`remove:${id}`),
				stop: async (id) => void survivor.push(`stop:${id}`),
			},
		);
		assert.deepEqual(survivor, ["remove:abe", "stop:abe"]);
	});

	// Nothing above guards the *wiring*: both cases build their own wrapped object,
	// so dropping ownedByConversation() at the constructor would leave every one of
	// them green while the rule stopped applying to real agents. A behavioural test
	// cannot reach that seam without spawning a child, so this reads the source.
	it("constructs the agent through the conversation guard, not around it", async () => {
		const source = await readFile(new URL("../index.ts", import.meta.url), "utf8");
		const constructions = source.match(/new AgentProcess\(/g) ?? [];
		const guarded = source.match(/new AgentProcess\(\s*ownedByConversation\(/g) ?? [];
		assert.equal(constructions.length, guarded.length, "every AgentProcess gets a guarded callback object");
		assert.ok(guarded.length > 0, "no AgentProcess found at all — did the construction move?");
	});

	// A running agent's turn is only readable from its own process, and shutdown
	// is the last moment that process is alive for us. It must be billed through
	// the handle THIS instance still holds: by then `shared().pi` is already null
	// (billing would be dropped) and the agents are about to be stopped.
	it("bills a running agent's last turn, through the handle it captures, before stopping it", async () => {
		const a = host();
		extension(a.pi);
		const calls: Array<{ what: string; timeoutMs?: number; hasSink?: boolean; statePi?: string }> = [];
		const agent: RegisteredAgent = {
			agentId: "abe",
			label: "counter",
			stoppedByControl: false,
			accountUsage: async (sink, timeoutMs) => {
				calls.push({
					what: "account",
					timeoutMs,
					hasSink: sink !== undefined,
					statePi: readState()?.pi ? "live" : "null",
				});
			},
			stop: async () => {
				calls.push({ what: "stop" });
			},
		};
		shared().registry.register(agent, "running");

		await a.fire("session_shutdown", { reason: "new" });

		assert.deepEqual(
			calls,
			[{ what: "account", timeoutMs: 1500, hasSink: true, statePi: "null" }, { what: "stop" }],
			"billed through the captured handle, bounded, then let go",
		);
	});

	// S4 (2026-12): the bills are awaited before the agents are stopped, so an
	// implementation that never settles would hold the exit forever. Waiting for
	// them is bounded by structure — a race with a hard ceiling — not by every
	// caller remembering its own timeout.
	it("stops the agents anyway when a bill never settles", async () => {
		const a = host();
		extension(a.pi);
		let stopped = 0;
		shared().registry.register(
			{
				agentId: "slow",
				label: "slow",
				stoppedByControl: false,
				accountUsage: () => new Promise<void>(() => {}),
				stop: async () => {
					stopped++;
				},
			},
			"running",
		);

		const started = Date.now();
		await a.fire("session_shutdown", { reason: "quit" });
		const elapsed = Date.now() - started;

		assert.equal(stopped, 1, "the exit is not held by a bill that never answers");
		assert.ok(elapsed < 3000, `shutdown took ${elapsed}ms`);
		assert.ok(elapsed >= 1800, `the bills were given their window first (${elapsed}ms)`);
	});

	it("stops everything when the session itself ends", async () => {
		for (const reason of ["quit", "new", "resume", "fork"]) {
			clearState();
			const a = host();
			extension(a.pi);
			let stopped = 0;
			shared().registry.register(
				trackedAgent(() => stopped++),
				"running",
			);

			await a.fire("session_shutdown", { reason });

			assert.equal(stopped, 1, `${reason} ends the conversation these agents belong to`);
		}
	});
});
