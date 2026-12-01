/**
 * SC1/SC2/SC5/SC7 — LaneColumn and MissionCard render semantics.
 *
 * Rendering goes through Ink's `renderToString`, and every assertion is on
 * rendered text content rather than a snapshot. Components are loaded with a
 * dynamic import() because ink 6 is ESM-only with top-level await and cannot be
 * statically required from the CommonJS test runner.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  ALL_LANES,
  makeCard,
  makeCards,
  makeFullCard,
  makeJevReviewCard,
  makeStage,
} from '../../../fixtures/board-projection.js';
import React from 'react';
import { renderToString } from 'ink';
import { LaneColumn } from '../../../../src/interfaces/tui/lane-column.js';
import { MissionCard } from '../../../../src/interfaces/tui/mission-card.js';

/** A title well past the 80-character mark used by the truncation criterion. */
const LONG_TITLE = `Wave two lane columns and mission cards with a deliberately very long title `
  + `that runs past eighty characters so truncation has something to cut`;

async function renderLaneColumn(props: import('react').ComponentProps<typeof import('../../../../src/interfaces/tui/lane-column.js').LaneColumn>): Promise<string> {
  return renderToString(React.createElement(LaneColumn, props), { columns: 40 });
}

async function renderMissionCard(props: import('react').ComponentProps<typeof import('../../../../src/interfaces/tui/mission-card.js').MissionCard>): Promise<string> {
  return renderToString(React.createElement(MissionCard, props), { columns: 80 });
}

describe('LaneColumn renders one BoardStage', () => {
  it('renders lane header with WIP count from the projection', async () => {
    const output = await renderLaneColumn({
      stage: makeStage('active', [makeCard()]),
      count: 3,
    });

    assert.ok(output.includes('ACTIVE'), `Lane header must name the lane. Got: ${output}`);
    assert.ok(output.includes('ACTIVE 3'), `Lane header must show the wipCounts value. Got: ${output}`);
  });

  it('renders an explicit empty-lane message naming the lane', async () => {
    for (const lane of ALL_LANES) {
      const output = await renderLaneColumn({ stage: makeStage(lane), count: 0 });
      assert.ok(
        output.includes(`nothing in ${lane}`),
        `Empty ${lane} lane must render a message naming the lane. Got: ${output}`,
      );
    }
  });

  it('renders every lane header for all six lanes', async () => {
    const expected = ['BACKLOG', 'REFINED', 'ACTIVE', 'REVIEW', 'INTEGRATION', 'DONE'];
    for (const [index, lane] of ALL_LANES.entries()) {
      const output = await renderLaneColumn({ stage: makeStage(lane), count: index });
      assert.ok(
        output.includes(`${expected[index]} ${index}`),
        `Lane ${lane} must render header "${expected[index]} ${index}". Got: ${output}`,
      );
    }
  });

  it('renders one card row per card in the stage', async () => {
    const output = await renderLaneColumn({
      stage: makeStage('active', makeCards(3, 'active')),
      count: 3,
    });

    for (const slug of ['task-0001', 'task-0002', 'task-0003']) {
      assert.ok(output.includes(slug), `Lane must render card ${slug}. Got: ${output}`);
    }
    assert.ok(
      !output.includes('nothing in active'),
      `A populated lane must not render the empty message. Got: ${output}`,
    );
  });

  it('renders a "+N more" indicator for a lane with more cards than fit', async () => {
    const output = await renderLaneColumn({
      stage: makeStage('backlog', makeCards(12, 'backlog')),
      count: 12,
    });

    assert.ok(output.includes('+4 more'), `12 cards with 8 visible must show "+4 more". Got: ${output}`);
    assert.ok(output.includes('task-0008'), `The 8th card must still render. Got: ${output}`);
    assert.ok(!output.includes('task-0009'), `The 9th card must be folded into the indicator. Got: ${output}`);
  });

  it('renders no overflow indicator when every card fits', async () => {
    const output = await renderLaneColumn({
      stage: makeStage('backlog', makeCards(8, 'backlog')),
      count: 8,
    });

    assert.ok(!output.includes('more'), `8 cards with 8 visible must not overflow. Got: ${output}`);
  });
});

