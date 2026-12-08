---
id: TASK-2894
title: >-
  Let px integrate act as the human approval when POMDP selects human for a
  rebased candidate
status: done
assignee: [custom]
created_date: '2026-12-08 07:51'
labels:
  - bug
  - review
  - integrate
dependencies: []
references:
  - src/application/integrate/policy-admission.ts
  - src/application/review-loop/policy-action.ts
  - src/application/review-loop/reviewer-outcome.ts
  - src/application/integrate/tests-action.ts
priority: high
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Deadlock seen on workz task-0010.01 (2026-12-08). Round 1 approved revision 07052e4 (same-family self-review, codex blocked). px rebase moved the candidate to 9ac4fb9 with an identical patch (clean range-diff), so the agent approval still covers it but the recorded preIntegration run (verify-all) does not.

Observed loop:
1. px integrate: readiness lacks only 'passing tests' for 9ac4fb9; scheduleMissingVerification asks POMDP, which selects 'human', and calls continueReview (policy-admission.ts ~171-177).
2. px review (continued or run directly): runPolicyTestsAction selects 'human' again; routeSelectedAction calls beginHumanTurn (only mirrorApproved) and returns 'stop' with no output (policy-action.ts ~337-340). Exit 0, last line 'Branch: ...'.
3. px integrate never runs tests (tests-action.ts ~218), so the human turn can never complete and nothing selects 'tests'.

px integrate is meant to be the fast human-approval command. When it is the caller, the operator invocation is the human answer.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 px integrate on an approved Mission whose candidate moved only by a clean rebase records the operator's human approval, causes the integration tests to be recorded for the current revision, and lands when they pass, without a separate px review or Forgejo approval
- [ ] #2 POMDP does not select 'human' while the human step cannot complete because current integration tests are missing for the candidate
- [ ] #3 When px review stops because the policy selected 'human', it prints why and the next command instead of ending silently after the REVIEW header
- [ ] #4 A focused reproduction of the rebase-after-approval deadlock is red on the parent and green with the fix, kept in the owning suite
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
