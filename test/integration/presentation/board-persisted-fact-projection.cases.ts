import { startReview, applyReviewerCommand, ConfiguredReviewerEligibility, changeRevision } from '../../../src/domain/review.js';
/**
 * task-2343 reproduction: board projections report `unavailable` for facts the
 * mission lifecycle has already produced.
 *
 * The test composes the production board composition over the persisted
 * Mission store authority (px-0088.06): recorded Mission aggregates carry the
 * lifecycle and checkpoint evidence, and the Backlog catalog contributes only
 * uningested inputs. No Forgejo access, no agent launch, no `git` invocation,
 * no new port and no new table.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { agentFamily } from '../../../src/domain/agents.js';
import { composeBoardProjection } from '../../../src/composition/board-projection.js';
import { missionVersion, type MissionStore } from '../../../src/application/domain-ports.js';
import { missionId } from '../../../src/domain/mission.js';
import { repositoryId } from '../../../src/domain/repository.js';
import type { Mission } from '../../../src/domain/mission.js';
import type { BoardProjection } from '../../../src/application/projections/board.js';
import type { BoardLaneEventEntry, BoardLaneEventRepository, OperationalHistoryEntry, OperationalHistoryRepository } from '../../../src/application/ports/operation-history.js';
import type { UsageRecord, UsageRepository } from '../../../src/application/ports/mission-measurements.js';
import type { DeclaredGateEvidence, GateEvidenceReader, IntegrationGateEvidence, MissionGateEvidence } from '../../../src/application/ports/gate-evidence.js';
import { createHash } from 'node:crypto';
import { loadWebAssets } from '../../../src/adapters/web/asset-store.js';
import { createWebHost, WEB_SNAPSHOT_PATH, type WebAssets } from '../../../src/interfaces/web/host.js';
import { mkdtemp as registeredMkdtemp } from '../../helpers/temp-dir.js';
import { emptyBoardRepositories } from '../../helpers/empty-board-repositories.js';

const SLUG = 'task-2343';
const MISSION = missionId(SLUG);

// ---------------------------------------------------------------------------
// In-memory doubles for the existing ports
// ---------------------------------------------------------------------------

class MemoryLaneEventRepo implements BoardLaneEventRepository {
  readonly entries: BoardLaneEventEntry[] = [];
  async append(entry: BoardLaneEventEntry) {
    if (this.entries.some(e => e.idempotencyKey === entry.idempotencyKey && e.repositoryId === entry.repositoryId)) { return false; }
    this.entries.push(entry);
    return true;
  }
  async findByMissionId(id: string) { return this.entries.filter(e => e.missionId === id); }
  async findAll() { return this.entries as readonly BoardLaneEventEntry[]; }
  async findByRepositoryId(repoId: string) { return this.entries.filter(e => e.repositoryId === repoId); }
  async clear() { this.entries.length = 0; }
}

class MemoryHistoryRepo implements OperationalHistoryRepository {
  readonly entries: OperationalHistoryEntry[] = [];
  async findAll() { return this.entries as readonly OperationalHistoryEntry[]; }
  async findByType(type: string) { return this.entries.filter(e => e.eventType === type); }
  async append(entry: OperationalHistoryEntry) { this.entries.push({ id: this.entries.length + 1, ...entry }); }
  async clear() { this.entries.length = 0; }
}

class MemoryUsageRepo implements UsageRepository {
  async findAll() { return [] as readonly UsageRecord[]; }
  async findWhere() { return [] as readonly UsageRecord[]; }
  async save() { /* not used by these fixtures */ }
  async saveAll() { /* not used by these fixtures */ }
  async clear() { /* not used by these fixtures */ }
}

// ---------------------------------------------------------------------------
// Deterministic fixture: one recorded Mission aggregate over a disposable board
// ---------------------------------------------------------------------------

interface Fixture {
  readonly rootDir: string;
  readonly mission: Mission;
}

const CHECKPOINT_CRITERION = 'The persisted card carries its checkpoint evidence';

