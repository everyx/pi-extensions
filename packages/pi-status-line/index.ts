/**
 * pi-status-line — Pi-native status line: TPS + TTFT integrated into footer.
 *
 * Uses ctx.ui.setFooter to render TPS/TTFT inline with token stats on the
 * same line (↑↓ right after output), rather than setStatus which always
 * creates a separate third line. Layout mirrors the official footer
 * (pwd + statsLeft + rightSide with padding, dim styling, width truncation) —
a simplified variant without the extension-statuses line or (sub) suffix.
 */

import { isAbsolute, relative, resolve, sep } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { formatTps, formatTtft, TtftAvg, TurnMetrics } from "./tps.js";

/**
 * Marker on the `↑ ↓ R W $` totals when they include spend another session or
 * extension billed into this one (`type:"usage"` rows) — the plain number is
 * this conversation alone. Subscript plus, U+208A.
 *
 * U+208A is East-Asian-Ambiguous width: a CJK font that resolves it wide takes
 * two cells and shifts the right-aligned model name. Changing this constant is
 * the whole fix if that shows up on a real terminal.
 */
const AGG_SUFFIX = "\u208A";

/** A usage record as it appears on an entry — every field optional. */
interface UsageLike {
	input?: number;
	output?: number;
	cacheRead?: number;
	cacheWrite?: number;
	cost?: { total?: number } | null;
}

/**
 * The one loose entry shape both consumers share — usage summing and
 * routed-identity capture — so hosts/fakes only need the fields read here.
 */
interface SessionEntryLike {
	type: string;
	id?: string;
	targetId?: string;
	replacement?: unknown;
	/** `usage` rows carry a source: a subagent's run, pi's own `cache_warm`, … */
	kind?: string;
	message?: {
		role?: string;
		usage?: UsageLike | null;
		provider?: unknown;
		model?: unknown;
		stopReason?: string;
	} | null;
	usage?: UsageLike | null;
}

/** `ctx.getContextUsage()` result, loosely typed for hosts/fakes that omit it. */
interface ContextUsageLike {
	percent: number | null;
	contextWindow: number;
}

/** Provider/model named by the latest successful assistant response (miss-only capture). */
interface RoutedIdentity {
	provider: string;
	modelId: string;
}

/**
 * Unified footer cache key — every field compares by identity (`===`), never
 * stringified, mirroring pi's built-in footer cache (`session`, `sessionId`,
 * `leafId`, `entryCount`, `limitsModel`). `routedRef` is the physical model a
 * virtual model routed to (via `modelRegistry.find` on the captured identity),
 * or `undefined` for physical models.
 */
interface FooterCacheKey {
	sessionManager: unknown;
	sessionId: string;
	leafId: string;
	entryCount: number;
	model: unknown;
	routedRef: unknown;
}

/** What a cache miss computes once and hits reuse; a null payload means "never computed". */
interface CachedFooterData {
	totals: SessionTotals;
	ctxUsage: ContextUsageLike | undefined;
	sessionName: string | null;
}

/**
 * Capture the routed identity for a virtual model, miss-only, mirroring pi's
 * projection semantics: walk backwards to the first successful assistant
 * response (`findLatestResponse`) that the latest `context_edit` for it did
 * not null out (`replacement: null`). Source chain: `buildContextEntries()`
 * (the projection pi routes from) → `getBranch()` (current leaf path) → the
 * fetched log. The full log is last resort only: off-branch and
 * pre-compaction rows can fingerprint a model this branch never routed to.
 * A found message without provider/model yields `undefined` — the same place
 * pi's `getPhysicalModel(undefined, …)` lands.
 */
function captureRouted(fallbackEntries: readonly SessionEntryLike[], manager: unknown): RoutedIdentity | undefined {
	let fetchedEntries: readonly SessionEntryLike[] | undefined;
	try {
		const build = (manager as { buildContextEntries?: unknown }).buildContextEntries;
		if (typeof build === "function") {
			const result = (manager as { buildContextEntries(): unknown }).buildContextEntries();
			if (Array.isArray(result)) fetchedEntries = result as SessionEntryLike[];
		}
	} catch {}
	if (!fetchedEntries) {
		try {
			const branch = (manager as { getBranch?: unknown }).getBranch;
			if (typeof branch === "function") {
				const result = (manager as { getBranch(): unknown }).getBranch();
				if (Array.isArray(result)) fetchedEntries = result as SessionEntryLike[];
			}
		} catch {}
	}
	const contextEntries = fetchedEntries ?? fallbackEntries;
	const latestEdit = new Map<string, SessionEntryLike>();
	for (const e of contextEntries) {
		if (e.type === "context_edit" && e.targetId) latestEdit.set(e.targetId, e);
	}
	for (let i = contextEntries.length - 1; i >= 0; i--) {
		const e = contextEntries[i];
		if (e.type !== "message" || e.message?.role !== "assistant") continue;
		if (e.message.stopReason === "error" || e.message.stopReason === "aborted") continue;
		if ((e.id ? latestEdit.get(e.id) : undefined)?.replacement === null) continue;
		const provider = e.message.provider;
		const modelId = e.message.model;
		return typeof provider === "string" && provider !== "" && typeof modelId === "string" && modelId !== ""
			? { provider, modelId }
			: undefined;
	}
	return undefined;
}

