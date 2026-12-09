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
import type { PendingReports, Transcript } from "./pending.js";
import type { SpawnQueue } from "./quota.js";
import type { AgentRegistry } from "./registry.js";
import type { TreeTelemetry } from "./tree-display.js";
import { resetUsageSwitch } from "./usage-accounting.js";
import type { AgentWidget } from "./widget.js";

/** The narrow handle tree telemetry and @parent messages go out through. */
export type StatusSink = { setStatus(key: string, text: string | undefined): void };

export interface SubagentState {
	/** Live extension handle. Null between a reload's shutdown and adoption. */
	pi: ExtensionAPI | null;
	/** Running agents and their completion policy. */
	registry: AgentRegistry;
	/** Sub-agents waiting for a quota slot — spawns and pending wakes, one FIFO
	 *  (quota.ts). On the shared state because it must survive `/reload`: no
	 *  child exists behind a queued entry, so there is nothing to detach, and
	 *  the successor pumps it on adoption. A session switch clears it. */
	queue: SpawnQueue;
	/** Who is alive under whom — the drain rule's source of truth. */
	liveTree: LiveTree;
	/** This process's upward telemetry (nested spawns). On the shared state
	 *  because two seams need it: the spawn closure and the registry's status
	 *  callback, which is module-level like widgetSurface. */
	tree: TreeTelemetry;
	/** TUI surfaces, created lazily; they own the rows and survive by rebinding. */
	widget: AgentWidget | null;
	pending: PendingReports | null;
	/** Child→parent status channel, refreshed by every tool execute. */
	ui: StatusSink | undefined;
	/** The parent transcript, read-only. Captured on session_start because it is
	 *  a property of the conversation (like `pi`), and read whenever the retry
	 *  needs the fact instead of a guess: did this report land? */
	transcript?: Transcript;
	/** Work that arrived while no instance owned the state. */
	deferred: Array<() => Promise<void> | void>;
	/** True once a successor has taken over this state. */
	adopted: boolean;
	/** Monotonic count of detaches (one per reload shutdown). The orphan
	 *  fallback captures it so a timer from an earlier reload cannot act on a
	 *  later one's detached window. */
	detachGen: number;
	/** This conversation is over (a session switch, or quit). Reports that
	 *  arrive from here on have no reader — they must be dropped, not queued:
	 *  `deferred` belongs to a reload, whose successor speaks for the SAME
	 *  conversation. Reset when an instance adopts the state. */
	ended: boolean;
	/** How many conversations this process has been through. Monotonic, never
	 *  reset: a callback that captured the value it was born with can tell that
	 *  it now speaks for a conversation that is gone. `ended` cannot do that
	 *  job — a successor resets it, and the old conversation's last bytes can be
	 *  dispatched after the successor has taken over. */
	convGen: number;
	/** The periodic usage sweep (index.ts startUsageScan). Lives on the shared
	 *  state rather than in a module binding for the reload's sake: a successor
	 *  that finds a sweep already armed must not arm a second one, and the
	 *  departing instance clears this handle when the conversation ends. */
	usageScan?: NodeJS.Timeout;
}

/** One process, one key: module identity changes across reloads, this does not. */
const KEY = Symbol.for("@everyx/pi-subagent/state");

export function readState(): SubagentState | null {
	const box = globalThis as unknown as Record<symbol, SubagentState | undefined>;
	return box[KEY] ?? null;
}

/** Forget the parked state — tests start from the same clean process a fresh
 *  pi would see. Nothing in production calls this.
 *
 *  A sweep armed for that state dies with it: the state is the only handle to
 *  the timer, and there is one global slot, so a timer left armed would tick
 *  against whatever state the next test parks. */
export function clearState(): void {
	const box = globalThis as unknown as Record<symbol, SubagentState | undefined>;
	const parked = box[KEY];
	if (parked?.usageScan) clearInterval(parked.usageScan);
	delete box[KEY];
	// A fresh process would also re-read its environment, so the resolved switch
	// goes with the rest. Production never calls this.
	resetUsageSwitch();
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

/**
 * Bind every callback of `handlers` to the conversation it was born in.
 *
 * A spawned agent holds callbacks that run long after spawn returned: a tree
 * event arrives on the child's stdout, a finish chain runs when a held waiter
 * releases. A conversation switch does not wait for the old child's last bytes
 * (shutdown only asks the child to stop; the pipe may still deliver), so those
 * can be dispatched after the next session's instance has adopted the state
 * and reset `ended`. Carrying a generation is what settles it: `convGen` never
 * goes back, so a callback from a dead conversation drops itself.
 *
 * Every function-valued property is wrapped, not a named list — a sixth
 * callback must not be able to forget the rule.
 */
export function ownedByConversation<T extends object>(gen: number, handlers: T): T {
	const guarded: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(handlers)) {
		if (typeof value !== "function") {
			guarded[key] = value;
			continue;
		}
		guarded[key] = function (this: unknown, ...args: unknown[]): unknown {
			if (shared().convGen !== gen) return undefined;
			return (value as (...rest: unknown[]) => unknown).apply(this, args);
		};
	}
	return guarded as T;
}
