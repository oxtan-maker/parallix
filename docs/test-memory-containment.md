# Test memory containment

The regular test runner puts the whole test process tree inside one memory
limit. A test that allocates without bound is killed, with every worker and
descendant it spawned, and the run fails with a report. The agent or terminal
that started the run keeps working and can read the failure.

## Why not a V8 heap cap

`--max-old-space-size` bounds one isolate's JavaScript heap. It does not bound
Buffers and other native allocations, compiler and DOM-library memory, or the
workers and child processes a suite starts. An aggregate boundary around the
tree does, and it is enforced by the kernel rather than by the code under test.

## What is contained

Every run that goes through `npm test` is contained before the first test
starts: focused selections (`npm test -- <suite>`), the unit and integration
tiers, covered runs, and the verification gates that call them. The limit covers
the workers, native allocations and spawned descendants combined. The runner
itself stays outside the limit, so it can report the breach. Swap is capped at
zero inside the limit; a breach is killed instead of thrashing the host.

Each workload has a finite default limit chosen from measured peaks with
headroom. The runner prints the effective limit and the observed peak at the end
of every contained run, so a suite drifting toward its limit is visible before it
breaches.

A test that itself starts the runner (a nested `npm test`) stays inside the
enclosing limit, so the outer limit counts and kills the nested tree too. A
breach is reported only when the kernel recorded an OOM kill (sampled, or systemd's retained `oom-kill` result if the scope vanished between samples); a failure near the
limit without one keeps its own assertion, timeout or signal outcome.

## When a run is killed for memory

The run exits `137` and prints, on stderr:

* `MEMORY LIMIT EXCEEDED` with the command, the selected suite, the configured
  limit, the observed peak and kill count (or that they were unavailable), and
* the cause: the aggregate test-process-tree memory limit. It is not an
  assertion failure and not a timeout, which print their own distinct output.

To repair it, rerun the named suite alone with `npm test -- <suite>`, find the
allocation that grows without bound (a loop that retains data, a fixture that
reads an unbounded file, a runaway child process) and bound it. Raise the limit
only for a measured, legitimate need.

## Configuration

* `PARALLIX_TEST_MEMORY_LIMIT_MIB` sets the limit for one invocation. It must be
  an integer number of MiB, at least 256 and not above the host's memory;
  anything else is rejected before any test runs.
* `PARALLIX_TEST_MEMORY_BOUNDARY=off` runs without a boundary. It is a bypass for
  hosts that cannot enforce one, and it prints a warning. Agents must not use it
  to get past a memory failure.

## Requirements and fallback

Enforcement uses Linux cgroup v2 through `systemd-run --user` with the memory
controller delegated to the user manager. Before launching, the runner proves
the limit and the swap cap are applied. If they cannot be, the run fails and says
what is missing (for a headless host, enabling lingering for the user usually
fixes it). It never falls back to running unbounded on its own.

The one automatic exception is GitHub-hosted runners, which are disposable and
have no delegated user manager: there the boundary is off with a printed notice.
Other platforms must opt out explicitly.

## Runner health before verification

Before expensive local verification or a test run starts, a fresh preflight
creates a memory-limited scope and reads back its memory limit and zero swap
cap. Admission requires at least 64 MiB of available capacity and one free
inode on each required filesystem. These are minimums for starting a workload.
With memory containment enabled, admission includes the runtime filesystem
(`XDG_RUNTIME_DIR` or `/run/user/<uid>`). With containment off, it checks
temporary capacity without requiring the user manager or its runtime directory.

When the selected checkout configures Parallix's integration tests, the shell
preflight checks runtime and memory health, then the test runner checks the
actual scratch paths before launch. Ordinary tests use the checkout's fixture
storage. Covered tests also check the disk-backed coverage scratch, including
any fallback from a memory-backed `TMPDIR`. For split covered runs, each host
checks its own fixture and raw coverage destinations, and both must pass
before tests start. Outside Parallix's integration checkout, admission uses
`TMPDIR` or the system temporary directory.

A failed check exits with status `75` and a `[runner-health] infrastructure`
diagnostic naming the operation, resource, observation time and remediation.
An early preflight failure stops verification before builds. A scratch failure
stops the selected test workload before workers start. The workflow returns
this infrastructure blocker to the operator without spending implementer repair
attempts. Restore capacity or the user manager as directed, then rerun the
original verification command: recovery requires a fresh healthy preflight and
successful verification. Parallix does not remove runtime data automatically.

When a capacity probe confirms low space or low inodes during a Parallix
integration run, including a covered run, the blocker also reports the mount
and classifies old scratch as **stale**, **active**, or **unresolved**. The report
looks for regular files whose modification time is more than 24 hours old.
Verified runner and checkout ownership, open descriptors, and file mappings
protect current work. Descriptor and mapping matches use device and inode
identity, so a change of name does not hide a match.

Stale requires verified disposable ownership, a confirmed mount with
comparable file and mapping identities, and a stable view of process
descriptors and mappings from Linux's initial PID namespace. Full access to
`/proc` typically requires root or `CAP_SYS_PTRACE` in the relevant user
namespace. A restricted observer can still report active files from matching
descriptors, mappings or live Parallix ownership. Files without positive
evidence remain unresolved when visibility is restricted or observations
change. The assessment stays on the pressured mount, skips protected service
paths and symlinks, and leaves files in place.

### Low-capacity scratch recovery

Before admission, ordinary and covered integration runs reclaim space on the
fixture and covered scratch filesystems of the worker host (and the runtime
filesystem when the boundary requires it). Paths on one mount are checked once.
Only a mount whose capacity reading is confirmed below the admission minimum gets
a pressure pass; a healthy mount is never touched, and a failed reading is
reported as unavailable with its reason and left alone.

The pass deletes only inside registered scratch roots whose owner is verified
ended, by PID, start identity and boot identity. It first moves the root into
cleaner custody with an atomic rename on the same mount, so a worker that later
reuses the root name never sees the cleaner. In custody it removes every regular
file strictly older than 24 hours by modification time, rechecking the file,
its age and the owner record at each removal, without following symlinks or
crossing mounts. An interrupted pass leaves a custody root that the next pass
resumes. Anything else is kept and reported with a reason: live or unverifiable
owners, newer or exactly 24-hour-old files, symlinks, other mounts, and legacy or
unregistered shared scratch. Legacy shared scratch cannot be deleted safely
while other processes may still open it, so it stays until it ages out under the
ownership lifecycle or the operator provisions isolation for it. Roots the pass
kept are also kept by later startup recovery in the same invocation.

The runner prints, per affected mount, free bytes and inodes before and after,
the files removed and the candidates kept. It then repeats the normal fresh
check: recovered capacity starts the worker, while persistent low capacity or a
failed reading exits with the same status `75` infrastructure result, which then
also carries the read-only stale, active and unresolved scratch report above.

## Temporary storage after an interrupted run

The native coverage runner uses a disk-backed `TMPDIR` when available. It can
fall back to `/var/tmp` or test-owned temporary storage on disk. If it finds no
writable disk-backed base, startup fails with guidance to set `TMPDIR`. Once
Node has allocated its raw coverage directory, the test bootstrap restores the
fixture `TMPDIR`. By default, covered and uncovered fixtures use the same
filesystem. Raw coverage and explicitly isolated transcript storage need
disk space.

Scratch ownership is recorded before use, both in the runner manifest and
beside its data. Covered manifests share the scratch filesystem. The data's
owner record includes the PID, process start identity and, on Linux, boot
identity; it also protects the runner's surviving suite process. Normal cleanup
removes these roots. At the next test-runner startup, recovery checks the exact
runner scratch layout and reclaims confirmed abandoned roots, including after
SIGKILL, reboot or loss of a volatile manifest. Live or uncertain owners keep
their data. Repeated recovery is safe.

Recovery keeps legacy roots with uncertain ownership and reports their count
with examples. An age or directory name alone never proves abandonment.
Recovery does not require reading every same-user process environment. Shared
caches, durable evidence and unrelated directories survive; there is no
blanket temporary-directory sweep. Test bootstraps register their own private
disk-backed transcript roots for cleanup instead of writing into the
operator's shared fallback.

The test runner also keeps one stable temporary root per checkout. Its tsx and
Node compile caches stay warm between invocations, while different checkouts do
not share cache state. A durable owner record ties that root to the repository,
the linked checkout and the creating process. Normal mission closeout retires
the matching cache through the same worktree-cleanup boundary; active checkout
caches remain available.

A public runner started against a no-Git stand-in owns that stand-in's sibling
cache for the runner lifetime. Success, failure and handled signals retire the
cache during normal runner cleanup, without a marker or a later recovery pass.
If the runner is killed before cleanup, the fixture that created the stand-in
owns its cache as part of fixture teardown. Real Git checkouts keep their warm,
isolated caches until their checkout owner retires them.

After an interrupted closeout, the existing recovery pass considers only
checkout-cache roots with the exact managed name and location. It removes a
real linked-worktree cache only when the directory is owned by the current user,
neither the root nor its ownership record is a symlink, its process owner is
dead, and the repository confirms that the checkout was retired. A no-Git cache
has no linked-worktree retirement proof and is never recovered through this
path. Missing or conflicting proof leaves the cache untouched and reports it as
unresolved. Recovery does not age-delete cache-shaped directories or scan
unrelated temporary data.

To include additional disposable scratch in a low-capacity report, set
`PARALLIX_TEST_DISPOSABLE_ROOTS` to absolute paths separated by `:` on Linux.
Name private directories owned by the runner user. Keep shared temporary bases,
checkout data and service state outside those directories.

## What is not contained

The boundary belongs to the runner. Invoking Node's test runner directly
(`node --test`), running a test file with `tsx`, or starting a fixture by hand
bypasses it, and so does the opt-out above. Those invocations are unbounded and
are not supported for agent use; go through `npm test`. The dedicated agent and
lifecycle end-to-end commands also start Node directly and are not contained.
The local browser end-to-end command uses `npm test` and retains this boundary.

## Proving the breach path

A real breach makes the kernel kill processes, which desktop Linux surfaces to the
user. The regular test lanes therefore never provoke one. The breach regressions
for the runner run only on request: `PARALLIX_TEST_MEMORY_BREACH=1 npm test --
<the runner memory-containment suite>`; without it they are reported as skipped.
