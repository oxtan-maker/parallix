import { resolveConfiguration } from '../../../../src/composition/config.js';
const environment: NodeJS.ProcessEnv = { ...process.env };

import test from 'node:test';
import assert from 'node:assert/strict';
environment.NO_COLOR = '1';

import {
  KNOWN_COMMANDS,
  main as runtimeMain,
  type MainOptions,
  printUsage,
  printAliases,
  suggestCommand,
  buildSuggestionSuffix,
  levenshteinDistance,
  deriveAliases,
  resolveAlias,
} from '../../../../src/interfaces/cli/runtime.js';

function main(args: string[], options: Omit<MainOptions, 'runtime'> & Partial<Pick<MainOptions, 'runtime'>> = {}) {
  return runtimeMain(args, { runtime: resolveConfiguration(environment).runtime, ...options });
}

// ---------- KNOWN_COMMANDS ----------

test('KNOWN_COMMANDS includes all expected commands', () => {
  const expected = [
    'verify-env', 'verify', 'setup', 'setup-review', 'draft', 'active', 'status',
    'review', 'integrate', 'resolve-conflict', 'rebase'
  ];
  for (const cmd of expected) {
    assert.ok(KNOWN_COMMANDS.includes(cmd), `missing known command: ${cmd}`);
  }
});

// ---------- suggestCommand ----------

test('suggestCommand returns closest match within levenshtein distance 2', () => {
  assert.equal(suggestCommand('reviw'), 'review');
  assert.equal(suggestCommand('drfat'), 'draft');
  assert.equal(suggestCommand('statu'), 'status');
});

test('suggestCommand returns null for too-distant input', () => {
  assert.equal(suggestCommand('xyzfoobar'), null);
  assert.equal(suggestCommand(''), null);
});

test('suggestCommand is case-insensitive', () => {
  assert.equal(suggestCommand('REVW'), 'review');
  assert.equal(suggestCommand('DRAFT'), 'draft');
});

// ---------- buildSuggestionSuffix ----------

test('buildSuggestionSuffix returns <slug> for resolve-conflict', () => {
  assert.equal(buildSuggestionSuffix('resolve-conflict'), ' <slug>');
});

// TASK-2482 removed an earlier `px checkpoint` because nothing used it and it
// read as a verification step. TASK-2521.03 reintroduces it with a different
// meaning: it records Goal Check evidence as durable Mission state and is the
// agent's only evidence path once the workflow files are retired. It still runs
// no gate and asserts no verification, which is what TASK-2482 objected to.
test('checkpoint records evidence and is a known command, but never a verification step', () => {
  assert.equal(KNOWN_COMMANDS.includes('checkpoint'), true);
  assert.equal(buildSuggestionSuffix('checkpoint'), '');
});

test('buildSuggestionSuffix returns empty string for other commands', () => {
  assert.equal(buildSuggestionSuffix('review'), '');
  assert.equal(buildSuggestionSuffix('draft'), '');
  assert.equal(buildSuggestionSuffix('active'), '');
});

// ---------- main ----------

test('main() prints usage and exits 0 when no args provided', async () => {
  const calls: (string | ["exit", number | undefined])[] = [];

  await main([], {
    printUsageFn: () => calls.push('usage'),
    exitFn: (code) => calls.push(['exit', code] as const),
    errorFn: () => calls.push('error')
  });

  assert.deepEqual(calls, ['usage', ['exit', 0]]);
});

test('main() prints usage and exits 0 for help aliases', async () => {
  for (const arg of ['help', '--help', '-h']) {
    const calls: (string | ["exit", number | undefined])[] = [];
    await main([arg], {
      printUsageFn: () => calls.push('usage'),
      exitFn: (code) => calls.push(['exit', code] as const),
      errorFn: () => calls.push('error')
    });
    assert.deepEqual(calls, ['usage', ['exit', 0]], `unexpected flow for ${arg}`);
  }
});

