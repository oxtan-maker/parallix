#!/bin/sh
# Start via POSIX sh so an inherited BASH_ENV cannot run before this script has
# a chance to clear it. The verifier itself requires Bash below.
# The sentinel alone is not enough: a parent verifier can legitimately pass it
# through its environment while this executable is still entered by `/bin/sh`.
# Re-exec unless we have both a clean environment and a Bash interpreter.
if [ "${VERIFY_LOCAL_CLEAN_BASH:-}" != "1" ] || [ -z "${BASH_VERSION:-}" ]; then
  exec env -u BASH_ENV VERIFY_LOCAL_CLEAN_BASH=1 bash "$0" "$@"
fi

# verify-local.sh — local development verification gate
# Usage: ./scripts/verify-local.sh <subcommand>
# Subcommands:
#   docs             — verify documentation completeness
#   static-analysis  — run ESLint, tsc typecheck, and test-hygiene checks
#   integrate        — run configured integration-time gates for changed areas
#   all              — run the repo's general fast verification suite
#   workflow         — alias for the general fast verification suite
#   (other)          — fall back to the general fast verification suite
#   (none)           — no-op (default gate behavior)

set -euo pipefail

subcommand="${1:-}"
# Suppress inherited coverage before even the runtime probe or build can emit
# raw V8 reports. Integration retains its independently covered commands.
case "$subcommand" in
  ""|docs|static-analysis|integrate) ;;
  *) export PARALLIX_TEST_COVERAGE=0; unset NODE_V8_COVERAGE NODE_OPTIONS ;;
esac
SCRIPT_DIR="$(cd -- "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEFAULT_REPO_ROOT="$(cd -- "${SCRIPT_DIR}/.." && pwd)"
# The caller may select a mission worktree explicitly. Do not silently verify
# the checkout containing this script when that root is supplied.
REPO_ROOT="${PARALLIX_EXECUTION_ROOT:-$DEFAULT_REPO_ROOT}"
if [[ ! -f "$REPO_ROOT/package.json" ]]; then
  echo "FAIL: PARALLIX_EXECUTION_ROOT is not a repository checkout: $REPO_ROOT" >&2
  exit 1
fi
REPO_ROOT="$(cd -- "$REPO_ROOT" && pwd)"
export PARALLIX_EXECUTION_ROOT="$REPO_ROOT"
cd "$REPO_ROOT"

# `bash -lc` may activate an old NVM default after Parallix has already been
# launched with a supported runtime. The default suite uses `node --test`, so
# ensure npm resolves a Node version that satisfies package.json's >=20 engine.
node_major() {
  "$1" --v8-pool-size=1 -p 'process.versions.node.split(".")[0]' 2>/dev/null || true
}

