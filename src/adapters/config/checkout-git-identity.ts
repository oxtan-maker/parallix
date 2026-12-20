import fs from 'node:fs';
import path from 'node:path';

export interface CheckoutCacheIdentity {
  readonly checkoutPath: string;
  readonly checkoutGitDir: string | null;
  readonly repositoryGitDir: string | null;
}

export function resolvedExistingPath(target: string): string {
  try { return fs.realpathSync(target); } catch { return path.resolve(target); }
}

function gitDirectory(checkoutPath: string): string | null {
  const dotGit = path.join(checkoutPath, '.git');
  try {
    const stat = fs.lstatSync(dotGit);
    if (stat.isDirectory() && !stat.isSymbolicLink()) { return fs.realpathSync(dotGit); }
    if (!stat.isFile() || stat.isSymbolicLink()) { return null; }
    const match = /^gitdir:\s*(.+)\s*$/m.exec(fs.readFileSync(dotGit, 'utf8'));
    return match ? resolvedExistingPath(path.resolve(checkoutPath, match[1])) : null;
  } catch { return null; }
}

function commonGitDirectory(checkoutGitDir: string | null): string | null {
  if (checkoutGitDir === null) { return null; }
  try {
    const common = fs.readFileSync(path.join(checkoutGitDir, 'commondir'), 'utf8').trim();
    return resolvedExistingPath(path.resolve(checkoutGitDir, common));
  } catch { return checkoutGitDir; }
}

export function checkoutCacheIdentity(executionRoot: string): CheckoutCacheIdentity {
  const checkoutPath = resolvedExistingPath(executionRoot);
  const checkoutGitDir = gitDirectory(checkoutPath);
  return { checkoutPath, checkoutGitDir, repositoryGitDir: commonGitDirectory(checkoutGitDir) };
}
