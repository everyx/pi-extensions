/**
 * Tests for usage accounting (usage-accounting.ts) — issue #80, step 2.
 *
 * Two layers, tested apart on purpose: `collectUsage` is pure (entries in,
 * buckets out), and the ledger adds the one decision that must not go wrong —
 * HOW MUCH of a session has been billed already. The append goes through
 * `shared().pi` at call time, so these tests build the real extension state with
 * a fake handle (as tree-display.test.ts does) and read the records it receives.
 */

import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { notifyWake, type WakeAgent } from "../completion.js";
import extension from "../index.js";
import { clearState, shared } from "../state.js";
import { collectUsage, SUBAGENT_USAGE_KIND, UsageLedger } from "../usage-accounting.js";

/** One record as pi receives it (the appendUsage argument). */
type Appended = {
	kind: string;
	provider: string;
	model: string;
	usage: unknown;
	note?: string;
};

function fakePi(records: Appended[], sent: unknown[] = []): ExtensionAPI {
	return {
		on: (): void => {},
		registerTool: (): void => {},
		registerMessageRenderer: (): void => {},
		sendMessage: (message: unknown): void => {
			sent.push(message);
		},
		getThinkingLevel: (): string => "off",
		appendUsage: (record: Appended): void => {
			records.push(record);
		},
	} as unknown as ExtensionAPI;
}

/** Load the extension with a recording handle — the state every seam reads. */
function host(): { pi: ExtensionAPI; records: Appended[]; sent: unknown[] } {
	const records: Appended[] = [];
	const sent: unknown[] = [];
	const pi = fakePi(records, sent);
	extension(pi);
	return { pi, records, sent };
}

afterEach(() => clearState());

/** One Usage with the five additive fields and a cost, priced by hand. */
function usage(input: number, output: number, costPerToken = 0.001, cacheRead = 0, cacheWrite = 0) {
	const cost = {
		input: input * costPerToken,
		output: output * costPerToken,
		cacheRead: cacheRead * costPerToken,
		cacheWrite: cacheWrite * costPerToken,
		total: (input + output + cacheRead + cacheWrite) * costPerToken,
	};
	return { input, output, cacheRead, cacheWrite, totalTokens: input + output + cacheRead + cacheWrite, cost };
}

/** Session entries always carry an id in pi — that id is the billing cursor
 *  (`since`), so every fixture needs a stable, unique one. */
let entrySeq = 0;

function assistant(provider: string, model: string, u: unknown, responseModel?: string) {
	return {
		id: `e${++entrySeq}`,
		type: "message",
		message: { role: "assistant", provider, model, ...(responseModel ? { responseModel } : {}), usage: u },
	};
}

function usageEntry(provider: string, model: string, u: unknown) {
	return { id: `e${++entrySeq}`, type: "usage", kind: SUBAGENT_USAGE_KIND, provider, model, usage: u };
}

const idOf = (entry: unknown): string | undefined => (entry as { id?: string }).id;

