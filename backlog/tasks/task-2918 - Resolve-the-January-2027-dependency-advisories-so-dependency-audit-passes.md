---
id: TASK-2918
title: Resolve the January 2027 dependency advisories so dependency-audit passes
status: backlog
assignee: []
created_date: '2027-01-02 00:04'
labels:
  - bug
dependencies: []
priority: high
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
`pnpm audit --audit-level=high` fails on main (c27f23b98), observed 2027-01-01: 13 advisories, 5 high. It blocks the pre-integration `dependency-audit` gate for every mission (seen on task-2916, PR #1156).

- high: ws 8.23.1, needs >=8.23.4 (via @earendil-works/pi-coding-agent and @google/genai)
- high: js-yaml 4.3.2, needs >=4.3.3 (via eslint)
- moderate and low: minimatch 11.0.8 (needs >=11.0.25), semver 7.8.5 (needs >=7.8.6), @isaacs/nonrecursive-glob-match 1.1.0 (needs >=1.1.11), via @typescript-eslint

Existing overrides live in pnpm-workspace.yaml. Earlier rounds: 0e5dc3cbf, f91fda52e, 217723bf3.

Deliver the fix as one self-contained commit on the mission branch, limited to dependency manifests and lockfile where possible, so another mission can cherry-pick it.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 pnpm audit reports no high or moderate advisories, with no new audit exceptions
- [ ] #2 The dependency change is one cherry-pickable commit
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
