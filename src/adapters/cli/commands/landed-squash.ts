// Landed-squash detection: recognises a mission's squash commit on HEAD or on
// its recorded base branch, in both the legacy and TASK-2595 message shapes.
import { git } from '../../git/git.js';
import { missionBranchName, resolveMissionBaseBranch } from '../../filesystem/mission-utils.js';
import type { IntegrateCheckoutPort } from '../../../application/ports/integrate-workflow.js';

/** Bookkeeping can differ because squash also promotes the Backlog mirror. */
const payload = ['--', '.', ':(exclude)backlog/tasks', ':(exclude)backlog/completed'];

function payloadSurvives(root: string, squash: string, parent: string, base: string, paths: string[]): boolean {
  // Follow changes after the squash entered the receiving branch. The current
  // tip can legitimately contain newer versions of any of these files.
  const history = git(['-C', root, '--literal-pathspecs', 'log', '--first-parent', '--ancestry-path',
    '--format=%x00%H%x00%B', `${squash}..${base}`, '--', ...paths]);
  if (history.status !== 0) { return false; }
  return parseCommitMessageRecords(history.stdout).every(({ hash, message }) => {
    // A Git revert can retain unrelated edits to the same files. Also detect
    // a restoration of the pre-squash payload without a generated revert note.
    if (message.split('\n').includes(`This reverts commit ${squash}.`)) { return false; }
    return git(['-C', root, '--literal-pathspecs', 'diff', '--quiet', '--no-ext-diff', parent, hash, '--', ...paths]).status === 1;
  });
}

type SquashEvidence = 'landed' | 'unproven' | 'undone';

function squashEvidence(root: string, squash: string, parents: string[], base: string, mission: string | null): SquashEvidence {
  const [parent, extra] = parents;
  if (!parent) { return mission ? 'unproven' : 'landed'; }
  if (mission && (extra || git(['-C', root, 'merge-base', '--is-ancestor', parent, mission]).status !== 0
    || git(['-C', root, 'diff', '--quiet', '--no-ext-diff', squash, mission, ...payload]).status !== 0)) { return 'unproven'; }
  const changed = git(['-C', root, 'diff', '--name-only', '--no-renames', '-z', parent, squash, ...payload]);
  if (changed.status !== 0) { return 'unproven'; }
  const paths = changed.stdout.split('\0').filter(Boolean);
  if (paths.length === 0) {
    if (!mission) { return 'landed'; }
    // A Task marker can identify an empty squash only when the parent,
    // squash and surviving mission agree on the complete tree.
    const treeMatchesParent = (revision: string) =>
      git(['-C', root, 'diff', '--quiet', '--no-ext-diff', '--ignore-submodules=none', parent, revision, '--']).status === 0;
    return treeMatchesParent(squash) && treeMatchesParent(mission) ? 'landed' : 'unproven';
  }
  return payloadSurvives(root, squash, parent, base, paths) ? 'landed' : 'undone';
}

function findHistoricalSquash(root: string, slug: string, base: string, mission: string | null): string | null {
  const log = git(['-C', root, 'log', ...(mission ? ['--first-parent'] : []), base, '--format=%x00%H %P%x00%B', '-200']);
  if (log.status !== 0) { return null; }
  for (const { hash: commitAndParents, message } of parseCommitMessageRecords(log.stdout)) {
    if (!isLandedSquashMessage(message, slug, root)) { continue; }
    const [hash, ...parents] = commitAndParents.trim().split(' ');
    const evidence = squashEvidence(root, hash, parents, base, mission);
    if (evidence === 'landed') { return hash; }
    if (evidence === 'undone') { return null; }
  }
  return null;
}

/** @param {string} rootDir @param {string} slug */
export function findExistingSquashCommit(rootDir: string, slug: string) {
  const result = git(['-C', rootDir, 'log', '--format=%x00%H%x00%B', '-50']);
  if (result.status !== 0) {return null;}
  for (const record of parseCommitMessageRecords(result.stdout)) {
    if (isLandedSquashMessage(record.message, slug, rootDir)) {return record.hash;}
  }
  return null;
}

