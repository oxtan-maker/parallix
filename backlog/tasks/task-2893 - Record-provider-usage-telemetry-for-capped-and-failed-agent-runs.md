---
id: TASK-2893
title: Record provider usage telemetry for capped and failed agent runs
status: backlog
assignee: []
created_date: '2026-12-07 07:42'
updated_date: '2026-12-07 07:42'
labels:
  - bug
  - agents
  - stats
dependencies: []
references:
  - src/application/execute-mission-service.ts
  - src/adapters/mission/execute-mission-adapters.ts
  - src/adapters/cli/commands/draft-execution.ts
  - src/adapters/agents/agent-launch-outcome.ts
  - src/adapters/agents/opencode.ts
  - src/adapters/agents/stage-telemetry.ts
  - docs/metric-contract.md
priority: high
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Rule: every agent run that consumed provider tokens must land in `usage_statistics`, including runs that ended in a usage-limit block, a non-zero exit, or an operator interruption. Per the metric contract, `null` means the provider did not report; it never means Parallix captured a report and then dropped it.

Observed 2026-12-06: five sessions on the `opencode/deepseek-v4.1-flash-free` route (task-2891 draft and execute, px-0090.06, task-2889, px-0092.01) consumed 633,010 input, 72,810 output, 57,126 reasoning, 29,710,178 cache-read and 57,457 cache-write tokens, per OpenCode's own session store. Parallix `usage_statistics` has zero opencode rows for that date. Three missions carry only blank stage-`default` rows with NULL tokens and no run_id (task-2890, px-0090.06, task-2891); two missions have no rows at all (task-2889, px-0092.01). Every one of those runs ended in the free-route usage-limit block or a stop. Usage-cap statistics, agent spend by stage and cost history therefore under-report every capped or interrupted run.

Root causes verified on main (472a7f08):

1. `src/adapters/cli/commands/draft-execution.ts`: a draft run with `result.error` or non-zero `status` exits before `recordDraftStatsFn`, so the captured draft telemetry is discarded.
2. `src/application/execute-mission-service.ts`: `launchAgent` throws when `launch.errored` or `exitStatus !== 0`; `recordLaunch` -> `recordLaunchTelemetry` (the only execute-stage telemetry writer, `src/adapters/mission/execute-mission-adapters.ts`) runs only on the success path, and `failedExecution` records nothing.
3. `src/adapters/agents/agent-launch-outcome.ts` `handleLimitHit`: a pinned agent's limit hit throws through `refuseFallbackWhenPinned`, discarding the result that carries telemetry; a non-pinned limit hit blocks and reselects, discarding the failed attempt's telemetry so only the successful fallback run is recorded.

The launcher boundary already keeps the data: `src/adapters/agents/opencode.ts` `processResult` -> `addOpencodeTelemetry` runs `opencode export <sessionId>` regardless of exit status. The recording seams drop it. The same class applies to every family and stage (draft, execute, review repair, recovery), not only the OpenCode free route.

Out of scope: usage-limit detection itself (TASK-2891) and which agents are eligible by default (TASK-2892).
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 A focused reproduction test fails on parent behavior and passes after the fix: a run that ends in a usage-limit block or non-zero exit writes a `usage_statistics` row carrying the launcher-captured telemetry (provider, model, tokens, cost, duration, run identity where the launcher has one).
- [ ] #2 A draft run that exits non-zero or fails to start records its draft-stage telemetry before the command exits.
- [ ] #3 A failed, capped or interrupted execute run records its active-stage telemetry through the execute recording seam; the failure path no longer discards telemetry captured by the launcher.
- [ ] #4 Limit-hit handling preserves per-attempt telemetry: a pinned refusal and a family reroute each keep the failed attempt's consumption attributed to its own agent and model instead of dropping it.
- [ ] #5 Blank stage-`default` rows written by launch recording carry the launch identity (run id and captured provider/model); a known launch never lands as an unattributed null row.
- [ ] #6 The metric contract's missing-data rules are preserved: rows stay null only when the provider reported nothing, and reported-but-dropped usage can no longer occur.
- [ ] #7 Focused contract checks cover success, limit-hit, non-zero-exit and interrupted outcomes per stage, in the owning suites; no new integration suite unless an owner boundary requires one.
<!-- AC:END -->



## Definition of Done
<!-- DOD:BEGIN -->
- [ ] #1 Verification gate ran and passed on the final tree with captured proof rather than an unverified claim
- [ ] #2 Lint and static analysis report clean on every changed file
- [ ] #3 No focused or unannotated skipped tests were introduced (no .only and no bare .skip)
- [ ] #4 Final checkpoint Goal Check table cites real evidence using file:line references and test names
- [ ] #5 Docs updated to reflect any workflow or user-facing behavior change
- [ ] #6 Bug-labeled missions include a red-to-green reproduction test that fails before the fix and passes after
<!-- DOD:END -->