describe('MissionCard renders projection facts', () => {
  it('renders the projection-owned human review reason (TASK-2859.15)', async () => {
    const detail = 'Human review is due because agent review approved the current change.';
    const output = await renderMissionCard({ card: makeFullCard({
      humanReviewDue: { reason: 'agent-review-approved', detail },
    }), width: 80 });
    assert.match(output, /Human review is due because agent review approved the current change\./);
  });

  it('renders bounded shared review progress with fallback reason and next action (PX-0046.06)', async () => {
    const card = makeFullCard({ reviewApproved: false, reviewRound: 4, reviewPhase: 'reviewing',
      reviewProgress: {
        round: 4, revision: 'abcdef1234567890', mode: 'one-independent', selected: ['claude'], independentAvailable: 1,
        requiredApprovals: 1, unavailable: [{ family: 'custom', reason: 'launcher unavailable' }],
        degradedReason: 'only one independent reviewer is available',
        reviewers: [{ reviewer: 'claude', reviewerLabel: '1/1 claude', runId: null, runLabel: 'review-r4-1-claude', state: 'waiting', outcome: null, status: null, blocker: null }],
        blockers: [], nextAction: 'Run px review task-1234 to resume 1 outstanding reviewer.',
      },
    } as never);
    const output = await renderMissionCard({ card, width: 60 });
    assert.match(output, /R4 · 1\/1 approval · independent 1/);
    assert.match(output, /1\/1 claude · waiting/);
    assert.match(output, /only one independent reviewer is available/);
    assert.match(output, /px review task-1234/);
    assert.doesNotMatch(output, /--continue/);
    assert.ok(output.split('\n').every(line => line.length <= 80), output);
  });

  it('shows Jev and the reviewer it replaces on a narrow review card (PX-0078.01 F20)', async () => {
    const output = await renderMissionCard({ card: makeJevReviewCard(), width: 32 });
    assert.match(output, /Jev · replaces vibe/);
    assert.match(output, /claude/);
    assert.doesNotMatch(output, /2\/2 vibe/);
  });

  it('renders every fact of a fully populated card', async () => {
    const output = await renderMissionCard({ card: makeFullCard(), width: 60 });

    assert.ok(output.includes('task-1234'), `Card must render the slug. Got: ${output}`);
    assert.ok(output.includes('Full card title'), `Card must render the title. Got: ${output}`);
    assert.ok(output.includes('custom'), `Card must render the agent. Got: ${output}`);
    assert.ok(output.includes('CP-2'), `Card must render the checkpoint (without .md suffix). Got: ${output}`);
    assert.ok(output.includes('\u2713'), `Card must render the gate check mark. Got: ${output}`);
    assert.ok(output.includes('run the verification gate'), `Card must render the next step. Got: ${output}`);
    assert.ok(output.includes('PR #42'), `Card must render the pull-request number. Got: ${output}`);
    assert.ok(output.includes('review approved'), `Card must indicate review approval. Got: ${output}`);
    assert.ok(output.includes('waiting on upstream fix'), `Card must render the blocking reason. Got: ${output}`);
  });

  it('renders "unavailable" for every absent projection fact', async () => {
    const output = await renderMissionCard({
      card: makeCard({ title: '', gate: 'unavailable' }),
      width: 60,
    });

    assert.ok(output.includes('task-9999'), `Card must still render the slug. Got: ${output}`);
    assert.ok(output.includes('unavailable'), `Absent checkpoint must render "unavailable". Got: ${output}`);
    assert.ok(output.includes('\u00b7'), `Unobserved gate must render the "gate · unavailable" treatment. Got: ${output}`);
    assert.ok(output.includes('next: unavailable'), `Absent next step must render "unavailable". Got: ${output}`);
    assert.ok(output.includes('PR unavailable'), `Absent pull request must render "unavailable". Got: ${output}`);

    const lines = output.split('\n');
    assert.ok(
      lines.some((line) => line.includes('task-9999') && line.includes('unavailable')),
      `Absent agent must render "unavailable" beside the slug. Got: ${output}`,
    );
    assert.ok(
      lines.some((line) => line.trim() === 'unavailable'),
      `An absent title must render "unavailable" on its own line. Got: ${output}`,
    );
  });

  it('renders the projection gate value rather than deriving one', async () => {
    for (const [gate, expected] of [
      ['passed', '\u2713'],
      ['failed', '\u2717 FAIL'],
      ['running', 'gate · running'],
      ['stale', 'gate · stale'],
      ['not-run', 'gate · not run'],
      ['unconfigured', 'gate · none configured'],
      ['unavailable', 'gate · unavailable'],
    ] as const) {
      const output = await renderMissionCard({ card: makeCard({ gate }), width: 60 });
      assert.ok(output.includes(expected), `Gate "${gate}" must render "${expected}". Got: ${output}`);
    }
  });

  it('renders "review pending" when the projection reports no approval', async () => {
    const output = await renderMissionCard({
      card: makeFullCard({ reviewApproved: false }),
      width: 60,
    });

    assert.ok(output.includes('review pending'), `Unapproved review must render "review pending". Got: ${output}`);
    assert.ok(!output.includes('review approved'), `Unapproved review must not claim approval. Got: ${output}`);
  });

  it('omits the blocking flag when the projection reports no blocker', async () => {
    const output = await renderMissionCard({
      card: makeFullCard({ blockingReason: null }),
      width: 60,
    });

    assert.ok(!output.includes('▲'), `An unblocked card must not render the red flag. Got: ${output}`);
  });

  it('renders a dated provider-observation failure on its own card (px-0027 F2)', async () => {
    const failing = await renderMissionCard({
      card: makeFullCard({ blockingReason: null, execution: { observedAt: '2026-11-02T10:00:00Z', limitations: ['probe unavailable'], invocations: [] } }),
      width: 90,
    });
    assert.match(failing.replace(/\s+/g, ' '), /probe unavailable \(provider observation 2026-11-02T10:00:00Z\)/);
    const narrow = await renderMissionCard({
      card: makeFullCard({ blockingReason: null, execution: { observedAt: '2026-11-02T10:00:00.000Z', limitations: ['execute-codex-a1-mvz8e7jh: provider process probe unavailable'], invocations: [] } }),
    });
    const flat = narrow.replace(/\s+/g, ' ');
    assert.ok(flat.includes('provider process probe unavailable') && flat.includes('2026-11-02T10:00:00.000Z'), `The full reason and date wrap at the default card width. Got: ${narrow}`);
    const healthy = await renderMissionCard({
      card: makeFullCard({ blockingReason: null, execution: { observedAt: '2026-11-02T10:00:00Z', limitations: [], invocations: [] } }),
      width: 90,
    });
    assert.ok(!healthy.includes('provider observation'), `A healthy observation renders no diagnostic. Got: ${healthy}`);
  });
});

