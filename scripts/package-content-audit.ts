// Package-content audit for the canonical ESM bundle (ADR 0044 §8, TASK-2285).
//
// The published tarball is the bundle payload plus release metadata: build/,
// package.json, LICENSE, README.md, NOTICES. It carries no
// unbundled source tree, no CommonJS dist/ output, no tests, and no operator
// state. TASK-2288 retired the transitional CommonJS dist/ tree entirely; the
// `dist/` prefix stays in the forbidden list so a reintroduced tree can never
// slip into a published tarball (see docs/npm-package-major-migration.md).
//
// The web shell ships its built assets, and the two intended board faces ship
// as packaged font subsets with their licence and coverage notices: the
// packaged host serves only what the tarball carries, so a lost subset or
// notice would silently fall back to the platform faces (ADR 0054, TASK-2773.11).

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';

const REQUIRED_PATHS = [
  'build/px.mjs',
  'build/px.mjs.map',
  'build/asset-manifest.json',
  'build/manifest.sha256',
  'build/package.json',
  'build/prompts/repair.md',
  'build/sbom.json',
  'build/web/index.html',
  'build/web/manifest.json',
  'package.json',
  'README.md',
  'LICENSE',
  'NOTICES',
];
// Runtime assets are staged under the bundle's own package root so they resolve
// from build/ in the checkout, in an npm install, and from the SEA payload.
const REQUIRED_PREFIXES = [
  'build/config/', 'build/migrations/', 'build/prompts/', 'build/templates/', 'build/web/assets/',
];
// Each intended family must reach the tarball as at least one woff2 subset, and
// the licence text plus the subset coverage record must travel with them.
const REQUIRED_FONT_FAMILIES = ['jetbrains-mono', 'barlow-condensed'];
const REQUIRED_FONT_NOTICES = [
  'build/web/fonts/FONTS.txt',
  'build/web/fonts/OFL-JetBrains-Mono.txt',
  'build/web/fonts/OFL-Barlow-Condensed.txt',
];
const FORBIDDEN_PATHS = new Set([
  'tsconfig.json', 'tsconfig.test.json', 'eslint.config.mjs',
  'workflow.config.json', 'AGENTS.md', 'CLAUDE.md',
]);
const FORBIDDEN_PREFIXES = [
  // The retired CommonJS tree and the source of authority never ship.
  'dist/', 'src/', 'test/', 'scripts/', 'node_modules/',
  // Repository-local material that is not part of the runtime payload.
  '.forgejo-local/', 'sessions/', 'graphify-out/', 'missions/', 'backlog/',
  'docs/', 'examples/', 'tools/', 'proofs/', 'forgejo/',
  // Package-root asset directories: superseded by their build/ staged copies.
  'config/', 'data/', 'prompts/', 'templates/',
  // The SEA payload ships via scripts/package-native-release.ts, not npm: it is a
  // ~100MB platform-specific executable that build/manifest.sha256 deliberately
  // does not cover (see the "build/sea is not ours" staging exclusion in
  // scripts/build-canonical-bundle.ts). TASK-2381.
  'build/sea/',
];

function violationsFor(files: string[]): string[] {
  const names = new Set(files);
  const violations: string[] = [];
  for (const required of REQUIRED_PATHS) {
    if (!names.has(required)) {violations.push(`missing required package file: ${required}`);}
  }
  for (const prefix of REQUIRED_PREFIXES) {
    if (!files.some(file => file.startsWith(prefix))) {violations.push(`missing required package asset directory: ${prefix}`);}
  }
  for (const family of REQUIRED_FONT_FAMILIES) {
    if (!files.some(file => file.startsWith(`build/web/fonts/${family}-`) && file.endsWith('.woff2'))) {
      violations.push(`missing required package font subset: build/web/fonts/${family}-*.woff2`);
    }
  }
  for (const notice of REQUIRED_FONT_NOTICES) {
    if (!names.has(notice)) {violations.push(`missing required package font notice: ${notice}`);}
  }
  for (const file of files) {
    if (FORBIDDEN_PATHS.has(file) || file.endsWith('.ts') || file.endsWith('.tsx') || file.endsWith('.d.ts')
      || FORBIDDEN_PREFIXES.some(prefix => file.startsWith(prefix))
      || /(^|\/)agents\.local\.json$/.test(file)) {
      violations.push(`forbidden package file: ${file}`);
    }
  }
  // Every published payload file lives under build/ except the four root
  // metadata files; anything else means the `files` allowlist has drifted.
  const rootAllowed = new Set(['package.json', 'README.md', 'LICENSE', 'NOTICES']);
  for (const file of files) {
    if (!file.startsWith('build/') && !rootAllowed.has(file)) {
      violations.push(`unexpected package file outside build/: ${file}`);
    }
  }
  if (!files.some(file => /^build\/.+\.mjs$/.test(file))) {violations.push('missing canonical ESM bundle');}
  if (!files.some(file => /^build\/.+\.mjs\.map$/.test(file))) {violations.push('missing canonical bundle source map');}
  return violations;
}

