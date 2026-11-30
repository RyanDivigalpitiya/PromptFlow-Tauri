#!/bin/bash
# The cross-version matrix (Phase 14, design-p14 §4.6.2): the playground's Phase 5 check run
# with a hub and a client driver of DIFFERENT versions — the DEPLOYED hub (v0.2.0, built from
# `git archive 5dd87ee`) and the BASELINE driver (`git archive b11fb4a`, whose sync code every
# installed app runs), each beside this working tree's own — so that either deploy order is
# shown safe before anything is deployed. Local only: loopback hubs on ports pinned in
# 31500–31599, each checked free with lsof first (never an ephemeral pick), throwaway
# directories, never Ryan's store, keychain, hub or the mini.
#
#   scripts/sync-compat-check.sh [CELL…]   the cells (default: all five);
#                                          exit 0 all green, 1 a cell failed, 2 refused or usage
#   scripts/sync-compat-check.sh --self-test  the playground check's live expectations are seen
#                                          to DISCRIMINATE: cell 2 run expecting live updates and
#                                          cell 4 expecting none must both fail, each AT a
#                                          `live-expect:` line and nowhere else; exit 0 when both do
#   scripts/sync-compat-check.sh build-old    build the deployed hub; print its path
#   scripts/sync-compat-check.sh build-base   build the baseline driver; print its path
#   scripts/sync-compat-check.sh build-new    build this tree's hub and driver; print both paths
#
# Before the cells: this tree's driver refuses, as a hub's port, every port tonight's rails forbid.
# The cells (each a fresh playground, its expectations stated, never detected):
#   1   old hub × baseline driver — the control: `check` with PF_PLAYGROUND_LIVE=absent and
#       PF_PLAYGROUND_DRIVER_LIVE=0, and the check's status line reading the hub as v0.2.0
#   2   old hub × this driver — `check` with absent and 1: the new app against the DEPLOYED hub
#       passes the whole check, and its loop (`b live-run 8 --poll 5`) sends no wait and says
#       `shown=unavailable`
#   2b  a rollback mid-hold, headless, against the real old binary — this hub × this driver, b's
#       loop holding a wait (`b live-run 25 --poll 5 --grace 0`), then the hub swapped for the
#       DEPLOYED one on the same database and ports (each `down` under the path of the binary
#       that is running): b sends at most 5 waits in all, ends `shown=unavailable`, and at most
#       ONE request that is neither a pull nor a push (its one /v1/wait, a 404) reaches the old hub
#   3   this hub × baseline driver — `check` with expect and 0 (the installed apps against the
#       new hub); then, on a playground of its own driven by the baseline driver, this hub's
#       /stats holds every key the old hub's does with stats_version 1, its database is copied
#       with `VACUUM INTO` while it runs, the OLD hub is started on the copy (a rollback's
#       database is readable), and `GET /v1/changes?since=0` from both must differ by exactly
#       one `,"liveWait":50` — raw bytes against raw bytes, `cmp`, never through jq
#   4   this hub × this driver — `check` with expect and 1 (its live step: only the wait can
#       deliver); then, on a playground of its own, `b wait --secs 2` right after b's own push
#       answers `quiet` (a device is never woken by its own rows)
#
# The builds read git objects only — nothing is checked out — and each is cached by its sha
# under target/compat/: the OLD hub from `git archive 5dd87ee Cargo.toml Cargo.lock crates`,
# refused unless `5dd87ee:crates` is the deployed tree 3842b0b7…, built `--locked --offline`
# with a target directory of its own; the BASELINE driver from `git archive
# ${PF_COMPAT_BASE:-b11fb4a}` of everything its build reads — Cargo.toml, Cargo.lock, crates/,
# src-tauri/ and prompt-templates/ (the default templates its build.rs bakes in, which the
# check's privacy step needs) — its example built `--locked --offline` in its src-tauri with a
# target directory of its own (a debug build needs no dist/) — never the whole tree, whose
# src/ under target/ would put the baseline's own vitest files into this tree's `npm test`;
# the NEW hub and driver from this working tree, where cargo builds them (CARGO_TARGET_DIR
# honoured), each taken from cargo's own report of the executable. The transcript is
# target/sync-playground/compat-<ts>.log.
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PG="$REPO/scripts/sync-playground.sh"
COMPAT="$REPO/target/compat"
OLD_REV=5dd87ee
# `git rev-parse 5dd87ee:crates` — the deployed hub's crates (design-p14 §1.1).
OLD_CRATES_TREE=3842b0b73f3ba0468422e911bcd5b173ec4b191e
OLD_VERSION=0.2.0
BASE_REV="${PF_COMPAT_BASE:-b11fb4a}"
# Every cell, in order.
CELLS=(1 2 2b 3 4)
# This tree's hub's version (crates/pf-sync-server/Cargo.toml), which cell 3's status line must read.
NEW_VERSION=0.3.0

