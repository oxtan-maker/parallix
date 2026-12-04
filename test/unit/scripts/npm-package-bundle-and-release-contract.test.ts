// Historical regression provenance: TASK-2285, TASK-2381, TASK-1391, TASK-2288, TASK-2509.
// Behavior-owned suite (TASK-2622.17, unit): the published package and canonical bundle, its release
// metadata, and release publication trust. Hermetic: reads committed files and build output and uses
// injected process runners, so it crosses no process, Git, or network boundary. Legacy case names unchanged.
//
// Sections keep their historical provenance:
//   task-2285 release metadata (was test/task-2285-release-metadata.test.ts)
//   task-2381 SEA payload kept out of the tarball (was test/task-2381-repro.test.ts)
//   task-1391 import-equals syntax guard (was test/task-1391-import-equals-syntax.test.ts)
//   task-2288 canonical bundle as the sole executable target (was test/task-2279-assets-and-rollback-shim.test.ts)
//   task-2509 release publication trust (was test/task-2509-release-publish.test.ts)
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import {
  ALLOWED_LICENSES,
  bundledPackages,
  readPnpmLockPackages,
  licenseViolations,
  normalizeLicense,
  owningPackageLocation,
  renderNotices,
  renderSbom,
} from '../../../scripts/release-metadata.js';
import { violationsFor } from '../../../scripts/package-content-audit.js';
import { isNewerNormalVersion, parseNormalVersion, publishTrustedRelease, validateMetadata, validateTrustedRelease } from '../../../scripts/release-publish.js';
import { mkdtemp as registeredMkdtemp } from '../../helpers/temp-dir.js';

function jsonObject(value: unknown): Record<string, unknown> {
  assert.ok(value !== null && typeof value === 'object' && !Array.isArray(value));
  return value as Record<string, unknown>;
}

function builtSbom(root: string) {
  const value = jsonObject(JSON.parse(fs.readFileSync(path.join(root, 'build', 'sbom.json'), 'utf8')));
  const component = jsonObject(jsonObject(value.metadata).component);
  assert.ok(Array.isArray(value.components));
  return { bomFormat: value.bomFormat, specVersion: value.specVersion, metadata: { component },
    components: value.components.map((entry: unknown) => {
      const item = jsonObject(entry);
      assert.ok(typeof item.name === 'string' && typeof item.version === 'string' && Array.isArray(item.licenses));
      const licenses = item.licenses.map((entry: unknown) => {
        const license = jsonObject(jsonObject(entry).license);
        assert.equal(typeof license.name, 'string');
        assert.ok(typeof license.name === 'string');
        return { license: { name: license.name } };
      });
      return { name: item.name, version: item.version, licenses };
    }),
  };
}

