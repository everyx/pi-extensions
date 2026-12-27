# pi-subagent

[English](README.md) | [中文](README.zh.md)

**Pi agents that work together — three primitives, a tree of named agents, no noise.**

```
You:  Research this project's database schema for me
  → pi calls agent_spawn, spawns a resident `pi --mode rpc` child
  → Child works independently in its own context window
  → Result comes back; you keep chatting
```

## Why?

Pi has no built‑in sub‑agents. So heavy, parallel, or context‑heavy work crowds into your one window. pi‑subagent moves that work to a child pi: the noise stays there, only the answer comes back.

## Features

- **Quiet context** — logs, search hits, and test output stay in the child's window. You get the final result, not the churn.
- **True parallel** — fire several background agents at once; each delivers its own notification when done. No result tool, and no agent cap unless you set one. A report that has to wait for the turn's next step shows as an `Agent … (queued)` line until its card lands — that `(queued)` is pi's message queue, a different thing from the quota queue below.
- **Visible queue** — with a cap set, agents waiting for a slot show in the widget as `⧗ @max — label (anthropic/claude-sonnet-4 · high · queued)` with a `queued (N ahead)` line under them, so a full pool reads as a queue rather than a stall; the title counts them too (`1 running · 3 queued`).
- **Model at a glance** — every Agents widget row puts the agent's resolved model and thinking level on its title line, e.g. `⠋ @max — 检查 CI 配置 (anthropic/claude-sonnet-4 · high · 42.0s)`; an idle resident shows `(anthropic/claude-sonnet-4 · high)`, and missing values leave no separators.
- **Stay in control** — `agent_send` redirects a running agent (or wakes an idle one); `agent_stop` kills it. A child's message up the tree is delivered best-effort (no ack).
- **Persistent on demand** — spawn with `persistent: true` and the child stays resident after completion: idle at zero tokens, ready to be woken by a later `agent_send` for follow‑ups in the same context — or killed by `agent_stop`.
- **Pi‑native** — rendering, sessions, and attach all reuse pi's own mechanisms; the cards look like built‑in tools because they are.
- **Default or override** — set a sub‑agent default with `PI_SUBAGENT_MODEL` / `PI_SUBAGENT_THINKING`, otherwise a child inherits your model and thinking level; explicit `model` / `thinking` params override per child. A cheap model for recon, a strong one for the build.
- **No hidden limits** — no token ceiling, no deadline, no agent cap by default (set `PI_SUBAGENT_MAX_AGENTS` to bound how many sub‑agents may run at once; extra spawns queue and wait). An optional `timeoutMs` adds a guardrail when you want one.
- **Reviewable** — every session persists and is never deleted; attach any result with `pi --session <path>`.
- **Nestable, bounded** — a child is a full pi instance, but it does not delegate further unless you raise `PI_SUBAGENT_MAX_DEPTH`. One level of delegation is the default; deeper trees are a deliberate choice.
- **Token economy** — the system side stays lean:
  - **System prompt** — three tools and terse guidance inject roughly 2–3KB of system prompt (token count drifts with the tokenizer).
  - **Notification** — the LLM sees only minimal structured data; decoration (label, usage) stays in the render layer.
  - **Results** — tail‑truncated (2000 lines / 50KB); expand any card for the full transcript.

## Comparison with similar extensions

