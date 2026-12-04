/**
 * Tests for live usage accounting — the periodic sweep in index.ts.
 *
 * The sweep is what makes a running child's spend show up in the parent's
 * footer before it finishes; it does that by calling the `accountUsage()` that
 * already exists, so what is left to pin down is the policy around the call:
 * who is asked, what one failure may cost the others, when the timer runs at
 * all, and that exactly one of it exists per conversation (a reload's two
 * instances must not double the reads).
 *
 * Time is never waited out: the sweep's body and the arming are separate
 * functions, so a "cycle" here is a call, not five seconds.
 */

import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { AgentStatus } from "../agent-process.js";
import extension, { scanRunningUsage, startUsageScan, stopUsageScan, sweepUsage } from "../index.js";
import type { RegisteredAgent } from "../registry.js";
import { clearState, readState, shared } from "../state.js";
import { parseUsageSwitch, resetUsageSwitch, usageEnabled } from "../usage-accounting.js";

type Handler = (event: unknown, ctx: unknown) => unknown;

/** A child with no process behind it: what the sweep can see of one. */
function fakeAgent(
	agentId: string,
	status: AgentStatus | undefined,
	calls: string[],
	behaviour: "ok" | "reject" | "throw" | "none" = "ok",
): RegisteredAgent {
	const agent: RegisteredAgent = {
		agentId,
		label: agentId,
		stoppedByControl: false,
		stop: async () => {},
		...(status ? { status } : {}),
	};
	if (behaviour === "none") return agent;
	if (behaviour === "throw") {
		// A non-async implementation that throws instead of rejecting — the shape
		// a bare `void agent.accountUsage()` would take the host down with.
		agent.accountUsage = (() => {
			calls.push(agentId);
			throw new Error("sync boom");
		}) as RegisteredAgent["accountUsage"];
		return agent;
	}
	agent.accountUsage = async () => {
		calls.push(agentId);
		if (behaviour === "reject") throw new Error("child is wedged");
	};
	return agent;
}

/** Let the floating promises one sweep started settle. */
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/** A runtime with just enough of pi for `extension()` to install its handlers. */
function host(): { pi: ExtensionAPI; fire: (event: string, payload?: unknown, ctx?: unknown) => Promise<void> } {
	const handlers = new Map<string, Handler[]>();
	const pi = {
		on: (event: string, handler: Handler): void => {
			handlers.set(event, [...(handlers.get(event) ?? []), handler]);
		},
		registerTool: (): void => {},
		registerMessageRenderer: (): void => {},
		sendMessage: (): void => {},
		getThinkingLevel: (): string => "off",
	} as unknown as ExtensionAPI;
	const fire = async (event: string, payload: unknown = {}, ctx: unknown = {}): Promise<void> => {
		for (const handler of handlers.get(event) ?? []) await handler(payload, ctx);
	};
	return { pi, fire };
}

/** A host with the extension loaded — the state every seam reads. */
function loadedHost(): ReturnType<typeof host> {
	const h = host();
	extension(h.pi);
	return h;
}

const startup = { reason: "startup" };

afterEach(() => {
	stopUsageScan();
	clearState();
	delete process.env.PI_SUBAGENT_USAGE;
});

