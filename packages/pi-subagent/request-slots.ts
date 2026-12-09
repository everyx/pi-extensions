/**
 * pi-subagent — request slots: one cap on concurrent model requests per agent dir.
 *
 * Every sub-agent is its own `pi --mode rpc` process, and pi's agent loop is
 * serial: at most one model request is in flight per process. So "at most N
 * requests at once" is "at most N processes each holding a slot", and the
 * natural home for the bookkeeping is one lock file per slot in a directory
 * that every process sharing this agent dir can see.
 *
 * Captured where the request actually leaves: every provider api module in
 * pi-ai `await`s `options.onPayload` — which is this hook — before its HTTP
 * call, so waiting inside it is waiting before the request rather than after
 * the failure, which is the whole point: a queued sub-agent must hold its
 * prompt, not collide with the provider's rate limit and fail. An HTTP retry
 * *inside* one request goes through `retryProviderRequest`, which does not
 * re-run the hook: a child that got a 429 sleeps in there while still holding
 * its slot.
 *
 * Not a scheduler, and deliberately so. What it cannot see (SPEC: 请求并发上限
 * （issue #85 的降级版）): the slot covers one request in flight, so a child
 * running tools between requests holds nothing; the root (interactive) session
 * never participates, so the ceiling is ≈ N + one root per agent dir rather
 * than a machine-wide hard cap; the pool is per `<agentDir>`, not per machine;
 * and a caller that cannot get a slot in time proceeds anyway. Every one of
 * those is a fail-open edge, because a limiter's bug must cost a burst of
 * concurrency, never a sub-agent that can never run.
 */

import {
	closeSync,
	existsSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	statSync,
	unlinkSync,
	writeSync,
} from "node:fs";
import * as path from "node:path";
// pi exports getAgentDir() and reads PI_CODING_AGENT_DIR at CALL time (it is
// set from --agent-dir at startup, so a value cached at import would silently
// keep ~/.pi/agent). The slot directory therefore lands next to web-tools.json.
import { getAgentDir } from "@earendil-works/pi-coding-agent";

/** The knob: a positive integer enables the cap; anything else means "no cap". */
export const MAX_REQUESTS_ENV = "PI_SUBAGENT_MAX_REQUESTS";
/** How long a waiter keeps trying before it gives up and proceeds uncounted. */
export const SLOT_WAIT_ENV = "PI_SUBAGENT_SLOT_WAIT_MS";
/** A slot file older than this is presumed dead (crash without cleanup). */
export const SLOT_LEASE_ENV = "PI_SUBAGENT_SLOT_LEASE_MS";

export const DEFAULT_WAIT_MS = 60_000;
export const DEFAULT_LEASE_MS = 600_000;

/** Floor for `SLOT_WAIT_ENV`: `0` would mean "never wait", i.e. the gate
 *  silently switching itself off. */
export const MIN_WAIT_MS = 100;
/** Floor for `SLOT_LEASE_ENV`: `0` makes any live slot instantly reclaimable,
 *  so the cap stops existing. */
export const MIN_LEASE_MS = 1_000;

/** Poll period: base plus a ±jitter so a crowd of waiters does not scan the
 *  same directory in lockstep. */
const POLL_BASE_MS = 150;
const POLL_JITTER_MS = 50;
/** Each waiter's give-up deadline is stretched by up to this fraction of
 *  `waitMs` — see the deadline in acquireSlot. */
const DEADLINE_SPREAD = 0.5;

/**
 * A non-negative decimal integer from an environment string, or `undefined`
 * for anything else — the shared half of every env reader (`readDepth`,
 * `readMaxRequests`, `readMs`), each of which keeps its own default and floor.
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
 * empty, zero, negative or non-numeric value — fail-open on purpose: this is a
 * throttle, and a typo must not quietly pin every sub-agent on this machine to
 * one request at a time. Unlimited is the behaviour that existed before the
 * knob, and it is the one a human can observe in the widget.
 */
export function readMaxRequests(raw: string | undefined): number | undefined {
	const n = parseDigits(raw);
	return n !== undefined && n >= 1 ? n : undefined;
}

