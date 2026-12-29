import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { getCompactEnabled, setCompactEnabled } from "@everyx/pi-ui/compact.js";
import extension from "../index.js";

afterEach(() => setCompactEnabled(false));

const ANSI_RE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");

const theme = new Proxy(
	{},
	{
		get:
			(_, key) =>
			(...args: string[]) =>
				key === "fg" || key === "bg"
					? `\x1b[31m${args[1]}\x1b[0m`
					: key === "bold"
						? `\x1b[1m${args[0]}\x1b[0m`
						: String(key),
	},
) as never;

interface FakeTui {
	invalidateCount: number;
	requestRenderCount: number;
	invalidate(): void;
	requestRender(): void;
}

function fakeTui(): FakeTui {
	return {
		invalidateCount: 0,
		requestRenderCount: 0,
		invalidate() {
			this.invalidateCount++;
		},
		requestRender() {
			this.requestRenderCount++;
		},
	};
}

function makeCtx(opts: { mode?: string; branch?: unknown[] } = {}) {
	const widgets = new Map<string, { factory: unknown; options: unknown }>();
	const notifications: string[] = [];
	const tui = fakeTui();
	const ctx = {
		mode: opts.mode ?? "tui",
		ui: {
			theme,
			notify: (m: string) => notifications.push(m),
			setWidget: (key: string, content: unknown, options?: unknown) => {
				widgets.set(key, { factory: content, options });
			},
		},
		sessionManager: { getBranch: () => opts.branch ?? [] },
	};
	return { ctx: ctx as never, widgets, notifications, tui };
}

function must<T>(v: T | undefined, label: string): T {
	assert.ok(v, label);
	return v;
}

function makePi() {
	const handlers = new Map<string, Array<(e: never, ctx: never) => void>>();
	const resolvers: Array<(n: string, next: () => never) => never> = [];
	const shortcuts = new Map<string, { handler: (ctx: never) => void }>();
	const commands = new Map<string, { handler: (a: string, ctx: never) => Promise<void> }>();
	const pi = {
		on: (ev: string, h: never) => {
			handlers.set(ev, [...(handlers.get(ev) ?? []), h]);
		},
		registerToolRenderer: (r: never) => resolvers.push(r),
		registerShortcut: (k: string, o: never) => shortcuts.set(k, o),
		registerCommand: (n: string, o: never) => commands.set(n, o),
	};
	return { pi: pi as never, handlers, resolvers, shortcuts, commands };
}

function emit(handlers: Map<string, Array<(e: never, ctx: never) => void>>, ev: string, e: unknown, ctx: unknown) {
	for (const h of handlers.get(ev) ?? []) h(e as never, ctx as never);
}

function dockLines(widgets: Map<string, { factory: unknown }>, tui: unknown): string[] {
	const w = widgets.get("pi-compact-dock");
	if (!w || typeof w.factory !== "function") return [];
	const comp = (w.factory as (t: unknown, th: unknown) => { render(w: number): string[] })(tui, theme);
	return [...comp.render(80)];
}

const branchWithRead = [
	{
		type: "message",
		message: {
			role: "assistant",
			content: [{ type: "toolCall", id: "c1", name: "read", arguments: { path: "a.ts" } }],
		},
	},
	{
		type: "message",
		message: {
			role: "toolResult",
			toolCallId: "c1",
			toolName: "read",
			content: [],
			details: {},
			isError: false,
			durationMs: 1000,
		},
	},
];

describe("registration", () => {
	it("registers shortcut ctrl+alt+o, command compact-mode, and a tool renderer resolver", () => {
		const { pi, resolvers, shortcuts, commands } = makePi();
		extension(pi);
		assert.ok(shortcuts.has("ctrl+alt+o"), [...shortcuts.keys()].join(","));
		assert.ok(commands.has("compact-mode"));
		assert.ok(!commands.has("compact"), "must not shadow built-in /compact");
		assert.equal(resolvers.length, 1);
	});
});

