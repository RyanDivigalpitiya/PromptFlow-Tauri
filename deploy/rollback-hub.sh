#!/bin/bash
# ROLL BACK the hub to the binary the last deploy replaced (~/PromptFlow-Sync/
# promptflow-sync.prev). Run ON THE MINI by `scripts/sync-deploy.sh --rollback`, piped over
# ssh into `/bin/bash -s` (the mini's own $HOME; bash whatever the login shell is). Never by
# hand: the obvious `cp promptflow-sync.prev promptflow-sync` writes over the RUNNING
# executable, which on Apple Silicon kills it (and can wedge later execs with Killed: 9).
#
# In order:
#   1. Refuse when there is no .prev, or it is byte-identical to the running binary.
#   2. Ask .prev whether it knows `--check-config` WITHOUT RUNNING IT (a string probe of the
#      file): a binary from before 5.3 ignores every argument, so `.prev --check-config`
#      would START A SECOND HUB on the live database.
#   3. Back up the config (config.toml.bak-rollback-<ts>) and keep the binary being rolled
#      back (promptflow-sync.rolled-back-<ts>, for a roll-forward).
#   4. If .prev knows the flag: it checks the live config (1 refuses the rollback, nothing
#      changed; 2 warns). If it does NOT — the FIRST Phase 6 deploy's .prev is August's
#      binary, which has `deny_unknown_fields` and no status keys, and EXITS 0 ("not
#      restarting") on a config holding either, `status_port = 0` included — remove BOTH
#      status keys first: the candidate (umask 077) is checked by the running binary and
#      must hold no status key, then put in place.
#   5. Swap atomically: .prev copied to a temp name beside the binary, then renamed over it.
#   6. Restart (launchctl kickstart -k), then verify: within 90 s (180 tries, 0.5 s apart) a
#      process other than the one before answers 401 on loopback /v1/health at the config's
#      `port`. 90 s, not the 15 s this once gave: the mini's launch constraint refuses a binary
#      for ~30 s after a change of the file (scripts/sync-deploy.sh's note), and a rollback
#      changes it too — whether the stable ad-hoc identifier spares a rollback that refusal is
#      unmeasured. A 15 s window would then restore the new binary over a rollback about to
#      come up, and that restore is another change, another ~30 s with no hub; 90 s outlasts the
#      refusal either way (Phase 14, D14.18).
#   7. On failure, put back the binary and the config it replaced (each by temp name and
#      rename), restart that, and exit 1.
#
# What it does NOT undo: the database. A rollback to August's binary serves the same
# database, names no hub identity, and every 4.2+ client fails each cycle against it (they
# keep their queues; nothing is lost) — a rollback from a 5.3+ binary to August's restores
# the pre-deploy state, not a working sync.
#
# Tests run this against a throwaway $HOME with a stub `launchctl` first on PATH
# (scripts/test-sync-deploy.sh).
set -euo pipefail
umask 077

LABEL="com.ryandiv.promptflow-sync"
DIR="$HOME/PromptFlow-Sync"
BIN="$DIR/promptflow-sync"
PREV="$DIR/promptflow-sync.prev"
CFG="$DIR/config.toml"
TS=$(date +%Y%m%d-%H%M%S)
say() { echo "rollback: $*"; }

[ -f "$PREV" ] || { say "no $PREV — there is nothing to roll back to (refused, nothing changed)"; exit 1; }
[ -f "$BIN" ] || { say "no $BIN (refused, nothing changed)"; exit 1; }
[ -f "$CFG" ] || { say "no $CFG (refused, nothing changed)"; exit 1; }
if cmp -s "$PREV" "$BIN"; then
  say "$PREV is the running binary, byte for byte — nothing to roll back (refused)"
  exit 1
fi

