import test from 'node:test';
import assert from 'node:assert/strict';
import { MissionEditService } from '../../../src/application/mission-edit-service.js';
import { missionVersion, type MissionStore } from '../../../src/application/domain-ports.js';
import { closeMission, missionId, missionLabels, intakeMission, type Mission } from '../../../src/domain/mission.js';
import { repositoryId } from '../../../src/domain/repository.js';
import { missionBrief } from '../../../src/domain/mission-brief.js';
import { agentFamily } from '../../../src/domain/agents.js';
import { changeRevision, ConfiguredReviewerEligibility, startReview } from '../../../src/domain/review.js';

function fixture(id = 'supplied-mission-1') {
  let mission: Mission = { ...intakeMission({ id: missionId(id), repositoryId: repositoryId('repo'), title: 'Before', labels: missionLabels(['bug']), assignee: null }),
    brief: missionBrief({ goal: 'Description', why: 'Context', scope: 'Scope', outOfScope: ['Excluded'] }),
    successCriteria: ['keep', 'remove'], completedSuccessCriteria: [0], dependencies: [missionId('dependency-1')] };
  let dependency: Mission | null = intakeMission({ id: missionId('dependency-1'), repositoryId: mission.repositoryId, title: 'Dependency' });
  let version = 1;
  let writes = 0;
  const store: MissionStore = { load: async id => id === mission.id ? { kind: 'found', mission, version: missionVersion(version) }
    : id === dependency?.id ? { kind: 'found', mission: dependency, version: missionVersion(1) } : { kind: 'missing' },
    save: async (next, expected) => { assert.equal(expected, version); mission = next; writes++; return missionVersion(++version); } };
  const service = new MissionEditService(store);
  const request = { operationId: 'edit', missionId: mission.id, capabilities: new Set(['mission:context'] as const), expectedVersion: missionVersion(1),
    title: 'After', description: 'New description', context: 'New context', labels: ['user_value'], successCriteria: ['keep'], dependencies: [] };
  return { service, request, current: () => mission, writes: () => writes, set: (m: Mission) => { mission = m; },
    changeDependency: (change: (current: Mission) => Mission | null) => {
      assert.ok(dependency);
      dependency = change(dependency);
    } };
}

test('mission editing retains a dependency that closes after the draft was read (PX-0084)', async () => {
  const f = fixture();
  const read = await f.service.read(f.request);
  assert.ok(read.value);
  const { version, dependencies } = read.value;
  assert.deepEqual(dependencies, ['dependency-1']);

  f.changeDependency(dependency => closeMission({ ...dependency, status: 'done' }, '2026-11-29T09:00:00Z'));
  const saved = await f.service.save({ ...f.request, title: 'Revised draft', expectedVersion: version, dependencies });

  assert.equal(saved.status, 'completed', saved.error?.message ?? 'Saving the draft failed');
  assert.equal(f.current().title, 'Revised draft');
  assert.deepEqual(f.current().dependencies, ['dependency-1']);
});

test('mission editing retains or removes a done dependency and rejects adding it back (PX-0084)', async () => {
  for (const closedAt of [null, '2026-11-29T09:00:00Z']) {
    const f = fixture();
    f.changeDependency(dependency => ({ ...dependency, status: 'done', closedAt }));
    const retained = await f.service.save({ ...f.request, dependencies: ['dependency-1'] });
    assert.ok(retained.value, retained.error?.message ?? 'Retaining the dependency failed');
    assert.deepEqual(f.current().dependencies, ['dependency-1']);

    const removed = await f.service.save({ ...f.request, expectedVersion: retained.value.version });
    assert.ok(removed.value, removed.error?.message ?? 'Removing the dependency failed');
    assert.deepEqual(f.current().dependencies, []);

    const before = f.current();
    const readded = await f.service.save({ ...f.request, title: 'Rejected title', expectedVersion: removed.value.version, dependencies: ['dependency-1'] });
    assert.equal(readded.error?.kind, 'validation');
    assert.equal(f.writes(), 2);
    assert.deepEqual(f.current(), before);
  }
});

test('mission editing checks repository membership even for recorded dependencies (PX-0084)', async () => {
  for (const missing of [true, false]) {
    const f = fixture();
    f.changeDependency(dependency => missing ? null : { ...dependency, repositoryId: repositoryId('foreign') });
    const before = f.current();
    const saved = await f.service.save({ ...f.request, dependencies: ['dependency-1'] });
    assert.equal(saved.error?.kind, 'validation');
    assert.equal(f.writes(), 0);
    assert.deepEqual(f.current(), before);
  }
});

test('mission editing can add an unfinished dependency from the same repository (PX-0084)', async () => {
  const f = fixture();
  f.set({ ...f.current(), dependencies: [] });
  const saved = await f.service.save({ ...f.request, dependencies: ['dependency-1'] });
  assert.equal(saved.status, 'completed');
  assert.equal(f.writes(), 1);
  assert.equal(f.current().title, f.request.title);
  assert.deepEqual(f.current().dependencies, ['dependency-1']);
});

