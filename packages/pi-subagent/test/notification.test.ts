import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { AgentCompletion } from "../agent-process.js";
import { deliverNotification } from "../completion.js";
import extension from "../index.js";
import { NOTIFICATION_CUSTOM_TYPE, nextReportId, notifyCompletion } from "../notification.js";
import { PendingReports } from "../pending.js";
import type { RegisteredAgent } from "../registry.js";
import { clearState, shared } from "../state.js";

type SendCall = Parameters<ExtensionAPI["sendMessage"]>;

/** Capture what the notification hands the host, without a host. */
function capture(): { pi: ExtensionAPI; calls: SendCall[] } {
	const calls: SendCall[] = [];
	const pi = {
		sendMessage: (...args: SendCall) => {
			calls.push(args);
		},
	} as unknown as ExtensionAPI;
	return { pi, calls };
}

type Handler = (event: unknown, ctx: unknown) => unknown;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * A host that knows what delivery touches: the handlers the extension
 * registers, what it hands pi, the widgets it draws, and — the part that
 * matters for the retry — the transcript pi persists each delivered message
 * into.
 *
 * `land` is what pi does with a custom message it hands to the model: it
 * persists a `custom_message` entry (with our `details`) and emits
 * `message_end`. `tell` picks a half: a message that reached the transcript but
 * whose event never reached us is exactly what a deleted or broken handler
 * looks like from the extension's side.
 */
function wireHost(): {
	pi: ExtensionAPI;
	ui: { setWidget(key: string, value: unknown): void; setStatus(): void; requestRender(): void };
	sent: unknown[];
	widgets: () => string[];
	fire: (event: string, payload?: unknown, ctx?: unknown) => Promise<void>;
	/** pi's transcript, read-only — what the extension reads to learn the truth. */
	sessionManager: { getEntries(): readonly unknown[] };
	/** How many times the transcript was read — nothing waiting means no read. */
	reads: () => number;
	land: (index: number, opts?: { tell?: boolean }) => Promise<void>;
	start: (opts?: { transcript?: boolean }) => Promise<void>;
} {
	const handlers = new Map<string, Handler[]>();
	const sent: unknown[] = [];
	const entries: unknown[] = [];
	const widgets = new Map<string, unknown>();
	const ui = {
		setWidget: (key: string, value: unknown): void => {
			if (value === undefined) widgets.delete(key);
			else widgets.set(key, value);
		},
		setStatus: (): void => {},
		requestRender: (): void => {},
	};
	const pi = {
		on: (event: string, handler: Handler): void => {
			handlers.set(event, [...(handlers.get(event) ?? []), handler]);
		},
		registerTool: (): void => {},
		registerMessageRenderer: (): void => {},
		sendMessage: (message: unknown): void => {
			sent.push(message);
		},
		getThinkingLevel: (): string => "off",
	} as unknown as ExtensionAPI;
	let reads = 0;
	const sessionManager = {
		getEntries: () => {
			reads++;
			return entries;
		},
	};
	const fire = async (event: string, payload: unknown = {}, ctx: unknown = {}): Promise<void> => {
		for (const handler of handlers.get(event) ?? []) await handler(payload, ctx);
	};
	return {
		pi,
		ui,
		sent,
		widgets: () => [...widgets.keys()],
		fire,
		sessionManager,
		reads: () => reads,
		// The message pi was handed, as it appears in the transcript: role
		// "custom", our details (agent-session.js `appendCustomMessageEntry`).
		land: async (index, opts = {}) => {
			const message = sent[index] as { customType?: string; details?: unknown };
			// pi runs the extension's `message_end` handlers first and persists the
			// entry right after (agent-session.js `_handleAgentEvent`), so the fast
			// path sees a message the transcript does not contain yet. Keep that
			// order: a harness that appends first would hide any dependence on it.
			if (opts.tell !== false) await fire("message_end", { message: { role: "custom", ...(sent[index] as object) } });
			entries.push({
				type: "custom_message",
				customType: message.customType,
				details: message.details,
			});
		},
		start: async (opts = {}) => {
			// The real capture path (index.ts, session_start), not a hand-set field.
			const context = { mode: "tui", ui, cwd: "/tmp", ...(opts.transcript === false ? {} : { sessionManager }) };
			await fire("session_start", { reason: "new" }, context);
		},
	};
}

const abe: RegisteredAgent = {
	agentId: "abe",
	label: "counter",
	stoppedByControl: false,
	stop: async () => {},
};

const done: AgentCompletion = {
	status: "completed",
	output: "bg done",
	stats: { tokens: 0, toolUses: 0, durationMs: 0 },
};

