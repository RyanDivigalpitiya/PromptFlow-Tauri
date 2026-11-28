#!/bin/bash
# Build the sync hub on THIS Mac and deploy it to the office Mac Mini (`ssh server`).
#
# Build here, ship the binary: the mini has no rust toolchain, and it is the same arch
# and OS as this machine (both arm64 macOS 26).
#
#   scripts/sync-deploy.sh                    # build + ship + restart
#   scripts/sync-deploy.sh --install          # first time: also lay down config, plists, backup
#   scripts/sync-deploy.sh --status           # what is running over there right now (read-only)
#   scripts/sync-deploy.sh --status-bind IP   # the status surface on 127.0.0.1 AND IP (the tailnet
#                                             # address); drops a status_port = 0; checked, restarted
#   scripts/sync-deploy.sh --status-off       # status_port = 0: the listener off. The KEY stays —
#                                             # a binary from before 5.3 still refuses the config
#   scripts/sync-deploy.sh --status-remove    # BOTH status keys removed (default: loopback, 9274)
#   scripts/sync-deploy.sh --rollback         # back to promptflow-sync.prev (deploy/rollback-hub.sh)
#
# Anything else is refused (exit 2) — an unknown argument used to fall through to a full
# deploy and restart of the live hub.
#
# KEEPING THE PREVIOUS BINARY. A deploy keeps the binary it replaces as
# ~/PromptFlow-Sync/promptflow-sync.prev — unless the new one is byte-identical to it
# (`cmp`), when nothing is replaced and .prev is left alone, so re-deploying the same build
# never overwrites the one known-good rollback with a copy of the current binary.
#
# THE FIRST PHASE 6 DEPLOY MAKES .prev AUGUST'S BINARY (the one running there since the
# 2026-08 incident). That binary has `deny_unknown_fields` and no status keys, knows no
# `--check-config` (it ignores every argument — `--check-config` would START it), names no
# hub identity, and EXITS 0 ("not restarting") on a config holding ANY status key,
# `status_port = 0` included — which launchd never restarts. So from that deploy until the
# next one, a rollback is a rollback to "sync off", never to a working sync: every 4.2+
# client fails each cycle against it (nothing is lost; they keep their queues). `--rollback`
# handles it: it probes .prev for the flag WITHOUT running it, and when .prev lacks it,
# removes both status keys first (config backed up), then swaps, restarts and checks the
# sync port answers — restoring binary and config if it does not. `--status-off` is NOT a
# rollback step for that binary (it writes a key); after the second 5.3+ deploy .prev is a
# 5.3+ binary and the rollback is an ordinary one (it checks the live config with .prev's
# own `--check-config` first).
#
# THE MINI IS SHARED PRODUCTION HARDWARE. Everything this script touches:
#   ~/PromptFlow-Sync/                                (its own directory)
#   ~/Library/LaunchAgents/com.ryandiv.promptflow-sync*.plist
#   /opt/homebrew/var/log/promptflow-sync*.log
# It NEVER goes near SPARC: ports 9000–9010, Postgres 5432, com.calumix.sparc.*, their
# repo/venv/deploy/.env. If you extend this script, keep it that way.
#
# Every remote step that is more than one command is a bash script on stdin
# (`/bin/bash -s`), so the mini's login shell (zsh) only ever parses `/bin/bash -s -- ARGS`.
#
# Seams, for scripts/test-sync-deploy.sh ONLY (a throwaway HOME, never the mini):
#   PF_SYNC_HOST        the ssh host (default: server)
#   PF_SYNC_SSH         the remote-runner command (default: ssh)
#   PF_SYNC_SCP         the copier (default: scp)
#   PF_SYNC_DEPLOY_BIN  ship this prebuilt hub instead of `cargo build --release`
set -euo pipefail

HOST="${PF_SYNC_HOST:-server}"
SSH="${PF_SYNC_SSH:-ssh}"
SCP="${PF_SYNC_SCP:-scp}"
REMOTE_DIR="PromptFlow-Sync"
LABEL="com.ryandiv.promptflow-sync"
BACKUP_LABEL="com.ryandiv.promptflow-sync-backup"
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

say() { printf '\033[36m==>\033[0m %s\n' "$*"; }
usage() { sed -n '7,19p' "$0" >&2; exit "${1:-2}"; }

