import type { RebaseWorkflowPort } from './ports/rebase-workflow.js';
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
  constructor(
    private readonly _workflow: RebaseWorkflowPort,
    private readonly _recordBlocked?: (_diagnostic: string) => Promise<void>,
  ) {}

  /**
   * Run the rebase workflow for the given argv tail. The exit port terminates the
   * process, so the requested status is held until a started attempt has its
   * terminal observation (px-0068.03). Every workflow path returns after `exit`.
   * An interrupted attempt gets no failed terminal.
   */
  async execute(args: string[]): Promise<void> {
    const workflow = this._workflow;
    let status: number | undefined;
    let diagnostic: string | undefined;
    const port = withOverrides(workflow, {
      exit: code => { status ??= code; },
      onFailure: failure => {
        diagnostic = failure.output;
        workflow.onFailure?.(failure);
      },
    });
    try {
      await runRebaseWorkflow(args, port);
    } finally {
      if (status !== undefined) {
        if (status !== 0 && diagnostic) {
          try { await this._recordBlocked?.(diagnostic); } catch { /* Preserve the original rebase exit. */ }
        }
        workflow.exit(status);
      }
    }
  }
}