function makeFixture(): Fixture {
  const rootDir = registeredMkdtemp('px-2343-');
  // The recorded Mission aggregate is the board's mission authority; no
  // Backlog task file exists, so nothing here rides the retired Markdown read.
  const mission: Mission = {
    id: MISSION, repositoryId: repositoryId(rootDir), title: 'Populate board projection data',
    labels: [], assignee: null, status: 'review', closedAt: null, review: storedReview(),
    declaredGates: [], netEngineeringLines: null,
    checkpoints: [
      { missionId: MISSION, name: 'CP-1', rawFilename: 'CP-1.md', firstLine: 'CP-1: Reproduction',
        goalCheck: [], nextActionText: '' },
      { missionId: MISSION, name: 'CP-2', rawFilename: 'CP-2.md', firstLine: 'CP-2: Adapters repaired',
        goalCheck: [
          { criterion: CHECKPOINT_CRITERION, evidence: 'src/adapters/backlog/checkpoint-document.ts' },
          { criterion: 'The gate evidence carries the verifier exit code', evidence: 'npm test' },
        ],
        nextActionText: 'Wire the lifecycle commands through the operation-event recorder.' },
    ],
  };
  return { rootDir, mission };
}

function cleanup(fixture: Fixture): void {
  fs.rmSync(fixture.rootDir, { recursive: true, force: true });
}

/** The review state a completed review round leaves behind for a Forgejo PR. */
function storedReview() {
  const reviewer = agentFamily('claude');
  const review = startReview({ change: { kind: 'pull-request', provider: 'forgejo', id: '4242',
    url: 'http://localhost:3000/parallix/parallix/pulls/4242', sourceBranch: `mission/${SLUG}`, targetBranch: 'main' }, revision: changeRevision('reviewed-head') },
    reviewer, agentFamily('codex'), '2026-08-01T10:00:00.000Z', ConfiguredReviewerEligibility.fromReviewStep({ eligible: [reviewer], strategy: 'random' }));
  return applyReviewerCommand(review, { type: 'approve', decidedAt: '2026-08-01T11:00:00.000Z', comment: null, source: { kind: 'local' } });
}

interface BuiltBoard {
  readonly laneEvents: MemoryLaneEventRepo;
  readonly history: MemoryHistoryRepo;
  readonly build: () => Promise<BoardProjection>;
}

function composeBoard(fixture: Fixture): BuiltBoard {
  const laneEvents = new MemoryLaneEventRepo();
  const history = new MemoryHistoryRepo();
  const repoId = repositoryId(fixture.rootDir);

  void laneEvents.append({
    repositoryId: repoId, missionId: SLUG, fromStatus: 'active', toStatus: 'review', trigger: 'submit-for-review',
    agent: 'codex', occurredAt: '2026-08-01T09:00:00.000Z', idempotencyKey: `${SLUG}-active-review`,
  });
  void laneEvents.append({
    repositoryId: repoId, missionId: SLUG, fromStatus: 'backlog', toStatus: 'active', trigger: 'activate',
    agent: 'codex', occurredAt: '2026-07-31T09:00:00.000Z', idempotencyKey: `${SLUG}-backlog-active`,
  });
  void history.append({ eventType: 'mission.active', eventData: JSON.stringify({ missionId: SLUG }), createdAt: '2026-07-31T09:00:00.000Z' });

  const missionStore: MissionStore = {
    load: async id => id === fixture.mission.id
      ? { kind: 'found', mission: fixture.mission, version: missionVersion(1) }
      : { kind: 'missing' },
    save: async () => { throw new Error('read-only fixture'); },
    loadByRepository: async () => [fixture.mission],
  };

  const { builder } = composeBoardProjection({
    rootDir: fixture.rootDir,
    missionStore,
    repositoryId: repoId,
    ...emptyBoardRepositories(),
    historyRepo: history,
    laneEventRepo: laneEvents,
    blocklistRepo: { async findAll() {
      return [{ agent: 'claude', blocked: true, until: new Date(Date.now() + 3_600_000).toISOString(), reason: 'usage limit' }];
    }, async findByAgent() { return undefined; }, async save() { throw new Error('read-only fixture'); }, async deleteByAgent() { throw new Error('read-only fixture'); }, async clear() { throw new Error('read-only fixture'); } },
    usageRepo: new MemoryUsageRepo(),
    knownAgentFamilies: [agentFamily('codex'), agentFamily('claude')],
    // No agent runs in this fixture. Host process discovery has its own
    // boundary suite and must not import operator state here.
    detectRunningSessions: () => [],
    gitFn: () => ({ status: 0, stdout: '', stderr: '' }),
    gateEvidence: {
      async readDeclaredGates() { return { checkout: { kind: 'absent' as const }, gates: [] }; },
      async readIntegrationGates() { return { checkout: { kind: 'absent' as const }, configured: [], gates: [], running: null, receipt: null }; },
    },
  });

  return { laneEvents, history, build: () => builder.build() };
}

