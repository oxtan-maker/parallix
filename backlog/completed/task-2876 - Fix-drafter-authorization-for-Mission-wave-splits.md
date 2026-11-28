---
id: TASK-2876
title: Fix drafter authorization for Mission wave splits
status: done
assignee: [codex]
created_date: '2026-11-27 12:08'
labels:
  - bug
dependencies: []
priority: high
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
A Codex drafter owning the live draft operation for px-0082 authored its Large parent contract, then all three attempts to run px split failed with Inherited workflow does not own this mission. The documented draft workflow requires the drafter to create the wave. The px-0078 drafter had the same failure and completed the split only after removing inherited operation metadata, which bypassed the ownership check. This recurs from archived TASK-2869.

The inherited write guard checks the operation's mission ID and generation. The SQLite wave transaction writes the parent and then authorizes each newly minted child by its own ID, so an otherwise valid split rolls back. Make the existing wave conversion authorize creation of the validated children through the owned parent during the same atomic write. Preserve operation generation checks, version checks, and the scope of authorization for ordinary Mission writes.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 A drafter with the current operation generation can run px split on its owned Large Mission with the normal inherited environment and read back the parent wave, all children, and their dependencies.
- [ ] #2 A stale generation or an operation for another Mission cannot split the parent. Inherited authorization still refuses ordinary writes to another Mission, including a child owned only through the wave relationship.
- [ ] #3 A failed split leaves the versioned parent and all child records unchanged. A focused regression in the existing owning suite fails on the parent revision and passes with the fix.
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
