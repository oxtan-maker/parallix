import { splitEarlyCiSuites } from './test-tier-selection.js';
import type { TestRunPlan } from './test-run-plan.js';

export const KUB2_OPT_IN = 'PARALLIX_KUB2_EARLY_CI';

export interface CoveredEarlyCiRemote {
  run(suites: string[], beforeTests?: () => Promise<void>): Promise<void>;
  close(): Promise<void>;
}

interface CoveredEarlyCiOperations {
  enabled: boolean;
  hosted: boolean;
  admitRemote(suites: string[]): Promise<CoveredEarlyCiRemote | null>;
  runLocal(suites: string[]): Promise<void>;
  publish(): Promise<void>;
}

/** True means this invocation dispatched and owns the final gate result. */
export async function runCoveredEarlyCi(plan: TestRunPlan, operations: CoveredEarlyCiOperations): Promise<boolean> {
  if (!operations.enabled || operations.hosted || !plan.coveredEarlyCi) { return false; }
  const { local, remote } = splitEarlyCiSuites(plan.executionRoot, plan.testFiles);
  if (!local.length || !remote.length) { return false; }
  const worker = await operations.admitRemote(remote);
  if (!worker) { return false; }
  try {
    const results = await Promise.allSettled([
      Promise.resolve().then(() => worker.run(remote)),
      Promise.resolve().then(() => operations.runLocal(local)),
    ]);
    const failures = results.flatMap(result => result.status === 'rejected' ? [result.reason] : []);
    if (failures.length) { throw new AggregateError(failures, 'Covered early CI shard failed'); }
  } finally {
    await worker.close();
  }
  await operations.publish();
  return true;
}
