import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import path from 'node:path';
import { checkoutCacheIdentity } from './checkout-git-identity.js';
import type { ParallixConfiguration } from '../../application/ports/configuration.js';

// A CLI invocation or workflow worker binds the repository Git actually
// identified. Never retain branch names, HEADs, checkout locations or a
// failed lookup. A later checkout must still point at that same Git directory.
const bindings = new AsyncLocalStorage<Map<string, string>>();

export function withRepositoryBindings<T>(configuration: ParallixConfiguration, run: () => T): T {
  return configuration.runtime.gitDirectoryOverride ? bindings.exit(run) : bindings.run(new Map(), run);
}

export function bindRepositoryRoot(entries: readonly { readonly path: string; readonly bare?: boolean; readonly prunable?: boolean }[]): void {
  const roots = bindings.getStore();
  const first = entries[0];
  // For bare repositories the history root and first live checkout differ.
  if (!roots || !first || first.bare || first.prunable) { return; }
  const directory = path.join(first.path, '.git');
  try {
    if (fs.lstatSync(directory).isDirectory()) { roots.set(directory, first.path); }
  } catch { /* An inaccessible directory cannot supply a reusable binding. */ }
}

export function boundRepositoryRoot(checkout: string): string | undefined {
  const roots = bindings.getStore();
  if (!roots?.size) { return undefined; }
  const { checkoutGitDir, repositoryGitDir } = checkoutCacheIdentity(checkout);
  if (!checkoutGitDir || !repositoryGitDir) { return undefined; }
  const root = roots.get(repositoryGitDir);
  if (!root || !fs.existsSync(path.join(checkoutGitDir, 'HEAD'))) { return undefined; }
  return checkoutGitDir === repositoryGitDir || fs.existsSync(path.join(repositoryGitDir, 'HEAD')) ? root : undefined;
}
