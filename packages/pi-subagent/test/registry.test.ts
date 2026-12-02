/**
 * Tests for the AgentRegistry lifecycle policy (registry.ts).
 *
 * The registry owns the running-agent bookkeeping (map entry + widget row +
 * child process) and the completion policy that used to live inline in
 * index.ts tool executes — which was untested. Narrow seams (notify callback,
 * widget surface) let every policy branch run without a pi API or a TUI.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AgentCompletion } from "../agent-process.js";
import type { AgentMessage } from "../protocol.js";
import { AgentRegistry, type RegisteredAgent, type WidgetSurface } from "../registry.js";

// ── Fakes ──────────────────────────────────────────────────

class FakeAgent implements RegisteredAgent {
	readonly agentId: string;
	readonly label: string;
	readonly persistent?: boolean;
	stoppedByControl = false;
	stopCalls = 0;
	stopped = false;
	/** sendMessage deliveries (texts). */
	delivered: string[] = [];
	sendOk = true;

	constructor(agentId: string, label = "fake", persistent = false) {
		this.agentId = agentId;
		this.label = label;
		this.persistent = persistent;
	}

	async sendMessage(text: string): Promise<boolean> {
		this.delivered.push(text);
		return this.sendOk;
	}

	async stop(): Promise<void> {
		this.stopCalls++;
		this.stopped = true;
		// AgentProcess.stop() semantics: any stop flags the agent as
		// user-controlled — later completions must not notify.
		this.stoppedByControl = true;
	}
}

class FakeWidget implements WidgetSurface {
	adds: Array<{ id: string; status?: "running" | "idle" }> = [];
	removed: string[] = [];
	disposed = false;
	statuses: Array<{ id: string; status: string }> = [];

	add(agent: RegisteredAgent, status?: "running" | "idle"): void {
		this.adds.push({ id: agent.agentId, status });
	}
	remove(agentId: string): void {
		this.removed.push(agentId);
	}
	setStatus(agentId: string, status: "idle" | "running"): void {
		this.statuses.push({ id: agentId, status });
	}
	dispose(): void {
		this.disposed = true;
	}
}

function completion(overrides: Partial<AgentCompletion> = {}): AgentCompletion {
	return {
		status: "completed",
		output: "done",
		stats: { tokens: 10, toolUses: 1, durationMs: 100 },
		...overrides,
	};
}

function makeRegistry(widget: FakeWidget | null = new FakeWidget(), hasParent = false) {
	const notified: Array<{ agentId: string; status: string }> = [];
	const registry = new AgentRegistry({
		notify: (agent, c) => {
			notified.push({ agentId: agent.agentId, status: c.status });
		},
		getWidget: () => widget,
		hasParent,
	});
	return { registry, widget, notified };
}

// ── Tests ──────────────────────────────────────────────────

describe("AgentRegistry — tracking", () => {
	it("register adds the map entry and the widget row", () => {
		const { registry, widget } = makeRegistry();
		const agent = new FakeAgent("a1");

		registry.register(agent);

		assert.equal(registry.lookup("a1"), agent);
		assert.deepEqual(widget?.adds, [{ id: "a1", status: "running" }]);
	});

	it("register is a no-op for the widget when there is none (non-TUI)", () => {
		const { registry } = makeRegistry(null);
		registry.register(new FakeAgent("a1"));
		assert.equal(registry.lookup("a1")?.agentId, "a1");
	});

	it("nextAgentId yields short human names, unique within the session", () => {
		const { registry } = makeRegistry(null);
		const ids = new Set([registry.nextAgentId(), registry.nextAgentId(), registry.nextAgentId()]);
		assert.equal(ids.size, 3, "names are unique");
		for (const id of ids) {
			assert.ok(/^[a-z]+$/.test(id), `looks like a name: ${id}`);
			assert.ok(id.length <= 6, `terse: ${id}`);
		}
	});

	it("registers a foreground resident as an idle row (never a terminal status)", () => {
		const { registry, widget } = makeRegistry();
		registry.register(new FakeAgent("max", "stay", true), "idle");
		assert.deepEqual(widget?.adds, [{ id: "max", status: "idle" }]);
	});

	it("lookup returns undefined for unknown ids", () => {
		const { registry } = makeRegistry();
		assert.equal(registry.lookup("nope"), undefined);
	});
});

