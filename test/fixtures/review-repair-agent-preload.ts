// Regression provenance: TASK-2582.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setCommandPathProbe, setLauncherHealthProbe } from '../../src/adapters/agents/launcher-probes.js';

function installLauncherProbes(): void {
  setCommandPathProbe(() => '/fixture-agent');
  setLauncherHealthProbe(() => ({ ok: true as const }));
}
// The fixture agent publishes through the same owners as a real agent verdict.
// The pinned process boundary is exercised separately from the full workflow.
export async function installReviewRepairAgent(options: {
  requestChanges: (_input: { slug: string; version: number }) => Promise<void>;
  approve: (_input: { slug: string; version: number }) => Promise<void>;
  resolve: (_input: { slug: string; version: number; worktree: string }) => Promise<void>;
}): Promise<void> {
  installLauncherProbes();
  const { setWorkflowLaunchPort } = await import('../../src/adapters/agents/agents.js');

  setWorkflowLaunchPort(({ prompt, worktree, env, configuration }) => ({
    invocation: { command: 'fixture-agent', args: [], options: { cwd: worktree } },
    resultPromise: (async () => {
      await new Promise(resolve => setImmediate(resolve));
      if (!configuration) { throw new Error('Review repair fixture requires resolved configuration'); }
      const childEnvironment = { ...configuration.forwardedEnvironment, ...env };
      const slug = childEnvironment.TASK_2582_SLUG!;
      const cli = childEnvironment.PARALLIX_CLI_COMMAND!;
      const readStatus = () => {
        const database = new DatabaseSync(path.join(configuration.storage.parallixHome!, 'parallix.db'), { readOnly: true });
        try {
          const row = database.prepare('SELECT status, version FROM missions WHERE id = ?').get(slug) as { status: string; version: number };
          return { missionStatus: row.status, version: row.version };
        } finally { database.close(); }
      };
      const status = readStatus();
      const isReviewer = /^Mode: review\./m.test(prompt);
      const phase = isReviewer ? 'review' : 'repair';
      if (status.missionStatus !== (isReviewer ? 'review' : 'active')) { throw new Error(`${phase} started in ${status.missionStatus}`); }
      fs.appendFileSync(childEnvironment.TASK_2582_TRACE!, JSON.stringify({ phase, status: status.missionStatus, entry: childEnvironment.PARALLIX_CLI_ENTRYPOINT, cli }) + '\n');
      if (isReviewer && !fs.existsSync(childEnvironment.TASK_2582_REVIEWED!)) {
        fs.writeFileSync(childEnvironment.TASK_2582_REVIEWED!, 'requested changes');
        await options.requestChanges({ slug, version: status.version });
      } else if (isReviewer) {
        await options.approve({ slug, version: status.version });
      } else {
        await options.resolve({ slug, version: status.version, worktree });
      }
      const after = readStatus();
      fs.appendFileSync(childEnvironment.TASK_2582_TRACE!, JSON.stringify({ phase: `${phase}-complete`, status: after.missionStatus }) + '\n');
      return { status: 0, stdout: '', stderr: '' };
    })(),
  }));

}
