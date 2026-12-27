import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { capPlain, fitMetaRow, structRow } from "../width.js";

describe("capPlain", () => {
	it("keeps short text as-is", () => {
		assert.equal(capPlain("hello", 10), "hello");
	});
	it("cuts long text to max columns with an ellipsis", () => {
		const out = capPlain("x".repeat(60), 40);
		assert.equal(visibleWidth(out), 40);
		assert.ok(out.endsWith("\u2026"));
	});
	it("measures CJK by terminal columns, not chars", () => {
		const out = capPlain("调".repeat(30), 20);
		assert.ok(visibleWidth(out) <= 20);
		assert.ok(out.endsWith("\u2026"));
	});
});

describe("fitMetaRow", () => {
	const prefix = " \u280b "; // 3 columns, like a widget row's prefix

	it("builds one paren group with identity meta before live status", () => {
		const r = fitMetaRow({
			prefix,
			meta: ["anthropic/claude-sonnet-4", "high"],
			status: "42.0s",
			width: 80,
		});
		assert.equal(r.suffix, " (anthropic/claude-sonnet-4 \u00b7 high \u00b7 42.0s)");
		assert.equal(r.suffixWidth, visibleWidth(r.suffix));
	});

	it("omits absent/blank segments with no dangling separators", () => {
		assert.equal(fitMetaRow({ prefix, meta: ["model", "  ", "", "high"], width: 80 }).suffix, " (model \u00b7 high)");
		assert.equal(fitMetaRow({ prefix, meta: ["model"], status: "   ", width: 80 }).suffix, " (model)");
		assert.equal(fitMetaRow({ prefix, status: "42.0s", width: 80 }).suffix, " (42.0s)");
		assert.equal(fitMetaRow({ prefix, width: 80 }).suffix, "");
	});

	it("sanitizes ANSI/control sequences, whitespace, and keeps CJK widths in columns", () => {
		const ansi = fitMetaRow({
			prefix,
			meta: ["\x1b[31mmodel\x1b[0m\n\tfoo", "  high  "],
			status: "\x07 42.0s ",
			width: 80,
		});
		assert.equal(ansi.suffix, " (model foo \u00b7 high \u00b7 42.0s)");
		assert.equal(ansi.suffixWidth, visibleWidth(ansi.suffix));

		const cjk = fitMetaRow({ prefix, meta: ["\u6a21\u578b/\u4e2d\u6587"], width: 80 });
		assert.equal(cjk.suffix, " (\u6a21\u578b/\u4e2d\u6587)");
		assert.equal(cjk.suffixWidth, 3 + visibleWidth("\u6a21\u578b/\u4e2d\u6587"));
	});

	it("keeps status while dropping meta at narrow widths, and drops status when its wrapper cannot fit", () => {
		const statusOnly = fitMetaRow({ prefix, meta: ["model", "high"], status: "queued", width: 20 });
		assert.equal(statusOnly.suffix, " (queued)");
		assert.ok(statusOnly.suffixWidth <= 20 - visibleWidth(prefix));

		const dropped = fitMetaRow({ prefix, meta: ["model", "high"], status: "queued", width: 10 });
		assert.equal(dropped.suffix, "");
		assert.equal(dropped.suffixWidth, 0);

		// Status is higher priority than meta even when meta itself would fit.
		const longStatus = fitMetaRow({ prefix, meta: ["model"], status: "x".repeat(30), width: 23 });
		assert.equal(longStatus.suffix, " (model)");
	});

	it("caps meta in columns and lets a long model hide thinking", () => {
		const r = fitMetaRow({
			prefix,
			meta: ["provider/very-long-model-name", "high"],
			status: "1.0s",
			width: 30,
		});
		assert.ok(r.suffixWidth <= 30 - visibleWidth(prefix));
		assert.ok(r.suffix.includes("\u2026"));
		assert.ok(!r.suffix.includes("high"), "thinking is the part sacrificed");
		assert.ok(r.suffix.endsWith("\u00b7 1.0s)"), "status still present");
	});

	it("fits meta exactly when the budget leaves MIN_TITLE, then caps one column narrower", () => {
		// prefix 3 + suffix " (model · 42.0s)" 16 + MIN_TITLE 8 = 27.
		const exact = fitMetaRow({ prefix, meta: ["model"], status: "42.0s", width: 27 });
		assert.equal(exact.suffix, " (model \u00b7 42.0s)");
		assert.equal(exact.suffixWidth, 16);

		const tight = fitMetaRow({ prefix, meta: ["model"], status: "42.0s", width: 26 });
		assert.equal(tight.suffix, " (mod\u2026 \u00b7 42.0s)");
		assert.ok(tight.suffixWidth <= 26 - 3);
	});

	it("degenerate width <= prefix drops suffix and never crashes", () => {
		const r = fitMetaRow({ prefix: "     ", meta: ["model"], status: "42.0s", width: 3 });
		assert.deepEqual(r, { suffix: "", suffixWidth: 0 });
		assert.deepEqual(fitMetaRow({ prefix: "     ", meta: ["model"], width: 0 }), { suffix: "", suffixWidth: 0 });
	});
});

describe("structRow", () => {
	const styled = (s: string) => `\x1b[36m${s}\x1b[0m`;

	it("assembles prefix + content + suffix", () => {
		const out = structRow({ prefix: " ⠋ ", content: "task", suffix: " (5s)", width: 80 });
		assert.equal(out, " ⠋ task (5s)");
	});

	it("never exceeds the terminal width, however long the content", () => {
		const out = structRow({
			prefix: styled(" ⠋ "),
			content: "x".repeat(500),
			suffix: styled(" (1m 40s)"),
			width: 80,
			styleContent: styled,
		});
		assert.ok(visibleWidth(out) <= 80, `width ${visibleWidth(out)} > 80`);
	});

	it("skips ANSI codes when measuring prefix/suffix", () => {
		const plain = structRow({ prefix: " ab ", content: "c", width: 80 });
		const ansi = structRow({ prefix: styled(" ab "), content: "c", width: 80 });
		assert.equal(visibleWidth(plain), visibleWidth(ansi));
	});

	it("flattens newlines and tabs (zero-width collapse would lie about fit)", () => {
		const out = structRow({ prefix: "", content: "a\nb\tc", width: 80 });
		assert.equal(out, "a b c");
		assert.ok(!out.includes("\n"));
	});

	it("keep tail sacrifices the head for activity streams", () => {
		const out = structRow({ prefix: "", content: "0123456789".repeat(10), width: 12, keep: "tail" });
		assert.equal(visibleWidth(out), 12);
		assert.ok(out.startsWith("\u2026"));
	});

	it("degenerate width still emits a safe line", () => {
		const out = structRow({ prefix: "   ", content: "y".repeat(50), width: 2 });
		assert.ok(visibleWidth(out) <= 3 + 2);
	});
});