/** The five fields pi's built-in footer sums (`usage-totals.js:createUsageTotals`), plus the two cells it derives. */
interface SessionTotals {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
	/** CH — cache hit rate of the last assistant turn; `undefined` hides the cell. */
	latestCacheHit: number | undefined;
	/** A `type:"usage"` row from somewhere else was folded in → totals carry {@link AGG_SUFFIX}. */
	aggregated: boolean;
}

/**
 * Fold the session log into the footer's five totals + CH. Same four entry
 * classes and the same CH rule as pi's built-in footer, so switching this
 * package on and off does not change what the numbers mean (pi 1.8.0
 * `dist/modes/interactive/components/footer.js:getSessionStats`).
 */
function sumSessionTotals(entries: readonly SessionEntryLike[]): SessionTotals {
	const totals: SessionTotals = {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		cost: 0,
		latestCacheHit: undefined,
		aggregated: false,
	};
	const add = (u: UsageLike | null | undefined): void => {
		if (!u) return;
		totals.input += u.input ?? 0;
		totals.output += u.output ?? 0;
		totals.cacheRead += u.cacheRead ?? 0;
		totals.cacheWrite += u.cacheWrite ?? 0;
		totals.cost += u.cost?.total ?? 0;
	};
	for (const entry of entries) {
		if (entry.type === "usage") {
			// Spend another session billed into this one (pi.appendUsage — a subagent's
			// own run). It is spend on this session, so it joins the totals. It does not
			// join CH: that describes THIS conversation's prompt reuse.
			//
			// The ₊ marker reports "part of this number was not spent here", so it needs
			// both halves: a usage object (or the entry added nothing, and the claim is
			// false) and a kind that is not pi's own cache warming (prompt caching is on
			// by default, and a marker that is always on reports nothing — pi announces
			// cache warming in the transcript for the same reason).
			if (entry.usage && entry.kind !== "cache_warm") totals.aggregated = true;
			add(entry.usage);
		} else if (entry.type === "message" && entry.message?.role === "assistant") {
			add(entry.message.usage);
			// CH tracks the LAST assistant turn, and pt === 0 clears the cell rather
			// than keeping the previous ratio — a prompt with no prompt tokens has no
			// reuse rate. pi does exactly this; keeping the stale value is a lie.
			const u = entry.message.usage;
			const promptTokens = (u?.input ?? 0) + (u?.cacheRead ?? 0) + (u?.cacheWrite ?? 0);
			totals.latestCacheHit = promptTokens > 0 ? ((u?.cacheRead ?? 0) / promptTokens) * 100 : undefined;
		} else if (entry.type === "message" && entry.message?.role === "toolResult" && entry.message.usage) {
			add(entry.message.usage);
		} else if ((entry.type === "branch_summary" || entry.type === "compaction") && entry.usage) {
			add(entry.usage);
		}
	}
	return totals;
}

