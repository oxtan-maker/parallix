import { renderClassifierStatistics } from '../../application/presentation/classifier-statistics.js';
import { renderVerificationModelStatistics, renderVerificationStatistics } from '../../application/presentation/verification-statistics.js';
import * as fmt from '../../application/presentation/cli-format.js';
import { createRangeWindow } from '../../application/services/statistics-row.js';
import type { StatsRow } from '../../application/services/statistics-row.js';
import type { StatsReportSelection } from '../../application/services/statistics-report-selection.js';
import type { StatsCommandUseCase } from '../../application/stats-command-use-case.js';

export interface StatsCommandOptions {
  readonly rootDir?: string;
  readonly log?: (_message: string) => unknown;
  readonly error?: (_message: string) => unknown;
  readonly exit?: (_code?: number) => unknown;
}

export interface StatsPresentation {
  renderWeekly(_rows: readonly StatsRow[], _options: { rootDir: string; selection: StatsReportSelection<StatsRow>; verbose: boolean }): string;
  renderRange(_rows: readonly StatsRow[], _options: { rootDir: string; selection: StatsReportSelection<StatsRow>; verbose: boolean }): string;
  renderMission(_rows: readonly StatsRow[], _mission: string, _options: { rootDir: string }): string;
  writeReport(_file: string, _report: string): void;
  cohorts(_args: string[], _options: StatsCommandOptions): Promise<void>;
}

export function printStatsUsage(log: (_message: string) => unknown = fmt.log.plain): void {
  log(`Usage: px stats [--today YYYY-MM-DD] [--from YYYY-MM-DD --to YYYY-MM-DD] [--output <file>] [--verbose]
       px stats cohorts [--by label|implementer|model|provider] [--min-sample <n>]
       px stats backfill [--recovery-inventory <json-file>] [--apply --isolated-copy <db-copy>] [--json]

Examples:
  px stats
  px stats --today 2026-05-18
  px stats --from 2026-05-01 --to 2026-05-31
  px stats architecture migration
  px stats --mission architecture migration
  px stats cohorts
  px stats cohorts --by implementer --min-sample 8

Notes:
  - The measurement DATABASE is the authority for statistics:
    <PARALLIX_HOME>/parallix.db. The command reads the database, and an
    unavailable database fails the command.
  - Pass a mission slug (e.g. architecture migration) or --mission <slug> to print a single
    mission broken down by phase (draft, execute, review, follow-up).
  - "px stats cohorts" compares completed missions along one experiment
    dimension. Every cohort figure is printed beside its sample size n, and a
    cohort with too few completed missions is marked low-sample rather than
    presented as a comparable result. Run "px stats cohorts --help" for detail.
  - "px stats backfill" previews historical evidence recovery. Its JSON output
    includes the analysis export. One-time measurement repair requires an exact
    operator-supplied recovery inventory; apply is restricted to an isolated
    database copy. Run "px stats backfill --help" for interpretation and safety details.
  - Workflow-owned stats datasets print the current/previous-week summary tables by default.
  - Reports use the machine local timezone. Current rolling 7 days include today
    and update with new deliveries; dates advance at local midnight. The previous
    7 days are the comparison. Explicit ranges include both local calendar dates.
    Bug counts and shares use these same periods and Mission labels.
  - --verbose prints the debugging detail the default report only counts (FLOW diagnostics, rebase stage
    facts, gate batches, revision comparisons, controlled profiling comparisons and profiling references)
    and the unknown observations the default report leaves out.
  - Use --from and --to together to print one inclusive arbitrary-range report.`);
}

