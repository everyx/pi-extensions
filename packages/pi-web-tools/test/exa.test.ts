/**
 * Tests for the Exa adapter (search/api/exa.ts): the keyless MCP path
 * (request shape + SSE/plain-text/JSON-lines parsing — the format-fragile
 * free-first path), the keyed SDK param mapping, and the escalation rule
 * (bare queries try MCP first even with a key; MCP failure falls back to
 * the keyed SDK, cancellation never does). HTTP is stubbed at the global
 * fetch boundary — installed before exa-js loads so the SDK's captured
 * fetch reference is the stub.
 */

import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { before, describe, it } from "node:test";
import { resetKeysCache } from "../config.js";
import { withEnvVars } from "./env.js";

interface Capture {
	url: string;
	headers: Record<string, string>;
	body: Record<string, unknown>;
}

let script: Array<{ status?: number; body?: unknown; text?: string; error?: Error; hold?: boolean }> = [];
const captures: Capture[] = [];
let call = 0;

// Persistent stub: exa-js captures global.fetch at module load, so install
// this at the top of the file (before the dynamic import below) and swap
// `script` per test.
globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
	const step = script[Math.min(call, script.length - 1)] ?? script[0];
	captures.push({
		url: String(input),
		headers: (init?.headers ?? {}) as Record<string, string>,
		body: JSON.parse((init?.body as string) ?? "{}"),
	});
	call++;
	if (step.hold) return new Promise<Response>(() => {}); // never settles (in-flight abort tests)
	if (step.error) throw step.error;
	return new Response(step.text ?? JSON.stringify(step.body ?? {}), { status: step.status ?? 200 });
}) as typeof fetch;

let exa: typeof import("../search/api/exa.js");
async function loadExa(): Promise<typeof import("../search/api/exa.js")> {
	exa ??= await import("../search/api/exa.js");
	return exa;
}

// Empty agent dir: a real web-tools.json must never leak a key into a test
// that means "no key" (and resetKeysCache drops any earlier cached read).
const EMPTY_AGENT_DIR = mkdtempSync(join(tmpdir(), "pi-web-tools-exa-test-"));

function withEnv(key: string | undefined, fn: () => Promise<void>): Promise<void> {
	return withEnvVars({ EXA_API_KEY: key, PI_CODING_AGENT_DIR: EMPTY_AGENT_DIR }, async () => {
		resetKeysCache();
		try {
			await fn();
		} finally {
			resetKeysCache();
		}
	});
}

const VENDOR_RATE_LIMIT =
	"You've hit Exa's free MCP rate limit.\nPlease wait or create a free API key at https://dashboard.exa.ai/mcp-key to get dedicated limits and credits.";

const KEYED_BODY = {
	body: { results: [{ title: "K", url: "https://k.com", highlights: ["kh"] }] },
};

function reset(step: (typeof script)[number] | (typeof script)[number][]): void {
	script = Array.isArray(step) ? step : [step];
	captures.length = 0;
	call = 0;
}

/** Wrap a JSON-RPC result in the MCP SSE envelope (data: line). */
function sseRpc(payload: unknown): string {
	return `event: message\ndata: ${JSON.stringify(payload)}\n`;
}

const TEXT_TWO_RESULTS = [
	"Title: One",
	"URL: https://a.com",
	"Published: 2026-08-25",
	"Author: Jane",
	"Highlights:",
	"h1",
	"",
	"Title: Two",
	"URL: https://b.com",
	"Published: N/A",
	"Author: N/A",
].join("\n");