describe("session_start reset + runtime widget", () => {
	it("resets compact off, clears dock, captures TUI ref via zero-line belowEditor widget", () => {
		const { pi, handlers } = makePi();
		extension(pi);
		setCompactEnabled(true);
		const { ctx, widgets, tui } = makeCtx();
		emit(handlers, "session_start", { type: "session_start", reason: "startup" }, ctx);
		assert.equal(getCompactEnabled(), false, "authoritative reset");
		const runtime = widgets.get("pi-compact-runtime");
		assert.ok(runtime, "runtime widget registered");
		assert.deepEqual((runtime.options as { placement?: string }).placement, "belowEditor");
		assert.equal(typeof runtime.factory, "function");
		const comp = (runtime.factory as (t: unknown, th: unknown) => { render(w: number): string[]; dispose(): void })(
			tui,
			theme,
		);
		assert.deepEqual(comp.render(80), [], "runtime widget renders zero rows");
		// Dock cleared at reset.
		assert.deepEqual(dockLines(widgets, tui), []);
		comp.dispose();
	});
});

describe("toggle (shortcut + command)", () => {
	it("shortcut toggles on: rebuilds dock from branch, invalidates + requests render, notifies", async () => {
		const { pi, handlers, shortcuts } = makePi();
		extension(pi);
		const { ctx, widgets, notifications, tui } = makeCtx({ branch: branchWithRead });
		emit(handlers, "session_start", { type: "session_start", reason: "startup" }, ctx);
		// Capture tui via runtime factory.
		const runtime = widgets.get("pi-compact-runtime");
		assert.ok(runtime);
		(runtime.factory as (t: unknown, th: unknown) => unknown)(tui, theme);

		must(shortcuts.get("ctrl+alt+o"), "shortcut").handler(ctx);
		assert.equal(getCompactEnabled(), true);
		const lines = dockLines(widgets, tui).map((l) => l.replace(ANSI_RE, ""));
		assert.ok(
			lines.some((l) => l.includes("read") && l.includes("a.ts")),
			lines.join("\n"),
		);
		assert.ok(tui.invalidateCount >= 1, "tui.invalidate() called (walks roots)");
		assert.ok(tui.requestRenderCount >= 1, "tui.requestRender() called");
		assert.ok(notifications.includes("Tool output: compact"), notifications.join(","));

		must(shortcuts.get("ctrl+alt+o"), "shortcut").handler(ctx);
		assert.equal(getCompactEnabled(), false);
		assert.deepEqual(dockLines(widgets, tui), [], "dock hidden when off");
		assert.ok(notifications.includes("Tool output: normal"));
	});

	it("command toggles the same way", async () => {
		const { pi, handlers, commands } = makePi();
		extension(pi);
		const { ctx } = makeCtx();
		emit(handlers, "session_start", { type: "session_start", reason: "startup" }, ctx);
		await must(commands.get("compact-mode"), "command").handler("", ctx);
		assert.equal(getCompactEnabled(), true);
		await must(commands.get("compact-mode"), "command").handler("", ctx);
		assert.equal(getCompactEnabled(), false);
	});

	it("is a no-op outside TUI mode", () => {
		const { pi, handlers, shortcuts } = makePi();
		extension(pi);
		setCompactEnabled(false);
		const { ctx, widgets } = makeCtx({ mode: "rpc" });
		emit(handlers, "session_start", { type: "session_start", reason: "startup" }, ctx);
		assert.ok(!widgets.has("pi-compact-runtime"), "no runtime widget in rpc");
		must(shortcuts.get("ctrl+alt+o"), "shortcut").handler(ctx);
		assert.equal(getCompactEnabled(), false, "no RPC side effects");
	});
});

