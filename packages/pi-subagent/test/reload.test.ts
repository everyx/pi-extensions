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
import { afterEach, describe, it } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { AgentCompletion } from "../agent-process.js";
import extension, { scheduleOrphanFallback, treeWidget } from "../index.js";
import { PendingReports } from "../pending.js";
import type { RegisteredAgent } from "../registry.js";
import { clearState, readState, shared } from "../state.js";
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

const ctx = (ui: unknown): unknown => ({ mode: "tui", ui, cwd: "/tmp" });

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
		pending.add({ agentId: "abe", label: "counter" }, done);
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
		assert.equal(
			shared().pending?.undelivered(Date.now() + 1, () => handed++),
			1,
			"the queued report is still there to hand over",
		);
		assert.equal(handed, 1);
	});

	it("retries an undelivered report without touching the dead handle", async () => {
		const a = host();
		extension(a.pi);
		const ui = tuiHost();
		const pending = new PendingReports(ui.ui as never);
		pending.add({ agentId: "abe", label: "counter" }, done);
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
