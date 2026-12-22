import { AsyncLocalStorage } from 'node:async_hooks';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { ImplementerAnswer } from '../../application/ports/review-round.js';
import { authorizeMissionWrite } from '../../application/ports/mission-write-authorization.js';
import { deleteArtifactFile, normalizeDisposition, readArtifactFile, reviewArtifactPath, writeArtifactFile } from './review-artifact-files.js';

export interface ImplementerResolutionOutput {
  items: readonly ImplementerAnswer[];
  evidence: readonly string[];
  blockedReason?: string | null;
  disposition: string;
  resultingRevision?: string;
}

export interface SubmittedResolution {
  actor: string;
  revision: string;
  output: ImplementerResolutionOutput;
  expectedVersion?: number;
}

const activeResponse = new AsyncLocalStorage<{ slug: string; worktree: string; id: string }>();

/** In-process launchers use the same binding as subprocesses, without changing the host environment. */
export function withSelectedReviewResponse<T>(slug: string, worktree: string, id: string | undefined, launch: () => T): T {
  return id ? activeResponse.run({ slug, worktree: resolve(worktree), id }, launch) : launch();
}

export function inProcessResponseId(slug: string, worktree: string): string | undefined {
  const active = activeResponse.getStore();
  if (active?.slug === slug && active.worktree === resolve(worktree)) { return active.id; }
  return undefined;
}

function responsePath(slug: string, id: string, worktree: string): string {
  if (!/^[\da-f-]{36}$/.test(id)) { throw new Error('Invalid review response identity'); }
  return reviewArtifactPath(slug, `response-${id}.json`, join(worktree, '.workflow', 'review-responses'));
}

export async function submitSelectedResolution(slug: string, worktree: string, id: string, submission: SubmittedResolution) {
  await authorizeMissionWrite(slug);
  writeArtifactFile(responsePath(slug, id, worktree), JSON.stringify(submission));
  return { consumed: true, ok: true, pending: true };
}

export function readSelectedResolution(slug: string, worktree: string, id: string,
  read = readArtifactFile, remove = deleteArtifactFile): SubmittedResolution | { diagnostic: string } | null {
  const file = responsePath(slug, id, worktree);
  const raw = read(file);
  if (!raw) { return null; }
  remove(file);
  let response: SubmittedResolution;
  try { response = JSON.parse(raw) as SubmittedResolution; }
  catch { return { diagnostic: 'The submitted review response could not be read.' }; }
  const output = response?.output;
  const disposition = output && normalizeDisposition(output.disposition);
  if (!disposition || !isResolutionOutput(output)) {
    return { diagnostic: 'The submitted review response is incomplete.' };
  }
  return { ...response, output: { ...output, disposition } };
}

/** Inspect the pending submission without consuming it. An unreadable file is ambiguous. */
export function inspectSelectedResolution(slug: string, worktree: string, id: string) {
  return readSelectedResolution(slug, worktree, id, file => {
    try { return readFileSync(file, 'utf8') || 'empty response'; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') { return null; }
      throw error;
    }
  }, () => {});
}

function isResolutionOutput(output: ImplementerResolutionOutput): boolean {
  return Array.isArray(output.items) && Array.isArray(output.evidence)
    && output.evidence.every(line => typeof line === 'string')
    && output.items.every(item => item && typeof item.findingId === 'string'
      && (item.answer === undefined || typeof item.answer === 'string')
      && ['fixed', 'pushed_back', 'parked'].includes(item.kind));
}
