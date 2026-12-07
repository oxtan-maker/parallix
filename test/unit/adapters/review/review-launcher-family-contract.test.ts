import { resolveConfiguration } from '../../../../src/composition/config.js';
const environment: NodeJS.ProcessEnv = { ...process.env };
import { reviewLoopReporter } from '../../../../src/adapters/review/review-loop-presentation.js';
// review launcher family contract.
// Related scenarios share imports; each contract keeps its own hooks and mutable fixtures.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  selectAgent,
  setLauncherHealthProbe,
  setCommandPathProbe,
  workflowLauncherStatus,
} from '../../../../src/adapters/agents/agents.js';
import { selectReviewer } from '../../../../src/application/review-loop/reviewer-selection.js';
import type { ReviewerRoutingPort } from '../../../../src/application/ports/review-round.js';
import { resolveReviewPreparationReviewAssignment } from '../../../../src/adapters/cli/commands/review-preparation.js';
import { AgentPoolExhaustedError, agentFamily } from '../../../../src/domain/agents.js';
import { mkdtemp as registeredMkdtemp } from '../../../helpers/temp-dir.js';
import { createReviewLoopPorts } from '../../../../src/adapters/review/review-loop.js';
import { ReviewState } from '../../../../src/adapters/review/review-state.js';
import { missionExecutionContext } from '../../../fixtures/mission-execution-context.js';
import { mockModule, installModuleMocks } from '../../../lib/module-mock.js';
import { routingProbe } from '../../../../src/application/review-loop/reviewer-policy.js';

const agentRoutes = mockModule<typeof import('../../../../src/adapters/agents/agents.js')>(
  '../../../../src/adapters/agents/agents.js', import.meta.url);
const reviewerRoutes = mockModule<typeof import('../../../../src/adapters/review/reviewer-routing.js')>(
  '../../../../src/adapters/review/reviewer-routing.js', import.meta.url);
await installModuleMocks();

test('approval planning excludes a reviewer with a blocked configured route (px-0097.03)', async t => {
  const worktree = registeredMkdtemp('reviewer-route-block-');
  const configuration = resolveConfiguration({ PARALLIX_HOME: worktree });
  const configure = (model: string) => fs.writeFileSync(path.join(worktree, 'workflow.config.json'),
    JSON.stringify({ adapters: { agents: { models: { custom: model } } } }));
  configure('console/vendor/model');
  t.mock.method(agentRoutes, 'eligibleAgentsForStep', () => ['custom']);
  t.mock.method(agentRoutes, 'workflowLauncherStatus', () => ({ supported: true, detail: 'opencode' }));
  const isBlocked: typeof agentRoutes.defaultIsAgentBlockedNow = async (agent, config, route) => {
    assert.equal(config, configuration);
    return agent === 'custom' && route?.provider === 'console' && route.model === 'vendor/model';
  };
  t.mock.method(agentRoutes, 'defaultIsAgentBlockedNow', isBlocked);
  const routing = reviewerRoutes.reviewerRoutingPort(worktree, configuration);
  assert.equal((await routingProbe(routing)).runnable(agentFamily('custom')).supported, false);
  configure('other/vendor/model');
  assert.equal((await routingProbe(routing)).runnable(agentFamily('custom')).supported, true);
});

