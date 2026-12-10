---
id: TASK-2898
title: >-
  Record an operation identity for the direct rebase, or stop a missing one from
  blocking POMDP selection
status: done
assignee: [codex]
created_date: '2026-12-08 19:06'
labels:
  - bug
  - rebase
  - policy
dependencies: []
references:
  - src/composition/rebase-observation.ts
  - src/application/rebase-observation.ts
  - src/application/projections/verification-observation-reader.ts
priority: high
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Seen again on workz task-0010.01, 2026-12-08 16:03:42Z, this time from the direct rebase (TASK-2895 covers the integration rebase started by px review --submit-review). A px rebase run outside any workflow operation wrote two flow.rebase rows (observation a0e88889-2226-413b-9849-c6c19c712537, stage direct-rebase, outcomes running and no-op on 18865f6) with operationId null and generation null. No mission terminal transcript exists for that moment; the rows sit right after a burst of mission.current-work events for several missions (two with workflowBoundary ownership-uncertain), so a multi-mission sweep or a manual px rebase is the likely caller.

bindRebaseObservation (src/composition/rebase-observation.ts) falls back to null when neither authorizedOperationId() nor configuration.runtime.workflowOperation is set, and writes the row anyway. validRebase in verification-observation-reader.ts then rejects the rows as 'Malformed rebase observation for task-0010.01', and every later review start fails with 'POMDP could not select verification (history-unmodelled-history)'. Each failed autonomous attempt spent review budget (52 of 40) before the operator noticed. The two rows were removed by hand (backup parallix.db.pre-rebase-fix-1796756748928). The same malformed rows still exist for px-0066 (2026-11-24) and px-0100.02 (2026-12-06).

The writer and the reader disagree: px writes observations its own reader treats as fatal. Related: TASK-2895, TASK-2894.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 Every flow.rebase observation written by a direct rebase carries the operation identity and generation of the workflow operation that owns it, or the rebase is refused before any git change when no operation owns it
- [ ] #2 A flow.rebase observation without an operation identity, already in history, is left out by the reader with a diagnostic and does not stop POMDP selection for the mission
- [ ] #3 A review start that fails on history-unmodelled-history does not spend autonomous review budget on retries that hit the same failure
- [ ] #4 A focused reproduction (direct px rebase outside a workflow operation, then policy selection) is red on the parent and green with the fix, in the owning suite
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
