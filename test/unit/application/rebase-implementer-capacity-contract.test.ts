// Agent-capacity contract for rebase conflict resolution (TASK-2494).
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { setLogger } from '../../../src/application/presentation/cli-format.js';
import { rebaseWorkflowFixture } from '../../helpers/rebase-workflow-fixture.js';
import { AgentPoolExhaustedError } from '../../../src/domain/agents.js';
import { runRebaseWorkflow } from '../../../src/application/rebase-workflow.js';
import { classifyError, FailureClass, DispatchAction } from '../../../src/application/failure-classification.js';
import type { GitCommandResult, RebaseWorkflowPort } from '../../../src/application/ports/rebase-workflow.js';

// ---- task-2494 usage-blocked implementer (consolidated from test/task-2494-repro.test.ts, TASK-2622.09) ----
describe("usage-blocked implementer", () => {
  const OK: GitCommandResult = { status: 0, stdout: '', stderr: '' };
  /** Strip the leading `-C <root>` / `-c <key=value>` globals so index 0 is the subcommand. */
  function subcommand(args: string[]): string[] {
    let index = 0;
    while (index + 1 < args.length && (args[index] === '-C' || args[index] === '-c')) { index += 2; }
    return args.slice(index);
  }
  /** Run a workflow body with terminal output captured instead of printed. */
  async function captured(body: () => Promise<void>): Promise<string[]> {
    const lines: string[] = [];
    const previous = setLogger({ log: (...parts: unknown[]) => lines.push(parts.join(' ')) });
    const origLog = console.log;
    const origErr = console.error;
    console.log = (l: unknown) => { lines.push(String(l)); };
    console.error = (l: unknown) => { lines.push(String(l)); };
    try {
      await body();
    } finally {
      console.log = origLog;
      console.error = origErr;
      setLogger(previous);
    }
    return lines;
  }
  function makePort(overrides: Partial<RebaseWorkflowPort> & { startAgent: RebaseWorkflowPort['startAgent'] }): RebaseWorkflowPort {
    const shared = 'src/adapters/git/git.ts';
    const base: Omit<RebaseWorkflowPort, 'startAgent'> = {
      git: (args: string[]) => {
        const tail = subcommand(args);
        if (tail[0] === 'rebase' && tail[1] === 'main') {
          return { failureReason: { version: 1, code: 'git-conflict', source: 'git' }, signal: null,  status: 1, stdout: '', stderr: `CONFLICT (content): Merge conflict in ${shared}\n` };
        }
        return OK;
      },
      detectRebaseState: () => ({ inProgress: false, unmergedFiles: [] }),
      getCurrentBranch: () => 'mission/task-2494',
      cwd: () => '/repo',
      resolveExecutionContext: slug => ({ ok: true, context: { missionId: slug, missionWorktree: '/worktree', missionBranch: `mission/${slug}`, baseWorktree: '/repo', baseBranch: 'main' } }),
      inferSlug: (explicitSlug?: string) => explicitSlug ?? 'task-2494',
      findMissionDir: () => '/worktree/missions/task-2494',
      findMissionArea: () => 'docs',
      conventionalWorktreePath: () => '/worktrees/task-2494',
      missionBranchName: () => 'mission/task-2494',
      missionConflictPathPrefix: () => 'missions/task-2494/',
      selectAgent: () => null,
      workflowLauncherStatus: (_agent: string) => ({ supported: true, agent: _agent }),
      applyAgentFallback: async () => 'codex',
      createPr: () => ({ ok: true as const }),
      readToken: () => 'token',
      resolveForgejoUser: (user: string | null) => user ?? 'tester',
      fetchReviewBranch: () => OK,
      resolveTaskFile: () => ({ ok: true as const, taskFile: '/worktree/backlog/tasks/task-2494.md' }),
      getTaskImplementer: () => 'codex',
      transitionTask: async () => undefined,
      resolveReviewIdentity: () => ({ forgejoUser: 'tester' }),
      readReviewState: async () => ({ metadata: {} }),
      writeReviewState: async () => ({ outcome: 'committed' as const }),
      persistReviewState: async () => ({ outcome: 'committed' as const }),
      isForgejoReviewEnabled: () => false,
      formatVerificationCommand: () => 'npm test',
      resolveConflictsForMission: () => ({
        ok: true as const,
        conflictFiles: [shared],
        missionSpecificFiles: [],
        sharedFiles: [shared],
      }),
      missionServices: null,
      exit: (_code: number) => undefined,
    };
    return rebaseWorkflowFixture({ ...base, ...overrides }) as RebaseWorkflowPort;
  }
  for (const [label, diagnostic] of [
    ['quota', 'codex: usage limit; blocked until 2026-09-12 13:00'],
    ['provider unavailable', 'codex: provider unavailable; blocked until 2026-09-12T13:05:00.000Z'],
    ['already blocked', 'codex: family blocked by the block authority'],
  ] as const) {
    test(`rebase reports ${label} exhaustion from the launcher (TASK-2494, TASK-2871, PX-0068.02)`, async () => {
      const exited: number[] = [];
      const port = makePort({
        startAgent: async (step, options) => {
          assert.equal(step, 'conflict-resolution');
          assert.equal(options.agent, 'codex');
          throw new AgentPoolExhaustedError(step, diagnostic);
        },
        selectAgent: () => assert.fail('the launcher owns the fallback draw'),
        exit: code => { exited.push(code); },
      });
      const output = (await captured(() => runRebaseWorkflow(['task-2494'], port))).join('\n');
      assert.ok(output.includes(diagnostic));
      assert.doesNotMatch(output, /forgejo|infrastructure|credential/i);
      assert.deepEqual(exited, [1]);
    });
  }

  test('rebase completes with the replacement returned by the shared launcher (TASK-2494)', async () => {
    const exited: number[] = [];
    let launches = 0;
    const port = makePort({
      startAgent: async (step, options) => {
        launches++;
        assert.equal(step, 'conflict-resolution');
        assert.equal(options.agent, 'codex');
        assert.equal(options.sessionPolicy, 'fresh-ephemeral');
        return { agent: 'mistral', result: { status: 0 } };
      },
      selectAgent: () => assert.fail('the launcher owns the fallback draw'),
      exit: code => { exited.push(code); },
    });
    const output = (await captured(() => runRebaseWorkflow(['task-2494'], port))).join('\n');
    assert.match(output, /mistral.*completed conflict resolution/);
    assert.equal(launches, 1);
    assert.deepEqual(exited, [0]);
  });

  test('TASK-2494 repro: usage-block diagnostic classifies as a non-InfraBlocker, non-HumanOnly class', () => {
    const diagnostic = "you've hit your weekly usage limit (resets 2026-09-12 13:00)";
    const { failureClass, dispatchAction } = classifyError(diagnostic, { version: 1, code: 'agent-quota', source: 'review-preparation' });
    assert.notEqual(failureClass, FailureClass.InfraBlocker);
    assert.notEqual(dispatchAction, DispatchAction.HumanOnly);
  });
  test('TASK-2494 repro: classifier must not widen the HumanOnly catch-all to generic limit / infra markers', () => {
    const infra = 'Forgejo token expired; network error pushing the review branch';
    const { failureClass, dispatchAction } = classifyError(infra, { version: 1, code: 'infrastructure', source: 'review-preparation' });
    assert.equal(failureClass, FailureClass.InfraBlocker);
    assert.equal(dispatchAction, DispatchAction.HumanOnly);
  });
  test('TASK-2494 repro: infra marker beats agent-capacity quota marker (F1)', () => {
    // The quota marker must NOT steal a genuine Forgejo/network diagnostic. These
    // name "quota" but carry an explicit infra marker, so they stay InfraBlocker.
    const cases = [
      'Forgejo quota exceeded while creating the review branch',
      'network error: quota exhausted pushing the review branch',
    ];
    for (const message of cases) {
      const { failureClass, dispatchAction } = classifyError(message, { version: 1, code: 'infrastructure' });
      assert.equal(failureClass, FailureClass.InfraBlocker, `${message} stays InfraBlocker`);
      assert.equal(dispatchAction, DispatchAction.HumanOnly, `${message} stays HumanOnly`);
    }
  });
  test('TASK-2494 repro: a pure agent usage limit still classifies as AgentCapacity', () => {
    // Sanity: the usage-block rule still fires when no infra marker is present.
    const usage = "you've hit your weekly usage limit (resets 2026-09-12 13:00)";
    const { failureClass, dispatchAction } = classifyError(usage, { version: 1, code: 'agent-quota', source: 'review-preparation' });
    assert.equal(failureClass, FailureClass.AgentCapacity);
    assert.equal(dispatchAction, DispatchAction.AutoRepair);
  });
  test('TASK-2494 repro: agent-branded rate limits classify as AgentCapacity (F1 round 4)', () => {
    // Agent-branded / provider rate limits follow agent-limit.ts and are
    // agent-capacity, not infrastructure.
    const agents = [
      'Codex rate limit exceeded',
      'Codex rate_limit exceeded',
      'Claude rate limit reached',
      'mistral rate limit exceeded',
      '429 Requests rate limit exceeded',
    ];
    for (const message of agents) {
      const { failureClass, dispatchAction } = classifyError(message, { version: 1, code: 'agent-quota' });
      assert.equal(failureClass, FailureClass.AgentCapacity, `${message} is AgentCapacity`);
      assert.equal(dispatchAction, DispatchAction.AutoRepair, `${message} is AutoRepair`);
    }
  });
  test('TASK-2494 repro: infra-branded rate limit still classifies as InfraBlocker', () => {
    // An infra-branded rate limit (carrying a network/infrastructure marker)
    // stays InfraBlocker even though it mentions a rate limit.
    const infra = 'network error: rate limit exceeded while pushing the review branch';
    const { failureClass, dispatchAction } = classifyError(infra, { version: 1, code: 'infrastructure', source: 'review-preparation' });
    assert.equal(failureClass, FailureClass.InfraBlocker);
    assert.equal(dispatchAction, DispatchAction.HumanOnly);
  });
});
