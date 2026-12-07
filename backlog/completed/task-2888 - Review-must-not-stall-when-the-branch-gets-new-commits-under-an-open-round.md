---
id: TASK-2888
title: Review must not stall when the branch gets new commits under an open round
status: done
assignee: [custom]
created_date: '2026-12-06 02:28'
labels:
  - bug
  - harness
dependencies: []
priority: high
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Regression affecting every mission, introduced by PX-0095.01. When a repair has been submitted as a new review round and a commit lands on the mission branch before the reviewer decides, `px review` stops with "Review preparation for <slug> expected resolved candidate <revision>, but the checkout is now <revision>." No command named by the refusal gets the mission moving again. Observed on px-0103.02, round 26, after one operator-directed fix commit.

Operator decision: a changed commit must not stall the workflow. Treat the new commits as the fix for a human request-changes: record that on the open round as a human decision (not as the round reviewer's), and continue review on the current candidate.

Root cause: PX-0095.01 added a check that pins an undecided successor round to the revision the implementer resolved at. In `submittedHandoffCheck` the new branch sits before the `operatorInvocation` exemption, and `handoffCheck` stopped skipping operator invocations for it, so an explicit operator `px review` lost its way past a moved checkout. The refusal names no recovery command. `verifyPreparedRound` compares no revisions and is not the source. A round whose reviewer cannot launch is trapped: the commit that repairs the launch is itself refused.

Owners to change in place: `resolvedCandidateError` (src/application/review-repair-lifecycle.ts), `handoffCheck` and `resolutionCandidate` (src/application/review-submission-service.ts), and `submittedHandoffCheck` / `stopOnSubmittedHandoffDrift` (src/application/review-loop/completed-repair-handoff.ts). Add no new submit, resume or reconcile path, flag or command.

Conflicts to resolve in this task: the case "settled review refuses subject drift at the checkout boundary (TASK-2882)" in the review-start contract suite asserts the stall, and TASK-2882 and TASK-2882.02 keep that refusal in their scope. This operator decision replaces that behaviour for a moved checkout. The operator guide sentences that describe the stop need the same update.

Unchanged: an approval of an earlier revision never covers new commits, and a pull request that does not match the mission is still refused.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 A red-to-green case in the existing review-start contract suite: open submitted round, new commit on the branch, plain px review. Red on parent with the refusal above, green when review continues on the current candidate.
- [ ] #2 The open round records a request-changes attributed to the human operator, and the new commits are its answer; reviewer statistics do not count it as a reviewer send-back.
- [ ] #3 Every entry that reaches the round behaves the same: plain px review, px review --submit, px active, px lead and the Board resume action.
- [ ] #4 Running review again on unchanged facts opens no second round and launches no duplicate reviewer.
- [ ] #5 An earlier approval never covers the new commits, and a mismatched pull request is still refused.
- [ ] #6 The operator guide describes the new behaviour.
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
