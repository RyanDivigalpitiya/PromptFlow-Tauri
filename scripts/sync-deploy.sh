#!/bin/bash
# Build the sync hub on THIS Mac and deploy it to the office Mac Mini (`ssh server`).
#
# Build here, ship the binary: the mini has no rust toolchain, and it is the same arch
# and OS as this machine (both arm64 macOS 26).
#
#   scripts/sync-deploy.sh              # build + ship + restart
#   scripts/sync-deploy.sh --install    # first time: also lay down config, plists, backup
#   scripts/sync-deploy.sh --status     # what is running over there right now
#   scripts/sync-deploy.sh --status-bind IP   # the status surface on 127.0.0.1 AND IP (the
#                                             # tailnet address), checked, then restarted
#   scripts/sync-deploy.sh --status-off       # status_port = 0 — the ROLLBACK for a status
#                                             # problem (keeps the identity-aware binary)
#
# Every deploy keeps the binary it replaces as ~/PromptFlow-Sync/promptflow-sync.prev, so a
# whole-binary rollback never has to reach back to August's (which names no hub identity,
# and every 4.2+ client refuses to sync with it). Roll back the CONFIG first (--status-off,
# or remove the status keys): a binary from before 5.3 exits 0 on a config holding them.
#
# THE MINI IS SHARED PRODUCTION HARDWARE. Everything this script touches:
#   ~/PromptFlow-Sync/                                (its own directory)
#   ~/Library/LaunchAgents/com.ryandiv.promptflow-sync*.plist
#   /opt/homebrew/var/log/promptflow-sync*.log
# It NEVER goes near SPARC: ports 9000–9010, Postgres 5432, com.calumix.sparc.*, their
# repo/venv/deploy/.env. If you extend this script, keep it that way.
set -euo pipefail

HOST="${PF_SYNC_HOST:-server}"
REMOTE_DIR="PromptFlow-Sync"
LABEL="com.ryandiv.promptflow-sync"
BACKUP_LABEL="com.ryandiv.promptflow-sync-backup"
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

say() { printf '\033[36m==>\033[0m %s\n' "$*"; }

remote_status() {
  say "hub status on $HOST"
  # shellcheck disable=SC2029
  ssh "$HOST" "
    UID_=\$(id -u)
    echo '--- launchctl ---'
    launchctl print gui/\$UID_/$LABEL 2>/dev/null | grep -E '^[[:space:]]+(state|pid|last exit code) ' || echo '  (not loaded)'
    echo '--- listening ---'
    lsof -nP -iTCP:9273 -sTCP:LISTEN 2>/dev/null || echo '  (nothing on 9273)'
    lsof -nP -iTCP:9274 -sTCP:LISTEN 2>/dev/null || echo '  (nothing on 9274 — the status surface; deployed in Phase 6)'
    echo '--- local health ---'
    curl -s -m 5 -o /dev/null -w '  loopback /v1/health -> %{http_code} (401 without a bearer is CORRECT)\n' \
      http://127.0.0.1:9273/v1/health || echo '  (unreachable)'
    echo '--- status surface (tokenless) ---'
    # Only the status_bind key is read from the config — nothing else in it leaves the mini.
    BINDS=\$(grep -E '^[[:space:]]*status_bind[[:space:]]*=' ~/$REMOTE_DIR/config.toml 2>/dev/null \
      | grep -oE '[0-9]+(\.[0-9]+){3}' || true)
    for ip in 127.0.0.1 \$BINDS; do
      curl -s -m 5 -w '  http://'\$ip':9274/health -> %{http_code}\n' -o /dev/null http://\$ip:9274/health \
        || echo \"  http://\$ip:9274/health -> no answer\"
    done | sort -u
    echo '--- application firewall (read-only) ---'
    FW=\$(/usr/libexec/ApplicationFirewall/socketfilterfw --getglobalstate 2>/dev/null || echo unknown)
    echo \"  \$FW\"
    case \"\$FW\" in *enabled*)
      echo '  ON: the tailnet may not reach 9274 — an ad-hoc-signed binary changes identity at every'
      echo '  deploy. Ryan, once per deploy: sudo /usr/libexec/ApplicationFirewall/socketfilterfw'
      echo '  --add ~/$REMOTE_DIR/promptflow-sync (or sign it, or let FLEET read loopback over ssh).' ;;
    esac
    echo '--- log tail ---'
    tail -n 15 /opt/homebrew/var/log/promptflow-sync.log 2>/dev/null || echo '  (no log yet)'
  "
}

