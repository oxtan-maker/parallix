---
id: TASK-2908
title: Restore automatic workflow E2E offloading to kub and kub2 with local fallback
status: backlog
assignee: []
created_date: '2026-12-21 15:18'
labels:
  - bug
  - verification
  - e2e
dependencies: []
priority: high
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Restore the cross-mission parallelism of PX-0115 for the current scripted workflow E2E suite. Commit 065046c31 dispatched a complete covered integration batch to the first available SSH host, with one slot each on kub and kub2 and a workstation fallback. The E2E migration in 6b80b8c90 removed that dispatcher along with the retired integration tier. The workflow gate now acquires the single local test slot before npm test starts. During TASK-2906, PX-0128.01 held that slot while both SSH hosts were reachable and ran no Parallix tests.

Make placement happen before contention for the workstation slot. Reuse the current admission and runner owners, consulting the previous dispatcher for host selection, isolated checkout transfer and cleanup. Keep the existing workflow gate, suite membership, browser journeys, evidence and shared CPU budget. Scale across concurrent Missions by placing each complete run on one host. Leave mission-declared handoff checks, live agent smoke, other gates and hosted CI unchanged. Do not restore retired test tiers or coverage.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 An ordinary workflow E2E gate automatically tries kub and kub2 without new operator setup, even when the local test slot is occupied. Remote runs do not consume the workstation slot.
- [ ] #2 Three simultaneous eligible Missions can run on kub, kub2 and the workstation concurrently, one per host. A busy or unreachable host cannot stall a free peer. If neither remote accepts within a bounded wait, use the existing local admission queue. Reconsider remote availability on the next run.
- [ ] #3 Run each candidate once in isolation with the correct revision, build and dependencies. Return its verdict, diagnostics and CPU accounting to the originating Mission. A failing remote test stays failed. Cancellation or connection loss must not produce a false pass, duplicate work or a leaked slot.
- [ ] #4 Report the selected host and fallback reasons in gate output. Document placement and recovery. Extend the owning scripted workflow journey to reproduce local serialization before the fix and verify concurrent placement, fallback, failure propagation and cleanup without requiring live SSH hosts.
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
