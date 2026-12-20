import childProcess, { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import type { TestContext } from 'node:test';

/** A case-owned Git repository on `main` with one initial commit. */
export interface CommittedRepository {
  readonly root: string;
  /** Run `git -C root ...args`; throws with Git's output when it fails. */
  git(..._args: string[]): string;
}

function runGit(root: string, args: readonly string[]): string {
  const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' });
  if (result.status !== 0) {
    throw new Error(result.stderr || result.stdout || `git ${args.join(' ')} failed`);
  }
  return result.stdout;
}

/**
 * Initialise `root` (owned by the calling test case) as a repository whose
 * `main` branch has one commit holding `README.md` plus `files`
 * (TASK-2622.04). Older supported Git releases lack `git init -b`, so the
 * branch is created with `checkout -b`.
 */
export function initCommittedRepository(root: string, files: Readonly<Record<string, string>> = {}): CommittedRepository {
  runGit(root, ['init']);
  runGit(root, ['checkout', '-b', 'main']);
  runGit(root, ['config', 'user.name', 'Test User']);
  runGit(root, ['config', 'user.email', 'test@example.com']);
  const contents: Record<string, string> = { 'README.md': '# temp repo\n', ...files };
  for (const [file, text] of Object.entries(contents)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text, 'utf8');
  }
  runGit(root, ['add', ...Object.keys(contents)]);
  runGit(root, ['commit', '-m', 'init']);
  return { root, git: (...args) => runGit(root, args) };
}

/** Keep setup Git processes real, without forking the large test worker per command. */
export function seedGit(cwd: string, commands: readonly (readonly string[])[], env?: NodeJS.ProcessEnv): string {
  const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
  const script = commands.map(args => ['git', ...args].map(quote).join(' ')).join('\n');
  const result = spawnSync('sh', ['-e'], { cwd, input: script, encoding: 'utf8', env });
  if (result.status !== 0) { throw new Error(`fixture Git setup: ${result.stderr}`); }
  return result.stdout.trim();
}

const objectId = /^[a-f0-9]{40,64}$/;
const commitObject = /^[a-f0-9]{40,64}\^\{commit\}$/;

function isStableFixtureRead(args: string[]): boolean {
  const [command, ...operands] = args;
  if (command === 'rev-parse') {
    const query = operands.join(' ');
    return query === '--git-dir' || query === '--absolute-git-dir'
      || query === '--git-common-dir' || query === '--show-toplevel'
      || query === '--path-format=absolute --git-common-dir'
      || query === '--path-format=absolute --git-dir --git-common-dir'
      || query === '--git-path integration-verification-proof.json'
      || (operands.length === 2 && operands[0] === '--git-path' && operands[1].startsWith('logs/refs/heads/'))
      || (operands.length === 3 && operands[0] === '--verify' && operands[1] === '--quiet' && commitObject.test(operands[2]));
  }
  if (command === 'ls-tree') {
    return operands.length === 4 && operands.slice(0, 3).join(' ') === '-r -z --full-tree' && objectId.test(operands[3]);
  }
  if (command === 'rev-list') {
    return operands[0] === '--no-walk' && operands.length > 1 && operands.slice(1).every(operand => commitObject.test(operand));
  }
  if (command === 'diff') {
    const separator = operands.indexOf('--');
    if (separator < 2) { return false; }
    const flags = operands.slice(0, separator - 2).join(' ');
    return ['--name-only --no-renames -z', '--binary --unified=0', '--quiet'].includes(flags)
      && operands.slice(separator - 2, separator).every(operand => objectId.test(operand));
  }
  if (command === 'show') {
    return (operands.length === 3 && operands[0] === '-s' && operands[1].startsWith('--format=') && objectId.test(operands[2]))
      || (operands.length === 1 && objectId.test(operands[0].split(':', 1)[0]) && operands[0].includes(':'));
  }
  if (command === 'merge-base') {
    return operands.length === 3 && operands[0] === '--is-ancestor' && operands.slice(1).every(operand => objectId.test(operand));
  }
  if (command === 'patch-id') { return operands.length === 1 && operands[0] === '--stable'; }
  return false;
}

/**
 * Reuse real Git answers for fixed metadata paths and pinned objects in a small,
 * case-owned repository. Coverage makes repeated forks of the test worker
 * expensive. Refs, worktree state, proof contents, and mutations stay live.
 */
export function reuseFixtureGitReads(t: TestContext, ...checkouts: string[]): void {
  const mock = t.mock.method(childProcess, 'spawnSync', fixtureGitReader(checkouts));
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
}

export function fixtureGitReader(checkouts: string[]) {
  const spawn = childProcess.spawnSync;
  const reads = new Map<string, { anchor: string; result: ReturnType<typeof spawn> }>();
  return (...call: Parameters<typeof spawn>) => {
    const [command, args, options] = call;
    if (command !== 'git' || !Array.isArray(args) || options?.encoding !== 'utf8') { return spawn(...call); }
    const checkout = args[0] === '-C' ? args[1] : options.cwd;
    const query = args[0] === '-C' ? args.slice(2) : args;
    if (typeof checkout !== 'string' || !checkouts.includes(checkout) || !isStableFixtureRead(query)) { return spawn(...call); }
    const env = options.env ?? process.env;
    if (env.GIT_DIR || env.GIT_COMMON_DIR || env.GIT_WORK_TREE) { return spawn(...call); }
    const gitEntry = fs.lstatSync(path.join(checkout, '.git'), { throwIfNoEntry: false });
    if (!gitEntry || !(gitEntry.isDirectory() || gitEntry.isFile())) { return spawn(...call); }
    const anchor = `${gitEntry.dev}:${gitEntry.ino}:${gitEntry.isFile() ? gitEntry.mtimeMs : ''}`;
    const key = JSON.stringify([checkout, query, options.maxBuffer, options.input]);
    const cached = reads.get(key);
    if (cached?.anchor === anchor) { return { ...cached.result }; }
    const result = spawn(...call);
    if (result.status === 0) { reads.set(key, { anchor, result: { ...result } }); }
    return result;
  };
}
