#!/bin/bash
# Set ONE status-surface key in the hub's config — run ON THE MINI by
# `scripts/sync-deploy.sh --status-bind IP` / `--status-off` (piped over ssh, so it runs
# with the mini's own $HOME, the one the LaunchAgent uses), never by hand-editing:
#
#   bash set-status-key.sh status_bind '["127.0.0.1", "100.71.221.96"]'
#   bash set-status-key.sh status_port 0          # the ROLLBACK for a status problem
#
# What it guards against: the config's KEY NAMES are strict (`deny_unknown_fields`), so a
# typo there makes the hub exit 0 at its next start — which `KeepAlive{SuccessfulExit:
# false}` reads as "stop restarting me", a silent sync outage. So: back the config up,
# write the key, run the installed binary's `--check-config`, and only if it says 0
# restart the hub; anything else restores the backup and restarts nothing.
#
# `PF_STATUS_KEY_NO_RESTART=1` skips the restart — how this file is tested locally
# against a throwaway $HOME.
set -euo pipefail

KEY="${1:?usage: set-status-key.sh status_bind|status_port VALUE}"
VALUE="${2:?usage: set-status-key.sh status_bind|status_port VALUE}"
case "$KEY" in
  status_bind|status_port) ;;
  *) echo "only status_bind or status_port — anything else is not this script's" >&2; exit 2 ;;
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

BAK="$CFG.bak-$(date +%Y%m%d-%H%M%S)"
cp -p "$CFG" "$BAK"
{ grep -v -E "^[[:space:]]*$KEY[[:space:]]*=" "$BAK" || true; printf '%s = %s\n' "$KEY" "$VALUE"; } > "$CFG.tmp"
chmod 600 "$CFG.tmp"
mv "$CFG.tmp" "$CFG"

rc=0
"$BIN" --check-config || rc=$?
if [ "$rc" != 0 ]; then
  cp -p "$BAK" "$CFG"
  echo "--check-config said $rc (1 = the hub would not start, 2 = a status value refused):" >&2
  echo "  the config is restored from $BAK and nothing was restarted" >&2
  exit 1
fi
echo "$KEY = $VALUE written (the previous config is kept at $BAK)"
if [ "${PF_STATUS_KEY_NO_RESTART:-}" != 1 ]; then
  launchctl kickstart -k "gui/$(id -u)/com.ryandiv.promptflow-sync"
  echo "hub restarted"
fi