// ── Pure aggregation ─────────────────────────────────────
describe("collectUsage — what a child session spent", () => {
	it("sums every field and cost across assistant messages of one model", () => {
		const buckets = collectUsage([
			assistant("anthropic", "claude-x", usage(10, 2, 0.001, 3, 4)),
			assistant("anthropic", "claude-x", usage(5, 1, 0.001, 1, 0)),
		]);
		assert.deepEqual(buckets, [
			{
				provider: "anthropic",
				model: "claude-x",
				usage: {
					input: 15,
					output: 3,
					cacheRead: 4,
					cacheWrite: 4,
					totalTokens: 26,
					cost: {
						input: 0.015,
						output: 0.003,
						cacheRead: 0.004,
						cacheWrite: 0.004,
						total: 0.026,
					},
				},
			},
		]);
	});

	it("keeps providers and models in their own buckets", () => {
		const buckets = collectUsage([
			assistant("anthropic", "claude-x", usage(10, 0)),
			assistant("openai", "gpt-y", usage(1, 1)),
			assistant("anthropic", "claude-x", usage(10, 0)),
		]);
		assert.deepEqual(
			buckets.map((b) => `${b.provider}/${b.model}:${b.usage.input}`),
			["anthropic/claude-x:20", "openai/gpt-y:1"],
		);
	});

	it("counts our own usage entries — a nested child's spend lives only there", () => {
		// The child spawned a grandchild: its session carries the record we wrote
		// when billing that grandchild upward.
		const buckets = collectUsage([
			assistant("anthropic", "claude-x", usage(10, 0)),
			usageEntry("anthropic", "claude-x", usage(3, 0)),
		]);
		assert.equal(buckets.length, 1);
		assert.equal(buckets[0].usage.input, 13);
	});

	it("keys an assistant message by responseModel (the model that answered)", () => {
		const buckets = collectUsage([assistant("anthropic", "claude-requested", usage(1, 0), "claude-routed")]);
		assert.equal(buckets[0].model, "claude-routed");
	});

	it("returns nothing for an empty session", () => {
		assert.deepEqual(collectUsage([]), []);
	});

	it("skips entries that carry no usage — and everything that is not usage", () => {
		const buckets = collectUsage([
			{ type: "model_change", provider: "anthropic", modelId: "claude-x" },
			{ type: "message", message: { role: "user", content: "hi" } },
			{ type: "message", message: { role: "assistant", provider: "anthropic", model: "claude-x" } },
			{ type: "usage", kind: "cache_warm", provider: "anthropic", model: "claude-x" },
			{ type: "message", message: { role: "assistant", model: "claude-x", usage: usage(4, 0) } },
			{ type: "message", message: { role: "assistant", provider: "anthropic", usage: usage(4, 0) } },
			null,
			"junk",
			{ type: "message", message: { role: "assistant", provider: "anthropic", model: "claude-x", usage: usage(2, 0) } },
		]);
		assert.deepEqual(
			buckets.map((b) => `${b.provider}/${b.model}:${b.usage.input}`),
			["anthropic/claude-x:2"],
		);
	});

	it("skips a zero-usage turn (an aborted call adds no row to /session)", () => {
		assert.deepEqual(collectUsage([assistant("anthropic", "claude-x", usage(0, 0, 0))]), []);
	});
});

