import { reviewOperation } from '../../domain/review-command-policy.js';
import type { ReviewInput } from '../../application/ports/workflow-operation.js';
import * as fs from 'fs';
import * as fmt from '../../application/presentation/cli-format.js';

export { REVIEW_FLAGS, REVIEW_VALUE_FLAGS } from '../../domain/review-cli-options.js';
import { REVIEW_FLAGS, REVIEW_VALUE_FLAGS } from '../../domain/review-cli-options.js';

export function unknownReviewFlags(args: string[]): string[] {
  const unknown: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (!arg.startsWith('--')) { continue; }
    const eq = arg.indexOf('=');
    const name = eq === -1 ? arg : arg.slice(0, eq);
    if (REVIEW_FLAGS.has(name)) {
      if (eq === -1 && REVIEW_VALUE_FLAGS.has(name) && args[i + 1] !== undefined) { i += 1; }
      continue;
    }
    unknown.push(name);
  }
  return unknown;
}

export function flagValue(args: readonly string[], flag: string): string | null {
  const inline = args.find(a => a.startsWith(`${flag}=`));
  if (inline) { return inline.slice(flag.length + 1) || null; }
  const idx = args.indexOf(flag);
  if (idx === -1) { return null; }
  const val = args[idx + 1];
  return !val || val.startsWith('--') ? null : val;
}

export function repeatedFlagValues(args: string[], flag: string): string[] {
  const values: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const value = args[index];
    if (value === flag && args[index + 1] && !args[index + 1].startsWith('--')) { values.push(args[index + 1]); }
    if (value.startsWith(`${flag}=`) && value.slice(flag.length + 1)) { values.push(value.slice(flag.length + 1)); }
  }
  return values;
}

export type ReadUtf8File = (_path: string, _encoding: 'utf8') => string;

export function readTextFlag(args: string[], inlineFlag: string, fileFlag: string, label: string, options: { readFileSync?: ReadUtf8File; error?: (_msg: string) => void; exit?: (_code: number) => void } = {}): string | null {
  const filePath = flagValue(args, fileFlag);
  if (filePath) {
    try { return (options.readFileSync || fs.readFileSync)(filePath, 'utf8').trimEnd(); }
    catch (err) { (options.error || fmt.log.plainError)(`Could not read ${label} from ${fmt.path(filePath)}: ${(err as Error).message}`); (options.exit || process.exit)(1); return null; }
  }
  return flagValue(args, inlineFlag);
}

/** The only review modes that can start a durable workflow. */
export function reviewWorkflowInput(args: readonly string[]): ReviewInput {
  const mode = reviewOperation(args);
  if (mode !== 'enter' && mode !== 'submit') { throw new Error('Review command cannot start a workflow'); }
  return {
    mode, implementer: flagValue(args, '--implementer') ?? undefined,
    reviewer: flagValue(args, '--reviewer') ?? undefined,
    focus: flagValue(args, '--focus') ?? undefined, actorName: flagValue(args, '--actor') ?? undefined,
    pollTimeout: flagValue(args, '--poll-timeout-seconds') ?? undefined,
    reset: args.includes('--reset'), verbose: args.includes('--verbose'), noGate: args.includes('--no-gate'),
  };
}