/**
 * Checksum gate: every published build/ file must be listed in
 * build/manifest.sha256 with a digest matching the file on disk.
 */
function checksumViolations(rootDir: string, files: string[]): string[] {
  const manifestPath = path.join(rootDir, 'build', 'manifest.sha256');
  if (!fs.existsSync(manifestPath)) {
    return ['missing checksum manifest: build/manifest.sha256'];
  }
  const recorded = new Map(
    fs.readFileSync(manifestPath, 'utf8').split('\n').filter(Boolean).map(line => {
      const [digest, ...rest] = line.split(/\s+/);
      return [rest.join(' '), digest];
    }),
  );
  const violations: string[] = [];
  for (const file of files) {
    if (!file.startsWith('build/') || file === 'build/manifest.sha256') { continue; }
    const relative = file.slice('build/'.length);
    const digest = recorded.get(relative);
    if (digest === undefined) {
      violations.push(`checksum manifest does not cover published file: ${file}`);
      continue;
    }
    const actual = crypto.createHash('sha256').update(fs.readFileSync(path.join(rootDir, file))).digest('hex');
    if (actual !== digest) {
      violations.push(`checksum mismatch for ${file}: manifest ${digest}, actual ${actual}`);
    }
  }
  return violations;
}

/**
 * `npm pack --json` runs the `prepack` build first, and that build's progress
 * output lands on the same stdout stream ahead of the JSON report. Parse from
 * the first line that opens the report array rather than from raw stdout.
 */
function parsePackReport(stdout: string): Array<{ files?: Array<{ path: string }> }> {
  const start = stdout.search(/^\[\s*$/m);
  const json = start === -1 ? stdout : stdout.slice(start);
  return JSON.parse(json);
}

function packageFiles(rootDir: string): string[] {
  const args = ['pack', '--dry-run', '--json'];
  if (process.env.PARALLIX_PREBUILT_PACK === '1') { args.push('--ignore-scripts'); }
  const result = spawnSync('npm', args, {
    cwd: rootDir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.status !== 0) {
    throw new Error(`npm pack --dry-run failed (exit ${result.status}): ${result.stderr || result.stdout}`);
  }
  const report = parsePackReport(result.stdout);
  const files = report[0] && Array.isArray(report[0].files) ? report[0].files.map(entry => entry.path) : null;
  if (!files) {throw new Error('npm pack --dry-run --json did not return a file list');}
  return files.sort();
}

function main(rootDir: string = process.cwd()): number {
  const files = packageFiles(rootDir);
  const violations = [...violationsFor(files), ...checksumViolations(rootDir, files)];
  if (violations.length > 0) {
    process.stderr.write(`Package-content audit failed:\n${violations.map(item => `- ${item}`).join('\n')}\n`);
    return 1;
  }
  process.stdout.write(`Package-content audit passed (ADR 0044 §8): ${files.length} files, checksums verified.\n`);
  return 0;
}

export { checksumViolations, main, packageFiles, parsePackReport, violationsFor };

if (process.argv[1] && path.basename(process.argv[1]).startsWith('package-content-audit')) {
  process.exitCode = main();
}
