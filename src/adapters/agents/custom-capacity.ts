import type { ParallixConfiguration } from '../../application/ports/configuration.js';
import { resolveCustomAdmission, resolveReplicaPool } from '../config/product-config.js';
import { processIdentity } from '../process/process-liveness.js';
import { initCustomAdmissionState } from '../sqlite/custom-admission-state.js';
import { waitForAdmission, type AdmissionWaitPolicy } from '../process/admission-wait.js';
export { initCustomAdmissionState } from '../sqlite/custom-admission-state.js';
import { SqliteCustomAgentLeaseRepository } from '../sqlite/custom-agent-lease-repository.js';

import type { CustomCapacityReservation } from '../../application/ports/custom-agent-admission.js';
export type { CustomCapacityReservation } from '../../application/ports/custom-agent-admission.js';

/**
 * Capacity is released when a launcher's process group settles, so a saturated
 * pool can stay saturated for the whole agent run. The wait therefore carries no
 * admission-side bound; the launcher's watchdog and signal own it. Progress is
 * reported once, then at most every 15 s, so a saturated pool stays visible.
 */
export const CUSTOM_CAPACITY_ADMISSION_POLICY: AdmissionWaitPolicy = {
  resource: 'custom-agent-capacity',
  initialDelayMs: 1000,
  maxDelayMs: 1000,
  maxWaitMs: null,
  progressEveryMs: 15_000,
};

/** Wait for admission, or return to selection if the mapped route becomes ineligible. */
export function waitForCustomCapacity(
  rootDir?: string,
  onWaiting?: () => void | Promise<void>,
  acquire?: typeof tryAcquireCustomCapacity,
  pause?: () => Promise<void>,
  signal?: AbortSignal,
): Promise<CustomCapacityReservation>;
export function waitForCustomCapacity(
  rootDir: string | undefined,
  onWaiting: (() => void | Promise<void>) | undefined,
  acquire: typeof tryAcquireCustomCapacity | undefined,
  pause: (() => Promise<void>) | undefined,
  signal: AbortSignal | undefined,
  recheck: (() => Promise<boolean>) | undefined,
): Promise<CustomCapacityReservation | null>;
export async function waitForCustomCapacity(
  rootDir?: string,
  onWaiting: () => void | Promise<void> = () => {},
  acquire = tryAcquireCustomCapacity,
  pause?: () => Promise<void>,
  signal?: AbortSignal,
  recheck?: () => Promise<boolean>,
): Promise<CustomCapacityReservation | null> {
  const admitted = await waitForAdmission(async () => {
    if (recheck && !await recheck()) { return { reservation: null }; }
    const reservation = await acquire(rootDir);
    return reservation && { reservation };
  }, CUSTOM_CAPACITY_ADMISSION_POLICY, { signal, onWaiting, ...(pause ? { pause: () => pause() } : {}) });
  if (!admitted.value) { throw new Error(`Custom-agent capacity wait closed after ${admitted.attempts} attempts`); }
  if (signal?.aborted) { admitted.value.reservation?.release(); signal.throwIfAborted(); }
  return admitted.value.reservation;
}

/**
 * The replica pool is the requesting checkout's serving-topology declaration: it must
 * resolve from the same configuration that resolves the logical model, or a mission
 * worktree that declares a pool the canonical checkout has not yet merged would launch
 * the bare logical model (px-0103.02). Lease identity and overall capacity stay canonical.
 */
export function customReplicaPool(rootDir: string | undefined, configuration: ParallixConfiguration, model: string | undefined) {
  return resolveReplicaPool(configuration.agents.customAdmissionRepository ?? rootDir ?? process.cwd(), model);
}

export async function tryAcquireCustomCapacity(rootDir?: string, configuration?: ParallixConfiguration, model?: string,
  preferredReplica?: string): Promise<CustomCapacityReservation | null> {
  const admissionRoot = configuration?.agents.customAdmissionRepository ?? rootDir;
  const { repositoryRoot, capacity } = resolveCustomAdmission(admissionRoot);
  const pool = resolveReplicaPool(admissionRoot ?? process.cwd(), model);
  // When no overall limit and no pool, admission is unlimited.
  if (!Number.isFinite(capacity) && !pool) { return { bindChild() {}, release() {} }; }
  const launcher = processIdentity(process.pid);
  if (!launcher) { throw new Error('Cannot establish launcher process identity for custom-agent admission'); }
  const { db, leaseDb } = await initCustomAdmissionState(configuration);
  const leases = new SqliteCustomAgentLeaseRepository(db, 'agents', leaseDb);
  const preferred = pool?.find(replica => replica.id === preferredReplica);
  const candidates = preferred && pool ? [preferred, ...pool.filter(replica => replica !== preferred)] : pool;
  const acquisition = await leases.acquire(repositoryRoot, capacity, launcher, candidates);
  if (!acquisition) { return null; }
  const { leaseId } = acquisition;
  const replica = pool?.find(candidate => candidate.id === acquisition.replica?.id);
  let released = false;
  return {
    ...(replica ? { replica, replicaPool: pool } : {}),
    bindChild(_pid) {
      if (!released && _pid) {
        const child = processIdentity(_pid);
        if (child) {
          leases.bindChild(leaseId, child);
        }
      }
    },
    release() {
      if (released) {
        return;
      }
      released = true;
      leases.release(leaseId);
    }
  };
}

/** Test-only inspection helpers; production admission is the SQLite lease table. */
export async function resetCustomCapacity(configuration: ParallixConfiguration): Promise<void> {
  if (!configuration) { throw new Error('Custom capacity cleanup requires explicit fixture configuration'); }
  const { db } = await initCustomAdmissionState(configuration);
  await db.execute('DELETE FROM custom_agent_leases WHERE resource = ?', ['agents']);
}

export async function activeCustomCapacityCount(configuration: ParallixConfiguration): Promise<number> {
  if (!configuration) { throw new Error('Custom capacity inspection requires explicit fixture configuration'); }
  const { db } = await initCustomAdmissionState(configuration);
  const rows = await db.query<{ count: number }>('SELECT COUNT(*) AS count FROM custom_agent_leases WHERE resource = ?', ['agents']);
  return Number(rows[0]?.count || 0);
}

