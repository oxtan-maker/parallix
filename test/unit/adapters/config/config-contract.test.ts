import { parsePolicyArtifact } from '../../../../src/application/verification-policy/policy-artifact.js';
import { createPolicyArtifactLoader } from '../../../../src/adapters/config/verification-policy.js';
import { syntheticPolicyArtifactV2 as fixture } from '../../application/verification-policy/policy-artifact.fixture.js';
// In-process config cases share this owner and worker; real Git cases remain integration.
import './product-config.cases.js';
// Historical regression provenance: TASK-1233, TASK-2500.01, TASK-2455.01, TASK-2455.02.
// Workflow configuration contract: discovery, readiness, integration mode,
// product defaults and task-provider validation. Each describe block keeps the
// historical task ID as regression provenance. Merged from the former
// config-contract-deferral (task-1233), integration-mode-config (task-2500.01),
// task-2455.01-target-user-repro and task-2455.02-task-provider-config-repro
// suites (TASK-2622.14).
import { describe, test, mock } from 'node:test';
import { resolveGateResources, resolveVerificationResource, resolveMaxConcurrentGates, resolveReviewActionLimit } from '../../../../src/adapters/config/product-config.js';
import { normalizeGates } from '../../../../src/adapters/config/repository-gate-schema.js';
import { loadPhaseGateParallelism } from '../../../../src/adapters/config/repository-gates.js';
import { terminalHostConfig } from '../../../../src/adapters/config/terminal-host-config.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  INTEGRATION_MODES,
  DEFAULT_INTEGRATION_MODE,
  isIntegrationMode,
  parseIntegrationMode,
} from '../../../../src/domain/integration.js';
import {
  configCandidates,
  evaluateRepositoryReadiness,
  findWorkflowConfig,
  loadEffectiveConfig,
  isRegisteredAgentRoute,
  resolveAgentModel,
  resolveCustomRunner,
  resolveMaxConcurrentCustom,
  resolveReplicaPool,
  resolveAgentRouteFallbacks,
  resolveIntegrationMode,
  resolveTaskProvider,
  resolvePromptConfiguration,
  resolveTaskStorage,
  validateWorkflowConfig,
} from '../../../../src/adapters/config/product-config.js';
import { getTaskStorage } from '../../../../src/adapters/backlog/task-file-io.js';
import { buildWorkflowConfig } from '../../../../src/adapters/review/setup-review-config.js';
import { mkdtemp as registeredMkdtemp } from '../../../helpers/temp-dir.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const schemaPath = path.join(repoRoot, 'config', 'workflow.config.schema.json');

