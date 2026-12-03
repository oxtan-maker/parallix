---
id: TASK-2887
title: Only POMDP decides the next action after first review handoff
status: backlog
assignee: []
created_date: '2026-12-03 08:23'
updated_date: '2026-12-03 09:10'
labels:
  - ai_sdlc
dependencies: []
priority: high
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
After a Mission's first review handoff, only the pinned verification policy (POMDP) chooses the next action. The fixed sequence and every fallback are removed.

Operator decisions, 2026-12-03:
- With no policy configured, Parallix uses a time policy shipped with the product.
- Configuration, including the policy file, is validated when loaded and assumed valid afterwards.
- Repairs (reviewer send-back, human change request, unfinished gate repair) are chosen by the policy. Only recovery of an already launched agent stays as it is.
- No new product decisions beyond the minimal change needed. Find the existing answer first; otherwise ask.

Hard stops, explicit operator commands and integration admission are authority rules, not choices, and stay.

The contract is the typed Mission record: a wave of five children.
<!-- SECTION:DESCRIPTION:END -->

## Definition of Done
<!-- DOD:BEGIN -->
- [ ] #1 Verification gate ran and passed on the final tree with captured proof rather than an unverified claim
- [ ] #2 Lint and static analysis report clean on every changed file
- [ ] #3 No focused or unannotated skipped tests were introduced (no .only and no bare .skip)
- [ ] #4 Final checkpoint Goal Check table cites real evidence using file:line references and test names
- [ ] #5 Docs updated to reflect any workflow or user-facing behavior change
- [ ] #6 Bug-labeled missions include a red-to-green reproduction test that fails before the fix and passes after
<!-- DOD:END -->