say() { printf '\033[36m==>\033[0m %s\n' "$*" >&2; }
die() { printf 'sync-compat-check: %s\n' "$*" >&2; exit 2; }

for t in git cargo jq lsof shasum tar curl sqlite3 cmp; do command -v "$t" >/dev/null || die "this needs $t"; done
[ -z "${PROMPTFLOW_ALLOW_REMOTE_SYNC:-}" ] || die "PROMPTFLOW_ALLOW_REMOTE_SYNC is set — this check reaches nothing but loopback hubs"

# ---- builds ------------------------------------------------------------------------------

# The executable cargo says it built for a target name (its JSON `compiler-artifact` message),
# read from stdin.
built_exe() {
  jq -r --arg n "$1" 'select(.reason == "compiler-artifact" and .target.name == $n and .executable != null) | .executable' | tail -n 1
}

commit_of() { git -C "$REPO" rev-parse --verify --quiet "$1^{commit}" || die "no commit $1 in this repository"; }

# extract SHA DEST TARGET PATH…: `git archive` of those paths of SHA into DEST, once — a marker
# written last says the extraction is whole — and a FRESH extraction empties TARGET, the cargo
# target directory built from DEST. A build is valid only for the extraction it was built
# from: `git archive` stamps every file with the commit's time and cargo records a package's
# files relative to its root, so a target directory reused for an extraction at another path
# looks fresh to cargo while its build script still holds the OLD path (`env!` is
# compile-time) — the baseline driver once baked in no default templates that way.
extract() {
  local sha="$1" dest="$2" target="$3"
  shift 3
  local mark="$sha $*"
  [ -f "$dest/.pf-compat-sha" ] && [ "$(cat "$dest/.pf-compat-sha")" = "$mark" ] && return 0
  rm -rf "${dest:?}" "${target:?}"
  mkdir -p "$dest"
  # An explicit die: this runs inside a command substitution, where bash drops `set -e`, and
  # a failed extraction must never be marked whole.
  git -C "$REPO" archive --format=tar "$sha" "$@" | tar -x -C "$dest" || die "could not extract $sha ($*) into $dest"
  printf '%s\n' "$mark" >"$dest/.pf-compat-sha"
}

# The deployed hub, v0.2.0 — refused unless its crates are the deployed tree.
build_old() {
  local tree sha src target exe
  tree=$(git -C "$REPO" rev-parse --verify --quiet "$OLD_REV:crates") || die "no $OLD_REV:crates in this repository"
  [ "$tree" = "$OLD_CRATES_TREE" ] \
    || die "$OLD_REV:crates is $tree, not the deployed tree $OLD_CRATES_TREE — refusing: that would not be the hub on the mini"
  sha=$(commit_of "$OLD_REV")
  src="$COMPAT/src-$sha-crates"
  target="$COMPAT/target-$sha-hub"
  extract "$sha" "$src" "$target" Cargo.toml Cargo.lock crates
  say "building the deployed hub ($OLD_REV, v$OLD_VERSION) under $COMPAT"
  exe=$(cd "$src" && CARGO_TARGET_DIR="$target" \
    cargo build -q --locked --offline -p pf-sync-server --manifest-path "$src/Cargo.toml" --message-format=json-render-diagnostics \
    | built_exe promptflow-sync) || die "the deployed hub did not build"
  [ -n "$exe" ] && [ -x "$exe" ] || die "cargo reported no hub executable for $OLD_REV"
  printf '%s\n' "$exe"
}

# The baseline driver: the playground's driver at PF_COMPAT_BASE (default b11fb4a).
build_base() {
  local sha src target exe
  sha=$(commit_of "$BASE_REV")
  src="$COMPAT/src-$sha-driver"
  target="$COMPAT/target-$sha-driver"
  extract "$sha" "$src" "$target" Cargo.toml Cargo.lock crates src-tauri prompt-templates
  say "building the baseline driver ($BASE_REV = ${sha:0:7}) under $COMPAT (about half a minute when cold)"
  exe=$(cd "$src/src-tauri" && CARGO_TARGET_DIR="$target" \
    cargo build -q --locked --offline --example sync_playground --manifest-path "$src/src-tauri/Cargo.toml" --message-format=json-render-diagnostics \
    | built_exe sync_playground) || die "the baseline driver did not build"
  [ -n "$exe" ] && [ -x "$exe" ] || die "cargo reported no driver executable for $BASE_REV"
  printf '%s\n' "$exe"
}

