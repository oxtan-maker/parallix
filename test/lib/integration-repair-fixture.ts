import { seedGit } from '../fixtures/git-repository.js';
import { fixtureMission as typedMissionFixture } from '../fixtures/mission-builders.js';
// Load the immutable CLI composition with the fixture modules. These cases
// measure workflow execution, not the first tsx compilation of the registry.
import '../../src/composition/cli-command-registry.js';
// Composed fixture for the integration repair loop (TASK-2620).
//
// A real Git repository with a mission worktree, the production SQLite Mission
// store under a PARALLIX_HOME the fixture owns, and the real create-cli command
// registry. Only the external boundaries are replaced: the agent launcher
// (`setWorkflowLaunchPort`), and the review provider (disabled, so no Forgejo
// HTTP is reachable). Gates run through the real gate runner with cheap shell
// commands whose outcome the fixture controls through files in the worktree.
import assert from 'node:assert/strict';
import { before, after } from 'node:test';
import { mkdtemp } from '../helpers/temp-dir.js';
import { resolveConfiguration } from '../../src/composition/config.js';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { agentFamily } from '../../src/domain/agents.js';
import { reviewJoinPolicyArtifact, agentRepairPolicyArtifact } from '../unit/application/verification-policy/policy-artifact.fixture.js';
import { isDbOwnedPxIdentity, missionId, missionLabels, type Mission } from '../../src/domain/mission.js';
import { repositoryId } from '../../src/domain/repository.js';
import {
  applyReviewerCommand,
  changeRevision,
  ConfiguredReviewerEligibility,
  startReview,
  type Review,
} from '../../src/domain/review.js';
import { SqliteDatabaseAdapter } from '../../src/adapters/sqlite/database-adapter.js';
import { SqliteMigrationRunner, loadDefaultMigrations } from '../../src/adapters/sqlite/migration-runner.js';
import { SqliteMissionStore } from '../../src/adapters/sqlite/mission-store.js';
import { SqliteWorkflowOperationStore } from '../../src/adapters/sqlite/workflow-operation-store.js';
import { resolveDatabasePath } from '../../src/adapters/sqlite/database-path-resolver.js';
import { resolveCanonicalRepositoryId } from '../../src/adapters/git/repository-identity.js';
import { clearOperatorStateCache } from '../../src/adapters/sqlite/adapter-factory.js';
import { configureMissionWriteAuthorization } from '../../src/application/ports/mission-write-authorization.js';

// Cases copy the closed schema and empty Git metadata. All Mission, branch
// and worktree setup and writes stay in the independently owned case.
let templateRoot: string;
before(async () => {
  templateRoot = mkdtemp('repair-template-');
  const database = new SqliteDatabaseAdapter();
  try {
    await database.open({ path: path.join(templateRoot, 'template.db') });
    await new SqliteMigrationRunner(database).applyPending(loadDefaultMigrations());
  } finally { await database.close(); }
  seedGit(templateRoot, [
    ['init', '-b', 'main', '--template='],
    ['config', 'user.name', 'Fixture'],
    ['config', 'user.email', 'fixture@example.com'],
    ['config', 'maintenance.auto', 'false'],
  ]);
});
after(() => { if (templateRoot) fs.rmSync(templateRoot, { recursive: true, force: true }); });

/** Copy only closed, empty schema state; never share a writable case database. */
export function copyRepairSchema(databasePath: string): void {
  fs.mkdirSync(path.dirname(databasePath), { recursive: true });
  fs.copyFileSync(path.join(templateRoot, 'template.db'), databasePath);
}

/** Give each case its own empty repository and local Git configuration. */
export function copyRepairGitMetadata(repo: string): void {
  fs.cpSync(path.join(templateRoot, '.git'), path.join(repo, '.git'), { recursive: true });
}

export const REVIEWER = agentFamily('codex');
export const IMPLEMENTER = agentFamily('custom');

export interface RepairFixture {
  readonly root: string;
  readonly repo: string;
  readonly worktree: string;
  readonly stateHome: string;
  readonly slug: string;
  readonly approvedRevision: string;
  readonly database: SqliteDatabaseAdapter;
  git(_cwd: string, _args: string[]): string;
  load(): Promise<Mission>;
  version(): Promise<number>;
  laneEvents(): Promise<ReadonlyArray<{ from_status: string | null; to_status: string; trigger: string }>>;
  close(): Promise<void>;
}

const GATE_COMMAND = 'test -f repaired.txt || { echo "AssertionError: repaired.txt is missing" >&2; exit 1; }';

