import type { ParallixConfiguration } from "../../application/ports/configuration.js";
import { DEFAULT_CONFIGURATION } from "../../application/ports/configuration.js";
/**
 * Review Adapter
 *
 * This module is the only review-facing provider boundary. Review code calls
 * this adapter instead of importing Forgejo or product-config directly.
 */

import { resolveReviewAdapter, isForgejoReviewEnabled, resolveReviewArtifactDir } from '../config/product-config.js';
import * as forgejo from '../forgejo/forgejo.js';
import type { HttpRequestFn } from '../forgejo/forgejo-auth.js';
import { publishGateRunReport, publishRepairSummary } from '../forgejo/forgejo-gate-report.js';
import type { ForgejoAsyncApiCall } from '../forgejo/forgejo-types.js';
import type { GateRunReportPublisher } from '../../application/ports/gate-run-report.js';
import type { MissionStore } from '../../application/domain-ports.js';
import type { MissionId } from '../../domain/mission.js';
import { missionBranchName } from '../filesystem/mission-utils.js';
import { PARALLIX_FORGEJO_USER } from './setup-review-repository.js';

const NOOP_PR_STATUS = Object.freeze({
  exists: false,
  raw: 'Forgejo PR: skipped (review provider is not forgejo).',
});

export function getReviewProvider(rootDir = process.cwd()): string | null {
  return resolveReviewAdapter(rootDir).provider || null;
}

export function isEnabled(rootDir = process.cwd()): boolean {
  return isForgejoReviewEnabled(rootDir);
}

export function isProviderEnabled(rootDir = process.cwd()): boolean {
  return isEnabled(rootDir);
}

export function isNoop(rootDir = process.cwd()): boolean {
  const provider = getReviewProvider(rootDir);
  return provider === null || provider === 'none';
}

export function isForgejoProvider(rootDir = process.cwd()): boolean {
  return isEnabled(rootDir);
}

/** @param {string} [rootDir] */
export function resolveArtifactDir(rootDir = process.cwd()): string {
  return resolveReviewArtifactDir(rootDir);
}

/**
 * @param {string} rootDir
 * @param {Function} liveFn
 * @param {*} noopValue
 * @returns {*}
 */
function withForgejo<T, N>(rootDir: string, liveFn: () => T, noopValue: N): T | N {
  return isEnabled(rootDir) ? liveFn() : noopValue;
}

/**
 * @param {string} branch
 * @param {string} [rootDir]
 * @param {{[key: string]: any}} [options]
 * @returns {*}
 */
export function getPrStatus(branch: string, rootDir = process.cwd(), options: Parameters<typeof forgejo.getPrStatus>[2] = {}) {
  return withForgejo(rootDir, () => forgejo.getPrStatus(branch, rootDir, options), NOOP_PR_STATUS);
}

/**
 * @param {string} user
 * @param {{rootDir?: string}} [options]
 * @returns {string|null}
 */
export function readToken(user: string, options: { rootDir?: string; configuration?: ParallixConfiguration } = {}): string | null {
  const rootDir = options.rootDir || process.cwd();
  return isEnabled(rootDir) ? forgejo.readToken(user, rootDir, options.configuration) : null;
}

/**
 * @param {number} prNumber
 * @param {string} reviewerUser
 * @param {string} sinceIso
 * @param {string} token
 * @param {{rootDir?: string, [key: string]: any}} [options]
 * @returns {Promise<*|null>}
 */
export async function getLatestReviewForPr(prNumber: number, reviewerUser: string, sinceIso: string, token: string, options: Parameters<typeof forgejo.getLatestReviewForPr>[4] = {}) {
  if (!token) {return null;}
  return withForgejo(options.rootDir || process.cwd(), () => forgejo.getLatestReviewForPr(prNumber, reviewerUser, sinceIso, token, options), null);
}

export function dismissProviderApproval(branch: string, decidedAt: string, reason: string, options: Parameters<typeof forgejo.dismissApproval>[4] = {}) {
  const rootDir = options.rootDir || process.cwd();
  if (!isProviderEnabled(rootDir)) { throw new Error('review provider is disabled'); }
  const forgejoUser = options.forgejoUser || PARALLIX_FORGEJO_USER;
  const token = readToken(forgejoUser, { rootDir, configuration: options.configuration });
  if (!token) { throw new Error('review provider token is unavailable'); }
  const result = forgejo.dismissApproval(branch, token, decidedAt, reason, { ...options, rootDir, forgejoUser });
  if (!result?.ok) { throw new Error(result?.error || 'review provider is unreachable'); }
}

/**
 * @param {number} prNumber
 * @param {string} implementerUser
 * @param {string} sinceIso
 * @param {string} token
 * @param {{rootDir?: string, [key: string]: any}} [options]
 * @returns {Promise<*|null>}
 */
export async function getLatestDispositionForPr(prNumber: number, implementerUser: string, sinceIso: string, token: string, options: Parameters<typeof forgejo.getLatestDispositionForPr>[4] = {}) {
  if (!token) {return null;}
  return withForgejo(options.rootDir || process.cwd(), () => forgejo.getLatestDispositionForPr(prNumber, implementerUser, sinceIso, token, options), null);
}

/**
 * @param {string} branch
 * @param {string} token
 * @param {string} body
 * @param {{rootDir?: string, [key: string]: any}} [options]
 * @returns {*}
 */
