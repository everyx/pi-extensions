import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	bindSleepGuard,
	formatLockState,
	inMultiplexer,
	type NotifyUI,
	SESSION_HOLD_ENV,
	shouldHoldSession,
} from "../index.js";
import { type HoldReason, WakeLock } from "../wake-lock.js";

describe("inMultiplexer", () => {
	const cases: Array<[string, NodeJS.ProcessEnv, boolean]> = [
		["empty env", {}, false],
		["TMUX marker", { TMUX: "/tmp/tmux-1000/default,42,0" }, true],
		["STY marker", { STY: "1234.pts-0.host" }, true],
		["ZELLIJ_SESSION_NAME marker", { ZELLIJ_SESSION_NAME: "main" }, true],
		["ZELLIJ nonzero", { ZELLIJ: "1" }, true],
		["ZELLIJ=0 inside a session still counts", { ZELLIJ: "0" }, true],
		["padded marker value counts", { STY: "  session  " }, true],
		["blank TMUX", { TMUX: "" }, false],
		["whitespace TMUX", { TMUX: " \t\n" }, false],
		["whitespace ZELLIJ", { ZELLIJ: "   " }, false],
		["blank ZELLIJ_SESSION_NAME", { ZELLIJ_SESSION_NAME: "" }, false],
		["unrelated vars", { TERM: "xterm", SSH_CONNECTION: "1 2 3 4" }, false],
	];
	for (const [name, env, expected] of cases) {
		it(name, () => assert.equal(inMultiplexer(env), expected));
	}
});

describe("shouldHoldSession", () => {
	const cases: Array<[string, NodeJS.ProcessEnv, boolean]> = [
		["unset", {}, false],
		["enabled outside a multiplexer is inert", { [SESSION_HOLD_ENV]: "1" }, false],
		["exact 1 with TMUX", { [SESSION_HOLD_ENV]: "1", TMUX: "/tmp/tmux-1000/default,42,0" }, true],
		["exact 1 with STY", { [SESSION_HOLD_ENV]: "1", STY: "1234.pts-0.host" }, true],
		["exact 1 with ZELLIJ=0", { [SESSION_HOLD_ENV]: "1", ZELLIJ: "0" }, true],
		["exact 1 with ZELLIJ_SESSION_NAME", { [SESSION_HOLD_ENV]: "1", ZELLIJ_SESSION_NAME: "work" }, true],
		["true is not exact 1", { [SESSION_HOLD_ENV]: "true", TMUX: "1" }, false],
		["0 is not exact 1", { [SESSION_HOLD_ENV]: "0", TMUX: "1" }, false],
		["spaces around 1 are not exact 1", { [SESSION_HOLD_ENV]: " 1 ", TMUX: "1" }, false],
		["empty value with marker", { [SESSION_HOLD_ENV]: "", TMUX: "1" }, false],
		["blank marker with exact 1", { [SESSION_HOLD_ENV]: "1", TMUX: "  " }, false],
	];
	for (const [name, env, expected] of cases) {
		it(name, () => assert.equal(shouldHoldSession(env), expected));
	}
});