/**
 * Parse `git log --format=%x00%H%x00%B` output into per-commit records. Each
 * record starts with a NUL, so the split tokens strictly alternate
 * (hash, full raw message) after the leading empty token; git's trailing
 * record newline lands at the end of the message and is harmless to the
 * line-based matchers. Commit messages never contain NUL, so the record
 * delimiters are unambiguous for any hash length.
 *
 * @param {string} stdout
 * @returns {Array<{hash: string, message: string}>} records in `git log`
 * order (newest first)
 */
export function parseCommitMessageRecords(stdout: string): Array<{ hash: string, message: string }> {
  const tokens = stdout.split('\0');
  const records: Array<{ hash: string, message: string }> = [];
  for (let i = 1; i + 1 < tokens.length; i += 2) {
    records.push({ hash: tokens[i], message: tokens[i + 1] });
  }
  return records;
}

/**
 * Whether a commit message is the landed squash of `slug` (TASK-2595).
 *
 * The current shape is subject = recorded mission title with the body line
 * `Task: <slug>`; history predating TASK-2595 carries the subject prefix
 * `mission/<slug>:`. Either shape identifies a candidate for the Git check.
 *
 * @param {string} message the full commit message (subject + body)
 * @param {string} slug
 * @param {string} rootDir resolves the mission branch prefix for the legacy shape
 */
export function isLandedSquashMessage(message: string, slug: string, rootDir: string): boolean {
  if (message.startsWith(`${missionBranchName(slug, rootDir)}:`)) {return true;}
  return message.split('\n').some(line => line === `Task: ${slug}`);
}

function resolveRecordedBase(rootDir: string, slug: string): string | null {
  try { return resolveMissionBaseBranch(slug, rootDir); }
  catch (_) { return null; }
}

/**
 * Detect a landed mission squash by scanning the *recorded base branch* rather
 * than the current HEAD. `px integrate` lands with `git merge --squash` onto
 * the base branch, so the squash commit lives on the base branch and is never
 * reachable from a mission worktree's HEAD — the HEAD-scoped
 * `findExistingSquashCommit` returns null there. This is the base-branch-scoped
 * variant used by the SC4 landed-payload guards and the `--recover-landed`
 * closeout. When the mission ref exists, verify the historical first-parent
 * squash against it. Legacy recovery can also find a marker in merged history
 * after ref removal. Both paths check later changes for an undo.
 *
 * @param {string} rootDir @param {string} slug
 * @returns {string | null} the landed squash commit hash, or null.
 */
export function findLandedSquashOnBaseBranch(rootDir: string, slug: string,
  proof?: Parameters<IntegrateCheckoutPort['findLandedSquashOnBaseBranch']>[2]) {
  // The recorded base branch is the authority for this scan, but resolving it
  // can fail (no primary branch yet, unresolved worktree, mocked boundary in a
  // unit test). An unresolvable base cannot hold a detectable landed squash, so
  // any resolution failure falls through to null rather than aborting the
  // caller — the caller re-resolves the base for the actual rebase/merge.
  const base = proof?.baseBranch ?? resolveRecordedBase(rootDir, slug);
  if (!base) {return null;}
  const baseRef = `refs/heads/${base}`;
  if (proof && 'recordedCommit' in proof) {
    return git(['-C', rootDir, 'merge-base', '--is-ancestor', proof.recordedCommit, baseRef]).status === 0
      ? proof.recordedCommit : null;
  }
  const missionRef = `refs/heads/${proof?.missionBranch ?? missionBranchName(slug, rootDir)}`;
  const branchMissing = !proof && git(['-C', rootDir, 'show-ref', '--verify', '--quiet', missionRef]).status === 1;
  return findHistoricalSquash(rootDir, slug, baseRef, branchMissing ? null : missionRef);
}
