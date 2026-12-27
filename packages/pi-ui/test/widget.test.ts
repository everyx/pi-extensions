/**
 * Tests for StatusWidget lifetime progress meta (`done 1/3 · 1 running`).
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { Spinner } from "../spinner.js";
import {
	counterParts,
	EXCERPT_INDENT,
	renderWidgetItemLine,
	StatusWidget,
	type WidgetItem,
	type WidgetRow,
} from "../widget.js";

const plainTheme = {
	fg: (_color: string, s: string) => s,
	bold: (s: string) => s,
	italic: (s: string) => s,
} as never;

/** Captures the widget's render function through a mock ui.setWidget. */
function capture(ui: { setWidget: ExtensionUIContext["setWidget"] }) {
	let render: ((width?: number) => string[]) | undefined;
	ui.setWidget = (_key, widget) => {
		render =
			typeof widget === "function"
				? (widget as unknown as (tui: unknown, th: unknown) => { render(width?: number): string[] })(
						{ requestRender: () => {} },
						theme,
					).render
				: undefined;
	};
	return () => render?.() ?? [];
}

const theme = {
	fg: (color: string, s: string) => `${color}:${s}`,
	bold: (s: string) => `*${s}*`,
	italic: (s: string) => `${s}`,
} as never;

const item = (id: string): WidgetItem => ({ id, title: `t${id}`, startedAt: 0, status: "running" });

describe("counterParts (shared counter vocabulary)", () => {
	it("emits the full segment list, failed carrying the error tone", () => {
		assert.deepEqual(counterParts({ done: 1, total: 4, running: 1, queued: 1, idle: 1, failed: 1, stopped: 1 }), [
			{ text: "done 1/4", tone: "normal" },
			{ text: "1 running", tone: "normal" },
			{ text: "1 queued", tone: "normal" },
			{ text: "1 idle", tone: "normal" },
			{ text: "1 failed", tone: "error" },
			{ text: "1 stopped", tone: "normal" },
		]);
	});

	it("omits zero segments (progress only)", () => {
		assert.deepEqual(counterParts({ done: 0, total: 2 }), [{ text: "done 0/2", tone: "normal" }]);
	});
});

