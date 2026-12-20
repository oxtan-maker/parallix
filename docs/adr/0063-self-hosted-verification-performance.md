# ADR 0063: Self-hosted verification performance

**Status:** accepted operational decision — retain direct verification; Nx and compile-once execution not adopted

**Date:** 2026-09-29

**Scope:** Development of the Parallix repository, not repositories using Parallix.

## Context

The objective is ten concurrent missions instead of five without multiplying verification CPU demand. Recent local optimizations require a new baseline; previous integration timings measured wall time, not CPU consumption.

Queueing reduces contention, not necessarily computation. Compilation caches are not test-result caches. Shards depending on the entire application still invalidate together.

Verification tools belong to the developed repository. Parallix must not impose a competing build system or scheduling policy on iOS or other client projects.

## Options considered

| Option | Advantages | Costs / risks | Position |
|---|---|---|---|
| Existing scripts and targeted optimization | No tool migration; preserves execution behavior | Repeated computation and broad invalidation remain possible | Control baseline |
| Nx Core around existing commands | Incremental adoption; input-based task caching and output restoration; shared worktree cache [1], [2] | Requires complete inputs; coarse targets may miss on every source change; shared caching does not establish global scheduling | Evaluate first, not selected |
| moon / Turborepo | Alternative task-cache approach without rewriting the application | Same granularity problem; worktree behavior and migration cost need comparison | Retain as lightweight alternatives |
| Bazel with JavaScript rules and an existing execution backend | Explicit action model and shared result infrastructure | More target modeling and adaptation of host-sensitive tests | Revisit if lightweight adoption is insufficient |
| Dagger / BuildXL / Pants / Buck2 | Alternative environment, dependency-tracking, or execution models | Additional integration work; no Parallix-specific comparative measurement | Retain for subsequent evaluation |
| Rust / Go or another application-stack migration | Could reduce demonstrated application execution overhead | Rewrite and compatibility cost; language choice alone does not establish correct test-result reuse | Separate decision requiring hotspot evidence |

## Decision

Keep the CPU-usage guards and direct verification. The scripted journeys run once per compatible clean candidate under one whole-run CPU budget and one worker count; the unit and integration tiers, coverage and the shared-process unit hybrid are retired with ADR 0057's cutover. Do not adopt Nx: its useful warm hits require unchanged inputs, while a source change invalidates the whole target. Measured: a warm hit on an unchanged covered unit target cost 1.06 CPU seconds against 638 cold, but a one-line source change reran everything, and ten ordinary-development candidates used 4,783 CPU seconds grouped versus 4,423 direct (+8.1%) before 4,444 seconds of parent preparation. Compile-once ESM execution halved unit CPU in a trial but failed parity (generated files tripped the architecture and packaging guards, some imports resolved only under tsx), so it was not adopted either.

Preserve test frameworks, source layout, product runtimes, and verification obligations. No product cache/scheduler, shipped Nx dependency, Cloud service, or remote worker.

Task reuse requires matching complete inputs and restored artifacts. It cannot restore another mission's approval: active/review reuse remains scoped to its clean mission checkout and compatible inputs, with bookkeeping and completed rebases preserving proof. Dirty snapshots cannot reuse or publish evidence. Live checks and mandatory side effects remain fresh.

### Performance and liveness are separate contracts

The parent-side reporter sees elapsed durations, not the CPU used by isolated file workers. Measure each case inside its file worker and prove the hook and non-overlap assumptions. For the run, use validated process accounting on both Linux and macOS: POSIX `wait4`/`getrusage` can report a waited-for child and the descendants it waited for. Prove child and grandchild inclusion and reject escaped or unaccounted work. A Linux cgroup's `cpu.stat` can be an optional cross-check, not a required dependency. [3], [4], [5], [6]

Keep finite independent wall deadlines for hangs, stalled I/O, cancellation, and elapsed-time behavior. Do not relabel wall-time values as CPU. Missing CPU measurements are failures, not zero usage.

