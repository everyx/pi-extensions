/**
 * pi-web-tools — extension entry: registers web_search + web_fetch.
 *
 * web_search routes across HTTP search providers in fuse order
 * (tinyfish → exa → tavily → firecrawl) and falls through on failure; the
 * Availability follows key presence, never a setting: a channel whose key
 * resolves (environment variable, else `web-tools.json`) is a candidate. The LLM sees results or a terse error; channel echo,
 * hints and diagnostics live in details (UI-visible). SPEC.md is the doc.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { webFetch } from "./fetch/fetch.js";
import { buildWebSearchSchema, type WebFetchParams, WebFetchParamsSchema } from "./schema.js";
import { CHANNELS } from "./search/channels.js";
import { type SearchFuseFailure, searchFuse, summarizeFailures } from "./search/fuse.js";
import type {
	ChannelId,
	FetchToolData,
	SearchResultItem,
	SearchToolData,
	WebFetchResult,
	WebSearchParams,
} from "./types.js";
import { fetchView, searchView } from "./views.js";

// ── Result formatting (LLM-facing, token friendly) ───────────────

function formatResults(result: SearchResultItem[]): string {
	if (result.length === 0) return "No results.";
	return result
		.map((r, i) => {
			const meta = [r.pageAge, r.author].filter(Boolean).join(" · ");
			const head = meta ? `${i + 1}. ${r.title} (${meta})` : `${i + 1}. ${r.title}`;
			return `${head}\n   ${r.url}${r.snippet ? `\n   ${r.snippet}` : ""}`;
		})
		.join("\n");
}

/** build the final tool result. */
function finalizeResult(
	result: SearchResultItem[],
	channel: ChannelId,
	params: WebSearchParams,
	startedAt: number,
): { content: { type: "text"; text: string }[]; details: Record<string, unknown>; isError: boolean } {
	return {
		content: [{ type: "text", text: formatResults(result) }],
		details: {
			data: {
				results: result,
				channel,
				...(params.locale ? { locale: params.locale } : {}),
				count: result.length,
				startedAt,
				endedAt: Date.now(),
			} satisfies SearchToolData,
		},
		isError: false,
	};
}

// ── web_search ───────────────────────────────────────────────────

type ToolResult = {
	content: { type: "text"; text: string }[];
	details: Record<string, unknown>;
	isError: boolean;
};

/** Shape an all-channels-failed search into the tool result. Pure on purpose
 *  (like fetchToolResult): the LLM text is the aggregate naming every failed
 *  channel — never just the last one's error, which read as if the earlier
 *  channels had not been tried — while `details.error` carries the bounded
 *  aggregate plus the UI-only config hints (hints first, aggregate last, so
 *  the tail-folded collapsed card still shows the aggregate line). */
export function searchFailureResult(
	failures: SearchFuseFailure[],
	params: WebSearchParams,
	startedAt: number,
): ToolResult {
	const { message, detail } = summarizeFailures(failures);
	return {
		content: [{ type: "text", text: message }],
		details: { error: detail, failures, query: params.query, startedAt, endedAt: Date.now() },
		isError: true,
	};
}

async function executeSearch(
	params: WebSearchParams,
	signal: AbortSignal | undefined,
	onUpdate:
		| ((update: { content: { type: "text"; text: string }[]; details: Record<string, unknown> }) => void)
		| undefined,
): Promise<ToolResult> {
	const startedAt = Date.now();
	if (!params.query?.trim()) {
		return {
			content: [{ type: "text", text: "`query` is required." }],
			details: { error: "`query` is required." },
			isError: true,
		};
	}

	const out = await searchFuse(params, CHANNELS, {
		signal,
		// Surface the channel being tried on the live card (updates if a
		// failure falls through to the next candidate).
		onAttempt: (channel) =>
			onUpdate?.({
				content: [{ type: "text", text: `Searching "${params.query}" via ${channel}\u2026` }],
				details: { query: params.query, channel },
			}),
	});

	if (out.channel) {
		return finalizeResult(out.results, out.channel, params, startedAt);
	}
	if (out.failures.length === 0) {
		return {
			content: [{ type: "text", text: "No search channel is available." }],
			details: { error: "No search channel is available.", query: params.query },
			isError: true,
		};
	}
	return searchFailureResult(out.failures, params, startedAt);
}