// ── Cursor ───────────────────────────────────────────────
// The cursor is an entry id, not a count: it is what the next read sends as
// `since`, so a big session is read as a tail instead of whole.
describe("UsageLedger — bill each entry once", () => {
	const entries = [assistant("anthropic", "claude-x", usage(10, 0))];

	it("has no cursor before the first read (that read is the whole session)", () => {
		assert.equal(new UsageLedger("scout").since, undefined);
	});

	it("moves the cursor to the last entry it billed", () => {
		const ledger = new UsageLedger("scout");
		const turn = assistant("anthropic", "claude-x", usage(5, 0));
		ledger.account([...entries, turn]);
		assert.equal(ledger.since, idOf(turn));
	});

	it("bills the same entries once however often they are read", () => {
		const { records } = host();
		const ledger = new UsageLedger("scout");
		ledger.account(entries);
		ledger.account(entries);
		assert.equal(records.length, 1);
	});

	it("bills only the tail a `since` read hands back", () => {
		const { records } = host();
		const ledger = new UsageLedger("scout");
		ledger.account(entries);
		ledger.account([assistant("anthropic", "claude-x", usage(5, 0))]);
		assert.equal(records.length, 2);
		assert.equal((records[1].usage as { input: number }).input, 5);
	});

	// A child that ignores `since` answers with everything. pi's own tail is
	// `slice(idx + 1)`, so a list that STARTS at the cursor is not a tail —
	// billing it whole would double bill the entire session.
	it("does not re-bill a whole-session answer that starts at the cursor", () => {
		const { records } = host();
		const ledger = new UsageLedger("scout");
		ledger.account(entries);
		ledger.account([...entries, assistant("anthropic", "claude-x", usage(7, 0))]);
		assert.equal(records.length, 2);
		assert.equal((records[1].usage as { input: number }).input, 7);
	});

	it("bills nothing and keeps the cursor when a read has nothing new", () => {
		const { records } = host();
		const ledger = new UsageLedger("scout");
		ledger.account(entries);
		ledger.account([]);
		assert.equal(records.length, 1);
		assert.equal(ledger.since, idOf(entries[0]));
	});

	// An entry with no id cannot be positioned: the next read would start before
	// it and bill it again. Billing nothing is the under-count direction.
	it("bills nothing and keeps the cursor when the last entry has no id", () => {
		const { records } = host();
		const ledger = new UsageLedger("scout");
		const { id: _ignored, ...anonymous } = assistant("anthropic", "claude-x", usage(10, 0));
		ledger.account([anonymous]);
		assert.equal(records.length, 0);
		assert.equal(ledger.since, undefined);
	});

	it("baseline() writes off a resumed session's history", () => {
		const { records } = host();
		const ledger = new UsageLedger("scout");
		const history = assistant("anthropic", "claude-x", usage(300, 0));
		ledger.baseline([history]);
		assert.equal(records.length, 0, "history was billed where it ran");
		assert.equal(ledger.since, idOf(history));

		ledger.account([assistant("anthropic", "claude-x", usage(7, 0))]);
		assert.equal(records.length, 1);
		assert.equal((records[0].usage as { input: number }).input, 7, "only this run's spend");
	});

	it("baseline() on entries with no id gives the whole run up (fail closed)", () => {
		const { records } = host();
		const ledger = new UsageLedger("scout");
		const { id: _ignored, ...anonymous } = assistant("anthropic", "claude-x", usage(300, 0));
		ledger.baseline([anonymous]);
		ledger.account([assistant("anthropic", "claude-x", usage(7, 0))]);
		assert.equal(records.length, 0, "without a baseline the history would be counted again");
	});

	it("disable() stops every later bill (a baseline read that failed)", () => {
		const { records } = host();
		const ledger = new UsageLedger("scout");
		ledger.disable();
		ledger.account(entries);
		assert.equal(records.length, 0);
		assert.equal(ledger.since, undefined);
	});

	it("writes one record per bucket, labelled, tagged as a subagent's", () => {
		const { records } = host();
		new UsageLedger("scout").account([assistant("a", "m1", usage(1, 0)), assistant("b", "m2", usage(1, 0))]);
		assert.deepEqual(
			records.map((r) => ({ kind: r.kind, provider: r.provider, model: r.model, note: r.note })),
			[
				{ kind: "subagent", provider: "a", model: "m1", note: "scout" },
				{ kind: "subagent", provider: "b", model: "m2", note: "scout" },
			],
		);
	});

	it("omits the note when the ledger has no label", () => {
		const { records } = host();
		new UsageLedger("").account(entries);
		assert.equal("note" in records[0], false);
	});
});

// ── Defence ──────────────────────────────────────────────
describe("UsageLedger — a lost record is the only acceptable failure", () => {
	const entries = [assistant("anthropic", "claude-x", usage(10, 0))];

	it("does not throw when the handle has no appendUsage (older pi)", () => {
		const { records } = host();
		const pi = { ...shared().pi } as unknown as Record<string, unknown>;
		delete pi.appendUsage;
		shared().pi = pi as unknown as ExtensionAPI;
		assert.doesNotThrow(() => new UsageLedger("scout").account(entries));
		assert.equal(records.length, 0);
	});

	it("parks the write while nobody owns the state, and the replay delivers it", async () => {
		const { pi, records } = host();
		shared().pi = null;
		const ledger = new UsageLedger("scout");
		ledger.account(entries);
		assert.equal(records.length, 0, "nothing is written through a dead handle");
		assert.equal(shared().deferred.length, 1, "it is queued for the successor instead");

		shared().pi = pi;
		await shared().deferred.shift()?.();
		assert.equal(records.length, 1);
	});

	it("drops the write when the conversation is over (no replay into the next one)", () => {
		const { records } = host();
		shared().ended = true;
		new UsageLedger("scout").account(entries);
		assert.equal(records.length, 0);
		assert.equal(shared().deferred.length, 0, "deferred belongs to a reload, not to a dead conversation");
	});

	it("swallows a stale handle error and does not bill the entries twice", () => {
		host();
		let calls = 0;
		shared().pi = {
			appendUsage: (): void => {
				calls++;
				throw new Error("This extension ctx is stale after session replacement or reload.");
			},
		} as unknown as ExtensionAPI;
		const ledger = new UsageLedger("scout");
		assert.doesNotThrow(() => ledger.account(entries));
		assert.equal(calls, 1);
		assert.doesNotThrow(() => ledger.account(entries));
		assert.equal(calls, 1);
	});

	it("does not throw when the extension state does not exist at all", () => {
		clearState();
		assert.doesNotThrow(() => new UsageLedger("scout").account(entries));
	});
});

