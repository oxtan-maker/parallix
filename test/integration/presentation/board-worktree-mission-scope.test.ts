import type { SQLInputValue } from 'node:sqlite';
import { SqliteDatabaseAdapter } from '../../../src/adapters/sqlite/database-adapter.js';
import { missionVersion as fixtureVersion } from '../../../src/application/domain-ports.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { composeBoardProjection } from '../../../src/composition/board-projection.js';
import { SqliteMissionStore } from '../../../src/adapters/sqlite/mission-store.js';
import type { MissionStore } from '../../../src/application/domain-ports.js';
import type { Mission, MissionId, MissionStatus } from '../../../src/domain/mission.js';
import { missionId } from '../../../src/domain/mission.js';
import { repositoryId } from '../../../src/domain/repository.js';
import { changeRevision } from '../../../src/domain/review.js';
import { approvedReview } from '../../fixtures/mission-builders.js';
import { syntheticPolicyArtifactV2, v2State } from '../../unit/application/verification-policy/policy-artifact.fixture.js';
import { VERIFICATION_MEASUREMENT_EVENT, type VerificationMeasurement } from '../../../src/application/ports/verification-observation.js';
import { movementPin } from '../../../src/adapters/git/rebase-completion-recorder.js';

const repository = repositoryId('task-2438-repository');
const foreignRepository = repositoryId('task-2438-foreign');
const observedAt = '2026-11-02T00:00:00.000Z';
const verificationAttempt: VerificationMeasurement = {
  id: 'board-attempt', repositoryId: repository, missionId: 'task-2438-active', operationId: null,
  revision: 'recorded-revision', batchId: 'board-batch', gate: 'check', command: 'check', phase: 'integration', after: [],
  requestedAt: observedAt, startedAt: observedAt, finishedAt: observedAt, result: 'passed',
  failureReason: null, exitCode: 0, wallMs: 0, cpu: null, profile: null,
};

function mission(id: string, status: MissionStatus, repositoryId = repository, title = id): Mission {
  return {
    id: missionId(id), repositoryId, title, labels: [], assignee: null,
    checkpoints: [], review: null, netEngineeringLines: null, status, closedAt: null,
  };
}

const persisted = [
  mission('task-2438-active', 'active', repository, 'Recorded active title'),
  mission('task-2438-review', 'review'),
  mission('task-2438-integration', 'integration'),
  mission('task-2438-archived', 'active'),
  mission('task-2438-sibling', 'active', repository, 'Recorded sibling title'),
  mission('task-2438-done', 'done'),
  mission('task-2438-foreign', 'active', foreignRepository),
];
let requestedRepository: { value: typeof repository | null } = { value: null };

const store: MissionStore = {
  async load(id: MissionId) {
    const found = persisted.find((candidate) => candidate.id === id);
    return found ? { kind: 'found' as const, mission: found, version: fixtureVersion(1) } : { kind: 'missing' as const };
  },
  async save() { return fixtureVersion(1); },
  async loadByRepository(id) {
    requestedRepository.value = id;
    return persisted.filter((candidate) => candidate.repositoryId === id);
  },
};

// Hermetic doubles: the board must build without spawning the shimmed git
// CLI, launcher probes, or the OS process scan (each ~50-100 ms per call).
const gitDouble: NonNullable<NonNullable<Parameters<typeof composeBoardProjection>[0]>["gitFn"]> = () => ({ status: 0, stdout: '', stderr: '' });

