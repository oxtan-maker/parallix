import crypto from 'node:crypto';
import * as fmt from '../../../application/presentation/cli-format.js';
import type { ParallixConfiguration } from '../../../application/ports/configuration.js';
import type { IntegrateWorkflowPorts } from '../../../application/ports/integrate-workflow.js';
import { getPrimaryWorktree } from '../../filesystem/mission-utils.js';
import { claimHolderPid, claimRecoveryLock } from '../../filesystem/recovery-claim.js';
import { gitCancellation } from '../../git/git-interruption.js';
import { GIT_WORKTREE_LOCK_POLICY } from '../../git/git-lock-resources.js';
import { waitForAdmission } from '../../process/admission-wait.js';
import { processParentPid } from '../../process/process-liveness.js';

function integrationClaimKey(configuration: ParallixConfiguration | undefined, slug: string): string {
  const rootKey = crypto.createHash('sha256').update(getPrimaryWorktree(configuration)).digest('hex').slice(0, 16);
  return `integrate-${rootKey}-${slug}`;
}

async function claimIntegrationBaseMutation(base: string, branch: string): Promise<(() => Promise<void>) | null> {
  const key = `integration-base-${crypto.createHash('sha256').update(`${base}\0${branch}`).digest('hex')}`;
  const release = claimRecoveryLock(key);
  if (release) { return release; }

  // A nested integration must never wait for the hook or command that invoked it.
  const invokingProcesses = new Set([process.pid]);
  for (let parent = process.ppid; parent > 1;) {
    if (invokingProcesses.has(parent)) { return null; }
    invokingProcesses.add(parent);
    const next = processParentPid(parent);
    if (next === null) { return null; }
    parent = next;
  }

  const cancellation = gitCancellation();
  let holder: number | null = null;
  try {
    const result = await waitForAdmission(() => {
      const acquired = claimRecoveryLock(key);
      if (acquired) { return { release: acquired }; }
      holder = claimHolderPid(key);
      if (holder === null) { return { release: claimRecoveryLock(key) }; }
      return invokingProcesses.has(holder) ? { release: null } : null;
    }, { ...GIT_WORKTREE_LOCK_POLICY, resource: 'integration receiving checkout' }, {
      signal: cancellation.signal,
      onWaiting: () => { fmt.log.info(`Waiting for integration process ${holder} to release the receiving checkout for ${branch}.`); },
    });
    if (cancellation.signal.aborted) { await result.value?.release?.(); }
    else { return result.value?.release ?? null; }
  } catch (error) {
    if (!cancellation.signal.aborted) { throw error; }
  } finally { cancellation.close(); }
  throw new DOMException(`Waiting for the receiving checkout for ${branch} was cancelled.`, 'AbortError');
}

export function composeIntegrationProcess(configuration: ParallixConfiguration | undefined): IntegrateWorkflowPorts['process'] {
  return {
    terminate: code => process.exit(code),
    cwd: () => process.cwd(),
    chdir: directory => process.chdir(directory),
    claimBaseMutation: claimIntegrationBaseMutation,
    claimIntegration: async slug => claimRecoveryLock(integrationClaimKey(configuration, slug)),
    integrationClaimHolder: slug => {
      const pid = claimHolderPid(integrationClaimKey(configuration, slug));
      return pid === null ? null : `process ${pid}`;
    },
  };
}
