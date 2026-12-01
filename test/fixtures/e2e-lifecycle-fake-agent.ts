import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createMissionAuthority } from '../../src/composition/mission-authority.js';
import { checkpointEvidenceReferences } from '../../src/composition/mission-services.js';
import { MissionAuthoringService } from '../../src/application/mission-authoring-service.js';
import { MissionBriefService } from '../../src/application/mission-brief-service.js';
import { MissionCheckpointService } from '../../src/application/mission-checkpoint-service.js';
import { SqliteOperationalHistoryRepository } from '../../src/adapters/sqlite/operational-history-repository.js';
import { missionId } from '../../src/domain/mission.js';
import { currentReviewRound } from '../../src/domain/review.js';
import { recordApproval } from '../../src/adapters/review/review-round.js';
import { reviewerResultAttribution } from '../../src/adapters/review/reviewer-result-attribution.js';
import type { RepositoryId } from '../../src/domain/repository.js';

/** Rebase observations from an in-process fixture worker must join to its retained operation. */
export function retainLifecycleFixtureOperation(repositoryId: RepositoryId, stateHome: string | undefined, slug: string | null, operationId: string) {
  if (slug === null || !stateHome) { return; }
  const databasePath = path.join(stateHome, 'parallix.db');
  if (!fs.existsSync(databasePath)) { return; }
  const at = new Date().toISOString();
  const database = new DatabaseSync(databasePath);
  try {
    database.prepare('INSERT OR IGNORE INTO workflow_operations (id, repository_id, mission_id, request_key, generation, phase, record_json) VALUES (?, ?, ?, ?, 1, ?, ?)')
      .run(operationId, repositoryId, slug, operationId, 'completed', JSON.stringify({
        id: operationId, repositoryId, missionId: slug, requestKey: operationId,
        command: 'review:submit', phase: 'completed', generation: 1, providerStarted: false,
        agent: null, reviewer: null, owner: null, originalStatus: 'review', previousAssignee: null,
        createdAt: at, updatedAt: at, reason: null,
      }));
  } finally { database.close(); }
}

function value(prompt: string, expression: RegExp): string | null {
  return prompt.match(expression)?.[1]?.trim() ?? null;
}

function write(file: string, body: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
}

async function recordContract(slug: string, root: string): Promise<void> {
  const { store } = await createMissionAuthority(root);
  const id = missionId(slug);
  const loaded = await store.load(id);
  if (loaded.kind !== 'found') { throw new Error(`fake agent could not read ${slug}`); }
  const result = await new MissionAuthoringService(store).author({
    operationId: `fake-${slug}`, missionId: id, expectedVersion: loaded.version,
    capabilities: new Set(['mission:context']),
    brief: {
      goal: 'Exercise the real lifecycle with deterministic fake agent output',
      why: 'Protect the workflow surface from regression drift',
      scope: 'Run draft, active, review and integrate through the real CLI',
      outOfScope: ['Real model execution'],
    },
    gates: ['true'],
    criteria: ['The lifecycle reaches integration through the real CLI'],
    checkpoints: [
      { name: 'CP-1', description: 'Execute the fake deliverable' },
      { name: 'CP-2', description: 'Ready the mission for review' },
    ],
    predictedNelBucket: 'Small',
    classification: 'ai_sdlc',
  });
  if (result.status !== 'completed') { throw new Error(`fake contract failed: ${result.error?.message}`); }
}

async function recordReviewerApproval(slug: string, reviewer: string, root: string): Promise<void> {
  const { store } = await createMissionAuthority(root);
  let diagnostic = 'approval did not run';
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const loaded = await store.load(missionId(slug));
    if (loaded.kind !== 'found' || !loaded.mission.review) { throw new Error(`fake agent could not read review for ${slug}`); }
    const round = currentReviewRound(loaded.mission.review);
    const revision = String(round.reviewerPolicy?.revision ?? round.subject.revision);
    const approved = await recordApproval(slug, {
      comment: 'No blocking findings.',
      decidedAt: new Date().toISOString(),
      expectedVersion: Number(loaded.version),
      revision,
      result: reviewerResultAttribution(reviewer, { status: 0, sessionId: `ses_fake_${reviewer}_${round.number}` }),
    }, { missionStore: store });
    if (approved.outcome !== 'failed') { return; }
    diagnostic = approved.diagnostic;
    if (approved.kind !== 'stale-write') { break; }
    await new Promise(resolve => setImmediate(resolve));
  }
  throw new Error(`fake approval failed: ${diagnostic}`);
}

