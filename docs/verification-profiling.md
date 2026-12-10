# Opt-in verification profiling

Ordinary verification does not require a profiler. To investigate Node and
TypeScript execution from a development checkout, explicitly run:

```sh
npx tsx scripts/profile-verification.ts tmp/my-profile test/unit/application/services/statistics-contract.test.ts
```

The command runs paired controls and V8 CPU sampling, in both plain and
coverage-enabled modes, with three pairs by default. Set
`PARALLIX_PROFILE_SAMPLES` to choose the number of pairs. It requires the
checkout's Node/tsx toolchain and a C compiler for the existing OS CPU meter.
It does not alter verification selection, limits, budgets or gate configuration.
Use an isolated checkout and operator environment for workloads with effects.

Keep the entire output directory. It contains compressed raw CPU captures,
command output, OS CPU records and a report identifying revision, runtime,
workload, sample counts and paired overhead. An existing run directory is never
overwritten. A dirty revision is explicitly identified; preserve the corresponding
source patch or commit it before collecting a comparison. Captures can contain
local paths and function names; review them before sharing.

The report also records whether each control/sampled pair used the same normalized
workload, configuration and runtime. It reports the selected component's V8
self-sample share and a hypothetical optimization-benefit bound. That bound assumes
the sampled share represents removable serial CPU, the component can be removed at
zero replacement cost and all other work remains unchanged. It is an investigation
limit, not a forecast; the paired wall and OS CPU observations remain visible even
when their ordering contradicts an overhead or speedup story.

V8 samples describe individual isolates. Test workers inherit profiling flags;
arbitrary external programs and children that replace those flags do not.
Summing concurrent isolate samples does not produce OS process-tree CPU.
The OS meter includes waited descendants, while a parent blocked in a subprocess
does not reveal the child's internal hotspots. Imports, compilation, fixtures,
coverage and GC can overlap in call stacks; unresolved attribution stays unknown.

Compare equivalent commands, test populations, runtime versions, configuration
and coverage modes. Retain every control and sampled observation, alternate
their order, and disclose sample sizes and host/cache variability. A faster
sampled run indicates noise or ordering effects, not negative intrinsic profiler
overhead. Neither wall/CPU ratios nor overlapping executions alone establish
resource contention or a guaranteed optimization benefit.

For a gate using the shared `test` resource, measure wall time from admission
through settlement, including coverage collection and shutdown. Sample CPU use
and active workers during the run to distinguish parallel execution from the
time spent finishing the last suites and writing the report.

