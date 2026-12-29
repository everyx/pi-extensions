import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import type { ToolRenderers } from "@earendil-works/pi-coding-agent";
import { Box, type Component } from "@earendil-works/pi-tui";
import { setCompactEnabled } from "@everyx/pi-ui/compact.js";
import { compactToolRenderer, isExportContext, type ToolRenderContext, wrapRenderers } from "../render.js";

afterEach(() => setCompactEnabled(false));

function makeTheme(code: string, seen?: string[]) {
	return new Proxy(
		{},
		{
			get:
				(_, key) =>
				(...args: string[]) => {
					if (key === "bg") seen?.push(String(args[0]));
					if (key === "fg" || key === "bg") return `\x1b[${code}m${args[1]}\x1b[0m`;
					if (key === "bold") return `\x1b[1m${args[0]}\x1b[0m`;
					if (key === "italic") return `\x1b[3m${args[0]}\x1b[0m`;
					return String(key);
				},
		},
	) as never;
}
const themeA = makeTheme("31");
const themeB = makeTheme("32");

function line(text: string): Component {
	return { render: () => [text], invalidate: () => {} } as Component;
}

interface CtxOpts {
	isPartial?: boolean;
	isError?: boolean;
	expanded?: boolean;
	outputPad?: number;
	showImages?: boolean;
	durationMs?: number;
	lastComponent?: Component;
	args?: Record<string, unknown>;
}

function makeCtx(state: Record<string, unknown>, opts: CtxOpts = {}): ToolRenderContext {
	const isPartial = opts.isPartial ?? false;
	return {
		args: opts.args ?? { path: "src/a.ts", command: "echo hi" },
		toolCallId: "call-1",
		invalidate: () => {},
		lastComponent: opts.lastComponent,
		state,
		cwd: "/tmp",
		executionStarted: true,
		argsComplete: true,
		isPartial,
		expanded: opts.expanded ?? false,
		showImages: opts.showImages ?? true,
		isError: opts.isError ?? false,
		durationMs: "durationMs" in opts ? opts.durationMs : isPartial ? undefined : 1200,
		outputPad: opts.outputPad ?? 1,
		keyText: () => "",
		keyHint: () => "",
	} as ToolRenderContext;
}

/** Fake default-shell base: call line + result line, expanded-aware. */
function fakeDefaultBase(seen?: { callLast: unknown[]; resultLast: unknown[]; calls: number; results: number }) {
	return {
		renderShell: undefined,
		renderCall: (args: { path: string }, _t: never, ctx: ToolRenderContext) => {
			if (seen) {
				seen.callLast.push(ctx.lastComponent);
				seen.calls++;
			}
			return line(`call ${args.path}${ctx.expanded ? " (expanded)" : ""}`);
		},
		renderResult: (
			result: { details?: { text?: string } },
			options: { expanded: boolean },
			_t: never,
			ctx: ToolRenderContext,
		) => {
			if (seen) {
				seen.resultLast.push(ctx.lastComponent);
				seen.results++;
			}
			return line(`result ${result.details?.text ?? "done"}${options.expanded ? " (expanded)" : ""}`);
		},
	} as unknown as ToolRenderers;
}

/** Fake self-shell base (edit-like): applies outputPad itself. */
function fakeSelfBase() {
	return {
		renderShell: "self",
		renderCall: (args: { path: string }, _t: never, ctx: ToolRenderContext) =>
			line(`${" ".repeat(ctx.outputPad)}edit ${args.path}`),
		renderResult: (result: { details?: { text?: string } }, _o: never, _t: never, ctx: ToolRenderContext) =>
			line(`${" ".repeat(ctx.outputPad)}edited ${result.details?.text ?? "ok"}`),
	} as unknown as ToolRenderers;
}

function renderCallOf(w: ToolRenderers) {
	assert.ok(w.renderCall, "renderCall present");
	return w.renderCall;
}

function renderResultOf(w: ToolRenderers) {
	assert.ok(w.renderResult, "renderResult present");
	return w.renderResult;
}

type BgKey = "toolPendingBg" | "toolErrorBg" | "toolSuccessBg";
function bgKey(ctx: { isPartial: boolean; isError: boolean }): BgKey {
	return ctx.isPartial ? "toolPendingBg" : ctx.isError ? "toolErrorBg" : "toolSuccessBg";
}

