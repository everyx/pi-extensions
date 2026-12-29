/**
 * pi-ui — shared compact-mode flag.
 *
 * One process-wide boolean, backed by `globalThis[Symbol.for(...)]` so every
 * copy of pi-ui in the process (a workspace link, an npm-installed copy, a
 * reloaded extension) reads and writes the same flag. pi-compact owns the
 * toggle; pi-subagent (and any other consumer) only reads it. Default off;
 * pi-compact resets it on every `session_start`.
 */

const COMPACT_KEY = Symbol.for("@everyx/pi-ui:compact");

interface CompactHolder {
	enabled: boolean;
}

function holder(): CompactHolder {
	const g = globalThis as unknown as Record<symbol, CompactHolder | undefined>;
	let h = g[COMPACT_KEY];
	if (!h) {
		h = { enabled: false };
		g[COMPACT_KEY] = h;
	}
	return h;
}

/** Whether compact tool output is currently on (shared across packages). */
export function getCompactEnabled(): boolean {
	return holder().enabled;
}

/** Set the shared compact flag. pi-compact is the only writer in production. */
export function setCompactEnabled(enabled: boolean): void {
	holder().enabled = enabled;
}
