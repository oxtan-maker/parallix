// Launch replica preference contract: prepareLaunch binds the serving replica
// that hosted the previous session at the runner launch boundary (px-0103.02).
//
// No existing unit suite drives prepareLaunch: custom-capacity-contract owns
// tryAcquireCustomCapacity allocation directly and review-launch-fallback-contract
// owns startAgent fallback selection, so this suite owns the launch-preparation
// preference boundary between them. The Pi module is imported canonically (no
// mockModule) so the preference path exercises the real previousPiSessionModel.
import { resolveConfiguration } from '../../../../src/composition/config.js';

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { prepareLaunch, type GatedAgent } from '../../../../src/adapters/agents/agent-launch-preparation.js';
import { startPiAgent, __setSdkForTest } from '../../../../src/adapters/agents/pi.js';
import { resolveConfiguredAgentRoute } from '../../../../src/adapters/agents/launcher-selection.js';
import { piSdkFixture } from '../../../helpers/pi-sdk-fixture.js';
import { mkdtemp as registeredMkdtemp } from '../../../helpers/temp-dir.js';
import { clearCustomAdmissionStateCache } from '../../../../src/adapters/sqlite/custom-admission-state.js';
import { missionId } from '../../../../src/domain/mission.js';
import { agentFamily } from '../../../../src/domain/agents.js';
import type { SessionMarker } from '../../../../src/domain/session.js';
import type { SessionMarkerPort } from '../../../../src/application/domain-ports.js';
import type { ParallixConfiguration } from '../../../../src/application/ports/configuration.js';
import type { StartAgentLoopDeps, StartAgentLoopState } from '../../../../src/adapters/agents/agent-launch-context.js';

const LOGICAL_MODEL = 'qwen4-35b-a3b';
const SLUG = 'px-0103.02-contract';

/** A pooled checkout declaring the two-replica deployment shape (px-0103.02 sc-6). */
function pooledWorktree(): string {
  const worktree = registeredMkdtemp('launch-replica-preference-');
  fs.writeFileSync(path.join(worktree, 'workflow.config.json'), JSON.stringify({
    adapters: { agents: {
      maxConcurrentCustom: 2,
      models: { custom: LOGICAL_MODEL },
      runners: { custom: 'pi' },
      replicaPools: { [LOGICAL_MODEL]: [
        { id: 'qwen4-gpu0', model: 'vllm/qwen4-gpu0', capacity: 1 },
        { id: 'qwen4-gpu1', model: 'vllm/qwen4-gpu1', capacity: 1 },
      ] },
    } },
  }));
  return worktree;
}

function loopDeps(worktree: string, configuration: ParallixConfiguration, sessionMarkerPort: SessionMarkerPort): StartAgentLoopDeps {
  return {
    configuration,
    step: 'review',
    opts: { prompt: 'continue the review' },
    exclude: [],
    pinnedAgent: true,
    agentOverride: undefined,
    log: () => {},
    // prepareLaunch never selects or gates; the selection is supplied directly.
    selectAgentFn: undefined as unknown as StartAgentLoopDeps['selectAgentFn'],
    isAgentBlockedFn: () => false,
    assertAgentSupportedFn: undefined as unknown as StartAgentLoopDeps['assertAgentSupportedFn'],
    resolveAgentModelFn: undefined as unknown as StartAgentLoopDeps['resolveAgentModelFn'],
    detectLimitHitFn: undefined as unknown as StartAgentLoopDeps['detectLimitHitFn'],
    updateAgentBlockFn: undefined as unknown as StartAgentLoopDeps['updateAgentBlockFn'],
    launchAgentFn: null,
    onLaunch: undefined,
    onLimitHit: undefined,
    sessionMarkerPort,
    worktree,
    slug: SLUG,
    role: 'implementer',
    env: {},
    noOutputWatchdog: false,
    stdinPolicy: 'ignore',
    unrefChild: true,
    allowUnsandboxedMutation: false,
    refuseFallbackWhenPinned: () => {},
    runtimeBlockContext: async () => ({ exclude: new Set<string>(), allEligibleBlocked: false, blockedEligible: [], eligible: [], blocked: new Set<string>() }),
  };
}

function launchState(): StartAgentLoopState {
  return {
    chosen: 'custom',
    tried: new Set(),
    attemptedRoutes: new Set(),
    rejectedMappedTargets: new Set(),
    launched: new Set(),
    blocked: new Set(),
    agentErrors: new Map(),
    iteration: 1,
  };
}

