# Verification profiling

Ordinary verification does not require a profiler. This page covers measuring
the CPU and elapsed time of the scripted journeys that `npm test` runs.

## Workflow CPU

`npm test` runs every registered scripted journey, including the web happy
paths, in one process tree under one CPU budget and one worker count. The
[CPU policy](../test/lib/test-cpu-budgets.json) caps total user and system
milliseconds for the run in `workflowMs`, including setup, teardown and waited
children. Each case has its own limit in `cases`; an override can only tighten
either bound. A run that exceeds the total fails even when every assertion
passes. GitHub Actions skips local timing checks, and wall deadlines still
detect hangs.

Workers default to six, bounded by the host's available logical CPUs. Set
`PARALLIX_TEST_CONCURRENCY` to an integer from 1 through 16 to compare worker
counts. More workers shorten the run but add contention, so total CPU rises;
measure both before changing the default. The runner prints
`[workflow-cpu] suite budget=… used=… elapsed=… workers=…` when it finishes.

Set `PARALLIX_TEST_CPU_PROFILE_DIR` to a fresh directory to record one JSON line
per case with its CPU and limit. Divide CPU used by elapsed time to get the
effective parallelism, and add build time separately.

Focused file paths run under the same total and case limits. Scripted
journeys, live-agent suites and repository suites cannot be mixed in one run;
`npm run test:repository` runs the repository rules and packaging, script and
runner guards without a CPU budget.

## Retained profile evidence

`PARALLIX_VERIFICATION_PROFILE_REPORT` can reference an existing profile report
so FLOW and `px stats` show it as context. It does not claim that later
attempts were sampled or had the same workload. The
[retained example](../evidence/verification-profile/analysis.json) ranks
repeated timezone construction as an application investigation candidate; it
does not establish a speedup.