describe("AgentRegistry — completion policy", () => {
	it("notifies on completion and cleans up (widget row, map entry, child)", async () => {
		const { registry, widget, notified } = makeRegistry();
		const agent = new FakeAgent("a1");
		registry.register(agent);

		await registry.complete(agent, completion({ status: "completed" }));

		assert.deepEqual(notified, [{ agentId: "a1", status: "completed" }]);
		assert.deepEqual(widget?.removed, ["a1"]);
		assert.equal(registry.lookup("a1"), undefined);
		assert.equal(agent.stopped, true);
	});

	it("suppresses the notification for agent_stop (deliberate user action)", async () => {
		const { registry, widget, notified } = makeRegistry();
		const agent = new FakeAgent("a1");
		agent.stoppedByControl = true;
		registry.register(agent);

		await registry.complete(agent, completion({ status: "stopped" }));

		assert.deepEqual(notified, []);
		assert.deepEqual(widget?.removed, ["a1"]);
		assert.equal(registry.lookup("a1"), undefined);
	});

	it("notifies with status stopped for timeout/hard-stop completions (not user-controlled)", async () => {
		const { registry, notified } = makeRegistry();
		const agent = new FakeAgent("a1");
		registry.register(agent);

		await registry.complete(agent, completion({ status: "stopped" }));

		assert.deepEqual(notified, [{ agentId: "a1", status: "stopped" }]);
	});

	it("works for spawn-failure completions of agents that were never registered", async () => {
		const { registry, widget, notified } = makeRegistry();
		const agent = new FakeAgent("a1");

		await registry.complete(agent, completion({ status: "failed", output: "preflight failed" }));

		assert.deepEqual(notified, [{ agentId: "a1", status: "failed" }]);
		assert.deepEqual(widget?.removed, []);
		assert.equal(agent.stopped, true);
	});

	it("does not notify again when complete runs after stopAndRemove", async () => {
		const { registry, notified } = makeRegistry();
		const agent = new FakeAgent("a1");
		registry.register(agent);

		await registry.stopAndRemove("a1");
		await registry.complete(agent, completion());

		assert.deepEqual(notified, []);
	});
});

describe("AgentRegistry — persistent (idle) completion", () => {
	it("notifies but keeps the process and bookkeeping (idle)", async () => {
		const { registry, widget, notified } = makeRegistry();
		const agent = new FakeAgent("a1", "stay", true);
		registry.register(agent);

		await registry.complete(agent, completion());

		assert.deepEqual(notified, [{ agentId: "a1", status: "completed" }]);
		assert.equal(agent.stopCalls, 0, "process stays resident");
		assert.equal(registry.lookup("a1"), agent, "still registered (agent_stop removes later)");
		assert.deepEqual(widget?.removed, [], "widget row kept");
	});

	it("a persistent agent that failed still cleans up (only completed goes idle)", async () => {
		const { registry, widget } = makeRegistry();
		const agent = new FakeAgent("a1", "stay", true);
		registry.register(agent);

		await registry.complete(agent, completion({ status: "failed" }));

		assert.equal(agent.stopCalls, 1);
		assert.equal(registry.lookup("a1"), undefined);
		assert.deepEqual(widget?.removed, ["a1"]);
	});

	it("a persistent idle agent can be stopped and removed", async () => {
		const { registry, widget } = makeRegistry();
		const agent = new FakeAgent("a1", "stay", true);
		registry.register(agent);
		await registry.complete(agent, completion());

		assert.equal(await registry.stopAndRemove("a1"), true);
		assert.equal(agent.stopCalls, 1);
		assert.equal(registry.lookup("a1"), undefined);
		assert.deepEqual(widget?.removed, ["a1"]);
	});

	it("flips the widget row to idle on persistent completion", async () => {
		const { registry, widget } = makeRegistry();
		const agent = new FakeAgent("a1", "stay", true);
		registry.register(agent);
		await registry.complete(agent, completion());
		assert.deepEqual(widget?.statuses, [{ id: "a1", status: "idle" }]);
	});

	it("does not flip idle for non-persistent completion", async () => {
		const { registry, widget } = makeRegistry();
		const agent = new FakeAgent("a1");
		registry.register(agent);
		await registry.complete(agent, completion());
		assert.deepEqual(widget?.statuses, []);
	});
});

