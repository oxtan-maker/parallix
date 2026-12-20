import { getRun } from '../../../application/run-history.js';
import type { MissionHistoryStorePort, MissionTerminalScope } from '../../../application/ports/mission-terminal.js';
import type childProcess from 'node:child_process';
import type { ParallixConfiguration } from '../../../application/ports/configuration.js';
import type { MissionTerminalCapability } from '../../../application/ports/mission-terminal.js';
import type { RecordedOutputRenderer } from '../../../application/ports/recorded-output-renderer.js';
import { createMissionTerminalService } from '../../../application/mission-terminal.js';
import type { RepositoryWorktree } from '../../git/worktree.js';
import { observeRepositoryIdentity, repositoryIdentityFromWorktrees } from '../../git/repository-identity.js';
import type { RepositoryId } from '../../../domain/repository.js';
import { canonicalMissionRepositoryKey } from '../../filesystem/mission-repository-key.js';
import { resolveWorktree } from '../../filesystem/mission-utils.js';
import { createRunHistoryStore, preserveWorktreeRunHistory } from '../../filesystem/run-history-store.js';
import { createTmuxMissionTerminalHost, probeMissionExecution } from '../../process/tmux-mission-terminal.js';
import { processLivenessObservation } from '../../process/process-liveness.js';

/** A repository identity resolved earlier, so a read-only observer needs no Git of its own. */
export interface ResolvedMissionRepository {
  readonly root: string;
  readonly id: RepositoryId;
  readonly key: string;
}

/** Derive identity and history together from the caller’s topology or one Git read. */
export function resolveMissionRepository(checkout: string, entries?: readonly RepositoryWorktree[]): ResolvedMissionRepository {
  const { id, historyRoot } = entries ? repositoryIdentityFromWorktrees(checkout, entries) : observeRepositoryIdentity(checkout);
  return { root: historyRoot, id, key: canonicalMissionRepositoryKey(historyRoot) };
}

/** Retain legacy terminal records under the same identity used to read them. */
export function preserveMissionTerminalHistory(missionId: string, worktree: string, checkout: string): string[] {
  const { root, id, key } = resolveMissionRepository(checkout);
  return preserveWorktreeRunHistory(worktree, root, { repositoryKey: key, repositoryId: id, missionId }, processLivenessObservation);
}

export interface MissionTerminalResourceOptions {
  /** Skips every Git resolution of the checkout's repository identity. */
  readonly repository?: ResolvedMissionRepository;
  readonly configuration: ParallixConfiguration;
  readonly renderer?: RecordedOutputRenderer;
  readonly spawnSyncFn?: typeof childProcess.spawnSync;
  readonly repositoryKeyFn?: (_checkout: string) => string;
  readonly resolveWorktreeFn?: (_missionId: string) => string | null;
}

/**
 * Bind the application's mission terminal capability to one repository
 * (TASK-2749). `checkout` may be any checkout of the repository; the
 * repository key and the history store come from its canonical root, so a
 * removed Mission worktree changes neither.
 */
export function createMissionTerminalResources(checkout: string, options: MissionTerminalResourceOptions): MissionTerminalCapability {
  const repository = options.repository ?? resolveMissionRepository(checkout);
  const repositoryRoot = repository.root;
  const repositoryKey = options.repository ? repository.key : options.repositoryKeyFn?.(repositoryRoot) ?? repository.key;
  const store = createRunHistoryStore({ repositoryRoot, executionAlive: execution => probeMissionExecution(execution.pid, execution), repositoryKey, resolveWorktree: options.resolveWorktreeFn ?? (missionId => resolveWorktree(missionId)) });
  return createMissionTerminalService({
    repositoryId: repository.id,
    host: createTmuxMissionTerminalHost({ configuration: options.configuration, repositoryKey, recordedExecution: (identity, runId) => recordedExecution(store, identity, runId), ...(options.spawnSyncFn ? { spawnSyncFn: options.spawnSyncFn } : {}) }),
    store,
    ...(options.renderer ? { renderer: options.renderer } : {}),
  });
}

/** Reuse validated, attributed history; a native PID alone supplies no identity. */
function recordedExecution(store: MissionHistoryStorePort, identity: MissionTerminalScope, runId: string) {
  for (const location of store.locations(identity)) {
    const found = getRun({ runsDir: location.runsDir, fs: store.fs, isAlive: pid => store.isAlive(pid) }, runId);
    if (found.ok && found.run && store.attribute(identity, found.run.record, location).kind === 'attributed') {
      return found.run.record.execution ?? null;
    }
  }
  return null;
}
