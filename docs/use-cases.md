# Parallix use cases

Parallix is for engineers who answer for code that AI agents write. Run several agents at once, each on its own mission. Parallix has their work tested and reviewed, keeps it moving when an agent stops, and leaves the decision to land it with you.

Each use case starts with the problem in a quote, followed by what Parallix does about it.

## UC-1 Run multiple missions in parallel

> **Problem:** I can only drive one agent at a time without them interfering with each other

**With Parallix:** Every mission gets its own branch and working copy, so agents stay out of each other's way. Before a mission lands and before each review/test round, Parallix rebases it onto the latest code, and an agent resolves any conflicts. Tests are not repeated after a clean rebase, so landing stays fast and your CI has the final word on the combined code.

### UC-1.1 Provide agent containment so agents only work on their mission

> **Problem:** An agent can change things outside what its mission (stage) should change.

**With Parallix:** On Linux, Parallix uses Bubblewrap to keep each agent inside its mission. An agent can write to its own working copy and what it needs to run and commit; the rest of your machine is read-only. Reviewers can read the code but not change it. This protects you from an agent that gets confused, not from a hostile one. On other systems, Parallix relies on the agent's own sandbox.

### UC-1.2 Start missions from whatever branch the user is working with

> **Problem:** My work doesn't always start from the main branch.

**With Parallix:** Start a mission from the branch you are on. Parallix remembers it, shows you only what the mission changed, and lands the result back on that branch.

## UC-2 Work frictionlessly with users' existing engineering process

> **Problem:** Adopting an agent tool means changing how I already work

### UC-2.1 Keep my organisation's tracker as the home of the work.

> **Problem:** My organisation's work lives in its tracker, and I should use it to cooperate well with others in the organisation.

**With Parallix:** Paste a task from your tracker into the terminal or the web board, or give Parallix a file with the text. The tracker stays the home of the work, and you update the status there yourself. With Backlog.md you only name the task, and Parallix keeps its status up to date.

### UC-2.2 Keep repo bloat to a minimum

> **Problem:** Tool files clutter a repo I share with others.

<<<<<<< HEAD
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

Web-board created missions mint a database-wide unique `px-<NNNN>` identity
from the shared `adhoc_mission_counters` reservation, recorded on the owning
repository's row, so they draft, start, handoff, review, and integrate with no
Backlog task file: the Mission store is the sole authority for that identity
and its lifecycle. The number is unique across repositories sharing the
database, accounts for existing numeric `px-<NNNN>` missions and durable
reservations awaiting intake, and leaves existing missions and their IDs
untouched.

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
=======
**With Parallix:** Missions, review history and statistics are kept outside your repository. To run your own tests you add a small config file (see UC-2.3), and a second one if you want to choose the agents. Without them, Parallix runs only the checks written into each mission. Backlog.md is optional.

### UC-2.3 Work with the code setup process I have

> **Problem:** My build and test setup exists already, and I don't want duplicate tests or setup authorities.

**With Parallix:** In the config file, you name the commands that already prepare and test your project, and when each should run. Parallix calls them as they are, so there is no second setup to maintain. Tests that have passed are not run again on the same code.

## UC-3 Continue automatically after interruptions

> **Problem:** Work stalls when an agent stops and I'm not there

### UC-3.1 Leave hints so the next agent starts in the right place.

> **Problem:** A new agent redoes work or starts in the wrong place.

**With Parallix:** Parallix has agents divide each mission into checkpoints. At each one, the agent notes what is finished and what comes next, and the next agent starts from there.

### UC-3.2 Seamlessly switch agents upon usage caps

> **Problem:** One agent hits its cap while others sit available to complete the work without interruptions.

**With Parallix:** When an agent reaches its usage cap, Parallix sets it aside until the cap resets and hands the mission to another agent you have allowed.

## UC-4 Visualize progress

> **Problem:** I can't tell what's stuck, what works or whether I'm getting faster or delivering with better quality

**With Parallix:** A board, in your browser or terminal, shows every mission, how far it has come and which ones need you.

### UC-4.1 Give me stats on how the models are performing in my codebase

> **Problem:** I don't know which model to choose for each piece of work to be efficient.

**With Parallix:** Compare models on your own code: missions completed, rework needed and cost. An agent only gets credit for completing work, not just trying, and rework counts against the model that wrote the code. Usage is tracked for every agent, whether it finished or not.

### UC-4.2 Give me stats on what the bottlenecks in the development process are

> **Problem:** I can't see where delivery time goes.

**With Parallix:** See how delivery time splits between the steps, which step takes the most, and how long work waited for you.

### UC-4.3 Give me stats on what the throughput is

> **Problem:** I can't tell whether I'm getting faster.

**With Parallix:** Compare the missions you landed in the last seven days with the seven before, or look at any period you choose.

### UC-4.4 Give me stats on what the quality problems are

> **Problem:** I need to learn from past mistakes in order to efficiently reach repo quality targets.

**With Parallix:** See how many of your missions are bug fixes, how many pass the first time, and how often agents or you send work back. Every bug mission records its root cause, so the lesson is kept.

## UC-5 Defence in depth

> **Problem:** I need to ensure quality of the work is good enough since I will be accountable for the result.

### UC-5.0 Agree what "done" means before work starts, and judge against it

> **Problem:** Scope drifts, and the review grades a moving target

**With Parallix:** Before any code is written, the mission states its goal, scope, success criteria and checks. You can correct them before a mission starts, and reviewers judge the result against them.

### UC-5.1 Support classical test pyramids

> **Problem:** Defects slip through that ordinary tests should catch.

**With Parallix:** Run fast tests before review and slower ones before landing, or leave the slow ones to your CI. Parallix uses the test suites you already have, and when a test fails, an agent gets the failure to fix.

