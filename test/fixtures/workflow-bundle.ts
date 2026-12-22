import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { build, type Plugin } from 'esbuild';
import { caseRoot, isCaseRoot } from './case-root.js';
import { sourceCliBundleAliases } from './source-cli-bundle.js';
import { checkoutTestTmpdir, retireFixtureCheckoutTmpdir } from '../lib/test-tmpdir.js';

/**
 * Immutable test-only entries for workflow processes and the gate evidence reader.
 *
 * The compiled entry is an immutable asset, so it follows the same lifetime as
 * tsx's per-checkout compile cache (see `test/fixtures/case-root.ts` and
 * `test/lib/test-tmpdir.ts`): shared by every worker of a checkout and reused
 * across runs, never mutated by a case.
 *
 * Fingerprint the lockfile as well as local sources because workflow-px
 * includes third-party code.
 */
const BUNDLE_INPUT_ROOTS = ['src', 'test/fixtures'];
const DEVTOOLS_STUB = 'scripts/stubs/react-devtools-core.mjs';
const BUNDLE_INPUT_FILES = ['package.json', 'tsconfig.json', 'pnpm-lock.yaml', DEVTOOLS_STUB];
const BUNDLE_CACHE_DIR = 'workflow-child-bundle';
/** Bounded so branch switching cannot grow the shared cache without limit. */
const BUNDLE_CACHE_KEEP = 3;

const FIXTURE_ENTRIES = {
  'workflow-child': 'test/fixtures/workflow-owner-child.ts',
  'handoffs-read': 'test/fixtures/handoffs-read.ts',
  'integration-candidate': 'test/fixtures/integration-candidate.ts',
  'gate-reader': 'src/adapters/verification/integration-verification-proof.ts',
  'workflow-px': 'test/fixtures/workflow-px.ts',
};

const BUNDLE_OPTIONS = {
  outExtension: { '.js': '.mjs' },
  // Compact the fixtures to keep parsing costs low for each worker.
  // Lazy host chunks keep Fastify out of observer and worker startup.
  bundle: true, splitting: true, minify: true, platform: 'node', format: 'esm', packages: 'external',
} as const;

// Each command, supervisor and executor starts a fresh Node process. Use
// the canonical CLI's dependency settings to avoid resolving packages in
// every process. Keep the gate reader and owner fixtures split.
const WORKFLOW_PX_OPTIONS = {
  packages: 'bundle' as const,
  splitting: false,
  define: { 'process.env.NODE_ENV': '"production"' },
  alias: { 'react-devtools-core': `./${DEVTOOLS_STUB}` },
};

function listFiles(root: string): string[] {
  const found: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { walk(full); } else if (entry.isFile()) { found.push(full); }
    }
  };
  if (fs.existsSync(root)) { walk(root); }
  return found.sort();
}

function bundleCacheKey(checkout: string): string {
  const hash = crypto.createHash('sha256');
  hash.update(JSON.stringify([BUNDLE_OPTIONS, WORKFLOW_PX_OPTIONS, FIXTURE_ENTRIES])).update('\0').update(checkout).update('\0');
  for (const root of BUNDLE_INPUT_ROOTS) {
    for (const file of listFiles(path.join(checkout, root))) {
      hash.update(path.relative(checkout, file)).update('\0').update(String(fs.statSync(file).size)).update('\0').update(fs.readFileSync(file)).update('\0');
    }
  }
  for (const name of BUNDLE_INPUT_FILES) {
    const file = path.join(checkout, name);
    if (fs.existsSync(file)) { hash.update(name).update('\0').update(fs.readFileSync(file)).update('\0'); }
  }
  return hash.digest('hex').slice(0, 24);
}

/** Keep the newest entries; a stale key is only ever left by an older run. */
function pruneBundleCache(cacheRoot: string): void {
  try {
    const entries = fs.readdirSync(cacheRoot, { withFileTypes: true })
      .filter(entry => entry.isDirectory())
      .map(entry => ({ name: entry.name, mtime: fs.statSync(path.join(cacheRoot, entry.name)).mtimeMs }))
      .sort((left, right) => right.mtime - left.mtime);
    for (const entry of entries.slice(BUNDLE_CACHE_KEEP)) {
      fs.rmSync(path.join(cacheRoot, entry.name), { recursive: true, force: true });
    }
  } catch { /* a concurrent worker may prune the same entry first */ }
}

