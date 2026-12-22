---
id: TASK-2911
title: Create and reconcile mission PRs against the mission base branch
status: done
assignee: [codex]
created_date: '2026-12-22 21:00'
labels:
  - bug
  - integrate
  - forgejo
dependencies: []
priority: high
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
visualBoard mission px-0101.01 targets `rust-refactoring`. Its Forgejo PR 308 had base `main`, while sibling PRs 306 and 307 had base `rust-refactoring`. `px integrate` pushed the squash commit f71f8b37c to `rust-refactoring`, then failed with `merge-conflict-sha-mismatch: 409` because `verifyMergeState` requires the PR base SHA to equal the landed commit. Retrying failed the same way. The diagnostic table does not mention a wrong PR base.

Likely root cause: `createPr` in `src/adapters/forgejo/forgejo-pr.ts` derives the slug with `/^mission\/(task-\d+)/`, which is null for `px-` missions, so `resolvePrBase` cannot read the recorded `branch.mission/<slug>.parallixBase` (set to `rust-refactoring` here) and falls back to the primary branch.

Operator workaround: PATCH the PR base to `rust-refactoring`, then rerun `px integrate`, which resumed and succeeded.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 A mission PR is created with the mission's base branch, and an existing PR with another base is corrected before landing.
- [ ] #2 A base mismatch is named in the failure message.
<!-- AC:END -->
