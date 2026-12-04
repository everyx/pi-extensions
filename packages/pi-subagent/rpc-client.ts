/**
 * pi-subagent — thin stateful RPC client.
 *
 * Spawns a `pi --mode rpc` child and speaks the JSONL protocol over
 * stdin/stdout. This class owns only transport concerns:
 *   - spawn + argv wiring
 *   - stdin writer (commands) / stdout reader (responses + events)
 *   - pending request map correlated by command id
 *   - stderr capture
 *   - exit handling (rejects all pending on unexpected exit)
 *
 * It is deliberately NOT the framework's RpcClient: that one is private,
 * bets on a 100ms setTimeout for readiness, and SIGTERM→SIGKILLs on stop.
 * We only need a small, honest subset of the protocol.
 *
 * Stateful (spawns a real process) → tested against a mock child
 * (test/fixtures/rpc-mock.js). See protocol.ts for the tested pure layer and
 * agent-process.ts for the testable semantics.
 */

import { type ChildProcess, spawn } from "node:child_process";
import * as path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { parseLine, type RpcCommand, type RpcEvent, type RpcResponse, serializeCommand } from "./protocol.js";

export interface RpcClientOptions {
	/** pi argv after `--mode rpc` (e.g. --model, --tools, --name). */
	args: string[];
	cwd: string;
	/** Extra environment for the child (identity injection, e.g. PI_SUBAGENT_AGENT_ID). */
	env?: NodeJS.ProcessEnv;
	/** Test seam: executable to spawn (default "pi"). When set, `args` are used verbatim (no --mode rpc). */
	command?: string;
	/** Longest response line accepted, counted in UTF-16 code units (what
	 *  `String.length` reports — CJK or emoji cost more real bytes per unit).
	 *  `get_entries` answers with the whole session on ONE line, so its caller
	 *  raises this (agent-process.ts); every other command keeps the default. */
	maxLineChars?: number;
	onEvent?: (event: RpcEvent) => void;
	/** Called once when the child exits (any reason). */
	onExit?: () => void;
}

/**
 * What to spawn for the child pi, and the argv it needs in front.
 *
 * `pi` is an npm bin shim, and Node cannot execute the Windows one: PATH
 * resolves the bare name to npm's extensionless sh script (no interpreter on
 * Windows → spawn ENOENT, which there also covers "exists but is not an
 * executable type"), while `pi.cmd` needs cmd.exe (EINVAL) and `shell: true`
 * hands our arguments to cmd.exe to re-parse. So on Windows we run the CLI
 * script through the very node that runs us — what the shim does itself, with
 * the path it was launched with. Unix keeps spawning `pi` as before.
 *
 * The script path is absolutized: the child runs in the agent's cwd, not ours,
 * so a relative path would resolve against the wrong directory. Node itself
 * already absolutizes argv[1] (measured: `node rel/probe.js` reports
 * `/cwd/rel/probe.js`), so this is a guard for other launchers, not a live
 * bug — and it is a guard precisely because no such launcher can be tested
 * here.
 */
export function spawnTarget(opts: {
	/** Explicit executable from the caller — run it as given. */
	command?: string;
	platform?: NodeJS.Platform;
	execPath?: string;
	/** Script node was launched with (process.argv[1]). */
	scriptPath?: string;
}): { command: string; argvPrefix: string[] } {
	if (opts.command !== undefined) return { command: opts.command, argvPrefix: [] };
	const platform = opts.platform ?? process.platform;
	const scriptPath = opts.scriptPath ?? process.argv[1];
	// A bundled/standalone launcher is not a script node can re-run; the npm
	// shim is what PATH has for those installs.
	if (platform === "win32" && /\.[cm]?js$/i.test(scriptPath ?? "")) {
		const script = scriptPath as string;
		// Windows path semantics, not the host's: this decides a Windows path
		// and must stay deterministic wherever the tests run.
		const absolute = path.win32.isAbsolute(script) ? script : path.win32.resolve(script);
		return { command: opts.execPath ?? process.execPath, argvPrefix: [absolute] };
	}
	return { command: "pi", argvPrefix: [] };
}

