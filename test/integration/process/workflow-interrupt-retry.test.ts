// Foreground interruption must settle its owner before an immediate retry.
import { bundleWorkflowChild } from '../../fixtures/workflow-bundle.js';
import { probeProcessLiveness } from '../../../src/adapters/process/process-liveness.js';
import { WorkflowProcessAdapter } from '../../../src/adapters/process/workflow-process.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import path from 'node:path';
import { workflowBoard, until } from '../../fixtures/workflow-board.js';

test('direct active Ctrl+C settles held children and ownership before immediate retry (TASK-2771, TASK-2792)', async t => {
  const bundle = await bundleWorkflowChild(); t.after(() => bundle.close());
  const fixture = await workflowBoard(1, { cli: bundle.cli }); t.after(() => fixture.close());
  const child = spawn(bundle.cli.command, [...bundle.cli.args, '--fixture-cli-execute', fixture.root, fixture.slugs[0]], {
    cwd: fixture.root, env: { ...fixture.configuration.forwardedEnvironment, NODE_COMPILE_CACHE: path.join(fixture.root, 'compile-cache') }, stdio: 'pipe',
  });
  let output = ''; child.stdout.on('data', bytes => { output += String(bytes); }); child.stderr.on('data', bytes => { output += String(bytes); });
  const exited = once(child, 'exit');
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await exited; } });
  await until(() => fixture.entered(fixture.slugs[0]) || child.exitCode !== null || child.signalCode !== null, 'held foreground preparation')
    .catch(error => { throw new Error(`${error.message}: ${output}`); });
  assert.ok(fixture.entered(fixture.slugs[0]), output);
  const original = (await fixture.service.current(fixture.slugs[0]))!;
  assert.ok(original.owner);
  assert.equal(original.generation, 1);
  child.kill('SIGINT');
  await new Promise(resolve => setTimeout(resolve, 10));
  child.kill('SIGINT');
  const [code] = await exited;
  assert.notEqual(code, 0);
  const stopped = await fixture.service.operation(original.id);
  assert.equal(stopped?.phase, 'stopped');
  assert.equal(stopped.generation, original.generation + 1);
  assert.equal(await fixture.service.current(fixture.slugs[0]), null);
  assert.match(output, /owned work stopped/);
  assert.equal(await new WorkflowProcessAdapter(bundle.cli, fixture.root, fixture.configuration).alive(original.owner!), false);
  const retry = await fixture.service.admit({ actor: 'board', operationId: 'retry', missionId: fixture.slugs[0],
    kind: 'active:execute', missionStatusAtRequest: 'active', capabilities: new Set(['active:execute']) });
  assert.equal(retry.status, 'accepted');
  assert.notEqual(retry.operation.id, original.id);
  fixture.release(fixture.slugs[0]);
  await until(async () => (await fixture.service.operation(retry.operation.id))?.phase === 'completed', 'retry completion');
  assert.deepEqual(await fixture.service.operation(original.id), stopped);
  const lane = await fixture.database.query<{ from_status: string | null; to_status: string }>(
    'SELECT from_status, to_status FROM board_lane_events WHERE mission_id = ? ORDER BY id', [fixture.slugs[0]],
  );
  assert.deepEqual(lane.map(row => [row.from_status, row.to_status]), [['refined', 'active'], ['active', 'review']],
    'retry must reach review without repeating activation');
  await until(async () => {
    const runs = fixture.terminal.history(fixture.slugs[0]);
    const history = await fixture.terminal.search(fixture.slugs[0], { pattern: 'AGENT-OUTPUT' });
    return runs.ok && 'hits' in history && history.totalHits === 1
      && runs.runs.some(run => run.record.runId === history.hits[0].runId && run.record.operationId === retry.operation.id);
  }, 'one stub agent launch under the retry operation');
  // The completed operation is visible while its supervisor can still be flushing coverage.
  const launcher = (await fixture.service.operation(retry.operation.id))?.launcher;
  assert.ok(launcher, 'retry supervisor identity was recorded');
  await until(() => probeProcessLiveness(launcher.pid, launcher.identity) === false, 'retry supervisor exit');
});
