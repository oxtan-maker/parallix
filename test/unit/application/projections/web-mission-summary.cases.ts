import { webProjection } from '../../../fixtures/web-projection.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';

import { composeBoardProjection } from '../../../../src/composition/board-projection.js';
import { repositoryId } from '../../../../src/domain/repository.js';
import { mkdtemp as registeredMkdtemp } from '../../../helpers/temp-dir.js';
import { emptyBoardRepositories } from '../../../helpers/empty-board-repositories.js';

const repo = repositoryId('parallix');

/**
 * Build the WebBoardSnapshot for a single uningested Backlog input, read
 * through the production composition (px-0088.06): with no persisted Mission
 * store, the board's catalog contributes exactly the Backlog inputs and the
 * title travels the same read the live board serves.
 */
async function webTitleFor(titleFrontmatter: string): Promise<string | null> {
  const tmp = registeredMkdtemp('px-2526-');
  try {
    const tasksDir = path.join(tmp, 'backlog', 'tasks');
    fs.mkdirSync(tasksDir, { recursive: true });
    fs.writeFileSync(
      path.join(tasksDir, 'task-2526 - summary input.md'),
      [
        '---',
        `id: TASK-2526`,
        titleFrontmatter,
        'status: backlog',
        'assignee: [custom]',
        'labels: [user_value]',
        '---',
        '',
        '## Description',
        '',
        'body',
        '',
      ].join('\n'),
      'utf8',
    );

    const { builder } = composeBoardProjection({
      rootDir: tmp,
      missionStore: null,
      repositoryId: repo,
      ...emptyBoardRepositories(),
      knownAgentFamilies: [],
      launcherProbe: () => ({ available: true, detail: null }),
      readAgentConfig: () => null,
      detectRunningSessions: () => null,
      gitFn: () => ({ status: 0, stdout: '', stderr: '' }),
      gateEvidence: {
        async readDeclaredGates() { return { checkout: { kind: 'absent' as const }, gates: [] }; },
        async readIntegrationGates() { return { checkout: { kind: 'absent' as const }, configured: [], gates: [], running: null, receipt: null }; },
      },
    });

    const projection = await builder.build();
    const snapshot = webProjection.snapshot(projection);
    const card2526 = snapshot.stages
      .flatMap((stage) => stage.cards)
      .find((c) => c.id === 'task-2526');
    return card2526?.title ?? null;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

test('web mission summary renders folded YAML description text', async () => {
  const foldedTitle = 'title: >-\n  Web does not display a good summary of a mission';
  const title = await webTitleFor(foldedTitle);
  assert.notEqual(title, '>-', 'folded scalar must not leak the YAML marker');
  assert.equal(title, 'Web does not display a good summary of a mission');
});

test('web mission summary preserves an ordinary single-line description', async () => {
  const title = await webTitleFor('title: Split mission importer parsing');
  assert.equal(title, 'Split mission importer parsing');
});