### UC-5.2 Enforce mission-specific defences

> **Problem:** General tests don't cover what's risky in this particular change or take too long to cover the specific risks.

**With Parallix:** Each mission names the checks that matter for its own risks, and they run before review. A bug fix also names a test that reproduces the bug.

### UC-5.3 Get an independent review, and ensure automatic review - act-on-review agent loop with lack-of-convergence guardrail

> **Problem:** An author misses its own mistakes, and fix-and-review can loop without converging.

**With Parallix:** Agents other than the author review each change. Their findings go back to the author, who fixes or answers them until the reviewers approve. If the loop is still going after 40 actions, a number you can change, it stops and asks you.

Checking a fix doesn't always take another full review. Connect Jev, a fast and cheap classifier, and it settles the clear cases and leaves the rest to a general reviewer. In Parallix's own development it [cleared 36% of re-reviews](https://oxtan-maker.github.io/parallix/articles/jev-review-evidence/).

### UC-5.4 Ensure humans have a way of stopping bad changes

> **Problem:** I'm accountable, so nothing bad should land without my being able to fix it.

**With Parallix:** Nothing lands without you. Until then, you can ask for changes, change the code yourself, stop the mission or cancel it. You can also merge the work by hand and have Parallix close the mission. Each mission lands as one commit, which makes it easy to revert.

## UC-6 Provide excellent high-level resource utilization

> **Problem:** Agents take what they can get, so RAM, CPU, GPU, disk or quota runs out and stalls the work.

**With Parallix:** Agents and test runs wait for a free slot instead of competing. You decide how many local agents and test runs fit on your machine, how many sessions each GPU server takes, and which heavy jobs take turns, such as a full test suite that uses every CPU core. A session returns to the same GPU server when there is room, so it can reuse what is already loaded. When an agent runs out of quota, the work moves to another.

## UC-7 Efficient context management

> **Problem:** Agents go wrong or waste tokens when they get too much or the wrong context.

**With Parallix:** Parallix chooses what each agent carries with it. It condenses a long session between checkpoints and before review findings are fixed, and starts fresh after a failed check or a rebase conflict. The choices come from measuring real missions: on Parallix's own work they cost [an estimated 27% less](https://oxtan-maker.github.io/parallix/articles/fresh-context-recovery/) than always continuing the same session. Your codebase may differ, but it is a good place to start.

### UC-7.1 Workflow-specific prompting without overhead

> **Problem:** Every step carries instructions it doesn't need.

**With Parallix:** Planning, implementation and review each have their own instructions, tailored to your wishes (see UC-7.3), so an agent only gets the ones for its step.

### UC-7.2 Let any agent pick up a mission cold, without me briefing it

> **Problem:** I have to explain the process and state every time

**With Parallix:** One command gives an agent the goal, scope, checks, latest checkpoint and review findings. Every agent is told to use it, so you don't have to brief them.

### UC-7.3 Add my own instructions to all stages of a mission

> **Problem:** The standard prompts don't know how my team works.

**With Parallix:** The effects a prompt has on a codebase, and the rules an organisation works under differ. Write your own instructions for how work is planned, implemented, reviewed and fixed, and keep them in your repository. They replace Parallix's default advice, while the rules that keep a mission on track always stay in place. Reviews can have their own instructions.

## UC-8 Reduce human cognitive load

### UC-8.1 Limit size of each work unit to reduce risk of large PRs.

> **Problem:** Large changes are hard to review properly.

**With Parallix:** Parallix estimates the size of each mission while planning it. If it looks too large, it is split into smaller missions that can be reviewed and landed on their own, unless you decide to keep it whole. The estimate is made before the code is written, so the actual PR may turn out larger.

### UC-8.2 Allow for efficient review

> **Problem:** Finding what matters in a diff takes too long.

**With Parallix:** See only what the mission changed, in the diff tool you already use or in a Forgejo pull request. Forgejo lets you mark files as viewed and shows which have changed since your last review. The reviewers' findings and the author's answers show you what has already been questioned.

### UC-8.3 Provide automatic unsticking of missions

> **Problem:** Stuck missions wait until I notice them.

**With Parallix:** [Leave the lead running](https://oxtan-maker.github.io/parallix/articles/px-lead/) and it goes through the missions that have stopped, retries them and brings in a fresh agent if needed. It comes to you when it can't solve something, and tells you why.

### UC-8.4 Ensure I don't have to review problems that agents can fix automatically.

> **Problem:** I spend attention on problems an agent could have fixed.

**With Parallix:** Failed tests and review findings go straight back to an agent. Parallix asks for your review early so that nobody waits for you at the end, and withdraws the request if the agents find something to fix. If the request is still open when they finish, their checks have passed.

## UC-9 Support both frontier and cost efficient models

> **Problem:** My organisation decides which models I can use, and a process built around one of them leaves the others unused.

**With Parallix:** Choose which agents and models may plan, implement and review, from hosted frontier models to models on your own hardware. You can weight the choice so that cheaper models do more of the work. Parallix works with Codex, Claude Code, Qwen Code, Mistral Vibe, OpenCode and Pi.

## UC-10 Efficiency

> **Problem:** I'm expected to work efficiently, and Parallix should provide that as well as justification.

**With Parallix:** A decision model (a POMDP) picks the next verification step, such as test, review, repair or ask you, to get each change ready in the shortest expected time. In a pilot on Parallix's own development, going from implementation to team review took [16% less time](https://oxtan-maker.github.io/parallix/articles/parallel-ai-coding-bottleneck/), after adjusting for waits and stalls. The statistics show what you deliver, what it costs and where the time goes, so you can justify how you work.
>>>>>>> cleaned up use case agent organic drift
