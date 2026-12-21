import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertSupportedPiSdk } from './pi-sdk-types.js';
import type { PiSdk } from './pi-sdk-types.js';

const PI_SDK_PACKAGE = '@earendil-works/pi-coding-agent';
const requireManifest = createRequire(import.meta.url);

/**
 * Version from the package manifest of the module the lazy import resolves.
 * The SDK's exported VERSION follows PI_PACKAGE_DIR, which may name another install.
 * Undefined means the package does not resolve; the import then reports that.
 */
function resolvedSdkVersion(): string | null | undefined {
  let dir: string;
  try { dir = path.dirname(fileURLToPath(import.meta.resolve(PI_SDK_PACKAGE))); }
  catch { return undefined; }
  for (let next = path.dirname(dir); ; dir = next, next = path.dirname(dir)) {
    try {
      const manifest = requireManifest(path.join(dir, 'package.json')) as { name?: unknown; version?: unknown };
      if (manifest.name === PI_SDK_PACKAGE) { return typeof manifest.version === 'string' ? manifest.version : null; }
    } catch { /* no manifest at this level */ }
    if (next === dir) { return null; }
  }
}

/** Import the external Pi SDK, refusing an unsupported version before its code runs. */
export async function importSupportedPiSdk(): Promise<{ sdk: PiSdk; version: string | null }> {
  const resolved = resolvedSdkVersion();
  const version = resolved === undefined ? null : assertSupportedPiSdk(resolved);
  const sdk = await (new Function('p', 'return import(p)') as (specifier: string) => Promise<PiSdk>)(PI_SDK_PACKAGE);
  return { sdk, version };
}