function board(rootDir: string, overrides: Partial<Pick<Parameters<typeof composeBoardProjection>[0], 'missionStore' | 'gitFn'>> = {}) {
  // Keep the real policy loading path with a small artifact for the repository-scope cases.
  fs.writeFileSync(path.join(rootDir, 'policy.json'), JSON.stringify(syntheticPolicyArtifactV2([v2State(7)])));
  fs.writeFileSync(path.join(rootDir, 'workflow.config.json'), JSON.stringify({ verificationPolicy: { artifact: 'policy.json' } }));
  return composeBoardProjection({
    rootDir,
    missionStore: store,
    repositoryId: repository,
    blocklistRepo: { async findAll() { return []; }, async findByAgent() { return undefined; }, async save() { throw new Error('Unexpected block save'); }, async deleteByAgent() { throw new Error('Unexpected block delete'); }, async clear() { throw new Error('Unexpected block clear'); } },
    historyRepo: { async findAll() { return [{ eventType: VERIFICATION_MEASUREMENT_EVENT, eventData: JSON.stringify(verificationAttempt), createdAt: observedAt }]; }, async findByType() { return []; }, async append() { throw new Error('Unexpected history append'); }, async clear() { throw new Error('Unexpected history clear'); } },
    laneEventRepo: { async findAll() { return []; }, async findByMissionId() { return []; }, async findByRepositoryId() { return []; }, async append() { throw new Error('Unexpected lane append'); }, async clear() { throw new Error('Unexpected lane clear'); } },
    usageRepo: { async findAll() { return []; }, async findWhere() { return []; } },
    knownAgentFamilies: [],
    launcherProbe: () => ({ available: true, detail: null }),
    readAgentConfig: () => null,
    detectRunningSessions: () => null,
    providerExecution: { observe: () => ({ observedAt: new Date().toISOString(), complete: true, invocations: [], limitations: [] }) },
    gitFn: gitDouble,
    ...overrides,
  });
}

