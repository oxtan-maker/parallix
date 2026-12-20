import { readFile, readdir } from 'node:fs/promises';
import { closeSync, fstatSync, readFileSync } from 'node:fs';
import { spawn, type SpawnOptions } from 'node:child_process';
import type { WorkflowProcessPort } from '../../application/ports/workflow-operation.js';
import type { ParallixConfiguration } from '../../application/ports/configuration.js';
import type { WorkflowOperation } from '../../domain/workflow-operation.js';
import type { CliInvocation } from './cli-invocation.js';
import { processStartIdentity, probeProcessLiveness } from './process-liveness.js';
import { VERIFICATION_WORKFLOW_ENV, verificationWorkflowTag } from '../config/verification-environment.js';
import { DEEPINFRA_CREDENTIAL_FD, withoutDeepInfraCredential } from '../config/deepinfra-environment.js';

type OwnedProcess = NonNullable<WorkflowOperation['owner']>;

/** Native process boundary, replaceable by isolated unit doubles. */
export const workflowProcessSystem = {
  readFile, readdir, spawn: (...args: Parameters<typeof spawn>) => spawn(...args), processStartIdentity, probeProcessLiveness,
  kill: (pid: number, signal: NodeJS.Signals | 0) => process.kill(pid, signal),
  pause: () => new Promise(resolve => setTimeout(resolve, 50)),
};

/** Consume the coordinator pipe or socket without reading an unrelated file at fd 4. */
export function readHostedDeepInfraKey(): string | undefined {
  try {
    const input = fstatSync(4);
    if (input.isFIFO() || input.isSocket()) {
      try { return readFileSync(4, 'utf8'); } finally { closeSync(4); }
    }
  } catch { /* Missing input is reported by the selected launch. */ }
  return undefined;
}

/** Give only a trusted px coordinator a private descriptor for the operator credential. */
export function spawnWorkflowCoordinator(command: string, args: string[], options: SpawnOptions, mode: 'ignore' | 'pipe' | 'ipc',
  configuration: ParallixConfiguration) {
  const deepInfraKey = configuration.agents.readDeepInfraKey?.();
  const output = mode === 'pipe' ? 'pipe' : 'ignore';
  const env = withoutDeepInfraCredential(options.env ?? {});
  const stdio: SpawnOptions['stdio'] = ['ignore', output, output];
  if (mode === 'ipc' || deepInfraKey) { stdio.push(mode === 'ipc' ? 'ipc' : 'ignore'); }
  if (deepInfraKey) {
    env[DEEPINFRA_CREDENTIAL_FD] = '4';
    stdio.push('pipe');
  }
  const child = workflowProcessSystem.spawn(command, args, { ...options, env, stdio });
  if (deepInfraKey) {
    const channel = child.stdio[4] as NodeJS.WritableStream;
    channel.on('error', () => { /* An early close is reported by the child. */ });
    channel.end(deepInfraKey);
  }
  return child;
}

