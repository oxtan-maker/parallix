# ADR 0057: Verification tiers and trust boundaries

**Status:** Accepted. Workflow E2E is the only test tier; the unit and integration tiers and coverage collection are retired (cutover 2026-12-20).

**Date:** 2026-09-12

**Task:** TASK-2500.04

## Current test strategy

**Use workflow E2E for new behavior and regressions in Parallix.** Extend
the owning journey. Do not add unit or integration tests, restore retired
suites or target code coverage.

- Start from [use cases](../use-cases.md). Inspect the production path,
  current assertions and [incidents](../../evidence/workflow-regressions/incidents.tsv).
  Prioritize failures that stall work or require a workaround. For bugs,
  retain a focused reproduction that fails on the parent and passes with the fix.
- Exercise the real CLI, Markdown prompts, isolated Git and SQLite through
  the [shared fixture](../../test/fixtures/workflow-scenario.ts). Script
  agent launches, Forgejo and other external operations explicitly. Fail on
  missing or unexpected calls. Verify persisted results and the next action
  from a fresh process. Keep a few web happy paths on the same backend and
  scripts. Live models belong in local agent smoke.
- Run independent journeys in parallel. Aim to finish build and tests in
  4–6 minutes alongside agent review. All journeys share
  [one vCPU budget](../verification-profiling.md#workflow-cpu) across all phases.
  Follow the [suite rules](#suites-and-runs)
  for isolation and registration. Identify the surviving defense for each retired assertion
  or explain the loss in the PR. We accept fewer edge cases in the hope of
  preventing more P0/P1 stops. Compare future deliveries with the
  [baseline below](#options-considered).

The gates are build, audit, static analysis with the repository rules, the
scripted journeys including the browser happy paths, parallel real-agent smoke,
and SonarQube source analysis without coverage. Only the operator changes
gates.

## Options considered

| Option | Clean-runner reliability | Coverage retained | Classification drift | Operational cost | P0/P1 bug % | Decision |
|---|---|---|---|---|---|---|
| Keep one integration suite | Low: workstation and agent dependencies stay mixed in | High locally | None, but no hosted lane | Low | Unknown | Reject |
| Hosted suite with a local-only exclusion list | High initially | High | Unsafe: new boundary tests enter CI by default | Low | Unknown | Reject |
| Capability detection and runtime skips | Variable: one command proves different things on different machines | Partial | Hidden in skip conditions | Medium | Unknown | Reject |
| Explicit CI-safe and local registries | High | High | Fails closed on unclassified tests | Small ongoing classification cost | 17.9% | Retired |
| E2E-focused testing | Depends on workflow dependencies | Reduced. Fewer edge cases and no coverage checks. | Fails closed on unregistered suites | One run to maintain | 0.5–3% (based on WrGroceries and Strata data) | **Adopt** |

From November 15 to the December 18, 2026 snapshot, 45 of 252
[Parallix deliveries](../metric-contract.md) repaired major workflow stops.
Count each repair once and exclude intentional stops. P0 blocks a workflow,
P1 has a workaround. The comparison counts commits (WrGroceries 10/2,073,
Strata 38/1,301), so it cannot establish the effect of testing.

Positive registries keep the decision explicit: a new suite runs nowhere until
a reviewer registers it, instead of silently inheriting hosted CI membership.

## Suites and runs

| Run | Command | Contents | Dependencies |
|---|---|---|---|
| Scripted journeys | `npm test` | Every suite in `WORKFLOW_E2E_TESTS`, including the web happy paths | Checkout, temporary state, loopback sockets and standard runner tools. No credentials, model, provider or Forgejo. |
| Repository rules | `npm run test:repository` | Everything below `test/repository/`: repository rules, packaging, script and runner guards | Same as above |
| Live agents | their own commands | `LIVE_E2E_TESTS`: real agents, Jev, Docker Forgejo | Operator state and models; local only |

Paths declare the level (`test/e2e/`, `test/repository/`) and the
[registry](../../test/lib/test-categories.ts) names which `e2e/` suites run
where. An unregistered, doubly registered or dangling entry fails verification.
Registration alone does not run a suite; the commands select them.

The scripted journeys run in one process tree with one worker count and one
[shared CPU budget](../../test/lib/test-cpu-budgets.json) (user plus system, including setup,
teardown and waited children), enforced locally and suspended on GitHub-hosted
runners. Each case keeps its own CPU limit. Workers default to six, bounded by
the host; `PARALLIX_TEST_CONCURRENCY` overrides them. A run that exceeds the
budget fails with passing assertions. Wall deadlines and the runner's watchdog
bound hangs and leaked workers. Each case owns isolated fixtures and cleanup on
success, failure, timeout, signal and child exit.

Use the existing suite unless no owner exists or a cohesive split is needed.
Name suites and helpers by contract. Keep task IDs in cases or comments.

### Memory boundary

The runner (`npm test`, `npm run test:repository` and every gate that calls
them) launches the whole test process tree inside one finite, kernel-enforced
memory limit, with swap capped, and stays outside it to report a breach. A
per-process V8 heap cap is not a substitute: it bounds neither native
allocations nor descendants. The boundary is Linux cgroup v2 through a delegated
user manager. When enforcement is unavailable the run fails; only an explicit
opt-out, or a GitHub-hosted runner with a printed notice, runs unbounded.
Operator guidance: `docs/test-memory-containment.md`.

## Relationship to existing decisions

- ADR 0041 remains authoritative for pre-merge gate selection and execution.
  This ADR classifies tests; it does not replace the local integration pipeline.
- ADRs 0043 and 0045 remain authoritative for branch targets and integration
  modes. Hosted CI evaluates a revision but does not make a hosted branch or
  Forgejo ref an ancestry, rebase, integration, or merge authority.
- ADR 0048's fail-closed lifecycle rules apply to declared checks. Local
  landing adds no implicit test run, and downstream CI owns shared integration
  validation.
- ADRs 0044 and 0046 continue to govern release verification and manual npm
  publication. A hosted test lane does not introduce CI-driven publication.

## Trust model

A green hosted run proves that a clean checkout builds and typechecks, the
repository rules hold, the scripted CLI and browser journeys pass against
scripted agents and Forgejo operations, and the packaged artifact is valid. It
does not prove workstation confinement, native executable packaging, external
operator-tool integrations, a real Forgejo lifecycle, or agent/model
connectivity. SonarQube analyses source without coverage.

A green local run additionally applies the CPU and memory limits. Only the
real-agent lane proves that Parallix can launch a configured agent against a
reachable model and consume its output.

Therefore a green hosted check is necessary but not sufficient for merge. The
repository's configured pre-integration gates remain authoritative.
