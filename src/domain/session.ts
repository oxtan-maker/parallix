// Session / resume marker value object.
//
// A marker records the launch identity for a (mission, role) so a
// relaunch can resume a compatible session. ADR 0053 makes the operator
// database authoritative; production callers use the checked application port,
// while legacy worktree files are explicit one-way import input only.

import type { AgentFamily } from './agents.js';
import type { MissionId } from './mission.js';

/** Roles distinguished by the checked session-marker repository. */
export type SessionRole = 'execute' | 'draft' | 'review';

/**
 * Semantic context policy for a launcher invocation.
 *
 * `resume` uses the normal checked session-marker authority.  A
 * `fresh-ephemeral` launch deliberately receives no prior marker and records
 * none, preserving the normal marker for a later ordinary launch.
 */
export type SessionLaunchPolicy = 'resume' | 'fresh-ephemeral';

export function sessionRole(value: string): SessionRole {
  if (value === 'execute' || value === 'draft' || value === 'review') {
    return value;
  }
  throw new Error(`Invalid session role: ${JSON.stringify(value)}`);
}

/** A fingerprint of the selected route beneath the agent family. */
export type SessionRouteKey = string & { readonly __brand: 'SessionRouteKey' };

export function sessionRouteKey(value: string): SessionRouteKey {
  if (!/^[0-9a-f]{64}$/.test(value)) {
    throw new Error('Invalid session route key: expected a SHA-256 digest');
  }
  return value as SessionRouteKey;
}

export interface SessionMarker {
  readonly missionId: MissionId;
  readonly role: SessionRole;
  readonly agent: AgentFamily;
  readonly lastLaunched: string;
  readonly sessionId: string | null;
  /** Absent on family-only launches and legacy markers. */
  readonly routeKey?: SessionRouteKey;
}

export function shouldResume(
  marker: SessionMarker | null,
  missionId: MissionId,
  role: SessionRole,
  agent: AgentFamily,
  routeKey?: SessionRouteKey,
): boolean {
  if (marker === null || marker.missionId !== missionId || marker.role !== role || marker.agent !== agent) {
    return false;
  }
  if (!routeKey) { return !marker.routeKey; }
  return Boolean(marker.sessionId?.trim()) && marker.routeKey === routeKey;
}