function customSelection(worktree: string, configuration: ParallixConfiguration): GatedAgent {
  return { key: 'custom', family: 'custom', configured: resolveConfiguredAgentRoute('custom', worktree, configuration) };
}

function markerPort(marker: SessionMarker | null): SessionMarkerPort {
  return { find: async () => marker, findResumable: async () => marker, save: async () => {}, delete: async () => {} };
}

function resumableMarker(): SessionMarker {
  return { missionId: missionId(SLUG), role: 'execute', agent: agentFamily('custom'), lastLaunched: new Date().toISOString(), sessionId: 'prior-session' };
}

/** Serves the previous session transcript; `model` is the serving model it recorded. */
function injectPreviousSessionModel(model: string, onList?: () => void): void {
  __setSdkForTest(piSdkFixture({
    SessionManager: {
      list: async () => { onList?.(); return [{ id: 'prior-session', path: 'session.jsonl' }]; },
      open: () => ({ getBranch: () => [{ type: 'message', message: { role: 'assistant', provider: 'vllm', model, stopReason: 'stop' } }] }),
    },
  }));
}

test('prepareLaunch binds the replica that served the previous session (px-0103.02)', async t => {
  const worktree = pooledWorktree();
  const home = registeredMkdtemp('launch-replica-admission-');
  const configuration = resolveConfiguration({ PARALLIX_CUSTOM_ADMISSION_HOME: home });
  t.after(async () => {
    __setSdkForTest(null);
    await clearCustomAdmissionStateCache();
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(worktree, { recursive: true, force: true });
  });
  injectPreviousSessionModel('qwen4-gpu1');
  const prepared = await prepareLaunch(launchState(), loopDeps(worktree, configuration, markerPort(resumableMarker())), customSelection(worktree, configuration));
  assert.ok(prepared);
  assert.equal(prepared.resume, true);
  assert.equal(prepared.sessionId, 'prior-session');
  assert.equal(prepared.launcher, startPiAgent);
  assert.equal(prepared.runner, 'pi');
  assert.equal(prepared.model, LOGICAL_MODEL);
  // The previous session's serving model wins over pool order.
  assert.equal(prepared.customReservation?.replica?.id, 'qwen4-gpu1');
  prepared.customReservation?.release();
});

test('prepareLaunch falls back to pool order when the previous model is not pooled (px-0103.02)', async t => {
  const worktree = pooledWorktree();
  const home = registeredMkdtemp('launch-replica-admission-');
  const configuration = resolveConfiguration({ PARALLIX_CUSTOM_ADMISSION_HOME: home });
  t.after(async () => {
    __setSdkForTest(null);
    await clearCustomAdmissionStateCache();
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(worktree, { recursive: true, force: true });
  });
  injectPreviousSessionModel('serving-z');
  const prepared = await prepareLaunch(launchState(), loopDeps(worktree, configuration, markerPort(resumableMarker())), customSelection(worktree, configuration));
  assert.ok(prepared);
  assert.equal(prepared.resume, true);
  assert.equal(prepared.customReservation?.replica?.id, 'qwen4-gpu0');
  prepared.customReservation?.release();
});

test('prepareLaunch skips the preference and never reads a transcript on a fresh launch (px-0103.02)', async t => {
  const worktree = pooledWorktree();
  const home = registeredMkdtemp('launch-replica-admission-');
  const configuration = resolveConfiguration({ PARALLIX_CUSTOM_ADMISSION_HOME: home });
  t.after(async () => {
    __setSdkForTest(null);
    await clearCustomAdmissionStateCache();
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(worktree, { recursive: true, force: true });
  });
  let transcripts = 0;
  injectPreviousSessionModel('qwen4-gpu0', () => { transcripts++; });
  const prepared = await prepareLaunch(launchState(), loopDeps(worktree, configuration, markerPort(null)), customSelection(worktree, configuration));
  assert.ok(prepared);
  assert.equal(prepared.resume, false);
  assert.equal(prepared.sessionId, null);
  assert.equal(transcripts, 0, 'a fresh launch never consults the previous session transcript');
  assert.equal(prepared.customReservation?.replica?.id, 'qwen4-gpu0');
  prepared.customReservation?.release();
});