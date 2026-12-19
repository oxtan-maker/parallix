// PX-0122 round 6 F18: the combined collision proof reads blob bytes through
// redirected descriptors, never through a captured stdout bound. A capture-bound
// overflow (ENOBUFS above the bound) must not flip a fully restored state to
// "not preserved" after the landing. Tier: unit (ADR 0057) — in-process with a
// mocked child_process boundary and isolated state.
import test from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'child_process';
import fs from 'node:fs';
import path from 'node:path';
import { mkdtemp } from '../../../helpers/temp-dir.js';
import { moduleMockOptions } from '../../../lib/module-mock.js';

const { mock } = test;

const STASH_OID = 'a1'.repeat(20);
const BASE_OID = 'b2'.repeat(20);
const HEAD_OID = 'c3'.repeat(20);
const STASH_TREE_OID = 'd4'.repeat(20);
const MERGED_BYTES = Buffer.from('merged current bytes\n');

/**
 * The fake child_process boundary. `cat-file` must arrive through a redirected
 * stdout descriptor: a captured call simulates the overflow error the old
 * 64 MiB bound raised, so a proof reading blobs through the capture fails red.
 */
const catFileCalls: { streamed: boolean }[] = [];
const fakeExecFileSync = (command: string, args: string[], options: { stdio?: unknown[] } = {}): string => {
  // The descriptor-streamed calls run as ['-C', rootDir, subcommand, ...]; the
  // merge-file call takes absolute paths without a prefix.
  const subcommand = args[0] === '-C' ? args[2] : args[0];
  if (subcommand === 'cat-file') {
    const descriptor = Array.isArray(options.stdio) ? options.stdio[1] : undefined;
    if (typeof descriptor === 'number') {
      catFileCalls.push({ streamed: true });
      fs.writeSync(descriptor, MERGED_BYTES);
      return '';
    }
    catFileCalls.push({ streamed: false });
    throw Object.assign(new Error('stdout maxBuffer exceeded'), { code: 'ENOBUFS' });
  }
  if (subcommand === 'merge-file') {
    // args: ['merge-file', '-q', '--', current, base, other]; write the merged
    // result into the current copy the proof compares against the worktree.
    fs.writeFileSync(args[3], MERGED_BYTES);
    return '';
  }
  throw new Error(`unexpected execFileSync invocation: ${[command, ...args].join(' ')}`);
};

mock.module('node:child_process', moduleMockOptions({ ...childProcess, execFileSync: fakeExecFileSync }));

const { stashPreservedAfterCollision } = await import(
  `../../../../src/adapters/git/stash-restore.js?mock=${Date.now()}`) as typeof import('../../../../src/adapters/git/stash-restore.js');

/** The scripted GitReader: an exact proof failure, two parents, matching index entries. */
function scriptedRunner(): (args: string[]) => { status: number | null; stdout: string; stderr: string } {
  const replies = new Map<string, { status: number | null; stdout: string; stderr: string }>([
    // The exact proof fails: the working-tree state differs from the stash.
    [`--literal-pathspecs diff --quiet --no-ext-diff ${STASH_OID} -- script.sh`, { status: 1, stdout: '', stderr: '' }],
    [`diff --name-only --no-renames -z ${STASH_OID}^1 ${STASH_OID} --`, { status: 0, stdout: 'script.sh\0', stderr: '' }],
    [`diff --name-only --no-renames -z ${STASH_OID}^1 ${STASH_OID}^2 --`, { status: 0, stdout: 'script.sh\0', stderr: '' }],
    [`cat-file commit ${STASH_OID}`, { status: 0, stdout: `tree ${STASH_TREE_OID}\nparent ${BASE_OID}\nparent ${HEAD_OID}\n\nrecovery\n`, stderr: '' }],
    [`--literal-pathspecs ls-tree -z ${STASH_OID}^2 -- script.sh`, { status: 0, stdout: `100644 blob ${STASH_TREE_OID}\tscript.sh\0`, stderr: '' }],
    [`--literal-pathspecs ls-files -s -z -- script.sh`, { status: 0, stdout: `100644 ${STASH_TREE_OID} 0\tscript.sh\0`, stderr: '' }],
    [`rev-parse -q --verify ${STASH_OID}^1:script.sh`, { status: 0, stdout: `${BASE_OID}\n`, stderr: '' }],
    [`rev-parse -q --verify HEAD:script.sh`, { status: 0, stdout: `${HEAD_OID}\n`, stderr: '' }],
    [`rev-parse -q --verify ${STASH_OID}:script.sh`, { status: 0, stdout: `${STASH_TREE_OID}\n`, stderr: '' }],
  ]);
  return (args: string[]) => {
    const reply = replies.get(args.join(' '));
    if (!reply) { throw new Error(`unexpected git invocation: ${args.join(' ')}`); }
    return reply;
  };
}

test('the recovery proof streams blob inputs through redirected descriptors instead of a captured bound (PX-0122 round 6 F18)', () => {
  const root = mkdtemp('px-0122-stream-proof-');
  try {
    // The recovery state: the working tree holds the merged bytes the pop
    // produced; the live index matches the stash index entry.
    fs.writeFileSync(path.join(root, 'script.sh'), MERGED_BYTES);
    const result = stashPreservedAfterCollision(scriptedRunner(), root, STASH_OID);
    assert.equal(result, true, 'the fully restored state proves preserved');
    assert.ok(catFileCalls.length > 0, 'the proof read blob bytes');
    assert.ok(catFileCalls.every(call => call.streamed),
      'every blob read went through a redirected descriptor, never the capture bound');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
