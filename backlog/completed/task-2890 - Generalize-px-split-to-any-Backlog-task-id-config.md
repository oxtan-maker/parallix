---
id: TASK-2890
title: Generalize px split to any Backlog task-id config
status: done
assignee: [custom]
created_date: '2026-12-06 16:42'
labels:
  - px
  - workflow
dependencies: []
priority: medium
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
px split rejects missions whose id is not task-NNNN or px-NNNN with 4+ digits (src/domain/mission-wave.ts requireEligibleParent: /^(?:task|px)-\d{4,}$/). Found in workz: backlog config task_prefix 'task' with zero_padded_ids 3 gives task-9, so px split fails with 'Mission wave parents must use a task-NNNN or px-NNNN identity'. Workz worked around it by renumbering to 4 digits. Parallix should not require a specific Backlog config: derive eligible parent ids from the adapter/config (any task_prefix, any padding), and keep wave child ids (<parent>.NN) valid for them. Related spots: src/adapters/cli/commands/draft-workflow-support.ts, active.ts id-shape checks.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 px split works for a parent id of any configured task_prefix and padding (e.g. task-9, TASK-0009, wz-12)
- [ ] #2 Wave child ids derive from the parent and round-trip through the Backlog adapter
- [ ] #3 Eligibility check reads the configured id shape instead of a hardcoded regex; no other id-shape regex assumes 4+ digits
- [ ] #4 Regression test: split of a 1-3 digit task id succeeds; non-mission ids still rejected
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
