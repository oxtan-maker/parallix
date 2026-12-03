import type { MissionId } from '../../domain/mission.js';
import type { RepositoryId } from '../../domain/repository.js';
import type { SessionMarker, SessionRole } from '../../domain/session.js';

export interface SessionMarkerEntry extends SessionMarker {
  readonly repositoryId: RepositoryId;
  readonly updatedAt: string;
}

export type SessionMarkerWrite = SessionMarker;

export interface SessionMarkerRepository {
  findByMissionAndRole(_missionId: MissionId, _role: SessionRole): Promise<SessionMarkerEntry | undefined>;
  save(_entry: SessionMarkerWrite): Promise<void>;
  deleteByMissionAndRole(_missionId: MissionId, _role: SessionRole): Promise<void>;
  findAll(): Promise<readonly SessionMarkerEntry[]>;
  clear(): Promise<void>;
}
