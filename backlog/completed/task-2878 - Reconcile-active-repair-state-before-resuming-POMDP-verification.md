---
id: TASK-2878
title: Resume review through the existing lifecycle after repair completion
status: done
assignee: [codex]
created_date: '2026-11-28 08:43'
updated_date: '2026-11-28 08:46'
labels:
  - bug
dependencies: []
priority: high
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
A Mission belongs in `active` while an implementer repairs it. Once the implementer completes the repair and records the resulting candidate, the workflow must leave `active` through the normal review handoff and return to POMDP. The next review and tests determine whether the repair worked. Repair completion supplies a candidate for verification. A passing post-repair verdict is not a prerequisite for that handoff.

The incident that prompted this report was `px review px-0082.02`. After covered `integration-ci` failed, the workflow reported `Loop bookkeeping cannot approve the Mission while it is active; record the reviewer decision through the review workflow` for round 2. The retained output is at `run:workflow-f111177b-ec99-472c-a0c8-f9e0f5357dfe:stdout@13954318+54`. Round 2 judged `69b427e0f`, and the repair branch later moved to `4d27519fa`. Use this evidence to guide a focused replay where the implementer has completed the repair and the candidate still awaits evaluation. The incident alone leaves completion of the automatic repair and the exact caller of the rejected write unconfirmed.

Reuse the existing repair completion and review-loop continuation, including `continuesReviewPreparation`, `prepareStart`, `reviewPreparationNeeded`, and the `submit-for-review` lifecycle authority. Keep POMDP as the sole owner of the next review or tests action. Preserve existing review-preparation and admission checks. Do not add a parallel repair, review-entry, approval, or scheduling path. TASK-2877 covers verdict replay and dispatch of `repair-tests`. This ticket starts at the handoff from the completed implementer action back to review.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 A focused red-to-green regression in the existing review-loop contract starts with a completed implementer repair and a recorded changed candidate whose post-repair verdicts are still pending. The fixed workflow leaves active through the existing review preparation and lifecycle handoff.
- [ ] #2 POMDP continues from the persisted round and repaired revision. The selected review or tests action starts once through its existing owner and supplies its own verdict. Earlier approval cannot authorize the repaired patch.
- [ ] #3 Retrying the completed-repair handoff after interruption resumes through the same owners without opening a duplicate round or dispatching duplicate repair, review, or tests work.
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
