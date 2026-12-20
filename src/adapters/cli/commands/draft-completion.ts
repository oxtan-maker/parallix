

import { draftMissionServices, type DraftLog } from './draft-adapter-types.js';

import type { DraftWorkflowContext } from '../../../application/ports/cli-workflows.js';
import * as fmt from '../../../application/presentation/cli-format.js';
import { formatElapsed } from '../../agents/agents.js';

import { missionBranchName } from '../../filesystem/mission-utils.js';

import { missionId, type Mission } from '../../../domain/mission.js';
import { waveChildStandings } from '../../../domain/mission-wave.js';
import { waveChildLine, waveNextStep, type WaveChildReadback } from '../../../application/presentation/wave-guidance.js';

/**
 * Two-column detail rows for the draft header and summary. `fmt.table` pads its
 * final column, which leaves trailing whitespace on every line an operator
 * copies out of the terminal, so these rows pad only the label.
 */
export function detailRows(rows: string[][]): string {
  const width = Math.max(...rows.map(([label]) => label.length));
  return rows.map(([label, value]) => `  ${fmt.dim(label.padEnd(width))}  ${value}`).join('\n');
}

/**
 * Digest of the drafted contract for the closing summary: the goal, and how
 * many success criteria, planned checkpoints and gates the operator is about to hold an implementer
 * to, read from the recorded Mission. Presentation only — an unreadable Mission
 * yields an empty digest rather than a new failure mode (mission stop rule).
 */
export async function readMissionDigest(ctx: DraftWorkflowContext) {
  try {
    const services = await draftMissionServices(ctx);
    const loaded = await services.store.load(missionId(ctx.slug));
    if (loaded.kind !== 'found') { return { title: ctx.slug, goal: '', criteria: 0, checkpoints: 0, gates: 0, nel: '' }; }
    const { mission } = loaded;
    return {
      title: mission.title || ctx.slug,
      goal: mission.brief?.goal ?? '',
      criteria: (mission.successCriteria ?? []).length,
      checkpoints: mission.checkpoints.length,
      gates: (mission.declaredGates ?? []).length,
      nel: mission.predictedNelBucket ?? '',
    };
  } catch {
    return { title: ctx.slug, goal: '', criteria: 0, checkpoints: 0, gates: 0, nel: '' };
  }
}

export function digestCount(value: number, singular: string, plural: string) {
  return value ? `${value} ${value === 1 ? singular : plural}` : '';
}

export function logDraftDigest(digest: Awaited<ReturnType<typeof readMissionDigest>>, logFn: DraftLog) {
  if (digest.goal) {
    logFn('');
    logFn(fmt.bold('Goal'));
    const width = Math.max(40, Math.min((process.stdout.columns || 80) - 4, 96));
    for (const line of wrapIndented(digest.goal, width).slice(0, 6)) { logFn(line); }
    const counts = [
      digestCount(digest.criteria, 'success criterion', 'success criteria'),
      digestCount(digest.checkpoints, 'checkpoint', 'checkpoints'),
      digestCount(digest.gates, 'gate', 'gates'),
      digest.nel ? `NEL ${digest.nel}` : '',
    ].filter(Boolean);
    if (counts.length > 0) {
      logFn('');
      logFn(`  ${fmt.dim(counts.join(' · '))}`);
    }
  }
}

type WaveParentStore = { load(id: ReturnType<typeof missionId>): Promise<{ kind: string; mission?: Mission }> };

/**
 * The recorded wave this Mission parents, with each child's standing, or null
 * when it is not a wave parent. A parent is a non-executable planning
 * container: neither a finished draft nor a Mission `px active` can start.
 */
export async function readWaveParent(store: WaveParentStore, slug: string): Promise<{ title: string; children: WaveChildReadback[] } | null> {
  const loaded = await store.load(missionId(slug));
  if (loaded.kind !== 'found' || !loaded.mission?.wave) { return null; }
  const ids = loaded.mission.wave.children;
  const recorded: Mission[] = [];
  for (const id of ids) {
    const child = await store.load(id);
    if (child.kind === 'found' && child.mission) { recorded.push(child.mission); }
  }
  const standings = new Map(waveChildStandings(ids, recorded).map(standing => [standing.id, standing] as const));
  return {
    title: loaded.mission.title || slug,
    children: ids.map(id => ({ id, dependencies: [...(recorded.find(child => child.id === id)?.dependencies ?? [])], standing: standings.get(id) })),
  };
}

/** Name the children and the one action that advances the wave; never offers the parent to `px active`. */
export function logWaveGuidance(slug: string, wave: { children: readonly WaveChildReadback[] }, logFn: DraftLog) {
  logFn(`Mission wave ${fmt.slug(slug)} is a non-executable parent; deliver its children:`);
  for (const child of wave.children) { logFn(`  - ${waveChildLine(child)}`); }
  logFn(fmt.status('INFO', waveNextStep(slug, wave.children).text.replace(/^Next: (.*)$/, (_all, command) => `Next: ${fmt.command(command)}`)));
}

export async function logDraftCompletion(ctx: DraftWorkflowContext, startedAtMs: number, logFn: DraftLog) {
  const wave = await readWaveParent((await draftMissionServices(ctx)).store, ctx.slug).catch(() => null);
  if (wave) {
    logFn('');
    logFn(fmt.status('PASS', `Split ${fmt.slug(ctx.slug)} into ${wave.children.length} child missions in ${formatElapsed(Date.now() - startedAtMs)}: ${fmt.bold(wave.title)}`));
    logWaveGuidance(ctx.slug, wave, logFn);
    return;
  }
  const digest = await readMissionDigest(ctx);
  const missionTitle = digest.title;
  logFn('');
  logFn(fmt.status('PASS', `Drafted ${fmt.slug(ctx.slug)} in ${formatElapsed(Date.now() - startedAtMs)}: ${fmt.bold(missionTitle)}`));
  logFn(detailRows([
    ['contract', fmt.command(`px status ${ctx.slug}`)],
    ['branch', fmt.branch(ctx.branchName || missionBranchName(ctx.slug, ctx.mainRepo))],
    ['agent', fmt.agent(ctx.actualAgent || ctx.agent || 'unknown')],
  ]));
  logDraftDigest(digest, logFn);
  logFn('');
  // The worktree is emitted as `Working directory:` rather than a detail row on
  // purpose: the `px` shell function from `px shell-init`
  // (`src/composition/create-cli.ts`) greps `[INFO] Next: cd ` and, failing that,
  // `[INFO] Working directory: ` to cd the operator into the mission worktree.
  // Changing this string silently breaks that shell integration for `px draft`.
  logFn(fmt.status('INFO', `Working directory: ${ctx.targetWorktree}`));
  logFn(fmt.status('INFO', `Next: ${fmt.command('px active')}`));
}

/** Wrap plain text to `width` columns, indented by two spaces. */
export function wrapIndented(text: string, width: number) {
  const lines = [];
  let line = '';
  for (const word of text.split(' ')) {
    if (line && (line + ' ' + word).length > width) { lines.push(`  ${line}`); line = word; }
    else { line = line ? `${line} ${word}` : word; }
  }
  if (line) { lines.push(`  ${line}`); }
  return lines;
}