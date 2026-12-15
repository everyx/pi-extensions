import assert from "node:assert/strict";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import extension from "../index.js";

/**
 * Fake footer harness: drives the extension's pi events and reads the exact
 * text the real footer prints, so tests assert on user-visible output.
 * The footer instance is built once (like pi), because rebuilding per render
 * would reset the cache state these tests exist to observe.
 */

export interface FakeTui {
	requestRender(): void;
}
export interface FakeTheme {
	fg(color: string, text: string): string;
}
export interface FakeFooterData {
	onBranchChange(cb: () => void): () => void;
	getGitBranch(): string | null;
	getAvailableProviderCount(): number;
}
export interface FooterInstance {
	render(width: number): string[];
}
export type FooterFactory = (tui: FakeTui, theme: FakeTheme, data: FakeFooterData) => FooterInstance;
export type Handler = (event?: unknown, ctx?: unknown) => Promise<void> | void;

/** Live counters on the expensive per-render calls the footer cache must avoid. */
export interface FooterCalls {
	getEntries: number;
	getContextUsage: number;
	getSessionName: number;
	getEntryCount: number;
	getLeafId: number;
	buildContextEntries: number;
	getBranch: number;
	find: number;
}

export interface ContextUsageValue {
	percent: number | null;
	contextWindow: number;
}

export interface Harness {
	renderLine(): string;
	renderLines(): string[];
	renderTps(): string | undefined;
	fire(event: string, payload?: unknown): Promise<void>;
	instance(): FooterInstance;
	calls: FooterCalls;
	setLeafId(id: string | null): void;
	setSessionName(name: string | null): void;
	/** `undefined` means "return undefined", not "default". */
	setContextUsage(v: ContextUsageValue | undefined): void;
	setModel(obj: unknown): void;
	setEntryCountOverride(n: number | null): void;
	setThinkingLevel(l: string): void;
	setGitBranch(b: string | null): void;
	setOmitEntryCount(b: boolean): void;
	setOmitGetLeafId(b: boolean): void;
	setOmitGetSessionName(b: boolean): void;
	setOmitGetContextUsage(b: boolean): void;
	setOmitRegistryFind(b: boolean): void;
	setOmitBuildContextEntries(b: boolean): void;
	setOmitGetBranch(b: boolean): void;
	setBranchEntries(entries: unknown[] | null): void;
	/** New manager identity over the same state/counters — a fork-shaped swap. */
	swapSessionManager(): void;
	setRegistryModel(provider: string, modelId: string, obj: unknown | null): void;
	setFindFreshEachCall(b: boolean): void;
}

const defaultEntry = { type: "message", message: { role: "assistant", usage: { input: 10, output: 100 } } };

type SessionManagerLike = {
	getEntries(): unknown[];
	getEntryCount?: () => number;
	getCwd(): string;
	getSessionName?: () => string | null;
	getSessionId(): string;
	getLeafId?: () => string | null;
	buildContextEntries?: () => unknown[];
	getBranch?: () => unknown[];
};

