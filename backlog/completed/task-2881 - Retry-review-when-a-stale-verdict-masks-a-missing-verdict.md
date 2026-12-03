---
id: TASK-2881
title: Retry review when a stale verdict masks a missing verdict
status: done
assignee: [codex]
created_date: '2026-12-01 14:53'
labels:
  - bug
  - harness
dependencies: []
priority: high
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
A previous approval in the same round can suppress reviewer recovery after a pre-review rebase. On PX-0068.04 (Forgejo PR #988), resuming round 4 rebased the mission from `bc58db51b` to `555a930bd`. Custom had approved `bc58db51b`. Its new run `review-custom-a1-mx4fxu7p` exited 0 without publishing a verdict for `555a930bd`. Claude recorded an approval for `555a930bd` and integration tests passed on that revision. The coordinator printed `completed · approved` for Custom, immediately stopped with `REVIEWER_NON_APPROVAL`, and never took the bounded retry or returned the completed round to POMDP.

Read the retained transition with `px history px-0068.04 show run:workflow-b19d120e-6306-4dca-b74e-76c57f325e76:stdout@1793234+171`. The later gate pass is at `stdout@2324395+48` on the same run. `px status px-0068.04` showed Claude approved and Custom outstanding for `555a930bd`. The saved Custom outcome still identifies `bc58db51b` in its publication reference.

`reviewLoopBindings` in `src/adapters/review/review-persistence.ts` matches saved reviewer outcomes by round, actor, publication completion and timestamp. The round start survives the rebase, so the reader consumes the earlier approval even though its publication names the previous revision. The retry sees a usable status and returns early. The parallel join then correctly finds no authoritative round approval on the new revision. `attributeReviewerRun` in `src/domain/reviewer-result.ts` also attaches a run by round and family, which linked the new Custom run ID to the old approval.

Reuse the existing persisted reviewer-output reader and bounded recovery from TASK-2827. Keep reviewer outcomes, their findings and run attribution tied to the revision they actually judged. Preserve historical evidence and the current approval rules. TASK-2824 covers a separate integration-repair resume path.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 A focused red-to-green regression exercises a same-round rebase with an older Custom approval, one current Claude approval, and a silent Custom exit. The old verdict and findings remain historical, and the new run ID is never attached to the older approval.
- [ ] #2 A reviewer exit without a usable verdict on the governed revision reaches the existing bounded retry. A fresh verdict closes the outstanding reviewer slot and hands the settled round back to POMDP. A repeated silent exit uses the existing exhaustion diagnostic and recovery command.
- [ ] #3 A completed verdict published for the governed revision remains reusable after interruption. Preserve valid same-revision run attribution, publication reconciliation and the required independent approvals.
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
