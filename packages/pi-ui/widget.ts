/**
 * pi-ui — StatusWidget: a foreground indicator for background work.
 *
 * Data-driven: consumers add pure-data items (id/title/status/rows); the
 * widget renders everything (spinner, elapsed, row styling). No render
 * functions cross the API — like the card view layer, status drives the
 * icon and colors.
 *
 * Rows use the same "activity line" style vocabulary as the card body
 * (thinking/tool/text) so one model renders on both surfaces.
 */

import type { ExtensionUIContext, Theme } from "@earendil-works/pi-coding-agent";
import { styleRow as cardStyleRow, type StyledRow } from "./card.js";
import { formatDuration, SPINNER_TICK_MS, Spinner } from "./spinner.js";
import { type TickerHandle, ticker } from "./ticker.js";
import { fitMetaRow, normalizeMeta, structRow } from "./width.js";

const WIDGET_KEY = "pi-ui-status";
// 3 columns: ` ⠋ ` — content aligns with the @name title start (1 + glyph 1 + space).
export const EXCERPT_INDENT = "   ";

export type WidgetStatus = "queued" | "running" | "idle" | "stopped" | "done" | "failed";

/** How a tracked item ended — feeds the lifetime progress meta (`done n/total …`). */
export type WidgetResult = "done" | "failed" | "stopped";

/** Counts behind the shared counter vocabulary (lifetime progress meta). */
export interface CounterCounts {
	done: number;
	total: number;
	running?: number;
	queued?: number;
	idle?: number;
	failed?: number;
	stopped?: number;
}

/** One segment of the counter vocabulary. `tone` marks the segment the
 *  consumer renders in the error color (abnormal end: failed). */
export interface CounterPart {
	text: string;
	tone: "normal" | "error";
}

/** The shared counter vocabulary (`done n/total · n running · …`) — the
 *  widget title and the card nested-subtree meta must speak the same words
 *  (pi-subagent SPEC: 显示面统一规则). Consumers render tone per surface
 *  (widget colors failed; the card meta stays dim). */
export function counterParts(c: CounterCounts): CounterPart[] {
	const parts: CounterPart[] = [{ text: `done ${c.done}/${c.total}`, tone: "normal" }];
	if (c.running) parts.push({ text: `${c.running} running`, tone: "normal" });
	// After running: a queue is the next thing a glance needs (a full pool is why
	// nothing else is moving), and a waiting row is alive — not "not yet started"
	// in the sense idle means.
	if (c.queued) parts.push({ text: `${c.queued} queued`, tone: "normal" });
	if (c.idle) parts.push({ text: `${c.idle} idle`, tone: "normal" });
	if (c.failed) parts.push({ text: `${c.failed} failed`, tone: "error" });
	if (c.stopped) parts.push({ text: `${c.stopped} stopped`, tone: "normal" });
	return parts;
}

/** Map a terminal widget status to the result it implies (tick cleanup).
 *  `queued` and `idle` are not terminal: a waiting row is alive (it just has
 *  no work yet), and a resident one stays addressable. */
function statusToResult(status: WidgetStatus): WidgetResult | undefined {
	if (status === "done") return "done";
	if (status === "failed") return "failed";
	if (status === "stopped") return "stopped";
	return undefined;
}

/** One activity line in the widget (same style vocabulary as card rows). */
export interface WidgetRow {
	style: "thinking" | "tool" | "text";
	content: string;
}

/** Pure data for one widget row — consumers never touch theme/colors. */
export interface WidgetItem {
	id: string;
	title: string;
	startedAt: number;
	status: WidgetStatus;
	/** Latest activity rows (structured, not pre-formatted). */
	rows?: WidgetRow[];
	/** Muted identity meta segments, joined with `·` inside the title-line
	 *  parenthesized group before the live state (card Header.meta vocabulary). */
	meta?: string[];
	/** Nesting depth (0 = top level): 2 spaces of indent per level. Nested
	 *  entries come from tree telemetry (a sub-agent's own spawns) — same
	 *  row format, deeper indent. */
	indent?: number;
}

interface WidgetRender {
	render(width: number): string[];
	invalidate(): void;
}

/** Render one item's status line + activity rows (colors live here).
 *  `width` is the terminal width pi passes at render time. Both the title
 *  line and activity rows go through structRow (width.ts) — the single
 *  width-safety exit — so no emitted line can exceed the terminal. */
