/**
 * pi-compact — pure tool summaries + dock rendering + branch reconstruction.
 *
 * `summarizeTool` turns (toolName, args, result, durationMs) into a one-line
 * dock entry's data. It is pure: no theme, no width. Width safety lives at
 * the single render exit (`renderDockEntries`), through pi-ui's width
 * helpers — the same rule as every other pi-ui surface.
 */

import type { Theme } from "@earendil-works/pi-coding-agent";
import { replaceControlCharacters, stripTerminalSequences } from "@earendil-works/pi-tui";
import { formatDuration } from "@everyx/pi-ui/spinner.js";
import { fitMetaRow, safeTitle, structRow } from "@everyx/pi-ui/width.js";

/** Tools compact mode recognizes. Unknown tools are never touched. */
export const RECOGNIZED_TOOLS: ReadonlySet<string> = new Set([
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
]);

/** How many entries the dock shows; older ones fold into one overflow line. */
export const MAX_DOCK_ROWS = 5;

/** One completed tool call, as a dock row's data. */
export interface DockEntry {
	toolName: string;
	/** Flattened single-line title (command, path, query, label…). */
	title: string;
	/** Concise meta segments (counts, channel, duration last). */
	meta: string[];
	/** Tool call id when known (branch reconstruction / live capture). */
	toolCallId?: string;
}

type Rec = Record<string, unknown>;

function asRec(v: unknown): Rec {
	return v && typeof v === "object" && !Array.isArray(v) ? (v as Rec) : {};
}

/** Strip ANSI/control sequences and collapse whitespace to single spaces. */
function flatten(s: string): string {
	return replaceControlCharacters(stripTerminalSequences(s)).replace(/\s+/g, " ").trim();
}

function str(v: unknown): string {
	return typeof v === "string" ? flatten(v) : "";
}

