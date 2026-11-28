/**
 * Disposable built-CLI probe for TASK-2872.03.
 * Run after `npm run build` with:
 * node --import tsx --test test/fixtures/legacy-review-routing-manual.ts
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { openRepairFixture } from '../lib/integration-repair-fixture.js';

const entry = path.resolve('build/px.mjs');

test('built status and review ignore legacy repair assessment and use current facts', { timeout: 60_000 }, async t => {
  assert.ok(fs.existsSync(entry), 'run npm run build before the manual probe');
  const fixture = await openRepairFixture({
    slug: 'task-legacy-review-route',
    gateCommand: 'true',
    state: 'undecided-review',
  });
  t.after(() => fixture.close());

  await fixture.database.execute(
    `UPDATE mission_review_rounds
     SET integration_repair_assessment = ?
     WHERE mission_id = ? AND position = 0`,
    [JSON.stringify({
      assessedAt: '2026-11-27T10:00:00.000Z',
      approvedRevision: fixture.approvedRevision,
      candidateRevision: 'legacy-repair-candidate',
      failedGate: 'unit',
      outcome: 'pending',
    }), fixture.slug],
  );

  const environment = {
    ...process.env,
    FORCE_COLOR: '0',
    NO_COLOR: '1',
    PARALLIX_NO_TUI: '1',
    PARALLIX_TEST_NO_FORGEJO: '1',
  };
  const px = (...args: string[]) => spawnSync(process.execPath, [entry, ...args], {
    cwd: fixture.worktree,
    env: environment,
    encoding: 'utf8',
    timeout: 45_000,
    maxBuffer: 4 * 1024 * 1024,
  });

  const status = px('status', fixture.slug, '--json');
  assert.equal(status.status, 0, status.stderr);
  const statusText = `${status.stdout}${status.stderr}`;
  assert.doesNotMatch(statusText, /integrationRepairAssessment|approval retention|repair certification/i);
  const recorded = JSON.parse(status.stdout) as { missionStatus: string; review?: { phase?: string } };
  assert.equal(recorded.missionStatus, 'review');

  const reviewStatus = px('review', fixture.slug, '--status');
  assert.equal(reviewStatus.status, 0, reviewStatus.stderr);
  const reviewStatusText = `${reviewStatus.stdout}${reviewStatus.stderr}`;
  assert.doesNotMatch(reviewStatusText, /integrationRepairAssessment|approval retention|repair certification/i);

  const reviewDryRun = px('review', fixture.slug, '--dry-run');
  assert.equal(reviewDryRun.status, 0, `${reviewDryRun.stdout}${reviewDryRun.stderr}`);
  const dryRunText = `${reviewDryRun.stdout}${reviewDryRun.stderr}`;
  assert.doesNotMatch(dryRunText, /integrationRepairAssessment|approval retention|repair certification/i);
  assert.match(dryRunText, /^Mode: review\./m, 'current undecided review facts route to the reviewer');
  assert.doesNotMatch(dryRunText, /^Mode: implementer\.|repair pending/im);

  t.diagnostic(JSON.stringify({
    status: `px status ${fixture.slug} --json`,
    reviewStatus: `px review ${fixture.slug} --status`,
    reviewRoute: `px review ${fixture.slug} --dry-run`,
    lane: recorded.missionStatus,
    legacyStateOmitted: true,
    currentRoute: dryRunText.split('\n').filter(line => /^Mode:|review round|selected reviewer/i.test(line)).slice(0, 8),
  }));
});
