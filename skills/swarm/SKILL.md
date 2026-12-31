---
name: Swarm
description: Execute tasks with maximum subagent orchestration and parallelization on OpenCode using a live private Swarm board.
---

# Swarm

If invoked without a task, ask what to swarm.

Optimize for maximum safe parallelization and clean orchestration.

1. **Triage.** Swarm only when a task splits into 2+ independent workstreams.
   If it is small or strictly sequential, do it directly.
2. **Decompose & freeze contracts.** Define shared interfaces and give each
   worker complete context, a concrete deliverable, and exclusive write
   ownership. The coordinator owns shared files and integration; workers must
   not spawn further subagents.
3. **Launch in parallel waves.** Spawn all ready subagents together in one turn
   using the subagent/task tool configured in this OpenCode setup. Start the
   next wave as dependencies clear.
4. **Coordinate live on the Swarm board.**
   - **Coordinator:** post kickoff context or frozen contracts with
     `board_post` when workers need a shared reference, work only on
     non-overlapping tasks (never poll), and resume blocked workers via the
     subagent tool with their `sessionID` (posting shared decisions to the
     board if siblings need them).
   - **Workers:** post concise high-signal updates (claims, contracts,
     discoveries, blockers) with `board_post`, and call `board_read` when a
     `[board: ...]` notice appears or before touching shared boundaries. If
     hard-blocked on a decision you cannot make, note it on the board if
     siblings are affected and end your turn reporting the blocker so the
     coordinator can decide and resume you.
5. **Integrate & verify.** Account for every worker, reconcile shared files,
   run relevant tests/checks, and report outcomes and failures clearly.
