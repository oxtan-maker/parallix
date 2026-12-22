---
id: TASK-2909
title: Let a review-preparation repair report a maintainer blocker instead of only spending its budget
status: backlog
assignee: []
created_date: '2026-12-22 20:45'
labels:
  - bug
  - review
  - recovery
dependencies: []
priority: high
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Observed on mission px-0101.01 in /mnt/data/code/visualBoard-px-0101.01 at 3186f21b6.

`px review --submit` failed because checkpoints CP-1 and CP-3 were missing. CP-1 needed a maintainer decision that the locked mission reserves to the maintainer. The fresh-diagnostic repair agent followed its instructions and ran `px checkpoint report-invalid-contract --name CP-1 --command 'px review --submit' ...`, which exited 1 with `Invalid-contract report requires a harness-created repair checkpoint`. The blocker never reached mission state. Both repair attempts spent their budget on a failure no agent could fix, and the dossier only says to record the missing checkpoint.

Operator workaround: committed the decision into the mission worktree, then relaunched with `px active`.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 A repair launched for missing checkpoint evidence can record an invalid-contract or maintainer-decision blocker.
- [ ] #2 A recorded blocker stops the repair budget from being spent again and shows the question in `px status`.
<!-- AC:END -->
