---
id: TASK-2878
title: Resume review through existing lifecycle after a verified repair
status: backlog
assignee: []
created_date: '2026-11-28 08:43'
updated_date: '2026-11-28 08:45'
labels:
  - bug
dependencies: []
priority: high
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
A Mission belongs in `active` while an implementer repairs it. After the existing repair workflow verifies a changed candidate, the Mission must leave `active` through normal review preparation and continue POMDP scheduling on the admitted round and revision. A completed repair can leave an awaiting-review round in `active` until that handoff runs. Reproduce the continuation and identify where the existing handoff is skipped or lost.

The incident that prompted this report was `px review px-0082.02`. After covered `integration-ci` failed, the workflow reported `Loop bookkeeping cannot approve the Mission while it is active; record the reviewer decision through the review workflow` for round 2. The retained output is at `run:workflow-f111177b-ec99-472c-a0c8-f9e0f5357dfe:stdout@13954318+54`. Round 2 judged `69b427e0f`, and the repair branch later moved to `4d27519fa`. Use this evidence to guide a focused replay of a successful repair through the existing continuation. The incident alone leaves completion of the automatic repair and the exact caller of the rejected write unconfirmed.

Reuse the existing gate-repair closeout in `src/application/integrate/gate-repair-closeout.ts`, the review-loop continuation through `continuesReviewPreparation` and `prepareStart`, and the existing `reviewPreparationNeeded` and `submit-for-review` lifecycle authority. Where an unchanged repair retains valid approval, reuse the existing integration closeout. Keep POMDP as the sole scheduling owner. Do not add a parallel repair, review-entry, approval, or scheduling path. TASK-2877 covers verdict replay and dispatch of `repair-tests`; this ticket starts after the existing repair has verified its result.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 A focused red-to-green regression in the existing review-loop contract replays repair entering active, verification passing on a changed revision, and continuation admitting that revision to review through the existing preparation and lifecycle owners.
- [ ] #2 When repair completes, POMDP continues from the persisted round and repaired revision. The selected action starts once through its existing owner. Approval of the earlier revision cannot authorize the repaired patch.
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
