# Coordinator Checklist & Failure Playbook

## Pre-flight

- [ ] Task genuinely splits into 2+ independent workstreams; if not, work solo.
- [ ] `swarm-plan.json` written and `scripts/validate-plan.mjs` passes.
- [ ] Every worker has exclusive `owns` paths; no overlaps; shared files belong
      to `coordinatorOwns`.
- [ ] Shared interfaces/contracts frozen and written down (types, routes,
      function signatures, file layout).
- [ ] Worktree scratch artifacts (`artifacts/`) are used for plans/logs — never
      dirty the repo root.
- [ ] Every worker brief follows `references/worker-brief.md` with complete
      context, label, board protocol, and boundaries.
- [ ] Swarm board is clean (archive old entries from previous runs if needed).

## Launch & waves

- [ ] Launch every Wave 1 worker together in one turn — do not serialize.
- [ ] Start Wave 2+ as soon as its `dependsOn` workers finish.
- [ ] Workers must not spawn further subagents.
- [ ] Coordinator works only in its own ownership lane (or handles integration)
      while workers run; never duplicate delegated work.

## While workers run

- [ ] No polling loops; wait passively for worker results or the board's
      `[board escalation #N ...]` wakeup.
- [ ] On an escalation: read the board, decide, post
      `board_post({ label: "coordinator", text: "DECISION: ..." })`, then
      continue.
- [ ] On a `[board: N new ...]` notice during integration: read before editing
      shared files that a worker mentions or changed.
- [ ] Keep board posts high-signal; no chatter.

## Integration & verification

- [ ] Account for every launched worker: completed, failed, or needs retry.
- [ ] Confirm every worker respected ownership (inspect `git status` / diff).
- [ ] Reconcile shared files; resolve interface mismatches to the frozen
      contracts.
- [ ] Run relevant validation: tests, typecheck, lint, build, and a targeted
      smoke test of changed behavior.
- [ ] Check for leftovers: debug logs, hardcoded secrets, TODO stubs, unintended
      broad diffs.
- [ ] Write the final report using `references/final-report.md`
      (Done / Skipped / Risks + verification evidence).

## Failure playbook

| Situation | Recovery |
| --- | --- |
| Two workers claim overlapping writes | Stop the later edit, reassign the path to one owner, have the other send its patch/contract via board instead. |
| Worker hits a design blocker | Coordinator posts `DECISION:` on the board; worker reads with `board_read` and continues. If coordinator must be woken from idle, worker uses `wake: true`. |
| Worker goes quiet / stalls | Check its session outcome directly; re-brief a replacement with its exact `owns` lane and the board history. Do not launch parallel duplicates of unfinished work. |
| Contract changes mid-wave | Post the new `CONTRACT:` to the board; notify affected workers with `wake: true` if they must adapt before finishing. |
| Noisy or derailed worker | Tell it to stay within ownership and stop routine posts; only material updates/blockers. |
| Missing Swarm board tools | Run `scripts/install-board.sh` or `opencode plugin add github:imranshaiedi-byte/opencode-board#main`, then reload/re-run. |
| Need to coordinate with another session/tab (not this swarm) | Use a cross-session DM: `session_send({ to: "@session:<id>", text })`; read history in the Rune Board panel's **DMs** tab. |
| Integration conflicts | Coordinator owns resolution; rerun validation after fixing; report failures honestly. |
