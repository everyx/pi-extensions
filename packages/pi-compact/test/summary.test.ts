import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { setCompactEnabled } from "@everyx/pi-ui/compact.js";
import {
	type DockEntry,
	entriesFromBranch,
	MAX_DOCK_ROWS,
	RECOGNIZED_TOOLS,
	renderDockEntries,
	summarizeTool,
} from "../summary.js";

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
						: key === "italic"
							? `\x1b[3m${args[0]}\x1b[0m`
							: String(key),
	},
) as never;

function strip(s: string): string {
	return s.replace(ANSI_RE, "").trim();
}

describe("summarizeTool", () => {
	it("recognizes exactly the converged tool list", () => {
		assert.deepEqual(
			[...RECOGNIZED_TOOLS].sort(),
			[
				"read",
				"bash",
				"powershell",
				"edit",
				"write",
				"grep",
				"find",
				"ls",
				"web_search",
				"web_fetch",
				"read_doc",
				"agent_spawn",
				"agent_send",
				"agent_stop",
			].sort(),
		);
	});

	it("summarizes every recognized tool from args", () => {
		const cases: Array<[string, unknown, string]> = [
			["read", { path: "src/a.ts" }, "src/a.ts"],
			["bash", { command: "git status" }, "git status"],
			["powershell", { command: "Get-Date" }, "Get-Date"],
			["edit", { path: "src/b.ts", edits: [] }, "src/b.ts"],
			["write", { path: "out.md", content: "hi" }, "out.md"],
			["grep", { pattern: "TODO", path: "src" }, "TODO"],
			["find", { pattern: "*.test.ts", path: "packages" }, "*.test.ts"],
			["ls", { path: "packages" }, "packages"],
			["web_search", { query: "rust web framework" }, "rust web framework"],
			["web_fetch", { url: "https://example.com/a" }, "https://example.com/a"],
			["read_doc", { path: "doc.pdf" }, "doc.pdf"],
			["agent_spawn", { label: "research", prompt: "look" }, "research"],
			["agent_send", { to: "a1", message: "hi" }, "a1"],
			["agent_stop", { agent_id: "a2" }, "a2"],
		];
		for (const [tool, args, title] of cases) {
			assert.equal(summarizeTool(tool, args, {}).title, title, `${tool} title`);
		}
	});

	it("includes duration via formatDuration when available", () => {
		const e = summarizeTool("bash", { command: "ls" }, {}, 27500);
		assert.ok(e.meta.includes("27.5s"), e.meta.join(" · "));
		const fromDetails = summarizeTool("read", { path: "x" }, { details: { startedAt: 1000, endedAt: 3500 } });
		assert.ok(fromDetails.meta.includes("2.5s"), fromDetails.meta.join(" · "));
	});

	it("reads details.data and flat details alike", () => {
		const viaData = summarizeTool(
			"web_search",
			{ query: "q" },
			{ details: { data: { channel: "exa", count: 3 } } },
			1000,
		);
		assert.ok(viaData.meta.includes("via exa"));
		assert.ok(viaData.meta.includes("3 results"));
		assert.ok(viaData.meta.includes("1.0s"));
		const viaFlat = summarizeTool("web_search", { query: "q" }, { details: { channel: "brave", count: 2 } });
		assert.ok(viaFlat.meta.includes("via brave"));
		assert.ok(viaFlat.meta.includes("2 results"));
	});

	it("falls back to details labels for agent tools", () => {
		assert.equal(
			summarizeTool("agent_spawn", { prompt: "p" }, { details: { label: "from-details" } }).title,
			"from-details",
		);
		assert.equal(
			summarizeTool("agent_stop", { agent_id: "a9" }, { details: { data: { label: "done-agent" } } }).title,
			"done-agent",
		);
	});

	it("flattens whitespace/control/ANSI in titles", () => {
		const e = summarizeTool("bash", { command: "echo  a\nb\t\x1b[31mc\x07" }, {});
		assert.equal(e.title, "echo a b c");
		assert.ok(!/[\r\n\t]/.test(e.title));
	});
});