function defaultWithResult(base: ToolRenderers, ctxOpts: CtxOpts, theme: never, width: number): string[] {
	const state: Record<string, unknown> = {};
	const ctx = makeCtx(state, ctxOpts);
	const box = new Box(ctx.outputPad, 1, (t: string) =>
		(theme as never as { bg: (k: BgKey, s: string) => string }).bg(bgKey(ctx), t),
	);
	box.addChild(renderCallOf(base)(ctx.args as never, theme, ctx));
	box.addChild(
		renderResultOf(base)(
			{ content: [], details: { text: "done" } } as never,
			{ expanded: ctx.expanded, isPartial: ctx.isPartial },
			theme,
			ctx,
		),
	);
	return ["", ...box.render(width)];
}

/** pi self shell: [] when empty, else leading blank + container lines. */
function selfLines(components: Component[], width: number): string[] {
	const lines = components.flatMap((c) => [...c.render(width)]);
	return lines.length === 0 ? [] : ["", ...lines];
}

describe("isExportContext", () => {
	it("matches pi's HTML export context exactly", () => {
		assert.equal(isExportContext({ durationMs: undefined, showImages: false }), true);
		assert.equal(isExportContext({ durationMs: 5, showImages: false }), false);
		assert.equal(isExportContext({ durationMs: undefined, showImages: true }), false);
	});
});

describe("compact off: golden parity with the default shell", () => {
	it("default-shell fake matches across widths/themes/expanded/outputPad", () => {
		setCompactEnabled(false);
		for (const theme of [themeA, themeB]) {
			for (const width of [20, 40, 100]) {
				for (const expanded of [false, true]) {
					for (const outputPad of [0, 1, 2]) {
						const opts: CtxOpts = { isPartial: false, isError: false, expanded, outputPad };
						const expected = defaultWithResult(fakeDefaultBase(), opts, theme as never, width);
						const wrapped = wrapRenderers(fakeDefaultBase());
						assert.equal(wrapped.renderShell, "self");
						const state: Record<string, unknown> = {};
						const ctx = makeCtx(state, { ...opts, args: { path: "src/a.ts" } });
						const callC = renderCallOf(wrapped)(ctx.args as never, theme as never, ctx);
						const resultC = renderResultOf(wrapped)(
							{ content: [], details: { text: "done" } } as never,
							{ expanded, isPartial: false },
							theme as never,
							ctx,
						);
						assert.deepEqual(
							selfLines([callC, resultC], width),
							expected,
							`w=${width} exp=${expanded} pad=${outputPad}`,
						);
					}
				}
			}
		}
	});

	it("running (partial) matches the pending default shell", () => {
		setCompactEnabled(false);
		const seen: string[] = [];
		const theme = makeTheme("35", seen);
		const opts: CtxOpts = { isPartial: true, expanded: false, outputPad: 1 };
		const expectedState: Record<string, unknown> = {};
		const ectx = makeCtx(expectedState, { ...opts, args: { path: "src/a.ts" } });
		const ebox = new Box(1, 1, (t: string) =>
			(theme as never as { bg: (k: string, s: string) => string }).bg("toolPendingBg", t),
		);
		ebox.addChild(renderCallOf(fakeDefaultBase())(ectx.args as never, theme as never, ectx));
		const expected = ["", ...ebox.render(60)];

		const wrapped = wrapRenderers(fakeDefaultBase());
		const state: Record<string, unknown> = {};
		const ctx = makeCtx(state, { ...opts, args: { path: "src/a.ts" } });
		const callC = renderCallOf(wrapped)(ctx.args as never, theme as never, ctx);
		assert.deepEqual(selfLines([callC], 60), expected);
		assert.ok(seen.includes("toolPendingBg"), "pending bg used");
	});

	it("self-shell (edit) fake matches base directly", () => {
		setCompactEnabled(false);
		for (const outputPad of [0, 1, 2]) {
			const base = fakeSelfBase();
			const wrapped = wrapRenderers(base);
			assert.equal(wrapped.renderShell, "self");
			const state: Record<string, unknown> = {};
			const ctx = makeCtx(state, { outputPad, args: { path: "src/b.ts" } });
			const callC = renderCallOf(wrapped)(ctx.args as never, themeA as never, ctx);
			const resultC = renderResultOf(wrapped)(
				{ content: [], details: { text: "3 edits" } } as never,
				{ expanded: false, isPartial: false },
				themeA as never,
				ctx,
			);
			// Base directly:
			const bstate: Record<string, unknown> = {};
			const bctx = makeCtx(bstate, { outputPad, args: { path: "src/b.ts" } });
			const bcall = renderCallOf(base)(bctx.args as never, themeA as never, bctx);
			const bresult = renderResultOf(base)(
				{ content: [], details: { text: "3 edits" } } as never,
				{ expanded: false, isPartial: false },
				themeA as never,
				bctx,
			);
			assert.deepEqual(selfLines([callC, resultC], 60), selfLines([bcall, bresult], 60));
		}
	});
});