describe("AgentRegistry — in-tree routing", () => {
	const msg = (to: string, from = "a1"): AgentMessage => ({ to, from, message: "hi" });

	it("routes a direct child for delivery", () => {
		const { registry } = makeRegistry(null);
		registry.register(new FakeAgent("a2"));
		const d = registry.route(msg("a2"));
		assert.deepEqual(d, { kind: "child", childId: "a2", message: msg("a2") });
	});

	it("routes @parent to the parent when this process is a child", () => {
		const { registry } = makeRegistry(null, true);
		assert.equal(registry.route(msg("@parent")).kind, "parent");
	});

	it("errors @parent at the root session", () => {
		const { registry } = makeRegistry(null, false);
		assert.equal(registry.route(msg("@parent", "")).kind, "error");
	});

	it("unknown targets error whether or not a parent exists (LLM routes, mechanism delivers)", () => {
		const { registry: child } = makeRegistry(null, true);
		assert.equal(child.route(msg("zzz")).kind, "error");
		const { registry: root } = makeRegistry(null, false);
		assert.equal(root.route(msg("zzz", "")).kind, "error");
	});

	it("delivers a message to a direct child via its sendMessage", async () => {
		const { registry } = makeRegistry(null);
		const agent = new FakeAgent("a2");
		registry.register(agent);
		assert.equal(await registry.deliver("a2", "[from ] hi"), true);
		assert.deepEqual(agent.delivered, ["[from ] hi"]);
	});

	it("delivery flips the widget row to running (woke an idle agent)", async () => {
		const { registry, widget } = makeRegistry();
		const agent = new FakeAgent("a2", "stay", true);
		registry.register(agent);
		await registry.complete(agent, completion());
		if (widget) widget.statuses.length = 0; // reset the idle flip
		assert.equal(await registry.deliver("a2", "continue"), true);
		assert.deepEqual(widget?.statuses, [{ id: "a2", status: "running" }]);
	});

	it("markIdle flips the row back to idle (wake finished)", () => {
		const { registry, widget } = makeRegistry();
		registry.register(new FakeAgent("a2", "stay", true));
		registry.markIdle("a2");
		assert.deepEqual(widget?.statuses, [{ id: "a2", status: "idle" }]);
	});

	it("deliver returns false for unknown or un-deliverable agents", async () => {
		const { registry } = makeRegistry(null);
		assert.equal(await registry.deliver("zzz", "hi"), false);
		const plain = new FakeAgent("a2");
		(plain as { sendMessage?: unknown }).sendMessage = undefined;
		registry.register(plain);
		assert.equal(await registry.deliver("a2", "hi"), false);
	});

	it("deliver is exact — a descendant path is not routable from this hop", async () => {
		const { registry } = makeRegistry(null);
		const a1 = new FakeAgent("a1");
		registry.register(a1);
		// Point-to-point only: the sender must address a direct child by its
		// exact id (a descendant id is unknown here and errors).
		assert.equal(await registry.deliver("a1/a1", "hi"), false);
	});

	it("a throwing notification still leaves the persistent agent resident (idle)", async () => {
		const agent = new FakeAgent("a1", "stay", true);
		const { registry, widget } = makeRegistry();
		(registry as unknown as { notify: (a: unknown, c: unknown) => Promise<void> }).notify = async () => {
			throw new Error("boom");
		};
		registry.register(agent);
		await registry.complete(agent, completion());
		assert.equal(agent.stopCalls, 0, "resident survives a notification failure");
		assert.equal(registry.lookup("a1"), agent);
		assert.deepEqual(widget?.statuses, [{ id: "a1", status: "idle" }]);
	});
});