pi-subagent, [`@tintinweb/pi-subagents`](https://github.com/tintinweb/pi-subagents), and [`pi-subagents`](https://github.com/nicobailon/pi-subagents) all give pi isolated, parallel sub‑agents. They sit on a *primitives → framework* spectrum, and pi-subagent sits at the minimal end: three primitives, no predefined roles, no harness — you compose. What that buys you is in [Features](#features); where the trade‑offs fall is below.

| | **pi-subagent** | **@tintinweb/pi-subagents** | **pi-subagents (nicobailon)** |
|---|---|---|---|
| Design stance | Minimal primitives | Full framework | Full framework |
| Tool surface | `agent_spawn` / `agent_stop` / `agent_send` (3) | Claude Code‑style `Agent` / `get_subagent_result` / `steer_subagent` | `subagent` + management/status/control families |
| Predefined roles | None — defined by prompt | Custom types via `.pi/agents/*.md` (frontmatter) | 8 built‑in (scout / reviewer / worker / oracle…) |
| Parallelism | Uncap by default (one process per agent; optional live‑agent cap via `PI_SUBAGENT_MAX_AGENTS`) | Queued, default 4 concurrent | spawn / turn / usage budgets |
| Default limits | None (optional `timeoutMs`) | Graceful turn limits | turn / usage budgets |
| Observability | pi‑native cards + widget + `pi --session` | FleetView + conversation viewer | FleetView inspector + fleet |
| Nesting | Opt‑in, depth cap (default 1) | Opt‑in, depth cap | Recursion guard |
| Extras | Token economy, minimal runtime deps, agents survive `/reload` | Memory, worktree isolation, schedule, cross‑extension RPC, event bus | Missions/scheduling, watchdog, worktree, intercom, chain orchestration |
| Best for | Owning your own composition | A turnkey sub‑agent system | Built‑in roles + workflow orchestration |

## Install

```bash
pi install npm:@everyx/pi-subagent
```

Or symlink for development:

```bash
ln -sf /path/to/pi-extensions/packages/pi-subagent ~/.pi/agent/extensions/subagent
```

Restart pi, then tell it "ask a sub‑agent to…".

## Quick start

### Kick off a task

```
Ask a sub‑agent to analyze the auth logic under src/
```

Pi calls `agent_spawn`, gets an agent id back at once, and the child runs in isolation; the result arrives as a notification when it is done.

### Run several in parallel

```
Spawn three sub‑agents to look at the auth module, the database layer, and the API routes
```

Pi issues three `agent_spawn` calls in one block — they all return immediately, and each agent's final output arrives in its own notification (no polling, no extra result tool).

### Message or stop

```
That data‑layer sub‑agent — the approach won't work, rewrite it with composition instead
```

Pi calls `agent_send` to inject a redirecting message into the running agent (delivered after its current turn settles). To stop a runaway agent: "kill that sub‑agent" → `agent_stop`. Both work on a running agent; with `persistent: true` they also work after completion — `agent_send` wakes the idle agent for follow‑ups, `agent_stop` kills it.

## Configuration

### Environment variables

| Variable | Default | Meaning |
|---|---|---|
| `PI_SUBAGENT_SESSION_DIR` | `<agentDir>/subagent-sessions/` | Where sub‑agent session files live; set to relocate. `<agentDir>` follows pi's agent dir (`~/.pi/agent`, or pi's own `PI_CODING_AGENT_DIR`). |
| `PI_SUBAGENT_MODEL` | unset (inherit parent) | Default model for sub‑agents, same forms as the `model` param (`provider/id` or fuzzy name); read once at process start. Unset/blank inherits the parent's model. An unavailable value fails the spawn — no silent fallback. |
| `PI_SUBAGENT_THINKING` | unset (inherit parent) | Default thinking level for sub‑agents (`off`…`max`, trimmed and case‑insensitive); read once at process start. Unset/blank inherits the parent's current level. An invalid value fails the spawn. |
| `PI_SUBAGENT_MAX_DEPTH` | `1` | How deep delegation may go. `1` means the root delegates and its children execute; set `2` or more to let a sub‑agent spawn its own. A session at the cap has no `agent_spawn` tool at all. |
| `PI_SUBAGENT_USAGE` | on | Master switch for usage accounting, read once when the process starts. Set it to `off` (case‑insensitive) to turn the whole chain off: a child's spend is no longer written into this session, and the footer goes back to the parent's own numbers. |
| `PI_SUBAGENT_MAX_AGENTS` | unset (no cap) | Cap on how many sub‑agents of this session may be alive (running) at once, read once at process start. A positive integer makes further spawns — and `agent_send` wakes — wait in a queue instead of starting immediately; unset/`0`/anything unusable means no cap. Waiting agents are shown in the widget as `queued (N ahead)` and are still addressable: `agent_stop` cancels a *queued spawn* (never started, so it is simply dropped), while for a *queued wake* it only drops the waiting message and the agent stays idle. A queued spawn starts by itself when a slot frees. The count is per session (this process), never machine‑wide, and a waiting spawn holds no child process. |

`PI_SUBAGENT_MODEL` and `PI_SUBAGENT_THINKING` are decided per knob and independently: explicit `agent_spawn` param > env default > parent's current value. An explicit param skips the env value for that knob only — a bad env value never breaks a knob you overrode, but still fails one you omitted. The defaults apply at every depth (children inherit the environment) and to `resume` too; an explicit param on a parent spawn affects only that child.

