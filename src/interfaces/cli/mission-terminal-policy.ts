import { reviewExplicitSlug } from '../../domain/review-cli-options.js';
import { parseIntegrateCliRequest } from './integrate.js';
import { parseRebaseCliRequest } from './rebase.js';
import { MISSION_TERMINAL_COMMANDS } from './runtime.js';

export function missionTerminalRequest(command: string, args: readonly string[]): { slug?: string } | null {
  if (!MISSION_TERMINAL_COMMANDS.has(command) || args.includes('--help') || args.includes('--json')) { return null; }
  const slug = commandSlug(command, args);
  return slug ? { slug } : {};
}

/** Use the same target for routing and terminal attribution. Option values
 * and the positional area of verify never identify a Mission. */
export function commandSlug(command: string, args: readonly string[]): string | undefined {
  if (command === 'review') { return reviewExplicitSlug(args); }
  if (command === 'integrate') { return parseIntegrateCliRequest([...args]).explicitSlug; }
  if (command === 'rebase') { return parseRebaseCliRequest([...args]).explicitSlug; }
  return command !== 'verify' && args[0] && !args[0].startsWith('-') ? args[0] : undefined;
}