async function cardFor(fixture: Fixture) {
  const board = composeBoard(fixture);
  assert.equal((await board.build()).metrics.analytics?.freshness, 'unavailable');
  await new Promise<void>(resolve => setImmediate(resolve));
  const projection = await board.build();
  assert.equal(projection.metrics.analytics?.freshness, 'fresh');
  const card = projection.stages.flatMap(stage => stage.cards).find(c => c.id === MISSION);
  assert.ok(card, `no board card projected for ${SLUG}`);
  return { projection, card: card! };
}

// ---------------------------------------------------------------------------
// SC1 — a review carrying a Forgejo PR reference projects `PR #N`
// ---------------------------------------------------------------------------

test('task-2343 repro: card projects the Forgejo PR number from the review round', async () => {
  const fixture = makeFixture();
  try {
    const { card } = await cardFor(fixture);
    assert.notEqual(card.pullRequest, null, 'card.pullRequest is null despite a confirmed Forgejo PR');
    assert.equal(card.pullRequest!.kind, 'pull-request');
    assert.equal(card.pullRequest!.provider, 'forgejo');
    assert.equal(card.pullRequest!.id, '4242');
  } finally {
    cleanup(fixture);
  }
});

// ---------------------------------------------------------------------------
// SC2 — the latest checkpoint's Next action line and Goal Check rows
// ---------------------------------------------------------------------------

test('task-2343 repro: card projects the checkpoint Next action line', async () => {
  const fixture = makeFixture();
  try {
    const { card } = await cardFor(fixture);
    assert.equal(
      card.nextActionText,
      'Wire the lifecycle commands through the operation-event recorder.',
    );
  } finally {
    cleanup(fixture);
  }
});

test('task-2343 repro: the persisted record supplies the checkpoint Goal Check rows', async () => {
  const fixture = makeFixture();
  try {
    const { projection } = await cardFor(fixture);
    const card = projection.stages.flatMap(stage => stage.cards).find(candidate => candidate.id === MISSION);
    assert.ok(card, 'mission card missing from the projection');
    const cp2 = card!.checkpointEvidence.find(checkpoint => checkpoint.name === 'CP-2');
    assert.ok(cp2, 'CP-2 missing from the projected card');
    assert.equal(cp2!.goalCheck.length, 2);
    assert.equal(cp2!.goalCheck[0].criterion, CHECKPOINT_CRITERION);
    assert.equal(cp2!.goalCheck[0].evidence, 'src/adapters/backlog/checkpoint-document.ts');
  } finally {
    cleanup(fixture);
  }
});

// ---------------------------------------------------------------------------
// SC4/SC5/SC6 read paths — already correct, pinned so the repairs cannot regress
// ---------------------------------------------------------------------------

test('task-2343 repro: agent availability reflects the recorded usage-limit block', async () => {
  const fixture = makeFixture();
  try {
    const { projection } = await cardFor(fixture);
    const claude = projection.metrics.agentAvailability.find(a => a.family === 'claude');
    assert.ok(claude, 'claude missing from the availability projection');
    assert.equal(claude!.available, false);
    assert.ok((claude!.blockedForMs ?? 0) > 0);
  } finally {
    cleanup(fixture);
  }
});

test('task-2343 repro: cycle-time series is populated from recorded lane events', async () => {
  const fixture = makeFixture();
  try {
    const { projection } = await cardFor(fixture);
    assert.ok(projection.metrics.medianCycleTimeByState.series.length > 0);
  } finally {
    cleanup(fixture);
  }
});

test('task-2343 repro: operation log returns the recorded lifecycle events', async () => {
  const fixture = makeFixture();
  try {
    const { projection } = await cardFor(fixture);
    assert.ok(projection.operationLog.some(entry => entry.phase === 'mission.active'));
  } finally {
    cleanup(fixture);
  }
});

// ---------------------------------------------------------------------------
// px-0088.06 — the live board read surface serves the persisted-catalog facts
// ---------------------------------------------------------------------------