The [runner policy](../../test/lib/test-cpu-budgets.json) sets one budget for the scripted process tree. Each test also has a finite CPU limit that includes teardown and waited descendants. Overlapping siblings cannot share a counter. Retune limits from current CPU measurements with explicit margin. [Measure CPU and elapsed time](../verification-profiling.md#workflow-cpu) together when choosing a worker count.

Local accounting requires a C compiler and installed Node N-API headers. Hosted timing suspension remains unchanged; local verification supplies performance enforcement. Independent wall watchdogs still terminate hangs and reclaim fixtures.

Execution groups do not require large source files. The repository prevents new test files from exceeding 1,000 lines without a cohesive refactor and keeps exact exceptions for existing debt. The separate 500-line production-source guard remains in force.

## Evidence required to reopen adoption

Recommend Nx adoption only with:

1. At least **50% less total local verification CPU per completed candidate** on a separately predeclared representative ten-mission replay, including cache population, hashing/restoration, orchestration, and uncached gates. The bounded TASK-2615 trial does not supply this claim.
2. Executable evidence preserving invalidation, artifacts, coverage semantics, compute-regression detection, liveness, and exact-candidate trust.
3. Ten clients completing without new resource failures or more than 5% degradation in cohort time or observed maximum candidate latency versus the equivalent baseline. Report five-client results separately; CPU savings alone do not prove doubled throughput.
4. Repository configuration, development dependencies, thin test/script changes, and a small POSIX CPU-accounting helper built only for this repository's verification. No product runtime dependency, production restructuring, custom Nx executor, dependency-analysis engine, or duplicate test-membership authority.

Below-threshold results mean insufficient benefit; invalid measurements mean inconclusive. A new adoption decision needs evidence beyond the current trial.

## Worktree dependency install

Parallix's own development install uses the pnpm version pinned in `package.json` `packageManager`, with `pnpm-lock.yaml` as the only lockfile and `pnpm install --frozen-lockfile --prefer-offline` as the install command behind `adapters.draft.preDraftCommand`. TASK-2714 keeps that command and lockfile authority unchanged and adds a per-worktree record of the semantic dependency identity of the last successful install (dependency specifiers, resolutions, integrity, install policy, pinned toolchain), so a draft re-run or a landed refresh reconciles only when that identity is missing, invalid, failed or changed; a release version-only change does not reinstall. The record is per worktree and is published only after a successful install. A recorded identity is trusted only while the installed tree it describes still exists: pruning `node_modules` while keeping the record reconciles rather than letting a refresh build on nothing. Trust is also withdrawn before an installer is allowed to mutate the tree, so a reconciliation that fails partway cannot be covered by the previous success even when the inputs are later reverted; only a successful install restores a trusted record. Every worktree keeps its own `node_modules`; only the content-addressable store is shared, so one mission's install or dependency change never alters main or another worktree. When the store is on a different filesystem pnpm copies files instead of hard-linking, which is slower but correct. The strict layout is kept: no hoisting setting exists, and a phantom import is fixed by declaring or removing it. Dependency lifecycle scripts run only for the packages approved in `pnpm-workspace.yaml` `allowBuilds` (esbuild, sonar-scanner, protobufjs, @google/genai). The source-map-js override lives in the same file. The hook logs its command, exit code, monotonic duration and cold/warm store state, so install cost is read from run evidence. ADR 0044 and ADR 0046 keep npm for packaging and publication.

## Consequences

Few hits under conservative inputs are valid negative evidence, not permission to weaken dependencies. Proven CPU-guard improvements can remain independently of Nx.

## Relationship to existing decisions

ADRs 0041, 0048, and 0057 retain gate, trust, and test authority; ADR 0044 retains distribution authority; ADRs 0060 and 0061 retain Sonar and dependency-security policy.

## References

[1]: https://nx.dev/docs/concepts/how-caching-works
[2]: https://nx.dev/docs/kb/change-cache-location
[3]: https://nodejs.org/api/process.html#processcpuusagepreviousvalue
[4]: https://nodejs.org/api/test.html#test-runner-execution-model
[5]: https://www.kernel.org/doc/html/latest/admin-guide/cgroup-v2.html#cpu
[6]: https://developer.apple.com/library/archive/documentation/System/Conceptual/ManPages_iPhoneOS/man2/wait.2.html