export function renderWidgetItemLine(item: WidgetItem, theme: Theme, spinner: Spinner, width = 80): string[] {
	let status: string;
	let statusText: string;
	if (item.status === "running") {
		status = theme.fg("accent", spinner.current());
		statusText = formatDuration(Date.now() - item.startedAt);
	} else if (item.status === "failed") {
		status = theme.fg("error", "\u2717");
		statusText = "failed";
	} else if (item.status === "stopped") {
		status = theme.fg("warning", "\u25a0");
		statusText = "stopped";
	} else if (item.status === "idle") {
		// Resident persistent agent: double-vertical-bar pause marker. There is
		// no live-state word — the icon carries the state (zero-token wait);
		// identity meta can still ride the muted group. Unframed, so it reads
		// uniformly with the other status glyphs (⠋✓✗■).
		status = theme.fg("muted", "\u2016");
		statusText = "";
	} else if (item.status === "queued") {
		// Waiting for a quota slot: not working, so no spinner and no elapsed
		// time — an hourglass and the word itself. The queue position rides in
		// the activity row (item.rows), because it is the part that moves.
		status = theme.fg("muted", "\u29d7");
		statusText = "queued";
	} else {
		status = theme.fg("success", "\u2713");
		statusText = "done";
	}

	const prefix = `${"  ".repeat(item.indent ?? 0)} ${status} `;
	const fitted = fitMetaRow({
		prefix,
		meta: item.meta,
		status: statusText || undefined,
		width,
	});
	// Title row: `<indent> ⠋ <title> (<meta> · <state>)` — prefix fixes the
	// alignment (same 3 columns as EXCERPT_INDENT at depth 0), the suffix is
	// budgeted in width.ts, and structRow flattens/caps the title to exactly
	// what fits.
	const line = structRow({
		prefix,
		content: item.title,
		suffix: fitted.suffix ? theme.fg("muted", fitted.suffix) : "",
		width,
		styleContent: (capped) => theme.fg("bashMode", capped),
	});
	// Activity rows: indented under the title (plus nesting indent), keeping
	// the latest content.
	const rows = (item.rows ?? []).map((r) =>
		structRow({
			prefix: `${"  ".repeat(item.indent ?? 0)}${EXCERPT_INDENT}`,
			content: r.content,
			width,
			keep: "tail",
			styleContent: (clipped) => styleRow({ ...r, content: clipped }, theme),
		}),
	);
	return [line, ...rows];
}

function styleRow(row: WidgetRow, theme: Theme): string {
	// One color map (card.ts styleRow — keeps the shared vocabulary honest):
	// widget text rows are muted (cards render text plain), so translate.
	const styled: StyledRow = row.style === "text" ? { ...row, style: "muted" } : row;
	return cardStyleRow(styled, theme);
}

/**
 * Foreground status widget for background tasks.
 *   add(item)        — start tracking (registers the widget lazily)
 *   remove(id, res?) — stop tracking; `res` feeds the lifetime progress meta
 *   dispose()        — clear everything (session shutdown)
 *
 * Lifetime progress: while the widget is alive it counts every tracked item
 * (`total`) and how each ended (`done`/`failed`/`stopped`), rendered by
 * metaLine() after the title as a paren group: `done 2/5 · 1 running ·
 * 1 failed` (dot-separated, failure colored). A remove() without a
 * result is not counted.
 */
export class StatusWidget {
	/** Null while detached between a reload's shutdown and its successor. */
	private ui: ExtensionUIContext | undefined;
	private readonly rows = new Map<string, { item: WidgetItem; spinner: Spinner }>();
	private animation: TickerHandle | undefined;
	private registered = false;
	private tui: { requestRender(): void } | undefined;
	private total = 0;
	private done = 0;
	private failed = 0;
	private stopped = 0;

	constructor(
		ui: ExtensionUIContext,
		/** Optional widget title line (e.g. "Agents") — renders above the rows. */
		private readonly title?: string,
		/** Max rows before swarm-mode collapse (running/failed first, rest folded). */
		private readonly maxLines = 8,
	) {
		this.ui = ui;
	}

	add(item: WidgetItem): void {
		if (this.rows.has(item.id)) return;
		this.total++;
		this.rows.set(item.id, { item, spinner: new Spinner() });
		this.reconcile();
	}

	/**
	 * Add a row, or update one that is already tracked.
	 *
	 * `add` deliberately ignores a known id (a duplicate report must not reset a
	 * row), but a caller can legitimately report the SAME id twice with a
	 * different status: a persistent agent is announced once when its spawn
	 * settles and again when it goes resident (running → idle). That second
	 * report is not a duplicate — dropping it leaves the row spinning forever.
	 * Titles/start times are kept from the first report; the status is the
	 * latest word.
	 */
	upsert(item: WidgetItem): void {
		const row = this.rows.get(item.id);
		if (!row) {
			this.add(item);
			return;
		}
		const meta = normalizeMeta(item.meta) ?? row.item.meta;
		row.item = { ...row.item, status: item.status, rows: item.rows ?? row.item.rows, meta };
		this.reconcile();
		this.tui?.requestRender();
	}

