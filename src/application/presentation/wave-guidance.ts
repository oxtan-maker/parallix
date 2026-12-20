import type { WaveChildStanding } from '../../domain/mission-wave.js';

/** One wave child as an operator reads it: its standing plus the prerequisites it was split with. */
export interface WaveChildReadback {
  readonly id: string;
  readonly dependencies: readonly string[];
  readonly standing?: WaveChildStanding;
}

/** The single command that advances this child, or null when none does yet. */
function childCommand(standing: WaveChildStanding | undefined): string | null {
  if (!standing) { return null; }
  if (standing.state === 'pending') { return `px draft ${standing.id}`; }
  if (standing.state === 'underway') { return standing.status === 'refined' ? `px active ${standing.id}` : `px status ${standing.id}`; }
  return null;
}

/** One status line per child: what it waits on, or the command that advances it. */
export function waveChildLine(child: WaveChildReadback): string {
  const { standing } = child;
  const prerequisites = child.dependencies.length ? `depends on: ${child.dependencies.join(', ')}` : 'no prerequisites';
  if (!standing) { return `${child.id} (${prerequisites}; draft with: px draft ${child.id})`; }
  if (standing.state === 'landed') { return `${child.id} (landed)`; }
  if (standing.state === 'blocked') { return `${child.id} (${prerequisites}; blocked until ${standing.waitingOn.join(', ')} lands)`; }
  if (standing.state === 'underway') { return `${child.id} (${standing.status}; ${childCommand(standing) === `px active ${child.id}` ? 'start with' : 'follow with'}: ${childCommand(standing)})`; }
  return `${child.id} (${child.dependencies.length ? 'prerequisites landed' : 'no prerequisites'}; draft with: ${childCommand(standing)})`;
}

/**
 * The action offered after a split or a repeated parent draft. A wave parent is
 * never activated or drafted again, so the operator is pointed at a child, or
 * told what the wave is waiting for.
 */
export function waveNextStep(parent: string, children: readonly WaveChildReadback[]): { readonly command: string | null; readonly text: string } {
  const standings = children.flatMap(child => child.standing ? [child.standing] : []);
  const advance = standings.map(childCommand).find((command): command is string => command !== null);
  if (advance) { return { command: advance, text: `Next: ${advance}` }; }
  if (standings.length > 0 && standings.every(standing => standing.state === 'landed')) {
    return { command: null, text: `Every child of ${parent} has landed; nothing is left to draft. The planning parent stays in backlog.` };
  }
  const waiting = [...new Set(standings.flatMap(standing => standing.state === 'blocked' ? standing.waitingOn : []))];
  return { command: `px status ${parent}`, text: `Waiting: ${waiting.join(', ') || 'children'} must land first. Check with px status ${parent}.` };
}
