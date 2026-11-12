#!/bin/bash
# What the hub on THIS machine is doing — READ-ONLY. Run ON THE MINI by
# `scripts/sync-deploy.sh` (`--status`, and after every change it makes), piped over ssh
# into `/bin/bash -s`: it runs under bash whatever the login shell is. (Run by the login
# shell — zsh, the macOS default — an unquoted `$BINDS` was never word-split, so the loop
# saw ONE word, "127.0.0.1<newline>100.71.221.96", and printed a false "no answer" for the
# tailnet address.)
#
# Only `port`, `status_port` and `status_bind` are read from the config; nothing else in it
# is printed or leaves the machine.
set -u

LABEL="com.ryandiv.promptflow-sync"
DIR="$HOME/PromptFlow-Sync"
CFG="$DIR/config.toml"
LOG="${PF_HUB_LOG:-/opt/homebrew/var/log/promptflow-sync.log}"   # a test points it elsewhere

# A numeric key's value (first assignment), or nothing.
num() { sed -n "s/^[[:space:]]*$1[[:space:]]*=[[:space:]]*\([0-9][0-9]*\).*/\1/p" "$CFG" 2>/dev/null | head -n 1; }
PORT=$(num port); PORT=${PORT:-9273}
SPORT=$(num status_port); SPORT=${SPORT:-9274}

# Every quoted address of the status_bind assignment — one line, or a multi-line array.
binds() {
  awk '
    taking { print; if ($0 ~ /\]/) taking = 0; next }
    /^[[:space:]]*status_bind[[:space:]]*=/ {
      print
      rest = $0; sub(/^[^=]*=/, "", rest)
      if (rest ~ /\[/ && rest !~ /\]/) taking = 1
    }' "$CFG" 2>/dev/null | grep -oE '"[^"]+"' | tr -d '"'
}

echo '--- launchctl ---'
launchctl print "gui/$(id -u)/$LABEL" 2>/dev/null \
  | grep -E '^[[:space:]]+(state|pid|last exit code) ' || echo '  (not loaded)'
echo '--- binary ---'
for f in promptflow-sync promptflow-sync.prev; do
  if [ -f "$DIR/$f" ]; then
    # Whether it knows --check-config — a binary from before 5.3 (August's) does not.
    if grep -a -q -- '--check-config' "$DIR/$f"; then knows="5.3 or later"; else knows="PRE-5.3 (no --check-config, no status keys, no hub identity)"; fi
    echo "  $f: $(stat -f '%Sm' "$DIR/$f" 2>/dev/null) — $knows"
  else
    echo "  $f: (none)"
  fi
done
echo '--- listening ---'
lsof -nP -iTCP:"$PORT" -sTCP:LISTEN 2>/dev/null || echo "  (nothing on $PORT)"
if [ "$SPORT" = 0 ]; then
  echo "  (status surface OFF: status_port = 0)"
else
  lsof -nP -iTCP:"$SPORT" -sTCP:LISTEN 2>/dev/null || echo "  (nothing on $SPORT — the status surface)"
fi
echo '--- local health ---'
curl -s -m 5 -o /dev/null -w "  loopback /v1/health -> %{http_code} (401 without a bearer is CORRECT)\n" \
  "http://127.0.0.1:$PORT/v1/health" || echo '  (unreachable)'
echo '--- status surface (tokenless) ---'
if [ "$SPORT" = 0 ]; then
  echo '  off (status_port = 0)'
else
  # Loopback always, then each status_bind address — one per line, never word-split;
  # an IPv6 address (fd7a:… or ::1) goes in brackets.
  { echo 127.0.0.1; binds; } | awk '!seen[$0]++' | while IFS= read -r ip; do
    [ -n "$ip" ] || continue
    case "$ip" in *:*) host="[$ip]" ;; *) host="$ip" ;; esac
    code=$(curl -s -m 5 -o /dev/null -w '%{http_code}' "http://$host:$SPORT/health" 2>/dev/null) || code=""
    if [ -n "$code" ] && [ "$code" != 000 ]; then
      echo "  http://$host:$SPORT/health -> $code"
    else
      echo "  http://$host:$SPORT/health -> no answer"
    fi
  done
fi
echo '--- application firewall (read-only) ---'
FW=$(/usr/libexec/ApplicationFirewall/socketfilterfw --getglobalstate 2>/dev/null || echo unknown)
echo "  $FW"
case "$FW" in *enabled*)
  echo '  ON: the tailnet may not reach the status port — an ad-hoc-signed binary changes identity at'
  echo '  every deploy. Ryan, once per deploy: sudo /usr/libexec/ApplicationFirewall/socketfilterfw'
  echo "  --add $DIR/promptflow-sync (or sign it, or let FLEET read loopback over ssh)." ;;
esac
echo '--- log tail ---'
tail -n 15 "$LOG" 2>/dev/null || echo '  (no log yet)'
exit 0
