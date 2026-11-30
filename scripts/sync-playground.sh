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
#                                            in the conflicts list; exit 0 or 1 — and, after it,
#                                            live updates (Phase 14) as the caller expects them:
#                                            PF_PLAYGROUND_LIVE=expect|absent (what the hub offers)
#                                            and PF_PLAYGROUND_DRIVER_LIVE=1|0 (whether the driver
#                                            has `wait` / `live-run`); unset they are expect and 1
#                                            (this tree's own hub and driver), anything else exits
#                                            2, nothing is auto-detected; a step that finds the hub
#                                            or the driver other than stated prints ONE line
#                                            beginning `live-expect:` and exits 1; and the
#                                            week's sampler and its summary (scripts/sync-
#                                            measure.sh) against this hub, whatever its version
#   scripts/sync-playground.sh free-ports [N]  N free loopback ports none of the rails refuse
#                                            (the driver's own pick; Phase 8's unreachable hub)
#
# The directory is ${PF_PLAYGROUND_DIR:-$TMPDIR/pf-sync-playground} (`check` uses a fresh
# `mktemp -d`). `up` is idempotent: the same hub — ports, bearer, database — every time.
# PF_PLAYGROUND_PORT / PF_PLAYGROUND_STATUS_PORT pin the ports on a first `up`.
#
# The binaries (Phase 14, design-p14 §4.6.1): the hub and the driver are run from where cargo
# builds them — under CARGO_TARGET_DIR (or CARGO_BUILD_TARGET_DIR) when it is set, one
# directory for both, else the workspace's target/ and src-tauri's own — and `build` stops if
# cargo reports building them anywhere else, so a stale binary is never run.
# PF_PLAYGROUND_HUB_BIN / PF_PLAYGROUND_DRIVER (absolute paths) run exactly those binaries
# instead, and nothing is built for them: the cross-version matrix (scripts/sync-compat-check.sh)
# runs the DEPLOYED hub and the baseline driver this way. `down` stops only a hub whose command
# IS the hub binary it resolves, so a hub started under an override is stopped under the same one.
# `gui` looks for the debug app in the same target directory as the driver.
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
die() { printf 'sync-playground: %s\n' "$*" >&2; exit 2; }
TARGET_DIR="${CARGO_TARGET_DIR:-${CARGO_BUILD_TARGET_DIR:-}}"
if [ -n "$TARGET_DIR" ]; then
  # Relative to where cargo is run from — this shell's directory, as cargo sees it.
  case "$TARGET_DIR" in /*) ;; *) TARGET_DIR="$(pwd -P)/$TARGET_DIR" ;; esac
  HUB_BIN="$TARGET_DIR/debug/promptflow-sync"
  DRIVER="$TARGET_DIR/debug/examples/sync_playground"
  APP_BIN="$TARGET_DIR/debug/promptflow-tauri"
else
  HUB_BIN="$REPO/target/debug/promptflow-sync"
  DRIVER="$REPO/src-tauri/target/debug/examples/sync_playground"
  APP_BIN="$REPO/src-tauri/target/debug/promptflow-tauri"
fi
for v in PF_PLAYGROUND_HUB_BIN PF_PLAYGROUND_DRIVER; do
  case "${!v:-/}" in /*) ;; *) die "$v must be an absolute path: ${!v}" ;; esac
done
HUB_BIN="${PF_PLAYGROUND_HUB_BIN:-$HUB_BIN}"
DRIVER="${PF_PLAYGROUND_DRIVER:-$DRIVER}"

say() { printf '\033[36m==>\033[0m %s\n' "$*" >&2; }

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

# The executable cargo says it built for TARGET (its JSON `compiler-artifact` message, as the
# e2e's `hub_executable` reads it), read from stdin.
built_exe() {
  jq -r --arg n "$1" 'select(.reason == "compiler-artifact" and .target.name == $n and .executable != null) | .executable' | tail -n 1
}

# PATH with its directory resolved (symlinks too), for comparing two spellings of one file; a
# directory that does not exist yet stays as written (it then matches nothing cargo built).
canon() { printf '%s/%s' "$(cd "$(dirname "$1")" 2>/dev/null && pwd -P || dirname "$1")" "$(basename "$1")"; }

# Builds what is not overridden, and stops unless cargo built it exactly where this script
# will run it from.
build() {
  local built
  [ -z "${PF_PLAYGROUND_HUB_BIN:-}" ] || [ -x "$HUB_BIN" ] || die "PF_PLAYGROUND_HUB_BIN: no executable at $HUB_BIN"
  [ -z "${PF_PLAYGROUND_DRIVER:-}" ] || [ -x "$DRIVER" ] || die "PF_PLAYGROUND_DRIVER: no executable at $DRIVER"
  if [ -n "${PF_PLAYGROUND_HUB_BIN:-}" ]; then
    say "the hub: $HUB_BIN (given, not built)"
  else
    say "building the hub"
    built=$(cargo build -q -p pf-sync-server --manifest-path "$REPO/Cargo.toml" --message-format=json-render-diagnostics | built_exe promptflow-sync) \
      || die "the hub did not build"
    [ -n "$built" ] && [ "$(canon "$built")" = "$(canon "$HUB_BIN")" ] \
      || die "cargo built the hub at '$built', but this script runs $HUB_BIN — set CARGO_TARGET_DIR as cargo sees it, or PF_PLAYGROUND_HUB_BIN"
  fi
  if [ -n "${PF_PLAYGROUND_DRIVER:-}" ]; then
    say "the driver: $DRIVER (given, not built)"
  else
    say "building the playground driver"
    built=$(cargo build -q --manifest-path "$REPO/src-tauri/Cargo.toml" --example sync_playground --message-format=json-render-diagnostics | built_exe sync_playground) \
      || die "the playground driver did not build"
    [ -n "$built" ] && [ "$(canon "$built")" = "$(canon "$DRIVER")" ] \
      || die "cargo built the driver at '$built', but this script runs $DRIVER — set CARGO_TARGET_DIR as cargo sees it, or PF_PLAYGROUND_DRIVER"
  fi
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
    rm -f "$DIR/hub/hub.pid"
  elif pid=$(cat "$DIR/hub/hub.pid" 2>/dev/null) && [[ "$pid" =~ ^[0-9]+$ ]] && kill -0 "$pid" 2>/dev/null; then
    # A live hub this playground started under ANOTHER binary's path (the compat check's
    # rollback swaps one in on the same database): its pid file is kept, so a `down` under
    # that binary's path still finds it — never a stray kill, never a hub left unfindable.
    say "the running hub (pid $pid) is not $HUB_BIN — left for a down under its own binary's path"
  else
    rm -f "$DIR/hub/hub.pid"
  fi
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
    [ -x "$APP_BIN" ] || die "build the app once: scripts/dev.sh (no $APP_BIN)"
    env -u PROMPTFLOW_ALLOW_REMOTE_SYNC PROMPTFLOW_STORE="$store" PROMPTFLOW_KEYCHAIN_NS="$ns" \
      "$APP_BIN" &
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
  LIVE="${PF_PLAYGROUND_LIVE:-expect}"
  DRIVER_LIVE="${PF_PLAYGROUND_DRIVER_LIVE:-1}"
  case "$LIVE" in expect | absent) ;; *) die "PF_PLAYGROUND_LIVE is expect or absent, not '$LIVE'" ;; esac
  case "$DRIVER_LIVE" in 1 | 0) ;; *) die "PF_PLAYGROUND_DRIVER_LIVE is 1 or 0, not '$DRIVER_LIVE'" ;; esac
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

  live_steps
  echo
  echo "PHASE 5 CHECK PASSED"
}

# Live updates (Phase 14, design-p14 §4.6.1), as the caller stated them: (1) what the hub
# offers, on its status line and its health; (2) the measuring week's sampler and summary
# (scripts/sync-measure.sh, §4.4.2) against this hub — two samples 30 s apart, into the check's
# own temp directory, taken AROUND step (3), so the summary reads the hub's own counters of a
# window in which b waited (or could not); (3) with a driver that has them, the loop itself —
# against a hub that offers nothing it never waits, and against one that does, ONLY the wait can
# deliver (no poll, no grace, the edit made once the hub holds b's wait). Every way the hub or
# the driver can differ from what was stated ends in ONE `live-expect:` line and exit 1, so the
# compat self-test can tell such a failure from any other.
live_steps() {
  local status_out health line
  expect_fail() { echo "live-expect: $*"; exit 1; }
  echo "--- live updates (Phase 14): PF_PLAYGROUND_LIVE=$LIVE PF_PLAYGROUND_DRIVER_LIVE=$DRIVER_LIVE"
  status_out=$("$REPO/scripts/sync-status.sh" --stats "$STATUS_URL" 2>&1) || true
  line=$(printf '%s\n' "$status_out" | grep -E '^live ' | head -1 || true)
  health=$(curl -s -m 5 -H "Authorization: Bearer $(cat "$(info_get bearer_file)")" "$URL/v1/health" || true)
  if [ "$LIVE" = expect ]; then
    printf '%s\n' "$line" | grep -qE '· held 0 now,' \
      || expect_fail "expected the hub to offer live updates (a live line reading 'held 0 now'); its live line reads: ${line:-<none>}"
    printf '%s' "$health" | jq -e 'has("liveWait")' >/dev/null 2>&1 \
      || expect_fail "expected /v1/health to name liveWait; it reads: $(printf '%s' "$health" | head -c 200)"
    ok "(1) the hub offers live updates: $line"
  else
    [ "$line" = "live           not on this hub (live updates need hub 0.3.0)" ] \
      || expect_fail "expected a hub without live updates ('live           not on this hub (live updates need hub 0.3.0)'); its live line reads: ${line:-<none>}"
    printf '%s' "$health" | jq -e 'has("liveWait") | not' >/dev/null 2>&1 \
      || expect_fail "expected /v1/health to name no liveWait; it reads: $(printf '%s' "$health" | head -c 200)"
    ok "(1) the hub offers no live updates: $line"
  fi
  sampler_start
  live_loop_step
  sampler_finish
}

# (2), first half: the sampler in the background — its first sample taken before step (3) starts.
# A check that stops early stops it too (this subshell's EXIT trap), and its children with it.
sampler_start() {
  local i
  echo "+ scripts/sync-measure.sh sample --stats $STATUS_URL --every 30 --count 2 --out \$BASE/measure.jsonl &"
  "$REPO/scripts/sync-measure.sh" sample --stats "$STATUS_URL" --every 30 --count 2 --out "$BASE/measure.jsonl" \
    >"$BASE/measure.out" 2>&1 &
  SAMPLER_PID=$!
  trap stop_sampler EXIT
  for i in $(seq 1 250); do
    [ -s "$BASE/measure.jsonl" ] && break
    sleep 0.1
  done
  [ -s "$BASE/measure.jsonl" ] || { echo "FAILED: the sampler wrote no first sample within 25 s: $(cat "$BASE/measure.out")"; exit 1; }
  ok "(2) the sampler took its first sample"
}

stop_sampler() {
  local kids
  [ -n "${SAMPLER_PID:-}" ] || return 0
  kids=$(pgrep -P "$SAMPLER_PID" 2>/dev/null || true)
  kill "$SAMPLER_PID" 2>/dev/null || true
  # shellcheck disable=SC2086
  [ -z "$kids" ] || kill $kids 2>/dev/null || true
  SAMPLER_PID=
}

# (2), second half: two answered samples, and a summary that exits 0 and reads the hub as stated —
# without live updates every Phase 14 figure is `-` (no `waits`, no CPU, no device mode); with
# them the figures are there, and with a driver that has live-run b's device-day is `live` (its
# waits grew between the samples) and a's `off` (it pulled and pushed, never waited) — the hub's
# own counts telling a switched-on device from a switched-off one, as the week's will.
sampler_finish() {
  local out
  if ! wait "$SAMPLER_PID"; then
    SAMPLER_PID=
    echo "FAILED: the sampler exited badly: $(cat "$BASE/measure.out")"
    exit 1
  fi
  SAMPLER_PID=
  [ "$(wc -l <"$BASE/measure.jsonl" | tr -d ' ')" = 2 ] \
    || { echo "FAILED: the sampler wrote $(wc -l <"$BASE/measure.jsonl" | tr -d ' ') lines, not 2"; exit 1; }
  jq -e -s 'length == 2 and all(.[]; .stats_status == 200 and (.health | type) == "object")' "$BASE/measure.jsonl" >/dev/null \
    || { echo "FAILED: a sample was not answered:"; cat "$BASE/measure.jsonl"; exit 1; }
  echo "+ scripts/sync-measure.sh summary \$BASE/measure.jsonl"
  out=$("$REPO/scripts/sync-measure.sh" summary "$BASE/measure.jsonl") \
    || { echo "FAILED: the summary exited non-zero:"; printf '%s\n' "$out"; exit 1; }
  printf '%s\n' "$out" | sed 's/^/    /'
  has() { printf '%s\n' "$out" | grep -qE "$1"; }
  if [ "$LIVE" = absent ]; then
    ! has '^  waits +[0-9]' && ! has '^  hub +cpu [0-9]' && ! has '^  device .* (live|off|idle): ' \
      || expect_fail "expected the summary to read a hub without live updates (waits, cpu and every device's mode '-'); it read Phase 14 figures"
    ok "(2) two samples, and the summary reads a hub without live updates: every Phase 14 figure '-'"
  else
    has '^  waits +[0-9]+: ' && has '^  hub +cpu [0-9]+\.[0-9]{2} % ' \
      || expect_fail "expected the summary to read the hub's live and process figures; it read none"
    if [ "$DRIVER_LIVE" = 1 ]; then
      has '^  device +Playground B \[[^]]*\] live: ' && has '^  device +Playground A \[[^]]*\] off: ' \
        || expect_fail "expected the summary to read Playground B's window as live and Playground A's as off"
      ok "(2) two samples, and the summary reads Playground B's window live and Playground A's off, from the hub's own counts"
    else
      ! has '^  device .* live: ' || expect_fail "expected no device-day read as live (no driver here waits)"
      ok "(2) two samples, and the summary reads the hub's figures with no device live"
    fi
  fi
}

# (3) the loop itself, with a driver that has live-run.
live_loop_step() {
  local out bpid i held stats woken immediate woken2 immediate2 t0
  if [ "$DRIVER_LIVE" = 0 ]; then
    ok "(3) skipped: the driver is stated to have no live-run"
    return 0
  fi
  if [ "$LIVE" = absent ]; then
    echo "+ b live-run 8 --poll 5"
    out=$(drive b live-run 8 --poll 5 2>&1) || expect_fail "expected the driver to have live-run; it said: $out"
    echo "  $out"
    printf '%s\n' "$out" | grep -qE '(^| )waits=0( |$)' || expect_fail "expected waits=0 against a hub that offers nothing; b printed: $out"
    printf '%s\n' "$out" | grep -qE '(^| )shown=unavailable( |$)' || expect_fail "expected shown=unavailable; b printed: $out"
    ok "(3) the new loop against a hub without live updates sent no wait and says so"
    return 0
  fi
  # expect: b holds a wait, a's push wakes it, and nothing else can deliver inside the window.
  echo "+ b live-run 12 --poll none --grace 0 &"
  drive b live-run 12 --poll none --grace 0 >"$BASE/live-run-b.out" 2>&1 &
  bpid=$!
  held=0
  for i in $(seq 1 50); do
    stats=$(curl -s -m 2 "$STATUS_URL/stats" || true)
    if printf '%s' "$stats" | jq -e '.requests.live_connections >= 1 and ([.devices[] | select(.label == "Playground B")] | .[0].waiting == true)' >/dev/null 2>&1; then
      held=1
      break
    fi
    sleep 0.1
  done
  if [ "$held" != 1 ]; then
    wait "$bpid" 2>/dev/null || true
    expect_fail "expected the hub to hold Playground B's wait within 5 s; b printed: $(cat "$BASE/live-run-b.out")"
  fi
  woken=$(printf '%s' "$stats" | jq '.live.woken')
  immediate=$(printf '%s' "$stats" | jq '.live.immediate')
  ok "(3) the hub holds b's wait (live.woken $woken, live.immediate $immediate)"
  echo "+ a edit X PFCANARY-live; a sync"
  drive a edit "$X" "PFCANARY-live"
  drive a sync
  t0=$(date +%s)
  for i in $(seq 1 20); do
    stats=$(curl -s -m 2 "$STATUS_URL/stats" || true)
    woken2=$(printf '%s' "$stats" | jq '.live.woken')
    immediate2=$(printf '%s' "$stats" | jq '.live.immediate')
    [ "$woken2" -gt "$woken" ] 2>/dev/null && break
    sleep 0.1
  done
  if ! [ "$woken2" -gt "$woken" ] 2>/dev/null || [ "$immediate2" != "$immediate" ]; then
    wait "$bpid" 2>/dev/null || true
    expect_fail "expected a's push to WAKE b's held wait within 2 s (live.woken $woken → $woken2, live.immediate $immediate → $immediate2)"
  fi
  ok "(3) a's push woke b's held wait (live.woken $woken → $woken2; live.immediate unchanged)"
  wait "$bpid" || expect_fail "expected b's live-run to end well; it printed: $(cat "$BASE/live-run-b.out")"
  out=$(cat "$BASE/live-run-b.out")
  echo "  b: $out"
  printf '%s\n' "$out" | grep -qE '(^| )woken=[1-9][0-9]*( |$)' || expect_fail "expected b's loop to have been woken at least once; it printed: $out"
  b expect-text "$X" "PFCANARY-live" || expect_fail "expected b to hold a's edit, delivered by the wait (no poll, no grace)"
  ok "(3) only the wait could deliver it, and it did"
}

# ---- dispatch ----------------------------------------------------------------------------

[ $# -ge 1 ] || { awk 'NR > 1 && /^set -euo/ { exit } NR > 1' "$0"; exit 2; }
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
  free-ports) [ -x "$DRIVER" ] || build; env -i PATH=/nonexistent HOME="$DIR/home" "$DRIVER" free-ports "${1:-1}" ;;
  status) STATUS_URL=$(info_get status_url); "$REPO/scripts/sync-status.sh" --stats "$STATUS_URL" ;;
  gui) gui "${1:?which device}" ;;
  *) [[ "$cmd" =~ ^[a-z0-9]{1,8}$ ]] || die "unknown command $cmd"; drive "$cmd" "$@" ;;
esac
