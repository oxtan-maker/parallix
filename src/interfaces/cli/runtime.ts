#!/usr/bin/env node
import { reviewOperation } from '../../domain/review-command-policy.js';
import { REVIEW_USAGE } from '../../domain/review-cli-options.js';

/**
 * VisualBoard Parallix Coordination CLI
 * Canonical inbound CLI dispatcher.
 */

import type { RuntimeConfiguration } from '../../application/ports/configuration.js';
import * as fmt from '../../application/presentation/cli-format.js';
import { levenshteinDistance } from '../../application/presentation/cli-flags.js';

process.setSourceMapsEnabled(true);

// Fixed virtual-state → canonical-command invariants for alias derivation.
const STATE_COMMAND_MAP: Record<string, string> = {
  ready: 'draft',
  approved: 'integrate',
  done: 'integrate',
};

export const KNOWN_COMMANDS: string[] = [
  'verify-env',
  'verify',
  'setup',
  'setup-review',
  'draft',
  'active',
  'stop',
  'recover',
  'status',
  'lead',
  'goal',
  'repro',
  'provenance',
  'scope',
  'gate',
  'criterion',
  'mission',
  'depends',
  'nel',
  'checkpoint',
  'assign',
  'unassign',
  'resolve',
  'review',
  'integrate',
  'cancel',
  'resolve-conflict',
  'import-legacy',
  'audit-legacy',
  'migrate-legacy-adhoc-ids',
  'rebase',
  'stats',
  'aliases',
  'config',
  'diff',
  'history',
  'attach',
  'ui',
  'web',
];

const READ_ONLY_COMMANDS = new Set(['config', 'ui', 'web', 'audit-legacy', 'history', 'attach']);
export const MISSION_TERMINAL_COMMANDS = new Set(['active', 'review', 'integrate', 'recover', 'verify']);

export type Command = (_args: string[], _options?: Record<string, unknown>) => unknown;

// Derives the command-alias table from state-map.json and fixed parallix invariants.
// Users only maintain state-map.json; aliases update automatically.
export function deriveAliases(options: unknown = {}): Record<string, string> {
  const stateMap = options && typeof options === 'object'
    ? options as Record<string, unknown>
    : {};
  const aliases = { ...STATE_COMMAND_MAP };
  for (const [virtual, actual] of Object.entries(stateMap)) {
    if (typeof actual === 'string' && actual !== virtual && STATE_COMMAND_MAP[virtual]) {
      aliases[actual] = STATE_COMMAND_MAP[virtual];
    }
  }
  return aliases;
}

export function resolveAlias(command: string, aliases: Record<string, string> = deriveAliases()): string | null {
  return Object.prototype.hasOwnProperty.call(aliases, command) ? aliases[command] : null;
}

export function printAliases(aliases: Record<string, string>, logFn: (_message: string) => void = fmt.log.plain): void {
  const entries = Object.entries(aliases).sort(([a], [b]) => a.localeCompare(b));
  if (entries.length === 0) {
    logFn('No aliases configured.');
    return;
  }
  logFn(fmt.bold('alias                         canonical'));
  logFn(fmt.bold('---                           ---'));
  for (const [alias, canonical] of entries) {
    logFn(`${alias.padEnd(30)}${canonical}`);
  }
}

export interface MainOptions {
  existsSyncFn?: (_path: string) => boolean;
  cwdFn?: () => string;
  ensureStandaloneGitRepoFn?: (_rootDir: string) => { failed?: boolean; initialized?: boolean; message?: string; branch?: string };
  commandFns?: Partial<Record<string, Command>>;
  printUsageFn?: typeof printUsage;
  exitFn?: (_code?: number) => void;
  errorFn?: (_message: string) => void;
  logFn?: (_message: string) => void;
  loadAliasesFn?: (_options: { readonly rootDir?: string }) => Record<string, string>;
  isInteractiveTTYFn?: () => boolean;
  runtime: Pick<RuntimeConfiguration, 'ci' | 'noTui'>;
  product?: { name: string; version: string };
}

/**
 * Returns whether bare `px` should open the interactive board. Both terminal
 * streams are required so pipes and redirected output retain their historical
 * usage output; CI and PARALLIX_NO_TUI=1 deliberately preserve that fallback.
 */
export function shouldLaunchDefaultUi({
  isInteractiveTTY,
  stdinIsTTY = Boolean(process.stdin.isTTY),
  stdoutIsTTY = Boolean(process.stdout.isTTY),
  runtime,
}: {
  isInteractiveTTY?: boolean;
  stdinIsTTY?: boolean;
  stdoutIsTTY?: boolean;
  runtime: Pick<RuntimeConfiguration, 'ci' | 'noTui'>;
}): boolean {
  const terminalIsInteractive = isInteractiveTTY ?? (stdinIsTTY && stdoutIsTTY);
  return terminalIsInteractive && !runtime.ci && !runtime.noTui;
}