describe("StatusWidget progress meta", () => {
	it("renders progress + live segments while items run (done 0/2 · 2 running)", () => {
		const ui = { setWidget: () => {} } as never;
		const w = new StatusWidget(ui as ExtensionUIContext, "Agents");
		const lines = capture(ui);
		w.add(item("a"));
		w.add(item("b"));
		const title = lines().find((l) => l.includes("Agents"));
		assert.ok(title);
		assert.match(title, /muted:\(done 0\/2 · 2 running\)/);
		w.dispose();
	});

	it("counts done removals (1/2)", () => {
		const ui = { setWidget: () => {} } as never;
		const w = new StatusWidget(ui as ExtensionUIContext, "Agents");
		const lines = capture(ui);
		w.add(item("a"));
		w.add(item("b"));
		w.remove("a", "done");
		const title = lines().find((l) => l.includes("Agents"));
		assert.ok(title);
		assert.match(title, /muted:\(done 1\/2 · 1 running\)/);
		w.dispose();
	});

	it("splits abnormal ends into a parenthesized, error-colored numerator", () => {
		const ui = { setWidget: () => {} } as never;
		const w = new StatusWidget(ui as ExtensionUIContext, "Agents");
		const lines = capture(ui);
		w.add(item("a"));
		w.add(item("b"));
		w.add(item("c"));
		w.remove("a", "done");
		w.remove("b", "stopped");
		const title = lines().find((l) => l.includes("Agents"));
		assert.ok(title);
		assert.match(title, /muted:\(done 1\/3 · 1 running · 1 stopped\)/);
		w.dispose();
	});

	it("mixes failed and stopped into one abnormal count", () => {
		const ui = { setWidget: () => {} } as never;
		const w = new StatusWidget(ui as ExtensionUIContext, "Agents");
		const lines = capture(ui);
		w.add(item("a"));
		w.add(item("b"));
		w.add(item("c"));
		w.remove("a", "failed");
		w.remove("b", "stopped");
		const title = lines().find((l) => l.includes("Agents"));
		assert.ok(title);
		assert.match(title, /muted:\(done 0\/3 · 1 running · error:1 failed · 1 stopped\)/);
		w.dispose();
	});

	it("does not count a removal without a result", () => {
		const ui = { setWidget: () => {} } as never;
		const w = new StatusWidget(ui as ExtensionUIContext, "Agents");
		const lines = capture(ui);
		w.add(item("a"));
		w.add(item("b"));
		w.remove("a");
		const title = lines().find((l) => l.includes("Agents"));
		assert.ok(title);
		assert.match(title, /muted:\(done 0\/2 · 1 running\)/);
		w.dispose();
	});

	it("resets the counters when the widget empties (dispose ends its lifetime)", () => {
		const ui = { setWidget: () => {} } as never;
		const w = new StatusWidget(ui as ExtensionUIContext, "Agents");
		const lines = capture(ui);
		w.add(item("a"));
		w.remove("a", "done");
		assert.equal(
			lines().find((l) => l.includes("Agents")),
			undefined,
		); // empty → unregistered
		w.add(item("b")); // next batch starts a fresh lifetime
		const title = lines().find((l) => l.includes("Agents"));
		assert.ok(title);
		assert.match(title, /muted:\(done 0\/1 · 1 running\)/);
		w.dispose();
	});

	it("swarm mode: collapses rows past maxLines into a folded counter (live first)", () => {
		const ui = { setWidget: () => {} } as never;
		const w = new StatusWidget(ui as ExtensionUIContext, "Agents", 2);
		const lines = capture(ui);
		w.add({ id: "a", title: "ta", startedAt: 0, status: "idle" });
		w.add({ id: "b", title: "tb", startedAt: 0, status: "running" });
		w.add({ id: "c", title: "tc", startedAt: 0, status: "idle" });
		w.add({ id: "d", title: "td", startedAt: 0, status: "running" });
		const out = lines();
		// running rows shown first (b, d), idle folded into the counter line.
		assert.ok(
			out.some((l) => l.includes("tb")),
			"running row shown",
		);
		assert.ok(
			out.some((l) => l.includes("td")),
			"running row shown",
		);
		assert.ok(!out.some((l) => l.includes("ta")), "idle row folded");
		assert.ok(
			out.some((l) => l.includes("+2 more")),
			"fold counter",
		);
		assert.ok(
			out.some((l) => l.includes("2 idle")),
			"fold segments",
		);
		w.dispose();
	});

	it("swarm mode: a waiting row outranks an idle one (idle is folded first)", () => {
		const ui = { setWidget: () => {} } as never;
		const w = new StatusWidget(ui as ExtensionUIContext, "Agents", 2);
		const lines = capture(ui);
		w.add({ id: "a", title: "ta", startedAt: 0, status: "queued" });
		w.add({ id: "b", title: "tb", startedAt: 0, status: "idle" });
		w.add({ id: "c", title: "tc", startedAt: 0, status: "idle" });
		w.add({ id: "d", title: "td", startedAt: 0, status: "running" });
		const out = lines();
		assert.ok(
			out.some((l) => l.includes("ta")),
			"the row still waiting for a slot is shown before the idle ones",
		);
		assert.ok(!out.some((l) => l.includes("tb")), "idle folds first");
		assert.ok(
			out.some((l) => l.includes("2 idle")),
			"the fold line says what was folded",
		);
		w.dispose();
	});

	it("no meta when the widget has no title", () => {
		const ui = { setWidget: () => {} } as never;
		const w = new StatusWidget(ui as ExtensionUIContext);
		const lines = capture(ui);
		w.add(item("a"));
		assert.ok(!lines().some((l) => l.includes("/")));
		w.dispose();
	});
});