function withTempDir(fn: (_dir: string) => void): void {
  const dir = registeredMkdtemp('workflow-config-contract-');
  try {
    fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function withConfig(config: unknown | null, run: (_root: string) => void): void {
  withTempDir(root => {
    if (config !== null) {
      fs.writeFileSync(path.join(root, 'workflow.config.json'), `${JSON.stringify(config, null, 2)}\n`, 'utf8');
    }
    run(root);
  });
}

test('replica pools validate arbitrary sizes and reject malformed descriptors (px-0103.01)', () => {
  const schema = JSON.parse(fs.readFileSync(schemaPath, 'utf8')).properties.adapters.properties.agents.properties.replicaPools;
  assert.equal(new RegExp(schema.propertyNames.pattern).test(' '), false);
  assert.equal(new RegExp(schema.additionalProperties.items.properties.model.pattern).test('\t'), false);
  assert.deepEqual(schema.additionalProperties.items.properties.provider.enum, ['opencode', 'pi']);
  assert.equal(schema.additionalProperties.items.additionalProperties, false);
  const issues = (replicaPools: unknown) => validateWorkflowConfig({ adapters: { agents: { replicaPools } } });
  const replica = { id: 'replica-a', model: 'serving', capacity: 2 };
  assert.deepEqual(issues({ logical: Array.from({ length: 60 }, (_, i) => ({
    ...replica, id: `replica-${i}`, provider: i % 2 ? 'pi' : 'opencode',
  })) }), []);
  assert.deepEqual(issues({ logical: [replica], alias: [replica] }), []);
  assert.deepEqual(validateWorkflowConfig({ adapters: { agents: {} } }), []);
  for (const pool of [
    { ' ': [replica] }, { logical: [] }, { logical: [replica, { ...replica, capacity: 1 }] },
    ...[
      { id: ' ' }, { id: 'bad/id' }, { model: '\t' }, { capacity: 0 }, { capacity: -1 }, { capacity: 1.5 },
      { provider: '' }, { provider: 'bogus' }, { provider: null }, { unexpected: true },
    ].map(fields => ({ logical: [{ ...replica, ...fields }] })),
  ]) {
    assert.ok(issues(pool).length, JSON.stringify(pool));
  }
});

test('self-development binds two distinct Pi targets and retains admission when the pool is removed (px-0103.02)', () => {
  const logical = 'qwen4-35b-a3b-ud-iq4_xs';
  assert.equal(resolveCustomRunner(repoRoot), 'pi');
  assert.equal(resolveAgentModel('custom', repoRoot), logical);
  assert.equal(resolveMaxConcurrentCustom(repoRoot), 2);
  assert.deepEqual(resolveReplicaPool(repoRoot, logical), [
    { id: 'qwen4-gpu0', model: 'strata-gpu0/qwen4-35b-a3b-ud-iq4_xs', capacity: 1 },
    { id: 'qwen4-gpu1', model: 'strata-gpu1/qwen4-35b-a3b-ud-iq4_xs', capacity: 1 },
  ]);
  const config = JSON.parse(fs.readFileSync(path.join(repoRoot, 'workflow.config.json'), 'utf8'));
  delete config.adapters.agents.replicaPools;
  delete config.verificationPolicy;
  withConfig(config, root => {
    assert.equal(resolveCustomRunner(root), 'pi');
    assert.equal(resolveAgentModel('custom', root), logical);
    assert.equal(resolveMaxConcurrentCustom(root), 2);
    assert.equal(resolveReplicaPool(root, logical), undefined);
  });
});

test('configured exact agent routes keep model, provider and agent distinct (px-0097.05)', () => {
  const routes = [
    { agent: 'opencode', provider: 'provider-a', model: 'vendor/model-a' },
    { agent: 'opencode', provider: 'provider-a', model: 'vendor/model-b' },
    { agent: 'opencode', provider: 'provider-b', model: 'vendor/model-a' },
    { agent: 'pi', provider: 'provider-a', model: 'vendor/model-a' },
  ];
  const config = { adapters: { agents: { routes, models: { opencode: 'provider-a/default' } } } };
  assert.deepEqual(validateWorkflowConfig(config), []);
  withConfig(config, root => {
    for (const route of routes) { assert.equal(isRegisteredAgentRoute(root, route), true); }
    assert.equal(isRegisteredAgentRoute(root, { ...routes[0], provider: 'unknown' }), false);
    assert.equal(resolveAgentModel('opencode', root), 'provider-a/default');
  });
  for (const invalid of [
    {}, [routes[0], routes[0]], [{ ...routes[0], agent: 'unregistered' }],
    [{ ...routes[0], provider: 'provider/a' }], [{ ...routes[0], model: ' ' }],
    [{ ...routes[0], agent: 'codex' }], [{ provider: 'provider-a', model: 'model-a' }],
  ]) {
    assert.ok(validateWorkflowConfig({ adapters: { agents: { routes: invalid } } })
      .some(issue => issue.startsWith('adapters.agents.routes')), JSON.stringify(invalid));
  }
});

test('route fallback configuration requires two distinct registered pins (px-0097.07)', () => {
  const routes = [{ agent: 'opencode', provider: 'one', model: 'vendor/main' },
    { agent: 'pi', provider: 'two', model: 'alternate' }];
  const primary = 'opencode:one/vendor/main';
  const routeFallbacks = { [primary]: 'pi:two/alternate' };
  withConfig({ adapters: { agents: { routes, routeFallbacks } } }, root => {
    assert.deepEqual(resolveAgentRouteFallbacks(root), routeFallbacks);
  });
  for (const invalid of [[primary], { [primary]: primary }, { [primary]: 'pi:two/missing' }, { missing: primary }]) {
    const config = { adapters: { agents: { routes, routeFallbacks: invalid } } };
    assert.ok(validateWorkflowConfig(config).some(issue => issue.startsWith('adapters.agents.routeFallbacks')));
  }
});

test('policy loader pins canonical identity across artifact replacement (TASK-2859.06)', () => {
  let reads = 0;
  let input = JSON.stringify(fixture());
  const load = createPolicyArtifactLoader('/repo', { artifact: 'policy.json' }, file => {
    assert.equal(file, '/repo/policy.json'); reads++; return input;
  });
  const first = load(); assert.equal(first.kind, 'artifact');
  assert.ok(first.kind === 'artifact');
  assert.equal(first.hash, 'fb9dc25d53580d4b49f3590ffc9f6c890a5a441da9090960145df306132c7291');
  const reordered = JSON.stringify(Object.fromEntries(Object.entries(fixture()).reverse()), null, 2);
  assert.deepEqual(createPolicyArtifactLoader('/repo', { artifact: '/policy.json' }, () => reordered)(), first);
  input = JSON.stringify({ ...fixture(), solverVersion: 'replacement' });
  assert.deepEqual(load(first.hash), first); assert.equal(reads, 1);
  assert.deepEqual(load('other-pin'), { kind: 'fixed', reason: 'hash-mismatch' });
  assert.deepEqual(createPolicyArtifactLoader('/repo', { artifact: 'policy.json' }, () => input)(first.hash),
    { kind: 'fixed', reason: 'hash-mismatch' });
});

test('repository pins the recalculated time-objective contract-v2 artifact (TASK-2867.08)', () => {
  const config = JSON.parse(fs.readFileSync(path.join(repoRoot, 'workflow.config.json'), 'utf8')) as {
    verificationPolicy: { artifact: string };
  };
  assert.deepEqual(config.verificationPolicy,
    { artifact: 'config/verification-policy/time-policy.json' });
  const loaded = createPolicyArtifactLoader(repoRoot, config.verificationPolicy)();
  assert.ok(loaded.kind === 'artifact');
  assert.deepEqual([loaded.hash, loaded.artifact.schemaVersion, loaded.artifact.objective,
    loaded.artifact.parameterHash, loaded.artifact.solverVersion], [
    '1609517f1330bf2b7cb727f73faf7adc52d4316bde079df03b1899fdaece866d', 2, 'time',
    'bcf8b6dde93499ebefccbd6e7ae072c1930f21c44401ee93c632bbcd535eb06d', 'd914110',
  ]);
});

test('effective config rejects missing, unreadable and invalid configured artifacts (TASK-2887.01, TASK-2859.06)', () => {
  withConfig({ verificationPolicy: { artifact: 'policy.json' } }, root => {
    const artifact = path.join(root, 'policy.json');
    fs.writeFileSync(artifact, JSON.stringify(fixture()));
    assert.deepEqual(loadEffectiveConfig(root).verificationPolicy, { artifact: 'policy.json' });
    assert.deepEqual(loadEffectiveConfig(root).verificationPolicy, { artifact: 'policy.json' });
    fs.writeFileSync(artifact, JSON.stringify({ ...fixture(), schemaVersion: 1 }));
    assert.throws(() => loadEffectiveConfig(root), /verificationPolicy\.artifact .* is invalid: .*schema-version/);
    fs.unlinkSync(artifact);
    assert.throws(() => loadEffectiveConfig(root), /verificationPolicy\.artifact .* is missing \(ENOENT\)/);
    fs.mkdirSync(artifact);
    assert.throws(() => loadEffectiveConfig(root), /verificationPolicy\.artifact .* is unreadable \(EISDIR\)/);
    fs.rmdirSync(artifact);
    fs.writeFileSync(artifact, '{');
    assert.throws(() => loadEffectiveConfig(root), /verificationPolicy\.artifact .* is invalid: .*invalid-json/);
    fs.writeFileSync(artifact, '{}');
    assert.throws(() => loadEffectiveConfig(root), /verificationPolicy\.artifact .* is invalid: .*missing-field/);
  });
});

test('a configured replacement of the shipped policy must match its pinned hash (TASK-2887.01)', () => {
  const shipped = createPolicyArtifactLoader('/repo', {})();
  const configured = createPolicyArtifactLoader('/repo', { artifact: 'policy.json' }, () => JSON.stringify(fixture()));
  assert.deepEqual(configured(shipped.hash), { kind: 'fixed', reason: 'hash-mismatch' });
});

test('effective config rejects an artifact with an ignored field too deeply nested to hash (TASK-2867.01)', () => {
  const body = JSON.stringify(fixture());
  const input = `${body.slice(0, -1)},"extra":${'['.repeat(20_000)}${']'.repeat(20_000)}}`;
  assert.ok(parsePolicyArtifact(input).ok, 'the parser ignores unknown fields');
  withConfig({ verificationPolicy: { artifact: 'policy.json' } }, root => {
    fs.writeFileSync(path.join(root, 'policy.json'), input);
    assert.throws(() => loadEffectiveConfig(root), /verificationPolicy\.artifact .* is invalid: artifact identity could not be computed/);
  });
});

test('effective config rejects an invalid verificationPolicy block or artifact path (TASK-2887.01)', () => {
  for (const [block, error] of [
    [null, /verificationPolicy must be an object/],
    [[], /verificationPolicy must be an object/],
    ['shadow', /verificationPolicy must be an object/],
    [{ artifact: 4 }, /verificationPolicy\.artifact must be a non-blank path/],
    [{ artifact: ' ' }, /verificationPolicy\.artifact must be a non-blank path/],
  ] as const) {
    withConfig({ product: { name: 'Kept' }, verificationPolicy: block }, root => {
      assert.deepEqual(validateWorkflowConfig({ verificationPolicy: block }), []);
      assert.throws(() => loadEffectiveConfig(root), error);
    });
  }
});

test('effective config ignores legacy policy modes (TASK-2859.06)', () => {
  for (const mode of ['off', 'shadow', 'pilot', 'retired-value']) {
    withConfig({ verificationPolicy: { mode, artifact: 'policy.json' } }, root => {
      fs.writeFileSync(path.join(root, 'policy.json'), JSON.stringify(fixture()));
      assert.deepEqual(loadEffectiveConfig(root).verificationPolicy, { artifact: 'policy.json' });
    });
  }
  withConfig(null, root => assert.deepEqual(loadEffectiveConfig(root).verificationPolicy, {}));
});

test('absent policy config and a legacy off key keep unconditional evaluation active (TASK-2872.04)', () => {
  withConfig(null, root => assert.deepEqual(loadEffectiveConfig(root).verificationPolicy, {}));
  withConfig({ verificationPolicy: { mode: 'off', artifact: 'policy.json' } }, root => {
    fs.writeFileSync(path.join(root, 'policy.json'), JSON.stringify(fixture()));
    assert.deepEqual(loadEffectiveConfig(root).verificationPolicy, { artifact: 'policy.json' });
  });
  const policyProperties = JSON.parse(fs.readFileSync(schemaPath, 'utf8')).properties.verificationPolicy.properties;
  assert.equal('mode' in policyProperties, false, 'the public schema exposes only artifact configuration');
});

test('review action limit defaults to 40 and accepts a positive safe-integer override (TASK-2859.20)', () => {
  withConfig(null, root => assert.equal(resolveReviewActionLimit(root), 40));
  withConfig({ reviewActionLimit: 73 }, root => {
    assert.equal(resolveReviewActionLimit(root), 73);
    assert.equal(loadEffectiveConfig(root).reviewActionLimit, 73);
  });
});

test('invalid review action limits report once and fall back to 40 (TASK-2859.20)', () => {
  for (const value of [null, 0, -1, 1.5, '9', Number.MAX_SAFE_INTEGER + 1]) {
    withConfig({ product: { name: 'Kept' }, reviewActionLimit: value }, root => {
      const report = mock.method(console, 'error', () => {});
      try {
        assert.equal(resolveReviewActionLimit(root), 40, String(value));
        assert.equal(loadEffectiveConfig(root).product.name, 'Kept', 'an invalid limit does not discard other config');
        assert.equal(resolveReviewActionLimit(root), 40);
        assert.equal(report.mock.callCount(), 1);
        assert.match(String(report.mock.calls[0].arguments[0]), /positive safe integer.*using 40/);
      } finally { report.mock.restore(); }
    });
  }
});

describe("workflow.config.json discovery and readiness", () => {
  // GAP from CP-2 row 2: malformed JSON reaches the parseError -> 'invalid' branch
  // of evaluateRepositoryReadiness, which had no direct unit coverage.
  test('evaluateRepositoryReadiness returns invalid for malformed workflow.config.json', () => {
    withTempDir(root => {
      fs.writeFileSync(path.join(root, 'workflow.config.json'), '{ not valid json');

      const result = evaluateRepositoryReadiness(root);
      assert.equal(result.mode, 'invalid');
      assert.ok(result.issues.some(i => i.startsWith('invalid JSON:')), JSON.stringify(result.issues));
    });
  });

  // With code-owned defaults, a repo with no workflow.config.json (e.g. the
  // WrGroceries layout) resolves to 'default' readiness with no issues — an absent
  // config is a valid, ready state, not a failure. WrGroceries keeps working with
  // zero repo config.
  test('evaluateRepositoryReadiness returns default mode without workflow.config.json', () => {
    withTempDir(root => {
      fs.mkdirSync(path.join(root, 'backlog'), { recursive: true });
      fs.mkdirSync(path.join(root, 'docs', 'missions'), { recursive: true });
      fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
      fs.writeFileSync(path.join(root, 'scripts', 'verify-local.sh'), '#!/usr/bin/env bash\n');

      const result = evaluateRepositoryReadiness(root);
      assert.equal(result.mode, 'default');
      assert.equal(result.configPath, null);
      assert.deepEqual(result.issues, []);
    });
  });

  // Discovery guard: the contract consults only workflow.config.json — no example
  // file and no new filename (e.g. parallix.config.json). A foreign config name is
  // never consulted; the repo runs on code-owned defaults.
  test('config discovery is limited to workflow.config.json (no example, no new filename)', () => {
    withTempDir(root => {
      const candidates = configCandidates(root).map(c => path.basename(c));
      assert.deepEqual(candidates, ['workflow.config.json']);

      fs.writeFileSync(path.join(root, 'parallix.config.json'), '{"product":{}}');
      assert.equal(findWorkflowConfig(root), null);

      const result = evaluateRepositoryReadiness(root);
      assert.equal(result.mode, 'default');
    });
  });
});

describe("integration.mode configuration", () => {
  test('integration mode defaults to local when no repository config is present', () => {
    withConfig(null, root => {
      assert.equal(resolveIntegrationMode(root), 'local');
      assert.equal(loadEffectiveConfig(root).integration.mode, 'local');
    });
  });

  test('integration mode defaults to local when the config omits the integration section', () => {
    withConfig({ adapters: { review: { provider: 'none' } } }, root => {
      assert.equal(resolveIntegrationMode(root), 'local');
    });
  });

  test('every supported integration mode resolves from repository configuration', () => {
    for (const mode of INTEGRATION_MODES) {
      withConfig({ integration: { mode } }, root => {
        assert.equal(resolveIntegrationMode(root), mode);
        assert.deepEqual(validateWorkflowConfig({ integration: { mode } }), []);
        assert.equal(loadEffectiveConfig(root).integration.mode, mode);
      });
    }
  });

  test('the public schema enum allows local integration', () => {
    const schema = JSON.parse(fs.readFileSync(schemaPath, 'utf8')) as {
      properties: { integration: { properties: { mode: { enum: string[] } } } };
    };
    assert.deepEqual(schema.properties.integration.properties.mode.enum, [...INTEGRATION_MODES]);
    assert.deepEqual([...INTEGRATION_MODES], ['local']);
    assert.equal(DEFAULT_INTEGRATION_MODE, 'local');
  });

  test('an unknown integration mode fails closed with the invalid value and the allowed set', () => {
    withConfig({ integration: { mode: 'gitlab-mr' } }, root => {
      assert.throws(() => resolveIntegrationMode(root), (error: Error) => {
        assert.match(error.message, /"gitlab-mr"/);
        assert.match(error.message, /\{ local \}/);
        return true;
      });
    });
    assert.deepEqual(validateWorkflowConfig({ integration: { mode: 'gitlab-mr' } }).length, 1);
    assert.match(
      validateWorkflowConfig({ integration: { mode: 'gitlab-mr' } })[0],
      /integration\.mode "gitlab-mr" is not a supported integration mode\. Allowed values: \{ local \}/,
    );
  });

  test('a non-object integration section is a configuration error', () => {
    assert.deepEqual(validateWorkflowConfig({ integration: [] }), ['integration must be an object']);
    withConfig({ integration: 'local' }, root => {
      assert.throws(() => resolveIntegrationMode(root), /integration must be an object/);
    });
  });

  test('parseIntegrationMode treats absent input as local and rejects unknown input', () => {
    assert.equal(parseIntegrationMode(undefined), 'local');
    assert.equal(parseIntegrationMode(null), 'local');
    assert.equal(parseIntegrationMode('local'), 'local');
    assert.throws(() => parseIntegrationMode(7), /is not a supported integration mode/);
    assert.equal(parseIntegrationMode(DEFAULT_INTEGRATION_MODE), DEFAULT_INTEGRATION_MODE);
    assert.throws(() => parseIntegrationMode('bogus'), /not a supported integration mode/);
    for (const mode of INTEGRATION_MODES) assert.equal(isIntegrationMode(mode), true);
    assert.equal(isIntegrationMode('nope'), false);
    assert.equal(isIntegrationMode(42), false);
    assert.equal(isIntegrationMode('LOCAL'), false);
  });
});

describe("product.targetUser retirement", () => {
  function productHasTargetUser(config: unknown): boolean {
    const product = (config as { product?: { targetUser?: unknown } } | null)?.product;
    return Boolean(product) && Object.prototype.hasOwnProperty.call(product, 'targetUser');
  }

  test('TASK-2455.01 defaults omit product.targetUser while keeping product.name', () => {
    withTempDir(root => {
      const effective = loadEffectiveConfig(root);
      assert.equal(productHasTargetUser(effective), false,
        'default configuration must not expose product.targetUser');
      assert.equal((effective as { product: { name: unknown } }).product.name, 'Workflow',
        'default configuration still sets product.name');
    });
  });

  test('TASK-2455.01 public schema does not declare product.targetUser', () => {
    const schema = JSON.parse(fs.readFileSync(schemaPath, 'utf8')) as {
      properties: { product: { properties: { targetUser?: unknown } } };
    };
    assert.equal(
      'targetUser' in schema.properties.product.properties,
      false,
      'schema must not declare product.targetUser',
    );
  });

  test('TASK-2455.01 setup-generated workflow config omits product.targetUser', () => {
    const generated = buildWorkflowConfig({}) as { product: { name?: unknown; targetUser?: unknown } };
    assert.equal(productHasTargetUser(generated), false,
      'setup-generated workflow config must not include product.targetUser');
    assert.equal(typeof generated.product.name, 'string',
      'setup-generated workflow config still sets product.name');
  });
});

describe("adapters.tasks.provider validation", () => {
  const OTHER_PROVIDER_CONFIG = { adapters: { tasks: { provider: 'other' } } };

  test('an unsupported adapters.tasks.provider is rejected by configuration validation', () => {
    const issues = validateWorkflowConfig(OTHER_PROVIDER_CONFIG);

    assert.ok(
      issues.some(issue => issue.includes('adapters.tasks.provider')),
      `expected a validation issue for adapters.tasks.provider, got ${JSON.stringify(issues)}`,
    );
    assert.ok(
      issues.some(issue => issue.includes('backlog-md')),
      `expected the supported value to be named in ${JSON.stringify(issues)}`,
    );
  });

  test('an unsupported adapters.tasks.provider does not compose the backlog-Markdown task adapter', () => {
    withConfig(OTHER_PROVIDER_CONFIG, root => {
      assert.throws(() => resolveTaskStorage(root), /adapters\.tasks\.provider/);
    });
  });

  test('an unsupported adapters.tasks.provider stops the backlog-Markdown task file adapter', () => {
    withConfig(OTHER_PROVIDER_CONFIG, root => {
      assert.throws(() => resolveTaskProvider(root), /adapters\.tasks\.provider/);
      assert.throws(() => getTaskStorage(root), /adapters\.tasks\.provider/);
    });
  });

  test('the supported adapters.tasks.provider selects the backlog-Markdown task adapter', () => {
    withConfig({ adapters: { tasks: { provider: 'backlog-md', storage: 'backlog' } } }, root => {
      assert.deepEqual(validateWorkflowConfig({ adapters: { tasks: { provider: 'backlog-md' } } }), []);
      assert.equal(resolveTaskProvider(root), 'backlog-md');
      assert.equal(getTaskStorage(root).tasksDir, path.join(root, 'backlog', 'tasks'));
    });
  });

  test('an omitted adapters.tasks.provider keeps the default backlog-Markdown selection', () => {
    withConfig({ adapters: { tasks: { storage: 'backlog' } } }, root => {
      assert.equal(resolveTaskProvider(root), 'backlog-md');
      assert.equal(resolveTaskStorage(root).tasksDir, path.join(root, 'backlog', 'tasks'));
    });
  });
  test('adapters.terminal defaults to automatic tmux hosting and rejects unknown values (TASK-2643)', () => {
    assert.deepEqual(validateWorkflowConfig({ adapters: { terminal: { host: 'tmux', whenUnavailable: 'fail' } } }), []);
    assert.deepEqual(validateWorkflowConfig({ adapters: { terminal: { host: 'screen' } } }), ['adapters.terminal.host must be one of "auto", "pipe", "tmux"']);
    assert.deepEqual(validateWorkflowConfig({ adapters: { terminal: { whenUnavailable: 'ignore' } } }), ['adapters.terminal.whenUnavailable must be one of "fallback", "fail"']);
    assert.equal(validateWorkflowConfig({ adapters: { terminal: { attach: true } } }).length, 1);
    assert.deepEqual(terminalHostConfig({}), { host: 'auto', whenUnavailable: 'fallback' });
    assert.deepEqual(terminalHostConfig({ terminal: { host: 'tmux' } }), { host: 'tmux', whenUnavailable: 'fallback' });
  });
});


describe('repository prompt context policy', () => {
  test('omitted compaction resolves on; repository opt-out overrides the built-in default (TASK-2737)', () => {
    for (const value of [undefined, false, true]) {
      const prompts = value === undefined ? {} : { contextCompaction: value };
      withConfig({ adapters: { prompts } }, root => {
        assert.deepEqual(validateWorkflowConfig({ adapters: { prompts } }), []);
        assert.equal(resolvePromptConfiguration(root).contextCompaction, value !== false);
      });
    }
    withConfig(null, root => assert.equal(resolvePromptConfiguration(root).contextCompaction, true));
  });

  test('invalid compaction values fail validation and prompt resolution (TASK-2737)', () => {
    for (const value of [null, 'true', 'false', 1, 0, {}, []]) {
      withConfig({ adapters: { prompts: { contextCompaction: value } } }, root => {
        assert.match(validateWorkflowConfig({ adapters: { prompts: { contextCompaction: value } } }).join(';'), /contextCompaction must be a boolean/);
        assert.throws(() => resolvePromptConfiguration(root), /contextCompaction must be a boolean/);
      });
    }
  });

  test('global and review-only opinion overrides coexist with repository policy (TASK-2737, PX-0046.02 F2)', () => {
    withConfig({ adapters: { prompts: { override: 'opinion.md', reviewOverride: 'review.md', contextCompaction: true } } }, root => {
      assert.deepEqual(resolvePromptConfiguration(root), {
        overridePath: path.join(root, 'opinion.md'),
        reviewOverridePath: path.join(root, 'review.md'),
        contextCompaction: true,
      });
    });
    assert.ok(validateWorkflowConfig({ adapters: { prompts: { execute: { contextCompaction: true } } } }).length);
    const schema = JSON.parse(fs.readFileSync(schemaPath, 'utf8'));
    assert.deepEqual(schema.properties.adapters.properties.prompts.properties.contextCompaction.type, 'boolean');
    assert.deepEqual(schema.properties.adapters.properties.prompts.properties.reviewOverride.type, 'string');
    assert.equal(schema.properties.adapters.properties.prompts.properties.contextCompaction.default, true);
  });
});

test('gate run capacity defaults to unlimited like custom-agent capacity (H2)', () => {
  withConfig(null, root => assert.equal(resolveMaxConcurrentGates(root), Infinity));
  for (const maxConcurrent of [1, 2, 6]) {
    withConfig({ adapters: { gates: { maxConcurrent } } }, root => {
      assert.equal(resolveMaxConcurrentGates(root), maxConcurrent);
    });
  }
  assert.ok(validateWorkflowConfig({ adapters: { gates: { serialize: true } } })
    .some(issue => issue.includes('serialize is not a recognised key')));
});

test('effective checkout configuration retains gate capacity on inheritance (TASK-2791)', () => {
  withConfig({ adapters: { gates: { maxConcurrent: 1, parallel: { preIntegration: 6 } } } }, root => {
    withTempDir(worktree => {
      fs.copyFileSync(path.join(root, 'workflow.config.json'), path.join(worktree, 'workflow.config.json'));
      assert.deepEqual(loadEffectiveConfig(worktree), loadEffectiveConfig(root));
      assert.equal(resolveMaxConcurrentGates(worktree), 1);
    });
  });
});

test('gate run limits use the positive-integer capacity contract (H2)', () => {
  const schema = JSON.parse(fs.readFileSync(schemaPath, 'utf8')).properties.adapters.properties.gates.properties;
  assert.equal(schema.maxConcurrent.type, 'integer');
  assert.equal(schema.maxConcurrent.minimum, 1);
  assert.equal('serialize' in schema, false);
  for (const maxConcurrent of [1, 2, 6]) {
    assert.deepEqual(validateWorkflowConfig({ adapters: { gates: { maxConcurrent } } }), []);
  }
  for (const maxConcurrent of [true, false, null, 0, -1, 1.5, '1', [], {}]) {
    assert.ok(validateWorkflowConfig({ adapters: { gates: { maxConcurrent } } })
      .includes('adapters.gates.maxConcurrent must be a positive integer'));
  }
});

test('phase parallelism supports dependency-only scheduling and finite limits (TASK-2807)', () => {
  const phases = ["preHandoff", 'preReview', 'preIntegration'] as const;
  const schema = JSON.parse(fs.readFileSync(schemaPath, 'utf8')).properties.adapters.properties.gates.properties.parallel;
  for (const phase of phases) {
    for (const limit of [2, 6, 'unlimited']) {
      const config = { adapters: { gates: { parallel: { [phase]: limit } } } };
      assert.deepEqual(validateWorkflowConfig(config), []);
      withConfig(config, root => assert.equal(loadPhaseGateParallelism(root, phase), limit === 'unlimited' ? Infinity : limit));
    }
    withConfig(null, root => assert.equal(loadPhaseGateParallelism(root, phase), 1));
    assert.deepEqual(schema.properties[phase].anyOf, [{ type: 'integer', minimum: 2 }, { const: 'unlimited' }]);
    for (const limit of [1, 0, -1, 1.5, true, null, '6', 'unbounded']) {
      assert.ok(validateWorkflowConfig({ adapters: { gates: { parallel: { [phase]: limit } } } }).length > 0);
    }
  }
});

test('gate resources are validated positive limits that gates reference by name (px-0019)', () => {
  const gate = (resource: unknown) => ({ key: 'unit', command: 'true', order: 1, resource });
  const issues = (gates: object) => validateWorkflowConfig({ adapters: { gates } });
  assert.deepEqual(issues({ resources: { test: 1, wide: 3 }, preIntegration: [gate('test')] }), []);
  assert.deepEqual(issues({ preIntegration: [{ key: 'unit', command: 'true' }] }), [], 'legacy gates need no resource');
  for (const limit of [0, -1, 1.5, '1', null, true]) {
    assert.ok(issues({ resources: { test: limit } }).includes('adapters.gates.resources.test must be a positive integer'));
  }
  assert.ok(issues({ resources: [] }).includes('adapters.gates.resources must be an object'));
  assert.ok(issues({ resources: { test: 1 }, preIntegration: [gate('missing')] })
    .some(issue => issue.includes('"missing" is not declared in adapters.gates.resources')));
  assert.ok(issues({ preIntegration: [gate('test')] }).some(issue => issue.includes('is not declared')));
  assert.ok(issues({ resources: { test: 1 }, preIntegration: [gate('')] }).some(issue => issue.includes('.resource must be a non-empty')));
});

test('gate resource limits resolve from the effective configuration and default to none (px-0019)', () => {
  withConfig(null, root => assert.deepEqual(resolveGateResources(root), {}));
  withConfig({ adapters: { gates: { resources: { test: 2 } } } }, root => {
    assert.deepEqual(resolveGateResources(root), { test: 2 });
    assert.equal(resolveMaxConcurrentGates(root), Infinity, 'resources do not enable whole-run admission');
  });
  assert.deepEqual(normalizeGates([{ key: 'a', command: 'true', resource: 'test' }, { key: 'b', command: 'true' }]).map(gate => gate.resource), ['test', undefined]);
});

test('verification resource must reference a declared gate resource (px-0019)', () => {
  const issues = (gates: object) => validateWorkflowConfig({ adapters: { gates } });
  assert.deepEqual(issues({ resources: { test: 1 }, verificationResource: 'test' }), []);
  assert.ok(issues({ verificationResource: 'test' }).some(issue => issue.includes('verificationResource "test" is not declared')));
  assert.ok(issues({ resources: { test: 1 }, verificationResource: '' }).some(issue => issue.includes('verificationResource must be a non-empty')));
  withConfig({ adapters: { gates: { resources: { test: 1 }, verificationResource: 'test' } } }, root => assert.equal(resolveVerificationResource(root), 'test'));
  withConfig(null, root => assert.equal(resolveVerificationResource(root), undefined));
});
