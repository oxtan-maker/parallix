---
id: TASK-2885
title: Make review verdict readers use the git and POMDP owners
status: backlog
assignee: []
created_date: '2026-12-03 07:43'
updated_date: '2026-12-03 07:47'
labels:
  - ai_sdlc
dependencies:
  - TASK-2881
  - TASK-2883
references:
  - TASK-2883
  - TASK-2882
priority: high
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Git is the owner of whether two revisions are equivalent. POMDP is the owner of what happens when a verdict is missing or stalls. Review verdict readers decide parts of both themselves, so each review bugfix edits many modules and adds another path.

On main, verdict selection compares revision SHAs or correlates publications locally in: domain/reviewer-result.ts, domain/reviewer-policy.ts, domain/approval-coverage.ts, domain/review.ts, adapters/review/review-persistence.ts, review-state.ts, review-observation-recording.ts, application/projections/review-progress.ts, application/verification-policy/history-adapter.ts and review-start-outcome.ts. Treat this as a starting list and confirm each site.

The existing equivalence owner is ChangeIdentityPort with reviewedChangeCovers (application/approval-coverage.ts). TASK-2883 owns the behavior of reusing equivalent verdicts; do it first. This mission only removes the duplicate decision code that remains.

Out of scope: new reuse behavior, approval counts, reviewer independence, stored history migration, retry or polling budgets, gate configuration. If removing a loop-local path would change behavior, stop and ask the operator.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 Revision equivalence is answered only through the existing git change identity owner. No other module decides it and no equivalence answer is persisted on Mission state.
- [ ] #2 The next action for a missing or stalled verdict comes from POMDP. Loop-local settlement or escalation that duplicates that decision is removed, or listed to the operator with the reason it cannot be.
- [ ] #3 No new verdict store, field, flag, port or recovery path. Existing behavioral assertions are preserved in their owning suites.
- [ ] #4 px review and px status behave the same before and after in a disposable repository with isolated Parallix state.
- [ ] #5 Before code changes, an inventory records each decision site and the exact question it answers. Only sites answering the same question are merged.
- [ ] #6 Every added or changed production function names the duplicate implementations it replaced, and those are deleted. No existing behavioral assertion changes.
- [ ] #7 Verdict readers that answer the same question share one owner, and the replaced selection and correlation code is deleted. Readers that answer different questions stay, with the difference recorded in the inventory.
<!-- AC:END -->



## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Guardrails. These bind the drafter, implementer and reviewer. Breaking one is a review rejection.

Focus
1. This mission removes duplicate review-verdict decision code. Nothing else: no bug fixes, features, behavior changes, renames, moves, formatting, comment rewrites or docs changes.
2. A bug or other problem found on the way becomes a new task. Do not fix it here, even if it is small.
3. A comment that asks for new behavior or widens scope becomes a new task. Locked criteria are not rewritten to absorb it.

Before any code
4. Record an inventory: for each decision site, its symbol and file, and the exact question it answers (exact or equivalent revision, publication complete or not, revoked or not, which reviewers count).
5. Only sites that answer the same question are duplicates. Sites that differ stay as they are, with the difference stated. Do not make them agree.
6. If the inventory holds more than one independent group of duplicates, the drafter splits one mission per group, so that each diff can be reviewed in one sitting.

How to change
7. Reuse an existing owner. A new or changed function is allowed only if it replaces at least two implementations, which are deleted in the same change. No old path stays beside the new one.
8. No new file, field, port, interface method, parameter on a shared interface, flag, env switch, store, cache, wrapper, adapter or compatibility shim.
9. Production changes stay in the files named in the description. Needing another file means stop and ask.
10. One group of duplicates per commit, with its focused suites passing.

Tests
11. Existing assertions stay unchanged. A change that needs a different expected result is a behavior change: stop and ask.
12. Add a test only where a site being replaced has no coverage. Write it in the owning suite, show it passing before the change, and keep it unchanged afterwards. No new suite, no tests that pin wiring or implementation.
13. No gate, budget, test category or hook changes.

Stop and ask the operator when
- two sites look alike but give different answers for some state;
- an existing assertion would have to change;
- removal needs anything guardrail 8 forbids;
- TASK-2883 or TASK-2882 is active on the same files.
Stopping with a smaller, finished cleanup is a good result.

Review
14. The reviewer checks only that behavior is unchanged, that every addition deletes duplicates, and these guardrails. Other findings become new tasks and do not block.
15. Reject any added code whose deleted counterpart the implementer cannot name.
<!-- SECTION:NOTES:END -->

## Definition of Done
<!-- DOD:BEGIN -->
- [ ] #1 Verification gate ran and passed on the final tree with captured proof rather than an unverified claim
- [ ] #2 Lint and static analysis report clean on every changed file
- [ ] #3 No focused or unannotated skipped tests were introduced (no .only and no bare .skip)
- [ ] #4 Final checkpoint Goal Check table cites real evidence using file:line references and test names
- [ ] #5 Docs updated to reflect any workflow or user-facing behavior change
- [ ] #6 Bug-labeled missions include a red-to-green reproduction test that fails before the fix and passes after
<!-- DOD:END -->
