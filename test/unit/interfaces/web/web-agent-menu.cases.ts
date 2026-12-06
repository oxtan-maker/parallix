import { webProjection } from '../../../fixtures/web-projection.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { HTMLButtonElement as DomButton } from 'happy-dom';
import { act } from 'react';
import { renderBoard } from './web-board-harness.fixture.js';
import { WEB_TRANSPORT_VERSION, type WebAgentAvailability } from '../../../../src/interfaces/web/transport.js';
import { makeCard, makeProjection } from '../../../fixtures/board-projection.js';
import { missionId } from '../../../../src/domain/mission.js';

const action = { command: 'review', enabled: true, reason: null, targetLane: 'review' } as const;
const commandResult = () => ({ kind: 'command-result' as const, transportVersion: WEB_TRANSPORT_VERSION, status: 'completed', value: null, error: null, durableEvidence: [] });
function snapshot() {
  return webProjection.snapshot(makeProjection({ active: [makeCard({ id: missionId('task-2436-interaction'), status: 'active', lane: 'active', commands: [action] })] }));
}
function payload(calls: readonly RequestInit[]) { return JSON.parse(String(calls[0].body)); }
function isSameNode(actual: unknown, expected: unknown) { return actual === expected; }

function familyBoard(kind = 'active:execute', enabled = true) {
  const board = snapshot();
  const card = board.stages.flatMap(stage => stage.cards)[0];
  const action = { ...card.actions[0], kind, state: enabled ? 'enabled' : 'unavailable' } as typeof card.actions[number];
  const agentAvailability: WebAgentAvailability[] = [
      { family: 'codex', available: true, blockedFor: { kind: 'finite' as const, ms: 0 }, reason: null },
      { family: 'custom', available: true, blockedFor: { kind: 'finite' as const, ms: 0 }, reason: null },
      { family: 'claude', available: false, blockedFor: { kind: 'indefinite' as const }, reason: 'usage blocked' },
    ];
  return { ...board, stages: board.stages.map(stage => ({ ...stage, cards: stage.cards.map(card => ({ ...card, actions: [action] })) })),
    agentAvailability };
}

for (const kind of ['draft:create', 'active:execute', 'review:submit']) {
  for (const pointerType of ['mouse', 'touch']) {
    test(`agent menu holds ${kind} with ${pointerType}, suppresses release and selects one explicit family`, async (t) => {
      const page = await renderBoard({ board: familyBoard(kind) });
      t.mock.timers.enable({ apis: ['setTimeout'] });
      try {
        const button = page.mount.querySelector<DomButton>(`button[data-action-kind="${kind}"]`)!;
        await act(async () => { button.dispatchEvent(new page.window.PointerEvent('pointerdown', { bubbles: true, pointerType, isPrimary: true, button: 0, pointerId: 1 })); t.mock.timers.tick(450); });
        const menu = page.window.document.querySelector('[role="menu"]')!;
        assert.ok(menu);
        await act(async () => { button.dispatchEvent(new page.window.PointerEvent('pointerup', { bubbles: true })); button.click(); });
        assert.equal(page.calls.length, 0);
        const items = [...menu.querySelectorAll<DomButton>('button')];
        assert.equal(items[2].disabled, true);
        await act(async () => { items[2].click(); });
        assert.equal(page.calls.length, 0);
        await act(async () => { items[1].click(); });
        assert.equal(page.calls.length, 1);
        assert.equal(payload(page.calls).kind, kind);
        assert.equal(payload(page.calls).agent, 'custom');
        assert.equal(payload(page.calls).missionId, 'task-2436-interaction');
        assert.equal(page.window.document.querySelector('[role="menu"]') === null, true);
      } finally { t.mock.timers.reset(); await page.close(); }
    });
  }
}