	/**
	 * Update one row's status in place (e.g. idle ⇄ running for a persistent
	 * agent woken by a message) without changing the lifetime counters.
	 */
	updateStatus(id: string, status: WidgetStatus): void {
		const row = this.rows.get(id);
		if (!row) return;
		row.item = { ...row.item, status };
		this.reconcile();
		this.tui?.requestRender();
	}

	/**
	 * Flip a row to running AND restart its elapsed clock. A queued row was
	 * added before the work began, so keeping the old start time would show the
	 * queue wait as run time (and the animation clock would count it).
	 */
	start(id: string, startedAt: number): void {
		const row = this.rows.get(id);
		if (!row) return;
		row.item = { ...row.item, status: "running", startedAt };
		this.reconcile();
		this.tui?.requestRender();
	}

	/** Update one row's activity excerpt in place (live working output). */
	updateRows(id: string, rows: WidgetRow[]): void {
		const row = this.rows.get(id);
		if (!row) return;
		row.item = { ...row.item, rows };
		this.reconcile();
		this.tui?.requestRender();
	}

	remove(id: string, result?: WidgetResult): void {
		if (!this.rows.delete(id)) return;
		this.countResult(result);
		if (this.rows.size === 0) {
			this.dispose();
			return;
		}
		this.reconcile();
		this.tui?.requestRender();
	}

	/**
	 * Point this widget at another ui context — same rows, new host.
	 *
	 * `/reload` rebuilds the extension runtime in the same process: the old ui
	 * handle is stale, but this object is still the only place the rows exist,
	 * so the next instance rebinds instead of rebuilding — a rebuild would lose
	 * titles, start times and the lifetime counters. `undefined` detaches: rows
	 * are kept and nothing is drawn while no instance owns the widget.
	 */
	rebind(ui: ExtensionUIContext | undefined): void {
		this.releaseWidget();
		this.ui = ui;
		if (!ui) {
			this.stopAnimation();
			return;
		}
		this.reconcile();
	}

	dispose(): void {
		this.stopAnimation();
		this.rows.clear();
		// An empty widget ends its lifetime — the progress meta starts fresh
		// on the next tracked batch (counters are per widget-lifetime, not
		// per extension session).
		this.total = 0;
		this.done = 0;
		this.failed = 0;
		this.stopped = 0;
		this.releaseWidget();
	}

	// ── Internal ───────────────────────────────────────────

	/**
	 * Reconcile widget state after any structural change: fold ended rows into
	 * the lifetime counters, keep the widget registered while rows exist, and
	 * run the animation clock only while at least one row is running — pi-bash
	 * parity: its Loader animates only during execution and stops at
	 * setComplete. Idle/terminal rows are static; content events redraw them
	 * on demand (zero periodic redraws when nothing is running). May dispose
	 * the widget when the last row ends (immediate removal — SPEC: 完成/停止
	 * 立即移除).
	 */
	private reconcile(): void {
		this.cleanupTerminal();
		if (this.rows.size === 0) {
			this.dispose();
			return;
		}
		// A row exists → the widget must be visible (registered) even if idle.
		this.registerWidget();
		if (this.hasRunning()) {
			if (!this.animation) {
				// One shared clock for all animated surfaces: redraws run at the
				// spinner cadence via the unified ticker, not a widget-local timer.
				this.animation = ticker.subscribe(() => this.tick(), SPINNER_TICK_MS);
			}
		} else {
			this.stopAnimation();
		}
	}

	private hasRunning(): boolean {
		for (const { item } of this.rows.values()) {
			if (item.status === "running") return true;
		}
		return false;
	}

	private stopAnimation(): void {
		if (this.animation) {
			this.animation.unsubscribe();
			this.animation = undefined;
		}
	}

	/**
	 * Fold ended rows into the lifetime counters and remove them immediately
	 * (idempotent — safe from event paths too). When the last row ends the
	 * caller's next step disposes the widget, so a terminal status frame is
	 * never rendered — the removal is immediate per SPEC, not tick-deferred.
	 * idle rows stay — a persistent agent remains addressable until stopped.
	 */
	private cleanupTerminal(): void {
		for (const [id, row] of this.rows) {
			if (statusToResult(row.item.status) !== undefined) {
				this.rows.delete(id);
				this.countResult(statusToResult(row.item.status));
			}
		}
	}