/** Build into a case-owned directory, then publish it atomically into the cache. */
async function buildSharedBundle(checkout: string, cacheRoot: string, shared: string): Promise<void> {
  const owned = caseRoot('workflow-child-bundle-');
  try {
    const entryPoints = Object.fromEntries(Object.entries(FIXTURE_ENTRIES)
      .map(([name, file]) => [name, path.join(checkout, file)]));
    const options = { ...BUNDLE_OPTIONS, outdir: owned.root, alias: sourceCliBundleAliases(checkout),
      banner: { js: `import { createRequire as fixtureRequire } from 'node:module'; const require = fixtureRequire(${JSON.stringify(path.join(checkout, 'package.json'))});` },
      nodePaths: [path.join(checkout, 'node_modules')],
    };
    const { 'workflow-child': owner, 'workflow-px': px, 'gate-reader': reader } = entryPoints;
    await build({ ...options, entryPoints: { 'workflow-child': owner } });
    // Apply the same boundaries in the gate reader, web and nested px.
    const plugins: Plugin[] = [{
      name: 'workflow-boundaries',
      setup(builder) {
        // Keep the pinned tokenizer table beside the bundle so only decision
        // users parse its multi-megabyte literal. Publish both files atomically.
        builder.onLoad({ filter: /[\\/]jevtok-ts[\\/]dist[\\/]data\.cjs$/ }, args => {
          fs.copyFileSync(args.path, path.join(owned.root, 'jevtok-data.cjs'));
          return { contents: "import { createRequire } from 'node:module'; export const DATA = createRequire(import.meta.url)('./jevtok-data.cjs').DATA;" };
        });
        const database = path.join(checkout, 'test/fixtures/workflow-database.ts');
        builder.onResolve({ filter: /^node:sqlite$/ }, args =>
          args.importer === database ? undefined : { path: database });
        builder.onResolve({ filter: /^\.\/landed-closeout\.js$/ }, args =>
          args.importer === path.join(checkout, 'src/application/integrate/squash.ts')
            ? { path: path.join(checkout, 'test/fixtures/handoffs-landing.ts') } : undefined);
        builder.onResolve({ filter: /^\.\/review-artifact-files\.js$/ }, args =>
          args.importer === path.join(checkout, 'src/adapters/review/review-implementer-artifacts.ts')
            ? { path: path.join(checkout, 'test/fixtures/handoffs-resolution.ts') } : undefined);
        builder.onResolve({ filter: /^\.\/forgejo-api\.js$/ }, args =>
          args.resolveDir === path.join(checkout, 'src/adapters/forgejo')
            ? { path: path.join(checkout, 'test/fixtures/workflow-forgejo.ts') } : undefined);
        builder.onResolve({ filter: /\/review-start-decision\.js$/ }, args =>
          args.importer === path.join(checkout, 'src/composition/review-policy-actions.ts')
            ? { path: path.join(checkout, 'test/fixtures/workflow-policy-observation.ts') } : undefined);
      },
    }];
    await build({ ...options, entryPoints: {
      'gate-reader': reader, 'handoffs-read': entryPoints['handoffs-read'],
      'integration-candidate': entryPoints['integration-candidate'],
    }, plugins });
    await build({ ...options, ...WORKFLOW_PX_OPTIONS, entryPoints: { 'workflow-px': px }, plugins });
    // External dependencies resolve from the checkout rather than the private temp root.
    for (const name of ['node_modules', 'build', 'config', 'prompts', 'templates', 'data', 'scripts']) {
      fs.symlinkSync(path.join(checkout, name), path.join(owned.root, name));
    }
    // Keep package discovery stable if an editor replaces the checkout manifest mid-run.
    fs.copyFileSync(path.join(checkout, 'package.json'), path.join(owned.root, 'package.json'));
    fs.symlinkSync(path.join(checkout, 'src/adapters/sqlite/migrations'), path.join(owned.root, 'migrations'), 'dir');
    try {
      fs.mkdirSync(cacheRoot, { recursive: true });
      fs.renameSync(owned.root, shared);
    } catch {
      // Another worker published the same immutable bundle first; use its copy.
      fs.rmSync(owned.root, { recursive: true, force: true });
    }
    pruneBundleCache(cacheRoot);
  } catch (error) {
    owned.dispose();
    throw error;
  }
}

export async function bundleWorkflowChild() {
  const checkout = process.cwd();
  const fixtureOwnedCheckout = isCaseRoot(checkout);
  const cacheRoot = path.join(checkoutTestTmpdir(checkout), BUNDLE_CACHE_DIR);
  const shared = path.join(cacheRoot, bundleCacheKey(checkout));
  const entry = path.join(shared, 'workflow-child.mjs');
  if (!fs.existsSync(entry)) { await buildSharedBundle(checkout, cacheRoot, shared); }
  // Each owner/observer is already isolated in its own process; match the
  // runner's finite compiler pool rather than multiplying host-sized pools.
  let closed = false;
  return {
    cli: { command: process.execPath, args: ['--v8-pool-size=1', entry] },
    handoffsRead: path.join(shared, 'handoffs-read.mjs'),
    integrationCandidate: path.join(shared, 'integration-candidate.mjs'),
    gateReader: path.join(shared, 'gate-reader.mjs'),
    workflowPx: path.join(shared, 'workflow-px.mjs'),
    close() {
      if (closed) { return; }
      closed = true;
      if (fixtureOwnedCheckout) { retireFixtureCheckoutTmpdir(checkout); }
    },
  };
}
