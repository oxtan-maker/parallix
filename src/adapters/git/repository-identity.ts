import * as path from 'node:path';

import { boundRepositoryRoot } from '../config/repository-binding.js';
import { git } from './git.js';
import { primaryRepositoryWorktree, readRepositoryWorktrees, type GitReader, type RepositoryWorktree } from './worktree.js';
import { repositoryId, type RepositoryId } from '../../domain/repository.js';

// ---------------------------------------------------------------------------
// Canonical repository identity — one owner
//
// A mission worktree and the checkout it was branched from are the same
// repository. Every command that reads or writes repository-scoped state must
// therefore agree on one identity, or a review preparation running in `<repo>-<slug>` and
// an integrate running in `<repo>` key different rows.
//
// This module is that single owner. A worktree path, the working directory, or
// an arbitrary absolute path is never the answer: the identity is derived from
// the primary checkout that owns the repository, which is what `git worktree
// list` reports first.
// ---------------------------------------------------------------------------

/**
 * The checkout that owns a repository's rows.
 *
 * Mission worktrees resolve back to the checkout they were created from;
 * anything Git cannot describe as a worktree is its own root.
 */
export function resolvePrimaryCheckout(rootDir: string, gitFn: GitReader = git): string {
  const bound = gitFn === git && boundRepositoryRoot(rootDir);
  if (bound) { return bound; }
  try {
    return primaryRepositoryWorktree(readRepositoryWorktrees(rootDir, gitFn))?.path ?? rootDir;
  } catch {
    return rootDir;
  }
}

/**
 * The canonical `RepositoryId` for any checkout of a repository.
 *
 * Both the primary checkout and every linked worktree resolve to the same
 * value, so lifecycle writes, lane reads, measurements, board metrics, cohorts
 * and the CLI statistics reports all name one repository.
 */
export function resolveCanonicalRepositoryId(rootDir: string): RepositoryId {
  const primary = resolvePrimaryCheckout(rootDir);
  return idFromCheckout(primary);
}

/** Observe both repository identity and the retained-history root in one Git read.
 * The history store uses Git's first entry, which can be a bare repository.
 */
export function observeRepositoryIdentity(rootDir: string, gitFn: GitReader = git): { id: RepositoryId; historyRoot: string } {
  const bound = gitFn === git && boundRepositoryRoot(rootDir);
  if (bound) { return { id: idFromCheckout(bound), historyRoot: bound }; }
  let entries: ReturnType<typeof readRepositoryWorktrees>;
  try { entries = readRepositoryWorktrees(rootDir, gitFn); }
  catch { entries = []; }
  return repositoryIdentityFromWorktrees(rootDir, entries);
}

export function repositoryIdentityFromWorktrees(rootDir: string, entries: readonly RepositoryWorktree[]): ReturnType<typeof observeRepositoryIdentity> {
  const primary = primaryRepositoryWorktree(entries)?.path ?? rootDir;
  return {
    id: idFromCheckout(primary),
    historyRoot: path.resolve(entries[0]?.path ?? rootDir),
  };
}

function idFromCheckout(checkout: string): RepositoryId {
  return repositoryId(path.basename(checkout) || checkout);
}
