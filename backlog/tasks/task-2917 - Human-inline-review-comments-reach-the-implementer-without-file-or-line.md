---
id: TASK-2917
title: Human inline review comments reach the implementer without file or line
status: backlog
assignee: []
created_date: '2027-01-02 00:00'
labels:
  - bug
dependencies: []
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Seen on 2027-01-01 in parallix, mission task-2916 (PR #1156). No duplicate found in the backlog.

The operator submitted a REQUEST_CHANGES review with an empty body and one inline comment on a line of `site/articles/agent-time-cost-distribution/index.html`. The comment starts "what is this", so it only makes sense together with the line it points at.

`px review --comments` prints the file path but no line or hunk. `recordHumanCorrection` (`src/application/review-loop/human-correction.ts`) records the finding with `location: null`, and the finding summary built in `src/adapters/review/review-loop-human-feedback.ts` is the comment body only, so the implementer does not receive the file or line either.

Workaround: add a success criterion that quotes the paragraph the comment refers to, then resume with `px review`.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 A human inline review comment reaches the implementer with its file path and line or quoted diff hunk
- [ ] #2 px review --comments shows the line an inline comment points at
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
