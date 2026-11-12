#!/bin/bash
# Set — or REMOVE — the status-surface keys in the hub's config. Run ON THE MINI by
# `scripts/sync-deploy.sh --status-bind IP` / `--status-off` / `--status-remove` (piped over
# ssh into `/bin/bash -s`, so it runs with the mini's own $HOME — the one the LaunchAgent
# uses — and under bash whatever the login shell is), never by hand-editing:
#
#   bash set-status-key.sh status_bind '["127.0.0.1", "100.71.221.96"]'
#        …also drops a `status_port = 0` (what --status-off wrote), turning the surface back on
#   bash set-status-key.sh status_port 0      # the status listener OFF (the key stays: a
#                                             # binary from before 5.3 still refuses the config)
#   bash set-status-key.sh --remove           # BOTH keys gone: the config a pre-5.3 binary loads
#
# What it guards against: the config's KEY NAMES are strict (`deny_unknown_fields`), so a
# typo there makes the hub exit 0 at its next start — which `KeepAlive{SuccessfulExit:
# false}` reads as "stop restarting me", a silent sync outage. So: back the config up,
# build the candidate in a temp file (umask 077 — it holds the bearer), have the installed
# binary check THE CANDIDATE (`PF_SYNC_CONFIG=<tmp> promptflow-sync --check-config`), and only
# on 0 put it in place and restart the hub; anything else removes the candidate and changes
# and restarts nothing. The live config is never one that has not been checked.
#
# `PF_STATUS_KEY_NO_RESTART=1` skips the restart. Tests run this against a throwaway $HOME
# with a stub `launchctl` first on PATH (scripts/test-sync-deploy.sh).
set -euo pipefail
umask 077

usage() { echo "usage: set-status-key.sh status_bind VALUE | status_port VALUE | --remove" >&2; exit 2; }
KEY="${1:-}"
case "$KEY" in
  status_bind|status_port) [ $# = 2 ] || usage; VALUE="$2" ;;
  --remove) [ $# = 1 ] || usage; VALUE="" ;;
  *) echo "only status_bind, status_port or --remove — anything else is not this script's" >&2; usage ;;
esac

DIR="$HOME/PromptFlow-Sync"
CFG="$DIR/config.toml"
BIN="$DIR/promptflow-sync"
[ -f "$CFG" ] || { echo "no config at $CFG" >&2; exit 1; }
[ -x "$BIN" ] || { echo "no hub binary at $BIN" >&2; exit 1; }
# An older binary ignores unknown arguments: `--check-config` would START A SECOND HUB on
# the live database instead of checking anything. Refuse unless this one knows the flag.
if ! grep -a -q -- '--check-config' "$BIN"; then
  echo "$BIN predates --check-config (and the status keys): deploy the new binary first" >&2
  exit 1
fi

# The config without the assignments of the keys matching $1 (an extended regex) — a
# multi-line array value included — and, when $2 is 1, without a `status_port = 0`.
# (deploy/rollback-hub.sh carries the same filter.)
strip_keys() {
  awk -v keys="$1" -v off="${2:-0}" '
    skip { if ($0 ~ /\]/) skip = 0; next }
    $0 ~ ("^[[:space:]]*(" keys ")[[:space:]]*=") {
      rest = $0; sub(/^[^=]*=/, "", rest)
      if (rest ~ /\[/ && rest !~ /\]/) skip = 1
      next
    }
    off && /^[[:space:]]*status_port[[:space:]]*=[[:space:]]*0[[:space:]]*(#.*)?$/ { next }
    { print }' "$CFG"
}

BAK="$CFG.bak-$(date +%Y%m%d-%H%M%S)"
cp -p "$CFG" "$BAK"
TMP="$CFG.tmp.$$"
trap 'rm -f "$TMP"' EXIT
case "$KEY" in
  --remove)    strip_keys 'status_bind|status_port' > "$TMP"; what="status_bind and status_port removed" ;;
  status_bind) { strip_keys status_bind 1; printf '%s = %s\n' "$KEY" "$VALUE"; } > "$TMP"
               what="$KEY = $VALUE written"
               if grep -Eq '^[[:space:]]*status_port[[:space:]]*=[[:space:]]*0[[:space:]]*(#.*)?$' "$CFG"; then
                 what="$what, and status_port = 0 dropped (the status surface is on again, on its default port)"
               fi ;;
  status_port) { strip_keys status_port; printf '%s = %s\n' "$KEY" "$VALUE"; } > "$TMP"
               what="$KEY = $VALUE written" ;;
esac
chmod 600 "$TMP"

rc=0
PF_SYNC_CONFIG="$TMP" "$BIN" --check-config || rc=$?
if [ "$rc" != 0 ]; then
  echo "--check-config on the new config said $rc (1 = the hub would not start, 2 = a status value refused):" >&2
  echo "  NOTHING was changed — the live config is as it was (also kept at $BAK), and nothing was restarted" >&2
  exit 1
fi
if [ "$KEY" = --remove ] && grep -Eq '^[[:space:]]*status_(bind|port)[[:space:]]*=' "$TMP"; then
  echo "a status key survived the removal — NOTHING was changed" >&2
  exit 1
fi
mv -f "$TMP" "$CFG"
echo "$what (the previous config is kept at $BAK)"
if [ "${PF_STATUS_KEY_NO_RESTART:-}" != 1 ]; then
  launchctl kickstart -k "gui/$(id -u)/com.ryandiv.promptflow-sync"
  echo "hub restarted"
fi
