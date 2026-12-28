/**
 * pi-web-tools — Exa channel.
 *
 * Free-first, key as escalation (SPEC: Exa MCP 零配置 + API key 双模):
 *   - bare queries (query + numResults only) try the keyless MCP endpoint
 *     (mcp.exa.ai, JSON-RPC web_search_exa) FIRST — even when EXA_API_KEY
 *     exists, because the free tier (3 qps / 150 calls/day) should be spent
 *     before credits. The official exa-js SDK requires a key, so the MCP
 *     mode stays a hand-rolled call (SSE response). Only an MCP failure
 *     escalates to the keyed SDK, and never after the caller cancels.
 *   - filtered/localized/recency queries are not keyless-compatible: with a
 *     key they go straight to the official SDK (exa-js), full param surface
 *     incl. userLocation (Exa's market param — the Bing mkt/cc equivalent
 *     per exa's own migration guide); without a key the channel is skipped
 *     (exaSupports) rather than silently dropping the filters.
 */

import Exa from "exa-js";
import { apiKey } from "../../config.js";
import { isoToRelativeAge } from "../../date.js";
import { fetchWithTimeout } from "../../http.js";
import { createRateLimiter } from "../../rate-limit.js";
import type { ChannelSearchContext, SearchResultItem, WebSearchParams } from "../../types.js";
import { parseLocale } from "../bcp47.js";
import { recencyToExa } from "../recency.js";

const EXA_MCP_URL = "https://mcp.exa.ai/mcp";
const DEFAULT_RESULTS = 5;

// Exa MCP (keyless) is rate-limited to 3 qps / 150 calls per day (researched).
const mcpLimiter = createRateLimiter(3);

function exaApiKey(): string | null {
	const key = apiKey("exa");
	return key && key.length > 0 ? key : null;
}

/** Keyless MCP can only honor bare queries (query + numResults). */
function exaKeylessCompatible(params: WebSearchParams): boolean {
	return !params.allowed_domains?.length && !params.blocked_domains?.length && !params.recency && !params.locale;
}

/** Whether this channel can honor the request as-is. Keyless MCP only
 *  exposes query + numResults — filtered/localized requests need the keyed
 *  REST surface, so keyless skips them instead of silently dropping filters. */
export function exaSupports(params: WebSearchParams): boolean {
	if (exaApiKey()) return true;
	return exaKeylessCompatible(params);
}

const EXA_KEYLESS_RATE_LIMIT_MESSAGE = "Exa keyless MCP rate limit reached";
const EXA_KEYLESS_RATE_LIMIT_HINT =
	"Set EXA_API_KEY for dedicated Exa limits and credits (create one at https://dashboard.exa.ai/mcp-key).";

/** Keyless rate-limit failure: concise LLM-safe message, config guidance in a
 *  UI-only `hint` (SPEC 错误分层) — the vendor's long free-MCP upsell must
 *  never reach the model or push the real error out of the collapsed card. */
class ExaKeylessRateLimitError extends Error {
	readonly hint = EXA_KEYLESS_RATE_LIMIT_HINT;
	constructor() {
		super(EXA_KEYLESS_RATE_LIMIT_MESSAGE);
	}
}

function isExaKeylessRateLimitText(text: string): boolean {
	return /rate\s*limit|too many requests|free mcp/i.test(text);
}

/** Vendor error text can be a multi-paragraph upsell; collapse it to one line
 *  so prefixes stay scannable and the card's tail-fold shows the real error. */
function collapseErrorText(text: string): string {
	return text.replace(/\s+/g, " ").trim().slice(0, 300);
}

function isCancellation(err: unknown): boolean {
	return (
		err instanceof Error &&
		(err.name === "AbortError" || /\babort(ed)?\b|\bcancelled\b|\bcanceled\b/i.test(err.message))
	);
}

interface ExaMcpRpcResponse {
	result?: {
		content?: Array<{ type?: string; text?: string }>;
		isError?: boolean;
	};
	error?: { code?: number; message?: string };
}

/** The AbortError a cancelled caller sees (preserving the signal's own
 *  AbortError reason when it carries one). */