test('agent menu keyboard navigation and Escape restore action focus without a command', async () => {
  const page = await renderBoard({ board: familyBoard() });
  try {
    const button = page.mount.querySelector<DomButton>('button[data-action-kind="active:execute"]')!;
    await act(async () => { button.focus(); button.dispatchEvent(new page.window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })); });
    const items = [...page.window.document.querySelectorAll<DomButton>('[role="menuitem"]')];
    assert.equal(isSameNode(page.window.document.activeElement, items[0]), true);
    await act(async () => { items[0].dispatchEvent(new page.window.KeyboardEvent('keydown', { key: 'End', bubbles: true })); });
    assert.equal(isSameNode(page.window.document.activeElement, items[1]), true);
    await act(async () => { items[1].dispatchEvent(new page.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
    assert.equal(isSameNode(page.window.document.activeElement, button), true);
    assert.equal(page.calls.length, 0);
    assert.equal(page.window.document.querySelector('[role="menu"]') === null, true);
    await act(async () => { button.dispatchEvent(new page.window.KeyboardEvent('keydown', { key: 'F10', shiftKey: true, bubbles: true })); });
    await act(async () => { page.window.document.querySelectorAll<DomButton>('[role="menuitem"]')[1].click(); });
    assert.equal(payload(page.calls).agent, 'custom');
  } finally { await page.close(); }
});

test('implementation menu shows each route’s availability and dispatches the exact available route (px-0097.06, px-0097.11)', async () => {
  const board = familyBoard();
  const codex = board.agentAvailability[0];
  const page = await renderBoard({ board: { ...board, agentAvailability: [{
    ...codex, implementationRoutes: [
      { ...codex, route: { model: 'one', provider: 'openai' }, available: false, blockedFor: { kind: 'indefinite' }, reason: 'usage blocked' },
      { ...codex, route: { model: 'vendor/two', provider: 'openai' } },
    ],
  }] } });
  try {
    const button = page.mount.querySelector<DomButton>('button[data-action-kind="active:execute"]')!;
    await act(async () => { button.dispatchEvent(new page.window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })); });
    const menu = page.window.document.querySelector('[aria-label="Choose implementer"]')!;
    const items = [...menu.querySelectorAll<DomButton>('[role="menuitem"]')];
    assert.match(items[1].textContent, /codex:openai\/one — usage blocked/);
    assert.equal(items[1].disabled, true);
    assert.match(items[2].textContent, /codex:openai\/vendor\/two — available/);
    assert.equal(items[2].disabled, false);
    await act(async () => { items[1].click(); });
    assert.equal(page.calls.length, 0);
    await act(async () => { items[2].click(); });
    assert.equal(page.calls.length, 1);
    assert.equal(payload(page.calls).agent, 'codex:openai/vendor/two');
  } finally { await page.close(); }
});

test('agent menu cancels leaving, pointer cancellation and movement; short click retains default', async (t) => {
  const page = await renderBoard({ board: familyBoard() });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const button = page.mount.querySelector<DomButton>('button[data-action-kind="active:execute"]')!;
    for (const type of ['pointerout', 'pointercancel', 'pointermove']) {
      await act(async () => {
        button.dispatchEvent(new page.window.PointerEvent('pointerdown', { bubbles: true, isPrimary: true, button: 0 }));
        button.dispatchEvent(new page.window.PointerEvent(type, { bubbles: true, clientX: 30 }));
        t.mock.timers.tick(450); button.click();
      });
      assert.equal(page.window.document.querySelector('[role="menu"]') === null, true);
      assert.equal(page.calls.length, 0);
    }
    await act(async () => {
      button.dispatchEvent(new page.window.PointerEvent('pointerdown', { bubbles: true, isPrimary: true, button: 0 }));
      t.mock.timers.tick(100); button.dispatchEvent(new page.window.PointerEvent('pointerup', { bubbles: true })); button.click();
    });
    assert.equal(page.calls.length, 1);
    assert.equal(payload(page.calls).agent, undefined);
  } finally { t.mock.timers.reset(); await page.close(); }
});

test('agent menu dismisses outside and cannot bypass unavailable or pending action protection', async () => {
  let release!: (response: Response) => void;
  const page = await renderBoard({ board: familyBoard(), respond: () => new Promise(resolve => { release = resolve; }) });
  try {
    const button = page.mount.querySelector<DomButton>('button[data-action-kind="active:execute"]')!;
    await act(async () => { button.dispatchEvent(new page.window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })); });
    await act(async () => { page.window.document.body.dispatchEvent(new page.window.PointerEvent('pointerdown', { bubbles: true })); });
    assert.equal(page.window.document.querySelector('[role="menu"]') === null, true);
    assert.equal(page.calls.length, 0);
    await page.rerender(familyBoard('active:execute', false));
    await act(async () => { button.dispatchEvent(new page.window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })); });
    assert.equal(page.window.document.querySelector('[role="menu"]') === null, true);
    await page.rerender(familyBoard());
    await act(async () => { button.click(); });
    await act(async () => { button.dispatchEvent(new page.window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })); });
    assert.equal(page.window.document.querySelector('[role="menu"]') === null, true);
    assert.equal(page.calls.length, 1);
    await act(async () => { release(new Response(JSON.stringify(commandResult()))); });
  } finally { await page.close(); }
});

