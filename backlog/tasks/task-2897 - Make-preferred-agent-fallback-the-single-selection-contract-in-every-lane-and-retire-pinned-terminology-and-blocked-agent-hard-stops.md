---
id: TASK-2897
title: >-
  Make preferred-agent fallback the single selection contract in every lane and
  retire pinned terminology and blocked-agent hard stops
status: backlog
assignee: []
created_date: '2026-12-08 09:57'
updated_date: '2026-12-10 08:53'
labels:
  - bug
  - agents
  - review
dependencies: []
references:
  - src/adapters/agents/agents.ts
  - src/adapters/agents/agent-launch-context.ts
  - src/adapters/agents/agent-launch-preparation.ts
  - src/adapters/agents/launcher-selection.ts
  - src/adapters/review/review-loop.ts
  - src/application/review-loop/implementer-phase.ts
  - src/application/review-loop/round.ts
  - src/application/review-loop/reviewer-phase.ts
  - README.md
  - docs/use-cases.md
  - docs/config.md
  - >-
    backlog/completed/task-2837 -
    Treat-explicit-reviewers-as-preferred-with-runtime-fallback.md
priority: high
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
## Incident (2026-12-08, task-2894)

`px review task-2894` passed review, then died launching the act-on-review implementer:

```
[FAIL] Could not launch implementer agent (claude): Pinned agent "claude" cannot run this step: family currently blocked by the block authority
```

claude hit its usage quota and was correctly recorded in `agent_blocklist` (`typed: agent-quota`). The act-on-review implementer launch treats claude as **pinned**, so instead of failing over to the next eligible agent the launcher throws `PinnedAgentUnavailableError` and the workflow stops — even though other eligible agents exist. This contradicts the documented contract and blocks the mission for no user-owned reason.

## Documented contract (what must happen instead)

README, "Fail over automatically when an agent hits its usage limit": Parallix records a timed block for the resolved model/provider route (or the family when the route is unknown) and **retries with the next eligible agent**, reporting exhaustion only if none can run. README example: "If the chosen family hits its usage cap mid-run, Parallix blocks it and retries on the next eligible family." use-cases UC-2 "Continue after an agent usage limit": recognize the temporary limit, preserve the mission state, and **try another eligible agent family**; report that condition clearly only if no eligible family remains.

So a blocked agent must never stop the workflow while another eligible agent can run. Every stop-on-blocked path must be brought in line with this.

## Root cause

1. `src/adapters/agents/agents.ts` `resolveLoopOptions()`: `const pinnedAgent = opts.pinnedAgent ?? opts.agentRoute !== undefined;` — **any launch carrying an exact `agentRoute` is auto-pinned.**
2. task-2892 (`026585b2e`, "Carry the chosen route to draft, refinement and review launches") made the act-on-review implementer carry its exact route. That commit's own message says "Routes are preferred, not pinned, so a blocked or unavailable route falls back" — but the code auto-pins any route, so intent and implementation contradict.
3. Carried route → auto-pin → claude quota-blocked → `refuseBlockedLaunch` → `refuseFallbackWhenPinned` → `PinnedAgentUnavailableError`. That explicit-fail branch (`if (pinnedAgent && agentOverride) throw ...`) is the single point that stops the run.

## History: task-2837 did half this job

task-2837 (`b38e54252`, "Treat explicit reviewers as preferred with runtime fallback") introduced `preferredAgent` ("Attempt the explicit `agent` first, then retain the normal bounded fallback path") and `preferredReviewer`, deleted the reviewer hard-fail, and renamed `pinnedReviewer` → `preferredReviewer`. It **deliberately scoped to the reviewer lane only**: "Do not weaken pinned ownership for mutating implementers, conflict resolution, repair authority, or any other lane." The implementer/mutating lanes therefore still carry `pinnedAgent`, `PinnedAgentUnavailableError`, and the route auto-pin. That residual is this bug.

## Desired behaviour

`preferredAgent` semantics — prefer the explicit agent, fall back through the bounded eligible path when it is blocked/unavailable/quota-exhausted — become the **single agent-selection contract in every lane**: active/implementer, act-on-review, repair, conflict-resolution, draft, and review.

- **Remove or rename `pinned`.** The `pinnedAgent` option and the `pin`/`pinned` terminology in the selection path are removed or renamed to the preferred/recommended vocabulary so the code states preferred-first semantics. No compatibility alias that leaves behaviour pinned underneath (task-2837 rule).
- **Delete the hard-fail.** `PinnedAgentUnavailableError` and the `refuseFallbackWhenPinned` explicit-fail branch go away; a blocked preferred agent reroutes through the existing block authority and `selectAgent` fallback exactly as the README describes.
- **Delete the route auto-pin.** `opts.agentRoute !== undefined → pinned` is removed; carrying an exact route expresses preference, not ownership.
- **Every stop-on-blocked conforms to the README.** Audit every path that stops because an agent is blocked; each must fail over to the next eligible agent and only report exhaustion when none can run. The exhaustion report is the only legitimate stop, and it must name the blocked agents and the reason.

"Preferred" is a soft preference. It is acceptable — and expected — that a preferred agent does **not** grant mutating ownership by itself. But the preferred+fallback behaviour must work everywhere, and the genuine constraints that today ride on the word "pin" (reviewer independence, mutating ownership) must be preserved under honest names, not silently dropped.

