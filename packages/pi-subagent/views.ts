/**
 * pi-subagent — tool card views (single source of truth).
 *
 * The three card templates (agent_spawn / agent_stop / agent_send) live here
 * so production (index.ts registration) and the dev preview (preview.ts)
 * render the exact same cards — no mirrored copies to drift.
 *
 * Pure rendering: no pi API, no registry — only the ToolRenderContext shape.
 */

import { durationMeta } from "@everyx/pi-ui/spinner.js";
import { createToolView } from "@everyx/pi-ui/view.js";
import type { SubagentDetails } from "./types.js";

/** Add "@" exactly once — ids may already carry it ("@parent", "@max").
 * Display layers must go through this so the literal @-form never doubles
 * into "@@parent". */
export function atId(id: string): string {
	return id.startsWith("@") ? id : `@${id}`;
}

/** Row/card identity for a spawned agent: `@id — label` — the user matches
 *  the @name the LLM mentions in chat. Widget rows and notification cards
 *  both go through this (one title, one spelling). The @-prefix goes
 *  through atId so an id that already carries one never doubles. */
export function agentTitle(agentId: string, label: string): string {
	return `${atId(agentId)} — ${label}`;
}

/**
 * Card title for agent_stop / agent_send: the target's label when the result
 * carried one, else the at-prefixed target id, else from args. The `@id —
 * label` join goes through agentTitle (one title, one spelling).
 */
export function titleFrom(ctx: { result?: { data?: unknown }; args?: unknown }, idKey: string): string {
	const data = (ctx.result?.data as ({ label?: string } & Record<string, unknown>) | undefined) ?? {};
	const args = ctx.args as Record<string, unknown> | undefined;
	const id = data[idKey] ?? args?.[idKey];
	const label = data.label;
	if (id && label) return agentTitle(String(id), label);
	return label ?? (id ? atId(String(id)) : "");
}

/** `Starting`/`Started` or `Resuming`/`Resumed` — a resume continues a session
 *  someone already knows by name, so saying "started" would read like a fresh
 *  agent behind a recycled id. One source for the card's three moments (progress
 *  line, settled line, result text) and the tail word, which lowercases it. */
export function spawnVerb(resumed: boolean, tense: "ing" | "ed"): string {
	if (resumed) return tense === "ing" ? "Resuming" : "Resumed";
	return tense === "ing" ? "Starting" : "Started";
}

export const spawnView = createToolView<Record<string, unknown>, SubagentDetails>({
	name: "agent_spawn",
	title: (ctx) => {
		const d = ctx.result?.data;
		return String((ctx.args as { label?: unknown }).label ?? d?.label ?? d?.task ?? "");
	},
	tail: (ctx) => {
		if (ctx.status === "error") return "start failed";
		// The quota queue: nothing started, the call handed back a place in line.
		if (ctx.result?.data?.queued) return "queued";
		// Read from the arguments, not from `details`: a flag copied into every
		// result is one more thing a path can forget to set.
		const resumed = Boolean((ctx.args as { resume?: unknown } | undefined)?.resume);
		if (ctx.status === "processing") {
			// starting… while nothing has streamed yet, working… once the
			// agent is actually producing activity.
			const d = ctx.result?.data;
			if (d?.events?.length) return "working\u2026";
			return `${spawnVerb(resumed, "ing").toLowerCase()}\u2026`;
		}
		// Completed: the spawn only ever hands back an id — the work itself
		// continues and the widget tracks it until the notification lands.
		return spawnVerb(resumed, "ed").toLowerCase();
	},
	meta: (ctx) => {
		const d = ctx.result?.data;
		const args = ctx.args as { model?: unknown; thinking?: unknown } | undefined;
		const parts: string[] = [];
		const model = d?.model ?? args?.model;
		if (model) parts.push(String(model));
		const thinking = d?.thinking ?? args?.thinking;
		if (thinking) parts.push(String(thinking));
		// Duration meta: live Elapsed while the spawn settles, fixed Took once
		// it hands back. The agent's own runtime is the widget's job.
		if (d?.startedAt != null) {
			const dur = durationMeta(ctx.status, d.startedAt, d.endedAt);
			if (dur) parts.push(dur);
		}
		return parts;
	},
	body: {
		rows: {
			of: (ctx) => {
				const d = ctx.result?.data;
				// Mixed activity stream: the task (prompt) heads the flow, then
				// the sub-agent session events in order — both scroll out of
				// the fold as output grows (SPEC: prompt 在流头).
				const events = d?.events ?? [];
				return d?.task ? [{ kind: "prompt", text: d.task }, ...events] : events;
			},
			rows: [
				{
					content: (_ctx, ev) => {
						const e = ev as { kind: string; name?: string; args?: string; text?: string };
						if (e.kind === "prompt") return { style: "muted", content: e.text ?? "" };
						if (e.kind === "thinking") return { style: "thinking", content: "Thinking..." };
						if (e.kind === "tool") return { style: "tool", content: `${e.name ?? ""}: ${e.args ?? ""}` };
						return { style: "text", content: e.text ?? "" };
					},
				},
			],
		},
	},
	// Session footer: recoverable on the card, never into LLM context
	// (SPEC: footer 仅 session: <path>). Present on foreground completion;
	// background spawn cards carry no session yet.
	footer: (ctx) => ctx.result?.data?.sessionPath,
});

export const stopView = createToolView<Record<string, unknown>, Record<string, unknown>>({
	name: "agent_stop",
	title: (ctx) => titleFrom(ctx, "agentId"),
	tail: (ctx) => {
		if (ctx.status === "error") return "stop failed";
		if (ctx.status === "processing") return "stopping\u2026";
		// A queued wake: the message was cancelled, the agent itself is still
		// there (idle) — "stopped" would say the opposite of the result text.
		if ((ctx.result?.data as { canceled?: unknown } | undefined)?.canceled) return "cancelled";
		return "stopped";
	},
});

export const sendView = createToolView<Record<string, unknown>, Record<string, unknown>>({
	name: "agent_send",
	title: (ctx) => titleFrom(ctx, "to"),
	tail: (ctx) => {
		if (ctx.status === "error") return "failed";
		if (ctx.status === "processing") return "sending\u2026";
		// The quota queue: the message is in the FIFO, not in the child.
		if ((ctx.result?.data as { queued?: unknown } | undefined)?.queued) return "queued";
		return "delivered";
	},
	// The message body shows on the card (head preview: first 10 rows, write-like).
	preview: "head",
	body: { text: (ctx) => (ctx.result?.data as { message?: string } | undefined)?.message ?? "" },
});
