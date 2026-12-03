import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mergeLcov } from '../../src/adapters/verification/coverage-gate.js';
import { checkoutTestTmpdir } from './test-tmpdir.js';
import type { TestRunPlan } from './test-run-plan.js';
import { KUB2_OPT_IN, runCoveredEarlyCi } from './covered-early-ci.js';
import { admitKub2 } from './kub2-covered-ssh.js';
import { gitText, SHARD_ARG, SHARD_MANIFEST, SHARD_RESULT_DIR, shardIdentity, validateShardManifest } from './covered-shard-result.js';

export async function tryCoveredEarlyCi(plan: TestRunPlan, hosted: boolean, destination: string): Promise<boolean> {
  const { executionRoot: root, testNode } = plan;
  if (!plan.coveredEarlyCi || hosted || process.env[KUB2_OPT_IN] !== '1') { return false; }
  if (gitText(root, 'status', '--porcelain', '--untracked-files=normal')) {
    console.error('[covered early CI] running locally: kub2 needs a clean committed checkout');
    return false;
  }
  const identity = shardIdentity(root, testNode);
  const invocation = randomUUID();
  const scratch = fs.mkdtempSync(path.join(checkoutTestTmpdir(root), 'kub2-'));
  const localDir = path.join(scratch, 'local');
  const controller = new AbortController();
  const interrupt = () => controller.abort(new Error('Covered early CI interrupted'));
  let remoteResult: unknown;
  let localSuites: string[] = [];
  let remoteSuites: string[] = [];
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', interrupt);
  try {
    return await runCoveredEarlyCi(plan, {
      enabled: true, hosted,
      admitRemote: async () => {
        const remote = await admitKub2({
          root, scratch, testNode, invocation, signal: controller.signal, receive: result => { remoteResult = result; },
        });
        if (!remote) { return null; }
        return {
          close: remote.close,
          run: suites => {
            remoteSuites = suites;
            console.error(`[covered early CI] kub2 assigned=${suites.length} workers=4`);
            return remote.run(suites);
          },
        };
      },
      runLocal: async suites => {
        localSuites = suites;
        console.error(`[covered early CI] workstation assigned=${suites.length} workers=5`);
        fs.mkdirSync(localDir);
        fs.writeFileSync(path.join(localDir, 'invocation'), invocation);
        await runLocalShard(root, localDir, suites, controller.signal);
      },
      publish: async () => {
        controller.signal.throwIfAborted();
        if (gitText(root, 'status', '--porcelain', '--untracked-files=normal')) {
          throw new Error('Checkout changed during covered early CI');
        }
        const sources = new Set(gitText(root, 'ls-files', '-z', 'src').split('\0'));
        const validate = (result: unknown, suites: string[]) => validateShardManifest(result, {
          invocation, identity, sources, suites: suites.map(suite => path.relative(root, suite)),
        });
        const local = validate(JSON.parse(fs.readFileSync(path.join(localDir, SHARD_MANIFEST), 'utf8')), localSuites);
        const remote = validate(remoteResult, remoteSuites);
        fs.mkdirSync(path.dirname(destination), { recursive: true });
        const output = `${destination}.${invocation}.tmp`;
        try {
          fs.writeFileSync(output, mergeLcov([local.lcov, remote.lcov]), { flag: 'wx' });
          fs.renameSync(output, destination);
        } finally { fs.rmSync(output, { force: true }); }
        for (const result of [local, remote]) {
          console.error(`[covered early CI] host=${result.host} completed=${result.suites.length} raw=${result.coveredSuites.length} started=${result.startedAt} settled=${result.settledAt}`);
        }
        console.error(`[covered early CI] revision=${identity.revision} dependencies=${identity.dependencies} node=${identity.testNode} exact-once=${plan.testFiles.length}`);
      },
    });
  } finally {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

async function runLocalShard(root: string, dir: string, suites: string[], signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  const child = spawn(process.execPath, ['--import', 'tsx', 'test/run-default-tests.ts', `${SHARD_ARG}=5`, ...suites], {
    cwd: root, stdio: 'inherit',
    env: { ...process.env, [SHARD_RESULT_DIR]: dir },
  });
  const stop = () => { child.kill('SIGTERM'); };
  signal.addEventListener('abort', stop, { once: true });
  try {
    await new Promise<void>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code, term) => {
        if (code === 0) { resolve(); }
        else { reject(new Error(`Workstation shard exited ${term ?? code}`)); }
      });
    });
    signal.throwIfAborted();
  } finally { signal.removeEventListener('abort', stop); }
}
