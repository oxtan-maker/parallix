// Phase input only. Handoffs exercises how the upstream workflow reaches this
// point. Use the same guarded bundle, migrations and gate writer as the CLI.
import assert from 'node:assert/strict';
import { guardWorkflowCalls } from './workflow-external.js';
import { fixtureMission } from './mission-builders.js';
import { agentFamily } from '../../src/domain/agents.js';
import { missionId, missionLabels } from '../../src/domain/mission.js';
import { applyReviewerCommand, changeRevision, ConfiguredReviewerEligibility, startReview } from '../../src/domain/review.js';
import { resolveConfiguration } from '../../src/composition/config.js';
import { createMissionAuthority } from '../../src/composition/mission-authority.js';
import { clearOperatorStateCache } from '../../src/adapters/sqlite/adapter-factory.js';
import { runPhaseGates } from '../../src/adapters/config/repository-gates.js';
import { createIntegrationVerificationEvidencePort, readIntegrationGateRun } from '../../src/adapters/verification/integration-verification-proof.js';

const [, , slug, base, parent, tip, proof] = process.argv;
const checkoutPath = process.cwd();
const configuration = resolveConfiguration(process.env);
guardWorkflowCalls(JSON.parse(process.env.PARALLIX_TEST_LOCAL_GATES ?? '[]'));
const implementer = agentFamily('custom');
const reviewer = agentFamily('codex');
const revision = changeRevision(tip);
const at = new Date().toISOString();
const pending = startReview({
  change: { kind: 'local-branch', sourceBranch: 'mission/' + slug, targetBranch: base },
  revision, baseline: changeRevision(parent),
}, reviewer, implementer, at, ConfiguredReviewerEligibility.fromReviewStep({ eligible: [reviewer], strategy: 'random' }));
const review = applyReviewerCommand(pending, {
  type: 'approve', revision, decidedAt: at, comment: 'Greeting verified', source: { kind: 'local' },
});

try {
  const { store, repositoryId } = await createMissionAuthority(checkoutPath, { configuration });
  await store.save(fixtureMission(slug, {
    repositoryId, title: 'Correct the greeting', labels: missionLabels(['ai_sdlc']),
    status: 'review', assignee: implementer, review, predictedNelBucket: 'Small',
    brief: { goal: 'Fix the greeting', why: 'The greeting has a typo', scope: 'Correct hello.sh', outOfScope: ['Changing the shell'] },
    successCriteria: ['Print Hello World'], completedSuccessCriteria: [0], declaredGates: ['bash hello.sh'],
    checkpoints: [{
      missionId: missionId(slug), name: 'CP-1', rawFilename: 'CP-1.md', firstLine: 'Check the greeting',
      goalCheck: [{ criterion: 'Print Hello World', evidence: 'hello.sh:1' }], nextActionText: 'Review the greeting',
    }],
  }), null);
  if (proof === 'passed') {
    const result = await runPhaseGates('integration', {
      slug, checkoutPath, configuration, verificationEvidence: createIntegrationVerificationEvidencePort(configuration),
    });
    assert.ok(result.ok, JSON.stringify(result));
    const recorded = readIntegrationGateRun(checkoutPath, configuration);
    assert.ok(recorded?.current && recorded.gateRunId);
    assert.equal(recorded.revision, tip);
  }
} finally {
  await clearOperatorStateCache();
}