describe("StatusWidget — queued rows (waiting for a quota slot)", () => {
	it("renders an hourglass, the word, and the position line — no spinner", () => {
		const lines = renderWidgetItemLine(
			{
				id: "q",
				title: "q",
				startedAt: 0,
				status: "queued",
				rows: [{ style: "thinking", content: "queued (2 ahead)" }],
			},
			theme,
			new Spinner(),
		);
		assert.ok(lines[0]);
		// No spinner frame: it is not working, and an animated glyph would say it is.
		assert.match(lines[0] ?? "", /muted:\u29d7/, "hourglass, dim");
		assert.ok(!(lines[0] ?? "").includes("accent:"), "no spinner colour");
		assert.match(lines[0] ?? "", /muted: \(queued\)/);
		assert.match(lines[1] ?? "", /queued \(2 ahead\)/);
	});

	it("is not a terminal state: the row persists and the counters ignore it", () => {
		const ui = { setWidget: () => {} } as never;
		const w = new StatusWidget(ui as ExtensionUIContext, "Agents");
		const lines = capture(ui);
		w.add(item("a"));
		w.add({
			id: "q",
			title: "Q",
			startedAt: 0,
			status: "queued",
			rows: [{ style: "thinking", content: "queued (1 ahead)" }],
		});
		assert.ok(
			lines().some((l) => l.includes("Q")),
			"queued row persists",
		);
		const title = lines().find((l) => l.includes("Agents"));
		assert.ok(title);
		// done 0/2 · 1 running · 1 queued — waiting is neither done nor failed,
		// and `total` counts the row while the queue size is visible at a glance.
		assert.match(title, /muted:\(done 0\/2 · 1 running · 1 queued\)/);
		assert.equal(title.includes("failed"), false);
		w.remove("q", "stopped");
		const after = lines().find((l) => l.includes("Agents"));
		assert.ok(after);
		assert.match(after, /done 0\/2 · 1 running · 1 stopped/, "a canceled wait is a stop, not a completion");
		w.dispose();
	});

	it("updateRows rewrites the position when the line moves", () => {
		const ui = { setWidget: () => {} } as never;
		const w = new StatusWidget(ui as ExtensionUIContext, "Agents");
		const lines = capture(ui);
		w.add({
			id: "q",
			title: "Q",
			startedAt: 0,
			status: "queued",
			rows: [{ style: "thinking", content: "queued (2 ahead)" }],
		});
		w.updateRows("q", [{ style: "thinking", content: "queued (1 ahead)" }]);
		const all = lines().join("\n");
		assert.match(all, /queued \(1 ahead\)/);
		assert.equal(all.includes("queued (2 ahead)"), false);
		w.dispose();
	});

	it("start() flips to running and restarts the elapsed clock", () => {
		const ui = { setWidget: () => {} } as never;
		const w = new StatusWidget(ui as ExtensionUIContext, "Agents");
		const lines = capture(ui);
		// Added an hour ago (as if it had been waiting that long)...
		w.add({ id: "q", title: "Q", startedAt: Date.now() - 3_600_000, status: "queued" });
		// ...and admitted now: the row's elapsed time must be the run's, not the wait's.
		w.start("q", Date.now());
		const row = lines().find((l) => l.includes("Q"));
		assert.ok(row);
		assert.equal(row.includes("queued"), false, "the queue word is gone");
		assert.ok(!row.includes("60m"), "the queue wait is not the agent's run time");
		w.dispose();
	});
});

