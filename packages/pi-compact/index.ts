/**
 * pi-compact — compact tool output for the pi TUI.
 *
 * Toggle: `ctrl+alt+o` or `/compact-mode` (NOT `/compact` — that is pi's
 * built-in context-compaction command). Default OFF; every `session_start`
 * resets to normal (covers startup / reload / new / resume / fork). No
 * settings or session persistence. TUI only — non-TUI modes see no effects.
 *
 * Compact ON:
 * - Running tools and failed tools stay in the transcript in pi's exact
 *   default style (base expanded honored).
 * - Completed successful recognized tools hide in the transcript at zero
 *   height and reappear as single-line rows in a dock widget above the
 *   editor (`pi-compact-dock`, latest 5 + overflow line).
 * - pi-subagent's message cards compact through the shared pi-ui flag.
 *
 * Toggle re-render: a zero-line runtime widget below the editor captures
 * the TUI ref on `session_start`. Toggling calls `tui.invalidate()` +
 * `tui.requestRender()` — TUI.invalidate walks every root component, and
 * ToolExecutionComponent.invalidate() / CustomMessageComponent.invalidate()
 * re-run their renderers, so pre-existing rows and messages flip in place.
 * Dock updates only `requestRender()`.
 */

import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import type { KeyId, TUI } from "@earendil-works/pi-tui";
import { getCompactEnabled, setCompactEnabled } from "@everyx/pi-ui/compact.js";
import { compactToolRenderer } from "./render.js";
import { type DockEntry, entriesFromBranch, RECOGNIZED_TOOLS, renderDockEntries, summarizeTool } from "./summary.js";

const DOCK_WIDGET_KEY = "pi-compact-dock";
const RUNTIME_WIDGET_KEY = "pi-compact-runtime";

interface TuiRef {
	invalidate(): void;
	requestRender(): void;
}

/** Extension entry: register the renderer wrapper, toggle, dock and live capture. */
export default function (pi: ExtensionAPI) {
	let tuiRef: TuiRef | null = null;
	let uiRef: ExtensionContext["ui"] | null = null;
	let entries: DockEntry[] = [];
	let dockIds = new Set<string>();
	const liveArgs = new Map<string, { toolName: string; args: unknown }>();

	const refreshDockWidget = (): void => {
		if (!uiRef) return;
		if (getCompactEnabled() && entries.length > 0) {
			const ui = uiRef;
			ui.setWidget(
				DOCK_WIDGET_KEY,
				(_tui: TUI, theme: Theme) => ({
					render: (width: number) => renderDockEntries(entries, theme, width),
					invalidate: () => {},
					dispose: () => {},
				}),
				{ placement: "aboveEditor" },
			);
		} else {
			uiRef.setWidget(DOCK_WIDGET_KEY, undefined);
		}
		tuiRef?.requestRender();
	};

	const rebuildFromBranch = (ctx: ExtensionContext): void => {
		entries = entriesFromBranch(ctx.sessionManager.getBranch());
		dockIds = new Set(entries.flatMap((e) => (e.toolCallId ? [e.toolCallId] : [])));
	};

	const toggle = (ctx: ExtensionContext): void => {
		if (ctx.mode !== "tui") return;
		uiRef = ctx.ui;
		const enabled = !getCompactEnabled();
		setCompactEnabled(enabled);
		if (enabled) {
			rebuildFromBranch(ctx);
		} else {
			entries = [];
			dockIds.clear();
		}
		refreshDockWidget();
		tuiRef?.invalidate();
		tuiRef?.requestRender();
		ctx.ui.notify?.(enabled ? "Tool output: compact" : "Tool output: normal");
	};

	// Tool cards: wrap recognized tools' renderers; unknown tools untouched.
	pi.registerToolRenderer(compactToolRenderer);

	pi.registerShortcut("ctrl+alt+o" as KeyId, {
		description: "Toggle compact tool output",
		handler: (ctx) => toggle(ctx),
	});

	pi.registerCommand("compact-mode", {
		description: "Toggle compact tool output",
		handler: async (_args, ctx) => {
			toggle(ctx);
		},
	});

	// session_start is the authoritative reset: normal mode, empty dock,
	// fresh refs — for startup, reload, new, resume and fork alike.
	pi.on("session_start", (_event, ctx) => {
		setCompactEnabled(false);
		entries = [];
		dockIds.clear();
		liveArgs.clear();
		tuiRef = null;
		uiRef = null;
		if (ctx.mode !== "tui") return;
		uiRef = ctx.ui;
		ctx.ui.setWidget(
			RUNTIME_WIDGET_KEY,
			(tui) => {
				tuiRef = tui as unknown as TuiRef;
				return {
					render: () => [],
					invalidate: () => {},
					dispose: () => {
						if (tuiRef === (tui as unknown)) tuiRef = null;
					},
				};
			},
			{ placement: "belowEditor" },
		);
		refreshDockWidget();
	});

	pi.on("session_tree", (_event, ctx) => {
		if (ctx.mode === "tui") uiRef = ctx.ui;
		if (!getCompactEnabled()) {
			entries = [];
			dockIds.clear();
			return;
		}
		rebuildFromBranch(ctx);
		refreshDockWidget();
	});

	pi.on("session_shutdown", () => {
		tuiRef = null;
		uiRef = null;
	});

	// Live capture: args are recorded for every recognized top-level tool
	// start (even while compact is off), so a tool that started before
	// toggle-on still completes into the dock. Nested calls never enter.
	pi.on("tool_execution_start", (event) => {
		if (event.parentToolCallId) return;
		if (!RECOGNIZED_TOOLS.has(event.toolName)) return;
		liveArgs.set(event.toolCallId, { toolName: event.toolName, args: event.args });
	});

	pi.on("tool_execution_end", (event, ctx) => {
		if (event.parentToolCallId) return;
		if (!RECOGNIZED_TOOLS.has(event.toolName)) return;
		const started = liveArgs.get(event.toolCallId);
		liveArgs.delete(event.toolCallId);
		if (event.isError) return;
		if (!getCompactEnabled()) return;
		if (dockIds.has(event.toolCallId)) return;
		if (ctx.mode === "tui") uiRef = ctx.ui;
		const entry = summarizeTool(
			event.toolName,
			started?.args,
			{ details: (event.result as { details?: unknown } | undefined)?.details },
			event.durationMs,
		);
		entry.toolCallId = event.toolCallId;
		dockIds.add(event.toolCallId);
		entries = [...entries, entry];
		refreshDockWidget();
	});
}