describe("bindSleepGuard", () => {
	type Handler = (event: unknown, ctx: unknown) => unknown;

	type Registered = {
		description?: string;
		handler: (args: string, ctx: unknown) => unknown;
	};

	function harness(sessionHold: boolean, opts: { noSetUi?: boolean; blockerActive?: boolean } = {}) {
		const handlers = new Map<string, Handler[]>();
		const commands = new Map<string, Registered>();
		const events: string[] = [];
		const seenUi: unknown[] = [];
		const notifications: Array<{ message: string; type?: string }> = [];
		const held = new Set<HoldReason>();
		const blockerActive = opts.blockerActive ?? true;
		const pi = {
			on(event: string, handler: Handler): void {
				handlers.set(event, [...(handlers.get(event) ?? []), handler]);
			},
			registerCommand(name: string, options: Registered): void {
				commands.set(name, options);
			},
		} as unknown as Pick<ExtensionAPI, "on" | "registerCommand">;
		const lock = {
			acquire(reason: HoldReason = "agent"): void {
				held.add(reason);
				events.push(`acquire:${reason}`);
			},
			release(reason: HoldReason = "agent"): void {
				held.delete(reason);
				events.push(`release:${reason}`);
			},
			get active(): boolean {
				return blockerActive && held.size > 0;
			},
			reasons(): HoldReason[] {
				return [...held];
			},
		};
		const ui: NotifyUI = {
			notify(message: string, type?: "info" | "warning" | "error"): void {
				notifications.push({ message, type });
			},
		};
		bindSleepGuard(pi, lock, {
			sessionHold,
			...(opts.noSetUi
				? {}
				: {
						setUi: (received: NotifyUI): void => {
							seenUi.push(received);
							events.push("setUi");
						},
					}),
		});
		async function fire(event: string, payload: unknown = {}, ctx: unknown = {}): Promise<void> {
			for (const handler of handlers.get(event) ?? []) await handler(payload, ctx);
		}
		async function runCommand(args: string, cmdCtx: unknown): Promise<void> {
			const command = commands.get("sleep-guard");
			assert.ok(command, "/sleep-guard command registered");
			await command.handler(args, cmdCtx);
		}
		return {
			ui,
			events,
			seenUi,
			notifications,
			commands,
			fire,
			runCommand,
			reasons: (): HoldReason[] => [...held],
			clear: (): void => {
				events.length = 0;
				notifications.length = 0;
			},
		};
	}

	const ctx = (ui: unknown, mode = "tui", hasUI = true) => ({ mode, hasUI, ui });

	it("sessionHold false: TUI session_start captures UI but does not acquire session", async () => {
		const h = harness(false);
		await h.fire("session_start", {}, ctx(h.ui));
		assert.deepEqual(h.events, ["setUi"]);
		assert.deepEqual(h.seenUi, [h.ui]);
	});

	it("sessionHold true: rpc/print/json modes never acquire session", async () => {
		for (const mode of ["rpc", "print", "json"]) {
			const hasUI = mode === "rpc";
			const h = harness(true);
			await h.fire("session_start", {}, ctx(h.ui, mode, hasUI));
			assert.ok(!h.events.includes("acquire:session"), mode);
			assert.equal(h.seenUi.length, hasUI ? 1 : 0, `${mode} hasUI guard`);
		}
	});

	it("sessionHold true in a TUI: setUi runs before acquire session", async () => {
		const h = harness(true);
		await h.fire("session_start", {}, ctx(h.ui));
		assert.deepEqual(h.events, ["setUi", "acquire:session"]);
		assert.deepEqual(h.seenUi, [h.ui]);
	});

	it("agent_start captures UI before acquiring agent", async () => {
		const h = harness(false);
		await h.fire("agent_start", {}, ctx(h.ui));
		assert.deepEqual(h.events, ["setUi", "acquire:agent"]);
		assert.deepEqual(h.seenUi, [h.ui]);
	});

	it("ctx.hasUI false skips setUi while session and agent gates still apply", async () => {
		const h = harness(true);
		await h.fire("session_start", {}, ctx(h.ui, "tui", false));
		await h.fire("agent_start", {}, ctx(h.ui, "tui", false));
		assert.deepEqual(h.events, ["acquire:session", "acquire:agent"]);
		assert.equal(h.seenUi.length, 0);
	});

	it("agent_start/agent_settled manage agent only, leaving session held", async () => {
		const h = harness(true);
		await h.fire("session_start", {}, ctx(h.ui));
		await h.fire("agent_start", {}, ctx(h.ui));
		await h.fire("agent_settled", {});
		assert.deepEqual(h.events, ["setUi", "acquire:session", "setUi", "acquire:agent", "release:agent"]);
		assert.ok(!h.events.includes("release:session"));
	});

	it("session_shutdown releases session then agent then manual explicitly", async () => {
		const h = harness(false);
		await h.fire("session_shutdown", {});
		assert.deepEqual(h.events, ["release:session", "release:agent", "release:manual"]);
	});

	it("reload/new/resume sequence reacquires session on a fresh session_start", async () => {
		const h = harness(true);
		await h.fire("session_start", {}, ctx(h.ui));
		await h.fire("agent_start", {}, ctx(h.ui));
		await h.fire("agent_settled", {});
		await h.fire("session_shutdown", {});
		await h.fire("session_start", {}, ctx(h.ui));
		assert.deepEqual(h.events, [
			"setUi",
			"acquire:session",
			"setUi",
			"acquire:agent",
			"release:agent",
			"release:session",
			"release:agent",
			"release:manual",
			"setUi",
			"acquire:session",
		]);
	});

	it("agent-only lifecycle works when sessionHold is false", async () => {
		const h = harness(false);
		await h.fire("session_start", {}, ctx(h.ui));
		await h.fire("agent_start", {}, ctx(h.ui));
		await h.fire("agent_settled", {});
		await h.fire("agent_start", {}, ctx(h.ui));
		await h.fire("agent_settled", {});
		await h.fire("session_shutdown", {});
		assert.deepEqual(h.events, [
			"setUi",
			"setUi",
			"acquire:agent",
			"release:agent",
			"setUi",
			"acquire:agent",
			"release:agent",
			"release:session",
			"release:agent",
			"release:manual",
		]);
		assert.ok(!h.events.includes("acquire:session"));
	});

	it("setUi is optional", async () => {
		const h = harness(true, { noSetUi: true });
		await h.fire("session_start", {}, ctx(h.ui));
		await h.fire("agent_start", {}, ctx(h.ui));
		assert.deepEqual(h.events, ["acquire:session", "acquire:agent"]);
	});

	it("registers the /sleep-guard command with its description", () => {
		const h = harness(false);
		const command = h.commands.get("sleep-guard");
		assert.ok(command);
		assert.equal(command.description, "Manually keep this TUI session awake (on/off/status)");
	});

	it("TUI on: UI captured before acquire, manual acquired then session released, exact notify", async () => {
		const h = harness(false);
		await h.runCommand("on", ctx(h.ui));
		assert.deepEqual(h.events, ["setUi", "acquire:manual", "release:session"]);
		assert.deepEqual(h.reasons(), ["manual"]);
		assert.deepEqual(h.notifications, [
			{ message: "pi-sleep-guard: manual ON — held: manual (blocker active)", type: "info" },
		]);
	});

	it("env session hold active then on: session replaced by manual only, status exact", async () => {
		const h = harness(true);
		await h.fire("session_start", {}, ctx(h.ui));
		assert.deepEqual(h.reasons(), ["session"]);
		h.clear();
		await h.runCommand("on", ctx(h.ui));
		assert.deepEqual(h.events, ["setUi", "acquire:manual", "release:session"]);
		assert.deepEqual(h.reasons(), ["manual"]);
		assert.deepEqual(h.notifications, [
			{ message: "pi-sleep-guard: manual ON — held: manual (blocker active)", type: "info" },
		]);
		h.clear();
		await h.runCommand("status", ctx(h.ui));
		assert.deepEqual(h.notifications, [{ message: "pi-sleep-guard: held: manual (blocker active)", type: "info" }]);
	});

	it("env session hold active then direct off: session also released, idle", async () => {
		const h = harness(true);
		await h.fire("session_start", {}, ctx(h.ui));
		h.clear();
		await h.runCommand("off", ctx(h.ui));
		assert.deepEqual(h.events, ["setUi", "release:manual", "release:session"]);
		assert.deepEqual(h.reasons(), []);
		assert.deepEqual(h.notifications, [{ message: "pi-sleep-guard: manual OFF — idle", type: "info" }]);
	});

	it("agent active + off: agent untouched, then agent_settled drops to idle", async () => {
		const h = harness(false);
		await h.fire("agent_start", {}, ctx(h.ui));
		h.clear();
		await h.runCommand("off", ctx(h.ui));
		assert.deepEqual(h.events, ["setUi", "release:manual", "release:session"]);
		assert.deepEqual(h.reasons(), ["agent"]);
		assert.deepEqual(h.notifications, [
			{ message: "pi-sleep-guard: manual OFF — held: agent (blocker active)", type: "info" },
		]);
		await h.fire("agent_settled", {});
		assert.deepEqual(h.reasons(), []);
		h.clear();
		await h.runCommand("status", ctx(h.ui));
		assert.deepEqual(h.notifications, [{ message: "pi-sleep-guard: idle", type: "info" }]);
	});

	it("agent active + on: agent untouched alongside manual", async () => {
		const h = harness(false);
		await h.fire("agent_start", {}, ctx(h.ui));
		h.clear();
		await h.runCommand("on", ctx(h.ui));
		assert.deepEqual(new Set(h.reasons()), new Set<HoldReason>(["agent", "manual"]));
		assert.deepEqual(h.notifications, [
			{ message: "pi-sleep-guard: manual ON — held: manual · agent (blocker active)", type: "info" },
		]);
	});

	it("status and no args report state without mutating the lock", async () => {
		const h = harness(false);
		await h.runCommand("", ctx(h.ui));
		assert.deepEqual(h.notifications, [{ message: "pi-sleep-guard: idle", type: "info" }]);
		await h.runCommand("on", ctx(h.ui));
		h.clear();
		await h.runCommand("status", ctx(h.ui));
		assert.deepEqual(h.events, ["setUi"], "status captures UI only, no lock events");
		assert.deepEqual(h.notifications, [{ message: "pi-sleep-guard: held: manual (blocker active)", type: "info" }]);
		assert.deepEqual(h.reasons(), ["manual"]);
		h.clear();
		await h.runCommand("", ctx(h.ui));
		assert.deepEqual(h.events, ["setUi"]);
		assert.deepEqual(h.notifications, [{ message: "pi-sleep-guard: held: manual (blocker active)", type: "info" }]);
	});

	it("status with reasons retained but blocker inactive says blocker inactive", async () => {
		const h = harness(false, { blockerActive: false });
		await h.runCommand("on", ctx(h.ui));
		assert.deepEqual(h.reasons(), ["manual"]);
		assert.deepEqual(h.notifications, [
			{ message: "pi-sleep-guard: manual requested — held: manual (blocker inactive)", type: "info" },
		]);
		h.clear();
		await h.runCommand("status", ctx(h.ui));
		assert.deepEqual(h.notifications, [{ message: "pi-sleep-guard: held: manual (blocker inactive)", type: "info" }]);
	});

	it("status lists reasons in fixed manual · session · agent order regardless of insertion", async () => {
		const h = harness(true);
		await h.fire("agent_start", {}, ctx(h.ui));
		await h.runCommand("on", ctx(h.ui));
		await h.fire("session_start", {}, ctx(h.ui));
		assert.deepEqual(h.reasons(), ["agent", "manual", "session"], "insertion order differs from display order");
		h.clear();
		await h.runCommand("status", ctx(h.ui));
		assert.deepEqual(h.notifications, [
			{ message: "pi-sleep-guard: held: manual · session · agent (blocker active)", type: "info" },
		]);
	});

	it("usage warning for toggle, unknown, and multi-token args; no lock mutation", async () => {
		for (const args of ["toggle", "bogus", "on off", "status extra", "on please", "manual", "off now"]) {
			const h = harness(false);
			await h.runCommand(args, ctx(h.ui));
			assert.deepEqual(h.events, ["setUi"], args);
			assert.deepEqual(h.reasons(), [], args);
			assert.deepEqual(
				h.notifications,
				[{ message: "pi-sleep-guard: usage: /sleep-guard [on|off|status]", type: "warning" }],
				args,
			);
		}
	});

	it("args are trimmed and case-insensitive; whitespace-only means status", async () => {
		const h = harness(false);
		await h.runCommand("  ON  ", ctx(h.ui));
		assert.deepEqual(h.reasons(), ["manual"]);
		await h.runCommand("STATUS", ctx(h.ui));
		await h.runCommand("   ", ctx(h.ui));
		assert.deepEqual(h.notifications.at(-1), {
			message: "pi-sleep-guard: held: manual (blocker active)",
			type: "info",
		});
		await h.runCommand("\tOff\n", ctx(h.ui));
		assert.deepEqual(h.reasons(), []);
		assert.deepEqual(h.notifications.at(-1), { message: "pi-sleep-guard: manual OFF — idle", type: "info" });
	});

	it("non-TUI gate comes before parsing: rpc + bogus arg yields only the TUI warning, no lock events", async () => {
		const h = harness(true);
		await h.runCommand("bogus", ctx(h.ui, "rpc", true));
		assert.deepEqual(h.events, ["setUi"], "UI captured before the gate, but no lock events");
		assert.deepEqual(h.reasons(), []);
		assert.deepEqual(h.notifications, [
			{
				message: "pi-sleep-guard: /sleep-guard is available in interactive TUI sessions only",
				type: "warning",
			},
		]);
		await h.runCommand("on", ctx(h.ui, "rpc", true));
		assert.deepEqual(h.reasons(), []);
		assert.equal(h.notifications.length, 2);
		assert.ok(h.notifications.every((n) => n.type === "warning" && !n.message.includes("usage")));
	});

	it("non-TUI print mode: notify stub is called and nothing throws or mutates", async () => {
		const h = harness(false);
		await h.runCommand("on", ctx(h.ui, "print", false));
		assert.deepEqual(h.events, [], "no setUi (hasUI false) and no lock events");
		assert.deepEqual(h.reasons(), []);
		assert.deepEqual(h.notifications, [
			{
				message: "pi-sleep-guard: /sleep-guard is available in interactive TUI sessions only",
				type: "warning",
			},
		]);
	});

	it("session_shutdown after manual on releases manual last and clears all reasons", async () => {
		const h = harness(true);
		await h.fire("session_start", {}, ctx(h.ui));
		await h.runCommand("on", ctx(h.ui));
		h.clear();
		await h.fire("session_shutdown", {});
		assert.deepEqual(h.events, ["release:session", "release:agent", "release:manual"]);
		assert.deepEqual(h.reasons(), []);
	});

	it("reload/new/resume: shutdown resets manual; fresh session_start reacquires only the env session", async () => {
		const h = harness(true);
		await h.fire("session_start", {}, ctx(h.ui));
		await h.runCommand("on", ctx(h.ui));
		assert.deepEqual(h.reasons(), ["manual"]);
		await h.fire("session_shutdown", {});
		assert.deepEqual(h.reasons(), [], "manual does not survive shutdown/reload");
		await h.fire("session_start", {}, ctx(h.ui));
		assert.deepEqual(h.reasons(), ["session"], "env baseline reacquired, manual not restored");
		// A genuinely fresh instance (what /reload constructs) likewise starts idle.
		const fresh = harness(true);
		assert.deepEqual(fresh.reasons(), []);
		await fresh.fire("session_start", {}, ctx(fresh.ui));
		assert.deepEqual(fresh.reasons(), ["session"]);
	});

	it("command works when setUi is omitted, and captures UI only when hasUI", async () => {
		const noSetUi = harness(false, { noSetUi: true });
		await noSetUi.runCommand("on", ctx(noSetUi.ui));
		assert.deepEqual(noSetUi.events, ["acquire:manual", "release:session"]);
		assert.deepEqual(noSetUi.reasons(), ["manual"]);
		assert.deepEqual(noSetUi.notifications, [
			{ message: "pi-sleep-guard: manual ON — held: manual (blocker active)", type: "info" },
		]);
		const h = harness(false);
		await h.runCommand("on", ctx(h.ui, "tui", false));
		assert.deepEqual(h.events, ["acquire:manual", "release:session"], "hasUI false skips setUi but still acts");
		assert.equal(h.seenUi.length, 0);
		assert.deepEqual(h.reasons(), ["manual"]);
	});
});