// ── The explicit sink: the bill session_shutdown must still get in ──
describe("UsageLedger — a caller-held sink is billed past the ended guard", () => {
	const entries = [assistant("anthropic", "claude-x", usage(10, 0))];

	it("writes when ended is already set and no handle is left in the state", () => {
		const { records } = host();
		// Exactly the state session_shutdown leaves behind before it bills.
		shared().ended = true;
		shared().pi = null;
		const sink = fakePi(records);

		new UsageLedger("scout").account(entries, sink);

		assert.equal(records.length, 1, "the spend of a conversation that just ended is still its own");
		assert.equal(records[0].note, "scout");
		assert.equal(shared().deferred.length, 0, "an explicit handle is not a reason to park anything");
	});

	it("drops the same write without the sink — that path is unchanged", () => {
		const { records } = host();
		shared().ended = true;
		shared().pi = null;

		new UsageLedger("scout").account(entries);

		assert.equal(records.length, 0, "no caller-held handle, no bill");
		assert.equal(shared().deferred.length, 0, "deferred belongs to a reload, not to a dead conversation");
	});

	it("never reads the shared state when a sink is given", () => {
		clearState();
		const records: Appended[] = [];
		assert.doesNotThrow(() => new UsageLedger("scout").account(entries, fakePi(records)));
		assert.equal(records.length, 1);
	});

	it("still drops the record on a host without appendUsage", () => {
		const sink = {} as unknown as ExtensionAPI;
		assert.doesNotThrow(() => new UsageLedger("scout").account(entries, sink));
	});

	it("still swallows a stale handle's throw, and the retry bills nothing", () => {
		let attempts = 0;
		const sink = {
			appendUsage: (): void => {
				attempts++;
				throw new Error("This extension ctx is stale after session replacement or reload.");
			},
		} as unknown as ExtensionAPI;
		const ledger = new UsageLedger("scout");
		assert.doesNotThrow(() => ledger.account(entries, sink));
		assert.doesNotThrow(() => ledger.account(entries, sink));
		assert.equal(attempts, 1, "and the retry writes nothing");
	});
});

// ── Wiring: the wake turn ────────────────────────────────
describe("notifyWake — a wake turn is a terminal state too", () => {
	/** A persistent agent's wake turn; the calls are recorded in the order the
	 *  report makes them (the child answers each one at its own pace). */
	function wakeAgent(calls: string[]): WakeAgent {
		return {
			agentId: "abe",
			label: "counter",
			startedAt: Date.now(),
			lastOutput: async () => {
				calls.push("lastOutput");
				return "the answer";
			},
			getStats: async () => {
				calls.push("getStats");
				return { tokens: 1, toolUses: 0 };
			},
			accountUsage: async () => {
				calls.push("accountUsage");
			},
		};
	}

	it("bills nothing when the conversation it belongs to is gone", async () => {
		host();
		const gen = shared().convGen;
		// What session_shutdown does before it tears the agents down.
		shared().convGen++;

		const calls: string[] = [];
		await notifyWake(wakeAgent(calls), "completed", gen);
		assert.deepEqual(calls, [], "a dead conversation's wake is not billed into the next one");
	});

	// The report is what the user is waiting for; the bill is bookkeeping. A
	// billing that rejects must not be able to swallow it (measured: a throwing
	// `accountUsage` delivered 0 notifications).
	it("still delivers the report when the bill rejects", async () => {
		const { sent } = host();
		const agent = wakeAgent([]);
		agent.accountUsage = async () => {
			throw new TypeError("entries.slice is not a function");
		};

		await notifyWake(agent, "completed", shared().convGen);

		assert.equal(sent.length, 1, "the report went out anyway");
	});

	it("still delivers the report when the bill rejects on a failed turn", async () => {
		const { sent } = host();
		const agent = wakeAgent([]);
		agent.accountUsage = async () => {
			throw new Error('RPC timeout waiting for "get_entries" response');
		};

		await notifyWake(agent, "failed", shared().convGen);

		assert.equal(sent.length, 1);
	});
});
