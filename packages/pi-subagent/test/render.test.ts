import assert from "node:assert/strict";
import { test } from "node:test";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { safeTitle } from "@everyx/pi-ui/width.js";
import { renderNotification } from "../render.js";

// Fold hints render through keyHint, which reads the real global theme.
initTheme("dark");

/**
 * Fake theme: emits real ANSI codes so pi-tui's Text measures true visual
 * widths (it strips ANSI) — asserting on single lines stays reliable. Tags
 * would inflate line widths and make Text wrap mid-phrase.
 */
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
						: key === "italic"
							? `\x1b[3m${args[0]}\x1b[0m`
							: String(key),
	},
) as never;

function render(component: unknown, width: number): string[] {
	return (component as { render(w: number): string[] }).render(width);
}

/**
 * Rendered text joined across lines — fake-theme tags inflate line widths and
 * make Text wrap mid-phrase, so assertions match on the joined text instead of
 * single lines.
 */
function renderText(component: unknown, width: number): string {
	return render(component, width).map(strip).join("\n");
}

/** Strip real ANSI (keyHint) + fake-theme tags + trailing width padding. */
const ANSI_RE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");
function strip(s: string): string {
	return s
		.replace(ANSI_RE, "")
		.replace(/<[^>]+>/g, "")
		.replace(/\[[a-z]+\]|\[\/[a-z]+\]/g, "")
		.trim();
}

test("notification header carries the status icon", () => {
	const ok = renderNotification(
		{
			details: {
				report_id: "a1:1",
				status: "completed",
				agent_id: "a1",
				label: "research db schema",
				result: "found 5 tables",
				usage: { durationMs: 27500, tokens: 1250, toolUses: 3 },
			},
		},
		{ expanded: false },
		theme,
	);
	assert.ok(renderText(ok, 120).includes('✓ Agent "research db schema" completed'), "completed icon + word");
	// The result text must render in the card body (pi-ui message channel).
	assert.ok(renderText(ok, 120).includes("found 5 tables"), "result text renders in the body");

	const failed = renderNotification(
		{
			details: {
				report_id: "a1:2",
				status: "failed",
				agent_id: "a1",
				label: "research db schema",
				result: "partial",
				usage: { durationMs: 12000, tokens: 1100, toolUses: 2 },
			},
		},
		{ expanded: false },
		theme,
	);
	assert.ok(renderText(failed, 120).includes('✗ Agent "research db schema" failed'), "failed icon + word");

	const stopped = renderNotification(
		{
			details: {
				report_id: "a1:3",
				status: "stopped",
				agent_id: "a1",
				label: "slow query probe",
				usage: { durationMs: 3200, tokens: 0, toolUses: 0 },
			},
		},
		{ expanded: false },
		theme,
	);
	assert.ok(renderText(stopped, 120).includes('■ Agent "slow query probe" stopped'), "stopped icon + word");
});

/** The fake theme plus a log of every background key a card asks for. */
function recordingTheme(seen: string[]): never {
	return new Proxy(
		{},
		{
			get:
				(_, key) =>
				(...args: string[]) => {
					if (key === "bg") seen.push(String(args[0]));
					return (theme as unknown as Record<string, (...a: string[]) => string>)[String(key)](...args);
				},
		},
	) as never;
}

test("notification shell wears pi's custom-message background, never a tool box (#31)", () => {
	const seen: string[] = [];
	const t = recordingTheme(seen);
	for (const status of ["completed", "failed", "stopped"] as const) {
		// Box applies its background while rendering, so the card must be drawn.
		renderText(
			renderNotification(
				{ details: { report_id: "a1:4", status, agent_id: "a1", label: "x", result: "r", usage: {} } },
				{ expanded: false },
				t,
			),
			120,
		);
	}
	// pi reserves customMessageBg for content that is not a tool call
	// (compaction/branch/skill summaries, renderer-less messages); the tool boxes
	// would make this card read as a tool result.
	assert.deepEqual([...new Set(seen)], ["customMessageBg"], "tool box backgrounds belong to tool cards");
});
test("safeTitle flattens newlines and neutralizes embedded quotes", () => {
	assert.equal(safeTitle('research "db" schema'), "research 'db' schema");
	assert.equal(safeTitle("line1\nline2\t tab"), "line1 line2  tab");
	assert.equal(safeTitle("  padded  "), "padded");
	assert.equal(safeTitle(undefined), "(untitled)");
});