export function createStatsCommand(useCase: Pick<StatsCommandUseCase<StatsRow>, 'execute'>, presentation: StatsPresentation) {
  return async (args: string[], options: StatsCommandOptions = {}): Promise<void> => {
    const log = options.log ?? fmt.log.plain;
    const error = options.error ?? fmt.log.plainError;
    const exit = options.exit ?? process.exit;
    const rootDir = options.rootDir ?? process.cwd();
    if (args[0] === 'cohorts') { await presentation.cohorts(args.slice(1), options); return; }
    if (args.includes('--help') || args.includes('-h')) { printStatsUsage(log); return; }
    const { outputFile, today, from, to, mission, verbose } = parseStatsArgs(args);
    const range = from !== null || to !== null;
    let report: string;
    try {
      assertStatsRange(mission, range, from, to);
      const result = await useCase.execute(statsReadRequest(mission, range, today, from, to));
      report = renderStatsResult(result, { mission, range, rootDir, verbose }, log, presentation);
    } catch (failure) {
      error(fmt.status('FAIL', failure instanceof Error ? failure.message : String(failure)));
      exit(1);
      return;
    }
    if (outputFile) {
      presentation.writeReport(outputFile, `${report}\n`);
      log(fmt.status('PASS', `Report written to ${outputFile}`));
    } else { log(report); }
  };
}

function assertStatsRange(mission: string | null, range: boolean, from: string | null, to: string | null): void {
  if (!mission && range) { createRangeWindow({ from: from || undefined, to: to || undefined }); }
}

function statsReadRequest(mission: string | null, range: boolean, today: string | Date, from: string | null, to: string | null): Parameters<StatsCommandUseCase<StatsRow>['execute']>[0] {
  return {
    mode: mission ? 'mission' : range ? 'range' : 'weekly',
    mission: mission ?? undefined, today, from: from || undefined, to: to || undefined,
  };
}

type StatsCommandResult = Awaited<ReturnType<StatsCommandUseCase<StatsRow>['execute']>>;
function renderStatsResult(result: StatsCommandResult, { mission, range, rootDir, verbose }: { mission: string | null; range: boolean; rootDir: string; verbose: boolean },
  log: (_message: string) => unknown, presentation: StatsPresentation): string {
  let report: string;
  if (mission) {
    report = presentation.renderMission(result.rows, mission, { rootDir });
  } else {
    log(fmt.status('INFO', `Loaded ${result.rows.length} measurements from the statistics database`));
    if (!result.selection) { throw new Error('Statistics report selection is missing.'); }
    report = range
      ? presentation.renderRange(result.rows, { rootDir, selection: result.selection, verbose })
      : presentation.renderWeekly(result.rows, { rootDir, selection: result.selection, verbose });
    if (result.selection.previous) {
      const windows = [result.selection.current.window, result.selection.previous.window] as const;
      report += `\n\n${renderClassifierStatistics(result.classifierStatistics ?? null, windows)}`;
    }

  }
  return `${report}\n\n${renderVerificationStatistics(result.verification, verbose ? 'verbose' : 'summary').join('\n')}\n\n${renderVerificationModelStatistics(result.verification).join('\n')}`;
}

const STATS_VALUE_FLAGS: Readonly<Record<string, 'mission' | 'outputFile' | 'today' | 'from' | 'to'>> = {
  '--mission': 'mission', '--output': 'outputFile', '--today': 'today', '--from': 'from', '--to': 'to',
};
const MISSION_SLUG_RE = /^[a-z][a-z0-9]*-\d+$/i;

export function parseStatsArgs(args: string[]) {
  const parsed: { outputFile: string | null; today: string | Date; from: string | null; to: string | null; mission: string | null; verbose: boolean } = {
    outputFile: null, today: new Date(), from: null, to: null, mission: null, verbose: false,
  };
  const positional: string[] = [];
  for (let i = 0;i < args.length;i += 1) {
    const arg = args[i];
    const field = STATS_VALUE_FLAGS[arg];
    if (field) {
      if (i + 1 < args.length) { parsed[field] = args[i + 1]; i += 1; }
      else if (field === 'from' || field === 'to') { parsed[field] = ''; i += 1; }
      continue;
    }
    if (arg === '--verbose') { parsed.verbose = true; continue; }
    if (!arg.startsWith('--')) { positional.push(arg); }
  }
  if (!parsed.mission && positional.length && MISSION_SLUG_RE.test(positional[0])) { parsed.mission = positional[0]; }
  return parsed;
}
