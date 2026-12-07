import { missionId, missionLabels } from '../../../src/domain/mission.js';
import { draftMissionServicesFixture } from '../../helpers/draft-mission-services.js';
import { seedGit } from '../../fixtures/git-repository.js';
import { fixtureMission } from '../../fixtures/mission-builders.js';

import { repositoryId as fixtureRepositoryId } from '../../../src/domain/repository.js';
import { missionVersion as fixtureVersion } from '../../../src/application/domain-ports.js';


import { resolveConfiguration } from '../../../src/composition/config.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'node:child_process';
import { mockModule, installModuleMocks } from '../../lib/module-mock.js';
import * as cliFormat from '../../../src/application/presentation/cli-format.js';
const missionUtils = mockModule<typeof import('../../../src/adapters/filesystem/mission-utils.js')>('../../../src/adapters/filesystem/mission-utils.js', import.meta.url);
const draftLib = mockModule<typeof import('../../../src/adapters/cli/commands/draft.js')>('../../../src/adapters/cli/commands/draft.js', import.meta.url);
const draftPrompts = mockModule<typeof import('../../../src/adapters/cli/commands/draft-prompts.js')>('../../../src/adapters/cli/commands/draft-prompts.js', import.meta.url);
const stats = mockModule<typeof import('../../../src/adapters/cli/commands/stats.js')>('../../../src/adapters/cli/commands/stats.js', import.meta.url);
const __mm1 = mockModule<typeof import('../../../src/composition/application-services.js')>('../../../src/composition/application-services.js', import.meta.url);
await installModuleMocks();
test.afterEach(() => mock.restoreAll());
const { mock } = test;

// Mock getPrimaryBranch BEFORE requiring dependent modules to ensure they use the mock.
mock.method(missionUtils, 'getPrimaryBranch', () => 'main');

const { buildContractRepairPrompt } = draftPrompts;
const {
  buildDraftPrompt,
  buildRestartPrompt,
  recordDraftImplementer,
  enforceDraftCommitSafety,
  fallbackDraftCommitMessage,
  bootstrapBacklogTask,
  ensureGraphifyWorkspace,
  ensureMissionBranch,
  ensureWorktree,
  ensureMissionFile,
  ensureRepoExists,
  classifyDraftEntries,
  isUnmergedStatus,
  isExpectedDraftPath,
  runDraftCommand,
} = draftLib;
const { getPrimaryBranch, resolveMissionBaseBranch, missionDirForSlug } = missionUtils;

const PRIMARY = getPrimaryBranch();
const typeKey = 'classification';
const validateMissionType = draftLib['validateDraftClassification'];
const verifyMissionType = draftLib['normalizeDraftClassification'];
const restartDraftRepair = draftLib.restartDraftAgent;
const normalizeKey = 'normalizeDraftClassificationFn';

// Isolate stats writes to a temp PARALLIX_HOME so test runs never pollute
// the real operator stats.csv (recordDraftStats writes there via recordStageStats).
let _prevParallixHome: string | undefined;
let _tmpHome: string;
test.beforeEach(() => {
  _tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'draft-test-home-'));
  _prevParallixHome = process.env.PARALLIX_HOME;
  process.env.PARALLIX_HOME = _tmpHome;
});
test.afterEach(() => {
  if (_prevParallixHome === undefined) delete process.env.PARALLIX_HOME;
  else process.env.PARALLIX_HOME = _prevParallixHome;
  fs.rmSync(_tmpHome, { recursive: true, force: true });
});

// ---------- buildDraftPrompt ----------

test('buildDraftPrompt reads template and substitutes slug and YYYY', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'draft-prompt-'));
  try {
    fs.writeFileSync(
      path.join(tempRoot, 'workflow.config.json'),
      JSON.stringify({
        adapters: {
          missions: {
            baseDir: 'docs/missions',
            branchPrefix: 'mission/',
            worktreePattern: '../<repo>-<slug>'
          }
        }
      }, null, 2)
    );

    const prompt = buildDraftPrompt('task-test', { rootDir: tempRoot });
    assert.ok(prompt.includes('task-test'));
    // TASK-2521.03: the draft prompt names no mission document. There is
    // nothing for a drafting agent to write to, so handing it a path only
    // invites one being created.
    assert.doesNotMatch(prompt, /MISSION\.md/);
    assert.match(prompt, /ai_sdlc/);
    assert.doesNotMatch(prompt, /\{\{slug\}\}/);
    assert.doesNotMatch(prompt, /YYYY/);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('buildDraftPrompt requires command-only Gates and relocates outcome prose', () => {
  const prompt = buildDraftPrompt('task-test', { rootDir: process.cwd() });

  // TASK-2521.03: gates are recorded as Mission state through `px gate add`
  // rather than written into a `## Gates` checklist. The command-only rule and
  // the prose relocation it enforces are unchanged.
  // TASK-2561: the rule lives in the contract table's gates row, which also
  // says why — handoff runs each gate with `bash -c` — and that `px gate add`
  // refuses a gate that breaks it.
  assert.match(prompt, /Handoff runs every gate with `bash -c`/);
  assert.match(prompt, /one exact runnable repository command and nothing else/);
  assert.match(prompt, /no prose, no `#` comment, no expected outcome/);
  assert.match(prompt, /an expected outcome belongs in a success criterion/);
});

test('buildDraftPrompt records the mission contract through typed commands, not a file', () => {
  const prompt = buildDraftPrompt('task-test', { rootDir: process.cwd() });

  for (const verb of [/px goal set --goal/, /px scope set --scope/, /px gate add --command/]) {
    assert.match(prompt, verb);
  }
  assert.match(prompt, /resolves its own current version/, 'the draft prompt states writes resolve their own version');
  // TASK-2521.04 gave Mission dependencies a home, so `px depends` is a live
  // command again and the draft prompt offers it.
  assert.match(prompt, /px depends add --on/);
  assert.doesNotMatch(prompt, /px context|px spec|px refine/, 'no retired command may be named');
});

test('draft setup accepts valid labels and tolerates missing labels before launch', () => {
  const okResult = validateMissionType('task-test', '/tmp/worktree', {
    resolveMissionClassificationFn: () => ({ [typeKey]: 'ai_sdlc' }),
  });
  assert.equal(okResult.ok, true);
  assert.equal(okResult[typeKey], 'ai_sdlc');

  const missingResult = validateMissionType('task-test', '/tmp/worktree', {
    resolveMissionClassificationFn: () => {
      return { classification: null, error: `Missing or invalid ${typeKey} for task-test` };
    },
  });
  assert.equal(missingResult.ok, true);
  assert.equal(missingResult[typeKey], null);

  const errors: string[] = [];
  const badResult = validateMissionType('task-test', '/tmp/worktree', {
    resolveMissionClassificationFn: () => {
      throw new Error('Could not resolve backlog task for task-test.');
    },
    errorFn: (message) => errors.push(message),
  });
  assert.equal(badResult.ok, false);
  assert.ok(errors.some(message => message.includes('Could not resolve backlog task')));
});

test('buildDraftPrompt forbids running tests and never embeds the configured verification command (PX-0105)', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'draft-no-tests-'));
  try {
    const verifyCommand = 'npm run draft-leak-probe -- {{area}}';
    fs.writeFileSync(
      path.join(tempRoot, 'workflow.config.json'),
      JSON.stringify({ adapters: { verification: { command: verifyCommand } } }, null, 2),
    );
    const prompts = [
      buildDraftPrompt('task-test', { rootDir: tempRoot }),
      buildRestartPrompt('task-test', { rootDir: tempRoot }),
      buildContractRepairPrompt('task-test', { rootDir: tempRoot, refusal: 'missing gate' }),
    ];
    for (const prompt of prompts) {
      assert.doesNotMatch(prompt, /draft-leak-probe/, 'the configured verification command must not leak into the draft prompt');
      assert.doesNotMatch(prompt, /verify the draft|to verify the draft|beyond the single/);
      assert.match(prompt, /Forbidden actions:[\s\S]*- run tests or repository verification commands; the draft only records the mission contract through px commands/);
      const allowed = prompt.slice(prompt.indexOf('Allowed actions:'), prompt.indexOf('Forbidden actions:'));
      assert.doesNotMatch(allowed, /\brun\b.*\b(?:tests?|verif)/i);
      const finishing = prompt.slice(prompt.indexOf('Finishing:'));
      assert.doesNotMatch(finishing, /verif|\brun\b.*\btests?\b/i);
    }
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('buildDraftPrompt uses absolute worktree paths and emits no docs/agent-prompts indirection', () => {
  const worktree = '/tmp/testproj-task-8';
  const prompt = buildDraftPrompt('task-8', { rootDir: worktree, worktree });

  assert.doesNotMatch(prompt, /Mission path:|MISSION\.md/);
  assert.match(prompt, /Backlog task: .*task-8/);
  assert.match(prompt, /intent from `[^`]*task-8/);
  assert.match(prompt, /Classify this Mission from what it is about/);
  assert.match(prompt, /backlog task at `[^`]*task-8[^`]*` carries a `bug` label/);
  assert.doesNotMatch(prompt, /px status task-8.*bug.*label/);
  assert.match(prompt, /preserve `[^`]*task-8/);
  assert.doesNotMatch(prompt, /sole intent authority|do not .*intent from any file/i);
  assert.doesNotMatch(prompt, /verify the draft/);
  assert.doesNotMatch(prompt, /Load the workflow lifecycle/);
  assert.doesNotMatch(prompt, /docs\/agent-prompts/);
  assert.doesNotMatch(prompt, /\{\{[^}]+\}\}/);
});

test('buildDraftPrompt omits Backlog mirror instructions for a persisted wave child (PX-0030-F6)', () => {
  const prompt = buildDraftPrompt('task-3000.01', {
    rootDir: '/tmp/testproj-task-3000.01',
    worktree: '/tmp/testproj-task-3000.01',
    dbOwnedNoMirror: true,
  });

  assert.doesNotMatch(prompt, /Backlog task:/);
  assert.doesNotMatch(prompt, /<task-3000\.01>\.md/);
  assert.doesNotMatch(prompt, /preserve `[^`]*task-3000\.01[^`]*`/);
  assert.match(prompt, /Mission database record/);
  assert.match(prompt, /exact record returned by `px status task-3000\.01` is the sole intent authority/);
});

