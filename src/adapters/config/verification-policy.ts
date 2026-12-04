import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { parsePolicyArtifact } from '../../application/verification-policy/policy-artifact.js';
import type { PolicyLoadResult, VerificationPolicyConfiguration } from '../../application/ports/verification-policy.js';
import { runtimeAssetStore } from '../assets/runtime-assets.js';

let lastValidatedArtifact: string | undefined;

export function verificationPolicyConfig(rootDir: string, value: unknown): VerificationPolicyConfiguration {
  if (value === undefined) { return {}; }
  const config = value as { readonly artifact?: unknown } | null;
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new Error('verificationPolicy must be an object');
  }
  if (config.artifact === undefined) { return {}; }
  if (typeof config.artifact !== 'string' || !config.artifact.trim()) {
    throw new Error('verificationPolicy.artifact must be a non-blank path');
  }
  const { artifact } = config;
  const source = `verificationPolicy.artifact (${artifact})`;
  const input = readArtifact(source, () => readPolicyFile(path.resolve(rootDir, artifact)));
  // Configuration reads see replacements immediately. Only identical bytes
  // reuse validation, and no parsed policy or pin is shared between loaders.
  if (input !== lastValidatedArtifact) {
    parseArtifact(source, input);
    lastValidatedArtifact = input;
  }
  return { artifact };
}

/** Canonical JSON: recursively sorted object keys, array order preserved, UTF-8 without whitespace. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) { return `[${value.map(canonical).join(',')}]`; }
  if (value !== null && typeof value === 'object') {
    return `{${Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
      .map(([key, entry]) => `${JSON.stringify(key)}:${canonical(entry)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

const readPolicyFile = (file: string) => fs.readFileSync(file, 'utf8');

function readArtifact(source: string, read: () => string): string {
  try { return read(); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    const reason = code === 'ENOENT' ? 'missing' : 'unreadable';
    throw new Error(`${source} is ${reason}${code ? ` (${code})` : ''}`, { cause: error });
  }
}

type LoadedArtifact = Extract<PolicyLoadResult, { kind: 'artifact' }>;

function parseArtifact(source: string, input: string): LoadedArtifact {
  const parsed = parsePolicyArtifact(input);
  if (!parsed.ok) {
    throw new Error(`${source} is invalid: ${parsed.rejection.message} (${parsed.rejection.code})`);
  }
  let hash: string;
  try { hash = createHash('sha256').update(canonical(JSON.parse(input))).digest('hex'); }
  catch (error) {
    // The identity covers the whole document, including fields ignored by the parser.
    throw new Error(`${source} is invalid: artifact identity could not be computed`, { cause: error });
  }
  return { kind: 'artifact', hash, artifact: parsed.artifact };
}

export function createPolicyArtifactLoader(rootDir: string, config: VerificationPolicyConfiguration,
  read = readPolicyFile) {
  let pinned: LoadedArtifact | undefined;
  function load(): NonNullable<typeof pinned>;
  function load(expectedHash: string | undefined): NonNullable<typeof pinned> | { readonly kind: 'fixed'; readonly reason: 'hash-mismatch' };
  function load(expectedHash?: string): PolicyLoadResult {
    if (!pinned) {
      const { artifact } = config;
      const source = artifact
        ? `verificationPolicy.artifact (${artifact})`
        : 'shipped verification policy (config/verification-policy/time-policy.json)';
      const input = readArtifact(source, () => artifact
        ? read(path.resolve(rootDir, artifact))
        : runtimeAssetStore.readText('config/verification-policy/time-policy.json'));
      const candidate = parseArtifact(source, input);
      if (expectedHash !== undefined && candidate.hash !== expectedHash) { return { kind: 'fixed', reason: 'hash-mismatch' }; }
      pinned = candidate;
    }
    return expectedHash !== undefined && pinned.hash !== expectedHash ? { kind: 'fixed', reason: 'hash-mismatch' } : pinned;
  }
  return load;
}
