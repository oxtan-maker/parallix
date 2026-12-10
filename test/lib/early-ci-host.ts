import { prepareWholeRemoteBatch } from './covered-early-ci-runner.js';
import { EARLY_CI_REMOTE_HOSTS, remoteHostAliases } from './kub2-covered-ssh.js';
import type { localTestWorkloadAdmission } from './local-test-workload.js';
import type { TestRunPlan } from './test-run-plan.js';

/** Queue independently on the prepared hosts and start only the first available workload. */
export async function selectEarlyCiHost(
  plan: TestRunPlan, destination: string, operatorHome: string, admitLocal: ReturnType<typeof localTestWorkloadAdmission>,
) {
  const localStop = new AbortController();
  const remotes = remoteHostAliases(process.env[EARLY_CI_REMOTE_HOSTS] ?? 'kub2').map(host => {
    const stop = new AbortController();
    const ready = prepareWholeRemoteBatch(plan, destination, operatorHome, host, stop.signal)
      .then(workload => workload ? { kind: 'remote' as const, host, workload } : null);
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
  const local = admitLocal(localStop.signal).then(workload => ({ kind: 'local' as const, host: 'workstation', workload }));
  const closeRemotes = async (keep?: string) => {
    await Promise.all(remotes.filter(remote => remote.host !== keep).map(async remote => {
      remote.stop.abort();
      try { await (await remote.ready)?.workload.close(); } catch (error) { console.error(error); }
    }));
  };
  try {
    type Placement = Awaited<typeof local> | NonNullable<Awaited<(typeof remotes)[number]['ready']>>;
    const available = remotes.map(remote => remote.ready.then<Placement>(result => result ?? local));
    const winner = await Promise.race([local, ...available]);
    console.error(`[early CI] selected host=${winner.host}`);
    if (winner.kind === 'local') {
      void closeRemotes().finally(detach);
      return winner;
    }
    const pendingCleanup = closeRemotes(winner.host);
    localStop.abort();
    await local.then(result => result.workload?.release(), () => undefined);
    return { ...winner, async run() {
      try { await winner.workload.run(); } finally { await pendingCleanup; detach(); }
    } };
  } catch (error) {
    interrupt();
    await Promise.allSettled([
      local.then(result => result.workload?.release()),
      closeRemotes(),
    ]);
    detach();
    throw error;
  }
}
