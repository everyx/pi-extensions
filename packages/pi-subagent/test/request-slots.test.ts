/**
 * Tests for request slots (request-slots.ts): the shared cap on concurrent
 * model requests, exercised against a real filesystem under /tmp.
 *
 * The point of these is the FAIL-OPEN edges, not the happy path: a limiter
 * that can refuse forever is worse than one that occasionally lets an extra
 * request through, so every way of not getting a slot must return quickly and
 * quietly.
 */

import assert from "node:assert/strict";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
	acquireSlot,
	DEFAULT_LEASE_MS,
	DEFAULT_WAIT_MS,
	MIN_LEASE_MS,
	MIN_WAIT_MS,
	readMaxRequests,
	readMs,
	type SlotLease,
	slotPath,
} from "../request-slots.js";

/** A fresh slot directory per test: in production the pool is shared per agent
 *  dir, which is exactly why each test needs its own. */
const dirs: string[] = [];
function tempDir(): string {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pi-subagent-slots-"));
	dirs.push(dir);
	return dir;
}
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A claim left behind by somebody else, written straight to disk. */
function writeSlot(dir: string, index: number, pid: number, at: number): void {
	mkdirSync(dir, { recursive: true });
	writeFileSync(slotPath(dir, index), JSON.stringify({ pid, at }));
}

function slotExists(dir: string, index: number): boolean {
	return existsSync(slotPath(dir, index));
}

/** Sleep the test decides about: the polling loop parks here, and the test
 *  wakes it after changing the world. Nothing waits on a real timer. */
function controlledSleep(): {
	sleep: () => Promise<void>;
	pending: () => number;
	wake: () => void;
} {
	const waiters: Array<() => void> = [];
	return {
		sleep: () => new Promise<void>((resolve) => waiters.push(resolve)),
		pending: () => waiters.length,
		wake: () => {
			for (const resolve of waiters.splice(0)) resolve();
		},
	};
}

