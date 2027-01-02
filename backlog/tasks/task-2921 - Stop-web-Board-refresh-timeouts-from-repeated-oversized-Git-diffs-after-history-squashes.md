---
id: TASK-2921
title: >-
  Stop web Board refresh timeouts from repeated oversized Git diffs after
  history squashes
status: backlog
assignee: []
created_date: '2027-01-02 13:42'
updated_date: '2027-01-02 13:44'
labels:
  - bug
  - performance
  - web
dependencies: []
priority: high
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
On 2027-01-02 at b4f8e4e7b, the web Board repeatedly showed “Snapshot refresh failed … Workflow observation timed out”. The live GET /api/board returned HTTP 200 in 3.4 ms with freshness.state=stale, refreshedAt=13:34:45.800Z and that exact reason. The operator cannot rely on the displayed mission state after starting work.

## Trigger and cause

The main history squashes moved merge bases behind still-open mission branches. The trees at 32ea4bf24 (before) and 46d3c1df5 (after) are identical. For task-2910 at 2f910521a the merge base changed from c27f23b98 to 9ef0a4841. The change identity diff grew from 178,664 to 17,073,764 bytes across 1,242 files. The live observer was repeatedly running these diffs.

BoardProjectionBuilder.composeCard awaits previewMissionPolicy for open reviewed missions. Traced through createBoardPolicyPreview (src/composition/review-start-observation.ts), verification-policy-readers.ts and mappedHistorySlots to testsRunsForChanges (src/application/verification-policy/review-start-outcome.ts:82–87). Replaying settled tests asks for the current patch and earlier reviewed revisions. src/adapters/git/change-identity.ts:140–147 synchronously materializes git diff --binary --unified=0 before patch-id. Above 16 MiB spawnSync reports ENOBUFS and returns no usable identity. The memo excludes null and the preview creates new readers each build. Distinct historical revisions also pay the full cost. Repeated work exceeds the 10 s caller deadline in src/composition/workflow-observation.ts even with a warm child.

## Reproduction and control

Using a private online SQLite backup and the existing Git worktrees, fork build/px.mjs --workflow-observe <root> with advanced IPC. Send two sequential board observations to the same child, allowing 120 s per diagnostic request to see completion. Timing spawnSync showed 27.84 s cold and 27.33 s warm. Each built 55 identity diffs taking 20.38 and 20.83 s respectively, with 51 and 50 failures. All 11 task-2910 diffs failed on each read. Redirecting only merge-base lookups of main to 32ea4bf24 in the diagnostic process yielded 6.83 and 5.96 s. No refs changed.

The endpoint latency test in test/e2e/presentation/web-operations.test.ts calls seedBoardLoading with zero mission worktrees. It cannot catch this path. TASK-2770 and TASK-2854 addressed earlier observation costs. Keep their safeguards.

Bound policy replay work on the fresh Board path, including cold builds and many distinct revisions. Reuse valid immutable evidence where safe. Increasing the timeout or buffer, persisting transient failures, changing history or serving a fast stale response would leave the underlying problem.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 Extend the web workflow E2E journey with isolated Git and SQLite, open reviewed worktrees, multiple settled test runs across rounds and a rewritten target with unchanged tree and oversized merge-base diff. Demonstrate red on the parent and green with the fix.
- [ ] #2 Cold and repeated forced rebuilds finish inside the existing 10 s observer deadline. After a persisted mission update, require a fresh /api/board revision with the new state. Retain the existing 200 ms endpoint checks.
- [ ] #3 Assert a deterministic bound on expensive Git work across rounds and unchanged refreshes so a faster runner cannot mask repeated full patch reads. Record before and after counts and fresh build durations.
- [ ] #4 Preserve policy and approval correctness. Unavailable identity cannot confer evidence, transient errors recover, and changed checkout, target or test evidence is reflected on the next read. Verify the next action from a fresh process.
<!-- AC:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Worktree audit on Jan 2 found 124 worktrees and 190 local branches. Of 89 checked-out mission branches, 77 lacked a matching Parallix mission row, including 44 with child IDs present. Four had tracked edits. Treat cleanup separately. Listing all worktrees took 12 ms. Of 55 traced identity diffs, 54 ran in six current active or review worktrees (px-0123.01, px-0126, px-0128.01, task-2908.01, task-2910 and task-2915). The other ran at repository root. Reproduce without requiring stale worktrees.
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
