import * as fmt from '../../application/presentation/cli-format.js';
import {
  attentionDetail,
  DEFAULT_POLL_MS,
  isLeadLane,
  RECOVERY_BUDGET,
  superviseFleet,
  type MissionSupervision,
  type SupervisorPort,
  type SupervisionOutcome,
} from '../../application/recovery-supervisor.js';

/** The verdict tag shown beside each supervision result, keyed by outcome. */
const SUPERVISION_LABELS: Record<SupervisionOutcome, string> = {
  escalated: 'FAIL',
  cleared: 'PASS',
  human: 'INFO',
  open: 'INFO',
};

/** One supervision result, one line: outcome, mission, summary. */
export function formatSupervision(result: MissionSupervision): string {
  const label = SUPERVISION_LABELS[result.outcome];
  return fmt.status(label, `${result.outcome.padEnd(9)} ${fmt.slug(result.missionId)}  ${result.summary}`);
}

/** The evidence behind an escalation, indented under its mission. */
function formatSteps(result: MissionSupervision): string[] {
  return result.steps.map((step) => `    - ${step}`);
}

/** Parse the `px lead` flags and mission slugs out of argv. */
function parseLeadArgs(args: string[]): {
  missions: string[];
  dryRun: boolean;
  once: boolean;
  budget: number;
  pollMs: number;
} {
  const missions: string[] = [];
  let dryRun = false;
  let once = false;
  let budget = RECOVERY_BUDGET;
  let pollMs = DEFAULT_POLL_MS;
  let index = 0;
  while (index < args.length) {
    const arg = args[index];
    if (arg === '--dry-run') { dryRun = true; index += 1; }
    else if (arg === '--once') { once = true; index += 1; }
    else if (arg === '--budget') {
      const value = Number(args[index + 1]);
      if (!Number.isInteger(value) || value < 0) { throw new Error('--budget takes a non-negative whole number'); }
      budget = value;
      index += 2;
    } else if (arg === '--poll') {
      const value = Number(args[index + 1]);
      if (!Number.isFinite(value) || value <= 0) { throw new Error('--poll takes a number of seconds'); }
      pollMs = value * 1000;
      index += 2;
    } else if (arg.startsWith('--')) { throw new Error(`Unknown lead option: ${arg}`); }
    else { missions.push(arg); index += 1; }
  }
  return { missions, dryRun, once, budget, pollMs };
}

/** `--dry-run`: print the queue and act on none of it. */
async function runDryRun(
  port: SupervisorPort,
  missions: string[],
  logFn: (_message: string) => void,
): Promise<void> {
  const queue = (await port.attention())
    .filter((item) => isLeadLane(item.lane) && (missions.length === 0 || missions.includes(item.missionId)));
  if (queue.length === 0) {
    return reportEmptyQueue(port, missions, logFn);
  }
  for (const item of queue) {
    const offer = item.action?.operatorOnly ? `${item.action.display} (operator action)`
      : item.action?.display ?? (item.owned || item.working || item.waiting ? 'waiting for settlement' : 'operator attention');
    logFn(fmt.status('INFO', `${fmt.slug(item.missionId)} — lane ${item.lane}; `
      + `${attentionDetail(item.reason)}; board offers ${offer}`));
  }
}

async function reportEmptyQueue(port: SupervisorPort, missions: readonly string[], logFn: (_message: string) => void): Promise<void> {
  let waiting = false;
  for (const mission of missions) {
    const liveness = await port.liveness(mission)
      .catch(() => ({ working: false, waiting: true, detail: 'the current work could not be confirmed' }));
    if (!liveness.working && !liveness.waiting) { continue; }
    waiting = true;
    logFn(fmt.status('INFO', `${fmt.slug(mission)} is waiting on owned work. ${liveness.detail ?? 'Wait for it to settle.'}`));
  }
  if (!waiting) { logFn(fmt.status('INFO', 'The board asks for attention on nothing: no missions to supervise.')); }
}

/**
 * `px lead [--once] [--poll <seconds>] [--budget <n>] [--dry-run] [<mission>…]`
 * — work down the board's "needs your attention" queue (ADR 0059).
 *
 * The queue is the work list: whatever the board asks a human to look at, the
 * supervisor looks at, in the board's own order, re-reading it every pass. For
 * each item it presses the action the board advertises — the same command an
 * operator would — and when that does not clear the item, starts a fresh agent
 * in the mission worktree to work out why. Attempts are counted per failure
 * (`--budget`, 2 by default); a failure that survives them is escalated with
 * what was observed.
 *
 * An item that asks for integration is left on the board for human landing.
 *
 * Without `--once` the run keeps watching, polling every `--poll` seconds,
 * until the operator stops it; `--once` takes a single pass and exits.
 * `--dry-run` prints the queue and acts on none of it, and naming missions
 * narrows the run to those.
 */
export function createLeadCommand(
  port: SupervisorPort,
  logFn: (_message: string) => void = fmt.log.plain,
) {
  return async (args: string[] = []) => {
    const interruption = new AbortController();
    const interrupt = () => interruption.abort();
    process.on('SIGINT', interrupt); process.on('SIGTERM', interrupt);
    try {
      const { missions, dryRun, once, budget, pollMs } = parseLeadArgs(args);

      for (const mission of missions) {
        if (!await port.missionExists(mission)) { throw new Error(`Unknown mission: ${mission}`); }
      }

      if (dryRun) { await runDryRun(port, missions, logFn); return 0; }

      let lastReported = '';
      const results = await superviseFleet(port, {
        signal: interruption.signal,
        budget,
        once,
        keepWatching: !once,
        pollMs,
        ...(missions.length > 0 ? { missions } : {}),
        // Report changes, not every poll: a mission awaiting human integration can sit
        // unchanged for hours without spamming the terminal.
        onPass: (pass, board) => {
          const signature = board.map((result) => `${result.missionId}|${result.outcome}|${result.summary}`).join('\n');
          if (signature === lastReported) { return; }
          lastReported = signature;
          logFn(fmt.status('INFO', `pass ${pass}: ${board.length} mission(s) on the attention queue`));
          if (!once) {
            for (const result of board) { logFn(formatSupervision(result)); }
          }
        },
        onBoardReadFailure: (error) => logFn(fmt.status('FAIL', error.message)),
      });
      if (interruption.signal.aborted) {
        logFn(fmt.status('INFO', 'Lead supervision interrupted; forwarded commands report owned-work settlement. Inspect px history <slug> list; use px stop <slug> for any pending work.'));
        return 130;
      }
      if (results.length === 0) {
        await reportEmptyQueue(port, missions, logFn);
        return 0;
      }

      return reportLeadResults(results, once, logFn);
    } finally { process.removeListener('SIGINT', interrupt); process.removeListener('SIGTERM', interrupt); }
  };
}

function reportLeadResults(results: Awaited<ReturnType<typeof superviseFleet>>, once: boolean, logFn: (_message: string) => void): number {
  let escalated = false;
  for (const result of results) {
    if (once || result.outcome === 'escalated') { logFn(formatSupervision(result)); }
    if (result.outcome === 'escalated') { escalated = true; }
    // A one-pass run has no later opportunity to report a pending or failed step.
    if (result.outcome === 'escalated' || once && result.outcome === 'open') {
      for (const line of formatSteps(result)) { logFn(line); }
    }
  }
  return escalated ? 1 : 0;
}
