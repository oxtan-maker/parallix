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

/** Reuse real Git's static path answers within a case. Refs, indexes and proof files are read live. */
export function reuseFixtureGitPaths(t: TestContext, ...checkouts: string[]): void {
  const spawn = childProcess.spawnSync;
  const paths = new Map<string, { anchor: string; result: ReturnType<typeof spawn> }>();
  const mock = t.mock.method(childProcess, 'spawnSync', (...call: Parameters<typeof spawn>) => {
    const [command, args, options] = call;
    if (command !== 'git' || !Array.isArray(args) || options?.encoding !== 'utf8'
      || args[0] !== '-C' || !checkouts.includes(args[1]) || args[2] !== 'rev-parse') { return spawn(...call); }
    const query = args.slice(3).join('\0');
    if (query !== '--absolute-git-dir' && query !== '--git-dir'
      && query !== '--path-format=absolute\0--git-dir\0--git-common-dir'
      && query !== '--git-path\0integration-verification-proof.json') { return spawn(...call); }
    const env = options.env ?? process.env;
    if (env.GIT_DIR || env.GIT_COMMON_DIR || env.GIT_WORK_TREE) { return spawn(...call); }
    const gitEntry = fs.lstatSync(path.join(args[1], '.git'), { throwIfNoEntry: false });
    if (!gitEntry || !(gitEntry.isDirectory() || gitEntry.isFile())) { return spawn(...call); }
    const anchor = `${gitEntry.dev}:${gitEntry.ino}:${gitEntry.isFile() ? gitEntry.mtimeMs : ''}`;
    const key = `${args[1]}\0${query}`;
    const cached = paths.get(key);
    if (cached?.anchor === anchor) { return { ...cached.result }; }
    const result = spawn(...call);
    if (result.status === 0) { paths.set(key, { anchor, result: { ...result } }); }
    return result;
  });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
}