# Set one status key ON THE MINI through deploy/set-status-key.sh: backup, write,
# --check-config, restart only on 0 (else restore). Never by hand: a mistyped KEY makes the
# hub exit 0 at its next start, and launchd does not restart a clean exit.
set_status_key() {
  say "setting $1 = $2 on $HOST (checked with --check-config before any restart)"
  # shellcheck disable=SC2029
  ssh "$HOST" "bash -s -- $(printf '%q %q' "$1" "$2")" < "$REPO/deploy/set-status-key.sh"
  sleep 2
  remote_status
}

if [ "${1:-}" = "--status" ]; then
  remote_status
  exit 0
fi
if [ "${1:-}" = "--status-bind" ]; then
  IP="${2:?usage: $0 --status-bind <tailnet IP>}"
  [[ "$IP" =~ ^100\.[0-9]+\.[0-9]+\.[0-9]+$ || "$IP" =~ ^fd7a:115c:a1e0: ]] \
    || { echo "$IP is not a Tailscale address (100.64.0.0/10 or fd7a:115c:a1e0::/48)"; exit 2; }
  set_status_key status_bind "[\"127.0.0.1\", \"$IP\"]"
  exit 0
fi
if [ "${1:-}" = "--status-off" ]; then
  set_status_key status_port 0
  exit 0
fi

INSTALL=0
[ "${1:-}" = "--install" ] && INSTALL=1

say "building promptflow-sync (release)"
cargo build --release -p pf-sync-server --manifest-path "$REPO/Cargo.toml"
BIN="$REPO/target/release/promptflow-sync"
[ -x "$BIN" ] || { echo "no binary at $BIN"; exit 1; }
file "$BIN" | sed 's/^/    /'

say "ensuring $HOST:~/$REMOTE_DIR exists"
ssh "$HOST" "mkdir -p ~/$REMOTE_DIR/backups && mkdir -p /opt/homebrew/var/log"

if [ "$INSTALL" = 1 ]; then
  say "first-time install: config, plists, backup script"

  # Substitute the MINI's own $HOME/$USER, never this machine's.
  REMOTE_HOME=$(ssh "$HOST" 'echo $HOME')
  REMOTE_USER=$(ssh "$HOST" 'echo $USER')
  say "remote HOME=$REMOTE_HOME USER=$REMOTE_USER"

  TMP=$(mktemp -d)
  trap 'rm -rf "$TMP"' EXIT
  for f in com.ryandiv.promptflow-sync.plist com.ryandiv.promptflow-sync-backup.plist \
           promptflow-sync.newsyslog.conf; do
    sed -e "s|__HOME__|$REMOTE_HOME|g" -e "s|__USER__|$REMOTE_USER|g" \
      "$REPO/deploy/$f" > "$TMP/$f"
  done
  cp "$REPO/deploy/sync-backup.sh" "$TMP/sync-backup.sh"

  scp -q "$TMP/sync-backup.sh" "$TMP/promptflow-sync.newsyslog.conf" "$HOST:~/$REMOTE_DIR/"
  scp -q "$TMP/com.ryandiv.promptflow-sync.plist" \
         "$TMP/com.ryandiv.promptflow-sync-backup.plist" "$HOST:~/Library/LaunchAgents/"

  # Config, only if it does not already exist — never clobber a live bearer token.
  if ssh "$HOST" "test -f ~/$REMOTE_DIR/config.toml"; then
    say "config.toml already exists — left untouched"
  else
    say "generating a bearer token and writing config.toml (0600)"
    TOKEN=$(openssl rand -hex 32)
    sed -e "s|REPLACE-ME-WITH-openssl-rand-hex-32|$TOKEN|" "$REPO/deploy/config.example.toml" \
      | ssh "$HOST" "cat > ~/$REMOTE_DIR/config.toml && chmod 600 ~/$REMOTE_DIR/config.toml"
    cat <<EOF

  +-------------------------------------------------------------------------+
  |  BEARER TOKEN - shown ONCE. Put it in three places, then clear the       |
  |  scrollback:                                                            |
  +-------------------------------------------------------------------------+

    $TOKEN

    1. this Mac's login Keychain:
         security add-generic-password -U -s pf-sync-bearer -a "\$USER" -w 'TOKEN'
    2. the iPad's Keychain (typed into the app's sync settings)
    3. your password manager

