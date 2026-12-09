import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import type { AgentCompletion } from "../agent-process.js";
import { NOTIFICATION_CUSTOM_TYPE } from "../notification.js";
import { landedReports, PendingReports, pendingLine, reportOf } from "../pending.js";

const abe = { agentId: "abe", label: "counter" };

/** `add` keeps the whole report so it can be handed to pi again — the line
 *  itself only reads the status and the text. */
const rep = (status: AgentCompletion["status"], output: string): AgentCompletion => ({
	status,
	output,
	stats: { tokens: 0, toolUses: 0, durationMs: 0 },
});

describe("pendingLine — what a queued report says while it waits", () => {
	it("says the report is queued, then what the agent said", () => {
		assert.equal(
			pendingLine(abe, { status: "completed", output: "bg done" }),
			"Agent @abe — counter (queued): bg done",
		);
	});

	it("carries the outcome for anything but a plain completion", () => {
		assert.equal(
			pendingLine(abe, { status: "failed", output: "boom" }),
			"Agent @abe — counter (failed · queued): boom",
		);
		assert.equal(
			pendingLine(abe, { status: "stopped", output: "partial" }),
			"Agent @abe — counter (stopped · queued): partial",
		);
	});

	it("keeps the first non-empty line only (the card carries the rest)", () => {
		assert.equal(
			pendingLine(abe, { status: "completed", output: "\n\n  1\n2\n3" }),
			"Agent @abe — counter (queued): 1",
		);
	});

	it("leaves no dangling colon for an empty report", () => {
		assert.equal(pendingLine(abe, { status: "completed", output: " \n\t\n" }), "Agent @abe — counter (queued)");
	});

	it("caps the head — flattening a huge output on every frame is not free", () => {
		const line = pendingLine(abe, { status: "completed", output: "x".repeat(5000) });
		assert.ok(line.length < 300, `line stayed short, got ${line.length}`);
		assert.match(line, /\u2026$/);
	});
});

describe("reportOf — which transcript message settles which report", () => {
	it("recognizes our notification card by its report id", () => {
		const message = { role: "custom", customType: NOTIFICATION_CUSTOM_TYPE, details: { report_id: "abe:1" } };
		assert.equal(reportOf(message), "abe:1");
	});

	it("ignores everything else (other messages must not drop lines)", () => {
		const others: unknown[] = [
			undefined,
			{ role: "user", content: "hi" },
			// Same shape, different channel: the sub-agent's own chat message.
			{ role: "custom", customType: "subagent-message", details: { report_id: "abe:1" } },
			{ role: "custom", customType: NOTIFICATION_CUSTOM_TYPE },
			// An agent can report several times: the agent id is not the identity.
			{ role: "custom", customType: NOTIFICATION_CUSTOM_TYPE, details: { agent_id: "abe" } },
			{ role: "custom", customType: NOTIFICATION_CUSTOM_TYPE, details: { report_id: 7 } },
		];
		for (const message of others) {
			assert.equal(reportOf(message), undefined);
		}
	});
});

/** Capture the widget through a mock ui.setWidget — the same seam the other
 *  widget tests use. `undefined` content means the widget was unregistered. */
const theme = { fg: (_color: string, text: string) => text } as never;

function capture() {
	let render: ((width: number) => string[]) | undefined;
	const ui = {
		setWidget: (_key: string, content: unknown) => {
			render =
				typeof content === "function"
					? (content as (tui: unknown, th: unknown) => { render(width: number): string[] })(
							{ requestRender: () => {} },
							theme,
						).render
					: undefined;
		},
	} as never;
	return { ui, lines: (width = 200) => render?.(width) ?? [] };
}

/** A landing card as pi hands it to `message_end`: our channel, our details. */
const cardOf = (reportId: string) => ({
	role: "custom",
	customType: NOTIFICATION_CUSTOM_TYPE,
	details: { report_id: reportId },
});