// ---- task-2285 release metadata for the canonical ESM bundle ----
describe("release metadata for the canonical ESM bundle", () => {
  // task-2285 — release metadata for the canonical ESM bundle published to npm.
  // (Hermetic: it reads committed files and build outputs, and crosses no process,
  // Git, or network boundary, so it belongs in the default suite.)
  //
  // Covers ADR 0044 release gate 9 (license audit, checksums, SBOM, third-party
  // notices) and the package-shape criteria that the audit script cannot express:
  // package.json metadata, the bundle payload root, and the SEA-shared entry point.
  const ROOT = path.resolve(import.meta.dirname, '..', '..', '..');
  const packageJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

  test('task-2285 package metadata declares the CLI-only ESM boundary', () => {
    assert.equal(packageJson.type, 'module');
    assert.equal(packageJson.bin.px, 'build/px.mjs');
    assert.equal(packageJson.engines.node, '>=22.23.1');
    assert.equal(Object.hasOwn(packageJson, 'main'), false, 'no programmatic main entry');
    assert.equal(Object.hasOwn(packageJson, 'exports'), false, 'no root export map');
    assert.equal(Object.hasOwn(packageJson, 'types'), false, 'no published declarations');
    // No runtime install closure: everything reachable is bundled, and the one
    // dynamically imported agent SDK is an explicitly optional peer.
    assert.equal(Object.hasOwn(packageJson, 'dependencies'), false);
    assert.equal(packageJson.peerDependenciesMeta['@earendil-works/pi-coding-agent'].optional, true);
  });

  test('task-2285 files allowlist ships only the bundle payload and release metadata', () => {
    // TASK-2381: the SEA payload under build/sea/ is negated out of the allowlist —
    // it ships via scripts/package-native-release.ts and build/manifest.sha256
    // deliberately does not cover it.
    assert.deepEqual(packageJson.files, ['NOTICES', 'build/', '!build/sea', 'LICENSE', 'README.md']);
  });

  test('built web manifest retains shell, hashed assets and exact file sizes (TASK-2762)', () => {
    const webDir = path.join(ROOT, 'build', 'web');
    const manifest = JSON.parse(fs.readFileSync(path.join(webDir, 'manifest.json'), 'utf8')) as {
      version: number;
      files: Record<string, { size: number; sha256: string; contentType: string }>;
    };
    assert.equal(manifest.version, 1);
    assert.ok(manifest.files['index.html'], 'manifest must allowlist the shell');
    assert.ok(Object.keys(manifest.files).some(key => key.startsWith('assets/')), 'manifest must allowlist the bundled assets');
    for (const [relativeFile, entry] of Object.entries(manifest.files)) {
      const file = fs.readFileSync(path.join(webDir, relativeFile));
      assert.equal(file.length, entry.size, `${relativeFile} size must match the manifest`);
    }
  });

  test('task-2285 bin path is the bundler entry point reused as SEA input', () => {
    const bundler = fs.readFileSync(path.join(ROOT, 'scripts', 'build-canonical-bundle.ts'), 'utf8');
    assert.match(bundler, /const output = path\.join\(buildDir, 'px\.mjs'\)/);
    assert.match(bundler, /outfile: output/);
    assert.equal(packageJson.bin.px, 'build/px.mjs');
    assert.ok(fs.existsSync(path.join(ROOT, packageJson.bin.px)), 'bin target must exist after npm run build');
  });

  test('task-2285 build/ is a self-contained payload root with staged runtime assets', () => {
    const marker = JSON.parse(fs.readFileSync(path.join(ROOT, 'build', 'package.json'), 'utf8'));
    assert.equal(marker.name, packageJson.name, 'packageRoot() anchors asset resolution on this name');
    assert.equal(marker.type, 'module');
    const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'build', 'asset-manifest.json'), 'utf8')) as { assets: { key: string; sha256: string }[] };
    for (const asset of manifest.assets) {
      const staged = path.join(ROOT, 'build', asset.key);
      assert.ok(fs.existsSync(staged), `${asset.key} must be staged under build/`);
      assert.equal(
        crypto.createHash('sha256').update(fs.readFileSync(staged)).digest('hex'),
        asset.sha256,
        `${asset.key} staged copy must match the manifest digest`,
      );
    }
  });

  test('published review opinion is an existing zero-byte asset without self-development policy (PX-0046.02)', () => {
    const repositoryPolicy = fs.readFileSync(path.join(ROOT, 'prompts', 'review.md'));
    const publishedDefault = fs.readFileSync(path.join(ROOT, 'build', 'prompts', 'review.md'));
    const bundle = fs.readFileSync(path.join(ROOT, 'build', 'px.mjs'), 'utf8');

    assert.ok(repositoryPolicy.length > 0, 'the Parallix checkout retains its repository review policy');
    assert.equal(publishedDefault.length, 0, 'the distributable review opinion must be blank');
    assert.doesNotMatch(bundle, /counterexample-pass-v1/, 'the repository policy must not be embedded in production code');
  });

  test('tokenizer runtime asset preserves the pinned data without embedding it in JavaScript (TASK-2762)', () => {
    const require = createRequire(import.meta.url);
    const source = fs.readFileSync(path.join(path.dirname(require.resolve('jevtok-ts')), '..', 'data.cjs'), 'utf8');
    const serialized = /^exports\.DATA = ("[^"]+");/m.exec(source)?.[1];
    assert.ok(serialized, 'the pinned dependency supplies its encoded tokenizer table');
    const encoded = JSON.parse(serialized) as string;
    const key = 'decision/tokenizer-data.gz';
    const binary = fs.readFileSync(path.join(ROOT, 'build', key));
    assert.deepEqual(binary, Buffer.from(encoded, 'base64'));
    const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'build', 'asset-manifest.json'), 'utf8')) as { assets: { key: string; sha256: string }[] };
    assert.equal(manifest.assets.find(asset => asset.key === key)?.sha256, crypto.createHash('sha256').update(binary).digest('hex'));
    assert.equal(fs.readFileSync(path.join(ROOT, 'build', 'px.mjs'), 'utf8').includes(encoded), false);
  });

  test('task-2285 build/ stages every canonical SQLite migration byte-for-byte', () => {
    const sourceDir = path.join(ROOT, 'src', 'adapters', 'sqlite', 'migrations');
    const stagedDir = path.join(ROOT, 'build', 'migrations');
    const sourceFiles = fs.readdirSync(sourceDir).filter(file => file.endsWith('.sql')).sort();
    assert.deepEqual(
      fs.readdirSync(stagedDir).filter(file => file.endsWith('.sql')).sort(),
      sourceFiles,
      'the published CLI must carry the complete operator-schema migration set',
    );
    for (const file of sourceFiles) {
      assert.deepEqual(
        fs.readFileSync(path.join(stagedDir, file)),
        fs.readFileSync(path.join(sourceDir, file)),
        `${file} must retain its immutable source bytes in build/`,
      );
    }
  });

  test('task-2285 checksum manifest covers every build/ file except itself', () => {
    const buildDir = path.join(ROOT, 'build');
    const recorded = new Map(
      fs.readFileSync(path.join(buildDir, 'manifest.sha256'), 'utf8')
        .split('\n').filter(Boolean)
        .map(line => { const [digest, ...rest] = line.split(/\s+/); return [rest.join(' '), digest]; }),
    );
    const walk = (dir: string, prefix = ''): string[] => fs.readdirSync(dir, { withFileTypes: true })
      .flatMap((entry) => (entry.isDirectory()
        ? (entry.name === 'sea' ? [] : walk(path.join(dir, entry.name), `${prefix}${entry.name}/`))
          // build/sea is owned by the SEA build script and is not part of the
          // canonical bundle's checksum manifest (task-2286).
        : [`${prefix}${entry.name}`]));
    const present = walk(buildDir).filter(file => file !== 'manifest.sha256').sort();
    assert.deepEqual(present, [...recorded.keys()].sort(), 'manifest must list exactly the build outputs');
    for (const file of present) {
      assert.equal(
        crypto.createHash('sha256').update(fs.readFileSync(path.join(buildDir, file))).digest('hex'),
        recorded.get(file),
        `${file} digest must match manifest.sha256`,
      );
    }
  });

  test('task-2285 SBOM and NOTICES describe the same bundled package set', () => {
    const sbom = builtSbom(ROOT);
    const notices = fs.readFileSync(path.join(ROOT, 'NOTICES'), 'utf8');
    assert.equal(sbom.bomFormat, 'CycloneDX');
    assert.equal(sbom.specVersion, '1.5');
    assert.equal(sbom.metadata.component.name, packageJson.name);
    assert.ok(sbom.components.length > 0, 'the Ink runtime is bundled, so the SBOM is non-empty');
    assert.match(notices, new RegExp(`Bundled third-party packages: ${sbom.components.length}\\b`));
    // js/incomplete-sanitization: the .replace() calls escape RegExp metacharacters
    // so the constructed pattern matches a literal package name; output feeds an
    // assert.match, not a shell or a browser. No injection surface, test-only.
    for (const component of sbom.components) {
      assert.match(notices, new RegExp(`${component.name.replace(/[/@.]/g, '\\$&')}@${component.version.replace(/\./g, '\\.')}`));
    }
    // ink and react are the reason the bundle is not first-party-only (TASK-2282).
    const names = sbom.components.map((component) => component.name);
    assert.ok(names.includes('ink'));
    assert.ok(names.includes('react'));
    // The pi coding-agent SDK is loaded through an opaque dynamic import, so it is
    // not inlined and must not be claimed as bundled content.
    assert.equal(names.includes('@earendil-works/pi-coding-agent'), false);
  });

  test('task-2285 every bundled package carries an approved license', () => {
    const sbom = builtSbom(ROOT);
    const packages = sbom.components.map((component) => ({
      name: component.name,
      version: component.version,
      license: component.licenses[0].license.name,
    }));
    assert.deepEqual(licenseViolations(packages), []);
  });

  test('task-2285 license audit rejects an unapproved dependency license', () => {
    assert.equal(ALLOWED_LICENSES.has('GPL-3.0-only'), false);
    assert.deepEqual(
      licenseViolations([{ name: 'copyleft-lib', version: '1.0.0', license: 'GPL-3.0-only' }]),
      ['copyleft-lib@1.0.0: unapproved license GPL-3.0-only'],
    );
  });

  test('task-2285 bundled-package discovery attributes nested copies to themselves', () => {
    assert.equal(owningPackageLocation('src/entry/px.ts'), null);
    assert.equal(owningPackageLocation('node_modules/ink/build/index.js'), 'node_modules/ink');
    assert.equal(
      owningPackageLocation('node_modules/@alcalzone/ansi-tokenize/dist/index.js'),
      'node_modules/@alcalzone/ansi-tokenize',
    );
    assert.equal(
      owningPackageLocation('node_modules/ink/node_modules/string-width/index.js'),
      'node_modules/ink/node_modules/string-width',
    );
  });

  test('SBOM identity comes from pnpm-lock.yaml integrity, scoped names included (TASK-2707)', () => {
    const dir = registeredMkdtemp('task-2707-pnpm-lock-');
    try {
      const lockPath = path.join(dir, 'pnpm-lock.yaml');
      fs.writeFileSync(lockPath, [
        '---', 'lockfileVersion: \'9.0\'', 'packages:', "  pnpm@12.9.1:", '    resolution: {integrity: sha512-SELF}', '',
        '---', 'lockfileVersion: \'9.0\'', '', 'packages:', '',
        '  \'@scope/pkg@1.2.3\':', '    resolution: {integrity: sha512-AAAA}', '    engines: {node: \'>=22\'}', '',
        '  ink@6.8.0:', '    resolution: {integrity: sha512-BBBB, tarball: x}', '', 'snapshots:', '', '  ink@6.8.0: {}', '',
      ].join('\n'));
      const entries = readPnpmLockPackages(lockPath);
      assert.deepEqual(entries.get('@scope/pkg@1.2.3'), { integrity: 'sha512-AAAA', resolved: 'https://registry.npmjs.org/@scope/pkg/-/pkg-1.2.3.tgz' });
      assert.equal(entries.get('ink@6.8.0')?.integrity, 'sha512-BBBB');
      assert.equal(entries.has('pnpm@12.9.1'), false, 'the packageManager self-resolution document is not a project dependency');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  test('task-2285 release metadata requires the bundle metafile', () => {
    // @ts-expect-error An absent metafile must be rejected.
    assert.throws(() => bundledPackages(ROOT, undefined), /requires the esbuild metafile/);
    // @ts-expect-error A metafile without inputs must be rejected.
    assert.throws(() => bundledPackages(ROOT, {}), /requires the esbuild metafile/);
  });

  test('bundled tokenizer retains upstream vocabulary and Unicode notices (TASK-2692)', () => {
    const notices = renderNotices([{ name: 'jevtok-ts', version: '0.2.0', license: 'MIT',
      packageDir: path.join(ROOT, 'node_modules', 'jevtok-ts'), homepage: null,
      location: 'node_modules/jevtok-ts', resolved: null, integrity: null }], packageJson);
    assert.match(notices, /Copyright \(c\) 2026 LabGuy94/);
    assert.match(notices, /Copyright \(c\) 2022 OpenAI, Shantanu Jain/);
    assert.match(notices, /UNICODE LICENSE V3/);
  });

  test('task-2285 notices deduplicate a shared license text across packages', () => {
    const fixture = registeredMkdtemp('px-notices-');
    const packages = ['alpha', 'beta'].map(name => {
      const packageDir = path.join(fixture, 'node_modules', name);
      fs.mkdirSync(packageDir, { recursive: true });
      fs.writeFileSync(path.join(packageDir, 'LICENSE'), 'MIT License\n\nShared body.\n');
      return { name, version: '1.0.0', license: 'MIT', homepage: null, packageDir, location: packageDir, resolved: null, integrity: null };
    });
    const notices = renderNotices(packages, packageJson);
    assert.equal(notices.split('Shared body.').length - 1, 1, 'identical texts appear once');
    assert.match(notices, /alpha@1\.0\.0 \(MIT\)\nbeta@1\.0\.0 \(MIT\)/);
    fs.rmSync(fixture, { recursive: true, force: true });
  });

  test('task-2285 SBOM records subresource hashes from the lockfile integrity', () => {
    const sbom = renderSbom(
      [{
        name: 'ink', version: '6.8.0', license: 'MIT', homepage: null,
        integrity: 'sha512-AAAAAA==', resolved: null, location: 'node_modules/ink', packageDir: path.join(ROOT, 'node_modules/ink'),
      }],
      packageJson,
    );
    assert.equal(sbom.components[0].purl, 'pkg:npm/ink@6.8.0');
    assert.ok(sbom.components[0].hashes);
    assert.equal(sbom.components[0].hashes[0].alg, 'SHA-512');
    assert.equal(sbom.components[0].hashes[0].content, Buffer.from('AAAAAA==', 'base64').toString('hex'));
  });

  test('task-2285 normalizes the legacy license manifest spellings', () => {
    assert.equal(normalizeLicense('MIT'), 'MIT');
    assert.equal(normalizeLicense({ type: 'ISC' }), 'ISC');
    assert.equal(normalizeLicense([{ type: 'MIT' }, { type: 'Apache-2.0' }]), 'MIT OR Apache-2.0');
    assert.equal(normalizeLicense(undefined), 'UNKNOWN');
    assert.equal(ALLOWED_LICENSES.has('UNKNOWN'), false, 'an undeclared license fails the audit');
  });
});

// ---- task-2381 SEA payload never reaches the npm tarball ----
describe("SEA payload never reaches the npm tarball", () => {
  // TASK-2381 reproduction: the SEA payload under build/sea/ must never reach the
  // npm tarball. build/sea/ is written by scripts/build-sea.ts and released via
  // scripts/package-native-release.ts; build/manifest.sha256 deliberately does not
  // cover it, so a packed build/sea/** made checksumViolations() fail publishing.
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

  const PACKAGE_FILES_WITH_SEA = [
    'build/px.mjs',
    'build/px.mjs.map',
    'build/asset-manifest.json',
    'build/manifest.sha256',
    'build/package.json',
    'build/sbom.json',
    'build/config/x',
    'build/migrations/x',
    'build/prompts/repair.md',
    'build/templates/x',
    'build/web/index.html',
    'build/web/manifest.json',
    'build/web/assets/index.js',
    'build/web/fonts/FONTS.txt',
    'build/web/fonts/OFL-Barlow-Condensed.txt',
    'build/web/fonts/OFL-JetBrains-Mono.txt',
    'build/web/fonts/barlow-condensed-latin-400.woff2',
    'build/web/fonts/jetbrains-mono-latin-400.woff2',
    'package.json',
    'README.md',
    'LICENSE',
    'NOTICES',
    'build/sea/px',
    'build/sea/manifest.sha256',
  ];

  test('violationsFor flags build/sea payload files as forbidden package files', () => {
    const violations = violationsFor(PACKAGE_FILES_WITH_SEA);
    assert.ok(
      violations.includes('forbidden package file: build/sea/px'),
      `expected build/sea/px to be forbidden, got: ${JSON.stringify(violations)}`,
    );
    assert.ok(
      violations.includes('forbidden package file: build/sea/manifest.sha256'),
      `expected build/sea/manifest.sha256 to be forbidden, got: ${JSON.stringify(violations)}`,
    );
    // The negation must not eat the rest of the build/ payload.
    assert.deepEqual(
      violations.filter(violation => !violation.startsWith('forbidden package file: build/sea/')),
      [],
    );
  });

  test('package.json files allowlist negates the SEA payload directory', () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
    assert.ok(
      manifest.files.some((entry: string) => /^!build\/sea/.test(entry)),
      `expected a !build/sea negation in files, got: ${JSON.stringify(manifest.files)}`,
    );
    for (const required of ['build/', 'LICENSE', 'README.md', 'NOTICES']) {
      assert.ok(manifest.files.includes(required), `files must still contain ${required}`);
    }
  });
});

