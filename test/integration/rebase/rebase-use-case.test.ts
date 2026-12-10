import { MissionLifecycleService } from '../../../src/application/mission-lifecycle-service.js';
import { fixtureMission, inMemoryTransitionStore } from '../../fixtures/mission-builders.js';
import { reviewStateWriterFixture } from '../../helpers/review-state-writer.js';
import { rebaseWorkflowFixture, resolveRebasePrompt } from '../../helpers/rebase-workflow-fixture.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { setLogger } from '../../../src/application/presentation/cli-format.js';
import { RebaseCommandUseCase } from '../../../src/application/rebase-command-use-case.js';
import type { GitCommandResult, RebaseWorkflowPort } from '../../../src/application/ports/rebase-workflow.js';
import {
  createRebaseCommand,
  createRebaseCommandForUseCase,
  parseRebaseCliRequest,
  renderUnknownRebaseOptions,
} from '../../../src/interfaces/cli/rebase.js';

const OK: GitCommandResult = { status: 0, stdout: '', stderr: '' };

/** Strip the leading `-C <root>` / `-c <key=value>` globals so index 0 is the subcommand. */
function subcommand(args: string[]): string[] {
  let index = 0;
  while (index + 1 < args.length && (args[index] === '-C' || args[index] === '-c')) { index += 2; }
  return args.slice(index);
}

interface Harness {
  port: RebaseWorkflowPort;
  lines: string[];
  gitCalls: string[][];
  exitCodes: number[];
  agentLaunches: Array<{ step: string; options: Record<string, unknown> }>;
  pushes: number;
}

/**
 * Fully mocked `RebaseWorkflowPort`. Every method is a double, so these tests
 * exercise the application workflow with no real git, Forgejo, agent, backlog,
 * or filesystem access.
 */
function harness(overrides: Partial<RebaseWorkflowPort> = {}): Harness {
  const lines: string[] = [];
  const gitCalls: string[][] = [];
  const exitCodes: number[] = [];
  const agentLaunches: Array<{ step: string; options: Record<string, unknown> }> = [];
  const state = { pushes: 0 };
  const port: RebaseWorkflowPort = rebaseWorkflowFixture({
    git: (args: string[]) => { gitCalls.push(args); return OK; },
    detectRebaseState: () => ({ inProgress: false, unmergedFiles: [] }),
    getCurrentBranch: () => 'mission/task-2332.12',

    cwd: () => '/repo',
    resolveExecutionContext: slug => ({ ok: true, context: { missionId: slug, missionWorktree: '/worktree',
      missionBranch: `mission/${slug}`, baseWorktree: '/repo', baseBranch: 'main' } }),
    inferSlug: (explicitSlug?: string) => explicitSlug ?? 'task-2332.12',
    findMissionDir: () => '/worktree/missions/task-2332.12',
    findMissionArea: () => 'docs',
    conventionalWorktreePath: () => '/worktrees/task-2332.12',
    missionBranchName: () => 'mission/task-2332.12',
    missionConflictPathPrefix: () => 'missions/task-2332.12/',

    startAgent: async (step: string, options: Record<string, unknown>) => {
      agentLaunches.push({ step, options: { ...options, prompt: await resolveRebasePrompt(options.prompt, options.agent) } });
      return { agent: 'test-agent', result: { status: 0 } };
    },
    selectAgent: () => 'test-agent',
    workflowLauncherStatus: (_agent: string) => ({ supported: true, agent: 'test-agent' }),
    applyAgentFallback: async () => 'test-agent',

    createPr: () => { state.pushes += 1; return { ok: true as const }; },
    readToken: () => 'token',
    resolveForgejoUser: (user: string | null) => user ?? 'tester',
    fetchReviewBranch: () => OK,

    resolveTaskFile: () => ({ ok: true as const, taskFile: '/worktree/backlog/tasks/task-2332.12.md', task: {} }),
    getTaskImplementer: () => 'tester',
    transitionTask: async () => undefined,

    resolveReviewIdentity: () => ({ forgejoUser: 'tester' }),
    readReviewState: async () => ({ metadata: {} }),
    writeReviewState: reviewStateWriterFixture(() => {}),
    persistReviewState: async () => ({ outcome: 'committed' }),

    isForgejoReviewEnabled: () => false,

    formatVerificationCommand: () => 'npm test',

    resolveConflictsForMission: () => ({ ok: true as const, conflictFiles: [], missionSpecificFiles: [], sharedFiles: [] }),

    missionServices: null,
    exit: (code: number) => { exitCodes.push(code); },
    ...overrides,
  });
  return {
    port, lines, gitCalls, exitCodes, agentLaunches,
    get pushes() { return state.pushes; },
  };
}

