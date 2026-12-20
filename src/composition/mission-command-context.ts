import { commandSlug } from '../interfaces/cli/mission-terminal-policy.js';
import type { ParallixConfiguration } from '../application/ports/configuration.js';
import { resolveWorktree } from '../adapters/git/worktree.js';
import { currentMissionCheckout, isMissionSlugCandidate } from '../adapters/filesystem/mission-paths.js';

const lifecycle = new Set(['active', 'review', 'integrate', 'rebase']);
const bound = new Set(['active', 'review', 'integrate', 'recover', 'rebase', 'resolve-conflict', 'verify']);

/** Restore Mission context even after an interactive console's rc changes cwd. */
export function missionCommandTarget(command: string, args: readonly string[], root: string,
  configuration: ParallixConfiguration, locate = resolveWorktree): string {
  if (!bound.has(command) || args.includes('--help')) { return root; }
  const explicit = commandSlug(command, args);
  const slug = explicit ?? configuration.terminal.missionTerminal;
  if (!slug || !isMissionSlugCandidate(slug)) { return root; }
  // Command preflight owns missing-worktree and wrong-branch diagnostics.
  return locate(slug, { cwd: root }) ?? root;
}

/** Pin the current Mission before terminal capture or admission. Restore an
 * inherited console only when the caller isn't already on a mission branch. */
export function missionCommandContext(command: string, args: string[], root: string, configuration: ParallixConfiguration) {
  if (!lifecycle.has(command) || args.includes('--help')) {
    return { target: missionCommandTarget(command, args, root, configuration), args };
  }
  const explicit = commandSlug(command, args);
  if (explicit !== undefined) {
    if (!isMissionSlugCandidate(explicit)) { throw new Error(`Invalid mission ID for px ${command}: ${explicit}`); }
    return { target: missionCommandTarget(command, args, root, configuration), args };
  }
  const current = currentMissionCheckout(root, command === 'rebase');
  if (current) { return { target: current.root, args: [current.slug, ...args] }; }

  const target = missionCommandTarget(command, args, root, configuration);
  const restored = target !== root && currentMissionCheckout(target, command === 'rebase');
  if (restored && restored.slug === configuration.terminal.missionTerminal) {
    return { target: restored.root, args: [restored.slug, ...args] };
  }
  throw new Error(`Not on a mission branch. Run px ${command} in the mission worktree or specify a mission ID.`);
}
