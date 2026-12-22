import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { spawnSync } from 'node:child_process';
import { integrationCandidate, runGit } from './e2e-lifecycle-fixture.js';
import type { RepositoryGate } from '../../src/adapters/config/repository-gates.js';
import { seedGit } from './git-repository.js';
import { corrected, integrationGoldens, original } from './integration-goldens.js';
import { scriptedWorkflow, type Scenario } from './workflow-scenario.js';

export function database<T>({ worker }: Scenario, read: (db: DatabaseSync) => T, writable = false) {
  const db = new DatabaseSync(path.join(worker.env.PARALLIX_TEST_DATABASE_HOME!, 'parallix.db'), { readOnly: !writable });
  try { return read(db); } finally { db.close(); }
}

function delivery(s: Scenario, slug: string) {
  return database(s, db => ({
    events: db.prepare("SELECT occurred_at, idempotency_key FROM board_lane_events WHERE mission_id=? AND to_status='done' AND trigger='integrate'").all(slug),
    measurements: db.prepare("SELECT COUNT(*) AS n FROM usage_statistics WHERE mission=? AND stage='default'").get(slug)?.n,
  }));
}

export type IntegrationJourney = ReturnType<typeof journey>;

export function integration(slug: 'task-42' | 'px-0001' | 'px-0101.01', script: keyof typeof integrationGoldens, exercise: (s: IntegrationJourney) => void | Promise<void>) {
  const calls = integrationGoldens[script];
  return scriptedWorkflow(script, calls, scenario => exercise(journey(scenario, slug)));
}