test('main() invokes the selected command through an injected test command map', async () => {
  const calls: (["invoke", string[], { readonly command: unknown; }] | string | ["exit", number | undefined] | ["error", string])[] = [];

  await main(['draft', 'task-1038'], {
    commandFns: { draft: async (args, options = {}) => calls.push(['invoke', args, { command: options.command }] as const) },
    printUsageFn: () => calls.push('usage'),
    exitFn: (code) => calls.push(['exit', code] as const),
    errorFn: (msg) => calls.push(['error', msg] as const)
  });

  assert.deepEqual(calls, [['invoke', ['task-1038'], { command: 'draft' }]]);
  assert.equal(calls.some(entry => Array.isArray(entry) && entry[0] === 'exit'), false);
});

test('main() lets an in-process command report exit status and finish owner cleanup', async () => {
  const calls: string[] = [];
  const exit = (code?: number) => { calls.push(`exit:${code}`); };
  await main(['status', 'task-2582'], {
    exitFn: exit,
    commandFns: { status: async (_args, options) => {
      assert.ok(options != null);
      assert.equal(options.exitFn, exit);
      assert.ok(options != null);
      assert.equal(options.exit, exit);
      (options.exitFn as typeof exit)(0);
      calls.push('command-cleanup');
    } },
  });
  calls.push('owner-cleanup');
  assert.deepEqual(calls, ['exit:0', 'command-cleanup', 'owner-cleanup']);
});

test('main() dispatches an injected command without filesystem module lookup', async () => {
  const calls: ["invoke", string[], { readonly command: unknown; }][] = [];

  await main(['integrate', '--dry-run'], {
    commandFns: { integrate: async (args, options = {}) => calls.push(['invoke', args, { command: options.command }] as const) },
  });

  assert.deepEqual(calls, [['invoke', ['--dry-run'], { command: 'integrate' }]]);
});

test('main() skips standalone git bootstrap for read-only config command', async () => {
  const calls: string[] = [];

  await main(['config'], {
    ensureStandaloneGitRepoFn: () => { calls.push('bootstrap'); return {}; },
    commandFns: { config: async () => calls.push('invoke') },
  });

  assert.deepEqual(calls, ['invoke']);
});

test('main() maps verify-env through its injected command', async () => {
  const calls: (["invoke", string[], { readonly command: unknown; }] | string | ["exit", number | undefined] | ["error", string])[] = [];

  await main(['verify-env', 'task-1038'], {
    commandFns: { 'verify-env': async (args, options = {}) => calls.push(['invoke', args, { command: options.command }] as const) },
    printUsageFn: () => calls.push('usage'),
    exitFn: (code) => calls.push(['exit', code] as const),
    errorFn: (msg) => calls.push(['error', msg] as const)
  });

  assert.deepEqual(calls, [['invoke', ['task-1038'], { command: 'verify-env' }]]);
});

test('main() dispatches verify command with requested area', async () => {
  const calls: (["invoke", string[], { readonly command: unknown; }] | string | ["exit", number | undefined] | ["error", string])[] = [];

  await main(['verify', 'docs'], {
    commandFns: { verify: async (args, options = {}) => calls.push(['invoke', args, { command: options.command }] as const) },
    printUsageFn: () => calls.push('usage'),
    exitFn: (code) => calls.push(['exit', code] as const),
    errorFn: (msg) => calls.push(['error', msg] as const)
  });

  assert.deepEqual(calls, [['invoke', ['docs'], { command: 'verify' }]]);
});

test('main() rejects command modules that do not export a function', async () => {
  const errors: string[] = [];
  let exitCode: { value: number | undefined | null } = { value: null };

  await main(['draft'], {
    // @ts-expect-error Deliberately malformed command export exercises runtime rejection.
    commandFns: { draft: { notAFunction: true } },
    printUsageFn: () => {},
    exitFn: (code) => { exitCode.value = code; },
    errorFn: (msg) => errors.push(msg)
  });

  assert.equal(exitCode.value, 1);
  assert.ok(errors.some(msg => msg.includes("does not export a function")));
});

test('main() prints suggestion and exits 1 for unknown commands', async () => {
  const errors: string[] = [];
  let exitCode: { value: number | undefined | null } = { value: null };
  let usageCount = 0;

  await main(['reviw'], {
    existsSyncFn: () => false,
    loadAliasesFn: () => ({}),
    printUsageFn: () => { usageCount += 1; },
    exitFn: (code) => { exitCode.value = code; },
    errorFn: (msg) => errors.push(msg)
  });

  assert.equal(exitCode.value, 1);
  assert.equal(usageCount, 1);
  assert.ok(errors.some(msg => msg.includes('Unknown command: reviw')));
  assert.ok(errors.some(msg => msg.includes('Did you mean: px review')));
});