/** `entries` is read live on every render — tests may push onto it. */
export function setup(entries?: unknown[], options: { sessionId?: () => string } = {}): Harness {
	const handlers = new Map<string, Handler>();
	let factory: FooterFactory | null = null;
	const pi = {
		on: (event: string, handler: Handler): void => {
			handlers.set(event, handler);
		},
	} as unknown as ExtensionAPI;

	const calls: FooterCalls = {
		getEntries: 0,
		getContextUsage: 0,
		getSessionName: 0,
		getEntryCount: 0,
		getLeafId: 0,
		buildContextEntries: 0,
		getBranch: 0,
		find: 0,
	};
	const state = {
		leafId: "l1" as string | null,
		sessionName: null as string | null,
		hasCtxUsageOverride: false,
		ctxUsageOverride: undefined as ContextUsageValue | undefined,
		entryCountOverride: null as number | null,
		gitBranch: null as string | null,
		registry: new Map<string, unknown>(),
		findFreshEachCall: false,
		omitEntryCount: false,
		omitGetLeafId: false,
		omitGetSessionName: false,
		omitBuildContextEntries: false,
		omitGetBranch: false,
		branchEntries: null as unknown[] | null,
	};
	const liveEntries = (): unknown[] => entries ?? [defaultEntry];

	const getEntryCount = (): number => {
		calls.getEntryCount++;
		return state.entryCountOverride ?? liveEntries().length;
	};
	const getLeafId = (): string | null => {
		calls.getLeafId++;
		return state.leafId;
	};
	const getSessionName = (): string | null => {
		calls.getSessionName++;
		return state.sessionName;
	};
	// Fake has no parent links, so leaf-path fidelity is out of scope;
	// the compaction suffix is the part buildContextEntries capture depends on.
	const buildContextEntries = (): unknown[] => {
		calls.buildContextEntries++;
		const all = liveEntries();
		let start = 0;
		for (let i = all.length - 1; i >= 0; i--) {
			if ((all[i] as { type?: string } | undefined)?.type === "compaction") {
				start = i;
				break;
			}
		}
		return all.slice(start);
	};
	// Fake has no parent links; branchEntries simulates the leaf path.
	const getBranch = (): unknown[] => {
		calls.getBranch++;
		return state.branchEntries ?? liveEntries();
	};
	// Factory so swapSessionManager() yields a new identity over the same
	// state/counters; omission flags are re-applied to each fresh manager.
	const makeSessionManager = (): SessionManagerLike => {
		const manager: SessionManagerLike = {
			getEntries: () => {
				calls.getEntries++;
				return liveEntries();
			},
			getEntryCount,
			getCwd: () => "/tmp",
			getSessionName,
			getSessionId: () => options.sessionId?.() ?? "s1",
			getLeafId,
			buildContextEntries,
			getBranch,
		};
		if (state.omitEntryCount) delete manager.getEntryCount;
		if (state.omitGetLeafId) delete manager.getLeafId;
		if (state.omitGetSessionName) delete manager.getSessionName;
		if (state.omitBuildContextEntries) delete manager.buildContextEntries;
		if (state.omitGetBranch) delete manager.getBranch;
		return manager;
	};

	// The window derives from the live model, so a model swap shows its window
	// on the recompute the swap itself triggers.
	const getContextUsage = (): ContextUsageValue | undefined => {
		calls.getContextUsage++;
		if (state.hasCtxUsageOverride) return state.ctxUsageOverride;
		return {
			percent: 10,
			contextWindow: (ctx.model as { contextWindow?: number } | undefined)?.contextWindow ?? 200000,
		};
	};
	const find = (provider: string, modelId: string): unknown => {
		calls.find++;
		const key = `${provider}/${modelId}`;
		if (state.findFreshEachCall) {
			const stored = state.registry.get(key);
			return stored && typeof stored === "object" ? { ...(stored as object) } : { id: modelId, provider, api: "x" };
		}
		return state.registry.get(key);
	};

	const ctx = {
		sessionManager: makeSessionManager(),
		ui: {
			setFooter: <F>(f: F): void => {
				factory = f as unknown as FooterFactory;
			},
		},
		getContextUsage,
		thinkingLevel: "off" as string,
		model: { id: "m", provider: "p", contextWindow: 200000 } as unknown,
		modelRegistry: { find } as { find?: typeof find },
	};

	extension(pi);
	let instance: FooterInstance | null = null;
	const instanceOf = (): FooterInstance => {
		assert.ok(factory, "setFooter called on session_start");
		instance ??= factory(
			{ requestRender: () => {} },
			{ fg: (_c, s) => s },
			{ onBranchChange: () => () => {}, getGitBranch: () => state.gitBranch, getAvailableProviderCount: () => 1 },
		);
		return instance;
	};
	const renderLines = (): string[] => instanceOf().render(120);
	const renderLine = (): string => renderLines()[1];
	const renderTps = (): string | undefined => renderLine().match(/\d+(?:\.\d+)?T\/s/)?.[0];
	const fire = async (event: string, payload: unknown = {}): Promise<void> => {
		await handlers.get(event)?.(payload, ctx);
	};

	return {
		renderLine,
		renderLines,
		renderTps,
		fire,
		instance: instanceOf,
		calls,
		setLeafId: (id) => {
			state.leafId = id;
		},
		setSessionName: (name) => {
			state.sessionName = name;
		},
		setContextUsage: (v) => {
			state.hasCtxUsageOverride = true;
			state.ctxUsageOverride = v;
		},
		setModel: (obj) => {
			ctx.model = obj;
		},
		setEntryCountOverride: (n) => {
			state.entryCountOverride = n;
		},
		setThinkingLevel: (l) => {
			ctx.thinkingLevel = l;
		},
		setGitBranch: (b) => {
			state.gitBranch = b;
		},
		setOmitEntryCount: (b) => {
			state.omitEntryCount = b;
			if (b) delete ctx.sessionManager.getEntryCount;
			else ctx.sessionManager.getEntryCount = getEntryCount;
		},
		setOmitGetLeafId: (b) => {
			state.omitGetLeafId = b;
			if (b) delete ctx.sessionManager.getLeafId;
			else ctx.sessionManager.getLeafId = getLeafId;
		},
		setOmitGetSessionName: (b) => {
			state.omitGetSessionName = b;
			if (b) delete ctx.sessionManager.getSessionName;
			else ctx.sessionManager.getSessionName = getSessionName;
		},
		setOmitGetContextUsage: (b) => {
			if (b) delete (ctx as { getContextUsage?: unknown }).getContextUsage;
			else ctx.getContextUsage = getContextUsage;
		},
		setOmitRegistryFind: (b) => {
			ctx.modelRegistry = b ? {} : { find };
		},
		setOmitBuildContextEntries: (b) => {
			state.omitBuildContextEntries = b;
			if (b) delete ctx.sessionManager.buildContextEntries;
			else ctx.sessionManager.buildContextEntries = buildContextEntries;
		},
		setOmitGetBranch: (b) => {
			state.omitGetBranch = b;
			if (b) delete ctx.sessionManager.getBranch;
			else ctx.sessionManager.getBranch = getBranch;
		},
		setBranchEntries: (entries) => {
			state.branchEntries = entries;
		},
		swapSessionManager: () => {
			ctx.sessionManager = makeSessionManager();
		},
		setRegistryModel: (provider, modelId, obj) => {
			const key = `${provider}/${modelId}`;
			if (obj === null) state.registry.delete(key);
			else state.registry.set(key, obj);
		},
		setFindFreshEachCall: (b) => {
			state.findFreshEachCall = b;
		},
	};
}

export const delta = (text: string): unknown => ({ assistantMessageEvent: { type: "x", delta: text } });
