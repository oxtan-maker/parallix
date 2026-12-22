import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import type { GoldenCall } from './workflow-goldens.js';

type Command = NonNullable<GoldenCall['px']>[number];
const argv = (command: Command) => Array.isArray(command) ? command : command.args;

function check(command: Command, status: number | null, stdout: string, stderr: string): string {
  const output = stdout + stderr;
  const refusal = !Array.isArray(command) && 'refusal' in command;
  assert.equal(status, refusal ? 1 : 0, 'px ' + argv(command).join(' ') + '\n' + output);
  if (refusal) {
    for (const fragment of [command.refusal].flat()) {
      assert.ok(output.includes(fragment), 'Missing refusal text: ' + fragment + '\n' + output);
    }
  } else if (!Array.isArray(command)) {
    for (const fragment of command.output) {
      assert.ok(stdout.includes(fragment), 'Missing px output: ' + fragment + '\n' + stdout);
    }
  }
  return output;
}

// One disposable child per uninterrupted sequence in the same checkout and
// authority. Keep standalone calls and restart assertions on the real entry.
export function pxSequence(worker: { entry: string; env: NodeJS.ProcessEnv }, cwd: string, commands: Command[]): string[] {
  if (!commands.length) { return []; }
  const batch = commands.length > 1;
  const args = batch ? ['--fixture-commands'] : argv(commands[0]);
  const result = spawnSync(process.execPath, [worker.entry, ...args], {
    cwd, env: worker.env, encoding: 'utf8', timeout: 8000, input: batch ? JSON.stringify(commands) : undefined,
  });
  if (result.error) { throw result.error; }
  if (!batch) { return [check(commands[0], result.status, result.stdout, result.stderr)]; }
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const responses = JSON.parse(result.stdout);
  assert.ok(Array.isArray(responses) && responses.length === commands.length, 'Incomplete px sequence');
  return responses;
}

// Loaded behind the same external-call guards as a single px invocation.
export async function runCommandSequence() {
  const { run } = await import('../../src/composition/create-cli.js');
  const { cliInvocation, pinChildCli } = await import('../../src/composition/child-cli.js');
  const { resolveProcessConfiguration } = await import('../../src/composition/config.js');
  const { setLogger } = await import('../../src/application/presentation/cli-format.js');
  const { configureMissionWriteAuthorization } = await import('../../src/application/ports/mission-write-authorization.js');
  const { clearOperatorStateCache } = await import('../../src/adapters/sqlite/adapter-factory.js');
  const configuration = resolveProcessConfiguration();
  pinChildCli(process.argv[1], { configuration, env: { ...configuration.forwardedEnvironment } });
  const commands: Command[] = JSON.parse(fs.readFileSync(0, 'utf8'));
  const outputs: string[] = [];
  for (const command of commands) {
    const args = argv(command);
    process.argv = [process.execPath, process.argv[1], ...args];
    const out: string[] = [], err: string[] = [];
    const previous = setLogger({ log: (...line) => out.push(line.join(' ')), error: (...line) => err.push(line.join(' ')) });
    try {
      const status = await run(args, { configuration, cliInvocation: cliInvocation(process.argv[1]) });
      outputs.push(check(command, status, out.join('\n'), err.join('\n')));
    } finally {
      setLogger(previous);
      configureMissionWriteAuthorization(null);
      await clearOperatorStateCache();
    }
  }
  process.stdout.write(JSON.stringify(outputs));
}