# This working tree's hub and driver, where cargo builds them: two lines, the hub's path first.
build_new() {
  local hub driver
  say "building this tree's hub and driver"
  hub=$(cargo build -q -p pf-sync-server --manifest-path "$REPO/Cargo.toml" --message-format=json-render-diagnostics \
    | built_exe promptflow-sync) || die "this tree's hub did not build"
  driver=$(cargo build -q --example sync_playground --manifest-path "$REPO/src-tauri/Cargo.toml" --message-format=json-render-diagnostics \
    | built_exe sync_playground) || die "this tree's driver did not build"
  [ -n "$hub" ] && [ -x "$hub" ] && [ -n "$driver" ] && [ -x "$driver" ] || die "cargo reported no executable for this tree's hub or driver"
  printf '%s\n%s\n' "$hub" "$driver"
}

# ---- ports and processes -----------------------------------------------------------------

# Nothing on this Mac has the port open (any state, any process).
port_free() { ! lsof -nP -iTCP:"$1" >/dev/null 2>&1; }

# Two free ports from a cell's own block of ten in 31500–31599.
pick_pair() {
  local p got=()
  for p in $(seq "$1" $(($1 + 9))); do
    port_free "$p" && got+=("$p")
    [ "${#got[@]}" = 2 ] && break
  done
  [ "${#got[@]}" = 2 ] || die "fewer than two free ports in $1–$(($1 + 9)) — something else is using them"
  printf '%s %s\n' "${got[0]}" "${got[1]}"
}

USED_PORTS=()
HUBS=()

# The EXIT belt: a hub still listening on a port this run used is stopped — only a process
# whose command IS one of this run's hub binaries, never anything else on the port.
belt() {
  local p pid cmd h
  for p in "${USED_PORTS[@]+"${USED_PORTS[@]}"}"; do
    for pid in $(lsof -t -nP -iTCP:"$p" -sTCP:LISTEN 2>/dev/null || true); do
      cmd=$(ps -p "$pid" -o command= 2>/dev/null | awk '{print $1}')
      for h in "${HUBS[@]+"${HUBS[@]}"}"; do
        if [ "$cmd" = "$h" ]; then
          kill "$pid" 2>/dev/null && echo "belt: stopped a hub left on port $p (pid $pid)" >&2
        fi
      done
    done
  done
}

# ---- cells -------------------------------------------------------------------------------

FAILED=0
fail() { echo "FAILED: $*"; FAILED=1; }
ok() { echo "  ok: $*"; }

# run_check LABEL HUB DRIVER LIVE DRIVER_LIVE BLOCK WANT_HUB_VERSION — the playground's `check`
# with exactly those binaries and stated expectations, on a pair from BLOCK; green when it
# exits 0 AND prints PHASE 5 CHECK PASSED AND its status line reads the hub version stated —
# and nothing is left listening on its ports.
run_check() {
  local label="$1" hub="$2" driver="$3" live="$4" driver_live="$5" block="$6" want="$7"
  local ports p q out rc
  # Both binaries named, always: an empty override would let the playground build its own.
  [ -n "$hub" ] && [ -x "$hub" ] && [ -n "$driver" ] && [ -x "$driver" ] \
    || die "cell $label: no hub or driver binary to run ('$hub', '$driver')"
  ports=$(pick_pair "$block")
  read -r p q <<<"$ports"
  USED_PORTS+=("$p" "$q")
  out="$RUN/cell-${label%% *}.log"
  echo "--- cell $label (hub $hub; driver $driver; ports $p/$q; PF_PLAYGROUND_LIVE=$live PF_PLAYGROUND_DRIVER_LIVE=$driver_live)"
  set +e
  env -u PF_PLAYGROUND_DIR \
    PF_PLAYGROUND_HUB_BIN="$hub" PF_PLAYGROUND_DRIVER="$driver" \
    PF_PLAYGROUND_PORT="$p" PF_PLAYGROUND_STATUS_PORT="$q" \
    PF_PLAYGROUND_LIVE="$live" PF_PLAYGROUND_DRIVER_LIVE="$driver_live" \
    "$PG" check >"$out" 2>&1
  rc=$?
  set -e
  sed 's/^/    /' "$out"
  if [ "$rc" != 0 ]; then
    fail "cell $label: the check exited $rc"
  elif ! grep -qx 'PHASE 5 CHECK PASSED' "$out"; then
    fail "cell $label: the check exited 0 without PHASE 5 CHECK PASSED"
  elif ! grep -qE "^hub +v${want//./\\.}, protocol 1, fieldSet 5," "$out"; then
    fail "cell $label: the status line does not read the hub as v$want, protocol 1, fieldSet 5"
  else
    ok "cell $label: PHASE 5 CHECK PASSED against hub v$want"
  fi
  if ! port_free "$p" || ! port_free "$q"; then
    fail "cell $label: something still has port $p or $q open after the check"
  fi
}

