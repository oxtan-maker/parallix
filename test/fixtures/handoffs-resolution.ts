import { staleReviewWrite as check } from '../../src/adapters/review/review-artifact-files.js';
import { barrier } from './workflow-provider.js';
export * from '../../src/adapters/review/review-artifact-files.js';

// Let the competing review finish after resolve has read the actual finding
// and version. Keep both the freshness check and the write in production code.
export const staleReviewWrite: typeof check = async (...args) => {
  if (process.env.PARALLIX_TEST_PAUSE_RESOLUTION) {
    await barrier(process.env.PARALLIX_TEST_DATABASE_HOME!, 'resolution');
  }
  return check(...args);
};
