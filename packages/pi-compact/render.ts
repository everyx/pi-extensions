/**
 * pi-compact — tool renderer wrapper.
 *
 * Wraps a recognized tool's base renderers (via `registerToolRenderer`)
 * without changing what the tool draws while visible:
 *
 * - Default-shell tools: the framework shell is replaced with
 *   `renderShell: "self"`, and the wrapper reproduces pi's default shell
 *   exactly — ONE Box(outputPad, 1, bg) containing the base call component
 *   plus the latest base result component. The result slot returns a
 *   zero-line component and mutates that same Box, so what renders is
 *   byte-identical to the default shell (ToolExecutionComponent's own
 *   self-shell render adds the same leading blank line its Spacer adds
 *   for the default shell).
 * - Self-shell tools (`edit`): no Box — the wrapper only gates visibility
 *   and returns the base components directly.
 * - Hidden (compact on, completed, successful): both slots return a
 *   zero-line component, so the self-shell render is `[]` — zero height,
 *   zero blank lines. Base renderers still run and their components are
 *   still stored (threaded back in as `lastComponent`), so toggling
 *   compact off restores the full card.
 * - HTML export: the export context (durationMs undefined + showImages
 *   false, matching pi's createToolHtmlRenderer) bypasses compact, the
 *   Box and the gate entirely — exported HTML never loses results. A TUI
 *   context that happens to match (images disabled, still running) just
 *   degrades to visible.
 */

import type { KeybindingHints, Theme, ToolRenderers } from "@earendil-works/pi-coding-agent";
import { Box, type Component } from "@earendil-works/pi-tui";

/** Structural ToolRenderContext (pi does not export the interface). */
export interface ToolRenderContext extends KeybindingHints {
	args: unknown;
	toolCallId: string;
	invalidate: () => void;
	lastComponent: Component | undefined;
	state: Record<string, unknown>;
	cwd: string;
	executionStarted: boolean;
	argsComplete: boolean;
	isPartial: boolean;
	expanded: boolean;
	showImages: boolean;
	isError: boolean;
	durationMs: number | undefined;
	outputPad: number;
}

import { getCompactEnabled } from "@everyx/pi-ui/compact.js";
import { RECOGNIZED_TOOLS } from "./summary.js";

const BASE_CALL = Symbol.for("@everyx/pi-compact:baseCall");
const BASE_RESULT = Symbol.for("@everyx/pi-compact:baseResult");
const BOX = Symbol.for("@everyx/pi-compact:box");

type BgKey = "toolPendingBg" | "toolErrorBg" | "toolSuccessBg";

function bgKeyFor(context: { isPartial: boolean; isError: boolean }): BgKey {
	if (context.isPartial) return "toolPendingBg";
	if (context.isError) return "toolErrorBg";
	return "toolSuccessBg";
}

/** HTML-export heuristic: pi's createToolHtmlRenderer passes exactly this. */
export function isExportContext(context: { durationMs?: number; showImages?: boolean }): boolean {
	return context.durationMs === undefined && context.showImages === false;
}

function shouldHide(context: ToolRenderContext): boolean {
	return getCompactEnabled() && !isExportContext(context) && !context.isPartial && !context.isError;
}

/** Zero-line component: renders nothing, invalidates to nothing. */
export function emptyComponent(): Component {
	return {
		render: () => [],
		invalidate: () => {},
	} as Component;
}

interface StateRec {
	[BASE_CALL]?: Component;
	[BASE_RESULT]?: Component;
	[BOX]?: Box;
}

function stateOf(context: ToolRenderContext): StateRec {
	return context.state as StateRec;
}

/** Rebuild the shared default-shell Box's children from the stored base components. */
function syncBox(box: Box, st: StateRec, context: ToolRenderContext, theme: Theme): void {
	const bg = bgKeyFor(context);
	box.setBgFn((text: string) => theme.bg(bg, text));
	if (typeof box.setPaddingX === "function") box.setPaddingX(context.outputPad);
	box.clear();
	if (st[BASE_CALL]) box.addChild(st[BASE_CALL]);
	if (st[BASE_RESULT]) box.addChild(st[BASE_RESULT]);
}

function getBox(st: StateRec, context: ToolRenderContext, theme: Theme): Box {
	let box = st[BOX];
	if (!box) {
		const bg = bgKeyFor(context);
		box = new Box(context.outputPad, 1, (text: string) => theme.bg(bg, text));
		st[BOX] = box;
	}
	return box;
}

/**
 * Build the wrapper renderers for one recognized tool, or return the base
 * unchanged when the base lacks either renderer.
 */
export function wrapRenderers(base: ToolRenderers): ToolRenderers {
	if (!base.renderCall || !base.renderResult) return base;
	const baseCall = base.renderCall;
	const baseResult = base.renderResult;
	const baseRenderResult = baseResult;
	const isSelf = base.renderShell === "self";

	const renderCall: NonNullable<ToolRenderers["renderCall"]> = (args, theme, context) => {
		const st = stateOf(context);
		const component = baseCall(args, theme, { ...context, lastComponent: st[BASE_CALL] });
		st[BASE_CALL] = component;
		if (isExportContext(context)) return component;
		if (isSelf) {
			return shouldHide(context) ? emptyComponent() : component;
		}
		const box = getBox(st, context, theme);
		syncBox(box, st, context, theme);
		return shouldHide(context) ? emptyComponent() : box;
	};

	const renderResult: NonNullable<ToolRenderers["renderResult"]> = (result, options, theme, context) => {
		const st = stateOf(context);
		const component = baseRenderResult(result, options, theme, { ...context, lastComponent: st[BASE_RESULT] });
		st[BASE_RESULT] = component;
		if (isExportContext(context)) return component;
		if (isSelf) {
			return shouldHide(context) ? emptyComponent() : component;
		}
		// Keep the shared Box current; the result slot itself draws nothing
		// (the Box, returned from the call slot, carries call + result).
		if (st[BOX]) syncBox(st[BOX] as Box, st, context, theme);
		return emptyComponent();
	};

	return { renderShell: "self", renderCall, renderResult };
}

/**
 * The `registerToolRenderer` resolver: unknown tools pass through
 * untouched; recognized tools get the wrapper (or the base unchanged when
 * the base lacks a renderer).
 */
export function compactToolRenderer(
	toolName: string,
	next: () => ToolRenderers | undefined,
): ToolRenderers | undefined {
	if (!RECOGNIZED_TOOLS.has(toolName)) return next();
	const base = next();
	if (!base) return base;
	return wrapRenderers(base);
}
