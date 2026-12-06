---
id: TASK-2883
title: Reuse passed verdicts when git calls the code equivalent
status: backlog
assignee: []
created_date: '2026-12-02 18:21'
labels:
  - ai_sdlc
dependencies: []
references:
  - TASK-2646
  - TASK-2879
  - TASK-2625
  - TASK-2734
  - TASK-2622.18
priority: high
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
When the code is unchanged by git's own definition (same tree or inputs, a rebase that leaves the tree identical, bookkeeping-only commits), every check that already passed must be reused and not re-run. A passing agent review, human review or integration tests run that git calls equivalent reaches the POMDP verification history as passed by that actor. Today reuse is still keyed to the commit SHA in several places, so an equivalent tree with a new SHA re-runs passed work.

Found while reviewing px-0095.04 (retained repair resume). Pre-existing, not introduced there:
1. The per-gate clean-tree proof identity in src/adapters/verification/verification.ts (createVerificationProofIdentity and validVerificationProof) digests and compares the commit as well as the tree. A same-tree rebase misses the proof.
2. The proof context in src/adapters/config/repository-gates.ts includes phase, slug and checkout path, so a pass recorded by a declared-gates run is never reused by the integration run on the same tree.
3. runSelectedPlan in src/application/integrate/tests-action.ts calls completeCurrentTestsPass in its default 'exact' mode (receipt.revision must equal the finalized commit). The 'equivalent' mode of passingIntegrationReceiptApplies already exists and is used by approval, the gate evidence reader and test repair reconciliation.
4. The approved tests recheck added in px-0095.04 runs the whole integration plan, so gates that passed in the failed run run again unless they opt in to clean-tree reuse.

Extend the existing owners: TASK-2646 (bookkeeping-aware validation marker), TASK-2879 (completed-rebase carry and the equivalent mode), TASK-2625 (sha-keyed marker) and TASK-2734 (unchanged mission patch). Do not add a parallel reuse mechanism, a second identity, or a second verification scheduler. TASK-2622.18 evaluated test result caching and rejected adopting it; this task reuses verdicts the existing gates already produced and does not add a cache engine.

Out of scope: changing which configured gates opt in to reuse (operator-owned gate policy), changing configured resource or CPU budgets, changing landing authority, weakening any check, and origin CI, which still checks the exact publication candidate.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 A same-tree rebase or bookkeeping-only commit does not re-run a gate whose recorded pass covers the same inputs. A tree or input difference, a changed gate plan or toolchain, a dirty checkout, an unfinished rebase or a newer failure still runs the gate.
- [ ] #2 The integration tests action uses the same equivalence the evidence reader and approval already use, so history replay, review entry and integration admission agree on whether tests passed for the checkout, including after restart.
- [ ] #3 A passing agent, human or tests verdict that git treats as equivalent reaches the POMDP verification history as passed by that actor with its original judged revision, round and run id preserved.
- [ ] #4 A retained tests recheck runs only the gates that failed or are not covered by an equivalent pass; passed gates keep their original outcome.
- [ ] #5 Reproduction first: a focused case in the owning suite is red on main for a same-tree new-sha rebase and for the recheck rerunning a passed gate, and green with the fix. Extend the existing owning suites and keep configured gates and budgets.
- [ ] #6 A disposable repository and isolated Parallix state show the unchanged-tree case end to end through px review and px integrate with stubbed gates: the run count, the reused receipt and the next action in px status.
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
