import assert from 'node:assert/strict';
import { completeLandedCloseout as close } from '../../src/application/integrate/landed-closeout.js';

// Crash the real executor between the receiving commit and its first
// durable closeout write. Retry uses production landing detection.
export const completeLandedCloseout: typeof close = async options => {
  if (process.env.PARALLIX_TEST_EXIT_AFTER_SQUASH === '1') {
    assert.equal(process.argv[2], '--workflow-execute');
    process.exit(86);
  }
  return close(options);
};