test("safeTitle caps long titles with a trailing ellipsis", () => {
	const long = "a".repeat(100);
	const out = safeTitle(long, 40);
	assert.equal(out.length, 40);
	assert.equal(out.endsWith("…"), true);
});

import { visibleWidth } from "@earendil-works/pi-tui";
import { setCompactEnabled } from "@everyx/pi-ui/compact.js";
import { renderSubagentMessage } from "../render.js";

const notif = (status: "completed" | "failed" | "stopped") => ({
	details: {
		report_id: "a1:9",
		status,
		agent_id: "a1",
		label: "research db schema",
		result: "found 5 tables",
		usage: { durationMs: 27500, tokens: 1250, toolUses: 3 },
	},
});

test("compact notification: one line for every status, width-capped", () => {
	setCompactEnabled(true);
	try {
		for (const [status, word] of [
			["completed", "completed"],
			["failed", "failed"],
			["stopped", "stopped"],
		] as const) {
			const comp = renderNotification(notif(status), { expanded: false }, theme);
			for (const w of [40, 80, 120]) {
				const lines = render(comp, w);
				assert.equal(lines.length, 1, `${status} @${w} is one physical line`);
				assert.ok(visibleWidth(lines[0]) <= w, `${status} @${w} fits: ${JSON.stringify(strip(lines[0]))}`);
			}
			const text = strip(render(comp, 120)[0]);
			assert.ok(text.includes(word), `${status} word: ${text}`);
			assert.ok(text.includes("research db schema"), text);
			if (status === "failed") assert.ok(text.includes("✗"), text);
			if (status === "completed") assert.ok(text.includes("✓"), text);
		}
	} finally {
		setCompactEnabled(false);
	}
});

test("compact notification: expanded shows the full card again", () => {
	setCompactEnabled(true);
	try {
		const comp = renderNotification(notif("failed"), { expanded: true }, theme);
		const text = renderText(comp, 120);
		assert.ok(text.includes("found 5 tables"), "result body back when expanded");
	} finally {
		setCompactEnabled(false);
	}
});

test("compact off: notification unchanged (full card)", () => {
	setCompactEnabled(false);
	const comp = renderNotification(notif("completed"), { expanded: false }, theme);
	const text = renderText(comp, 120);
	assert.ok(text.includes("found 5 tables"), "body present");
	assert.ok(text.includes('✓ Agent "research db schema" completed'), text);
});

test("subagent-message renderer: undefined unless compact && !expanded", () => {
	const msg = { content: "[from a1] hello parent", details: { from: "a1", message: "hello parent" } };
	setCompactEnabled(false);
	assert.equal(renderSubagentMessage(msg, { expanded: false }, theme), undefined);
	setCompactEnabled(true);
	try {
		assert.equal(renderSubagentMessage(msg, { expanded: true }, theme), undefined, "expanded -> pi default");
		const comp = renderSubagentMessage(msg, { expanded: false }, theme);
		assert.ok(comp, "compact returns a component");
		const lines = render(comp as never, 80);
		assert.equal(lines.length, 1);
		assert.ok(strip(lines[0]).includes("[from a1]"), strip(lines[0]));
		assert.ok(strip(lines[0]).includes("hello parent"), strip(lines[0]));
		// Narrow width: still one line, still fits.
		const narrow = render(comp as never, 24);
		assert.equal(narrow.length, 1);
		assert.ok(visibleWidth(narrow[0]) <= 24, JSON.stringify(strip(narrow[0])));
	} finally {
		setCompactEnabled(false);
	}
});

test("subagent-message renderer: falls back to content text without details", () => {
	setCompactEnabled(true);
	try {
		const comp = renderSubagentMessage({ content: "plain text\nsecond line" }, { expanded: false }, theme);
		assert.ok(comp);
		const lines = render(comp as never, 80);
		assert.equal(lines.length, 1);
		assert.ok(strip(lines[0]).includes("plain text second line"), strip(lines[0]));

		const blocks = renderSubagentMessage(
			{
				content: [
					{ type: "text", text: "block one" },
					{ type: "text", text: "block two" },
				],
			},
			{ expanded: false },
			theme,
		);
		assert.ok(blocks);
		assert.ok(strip(render(blocks as never, 80)[0]).includes("block one block two"));
	} finally {
		setCompactEnabled(false);
	}
});
