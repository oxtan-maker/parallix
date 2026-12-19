---
id: TASK-2905
title: >-
  Recover Forgejo implementer posts without reverting a completed review
  response
status: done
assignee: [codex]
created_date: '2026-12-17 08:26'
labels:
  - bug
  - review
  - forgejo
dependencies: []
priority: high
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
TASK-2896.03, PR #1131, 17 Dec 2026. PR preparation fell back to magnus after OpenCode bootstrap failed. After F1–F5 were resolved at 55ef7c34e, SQLite recorded CHANGES_MADE and pending-approval. The comment publisher required an opencode token. Escalation then tried to persist stale fixing state and masked the credential error. Resume stopped with two pending publications. See px history workflow-8b67f333-7315-43c6-8ccc-f13da32f5c42 and workflow-669ddd34-bf02-4e57-a726-3198746cba22.

Preserve TASK-2821 phase validation, PX-0016 publication fallback and PX-0054.02 durable PR visibility. Reuse existing credential selection and recovery owners. The separate claim-change failure on TASK-2903 needs independent diagnosis.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 Reproduce the failed post after durable resolution and failed resume in the owning suites with isolated provider doubles. Demonstrate red on parent and green with the fix.
- [ ] #2 Initial and recovered implementer summary and disposition prefer the implementer token and support the existing repository fallback when unavailable. Preserve actor, revision, round and actual publication identity. Never impersonate a reviewer or grant approval.
- [ ] #3 If publication cannot proceed, preserve the resolved findings, revision, CHANGES_MADE and pending-approval. Surface the actionable provider error on the board and CLI without undefined or an illegal phase write.
- [ ] #4 After credentials recover, resume publishes each owed entry exactly once, including after partial success, and continues re-review without rerunning the completed repair. Retain transition validation and publication requirements.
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
