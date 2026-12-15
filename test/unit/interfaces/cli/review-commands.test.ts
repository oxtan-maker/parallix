import type { StartReviewRound } from '../../../../src/application/ports/review-round.js';
import type { ReviewLoopObservers } from '../../../../src/adapters/review/review-workflow-adapter.js';
import { ReviewState } from '../../../../src/adapters/review/review-state.js';
type ObservedLoop = StartReviewRound & ReviewLoopObservers;

import { reviewOperation, reviewOperationPhase, reviewPushIdentity } from '../../../../src/domain/review-command-policy.js';

import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { ReviewCommandUseCase } from '../../../../src/application/review-command-use-case.js';
import { createReviewCommand } from '../../../../src/interfaces/cli/review.js';
import { mkdtemp as registeredMkdtemp } from '../../../helpers/temp-dir.js';
import { bindReviewPersistence } from '../../../../src/composition/review-persistence.js';
import { approvedReview, fixtureMission, inMemoryTransitionStore, pendingReview } from '../../../fixtures/mission-builders.js';
import { missionExecutionContext } from '../../../fixtures/mission-execution-context.js';
import { fakeReviewLoopPorts } from '../../../helpers/review-loop-ports.js';
import { showReviewStatus, submitForReview } from '../../../../src/adapters/review/review-commands.js';
import { submitReviewRound } from '../../../../src/adapters/review/review-submit-round.js';
import { reviewStateDataFrom } from '../../../../src/adapters/review/review-state-mapping.js';
import { requestReviewIntervention } from '../../../../src/domain/review.js';
import { missionVersion } from '../../../../src/application/domain-ports.js';
import { reviewActionStarted } from '../../../../src/application/review-action-history.js';
import { missionId } from '../../../../src/domain/mission.js';

test('review status prints orphan recovery and distinguishes uncertain, live and completed rounds (TASK-2826)', async () => {
  for (const liveness of ['orphaned', 'live', 'unconfirmed'] as const) {
    const lines: string[] = [];
    await showReviewStatus('task-orphan', { log: line => lines.push(line), resolveWorktreeFn: () => '/fixture',
      readReviewStateFn: async () => ({ round: 3, phase: 'reviewing' } as ReviewState),
      readReviewLiveness: async () => ({ workflow: null, liveness: { workflow: liveness === 'live' ? true : liveness === 'unconfirmed' ? null : false,
        coordinator: false, execution: false, reviewer: false } }) });
    if (liveness === 'orphaned') {
      assert.match(lines.join('\n'), /orphaned.*px review task-orphan/s);
      assert.doesNotMatch(lines.join('\n'), /px stop/);
    }
    else { assert.doesNotMatch(lines.join('\n'), /orphaned/); }
    if (liveness === 'unconfirmed') { assert.match(lines.join('\n'), /unconfirmed/); }
  }
  const completed: string[] = [];
  await showReviewStatus('task-orphan', { log: line => completed.push(line), resolveWorktreeFn: () => '/fixture',
    readReviewStateFn: async () => ({ round: 3, phase: 'approved' } as ReviewState),
    readReviewLiveness: async () => ({ workflow: null, liveness: { workflow: false, coordinator: false, execution: false, reviewer: false } }) });
  assert.doesNotMatch(completed.join('\n'), /orphaned|unconfirmed/);
});

test('review status reports a stop only when it survives the approval (PX-0082.09)', async () => {
  const slug = 'task-approved-stop-status';
  const approved = approvedReview(slug);
  for (const [requestedAt, current] of [['2026-08-04T10:15:00Z', false], ['2026-08-04T10:45:00Z', true]] as const) {
    const lines: string[] = [];
    const review = { ...approved, intervention: { requestedAt, requestedBy: 'workflow' as const, reason: 'action limit 40 reached' } };
    await showReviewStatus(slug, { log: line => lines.push(line), resolveWorktreeFn: () => '/fixture',
      readReviewStateFn: async () => new ReviewState(slug, reviewStateDataFrom(review)),
      readReviewLiveness: async () => ({ workflow: null,
        liveness: { workflow: false, coordinator: false, execution: false, reviewer: false } }) });
    assert.equal(lines.some(line => /acknowledge-and-resume.*action limit 40 reached/.test(line)), current);
  }
});

