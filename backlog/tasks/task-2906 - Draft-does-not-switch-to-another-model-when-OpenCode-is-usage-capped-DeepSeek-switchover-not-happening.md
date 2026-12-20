---
id: TASK-2906
title: >-
  Draft does not switch to another model when OpenCode is usage-capped (DeepSeek
  switchover not happening)
status: backlog
assignee: []
created_date: '2026-12-20 12:13'
labels:
  - bug
  - draft
  - opencode
dependencies: []
priority: high
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Observed while working the draft test-refactoring follow-up (December 2026 draft stops). The README and use cases (UC-2) say a draft whose agent is unavailable or usage-capped must switch to another eligible model/family. When OpenCode (custom family) is usage-capped, the draft does not move on to the DeepSeek route or another family as expected, and the draft stops instead (some of the seven later draft:create stops after Dec 4 were aborts for an unavailable model and a rejected OpenCode flag).

Starting points: TASK-2891 (block an OpenCode free route when its usage limit is hit until reset), TASK-2841 / TASK-2868 (codex usage-limit reroute), src/adapters/agents/opencode.ts, src/adapters/agents/launcher-selection.ts, src/adapters/agents/agent-config.ts (deepinfra DeepSeek route), draft rotation in src/adapters/cli/commands/draft-execution.ts.

Checked and not the cause: every flag the launcher emits (run --auto --format json -m -s --continue) is accepted by installed opencode v2.4.4, and the --format json feature detect passes.

Out of scope for the draft test mission; found there. Reproduce first with a scripted draft where the OpenCode launch reports a usage cap, then fix the switchover and keep the regression in the draft recovery journey (fallback script) rather than a new suite.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 A draft whose OpenCode route reports a usage cap switches to the next eligible model or family and completes on the same mission
- [ ] #2 The capped route stays blocked until its reset and is not retried by the same draft
- [ ] #3 A scripted draft-recovery journey fails on the parent for the original reason and passes with the fix
- [ ] #4 If every eligible route is capped the draft stops with a usable next action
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
