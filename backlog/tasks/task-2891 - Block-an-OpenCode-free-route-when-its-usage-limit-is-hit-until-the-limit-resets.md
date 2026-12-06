---
id: TASK-2891
title: >-
  Block an OpenCode free route when its usage limit is hit, until the limit
  resets
status: backlog
assignee: []
created_date: '2026-12-06 18:36'
labels:
  - bug
  - agents
  - opencode
dependencies: []
references:
  - src/adapters/process/failure-normalization.ts
  - src/adapters/agents/agent-launch-outcome.ts
  - src/application/services/agent-limit.ts
  - src/adapters/agents/opencode.ts
  - docs/config.md
priority: high
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
When the OpenCode free DeepSeek route (opencode/deepseek-v4.1-flash-free) runs out of free usage, Parallix keeps choosing it. An exhausted free route is neither recorded as a usage limit nor blocked, so each new launch is wasted and the operator sees repeated failures or stalls instead of a clear block with a reset time.

Evidence (2026-12-06): OpenCode's server answered every request on the free route with HTTP 429, error type FreeUsageLimitError ("Free usage limit reached..."), and a Retry-After header of 20586 s, which ended exactly at the next 00:00 UTC. The official OpenCode TUI showed the same "Free limit reached" dialog. Because OpenCode treats the 429 as retryable, `opencode run --format json` printed nothing for 60 s, so Parallix would see no output and reroute without writing any block. Parallix's structured provider-failure classification reads status and code only from certain event shapes and has no knowledge of this error type or the Retry-After header.

Expected: a free-route usage limit is treated like any other agent usage limit. The exact route is blocked until the limit resets, other OpenCode routes and the paid fallback stay eligible, and `px status` names the blocked route and its expiry. Operators are not asked to configure anything extra.

Context for the implementer: the installed opencode binary matters. PATH resolved a 0.0.0-dev build while v2.4.4 works, and docs/config.md still pins 1.19.6. Start by capturing what the binary Parallix actually resolves emits when the route is limited (stdout events, stderr, exit code, how long it takes), then fix detection at its existing owner instead of adding a second detector. The free route resets daily, so a manual probe only works after 00:00 UTC; use a recorded transcript for tests, not a live call.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 A launch of the OpenCode free route that hits its usage limit ends as a recognized usage-limit failure, not as an unclassified failure or a silent no-output stall.
- [ ] #2 The failure's reset time comes from the provider's Retry-After value; when it is absent, the block ends at the next 00:00 UTC.
- [ ] #3 After such a failure, automatic selection skips exactly that route until the reset, other OpenCode routes stay selectable, and px status shows the provider, model and expiry of the block.
- [ ] #4 A launch pinned to the blocked route reports the block and stops instead of retrying.
- [ ] #5 A recorded limited-route transcript is retained as a failing test on the parent behavior and passes with the fix, in the existing failure-classification or agent-limit suite.
- [ ] #6 docs/config.md describes the free-route limit behavior, and its OpenCode version guidance matches what was verified.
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