async function launchDefaultUi(commandFns: MainOptions['commandFns']) {
  const command = commandFns && Object.prototype.hasOwnProperty.call(commandFns, 'ui')
    ? commandFns.ui
    : undefined;
  if (typeof command !== 'function') {
    throw new Error('CLI command registry is not configured');
  }
  await command([], { command: 'ui' });
}

async function runKnownCommand(command: string, commandFn: Command | undefined, args: string[], options: {
  cwdFn: () => string;
  ensureStandaloneGitRepoFn: NonNullable<MainOptions['ensureStandaloneGitRepoFn']>;
  errorFn: NonNullable<MainOptions['errorFn']>;
  logFn: NonNullable<MainOptions['logFn']>;
  exitFn: NonNullable<MainOptions['exitFn']>;
}) {
  const { cwdFn, ensureStandaloneGitRepoFn, errorFn, logFn, exitFn } = options;
  // Rebase requires a registered Mission checkout and workflow owner.
  const reviewDecision = command === 'review' && reviewOperation(args.slice(1)) === 'submitReview';
  if (!READ_ONLY_COMMANDS.has(command) && command !== 'rebase' && !reviewDecision) {
    const initResult = ensureStandaloneGitRepoFn(cwdFn());
    if (initResult && initResult.failed) {
      errorFn(fmt.status('FAIL', `Git init: ${initResult.message}`));
      exitFn(1);
      return;
    }
    if (initResult && initResult.initialized) {
      logFn(fmt.status('INFO', `Initialized git repository for standalone parallix in ${cwdFn()} (branch ${initResult.branch || 'main'}).`));
    }
  }
  if (typeof commandFn === 'function') {
    // Forward the dispatcher's error function so a nested command's published
    // refusal reaches the caller's RunOptions.error capture instead of the
    // command's default formatter (PX-0109).
    await commandFn(args.slice(1), { command, exitFn, exit: exitFn, errorFn });
    return;
  }
  errorFn(fmt.status('FAIL', `Command module '${command}' does not export a function.`));
  exitFn(1);
}

function reportUnknownCommand(command: string, printUsageFn: NonNullable<MainOptions['printUsageFn']>, errorFn: NonNullable<MainOptions['errorFn']>, exitFn: NonNullable<MainOptions['exitFn']>) {
  errorFn(fmt.status('FAIL', `Unknown command: ${command}`));
  const suggestion = suggestCommand(command);
  if (suggestion) {
    errorFn(fmt.status('INFO', `Did you mean: px ${suggestion}${buildSuggestionSuffix(suggestion)}`));
  }
  printUsageFn();
  exitFn(1);
}

function runtimeDependencies(options: MainOptions) {
  const {
    cwdFn = () => process.cwd(),
    ensureStandaloneGitRepoFn = (): { failed?: boolean; initialized?: boolean; message?: string; branch?: string } => ({}),
    printUsageFn = printUsage,
    exitFn = process.exit,
    errorFn = fmt.log.plainError,
    logFn = fmt.log.plain,
    loadAliasesFn = deriveAliases,
    isInteractiveTTYFn = () => Boolean(process.stdin.isTTY && process.stdout.isTTY),
    runtime,
    product = { name: 'parallix', version: 'development' },
  } = options;
  return { cwdFn, ensureStandaloneGitRepoFn, printUsageFn, exitFn, errorFn, logFn, loadAliasesFn, isInteractiveTTYFn, runtime, product };
}

const operatorHelp: Record<string, string> = {
  'status': `status [<slug>] [--json]  Read the Mission contract, checkpoints, review, recovery and PR. Omit the slug in its worktree. Use --json for structured output.`,
  'lead': `lead [<slug>...] [--once] [--poll <s>] [--budget <n>] [--dry-run]  Work active, review, and integration missions from the board's needs-attention queue; refined missions stay for operator activation. Press the action each item offers, then give a stuck mission a fresh agent in its worktree. Attempts are per failure; integration landing stays human-owned. Judgment consults the configured decision provider before fresh recovery, with finite budgets and current-state admission. Keeps watching until stopped (default poll 60 seconds); --once takes a single pass and exits.`,
  'import-legacy': `import-legacy [--dry-run] [--existing-only] [--reconcile-checkpoints]  Explicit one-way import of the legacy Backlog Markdown tree into the existing Mission aggregate. Use --existing-only to refresh imported missions without ingesting native missions or future backlog inputs. Commit any refreshed task-body archive before status or audit. The reconciliation flag uses committed provenance to replace disputed historical checkpoint rows; normal imports never overwrite them.`,
};

function operatorHelpRequested(args: string[]) {
  return args.length === 2 && args[1] === '--help' && Object.hasOwn(operatorHelp, args[0]);
}

