import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { delta, setup } from "./fake-footer.js";

/**
 * The `↑ ↓ R W $` totals must mean the same thing as pi's built-in footer, and
 * anything folded in from outside this conversation must say so.
 *
 * pi 1.8.0 `dist/modes/interactive/components/footer.js:getSessionStats` folds
 * four entry classes into the same five totals:
 *
 *   type:"usage"                                        (another session's spend)
 *   message role:"assistant"        (+ the CH update)
 *   message role:"toolResult" with usage
 *   compaction | branch_summary     with usage
 */

const assistant = (usage: Record<string, unknown>) => ({ type: "message", message: { role: "assistant", usage } });

// Distinct numbers per class: an isolated entry must reproduce its own values
// exactly, so a class silently dropped from the loop fails its own assertion
// instead of hiding inside a total.
const OWN = assistant({ input: 1000, output: 200, cacheRead: 400, cacheWrite: 60, cost: { total: 0.001 } });
const TOOL = {
	type: "message",
	message: {
		role: "toolResult",
		usage: { input: 5000, output: 300, cacheRead: 800, cacheWrite: 30, cost: { total: 0.002 } },
	},
};
const COMPACTED = {
	type: "compaction",
	usage: { input: 3000, output: 250, cacheRead: 250, cacheWrite: 40, cost: { total: 0.003 } },
};
const BRANCHED = {
	type: "branch_summary",
	usage: { input: 2000, output: 150, cacheRead: 70, cacheWrite: 0, cost: { total: 0.004 } },
};
const BILLED = {
	type: "usage",
	usage: { input: 1000, output: 100, cacheRead: 2000, cacheWrite: 10, cost: { total: 0.5 } },
};

describe("footer totals — the four entry classes pi sums", () => {
	it("counts the assistant message", async () => {
		const { renderLine, fire } = setup([OWN]);
		await fire("session_start");
		const line = renderLine();
		assert.match(line, /↑1\.0k/);
		assert.match(line, /↓200/);
		assert.match(line, /R400/);
		assert.match(line, /W60/);
		assert.match(line, /\$0\.001/);
	});

	it("counts a tool result's usage", async () => {
		const { renderLine, fire } = setup([TOOL]);
		await fire("session_start");
		const line = renderLine();
		assert.match(line, /↑5\.0k/);
		assert.match(line, /↓300/);
		assert.match(line, /R800/);
		assert.match(line, /W30/);
		assert.match(line, /\$0\.002/);
		// No assistant turn exists, so there is no prompt-reuse rate to report.
		assert.doesNotMatch(line, /CH/);
	});

	it("counts a compaction's usage", async () => {
		const { renderLine, fire } = setup([COMPACTED]);
		await fire("session_start");
		const line = renderLine();
		assert.match(line, /↑3\.0k/);
		assert.match(line, /↓250/);
		assert.match(line, /R250/);
		assert.match(line, /W40/);
		assert.match(line, /\$0\.003/);
	});

	it("counts a branch summary's usage", async () => {
		const { renderLine, fire } = setup([BRANCHED]);
		await fire("session_start");
		const line = renderLine();
		assert.match(line, /↑2\.0k/);
		assert.match(line, /↓150/);
		assert.match(line, /R70/);
		assert.match(line, /\$0\.004/);
	});

	it("sums all four classes together", async () => {
		const { renderLine, fire } = setup([OWN, TOOL, COMPACTED, BRANCHED]);
		await fire("session_start");
		const line = renderLine();
		assert.match(line, /↑11k/, "1000 + 5000 + 3000 + 2000");
		assert.match(line, /↓900/, "200 + 300 + 250 + 150");
		assert.match(line, /R1\.5k/, "400 + 800 + 250 + 70");
		assert.match(line, /W130/, "60 + 30 + 40 + 0");
		assert.match(line, /\$0\.010/, "0.001 + 0.002 + 0.003 + 0.004");
	});
});