cell_1() {
  run_check "1 old hub × baseline driver" "$OLD_HUB" "$BASE_DRIVER" absent 0 31500 "$OLD_VERSION"
}

# The new app against the DEPLOYED hub (an app-first deploy, or a hub rolled back): the whole
# check, and its live step — `b live-run 8 --poll 5` sends no wait and says unavailable.
cell_2() {
  run_check "2 old hub × this driver" "$OLD_HUB" "$NEW_DRIVER" absent 1 31510 "$OLD_VERSION"
}

# stats_of STATUS_URL JQ: one figure of a hub's /stats (empty when it does not answer).
stats_of() { curl -s -m 3 "$1/stats" | jq -r "$2" 2>/dev/null || true; }

# A rollback mid-hold (design-p14 §4.6.2 2b), headless, against the real v0.2.0 binary.
cell_2b() {
  local dir="$RUN/cell2b" ports p q st out bpid i held base now grew waits
  echo "--- cell 2b rollback mid-hold (this hub → the deployed hub, this driver)"
  ports=$(pick_pair 31550)
  read -r p q <<<"$ports"
  USED_PORTS+=("$p" "$q")
  pgn() { env PF_PLAYGROUND_DIR="$dir" PF_PLAYGROUND_HUB_BIN="$NEW_HUB" PF_PLAYGROUND_DRIVER="$NEW_DRIVER" PF_PLAYGROUND_PORT="$p" PF_PLAYGROUND_STATUS_PORT="$q" "$PG" "$@"; }
  pgo() { env PF_PLAYGROUND_DIR="$dir" PF_PLAYGROUND_HUB_BIN="$OLD_HUB" PF_PLAYGROUND_DRIVER="$NEW_DRIVER" PF_PLAYGROUND_PORT="$p" PF_PLAYGROUND_STATUS_PORT="$q" "$PG" "$@"; }
  # Whatever happens below, neither binary is left on the cell's ports.
  cell2b_down() { pgn down >/dev/null 2>&1 || true; pgo down >/dev/null 2>&1 || true; }
  if ! { pgn up && pgn a add "PFCANARY rollback one" && pgn a seed && pgn b join; } >/dev/null 2>&1; then
    fail "cell 2b: this hub's playground did not come up, seed and join"
    cell2b_down
    return
  fi
  st="http://127.0.0.1:$q"
  echo "+ b live-run 25 --poll 5 --grace 0 &"
  pgn b live-run 25 --poll 5 --grace 0 >"$RUN/cell2b-b.out" 2>&1 &
  bpid=$!
  held=0
  for i in $(seq 1 100); do
    if [ "$(stats_of "$st" '[.devices[] | select(.label == "Playground B")] | .[0].waiting')" = true ]; then
      held=1
      break
    fi
    sleep 0.1
  done
  if [ "$held" != 1 ]; then
    fail "cell 2b: this hub never held b's wait"
    wait "$bpid" 2>/dev/null || true
    cell2b_down
    return
  fi
  ok "cell 2b: this hub holds b's wait; swapping in the deployed hub on the same database and ports"
  pgn down >/dev/null 2>&1 || true
  # The killed hub's listeners go with its process; wait until both ports are free again.
  for i in $(seq 1 50); do
    port_free "$p" && port_free "$q" && break
    sleep 0.1
  done
  if ! pgo up >/dev/null 2>&1; then
    fail "cell 2b: the deployed hub would not start on this hub's database"
    wait "$bpid" 2>/dev/null || true
    cell2b_down
    return
  fi
  # The cell's own health read comes BEFORE the baseline, so the allowance below is b's alone.
  echo "  the deployed hub is up ($(curl -s -m 3 "http://127.0.0.1:$p/v1/health" -H "Authorization: Bearer $(cat "$dir/hub/bearer")" | jq -r '"its health names liveWait " + ((.liveWait // "none") | tostring)' 2>/dev/null))"
  base=$(stats_of "$st" '.requests | .count - .pushes - .pulls')
  echo "  its requests that are neither pull nor push, before b's: $base"
  wait "$bpid" || true
  out=$(cat "$RUN/cell2b-b.out")
  echo "  b: $out"
  now=$(stats_of "$st" '.requests | .count - .pushes - .pulls')
  # This cell made no request of the old hub's sync port after its baseline (the status port
  # is another listener), so the one allowance is b's own wait.
  grew=$((now - base))
  waits=$(printf '%s\n' "$out" | sed -n 's/.*waits=\([0-9][0-9]*\).*/\1/p')
  if [ -z "$base" ] || [ -z "$now" ]; then
    fail "cell 2b: the deployed hub's /stats did not answer"
  elif [ -z "$waits" ] || [ "$waits" -gt 5 ]; then
    fail "cell 2b: b sent ${waits:-?} waits in all (at most 5): $out"
  elif ! printf '%s\n' "$out" | grep -qE '(^| )shown=unavailable( |$)'; then
    fail "cell 2b: b did not end 'shown=unavailable': $out"
  elif [ "$grew" -gt 1 ]; then
    fail "cell 2b: $grew requests that are neither pulls nor pushes reached the deployed hub (at most one /v1/wait)"
  else
    ok "cell 2b: a rollback mid-hold cost b $waits waits in all and the deployed hub $grew wait(s); b ends unavailable"
  fi
  cell2b_down
  sleep 0.5
  port_free "$p" && port_free "$q" || fail "cell 2b: something still has port $p or $q open"
}