describe("compact on: visibility gate", () => {
	it("hides completed successful default tools at zero height (both slots)", () => {
		setCompactEnabled(true);
		const seen = { callLast: [] as unknown[], resultLast: [] as unknown[], calls: 0, results: 0 };
		const wrapped = wrapRenderers(fakeDefaultBase(seen));
		const state: Record<string, unknown> = {};
		const ctx = makeCtx(state, { isPartial: false, isError: false, expanded: false, args: { path: "src/a.ts" } });
		const callC = renderCallOf(wrapped)(ctx.args as never, themeA as never, ctx);
		const resultC = renderResultOf(wrapped)(
			{ content: [], details: { text: "done" } } as never,
			{ expanded: false, isPartial: false },
			themeA as never,
			ctx,
		);
		assert.deepEqual([...callC.render(80)], [], "call slot zero lines");
		assert.deepEqual([...resultC.render(80)], [], "result slot zero lines");
		assert.deepEqual(selfLines([callC, resultC], 80), [], "self-shell render is [] (zero height)");
		assert.equal(seen.calls, 1, "base call still invoked while hidden");
		assert.equal(seen.results, 1, "base result still invoked while hidden");
	});

	it("hides completed success regardless of expanded (Ctrl+O does not restore tools)", () => {
		setCompactEnabled(true);
		const wrapped = wrapRenderers(fakeDefaultBase());
		const state: Record<string, unknown> = {};
		const ctx = makeCtx(state, { isPartial: false, expanded: true, args: { path: "x" } });
		const callC = renderCallOf(wrapped)(ctx.args as never, themeA as never, ctx);
		assert.deepEqual([...callC.render(80)], []);
	});

	it("keeps running tools visible", () => {
		setCompactEnabled(true);
		const wrapped = wrapRenderers(fakeDefaultBase());
		const state: Record<string, unknown> = {};
		const ctx = makeCtx(state, { isPartial: true, durationMs: undefined, args: { path: "x" } });
		const callC = renderCallOf(wrapped)(ctx.args as never, themeA as never, ctx);
		assert.ok(selfLines([callC], 80).length > 0);
	});

	it("keeps failed tools visible in exact default style", () => {
		setCompactEnabled(true);
		const opts: CtxOpts = {
			isPartial: false,
			isError: true,
			expanded: false,
			outputPad: 1,
			args: { path: "src/a.ts" },
		};
		const expected = defaultWithResult(fakeDefaultBase(), opts, themeA as never, 60);
		const wrapped = wrapRenderers(fakeDefaultBase());
		const state: Record<string, unknown> = {};
		const ctx = makeCtx(state, opts);
		const callC = renderCallOf(wrapped)(ctx.args as never, themeA as never, ctx);
		const resultC = renderResultOf(wrapped)(
			{ content: [], details: { text: "done" } } as never,
			{ expanded: false, isPartial: false },
			themeA as never,
			ctx,
		);
		assert.deepEqual(selfLines([callC, resultC], 60), expected);
	});

	it("hides completed successful self-shell tools, keeps errors visible", () => {
		setCompactEnabled(true);
		const wrapped = wrapRenderers(fakeSelfBase());
		const state: Record<string, unknown> = {};
		const ok = makeCtx(state, { isPartial: false, isError: false, args: { path: "b.ts" } });
		assert.deepEqual([...renderCallOf(wrapped)(ok.args as never, themeA as never, ok).render(80)], []);
		const state2: Record<string, unknown> = {};
		const err = makeCtx(state2, { isPartial: false, isError: true, args: { path: "b.ts" } });
		assert.ok([...renderCallOf(wrapped)(err.args as never, themeA as never, err).render(80)].length > 0);
	});
});

describe("export heuristic bypass", () => {
	it("returns base call/result components unchanged under the export context", () => {
		setCompactEnabled(true);
		const base = fakeDefaultBase();
		const wrapped = wrapRenderers(base);
		const state: Record<string, unknown> = {};
		const ctx = makeCtx(state, {
			isPartial: false,
			isError: false,
			durationMs: undefined,
			showImages: false,
			args: { path: "src/a.ts" },
		});
		const callC = renderCallOf(wrapped)(ctx.args as never, themeA as never, ctx);
		assert.deepEqual([...callC.render(80)], ["call src/a.ts"], "base call, not the Box, not hidden");
		const resultC = renderResultOf(wrapped)(
			{ content: [], details: { text: "done" } } as never,
			{ expanded: false, isPartial: false },
			themeA as never,
			ctx,
		);
		assert.deepEqual([...resultC.render(80)], ["result done"], "base result directly");
	});
});

