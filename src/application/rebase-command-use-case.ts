import type { RebaseWorkflowPort } from './ports/rebase-workflow.js';
import { isCancellation, markRebaseInterrupted, rebaseWasInterrupted, type RebaseContext } from './rebase-context.js';
import { settleUnfinishedRebase } from './rebase-observation.js';
import { runRebaseWorkflow } from './rebase-workflow.js';

/**
 * The port with some members replaced. Every other method keeps its original
 * receiver, prototype methods included. The facade target is empty, so a frozen
 * port's property descriptors place no Proxy invariant on the forwarding.
 */
function withOverrides(port: RebaseWorkflowPort, overrides: Partial<RebaseWorkflowPort>): RebaseWorkflowPort {
  return new Proxy({} as RebaseWorkflowPort, {
    get(_facade, key) {
      if (Object.hasOwn(overrides, key)) { return Reflect.get(overrides, key); }
      const value: unknown = Reflect.get(port, key, port);
      return typeof value === 'function' ? value.bind(port) : value;
    },
  });
}

/** CLI-independent application entry point for the rebase workflow (TASK-2332.12). */
export class RebaseCommandUseCase {
  constructor(private readonly _workflow: RebaseWorkflowPort) {}

  /**
   * Run the rebase workflow for the given argv tail. The exit port terminates the
   * process, so the requested status is held until a started attempt has its
   * terminal observation (px-0068.03). Every workflow path returns after `exit`.
   * An interrupted attempt gets no failed terminal.
   */
  async execute(args: string[]): Promise<void> {
    const workflow = this._workflow;
    let attempt: RebaseContext | undefined;
    let status: number | undefined;
    const port = withOverrides(workflow, {
      exit: code => { status ??= code; },
      observeRebase: workflow.observeRebase && (async observation => {
        if (observation.outcome === 'failed' && attempt && rebaseWasInterrupted(attempt)) { return; }
        await workflow.observeRebase?.(observation);
      }),
    });
    try {
      await runRebaseWorkflow(args, port, { onStart: ctx => { attempt = ctx; } });
    } catch (error) {
      if (attempt && isCancellation(error)) { markRebaseInterrupted(attempt); }
      throw error;
    } finally {
      if (attempt) { await settleUnfinishedRebase(attempt); }
      if (status !== undefined) { workflow.exit(status); }
    }
  }
}