The parent also injects `PI_SUBAGENT_AGENT_ID` and `PI_SUBAGENT_DEPTH` into every child — that is how a child knows its id and where it sits. They are not settings; setting them yourself only confuses a session about its own position.

The directory lives **outside** pi's standard session tree so `pi -r` (resume) stays clean. Sessions are never deleted.

### Tool reference

#### `agent_spawn` — spawn an isolated sub‑agent

| Param | Type | Default | Meaning |
|---|---|---|---|
| `prompt` | string | **required** | Self‑contained task description for the sub‑agent. |
| `label` | string | required | Short label shown on the tool card, notification card, widget row, and session name. |
| `model` | string | env default, else inherited | Override the sub‑agent's model. Omit to use `PI_SUBAGENT_MODEL` if set, else your current model. Specified but not registered → **error, no silent fallback**. |
| `thinking` | `"off"`…`"max"` | env default, else inherited | Override thinking level. Omit to use `PI_SUBAGENT_THINKING` if set, else your current session's level. |
| `tools` | string[] | all | Whitelist of tool names visible to the sub‑agent — anything else is invisible. |
| `resume` | string | none | Session file to continue instead of starting fresh — the path a previous completion notification reported. The agent picks up that history, runs `prompt` on top of it, and **keeps the id it had**; the result always reports the handle it got (`Resumed as @x` — x is the old id, or a new one if that name is taken now). |
| `timeoutMs` | number | none | Optional deadline (ms). On firing, the extension stops the child, waits for it to settle, and shuts down gracefully. |
| `persistent` | boolean | `false` | Keep the child resident (idle, zero tokens) after completion instead of shutting down. A later `agent_send` wakes it to continue the same context; `agent_stop` tears it down. |

#### `agent_stop` — terminate an agent

| Param | Meaning |
|---|---|
| `agent_id` | **required** — the id `agent_spawn` returned. Stops a running agent, or an idle `persistent` one. Graceful shutdown (stdin EOF); no completion notification. |

#### `agent_send` — message an agent in the tree

| Param | Meaning |
|---|---|
| `to` | **required** — the agent id agent_spawn gave you (a short human name like `max`), or `"@parent"` to message the session that spawned you. |
| `message` | **required** — the message text; delivered after the target's current turn settles, or wakes an idle persistent agent. |

Messages travel the parent↔child edges of the agent tree: a direct child is delivered straight down, `@parent` goes up, and cross‑level/sibling messages are forwarded through the parent LLM's context along the way.

The LLM is guided by `promptSnippet` + `promptGuidelines` (system‑prompt injection): when to delegate, to keep prompts self‑contained, and to never poll.

## Advanced

### Pick a model

```
Spawn a sub‑agent with claude-sonnet to analyze the database design
```

No model specified → `PI_SUBAGENT_MODEL` if set, otherwise inherits your current session's model. Same for `thinking`: omit it and the sub-agent runs at `PI_SUBAGENT_THINKING` if set, otherwise at your current level; pass `"off"`…`"max"` to override.

Model **specified but not found** in the registry (or an unavailable `PI_SUBAGENT_MODEL`) → error, no silent fallback. An invalid `PI_SUBAGENT_THINKING` also fails the spawn.

### Restrict tools

```
Ask a sub‑agent to research the project structure, but only let it use read and grep
```

Sub‑agent won't see any other tools — except this extension's own control tools (`agent_send`, `agent_stop`, and `agent_spawn`), which a plain whitelist never removes: without `agent_send` a blocked child could not ask its parent anything. Whether it can actually delegate is decided by `PI_SUBAGENT_MAX_DEPTH` — at the cap `agent_spawn` is not registered, and pi skips a listed name that matches nothing.

**This is a guardrail, not a sandbox.** It shapes what a task needs; it is not a permission boundary. Two consequences worth knowing: a `--tools` restriction on the spawning session does not travel to its children (an unrestricted child gets its own defaults), and a child that wanted to escape a read‑only list could reach the same machine through `bash` anyway. Read‑only exploration with a cheaper model is still a good pattern for research tasks.

## How it works

Every sub‑agent is a resident `pi --mode rpc` child with a persisted session:

