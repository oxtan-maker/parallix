---
id: TASK-2880
title: Preserve gate identity when review resumes retained repairs
status: done
assignee: [codex]
created_date: '2026-11-30 15:19'
labels:
  - bug
dependencies: []
priority: high
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
On PX-0078.01 (Forgejo PR #963), `px review` in round 6 reran a repair gate successfully, then exited 1 with `could not settle retained repair CP-7`. See `px history px-0078.01 show run:workflow-1e32c6a2-0bc1-4e06-b02b-7326511f4a2c:stdout@1429740+284`. The same run shows a passing lifecycle receipt on CP-9 explicitly covering CP-7 at `run:workflow-1e32c6a2-0bc1-4e06-b02b-7326511f4a2c:stdout@686750+2050`. Mission version 423 instead has a passing covered integration-ci receipt on CP-9 covering CP-8.

CP-7 (`workflow`, `npm run test:lifecycle`) and CP-8 (`integration-ci`, `PARALLIX_TEST_COVERAGE=1 npm run test:integration:ci:prebuilt`) belong to the same integration incident and have different gate keys. `resumeRetainedRepair` selects an outstanding checkpoint but passes only its incident ID and command into rebound. The single-checkpoint rebound lookup and open omit the gate key, so `priorRepairCheckpoint` resolves the shared keyless CP-9. Reopening CP-9 for either command invalidates its receipt for the other command. Review entry can revisit the earlier checkpoint and stop even when both commands pass.

A replay of the persisted checkpoints through `RepairCheckpointService` on `main` (4f4c56a88) reproduced CP-7 selection, CP-9 reopening and loss of CP-8 coverage without writing operator state. Using CP-7's `workflow` gate key let the same service find CP-7's recorded evidence and certify CP-7 with a stubbed successful exact execution. CP-9 stayed intact and CP-8 remained covered.

Preserve the selected checkpoint's gate and occurrence identity through retained-review resume, recorded-evidence lookup, and exact certification. Reuse the existing checkpoint and verifier owners in `src/application/review-loop/retained-repair.ts`, `src/application/rebound-checkpoints.ts`, and `src/application/repair-checkpoint-service.ts`. Keep existing exact-execution, authority and legacy keyless checks. Related work includes PX-0063, TASK-2857 and TASK-2802. TASK-2878 covers the later handoff from a completed repair back to review.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 Extend the existing review gate repair contract with a red-to-green case for two gate-keyed checkpoints under one incident plus a verified keyless checkpoint covering one of them. Resuming the other gate certifies its own checkpoint and preserves the existing receipt and coverage across reload.
- [ ] #2 Two outstanding gates under one incident settle independently. A failed or mismatched rerun leaves its own repair outstanding without dropping the other gate's proof. A genuine legacy keyless repair still resumes.
- [ ] #3 Exercise `px review` with disposable state and stubbed agents or gates. After the exact checks pass, review reaches its normal next action without alternating repairs, changing configured gates, or consuming a redundant implementer attempt for already-recorded evidence.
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
