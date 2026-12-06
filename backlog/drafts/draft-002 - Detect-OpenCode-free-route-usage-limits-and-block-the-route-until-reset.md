---
id: DRAFT-002
title: Detect OpenCode free-route usage limits and block the route until reset
status: Draft
assignee: []
created_date: '2026-12-06 18:31'
labels:
  - bug
dependencies: []
references:
  - src/adapters/process/failure-normalization.ts
  - src/adapters/agents/agent-launch-outcome.ts
  - src/application/services/agent-limit.ts
  - docs/config.md
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
OpenCode's free DeepSeek route (opencode/deepseek-v4.1-flash-free) answers HTTP 429 with error type FreeUsageLimitError ("Free usage limit reached...") and a Retry-After header (observed 20586s, ending exactly at the next 00:00 UTC). Parallix never records this as agent-quota, so the exhausted route stays eligible and is retried.

Observed 2026-12-06: with the 429 active and opencode retrying a retryable error internally, `opencode run --format json` printed nothing for 60 seconds. Parallix would see no output and take the NO_OUTPUT_TIMEOUT reroute-without-block path, which writes no block. The structured-event path in failure-normalization (providerEventFailure) reads status/statusCode only at the top of the error object, and nothing reads FreeUsageLimitError or the Retry-After header. Version matters: PATH resolved a 0.0.0-dev build while v2.4.4 works, so reproduce on the binary Parallix actually resolves.

Goal: an exhausted free route produces a typed agent-quota failure with a reset time, and the existing exact-route block keeps it out of selection until that reset.

First step: capture what the current opencode emits (stdout JSON, stderr, exit) when the free route is limited, then fix at the owning detection point rather than adding a parallel detector.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 A recorded FreeUsageLimitError 429 from the opencode launcher is classified agent-quota with the reset derived from Retry-After (or the next 00:00 UTC when absent)
- [ ] #2 The exact route opencode/opencode/deepseek-v4.1-flash-free is blocked until that reset and is skipped by automatic selection; other opencode routes stay eligible
- [ ] #3 A silent retry stall caused by this limit does not take the no-output reroute path without a block
- [ ] #4 A red-on-parent reproduction is kept in the owning failure-normalization or agent-limit suite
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
