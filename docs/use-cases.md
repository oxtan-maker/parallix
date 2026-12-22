# Parallix Use Cases

This is a capability guide, not a test catalog. Confidence labels communicate
the current product boundary; executable details remain with their canonical
commands, configuration, source, and tests.

## Confirmed capabilities

### UC-19 — Start a mission from the work I already have

As an operator, I want to start from an existing task, a mission I saved
on the board or a request I can describe now. I should be able to use all
three in the same repository without copying work between tools.

| What I have | How I start | What the drafter uses |
|---|---|---|
| An existing Backlog.md task | `px draft task-42` | The matching task file and its existing ID. |
| A mission saved in Parallix | Choose Draft on the board or run `px draft px-0042` | The intent saved under that exact mission ID, available through `px status px-0042`. |
| A custom prompt | `px draft "Fix the typo in the greeting"` | The request saved as a new mission. Parallix assigns a `px-` ID and prints it. |

All three paths produce a mission in the Parallix database. Once drafted,
the same commands work regardless of where the request started. Use the
mission ID with `px status` and `px active`.
If the draft was split, choose a child as described in [UC-15A](#uc-15a--split-an-oversized-draft-into-deliverable-missions).
To resume a free-text request, use its assigned ID. Submitting the text
again starts another mission.

**Confidence:** Confirmed for intake. When you supply an ID, Parallix must
resolve that task or mission before launching the drafter. A missing or
ambiguous reference must not allocate an unrelated mission.

### UC-1 — Run multiple missions without shared-worktree collisions

For a maintainer coordinating several agents, Parallix creates an isolated
mission workspace for each piece of work. The practical outcome is that agents
can progress independently instead of competing for one branch and index.

**Confidence:** Confirmed for isolated mission execution. Throughput gains vary
with task mix, review coverage, and operator overhead; isolation is a workflow
control, not a promise of a fixed productivity multiplier.

### UC-2 — Continue after an agent usage limit

For an operator using metered providers, Parallix can recognize a temporary
limit, preserve the mission state, and try another eligible agent family. If no
eligible family remains, it reports that condition clearly.

**Confidence:** Confirmed for configured families. It depends on accurate
provider signals and an available eligible fallback.

### UC-3 — Resume a long-running mission

For work that crosses a session or context boundary, checkpoint records state
what was completed and what must happen next. A later agent continues from
committed evidence instead of reconstructing intent from a partial workspace.

If you stop a mission after the implementer records all checkpoints and
marks every criterion complete, run `px active <id>` to continue. With the
same assignee and no repair or prior review, Parallix checks the evidence
and runs the declared gates before starting review. It skips a second
implementation pass.

**Confidence:** Confirmed for missions that follow the checkpoint contract.

### UC-4 — Add a second review pass before integration

For teams concerned that an author is grading its own change, Parallix separates
implementation from review and prefers a different reviewer family where the
configured pool allows it. If a reviewer saves a verdict and then exits with
an error, Parallix uses the saved verdict for that round. Any other required
reviewer still owes a decision.

**Confidence:** Partial. The workflow can fall back to the same family when no
different reviewer is runnable, so it does not guarantee independent-family
coverage.

### UC-5 — Use an existing verification gate

Parallix runs the repository’s configured gate. When a passing run already
covers an equivalent revision, Parallix keeps the original run as evidence
and continues review without scheduling that check again.

**Confidence:** Confirmed for declared gates. The strength of the result is the
strength of the repository's configured verification, not the workflow alone.

### UC-6 — Compare operational outcomes across missions

For an operator deciding where agent effort pays off, the workflow can retain
mission measurements in an operator-owned store and expose them as reports.

**Confidence:** Partial. Comparison quality is bounded by the completeness and
consistency of the available measurements.

### UC-7 — Review a whole mission diff in familiar tools

For a reviewer who wants the actual mission change rather than a transcript,
Parallix resolves the same base branch for the reviewer prompt and the local
diff tool. A mission started on a feature branch is compared with that
branch. Parallix can also publish a review surface when the optional
provider is configured. Once a review round records its pull request,
review entry stops if the provider returns a different one.

**Confidence:** Confirmed for local diff preparation; provider-backed browser
review is conditional on a reachable, configured provider.

### UC-9 — Start from the branch that contains the work

For a developer already working on a feature branch, a new mission can retain
that branch as its recorded base. Forgejo pull requests target the recorded
base. During integration, Parallix corrects the base of an open pull request
before pushing the landed commit.

**Confidence:** Confirmed. The normal primary-branch behavior remains the
fallback when no feature base is in use.

### UC-8 — Measure mission throughput honestly

For an operator assessing capacity, Parallix can report mission outcomes from
its configured measurement store without converting a local observation into a
universal productivity promise.

**Confidence:** Partial. Any comparison must retain its metric, time window,
and operational caveats; a report is not proof that every team will see the
same result.

### UC-10 — Catch mechanical errors with configured QA

For a maintainer who wants mechanical defects found before review, Parallix
runs the repository's configured validation gate at the relevant mission
checkpoint. Continuing an unfinished verification repair supplies the repair agent
with the original command, working directory and retained output references.
Recovery succeeds only after that same check passes and fresh checkpoint evidence
is accepted. An agent exit of zero alone leaves a failing check unresolved.
The checkpoint stays unchecked in `px status` while the repair is pending,
even when it carries evidence from an earlier checkpoint. For repairs,
`px status --json` separates the presence of evidence rows (`recorded`)
from verification or coverage by a later passing check (`repairCompleted`).
Missing or unreadable retained gate diagnostics stop continuation visibly; restore the
evidence before retrying. Interrupted repairs of workflow steps continue through
their existing workflow checks without requiring gate output that was never captured. Interrupted and exhausted repairs retain their failure
for a later continuation, while invalid locked contracts require an operator decision.
Only a direct operator invocation may clear the blocker with
`px checkpoint correct-invalid-contract` or `px checkpoint record --force`.
An agent launching a child CLI still has the agent’s authority.

**Confidence:** Confirmed for declared gates. Coverage is bounded by what the
repository chooses to verify.

### UC-11 — Work down the attention queue without watching it yourself

Command-local recovery repairs a failure inside the command that saw it. Missions
that stop *between* commands have nothing running to bounce them, and they pile
up on the board's needs-attention queue. A supervisor run works that queue: it
presses the action each item already advertises, and gives an item that survives
it a fresh agent in that mission's worktree to diagnose and repair. Whatever is
still stuck comes back with the evidence behind it.

Idle review missions remain visible after workflow failures, failed gates or
stale work when review is available. The queue retains the diagnostic and offers
review recovery to both the board operator and `px lead`. The configured reviewer
owns the decision, and existing approval requirements still apply.
When implementation evidence has already been accepted, an automatic reviewer
startup failure leaves that evidence intact and remains a review recovery; it
does not turn the completed assignment into an implementation blocker.

**Confidence:** Confirmed. The queue is the board's own, so a mission with a live
agent is never touched; attempts are bounded per failure; an item counts as
cleared only when the board stops asking about it. Integration items are left for
the operator. Ordinary blocked runs keep their executable retry.
Reassigning the same implementer without changing work or evidence
does not earn another automatic retry for the same failure. Recorded
contract stops and blockers without an eligible retry remain visible and never
get a direct lifecycle dispatch. On active and review Missions they receive bounded
lead investigation when judgment admits it; integration authority blockers escalate
with their evidence instead. Recovery can resolve
problems within the recorded contract; a remaining operator decision is escalated
with evidence, options and a recommended next step. Defects that belong to the
primary branch are escalated rather than repaired.

Lead uses bounded judgment before fresh recovery (see `px --help`). It uses the operator's
configured decision capability, separately from coding-agent sessions. It can
wait, request evidence, permit the existing recovery path or escalate. Changed
Mission or operation identity invalidates its proposal. Unchanged evidence does
not cause another model call. Each Mission has a 120-second judgment window
from its first consultation in the lead process, including time spent waiting;
later Missions receive independent windows. At expiry, even unchanged-evidence
waits escalate with evidence. Exhausted budgets or an unavailable provider
are reported with evidence in operational history. This judgment has
no measured live-model advantage yet. It cannot stop or restart workers, change
contracts, file issues, decide reviews or integrate; an unavailable owned action
is reported for operator handling. Judgment also assesses whether installed controls
include the required behavior or recovery needs the mission worktree entry point;
the recovery agent verifies repository instructions, command help and target before
using it. Missing evidence requires inspection or escalation, never a guessed
command or replacement gate.

## Agent-facing capabilities

The use cases above are written for the operator. These are for the other user
of Parallix: an agent picking up a mission with no memory of the stage before it.

### UC-12 — Find the mission surface from nothing

As an agent given only a mission slug, I want to discover how to read the
mission and how to record my work from `px --help` alone, so that I never have
to go looking through the repository to find out what I am allowed to do.

**Confidence:** Confirmed. Every read and write is named in `px --help` and
prints its own flags under `--help`.

### UC-13 — Know what the mission is before acting

As an agent starting a stage, I want one command to tell me the mission's brief,
its declared gates, the last checkpoint and where the review stands, so that I
begin from recorded fact rather than reconstructing intent from a workspace.

For mission context writes such as `px assign`, supply one `--slug <slug>`
or omit it to use the current mission branch. A missing value, repeated flag
or `--slug=…` spelling stops the write before branch inference.

**Confidence:** Confirmed for recorded state. A mission with nothing recorded
says so rather than inventing it.

### UC-14 — Record what the mission is for

As a drafting agent, I want to record the goal, the reason, the scope, what is
out of scope and the gates as mission state, so that the contract I agree to is
the same one the reviewer later judges, and neither of us is reading a document
that has drifted.

**Confidence:** Confirmed. Every write is versioned and rejects a stale one, and
a mission whose goal, scope or verification gate is missing cannot be activated.

### UC-15 — Leave evidence the next agent can resume from

As an executing agent, I want to record each checkpoint's Goal Check evidence
and a concrete next action, so that whoever continues this mission — including a
different agent family — starts from committed facts instead of guessing.

**Confidence:** Confirmed. Re-recording a checkpoint updates its latest evidence while
retaining earlier versions for replay. Review rounds preserve their starting
evidence and success criteria, including stable criterion identities. Recording refuses evidence that handoff would
refuse: a row citing no resolvable reference, or a final planned checkpoint that leaves a success criterion uncovered.

### UC-15A — Split an oversized draft into deliverable missions

As a drafting agent, I want a Large estimate to become an ordered set of
independently deliverable child Missions, so that implementation and review do
not inherit one oversized contract.

**Confidence:** Confirmed for draft readiness and recorded planning. Wave
conversion accepts any parent whose identity is a valid Mission id without an
existing dotted position and with an extendable numeric tail, so a parent id
from any configured Backlog task prefix and digit padding (for example
task-9 or wz-12) splits; ids without that shape are refused. Wave
conversion assigns deterministic child identities, validates every complete
child contract and its acyclic prerequisite graph, and commits the parent and
all children atomically. A drafter can run `px split` while it owns the parent’s
live draft operation. Later inherited writes to a child require an operation
for that child. The parent remains a visible, non-executable planning container.
`px status` reports each child, its recorded prerequisites, and the
`px draft <child-id>` entry point. Wave children are owned by their Mission
records and do not have separate Backlog task files; review, repair and
integration continue from Mission status, labels and recorded agent identity.
Landing every child does not currently close or archive the planning parent or
its Backlog task automatically. Each child must estimate as Small or Medium;
a still-Large contract must be split again before conversion.
Dependencies communicate the plan but do not schedule execution. If splitting
would be less safe, only a direct operator decision can record the rationale for
keeping the Large Mission whole. Exact split and exception flags remain owned by
`px split --help` and `px risk-exception --help`.

### UC-16 — Answer a review without losing the thread

As a reviewer I want to record a verdict with named findings, and as an
implementer I want to answer each one, so that a later agent of either role can
read the whole exchange back rather than starting the argument again.

**Confidence:** Partial. Findings and resolutions recorded through `px` are read
back in full. Reviews submitted directly on the pull request by a human do not
yet reach the mission; TASK-2543 covers that.

The parent workflow owns review entry and continuation. A launched implementer
checks the repair evidence, commits fixes, and answers all outstanding findings
in one `px resolve`. When PX confirms submission, the implementer returns to the
parent for reconciliation. During that handoff, `px status` can still show
`fixing`. If PX records a pushback on all findings, return to the parent for
reconciliation. An inherited lifecycle refusal leaves the assigned handoff
in place.
Use `--blocked` only for a genuine external dependency that prevents resolution.
When PX confirms it has recorded or accepted `BLOCKED` or `PARKED`, return to
the parent for blocker handling. A lifecycle refusal can confirm a later pause
even after PX accepted an earlier resolution.

### UC-17 — Fail instead of overwriting someone else's work

As an agent holding a mission another agent is also touching, I want my write to
be refused when the mission has moved on, so that I re-read and decide again
rather than silently discarding a change I never saw.

**Confidence:** Mission writes, including review decisions and resolutions,
use the state loaded by the command. If another writer changes the mission
between load and save, the store refuses the update. A previous `px status`
read does not reserve the mission. On conflict, reload it and reassess the change.
A reviewer launched for an earlier round cannot submit a verdict for the
current round.

### UC-18 — Work on tasks without owning them

As an agent doing task-level work — creating, finding and editing tasks,
assignment, dependencies, follow-up work — I want one place a task's state
lives, so that Parallix never becomes a second one.

**Confidence:** Confirmed, with one record rather than a provider contract. The
Mission aggregate is the only self-hosted task record: there is no task source,
task table or task command beside it. A predecessor is a Mission-to-Mission
dependency recorded with `px depends` and reported by `px status`; nothing
enforces it, so it informs whoever reads the mission next rather than gating
anything.

For new work, [UC-19](#uc-19--start-a-mission-from-the-work-i-already-have)
describes direct intake. To migrate historical Backlog records, use the
explicit one-way `px import-legacy`. Conflicts, deferred records and unresolved
dependencies return a nonzero exit status. Other records may have imported
successfully. Correct the reported inputs and rerun the import.
Historical refined and completed lanes retain their recorded status without
inventing a current contract or review. Each imported Mission traces a pinned
source artifact, and `px status <slug>` includes its full task body after the
repository file is removed. The Mission aggregate remains the authority for
current scope, criteria, evidence, labels, and lifecycle state. The explicit
migration also copies checkpoint Goal Check rows when the repository document
adds evidence without contradicting a recorded checkpoint.

Web-board created missions mint a repository-scoped `px-<NNNN>` identity from
the per-repository `adhoc_mission_counters` row, so they draft, start, handoff,
review, and integrate with no Backlog task file: the Mission store is the sole
authority for that identity and its lifecycle. Legacy `parallix-adhoc-<…>`
records that predate this scheme are rewritten to those counter-owned ids by the
explicit one-way `px migrate-legacy-adhoc-ids` command. The rewrite is transactional
and collision-safe: it renames `missions.id` under deferred foreign keys, moves
every durable `mission_id` reference and `mission_dependencies.depends_on_mission_id`
together, skips numbers already owned in any repository, and rolls back entirely
on failure, so a rerun is a no-op and no reference is orphaned.

The migration audit inventories retired workflow files and refuses cleanup
while any file lacks a verified destination, required Mission context is
missing, or normal commands still depend on retired paths.
Unstarted Backlog inputs remain in place until the operator chooses to draft
them; they need no Mission record and are outside migration deletion scope.
The Parallix database is the system of record for mission progress. For
teams tracking work in Backlog.md, Parallix automatically updates the task
in the mission worktree and moves it to `backlog/completed/` on landing.
The task shows progress in Backlog.md terms. For example, an approved
review can appear as `ready-for-integration`. Use `px status` for the
current mission state and verdict. Keep the original task file available
through review. Board and free-text missions and wave children can proceed
without a task file.

These retained provider reads and writes do not block retirement of Mission
and checkpoint documents. Started Missions and their checkpoint evidence come
from Mission state; completed catalogs are not reconstructed from task files.
Delivery statistics credit the final implementer recorded in the Mission's
Review. Historical completed Missions without Review history use their recorded
assignee. Attempt telemetry preserves resource consumption without granting
completed-mission credit to earlier implementers or inferred model owners.
Refreshing imported Missions can preserve newer committed task bodies without
ingesting those future inputs. Refreshed preservation artifacts must be committed
before they authorize cleanup.


## Positioning boundaries

Parallix is a local-first workflow harness, not a coding model, IDE, or
guaranteed autonomous engineer. It improves isolation, continuity, and
verification discipline; it does not remove the need for operator judgment,
meaningful tests, or honest review.

When describing these capabilities elsewhere, preserve their limitations. Do
not turn a configured fallback into a guarantee, a measurement into a universal
benchmark, or a passing gate into proof of product value.
