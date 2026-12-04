import assert from "node:assert/strict";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import extension from "../index.js";

/**
 * Fake footer harness — drives the extension's pi events and reads the exact
 * `render(width)[1]` string the real footer would print, so tests assert on
 * user-visible text rather than on internals.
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

export interface Harness {
	/** The stats line (row 1), as printed. */
	renderLine(): string;
	/** The TPS cell, if the line carries one. */
	renderTps(): string | undefined;
	/** Fire a pi event at the registered handler. */
	fire(event: string, payload?: unknown): Promise<void>;
	/** The footer instance itself, for tests that need to count renders. */
	instance(): FooterInstance;
}

/** `entries` is read live on every render — tests may push onto it. */
export function setup(entries?: unknown[], options: { sessionId?: () => string } = {}): Harness {
	const handlers = new Map<string, Handler>();
	let factory: FooterFactory | null = null;
	const pi = {
		on: (event: string, handler: Handler): void => {
			handlers.set(event, handler);
		},
	} as unknown as ExtensionAPI;
	const ctx = {
		sessionManager: {
			getEntries: () =>
				entries ?? [{ type: "message", message: { role: "assistant", usage: { input: 10, output: 100 } } }],
			getCwd: () => "/tmp",
			getSessionName: () => null,
			getSessionId: () => (options.sessionId ?? (() => "s1"))(),
		},
		ui: {
			setFooter: <F>(f: F): void => {
				factory = f as unknown as FooterFactory;
			},
		},
		getContextUsage: () => ({ percent: 10, contextWindow: 200000 }),
		thinkingLevel: "off",
		model: { id: "m", provider: "p" },
	};
	extension(pi);
	// One instance per harness, like pi: it builds the footer once and re-renders
	// it. Rebuilding per render would reset the entry-count cache every time,
	// which is exactly the state the cache tests need to keep.
	let instance: FooterInstance | null = null;
	const instanceOf = (): FooterInstance => {
		assert.ok(factory, "setFooter called on session_start");
		instance ??= factory(
			{ requestRender: () => {} },
			{ fg: (_c, s) => s },
			{ onBranchChange: () => () => {}, getGitBranch: () => null, getAvailableProviderCount: () => 1 },
		);
		return instance;
	};
	const renderLine = (): string => instanceOf().render(120)[1];
	const renderTps = (): string | undefined => renderLine().match(/\d+(?:\.\d+)?T\/s/)?.[0];
	const fire = async (event: string, payload: unknown = {}): Promise<void> => {
		await handlers.get(event)?.(payload, ctx);
	};
	return { renderLine, renderTps, fire, instance: instanceOf };
}

export const delta = (text: string): unknown => ({ assistantMessageEvent: { type: "x", delta: text } });