# A playground of the cell's own (never `check`'s, which stops its hub on exit): HUB on a pair
# from BLOCK, the BASELINE driver for its devices (or DRIVER). Prints the directory.
own_playground() {
  local dir="$1" hub="$2" block="$3" driver="${4:-$BASE_DRIVER}" ports p q
  ports=$(pick_pair "$block")
  read -r p q <<<"$ports"
  USED_PORTS+=("$p" "$q")
  env PF_PLAYGROUND_DIR="$dir" PF_PLAYGROUND_HUB_BIN="$hub" PF_PLAYGROUND_DRIVER="$driver" \
    PF_PLAYGROUND_PORT="$p" PF_PLAYGROUND_STATUS_PORT="$q" "$PG" up >/dev/null 2>&1
}

# pg DIR HUB ARGS…: the playground script on DIR, under HUB's path (so `down` finds it), with the
# baseline driver (PG_DRIVER overrides it).
pg() {
  local dir="$1" hub="$2"
  shift 2
  env PF_PLAYGROUND_DIR="$dir" PF_PLAYGROUND_HUB_BIN="$hub" PF_PLAYGROUND_DRIVER="${PG_DRIVER:-$BASE_DRIVER}" "$PG" "$@"
}

# info DIR KEY: one line of the playground's hub-info.
info() { env -i PATH=/nonexistent HOME="$1/home" "$BASE_DRIVER" "$1" hub-info | sed -n "s/^$2=//p"; }

# Every key path of a JSON body, array indices folded to 0 (so every element's keys count).
key_paths() { jq -c '[paths | map(if type == "number" then 0 else . end)] | unique'; }

