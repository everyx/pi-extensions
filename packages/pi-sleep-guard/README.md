# pi-sleep-guard

[English](README.md) | [中文](README.zh.md)

Keeps the machine awake while pi agents are running — by default releases the moment every turn settles; with the opt-in multiplexer session hold it stays held for the whole interactive TUI session, and `/sleep-guard on` holds it manually on demand in any interactive TUI session.

## How it works

Install globally (`~/.pi/agent/extensions` or as a pi package) and every pi
process — your main session and each `pi --mode rpc` sub-agent child — runs
its own guard. By default, each process holds a platform sleep inhibitor
exactly while its own agent is running:

| Platform | Holder |
| --- | --- |
| macOS | `caffeinate -i -w <pid>` (`-d` with `PI_SLEEP_GUARD_DISPLAY=1`) |
| Linux | `systemd-inhibit --what=sleep:idle` (no display axis on this platform) |
| Windows | PowerShell + `SetThreadExecutionState` (`ES_DISPLAY_REQUIRED` optional) |

Sleep inhibitors are OR-semantics at the OS level: any single holder keeps the
machine awake, so main agent and sub-agents need no coordination whatsoever.
Every holder watches its parent pid and self-terminates if the pi process
dies — a crash can never leave an orphan blocking sleep.

## Guarantees

- **Main agent (default)**: held from `agent_start` to `agent_settled`
  (covers tool execution and queued continuations between turns).
- **Sub-agents that are `pi --mode rpc` processes** (including
  [@everyx/pi-subagent](https://github.com/everyx/pi-extensions), foreground,
  background, persistent): each child holds its own lock while running by
  default.
- **Opt-in multiplexer session hold**: interactive TUI sessions inside a
  recognized multiplexer can stay held from `session_start` to
  `session_shutdown`, including idle time; see below.
- **Manual opt-in (`/sleep-guard on`)**: any interactive TUI session can be
  pinned awake on demand until `/sleep-guard off`, `/reload`, or exit;
  see below.
- Other background-agent implementations: not promised. If they run as pi RPC
  children they are covered for free; otherwise only main-agent protection applies.

## Honest limits

- User-initiated sleep (lid close, power button, sleep menu) overrides any
  inhibitor on all three platforms — by OS design.
- On systems without the platform backend (e.g. Linux without systemd), you get
  a one-time warning; agents keep working, sleep simply isn't blocked.

## Config

- `PI_SLEEP_GUARD_DISPLAY=1` — also block display off (default: system sleep
  only, the screen may blank normally).
- `PI_SLEEP_GUARD_MUX_HOLD=1` — opt-in multiplexer session hold for an
  interactive TUI session (default: off).

## Manual hold (`/sleep-guard`, TUI only)

No environment setup needed — in any interactive TUI session:

```
/sleep-guard on       # pin this session awake
/sleep-guard           # same as: /sleep-guard status
/sleep-guard status
/sleep-guard off      # release the manual hold
```

Every command acknowledges with the honest post-action state, e.g.
`pi-sleep-guard: manual ON — held: manual (blocker active)`,
`pi-sleep-guard: manual OFF — idle`, or just the state for `status`.
Reasons are listed in fixed `manual · session · agent` order, and the
blocker is reported `active`/`inactive` as it actually is (a failed spawn
can leave reasons held with no live blocker — then `on` honestly replies
`manual requested — held: manual (blocker inactive)` instead of claiming ON).

Precedence semantics — the manual command wins over the env session hold,
and never touches the agent:

| Command | Effect |
| --- | --- |
| `on` | acquire `manual`, then release `session` (manual replaces the env session hold; acquiring first avoids holder kill/restart churn) |
| `off` | release `manual`, then release `session` (also overrides the env session hold; a running agent keeps holding until `agent_settled`) |
| `status` / no argument | report only; no mutation |

Anything else (`toggle`, unknown words, more than one word) prints a usage
warning. The command is TUI-only: in RPC/print/JSON sessions it is a no-op
with a warning, checked before the argument is even parsed.

The manual hold is session-scoped — nothing is persisted to settings or
environment. `/reload` (and new/resume/fork, which build a fresh instance)
resets it and returns to the env baseline: with
`PI_SLEEP_GUARD_MUX_HOLD=1` in a recognized multiplexer the `session` hold
is reacquired on the fresh `session_start`. A forgotten manual hold pins
the machine awake until `/sleep-guard off` or pi exits; the holder child
still watches pi's pid and dies with it, so a crash never orphans a blocker.

## Multiplexer session hold (opt-in)

Useful when pi runs in a tmux/screen/Zellij session on a desktop, goes idle,
and you reconnect over SSH later and attach to it: the default guard would
release when the current turn settles, letting the machine sleep before you
return. With `PI_SLEEP_GUARD_MUX_HOLD=1`, the whole interactive pi session
holds the inhibitor instead.

All of these must hold:

- `PI_SLEEP_GUARD_MUX_HOLD` is exactly `1`. It is read once when the extension
  loads; `/reload` constructs a fresh instance and re-reads it.
- A recognized multiplexer marker has a non-empty value after trimming:
  `TMUX`, `STY`, `ZELLIJ_SESSION_NAME`, or `ZELLIJ` (`ZELLIJ=0` inside a
  session counts). Outside a multiplexer the variable is silently inert.
- The pi session is an interactive TUI (`mode === "tui"`). RPC, print, and JSON
  modes — including `pi --mode rpc` sub-agent children — keep the default
  agent-only hold.

Lifecycle: the session reason is acquired on `session_start` and released on
`session_shutdown`. `agent_settled` releases only the agent reason, so the
session reason keeps the holder alive across idle periods; `session_shutdown`
releases `session`, then `agent`, then `manual`. Default behavior without
the variable is unchanged.

Honest boundaries:

- A forgotten or abandoned multiplexer session keeps the machine awake until
  pi exits or is killed. The holder child still watches pi's pid and exits if
  pi dies.
- The same applies to a forgotten `/sleep-guard on`: it pins the machine
  awake until `/sleep-guard off`, `/reload`, or exit.
- User-initiated sleep (lid close, power button, sleep menu) still wins on all
  platforms.
- This does not keep SSH connections, the network, or remote services alive;
  it only blocks local system sleep.
- On Linux the holder uses `systemd-inhibit --what=sleep:idle`; as with the
  existing holder, `sleep:idle` may also block screen blanking.
