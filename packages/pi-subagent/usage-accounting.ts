/**
 * pi-subagent — billing a child's own session into the parent's totals.
 *
 * A sub-agent runs in its own pi session, so nothing it spends ever shows up in
 * the parent's numbers: the footer cost, `/session`'s per-model breakdown and
 * `get_session_stats` all read the parent's own entries. pi 1.8 added
 * `pi.appendUsage(record)` for exactly this — it appends a `{type:"usage"}`
 * entry to the CURRENT session (id/parentId/timestamp filled in, `usage` and its
 * `cost` stored as given, never recomputed), and every totals reader counts
 * such an entry.
 *
 * Two facts shape the aggregation:
 *
 *   - Assistant messages are not the only source. A child that spawned its own
 *     children carries our own `{type:"usage"}` entries in ITS session, and
 *     those are the only trace of the grandchildren's spend. Skipping them
 *     would drop a whole subtree; counting them cannot double bill, because
 *     every level reports only its DIRECT children upward.
 *   - `get_entries` can answer with a tail (`since: <entry id>`), so the ledger
 *     keeps a cursor: the id of the last entry it has billed. Without it a
 *     persistent agent woken N times bills its history N times; with a count as
 *     the cursor it also cannot ask for a tail at all, and a session too big to
 *     read in one line (measured: 1.17 MB) could never be billed.
 *
 * Only entries that NAME a provider and a model are billed. Compaction and
 * branch-summary usage carries a real price but no model identity, and pi files
 * those under its own "Tools/summaries" line — inventing a provider/model for
 * them would corrupt the per-model breakdown this is meant to feed. They are
 * under-counted on purpose; the number that matters is `cost`, and a wrong
 * attribution is worse than an absent one.
 *
 * Failures are swallowed on purpose. This runs at the end of a turn and inside
 * `stop()`, where a throw would reject `agent_stop` or escape from a floating
 * promise / timer and take the host down. A lost record is the cheaper failure —
 * and once the cursor has moved it stays lost instead of being retried into a
 * double bill. The cursor moves only for entries that were actually read back,
 * so a failed read cannot move it at all: the next read asks from the same id.
 */

import type { Usage } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { shared } from "./state.js";

/** The `kind` every record this extension writes carries (its source, in the
 *  session's own words). */
export const SUBAGENT_USAGE_KIND = "subagent";

/** The switch that turns the whole chain off: `PI_SUBAGENT_USAGE=off`. */
const USAGE_SWITCH_ENV = "PI_SUBAGENT_USAGE";

/**
 * Whether the accounting chain runs at all.
 *
 * `off` — trimmed and case-insensitive, so `OFF` and ` off ` count — is the ONLY
 * value that turns it off. Unset, blank, and every other value leave it on.
 *
 * Read ONCE per process. It is an environment variable: the value a process
 * started with is the value it keeps — no session switch, `/reload`, or agent
 * lifecycle can change it, and nothing in pi offers a runtime toggle. Reading it
 * per call would only pretend otherwise, and a switch that can drift mid-run has
 * no coherent meaning for accounting that is supposed to be monotone.
 *
 * Why an unreadable value means ON: an unrecognized value is not a request to
 * stop writing, it is a typo, and the two readings fail in opposite directions.
 * Read as "on", the typo is visible immediately — children's spend keeps
 * appearing in the footer and in `/session`, which is exactly the evidence the
 * user is looking for. Read as "off", it would silently subtract the whole
 * subtree from the totals with no trace anywhere: an under-reported cost has no
 * error message attached to it. (`PI_READ_DOC_OCR_ENGINE` decides the other way
 * for the same reason that does not apply here — there, guessing wrong means
 * uploading a document.)
 *
 * No `false`/`0`/`no` aliases on purpose: `off` is the one documented spelling,
 * and a second spelling is a second thing for a user to get wrong while looking
 * exactly like the first.
 */
/** The parsed value, resolved on first use: a process's environment does not
 *  change, so this is a constant that happens to be read lazily. */
let switchCache: boolean | null = null;

export function usageEnabled(): boolean {
	switchCache ??= parseUsageSwitch(process.env[USAGE_SWITCH_ENV]);
	return switchCache;
}

/** The one place the spelling is decided (exported for tests). */
export function parseUsageSwitch(raw: string | undefined): boolean {
	return (raw ?? "").trim().toLowerCase() !== "off";
}

/** Forget the resolved value so the next call re-reads the environment. Only a
 *  test needs this: production never re-reads, because the value cannot change. */
export function resetUsageSwitch(): void {
	switchCache = null;
}

/** One model's total for this child. */
export interface UsageBucket {
	provider: string;
	model: string;
	usage: Usage;
}

