/**
 * Tests for the quota bookkeeping (quota.ts): the cap, the FIFO, and the
 * reservations that hold a slot between "the count said there is room" and
 * "the agent is registered running".
 *
 * Pure: the queue never starts anything (that is index.ts's pump), so every
 * entry here is a literal stand-in.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MAX_AGENTS_ENV, type QueueEntry, readMaxAgents, SpawnQueue } from "../quota.js";
import type { RegisteredAgent } from "../registry.js";
import type { SpawnOutcome } from "../spawn-session.js";

function agent(agentId: string): RegisteredAgent {
	return { agentId, label: agentId, stoppedByControl: false, stop: async () => {} };
}

const spawnEntry = (agentId: string, launches: string[] = []): QueueEntry => ({
	kind: "spawn",
	agent: agent(agentId),
	launch: async (): Promise<SpawnOutcome> => {
		launches.push(agentId);
		return { kind: "started", agent: agent(agentId) as never, startedAt: 1 };
	},
});

const wakeEntry = (agentId: string): QueueEntry => ({ kind: "wake", agentId, message: "hi" });

describe("readMaxAgents — the knob", () => {
	it("is the documented variable name", () => {
		assert.equal(MAX_AGENTS_ENV, "PI_SUBAGENT_MAX_AGENTS");
	});

	it("a positive integer enables the cap", () => {
		assert.equal(readMaxAgents("1"), 1);
		assert.equal(readMaxAgents(" 12 "), 12);
	});

	it("unset, blank, zero, negative and junk mean no cap", () => {
		// Fail-open on purpose: a typo must not quietly pin every sub-agent of
		// this session to one at a time.
		for (const raw of [undefined, "", "  ", "0", "-1", "1.5", "abc", "0x10", "1e2"]) {
			assert.equal(readMaxAgents(raw), undefined, `${JSON.stringify(raw)} is not a cap`);
		}
	});
});

describe("SpawnQueue — one cap, one FIFO", () => {
	it("no cap means there is always room and nothing is ever queued", () => {
		const q = new SpawnQueue(undefined);
		assert.equal(q.hasRoom(1_000), true);
		const claim = q.claim(1_000);
		assert.ok(claim, "a claim always succeeds without a cap");
		q.settle(claim);
		assert.equal(q.size(), 0);
	});

	it("a claim reserves a slot until it settles", () => {
		const q = new SpawnQueue(1);
		const first = q.claim(0);
		assert.ok(first, "empty pool: the first start fits");
		assert.equal(q.claim(0), undefined, "the reservation counts even before the agent registers");
		q.settle(first);
		assert.ok(q.claim(0), "the reservation ended: the slot is available again");
	});

	it("the count is admitted + in-flight starts against the cap", () => {
		const q = new SpawnQueue(2);
		assert.equal(q.claim(2), undefined, "two running agents fill a cap of two");
		const claim = q.claim(1);
		assert.ok(claim);
		assert.equal(q.claim(1), undefined, "one running + one starting = full");
		q.settle(claim);
		assert.ok(q.claim(1));
	});

	it("a claim from a dropped pool settles nothing (a session switch)", () => {
		// The launch it covers can land after the switch: the next conversation
		// claims its own slot, and the old settle must not hand it a second one.
		const q = new SpawnQueue(1);
		const before = q.claim(0);
		assert.ok(before);
		q.clear();
		const after = q.claim(0);
		assert.ok(after, "the leftover reservation went with the conversation");
		q.settle(before);
		assert.equal(q.claim(0), undefined, "the retired claim did not free the new pool's slot");
		q.settle(after);
		assert.ok(q.claim(0), "the new conversation's own claim still settles normally");
	});

	it("is FIFO and reports how many wait ahead of each entry", () => {
		const q = new SpawnQueue(1);
		assert.equal(q.enqueue(spawnEntry("a")), 0);
		assert.equal(q.enqueue(wakeEntry("b")), 1);
		assert.equal(q.enqueue(spawnEntry("c")), 2);
		assert.equal(q.aheadOf("b"), 1);
		assert.equal(q.aheadOf("c"), 2);
		assert.equal(q.aheadOf("missing"), undefined);
		assert.equal(q.head()?.kind, "spawn");
		const first = q.shift();
		assert.equal(first?.kind, "spawn", "the head leaves first");
		assert.equal(q.head()?.kind, "wake", "one shift moves the whole line");
		assert.equal(q.aheadOf("c"), 1, "positions are the list's, not stored numbers");
	});

	it("removing one entry moves the rest up (agent_stop of a waiting agent)", () => {
		const q = new SpawnQueue(1);
		q.enqueue(spawnEntry("a"));
		q.enqueue(wakeEntry("b"));
		q.enqueue(spawnEntry("c"));
		assert.equal(q.remove("b")?.kind, "wake");
		assert.equal(q.aheadOf("c"), 1, "the cancelled entry no longer counts");
		assert.equal(q.remove("nope"), undefined);
		assert.deepEqual(
			q.entries().map((e) => (e.kind === "spawn" ? e.agent.agentId : e.agentId)),
			["a", "c"],
		);
	});

	it("clear forgets entries and reservations (a session ends)", () => {
		const q = new SpawnQueue(1);
		q.claim(0);
		q.enqueue(spawnEntry("a"));
		q.clear();
		assert.equal(q.size(), 0);
		assert.ok(q.claim(0), "the leftover reservation is gone too");
	});
});

describe("SpawnQueue — an entry lets go exactly once", () => {
	/** A spawn entry plus the count of times its exit hook ran. The real hook is
	 *  an AbortSignal listener: a waiting spawn holds one, and it must not
	 *  outlive the wait (a late Esc would otherwise stop a started agent). */
	function counting(agentId: string): { entry: QueueEntry; left: () => number } {
		let left = 0;
		const entry: QueueEntry = {
			kind: "spawn",
			agent: agent(agentId),
			launch: async (): Promise<SpawnOutcome> => ({ kind: "spawn-failed", error: "unused" }),
			onLeave: () => {
				left++;
			},
		};
		return { entry, left: () => left };
	}

	it("started (shift)", () => {
		const q = new SpawnQueue(1);
		const e = counting("a");
		q.enqueue(e.entry);
		assert.equal(q.shift()?.kind, "spawn");
		assert.equal(e.left(), 1);
	});

	it("cancelled (remove)", () => {
		const q = new SpawnQueue(1);
		const e = counting("a");
		q.enqueue(e.entry);
		assert.equal(q.remove("a")?.kind, "spawn");
		assert.equal(e.left(), 1);
	});

	it("dropped with the pool (clear)", () => {
		const q = new SpawnQueue(1);
		const e = counting("a");
		q.enqueue(e.entry);
		q.clear();
		assert.equal(e.left(), 1);
	});

	it("never twice — a removal followed by a pump fires no second time", () => {
		const q = new SpawnQueue(1);
		const e = counting("a");
		q.enqueue(e.entry);
		q.remove("a");
		assert.equal(q.shift(), undefined);
		assert.equal(e.left(), 1);
	});

	it("a wake entry has no hook and nothing to leak", () => {
		const q = new SpawnQueue(1);
		q.enqueue(wakeEntry("w"));
		assert.equal(q.remove("w")?.kind, "wake");
		assert.equal(q.shift(), undefined);
	});
});