/** Detached owner has independent stdio and a process group scoped to its work. */
export class WorkflowProcessAdapter implements WorkflowProcessPort {
  constructor(private readonly _cli: CliInvocation, private readonly _root: string, private readonly _configuration: ParallixConfiguration, private readonly _effectsSettled: (_operation: WorkflowOperation) => Promise<boolean> = async () => false,
    private readonly _stopEffects: (_operation: WorkflowOperation) => Promise<boolean> = async () => true,
    private readonly _superviseForeground?: (_id: string) => void) {}
  async stopEffects(operation: WorkflowOperation): Promise<boolean> {
    const retainedStopped = await this._stopEffects(operation);
    const owned = await attributedProcesses(operation);
    if (owned === null) { return false; }
    const attributedStopped = owned.length === 0 || await this.terminate(owned, () =>
      owned.every(({ pid, identity }) => workflowProcessSystem.probeProcessLiveness(pid, identity) === false));
    return retainedStopped && attributedStopped;
  }
  async effectsSettled(operation: WorkflowOperation): Promise<boolean> {
    // Scan again after termination to catch a worker forked during shutdown.
    return await this._effectsSettled(operation) && (await attributedProcesses(operation))?.length === 0;
  }
  identity(): { pid: number; identity: string } {
    const identity = workflowProcessSystem.processStartIdentity(process.pid);
    if (!identity) { throw new Error('Cannot establish a fenced workflow process identity'); }
    return { pid: process.pid, identity };
  }
  async launch(id: string, foreground = false): Promise<void> {
    if (foreground && this._superviseForeground) { this._superviseForeground(id); return; }
    const child = spawnWorkflowCoordinator(this._cli.command, [...this._cli.args, '--workflow-worker', id, this._root], {
      cwd: this._root, env: { ...this._configuration.forwardedEnvironment }, detached: true,
    }, 'ignore', this._configuration);
    await new Promise<void>((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
    child.unref();
  }
  async alive(owner: OwnedProcess): Promise<boolean | null> {
    const live = workflowProcessSystem.probeProcessLiveness(owner.pid, owner.identity);
    if (live === false && await groupHasLivingProcesses(owner.pid) !== false) { return null; }
    return live;
  }
  async stop(owner: OwnedProcess): Promise<boolean> {
    const live = await this.alive(owner);
    if (live === false) { return true; }
    if (process.platform !== 'linux') { return false; }
    // Never signal a recycled PID. A workflow executor leads its own group.
    const observed = workflowProcessSystem.processStartIdentity(owner.pid);
    if (observed !== null && observed !== owner.identity) { return false; }
    const tree: OwnedProcess[] = [];
    try {
      if (live === true) { await this.freezeTree(owner, tree); }
      const members = await livingGroupMembers(owner.pid, Number(owner.identity));
      if (!members) { this.signalTree(tree, 'SIGCONT'); return false; }
      for (const member of members) {
        if (!tree.some(entry => entry.pid === member.pid)) { await this.freezeTree(member, tree); }
      }
    } catch { /* confirmation below decides whether replacement is permitted */ }
    return this.terminate(tree, async () => (await Promise.all([owner, ...tree].map(entry => this.alive(entry))))
      .every(value => value === false));
  }
  private async terminate(targets: OwnedProcess[], stopped: () => boolean | Promise<boolean>): Promise<boolean> {
    const lastFirst = [...targets].reverse();
    this.signalTree(lastFirst, 'SIGTERM');
    this.signalTree(targets, 'SIGCONT');
    if (await this.confirmStopped(stopped)) { return true; }
    // Escalate only the identities captured before termination. A reused PID
    // must never inherit a signal intended for the workflow's former process.
    this.signalTree(lastFirst, 'SIGKILL');
    return this.confirmStopped(stopped);
  }
  private async confirmStopped(stopped: () => boolean | Promise<boolean>): Promise<boolean> {
    for (let index = 0; index < 40; index++) {
      await workflowProcessSystem.pause();
      if (await stopped()) { return true; }
    }
    return false;
  }
  private signalTree(tree: OwnedProcess[], signal: NodeJS.Signals): void {
    for (const entry of tree) {
      if (workflowProcessSystem.processStartIdentity(entry.pid) !== entry.identity) { continue; }
      try { workflowProcessSystem.kill(entry.pid, signal); } catch { /* exited during signalling */ }
    }
  }
  private async freezeTree(owner: OwnedProcess, tree: OwnedProcess[]): Promise<void> {
    if (workflowProcessSystem.processStartIdentity(owner.pid) !== owner.identity) { return; }
    workflowProcessSystem.kill(owner.pid, 'SIGSTOP');
    tree.push(owner);
    const children = await workflowProcessSystem.readFile(`/proc/${owner.pid}/task/${owner.pid}/children`, 'utf8');
    for (const token of children.trim().split(/\s+/).filter(Boolean)) {
      const pid = Number(token); const identity = workflowProcessSystem.processStartIdentity(pid);
      if (identity) { await this.freezeTree({ pid, identity }, tree); }
    }
  }

}

/** Launch-time tags survive detachment, reparenting and verification's write-authority scrub. */
async function attributedProcesses(operation: WorkflowOperation): Promise<OwnedProcess[] | null> {
  if (process.platform !== 'linux' || !(operation.generation > 0)) { return []; }
  const owned: OwnedProcess[] = [];
  const tag = `${VERIFICATION_WORKFLOW_ENV}=${verificationWorkflowTag(operation.id, operation.generation)}`;
  try {
    for await (const entry of inspectProcesses(async pid => {
      if (pid === process.pid) { return null; }
      const identity = workflowProcessSystem.processStartIdentity(pid);
      if (!identity) { return null; }
      let env: string[];
      try { env = (await workflowProcessSystem.readFile(`/proc/${pid}/environ`, 'utf8')).split('\0'); }
      catch { return null; } // Exited or inaccessible, with no observed attribution.
      const id = env.find(value => value.startsWith('PARALLIX_WORKFLOW_OPERATION='));
      const generation = env.find(value => value.startsWith('PARALLIX_WORKFLOW_GENERATION='));
      // An explicitly tagged nested workflow owns its own children.
      const matches = id === undefined && generation === undefined ? env.includes(tag)
        : id === `PARALLIX_WORKFLOW_OPERATION=${operation.id}` && generation === `PARALLIX_WORKFLOW_GENERATION=${operation.generation}`;
      return matches && workflowProcessSystem.probeProcessLiveness(pid, identity) !== false ? { pid, identity } : null;
    })) { owned.push(entry); }
  } catch { return null; } // An unavailable process listing cannot confirm settlement.
  return owned;
}

async function groupHasLivingProcesses(group: number): Promise<boolean | null> {
  if (process.platform === 'win32') { return false; }
  try { workflowProcessSystem.kill(-group, 0); }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH' ? false : null; }
  if (process.platform !== 'linux') { return true; }
  try { for await (const _pid of livingGroupPids(group)) { return true; } }
  catch { return null; }
  return false;
}

/** Process-group membership survives reparenting; every member is identity checked. */
async function livingGroupMembers(group: number, minimumStart: number): Promise<OwnedProcess[] | null> {
  const members: OwnedProcess[] = [];
  for await (const pid of livingGroupPids(group)) {
    const identity = workflowProcessSystem.processStartIdentity(pid);
    if (!identity || Number(identity) < minimumStart) { return null; }
    members.push({ pid, identity });
  }
  return members;
}

function livingGroupPids(group: number): AsyncGenerator<number> {
  return inspectProcesses(async pid => {
    try {
      const stat = await workflowProcessSystem.readFile(`/proc/${pid}/stat`, 'utf8');
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(/\s+/);
      return Number(fields[2]) === group && fields[0] !== 'Z' ? pid : null;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ESRCH') { return null; }
      throw error;
    }
  });
}

/** Bound inspection concurrency; serial /proc reads delay every stop on busy hosts. */
async function* inspectProcesses<T>(inspect: (_pid: number) => Promise<T | null>): AsyncGenerator<T> {
  const processes = (await workflowProcessSystem.readdir('/proc')).filter(value => /^\d+$/.test(value));
  for (let offset = 0; offset < processes.length; offset += 32) {
    const batch = await Promise.all(processes.slice(offset, offset + 32).map(token => inspect(Number(token))));
    for (const entry of batch) { if (entry !== null) { yield entry; } }
  }
}