test('main() prints usage without suggestion when unknown command is too distant', async () => {
  const errors: string[] = [];
  let exitCode: { value: number | undefined | null } = { value: null };
  let usageCount = 0;

  await main(['totally-unknown-command'], {
    existsSyncFn: () => false,
    loadAliasesFn: () => ({}),
    printUsageFn: () => { usageCount += 1; },
    exitFn: (code) => { exitCode.value = code; },
    errorFn: (msg) => errors.push(msg)
  });

  assert.equal(exitCode.value, 1);
  assert.equal(usageCount, 1);
  assert.ok(errors.some(msg => msg.includes('Unknown command: totally-unknown-command')));
  assert.equal(errors.some(msg => msg.includes('Did you mean:')), false);
});

test('printUsage prints the command help text', () => {
  const previousLog = console.log;
  const lines: unknown[] = [];
  console.log = (msg: unknown) => lines.push(msg);
  try {
    printUsage();
  } finally {
    console.log = previousLog;
  }

  const all = lines.join('\n');
  assert.ok(lines.length >= 1);
  assert.match(all, /Usage: px <command> \[args\]/);
  assert.match(all, /No npm dependencies/);
  // Help must document every dispatchable command so px --help stays current.
  assert.match(all, /\bconfig\b/);
  assert.match(all, /\baliases\b/);
  assert.match(all, /shell-init/);
  assert.match(all, /review-event/);
  assert.match(all, /--version/);
  assert.match(all, /integrate \[<slug>\] \[--dry-run\]/);
  assert.doesNotMatch(all, /--real-agent/);
});

test('printUsage documents draft and active implementer-selection syntax', () => {
  const previousLog = console.log;
  const lines: unknown[] = [];
  console.log = (msg: unknown) => lines.push(msg);
  try {
    printUsage();
  } finally {
    console.log = previousLog;
  }

  const all = lines.join('\n');
  assert.match(all, /draft \[<slug>\] \[--agent <family\|agent:provider\/model>\]/);
  assert.match(all, /--agent selects the draft agent family or a registered exact route/);
  assert.match(all, /active \[<slug>\] \[--implementer <family\|agent:provider\/model>\]/);
  assert.match(all, /--implementer accepts a family or an exact route registered in workflow\.config\.json/);
  assert.match(all, /The launch prefers that selection and falls back to another eligible agent when needed/);
  assert.match(all, /--reviewer is the preferred first reviewer/);
  assert.match(all, /fall back to the next configured eligible independent family/);
  assert.match(all, /manual control/);
  assert.match(all, /Review launches follow the exact route recorded for the mission/);
  assert.match(all, /a blocked route falls back to another eligible agent/);
});

test('printUsage documents every KNOWN_COMMANDS entry', () => {
  const previousLog = console.log;
  const lines: unknown[] = [];
  console.log = (msg: unknown) => lines.push(msg);
  try {
    printUsage();
  } finally {
    console.log = previousLog;
  }
  const all = lines.join('\n');
  for (const command of KNOWN_COMMANDS) {
    assert.match(all, new RegExp(`\\b${command}\\b`), `printUsage should document the '${command}' command`);
  }
});

const CORE_LIFECYCLE = [
  'draft',
  'active',
  'review',
  'integrate',
];

test('printUsage orders Core Commands before Advanced Commands before Utility Commands', () => {
  const previousLog = console.log;
  const lines: unknown[] = [];
  console.log = (msg: unknown) => lines.push(msg);
  try {
    printUsage();
  } finally {
    console.log = previousLog;
  }

  const all = lines.join('\n');
  const coreIdx = all.indexOf('Core Commands:');
  const advancedIdx = all.indexOf('Advanced Commands:');
  const utilityIdx = all.indexOf('Utility Commands:');
  assert.ok(coreIdx >= 0, 'Core Commands heading must be present');
  assert.ok(advancedIdx >= 0, 'Advanced Commands heading must be present');
  assert.ok(utilityIdx >= 0, 'Utility Commands heading must be present');
  assert.ok(coreIdx < advancedIdx, 'Core Commands must precede Advanced Commands');
  assert.ok(advancedIdx < utilityIdx, 'Advanced Commands must precede Utility Commands');
});

