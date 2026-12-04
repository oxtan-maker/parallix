import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { resolveConfiguration, resolveProcessConfiguration } from '../../../src/composition/config.js';
import { randomUUID } from 'node:crypto';

// Owns the host-environment parsing contract; adapter suites own what they do with the typed values.
test('resolves typed slices from an explicit source and freezes them (TASK-2668.05)', () => {
  const source = { WORKFLOW_AGENT: 'codex', PARALLIX_NO_TUI: '1', CI: '1',
    PARALLIX_RESOURCE_BOUNDARY: 'parent-run', FOREIGN_VALUE: 'ignored' };
  const config = resolveConfiguration(source);

  assert.equal(config.agents.override, 'codex');
  assert.equal(config.agents.watchdogEnabled, true);
  assert.equal(config.runtime.noTui, true);
  assert.equal(config.runtime.ci, true);
  assert.equal(config.runtime.resourceBoundary, 'parent-run');
  assert.equal(config.forgejo.url, undefined);
  assert.deepEqual(config.forwardedEnvironment, source);
  for (const slice of [config, config.agents, config.runtime, config.forgejo, config.decision]) {
    assert.equal(Object.isFrozen(slice), true);
  }
});

test('only an opted-in operator environment provides a live DeepInfra credential source (px-0097.09)', () => {
  const source: NodeJS.ProcessEnv = { PATH: '/tools', DEEPINFRA_API_KEY: randomUUID() };
  const disabled = resolveConfiguration(source);
  assert.equal(disabled.agents.readDeepInfraKey, undefined);
  assert.equal(Object.hasOwn(disabled.forwardedEnvironment, 'DEEPINFRA_API_KEY'), false);
  assert.equal(disabled.forwardedEnvironment.PATH, '/tools');

  source.PARALLIX_ENABLE_DEEPINFRA = '1';
  const enabled = resolveConfiguration(source);
  source.DEEPINFRA_API_KEY = randomUUID();
  assert.ok(enabled.agents.readDeepInfraKey?.() === source.DEEPINFRA_API_KEY);
  assert.ok(enabled.forwardedEnvironment.DEEPINFRA_API_KEY === undefined);
  assert.ok(enabled.terminal.hostEnvironment.DEEPINFRA_API_KEY === undefined);
  assert.ok(!JSON.stringify(enabled).includes(source.DEEPINFRA_API_KEY));
  assert.equal(resolveConfiguration({ ...source, PARALLIX_AGENT_LAUNCH: '1' }).agents.readDeepInfraKey, undefined);
  delete source.DEEPINFRA_API_KEY;
  assert.equal(enabled.agents.readDeepInfraKey?.(), undefined);
});

test('consumes private inputs before the CLI can forward its ambient environment (px-0097.09)', () => {
  const key = randomUUID();
  for (const enabled of ['0', '1']) {
    const ambient = { PATH: '/tools', DEEPINFRA_API_KEY: key, PARALLIX_ENABLE_DEEPINFRA: enabled,
      PARALLIX_DEEPINFRA_CREDENTIAL_FD: 'invalid' };
    const configuration = resolveProcessConfiguration(ambient);
    assert.ok(!Object.hasOwn(ambient, 'DEEPINFRA_API_KEY'));
    assert.ok(!Object.hasOwn(ambient, 'PARALLIX_DEEPINFRA_CREDENTIAL_FD'));
    assert.deepEqual(configuration.forwardedEnvironment, ambient);
    assert.ok(configuration.agents.readDeepInfraKey?.() === (enabled === '1' ? key : undefined));
    assert.ok(!JSON.stringify(configuration).includes(key));
  }
});

test('keeps false-like controls explicit (TASK-2668.05)', () => {
  const config = resolveConfiguration({ WORKFLOW_AGENT_NO_OUTPUT_WATCHDOG: '0', PARALLIX_NO_TUI: 'false', PARALLIX_NO_BUBBLEWRAP: '0' });

  assert.equal(config.agents.watchdogEnabled, false);
  assert.equal(config.runtime.noTui, false);
  assert.equal(config.agents.bubblewrapDisabled, false);
});