test('buildDraftPrompt requires agents to classify synthetic tasks (TASK-2731)', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'draft-synth-prompt-'));
  try {
    const tasksDir = path.join(tempRoot, 'backlog', 'tasks');
    fs.mkdirSync(tasksDir, { recursive: true });
    fs.writeFileSync(path.join(tasksDir, 'task-synth - example.md'), [
      '---',
      'id: TASK-SYNTH-1234',
      'title: example',
      'status: ready',
      'assignee: []',
      'labels: [unknown]',
      'dependencies: []',
      'source: synthetic',
      '---',
      '',
      'Synthetic intent',
    ].join('\n'));

    const prompt = buildDraftPrompt('task-synth', { rootDir: tempRoot });
    assert.match(prompt, /Classify this Mission from what it is about/);
    assert.match(prompt, /Record exactly one in Mission state/);
    assert.match(prompt, /unknown is not a completed draft classification/);
    assert.doesNotMatch(prompt, /classification.*Backlog|classification.*synthetic/i);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('post-draft mission type validation is label-only', () => {
  const okResult = verifyMissionType('task-test', '/tmp/worktree', {
    resolveMissionClassificationFn: () => ({ [typeKey]: 'user_value' }),
  });
  assert.deepEqual(okResult, { ok: true, [typeKey]: 'user_value' });

  const missingResult = verifyMissionType('task-test', '/tmp/worktree', {
    resolveMissionClassificationFn: () => {
      return { classification: null, error: `Missing or invalid ${typeKey} for task-test` };
    },
  });
  assert.equal(missingResult.ok, false);
  assert.ok(missingResult.reason != null);
  assert.ok(missingResult.reason.includes('missing'));
});

test('draft classification helpers fall back to stats when an injected resolver is invalid', (t) => {
  const restore = mock.method(stats, 'resolveMissionClassification', () => ({ classification: 'ai_sdlc' }));
  t.after(() => restore.mock.restore());

  const validateResult = validateMissionType('task-test', '/tmp/worktree', {
    resolveMissionClassificationFn: null,
  });
  assert.deepEqual(validateResult, { ok: true, [typeKey]: 'ai_sdlc' });

  const normalizeResult = verifyMissionType('task-test', '/tmp/worktree', {
    resolveMissionClassificationFn: null,
  });
  assert.deepEqual(normalizeResult, { ok: true, [typeKey]: 'ai_sdlc' });
});

test('draft classification helpers report non-Error resolver failures (TASK-2668.02)', () => {
  for (const helper of [validateMissionType, verifyMissionType]) {
    const errors: string[] = [];
    const result = helper('task-test', '/tmp/worktree', {
      resolveMissionClassificationFn: () => { throw 'classification backend unavailable'; },
      errorFn: (message: string) => errors.push(message),
    });
    assert.deepEqual(result, { ok: false, reason: 'invalid-classification' });
    assert.equal(errors.length, 1);
    assert.match(errors[0], /classification backend unavailable/);
  }
});

test('restartDraftAgent uses the focused repair prompt', async () => {
  let capturedPrompt: { value: string | ((agent: string) => string | Promise<string>) | null } = { value: null };
  const ok = await restartDraftRepair('task-test', '/tmp/worktree', {
    readAgentConfigOrExitFn: () => ({}),
    selectAgentFn: () => 'codex',
    startDraftAgentFn: async ({ prompt }) => {
      capturedPrompt.value = prompt;
      return { agent: 'codex', result: { status: 0 } };
    },
    logFn: () => {},
    errorFn: () => {},
    exitFn: () => {}
  });

  assert.equal(ok, true);
  assert.ok(typeof capturedPrompt.value === 'string');
  assert.match(capturedPrompt.value, /Focused repair:/);
  assert.match(capturedPrompt.value, /exactly one of `ai_sdlc` or `user_value`/);
});

test('restartDraftAgent leaves exit control to the caller on failure', async () => {
  let exitCode: { value: number | undefined | null } = { value: null };
  const errors: string[] = [];

  const ok = await restartDraftRepair('task-test', '/tmp/worktree', {
    readAgentConfigOrExitFn: () => ({}),
    selectAgentFn: () => 'codex',
    startDraftAgentFn: async () => ({ agent: 'codex', result: { status: 17 } }),
    logFn: () => {},
    errorFn: (message) => errors.push(message),
    exitFn: (code) => { exitCode.value = code; }
  });

  assert.equal(ok, false);
  assert.equal(exitCode.value, null);
  assert.ok(errors.some(message => message.includes('exited with status 17')));
});

// ---------- recordDraftImplementer ----------

test('recordDraftImplementer returns actual when no taskResolution', async () => {
  const result = await recordDraftImplementer({slug: 'task-draft-fixture', worktree: '/tmp/worktree',
    selected: 'codex',
    actual: 'codex',
    taskResolution: null,
    log: () => {}
  });
  assert.equal(result, 'codex');
});

test('recordDraftImplementer returns actual when taskResolution.ok is false', async () => {
  const result = await recordDraftImplementer({slug: 'task-draft-fixture', worktree: '/tmp/worktree',
    selected: 'codex',
    actual: 'codex',
    taskResolution: { ok: false },
    log: () => {}
  });
  assert.equal(result, 'codex');
});

test('recordDraftImplementer routes the actual implementer through the shared transition path', async () => {
  const calls: [slug: string, newStatus: string, ({ implementer?: string | null | undefined; clearAssignee?: boolean; rootDir?: string; log?: (_message: string) => void; } | undefined)?][] = [];
  const resolved = await recordDraftImplementer({
    selected: 'gemini', actual: 'codex', slug: 'task-086', worktree: '/tmp/wt',
    taskResolution: { ok: true, taskFile: '/tmp/task-086.md' },
    getTaskStatusFn: () => 'refined',
    transitionTaskFn: (...args) => { calls.push(args); return Promise.resolve(true); },
    log: () => {}
  });
  assert.equal(resolved, 'codex');
  assert.ok(calls[0][2] != null);
  assert.deepEqual(calls, [['task-086', 'refined', { implementer: 'codex', rootDir: '/tmp/wt', log: calls[0][2].log }]]);
});

test('recordDraftImplementer does nothing when the draft task cannot be resolved', async () => {
  const calls: Parameters<NonNullable<Parameters<typeof recordDraftImplementer>[0]['transitionTaskFn']>>[] = [];
  const resolved = await recordDraftImplementer({slug: 'task-draft-fixture', worktree: '/tmp/worktree',
    selected: 'gemini',
    actual: 'codex',
    taskResolution: { ok: false },
    async transitionTaskFn(...args) {
      calls.push(args);
      return true;
    }
  });
  assert.equal(resolved, 'codex');
  assert.deepEqual(calls, []);
});

test('recordDraftImplementer logs fallback when selected differs from actual', async () => {
  const logLines: string[] = [];
  await recordDraftImplementer({slug: 'task-draft-fixture', worktree: '/tmp/worktree',
    selected: 'claude',
    actual: 'codex',
    taskResolution: { ok: true, taskFile: '/tmp/task.md' },
    log: (msg) => logLines.push(msg),
    getTaskStatusFn: () => 'refined', transitionTaskFn: () => Promise.resolve(true)
  });
  assert.ok(logLines.some(l => l.includes('fell back from claude to codex')));
});

test('recordDraftImplementer logs recording when selected equals actual', async () => {
  const logLines: string[] = [];
  await recordDraftImplementer({slug: 'task-draft-fixture', worktree: '/tmp/worktree',
    selected: 'codex',
    actual: 'codex',
    taskResolution: { ok: true, taskFile: '/tmp/task.md' },
    log: (msg) => logLines.push(msg),
    getTaskStatusFn: () => 'refined', transitionTaskFn: () => Promise.resolve(true)
  });
  assert.ok(logLines.some(l => l.includes('Enforcing draft agent codex')));
});

test('recordDraftImplementer logs warning when the shared transition fails', async () => {
  const logLines: string[] = [];
  await recordDraftImplementer({slug: 'task-draft-fixture', worktree: '/tmp/worktree',
    selected: 'codex',
    actual: 'codex',
    taskResolution: { ok: true, taskFile: '/tmp/task.md' },
    log: (msg) => logLines.push(msg),
    getTaskStatusFn: () => 'refined', transitionTaskFn: () => Promise.resolve(false)
  });
  assert.ok(logLines.some(l => l.includes('Could not enforce draft agent')));
});

// ---------- fallbackDraftCommitMessage ----------

test('fallbackDraftCommitMessage formats correctly', () => {
  assert.equal(fallbackDraftCommitMessage('task-123'), 'draft(task-123): capture agent output');
});

// ---------- ensureGraphifyWorkspace ----------

test('ensureGraphifyWorkspace creates graphify-out directory', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'graphify-test-'));
  try {
    const result = ensureGraphifyWorkspace(tmpRoot, tmpRoot);
    assert.equal(result, true);
    assert.ok(fs.existsSync(path.join(tmpRoot, 'graphify-out')));
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('ensureGraphifyWorkspace returns true when graphify-out already exists as directory', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'graphify-test-'));
  try {
    fs.mkdirSync(path.join(tmpRoot, 'graphify-out'), { recursive: true });
    const result = ensureGraphifyWorkspace(tmpRoot, tmpRoot);
    assert.equal(result, true);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('ensureGraphifyWorkspace returns false when graphify-out exists but is not a directory', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'graphify-test-'));
  try {
    fs.writeFileSync(path.join(tmpRoot, 'graphify-out'), 'not a dir');
    const result = ensureGraphifyWorkspace(tmpRoot, tmpRoot);
    assert.equal(result, false);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('ensureGraphifyWorkspace copies graph.json from primary worktree when directory is new', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'graphify-test-'));
  const tmpMain = fs.mkdtempSync(path.join(os.tmpdir(), 'graphify-main-'));
  try {
    // Create graph.json in primary worktree
    const primaryGraphPath = path.join(tmpMain, 'graphify-out');
    fs.mkdirSync(primaryGraphPath, { recursive: true });
    fs.writeFileSync(path.join(primaryGraphPath, 'graph.json'), '{"nodes":[]}');

    // Call with mainRepo — target directory does not exist yet
    const result = ensureGraphifyWorkspace(tmpRoot, tmpMain);
    assert.equal(result, true);
    assert.ok(fs.existsSync(path.join(tmpRoot, 'graphify-out', 'graph.json')));
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    fs.rmSync(tmpMain, { recursive: true, force: true });
  }
});

// TASK-2714: the draft copy carries only the Graphify state a mission worktree
// needs to answer queries and refresh incrementally. Dated pre-overwrite
// snapshots (graphify's `backup_if_protected`) and the browser export are dead
// weight: measured 660,368,980 bytes copied before, 26,610,509 bytes after.
function seedPrimaryGraphify(primaryPath: string) {
  const queryState = {
    'graph.json': '{"nodes":[],"links":[]}',
    'manifest.json': '{"files":{}}',
    'GRAPH_REPORT.md': '# graph report',
    '.graphify_labels.json': '{"communities":{}}',
    '.graphify_labels.json.sig': 'signature',
    '.graphify_python': '/usr/bin/python3\n',
    '.graphify_root': '/primary\n',
    'graph.html': '<html><body>browser export</body></html>',
    '2026-10-12/graph.json': '{"snapshot":"before overwrite"}',
    '2026-10-13/graph.json': '{"snapshot":"before overwrite"}',
    'cache/stats.json': '{"mtime":1}',
    'cache/ast/left.json': '{"ast":null}',
  };
  let queryBytes = 0;
  for (const [name, body] of Object.entries(queryState)) {
    const file = path.join(primaryPath, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body, 'utf8');
    if (!name.startsWith('2026-') && name !== 'graph.html') { queryBytes += Buffer.byteLength(body); }
  }
  return queryBytes;
}

test('ensureGraphifyWorkspace copies only query and incremental graph state, leaving snapshots and exports behind (TASK-2714)', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'graphify-test-'));
  const tmpMain = fs.mkdtempSync(path.join(os.tmpdir(), 'graphify-main-'));
  try {
    const primaryPath = path.join(tmpMain, 'graphify-out');
    fs.mkdirSync(primaryPath, { recursive: true });
    const expectedBytes = seedPrimaryGraphify(primaryPath);

    const messages: string[] = [];
    const result = ensureGraphifyWorkspace(tmpRoot, tmpMain, { logFn: (message) => messages.push(message) });
    assert.equal(result, true);
    const target = path.join(tmpRoot, 'graphify-out');

    // Everything `graphify query|path|explain` and `graphify update .` read.
    for (const name of ['graph.json', 'manifest.json', 'GRAPH_REPORT.md', '.graphify_labels.json',
      '.graphify_labels.json.sig', '.graphify_python', '.graphify_root',
      'cache/stats.json', 'cache/ast/left.json']) {
      assert.ok(fs.existsSync(path.join(target, name)), `${name} must be present for queries and incremental refresh`);
    }
    // Dead weight a recursive copy used to carry.
    assert.ok(!fs.existsSync(path.join(target, '2026-10-12')), 'dated Graphify pre-overwrite snapshots must not be copied');
    assert.ok(!fs.existsSync(path.join(target, '2026-10-13')), 'dated Graphify pre-overwrite snapshots must not be copied');
    assert.ok(!fs.existsSync(path.join(target, 'graph.html')), 'the browser export is not query state');

    // The copy reports its own byte total so the reduction stays measurable.
    const reported = /Copied (\d+) bytes/.exec(messages.join('\n'));
    assert.ok(reported, `the selective copy must report copied bytes, got: ${messages.join('\n')}`);
    assert.equal(Number(reported[1]), expectedBytes, 'only allowlisted bytes are copied');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    fs.rmSync(tmpMain, { recursive: true, force: true });
  }
});

test('ensureGraphifyWorkspace gives each worktree an independent graph copy (TASK-2714)', () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'graphify-isolation-'));
  const tmpMain = path.join(parent, 'primary');
  const missionA = path.join(parent, 'mission-a');
  const missionB = path.join(parent, 'mission-b');
  try {
    const primaryPath = path.join(tmpMain, 'graphify-out');
    fs.mkdirSync(primaryPath, { recursive: true });
    seedPrimaryGraphify(primaryPath);
    const primaryGraph = path.join(primaryPath, 'graph.json');
    const primaryBefore = fs.readFileSync(primaryGraph, 'utf8');

    ensureGraphifyWorkspace(missionA, tmpMain, { logFn: () => {} });
    ensureGraphifyWorkspace(missionB, tmpMain, { logFn: () => {} });

    // A mission graph update writes into its own worktree copy only.
    fs.writeFileSync(path.join(missionA, 'graphify-out', 'graph.json'), '{"mission":"a"}');
    assert.equal(fs.readFileSync(path.join(missionB, 'graphify-out', 'graph.json'), 'utf8'), primaryBefore,
      'a sibling mission worktree must not observe another mission\'s graph update');
    assert.equal(fs.readFileSync(primaryGraph, 'utf8'), primaryBefore,
      'a mission worktree must not mutate the primary worktree graph');
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test('ensureGraphifyWorkspace skips copy when directory already exists (no clobber)', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'graphify-test-'));
  const tmpMain = fs.mkdtempSync(path.join(os.tmpdir(), 'graphify-main-'));
  try {
    // Pre-create mission worktree graphify-out with its own data
    const missionPath = path.join(tmpRoot, 'graphify-out');
    fs.mkdirSync(missionPath, { recursive: true });
    fs.writeFileSync(path.join(missionPath, 'graph.json'), '{"mission":"data"}');

    // Create different graph.json in primary worktree
    const primaryGraphPath = path.join(tmpMain, 'graphify-out');
    fs.mkdirSync(primaryGraphPath, { recursive: true });
    fs.writeFileSync(path.join(primaryGraphPath, 'graph.json'), '{"primary":"data"}');

    // Call with mainRepo — target directory already exists
    const result = ensureGraphifyWorkspace(tmpRoot, tmpMain);
    assert.equal(result, true);
    // Mission data should be preserved (not clobbered)
    const content = fs.readFileSync(path.join(missionPath, 'graph.json'), 'utf8');
    assert.equal(content, '{"mission":"data"}');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    fs.rmSync(tmpMain, { recursive: true, force: true });
  }
});

test('ensureGraphifyWorkspace skips gracefully when source graphify-out absent', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'graphify-test-'));
  const tmpMain = fs.mkdtempSync(path.join(os.tmpdir(), 'graphify-main-'));
  try {
    // Primary worktree has no graphify-out directory
    const result = ensureGraphifyWorkspace(tmpRoot, tmpMain);
    assert.equal(result, true);
    // Empty directory still created
    assert.ok(fs.existsSync(path.join(tmpRoot, 'graphify-out')));
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    fs.rmSync(tmpMain, { recursive: true, force: true });
  }
});

// ---------- ensureMissionBranch ----------

test('ensureMissionBranch creates branch from main when absent', () => {
  const gitCalls: string[][] = [];
  let squashedRepo: { value: string | null } = { value: null };

  ensureMissionBranch('/repo', 'mission/task-test', {
    gitFn(args) {
      gitCalls.push(args);
      if (args.includes('--list')) return { signal: null, status: 0, stdout: '', stderr: '' };
      return { signal: null,  status: 0, stdout: '', stderr: '' };
    },
    logFn: () => {},
    squashTrailingBacklogNoiseIntoPreviousMissionFn: (repo) => { squashedRepo.value = repo; return false; }
  });

  assert.equal(squashedRepo.value, '/repo');
 assert.ok(gitCalls.some(args => args.join(' ') === `-C /repo branch mission/task-test ${PRIMARY}`));
});

