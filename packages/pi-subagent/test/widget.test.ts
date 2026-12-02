import assert from "node:assert/strict";
import { describe, it } from "node:test";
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
});

// ── idle hides the live-output line ──────────────────────
// The agent row (A2) is addressability and stays; the output line (A3) claims
// "this is what is happening now", which idle contradicts.
function capture(): { ui: never; lines: () => string[] } {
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
	return { ui, lines: () => render?.() ?? [] };
}

const theme = {
	fg: (_color: string, s: string): string => s,
	bold: (s: string): string => s,
	italic: (s: string): string => s,
} as never;

/** A live process stand-in: what the widget needs to draw a row. */
const agent = (): never =>
	({
		agentId: "zoe",
		label: "reviewer",
		startedAt: Date.now(),
		getLatestActivity: () => ({ kind: "tool", name: "bash", args: "pnpm test" }),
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