// ── Who gets asked ───────────────────────────────────────
describe("the sweep only bills agents that are spending", () => {
	it("asks the running ones and leaves finished, idle and unstarted ones alone", async () => {
		const calls: string[] = [];
		scanRunningUsage([
			fakeAgent("running", "running", calls),
			fakeAgent("idle", "completed", calls),
			fakeAgent("failed", "failed", calls),
			fakeAgent("stopped", "stopped", calls),
			fakeAgent("queued", "queued", calls),
			fakeAgent("unknown", undefined, calls),
			fakeAgent("noSeam", "running", calls, "none"),
		]);
		await settle();

		assert.deepEqual(calls, ["running"], "one read for the running agent, nothing for the rest");
	});

	it("never awaits a cycle, so a hung child cannot hold the timer", async () => {
		let release!: () => void;
		let settled = false;
		const stuck = fakeAgent("stuck", "running", []);
		stuck.accountUsage = () =>
			new Promise<void>((resolve) => {
				release = () => {
					settled = true;
					resolve();
				};
			});
		const calls: string[] = [];

		scanRunningUsage([stuck, fakeAgent("free", "running", calls)]);
		await settle();

		assert.deepEqual(calls, ["free"], "the sibling was billed while the first child is still thinking");
		assert.equal(settled, false, "the sweep returned without waiting for it");

		release();
		await settle();
		assert.equal(settled, true);
	});

	it("bounds each read and passes no sink (a sweep may skip a cycle, never a gate)", async () => {
		const seen: Array<{ sink: unknown; timeoutMs: number | undefined }> = [];
		const agent = fakeAgent("abe", "running", []);
		agent.accountUsage = async (sink, timeoutMs) => {
			seen.push({ sink, timeoutMs });
		};

		scanRunningUsage([agent]);
		await settle();

		// 5s: long enough for the sweep's first (still whole-session) read, short
		// enough that a completion queued behind a wedged sweep is not stuck for
		// the RPC default's 10s. No sink: the sweep must obey `ended`/`convGen`
		// like every caller except session shutdown.
		assert.deepEqual(seen, [{ sink: undefined, timeoutMs: 2000 }]);
	});
});

// ── One failure, one agent ───────────────────────────────
describe("a failed bill costs only itself", () => {
	it("keeps billing the siblings, in this cycle and the next", async () => {
		const calls: string[] = [];
		const agents = [
			fakeAgent("rejects", "running", calls, "reject"),
			fakeAgent("throws", "running", calls, "throw"),
			fakeAgent("first", "running", calls),
			fakeAgent("second", "running", calls),
		];

		scanRunningUsage(agents);
		await settle();
		scanRunningUsage(agents);
		await settle();

		// Every agent is asked in both cycles: the rejection and the synchronous
		// throw are contained per agent, not around the loop.
		assert.deepEqual(calls, ["rejects", "throws", "first", "second", "rejects", "throws", "first", "second"]);
	});
});

// ── When a cycle runs at all ─────────────────────────────
describe("the guards a cycle re-reads", () => {
	it("bills nothing once the conversation has ended", async () => {
		loadedHost();
		const calls: string[] = [];
		shared().registry.register(fakeAgent("abe", "running", calls), "running");

		sweepUsage();
		await settle();
		assert.deepEqual(calls, ["abe"], "a live conversation is swept");

		// What session_shutdown leaves behind: the agents are torn down with the
		// conversation, so their spend has nowhere to go.
		shared().ended = true;
		calls.length = 0;
		sweepUsage();
		await settle();
		assert.deepEqual(calls, [], "no read into a conversation that is over");
	});

	it("bills nothing while no instance owns the handle (the reload gap)", async () => {
		loadedHost();
		const calls: string[] = [];
		shared().registry.register(fakeAgent("abe", "running", calls), "running");
		shared().pi = null;

		sweepUsage();
		await settle();

		// The successor sweeps again one period from now; reading here would only
		// buy a round-trip into a state that cannot write.
		assert.deepEqual(calls, []);
	});
});