/**
 * Milliseconds from the environment; anything unusable keeps the default, and
 * anything below `min` is raised to it. `0` is not "a very short wait": for
 * the lease it makes every live slot reclaimable (the cap disappears), for the
 * wait it turns queueing into a no-op — so the env path has floors. Values
 * injected directly (tests) are not clamped: a test that says 1 means 1.
 */
export function readMs(raw: string | undefined, fallback: number, min: number): number {
	const n = parseDigits(raw);
	return n === undefined ? fallback : Math.max(min, n);
}

/** `<agentDir>/subagent-slots/` — same machine, any process, one truth. */
export function slotsDir(): string {
	return path.join(getAgentDir(), "subagent-slots");
}

/** `<dir>/slot-<i>.lock` — the i-th slot, atomic-create only (`wx`). */
export function slotPath(dir: string, index: number): string {
	return path.join(dir, `slot-${index}.lock`);
}

/** One held slot. Losing the reference without release() leaks it until the
 *  lease expires, which is why every terminal path calls release(). */
export interface SlotLease {
	readonly index: number;
	/** Idempotent: deletes the file once, swallows a failure (another process
	 *  reclaiming it as stale is not an error). */
	release(): void;
}

export interface AcquireOptions {
	/** Where the slot files live (`slotsDir()` in production). */
	dir: string;
	/** Number of slots the cap allows. */
	max: number;
	/** Give up (and let the caller proceed) after this long. */
	waitMs?: number;
	/** A file older than this is presumed to belong to a dead process. */
	leaseMs?: number;
	/** Aborts the wait immediately — Esc while queued returns null. */
	signal?: AbortSignal;
	/** Called before every poll while no slot is free: the row says who is
	 *  waiting and how crowded it is. */
	onWait?: (held: number, max: number) => void;
	/** Test seams: virtual time and a controllable sleep. */
	now?: () => number;
	sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
	random?: () => number;
	/** Test seam: runs after a slot is judged stale and before the atomic
	 *  rename — the one window where another process's takeover changes the
	 *  outcome, so a test can put one there. */
	beforeReclaim?: (file: string) => void;
}

interface SlotFile {
	pid?: unknown;
	at?: unknown;
}

/**
 * Take one of `max` slots, waiting up to `waitMs`.
 *
 * Returns `null` — never throws — when every slot stays occupied, the signal
 * aborts, or the directory cannot be prepared: all three mean "proceed anyway"
 * to the caller. A limiter that can refuse forever is worse than a limiter
 * that occasionally lets one extra request through.
 */
export async function acquireSlot(options: AcquireOptions): Promise<SlotLease | null> {
	const { dir } = options;
	const max = Math.floor(options.max);
	// No sane cap means nothing to acquire: the caller should have returned
	// before asking, but a null here still means "proceed" (fail-open).
	if (!Number.isFinite(max) || max < 1) return null;

	const waitMs = options.waitMs ?? DEFAULT_WAIT_MS;
	const leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
	const now = options.now ?? Date.now;
	const sleep = options.sleep ?? defaultSleep;
	const random = options.random ?? Math.random;
	// Fail-open deadlines that all land at the same instant re-create the burst
	// the cap exists to prevent — and they land exactly when the provider is
	// busiest, which is the one moment the limiter must not switch itself off.
	// So the give-up time is per waiter, not global: base `waitMs`, up to 50%
	// more.
	const deadline = waitMs * (1 + random() * DEADLINE_SPREAD);

	try {
		mkdirSync(dir, { recursive: true });
	} catch {
		// Unwritable directory (permissions, a file in the way): uncounted is
		// the safe answer, and the request that is about to go out is the reason.
		return null;
	}

	const startedAt = now();
	// Only changes are worth reporting: `onWait` becomes a setStatus over a pipe,
	// and a 60s wait would otherwise ship ~400 identical updates.
	let lastHeld = -1;
	for (;;) {
		// Both exits are checked BEFORE the attempt, so a waiter that is already
		// out of time or cancelled never takes a slot it would not release.
		if (options.signal?.aborted) return null;
		if (now() - startedAt >= deadline) return null;

		const index = tryTake(dir, max, leaseMs, now(), random, options.beforeReclaim);
		if (index !== null) return lease(dir, index);

		const held = countHeld(dir, max, leaseMs, now());
		if (held !== lastHeld) {
			lastHeld = held;
			options.onWait?.(held, max);
		}
		await sleep(POLL_BASE_MS + Math.round((random() * 2 - 1) * POLL_JITTER_MS), options.signal);
	}
}