// ── web_fetch ────────────────────────────────────────────────────

/** Shape one fetch into the tool result pi renders.
 *
 *  Pure on purpose: the interesting diagnostics (which renderer answered, why
 *  the fuse ran, what the others said) live only in `details`, and a test that
 *  stops at `webFetch` cannot see whether they survived the trip. */
export function fetchToolResult(
	result: WebFetchResult,
	url: string,
	startedAt: number,
): {
	content: ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[];
	details: Record<string, unknown>;
	isError: boolean;
} {
	if (result.error) {
		return {
			content: [{ type: "text", text: result.error }],
			details: {
				error: result.error,
				url,
				// Why each renderer declined — the case where every one of them
				// failed is exactly when this matters.
				rendererFailures: result.rendererFailures,
				startedAt,
				endedAt: Date.now(),
			},
			isError: true,
		};
	}
	// LLM-visible markers (preview pointer / not-inlined) are shaped by the
	// fetch layer — here the title prefix is the only addition.
	const text = result.title ? `${result.title}\n\n${result.content}` : result.content;
	const content: ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[] = [
		{ type: "text", text },
	];
	if (result.image) {
		content.push({ type: "image", data: result.image.data, mimeType: result.image.mimeType });
	}
	return {
		content,
		details: {
			data: {
				title: result.title,
				// UI expand (ctrl+o) renders the FULL text; the collapsed card
				// stays header-only (read-like) with a one-line expand hint
				// (details never reaches the model — pi's UI-only channel).
				content: result.fullContent ?? result.content,
				outputPath: result.outputPath,
				contentType: result.contentType,
				// Which fuse renderer delivered it, why the fuse ran, and what the
				// others said — card diagnostics; the model already has the text.
				renderer: result.renderer,
				renderReason: result.renderReason,
				rendererFailures: result.rendererFailures,
				// The renderer's own caveat about the content it did hand back.
				renderWarning: result.renderWarning,
				// A redirect the caller did not ask for is worth seeing without
				// reading the body: the chain lives on the card, the final URL is
				// also stated in the content.
				redirects: result.redirects,
				startedAt,
				endedAt: Date.now(),
			} satisfies FetchToolData,
		},
		isError: false,
	};
}

async function executeFetch(args: WebFetchParams, signal: AbortSignal | undefined) {
	const startedAt = Date.now();
	const result = await webFetch(args.url, { raw: args.raw, signal });
	return fetchToolResult(result, args.url, startedAt);
}

// ── Extension registration ───────────────────────────────────────

export default function (pi: ExtensionAPI) {
	// Re-attach isError for tool results (pi drops the execute() isError flag
	// for normal returns — same pattern as pi-subagent).
	pi.on("tool_result", async (event) => {
		if (event.toolName !== "web_search" && event.toolName !== "web_fetch") return undefined;
		const details = event.details as { error?: unknown } | undefined;
		if (!details || details.error === undefined) return undefined;
		return { isError: true };
	});

	pi.registerTool({
		name: "web_search",
		label: "Search the Web",
		description: "Search the web for current or external information.",
		promptSnippet: "Search the web",
		promptGuidelines: ["Write the query in the language whose results you want."],
		parameters: buildWebSearchSchema(),
		...searchView,
		async execute(_toolCallId, raw, signal, onUpdate) {
			return executeSearch(raw as WebSearchParams, signal, onUpdate);
		},
	});

	pi.registerTool({
		name: "web_fetch",
		label: "Fetch a URL",
		description: "Fetch a URL and return its content, converted to readable Markdown when applicable.",
		promptSnippet: "Fetch a URL",
		promptGuidelines: ["Prefer web_fetch over bash curl for plain HTML pages — it returns clean Markdown."],
		parameters: WebFetchParamsSchema,
		...fetchView,
		async execute(_toolCallId, raw, signal) {
			const args = raw as WebFetchParams;
			return executeFetch(args, signal);
		},
	});
}