// ── The timer itself ────────────────────────────────────
describe("the sweep timer", () => {
	it("does not arm at all when accounting is off", () => {
		loadedHost();
		process.env.PI_SUBAGENT_USAGE = "off";

		startUsageScan();

		assert.equal(readState()?.usageScan, undefined, "off means off: no timer, so no read and no record");
	});

	it("fires on its period", async () => {
		loadedHost();
		const calls: string[] = [];
		shared().registry.register(fakeAgent("swept", "running", calls));

		const armed = new Map<unknown, () => void>();
		const realSet = globalThis.setInterval;
		const realClear = globalThis.clearInterval;
		// Capture the callback instead of waiting out the period.
		globalThis.setInterval = ((fn: () => void) => {
			armed.set(fn, fn);
			// Shaped like a real timer: the code under test calls unref() on it.
			return { unref: () => {} } as unknown as NodeJS.Timeout;
		}) as unknown as typeof setInterval;
		globalThis.clearInterval = (() => {}) as typeof clearInterval;
		try {
			startUsageScan();
			assert.equal(armed.size, 1, "armed with one sweep");

			for (const fire of armed.values()) fire();
			await settle();
			assert.deepEqual(calls, ["swept"], "a tick is what reaches the agent");
		} finally {
			globalThis.setInterval = realSet;
			globalThis.clearInterval = realClear;
		}
	});

	it("does nothing at all when no state exists (driven outside the extension)", () => {
		clearState();
		assert.doesNotThrow(() => sweepUsage());
	});

	it("cannot keep the process alive", () => {
		loadedHost();
		startUsageScan();
		const timer = readState()?.usageScan;
		assert.ok(timer, "the sweep is armed");
		assert.equal(timer.hasRef(), false, "bookkeeping must never hold the exit");
	});

	it("is armed once per conversation, however often a session starts", async () => {
		const a = host();
		extension(a.pi);
		await a.fire("session_start", startup);
		const first = readState()?.usageScan;
		assert.ok(first);

		await a.fire("session_start", startup);
		assert.equal(readState()?.usageScan, first, "a second start reuses the running sweep");
	});

	it("is cleared by session_shutdown, so the successor arms its own", async () => {
		const a = host();
		extension(a.pi);
		await a.fire("session_start", startup);
		const departed = readState()?.usageScan;
		assert.ok(departed);

		await a.fire("session_shutdown", { reason: "reload" });
		assert.equal(readState()?.usageScan, undefined, "the departing instance lets go of the timer");

		const b = host();
		extension(b.pi);
		await b.fire("session_start", { reason: "reload" }, { mode: "tui", ui: {} });
		const successor = readState()?.usageScan;

		assert.ok(successor, "the successor has a sweep");
		assert.notEqual(successor, departed, "a cleared timer is not resurrected");
	});

	// The real reload is a fresh module instance in the same process: its
	// module-level bindings are empty, so only the shared state can tell it that
	// a sweep is already running. Without that, one conversation would pay two
	// `since` reads per agent per period for a single write.
	it("a second module instance does not arm a second sweep", async () => {
		const stateUrl = new URL("../state.ts", import.meta.url).href;
		const indexUrl = new URL("../index.ts", import.meta.url).href;

		const a = host();
		extension(a.pi);
		await a.fire("session_start", startup);
		const armed = readState()?.usageScan;
		assert.ok(armed);

		const freshState = (await import(`${stateUrl}?fresh=1`)) as typeof import("../state.js");
		const fresh = (await import(`${indexUrl}?fresh=1`)) as typeof import("../index.js");
		assert.equal(freshState.readState(), readState(), "one parked state, two module instances");

		// Adoption only — no shutdown first, which is the worst case for the
		// guard: the old instance's sweep is still armed while a successor starts.
		const b = host();
		fresh.default(b.pi);
		await b.fire("session_start", { reason: "reload" }, { mode: "tui", ui: {} });

		assert.equal(readState()?.usageScan, armed, "the successor adopted the running sweep instead of adding one");
	});
});

// ── The switch ──────────────────────────────────────────
describe("PI_SUBAGENT_USAGE parsing", () => {
	it("only `off` turns the chain off, trimmed and case-insensitive", () => {
		for (const raw of ["off", "OFF", " Off ", "\toff\n"]) assert.equal(parseUsageSwitch(raw), false, raw);
	});

	it("unset, blank and everything else keep it on", () => {
		for (const raw of [undefined, "", "  ", "on", "true", "1", "false", "0", "of", "offf"]) {
			assert.equal(parseUsageSwitch(raw), true, String(raw));
		}
	});

	it("is resolved once, not on every call", () => {
		const before = process.env.PI_SUBAGENT_USAGE;
		try {
			process.env.PI_SUBAGENT_USAGE = "off";
			resetUsageSwitch();
			assert.equal(usageEnabled(), false);

			// Nothing at runtime can change an environment variable, so a second read
			// would only invent a semantics this switch does not have.
			process.env.PI_SUBAGENT_USAGE = "on";
			assert.equal(usageEnabled(), false, "the resolved value stays put");
		} finally {
			if (before === undefined) delete process.env.PI_SUBAGENT_USAGE;
			else process.env.PI_SUBAGENT_USAGE = before;
			resetUsageSwitch();
		}
	});
});
