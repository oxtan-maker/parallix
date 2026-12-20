import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { __setSpawnAndTeeForTest, startClaudeAgent } from '../../src/adapters/agents/claude.js';
import type { AgentLauncherInput } from '../../src/adapters/agents/agent-process-types.js';
import { spawnAndTee } from '../../src/adapters/process/spawn-tee.js';
import { runtimeAssetStore } from '../../src/adapters/assets/runtime-assets.js';
import { barrier } from './workflow-provider.js';
import { undeclared } from './workflow-calls.js';

export async function holdLaunch(name: string) {
  await pause(0); // publish readiness only after consume() has recorded the call
  try { await barrier(process.env.PARALLIX_HOME!, name); }
  catch (error) { return undeclared(String(error)); }
}

// Pause one real asset read so a second CLI can commit between activation
// and the worker discovering that its configured opinion file is missing.
export function pausePreparation() {
  const file = path.join(process.env.PARALLIX_HOME!, 'pause-execute');
  if (!fs.existsSync(file)) { return; }
  const read = runtimeAssetStore.readText;
  runtimeAssetStore.readText = key => {
    const content = read(key);
    if (key === 'prompts/execute-core.md') {
      fs.renameSync(file, file + '.entered');
      const deadline = Date.now() + 15000;
      const wait = new Int32Array(new SharedArrayBuffer(4));
      while (!fs.existsSync(file + '.release')) {
        if (Date.now() > deadline) { return undeclared('preparation not released'); }
        Atomics.wait(wait, 0, 0, 25);
      }
    }
    return content;
  };
}

// Substitute the executable only. The real pipe, stream decoder and launch
// outcome must distinguish a rejected turn from ordinary diagnostic text.
export function replayClaude(input: AgentLauncherInput, stream: string) {
  __setSpawnAndTeeForTest(async (command, args, options) => {
    if (command !== 'claude' || !args.includes('stream-json') || options?.input !== input.prompt) {
      return undeclared('unexpected Claude invocation');
    }
    const result = await spawnAndTee(process.execPath, [process.argv[1], '--fixture-claude', stream], {
      ...options, resourceBoundary: undefined, terminalHost: undefined,
    });
    if (result.status !== 1 || result.stdout !== stream) { return undeclared('Claude stream was not delivered: ' + result.stderr); }
    return result;
  });
  try { return startClaudeAgent(input); }
  finally { __setSpawnAndTeeForTest(null); }
}