test('types numeric controls and drops missing or invalid values (TASK-2668.05)', () => {
  const valid = resolveConfiguration({
    AUTONOMOUS_REVIEW_POLL_INTERVAL_MS: '250', AUTONOMOUS_REVIEW_POLL_TIMEOUT_MS: '9000',
    WORKFLOW_AGENT_NO_OUTPUT_INITIAL_MS: '0', WORKFLOW_REVIEW_AGENT_NO_OUTPUT_MAX_MS: '1500',
  });
  assert.equal(valid.runtime.reviewPollIntervalMs, 250);
  assert.equal(valid.runtime.reviewPollTimeoutMs, 9000);
  assert.equal(valid.agents.noOutputInitialMs, 0);
  assert.equal(valid.agents.reviewNoOutputMaxMs, 1500);

  const invalid = resolveConfiguration({
    AUTONOMOUS_REVIEW_POLL_INTERVAL_MS: 'abc', AUTONOMOUS_REVIEW_POLL_TIMEOUT_MS: '-5',
    WORKFLOW_AGENT_NO_OUTPUT_INTERVAL_MS: '-1', WORKFLOW_DRAFT_AGENT_NO_OUTPUT_INITIAL_MS: '',
  });
  assert.equal(invalid.runtime.reviewPollIntervalMs, null);
  assert.equal(invalid.runtime.reviewPollTimeoutMs, null);
  assert.equal(invalid.agents.noOutputIntervalMs, null);
  assert.equal(invalid.agents.draftNoOutputInitialMs, null);
  assert.equal(resolveConfiguration({}).runtime.reviewPollIntervalMs, null);
});

test('normalizes decision settings (TASK-2668.05)', () => {
  const decision = resolveConfiguration({ PARALLIX_JEV_REVIEW: ' Shadow ', JEV_CODE_TIMEOUT_MS: ' 500 ', TYPESAFE_API_KEY: ' k ' }).decision;

  assert.equal(decision.reviewMode, 'shadow');
  assert.equal(decision.timeoutMs, '500');
  assert.equal(decision.apiKeys.TYPESAFE_API_KEY, 'k');
});


test('composes explicit shared admission separately from disposable operator storage (TASK-2727)', () => {
  const config = resolveConfiguration({ PARALLIX_HOME: '/fixture/operator',
    PARALLIX_CUSTOM_ADMISSION_HOME: '/shared/leases', PARALLIX_CUSTOM_ADMISSION_REPOSITORY: '/canonical/repo' });
  assert.equal(config.storage.parallixHome, '/fixture/operator');
  assert.equal(config.agents.customAdmissionHome, '/shared/leases');
  assert.equal(config.agents.customAdmissionRepository, '/canonical/repo');
});

test('relative operator state stays anchored to the caller across workflow checkouts (PX-0095.11)', () => {
  const source = { PARALLIX_HOME: '../operator-state' };
  const expected = path.resolve(source.PARALLIX_HOME);
  const configuration = resolveConfiguration(source);

  assert.equal(configuration.storage.parallixHome, expected);
  assert.equal(configuration.forwardedEnvironment.PARALLIX_HOME, expected);
  assert.equal(configuration.terminal.hostEnvironment.PARALLIX_HOME, expected);
  assert.equal(source.PARALLIX_HOME, '../operator-state');
});


test('resolves a private transcript destination independently of runtime transport (TASK-2816)', () => {
  const config = resolveConfiguration({ PARALLIX_TERMINAL_TRANSCRIPT_DIR: '/bulk/private', PARALLIX_TERMINAL_STATE_DIR: '/run/private' });
  assert.equal(config.terminal.transcriptDir, '/bulk/private');
  assert.equal(config.terminal.hostEnvironment.PARALLIX_TERMINAL_TRANSCRIPT_DIR, '/bulk/private', 'commands from the retained console preserve the isolated destination');
  assert.equal(config.terminal.stateDir, '/run/private');
});
