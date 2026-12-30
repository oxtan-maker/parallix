import fs from 'node:fs';
import path from 'node:path';
import { headRevision as readHead, staleReviewWrite as check } from '../../src/adapters/review/review-artifact-files.js';
import { barrier } from './workflow-provider.js';
export * from '../../src/adapters/review/review-artifact-files.js';

let headReads = 0;
export const headRevision: typeof readHead = worktree => {
  headReads += 1;
  if (process.env.PARALLIX_TEST_PAUSE_IMPLEMENTER_PERSIST && headReads === 2) {
    const home = process.env.PARALLIX_TEST_DATABASE_HOME!;
    fs.writeFileSync(path.join(home, 'implementer-persist.entered'), String(process.pid));
    const wait = new Int32Array(new SharedArrayBuffer(4));
    while (!fs.existsSync(path.join(home, 'implementer-persist.release'))) {
      Atomics.wait(wait, 0, 0, 10);
    }
  }
  return readHead(worktree);
};

// Let the competing review finish after resolve has read the actual finding
// and version. Keep both the freshness check and the write in production code.
export const staleReviewWrite: typeof check = async (...args) => {
  if (process.env.PARALLIX_TEST_PAUSE_RESOLUTION) {
    await barrier(process.env.PARALLIX_TEST_DATABASE_HOME!, 'resolution');
  }
  return check(...args);
};
