---
id: TASK-2896
title: >-
  Reconcile Forgejo base-branch mirroring into one owner and stop rewriting
  already-published main commits
status: backlog
assignee: []
created_date: '2026-12-08 08:20'
labels:
  - bug
  - forgejo
  - integrate
dependencies: []
references:
  - src/adapters/forgejo/forgejo-git.ts
  - src/adapters/forgejo/forgejo-pr.ts
  - src/adapters/git/merge-noise.ts
  - src/adapters/cli/commands/draft-setup.ts
  - src/application/integrate/squash.ts
  - docs/adr/0045-parallax-branch-model.md
  - test/unit/adapters/forgejo/forgejo-sync-and-base-reconcile-contract.test.ts
  - test/integration/forgejo/forgejo.test.ts
  - >-
    test/integration/integrate/integrate-squash-payload-pathspec-contract.test.ts
  - test/integration/cli/draft.test.ts
priority: high
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
## Incident (2026-12-08, px-0088.05)

`px integrate px-0088.05` stopped in sync-merged with `overwrite-refused`: "Forgejo main 3744bb11 diverges from local dd6a3e9 and holds tree content absent from the local base". Reflogs show what happened:

1. 08:06:26: landing px-0088.06 pushed `3744bb11` to Forgejo main with `pushLandedCommitToBase` → `pushReviewRef`. The push went to the authenticated URL, not to the named remote, so git did not update `refs/remotes/review/main`, which stayed at `b57832b`. The reflog of `refs/remotes/review/main` contains only fetch entries and no "update by push" entry at all. This happens on every landing and every PR-creation baseline sync.
2. 08:51:56: a backlog-only commit, "Create task TASK-2894", was made on main.
3. 08:52:23: `px draft` → `ensureMissionBranch` → `squashTrailingBacklogNoiseIntoPreviousMission`. `findLastNonNoiseCommit` treats a commit as published only if some `refs/remotes/*` ref contains it. The tracking ref was stale, so `3744bb11` looked unpublished. The function ran `reset --soft` and `commit --amend`, which rewrote the published commit into `1702db209`.
4. Landing correctly refused to overwrite Forgejo, but it also refused in a case where nothing would have been lost. `git diff 3744bb11 1702db209` showed only one added task file. The operator recovered by force-pushing by hand.

## Why there are three push paths

Three functions all answer the same question, "make Forgejo `<branch>` equal local `<branch>`", and their safety rules contradict each other:

