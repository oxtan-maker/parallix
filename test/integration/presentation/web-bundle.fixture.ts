// Private source-free copy of the pipeline build for real web/board processes.
// npm-pack-install-smoke owns archive selection and npm installation. Keeping
// compression there avoids repeating it for the HTTP and SQLite contracts.

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as http from 'node:http';
import { pxNodeArgs } from '../../lib/px-entry.js';

const ROOT = path.resolve(import.meta.dirname, '..', '..', '..');

let work: string;
let packageDir: string;

function artifactEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, NODE_COMPILE_CACHE: path.join(work, 'compile-cache') };
  // ADR 0062: the source-free artifact cannot contribute src/ coverage.
  // Keep the test worker instrumented, but do not serialize discarded ranges or
  // disable compilation reuse in the packaged host and its observer.
  // Node copies the parent's coverage directory when the key is absent.
  env.NODE_V8_COVERAGE = '';
  delete env.NODE_DISABLE_COMPILE_CACHE;
  return env;
}

/**
 * Hang bound for the observer warm-up, not a product deadline.
 *
 * Measured on this workstation against the packaged tree with a cold compile
 * cache: 173 ms for the first prime and 92-105 ms afterwards; 539 ms worst
 * case with 16 competing CPU burners. The prime asserts nothing about the
 * product: packaged `px --version` exit status and payload-root output belong
 * to npm-pack-install-smoke, and the board host's own startup deadline bounds
 * the packaged CLI this suite really runs. Incident integration:7bcd6246…
 * turned a 10 s bound on this warm-up into two failed board contracts while
 * sibling suites in the same lane ran up to 11x slower (8 279 ms for the shell
 * host against 757 ms on an uncontended re-run of the same tree), so the bound
 * stays finite but carries roughly 170x the measured cold cost.
 */
const OBSERVER_PRIME_HANG_BOUND_MS = 30_000;

/** Each process owns its artifact tree; package and board suites share no state. */
export function useWebArtifactFixture(primeObserver = false): void {
  test.before(() => {
    work = fs.mkdtempSync(path.join(os.tmpdir(), 'px-web-package-'));
    packageDir = path.join(work, 'package');
    fs.mkdirSync(packageDir, { recursive: true });
    for (const entry of ['LICENSE', 'NOTICES', 'README.md', 'package.json', 'build']) {
      fs.cpSync(path.join(ROOT, entry), path.join(packageDir, entry), {
        recursive: true,
        // Match the existing npm allowlist's explicit native-SEA exclusion.
        filter: source => source !== path.join(ROOT, 'build', 'sea'),
      });
    }
    // The host cannot accidentally resolve checkout source or dependencies.
    assert.deepEqual(fs.readdirSync(packageDir).sort(), ['LICENSE', 'NOTICES', 'README.md', 'build', 'package.json']);
    for (const absent of ['src', 'node_modules', 'web', 'test', 'docs']) {
      assert.equal(fs.existsSync(path.join(packageDir, absent)), false, `${absent}/ must not be in the fixture`);
    }
    if (primeObserver) {
      // Only the board starts a second CLI observer. Prime private compilation
      // state once; manual verification also exercises the uncached command.
      // A starved warm-up only costs the host its compile cache, so report it
      // instead of failing the board contracts it protects; the host spawn and
      // the case's own deadlines still bound the packaged CLI.
      try {
        execFileSync(process.execPath, pxNodeArgs({ entry: path.join(packageDir, 'build', 'px.mjs'), loader: '' }, ['--version']), {
          env: artifactEnvironment(), encoding: 'utf8', timeout: OBSERVER_PRIME_HANG_BOUND_MS,
        });
      } catch (error) {
        console.error(`[web-bundle-fixture] observer warm-up incomplete: ${(error as Error).message}`);
      }
    }
  }, { timeout: 300_000 });

  test.after(() => {
    if (work) { fs.rmSync(work, { recursive: true, force: true }); }
  });
}

interface RunningHost {
  child: ChildProcess;
  origin: string;
}

