import { prepareWholeRemoteBatch, type RemoteBatch } from './covered-early-ci-runner.js';
import { EARLY_CI_REMOTE_HOSTS } from './kub2-covered-ssh.js';
import type { localTestWorkloadAdmission } from './local-test-workload.js';
import type { TestRunPlan } from './test-run-plan.js';

/** Longest the gate waits for a remote to accept the batch before using the workstation. */
export const REMOTE_PLACEMENT_WAIT_MS = 120_000;

/**
 * Covered early CI on a Parallix checkout always offers its whole batch to the
 * remotes first. A requested per-suite timing report is written by the local
 * runner, so that run stays on the workstation.
 */
export function earlyCiOffloadEligible(facts: {
  cgroup: boolean; hosted: boolean; coveredEarlyCi: boolean; parallixCheckout: boolean; timingProfile: boolean;
}) {
  return facts.cgroup && !facts.hosted && facts.coveredEarlyCi && facts.parallixCheckout && !facts.timingProfile;
}

interface Prepared { host: string; workload: RemoteBatch | null; reason: string }
interface SelectionOptions {
  hosts?: readonly string[];
  waitMs?: number;
  prepare?: typeof prepareWholeRemoteBatch;
}

/**
 * Place the whole batch on the first of kub and kub2 that accepts it. The
 * workstation is requested only after every remote declined or the bounded
 * wait ended, so an idle workstation never wins the startup race.
 */
export async function selectEarlyCiHost(
  plan: TestRunPlan, destination: string, operatorHome: string, admitLocal: ReturnType<typeof localTestWorkloadAdmission>,
  options: SelectionOptions = {},
) {
  const { hosts = EARLY_CI_REMOTE_HOSTS, waitMs = REMOTE_PLACEMENT_WAIT_MS, prepare = prepareWholeRemoteBatch } = options;
  const localStop = new AbortController();
  const remotes = hosts.map(host => {
    const stop = new AbortController();
    let reason = 'declined';
    const ready: Promise<Prepared> = prepare(plan, destination, operatorHome, host, stop.signal, text => { reason = text; })
      .then(workload => ({ host, workload, reason }), (error: unknown) => ({
        host, workload: null, reason: error instanceof Error ? error.message : String(error),
      }));
    return { host, stop, ready };
  });
  const interrupt = () => {
    localStop.abort();
    for (const remote of remotes) { remote.stop.abort(); }
  };
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', interrupt);
  const detach = () => {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
  };
  const closeRemotes = async (keep?: string) => {
    await Promise.all(remotes.filter(remote => remote.host !== keep).map(async remote => {
      remote.stop.abort();
      try { await (await remote.ready).workload?.close(); } catch (error) { console.error(error); }
    }));
  };
  try {
    const reasons = new Map<string, string>();
    let timer: NodeJS.Timeout | undefined;
    const winner = await new Promise<Prepared | null>(resolve => {
      let pending = remotes.length;
      timer = setTimeout(() => {
        for (const remote of remotes) {
          if (!reasons.has(remote.host)) { reasons.set(remote.host, `no answer within ${waitMs} ms`); }
        }
        resolve(null);
      }, waitMs);
      if (!pending) { resolve(null); }
      for (const remote of remotes) {
        void remote.ready.then(result => {
          if (result.workload) { resolve(result); return; }
          if (!reasons.has(result.host)) { reasons.set(result.host, result.reason); }
          if (--pending === 0) { resolve(null); }
        });
      }
    }).finally(() => clearTimeout(timer));
    if (winner?.workload) {
      console.error(`[early CI] selected host=${winner.host}`);
      const { workload } = winner;
      const pendingCleanup = closeRemotes(winner.host);
      return { kind: 'remote' as const, host: winner.host, workload, async run() {
        try { await workload.run(); } finally { await pendingCleanup; detach(); }
      } };
    }
    // Cancelled workers settle in the background so teardown never delays local dispatch.
    // The caller awaits `settled` before exiting so no probe scratch outlives the run.
    const settled = closeRemotes();
    if (localStop.signal.aborted) { throw new Error('Early CI placement interrupted'); }
    const fallback = [...reasons].map(([host, reason]) => `${host}: ${reason}`).join('; ') || 'no remote hosts';
    console.error(`[early CI] selected host=workstation fallback=${fallback}`);
    // Cancellation stays armed until the workstation admission settles.
    const workload = await admitLocal(localStop.signal);
    detach();
    if (localStop.signal.aborted) {
      await workload?.release();
      throw new Error('Early CI placement interrupted');
    }
    return { kind: 'local' as const, host: 'workstation', workload, settled };
  } catch (error) {
    interrupt();
    await closeRemotes();
    detach();
    throw error;
  }
}
