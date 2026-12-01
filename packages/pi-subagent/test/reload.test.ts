/**
 * `/reload` in the same process: what happens to running agents.
 *
 * The extension module is re-imported with an empty module cache, so every
 * binding dies while the child processes keep running. These tests pin the
 * handoff: the departing instance detaches instead of stopping, the successor
 * adopts, and a report that lands in the gap still reaches the model.
 */
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { AgentCompletion } from "../agent-process.js";
import extension from "../index.js";
import { PendingReports } from "../pending.js";
import type { RegisteredAgent } from "../registry.js";
import { clearState, readState, shared } from "../state.js";

type Handler = (event: unknown, ctx: unknown) => unknown;
type UiCall = { key: string; value: unknown };

const done: AgentCompletion = {
	status: "completed",
	output: "bg done",
	stats: { tokens: 0, toolUses: 0, durationMs: 1 },
};

function host(): {
	pi: ExtensionAPI;
	sent: unknown[];
	fire: (event: string, payload?: unknown, ctx?: unknown) => Promise<void>;
} {
	const handlers = new Map<string, Handler[]>();
	const sent: unknown[] = [];
	const pi = {
		on: (event: string, handler: Handler): void => {
			handlers.set(event, [...(handlers.get(event) ?? []), handler]);
		},
		registerTool: (): void => {},
		registerMessageRenderer: (): void => {},
		sendMessage: (message: unknown): void => {
			sent.push(message);
		},
		getThinkingLevel: (): string => "off",
	} as unknown as ExtensionAPI;
	const fire = async (event: string, payload: unknown = {}, ctx: unknown = {}): Promise<void> => {
		for (const handler of handlers.get(event) ?? []) await handler(payload, ctx);
	};
	return { pi, sent, fire };
}

function tuiHost(): { ui: Record<string, unknown>; calls: UiCall[] } {
	const calls: UiCall[] = [];
	const ui = {
		setWidget: (key: string, value: unknown): void => {
			calls.push({ key, value });
		},
		setStatus: (): void => {},
		requestRender: (): void => {},
	};
	return { ui, calls };
}

const ctx = (ui: unknown): unknown => ({ mode: "tui", ui, cwd: "/tmp" });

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

	it("keeps queued reports across the swap and redraws them on the new ui", () => {
		const a = tuiHost();
		const pending = new PendingReports(a.ui as never);
		pending.add({ agentId: "abe", label: "counter" }, done);
		const drawn = (calls: UiCall[]): number => calls.filter((c) => typeof c.value === "function").length;
		assert.equal(drawn(a.calls), 1, "the queued line is registered on the first instance");

		pending.rebind(undefined);
		assert.equal(a.calls.at(-1)?.value, undefined, "the dead instance's widget is released");

		const b = tuiHost();
		pending.rebind(b.ui as never);
		assert.equal(drawn(b.calls), 1, "the same report is drawn by the successor");
		// The entry is still there — a report queued before the reload is still
		// waiting for the card that reload interrupted.
		assert.equal(
			pending.undelivered(Date.now() - 10_000, () => {}),
			0,
			"not lost, just still queued",
		);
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