function abortError(signal: AbortSignal): Error {
	const reason: unknown = signal.reason;
	if (reason instanceof Error && reason.name === "AbortError") return reason;
	const err = new Error("The operation was aborted");
	err.name = "AbortError";
	return err;
}

/** Race a promise against the caller's abort signal: once cancelled the
 *  caller stops waiting (no success surfaces after cancellation), while a
 *  late settle of the underlying promise is simply dropped — its handlers
 *  here keep a late rejection from going unhandled. This cannot cancel the
 *  SDK's inner network request, only the wait for it. */
function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
	if (!signal) return promise;
	if (signal.aborted) return Promise.reject(abortError(signal));
	return new Promise<T>((resolve, reject) => {
		const onAbort = () => reject(abortError(signal));
		signal.addEventListener("abort", onAbort, { once: true });
		promise.then(
			(value) => {
				signal.removeEventListener("abort", onAbort);
				resolve(value);
			},
			(err: unknown) => {
				signal.removeEventListener("abort", onAbort);
				reject(err);
			},
		);
	});
}

export async function searchWithExa(params: WebSearchParams, ctx: ChannelSearchContext): Promise<SearchResultItem[]> {
	const key = exaApiKey();
	if (!exaKeylessCompatible(params)) {
		if (!key) throw new Error("internal error: keyless Exa cannot honor filtered queries");
		return searchExaSdk(params, key, ctx.signal);
	}
	try {
		return await searchExaMcp(params, ctx);
	} catch (err) {
		// No key: the MCP error is the answer. With a key: escalate to the keyed
		// SDK — unless the caller cancelled, which must never spend a credit.
		if (!key || ctx.signal?.aborted || isCancellation(err)) throw err;
		return searchExaSdk(params, key, ctx.signal);
	}
}

// ── key mode: official SDK (exa-js) ─────────────────────────────

async function searchExaSdk(
	params: WebSearchParams,
	apiKey: string,
	signal?: AbortSignal,
): Promise<SearchResultItem[]> {
	// Never start a paid request for a caller who already cancelled.
	if (signal?.aborted) throw abortError(signal);
	const exa = new Exa(apiKey);
	const { country } = parseLocale(params.locale);
	const response = await raceWithAbort(
		exa.search(params.query, {
			type: "auto",
			numResults: DEFAULT_RESULTS,
			...(params.allowed_domains?.length ? { includeDomains: params.allowed_domains } : {}),
			...(params.blocked_domains?.length ? { excludeDomains: params.blocked_domains } : {}),
			...(params.recency ? { startPublishedDate: recencyToExa(params.recency) } : {}),
			...(country ? { userLocation: country } : {}),
			contents: { highlights: true },
		}),
		signal,
	);

	const results: SearchResultItem[] = (response.results ?? [])
		.filter((r) => r?.url)
		.map((r) => ({
			title: r.title || "",
			url: r.url,
			snippet: (r.highlights ?? []).join("\n"),
			...(r.publishedDate ? { pageAge: isoToRelativeAge(r.publishedDate) } : {}),
			...(r.author ? { author: r.author } : {}),
		}));
	return results;
}

// ── keyless mode: MCP (SSE) — no official SDK for this path ─────

async function searchExaMcp(params: WebSearchParams, ctx: ChannelSearchContext): Promise<SearchResultItem[]> {
	return mcpLimiter.run(() => searchExaMcpInner(params, ctx));
}