The integration runner dispatches a sorted list of suite files to a bounded
pool of separate processes. A file can make progress while another waits for
I/O or a child command. Inside each worker, the CPU guard measures cases and
their waited children on a process-wide counter. It rejects overlapping
sibling cases that would share the counter. The worker override controls file
slots. See [the CPU accounting rationale](adr/0063-self-hosted-verification-performance.md#performance-and-liveness-are-separate-contracts).

Gate overlap is controlled by [repository admission](config.md#lifecycle-gates).
The covered unit gate runs its shared-process and isolated groups in sequence.
When comparing an overlap of unit and local integration with covered CI run
separately, measure when both overlapped commands settle, their combined peak
memory, and when coverage merge can start. A single lease for the pair would
release after both settle. Individual leases allow a waiting gate to acquire
the resource after each command settles.

Local npm integration tier commands bound default worker counts by the available
logical CPUs reported by Node. With at least 16 available logical CPUs, covered
early CI defaults to five workers, as does local covered full CI when it runs
the same suites. Plain local-only integration defaults to seven workers at that
capacity. Covered early CI defaults to one worker below that capacity, and the
remaining profiles cap the default at four workers. For a specific worker count,
set `PARALLIX_INTEGRATION_TEST_CONCURRENCY` to an integer from 1 through 8.
Invalid values use the automatic default. Set
`PARALLIX_TEST_PROFILE` to a file path to collect per-suite timings.

Routine repository integration runs locally with the existing npm commands and
requires no SSH setup.

To persist the opt-in, add `export PARALLIX_KUB2_EARLY_CI=1` to the operator's
shell startup file, such as `~/.profile` for Bash login shells, then open a
fresh session. The Parallix pre-integration gate and
`PARALLIX_TEST_COVERAGE=1 npm run test:integration:ci` both inherit the setting.

The split requires a clean, committed Linux checkout and a compatible
coverage runtime (Node 26.7 or later). Define `kub2` in the operator's SSH
configuration with batch authentication and a known host key. Both hosts need
matching architecture, a working user systemd memory boundary, `tar` and
`zstd`. The workstation sends the checkout and build. kub2 verifies and
reuses matching dependency and Node archives from
`~/.cache/parallix/artifacts`, filling missing entries over SSH. Each run
unpacks into its own temporary checkout. NFS can seed the artifact directory.
Set `PARALLIX_KUB2_ARTIFACT_DIR` on the workstation to an operator-managed
directory of digest-named Node archives to reuse a pinned toolchain without
packing it for each invocation.

The workstation runs the complement of the kub2 assignment. A busy or
unavailable kub2 leaves the full run local before dispatch. After dispatch,
a failed or missing shard result fails the gate without a local retry or
partial coverage publication. The runner publishes integration coverage after
both shards report matching inputs, complete suite manifests and fresh
coverage. Unconfigured runs, hosted CI and other tiers run locally without
probing kub2.

For operator-local whole-batch scheduling, also set
`PARALLIX_KUB2_WHOLE_BATCH=1` and set `PARALLIX_EARLY_CI_REMOTE_HOSTS=kub2,kub`
to enable both SSH workers. With the host list unset, the opt-in uses
`kub2` as its sole SSH worker. The pre-integration gate prepares the batch,
waits for the workstation and configured SSH workers, and runs it once on
the first available host. Each host holds one test slot and releases it
after the test processes settle, before coverage processing, result return
and teardown. To exercise the same scheduling from a clean, built checkout,
run `PARALLIX_LOCAL_TEST_WORKLOAD=1 PARALLIX_TEST_COVERAGE=1 npm run test:integration:ci:prebuilt`.

With only `PARALLIX_KUB2_EARLY_CI=1` set, the pre-integration gate holds the
workstation's shared test slot when it probes kub2 for the split. Changing
the repository default requires a qualifying paired comparison with complete
suite and coverage evidence.

At `b62c34194`, splitting covered early CI across five local and four remote
workers saved 11–15 seconds in three paired runs. All three splits produced the
same source-line coverage and matched two of the three full-local controls. The
remaining control hit 31 extra lines while reading the live process table in a
suite that also ran locally in the split. Qualification requires identical
per-process source-line hit sets within each pair. The variable control
prevented that experiment from qualifying.

Earlier experiments in `px-0086.02` and `px-0086.03` used revisions `51269c232`
and `509ea6b26`. The three-worker and smaller remote-cohort covered splits lack
verified coverage parity. The covered split on a second SSH worker failed or
took longer. Plain splits showed no repeatable speedup, and the whole-lane
SSH trials yielded no qualified route.

To reference a retained experiment in subsequent command measurements, set
`PARALLIX_VERIFICATION_PROFILE_REPORT` to its existing report path. FLOW and
`px stats` display this reference. It is contextual evidence: they do not claim
that those later attempts were sampled or had the same workload. Keep the
referenced captures with the report; missing samples remain unknown.

The [retained example](../evidence/verification-profile/analysis.json) ranks
repeated timezone construction as an application investigation candidate,
alongside startup/source-map work and GC. Its paired sampled runs were faster
than controls, so causal profiler overhead remains unresolved. That evidence
supports investigating timezone construction before changing verification
scheduling; it does not establish a speedup or implement an optimization.
