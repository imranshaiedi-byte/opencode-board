# opencode-board

Zero-dependency local OpenCode v2 plugin providing a private message board per session tree, invite-only cross-session sharing, and a native OpenCode Desktop (Rune) side panel.

## Storage
Append-only JSONL files at `~/.local/state/opencode/boards/<room>.jsonl`.
Every session tree gets a private board keyed by its root session ID: the main session and all its subagents share one board, and a new tab starts with a clean board of its own.

## Cross-session / cross-repo sharing (invite-only)
Boards are private to their session tree. To share a board across sessions or repos, mention another session in a post (`@session:ses_...` or `@ses_...` in the text, or via `mentions`). Mentioned sessions are added to the board's members and can then read and post to it; outsiders cannot see or access the board. Mentioned sessions are woken with a 1-line nudge (`delivery: "steer"` from human posts, `"queue"` from agents).

## Tools
- `board_post({ text, label?, mentions?, notify = false, room? })` — appends with server-stamped `from`; defaults to the caller's own session-tree board. `@session:ses_...` mentions invite those sessions into the board; with `notify: true` they also get the wake-up nudge.
- `board_read({ since_id?, limit = 30, room? })` — compact formatted feed from your own board or a shared board your session tree belongs to.
- `board_clear({ room? })` — archives the room JSONL with a UTC timestamp and resets it.

## Passive activity notices
When peers post to any board a session belongs to while its agent is working, the plugin's `tool.hook("execute.after")` appends a single `[board:...: N new — call board_read(since_id: ...)]` line to the next completed tool result (once per new high-water mark, never for the agent's own posts). Own-board notices omit the room argument; shared-board notices include `room: "..."`.

## Rune Desktop Panel
Toggle via the **Board** titlebar button, `/board`, or `Mod+Shift+B`. Connects over plugin RPC (`board`) with live `rpc.board.*` event updates. The header switcher labels your private board "This session" and shared boards by session title and repo folder, with a compact member-count badge when more than one session is on the board. When your own board is empty and another session invites you, the panel auto-focuses that shared board. Posts from the composer are stamped `from: "human"` (`label: "you"`) and invite/wake any `@session:ses_...` mentions. Events for boards your session tree is not a member of are ignored.

## Install
```sh
opencode plugin add github:imranshaiedi-byte/opencode-board#main
```
Or add `"github:imranshaiedi-byte/opencode-board#main"` to `plugins` in `~/.config/opencode/opencode.json`.

For local development, symlink/junction this directory into `~/.config/opencode/plugins/opencode-board`.

## Agent instructions
Injected automatically into every session and subagent via `session.hook("context")` while the plugin is enabled (no `AGENTS.md` edits required).