// ---- task-1391 runtime entry points avoid import-equals syntax ----
describe("runtime entry points avoid import-equals syntax", () => {
  /**
   * Regression test for task-1391: TypeScript import-equals syntax errors.
   *
   * Node.js native TypeScript strip-only mode does not support the TypeScript
   * `import X = require(Y)` (import-equals) declaration or `export =` statements.
   * This test verifies that no such patterns remain in the runtime px.ts or
   * lib/index.ts,
   * which are the two files that serve as the entry point and barrel re-export.
   *
   * At the mission's parent commit (before the fix), this test fails because
   * the runtime px.ts contains `import missionStart = require('./lib/commands/mission-start.js')`
   * and runtime lib/index.ts contains ~19 import-equals declarations.
   *
   * After the fix, all import-equals declarations are replaced with standard ESM
   * imports and all export = statements are replaced with ESM named/default exports.
   */
  const repoRoot = path.resolve(import.meta.dirname, '..', '..', '..');
  const pxTsPath = path.join(repoRoot, 'src', 'entry', 'px.ts');
  const libIndexPath = path.join(repoRoot, 'src', 'interfaces', 'cli', 'runtime.ts');

  // Regex matches TypeScript import-equals: `import X = require('...')`
  // Also matches the variant: `import X = require("...")`
  const IMPORT_EQUALS_RE = /import\s+\w+\s*=\s*require\s*\(/;

  // Regex matches `export =` (but not `export {` or `export default`)
  const EXPORT_EQUALS_RE = /^export\s*=\s*/m;

  // Regex matches `export =` in a comment or string (negative filter)
  // We need to distinguish `export = fn` from `export { fn }`

  function readFileSafe(filePath: fs.PathOrFileDescriptor) {
    try {
      return fs.readFileSync(filePath, 'utf8');
    } catch (err) {
      return '';
    }
  }

  function findImportEqualsMatches(content: string, filePath: string) {
    const matches = [];
    const lines = content.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const lineNum = i + 1;
      if (IMPORT_EQUALS_RE.test(lines[i])) {
        matches.push({ lineNum, content: lines[i].trim() });
      }
    }
    return matches;
  }

  function findExportEqualsMatches(content: string, filePath: string) {
    const matches = [];
    const lines = content.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const lineNum = i + 1;
      const trimmed = lines[i].trim();
      // Match `export =` but not `export {` or `export default`
      if (/^export\s*=/.test(trimmed) && !/^export\s*\{/.test(trimmed)) {
        matches.push({ lineNum, content: trimmed });
      }
    }
    return matches;
  }

  test('px.ts must not contain import-equals declarations', () => {
    const content = readFileSafe(pxTsPath);
    const matches = findImportEqualsMatches(content, pxTsPath);
    assert.strictEqual(
      matches.length,
      0,
      `px.ts contains ${matches.length} import-equals declaration(s) which Node.js strip-only mode does not support:\n${matches.map(m => `  line ${m.lineNum}: ${m.content}`).join('\n')}`
    );
  });

  test('px.ts must not contain export = statements', () => {
    const content = readFileSafe(pxTsPath);
    const matches = findExportEqualsMatches(content, pxTsPath);
    assert.strictEqual(
      matches.length,
      0,
      `px.ts contains ${matches.length} export = statement(s):\n${matches.map(m => `  line ${m.lineNum}: ${m.content}`).join('\n')}`
    );
  });

  test('lib/index.ts must not contain import-equals declarations', () => {
    const content = readFileSafe(libIndexPath);
    const matches = findImportEqualsMatches(content, libIndexPath);
    assert.strictEqual(
      matches.length,
      0,
      `lib/index.ts contains ${matches.length} import-equals declaration(s) which Node.js strip-only mode does not support:\n${matches.map(m => `  line ${m.lineNum}: ${m.content}`).join('\n')}`
    );
  });

  test('lib/index.ts must not contain export = statements', () => {
    const content = readFileSafe(libIndexPath);
    const matches = findExportEqualsMatches(content, libIndexPath);
    assert.strictEqual(
      matches.length,
      0,
      `lib/index.ts contains ${matches.length} export = statement(s):\n${matches.map(m => `  line ${m.lineNum}: ${m.content}`).join('\n')}`
    );
  });
});

