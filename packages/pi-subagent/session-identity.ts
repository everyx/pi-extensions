/**
 * pi-subagent — an identity that follows the session file.
 *
 * A resumed session used to come back under a freshly generated name, so the
 * model — which remembers `@kane` from the turn that started it — had nothing
 * to address. The fix is deliberately not a new tool parameter: an id is ours
 * to choose, and asking the caller to carry it around would make the model
 * responsible for our bookkeeping.
 *
 * Instead the id travels next to the session: on spawn we write
 * `<sessionPath>.agent.json` beside the session file (inside our own
 * `subagent-sessions/` tree, so no pi convention is touched), and a resume
 * reads it back. The sidecar shares the session's fate, and session files are
 * never deleted — nothing to garbage-collect.
 *
 * Why not parse the id out of the session file name: `pi --session-dir X
 * --session-id "agent.kane.ab12"` does put the id in there, but pi warns on
 * stderr every time ("No project session found with id …", and there is no
 * `--quiet`), and our rpc children capture stderr to report errors — the noise
 * would end up attributed to the child. The name format
 * (`<fileTimestamp>_<sessionId>.jsonl`) is also pi's implementation detail;
 * parsing it would make it our contract.
 *
 * Nothing here throws. A missing, unreadable or malformed sidecar means "no
 * identity to reuse", not "the spawn fails": the worst case is a generated id,
 * and the tool result says so.
 */

import * as fs from "node:fs";

/** What we remember about the spawn that currently holds this session's id.
 *  `agentId` is the only field read back; the rest is for a human opening the
 *  file. `startedAt` is that spawn's start — a resume re-writes the sidecar with
 *  its own, so the field describes the current holder, not the session's birth. */
export interface SessionIdentity {
	agentId: string;
	label: string;
	model?: string;
	startedAt: number;
}

/** The shape we generate: lowercase letters, digits and dashes, 16 characters at
 *  most, and never the protocol's `parent`. */
const ID_SHAPE = /^[a-z0-9][a-z0-9-]{0,15}$/;

/** Is this something we can hand out as an id? A sidecar is a file on disk, so
 *  the value in it is input from outside our process: an id we cannot address
 *  (`parent` walks the protocol's upward corridor) or cannot even read back
 *  sensibly would produce an agent nobody can reach and `agent_stop` cannot
 *  find. Validating here keeps that boundary in one place. */
export function isUsableAgentId(value: unknown): value is string {
	return typeof value === "string" && value !== "parent" && ID_SHAPE.test(value);
}

/** `<sessionPath>.agent.json` — beside the session, sharing its lifetime. */
export function identityPath(sessionPath: string): string {
	return `${sessionPath}.agent.json`;
}

/** Best-effort: an identity we cannot record costs a generated id on the next
 *  resume, which is exactly what happened before this existed. */
export function writeIdentity(sessionPath: string, identity: SessionIdentity): void {
	try {
		fs.writeFileSync(identityPath(sessionPath), `${JSON.stringify(identity, null, 2)}\n`, "utf8");
	} catch {
		// Unwritable directory, read-only home, disk full: not worth failing or
		// even warning about a spawn that otherwise succeeded.
	}
}

/** The id recorded for this session, or undefined when there is nothing usable
 *  to read (missing file, bad JSON, no `agentId`). */
export function recordedAgentId(sessionPath: string): string | undefined {
	try {
		const raw = fs.readFileSync(identityPath(sessionPath), "utf8");
		const parsed = JSON.parse(raw) as { agentId?: unknown };
		return isUsableAgentId(parsed?.agentId) ? parsed.agentId : undefined;
	} catch {
		return undefined;
	}
}

/** What a spawn needs from the registry to settle its id. */
export interface IdSeams {
	/** Atomically take an id — false when a live agent or an in-flight spawn
	 *  already holds it. Two resumes of one session read the same sidecar, so
	 *  this is the only thing that keeps them from sharing a name. */
	claimAgentId(agentId: string): boolean;
	nextAgentId(): string;
}

/**
 * Pick the id for a spawn: the resumed session's own when the sidecar still
 * names one and nobody is using it, otherwise a generated one.
 *
 * Both branches leave the id CLAIMED, so the answer is already ours when it is
 * returned — two resumes of one session cannot walk away with the same name.
 * Falling back is not an error (a missing sidecar, or an id still in use), and
 * the tool result names whichever id came out, so the model is never left
 * believing the old handle still works.
 */
export function resolveSpawnId(resumePath: string | undefined, seams: IdSeams): string {
	const recorded = resumePath ? recordedAgentId(resumePath) : undefined;
	if (recorded && seams.claimAgentId(recorded)) return recorded;
	// `nextAgentId` claims what it hands out, so the same guarantee holds here.
	return seams.nextAgentId();
}
