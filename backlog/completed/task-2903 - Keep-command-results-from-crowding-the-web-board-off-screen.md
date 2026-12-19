---
id: TASK-2903
title: Unify web board activity so command results cannot crowd out missions
status: done
assignee: [codex]
created_date: '2026-12-15 13:45'
updated_date: '2026-12-15 13:45'
labels:
  - bug
  - ux
  - web
dependencies: []
references:
  - web/src/board.tsx
  - web/src/operation-log.tsx
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Cancel 20 or more distinct disposable missions in one web board session. As cards disappear, their confirmations stack above the timestamped operation log. In the reported screenshot they consume over half the available height. Operators must scan two places to connect a command with its progress.

UX recommendation

Use one compact, height-limited Activity area. Keep immediate feedback on visible cards. When a card disappears, surface its result in Activity and remove the standalone stack. Keep the latest operator response easy to spot even during rapid background updates. Let people inspect recent results and timestamped events on demand.

The current fallback holds the latest browser response per mission. The operation log tracks server progress. A refused command may have no server event, and acceptance does not mean completion. Preserve these distinctions in the shared view.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 With dozens of results, including long wrapped messages, the feedback area stops growing and board lanes and card actions remain usable at desktop and small viewport heights.
- [ ] #2 Operators can read the latest result and reach earlier feedback with keyboard and pointer. Preserve accessible status announcements and feedback on visible cards.
- [ ] #3 Reproduce the accumulated results in the owning web board suite before the fix and verify the corrected layout in a browser with disposable data.
- [ ] #4 Only one board-wide activity area is visible. When a card disappears its result remains discoverable there without a duplicate stack. Timestamp details remain keyboard accessible.
- [ ] #5 During rapid server updates an operator can still find a refusal with no server event and distinguish an accepted command from a completed one.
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