async function main(args: string[], options: MainOptions) {
  const { cwdFn, ensureStandaloneGitRepoFn, printUsageFn, exitFn, errorFn, logFn, loadAliasesFn, isInteractiveTTYFn, runtime, product } = runtimeDependencies(options);

  const command = args[0];

  if (command === '--version' || command === '-v') {
    logFn(product.name + '@' + product.version);
    exitFn(0);
    return;
  }

  if (!command && shouldLaunchDefaultUi({ isInteractiveTTY: isInteractiveTTYFn(), runtime })) {
    await launchDefaultUi(options.commandFns);
    return;
  }

  if (!command || command === 'help' || command === '--help' || command === '-h') {
    printUsageFn();
    exitFn(0);
    return;
  }

  if (operatorHelpRequested(args)) {
    logFn('Usage: px ' + operatorHelp[command]);
    exitFn(0);
    return;
  }

  if (command === 'aliases') {
    printAliases(loadAliasesFn({ rootDir: cwdFn() }), logFn);
    return;
  }

  // A static registry is deliberate: the canonical ESM bundle must not look
  // up first-party command modules from the filesystem at runtime. Tests can
  // provide an explicit command map without changing that production path.
  const commandFn = options.commandFns && Object.prototype.hasOwnProperty.call(options.commandFns, command)
    ? options.commandFns[command]
    : undefined;

  if (commandFn) {
    await runKnownCommand(command, commandFn, args, { cwdFn, ensureStandaloneGitRepoFn, errorFn, logFn, exitFn });
  } else {
    const aliases = loadAliasesFn({ rootDir: cwdFn() });
    const canonical = resolveAlias(command, aliases);
    if (canonical) {
      logFn(fmt.status('INFO', `Resolving alias ${command} → ${canonical}`));
      await main([canonical, ...args.slice(1)], { cwdFn, ensureStandaloneGitRepoFn, commandFns: options.commandFns, printUsageFn, exitFn, errorFn, logFn, loadAliasesFn, product, runtime });
      return;
    }

    reportUnknownCommand(command, printUsageFn, errorFn, exitFn);
  }
}

export function buildSuggestionSuffix(command: string): string {
  if (command === 'diff' || command === 'resolve-conflict') {
    return ' <slug>';
  }
  return '';
}

export function suggestCommand(input: string): string | null {
  if (!input) { return null; }
  const normalizedInput = input.toLowerCase();
  let best: { candidate: string; distance: number } | null = null;

  for (const candidate of KNOWN_COMMANDS) {
    const distance = levenshteinDistance(normalizedInput, candidate);
    if (distance > 2) { continue; }
    if (!best || distance < best.distance) {
      best = { candidate, distance };
    }
  }

  return best ? best.candidate : null;
}

export { levenshteinDistance };

