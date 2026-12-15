import { createCommandExitToken } from '../application/command-exit.js';

/** Bound command termination to its invocation, allowing owner cleanup to run. */
export async function commandInvocation(
  invoke: (_exit: (_code?: number) => never) => unknown,
): Promise<number> {
  // A fresh token per invocation: this boundary catches only its own exit, so
  // a nested invocation rethrows a foreign token to its owner instead of
  // consuming it (PX-0109).
  const stopped = createCommandExitToken();
  let status = 0;
  const exit = (code = 0): never => {
    status = code;
    throw stopped;
  };
  try {
    await invoke(exit);
  } catch (error) {
    if (error !== stopped) { throw error; }
  }
  return status;
}
