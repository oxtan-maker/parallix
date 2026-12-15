---
id: TASK-2904
title: Schedule missing tests when agent approval covers a moved candidate
status: backlog
assignee:
  - codex
created_date: '2026-12-15 19:10'
updated_date: '2026-12-15 19:25'
labels:
  - bug
dependencies: []
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Workz task-0033.05 and task-0025.04 return from integrate after the round banner with covered agent approval.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [x] #1 Covered candidates advance to outstanding checks without bypassing verification.
<!-- AC:END -->

## Implementation Plan

<!-- SECTION:PLAN:BEGIN -->
Trace policy inputs, reproduce in the owning suite, fix coverage handling and verify both dry runs.
<!-- SECTION:PLAN:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Goal check | Evidence
--- | ---
Retain only covered agent approval after tests repair | src/application/verification-policy/history-adapter.ts:443 and test/unit/application/verification-policy/history-adapter-repair-replay.cases.ts:38, a policy tests repair joins its failed run before replaying the eligible verdict. Assertion at line 72 failed before the fix and passed afterward.
Verify routing | Installed px integrate --dry-run selects tests before operator approval for both Workz checkouts. No landing attempted.
Checks | 223 focused tests passed, typecheck, production lint, build and diff check passed. Repository ESLint excludes test cases. Applying production rules separately flags existing node:test registrations. Full gate pending.

Drafting under Parallix for formal review. The previous status tracked local work only. The existing patch will be applied at activation.
<!-- SECTION:NOTES:END -->

## Final Summary

<!-- SECTION:FINAL_SUMMARY:BEGIN -->
Preserve the covered agent approval in scheduling after a tests repair without replaying another verdict. Updated README and verified both affected candidates with the rebuilt CLI.
<!-- SECTION:FINAL_SUMMARY:END -->

## Definition of Done
<!-- DOD:BEGIN -->
- [ ] #1 Verification gate ran and passed on the final tree with captured proof rather than an unverified claim
- [ ] #2 Lint and static analysis report clean on every changed file
- [x] #3 No focused or unannotated skipped tests were introduced (no .only and no bare .skip)
- [x] #4 Final checkpoint Goal Check table cites real evidence using file:line references and test names
- [x] #5 Docs updated to reflect any workflow or user-facing behavior change
- [x] #6 Bug-labeled missions include a red-to-green reproduction test that fails before the fix and passes after
<!-- DOD:END -->