describe("footer CH — last assistant turn only", () => {
	it("uses the last assistant message, not the first", async () => {
		const first = assistant({ input: 100, output: 10, cacheRead: 100, cacheWrite: 0, cost: { total: 0 } });
		const last = assistant({ input: 300, output: 10, cacheRead: 100, cacheWrite: 0, cost: { total: 0 } });
		const { renderLine, fire } = setup([first, last]);
		await fire("session_start");
		// first: 100/200 = 50.0%; last: 100/400 = 25.0%
		assert.match(renderLine(), /CH25\.0%/);
		assert.doesNotMatch(renderLine(), /CH50\.0%/);
	});

	it("clears the cell when the last assistant turn has no prompt tokens", async () => {
		const first = assistant({ input: 100, output: 10, cacheRead: 100, cacheWrite: 0, cost: { total: 0 } });
		const last = assistant({ input: 0, output: 10, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } });
		const { renderLine, fire } = setup([first, last]);
		await fire("session_start");
		const line = renderLine();
		// pt === 0 → undefined, the cell disappears. Keeping the previous 50.0%
		// is the old behaviour and reported a ratio for a prompt that had none.
		assert.doesNotMatch(line, /CH/);
		// The cache-read total is untouched by the CH rule.
		assert.match(line, /R100/);
	});

	it("is not moved by a billed usage entry, however much cache it read", async () => {
		const own = assistant({ input: 100, output: 10, cacheRead: 100, cacheWrite: 0, cost: { total: 0 } });
		const billed = {
			type: "usage",
			usage: { input: 100, output: 10, cacheRead: 9900, cacheWrite: 0, cost: { total: 0.5 } },
		};
		const { renderLine, fire } = setup([own, billed]);
		await fire("session_start");
		const line = renderLine();
		assert.match(line, /CH50\.0%/, "this conversation: 100 read of 200 prompt tokens");
		assert.doesNotMatch(line, /CH99/, "the billed session's 9900 reads are not this conversation's reuse");
		assert.match(line, /R10k/, "…but they are still spend on this session");
	});
});

describe("footer marker — aggregated totals carry ₊", () => {
	it("marks every aggregated total when a usage entry is folded in", async () => {
		const { renderLine, fire } = setup([OWN, TOOL, COMPACTED, BRANCHED, BILLED]);
		await fire("session_start");
		const line = renderLine();
		assert.match(line, /↑12k\u208A/, "11000 + 1000");
		assert.match(line, /↓1\.0k\u208A/, "900 + 100");
		assert.match(line, /R3\.5k\u208A/, "1520 + 2000");
		assert.match(line, /W140\u208A/, "130 + 10");
		assert.match(line, /\$0\.510\u208A/, "0.010 + 0.500");
	});

	it("leaves the totals unmarked without a usage entry", async () => {
		const { renderLine, fire } = setup([OWN, TOOL, COMPACTED, BRANCHED]);
		await fire("session_start");
		const line = renderLine();
		assert.ok(line.includes("↑"), "sanity: totals are printed");
		assert.equal(line.includes("\u208A"), false, "no aggregated value → no marker anywhere");
	});

	it("never marks TPS, TTFT or CH — they are not summed from elsewhere", async () => {
		const { renderLine, renderTps, fire } = setup([OWN, BILLED]);
		await fire("session_start");
		await fire("turn_start");
		await fire("message_update", delta("a".repeat(400)));
		await fire("message_end", { message: { role: "assistant", usage: { output: 500 } } });
		const line = renderLine();
		assert.ok(renderTps(), "sanity: a TPS cell is printed");
		assert.match(line, /↑2\.0k\u208A/, "sanity: the aggregated total is marked");
		assert.equal(line.includes("T/s\u208A"), false);
		assert.equal(line.includes("ms\u208A"), false, "TTFT");
		assert.equal(line.includes("%\u208A"), false, "CH / context percent");
		assert.match(line, /CH27\.4%/);
	});
});

describe("footer totals — the ₊ marker means someone else's spend", () => {
	const assistant = {
		type: "message",
		message: {
			role: "assistant",
			usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: { total: 0.001 } },
		},
	};

	it("stays off for pi's own cache warming (prompt caching is on by default)", () => {
		const { renderLine, fire } = setup([
			assistant,
			// pi writes this itself on an idle session — no subagent involved.
			{
				type: "usage",
				kind: "cache_warm",
				provider: "p",
				model: "m",
				usage: { input: 0, output: 0, cacheRead: 900, cacheWrite: 0, cost: { total: 0.012 } },
			},
		]);
		return fire("session_start").then(() => {
			const line = renderLine();
			assert.doesNotMatch(line, /₊/, "cache warming is not spend from elsewhere");
			assert.match(line, /\$0\.013/, "it still counts toward the totals");
		});
	});

	it("turns on for a row another session billed in", async () => {
		const { renderLine, fire } = setup([
			assistant,
			{
				type: "usage",
				kind: "subagent",
				provider: "p",
				model: "m",
				usage: { input: 100, output: 0, cacheRead: 0, cacheWrite: 0, cost: { total: 0.5 } },
			},
		]);
		await fire("session_start");
		assert.match(renderLine(), /₊/);
	});
});

