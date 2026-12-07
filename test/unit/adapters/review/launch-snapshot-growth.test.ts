import { readAgentLaunchContext } from '../../../../src/application/agent-launch-context.js';
import { promptSectionBytes } from '../../../helpers/prompt-section-metrics.js';
import { fixtureMission, approvedReview } from '../../../fixtures/mission-builders.js';
import { createHash } from 'node:crypto';
import { missionVersion } from '../../../../src/application/domain-ports.js';
import { missionId } from '../../../../src/domain/mission.js';
import { buildCompactReviewPrompt, buildCompactActOnReviewPrompt } from '../../../../src/adapters/review/review-prompts.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdtemp as registeredMkdtemp } from '../../../helpers/temp-dir.js';

test('TASK-2746-shaped review and act-on-review history has bounded inline UTF-8 growth (TASK-2761)', async context => {
  const root = registeredMkdtemp('prompt-growth-');
  try {
    // Multi-byte characters make UTF-8 bytes differ from string length, so the byte budget below is measured, not assumed.
    const contract = 'Complete contract 完整 🌍\n'.repeat(9000);
    const findings = 'F1: preserve this current finding and outstanding obligation';
    const dossier = 'Retained incident: command failed; all repair obligations remain';
    const verification = 'npm test: exact receipt assertion failed on parent';
    const obligation = 'Human: retain the unfulfilled security check';
    const review = approvedReview('task-2761');
    const current = { ...review.rounds[0], number: 1001, decision: null, phase: 'reviewing' as const,
      disposition: null, implementerResponseContent: findings + '\n' + dossier + '\n' + verification };
    const artifacts = new Map<string, string>();
    const retained = { async retain(content: string) {
      const reference = '/worktree/.workflow/agent-context/' + createHash('sha256').update(content).digest('hex') + '.json';
      artifacts.set(reference, content);
      return reference;
    } };
    const sizes: Record<string, number[]> = { review: [], actOnReview: [] };
    const measured: unknown[] = [];
    for (const count of [1, 10, 100]) {
      const history = Array.from({ length: count }, (_, number) => ({ ...review.rounds[0], number: number + 1,
        implementerResponseContent: findings.repeat(200) }));
      const mission = fixtureMission('task-2761', {
        brief: { goal: 'Deliver the complete contract', why: 'Oversized launches', scope: 'Transport and compaction', outOfScope: ['No truncation'] },
        successCriteria: ['Transport exact bytes', obligation], declaredGates: ['npm test'],
        checkpoints: [{ missionId: missionId('task-2761'), name: 'CP-1', firstLine: 'Retained proof',
          goalCheck: [{ criterion: 'Transport exact bytes', evidence: contract.repeat(3) }], nextActionText: 'Retain all proof' }],
        review: { ...review, rounds: [history[0]!, ...history.slice(1), current], reviewEvents: [{
          position: 1, eventType: 'human_note', roundNumber: 1, phase: null, actor: 'operator',
          content: obligation, disposition: null, verdict: null, itemDispositions: null,
          blockedReason: null, followUpReference: null, createdAt: '2026-08-04T10:31:00Z',
        }] },
      });
      const snapshot = await readAgentLaunchContext({ async load() { return { kind: 'found', mission, version: missionVersion(1) }; } }, 'task-2761', retained);
      const value = JSON.parse(snapshot.slice(snapshot.indexOf('{')));
      assert.deepEqual(value.brief, mission.brief);
      assert.deepEqual(value.successCriteria, mission.successCriteria);
      assert.deepEqual(value.brief, mission.brief);
      assert.deepEqual(value.successCriteria, mission.successCriteria);
      assert.deepEqual(value.declaredGates, mission.declaredGates);
      assert.deepEqual(value.checkpoints.live, mission.checkpoints);
      assert.deepEqual(value.review.currentRound, current);
      assert.ok(value.review.inheritedObligations.findings.some((finding: { summary: string }) => finding.summary === obligation));
      const archived = JSON.parse(artifacts.get(value.review.fullReviewArtifact)!);
      assert.deepEqual(archived, mission.review, 'full history, human obligations and metadata remain readable');
      assert.match(artifacts.get(value.review.fullReviewArtifact)!, /unfulfilled security check/);
      assert.match(snapshot, /Read fullReviewArtifact before/);
      for (const [role, stage] of Object.entries({
        review: buildCompactReviewPrompt({ reviewer: 'claude', implementer: 'codex', branch: 'mission/task-2761', attempt: count, repoRoot: root }),
        actOnReview: buildCompactActOnReviewPrompt({ implementer: 'codex', branch: 'mission/task-2761', attempt: count, repoRoot: root }),
      })) {
        // Diff and verification are reload instructions here, never inline artifacts.
        // Include every byte of references, metadata, framing and stage instructions.
        const priorRoundHistory = JSON.stringify(value.review).replace(dossier, '').replace(verification, '');
        const sections = { contract: JSON.stringify({ ...value, review: undefined }), priorRoundHistory,
          diff: (stage.match(/git diff[^`\n]+/g) ?? []).join('\n'), incidentOrRecoveryDossier: dossier, verificationOutput: verification,
          framing: stage + snapshot.slice(0, snapshot.indexOf('{')) };
        const bytes = promptSectionBytes(sections);
        const rendered = snapshot + '\n\n' + stage;
        const total = Buffer.byteLength(rendered);
        // JSON indentation, braces and separators are framing too.
        bytes.framing += total - bytes.total;
        bytes.total = total;
        assert.equal(Object.entries(bytes).filter(([key]) => key !== 'total').reduce((sum, [, n]) => sum + n, 0), total);
        assert.ok(bytes.contract > 188583, 'mandatory contract is never capped');
        sizes[role].push(total);
        measured.push({ role, rounds: count, ...bytes });
      }
    }
    for (const values of Object.values(sizes)) {
      assert.ok(Math.max(...values) - Math.min(...values) <= 8, 'fixed required inputs: history references, metadata and framing grow by at most eight UTF-8 bytes across 1/10/100 rounds');
    }
    // Older references remain available after subsequent rounds publish new ones.
    assert.equal(artifacts.size, 3);
    context.diagnostic(JSON.stringify(measured));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('inactive historical checkpoint evidence does not grow the launch snapshot proportionally (px-0092.01)', async () => {
  const review = approvedReview('px-0092');
  const retained = new Map<string, string>();
  const artifacts = { async retain(content: string) { const ref = `/w/.workflow/agent-context/${createHash('sha256').update(content).digest('hex')}.json`; retained.set(ref, content); return ref; } };
  const checkpoint = (n: number, evidence: string, recordedRound: number | null = null) => ({ missionId: missionId('px-0092'), name: `CP-${n}`, firstLine: `CP-${n}: step`,
    recording: { recordedAt: '2026-01-01T00:00:00Z', recordedRound, missionRevision: n },
    goalCheck: [{ criterion: 'Criterion A', evidence }], nextActionText: 'next' });
  const snapshotFor = async (evidence: string, history: number) => {
    const mission = fixtureMission('px-0092', { successCriteria: ['Criterion A', 'Criterion B'], declaredGates: ['npm test'],
      checkpoints: [...Array.from({ length: history }, (_, i) => checkpoint(i + 1, evidence)), checkpoint(history + 1, 'live proof')], review });
    return readAgentLaunchContext({ async load() { return { kind: 'found', mission, version: missionVersion(1) }; } }, 'px-0092', artifacts);
  };
  const small = await snapshotFor('x', 3);
  const large = await snapshotFor('historical evidence\n'.repeat(500), 3);
  assert.equal(Buffer.byteLength(large) - Buffer.byteLength(small), 0, 'inactive evidence text never reaches the prompt');
  const value = JSON.parse(large.slice(large.indexOf('{')));
  assert.deepEqual(value.checkpoints.live.map((c: { name: string }) => c.name), ['CP-4']);
  assert.deepEqual(value.checkpoints.earlier.map((c: { name: string; criteria: string[] }) => [c.name, c.criteria]), [['CP-1', ['Criterion A']], ['CP-2', ['Criterion A']], ['CP-3', ['Criterion A']]]);
  assert.deepEqual(value.checkpoints.criteriaWithoutRecordedEvidence, ['Criterion B'], 'missing evidence is stated');
  assert.match(retained.get(value.checkpoints.fullCheckpointsArtifact)!, /historical evidence/, 'full history stays readable');
  assert.match(large, /read fullCheckpointsArtifact or px status/);
});
