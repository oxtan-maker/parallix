---
id: TASK-2907
title: >-
  Retry an unanswered review repair on explicit resume and reconcile
  reviewer-qualified findings
status: done
assignee: [codex]
created_date: '2026-12-21 14:42'
updated_date: '2026-12-21 14:44'
labels:
  - bug
  - review
  - recovery
dependencies: []
priority: high
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
TASK-2906, PR #1142, round 12. Both parallel reviewers used F47 for different findings. The durable decision contained codex:F47 and custom:F47. The launcher reported a bare F47. Claude committed 6be6595de and px resolve submitted both qualified answers. Parent reconciliation classified the handoff as IncompleteEvidence and stopped at action 70 before retrying. Check whether combining transient IDs and stored IDs in checkFindingAnswers adds a third obligation. The exact rejection was absent from the terminal output.

After the checkout advanced beyond the reviewed revision ebe496902, policy history ended in unmodelled-change. Direct px review and px review --implementer codex resumed with limit 76, found no recorded answer and exited successfully without launching anyone. The Mission remained in fixing with REQUEST_CHANGES. See px history task-2906 for workflow-43edec90-6296-4ea2-9105-96eb4875361a and workflow-43da5dc8-c7a0-4608-96cd-b230bd4603b6.

Operator intent is to retry unfinished repair on explicit review resume. Distinguish this case from PX-0123.01 where a completed, published repair can be reconciled, and preserve PX-0123.02 automatic policy scheduling. Investigate parallel-reviewers.ts, implementer-phase.ts, review-implementer-artifacts.ts and the resume path. Preserve the existing review authority, live owner checks, action accounting and independent review requirements.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 Two independent reviewers can both use F47. Accept a complete response to the two distinct stored findings exactly once, reject missing answers, and expose any handoff rejection reason even when retry runs out of budget.
- [ ] #2 After an interrupted or rejected handoff with changed HEAD and no complete answer, explicit px review retries the original unanswered repair once with the selected implementer, including --implementer codex. Preserve the round and findings. An impediment must give an actionable reason instead of a successful no-op.
- [ ] #3 Reconcile an already completed answer without launching duplicate work. Dry runs, automatic scheduling, stale writes and live ownership retain their protections. An operator resume never implies approval.
- [ ] #4 Reproduce the collision and interrupted resume in the owning scripted workflow journeys, verify the recorded answer and next action from a fresh process, and document the operator recovery behavior.
<!-- AC:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Recovery evidence for TASK-2906. Direct px resolve as the assigned implementer with exactly codex:F47 and custom:F47 recorded both answers against 7325b4920. Fresh status showed pending-approval, CHANGES_MADE and no publication gaps. Even with the response stored at HEAD, px review --implementer codex --dry-run printed the same no-recorded-answer message. repairDispatchCandidate skips the Mission read for dry runs. Keep previews read-only and distinguish this misleading preview from the earlier live no-op when no durable answer existed.
<!-- SECTION:NOTES:END -->

## Definition of Done
<!-- DOD:BEGIN -->
- [ ] #1 Verification gate ran and passed on the final tree with captured proof rather than an unverified claim
- [ ] #2 Lint and static analysis report clean on every changed file
- [ ] #3 No focused or unannotated skipped tests were introduced (no .only and no bare .skip)
- [ ] #4 Final checkpoint Goal Check table cites real evidence using file:line references and test names
- [ ] #5 Docs updated to reflect any workflow or user-facing behavior change
- [ ] #6 Bug-labeled missions include a red-to-green reproduction test that fails before the fix and passes after
<!-- DOD:END -->