# One remote command line, parsed by the remote login shell — keep it to single commands.
remote() { $SSH "$HOST" "$@"; }
# A bash script (on stdin) run remotely under /bin/bash whatever the login shell is; its
# arguments are quoted here so the login shell hands them through untouched.
remote_bash() {
  local args=""
  [ $# = 0 ] || args=$(printf ' %q' "$@")
  # shellcheck disable=SC2029
  $SSH "$HOST" "/bin/bash -s --$args"
}

remote_status() {
  say "hub status on $HOST"
  remote_bash < "$REPO/deploy/hub-status.sh"
}

# The status keys ON THE MINI through deploy/set-status-key.sh: backup, build the candidate,
# --check-config IT, install and restart only on 0. Never by hand: a mistyped KEY makes the
# hub exit 0 at its next start, and launchd does not restart a clean exit.
set_status_key() {
  say "status keys on $HOST: $* (the new config is checked with --check-config before it is installed)"
  remote_bash "$@" < "$REPO/deploy/set-status-key.sh"
  sleep 2
  remote_status
}

MODE="${1:-}"
case "$MODE" in
  "") [ $# -le 1 ] || usage ;;
  --install|--status|--status-off|--status-remove|--rollback) [ $# = 1 ] || usage ;;
  --status-bind) [ $# = 2 ] || usage ;;
  -h|--help) usage 0 ;;
  *) echo "sync-deploy.sh: unknown argument '$MODE' — nothing was built, shipped or restarted" >&2; usage ;;
esac

case "$MODE" in
  --status)
    remote_status
    exit 0 ;;
  --status-bind)
    IP="$2"
    [[ "$IP" =~ ^100\.[0-9]+\.[0-9]+\.[0-9]+$ || "$IP" =~ ^fd7a:115c:a1e0: ]] \
      || { echo "$IP is not a Tailscale address (100.64.0.0/10 or fd7a:115c:a1e0::/48)"; exit 2; }
    set_status_key status_bind "[\"127.0.0.1\", \"$IP\"]"
    exit 0 ;;
  --status-off)
    set_status_key status_port 0
    exit 0 ;;
  --status-remove)
    set_status_key --remove
    exit 0 ;;
  --rollback)
    say "rolling back the hub on $HOST to promptflow-sync.prev"
    rc=0
    remote_bash < "$REPO/deploy/rollback-hub.sh" || rc=$?
    sleep 1
    remote_status
    exit "$rc" ;;
esac

INSTALL=0
[ "$MODE" = "--install" ] && INSTALL=1

if [ -n "${PF_SYNC_DEPLOY_BIN:-}" ]; then
  BIN="$PF_SYNC_DEPLOY_BIN"
  say "shipping the prebuilt $BIN (PF_SYNC_DEPLOY_BIN)"
else
  say "building promptflow-sync (release)"
  cargo build --release -p pf-sync-server --manifest-path "$REPO/Cargo.toml"
  # A STABLE SIGNING IDENTITY. On macOS 26.7 (the mini, found at the Phase 6 gate,
  # 2026-11-28) Background Task Management keeps a LAUNCH CONSTRAINT on this LaunchAgent's
  # plist, matching the executable it last registered. The first launch after the binary
  # changes is refused — AMFI "Launch Constraint Violation (enforcing) … (Constraint not
  # matched)", OS_REASON_CODESIGNING, 13 ms in — then within ~30 s backgroundtaskmanagementd
  # re-registers the item (`invalidateLaunchItem`; it posts an advisory "promptflow-sync can
  # run in the background" notification on the mini's screen) and launchd's next throttled
  # attempt runs it. So every deploy is ~30 s of hub downtime; the status printed straight
  # after the restart can show nothing listening yet — check again after 30 s. Run by hand
  # over ssh the binary always works (`--check-config`). The linker's signature carries a
  # per-build identifier (`promptflow_sync-<hash>`); a full ad-hoc `codesign` signature with
  # a STABLE identifier, as Homebrew gives its launchd services' binaries, is the better
  # identity to register — whether it spares the next deploy the refusal is unmeasured.
  # Sign a COPY, so cargo's own output is never rewritten behind its back.
  SIGNED="$REPO/target/release/promptflow-sync.signed"
  cp "$REPO/target/release/promptflow-sync" "$SIGNED"
  codesign --force --sign - --identifier com.ryandiv.promptflow-sync "$SIGNED"
  codesign --verify --strict "$SIGNED"
  codesign -dv "$SIGNED" 2>&1 | grep -q 'linker-signed' \
    && { echo "$SIGNED still carries only the linker's signature — refusing to ship it"; exit 1; }
  BIN="$SIGNED"
fi
[ -x "$BIN" ] || { echo "no binary at $BIN"; exit 1; }
file "$BIN" | sed 's/^/    /'
# The binary being SHIPPED must know --check-config: an older one ignores unknown arguments,
# and the check below would start a second hub on the live database instead.
grep -a -q -- '--check-config' "$BIN" \
  || { echo "$BIN has no --check-config — refusing to ship it unchecked"; exit 1; }

say "ensuring $HOST:~/$REMOTE_DIR exists"
# (PF_HUB_LOG is the test's seam on the far side — never set on the mini.)
remote 'mkdir -p ~/PromptFlow-Sync/backups && mkdir -p "$(dirname "${PF_HUB_LOG:-/opt/homebrew/var/log/promptflow-sync.log}")"'

