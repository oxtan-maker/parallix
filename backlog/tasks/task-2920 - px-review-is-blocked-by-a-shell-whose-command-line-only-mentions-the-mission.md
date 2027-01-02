---
id: TASK-2920
title: px review is blocked by a shell whose command line only mentions the mission
status: backlog
assignee: []
created_date: '2027-01-02 00:34'
labels:
  - bug
dependencies: []
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Seen on 2027-01-02 in parallix, mission task-2916. No duplicate found in the backlog.

Twice in a row `px review`, run from the mission worktree as `cd <worktree> && px review > log 2>&1; px status task-2916`, exited 1 with `Cause: conflict` and "Owned work remains (coordinator is live) but no workflow operation owns it". No other run of the mission was found. The same command without the trailing `px status task-2916` succeeded on the next attempt.

Suspected cause, not confirmed: `detectRunningMissionSessions` (`src/adapters/agents/running-sessions.ts`) parses the parent shell's `bash -c` command text, which contains `px review` and the mission id, as a live run of that mission.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 A parent shell that only contains px command text is not counted as a running mission session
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