test('review status does not treat a live REQUEST_CHANGES disposition as a human stop (TASK-2839)', async () => {
  const lines: string[] = [];
  await showReviewStatus('task-fixing', { log: line => lines.push(line), resolveWorktreeFn: () => '/fixture',
    readReviewStateFn: async () => ({ round: 1, phase: 'fixing', disposition: 'REQUEST_CHANGES', metadata: {} } as ReviewState),
    readReviewLiveness: async () => ({ workflow: { id: 'review-op', phase: 'executing', reason: null },
      liveness: { workflow: true, coordinator: true, execution: true, reviewer: false } }) });
  const output = lines.join('\n');
  assert.match(output, /Disposition: REQUEST_CHANGES/);
  assert.doesNotMatch(output, /Review stopped for human review|Review recovery|px stop/);
});

test('submitting an answered request skips provider and Backlog writes (PX-0041.02)', async () => {
  const slug = 'test-answered-request';
  const messages: string[] = [];
  await submitReviewRound(slug, 'request-changes', '## F1: fix the import', {
    executionContext: missionExecutionContext({ missionId: slug, missionWorktree: '/isolated/mission' }),
    revision: 'repaired-revision',
    missionStore: inMemoryTransitionStore(fixtureMission(slug)),
    recordRequestedChangesFn: async () => ({ outcome: 'unchanged', reason: 'already answered', requestAlreadyAnswered: true }),
    isReviewProviderEnabledFn: () => true,
    readReviewStateFn: () => assert.fail('the provider submission cannot be started'),
    transitionTaskFn: () => assert.fail('the Backlog mirror must not move'),
    log: message => messages.push(message), error: assert.fail, exit: code => assert.fail(`exit ${code}`),
  });
  assert.match(messages.join('\n'), /already recorded \(already answered\)/);
});

/** Bound loop mechanisms whose held controller fence declines the run. */
const declinedLoop = () => fakeReviewLoopPorts({ lock: { tryAcquire: () => false, release: () => {} } }).ports;
const reviewCliFlags = await import('../../../../src/adapters/review/review-cli-flags.js');
const reviewWorkflowAdapter = await import('../../../../src/adapters/review/review-workflow-adapter.js');
test.afterEach(() => mock.restoreAll());
const { flagValue, readTextFlag, unknownReviewFlags } = reviewCliFlags;
const { ReviewWorkflowAdapter, createReviewWorkflowAdapter } = reviewWorkflowAdapter;
const review = (args: string[], options: NonNullable<Parameters<typeof createReviewWorkflowAdapter>[0]> = {}) => {
  const composed = { rootDir: '/fixture', resolveExecutionContextFn: (slug: string, root: string) => ({ ok: true as const,
    context: missionExecutionContext({ missionId: slug, missionWorktree: `/fixture/${slug}`, baseWorktree: root }) }), ...options };
  return createReviewCommand(new ReviewCommandUseCase(createReviewWorkflowAdapter(composed)))(args, composed);
};

test('createReviewWorkflowAdapter returns a ReviewWorkflowAdapter', () => {
  assert.ok(createReviewWorkflowAdapter() instanceof ReviewWorkflowAdapter);
});

test('review mutation resolves once and dispatches the live checkout from another launch root (TASK-2851)', async () => {
  const context = missionExecutionContext({ missionId: 'task-2851', missionWorktree: '/mission/checkout', baseWorktree: '/base/checkout' });
  const roots: string[] = [];
  let received: unknown;
  await review(['task-2851', '--push'], {
    rootDir: '/unrelated/launch-root',
    inferSlugFn: slug => slug ?? null,
    resolveExecutionContextFn: (_slug, root) => { roots.push(root); return { ok: true, context }; },
    pushRoundFn: async (_slug, options) => { received = options.executionContext; },
    log: () => {}, error: message => assert.fail(message), exit: code => assert.fail(`exit ${code}`),
  });
  assert.deepEqual(roots, ['/unrelated/launch-root']);
  assert.deepEqual(received, context);
});

test('review mutation fails before dispatch when the live execution context is unresolved (TASK-2851)', async () => {
  const errors: string[] = [];
  const exits: number[] = [];
  let dispatched = 0;
  await review(['task-2851', '--push'], {
    inferSlugFn: slug => slug ?? null,
    resolveExecutionContextFn: () => ({ ok: false, reason: 'mission checkout is unavailable' }),
    pushRoundFn: async () => { dispatched++; },
    log: () => {}, error: message => errors.push(message), exit: code => exits.push(code),
  });
  assert.equal(dispatched, 0);
  assert.deepEqual(exits, [1]);
  assert.match(errors.join('\n'), /mission checkout is unavailable/);
});

