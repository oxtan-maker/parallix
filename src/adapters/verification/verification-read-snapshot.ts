import { git, type GitReader } from '../git/git.js';
import { verificationToolchainIdentity } from './verification-proof-inputs.js';

/**
 * A whole-tree listing of one commit is immutable and large (about a megabyte), and its reader keeps
 * only a digest, so retaining one per revision would hold the listings for nothing.
 */
const isTreeListing = (args: readonly string[]): boolean => args.includes('ls-tree') && args.includes('--full-tree');

/** One board read's immutable view of checkout inputs, never shared across builds. */
export class VerificationReadSnapshot {
  private readonly _values = new Map<string, unknown>();

  constructor(private readonly _git: GitReader = git) {}

  memo<T>(key: string, read: () => T): T {
    if (!this._values.has(key)) { this._values.set(key, read()); }
    return this._values.get(key) as T;
  }

  readonly git: GitReader = (args, options) => (isTreeListing(args)
    ? this._git(args, options)
    : this.memo(JSON.stringify(['git', args, options]), () => this._git(args, options)));

  toolchain(searchPath: string): string {
    return this.memo(JSON.stringify(['toolchain', searchPath]), () => verificationToolchainIdentity(searchPath));
  }
}
