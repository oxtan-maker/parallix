---
id: TASK-2877
title: Replay integration test verdicts and honor POMDP repair actions
status: backlog
assignee: []
created_date: '2026-11-28 07:45'
labels:
  - bug
dependencies: []
priority: high
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
During `px integrate px-0082.01` on 2026-11-28, policy-directed review ran the integration plan four times on `2844e48e4`. The first three runs recorded failed whole-run verdicts after `integration-ci` exceeded a case CPU budget. Decision records 109993, 110063, 110149, and 110194 each selected `tests` with a predicted test pass probability of 0.50. Retained transcript references for the second and third failures are `run:workflow-4de974e1-51f3-415e-bac0-2f2c1baf4b5d:stdout@4156258+55` and `run:workflow-4de974e1-51f3-415e-bac0-2f2c1baf4b5d:stdout@6357122+55`. The fourth run passed all 11 gates on the same revision, including the quality gate, and produced a passing receipt. The failure mechanism in this report is workflow routing.

The policy history reader in `src/application/verification-policy/history-adapter.ts` uses a snapshot of current gate evidence and does not replay the settled verdict for each test run (recorded in `verification.review-start-outcome`). The latest whole-run verdict should remain current for gate status and landing. The policy needs one observation for each distinct completed integration run on that change so it can account for flaky tests. A read-only replay with the pinned time policy selected `tests` after one failed run and `repair-tests` after the second. Keep case-level output in repair and review context.

In `src/application/review-loop/policy-action.ts`, an approved round dispatches both `tests` and `repair-tests` through the tests runner. Dispatch a selected repair from retained failure evidence without launching a fresh gate run to trigger it. Preserve the existing shared implementer pass for outstanding test, agent, and human findings and return to the POMDP for the next check. The gate executor reports outcomes and the POMDP decides whether to retry or repair.

Use focused red-to-green cases in the existing verification policy history and review-loop action suites. TASK-2874 covers verdict ordering after a completed repair. This report covers repeated test verdicts before repair and dispatch of the selected repair action.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 Replay each distinct settled integration run exactly once as a binary observation for its change, in run order. Cancelled and incomplete runs contribute no verdict. The latest applicable verdict remains current for status and landing.
- [ ] #2 A focused replay of the px-0082.01 sequence with the pinned policy selects tests after the first failure and repair-tests after the second. A later pass on the same change can become the current verdict when the policy has selected a rerun.
- [ ] #3 Dispatch tests and repair-tests separately. A selected repair consumes retained failure context and can join outstanding agent and human findings in one implementer pass. A test rerun or another repair starts only when the POMDP selects it.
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
