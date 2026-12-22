# Operator Setup — Graphify Skill Installation

## Prerequisites

The `graphify` CLI is a pinned pip package. Bootstrap it on your workstation:

```sh
pip3 install --user graphifyy==0.9.78
```

This installs the `graphify` entry-point script to `~/.local/bin/graphify` (on Linux/macOS). Verify:

```sh
~/.local/bin/graphify --version
# → graphify 0.9.78
```

The CLI resolves in this order: `$GRAPHIFY_BIN` → `graphify` on `$PATH` → `~/.local/bin/graphify`.

After a successful squash integration, Parallix runs `graphify update .` in the
receiving base worktree after required bookkeeping and the repository's
post-integrate hook, before mission cleanup and closure. This applies to any
base branch. It runs only when that worktree already contains
`graphify-out/graph.json`; Parallix does not build a graph or probe Graphify for
repositories without one. Missing executables and failed updates produce a
warning and allow closeout to continue without rolling back the landed commit.
Review start, edits, checkpoints and review preparation do not trigger Graphify updates.

Graphify's installed Git hooks are not a substitute for this operation: the
post-commit hook launches a detached rebuild and skips linked worktrees, so its
presence does not establish a completed update of the final landed base tree.
See [Graphify's upstream workflow guidance](https://github.com/Graphify-Labs/graphify)
and the documentation shipped with your installed version for hook behavior.

## Dependencies for Parallix's own mission worktrees

Missions on the Parallix repository install dependencies with the pnpm version
pinned in `package.json` (`packageManager`); `pnpm` must be on `PATH` (for
example through Corepack). All worktrees share pnpm's content-addressable store
but each keeps its own `node_modules`. Keep the store on the same filesystem as
the worktrees so pnpm hard-links; on another filesystem pnpm copies, which still
works but is slower. If `px draft` stops with an environment failure, the printed
exit code and output tail come from the pre-draft install: fix the cause and
re-run the draft.

## Repository Input Exclusions

Graphify reads `.graphifyignore` before it creates graph nodes. The file uses
gitignore-style patterns, so a repository can keep generated workflow text out
of the input corpus without filtering a graph after it has been built.

Parallix's own `.graphifyignore` excludes only generated mission documents:

```text
missions/**/MISSION.md
missions/**/CP-*.md
```

These patterns omit mission plans and checkpoint records while leaving other
files under `missions/`, plus source and repository documentation elsewhere,
available for Graphify relationships. Run `graphify update .` after changing
the file to refresh an existing repository graph.

## One-Time Platform Install

Run the installer once per agent family. It copies a platform-specific skill (and, for Claude, a `CLAUDE.md` directive) into the agent's config directory. **Do not use `--project` scope** — it writes artifacts into the current working directory.

| Family | Command | Target Directory |
|--------|---------|-----------------|
| claude | `graphify install --platform claude` | `~/.claude/skills/graphify/` + `CLAUDE.md` directive |
| codex | `graphify install --platform codex` | `~/.agents/skills/graphify/` |
| custom/opencode | `graphify install --platform opencode` | `~/.config/opencode/skills/graphify/` |
| custom/pi | No CLI subcommand needed | Add `"skills": ["~/.claude/skills"]` to `~/.pi/agent/settings.json` — Pi loads the same `SKILL.md` directly (see "Graphify Support" below) |

Each command produces a `SKILL.md` file in the target directory. After running all three (opencode-capable) commands, verify:

## Pi Agent Setup (for Custom Runner)

Pi requires separate setup for local model support since it does not include built-in vLLM like opencode.

### Installation

```sh
npm install -g @earendil-works/pi-coding-agent@latest
```

Parallix supports Pi `^1.10.0`. It refuses an older SDK, such as 0.80.6, before
opening a session, and the error names the version it found. Upgrade with the
same command, then verify:
```sh
pi --version
# → 1.10.0 (or newer)
```

### Local Model Configuration

Pi uses `~/.pi/agent/models.json` to configure local providers like vLLM. Point `baseUrl` at wherever your vLLM server actually runs — `localhost:8000` if it's on this workstation, or a LAN address (e.g. `http://192.168.x.x:8080/v1`) if it runs on a separate machine, as is common for GPU-hosted local models:

```json
{
  "providers": {
    "vllm": {
      "baseUrl": "http://localhost:8000/v1",
      "api": "openai-completions",
      "apiKey": "dummy-key",
      "compat": { "supportsDeveloperRole": false, "supportsReasoningEffort": false },
      "models": [
        { "id": "QuantTrio/Qwen3.6-27B-AWQ-6Bit", "reasoning": true }
      ]
    }
  }
}
```

To avoid pinning a model string in `workflow.config.json` (a pinned model goes stale whenever the served model changes), also set a default in `~/.pi/agent/settings.json` so `pi` works with no `--model` flag, matching how opencode already remembers its own default local model:

```json
{
  "defaultProvider": "vllm",
  "defaultModel": "QuantTrio/Qwen3.6-27B-AWQ-6Bit",
  "defaultProjectTrust": "always"
}
```

### vLLM Server Setup

1. Install vLLM:
   ```sh
   pip install vllm
   ```

2. Download the QuantTrio model (model must be available locally)

3. Start vLLM server:
   ```sh
   vllm serve QuantTrio/Qwen3.6-27B-AWQ-6Bit --api-key dummy-key
   ```

4. Test Pi with the model (`--print`/`-p` is required for a one-shot, non-interactive run — without it, `pi` opens its interactive TUI):
   ```sh
   pi --print --mode json --approve "Reply with exactly OK"
   ```
   With `defaultModel` set in `settings.json` this needs no `--model` flag; pass `--model <id>` only to override it for one run.

### Switching Custom Runner to Pi

In your `workflow.config.json`:
```json
{
  "adapters": {
    "agents": {
      "runners": { "custom": "pi" }
    }
  }
}
```

### Graphify Support

**Pi supports Graphify** — no `graphify install --platform pi` subcommand is needed. Pi implements the [Agent Skills standard](https://agentskills.io/specification) natively and can load the exact same skill used by Claude and opencode directly from its existing directory:

```json
// ~/.pi/agent/settings.json
{ "skills": ["~/.claude/skills"] }
```

Verified directly: with that setting, `/skill:graphify` in a real `pi --print --mode json --approve` session returns the actual `~/.claude/skills/graphify/SKILL.md` content — the identical skill opencode and Claude use, kept in sync automatically since it's the same file on disk. See ADR 0050 "Graphify on Pi" for the full investigation, including a more integrated (but less mature, third-party) alternative extension.

After running all three (opencode-capable) commands, verify:

```sh
test -f ~/.claude/skills/graphify/SKILL.md && echo OK   # claude
test -f ~/.agents/skills/graphify/SKILL.md && echo OK    # codex
test -f ~/.config/opencode/skills/graphify/SKILL.md && echo OK  # opencode
```

The install is idempotent — re-running any command overwrites the target with the latest skill file.

### Environment variable overrides

- **Claude**: Honors `$CLAUDE_CONFIG_DIR` to change the base config path.
- **Opencode**: No env-var overrides; always writes to `~/.config/opencode/skills/graphify/`.

## Codex configuration and isolated state

Codex runs each mission with a worktree-local `CODEX_HOME`, preserving separate sessions, rollouts, and cache. When an originating Codex configuration or file-based auth file exists, the harness links it into that state root instead of copying its contents. This keeps configured MCP servers available while avoiding secret values in the mission worktree. The installed Graphify skill remains copied into the mission's Codex area, as before. The operator `HOME` and `PATH` remain available for nested commands such as `opencode` and `pi`.

The Parallix harness handles this automatically in `ensureCodexHome`
(`src/adapters/agents/codex.ts`):

```
Source (originating CODEX_HOME):
  config.toml and, when present, auth.json

Targets (worktree-local Codex state):
  <worktree>/.workflow/codex-home/.codex/config.toml
  <worktree>/.workflow/codex-home/.codex/auth.json
```

The links are replaced safely on a repeat bootstrap. If the originating files
do not exist, the mission still launches with its isolated Codex state root.
When installed, `~/.agents/skills/graphify/` is also copied to
`<worktree>/.workflow/codex-home/.agents/skills/graphify/`; it is instruction
content and not a Codex configuration or credential file.

## Integration repair agent policy

Integration recovery launches as `act-on-review` and inherits the `active`
agent policy: eligible families, selection strategy and weights. Configure
`active` in `config/agents.json`; no separate `act-on-review` entry is needed,
and a conflicting entry cannot override `active`. Normal policy loads pick up
operator changes. Recovery retries and fallback remain within that eligible
pool, subject to launcher availability and agent blocks; an exhausted pool
stops recovery.

When a test fails during repair, the agent investigates why it exists, the
mission's intended change and the affected production flow. It decides whether
to fix a product regression or update an expectation superseded by the
authorized change, preserving the test's distinct safety checks and behavioral
coverage. Editing a test does not by itself require human attention. The agent
records its reasoning and verification; the original failing check must pass
before recovery continues. Human attention is required for an unresolved product
decision or conflict with the locked mission or gates that the investigation
cannot resolve from the recorded authority and repository evidence.

A tests-action run (`px review <slug>` or `px active`) uses this same retained
repair authority when a configured integration gate fails. The retained record carries the exact failed
command and bounded diagnostics; repair must rerun that check and the complete
configured integration plan. A changed candidate invalidates the earlier
approval and resumes independent review. Infrastructure, state-machine and
unresolved product-decision classifications remain human-only and launch no
repair agent.

## Claude credentials across missions

A `claude` login stores an OAuth access token that expires after about eight
hours, plus a refresh token that the server replaces on every refresh. When a
Claude agent finds its access token expired, it refreshes it and saves the new
pair to `~/.claude/.credentials.json`. Parallix makes that save work inside the
Bubblewrap sandbox for every lifecycle step (draft, execute, review, fix,
integration, and smoke), so one login keeps working across missions.

Inside the sandbox, `~/.claude` is a Parallix-owned directory,
`<parallix state home>/claude-config-cell` (on Linux
`~/.local/state/parallix/claude-config-cell`), which shows your real `~/.claude`
entries read-only. Only `.credentials.json`, `session-env`, and the mission's
transcript directory are writable; settings, hooks, skills, agents, commands,
plugins, `CLAUDE.md`, and memory stay read-only, and so do the ones you do not
have, which the sandbox sees as empty. Claude's refresh lock is created in that shared
directory, so concurrent missions refresh one at a time and never reuse a
refresh token that another mission has already replaced. Anything else an agent
creates there is removed at the next Claude launch. The sandbox always uses
`~/.claude`, even when `CLAUDE_CONFIG_DIR` is set.

A running mission keeps using the credential file it started with. If a `claude`
session outside Parallix refreshes the token in the meantime, it replaces that
file, and the running mission cannot see the new token. New launches pick up
the new file.

When a refresh is impossible, for example because the refresh token was
revoked, the launch fails with the "credentials need refreshing" warning and
Parallix tries the next eligible agent without blocking the Claude family. Run
`claude` once on the host to log in again.

As an alternative, run `claude setup-token` and export the long-lived token as
`CLAUDE_CODE_OAUTH_TOKEN` in the environment that runs `px`. Claude then uses
that token directly, never refreshes, and leaves `.credentials.json` untouched.

## Mistral Exclusion

Graphify ships no `mistral` or `vibe` platform. The `graphify install --platform mistral` command does not exist and will fail. The parallix harness skips mistral without error during any Graphify-related operations.

## Reading workflow progress

The first activation selects an eligible implementer independently of the agent
used to draft the mission. Once activated, the recorded implementer continues
across stop/restart, review responses and integration repair. An explicit
implementer override takes precedence. If the recorded family becomes ineligible
or a provider block requires recovery, an eligible replacement can take over;
the family that actually launches becomes the implementer for subsequent work.
When the replacement records a review resolution during its run, review resumes
from that response and prepares the repaired revision for the next round.


Review output distinguishes initial selection from continuation of the persisted
workflow round. Each agent review invocation still starts a fresh native
conversation, including retries, later fix rounds and same-family fallback. Its
prompt reloads the authoritative Mission, revision, findings and resolutions and
always includes the generic workflow, verdict and evidence contract. Additional
repository review instructions are explicit: this repository points
`adapters.prompts.reviewOverride` at `prompts/review.md`, where its counterexample
pass lives without replacing another stage's opinion. A successful
self-development integration runs `scripts/refresh-global-px.sh`,
which rebuilds and reinstalls the runner and validates that the latest landed
repository instructions remain selected; configured model and effort selection
does not change. During integration, `Next:` names an operator action, while
verification progress describes checks the workflow handles. Missing workflow
statistics display as `n/a`. If dirty paths prevent noise squashing, the message
names a bounded set of paths and explains that the trailing backlog commits remain
separate; untracked-only state uses debug output.

### Recording defect provenance

A Mission with the exact `bug` label cannot be refined until it has both a
reproduction test and a causal investigation. Inspect the reproduction, relevant
Git history and diffs, and retained Mission evidence before recording a concise
root cause. Use `px provenance set --help` for the current command shape. Choose
an originating Mission only when the evidence supports that relationship and the
Mission exists in the same repository; otherwise record the honest external,
pre-Mission, or unresolved-after-investigation disposition. `px status <slug>`
and its JSON form show the complete stored provenance.

For historical data, prepare a JSON array whose entries contain `missionId` and
`provenance`; each provenance object has `rootCauseSummary`,
`investigationEvidence`, and one `attribution` object. Preview it before applying:

```json
[
  {
    "missionId": "task-1234",
    "provenance": {
      "rootCauseSummary": "A stale cache key reused another repository's result.",
      "investigationEvidence": "The reproduction and revision-pinned diff isolate the cache lookup.",
      "attribution": { "kind": "unresolved" }
    }
  }
]
```

```sh
px provenance backfill preview --input provenance.json
px provenance backfill apply --input provenance.json
```

The cohort comes from authoritative Mission labels and canonical completion,
not Backlog files. Preview is read-only. Apply is transactional, reports one row
per target, and preserves existing provenance by default; inspect `px provenance
--help` before deliberately replacing previously recorded investigations. Back
up the operator database before a historical apply.

## Recovering a conflicted integration checkout

`px integrate` refuses to start while the receiving checkout has unmerged index
entries or a paused rebase, and names the checkout and branch it resolved. The
two states are reported separately. A rebase is reported only when Git's rebase
metadata exists; unmerged entries alone are reported as unresolved index state,
because they do not show whether a rebase, a failed stash restore or something
else produced them. A checkout blocked this way is not also warned that its
dirty files will be stashed.

For unresolved index state, the output lists the paths (shell-quoted), read-only
commands to inspect `git status --short` and the index stages, and the staging
command for each path. Edit each file so it keeps the intended content from both
sides with no conflict markers, then stage it. Removing a path is shown only as
a deliberate alternative. Preflight and post-landing restore diagnostics both
inspect Git's rebase metadata before classifying this state. For a genuine paused
rebase, `--continue`, `--abort` and `--skip` are listed with what each one
discards. Parallix runs none of these commands. Once the blockers are cleared,
retry with `px integrate <slug> --dry-run`.

Preflight stops when an uncommitted receiving-checkout path collides with the
files written during closeout (this mission's task file, its completed copy and
the mission directory) or when a payload file carries a genuine region conflict:
the mission and the local checkout edited the same lines. It names the exact
paths so you can resolve the local edits before retrying. Independent edits in
different regions of one file do not collide: preflight proves the merge with a
read-only three-way check that never touches the checkout, and the local work is
preserved by stashing it temporarily during landing. You do not need to clean
main or change directories for a same-file scenario.

When the squash landed but restoring the temporarily stashed checkout changes
conflicted, the report confirms the landing from HEAD and names the one stash
Parallix created, identified by reference, object and marker. Parallix restores
only that stash, found again by object and marker, so an unrelated stash above
it is never applied; with no verified owner nothing is restored. An ordinary
clean restore consumes the temporary stash: the restore runs `git stash pop
--index`, which drops the entry on success, so a clean landing leaves no
retained stash behind. When the restore cannot complete cleanly — the
patch-context fallback or a conflicted pop — the stash is retained, never
dropped automatically: Git has no atomic ownership-checked deletion, so a drop
racing a concurrent stash push from another worktree can delete the other
entry. Once you have verified that the
stashed index, tracked changes, and untracked file contents are all present in
the checkout, drop the retained entry with the guarded command shown, which
refuses to drop if the reference now names a different object. If the stash
cannot be matched, every stash is kept and only `git stash list` is suggested.
No bare `git stash drop` is recommended. Path commands use `--literal-pathspecs`, so a
file named like pathspec magic names only itself. If the index cannot be read,
only read-only inspection is suggested. A failed integration's closing summary
states the blocker as its cause and the retry command as the next step.

If the squash is already on the receiving branch, retry `px integrate <slug>`
to finish closeout. For a live Mission, Parallix checks the approved branch's
payload against the historical squash on the receiving branch. A later edit to
the same file permits recovery. A Git revert of the squash or a commit that
restores its original payload paths stops recovery. After delivery is recorded,
Parallix verifies the recorded commit is still on the receiving branch and can
resume even after the mission checkout has been removed.

An approved mission that leaves the receiving tree unchanged can land as an
empty squash commit. It carries the mission's task reference and runs the normal
commit hooks and closeout. If closeout is interrupted, retry
`px integrate <slug>` to finish against the existing commit. A Backlog closeout
that changes tracked files lands those files in the squash.

If Git refuses to remove the mission checkout, preserve the remaining changes
there before retrying. Closeout skips the statistics, post-integrate hook, and
Graphify steps that were recorded as complete for that delivery. Keep any stash
reported by a failed restore until you have verified and recovered its contents.

## Correcting an unfounded review approval

Request changes on the pull request, then run `px review`. Parallix records
who requested changes, withdraws the matching approval, and opens the next
round before resuming any outstanding gate repair. The previous decision stays
in review history.

The change request stays pending until Parallix records its findings and
returns the mission to active. If it reports an error, retry `px review` after
addressing the reported cause.

## Re-reviewing an approval the branch moved away from

An approval can still cover the branch after a completed rebase changes the
reviewed patch. This includes conflict resolution and upstream commits that
already contain part of the reviewed work. Parallix uses the mission
worktree's recorded Git lineage to carry the original judgment. See the
[completed-rebase evidence rules](config.md#verification) for the
conditions that apply.

If you withdraw a carried approval, the next review round starts on the
rebased candidate. Parallix records any operator findings against that revision.

An approval becomes stale when the branch would land a different change and
the recorded evidence cannot carry the review to that candidate. `px status`,
`px status --json` and the board show staleness for the current candidate.
When `px rebase` records a move that makes approval stale, the superseding
revision stays in review history.

An active mission with a completed tests-repair checkpoint for the current
approved round and checked-out repair can withdraw the stale approval
automatically. `px active` hands that committed repair directly to Review.
Review preparation submits the repaired candidate, then the
pinned policy selects verification. A retry through `px review` resumes the
recorded round and returns verification to the policy. This also works with
the review provider disabled. A repair reported as blocked or parked stays
active until the implementer records a later completion.

If the checkout has moved to an unrelated candidate, automatic preparation
stops before publishing it. Use direct `px review <slug>` to review the
current candidate: under an open round it records your request-changes with
the new commits as the answer and continues on the current candidate.

Use direct `px review <slug>` for other stale approvals. It withdraws the
old approval, dismisses any matching provider approval, and continues with
the pinned policy in a fresh round for the current candidate. This also applies when the rebase performed by
the tests action exposes the change. The old judgment and verification history
remain available. `px integrate` directs the operator back to `px review` when a
stale approval blocks landing.

When an approved round still has a retained gate repair, run `px review <slug>`
directly. It withdraws the approval before resuming the exact failed check.
Review submission, `px active`, and the Board direct you to that command and
preserve the approval. `px active` stops before starting an implementer.

When Review has recorded an intervention, `px active` shows the reason and
directs you to `px review <slug>` before it starts an implementer. The Board
uses the same Review recovery. Check `px status <slug>` if recovery reports
that owned work has yet to settle.

If coverage is unknown, restore access to the reported revision and retry
`px review`. If the command reports a human-only blocker, inspect
`px status <slug>` and resolve the recorded blocker before retrying.

An explicit `px review --implementer <family>` changes the Mission
and current review implementer through the lifecycle authority before resuming.
`--dry-run` previews the selection without changing the assignment. An effective
approval must be revoked before changing implementer.

Rebase recovery uses the database-assigned Mission implementer even before a
review round exists. Missing identity or an unreadable database stops recovery;
replayed task files cannot replace that identity.
While Git has a paused rebase, review entry and submission direct you to
`px rebase <slug>` before they open or reset a round.

Review preparation publishes with the actual implementer's credentials and stops if the
Mission and review disagree about that identity. Missing implementer credentials
cannot be replaced with reviewer or owner credentials. Supported implementer
reassignment preserves the existing open PR, including its number, discussion
and reviews. The original author remains unchanged while continuation rebases
and publishes the branch for the current implementer and selected eligible
reviewer. When the original PR author becomes an eligible reviewer for another
implementer, its verdict is published as a comment because Forgejo forbids a
formal self-review. The Mission's current reviewer policy still determines
whether that verdict counts and how many approvals are required.

Before a fresh rebase, Parallix pins the selected local target. When a complete,
bounded inspection proves that the target is a single-parent squash whose tree
matches exactly one boundary in the complete linear first-parent range from the
target's parent to the mission tip, it
replays only the commits after that boundary onto the pinned target. Repeated
matching snapshots, merge topology, shallow history, changed refs, different
trees and failed reads all retain the ordinary rebase. The inspected mission
range is limited to 256 commits and 64 KiB; a larger range also retains the
ordinary rebase, while unrelated history before the target's parent is outside
that bound. The same selection is used by standalone, pre-review and integration
rebases; it does not move the target or silently discard mission commits.

Each reviewed revision owes agent approvals according to which independent
reviewers can actually run: two distinct reviewers when two can, one when only
one can, and otherwise the implementer's own agent in a fresh context. Reviewers
that admission permits start concurrently in fresh contexts against the same
verified revision. Busy admitted work stays queued and required; no implementer
repair starts until every admitted reviewer has settled. Each native reviewer
has private non-interactive stdin and a separately identified durable run history.
A reviewer proved unavailable is replaced by another eligible agent before the
requirement drops to one. A provider, quota, authentication or unknown launch
failure does not by itself prove that unavailability; it preserves the admitted
slot and stops for retry or operator action. Once all admitted reviewers have
settled, an exact-revision rejection can send the candidate to repair even if
another reviewer exhausted artifact recovery. Approval requires the recorded
count and no effective rejection. Duplicate and late results are retained by reviewer identity
without counting twice on one revision or replacing an established blocker.
When a repair changes the revision, old publications remain as history and the
same identity must publish a fresh result before it counts again. An implementer's
`CHANGES_MADE` response returns work for review; it does not complete the
reviewer's assignment. After a repair, successful preparation returns an undecided
round to review and retains earlier findings and implementer responses. The
recorded policy, with the reason for any fallback, appears in the review output.
If Forgejo rejects the repaired branch push because its lease is stale, Parallix
fetches the review branch and retries with the freshly observed revision.
On an eligible re-review, Jev is attempted before general reviewers. A supported
exact-revision clear replaces one selected general approval. One general reviewer
still settles a two-reviewer policy, while Jev alone satisfies a one-reviewer
policy without launching that reviewer. The contribution and replaced reviewer
remain in the recorded policy across restart. A remaining general reviewer's
request for changes is decisive. A supported Jev return sends the complete original
obligations to implementation without a general launch. Jev participates as a
classifier. If a Jev panel member fails, the fallback message names the question
and the error category, such as authentication, rate limiting, or an invalid response.

When the verification next-action policy selects human review, the output shows
that action explicitly. Otherwise, human inspection in Forgejo or through
`px integrate` stays optional.

When provider mirroring is enabled, accepted findings, decisions and responses
are recorded locally before their PR publication is attempted. Concurrent
reviewers settle their own publications as each provider result arrives. Review
recovery waits for an in-flight publication within its claim lease before
continuing. A rejected or interrupted publication remains visible in text and
JSON status and prevents the review loop from consuming that event. Retrying
review reconciles the existing PR marker and completes the same publication
without posting it twice.

A launcher fallback counts only as the family that actually reviewed the change,
even when that family already has a reviewer slot. Usage-blocked reviewers are
unavailable even when their launcher is installed. Review rechecks availability
on resume, on explicit approval submission, and after a provider outage during
launch. When only one independent reviewer remains, one approval is enough.
The resume check also reconsiders a reviewer recorded as
unavailable earlier once it can run again. A saved approval can complete that reduced requirement
without another verdict, including one submitted by a reviewer retry that then
stopped without further output. If the approval transition is interrupted, resume with `px review <slug>`
before running `px integrate <slug>`.

`px status <slug>` reports the Mission contract, checkpoint evidence, review
decisions and recovery action. It looks up the PR for that Mission's branch
even when you run it from another checkout. Use `--json` for structured
fields, including `pullRequest`. If `pullRequest.error` is set, the lookup
failed and PR existence is unknown. Both formats show the review round, governed
revision, selected reviewers, approval requirement and recorded results.
Use the board for agent availability and live runs. For joint rounds,
`px status` and the web board show
the Jev decision ID, exact revision, and reviewer it replaces. The TUI card
shows Jev and the reviewer it replaces. A degraded one-reviewer or fresh same-agent policy names
its reason; failed runs and blocking findings name the blocker and the next
operator command. When human review is next, the card, lane, status output and
attention queue show the same recorded reason. When an approved review still
owes configured integration tests, the attention queue offers `px review`
until the current candidate has a passing integration receipt.

Run `px review <slug> --submit-review approve --message "<feedback>"` to complete
a human approval. You can omit the slug in the Mission worktree or read feedback
from a file with `--message-file <path>`. The approval records the human pass on
the current round. Run `px review <slug>` to schedule the next verification
action. See the [verification coverage rules](config.md#verification) for when
the scheduler reuses a passing receipt.

Use `px review <slug> --submit-review request-changes --message "<feedback>"` to
send the Mission back for repair. If an approval stands, the command withdraws
it and records the human-attributed findings in the same transition. Run
`px review <slug>` to continue with the recorded feedback. To name individual
findings, repeat `--finding <id> --summary "<issue>"` and add an optional
`--location <path>` after each summary. `--actor <name>` attributes the decision.

A direct `px review` can stand down a standing approval to start a fresh round.
Landing stays an explicit operator handoff.

Each completed integration test run on the same change contributes its own
verdict to the next policy decision. A failed rerun can move the decision from
`tests` to `repair-tests`. Use `px status <slug>` to see the recorded verdicts
and the current integration test status.

When a clean rebase moved an approved candidate, so only its recorded
integration tests are stale, `px integrate <slug>` is the human answer: it runs
the tests action, records your approval after they pass, and lands in one run;
the policy never selects the human turn while those tests are missing. When
`px review <slug>` stops because the policy selected the human turn, it prints
why and tells you to run `px integrate <slug>`. A failed test run stops the
command before any approval is recorded.

`px integrate <slug>` can also complete that human turn when the current change
has an agent approval and either passing integration tests or an allowed empty
integration plan. The command records one human approval and moves the mission
to integration before continuing the normal landing workflow. On the Web board,
Integrate from review becomes available once the current integration tests pass.
Use Review to resume verification while the tests are outstanding. If an
Integrate request resumes verification, human approval stays pending. Use
Integrate again once the current change has both an agent approval and passing tests.

With Forgejo review enabled, Parallix publishes the operator's approval when the PR head matches
the reviewed revision or the verified landing candidate. This supports a
local rebase that preserves review and test coverage. The command records the
human pass for the verified candidate after provider publication and then
moves the mission to integration. A missing pull request or token, stale
evidence, or a failed provider write leaves the mission in review.
With the review provider disabled, approval is recorded locally. If admission
fails, the command names the missing or stale evidence. Use `px review <slug>`
to refresh agent review and record current integration tests, then retry.
`px integrate <slug> --dry-run` reports readiness without recording evidence.

An omitted `adapters.gates` section or an empty `preIntegration` list is an
allowed empty plan unless `adapters.gates.requirePreIntegration` is true.
With an allowed empty plan, the current agent approval is enough for the
operator to approve and land without running a gate command.

The review action limit pauses automated verification. With current agent
approval and passing integration tests, the operator can still approve and
land with `px integrate <slug>`. If verification remains outstanding, the
command reports the missing evidence and the stop. Use `px review <slug>`
to acknowledge the stop and resume verification once owned work has settled.
If review preparation encounters a paused round, it reports the recorded stop
before starting gates or submitting another round.
If action history was unavailable, retry integration after it recovers and
review resumes.

When a rebase pauses on shared conflicts, the implementer starts a fresh
ephemeral session with the authoritative Mission goal, why, scope, out-of-scope
constraints and success criteria, plus the mission worktree, captured mission
branch, resolved local base and current Git conflicts. This applies to standalone,
pre-review and integration rebases, replacement agents and later conflict launches.
Missing intent is reported explicitly. The normal implementation session remains
available for ordinary work; conflict resolution does not resume its conversation
or read or change its saved session marker. Recorded review decisions and
pending human review do not block the resolver. After Git finishes, approval
coverage determines whether the rebased change needs fresh review.
If the recorded implementer is blocked, Parallix selects an available
replacement through the mission's Active agent policy. If every eligible
replacement is unavailable, the rebase stays paused and reports the block.

The resolver completes the Git rebase and runs the repository's verification
against the final repaired tree. A failed repository check stops completion and
automatic push. After an agent attempt, Parallix checks Git: the rebase must have
ended, no unmerged files may remain, and the checkout must be on the mission
branch captured before launch.
An unfinished rebase or wrong checkout automatically returns to the implementer
through bounded recovery. Parallix reads that state from Git rebase metadata
rather than the current patch, so a mission change larger than the command
capture limit cannot break the completion check or the conflict classification
that follows a pause. Each fresh completion retry receives refreshed Mission
and Git context, including the current completion failure, and must finish on that
captured branch. A retry reports when the index is clean. If recovery exhausts
its budget, Parallix reports the remaining Git state and recovery instructions,
then stops without automatic push or workflow advancement. Resolve and stage the
remaining conflicts, continue the rebase, and restore the mission checkout before retrying; use
`git rebase --abort` to abandon the rebase.
Git contention is an admission wait. Parallix reports the resource path, its
worktree or shared-repository scope, and whether ownership is known. It proceeds
when the resource is released without spending an agent repair attempt. Unknown
or external lock files are preserved; an old timestamp does not authorize removal.
There is no default elapsed-time cutoff for an external Git holder because hooks
and other Git processes can run for an unknown duration. Ctrl-C cancels waiting;
an explicitly bounded caller reports when its wait limit is reached. Cooperating
mutations require the host's `flock` utility (util-linux on Linux).
A landing also waits when the receiving checkout has a live integration owner
outside its own process tree. After release it rechecks the base and candidate
before publishing. Ctrl-C cancels the wait.

A lock failure during rebase preserves Git's paused state. After release, Parallix
inspects that state and continues a supported paused rebase. A later `px rebase`
can also resume a clean paused rebase whose recorded branch matches the mission,
including detached HEAD. Review of an approved round waits for `px rebase`
to settle the checkout and preserves the integration lane while it waits.
Unsupported or uncertain progress stops with instructions
to inspect Git state instead of replaying the original operation. Other active
sequencers block a new rebase. Workflow completion and publication require the expected
branch, completed sequencer, no conflicts and the expected base ancestry. Nested
hooks can reuse an active mutation resource; a nested wait on a different held
resource stops with a diagnostic rather than deadlocking.

Direct `px rebase <slug>` uses the Mission's workflow operation and records the
operation ID and generation with each rebase observation. The same applies when
you run `px rebase` from the Mission worktree. If Parallix cannot verify ownership,
it stops before changing Git or recording a rebase observation. Inspect
`px status <slug>` and retry from the repository outside any stale or ownerless
inherited workflow.

An ordinary failure after `px rebase` starts records a failed rebase outcome
before the command exits. FLOW can distinguish that outcome from an interrupted
rebase with unfinished recovery state. A preflight rejection before claim
appears in command history as a blocker.
If tracked changes prevent Git from starting a rebase, the blocker names the
mission checkout and the Parallix command to retry after committing or stashing
the changes.

Current conflicts come from the paused Git index. Before a pause, replacement
launches retain the workflow’s predicted conflicts and identify them as predicted.
Task-construction failures report the Mission or Git read error before agent launch.
Review shared conflicts semantically, preserving unique mission changes and newer base behavior, including
file moves and completed tasks. Do not revive retired metadata or use blanket
ours/theirs resolution. A new ordinary conflict pause can be continued; an
ambiguous decision or failed hook, command or verifier needs its own diagnosis.
Repair verification can succeed while the mission is active and awaiting review.
Integration preflight, including a dry run, still requires the appropriate lane
and current approval; it is not a required check for completing conflict repair.
A changed repair returns through the lifecycle's independent review process.

Integration accepts a mission contract recorded in the operator database;
it does not require a `MISSION.md` file for those missions. Use `px status
<slug> --json` to inspect the recorded brief. Historical missions without a
recorded brief still require their mission document.

Backlog intake tasks continue to reflect workflow status even when the Mission
contract lives in the database. A successful single-family self-author review
also repairs a stale `active` Backlog task to `review`; a verdict that leaves
required reviewer approvals outstanding does not advance it.

When resuming a repair through its checkpoint's authorized verifier, Parallix
reuses fresh evidence recorded for the identical failure occurrence under the
current locked gates and success criteria. It reruns the authorized check before
launching an implementer. If the check still fails and repair can continue,
Parallix withdraws that evidence and requires a fresh recording. Missing repair
evidence or a contract blocker requires recovery before integration.

When `px review` resumes a retained gate repair through its authorized verifier,
it reads the checkpoint's original failure. For a legacy checkpoint without a
failure identity, it uses the one matching capture that no other checkpoint
claims. A passing exact rerun can also
cover open checkpoints for the same command, worktree and repair authority
when each checkpoint's own retained failure matches. Review reuses the receipt
on later entries. If the implementer returns before recording fresh evidence,
review names the checkpoint in its next repair attempt and waits for evidence
before rerunning the gate. If a selected capture has expired, is ambiguous, or has a
different identity, review stops and names the outstanding checkpoint. If several
captures still match, review lists their incident IDs and revisions or timestamps
to help the operator restore the original evidence from backup.

This resume behavior also applies to captured repairs for configured gates
outside the Mission's declared gates. Review preparation requires fix
evidence for outstanding repair checkpoints.

`px review <slug>` and `px active <slug>` choose their next verification step
from the current revision's agent review, test receipt and human review.
When POMDP selects tests, the review workflow rebases the candidate onto the
current base before checking whether existing evidence still applies. This also
happens when the tests action restarts. The workflow reuses a complete passing
receipt while it covers the candidate. It runs the configured `preIntegration`
gates as needed and returns the settled run to POMDP.

Reviewers judge the revision pinned after rebase. If they request changes on
that revision, POMDP can schedule the implementer repair in the same run.

Reviewers judge the revision pinned after rebase. If they request changes on
that revision, POMDP can schedule the implementer repair in the same run.

If POMDP selects `repair-tests`, review reads the retained failure for the
current revision and gives the implementer one checkpoint per failed gate, with
the retained case output. The implementer can address the test failure alongside
outstanding agent and human findings in one pass. The same dispatch applies when
`px review` resumes an approved round. When a historical failure no longer
covers the current revision and gate plan, it can inform the policy while
tests run again to establish a current verdict. If the selected repair loses
its evidence or the failed case output is unavailable, review stops the repair
before an implementer starts. Workflow history records the reason that the
retained failure could not be used.

The implementer records fix evidence for each failed gate and submits all
outstanding findings in one `px resolve` command. The command names any missing
findings before accepting the response. When the handoff needs a correction, review
relaunches the selected repair within its existing retry budget. The prompt names
the rejection and gives the commands to complete the same turn on its original
checkpoints.

A code fix needs a commit that changes the reviewed content. Backlog status
updates and automatic release version bumps alone cannot resolve a finding.
An implementer who disagrees with a finding can use `px resolve --disputed`
with a reason. After a successful handoff of a fix, review
withdraws approval of the prior candidate. If the round has no reviewer verdict
yet, review prepares the repaired candidate in the same round. POMDP chooses the
next action while the handed-off checkpoints await verification.

After an interrupted handoff, record any missing checkpoint evidence and resume
in the same worktree. Automatic recovery fills the existing plan and rechecks the
remaining evidence before review preparation. Review can recognize the committed repair after a recorded
rebase. A TESTS-only handoff can request a recheck on the unchanged approved
revision. Review validates the original failed run, fresh checkpoint evidence,
and current approval before it records the TESTS resolution in the round
history. The policy then rechecks the candidate. Parallix reuses eligible passes
from that retained failed run when the candidate inputs, gate plan, and toolchain
still match. It reruns failed and uncovered gates with their configured
dependencies.
The new receipt identifies the run and revision that supplied each reused pass.
A complete passing receipt settles the matching repair checkpoint when the
repaired gate passed after its fix evidence was recorded. On restart, Parallix
can reuse a recorded pass that still satisfies these requirements. Landing still
requires current passing verification evidence.

On reopening with `px review <slug>`, the pinned policy replays the failed
integration run and its completed repair before eligible passing validation.
A matching run started after the recorded repair handoff can appear as passed
in history while its checkpoint still awaits certification. The policy still
requires that certification to count the tests as complete. Declared checks
have their own repair evidence. If a recorded integration receipt leaves a
gate repair outstanding, review names that checkpoint.

When the pinned policy cannot select a verification action, `px review` stops
before starting tests, a reviewer, a human review request, or integration
admission. It reports `POMDP could not select verification` with the available
failure reason and exits with status 1.

Older rebase observations without an operation ID stay in retained history and
appear in FLOW diagnostics with their Mission, rebase stage and source. The policy
can still select an action with those observations present. A named operation
whose generation is missing or mismatched can still cause
`history-unmodelled-history`. Each autonomous entry that encounters that failure
stops before charging a review action. Use the diagnostic to locate the retained
observation. Once the issue is resolved, retry `px review <slug>`.

`px review <slug> --submit-review approve` records the human pass on the current
round and revision for the next policy decision. `px integrate <slug>` can record the same
human pass and lands when both approvals and the recorded tests cover the final
candidate. Git supplies the revision evidence for rebases and version-only
hooks. If verification evidence is missing or failed, return to `px review`
for the next verification action. `px integrate --dry-run` reports readiness
from recorded evidence without writing the human decision. It names the action
the policy would select without pinning the policy artifact, and it does not show
the Mission as working on the board.

Every agent launch is marked as an agent launch, whether or not a workflow
operation started it. An agent's child CLI can record its assigned evidence and
review verdict and read status, but `px review --submit`, `px review --enter`,
`px integrate` and `px active` are refused under that marker, even when no
workflow operation owns the launch. It returns to the parent workflow, which
owns review preparation and reviewer launch. This prevents a nested review from
leaving a stop behind for the parent's later review preparation. A verdict
recorded from an agent-marked process always carries reviewer authority.

`px active --reviewer <family>` makes that family the preferred first reviewer,
not an exclusive pin. If it cannot complete because its launcher or provider is
unavailable, its quota or entitlement prevents review, it stalls, or it exits
without usable review output, automatic review tries the next configured eligible
independent family. Positive provider availability or quota evidence blocks the
failed family before reselection; ambiguous failures affect only that run. The
actual fallback family is recorded as reviewer for artifacts and continuation.
Before each later judgment, review routing compares that actual reviewer with the
current actual implementer again; reassignment, restart, or a provider/quota
fallback cannot silently turn a multi-family round into self-review. Completed
rounds keep the reviewer, implementer, revision, and decision time that actually
produced their judgment.
For manual control, restrict the configured review eligibility to the intended
family, or stop the workflow and resume it later with
`px review --reviewer <family>`. Mutating implementer and repair ownership remains
pinned.
Reviewer-output retries retain independent verdict authority and require only
reviewer output; they create no implementer repair checkpoint. Gate and hook
failures still return to the implementer and rerun the failing prerequisite
before independent review resumes.

`px status`, `px review --status`, and Board review progress report the current
review action or the decision required to proceed. Once a repair response is
recorded and owned work has settled, use `px review <slug>` or **Resume review**
on the Board to start the next round on the repaired candidate. `px active
<slug>` refuses in that state and points to the same review action.

If the review loop escalates, follow the displayed recovery guidance and confirm
that owned work has settled. The guidance says whether **Resume review** is
available or whether you must run `px review <slug>` directly as the operator.
Clicking **Resume review** in an authenticated Board session uses the same
operator authority and recovery checks as `px review <slug>`.
The Mission worktree's configuration sets the autonomous action limit; an
explicit operator continuation at that limit has bounded headroom and retains
the prior approval and lifetime action count. For an active Mission with a
settled fixing round, both **Resume review** and `px review <slug>` can use
that headroom. Headroom only permits more actions; it never chooses one. Resume
authorizes continuation, and on the stopped round too the verification policy
alone selects the next action, such as tests, a repair or a review. A stale
fixing phase never relaunches the implementer; only a policy-selected repair does. Resolve any publication blocker named in the review output
before resuming. Repair budgets and mandatory gates
still apply. `px lead` and the Board recheck recovery before dispatch, and
`px lead` leaves acknowledgment and operator decisions to you.

Resume and `px lead` are withheld, with guidance, when the checkout no longer
covers the recorded repair candidate, no eligible reviewer can run, or the review
action history or retained repair evidence is unreadable. Restore the named
candidate, evidence or reviewer configuration, then resume. A direct
`px review <slug>` by the operator remains admitted when only reviewer
availability blocks automatic entry.

Review resumes repair against the current recorded round and revision. Review
reuses a recorded response on continuation, including one submitted during
repair selection, when the checkout still covers its candidate. If new commits
land on the branch while an operator round is open, a direct `px review <slug>`
treats them as the fix: the open round records a request-changes decision
attributed to you with the new commits as its answer, and review continues on
the current candidate. This decision never counts as a reviewer send-back, and
automatic entries still stop on the moved checkout. An earlier approval never
covers the new commits, and a pull request that does not match the mission is
still refused.
Continuation advances once the repair agent and each check have exited; a
background process they leave holding their output is read for at most half a
second, never awaited beyond that, and never signalled. Admitted gates still keep their lease until their process group
settles, and cancellation still terminates it.

When an implementation or repair agent records an invalid contract, `px active`
stops for your decision even if the agent exits unsuccessfully. The recorded
blocker takes precedence over missing evidence and prevents automatic fallback.

Direct operator `px review` also acknowledges
a retained invalid-contract stop for the mission in the current worktree.
Repair the recorded contract first. The command retains
the prior diagnostic and proposed correction with the acknowledgment actor and
time, and refresh unfinished repair authorization to the current recorded
checks and success criteria. Settled repair history stays intact. Automatic or
nested review does not acknowledge these stops.

To clear a false report or a stop whose operator decision is already recorded,
run `px checkpoint correct-invalid-contract --name CP-5 --operator <name>
--decision <correction> --evidence <verifiable-reference>` directly. This works
while later implementation checkpoints still lack evidence. Supply an explicit
decision and a repository-relative path, recognized command, quoted test name
or ADR supporting it. A concurrent change during the command or an invalid
reference leaves the blocker unchanged. Nested and
automatic invocations have no correction authority. The correction accepts the
current recorded success criteria for that targeted repair checkpoint only. Each
decision retains the prior authorized criteria and gates in its append-only
history; unrelated and settled repairs stay unchanged. Changed gates are not
authorized by this correction.

The same direct correction command reconciles a legacy corrected repair when
`px checkpoint check --json` reports `repair-contract-changed` after success
criteria were amended, even though no unresolved blocker remains. Select the
repair checkpoint with `--name` and supply a new operator decision and verifiable
evidence. It requires retained operator correction history and unchanged required
checks; an acknowledgment alone is insufficient. Reconciliation refreshes only
that repair's criteria authorization and appends the decision to its history.
An already-current replay is refused. Reads and automatic recovery do not perform
this reconciliation, and changing required checks needs a separate operator
decision.

`px checkpoint read --name CP-5` and `px status --json` retain the original
blocker's diagnostic, authority reason and proposed correction alongside each
operator correction, its evidence, identity and time. CLI and Web Integrate
honor the unresolved blocker even when a passing receipt exists. Clearing resumes
work at the first unfinished planned checkpoint. It records no Goal Check rows,
completes no criteria and certifies no gate. Inspect `px checkpoint check --json` for the
remaining evidence obligations; fresh repair proof and the original required
checks are still owed before review preparation. Independent review and approval remain
required.

Acknowledgment supplies no repair evidence, verification or approval. Retained
failure diagnostics, fresh checkpoint evidence and successful reruns of the
original required checks are still required; a newly reported blocker stops
recovery again. Successful repair automatically performs the required review preparation
and resumes normal review without another continuation command. Integration
remains an explicit operator action.

Review entry records the review stage before preparation, Git or verification.
It does not yet submit a Review or grant approval. Implementation or testing-evidence
failures return to active with concrete checkpoint work for bounded automatic
repair. Infrastructure and human authority failures retain their diagnostic.
A human-only attention item can have no automatic Run action: inspect its recorded
guidance, complete manual work and `px` paperwork in active, then use `px review`.
Existing checkpoint correction and explicit operator resume still apply; required
checks and independent review remain required.

Before verification and rebase, review preparation automatically commits tracked and
untracked changes in the selected mission worktree, including edits left by a
repair agent. A clean worktree creates no commit. Conflicts or Git status,
staging or commit failures stop review preparation; resolve the reported Git error in that
worktree before retrying. Verification proof must still match the committed
candidate, and checkpoint evidence and completed criteria remain required.
If the local base advances while a conflict agent is completing the rebase,
review preparation rebases again in the same review round; that mechanical retry
does not spend another agent-repair attempt.

From the mission worktree, run `px review` to enter review. It prepares a known
Mission or resumes its recorded round, intervention or unfinished repair. After
an implementer records resolutions for the current round, the running loop and a
resumed command both submit the resolved candidate before the reviewer starts,
including when the pull request is already open. Resume from the commit recorded
with the resolutions or an equivalent rebased checkout. Clearing a blocked or
parked round or reopening a withdrawn approval also runs review preparation
before the reviewer starts. Web review actions select the mission worktree
automatically. Review preparation still requires
completed success criteria and checkpoint evidence. Use `--status` to inspect the
recorded Review and enabled provider PR status without running the workflow. `--start`, `--continue` and the stop-only `--resume`
are no longer accepted. Append review-thread records with `px review-event`;
legacy task import belongs to `px import-legacy`.

If a request-changes review was interrupted and repaired by hand, the mission
can be left active while its next round awaits review. Record the human pass
with `px review --submit-review approve`, then let POMDP continue the round.
The command refuses approval while the round awaits implementation. A round
reopened after an integration-gate repair changed the patch requires normal
review before approval.

Workflow-published provider reviews carry their original round, actor and
reviewed revision. On resume, Parallix applies that evidence only when all three
still match the authoritative current round. Recovery retires superseded
publication attempts without reposting their verdicts; ordinary current human
feedback remains available through the operator-correction path above.

## Summary Checklist

After setup, an operator should be able to:

1. Run `graphify install --platform claude` → skill at `~/.claude/skills/graphify/`
2. Run `graphify install --platform codex` → skill at `~/.agents/skills/graphify/`
3. Run `graphify install --platform opencode` → skill at `~/.config/opencode/skills/graphify/`
4. Launch any mission — Codex keeps isolated session state while linked MCP configuration remains available
5. mistral agents will not receive a Graphify skill (by design)
6. Switch custom runner to pi in workflow.config.json → uses Pi with configured vLLM models
7. Add `"skills": ["~/.claude/skills"]` to `~/.pi/agent/settings.json` → pi custom runner gets Graphify too (no `graphify install --platform pi` needed)