function journey(s: Scenario, slug: string) {
  const branch = 'mission/' + slug;
  const land = ['integrate', slug];
  const { repoRoot: root, px, postIntegrateHookLines } = s;
  const tree = s.worktreePath(slug);
  s.worker.env.PARALLIX_TEST_SCOPE_PROCESS_TABLE = '1';
  s.worker.env.PARALLIX_TEST_GIT_READ_ROOTS = JSON.stringify([root, tree]);
  s.worker.env.NODE_OPTIONS = '--v8-pool-size=1';
  const git = (...args: string[]) => runGit(root, args);
  const candidate = (...args: string[]) => runGit(tree, args);
  const head = () => git('rev-parse', 'HEAD');
  const status = () => {
    const state = JSON.parse(px(['status', slug, '--json']));
    assert.equal(state.slug, slug);
    return state;
  };
  function setGates(gates: readonly RepositoryGate[]) {
    const file = path.join(root, 'workflow.config.json');
    const config = JSON.parse(fs.readFileSync(file, 'utf8'));
    delete config.adapters.verification;
    config.adapters.gates.preIntegration = gates;
    fs.writeFileSync(file, JSON.stringify(config));
    s.worker.env.PARALLIX_TEST_LOCAL_GATES = JSON.stringify(gates.map(g => g.command));
  }
  function reviewed(proof: 'passed' | 'missing' = 'passed', suffix = '', payload: 'fix' | 'empty' = 'fix') {
    const base = git('branch', '--show-current');
    fs.writeFileSync(path.join(root, 'hello.sh'), (payload === 'empty' ? corrected : original) + suffix);
    if (slug === 'task-42') {
      const tasks = path.join(root, 'backlog/tasks');
      const file = path.join(tasks, fs.readdirSync(tasks)[0]);
      fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('status: backlog', 'status: review').replace('assignee: []', 'assignee: [custom]'));
    }
    seedGit(root, [
      ['add', '.'], ['commit', '-m', 'Introduce greeting'],
      ['config', 'branch.' + branch + '.parallixBase', base], ['worktree', 'add', '-b', branch, tree],
    ]);
    fs.writeFileSync(path.join(tree, 'hello.sh'), corrected + suffix);
    const commit = payload === 'empty' ? ['commit', '--allow-empty', '-qm', 'Verify existing greeting']
      : ['commit', '-qam', 'Correct greeting'];
    const tip = seedGit(tree, [commit, ['rev-parse', 'HEAD']]);
    recordReview(slug, tree, base, tip, proof);
    return tip;
  }
  function recordReview(id: string, checkout: string, base: string, tip: string, proof: string) {
    const setup = spawnSync(process.execPath, [integrationCandidate, id, base, head(), tip, proof], {
      cwd: checkout, env: s.worker.env, encoding: 'utf8', timeout: 10000,
    });
    if (setup.error) { throw setup.error; }
    assert.equal(setup.status, 0, setup.stdout + setup.stderr);
  }
  function reviewedPeer(id: string) {
    const peer = s.worktreePath(id);
    const ref = 'mission/' + id;
    seedGit(root, [['config', 'branch.' + ref + '.parallixBase', 'main'], ['worktree', 'add', '-b', ref, peer]]);
    fs.writeFileSync(path.join(peer, 'README.md'), 'Peer delivery\n');
    const tip = seedGit(peer, [['commit', '-qam', 'Update documentation'], ['rev-parse', 'HEAD']]);
    s.worker.env.PARALLIX_TEST_GIT_READ_ROOTS = JSON.stringify([root, tree, peer]);
    recordReview(id, peer, 'main', tip, 'passed');
    return peer;
  }
  function assertApproved(round = 1) {
    const { review, assignee } = status();
    assert.equal(assignee, 'custom');
    assert.equal(review.phase, 'approved');
    assert.equal(review.round, round);
    assert.equal(review.history.at(-1).reviewer, 'codex');
    assert.deepEqual(review.approvalCoverage, { kind: 'covers', round, approvedRevision: review.history.at(-1).decidedRevision });
    const tip = candidate('rev-parse', 'HEAD');
    assert.equal(candidate('diff', '--name-only', review.approvalCoverage.approvedRevision, tip, '--', '.', ':(exclude)backlog'), '');
    return tip;
  }
  function assertOpen(lane: string) {
    const state = status();
    assert.equal(state.missionStatus, lane);
    assert.equal(state.closedAt, null);
    assert.deepEqual(delivery(s, slug), { events: [], measurements: 0 });
    assert.deepEqual(postIntegrateHookLines(), []);
    assert.ok(fs.existsSync(tree));
    return state;
  }
  function assertSquash(parent: string, greeting = corrected) {
    const [commit, parents, ...message] = git('log', '-1', '--format=%H%n%P%n%B').split('\n');
    assert.equal(parents, parent);
    assert.ok(message.includes('Task: ' + slug));
    assert.equal(git('show', 'HEAD:hello.sh'), greeting.trim());
    assert.equal(JSON.parse(git('show', 'HEAD:package.json')).version, '1.0.1');
    return commit;
  }
  function assertClosed(commit: string, base = 'main', variant = 'variant-b', baseTip = commit) {
    assert.equal(git('rev-parse', base), baseTip);
    assert.equal(fs.existsSync(tree), false);
    assert.equal(git('branch', '--list', branch), '');
    const state = status();
    assert.equal(state.missionStatus, 'done');
    assert.ok(state.closedAt);
    const { events, measurements } = delivery(s, slug);
    assert.equal(events.length, 1);
    assert.equal(events[0].idempotency_key, 'integrate:' + slug + ':' + commit);
    assert.equal(events[0].occurred_at, new Date(git('show', '-s', '--format=%cI', commit)).toISOString());
    assert.equal(measurements, 1);
    assert.deepEqual(postIntegrateHookLines(), [
      `slug=${slug} base_worktree=${root} base_branch=${base} variant=${variant}`,
    ]);
    return state.closedAt;
  }
  return { ...s, root, tree, slug, branch, land, git, candidate, head, status, setGates, reviewed, reviewedPeer, assertApproved, assertOpen, assertSquash, assertClosed };
}
