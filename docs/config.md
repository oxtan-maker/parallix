# Configuration reference

`workflow.config.json` is optional. Parallix merges its contents over built-in
defaults; run `px config` to see the effective result for the current checkout.
Use JSON values of the types listed below.

Configuration is validated before it is merged. `px config` checks the JSON
syntax, the top-level and adapter-section shapes, and each `adapters` field
documented below — its type, its permitted values, and, for the closed
sections noted in this reference, its key names. Two documented fields are
exceptions that carry no type check: a non-string `product.name` or
`adapters.review.tmpDir` is not reported as a configuration error, so give
both fields string values. When any of the other checks fails, `px config`
reports the specific issues, prints the built-in defaults it fell back to, and
exits non-zero. The fallback is whole-file: a configuration with one rejected
field contributes none of its overrides to the effective configuration, so fix
the reported issue rather than relying on the rest of the file still applying.
An invalid `reviewActionLimit` uses its default and reports once per checkout
in the process. Other overrides still apply. An invalid `verificationPolicy`
fails configuration loading as described under [Verification policy](#verification-policy).

## Review action limit

`reviewActionLimit` defaults to `40` per mission. Agent review, integration
tests, human-review requests and repairs share one saved count. At the limit,
Parallix records the attempted action and pauses for human attention.
An operator can still approve and land with `px integrate` once agent review
and passing integration tests cover the candidate.

An operator who resumes review gets room for at least five actions in the
first new round, even after recovering the stopped round. Automatic restarts
keep the same allowance and count.

Set a positive safe integer in `workflow.config.json`. Invalid values fall
back to `40`.

Sections not marked as closed below accept extra keys, matching the schema.
An extra key is not an override: only the fields documented here have an
effect.

## Verification policy

Parallix uses the shipped time policy when `verificationPolicy.artifact` is
unset. Set `verificationPolicy.artifact` to select a different policy file
and its optimization objective. Configuration loading fails if the
`verificationPolicy` setting is invalid or the configured artifact is missing,
unreadable, or invalid. `px config` identifies the shipped time policy when
selected and shows the selected artifact's SHA-256 hash.

Parallix pins that hash when a Mission enters review. If a Mission resumes
with a different artifact configured, Parallix reports a hash mismatch and
stops automatic verification.

Schema version 2 uses the same concurrent round for both objectives. For each
revision, the policy records the human request, starts agent review and
integration tests, then waits for both automated results. If either fails,
their findings and any current human change request become one repair. If both
pass, the round waits for the human verdict.
Landing still requires current agent, test and human passes plus an explicit
landing command.

Operator commands override only the action or stopped round they authorize.
After recovery or repair, review asks the pinned policy for the next action.
If the policy cannot select an action, `px review` reports the failure and
exits with status 1. Verification actions spend the Mission's review action
limit. See the [operator guide](operator-setup.md) for post-repair review.

History is revision-scoped. Current matching gate evidence is `passed` or
`failed`; absent evidence is `unobserved`; stale or mismatched evidence is
`not current`. A revision mismatch, approval revocation or ambiguous repair
adds `unmodelled-change` and clears earlier belief. A repair response recorded
after that reset still closes its original review, but is not replayed into the
new policy history.

## Decision provider setup

The generic decision capability reuses compatible classifier provider settings from
the operator's environment. For example, export `OPENROUTER_API_KEY` in the
shell running Parallix. A single compatible route is available without another
setup prompt. If several providers are configured, select the intended account
with `JEV_CODE_PROVIDER`; SDK base and model overrides remain operator-owned.
Export the key where non-interactive shells read it, for example before the
interactive-shell guard in `~/.bashrc` or in `~/.profile`; a key set after that
guard is invisible to cron, `ssh host cmd` and agent shells. Parallix passes the
key to the px commands it hosts but never to launched agents, so run px review
and integration commands from your own terminal rather than from an agent. A
process without a key keeps the general reviewer, records `provider-key-missing`
and prints one notice naming the variables, never their values.
Harness-only credentials must be exported explicitly rather than recovered
from agent configuration. Repository configuration cannot supply decision
credentials or redirect their destination.

Configured availability does not guarantee funded access. Decision calls
report budget, credit or quota exhaustion as `usage-blocked`, separately from
authentication and transient rate limits. They do not automatically retry or
switch accounts. This capability introduces no automatic workflow decisions.
The boundary and rationale are recorded in
[ADR 0065](adr/0065-generic-decision-capability-and-operator-provider-discovery.md).

## OpenCode Console free DeepSeek

Use OpenCode CLI 2.4.4 or newer with its built-in `opencode` provider. Run
`opencode models | grep '^opencode/'` to check that it lists
`opencode/deepseek-v4.1-flash-free`. Parallix launches `opencode run --auto`, so
OpenCode 1.x, which lacks `--auto`, is not supported. If you keep several
OpenCode releases installed, set `OPENCODE_BIN` to the 2.4.4 executable when
running Parallix.

Add this entry to `adapters.agents.routes` in `workflow.config.json`.

```json
{ "agent": "opencode", "provider": "opencode", "model": "deepseek-v4.1-flash-free" }
```

Add `opencode:opencode/deepseek-v4.1-flash-free` alongside the existing
entries in `steps.active.eligible` in `config/agents.json`. For weighted
selection, assign the same key a positive weight to include it in automatic
selection. To prefer this route for implementation, run
`px active <slug> --implementer opencode:opencode/deepseek-v4.1-flash-free`.

OpenCode Console offers this route for a limited time and subject to provider
capacity. This setup uses the free route and works with the paid fallback
disabled. [OpenCode Console models](https://opencode.ai/docs/console/models/)

When the free route's usage limit is reached, OpenCode 2.4.4 reports a provider
free-limit failure (HTTP 429, `FreeUsageLimitError`) with a `Retry-After`
value. Parallix recognizes that failure as an agent usage limit and blocks only
`opencode:opencode/deepseek-v4.1-flash-free` until the provider reset. If the
response carries no reset, the block ends at the next 00:00 UTC; the free route
resets daily at that boundary. The Board header identifies the blocked route.
Other OpenCode routes and the paid fallback stay selectable, and operators configure nothing extra.

## Optional DeepInfra Standard fallback

DeepInfra Standard is a paid fallback for `opencode/deepseek-v4.1-flash-free`.
Automatic implementation and review-preparation repair use it only after
the normal pool is exhausted, while the exact free route has an effective
block, the DeepInfra launcher is available, and the block authority confirms
the DeepInfra route is unblocked. A repair that
inherits Standard checks the normal pool again. Parallix rechecks the block
when dispatching each paid launch or retry, after the launch wrappers are ready.
Clearing the block or letting it expire returns the free route to normal selection.

Set up the free route above, then add this entry to `adapters.agents.routes`
in `workflow.config.json`.

```json
{ "agent": "opencode", "provider": "deepinfra", "model": "deepseek-ai/DeepSeek-V4.1-Flash-1017" }
```

Keep the DeepInfra entry out of the active eligibility list. Parallix reserves
it for recovery.

Add the provider below to the `provider` map in your OpenCode configuration,
such as `~/.config/opencode/opencode.json`. DeepInfra uses Standard when
`service_tier` is omitted.
[DeepInfra model API guide](https://deepinfra.com/blog/deepseek-v4-1-flash-model-overview-integration)

```json
{
  "deepinfra": {
    "npm": "@ai-sdk/openai-compatible",
    "name": "DeepInfra",
    "options": {
      "baseURL": "https://api.deepinfra.com/v1/openai",
      "apiKey": "{env:DEEPINFRA_API_KEY}"
    },
    "models": {
      "deepseek-ai/DeepSeek-V4.1-Flash-1017": {
        "name": "DeepSeek V4.1 Flash 1017",
        "tool_call": true
      }
    }
  }
}
```

Set `PARALLIX_ENABLE_DEEPINFRA=1` and export `DEEPINFRA_API_KEY` in the
environment that starts Parallix. The fallback is disabled by default.
If the enabled route has no key, the launch reports `DEEPINFRA_API_KEY` as
missing.

Parallix takes the key out of its inherited environment at startup. Pre-draft
hooks, verification, launcher probes, session exports and other providers do
not receive it. If tmux hosts Parallix itself, Parallix receives the key over
a private pipe. Parallix supplies the key to the admitted OpenCode process
and streams its output to any separate agent pane. If that pane does not
become ready before the launch deadline, Parallix reports a startup error
before OpenCode runs. The live terminal view shows the agent pane while its
OpenCode process is running. Closing that pane stops the supervised run. If
pane delivery is interrupted, run history preserves the provider outcome and
reports incomplete pane output.

## Web board

The local web board shows open missions and, by default, closed DONE missions
whose canonical delivery completion falls on or after local midnight six days
before today. This counts seven calendar days including today, and uses the
same boundary as the rolling statistics window. Administrative closure does
not extend retention. Set `adapters.web.completedMissionRetentionDays` to a
non-negative integer to change the day count; `0` retains no closed missions
with delivery evidence through today. Unclosed DONE missions stay visible.
Missing or malformed delivery evidence, including unavailable history, also
keeps the mission visible rather than silently omitting it.

The board follows the host's event stream without page reloads. While that
connection is lost, or when a refresh fails, it keeps showing the last validated
board under an explicit stale notice until a fresh snapshot arrives.

```json
{
  "adapters": {
    "web": { "completedMissionRetentionDays": 14 }
  }
}
```

## Product

`product.name` is a string, defaulting to `Workflow`. It pre-fills the product
name in `px setup`, which writes the configured value back to the generated
file.

```json
{
  "product": { "name": "Acme delivery workflow" }
}
```

## Tasks

`adapters.tasks.provider` names the task tracker implementation. `backlog-md`
is the only supported value in this release and is also the default; any other
value is rejected by configuration validation, so `px config` reports the
failure and task storage refuses to resolve rather than silently running
backlog-Markdown behavior under another provider name.

`adapters.tasks.storage` is either a string (default `backlog`) or an object
whose members are all strings. A string normally names the storage root, below
which Parallix derives its `tasks`, `completed`, archive, and draft
directories. If the string ends in `tasks`, it is the tasks directory itself
and the sibling directories are derived from its parent. The object form
recognises `tasksDir`, `completedDir`, and `archiveTasksDir`; each one it omits
is derived from the parent of `tasksDir` as usual, and the drafts directory is
always derived.

When a mission lands, Parallix moves its task file from the tasks directory to
the completed directory (`backlog/completed/` by default) and sets
`status: done`. No setting turns this off: the
completed record is what later landings check to drop stale task copies.

`adapters.tasks.stateMap` is a string path, defaulting to `state-map.json`.
When that relative file is absent, Parallix uses its shipped state map. Point it
at a repository map to translate lifecycle states for another board.

```json
{
  "adapters": {
    "tasks": {
      "provider": "backlog-md",
      "storage": { "tasksDir": "work/items", "completedDir": "work/done" },
      "stateMap": "config/state-map.json"
    }
  }
}
```

## Missions

`adapters.missions.baseDir` is a string, default `missions`, for mission
documents. `branchPrefix` is a string, default `mission/`; a trailing slash is
added when omitted. `worktreePattern` is a string, default
`../<repo>-<slug>`, whose `<repo>` and `<slug>` tokens become the primary
checkout name and mission slug. `primaryBranch` is an optional string; when it
is unset, Parallix detects `main` or `master`.

```json
{
  "adapters": {
    "missions": {
      "baseDir": "work/missions",
      "branchPrefix": "change",
      "worktreePattern": "../worktrees/<repo>-<slug>",
      "primaryBranch": "trunk"
    }
  }
}
```

## Verification

This repository's lint and compiler enforcement is described in
[Static analysis](static-analysis.md).

`adapters.verification.command` is an optional string. When present, it is run
through the shell and every `{{area}}` token is replaced with the selected
verification area. When absent, verification is a successful no-op.
`defaultArea` is an optional string, default `docs`, used when no explicit or
diff-derived area is available.

Parallix's own repository leaves the shared command unset. Handoff runs the
mission's declared gates, and the repository's unit suite runs as part of
`preIntegration` verification.

`px verify`, handoff, and autonomous review share successful active/review
verification. Backlog task bookkeeping does not invalidate it. Completed rebases,
including conflicts resolved in a terminal before restarting Parallix, advance
the recorded SHA without repeating the check. Parallix records completion through
a worktree-local Git `post-rewrite` hook that forwards existing hooks. A
`px rebase` that only fast-forwards the mission branch runs no such hook, so
Parallix records that movement itself when the branch reflog proves its own
rebase moved the branch; the before and after revisions are the real ones. New
implementation changes or toolchain changes require fresh verification.
Integration runs its explicitly configured checks. Local squash landing and
review-baseline mirroring add no publication verification tests; downstream CI
owns shared integration validation. The configured post-integration hook still
runs after the squash, for example to build and install a local package.
Repositories may choose to run tests in that hook.

Successful integration can also satisfy later `all` verification when
`adapters.verification.integrationCoverage` explicitly names the resolved
verification command and maps **every** check it performs to required
`preIntegration` gate keys. For example:

```json
"integrationCoverage": {
  "command": "./scripts/verify-local.sh all",
  "checks": {
    "docs": ["documentation"],
    "build": ["build"],
    "unit": ["unit"]
  }
}
```

The repository owner is responsible for complete, accurate coverage: gate names
or arbitrary integration commands alone prove no relationship to `all`.
Every configured integration gate must pass, with all named coverage gates
present, against unchanged clean inputs. A successful, complete run from the
review step's tests action can establish reusable evidence when
`integrationCoverage` is configured; `px integrate` only reads that record and
starts no gate. Without that optional mapping, the same
complete green execution remains successful and visible as gate-run evidence,
but cannot prove verification-command coverage or be reused by `px verify`.
A partial, failed, cancelled or malformed run cannot establish success. Older
records missing executor timing or the tested revision are ignored. When no
other valid evidence applies, verification runs again. Review, handoff and
`px verify all` report the integration evidence location and both the validated
and covered revisions when reusing it.

Integration-backed reuse requires the same checkout, branch, resolved command
and runtime/npm toolchain. Configuration and tracked substantive inputs must
also match, unless completed rebases, recorded the same way as for
active/review verification, carried the evidence to the current SHA. Reuse
still requires the same gate plan and coverage mapping. Otherwise
a different SHA requires a successful Git diff containing only `backlog/tasks/`
or `backlog/completed/` bookkeeping paths. A genuine release hook commit is
also verification-neutral when its bookkeeping trailer is present and its only
manifest change is the expected patch-version increment; dependency, script,
configuration or formatting changes remain substantive and require fresh
verification.

After a restart, the tests action can reuse the complete passing integration
receipt when Git proves the clean candidate has the same tree or differs only
by recognized bookkeeping. It uses the same receipt coverage as integration
admission and skips the gates when no repair requires fresh evidence.

Parallix can carry eligible agent and human approvals and a complete passing
integration receipt to a clean candidate after a completed rebase. Git must
record the completed rebase in the same mission worktree and branch; a
successful `px rebase` that only fast-forwards the branch is recorded by
Parallix. A fast-forward made directly with Git is not recorded. Each record
covers its own branch update. Evidence must reach that update's source and
follow the branch to the candidate's latest arrival. If the branch leaves a
covered path, repeating a later update requires a new record. A branch without
a Git reflog (for example `core.logAllRefUpdates=false`) keeps its hook-recorded
rewrites. Records can cover conflict resolutions made in Parallix or a
terminal and can link multiple rebases. Only verification-neutral bookkeeping
may bridge gaps in that chain. An unfinished rebase, a substantive edit outside
the chain or missing lineage prevents this reuse.

Policy replay and landing use the original judged revisions, review round,
and gate-run identity and times. A mechanical supersession remains in review
history and can be reconciled when the completed lineage reaches its recorded
revision and the current candidate. A withdrawn approval or a newer
applicable adverse decision still requires fresh approval. A changed gate
plan or toolchain, a newer failure, or a missing, incomplete or cancelled
receipt requires a current passing run through `px review`.

Starting a new integration run replaces earlier integration-backed evidence.
Dirty checkout inputs require normal verification.

Origin publication and CI independently verify the exact publication
candidate, including changes introduced during a rebase.

Captured external commands show terminal progress and completion marks with
elapsed time. Bash commands identify the shell payload or script being invoked,
so checks such as `bash -c "npm test"` and `bash -lc "npm run build"` are
distinguishable. Named verification labels retain their purpose and include the
invoked command. Multiline payloads are escaped onto one line, and recognized
credential-bearing text is redacted; direct Git arguments remain hidden.
Redirected logs receive one static completion row per displayed command.

When a captured command produces more output than its capture limit allows,
Parallix rejects the incomplete output instead of treating it as a clean result.
The check keeps its normal failed-gate handling and reports the failing
operation together with the byte limit, so the operator can narrow the query or
read it in bounded parts.

```json
{
  "adapters": {
    "verification": {
      "command": "./scripts/verify-local.sh {{area}}",
      "defaultArea": "all"
    }
  }
}
```

## Review

`adapters.review.provider` is `forgejo`, `none`, or `null`; its default is
unset, which leaves provider mirroring disabled. With `forgejo`, the optional
string `baseUrl`, `remote`, and `repo` values identify the Forgejo server, Git
remote (normally `review`), and `owner/repository` respectively. Environment
values for Forgejo URL and repository take precedence where supported.

`adapters.review.tmpDir` is an optional string naming the directory Parallix
writes review artifacts into, resolved relative to the repository root when it
is not absolute. Its default is the operating system temporary directory. Point
it at a repository-local directory when the review sandbox may not reach the
system temporary directory.

```json
{
  "adapters": {
    "review": {
      "provider": "forgejo",
      "baseUrl": "http://localhost:3300",
      "remote": "review",
      "repo": "acme/delivery",
      "tmpDir": ".parallix/review-artifacts"
    }
  }
}
```

## Agents

Agent selection follows the effective policy in `config/agents.json`. Random
selection gives each eligible, available choice an equal chance. Weighted
selection requires an explicit finite nonnegative numeric weight for every
configured choice, including currently unavailable choices. Zero means
no chance in a weighted draw. All-zero configuration is invalid. If blocks,
availability or exclusions exhaust a valid weighted pool, selection reports
recoverable exhaustion so normal workflow fallback can proceed. Unknown strategies
and missing or invalid weights must be corrected before retrying. Very large finite weights are scaled for sampling;
an unrepresentable weight range fails with a configuration diagnostic.

Review requires its own nonempty eligibility policy and cannot inherit a generic
pool. Board review resume uses the worktree policy when present; otherwise it
uses the default resolver, including the shipped policy when no local config exists.
Act-on-review uses the active policy. `WORKFLOW_AGENT` takes precedence over
draws, including zero weights, while eligibility, blocks and exclusions still
apply. An exact route override must be registered and eligible. A family override
prefers the family entry when eligible, then the first eligible registered route
of that family in policy order. Launcher availability is checked before launching.

A runtime usage-limit block stops applying at its recorded expiry, whether that
is a legacy local `YYYY-MM-DD HH` hour or an ISO timestamp with an offset; an
active block with an unreadable expiry stays blocked. An explicit entry in the
operator-local `agents.local.json` blocklist takes precedence over a runtime
family block. Setting `{ "blocked": false }` removes that family-wide restriction
from eligibility. An active family block covers all of its routes.
Usage and overload blocks apply to the resolved model and provider route. For
example, a provider-qualified OpenCode model can be blocked while another
model or provider for the same family remains eligible. Launches whose exact
route cannot be resolved retain family-wide blocking. Review approval planning
and custom capacity admission also check each candidate's configured route.

The Board header names the provider and model of an effective route block
for its checkout. To let that route launch before
its block expires, add a matching entry to `routeBlocklist` in the
operator-local `agents.local.json`. Use the family, provider, and model shown
by the block. The following entry overrides only the specified route.

```json
{
  "routeBlocklist": [
    { "agent": "custom", "provider": "opencode", "model": "example-model", "blocked": false }
  ]
}
```

The override applies while the entry is present. Remove it after recovery to
restore runtime cooldowns for that route.

Recognized Claude 5-hour limits and Codex usage limits use the reported reset
rounded up to the next hour. For Codex, Parallix chooses the latest reset from
the exhausted primary and secondary structured windows. When a start-of-turn
rejection omits those windows from the rollout, Parallix asks the same isolated
Codex account for its structured rate limits. If that lookup cannot provide an
exhausted-window reset, the one-hour fallback applies. A successful launcher
presence check does not clear a usage block.

A structured provider signal for unavailability applies a five-minute block.
Examples include HTTP 529 and a terminal Pi connection failure reported by its
SDK. When the SDK has exhausted its retries, Parallix proceeds to routing
without opening another Pi session. If the eligible pool is exhausted, Parallix
reports the provider availability block. Both usage and availability blocks
require a structured provider signal.

`adapters.agents.maxConcurrentCustom` is an optional positive integer enforced
across local custom-agent processes that share `PARALLIX_HOME`; its default is
unlimited custom-agent launches. When the custom pool is saturated, draft,
active, act-on-review and review launches can switch to another eligible agent.
Review switches only to a family independent of the implementer. An assigned
parallel reviewer slot or a launch without an eligible alternative waits for
custom capacity. `subagents.maxParallel`
is separate: it is an
advisory prompt limit for subagents created inside one agent, not process
admission control. `models` is an object whose keys
are agent-family names and whose string values are model identifiers; unlisted
families receive no model argument. `runners.custom` is `opencode` or `pi` and
defaults to `opencode`. `subagents.maxParallel` is an integer or `null`,
defaulting to no limit; zero also means no limit. `runners` and `subagents` are
closed objects: `custom` and `maxParallel` are their only permitted keys, and
any other key is a configuration error. `extraWritableDirs` is an optional list
of absolute host directories the agent sandbox additionally mounts writable
outside the mission worktree, for build-tool cache directories such as
`~/.gradle`; it applies to both implementer and reviewer launches, and an
absent or empty list leaves the default confinement profile unchanged.

For launches with a configured model or the custom runner, Parallix resumes
only when the prior session ID belongs to the same family, runner, model and
provider route. A route change starts a fresh session in the existing mission
worktree, where any on-disk changes are still available.

Register exact implementation routes in `adapters.agents.routes` in
`workflow.config.json`. Set `agent` to `opencode`, `pi`, or `custom` to
choose a provider-qualified model. `custom` uses its configured runner.
Codex accepts `openai` routes when Parallix can establish that Codex uses
its built-in provider.

Use `px active <slug> --implementer opencode:provider-a/vendor/model` to prefer
the first route below. A family name prefers its configured default. When the
preferred launcher is blocked or unavailable, Parallix tries the next eligible
choice. Repair uses the implementation policy and the route that actually ran.

`adapters.agents.routeFallbacks` maps a registered primary route to a distinct
registered target route. The target can use a different agent, model, or provider
and can sit outside the automatic eligibility pool. Parallix considers it only
when the primary has an active family or exact-route block. The target needs a
working launcher and must pass its own block and family exclusion checks,
including the reviewer-family exclusion during repair. When neither the primary
nor its mapped target can launch, Parallix tries other eligible routes.
A launch waiting for a custom-agent slot can switch to an eligible non-custom route. This also applies when either route was selected
through a mapping. While waiting for a mapped custom route, Parallix returns to
selection if the mapping becomes ineligible.

Parallix rechecks the mapping before launch, including before releasing a
tmux-hosted command. Clearing or expiring the primary block makes the primary
eligible on subsequent attempts. The running attempt continues on its selected
route. A repair or retry that changes routes through a mapping starts a fresh
session in the same worktree, including when a new `px review` process resumes
a pending repair and returns to the primary after an unrelated route ran while
the mapped routes were blocked.
Reviewer-family exclusions apply when a repair reassesses the primary.
Mission assignment follows the family that actually launches.
Review preparation uses that assignment for reviewer selection and for
resolving shared-file rebase conflicts.

```json
{
  "adapters": {
    "agents": {
      "maxConcurrentCustom": 2,
      "models": { "codex": "gpt-6.2-sol", "custom": "local-model" },
      "runners": { "custom": "pi" },
      "routes": [
        { "agent": "opencode", "provider": "provider-a", "model": "vendor/model" },
        { "agent": "opencode", "provider": "provider-b", "model": "vendor/model" }
      ],
      "routeFallbacks": {
        "opencode:provider-a/vendor/model": "opencode:provider-b/vendor/model"
      },
      "subagents": { "maxParallel": 3 }
    }
  }
}
```

`adapters.agents.replicaPools` maps logical custom-agent models to one or more
serving targets. Each replica has a stable `id` (letters, digits, underscore,
dot, colon or hyphen), a serving `model` from the Pi registry, and a positive
integer `capacity`. Use `provider/model` for the serving model to select a Pi
registry provider explicitly. The optional descriptor field `provider: "pi"`
declares the required launcher. Pools require the Pi runner, and serving
targets within a pool must resolve to distinct models.

The pool is read from the requesting checkout, the same file that names the
logical model, so a mission worktree can use a pool before it lands on the base
branch. The `maxConcurrentCustom` limit still comes from the canonical checkout.

Admission enforces the replica limits and `maxConcurrentCustom` together.
A continuation prefers the previous serving model from Pi's session history
when its replica has space. Otherwise it takes the first available replica
in configuration order and binds to it until that launch exits. Pooled sessions
disable ambient Pi extensions to protect that model binding.

Each Pi prompt starts with a fresh tool-call loop guard, including resumed and
pooled sessions. The guard warns after three consecutive calls with the same
tool, arguments and observed result. It allows four executions and blocks the
fifth identical proposal before it runs, using the previous four results. A
different call can proceed in the same prompt. Three consecutive blocks end
the prompt with a tool-loop failure, which the workflow handles under its
existing recovery limits. If the enabled guard cannot load, the Pi prompt fails
before contacting the provider. Set `PARALLIX_NO_PI_LOOP_GUARD=1` to disable the guard.

Replica IDs share a counter across repositories that use the same admission
database. Use the same ID for the same serving target. When capacities
disagree, the lowest value declared by the requesting pool or held by a live
lease governs allocation. Run history and statistics use the configured logical
model. Assignment and release appear in the existing launch log.

Remove `replicaPools` to disable binding while keeping `maxConcurrentCustom`.
The configured logical model must then be directly available in the runner.
Models outside a configured pool also use the overall limit only.

```json
{
  "adapters": {
    "agents": {
      "maxConcurrentCustom": 2,
      "runners": { "custom": "pi" },
      "models": { "custom": "local-model" },
      "replicaPools": {
        "local-model": [
          { "id": "replica-a", "model": "local/serving-a", "capacity": 1 },
          { "id": "replica-b", "model": "local/serving-b", "capacity": 1 }
        ]
      }
    }
  }
}
```

List registered `agent:provider/model` keys alongside family names in any
step's `eligible` list (`draft`, `active`, `review`) to include them in automatic
selection for that step; repair and recovery use the `active` list. In a weighted
policy, use those same keys in `weights`. The Board implementation picker shows
the availability of each route, and the Board accepts a route key for draft,
execution and review. Use `px active <slug> --implementer <route-key>` to prefer one.

When `workflow.config.json` exists, loading a working-tree `config/agents.json`
refuses an eligible entry that cannot run: a family without an
`adapters.agents.models` entry, a route missing from `adapters.agents.routes`,
or an entry that is neither a family nor an `agent:provider/model` key. The
message names the agent, the step and the missing piece, so a listed family
never launches on its runner's own default model.

Draft reads the agent policy and models from the mission worktree. If a
retry reports an invalid agent, correct the configuration in that worktree.
A change on the base branch alone leaves an existing checkout unchanged.

Drafting and review also accept a registered route key:
`px draft <slug> --agent <route-key>` and a Board draft or review start launch
prefer that exact provider and model. Draft repair prefers the route that last
ran. When a preferred route is blocked or its launcher is unavailable, Parallix
falls back to another eligible agent.

## Terminal sessions

Mission operations automatically use tmux when it is installed and runnable,
including review, integration and draft work that Parallix runs in the background
for the board or an agent; only an explicit `pipe` host, an unavailable terminal or
a headless foreground command uses pipes. Background executor hosting does not
require a TTY; foreground hosting and attachment do. No configuration is
needed. A mission keeps one terminal across commands, agent roles and retries,
including after work stops. Each hosted Parallix command uses the operator
state directory of the process that launched it, even in a reused terminal.
If the checkout disappears before the hosted command starts, the operation
stops and its retained output names the missing checkout.

In `px web`, click a mission card to view its live tmux output. The view
keeps updating while open, including when the board changes. A stalled read
shows an unavailable message after thirty seconds and retries while the view
remains open.
If a refresh is interrupted after output has loaded, the view keeps the last
capture visible with a retry notice until the connection recovers.
For missions without a live tmux session, the view shows the latest retained
agent-run output when available, labeled as recorded output with its run dates.
Agents started outside Parallix are not captured by this view.

Terminal state splits by what it holds: sockets, launch scripts and fifos stay
in the private runtime state directory, while the private transcript of a
mission's output is bulk data and stays on disk-backed storage under
`PARALLIX_HOME`, with a bounded kept volume. When neither the state home nor the
disk-backed system temporary directory can hold it, the launch reports the
remedy instead of writing to memory-backed storage. See
[agent terminal sessions and run history](agent-run-history.md) for the storage
selection, the limits and what the console reports when output is no longer
retained.

Explicit host and unavailable-tool overrides remain available through
`px config` and the workflow configuration schema. `whenUnavailable: "fail"`
applies only to `host: "tmux"`; automatic hosting always falls back if a terminal
cannot start, and never retries an operation that already started. Terminal hosting changes
observability, not lifecycle, verification, retry or security authority. See
[agent-run history](agent-run-history.md) for attaching, idle-terminal cleanup
and retained-output retrieval.

## Prompts

Each shipped stage prompt (draft, execute, review, act-on-review, portfolio) is
assembled from two files: a mandatory **Parallix core** half that the loop
mechanically requires (artifact paths and filenames, `{{placeholders}}` the
harness substitutes, parser-visible tokens and formats, permitted
`px`/`git`/`Forgejo` commands, safety and separation-of-duties rules, and
lifecycle mechanics), and an overridable **default-opinion** half that is taste
(how to review, evidence standards, thoroughness, tone).

`adapters.prompts` accepts `override`, `reviewOverride`, and the boolean
`contextCompaction`. When both override paths are unset, Parallix assembles the
shipped core and default-opinion halves. A shipped default-opinion half may be
empty when a stage has no tailorable opinion content.

When `override` is set to a repo-relative or absolute path, Parallix assembles
the same mandatory core half and reads the local opinion from that one file.
For draft, execute, act-on-review, and portfolio, that file replaces the shipped
opinion half (including an empty shipped default). `reviewOverride` selects a
review-only local opinion and takes precedence over `override` for that stage;
draft, execute, act-on-review, and portfolio ignore it. The distributed review
opinion file exists but is zero bytes, so a clean installation supplies only the
generic mandatory review contract. Parallix's own checkout uses the review-only
boundary for its counterexample policy. The core half is always assembled in
and cannot be dropped by either override, so no mechanically required
instruction is removable.

```json
{
  "adapters": {
    "prompts": {
      "reviewOverride": "config/my-review-opinion.md"
    }
  }
}
```

An unknown key beneath `adapters.prompts` (for example
`adapters.prompts.draftOverride`, or any property other than `override`,
`reviewOverride`, and `contextCompaction`) is rejected through the existing
configuration-error path. The five shipped default-opinion files selected when
no applicable override is configured are `prompts/draft.md`,
`prompts/execute.md`, `prompts/review.md`, `prompts/act-on-review.md`, and
`prompts/portfolio.md`.

### Context compaction

Parallix-requested compaction defaults on. To opt out, set:

```json
{
  "adapters": {
    "prompts": {
      "contextCompaction": false
    }
  }
}
```

Omitting this field or setting it to `true` enables compaction. Only boolean
values are valid. The repository's explicit value overrides the built-in on
default; there is no environment, per-user, per-agent or per-stage override for
this policy. An opinion override does not replace the core policy. Inspect
repository configuration with `px config` and the public schema.

Enabled prompts request compaction after recorded checkpoints and successful
mission gates, before review rounds after the first, and before acting on review
findings, including missions with no gates. Both policies use `px status` as the Mission-state authority and retain
mission-state reloads, durable evidence, failed-gate diagnostics and review
rules. Failed gates retain their diagnostics during repair.

This policy controls Parallix's instructions, not the provider's automatic
near-context-limit safeguards. Those remain governed by the agent runtime's
configuration. Checkpoints continue in the retained conversation; toggling this
option does not start fresh checkpoint sessions. See
[the context-management decision](adr/0066-mission-context-management.md) for
its rationale.

## Integration

Parallix lands changes into the mission's local target branch. `px review`
and `px active` run the configured checks. `px integrate` checks the required
approval and recorded test results for the current candidate before landing.

Leave `integration.mode` unset or set it to `local`. Other values are
configuration errors. See [the branch model](adr/0045-parallax-branch-model.md)
and [the integration gate policy](adr/0041-integration-pipeline-gates.md).

## Draft

A mission worktree is a fresh checkout: nothing the repository installs or
generates is there yet, so any agent or gate that depends on it fails in the
worktree. `adapters.draft.preDraftCommand` is an optional string that prepares
it. `px draft` runs it in the new worktree before any agent or gate runs there,
with `PRE_DRAFT_HOOK_SLUG` and `PRE_DRAFT_HOOK_WORKTREE` in its environment. A
failing command stops the draft as an environment failure, before an agent is
launched; it is not treated as the implementer's failure. Make it idempotent: a
re-run of the draft runs it again. An empty string is the same as unset.

Each run logs its command, exit code, monotonic duration and whether the package
store was already populated, and the draft output separates worktree checkout
time from hook time. A failed hook prints its exit code and the tail of its
output. Repair the environment or the command and re-run the draft.

Parallix's own hook installs dependencies through a wrapper that records the
semantic dependency identity of the last successful install in the worktree, so
re-running a draft in a worktree whose identity still matches does not install
again. A release version-only change leaves that identity intact; a dependency,
resolution, integrity, install-policy or pinned-toolchain change, and a missing,
unreadable or failed install, all require reconciliation. The record lives in the
worktree, so parallel worktrees never share or overwrite each other's install
state, and a successful record is published only after the installer exits zero.

```json
{
  "adapters": {
    "draft": { "preDraftCommand": "./scripts/px-install.sh" }
  }
}
```

## Integrate

Both integrate hooks are optional strings with no default. Each runs from the
base checkout and receives `INTEGRATE_HOOK_SLUG`,
`INTEGRATE_HOOK_BASE_WORKTREE`, `INTEGRATE_HOOK_BASE_BRANCH`, and
`INTEGRATE_HOOK_VARIANT` in its environment. A failing hook aborts the
integration.

- `adapters.integrate.preCommitCommand` runs in the mission worktree after the
  mission is rebased onto its base branch and before recorded-tests admission.
  Tracked files it modifies are committed onto the mission branch and land
  inside the mission's squash commit. `px integrate` does not run gates after
  the hook: it re-reads the tests action's recorded receipt for the resulting
  candidate and refuses when the receipt is no longer current. The narrowly
  tagged patch-version allocation is verification-neutral under the recorded
  equivalence rule; any other substantive hook change requires a fresh tests
  action before integration can continue. Use the hook for repository metadata
  that must land with the mission, such as a version bump, so each mission lands
  as exactly one commit. Make it idempotent: a retried integration runs it
  again. A dry run does not run it.
- `adapters.integrate.postIntegrateCommand` runs once after a successful
  non-dry-run integration. The landed commit is already final at this point, so
  the command must not commit.

```json
{
  "adapters": {
    "integrate": {
      "preCommitCommand": "./scripts/bump-version.sh",
      "postIntegrateCommand": "./scripts/refresh-px.sh"
    }
  }
}
```

## Lifecycle gates

`adapters.gates` declares ordered, per-phase lifecycle gate commands. It is
**disabled by default**: omit the section (or a single phase key) and that
phase runs no gate. This keeps Parallix usable in any repository ecosystem
without an implicit Node, npm, tsx, `scripts/verify-local.sh`, or directory
layout requirement — a repository that does not configure gates selects none.

Each phase is an ordered array of gate objects. A gate object has a required
non-empty string `key` (used in logs and failure reports), a required
non-empty string `command` (an exact runnable shell command with no trailing
prose), an optional numeric `order` (default `0`; gates run in ascending
order), and optional `after` keys for gates that must finish first.

Gates run serially unless the repository opts a phase into parallelism
with `parallel`. A finite limit bounds simultaneous gates; `"unlimited"` starts
every ready gate without waiting for another check to finish. A gate
with `after` waits for each named producer. Output is emitted as a complete,
labeled section per gate after it finishes, so concurrent command streams stay
readable. When the interactive dashboard is unavailable, each gate instead
prints a readable start and completion line as it runs. In `handoff` and
`review`, a failure stops queued gates, terminates active gates, and blocks the
phase. In `integration`, a failure does not stop independent gates: every gate
that can still run finishes, and a gate whose `after` prerequisite failed (or was
itself blocked) is reported as blocked and not run. The phase then reports each
failure, blocked gate and cancelled gate separately, and integration routes the
first failure through gate rebound. Operator cancellation is the only thing that
stops running gates early, and cancelled or blocked gates are never recorded as
passes or failures.

Set `adapters.gates.maxConcurrent` to cap independent verification runs across
processes and worktrees sharing Parallix admission state. Like
`adapters.agents.maxConcurrentCustom`, it accepts a positive integer; omit it for
unlimited runs. A value of `1` serializes runs. The canonical checkout owns the
limit, so a mission worktree cannot raise it locally. This is separate from
`parallel`, which still controls gates within an admitted phase run. When the
canonical `workflow.config.json` is invalid, shared admission reports its path
and validation errors before starting a process.

For finer control, declare named shared capacities with
`adapters.gates.resources` (for example `{ "test": 1 }`; values are positive
integers) and assign individual gates to one with `"resource": "test"`. Each
tagged gate command takes its own slot before child launch and keeps it until
that command and its waited descendants settle. The slot is then available to
another command even while unrelated gates in the first phase continue.
`parallel` still controls how many admitted checks run together within that
phase. In a parallel phase, waiting for a resource does not consume phase
capacity, so ready producers can progress. A serial phase instead holds its
single phase slot while waiting, preserving declared order. A gate with unmet
dependencies has not acquired its resource yet. Gates without a `resource` do
not acquire a resource slot. Set
`adapters.gates.verificationResource` to a declared resource
to put the shift-left verification between active and review under the same
capacity: the configured verification command (`px verify`, pre-review) and
mission-declared handoff gates then wait for that resource slot too. Resources are independent of `maxConcurrent`, which still
serializes whole runs (and mission-declared gates) when set; combining both is
allowed. A `resource` that is not declared, or a limit that is not a positive
integer, fails validation and the phase fails before any gate command starts. As
with `maxConcurrent`, the canonical checkout owns every limit it declares; a
mission worktree can only add resources the canonical checkout does not declare yet.

Admission state normally lives in the operator database selected by
`PARALLIX_HOME`; lease admission uses its own connection and transaction owner,
independent from workflow and operational-history writes. Processes using
different operator homes can share lease-only state through
`PARALLIX_CUSTOM_ADMISSION_HOME`. Parallix self-development shares one `test` resource slot across its unit,
integration, workflow and browser test gates instead of serializing whole runs;
quality-gate, agent-smoke, implementation work and agent capacity remain independent.

A waiting run or gate starts when the previous holder and its gate descendants
have settled. The terminal shows the resource wait before the gate starts, and
the recorded child wall time begins after admission.
Cancelling a queued gate records an interruption without a child start or wall
time. Cancelling a running gate terminates its owned process groups before
releasing the slot. A child exit observed before cancellation keeps its result.
Interrupted owners
are recovered using process identity and liveness, including surviving descendants.
Nested public gate invocations from a gate are rejected before launching children,
so a gate cannot wait on its own owner. This policy reduces contention; it does
not establish the cause of earlier deadline failures or guarantee their absence.

The gate section rejects unknown settings and invalid types; consult the
[configuration schema](../config/workflow.config.schema.json) for its contract.
An unreadable or invalid `workflow.config.json` aborts gate-plan loading; it is
never treated as an empty gate plan.

```json
{
  "adapters": {
    "gates": {
      "parallel": { "preIntegration": 2 },
      "preHandoff": [
        { "key": "build", "command": "npm run build", "order": 0 }
      ],
      "preIntegration": [
        { "key": "build", "command": "npm run build", "order": 1 },
        { "key": "workflow", "command": "npm test", "order": 2, "after": ["build"] }
      ]
    }
  }
}
```

Each configured command runs in the phase checkout — the mission's base
worktree for handoff and integration, the review checkout for the review
phase — and receives three environment values:

- `PARALLIX_MISSION_SLUG` — the mission slug.
- `PARALLIX_CHECKOUT_PATH` — the resolved checkout path the command runs in.
- `PARALLIX_PHASE` — the exact phase identifier: `handoff`, `review`, or
  `integration`.

A non-zero exit from any configured gate blocks that phase's state transition
or merge; a successful gate permits the normal transition. Gates are language
and toolchain neutral: the command may be `cmake --build` and `ctest` for a
C++ repository, `npm run build` for a Node one, or any other shell command.

A gate runs by default. Set `"reuse": "clean-tree"` only for deterministic,
side-effect-free checks whose inputs are covered by the committed tree and
toolchain. Parallix can reuse a pass on the same checkout and branch when the
gate plan and execution inputs still match. A completed same-tree rebase and
verification-neutral bookkeeping, such as a Backlog task update, can preserve
the pass. A new workflow operation or terminal capture can reuse it too. The
proof keeps the revision that actually ran the command.

A matching declared gate can also cover an opted-in `preIntegration` gate
when the command isolates itself from the lifecycle environment. For example,
`/usr/bin/env -i /bin/sh ./scripts/check.sh` clears the
inherited phase and mission values before the check. Use literal arguments and
a shell without an inherited startup hook or custom options, so the shell
cannot consume those values before clearing them. Commands using the phase or
mission environment keep those values in their reuse scope.

The gate runs when its checkout, branch, plan, inputs or toolchain change
outside those rules. A dirty checkout, unfinished rebase, missing or
unverifiable proof, or newer applicable failure also requires execution.
Gates that declare dependencies or provide a dependency for another gate
run to preserve their execution and artifact requirements.

`preHandoff` gates run during review preparation, before a verified Review is
submitted. The Mission has already entered review. This operator-owned key and
the `PARALLIX_PHASE=handoff` gate context retain their configured meaning.
`preReview` gates run when a review is submitted with the `approve` outcome —
that is, before the `review` → integration transition, not before the review
itself. `preIntegration` gates run through the tests action that `px review` and
`px active` enter for an approved candidate, or that a verification policy
selects. `px integrate` never substitutes for a missing run: when the operator
invokes it on an approved candidate whose only missing evidence is current tests
(for example after a clean rebase moved the candidate), it runs the tests action,
records the operator's human approval once they pass, and lands. Integration
admits and lands only from the current recorded passing run. A fresh review of a repaired revision can
use a passing run that already covers that revision. Integration refuses and
names tests when the run is missing or stale, including after a rebase or base advance. `px integrate <slug>
--dry-run` reports that readiness, and the fast path it would take, from recorded facts and runs no gate.
Repairable failures of a tests-action run enter one retained integration repair
handoff with a checkpoint per failed gate and must rerun the complete configured
plan; existing human-only classifications stop with their evidence and launch
no agent. Configuring one phase does not require configuring the
others; unconfigured phases remain gated-off.

With Forgejo, the `parallix/pre-integration` status on the tested commit shows
the current gate verdict and its run ID. Routine starts and full passes appear
in the commit's status history. Failure, interruption, cancellation and passes
that relied on earlier validation include a gate breakdown in the PR
discussion. Distinct failures keep their own reports, including when a newer
run has already taken over the status on that commit. Interrupted runs show
the gate plan they started with.

The **Review and repairs** comment tracks current checkpoint and review
actions. It shows when a repair was submitted, what needs to happen next, and
the exact verification run and revision that settled it. A passing gate run
can still leave review or an operator decision pending. Use
`px status <slug> --json` for recorded checkpoints, verification receipts,
and review history with finding IDs, including when the PR summary runs out
of space.

Failure reports show a short, credential-scrubbed excerpt when output is
available. They identify the tested revision, run, and gate, and give the
path to the captured streams in the verification checkout. Operators with
access to that checkout can open the metadata and stream files there for as
long as recovery evidence is retained.

Parallix serializes competing publication updates on one host and checks
Forgejo for an accepted write before retrying. Older updates cannot replace a
newer status on the same revision. The PR head's status, formal reviews,
approval withdrawals and operator decisions keep their own identities.
Publication failures leave verification and review authority with the
recorded workflow.

A repository with no `preIntegration` gates has nothing to run, so its
integration tests pass: the tests action records that pass against the tested
revision, and board, status and metrics show it as an ordinary passing gate
result. `requirePreIntegration` opts the repository into a fail-closed
integration merge instead: it defaults to `false`, so an unconfigured
repository completes the integration path with the always-passing no-gates
result above; set `"requirePreIntegration": true` to make an empty or
missing `preIntegration` list abort the merge instead — the equivalent of the
historical mandatory-gate invariant. It is repository configuration, not
hardcoded product policy: one repository can fail closed while another selects
no gate at all. The same requirement applies to integration dry-runs, so a
missing mandatory plan cannot be reported as a successful pre-validation.
When gates are configured they run and must pass.

## Workflow safeguards

Configuration does not waive the lifecycle checks. Before review, a handoff
checks the required mission artifacts and evidence, rebases on the primary
branch, and runs verification plus any declared gates. A failed check keeps the
mission with the implementer rather than consuming a reviewer round.

Integration requires a recorded reviewer approval and a current recorded passing
run of the repository's `adapters.gates.preIntegration` commands (recorded by
the tests action; `px integrate` never runs them), and verifies the exact
resulting tree. These built-in lifecycle controls remain in force alongside the
configurable gates above.

Integration gate and squash-hook repairs use the Mission's recorded implementer,
including database-only missions. A missing Backlog task does not select a new
agent when the Mission already names its implementer.

In the self-hosted workflow, integration removes stale active-task copies when
an existing completed record is canonical, preserving that completed history.
Cancelled task-provider records in `backlog/archive/tasks/` are legitimate
history and must be preserved; they are distinct from retired Mission ledgers.
The final landing guard checks a disposable copy of the tree destined for the
squash commit, including closeout and excluding unrelated staged board changes.
A failed check leaves the base
branch unchanged; a payload change during verification requires a retry.

When changing shipped core or default-opinion prompts, update the corresponding
entry in `test/fixtures/prompt-split-parent.json` in the same mission. Preserve
byte-identical assembly, instruction order and the prompt's non-blank content;
the integration consistency gate rejects an unmatched fixture before landing.

## Review classification

First reviews always use the general reviewer. Ordinary qualifying re-reviews,
including prior findings and human/operator requests, use the active three-question
panel by default. Human feedback is evidence for the panel. Missing recorded
revisions and genuine evidence/provider failures retain the general reviewer.
No separate per-obligation route, activation flag or sample quota is required.
The global shadow and opt-out modes described below remain available.

An approved integration repair stays resolved when a later human/operator
correction withdraws that approval for another reason. The old gate failure
remains in history; it does not make the new correction an integration repair
or supply stale repair context to its reviewer.

After two consecutive classifier returns, the next eligible panel round hands
off to the general reviewer. A general-reviewer decision or classifier clear
resets that count. Integration repairs retain their weakening route.

The operator-selected experimental baseline asks three frozen resolution
questions in separate configured Jev calls. All three must finish successfully:
V3 votes to approve at a selected `addresses` probability of at least 0.51;
V1 votes to approve at 0.80 or reject at a selected `does_not_address` probability
of 0.89; the original question votes only to reject at 0.89. V3 rejection and
original approval channels are disabled. Confidence is not the routing score.
Approval votes without rejection clear the prior obligations; rejection votes
without approval return them to the implementer. Conflicts, no votes, incomplete
or invalid results, provider failures and stale revision/version results retain
the general reviewer. No partial panel can approve.

A supported clear is an exact-revision Jev contribution to the recorded reviewer
policy. With two independent general reviewers available, it replaces one
selected reviewer and the other must still settle the round; that reviewer's
request for changes remains decisive. With only one independent reviewer
available, the Jev contribution satisfies the requirement without launching
that reviewer. The contribution survives restart and is visible in `px status`.
If you edit success criteria while a review of those criteria is pending, the
round returns to general review and stops counting its recorded Jev approval.
A supported return still sends the complete original obligations directly back
to implementation. Jev remains a classifier, not a coding-agent family.

A pending integration repair whose patch assessment finds a changed mission patch
requires the normal repository reviewer. This also applies when `px review` resumes
the assessment after an interruption. Other integration repair rounds use the
weakening questions rather than that panel.
Repair status, reviewer context and PR comments keep the validation event bound
to the candidate it actually checked. If review then requests more changes, the
timeline reports those later fix and approval revisions separately; it does not
describe them as validated unless the existing proof-reuse policy covers them.
Older repair history that lacks validation or assessment provenance says it is
unrecorded instead of inferring it from a later review or handoff.
A substantive repair can be classified with or without an admitted green gate
re-run. A recorded result is admitted only when it names the failed gate, precedes
the review round, and covers the candidate or an equivalent mission patch.
Without an admitted fact, the packet says the failed gate has not been re-run at
this revision and that Parallix re-runs every integration gate before integration,
refusing integration if any fails. The classifier judges preservation, not whether
the failure is fixed. The frozen V4 question first asks whether the repair weakened or bypassed
the checked obligation (deleted, skipped or excluded the check, loosened
assertions, or raised a budget without measurement evidence); the approval is
restored when the answer selects `preserves` with probability at least 0.60.
If V4 does not clear, the frozen measured-limit V5 question asks the same packet
and uses the same threshold. V5 permits a resource-limit raise only for the check
that failed, when the failure lines report a measured overrun and the new limit
is finite and at most about twice that measured value. Commit messages never
replace that measurement; removing a limit, raising an entry that did not fail
or lowering a quality bar is weakening. A V4 clear makes no V5 call. The packet carries the
failed gate, its extracted failure lines, the plain prior-to-candidate diff
restricted to the files whose mission change differs (Backlog records excluded),
the repair commit subjects, both main baselines with the main commits a rebase
brought in, and the admitted gate fact or integration re-run guarantee. Baselines
are the recorded main commits each revision was built on, including when main
was rewritten; missing provenance retains general review.
Every other outcome (below threshold, weakens, insufficient
evidence, call failure, unavailable evidence, empty or bookkeeping-only repair,
over-budget packet) leaves the round with the general
reviewer, and the weakening answer can never return a mission to the implementer.
The restored approval records its own decision source and policy version with the
approved revision, candidate, gate, whether a fact was admitted, `preserves`
probability, the clearing question and both question versions. Validation revision,
time and relation are recorded only with an admitted fact. Classification never
replaces mandatory pre-integration gates.

Re-review packets start with the repair delta and changed paths even when
the prior findings and response do not cite them. When both review subjects
retain baselines, the repair is a comparison of their baseline-relative mission
changes, excluding changes made only on main. Both baselines and main commits
touching failure-cited paths are supplied as separate provenance, so a failure
fixed by main remains visible. Missing baselines are explicitly labelled as a
plain revision comparison that may include main changes.

Complete selected candidate files provide context. Large packets use approximate
sizing to batch optional omissions before exact admission; small fitting packets
retain their context. Every admitted panel question satisfies the provider's exact
token accounting and request-byte limit, including required evidence, omission
metadata and question overhead.
All packet builders use the same omission order: optional whole-file context
first, then per-file diffs from largest to smallest token cost, then long commit
lists shortened with kept and dropped counts. Each omitted diff is named with
its added and removed line counts, and the packet states that those changes
were not shown. The panel must select insufficient evidence, and the weakening
question must not select preserves, when an omitted change could decide the answer.
The minimum mandatory request includes obligations, failure lines, validation,
the required omission manifest and fixed request/question overhead. If that
minimum cannot fit, the round defers to the general reviewer with
`evidence-over-budget` (or `weakening-over-budget`). No selectable candidate
excerpt records `evidence-preparation-fallback`; pinned read failures record
`evidence-read-failed`.
Classifier measurements record omitted diff counts and omitted token counts.
`px stats` separates clears with omissions from clears without omissions;
historical measurements without omission fields are shown as unknown.
Each final panel question also needs known provider accounting within 32,000
input tokens and 30,000 state-plus-longest-question tokens. `px stats` retains
fallback reasons for evidence, provider, conflict and stale-result failures.

The earlier archived packing baseline produced 17/46 supported decisions on the fitted development
corpus and one supported approval in a frozen 10-case cohort. Development
samples include synthetic and correlated repairs; the fresh cohort had only
historical approvals and three preparation failures. These observations do not
establish production coverage, rejection recall, zero error or workflow savings.
Scores are routing signals, not probabilities that the PR is correct.

The operator will collect ten new regular-development samples over 1–2 days
and evaluate them separately. Keep the questions, thresholds and route fixed; retain per-question choices, probabilities, votes, actual models and
bounded usage/cost with the panel outcome, revisions and evidence identity.
Replay exported local measurements against the frozen policy, then audit the
pinned source and original obligations. Report preparation failures, abstentions
and ambiguous cases separately. Compare relative agreement with the general
reviewer and source-supported correctness: a shared mistake is still an error.
This future study is not part of the implementation's completed evidence.

Configure the classifier through the operator environment used by the decision adapter.
Run `px setup` or `px setup-review` to provision its dedicated `jev` Forgejo
review identity and token alongside the review users. It is a classifier, not
an eligible coding-agent family. Its formal review and local decision record
identify the same candidate revision and original findings.

Set `PARALLIX_JEV_REVIEW=off` in the operator environment to opt out, or `shadow`
to collect classifier judgments while the general reviewer makes the decision.
The default is enabled when the decision adapter and review identity are
available. Invalid mode values disable routing. Missing classifier credentials or
review tokens leave ordinary review usable.

`px stats` shows one local-time PR Classification analysis table comparing this
week and last week for re-reviews, including open missions. Decided pull-request
rounds count once in the period of their approval or changes-requested decision.
Undecided rounds are excluded; decisions without classifier samples still count.
First-review totals use the same rule, although the displayed comparison is for
re-reviews.

Each decided round counts once in the total. The Jev contribution column counts
direct Jev decisions and joint Jev clears. A joint round also counts in the
general reviewer decision column. Jev contribution share divides rounds with a
Jev contribution by all decided rounds. An empty period shows n/a.

Attempted, fell-back, called, omission-evidence and fallback-reason measurements
come from samples, grouped by round and attributed by the latest sample time.
Retries count once per sampled round; any timed invocation counts as called.
These measurements are marked partial when the period predates sample coverage
or decided rounds lack samples. The first recorded sample time is shown.
Decided counts and Jev contribution share remain available independently, including
periods before telemetry began. Statistics read local operational state without
querying Forgejo. Historical observation records remain stored but are no longer
read or written by classification or reported as correctness measurements.

Weekly and range reports also show the [bug-labeled mission trend](metric-contract.md#bug-labeled-mission-trend):
counts and shares for the current and previous rolling seven-day local-time delivery
populations, or the whole explicitly selected range including partial weeks.
Empty populations show “no completions”; unavailable history stays unavailable.
Mission state supplies bug labels, independently of classification flow counts
and Backlog labels.

## Environment variables

`src/composition/config.ts` resolves the supported host environment into frozen typed configuration at startup. Composition passes this configuration to adapters and use cases through arguments; they do not interpret individual environment variables. Numeric controls such as review polling and watchdog values are parsed there, and invalid values behave as unset. Child processes receive their launch environment separately. Pi runs its SDK and tools in an isolated child process so concurrent sessions do not change the orchestrator's environment.

`PARALLIX_CLI_ENTRYPOINT` and `PARALLIX_TERMINAL_RETURN_DIR` are set for child processes, not read as configuration.

When a reviewer exits without a recorded verdict or consumable artifacts, review
starts bounded incomplete-artifact recovery immediately. It does not wait for the
provider polling timeout. An output-token-limit stop is included in the diagnostic;
if retries are exhausted, the output gives the recovery command.

| Name | Type | Default | Accepted values | Effect |
| --- | --- | --- | --- | --- |
| `AI_GATEWAY_API_KEY` | string | unset | any | Credential for the Vercel AI Gateway decision provider. |
| `AUTONOMOUS_REVIEW_POLL_INTERVAL_MS` | integer ms | built-in interval | positive integer; invalid falls back | Delay between autonomous review polls. |
| `AUTONOMOUS_REVIEW_POLL_TIMEOUT_MS` | integer ms | built-in maximum wait | positive integer; invalid falls back | Longest wait for a reviewer verdict. |
| `CI` | flag | unset | any non-empty value | Marks a non-interactive CI run. |
| `CODEX_HOME` | path | `~/.codex` | directory | Source of Codex state and auth. |
| `DEBUG` | flag | unset | any non-empty value | Prints debug detail and full agent prompts. |
| `FORCE_COLOR` | flag | unset | standard | Forces colored output. |
| `FORGEJO_AUTHORIZED_APPROVER` | string | unset | Forgejo login | Only this login's approval counts. |
| `FORGEJO_GATEKEEPER_USER` | string | built-in gatekeeper user | Forgejo login | Account used by the gatekeeper. |
| `FORGEJO_HOME` | path | state-home default | directory | Forgejo credential and token home. |
| `FORGEJO_REPO` | string | derived from git remote or config | `owner/repo` | Repository used for direct review and resolution reads and for polling. |
| `FORGEJO_TOKEN` | secret | unset | any | API token for the current Forgejo user. |
| `FORGEJO_TOKEN_FILE` | path | per-user token file | file path | Token file for the current Forgejo user. |
| `FORGEJO_URL` | URL | config `baseUrl`, else `http://localhost:3300` | URL | Forgejo base URL. |
| `FORGEJO_USER` | string | built-in user | Forgejo login | Acting Forgejo identity. |
| `GIT_AUTHOR_EMAIL` | string | `workflow@example.invalid` | email | Author email for commits Parallix makes; falls back to this value when unset. |
| `GIT_AUTHOR_NAME` | string | `Workflow Setup` | any | Author name for commits Parallix makes; falls back to this value when unset. |
| `GIT_COMMITTER_EMAIL` | string | resolved author email | email | Committer email for commits Parallix makes. |
| `GIT_COMMITTER_NAME` | string | resolved author name | any | Committer name for commits Parallix makes. |
| `GRAPHIFY_BIN` | path | `PATH` lookup | executable | Graphify binary override. |
| `HOME` | path | OS home | directory | Home for state and credential lookup. |
| `JEV_CODE_PROVIDER` | enum | auto-detected from keys | `typesafe`, `openrouter`, `vercel` | Selects the decision provider. |
| `JEV_CODE_TIMEOUT_MS` | integer ms | `30000` | 1 to 120000 | Decision request timeout. |
| `LANG` | string | unset | locale | Locale forwarded to tools. |
| `LOCALAPPDATA` | path | unset | directory | Windows state-home base. |
| `LOGNAME` | string | unset | any | Login name for host identity. |
| `MISSION_YEAR_OVERRIDE` | string | current year | year | Overrides the year used in mission paths. |
| `NODE_TEST_CONTEXT` | flag | unset | set by `node --test` | Isolates Forgejo home during tests. |
| `NO_COLOR` | flag | unset | standard | Disables colored output. |
| `NVM_BIN` | path | unset | directory | Extra location when finding `pi`. |
| `OPENCODE_BIN` | path | `PATH` lookup | executable | OpenCode binary override. |
| `OPENROUTER_API_KEY` | secret | unset | any | Credential for the OpenRouter decision provider. |
| `PARALLIX_CLAUDE_RAW_STREAM` | flag | unset | any non-empty value other than `0` | Forwards Claude stream output unmodified. |
| `PARALLIX_OPENCODE_RAW_STREAM` | flag | unset | any non-empty value other than `0` | Forwards opencode JSON stream output unmodified. |
| `PARALLIX_CREDENTIAL_REDACTOR` | command | built-in redactor | command | Credential redactor for recovery evidence. |
| `PARALLIX_CLI_COMMAND` | command | unset | shell command | Command used to launch `px` in agents. |
| `PARALLIX_CLI_ENTRYPOINT` | path | unset | path | Entrypoint recorded for child CLI runs. |
| `PARALLIX_DEBUG_SQL` | flag | unset | any non-empty value | Logs SQLite statements. |
| `PARALLIX_HOME` | path | per-user state dir | directory | Operator state directory. Relative paths resolve from the directory where you start `px`. Workflow workers share that resolved path. |
| `PARALLIX_JEV_REVIEW` | enum | `on` | `on`, `shadow` (case-insensitive); any other value disables | Repeat-review classification mode. |
| `PARALLIX_KEEP_TEMP_ARTIFACTS` | flag | unset | `1` | Keeps OpenCode export temp files. |
| `PARALLIX_MISSION_SOCKET` | path | unset | socket path | Set for nested mission terminals. |
| `PARALLIX_MISSION_TERMINAL` | string | unset | slug | Set for nested mission terminals. |
| `PARALLIX_NO_BUBBLEWRAP` | flag | unset | any non-empty value other than `0` | Opts out of bubblewrap sandboxing. |
| `PARALLIX_NO_PI_LOOP_GUARD` | flag | unset | any non-empty value other than `0` | Disables the Pi tool-call loop guard. |
| `PARALLIX_NO_TUI` | flag | unset | `1` | Disables the interactive board. |
| `PARALLIX_TERMINAL_RETURN_DIR` | path | unset | directory | Repository root to return to from a mission terminal. |
| `PARALLIX_TERMINAL_STATE_DIR` | path | derived | directory | Terminal state root override. |
| `PARALLIX_TERMINAL_TRANSCRIPT_DIR` | path | derived | disk-backed directory | Private bulk transcript root override; unsafe destinations fail with guidance. |
| `PARALLIX_TEST_NO_FORGEJO` | flag | unset | `1` | Test-only: Forgejo reported unavailable. |
| `PATH` | path list | OS | standard | Executable lookup. |
| `PI_BIN` | path | `PATH` lookup | executable | Pi binary override. |
| `PRIMARY_WORKTREE` | path | derived from git | directory | Primary checkout override. |
| `SHELL` | path | OS | executable | User shell for terminals. |
| `TERM` | string | OS | terminal type | Terminal capabilities. |
| `TMUX` | string | unset | set by tmux | Detects a surrounding tmux session. |
| `TYPESAFE_API_KEY` | secret | unset | any | Credential for the Typesafe decision provider. |
| `TYPESAFE_BASE_URL` | URL | provider default | absolute HTTPS URL without credentials, query or fragment | Decision endpoint override. |
| `TYPESAFE_DEFAULT_MODEL` | string | `typesafe/jev-1.13-20260917` (Typesafe/OpenRouter); `typesafe-ai/jev` (Vercel) | model id | Decision model override. Vercel offers only a moving alias; its returned model may differ from the calibrated build. Token budgeting requires a supported tokenizer. |
| `USER` | string | OS | any | User name for host identity. |
| `VERIFY_AREA` | string | default area | area name | Default `px verify` area. |
| `WORKFLOW_AGENT` | string | config | agent family or active route key | Overrides the selection draw. |
| `WORKFLOW_AGENT_NO_OUTPUT_INITIAL_MS` | number ms | `60000` | non-negative number | Initial no-output watchdog delay. |
| `WORKFLOW_AGENT_NO_OUTPUT_INTERVAL_MS` | number ms | `60000` | non-negative number | No-output watchdog interval. |
| `WORKFLOW_AGENT_NO_OUTPUT_WATCHDOG` | flag | enabled | `0` disables | No-output watchdog switch. |
| `WORKFLOW_DRAFT_AGENT_NO_OUTPUT_INITIAL_MS` | number ms | `15000` | non-negative number | Draft-step initial delay; independent of the general value. |
| `WORKFLOW_DRAFT_AGENT_NO_OUTPUT_INTERVAL_MS` | number ms | `30000` | non-negative number | Draft-step interval; independent of the general value. |
| `WORKFLOW_REVIEW_AGENT_NO_OUTPUT_MAX_MS` | number ms | unset (no maximum) | non-negative number | Review-step maximum silence. |
| `WORKFLOW_SETUP_AGENT_PASSWORD` | secret | unset | any | Setup: agent account password. |
| `WORKFLOW_SETUP_AGENT_USERS` | string | unset | comma list | Setup: agent accounts. |
| `WORKFLOW_SETUP_FORGEJO_REPO` | string | unset | `owner/repo` | Setup: review repository. |
| `WORKFLOW_SETUP_FORGEJO_URL` | URL | unset | URL | Setup: Forgejo base URL. |
| `WORKFLOW_SETUP_NON_INTERACTIVE` | flag | unset | `1` | Setup: skip prompts. |
| `WORKFLOW_SETUP_OWNER_LOGIN` | string | unset | login | Setup: owner account. |
| `WORKFLOW_SETUP_OWNER_PASSWORD` | secret | unset | any | Setup: owner password. |
| `WORKFLOW_SETUP_PRODUCT_NAME` | string | directory name | any | Setup: product name. |
| `WORKFLOW_SETUP_REVIEW_PROVIDER` | enum | `none` | provider name | Setup: review provider. |
| `WORKFLOW_SETUP_REVIEW_REMOTE` | string | unset | remote name | Setup: review git remote. |
| `WORKFLOW_TMP_DIR` | path | OS temp dir | directory | Temporary files location. |
| `XDG_CACHE_HOME` | path | `~/.cache` | absolute directory; relative values are ignored | Base of the OpenCode cache state home. |
| `XDG_CONFIG_HOME` | path | `~/.config` | absolute directory; relative values are ignored | Base of the OpenCode config state home. |
| `XDG_DATA_HOME` | path | `~/.local/share` | absolute directory; relative values are ignored | Base of the OpenCode data state home. |
| `XDG_RUNTIME_DIR` | path | unset | directory | Runtime and socket base. |
