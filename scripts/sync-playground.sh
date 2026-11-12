#!/bin/bash
# The sync playground (Phase 5.4): a LOCAL hub and isolated dev stores standing in for
# devices — never Ryan's real store, never his keychain, never the mini.
#
#   scripts/sync-playground.sh up            build, start the playground hub, init devices a and b
#   scripts/sync-playground.sh down          stop it (only the process this playground started)
#   scripts/sync-playground.sh info          its URL, status URL and bearer file (for a third
#                                            device, e.g. Phase 8's simulator)
#   scripts/sync-playground.sh status        the playground hub's status surface, formatted
#   scripts/sync-playground.sh a <cmd…>      drive device a (b, c… likewise) — see the header of
#                                            src-tauri/examples/sync_playground.rs
#   scripts/sync-playground.sh gui a         ATTENDED: device a's store in the real app (below)
#   scripts/sync-playground.sh check         the Phase 5 check, unattended: a scripted conflict
#                                            between two playground stores lands the losing text
#                                            in the conflicts list; exit 0 or 1
#
# The directory is ${PF_PLAYGROUND_DIR:-$TMPDIR/pf-sync-playground} (`check` uses a fresh
# `mktemp -d`). `up` is idempotent: the same hub — ports, bearer, database — every time.
# PF_PLAYGROUND_PORT / PF_PLAYGROUND_STATUS_PORT pin the ports on a first `up`.
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
HUB_BIN="$REPO/target/debug/promptflow-sync"
DRIVER="$REPO/src-tauri/target/debug/examples/sync_playground"

say() { printf '\033[36m==>\033[0m %s\n' "$*" >&2; }
die() { printf 'sync-playground: %s\n' "$*" >&2; exit 2; }

