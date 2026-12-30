import { AsyncLocalStorage } from 'node:async_hooks';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { isArtifactInfraFailure, type ImplementerAnswer, type ImplementerArtifactFacts } from '../../application/ports/review-round.js';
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
  return reviewArtifactPath(slug, `response-${id}.json`, responseDirectory(worktree));
}

function responseDirectory(worktree: string): string {
  return join(worktree, '.workflow', 'review-responses');
}

/** The newest unsettled submission by this actor whose response ID has the given prefix. */
export function pendingSelectedResponse(slug: string, worktree: string, actor: string, idPrefix: string): string | null {
  const directory = responseDirectory(worktree);
  const start = `${slug}-response-`;
  return submissionFiles(directory)
    .filter(name => name.startsWith(start + idPrefix) && name.endsWith('.json'))
    .map(name => ({ id: name.slice(start.length, -'.json'.length), modified: statSync(join(directory, name)).mtimeMs }))
    .sort((left, right) => right.modified - left.modified)
    .find(({ id }) => {
      const submitted = inspectSelectedResolution(slug, worktree, id);
      return submitted && 'actor' in submitted && submitted.actor === actor;
    })?.id ?? null;
}

function submissionFiles(directory: string): string[] {
  try { return readdirSync(directory); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') { return []; }
    throw error;
  }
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

/** Settle the selected submission. It stays available when storage fails, so a later resume can record it. */
export async function consumeSelectedSubmission(slug: string, worktree: string, id: string,
  read: typeof readArtifactFile | undefined, remove: typeof deleteArtifactFile | undefined,
  reconcile: (submission: SubmittedResolution | { diagnostic: string }) => Promise<ImplementerArtifactFacts>): Promise<ImplementerArtifactFacts> {
  const submitted = readSelectedResolution(slug, worktree, id, read, () => {});
  if (!submitted) { return { consumed: false }; }
  const result = await reconcile(submitted);
  if (!isArtifactInfraFailure(result.failureReason)) { (remove ?? deleteArtifactFile)(responsePath(slug, id, worktree)); }
  return result;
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