test('mission editing replaces every planning field atomically and preserves identity and lifecycle (TASK-2702)', async () => {
  for (const id of ['supplied-mission-1', 'px-0001', 'parallix-adhoc-0001']) {
    const f = fixture(id);
    const implementer = agentFamily('codex');
    const reviewer = agentFamily('claude');
    f.set({ ...f.current(), assignee: implementer, status: 'review', closedAt: null, netEngineeringLines: 12,
      checkpoints: [{ missionId: f.current().id, name: 'CP-1', nextActionText: 'review', goalCheck: [{ criterion: 'keep', evidence: 'npm test' }] }],
      review: startReview({ change: { kind: 'local-branch', sourceBranch: `mission/${id}`, targetBranch: 'main' }, revision: changeRevision('reviewed-revision') },
        reviewer, implementer, '2026-11-29T09:00:00Z', ConfiguredReviewerEligibility.fromReviewStep({ eligible: [reviewer], strategy: 'random' })) });
    const before = f.current();
    const read = await f.service.read(f.request);
    assert.equal(read.value?.description, 'Description'); assert.equal(read.value?.context, 'Context');
    assert.equal((await f.service.save(f.request)).status, 'completed');
    const next = f.current();
    assert.equal(next.title, 'After'); assert.equal(next.brief?.goal, 'New description'); assert.equal(next.brief?.why, 'New context');
    assert.equal(next.brief?.scope, 'Scope'); assert.deepEqual(next.brief?.outOfScope, ['Excluded']);
    assert.deepEqual(next.labels, ['user_value']); assert.deepEqual(next.successCriteria, ['keep']); assert.deepEqual(next.completedSuccessCriteria, [0]); assert.deepEqual(next.dependencies, []);
    for (const key of ['id', 'repositoryId', 'assignee', 'status', 'checkpoints', 'review', 'netEngineeringLines'] as const) { assert.deepEqual(next[key], before[key]); }
    assert.equal((await f.service.save({ ...f.request, expectedVersion: missionVersion(2), description: '', context: '', labels: [], successCriteria: [] })).status, 'completed');
    assert.equal(f.current().brief, null); assert.equal(f.current().description, null);
    assert.deepEqual(f.current().labels, []); assert.deepEqual(f.current().successCriteria, []);
    const reopened = await f.service.read(f.request);
    assert.equal(reopened.status, 'failed', 'old version cannot read as current');
    assert.equal((await f.service.read({ ...f.request, expectedVersion: undefined })).value?.description, '');
  }
});

test('mission editing refuses invalid fields, dependency and stale or finished saves without writes (TASK-2702)', async () => {
  for (const patch of [{ title: '' }, { dependencies: ['missing'] }, { dependencies: ['supplied-mission-1'] }, { dependencies: ['dependency-1', 'dependency-1'] }, { description: '', context: 'why' }]) {
    const f = fixture(); const before = f.current();
    assert.equal((await f.service.save({ ...f.request, ...patch })).error?.kind, 'validation');
    assert.equal(f.writes(), 0); assert.deepEqual(f.current(), before);
  }
  const f = fixture();
  const before = f.current();
  assert.equal((await f.service.save({ ...f.request, expectedVersion: missionVersion(2) })).error?.kind, 'conflict');
  assert.equal(f.writes(), 0); assert.deepEqual(f.current(), before);
  for (const closedAt of [null, '2026-11-29T09:00:00Z']) {
    const finished: Mission = { ...before, status: 'done', closedAt };
    f.set(finished);
    assert.equal((await f.service.save(f.request)).error?.kind, 'validation');
    assert.equal(f.writes(), 0); assert.deepEqual(f.current(), finished);
  }
});

test('criterion edits preserve IDs and evidence coverage; new rows get backend IDs (TASK-2742)', async () => {
  const { replaceSuccessCriteria } = await import('../../../src/domain/mission-success-criteria.js');
  const { uncoveredCriteria } = await import('../../../src/domain/checkpoint.js');
  const f = fixture();
  const identified = replaceSuccessCriteria(f.current(), f.current().successCriteria ?? []);
  const id = identified.successCriterionIds![0]!;
  f.set({ ...identified, checkpoints: [{ missionId: identified.id, name: 'CP-1', nextActionText: 'review', goalCheck: [{ criterion: 'keep', criterionId: id, evidence: 'npm test' }] }] });
  const changed = await f.service.save({ ...f.request, successCriteria: ['edited', 'new'], successCriterionIds: [id, null] });
  assert.equal(changed.status, 'completed');
  const after = f.current();
  assert.equal(after.successCriterionIds![0], id);
  assert.ok(after.successCriterionIds![1]);
  assert.notEqual(after.successCriterionIds![1], identified.successCriterionIds![1], 'removed IDs are never reused');
  assert.deepEqual(after.completedSuccessCriteria, [0]);
  assert.deepEqual(uncoveredCriteria(after.checkpoints, after.successCriteria!, after.successCriterionIds), ['new']);
  const { reviewPreparationEvidencePolicy } = await import('../../../src/domain/mission-review-preparation-policy.js');
  assert.equal(reviewPreparationEvidencePolicy({ checkpoints: after.checkpoints, successCriteria: after.successCriteria!, successCriterionIds: after.successCriterionIds, completedSuccessCriteria: [0], draftedInDb: true }).insufficientRows, false);
  assert.deepEqual(uncoveredCriteria(after.checkpoints, ['keep'], ['sc-new']), ['keep'], 'same text on a new identity cannot reuse earlier coverage');
  assert.equal((await f.service.save({ ...f.request, expectedVersion: missionVersion(2), successCriterionIds: ['foreign-id'] })).status, 'failed');
});
