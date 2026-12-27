import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { interpretEvent } from "../event-interpret.js";
import { AgentWidget, activityToRows } from "../widget.js";

describe("activityToRows — pure data (width clipping lives in the widget render layer)", () => {
	it("maps short tool args to one tool row", () => {
		const rows = activityToRows({ kind: "tool", name: "bash", args: "ls -la" });
		assert.deepEqual(rows, [{ style: "tool", content: "bash: ls -la" }]);
	});

	it("does not truncate long args (render layer clips to terminal width)", () => {
		const rows = activityToRows({ kind: "tool", name: "write", args: "x".repeat(5000) });
		const content = rows[0]?.content ?? "";
		assert.equal(content, `write: ${"x".repeat(5000)}`);
	});

	it("flattens multi-line tool args (heredoc payloads) to a single line", () => {
		const rows = activityToRows({ kind: "tool", name: "bash", args: "cat > /tmp/x.py << 'EOF'\nimport colorsys\nEOF" });
		const content = rows[0]?.content ?? "";
		assert.ok(!content.includes("\n"), "newlines must be flattened");
		assert.match(content, /import colorsys/);
	});

	it("keeps streamed text as-is (no clipping at the data layer)", () => {
		const rows = activityToRows({ kind: "text", text: "y".repeat(1000) });
		assert.equal(rows[0]?.content, "y".repeat(1000));
	});

	it("renders a retry wait as one thinking-styled sentence (waiting, not working)", () => {
		const rows = activityToRows({
			kind: "throttled",
			attempt: 2,
			maxAttempts: 3,
			delayMs: 4000,
			reason: "429 Rate limited",
		});
		assert.deepEqual(rows, [{ style: "thinking", content: "retry 2/3 in 4s: 429 Rate limited" }]);
	});

	it("rounds a sub-second delay to whole seconds", () => {
		const rows = activityToRows({ kind: "throttled", attempt: 1, maxAttempts: 3, delayMs: 1_400, reason: "429" });
		assert.equal(rows[0]?.content, "retry 1/3 in 1s: 429");
	});

	it("drops the wait when the delay is zero (baseDelayMs: 0 is legal)", () => {
		const rows = activityToRows({ kind: "throttled", attempt: 1, maxAttempts: 3, delayMs: 0, reason: "429" });
		assert.equal(rows[0]?.content, "retry 1/3: 429", "no `in 0s` — a wait with no wait in it");
	});

	it("leaves no dangling separator when there is no reason", () => {
		const rows = activityToRows({ kind: "throttled", attempt: 1, maxAttempts: 3, delayMs: 2000, reason: "" });
		assert.equal(rows[0]?.content, "retry 1/3 in 2s");
	});
});

describe("render — a long retry reason must not eat the head", () => {
	it("keeps `retry 2/3` on the line at 80 columns", () => {
		// The activity row is tail-truncated (pi-ui keep: "tail"), so an over-long
		// reason would delete the `retry n/m in Xs:` head — the half that says it
		// is waiting rather than stuck. Data-layer assertions cannot see this;
		// only the rendered line can. Reasons are capped upstream (firstLine).
		const { ui, lines } = capture();
		const w = new AgentWidget(ui);
		w.add(agent(), "running");

		const [ev] = interpretEvent({
			type: "auto_retry_start",
			attempt: 2,
			maxAttempts: 3,
			delayMs: 4000,
			errorMessage: "upstream overloaded while dispatching this request to the selected provider",
		});
		if (ev?.type !== "throttled") throw new Error("expected a throttled event");
		w.updateActivity("zoe", ev.activity);

		assert.match(lines(80).join("\n"), /retry 2\/3/, "the head survives tail clipping");
	});
});

// ── idle hides the live-output line ──────────────────────
// The agent row (A2) is addressability and stays; the output line (A3) claims
// "this is what is happening now", which idle contradicts.
function capture(): { ui: never; lines: (width?: number) => string[] } {
	let render: ((width?: number) => string[]) | undefined;
	const ui = {
		setWidget: (_key: string, widget: unknown): void => {
			render =
				typeof widget === "function"
					? (widget as (tui: unknown, th: unknown) => { render: (width?: number) => string[] })(
							{ requestRender: () => {} },
							theme,
						).render
					: undefined;
		},
	} as never;
	return { ui, lines: (width) => render?.(width) ?? [] };
}

