---
id: TASK-2914
title: Implementer that changes nothing leaves the mission in review with no way back to active
status: backlog
assignee: []
labels:
  - bug
---

## Description

Observed 2026-12-29 with Parallix 1.5.807, mission px-0150.01 (visualBoard).

The implementer (codex) ended without any tracked change or commit because it
assumed a local database was required. Both planned checkpoints were empty.
The repair budget (2) was spent and the mission sat in `review` with
`Review: not started`.

- `px active` refused: `active:execute is not eligible in review`.
- `px review` and `px review --reset` failed: `Planned checkpoint evidence is
  missing before review preparation: CP-1, CP-2`.
- The printed next action was `px review`, which fails the same way.

Adding a success criterion that removes the blocker did not help, since no
command launches the implementer again.

## Acceptance Criteria

- [ ] After an implementer attempt with no changes, an operator has a documented
      command that launches the implementer again.
- [ ] The printed next action does not name a command that cannot succeed.
