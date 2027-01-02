---
id: TASK-2922
title: >-
  Capacity fallback relaunches a reviewer family that already approved, so the
  review stops with REVIEWER_NON_APPROVAL
status: backlog
assignee: []
created_date: '2027-01-02 17:01'
labels:
  - bug
dependencies: []
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Seen 2027-01-02 on mission px-0212 (PR #1160), review round 6: implementer codex, selected reviewers custom and claude, two approvals required.

claude approved revision c0bad7b305fd. Resuming the review launched only the missing custom reviewer. Custom capacity was saturated, and the log showed:

    Custom-agent capacity is saturated; switching step "review" to claude instead of waiting.

claude approved a second time, which adds no approval family, and the run stopped with REVIEWER_NON_APPROVAL. No reviewer had rejected the change.

Likely cause (from reading code, not reproduced): the review launch excludes the implementer and the reviewers claimed by the current parallel batch (src/application/review-loop/reviewer-phase.ts, parallel-reviewers.ts runParallelReviewerBatch). A family that approved in an earlier run is in neither set, so admitCustomCapacity (src/adapters/agents/agent-launch-preparation.ts) offers it as the alternative.

Related but different: TASK-2915 (an approving verdict is lost).
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 A saturated or blocked reviewer is never replaced by a family that already approved the same revision
- [ ] #2 With no other eligible family, the review waits for the selected reviewer instead of stopping with REVIEWER_NON_APPROVAL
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
