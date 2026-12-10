import type { WorkflowOperationStore, WorkflowOperationRecord as WorkflowOperation } from '../../application/ports/workflow-operation.js';
import type { RepositoryId } from '../../domain/repository.js';
import type { SqliteDatabaseAdapter } from './database-adapter.js';
import { isWorkflowCommand } from '../../domain/workflow-operation.js';
import { SqliteExecutionActivityStore } from './execution-activity-store.js';

export interface WorkflowOperationHistoryRead {
  readonly operations: readonly WorkflowOperation[];
  readonly unreadableRowCount: number;
}

export function workflowOperationCollectionDefects(unreadableRowCount: number): readonly string[] {
  return unreadableRowCount === 0 ? []
    : [`${unreadableRowCount} unreadable workflow operation ${unreadableRowCount === 1 ? 'row' : 'rows'} excluded from FLOW statistics`];
}

/** A dedicated connection prevents unrelated services joining admission transactions. */
export class SqliteWorkflowOperationStore implements WorkflowOperationStore {
  private tail: Promise<unknown> = Promise.resolve();
  readonly activity: SqliteExecutionActivityStore;
  constructor(private readonly _db: SqliteDatabaseAdapter, private readonly _repository: RepositoryId) {
    this.activity = new SqliteExecutionActivityStore(_db, _repository);
  }
  readOnly<T>(work: () => Promise<T>): Promise<T> {
    const run = this.tail.then(work);
    this.tail = run.catch(() => {});
    return run;
  }
  transaction<T>(work: () => Promise<T>): Promise<T> {
    const run = this.tail.then(async () => {
      await this.beginWrite();
      try { const result = await work(); await this._db.commitTransaction(); return result; }
      catch (error) { await this._db.rollbackTransaction(); throw error; }
    });
    this.tail = run.catch(() => {});
    return run;
  }
  async get(id: string): Promise<WorkflowOperation | null> {
    return (await this.read('id = ?', [id]))[0] ?? null;
  }
  async byRequest(mission: string, key: string): Promise<WorkflowOperation | null> {
    return (await this.read('mission_id = ? AND request_key = ?', [mission, key]))[0] ?? null;
  }
  async current(mission: string): Promise<WorkflowOperation | null> {
    return (await this.read("mission_id = ? AND phase IN ('accepted','executing','stopping')", [mission]))[0] ?? null;
  }
  open(): Promise<readonly WorkflowOperation[]> {
    return this.read("phase IN ('accepted','executing','stopping')", []);
  }
  /** Historical operations retain their original repository and mission joins. */
  async all(): Promise<readonly WorkflowOperation[]> { return (await this.readHistorical()).operations; }
  async latest(mission: string): Promise<WorkflowOperation | null> {
    return (await this.read('mission_id = ? ORDER BY rowid DESC LIMIT 1', [mission]))[0] ?? null;
  }
  latestByMission(): Promise<readonly WorkflowOperation[]> {
    return this.read('rowid IN (SELECT MAX(rowid) FROM workflow_operations WHERE repository_id = ? GROUP BY mission_id)', [this._repository]);
  }
  async analyticsRevision(): Promise<string> {
    const rows = await this._db.query<{ row_count: unknown; newest_row: unknown; generations: unknown;
      newest_update: unknown; content_size: unknown }>(
      `SELECT COUNT(*) AS row_count, COALESCE(MAX(rowid), 0) AS newest_row,
              COALESCE(SUM(generation), 0) AS generations,
              COALESCE(MAX(CASE WHEN json_valid(record_json) THEN json_extract(record_json, '$.updatedAt') ELSE '' END), '') AS newest_update,
              COALESCE(SUM(LENGTH(record_json)), 0) AS content_size
       FROM workflow_operations WHERE repository_id = ?`, [this._repository]);
    const row = rows[0];
    return [row?.row_count ?? 0, row?.newest_row ?? 0, row?.generations ?? 0,
      row?.newest_update ?? '', row?.content_size ?? 0].join(':');
  }
  async insert(operation: WorkflowOperation): Promise<void> {
    await this._db.execute('INSERT INTO workflow_operations (id, repository_id, mission_id, request_key, generation, phase, record_json) VALUES (?,?,?,?,?,?,?)',
      [operation.id, this._repository, operation.missionId, operation.requestKey, operation.generation, operation.phase, writeOperation(operation)]);
  }
  async replace(operation: WorkflowOperation, generation: number): Promise<void> {
    const changed = await this._db.execute('UPDATE workflow_operations SET generation = ?, phase = ?, record_json = ? WHERE id = ? AND repository_id = ? AND generation = ?',
      [operation.generation, operation.phase, writeOperation(operation), operation.id, this._repository, generation]);
    if (changed !== 1) { throw new Error('Workflow ownership changed'); }
  }
  private async beginWrite(): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      try { await this._db.beginImmediateTransaction(); return; }
      catch (error) {
        if (attempt >= 200 || (Number((error as { errcode?: number }).errcode) & 0xff) !== 5) { throw error; }
        // Yield instead of blocking the HTTP loop in SQLite's busy handler.
        await new Promise(resolve => setTimeout(resolve, 10));
      }
    }
  }
  private async read(where: string, parameters: readonly string[]): Promise<WorkflowOperation[]> {
    const rows = await this._db.query<{ record_json: string }>(`SELECT record_json FROM workflow_operations WHERE repository_id = ? AND ${where}`, [this._repository, ...parameters]);
    return rows.map(row => readOperation(row.record_json, this._repository));
  }
  /** Analytics retain the readable measured subset and disclose every excluded row. */
  async readHistorical(): Promise<WorkflowOperationHistoryRead> {
    const rows = await this._db.query<{ record_json: string }>(
      'SELECT record_json FROM workflow_operations WHERE repository_id = ? ORDER BY rowid', [this._repository]);
    const operations: WorkflowOperation[] = [];
    let unreadableRowCount = 0;
    for (const row of rows) {
      try { operations.push(readOperation(row.record_json, this._repository)); }
      catch { unreadableRowCount++; }
    }
    return { operations, unreadableRowCount };
  }
}

