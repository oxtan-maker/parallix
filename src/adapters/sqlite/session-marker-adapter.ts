import { authorizeMissionWrite } from '../../application/ports/mission-write-authorization.js';
import type { AgentFamily } from '../../domain/agents.js';
import type { MissionId } from '../../domain/mission.js';
import type { RepositoryId } from '../../domain/repository.js';
import type { SessionMarker, SessionRole, SessionRouteKey } from '../../domain/session.js';
import { shouldResume } from '../../domain/session.js';
import type { SessionMarkerPort } from '../../application/domain-ports.js';
import type { SqliteDatabaseAdapter } from './database-adapter.js';
import { SqliteSessionMarkerRepository } from './session-marker-repository.js';

/**
 * Concrete `SessionMarkerPort` backed by the SQLite `session_markers` table.
 *
 * Bridges the domain `SessionMarker` type to `SessionMarkerEntry` in the
 * adapter layer. Uses `SqliteSessionMarkerRepository` for all storage
 * operations.
 *
 * Authority: `database-owned-domain-state` (ADR 0053).
 */
export class SqliteSessionMarkerAdapter implements SessionMarkerPort {
  private repo: SqliteSessionMarkerRepository;

  constructor(db: SqliteDatabaseAdapter, repositoryId: RepositoryId) {
    this.repo = new SqliteSessionMarkerRepository(db, repositoryId);
  }

  async find(missionId: MissionId, role: SessionRole): Promise<SessionMarker | null> {
    const entry = await this.repo.findByMissionAndRole(missionId, role);
    if (entry === undefined) {
      return null;
    }
    return {
      missionId: entry.missionId,
      role: entry.role,
      agent: entry.agent,
      lastLaunched: entry.lastLaunched,
      sessionId: entry.sessionId,
      ...(entry.routeKey ? { routeKey: entry.routeKey } : {}),
    };
  }

  async save(marker: SessionMarker): Promise<void> {
    await authorizeMissionWrite(marker.missionId);
    await this.repo.save(marker);
  }

  async delete(missionId: MissionId, role: SessionRole): Promise<void> {
    await authorizeMissionWrite(missionId);
    await this.repo.deleteByMissionAndRole(missionId, role);
  }

  async findResumable(missionId: MissionId, role: SessionRole, agent: AgentFamily, routeKey?: SessionRouteKey): Promise<SessionMarker | null> {
    const marker = await this.find(missionId, role);
    return shouldResume(marker, missionId, role, agent, routeKey) ? marker : null;
  }
}