/**
 * Scan the slots once. The first free (or reclaimable) one is created and
 * returned; `null` means every slot is genuinely held by a live process.
 */
function tryTake(
	dir: string,
	max: number,
	leaseMs: number,
	now: number,
	random: () => number,
	beforeReclaim?: (file: string) => void,
): number | null {
	for (let i = 0; i < max; i++) {
		if (createSlot(dir, i, now)) return i;
		// `wx` failed because the file exists. If its owner is gone, move the
		// corpse out of the way (see reclaim) and take the same cell; if another
		// waiter wins that race, its `wx` fails and this iteration moves on.
		const file = slotPath(dir, i);
		const claimed = readSlotFile(file);
		if (!isStale(file, claimed, leaseMs, now)) continue;
		beforeReclaim?.(file);
		if (!reclaim(file, claimed, leaseMs, now, random)) continue;
		if (createSlot(dir, i, now)) return i;
	}
	return null;
}

/** Atomic create-and-claim; false when the cell is already taken (or is taken
 *  and immediately given back because its claim could not be written). */
function createSlot(dir: string, index: number, now: number): boolean {
	const file = slotPath(dir, index);
	let fd: number;
	try {
		fd = openSync(file, "wx");
	} catch {
		return false;
	}
	try {
		writeSync(fd, JSON.stringify({ pid: process.pid, at: now }));
		return true;
	} catch {
		// The file exists but its claim is unreadable, so nobody can tell whose it
		// is or when it was taken: left alone it occupies the cell until the lease
		// expires (10 minutes, one lost slot per spawn). Nothing was acquired —
		// say so (the caller proceeds uncounted) and remove the corpse.
		try {
			unlinkSync(file);
		} catch {
			/* already gone: the cell is free either way */
		}
		return false;
	} finally {
		try {
			closeSync(fd);
		} catch {
			/* already closed by write failure paths above */
		}
	}
}

/**
 * Reclaim a claim the caller judged stale — atomically.
 *
 * "read → judge → unlink → create" is not one step, and the unlink is the
 * dangerous one: between the judgement and the delete, another process can
 * finish reclaiming the same corpse and create its own live claim in that
 * cell, and the unlink then deletes the newcomer — two processes each believe
 * they hold the only cell while the file is gone, so the cap has just doubled.
 * rename(2) is the closest POSIX offers to "destroy this only if it is still
 * what I judged": exactly one racer moves the inode, and the winner can
 * inspect what it actually got before destroying it.
 *
 * Residual risk: when the renamed claim turns out to be live — we took a
 * legitimate takeover instead of a corpse — we put it back by renaming over
 * the path, which is only safe while the path is still empty. If a third
 * process creates a claim in that gap, our rename overwrites it and its owner's
 * release() then finds a pid that is not its own and becomes a no-op: that
 * request goes out uncounted and the next one re-acquires. Same failure shape
 * as a live claim being reclaimed today — a short burst of extra concurrency,
 * never a request that cannot run, and never a claim deleted for good.
 */