test('an implementer response never completes the launched reviewer assignment (PX-0046.03)', async t => {
  const root = registeredMkdtemp('review-completion-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const slug = 'review-completion';
  let launched = 0;
  let current = new ReviewState(slug, { round: 2, phase: 'reviewing', disposition: 'CHANGES_MADE' });
  const ports = createReviewLoopPorts(slug, { executionContext: missionExecutionContext({ missionId: slug, missionWorktree: root }) }, {
    isProviderEnabled: () => false,
    readReviewState: async () => current,
    log: () => {}, error: () => {},
    startAgent: async (_step, options) => {
      launched++;
      assert.ok(options);
      const completed = options.authoritativeCompletion;
      assert.ok(completed);
      assert.equal(await completed(), false, 'CHANGES_MADE belongs to the implementer, so the reviewer must keep running');
      current = new ReviewState(slug, { round: 2, phase: 'reviewing', disposition: 'APPROVED' });
      assert.equal(await completed(), false, 'a flat disposition without a reviewer phase transition cannot finish the assignment');
      current = new ReviewState(slug, { round: 3, phase: 'approved', disposition: 'APPROVED' });
      assert.equal(await completed(), false, 'another review round cannot complete this assignment');
      current = new ReviewState(slug, { round: 2, phase: 'approved', disposition: 'APPROVED' });
      assert.equal(await completed(), true, 'an authoritative approval completes the reviewer');
      current = new ReviewState(slug, { round: 2, phase: 'fixing', disposition: 'REQUEST_CHANGES' });
      assert.equal(await completed(), true, 'an authoritative reviewer request for changes also completes the reviewer');
      return { agent: 'custom', invocation: null, result: { status: 0 } };
    },
  });
  await ports.agents.launch({ role: 'reviewer', agent: 'custom', exclude: ['codex'],
    prompt: { reviewer: 'custom', implementer: 'codex', attempt: 2, reviewBaseline: undefined, integrationRepair: '' } });
  assert.equal(launched, 1, 'the production launch must exercise the completion assertions');
});

test('a reviewer route launches with its exact route unpinned and only for its own family (TASK-2892.02)', async t => {
  const root = registeredMkdtemp('review-route-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const route = { agent: 'opencode', provider: 'opencode', model: 'deepseek-v4.1-flash-free' };
  const launches: Array<Record<string, unknown>> = [];
  const ports = createReviewLoopPorts('review-route', { executionContext: missionExecutionContext({ missionId: 'review-route', missionWorktree: root }) }, {
    isProviderEnabled: () => false, readReviewState: async () => null, log: () => {}, error: () => {},
    preferredReviewer: 'opencode', preferredReviewerRoute: route,
    startAgent: async (_step, options) => {
      launches.push({ agent: options?.agent, agentRoute: options?.agentRoute, pinnedAgent: options?.pinnedAgent });
      return { agent: String(options?.agent), invocation: null, result: { status: 0 } };
    },
  });
  for (const agent of ['opencode', 'claude']) {
    await ports.agents.launch({ role: 'reviewer', agent, exclude: ['codex'], pinnedAgent: true });
  }
  assert.deepEqual(launches, [{ agent: 'opencode', agentRoute: route, pinnedAgent: false },
    { agent: 'claude', agentRoute: undefined, pinnedAgent: true }]);
});

// Regression provenance: TASK-2335.
/**
 * TASK-2335: Reproduce the task-2322.12 reviewer-selection regression.
 *
 * Regression: review selection returns a same-family reviewer (self-review)
 * instead of applying the configured policy and selecting a reviewer from a
 * different agent family than the PR author.
 *
 * This test exercises the actual launch path: the real `selectAgent` function
 * from `launcher-selection.ts` (via `src/adapters/agents/launcher-selection.ts`),
 * called with the same arguments the review-loop uses:
 *   selectAgent('review', { exclude: new Set([implementer]) })
 *
 * The review-loop does NOT pass a `config` parameter — selectAgent reads from
 * the default `config/agents.json` on disk. The test verifies this path
 * correctly excludes the author family and selects a cross-family reviewer.
 * It also covers the documented no-cross-family fallback.
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const originalRandom = Math.random;
const originalPath = environment.PATH;
const originalWorkflowAgent = environment.WORKFLOW_AGENT;
const originalCodexHome = environment.CODEX_HOME;

// Exercise the real configured selector with injected external launcher boundaries.
// Each case owns its availability policy; no child process or PATH fixture is needed.
function availableLaunchers(_tmpRoot: string) {
  const available = new Set(['codex', 'claude', 'gemini', 'opencode', 'vibe']);
  setCommandPathProbe((name: string) => available.has(name) ? name : null);
  setLauncherHealthProbe(() => ({ ok: true as const }));
}

test.afterEach(() => {
  environment.PATH = originalPath;
  if (originalCodexHome === undefined) delete environment.CODEX_HOME;
  else environment.CODEX_HOME = originalCodexHome;
  if (originalWorkflowAgent === undefined) delete environment.WORKFLOW_AGENT;
  else environment.WORKFLOW_AGENT = originalWorkflowAgent;
  setCommandPathProbe((name: string) => name);
  setLauncherHealthProbe(() => ({ ok: true as const }));
  Math.random = originalRandom;
});

// =============================================================================
// CP-1: production regression boundary — handoff persists the first reviewer
// =============================================================================

test("review preparation persists a configured cross-family reviewer instead of the PR author", () => {
  const calls: (["eligible", string] | ["select", string, readonly string[]])[] = [];
  const assignment = resolveReviewPreparationReviewAssignment('claude', {
    worktree: '/tmp/task-2335',
    eligibleAgentsForStepFn: (step: string) => {
      calls.push(['eligible', step] as const);
      return ['codex', 'claude', 'custom', 'vibe'];
    },
    selectAgentFn: (step: string, options: { exclude: Set<string> }) => {
      calls.push(['select', step, [...options.exclude]] as const);
      return 'custom';
    }
  });

  assert.equal(assignment.implementer, 'claude');
  assert.equal(assignment.reviewer, 'custom');
  assert.deepEqual(assignment.reviewerEligibility.reviewers, ['codex', 'claude', 'custom', 'vibe']);
  assert.deepEqual(calls, [
    ['eligible', 'review'],
    ['select', 'review', ['claude']]
  ]);
});

test("review preparation uses same-family reviewer only when cross-family selection is exhausted", () => {
  const assignment = resolveReviewPreparationReviewAssignment('codex', {
    eligibleAgentsForStepFn: () => ['codex'],
    selectAgentFn: () => {
      throw new AgentPoolExhaustedError('review', 'cross-family reviewer pool exhausted');
    }
  });

  assert.equal(assignment.implementer, 'codex');
  assert.equal(assignment.reviewer, 'codex');
  assert.deepEqual(assignment.reviewerEligibility.reviewers, ['codex']);
});

test('reviewer selection excludes the entire implementer family for an exact route (px-0097.05)', t => {
  const worktree = registeredMkdtemp('review-exact-implementer-');
  t.after(() => fs.rmSync(worktree, { recursive: true, force: true }));
  const configuration = resolveConfiguration({ PARALLIX_HOME: worktree });
  const config = { steps: { review: { eligible: ['opencode', 'claude'] } } };
  const assignment = resolveReviewPreparationReviewAssignment('opencode', {
    worktree,
    eligibleAgentsForStepFn: () => config.steps.review.eligible,
    selectAgentFn: (step, options) => selectAgent(step, { ...options, configuration, config, checkAvailability: false }),
  });
  assert.equal(assignment.implementer, 'opencode');
  assert.equal(assignment.reviewer, 'claude');
});

// =============================================================================
// CP-1 / CP-3: selectAgent cross-family exclusion (injected launcher probes)
// =============================================================================
// These tests call the real `selectAgent` with the same arguments the
// review-loop uses: selectAgent('review', { exclude: new Set([implementer]) }).
// They do NOT pass a `config` parameter — selectAgent reads from the default
// config/agents.json on disk, matching the production code path.

test('selectAgent review selection excludes the author family and picks a cross-family reviewer (injected launcher probes)', () => {
  const tmpRoot = registeredMkdtemp('task-2335-repro-');
  try {
    availableLaunchers(tmpRoot);
    delete environment.WORKFLOW_AGENT;

    // Author/implementer is in family 'codex'.
    // selectAgent('review', { exclude: new Set(['codex']) }) is called WITHOUT
    // a config parameter — it reads config/agents.json from disk, which has
    // review eligible: ['codex', 'claude', 'custom', 'vibe'].
    // The pool after exclusion should be ['claude', 'custom', 'vibe'].
    const implementer = 'codex';
    const selected = selectAgent('review', { configuration: resolveConfiguration(environment),
      exclude: new Set([implementer]),
      // Skip the git main-worktree lookup in config scoping (subprocess per call).
      mainWorktreePath: null
    });

    assert.notEqual(
      selected,
      implementer,
      `selectAgent must NOT return the implementer family "${implementer}" as reviewer`
    );
    assert.ok(
      ['claude', 'custom', 'vibe'].includes(selected),
      `selectAgent must return an eligible cross-family reviewer; got "${selected}"`
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('selectAgent review selection with multiple runs always excludes the author family', () => {
  const tmpRoot = registeredMkdtemp('task-2335-repro-multi-');
  try {
    availableLaunchers(tmpRoot);
    delete environment.WORKFLOW_AGENT;

    const implementer = 'claude';
    // Run multiple times to verify randomness does not accidentally return the implementer.
    // Calls real selectAgent WITHOUT config parameter (production path).
    const iterations = 3;
    for (let i = 0; i < iterations; i++) {
      const selected = selectAgent('review', { configuration: resolveConfiguration(environment),
        exclude: new Set([implementer]),
        // Skip the git main-worktree lookup in config scoping (subprocess per call).
        mainWorktreePath: null
      });
      assert.notEqual(
        selected,
        implementer,
        `iteration ${i}: selectAgent must NOT return the implementer family "${implementer}" as reviewer`
      );
      assert.ok(
        ['codex', 'custom', 'vibe'].includes(selected),
        `iteration ${i}: selectAgent must return an eligible cross-family agent; got "${selected}"`
      );
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('selectAgent uses configured random selection over the eligible cross-family set', () => {
  const tmpRoot = registeredMkdtemp('task-2335-repro-random-');
  try {
    availableLaunchers(tmpRoot);
    delete environment.WORKFLOW_AGENT;

    // Stub Math.random to control which index is selected.
    // With pool = ['codex', 'custom', 'vibe'] (claude excluded),
    // Math.random() * 3 at 0.1 picks index 0 (codex), 0.6 picks index 1 (custom).
    const originalRandom = Math.random;

    // Force index 0 selection
    Math.random = () => 0.1;
    const selected0 = selectAgent('review', { configuration: resolveConfiguration(environment),
      exclude: new Set(['claude']),
      mainWorktreePath: null
    });
    assert.equal(selected0, 'codex', 'controlled random should pick first cross-family candidate');

    // Force index 1 selection
    Math.random = () => 0.6;
    const selected1 = selectAgent('review', { configuration: resolveConfiguration(environment),
      exclude: new Set(['claude']),
      mainWorktreePath: null
    });
    assert.equal(selected1, 'custom', 'controlled random should pick second cross-family candidate');

    Math.random = originalRandom;
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// =============================================================================
// CP-1 / CP-4: No-cross-family fallback
// =============================================================================

test('selectAgent throws when all eligible agents are excluded (no-cross-family fallback)', () => {
  const tmpRoot = registeredMkdtemp('task-2335-repro-fallback-');
  try {
    availableLaunchers(tmpRoot);
    delete environment.WORKFLOW_AGENT;

    // config/agents.json has review eligible: ['codex', 'claude', 'custom', 'qwen', 'vibe'].
    // Excluding all five should throw "All eligible agents ... are exhausted".
    assert.throws(
      () => selectAgent('review', { configuration: resolveConfiguration(environment),
        exclude: new Set(['codex', 'claude', 'custom', 'qwen', 'vibe']),
        mainWorktreePath: null
      }),
      { message: /All eligible agents for step "review" are exhausted/ }
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// =============================================================================
// CP-3: Review-loop path — reviewer selection excludes the author family
// =============================================================================
// The application reviewer-selection policy nominates through the routing
// port with the implementer excluded. The port here wraps the real selectAgent
// so the production config-reading and launcher-availability logic is
// exercised.

function routingOver(nominate: (_excluded: ReadonlySet<string>) => string, status: (_agent: string) => { supported: boolean; detail: string }): ReviewerRoutingPort {
  return { eligibleFamilies: () => ['codex', 'claude', 'custom', 'vibe'], launcherStatus: status, nominate, runtimeMatrix: () => [] };
}

function selectFor(implementer: string, routing: ReviewerRoutingPort, logs: string[]) {
  return selectReviewer({ implementer, isContinue: false, persisted: null, dryRun: true, providerEnabled: false, slug: 'task-999' }, routing, reviewLoopReporter({ log: msg => logs.push(msg), error: msg => logs.push(msg) }));
}

test('review-loop reviewer selection excludes the author family (review-loop path)', () => {
  const tmpRoot = registeredMkdtemp('task-2335-repro-loop-');
  const originalRandom = Math.random;
  try {
    availableLaunchers(tmpRoot);
    delete environment.WORKFLOW_AGENT;
    const logs: string[] = [];
    let selectAgentCallArgs: { value: { step: string; exclude: string[] } | null } = { value: null };
    // Stub Math.random so selectAgent returns a deterministic agent.
    Math.random = () => 0.33;
    const selected = selectFor('codex', routingOver(excluded => {
      selectAgentCallArgs.value = { step: 'review', exclude: [...excluded] };
      // Real selectAgent — reads config/agents.json from disk.
      return selectAgent('review', { configuration: resolveConfiguration(environment), exclude: new Set(excluded), mainWorktreePath: null });
    }, agent => ({ supported: true, detail: agent })), logs);

    assert.ok(selectAgentCallArgs.value, 'the selector should have been asked during reviewer selection');
    assert.ok(selectAgentCallArgs.value.exclude.includes('codex'), `exclude set should contain the implementer 'codex'; got: ${JSON.stringify(selectAgentCallArgs.value.exclude)}`);
    assert.notEqual(selected?.reviewer, 'codex', `selected reviewer must NOT be the implementer family 'codex'; got '${selected?.reviewer}'`);
    assert.ok(['claude', 'custom', 'vibe'].includes(selected!.reviewer), `selected reviewer must be an eligible cross-family agent; got '${selected?.reviewer}'`);
  } finally {
    Math.random = originalRandom;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// =============================================================================
// CP-4: Review-loop single-family fallback path
// =============================================================================
// When no different-family reviewer is runnable, reviewer selection falls back
// to the implementer (single-family-fallback). The selector and the launcher
// status share one availability seam: commandPathProbe only finds codex.

test('review-loop single-family fallback when no cross-family reviewer is runnable', () => {
  const tmpRoot = registeredMkdtemp('task-2335-repro-sff-');
  try {
    setCommandPathProbe((name: string) => name === 'codex' ? name : null);
    setLauncherHealthProbe(() => ({ ok: true as const }));
    delete environment.WORKFLOW_AGENT;
    const logs: string[] = [];
    let selectAgentThrew = false;
    const selected = selectFor('codex', routingOver(excluded => {
      try {
        // Real selectAgent: every cross-family launcher is unavailable.
        return selectAgent('review', { configuration: resolveConfiguration(environment), exclude: new Set(excluded), worktree: tmpRoot, mainWorktreePath: null });
      } catch (err) {
        selectAgentThrew = true;
        throw err;
      }
    }, agent => workflowLauncherStatus(agent, tmpRoot, resolveConfiguration(environment))), logs);

    assert.ok(selectAgentThrew, 'selectAgent should throw when no cross-family agent has a working launcher');
    assert.equal(selected?.reviewerSource, 'single-family-fallback');
    assert.ok(logs.some(l => l.includes('Single-family fallback')), `Expected single-family fallback log message; logs: ${logs.join(' | ')}`);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
