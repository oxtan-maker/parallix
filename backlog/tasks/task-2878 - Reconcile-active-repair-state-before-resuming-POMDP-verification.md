---
id: TASK-2878
title: Reconcile active repair state before resuming POMDP verification
status: backlog
assignee: []
created_date: '2026-11-28 08:43'
labels:
  - bug
dependencies: []
priority: high
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
During `px review px-0082.02`, covered `integration-ci` failed and the review workflow ended with `Loop bookkeeping cannot approve the Mission while it is active; record the reviewer decision through the review workflow` for round 2. `px status px-0082.02` showed an active Mission with round 2 still projected as approved. Round 2 judged `69b427e0f`. The repair branch later moved to `4d27519fa`. The retained failure is at `run:workflow-f111177b-ec99-472c-a0c8-f9e0f5357dfe:stdout@13954318+54`. The gate failure triggered the sequence. The exact caller of the rejected write remains to be reproduced.

An integration-gate rebound can move the Mission to `active` and retain the same review round and decision (`src/domain/mission-workflow.ts`, `reboundReview` and `reboundMission`). A verified repair that changes the patch can open an awaiting-review round while the Mission remains active until review preparation admits it. The review loop can still hold its earlier `approved` snapshot. Its round-number checks miss a lane or repair-state change within the same round. Replay the failed or exhausted rebound and the verified changed-revision continuation in the existing review-loop contract suite. Trace the action dispatch and bookkeeping edges against the persisted Mission, current round, revision and repair outcome.

Keep POMDP as the scheduling owner and use the existing lifecycle authority to admit each action. TASK-2877 covers test-verdict replay and dispatch of `repair-tests`. This bug concerns the lifecycle handoff after a repair has already taken ownership.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 A focused regression reproduces the approval → red tests → active same-round repair → failed or exhausted repair → resume sequence on the parent. With the fix, the workflow reports a typed repair outcome, preserves the original gate failure and leaves the repair state resumable.
- [ ] #2 A verified repair that changes the patch rejoins POMDP using the persisted state. The selected review or tests action starts once, through its existing lifecycle admission, on the correct round and revision. The earlier approval cannot approve the repaired revision.
- [ ] #3 Pause or retry during the handoff and verify that stale loop state cannot write approval or dispatch a duplicate repair, review or tests action.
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