/** Storage identity is checked; unavailable optional progress remains an observation gap. */
function readOperation(json: string, repository: RepositoryId): WorkflowOperation {
  const parsed = JSON.parse(json) as StoredWorkflowOperation;
  const phases = ['accepted', 'executing', 'stopping', 'completed', 'blocked', 'interrupted', 'stopped'];
  const raw = normalizeSettledLegacyOperation(parsed);
  if (!raw || raw.repositoryId !== repository || !validIdentityFields(raw)
    || !Number.isSafeInteger(raw.generation) || raw.generation < 0 || !phases.includes(raw.phase) || !isWorkflowCommand(raw.command)) {
    throw new Error('Invalid stored workflow identity or lifecycle');
  }
  if (raw.owner && (!Number.isSafeInteger(raw.owner.pid) || raw.owner.pid < 1 || typeof raw.owner.identity !== 'string' || !raw.owner.identity.trim())) {
    throw new Error('Invalid stored workflow owner identity');
  }
  const { [STORED_AGENT_PREFERENCE]: preferredAgent, ...operation } = raw as WorkflowOperation & StoredAgentPreference;
  return preferredAgent === undefined ? operation : { ...operation, preferredAgent };
}

// An admitted operation may be written and resumed by different CLI versions.
const STORED_AGENT_PREFERENCE = 'pinnedAgent';
type StoredAgentPreference = { readonly [STORED_AGENT_PREFERENCE]?: boolean };
type StoredWorkflowOperation = Omit<WorkflowOperation, 'command' | 'preferredAgent'>
  & StoredAgentPreference & { readonly command: string };

function writeOperation({ preferredAgent, ...operation }: WorkflowOperation): string {
  return JSON.stringify({ ...operation, [STORED_AGENT_PREFERENCE]: preferredAgent });
}

function normalizeSettledLegacyOperation(parsed: StoredWorkflowOperation): WorkflowOperation {
  // 0042 established this exact semantic successor, but an older executable
  // could still publish a settled handoff after that one-time migration ran.
  // Keep rolling-upgrade history readable without accepting a retired command
  // as live workflow ownership or weakening validation for any other value.
  return parsed?.command === 'handoff:record' && ['completed', 'blocked', 'interrupted', 'stopped'].includes(parsed.phase)
    ? { ...parsed, command: 'review:submit' }
    : parsed as WorkflowOperation;
}

function validIdentityFields(operation: WorkflowOperation): boolean {
  return [operation.id, operation.missionId, operation.requestKey].every(value => typeof value === 'string' && value.trim());
}
