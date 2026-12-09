/**
 * Wiring test: `before_provider_request` at depth 0 (the interactive root).
 *
 * The whole point of excluding the root is that a user's own turn must never
 * queue behind agents it spawned (SPEC: ≈ N + 根会话数, not a hard cap). The root
 * is also the one process that never holds a slot, so "no slot files, no gate
 * status" is the observable contract.
 *
 * A fake pi is enough here: the handler is the entry point, and the directory
 * it would write to is a temp dir, so the absence is visible.
 */

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, before, describe, it } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { GATE_STATUS_KEY } from "../event-interpret.js";
import { MAX_REQUESTS_ENV } from "../request-slots.js";
import { clearState } from "../state.js";

type Handler = (event: unknown, ctx?: unknown) => unknown;

/** The smallest pi the entry point accepts: it records handlers and lets the
 *  test fire them, which is all the wiring needs to be observable. */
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
function setEnv(name: string, value: string | undefined): void {
	if (!(name in saved)) saved[name] = process.env[name];
	if (value === undefined) delete process.env[name];
	else process.env[name] = value;
}

let dir = "";

describe("request gate — the root session never queues", () => {
	before(() => {
		dir = mkdtempSync(path.join(os.tmpdir(), "pi-subagent-gate-root-"));
		// A cap IS configured: the exclusion has to come from depth, not from an
		// unset knob, or the test would pass for the wrong reason.
		setEnv("PI_CODING_AGENT_DIR", dir);
		setEnv(MAX_REQUESTS_ENV, "1");
		setEnv("PI_SUBAGENT_DEPTH", undefined);
	});

	after(() => {
		for (const [name, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
		rmSync(dir, { recursive: true, force: true });
	});

	it("returns early without taking a slot", async () => {
		clearState();
		const extension = (await import("../index.js")).default;
		const h = host();
		extension(h.pi);

		const statuses: Array<{ key: string; text: string }> = [];
		const ui = {
			setStatus: (key: string, text: string): void => {
				statuses.push({ key, text });
			},
		};
		await h.fire("session_start", { reason: "startup" }, { mode: "rpc", ui });

		const result = await h.fire(
			"before_provider_request",
			{ type: "before_provider_request", payload: { model: "x" } },
			{ mode: "rpc", ui, signal: undefined },
		);

		assert.equal(result, undefined, "the payload is left untouched");
		assert.equal(existsSync(path.join(dir, "subagent-slots")), false, "the root never opens the slot pool");
		assert.deepEqual(
			statuses.filter((s) => s.key === GATE_STATUS_KEY),
			[],
			"the root reports nothing upward — it has no parent to report to",
		);
		clearState();
	});
});
