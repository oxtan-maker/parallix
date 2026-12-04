/**
 * Manual disposable CLI exercise; excluded from test discovery and never uses operator state.
 * Run from the checkout root: node --import tsx tools/review-classification/manual-panel.ts [<external export>]
 * --case <cohort id> instead replays that pinned context in a disposable clone. It calls the live
 * provider when a decision key is exported, otherwise a recorded return, which shows the sendback.
 * It drives the CLI dispatcher in process, not the installed launcher: that launcher runs the primary
 * checkout's bundle, which lacks unmerged repairs, and a real run would start gates, Forgejo and agents.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { assertExternalOutput, writeExternalReport } from './cohort-summary.js';
import { main } from '../../src/interfaces/cli/runtime.js';
import { createReviewCommand } from '../../src/interfaces/cli/review.js';
import { ReviewCommandUseCase } from '../../src/application/review-command-use-case.js';
import { createReviewWorkflowAdapter } from '../../src/adapters/review/review-workflow-adapter.js';
import { ReviewState } from '../../src/adapters/review/review-state.js';
import { SqliteDatabaseAdapter } from '../../src/adapters/sqlite/database-adapter.js';
import { SqliteMigrationRunner, loadDefaultMigrations } from '../../src/adapters/sqlite/migration-runner.js';
import { SqliteMissionStore } from '../../src/adapters/sqlite/mission-store.js';
import { SqliteReviewClassificationStore } from '../../src/adapters/sqlite/review-classification-store.js';
import { MissionLifecycleService } from '../../src/application/mission-lifecycle-service.js';
import { GitReviewEvidence } from '../../src/adapters/review/review-evidence.js';
import { createDecisionPort } from '../../src/composition/decision.js';
import { resolveConfiguration } from '../../src/composition/config.js';
import { changeRevision, reviewFindingId } from '../../src/domain/review.js';
import { agentFamily } from '../../src/domain/agents.js';
import type { ReviewFindingEvidence } from '../../src/application/ports/review-evidence.js';
import type { DecisionPort } from '../../src/application/ports/decision.js';
import { missionId } from '../../src/domain/mission.js';
import type { ClassifierCallMeasurement } from '../../src/application/ports/review-classification-telemetry.js';
import { fixtureMission } from '../../test/fixtures/mission-builders.js';
import { repeatReview } from '../../test/fixtures/repeat-review.js';
import { fakeReviewLoopPorts } from '../../test/helpers/review-loop-ports.js';
import { withReviewMutationContext } from '../../test/helpers/mission-mutation-context.js';

const argv = process.argv.slice(2);
const caseId = argv.includes('--case') ? argv[argv.indexOf('--case') + 1] : undefined;
const output = argv.filter((value, index) => value !== '--case' && argv[index - 1] !== '--case')[0];
const pinned = caseId ? (JSON.parse(fs.readFileSync(new URL('./cohort-20.json', import.meta.url), 'utf8')) as {
  cases: { id: string; mission: string; input: ReviewFindingEvidence }[] }).cases.find(item => item.id === caseId) : undefined;
if (caseId && !pinned) { throw new Error(`Unknown cohort case ${caseId}`); }
const live = Boolean(pinned && (await createDecisionPort(resolveConfiguration(process.env).decision).available()).status === 'available');
// The export goes through the alias-aware boundary and must never be the pinned manifest it reads.
const manifestPath = fileURLToPath(new URL('./cohort-20.json', import.meta.url));
if (output) { await assertExternalOutput(output, process.cwd(), [manifestPath]); }
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'parallix-manual-panel-'));
const cleanup = () => fs.rmSync(root, { recursive: true, force: true });
process.once('exit', cleanup);
for (const signal of ['SIGINT', 'SIGTERM'] as const) { process.once(signal, () => { cleanup(); process.exit(130); }); }
const exports: ClassifierCallMeasurement[] = [];
try {
  for (const scenario of pinned ? ['cohort'] as const : ['approval', 'return', 'conflict', 'failure', 'stale'] as const) {
    const slug = pinned?.mission ?? 'task-2658';
    const worktree = path.join(root, scenario), home = path.join(worktree, 'home');
    fs.mkdirSync(home, { recursive: true });
    const git = (...args: string[]) => execFileSync('git', args, { cwd: worktree, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    let prior: string, candidate: string;
    if (pinned) {
      ({ priorRevision: prior, candidateRevision: candidate } = pinned.input);
      // A shared clone borrows the pinned objects without writing to the source repository.
      git('init', '-b', 'main');
      const objects = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8' }).trim();
      fs.writeFileSync(path.join(worktree, '.git', 'objects', 'info', 'alternates'), `${objects}/objects\n`);
      git('switch', '--detach', candidate); git('switch', '-c', `mission/${slug}`);
    } else {
      git('init', '-b', 'main'); git('config', 'user.email', 'fixture@example.invalid'); git('config', 'user.name', 'Disposable fixture');
      fs.writeFileSync(path.join(worktree, 'x.java'), 'return null;\n'); git('add', 'x.java'); git('commit', '-m', 'prior');
      prior = git('rev-parse', 'HEAD');
      git('switch', '-c', `mission/${slug}`);
      fs.writeFileSync(path.join(worktree, 'x.java'), 'return output;\n'); git('add', 'x.java'); git('commit', '-m', 'repair');
      candidate = git('rev-parse', 'HEAD');
    }
    const db = new SqliteDatabaseAdapter();
    await db.open({ path: path.join(home, 'parallix.db') });
    try {
      await new SqliteMigrationRunner(db).applyPending(loadDefaultMigrations());
      const store = new SqliteMissionStore(db), lifecycle = new MissionLifecycleService(store);
      const original = repeatReview();
      const [first, second] = original.rounds;
      const change = { ...first.subject.change, sourceBranch: `mission/${slug}` };
      const range = pinned?.input.missionRange;
      const asked = pinned ? {
        comment: pinned.input.priorReviewComment,
        findings: pinned.input.findings.map(f => ({ id: reviewFindingId(f.id), summary: f.summary, location: f.location })),
      } : {};
      const review = { ...original, rounds: [
        { ...first, decision: { ...first.decision!, ...asked, revision: changeRevision(prior) },
          subject: { change, revision: changeRevision(prior), ...(range ? { baseline: changeRevision(range.approved.baseline) } : {}) },
          response: { ...first.response!, resultingRevision: changeRevision(candidate), ...(pinned ? {
            resolutions: pinned.input.findings.map(f => ({ findingId: reviewFindingId(f.id), kind: 'fixed' as const, evidence: 'Retained response' })) } : {}) },
          ...(pinned ? { implementerResponseContent: pinned.input.implementerResponse } : {}) },
        { ...second, subject: { change, revision: changeRevision(candidate) } },
      ] as const };
      await store.save(fixtureMission(slug, { status: 'review', review, assignee: agentFamily('codex') }), null);
      const state = new ReviewState(slug, { implementer: 'codex', reviewer: 'claude' });
      state.round = 2; state.phase = 'reviewing'; state.startedAt = review.rounds[1].startedAt;
      const timeline: string[] = [], published: string[] = [];
      const fake = fakeReviewLoopPorts({ slug, state, worktree, provider: {}, missionStore: store, lifecycle,
        preReview: { rebase: async () => { timeline.push('rebase'); return { ok: true }; },
          runGate: async () => { timeline.push('gate'); return { ok: true }; },
          head: () => git('rev-parse', 'HEAD'), reviewBaseline: () => range?.candidate.baseline ?? prior },
        agents: { launch: async launch => { timeline.push(launch.role); throw new Error('Disposable fixture reached delegated workflow'); } },
      });
      const telemetry = new SqliteReviewClassificationStore(db);
      const configuration = resolveConfiguration({ PARALLIX_HOME: home, JEV_CODE_PROVIDER: 'typesafe', TYPESAFE_API_KEY: 'disposable-fixture', TYPESAFE_DEFAULT_MODEL: 'jev-latest' });
      let calls = 0;
      const states: string[] = [];
      const recorded = createDecisionPort(configuration.decision, async (_url, options) => {
        const index = calls++;
        timeline.push(`question-${index}`);
        const request = JSON.parse(String(options?.body));
        states.push(JSON.stringify(request.state));
        if (Object.keys(request.questions).length !== 1) { throw new Error('Multi-question request'); }
        if (scenario === 'failure' && index === 1) { return new Response('{}', { status: 503 }); }
        if (scenario === 'stale' && index === 1) { git('commit', '--allow-empty', '-m', 'candidate moved during panel'); }
        const selected = scenario === 'cohort' || scenario === 'return' && index === 1 || scenario === 'conflict' && index === 2 ? 'does_not_address'
          : scenario === 'return' || index === 2 ? 'insufficient_evidence' : 'addresses';
        const probabilities = Object.fromEntries(['addresses', 'does_not_address', 'insufficient_evidence'].map(label => [label, label === selected ? 0.9 : 0.05]));
        return new Response(JSON.stringify({ model: 'typesafe/jev-1.13-20260917', answers: {
          resolution: { type: 'choice', choice: selected, probabilities, confidence: 0.01 },
        }, usage: { input_tokens: 500, output_tokens: 1, cost: 0.001 } }));
      });
      // Live mode records the same observations around the real provider adapter.
      const provider = live ? createDecisionPort(resolveConfiguration(process.env).decision) : null;
      const decision: DecisionPort = !provider ? recorded : {
        available: () => provider.available(), requestBytes: request => provider.requestBytes(request), requestBudget: request => provider.requestBudget(request),
        decide: request => { timeline.push(`question-${calls++}`); states.push(JSON.stringify(request.state)); return provider.decide(request); },
      };
      const ports = { ...fake.ports, classification: {
        mode: 'enabled' as const, decision, evidence: new GitReviewEvidence(worktree), telemetry: async () => telemetry, validations: async () => [],
        hash: (text: string) => createHash('sha256').update(text).digest('hex'), fingerprint: () => scenario,
        now: () => '2026-10-10T00:00:00Z', clock: () => performance.now(),
        publish: async (_source: unknown, route: string) => { published.push(route); timeline.push('publish'); return true; },
      } };
      const command = createReviewCommand(new ReviewCommandUseCase(createReviewWorkflowAdapter(withReviewMutationContext({
        rootDir: worktree,
        inferSlugFn: () => slug, resolveWorktreeFn: () => worktree, missionStore: store,
        readReviewStateFn: async () => state, continueReviewClearsInterventionFn: async () => {},
        reviewLoopMechanisms: () => ports, log: () => {}, error: () => {},
      }))));
      // Run the public CLI dispatcher and review parser; external agent/provider effects are disposable fixtures.
      await main(['review', slug], {
        runtime: { ci: true, noTui: true }, cwdFn: () => worktree, loadAliasesFn: () => ({}), commandFns: { review: command },
        logFn: () => {}, errorFn: message => { throw new Error(message); }, exitFn: code => { throw new Error(`CLI exit ${code}`); },
      });
      const rows = await telemetry.calls('parallix');
      const loaded = await store.load(missionId(slug));
      if (loaded.kind !== 'found') { throw new Error('Missing disposable mission'); }
      const expected = scenario === 'approval' ? 'clear' : scenario === 'return' ? 'implementer' : 'reviewer';
      if (pinned) {
        // A cohort run which never reached the panel observed nothing about the pinned context.
        if (rows.length !== 1 || calls !== 3 || new Set(states).size !== 1) { throw new Error(`Cohort case made no complete panel: ${JSON.stringify({ rows: rows.length, calls })}`); }
        const sent = JSON.parse(states[0] ?? '{}') as { changedPaths?: string[]; candidateSourceExcerpts?: object; diff?: string; omittedDiffCount?: number };
        const returned = loaded.mission.review!.rounds.map(r => r.decision).filter(d => d?.kind === 'changes-requested').at(-1);
        console.log(JSON.stringify({ case: pinned.id,
          invocation: `runtime.main(['review', '${slug}']) in process; gate, publication, agent launch and telemetry store are injected disposable ports`, mode: live ? 'live' : 'recorded', answers: live ? 'provider' : 'forced by the tool: every member does_not_address at 0.9, so the route is not an observation of Jev', provider: live ? rows[0]?.provider : 'recorded-fixture',
          model: rows[0]?.model, calls, route: rows[0]?.route, reason: rows[0]?.reason, identicalState: new Set(states).size === 1,
          changedPaths: sent.changedPaths, sourcePaths: Object.keys(sent.candidateSourceExcerpts ?? {}), diffCharacters: sent.diff?.length,
          omittedDiffFiles: sent.omittedDiffCount ?? 0, published, lane: loaded.mission.status, delegatedRoles: fake.launches.map(launch => launch.role),
          sendback: rows[0]?.route === 'implementer' && returned?.kind === 'changes-requested' ? {
            findingIds: returned.findings.map(f => f.id), summariesUnchanged: returned.findings.every((f, i) => f.summary === pinned.input.findings[i]?.summary),
            comment: returned.comment?.split('\n')[0] } : null,
          disposableRoot: root }));
        exports.push(...rows);
        continue;
      }
      if (rows.length !== 1 || rows[0].route !== expected || calls !== 3 || new Set(states).size !== 1
        || published.length !== (expected === 'reviewer' ? 0 : 1) || timeline.indexOf('gate') > timeline.indexOf('question-0')) {
        throw new Error(`Unexpected ${scenario} observations: ${JSON.stringify({ rows, calls, published, timeline })}`);
      }
      if (expected === 'reviewer' && loaded.mission.review!.rounds.at(-1)!.decision) { throw new Error('Fallback wrote a classifier decision'); }
      exports.push(...rows);
      console.log(JSON.stringify({ scenario, command: `px review ${slug}`, calls,
        identicalState: new Set(states).size === 1, route: rows[0].route, reason: rows[0].reason, published,
        lane: loaded.mission.status, delegatedRoles: fake.launches.map(launch => launch.role), timeline,
        isolated: true, cleanedAfterRun: true }));
    } finally { await db.close(); }
  }
  if (output) { await writeExternalReport(output, process.cwd(), [manifestPath], JSON.stringify(exports, null, 2) + '\n'); }
} finally { cleanup(); }
if (pinned) { console.log(JSON.stringify({ case: pinned.id, cleanedAfterRun: !fs.existsSync(root) })); }
