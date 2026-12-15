import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type FooterCalls, setup } from "./fake-footer.js";

/**
 * The footer cache must not rescan the session on every keystroke. Pi's
 * built-in footer caches the same scans (1.8.0 `footer.js:getSessionStats`)
 * keyed by session + sessionId + leafId + entryCount + the model whose
 * context window applies; this suite pins the parity key extended with a
 * routed-ref fingerprint for virtual models (`api === "pi-virtual"`).
 *
 * Counting protocol in every test: warm one render, snapshot `calls`, then
 * assert deltas on the expensive counters.
 */

const assistantEntry = (usage: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
	type: "message",
	message: { role: "assistant", usage, ...extra },
});

type ExpensiveCounterKey = keyof FooterCalls;
const counterDelta = (snap: FooterCalls, calls: FooterCalls, key: ExpensiveCounterKey): number =>
	calls[key] - snap[key];

const USAGE = { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: { total: 0.001 } };

describe("footer cache — hits do no session scans", () => {
	it("scale gate: 8697 entries, 200 keystroke renders scan nothing; one append rescans once", async () => {
		const entry = assistantEntry(USAGE);
		const entries: unknown[] = Array.from({ length: 8697 }, () => entry);
		const h = setup(entries);
		await h.fire("session_start");
		h.renderLine();
		const snap = { ...h.calls };

		for (let i = 0; i < 200; i++) h.renderLine();
		// One O(1) probe per render — not an entries.length scan.
		assert.equal(counterDelta(snap, h.calls, "getEntryCount"), 200);
		assert.equal(counterDelta(snap, h.calls, "getLeafId"), 200);
		assert.equal(counterDelta(snap, h.calls, "getEntries"), 0);
		assert.equal(counterDelta(snap, h.calls, "getContextUsage"), 0);
		assert.equal(counterDelta(snap, h.calls, "getSessionName"), 0);

		entries.push(entry);
		h.renderLine();
		assert.equal(counterDelta(snap, h.calls, "getEntries"), 1);
		assert.equal(counterDelta(snap, h.calls, "getContextUsage"), 1);
		assert.equal(counterDelta(snap, h.calls, "getSessionName"), 1);

		for (let i = 0; i < 10; i++) h.renderLine();
		assert.equal(counterDelta(snap, h.calls, "getEntries"), 1);
		assert.equal(counterDelta(snap, h.calls, "getContextUsage"), 1);
		assert.equal(counterDelta(snap, h.calls, "getSessionName"), 1);
	});

	it("compaction null: percent becomes ?/200k (auto) on the miss, then recovers", async () => {
		const entries: unknown[] = [assistantEntry(USAGE)];
		const h = setup(entries);
		await h.fire("session_start");
		assert.match(h.renderLine(), /10\.0%/);

		// A percent-only change with no key change is a hit (cached ctxUsage) —
		// builtin parity. The 20% check therefore rides a miss (the append).
		h.setContextUsage({ percent: 20, contextWindow: 200000 });
		entries.push({ type: "compaction", usage: { ...USAGE } });
		assert.match(h.renderLine(), /20\.0%/);

		h.setContextUsage({ percent: null, contextWindow: 200000 });
		entries.push({ type: "compaction", usage: { ...USAGE } });
		const line = h.renderLine();
		assert.match(line, /\?\/200k \(auto\)/);
		assert.doesNotMatch(line, /20\.0%/);

		h.setContextUsage({ percent: 5, contextWindow: 200000 });
		entries.push(assistantEntry(USAGE));
		assert.match(h.renderLine(), /5\.0%/);
	});

	it("rename/clear: session name on row 0 follows the miss that recomputes it", async () => {
		const entries: unknown[] = [assistantEntry(USAGE)];
		const h = setup(entries);
		await h.fire("session_start");
		assert.doesNotMatch(h.renderLines()[0], /•/);
		const snap = { ...h.calls };

		entries.push({ type: "session_info" });
		h.setSessionName("my sess");
		assert.match(h.renderLines()[0], /• my sess/);
		assert.equal(counterDelta(snap, h.calls, "getSessionName"), 1);

		const snap2 = { ...h.calls };
		entries.push({ type: "session_info" });
		h.setSessionName(null);
		assert.doesNotMatch(h.renderLines()[0], /my sess/);
		assert.equal(counterDelta(snap2, h.calls, "getSessionName"), 1);
	});

	it("leaf-only change: miss via leafId, totals survive, then null leaf misses again", async () => {
		const entries: unknown[] = [assistantEntry(USAGE)];
		const h = setup(entries);
		await h.fire("session_start");
		assert.match(h.renderLine(), /\$0\.001/);
		assert.match(h.renderLine(), /10\.0%/);
		const snap = { ...h.calls };

		h.setLeafId("l2");
		h.setContextUsage({ percent: 42, contextWindow: 200000 });
		const line = h.renderLine();
		assert.match(line, /42\.0%/);
		assert.match(line, /\$0\.001/);
		assert.equal(counterDelta(snap, h.calls, "getEntries"), 1);
		assert.equal(counterDelta(snap, h.calls, "getContextUsage"), 1);
		assert.equal(counterDelta(snap, h.calls, "getSessionName"), 1);

		h.setLeafId(null);
		h.setContextUsage({ percent: 0, contextWindow: 200000 });
		assert.match(h.renderLine(), /0\.0%/);
	});

	it("model reassignment: new model ref misses and the new window applies", async () => {
		const entries: unknown[] = [assistantEntry(USAGE)];
		const h = setup(entries);
		await h.fire("session_start");
		h.renderLine();
		const snap = { ...h.calls };

		h.setModel({ id: "m2", provider: "p", contextWindow: 100000 });
		const line = h.renderLine();
		assert.match(line, /10\.0%\/100k/);
		assert.match(line, /m2/);
		assert.equal(counterDelta(snap, h.calls, "getContextUsage"), 1);
	});

	it("fallback without getEntryCount: appends still update totals and percent", async () => {
		const entries: unknown[] = [assistantEntry(USAGE)];
		const h = setup(entries);
		h.setOmitEntryCount(true);
		await h.fire("session_start");
		assert.match(h.renderLine(), /\$0\.001/);

		entries.push(assistantEntry({ ...USAGE, cost: { total: 0.002 } }));
		assert.match(h.renderLine(), /\$0\.003/);

		h.setContextUsage({ percent: 33, contextWindow: 200000 });
		entries.push({ type: "message", message: { role: "user", content: "hi" } });
		assert.match(h.renderLine(), /33\.0%/);
	});

	it("thinkingLevel is live per render and never touches the cache", async () => {
		const h = setup([assistantEntry(USAGE)]);
		await h.fire("session_start");
		h.renderLine();
		const snap = { ...h.calls };

		h.setThinkingLevel("high");
		assert.match(h.renderLine(), /m • high/);
		assert.equal(counterDelta(snap, h.calls, "getContextUsage"), 0);
		assert.equal(counterDelta(snap, h.calls, "getEntries"), 0);
		assert.equal(counterDelta(snap, h.calls, "getSessionName"), 0);
	});

	it("non-usage append: miss via entryCount, percent updates, totals unchanged", async () => {
		const entries: unknown[] = [assistantEntry(USAGE)];
		const h = setup(entries);
		await h.fire("session_start");
		h.renderLine();

		entries.push({ type: "message", message: { role: "user", content: "hi" } });
		h.setContextUsage({ percent: 11, contextWindow: 200000 });
		const line = h.renderLine();
		assert.match(line, /11\.0%/);
		assert.match(line, /\$0\.001/);
	});

	it("entryCount key comes from the override, not entries.length", async () => {
		// Warm with override == length, then move only the override: a miss here
		// can only come from the impl keying on getEntryCount()'s value.
		const entries: unknown[] = [assistantEntry(USAGE)];
		const h = setup(entries);
		h.setEntryCountOverride(entries.length);
		await h.fire("session_start");
		assert.match(h.renderLine(), /10\.0%/);
		const snap = { ...h.calls };

		h.setEntryCountOverride(entries.length + 1);
		h.setContextUsage({ percent: 77, contextWindow: 200000 });
		assert.match(h.renderLine(), /77\.0%/);
		assert.equal(counterDelta(snap, h.calls, "getContextUsage"), 1);
		assert.equal(entries.length, 1);
	});

	it("sessionId segment: a new session id misses with the same entries", async () => {
		let sess = "s1";
		const h = setup([assistantEntry(USAGE)], { sessionId: () => sess });
		await h.fire("session_start");
		assert.match(h.renderLine(), /10\.0%/);
		const snap = { ...h.calls };

		sess = "s2";
		h.setContextUsage({ percent: 44, contextWindow: 200000 });
		assert.match(h.renderLine(), /44\.0%/);
		assert.equal(counterDelta(snap, h.calls, "getContextUsage"), 1);
	});

	it("sessionManager segment: a swapped manager identity misses", async () => {
		const h = setup([assistantEntry(USAGE)]);
		await h.fire("session_start");
		assert.match(h.renderLine(), /10\.0%/);
		const snap = { ...h.calls };

		h.swapSessionManager();
		h.setContextUsage({ percent: 55, contextWindow: 200000 });
		assert.match(h.renderLine(), /55\.0%/);
		assert.equal(counterDelta(snap, h.calls, "getContextUsage"), 1);
	});

	it("omit getLeafId: leaf moves are invisible until another key field moves", async () => {
		const entries: unknown[] = [assistantEntry(USAGE)];
		const h = setup(entries);
		h.setOmitGetLeafId(true);
		await h.fire("session_start");
		assert.match(h.renderLine(), /10\.0%/);
		const snap = { ...h.calls };

		// Documented limitation: without getLeafId the impl reads "" forever, so
		// this leaf move cannot miss on its own.
		h.setLeafId("l2");
		h.setContextUsage({ percent: 55, contextWindow: 200000 });
		assert.match(h.renderLine(), /10\.0%/);
		assert.equal(counterDelta(snap, h.calls, "getContextUsage"), 0);

		entries.push({ type: "message", message: { role: "user", content: "hi" } });
		assert.match(h.renderLine(), /55\.0%/);
	});

	it("omit getSessionName + getContextUsage: renders survive, totals still track", async () => {
		const entries: unknown[] = [assistantEntry(USAGE)];
		const h = setup(entries);
		h.setOmitGetSessionName(true);
		h.setOmitGetContextUsage(true);
		await h.fire("session_start");
		const line = h.renderLine();
		assert.match(line, /\$0\.001/);
		assert.match(line, /\?\/200k \(auto\)/);

		entries.push(assistantEntry({ ...USAGE, cost: { total: 0.002 } }));
		assert.match(h.renderLine(), /\$0\.003/);
	});

	it("git branch is live per render and never touches the cache", async () => {
		const h = setup([assistantEntry(USAGE)]);
		await h.fire("session_start");
		h.renderLine();
		const snap = { ...h.calls };

		h.setGitBranch("main");
		assert.match(h.renderLines()[0], /\(main\)/);
		assert.equal(counterDelta(snap, h.calls, "getEntries"), 0);
		assert.equal(counterDelta(snap, h.calls, "getContextUsage"), 0);
		assert.equal(counterDelta(snap, h.calls, "getSessionName"), 0);
	});
});