function reclaim(
	file: string,
	claimed: SlotFile | undefined,
	leaseMs: number,
	now: number,
	random: () => number,
): boolean {
	const tmp = `${file}.reclaim-${process.pid}-${Math.floor(random() * 0x1_0000_0000).toString(36)}`;
	try {
		renameSync(file, tmp);
	} catch {
		// Another waiter renamed it first, or the owner released it: the cell is
		// no longer ours to judge, and the next `wx` attempt will say so.
		return false;
	}
	const held = readSlotFile(tmp);
	// Same claim we judged, still stale: a corpse. Only then is deleting safe.
	if (sameClaim(claimed, held) && isStale(tmp, held, leaseMs, now)) {
		try {
			unlinkSync(tmp);
		} catch {
			/* a racer removed it: the corpse is gone either way */
		}
		return true;
	}
	// We renamed a live claim by mistake. Put it back only while the cell is
	// still empty; overwriting a *new* claim is the one thing this exists to
	// prevent (see the residual risk above).
	try {
		if (existsSync(file)) unlinkSync(tmp);
		else renameSync(tmp, file);
	} catch {
		/* best effort: the outcome is a no-op release on the other side */
	}
	return false;
}

/** Whether two readings describe the same claim — the same owner at the same
 *  moment. Enough to tell "the corpse I judged" from "a live claim rebuilt
 *  under me": a rebuild happens at a different instant, and `null`/garbage
 *  files (no claim at all) match each other.
 */
function sameClaim(a: SlotFile | undefined, b: SlotFile | undefined): boolean {
	return a?.pid === b?.pid && a?.at === b?.at;
}

/**
 * Whether a claim belongs to a dead owner. Order matters: the process probe is
 * exact (a pid that no longer exists is gone the moment it exits), and the
 * lease is the fallback for what a probe cannot answer — a file still being
 * written, a hand-made one, or a claim its owner outlived.
 */
function isStale(file: string, entry: SlotFile | undefined, leaseMs: number, now: number): boolean {
	const pid = entry?.pid;
	if (typeof pid === "number" && Number.isInteger(pid) && pid > 0 && !isAlive(pid)) return true;

	// The claim's own clock, or the file's mtime when it has none. mtime is what
	// keeps an empty file (openSync "wx" succeeded, write has not landed yet)
	// from reading as stale: a file younger than the lease is a claim in
	// progress, not a corpse.
	const at = entry?.at;
	const claimedAt = typeof at === "number" && Number.isFinite(at) ? at : mtimeOf(file);
	return !(Number.isFinite(claimedAt) && now - claimedAt <= leaseMs);
}

function mtimeOf(file: string): number {
	try {
		return statSync(file).mtimeMs;
	} catch {
		return Number.NaN; // vanished between the create attempt and the read → stale
	}
}

function readSlotFile(file: string): SlotFile | undefined {
	try {
		const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
		return parsed && typeof parsed === "object" ? (parsed as SlotFile) : undefined;
	} catch {
		return undefined;
	}
}

/** A live process — or one this user may not signal (EPERM). Only ESRCH is
 *  proof of death. */
function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return (err as NodeJS.ErrnoException).code !== "ESRCH";
	}
}

/** How many slots are held right now — the numerator of the widget's `(2/3)`. */
function countHeld(dir: string, max: number, leaseMs: number, now: number): number {
	let held = 0;
	for (let i = 0; i < max; i++) {
		const file = slotPath(dir, i);
		if (!isStale(file, readSlotFile(file), leaseMs, now)) held++;
	}
	return held;
}

/**
 * The lease object. Release deletes the file only when it is still OURS: a
 * request-phase slot held longer than the lease can be reclaimed by another
 * process, and blindly unlinking that path would delete the new owner's claim.
 */
function lease(dir: string, index: number): SlotLease {
	const file = slotPath(dir, index);
	let released = false;
	return {
		index,
		release(): void {
			if (released) return;
			released = true;
			const entry = readSlotFile(file);
			// Gone, unreadable, or already reclaimed: nothing of ours to remove.
			if (!entry || entry.pid !== process.pid) return;
			try {
				unlinkSync(file);
			} catch {
				/* already gone */
			}
		},
	};
}

/** Sleep that an abort cuts short — the poll loop checks the signal again. */
function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
	if (signal?.aborted) return Promise.resolve();
	return new Promise((resolve) => {
		let timer: NodeJS.Timeout | undefined;
		const done = (): void => {
			if (timer) clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
			resolve();
		};
		const onAbort = (): void => done();
		timer = setTimeout(done, ms);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}
