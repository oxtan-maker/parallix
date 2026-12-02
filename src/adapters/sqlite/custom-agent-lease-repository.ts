import crypto from 'node:crypto';
import type { CustomAgentLeaseRepository } from '../../application/ports/custom-agent-admission.js';
import type { SqliteDatabaseAdapter } from './database-adapter.js';
import { gateDescendants, isLiveProcessGroup } from '../process/process-group-liveness.js';
import { isSameLiveProcess } from '../process/process-liveness.js';

type LeaseRow = { lease_id: string; capacity: number | null; launcher_pid: number; launcher_start_id: string | null; child_pid: number | null; child_start_id: string | null };
const RELEASE_LEASE_SQL = 'DELETE FROM custom_agent_leases WHERE lease_id = ?';

export class SqliteCustomAgentLeaseRepository implements CustomAgentLeaseRepository {
  constructor(private readonly _db: SqliteDatabaseAdapter, private readonly resource = 'agents',
    private readonly leaseDb: SqliteDatabaseAdapter = _db) {}

  async acquire(repositoryRoot: string, capacity: number, launcher: {pid: number; startId: string | null}): Promise<string | null> {
    try {
      await this._db.beginImmediateTransaction({ independent: true });
    } catch (error) {
      if (sqliteBusy(error)) { return null; }
      throw error;
    }
    try {
      const rows = await this._db.query<LeaseRow>('SELECT lease_id, capacity, launcher_pid, launcher_start_id, child_pid, child_start_id FROM custom_agent_leases WHERE resource = ?', [this.resource]);
      for (const row of rows) {
        const live = row.child_pid !== null ? isSameLiveProcess(row.child_pid, row.child_start_id) : isSameLiveProcess(row.launcher_pid, row.launcher_start_id);
        const verification = this.resource.startsWith('verification');
        const groups = verification
          ? await this._db.query<{ pid: number; start_id: string }>('SELECT pid, start_id FROM admission_process_groups WHERE lease_id = ?', [row.lease_id]) : [];
        const descendants = verification && !live ? gateDescendants(row.lease_id) : [];
        if (!live && descendants.length === 0 && !groups.some(group => isLiveProcessGroup(group.pid, group.start_id))) {
          await this._db.execute(RELEASE_LEASE_SQL, [row.lease_id]);
        }
      }
      const liveRows = await this._db.query<LeaseRow>('SELECT lease_id, capacity, launcher_pid, launcher_start_id, child_pid, child_start_id FROM custom_agent_leases WHERE resource = ?', [this.resource]);
      const finite = [capacity, ...liveRows.map(row => row.capacity).filter((value): value is number => value !== null)];
      if (liveRows.length >= Math.min(...finite)) {
        await this._db.rollbackTransaction();
        return null;
      }
      const leaseId = crypto.randomUUID();
      await this._db.execute('INSERT INTO custom_agent_leases (lease_id, repository_root, capacity, launcher_pid, launcher_start_id, created_at, resource) VALUES (?, ?, ?, ?, ?, ?, ?)', [leaseId, repositoryRoot, capacity, launcher.pid, launcher.startId, new Date().toISOString(), this.resource]);
      await this._db.commitTransaction();
      return leaseId;
    } catch (error) {
      await this._db.rollbackTransaction();
      if (sqliteBusy(error)) { return null; }
      throw error;
    }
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
