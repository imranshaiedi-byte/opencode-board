---
name: Swarm
description: Execute tasks with maximum subagent orchestration and parallelization.
---

# Swarm

If invoked without a task, ask what to swarm.

Optimize for maximum parallelization and clean orchestration.

1. **Decompose for concurrency.** Break the task into independent workstreams
   (research, implementation, tests, docs, verification) and never serialize
   work that can run in parallel.
2. **Orchestrate in waves.** Launch every ready subagent together in a single
   turn, and start the next wave as soon as its dependencies clear.
3. **Freeze contracts & ownership upfront.** Give each worker complete context,
   shared interface contracts, a concrete deliverable, and exclusive write
   ownership. The coordinator owns shared files and integration; workers must
   not spawn further subagents.
4. **Stay productive without polling.** While workers run, handle
   non-overlapping work (or wait passively for results). Never poll or duplicate
   delegated work.
5. **Integrate and verify.** Account for every worker's output, reconcile shared
   files, run relevant checks/tests, and report outcomes and failures clearly.

Normal permissions and safety rules still apply. If a task is genuinely
indivisible, do it directly instead of inventing busywork.

## Board coordination

Use the private Swarm board (`board_post` / `board_read`) to coordinate
mid-flight instead of waiting until workers finish:

- **Coordinator:** post the kickoff plan or frozen contracts with `board_post`
  when workers need a shared reference, and reply on the board whenever a
  `[board escalation #N]` wakeup arrives.
- **Workers:** post concise updates only when they help siblings or the
  coordinator (interface contracts, discoveries, blockers). Call `board_read`
  whenever a `[board: ...]` notice appears or before touching shared boundaries.
- **Escalations:** keep routine posts quiet (`wake: false`). Pass `wake: true`
  only for blockers or design calls that need the coordinator to step in now.
