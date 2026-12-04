import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import extension from "../index.js";

/**
 * Two footer contracts, one render path:
 *
 *   1. Wall-clock-free: a render (keystroke, tick) must never recompute TPS.
 *      The text freezes when data arrives — message_update freezes the running
 *      average, message_end the turn's final (preferring the provider's exact
 *      usage.output when present) — and render only displays the cache.
 *   2. Totals are the sum of the session's entries, including `type:"usage"`
 *      rows that another session billed into this one (pi.appendUsage).
 */

interface FakeTui {
	requestRender(): void;
}
interface FakeTheme {
	fg(color: string, text: string): string;
}
interface FakeFooterData {
	onBranchChange(cb: () => void): () => void;
	getGitBranch(): string | null;
	getAvailableProviderCount(): number;
}
interface FooterInstance {
	render(width: number): string[];
}
type FooterFactory = (tui: FakeTui, theme: FakeTheme, data: FakeFooterData) => FooterInstance;
type Handler = (event?: unknown, ctx?: unknown) => Promise<void> | void;

let fakeNow = 10_000;
const realNow = Date.now;

function setup(entries?: unknown[]) {
	const handlers = new Map<string, Handler>();
	let factory: FooterFactory | null = null;
	const pi = {
		on: (event: string, handler: Handler): void => {
			handlers.set(event, handler);
		},
	} as unknown as ExtensionAPI;
	const ctx = {
		sessionManager: {
			getEntries: () =>
				entries ?? [{ type: "message", message: { role: "assistant", usage: { input: 10, output: 100 } } }],
			getCwd: () => "/tmp",
			getSessionName: () => null,
		},
		ui: {
			setFooter: <F>(f: F): void => {
				factory = f as unknown as FooterFactory;
			},
		},
		getContextUsage: () => ({ percent: 10, contextWindow: 200000 }),
		thinkingLevel: "off",
		model: { id: "m", provider: "p" },
	};
	extension(pi);
	const renderStats = (): string => {
		assert.ok(factory, "setFooter called on session_start");
		return factory(
			{ requestRender: () => {} },
			{ fg: (_c, s) => s },
			{ onBranchChange: () => () => {}, getGitBranch: () => null, getAvailableProviderCount: () => 1 },
		).render(120)[1];
	};
	const renderTps = (): string | undefined => renderStats().match(/\d+(?:\.\d+)?T\/s/)?.[0];
	const renderLine = renderStats;
	const fire = async (event: string, payload: unknown = {}): Promise<void> => {
		await handlers.get(event)?.(payload, ctx);
	};
	return { renderTps, renderLine, fire };
}

const delta = (text: string): unknown => ({ assistantMessageEvent: { type: "x", delta: text } });