test('submit-for-review without a resolved identity publishes the refusal on the error channel (PX-0109)', async () => {
  const errors: string[] = [];
  const logs: string[] = [];
  const exits: number[] = [];
  // The dispatcher forwards its error callback as errorFn; the refusal must
  // reach that capture so settlement retains it instead of only the child exit.
  await submitForReview('task-identity', false, {
    executionContext: missionExecutionContext({ missionId: 'task-identity', missionWorktree: '/mission/task-identity' }),
    readReviewStateFn: () => null,
    resolveTaskFileFn: () => ({ ok: false as const, reason: 'missing' as const, matches: [] }),
    isReviewProviderEnabledFn: () => true,
    isForgejoReviewEnabledFn: () => true,
    log: (message: string) => { logs.push(message); },
    errorFn: (message: string) => { errors.push(message); },
    exit: (code: number) => { exits.push(code); },
    performReviewPreparationFn: async () => assert.fail('the identity refusal must stop before review preparation'),
  });
  assert.deepEqual(exits, [1]);
  assert.ok(errors.some(line => /No review identity resolved for task-identity/.test(line)),
    'the refusal reaches the invocation error capture, not just the log channel');
  assert.ok(!logs.some(line => /No review identity resolved/.test(line)),
    'the refusal is not demoted to the log channel');
});

// ============================================================================
// flagValue tests
// ============================================================================

test('flagValue returns null when flag not found', () => {
  const result = flagValue(['--other', 'value'], '--target');
  assert.equal(result, null);
});

test('flagValue returns value after flag', () => {
  const result = flagValue(['--flag', 'my-value'], '--flag');
  assert.equal(result, 'my-value');
});

test('flagValue returns null when value starts with --', () => {
  const result = flagValue(['--flag', '--other'], '--flag');
  assert.equal(result, null);
});

test('flagValue returns null when no value after flag', () => {
  const result = flagValue(['--flag'], '--flag');
  assert.equal(result, null);
});

test('flagValue finds flag in middle of array', () => {
  const result = flagValue(['a', 'b', '--flag', 'value', 'c'], '--flag');
  assert.equal(result, 'value');
});

// ============================================================================
// readTextFlag tests
// ============================================================================