# The installed apps against the NEW hub (a hub-first deploy — the recommended order): the
# whole check, then the page bytes and the /stats keys against the deployed hub on a copy.
cell_3() {
  run_check "3 this hub × baseline driver" "$NEW_HUB" "$BASE_DRIVER" expect 0 31520 "$NEW_VERSION"
  local new="$RUN/cell3-new" old="$RUN/cell3-old" copy="$RUN/cell3-copy.sqlite" ports p q
  local new_url old_url new_status old_status n
  echo "--- cell 3, bytes: this hub's page against the deployed hub's, over one database"
  # Every step below is checked where it runs: under the body's `set -e` a bare failure would
  # end the whole run instead of failing the cell.
  own_playground "$new" "$NEW_HUB" 31530 || { fail "cell 3: this hub's own playground did not come up"; pg "$new" "$NEW_HUB" down >/dev/null 2>&1 || true; return; }
  {
    pg "$new" "$NEW_HUB" a add "PFCANARY compat one" &&
      pg "$new" "$NEW_HUB" a add "PFCANARY compat two" &&
      pg "$new" "$NEW_HUB" a seed &&
      pg "$new" "$NEW_HUB" b join &&
      pg "$new" "$NEW_HUB" b add "PFCANARY from b" &&
      pg "$new" "$NEW_HUB" b sync
  } >/dev/null 2>&1 || { fail "cell 3: the baseline driver could not seed, join and sync against this hub"; pg "$new" "$NEW_HUB" down >/dev/null 2>&1 || true; return; }
  new_url=$(info "$new" url)
  new_status=$(info "$new" status_url)
  # A consistent copy while the hub runs, its WAL included (the sim check's own way).
  sqlite3 "$new/hub/home/PromptFlow-Sync/sync.sqlite" "VACUUM INTO '$copy'" || { fail "cell 3: VACUUM INTO failed"; pg "$new" "$NEW_HUB" down >/dev/null 2>&1 || true; return; }
  # The deployed hub on the copy: its own config, bearer and ports, the copy as its database.
  ports=$(pick_pair 31540)
  read -r p q <<<"$ports"
  USED_PORTS+=("$p" "$q")
  env -i PATH=/nonexistent HOME="$old/home" "$BASE_DRIVER" "$old" hub-init --port "$p" --status-port "$q" >/dev/null \
    && cp "$copy" "$old/hub/home/PromptFlow-Sync/sync.sqlite" \
    && pg "$old" "$OLD_HUB" up >/dev/null 2>&1 \
    || fail "cell 3: the deployed hub would not start on this hub's database"
  old_url=$(info "$old" url || true)
  old_status=$(info "$old" status_url || true)
  : >"$RUN/cell3-new.body"
  : >"$RUN/cell3-old.body"
  curl -s -m 5 -H "Authorization: Bearer $(cat "$new/hub/bearer")" "$new_url/v1/changes?since=0&device=compat" -o "$RUN/cell3-new.body" || true
  curl -s -m 5 -H "Authorization: Bearer $(cat "$old/hub/bearer" 2>/dev/null)" "$old_url/v1/changes?since=0&device=compat" -o "$RUN/cell3-old.body" || true
  n=$(grep -o ',"liveWait":50' "$RUN/cell3-new.body" | wc -l | tr -d ' ')
  if [ "$n" != 1 ]; then
    fail "cell 3: this hub's page holds ',\"liveWait\":50' $n times, not once"
  elif ! jq -e '.ops | length >= 3' "$RUN/cell3-old.body" >/dev/null 2>&1; then
    fail "cell 3: the deployed hub's page on the copy holds too little to compare: $(head -c 300 "$RUN/cell3-old.body")"
  elif ! sed 's/,"liveWait":50//' "$RUN/cell3-new.body" | cmp -s - "$RUN/cell3-old.body"; then
    fail "cell 3: less ',\"liveWait\":50', this hub's page is not the deployed hub's byte for byte"
    printf '    new: %s\n    old: %s\n' "$(head -c 400 "$RUN/cell3-new.body")" "$(head -c 400 "$RUN/cell3-old.body")"
  else
    ok "cell 3: this hub's page ($(wc -c <"$RUN/cell3-new.body" | tr -d ' ') bytes) is the deployed hub's plus exactly ',\"liveWait\":50'"
  fi
  local new_stats old_stats missing
  new_stats=$(curl -s -m 5 "$new_status/stats" || true)
  old_stats=$(curl -s -m 5 "$old_status/stats" || true)
  missing=$(jq -nc --argjson n "$(printf '%s' "$new_stats" | key_paths)" --argjson o "$(printf '%s' "$old_stats" | key_paths)" '$o - $n' 2>/dev/null) \
    || missing="(unreadable: $(printf '%s' "$old_stats" | head -c 200))"
  if [ "$(printf '%s' "$new_stats" | jq '.stats_version' 2>/dev/null)" != 1 ]; then
    fail "cell 3: this hub's /stats is not stats_version 1"
  elif [ "$missing" != "[]" ]; then
    fail "cell 3: this hub's /stats lacks key paths the deployed hub serves: $missing"
  else
    ok "cell 3: this hub's /stats holds every key path the deployed hub's does ($(printf '%s' "$old_stats" | key_paths | jq length)), stats_version 1"
  fi
  if [ "$(curl -s -m 5 "$old_status/health" | jq -r '.database' 2>/dev/null)" = ok ]; then
    ok "cell 3: the deployed hub reads this hub's database (a rollback's database is readable)"
  else
    fail "cell 3: the deployed hub's /health does not read database ok on this hub's database"
  fi
  pg "$old" "$OLD_HUB" down >/dev/null 2>&1 || true
  pg "$new" "$NEW_HUB" down >/dev/null 2>&1 || true
  sleep 0.5
  for p in "${USED_PORTS[@]: -4}"; do
    port_free "$p" || fail "cell 3: something still has port $p open"
  done
}

