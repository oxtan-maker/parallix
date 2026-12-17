/** Shared review CLI vocabulary and independent operator purposes. */
export const REVIEW_OPTIONS = {
  '--status': { value: null, purpose: 'Inspect the recorded Review without running agents.' },
  '--verify': { value: null, purpose: "Check review preparation readiness without submitting." },
  '--submit': { value: null, purpose: "Perform review preparation without entering the autonomous loop." },
  '--push': { value: null, purpose: 'Push the current review branch and refresh its PR.' },
  '--force': { value: null, purpose: 'Allow an explicit force push with --push.' },
  '--comments': { value: null, purpose: 'Read provider comments.' },
  '--comment': { value: 'text', purpose: 'Post a provider comment.' },
  '--comment-file': { value: 'path', purpose: 'Read a provider comment from a file.' },
  '--submit-review': { value: 'outcome', purpose: 'Record a review decision or post a provider comment.' },
  '--message': { value: 'text', purpose: 'Supply feedback for the decision or provider comment.' },
  '--message-file': { value: 'path', purpose: 'Read feedback from a file.' },
  '--finding': { value: 'id', purpose: 'Name a finding in a request for changes.' },
  '--summary': { value: 'text', purpose: 'Describe the preceding finding.' },
  '--location': { value: 'path', purpose: 'Locate the preceding finding.' },
  '--expected-version': { value: 'version', purpose: 'Pin the Mission version for a review decision.' },
  '--slug': { value: 'slug', purpose: 'Identify the Mission explicitly.' },
  '--close': { value: null, purpose: 'Close the mission PR without merging.' },
  '--implementer': { value: 'agent', purpose: 'Override the implementer for this review.' },
  '--reviewer': { value: 'agent', purpose: 'Prefer this reviewer first, including when resuming review.' },
  '--focus': { value: 'focus', purpose: 'Choose the reviewer prompt focus.' },
  '--poll-timeout-seconds': { value: 'seconds', purpose: 'Bound provider polling for this invocation.' },
  '--dry-run': { value: null, purpose: 'Preview without launching agents or acknowledging recovery.' },
  '--reset': { value: null, purpose: 'Explicitly reset recorded loop state before review.' },
  '--verbose': { value: null, purpose: 'Print detailed review and polling diagnostics.' },
  '--actor': { value: 'name', purpose: 'Attribute a decision or direct operator recovery to a named actor.' },
  '--no-gate': { value: null, purpose: 'Use the explicit readiness/submit gate bypass supported by those operations.' },
  '--reconcile-review': { value: null, purpose: "Reconcile an interrupted first review preparation using explicit PR identity." },
  '--branch': { value: 'branch', purpose: "Name the interrupted review preparation branch." },
  '--target': { value: 'branch', purpose: "Name the interrupted review preparation target." },
  '--revision': { value: 'revision', purpose: "Pin the interrupted review preparation revision." },
  '--eligible-reviewer': { value: 'agent', purpose: "Supply an eligible reviewer when reconciling review preparation." },
} as const;

export const REVIEW_FLAGS: ReadonlySet<string> = new Set(Object.keys(REVIEW_OPTIONS));
export const REVIEW_VALUE_FLAGS: ReadonlySet<string> = new Set(Object.entries(REVIEW_OPTIONS).filter(([, option]) => option.value !== null).map(([flag]) => flag));
const reviewOptionUsage = Object.entries(REVIEW_OPTIONS).map(([flag, option]) => `[${flag}${option.value ? ` <${option.value}>` : ''}]`);
export const REVIEW_USAGE = reviewOptionUsage.reduce((usage, option) => {
  const lastLine = usage.slice(usage.lastIndexOf('\n') + 1);
  return `${usage}${lastLine.length + option.length + 1 > 100 ? '\n    ' : ' '}${option}`;
}, 'px review');

/** Find the slug without mistaking a selector value for a positional argument. */
export function reviewExplicitSlug(args: readonly string[]): string | undefined {
  const slugFlag = args.findIndex(arg => arg === '--slug' || arg.startsWith('--slug='));
  if (slugFlag !== -1) {
    const value = args[slugFlag].startsWith('--slug=') ? args[slugFlag].slice(7) : args[slugFlag + 1];
    if (!value || value.startsWith('--')) { throw new Error('--slug requires a Mission slug'); }
    return value;
  }
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (!arg.startsWith('--')) { return arg; }
    if (!arg.includes('=') && REVIEW_VALUE_FLAGS.has(arg)) { index++; }
  }
  return undefined;
}