select_supported_node() {
  local candidate major nvm_dir version
  local candidates=()

  [[ -n "${PARALLIX_NODE:-}" ]] && candidates+=("$PARALLIX_NODE")
  candidates+=("$(command -v node)")
  [[ -x "$HOME/.local/bin/node" ]] && candidates+=("$HOME/.local/bin/node")

  nvm_dir="${NVM_DIR:-$HOME/.nvm}/versions/node"
  if [[ -d "$nvm_dir" ]]; then
    for version in "$nvm_dir"/*; do
      [[ -x "$version/bin/node" ]] && candidates+=("$version/bin/node")
    done
  fi

  for candidate in "${candidates[@]}"; do
    [[ -n "$candidate" && -x "$candidate" ]] || continue
    major="$(node_major "$candidate")"
    if [[ "$major" =~ ^[0-9]+$ ]] && (( major >= 20 )); then
      export PATH="$(dirname "$candidate"):$PATH"
      return 0
    fi
  done

  echo "FAIL: Node.js >=20 is required for verification; found $(node --version 2>/dev/null || echo 'no node')." >&2
  return 1
}

select_supported_node

# Apple Git 2.24 lacks `git init -b`, while the fixture suite uses that modern
# spelling. Keep the compatibility shim scoped to verification so production
# Git calls retain the operator's configured executable.
PARALLIX_REAL_GIT="${PARALLIX_TEST_REAL_GIT:-$(command -v git)}"
[[ "$PARALLIX_REAL_GIT" -ef "$SCRIPT_DIR/git" ]] && PARALLIX_REAL_GIT=/usr/bin/git
export PARALLIX_REAL_GIT
export PATH="${SCRIPT_DIR}:$PATH"

# Admit expensive commands before builds, static analysis or test discovery.
case "$subcommand" in
  ""|docs) ;;
  integrate)
    if [[ "${INTEGRATE_DRY_RUN:-}" != "true" ]]; then
      node "$SCRIPT_DIR/check-runner-health.ts" integrate || exit $?
    fi
    ;;
  *) node "$SCRIPT_DIR/check-runner-health.ts" || exit $? ;;
esac

gate_all() {
  # Release-metadata tests verify the published bundle payload, including every
  # SQLite migration. Build it here so this declared gate never validates a
  # stale ignored build/ tree after a rebase or fresh checkout.
  npm run build || return 1
  # The complete unit population has a reviewed fast partition: stateless
  # allowlisted files share one worker and every other unit file remains
  # process-isolated. Keep the per-test headroom guard enabled while avoiding
  # redundant Node worker startup that otherwise exhausts the suite CPU cap.
  env -u NODE_V8_COVERAGE -u NODE_OPTIONS PARALLIX_TEST_COVERAGE=0 node --import tsx scripts/verify-active-units.ts
}

# Static-analysis gate: standard ESLint/TypeScript statuses plus test hygiene.
gate_static_analysis() {
  echo "=== Static Analysis Gate ==="

  # Stage 1: standard ESLint status owns errors and warnings.
  echo "[1/4] Running ESLint..."
  if ! npx --yes eslint src/ web/ --max-warnings 0; then
    echo "FAIL: ESLint rejected source diagnostics"
    return 1
  fi
  echo "PASS: ESLint clean (zero warnings)"

  # Stage 2: both production/web and script projects must compile.
  echo "[2/4] Running npm run typecheck..."
  if ! npm run typecheck; then
    echo "FAIL: tsc typecheck failed"
    return 1
  fi
  echo "PASS: tsc typecheck clean"

  # Stage 3: Test-hygiene scanner
  echo "[3/4] Running test-hygiene check..."
  if ! bash scripts/test-hygiene.sh; then
    echo "FAIL: test-hygiene scanner found violations"
    return 1
  fi
  if ! npx tsx test/lib/test-layout-validation.ts; then
    echo "FAIL: test layout or verification-lane registration drifted"
    return 1
  fi
  echo "PASS: test-hygiene clean"

  # Stage 4: Test typecheck (check-only project; production emission is owned
  # exclusively by the canonical bundler).
  echo "[4/4] Running test typecheck..."
  if ! npx tsc --noEmit --project tsconfig.test.json; then
    echo "FAIL: test typecheck failed"
    return 1
  fi
  echo "PASS: test typecheck clean"

  echo "=== Static Analysis Gate: ALL STAGES PASSED ==="
  return 0
}

gate_integrate() {
  local real_agent="${PARALLIX_REAL_AGENT:-}"
  local real_agent_model="${PARALLIX_REAL_AGENT_MODEL:-}"
  local saw_real_agent=0
  local saw_real_agent_model=0

  while [ "$#" -gt 0 ]; do
    case "$1" in
      --real-agent|--real-agent-model)
        if [ "$#" -lt 2 ] || [ -z "$2" ] || [[ "$2" == --* ]]; then
          echo "FAIL: $1 requires a value" >&2
          return 1
        fi
        if [ "$1" = "--real-agent" ]; then
          if [ "$saw_real_agent" -eq 1 ]; then echo "FAIL: --real-agent may be supplied only once" >&2; return 1; fi
          real_agent="$2"; saw_real_agent=1
        else
          if [ "$saw_real_agent_model" -eq 1 ]; then echo "FAIL: --real-agent-model may be supplied only once" >&2; return 1; fi
          real_agent_model="$2"; saw_real_agent_model=1
        fi
        shift 2
        ;;
      *) echo "FAIL: unknown integrate option: $1" >&2; return 1 ;;
    esac
  done

  if [ -n "$real_agent" ] || [ -n "$real_agent_model" ]; then
    if [ -z "$real_agent" ] || [ -z "$real_agent_model" ]; then
      echo "FAIL: --real-agent and --real-agent-model must be supplied together" >&2
      return 1
    fi
    if [ "$real_agent" != "codex" ]; then
      echo "FAIL: unsupported real agent $real_agent (supported: codex)" >&2
      return 1
    fi
    if [ "$real_agent_model" != "gpt-6-luna" ]; then
      echo "FAIL: unsupported Codex real-agent model $real_agent_model (supported: gpt-6-luna)" >&2
      return 1
    fi
  fi

  if [ "${INTEGRATE_DRY_RUN:-}" != "true" ]; then
    gate_static_analysis || return 1
  fi

  PARALLIX_REAL_AGENT="$real_agent" PARALLIX_REAL_AGENT_MODEL="$real_agent_model" node --v8-pool-size=1 --input-type=module <<'NODE'
import fs from 'node:fs';
import path from 'node:path';
import childProcess from 'node:child_process';
import { pathToFileURL } from 'node:url';

// The planner has only erasable types and builtin imports. Older supported
// verification runtimes retain the same tsx loader used before this fast path.
if (!process.features.typescript) {
  const { register } = await import('tsx/esm/api');
  register();
}

const repoRoot = process.cwd();
const realAgent = String(process.env.PARALLIX_REAL_AGENT || '');
const realAgentModel = String(process.env.PARALLIX_REAL_AGENT_MODEL || '');
const {
  readIntegrationConfig,
  parseFilesToAreas,
  orderIntegrationGates,
  gateMatchesChangedAreas,
} = await import(pathToFileURL(path.join(repoRoot, 'src/adapters/cli/commands/integrate-gate-plan.ts')).href);

function log(message = '') {
  process.stdout.write(`${message}\n`);
}

function fail(message) {
  process.stderr.write(`${message}\n`);
}

function detectChangedAreasFromGit() {
  const baseProbe = childProcess.spawnSync('git', ['branch', '--list', 'main', 'master', '--format=%(refname:short)'], {
    cwd: repoRoot,
    encoding: 'utf8'
  });
  const baseBranch = (baseProbe.stdout || '')
    .split('\n')
    .map(line => line.trim())
    .find(Boolean) || 'main';

  const diffResult = childProcess.spawnSync('git', ['diff', '--name-only', baseBranch, '--', '.'], {
    cwd: repoRoot,
    encoding: 'utf8'
  });
  if (diffResult.status === 0 && (diffResult.stdout || '').trim()) {
    return parseFilesToAreas(diffResult.stdout);
  }

  const headDiff = childProcess.spawnSync('git', ['diff', '--name-only', 'HEAD', '--', '.'], {
    cwd: repoRoot,
    encoding: 'utf8'
  });
  if (headDiff.status === 0 && (headDiff.stdout || '').trim()) {
    return parseFilesToAreas(headDiff.stdout);
  }

  return [];
}

function resolveChangedAreas() {
  if (Object.prototype.hasOwnProperty.call(process.env, 'INTEGRATE_CHANGED_AREAS')) {
    return String(process.env.INTEGRATE_CHANGED_AREAS || '')
      .split(/\s+/)
      .map(area => area.trim())
      .filter(Boolean);
  }
  return detectChangedAreasFromGit();
}

const configPath = process.env.INTEGRATION_CONFIG_PATH || path.join(repoRoot, 'config', 'integration-pipelines.json');
const configResult = readIntegrationConfig(configPath);
if (!configResult.ok) {
  fail(`integration-gates: ${configResult.error}; mandatory integration gate plan is unavailable`);
  process.exit(1);
}

const config = configResult.config || {};
if (!config.gates || Object.keys(config.gates).length === 0) {
  fail('integration-gates: no gates defined in config; mandatory integration gate plan is unavailable');
  process.exit(1);
}

const changedAreas = resolveChangedAreas();
const orderedGates = orderIntegrationGates(config);
// An unconditional defense must run even when a change has no classified
// area. For an empty/no-area diff, retain only unconditional gates so the
// area-scoped lifecycle E2E and real-agent smoke gates keep their selection
// behavior. Configurations without an unconditional gate retain the legacy
// matcher behavior.
const alwaysGates = orderedGates.filter(gate => gate.always);
const relevantGates = changedAreas.length === 0 && alwaysGates.length > 0
  ? alwaysGates
  : orderedGates.filter(gate => gateMatchesChangedAreas(gate.key, changedAreas, gate.areas, gate.always));

if (relevantGates.length === 0) {
  fail('integration-gates: no applicable gates; mandatory integration suite is unavailable');
  process.exit(1);
}

if (String(process.env.INTEGRATE_DRY_RUN || '').toLowerCase() === 'true') {
  log('integration-gates: resolved gate plan:');
  for (const gate of relevantGates) {
    log(`${gate.key}: ${gate.command}`);
  }
  process.exit(0);
}

for (const gate of relevantGates) {
  log(`=== GATE: integration:${gate.key} ===`);
  log(`Command: ${gate.command}`);
  const gateEnv = {
    ...process.env,
    WORKFLOW_SUITE_CONTEXT: process.env.WORKFLOW_SUITE_CONTEXT || '',
  };
  // `bash -c` does not load login profiles, but Bash still honors BASH_ENV for
  // non-interactive shells. Do not let an inherited startup hook affect a
  // project verification gate.
  delete gateEnv.BASH_ENV;
  if (gate.key === 'custom-agent-smoke' && realAgent && realAgentModel) {
    gateEnv.PARALLIX_REAL_AGENT = realAgent;
    gateEnv.PARALLIX_REAL_AGENT_MODEL = realAgentModel;
  } else {
    delete gateEnv.PARALLIX_REAL_AGENT;
    delete gateEnv.PARALLIX_REAL_AGENT_MODEL;
  }
  // Gates inherit the verified runner environment. Avoid login-shell startup
  // files, which can rewrite PATH or fail independently of the project.
  const result = childProcess.spawnSync('bash', ['-c', gate.command], {
    cwd: repoRoot,
    stdio: 'inherit',
    env: gateEnv
  });
  if (result.status !== 0) {
    fail(`=== FAIL: integration:${gate.key} ===`);
    fail(`Command: ${gate.command}`);
    process.exit(result.status ?? 1);
  }
  log(`=== PASS: integration:${gate.key} ===`);
}
NODE
}

case "$subcommand" in
  docs)
    echo "DON't CREATE AGENT SLOP"
    exit 0
    ;;
  static-analysis)
    gate_static_analysis || exit 1
    exit 0
    ;;
  integrate)
    shift || true
    gate_integrate "$@" || exit $?
    exit 0
    ;;
  all|workflow)
    gate_all || exit 1
    exit 0
    ;;
  "")
    exit 0
    ;;
  *)
    gate_all || exit 1
    exit 0
    ;;
esac
