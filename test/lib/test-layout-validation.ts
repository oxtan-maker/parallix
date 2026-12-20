/**
 * test-layout-validation.ts — fail-closed test layout and registration check.
 *
 * Paths declare what a suite is: `test/e2e/` holds scripted journeys and live
 * agent runs, `test/repository/` holds repository rules and packaging, script
 * and runner guards. test/lib/test-categories.ts names which e2e suites run
 * where. This module checks the tree and the registry agree, so a misplaced,
 * unregistered or renamed suite fails loudly instead of vanishing from a run.
 * `validateTestLayout` is pure; `assertValidTestLayout` gathers its input from
 * a checkout and is called by test/run-default-tests.ts and by
 * `./scripts/verify-local.sh static-analysis`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { LIVE_E2E_TESTS, WORKFLOW_E2E_TESTS } from './test-categories.js';
import { LEVEL_ROOTS, RUNNABLE_SUITE, levelOf } from './test-tier-selection.js';

/** Anything a test runner would plausibly treat as a suite. */
const TEST_LIKE = /\.(?:test|spec)\.[cm]?[jt]sx?$/;
/** Non-runnable support files a suite may keep beside it inside a level root. */
const SUPPORT_FILE = /\.(?:cases|fixture)\.ts$/;
/** test/ root entries that are runner infrastructure, not suites. */
const TEST_ROOT_FILES = /^(?:bootstrap-[a-z0-9-]+|run-[a-z0-9-]+)\.ts$/;
const TEST_SUPPORT_DIRECTORIES = ['lib', 'helpers', 'fixtures'];

/**
 * Intentional fixture test programs: test-named files that are inputs of a
 * tool, never repository suites. Each entry is a directory prefix plus why.
 */
export const FIXTURE_TEST_PROGRAMS: ReadonlyArray<{ readonly prefix: string; readonly reason: string }> = [
  {
    prefix: 'tools/coverage-comparison/bundle-attribution-probe/test/',
    reason: 'ADR 0062 bundle attribution probe; run.sh executes it against its own src/ copy',
  },
];

/** Directories never scanned: dependencies, VCS data, and generated output. */
const SKIPPED_DIRECTORIES = new Set(['node_modules', 'build', 'coverage', 'tmp', 'graphify-out', 'dist']);

export interface LayoutRegistry {
  readonly workflow: readonly string[];
  readonly live: readonly string[];
}

export interface LayoutInput {
  /** Every repository file, as POSIX repository-relative paths. */
  readonly repoFiles: readonly string[];
  readonly registry: LayoutRegistry;
  /** Suites with a per-case CPU limit (test-root-relative). */
  readonly cpuBudgetFiles: readonly string[];
}

function validatePlacement(input: LayoutInput, errors: string[]): void {
  for (const file of input.repoFiles) {
    const name = path.posix.basename(file);
    if (!file.startsWith('test/')) {
      if (TEST_LIKE.test(name) && !FIXTURE_TEST_PROGRAMS.some(program => file.startsWith(program.prefix))) {
        errors.push(`${file}: test source outside test/{${LEVEL_ROOTS.join(',')}}/; move it below a level root`);
      }
      continue;
    }
    const [top, ...rest] = file.slice('test/'.length).split('/');
    if (rest.length === 0) {
      if (!TEST_ROOT_FILES.test(top)) { errors.push(`${file}: unexpected file in test/; suites belong below a level root, support code in test/lib, test/helpers, or test/fixtures`); }
      continue;
    }
    if (TEST_SUPPORT_DIRECTORIES.includes(top)) {
      if (TEST_LIKE.test(name)) { errors.push(`${file}: runnable test source inside support directory test/${top}/`); }
      continue;
    }
    if (!(LEVEL_ROOTS as readonly string[]).includes(top)) {
      errors.push(`${file}: test/${top}/ is not an approved level root (${LEVEL_ROOTS.join(', ')})`);
    } else if (!RUNNABLE_SUITE.test(name) && !SUPPORT_FILE.test(name)) {
      errors.push(`${file}: level roots hold *.test.ts suites and *.cases.ts/*.fixture.ts support only`);
    }
  }
}

