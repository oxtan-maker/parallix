---
id: TASK-2891
title: >-
  Block an OpenCode free route when its usage limit is hit, until the limit
  resets
status: done
assignee: [claude]
created_date: '2026-12-06 18:36'
updated_date: '2026-12-06 18:44'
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
  - test/unit/adapters/agents/opencode-launch-contract.test.ts
priority: high
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
When the OpenCode free DeepSeek route (opencode/deepseek-v4.1-flash-free) runs out of free usage, Parallix keeps choosing it. An exhausted free route is neither recorded as a usage limit nor blocked, so each new launch is wasted and the operator sees repeated failures or stalls instead of a clear block with a reset time.

Evidence (2026-12-06): OpenCode's server answered every request on the free route with HTTP 429, error type FreeUsageLimitError ("Free usage limit reached..."), and a Retry-After header of 20586 s, which ended exactly at the next 00:00 UTC. The official OpenCode TUI showed the same "Free limit reached" dialog. That run used an old 0.0.0-dev opencode build, where `opencode run --format json` printed nothing for 60 s because OpenCode treats the 429 as retryable. Parallix would then see no output and reroute without writing any block. Parallix's structured provider-failure classification reads status and code only from certain event shapes and has no knowledge of this error type or the Retry-After header.

Supported binary: OpenCode 2.4.4 is the version Parallix now targets. Only 2.x can use the free route, and Parallix launches `opencode run --auto --format json` with the prompt on stdin (the 1.x flags --pure and --dangerously-skip-permissions are gone; docs/config.md documents this). The 60 s silent hang was observed on the old build and has not been re-checked on 2.4.4.

Expected: a free-route usage limit is treated like any other agent usage limit. The exact route is blocked until the limit resets, other OpenCode routes and the paid fallback stay eligible, and `px status` names the blocked route and its expiry. Operators are not asked to configure anything extra.

Context for the implementer: start by capturing what OpenCode 2.4.4 actually emits when the free route is limited (stdout events, stderr, exit code, how long it takes), then fix detection at its existing owner instead of adding a second detector. The free route resets daily at 00:00 UTC, so a live probe only works while the limit is active, after the route is used up. Use a recorded transcript for tests, not a live call.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 A launch of the OpenCode free route on OpenCode 2.4.4 that hits its usage limit ends as a recognized usage-limit failure, not as an unclassified failure or a silent no-output stall.
- [ ] #2 The failure's reset time comes from the provider's Retry-After value; when it is absent, the block ends at the next 00:00 UTC.
- [ ] #3 After such a failure, automatic selection skips exactly that route until the reset, other OpenCode routes stay selectable, and px status shows the provider, model and expiry of the block.
- [ ] #4 A launch pinned to the blocked route reports the block and stops instead of retrying.
- [ ] #5 A recorded limited-route transcript from 2.4.4 is retained as a failing test on the parent behavior and passes with the fix, in the existing failure-classification or agent-limit suite.
- [ ] #6 docs/config.md describes the free-route limit behavior and its reset.
<!-- AC:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Recorded OpenCode 2.4.4 transcript (2026-12-06, px draft task-2891 --agent opencode, `opencode run --auto --format json`): when the provider answers 429, opencode does not emit an `error` event or exit. It emits repeated `{"type":"retry","attempt":N,"nextRetryAt":<epoch ms>,"retryAfterMs":<ms>,"error":{"type":"provider.rate-limit","status":429,"message":"...","response":{"body":"..."}}}` events and keeps waiting, with the delay growing (8 s, then 57 s). The launch only ended because the operator pressed Ctrl-C (SIGTERM, 'Stopped by operator'). That case was a per-minute Vercel gateway limit on opencode's default model, not the free route, but it shows the shape the classifier must handle: a typed `retry` event carrying status 429 and a retry delay, with no terminal error. Detection must treat the retry event as the usage-limit signal, and must not wait for a process exit that never comes.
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