export function postComment(branch: string, token: string, body: string, options: Parameters<typeof forgejo.postComment>[3] = {}) {
  return withForgejo(options.rootDir || process.cwd(), () => forgejo.postComment(branch, token, body, options), { ok: true as const, skipped: true, reason: 'review-provider-disabled' });
}

/**
 * @param {string} branch
 * @param {string} token
 * @param {string} outcome
 * @param {string} summary
 * @param {{rootDir?: string, [key: string]: any}} [options]
 * @returns {*}
 */
export function postReview(branch: string, token: string, outcome: string, summary: string, options: Parameters<typeof forgejo.postReview>[4] = {}) {
  return withForgejo(options.rootDir || process.cwd(), () => forgejo.postReview(branch, token, outcome, summary, options), { ok: true as const, skipped: true, reason: 'review-provider-disabled' });
}

/**
 * @param {string} branch
 * @param {string} user
 * @param {string} token
 * @param {{rootDir?: string, [key: string]: any}} [options]
 * @returns {*}
 */
export function createPr(branch: string, user: string, token: string, options: Parameters<typeof forgejo.createPr>[3] = {}) {
  return withForgejo(options.rootDir || process.cwd(), () => forgejo.createPr(branch, user, token, options), { ok: true, skipped: true, url: null });
}

/**
 * @param {string} [url]
 * @param {{rootDir?: string, [key: string]: any}} [options]
 * @returns {*}
 */
export function forgejoAvailable(url: string | undefined = undefined, options: { rootDir?: string; request?: HttpRequestFn; timeout?: number; configuration?: ParallixConfiguration; [key: string]: unknown } = {}) {
  return withForgejo(options.rootDir || process.cwd(), () => forgejo.forgejoAvailable(url, options), false);
}

/**
 * @param {string} [url]
 * @param {{rootDir?: string, [key: string]: any}} [options]
 * @returns {*}
 */
export function providerAvailable(url: string | undefined = undefined, options: Parameters<typeof forgejo.forgejoAvailable>[1] & { rootDir?: string } = {}) {
  return forgejoAvailable(url, options);
}

/**
 * @param {string} branch
 * @param {string} token
 * @param {{rootDir?: string, [key: string]: any}} [options]
 * @returns {Promise<*>}
 */
export async function getComments(branch: string, token: string, options: { rootDir?: string; [key: string]: unknown } = {}) {
  return withForgejo(options.rootDir || process.cwd(), () => forgejo.getComments(branch, token, options), []);
}

/**
 * @param {string} branch
 * @param {string} token
 * @param {string} user
 * @param {{rootDir?: string, [key: string]: any}} [options]
 * @returns {*}
 */
export function closePr(branch: string, token: string, _user: string, options: Parameters<typeof forgejo.postComment>[3] = {}) {
  return withForgejo(options.rootDir || process.cwd(), () => forgejo.closePr(branch, token), { ok: true as const, skipped: true, reason: 'review-provider-disabled' });
}

/** @param {string} explicitUser */
export function resolveForgejoUser(explicitUser: string, configuration: ParallixConfiguration = DEFAULT_CONFIGURATION): string | null {
  return explicitUser || configuration.forgejo.user || null;
}

/** @param {string} explicitUser */
export function resolveReviewUser(explicitUser: string, configuration: ParallixConfiguration = DEFAULT_CONFIGURATION): string | null {
  return resolveForgejoUser(explicitUser, configuration);
}

/**
 * @param {string} branch
 * @param {string} token
 * @param {{rootDir?: string, [key: string]: any}} [options]
 * @returns {*|null}
 */
export function getPrAuthor(branch: string, token: string, options: Parameters<typeof forgejo.getPrAuthor>[2] = {}) {
  return withForgejo(options.rootDir || process.cwd(), () => forgejo.getPrAuthor(branch, token, options), null);
}

export async function getLatestDispositionEvidenceForPr(prNumber: number, implementerUser: string, sinceIso: string, token: string, options: Parameters<typeof forgejo.getLatestDispositionEvidenceForPr>[4] = {}) {
  if (!token) { return null; }
  return withForgejo(options.rootDir || process.cwd(), () => forgejo.getLatestDispositionEvidenceForPr(prNumber, implementerUser, sinceIso, token, options), null);
}

/** Publishes gate-run reports on the mission's Forgejo pull request; a disabled provider or missing token publishes nothing. */
export function createGateRunReportPublisher(configuration?: ParallixConfiguration, apiCall?: ForgejoAsyncApiCall,
  store?: MissionStore): GateRunReportPublisher {
  return { publish: async (root, report) => {
    const token = readToken(PARALLIX_FORGEJO_USER, { rootDir: root, configuration });
    if (!token) { return; }
    const options = { branch: missionBranchName(report.missionId, root), token, rootDir: root, configuration, apiCall };
    const result = await publishGateRunReport(report, options);
    if (store) { await publishRepairSummary(options, () => store.load(report.missionId)); }
    if (!result.ok) { throw new Error(result.error ?? 'gate result publication failed'); }
  } };
}

export async function refreshMissionRepairSummary(id: MissionId, store: MissionStore, rootDir: string,
  configuration: ParallixConfiguration): Promise<void> {
  const token = readToken(PARALLIX_FORGEJO_USER, { rootDir, configuration });
  if (!token) { return; }
  await publishRepairSummary({ branch: missionBranchName(id, rootDir), token, rootDir, configuration }, () => store.load(id));
}