describe("acquireSlot — the cap itself", () => {
	it("hands out exactly `max` slots; the extra caller waits for a release", async () => {
		const dir = tempDir();
		const clock = { t: 1_000 };
		const sleep = controlledSleep();
		const options = {
			dir,
			max: 2,
			waitMs: 60_000,
			now: () => clock.t,
			sleep: sleep.sleep,
			random: () => 0.5,
		};

		const first = await acquireSlot(options);
		const second = await acquireSlot(options);
		assert.equal(first?.index, 0);
		assert.equal(second?.index, 1);
		assert.ok(readFileSync(slotPath(dir, 0), "utf8").includes(`"pid":${process.pid}`));

		// The third finds both cells taken and parks in the poll sleep.
		const third = acquireSlot(options);
		// The first attempt and the first sleep happen before the async function
		// yields, so observing "one sleeper" is deterministic.
		assert.equal(sleep.pending(), 1);

		first?.release();
		sleep.wake();
		const got = await third;
		assert.ok(got, "the released slot is taken on the next poll");
		// It has to be the cell that was released, or the cap would be imaginary.
		assert.equal(got?.index, 0);
		got?.release();
		second?.release();
	});

	it("reclaims a slot whose owner is dead (pid probe first)", async () => {
		const dir = tempDir();
		// 999_999_999 is above the kernel's pid ceiling (pid_max tops out at 4M),
		// so process.kill reports ESRCH — a file its owner can never clean up.
		writeSlot(dir, 0, 999_999_999, Date.now());
		const lease = await acquireSlot({ dir, max: 1 });
		assert.ok(lease, "a dead owner's slot is free");
		assert.equal(lease?.index, 0);
		lease?.release();
	});

	it("never deletes a claim that was rebuilt between the stale read and the reclaim", async () => {
		const dir = tempDir();
		// A corpse we will judge stale...
		writeSlot(dir, 0, 999_999_999, Date.now());
		// ...while another process has already reclaimed that cell and created its
		// own live claim there. That is the window the old read→unlink→create had:
		// the unlink landed on the new claim and both processes believed they held
		// the only cell. The seam fires exactly between our staleness read and the
		// atomic rename.
		const thiefAt = Date.now();
		const thief = { pid: 1, at: thiefAt }; // pid 1 is alive (EPERM counts as alive)
		const lease = await acquireSlot({
			dir,
			max: 1,
			waitMs: 1,
			beforeReclaim: () => {
				writeFileSync(slotPath(dir, 0), JSON.stringify(thief));
			},
		});

		assert.equal(lease, null, "we did not take a cell we did not actually free");
		// The claim we renamed by mistake is put back byte for byte: same owner,
		// same moment — not deleted, and not replaced by ours.
		assert.deepEqual(JSON.parse(readFileSync(slotPath(dir, 0), "utf8")), thief);
		assert.deepEqual(
			readdirSync(dir).filter((name) => name.includes(".reclaim-")),
			[],
			"no renamed corpse left behind either",
		);
	});

	it("reclaims a live owner's slot once the lease has expired", async () => {
		const dir = tempDir();
		// This process is alive, so only the lease can explain the file.
		writeSlot(dir, 0, process.pid, Date.now() - 20 * 60 * 1000);
		const lease = await acquireSlot({ dir, max: 1 });
		assert.ok(lease, "an expired claim is a free slot");
		lease?.release();
	});

	it("treats a file with no readable content as a claim in progress, not a corpse", async () => {
		const dir = tempDir();
		mkdirSync(dir, { recursive: true });
		// Exactly the racing state: `openSync(path, "wx")` succeeded, the write has
		// not landed yet, so another process reads an empty file.
		writeFileSync(slotPath(dir, 0), "");
		const lease = await acquireSlot({ dir, max: 1, waitMs: 1 });
		assert.equal(lease, null, "a fresh empty file is someone mid-claim");
	});

	it("reclaims that same file once its mtime is older than the lease", async () => {
		const dir = tempDir();
		mkdirSync(dir, { recursive: true });
		const file = slotPath(dir, 0);
		writeFileSync(file, "");
		const old = new Date(Date.now() - 20 * 60 * 1000);
		utimesSync(file, old, old);
		const lease = await acquireSlot({ dir, max: 1 });
		assert.ok(lease, "no pid, stale mtime → the lease is the only clock left");
		lease?.release();
	});

	it("keeps a live, fresh claim (the probe is not a brute-force reclaimer)", async () => {
		const dir = tempDir();
		writeSlot(dir, 0, process.pid, Date.now());
		const lease = await acquireSlot({ dir, max: 1, waitMs: 1 });
		assert.equal(lease, null, "the claim stands, so the waiter fails open");
		assert.ok(readFileSync(slotPath(dir, 0), "utf8").includes(`"pid":${process.pid}`), "nobody else's file");
	});

	it("reports each queue depth once, not once per poll", async () => {
		const dir = tempDir();
		const clock = { t: 0 };
		const reported: Array<[number, number]> = [];
		const options = {
			dir,
			max: 2,
			waitMs: 1_000,
			now: () => clock.t,
			sleep: async () => {
				clock.t += 150;
			},
			random: () => 0.5,
			onWait: (held: number, max: number) => reported.push([held, max]),
		};
		const first = (await acquireSlot({ ...options, onWait: undefined })) as SlotLease;
		const second = (await acquireSlot({ ...options, onWait: undefined })) as SlotLease;

		const lease = await acquireSlot(options);
		assert.equal(lease, null);
		// Every poll saw the same crowd; the parent already has that row.
		assert.deepEqual(reported, [[2, 2]]);
		first.release();
		second.release();
	});

	it("returns null instead of waiting forever when waitMs runs out", async () => {
		const dir = tempDir();
		const clock = { t: 0 };
		const options = {
			dir,
			max: 2,
			waitMs: 100,
			now: () => clock.t,
			// Virtual time: one poll costs exactly the 150ms base period.
			sleep: async () => {
				clock.t += 150;
			},
			random: () => 0.5,
		};
		const held: SlotLease[] = [];
		held.push((await acquireSlot(options)) as SlotLease);
		held.push((await acquireSlot(options)) as SlotLease);

		const result = await acquireSlot(options);
		assert.equal(result, null, "fail-open, not an unbounded wait");
		for (const lease of held) lease.release();
	});
});

