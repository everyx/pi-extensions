/**
 * pi-subagent — notification card renderer.
 *
 * Background-agent completion notifications (registerMessageRenderer) —
 * the only surface still rendered directly: it's a custom message, not a
 * tool result, so it doesn't go through createToolView.
 */

import type { Theme } from "@earendil-works/pi-coding-agent";
import { type CardIcon, type Component, errorIcon, stoppedIcon, successIcon } from "@everyx/pi-ui/card.js";
import { getCompactEnabled } from "@everyx/pi-ui/compact.js";
import { formatDuration } from "@everyx/pi-ui/spinner.js";
import { fitMetaRow, safeTitle, structRow } from "@everyx/pi-ui/width.js";
import { type CardBody, renderNoDetailsCard, renderNotificationCard } from "./card.js";
import type { NotificationDetails } from "./types.js";

function formatTokens(n: number): string {
	return n.toLocaleString("en-US");
}

/** One width-safe physical line component (compact message cards). */
function oneLine(renderLine: (width: number) => string): Component {
	return {
		render: (width: number) => [renderLine(width)],
		invalidate: () => {},
	} as Component;
}

/** Extract plain text from a custom message's content (string or text blocks). */
function messageText(content: unknown): string {
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		return content
			.filter((c) => c && typeof c === "object" && (c as { type?: unknown }).type === "text")
			.map((c) => String((c as { text?: unknown }).text ?? ""))
			.join("\n");
	}
	return "";
}

/**
 * Compact `subagent-message` line: `[from <id>] <message>` flattened to one
 * width-safe physical line. Registered renderer returns undefined unless
 * compact is on and the message is not expanded, so normal/expanded render
 * is pi's exact default.
 */
export function renderSubagentMessage(
	message: { content?: unknown; details?: { from?: string; message?: string } },
	options: { expanded: boolean },
	theme: Theme,
): Component | undefined {
	if (!getCompactEnabled() || options.expanded) return undefined;
	const from = message.details?.from;
	const text = message.details?.message ?? messageText(message.content);
	const head = from ? `[from ${from}] ` : "";
	const flat = `${head}${text}`.replace(/[\r\n\t]+/g, " ").trim();
	return oneLine((width) =>
		structRow({
			prefix: "",
			content: flat,
			width,
			keep: "tail",
			styleContent: (c) => theme.fg("customMessageText", c),
		}),
	);
}

/** Background-agent completion card: ✓/✗/■ + status word + usage meta. */
export function renderNotification(
	message: { details?: NotificationDetails },
	{ expanded }: { expanded: boolean },
	theme: Theme,
): Component {
	const d = message.details;

	if (!d) {
		return renderNoDetailsCard(theme);
	}

	const icon: CardIcon = d.status === "completed" ? successIcon : d.status === "failed" ? errorIcon : stoppedIcon;
	// The card name is the agent, never the tool that created it: a notification
	// is a message ("that agent finished"), and spelling it agent_spawn makes it
	// read as a fresh spawn next to the real spawn card (#31). The status word is
	// what says the turn ended — carried by the icon + word, not the shell, so
	// every status shares the message background.
	const status: { text: string; color: "error" | "muted" | "warning" } =
		d.status === "failed"
			? { text: "failed", color: "error" }
			: d.status === "stopped"
				? { text: "stopped", color: "warning" }
				: { text: "completed", color: "muted" };

	const metaParts: string[] = [];
	if (d.model) metaParts.push(d.model);
	if (d.thinking) metaParts.push(d.thinking);
	if (d.usage?.durationMs != null) metaParts.push(`Took ${formatDuration(d.usage.durationMs)}`);
	if (d.usage?.tokens != null) metaParts.push(`${formatTokens(d.usage.tokens)} tokens`);
	if (d.usage?.toolUses != null) metaParts.push(`${d.usage.toolUses} tool use${d.usage.toolUses === 1 ? "" : "s"}`);
	// Persistent agent completed: resident (idle) — muted marker in the meta.
	if (d.idle) metaParts.push("idle");

	// Result text rides pi-ui's message channel (folded block, toolOutput color).
	// The old events channel died with pi-subagent's own renderCard — pi-ui's
	// renderCardUi only renders extra/error/message.
	const body: CardBody = d.result?.trim() ? { message: d.result.trim() } : {};

	// Compact mode (pi-compact's shared flag): every status collapses to one
	// width-safe line — icon + status word carry the outcome — unless the
	// user expanded (Ctrl+O is the escape hatch back to the full card).
	if (getCompactEnabled() && !expanded) {
		const glyph = icon.glyph;
		const plainPrefix = `${glyph} Agent "${safeTitle(d.label)}" ${status.text}`;
		return oneLine((width) => {
			const fit = fitMetaRow({ prefix: plainPrefix, meta: metaParts, width });
			const suffix = ` ${theme.fg(status.color, status.text)}${fit.suffix ? theme.fg("muted", fit.suffix) : ""}`;
			return structRow({
				prefix: `${theme.fg(icon.color, glyph)} ${theme.fg("toolTitle", theme.bold("Agent"))} `,
				content: `"${safeTitle(d.label)}"`,
				suffix,
				width,
				styleContent: (c) => theme.fg("bashMode", c),
			});
		});
	}

	return renderNotificationCard(
		{
			header: { icon, name: "Agent", title: d.label, tail: status, meta: metaParts },
			body,
			footer: d.sessionPath,
			expanded,
		},
		theme,
	);
}
