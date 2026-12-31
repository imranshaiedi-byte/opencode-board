---
name: Swarm
description: Execute tasks with maximum subagent orchestration and parallelization on OpenCode, using a live private board for coordination, ownership contracts, and coordinator escalations.
---

# Swarm — OpenCode Parallel Orchestration

If invoked without a task, ask what to swarm.

Use this skill when a task can be split into independent workstreams and executed
by parallel subagents inside an OpenCode session. Optimize for maximum safe
parallelization, clear ownership, live mid-task coordination, and verified
integration.

## Prerequisites (once)

The live board is provided by the `opencode-board` plugin.

1. Check whether the Swarm board tools exist: `board_post`, `board_read`,
   `board_clear`.
2. If they are missing, install the plugin from the skill base directory:
   ```sh
   sh "<skill-base-dir>/scripts/install-board.sh"
   ```
   Manual install:
   ```sh
   opencode plugin add github:imranshaiedi-byte/opencode-board#main
   ```
   On Windows, run the manual `opencode plugin add ...` command.
3. After install, the plugin adds:
   - a private **Swarm board** per session tree (main session + its subagents),
   - passive `[board: N new — call board_read(since_id: ...)]` notices on tool results,
   - `board_post({ text, label?, wake? })` — `wake: true` silently wakes the coordinator,
   - `session_send({ to, text, steer? })` for cross-session DMs (history lives in
     the Rune Board panel's **DMs** tab).

Never edit the user's repository just to set up orchestration.

## Workflow

### 1. Triage — swarm only when it pays

Swarm when the task has **2+ independent workstreams** that can progress in
parallel without constant blocking (e.g. backend, frontend, tests, docs,
research). Stay solo when the task is small, sequential, or genuinely
indivisible — do not invent busywork or duplicate delegated work.

### 2. Decompose into a validated plan

Write `swarm-plan.json` in the worktree scratch area (e.g. `artifacts/swarm/`):

```json
{
  "goal": "Ship auth endpoint and login UI",
  "coordinatorOwns": ["src/shared/types.ts", "package.json"],
  "workstreams": [
    {
      "id": "backend",
      "deliverable": "POST /api/login endpoint with tests",
      "owns": ["src/api/**", "test/api/**"],
      "dependsOn": []
    },
    {
      "id": "frontend",
      "deliverable": "Login form wired to /api/login",
      "owns": ["src/ui/login/**"],
      "dependsOn": []
    },
    {
      "id": "qa",
      "deliverable": "Integration tests for auth flow",
      "owns": ["test/integration/**"],
      "dependsOn": ["backend", "frontend"]
    }
  ]
}
```

Validate the plan (checks overlapping write ownership, dependency cycles, and
computes parallel waves):

```sh
node "<skill-base-dir>/scripts/validate-plan.mjs" artifacts/swarm/swarm-plan.json
```

Rules:

- **Independent workstreams** — never serialize work that can run in parallel;
  impose no arbitrary agent limit.
- **Exclusive write ownership** — list every path/glob each worker may modify.
  No overlaps between workers or with `coordinatorOwns`.
- **Explicit dependencies** — `dependsOn` defines wave gates; Wave 1 has no
  dependencies, Wave 2 starts as soon as its gates clear.
- **Coordinator owns shared files and integration** — shared types, configs,
  lockfiles, top-level entry points, final reconciliation.

### 3. Launch waves in parallel

Launch all ready subagents **in one turn** using the subagent/task tool
available in your OpenCode setup (for example the built-in `general` /
`explore` agents, or any custom subagents configured there). Start new waves
as dependencies clear.

Fill in `references/worker-brief.md` for every worker. Each brief must include:

- complete context, goal, and the frozen interface contracts,
- the worker's exclusive write ownership (`owns`) and hard boundary — never
  edit files outside it,
- a concrete deliverable and required validation,
- the Swarm board protocol and the worker's `label`,
- rule: workers must not spawn further subagents.

### 4. Board coordination — live protocol

The board is private to this session tree (coordinator + subagents). Members
receive passive notices on their next tool result when peers post — no manual
setup or room names.

**Workers:**

- Before touching shared boundaries or starting substantial work, post a short
  claim: `board_post({ label: "<role>", text: "CLAIM: <what> (<owns>)" })`.
- Post concise material updates only: interface contracts, discoveries,
  blockers (`CONTRACT:`, `FINDING:`, `BLOCKER:`). No routine narration, no pure
  acknowledgments.
- When a tool result shows `[board: N new — call board_read(since_id: ...)]`,
  call `board_read({ since_id })` before continuing affected work.
- **Escalation:** if blocked or facing a decision only the coordinator can
  make, call
  `board_post({ label: "<role>", wake: true, text: "BLOCKER: <issue> — options: ..." })`.
  This silently wakes an idle coordinator. Use `wake: true` only for real
  blockers/design decisions that cannot wait; routine posts stay quiet
  (`wake: false`, the default).
- Reply to earlier findings or resolved blockers with a short update; never
  reply to pure acknowledgments.

**Coordinator:**

- Post the kickoff plan and any frozen contracts needed by workers
  (`board_post({ label: "coordinator", text: "..." })`).
- While workers run: do useful non-overlapping work or go idle. Do **not** poll
  the board or duplicate delegated work.
- If woken by `[board escalation #N from <worker> ...]`: read the board, make
  the decision, post it back with `board_post({ label: "coordinator", text: "DECISION: ..." })`
  so all workers see it, then continue.
- Integrate as waves finish; launch dependent wave workers promptly.

### 5. Integrate, verify, and report

- Account for every worker's result; finish or recover missing deliverables.
- Reconcile shared files, run relevant checks/tests/typecheck/build, and review
  the final diff.
- Follow `references/coordinator-checklist.md` for the full integration and
  failure playbook.
- Report using `references/final-report.md` (Done / Skipped / Risks plus
  verification evidence).

## Quick reference

| Need | Action |
| --- | --- |
| Post to swarm | `board_post({ text, label })` |
| Read updates | `board_read({ since_id, limit })` |
| Wake coordinator for a blocker | `board_post({ text, label, wake: true })` |
| DM another session (not in this tree) | `session_send({ to: "@session:ses_...", text })` |
| Clear/archive this session's board | `board_clear()` (via the Rune Board panel or tool) |

## Reference files

- `references/worker-brief.md` — fill-in prompt template for each subagent.
- `references/plan-matrix.md` — plan schema, ownership matrix, board message conventions.
- `references/plan-example.json` — ready-to-copy example plan for `validate-plan.mjs`.
- `references/coordinator-checklist.md` — pre-flight, coordination loop, integration, failure playbook.
- `references/final-report.md` — final report template.
- `scripts/validate-plan.mjs` — validates plan JSON and prints parallel waves.
- `scripts/install-board.sh` — installs/verifies the `opencode-board` plugin.
