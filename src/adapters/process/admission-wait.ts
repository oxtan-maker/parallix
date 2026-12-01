import { spawnSync, type SpawnSyncOptions, type SpawnSyncReturns } from 'node:child_process';
import { setTimeout as timerPause } from 'node:timers/promises';
import * as owner from '../../application/admission-wait.js';
export type { AdmissionWaitPolicy, AdmissionWaitState, AdmissionWaitOptions, AdmissionWaitResult, AdmissionPause } from '../../application/admission-wait.js';
export { admissionDelayMs } from '../../application/admission-wait.js';

/** Adapter effects only; polling and accounting have one application owner. */
export function waitForAdmission<T>(probe: Parameters<typeof owner.waitForAdmission<T>>[0], policy: owner.AdmissionWaitPolicy, options: owner.AdmissionWaitOptions = {}) {
  return owner.waitForAdmission(probe, policy, { ...options, pause: options.pause ?? ((ms, signal) => timerPause(ms, undefined, { signal })) });
}
export function waitForAdmissionSync<T>(probe: Parameters<typeof owner.waitForAdmissionSync<T>>[0], policy: owner.AdmissionWaitPolicy, options: Parameters<typeof owner.waitForAdmissionSync<T>>[2] = {}) {
  return owner.waitForAdmissionSync(probe, policy, { ...options, pause: options.pause ?? pauseSynchronously });
}
/** Pause effect, injectable so the cancellation contract stays unit-testable without a signalled subprocess (px-0068.03). */
export type SyncPauseSpawn = (_command: string, _args: string[], _options: SpawnSyncOptions) => SpawnSyncReturns<string | Buffer>;
export function pauseSynchronously(ms: number, spawn: SyncPauseSpawn = (command, args, options) => spawnSync(command, args, options)): void {
  const result = spawn('sleep', [String(ms / 1000)], { stdio: 'ignore' });
  if (result.error) { throw result.error; }
  if (result.signal === 'SIGINT' || result.signal === 'SIGTERM') {
    throw Object.assign(new Error(`Admission interrupted by ${result.signal}; resource and operation state preserved`), { name: 'AbortError' });
  }
  if (result.signal) { throw new Error(`Admission pause failed (signal ${result.signal})`); }
  if (result.status !== 0) { throw new Error(`Admission pause failed (${result.status})`); }
}
