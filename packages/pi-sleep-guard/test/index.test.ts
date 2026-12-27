import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { bindSleepGuard, inMultiplexer, type NotifyUI, SESSION_HOLD_ENV, shouldHoldSession } from "../index.js";
import type { HoldReason } from "../wake-lock.js";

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

	function harness(sessionHold: boolean, opts: { noSetUi?: boolean } = {}) {
		const handlers = new Map<string, Handler[]>();
		const events: string[] = [];
		const seenUi: unknown[] = [];
		const pi = {
			on(event: string, handler: Handler): void {
				handlers.set(event, [...(handlers.get(event) ?? []), handler]);
			},
		} as unknown as Pick<ExtensionAPI, "on">;
		const lock = {
			acquire(reason: HoldReason = "agent"): void {
				events.push(`acquire:${reason}`);
			},
			release(reason: HoldReason = "agent"): void {
				events.push(`release:${reason}`);
			},
		};
		const ui: NotifyUI = { notify(): void {} };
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
		return { ui, events, seenUi, fire };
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

	it("session_shutdown releases session then agent explicitly", async () => {
		const h = harness(false);
		await h.fire("session_shutdown", {});
		assert.deepEqual(h.events, ["release:session", "release:agent"]);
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
		]);
		assert.ok(!h.events.includes("acquire:session"));
	});

	it("setUi is optional", async () => {
		const h = harness(true, { noSetUi: true });
		await h.fire("session_start", {}, ctx(h.ui));
		await h.fire("agent_start", {}, ctx(h.ui));
		assert.deepEqual(h.events, ["acquire:session", "acquire:agent"]);
	});
});
