---
id: TASK-2910
title: Resume of an orphaned fixing round exits zero without launching anyone
status: backlog
assignee: []
created_date: '2026-12-22 20:55'
labels:
  - bug
  - review
dependencies: []
priority: high
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Observed on px-0085.01 (round 3, fixing, REQUEST_CHANGES, implementer custom, reviewer claude, PR #307).

`px status` said the round was orphaned and advised `px review px-0085.01`. That command exited 0 after printing `Round 3 of px-0085.01 has no recorded repair answer and the policy did not select a repair; no implementer was launched.` The status and next action stayed identical, so following the advice loops forever. The implementer had already committed the fix and recorded CP-3 evidence (`px checkpoint check` ready: true).

Operator workaround: `px active px-0085.01 --implementer custom`.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 Resuming an orphaned fixing round either launches the implementer or moves the committed fix to review.
- [ ] #2 A resume that launches nothing exits non-zero and names a next action that can make progress.
<!-- AC:END -->

## Operator note 2026-12-29 (visualBoard px-0152.02)

Related path seen after an orphaned fixing round with resolutions already recorded via `px resolve` for a newer head than the round's revision:

- `px review <slug> --implementer codex` exited 0: "no recorded repair answer and the policy did not select a repair".
- `px review --reset <slug>` then `px review` or `px active` failed with "Review preparation must submit the current round". The status hint only says to run `px review <slug>`, which cannot succeed.
- What recovered it: `px resolve` again for all findings, then `px review <slug> --submit`, then `px review <slug> --implementer codex`.