## Behaviours that must not regress

- **Reviewer independence** (README defence-in-depth #6): the implementing family cannot approve its own work; two independent reviewers when two families can run. The protective effect of today's `pinnedAgent: true` for parallel/separate reviewer selection (reviewer-phase.ts, round.ts rebound) must survive under a truthful name (e.g. a separate/independent-reviewer constraint), not be deleted.
- **Mutating ownership**: the implementer owns the mutating worktree; a fallback agent must not silently inherit mutating-ownership semantics. Preserve whatever real invariant exists today, under an honest name.
- **Block authority**: quota/provider blocks still persist and are still enforced (`agent_blocklist`, timed blocks). Failover must not bypass, clear, or weaken a block.
- **Exhaustion reporting**: when no eligible agent can run, the existing exhaustion path (`agentPoolExhaustedError` / "All eligible agents ... are blocked") reports clearly. That is the only stop-on-blocked that remains.
- **task-2837 reviewer behaviour**: explicit `--reviewer` stays preferred-first with runtime fallback; its regression cases stay green.

## Guardrails against slop

- One selection contract. Do **not** add a new `recommendedAgent` variable, port, strategy object, wrapper, flag, config key, or env override. Reuse/extend `preferredAgent`; delete `pinnedAgent`.
- Do **not** weaken reviewer independence or mutating ownership to achieve uniformity. A genuine hard constraint that must remain gets an honest name, never "pin".
- Do **not** add a verification gate.
- Extend the owning suites: the agent-launch contract, the review-launcher family contract, and the reviewer-selection suites. Create no new suite file unless no owner exists. Integration cases stay ≤3.5 s and use temporary/disposable state — never real provider quota, real Forgejo, or live mission history.
- Evidence cites suite + test title and command + exit status, never commit SHAs.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 Reproduction (red on parent, green with fix): a preferred implementer carrying an exact route is quota-blocked; the act-on-review launch fails over to the next eligible agent and the mission continues instead of throwing `PinnedAgentUnavailableError` (the task-2894 incident)
- [ ] #2 `pinnedAgent`, `PinnedAgentUnavailableError`, the `refuseFallbackWhenPinned` explicit-fail branch, and the route auto-pin (`opts.agentRoute !== undefined → pinned`) are removed or renamed to preferred vocabulary; no production caller remains and grep shows no leftover `pin`/`pinned` in the selection path
- [ ] #3 Preferred + bounded fallback works in every lane: active/implementer, act-on-review, repair, conflict-resolution, draft, and reviewer each prefer the explicit agent and fall back when it is blocked or unavailable
- [ ] #4 An audit of every stop-on-blocked path shows each now fails over to the next eligible agent; the only remaining stop is the exhaustion report, which names the blocked agents and reason (README-conformant)
- [ ] #5 Reviewer independence preserved: the implementing family still cannot approve its own work; parallel/separate reviewer separation keeps its effect under a renamed (non-`pin`) constraint; task-2837 reviewer-preference regression cases stay green
- [ ] #6 Mutating-ownership invariant preserved under an honest name: a fallback agent does not silently acquire the preferred agent's mutating ownership; the existing invariant's assertions stay green
- [ ] #7 Block authority still enforced: a quota/provider block still persists and is respected; failover does not clear or bypass it
- [ ] #8 Docs (README, use-cases, config.md, operator-setup) describe preferred-first fallback and fail-over-on-blocked as current behaviour, with no `pin` terminology for a soft preference
<!-- AC:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Second production reproduction on px-0088.13 (Forgejo PR #1084, Parallix 1.5.746). Round 1 was approved by Claude and custom. The integration-ci gate then hit a CPU limit and requested a TESTS-only repair. With opencode/deepseek-v4.1-flash-free quota-blocked and Codex available, three review resumes stopped before a launch with `Pinned agent "opencode" cannot run this step: excluded by active agent policy`. Reproduce the approved-round TESTS-only path as well as a generic route launch. The documented override `px review px-0088.13 --implementer codex` was refused with `Revoke the approved review before recording a different implementer`. Preserve reviewer independence, existing approval on unchanged code, and the original test receipt when retrying verification. Retained run: `px history px-0088.13 show run:workflow-62d151b8-9c3e-4385-8725-458b5a0881e6:stdout@0+1170`.
<!-- SECTION:NOTES:END -->

## Definition of Done
<!-- DOD:BEGIN -->
- [ ] #1 Manual e2e in a disposable fixture (temporary state, a controlled blocked preferred agent, no real provider quota, no live mission history): a blocked preferred implementer fails over to the next eligible agent and the mission proceeds to review; exhaustion is reported only when no eligible agent remains
- [ ] #2 Verification gate ran and passed on the final tree with captured proof rather than an unverified claim
- [ ] #3 Lint and static analysis report clean on every changed file
- [ ] #4 No focused or unannotated skipped tests were introduced (no .only and no bare .skip)
- [ ] #5 Final checkpoint Goal Check table cites real evidence using file:line references and test names
- [ ] #6 Docs updated to reflect the workflow behaviour change
<!-- DOD:END -->
