import type { GateAdmissionPort, GateAdmissionRun } from '../../src/application/ports/gate-admission.js';
import { onGitHubActions } from './unit-test-budget-reporter.mjs';

export const LOCAL_TEST_WORKLOAD_ENV = 'PARALLIX_LOCAL_TEST_WORKLOAD';

/** The repository gate delegates its named resource to the prepared test runner. */
export function localTestWorkloadAdmission(root: string) {
  if (onGitHubActions() || process.env[LOCAL_TEST_WORKLOAD_ENV] !== '1') { return async () => null; }
  // The phase gate's owner still tracks this coordinator. The prepared test
  // process gets its own named lease and inherits that lease's owner instead.
  const environment = { ...process.env, PARALLIX_GATE_OWNER: undefined };
  return async (signal?: AbortSignal) => {
    const [{ resolveCanonicalGateResources }, { resolveConfiguration }, { createGateAdmission }] = await Promise.all([
      import('../../src/adapters/config/product-config.js'),
      import('../../src/composition/config.js'),
      import('../../src/composition/gate-admission.js'),
    ]);
    const capacity = resolveCanonicalGateResources(root).test;
    if (!Number.isInteger(capacity) || capacity < 1) {
      throw new Error('The Parallix test workload requires a configured test resource');
    }
    return admit(root, capacity, createGateAdmission(resolveConfiguration(environment)), signal);
  };
}

async function admit(root: string, capacity: number, admission: GateAdmissionPort, signal?: AbortSignal) {
  const admitted = Promise.withResolvers<GateAdmissionRun>();
  const finished = Promise.withResolvers<void>();
  const queued = Date.now();
  const run = admission.runOnResource(root, { name: 'test', capacity }, async slot => {
    admitted.resolve(slot);
    await finished.promise;
  }, signal);
  void run.catch(admitted.reject);
  const slot = await admitted.promise;
  const started = Date.now();
  console.error(`[early CI] workstation workload admitted at=${started} queueMs=${started - queued}`);
  return {
    slot,
    async release() {
      finished.resolve();
      await run;
      const released = Date.now();
      console.error(`[early CI] workstation workload released at=${released} heldMs=${released - started}`);
    },
  };
}