describe("AgentRegistry — stop / shutdown", () => {
	it("stopAndRemove stops the child and removes both bookkeeping entries", async () => {
		const { registry, widget } = makeRegistry();
		const agent = new FakeAgent("a1");
		registry.register(agent);

		const stopped = await registry.stopAndRemove("a1");

		assert.equal(stopped, true);
		assert.equal(agent.stopped, true);
		assert.equal(agent.stopCalls, 1);
		assert.deepEqual(widget?.removed, ["a1"]);
		assert.equal(registry.lookup("a1"), undefined);
	});

	it("stopAndRemove reports false for unknown ids (already finished)", async () => {
		const { registry } = makeRegistry();
		const stopped = await registry.stopAndRemove("nope");
		assert.equal(stopped, false);
	});

	it("shutdown stops every agent, clears the map, and disposes the widget", async () => {
		const { registry, widget } = makeRegistry();
		const a1 = new FakeAgent("a1");
		const a2 = new FakeAgent("a2");
		registry.register(a1);
		registry.register(a2);

		await registry.shutdown();

		assert.equal(a1.stopped, true);
		assert.equal(a2.stopped, true);
		assert.equal(registry.lookup("a1"), undefined);
		assert.equal(registry.lookup("a2"), undefined);
		assert.equal(widget?.disposed, true);
	});
});

describe("AgentRegistry — claiming an id before the agent exists", () => {
	it("the second claim of one id loses: that window is the whole point", async () => {
		const registry = new AgentRegistry({ notify: () => {}, getWidget: () => null });
		assert.equal(registry.claimAgentId("kane"), true);
		assert.equal(registry.claimAgentId("kane"), false, "still in flight, not in the map yet");
	});

	it("registering ends the claim — the map is the authority afterwards", () => {
		const registry = new AgentRegistry({ notify: () => {}, getWidget: () => null });
		assert.equal(registry.claimAgentId("kane"), true);
		registry.register({ agentId: "kane", label: "l", stoppedByControl: false, stop: async () => {} });
		assert.equal(registry.lookup("kane")?.agentId, "kane");
		assert.equal(registry.claimAgentId("kane"), false, "a live agent still holds it");
	});

	it("claim → register → finish frees the name again", async () => {
		// The full round trip a resume takes: the claim survives registration (it
		// becomes the map entry) and must really end there, or the id would stay
		// unusable for the life of the process and every later resume of that
		// session would silently fall back to a generated name.
		const registry = new AgentRegistry({ notify: () => {}, getWidget: () => null });
		assert.equal(registry.claimAgentId("kane"), true);
		registry.register({ agentId: "kane", label: "l", stoppedByControl: false, stop: async () => {} });
		await registry.stopAndRemove("kane");
		assert.equal(registry.claimAgentId("kane"), true);
	});

	it("a released claim frees the name again (a spawn that never happened)", () => {
		const registry = new AgentRegistry({ notify: () => {}, getWidget: () => null });
		registry.claimAgentId("kane");
		registry.releaseAgentId("kane");
		assert.equal(registry.claimAgentId("kane"), true);
	});

	it("a generated id comes out already claimed", () => {
		const registry = new AgentRegistry({ notify: () => {}, getWidget: () => null });
		const id = registry.nextAgentId();
		assert.equal(registry.claimAgentId(id), false, "nobody else can take what was just handed out");
	});
});