describe("acquireSlot — cancellation", () => {
	it("returns null immediately when the signal is already aborted", async () => {
		const dir = tempDir();
		const controller = new AbortController();
		controller.abort();
		const lease = await acquireSlot({ dir, max: 1, signal: controller.signal });
		assert.equal(lease, null);
		assert.equal(slotExists(dir, 0), false, "an aborted waiter never takes a slot");
	});

	it("wakes out of the poll sleep as soon as the signal aborts", async () => {
		const dir = tempDir();
		const held = await acquireSlot({ dir, max: 1 });
		assert.ok(held);

		const controller = new AbortController();
		const started = Date.now();
		const waiting = acquireSlot({
			dir,
			max: 1,
			waitMs: 60_000,
			signal: controller.signal,
		});
		setTimeout(() => controller.abort(), 5);
		const lease = await waiting;
		assert.equal(lease, null, "Esc wins over the throttle");
		assert.ok(Date.now() - started < 1_000, "the default sleep is abortable, not a full poll period");
		held.release();
	});
});

describe("release", () => {
	it("deletes its own file and is idempotent", async () => {
		const dir = tempDir();
		const lease = await acquireSlot({ dir, max: 1 });
		assert.ok(lease);
		assert.equal(slotExists(dir, 0), true);

		lease.release();
		assert.equal(slotExists(dir, 0), false);
		// Second call: the file is gone, and that is not an error.
		assert.doesNotThrow(() => lease.release());
	});

	it("leaves a reclaimed cell alone (the file is no longer ours)", async () => {
		const dir = tempDir();
		const lease = await acquireSlot({ dir, max: 1 });
		assert.ok(lease);
		// Simulate another process reclaiming the cell as stale while we were
		// still holding the reference: the pid in the file is now theirs.
		writeSlot(dir, 0, 999_999_999, Date.now());
		lease.release();
		assert.ok(slotExists(dir, 0), "deleting someone else's claim would uncap the machine");
	});
});

describe("environment parsing", () => {
	it("reads a positive integer as the cap", () => {
		assert.equal(readMaxRequests("4"), 4);
		assert.equal(readMaxRequests(" 2 "), 2);
	});

	it("treats unset, empty, zero, negative and garbage as uncapped (fail-open)", () => {
		assert.equal(readMaxRequests(undefined), undefined);
		assert.equal(readMaxRequests(""), undefined);
		assert.equal(readMaxRequests("0"), undefined);
		assert.equal(readMaxRequests("-1"), undefined);
		assert.equal(readMaxRequests("abc"), undefined);
		// Non-decimal forms are rejected rather than reinterpreted: 0x10 is not 16.
		assert.equal(readMaxRequests("0x10"), undefined);
		assert.equal(readMaxRequests("1e2"), undefined);
	});

	it("keeps the default for an unusable millisecond value, and floors `0`", () => {
		assert.equal(readMs("60000", DEFAULT_LEASE_MS, MIN_LEASE_MS), 60_000);
		assert.equal(readMs("", DEFAULT_LEASE_MS, MIN_LEASE_MS), DEFAULT_LEASE_MS);
		assert.equal(readMs("abc", DEFAULT_LEASE_MS, MIN_LEASE_MS), DEFAULT_LEASE_MS);
		assert.equal(readMs("-5", DEFAULT_LEASE_MS, MIN_LEASE_MS), DEFAULT_LEASE_MS);
		// `0` is not "a very short wait" — it is the gate switching itself off:
		// every live slot would be reclaimable, and no waiter would poll twice.
		assert.equal(readMs("0", DEFAULT_LEASE_MS, MIN_LEASE_MS), MIN_LEASE_MS);
		assert.equal(readMs("0", DEFAULT_WAIT_MS, MIN_WAIT_MS), MIN_WAIT_MS);
		assert.equal(readMs("1", DEFAULT_WAIT_MS, MIN_WAIT_MS), MIN_WAIT_MS, "below the floor is raised to it");
	});
});
