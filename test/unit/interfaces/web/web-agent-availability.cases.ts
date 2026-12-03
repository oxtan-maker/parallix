import test from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import type { Element as DomElement, HTMLButtonElement as DomButton } from 'happy-dom';
import { agentFamily } from '../../../../src/domain/agents.js';
import { projectAgentAvailability } from '../../../../src/application/projections/agent-status.js';
import { WEB_TRANSPORT_VERSION } from '../../../../src/interfaces/web/transport.js';
import { emptyMetrics, makeProjection } from '../../../fixtures/board-projection.js';
import { webProjection } from '../../../fixtures/web-projection.js';
import { renderBoard } from './web-board-harness.fixture.js';

const codexBlock = { family: agentFamily('codex'), launcherAvailable: true, runtimeBlocked: true,
  block: { kind: 'until', untilMs: 2000, reason: 'Codex quota' } } as const;
const claudeBlock = { ...codexBlock, family: agentFamily('claude'), block: { ...codexBlock.block, reason: 'Claude quota' } };
const withoutBlock = { family: codexBlock.family, launcherAvailable: true, block: { kind: 'none' } } as const;
function withAgents(agents: Parameters<typeof projectAgentAvailability>[0], now = 1000) {
  return webProjection.snapshot({ ...makeProjection(), metrics: { ...emptyMetrics, agentAvailability: projectAgentAvailability(agents, now) } });
}
const codexButton = (mount: DomElement) => mount.querySelector<DomButton>('button[aria-label="Codex blocked. Clear runtime block"]');

test('Codex clear is offered only for the effective active persisted block (px-0080)', async () => {
  const page = await renderBoard({ board: withAgents([codexBlock, claudeBlock], 2000) });
  try {
    assert.equal(codexButton(page.mount), null);
    for (const agent of [{ ...withoutBlock, launcherAvailable: false }, { ...withoutBlock, block: codexBlock.block }]) {
      await page.rerender(withAgents([agent, claudeBlock]));
      assert.equal(page.mount.querySelector('section[aria-label="Agent availability"] button'), null);
    }
  } finally { await page.close(); }
});

test('Board availability names the effective route while Codex clear remains family-scoped (px-0097.03)', async () => {
  const route = { provider: 'openai', model: 'fixture-codex' };
  const blocked = withAgents([{ ...codexBlock, blockRoute: route }]);
  assert.deepEqual(blocked.agentAvailability[0].blockRoute, route);
  assert.equal(blocked.agentAvailability[0].runtimeBlocked, true);
  const page = await renderBoard({ board: blocked });
  try {
    assert.match(page.mount.querySelector('[title="Codex quota"]')?.textContent ?? '', /openai\/fixture-codex/);
    assert.equal(codexButton(page.mount), null);
    const expired = withAgents([{ ...codexBlock, blockRoute: route }], 2000);
    assert.equal(expired.agentAvailability[0].blockRoute, undefined);
    assert.equal(expired.agentAvailability[0].runtimeBlocked, undefined);
  } finally { await page.close(); }
});

test('Codex clear requires confirmation and refreshes authoritative availability after persistence (px-0080)', async () => {
  let refreshed = 0;
  const page = await renderBoard({ board: withAgents([codexBlock, claudeBlock]), refresh: async () => { refreshed++; } });
  try {
    page.window.document.head.innerHTML = '<meta name="px-csrf" content="test-csrf">';
    window.confirm = message => { assert.match(message ?? '', /stored by Parallix.*Reset your Codex quota with the provider separately/); return false; };
    await act(async () => { codexButton(page.mount)!.click(); });
    assert.equal(page.calls.length, 0);
    assert.ok(codexButton(page.mount));
    window.confirm = () => true;
    await act(async () => { codexButton(page.mount)!.click(); });
    assert.deepEqual(JSON.parse(String(page.calls[0].body)), { confirm: true });
    assert.equal(page.calls[0].credentials, 'same-origin');
    assert.equal(new Headers(page.calls[0].headers).get('x-px-csrf'), 'test-csrf');
    assert.equal(refreshed, 1);
    assert.ok(codexButton(page.mount), 'the block stays visible until the new snapshot');
    await page.rerender(withAgents([withoutBlock, claudeBlock]));
    assert.equal(codexButton(page.mount), null);
    assert.match(page.mount.querySelector('[title="Claude quota"]')?.textContent ?? '', /claude.*blocked/);
  } finally { await page.close(); }
});

test('Codex clear leaves navigation usable while pending and shows a persistence failure (px-0080)', async () => {
  let settle!: (response: Response) => void;
  const reply = new Promise<Response>(resolve => { settle = resolve; });
  const page = await renderBoard({ board: withAgents([codexBlock]), respond: () => reply,
    refresh: async () => assert.fail('failure must not refresh') });
  try {
    window.confirm = () => true;
    await act(async () => { codexButton(page.mount)!.click(); });
    assert.equal(codexButton(page.mount)?.disabled, true);
    await act(async () => { codexButton(page.mount)!.click(); });
    assert.equal(page.calls.length, 1);
    await act(async () => { page.mount.querySelector<DomButton>('[data-view-nav="flow"]')!.click(); });
    assert.ok(page.mount.querySelector('[data-flow-view]'));
    const failure = {
      kind: 'command-result', transportVersion: WEB_TRANSPORT_VERSION, status: 'failed', value: null,
      error: { kind: 'execution', message: 'Could not clear the Codex runtime block' }, durableEvidence: [],
    };
    await act(async () => { settle(new Response(JSON.stringify(failure), { status: 500 })); });
    assert.equal(page.mount.querySelector('[role="alert"]')?.textContent, failure.error?.message);
    await act(async () => { page.mount.querySelector<DomButton>('[data-view-nav="board"]')!.click(); });
    assert.ok(codexButton(page.mount));
  } finally { await page.close(); }
});