test('printUsage Core Commands contains exactly the six lifecycle commands in order', () => {
  const previousLog = console.log;
  const lines: unknown[] = [];
  console.log = (msg: unknown) => lines.push(msg);
  try {
    printUsage();
  } finally {
    console.log = previousLog;
  }

  const all = lines.join('\n');
  const coreIdx = all.indexOf('Core Commands:');
  const advancedIdx = all.indexOf('Advanced Commands:');
  const coreSection = all.slice(coreIdx, advancedIdx);

  // Exact membership: every core line names exactly one lifecycle command.
  const coreLineCommands = coreSection
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.endsWith(':'))
    .map((line) => line.split(/\s+/)[0]);
  assert.deepEqual(coreLineCommands, CORE_LIFECYCLE);

  // Exact order: each lifecycle command appears after the previous within the section.
  let cursor = -1;
  for (const command of CORE_LIFECYCLE) {
    const idx = coreSection.indexOf(command, cursor + 1);
    assert.notEqual(idx, -1, `Core Commands must contain '${command}'`);
    cursor = idx;
  }
});

test('printUsage documents every KNOWN_COMMANDS exactly once across all sections', () => {
  const previousLog = console.log;
  const lines: unknown[] = [];
  console.log = (msg: unknown) => lines.push(msg);
  try {
    printUsage();
  } finally {
    console.log = previousLog;
  }
  const all = lines.join('\n');
  const documentedLines = all.split('\n').filter((line) => line.trim().length > 0);
  for (const command of KNOWN_COMMANDS) {
    const escaped = command.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const matches = documentedLines.filter((line) => new RegExp(`^\\s*${escaped} `).test(line)).length;
    assert.equal(matches, 1, `printUsage should document '${command}' exactly once`);
  }
});

// ---------- alias system ----------

// TASK-2490: the standalone `px handoff` command is retired; the sync/push and
// active -> review transition now lives in `px review <slug>`.
test("KNOWN_COMMANDS no longer registers the retired review preparation command (task-2490)", () => {
  assert.ok(!KNOWN_COMMANDS.includes('handoff'), "review preparation must not be a known command");
});

test("printUsage no longer advertises the retired review preparation command (task-2490)", () => {
  const previousLog = console.log;
  const lines: unknown[] = [];
  console.log = (msg: unknown) => lines.push(msg);
  try {
    printUsage();
  } finally {
    console.log = previousLog;
  }
  const all = lines.join('\n');
  assert.ok(!/\bhandoff\b/.test(all), "printUsage must not mention the retired review preparation command");
});

test('KNOWN_COMMANDS includes aliases', () => {
  assert.ok(KNOWN_COMMANDS.includes('aliases'));
});

test('resolveAlias returns canonical command for a known alias', () => {
  assert.equal(resolveAlias('ready', { ready: 'draft' }), 'draft');
  assert.equal(resolveAlias('done', { done: 'integrate' }), 'integrate');
});

test('resolveAlias returns null for unknown alias', () => {
  assert.equal(resolveAlias('unknown-alias', {}), null);
  assert.equal(resolveAlias('draft', {}), null);
});

test('deriveAliases returns base aliases when state-map is unavailable', () => {
  const result = deriveAliases();
  assert.equal(result['ready'], 'draft');
  assert.equal(result['approved'], 'integrate');
  assert.equal(result['done'], 'integrate');
});

test('deriveAliases derives actual-name aliases from injected state-map data', () => {
  const result = deriveAliases({ ready: 'refined', approved: 'ready-for-integration' });
  assert.equal(result['refined'], 'draft');
  assert.equal(result['ready-for-integration'], 'integrate');
  assert.equal(result['ready'], 'draft');
  assert.equal(result['approved'], 'integrate');
});