test('readTextFlag reads from file when fileFlag is provided', () => {
  const tmpDir = registeredMkdtemp('test-readTextFlag-');
  const filePath = path.join(tmpDir, 'test-file.txt');
  fs.writeFileSync(filePath, 'file content\n', 'utf8');

  try {
    const result = readTextFlag(
      ['--message-file', filePath],
      '--message',
      '--message-file',
      'message',
      { readFileSync: fs.readFileSync, exit: () => {}, error: () => {} }
    );
    assert.equal(result, 'file content');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('readTextFlag reads from inline flag when fileFlag not found', () => {
  const result = readTextFlag(
    ['--message', 'inline content'],
    '--message',
    '--message-file',
    'message',
    { readFileSync: fs.readFileSync, exit: () => {}, error: () => {} }
  );
  assert.equal(result, 'inline content');
});

test('readTextFlag returns null when neither flag is present', () => {
  const result = readTextFlag(
    ['--other', 'value'],
    '--message',
    '--message-file',
    'message',
    { readFileSync: fs.readFileSync, exit: () => {}, error: () => {} }
  );
  assert.equal(result, null);
});

test('readTextFlag handles file read error gracefully', () => {
  let exited = false;
  const result = readTextFlag(
    ['--message-file', '/nonexistent/file.txt'],
    '--message',
    '--message-file',
    'message',
    {
      readFileSync: () => { throw new Error('ENOENT'); },
      exit: (code) => { exited = true; },
      error: () => {}
    }
  );
  assert.equal(result, null);
  assert.equal(exited, true);
});

test("bare review binds the review preparation loop without implicitly approving (TASK-2810)", async () => {
  const fake = fakeReviewLoopPorts({ reviewPreparation: { reviewPreparation: async () => ({ ok: false, reason: 'criteria incomplete' }) } });
  let calls = 0;
  await review(['task-1259-regression'], {
    inferSlugFn: s => s ?? null, readReviewStateFn: async () => null,
    log: () => {}, error: () => {}, exit: () => {}, resolveWorktreeFn: () => null,
    reviewLoopMechanisms: () => { calls++; return fake.ports; },
  });
  assert.equal(calls, 1);
  assert.deepEqual(fake.exits, [1]);
  assert.deepEqual(fake.launches, []);
  assert.ok(!fake.mirrors.includes('approved'));
});

// ============================================================================
// Unknown-flag guard
// ============================================================================

test('flagValue supports --flag=value form', () => {
  assert.equal(flagValue(['a', '--focus=tests', 'b'], '--focus'), 'tests');
  assert.equal(flagValue(['--focus='], '--focus'), null);
});

test('unknownReviewFlags flags typos but not values of value-taking flags', () => {
  assert.deepEqual(
    unknownReviewFlags(['--implementer', 'claude', '--reviewer', 'codex', '--max-attempt', '7']),
    ['--max-attempt']
  );
  assert.deepEqual(unknownReviewFlags(['--comment', '--not-a-flag but a message body']), []);
  assert.deepEqual(unknownReviewFlags(['task-1', '--max-attempts=7']), ['--max-attempts']);
});

test('review rejects the retired per-entry attempt override instead of running old and new budgets in parallel (TASK-2859.20)', async () => {
  const errors: string[] = [];
  let exitCode: { value: number | null } = { value: null };
  let startReviewLoopCalled = 0;

  await review(['task-2322', '--max-attempts', '7'], {
    inferSlugFn: (s) => s || 'task-2322',
    log: () => {},
    error: (m) => errors.push(m),
    exit: (c) => { exitCode.value = c; },
    reviewLoopMechanisms: () => { startReviewLoopCalled += 1; return declinedLoop(); }
  });

  assert.equal(startReviewLoopCalled, 0, 'the loop must not start when a flag is misspelled');
  assert.equal(exitCode.value, 1);
  assert.ok(errors.some(e => e.includes('Unknown flag') && e.includes('--max-attempts')), errors.join(' | '));
});

test('review passes the repository action limit through to the review loop (TASK-2859.20)', async () => {
  let received: { value: ObservedLoop | null } = { value: null };
  const exits: number[] = [];
  const exit = (code: number) => { exits.push(code); };

  await review(['task-2322'], {
    continueReviewClearsInterventionFn: async () => false,
    readReviewStateFn: async slug => new ReviewState(slug, { round: 1, startedAt: '2026-01-01T00:00:00Z' }),
    inferSlugFn: (s) => s || 'task-2322',
    log: () => {},
    error: () => {},
    exit,
    reviewLoopMechanisms: (request, observers) => { received.value = { ...request, ...observers }; return declinedLoop(); }
  });

  assert.equal(received.value && received.value.actionLimit, 40);
  assert.notEqual(received.value && received.value.exit, process.exit, 'nested review loops must not retain process.exit from the parent command');
  // The use case observes the injected exit (TASK-2620) and still forwards to it.
  assert.ok(received.value?.exit);
  received.value.exit(3);
  assert.equal(exits.at(-1), 3);
});

test('action-taking review distinguishes direct operator and autonomous entry before allowance derivation (TASK-2859.09 F5, TASK-2873)', async () => {
  for (const operatorInvocation of [false, true]) {
    const received: { value: ObservedLoop | null } = { value: null };
    await review(['task-2859', ...(operatorInvocation ? ['--actor', 'human'] : [])], {
      operatorInvocation,
      inferSlugFn: slug => slug ?? 'task-2859',
      log: () => {}, error: () => {}, exit: () => {},
      readReviewStateFn: async slug => new ReviewState(slug, { round: 1, startedAt: '2026-01-01T00:00:00Z' }),
      reviewLoopMechanisms: (request, observers) => { received.value = { ...request, ...observers }; return declinedLoop(); },
    });
    assert.equal(received.value?.operatorInvocation, operatorInvocation);
    assert.equal(received.value?.operatorActor, operatorInvocation ? 'human' : undefined);
    assert.equal(Object.hasOwn(received.value ?? {}, 'effectiveActionLimit'), false,
      'the action-limit owner derives the allowance only after reading durable history');
  }
});

test('a manual review continuation retains the lifetime action limit instead of renewing a round window (TASK-2859.20)', async () => {
  let received: { value: ObservedLoop | null } = { value: null };

  await review(['task-2436'], {
    continueReviewClearsInterventionFn: async () => false,
    inferSlugFn: (s) => s || 'task-2436',
    log: () => {}, error: () => {}, exit: () => {},
    readReviewStateFn: async slug => new ReviewState(slug, { round: 5, startedAt: '2026-01-01T00:00:00Z' }),
    reviewLoopMechanisms: (request, observers) => { received.value = { ...request, ...observers }; return declinedLoop(); },
  });

  assert.equal(received.value && received.value.actionLimit, 40);
});

test('review automation uses the default lifetime action limit (TASK-2859.20)', async () => {
  let received: { value: ObservedLoop | null } = { value: null };

  await review(['task-2436'], {
    inferSlugFn: (s) => s || 'task-2436',
    log: () => {}, error: () => {}, exit: () => {},
    readReviewStateFn: async () => null,
    reviewLoopMechanisms: (request, observers) => { received.value = { ...request, ...observers }; return declinedLoop(); },
  });

  assert.equal(received.value && received.value.actionLimit, 40);
});

// Unavailable authority cannot be reduced to a missing Mission. Known missions
// still reach handoff readiness before their first Review is created.
test('bare review reports unavailable Mission authority distinctly from a missing aggregate (PX-0041.03)', async () => {
  let startReviewLoopCalled = 0;
  const errors: string[] = [];
  const exits: number[] = [];

  await review(['task-2490'], {
    inferSlugFn: (s) => s || 'task-2490',
    log: () => {},
    error: message => errors.push(message),
    exit: code => { exits.push(code); },
    requireReviewAggregate: true,
    readReviewStateFn: async () => null,
    reviewLoopMechanisms: () => { startReviewLoopCalled += 1; return declinedLoop(); },
  });

  assert.equal(startReviewLoopCalled, 0, 'inferred entry must not reintroduce retired file-backed state when authority is unavailable');
  assert.equal(errors.length, 1);
  assert.match(errors[0], /Mission authority is unavailable.*Operator database is unavailable/i);
  assert.deepEqual(exits, [1]);
});

// An unknown Mission stops before loop dispatch even when no Review exists.
test('bare review rejects an unknown mission before loop dispatch', async () => {
  const errors: string[] = [];
  let startReviewLoopCalled = 0;
  const missing = { ...inMemoryTransitionStore(fixtureMission('other-mission')), load: async () => ({ kind: 'missing' as const }) };

  await review(['task-2490'], {
    inferSlugFn: (s) => s || 'task-2490',
    log: () => {},
    error: (m) => errors.push(m),
    exit: () => {},
    requireReviewAggregate: true,
    missionStore: missing,
    readReviewStateFn: async () => null,
    reviewLoopMechanisms: () => { startReviewLoopCalled += 1; return declinedLoop(); },
  });

  assert.equal(startReviewLoopCalled, 0, 'inferred entry must not reach the review loop for an unknown Mission');
  assert.ok(
    errors.some(e => /no valid Review aggregate/.test(e)),
    `expected the missing-Review diagnostic; got: ${errors.join(' | ')}`
  );
});

test('review forwards current-work agent publication into the review loop', async () => {
  let received: { value: ObservedLoop | null } = { value: null };

  await review(['task-2322'], {
    continueReviewClearsInterventionFn: async () => false,
    readReviewStateFn: async slug => new ReviewState(slug, { round: 1, startedAt: '2026-01-01T00:00:00Z' }),
    inferSlugFn: (s) => s || 'task-2322',
    log: () => {},
    error: () => {},
    exit: () => {},
    reviewLoopMechanisms: (request, observers) => { received.value = { ...request, ...observers }; return declinedLoop(); },
  });

  assert.equal(typeof received.value?.onAgentLaunched, 'function');
});

test('review rejects a valued retired --max-attempts flag before loop dispatch (TASK-2859.20)', async () => {
  const errors: string[] = [];
  let exitCode: { value: number | null } = { value: null };
  let startReviewLoopCalled = 0;

  await review(['task-2322', '--max-attempts', 'lots'], {
    continueReviewClearsInterventionFn: async () => false,
    readReviewStateFn: async slug => new ReviewState(slug, { round: 1, startedAt: '2026-01-01T00:00:00Z' }),
    inferSlugFn: (s) => s || 'task-2322',
    log: () => {},
    error: (m) => errors.push(m),
    exit: (c) => { exitCode.value = c; },
    reviewLoopMechanisms: () => { startReviewLoopCalled += 1; return declinedLoop(); }
  });

  assert.equal(startReviewLoopCalled, 0);
  assert.equal(exitCode.value, 1);
  assert.ok(errors.some(e => /Unknown flag.*--max-attempts/.test(e)), errors.join(' | '));
});

test('review operation precedence and push identity are pure policies (TASK-2668.07)', () => {
  assert.equal(reviewOperation(['--status=true']), 'status');
  assert.equal(reviewOperation(['--comment-file=x']), 'comment');
  assert.equal(reviewOperation(['task-x', '--unknown']), 'enter');
  assert.equal(reviewOperationPhase('enter'), 'review');
  assert.equal(reviewOperationPhase('status'), undefined);
  assert.deepEqual(reviewPushIdentity(null, null, false), { identity: 'autonomous', defaulted: true });
  assert.deepEqual(reviewPushIdentity(null, null, true), { identity: null, defaulted: false });
  assert.equal(reviewPushIdentity('autonomous', 'codex', true).identity, null);
  assert.equal(reviewPushIdentity('claude', 'codex', true).identity, 'claude');
  assert.equal(reviewPushIdentity(null, 'codex', true).identity, 'codex');
});

test('composed review entry rejects an unknown mission without Review once and stops all downstream work (TASK-2696)', async () => {
  const slug = 'task-2696-repro';
  const store = inMemoryTransitionStore(fixtureMission('another-mission'));
  mock.method(store, 'load', async () => ({ kind: 'missing' as const }));
  const persistence = bindReviewPersistence(store, null);
  const errors: string[] = [];
  const exits: number[] = [];
  const effects: string[] = [];
  mock.method(store, 'save', async () => { effects.push('persist'); });
  const fake = fakeReviewLoopPorts({
    provider: { ensureReachable: async () => { effects.push('provider'); return true; } },
    routing: { nominate: () => { effects.push('reviewer'); return 'claude'; } },
    agents: { launch: async () => { effects.push('launch'); return {}; } },
    stateport: { persist: async () => { effects.push('round persistence'); } },
  });
  await review([slug], {
    inferSlugFn: () => slug,
    resolveWorktreeFn: () => null,
    log: () => {}, error: message => errors.push(message), exit: code => { exits.push(code); },
    requireReviewAggregate: true, missionStore: store,
    readReviewStateFn: persistence.readReviewState,
    continueReviewClearsInterventionFn: async () => { effects.push('clear intervention'); return false; },
    reviewLoopMechanisms: () => { effects.push('mechanisms'); return fake.ports; },
  });
  assert.deepEqual(effects, []);
  assert.deepEqual(exits, [1]);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /unknown|no valid Review aggregate/i);
  assert.ok(errors[0].includes('known Mission'));
});

for (const prerequisite of ['intervention', 'blocker']) {
  test(`continuation stops after a ${prerequisite} prerequisite failure when exit returns (TASK-2696)`, async () => {
    const errors: string[] = [];
    const exits: number[] = [];
    const effects: "dispatch"[] = [];
    const store = inMemoryTransitionStore(fixtureMission('task-2696-failure'));
    mock.method(store, 'load', async () => { throw new Error('isolated store read failure'); });
    await review(['task-2696-failure'], {
      inferSlugFn: () => 'task-2696-failure', resolveWorktreeFn: () => null,
      log: () => {}, error: message => errors.push(message), exit: code => { exits.push(code); },
      operatorResume: { assess: async () => ({ outcome: 'not-required' }), acknowledge: async () => {} },
      missionStore: store, readReviewStateFn: async slug => new ReviewState(slug, { round: 2, startedAt: '2026-01-01T00:00:00Z' }),
      ...(prerequisite === 'blocker' ? { continueReviewClearsInterventionFn: async () => false } : {}),
      reviewLoopMechanisms: () => { effects.push('dispatch'); return declinedLoop(); },
    });
    assert.deepEqual(exits, [1]);
    assert.equal(errors.length, 1);
    assert.match(errors[0], /isolated store read failure/);
    assert.deepEqual(effects, []);
  });
}

test('resume without a persisted Review returns after one rejection without writes (TASK-2696)', async () => {
  const errors: string[] = [];
  const exits: number[] = [];
  const store = inMemoryTransitionStore(fixtureMission('task-2696-resume'));
  mock.method(store, 'save', async () => { return assert.fail('resume must not persist a missing review'); });
  await review(['task-2696-resume', '--resume', '--actor', 'operator'], {
    inferSlugFn: () => 'task-2696-resume', resolveWorktreeFn: () => null,
    missionStore: store, log: () => {}, error: message => errors.push(message),
    exit: code => { exits.push(code); },
    reviewLoopMechanisms: () => { return assert.fail('resume must not dispatch the loop'); },
  });
  assert.deepEqual(exits, [1]);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /Unknown flag.*--resume/);
});

test('continuation preserves unexpected helper errors (TASK-2696)', async () => {
  const failure = new Error('unexpected prerequisite failure');
  await assert.rejects(async () => review(['task-2696-failure'], {
    inferSlugFn: () => 'task-2696-failure', resolveWorktreeFn: () => null,
    readReviewStateFn: async slug => new ReviewState(slug, { round: 2, startedAt: '2026-01-01T00:00:00Z' }),
    operatorResume: { assess: async () => ({ outcome: 'not-required' }), acknowledge: async () => {} },
    continueReviewClearsInterventionFn: async () => { throw failure; },
    log: () => {}, error: () => {}, exit: () => {},
    reviewLoopMechanisms: () => { return assert.fail('unexpected errors must stop dispatch'); },
  }), (error) => error === failure);
});


test('composition grants review acknowledgment only to a direct operator invocation (TASK-2759)', async () => {
  const { bindReviewOperatorResume, withinCliInvocation } = await import('../../../../src/composition/review-operator-resume.js');
  const store = inMemoryTransitionStore(fixtureMission('task-2759'));
  assert.equal(bindReviewOperatorResume(store, false, {}), undefined, 'automatic and borrowed registries have no authority');
  assert.equal(bindReviewOperatorResume(store, true, { nestedWork: {} }), undefined);
  assert.equal(bindReviewOperatorResume(store, true, { integrationOwnsReview: true }), undefined);
  await withinCliInvocation(true, async direct => {
    assert.ok(bindReviewOperatorResume(store, direct, {}));
    await withinCliInvocation(true, async nested => {
      assert.equal(bindReviewOperatorResume(store, nested, {}), undefined, 'reentrant public CLI has no authority');
    });
  });
  withinCliInvocation(false, direct => assert.equal(direct, false, 'forwarded supervisor invocation'));

  const stopped = requestReviewIntervention(pendingReview('task-2759'), {
    requestedAt: '2026-11-10T10:00:00.000Z', requestedBy: 'workflow', reason: 'MAX_ATTEMPTS',
  });
  const recoveryStore = inMemoryTransitionStore(fixtureMission('task-2759', { status: 'review', review: stopped }));
  const settled = bindReviewOperatorResume(recoveryStore, true, {}, async () => ({ workflow: null,
    liveness: { workflow: false, coordinator: false, execution: false, reviewer: false } }));
  const admitted = await settled!.assess('task-2759');
  assert.equal(admitted.outcome, 'permitted', 'direct CLI reaches the shared settled-work decision');
  if (admitted.outcome !== 'permitted') { assert.fail('settled recovery must produce an admission permit'); }
  // The production reader filters out the invoking workflow and reports remaining owners.
  const permit = { missionId: missionId('task-2759'), missionVersion: missionVersion(1), recovery: admitted.recovery };
  const settledAfterClaim = bindReviewOperatorResume(recoveryStore, true, {}, async () => ({ workflow: null,
    liveness: { workflow: false, coordinator: false, execution: false, reviewer: false } }), permit);
  assert.equal((await settledAfterClaim!.assess('task-2759')).outcome, 'permitted', 'the permit remains valid when fresh probes confirm settlement');
  const competing = bindReviewOperatorResume(recoveryStore, true, {}, async () => ({
    workflow: { id: 'competing-review', phase: 'executing', reason: null },
    liveness: { workflow: true, coordinator: true, execution: false, reviewer: false },
  }), permit);
  assert.equal((await competing!.assess('task-2759')).outcome, 'refused', 'a permit cannot mask ownership observed after admission');
  const staleStore = inMemoryTransitionStore(fixtureMission('task-2759', { status: 'review', review: stopped }), { version: 2 });
  const stale = bindReviewOperatorResume(staleStore, true, {}, async () => assert.fail('stale permits must not observe liveness'),
    permit);
  assert.equal((await stale!.assess('task-2759')).outcome, 'refused', 'a newer Mission invalidates the admission permit');
  const live = bindReviewOperatorResume(recoveryStore, true, {}, async () => ({ workflow: null,
    liveness: { workflow: false, coordinator: false, execution: false, reviewer: true } }));
  assert.equal((await live!.assess('task-2759')).outcome, 'refused', 'live owned work cannot authorize recovery');
});

test('direct review resumes verification after an action limit on an approved round (PX-0082.09)', async () => {
  const { bindReviewOperatorResume } = await import('../../../../src/composition/review-operator-resume.js');
  const slug = 'task-approved-verification-stop';
  const approved = approvedReview(slug);
  const intervention = { requestedAt: '2026-08-04T11:00:00Z', requestedBy: 'workflow' as const, reason: 'action limit 40 reached' };
  const store = inMemoryTransitionStore(fixtureMission(slug, { status: 'review', assignee: approved.rounds[0].implementer,
    review: { ...approved, intervention } }));
  const state = () => new ReviewState(slug, reviewStateDataFrom(store.mission().review!));
  const liveness = { workflow: false, coordinator: false, execution: false, reviewer: false };
  const resume = bindReviewOperatorResume(store, true, {}, async () => ({ workflow: null, liveness }));
  const occupied = bindReviewOperatorResume(store, true, {}, async () => ({ workflow: null,
    liveness: { ...liveness, reviewer: true } }));
  const fake = fakeReviewLoopPorts({ slug, missionStore: store, stateport: { read: async () => state() }, actionHistory: {
    count: async () => 40,
    record: async input => {
      assert.equal(input.configuredLimit, 46);
      return reviewActionStarted({ ...input, missionId: missionId(slug), repositoryId: store.mission().repositoryId }, 41);
    },
  } });
  let tests = 0;
  Object.assign(fake.ports, { policyActions: {
    select: async () => ({ action: 'tests', failure: null }), rebaseInProgress: () => false,
    runTests: async () => {
      tests++;
      return { kind: 'completed', verdict: 'passed', recorded: false,
        evidence: { revision: 'head-1', gateRunId: 'resumed-tests', outcomes: [] } };
    },
  } });
  const options = {
    inferSlugFn: () => slug, readReviewStateFn: async () => state(), missionStore: store,
    log: () => {}, error: () => {}, exit: () => {}, createEventFn: async () => ({ ok: true, path: null }),
    reviewLoopMechanisms: () => fake.ports,
  };

  await review([slug, '--actor=operator'], options);
  assert.equal(tests, 0);
  assert.match(fake.errors.join('\n'), /action limit 40 reached/);
  assert.equal((await occupied!.assess(slug)).outcome, 'refused');
  await review([slug, '--actor=operator'], { ...options, operatorInvocation: true, operatorResume: resume });

  assert.equal(tests, 1);
  assert.equal(store.mission().review?.intervention, null);
  assert.deepEqual(store.mission().review?.rounds, approved.rounds);
});

for (const providerEnabled of [true, false]) {
  test(`explicit status preserves provider PR inspection without action-limit admission when enabled=${providerEnabled} (TASK-2810, TASK-2873)`, async () => {
    const logs: string[] = [];
    let providerReads = 0;
    await review(['task-status', '--status'], {
      inferSlugFn: () => 'task-status',
      resolveWorktreeFn: () => '/fixture',
      readReviewStateFn: async () => null,
      isReviewProviderEnabledFn: () => providerEnabled,
      getPrStatusFn: (branch, root) => {
        assert.equal(branch, 'mission/task-status');
        assert.equal(root, '/fixture');
        providerReads++;
        return { exists: false, raw: 'no PR found' };
      },
      log: message => logs.push(message),
      operatorInvocation: true,
      reviewLoopMechanisms: () => { throw new Error('status must not enter review'); },
    });
    assert.equal(providerReads, providerEnabled ? 1 : 0);
    assert.equal(logs.includes('no PR found'), providerEnabled);
    assert.ok(logs.some(message => message.includes('No persisted review state')));
  });
}
