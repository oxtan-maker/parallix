import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { gitSubcommand } from '../../src/adapters/git/git-lock-resources.js';
import { consume } from './workflow-calls.js';

const branch = 'mission/task-42';
const tracking = 'refs/remotes/review/' + branch;
const url = 'http://custom:custom-fixture@forgejo.invalid/fixture/repo.git';

function git(...args: string[]) {
  const result = spawnSync('git', ['-C', process.env.PRIMARY_WORKTREE!, ...args], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

// Only the scripted transport knows which revision the remote has received.
// The verdict writer must independently name the same revision in both posts.
export function publishedRevision(value: unknown) {
  const json = JSON.stringify(value);
  if (!json?.includes('{published}')) { return value; }
  return JSON.parse(json.replaceAll('{published}', git('rev-parse', tracking)));
}

export function guardAvailabilityProbe() {
  // An import would also load the unused WebSocket client in every fixture process.
  const http = process.getBuiltinModule('node:http');
  http.request = new Proxy(http.request, {
    apply(_target, _receiver, [endpoint, options, respond]) {
      return consume(options.method + ' ' + endpoint, call => {
        assert.ok('forgejo' in call);
        assert.equal(call.forgejo, options.method + ' ' + endpoint);
        assert.equal(String(endpoint), 'http://forgejo.invalid/');
        return { on() {}, destroy() {}, end() { respond({ statusCode: call.status }); } };
      });
    },
  });
}

// Intercept before the deny-by-default subprocess guard. Never execute a
// remote command. Keep the tracking ref in the disposable Git repository.
export function remoteGit(file: string, args: string[]) {
  const locked = file === 'flock' && args[8] === 'px-git' && args[10] === 'git';
  if (file !== 'git' && !locked) { return; }
  const parsed = gitSubcommand(locked ? args.slice(11) : args);
  if (!parsed || !['push', 'fetch', 'ls-remote'].includes(parsed.command)) { return; }
  const { command, rest } = parsed;
  return consume('git ' + command, call => {
    assert.ok('forgejo' in call);
    assert.equal(call.forgejo, 'git ' + command);
    if (Array.isArray(call.body)) {
      assert.deepEqual(locked ? args.slice(11) : args, call.body);
      return { status: call.status, stdout: '', stderr: call.status ? call.reply : '', signal: null };
    }
    let stdout = '';
    if (command === 'fetch') {
      const ref = call.body;
      assert.ok(ref === 'main' || ref === branch);
      assert.deepEqual(rest, [url, '+refs/heads/' + ref + ':refs/remotes/review/' + ref]);
      if (call.reply === 'refresh') { git('update-ref', tracking, branch + '^'); }
    } else if (command === 'ls-remote') {
      assert.deepEqual(rest, ['--exit-code', '--refs', url, 'refs/heads/' + branch]);
      stdout = git('rev-parse', branch + '^') + '\trefs/heads/' + branch + '\n';
    } else {
      const lease = git('rev-parse', tracking);
      assert.deepEqual(rest, ['--force-with-lease=refs/heads/' + branch + ':' + lease, url, branch]);
      if (!call.status) { git('update-ref', tracking, branch, lease); }
    }
    return { status: call.status, stdout, stderr: call.status ? call.reply : '', signal: null };
  });
}