describe("footer TPS freeze", () => {
	before(() => {
		Date.now = () => fakeNow;
	});
	after(() => {
		Date.now = realNow;
	});

	it("typing (render without new data) never moves the TPS text", async () => {
		fakeNow = 10_000;
		const { renderTps, fire } = setup();
		await fire("session_start");
		assert.equal(renderTps(), "0.0T/s");

		// A short single-delta turn: debounced at arrival, final on message_end.
		await fire("turn_start");
		await fire("message_update", delta("a".repeat(400))); // 100 tokens, firstToken = t0
		fakeNow = 10_300;
		assert.equal(renderTps(), "0.0T/s", "debounced — no live value yet");
		await fire("message_end", { message: { role: "assistant" } }); // average = 100 tokens / 0.3s
		assert.equal(renderTps(), "333T/s");
		// Typing 10s later: the frozen final must not decay.
		fakeNow = 20_000;
		assert.equal(renderTps(), "333T/s");
		// A new turn keeps the old value until its first token moves it.
		await fire("turn_start");
		assert.equal(renderTps(), "333T/s");
	});

	it("live value updates on data, then freezes", async () => {
		fakeNow = 10_000;
		const { renderTps, fire } = setup();
		await fire("session_start");
		await fire("turn_start");
		await fire("message_update", delta("a".repeat(400)));
		fakeNow = 10_300;
		await fire("message_update", delta("b".repeat(400)));
		// 200 tokens over a 300ms elapsed window.
		assert.equal(renderTps(), "667T/s");
		fakeNow = 20_000;
		assert.equal(renderTps(), "667T/s", "typing must not move it");
	});

	it("message_end prefers the provider's exact output tokens", async () => {
		fakeNow = 10_000;
		const { renderTps, fire } = setup();
		await fire("session_start");
		await fire("turn_start");
		await fire("message_update", delta("a".repeat(400)));
		fakeNow = 10_300;
		await fire("message_end", { message: { role: "assistant", usage: { output: 500 } } });
		// 500 exact tokens / 0.3s — the estimate (100) is replaced, not added to.
		assert.equal(renderTps(), "1667T/s");
		fakeNow = 20_000;
		assert.equal(renderTps(), "1667T/s", "frozen after message_end");
	});
	it("does not count tool execution: a tool result's message_end is not a turn end", async () => {
		fakeNow = 10_000;
		const { renderTps, fire } = setup();
		await fire("session_start");

		await fire("turn_start");
		await fire("message_update", delta("a".repeat(400))); // 100 tokens
		fakeNow = 10_300;
		await fire("message_end", { message: { role: "assistant" } });
		assert.equal(renderTps(), "333T/s");

		// The tool now runs for a minute; pi emits message_start/message_end for
		// the tool *result* too (agent-loop emitToolResultMessage). Taking the
		// clock there divides this turn's tokens by the tool's duration.
		fakeNow = 70_000;
		await fire("message_end", { message: { role: "toolResult", content: [{ type: "text", text: "..." }] } });
		assert.equal(renderTps(), "333T/s", "the tool's duration is not this turn's denominator");
	});

	it("a tool result settles nothing, even while the generation is open", async () => {
		fakeNow = 10_000;
		const { renderTps, fire } = setup();
		await fire("session_start");

		await fire("turn_start");
		await fire("message_update", delta("a".repeat(400))); // 100 tokens, first token at t0

		// pi never produces this ordering — an assistant's message_end always
		// precedes its tool results — so this pins the handler's contract rather
		// than a timeline: a tool result's message_end must not settle the turn.
		fakeNow = 70_000;
		await fire("message_end", { message: { role: "toolResult" } });
		assert.equal(renderTps(), "0.0T/s", "a tool result does not close the generation");

		await fire("message_end", { message: { role: "assistant" } });
		assert.equal(renderTps(), "1.7T/s", "the assistant still settles it: 100 tokens over 60s");
	});
});

describe("footer totals — usage another session billed into this one", () => {
	const assistant = {
		type: "message",
		message: {
			role: "assistant",
			usage: { input: 10, output: 100, cacheRead: 50, cacheWrite: 0, cost: { total: 0.001 } },
		},
	};
	const billed = {
		type: "usage",
		kind: "subagent",
		provider: "p",
		model: "m",
		usage: { input: 1000, output: 500, cacheRead: 1950, cacheWrite: 0, cost: { total: 0.0123 } },
	};

	it("adds its tokens and cost to the totals", async () => {
		const { renderLine, fire } = setup([assistant, billed]);
		await fire("session_start");
		const line = renderLine();
		assert.match(line, /\$0\.013/, "0.001 + 0.0123");
		assert.match(line, /↑1\.0k/, "10 + 1000 input tokens");
		assert.match(line, /↓600/, "100 + 500 output tokens");
		assert.match(line, /R2\.0k/, "50 + 1950 cache-read tokens");
	});

	it("keeps the cache-hit ratio about this conversation, not the billed one", async () => {
		const { renderLine, fire } = setup([assistant, billed]);
		await fire("session_start");
		const line = renderLine();
		// This conversation: 50 read of 60 prompt tokens. Folding the billed
		// entry in would report 2000/2960 = 67.6%, which describes neither.
		assert.match(line, /CH83\.3%/);
		assert.doesNotMatch(line, /CH67\.6%/);
	});

	it("counts a billed entry that has no assistant turn beside it", async () => {
		const { renderLine, fire } = setup([billed]);
		await fire("session_start");
		const line = renderLine();
		assert.match(line, /\$0\.012/);
		assert.match(line, /↑1\.0k/);
	});

	it("picks up an entry appended after session_start", async () => {
		const live: unknown[] = [assistant];
		const { renderLine, fire } = setup(live);
		await fire("session_start");
		assert.doesNotMatch(renderLine(), /\$0\.013/);

		// pi requestRender()s the moment an extension appends a usage entry, so
		// the only thing this package owes is a cache that notices the growth.
		live.push(billed);
		assert.match(renderLine(), /\$0\.013/);
	});
});
