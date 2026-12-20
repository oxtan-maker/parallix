import * as fmt from '../../application/presentation/cli-format.js';
import { missionId } from '../../domain/mission.js';

export function flag(args: readonly string[], name: string): string | null {
  const index = args.lastIndexOf(name);
  return index < 0 ? null : args[index + 1] ?? null;
}

export function flags(args: readonly string[], name: string): string[] {
  const values: string[] = [];
  for (const [index, arg] of args.entries()) {
    if (arg === name) {
      const value = args[index + 1];
      if (value === undefined || value.startsWith('--')) { fail(`${name} needs a value`); }
      values.push(value);
    }
  }
  return values;
}

export function fail(message: string): never { throw new Error(message); }
export function requireOperator(direct: boolean, operation = 'Checkpoint correction'): void {
  if (!direct) { fail(`${operation} requires a direct operator invocation`); }
}
export function required(args: readonly string[], name: string): string {
  const value = flag(args, name);
  if (value === null || value.startsWith('--')) { fail(`${name} <value> is required`); }
  return value;
}
export function output(value: unknown): void { fmt.log.plain(JSON.stringify(value, null, 2)); }

// Never silently turn a legacy conditional write into an unconditional one.
export function rejectVersionFlag(args: readonly string[]): void {
  if (args.some(arg => arg === '--expected-version' || arg.startsWith('--expected-version='))) {
    fail('Unsupported option --expected-version. Check the current mission with px status before retrying.');
  }
}

export function request(
  args: readonly string[], operation: string, resolveSlug: (_explicit?: string) => string | null,
  capability: 'mission:context' | 'checkpoint:record' | 'checkpoint:correct' = 'mission:context',
) {
  rejectVersionFlag(args);
  // Infer from the checkout only when the caller supplied no target.
  const targets = flags(args, '--slug');
  if (targets.length > 1 || args.some(arg => arg.startsWith('--slug='))) {
    fail('Supply a single --slug <slug> to select a Mission');
  }
  const slug = resolveSlug(targets[0]);
  if (!slug) { fail('no mission slug: run inside the mission worktree or pass --slug <slug>'); }
  return { operationId: `px-${operation}-${slug}`, missionId: missionId(slug), capabilities: new Set([capability]) };
}

export function unwrap<T>(outcome: { status: string; error?: { message?: string }; value?: T }, what: string): T {
  if (outcome.status !== 'completed') { fail(outcome.error?.message ?? `${what} failed`); }
  return outcome.value as T;
}

export function helped(args: readonly string[], help: string): boolean {
  if (args.includes('--help') || args.includes('-h')) { fmt.log.plain(help); return true; }
  return false;
}