test('board refresh reuses immutable review Git reads and checks lineage in the linked checkout (TASK-2879)', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'board-review-identity-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const checkout = path.join(root, 'linked');
  const lineageDirectory = path.join(checkout, '.git', 'parallix');
  fs.mkdirSync(lineageDirectory, { recursive: true });
  const id = missionId('task-reviewed');
  const branch = `mission/${id}`;
  const judged = changeRevision('a'.repeat(40));
  const landed = 'b'.repeat(40);
  const base = 'c'.repeat(40);
  const before = 'd'.repeat(40);
  const resolved = 'e'.repeat(40);
  const completions = path.join(lineageDirectory, 'rebase-completions.jsonl');
  const branchReflog = path.join(checkout, '.git', 'logs', 'refs', 'heads', branch);
  fs.mkdirSync(path.dirname(branchReflog), { recursive: true });
  let movements = 0;
  const recordMovement = (from: string, to: string, subject: string) => {
    const row = `${from} ${to} Fixture <fixture@example.invalid> 1700000000 +0000\t${subject}`;
    fs.appendFileSync(branchReflog, `${row}\n`);
    return movementPin(row, ++movements);
  };
  const recordCompletion = (from: string, to: string) => {
    const movement = recordMovement(from, to, 'rebase (finish)');
    fs.appendFileSync(completions, JSON.stringify({ from, to, branch, mappings: [[from, to]], movement }) + '\n');
  };
  recordMovement(judged, before, 'commit: Backlog bookkeeping');
  recordCompletion(before, landed);
  let head = landed;
  const review = approvedReview(id);
  const [round] = review.rounds;
  assert.equal(round.decision?.kind, 'approved');
  const stored: Mission = { ...mission(id, 'integration'), review: { ...review, rounds: [
    { ...round, subject: { ...round.subject, revision: judged }, decision: { ...round.decision, revision: judged } },
  ] } };
  const calls: string[][] = [];
  const gitFn: typeof gitDouble = (args, options) => {
    calls.push(args);
    const command = args[2];
    if (command === 'worktree') { return { status: 0, stderr: '', stdout: `worktree ${checkout}\nbranch refs/heads/${branch}\n` }; }
    if (command === 'for-each-ref') { return { status: 0, stderr: '', stdout: `${head} refs/heads/${branch}\n${base} refs/heads/main\n` }; }
    if (command === 'rev-parse' && args[3] === '--verify') {
      return { status: 0, stderr: '', stdout: args.at(-1)!.replace(/\^\{commit\}$/, '') };
    }
    if (command === 'symbolic-ref') { return { status: 0, stderr: '', stdout: branch }; }
    if (command === 'rev-parse' && args[3] === '--absolute-git-dir') { return { status: 0, stderr: '', stdout: path.join(checkout, '.git') }; }
    if (command === 'rev-parse' && args[3] === '--git-path') { return { status: 0, stderr: '', stdout: path.relative(checkout, branchReflog) }; }
    if (command === 'merge-base' && args[3] === '--is-ancestor') { return { status: 1, stderr: '', stdout: '' }; }
    if (command === 'merge-base') { return { status: 0, stderr: '', stdout: base }; }
    if (command === 'diff' && args[3] === '--name-only') {
      return { status: 0, stderr: '', stdout: args.includes(before) ? 'backlog/tasks/task-reviewed.md\0' : 'feature.txt\0' };
    }
    if (command === 'diff' && args[3] === '--binary') { return { status: 0, stderr: '', stdout: args.includes(resolved) ? 'resolved' : 'original' }; }
    if (command === 'patch-id' && options && 'input' in options) {
      return { status: 0, stderr: '', stdout: String(options.input) };
    }
    return { status: 0, stderr: '', stdout: '' };
  };
  const { builder } = board(root, { gitFn, missionStore: { ...store,
    load: async () => ({ kind: 'found', mission: stored, version: fixtureVersion(1) }),
    loadByRepository: async () => [stored],
  } });
  assert.equal((await builder.buildMissionCard(id))?.approvalCoverage?.kind, 'covers');
  assert.ok(calls.some(args => args[2] === 'patch-id'));
  calls.length = 0;
  assert.equal((await builder.buildMissionCard(id))?.approvalCoverage?.kind, 'covers');
  assert.deepEqual(calls.filter(args => ['merge-base', 'diff', 'patch-id', 'log', 'rev-list', 'symbolic-ref'].includes(args[2])
    || (args[2] === 'rev-parse' && args[3] === '--absolute-git-dir')), []);
  assert.deepEqual(calls.filter(args => args[2] === 'for-each-ref').map(args => args[1]), [root]);

  head = resolved;
  assert.equal((await builder.buildMissionCard(id))?.approvalCoverage?.kind, 'stale');
  calls.length = 0;
  recordCompletion(landed, resolved);
  assert.equal((await builder.buildMissionCard(id))?.approvalCoverage?.kind, 'covers');
  assert.ok(calls.some(args => args[1] === checkout && args[2] === 'symbolic-ref'));
  assert.ok(calls.some(args => args[1] === checkout && args[2] === 'diff' && args[3] === '--name-only'));
  assert.ok(calls.some(args => args[1] === checkout && args[2] === 'rev-list' && args[3] === '--no-walk'));
});

function writeTask(root: string, directory: string, id: string, status: string, title = id): void {
  const file = path.join(root, 'backlog', directory, `${id}.md`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `---\nid: ${id}\ntitle: ${title}\nstatus: ${status}\n---\n`, 'utf8');
}

function writeCatalog(root: string, statuses: readonly string[]): void {
  writeTask(root, 'tasks', 'task-2438-backlog', 'backlog', 'Backlog Markdown title');
  writeTask(root, 'tasks', 'task-2438-active', statuses[0], 'Active Markdown title');
  writeTask(root, 'tasks', 'task-2438-review', statuses[1]);
  writeTask(root, 'tasks', 'task-2438-integration', statuses[2]);
  writeTask(root, 'archive/tasks', 'task-2438-archived', 'active');
}

function projectedLanes(projection: Awaited<ReturnType<ReturnType<typeof board>['builder']['build']>>): Map<string, string> {
  return new Map(
    projection.stages.flatMap((stage) => stage.cards.map((card) => [card.id, card.lane])),
  );
}