# The new app against the NEW hub: the whole check with its live step (only the wait can
# deliver); then a device is never woken by its own push.
cell_4() {
  run_check "4 this hub × this driver" "$NEW_HUB" "$NEW_DRIVER" expect 1 31560 "$NEW_VERSION"
  local dir="$RUN/cell4" out
  echo "--- cell 4, own rows: b's wait right after b's own push"
  own_playground "$dir" "$NEW_HUB" 31570 "$NEW_DRIVER" || { fail "cell 4: this hub's own playground did not come up"; PG_DRIVER="$NEW_DRIVER" pg "$dir" "$NEW_HUB" down >/dev/null 2>&1 || true; return; }
  if ! {
    PG_DRIVER="$NEW_DRIVER" pg "$dir" "$NEW_HUB" a add "PFCANARY own one" &&
      PG_DRIVER="$NEW_DRIVER" pg "$dir" "$NEW_HUB" a seed &&
      PG_DRIVER="$NEW_DRIVER" pg "$dir" "$NEW_HUB" b join &&
      PG_DRIVER="$NEW_DRIVER" pg "$dir" "$NEW_HUB" b add "PFCANARY from b, own" &&
      PG_DRIVER="$NEW_DRIVER" pg "$dir" "$NEW_HUB" b sync
  } >/dev/null 2>&1; then
    fail "cell 4: this driver could not seed, join and push against this hub"
  else
    out=$(PG_DRIVER="$NEW_DRIVER" pg "$dir" "$NEW_HUB" b wait --secs 2 2>&1) || true
    if printf '%s\n' "$out" | grep -qE '^quiet [0-9]+$'; then
      ok "cell 4: b's wait right after its own push is $out (never woken by its own rows)"
    else
      fail "cell 4: b's wait right after its own push answered '$out', not quiet"
    fi
  fi
  PG_DRIVER="$NEW_DRIVER" pg "$dir" "$NEW_HUB" down >/dev/null 2>&1 || true
  sleep 0.5
  local p
  for p in "${USED_PORTS[@]: -2}"; do
    port_free "$p" || fail "cell 4: something still has port $p open"
  done
}

# The self-test (design-p14 §4.6.2): a check told to expect the WRONG thing must fail AT that
# expectation — its `live-expect:` line — and nowhere else, or the expectations prove nothing.
self_check() {
  local label="$1" hub="$2" driver="$3" live="$4" block="$5" ports p q out rc last
  ports=$(pick_pair "$block")
  read -r p q <<<"$ports"
  USED_PORTS+=("$p" "$q")
  out="$RUN/self-${label%% *}.log"
  echo "--- self-test: cell $label told PF_PLAYGROUND_LIVE=$live (it must fail AT a live expectation)"
  set +e
  env -u PF_PLAYGROUND_DIR \
    PF_PLAYGROUND_HUB_BIN="$hub" PF_PLAYGROUND_DRIVER="$driver" \
    PF_PLAYGROUND_PORT="$p" PF_PLAYGROUND_STATUS_PORT="$q" \
    PF_PLAYGROUND_LIVE="$live" PF_PLAYGROUND_DRIVER_LIVE=1 \
    "$PG" check >"$out" 2>&1
  rc=$?
  set -e
  last=$(grep -E '^live-expect: ' "$out" | tail -n 1 || true)
  if [ "$rc" != 1 ]; then
    fail "self-test: cell $label told '$live' exited $rc, not 1 — the expectation did not discriminate"
    sed 's/^/    /' "$out" | tail -n 20
  elif [ -z "$last" ]; then
    fail "self-test: cell $label failed, but not at a live expectation"
    sed 's/^/    /' "$out" | tail -n 20
  elif grep -qE '^(FAILED:|EXPECTATION FAILED)' "$out"; then
    fail "self-test: cell $label failed elsewhere too"
  else
    ok "self-test: cell $label told '$live' failed at: $last"
  fi
  if ! port_free "$p" || ! port_free "$q"; then
    fail "self-test: something still has port $p or $q open"
  fi
}

