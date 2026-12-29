/**
 * pi-sleep-guard — block system sleep while this pi process's agent runs.
 *
 * Installed globally, one instance lives in every pi process (the main
 * interactive/RPC/print process and every `pi --mode rpc` sub-agent child).
 * By default, each instance holds its own platform sleep inhibitor while its
 * own agent is running; the OS ORs the holders, so the machine stays awake
 * until every agent — main or sub-agent, foreground or background — has
 * settled. No cross-process contract needed.
 *
 * Semantics:
 *   session_start → (opt-in multiplexer hold) acquire "session" for TUI
 *   agent_start   → capture UI, acquire "agent" (covers tool execution
 *                   between turns too)
 *   agent_settled → release "agent" only (fires only when no
 *                   retry/compaction/queued continuation remains)
 *   session_shutdown → release "session", then "agent", then "manual"
 *                   (explicit belt & suspenders; no releaseAll API)
 *   /sleep-guard on|off|status (TUI only) → manual hold; the command
 *                   takes precedence over the env "session" hold and
 *                   never touches "agent"
 *
 * Honest boundaries (documented in README):
 *   - User-initiated sleep (lid close, power button, sleep menu) overrides
 *     any inhibitor on all three platforms — by OS design.
 *   - Platforms/backends with no inhibitor binary degrade to a one-time
 *     warning + no-op (能力缺失不静默), never blocking the agent itself.
 *   - Opt-in multiplexer session hold keeps the machine awake while a pi
 *     TUI session is idle, even if that session is forgotten. A manual
 *     `/sleep-guard on` does the same for any interactive TUI session,
 *     until `/sleep-guard off`, reload, or exit.
 *
 * Config:
 *   PI_SLEEP_GUARD_DISPLAY=1 additionally blocks display off (default:
 *   system sleep only, screen may blank normally).
 *   PI_SLEEP_GUARD_MUX_HOLD=1 opts an interactive TUI session inside a
 *   recognized multiplexer (TMUX/STY/ZELLIJ_SESSION_NAME/ZELLIJ) into
 *   holding the lock from session_start to session_shutdown.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type HoldReason, WakeLock } from "./wake-lock.js";

/** Exact `"1"` enables multiplexer session hold (same convention as display). */
export const SESSION_HOLD_ENV = "PI_SLEEP_GUARD_MUX_HOLD";

const MULTIPLEXER_ENV_MARKERS = ["TMUX", "STY", "ZELLIJ_SESSION_NAME", "ZELLIJ"] as const;

/** Minimal UI surface the once-only failure warning needs. */
export interface NotifyUI {
	notify(message: string, type?: "info" | "warning" | "error"): void;
}

/** Minimal lock surface the lifecycle binder drives. */
export interface SleepGuardLock {
	acquire(reason?: HoldReason): void;
	release(reason?: HoldReason): void;
	readonly active: boolean;
	reasons(): HoldReason[];
}

const LOCK_STATE_ORDER: HoldReason[] = ["manual", "session", "agent"];

/**
 * Honest one-line lock state: held reasons in fixed manual · session ·
 * agent order plus whether the OS blocker child is actually alive
 * (reasons can be retained after a failed spawn while blocker is not).
 */
export function formatLockState(lock: Pick<SleepGuardLock, "active" | "reasons">): string {
	const reasons = new Set(lock.reasons());
	const held = LOCK_STATE_ORDER.filter((reason) => reasons.has(reason));
	if (held.length === 0) return "idle";
	return `held: ${held.join(" · ")} (blocker ${lock.active ? "active" : "inactive"})`;
}

export interface BindSleepGuardOptions {
	sessionHold: boolean;
	setUi?: (ui: NotifyUI) => void;
}

/** True when any recognized terminal-multiplexer marker has a non-blank value. */
export function inMultiplexer(env: NodeJS.ProcessEnv = process.env): boolean {
	return MULTIPLEXER_ENV_MARKERS.some((name) => (env[name] ?? "").trim().length > 0);
}

/** Opt-in multiplexer session hold: exact `"1"` while inside a multiplexer. */
export function shouldHoldSession(env: NodeJS.ProcessEnv = process.env): boolean {
	return env[SESSION_HOLD_ENV] === "1" && inMultiplexer(env);
}

/** Wire pi lifecycle events and the manual command to the sleep lock. Testable without real UI/spawns. */
export function bindSleepGuard(
	pi: Pick<ExtensionAPI, "on" | "registerCommand">,
	lock: SleepGuardLock,
	{ sessionHold, setUi }: BindSleepGuardOptions,
): void {
	pi.on("session_start", async (_event, ctx) => {
		if (ctx.hasUI) setUi?.(ctx.ui);
		if (sessionHold && ctx.mode === "tui") lock.acquire("session");
	});
	pi.on("agent_start", async (_event, ctx) => {
		if (ctx.hasUI) setUi?.(ctx.ui);
		lock.acquire("agent");
	});
	pi.on("agent_settled", async () => lock.release("agent"));
	pi.on("session_shutdown", async () => {
		lock.release("session");
		lock.release("agent");
		lock.release("manual");
	});
	pi.registerCommand("sleep-guard", {
		description: "Manually keep this TUI session awake (on/off/status)",
		handler: async (args, ctx) => {
			if (ctx.hasUI) setUi?.(ctx.ui);
			if (ctx.mode !== "tui") {
				ctx.ui.notify("pi-sleep-guard: /sleep-guard is available in interactive TUI sessions only", "warning");
				return;
			}
			const tokens = args.trim().toLowerCase().split(/\s+/).filter(Boolean);
			if (tokens.length === 0 || (tokens.length === 1 && tokens[0] === "status")) {
				ctx.ui.notify(`pi-sleep-guard: ${formatLockState(lock)}`, "info");
			} else if (tokens.length === 1 && tokens[0] === "on") {
				lock.acquire("manual");
				lock.release("session");
				const label = lock.active ? "manual ON" : "manual requested";
				ctx.ui.notify(`pi-sleep-guard: ${label} — ${formatLockState(lock)}`, "info");
			} else if (tokens.length === 1 && tokens[0] === "off") {
				lock.release("manual");
				lock.release("session");
				ctx.ui.notify(`pi-sleep-guard: manual OFF — ${formatLockState(lock)}`, "info");
			} else {
				ctx.ui.notify("pi-sleep-guard: usage: /sleep-guard [on|off|status]", "warning");
			}
		},
	});
}

export default function (pi: ExtensionAPI) {
	// Captured from the first event that carries a UI context, so the
	// lock's once-only failure notice reaches the user's channel (TUI/RPC)
	// instead of raw stderr — one channel, one warning, per process.
	let ui: NotifyUI | null = null;
	const lock = new WakeLock(process.platform, {
		display: process.env.PI_SLEEP_GUARD_DISPLAY === "1",
		warn: (failure) => {
			const detail =
				failure.reason === "no-backend"
					? `no sleep blocker for ${failure.platform}`
					: `sleep blocker unavailable (${failure.detail})`;
			if (ui) ui.notify(`pi-sleep-guard: ${detail}`, "warning");
			else console.error(`pi-sleep-guard: ${detail}; continuing without it`);
		},
	});
	// Read once per extension load; `/reload` constructs a fresh instance.
	const sessionHold = shouldHoldSession(process.env);
	bindSleepGuard(pi, lock, {
		sessionHold,
		setUi: (next) => {
			ui = next;
		},
	});
}
