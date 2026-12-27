import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { describe, it } from "node:test";
import { buildHolder, type Spawner, WakeLock } from "../wake-lock.js";

const PID = 4242;

describe("buildHolder", () => {
	it("darwin: caffeinate with idle assertion, waiting on our pid", () => {
		const plan = buildHolder("darwin", { display: false, watcherPid: PID });
		assert.deepEqual(plan, { cmd: "caffeinate", args: ["-i", "-w", String(PID)] });
	});

	it("darwin: display option adds -d", () => {
		const plan = buildHolder("darwin", { display: true, watcherPid: PID });
		assert.deepEqual(plan?.args, ["-i", "-d", "-w", String(PID)]);
	});

	it("linux: systemd-inhibit blocking sleep+idle, shell loop watching our pid", () => {
		const plan = buildHolder("linux", { display: false, watcherPid: PID });
		assert.equal(plan?.cmd, "systemd-inhibit");
		assert.ok(plan?.args.includes("sleep:idle"));
		const sh = plan?.args.at(-1) ?? "";
		assert.match(sh, new RegExp(`kill -0 ${PID}`));
		assert.match(sh, /sleep 5/);
	});

	it("win32: PowerShell EncodedCommand carrying SetThreadExecutionState + pid watch", () => {
		const plan = buildHolder("win32", { display: false, watcherPid: PID });
		assert.equal(plan?.cmd, "powershell");
		const encoded = plan?.args.at(-1) ?? "";
		const script = Buffer.from(encoded, "base64").toString("utf16le");
		assert.match(script, /SetThreadExecutionState\(0x80000001\)/); // ES_CONTINUOUS | SYSTEM_REQUIRED
		assert.match(script, new RegExp(`Get-Process -Id ${PID}`));
	});

	it("win32: display option raises DISPLAY_REQUIRED (0x80000003)", () => {
		const plan = buildHolder("win32", { display: true, watcherPid: PID });
		const script = Buffer.from(plan?.args.at(-1) ?? "", "base64").toString("utf16le");
		assert.match(script, /SetThreadExecutionState\(0x80000003\)/);
	});

	it("unsupported platform: no backend", () => {
		assert.equal(buildHolder("freebsd", { display: false, watcherPid: PID }), null);
	});
});

/** Minimal fake child standing in for the holder process. */
class FakeChild extends EventEmitter {
	killed = false;

	kill(): boolean {
		this.killed = true;
		return true;
	}
}

function fakeChild(): FakeChild {
	return new FakeChild();
}