/** How long to wait for a single command response before failing it. */
const RESPONSE_TIMEOUT_MS = 10_000;

/**
 * Single-line output cap: a pathological (or buggy) child spewing one huge
 * line would otherwise grow `buffer` without bound. Lines past this are
 * dropped at the line boundary.
 *
 * The default is a transport default, not a protocol limit: one command in this
 * protocol (`get_entries`) legitimately answers with a line as big as the
 * session file, so its caller passes `maxLineChars` instead of raising this.
 */
const MAX_LINE_CHARS = 1024 * 1024;

/** Stderr capture cap — only used for error messages on exit. */
const MAX_STDERR = 64 * 1024;

interface PendingWaiter {
	resolve: (response: RpcResponse) => void;
	reject: (err: Error) => void;
	timer: NodeJS.Timeout;
}

export class RpcClient {
	private readonly proc: ChildProcess;
	private readonly options: RpcClientOptions;
	private readonly pending = new Map<string, PendingWaiter>();
	private readonly decoder = new StringDecoder("utf8");
	private seq = 0;
	private buffer = "";
	private readonly maxLineChars: number;
	private stderr = "";
	private closed = false;
	private exitPromise: Promise<{ code: number | null; signal: string | null }>;
	private resolveExit!: (value: { code: number | null; signal: string | null }) => void;

	constructor(options: RpcClientOptions) {
		this.options = options;
		this.maxLineChars = options.maxLineChars ?? MAX_LINE_CHARS;
		this.exitPromise = new Promise((resolve) => {
			this.resolveExit = resolve;
		});

		const argv = options.command === undefined ? ["--mode", "rpc", ...options.args] : options.args;
		const target = spawnTarget({ command: options.command });
		const proc = spawn(target.command, [...target.argvPrefix, ...argv], {
			cwd: options.cwd,
			env: { ...process.env, ...options.env },
			stdio: ["pipe", "pipe", "pipe"],
			// Own process group (Unix): lets kill(-pid, …) signal the whole
			// tree — without this, a SIGTERM to the pi child would orphan its
			// bash/sleep grandchildren still holding the stdout pipe.
			...(process.platform !== "win32" ? { detached: true } : {}),
		});
		this.proc = proc;

		// Raw Buffer chunks: StringDecoder buffers partial multibyte sequences
		// across chunk boundaries — toString("utf8") first would corrupt them
		// (U+FFFD) and make the decoder pointless.
		proc.stdout.on("data", (chunk: Buffer) => this.onData(chunk));
		proc.stderr.on("data", (chunk: Buffer) => {
			const text = chunk.toString();
			if (this.stderr.length < MAX_STDERR) this.stderr += text.slice(0, MAX_STDERR - this.stderr.length);
		});
		// Stream errors (e.g. write-after-end during shutdown races) must never
		// crash the host as unhandled 'error' events — fail pending commands.
		proc.stdin.on("error", (err) => this.failAll(err));
		proc.on("error", (err) => this.failAll(err));
		proc.on("close", (code, signal) => {
			this.closed = true;
			this.failAll(new Error(this.stderr.trim() || `pi exited (code ${code})`));
			options.onExit?.();
			this.resolveExit({ code, signal });
		});
	}

	/** Best-effort stderr text captured before exit — the crash root cause. */
	get stderrText(): string {
		return this.stderr;
	}

	get isClosed(): boolean {
		return this.closed;
	}

	get exitCode(): number | null {
		return this.proc.exitCode;
	}

	/** Resolves when the child process has exited. */
	waitForExit(): Promise<{ code: number | null; signal: string | null }> {
		return this.exitPromise;
	}

