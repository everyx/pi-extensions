/**
 * Tests for the search fuse walk (search/fuse.ts): failover order, all-fail
 * aggregation, hint capture, and the no-candidate case. Fake channels — the
 * walk is pure composition, so no HTTP, no keys, no CLI.
 */

import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { resetKeysCache } from "../config.js";
import { searchFailureResult } from "../index.js";
import { candidatesFor, searchFuse, summarizeFailures } from "../search/fuse.js";
import type { SearchChannel, SearchResultItem, WebSearchParams } from "../types.js";
import { withEnvVars } from "./env.js";

const bare: WebSearchParams = { query: "hello" };
const RESULT: SearchResultItem = { title: "t", url: "u", snippet: "" };

function fake(overrides: Partial<SearchChannel> & { id: SearchChannel["id"] }): SearchChannel {
	const base: SearchChannel = {
		id: overrides.id,
		available: () => true,
		supports: () => true,
		search: () => Promise.resolve([RESULT]),
	};
	return { ...base, ...overrides };
}

describe("search fuse walk", () => {
	it("fails over: the failing channel is captured, the next candidate wins", async () => {
		const attempts: string[] = [];
		const a = fake({
			id: "tinyfish",
			search: async () => {
				attempts.push("a");
				throw new Error("quota");
			},
		});
		const b = fake({
			id: "exa",
			search: async () => {
				attempts.push("b");
				return [RESULT];
			},
		});
		const out = await searchFuse(bare, [a, b], {});
		assert.deepEqual(attempts, ["a", "b"], "walked in order until the win");
		assert.equal(out.channel, "exa");
		assert.equal(out.results.length, 1);
		assert.deepEqual(out.failures, [{ channel: "tinyfish", error: "quota" }]);
	});

	it("all-fail: failures carry every channel; no single last-error shortcut", async () => {
		const a = fake({ id: "tinyfish", search: async () => Promise.reject(new Error("e1")) });
		const b = fake({ id: "exa", search: async () => Promise.reject(new Error("e2")) });
		const out = await searchFuse(bare, [a, b], {});
		assert.equal(out.channel, undefined);
		assert.deepEqual(out.results, []);
		assert.equal("lastError" in out, false, "the LLM text is the aggregate, not the last channel's raw error");
		assert.deepEqual(out.failures, [
			{ channel: "tinyfish", error: "e1" },
			{ channel: "exa", error: "e2" },
		]);
	});

	it("captures config hints from channel errors (UI-only guidance)", async () => {
		const err = new Error("no key") as Error & { hint: string };
		err.hint = "Set TINYFISH_API_KEY";
		const a = fake({ id: "tinyfish", search: async () => Promise.reject(err) });
		const out = await searchFuse(bare, [a], {});
		assert.deepEqual(out.failures, [{ channel: "tinyfish", error: "no key", hint: "Set TINYFISH_API_KEY" }]);
		// The hint is dead weight in the failure record alone — it must reach the
		// text the card renders (details.error), or the user never sees it.
		const { message, detail } = summarizeFailures(out.failures);
		assert.equal(message, "All search channels failed: tinyfish (no key)");
		// Hints first, aggregate LAST: the card tail-folds the error block, so a
		// trailing hint (or a narrow terminal) would hide the aggregate.
		assert.equal(detail, "Set TINYFISH_API_KEY\nAll search channels failed: tinyfish (no key)");
	});

	it("summarizeFailures: message names every channel and carries no hints", () => {
		const { message, detail } = summarizeFailures([
			{ channel: "exa", error: "Exa keyless MCP rate limit reached", hint: "Set EXA_API_KEY …" },
			{ channel: "firecrawl", error: "Firecrawl daily quota exhausted.", hint: "Set FIRECRAWL_API_KEY …" },
		]);
		assert.equal(
			message,
			"All search channels failed: exa (Exa keyless MCP rate limit reached); firecrawl (Firecrawl daily quota exhausted.)",
		);
		assert.ok(!message.includes("Set "), "no config guidance in the LLM text");
		assert.ok(detail.endsWith(message), "detail ends with the aggregate, after the hints");
		assert.ok(detail.indexOf("Set EXA_API_KEY") < detail.indexOf("All search channels failed"));
		assert.ok(detail.indexOf("Set FIRECRAWL_API_KEY") < detail.indexOf("All search channels failed"));
	});

	it("summarizeFailures: no hints — the detail is the plain aggregate", () => {
		const { message, detail } = summarizeFailures([{ channel: "exa", error: "HTTP 500" }]);
		assert.equal(detail, message);
	});

	it("summarizeFailures: long multi-line + unicode errors are bounded single-line per segment; raw errors untouched", () => {
		const longEmoji = `boom\n\n   ${"😀".repeat(300)} tail`;
		const longAscii = `${"x".repeat(500)}\nmore`;
		const failures = [
			{ channel: "tinyfish", error: longEmoji, hint: "Set TINYFISH_API_KEY" },
			{ channel: "exa", error: longAscii, hint: "Set EXA_API_KEY" },
			{ channel: "firecrawl", error: "short error" },
		];
		const { message, detail } = summarizeFailures(failures);
		assert.ok(!message.includes("\n"), "aggregate is single-line");
		for (const f of failures) assert.ok(message.includes(`${f.channel} (`), "aggregate still names every channel");
		assert.ok(message.includes("…"), "truncated segments carry an ellipsis");
		assert.ok(detail.endsWith(message), "details.error ends with the aggregate");
		// Each segment's error part fits the 160-code-point budget (ellipsis incl.).
		const segments = message.slice("All search channels failed: ".length).split("; ");
		assert.equal(segments.length, 3);
		for (const seg of segments) {
			const channel = (seg.split(" (")[0] ?? "") as string;
			const errorPart = seg.slice(channel.length + 2, -1);
			assert.ok(Array.from(errorPart).length <= 160, `segment bounded: ${channel}`);
		}
		// Code-point slicing: the emoji segment is "boom " + 154 emoji + … — a
		// UTF-16 slice would halve the emoji count and split a surrogate pair.
		const collapsedEmoji = longEmoji.replace(/\s+/g, " ").trim();
		const expectedEmoji = `${Array.from(collapsedEmoji).slice(0, 159).join("").trimEnd()}…`;
		assert.ok(message.includes(`(${expectedEmoji})`), "emoji truncated on a code-point boundary");
		assert.ok(segments[2]?.endsWith("(short error)"), "short errors pass through verbatim");
		// Raw errors are untouched in the structured failures (summarize is pure).
		assert.equal(failures[0].error, longEmoji);
		assert.equal(failures[1].error, longAscii);
		const shaped = searchFailureResult(failures, { query: "q" }, 1);
		assert.equal(shaped.content[0].text, message);
		assert.deepEqual((shaped.details as { failures: typeof failures }).failures, failures);
	});

	it("no candidates: nothing is attempted, failures stay empty", async () => {
		let attempted = false;
		const a = fake({
			id: "tinyfish",
			available: () => false,
			search: async () => {
				attempted = true;
				return [RESULT];
			},
		});
		const out = await searchFuse(bare, [a], {});
		assert.equal(out.channel, undefined);
		assert.deepEqual(out.failures, []);
		assert.equal(attempted, false);
	});

	it("capability gate: an available channel that cannot honor the filters is skipped", async () => {
		const a = fake({
			id: "exa",
			supports: (p) => !p.blocked_domains,
			search: () => Promise.resolve([RESULT]),
		});
		const out = await searchFuse({ query: "q", blocked_domains: ["r.com"] }, [a], {});
		assert.equal(out.channel, undefined, "skipped, not degraded");
		assert.deepEqual(out.failures, [], "a skip is not a failure");
	});

	it("onAttempt fires once per candidate, in fuse order", async () => {
		const seen: string[] = [];
		const a = fake({ id: "tinyfish", search: async () => Promise.reject(new Error("x")) });
		const b = fake({ id: "exa" });
		await searchFuse(bare, [a, b], { onAttempt: (id) => seen.push(id) });
		assert.deepEqual(seen, ["tinyfish", "exa"]);
	});
});