describe("notifyCompletion — how a report reaches the parent", () => {
	// The regression this pins: a followUp is drained only when the model stops
	// calling tools (agent-loop.js:192), and a model waiting on this agent never
	// does — it polls. Steering drains at every tool boundary instead, so no
	// waiting style can deadlock the report.
	it("steers, so a waiting model still receives it", () => {
		const { pi, calls } = capture();
		notifyCompletion(pi, abe, done, "abe:1");

		assert.equal(calls.length, 1);
		assert.equal(calls[0]?.[1]?.deliverAs, "steer");
		assert.equal(calls[0]?.[1]?.triggerTurn, true);
	});

	it("wears the type the renderer and the pending line both read", () => {
		const { pi, calls } = capture();
		notifyCompletion(pi, abe, done, "abe:1");

		assert.equal(calls[0]?.[0].customType, NOTIFICATION_CUSTOM_TYPE);
	});

	// The id is how the transcript answers "did this land?" later, so it has to
	// be in `details` — the one field pi persists outside the model's context.
	it("carries the report id where the transcript keeps it, and nowhere the model reads", () => {
		const { pi, calls } = capture();
		notifyCompletion(pi, abe, done, "abe:7");

		const message = calls[0]?.[0];
		assert.ok(message, "the report was handed to pi");
		assert.equal((message.details as { report_id?: string }).report_id, "abe:7");
		assert.doesNotMatch(String(message.content), /abe:7/, "the model does not need the id");
	});

	it("gives every delivery its own id (a resident agent reports again)", () => {
		const first = nextReportId("abe");
		const second = nextReportId("abe");
		assert.notEqual(first, second);
		assert.match(first, /^abe:/);
	});
});

describe("delivery — a report reaches the model exactly once", () => {
	afterEach(() => {
		clearState();
	});

	/** A host wired to the real extension, its pending list threaded in. */
	async function wired(): Promise<Awaited<ReturnType<typeof setup>>> {
		return setup();
	}

	async function setup(opts: { transcript?: boolean } = {}) {
		const h = wireHost();
		extension(h.pi);
		await h.start(opts);
		shared().pending = new PendingReports(h.ui as never);
		return h;
	}

	// The regression this pins: the queued line is retired by the card landing
	// (`message_end`), and that retirement is what tells the settle-time retry
	// there is nothing to re-send. Lose the retirement and every delivery arms
	// the next one, because every turn ends in a settle — the parent then reads
	// the same report again and again until the session is closed.
	it("a landed card retires its queued report, so no turn re-sends it", async () => {
		const h = await wired();

		deliverNotification(abe, done);
		assert.equal(h.sent.length, 1, "the report is handed to pi");
		assert.equal(h.widgets().length, 1, "and shown as queued until its card lands");

		await h.land(0);
		assert.equal(h.widgets().length, 0, "the card landing takes the queued line with it");

		// Every turn ends in a settle, and a settle re-sends whatever the
		// transcript cannot account for — so "one delivery" only holds if it
		// holds across turns. Two turns: the first is the one that would replay
		// this report, the second shows the replay is not merely sitting inside
		// the retry cooldown.
		for (const turn of [1, 2]) {
			await h.fire("agent_settled");
			await sleep(700); // REDELIVERY_DELAY_MS (500) plus slack
			assert.equal(h.sent.length, 1, `turn ${turn} ends: a delivered report is never delivered again`);
		}
	});

	// With the immediate confirmation missed, the transcript still retires the
	// report. A deleted handler must not turn a recorded report into a replay.
	it("a report the transcript has is never re-sent, even if no landing event reached us", async () => {
		const h = await wired();

		deliverNotification(abe, done);
		await h.land(0, { tell: false });
		assert.equal(h.widgets().length, 1, "nothing told the widget, so the line is still up");

		await h.fire("agent_settled");
		await sleep(700);

		assert.equal(h.sent.length, 1, "the transcript says it landed: not sent again");
		assert.equal(h.widgets().length, 0, "and the line catches up on its own");
	});

	// Fail closed: with nothing to read the reconciliation confirms nothing, and
	// a guess in the "must be lost" direction is exactly what armed the loop. A
	// stale line is the cheaper failure.
	it("sends nothing blind when there is no transcript to consult", async () => {
		const h = await setup({ transcript: false });

		deliverNotification(abe, done);
		await h.fire("agent_settled");
		await sleep(700);

		assert.equal(h.sent.length, 1, "no evidence, no re-send");
		assert.equal(h.widgets().length, 1, "and the line stays up rather than claim a delivery");
	});

	// The loop needs both halves: a lost report is re-sent, and the re-send is
	// retired once the transcript has it. A retry that never retires is the
	// endless version of this — what the parent lived through.
	it("a retried report stops once the transcript proves the retry landed", async () => {
		const h = await wired();

		deliverNotification(abe, done);
		assert.equal(h.sent.length, 1);

		// No card ever came (Esc wiped the queue it rode), so the settle hands the
		// report over again — and must not queue a second line no card can settle.
		await h.fire("agent_settled");
		await sleep(700);
		assert.equal(h.sent.length, 2, "a report the transcript cannot account for is delivered again");
		assert.equal(h.widgets().length, 1, "the retry keeps the one queued line, not a second");

		await h.land(1, { tell: false });
		await h.fire("agent_settled");
		await sleep(700);

		assert.equal(h.sent.length, 2, "the turn after it sends nothing more");
		assert.equal(h.widgets().length, 0, "the line goes once the transcript has the report");
	});

	// Reading the transcript copies every entry in the session, and every turn
	// ends in a settle. Paying that with nothing waiting would make the common
	// case the expensive one.
	it("reads no transcript while nothing is waiting", async () => {
		const h = await wired();

		for (let turn = 0; turn < 3; turn++) {
			await h.fire("agent_settled");
			await sleep(700);
		}
		assert.equal(h.reads(), 0, "no report was ever queued, so there is nothing to reconcile");

		deliverNotification(abe, done);
		await h.land(0);
		await h.fire("agent_settled");
		await sleep(700);
		assert.equal(h.reads(), 0, "the landing already retired it — the settle has nothing to ask about");
	});
});