/** Run the use case with the workflow's terminal output captured. */
async function run(h: Harness, args: string[] = ['task-2332.12']): Promise<void> {
  const previous = setLogger({ log: (...parts: unknown[]) => h.lines.push(parts.join(' ')) });
  try {
    await new RebaseCommandUseCase(h.port).execute(args);
  } finally {
    setLogger(previous);
  }
}

test('rebase use case completes a clean rebase through mocked ports', async () => {
  const h = harness();
  await run(h);
  assert.deepEqual(h.exitCodes, [0]);
  assert.match(h.lines.join('\n'), /Rebase completed cleanly/);
  assert.ok(h.gitCalls.some(args => subcommand(args)[0] === 'merge-base' && subcommand(args)[1] === '--is-ancestor'),
    'the clean path must verify the local base ancestry postcondition');
});

test('shared rebase owner retains distinct no-op and clean observation cycles (TASK-2835)', async () => {
  const observations: import('../../../src/application/ports/rebase-workflow.js').RebaseObservationInput[] = [];
  let revision = 'before';
  const h = harness({
    newRebaseObservationId: (() => { let id = 0; return () => `rebase-${++id}`; })(),
    observeRebase: async value => { observations.push(value); },
    git: (args: string[]) => {
      const tail = subcommand(args);
      if (tail[0] === 'rev-parse') { return { ...OK, stdout: `${revision}\n` }; }
      if (tail[0] === 'rebase') { revision = observations.at(-1)?.id === 'rebase-2' ? 'after' : revision; }
      return OK;
    },
  });
  await run(h);
  await run(h);
  assert.deepEqual(observations.map(value => [value.id, value.outcome]), [
    ['rebase-1', 'running'], ['rebase-1', 'no-op'], ['rebase-2', 'running'], ['rebase-2', 'clean'],
  ]);
  assert.equal(new Set(observations.map(value => value.id)).size, 2, 'identical revisions do not collapse distinct cycles');
});

test('shared rebase owner retains conflict then resolved snapshots under one identity (TASK-2835)', async () => {
  const conflicted = 'missions/task-2332.12/CP-1.md';
  const observations: import('../../../src/application/ports/rebase-workflow.js').RebaseObservationInput[] = [];
  const h = harness({
    newRebaseObservationId: () => 'rebase-conflict-1',
    observeRebase: async value => { observations.push(value); },
    git: (args: string[]) => {
      const tail = subcommand(args);
      if (tail[0] === 'rev-parse') { return { ...OK, stdout: 'revision\n' }; }
      if (tail[0] === 'rebase' && tail[1] === 'main') {
        return { failureReason: { version: 1, code: 'git-conflict', source: 'git' }, status: 1, stdout: '', stderr: `CONFLICT (content): Merge conflict in ${conflicted}\n` };
      }
      return OK;
    },
    resolveConflictsForMission: () => ({ ok: true, conflictFiles: [conflicted], missionSpecificFiles: [conflicted], sharedFiles: [] }),
  });
  await run(h);
  assert.deepEqual(observations.map(value => value.outcome), ['running', 'conflict', 'resolved']);
  assert.ok(observations.every(value => value.id === 'rebase-conflict-1'));
  assert.deepEqual(observations.at(-1)?.conflicts, [conflicted]);
  assert.deepEqual(observations.map(value => value.dependencies), [
    [], ['rebase:rebase-conflict-1:1:running'], ['rebase:rebase-conflict-1:1:conflict'],
  ]);
});

test('resume-in-place keeps one observation identity and distinct conflict attempts (TASK-2835 review F9)', async () => {
  const conflicted = 'missions/task-2332.12/CP-1.md';
  const observations: import('../../../src/application/ports/rebase-workflow.js').RebaseObservationInput[] = [];
  let continues = 0;
  const h = harness({
    newRebaseObservationId: () => 'rebase-resumed-1',
    observeRebase: async value => { observations.push(value); },
    detectRebaseState: () => ({ inProgress: continues === 1, unmergedFiles: continues === 1 ? [conflicted] : [] }),
    git: (args: string[]) => {
      const tail = subcommand(args);
      if (tail[0] === 'rev-parse') { return { ...OK, stdout: 'revision\n' }; }
      if (tail[0] === 'rebase' && tail[1] === 'main') {
        return { failureReason: { version: 1, code: 'git-conflict', source: 'git' }, status: 1, stdout: '',
          stderr: `CONFLICT (content): Merge conflict in ${conflicted}\n` };
      }
      if (tail[0] === 'rebase' && tail[1] === '--continue') {
        continues += 1;
        return continues === 1
          ? { failureReason: { version: 1, code: 'git-conflict', source: 'git' }, status: 1, stdout: '',
            stderr: `CONFLICT (content): Merge conflict in ${conflicted}\n` }
          : OK;
      }
      return OK;
    },
    resolveConflictsForMission: () => ({ ok: true, conflictFiles: [conflicted], missionSpecificFiles: [conflicted], sharedFiles: [] }),
  });

  await run(h);

  assert.deepEqual(observations.map(value => [value.id, value.attempt, value.outcome]), [
    ['rebase-resumed-1', 1, 'running'],
    ['rebase-resumed-1', 1, 'conflict'],
    ['rebase-resumed-1', 2, 'conflict'],
    ['rebase-resumed-1', 2, 'resolved'],
  ]);
  assert.deepEqual(h.exitCodes, [0]);
});

