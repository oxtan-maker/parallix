---
id: TASK-2919
title: Update vulnerable transitive dependencies from the January 2027 advisories
status: done
assignee: [codex]
created_date: '2027-01-02 00:11'
labels:
  - dependencies
dependencies: []
priority: high
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Replaces TASK-2918, which was labelled `bug` and so demanded a reproduction test that does not fit a dependency update.

`pnpm audit --audit-level=high` fails on main (c27f23b98): 13 advisories, 5 high. It blocks the pre-integration `dependency-audit` gate for every mission.

Required resolutions: ws >=8.23.4, js-yaml >=4.3.3, minimatch >=11.0.25, semver >=7.8.6, @isaacs/nonrecursive-glob-match >=1.1.11. Existing overrides live in pnpm-workspace.yaml (earlier rounds: 0e5dc3cbf, f91fda52e, 217723bf3).

Change only package.json, pnpm-workspace.yaml and pnpm-lock.yaml, in one cherry-pickable commit. Add no test: a suite test calling the live advisory service duplicates the gate. Proof is `pnpm audit` failing before and passing after, with no new audit exceptions.
<!-- SECTION:DESCRIPTION:END -->

## Definition of Done
<!-- DOD:BEGIN -->
- [ ] #1 Verification gate ran and passed on the final tree with captured proof rather than an unverified claim
- [ ] #2 Lint and static analysis report clean on every changed file
- [ ] #3 No focused or unannotated skipped tests were introduced (no .only and no bare .skip)
- [ ] #4 Final checkpoint Goal Check table cites real evidence using file:line references and test names
- [ ] #5 Docs updated to reflect any workflow or user-facing behavior change
- [ ] #6 Bug-labeled missions include a red-to-green reproduction test that fails before the fix and passes after
<!-- DOD:END -->