const theme = {
	fg: (_color: string, s: string): string => s,
	bold: (s: string): string => s,
	italic: (s: string): string => s,
} as never;

/** A live process stand-in: what the widget needs to draw a row. */
const agent = (overrides: Record<string, unknown> = {}): never =>
	({
		agentId: "zoe",
		label: "reviewer",
		startedAt: Date.now(),
		getLatestActivity: () => ({ kind: "tool", name: "bash", args: "pnpm test" }),
		...overrides,
	}) as never;

describe("AgentWidget — an idle agent shows no live output", () => {
	it("keeps the name row and drops the output line when it goes idle", () => {
		const { ui, lines } = capture();
		const w = new AgentWidget(ui);
		w.add(agent(), "running");
		assert.match(lines().join("\n"), /@zoe — reviewer/, "running: the row is there");
		assert.match(lines().join("\n"), /bash: pnpm test/, "running: so is its output");

		w.setStatus("zoe", "idle");

		const idle = lines().join("\n");
		assert.match(idle, /@zoe — reviewer/, "still addressable");
		assert.doesNotMatch(idle, /bash: pnpm test/, "and no stale output claiming it is working");
	});

	it("does not bring the old output back when it is woken", () => {
		const { ui, lines } = capture();
		const w = new AgentWidget(ui);
		w.add(agent(), "running");
		w.setStatus("zoe", "idle");
		w.setStatus("zoe", "running");

		// Cleared where the data lives, so waking cannot resurrect it; new output
		// then arrives on its own.
		assert.doesNotMatch(lines().join("\n"), /bash: pnpm test/);
		w.updateActivity("zoe", { kind: "text", text: "reading the diff" });
		assert.match(lines().join("\n"), /reading the diff/, "a woken agent still reports new work");
	});

	it("an agent registered as idle has no output line either", () => {
		const { ui, lines } = capture();
		const w = new AgentWidget(ui);
		w.add(agent(), "idle");

		const registered = lines().join("\n");
		assert.match(registered, /@zoe — reviewer/);
		assert.doesNotMatch(registered, /bash: pnpm test/);
	});

	it("a later report does not reset the row's start time", () => {
		// Every status change is reported again, and each report carries a
		// startedAt. The row keeps the one it was created with — otherwise a
		// resident agent's duration would restart on every wake and idle flip.
		const { ui, lines } = capture();
		const w = new AgentWidget(ui);
		const first = Date.now() - 60_000;
		w.addNested({ agentId: "kid", label: "scan", startedAt: first, indent: 1, status: "running" });
		w.addNested({ agentId: "kid", label: "scan", startedAt: Date.now(), indent: 1, status: "running" });

		const elapsed = Number(/\((\d+)\.\d+s\)/.exec(lines().join("\n"))?.[1]);
		assert.ok(elapsed >= 59, `elapsed still counts from the first report, got ${elapsed}s`);
	});

	it("the same rule holds for a nested descendant reported idle", () => {
		const { ui, lines } = capture();
		const w = new AgentWidget(ui);
		const nested = { agentId: "kid", label: "scan", startedAt: Date.now(), indent: 1, status: "running" as const };
		w.addNested(nested);
		w.updateActivity("kid", { kind: "tool", name: "grep", args: "TODO" });
		assert.match(lines().join("\n"), /grep: TODO/);

		w.addNested({ ...nested, status: "idle" });

		const after = lines().join("\n");
		assert.match(after, /@kid — scan/, "the row stays");
		assert.doesNotMatch(after, /grep: TODO/, "its running-phase output does not");
	});
});