- `syncPrimaryBaseline` (forgejo-git.ts, called from `syncPrBaseline` in forgejo-pr.ts) has existed since the initial commit. TASK-1320 (2026-06-16) changed it to a blind `push --force`. Reason: parallel agent work often diverges local main from Forgejo main, and a non-fast-forward rejection must never block PR creation. Forgejo is a viewer and local main is the authority.
- `ensureRemoteBaseBranch` (commit "Support feature-branch missions end-to-end", 2026-06-26) does a blind `--force` mirror of a non-primary feature base, so that the base of the PR exists on the server. A local branch that is absent fails with an error.
- `reconcileForgejoBase` (TASK-2520, 2026-09-16) is used only in sync-merged. It fetches first. If Forgejo is an ancestor it does a plain push. If Forgejo diverged it does `--force-with-lease=<base>:<fetched sha>` and logs old → new SHA. It refuses (TASK-2520 AC#3) when Forgejo holds content absent from local. TASK-2520 added the safe policy but did not replace the two older blind-force paths. As a result, PR creation overwrites without any lease or log the same content that landing refuses to overwrite.

## Bugs to fix (all in the one owner)

- **B1, stale tracking ref after a URL push.** After a successful push to the review remote by URL, `refs/remotes/<review remote>/<branch>` is not updated. Every consumer that relies on it then sees stale data: the noise squash in draft (`squashTrailingBacklogNoiseIntoPreviousMission`), the integrate soft reset (`softResetTrailingBacklogNoise` in `application/integrate/squash.ts`), and leases. The memory note "pushReviewRef force-with-lease URL trap" describes the same root cause.
- **B2, containment check implemented as equality.** `reconcileForgejoBase` documents its rule as "the rewritten tree still contains every byte of the remote base", but it implements `remoteTree !== localTree`. Whenever local has any commit beyond the rewrite, the trees differ, so the check refuses even when local is a superset of Forgejo. The containment check should be: the result of `git merge-tree --write-tree <localSha> <fetchedSha>` equals `localSha^{tree}`, i.e. merging Forgejo in adds nothing. A conflict, or a different tree, means Forgejo has unique content.
- **B3, the ancestor branch pushes the wrong SHA.** It calls `gitPush(fetchedSha, refs/heads/<base>)`, which pushes Forgejo's own SHA and changes nothing. It must push `localSha`. Today this is harmless only because the landed commit is pushed straight afterwards.

## Desired behaviour

There is one owner, `reconcileForgejoBase`, parameterised by branch. It is used by PR creation (for the primary branch, and for the feature base when the PR base is not primary) and by landing. Delete `syncPrimaryBaseline` and `ensureRemoteBaseBranch` together with their redundant tests, keeping any assertion that tests a distinct behaviour. Update the `syncPrimaryBaseline()` bullet in ADR 0045 in place (state current behaviour only, no history).

Outcomes of the owner:
- unchanged: no push.
- Forgejo is an ancestor of local: plain push of `localSha`.
- diverged, and Forgejo is contained in local (by the B2 check): `--force-with-lease=<branch>:<fetched sha>`, and the log names old → new SHA.
- diverged, and Forgejo has content that local lacks: the caller decides the outcome.
  - PR creation always succeeds (operator decision, 2026-12-08). It overwrites with `--force-with-lease=<branch>:<fetched sha>` and logs a warning naming the overwritten Forgejo SHA, so the content can still be recovered. PR creation must never fail for this reason, and an unexpected lease race re-fetches and retries; there is no other refusal path.
  - Landing keeps the TASK-2520 refusal before any force, with a diagnostic naming both SHAs and the recovery.
- branch absent on Forgejo (first mirror of a feature base): plain push. A real fetch failure (network or auth) is still an error (TASK-1317 rule).
- After every successful push, the tracking ref points at the SHA that was pushed (B1).

## Behaviours that must not regress (taken from the missions that created these paths)

- TASK-1320: a Forgejo base that has diverged from local main never blocks PR creation, whatever Forgejo contains.
- TASK-2520: the fresh fetch before reading or leasing, the lease pinned to the fetched SHA, the old → new log, the landed-commit push being a fast-forward, the overwrite refusal on unique content, and retry after a failed sync-merged resuming from the squash that already landed.
- Feature-branch missions: a non-primary PR base is mirrored before the PR is opened; a missing local base fails before any push.
- TASK-2800: do not touch the publication or force semantics of mission branches (`pushReviewRef` with explicit operator force, the stale-retry in `syncMerged` for the mission ref). This mission concerns base branches only.
- ADR 0045: when Forgejo review is disabled, every Forgejo sync is skipped. Local branches stay the authority, and no network dependency is added to local-only paths. Do not add a fetch to `px draft` or to the noise squash. Fixing B1 is the root-cause fix.
- Noise squash (TASK-1368/1425): it still folds unpublished trailing backlog commits, and it still stops at commits held by sibling local branches.

## Guardrails against slop

- Keep it in one owner. Do not add a new module, port, strategy object, wrapper, flag, config key, env override or "allow overwrite" switch. Do not add a verification gate.
- Do not add a fallback to blind `--force` anywhere on a base-branch path.
- Do not keep a deprecated alias or thin wrapper around a deleted function. Production callers must call the owner, and grep must show no leftover callers.
- Extend the owning suites: `forgejo-sync-and-base-reconcile-contract` (unit), `forgejo.test.ts` (PR creation), and `integrate-squash-payload-pathspec-contract` (real-git noise cases). Create no new suite file. Integration cases stay ≤3.5 s and use temporary repos with bare remotes, never real Forgejo.
- Evidence cites suite + test title and command + exit status, never commit SHAs.
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 Exactly one production function reconciles a Forgejo base branch with its local branch; PR creation (primary and non-primary PR base) and sync-merged landing both call it; syncPrimaryBaseline and ensureRemoteBaseBranch are deleted with no remaining production callers or aliases
- [ ] #2 Reproduction (red on parent, green with fix): in a temp repo with a bare review remote, push main through the review-push owner by URL, add a backlog-only noise commit, then findLastNonNoiseCommit/squashTrailingBacklogNoiseIntoPreviousMission leaves the pushed commit untouched (returns null / no amend)
- [ ] #3 After every successful base-branch push the local refs/remotes/<review remote>/<branch> equals the pushed SHA
- [ ] #4 Reproduction (red on parent, green with fix): Forgejo base rewritten locally and local base has further commits on top, with Forgejo content fully contained (merge-tree result equals local tree) -> force-with-lease pinned to the fetched SHA succeeds and logs old -> new SHA
- [ ] #5 Forgejo base holding content absent from local (merge-tree conflict or tree differs from local tree): PR creation still succeeds via force-with-lease to the fetched SHA and warns with the overwritten SHA; landing refuses before any force push with a diagnostic naming both SHAs
- [ ] #6 Ancestor case pushes localSha (not fetchedSha) and the case asserts the pushed source SHA
- [ ] #7 Branch absent on Forgejo mirrors with a plain push; a genuine fetch failure still returns an error
- [ ] #8 TASK-1320, TASK-2520, feature-branch, TASK-2800 and Forgejo-disabled behaviours listed in the description keep their existing assertions green; superseded tests removed only where an assertion on the owner covers the same behaviour
- [ ] #9 ADR 0045 describes the single owner and its outcomes as current behaviour
<!-- AC:END -->

## Definition of Done
<!-- DOD:BEGIN -->
- [ ] #1 Manual e2e in a disposable fixture (temp repo + bare remote, or a scratch Forgejo repo, never the real parallix main): land, add a backlog noise commit, draft a new mission, confirm the published commit SHA is unchanged and the next landing syncs without overwrite-refused
<!-- DOD:END -->