/**
 * A usable verification policy artifact for fixtures whose scenario expects a scheduled lane move.
 * POMDP owns verification scheduling and an unusable artifact starts no work, so such a fixture must
 * pin one. The synthetic 8-state artifact is used rather than the product's 80-state artifact: same
 * decisions, a fraction of the CPU, so these cases stay inside their integration CPU budget.
 *
 * `review-join` ranks the automated join above review, for a fixture that must watch a join settle.
 * `agent-repair` ranks independent reviewer and repair work above any join, for a fixture whose
 * contract is that only reviewer or repair work may be launched.
 */
export function fixturePolicyBinding(policy: 'review-join' | 'agent-repair' = 'review-join'): { artifact: string; content: string } {
  const artifact = policy === 'agent-repair' ? agentRepairPolicyArtifact() : reviewJoinPolicyArtifact();
  return { artifact: 'config/time-policy.json', content: JSON.stringify(artifact) };
}

export function integrationGateCommand(): string { return GATE_COMMAND; }

/** Read both legacy scalar and gate-collection checkpoint authority from a repair prompt. */
export function integrationRepairCheckpoint(prompt: string): string | null {
  return /Harness-created repair checkpoint: (CP-\d+)/.exec(prompt)?.[1]
    ?? /— (CP-\d+) \(Mission version/.exec(prompt)?.[1]
    ?? null;
}

function git(cwd: string, args: string[]): string {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
}

export { seedGit } from '../fixtures/git-repository.js';

type RepairFixtureOptions = {
  slug: string;
  gateCommand?: string;
  /** Opt out of the configured placeholder when the contract exercises the real integration plan. */
  configuredVerification?: boolean;
  preCommitCommand?: string;
  baseFiles?: Readonly<Record<string, string>>;
  featureFiles?: Readonly<Record<string, string>>;
  recordBaseline?: boolean;
  postIntegrateCommand?: string;
  reviewActionLimit?: number;
  extraGates?: Array<{ key: string; command: string; order: number; retries?: number }>;
  state?: 'approved-integration' | 'approved-review' | 'undecided-review';
  verificationPolicy?: { artifact: string; content: string };
};

function seedRepairCheckout(tempRoot: string, options: RepairFixtureOptions) {
  const { slug } = options;
  const root = fs.realpathSync(tempRoot);
  const repo = path.join(root, 'repo');
  const worktree = path.join(root, `repo-${slug}`);
  fs.mkdirSync(path.join(repo, 'backlog', 'tasks'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'config'), { recursive: true });
  // Match the product checkout: retained runtime output is not mission input.
  // The feature and repaired files remain tracked verification inputs.
  fs.writeFileSync(path.join(repo, '.gitignore'), '.workflow/\n');
  fs.writeFileSync(path.join(repo, 'workflow.config.json'), JSON.stringify({
    product: { name: 'parallix' },
    ...(options.reviewActionLimit === undefined ? {} : { reviewActionLimit: options.reviewActionLimit }),
    ...(options.verificationPolicy ? { verificationPolicy: { artifact: options.verificationPolicy.artifact } } : {}),
    adapters: {
      tasks: { provider: 'backlog-md', storage: 'backlog', stateMap: 'config/state-map.json' },
      missions: { baseDir: 'missions', branchPrefix: 'mission/', worktreePattern: '../<repo>-<slug>' },
      review: { provider: 'none' },
      verification: options.configuredVerification === false ? {} : { command: ':' },
      agents: { models: { custom: 'fixture', codex: 'fixture', claude: 'fixture', vibe: 'fixture', qwen: 'fixture' } },
      ...(options.preCommitCommand || options.postIntegrateCommand ? {
        integrate: {
          preCommitCommand: options.preCommitCommand || undefined,
          postIntegrateCommand: options.postIntegrateCommand || undefined,
        },
      } : {}),
      gates: {
        requirePreIntegration: true,
        preIntegration: [
          { key: 'unit', command: options.gateCommand ?? GATE_COMMAND, order: 1 },
          ...(options.extraGates ?? []),
        ],
      },
    },
  }, null, 2));
  if (options.verificationPolicy) {
    fs.writeFileSync(path.join(repo, options.verificationPolicy.artifact), options.verificationPolicy.content);
  }
  for (const [name, contents] of Object.entries(options.baseFiles ?? {})) {
    const file = path.join(repo, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, contents);
  }
  // One independent reviewer (codex) keeps these repair fixtures on a single review launch; reviewer count is owned by the review-policy suites.
  const agentConfig = JSON.parse(fs.readFileSync(path.resolve('config/agents.json'), 'utf8')) as { steps: Record<string, { eligible: string[] }> };
  agentConfig.steps.review.eligible = ['codex', 'custom'];
  // The fixture registers no routes, so the repository's exact routes would be refused at policy load.
  agentConfig.steps.active.eligible = agentConfig.steps.active.eligible.filter(entry => !entry.includes(':'));
  fs.writeFileSync(path.join(repo, 'config', 'agents.json'), JSON.stringify(agentConfig, null, 2));
  fs.writeFileSync(path.join(repo, 'config', 'state-map.json'), JSON.stringify({ ready: 'refined', approved: 'ready-for-integration' }));
  const nativeMission = isDbOwnedPxIdentity(slug);
  if (!nativeMission) {
    fs.writeFileSync(path.join(repo, 'backlog', 'tasks', `${slug} - Fixture.md`),
      `---\nid: ${slug.toUpperCase()}\ntitle: Fixture\nstatus: ${options.state === 'approved-review' ? 'review' : 'ready-for-integration'}\nassignee: [custom]\nlabels: []\n---\n`);
  }
  copyRepairGitMetadata(repo);
  seedGit(repo, [
    // Draft pins its base before opening review.
    ['config', `branch.mission/${slug}.parallixBase`, 'main'],
    ['add', '.'],
    ['commit', '-m', 'fixture'],
    ['worktree', 'add', '-b', `mission/${slug}`, worktree],
  ]);
  const featureFiles = { 'feature.txt': 'approved feature\n', ...options.featureFiles };
  for (const [name, contents] of Object.entries(featureFiles)) {
    const file = path.join(worktree, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, contents);
  }
  const approvedRevision = seedGit(worktree, [
    ['add', ...Object.keys(featureFiles)], ['commit', '-qm', `${slug}: approved feature`], ['rev-parse', 'HEAD'],
  ]);
  return { root, repo, worktree, approvedRevision };
}

/**
 * An approved mission in the integration lane, the state a human leaves it in
 * before running `px integrate`. `status` lets a caller start from the
 * post-bounce active state task-2555/2606 were stranded in.
 */
export async function openRepairFixture(options: RepairFixtureOptions): Promise<RepairFixture> {
  const { slug } = options;
  const inReview = options.state === 'approved-review' || options.state === 'undecided-review';
  const tempRoot = mkdtemp('parallix-task-2620-');
  let checkout: ReturnType<typeof seedRepairCheckout>;
  try {
    checkout = seedRepairCheckout(tempRoot, options);
  } catch (error) {
    fs.rmSync(tempRoot, { recursive: true, force: true });
    throw error;
  }
  const { root, repo, worktree, approvedRevision } = checkout;

  // The fixture owns its operator state. Inheriting the worker's
  // PARALLIX_HOME made a direct `npx tsx --test` run write to (and collide
  // with) whatever missions the operator database already held.
  const previousHome = process.env.PARALLIX_HOME;
  const previousPath = process.env.PATH;
  const previousPrimary = process.env.PRIMARY_WORKTREE;
  const previousConfinement = process.env.PARALLIX_NO_BUBBLEWRAP;
  const previousCwd = process.cwd();
  const database = new SqliteDatabaseAdapter();
  const close = async () => {
    configureMissionWriteAuthorization(null);
    try {
      await database.close();
      await clearOperatorStateCache();
    } finally {
      if (previousHome === undefined) { delete process.env.PARALLIX_HOME; } else { process.env.PARALLIX_HOME = previousHome; }
      if (previousPath === undefined) { delete process.env.PATH; } else { process.env.PATH = previousPath; }
      if (previousPrimary === undefined) { delete process.env.PRIMARY_WORKTREE; } else { process.env.PRIMARY_WORKTREE = previousPrimary; }
      if (previousConfinement === undefined) { delete process.env.PARALLIX_NO_BUBBLEWRAP; } else { process.env.PARALLIX_NO_BUBBLEWRAP = previousConfinement; }
      process.chdir(previousCwd);
      fs.rmSync(root, { recursive: true, force: true });
    }
  };
  try {
    // Agents are injected; host process discovery is outside this contract.
    const bin = path.join(root, '.fixture-bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'ps'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    process.env.PATH = `${bin}:${previousPath ?? ''}`;
    // This fixture owns the primary checkout; pin the supported override so
    // recovery exercises the repair contract rather than repeatedly discovering it.
    process.env.PRIMARY_WORKTREE = repo;
    // Agents are injected in-process. Sandbox discovery cannot confine those
    // doubles and belongs to the launcher contracts, not this repair workflow.
    process.env.PARALLIX_NO_BUBBLEWRAP = '1';
    const stateHome = path.join(root, 'parallix-home');
    process.env.PARALLIX_HOME = stateHome;
    // Repair fixtures have no blocked agents or legacy operator configuration.
    // Seed that explicit neutral state so every eligibility read need not scan
    // old worktree locations for a migration these contracts do not exercise.
    fs.mkdirSync(stateHome, { recursive: true });
    fs.writeFileSync(path.join(stateHome, 'agents.local.json'), '{"blocklist":{}}\n');
    const databasePath = resolveDatabasePath({ configuration: resolveConfiguration(process.env) });
    copyRepairSchema(databasePath);
    await database.open({ path: databasePath });
    const store = new SqliteMissionStore(database);
    const repoId = resolveCanonicalRepositoryId(repo);
    const undecided = options.state === 'undecided-review';
    let seeded = seedMission(slug, undecided ? pendingReview(slug, approvedRevision) : approvedReview(slug, approvedRevision));
    if (options.recordBaseline) {
      const baseline = changeRevision(git(repo, ['rev-parse', 'main']));
      seeded = { ...seeded, review: { ...seeded.review!, rounds: seeded.review!.rounds.map(r => ({ ...r, subject: { ...r.subject, baseline } })) as unknown as Review['rounds'] } } as Mission;
    }
    // The board lists the missions of the repository it runs in, so a mission
    // the board must see carries that repository's canonical identity.
    await store.save(inReview
      ? { ...seeded, status: 'review', rawStatus: 'review', repositoryId: repoId } as Mission
      : { ...seeded, repositoryId: repoId }, null);

    // Some composed adapters resolve the primary checkout from process.cwd().
    // Keep those real Git reads inside the fixture, rather than the operator's
    // repository and its unrelated worktrees (TASK-2712 repair).
    process.chdir(worktree);
    // Preserve the worker authorization; independent hosting has its own contracts.
    const operationId = `fixture:${slug}`;
    if (options.verificationPolicy) {
      const at = new Date().toISOString();
      await new SqliteWorkflowOperationStore(database, repoId).insert({
        id: operationId, repositoryId: repoId, missionId: missionId(slug), requestKey: operationId,
        command: 'review:submit', phase: 'completed', generation: 1, providerStarted: false, agent: null,
        reviewer: null, owner: null, originalStatus: 'review', previousAssignee: null,
        createdAt: at, updatedAt: at, reason: null,
      });
    }
    configureMissionWriteAuthorization({ operationId, ...(options.verificationPolicy ? { generation: 1 } : {}), async assert(id) {
      assert.equal(id, slug, 'the fixture worker may write only its own mission');
    } });

    return {
      root, repo, worktree, stateHome, slug, approvedRevision, database,
      git,
      async load() {
        const loaded = await store.load(missionId(slug));
        assert.equal(loaded.kind, 'found');
        return (loaded as { mission: Mission }).mission;
      },
      async version() {
        const loaded = await store.load(missionId(slug));
        assert.equal(loaded.kind, 'found');
        return Number((loaded as { version: unknown }).version);
      },
      laneEvents: () => database.query('SELECT from_status, to_status, trigger FROM board_lane_events WHERE mission_id = ? ORDER BY id', [slug]),
      close,
    };
  } catch (error) { await close(); throw error; }
}

function pendingReview(slug: string, revision: string): Review {
  const eligibility = ConfiguredReviewerEligibility.fromReviewStep({ eligible: [REVIEWER], strategy: 'random' });
  return startReview({
    change: { kind: 'local-branch', sourceBranch: `mission/${slug}`, targetBranch: 'main' },
    revision: changeRevision(revision),
  }, REVIEWER, IMPLEMENTER, '2026-09-20T10:00:00.000Z', eligibility);
}

function approvedReview(slug: string, revision: string): Review {
  return applyReviewerCommand(pendingReview(slug, revision), { type: 'approve', revision: changeRevision(revision), decidedAt: '2026-09-20T11:00:00.000Z', comment: 'Looks right', source: { kind: 'local' } });
}

function seedMission(slug: string, review: Review): Mission {
  return typedMissionFixture(String(missionId(slug)), {
    repositoryId: repositoryId('parallix'),
    title: `Mission ${slug}`,
    labels: missionLabels(['user_value']),
    status: 'integration',
    rawStatus: 'integration',
    checkpoints: [{
      missionId: missionId(slug),
      name: 'CP-1',
      rawFilename: 'CP-1.md',
      firstLine: 'CP-1',
      goalCheck: [{ criterion: 'feature ships', evidence: 'feature.txt' }],
      nextActionText: 'hand off',
    }],
    brief: { goal: 'Ship the fixture feature', why: 'The fixture needs it', scope: 'feature.txt', outOfScope: [] },
    declaredGates: [':'],
    successCriteria: ['feature ships'],
    completedSuccessCriteria: [0],
    dependencies: [],
    predictedNelBucket: 'Small',
    reproductionTest: null,
    assignee: IMPLEMENTER,
    externalTaskRef: null,
    review,
    netEngineeringLines: null,
    closedAt: null});
}