test('timed Claude block shows its reason and countdown on board and picker through expiry (px-0026)', async () => {
  const board = familyBoard();
  const reason = 'parsed: Claude 5-hour limit';
  board.agentAvailability[2] = { family: 'claude', available: false, blockedFor: { kind: 'finite', ms: 90_000 }, reason };
  const page = await renderBoard({ board });
  try {
    const button = page.mount.querySelector<DomButton>('button[data-action-kind="active:execute"]')!;
    await act(async () => { button.dispatchEvent(new page.window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })); });
    const claude = () => [...page.window.document.querySelectorAll<DomButton>('[role="menuitem"]')].find(item => item.textContent.includes('claude'))!;
    assert.equal(claude().disabled, true);
    assert.match(claude().textContent, /claude \(family-wide\)/);
    assert.match(claude().textContent, /parsed: Claude 5-hour limit · 1m 30s/);
    assert.equal(page.window.document.querySelector('button[aria-label^="Clear runtime block"]'), null);
    assert.ok(page.mount.querySelector(`[title="${reason}"]`));
    assert.match(page.mount.textContent, /blocked · 1m 30s/);
    await page.rerender({ ...board, agentAvailability: board.agentAvailability.map(metric => metric.family === 'claude'
      ? { ...metric, available: true, blockedFor: { kind: 'finite', ms: 0 }, reason: null } : metric) });
    assert.equal(claude().disabled, false);
    assert.match(claude().textContent, /claude — available/);
    assert.doesNotMatch(claude().textContent, /limit|1m 30s/);
    assert.equal(page.mount.querySelector(`[title="${reason}"]`), null);
    assert.doesNotMatch(page.mount.textContent, /blocked · 1m 30s/);
    assert.equal(page.calls.length, 0);
  } finally { await page.close(); }
});

test('picker confirms the selected route, refreshes, and retains other effective blocks (px-0097.04)', async () => {
  const board = familyBoard();
  const route = { provider: 'openai', model: 'models/fixture' };
  const localRoute = { provider: 'local', model: 'fixture' };
  const availableCodex = board.agentAvailability[0];
  board.agentAvailability[0] = { ...availableCodex, available: false, blockedFor: { kind: 'finite', ms: 90_000 },
    blockRoute: route, runtimeBlocked: true, reason: 'overloaded' };
  board.agentAvailability[1] = { family: 'custom', available: false, blockedFor: { kind: 'indefinite' },
    blockRoute: localRoute, reason: 'local override' };
  board.agentAvailability[2] = { ...board.agentAvailability[2], runtimeBlocked: true };
  let refreshed = 0;
  const page = await renderBoard({ board, refresh: async () => { refreshed++; } });
  try {
    const action = page.mount.querySelector<DomButton>('button[data-action-kind="active:execute"]')!;
    await act(async () => { action.dispatchEvent(new page.window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })); });
    const menu = page.window.document.querySelector('[role="menu"]')!;
    const routeLabel = 'codex (openai/models/fixture)';
    const clearRoute = () => menu.querySelector<DomButton>(`[aria-label="Clear runtime block for ${routeLabel}"]`);
    const clearFamily = () => menu.querySelector<DomButton>('[aria-label="Clear runtime block for claude (family-wide)"]');
    assert.ok([...menu.querySelectorAll<DomButton>('button')].find(button => button.textContent.includes('overloaded'))?.disabled);
    assert.match(menu.textContent, /codex \(openai\/models\/fixture\) — overloaded · 1m 30s/);
    assert.match(menu.textContent, /claude \(family-wide\) — usage blocked · indefinite/);
    assert.match(menu.textContent, /custom \(local\/fixture\) — local override · indefinite/);
    assert.equal(menu.querySelector('[aria-label="Clear runtime block for custom (local/fixture)"]'), null);
    assert.ok(clearFamily());

    window.confirm = message => {
      assert.equal(message, `Clear the local runtime block for ${routeLabel}?`);
      return false;
    };
    await act(async () => { clearRoute()!.click(); });
    assert.equal(page.calls.length, 0);
    window.confirm = () => true;
    await act(async () => { clearRoute()!.click(); });
    assert.deepEqual(payload(page.calls), { confirm: true, family: 'codex', route });
    assert.equal(refreshed, 1);
    assert.ok(clearRoute());

    await page.rerender({ ...board, agentAvailability: [availableCodex, ...board.agentAvailability.slice(1)] });
    assert.ok(menu.isConnected);
    assert.match(menu.textContent, /codex — available/);
    assert.equal(clearRoute(), null);
    assert.ok(clearFamily());
    await act(async () => { clearFamily()!.click(); });
    assert.deepEqual(JSON.parse(String(page.calls[1].body)), { confirm: true, family: 'claude' });
    assert.equal(refreshed, 2);
  } finally { await page.close(); }
});