export function startBundleWeb(context: test.TestContext, state?: { root: string; home: string }, options: { searchPath?: string } = {}): Promise<RunningHost> {
  const home = state?.home ?? fs.mkdtempSync(path.join(work, 'home-'));
  // ADR 0062: native coverage cannot attribute this source-free bundle to src/.
  // Keep coverage on the owning suite, but avoid collecting and serializing
  // discarded bundle ranges in the host and its independent recovery process.
  const env: NodeJS.ProcessEnv = { ...artifactEnvironment(), PARALLIX_HOME: home, PATH: options.searchPath ?? '/usr/bin:/bin',
    // An inherited read-only CLI cannot recover or admit unrelated work.
    // The synthetic fence has no matching operation; any attempted write fails.
    PARALLIX_WORKFLOW_OPERATION: 'package-smoke-read-only', PARALLIX_WORKFLOW_GENERATION: '1',
    PARALLIX_TEST_NO_FORGEJO: '1', FORCE_COLOR: '0', NO_COLOR: '1' };
  // Use the shared bounded compiler pool for the host and its observer (which
  // inherits execArgv), as for other short integration CLI processes.
  const child = spawn(process.execPath, pxNodeArgs({ entry: path.join(packageDir, 'build', 'px.mjs'), loader: '' }, ['web']), {
    cwd: state?.root ?? packageDir,
    stdio: ['ignore', 'pipe', 'pipe'],
    env,
  });
  const host = { child, origin: '' };
  context.after(async () => {
    try { await stopHost(host); }
    finally { fs.rmSync(home, { recursive: true, force: true }); }
  });
  return new Promise((resolve, reject) => {
    let output = '';
    const cleanup = () => {
      clearTimeout(startupTimeout);
      child.stdout.removeListener('data', onOutput);
      child.stderr.removeListener('data', onOutput);
      child.removeListener('error', onError);
      child.removeListener('exit', onExit);
    };
    const onError = (error: Error) => { cleanup(); reject(error); };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      onError(new Error(`packaged px web exited before announcing its URL (${signal ?? code}): ${output}`));
    };
    const onOutput = (chunk: Buffer) => {
      output += chunk.toString();
      const match = output.match(/listening on (http:\/\/127\.0\.0\.1:\d+)\/ /);
      if (match) {
        host.origin = match[1];
        cleanup();
        // Keep draining both pipes after startup so diagnostics cannot block exit.
        child.stdout.resume();
        child.stderr.resume();
        resolve(host);
      }
    };
    const startupTimeout = setTimeout(() => {
      onError(new Error(`packaged px web did not announce a loopback URL in time: ${output}`));
    }, 60_000);
    startupTimeout.unref();
    child.stdout.on('data', onOutput);
    child.stderr.on('data', onOutput);
    child.once('error', onError);
    child.once('exit', onExit);
  });
}

export async function stopHost(host: RunningHost): Promise<void> {
  const child = host.child;
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) { return; }
  await new Promise<void>(resolve => {
    const force = setTimeout(() => { child.kill('SIGKILL'); }, 5_000);
    force.unref();
    child.once('exit', () => { clearTimeout(force); resolve(); });
    child.kill('SIGTERM');
  });
}

/** Every file under a directory as POSIX paths relative to that directory. */
function listFiles(root: string, relative = ''): string[] {
  return fs.readdirSync(path.join(root, relative), { withFileTypes: true })
    .flatMap(entry => {
      const child = relative ? path.posix.join(relative, entry.name) : entry.name;
      return entry.isDirectory() ? listFiles(root, child) : [child];
    });
}

