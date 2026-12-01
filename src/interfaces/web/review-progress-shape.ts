import { assertClassifierReviewSource } from '../../domain/classifier-review.js';
import { isPlainObject, checkEnum, checkFiniteNumber, checkKeys, checkNullableFiniteNumber, checkNullableString, checkOptString, checkString, checkStringArray } from './transport-validation-primitives.js';

const MODES = ['two-independent', 'one-independent', 'same-agent'] as const;
const STATES = ['queued', 'running', 'waiting', 'completed', 'failed'] as const;
const OUTCOMES = ['approved', 'changes-requested', 'unknown'] as const;
const PROGRESS_KEYS = ['round', 'revision', 'mode', 'selected', 'independentAvailable', 'requiredApprovals',
  'unavailable', 'degradedReason', 'reviewers', 'blockers', 'nextAction'];

function checkUnavailable(value: unknown, path: string, problems: string[]): void {
  if (!Array.isArray(value)) { problems.push(`${path} must be an array`); return; }
  value.forEach((entry, index) => {
    const entryPath = `${path}[${index}]`;
    if (!isPlainObject(entry)) { problems.push(`${entryPath} must be an object`); return; }
    checkKeys(entry, ['family', 'reason'], ['family', 'reason'], entryPath, problems);
    checkString(entry, 'family', entryPath, problems);
    checkString(entry, 'reason', entryPath, problems);
  });
}

function checkReviewer(value: unknown, path: string, problems: string[]): void {
  if (!isPlainObject(value)) { problems.push(`${path} must be an object`); return; }
  checkKeys(value, ['reviewer', 'reviewerLabel', 'runId', 'runLabel', 'state', 'outcome', 'status', 'blocker'],
    ['reviewer', 'reviewerLabel', 'runId', 'runLabel', 'state', 'outcome', 'status', 'blocker'], path, problems);
  checkString(value, 'reviewer', path, problems);
  checkString(value, 'reviewerLabel', path, problems);
  checkNullableString(value, 'runId', path, problems);
  checkString(value, 'runLabel', path, problems);
  checkEnum(value, 'state', STATES, path, problems);
  if (value.outcome !== null) { checkEnum(value, 'outcome', OUTCOMES, path, problems); }
  checkNullableFiniteNumber(value, 'status', path, problems);
  checkNullableString(value, 'blocker', path, problems);
}

function checkClassifierContribution(value: unknown, path: string, problems: string[]): void {
  if (!isPlainObject(value)) { problems.push(`${path} must be an object`); return; }
  const keys = ['source', 'decidedAt', 'replacedReviewer'];
  checkKeys(value, [...keys, 'invalidated'], keys, path, problems);
  checkString(value, 'decidedAt', path, problems);
  checkString(value, 'replacedReviewer', path, problems);
  if (value.invalidated !== undefined) { checkEnum(value, 'invalidated', ['success-criteria-changed'], path, problems); }
  const source = value.source;
  const sourcePath = `${path}.source`;
  if (!isPlainObject(source)) { problems.push(`${sourcePath} must be an object`); return; }
  checkString(source, 'packetHash', sourcePath, problems);
  checkString(source, 'priorRevision', sourcePath, problems);
  checkString(source, 'candidateRevision', sourcePath, problems);
  checkOptString(source, 'responseRevision', sourcePath, problems);
  try { assertClassifierReviewSource(source); }
  catch { problems.push(`${sourcePath} must contain valid classifier review provenance`); }
}

export function checkReviewProgress(value: unknown, path: string, problems: string[]): void {
  if (value === null) { return; }
  if (!isPlainObject(value)) { problems.push(`${path} must be an object or null`); return; }
  checkKeys(value, [...PROGRESS_KEYS, 'classifierContribution'], PROGRESS_KEYS, path, problems);
  checkFiniteNumber(value, 'round', path, problems);
  checkString(value, 'revision', path, problems);
  checkEnum(value, 'mode', MODES, path, problems);
  checkStringArray(value, 'selected', path, problems);
  checkFiniteNumber(value, 'independentAvailable', path, problems);
  checkFiniteNumber(value, 'requiredApprovals', path, problems);
  checkUnavailable(value.unavailable, `${path}.unavailable`, problems);
  checkNullableString(value, 'degradedReason', path, problems);
  if (value.classifierContribution !== undefined) {
    checkClassifierContribution(value.classifierContribution, `${path}.classifierContribution`, problems);
  }
  if (!Array.isArray(value.reviewers)) { problems.push(`${path}.reviewers must be an array`); }
  else { value.reviewers.forEach((entry, index) => checkReviewer(entry, `${path}.reviewers[${index}]`, problems)); }
  checkStringArray(value, 'blockers', path, problems);
  checkString(value, 'nextAction', path, problems);
}