describe("AgentWidget — model · thinking meta", () => {
	it("local add renders both fields and preserves them across idle/running flips", () => {
		const { ui, lines } = capture();
		const w = new AgentWidget(ui);
		w.add(agent({ model: "anthropic/claude-sonnet-4", thinking: "high" }), "running");
		assert.match(lines().join("\n"), /\(anthropic\/claude-sonnet-4 · high · \d+\.\ds\)/);

		w.setStatus("zoe", "idle");
		assert.match(lines().join("\n"), /\(anthropic\/claude-sonnet-4 · high\)/);
		w.setStatus("zoe", "running");
		assert.match(lines().join("\n"), /\(anthropic\/claude-sonnet-4 · high · \d+\.\ds\)/);
		w.dispose();
	});

	it("queued local add keeps identity meta before the queued status word", () => {
		const { ui, lines } = capture();
		const w = new AgentWidget(ui);
		w.add(agent({ agentId: "max", label: "task", model: "m", thinking: "high" }), "queued", 2);
		const out = lines().join("\n");
		assert.match(out, /@max — task \(m · high · queued\)/);
		assert.match(out, /queued \(2 ahead\)/);
		w.dispose();
	});

	it("omits absent/blank fields without dangling separators", () => {
		const { ui, lines } = capture();
		const w = new AgentWidget(ui);
		w.add(agent({ agentId: "a", label: "A", model: "openai/gpt-4o" }), "queued");
		assert.match(lines().join("\n"), /@a — A \(openai\/gpt-4o · queued\)/);
		w.add(agent({ agentId: "b", label: "B", thinking: "low" }), "idle");
		assert.match(lines().join("\n"), /@b — B \(low\)/);
		w.add(agent({ agentId: "c", label: "C", model: "  ", thinking: "" }), "queued");
		assert.match(lines().join("\n"), /@c — C \(queued\)/);
		w.dispose();
	});

	it("addNested propagates meta, preserves it on idle flip, and backfills/replaces via upsert", () => {
		const { ui, lines } = capture();
		const w = new AgentWidget(ui);
		w.addNested({
			agentId: "kid",
			label: "scan",
			startedAt: Date.now(),
			indent: 1,
			status: "running",
			model: "anthropic/claude-sonnet-4",
			thinking: "high",
		});
		assert.match(lines().join("\n"), /@kid — scan \(anthropic\/claude-sonnet-4 · high · \d+\.\ds\)/);

		w.addNested({ agentId: "kid", label: "scan", startedAt: Date.now(), indent: 1, status: "idle" });
		assert.match(lines().join("\n"), /@kid — scan \(anthropic\/claude-sonnet-4 · high\)/);

		w.addNested({
			agentId: "kid",
			label: "scan",
			startedAt: Date.now(),
			indent: 1,
			status: "running",
			model: "openai/gpt-4o",
			thinking: "low",
		});
		const replaced = lines().join("\n");
		assert.match(replaced, /\(openai\/gpt-4o · low · \d+\.\ds\)/);
		assert.ok(!replaced.includes("claude-sonnet-4"));

		// First report without meta, later report backfills it.
		w.addNested({ agentId: "kid2", label: "late", startedAt: Date.now(), indent: 1, status: "running" });
		w.addNested({
			agentId: "kid2",
			label: "late",
			startedAt: Date.now(),
			indent: 1,
			status: "running",
			model: "m",
			thinking: "high",
		});
		assert.match(lines().join("\n"), /@kid2 — late \(m · high · \d+\.\ds\)/);
		w.dispose();
	});

	it("renders width-safely with a long model and narrow terminals", () => {
		const { ui, lines } = capture();
		const w = new AgentWidget(ui);
		w.add(
			agent({
				label: "检查 CI 配置",
				model: "provider/very-long-model-name-that-keeps-going",
				thinking: "high",
			}),
			"running",
		);
		for (const width of [80, 40, 20, 8]) {
			const row = lines(width).find((line) => line.includes("@zoe"));
			assert.ok(row, `row at width ${width}`);
			assert.ok(visibleWidth(row) <= width, `width ${visibleWidth(row)} > ${width}: ${row}`);
		}
		assert.match(lines(20).find((line) => line.includes("@zoe")) ?? "", / \(\d+\.\ds\)$/);
		assert.ok(
			!lines(8)
				.find((line) => line.includes("@zoe"))
				?.includes("("),
		);
		w.dispose();
	});
});
