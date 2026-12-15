import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { mergeLcov } from '../../src/adapters/verification/coverage-gate.js';
import { checkoutTestTmpdir } from './test-tmpdir.js';
import type { TestRunPlan } from './test-run-plan.js';
import { admitKub2 } from './kub2-covered-ssh.js';
import { gitText, shardIdentity, validateShardManifest } from './covered-shard-result.js';

export type RemoteBatch = NonNullable<Awaited<ReturnType<typeof prepareWholeRemoteBatch>>>;

export async function prepareWholeRemoteBatch(
  plan: TestRunPlan, destination: string, operatorHome: string, host: string, signal: AbortSignal,
  declined: (reason: string) => void = () => {},
) {
  const { executionRoot: root, testNode, testFiles: suites } = plan;
  if (gitText(root, 'status', '--porcelain', '--untracked-files=normal')) {
    declined('checkout has uncommitted changes');
    return null;
  }
  const identity = shardIdentity(root, testNode);
  const invocation = randomUUID();
  const scratch = fs.mkdtempSync(path.join(checkoutTestTmpdir(root), 'remote-early-ci-'));
  let result: unknown;
  const clean = () => fs.rmSync(scratch, { recursive: true, force: true });
  let worker: Awaited<ReturnType<typeof admitKub2>>;
  try {
    worker = await admitKub2({ root, scratch, testNode, invocation, suites, host, signal, operatorHome, declined,
      receive: value => { result = value; } });
  } catch (error) {
    clean();
    if (!signal.aborted) { console.error(`[covered early CI] ${host} setup did not complete`, error); }
    declined(error instanceof Error ? error.message : String(error));
    return null;
  }
  if (!worker) { clean(); return null; }
  const close = async () => { try { await worker.close(); } finally { clean(); } };
  return {
    close,
    async run() {
      try {
        await worker.run(suites);
        signal.throwIfAborted();
        if (JSON.stringify(shardIdentity(root, testNode)) !== JSON.stringify(identity)) {
          throw new Error('Checkout identity changed during covered early CI');
        }
        if (gitText(root, 'status', '--porcelain', '--untracked-files=normal')) {
          throw new Error('Checkout changed during covered early CI');
        }
        const sources = new Set(gitText(root, 'ls-files', '-z', 'src').split('\0'));
        const resultManifest = validateShardManifest(result, { invocation, identity, sources,
          suites: suites.map(suite => path.relative(root, suite)) });
        publishCoveredResults(destination, invocation, [resultManifest], identity, suites.length);
      } finally { await close(); }
    },
  };
}

function publishCoveredResults(
  destination: string, invocation: string, results: ReturnType<typeof validateShardManifest>[],
  identity: ReturnType<typeof shardIdentity>, suiteCount: number,
) {
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  const output = `${destination}.${invocation}.tmp`;
  try {
    fs.writeFileSync(output, mergeLcov(results.map(result => result.lcov)), { flag: 'wx' });
    fs.renameSync(output, destination);
  } finally { fs.rmSync(output, { force: true }); }
  for (const result of results) {
    console.error(`[covered early CI] host=${result.host} completed=${result.suites.length} raw=${result.coveredSuites.length} started=${result.startedAt} settled=${result.settledAt}`);
  }
  console.error(`[covered early CI] revision=${identity.revision} dependencies=${identity.dependencies} node=${identity.testNode} exact-once=${suiteCount}`);
}