describe("renderDockEntries", () => {
	const entry = (toolName: string, title: string, meta: string[] = []): DockEntry => ({ toolName, title, meta });

	it("renders nothing for no entries", () => {
		assert.deepEqual(renderDockEntries([], theme, 80), []);
	});

	it("renders one width-safe line per entry, no blank lines", () => {
		const lines = renderDockEntries(
			[entry("read", "packages/pi-compact/index.ts", ["1.2s"]), entry("bash", "pnpm test", ["3.0s"])],
			theme,
			40,
		);
		assert.equal(lines.length, 2);
		for (const line of lines) {
			assert.ok(visibleWidth(line) <= 40, `fits: ${JSON.stringify(strip(line))}`);
			assert.ok(strip(line).length > 0, "no blank lines");
		}
		assert.ok(strip(lines[0]).includes("read"));
		assert.ok(strip(lines[1]).includes("bash"));
	});

	it("caps width at narrow widths including CJK", () => {
		const lines = renderDockEntries([entry("bash", `${"调".repeat(50)} very long command tail`, ["10.0s"])], theme, 24);
		assert.equal(lines.length, 1);
		assert.ok(visibleWidth(lines[0]) <= 24, JSON.stringify(strip(lines[0])));
	});

	it("shows latest MAX_DOCK_ROWS plus one overflow line (max 6)", () => {
		const many = Array.from({ length: 8 }, (_, i) => entry("read", `file-${i}.ts`));
		const lines = renderDockEntries(many, theme, 80);
		assert.equal(lines.length, MAX_DOCK_ROWS + 1);
		assert.equal(strip(lines[0]), `\u2026 3 earlier tool(s)`);
		assert.ok(strip(lines[1]).includes("file-3.ts"));
		assert.ok(strip(lines[5]).includes("file-7.ts"));
		// Exactly at the cap: no overflow line.
		const exact = renderDockEntries(
			Array.from({ length: MAX_DOCK_ROWS }, (_, i) => entry("ls", `d${i}`)),
			theme,
			80,
		);
		assert.equal(exact.length, MAX_DOCK_ROWS);
	});
});

describe("entriesFromBranch", () => {
	const branch = [
		{
			type: "message",
			message: {
				role: "assistant",
				content: [
					{ type: "toolCall", id: "c1", name: "read", arguments: { path: "a.ts" } },
					{ type: "toolCall", id: "c2", name: "bash", arguments: { command: "false" } },
					{ type: "toolCall", id: "c3", name: "mystery_tool", arguments: { path: "x" } },
					{ type: "toolCall", id: "c4", name: "grep", arguments: { pattern: "foo" } },
				],
			},
		},
		{
			type: "message",
			message: {
				role: "toolResult",
				toolCallId: "c1",
				toolName: "read",
				content: [{ type: "text", text: "ok" }],
				details: {},
				isError: false,
				durationMs: 1200,
			},
		},
		{
			type: "message",
			message: {
				role: "toolResult",
				toolCallId: "c2",
				toolName: "bash",
				content: [],
				details: {},
				isError: true,
				durationMs: 50,
			},
		},
		{
			type: "message",
			message: {
				role: "toolResult",
				toolCallId: "c3",
				toolName: "mystery_tool",
				content: [],
				details: {},
				isError: false,
			},
		},
		{
			type: "message",
			message: {
				role: "toolResult",
				toolCallId: "c4",
				toolName: "grep",
				content: [],
				details: { count: 4 },
				isError: false,
				durationMs: 800,
			},
		},
		// Duplicate result for c1: deduped.
		{
			type: "message",
			message: {
				role: "toolResult",
				toolCallId: "c1",
				toolName: "read",
				content: [],
				details: {},
				isError: false,
				durationMs: 9999,
			},
		},
		// Orphan result (no call): skipped.
		{
			type: "message",
			message: { role: "toolResult", toolCallId: "zz", toolName: "ls", content: [], details: {}, isError: false },
		},
	];

	it("maps args by id, keeps successes only, dedupes, skips unknown/orphans", () => {
		const entries = entriesFromBranch(branch);
		assert.deepEqual(
			entries.map((e) => e.toolCallId),
			["c1", "c4"],
		);
		assert.equal(entries[0].title, "a.ts");
		assert.ok(entries[0].meta.includes("1.2s"));
		assert.equal(entries[1].title, "foo");
		assert.ok(entries[1].meta.includes("4 results"));
	});
});