async function runFakeLifecycleAgent(prompt: string, worktree?: string) {
  const slug = value(prompt, /^(?:Mission s|S)lug:\s*((?:task-[a-z0-9-]+|px-\d+))/im)
    ?? value(prompt, /^Mission:\s*((?:task-[a-z0-9-]+|px-\d+))/im)
    ?? value(prompt, /^Mode: act-on-review\. Branch:\s*mission\/((?:task-[a-z0-9-]+|px-\d+))/im)
    ?? 'task-unknown';
  const root = worktree ?? process.cwd();
  const missionDir = value(prompt, /^Mission dir:\s*(.+)$/m) ?? path.join(root, 'missions', slug);
  if (/^Mode: draft\./m.test(prompt) || /Mission Slug:/m.test(prompt)) {
    write(path.join(missionDir, 'milestone-1.md'), '# Milestone 1\n');
    await recordContract(slug, root);
  }

  if (/^Mode: execute after lock\./m.test(prompt)) {
    write(path.join(root, 'deliverable.txt'), 'fake execute output\n');
    const { store, db } = await createMissionAuthority(root);
    const checkpoints = new MissionCheckpointService(store, { ...checkpointEvidenceReferences(), rootFor: () => root });
    const brief = new MissionBriefService(store, new SqliteOperationalHistoryRepository(db));
    for (const [name, criterion, evidence, next] of [['CP-1', 'The lifecycle reaches integration through the real CLI', 'deliverable.txt:1', 'Run review.'], ['CP-2', 'The lifecycle reaches integration through the real CLI', 'deliverable.txt:1', 'Approve the mission in review.']] as const) {
      let recorded: Awaited<ReturnType<typeof checkpoints.record>> | undefined;
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const loaded = await store.load(missionId(slug));
        if (loaded.kind !== 'found') { throw new Error(`fake agent could not read ${slug}`); }
        recorded = await checkpoints.record({ operationId: `fake-${slug}-${name}`, missionId: missionId(slug), expectedVersion: loaded.version, capabilities: new Set(['checkpoint:record']), checkpoint: { missionId: missionId(slug), name, goalCheck: [{ criterion, evidence }], nextActionText: next } });
        if (recorded.status === 'completed') { break; }
        await new Promise(resolve => setImmediate(resolve));
      }
      if (recorded?.status !== 'completed') { throw new Error(`fake checkpoint ${name} failed: ${recorded?.error?.message ?? 'no receipt'}`); }
    }
    const loaded = await store.load(missionId(slug));
    if (loaded.kind !== 'found') { throw new Error(`fake agent could not read ${slug}`); }
    const completion = await brief.markSuccessCriteriaComplete({ operationId: `fake-${slug}-complete`, missionId: missionId(slug), expectedVersion: loaded.version, capabilities: new Set(['mission:context']), criterion: 'all' });
    if (completion.status !== 'completed') { throw new Error(`fake criterion completion failed: ${completion.error?.message}`); }
  }

  if (/^Mode: review\./m.test(prompt)) {
    const reviewer = value(prompt, /--actor\s+([a-z][a-z0-9-]*)/i) ?? 'custom';
    await recordReviewerApproval(slug, reviewer, root);
  }

  return { status: 0, stdout: '{"sessionID":"ses_fake"}\n', stderr: '' };
}

export function fakeLifecycleAgent({ prompt, worktree }: { prompt: string; worktree?: string }) {
  const root = worktree ?? process.cwd();
  return {
    invocation: { command: 'in-process-fake-agent', args: [], options: { cwd: root } },
    resultPromise: runFakeLifecycleAgent(prompt, worktree),
  };
}