for (const [kind, status, diagnostic] of [
  ['git-behind', 128, 'fatal: invalid upstream'],
  ['git-dirty', 1, 'error: cannot rebase: You have unstaged changes.\nerror: Please commit or stash them.'],
] as const) {
  test(`shared rebase owner retains a non-conflict terminal and the Git blocker before exit (${kind}, TASK-2835, PX-0095.11)`, async () => {
    const observations: import('../../../src/application/ports/rebase-workflow.js').RebaseObservationInput[] = [];
    const stops: string[] = [];
    const h = harness({
      newRebaseObservationId: () => 'rebase-failed-1',
      observeRebase: async value => { observations.push(value); },
      git: (args: string[]) => subcommand(args)[0] === 'rebase'
        ? { status, stdout: '', stderr: diagnostic, failureReason: { version: 1, code: kind, source: 'git' } }
        : { ...OK, stdout: subcommand(args)[0] === 'rev-parse' ? 'revision\n' : '' },
      exit: code => { stops.push(`exit ${code}`); },
    });
    const command = new RebaseCommandUseCase(h.port, async blocker => { stops.push(blocker); });
    await command.execute(['task-2332.12']);
    assert.deepEqual(observations.map(value => value.outcome), ['running', 'failed']);
    assert.equal(observations.at(-1)?.revisionAfter, 'revision');
    assert.deepEqual(stops, [diagnostic, 'exit 1']);
  });
}

test('dirty mission rebase reports the checkout and entry to retry before any sequencer starts (PX-0062.04)', async () => {
  for (const [stage, command] of [
    ['direct-rebase', 'rebase'], ['pre-review-rebase', 'review'], ['integration-rebase', 'integrate'],
  ] as const) {
    const raw = 'fel: kan inte rebase: Du har oköade ändringar.\nfel: Checka in eller använd ”stash” på dem.';
    const stops: string[] = [];
    const h = harness({
      rebaseObservationStage: stage,
      git: args => {
        const [operation] = subcommand(args);
        if (operation === 'status') {
          assert.equal(args[1], '/worktree');
          return { ...OK, stdout: ' M feature.txt\0' };
        }
        return operation === 'rebase' ? { ...OK, status: 1, stderr: raw } : OK;
      },
      onFailure: failure => { stops.push(failure.output); },
    });
    await run(h);
    const output = h.lines.join('\n');
    assert.deepEqual(h.exitCodes, [1]);
    assert.deepEqual(h.agentLaunches, []);
    assert.match(output, /checkout \/worktree has tracked changes/);
    assert.match(output, new RegExp(`px ${command} task-2332.12`));
    assert.doesNotMatch(output, /git rebase --abort/);
    assert.equal(stops.length, 1);
    assert.ok(stops[0].includes(raw));
    assert.match(stops[0], new RegExp(`px ${command} task-2332.12`));
  }
});

test('rebase use case auto-resolves mission-specific conflicts with --theirs', async () => {
  const conflicted = 'missions/task-2332.12/CP-1.md';
  const gitCalls: string[][] = [];
  const h = harness({
    git: (args: string[]) => {
      gitCalls.push(args);
      const tail = subcommand(args);
      if (tail[0] === 'rebase' && tail[1] === 'main') {
        return { signal: null,  failureReason: { version: 1, code: 'git-conflict', source: 'git' }, status: 1, stdout: '', stderr: `CONFLICT (content): Merge conflict in ${conflicted}\n` };
      }
      return OK;
    },
    resolveConflictsForMission: () => ({
      ok: true as const,
      conflictFiles: [conflicted],
      missionSpecificFiles: [conflicted],
      sharedFiles: [],
    }),
  });
  await run(h);
  assert.deepEqual(h.exitCodes, [0]);
  assert.ok(gitCalls.some(args => subcommand(args).join(' ') === `checkout --theirs ${conflicted}`),
    'mission-owned conflicts must be resolved with --theirs');
  assert.match(h.lines.join('\n'), /Mission-specific conflicts resolved/);
});