# The config without any status_bind / status_port assignment, a multi-line array value
# included (the same filter as deploy/set-status-key.sh's strip_keys).
strip_status_keys() {
  awk '
    skip { if ($0 ~ /\]/) skip = 0; next }
    /^[[:space:]]*(status_bind|status_port)[[:space:]]*=/ {
      rest = $0; sub(/^[^=]*=/, "", rest)
      if (rest ~ /\[/ && rest !~ /\]/) skip = 1
      next
    }
    { print }' "$1"
}
num() { sed -n "s/^[[:space:]]*$1[[:space:]]*=[[:space:]]*\([0-9][0-9]*\).*/\1/p" "$CFG" | head -n 1; }
listener() { lsof -nP -iTCP:"$1" -sTCP:LISTEN -t 2>/dev/null | head -n 1; }
restart() { launchctl kickstart -k "gui/$(id -u)/$LABEL"; }
# Put a file in place by temp name + rename — never by writing over it.
place() { cp -p "$1" "$2.incoming.$$" && chmod "$3" "$2.incoming.$$" && mv -f "$2.incoming.$$" "$2"; }

if grep -a -q -- '--check-config' "$PREV"; then PREV_CHECKS=1; else PREV_CHECKS=0; fi

CFG_BAK="$CFG.bak-rollback-$TS"
KEEP="$DIR/promptflow-sync.rolled-back-$TS"
cp -p "$CFG" "$CFG_BAK"
cp -p "$BIN" "$KEEP"
say "kept the config as $CFG_BAK and the binary being rolled back as $KEEP"

if [ "$PREV_CHECKS" = 1 ]; then
  rc=0
  PF_SYNC_CONFIG="$CFG" "$PREV" --check-config || rc=$?
  case "$rc" in
    0) ;;
    2) say "WARNING: the previous binary refuses a status setting (above) — it will sync, without that listener" ;;
    *) say "the previous binary would not start on this config (--check-config said $rc) — NOTHING changed"
       rm -f "$KEEP" "$CFG_BAK"
       exit 1 ;;
  esac
else
  say "$PREV predates --check-config: it is a binary from before 5.3 (the first deploy keeps August's)."
  say "It refuses ANY status key — status_port = 0 included — and exits 0, which launchd never restarts."
  TMP="$CFG.tmp.$$"
  strip_status_keys "$CFG" > "$TMP"
  chmod 600 "$TMP"
  if grep -Eq '^[[:space:]]*status_(bind|port)[[:space:]]*=' "$TMP"; then
    rm -f "$TMP"; say "a status key survived the removal — NOTHING changed"; exit 1
  fi
  # The candidate must still load: checked by the RUNNING binary, which knows the flag
  # whenever a 5.3+ deploy is what kept this .prev.
  rc=0
  if grep -a -q -- '--check-config' "$BIN"; then PF_SYNC_CONFIG="$TMP" "$BIN" --check-config >/dev/null || rc=$?; fi
  if [ "$rc" != 0 ]; then
    rm -f "$TMP"; say "the config without its status keys does not check (exit $rc) — NOTHING changed"; exit 1
  fi
  if ! cmp -s "$TMP" "$CFG"; then
    mv -f "$TMP" "$CFG"
    say "removed status_bind / status_port from the config"
  else
    rm -f "$TMP"
  fi
fi

PORT=$(num port); PORT=${PORT:-9273}
BEFORE=$(listener "$PORT" || true)
place "$PREV" "$BIN" 755
say "swapped in $PREV; restarting"
restart || true

up=0
for _ in $(seq 1 180); do
  sleep 0.5
  pid=$(listener "$PORT" || true)
  code=$(curl -s -m 2 -o /dev/null -w '%{http_code}' "http://127.0.0.1:$PORT/v1/health" 2>/dev/null) || code=000
  if [ "$code" = 401 ] && [ -n "$pid" ] && [ "$pid" != "$BEFORE" ]; then up=1; break; fi
done
if [ "$up" != 1 ]; then
  say "the rolled-back hub did not answer on 127.0.0.1:$PORT within 90 s — restoring the binary and the config"
  place "$KEEP" "$BIN" 755
  place "$CFG_BAK" "$CFG" 600
  restart || true
  say "restored what was running before (and restarted it). Exit 1."
  exit 1
fi
say "done: the hub runs the previous binary (pid $pid) and answers 401 on loopback"
if [ "$PREV_CHECKS" = 0 ]; then
  say "NOTE: this binary names no hub identity — every 4.2+ client fails each cycle against it (nothing is"
  say "lost; they keep their queues). Roll forward by deploying again once the problem is fixed."
fi