function expectedLanes(): Map<string, string> {
  return new Map([
    ['task-2438-backlog', 'backlog'],
    ['task-2438-active', 'active'],
    ['task-2438-review', 'review'],
    ['task-2438-integration', 'integration'],
    ['task-2438-sibling', 'active'],
    ['task-2438-archived', 'active'],
    ['task-2438-done', 'done'],
  ]);
}

test('task-2438 board reads persisted repository missions from a sibling worktree', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'task-2438-'));
  try {
    writeCatalog(root, ['backlog', 'refined', 'active']);
    writeTask(root, 'tasks', 'task-2438-sibling', 'active', 'Sibling Markdown title');
    const projection = await board(root).builder.build({ settleHistoricalAnalytics: true });

    assert.deepEqual(projection.metrics.verification?.attempts.map(attempt => attempt.id), ['board-attempt']);
    assert.equal(projection.metrics.verification?.executionMs, 0);
    assert.equal(projection.metrics.verification?.cpuUs, null);
    assert.deepEqual(projectedLanes(projection), expectedLanes());
    const titles = new Map(projection.stages.flatMap((stage) => stage.cards.map((card) => [card.id, card.title])));
    assert.equal(titles.get(missionId('task-2438-active')), 'Recorded active title');
    assert.equal(titles.get(missionId('task-2438-sibling')), 'Recorded sibling title');
    assert.equal(titles.get(missionId('task-2438-backlog')), 'Backlog Markdown title');
    assert.equal(requestedRepository.value, repository);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('task-2438 board reads persisted repository missions from the primary worktree', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'task-2438-'));
  try {
    writeCatalog(root, ['refined', 'review', 'ready-for-integration']);
    // Legacy checkpoint files must never replace or supply recorded evidence.
    const checkpoint = path.join(root, 'missions/task-2438-active/CP-1.md');
    fs.mkdirSync(path.dirname(checkpoint), { recursive: true });
    fs.writeFileSync(checkpoint, '# CP-1: stale file evidence\n');
    const firstBoard = board(root);
    const projection = await firstBoard.builder.build({ settleHistoricalAnalytics: true });
    // Metrics must use the board's supplied repository identity and history,
    // even when the worktree has no Git metadata or operator database.
    assert.deepEqual(projection.metrics.verification?.attempts.map(attempt => attempt.id), ['board-attempt']);
    assert.equal(projection.metrics.verification?.executionMs, 0);
    assert.equal(projection.metrics.verification?.cpuUs, null);
    const lanes = projectedLanes(projection);

    assert.deepEqual(lanes, expectedLanes());
    assert.equal(lanes.has(missionId('task-2438-done')), true);
    const titles = new Map(projection.stages.flatMap((stage) => stage.cards.map((card) => [card.id, card.title])));
    // Saved planning fields are authoritative even when a worktree has stale intake.
    assert.equal(titles.get(missionId('task-2438-active')), 'Recorded active title');
    assert.equal(titles.get(missionId('task-2438-sibling')), 'Recorded sibling title');
    assert.equal(titles.get(missionId('task-2438-backlog')), 'Backlog Markdown title');
    assert.equal((await firstBoard.missionQuery.detail(missionId('task-2438-backlog')))?.id, missionId('task-2438-backlog'));
    const active = await firstBoard.missionQuery.detail(missionId('task-2438-active'));
    assert.deepEqual(active?.checkpoints, []);
    assert.equal(requestedRepository.value, repository);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('task-2438 mission store scopes board reads to the repository', async () => {
  const calls: (readonly SQLInputValue[] | undefined)[] = [];
  const database = new SqliteDatabaseAdapter();
  test.mock.method(database, 'query', async (_sql: string, params?: readonly SQLInputValue[]) => { calls.push(params); return []; });
  const store = new SqliteMissionStore(database);

  assert.deepEqual(await store.loadByRepository(repository), []);
  assert.deepEqual(calls, [[repository]]);
});
