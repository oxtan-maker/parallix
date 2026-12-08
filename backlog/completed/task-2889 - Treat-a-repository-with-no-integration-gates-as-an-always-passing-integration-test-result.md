---
id: TASK-2889
title: >-
  Treat a repository with no integration gates as an always-passing integration
  test result
status: done
assignee: [custom]
created_date: '2026-12-06 11:22'
updated_date: '2026-12-06 11:23'
labels:
  - integration
  - pomdp
dependencies: []
references:
  - src/application/integrate/tests-action.ts
priority: high
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Today an unconfigured gate set (adapters.gates absent or empty) ends integration with a human handoff 'gate-evidence-unavailable' (src/application/integrate/tests-action.ts settle(): 'No integration gates were configured'), surfaced to the reviewer as CONCURRENT_TESTS_GATE_EVIDENCE_UNAVAILABLE. A repository with no gates, for example a docs-only project like workz, therefore stalls every task after an approved review and the web UI offers 'resume review'. Make the no-gates case an explicit, recorded pass so that the POMDP, the integration pipeline, review-before-integration, the web projection and metrics all see integration tests as passing, not as missing evidence. Found while diagnosing workz task-2; workz currently works around it with a placeholder 'true' gate.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 A repository with no configured integration gates completes the tests action with a completed pass verdict and recorded evidence that states 'no gates configured', not a human handoff.
- [ ] #2 The POMDP observation and the integration receipt treat that run as a passing integration test result on the tested head, with no special-case stall and no gate-evidence-unavailable state.
- [ ] #3 Web projection, CLI status and run metrics show the run as passed with a visible 'no gates configured' note, so a silent pass is distinguishable from a real gate pass.
- [ ] #4 No new flag or config option is introduced and none is consulted for this case: gates configured means they run and must pass; gates not configured means integration tests pass. The existing requirePreIntegration setting is removed if it would create a second mode for the empty set.
- [ ] #5 Unit and integration tests cover: no gates passes and is recorded as a pass with a 'no gates configured' note; gates configured but failing still blocks; gates configured and passing passes.
<!-- AC:END -->



## Implementation Plan

<!-- SECTION:PLAN:BEGIN -->
1. Read settle() and passingIntegrationReceiptApplies in tests-action.ts and the POMDP integration observation code. 2. Decide the pass representation (empty-outcomes receipt vs synthetic gate) and keep completeCurrentTestsPass consistent. 3. Implement, then update projection and metrics. 4. Add tests, then remove the workz placeholder gate.
<!-- SECTION:PLAN:END -->

## Definition of Done
<!-- DOD:BEGIN -->
- [ ] #1 Verification gate ran and passed on the final tree with captured proof rather than an unverified claim
- [ ] #2 Lint and static analysis report clean on every changed file
- [ ] #3 No focused or unannotated skipped tests were introduced (no .only and no bare .skip)
- [ ] #4 Final checkpoint Goal Check table cites real evidence using file:line references and test names
- [ ] #5 Docs updated to reflect any workflow or user-facing behavior change
- [ ] #6 Bug-labeled missions include a red-to-green reproduction test that fails before the fix and passes after
<!-- DOD:END -->