test('ensureMissionBranch skips creation when branch already exists', () => {
  const gitCalls: string[][] = [];

  ensureMissionBranch('/repo', 'mission/task-test', {
    gitFn(args) {
      gitCalls.push(args);
      return { signal: null, stderr: '',  stdout: '  mission/task-test\n', status: 0 };
    },
    logFn: () => {},
    squashTrailingBacklogNoiseIntoPreviousMissionFn: () => {
      throw new Error('should not squash when branch exists');
    }
  });

  assert.equal(gitCalls.length, 2);
  assert.deepEqual(gitCalls[0], ['-C', '/repo', 'branch', '--list', 'mission/task-test']);
  assert.deepEqual(gitCalls[1], ['-C', '/repo', 'config', '--local', '--replace-all', 'branch.mission/task-test.parallixBase', PRIMARY]);
});

test('ensureMissionBranch creates the mission branch from the recorded feature base', () => {
  const gitCalls: string[][] = [];
  ensureMissionBranch('/repo', 'mission/task-test', {
    gitFn(args) {
      gitCalls.push(args);
      if (args.includes('--list')) return { signal: null, status: 0, stdout: '', stderr: '' };
      return { signal: null,  status: 0, stdout: '', stderr: '' };
    },
    logFn: () => {},
    squashTrailingBacklogNoiseIntoPreviousMissionFn: () => false,
    baseBranch: 'feat/x'
  });

  assert.ok(
    gitCalls.some(args => args.join(' ') === '-C /repo branch mission/task-test feat/x'),
    'mission branch must be created from the feature base, not the primary branch'
  );
  assert.ok(
    !gitCalls.some(args => args.join(' ') === `-C /repo branch mission/task-test ${PRIMARY}`),
    'must not fall back to the primary branch when a base is recorded'
  );
  assert.ok(gitCalls.some(args => args.join(' ') === '-C /repo config --local --replace-all branch.mission/task-test.parallixBase feat/x'));
});

// ---------- stale base-branch correction on primary re-draft (task-2396) ----------

// The fixtures need a real main ref for branch discovery, with no tracked files
// required. Batch setup so each Git command does not fork the test worker.
function tempGitRepoOnMain() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'draft-2396-repo-'));
  try {
    seedGit(root, [
      ['init', '-q', '-b', 'main'],
      ['-c', 'user.email=test@example.com', '-c', 'user.name=Test', '-c', 'commit.gpgsign=false',
        'commit', '--allow-empty', '-qm', 'init'],
    ]);
    return root;
  } catch (error) {
    fs.rmSync(root, { recursive: true, force: true });
    throw error;
  }
}

