---
id: TASK-2879
title: Carry verification evidence through completed rebases
status: done
assignee: [codex]
created_date: '2026-11-29 08:37'
labels:
  - bug
dependencies: []
priority: high
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
On TASK-2875, round 3 approved d13b58f94630e73fe48789ed7fc6898484dee30e and integration run 29fcf819-bb6a-4196-add3-428bb2750c7e passed all 11 configured gates there. Integration rebased e63ee93b0 onto fda0e87a8 and finished at 14590976d. The worktree-local Git post-rewrite record links those heads. The approval and test revision differs from the rebase input only by the Backlog transition. The rebased mission retains the substantive patch. Its stable patch ID changed because main already removed three blank lines that the reviewed patch also removed. The patch IDs match when Git ignores blank-line-only hunks.

The normal integration receipt reader, using the recorded toolchain and unchanged gate plan, accepts the original passing receipt via completed-rebase lineage. Approval coverage in src/application/approval-coverage.ts separately compares patch IDs and records a durable supersession, so px integrate refuses before it can use the receipt. The human approval comparison in src/adapters/git/change-identity.ts still requires patch equality on recorded rebase steps, and src/application/verification-policy/history-adapter.ts uses that review comparator to match test evidence. Verify the policy and landing paths together so either entry can consume the same carried facts. Related retained output: run:workflow-99b4c5b5-1e1b-4d3c-8254-b82f3c498cec:stdout@134307+16384.

Reuse the existing completed-rebase and evidence owners. A proven completed mission rebase, including conflict resolution, carries applicable passing approvals and test evidence. Preserve their original judged revisions, round and gate-run IDs, verdicts and timestamps. Origin CI checks the exact rebased landing candidate for interaction and conflict-resolution regressions. Preserve the configured gate-plan and toolchain checks, reviewer eligibility, lifecycle admission and exact origin-CI publication checks. Keep edits outside the recorded lineage, unfinished rebases and missing evidence ineligible for carryover. Cover retry after a no-op rebase and define how a mistakenly recorded supersession can be reconciled from proven lineage while preserving the audit trail and honoring explicit withdrawal or a newer decision.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 A focused red-to-green regression reproduces TASK-2875 with a completed conflict rebase whose patch ID changes because upstream already contains a reviewed hunk. The existing agent and human approvals and complete passing test receipt carry to the rebased candidate, preserving original evidence identity.
- [ ] #2 POMDP replay and integration admission agree on carried evidence, including after restart or a no-op rebase. A fully covered candidate can proceed without repeating checks locally. Origin CI still checks the exact publication candidate.
- [ ] #3 Unrecorded implementation changes, unfinished rebases, withdrawn approvals, newer applicable failures, and changed gate plans or toolchains cannot use earlier passes through carryover. Any recovery from an erroneous supersession is based on verified lineage and keeps the original audit records.
- [ ] #4 Exercise the public rebase-to-integration flow with a disposable repository and state directory. Extend the existing owning contracts and keep the configured verification gates and budgets.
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