describe("searchFailureResult — the all-fail tool result copy (index.ts)", () => {
	it("LLM content is the full aggregate; details.error ends with it and keeps the hints", async () => {
		// Hermetic: the builder is pure, but pin the isolation anyway so this
		// copy test can never be polluted by the developer's real env or
		// web-tools.json (empty agent dir + cleared cache).
		const emptyAgentDir = mkdtempSync(join(tmpdir(), "pi-web-tools-search-failure-"));
		await withEnvVars(
			{
				TINYFISH_API_KEY: undefined,
				EXA_API_KEY: undefined,
				TAVILY_API_KEY: undefined,
				FIRECRAWL_API_KEY: undefined,
				PI_CODING_AGENT_DIR: emptyAgentDir,
			},
			async () => {
				resetKeysCache();
				try {
					const failures = [
						{
							channel: "exa",
							error: "Exa keyless MCP rate limit reached",
							hint: "Set EXA_API_KEY for dedicated Exa limits and credits (create one at https://dashboard.exa.ai/mcp-key).",
						},
						{
							channel: "firecrawl",
							error: "Firecrawl daily quota exhausted.",
							hint: "Set FIRECRAWL_API_KEY for higher limits (free).",
						},
					];
					const shaped = searchFailureResult(failures, { query: "q" }, 1);
					const text = shaped.content[0].text;
					assert.equal(
						text,
						"All search channels failed: exa (Exa keyless MCP rate limit reached); firecrawl (Firecrawl daily quota exhausted.)",
					);
					assert.ok(
						!text.includes("Set FIRECRAWL_API_KEY") && !text.includes("Set EXA_API_KEY"),
						"no config hints in LLM content",
					);
					assert.equal(shaped.isError, true);
					const details = shaped.details as { error: string; failures: typeof failures };
					assert.ok(details.error.endsWith(text), "details.error ends with the aggregate");
					assert.ok(details.error.includes("Set EXA_API_KEY"), "hints stay in details for the card");
					assert.ok(details.error.includes("Set FIRECRAWL_API_KEY"), "hints stay in details for the card");
					assert.deepEqual(details.failures, failures);
				} finally {
					resetKeysCache();
				}
			},
		);
	});
});

describe("candidatesFor", () => {
	it("keeps only available channels that support the request, in order", async () => {
		const cs = [
			fake({ id: "tinyfish", available: () => false }),
			fake({ id: "exa", supports: () => false }),
			fake({ id: "firecrawl" }),
		];
		assert.deepEqual(
			(await candidatesFor(bare, cs)).map((c) => c.id),
			["firecrawl"],
		);
	});
});