describe("formatLockState", () => {
	it("idle when no reasons", () => {
		assert.equal(formatLockState({ active: false, reasons: () => [] }), "idle");
	});

	it("held reasons in fixed order with blocker state", () => {
		assert.equal(
			formatLockState({ active: true, reasons: () => ["agent", "session", "manual"] }),
			"held: manual · session · agent (blocker active)",
		);
		assert.equal(formatLockState({ active: false, reasons: () => ["manual"] }), "held: manual (blocker inactive)");
	});
});

describe("manual command with a real WakeLock on an unsupported platform", () => {
	it("/sleep-guard on captures UI before acquire: once-only no-backend warning reaches UI, ack is honest, off idles", async () => {
		const notifications: Array<{ message: string; type?: string }> = [];
		const fallbackWarnings: string[] = [];
		const seenUi: NotifyUI[] = [];
		let capturedUi: NotifyUI | null = null;
		let spawnCalls = 0;
		const ui: NotifyUI = {
			notify(message: string, type?: "info" | "warning" | "error"): void {
				notifications.push({ message, type });
			},
		};
		// Real lock, unsupported platform: buildHolder returns null before any
		// spawn, so the throwing spawner proves the test stays hermetic.
		const lock = new WakeLock("freebsd", {
			spawn: () => {
				spawnCalls++;
				throw new Error("must not spawn on an unsupported platform");
			},
			warn: (failure) => {
				const detail =
					failure.reason === "no-backend"
						? `no sleep blocker for ${failure.platform}`
						: `sleep blocker unavailable (${failure.detail})`;
				if (capturedUi) capturedUi.notify(`pi-sleep-guard: ${detail}`, "warning");
				else fallbackWarnings.push(detail);
			},
		});
		const commands = new Map<string, { description?: string; handler: (args: string, ctx: unknown) => unknown }>();
		const pi = {
			on(): void {},
			registerCommand(name: string, options: typeof commands extends Map<string, infer V> ? V : never): void {
				commands.set(name, options);
			},
		} as unknown as Pick<ExtensionAPI, "on" | "registerCommand">;
		bindSleepGuard(pi, lock, {
			sessionHold: false,
			setUi: (next) => {
				seenUi.push(next);
				capturedUi = next;
			},
		});
		const command = commands.get("sleep-guard");
		assert.ok(command);
		const ctx = { mode: "tui", hasUI: true, ui };

		await command.handler("on", ctx);
		assert.deepEqual(seenUi, [ui], "UI captured before acquire, so the first-ever warning reaches the UI");
		assert.deepEqual(fallbackWarnings, [], "no warning fell back off the UI channel");
		assert.equal(spawnCalls, 0);
		assert.equal(lock.active, false);
		assert.ok(lock.reasons().includes("manual"), "manual reason retained despite no backend");
		assert.deepEqual(notifications, [
			{ message: "pi-sleep-guard: no sleep blocker for freebsd", type: "warning" },
			{ message: "pi-sleep-guard: manual requested — held: manual (blocker inactive)", type: "info" },
		]);

		// Once-only: a second on re-acks honestly without repeating the warning.
		await command.handler("on", ctx);
		assert.equal(notifications.filter((n) => n.type === "warning").length, 1);
		assert.deepEqual(notifications.at(-1), {
			message: "pi-sleep-guard: manual requested — held: manual (blocker inactive)",
			type: "info",
		});

		await command.handler("off", ctx);
		assert.deepEqual(notifications.at(-1), { message: "pi-sleep-guard: manual OFF — idle", type: "info" });
		assert.deepEqual(lock.reasons(), []);
		assert.equal(lock.active, false);
	});
});
