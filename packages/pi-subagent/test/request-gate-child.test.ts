/**
 * Wiring test: request-slot gating inside a CHILD session (depth > 0).
 *
 * Depth comes from the environment (`PI_SUBAGENT_DEPTH`, which childEnv writes
 * at spawn), and index.ts reads it once at module load — so this file sets the
 * environment in `before()` and imports the entry point from there. A real
 * child never has a TUI: `ui.setStatus` here stands in for the rpc channel the
 * parent consumes (extension_ui_request), so the assertions read the same
 * payloads the parent's widget would.
 *
 * Three paths, one rule: acquired → a slot file exists and the parent is told
 * so; released → the file is gone; not acquired → the request goes out anyway
 * (fail-open), never a permanent stall.
 */

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, afterEach, before, describe, it } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { GATE_STATUS_KEY } from "../event-interpret.js";
import { MAX_REQUESTS_ENV, SLOT_LEASE_ENV, SLOT_WAIT_ENV, slotPath, slotsDir } from "../request-slots.js";
import { clearState } from "../state.js";

type Handler = (event: unknown, ctx?: unknown) => unknown;

function host(): {
	pi: ExtensionAPI;
	fire: (event: string, payload?: unknown, ctx?: unknown) => Promise<unknown>;
} {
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
	return {
		pi,
		fire: async (event, payload = {}, ctx = {}) => {
			let result: unknown;
			for (const handler of handlers.get(event) ?? []) result = await handler(payload, ctx);
			return result;
		},
	};
}

const saved: Record<string, string | undefined> = {};
function setEnv(name: string, value: string): void {
	if (!(name in saved)) saved[name] = process.env[name];
	process.env[name] = value;
}

let dir = "";
let extension: (pi: ExtensionAPI) => void;

/** The ui the child's session captured — the channel to the parent. */
function ui(): { statuses: Array<{ key: string; text: string }>; sink: { setStatus(k: string, t: string): void } } {
	const statuses: Array<{ key: string; text: string }> = [];
	return { statuses, sink: { setStatus: (key, text) => statuses.push({ key, text }) } };
}

function gatePayloads(statuses: Array<{ key: string; text: string }>): Array<Record<string, unknown>> {
	return statuses.filter((s) => s.key === GATE_STATUS_KEY).map((s) => JSON.parse(s.text) as Record<string, unknown>);
}

const providerRequest = (): Record<string, unknown> => ({ type: "before_provider_request", payload: { model: "x" } });

async function start(h: ReturnType<typeof host>, sink: { setStatus(k: string, t: string): void }): Promise<void> {
	extension(h.pi);
	await h.fire("session_start", { reason: "startup" }, { mode: "rpc", ui: sink });
}

describe("request gate — a child takes one slot per request", () => {
	before(async () => {
		dir = mkdtempSync(path.join(os.tmpdir(), "pi-subagent-gate-child-"));
		setEnv("PI_CODING_AGENT_DIR", dir);
		// A child: depth 1 from the parent's childEnv.
		setEnv("PI_SUBAGENT_DEPTH", "1");
		setEnv(MAX_REQUESTS_ENV, "1");
		// Short fuses so the fail-open path is observable without a 60s wait.
		setEnv(SLOT_WAIT_ENV, "50");
		setEnv(SLOT_LEASE_ENV, "600000");
		// The periodic usage sweep is not what this file tests.
		setEnv("PI_SUBAGENT_USAGE", "off");
		extension = (await import("../index.js")).default;
	});

	after(() => {
		for (const [name, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
		clearState();
		rmSync(dir, { recursive: true, force: true });
	});

	// A leftover claim from a failing test must not decide the next one.
	afterEach(() => {
		clearState();
		rmSync(slotsDir(), { recursive: true, force: true });
	});

	it("acquires on the way into a request and releases on the assistant message", async () => {
		clearState();
		const h = host();
		const { statuses, sink } = ui();
		await start(h, sink);

		const result = await h.fire("before_provider_request", providerRequest(), { signal: undefined });
		assert.equal(result, undefined, "the payload is never rewritten");
		assert.equal(existsSync(slotPath(slotsDir(), 0)), true, "one slot file, named after the cell");
		assert.equal(JSON.parse(readFileSync(slotPath(slotsDir(), 0), "utf8")).pid, process.pid);
		assert.deepEqual(gatePayloads(statuses), [{ op: "acquired" }], "the parent is told the row left the queue");

		await h.fire("message_end", { type: "message_end", message: { role: "assistant", content: [] } });
		assert.equal(existsSync(slotPath(slotsDir(), 0)), false, "the turn ended → the slot goes back");
	});

	it("keeps the slot through a user message, and gives it back on agent_end", async () => {
		clearState();
		const h = host();
		const { sink } = ui();
		await start(h, sink);

		await h.fire("before_provider_request", providerRequest(), {});
		await h.fire("message_end", { type: "message_end", message: { role: "user", content: [] } });
		assert.equal(existsSync(slotPath(slotsDir(), 0)), true, "a user message does not end the request");

		await h.fire("agent_end", { type: "agent_end", messages: [] });
		assert.equal(existsSync(slotPath(slotsDir(), 0)), false);
	});

	it("waits when the cap is full, then proceeds uncounted rather than stalling", async () => {
		clearState();
		const h = host();
		const { statuses, sink } = ui();
		await start(h, sink);

		// A claim held by a live process (ours — the probe says alive), fresh
		// enough that the lease cannot explain it: the one slot is genuinely taken.
		mkdirSync(slotsDir(), { recursive: true });
		writeFileSync(slotPath(slotsDir(), 0), JSON.stringify({ pid: process.pid, at: Date.now() }));

		const started = Date.now();
		const result = await h.fire("before_provider_request", providerRequest(), {});
		const elapsed = Date.now() - started;

		assert.equal(result, undefined, "fail-open: the request still goes out");
		assert.ok(elapsed < 1_000, "bounded by PI_SUBAGENT_SLOT_WAIT_MS, not the 60s default");
		const payloads = gatePayloads(statuses);
		assert.deepEqual(payloads, [{ op: "wait", held: 1, max: 1 }], "the row says why it is silent");
		assert.ok(
			payloads.every((p) => p.op !== "acquired"),
			"never claims a slot it did not get",
		);
		assert.equal(
			JSON.parse(readFileSync(slotPath(slotsDir(), 0), "utf8")).pid,
			process.pid,
			"the pre-existing claim is untouched",
		);
	});

	it("releases on shutdown — the reload's departing instance must not leak its slot", async () => {
		clearState();
		const h = host();
		const { sink } = ui();
		await start(h, sink);

		await h.fire("before_provider_request", providerRequest(), {});
		assert.equal(existsSync(slotPath(slotsDir(), 0)), true);

		await h.fire("session_shutdown", { reason: "reload" });
		assert.equal(existsSync(slotPath(slotsDir(), 0)), false, "the successor's binding is not this one's");
	});
});
