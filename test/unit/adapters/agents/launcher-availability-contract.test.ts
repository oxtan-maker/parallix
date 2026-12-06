import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createLauncherProbe } from '../../../../src/adapters/agents/launcher-availability.js';
import path from 'node:path';
import { mkdtemp as registeredMkdtemp } from '../../../helpers/temp-dir.js';
import { resolveConfiguration } from '../../../../src/composition/config.js';
import { setCommandPathProbe, setLauncherHealthProbe } from '../../../../src/adapters/agents/launcher-probes.js';
import { agentFamily } from '../../../../src/domain/agents.js';

test('configured Custom probes retain authority through TTL expiry and separate caches (TASK-2724)', () => {
  const root = registeredMkdtemp('launcher-cache-authority-');
  const runner = path.join(root, 'configured-runner');
  fs.writeFileSync(runner, '', { mode: 0o755 });
  fs.writeFileSync(path.join(root, 'workflow.config.json'), JSON.stringify({ adapters: { agents: { runners: { custom: 'opencode' } } } }));
  let clock = 0;
  const commands: string[] = [];
  setCommandPathProbe(() => null);
  setLauncherHealthProbe(command => { commands.push(command); return { ok: true as const }; });
  try {
    const configured = createLauncherProbe({
      configuration: resolveConfiguration({ HOME: root, PATH: '', OPENCODE_BIN: runner }),
      worktree: root, ttlMs: 100, now: () => clock,
    });
    const absent = createLauncherProbe({
      configuration: resolveConfiguration({ HOME: root, PATH: '' }),
      worktree: root, ttlMs: 100, now: () => clock,
    });
    assert.equal(configured(agentFamily('custom')).available, true);
    assert.equal(absent(agentFamily('custom')).available, false);
    assert.equal(configured(agentFamily('custom')).available, true);
    assert.deepEqual(commands, [runner]);
    clock = 100;
    assert.equal(configured(agentFamily('custom')).available, true);
    assert.deepEqual(commands, [runner, runner], 'expiry retains supplied runner authority');
    assert.equal(configured(agentFamily('codex')).available, false, 'families have separate entries');
    fs.rmSync(runner);
    assert.equal(configured(agentFamily('custom')).available, true, 'refresh uses bounded cached result');
    clock = 200;
    assert.deepEqual(configured(agentFamily('custom')), { available: false, detail: 'launcher missing' });
    const checkout = path.join(root, 'mission');
    fs.mkdirSync(checkout);
    fs.writeFileSync(path.join(checkout, 'workflow.config.json'), '{"adapters":{"agents":{"runners":{"custom":"pi"}}}}');
    const probedRunners: string[] = [];
    const byRunner = createLauncherProbe({ worktree: root, probe: family => { probedRunners.push(family); return { supported: family === 'opencode' }; } });
    assert.equal(byRunner(agentFamily('custom')).available, true);
    assert.equal(byRunner(agentFamily('custom'), { worktree: checkout }).available, false);
    assert.equal(byRunner(agentFamily('pi')).available, false);
    assert.deepEqual(probedRunners, ['opencode', 'pi']);
  } finally {
    setCommandPathProbe(null);
    setLauncherHealthProbe(null);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('real status mapping preserves failed health and inconclusive timeout (TASK-2724)', () => {
  setCommandPathProbe(name => name);
  try {
    setLauncherHealthProbe(() => ({ ok: false as const, reason: 'exit 9' as const }));
    assert.deepEqual(createLauncherProbe()(agentFamily('codex')), { available: false, detail: 'launcher probe-failed: exit 9' });
    setLauncherHealthProbe(() => ({ ok: false as const, reason: 'ETIMEDOUT' as const }));
    assert.deepEqual(createLauncherProbe()(agentFamily('codex')), { available: true, detail: null });
  } finally {
    setCommandPathProbe(null);
    setLauncherHealthProbe(null);
  }
});

test('createLauncherProbe reports a supported launcher as available with no detail', () => {
  const probe = createLauncherProbe({ probe: () => ({ supported: true }) });

  assert.deepEqual(probe(agentFamily('codex')), { available: true, detail: null });
});

test('createLauncherProbe reports a missing launcher with a short reason', () => {
  const probe = createLauncherProbe({ probe: () => ({ supported: false, health: 'missing' }) });

  assert.deepEqual(probe(agentFamily('vibe')), { available: false, detail: 'launcher missing' });
});

test('createLauncherProbe includes the probe failure reason', () => {
  const probe = createLauncherProbe({
    probe: () => ({ supported: false, health: 'probe-failed', reason: 'exit 1' as const }),
  });

  assert.deepEqual(probe(agentFamily('claude')), {
    available: false,
    detail: 'launcher probe-failed: exit 1',
  });
});

test('createLauncherProbe reports a throwing probe as unavailable instead of propagating', () => {
  const probe = createLauncherProbe({
    probe: () => { throw new Error('Unknown agent: "ghost"'); },
  });

  const result = probe(agentFamily('ghost'));
  assert.equal(result.available, false);
  assert.match(String(result.detail), /launcher probe failed: Unknown agent/);
});

test('createLauncherProbe caches per family until the ttl expires', () => {
  let calls = 0;
  let clock = 1_000;
  const probe = createLauncherProbe({
    ttlMs: 500,
    now: () => clock,
    probe: () => { calls += 1; return { supported: true }; },
  });

  probe(agentFamily('codex'));
  probe(agentFamily('codex'));
  assert.equal(calls, 1, 'a cached family must not re-spawn the probe');

  probe(agentFamily('claude'));
  assert.equal(calls, 2, 'the cache is keyed by family');

  clock += 501;
  probe(agentFamily('codex'));
  assert.equal(calls, 3, 'an expired entry must be re-probed');
});
