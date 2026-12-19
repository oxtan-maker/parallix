---
id: TASK-2899
title: Make the suite-watchdog regression wait for descendant startup
status: done
assignee: [codex]
created_date: '2026-12-10 09:09'
labels:
  - bug
  - test-harness
dependencies: []
references:
  - test/integration/test-harness/unit-test-timeout-guard.test.ts
priority: high
---

## Fallback: PR submitted as magnus

Original user: opencode
Bootstrap failure reason: unknown

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
During the configured integration-local gate for px-0088.13, the TASK-2813 watchdog regression observed the watchdog diagnostic and then failed reading watchdog-pid-*/child.pid with ENOENT. Its 1,200 ms suite wall deadline starts before the synthetic Node worker has started the child or written the PID. Under host contention the fixture can be killed before that write, so this run never tested descendant cleanup. The same test is present on main. Keep the watchdog and CPU limits finite and preserve the descendant-cleanup assertion. Use a deterministic fixture readiness boundary and arrange cleanup on all paths. Production incident: Forgejo PR #1084, mission workflow fdd73870-1638-4efd-bc26-9907404138d7 on 2026-12-10. The case is suite watchdog terminates a low-CPU hang and its descendants (TASK-2813) in test/integration/test-harness/unit-test-timeout-guard.test.ts.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 The owning watchdog probe reproduces the startup race on the parent and passes after the fix, while still proving that the watchdog kills a real, already-started descendant.
- [ ] #2 The probe cleans up its own fixtures and retains finite CPU and wall bounds under the existing integration-local gate.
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