# Before any cell: this tree's driver refuses every port the rails forbid tonight — the
# production hub's and SPARC's, Vite's, Postgres, and Ryan's other local services (design-p14
# §4.6.1) — as an explicit `hub-init` port, while a port from this script's own range is
# taken (so a refusal is the rail's, not something else's).
rails() {
  local p d n=0 forbidden=(3003 9003 9013 9273 9274 1420 5432 54329 55415 55491)
  for p in "${forbidden[@]}"; do
    d="$RUN/rails-$p"
    if env -i PATH=/nonexistent HOME="$RUN/home" "$NEW_DRIVER" "$d" hub-init --port "$p" --status-port 31599 >/dev/null 2>&1 \
      || [ -e "$d/hub/home/PromptFlow-Sync/config.toml" ]; then
      fail "this tree's driver took port $p for a hub"
    else
      n=$((n + 1))
    fi
  done
  d="$RUN/rails-control"
  if ! env -i PATH=/nonexistent HOME="$RUN/home" "$NEW_DRIVER" "$d" hub-init --port 31598 --status-port 31599 >/dev/null 2>&1 \
    || [ ! -f "$d/hub/home/PromptFlow-Sync/config.toml" ]; then
    fail "this tree's driver refused 31598/31599 too — its refusals prove nothing"
  elif [ "$n" = "${#forbidden[@]}" ]; then
    ok "this tree's driver refuses all $n forbidden ports, and takes 31598/31599"
  fi
}

# ---- dispatch ----------------------------------------------------------------------------

SELF_TEST=0
case "${1:-}" in
  build-old) build_old; exit 0 ;;
  build-base) build_base; exit 0 ;;
  build-new) build_new; exit 0 ;;
  --self-test) SELF_TEST=1; shift; [ $# = 0 ] || die "--self-test takes no cells" ;;
  -h | --help) awk 'NR > 1 && /^set -euo/ { exit } NR > 1' "$0"; exit 0 ;;
esac
want=("$@")
[ "${#want[@]}" -gt 0 ] || want=("${CELLS[@]}")
for c in "${want[@]}"; do
  [[ " ${CELLS[*]} " == *" $c "* ]] || die "no cell '$c' (the cells: ${CELLS[*]})"
done
[ "$SELF_TEST" = 0 ] || want=()

TS=$(date +%Y%m%d-%H%M%S)
mkdir -p "$REPO/target/sync-playground"
TRANSCRIPT="$REPO/target/sync-playground/compat-$TS.log"
RUN=$(mktemp -d "${TMPDIR:-/tmp}/pf-compat.XXXXXX")
trap 'rm -rf "${RUN:?}"; echo "transcript: $TRANSCRIPT" >&2' EXIT

# The body runs as the transcript pipeline's first element — a subshell — so the belt is ITS
# exit trap, where the ports and binaries it recorded are still known. It ends with an explicit
# `exit`: bash runs no EXIT trap for a pipeline's subshell whose function merely returns, and
# the belt then never ran (it left a rolled-back cell's old hub listening, Phase 14 C6).
body() {
  # `set -e` again: the caller turned it off around the pipeline to read its status, and a
  # build that refused must stop the run here, never leave a cell an empty binary.
  set -e
  trap belt EXIT
  trap 'exit 130' INT TERM
  echo "sync-compat-check at $(git -C "$REPO" rev-parse --short HEAD)$(git -C "$REPO" diff --quiet HEAD -- || echo ' (uncommitted changes)'); $([ "$SELF_TEST" = 1 ] && echo 'the self-test' || echo "cells: ${want[*]}")"
  local new c
  OLD_HUB=$(build_old)
  BASE_DRIVER=$(build_base)
  new=$(build_new)
  NEW_HUB=$(sed -n 1p <<<"$new")
  NEW_DRIVER=$(sed -n 2p <<<"$new")
  HUBS+=("$OLD_HUB" "$NEW_HUB")
  local b
  for b in "old hub:$OLD_HUB" "baseline driver:$BASE_DRIVER" "this tree's hub:$NEW_HUB" "this tree's driver:$NEW_DRIVER"; do
    printf '%-20s %s (sha256 %s)\n' "${b%%:*}:" "${b#*:}" "$(shasum -a 256 "${b#*:}" | cut -c1-16)"
  done
  echo "--- rails"
  rails
  for c in "${want[@]+"${want[@]}"}"; do
    "cell_$c"
  done
  if [ "$SELF_TEST" = 1 ]; then
    self_check "2 old hub × this driver" "$OLD_HUB" "$NEW_DRIVER" expect 31580
    self_check "4 this hub × this driver" "$NEW_HUB" "$NEW_DRIVER" absent 31590
  fi
  echo
  if [ "$FAILED" != 0 ]; then
    echo "COMPAT CHECK FAILED"
    exit 1
  elif [ "$SELF_TEST" = 1 ]; then
    echo "COMPAT SELF-TEST PASSED (cell 2 told expect and cell 4 told absent each failed at a live-expect line)"
  else
    echo "COMPAT CHECK PASSED (cells: ${want[*]})"
  fi
  exit 0
}

set +e
body 2>&1 | tee "$TRANSCRIPT"
rc=${PIPESTATUS[0]}
set -e
exit "$rc"