/** Disposable shell assets: the integrity manifest only needs one valid file. */
function shellAssets(): { assets: WebAssets; assetDir: string } {
  const assetDir = registeredMkdtemp('px-board-web-');
  const html = '<!doctype html><html><head><title>board</title>'
    + '<script type="module" src="/assets/app.js"></script></head>'
    + '<body><div id="root"></div></body></html>';
  const js = 'console.log("board shell");\n';
  fs.mkdirSync(path.join(assetDir, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(assetDir, 'index.html'), html);
  fs.writeFileSync(path.join(assetDir, 'assets', 'app.js'), js);
  fs.writeFileSync(path.join(assetDir, 'manifest.json'), JSON.stringify({ version: 1, files: {
    'index.html': { size: html.length, sha256: createHash('sha256').update(html).digest('hex'), contentType: 'text/html; charset=utf-8' },
    'assets/app.js': { size: js.length, sha256: createHash('sha256').update(js).digest('hex'), contentType: 'text/javascript; charset=utf-8' },
  } }));
  return { assets: loadWebAssets(assetDir), assetDir };
}

test('the live board serves the persisted-catalog facts through its read surface (px-0088.06)', async () => {
  const fixture = makeFixture();
  const { assets, assetDir } = shellAssets();
  try {
    const board = composeBoard(fixture);
    const host = createWebHost({ assets, buildProjection: () => board.build() });
    const info = await host.start();
    try {
      const response = await fetch(`${info.origin}${WEB_SNAPSHOT_PATH}`);
      assert.equal(response.status, 200);
      const snapshot = await response.json() as Record<string, unknown>;
      const card = (snapshot.stages as Array<{ cards: Array<Record<string, unknown>> }>)
        .flatMap(stage => stage.cards).find(candidate => candidate.id === MISSION);
      assert.ok(card, `the served board carries no card for ${SLUG}`);
      // The served facts come from the persisted Mission catalog, not Markdown.
      assert.equal(card.title, 'Populate board projection data');
      assert.equal(card.status, 'review');
      assert.equal((card.pullRequest as { id?: string })?.id, '4242');
      assert.equal(card.nextActionText, 'Wire the lifecycle commands through the operation-event recorder.');
      const cp2 = (card.checkpointEvidence as Array<{ name: string; goalCheckCount: number }>).find(entry => entry.name === 'CP-2');
      assert.equal(cp2?.goalCheckCount, 2);
    } finally {
      await host.close();
    }
  } finally {
    cleanup(fixture);
    fs.rmSync(assetDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// TASK-2775 — the production board reads the current verification authority
// ---------------------------------------------------------------------------

const GATE_MISSION = missionId('task-2775-gate');
const GATE_COMMAND = './scripts/verify-local.sh all';

function gateMission(status: Mission['status'], declaredGates: readonly string[] = [GATE_COMMAND]): Mission {
  return {
    id: GATE_MISSION, repositoryId: GATE_REPOSITORY, title: 'Gate authority fixture', labels: [], assignee: null,
    checkpoints: [], review: null, netEngineeringLines: null, status, closedAt: null, declaredGates,
  };
}

const GATE_REPOSITORY = repositoryId('task-2775-repository');
const CURRENT_CHECKOUT = { kind: 'present', revision: 'a'.repeat(40), clean: true } as const;

/** Hermetic production composition: git, launchers and the process scan are doubles. */
function composeGateBoard(rootDir: string, mission: Mission, gateEvidence: GateEvidenceReader) {
  const store: MissionStore = {
    async load(id) { return id === mission.id ? { kind: 'found' as const, mission, version: missionVersion(1) } : { kind: 'missing' as const }; },
    async save() { return missionVersion(1); },
    async loadByRepository() { return [mission]; },
  };
  return composeBoardProjection({
    rootDir,
    missionStore: store,
    repositoryId: GATE_REPOSITORY,
    ...emptyBoardRepositories(),
    knownAgentFamilies: [],
    launcherProbe: () => ({ available: true, detail: null }),
    readAgentConfig: () => null,
    detectRunningSessions: () => null,
    providerExecution: { observe: () => ({ observedAt: new Date().toISOString(), complete: true, invocations: [], limitations: [] }) },
    gitFn: () => ({ status: 0, stdout: '', stderr: '' }),
    gateEvidence,
  });
}

async function boardGate(mission: Mission, gateEvidence: GateEvidenceReader): Promise<string | undefined> {
  const rootDir = registeredMkdtemp('px-2775-');
  try {
    const board = composeGateBoard(rootDir, mission, gateEvidence);
    const card = (await board.builder.build()).stages.flatMap(stage => stage.cards).find(candidate => candidate.id === GATE_MISSION);
    assert.equal((await board.builder.buildMissionCard(GATE_MISSION))?.gate, card?.gate, 'board and focused status agree');
    return card?.gate;
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
}

function declaredEvidence(checkout: MissionGateEvidence['checkout'], gate: Partial<Omit<DeclaredGateEvidence, 'command'>> = {}): GateEvidenceReader {
  return {
    async readDeclaredGates(_scope, commands) {
      return { checkout, gates: commands.map(command => ({ command, proof: { state: 'absent' as const }, failure: null, ...gate })) };
    },
    async readIntegrationGates() { return { checkout, configured: [], gates: [], running: null, receipt: null }; },
  };
}

test('reports current durable verification evidence without a legacy gate-result file (TASK-2775)', async () => {
  const rootDir = registeredMkdtemp('px-2775-');
  try {
    const evidence = declaredEvidence(CURRENT_CHECKOUT, { proof: { state: 'current', revision: 'a'.repeat(40), observedAt: '2026-10-18T08:00:00.000Z' } });
    const board = composeGateBoard(rootDir, gateMission('active'), evidence);
    assert.equal(fs.existsSync(path.join(rootDir, 'missions')), false, 'fixture must carry no legacy gate-result file');
    const card = (await board.builder.build()).stages.flatMap(stage => stage.cards).find(candidate => candidate.id === GATE_MISSION);
    assert.equal(card?.gate, 'passed');
    assert.equal((await board.builder.buildMissionCard(GATE_MISSION))?.gate, 'passed');
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test('board gate follows a mission from start to result without fabricating one (TASK-2775)', async () => {
  assert.equal(await boardGate(gateMission('refined'), declaredEvidence({ kind: 'absent' })), 'not-run', 'just started: no checkout, no result');
  assert.equal(await boardGate(gateMission('active'), declaredEvidence(CURRENT_CHECKOUT)), 'not-run', 'before gates run');
  assert.equal(await boardGate(gateMission('active'), declaredEvidence(CURRENT_CHECKOUT, {
    failure: { state: 'current', revision: 'a'.repeat(40), observedAt: '2026-10-18T08:00:00.000Z', exitCode: 1 },
  })), 'failed', 'execution failure on the current revision');
  assert.equal(await boardGate(gateMission('review'), declaredEvidence(CURRENT_CHECKOUT, {
    proof: { state: 'stale', revision: 'b'.repeat(40), observedAt: '2026-10-18T08:00:00.000Z' },
  })), 'stale', 'a prior success after the inputs changed');
});

test('board integration gate reports a pass only from the durable run for the current change (PX-0072)', async () => {
  const integrationEvidence = (gate: Partial<IntegrationGateEvidence['gates'][number]> | null): GateEvidenceReader => ({
    ...declaredEvidence(CURRENT_CHECKOUT),
    async readIntegrationGates() {
      return { checkout: CURRENT_CHECKOUT, configured: ['e2e'], running: null, receipt: null,
        gates: gate ? [{ key: 'e2e', proof: { state: 'absent' as const }, failure: null, ...gate }] : [] };
    },
  });
  const proof = (state: 'current' | 'stale') => ({ proof: { state, revision: 'a'.repeat(40), observedAt: '2026-10-18T08:00:00.000Z' } as const });
  assert.equal(await boardGate(gateMission('integration'), integrationEvidence(null)), 'not-run', 'no gate run or receipt is no pass');
  assert.equal(await boardGate(gateMission('integration'), integrationEvidence({})), 'not-run', 'a recorded plan with no proof is no pass');
  assert.equal(await boardGate(gateMission('integration'), integrationEvidence(proof('stale'))), 'stale', 'another change identity is not current');
  assert.equal(await boardGate(gateMission('integration'), integrationEvidence(proof('current'))), 'passed');
});

test('board gate distinguishes unconfigured gates from unobservable evidence (TASK-2775)', async () => {
  assert.equal(await boardGate(gateMission('active', []), declaredEvidence(CURRENT_CHECKOUT)), 'unconfigured');
  assert.equal(await boardGate(gateMission('active'), declaredEvidence({ kind: 'absent' })), 'unavailable', 'in-flight mission without a readable checkout');
  const failing: GateEvidenceReader = {
    async readDeclaredGates() { throw new Error('verification evidence unreadable'); },
    async readIntegrationGates() { throw new Error('validation history unreadable'); },
  };
  assert.equal(await boardGate(gateMission('active'), failing), 'unavailable');
  assert.equal(await boardGate(gateMission('integration'), failing), 'unavailable');
});

test('production composition starts a fresh gate evidence view on each build (TASK-2775)', async () => {
  const root = registeredMkdtemp('px-gate-read-build-');
  let reads = 0;
  const evidence: GateEvidenceReader = {
    beginRead: () => { reads++; },
    readDeclaredGates: async () => ({ checkout: CURRENT_CHECKOUT, gates: [] }),
    readIntegrationGates: async () => ({ checkout: CURRENT_CHECKOUT, configured: [], gates: [], running: null, receipt: null }),
  };
  try {
    const mission = gateMission('active', ['true']);
    const { builder } = composeGateBoard(root, mission, evidence);
    await builder.build();
    assert.equal(reads, 1);
    await builder.build();
    assert.equal(reads, 2, 'refresh cannot reuse the previous build snapshot');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
