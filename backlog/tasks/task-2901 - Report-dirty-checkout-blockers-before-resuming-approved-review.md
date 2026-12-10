---
id: TASK-2901
title: Report dirty checkout blockers before resuming approved review
status: backlog
assignee: []
created_date: '2026-12-10 11:48'
labels:
  - bug
  - review
  - integration
dependencies: []
references:
  - src/application/integrate/tests-action.ts
  - src/application/integrate/rebase.ts
  - src/application/integrate/preflight-checkout.ts
  - src/adapters/cli/commands/integrate-gates.ts
priority: high
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Production reproduction on Parallix 1.5.750, Workz mission task-0069.03, PR #58, approved round 6 at 2d4907b. An unstaged README edit made the mission checkout dirty. `px integrate task-0069.03` correctly refused the dirty candidate. The advertised recovery `px review task-0069.03` cleared the intervention, resumed the approved round, attempted an integration-time rebase, and hit Git's "cannot rebase: You have unstaged changes." The TESTS action wrapped that as TESTS_ACTION_REBASE_DEAD_END and recorded a human-review stop. The status UI advertised the same resume command again. The retained transcript is `px history task-0069.03 show run:workflow-29c25de6-2c5f-45be-a0d8-3abc65fa92a7:stdout@0+2727`.

Stashing only the README edit let `px review` complete and preserve approval. Integrate dry-run separately flagged a pending parent TASK-0069 archive move in the base checkout as main-dirty-overlap. Parking that move let dry-run report READY TO INTEGRATE, master already an ancestor, and 5 passing checks in recorded run 5cc62a9f-467a-4a14-88b1-abd66e3e57c6. Keep the existing overlap protection and distinguish it from mission checkout dirtiness. Claude was quota-blocked, but custom had already approved and no agent launch was involved in the rebase failure. TASK-2897 tracks the separate agent cap fallback bug.

Trace the review-selected TESTS path through rebaseAndRecheckTestsAction in tests-action.ts and runIntegrationRebase in rebase.ts. The former currently maps every recognized gate-step abort on that path to rebase-dead-end. Compare existing candidate checks and ancestry/rebase prediction used by integrate.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 An approved round with tracked local edits reports the affected mission checkout and a concrete commit-or-stash recovery before attempting a rebase. It preserves the approval, test receipts, and edit, and does not prescribe repeated review resumes while the checkout remains dirty.
- [ ] #2 Once the checkout is clean, retry resumes toward integration. A candidate already based on the integration target skips the no-op rebase and retains applicable test evidence.
- [ ] #3 The owning workflow suite reproduces the dirty approved-round resume and clean retry, with a distinct classification for a genuine rebase conflict.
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
