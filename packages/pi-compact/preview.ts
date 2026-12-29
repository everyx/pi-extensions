/**
 * Component preview — 1:1 simulation of compact mode in a real pi session.
 *
 * Frames: compact off (completed card visible) → compact on (completed
 * hidden at zero height, running/failed stay, dock above the editor with
 * the overflow line) → dock without overflow. Tool cards render through
 * the real wrapper (`wrapRenderers`) over a fake base, inside pi's
 * self-shell simulation — what you see is what the extension produces.
 *
 *   npm run preview              # 1:1 live preview (TTY)
 *   THEME=ayu-dark npm run preview
 */

import { initTheme } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { setCompactEnabled } from "@everyx/pi-ui/compact.js";
import { createPreviewRuntime } from "@everyx/pi-ui/preview-runtime.js";
import { wrapRenderers } from "./render.js";
import { type DockEntry, renderDockEntries, summarizeTool } from "./summary.js";

const themeName = process.env.THEME || "light";
initTheme(themeName);
const { theme, renderLines } = await createPreviewRuntime();

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ─── Fake base tools (standing in for read / bash / grep) ───────

function fakeBase(kind: "read" | "bash" | "grep") {
	const callText = (args: Record<string, unknown>) =>
		kind === "bash"
			? `$ ${String(args.command ?? "")}`
			: kind === "grep"
				? `grep ${String(args.pattern ?? "")}`
				: `read ${String(args.path ?? "")}`;
	return {
		renderCall: (args: Record<string, unknown>) => new Text(callText(args), 0, 0),
		renderResult: (result: { details?: { text?: string } }, options: { expanded: boolean; isPartial: boolean }) => {
			const body = result.details?.text ?? (options.isPartial ? "running…" : "done");
			const extra = options.expanded ? "\n(full output expanded)" : "";
			return new Text(`${body}${extra}`, 0, 0);
		},
	} as never;
}

interface CardSpec {
	id: string;
	kind: "read" | "bash" | "grep";
	args: Record<string, unknown>;
	resultText: string;
	isPartial: boolean;
	isError: boolean;
	durationMs?: number;
}

const states = new Map<string, Record<string, unknown>>();
function stateFor(id: string): Record<string, unknown> {
	let s = states.get(id);
	if (!s) {
		s = {};
		states.set(id, s);
	}
	return s;
}

function cardLines(card: CardSpec, width: number): string[] {
	const wrapped = wrapRenderers(fakeBase(card.kind));
	const ctx = {
		args: card.args,
		toolCallId: card.id,
		invalidate: () => {},
		lastComponent: undefined,
		state: stateFor(card.id),
		cwd: process.cwd(),
		executionStarted: true,
		argsComplete: true,
		isPartial: card.isPartial,
		expanded: false,
		showImages: true,
		isError: card.isError,
		durationMs: card.isPartial ? undefined : (card.durationMs ?? 1000),
		outputPad: 1,
		keyText: () => "",
		keyHint: () => "",
	} as never;
	const renderCall = wrapped.renderCall;
	const renderResult = wrapped.renderResult;
	if (!renderCall || !renderResult) throw new Error("wrapper must provide both renderers");
	const callC = renderCall(card.args as never, theme, ctx);
	const resultC = renderResult(
		{ content: [], details: { text: card.resultText } } as never,
		{ expanded: false, isPartial: card.isPartial },
		theme,
		ctx,
	);
	// pi self-shell simulation: empty container -> [], else leading blank.
	const lines = [...renderLines(callC, width), ...renderLines(resultC, width)];
	return lines.length === 0 ? [] : ["", ...lines];
}

const readDone: CardSpec = {
	id: "read-1",
	kind: "read",
	args: { path: "packages/pi-compact/summary.ts" },
	resultText: "255 lines",
	isPartial: false,
	isError: false,
	durationMs: 1200,
};
const bashRunning: CardSpec = {
	id: "bash-1",
	kind: "bash",
	args: { command: "pnpm test" },
	resultText: "running tests…",
	isPartial: true,
	isError: false,
};
const grepFailed: CardSpec = {
	id: "grep-1",
	kind: "grep",
	args: { pattern: "Symbol.for" },
	resultText: "no matches in packages/pi-compact/render.ts",
	isPartial: false,
	isError: true,
	durationMs: 300,
};

