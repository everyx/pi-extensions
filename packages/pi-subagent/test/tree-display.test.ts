import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import type { AgentTreeEvent } from "../event-interpret.js";
import extension from "../index.js";
import { createLiveTree } from "../live-tree.js";
import { clearState, shared } from "../state.js";
import { completionReport, createSubtreeDisplay, createTreeTelemetry, type TreeTelemetry } from "../tree-display.js";

/** Fake widget surface — records what the display applies to it. */
function fakeWidget() {
	const calls: string[] = [];
	const nested: Array<{
		agentId: string;
		parentId?: string;
		indent: number;
		model?: string;
		thinking?: string;
	}> = [];
	return {
		calls,
		nested,
		addNested(a: { agentId: string; parentId?: string; indent: number; model?: string; thinking?: string }) {
			nested.push(a);
			calls.push(`add:${a.agentId}@${a.indent}`);
		},
		updateActivity(id: string, activity: { kind: string }) {
			calls.push(`activity:${id}:${activity.kind}`);
		},
		remove(id: string, status: string) {
			calls.push(`remove:${id}:${status}`);
		},
		add() {},
		setStatus() {},
		dispose() {},
	};
}

function harness(opts: { hasParent?: boolean } = {}) {
	const w = fakeWidget();
	let exists = false;
	const forward: AgentTreeEvent[] = [];
	const display = createSubtreeDisplay({
		hasParent: opts.hasParent ?? false,
		live: createLiveTree(),
		getWidget: () => (exists ? (w as never) : undefined),
		forward: (e) => forward.push(e),
	});
	return {
		display,
		w,
		forward,
		openWidget() {
			exists = true;
		},
	};
}

const addAt = (depth: number): Extract<AgentTreeEvent, { op: "add" }> => ({
	op: "add",
	id: "k1",
	label: "K",
	startedAt: 1,
	depth,
	status: "running",
});

describe("createSubtreeDisplay", () => {
	it("non-root → forwards with depth + 1, never touches the widget", () => {
		const h = harness({ hasParent: true });
		h.openWidget();
		h.display.onTreeEvent(addAt(1));
		assert.deepEqual(h.w.calls, []);
		assert.deepEqual(h.forward, [{ op: "add", id: "k1", label: "K", startedAt: 1, depth: 2, status: "running" }]);
	});

	it("root → widget rows at the forwarded depth", () => {
		const h = harness();
		h.openWidget();
		h.display.onTreeEvent(addAt(2));
		assert.deepEqual(h.w.calls, ["add:k1@2"]);
	});

	it("add carries the direct parent id through to the widget row", () => {
		const h = harness();
		h.openWidget();
		h.display.onTreeEvent({ ...addAt(1), parent: "a" });
		assert.equal(h.w.nested[0]?.parentId, "a");
	});

	it("add carries model/thinking to the widget row and forwarding preserves them", () => {
		const h = harness();
		h.openWidget();
		h.display.onTreeEvent({ ...addAt(1), model: "anthropic/claude-sonnet-4", thinking: "high" });
		assert.equal(h.w.nested[0]?.model, "anthropic/claude-sonnet-4");
		assert.equal(h.w.nested[0]?.thinking, "high");

		const f = harness({ hasParent: true });
		f.openWidget();
		f.display.onTreeEvent({ ...addAt(1), model: "anthropic/claude-sonnet-4", thinking: "high" });
		assert.deepEqual(f.forward, [
			{
				...addAt(1),
				depth: 2,
				model: "anthropic/claude-sonnet-4",
				thinking: "high",
			},
		]);
	});

	it("activity lands on the row; remove drops the row the live tree reports", () => {
		const h = harness();
		h.openWidget();
		h.display.onTreeEvent(addAt(1));
		h.display.onTreeEvent({ op: "activity", id: "k1", activity: { kind: "tool", name: "bash", args: "ls" } });
		h.display.onTreeEvent({ op: "remove", id: "k1", status: "done" });
		assert.deepEqual(h.w.calls, ["add:k1@1", "activity:k1:tool", "remove:k1:done"]);
	});

	it("a removal cascades: rows for dead descendants go too", () => {
		const h = harness();
		h.openWidget();
		h.display.onTreeEvent({ ...addAt(1), id: "parent" });
		h.display.onTreeEvent({ ...addAt(2), id: "child", parent: "parent" });
		h.w.calls.length = 0;

		h.display.onTreeEvent({ op: "remove", id: "parent", status: "done" });
		assert.deepEqual(h.w.calls.sort(), ["remove:child:stopped", "remove:parent:done"]);
	});

	it("lifecycle is tracked even when the display is only forwarding (rpc sub-agent)", () => {
		// This is the review's blocker: a sub-agent has no widget, so a display-
		// driven drain rule answered "nothing is alive under me" and tore the
		// child down. The live tree must be updated whatever the anchor is.
		const live = createLiveTree();
		live.add("self", "");
		const display = createSubtreeDisplay({
			hasParent: true,
			live,
			getWidget: () => undefined, // rpc: no TUI at all
			forward: () => {},
		});
		display.onTreeEvent({ ...addAt(1), id: "child", parent: "self" });
		assert.equal(live.hasLiveDescendants("self"), true);
	});

	it("no widget (non-TUI root) → events are dropped, not thrown", () => {
		const h = harness();
		assert.doesNotThrow(() => h.display.onTreeEvent(addAt(0)));
		assert.deepEqual(h.w.calls, []);
	});
});