describe("exa adapter — keyless MCP (default path)", () => {
	before(async () => {
		await loadExa();
	});

	it("sends a JSON-RPC tools/call with ONLY query + numResults", async () => {
		await withEnv(undefined, async () => {
			reset({
				text: sseRpc({
					jsonrpc: "2.0",
					id: 1,
					result: { content: [{ type: "text", text: "Title: T\nURL: https://a.com" }] },
				}),
			});
			const { searchWithExa } = await loadExa();
			await searchWithExa({ query: "hello world" }, {});
			const c = captures[0];
			assert.equal(c.url, "https://mcp.exa.ai/mcp");
			assert.equal(c.body.jsonrpc, "2.0");
			assert.equal(c.body.method, "tools/call");
			assert.deepEqual(c.body.params, { name: "web_search_exa", arguments: { query: "hello world", numResults: 5 } });
		});
	});

	it("parses SSE data: lines; plain-text Title/URL blocks → items", async () => {
		await withEnv(undefined, async () => {
			reset({
				text: sseRpc({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: TEXT_TWO_RESULTS }] } }),
			});
			const { searchWithExa } = await loadExa();
			const results = await searchWithExa({ query: "q" }, {});
			assert.equal(results.length, 2);
			assert.equal(results[0].title, "One");
			assert.equal(results[0].url, "https://a.com");
			assert.equal(results[0].snippet, "h1");
			assert.equal(results[0].author, "Jane");
			assert.equal(typeof results[0].pageAge, "string", "published date maps to a relative age");
			assert.equal(results[1].title, "Two");
			assert.equal(results[1].snippet, "");
			assert.equal(results[1].pageAge, undefined, "N/A published is dropped");
			assert.equal(results[1].author, undefined, "N/A author is dropped");
		});
	});

	it("parses the JSON-lines form when blocks are absent", async () => {
		await withEnv(undefined, async () => {
			const jsonLines = [
				JSON.stringify({ title: "J", url: "https://j.com", text: "t", publishedDate: "2026-08-25", author: "A" }),
				"not json, ignored",
			].join("\n");
			reset({ text: sseRpc({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: jsonLines }] } }) });
			const { searchWithExa } = await loadExa();
			const results = await searchWithExa({ query: "q" }, {});
			assert.equal(results.length, 1);
			assert.equal(results[0].url, "https://j.com");
			assert.equal(results[0].snippet, "t");
			assert.equal(results[0].author, "A");
		});
	});

	it("HTTP error → terse message with status, whitespace collapsed", async () => {
		await withEnv(undefined, async () => {
			reset({ status: 500, text: "boom\n\n   details   here" });
			const { searchWithExa } = await loadExa();
			await assert.rejects(() => searchWithExa({ query: "q" }, {}), /Exa MCP error 500: boom details here/);
		});
	});

	it("HTTP 429 without a key → concise rate-limit message + UI-only hint, MCP only", async () => {
		await withEnv(undefined, async () => {
			reset({ status: 429, text: VENDOR_RATE_LIMIT });
			const { searchWithExa } = await loadExa();
			await assert.rejects(
				() => searchWithExa({ query: "q" }, {}),
				(err: unknown) => {
					const e = err as Error & { hint?: string };
					assert.equal(e.message, "Exa keyless MCP rate limit reached");
					assert.match(e.hint ?? "", /EXA_API_KEY/);
					return true;
				},
			);
			assert.equal(captures.length, 1, "no keyed attempt without a key");
			assert.equal(captures[0].url, "https://mcp.exa.ai/mcp");
		});
	});

	it("RPC error and result.isError both surface as errors", async () => {
		await withEnv(undefined, async () => {
			reset({ text: sseRpc({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: "boom" } }) });
			const { searchWithExa } = await loadExa();
			await assert.rejects(() => searchWithExa({ query: "q" }, {}), /Exa MCP error -32000: boom/);

			reset({
				text: sseRpc({
					jsonrpc: "2.0",
					id: 1,
					result: { isError: true, content: [{ type: "text", text: "tool broke" }] },
				}),
			});
			await assert.rejects(() => searchWithExa({ query: "q" }, {}), /Exa MCP error: tool broke/);

			reset({
				text: sseRpc({
					jsonrpc: "2.0",
					id: 1,
					result: { isError: true, content: [{ type: "text", text: "line one\n\n   line   two" }] },
				}),
			});
			await assert.rejects(() => searchWithExa({ query: "q" }, {}), /Exa MCP error: line one line two/);
		});
	});

	it("result.isError vendor rate-limit without a key → concise message + UI hint, no keyed attempt", async () => {
		await withEnv(undefined, async () => {
			reset({
				text: sseRpc({
					jsonrpc: "2.0",
					id: 1,
					result: { isError: true, content: [{ type: "text", text: VENDOR_RATE_LIMIT }] },
				}),
			});
			const { searchWithExa } = await loadExa();
			await assert.rejects(
				() => searchWithExa({ query: "q" }, {}),
				(err: unknown) => {
					const e = err as Error & { hint?: string };
					assert.equal(e.message, "Exa keyless MCP rate limit reached");
					assert.match(e.hint ?? "", /Set EXA_API_KEY/);
					return true;
				},
			);
			assert.equal(captures.length, 1, "MCP only — the vendor upsell never surfaces verbatim");
		});
	});

	it("a body with no parseable data: payload errors instead of hanging", async () => {
		await withEnv(undefined, async () => {
			reset({ text: "event: ping\n" });
			const { searchWithExa } = await loadExa();
			await assert.rejects(() => searchWithExa({ query: "q" }, {}), /empty response/);
		});
	});
});

