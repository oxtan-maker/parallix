// bootstrap-e2e-parallix-home.ts — PARALLIX_HOME isolation preload for the
// standalone local-boundary test entries (TASK-2554).
//
// These entries (test:agent-e2e, test:jev-lifecycle-e2e, and the tui-spawn solo request)
// run without the full unit bootstrap because they need the operator's
// real HOME (the real-agent smoke copies the operator's configured Pi model
// files) and real curl. They still must not resolve the operator's default
// PARALLIX_HOME: this preload gives the test process a per-run temporary
// PARALLIX_HOME before any test module loads, so no code path in the process
// can write the operator's real parallix.db. Tests that set an explicit test
// home (process.env.PARALLIX_HOME in the test, or a PARALLIX_HOME in a spawned
// child's env) are unaffected — the explicit value simply overrides this
// default, exactly like the unit bootstrap.
//
// The default-database guard arms BEFORE the override so it protects the
// database this process would otherwise have resolved.
import { checkoutTestTmpdir, createTestTranscriptRoot, restoreFixtureTmpdir } from './lib/test-tmpdir.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startDefaultDbGuard } from './lib/default-db-guard.js';
// Binds the recovery-store filesystem for every test process (TASK-2642).
import './lib/bootstrap-recovery-evidence-fs.js';

startDefaultDbGuard('e2e-test');

restoreFixtureTmpdir();
const transcriptRoot = createTestTranscriptRoot(() => {});
process.env.PARALLIX_TERMINAL_TRANSCRIPT_DIR = transcriptRoot;
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'parallix-e2e-home-'));
process.env.PARALLIX_HOME = tempRoot;
// Generic synthetic CLI runs use per-process disposable admission state, never
// the enclosing gate. The real-agent smoke replaces this with its own shared
// disposable lease home before both selection and lifecycle launch. Manual
// replays may name that home explicitly without exposing operator state.
process.env.PARALLIX_CUSTOM_ADMISSION_HOME = process.env.PARALLIX_E2E_CUSTOM_ADMISSION_HOME
  || process.env.PARALLIX_HOME;
// Isolated fixtures cannot inherit the invoking mission's write fence or
// terminal capture. Their workers establish ownership within the fixture.
for (const key of ['PARALLIX_GATE_OWNER', 'PARALLIX_CUSTOM_ADMISSION_REPOSITORY', 'PARALLIX_WORKFLOW_OPERATION', 'PARALLIX_WORKFLOW_GENERATION', 'PARALLIX_AGENT_LAUNCH', 'PARALLIX_MISSION_TERMINAL', 'PARALLIX_MISSION_SOCKET', 'PARALLIX_OPERATION_CAPTURE']) {
  delete process.env[key];
}
fs.mkdirSync(tempRoot, { recursive: true });
// A file run on its own starts its workflow processes with the same warm
// bytecode cache as the suite runner, so its timings match the suite's.
process.env.NODE_COMPILE_CACHE ??= path.join(
  checkoutTestTmpdir(process.env.PARALLIX_EXECUTION_ROOT || process.cwd()), 'node-compile-cache');

// Register with the runner's temp-root manifest when running under
// run-default-tests.ts so a SIGKILL'd e2e worker's home is reclaimed too.
const manifestDir = process.env.PARALLIX_TEST_MANIFEST_DIR;
function flushManifest() {
  if (!manifestDir) { return; }
  try {
    fs.writeFileSync(path.join(manifestDir, `${process.pid}.json`), JSON.stringify([tempRoot, transcriptRoot]));
  } catch (_) {
    // best-effort manifest write
  }
}
flushManifest();

let cleanupRan = false;
function cleanupTempDirs() {
  if (cleanupRan) { return; }
  cleanupRan = true;
  try {
    fs.rmSync(tempRoot, { recursive: true, force: true });
    fs.rmSync(transcriptRoot, { recursive: true, force: true });
  } catch (_) {
    // best-effort cleanup only
  }
}

// process.on('exit') does not fire when a signal terminates the process
// without a handler; mirror the unit bootstrap's SIGTERM registration.
process.on('SIGTERM', () => {
  cleanupTempDirs();
  process.exit(128 + 15);
});
process.on('exit', cleanupTempDirs);