describe("footer cache — virtual-model fingerprint", () => {
	it("hit while the routed ref is stable; miss when the registry hands a new object", async () => {
		const entry = { ...assistantEntry(USAGE, { provider: "pp", model: "pm", stopReason: "stop" }), id: "a1" };
		const entries: unknown[] = [entry];
		const h = setup(entries);
		h.setModel({ id: "v", provider: "p", api: "pi-virtual", contextWindow: 0 });
		h.setRegistryModel("pp", "pm", { id: "pm", provider: "pp", api: "openai-compat", contextWindow: 200000 });
		h.setContextUsage({ percent: 10, contextWindow: 200000 });
		await h.fire("session_start");
		assert.match(h.renderLine(), /10\.0%\/200k/);
		const snap = { ...h.calls };

		for (let i = 0; i < 20; i++) h.renderLine();
		assert.equal(counterDelta(snap, h.calls, "getContextUsage"), 0);
		assert.equal(counterDelta(snap, h.calls, "getEntries"), 0);
		// Hits never recapture, but a virtual hit still resolves the routed ref.
		assert.equal(counterDelta(snap, h.calls, "buildContextEntries"), 0);
		assert.equal(counterDelta(snap, h.calls, "find"), 20);

		h.setRegistryModel("pp", "pm", { id: "pm", provider: "pp", api: "openai-compat", contextWindow: 100000 });
		h.setContextUsage({ percent: 20, contextWindow: 100000 });
		assert.match(h.renderLine(), /20\.0%\/100k/);
		assert.equal(counterDelta(snap, h.calls, "getContextUsage"), 1);

		// Miss-side pinned: an append recaptures once (one buildContextEntries,
		// one find for that render) — hits alone never recapture.
		const snap2 = { ...h.calls };
		entries.push(entry);
		h.renderLine();
		assert.equal(counterDelta(snap2, h.calls, "buildContextEntries"), 1);
		assert.equal(counterDelta(snap2, h.calls, "find"), 1);
	});

	it("context_edit capture: a null-edited latest response is skipped, the older one guards", async () => {
		const aOld = {
			...assistantEntry(
				{ input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: { total: 0.001 } },
				{ provider: "p1", model: "m1", stopReason: "stop" },
			),
			id: "a1",
		};
		const aNew = {
			...assistantEntry(
				{ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } },
				{ provider: "p2", model: "m2", stopReason: "stop" },
			),
			id: "a2",
		};
		const entries: unknown[] = [aOld, aNew, { type: "context_edit", targetId: "a2", replacement: null }];
		const h = setup(entries);
		h.setModel({ id: "v", provider: "p", api: "pi-virtual", contextWindow: 0 });
		h.setRegistryModel("p1", "m1", { id: "m1", provider: "p1", api: "x", contextWindow: 200000 });
		h.setRegistryModel("p2", "m2", { id: "m2", provider: "p2", api: "x", contextWindow: 200000 });
		h.setContextUsage({ percent: 10, contextWindow: 200000 });
		await h.fire("session_start");
		assert.match(h.renderLine(), /10\.0%/);
		const snap = { ...h.calls };

		// (i) Only p2 changes: capture must hold p1/m1, so this still hits.
		h.setRegistryModel("p2", "m2", { id: "m2", provider: "p2", api: "x", contextWindow: 200000 });
		h.setContextUsage({ percent: 99, contextWindow: 200000 });
		assert.match(h.renderLine(), /10\.0%/);
		assert.equal(counterDelta(snap, h.calls, "getContextUsage"), 0);

		// (ii) p1 changes: the fingerprint moves, so this misses.
		h.setRegistryModel("p1", "m1", { id: "m1", provider: "p1", api: "x", contextWindow: 100000 });
		h.setContextUsage({ percent: 33, contextWindow: 100000 });
		assert.match(h.renderLine(), /33\.0%\/100k/);
	});

	it("undefined sentinel: a cached undefined ctxUsage still hits until the model ref moves", async () => {
		const h = setup([assistantEntry(USAGE)]);
		h.setContextUsage(undefined);
		await h.fire("session_start");
		assert.match(h.renderLine(), /\?\/200k \(auto\)/);
		const snap = { ...h.calls };

		for (let i = 0; i < 10; i++) h.renderLine();
		assert.equal(counterDelta(snap, h.calls, "getContextUsage"), 0);

		h.setModel({ id: "m", provider: "p", contextWindow: 200000 });
		h.setContextUsage({ percent: 15, contextWindow: 200000 });
		assert.match(h.renderLine(), /15\.0%/);
	});

	it("unstable provider degenerates correctly: fresh model objects miss every render", async () => {
		const entry = { ...assistantEntry(USAGE, { provider: "pp", model: "pm", stopReason: "stop" }), id: "a1" };
		const h = setup([entry]);
		h.setModel({ id: "v", provider: "p", api: "pi-virtual", contextWindow: 0 });
		h.setRegistryModel("pp", "pm", { id: "pm", provider: "pp", api: "openai-compat", contextWindow: 200000 });
		h.setFindFreshEachCall(true);
		h.setContextUsage({ percent: 10, contextWindow: 200000 });
		await h.fire("session_start");
		h.renderLine();
		const snap = { ...h.calls };

		h.setContextUsage({ percent: 30, contextWindow: 200000 });
		assert.match(h.renderLine(), /30\.0%/);
		assert.equal(counterDelta(snap, h.calls, "getContextUsage"), 1);

		const snap2 = { ...h.calls };
		for (let i = 0; i < 5; i++) {
			if (i === 4) h.setContextUsage({ percent: 31, contextWindow: 200000 });
			h.renderLine();
		}
		assert.equal(counterDelta(snap2, h.calls, "getContextUsage"), 5);
		assert.match(h.renderLine(), /31\.0%/);
	});

	it("error/aborted responses never become the captured identity", async () => {
		const good = {
			...assistantEntry(USAGE, { provider: "pGood", model: "mGood", stopReason: "stop" }),
			id: "a1",
		};
		const bad = {
			...assistantEntry(USAGE, { provider: "pBad", model: "mBad", stopReason: "error" }),
			id: "a2",
		};
		const h = setup([good, bad]);
		h.setModel({ id: "v", provider: "p", api: "pi-virtual", contextWindow: 0 });
		h.setRegistryModel("pGood", "mGood", { id: "mGood", provider: "pGood", api: "x", contextWindow: 200000 });
		h.setRegistryModel("pBad", "mBad", { id: "mBad", provider: "pBad", api: "x", contextWindow: 200000 });
		h.setContextUsage({ percent: 10, contextWindow: 200000 });
		await h.fire("session_start");
		assert.match(h.renderLine(), /10\.0%/);
		const snap = { ...h.calls };

		// Only the errored response's registry entry moves: capture holds pGood.
		h.setRegistryModel("pBad", "mBad", { id: "mBad", provider: "pBad", api: "x", contextWindow: 200000 });
		h.setContextUsage({ percent: 99, contextWindow: 200000 });
		assert.match(h.renderLine(), /10\.0%/);
		assert.equal(counterDelta(snap, h.calls, "getContextUsage"), 0);

		h.setRegistryModel("pGood", "mGood", { id: "mGood", provider: "pGood", api: "x", contextWindow: 100000 });
		h.setContextUsage({ percent: 33, contextWindow: 100000 });
		assert.match(h.renderLine(), /33\.0%\/100k/);
	});

	it("omit registry.find: ctxUsage goes live, totals stay cached", async () => {
		const entry = { ...assistantEntry(USAGE, { provider: "pp", model: "pm", stopReason: "stop" }), id: "a1" };
		const entries: unknown[] = [entry];
		const h = setup(entries);
		h.setModel({ id: "v", provider: "p", api: "pi-virtual", contextWindow: 0 });
		h.setOmitRegistryFind(true);
		h.setContextUsage({ percent: 10, contextWindow: 200000 });
		await h.fire("session_start");
		assert.match(h.renderLine(), /10\.0%/);
		const snap = { ...h.calls };

		h.setContextUsage({ percent: 66, contextWindow: 200000 });
		for (let i = 0; i < 3; i++) assert.match(h.renderLine(), /66\.0%/);
		assert.equal(counterDelta(snap, h.calls, "getContextUsage"), 3);
		assert.equal(counterDelta(snap, h.calls, "getEntries"), 0);

		entries.push(assistantEntry(USAGE));
		h.renderLine();
		assert.equal(counterDelta(snap, h.calls, "getEntries"), 1);
	});

	it("uncacheable-hit write-back: restoring find serves the last live ctxUsage, not miss-time stale", async () => {
		// No successful assistant: capture is none, so the key's routedRef is
		// undefined and a restored find hits by undefined === undefined.
		const entries: unknown[] = [{ type: "message", message: { role: "user", content: "hi" } }];
		const h = setup(entries);
		h.setModel({ id: "v", provider: "p", api: "pi-virtual", contextWindow: 0 });
		h.setOmitRegistryFind(true);
		h.setContextUsage({ percent: 10, contextWindow: 200000 });
		await h.fire("session_start");
		assert.match(h.renderLine(), /10\.0%/);

		h.setContextUsage({ percent: 66, contextWindow: 200000 });
		assert.match(h.renderLine(), /66\.0%/);

		h.setOmitRegistryFind(false);
		const snap = { ...h.calls };
		assert.match(h.renderLine(), /66\.0%/);
		assert.equal(counterDelta(snap, h.calls, "getContextUsage"), 0);
	});

	it("level-2 fallback: without buildContextEntries, capture comes from getBranch()", async () => {
		const common = {
			...assistantEntry(USAGE, { provider: "pCommon", model: "mCommon", stopReason: "stop" }),
			id: "a0",
		};
		const off1 = {
			...assistantEntry(USAGE, { provider: "pOff", model: "mOff", stopReason: "stop" }),
			id: "off1",
		};
		const on1 = {
			...assistantEntry(USAGE, { provider: "pOn", model: "mOn", stopReason: "stop" }),
			id: "on1",
		};
		const entries: unknown[] = [common, off1];
		const branchEntries: unknown[] = [common, on1];
		const h = setup(entries);
		h.setModel({ id: "v", provider: "p", api: "pi-virtual", contextWindow: 0 });
		h.setOmitBuildContextEntries(true);
		h.setBranchEntries(branchEntries);
		h.setRegistryModel("pOff", "mOff", { id: "mOff", provider: "pOff", api: "x", contextWindow: 200000 });
		h.setRegistryModel("pOn", "mOn", { id: "mOn", provider: "pOn", api: "x", contextWindow: 200000 });
		h.setContextUsage({ percent: 10, contextWindow: 200000 });
		const snap0 = { ...h.calls };
		await h.fire("session_start");
		assert.match(h.renderLine(), /10\.0%/);
		assert.equal(counterDelta(snap0, h.calls, "getBranch"), 1);
		const snap = { ...h.calls };

		for (let i = 0; i < 10; i++) h.renderLine();
		assert.equal(counterDelta(snap, h.calls, "getBranch"), 0);

		// Only the off-branch registry entry moves: capture holds pOn/mOn.
		h.setRegistryModel("pOff", "mOff", { id: "mOff", provider: "pOff", api: "x", contextWindow: 200000 });
		h.setContextUsage({ percent: 99, contextWindow: 200000 });
		assert.match(h.renderLine(), /10\.0%/);
		assert.equal(counterDelta(snap, h.calls, "getContextUsage"), 0);

		h.setRegistryModel("pOn", "mOn", { id: "mOn", provider: "pOn", api: "x", contextWindow: 100000 });
		h.setContextUsage({ percent: 33, contextWindow: 100000 });
		assert.match(h.renderLine(), /33\.0%\/100k/);
	});

	it("level-3 fallback: without buildContextEntries or getBranch, capture falls to the full log", async () => {
		const common = {
			...assistantEntry(USAGE, { provider: "pCommon", model: "mCommon", stopReason: "stop" }),
			id: "a0",
		};
		const off1 = {
			...assistantEntry(USAGE, { provider: "pOff", model: "mOff", stopReason: "stop" }),
			id: "off1",
		};
		const on1 = {
			...assistantEntry(USAGE, { provider: "pOn", model: "mOn", stopReason: "stop" }),
			id: "on1",
		};
		const entries: unknown[] = [common, off1];
		const branchEntries: unknown[] = [common, on1];
		const h = setup(entries);
		h.setModel({ id: "v", provider: "p", api: "pi-virtual", contextWindow: 0 });
		h.setOmitBuildContextEntries(true);
		h.setOmitGetBranch(true);
		h.setBranchEntries(branchEntries);
		h.setRegistryModel("pOff", "mOff", { id: "mOff", provider: "pOff", api: "x", contextWindow: 200000 });
		h.setRegistryModel("pOn", "mOn", { id: "mOn", provider: "pOn", api: "x", contextWindow: 200000 });
		h.setContextUsage({ percent: 10, contextWindow: 200000 });
		await h.fire("session_start");
		assert.match(h.renderLine(), /10\.0%/);
		const snap = { ...h.calls };

		// Capture fell through to the full log (pOff), so pOn cannot move the key.
		h.setRegistryModel("pOn", "mOn", { id: "mOn", provider: "pOn", api: "x", contextWindow: 200000 });
		h.setContextUsage({ percent: 99, contextWindow: 200000 });
		assert.match(h.renderLine(), /10\.0%/);
		assert.equal(counterDelta(snap, h.calls, "getContextUsage"), 0);

		h.setRegistryModel("pOff", "mOff", { id: "mOff", provider: "pOff", api: "x", contextWindow: 100000 });
		h.setContextUsage({ percent: 33, contextWindow: 100000 });
		assert.match(h.renderLine(), /33\.0%\/100k/);
	});

	it("aborted responses never become the captured identity", async () => {
		const good = {
			...assistantEntry(USAGE, { provider: "pGood", model: "mGood", stopReason: "stop" }),
			id: "a1",
		};
		const err = {
			...assistantEntry(USAGE, { provider: "pErr", model: "mErr", stopReason: "error" }),
			id: "a2",
		};
		const ab = {
			...assistantEntry(USAGE, { provider: "pAb", model: "mAb", stopReason: "aborted" }),
			id: "a3",
		};
		const h = setup([good, err, ab]);
		h.setModel({ id: "v", provider: "p", api: "pi-virtual", contextWindow: 0 });
		h.setRegistryModel("pGood", "mGood", { id: "mGood", provider: "pGood", api: "x", contextWindow: 200000 });
		h.setRegistryModel("pErr", "mErr", { id: "mErr", provider: "pErr", api: "x", contextWindow: 200000 });
		h.setRegistryModel("pAb", "mAb", { id: "mAb", provider: "pAb", api: "x", contextWindow: 200000 });
		h.setContextUsage({ percent: 10, contextWindow: 200000 });
		await h.fire("session_start");
		assert.match(h.renderLine(), /10\.0%/);
		const snap = { ...h.calls };

		// Only the aborted response's registry entry moves: capture holds pGood.
		h.setRegistryModel("pAb", "mAb", { id: "mAb", provider: "pAb", api: "x", contextWindow: 200000 });
		h.setContextUsage({ percent: 99, contextWindow: 200000 });
		assert.match(h.renderLine(), /10\.0%/);
		assert.equal(counterDelta(snap, h.calls, "getContextUsage"), 0);

		h.setRegistryModel("pGood", "mGood", { id: "mGood", provider: "pGood", api: "x", contextWindow: 100000 });
		h.setContextUsage({ percent: 33, contextWindow: 100000 });
		assert.match(h.renderLine(), /33\.0%\/100k/);
	});

	it("virtual + compaction: capture starts at the compaction suffix", async () => {
		const pre = {
			...assistantEntry(USAGE, { provider: "pOld", model: "mOld", stopReason: "stop" }),
			id: "a0",
		};
		const entries: unknown[] = [pre, { type: "compaction", usage: { ...USAGE } }];
		const h = setup(entries);
		h.setModel({ id: "v", provider: "p", api: "pi-virtual", contextWindow: 0 });
		h.setRegistryModel("pOld", "mOld", { id: "mOld", provider: "pOld", api: "x", contextWindow: 200000 });
		h.setContextUsage({ percent: null, contextWindow: 200000 });
		await h.fire("session_start");
		assert.match(h.renderLine(), /\?\/200k \(auto\)/);
		const snap = { ...h.calls };

		// Nothing was captured (suffix has no assistant), so pOld cannot move the key.
		h.setRegistryModel("pOld", "mOld", { id: "mOld", provider: "pOld", api: "x", contextWindow: 200000 });
		h.setContextUsage({ percent: 88, contextWindow: 200000 });
		assert.match(h.renderLine(), /\?\/200k \(auto\)/);
		assert.equal(counterDelta(snap, h.calls, "getContextUsage"), 0);

		const post = {
			...assistantEntry(USAGE, { provider: "pNew", model: "mNew", stopReason: "stop" }),
			id: "a1",
		};
		h.setRegistryModel("pNew", "mNew", { id: "mNew", provider: "pNew", api: "x", contextWindow: 200000 });
		h.setContextUsage({ percent: 12, contextWindow: 200000 });
		entries.push(post);
		assert.match(h.renderLine(), /12\.0%/);
	});
});