test('printAliases prints sorted alias table', () => {
  const lines: string[] = [];
  printAliases({ ready: 'draft', done: 'integrate' }, (msg) => lines.push(msg));
  assert.ok(lines.some(l => l.includes('done') && l.includes('integrate')));
  assert.ok(lines.some(l => l.includes('ready') && l.includes('draft')));
  const doneIdx = lines.findIndex(l => l.includes('done'));
  const readyIdx = lines.findIndex(l => l.includes('ready'));
  assert.ok(doneIdx < readyIdx, 'aliases should be sorted: done before ready');
});

test('printAliases prints "No aliases configured" when map is empty', () => {
  const lines: string[] = [];
  printAliases({}, (msg) => lines.push(msg));
  assert.ok(lines.some(l => l.includes('No aliases configured')));
});

test('main() resolves alias and delegates to canonical command', async () => {
  const logs: string[] = [];
  const calls: { args: string[]; opts: Record<string, unknown> | undefined; }[] = [];

  await main(['ready', 'task-1076'], {
    commandFns: { draft: async (args, opts) => calls.push({ args, opts }) },
    loadAliasesFn: () => ({ ready: 'draft' }),
    logFn: (msg) => logs.push(msg),
    exitFn: (code) => { throw new Error(`unexpected exit ${code}`); },
    errorFn: (msg) => { throw new Error(`unexpected error: ${msg}`); },
    printUsageFn: () => {}
  });

  assert.ok(logs.some(l => l.includes('Resolving alias ready → draft')));
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, ['task-1076']);
});

test('main() resolves alias for actual backlog.md name (refined → draft)', async () => {
  const logs: string[] = [];
  const calls: { args: string[]; opts: Record<string, unknown> | undefined; }[] = [];

  await main(['refined', 'task-1076'], {
    commandFns: { draft: async (args, opts) => calls.push({ args, opts }) },
    loadAliasesFn: () => ({ refined: 'draft' }),
    logFn: (msg) => logs.push(msg),
    exitFn: (code) => { throw new Error(`unexpected exit ${code}`); },
    errorFn: (msg) => { throw new Error(`unexpected error: ${msg}`); },
    printUsageFn: () => {}
  });

  assert.ok(logs.some(l => l.includes('Resolving alias refined → draft')));
  assert.equal(calls.length, 1);
});

test('main() exits 1 for unknown alias (not in alias map)', async () => {
  const errors: string[] = [];
  let exitCode: { value: number | undefined | null } = { value: null };

  await main(['unknown-alias'], {
    existsSyncFn: () => false,
    loadAliasesFn: () => ({}),
    printUsageFn: () => {},
    exitFn: (code) => { exitCode.value = code; },
    errorFn: (msg) => errors.push(msg),
    logFn: () => {}
  });

  assert.equal(exitCode.value, 1);
  assert.ok(errors.some(msg => msg.includes('[FAIL] Unknown command: unknown-alias')));
});

test('main() prints alias table for "aliases" subcommand', async () => {
  const logs: string[] = [];

  await main(['aliases'], {
    loadAliasesFn: () => ({ ready: 'draft', done: 'integrate' }),
    logFn: (msg) => logs.push(msg),
    exitFn: () => {},
    errorFn: () => {}
  });

  assert.ok(logs.some(l => l.includes('ready') && l.includes('draft')));
  assert.ok(logs.some(l => l.includes('done') && l.includes('integrate')));
});

// ---------- levenshteinDistance ----------

test('levenshteinDistance returns 0 for identical strings', () => {
  assert.equal(levenshteinDistance('hello', 'hello'), 0);
});

test('levenshteinDistance returns string length for completely different strings', () => {
  assert.equal(levenshteinDistance('', 'abc'), 3);
  assert.equal(levenshteinDistance('abc', ''), 3);
});

test('levenshteinDistance computes single character edit', () => {
  assert.equal(levenshteinDistance('abc', 'abd'), 1);
  assert.equal(levenshteinDistance('abc', 'xbc'), 1);
});

test('levenshteinDistance caps at distance 2 for suggestCommand filtering', () => {
  // 'reviw' -> 'review' should be distance <= 2
  assert.ok(levenshteinDistance('reviw', 'review') <= 2);
  // 'xyzfoobar' -> any known command should be > 2
  for (const cmd of KNOWN_COMMANDS) {
    assert.ok(levenshteinDistance('xyzfoobar', cmd) > 2, `expected xyzfoobar -> ${cmd} to be > 2`);
  }
});