async function searchExaMcpInner(params: WebSearchParams, ctx: ChannelSearchContext): Promise<SearchResultItem[]> {
	const response = await fetchWithTimeout(
		EXA_MCP_URL,
		{
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Accept: "application/json, text/event-stream",
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: {
					name: "web_search_exa",
					arguments: {
						// MCP web_search_exa exposes only query + numResults (researched).
						query: params.query,
						numResults: DEFAULT_RESULTS,
					},
				},
			}),
		},
		{ signal: ctx.signal },
	);

	if (!response.ok) {
		const text = await response.text().catch(() => "");
		if (response.status === 429 || isExaKeylessRateLimitText(text)) throw new ExaKeylessRateLimitError();
		throw new Error(`Exa MCP error ${response.status}: ${collapseErrorText(text)}`);
	}

	// MCP streams the result as SSE (event: message / data: {jsonrpc…}).
	const body = await response.text();
	const parsed = parseMcpResponse(body);
	if (parsed.error) {
		const raw = parsed.error.message || "Unknown error";
		if (isExaKeylessRateLimitText(raw)) throw new ExaKeylessRateLimitError();
		const code = typeof parsed.error.code === "number" ? ` ${parsed.error.code}` : "";
		throw new Error(`Exa MCP error${code}: ${collapseErrorText(raw)}`);
	}
	if (parsed.result?.isError) {
		const message =
			parsed.result.content
				?.filter((c) => c.type === "text" && c.text)
				.map((c) => c.text)
				.join("\n") || "Exa MCP tool error";
		if (isExaKeylessRateLimitText(message)) throw new ExaKeylessRateLimitError();
		throw new Error(`Exa MCP error: ${collapseErrorText(message)}`);
	}

	const content = parsed.result?.content ?? [];
	const text = content
		.filter((c) => c.type === "text" && c.text)
		.map((c) => c.text)
		.join("\n\n");
	const results = parseMcpResults(text);
	return results;
}

/** Parse the MCP SSE body (data: lines) into a JSON-RPC response. */
function parseMcpResponse(body: string): ExaMcpRpcResponse {
	const dataLines = body
		.split("\n")
		.filter((line) => line.startsWith("data:"))
		.map((line) => line.slice(5).trim())
		.filter(Boolean);

	for (const payload of dataLines) {
		try {
			const candidate = JSON.parse(payload) as ExaMcpRpcResponse;
			if (candidate?.result || candidate?.error) return candidate;
		} catch {
			// skip malformed lines
		}
	}
	try {
		const candidate = JSON.parse(body) as ExaMcpRpcResponse;
		if (candidate?.result || candidate?.error) return candidate;
	} catch {
		// not plain JSON
	}
	throw new Error("Exa MCP returned an empty response");
}

/** Parse Exa MCP web_search_exa text output.
 *
 * Format is plain text per result:
 *   Title: …
 *   URL: …
 *   Published: …
 *   Author: …
 *   Highlights:
 *   …
 * (older JSON lines may also appear — both are handled).
 */
function parseMcpResults(text: string): SearchResultItem[] {
	const items: SearchResultItem[] = [];

	// JSON-lines form first.
	for (const line of text.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed.startsWith("{")) continue;
		try {
			const obj = JSON.parse(trimmed) as {
				title?: string;
				url?: string;
				text?: string;
				publishedDate?: string;
				author?: string;
			};
			if (obj.url) {
				items.push({
					title: obj.title || "",
					url: obj.url,
					snippet: obj.text || "",
					...(obj.publishedDate ? { pageAge: isoToRelativeAge(obj.publishedDate) } : {}),
					...(obj.author ? { author: obj.author } : {}),
				});
			}
		} catch {
			// skip malformed lines
		}
	}
	if (items.length > 0) return items;

	// Plain text form: consecutive blocks of Title:/URL:/… separated by blanks.
	const blocks = text.split(/\n\s*\n/);
	for (const block of blocks) {
		const title = block.match(/Title:\s*(.+)/)?.[1]?.trim();
		const url = block.match(/URL:\s*(\S+)/)?.[1]?.trim();
		if (!url || !title) continue;
		const highlight = block.match(/Highlights:\s*\n([\s\S]*)/)?.[1]?.trim();
		const published = block.match(/Published:\s*(\S+)/)?.[1]?.trim();
		const author = block.match(/Author:\s*(.+)/)?.[1]?.trim();
		items.push({
			title,
			url,
			snippet: highlight ?? "",
			...(published && published !== "N/A" ? { pageAge: isoToRelativeAge(published) } : {}),
			...(author && author !== "N/A" ? { author } : {}),
		});
	}
	return items;
}
