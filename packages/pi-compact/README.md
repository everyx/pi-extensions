# pi-compact

[English](README.md) | [中文](README.zh.md)

Compact tool output for the pi TUI. Press `ctrl+alt+o` (or type
`/compact-mode`) and completed tool cards collapse out of the transcript
into a one-line-per-tool dock pinned above the editor.

## What changes when compact is on

| Tool state | In the transcript |
| --- | --- |
| Running | Visible, exactly as before (live output streams in the card) |
| Failed | Visible, exactly as before (error style, expand honored) |
| Completed successfully | Hidden at zero height — no blank lines left behind |

Successful completions reappear as single-line rows in the dock
(`pi-compact-dock` above the editor): the latest 5 tools, plus one muted
`… N earlier tool(s)` line when there are more. Each row is the tool name,
its command/path/query, and concise meta (duration, counts, channel).

Compact off restores the full transcript. Completed successes stay hidden
while compact is on even if you press `ctrl+o` — expand is for
running/failed cards and for pi-subagent's message cards (see below).

## Scope

- Recognized tools only: `read`, `bash`, `powershell`, `edit`, `write`,
  `grep`, `find`, `ls`, `web_search`, `web_fetch`, `read_doc`,
  `agent_spawn`, `agent_send`, `agent_stop`. Unknown and third-party tools
  are never touched.
- Subagent messages: completion notifications collapse to one line at
  every status, and child→parent messages collapse to one line too.
  Pressing `ctrl+o` (expanded) brings the full cards back for those.
- Default is **off**, reset on every session start (startup, reload, new,
  resume, fork). Nothing is persisted in settings or the session.
- TUI only. RPC/print/JSON modes see no side effects.

## Honest limits

- A result that contains image blocks: pi still renders those images in
  the transcript even when the tool row itself is hidden.
- Compact message cards keep one blank spacer line above them (pi's
  custom-message container always adds one).
- HTML export never loses results: exported pages always show the full
  cards.
- Results with images, and the residual spacer above, are pi framework
  behavior outside this extension's control.

## Toggle

- `ctrl+alt+o` — keyboard shortcut (not remappable via `keybindings.json`;
  pi only allows remapping a fixed set of built-in keybindings).
- `/compact-mode` — slash command. It is deliberately **not** `/compact`:
  that name belongs to pi's built-in context-compaction command.