// ── What an ended turn reports upward ────────────────────
describe("completionReport — decide once, not inside a closure", () => {
	const cases: Array<{
		name: string;
		agent: { persistent?: boolean };
		completion: { status: "completed" | "failed" | "stopped" };
		want: { op: string; status: string };
	}> = [
		{
			name: "persistent + completed → the row stays, as idle",
			agent: { persistent: true },
			completion: { status: "completed" },
			want: { op: "add", status: "idle" },
		},
		{
			name: "persistent + failed → it is gone (a failed wake is not resident)",
			agent: { persistent: true },
			completion: { status: "failed" },
			want: { op: "remove", status: "failed" },
		},
		{
			name: "one-shot + completed → it exited",
			agent: {},
			completion: { status: "completed" },
			want: { op: "remove", status: "done" },
		},
		{
			name: "one-shot + failed",
			agent: {},
			completion: { status: "failed" },
			want: { op: "remove", status: "failed" },
		},
		{
			name: "persistent + stopped → stopped means stopped, resident or not",
			agent: { persistent: true },
			completion: { status: "stopped" },
			want: { op: "remove", status: "stopped" },
		},
	];

	for (const c of cases) {
		it(c.name, () => {
			assert.deepEqual(completionReport(c.agent, c.completion), c.want);
		});
	}
});