describe('long titles truncate inside the card area', () => {
  it('truncates a title longer than 80 characters instead of rendering it verbatim', async () => {
    assert.ok(LONG_TITLE.length > 80, 'The fixture title must exceed 80 characters');

    const output = await renderMissionCard({
      card: makeCard({ title: LONG_TITLE }),
      width: 40,
    });

    assert.ok(
      !output.includes(LONG_TITLE),
      `The full 80+ character title must not appear verbatim. Got: ${output}`,
    );
    assert.ok(output.includes('…'), `A truncated title must be marked with an ellipsis. Got: ${output}`);
    assert.ok(
      output.includes('Wave two lane columns'),
      `The leading part of the title must survive truncation. Got: ${output}`,
    );
    for (const line of output.split('\n')) {
      assert.ok(line.length <= 40, `No card line may exceed the card width. Got line: "${line}"`);
    }
  });

  it('truncates a long title inside a lane column without breaking the column', async () => {
    const output = await renderLaneColumn({
      stage: makeStage('active', [makeCard({ title: LONG_TITLE })]),
      count: 1,
      width: 26,
    });

    assert.ok(!output.includes(LONG_TITLE), `Lane column must truncate the long title. Got: ${output}`);
    assert.ok(output.includes('…'), `Truncation inside a lane must be marked. Got: ${output}`);
    assert.ok(output.includes('ACTIVE 1'), `The lane header must still render. Got: ${output}`);
  });

  it('truncates a long next-step line to the card width', async () => {
    const output = await renderMissionCard({
      card: makeCard({ nextActionText: LONG_TITLE }),
      width: 30,
    });

    assert.ok(!output.includes(LONG_TITLE), `A long next step must be truncated. Got: ${output}`);
    assert.ok(output.includes('next: Wave two'), `The next-step prefix must survive. Got: ${output}`);
  });

  it('truncate() cuts to the requested width and marks the cut', async () => {
    const { truncate } = await import('../../../../src/interfaces/tui/mission-card.js');

    assert.equal(truncate('short', 10), 'short');
    assert.equal(truncate('exactly-10', 10), 'exactly-10');
    assert.equal(truncate('elevenchars', 10), 'elevencha…');
    assert.equal(truncate('anything', 1), '…');
    assert.equal(truncate('anything', 0), '');
  });
});