	/** Send one command and await its correlated response.
	 *  `timeoutMs` overrides the default wait: session shutdown bills a last
	 *  turn on the way out, where the default 10s per agent is the cost of a
	 *  wedged child holding pi's exit. */
	sendCommand(command: RpcCommand, timeoutMs = RESPONSE_TIMEOUT_MS): Promise<RpcResponse> {
		// Unique per-command id: the pending map is keyed by id and the child
		// echoes it back — a shared id (e.g. the agent id) would let a later
		// command steal an earlier waiter and mismatch responses.
		const cmd = { ...command, id: `c${++this.seq}` };
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(cmd.id);
				reject(new Error(`RPC timeout waiting for "${command.type}" response`));
			}, timeoutMs);

			this.pending.set(cmd.id, { resolve, reject, timer });
			const stdin = this.proc.stdin;
			// Guard against shutdown races: a command written after endInput()
			// would throw ERR_STREAM_WRITE_AFTER_END (unhandled 'error' crash).
			if (!stdin || stdin.writableEnded || stdin.destroyed) {
				clearTimeout(timer);
				this.pending.delete(cmd.id);
				reject(new Error(`RPC stdin closed (cannot send "${command.type}")`));
				return;
			}
			stdin.write(serializeCommand(cmd), (err) => {
				if (!err) return;
				clearTimeout(timer);
				this.pending.delete(cmd.id);
				reject(err);
			});
		});
	}

	/** Graceful shutdown: stdin EOF triggers pi's rpc-mode `shutdown()`. Idempotent —
	 *  hardStop can race another hardStop (abortAndWait vs stop) and a second
	 *  `.end()` on an already-ended stream throws ERR_STREAM_ALREADY_FINISHED. */
	endInput(): void {
		const stdin = this.proc.stdin;
		if (!stdin || stdin.destroyed || stdin.writableEnded) return;
		stdin.end();
	}

	/** Hard fallback: signal the whole child process group (detached). */
	kill(signal: NodeJS.Signals = "SIGTERM"): void {
		if (this.closed || this.proc.exitCode !== null) return;
		const pid = this.proc.pid;
		if (pid === undefined) return;
		if (process.platform !== "win32") {
			try {
				// Negative pid = the process group the detached child leads.
				process.kill(-pid, signal);
				return;
			} catch {
				/* group gone — fall through to the single-process signal */
			}
		}
		try {
			this.proc.kill(signal);
		} catch {
			/* already dead */
		}
	}

	// ── stdout line framing (strict LF, mirrors pi's jsonl.js) ──

	private onData(chunk: Buffer): void {
		this.buffer += this.decoder.write(chunk);
		// Split complete lines first: a chunk can end mid-line, and dropping the
		// whole buffer would throw away responses that already arrived complete
		// beside an oversized one.
		for (;;) {
			const idx = this.buffer.indexOf("\n");
			if (idx === -1) break;
			const line = this.buffer.slice(0, idx);
			this.buffer = this.buffer.slice(idx + 1);
			// Judged per line, not per chunk: the same response must be dropped
			// whether it arrived in one write or twenty.
			if (line.length > this.maxLineChars) continue;
			this.handleLine(line);
		}
		if (this.buffer.length > this.maxLineChars) {
			// One unterminated line exceeded the cap — drop it rather than grow
			// without bound (framing is recovered at the next \n; the fragment that
			// follows it is unparseable and handled as garbage).
			this.buffer = "";
		}
	}

	private handleLine(line: string): void {
		const parsed = parseLine(line);
		if (!parsed) return;

		if (parsed.kind === "response") {
			const { id } = parsed.response;
			if (!id) return;
			const waiter = this.pending.get(id);
			if (!waiter) return;
			clearTimeout(waiter.timer);
			this.pending.delete(id);
			waiter.resolve(parsed.response);
			return;
		}

		this.options.onEvent?.(parsed.event);
	}

	private failAll(err: Error): void {
		for (const [id, waiter] of this.pending) {
			clearTimeout(waiter.timer);
			this.pending.delete(id);
			waiter.reject(err);
		}
	}
}