describe("createTreeTelemetry — the upward channel", () => {
	afterEach(() => clearState());

	/** The telemetry reports through `shared().ui` (the child→parent transport),
	 *  so a state has to exist; a fake pi is enough (nothing here runs a tool). */
	function upChannel(): { events: AgentTreeEvent[]; tree: TreeTelemetry } {
		const handlers = new Map<string, unknown[]>();
		extension({
			on: (event: string, handler: unknown): void => {
				handlers.set(event, [...(handlers.get(event) ?? []), handler]);
			},
			registerTool: (): void => {},
			registerMessageRenderer: (): void => {},
			sendMessage: (): void => {},
			getThinkingLevel: (): string => "off",
		} as never);
		const events: AgentTreeEvent[] = [];
		const s = shared();
		s.ui = { setStatus: (_key: string, text: string | undefined): void => void events.push(JSON.parse(String(text))) };
		return { events, tree: createTreeTelemetry(true, "abe") };
	}

	const kid = { agentId: "kid", label: "scan", startedAt: 1 };

	it("a persistent completion reports idle and keeps the id tracked", () => {
		const { events, tree } = upChannel();
		// What finish() applies for a persistent+completed agent (completionReport).
		tree.add(kid, "idle");
		assert.deepEqual(events.at(-1), {
			op: "add",
			id: "kid",
			label: "scan",
			startedAt: 1,
			depth: 1,
			status: "idle",
			parent: "abe",
		});

		// Tracked is what lets the row keep showing work: an activity event for an
		// id we stopped reporting on would be dropped, and the row would sit empty.
		tree.activity({ agentId: "kid", getLatestActivity: () => ({ kind: "tool", name: "bash", args: "ls" }) });
		assert.equal(events.at(-1)?.op, "activity");
	});

	it("add carries trimmed model/thinking and omits blank values", () => {
		const { events, tree } = upChannel();
		tree.add({ ...kid, model: " anthropic/claude-sonnet-4 ", thinking: " high " }, "running");
		assert.deepEqual(events.at(-1), {
			op: "add",
			id: "kid",
			label: "scan",
			startedAt: 1,
			depth: 1,
			status: "running",
			parent: "abe",
			model: "anthropic/claude-sonnet-4",
			thinking: "high",
		});

		tree.add({ ...kid, agentId: "kid2", model: "   ", thinking: "" }, "running");
		const blank = events.at(-1);
		assert.ok(blank && blank.op === "add");
		assert.ok(!("model" in blank));
		assert.ok(!("thinking" in blank));
	});

	it("a wake reports running again, and the following activity still gets through", () => {
		const { events, tree } = upChannel();
		tree.add(kid, "idle");
		// registry.deliver → setStatus(running) → this
		tree.add(kid, "running");
		assert.deepEqual(
			events.map((e) => `${e.op}:${e.op === "add" ? e.status : ""}`),
			["add:idle", "add:running"],
		);
		tree.activity({ agentId: "kid", getLatestActivity: () => ({ kind: "text", text: "reading" }) });
		assert.equal(events.at(-1)?.op, "activity");
	});

	it("the same status twice is one fact, not two (completion then idle flip)", () => {
		const { events, tree } = upChannel();
		tree.add(kid, "idle");
		tree.add(kid, "idle");
		assert.equal(events.length, 1);
	});

	it("stopping still reports a removal, and nothing is tracked afterwards", () => {
		const { events, tree } = upChannel();
		tree.add(kid, "idle");
		tree.remove("kid", "stopped");
		assert.deepEqual(events.at(-1), { op: "remove", id: "kid", status: "stopped" });
		tree.activity({ agentId: "kid", getLatestActivity: () => ({ kind: "text", text: "late" }) });
		assert.equal(events.length, 2, "a removed id reports nothing more");
	});

	it("waking a resident agent goes through the registry seam, not around it", async () => {
		// The channel above is only half of it: the wake hop has no spawn closure
		// to report from, so `registry.deliver → setStatus → state.tree` is where it
		// has to happen. Driving the real registry (with the tree's `hasParent`
		// flipped, since a test process is a root) is what covers that wiring.
		const handlers = new Map<string, unknown[]>();
		extension({
			on: (event: string, handler: unknown): void => {
				handlers.set(event, [...(handlers.get(event) ?? []), handler]);
			},
			registerTool: (): void => {},
			registerMessageRenderer: (): void => {},
			sendMessage: (): void => {},
			getThinkingLevel: (): string => "off",
		} as never);
		const events: AgentTreeEvent[] = [];
		shared().ui = {
			setStatus: (_k: string, text: string | undefined): void => void events.push(JSON.parse(String(text))),
		};
		shared().tree = createTreeTelemetry(true, "abe");
		shared().registry.register(
			{
				agentId: "kid",
				label: "scan",
				// Deliberately not "now": an invented timestamp would be invisible in
				// the report until a row has to be built from it.
				startedAt: 1_000,
				model: "anthropic/claude-sonnet-4",
				thinking: "high",
				sendMessage: async () => true,
				stoppedByControl: false,
				stop: async () => {},
			},
			"idle",
		);

		await shared().registry.deliver("kid", "keep going");

		const wake = events.filter((e) => e.op === "add");
		assert.equal(wake.length, 1, "the wake is reported exactly once");
		assert.equal((wake[0] as { status?: string }).status, "running");
		// The report carries the agent's real start: the row above may have to
		// build itself from this event, and (0.0s) would be a lie.
		assert.equal((wake[0] as { startedAt?: number }).startedAt, 1_000);
		const wakeMeta = wake[0] as { model?: string; thinking?: string };
		assert.equal(wakeMeta.model, "anthropic/claude-sonnet-4");
		assert.equal(wakeMeta.thinking, "high");
	});

	it("a root session reports nothing upward (there is nobody above it)", () => {
		const handlers = new Map<string, unknown[]>();
		extension({
			on: (event: string, handler: unknown): void => {
				handlers.set(event, [...(handlers.get(event) ?? []), handler]);
			},
			registerTool: (): void => {},
			registerMessageRenderer: (): void => {},
			sendMessage: (): void => {},
			getThinkingLevel: (): string => "off",
		} as never);
		const events: AgentTreeEvent[] = [];
		shared().ui = {
			setStatus: (_k: string, text: string | undefined): void => void events.push(JSON.parse(String(text))),
		};
		const tree = createTreeTelemetry(false, "");
		tree.add(kid, "running");
		assert.deepEqual(events, []);
	});
});