if [ "$INSTALL" = 1 ]; then
  say "first-time install: config, plists, backup script"

  # Substitute the MINI's own $HOME/$USER, never this machine's.
  REMOTE_HOME=$(remote 'echo $HOME')
  REMOTE_USER=$(remote 'echo $USER')
  say "remote HOME=$REMOTE_HOME USER=$REMOTE_USER"

  TMP=$(mktemp -d)
  trap 'rm -rf "$TMP"' EXIT
  for f in com.ryandiv.promptflow-sync.plist com.ryandiv.promptflow-sync-backup.plist \
           promptflow-sync.newsyslog.conf; do
    sed -e "s|__HOME__|$REMOTE_HOME|g" -e "s|__USER__|$REMOTE_USER|g" \
      "$REPO/deploy/$f" > "$TMP/$f"
  done
  cp "$REPO/deploy/sync-backup.sh" "$TMP/sync-backup.sh"

  $SCP -q "$TMP/sync-backup.sh" "$TMP/promptflow-sync.newsyslog.conf" "$HOST:~/$REMOTE_DIR/"
  $SCP -q "$TMP/com.ryandiv.promptflow-sync.plist" \
          "$TMP/com.ryandiv.promptflow-sync-backup.plist" "$HOST:~/Library/LaunchAgents/"

  # Config, only if it does not already exist — never clobber a live bearer token.
  if remote "test -f ~/$REMOTE_DIR/config.toml"; then
    say "config.toml already exists — left untouched"
  else
    say "generating a bearer token and writing config.toml (0600 from its first byte)"
    TOKEN=$(openssl rand -hex 32)
    # umask 077 BEFORE the first byte (it holds the bearer), to a temp name, then renamed.
    sed -e "s|REPLACE-ME-WITH-openssl-rand-hex-32|$TOKEN|" "$REPO/deploy/config.example.toml" \
      | remote "umask 077 && cat > ~/$REMOTE_DIR/config.toml.tmp && chmod 600 ~/$REMOTE_DIR/config.toml.tmp && mv ~/$REMOTE_DIR/config.toml.tmp ~/$REMOTE_DIR/config.toml"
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
$SCP -q "$BIN" "$HOST:~/$REMOTE_DIR/promptflow-sync.new"
remote "chmod +x ~/$REMOTE_DIR/promptflow-sync.new"

# The NEW binary reads the LIVE config before it replaces anything: 0 all good, 1 it would
# not start (the deploy stops here, the running hub untouched), 2 it starts but a status
# setting is refused (every status listener dropped for a refused port, that one for a
# refused address — said, not fatal). Captured, not left to `set -e`, which would turn the
# 2 into an abort.
say "checking the live config with the new binary"
rc=0
remote "~/$REMOTE_DIR/promptflow-sync.new --check-config" || rc=$?
case "$rc" in
  0) ;;
  2) say "WARNING: a status setting is refused (above) — the hub will sync, without that listener" ;;
  *) remote "rm -f ~/$REMOTE_DIR/promptflow-sync.new"
     echo "the new binary would not start on the mini's config (exit $rc) — nothing replaced"; exit 1 ;;
esac
# Keep the binary being replaced as .prev (see the header) — unless the new one is the very
# same bytes, when nothing is replaced and .prev is left as it was.
remote_bash <<'EOF'
set -e
cd ~/PromptFlow-Sync
if [ -f promptflow-sync ] && cmp -s promptflow-sync promptflow-sync.new; then
  rm -f promptflow-sync.new
  echo "    the new binary is byte-identical to the running one: nothing replaced, promptflow-sync.prev kept"
else
  if [ -f promptflow-sync ]; then
    cp -p promptflow-sync promptflow-sync.prev
    if grep -a -q -- '--check-config' promptflow-sync.prev; then
      echo "    kept the replaced binary as promptflow-sync.prev"
    else
      echo "    kept the replaced binary as promptflow-sync.prev — a PRE-5.3 binary (August's): see --rollback"
    fi
  fi
  mv -f promptflow-sync.new promptflow-sync
fi
EOF

if [ "$INSTALL" = 1 ]; then
  say "bootstrapping the LaunchAgents"
  remote_bash "$LABEL" "$BACKUP_LABEL" <<'EOF'
set -e
UID_=$(id -u)
launchctl bootout "gui/$UID_/$1" 2>/dev/null || true
launchctl bootout "gui/$UID_/$2" 2>/dev/null || true
launchctl bootstrap "gui/$UID_" ~/Library/LaunchAgents/"$1".plist
launchctl bootstrap "gui/$UID_" ~/Library/LaunchAgents/"$2".plist
EOF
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
  remote_bash "$LABEL" <<'EOF'
launchctl kickstart -k "gui/$(id -u)/$1"
EOF
fi

sleep 2
remote_status