test('rebase use case launches an agent for shared-file conflicts', async () => {
  const shared = 'src/adapters/git/git.ts';
  let paused = false;
  const h = harness({
    detectRebaseState: () => ({ inProgress: paused, unmergedFiles: paused ? [shared] : [] }),
    git: (args: string[]) => {
      const tail = subcommand(args);
      if (tail[0] === 'rebase' && tail[1] === 'main') {
        paused = true;
        return { signal: null,  failureReason: { version: 1, code: 'git-conflict', source: 'git' }, status: 1, stdout: '', stderr: `CONFLICT (content): Merge conflict in ${shared}\n` };
      }
      return OK;
    },
    resolveConflictsForMission: () => ({
      ok: true as const,
      conflictFiles: [shared],
      missionSpecificFiles: [],
      sharedFiles: [shared],
    }),
  });
  const launch = h.port.startAgent;
  h.port.startAgent = async (step, options) => { const result = await launch(step, options); paused = false; return result; };
  await run(h);
  assert.deepEqual(h.exitCodes, [0]);
  assert.equal(h.agentLaunches.length, 1);
  assert.equal(h.agentLaunches[0].step, 'conflict-resolution');
  assert.equal(h.agentLaunches[0].options.sessionPolicy, 'fresh-ephemeral');
  assert.match(String(h.agentLaunches[0].options.prompt), new RegExp(shared.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(h.lines.join('\n'), /completed conflict resolution/);
});

test('base advancement during conflict resolution rebases again without another agent attempt (PX-0030)', async () => {
  const shared = 'src/adapters/git/git.ts';
  let baseRevision = 'base-1';
  let rebaseRuns = 0;
  let paused = false;
  let ancestryChecks = 0;
  const h = harness({
    detectRebaseState: () => ({ inProgress: paused, unmergedFiles: paused ? [shared] : [] }),
    git: (args: string[]) => {
      const tail = subcommand(args);
      if (tail[0] === 'rev-parse' && (tail[1] === 'main' || tail.join(' ') === 'rev-parse --verify main')) {
        return { ...OK, stdout: `${baseRevision}\n` };
      }
      if (tail[0] === 'rev-parse' && tail[1] === 'HEAD') { return { ...OK, stdout: 'mission-head\n' }; }
      if (tail[0] === 'merge-base' && tail[1] === '--is-ancestor' && tail[2] === 'main') {
        ancestryChecks += 1;
        return ancestryChecks === 1 ? { ...OK, status: 1 } : OK;
      }
      if (tail[0] === 'merge-base' && tail[1] === '--is-ancestor' && tail[2] === 'base-1' && tail[3] === 'base-2') { return OK; }
      if (tail[0] === 'rebase' && tail[1] === 'main') {
        rebaseRuns += 1;
        if (rebaseRuns === 1) {
          paused = true;
          return { ...OK, failureReason: { version: 1, code: 'git-conflict', source: 'git' }, status: 1,
            stderr: `CONFLICT (content): Merge conflict in ${shared}\n` };
        }
      }
      return OK;
    },
    resolveConflictsForMission: () => ({ ok: true, conflictFiles: [shared], missionSpecificFiles: [], sharedFiles: [shared] }),
  });
  const launch = h.port.startAgent;
  h.port.startAgent = async (step, options) => {
    const result = await launch(step, options);
    paused = false;
    baseRevision = 'base-2';
    return result;
  };

  await run(h);

  assert.deepEqual(h.exitCodes, [0]);
  assert.equal(rebaseRuns, 2, 'the advanced base gets a fresh mechanical rebase');
  assert.equal(h.agentLaunches.length, 1, 'the base race does not spend another agent-repair attempt');
  assert.match(h.lines.join('\n'), /advanced during the rebase.*same review round/);
  assert.doesNotMatch(h.lines.join('\n'), /Rebase postcondition failed/);
});

test('each fresh rebase records under its own reflog action across a base advance (PX-0087)', async () => {
  let baseRevision = 'base-1';
  let ancestryChecks = 0;
  const rebaseActions: Array<unknown> = [];
  const recorded: string[][] = [];
  const h = harness({
    recordFastForward: (_root, branch, action) => { recorded.push([branch, action]); },
    git: (args: string[], options?: Record<string, unknown>) => {
      const tail = subcommand(args);
      if (tail[0] === 'rev-parse' && (tail[1] === 'main' || tail.join(' ') === 'rev-parse --verify main')) { return { ...OK, stdout: `${baseRevision}\n` }; }
      if (tail[0] === 'merge-base' && tail[1] === '--is-ancestor' && tail[2] === 'main') {
        ancestryChecks += 1;
        return ancestryChecks === 1 ? { ...OK, status: 1 } : OK;
      }
      if (tail[0] === 'rebase' && tail[1] === 'main') {
        rebaseActions.push((options?.env as Record<string, string> | undefined)?.GIT_REFLOG_ACTION);
        baseRevision = 'base-2';
      }
      return OK;
    },
  });

  await run(h);

  assert.deepEqual(h.exitCodes, [0]);
  assert.equal(rebaseActions.length, 2);
  assert.match(String(rebaseActions[0]), /^px-rebase-/);
  assert.notEqual(rebaseActions[0], rebaseActions[1], 'every invocation proves its own branch update');
  assert.deepEqual(recorded, [['mission/task-2332.12', String(rebaseActions[0])], ['mission/task-2332.12', String(rebaseActions[1])]]);
});

test('a rebase whose base postcondition fails records no edge (PX-0087)', async () => {
  const recorded: string[] = [];
  const h = harness({
    recordFastForward: (_root, _branch, action) => { recorded.push(action); },
    git: (args: string[]) => {
      const tail = subcommand(args);
      if (tail[0] === 'merge-base' && tail[1] === '--is-ancestor' && tail[2] === 'main') { return { ...OK, status: 1 }; }
      return OK;
    },
  });
  await run(h);
  assert.deepEqual(h.exitCodes, [1]);
  assert.deepEqual(recorded, []);
});

/** Harness variant whose shared-file conflict forces the agent-assisted path. */
function sharedConflictHarness(shared: string, overrides: Partial<RebaseWorkflowPort> = {}): Harness {
  return harness({
    git: (args: string[]) => {
      const tail = subcommand(args);
      if (tail[0] === 'rebase' && tail[1] === 'main') {
        return { signal: null,  failureReason: { version: 1, code: 'git-conflict', source: 'git' }, status: 1, stdout: '', stderr: `CONFLICT (content): Merge conflict in ${shared}\n` };
      }
      return OK;
    },
    resolveConflictsForMission: () => ({
      ok: true as const,
      conflictFiles: [shared],
      missionSpecificFiles: [],
      sharedFiles: [shared],
    }),
    ...overrides,
  });
}

test('rebase use case prefers the recorded mission implementer for shared-file conflicts', async () => {
  const shared = 'src/adapters/git/git.ts';
  const h = sharedConflictHarness(shared, {
    getTaskImplementer: () => 'vibe',
    selectAgent: () => 'pool-selected',
  });
  await run(h);

  assert.deepEqual(h.exitCodes, [0]);
  assert.equal(h.agentLaunches.length, 1);
  // SC2: the conflict launch carries the implementer, not a pool selection.
  assert.equal(h.agentLaunches[0].options.agent, 'vibe');
  // SC7: usage stays attributable to (conflict-resolution stage, implementer role).
  assert.equal(h.agentLaunches[0].options.slug, 'task-2332.12');
  assert.equal(h.agentLaunches[0].options.role, 'implementer');
  // AC #3: no substitute family may be selected after a failure.
});

test('rebase use case keeps the implementer recorded before rebase rewrites task metadata', async () => {
  const shared = 'src/adapters/git/git.ts';
  let rebased = false;
  const h = sharedConflictHarness(shared, {
    git: (args: string[]) => {
      const tail = subcommand(args);
      if (tail[0] === 'rebase' && tail[1] === 'main') {
        rebased = true;
        return { signal: null,  failureReason: { version: 1, code: 'git-conflict', source: 'git' }, status: 1, stdout: '', stderr: `CONFLICT (content): Merge conflict in ${shared}\n` };
      }
      return OK;
    },
    getTaskImplementer: () => rebased ? null : 'codex',
  });
  await run(h);

  assert.equal(h.agentLaunches.length, 1);
  assert.equal(h.agentLaunches[0].options.agent, 'codex');
});

test('conflict resolution launch failures record terminal failed observations (TASK-2835 review F9)', async () => {
  const shared = 'src/adapters/git/git.ts';
  const observations: import('../../../src/application/ports/rebase-workflow.js').RebaseObservationInput[] = [];
  const h = sharedConflictHarness(shared, {
    getTaskImplementer: () => 'vibe',
    newRebaseObservationId: () => 'failed-resolution',
    observeRebase: async observation => { observations.push(observation); },
    startAgent: async () => {
      throw Object.assign(
        new Error('All eligible agents exhausted: Agent "vibe" launcher is not available'),
        { kind: 'agent-pool-exhausted' },
      );
    },
  });
  await run(h);

  // SC5: names the implementer family and leaves a recoverable git state.
  // Non-usage-block launcher failure: the rebase path reports the failure and
  // points at the abort recovery. The old hard-refusal "does not substitute
  // another agent family" phrase was removed by task-2494.
  assert.deepEqual(h.exitCodes, [1]);
  const output = h.lines.join('\n');
  assert.match(output, /vibe/);
  assert.match(output, /cannot run conflict resolution/);
  assert.match(output, /git rebase --abort/);
  assert.deepEqual(observations.map(observation => observation.outcome), ['running', 'conflict', 'failed']);
  assert.deepEqual(observations.at(-1)?.dependencies, ['rebase:failed-resolution:1:conflict']);
});

test('rebase use case exits non-zero when the mission has no recorded implementer', async () => {
  const shared = 'src/adapters/git/git.ts';
  const observations: import('../../../src/application/ports/rebase-workflow.js').RebaseObservationInput[] = [];
  const h = sharedConflictHarness(shared, {
    resolveTaskFile: () => ({ ok: false as const }),
    getTaskImplementer: () => null,
    newRebaseObservationId: () => 'missing-implementer',
    observeRebase: async observation => { observations.push(observation); },
  });
  await run(h);

  assert.deepEqual(h.exitCodes, [1]);
  assert.equal(h.agentLaunches.length, 0, 'no agent may be launched without a recorded implementer');
  assert.match(h.lines.join('\n'), /no recorded implementer/i);
  assert.deepEqual(observations.map(observation => observation.outcome), ['running', 'conflict', 'failed']);
  assert.deepEqual(observations.at(-1)?.dependencies, ['rebase:missing-implementer:1:conflict']);
});

test('rebase use case passes any configured implementer family through unchanged', async () => {
  const shared = 'src/adapters/git/git.ts';
  for (const family of ['claude', 'codex', 'custom', 'vibe', 'future-family']) {
    const h = sharedConflictHarness(shared, { getTaskImplementer: () => family });
    await run(h);
    // AC #4: the conflict path adds no built-in family names.
    assert.equal(h.agentLaunches[0].options.agent, family);
  }
});

test('rebase use case bounces a hook failure through the kernel and completes when the re-run passes', async () => {
  // TASK-2377.05: the standalone hook-bounce policy is gone; the workflow calls
  // the rebound kernel, whose verify re-runs `git add -A` + `rebase --continue`.
  let continues = 0;
  const h = harness({
    git: (args: string[]) => {
      const tail = subcommand(args);
      if (tail[0] === 'rebase' && tail[1] === 'main') {
        return { failureReason: { version: 1, code: 'git-hook-failed', source: 'git', context: { hook: 'pre-commit' } }, signal: null,  status: 1, stdout: '', stderr: 'error: pre-commit hook failed' };
      }
      if (tail[0] === 'rebase' && tail[1] === '--continue') {
        continues += 1;
        return OK;
      }
      return OK;
    },
    missionServices: (() => {
      const store = inMemoryTransitionStore(fixtureMission('task-2332.12'));
      return async () => ({ store, lifecycle: new MissionLifecycleService(store) });
    })(),
  });
  await run(h);
  assert.equal(h.agentLaunches.length, 1, 'exactly one bounce launch');
  assert.equal(h.agentLaunches[0].step, 'act-on-review');
  assert.equal(continues, 1, 'the verify re-runs rebase --continue exactly once');
  assert.deepEqual(h.exitCodes, [0]);
  const output = h.lines.join('\n');
  assert.match(output, /GIT HOOK FAILURE/);
  assert.match(output, /Rebase completed after hook fix/);
});

test('rebase use case strands a hook failure after two failed rebase --continue re-runs', async () => {
  const laterDiagnostic = 'pre-commit hook failed: still failing after the fix';
  let continues = 0;
  const h = harness({
    git: (args: string[]) => {
      const tail = subcommand(args);
      if (tail[0] === 'rebase' && tail[1] === 'main') {
        return { failureReason: { version: 1, code: 'git-hook-failed', source: 'git', context: { hook: 'pre-commit' } }, signal: null,  status: 1, stdout: '', stderr: 'error: pre-commit hook failed: original diagnostic' };
      }
      if (tail[0] === 'rebase' && tail[1] === '--continue') {
        continues += 1;
        return { signal: null,  failureReason: { version: 1, code: 'git-hook-failed', source: 'git' }, status: 1, stdout: '', stderr: laterDiagnostic };
      }
      return OK;
    },
    missionServices: (() => {
      const store = inMemoryTransitionStore(fixtureMission('task-2332.12'));
      return async () => ({ store, lifecycle: new MissionLifecycleService(store) });
    })(),
  });
  await run(h);
  assert.equal(h.agentLaunches.length, 2, 'the per-occurrence budget is exactly two attempts');
  assert.equal(continues, 2, 'each attempt re-runs rebase --continue');
  assert.deepEqual(h.exitCodes, [1]);
  const output = h.lines.join('\n');
  assert.match(output, /attempt budget spent \(2\)/);
  assert.ok(output.includes(laterDiagnostic), 'the stranded report carries the last --continue diagnostic');
  assert.match(output, /Rebase still failed after implementer hook fix/);
  assert.match(output, /Recovery: git rebase --abort/);
});

test('rebase use case bounces a hook failure with no recorded implementer via a supported selection', async () => {
  // F1 (round 2): with no recorded assignee the hook path selects a fallback
  // implementer, then probes *that* agent with the real launcher-status
  // contract (workflowLauncherStatus(agent, worktree)). A supported selection
  // bounces; the probe must not throw with no agent argument.
  let continues = 0;
  const h = harness({
    resolveTaskFile: () => ({ ok: false as const }),
    getTaskImplementer: () => null,
    selectAgent: () => 'claude',
    workflowLauncherStatus: (agent: string) => ({ supported: agent === 'claude', agent }),
    git: (args: string[]) => {
      const tail = subcommand(args);
      if (tail[0] === 'rebase' && tail[1] === 'main') {
        return { failureReason: { version: 1, code: 'git-hook-failed', source: 'git', context: { hook: 'pre-commit' } }, signal: null,  status: 1, stdout: '', stderr: 'error: pre-commit hook failed' };
      }
      if (tail[0] === 'rebase' && tail[1] === '--continue') {
        continues += 1;
        return OK;
      }
      return OK;
    },
    missionServices: (() => {
      const store = inMemoryTransitionStore(fixtureMission('task-2332.12'));
      return async () => ({ store, lifecycle: new MissionLifecycleService(store) });
    })(),
  });
  await run(h);
  assert.equal(h.agentLaunches.length, 1, 'one bounce for the no-recorded-implementer hook failure');
  assert.equal(h.agentLaunches[0].options.agent, 'claude');
  assert.equal(continues, 1, 'the verify re-runs rebase --continue once');
  assert.deepEqual(h.exitCodes, [0]);
  assert.match(h.lines.join('\n'), /Rebase completed after hook fix/);
});

test('rebase use case strands a hook failure when no implementer is recorded and the selection is unsupported', async () => {
  // F1: an unsupported selection strands without launching and without throwing
  // on the no-arg probe that the old code used.
  const h = harness({
    resolveTaskFile: () => ({ ok: false as const }),
    getTaskImplementer: () => null,
    selectAgent: () => 'claude',
    workflowLauncherStatus: () => ({ supported: false, agent: null }),
    git: (args: string[]) => {
      const tail = subcommand(args);
      if (tail[0] === 'rebase' && tail[1] === 'main') {
        return { failureReason: { version: 1, code: 'git-hook-failed', source: 'git', context: { hook: 'pre-commit' } }, signal: null,  status: 1, stdout: '', stderr: 'error: pre-commit hook failed' };
      }
      return OK;
    },
    missionServices: (() => {
      const store = inMemoryTransitionStore(fixtureMission('task-2332.12'));
      return async () => ({ store, lifecycle: new MissionLifecycleService(store) });
    })(),
  });
  await run(h);
  assert.equal(h.agentLaunches.length, 0, 'no launch when the selected launcher is unsupported');
  assert.deepEqual(h.exitCodes, [1]);
  assert.match(h.lines.join('\n'), /cannot bounce the hook failure/i);
});

test('rebase use case bounces a hook failure raised by rebase --continue and resumes', async () => {
  // SC1: the `--continue` site collapses to one kernel call whose verify re-runs
  // that site's own `git add -A` + `git rebase --continue`.
  const conflicted = 'missions/task-2332.12/CP-1.md';
  let continues = 0;
  const h = harness({
    git: (args: string[]) => {
      const tail = subcommand(args);
      if (tail[0] === 'rebase' && tail[1] === 'main') {
        return { signal: null,  failureReason: { version: 1, code: 'git-conflict', source: 'git' }, status: 1, stdout: '', stderr: `CONFLICT (content): Merge conflict in ${conflicted}\n` };
      }
      if (tail[0] === 'rebase' && tail[1] === '--continue') {
        continues += 1;
        return continues === 1
          ? { failureReason: { version: 1, code: 'git-hook-failed', source: 'git', context: { hook: 'pre-commit' } }, status: 1, stdout: '', stderr: 'error: pre-commit hook failed' }
          : OK;
      }
      if (tail[0] === 'rebase' && tail[1] === '--show-current') { return OK; }
      return OK;
    },
    resolveConflictsForMission: () => ({
      ok: true as const, conflictFiles: [conflicted], missionSpecificFiles: [conflicted], sharedFiles: [],
    }),
    missionServices: (() => {
      const store = inMemoryTransitionStore(fixtureMission('task-2332.12'));
      return async () => ({ store, lifecycle: new MissionLifecycleService(store) });
    })(),
  });
  await run(h);
  assert.equal(h.agentLaunches.length, 1, 'one bounce for the --continue hook failure');
  assert.equal(continues, 2, 'the verify re-runs rebase --continue after the fix');
  assert.deepEqual(h.exitCodes, [0]);
  assert.match(h.lines.join('\n'), /Mission-specific conflicts resolved/);
});

test('rebase use case starts a second hook occurrence with a full budget of two', async () => {
  // SC5: the budget is per occurrence and in memory — a later occurrence in the
  // same process is not shortened by an earlier one.
  const bounce = async () => {
    let continues = 0;
    const h = harness({
      git: (args: string[]) => {
        const tail = subcommand(args);
        if (tail[0] === 'rebase' && tail[1] === 'main') {
          return { failureReason: { version: 1, code: 'git-hook-failed', source: 'git', context: { hook: 'pre-commit' } }, signal: null,  status: 1, stdout: '', stderr: 'error: pre-commit hook failed' };
        }
        if (tail[0] === 'rebase' && tail[1] === '--continue') {
          continues += 1;
          return { failureReason: { version: 1, code: 'git-hook-failed', source: 'git', context: { hook: 'pre-commit' } }, signal: null,  status: 1, stdout: '', stderr: 'pre-commit hook failed again' };
        }
        return OK;
      },
      missionServices: (() => {
      const store = inMemoryTransitionStore(fixtureMission('task-2332.12'));
      return async () => ({ store, lifecycle: new MissionLifecycleService(store) });
    })(),
    });
    await run(h);
    return { launches: h.agentLaunches.length, continues };
  };
  assert.deepEqual(await bounce(), { launches: 2, continues: 2 });
  assert.deepEqual(await bounce(), { launches: 2, continues: 2 });
});

test('rebase use case rejects a selected root that is not on the mission branch', async () => {
  const gitCalls: string[][] = [];
  const h = harness({
    getCurrentBranch: () => 'main',
    git: (args: string[]) => { gitCalls.push(args); return OK; },
  });
  await run(h);
  assert.deepEqual(h.exitCodes, [1]);
  assert.match(h.lines.join('\n'), /Expected branch mission\/task-2332\.12, found main/);
  assert.ok(!gitCalls.some(args => subcommand(args)[0] === 'rebase'),
    'a wrong-branch invocation must not start a rebase');
});

test('rebase CLI interface parses the positional slug and --push without adapter state', () => {
  assert.deepEqual(parseRebaseCliRequest(['task-2332.12', '--push']),
    { explicitSlug: 'task-2332.12', push: true, unknownFlags: [] });
  assert.deepEqual(parseRebaseCliRequest([]),
    { explicitSlug: undefined, push: false, unknownFlags: [] });
  assert.deepEqual(renderUnknownRebaseOptions(parseRebaseCliRequest(['--bogus'])),
    'Ignoring unrecognized rebase option(s): --bogus. Usage: px rebase [<slug>] [--push]');
});

test('rebase CLI interface delegates the unchanged argv to its application use case', async () => {
  const seen: string[][] = [];
  const h = harness();
  const command = createRebaseCommandForUseCase(
    new RebaseCommandUseCase(rebaseWorkflowFixture({ ...h.port, inferSlug: (slug?: string) => { seen.push([slug ?? '']); return slug ?? 'task-2332.12'; } })),
  );
  const previous = setLogger({ log: () => {} });
  try {
    await command(['task-2332.12', '--push'], { exitFn: () => {} });
  } finally {
    setLogger(previous);
  }
  assert.deepEqual(seen, [['task-2332.12']]);
});

test('rebase CLI interface maps the workflow exit code onto the command result', async () => {
  const command = createRebaseCommand((_args, options) => {
    (options.exitFn as (_code: number) => void)(1);
  });
  const previous = setLogger({ log: () => {} });
  try {
    assert.equal(await command(['task-2332.12'], { exitFn: () => {} }), 1);
  } finally {
    setLogger(previous);
  }
});
