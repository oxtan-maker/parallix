/**
 * test-tier-selection.ts — pure suite selection.
 *
 * The runner, the layout check and the regression tests all consume this one
 * membership authority instead of re-deriving it from globs. The physical
 * path declares a suite's level: `test/e2e/` suites run only where
 * test/lib/test-categories.ts registers them, and `test/repository/` suites
 * are the repository rules.
 */
import fs from 'node:fs';
import path from 'node:path';
import { LIVE_E2E_TESTS, WORKFLOW_E2E_TESTS } from './test-categories.js';

/** The physical test levels, as directories below `test/`. */
export const LEVEL_ROOTS = ['e2e', 'repository'] as const;
export type TestLevel = typeof LEVEL_ROOTS[number];

/** A runnable suite: the extensions node --test receives from the planner. */
export const RUNNABLE_SUITE = /\.test\.(?:ts|js)$/;

export interface SuiteSelection {
  /** Scripted journeys that `npm test` runs together under one CPU budget. */
  workflow: string[];
  /** Live-agent suites with their own commands. */
  live: string[];
  /** Repository rules and packaging, script and runner guards. */
  repository: string[];
}

/**
 * Recursively discover runnable suites below the level roots. Returns sorted,
 * POSIX, test-root-relative identities such as `e2e/lifecycle/draft-intake.test.ts`,
 * never basenames. Pure directory listing: no test module is imported.
 */
export function discoverSuites(testRoot: string): string[] {
  const found: string[] = [];
  function walk(relativeDir: string): void {
    for (const entry of fs.readdirSync(path.join(testRoot, relativeDir), { withFileTypes: true })) {
      const relative = `${relativeDir}/${entry.name}`;
      if (entry.isDirectory()) { walk(relative); }
      else if (entry.isFile() && RUNNABLE_SUITE.test(entry.name)) { found.push(relative); }
    }
  }
  for (const level of LEVEL_ROOTS) {
    if (fs.existsSync(path.join(testRoot, level))) { walk(level); }
  }
  return found.sort();
}

/** The level a test-root-relative suite path declares, or null outside the roots. */
export function levelOf(suite: string): TestLevel | null {
  const first = suite.split('/')[0];
  return (LEVEL_ROOTS as readonly string[]).includes(first) ? first as TestLevel : null;
}

/** Absolute suite path to its test-root-relative POSIX identity. */
export function suiteIdentity(testRoot: string, file: string): string {
  return path.relative(testRoot, path.resolve(testRoot, file)).split(path.sep).join('/');
}

/** The lists selection reads; tests substitute synthetic registries. */
export interface SuiteRegistry {
  readonly workflow: readonly string[];
  readonly live: readonly string[];
}

export const SUITE_REGISTRY: SuiteRegistry = { workflow: WORKFLOW_E2E_TESTS, live: LIVE_E2E_TESTS };

/** Select each group's files as absolute paths. Pure: no spawns, no content reads. */
export function selectSuites(executionRoot: string, registry: SuiteRegistry = SUITE_REGISTRY): SuiteSelection {
  const testRoot = path.join(executionRoot, 'test');
  const suites = discoverSuites(testRoot);
  const absolute = (files: string[]) => files.map(file => path.join(testRoot, ...file.split('/')));
  return {
    workflow: absolute(suites.filter(file => levelOf(file) === 'e2e' && registry.workflow.includes(file))),
    live: absolute(suites.filter(file => levelOf(file) === 'e2e' && registry.live.includes(file))),
    repository: absolute(suites.filter(file => levelOf(file) === 'repository')),
  };
}