describe("exa adapter — keyed SDK mode", () => {
	before(async () => {
		await loadExa();
	});

	it("maps the full param surface onto the Exa API request", async () => {
		await withEnv("exa-key", async () => {
			reset({ body: { results: [] } });
			const { searchWithExa } = await loadExa();
			await searchWithExa(
				{ query: "q", allowed_domains: ["a.com"], blocked_domains: ["b.com"], recency: "week", locale: "zh-CN" },
				{},
			);
			assert.equal(captures.length, 1, "filtered request goes straight to the keyed SDK");
			const c = captures[0];
			assert.ok(c.url.startsWith("https://api.exa.ai/search"), `exa API, got ${c.url}`);
			assert.equal(c.headers["x-api-key"], "exa-key");
			assert.equal(c.body.query, "q");
			assert.equal(c.body.numResults, 5);
			assert.deepEqual(c.body.includeDomains, ["a.com"]);
			assert.deepEqual(c.body.excludeDomains, ["b.com"]);
			assert.equal(typeof c.body.startPublishedDate, "string", "recency maps to a date");
			assert.equal(c.body.userLocation, "CN", "locale maps to Exa's market param");
			assert.deepEqual(c.body.contents, { highlights: true });
		});
	});

	it("maps the response (highlights → snippet, date → pageAge, url filter)", async () => {
		await withEnv("exa-key", async () => {
			reset({
				body: {
					results: [
						{ title: "T", url: "https://t.com", highlights: ["h1", "h2"], publishedDate: "2026-08-25", author: "A" },
						{ title: "no url", highlights: [] },
					],
				},
			});
			const { searchWithExa } = await loadExa();
			// Filtered, so this stays on the direct keyed path (bare queries are
			// keyless-first — covered by the free-first describe below).
			const results = await searchWithExa({ query: "q", allowed_domains: ["t.com"] }, {});
			assert.equal(captures.length, 1);
			assert.equal(results.length, 1, "results without url are dropped");
			assert.equal(results[0].snippet, "h1\nh2");
			assert.equal(results[0].author, "A");
			assert.equal(typeof results[0].pageAge, "string");
		});
	});
});

