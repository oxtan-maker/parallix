set -euo pipefail
umask 077

# This process runs in its own session. The inherited lock stays live until
# the guarded worker has settled and the checkout has been retired, even if
# the SSH shell and the client have both disappeared.
supervise() {
  local root=$1 session=$2
  shift 2
  cleanup_root=$root
  cleanup_fixtures=${PARALLIX_TEST_FIXTURE_TMPDIR:?}
  trap 'rm -rf -- "$cleanup_root" "$cleanup_fixtures"' EXIT
  local worker watcher status=0
  timeout --kill-after=20s 620s bash -c 'exec 9>&-; exec "$@"' _ \
    node --import tsx test/run-default-tests.ts --covered-ci-shard=4 "$@" &
  worker=$!
  (
    while kill -0 "$worker" 2>/dev/null; do
      if [[ -e "$root/cancel" ]] || ! kill -0 "$session" 2>/dev/null; then
        kill -TERM "$worker" 2>/dev/null || true
        break
      fi
      sleep .2
    done
  ) 9>&- &
  watcher=$!
  wait "$worker" || status=$?
  kill "$watcher" 2>/dev/null || true
  wait "$watcher" 2>/dev/null || true
  # GNU timeout waits for its immediate command. systemd owns the guarded
  # test descendants in a separate scope, which must also be empty before
  # deleting their coverage scratch or releasing the slot.
  if [[ -f "$root/result/scope" ]]; then
    local scope unit_state
    read -r scope < "$root/result/scope"
    [[ "$scope" =~ ^parallix-test-[0-9]+-[a-f0-9]{6}\.scope$ ]]
    if ! systemctl --user stop "$scope" 2>/dev/null; then
      unit_state=$(systemctl --user show -p LoadState --value "$scope")
      [[ "$unit_state" == not-found ]]
    fi
  fi
  printf '%s\n' "$status" > "$root/status.tmp"
  mv "$root/status.tmp" "$root/status"
  # Keep the result available until the SSH shell sends it or cancels.
  local deadline=$((SECONDS + 30))
  while [[ ! -e "$root/delivered" && ! -e "$root/cancel" ]] &&
    kill -0 "$session" 2>/dev/null && (( SECONDS < deadline )); do
    sleep .2
  done
}

if [[ "${1-}" == supervise ]]; then
  shift
  supervise "$@"
  exit
fi

runtime="/run/user/$(id -u)"
test -d "$runtime"
exec 9>"$runtime/parallix-kub2-early-ci.lock"
if ! flock -n 9; then
  printf 'BUSY\n'
  exit 0
fi
root=$(mktemp -d /var/tmp/px-ci.XXXXXX)
fixtures=
supervisor=
watcher=
tailer=
cleanup() {
  trap '' HUP INT TERM PIPE
  if [[ -n "$supervisor" ]]; then
    if [[ -d "$root" ]]; then touch "$root/cancel" || true; fi
    wait "$supervisor" || true
  else
    rm -rf -- "$root"
  fi
  if [[ -n "$fixtures" ]]; then rm -rf -- "$fixtures"; fi
  for child in "$watcher" "$tailer"; do
    if [[ -n "$child" ]]; then
      kill "$child" 2>/dev/null || true
      wait "$child" 2>/dev/null || true
    fi
  done
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM PIPE
printf 'READY %s\n' "$(uname -m)"
IFS=' ' read -r size digest
[[ "$size" =~ ^[0-9]+$ && "$digest" =~ ^[a-f0-9]{64}$ ]]
head -c "$size" > "$root/input.tar.zst"
(cd "$root"; printf '%s  input.tar.zst\n' "$digest" | sha256sum --check --status; tar --zstd -xf input.tar.zst)
rm -- "$root/input.tar.zst"
cd "$root/checkout"
export PATH="$root/toolchain/bin:/usr/local/bin:/usr/bin:/bin"
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null
git restore --source=HEAD --staged --worktree .
git branch -M main
git remote remove origin
test -z "$(git status --porcelain --untracked-files=normal)"
# Keep SQLite fixture writes on the system temp filesystem while the staged
# checkout and bulk V8 coverage stay on disk.
fixtures=$(mktemp -d /tmp/px-fixtures.XXXXXX)
printf 'STAGED\n'
IFS=' ' read -r invocation admission
[[ "$invocation" =~ ^[a-f0-9-]{36}$ ]]
mkdir -p "$root/result" "$root/tmp" "$root/home"
printf '%s' "$invocation" > "$root/result/invocation"
IFS=' ' read -r -a suites
for suite in "${suites[@]}"; do [[ "$suite" =~ ^test/[a-zA-Z0-9._/-]+$ ]]; done
export HOME="$root/home" TMPDIR="$root/tmp" XDG_RUNTIME_DIR="$runtime"
export PARALLIX_TEST_FIXTURE_TMPDIR="$fixtures"
export PARALLIX_TEST_NODE="$root/toolchain/bin/node"
export PARALLIX_TEST_COVERAGE=1 PARALLIX_PREBUILT_PACK=1 PARALLIX_EXECUTION_ROOT="$PWD"
export PARALLIX_COVERED_CI_SHARD="$root/result" FORCE_COLOR=0
if [[ "$admission" == admit ]]; then export PARALLIX_COVERED_CI_WAIT_FOR_START=1; fi

# Only the SSH shell and the detached supervisor own the slot. Workers log
# to disk so a broken SSH pipe cannot interrupt the runner's cleanup.
setsid --wait bash test/lib/kub2-covered-worker.sh supervise "$root" "$$" "${suites[@]}" \
  </dev/null > "$root/worker.log" 2>&1 &
supervisor=$!
if [[ "$admission" == admit ]]; then
  while [[ ! -f "$root/result/admitted" && ! -f "$root/status" ]]; do
    kill -0 "$supervisor" 2>/dev/null || exit 1
    sleep .05
  done
  if [[ ! -f "$root/result/admitted" ]]; then
    cat "$root/worker.log" >&2
    read -r status < "$root/status"
    exit "$status"
  fi
  printf 'ADMITTED\n'
  IFS= read -r start
  [[ "$start" == START ]]
  touch "$root/result/start"
fi
exec 3<&0
(IFS= read -r _ <&3 || touch "$root/cancel" 2>/dev/null || true) 9>&- &
watcher=$!
tail -n +1 --pid="$supervisor" -s .2 -f "$root/worker.log" 9>&- >&2 &
tailer=$!
while [[ ! -f "$root/status" ]]; do
  kill -0 "$supervisor" 2>/dev/null || exit 1
  sleep .2
done
read -r status < "$root/status"
if [[ "$status" != 0 ]]; then exit "$status"; fi
printf 'RESULT\n'
cat "$root/result/manifest.json"
printf '\n'
touch "$root/delivered"
wait "$supervisor"
wait "$tailer" || true
tailer=