// ---- task-2288 canonical bundle is the sole executable package target ----
describe("canonical bundle is the sole executable package target", () => {
  const ROOT = path.resolve(import.meta.dirname, '..', '..', '..');

  // TASK-2288 retired the transitional CommonJS rollback tree. The build no longer
  // emits dist/; build/px.mjs is the sole executable product target, and rollback
  // is the coherent phase documented in docs/npm-package-major-migration.md rather
  // than a second distribution shipped alongside the bundle.
  test('task-2288 build emits the canonical bundle as the sole executable package target', () => {
    for (const file of ['build/px.mjs', 'build/px.mjs.map']) {
      assert.ok(fs.existsSync(path.join(ROOT, file)), `${file} must exist after npm run build`);
    }
    assert.ok(!fs.existsSync(path.join(ROOT, 'dist')),
      'the transitional CommonJS dist/ tree must not be emitted by the build');

    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    assert.equal(pkg.bin.px, 'build/px.mjs', 'package bin must point at the canonical bundle');
    assert.ok(!pkg.main, 'package must not declare a CommonJS main entry');
  });
});

// ---- task-2509 release publication trust ----
describe("release publication trust", () => {
  test('task-2509: release metadata accepts only matching normal SemVer versions', () => {
    assert.deepEqual(parseNormalVersion('1.5.120'), [1, 5, 120]);
    assert.equal(parseNormalVersion('1.5.120-beta.1'), null);
    assert.equal(validateMetadata({ version: '1.5.120' }), '1.5.120');
    assert.throws(() => validateMetadata({ version: 'bad' }), /normal SemVer/);
  });

  test('the release audit reads pnpm-lock.yaml, not a package-lock.json that no longer exists (TASK-2707)', () => {
    const ROOT = path.resolve(import.meta.dirname, '..', '..', '..');
    const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    assert.match(manifest.scripts.prepublishOnly, /pnpm audit --prod/);
    assert.doesNotMatch(manifest.scripts.prepublishOnly, /(^|[^p])npm audit/, 'npm audit fails with ENOLOCK without package-lock.json');
    assert.equal(fs.existsSync(path.join(ROOT, 'package-lock.json')), false);
    assert.equal(fs.existsSync(path.join(ROOT, 'pnpm-lock.yaml')), true);
  });

  test('task-2509: normal releases must advance the current normal release', () => {
    assert.equal(isNewerNormalVersion('1.5.120', '1.5.119'), true);
    assert.equal(isNewerNormalVersion('1.5.119', '1.5.119'), false);
    assert.equal(isNewerNormalVersion('1.5.118', '1.5.119'), false);
  });

  function withReleaseRoot(run: (root: string) => void) {
    const root = registeredMkdtemp('task-2509-release-');
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ version: '1.5.120' }));
    try { run(root); } finally { fs.rmSync(root, { recursive: true, force: true }); }
  }

  test('task-2509: tag collision and another SHA publication fail closed', () => {
    withReleaseRoot(root => {
      const tagElsewhere = (command: string) => command === 'git'
        ? { status: 0, stdout: 'other-sha\n', stderr: '' }
        : { status: 1, stdout: '', stderr: 'E404 Not Found' };
      assert.throws(() => validateTrustedRelease(root, 'trusted-sha', tagElsewhere), /not trusted SHA/);

      const publishedElsewhere = (command: string, args: string[]) => {
        if (command === 'npm' && args[2] === 'gitHead') { return { status: 0, stdout: '"other-sha"', stderr: '' }; }
        if (command === 'npm' && args[1].includes('@1.5.120')) { return { status: 0, stdout: '"1.5.120"', stderr: '' }; }
        if (command === 'npm') { return { status: 0, stdout: '"1.5.119"', stderr: '' }; }
        return { status: 1, stdout: '', stderr: '' };
      };
      assert.throws(() => validateTrustedRelease(root, 'trusted-sha', publishedElsewhere), /different SHA/);
    });
  });

  test('unchanged latest publication from an earlier SHA skips every mutation (TASK-2811)', () => {
    withReleaseRoot(root => {
      const calls: string[][] = [];
      const run = (executable: string, args: string[]) => {
        calls.push([executable, ...args]);
        assert.equal(executable, 'npm', 'skip must not inspect or modify Git or GitHub artifacts');
        assert.equal(args[0], 'view', 'skip must not run lifecycle hooks or publish');
        return { status: 0, stdout: JSON.stringify(args[2] === 'gitHead' ? 'earlier-sha' : '1.5.120'), stderr: '' };
      };
      assert.doesNotThrow(() => publishTrustedRelease(root, 'trusted-sha', run));
      assert.deepEqual(calls.map(call => call.slice(0, 4)), [
        ['npm', 'view', '@magnusekdahl/parallix@1.5.120', 'version'],
        ['npm', 'view', '@magnusekdahl/parallix@1.5.120', 'gitHead'],
        ['npm', 'view', '@magnusekdahl/parallix', 'version'],
      ]);
    });
  });

  test('older foreign publication and missing publication SHA cannot skip (TASK-2811)', () => {
    withReleaseRoot(root => {
      for (const [latest, gitHead] of [['1.5.121', 'earlier-sha'], ['1.5.120', null], ['1.5.120', '']]) {
        const run = (_executable: string, args: string[]) => ({
          status: 0, stderr: '', stdout: JSON.stringify(args[2] === 'gitHead' ? gitHead
            : args[1].includes('@1.5.120') ? '1.5.120' : latest),
        });
        assert.throws(() => publishTrustedRelease(root, 'trusted-sha', run), /different SHA/);
      }
    });
  });

  test('unpublished equal or older versions fail before mutation (TASK-2811)', () => {
    withReleaseRoot(root => {
      for (const latest of ['1.5.120', '1.5.121']) {
        const run = (executable: string, args: string[]) => {
          assert.equal(executable, 'npm');
          assert.equal(args[0], 'view');
          return args[1].includes('@1.5.120')
            ? { status: 1, stdout: '', stderr: 'E404 Not Found' }
            : { status: 0, stdout: JSON.stringify(latest), stderr: '' };
        };
        assert.throws(() => publishTrustedRelease(root, 'trusted-sha', run), /not newer/);
      }
    });
  });

  test('token credentials remain forbidden even for unchanged versions (TASK-2811)', () => {
    withReleaseRoot(root => {
      for (const key of ['NPM_TOKEN', 'NODE_AUTH_TOKEN']) {
        assert.throws(() => publishTrustedRelease(root, 'trusted-sha', () => {
          assert.fail('credentials must be rejected before running commands');
        }, { [key]: 'disallowed-token' }), /Trusted Publishing/);
      }
    });
  });

  test('task-2509: npm lookup errors fail closed', () => {
    withReleaseRoot(root => {
      assert.throws(
        () => validateTrustedRelease(root, 'trusted-sha', () => ({ status: 1, stdout: '', stderr: 'E503 registry unavailable' })),
        /npm view.*failed/,
      );
    });
  });

  test('registry failures at each lookup and publication failures remain errors (TASK-2811)', () => {
    withReleaseRoot(root => {
      for (const failedLookup of [1, 2, 3]) {
        let lookup = 0;
        const run = (_executable: string, args: string[]) => {
          lookup += 1;
          return lookup === failedLookup
            ? { status: 1, stdout: '', stderr: 'E503 registry unavailable' }
            : { status: 0, stdout: JSON.stringify(args[2] === 'gitHead' ? 'earlier-sha' : '1.5.120'), stderr: '' };
        };
        assert.throws(() => publishTrustedRelease(root, 'trusted-sha', run), /npm view.*failed/);
      }
      const run = (executable: string, args: string[]) => {
        if (args[0] === 'view') { return { status: 1, stdout: '', stderr: 'E404 Not Found' }; }
        if (executable === 'git') { return { status: 1, stdout: '', stderr: '' }; }
        if (args[0] === 'publish') { return { status: 1, stdout: '', stderr: 'publication denied' }; }
        return { status: 0, stdout: '', stderr: '' };
      };
      assert.throws(() => publishTrustedRelease(root, 'trusted-sha', run), /publication denied/);
      fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ version: 'bad' }));
      assert.throws(() => publishTrustedRelease(root, 'trusted-sha', () => {
        assert.fail('malformed metadata must fail before commands');
      }), /normal SemVer/);
    });
  });

  test('task-2509: release flow publishes, tags, and creates the matching release', () => {
    for (const initialPublication of [false, true]) {
      withReleaseRoot(root => {
        const calls: string[][] = [];
        const run = (executable: string, args: string[]) => {
          calls.push([executable, ...args]);
          if (executable === 'npm' && args[0] === 'view' && args[1].includes('@1.5.120')) {
            return { signal: null,  status: 1, stdout: '', stderr: 'E404 Not Found' };
          }
          if (executable === 'npm' && args[0] === 'view') { return initialPublication
            ? { status: 1, stdout: '', stderr: 'E404 Not Found' }
            : { status: 0, stdout: '"1.5.119"', stderr: '' }; }
          if (executable === 'git' && args[0] === 'rev-parse') { return { signal: null,  status: 1, stdout: '', stderr: '' }; }
          if (executable === 'gh' && args[0] === 'release' && args[1] === 'view') {
            return { signal: null,  status: 1, stdout: '', stderr: 'release not found' };
          }
          return { signal: null,  status: 0, stdout: '', stderr: '' };
        };
        publishTrustedRelease(root, 'trusted-sha', run);
        assert.deepEqual(calls.filter(call => call[0] === 'git' && call[1] === 'tag'), [['git', 'tag', 'v1.5.120', 'trusted-sha']]);
        assert.ok(calls.some(call => call.join(' ') === 'npm publish --access public --provenance --registry=https://registry.npmjs.org'));
        assert.ok(calls.some(call => call.join(' ') === 'gh release create v1.5.120 --target trusted-sha --generate-notes'));
        assert.deepEqual(calls.filter(call => !(call[1] === 'view' || call[1] === 'rev-parse')), [
          ['npm', 'run', 'prepack'], ['npm', 'run', 'prepublishOnly'],
          ['npm', 'publish', '--access', 'public', '--provenance', '--registry=https://registry.npmjs.org'],
          ['git', 'tag', 'v1.5.120', 'trusted-sha'], ['git', 'push', 'origin', 'v1.5.120'],
          ['gh', 'release', 'view', 'v1.5.120'],
          ['gh', 'release', 'create', 'v1.5.120', '--target', 'trusted-sha', '--generate-notes'],
        ]);
      });
    }
  });

  test('same-SHA retry completes absent artifacts and rejects colliding tags before mutation (TASK-2811)', () => {
    withReleaseRoot(root => {
      for (const collision of [false, true]) {
        const calls: string[][] = [];
        const run = (executable: string, args: string[]) => {
          calls.push([executable, ...args]);
          if (executable === 'npm' && args[0] === 'view') {
            return { status: 0, stdout: JSON.stringify(args[2] === 'gitHead' ? 'trusted-sha' : '1.5.120'), stderr: '' };
          }
          if (executable === 'git' && args[0] === 'rev-parse') {
            return { status: collision ? 0 : 1, stdout: 'other-sha', stderr: '' };
          }
          if (executable === 'gh' && args[1] === 'view') {
            return { status: 1, stdout: '', stderr: 'release not found' };
          }
          return { status: 0, stdout: '', stderr: '' };
        };
        if (collision) {
          assert.throws(() => publishTrustedRelease(root, 'trusted-sha', run), /not trusted SHA/);
          assert.ok(calls.every(call => call[1] === 'view' || call[1] === 'rev-parse'));
        } else {
          publishTrustedRelease(root, 'trusted-sha', run);
          assert.deepEqual(calls.filter(call => call[1] !== 'view' && call[1] !== 'rev-parse'), [
            ['npm', 'run', 'prepack'], ['npm', 'run', 'prepublishOnly'],
            ['git', 'tag', 'v1.5.120', 'trusted-sha'], ['git', 'push', 'origin', 'v1.5.120'],
            ['gh', 'release', 'view', 'v1.5.120'],
            ['gh', 'release', 'create', 'v1.5.120', '--target', 'trusted-sha', '--generate-notes'],
          ]);
        }
      }
    });
  });

  test('task-2509: rerun reuses the existing GitHub Release by its verified tag', () => {
    withReleaseRoot(root => {
      const calls: string[][] = [];
      const run = (executable: string, args: string[]) => {
        calls.push([executable, ...args]);
        if (executable === 'git') { return { signal: null,  status: 0, stdout: 'trusted-sha\n', stderr: '' }; }
        if (executable === 'npm' && args[2] === 'gitHead') { return { signal: null,  status: 0, stdout: '"trusted-sha"', stderr: '' }; }
        if (executable === 'npm' && args[0] === 'view') { return { signal: null,  status: 0, stdout: '"1.5.120"', stderr: '' }; }
        // A release whose stored targetCommitish is a branch name is still bound to its tag.
        if (executable === 'gh') { return { signal: null,  status: 0, stdout: 'tag: v1.5.120\ntarget: main\n', stderr: '' }; }
        return { signal: null,  status: 0, stdout: '', stderr: '' };
      };
      publishTrustedRelease(root, 'trusted-sha', run);
      assert.ok(!calls.some(call => call[0] === 'npm' && call[1] === 'publish'));
      assert.ok(!calls.some(call => call[0] === 'git' && (call[1] === 'tag' || call[1] === 'push')));
      assert.ok(!calls.some(call => call[0] === 'gh' && call[2] === 'create'));
    });
  });

  test('task-2509: rerun accepts publication and tag only for the same trusted SHA', () => {
    withReleaseRoot(root => {
      const sameSha = (command: string, args: string[]) => {
        if (command === 'git') { return { status: 0, stdout: 'trusted-sha\n', stderr: '' }; }
        if (args[2] === 'gitHead') { return { status: 0, stdout: '"trusted-sha"', stderr: '' }; }
        return { status: 0, stdout: '"1.5.120"', stderr: '' };
      };
      assert.deepEqual(validateTrustedRelease(root, 'trusted-sha', sameSha), {
        version: '1.5.120', tag: 'v1.5.120', alreadyPublished: true, tagExists: true,
      });
    });
  });
});