EOF
  fi
fi

# NEVER scp over the running binary in place: on Apple Silicon, writing to the text
# pages of a mapped executable kills the process outright, and can wedge later execs
# with `Killed: 9` under KeepAlive. Ship beside it, then rename.
say "shipping the binary (to a temp name, then mv - never over a mapped executable)"
scp -q "$BIN" "$HOST:~/$REMOTE_DIR/promptflow-sync.new"
ssh "$HOST" "chmod +x ~/$REMOTE_DIR/promptflow-sync.new"

# The NEW binary reads the LIVE config before it replaces anything: 0 all good, 1 it would
# not start (the deploy stops here, the running hub untouched), 2 it starts but a status
# setting is refused (that listener alone is dropped — said, not fatal). Captured, not left
# to `set -e`, which would turn the 2 into an abort. This tree's binary always knows the
# flag (an older one ignores unknown arguments and would start a second hub).
grep -q -- '--check-config' "$REPO/crates/pf-sync-server/src/lib.rs" \
  || { echo "this tree's hub has no --check-config — refusing to ship it unchecked"; exit 1; }
say "checking the live config with the new binary"
rc=0
ssh "$HOST" "~/$REMOTE_DIR/promptflow-sync.new --check-config" || rc=$?
case "$rc" in
  0) ;;
  2) say "WARNING: a status setting is refused (above) — the hub will sync, without that listener" ;;
  *) ssh "$HOST" "rm -f ~/$REMOTE_DIR/promptflow-sync.new"
     echo "the new binary would not start on the mini's config (exit $rc) — nothing replaced"; exit 1 ;;
esac
# Keep the binary being replaced, so a rollback never needs August's.
ssh "$HOST" "cd ~/$REMOTE_DIR && { [ ! -f promptflow-sync ] || cp -p promptflow-sync promptflow-sync.prev; } && mv promptflow-sync.new promptflow-sync"

if [ "$INSTALL" = 1 ]; then
  say "bootstrapping the LaunchAgents"
  # shellcheck disable=SC2029
  ssh "$HOST" "
    set -e
    UID_=\$(id -u)
    launchctl bootout gui/\$UID_/$LABEL 2>/dev/null || true
    launchctl bootout gui/\$UID_/$BACKUP_LABEL 2>/dev/null || true
    launchctl bootstrap gui/\$UID_ ~/Library/LaunchAgents/$LABEL.plist
    launchctl bootstrap gui/\$UID_ ~/Library/LaunchAgents/$BACKUP_LABEL.plist
  "
  cat <<EOF

  Two things still need YOUR hands on the mini (each needs a sudo password, which this
  script must never hold):

    1. log rotation - one sudo, ideally in the same session as the cloudflared install:
         ssh $HOST
         sudo install -m 644 -o root -g wheel \\
           ~/$REMOTE_DIR/promptflow-sync.newsyslog.conf \\
           /etc/newsyslog.d/promptflow-sync.conf
       (Skippable: the nightly backup agent copy-truncates at 10MB as a floor.)

    2. the Access 'iss' claim, which was never recorded. Make one authenticated
       request through the tunnel, then:
         ssh $HOST "grep 'NOT pinned' /opt/homebrew/var/log/promptflow-sync.log"
       Put that https://<team>.cloudflareaccess.com value into
       ~/$REMOTE_DIR/config.toml as access_team_domain, then re-run this script.

EOF
else
  say "restarting the hub"
  # shellcheck disable=SC2029
  ssh "$HOST" "launchctl kickstart -k gui/\$(id -u)/$LABEL"
fi

sleep 2
remote_status
