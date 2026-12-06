import crypto from 'node:crypto';
import type { CustomAgentLeaseRepository, CustomLeaseAcquisition, ReplicaCapacity } from '../../application/ports/custom-agent-admission.js';
import type { ProcessIdentity } from '../../application/ports/process-identity.js';
import type { SqliteDatabaseAdapter } from './database-adapter.js';
import { gateDescendants, isLiveProcessGroup } from '../process/process-group-liveness.js';
import { isSameLiveProcess } from '../process/process-liveness.js';

type LeaseRow = {
  lease_id: string;
  capacity: number | null;
  replica_id: string | null;
  replica_capacity: number | null;
  launcher_pid: number;
  launcher_start_id: string | null;
  child_pid: number | null;
  child_start_id: string | null;
};
const RELEASE_LEASE_SQL = 'DELETE FROM custom_agent_leases WHERE lease_id = ?';

export class SqliteCustomAgentLeaseRepository implements CustomAgentLeaseRepository {
  constructor(private readonly _db: SqliteDatabaseAdapter, private readonly resource = 'agents',
    private readonly leaseDb: SqliteDatabaseAdapter = _db) {}

  async acquire(repositoryRoot: string, capacity: number, launcher: ProcessIdentity, pool?: readonly ReplicaCapacity[]): Promise<CustomLeaseAcquisition | null> {
    try {
      await this._db.beginImmediateTransaction({ independent: true });
    } catch (error) {
      if (sqliteBusy(error)) { return null; }
      throw error;
    }
    try {
      const { overallLimit, liveCount, replicas } = await this.collectLiveUsage(capacity);
      const selected = pool?.find(replica => {
        const usage = replicas.get(replica.id);
        return (usage?.count ?? 0) < Math.min(replica.capacity, usage?.limit ?? Infinity);
      });
      if (liveCount >= overallLimit || (pool && !selected)) {
        await this._db.rollbackTransaction();
        return null;
      }
      const leaseId = crypto.randomUUID();
      await this._db.execute(`INSERT INTO custom_agent_leases (
        lease_id, repository_root, capacity, replica_id, replica_capacity, launcher_pid, launcher_start_id, created_at, resource
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, [
        leaseId, repositoryRoot, Number.isFinite(capacity) ? capacity : null,
        selected?.id ?? null, selected?.capacity ?? null, launcher.pid, launcher.startId, new Date().toISOString(), this.resource,
      ]);
      await this._db.commitTransaction();
      return { leaseId, replica: selected ?? null };
    } catch (error) {
      await this._db.rollbackTransaction();
      if (sqliteBusy(error)) { return null; }
      throw error;
    }
  }

  private async collectLiveUsage(capacity: number) {
    const rows = await this._db.query<LeaseRow>(`SELECT lease_id, capacity, replica_id, replica_capacity,
      launcher_pid, launcher_start_id, child_pid, child_start_id FROM custom_agent_leases WHERE resource = ?`, [this.resource]);
    let overallLimit = capacity;
    let liveCount = 0;
    const replicas = new Map<string, { count: number; limit: number }>();
    const verification = this.resource.startsWith('verification');
    for (const row of rows) {
      if (!await this.leaseStillLive(row, verification)) {
        await this._db.execute(RELEASE_LEASE_SQL, [row.lease_id]);
        continue;
      }
      liveCount++;
      overallLimit = Math.min(overallLimit, row.capacity ?? Infinity);
      if (row.replica_id !== null) {
        const replica = replicas.get(row.replica_id) ?? { count: 0, limit: Infinity };
        replica.count++;
        replica.limit = Math.min(replica.limit, row.replica_capacity ?? Infinity);
        replicas.set(row.replica_id, replica);
      }
    }
    return { overallLimit, liveCount, replicas };
  }

  private async leaseStillLive(row: LeaseRow, verification: boolean): Promise<boolean> {
    const childLive = row.child_pid !== null && isSameLiveProcess(row.child_pid, row.child_start_id);
    // A pooled launcher owns the slot until it settles, including gaps between children.
    const launcherOwnsLease = row.child_pid === null || row.replica_id !== null;
    const live = childLive || launcherOwnsLease && isSameLiveProcess(row.launcher_pid, row.launcher_start_id);
    if (live) { return true; }
    const groups = verification
      ? await this._db.query<{ pid: number; start_id: string }>('SELECT pid, start_id FROM admission_process_groups WHERE lease_id = ?', [row.lease_id]) : [];
    const descendants = verification ? gateDescendants(row.lease_id) : [];
    return descendants.length > 0
      || groups.some(group => isLiveProcessGroup(group.pid, group.start_id));
  }

  bindChild(leaseId: string, child: {pid: number; startId: string | null}): void {
    this.leaseDb.executeSync('UPDATE custom_agent_leases SET child_pid = ?, child_start_id = ? WHERE lease_id = ?', [child.pid, child.startId, leaseId]);
  }

  bindProcessGroup(leaseId: string, child: { pid: number; startId: string }): Promise<void> {
    return this.leaseDb.executeWithWriterTurn('INSERT INTO admission_process_groups (lease_id, pid, start_id) VALUES (?, ?, ?)', [leaseId, child.pid, child.startId]);
  }

  release(leaseId: string): void { this.leaseDb.executeSync(RELEASE_LEASE_SQL, [leaseId]); }

  releaseGate(leaseId: string): Promise<void> {
    return this.leaseDb.executeWithWriterTurn(RELEASE_LEASE_SQL, [leaseId]);
  }
}

function sqliteBusy(error: unknown): boolean {
  const detail = error as { errcode?: number; message?: string } | null;
  return (Number(detail?.errcode) & 0xff) === 5 || /SQLITE_BUSY|database is locked/i.test(detail?.message ?? '');
}
