---
id: TASK-2892
title: Every configured agent works at every step that chooses an agent
status: backlog
assignee: []
created_date: '2026-12-06 18:47'
updated_date: '2026-12-06 18:48'
labels:
  - agents
  - bug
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
Rule: an agent that Parallix lists as available must work at every step where Parallix chooses an agent: draft, refinement, execution, review and the repair and recovery launches. An agent that cannot run at some step is a defect, never a documented limitation.

Today that rule does not hold for the OpenCode free route. An exact route such as opencode:opencode/deepseek-v4.1-flash-free can be pinned only for execution (`px active --implementer`, and the web start-mission action). Draft, refinement and review accept an agent family only. `config/agents.json` lists the route only under the active step. Every other agent is chosen the same way at every step; this one is not.

Observed 2026-12-06: `px draft task-2891 --agent opencode` pinned the opencode family with no model, because `adapters.agents.models` has entries for codex and custom but none for opencode. The launch ran plain `opencode run` with no `-m`, so OpenCode used its own default model (alibaba/qwen4-35b-a3b through the operator's Vercel gateway), which was rate-limited at 5 requests per minute. The registered free route was never used, and nothing told the operator. The draft usage line is `px draft <slug> [--agent <family>]`, and the web transport validator accepts an exact route only for `active:execute`.

Goal: close this class, not only this route. Any agent family or registered route is accepted, launched with exactly its configured provider and model, blocked and unblocked, and reported the same way at every step. A combination that cannot work is found when configuration is loaded or when the choice is made, with a message naming the agent, the step and the missing piece, and never at launch time as an unexplained wrong model or stall.

Out of scope: detecting usage limits on a route (TASK-2891, which this depends on) and changing which agents are eligible by default.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 For every agent family and every registered route, a pin and an eligible-list entry are accepted at draft, refinement, execution, review and the repair and recovery launches, using one syntax, on both the CLI and the web UI.
- [ ] #2 At every step the launched process receives exactly the chosen agent's provider and model; no step falls back to a runner's own default model.
- [ ] #3 A family or route that cannot run at a step (no configured model, unregistered route, unparsable entry) is refused when configuration is loaded or the choice is made, with a message naming the agent, the step and what is missing.
- [ ] #4 Blocks, usage limits and availability apply to an agent identically at every step, so a blocked route is skipped or refused at draft, refinement and review exactly as at execution.
- [ ] #5 Route parsing, registration and eligibility checks have one owner shared by every step; no step keeps its own copy.
- [ ] #6 One test enumerates the agents and steps from the configuration and fails when any combination is not accepted, so a new agent or step cannot ship with a gap.
- [ ] #7 The accepted syntax and the steps it applies to are documented in docs/config.md and in the `px draft`, `px active` and `px review` help text.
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
