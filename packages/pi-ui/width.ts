/**
 * Width safety — the single exit for pi-ui's self-rendered rows.
 *
 * pi crashes on any rendered line wider than the terminal (visibleWidth is
 * its crash metric), and newlines collapse to zero width — so flattening,
 * capping and alignment live here, single-pointed. Callers decide what the
 * content is and whether it may wrap (multi-line content belongs in Text
 * components, which wrap); a structRow is one physical line that always fits.
 */

import { replaceControlCharacters, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";

/** Collapse whitespace and cut long tails to `max` columns (ellipsis prefix). */
export function clipTail(s: string, max = 60): string {
	const clean = s.replace(/\s+/g, " ").trim();
	if (visibleWidth(clean) <= max) return clean;
	const chars = [...clean];
	let w = 0;
	let tail = "";
	for (let i = chars.length - 1; i >= 0; i--) {
		const cw = visibleWidth(chars[i]);
		if (w + cw > max - 1) break;
		tail = chars[i] + tail;
		w += cw;
	}
	return `\u2026${tail}`;
}

/** Cut plain text to `max` columns keeping the head, trailing ellipsis. */
export function capPlain(s: string, max: number): string {
	if (visibleWidth(s) <= max) return s;
	let w = 0;
	let head = "";
	for (const ch of s) {
		const cw = visibleWidth(ch);
		if (w + cw > max - 1) break;
		head += ch;
		w += cw;
	}
	return `${head}\u2026`;
}

/**
 * Task title, rendered safe for a single quoted line: tabs/newlines are
 * flattened and embedded double quotes neutralized (so quotes around the
 * title can't be broken). Pass `max` to also cap the width with a trailing
 * ellipsis (single-line contexts without a wrap fallback); omit it where the
 * renderer wraps long lines (card headers — bash-style full display).
 */
export function safeTitle(title: string | undefined, max?: number): string {
	const flat = (title ?? "(untitled)")
		.replace(/[\r\n\t]+/g, " ")
		.replace(/"/g, "'")
		.trim();
	if (max === undefined) return flat;
	return capPlain(flat, max);
}

/** One segment of a status widget suffix: plain text, sanitized for a single line. */
function metaSegment(value: string): string {
	return replaceControlCharacters(stripTerminalSequences(value)).replace(/\s+/g, " ").trim();
}

/**
 * Sanitize and trim identity-meta segments, dropping blanks/ANSI-only/control-only
 * entries. Returns undefined when nothing usable remains.
 */
export function normalizeMeta(parts?: readonly string[]): string[] | undefined {
	const normalized = (parts ?? []).map(metaSegment).filter(Boolean);
	return normalized.length > 0 ? normalized : undefined;
}

/**
 * Budget a widget title-line suffix for its remaining columns: one muted paren
 * group ` (meta · status)` with identity meta first and live state last.
 *
 * Priority is width safety > status > meta > title breathing room: status is
 * never truncated (dropped when its wrapper cannot fit), meta is head-capped
 * and dropped when it would leave too little title (`MIN_TITLE`; a long model
 * may therefore hide thinking), and the caller still assembles the final line
 * through structRow. Returns the plain suffix (unstyled) and its column width.
 */
export function fitMetaRow(opts: { prefix: string; meta?: readonly string[]; status?: string; width: number }): {
	suffix: string;
	suffixWidth: number;
} {
	const minTitle = 8;
	const wrapperCost = 3; // " (" + ")"
	const joinCost = 3; // " · "
	const prefixWidth = visibleWidth(opts.prefix);
	const budget = Math.max(0, opts.width - prefixWidth);

	const metaParts = normalizeMeta(opts.meta) ?? [];
	const statusText = opts.status === undefined ? "" : metaSegment(opts.status);
	const statusLen = visibleWidth(statusText);
	const keepStatus = statusText !== "" && wrapperCost + statusLen <= budget;

	const metaText = metaParts.join(" \u00b7 ");
	let metaOut = "";
	if (metaText !== "") {
		const metaMax = keepStatus
			? budget - wrapperCost - statusLen - joinCost - minTitle
			: budget - wrapperCost - minTitle;
		if (metaMax > 1) metaOut = capPlain(metaText, metaMax);
	}

	const parts = [metaOut, keepStatus ? statusText : ""].filter(Boolean);
	let suffix = parts.length > 0 ? ` (${parts.join(" \u00b7 ")})` : "";
	let suffixWidth = visibleWidth(suffix);
	if (suffixWidth > budget) {
		suffix = "";
		suffixWidth = 0;
	}
	return { suffix, suffixWidth };
}

/**
 * One structural row that always fits `width`:
 *
 *   [prefix] content [suffix]
 *
 * - `prefix` fixes the alignment (styled OK; visibleWidth skips ANSI).
 * - `content` is plain text — flattened and capped to exactly what's left,
 *   zero safety margin (same metric as pi's crash check).
 * - `suffix` is right-side text that must stay visible (live meta), styled OK.
 *
 * Which end of over-long content to sacrifice is the caller's call:
 * "head" (default) keeps the beginning (titles); "tail" keeps the latest
 * (activity streams, pi-bash style).
 */
export function structRow(opts: {
	prefix: string;
	content: string;
	suffix?: string;
	width: number;
	keep?: "head" | "tail";
	styleContent?: (capped: string) => string;
}): string {
	const flat = opts.content.replace(/[\r\n\t]+/g, " ").trim();
	const avail = Math.max(0, opts.width - visibleWidth(opts.prefix) - visibleWidth(opts.suffix ?? ""));
	const capped = opts.keep === "tail" ? clipTail(flat, avail) : capPlain(flat, avail);
	return `${opts.prefix}${opts.styleContent ? opts.styleContent(capped) : capped}${opts.suffix ?? ""}`;
}