/**
 * Field-wise sum, in place. The optional splits (`reasoning`, `cacheWrite1h`,
 * `imageOutput`) are subsets of a field already added, and `totalFromProvider`
 * describes one call's price rather than a sum, so neither is carried over.
 */
function accumulateUsage(into: Usage, from: Usage): void {
	into.input += from.input;
	into.output += from.output;
	into.cacheRead += from.cacheRead;
	into.cacheWrite += from.cacheWrite;
	into.totalTokens += from.totalTokens;
	into.cost.input += from.cost.input;
	into.cost.output += from.cost.output;
	into.cost.cacheRead += from.cost.cacheRead;
	into.cost.cacheWrite += from.cost.cacheWrite;
	into.cost.total += from.cost.total;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function text(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

function count(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/** Read one `Usage` off the wire, field by field: `get_entries` hands us JSON,
 *  not a typed object, and a missing field must cost that field, not the rest. */
function readUsage(raw: unknown): Usage | null {
	if (!isRecord(raw)) return null;
	const cost = isRecord(raw.cost) ? raw.cost : {};
	return {
		input: count(raw.input),
		output: count(raw.output),
		cacheRead: count(raw.cacheRead),
		cacheWrite: count(raw.cacheWrite),
		totalTokens: count(raw.totalTokens),
		cost: {
			input: count(cost.input),
			output: count(cost.output),
			cacheRead: count(cost.cacheRead),
			cacheWrite: count(cost.cacheWrite),
			total: count(cost.total),
		},
	};
}

/** A bucket nobody spent anything in is what an aborted turn looks like. Every
 *  reader filters zero rows out, so writing one would only add a dead entry. */
function isZero(usage: Usage): boolean {
	return usage.totalTokens === 0 && usage.cost.total === 0 && usage.input === 0 && usage.output === 0;
}

/**
 * The model one entry's usage belongs to, or null when the entry carries none.
 *
 * An assistant message is keyed by `responseModel` (the model that actually
 * answered — a router or a failover can differ from the one requested), which is
 * the same key pi's own per-model breakdown uses.
 */
function bucketOf(entry: Record<string, unknown>): UsageBucket | null {
	if (entry.type === "message") {
		const message = entry.message;
		if (!isRecord(message) || message.role !== "assistant") return null;
		const provider = text(message.provider);
		const model = text(message.responseModel) ?? text(message.model);
		const usage = readUsage(message.usage);
		if (!provider || !model || !usage || isZero(usage)) return null;
		return { provider, model, usage };
	}
	if (entry.type === "usage") {
		const provider = text(entry.provider);
		const model = text(entry.model);
		const usage = readUsage(entry.usage);
		if (!provider || !model || !usage || isZero(usage)) return null;
		return { provider, model, usage };
	}
	return null;
}

/** The id of the last entry, or undefined when there is no cursor to place:
 *  an empty read (nothing new) or an entry without an id. pi always writes an
 *  id, so the second case means we cannot say where the next read starts. */
function lastEntryId(entries: readonly unknown[]): string | undefined {
	const last = entries[entries.length - 1];
	return isRecord(last) ? text(last.id) : undefined;
}

/** One bucket per `provider/model`, entries summed into it. */
export function collectUsage(entries: readonly unknown[]): UsageBucket[] {
	const buckets = new Map<string, UsageBucket>();
	for (const entry of entries) {
		if (!isRecord(entry)) continue;
		const bucket = bucketOf(entry);
		if (!bucket) continue;
		const key = `${bucket.provider}/${bucket.model}`;
		const seen = buckets.get(key);
		if (seen) accumulateUsage(seen.usage, bucket.usage);
		else buckets.set(key, bucket);
	}
	return [...buckets.values()];
}

/**
 * Write one record per bucket through `sink`, or — when the caller has none —
 * through the handle that is live RIGHT NOW.
 *
 * A handle captured earlier throws "This extension ctx is stale" after
 * `/reload` instead of no-opping, so the lookup happens per call — the same
 * rule completion.ts follows. While the state has no owner (a reload's shutdown
 * window) the write is parked in `deferred` and replayed on adoption; once the
 * conversation has ended it is dropped, because `deferred` belongs to a reload
 * and replaying it would bill an old conversation's spend to a new one.
 *
 * An explicit `sink` skips both of those questions: it means the caller holds a
 * handle that is valid for THIS session and guarantees it stays valid across
 * the write. `session_shutdown` is that caller — the last moment a still-running
 * child's turn can be billed, and a moment that is already past `ended` being
 * set. `ended` keeps notifications out of a dead conversation; it is not a
 * reason for what that conversation spent to vanish.
 */
function writeBuckets(buckets: readonly UsageBucket[], label: string, sink?: ExtensionAPI): void {
	let pi = sink;
	if (!pi) {
		const s = shared();
		if (s.ended) return;
		if (!s.pi) {
			s.deferred.push(() => writeBuckets(buckets, label));
			return;
		}
		pi = s.pi;
	}
	// A host whose pi predates the API: the record is what gets dropped, not the
	// host. Checked per call for the same reason as the handle.
	if (typeof pi.appendUsage !== "function") return;
	for (const bucket of buckets) {
		try {
			pi.appendUsage({
				kind: SUBAGENT_USAGE_KIND,
				provider: bucket.provider,
				model: bucket.model,
				usage: bucket.usage,
				...(label ? { note: label } : {}),
			});
		} catch {
			// Stale handle, read-only session, full disk — one record lost.
		}
	}
}

/**
 * How much of one child session has already been billed to the parent.
 *
 * One per `AgentProcess`, because the cursor is per child session: the same
 * entries read twice must be billed once (persistent agents are woken over and
 * over), and a grown list must bill only its tail.
 *
 * The cursor is an entry ID, not a count. `get_entries` takes `since: <id>` and
 * answers with the entries AFTER it, so the id is what lets a big session be
 * read incrementally instead of whole. pi sessions are append-only (`getEntries`
 * never drops an entry; `branch()` only moves the leaf), so there is nothing to
 * re-sync: a cursor can only move forward.
 */
export class UsageLedger {
	/** id of the last entry already billed; undefined = nothing billed yet, so
	 *  the next read has to be the whole session. */
	private lastId?: string;
	/** A baseline read failed: this run's spend cannot be told apart from the
	 *  history's, so nothing is billed for this run at all (fail closed). */
	private givenUp = false;
	private readonly label: string;

	constructor(label: string) {
		this.label = label;
	}

	/** Where the next read starts: `since` for `get_entries`, undefined = read
	 *  the whole session (the first, or only, read). */
	get since(): string | undefined {
		return this.lastId;
	}

	/**
	 * Write off an existing history: these entries were billed where they ran (a
	 * resumed session). Moves the cursor without billing anything.
	 *
	 * A read that hands us entries with no id cannot be positioned, so it is
	 * treated as a failed baseline: billing later would count this history again.
	 */
	baseline(entries: readonly unknown[]): void {
		if (this.givenUp || entries.length === 0) return;
		const id = lastEntryId(entries);
		if (id) this.lastId = id;
		else this.disable();
	}

	/** Give up on this run's spend (a baseline read that failed). Permanent for
	 *  the run: without the baseline, any bill could include the history. */
	disable(): void {
		this.givenUp = true;
	}

	/** Read by the caller so a given-up run stops paying for the reads too. */
	get disabled(): boolean {
		return this.givenUp;
	}

	/**
	 * Bill these entries and move the cursor past them. `entries` is whatever the
	 * read returned — the whole session on the first call, the tail after
	 * `since` on every later one. Never throws.
	 *
	 * `sink` is only for a caller whose handle outlives the shared state (session
	 * shutdown); without it the write goes through `shared().pi` as always.
	 */
	account(entries: readonly unknown[], sink?: ExtensionAPI): void {
		if (this.givenUp) return;
		try {
			// A truthy non-array (`{}`) is a shape the RPC never promises; slicing
			// or iterating it would throw out of here into a floating promise.
			if (!Array.isArray(entries)) return;
			const id = lastEntryId(entries);
			// No cursor to place (no id on the last entry): the next read could not
			// start after what we are about to bill, so billing now would bill it
			// again. Bill nothing — the under-count is the direction that stays
			// correct.
			if (!id) return;
			// If the response contains the cursor, the child ignored `since` and
			// answered with the whole session, so only what follows the cursor is
			// new. A real tail never contains it — pi returns `slice(idx + 1)`.
			// Searching is the honest test: "does the list start with it" would miss
			// a full read whose cursor sits anywhere but first, and billing that
			// would bill the whole history again.
			const at = this.lastId === undefined ? -1 : entries.findIndex((e) => isRecord(e) && e.id === this.lastId);
			const fresh = at >= 0 ? entries.slice(at + 1) : entries;
			// The cursor moves BEFORE the write: a write that throws, or that is
			// parked in `deferred`, must never be replayed on top of itself.
			this.lastId = id;
			const buckets = collectUsage(fresh);
			if (buckets.length === 0) return;
			writeBuckets(buckets, this.label, sink);
		} catch {
			// No state at all (an AgentProcess driven outside the extension), a
			// stale handle, a malformed entry — one record lost, nothing escapes.
		}
	}
}