describe("live capture + session_tree", () => {
	it("records args before toggle-on so completion lands in dock; dedupes; skips nested/error/unknown", () => {
		const { pi, handlers, shortcuts } = makePi();
		extension(pi);
		const { ctx, widgets, tui } = makeCtx();
		emit(handlers, "session_start", { type: "session_start", reason: "startup" }, ctx);
		const runtime = widgets.get("pi-compact-runtime");
		assert.ok(runtime);
		(runtime.factory as (t: unknown, th: unknown) => unknown)(tui, theme);

		// Tool starts while compact OFF.
		emit(
			handlers,
			"tool_execution_start",
			{ type: "tool_execution_start", toolCallId: "live1", toolName: "bash", args: { command: "make test" } },
			ctx,
		);
		// Nested + unknown starts are ignored.
		emit(
			handlers,
			"tool_execution_start",
			{
				type: "tool_execution_start",
				toolCallId: "n1",
				toolName: "read",
				args: { path: "nested.ts" },
				parentToolCallId: "p",
			},
			ctx,
		);
		emit(
			handlers,
			"tool_execution_start",
			{ type: "tool_execution_start", toolCallId: "u1", toolName: "mystery", args: {} },
			ctx,
		);

		must(shortcuts.get("ctrl+alt+o"), "shortcut").handler(ctx);
		// Branch is empty in this fake, so dock is empty until live completion.
		assert.deepEqual(dockLines(widgets, tui), []);

		emit(
			handlers,
			"tool_execution_end",
			{
				type: "tool_execution_end",
				toolCallId: "live1",
				toolName: "bash",
				result: { details: {} },
				isError: false,
				durationMs: 2000,
			},
			ctx,
		);
		let lines = dockLines(widgets, tui).map((l) => l.replace(ANSI_RE, ""));
		assert.ok(
			lines.some((l) => l.includes("make test") && l.includes("2.0s")),
			lines.join("\n"),
		);

		// Duplicate end: deduped.
		emit(
			handlers,
			"tool_execution_end",
			{
				type: "tool_execution_end",
				toolCallId: "live1",
				toolName: "bash",
				result: { details: {} },
				isError: false,
				durationMs: 2000,
			},
			ctx,
		);
		lines = dockLines(widgets, tui).map((l) => l.replace(ANSI_RE, ""));
		assert.equal(lines.length, 1);

		// Nested completion, error completion, unknown: none enter.
		emit(
			handlers,
			"tool_execution_start",
			{ type: "tool_execution_start", toolCallId: "e1", toolName: "read", args: { path: "err.ts" } },
			ctx,
		);
		emit(
			handlers,
			"tool_execution_end",
			{
				type: "tool_execution_end",
				toolCallId: "e1",
				toolName: "read",
				result: { details: {} },
				isError: true,
				durationMs: 10,
			},
			ctx,
		);
		emit(
			handlers,
			"tool_execution_end",
			{
				type: "tool_execution_end",
				toolCallId: "n1",
				toolName: "read",
				result: { details: {} },
				isError: false,
				parentToolCallId: "p",
			},
			ctx,
		);
		emit(
			handlers,
			"tool_execution_end",
			{ type: "tool_execution_end", toolCallId: "u1", toolName: "mystery", result: { details: {} }, isError: false },
			ctx,
		);
		lines = dockLines(widgets, tui).map((l) => l.replace(ANSI_RE, ""));
		assert.equal(lines.length, 1, lines.join("\n"));
	});

	it("session_tree rebuilds the dock from the new branch while compact is on", () => {
		const { pi, handlers, shortcuts } = makePi();
		extension(pi);
		const first = makeCtx({ branch: [] });
		emit(handlers, "session_start", { type: "session_start", reason: "startup" }, first.ctx);
		must(shortcuts.get("ctrl+alt+o"), "shortcut").handler(first.ctx);
		const second = makeCtx({ branch: branchWithRead });
		emit(handlers, "session_tree", { type: "session_tree", newLeafId: "x", oldLeafId: null }, second.ctx);
		const lines = dockLines(second.widgets, second.tui).map((l) => l.replace(ANSI_RE, ""));
		assert.ok(
			lines.some((l) => l.includes("a.ts")),
			lines.join("\n"),
		);
		for (const l of lines) assert.ok(visibleWidth(l) <= 80);
	});

	it("dispose of the runtime widget clears the TUI ref (no stale invalidate)", () => {
		const { pi, handlers, shortcuts } = makePi();
		extension(pi);
		const { ctx, widgets, tui } = makeCtx();
		emit(handlers, "session_start", { type: "session_start", reason: "startup" }, ctx);
		const comp = (
			must(widgets.get("pi-compact-runtime"), "runtime widget").factory as (
				t: unknown,
				th: unknown,
			) => { dispose(): void }
		)(tui, theme);
		comp.dispose();
		const before = tui.invalidateCount;
		must(shortcuts.get("ctrl+alt+o"), "shortcut").handler(ctx);
		assert.equal(tui.invalidateCount, before, "no invalidate through a disposed ref");
		assert.equal(getCompactEnabled(), true, "toggle itself still works");
	});
});