function validateRegistrations(input: LayoutInput, suites: readonly string[], errors: string[]): void {
  const known = new Set(suites);
  const lists: Array<[string, readonly string[]]> = [
    ['WORKFLOW_E2E_TESTS', input.registry.workflow],
    ['LIVE_E2E_TESTS', input.registry.live],
  ];
  const owners = new Map<string, string>();
  for (const [list, entries] of lists) {
    for (const entry of entries) {
      if (path.posix.normalize(entry) !== entry || entry.startsWith('/') || entry.includes('\\')) {
        errors.push(`${list}: ${entry} is not a normalized test-root-relative path`);
      } else if (!known.has(entry)) {
        errors.push(`${list}: ${entry} matches no discovered suite`);
      } else if (levelOf(entry) !== 'e2e') {
        errors.push(`${list}: ${entry} must live below test/e2e/`);
      }
      const previous = owners.get(entry);
      if (previous) { errors.push(`${entry}: registered ${previous === list ? 'twice' : `in both ${previous} and ${list}`}`); }
      owners.set(entry, list);
    }
  }
  for (const suite of suites) {
    if (levelOf(suite) === 'e2e' && !owners.has(suite)) {
      errors.push(`${suite}: unregistered e2e suite; register it in WORKFLOW_E2E_TESTS or LIVE_E2E_TESTS`);
    }
  }
  for (const [list, entries] of lists) {
    if (entries.length === 0) { errors.push(`${list}: required population is empty`); }
  }
  if (!suites.some(suite => levelOf(suite) === 'repository')) { errors.push('repository: required population is empty'); }
}

function validatePolicies(input: LayoutInput, errors: string[]): void {
  const registered = new Set([...input.registry.workflow, ...input.registry.live]);
  for (const entry of new Set(input.cpuBudgetFiles)) {
    if (!registered.has(entry)) { errors.push(`test-cpu-budgets.json: ${entry} is not a registered e2e suite`); }
  }
}

/** Every layout, registration, and policy violation, in a stable order. */
export function validateTestLayout(input: LayoutInput): string[] {
  const errors: string[] = [];
  validatePlacement(input, errors);
  const suites = input.repoFiles
    .filter(file => file.startsWith('test/') && RUNNABLE_SUITE.test(file))
    .map(file => file.slice('test/'.length))
    .filter(suite => levelOf(suite) !== null && suite.split('/').length > 1)
    .sort();
  validateRegistrations(input, suites, errors);
  validatePolicies(input, errors);
  return errors;
}

/** List repository files without spawning Git, skipping generated and dot directories. */
export function listRepositoryFiles(root: string): string[] {
  const files: string[] = [];
  function walk(relativeDir: string): void {
    for (const entry of fs.readdirSync(path.join(root, relativeDir), { withFileTypes: true })) {
      if (entry.name.startsWith('.')) { continue; }
      const relative = relativeDir ? `${relativeDir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRECTORIES.has(entry.name)) { walk(relative); }
      } else if (entry.isFile()) {
        files.push(relative);
      }
    }
  }
  walk('');
  return files.sort();
}

/** Gather the checkout's layout input from its registries and tree. */
export function collectLayoutInput(root: string): LayoutInput {
  const budgets = JSON.parse(fs.readFileSync(path.join(root, 'test/lib/test-cpu-budgets.json'), 'utf8')) as {
    cases: { plain: Record<string, number> };
  };
  return {
    repoFiles: listRepositoryFiles(root),
    registry: { workflow: WORKFLOW_E2E_TESTS, live: LIVE_E2E_TESTS },
    cpuBudgetFiles: Object.keys(budgets.cases.plain),
  };
}

export function assertValidTestLayout(root: string): void {
  const errors = validateTestLayout(collectLayoutInput(root));
  if (errors.length > 0) {
    throw new Error(`test layout validation failed (${errors.length}):\n  ${errors.join('\n  ')}`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  const root = path.resolve(process.argv[2] || path.join(import.meta.dirname, '..', '..'));
  try {
    assertValidTestLayout(root);
    console.log('PASS: test layout and registrations are consistent');
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