describe("exa adapter — keyless-first, keyed escalation", () => {
	before(async () => {
		await loadExa();
	});

	it("keyed env + bare query: MCP first; success means no keyed request", async () => {
		await withEnv("exa-key", async () => {
			reset({
				text: sseRpc({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: TEXT_TWO_RESULTS }] } }),
			});
			const { searchWithExa } = await loadExa();
			const results = await searchWithExa({ query: "q" }, {});
			assert.equal(results.length, 2);
			assert.equal(captures.length, 1, "free MCP answered — credits untouched");
			assert.equal(captures[0].url, "https://mcp.exa.ai/mcp");
		});
	});

	it("keyed env + bare query + MCP result.isError rate limit → keyed SDK fallback", async () => {
		await withEnv("exa-key", async () => {
			reset([
				{
					text: sseRpc({
						jsonrpc: "2.0",
						id: 1,
						result: { isError: true, content: [{ type: "text", text: VENDOR_RATE_LIMIT }] },
					}),
				},
				KEYED_BODY,
			]);
			const { searchWithExa } = await loadExa();
			const results = await searchWithExa({ query: "q" }, {});
			assert.equal(results[0].url, "https://k.com");
			assert.equal(captures.length, 2, "MCP first, then the keyed SDK");
			assert.equal(captures[0].url, "https://mcp.exa.ai/mcp");
			assert.ok(captures[1].url.startsWith("https://api.exa.ai/search"));
			assert.equal(captures[1].headers["x-api-key"], "exa-key");
		});
	});

	it("keyed env + bare query + MCP RPC rate-limit error → keyed SDK fallback", async () => {
		await withEnv("exa-key", async () => {
			reset([
				{ text: sseRpc({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: VENDOR_RATE_LIMIT } }) },
				KEYED_BODY,
			]);
			const { searchWithExa } = await loadExa();
			const results = await searchWithExa({ query: "q" }, {});
			assert.equal(results[0].url, "https://k.com");
			assert.equal(captures.length, 2);
			assert.equal(captures[1].headers["x-api-key"], "exa-key");
		});
	});

	it("keyed env + bare query + MCP HTTP 429 → keyed SDK fallback", async () => {
		await withEnv("exa-key", async () => {
			reset([{ status: 429, text: VENDOR_RATE_LIMIT }, KEYED_BODY]);
			const { searchWithExa } = await loadExa();
			const results = await searchWithExa({ query: "q" }, {});
			assert.equal(results[0].url, "https://k.com");
			assert.equal(captures.length, 2);
			assert.ok(captures[1].url.startsWith("https://api.exa.ai/search"));
			assert.equal(captures[1].headers["x-api-key"], "exa-key");
		});
	});

	it("keyed env + filtered query → straight to the keyed SDK, no MCP call", async () => {
		await withEnv("exa-key", async () => {
			reset(KEYED_BODY);
			const { searchWithExa } = await loadExa();
			const results = await searchWithExa({ query: "q", allowed_domains: ["a.com"] }, {});
			assert.equal(results[0].url, "https://k.com");
			assert.equal(captures.length, 1, "not keyless-compatible — MCP never tried");
			assert.ok(captures[0].url.startsWith("https://api.exa.ai/search"));
		});
	});

	it("keyed env + localized/recency query → straight to the keyed SDK", async () => {
		await withEnv("exa-key", async () => {
			reset(KEYED_BODY);
			const { searchWithExa } = await loadExa();
			await searchWithExa({ query: "q", locale: "zh-CN", recency: "week" }, {});
			assert.equal(captures.length, 1);
			assert.ok(captures[0].url.startsWith("https://api.exa.ai/search"));
		});
	});

	it("already-aborted signal: MCP failure does NOT escalate to the keyed SDK", async () => {
		await withEnv("exa-key", async () => {
			const controller = new AbortController();
			controller.abort();
			reset([{ status: 429, text: VENDOR_RATE_LIMIT }, KEYED_BODY]);
			const { searchWithExa } = await loadExa();
			await assert.rejects(
				() => searchWithExa({ query: "q" }, { signal: controller.signal }),
				/Exa keyless MCP rate limit reached/,
			);
			assert.equal(captures.length, 1, "cancellation must not trigger a paid request");
			assert.equal(captures[0].url, "https://mcp.exa.ai/mcp");
		});
	});

	it("AbortError from MCP: does NOT escalate to the keyed SDK", async () => {
		await withEnv("exa-key", async () => {
			const abortErr = new Error("The operation was aborted");
			abortErr.name = "AbortError";
			reset([{ error: abortErr }, KEYED_BODY]);
			const { searchWithExa } = await loadExa();
			await assert.rejects(() => searchWithExa({ query: "q" }, {}), /aborted/);
			assert.equal(captures.length, 1, "cancellation must not trigger a paid request");
		});
	});

	it("filtered query with a pre-aborted signal: AbortError, zero fetch calls", async () => {
		await withEnv("exa-key", async () => {
			const controller = new AbortController();
			controller.abort();
			reset(KEYED_BODY);
			const { searchWithExa } = await loadExa();
			await assert.rejects(
				() => searchWithExa({ query: "q", allowed_domains: ["a.com"] }, { signal: controller.signal }),
				(err: unknown) => {
					assert.equal((err as Error).name, "AbortError");
					return true;
				},
			);
			assert.equal(captures.length, 0, "no paid request is started for a cancelled caller");
		});
	});

	it("in-flight abort during the keyed request: caller stops waiting with AbortError", async () => {
		await withEnv("exa-key", async () => {
			const controller = new AbortController();
			reset({ hold: true }); // fetch never settles — only the abort race can free the caller
			const { searchWithExa } = await loadExa();
			const pending = searchWithExa({ query: "q", allowed_domains: ["a.com"] }, { signal: controller.signal });
			// Wait until the SDK request is actually in flight (stub recorded it).
			for (let i = 0; i < 50 && captures.length === 0; i++) await new Promise((r) => setTimeout(r, 0));
			assert.equal(captures.length, 1, "keyed request started");
			controller.abort();
			await assert.rejects(pending, (err: unknown) => {
				assert.equal((err as Error).name, "AbortError");
				return true;
			});
		});
	});

	it("keyed fallback also fails → the keyed error propagates (not the MCP one)", async () => {
		await withEnv("exa-key", async () => {
			reset([
				{ status: 429, text: VENDOR_RATE_LIMIT },
				{ status: 500, text: "keyed boom" },
			]);
			const { searchWithExa } = await loadExa();
			await assert.rejects(
				() => searchWithExa({ query: "q" }, {}),
				(err: unknown) => {
					assert.ok(!/Exa keyless MCP rate limit/.test((err as Error).message), "keyed error, not the MCP one");
					return true;
				},
			);
			assert.equal(captures.length, 2);
		});
	});
});
