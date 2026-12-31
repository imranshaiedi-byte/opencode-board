# opencode-board

Minimal, zero-dependency OpenCode v2 plugin providing a private Swarm board per session tree, pairwise cross-session DMs, and a native OpenCode Desktop (Rune) side panel.

## Tools
- `board_post({ text, label?, wake = false })` — post to this session tree's private Swarm board (`wake: true` silently wakes an idle coordinator for blockers/design calls).
- `board_read({ since_id?, limit = 30 })` — read recent entries from this session tree's Swarm board.
- `session_send({ to, text, steer = false })` — send a direct message to another session (`@session:ses_...`), delivered silently via `session.synthetic` (`queue` by default, `steer: true` to interrupt).

## How it works
- **Storage:** append-only JSONL files in `~/.local/state/opencode/boards/` — `<root-session-id>.jsonl` for each session tree's private Swarm board, and `dm--<root-a>--<root-b>.jsonl` for pairwise DMs.
- **Passive mid-task notices:** `tool.hook("execute.after")` checks the board file's stat stamp (zero reads when unchanged) and appends `[board: N new — call board_read(since_id: ...)]` to a running agent's next completed tool result when peers post.
- **Rune Desktop panel:** toggle via **Board** in the titlebar, `/board`, or `Mod+Shift+B`. Shows chat bubbles, a hierarchical `Swarm · N` agent jump menu, Archive/Refresh controls, and an automatic `Swarm | DMs` switcher whenever cross-session DMs exist.
- **Bundled `swarm` skill & context hook:** registers `skills/swarm/SKILL.md` when no local `swarm` skill is installed and injects brief board/DM usage rules via `session.hook("context")`.

## Install
```sh
opencode plugin add github:imranshaiedi-byte/opencode-board#main
```
Or add `"github:imranshaiedi-byte/opencode-board#main"` to `plugins` in `~/.config/opencode/opencode.json`.
