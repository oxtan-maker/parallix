---
id: TASK-2895
title: >-
  Record an operation identity for the integration rebase run by px review
  --submit-review
status: backlog
assignee: []
created_date: '2026-12-08 07:52'
labels:
  - bug
  - review
  - policy
dependencies: []
references:
  - src/application/integrate/rebase.ts
  - src/application/projections/verification-observation-reader.ts
  - src/application/rebase-continuation.ts
priority: high
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Seen on workz task-0010.01 (2026-12-08 07:52). px review --submit-review approve recorded the human note, then ran an integration rebase (no-op on 9ac4fb9). That rebase wrote flow.rebase observations (id 7e80fa62-92e7-4f33-ae1e-cc7f2cc05bdc, stage integration-rebase, outcomes running and no-op) with operationId null and generation null.

verification-observation-reader.ts validRebase requires operationId, so both rows are reported as 'Malformed rebase observation for task-0010.01'. POMDP then fails with history-unmodelled-history on every later selection ('POMDP could not select verification'), in both px review and px integrate. The mission stays stuck until those rows are removed by hand.

Related: TASK-2894 (integrate/human deadlock after rebase).
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 Every flow.rebase observation written by the integration rebase, including the one px review --submit-review starts, carries the operation identity and generation of the workflow operation that owns it
- [ ] #2 A flow.rebase observation without an operation identity makes the reader leave out that observation with a diagnostic, and it does not stop POMDP selection for the mission
- [ ] #3 A focused reproduction (submit-review followed by policy selection) is red on the parent and green with the fix, in the owning suite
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
