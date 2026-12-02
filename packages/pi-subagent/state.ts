/**
 * pi-subagent — the state that outlives an extension reload.
 *
 * `/reload` does not restart pi: it emits `session_shutdown` on the running
 * extension, invalidates that runner, re-imports the module with an empty
 * module cache, and starts a second instance in the same process. Every
 * module-level binding dies with the first instance — including the only
 * strong references to the sub-agent child processes. A child whose stdio
 * pipes get dropped exits on its own stdin EOF, which is why a reload used to
 * take every running agent with it.
 *
 * `globalThis` is the one place both instances share, so the owner parks its
 * state here and the successor adopts it (index.ts, on `session_start` with
 * reason "reload"). Two consequences shape the shape below:
 *
 *   - The live `pi` handle lives HERE, not in a module binding: closures that
 *     outlive the instance (a spawned agent's inbound-message callback, a
 *     registry notification) read it at call time. After a reload the old
 *     handle throws "This extension ctx is stale", so it must be swapped
 *     rather than captured.
 *   - Between the old instance detaching and the new one adopting, the state
 *     has no owner. Work that arrives in that window is queued in `deferred`
 *     and replayed on adoption — a child finishing exactly during a reload is
 *     a normal event, not a lost report.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { LiveTree } from "./live-tree.js";
import type { PendingReports } from "./pending.js";
import type { AgentRegistry } from "./registry.js";
import type { AgentWidget } from "./widget.js";

/** The narrow handle tree telemetry and @parent messages go out through. */
export type StatusSink = { setStatus(key: string, text: string | undefined): void };

export interface SubagentState {
	/** Live extension handle. Null between a reload's shutdown and adoption. */
	pi: ExtensionAPI | null;
	/** Running agents and their completion policy. */
	registry: AgentRegistry;
	/** Who is alive under whom — the drain rule's source of truth. */
	liveTree: LiveTree;
	/** TUI surfaces, created lazily; they own the rows and survive by rebinding. */
	widget: AgentWidget | null;
	pending: PendingReports | null;
	/** Child→parent status channel, refreshed by every tool execute. */
	ui: StatusSink | undefined;
	/** Work that arrived while no instance owned the state. */
	deferred: Array<() => Promise<void> | void>;
	/** True once a successor has taken over this state. */
	adopted: boolean;
	/** Monotonic count of detaches (one per reload shutdown). The orphan
	 *  fallback captures it so a timer from an earlier reload cannot act on a
	 *  later one's detached window. */
	detachGen: number;
}

/** One process, one key: module identity changes across reloads, this does not. */
const KEY = Symbol.for("@everyx/pi-subagent/state");

export function readState(): SubagentState | null {
	const box = globalThis as unknown as Record<symbol, SubagentState | undefined>;
	return box[KEY] ?? null;
}

/** Forget the parked state — tests start from the same clean process a fresh
 *  pi would see. Nothing in production calls this. */
export function clearState(): void {
	const box = globalThis as unknown as Record<symbol, SubagentState | undefined>;
	delete box[KEY];
}

export function writeState(state: SubagentState): void {
	const box = globalThis as unknown as Record<symbol, SubagentState | undefined>;
	box[KEY] = state;
}

/**
 * The state every helper reads through. Throws rather than returning null
 * because a missing state means the extension entry never ran — a bug worth
 * seeing, not a condition worth handling at each call site.
 */
export function shared(): SubagentState {
	const current = readState();
	if (!current) throw new Error("pi-subagent: state read before the extension entry created it");
	return current;
}