describe("resolver + lastComponent threading", () => {
	it("threads stored base components back as lastComponent per slot", () => {
		setCompactEnabled(false);
		const seen = { callLast: [] as unknown[], resultLast: [] as unknown[], calls: 0, results: 0 };
		const wrapped = wrapRenderers(fakeDefaultBase(seen));
		const state: Record<string, unknown> = {};
		const ctx1 = makeCtx(state, { args: { path: "x" } });
		renderCallOf(wrapped)(ctx1.args as never, themeA as never, ctx1);
		const ctx2 = makeCtx(state, { args: { path: "x" } });
		const second = renderCallOf(wrapped)(ctx2.args as never, themeA as never, ctx2);
		assert.equal(seen.callLast[0], undefined);
		assert.ok(seen.callLast[1], "second call receives stored base call component");
		assert.ok(second, "box returned");
		const rctx = makeCtx(state, { args: { path: "x" } });
		renderResultOf(wrapped)(
			{ content: [], details: {} } as never,
			{ expanded: false, isPartial: false },
			themeA as never,
			rctx,
		);
		const rctx2 = makeCtx(state, { args: { path: "x" } });
		renderResultOf(wrapped)(
			{ content: [], details: {} } as never,
			{ expanded: false, isPartial: false },
			themeA as never,
			rctx2,
		);
		assert.equal(seen.resultLast[0], undefined);
		assert.ok(seen.resultLast[1], "second result receives stored base result component");
	});

	it("unknown tools pass through next() untouched (same object)", () => {
		const base = fakeDefaultBase();
		assert.equal(
			compactToolRenderer("mystery_tool", () => base),
			base,
		);
	});

	it("recognized tool whose base lacks a renderer returns base unchanged", () => {
		const partial = { renderCall: () => line("x") } as unknown as ToolRenderers;
		assert.equal(
			compactToolRenderer("read", () => partial),
			partial,
		);
		const partial2 = { renderResult: () => line("y") } as unknown as ToolRenderers;
		assert.equal(
			compactToolRenderer("edit", () => partial2),
			partial2,
		);
	});

	it("recognized tool with no base returns undefined", () => {
		assert.equal(
			compactToolRenderer("bash", () => undefined),
			undefined,
		);
	});

	it("every recognized tool gets a self-shell wrapper", () => {
		for (const name of ["read", "bash", "edit", "agent_spawn", "web_fetch"]) {
			const w = compactToolRenderer(name, () => fakeDefaultBase());
			assert.equal(w?.renderShell, "self", name);
			assert.ok(w?.renderCall && w?.renderResult, name);
		}
	});
});

describe("toggle flips pre-rendered rows via invalidate", () => {
	it("simulate ToolExecutionComponent.invalidate() re-running renderers", () => {
		// Minimal stand-in for pi's ToolExecutionComponent self-shell path:
		// invalidate() -> updateDisplay() -> renderCall + renderResult.
		const seen = { callLast: [] as unknown[], resultLast: [] as unknown[], calls: 0, results: 0 };
		const wrapped = wrapRenderers(fakeDefaultBase(seen));
		const state: Record<string, unknown> = {};
		let expanded = false;
		let callC: Component | undefined;
		let resultC: Component | undefined;
		const updateDisplay = () => {
			const ctx = makeCtx(state, { isPartial: false, isError: false, expanded, args: { path: "src/a.ts" } });
			ctx.lastComponent = callC;
			callC = renderCallOf(wrapped)(ctx.args as never, themeA as never, ctx);
			const rctx = makeCtx(state, { isPartial: false, isError: false, expanded, args: { path: "src/a.ts" } });
			rctx.lastComponent = resultC;
			resultC = renderResultOf(wrapped)(
				{ content: [], details: { text: "done" } } as never,
				{ expanded, isPartial: false },
				themeA as never,
				rctx,
			);
		};
		const render = (w: number) => selfLines([callC as Component, resultC as Component], w);

		setCompactEnabled(false);
		updateDisplay();
		const before = render(80);
		assert.ok(before.length > 0, "visible when compact off");

		setCompactEnabled(true);
		updateDisplay(); // invalidate()
		assert.deepEqual(render(80), [], "hidden after toggle-on invalidate");
		assert.ok(seen.calls >= 2 && seen.results >= 2, "base still invoked while hidden");

		setCompactEnabled(false);
		updateDisplay();
		assert.deepEqual(render(80), before, "toggling off restores the full card");

		expanded = true;
		updateDisplay();
		assert.ok(render(80).length > 0, "expanded honored while compact off");
	});
});
