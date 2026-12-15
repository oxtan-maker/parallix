set -euo pipefail
umask 077

# This process runs in its own session and holds admission for the guarded
# workload even if the SSH shell and client disappear.
supervise() {
  local root=$1 session=$2 worker_alias=$3
  shift 3
  cleanup_root=$root
  cleanup_fixtures=${PARALLIX_TEST_FIXTURE_TMPDIR:?}
  trap 'rm -rf -- "$cleanup_root" "$cleanup_fixtures"' EXIT
  local worker watcher status=0 acquired= released
  timeout --kill-after=20s 620s node --import tsx test/run-default-tests.ts --covered-ci-shard=4 "$@" &
  worker=$!
  (
    while kill -0 "$worker" 2>/dev/null; do
      if [[ -e "$root/cancel" ]] || ! kill -0 "$session" 2>/dev/null; then
        kill -TERM "$worker" 2>/dev/null || true
        break
      fi
      sleep .2
    done
  ) &
  watcher=$!
  while kill -0 "$worker" 2>/dev/null && [[ ! -f "$root/result/admitted" ]]; do sleep .05; done
  if [[ -f "$root/result/admitted" ]] && kill -0 "$worker" 2>/dev/null; then
    exec 9>"$XDG_RUNTIME_DIR/parallix-kub2-early-ci.lock"
    until flock -n 9; do
      if [[ -e "$root/cancel" ]] || ! kill -0 "$worker" 2>/dev/null; then break; fi
      sleep .2 9>&-
    done
    if [[ ! -e "$root/cancel" ]] && kill -0 "$worker" 2>/dev/null; then
      acquired=$(date +%s%3N)
      printf '[early CI] %s workload admitted at=%s\n' "$worker_alias" "$acquired" >&2
      touch "$root/locked"
    fi
    while kill -0 "$worker" 2>/dev/null && [[ ! -f "$root/result/test-settled" ]]; do sleep .05 9>&-; done
  fi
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
  exec 9>&-
  if [[ -n "$acquired" ]]; then
    released=$(date +%s%3N)
    printf '[early CI] %s workload released at=%s heldMs=%s\n' "$worker_alias" "$released" "$((released - acquired))" >&2
  fi
  wait "$worker" || status=$?
  kill "$watcher" 2>/dev/null || true
  wait "$watcher" 2>/dev/null || true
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
worker_alias="${1:-kub2}"
root=$(mktemp -d /var/tmp/px-ci.XXXXXX)
cache="$HOME/.cache/parallix/artifacts"
incoming=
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
  if [[ -n "$incoming" ]]; then rm -f -- "$incoming"; fi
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
arch=$(uname -m)
if [[ "$arch" == x86_64 ]]; then arch=x64; fi
# Hold the cache lock while choosing eviction candidates, verifying archives
# and unpacking them. Reserve one of the twelve slots for the requested archive.
prune_cache() {
  local keep=$1 limit=$2 stale
  find "$cache" -maxdepth 1 -type f -name '*.tar.zst' ! -path "$keep" -printf '%T@ %p\n' |
    sort -rn | tail -n "+$((limit + 1))" | cut -d' ' -f2- |
    while IFS= read -r stale; do rm -f -- "$stale"; done
}
mkdir -p -- "$cache"
exec 8>"$cache/.lock"
flock -x 8
prune_cache '' 12
flock -u 8

receive_archive() {
  local kind=$1 destination=$2 member size digest artifact label
  IFS=' ' read -r member size digest
  [[ "$size" =~ ^[0-9]+$ && "$digest" =~ ^[a-f0-9]{64}$ ]]
  case "$kind" in
    checkout) [[ "$member" == checkout ]]; label= ;;
    dependencies) [[ "$member" == node_modules ]]; label="deps-linux-$arch" ;;
    node)
      [[ "$member" == toolchain || "$member" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]]
      label="node-$member-linux-$arch"
      ;;
  esac
  artifact="$root/input.tar.zst"
  if [[ -n "$label" ]]; then
    artifact="$cache/$label-$digest.tar.zst"
    flock -x 8
    prune_cache "$artifact" 11
  fi
  if [[ -n "$label" && -f "$artifact" ]] &&
      printf '%s  %s\n' "$digest" "$artifact" | sha256sum --check --status; then
    printf 'CACHED\n'
  else
    printf 'SEND\n'
    incoming=$(mktemp -- "${artifact%/*}/.incoming.XXXXXXXX")
    head -c "$size" > "$incoming"
    printf '%s  %s\n' "$digest" "$incoming" | sha256sum --check --status
    mv -T -- "$incoming" "$artifact"
    incoming=
  fi
  if [[ -n "$label" ]]; then touch -- "$artifact"; fi
  tar --zstd -xf "$artifact" -C "$destination"
  if [[ -z "$label" ]]; then rm -- "$artifact"; else flock -u 8; fi
  if [[ "$kind" == node && "$member" != toolchain ]]; then
    mv -T -- "$root/$member" "$root/toolchain"
  fi
}
receive_archive checkout "$root"
receive_archive dependencies "$root/checkout"
receive_archive node "$root"
exec 8>&-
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
IFS= read -r invocation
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
export PARALLIX_COVERED_CI_WAIT_FOR_START=1 PARALLIX_KUB2_LEASE_MARKER=1

# Workers log to disk so a broken SSH pipe cannot interrupt cleanup.
setsid --wait bash test/lib/kub2-covered-worker.sh supervise "$root" "$$" "$worker_alias" "${suites[@]}" \
  </dev/null > "$root/worker.log" 2>&1 &
supervisor=$!
exec 3<&0
(
  if IFS= read -r start <&3 && [[ "$start" == START && -f "$root/locked" ]]; then
    touch "$root/result/start"
    IFS= read -r _ <&3 || true
  fi
  touch "$root/cancel" 2>/dev/null || true
) &
watcher=$!
while [[ ! -f "$root/locked" && ! -f "$root/status" ]]; do
  kill -0 "$supervisor" 2>/dev/null || exit 1
  sleep .05
done
if [[ -f "$root/status" ]]; then
  cat "$root/worker.log" >&2
  read -r status < "$root/status"
  exit "$status"
fi
printf 'ADMITTED\n'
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