// Regression for the task-2389 breakage: re-drafting an existing mission from
// the primary branch must clear a stale feature Base-Branch so
// resolveMissionBaseBranch falls back to the primary branch instead of a branch
// that no longer exists. Draft passes the launch base to branch setup, and the
// fixture records that value through Git config for the real base resolver.
test('runDraftCommand clears a stale feature Base-Branch when re-drafted from the primary branch', async () => {
  const root = tempGitRepoOnMain();
  const missionFile = path.join(missionDirForSlug(root, 'task-stale'), 'MISSION.md');

  try {
    await runDraftCommand(['task-stale'], { configuration: resolveConfiguration(process.env),
      inferSlugFn: () => 'task-stale',
      resolveMainRepoFn: () => root,
      conventionalWorktreePathFn: () => path.join(root, 'task-stale'),
      ensureRepoExistsFn: () => true,
      resolveTaskFileFn: () => ({ ok: true as const, taskFile: path.join(root, 'backlog', 'tasks', 'task-stale.md'), matches: [] }),
      checkBacklogIntegrityFn: () => [],
      detectLaunchBaseBranchFn: () => null, // launch from the primary branch (main)
      ensureStandaloneMissionBaselineFn: () => ({ committed: false }),
      ensureDraftRepoConfigCommittedFn: () => true,
      ensureMissionBranchFn: (_repo, branch, { baseBranch } = {}) => {
        const result = spawnSync('git', ['config', '--local', '--replace-all', `branch.${branch}.parallixBase`, baseBranch || 'main'], { cwd: root });
        assert.equal(result.status, 0);
      },
      ensureWorktreeFn: () => {},
      ensureGraphifyWorkspaceFn: () => {},
      ensureGraphifyIgnoreFn: () => true,
      // Scaffold the historical document with a base that Git must override.
      ensureMissionFileFn: () => {
        fs.mkdirSync(path.dirname(missionFile), { recursive: true });
        fs.writeFileSync(missionFile, '# Mission: Stale (task-stale)\n\nBase-Branch: friday-08-21\n\n## Goal\nDo the thing.\n');
        return missionFile;
      },
      bootstrapBacklogTaskFn: () => true,
      transitionTaskFn: () => true,
      readAgentConfigOrExitFn: () => ({}),
      selectAgentFn: () => 'codex',
      startDraftAgentFn: async () => ({ agent: 'codex', result: { status: 0 } }),
      missionServicesFn: async () => (draftMissionServicesFixture({
        repositoryId: fixtureRepositoryId('main'),
        lifecycle: { transition: async (request) => ({ status: 'completed' as const, value: { version: fixtureVersion(2), mission: fixtureMission(request.missionId, { status: 'refined' }), previousAssignee: null, from: 'backlog', to: 'refined', laneChanged: true }, durableEvidence: [] }) },
        intake: { execute: async (request) => ({ status: 'completed' as const, value: { version: fixtureVersion(1), mission: fixtureMission(request.missionId, { status: 'backlog' }) }, durableEvidence: [] }) },
      })),
      recordDraftImplementerFn: () => {},
      enforceDraftCommitSafetyFn: () => false,
      validateDraftClassificationFn: () => ({ ok: true as const }),
      [normalizeKey]: () => ({ ok: true as const, [typeKey]: 'ai_sdlc' }),
      exitFn: (code) => { throw new Error(`unexpected exit ${code}`); },
      logFn: () => {},
      errorFn: (msg) => { throw new Error(`unexpected error: ${msg}`); }
    });

    // The typed base takes precedence without modifying a historical document.
    const content = fs.readFileSync(missionFile, 'utf8');
    assert.ok(content.includes('Base-Branch: friday-08-21'));
    assert.equal(resolveMissionBaseBranch('task-stale', root), 'main');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// Re-drafting from a non-primary branch must replace any previous base value with
// the new launch branch.
test('runDraftCommand records a non-primary launch branch over a previous base on re-draft', async () => {
  const root = tempGitRepoOnMain();
  const missionFile = path.join(missionDirForSlug(root, 'task-relaunch'), 'MISSION.md');

  try {
    await runDraftCommand(['task-relaunch'], { configuration: resolveConfiguration(process.env),
      inferSlugFn: () => 'task-relaunch',
      resolveMainRepoFn: () => root,
      conventionalWorktreePathFn: () => path.join(root, 'task-relaunch'),
      ensureRepoExistsFn: () => true,
      resolveTaskFileFn: () => ({ ok: true as const, taskFile: path.join(root, 'backlog', 'tasks', 'task-relaunch.md'), matches: [] }),
      checkBacklogIntegrityFn: () => [],
      detectLaunchBaseBranchFn: () => 'feature/two', // re-drafting from a feature branch
      ensureStandaloneMissionBaselineFn: () => ({ committed: false }),
      ensureDraftRepoConfigCommittedFn: () => true,
      ensureMissionBranchFn: (_repo, branch, { baseBranch } = {}) => {
        const result = spawnSync('git', ['config', '--local', '--replace-all', `branch.${branch}.parallixBase`, baseBranch ?? 'main'], { cwd: root });
        assert.equal(result.status, 0);
      },
      ensureWorktreeFn: () => {},
      ensureGraphifyWorkspaceFn: () => {},
      ensureGraphifyIgnoreFn: () => true,
      // Scaffold the historical document with a base that Git must override.
      ensureMissionFileFn: () => {
        fs.mkdirSync(path.dirname(missionFile), { recursive: true });
        fs.writeFileSync(missionFile, '# Mission: Relaunch (task-relaunch)\n\nBase-Branch: friday-08-21\n\n## Goal\nDo the thing.\n');
        return missionFile;
      },
      bootstrapBacklogTaskFn: () => true,
      transitionTaskFn: () => true,
      readAgentConfigOrExitFn: () => ({}),
      selectAgentFn: () => 'codex',
      startDraftAgentFn: async () => ({ agent: 'codex', result: { status: 0 } }),
      missionServicesFn: async () => (draftMissionServicesFixture({
        repositoryId: fixtureRepositoryId('main'),
        lifecycle: { transition: async (request) => ({ status: 'completed' as const, value: { version: fixtureVersion(2), mission: fixtureMission(request.missionId, { status: 'refined' }), previousAssignee: null, from: 'backlog', to: 'refined', laneChanged: true }, durableEvidence: [] }) },
        intake: { execute: async (request) => ({ status: 'completed' as const, value: { version: fixtureVersion(1), mission: fixtureMission(request.missionId, { status: 'backlog' }) }, durableEvidence: [] }) },
      })),
      recordDraftImplementerFn: () => {},
      enforceDraftCommitSafetyFn: () => false,
      validateDraftClassificationFn: () => ({ ok: true as const }),
      [normalizeKey]: () => ({ ok: true as const, [typeKey]: 'ai_sdlc' }),
      exitFn: (code) => { throw new Error(`unexpected exit ${code}`); },
      logFn: () => {},
      errorFn: (msg) => { throw new Error(`unexpected error: ${msg}`); }
    });

    // A historical document stays untouched; Git records the current base.
    const content = fs.readFileSync(missionFile, 'utf8');
    assert.ok(content.includes('Base-Branch: friday-08-21'));
    assert.equal(resolveMissionBaseBranch('task-relaunch', root), 'feature/two');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// Draft start must not surface a classification [FAIL] status line when the task
// has no classification label yet: the label is intentionally unset at start
// (the draft prompt instructs the agent to set it) and the hard gate runs later
// in postProcess via normalizeDraftClassification. Regression for task-2496.
// The task file lives in the worktree: the scaffold step resolves the
// classification against ctx.targetWorktree (the conventional worktree path), so
// an unset label there yields the genuine "Missing or invalid classification"
// error at the scaffold call site.
test('runDraftCommand scaffold does not emit a classification FAIL for an unset label', async () => {
  const root = tempGitRepoOnMain();
  const missionFile = path.join(missionDirForSlug(root, 'task-noclass'), 'MISSION.md');
  const worktree = path.join(root, 'task-noclass-worktree');
  const taskFile = path.join(worktree, 'backlog', 'tasks', 'task-noclass - no class.md');
  fs.mkdirSync(path.dirname(taskFile), { recursive: true });
  fs.writeFileSync(taskFile, '---\nid: task-noclass\ntitle: no class\nlabels: []\n---\n');

  const errors: string[] = [];
  try {
    await runDraftCommand(['task-noclass'], { configuration: resolveConfiguration(process.env),
      inferSlugFn: () => 'task-noclass',
      resolveMainRepoFn: () => root,
      conventionalWorktreePathFn: () => worktree,
      ensureRepoExistsFn: () => true,
      resolveTaskFileFn: () => ({ ok: true as const, taskFile, matches: [] }),
      checkBacklogIntegrityFn: () => [],
      detectLaunchBaseBranchFn: () => null,
      ensureStandaloneMissionBaselineFn: () => ({ committed: false }),
      ensureMissionBranchFn: () => {},
      ensureWorktreeFn: () => {},
      ensureGraphifyWorkspaceFn: () => {},
      ensureGraphifyIgnoreFn: () => true,
      ensureMissionFileFn: () => {
        fs.mkdirSync(path.dirname(missionFile), { recursive: true });
        fs.writeFileSync(missionFile, '# Mission: NoClass (task-noclass)\n\n## Goal\nDo the thing.\n');
        return missionFile;
      },
      bootstrapBacklogTaskFn: () => true,
      transitionTaskFn: () => true,
      readAgentConfigOrExitFn: () => ({}),
      selectAgentFn: () => 'codex',
      startDraftAgentFn: async () => ({ agent: 'codex', result: { status: 0 } }),
      missionServicesFn: async () => (draftMissionServicesFixture({
        repositoryId: fixtureRepositoryId('main'),
        lifecycle: { transition: async (request) => ({ status: 'completed' as const, value: { version: fixtureVersion(1), mission: fixtureMission(request.missionId, { status: 'refined' }), previousAssignee: null, from: 'backlog', to: 'refined', laneChanged: true }, durableEvidence: [] }) },
        intake: { execute: async (request) => ({ status: 'completed' as const, value: { version: fixtureVersion(1), mission: fixtureMission(request.missionId, { status: 'backlog' }) }, durableEvidence: [] }) },
      })),
      recordDraftImplementerFn: () => {},
      enforceDraftCommitSafetyFn: () => false,
      // Leave validateDraftClassificationFn unset so the real helper runs.
      [normalizeKey]: () => ({ ok: true as const, [typeKey]: 'ai_sdlc' }),
      exitFn: (code) => { throw new Error(`unexpected exit ${code}`); },
      logFn: () => {},
      errorFn: (msg) => { errors.push(String(msg)); },
    });

    // The scaffold step must not surface a classification FAIL at draft start.
    assert.ok(
      !errors.some((m) => /FAIL.*(?:Missing or invalid classification|Mission .* is absent from the px database)/i.test(m)),
      `scaffold must not emit a classification FAIL at draft start, captured: ${JSON.stringify(errors)}`,
    );
    // The draft is not blocked: the scaffold step returned without exiting.
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// Re-drafting an existing mission worktree from the primary branch must reuse
// the pre-existing mission branch (not rebuild it off the stale base) while still
// correcting the recorded base to the primary branch.
test('runDraftCommand reuses the existing mission branch and clears the stale base on a primary re-draft', async () => {
  const root = tempGitRepoOnMain();
  const missionFile = path.join(missionDirForSlug(root, 'task-reuse'), 'MISSION.md');
  const ensured: string[] = [];

  try {
    await runDraftCommand(['task-reuse'], { configuration: resolveConfiguration(process.env),
      inferSlugFn: () => 'task-reuse',
      resolveMainRepoFn: () => root,
      conventionalWorktreePathFn: () => path.join(root, 'task-reuse'),
      ensureRepoExistsFn: () => true,
      resolveTaskFileFn: () => ({ ok: true as const, taskFile: path.join(root, 'backlog', 'tasks', 'task-reuse.md'), matches: [] }),
      checkBacklogIntegrityFn: () => [],
      detectLaunchBaseBranchFn: () => null, // re-draft from the primary branch over an existing mission
      ensureStandaloneMissionBaselineFn: () => ({ committed: false }),
      ensureMissionBranchFn: (_repo, branch) => {
        ensured.push(branch);
        const result = spawnSync('git', ['config', '--local', '--replace-all', `branch.${branch}.parallixBase`, 'main'], { cwd: root });
        assert.equal(result.status, 0);
      },
      ensureWorktreeFn: () => {},
      ensureGraphifyWorkspaceFn: () => {},
      ensureGraphifyIgnoreFn: () => true,
      ensureMissionFileFn: () => {
        fs.mkdirSync(path.dirname(missionFile), { recursive: true });
        fs.writeFileSync(missionFile, '# Mission: Reuse (task-reuse)\n\nBase-Branch: friday-08-21\n\n## Goal\nDo the thing.\n');
        return missionFile;
      },
      bootstrapBacklogTaskFn: () => true,
      transitionTaskFn: () => true,
      readAgentConfigOrExitFn: () => ({}),
      selectAgentFn: () => 'codex',
      startDraftAgentFn: async () => ({ agent: 'codex', result: { status: 0 } }),
      missionServicesFn: async () => (draftMissionServicesFixture({
        repositoryId: fixtureRepositoryId('main'),
        lifecycle: { transition: async (request) => ({ status: 'completed' as const, value: { version: fixtureVersion(2), mission: fixtureMission(request.missionId, { status: 'refined' }), previousAssignee: null, from: 'backlog', to: 'refined', laneChanged: true }, durableEvidence: [] }) },
        intake: { execute: async (request) => ({ status: 'completed' as const, value: { version: fixtureVersion(1), mission: fixtureMission(request.missionId, { status: 'backlog' }) }, durableEvidence: [] }) },
      })),
      recordDraftImplementerFn: () => {},
      enforceDraftCommitSafetyFn: () => false,
      validateDraftClassificationFn: () => ({ ok: true as const }),
      [normalizeKey]: () => ({ ok: true as const, [typeKey]: 'ai_sdlc' }),
      exitFn: (code) => { throw new Error(`unexpected exit ${code}`); },
      logFn: () => {},
      errorFn: (msg) => { throw new Error(`unexpected error: ${msg}`); }
    });

    // The pre-existing mission branch is reused, not rebuilt off the stale base.
    assert.equal(ensured.length, 1, 'mission branch ensured exactly once');
    assert.equal(ensured[0], 'mission/task-reuse', 'reuse the existing mission branch');
    const content = fs.readFileSync(missionFile, 'utf8');
    assert.ok(content.includes('Base-Branch: friday-08-21'));
    assert.equal(resolveMissionBaseBranch('task-reuse', root), 'main');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------- ensureWorktree ----------

test('ensureWorktree creates worktree when target directory is absent', () => {
  const gitCalls: string[][] = [];

  ensureWorktree('/repo', '/repo-task-test', 'mission/task-test', {
    existsFn: () => false,
    gitFn: (args) => {
      gitCalls.push(args);
      return { signal: null,  status: 0, stdout: '', stderr: '' };
    },
    logFn: () => {}
  });

  assert.deepEqual(gitCalls, [['-C', '/repo', 'worktree', 'add', '/repo-task-test', 'mission/task-test']]);
});

test('ensureWorktree ignores add error when target directory already exists', () => {
  const gitCalls: string[][] = [];

  ensureWorktree('/repo', '/repo-task-test', 'mission/task-test', {
    existsFn: () => true,
    gitFn: (args) => {
      gitCalls.push(args);
      throw new Error('already exists');
    },
    logFn: () => {}
  });

  assert.deepEqual(gitCalls, [['-C', '/repo', 'worktree', 'add', '/repo-task-test', 'mission/task-test']]);
});

test('ensureWorktree exits 1 when creating a missing worktree fails', () => {
  let exitCode: { value: number | undefined | null } = { value: null };
  const errors: string[] = [];

  ensureWorktree('/repo', '/repo-task-test', 'mission/task-test', {
    existsFn: () => false,
    gitFn: () => {
      throw new Error('boom');
    },
    logFn: () => {},
    errorFn: (msg) => errors.push(msg),
    exitFn: (code) => { exitCode.value = code; }
  });

  assert.equal(exitCode.value, 1);
  assert.ok(errors.some(msg => msg.includes('Could not create worktree: boom')));
});

// ---------- ensureMissionFile / ensureRepoExists ----------

test('ensureMissionFile leaves the retired mission tree absent', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mission-file-test-'));
  try {
    assert.equal(ensureMissionFile(tmpRoot, 'task-test'), '');
    assert.equal(fs.existsSync(path.join(tmpRoot, 'missions')), false);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('ensureMissionFile does not inspect an existing retired mission file', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mission-file-existing-'));
  try {
    const missionDir = path.join(tmpRoot, 'missions', 'task-test');
    const missionFile = path.join(missionDir, 'MISSION.md');
    fs.mkdirSync(missionDir, { recursive: true });
    fs.writeFileSync(missionFile, 'custom mission');

    const result = ensureMissionFile(tmpRoot, 'task-test');

    assert.equal(result, '');
    assert.equal(fs.readFileSync(missionFile, 'utf8'), 'custom mission');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('ensureRepoExists returns true when repo exists', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'repo-exists-'));
  try {
    assert.equal(ensureRepoExists(tmpRoot), true);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('ensureRepoExists returns false and exits when repo is missing', () => {
  let exitCode: { value: number | undefined | null } = { value: null };
  const errors: string[] = [];
  const result = ensureRepoExists('/definitely/missing/repo', (code) => { exitCode.value = code; }, (msg) => errors.push(msg));
  assert.equal(result, false);
  assert.equal(exitCode.value, 1);
  assert.ok(errors.some(msg => msg.includes('Main repository not found')));
});

// ---------- bootstrapBacklogTask ----------

test('bootstrapBacklogTask returns true when task already exists in worktree', () => {
  const result = bootstrapBacklogTask('/tmp/worktree', '/tmp/repo', 'task-exists', {
    resolveTaskFileFn: () => ({ matches: ['/tmp/worktree/backlog/tasks/task-exists.md'],  ok: true as const, taskFile: '/tmp/worktree/backlog/tasks/task-exists.md' }),
    gitFn: () => {
      throw new Error('git should not run for existing task');
    },
    logFn: () => {}
  });

  assert.equal(result, true);
});

test('bootstrapBacklogTask copies task from main repo and commits', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bootstrap-test-'));
  const mainRepo = path.join(tmpRoot, 'main');
  const worktree = path.join(tmpRoot, 'worktree');
  fs.mkdirSync(path.join(mainRepo, 'backlog', 'tasks'), { recursive: true });
  fs.mkdirSync(path.join(worktree, 'backlog', 'tasks'), { recursive: true });

  const taskFile = path.join(mainRepo, 'backlog', 'tasks', 'task-test.md');
  fs.writeFileSync(taskFile, '# Task Test');
  const gitCalls: string[][] = [];

  try {
    const result = bootstrapBacklogTask(worktree, mainRepo, 'task-test', {
      resolveTaskFileFn: (_slug, repo) => {
        if (repo === worktree) return { matches: [],  ok: false as const, reason: 'missing' as const };
        return { matches: [],  ok: true as const, taskFile };
      },
      gitFn: (args) => {
        gitCalls.push(args);
        return { signal: null,  status: 0, stdout: '', stderr: '' };
      },
      logFn: () => {}
    });
    assert.equal(result, true);
    assert.ok(fs.existsSync(path.join(worktree, 'backlog', 'tasks', 'task-test.md')));
    assert.ok(gitCalls.some(args => args.join(' ') === '-C ' + worktree + ' add backlog/tasks/task-test.md'));
assert.ok(gitCalls.some(args => args.includes('commit') && args.includes(`backlog(task-test): bootstrap task from ${PRIMARY}`)));
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('bootstrapBacklogTask returns false when bootstrap commit fails', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bootstrap-commit-fail-'));
  const mainRepo = path.join(tmpRoot, 'main');
  const worktree = path.join(tmpRoot, 'worktree');
  fs.mkdirSync(path.join(mainRepo, 'backlog', 'tasks'), { recursive: true });
  fs.mkdirSync(worktree, { recursive: true });
  const taskFile = path.join(mainRepo, 'backlog', 'tasks', 'task-test.md');
  fs.writeFileSync(taskFile, '# Task Test');

  try {
    const result = bootstrapBacklogTask(worktree, mainRepo, 'task-test', {
      resolveTaskFileFn: (_slug, repo) => repo === worktree ? { ok: false, reason: 'missing', matches: [] } : { ok: true, taskFile, matches: [taskFile] },
      gitFn: (args) => {
        if (args.includes('commit')) throw new Error('commit failed');
        return { signal: null,  status: 0, stdout: '', stderr: '' };
      },
      logFn: () => {}
    });

    assert.equal(result, false);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('bootstrapBacklogTask returns false when task missing in main repo', () => {
  const result = bootstrapBacklogTask('/tmp/worktree', '/tmp/repo', 'task-missing', {
    resolveTaskFileFn: () => ({ matches: [], reason: 'missing' as const,  ok: false as const }),
    gitFn: () => {
      throw new Error('git should not run when task is missing');
    },
    logFn: () => {}
  });

  assert.equal(result, false);
});

test('bootstrapBacklogTask creates a synthetic unknown-classification task when requested', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'draft-synthetic-task-'));
  const worktree = path.join(root, 'wt');
  fs.mkdirSync(worktree, { recursive: true });

  try {
    const ok = bootstrapBacklogTask(worktree, '/tmp/repo', 'adhoc-sample', {
      resolveTaskFileFn: () => ({ matches: [],  ok: false as const, reason: 'missing' as const }),
      gitFn: () => ({ signal: null,  status: 0, stdout: '', stderr: '' }),
      syntheticTask: {
        id: 'ADHOC-SAMPLE-1234ABCD',
        title: 'Sample task',
        intent: 'create sample output',
        source: 'synthetic-free-text',
      },
      logFn: () => {},
      errorFn: () => {}
    });

    const created = fs.readdirSync(path.join(worktree, 'backlog', 'tasks'))[0];
    const content = fs.readFileSync(path.join(worktree, 'backlog', 'tasks', created), 'utf8');
    assert.equal(ok, true);
    assert.match(content, /labels: \[unknown\]/);
    assert.match(content, /source: synthetic/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------- classifyDraftEntries ----------

test('classifyDraftEntries separates conflicts, expected files, and unexpected files', () => {
  const entries = classifyDraftEntries([
    'UU missions/task-test/MISSION.md',
    ' M missions/task-test/CP-1.md',
    '?? backlog/tasks/task-test.md',
    ' M package.json'
  ], 'task-test', '/tmp/wt');

  assert.deepEqual(entries.conflictEntries.map(entry => entry.filePath), ['missions/task-test/MISSION.md']);
  assert.deepEqual(entries.expectedEntries.map(entry => entry.filePath), [
    'missions/task-test/CP-1.md',
    'backlog/tasks/task-test.md'
  ]);
  assert.deepEqual(entries.unexpectedEntries.map(entry => entry.filePath), ['package.json']);
});

test('isUnmergedStatus covers all git unmerged status variants', () => {
  for (const status of ['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU']) {
    assert.equal(isUnmergedStatus(status), true, status);
  }
  assert.equal(isUnmergedStatus(' M'), false);
  assert.equal(isUnmergedStatus('??'), false);
});

test('isExpectedDraftPath matches mission directory and Backlog task paths', () => {
  assert.equal(isExpectedDraftPath('missions/task-test/MISSION.md', 'task-test', '/tmp/wt'), true);
  assert.equal(isExpectedDraftPath('backlog/tasks/task-test.md', 'task-test', '/tmp/wt'), true);
  assert.equal(isExpectedDraftPath('backlog/completed/2026-04-task-test.md', 'task-test', '/tmp/wt'), true);
  assert.equal(isExpectedDraftPath('docs/missions/2026/task-other/MISSION.md', 'task-test', '/tmp/wt'), false);
});

test('isExpectedDraftPath accepts the collapsed untracked mission tree and the harness gitignore', () => {
  // git reports a wholly untracked tree as its top directory (`?? missions/`),
  // and the harness appends its own workflow entries to `.gitignore` during
  // setup — neither is an unexpected file the operator should be warned about.
  assert.equal(isExpectedDraftPath('missions/', 'task-test', '/tmp/wt'), true);
  assert.equal(isExpectedDraftPath('.gitignore', 'task-test', '/tmp/wt'), true);
  assert.equal(isExpectedDraftPath('src/', 'task-test', '/tmp/wt'), false);
});

// ---------- enforceDraftCommitSafety variants ----------

test('enforceDraftCommitSafety returns false when no dirty entries', () => {
  const result = enforceDraftCommitSafety({
    slug: 'task-test',
    worktree: '/tmp/wt',
    dirtyEntries: []
  });

  assert.equal(result, false);
});

test('enforceDraftCommitSafety creates fallback commit with dirty entries', () => {
  const gitCalls: string[][] = [];
  const result = enforceDraftCommitSafety({
    slug: 'task-test',
    worktree: '/tmp/wt',
    dirtyEntries: [' M backlog/tasks/task-test.md', '?? notes.txt'],
    gitImpl(args) {
      gitCalls.push(args);
      return { signal: null,  status: 0, stdout: '', stderr: '' };
    }
  });

  assert.equal(result, true);
  assert.ok(gitCalls.some(args => args.includes('add') && args.includes('backlog/tasks/task-test.md') && args.includes('notes.txt')));
  assert.ok(gitCalls.some(args => args.includes('commit') && args.includes('draft(task-test): capture agent output')));
});

test('enforceDraftCommitSafety refuses generated mission documents before staging', () => {
  const gitCalls: string[][] = [];
  for (const file of ['MISSION.md', 'CP-1.md']) {
    assert.throws(() => enforceDraftCommitSafety({
      slug: 'task-test',
      worktree: '/tmp/wt',
      dirtyEntries: [` M missions/task-test/${file}`],
      gitImpl(args) { gitCalls.push(args); return { signal: null,  status: 0, stdout: '', stderr: '' }; },
    }), /refuses to commit/);
  }
  assert.deepEqual(gitCalls, []);
});

test('enforceDraftCommitSafety catches a generated document in a collapsed untracked tree', () => {
  const worktree = fs.mkdtempSync(path.join(os.tmpdir(), 'draft-retired-tree-'));
  try {
    const missionDir = missionDirForSlug(worktree, 'task-test');
    fs.mkdirSync(missionDir, { recursive: true });
    fs.writeFileSync(path.join(missionDir, 'MISSION.md'), '# placeholder');
    assert.throws(() => enforceDraftCommitSafety({
      slug: 'task-test', worktree, dirtyEntries: ['?? missions/'],
      gitImpl: () => { throw new Error('must not stage'); },
    }), /refuses to commit.*MISSION\.md/);
  } finally {
    fs.rmSync(worktree, { recursive: true, force: true });
  }
});

test('enforceDraftCommitSafety throws on shared-file conflicts', () => {
  assert.throws(
    () => enforceDraftCommitSafety({
      slug: 'task-test',
      worktree: '/tmp/wt',
      dirtyEntries: ['DD shared-file.txt'],
      gitImpl: () => ({ signal: null,  status: 0, stdout: '', stderr: '' })
    }),
    /shared-file conflicts: shared-file\.txt/
  );
});

test('enforceDraftCommitSafety throws when fallback commit fails', () => {
  assert.throws(
    () => enforceDraftCommitSafety({
      slug: 'task-test',
      worktree: '/tmp/wt',
      dirtyEntries: [' M backlog/tasks/task-test.md'],
      gitImpl(args) {
        if (args.includes('commit')) return { signal: null,  status: 1, stdout: '', stderr: 'no changes' };
        return { signal: null,  status: 0, stdout: '', stderr: '' };
      }
    }),
    /could not create fallback commit/
  );
});

test('enforceDraftCommitSafety throws when the mission backlog task is deleted', () => {
  assert.throws(
    () => enforceDraftCommitSafety({
      slug: 'task-test',
      worktree: '/tmp/wt',
      dirtyEntries: [' D backlog/tasks/task-test.md'],
      gitImpl: () => ({ signal: null,  status: 0, stdout: '', stderr: '' })
    }),
    /deletion of the mission backlog task/
  );
});

test('enforceDraftCommitSafety throws when the mission backlog task is renamed away', () => {
  assert.throws(
    () => enforceDraftCommitSafety({
      slug: 'task-test',
      worktree: '/tmp/wt',
      dirtyEntries: ['R  backlog/tasks/task-test.md -> backlog/drafts/task-test.md'],
      gitImpl: () => ({ signal: null,  status: 0, stdout: '', stderr: '' })
    }),
    /rename\/move of the mission backlog task/
  );
});

test('enforceDraftCommitSafety stages git-quoted paths from the task-1218 transcript without the quotes', () => {
  const gitCalls: string[][] = [];
  const result = enforceDraftCommitSafety({
    slug: 'task-1218',
    worktree: '/tmp/wt',
    dirtyEntries: [
      ' M "backlog/tasks/task-1207 - add-automatic-pricing-functionality-to-BE-Web.md"',
      ' M server/build.gradle.kts',
      '?? docs/missions/2026/task-1207/'
    ],
    gitImpl(args) {
      gitCalls.push(args);
      return { signal: null,  status: 0, stdout: '', stderr: '' };
    }
  });

  assert.equal(result, true);
  const addCall = gitCalls.find(args => args.includes('add'));
  assert.ok(addCall, 'expected a git add call');
  // The quoted path must be staged decoded (no surrounding quotes), otherwise
  // `git add --` treats the quoted string as a pathspec that matches no file.
  assert.ok(
    addCall.includes('backlog/tasks/task-1207 - add-automatic-pricing-functionality-to-BE-Web.md'),
    'expected the unquoted task-1207 path to be staged'
  );
  assert.ok(
    !addCall.some(arg => arg.startsWith('"')),
    'no staged path should retain literal git-status quotes'
  );
  assert.ok(addCall.includes('server/build.gradle.kts'));
  assert.ok(addCall.includes('docs/missions/2026/task-1207/'));
  assert.ok(gitCalls.some(args =>
    args.includes('commit') &&
    args.includes('draft(task-1218): capture agent output') &&
    args.includes('Safety harness: capture draft worktree changes left uncommitted by the agent.')
  ));
});

test('enforceDraftCommitSafety stages a rename with quoted source and destination, unquoting the destination', () => {
  const gitCalls: string[][] = [];
  const result = enforceDraftCommitSafety({
    slug: 'task-1218',
    worktree: '/tmp/wt',
    dirtyEntries: ['R  "docs/missions/2026/task-1218/old name.md" -> "docs/missions/2026/task-1218/new name.md"'],
    gitImpl(args) {
      gitCalls.push(args);
      return { signal: null,  status: 0, stdout: '', stderr: '' };
    }
  });

  assert.equal(result, true);
  const addCall = gitCalls.find(args => args.includes('add'));
  assert.ok(addCall, 'expected a git add call');
  assert.ok(
    addCall.includes('docs/missions/2026/task-1218/new name.md'),
    'expected the unquoted rename destination to be staged'
  );
  assert.ok(
    !addCall.includes('docs/missions/2026/task-1218/old name.md'),
    'rename source should not be staged as a separate path'
  );
});

test('enforceDraftCommitSafety stages a quoted path containing parentheses and special characters decoded', () => {
  const gitCalls: string[][] = [];
  const result = enforceDraftCommitSafety({
    slug: 'task-1218',
    worktree: '/tmp/wt',
    dirtyEntries: ['?? "web-client/src/components/Price (legacy) & co.tsx"'],
    gitImpl(args) {
      gitCalls.push(args);
      return { signal: null,  status: 0, stdout: '', stderr: '' };
    }
  });

  assert.equal(result, true);
  const addCall = gitCalls.find(args => args.includes('add'));
  assert.ok(addCall, 'expected a git add call');
  assert.ok(addCall.includes('web-client/src/components/Price (legacy) & co.tsx'));
  assert.ok(!addCall.some(arg => arg.startsWith('"')), 'no staged path should retain literal quotes');
});

test('enforceDraftCommitSafety decodes octal-escaped non-ASCII bytes in quoted paths', () => {
  const gitCalls: string[][] = [];
  // git C-escapes bytes >= 0x80 as octal under the default core.quotePath; the
  // UTF-8 for "å" is 0xC3 0xA5 -> "\303\245".
  const result = enforceDraftCommitSafety({
    slug: 'task-1218',
    worktree: '/tmp/wt',
    dirtyEntries: ['?? "docs/missions/2026/task-1218/sm\\303\\245tt.md"'],
    gitImpl(args) {
      gitCalls.push(args);
      return { signal: null,  status: 0, stdout: '', stderr: '' };
    }
  });

  assert.equal(result, true);
  const addCall = gitCalls.find(args => args.includes('add'));
  assert.ok(addCall, 'expected a git add call');
  assert.ok(addCall.includes('docs/missions/2026/task-1218/smått.md'), 'expected UTF-8 decoded path');
});

test('enforceDraftCommitSafety still blocks deletion of a quoted mission task path', () => {
  assert.throws(
    () => enforceDraftCommitSafety({
      slug: 'task-1207',
      worktree: '/tmp/wt',
      dirtyEntries: [' D "backlog/tasks/task-1207 - add-automatic-pricing-functionality-to-BE-Web.md"'],
      gitImpl: () => ({ signal: null,  status: 0, stdout: '', stderr: '' })
    }),
    /deletion of the mission backlog task: backlog\/tasks\/task-1207 - add-automatic-pricing-functionality-to-BE-Web\.md/
  );
});

test('recordDraftImplementer supplies the mission worktree to the shared transition', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-draft-wt-resolve-'));
  try {
    const worktree = path.join(root, 'visualBoard-task-086');
    const taskDir = path.join(worktree, 'backlog', 'tasks');
    fs.mkdirSync(taskDir, { recursive: true });
    const taskFile = path.join(taskDir, 'task-086 - some-task.md');
    fs.writeFileSync(taskFile, 'status: active');

    const calls: { slug: string; status: string; options: { implementer?: string | null | undefined; clearAssignee?: boolean; rootDir?: string; log?: (_message: string) => void; } | undefined; }[] = [];
    const logs: string[] = [];
    recordDraftImplementer({
      selected: 'gemini',
      actual: 'gemini',
      taskResolution: { ok: true, taskFile },
      slug: 'task-086',
      worktree,
      log(message) { logs.push(message); },
      getTaskStatusFn: () => 'active',
      async transitionTaskFn(slug, status, options) { calls.push({ slug, status, options }); return true; }
    });

    assert.equal(calls.length, 1);
    assert.equal(calls[0].slug, 'task-086');
    assert.equal(calls[0].status, 'active');
    assert.ok(calls[0].options != null);
    assert.equal(calls[0].options.rootDir, worktree);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('bootstrapBacklogTask copies task from main repo if missing in worktree', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-draft-test-'));
  try {
    const mainRepo = path.join(root, 'main');
    const worktree = path.join(root, 'wt');
    const taskRelPath = path.join('backlog', 'tasks', 'task-999 example.md');
    const mainTaskPath = path.join(mainRepo, taskRelPath);
    const wtTaskPath = path.join(worktree, taskRelPath);

    fs.mkdirSync(path.dirname(mainTaskPath), { recursive: true });
    fs.writeFileSync(mainTaskPath, 'status: backlog');

    fs.mkdirSync(worktree, { recursive: true });

    const ok = bootstrapBacklogTask(worktree, mainRepo, 'task-999');

    assert.equal(ok, true);
    assert.equal(fs.existsSync(wtTaskPath), true);
    assert.equal(fs.readFileSync(wtTaskPath, 'utf8'), 'status: backlog');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('bootstrapBacklogTask returns false when task is missing on main', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-draft-fail-test-'));
  try {
    const mainRepo = path.join(root, 'main');
    const worktree = path.join(root, 'wt');
    fs.mkdirSync(mainRepo, { recursive: true });
    fs.mkdirSync(worktree, { recursive: true });

    const ok = bootstrapBacklogTask(worktree, mainRepo, 'task-none');
    assert.equal(ok, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('ensureGraphifyWorkspace creates an independent graphify-out directory in the worktree', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-graphify-dir-'));

  try {
    const worktree = path.join(root, 'visualBoard-task-999');
    const targetGraph = path.join(worktree, 'graphify-out');

    fs.mkdirSync(worktree, { recursive: true });

    const created = ensureGraphifyWorkspace(worktree, root);

    assert.equal(created, true);
    assert.equal(fs.lstatSync(targetGraph).isDirectory(), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------- runDraftCommand — status transition contract ----------

test('runDraftCommand transitions task to backlog after setup completes', async () => {
  const transitions: { slug: string; status: string; rootDir: string | undefined; }[] = [];
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'run-draft-backlog-'));
  const taskFile = path.join(tmpRoot, 'backlog', 'tasks', 'task-tst.md');
  fs.mkdirSync(path.dirname(taskFile), { recursive: true });
  fs.writeFileSync(taskFile, ['---', 'id: TASK-TST', 'labels: [ai_sdlc]', 'status: backlog', '---'].join('\n'));

  try {
    await runDraftCommand(['task-tst'], { configuration: resolveConfiguration(process.env),
      inferSlugFn: () => 'task-tst',
      resolveMainRepoFn: () => tmpRoot,
      conventionalWorktreePathFn: () => '/wt-tst',
      ensureRepoExistsFn: () => true,
      resolveTaskFileFn: () => ({ ok: true as const, taskFile, matches: [] }),
      checkBacklogIntegrityFn: () => [],
      detectLaunchBaseBranchFn: () => null,
      ensureMissionBranchFn: () => {},
      ensureWorktreeFn: () => {},
      ensureGraphifyWorkspaceFn: () => {},
      ensureMissionFileFn: () => '/wt-tst/docs/missions/2026/task-tst/MISSION.md',
      bootstrapBacklogTaskFn: () => true,
      transitionTaskFn: (slug, status, opts) => { transitions.push({ slug, status, rootDir: opts?.rootDir }); return true; },
      readAgentConfigOrExitFn: () => ({}),
      selectAgentFn: () => 'codex',
      startDraftAgentFn: async () => ({ agent: 'codex', result: { status: 0 } }),
      missionServicesFn: async () => (draftMissionServicesFixture({
        repositoryId: fixtureRepositoryId('main'),
        lifecycle: { transition: async (request) => ({ status: 'completed' as const, value: { version: fixtureVersion(2), mission: fixtureMission(request.missionId, { status: 'refined' }), previousAssignee: null, from: 'backlog', to: 'refined', laneChanged: true }, durableEvidence: [] }) },
        intake: { execute: async (request) => ({ status: 'completed' as const, value: { version: fixtureVersion(1), mission: fixtureMission(request.missionId, { status: 'backlog' }) }, durableEvidence: [] }) },
      })),
      recordDraftImplementerFn: () => {},
      enforceDraftCommitSafetyFn: () => false,
      validateDraftClassificationFn: () => ({ ok: true as const }),
      [normalizeKey]: () => ({ ok: true as const, [typeKey]: 'ai_sdlc' }),
      exitFn: (code) => { throw new Error(`unexpected exit ${code}`); },
      logFn: () => {},
      errorFn: (msg) => { throw new Error(`unexpected error: ${msg}`); }
    });
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }

  const backlogTransition = transitions.find(t => t.status === 'backlog');
  assert.ok(backlogTransition, 'must transition to backlog after setup');
  assert.equal(backlogTransition.slug, 'task-tst');
  assert.equal(backlogTransition.rootDir, '/wt-tst');
});

test('runDraftCommand transitions task to refined after draft agent succeeds and safety harness passes', async () => {
  const transitions: { slug: string; status: string; rootDir: string | undefined; }[] = [];
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'run-draft-ready-'));
  const taskFile = path.join(tmpRoot, 'backlog', 'tasks', 'task-tst.md');
  fs.mkdirSync(path.dirname(taskFile), { recursive: true });
  fs.writeFileSync(taskFile, ['---', 'id: TASK-TST', 'labels: [ai_sdlc]', 'status: backlog', '---'].join('\n'));

  try {
    await runDraftCommand(['task-tst'], { configuration: resolveConfiguration(process.env),
      inferSlugFn: () => 'task-tst',
      resolveMainRepoFn: () => tmpRoot,
      conventionalWorktreePathFn: () => '/wt-tst',
      ensureRepoExistsFn: () => true,
      resolveTaskFileFn: () => ({ ok: true as const, taskFile, matches: [] }),
      checkBacklogIntegrityFn: () => [],
      detectLaunchBaseBranchFn: () => null,
      ensureMissionBranchFn: () => {},
      ensureWorktreeFn: () => {},
      ensureGraphifyWorkspaceFn: () => {},
      ensureMissionFileFn: () => '/wt-tst/docs/missions/2026/task-tst/MISSION.md',
      bootstrapBacklogTaskFn: () => true,
      transitionTaskFn: (slug, status, opts) => { transitions.push({ slug, status, rootDir: opts?.rootDir }); return true; },
      readAgentConfigOrExitFn: () => ({}),
      selectAgentFn: () => 'codex',
      startDraftAgentFn: async () => ({ agent: 'codex', result: { status: 0 } }),
      missionServicesFn: async () => (draftMissionServicesFixture({
        repositoryId: fixtureRepositoryId('main'),
        lifecycle: { transition: async (request) => ({ status: 'completed' as const, value: { version: fixtureVersion(2), mission: fixtureMission(request.missionId, { status: 'refined' }), previousAssignee: null, from: 'backlog', to: 'refined', laneChanged: true }, durableEvidence: [] }) },
        intake: { execute: async (request) => ({ status: 'completed' as const, value: { version: fixtureVersion(1), mission: fixtureMission(request.missionId, { status: 'backlog' }) }, durableEvidence: [] }) },
      })),
      recordDraftImplementerFn: () => {},
      enforceDraftCommitSafetyFn: () => false,
      validateDraftClassificationFn: () => ({ ok: true as const }),
      [normalizeKey]: () => ({ ok: true as const, [typeKey]: 'ai_sdlc' }),
      exitFn: (code) => { throw new Error(`unexpected exit ${code}`); },
      logFn: () => {},
      errorFn: (msg) => { throw new Error(`unexpected error: ${msg}`); }
    });
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }

  const refinedTransition = transitions.find(t => t.status === 'refined');
  assert.ok(refinedTransition, 'must transition to refined after draft agent completes and safety harness passes');
  assert.equal(refinedTransition.slug, 'task-tst');
  assert.equal(refinedTransition.rootDir, '/wt-tst');

  // backlog transition must precede refined transition
  const backlogIdx = transitions.findIndex(t => t.status === 'backlog');
  const refinedIdx = transitions.findIndex(t => t.status === 'refined');
  assert.ok(backlogIdx < refinedIdx, 'backlog transition must happen before refined');
});

test('runDraftCommand does not transition to refined when draft agent exits non-zero', async () => {
  const transitions: { slug: string; status: string; }[] = [];
  let exitCode: { value: number | undefined | null } = { value: null };

  await runDraftCommand(['task-tst'], { configuration: resolveConfiguration(process.env),
    inferSlugFn: () => 'task-tst',
    resolveMainRepoFn: () => '/main',
    conventionalWorktreePathFn: () => '/wt-tst',
    ensureRepoExistsFn: () => true,
    resolveTaskFileFn: () => ({ ok: true as const, taskFile: '/main/backlog/tasks/task-tst.md', matches: [] }),
    checkBacklogIntegrityFn: () => [],
    detectLaunchBaseBranchFn: () => null,
    ensureMissionBranchFn: () => {},
    ensureWorktreeFn: () => {},
    ensureGraphifyWorkspaceFn: () => {},
    ensureMissionFileFn: () => '/wt-tst/docs/missions/2026/task-tst/MISSION.md',
    bootstrapBacklogTaskFn: () => true,
    transitionTaskFn: (slug, status, opts) => { transitions.push({ slug, status }); return true; },
    readAgentConfigOrExitFn: () => ({}),
    selectAgentFn: () => 'codex',
    startDraftAgentFn: async () => ({ agent: 'codex', result: { status: 1 } }),
    missionServicesFn: async () => (draftMissionServicesFixture({
      repositoryId: fixtureRepositoryId('main'),
      lifecycle: { transition: async (request) => ({ status: 'completed' as const, value: { version: fixtureVersion(2), mission: fixtureMission(request.missionId, { status: 'refined' }), previousAssignee: null, from: 'backlog', to: 'refined', laneChanged: true }, durableEvidence: [] }) },
      intake: { execute: async (request) => ({ status: 'completed' as const, value: { version: fixtureVersion(1), mission: fixtureMission(request.missionId, { status: 'backlog' }) }, durableEvidence: [] }) },
    })),
    recordDraftImplementerFn: () => {},
    enforceDraftCommitSafetyFn: () => false,
    exitFn: (code) => { exitCode.value = code; },
    logFn: () => {},
    errorFn: () => {}
  });

  assert.equal(exitCode.value, 1);
  assert.ok(!transitions.some(t => t.status === 'refined'), 'must not transition to refined when draft agent fails');
});

test('runDraftCommand does not transition to refined when safety harness throws', async () => {
  const transitions: { slug: string; status: string; }[] = [];
  let exitCode: { value: number | undefined | null } = { value: null };

  await runDraftCommand(['task-tst'], { configuration: resolveConfiguration(process.env),
    inferSlugFn: () => 'task-tst',
    resolveMainRepoFn: () => '/main',
    conventionalWorktreePathFn: () => '/wt-tst',
    ensureRepoExistsFn: () => true,
    resolveTaskFileFn: () => ({ ok: true as const, taskFile: '/main/backlog/tasks/task-tst.md', matches: [] }),
    checkBacklogIntegrityFn: () => [],
    detectLaunchBaseBranchFn: () => null,
    ensureMissionBranchFn: () => {},
    ensureWorktreeFn: () => {},
    ensureGraphifyWorkspaceFn: () => {},
    ensureMissionFileFn: () => '/wt-tst/docs/missions/2026/task-tst/MISSION.md',
    bootstrapBacklogTaskFn: () => true,
    transitionTaskFn: (slug, status, opts) => { transitions.push({ slug, status }); return true; },
    readAgentConfigOrExitFn: () => ({}),
    selectAgentFn: () => 'codex',
    startDraftAgentFn: async () => ({ agent: 'codex', result: { status: 0 } }),
    missionServicesFn: async () => (draftMissionServicesFixture({
      repositoryId: fixtureRepositoryId('main'),
      lifecycle: { transition: async (request) => ({ status: 'completed' as const, value: { version: fixtureVersion(2), mission: fixtureMission(request.missionId, { status: 'refined' }), previousAssignee: null, from: 'backlog', to: 'refined', laneChanged: true }, durableEvidence: [] }) },
      intake: { execute: async (request) => ({ status: 'completed' as const, value: { version: fixtureVersion(1), mission: fixtureMission(request.missionId, { status: 'backlog' }) }, durableEvidence: [] }) },
    })),
    recordDraftImplementerFn: () => {},
    normalizeDraftClassificationFn: () => ({ ok: true as const, classification: 'user_value' }),
    enforceDraftCommitSafetyFn: () => { throw new Error('shared-file conflicts: lib/common.js'); },
    exitFn: (code) => { exitCode.value = code; },
    logFn: () => {},
    errorFn: () => {}
  });

  assert.equal(exitCode.value, 1);
  assert.ok(!transitions.some(t => t.status === 'refined'), 'must not transition to refined when safety harness fails');
});

// ---------- runDraftCommand — SQLite intake boundary (TASK-2322.07) ----------
//
// After the cutover, SQLite is the sole Mission lifecycle authority. A draft
// that produced only Markdown would leave a Mission that the lifecycle and
// integration services reject as `missing`, so intake must succeed BEFORE the
// external Backlog task is touched.

const composition = __mm1;

type DraftFixtureDependencies = NonNullable<Parameters<typeof runDraftCommand>[1]>;
function draftDepsForIntake(overrides: Partial<DraftFixtureDependencies>): DraftFixtureDependencies {
  return {
    inferSlugFn: () => 'task-tst',
    resolveMainRepoFn: () => '/main',
    conventionalWorktreePathFn: () => '/wt-tst',
    ensureRepoExistsFn: () => true,
    resolveTaskFileFn: () => ({ ok: true as const, taskFile: '/main/backlog/tasks/task-tst.md', matches: [] }),
    checkBacklogIntegrityFn: () => [],
    detectLaunchBaseBranchFn: () => null,
    ensureMissionBranchFn: () => {},
    ensureWorktreeFn: () => {},
    ensureGraphifyWorkspaceFn: () => {},
    ensureMissionFileFn: () => '/wt-tst/docs/missions/2026/task-tst/MISSION.md',
    bootstrapBacklogTaskFn: () => true,
    validateDraftClassificationFn: () => ({ ok: true as const }),
    [normalizeKey]: () => ({ ok: true as const, [typeKey]: 'ai_sdlc' }),
    readAgentConfigOrExitFn: () => ({}),
    selectAgentFn: () => 'codex',
    startDraftAgentFn: async () => ({ agent: 'codex', result: { status: 0 } }),
    recordDraftImplementerFn: () => {},
    enforceDraftCommitSafetyFn: () => false,
    missionServicesFn: async () => (draftMissionServicesFixture({
      repositoryId: fixtureRepositoryId('main'),
      lifecycle: { transition: async (request) => ({ status: 'completed' as const, value: { version: fixtureVersion(2), mission: fixtureMission(request.missionId, { status: 'refined' }), previousAssignee: null, from: 'backlog', to: 'refined', laneChanged: true }, durableEvidence: [] }) },
      intake: { execute: async (request) => ({ status: 'completed' as const, value: { version: fixtureVersion(1), mission: fixtureMission(request.missionId, { status: 'backlog' }) }, durableEvidence: [] }) },
    })),
    logFn: () => {},
    ...overrides,
  };
}

test('runDraftCommand materializes the Mission in SQLite before transitioning the Backlog task', async () => {
  const calls: string[] = [];
  const requests: import("../../../src/application/mission-intake-service.js").MissionIntakeRequest[] = [];
  // Composition canonicalizes a mission worktree back to its primary checkout,
  // so the services it returns carry `main` — not the `<repo>-<slug>` worktree
  // basename that `targetWorktree` (`/wt-tst`) would yield.
  const missionServicesFn: NonNullable<DraftFixtureDependencies['missionServicesFn']> = async () => (draftMissionServicesFixture({
    repositoryId: fixtureRepositoryId('main'),
    lifecycle: { transition: async (request) => ({ status: 'completed' as const, value: { version: fixtureVersion(2), mission: fixtureMission(request.missionId, { status: 'refined' }), previousAssignee: null, from: 'backlog', to: 'refined', laneChanged: true }, durableEvidence: [] }) },
    intake: {
      execute: async (request) => {
        calls.push(`intake:${request.missionId}`);
        requests.push(request);
        return { status: 'completed' as const, value: { version: fixtureVersion(1), mission: fixtureMission(request.missionId, { status: 'backlog' }) }, durableEvidence: [] };
      },
    },
  }));

  try {
    await runDraftCommand(['task-tst'], { configuration: resolveConfiguration(process.env), ...(draftDepsForIntake({
      transitionTaskFn: (slug, status) => { calls.push(`transition:${status}`); return true; },
      missionServicesFn,
      exitFn: (code) => { throw new Error(`unexpected exit ${code}`); },
      errorFn: (msg) => { throw new Error(`unexpected error: ${msg}`); },
    })) });
  } finally {
    // The injected capability is local to this test; no global composition mock to restore.
  }

  assert.equal(calls[0], 'intake:task-tst', 'intake must run before any Backlog task mutation');
  assert.equal(calls[1], 'transition:backlog');
  assert.equal(
    requests[0].repositoryId,
    'main',
    'the Mission must be keyed to the primary checkout identity composition resolved, not the mission worktree path',
  );
  assert.notEqual(requests[0].repositoryId, 'wt-tst', 'the <repo>-<slug> worktree basename must never become the repository identity');
});

test('runDraftCommand keys the intake request to the identity the composition root resolved', async () => {
  // The regression guarded here: deriving the ID from `targetWorktree` yields
  // `<repo>-<slug>`, which no other command path resolves to, so the Mission's
  // later lifecycle data would be attributed to a repository that does not exist.
  const requests: import("../../../src/application/mission-intake-service.js").MissionIntakeRequest[] = [];
  const missionServicesFn: NonNullable<DraftFixtureDependencies['missionServicesFn']> = async (rootDir) => {
    assert.equal(rootDir, '/wt-tst', 'composition still receives the mission worktree and canonicalizes it itself');
    return draftMissionServicesFixture({
      repositoryId: fixtureRepositoryId('parallix'),
      lifecycle: { transition: async (request) => ({ status: 'completed' as const, value: { version: fixtureVersion(2), mission: fixtureMission(request.missionId, { status: 'refined' }), previousAssignee: null, from: 'backlog', to: 'refined', laneChanged: true }, durableEvidence: [] }) },
      intake: {
        execute: async (request) => {
          requests.push(request);
          return { status: 'completed' as const, value: { version: fixtureVersion(1), mission: fixtureMission(request.missionId, { status: 'backlog' }) }, durableEvidence: [] };
        },
      },
    });
  };

  try {
    await runDraftCommand(['task-tst'], { configuration: resolveConfiguration(process.env), ...(draftDepsForIntake({
      transitionTaskFn: () => true,
      missionServicesFn,
      exitFn: (code) => { throw new Error(`unexpected exit ${code}`); },
      errorFn: (msg) => { throw new Error(`unexpected error: ${msg}`); },
    })) });
  } finally {
    // The injected capability is local to this test; no global composition mock to restore.
  }

  assert.equal(requests.length, 1);
  assert.equal(requests[0].repositoryId, 'parallix');
});

test('runDraftCommand fails closed and leaves the Backlog task untouched when Mission intake is unavailable', async () => {
  const transitions: string[] = [];
  const errors: string[] = [];
  const exitCodes: number[] = [];
  const missionServicesFn: NonNullable<DraftFixtureDependencies['missionServicesFn']> = async () => (draftMissionServicesFixture({
    intake: {
      execute: async () => ({
        status: 'failed' as const,
        error: { kind: 'unavailable' as const, message: 'database is locked' },
        durableEvidence: [],
      }),
    },
  }));

  try {
    await runDraftCommand(['task-tst'], { configuration: resolveConfiguration(process.env), ...(draftDepsForIntake({
      transitionTaskFn: (slug, status) => { transitions.push(status); return true; },
      missionServicesFn,
      exitFn: (code) => { assert.ok(typeof code === 'number'); exitCodes.push(code); },
      errorFn: (msg) => { errors.push(String(msg)); },
    })) });
  } finally {
    // The injected capability is local to this test; no global composition mock to restore.
  }

  assert.deepEqual(exitCodes, [1], 'an unavailable Mission store must abort the draft');
  assert.deepEqual(transitions, [], 'no Backlog task transition may happen after a failed intake');
  assert.ok(errors.some((message) => message.includes('database is locked')));
});

test('runDraftCommand fails closed when the Mission store cannot be constructed', async () => {
  const transitions: string[] = [];
  const errors: string[] = [];
  const exitCodes: number[] = [];
  const missionServicesFn: NonNullable<DraftFixtureDependencies['missionServicesFn']> = async () => {
    throw new Error('SQLITE_CANTOPEN: unable to open database file');
  };

  try {
    await runDraftCommand(['task-tst'], { configuration: resolveConfiguration(process.env), ...(draftDepsForIntake({
      transitionTaskFn: (slug, status) => { transitions.push(status); return true; },
      missionServicesFn,
      exitFn: (code) => { assert.ok(typeof code === 'number'); exitCodes.push(code); },
      errorFn: (msg) => { errors.push(String(msg)); },
    })) });
  } finally {
    // The injected capability is local to this test; no global composition mock to restore.
  }

  assert.deepEqual(exitCodes, [1]);
  assert.deepEqual(transitions, [], 'database unavailability must not fall back to file-only lifecycle state');
  assert.ok(errors.some((message) => message.includes('SQLITE_CANTOPEN')));
});

test('runDraftCommand treats an already-recorded Mission as idempotent and continues the draft', async () => {
  const transitions: string[] = [];
  const missionServicesFn: NonNullable<DraftFixtureDependencies['missionServicesFn']> = async () => (draftMissionServicesFixture({
    intake: {
      execute: async () => ({
        status: 'failed' as const,
        error: { kind: 'conflict' as const, message: 'mission task-tst is already recorded' },
        durableEvidence: [],
      }),
    },
    // An intake conflict continues the draft, so this double still reaches the
    // refinement the final transition records.
    lifecycle: { transition: async (request) => ({ status: 'completed' as const, value: { version: fixtureVersion(2), mission: fixtureMission(request.missionId, { status: 'refined' }), previousAssignee: null, from: 'backlog', to: 'refined', laneChanged: true }, durableEvidence: [] }) },
  }));

  try {
    await runDraftCommand(['task-tst'], { configuration: resolveConfiguration(process.env), ...(draftDepsForIntake({
      transitionTaskFn: (slug, status) => { transitions.push(status); return true; },
      missionServicesFn,
      exitFn: (code) => { throw new Error(`unexpected exit ${code}`); },
      errorFn: (msg) => { throw new Error(`unexpected error: ${msg}`); },
    })) });
  } finally {
    // The injected capability is local to this test; no global composition mock to restore.
  }

  assert.ok(transitions.includes('backlog'), 're-drafting a recorded Mission must not block the draft');
});

// TASK-2445: activation demands a `refined` Mission, and intake materializes
// every mission as `backlog`. The draft's final step is therefore the only
// place the aggregate is refined, and it must record that refinement before
// the Backlog task reaches `ready` — otherwise a failed database write leaves
// a task advertised as ready that `px active` can no longer activate.
test('runDraftCommand records the refine transition before the Backlog task reaches ready', async () => {
  const calls: string[] = [];

  await runDraftCommand(['task-tst'], { configuration: resolveConfiguration(process.env), ...(draftDepsForIntake({
    transitionTaskFn: (slug, status) => { calls.push(`transition:${status}`); return true; },
    missionServicesFn: async () => (draftMissionServicesFixture({
      repositoryId: fixtureRepositoryId('main'),
      intake: { execute: async (request) => ({ status: 'completed' as const, value: { version: fixtureVersion(1), mission: fixtureMission(request.missionId, { status: 'backlog' }) }, durableEvidence: [] }) },
      lifecycle: {
        transition: async (request) => {
          calls.push(`lifecycle:${request.command.type}`);
          return { status: 'completed' as const, value: { version: fixtureVersion(2), mission: fixtureMission(request.missionId, { status: 'refined' }), previousAssignee: null, from: 'backlog', to: 'refined', laneChanged: true }, durableEvidence: [] };
        },
      },
    })),
    exitFn: (code) => { throw new Error(`unexpected exit ${code}`); },
    errorFn: (msg) => { throw new Error(`unexpected error: ${msg}`); },
  })) });

  assert.ok(calls.includes('lifecycle:refine'), 'the draft records the refine transition on the Mission aggregate');
  assert.ok(
    calls.indexOf('lifecycle:refine') < calls.lastIndexOf('transition:refined'),
    `refinement must be persisted before the Backlog task reaches ready; saw ${JSON.stringify(calls)}`,
  );
});

test('runDraftCommand leaves the Backlog task alone when refinement cannot be recorded', async () => {
  const calls: string[] = [];
  const exitCodes: number[] = [];
  const errors: string[] = [];

  await runDraftCommand(['task-tst'], { configuration: resolveConfiguration(process.env), ...(draftDepsForIntake({
    transitionTaskFn: (slug, status) => { calls.push(`transition:${status}`); return true; },
    missionServicesFn: async () => (draftMissionServicesFixture({
      repositoryId: fixtureRepositoryId('main'),
      intake: { execute: async (request) => ({ status: 'completed' as const, value: { version: fixtureVersion(1), mission: fixtureMission(request.missionId, { status: 'backlog' }) }, durableEvidence: [] }) },
      lifecycle: {
        transition: async () => ({
          status: 'failed' as const,
          error: { kind: 'unavailable' as const, message: 'database is locked' },
          durableEvidence: [],
        }),
      },
    })),
    exitFn: (code) => { assert.ok(typeof code === 'number'); exitCodes.push(code); },
    errorFn: (msg) => { errors.push(String(msg)); },
  })) });

  assert.deepEqual(exitCodes, [1]);
  assert.ok(errors.some(msg => msg.includes('database is locked')), 'the refusal names the underlying failure');
  assert.ok(!calls.includes('transition:refined'), 'the Backlog task must not reach ready without a recorded refinement');
});

// --- TASK-2471: `px draft` default terminal output contract -----------------
// These tests pin the externally visible happy-path output: internal plumbing is
// demoted behind DEBUG, the run ends with a mission-oriented summary, and every
// exceptional line stays on the default path.

// The exact plumbing messages SC1 names. `Classification labels synced` is
// deliberately absent: no such string is emitted anywhere in src/, so its
// default-output count is trivially zero and asserting it would pin a phantom.
const TASK_2471_PLUMBING_LINES = [
  'Step 1: Setting up branch',
  'Step 2: Ensuring dedicated worktree',
  'Step 3: Preparing typed mission contract',
  'Step 4: Ensuring Backlog task exists',
  'Draft agent family',
  'Mission materialized in SQLite',
  'graphify-out directory',
  'Post-draft mission type labels validated',
  'Created branch',
  'Created worktree',
  'Prepared typed mission directory',
  'Draft setup complete',
];

// Setup helpers own half the SC1 lines and emit them through the single `logFn`
// the adapter hands them. These doubles reproduce the real messages (and one
// real WARN) so the adapter's demote/keep routing is what is under test.
function task2471DraftDeps(overrides: Partial<DraftFixtureDependencies> = {}) {
  return draftDepsForIntake({
    ensureMissionBranchFn: (_repo, branchName, { logFn } = {}) => {
      assert.ok(logFn);
      logFn(cliFormat.status('PASS', `Created branch ${branchName} from main.`));
    },
    ensureWorktreeFn: (_repo, worktree, _branch, { logFn } = {}) => {
      assert.ok(logFn);
      logFn(cliFormat.status('PASS', `Created worktree at ${worktree}.`));
    },
    ensureGraphifyWorkspaceFn: (worktree, _repo, { logFn } = {}) => {
      assert.ok(logFn);
      logFn(cliFormat.status('PASS', `Created independent graphify-out directory in the mission worktree at ${worktree}/graphify-out.`));
    },
    ensureGraphifyIgnoreFn: () => true,
    ensureMissionFileFn: (worktree, slug, { logFn } = {}) => {
      assert.ok(logFn);
      const missionFile = `${worktree}/missions/${slug}/MISSION.md`;
      logFn(cliFormat.status('PASS', `Prepared typed mission directory at ${worktree}/missions/${slug}`));
      return missionFile;
    },
    missionServicesFn: async () => ({
      repositoryId: fixtureRepositoryId('main'),
      lifecycle: { transition: async (request) => ({ status: 'completed' as const, value: { version: fixtureVersion(2), mission: fixtureMission(request.missionId, { status: 'refined' }), previousAssignee: null, from: 'backlog', to: 'refined', laneChanged: true }, durableEvidence: [] }) },
      intake: { execute: async (request) => ({ status: 'completed' as const, value: { version: fixtureVersion(1), mission: fixtureMission(request.missionId, { status: 'backlog' }) }, durableEvidence: [] }) },
      store: { load: async () => ({ kind: 'found' as const, mission: fixtureMission('task-tst', { title: 'Improve px draft default terminal output', checkpoints: [], labels: missionLabels(['ai_sdlc']) }), version: fixtureVersion(2) }) },
    }),
    recordDraftStatsFn: () => {},
    transitionTaskFn: () => true,
    exitFn: (code) => { throw new Error(`unexpected exit ${code}`); },
    errorFn: (msg) => { throw new Error(`unexpected error: ${msg}`); },
    ...overrides,
  });
}

// Runs a draft with output captured, optionally with DEBUG set for the duration.
async function runDraftCapturingOutput({ debug = false, overrides = {} }: { debug?: boolean; overrides?: Partial<DraftFixtureDependencies> } = {}) {
  const logs: string[] = [];
  const errors: string[] = [];
  const previousDebug = process.env.DEBUG;
  if (debug) { process.env.DEBUG = '1'; } else { delete process.env.DEBUG; }
  try {
    await runDraftCommand(['task-tst'], { configuration: resolveConfiguration(process.env), ...(task2471DraftDeps({
      logFn: (msg) => logs.push(String(msg)),
      ...overrides,
    })) });
  } finally {
    if (previousDebug === undefined) { delete process.env.DEBUG; } else { process.env.DEBUG = previousDebug; }
  }
  return {
    logs,
    errors,
    text: cliFormat.stripAnsi(logs.join('\n')),
    errorText: cliFormat.stripAnsi(errors.join('\n')),
  };
}

// Points the scaffold step at a specific mission path without creating it.
function missionFileStub(missionFile: string): NonNullable<DraftFixtureDependencies['ensureMissionFileFn']> {
  return (_worktree, _slug, { logFn } = {}) => {
      assert.ok(logFn);
    logFn(cliFormat.status('PASS', `Prepared typed mission directory at ${path.dirname(missionFile)}`));
    return missionFile;
  };
}

// Historical document fixture: the typed summary must ignore its heading.
function writeMissionFile(heading: string, body = '\n## Goal\nSomething.\n') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'px-2471-'));
  const missionFile = path.join(dir, 'MISSION.md');
  fs.writeFileSync(missionFile, `${heading}\n${body}`);
  return missionFile;
}

test('px draft default output omits every internal-plumbing line', async () => {
  const missionFile = writeMissionFile('# Mission: Improve px draft default terminal output');
  const { text } = await runDraftCapturingOutput({
    overrides: { ensureMissionFileFn: missionFileStub(missionFile) },
  });

  for (const line of TASK_2471_PLUMBING_LINES) {
    assert.equal(
      text.split(line).length - 1,
      0,
      `internal-plumbing line must not appear in default output: ${line}`,
    );
  }
});

test('px draft default output ends with a mission summary naming px active', async () => {
  const missionFile = writeMissionFile('# Mission: Improve px draft default terminal output');
  const { text } = await runDraftCapturingOutput({
    overrides: { ensureMissionFileFn: missionFileStub(missionFile) },
  });

  assert.match(text, /\[PASS\] Drafted task-tst in \d+s: Improve px draft default terminal output/);
  assert.match(text, /agent\s+codex/, 'the summary must name the drafting agent family');
  assert.match(text, /branch\s+mission\/task-tst/, 'the summary must name the mission branch');
  assert.match(text, /contract\s+px status task-tst/, 'the summary must say where the recorded contract is read');
  assert.ok(text.includes('/wt-tst'), 'the summary must give the mission worktree');
  assert.match(text, /Next: px active/, 'px active must be the stated next action');

  // The mission result is the close-out, not a mid-run line.
  const trailing = text.trimEnd().split('\n').slice(-2).join('\n');
  assert.match(trailing, /px active/);
});

test('px draft default output keeps the live drafting-agent activity visible', async () => {
  const missionFile = writeMissionFile('# Mission: Improve px draft default terminal output');
  const { text } = await runDraftCapturingOutput({
    overrides: { ensureMissionFileFn: missionFileStub(missionFile) },
  });

  assert.match(text, /Running codex to write the mission contract/);
});

test('px draft with DEBUG set restores every demoted plumbing line', async () => {
  const missionFile = writeMissionFile('# Mission: Improve px draft default terminal output');
  const { text } = await runDraftCapturingOutput({
    debug: true,
    overrides: { ensureMissionFileFn: missionFileStub(missionFile) },
  });

  for (const line of TASK_2471_PLUMBING_LINES) {
    assert.ok(
      text.includes(line),
      `DEBUG=1 must restore the demoted plumbing line, proving it was demoted not deleted: ${line}`,
    );
  }
  // Demotion must not cost the summary.
  assert.match(text, /Next: px active/);
});

test('px draft keeps setup-helper warnings on the default path', async () => {
  const missionFile = writeMissionFile('# Mission: Improve px draft default terminal output');
  const { text } = await runDraftCapturingOutput({
    overrides: {
      ensureMissionFileFn: missionFileStub(missionFile),
      ensureGraphifyWorkspaceFn: (worktree, _repo, { logFn } = {}) => {
      assert.ok(logFn);
        logFn(cliFormat.status('PASS', `Created independent graphify-out directory in the mission worktree at ${worktree}/graphify-out.`));
        logFn(cliFormat.status('WARN', `${worktree}/graphify-out already exists and is not a directory. Leaving it unchanged.`));
        return false;
      },
    },
  });

  assert.match(text, /\[WARN\] .*already exists and is not a directory/, 'WARN lines must never be demoted');
  assert.ok(!text.includes('graphify-out directory'), 'the PASS sibling of that WARN must still be demoted');
});

test('px draft failure path keeps the FAIL line, the repair hint and a non-zero exit', async () => {
  const logs: string[] = [];
  const errors: string[] = [];
  const exits: number[] = [];
  const previousDebug = process.env.DEBUG;
  delete process.env.DEBUG;
  try {
    await runDraftCommand(['task-tst'], { configuration: resolveConfiguration(process.env), ...(task2471DraftDeps({
      logFn: (msg) => logs.push(String(msg)),
      errorFn: (msg) => errors.push(String(msg)),
      exitFn: (code) => { assert.ok(typeof code === 'number'); exits.push(code); },
      missionServicesFn: async () => { throw new Error('database is locked'); },
    })) });
  } finally {
    if (previousDebug === undefined) { delete process.env.DEBUG; } else { process.env.DEBUG = previousDebug; }
  }

  const errorText = cliFormat.stripAnsi(errors.join('\n'));
  const logText = cliFormat.stripAnsi(logs.join('\n'));
  assert.match(errorText, /\[FAIL\] Mission intake to SQLite failed for task-tst: database is locked/);
  assert.match(logText, /Repair: ensure the operator-local database is reachable/);
  assert.ok(exits.includes(1), 'the draft must still exit non-zero on intake failure');
  assert.ok(!logText.includes('Drafted task-tst in'), 'a failed draft must not print the success summary');
});

test('px draft summary falls back to the slug when recorded mission has no title', async () => {
  const missionFile = writeMissionFile('Not a mission heading at all');
  const { text } = await runDraftCapturingOutput({
    overrides: {
      ensureMissionFileFn: missionFileStub(missionFile),
      missionServicesFn: async () => ({
        repositoryId: fixtureRepositoryId('main'),
        lifecycle: { transition: async (request) => ({ status: 'completed' as const, value: { version: fixtureVersion(2), mission: fixtureMission(request.missionId, { status: 'refined' }), previousAssignee: null, from: 'backlog', to: 'refined', laneChanged: true }, durableEvidence: [] }) },
        intake: { execute: async (request) => ({ status: 'completed' as const, value: { version: fixtureVersion(1), mission: fixtureMission(request.missionId, { status: 'backlog' }) }, durableEvidence: [] }) },
        store: { load: async () => ({ kind: 'found' as const, mission: fixtureMission('task-tst', { title: '', checkpoints: [], labels: missionLabels(['ai_sdlc']) }), version: fixtureVersion(2) }) },
      }),
    },
  });

  assert.match(text, /\[PASS\] Drafted task-tst in \d+s: task-tst/);
});

test('px draft summary uses recorded title when the mission file is missing', async () => {
  const { text } = await runDraftCapturingOutput({
    overrides: { ensureMissionFileFn: missionFileStub('/nonexistent/px-2471/MISSION.md') },
  });

  assert.match(text, /\[PASS\] Drafted task-tst in \d+s: Improve px draft default terminal output/);
});

test('px draft demotes the .gitignore plumbing line and DEBUG restores it', async () => {
  // `ensureWorkflowGitignore` is called directly rather than through a dep seam,
  // so this is the one plumbing line that needs a real git worktree to fire.
  const missionFile = writeMissionFile('# Mission: Improve px draft default terminal output');
  const worktree = fs.mkdtempSync(path.join(os.tmpdir(), 'px-2471-wt-'));
  spawnSync('git', ['init', '-q', worktree]);
  const overrides = {
    ensureMissionFileFn: missionFileStub(missionFile),
    conventionalWorktreePathFn: () => worktree,
  };

  const quiet = await runDraftCapturingOutput({ overrides });
  assert.ok(!quiet.text.includes('Created .gitignore'), 'the .gitignore line must not appear by default');

  fs.rmSync(path.join(worktree, '.gitignore'), { force: true });
  const verbose = await runDraftCapturingOutput({ debug: true, overrides });
  assert.match(verbose.text, /Created \.gitignore with \d+ workflow entries/, 'DEBUG=1 must restore it');
});

test('px draft emits the worktree as the shell-init cd signal', async () => {
  // `px shell-init` (src/composition/create-cli.ts) greps `[INFO] Next: cd ` and
  // then `[INFO] Working directory: ` to cd the operator into the mission
  // worktree. The summary rewrite dropped the former, so the latter must stay.
  const missionFile = writeMissionFile('# Mission: Improve px draft default terminal output');
  const { text } = await runDraftCapturingOutput({
    overrides: { ensureMissionFileFn: missionFileStub(missionFile) },
  });

  assert.match(text, /\[INFO\] Working directory: \/wt-tst$/m);
});


// --- TASK-2471 round 2: the whole drafting experience, not just less noise ----

test('px draft opens by naming the mission and where it will live', async () => {
  const missionFile = writeMissionFile('# Mission: Improve px draft default terminal output');
  const { text } = await runDraftCapturingOutput({
    overrides: { ensureMissionFileFn: missionFileStub(missionFile) },
  });

  const head = text.split('\n').filter(line => line.trim() !== '').slice(0, 3).join('\n');
  assert.match(head, /^Drafting mission task-tst$/m, 'the first line names the mission being drafted');
  assert.match(head, /^ {2}branch {4}mission\/task-tst$/m, 'the operator is told which branch the mission gets');
  assert.match(head, /^ {2}worktree {2}\/wt-tst$/m, 'the operator is told which worktree the mission gets');
});

test('px draft reports how long the draft took', async () => {
  const missionFile = writeMissionFile('# Mission: Improve px draft default terminal output');
  const { text } = await runDraftCapturingOutput({
    overrides: { ensureMissionFileFn: missionFileStub(missionFile) },
  });

  assert.match(text, /\[PASS\] Drafted task-tst in \d+s: /, 'the summary reports elapsed wall-clock time');
});

test('px draft detail rows carry no trailing whitespace', async () => {
  // `fmt.table` pads its last column, so every summary line an operator copied
  // out of the terminal carried trailing spaces.
  const missionFile = writeMissionFile('# Mission: Improve px draft default terminal output');
  const { text } = await runDraftCapturingOutput({
    overrides: { ensureMissionFileFn: missionFileStub(missionFile) },
  });

  const padded = text.split('\n').filter(line => /\s$/.test(line));
  assert.deepEqual(padded, [], 'no emitted line may end in whitespace');
});

test('px draft demotes the routine safety-harness commit but keeps unexpected dirty files loud', async () => {
  const missionFile = writeMissionFile('# Mission: Improve px draft default terminal output');
  const { text } = await runDraftCapturingOutput({
    overrides: {
      ensureMissionFileFn: missionFileStub(missionFile),
      enforceDraftCommitSafetyFn: ({ logFn, plumbingLogFn }) => {
        // Mirrors the real helper's two channels.
        assert.ok(plumbingLogFn);
        assert.ok(logFn);
        plumbingLogFn(cliFormat.status('INFO', 'Draft safety harness: committing the changes the draft agent left behind.'));
        logFn(cliFormat.status('WARN', 'Draft safety harness: capturing unexpected dirty files alongside mission artifacts:'));
        return true;
      },
    },
  });

  assert.ok(!text.includes('committing the changes the draft agent left behind'), 'the routine fallback commit is plumbing');
  assert.match(text, /\[WARN\] Draft safety harness: capturing unexpected dirty files/, 'unexpected dirty files stay visible');
});

test('px draft keeps an agent fallback visible while demoting assignee bookkeeping', async () => {
  const missionFile = writeMissionFile('# Mission: Improve px draft default terminal output');
  const { text } = await runDraftCapturingOutput({
    overrides: {
      ensureMissionFileFn: missionFileStub(missionFile),
      recordDraftImplementerFn: async ({ log, plumbingLog }) => {
        assert.ok(log);
        assert.ok(plumbingLog);
        log(cliFormat.status('INFO', 'Draft agent fell back from claude to codex; enforcing backlog assignee.'));
        plumbingLog(cliFormat.status('INFO', 'Enforcing draft agent codex as assignee...'));
        return 'codex';
      },
    },
  });

  assert.match(text, /fell back from claude to codex/, 'an agent fallback is operator-relevant');
  assert.ok(!text.includes('Enforcing draft agent codex as assignee'), 'the assignee write is plumbing');
});

test('px draft prints the recorded contract goal and its shape so no pager is needed', async () => {
  const missionFile = writeMissionFile('# Mission: Fix the hello.sh greeting output');
  const recorded = fixtureMission('task-tst', {
    labels: missionLabels(['ai_sdlc']),
    brief: { goal: 'Correct the greeting string emitted by hello.sh', why: 'w', scope: 's', outOfScope: [] },
    successCriteria: ['First criterion.', 'Second criterion.', 'Third criterion.'],
    declaredGates: ['./scripts/verify-local.sh all'],
    predictedNelBucket: 'Small',
    checkpoints: [
      { missionId: missionId('task-tst'), name: 'CP-1', firstLine: 'Fix the greeting', goalCheck: [], nextActionText: '' },
      { missionId: missionId('task-tst'), name: 'CP-2', firstLine: 'Prove it', goalCheck: [], nextActionText: '' },
    ],
  });
  const { text } = await runDraftCapturingOutput({
    overrides: {
      ensureMissionFileFn: missionFileStub(missionFile),
      missionServicesFn: async () => ({
        repositoryId: fixtureRepositoryId('main'),
        lifecycle: { transition: async (request) => ({ status: 'completed' as const, value: { version: fixtureVersion(2), mission: fixtureMission(request.missionId, { status: 'refined' }), previousAssignee: null, from: 'backlog', to: 'refined', laneChanged: true }, durableEvidence: [] }) },
        intake: { execute: async (request) => ({ status: 'completed' as const, value: { version: fixtureVersion(1), mission: fixtureMission(request.missionId, { status: 'backlog' }) }, durableEvidence: [] }) },
        store: { load: async () => ({ kind: 'found' as const, mission: recorded, version: fixtureVersion(9) }) },
      }),
    },
  });

  assert.match(text, /^Goal$/m);
  assert.match(text, /Correct the greeting string emitted by hello\.sh/);
  assert.match(text, /3 success criteria · 2 checkpoints · 1 gate · NEL Small/);
});

test('px draft summary survives a contract with no Goal section', async () => {
  const missionFile = writeMissionFile('# Mission: Untitled', '\n## Scope\nNothing.\n');
  const { text } = await runDraftCapturingOutput({
    overrides: {
      ensureMissionFileFn: missionFileStub(missionFile),
      missionServicesFn: async () => ({
        repositoryId: fixtureRepositoryId('main'),
        lifecycle: { transition: async (request) => ({ status: 'completed' as const, value: { version: fixtureVersion(2), mission: fixtureMission(request.missionId, { status: 'refined' }), previousAssignee: null, from: 'backlog', to: 'refined', laneChanged: true }, durableEvidence: [] }) },
        intake: { execute: async (request) => ({ status: 'completed' as const, value: { version: fixtureVersion(1), mission: fixtureMission(request.missionId, { status: 'backlog' }) }, durableEvidence: [] }) },
        store: { load: async () => ({ kind: 'found' as const, mission: fixtureMission('task-tst', { title: 'Untitled', checkpoints: [], labels: missionLabels(['ai_sdlc']) }), version: fixtureVersion(2) }) },
      }),
    },
  });

  assert.match(text, /\[PASS\] Drafted task-tst in \d+s: Untitled/);
  assert.ok(!text.includes('\nGoal\n'), 'no empty Goal block is printed');
  assert.match(text, /Next: px active/);
});