	private tick(): void {
		// reconcile covers every state change (subscription, stopAnimation,
		// dispose on empty) — the tick only needs to redraw at the cadence.
		// It may have disposed the widget (tui cleared); the optional chain
		// is the safety net.
		this.reconcile();
		this.tui?.requestRender();
	}

	/** Fold an ended item's status into the lifetime counters. */
	private countResult(result: WidgetResult | undefined): void {
		if (result === "done") this.done++;
		else if (result === "failed") this.failed++;
		else if (result === "stopped") this.stopped++;
	}

	/**
	 * Lifetime meta, aligned with the card-header meta vocabulary: an outer
	 * paren group, dot-separated. `done n/total` is the progress; live segments
	 * (running / idle) are counted from the rows, abnormal ends (failed,
	 * stopped) are accumulated counters with failed colored error.
	 */
	private metaLine(theme: Theme): string {
		if (this.total === 0) return "";
		const running = [...this.rows.values()].filter((r) => r.item.status === "running").length;
		const queued = [...this.rows.values()].filter((r) => r.item.status === "queued").length;
		const idle = [...this.rows.values()].filter((r) => r.item.status === "idle").length;
		const parts = counterParts({
			done: this.done,
			total: this.total,
			running,
			queued,
			idle,
			failed: this.failed,
			stopped: this.stopped,
		});
		return ` ${theme.fg("muted", `(${parts.map((p) => (p.tone === "error" ? theme.fg("error", p.text) : p.text)).join(" · ")})`)}`;
	}

	private registerWidget(): void {
		if (this.registered || !this.ui) return;
		this.ui.setWidget(
			WIDGET_KEY,
			(tui, theme) => {
				this.tui = tui as { requestRender(): void };
				return {
					render: (width: number) => this.render(theme, width),
					invalidate: () => {
						this.registered = false;
						this.tui = undefined;
					},
				} satisfies WidgetRender;
			},
			{ placement: "aboveEditor" },
		);
		this.registered = true;
	}

	/** Drop our claim on the host's widget registry. The host itself may be
	 *  gone already (an invalidated runtime drops its widget map), which is
	 *  why the release is best-effort — the flag matters more than the call. */
	private releaseWidget(): void {
		if (this.registered && this.ui) {
			try {
				this.ui.setWidget(WIDGET_KEY, undefined);
			} catch {
				// Stale runtime: its widgets went with it.
			}
		}
		this.registered = false;
		this.tui = undefined;
	}

	private render(theme: Theme, width?: number): string[] {
		const lines: string[] = [];
		if (this.title) {
			// One marker line: ` ● <Title>` — 1-char left padding (matching the
			// agent rows), accent dot + bold title color.
			lines.push(
				` ${theme.fg("accent", "\u25cf")} ${theme.fg("toolTitle", theme.bold(this.title))}${this.metaLine(theme)}`,
			);
		}
		const rows = [...this.rows.values()];
		if (rows.length > this.maxLines) {
			// Swarm mode: show the live (running) and abnormal (failed) rows
			// first, then the ones still waiting for a slot; "idle" is last —
			// a resident with nothing to do is the least urgent thing to see.
			const priority = (s: WidgetStatus) =>
				s === "running" ? 0 : s === "failed" ? 1 : s === "stopped" ? 2 : s === "queued" ? 3 : s === "idle" ? 4 : 5;
			const sorted = [...rows].sort((a, b) => priority(a.item.status) - priority(b.item.status));
			for (const row of sorted.slice(0, this.maxLines)) {
				lines.push(...renderWidgetItemLine(row.item, theme, row.spinner, width));
			}
			const rest = sorted.slice(this.maxLines);
			const restRunning = rest.filter((r) => r.item.status === "running").length;
			const restFailed = rest.filter((r) => r.item.status === "failed").length;
			const restIdle = rest.filter((r) => r.item.status === "idle").length;
			const restQueued = rest.filter((r) => r.item.status === "queued").length;
			const restParts: string[] = [`+${rest.length} more`];
			if (restRunning) restParts.push(`${restRunning} running`);
			if (restFailed) restParts.push(theme.fg("error", `${restFailed} failed`));
			if (restQueued) restParts.push(`${restQueued} queued`);
			if (restIdle) restParts.push(`${restIdle} idle`);
			lines.push(` ${theme.fg("muted", `\u2026 ${restParts.join(" · ")}`)}`);
		} else {
			for (const row of rows) {
				lines.push(...renderWidgetItemLine(row.item, theme, row.spinner, width));
			}
		}
		return lines;
	}
}