export function printUsage(): void {
  fmt.log.plain(`
Usage: px <command> [args]

Active, review, rebase and integrate use the current mission branch. Pass a mission ID to work from another checkout.

${fmt.bold('Core Commands:')}
  draft <slug-or-intent> [--agent <family|agent:provider/model>]  Mission setup automation; --agent selects the draft agent family or a registered exact route, which the draft repair relaunches keep. A blocked route falls back to another eligible agent.
  active [<slug>] [--implementer <family|agent:provider/model>] [--reviewer <family>]  Run preflight and launch the execute agent. --implementer accepts a family or an exact route registered in workflow.config.json. The launch prefers that selection and falls back to another eligible agent when needed. --reviewer is the preferred first reviewer and may fall back to the next configured eligible independent family at runtime (omitted = automatic selection). Restrict review eligibility or resume with px review --reviewer <family> for manual control.
  review [options]  From the mission worktree, create or resume review and retained repair from Mission state; --status inspects without running review. Review launches follow the exact route recorded for the mission (Board review start or an explicitly selected implementer); a blocked route falls back to another eligible agent.
  integrate [<slug>] [--dry-run]  Record human approval and land when POMDP selects merge and recorded tests cover the candidate. Other verification actions return to the review workflow. --dry-run reports recorded readiness without writes.

${fmt.bold('Advanced Commands:')}
  verify-env            Diagnostic preflight: prints a USABLE / NOT USABLE verdict with remediation.
  verify [<area>]       Run the configured repository verification gate.
  setup                 Interactive setup wizard: writes config, optionally bootstraps Forgejo, and verifies the install.
  setup-review          Legacy Forgejo-only bootstrap for tokens, repo creation, and git review remote.
  stop [<slug>]        Stop the owned workflow; keep its Mission and retained history.
  recover <slug>        Reconcile an interrupted active task with its closed durable aggregate.
  ${operatorHelp['status']}
  goal set --goal <t> --why <t>       Record the Mission's goal and why; the first brief write.
  scope set --scope <t> [--out-of-scope <t> ...]  Bound a Mission that already has a goal.
  gate add|remove --command <cmd>     Declare or drop one verification gate.
  criterion add|remove --text <t>     Record or drop one success criterion.
  mission author|mark-complete       Author a complete draft or mark criteria complete; see px mission --help.
  split --child <title> ...          Split an authored Large Mission; see px split --help.
  risk-exception --reason <text>     Operator approval to keep one Large Mission whole.
  depends add|remove --on <slug>       Record or drop one Mission-to-Mission dependency; nothing enforces it.
  nel set --predicted <bucket>        Record the draft's predicted NEL bucket (Small|Medium|Large).
  repro set --test <path> | repro clear  Record the bug mission's red-to-green reproduction test.
  provenance set ... | provenance backfill <preview|apply> --input <json-file>  Record or backfill causal investigations.
  classification set --value <type>    Record ai_sdlc, user_value, or unknown on the Mission.
  checkpoint plan|unplan|record --name <CP-N> ...  Plan, drop an unevidenced checkpoint, or record Goal Check evidence.
        Reads: check [--json] reports read-only evidence readiness and blockers; history lists versions; round replays review-start state; read shows latest evidence.
        Writes: plan, unplan, or record --name <CP-N> ... plans, drops an unevidenced checkpoint, or records Goal Check evidence.
  assign --agent <family>             Set the Mission's assignee.
  unassign                            Clear the Mission's assignee.
  resolve --actor <f> --finding <id> --fixed <e>|--disputed <r>  Record the implementer's answer to each finding.
  ${operatorHelp['lead']}
  ${operatorHelp['import-legacy']}
  audit-legacy [--json]   Classify retired workflow files and report a fail-closed GO/NO-GO migration audit with eight counters.
  migrate-legacy-adhoc-ids  Rewrite every legacy \`parallix-adhoc-<…>\` mission id to a unique, repository-scoped \`px-<NNNN>\` id owned by the per-repository counter. Atomic, collision-safe, and rerun-safe; leaves no orphan reference.
  cancel <slug> --yes   Delete one mission's lifecycle rows from the operator database. Irreversible; usage statistics are kept and the branch and worktree stay for you to remove.
  resolve-conflict [<slug>]       Detect merge conflicts in the mission worktree and emit resolution guidance.
  rebase [<slug>] [--push]          Rebase mission branch onto the primary integration branch (main) with auto-resolution of mission-specific conflicts.
  diff [<slug>]                Compare the mission with its recorded base in the local diff tool.
  history [<slug>] list|search <pattern>|show <ref>  Bounded search of the Mission's retained agent-run history; results cite run:<id>:<stream>@<offset>+<length> references with coverage and omissions.
  attach [<slug>] [--read-only] [--list] [--close]  Attach to the persistent mission terminal (automatically available when tmux is installed); detach with Ctrl-b d.
  stats [<csv_file>|--csv-file <path>] [--today YYYY-MM-DD|--from YYYY-MM-DD --to YYYY-MM-DD] [--output <file>]  Print parallix weekly or range tables from the measurement database (<PARALLIX_HOME>/parallix.db); a named CSV is read-only legacy analysis.
  config                Print the effective configuration (built-in defaults merged with workflow.config.json). Read-only.
  ui                    Render the static Ink TUI board shell. Read-only; press q or Ctrl+C to exit.
  web [--host 127.0.0.1|::1] [--port <n>]  Serve the loopback-only local Board.
  aliases               Print the derived command-alias table (state-map virtual states → canonical commands).

${fmt.bold('Utility Commands:')}
  version, --version, -v  Print the package version, px path, package root, and Node version.
  shell-init [bash|zsh]   Print the shell integration snippet that cds your terminal into the next mission worktree on transitions.
  review-event <slug> --type <type> --actor <actor> --content <text> [--disposition <disposition>] [--timestamp <stamp>] [--skip-git]  Append a review-thread event for a mission.

${fmt.bold('Review options:')}
  ${REVIEW_USAGE}

${fmt.bold('Notes:')}
  - <slug> is optional if it can be inferred from the current branch, directory name, or git worktree.
  - When provided, <slug> MUST be the lowercase Backlog task key (e.g., architecture migration).
  - Mistyped parallix subcommands print the closest supported \`px ...\` suggestion when the match is unambiguous.
  - Run \`px stats --help\` for pre-integration stats preview examples.
  - In an interactive terminal, running \`px\` with no command opens the board; \`px ui\` remains available explicitly.
  - Set \`PARALLIX_NO_TUI=1\` to keep the previous no-command usage help behavior in an interactive terminal.
  - No npm dependencies — requires Node.js built-ins only.
`);
}

export { main };
