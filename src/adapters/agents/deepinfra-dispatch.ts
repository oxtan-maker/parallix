import type { ParallixConfiguration } from '../../application/ports/configuration.js';
import { cliInvocation } from '../process/cli-invocation.js';
import { resolveDatabasePath } from '../sqlite/database-path-resolver.js';
import { SqliteDatabaseAdapter } from '../sqlite/database-adapter.js';
import { SqliteBlocklistRepository } from '../sqlite/blocklist-repository.js';
import { materializeBlocklistSnapshot } from '../sqlite/blocklist-snapshot.js';
import { resolveAgentsLocalPath } from '../storage/storage.js';
import { hasDeepInfraRecoveryBlock } from './launcher-selection.js';

export function deepInfraDispatchObserver(step: string, configuration: ParallixConfiguration) {
  const cli = cliInvocation(process.argv[1]);
  return { ...cli, args: [...cli.args, '--deepinfra-dispatch-observer', step,
    resolveDatabasePath({ configuration }), resolveAgentsLocalPath({ configuration, ensureDir: false })] };
}

/** The supervisor already checked opt-in and launcher health before granting a scoped key. */
export function admitDeepInfraDispatch(step: string, databasePath: string, targetPath: string, worktree = process.cwd()): boolean {
  try {
    const db = new SqliteDatabaseAdapter();
    try {
      db.openSync({ path: databasePath, readOnly: true, busyTimeoutMs: 100 });
      return hasDeepInfraRecoveryBlock(step, { worktree, targetPath, migrateLocal: false, checkAvailability: false },
        () => materializeBlocklistSnapshot(SqliteBlocklistRepository.readSnapshot(db)));
    } finally { db.closeSync(); }
  } catch {
    return false;
  }
}
