---
id: TASK-2892
title: >-
  Let an exact OpenCode route be chosen for draft, refinement and review like
  for execution
status: backlog
assignee: []
created_date: '2026-12-06 18:47'
labels:
  - agents
  - opencode
dependencies:
  - TASK-2891
references:
  - src/domain/agents.ts
  - src/interfaces/web/transport-validators.ts
  - src/adapters/cli/commands/draft-preparation.ts
  - src/adapters/cli/commands/draft-workflow-support.ts
  - src/adapters/config/product-config.ts
  - src/adapters/agents/opencode.ts
  - config/agents.json
  - docs/config.md
priority: high
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
An operator can pin an exact provider route such as opencode:opencode/deepseek-v4.1-flash-free only when starting execution (`px active --implementer`, and the web start-mission action). Draft, refinement and review accept an agent family only, so every other agent family is chosen the same way at every step while a registered OpenCode route is not.

Observed 2026-12-06: `px draft task-2891 --agent opencode` pinned the opencode family with no model, because `adapters.agents.models` has entries for codex and custom but none for opencode. The launch ran plain `opencode run` with no `-m`, so OpenCode used its own default model (alibaba/qwen4-35b-a3b through the operator's Vercel gateway), which was rate-limited at 5 requests per minute. The registered free route was never used. The draft usage line is `px draft <slug> [--agent <family>]`, the web transport validator accepts an exact route only for `active:execute`, and `config/agents.json` lists the free route only under the active step.

Goal: a route registered under `adapters.agents.routes` behaves like any other agent choice at every step where an agent is chosen. The operator can pin it, it can appear in a step's eligible list, and Parallix launches exactly that provider and model. A family pin that resolves to no configured model must say so instead of silently using the runner's own default.

Out of scope: detecting usage limits on the route (TASK-2891, which this task depends on), new routes, and changing which agents are eligible by default.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 `px draft` and the web draft and refine actions accept a registered exact route, and the launched opencode process receives that route's provider and model.
- [ ] #2 Review accepts a registered exact route as a reviewer pin and as an eligible-list entry, using the same route syntax as execution.
- [ ] #3 A route that is not registered, or an eligible-list entry that does not parse as a route or family, is refused with a message naming the offending value, for every step.
- [ ] #4 Pinning an agent family that has no configured model reports that no model is configured instead of launching the runner with its own default model.
- [ ] #5 Route parsing, registration and eligibility checks have one owner shared by all steps; no step keeps its own copy of the check.
- [ ] #6 A route that is already blocked is refused or skipped at draft, refinement and review exactly as it is at execution.
- [ ] #7 The route syntax and the steps that accept it are documented in docs/config.md and in the `px draft` and `px review` help text.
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
