export { runProcessExitObserver } from '../adapters/process/process-exit-observer.js';
import { runProcessExitObserver } from '../adapters/process/process-exit-observer.js';

export async function runDeepInfraDispatchObserver(step: string, dbPath: string, localPath: string,
  report: string, mode: string, command: string, args: string[]): Promise<number> {
  const { admitDeepInfraDispatch } = await import('../adapters/agents/deepinfra-dispatch.js');
  return runProcessExitObserver(report, mode, command, args, () => admitDeepInfraDispatch(step, dbPath, localPath));
}