/** The `url(...)` targets inside every `@font-face` block of a stylesheet. */
function fontFaceUrls(css: string): { family: string; decl: string; urls: string[] }[] {
  return [...css.matchAll(/@font-face\s*\{([^}]*)\}/g)].map(match => {
    const decl = match[1];
    const family = /font-family\s*:\s*['"]?([^;'"]+)['"]?\s*;/.exec(decl)?.[1]?.trim() ?? '';
    const urls = [...decl.matchAll(/url\(\s*(['"]?)([^)'"]+)\1\s*\)/g)].map(urlMatch => urlMatch[2]);
    return { family, decl, urls };
  });
}

// Use Node's native HTTP client so package startup and projection dominate the
// case's CPU cost. Each response retains a finite deadline.
export function get(url: string): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const request = http.get(url, { signal: AbortSignal.timeout(2000) }, response => {
      const chunks: Buffer[] = [];
      response.on('data', chunk => chunks.push(chunk));
      response.once('error', reject);
      response.once('end', () => resolve({ status: response.statusCode ?? 0,
        headers: response.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    request.once('error', reject);
  });
}

export async function assertBundleShell(t: test.TestContext): Promise<void> {
  const host = await startBundleWeb(t);
  try {
    // The serving process is the packaged px.mjs itself (one process, no
    // Vite dev server): its argv is node + build/px.mjs + web.
    const argv = Array.from(host.child.spawnargs ?? []);
    assert.ok(argv.some(arg => arg.endsWith(path.join('build', 'px.mjs'))),
      `the host must be the packaged px.mjs process, got argv ${JSON.stringify(argv)}`);
    assert.equal(argv[argv.length - 1], 'web');

    const res = await get(`${host.origin}/`);
    assert.equal(res.status, 200);
    assert.match(res.headers['content-type'] ?? '', /text\/html/);
    assert.match(String(res.headers['content-security-policy'] ?? ''), /default-src 'self'/);
    assert.equal(res.headers['x-frame-options'], 'DENY');
    assert.equal(res.headers['x-content-type-options'], 'nosniff');
    assert.equal(res.headers['referrer-policy'], 'no-referrer');
    assert.match(res.headers['set-cookie']?.join('; ') ?? '', /px_session_v4_\d+=[A-Za-z0-9_-]+/);

    const html = res.body;
    // No CDN: no remote reference of any kind. No inline executable script.
    assert.doesNotMatch(html, /https?:\/\//);
    assert.doesNotMatch(html, /<script(?![^>]*src=)[^>]*>/i);
    // Served from the packaged built asset: identical to build/web/index.html
    // except for the per-launch CSRF meta tag the host injects.
    const packagedHtml = fs.readFileSync(path.join(packageDir, 'build', 'web', 'index.html'), 'utf8');
    const meta = html.match(/<meta name="px-csrf" content="[^"]*">/);
    assert.ok(meta, 'the served shell must carry the per-launch CSRF meta tag');
    assert.equal(html.replace(meta[0], ''), packagedHtml, 'the served shell must be the packaged built asset');

    // The referenced module script is served from the allowlist, not a CDN.
    const scriptSrc = html.match(/<script type="module"[^>]*src="([^"]+)"/)?.[1];
    assert.ok(scriptSrc && scriptSrc.startsWith('/assets/'), 'the shell must reference a local hashed asset');
    const assetRes = await get(`${host.origin}${scriptSrc}`);
    assert.equal(assetRes.status, 200);
    assert.equal(assetRes.headers['content-type'], 'text/javascript');
    const assetBody = assetRes.body;
    assert.ok(assetBody.length > 10_000, 'the packaged browser bundle must be substantial');
    assert.match(packagedHtml, /<title>Parallix web board<\/title>/, 'the packaged shell must retain its title');

    // TASK-2773.11: the wave's two intended faces ship as packaged assets, so
    // the board renders the intended typography with no network font source.
    const packagedAssets = listFiles(path.join(packageDir, 'build', 'web'));
    const packagedFonts = packagedAssets.filter(file => file.endsWith('.woff2'));
    for (const family of ['jetbrains-mono', 'barlow-condensed']) {
      assert.ok(packagedFonts.some(file => file.includes(family)),
        `the packaged tree must carry a ${family} woff2 subset, got ${JSON.stringify(packagedFonts)}`);
    }

    // The served stylesheet declares @font-face for each family from a relative
    // url only: no scheme, no authority, so the fetch stays on the loopback
    // origin the host is bound to.
    const styleHref = html.match(/<link rel="stylesheet"[^>]*href="([^"]+)"/)?.[1];
    assert.ok(styleHref && styleHref.startsWith('/assets/'), 'the shell must reference a local hashed stylesheet asset');
    const cssRes = await get(`${host.origin}${styleHref}`);
    assert.equal(cssRes.status, 200);
    assert.match(String(cssRes.headers['content-type'] ?? ''), /text\/css/);
    assert.doesNotMatch(cssRes.body, /https?:\/\//, 'the served stylesheet must reference no remote asset');
    const faces = fontFaceUrls(cssRes.body);
    for (const family of ['JetBrains Mono', 'Barlow Condensed']) {
      const face = faces.find(declared => declared.family === family);
      assert.ok(face, `the served stylesheet must declare @font-face for ${family}`);
      assert.match(face.decl, /unicode-range\s*:/, `${family} must declare an explicit unicode-range`);
      assert.ok(face.urls.length > 0, `${family} @font-face must name a font file`);
      for (const url of face.urls) {
        assert.doesNotMatch(url, /^[a-z][a-z0-9+.-]*:/i, `${url} must not name a url scheme`);
        assert.doesNotMatch(url, /^\/\//, `${url} must not be a protocol-relative url`);
        assert.match(url, /^\/fonts\/[A-Za-z0-9._-]+\.woff2$/, `${url} must be a same-origin packaged font path`);
      }
    }

    // Every declared path resolves from the serving allowlist as a real woff2.
    const fontUrls = [...new Set(faces.flatMap(face => face.urls))];
    assert.ok(fontUrls.length >= 2, `each intended family must resolve, got ${JSON.stringify(fontUrls)}`);
    for (const url of fontUrls) {
      const fontRes = await get(`${host.origin}${url}`);
      assert.equal(fontRes.status, 200, `${url} must resolve from the packaged allowlist`);
      assert.equal(fontRes.headers['content-type'], 'font/woff2', `${url} must be served as font/woff2`);
      assert.ok(fontRes.body.startsWith('wOF2'), `${url} must carry woff2 bytes`);
      const packaged = fs.readFileSync(path.join(packageDir, 'build', 'web', url.slice(1)));
      assert.equal(Number(fontRes.headers['content-length']), packaged.length, `${url} must serve the packaged bytes`);
    }
  } finally {
    await stopHost(host);
  }
  await assert.rejects(() => get(`${host.origin}/`), 'the host and session must be unreachable once the px process has exited');
  const coverageDir = process.env.NODE_V8_COVERAGE;
  if (coverageDir) {
    assert.equal(fs.readdirSync(coverageDir).some(file => file.startsWith(`coverage-${host.child.pid}-`)), false,
      'the source-free host does not write discarded V8 ranges');
  }
}

