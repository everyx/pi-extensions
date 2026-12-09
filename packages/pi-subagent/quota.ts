/**
 * pi-subagent — the sub-agent quota: how many of this session's sub-agents may
 * be alive at once, and the FIFO that holds the rest.
 *
 * Counted in this process, because this process is the whole picture: every
 * sub-agent of a session is an AgentProcess in this extension's registry, so
 * "how many are admitted" is a length, not a protocol. No slot files, no pids,
 * no leases, no TOCTOU — the quota is born and dies with the extension instance
 * that enforces it (SPEC: 子代理数量配额).
 *
 * The knob is `PI_SUBAGENT_MAX_AGENTS`; the queue never exists without it
 * (unlimited is the behaviour that predates the knob, and it is the one a
 * human can observe in the widget).
 *
 * Two kinds of waiting share one FIFO and one pool, because both spend the same
 * thing — a running sub-agent:
 *   - spawn: built, not admitted. The AgentProcess exists without a child
 *     process (agent-process.ts defers its client), so nothing runs and no
 *     token is spent.
 *   - wake: an idle persistent agent plus a message it has not received yet.
 *     Delivering that message would run a turn, so it waits like a spawn
 *     (SPEC: 唤醒也要过配额); the agent itself stays idle meanwhile.
 *
 * `starting` is the other half of the count. pi runs the tool calls of one
 * assistant message concurrently, so "the count says there is room" and "the
 * agent is registered running" are two moments apart; a claim covers that gap.
 */

import type { RegisteredAgent } from "./registry.js";
import type { SpawnOutcome } from "./spawn-session.js";

/** The knob: a positive integer enables the quota; anything else means none. */
export const MAX_AGENTS_ENV = "PI_SUBAGENT_MAX_AGENTS";

/**
 * A non-negative decimal integer from an environment string, or `undefined`
 * for anything else — the shared reader behind `readDepth` and
 * `readMaxAgents`, each of which keeps its own default and floor.
 *
 * Digits only: `Number` would read `0x10` as 16 and `1e2` as 100, and a
 * configuration value that means something other than what it looks like is
 * worse than one that is rejected.
 */
export function parseDigits(raw: string | undefined): number | undefined {
	const text = raw?.trim();
	if (!text || !/^\d+$/.test(text)) return undefined;
	const n = Number(text);
	return Number.isSafeInteger(n) ? n : undefined;
}

/**
 * Parse the cap. `undefined` = unlimited, which is also the answer for an
 * empty, zero, negative or non-numeric value — fail-open on purpose: a typo
 * must not quietly pin every sub-agent of this session to one at a time.
 * Unlimited is the behaviour that existed before the knob.
 */
export function readMaxAgents(raw: string | undefined): number | undefined {
	const n = parseDigits(raw);
	return n !== undefined && n >= 1 ? n : undefined;
}

/** A spawn that was built but not admitted yet. */
export interface QueuedSpawn {
	kind: "spawn";
	/** The constructed agent (registered as `queued`, no child behind it). */
	agent: RegisteredAgent;
	/** The one admission wiring the tool call and the queue share. */
	launch(): Promise<SpawnOutcome>;
	/** Called exactly once when this entry leaves the queue — started (`shift`),
	 *  cancelled (`remove`) or dropped with its pool (`clear`). A waiting spawn
	 *  may hold a listener on the tool call's AbortSignal; this is where it lets
	 *  go, so a late cancel cannot reach an agent that already started and the
	 *  listener cannot outlive the wait. */
	onLeave?(): void;
}

/** An idle persistent agent whose message is waiting for a slot. */
export interface QueuedWake {
	kind: "wake";
	agentId: string;
	/** The already-formatted message text (from-prefix included). */
	message: string;
}

export type QueueEntry = QueuedSpawn | QueuedWake;

/**
 * One start's reserved slot, stamped with the pool it was taken from.
 *
 * A session switch drops the pool (`clear()`) while a launch it covers may still
 * be in flight; without the stamp that late launch's settle would come out of
 * the NEXT conversation's reservations and let it start one agent too many.
 * The token is the only thing that can tell the two pools apart.
 */
export interface QueueClaim {
	readonly epoch: number;
}

function entryId(entry: QueueEntry): string {
	return entry.kind === "spawn" ? entry.agent.agentId : entry.agentId;
}

/**
 * FIFO of waiting entries + the reservations of starts already in flight.
 *
 * Pure bookkeeping: admitting an entry (launching its closure, delivering its
 * message, reporting it upward) belongs to index.ts, the only side that knows
 * the wiring.
 */
export class SpawnQueue {
	/** `undefined` = no cap: `hasRoom` is always true, so nothing is ever
	 *  enqueued and the queue stays empty. */
	readonly max: number | undefined;
	private items: QueueEntry[] = [];
	private starting = 0;
	/** Which conversation's pool this is. `clear()` bumps it (see QueueClaim). */
	private epoch = 0;

	constructor(max: number | undefined) {
		this.max = max;
	}

	/** Whether one more start fits: admitted + already-starting < cap. */
	hasRoom(admitted: number): boolean {
		return this.max === undefined || admitted + this.starting < this.max;
	}

	/** Reserve the slot a start is about to take; undefined = the caller waits.
	 *  Every claim is paired with exactly one settle(claim). */
	claim(admitted: number): QueueClaim | undefined {
		if (!this.hasRoom(admitted)) return undefined;
		this.starting++;
		return { epoch: this.epoch };
	}

	/** A claimed start is over: either the agent registered (the running count
	 *  now includes it) or it failed (the slot was never taken). A claim from a
	 *  retired epoch settles nothing — that pool went with the conversation. */
	settle(claim: QueueClaim): void {
		if (claim.epoch !== this.epoch) return;
		if (this.starting > 0) this.starting--;
	}

	/** Returns the entry's `(N ahead)`. */
	enqueue(entry: QueueEntry): number {
		this.items.push(entry);
		return this.items.length - 1;
	}

	head(): QueueEntry | undefined {
		return this.items[0];
	}

	shift(): QueueEntry | undefined {
		const entry = this.items.shift();
		// Started: whatever waited with it (an abort listener) ends here, before
		// the launch runs — past this point the agent owns the cancel.
		if (entry?.kind === "spawn") entry.onLeave?.();
		return entry;
	}

	find(agentId: string): QueueEntry | undefined {
		return this.items.find((entry) => entryId(entry) === agentId);
	}

	/** How many entries wait ahead of `agentId` (undefined = not queued). */
	aheadOf(agentId: string): number | undefined {
		const at = this.items.findIndex((entry) => entryId(entry) === agentId);
		return at === -1 ? undefined : at;
	}

	/** Drop one waiting entry (agent_stop). Every entry after it moves up —
	 *  the caller re-reads their positions rather than patching them. */
	remove(agentId: string): QueueEntry | undefined {
		const at = this.items.findIndex((entry) => entryId(entry) === agentId);
		if (at === -1) return undefined;
		const [entry] = this.items.splice(at, 1);
		if (entry?.kind === "spawn") entry.onLeave?.();
		return entry;
	}

	entries(): readonly QueueEntry[] {
		return this.items;
	}

	size(): number {
		return this.items.length;
	}

	/** Forget everything (a session ends: these agents end with it). Outstanding
	 *  claims are voided by the epoch bump rather than settled — the launches
	 *  they cover may still land, but not into the pool this conversation owned. */
	clear(): void {
		for (const entry of this.items) if (entry.kind === "spawn") entry.onLeave?.();
		this.items = [];
		this.starting = 0;
		this.epoch++;
	}
}