/** Queue one report and return the id the transcript will carry for it. */
let seq = 0;
const queue = (
	pending: PendingReports,
	agent: { agentId: string; label: string },
	completion: AgentCompletion,
): string => {
	const reportId = `r${++seq}`;
	pending.add(agent, completion, reportId);
	return reportId;
};

describe("landedReports — what the transcript proves was delivered", () => {
	const entry = (reportId: unknown) => ({
		type: "custom_message",
		customType: NOTIFICATION_CUSTOM_TYPE,
		details: { report_id: reportId },
	});

	it("collects the report ids our notification entries carry", () => {
		const session = { getEntries: () => [entry("abe:1"), { type: "message", message: {} }, entry("zoe:2")] };
		assert.deepEqual([...landedReports(session)], ["abe:1", "zoe:2"]);
	});

	it("reads only our channel, and only ids it can compare", () => {
		const session = {
			getEntries: () => [
				// Another extension's custom message — not ours to retire.
				{ type: "custom_message", customType: "subagent-message", details: { report_id: "x" } },
				// Ours, but written before reports had ids.
				{ type: "custom_message", customType: NOTIFICATION_CUSTOM_TYPE, details: {} },
				// A custom *entry* (state, not context) with a colliding shape.
				{ type: "custom", customType: NOTIFICATION_CUSTOM_TYPE, data: { report_id: "y" } },
				entry(7),
			],
		};
		assert.deepEqual([...landedReports(session)], []);
	});

	it("proves nothing without a transcript (so the caller does not re-send)", () => {
		assert.deepEqual([...landedReports(undefined)], []);
	});
});

describe("PendingReports — a line lives exactly as long as its report is unconfirmed", () => {
	it("shows one dim line per queued report, and unregisters when the last lands", () => {
		const { ui, lines } = capture();
		const pending = new PendingReports(ui);

		const id = queue(pending, abe, rep("completed", "bg done"));
		assert.deepEqual(lines(), [" Agent @abe — counter (queued): bg done"]);

		pending.settle(cardOf(id));
		assert.deepEqual(lines(), [], "the widget is gone once nothing is queued");
	});

	it("stacks reports in completion order and settles only the one that landed", () => {
		const { ui, lines } = capture();
		const pending = new PendingReports(ui);

		const first = queue(pending, abe, rep("completed", "bg done"));
		queue(pending, { agentId: "zoe", label: "index" }, rep("failed", "boom"));
		pending.settle(cardOf(first));
		assert.deepEqual(lines(), [" Agent @zoe — index (failed · queued): boom"]);
	});

	it("settles by identity, not by agent — a resident agent's other reports keep their lines", () => {
		const { ui, lines } = capture();
		const pending = new PendingReports(ui);

		queue(pending, abe, rep("completed", "first"));
		const second = queue(pending, abe, rep("completed", "second"));
		pending.settle(cardOf(second));
		assert.deepEqual(lines(), [" Agent @abe — counter (queued): first"]);
	});

	it("ignores messages that are not our cards (a stray one must not clear a line)", () => {
		const { ui, lines } = capture();
		const pending = new PendingReports(ui);

		queue(pending, abe, rep("completed", "bg done"));
		pending.settle({ role: "user", content: "hi" });
		pending.settle(undefined);
		assert.equal(lines().length, 1);
	});

	it("caps the line to the terminal width", () => {
		const { ui, lines } = capture();
		const pending = new PendingReports(ui);

		queue(pending, abe, rep("completed", "y".repeat(400)));
		for (const line of lines(40)) {
			assert.ok(visibleWidth(line) <= 40, `line fits 40 columns: ${visibleWidth(line)}`);
		}
	});

	it("dispose clears everything (session shutdown)", () => {
		const { ui, lines } = capture();
		const pending = new PendingReports(ui);

		queue(pending, abe, rep("completed", "bg done"));
		pending.dispose();
		assert.deepEqual(lines(), []);
	});
});