describe("WakeLock", () => {
	function harness() {
		const children: FakeChild[] = [];
		const warnings: unknown[] = [];
		const spawner: Spawner = () => {
			const c = fakeChild();
			children.push(c);
			return c as never;
		};
		const lock = new WakeLock("linux", { spawn: spawner, warn: (f) => warnings.push(f) });
		return { lock, children, warnings };
	}

	it("acquire spawns one holder; release kills it", () => {
		const { lock, children } = harness();
		lock.acquire();
		assert.equal(children.length, 1);
		assert.equal(lock.active, true);
		lock.release();
		assert.equal(children[0].killed, true);
		assert.equal(lock.active, false);
	});

	it("overlapping acquires collapse — one release drops it (idempotent)", () => {
		const { lock, children } = harness();
		lock.acquire();
		lock.acquire();
		assert.equal(children.length, 1);
		lock.release();
		assert.equal(lock.active, false, "idempotent: one release is enough");
	});

	it("release when idle is a no-op", () => {
		const { lock, children } = harness();
		lock.release();
		assert.equal(children.length, 0);
		lock.acquire();
		lock.release();
		lock.release();
		assert.equal(lock.active, false);
	});

	it("missing backend warns once and stays inactive without spawning", () => {
		const { children, warnings } = harness();
		const bsd = new WakeLock("freebsd", { spawn: (() => fakeChild()) as never, warn: (f) => warnings.push(f) });
		bsd.acquire();
		bsd.acquire();
		assert.equal(children.length, 0);
		assert.deepEqual(warnings, [{ reason: "no-backend", platform: "freebsd" }]);
	});

	it("agent + session overlap shares one holder; releasing agent leaves session holding", () => {
		const { lock, children } = harness();
		lock.acquire("agent");
		lock.acquire("session");
		assert.equal(children.length, 1);
		lock.release("agent");
		assert.equal(lock.active, true);
		assert.equal(children[0].killed, false);
		lock.release("session");
		assert.equal(children[0].killed, true);
		assert.equal(lock.active, false);
	});

	it("reverse order: releasing session leaves agent holding", () => {
		const { lock, children } = harness();
		lock.acquire("session");
		lock.acquire("agent");
		assert.equal(children.length, 1);
		lock.release("session");
		assert.equal(lock.active, true);
		assert.equal(children[0].killed, false);
		lock.release("agent");
		assert.equal(children[0].killed, true);
		assert.equal(lock.active, false);
	});

	it("duplicate acquires for the same reason stay collapsed", () => {
		const { lock, children } = harness();
		lock.acquire("session");
		lock.acquire("session");
		lock.acquire("agent");
		lock.acquire("agent");
		assert.equal(children.length, 1);
		lock.release("session");
		assert.equal(lock.active, true);
		lock.release("session");
		assert.equal(lock.active, true, "duplicate acquire did not add a second session hold");
		lock.release("agent");
		assert.equal(lock.active, false);
		assert.equal(children[0].killed, true);
	});

	it("session_shutdown-style release of both reasons drops the holder", () => {
		const { lock, children } = harness();
		lock.acquire("session");
		lock.acquire("agent");
		lock.release("session");
		assert.equal(lock.active, true);
		lock.release("agent");
		assert.equal(lock.active, false);
		assert.equal(children[0].killed, true);
	});

	it("sync spawn throw leaves no child; later acquire with same reason retries", () => {
		const children: FakeChild[] = [];
		const warnings: unknown[] = [];
		let attempts = 0;
		const lock = new WakeLock("linux", {
			spawn: () => {
				attempts++;
				if (attempts === 1) throw new Error("boom");
				const c = fakeChild();
				children.push(c);
				return c as never;
			},
			warn: (f) => warnings.push(f),
		});
		lock.acquire("agent");
		assert.equal(lock.active, false);
		assert.equal(attempts, 1);
		assert.deepEqual(warnings, [{ reason: "spawn-failed", detail: "boom" }]);
		lock.acquire("agent");
		assert.equal(attempts, 2);
		assert.equal(lock.active, true);
		assert.equal(warnings.length, 1);
	});

	it("sync spawn throw leaves reasons intact; a later other-reason acquire retries", () => {
		const children: FakeChild[] = [];
		const warnings: unknown[] = [];
		let attempts = 0;
		const lock = new WakeLock("linux", {
			spawn: () => {
				attempts++;
				if (attempts === 1) throw new Error("boom");
				const c = fakeChild();
				children.push(c);
				return c as never;
			},
			warn: (f) => warnings.push(f),
		});
		lock.acquire("agent");
		lock.acquire("session");
		assert.equal(attempts, 2);
		assert.equal(lock.active, true);
		assert.equal(warnings.length, 1);
		lock.release("session");
		assert.equal(lock.active, true, "failed agent reason remained recorded");
		lock.release("agent");
		assert.equal(lock.active, false);
		assert.equal(children[0].killed, true);
	});

	it("async child error clears the child; later acquire spawns a replacement", () => {
		const { lock, children, warnings } = harness();
		lock.acquire("agent");
		assert.equal(children.length, 1);
		children[0].emit("error", new Error("ENOENT"));
		assert.equal(lock.active, false);
		assert.equal(warnings.length, 1);
		lock.acquire("agent");
		assert.equal(children.length, 2);
		assert.equal(lock.active, true);
		assert.equal(warnings.length, 1);
	});

	it("late error from an old child does not clear a newer holder", () => {
		const { lock, children, warnings } = harness();
		lock.acquire("agent");
		const old = children[0];
		lock.release("agent");
		assert.equal(old.killed, true);
		lock.acquire("agent");
		assert.equal(children.length, 2);
		old.emit("error", new Error("late"));
		assert.equal(lock.active, true);
		assert.equal(warnings.length, 0);
	});

	it("releasing reasons when there is no child is safe", () => {
		const { lock, children, warnings } = harness();
		lock.release("agent");
		lock.release("session");
		assert.equal(children.length, 0);
		assert.equal(lock.active, false);
		assert.deepEqual(warnings, []);
	});
});