const dockOverflow: DockEntry[] = [
	summarizeTool("read", { path: "packages/pi-ui/compact.ts" }, {}, 800),
	summarizeTool("bash", { command: "git status --short" }, {}, 400),
	summarizeTool("grep", { pattern: "registerToolRenderer" }, { details: { count: 2 } }, 600),
	summarizeTool(
		"web_search",
		{ query: "pi registerToolRenderer docs" },
		{ details: { data: { channel: "exa", count: 5 } } },
		2100,
	),
	summarizeTool("edit", { path: "packages/pi-compact/index.ts" }, {}, 900),
	summarizeTool("ls", { path: "packages/pi-compact" }, {}, 200),
	summarizeTool("read", { path: "packages/pi-compact/render.ts" }, {}, 1100),
	summarizeTool("bash", { command: "pnpm --filter @everyx/pi-compact test" }, {}, 3400),
];
const dockShort: DockEntry[] = dockOverflow.slice(5);

interface Frame {
	title: string;
	compact: boolean;
	cards: CardSpec[];
	dock: DockEntry[];
}

const frames: Frame[] = [
	{ title: "compact OFF — completed card visible in the transcript", compact: false, cards: [readDone], dock: [] },
	{
		title: "compact ON — completed hidden (zero height), running + failed stay, dock above editor",
		compact: true,
		cards: [readDone, bashRunning, grepFailed],
		dock: dockOverflow,
	},
	{ title: "compact ON — dock fills without overflow", compact: true, cards: [bashRunning, readDone], dock: dockShort },
];

function frameLines(frame: Frame, width: number, height: number): string[] {
	setCompactEnabled(frame.compact);
	const lines: string[] = [];
	// Completed card first in the overflow frame's transcript is hidden:
	// render it anyway so the zero-height claim is visible in the layout.
	for (const card of frame.cards) {
		const cl = cardLines(card, width);
		if (cl.length === 0) continue;
		if (lines.length) lines.push("");
		lines.push(...cl);
	}
	while (lines.length < height - frame.dock.length - 1) lines.push(" ".repeat(width));
	lines.push(...renderDockEntries(frame.dock, theme, width));
	lines.push(theme.fg("muted", `${"─".repeat(Math.min(width, 40))} editor`));
	return lines.slice(0, height);
}

async function runLive(): Promise<void> {
	if (!process.stdout.isTTY) {
		console.error("preview needs a TTY — run it in a terminal (tmux, kitty, …).");
		process.exit(1);
	}
	process.stdout.write("\x1b[2J\x1b[H");
	process.stdout.write("\x1b[?25l");
	const rows = process.stdout.rows ?? 40;
	const width = process.stdout.columns ?? 100;
	const height = rows - 2;
	let page = 0;
	let quit = false;
	if (process.stdin.isTTY) {
		process.stdin.setRawMode(true);
		process.stdin.resume();
		process.stdin.on("data", (chunk: Buffer) => {
			const s = chunk.toString();
			if (s === "\u0003") quit = true;
			else if (s === " " || s === "n" || s === "\r" || s === "\x1b[C") page = (page + 1) % frames.length;
			else if (s === "p" || s === "\x1b[D") page = (page + frames.length - 1) % frames.length;
		});
	}
	try {
		for (;;) {
			if (quit) break;
			const frame = frames[page];
			process.stdout.write(`\x1b[1;1H\x1b[2K\x1b[1m\x1b[4m${frame.title}\x1b[0m`);
			const lines = frameLines(frame, width, height);
			for (let k = 0; k < height; k++) {
				process.stdout.write(`\x1b[${2 + k};1H\x1b[2K${lines[k] ?? " "}`);
			}
			process.stdout.write(
				`\x1b[${rows};1H\x1b[2K\x1b[2m— frame ${page + 1}/${frames.length} (→/space next · ←/p prev · Ctrl+C quit) —\x1b[0m`,
			);
			await sleep(1200);
		}
	} finally {
		setCompactEnabled(false);
		if (process.stdin.isTTY) {
			process.stdin.setRawMode(false);
			process.stdin.pause();
		}
		process.stdout.write("\x1b[?25h\n");
		process.exit(0);
	}
}

await runLive();
