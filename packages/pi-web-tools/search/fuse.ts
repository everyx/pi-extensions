/**
 * pi-web-tools — the search fuse walk (SPEC 通道架构).
 *
 * The package's core concept: walk the ordered channels, fail over on
 * error, keep the LLM on results-or-terse-error while channel diagnostics
 * stay in details (错误分层). Pure composition — the HTTP/CLI lives in the
 * channel adapters, so tests drive the walk with fake channels (no keys,
 * no network).
 */

import type { ChannelId, ChannelSearchContext, SearchChannel, SearchResultItem, WebSearchParams } from "../types.js";

/** One failed channel attempt (in fuse order). */
export interface SearchFuseFailure {
	channel: string;
	error: string;
	/** Config guidance — folded into the card's rendered error text by
	 *  summarizeFailures; never in the LLM text (错误分层). */
	hint?: string;
}

/** The walk's outcome: a win (channel + results) or the failure list. */
export interface SearchFuseOutcome {
	/** The channel that answered (undefined when none did). */
	channel?: ChannelId;
	results: SearchResultItem[];
	/** Every failed attempt, in fuse order. */
	failures: SearchFuseFailure[];
}

/** Per-segment budget for the aggregate text, in code points (the ellipsis
 *  included). Channel errors can be multi-line vendor dumps of a few hundred
 *  chars each; without a bound the one-line aggregate becomes a multi-line
 *  wall and the tail-fold hides the earlier channels. The full raw error
 *  stays untouched in `failures[].error` — only this summary is truncated. */
const MAX_AGGREGATE_ERROR_CODE_POINTS = 160;

/** Collapse whitespace to single spaces and cap to the budget (code-point
 *  safe via Array.from — a UTF-16 slice could split a surrogate pair). */
function normalizeFailureError(error: string): string {
	const collapsed = error.replace(/\s+/g, " ").trim();
	const points = Array.from(collapsed);
	if (points.length <= MAX_AGGREGATE_ERROR_CODE_POINTS) return collapsed;
	return `${points
		.slice(0, MAX_AGGREGATE_ERROR_CODE_POINTS - 1)
		.join("")
		.trimEnd()}…`;
}

/**
 * The two texts an all-channels-failed outcome needs: `message` for the LLM
 * fallback (bounded single-line aggregate naming every failed channel),
 * `detail` for the card. The hints are config guidance — only the user can
 * act on them — so they ride the detail text (`details.error` is the one
 * details field the card renders; a `hint` field nothing reads is written
 * to nobody), but they come FIRST: the card tail-folds its error block
 * (collapsed shows the bottom lines), so the aggregate must be last or a
 * long hint — or a narrow terminal — pushes the true all-channels summary
 * out of view. Bounded + last keeps the *conclusion* visible; it does not
 * promise arbitrary-length raw errors fit verbatim (full text: failures[]).
 */
export function summarizeFailures(failures: SearchFuseFailure[]): { message: string; detail: string } {
	const message = `All search channels failed: ${failures
		.map((f) => `${f.channel} (${normalizeFailureError(f.error)})`)
		.join("; ")}`;
	const hints = failures.map((f) => f.hint).filter((h): h is string => Boolean(h));
	return { message, detail: hints.length ? `${hints.join("\n")}\n${message}` : message };
}

/** Channels that are available AND can honor this exact request, in fuse
 *  order (async: a channel may probe its own availability on first use)
 *  cached inside its adapter). */
export async function candidatesFor(params: WebSearchParams, channels: SearchChannel[]): Promise<SearchChannel[]> {
	const out: SearchChannel[] = [];
	for (const c of channels) {
		if ((await c.available()) && c.supports(params)) out.push(c);
	}
	return out;
}

/** Walk the fuse: try each candidate in order until one answers.
 *  `onAttempt` fires before each channel (the caller surfaces the live card
 *  state — the fuse itself has no UI). */
export async function searchFuse(
	params: WebSearchParams,
	channels: SearchChannel[],
	ctx: ChannelSearchContext & { onAttempt?: (channel: ChannelId) => void },
): Promise<SearchFuseOutcome> {
	const failures: SearchFuseFailure[] = [];
	for (const c of await candidatesFor(params, channels)) {
		ctx.onAttempt?.(c.id);
		try {
			const results = await c.search(params, { signal: ctx.signal });
			return { channel: c.id, results, failures };
		} catch (err) {
			const error = err instanceof Error ? err.message : String(err);
			// Config guidance travels in details (UI), never in LLM text
			// (SPEC 错误分层: LLM 不含安装/配置指引).
			const maybeHint = (err as { hint?: unknown }).hint;
			failures.push({ channel: c.id, error, ...(typeof maybeHint === "string" ? { hint: maybeHint } : {}) });
		}
	}
	return { results: [], failures };
}