# The playground directory, ABSOLUTE and canonical: a relative store path handed to the
# app would resolve INSIDE its real data directory.
resolve_dir() {
  local d="$1"
  case "$d" in /*) ;; *) die "the playground directory must be absolute: $d" ;; esac
  case "$d" in *..*) die "no '..' in the playground directory" ;; esac
  # Judged BEFORE mkdir: never anything under ~/Library (the app's data, its WebKit storage).
  case "$d" in "$HOME/Library"|"$HOME/Library/"*|*/Library/Application\ Support/com.ryandiv*|*/Library/WebKit/*)
    die "the playground never lives under ~/Library" ;; esac
  mkdir -p "$d"
  (cd "$d" && pwd -P)
}

build() {
  say "building the hub and the playground driver"
  cargo build -q -p pf-sync-server --manifest-path "$REPO/Cargo.toml"
  cargo build -q --manifest-path "$REPO/src-tauri/Cargo.toml" --example sync_playground
}

# The driver, with no PATH (it spawns nothing — so a regression that tried to run
# `security` fails closed) and a HOME inside the playground. The rails it enforces itself
# use the REAL home from the password database, not this one.
drive() {
  env -i PATH=/nonexistent HOME="$DIR/home" TMPDIR="${TMPDIR:-/tmp}" "$DRIVER" "$DIR" "$@"
}

hub_pid() {
  local pid
  pid=$(cat "$DIR/hub/hub.pid" 2>/dev/null) || return 1
  # Only a process that IS this playground's hub binary — never a recycled pid.
  [ "$(ps -p "$pid" -o command= 2>/dev/null | awk '{print $1}')" = "$HUB_BIN" ] || return 1
  echo "$pid"
}

info_get() { drive hub-info | sed -n "s/^$1=//p"; }

up() {
  build
  mkdir -p "$DIR"
  local ports=()
  if [ -n "${PF_PLAYGROUND_PORT:-}" ] && [ -n "${PF_PLAYGROUND_STATUS_PORT:-}" ]; then
    ports=(--port "$PF_PLAYGROUND_PORT" --status-port "$PF_PLAYGROUND_STATUS_PORT")
  fi
  local fresh=1
  [ -f "$DIR/.pf-playground" ] && fresh=0
  env -i PATH=/nonexistent HOME="$DIR/home" "$DRIVER" "$DIR" hub-init "${ports[@]+"${ports[@]}"}" >/dev/null
  URL=$(info_get url)
  STATUS_URL=$(info_get status_url)
  if ! hub_pid >/dev/null; then
    say "starting the playground hub on $URL (status surface $STATUS_URL)"
    # Like the e2e harness: HOME points at the hub's own home, and PF_SYNC_CONFIG is
    # unset, so neither this shell's config nor the real ~/PromptFlow-Sync can be read.
    env -u PF_SYNC_CONFIG HOME="$DIR/hub/home" RUST_LOG=info \
      nohup "$HUB_BIN" >>"$DIR/hub/hub.log" 2>&1 &
    echo $! >"$DIR/hub/hub.pid"
  fi
  # Ready when the sync port answers 401 (it is up and wants a token) AND the status
  # surface says ok — HTTP, not log scraping. 30 s, then the log tail.
  local i
  for i in $(seq 1 300); do
    if [ "$(curl -s -o /dev/null -w '%{http_code}' -m 2 "$URL/v1/health" || true)" = 401 ] \
      && curl -s -m 2 "$STATUS_URL/health" | jq -e '.service == "ok"' >/dev/null 2>&1; then
      break
    fi
    if [ "$i" = 300 ]; then
      tail -n 30 "$DIR/hub/hub.log" >&2
      die "the playground hub never came up (log above)"
    fi
    sleep 0.1
  done
  if [ "$fresh" = 1 ]; then
    drive a init --label "Playground A" >/dev/null
    drive b init --label "Playground B" >/dev/null
  fi
  say "playground at $DIR — hub $URL, status $STATUS_URL"
}

down() {
  local pid
  if pid=$(hub_pid); then
    kill "$pid"
    say "stopped the playground hub (pid $pid)"
  fi
  rm -f "$DIR/hub/hub.pid"
}

# ATTENDED ONLY: a device's store in the real app (a debug build — never the release
# bundle, which shares Ryan's WebKit data). The app writes its OWN namespaced keychain item
# when you paste the bearer (printed here) into Settings ▸ Sync; this script never runs
# `security`. One GUI per store: a second `gui` on a store whose gui.pid is alive is refused
# here, and the driver refuses it too. Vite can serve one dev app at a time on 1420, so a
# SECOND device's GUI runs the already-built debug binary against the first one's dev
# server. Both GUIs share the dev binary's LocalStorage (~/Library/WebKit/promptflow-tauri/):
# window layout, not data. `PF_PLAYGROUND_GUI_DRY=1` prints what it would launch instead —
# how `check` tests the refusal without ever opening a window.
gui() {
  local dev="$1" store ns pid
  [[ "$dev" =~ ^[a-z0-9]{1,8}$ ]] || die "a device name"
  store="$DIR/$dev/promptflow.sqlite"
  [ -f "$store" ] || die "no device $dev — run: $0 $dev init"
  if pid=$(cat "$DIR/$dev/gui.pid" 2>/dev/null) && [[ "$pid" =~ ^[0-9]+$ ]] && kill -0 "$pid" 2>/dev/null; then
    die "$dev's GUI is already running (pid $pid) — one process per store"
  fi
  if [ "${PF_PLAYGROUND_GUI_DRY:-}" = 1 ]; then
    echo "would launch the app on $store"
    return 0
  fi
  # A namespace per playground directory AND device: a stale bearer from an older
  # playground's hub cannot be picked up.
  ns="pf-playground-$dev-$(printf '%s' "$DIR" | shasum -a 256 | cut -c1-8)"
  say "bearer for Settings ▸ Sync (server $(info_get url)): $(cat "$(info_get bearer_file)")"
  if curl -s -o /dev/null -m 1 http://localhost:1420/; then
    [ -x "$REPO/src-tauri/target/debug/promptflow-tauri" ] || die "build the app once: scripts/dev.sh"
    env -u PROMPTFLOW_ALLOW_REMOTE_SYNC PROMPTFLOW_STORE="$store" PROMPTFLOW_KEYCHAIN_NS="$ns" \
      "$REPO/src-tauri/target/debug/promptflow-tauri" &
  else
    env -u PROMPTFLOW_ALLOW_REMOTE_SYNC PROMPTFLOW_KEYCHAIN_NS="$ns" \
      "$REPO/scripts/dev.sh" "$store" &
  fi
  echo $! >"$DIR/$dev/gui.pid"
  wait
  rm -f "$DIR/$dev/gui.pid"
}

# ---- check: the Phase 5 check, unattended -----------------------------------------------

check() {
  # Global: the EXIT trap reads it after this function has returned.
  BASE=$(resolve_dir "$(mktemp -d "${TMPDIR:-/tmp}/pf-playground-check.XXXXXX")")
  DIR=$(resolve_dir "$BASE/playground")
  # $TMPDIR is purged by macOS; the transcript is the check's evidence, so it is kept
  # under the repo's own (ignored) target/ directory.
  local keep="$REPO/target/sync-playground"
  mkdir -p "$keep"
  TRANSCRIPT="$keep/check-$(date +%Y%m%d-%H%M%S).log"
  trap 'down >/dev/null 2>&1 || true; cp "$BASE/transcript.log" "$TRANSCRIPT" 2>/dev/null || true; echo "transcript: $TRANSCRIPT" >&2' EXIT
  check_body 2>&1 | tee "$BASE/transcript.log"
}

check_body() {
  up
  a() { echo "+ a $*"; drive a "$@"; }
  b() { echo "+ b $*"; drive b "$@"; }
  ok() { echo "  ok: $*"; }

  # Distinctive canaries, so the privacy check can fail for a reason and never by accident.
  X=$(drive a add "PFCANARY-shared-line"); echo "X=$X"
  a seed
  b join
  b expect-text "$X" "PFCANARY-shared-line"
  b expect-phase Joined
  ok "a seeded the hub, b joined it"
  # The hub's days are its local dates; this process shares its clock and zone.
  DAY=$(date +%F)

  echo "--- 1. both edit offline; the NEWER edit reaches the hub first: kept on the LOSING device"
  a edit "$X" "PFCANARY-A-offline"
  b edit "$X" "PFCANARY-B-offline"
  b sync; a sync; b sync
  a expect-text "$X" "PFCANARY-B-offline"
  b expect-text "$X" "PFCANARY-B-offline"
  a expect-conflict "$X" "PFCANARY-A-offline" replaced
  b expect-conflicts 0
  a expect-pending 0
  ok "a keeps its losing text"

  echo "--- 2. the OLDER edit reaches the hub first: kept on the WINNING device (the hub counts 0)"
  Z=$(drive a add "PFCANARY-z"); echo "Z=$Z"
  a sync; b sync; a sync
  a edit "$Z" "PFCANARY-A-first"
  b edit "$Z" "PFCANARY-B-second"
  a sync; b sync; a sync
  a expect-text "$Z" "PFCANARY-B-second"
  b expect-conflict "$Z" "PFCANARY-A-first" overwritten
  a expect-conflicts 1
  ok "b keeps the text its newer edit overwrote"

  echo "--- 3. NOT a conflict: a completes while b retypes"
  Y=$(drive a add "PFCANARY-second-line"); echo "Y=$Y"
  a sync; b sync; a sync
  a complete "$Y"
  b edit "$Y" "PFCANARY-B-retyped"
  b sync; a sync; b sync
  a expect-text "$Y" "PFCANARY-B-retyped"
  a expect-completed "$Y" true
  b expect-completed "$Y" true
  a expect-conflicts 1
  b expect-conflicts 1
  ok "both edits stood; nothing kept"

  echo "--- 4. dismiss"
  a conflicts
  ID=$(drive a conflicts | head -1 | cut -f1)
  a dismiss "$ID"
  a expect-conflicts 0
  ok "dismissed"

  echo "--- 5. the hub's own view (tokenless status surface)"
  local health stats
  health=$(curl -s -m 5 "$STATUS_URL/health")
  stats=$(curl -s -m 5 "$STATUS_URL/stats")
  j() { printf '%s' "$1" | jq -e "$2" >/dev/null || { echo "FAILED: $2"; printf '%s\n' "$1" | jq . ; exit 1; }; ok "$2"; }
  j "$health" '.service == "ok"'
  j "$health" '.database == "ok"'
  j "$health" '.apps == "ok"'
  j "$stats" '.totals.conflicts_14d == 1'
  j "$stats" '(.days | length) == 14'
  j "$stats" "([.days[] | select(.date == \"$DAY\")] | .[0].conflicts) == 1"
  j "$stats" "([.days[] | select(.date == \"$DAY\")] | .[0].syncs) >= 4"
  j "$stats" '(.devices | length) == 2'
  j "$stats" '([.devices[].label] | sort) == ["Playground A", "Playground B"]'
  j "$stats" 'all(.devices[]; .queued == 0 and .held_deletes == 0 and .behind >= 0)'
  j "$stats" "all(.devices[]; .field_set == $(printf '%s' "$health" | jq .field_set))"
  j "$stats" 'all(.devices[]; .last_push_at != null and .last_pull_at != null)'
  j "$stats" '.integrity.orphan_repairs == 0'

  echo "--- privacy: neither body holds outline text, a template name or the bearer"
  local bodies bearer templates names=0
  bodies="$health $stats"
  bearer=$(cat "$(info_get bearer_file)")
  if printf '%s' "$bodies" | grep -F -q "PFCANARY"; then echo "FAILED: outline text on the status surface"; exit 1; fi
  if printf '%s' "$bodies" | grep -F -q "$bearer"; then echo "FAILED: the bearer on the status surface"; exit 1; fi
  # Read first, so a failing driver fails the check (a `< <(…)` would not), and count what
  # was tested: a loop over nothing proves nothing.
  templates=$(drive a templates)
  while IFS=$'\t' read -r _ name; do
    [ -n "$name" ] || continue
    names=$((names + 1))
    if printf '%s' "$bodies" | grep -F -q "$name"; then echo "FAILED: template name '$name' on the status surface"; exit 1; fi
  done <<< "$templates"
  [ "$names" -gt 0 ] || { echo "FAILED: the template-name check tested no name at all"; exit 1; }
  ok "no outline text, $names template names or the bearer"

  echo "--- 6. Phase 6's tools: verify a against the hub; adopt a copy as a fresh device"
  a verify
  # verify compares EVERY field: a note, or a style range, that differs must fail it.
  local out
  a note "$X" "PFCANARY-a-note-the-hub-has-not-seen"
  if out=$(drive a verify 2>&1); then echo "FAILED: verify missed a note that differs"; exit 1; fi
  printf '%s\n' "$out" | grep -q "note" || { echo "FAILED: verify did not name the note: $out"; exit 1; }
  a sync
  a verify
  a bold "$X"
  if out=$(drive a verify 2>&1); then echo "FAILED: verify missed a style range that differs"; exit 1; fi
  printf '%s\n' "$out" | grep -q "boldRanges" || { echo "FAILED: verify did not name boldRanges: $out"; exit 1; }
  a sync
  a verify
  ok "verify fails on a note or a style range alone, and names the field"
  mkdir -p "$DIR/c"
  cp "$DIR/a/promptflow.sqlite" "$DIR/c/promptflow.sqlite"
  [ ! -f "$DIR/a/promptflow.sqlite-wal" ] || cp "$DIR/a/promptflow.sqlite-wal" "$DIR/c/promptflow.sqlite-wal"
  echo "+ c adopt"; drive c adopt --label "Playground C" >/dev/null
  drive c expect-phase Unconfigured
  drive c expect-pending 0
  drive c expect-conflicts 0
  drive c expect-text "$X" "PFCANARY-B-offline"
  ok "the copy is a never-configured device with the same outline"
  # A hard link is not a copy: adopt refuses it (canonicalize cannot see one).
  mkdir -p "$DIR/d"
  ln "$DIR/c/promptflow.sqlite" "$DIR/d/promptflow.sqlite"
  if drive d adopt >/dev/null 2>&1; then echo "FAILED: adopt took a hard link to another store"; exit 1; fi
  drive c expect-pending 0
  rm -f "$DIR/d/promptflow.sqlite"
  ok "adopt refuses a hard link"

  echo "--- one GUI per store: a second gui on a store whose GUI is running is refused"
  sleep 300 & local holder=$!
  echo "$holder" > "$DIR/b/gui.pid"
  if ( PF_PLAYGROUND_GUI_DRY=1 gui b ) >/dev/null 2>&1; then echo "FAILED: a second GUI on b was not refused"; kill "$holder"; exit 1; fi
  kill "$holder" 2>/dev/null; wait "$holder" 2>/dev/null || true
  rm -f "$DIR/b/gui.pid"
  ( PF_PLAYGROUND_GUI_DRY=1 gui b ) >/dev/null || { echo "FAILED: gui b refused with no GUI running"; exit 1; }
  ok "a second GUI is refused; a first would launch"

  echo "--- the status surface, as scripts/sync-status.sh prints it"
  "$REPO/scripts/sync-status.sh" --stats "$STATUS_URL"
  echo
  echo "PHASE 5 CHECK PASSED"
}

# ---- dispatch ----------------------------------------------------------------------------

[ $# -ge 1 ] || { sed -n '2,20p' "$0"; exit 2; }
[ -z "${PROMPTFLOW_ALLOW_REMOTE_SYNC:-}" ] || die "PROMPTFLOW_ALLOW_REMOTE_SYNC is set — a playground never reaches another machine"
command -v jq >/dev/null || die "this needs jq"
cmd="$1"; shift
if [ "$cmd" = check ]; then
  check
  exit 0
fi
DIR=$(resolve_dir "${PF_PLAYGROUND_DIR:-${TMPDIR:-/tmp}/pf-sync-playground}")
case "$cmd" in
  up) up ;;
  down) down ;;
  info) [ -x "$DRIVER" ] || build; drive hub-info ;;
  status) STATUS_URL=$(info_get status_url); "$REPO/scripts/sync-status.sh" --stats "$STATUS_URL" ;;
  gui) gui "${1:?which device}" ;;
  *) [[ "$cmd" =~ ^[a-z0-9]{1,8}$ ]] || die "unknown command $cmd"; drive "$cmd" "$@" ;;
esac