export default function (pi: ExtensionAPI) {
	const metrics = new TurnMetrics();
	const ttftAvg = new TtftAvg();
	let tuiRef: { requestRender(): void } | null = null;
	let hasEverStarted = false;
	let ttftCountedForTurn = false;
	// Keep last displayed values — only update when new data arrives, no reset on tool gap
	let lastTpsText: string | null = null;
	let lastTtftText: string | null = null;

	pi.on("session_start", async (_event, ctx) => {
		// Resumed sessions show placeholders at once (no flicker); new ones stay clean.
		try {
			const entries =
				(
					ctx.sessionManager as unknown as { getEntries(): Array<{ type: string; message?: { role: string } }> }
				).getEntries?.() ?? [];
			if (entries.some((e) => e.type === "message" && e.message?.role === "assistant")) hasEverStarted = true;
		} catch {}
		ctx.ui.setFooter((tui, theme, footerData) => {
			tuiRef = tui;
			// Unified footer cache (see FooterCacheKey). Identity semantics are pi's:
			// in-place mutation of a model/entry object does not invalidate — exactly
			// as the built-in footer's `limitsModel ===` check behaves.
			let cachedKey: FooterCacheKey | null = null;
			let cachedPayload: CachedFooterData | null = null;
			let cachedCaptured: RoutedIdentity | undefined;
			// A resolved virtual model is not a physical identity — pi's
			// `getPhysicalModel` returns undefined for one, and so does this.
			const lookupPhysicalModel = (provider: string, modelId: string): unknown => {
				try {
					const registry = ctx.modelRegistry as unknown as { find?: (p: string, id: string) => unknown } | undefined;
					if (typeof registry?.find !== "function") return undefined;
					const found = registry.find(provider, modelId);
					return found && typeof found === "object" && (found as { api?: unknown }).api !== "pi-virtual"
						? found
						: undefined;
				} catch {
					return undefined;
				}
			};
			return {
				invalidate() {},
				dispose: footerData.onBranchChange(() => tui.requestRender()),
				render(width: number): string[] {
					// Snapshot the key once per render; thinkingLevel, git branch, cwd and
					// the model/provider display stay live — only totals, ctxUsage and
					// sessionName are cached.
					const manager = ctx.sessionManager;
					const sessionId = (manager as unknown as { getSessionId?(): string }).getSessionId?.() ?? "";
					const leafId = (manager as unknown as { getLeafId?(): string | null }).getLeafId?.() ?? "";
					const model = ctx.model;
					const isVirtual = model?.api === "pi-virtual";
					let fetchedEntries: SessionEntryLike[] | undefined;
					let entryCount: number;
					if (typeof (manager as unknown as { getEntryCount?: unknown }).getEntryCount === "function") {
						// Excluded from ReadonlySessionManager's Pick type but present at
						// runtime (pi 1.8+ SessionManager.getEntryCount).
						entryCount = (manager as unknown as { getEntryCount(): number }).getEntryCount();
					} else {
						// No O(1) probe: count the fetched array and reuse it for the sum.
						fetchedEntries = (manager as unknown as { getEntries?(): SessionEntryLike[] }).getEntries?.() ?? [];
						entryCount = fetchedEntries.length;
					}
					const hasRegistryFind =
						typeof (ctx.modelRegistry as unknown as { find?: unknown } | undefined)?.find === "function";
					// Why routed is compared apart from the five fields: a registry swap
					// must miss without recapturing — the captured identity is still the
					// latest successful response, only its physical resolution moved.
					// One `find` per render serves both the compare and, on miss, the new key.
					const fiveFieldsMatch =
						cachedKey !== null &&
						cachedPayload !== null &&
						cachedKey.sessionManager === manager &&
						cachedKey.sessionId === sessionId &&
						cachedKey.leafId === leafId &&
						cachedKey.entryCount === entryCount &&
						cachedKey.model === model;
					let routedRef: unknown;
					let ctxUsageUncacheable = false;
					let hit = false;
					if (fiveFieldsMatch && cachedKey && cachedPayload) {
						if (!isVirtual) {
							hit = true;
						} else if (!hasRegistryFind) {
							// No fingerprint can guard ctxUsage, so read it live per render.
							ctxUsageUncacheable = true;
							hit = true;
						} else if (cachedCaptured) {
							routedRef = lookupPhysicalModel(cachedCaptured.provider, cachedCaptured.modelId);
							hit = routedRef === cachedKey.routedRef;
						} else {
							hit = cachedKey.routedRef === undefined;
						}
					}
					let totals: SessionTotals;
					let sessionName: string | null;
					let ctxUsage: ContextUsageLike | undefined;
					if (hit && cachedPayload) {
						totals = cachedPayload.totals;
						sessionName = cachedPayload.sessionName;
						if (ctxUsageUncacheable) {
							ctxUsage = (ctx as unknown as { getContextUsage?(): ContextUsageLike | undefined }).getContextUsage?.();
							// Write the live value back so a later hit (e.g. find restored with
							// no routed fingerprint) serves fresh ctxUsage, not miss-time stale.
							cachedPayload.ctxUsage = ctxUsage;
						} else ctxUsage = cachedPayload.ctxUsage;
					} else {
						const entries =
							fetchedEntries ?? (manager as unknown as { getEntries?(): SessionEntryLike[] }).getEntries?.() ?? [];
						totals = sumSessionTotals(entries);
						sessionName = (manager as unknown as { getSessionName?(): string | null }).getSessionName?.() ?? null;
						ctxUsage = (ctx as unknown as { getContextUsage?(): ContextUsageLike | undefined }).getContextUsage?.();
						let captured: RoutedIdentity | undefined;
						if (!isVirtual) {
							routedRef = undefined;
						} else if (fiveFieldsMatch) {
							// Routed compare missed: captured identity and the `find` result
							// above are reused as-is — recapturing would change nothing.
							captured = cachedCaptured;
						} else {
							// Capture intentionally runs even without find (miss path) so
							// restoration can fingerprint; the uncacheable-hit write-back
							// above keeps the payload fresh meanwhile.
							captured = captureRouted(entries, manager);
							routedRef =
								captured && hasRegistryFind ? lookupPhysicalModel(captured.provider, captured.modelId) : undefined;
						}
						cachedCaptured = captured;
						cachedKey = { sessionManager: manager, sessionId, leafId, entryCount, model, routedRef };
						cachedPayload = { totals, ctxUsage, sessionName };
					}
					const { input, output, cacheRead, cacheWrite, cost, latestCacheHit, aggregated } = totals;

					// --- pwd line (official logic) ---
					let pwd: string = ctx.sessionManager.getCwd();
					// Official footer guards a missing HOME (container/service shells):
					// resolve("") falls back to cwd, which would collapse every path
					// to "~". Skip shortening when there is no home directory.
					const home = process.env.HOME || process.env.USERPROFILE;
					if (home) {
						try {
							const r = resolve(pwd);
							const h = resolve(home);
							const rel = relative(h, r);
							const inside = rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
							if (inside) pwd = rel === "" ? "~" : `~${sep}${rel}`;
						} catch {}
					}
					const branch = footerData.getGitBranch();
					if (branch) pwd = `${pwd} (${branch})`;
					if (sessionName) pwd = `${pwd} • ${sessionName}`;

					// --- statsLeft: token counts + TPS/TTFT + context ---
					const contextWindow = ctxUsage?.contextWindow ?? model?.contextWindow ?? 0;
					const pct = ctxUsage?.percent ?? 0;

					// Mirrors Pi's footer.js:formatTokens — single space join is Pi Native
					const fmt = (n: number): string => {
						if (n < 1000) return String(n);
						if (n < 10000) return `${(n / 1000).toFixed(1)}k`;
						if (n < 1000000) return `${Math.round(n / 1000)}k`;
						if (n < 10000000) return `${(n / 1000000).toFixed(1)}M`;
						return `${Math.round(n / 1000000)}M`;
					};

					// Only the aggregated totals carry the marker. TPS / TTFT / CH never do:
					// they are this conversation's own measurements, not a sum of spend.
					const suffix = aggregated ? AGG_SUFFIX : "";
					const agg = (n: number): string => fmt(n) + suffix;

					const parts: string[] = [];
					if (input) parts.push(`↑${agg(input)}`);
					if (output) parts.push(`↓${agg(output)}`);
					// TTFT (session avg) then TPS (live) right after output — same line, always visible after first turn
					if (hasEverStarted) {
						const avg = ttftAvg.avgMs;
						if (avg !== null) lastTtftText = formatTtft(avg);
						else if (!lastTtftText) lastTtftText = "T--";
						parts.push(lastTtftText);
						// Display only: never recompute with wall-clock now here — every
						// keystroke re-renders the footer, and a growing denominator
						// against frozen tokens would make the number drift while typing.
						if (!lastTpsText) lastTpsText = "0.0T/s";
						parts.push(lastTpsText);
					}
					if (cacheRead) parts.push(`R${agg(cacheRead)}`);
					if (cacheWrite) parts.push(`W${agg(cacheWrite)}`);
					if ((cacheRead > 0 || cacheWrite > 0) && latestCacheHit !== undefined)
						parts.push(`CH${latestCacheHit.toFixed(1)}%`);
					if (cost) parts.push(`$${cost.toFixed(3)}${suffix}`);
					const auto = " (auto)";
					const ctxStr =
						ctxUsage?.percent !== null && ctxUsage?.percent !== undefined
							? `${pct.toFixed(1)}%/${fmt(contextWindow)}${auto}`
							: `?/${fmt(contextWindow)}${auto}`;
					let ctxDisplay = ctxStr;
					if (pct > 90) ctxDisplay = (theme as unknown as { fg(c: string, s: string): string }).fg("error", ctxStr);
					else if (pct > 70)
						ctxDisplay = (theme as unknown as { fg(c: string, s: string): string }).fg("warning", ctxStr);
					parts.push(ctxDisplay);

					let statsLeft = parts.join(" "); // Pi Native: single space, same as official statsParts.join(" ")

					if (visibleWidth(statsLeft) > width) {
						statsLeft = truncateToWidth(statsLeft, width, "...");
					}
					const statsLeftW = visibleWidth(statsLeft);
					const modelId = (ctx as unknown as { model?: { id: string } }).model?.id ?? "no-model";
					// Real session thinking level — pi exposes it on ExtensionContext;
					// the official footer shows `thinkingLevel || "off"`. Fabricating
					// "high" from model.reasoning would misreport low/medium sessions.
					const thinkingLevel = ctx.thinkingLevel ?? "off";
					let rightSide = thinkingLevel === "off" ? modelId : `${modelId} • ${thinkingLevel}`;
					const provider = (ctx as unknown as { model?: { provider: string } }).model?.provider;
					if (provider && footerData.getAvailableProviderCount() > 1) {
						const withProv = `(${provider}) ${rightSide}`;
						if (statsLeftW + 2 + visibleWidth(withProv) <= width) rightSide = withProv;
					}
					const rightW = visibleWidth(rightSide);
					let statsLine: string;
					const need = statsLeftW + 2 + rightW;
					if (need <= width) {
						const pad = " ".repeat(width - statsLeftW - rightW);
						statsLine = statsLeft + pad + rightSide;
					} else {
						const avail = width - statsLeftW - 2;
						if (avail > 0) {
							const tr = truncateToWidth(rightSide, avail, "");
							const pad = " ".repeat(Math.max(0, width - statsLeftW - visibleWidth(tr)));
							statsLine = statsLeft + pad + tr;
						} else statsLine = statsLeft;
					}
					const dim = (s: string) => (theme as unknown as { fg(c: string, s: string): string }).fg("dim", s);
					const pwdLine = truncateToWidth(dim(pwd), width, dim("..."));
					const leftPart = statsLine.slice(0, statsLeft.length);
					const remainder = statsLine.slice(statsLeft.length);
					const dimLine = dim(leftPart) + dim(remainder);
					return [pwdLine, dimLine];
				},
			};
		});
	});

	function requestRender(): void {
		tuiRef?.requestRender();
	}

	pi.on("turn_start", async () => {
		hasEverStarted = true;
		ttftCountedForTurn = false;
		metrics.startTurn(Date.now());
		requestRender();
	});

	pi.on("message_update", async (event) => {
		const delta = extractDelta(event);
		if (!delta) return;
		const now = Date.now();
		metrics.addDelta(delta, now);
		// TTFT avg: count once per turn on first token
		if (!ttftCountedForTurn) {
			const ttft = metrics.ttftMs;
			if (ttft !== null) {
				ttftAvg.push(ttft);
				ttftCountedForTurn = true;
			}
		}
		// Freeze the live value now — footer render only displays the cache
		// (debounced → keep the previous text, same as before).
		const tps = metrics.liveTps(now);
		if (tps !== null) lastTpsText = formatTps(tps);
		requestRender();
	});

	pi.on("message_end", async (event) => {
		// Only an assistant message ends a generation. pi also emits message_end
		// for tool results and custom messages — and a tool result arrives *after*
		// the tool ran, so taking the clock here would divide this turn's tokens
		// by the tool's duration and leave that number on screen until the next
		// delta. That is the difference between ~40 T/s and ~0.4 T/s.
		const message = (event as { message?: { role?: string; usage?: { output?: number } } } | null)?.message;
		if (message?.role !== "assistant") return;

		// Exact provider output tokens when the finalized message carries usage;
		// falls back to the chars estimate otherwise (some providers omit usage
		// or exclude reasoning from output — the jump to exact is expected).
		const usage = message.usage;
		const exact = usage && typeof usage.output === "number" ? usage.output : undefined;
		const avg = metrics.averageTps(Date.now(), exact);
		if (avg !== null) lastTpsText = formatTps(avg);
		// The generation is over: nothing after this may recompute against a
		// stale first-token timestamp.
		metrics.clear();
		requestRender();
	});

	pi.on("session_shutdown", async () => {
		metrics.clear();
		ttftAvg.clear();
		hasEverStarted = false;
		ttftCountedForTurn = false;
		lastTpsText = null;
		lastTtftText = null;
	});
}

function extractDelta(event: unknown): string | null {
	if (!event || typeof event !== "object") return null;
	const e = event as Record<string, unknown>;
	const ame = e.assistantMessageEvent as { type?: string; delta?: string } | undefined;
	if (ame && typeof ame.delta === "string" && ame.delta.length > 0) return ame.delta;
	return null;
}