describe("footer totals — the entry-count cache", () => {
	const assistant = {
		type: "message",
		message: {
			role: "assistant",
			usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: { total: 0.001 } },
		},
	};

	it("re-renders the same instance without recomputing, and notices a length change", async () => {
		const live: unknown[] = [assistant];
		const { renderLine, fire } = setup(live);
		await fire("session_start");

		const first = renderLine();
		assert.equal(renderLine(), first, "same log, same line");

		// Append an ordinary turn: the numbers move (so the cache must have
		// recomputed) and the marker still does not appear.
		live.push({
			type: "message",
			message: {
				role: "assistant",
				usage: { input: 20, output: 5, cacheRead: 0, cacheWrite: 0, cost: { total: 0.002 } },
			},
		});
		const second = renderLine();
		assert.notEqual(second, first);
		assert.match(second, /\$0\.003/);
		assert.doesNotMatch(second, /₊/);

		// And a row billed in from elsewhere: numbers move, marker appears — the
		// cache must notice both on the frame after the append.
		live.push({
			type: "usage",
			kind: "subagent",
			provider: "p",
			model: "m",
			usage: { input: 100, output: 0, cacheRead: 0, cacheWrite: 0, cost: { total: 0.5 } },
		});
		const third = renderLine();
		assert.match(third, /\$0\.503₊/);
		assert.match(third, /↑130₊/, "10 + 20 + 100 input tokens");
	});
});

describe("footer totals — shapes that carry no usage", () => {
	it("an assistant message without usage clears CH instead of keeping a stale value", async () => {
		const withUsage = {
			type: "message",
			message: {
				role: "assistant",
				usage: { input: 0, output: 0, cacheRead: 100, cacheWrite: 0, cost: { total: 0.001 } },
			},
		};
		const withoutUsage = { type: "message", message: { role: "assistant" } };
		const { renderLine, fire } = setup([withUsage, withoutUsage]);
		await fire("session_start");

		const line = renderLine();
		assert.doesNotMatch(line, /CH\d/, "no prompt tokens, no reuse rate");
		assert.match(line, /R100/, "the tokens themselves still count");
	});

	it("skips a compaction entry that carries no usage", async () => {
		const assistant = {
			type: "message",
			message: {
				role: "assistant",
				usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: { total: 0.001 } },
			},
		};
		const { renderLine, fire } = setup([assistant, { type: "compaction", summary: "…" }]);
		await fire("session_start");
		assert.match(renderLine(), /\$0\.001/);
	});
});

describe("footer totals — the cache key covers the session, not just the length", () => {
	it("recomputes when another session reports the same entry count", async () => {
		let session = "s1";
		const live: unknown[] = [
			{
				type: "message",
				message: {
					role: "assistant",
					usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: { total: 0.001 } },
				},
			},
		];
		const { renderLine, fire } = setup(live, { sessionId: () => session });
		await fire("session_start");
		assert.match(renderLine(), /\$0\.001/);

		// A fork hands us a different conversation with the same number of entries:
		// an entry-count key alone would answer with the previous session's totals.
		session = "s2";
		live[0] = {
			type: "message",
			message: {
				role: "assistant",
				usage: { input: 20, output: 5, cacheRead: 0, cacheWrite: 0, cost: { total: 0.002 } },
			},
		};
		assert.match(renderLine(), /\$0\.002/, "the key changed even though the count did not");
	});
});

describe("footer marker — it needs an entry that actually added something", () => {
	it("stays off for a usage row that carries no usage", async () => {
		const { renderLine, fire } = setup([
			{
				type: "message",
				message: {
					role: "assistant",
					usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: { total: 0.001 } },
				},
			},
			// a malformed or foreign row: it names no numbers, so the totals did not
			// gain anything and the marker's claim ("part of this came from
			// elsewhere") would be false
			{ type: "usage", kind: "subagent", provider: "p", model: "m" },
		]);
		await fire("session_start");
		const line = renderLine();
		assert.doesNotMatch(line, /₊/);
		assert.match(line, /\$0\.001/);
	});
});