- **Foreground** — `agent_spawn` waits for the child to settle, fetches the final output, then closes stdin (graceful shutdown).
- **Background** — `agent_spawn` returns immediately; on `agent_settled` the extension delivers a `subagent-notification` (JSON content to the LLM, rendered card to the user) and the child shuts down gracefully.
- **Send/stop** — `agent_send` delivers a message to the child's stdin (queued while it runs, delivered after its current turn settles); `agent_stop` closes stdin for a graceful shutdown. Both work on a running agent.
- **Persistent idle** — with `persistent: true` the child stays resident after completion (idle, zero tokens). A later `agent_send` wakes it to continue the same context; `agent_stop` tears it down. The completion notification and widget row carry the `idle` marker, and the widget row keeps showing its `model · thinking` meta (`‖ @zoe — label (model · high)`).
- **Attach / review** — sub‑agent sessions live in `<agent dir>/subagent-sessions/` (see [Configuration](#configuration)). Find the session path in the main conversation and run `pi --session <path>` — or ask the LLM, the notification carries the path too.
- **Graceful turn limits (opt‑in)** — no hidden deadline: a sub‑agent runs until it finishes or is stopped unless you pass `timeoutMs`. No abrupt SIGTERM. No token limits — usage is reported on the notification card **and billed into the session's own totals**: the footer's cost, `/session`'s cost total and its per‑model breakdown. In other words the footer covers the tree's model calls, not just the top level's — and it climbs **while** a child runs (summed every 5s), so the jump at the end is at most the final few seconds rather than the whole run. Two things are deliberately not re-billed (summary/compaction usage, which carries no model identity, and a resumed session's history, which was counted where it ran — if that history cannot be read at resume, the run is billed nothing at all rather than counted twice); on session exit a still-running agent gets ~1.5s to report its last turn, and the exit waits at most ~2s for all of them. `PI_SUBAGENT_USAGE=off` turns the whole thing off (see [Environment variables](#environment-variables)), leaving the footer with the parent session's own spend.

## Nested sub‑agents

A child is a full pi instance, so it *can* spawn children of its own — but by default it does not: `PI_SUBAGENT_MAX_DEPTH` is `1`, which leaves the root as the only delegator. A child at the cap has no `agent_spawn` tool registered at all, so the cap is a missing capability rather than a refusal it has to discover.

Each level is its own process with its own context; depth multiplies startup time and token cost. When you want a tree, raise the cap deliberately (`PI_SUBAGENT_MAX_DEPTH=2` in the environment that launches pi).

The mechanism is a pure point-to-point deliverer: `agent_send` delivers to a direct child by its id (a short human name like `max`), or to `"@parent"` — and errors on anything else. Routing is the LLM's job: each agent addresses only the ids it was given, hop by hop (a grandchild reaching the root goes through its parent's LLM deciding to forward with `@parent`). Information disclosure is the only limit — a parent holds the ids of the agents it spawned; nobody knows ids they were never told.

## Costs & caveats

- **The totals cost session entries.** Every 5s cycle that finds new spend appends one `type:"usage"` row per model to *this* session (a 20-minute child ≈ 240 rows, ~100 KB), which is also why `/session` shows a partial amount before the child finishes. `PI_SUBAGENT_USAGE=off` restores the old behaviour exactly: no rows, no reads, no timer.
- **Headless children die with the host** (`pi -p`). The main process exits at the end of its reply; children are then torn down via stdin EOF — never orphaned. Since results arrive as notifications, `pi -p` cannot wait for them: the always‑alive TUI session is where a spawn's result can land.
- **One process per child.** Every spawn is the same kind of resident rpc child. Many children = many processes — spawn with care.
- **One‑shot results.** A result is delivered once; if the main session dies before delivery, the result survives in the session file (`pi --session <path>`). Agents still running when the session ends are recorded in the transcript, so a resumed session knows they are gone.
- **Send/stop need an addressable child.** `agent_send` and `agent_stop` target a live child — or, for `persistent` spawns, the resident idle child after completion. A non‑persistent child is gone once its completion notification fires; messaging or stopping it errors.

## Cleanup

When pi exits, sub‑agents (running or idle) get a graceful stdin‑EOF shutdown. Sessions stay on disk for attach/replay — nothing is killed, nothing deleted.