describe("PendingReports — the transcript decides who needs another delivery", () => {
	it("hands back every report the transcript does not prove landed", () => {
		const { ui } = capture();
		const pending = new PendingReports(ui);
		queue(pending, abe, rep("completed", "bg done"));
		queue(pending, { agentId: "zoe", label: "index" }, rep("stopped", "half"));

		const retried: string[] = [];
		const outcome = pending.reconcile(new Set(), Date.now(), (report) =>
			retried.push(`${report.agent.agentId}:${report.completion.status}`),
		);

		assert.deepEqual(outcome, { retired: 0, handed: 2 }, "both are still unproven");
		assert.deepEqual(retried, ["abe:completed", "zoe:stopped"], "in the order they were queued");
	});

	// The rule the incident broke: a report the transcript has is delivered,
	// whatever we were or were not told. The old code read a missed landing
	// event as a lost report and re-sent it — and each re-send started a turn,
	// so every turn re-armed it. Here no settle() ever ran, and that is fine.
	it("retires what the transcript proves — no landing event required", () => {
		const { ui, lines } = capture();
		const pending = new PendingReports(ui);
		const id = queue(pending, abe, rep("completed", "bg done"));

		let calls = 0;
		const outcome = pending.reconcile(new Set([id]), Date.now(), () => calls++);

		assert.deepEqual(outcome, { retired: 1, handed: 0 });
		assert.equal(calls, 0, "a delivered report is not sent again");
		assert.deepEqual(lines(), [], "and its line goes without waiting for the event");
	});

	it("keeps the line while it retries — a second send is not a delivery", () => {
		const { ui, lines } = capture();
		const pending = new PendingReports(ui);
		queue(pending, abe, rep("completed", "bg done"));

		pending.reconcile(new Set(), Date.now(), () => {});
		assert.equal(lines().length, 1, "still unconfirmed: the transcript has no card for it");
	});

	it("does not send the same report twice when settles arrive in a burst", () => {
		const { ui } = capture();
		const pending = new PendingReports(ui);
		queue(pending, abe, rep("completed", "bg done"));

		let calls = 0;
		const deliver = () => calls++;
		pending.reconcile(new Set(), Date.now(), deliver);
		// A second settle 300 ms later, its timer firing before the first retry
		// could have landed the card.
		assert.deepEqual(pending.reconcile(new Set(), Date.now(), deliver), { retired: 0, handed: 0 });
		assert.equal(calls, 1, "one retry in flight per report");
	});

	it("tries again once the previous retry has had time to land", async () => {
		const { ui } = capture();
		const pending = new PendingReports(ui, { retryCooldownMs: 10 });
		queue(pending, abe, rep("completed", "bg done"));

		let calls = 0;
		pending.reconcile(new Set(), Date.now(), () => calls++);
		await new Promise((r) => setTimeout(r, 20));
		pending.reconcile(new Set(), Date.now(), () => calls++);
		assert.equal(calls, 2, "still unproven, so the second settle tries again");
	});

	it("leaves alone a report queued after the settle (its delivery is in flight)", () => {
		const { ui } = capture();
		const pending = new PendingReports(ui);
		queue(pending, abe, rep("completed", "bg done"));

		let calls = 0;
		// A whole second before the queueing, so "this report was queued after the
		// settle" is a fact rather than a race against the millisecond the two
		// Date.now() calls happen to fall in — the same-millisecond case made this
		// case fail about one run in ten.
		const settledAt = Date.now() - 1_000;
		assert.deepEqual(
			pending.reconcile(new Set(), settledAt, () => calls++),
			{ retired: 0, handed: 0 },
		);
		assert.equal(calls, 0);
	});

	it("says when there is nothing to reconcile", () => {
		const { ui } = capture();
		const pending = new PendingReports(ui);
		assert.equal(pending.hasPending(), false, "nothing queued yet");

		const id = queue(pending, abe, rep("completed", "bg done"));
		assert.equal(pending.hasPending(), true);

		pending.settle(cardOf(id));
		assert.equal(pending.hasPending(), false, "the card landing empties it");
	});
});
