import { configureAgents } from './active-scenario.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { handoffsRead, readIntegrationGateResult, runGit } from './e2e-lifecycle-fixture.js';
import { adhoc, child, handoffs, task } from './handoffs-goldens.js';
import { seedRefinedMission } from './active-refined.js';
import { author } from './workflow-goldens.js';
import { scriptedWorkflow, type Scenario } from './workflow-scenario.js';

export const active = (slug = task) => ['active', slug, '--implementer', 'custom', '--reviewer', 'codex'];
export const head = (root: string) => runGit(root, ['rev-parse', 'HEAD']);
export const draft = (s: Scenario, slug = task) => s.px(['draft', slug, '--agent', 'custom']);

type Exercise = (s: Scenario) => void | Promise<void>;

export function handoffWorkflow(name: keyof typeof handoffs, exercise: Exercise, localGates?: string[]) {
  return scriptedWorkflow(name, handoffs[name], s => {
    s.worker.env.PARALLIX_TEST_SCOPE_PROCESS_TABLE = '1';
    s.worker.env.PARALLIX_TEST_GIT_READ_ROOTS = JSON.stringify([
      s.repoRoot, s.worktreePath(task), s.worktreePath(child), s.worktreePath(adhoc),
    ]);
    return exercise(s);
  }, { reusableVerification: !localGates, localGates, timeoutMs: 30000 });
}

export function handoff(name: Exclude<keyof typeof handoffs, 'feature' | 'exhausted'>, exercise: Exercise, gate?: string) {
  return handoffWorkflow(name, async s => {
    if (name === 'reviewerQuota') { configureAgents(s.repoRoot, ['custom'], ['codex', 'custom', 'claude']); }
    if (name === 'repairQuota') { configureAgents(s.repoRoot, ['custom', 'codex'], ['codex', 'claude']); }
    if (gate) {
      const file = path.join(s.repoRoot, 'workflow.config.json');
      const config = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (name === 'mixedAnswers') {
        config.adapters.gates.preHandoff = [{ key: 'pause', order: 1, command: gate }];
      } else {
        config.adapters.gates.preIntegration[0].command = gate;
      }
      fs.writeFileSync(file, JSON.stringify(config));
      runGit(s.repoRoot, ['commit', '-am', 'Configure repository check']);
    }
    // Only skip intake when the first boundary under test comes after refinement.
    if (name === 'backlog' || name === 'wave' || name === 'unavailable') { draft(s); }
    else { await seedRefinedMission(s, task, author); }
    await exercise(s);
  }, gate ? [gate] : undefined);
}

// Only use this fresh reader for stored fields. Exercise px status for
// live coverage, recovery guidance and the operator's next action.
export function storedHandoff(s: Scenario, slug = task) {
  return JSON.parse(execFileSync(process.execPath, ['--v8-pool-size=1', handoffsRead, slug], {
    cwd: s.repoRoot, env: s.worker.env, encoding: 'utf8', timeout: 10000, stdio: 'pipe',
  }));
}

export function status(s: Scenario, slug = task) {
  const snapshot = JSON.parse(s.px(['status', slug, '--json']));
  assert.equal(snapshot.slug, slug);
  return snapshot;
}

// Backlog transitions can advance HEAD after a decision. Compare the actual
// receipt and verdict, then verify the payload at both revisions.
export function approved(s: Scenario, round: number, contents: string, slug = task, reviewer = 'codex', implementer = 'custom') {
  const snapshot = status(s, slug);
  const review = snapshot.review;
  assert.equal(snapshot.missionStatus, 'review');
  assert.equal(review.phase, 'approved');
  assert.equal(review.disposition, 'APPROVED');
  assert.equal(review.round, round);
  assert.equal(review.history.length, round);
  const decision = review.history.at(-1);
  assert.equal(decision.reviewer, reviewer);
  assert.equal(decision.implementer, implementer);
  assert.equal(decision.disposition, 'APPROVED');
  const root = s.worktreePath(slug);
  const receipt = readIntegrationGateResult(root);
  assert.equal(receipt?.status, 'passed');
  assert.ok(receipt.gateRunId);
  assert.equal(receipt.revision, decision.decidedRevision);
  assert.deepEqual(review.approvalCoverage, { kind: 'covers', round, approvedRevision: receipt.revision });
  for (const rev of [receipt.revision, 'HEAD']) {
    assert.equal(runGit(root, ['show', rev + ':hello.sh']), contents.trim());
  }
  return snapshot;
}

export function land(s: Scenario, contents: string, slug = task) {
  const before = head(s.repoRoot);
  const output = s.px(['integrate', slug]);
  assert.equal(runGit(s.repoRoot, ['rev-parse', 'HEAD^']), before);
  assert.equal(runGit(s.repoRoot, ['show', 'HEAD:hello.sh']), contents.trim());
  assert.equal(s.postIntegrateHookLines().length, 1);
  assert.equal(fs.existsSync(s.worktreePath(slug)), false);
  const done = storedHandoff(s, slug);
  assert.equal(done.missionStatus, 'done');
  assert.ok(done.closedAt);
  return { done, output };
}