function num(v: unknown): number | undefined {
	return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

/**
 * Effective details: `details.data` (pi-ui view channel) merged under the
 * flat details, so both shapes summarize the same way.
 */
function effectiveDetails(result: unknown): Rec {
	const r = asRec(result);
	const details = asRec(r.details);
	const data = asRec(details.data);
	return { ...details, ...data };
}

function titleFor(toolName: string, args: Rec, d: Rec): string {
	switch (toolName) {
		case "bash":
		case "powershell":
			return str(args.command) || str(d.command);
		case "read":
		case "read_doc":
		case "edit":
		case "write":
		case "ls":
			return str(args.path) || str(d.path);
		case "grep":
			return str(args.pattern) || str(args.path);
		case "find":
			return str(args.pattern) || str(args.path);
		case "web_search":
			return str(args.query) || str(d.query);
		case "web_fetch":
			return str(args.url) || str(d.finalUrl) || str(d.url);
		case "agent_spawn":
			return str(d.label) || str(args.label) || str(args.prompt);
		case "agent_send":
			return str(d.label) || str(args.to);
		case "agent_stop":
			return str(d.label) || str(args.agent_id) || str(args.agentId);
		default:
			return str(args.path) || str(args.command) || str(args.query) || str(args.pattern) || str(args.url);
	}
}

function countMeta(d: Rec): string[] {
	const out: string[] = [];
	const count = num(d.count);
	if (count != null) out.push(`${count} results`);
	else if (Array.isArray(d.results)) out.push(`${d.results.length} results`);
	const matches = num(d.matches);
	if (matches != null) out.push(`${matches} matches`);
	const files = num(d.files);
	if (files != null) out.push(`${files} files`);
	const lines = num(d.lines);
	if (lines != null) out.push(`${lines} lines`);
	return out;
}

/**
 * Summarize one completed tool call into dock-row data.
 * `result` is the tool result ({ details, content? }); `durationMs` is the
 * execution time when the caller knows it (toolResult message / live end
 * event), falling back to details startedAt→endedAt.
 */
export function summarizeTool(toolName: string, args: unknown, result?: unknown, durationMs?: number): DockEntry {
	const a = asRec(args);
	const d = effectiveDetails(result);
	const meta: string[] = [];

	if (toolName === "web_search") {
		if (str(d.channel)) meta.push(`via ${str(d.channel)}`);
	}
	if (toolName === "agent_spawn") {
		if (str(d.model) || str(a.model)) meta.push(str(d.model) || str(a.model));
		if (str(d.thinking) || str(a.thinking)) meta.push(str(d.thinking) || str(a.thinking));
	}
	if (toolName === "agent_send" && str(d.to)) meta.push(`to ${str(d.to)}`);
	if ((toolName === "grep" || toolName === "find") && str(a.path)) meta.push(str(a.path));
	if (toolName === "web_fetch" && str(d.contentType)) meta.push(str(d.contentType));
	meta.push(...countMeta(d));

	let dur = num(durationMs);
	if (dur == null) {
		const started = num(d.startedAt);
		const ended = num(d.endedAt);
		if (started != null && ended != null && ended >= started) dur = ended - started;
	}
	if (dur != null) meta.push(formatDuration(dur));

	return { toolName, title: titleFor(toolName, a, d), meta };
}

/** Structural view of a session entry (branch entries are pi's SessionEntry). */
interface BranchEntryLike {
	type?: unknown;
	message?: {
		role?: unknown;
		content?: unknown;
		toolCallId?: unknown;
		toolName?: unknown;
		details?: unknown;
		isError?: unknown;
		durationMs?: unknown;
		nestedCalls?: unknown;
	};
}

/**
 * Rebuild dock entries from a session branch: assistant toolCall args by id,
 * then successful toolResult messages (recognized only, errors excluded,
 * nested-call records skipped, deduped by toolCallId) in transcript order.
 */
export function entriesFromBranch(branch: readonly unknown[]): DockEntry[] {
	const argsById = new Map<string, { toolName: string; args: unknown }>();
	for (const raw of branch) {
		const e = raw as BranchEntryLike;
		if (e?.type !== "message") continue;
		const m = e.message;
		if (m?.role !== "assistant" || !Array.isArray(m.content)) continue;
		for (const c of m.content as Rec[]) {
			if (c?.type !== "toolCall" || typeof c.id !== "string" || typeof c.name !== "string") continue;
			if (!RECOGNIZED_TOOLS.has(c.name)) continue;
			argsById.set(c.id, { toolName: c.name, args: c.arguments });
		}
	}
	const seen = new Set<string>();
	const out: DockEntry[] = [];
	for (const raw of branch) {
		const e = raw as BranchEntryLike;
		if (e?.type !== "message") continue;
		const m = e.message;
		if (m?.role !== "toolResult") continue;
		if (m.isError) continue;
		if (typeof m.toolCallId !== "string" || typeof m.toolName !== "string") continue;
		if (!RECOGNIZED_TOOLS.has(m.toolName)) continue;
		if (seen.has(m.toolCallId)) continue;
		const call = argsById.get(m.toolCallId);
		if (!call || call.toolName !== m.toolName) continue;
		seen.add(m.toolCallId);
		const entry = summarizeTool(m.toolName, call.args, { details: m.details }, num(m.durationMs));
		entry.toolCallId = m.toolCallId;
		out.push(entry);
	}
	return out;
}

/**
 * Render dock rows: at most MAX_DOCK_ROWS entries (latest, chronological)
 * plus one muted overflow line when truncated — 6 physical lines max, no
 * blank lines, every line width-safe through pi-ui's width helpers.
 */
export function renderDockEntries(entries: readonly DockEntry[], theme: Theme, width: number): string[] {
	if (entries.length === 0) return [];
	const overflow = Math.max(0, entries.length - MAX_DOCK_ROWS);
	const shown = overflow > 0 ? entries.slice(entries.length - MAX_DOCK_ROWS) : entries;
	const lines: string[] = [];
	if (overflow > 0) {
		lines.push(
			structRow({
				prefix: "",
				content: `\u2026 ${overflow} earlier tool(s)`,
				width,
				styleContent: (c) => theme.fg("muted", c),
			}),
		);
	}
	for (const entry of shown) {
		const icon = theme.fg("success", "\u2713");
		const name = theme.fg("toolTitle", theme.bold(entry.toolName));
		const title = safeTitle(entry.title || undefined);
		const hasTitle = title !== "(untitled)" && title !== "";
		const prefix = hasTitle ? `${icon} ${name} ` : `${icon} ${name}`;
		const fitted = fitMetaRow({ prefix, meta: entry.meta, width });
		lines.push(
			structRow({
				prefix,
				content: hasTitle ? title : "",
				suffix: fitted.suffix ? theme.fg("muted", fitted.suffix) : "",
				width,
				styleContent: (c) => theme.fg("bashMode", c),
			}),
		);
	}
	return lines;
}
