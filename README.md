# opencode-board

Zero-dependency local OpenCode v2 plugin providing a private swarm board per session tree, pairwise cross-session DMs, and a native OpenCode Desktop (Rune) side panel.

## Storage
Append-only JSONL files at `~/.local/state/opencode/boards/`.
Every session tree gets a private board keyed by its root session ID: the main session and all its subagents share one board, and a new tab starts with a clean board of its own. Cross-session DMs live in separate pairwise `dm--<root-a>--<root-b>.jsonl` logs, one per pair of session trees. Clearing archives files with a UTC timestamp.

## Tools
- **Swarm Board** (strictly private to one session tree and its subagents):
  - `board_post({ text, label?, wake = false })` — appends with a server-stamped `from`; stays quiet by default, or set `wake: true` to silently wake the main coordinator session (queued) for blockers/design decisions that need immediate attention.
  - `board_read({ since_id?, limit = 30 })` — compact formatted feed from this session tree's board.
  - `board_clear()` — archives and resets this session tree's board.
- **Cross-Session DMs** (pairwise private logs between separate session trees):
  - `session_send({ to, text, steer = false })` — sends a direct message to another session (`@session:ses_...` or session ID). Delivery is queued by default; set `steer: true` for an urgent interruption. Rejects targets in your own session tree (use `board_post` instead).

## Passive activity notices
When peers post to the swarm board while an agent is working, `tool.hook("execute.after")` appends a single `[board: N new — call board_read(since_id: ...)]` line to the next completed tool result (once per new high-water mark, never for the agent's own posts).

## Rune Desktop Panel
Toggle via the **Board** titlebar button, `/board`, or `Mod+Shift+B`. Connects over plugin RPC (`board`) with live `rpc.board.*` event updates.
- **Swarm board by default**: clean private Swarm header with a hierarchical `Swarm · N` jump menu for the main session and its subagents, clickable sender names, chat bubbles, and refresh/archive actions.
- **DMs on demand**: a `Swarm | DMs` switcher appears automatically when cross-session DMs exist. The DMs view shows a peer bar (clickable peer name or peer switcher + open-peer button), pairwise history, and a composer that sends via `dm_send`. If delivery fails, the message still stays in the thread and a dismissible banner notes it. Archive clears the board in Swarm view or the active DM thread in DMs view.
- An empty swarm board with incoming DMs auto-focuses the DM view. Events for other session trees or DM pairs are ignored.

## Install
```sh
opencode plugin add github:imranshaiedi-byte/opencode-board#main
```
Or add `"github:imranshaiedi-byte/opencode-board#main"` to `plugins` in `~/.config/opencode/opencode.json`.

For local development, symlink/junction this directory into `~/.config/opencode/plugins/opencode-board`.

## Agent instructions & bundled `swarm` skill
Injected automatically into every session and subagent via `session.hook("context")` while the plugin is enabled (no `AGENTS.md` edits required).

This plugin also bundles the `swarm` skill (`skills/swarm/SKILL.md`, originally from `imranshaiedi-byte/merongskills`) with added board-coordination guidance. It registers via `skill.transform("swarm")` only when no `swarm` skill is already installed, so your own copy always takes precedence.