describe('the board renders lane overflow through the full shell', () => {
  it('shows a "+N more" indicator for a 12-card lane in the stacked layout', async () => {
    const ink = await import('ink');
    const React = await import('react');
    const { makeProjection } = await import('../../../fixtures/board-projection.js');
    const { BoardShell } = await import('../../../../src/interfaces/tui/shell.js');

    const projection = makeProjection({ backlog: makeCards(12, 'backlog') });
    const output = ink.renderToString(
      React.createElement(BoardShell, { projection, columns: 60, rows: 80 }),
      { columns: 60 },
    );

    assert.ok(output.includes('BACKLOG 12'), `The lane header must report all 12 cards. Got: ${output}`);
    assert.ok(/\+\d+ more/.test(output), `A 12-card lane must show a "+N more" indicator. Got: ${output}`);
    assert.ok(output.includes('task-0001'), `The first card must still render. Got: ${output}`);
    assert.ok(!output.includes('task-0012'), `The 12th card must be folded into the indicator. Got: ${output}`);
  });

  it('keeps a 12-card lane inside the wide six-column layout', async () => {
    const ink = await import('ink');
    const React = await import('react');
    const { makeProjection } = await import('../../../fixtures/board-projection.js');
    const { BoardLayout } = await import('../../../../src/interfaces/tui/board-layout.js');

    const projection = makeProjection({ backlog: makeCards(12, 'backlog') });
    const output = ink.renderToString(
      React.createElement(BoardLayout, { projection, columns: 120, rows: 40 }),
      { columns: 120 },
    );

    assert.ok(/\+\d+ more/.test(output), `A 12-card lane must overflow rather than grow. Got: ${output}`);
    for (const line of output.split('\n')) {
      assert.ok(line.length <= 120, `No board line may exceed the terminal width. Got line: "${line}"`);
    }
  });
});

describe('SC6: TUI components stay pure over the projection', () => {
  const forbidden = [
    'node:fs', 'node:child_process', 'node:os', 'node:net',
    'simple-git', 'sqlite', 'better-sqlite3',
    '../../adapters/', '../../workflow/',
  ];

  it('no lane, card, or layout module imports fs, subprocess, git, sqlite, or an adapter', () => {
    const tuiDir = path.join(process.cwd(), 'src', 'interfaces', 'tui');
    const componentFiles = ['lane-column.tsx', 'mission-card.tsx', 'board-layout.tsx', 'shell.tsx'];
    const violations: string[] = [];

    for (const file of componentFiles) {
      const source = fs.readFileSync(path.join(tuiDir, file), 'utf8');
      for (const line of source.split('\n')) {
        const match = /(?:from\s+|import\s*\(\s*)['"]([^'"]+)['"]/.exec(line);
        if (!match) { continue; }
        const specifier = match[1] ?? '';
        if (forbidden.some((banned) => specifier.includes(banned))) {
          violations.push(`${file}: ${line.trim()}`);
        }
      }
    }

    assert.deepEqual(violations, [], `TUI components must stay pure over the projection. Violations:\n${violations.join('\n')}`);
  });
});