describe("StatusWidget — idle rows (persistent agents)", () => {
	const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

	it("renders an idle row with a pause marker and no meta", () => {
		const lines = renderWidgetItemLine({ id: "a", title: "stay", startedAt: 0, status: "idle" }, theme, new Spinner());
		assert.ok(lines[0]);
		assert.match(lines[0] ?? "", /\u2016/); // ‖ pause marker
		assert.ok(!(lines[0] ?? "").includes("("), "no meta tail — the icon carries the state");
	});

	it("keeps the meta tail muted (regression: suffix lost its color)", () => {
		const lines = renderWidgetItemLine(item("a"), theme, new Spinner());
		assert.match(lines[0] ?? "", /muted: \(/);
	});

	it("add() with a terminal status removes the row on the spot (terminal rows never persist)", () => {
		const ui = { setWidget: () => {} } as never;
		const w = new StatusWidget(ui as ExtensionUIContext, "Agents");
		const lines = capture(ui);
		w.add({ id: "a", title: "A", startedAt: 0, status: "done" });
		// The row is cleaned up immediately and counted — the widget ends up
		// empty (disposed). Callers registering an already-finished agent must
		// pass a non-terminal status, or the row dies at birth.
		assert.ok(!lines().some((l) => l.includes("A")), "terminal row removed");
	});

	it("add() with 'idle' keeps the row (resident: uncounted, no spinner)", () => {
		const ui = { setWidget: () => {} } as never;
		const w = new StatusWidget(ui as ExtensionUIContext, "Agents");
		const lines = capture(ui);
		w.add({ id: "a", title: "A", startedAt: 0, status: "idle" });
		assert.ok(
			lines().some((l) => l.includes("A")),
			"idle row persists",
		);
		assert.ok(
			lines().some((l) => l.includes("‖")),
			"‖ pause marker",
		);
		w.dispose();
	});

	it("updateStatus flips a row between running and idle in place", () => {
		const ui = { setWidget: () => {} } as never;
		const w = new StatusWidget(ui as ExtensionUIContext, "Agents");
		const lines = capture(ui);
		w.add(item("a"));
		w.updateStatus("a", "idle");
		assert.ok(
			lines().some((l) => l.includes("\u2016")),
			"row shows the pause marker after the flip",
		);
		w.updateStatus("a", "running");
		assert.ok(!lines().some((l) => l.includes("\u2016")), "row shows running again");
		w.dispose();
	});

	it("upsert() updates a known row instead of dropping the report", () => {
		const ui = { setWidget: () => {} } as never;
		const w = new StatusWidget(ui as ExtensionUIContext, "Agents");
		const lines = capture(ui);
		w.add(item("a"));
		// add() ignores a known id by design; the second report of the same agent
		// (running → idle) is a state change, not a duplicate.
		w.upsert({ ...item("a"), status: "idle" });
		const out = lines().join("\n");
		assert.ok(out.includes("\u2016"), `resident row shows the pause marker:\n${out}`);
		assert.ok(!out.includes("running"), `counters follow the transition:\n${out}`);
		w.dispose();
	});

	it("upsert() keeps every first-report field, not just the title", () => {
		// Identity is established once. A later telemetry report says "this agent
		// changed state", not "this is a different agent" — so a re-report that
		// carries a different label, start time or depth must not rewrite them.
		// Asserted through the rendered output: an indent change is visible as
		// leading spaces, so a silent overwrite would show up here.
		const ui = { setWidget: () => {} } as never;
		const w = new StatusWidget(ui as ExtensionUIContext, "Agents");
		const lines = capture(ui);
		const startedAt = Date.now() - 60_000;
		w.add({ id: "a", title: "original", startedAt, status: "running", indent: 1 });
		w.upsert({ id: "a", title: "renamed", startedAt: Date.now(), status: "idle", indent: 3 });

		const out = lines().join("\n");
		assert.ok(out.includes("original"), "the first title stands");
		assert.ok(!out.includes("renamed"), "a re-report cannot relabel the row");
		// The prefix is indent × 2 + 1 column: indent 1 → 3 spaces, indent 3 → 7.
		const titleLine = lines().find((l) => l.includes("original")) ?? "";
		const leading = titleLine.match(/^ */)?.[0].length ?? 0;
		assert.equal(leading, 3, `indent stays at the first report's depth, got ${leading} spaces:\n${out}`);
		w.dispose();
	});

	it("upsert() keeps the first title and adds a row it has never seen", () => {
		const ui = { setWidget: () => {} } as never;
		const w = new StatusWidget(ui as ExtensionUIContext, "Agents");
		const lines = capture(ui);
		w.upsert(item("a"));
		w.upsert({ ...item("a"), title: "renamed", status: "idle" });
		const out = lines().join("\n");
		assert.ok(out.includes("ta"), "the first title stands");
		assert.ok(!out.includes("renamed"));
		w.upsert(item("b"));
		assert.ok(lines().join("\n").includes("tb"), "an unseen id is added");
		w.dispose();
	});

	it("updateRows refreshes the activity excerpt in place", () => {
		const ui = { setWidget: () => {} } as never;
		const w = new StatusWidget(ui as ExtensionUIContext, "Agents");
		const lines = capture(ui);
		w.add(item("a"));
		assert.ok(!lines().some((l) => l.includes("bash:")), "no excerpt yet");
		w.updateRows("a", [{ style: "tool", content: "bash: sleep 20" }]);
		assert.ok(
			lines().some((l) => l.includes("bash: sleep 20")),
			"live excerpt shows",
		);
		w.dispose();
	});

	it("idle-only rows stop the animation clock — zero periodic redraws (pi-bash parity)", async () => {
		let renders = 0;
		let widgetFactory: unknown;
		const ui = {
			setWidget: (_key: unknown, wf: unknown) => {
				widgetFactory = wf;
			},
		} as never;
		const w = new StatusWidget(ui as ExtensionUIContext, "Agents");
		w.add(item("a"));
		(widgetFactory as (tui: unknown, th: unknown) => { render(): string[] })({ requestRender: () => renders++ }, theme);
		w.updateStatus("a", "idle");
		const afterIdle = renders;
		await sleep(250);
		assert.equal(renders, afterIdle, "no periodic redraws while idle (clock stopped)");
		// Waking the persistent agent resumes the animation. The event-driven
		// redraw fires immediately; only resumed clock ticks can increase the
		// counter during the sleep window — so a stale > comparison would fail.
		w.updateStatus("a", "running");
		const before = renders;
		await sleep(250);
		assert.ok(renders > before, "animation resumes when a row runs again");
		w.dispose();
	});
});

describe("StatusWidget — shared-ticker animation", () => {
	const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

	it("redraws on the unified ticker while a row runs", async () => {
		let renders = 0;
		let widgetFactory: unknown;
		const ui = {
			setWidget: (_key: unknown, wf: unknown) => {
				widgetFactory = wf;
			},
		} as never;
		const w = new StatusWidget(ui as ExtensionUIContext, "Agents");
		w.add(item("a"));
		// The pi host calls the widget factory with the tui handle — capture
		// requestRender through it, like the real runtime does.
		(widgetFactory as (tui: unknown, th: unknown) => { render(): string[] })({ requestRender: () => renders++ }, theme);
		assert.equal(renders, 0, "no redraw before the first tick");
		await sleep(300);
		assert.ok(renders >= 2, `ticker drives widget redraws, got ${renders}`);
		w.dispose();
		const after = renders;
		await sleep(300);
		assert.equal(renders, after, "no redraws after dispose");
	});

	it("one row gone does not stop the clock; empty does", async () => {
		let renders = 0;
		let widgetFactory: unknown;
		const ui = {
			setWidget: (_key: unknown, wf: unknown) => {
				widgetFactory = wf;
			},
		} as never;
		const w = new StatusWidget(ui as ExtensionUIContext, "Agents");
		w.add(item("a"));
		(widgetFactory as (tui: unknown, th: unknown) => { render(): string[] })({ requestRender: () => renders++ }, theme);
		w.add(item("b"));
		await sleep(200);
		w.remove("a", "done");
		await sleep(200);
		assert.ok(renders >= 2, "still animating with one row left");
		w.remove("b", "done"); // empty → dispose
		const after = renders;
		await sleep(200);
		assert.equal(renders, after, "clock stops when the widget empties");
	});
});

describe("StatusWidget — width-aware activity clipping (no over-wide regression)", () => {
	// Real themes emit zero-width ANSI — mimic that so width assertions measure
	// actual rendered columns (pi-tui visibleWidth, the same metric pi's own
	// over-wide crash check uses: a row ≤ width here can never trip it).
	const wtheme = {
		fg: (_c: string, text: string) => text,
		bold: (text: string) => text,
		italic: (text: string) => text,
	} as never;

	const activityLine = (width: number | undefined, rows: WidgetRow[]): string => {
		const lines = renderWidgetItemLine(
			{ id: "a", title: "ta", startedAt: 0, status: "running", rows },
			wtheme,
			new Spinner(),
			width,
		);
		return lines.find((l) => l.startsWith(EXCERPT_INDENT)) ?? "";
	};

	it("clips long activity to the exact terminal width (tail kept)", () => {
		const activity = activityLine(40, [{ style: "text", content: "x".repeat(500) }]);
		assert.ok(visibleWidth(activity) <= 40, `width ${visibleWidth(activity)} > 40`);
		assert.ok(visibleWidth(activity) > 30, `unnecessarily short: ${visibleWidth(activity)}`);
		assert.ok(activity.includes("\u2026"), "tail ellipsis kept");
		assert.match(activity, /x{10,}$/, "tail (latest content) preserved");
	});

	it("uses more of a wide terminal — no fixed 80 cap", () => {
		const narrow = activityLine(60, [{ style: "text", content: "y".repeat(200) }]);
		const wide = activityLine(200, [{ style: "text", content: "y".repeat(200) }]);
		assert.ok(visibleWidth(wide) > visibleWidth(narrow), "wide terminal shows more of the tail");
		assert.ok(visibleWidth(wide) <= 200);
	});

	it("clips CJK and emoji-ZWJ activity by visible width (grapheme-aware)", () => {
		const cjk = activityLine(50, [{ style: "tool", content: "bash: 调研亮色高亮色处理方案".repeat(30) }]);
		assert.ok(visibleWidth(cjk) <= 50, `CJK width ${visibleWidth(cjk)} > 50`);
		const zwj = activityLine(30, [
			{ style: "text", content: "\ud83d\udc68\u200d\ud83d\udc69\u200d\ud83d\udc67".repeat(200) },
		]);
		assert.ok(visibleWidth(zwj) <= 30, `ZWJ width ${visibleWidth(zwj)} > 30`);
	});

	it("defaults to 80 cols when no width is passed", () => {
		const activity = activityLine(undefined, [{ style: "text", content: "z".repeat(300) }]);
		assert.ok(visibleWidth(activity) <= 80);
	});
});

describe("nested rows (indent)", () => {
	it("indent shifts both the title line and activity excerpt; width safety holds", () => {
		const item: WidgetItem = {
			id: "n1",
			title: "deep task",
			startedAt: Date.now(),
			status: "running",
			indent: 2,
			rows: [{ style: "tool", content: "Reading src/compiler/checker.ts" }],
		};
		const lines = renderWidgetItemLine(item, theme, new Spinner(), 60);
		assert.equal(lines.length, 2);
		const ansi = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");
		const plainTitle = lines[0].replace(ansi, "");
		const plainExcerpt = lines[1].replace(ansi, "");
		// 2 levels × 2 spaces before the status glyph
		assert.ok(plainTitle.startsWith("    "), `expected leading indent, got: ${JSON.stringify(plainTitle)}`);
		// excerpt = nesting indent + EXCERPT_INDENT
		assert.ok(plainExcerpt.startsWith(`      `), `expected excerpt indent, got: ${JSON.stringify(plainExcerpt)}`);
		for (const p of [plainTitle, plainExcerpt]) {
			const w = [...p].reduce((n, ch) => n + (/\p{M}/u.test(ch) ? 0 : 1), 0);
			assert.ok(w <= 60, `line exceeds width: ${w}`);
		}
	});

	it("depth 0 renders identical to the legacy format", () => {
		const a = renderWidgetItemLine({ id: "a", title: "t", startedAt: 0, status: "done" }, theme, new Spinner());
		const b = renderWidgetItemLine(
			{ id: "a", title: "t", startedAt: 0, status: "done", indent: 0 },
			theme,
			new Spinner(),
		);
		assert.deepEqual(a, b);
	});
});

describe("StatusWidget — identity meta on the title line", () => {
	const lineFor = (item: WidgetItem, width = 80, th = plainTheme): string =>
		renderWidgetItemLine(item, th, new Spinner(), width)[0] ?? "";

	it("renders model · thinking before the live state for running/idle/queued/done/failed/stopped", () => {
		const meta = ["anthropic/claude-sonnet-4", "high"];
		assert.match(
			lineFor({ id: "r", title: "task", startedAt: Date.now() - 42_000, status: "running", meta }),
			/\(anthropic\/claude-sonnet-4 · high · \d+\.\ds\)$/,
		);
		assert.equal(
			lineFor({ id: "i", title: "@zoe — 驻留探索代理", startedAt: 0, status: "idle", meta }),
			" ‖ @zoe — 驻留探索代理 (anthropic/claude-sonnet-4 · high)",
		);
		assert.equal(
			lineFor({ id: "q", title: "@max — 任务", startedAt: 0, status: "queued", meta }),
			" ⧗ @max — 任务 (anthropic/claude-sonnet-4 · high · queued)",
		);
		assert.match(
			lineFor({ id: "d", title: "task", startedAt: 0, status: "done", meta }),
			/\(anthropic\/claude-sonnet-4 · high · done\)$/,
		);
		assert.match(
			lineFor({ id: "f", title: "task", startedAt: 0, status: "failed", meta }),
			/\(anthropic\/claude-sonnet-4 · high · failed\)$/,
		);
		assert.match(
			lineFor({ id: "s", title: "task", startedAt: 0, status: "stopped", meta }),
			/\(anthropic\/claude-sonnet-4 · high · stopped\)$/,
		);
	});

	it("shows both, one, or absent meta fields without dangling separators", () => {
		assert.match(
			lineFor({ id: "b", title: "t", startedAt: 0, status: "done", meta: ["model", "high"] }),
			/ \(model · high · done\)$/,
		);
		assert.match(lineFor({ id: "m", title: "t", startedAt: 0, status: "done", meta: ["model"] }), / \(model · done\)$/);
		assert.match(lineFor({ id: "h", title: "t", startedAt: 0, status: "done", meta: ["high"] }), / \(high · done\)$/);
		assert.match(lineFor({ id: "x", title: "t", startedAt: 0, status: "done", meta: [" ", ""] }), / \(done\)$/);
		assert.match(lineFor({ id: "a", title: "t", startedAt: 0, status: "done" }), / \(done\)$/);
	});

	it("absent meta is byte-identical to the old rendering", () => {
		assert.equal(lineFor({ id: "a", title: "t", startedAt: 0, status: "done" }), " ✓ t (done)");
		assert.equal(lineFor({ id: "a", title: "t", startedAt: 0, status: "failed" }), " ✗ t (failed)");
		assert.equal(lineFor({ id: "a", title: "t", startedAt: 0, status: "stopped" }), " ■ t (stopped)");
		assert.equal(lineFor({ id: "a", title: "t", startedAt: 0, status: "queued" }), " ⧗ t (queued)");
		assert.equal(lineFor({ id: "a", title: "t", startedAt: 0, status: "idle" }), " ‖ t");
		assert.match(lineFor({ id: "a", title: "t", startedAt: Date.now() - 42_000, status: "running" }), / \(\d+\.\ds\)$/);
	});

	it("sanitizes meta (newline/ANSI/control) and flattens the title", () => {
		const line = lineFor({
			id: "a",
			title: "a\nb\tc",
			startedAt: 0,
			status: "done",
			meta: ["\x1b[31mmodel\x1b[0m\nfoo", " high\t"],
		});
		assert.ok(!line.includes("\n"));
		assert.ok(!line.includes("\t"));
		assert.ok(!line.includes("\x1b"));
		assert.match(line, /a b c \(model foo · high · done\)$/);
	});

	it("stays width-safe at 80/40/20, deep indent, CJK title, and width < prefix", () => {
		const item: WidgetItem = {
			id: "a",
			title: "检查 CI 配置",
			startedAt: 0,
			status: "done",
			meta: ["anthropic/claude-sonnet-4", "high"],
		};
		const wide = lineFor(item, 80);
		assert.match(wide, /\(anthropic\/claude-sonnet-4 · high · done\)$/);
		assert.ok(visibleWidth(wide) <= 80);
		for (const width of [40, 20]) {
			const line = lineFor(item, width);
			assert.ok(visibleWidth(line) <= width, `width ${visibleWidth(line)} > ${width}: ${line}`);
		}
		const narrow = lineFor(item, 20);
		assert.match(narrow, / \(done\)$/, "status survives while meta is dropped");
		assert.ok(!narrow.includes("anthropic"), "meta is the lower priority");

		const deep = lineFor({ ...item, indent: 4 }, 80);
		assert.match(deep, /\(anthropic\/claude-sonnet-4 · high · done\)$/);
		assert.ok(visibleWidth(lineFor({ ...item, indent: 4 }, 20)) <= 20);

		// width <= prefix: existing prefix contract, no meta/status suffix budget.
		const prefixOnly = lineFor({ ...item, indent: 10 }, 10);
		assert.ok(prefixOnly.startsWith(`${"  ".repeat(10)} ✓ `));
		assert.ok(!prefixOnly.includes("("));
	});

	it("drops status when its wrapper cannot fit (narrow width safety exception)", () => {
		const line = lineFor({ id: "q", title: "task", startedAt: 0, status: "queued", meta: ["model", "high"] }, 8);
		assert.equal(line, " ⧗ task");
	});

	it("styles the suffix as one muted ANSI group and stays width-safe with a real theme", () => {
		const ansiTheme = {
			fg: (color: string, s: string) =>
				color === "muted" ? `\x1b[2m${s}\x1b[0m` : color === "bashMode" ? `\x1b[34m${s}\x1b[0m` : `\x1b[32m${s}\x1b[0m`,
			bold: (s: string) => s,
			italic: (s: string) => s,
		} as never;
		const out = lineFor(
			{ id: "a", title: "task", startedAt: 0, status: "done", meta: ["model", "high"] },
			80,
			ansiTheme,
		);
		assert.ok(visibleWidth(out) <= 80);
		assert.ok(out.includes("\x1b[2m (model · high · done)\x1b[0m"));
		const ansi = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");
		assert.ok(!out.replace(ansi, "").includes("\x1b"));
	});
});

describe("StatusWidget — meta merge semantics", () => {
	it("upsert backfills, preserves omitted/empty meta, and replaces with non-empty meta", () => {
		const ui = { setWidget: () => {} } as never;
		const w = new StatusWidget(ui as ExtensionUIContext, "Agents");
		const lines = capture(ui);
		w.add({ id: "a", title: "A", startedAt: 0, status: "running" });
		assert.ok(!lines().some((l) => l.includes("model")));

		w.upsert({ id: "a", title: "A", startedAt: 0, status: "idle", meta: ["model", "high"] });
		assert.match(lines().join("\n"), /\(model · high\)/, "meta backfilled on a state change");

		w.upsert({ id: "a", title: "A", startedAt: 0, status: "running" });
		assert.match(lines().join("\n"), /\(model · high · \d+\.\ds\)/, "omitted meta preserved on idle→running");

		w.upsert({ id: "a", title: "A", startedAt: 0, status: "idle", meta: [] });
		assert.match(lines().join("\n"), /\(model · high\)/, "empty meta does not clear");

		w.upsert({ id: "a", title: "A", startedAt: 0, status: "idle", meta: ["\x1b[31m\x1b[0m", "\x07"] });
		assert.match(lines().join("\n"), /\(model · high\)/, "ANSI/control-only meta does not clear");

		w.upsert({ id: "a", title: "A", startedAt: 0, status: "idle", meta: ["new-model", "low"] });
		const replaced = lines().join("\n");
		assert.match(replaced, /\(new-model · low\)/);
		assert.ok(!replaced.includes("model · high"));
		w.dispose();
	});

	it("running→idle preserves meta, idle→running updates it", () => {
		const ui = { setWidget: () => {} } as never;
		const w = new StatusWidget(ui as ExtensionUIContext, "Agents");
		const lines = capture(ui);
		w.add({ id: "a", title: "A", startedAt: 0, status: "running", meta: ["model", "high"] });
		w.upsert({ id: "a", title: "A", startedAt: 0, status: "idle" });
		assert.match(lines().join("\n"), /\(model · high\)/);
		w.upsert({ id: "a", title: "A", startedAt: 0, status: "running", meta: ["model2", "low"] });
		const out = lines().join("\n");
		assert.match(out, /\(model2 · low · \d+\.\ds\)/);
		assert.ok(!out.includes("model · high"));
		w.dispose();
	});

	it("rebind keeps items and their meta", () => {
		const ui = (): { setWidget: ExtensionUIContext["setWidget"] } =>
			({ setWidget: (() => {}) as ExtensionUIContext["setWidget"] }) as never;
		const first = ui();
		const w = new StatusWidget(first as never, "Agents");
		w.add({ id: "a", title: "A", startedAt: 0, status: "idle", meta: ["model", "high"] });
		w.rebind(undefined);
		const second = ui();
		const secondRender = capture(second);
		w.rebind(second as never);
		const out = secondRender().join("\n");
		assert.match(out, /A/);
		assert.match(out, /\(model · high\)/);
		w.dispose();
	});
});

describe("StatusWidget rebind (extension reload)", () => {
	const ui = (): { setWidget: ExtensionUIContext["setWidget"] } =>
		({ setWidget: (() => {}) as ExtensionUIContext["setWidget"] }) as never;

	it("hands its rows to the next host instead of rebuilding them", () => {
		const first = ui();
		const firstRender = capture(first);
		const w = new StatusWidget(first as never, "Agents");
		w.add(item("abe"));
		w.add(item("zoe"));
		assert.match(firstRender().join("\n"), /tabe/);

		// Reload: the runtime behind the old ui is invalid, the rows are not.
		const released: unknown[] = [];
		first.setWidget = (_key, widget) => void released.push(widget);
		w.rebind(undefined);
		assert.deepEqual(released, [undefined], "the dead host's widget is released");

		const second = ui();
		const secondRender = capture(second);
		w.rebind(second as never);
		const lines = secondRender().join("\n");
		assert.match(lines, /tabe/, "rows survived the swap");
		assert.match(lines, /tzoe/);
		assert.match(lines, /done 0\/2|1 running/, "counters survived too");
	});
});
