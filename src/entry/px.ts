#!/usr/bin/env node

import { cliInvocation, pinChildCli } from '../composition/child-cli.js';
import { resolveProcessConfiguration } from '../composition/config.js';
import { bindWorkflowObservability } from '../composition/workflow-observability.js';

if (process.argv[2] === '--process-exit-observer') {
  const { runProcessExitObserver } = await import('../composition/process-exit-observer.js');
  process.exit(await runProcessExitObserver(process.argv[3], process.argv[4], process.argv[5], process.argv.slice(6)));
}
if (process.argv[2] === '--deepinfra-dispatch-observer') {
  const { runDeepInfraDispatchObserver } = await import('../composition/process-exit-observer.js');
  const [, , , step, dbPath, localPath, report, mode, command, ...args] = process.argv;
  process.exit(await runDeepInfraDispatchObserver(step, dbPath, localPath, report, mode, command, args));
}

const configuration = resolveProcessConfiguration();
bindWorkflowObservability(configuration);

// Load only the composition needed by this process role. Independent workers
// must not initialize the interactive CLI and its presentation dependencies.

if (process.argv[2] === '--terminal-transcript-writer') {
  const { runTerminalTranscriptWriter } = await import('../composition/terminal-transcript-worker.js');
  runTerminalTranscriptWriter(process.argv[3], process.argv[4], process.argv[5], process.argv[6])
    .catch(error => { console.error(error); process.exitCode = 1; });
} else if (process.argv[2] === '--workflow-recover') {
  const { runWorkflowRecovery } = await import('../composition/workflow-recovery.js');
  runWorkflowRecovery(process.argv[3], configuration)
    .then(() => process.exit(0), error => { console.error(error); process.exit(1); });
} else if (process.argv[2] === '--workflow-observe') {
  const [{ runWorkflowObservation }, { createMissionTerminalCapability }, { createProductionApplicationServices }] = await Promise.all([
    import('../composition/workflow-observation.js'), import('../composition/mission-terminal-capability.js'),
    import('../composition/application-services.js'),
  ]);
  runWorkflowObservation(process.argv[3], configuration, createMissionTerminalCapability, createProductionApplicationServices);
} else if (process.argv[2] === '--workflow-worker' || process.argv[2] === '--workflow-execute') {
  try {
    const [, , mode, operation, root] = process.argv;
    if (!operation || !root) { throw new Error('an operation ID and checkout path are required'); }
    // Both worker modes run at the path selected by their supervisor. A
    // reused terminal can still start inside a checkout Git already removed.
    process.chdir(root);
    const { runWorkflowWorker } = await import('../composition/workflow-operations.js');
    process.exit(await runWorkflowWorker(operation, root, configuration, mode === '--workflow-execute'));
  } catch (error) {
    console.error(`Workflow startup failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
} else if (process.argv[2] === '--pi-session-worker') {
  const { runPiWorker } = await import('../composition/pi-worker.js');
  runPiWorker();
} else if (process.argv[2] === '--claude-stream-presenter') {
  const { runClaudeStreamPresenter } = await import('../composition/claude-presenter.js');
  runClaudeStreamPresenter(configuration);
} else if (process.argv[2] === '--opencode-stream-presenter') {
  const { runOpencodeStreamPresenter } = await import('../composition/claude-presenter.js');
  runOpencodeStreamPresenter(configuration);
} else {
  const { run } = await import('../composition/create-cli.js');
  const childEnvironment = { ...configuration.forwardedEnvironment };
  pinChildCli(process.argv[1], { configuration, env: childEnvironment });

  // stdout/stderr are synchronous for a TTY but async for a pipe. `process.exit()`
  // kills the process before pending pipe writes flush, truncating CLI output.
  // Waiting for the event loop to drain, or for `finish` (only emitted after
  // `end()`), hangs whenever a ref'd loop anchor survives the command (a
  // kept-alive socket, an agent SDK handle), and a fixed deadline discards output
  // under pipe backpressure. A write callback fires once every earlier buffered
  // write has reached the pipe (or the stream errored, e.g. EPIPE), so exit from
  // there: no output is lost and no anchor can hold the process open.
  const terminate = (code: number): void => {
    const pending = [process.stdout, process.stderr].filter(
      stream => stream.writableLength > 0,
    );
    if (pending.length === 0) { process.exit(code); return; }
    let remaining = pending.length;
    const flushed = () => { if (--remaining === 0) { process.exit(code); } };
    for (const stream of pending) { stream.write('', flushed); }
  };

  run(process.argv.slice(2), { configuration, cliInvocation: cliInvocation(process.argv[1]) }).then(code => {
    // The command has already closed its owned services by the time `run()`
    // resolves or rejects, but a completed operation can still leave loop anchors
    // behind (a kept-alive Forgejo socket, an agent SDK handle, a borrowed graph
    // connection). Setting `process.exitCode` alone returns control to the shell
    // only when the event loop drains naturally, so a successful operation that
    // leaves any ref'd anchor hangs and hides the exit status. Terminate with the
    // operation's status on success or failure so `npm run dev` always returns.
    terminate(code);
  }, error => {
    console.error(error);
    terminate(1);
  });
}
