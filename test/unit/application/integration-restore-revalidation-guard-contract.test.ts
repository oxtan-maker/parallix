// Behavior-owned suite (integration layer, unit tier): the guards that protect
// a landing when re-verification cannot be proven — the fail-closed
// dirty-preservation revalidation after a base moved and the fail-closed
// mission-authority admission (PX-0122). Doubles stand in for every external
// boundary; no Git process and no store is contacted.
import test from 'node:test';
import assert from 'node:assert/strict';

import { revalidateDirtyPreservationOrThrow } from '../../../src/application/integrate/dirty-preservation-revalidation.js';
import { createMissionAuthorityAdmission } from '../../../src/application/integrate/mission-authority-admission.js';
import type { IntegrateCommandResult, IntegrateGitRunner } from '../../../src/application/ports/integrate-workflow.js';
import { integrationContext } from '../../fixtures/integration-context.js';
import { integrationServices } from '../../helpers/stub-integration-services.js';
import { stubIntegrateWorkflowPorts } from '../../helpers/stub-integrate-workflow-ports.js';

const SLUG = 'task-px-0122';

function failed(command: string): IntegrateCommandResult {
  return { status: 1, stdout: '', stderr: `${command} failed` };
}

test('a failed live status scan fails dirty-preservation revalidation closed (PX-0122 round 4 F2)', () => {
  const ports = stubIntegrateWorkflowPorts({
    git: { git: () => failed('git status') },
  });
  const context = integrationContext({ slug: SLUG, mainDirty: true, mainDirtyEntries: [' M guide.md'] });
  assert.throws(
    () => revalidateDirtyPreservationOrThrow(SLUG, context, ports, reason => new Error(reason)),
    /could not be inspected against the landing candidate/,
    'an unreadable checkout is unverifiable preservation, never an empty pass');
});

test('a throwing scan fails dirty-preservation revalidation closed (PX-0122 round 4 F2)', () => {
  const ports = stubIntegrateWorkflowPorts({
    git: { git: () => { throw new Error('spawn git ENOENT'); } },
  });
  const context = integrationContext({ slug: SLUG, mainDirty: true, mainDirtyEntries: [' M guide.md'] });
  assert.throws(
    () => revalidateDirtyPreservationOrThrow(SLUG, context, ports, reason => new Error(reason)),
    /preservation is unverifiable/,
    'a scan that cannot run fails closed instead of passing the captured entries');
});

test('a colliding dirty payload path stops revalidation with the actionable path (PX-0122)', () => {
  // The live scan sees an untracked guide.md the payload also lands; the
  // payload spec cannot be read, so the region probe never clears it.
  const gitFn: IntegrateGitRunner = args => {
    const command = args.join(' ');
    if (command.includes('status')) { return { status: 0, stdout: '?? guide.md\0', stderr: '' }; }
    if (command.includes('diff')) { return { status: 0, stdout: 'guide.md\0', stderr: '' }; }
    return failed(command);
  };
  const ports = stubIntegrateWorkflowPorts({ git: { git: gitFn } });
  const context = integrationContext({ slug: SLUG, mainDirty: true, mainDirtyEntries: ['?? guide.md'] });
  assert.throws(
    () => revalidateDirtyPreservationOrThrow(SLUG, context, ports, reason => new Error(reason)),
    /collides with uncommitted changes in \/fixture\/main: guide\.md/,
    'the collision names the actionable path');
});

test('an unrelated untracked set does not launch a probe per entry (PX-0122 round 10 F33)', () => {
  // The live scan carries the 4,000 unrelated untracked files from the large
  // landing fixture: the revalidation probe must run only for the exact
  // payload path, never a rev-parse per unrelated entry on every scan.
  const unrelated = Array.from({ length: 4000 }, (_, index) => `unrelated-${String(index).padStart(4, '0')}.txt`);
  const entries = ['?? guide.md', ...unrelated.map(name => `?? ${name}`)];
  let foreignRevParses = 0;
  const gitFn: IntegrateGitRunner = args => {
    const command = args.join(' ');
    if (command.includes('status')) { return { status: 0, stdout: `${entries.join('\0')}\0`, stderr: '' }; }
    if (command.includes('diff')) { return { status: 0, stdout: 'guide.md\0', stderr: '' }; }
    if (command.includes('rev-parse') && !command.includes('guide.md')) { foreignRevParses++; }
    return failed(command);
  };
  const ports = stubIntegrateWorkflowPorts({ git: { git: gitFn } });
  const context = integrationContext({ slug: SLUG, mainDirty: true, mainDirtyEntries: entries });
  assert.throws(
    () => revalidateDirtyPreservationOrThrow(SLUG, context, ports, reason => new Error(reason)),
    /collides with uncommitted changes/,
    'the payload path stays a collision while the probe fails');
  assert.equal(foreignRevParses, 0,
    'the probe must not launch a rev-parse per unrelated untracked entry');
});

test('an unavailable mission store stops integration instead of trusting legacy files (PX-0122)', async () => {
  const landing = {
    createAbort: (message: string) => Object.assign(new Error(message), { name: 'IntegrationAbort' }),
    isAbort: (error: unknown) => error instanceof Error && error.name === 'IntegrationAbort',
  };
  const admission = createMissionAuthorityAdmission(landing as never, () => ({ status: 0, stdout: '', stderr: '' }));
  const services = integrationServices({
    store: { load: async () => ({ kind: 'unavailable' as const, reason: 'database locked' }) },
  });
  await assert.rejects(
    admission.loadMissionAuthority(SLUG, integrationContext({ slug: SLUG }), services),
    /Mission store unavailable: database locked/);
});

test('a mission missing from the store stops integration before a legacy landing (PX-0122)', async () => {
  const landing = {
    createAbort: (message: string) => Object.assign(new Error(message), { name: 'IntegrationAbort' }),
    isAbort: (error: unknown) => error instanceof Error && error.name === 'IntegrationAbort',
  };
  const admission = createMissionAuthorityAdmission(landing as never, () => ({ status: 0, stdout: '', stderr: '' }));
  const services = integrationServices({ store: { load: async () => ({ kind: 'missing' as const }) } });
  await assert.rejects(
    admission.loadMissionAuthority(SLUG, integrationContext({ slug: SLUG }), services),
    /not found in SQLite/);
});