import { missionId as fixtureMissionId } from '../../../../src/domain/mission.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { ConcreteGitReadAdapter } from '../../../../src/adapters/backlog/concrete-git-read-adapter.js';
import { ConcreteReviewReadAdapter } from '../../../../src/adapters/backlog/concrete-review-read-adapter.js';
import { repositoryId } from '../../../../src/domain/repository.js';
import { mkdtemp as registeredMkdtemp } from '../../../helpers/temp-dir.js';

// SC11 — Git and review read adapters keep explicit and absent-state
// semantics. Mission lookup follows persisted state, not Markdown.

// ---------------------------------------------------------------------------
// SC11 — Repository-wins tests
// ---------------------------------------------------------------------------

test('SC11: ConcreteGitReadAdapter reads from Git config (repository authority)', async () => {
  const tmp = registeredMkdtemp('px-git-wins-');
  try {
    const adapter = new ConcreteGitReadAdapter({
      rootDir: tmp,
      repositoryId: repositoryId('explicit-repo'),
    });

    // When repositoryId is explicitly provided, it wins over Git config
    const repoId = await adapter.loadRepositoryId();
    assert.strictEqual(repoId, 'explicit-repo', 'Explicit repositoryId wins');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('SC11: ConcreteReviewReadAdapter returns null when no review state exists (repository authority)', async () => {
  const tmp = registeredMkdtemp('px-review-wins-');
  try {
    const adapter = new ConcreteReviewReadAdapter({
      missionStore: null,
    });

    const review = await adapter.loadReview(fixtureMissionId('task-999'));
    assert.strictEqual(review, null, 'Review is null when no review state exists');

    const approval = await adapter.loadReviewApproval(fixtureMissionId('task-999'));
    assert.strictEqual(approval, null, 'Approval is null when no review state exists');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

