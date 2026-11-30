#!/bin/bash
# A DRY RUN of the hub's deploy tooling against a FAKE install — never the mini:
# scripts/sync-deploy.sh (a deploy, a byte-identical re-deploy, --status, --status-bind /
# --status-off / --status-remove, --rollback and its refusals, unknown arguments),
# deploy/set-status-key.sh, deploy/rollback-hub.sh, deploy/hub-status.sh, and
# scripts/sync-status.sh's argument handling. Run by `cargo test --workspace`
# (crates/pf-sync-server/tests/deploy_scripts.rs); by hand:
#
#   scripts/test-sync-deploy.sh HUB_BINARY [WORKDIR]
#
# Everything lives under WORKDIR (default: a fresh directory under target/): a fake HOME
# standing in for the mini's; a fake `ssh` / `scp` that never connect anywhere — they run
# the command locally under zsh (the mini's login shell) with HOME pointed at the fake one;
# a stub `launchctl` whose `kickstart -k` restarts the fake install's binary in the
# background (there is no LaunchAgent) — at once, or, while WORKDIR/slow-start holds a number
# of seconds, that much later, as the mini's launch constraint holds a changed binary back
# (~30 s) — and which refuses anything it does not model; a
# `curl` that refuses every non-loopback URL (and logs it); and `security` / `cargo` / bare
# `ssh` stubs that fail the run if anything reaches for them. The fake hub is HUB_BINARY on a
# loopback sync port chosen here; its status listener, at its default, takes loopback 9274
# on this Mac while the config has no status_port. Nothing reaches the network.
#
# The previous binaries are STAND-INS: "August's" ignores every argument (so a
# `--check-config` would START it — the run fails if it is ever given one) and exits 0 on a
# config holding a status key, exactly as the 2026-08 binary does; a "broken" one exits 0 at
# once; a "5.3+" one forwards everything to HUB_BINARY.
set -uo pipefail

HUB="${1:?usage: test-sync-deploy.sh HUB_BINARY [WORKDIR]}"
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
[ -x "$HUB" ] || { echo "no hub binary at $HUB" >&2; exit 2; }
HUB="$(cd "$(dirname "$HUB")" && pwd)/$(basename "$HUB")"
W="${2:-$REPO/target/test-sync-deploy/run-$$}"
case "$W" in /*) ;; *) W="$PWD/$W" ;; esac
case "$W" in "$HOME/Library"*|*/PromptFlow-Sync|*/PromptFlow-Sync/*) echo "refusing WORKDIR $W" >&2; exit 2 ;; esac
rm -rf "$W"; mkdir -p "$W"
W="$(cd "$W" && pwd -P)"
FAKEHOME="$W/mini-home"
STUBS="$W/stubs"
DIR="$FAKEHOME/PromptFlow-Sync"
mkdir -p "$DIR/backups" "$FAKEHOME/Library/LaunchAgents" "$STUBS"

FAILED=0
ok()   { echo "  ok: $*"; }
fail() { echo "  FAIL: $*"; FAILED=1; }
check() { local what="$1"; shift; if "$@"; then ok "$what"; else fail "$what"; fi; }
stop_hub() {
  local p
  p=$(cat "$W/hub.pid" 2>/dev/null) || return 0
  kill "$p" 2>/dev/null
  for _ in $(seq 1 50); do kill -0 "$p" 2>/dev/null || break; sleep 0.1; done
  rm -f "$W/hub.pid"
}
trap stop_hub EXIT

# ---- ports: loopback, under the ephemeral range, never 9273, 9274 or 9000–9010 -----------
free_port() {
  local p
  while :; do
    p=$((20000 + RANDOM % 28000))
    lsof -nP -iTCP:"$p" -sTCP:LISTEN >/dev/null 2>&1 || { echo "$p"; return; }
  done
}
PORT=$(free_port)
BEARER=$(printf 'test-bearer-%s' "$(openssl rand -hex 24)")

# ---- the stubs -------------------------------------------------------------------------------
cat > "$STUBS/fake-ssh" <<EOF
#!/bin/bash
# FAKE ssh: never connects. Drops the host and runs the command line here, under zsh (the
# mini's login shell), with HOME pointed at the fake mini's and the stubs first on PATH.
echo "ssh \$*" >> "$W/ssh.log"
shift
exec env -i HOME="$FAKEHOME" USER="\${USER:-test}" PATH="$STUBS:/usr/bin:/bin:/usr/sbin:/sbin" \\
  PF_HUB_LOG="$W/hub.log" FAKE_W="$W" /bin/zsh -c "\$*"
EOF
cat > "$STUBS/fake-scp" <<EOF
#!/bin/bash
# FAKE scp: copies into the fake mini's HOME. Never connects.
echo "scp \$*" >> "$W/scp.log"
args=()
for a in "\$@"; do [ "\$a" = -q ] || args+=("\$a"); done
dest="\${args[\${#args[@]}-1]}"
unset 'args[\${#args[@]}-1]'
dest="\${dest#*:}"
dest="\${dest/#\\~/$FAKEHOME}"
exec cp "\${args[@]}" "\$dest"
EOF
cat > "$STUBS/launchctl" <<'EOF'
#!/bin/bash
# STUB launchctl: no LaunchAgent. `kickstart -k` restarts the fake install's binary in the
# background — at once, or, while $FAKE_W/slow-start holds a number of seconds, that much later
# (the mini's launch constraint refusing a changed binary for ~30 s; the process sleeps, then
# execs the binary, so the pid recorded is the hub's); `print` reports it; bootstrap/bootout
# are recorded; anything else refused.
echo "launchctl $*" >> "$FAKE_W/launchctl.log"
pidfile="$FAKE_W/hub.pid"
alive() { [ -f "$pidfile" ] && kill -0 "$(cat "$pidfile")" 2>/dev/null; }
case "${1:-}" in
  print)
    if alive; then printf '\tstate = running\n\tpid = %s\n' "$(cat "$pidfile")"; exit 0; fi
    exit 113 ;;
  kickstart)
    if alive; then
      p=$(cat "$pidfile"); kill "$p"
      for _ in $(seq 1 50); do kill -0 "$p" 2>/dev/null || break; sleep 0.1; done
    fi
    rm -f "$pidfile"
    delay=$(cat "$FAKE_W/slow-start" 2>/dev/null || echo 0)
    if [ "$delay" -gt 0 ]; then
      nohup /bin/bash -c 'sleep "$1"; exec "$2"' slow-start "$delay" "$HOME/PromptFlow-Sync/promptflow-sync" \
        < /dev/null >> "$FAKE_W/hub.log" 2>&1 &
    else
      nohup "$HOME/PromptFlow-Sync/promptflow-sync" < /dev/null >> "$FAKE_W/hub.log" 2>&1 &
    fi
    echo $! > "$pidfile"
    exit 0 ;;
  bootstrap|bootout) exit 0 ;;
  *) echo "launchctl stub: refusing '$*'" >&2; exit 1 ;;
esac
EOF
REAL_CURL=$(command -v curl)
cat > "$STUBS/curl" <<EOF
#!/bin/bash
# STUB curl: loopback only. Any other URL is logged and refused, unsent.
for a in "\$@"; do
  case "\$a" in
    http://127.0.0.1[:/]*|http://localhost[:/]*|http://\[::1\][:/]*) ;;
    http://*|https://*) echo "REFUSED \$a" >> "$W/curl.log"; exit 7 ;;
  esac
done
echo "curl \$*" >> "$W/curl.log"
exec "$REAL_CURL" "\$@"
EOF
for banned in security cargo ssh scp; do
  cat > "$STUBS/$banned" <<EOF
#!/bin/bash
echo "$banned \$*" >> "$W/banned.log"
echo "test-sync-deploy: '$banned' must never run here" >&2
exit 99
EOF
done
chmod +x "$STUBS"/*
# Stand-ins for the previous binary. None of them contains the flag's name, as August's
# binary does not — the probe is a string search of the file.
cat > "$W/august" <<EOF
#!/bin/bash
# STAND-IN for August's hub: no flags at all (whatever it is given, it STARTS), and a config
# with deny_unknown_fields WITHOUT the status keys — either one is refused with exit 0.
echo "args:[\$*]" >> "$W/august-invocations.log"
CFG="\${PF_SYNC_CONFIG:-\$HOME/PromptFlow-Sync/config.toml}"
if grep -Eq '^[[:space:]]*status_(bind|port)[[:space:]]*=' "\$CFG"; then
  echo "config error (\$CFG): unknown field \\\`status_port\\\` — not restarting"
  exit 0
fi
exec "$HUB"
EOF
cat > "$W/broken" <<EOF
#!/bin/bash
# STAND-IN for a previous binary that never comes up: exits 0 at once.
echo "args:[\$*]" >> "$W/broken-invocations.log"
exit 0
EOF
cat > "$W/watching" <<EOF
#!/bin/bash
# STAND-IN for the installed 5.3+ binary that records, each time it is asked to check a
# config, whether the LIVE config already holds the value being checked (it must not: the
# candidate is checked BEFORE it is put in place). Forwards --check-config to the real hub.
grep -c '^status_port = 9005' "\$HOME/PromptFlow-Sync/config.toml" >> "$W/live-during-check.log"
exec "$HUB" "\$@"
EOF
chmod +x "$W/watching"
cat > "$W/modern" <<EOF
#!/bin/bash
# STAND-IN for a 5.3+ previous binary: forwards every argument (--check-config included).
exec "$HUB" "\$@"
EOF
chmod +x "$W/august" "$W/broken" "$W/modern"

# The mini as it stands before Phase 6: August's binary running on a config with NO status keys.
cat > "$DIR/config.toml" <<EOF
# a FAKE mini's config (scripts/test-sync-deploy.sh) — loopback, a throwaway database
port = $PORT
db_path = "~/PromptFlow-Sync/sync.sqlite"
bearer_token = "$BEARER"
require_access = false
access_certs_url = "http://127.0.0.1:9/"
EOF
chmod 600 "$DIR/config.toml"
cp -p "$W/august" "$DIR/promptflow-sync"

export PF_SYNC_HOST="fake-mini.invalid"
export PF_SYNC_SSH="$STUBS/fake-ssh"
export PF_SYNC_SCP="$STUBS/fake-scp"
export PF_SYNC_DEPLOY_BIN="$HUB"
export PATH="$STUBS:/usr/bin:/bin:/usr/sbin:/sbin"
unset PF_SYNC_CONFIG PF_SYNC_URL PF_SYNC_STATUS_URL PF_SYNC_BEARER

RUN=0
deploy() {
  RUN=$((RUN + 1))
  "$REPO/scripts/sync-deploy.sh" "$@" > "$W/last.out" 2>&1
  local rc=$?
  { echo "### sync-deploy.sh $* (exit $rc)"; cat "$W/last.out"; } >> "$W/transcript.log"
  return "$rc"
}
remote_sh() { "$STUBS/fake-ssh" "$PF_SYNC_HOST" "$@"; }
health() { "$REAL_CURL" -s -m 2 -o /dev/null -w '%{http_code}' "http://127.0.0.1:$PORT/v1/health" 2>/dev/null; }
wait_health() {
  for _ in $(seq 1 60); do [ "$(health)" = 401 ] && return 0; sleep 0.25; done
  return 1
}
pid() { cat "$W/hub.pid" 2>/dev/null; }
same() { cmp -s "$1" "$2"; }
has() { grep -q -- "$2" "$1"; }
hasnt() { ! grep -q -- "$2" "$1" 2>/dev/null; }
status_lines() { grep -Ec '^[[:space:]]*status_(bind|port)[[:space:]]*=' "$DIR/config.toml"; }
august_never_given_arguments() { ! grep -v '^args:\[\]$' "$W/august-invocations.log" 2>/dev/null | grep -q .; }

echo "--- the fake mini runs August's binary"
remote_sh "launchctl kickstart -k gui/\$(id -u)/com.ryandiv.promptflow-sync"
check "August's stand-in serves the sync port (401)" wait_health

echo "--- unknown arguments are refused before anything is built, shipped or restarted"
: > "$W/ssh.log"
for bad in --bogus --status-of status --stats; do
  deploy "$bad"; rc=$?
  check "sync-deploy.sh $bad exits 2" [ "$rc" = 2 ]
done
deploy --status extra; check "sync-deploy.sh --status extra exits 2" [ $? = 2 ]
deploy --status-bind; check "sync-deploy.sh --status-bind with no IP exits 2" [ $? = 2 ]
check "…and none of them ran a remote command" [ ! -s "$W/ssh.log" ]

echo "--- the first deploy: August's binary becomes .prev"
P0=$(pid)
deploy; rc=$?
check "the deploy exits 0" [ "$rc" = 0 ]
check "promptflow-sync is the new binary" same "$DIR/promptflow-sync" "$HUB"
check ".prev is August's binary" same "$DIR/promptflow-sync.prev" "$W/august"
check "no .new left behind" [ ! -e "$DIR/promptflow-sync.new" ]
check "the hub was restarted and answers 401" wait_health
check "…as a new process" [ "$(pid)" != "$P0" ]
check "the status report flags .prev as PRE-5.3" has "$W/last.out" "promptflow-sync.prev: .*PRE-5.3"
check "August's binary was never given an argument (no --check-config run of it)" august_never_given_arguments

echo "--- the same build again: nothing replaced, .prev kept"
deploy; rc=$?
check "the re-deploy exits 0" [ "$rc" = 0 ]
check "it says nothing was replaced" has "$W/last.out" "byte-identical to the running one"
check ".prev is STILL August's binary" same "$DIR/promptflow-sync.prev" "$W/august"
wait_health >/dev/null

echo "--- set-status-key.sh checks the CANDIDATE before installing it"
cp -p "$DIR/config.toml" "$W/config.before"
INODE=$(stat -f %i "$DIR/config.toml")
P1=$(pid)
# The installed binary, for this one step, reports what the live config held at the check.
cp -p "$DIR/promptflow-sync" "$W/installed"
cp -p "$W/watching" "$DIR/promptflow-sync.x" && mv "$DIR/promptflow-sync.x" "$DIR/promptflow-sync"
remote_sh "/bin/bash -s -- status_port 9005" < "$REPO/deploy/set-status-key.sh" > "$W/last.out" 2>&1; rc=$?
cp -p "$W/installed" "$DIR/promptflow-sync.x" && mv "$DIR/promptflow-sync.x" "$DIR/promptflow-sync"
check "a refused value (9005) exits 1" [ "$rc" = 1 ]
check "…the check ran, on the candidate: the live config never held the value" [ "$(cat "$W/live-during-check.log" 2>/dev/null)" = 0 ]
check "…the live config is untouched" same "$DIR/config.toml" "$W/config.before"
check "…never even replaced (no rename over it)" [ "$(stat -f %i "$DIR/config.toml")" = "$INODE" ]
check "…no temp file is left" [ -z "$(ls "$DIR" | grep '\.tmp')" ]
check "…and nothing was restarted" [ "$(pid)" = "$P1" ]
remote_sh "/bin/bash -s -- status_bnd x" < "$REPO/deploy/set-status-key.sh" > "$W/last.out" 2>&1
check "a key it does not own is refused (exit 2)" [ $? = 2 ]

echo "--- --status-bind, --status-off, --status-bind again (the off switch undone)"
deploy --status-bind 100.64.0.1; rc=$?
check "--status-bind exits 0" [ "$rc" = 0 ]
check "status_bind is written" has "$DIR/config.toml" 'status_bind = \["127.0.0.1", "100.64.0.1"\]'
check "the config stays 0600" [ "$(stat -f '%Lp' "$DIR/config.toml")" = 600 ]
check "the hub answers after the restart" wait_health
deploy --status-off
check "--status-off writes status_port = 0" has "$DIR/config.toml" '^status_port = 0$'
check "…which the status report says" has "$W/last.out" "status surface OFF"
deploy --status-bind 100.64.0.2; rc=$?
check "--status-bind after --status-off exits 0" [ "$rc" = 0 ]
check "…drops status_port = 0" hasnt "$DIR/config.toml" '^status_port'
check "…says so" has "$W/last.out" "status_port = 0 dropped"
check "…and replaces the bind" has "$DIR/config.toml" 'status_bind = \["127.0.0.1", "100.64.0.2"\]'
check "one status_bind assignment only" [ "$(grep -c '^status_bind' "$DIR/config.toml")" = 1 ]
wait_health >/dev/null

echo "--- --status probes EVERY status address, one at a time, IPv6 in brackets (under zsh)"
SPORT=$(free_port)
remote_sh "/bin/bash -s -- status_port $SPORT" < "$REPO/deploy/set-status-key.sh" > /dev/null 2>&1
# A multi-line array, written by hand the way someone might — the removal must cope.
grep -v '^status_bind' "$DIR/config.toml" > "$W/cfg.new"
printf 'status_bind = [\n  "127.0.0.1",\n  "::1",\n  "100.64.0.3",\n]\n' >> "$W/cfg.new"
cat "$W/cfg.new" > "$DIR/config.toml"
remote_sh "launchctl kickstart -k gui/\$(id -u)/com.ryandiv.promptflow-sync"
wait_health >/dev/null
for _ in $(seq 1 40); do "$REAL_CURL" -s -m 1 -o /dev/null "http://[::1]:$SPORT/health" && break; sleep 0.25; done
deploy --status
check "loopback answers" has "$W/last.out" "http://127.0.0.1:$SPORT/health -> 200"
check "::1 answers, in brackets" has "$W/last.out" "http://\[::1\]:$SPORT/health -> 200"
check "the tailnet address is probed on its own line" has "$W/last.out" "http://100.64.0.3:$SPORT/health -> no answer"
check "…and was asked for (refused by the stub, never sent)" has "$W/curl.log" "REFUSED http://100.64.0.3:$SPORT/health"

echo "--- --status-remove: both keys gone, a multi-line array included"
deploy --status-remove; rc=$?
check "--status-remove exits 0" [ "$rc" = 0 ]
check "no status key remains" [ "$(status_lines)" = 0 ]
check "no stray array line remains" hasnt "$DIR/config.toml" '"::1"'
check "the rest of the config is intact" has "$DIR/config.toml" "^port = $PORT$"
check "the hub answers" wait_health

echo "--- --rollback, the FIRST-deploy case: .prev is August's, the config holds status keys"
deploy --status-bind 100.64.0.1 >/dev/null
remote_sh "/bin/bash -s -- status_port $SPORT" < "$REPO/deploy/set-status-key.sh" > /dev/null 2>&1
cp -p "$DIR/config.toml" "$W/config.before"
wait_health >/dev/null
P2=$(pid)
BIN_INODE=$(stat -f %i "$DIR/promptflow-sync")
deploy --rollback; rc=$?
check "the rollback exits 0" [ "$rc" = 0 ]
check "the binary was swapped by rename, never written over (a new inode)" [ "$(stat -f %i "$DIR/promptflow-sync")" != "$BIN_INODE" ]
check "it said .prev predates --check-config" has "$W/last.out" "predates --check-config"
check "the status keys are removed (August's would exit 0 on either)" [ "$(status_lines)" = 0 ]
check "the config before is kept" same "$(ls "$DIR"/config.toml.bak-rollback-* | head -n 1)" "$W/config.before"
check "the running binary is August's" same "$DIR/promptflow-sync" "$W/august"
check "the binary rolled back is kept for a roll-forward" same "$(ls "$DIR"/promptflow-sync.rolled-back-* | head -n 1)" "$HUB"
check "August's serves the sync port" wait_health
check "…as a new process" [ "$(pid)" != "$P2" ]
check "August's binary was never given an argument" august_never_given_arguments
check "the config stays 0600" [ "$(stat -f '%Lp' "$DIR/config.toml")" = 600 ]

echo "--- --rollback again: .prev is now the running binary — refused, nothing changed"
cp -p "$DIR/config.toml" "$W/config.before"
deploy --rollback; rc=$?
check "refused (exit 1)" [ "$rc" = 1 ]
check "…saying why" has "$W/last.out" "byte for byte"
check "…config untouched" same "$DIR/config.toml" "$W/config.before"

echo "--- a rollback whose previous binary never comes up: binary AND config restored"
rm -f "$DIR"/promptflow-sync.rolled-back-* "$DIR"/config.toml.bak-*
cp -p "$HUB" "$DIR/promptflow-sync.new.tmp" && mv "$DIR/promptflow-sync.new.tmp" "$DIR/promptflow-sync"
cp -p "$W/broken" "$DIR/promptflow-sync.prev"
remote_sh "launchctl kickstart -k gui/\$(id -u)/com.ryandiv.promptflow-sync"
wait_health >/dev/null
remote_sh "/bin/bash -s -- status_bind '\"127.0.0.1\"'" < "$REPO/deploy/set-status-key.sh" > /dev/null 2>&1
wait_health >/dev/null
cp -p "$DIR/config.toml" "$W/config.before"
deploy --rollback; rc=$?
check "the rollback fails (exit 1)" [ "$rc" = 1 ]
check "…saying it restored" has "$W/last.out" "restoring the binary and the config"
check "the new binary is back" same "$DIR/promptflow-sync" "$HUB"
check "the config is back, byte for byte (status keys and all)" same "$DIR/config.toml" "$W/config.before"
check "the hub answers again" wait_health

echo "--- an ordinary rollback: a 5.3+ .prev checks the LIVE config itself; keys stay"
cp -p "$W/modern" "$DIR/promptflow-sync.prev"
cp -p "$DIR/config.toml" "$W/config.before"
deploy --rollback; rc=$?
check "the rollback exits 0" [ "$rc" = 0 ]
check "the config is unchanged (a 5.3+ binary takes the keys)" same "$DIR/config.toml" "$W/config.before"
check "the running binary is the 5.3+ one" same "$DIR/promptflow-sync" "$W/modern"
check "it answers" wait_health

echo "--- a rollback whose previous binary starts 20 s late (the mini's launch constraint): the 90 s window waits"
# The old 15 s window gave up at 15 s, put the new binary back (another change, another refusal)
# and exited 1 (design-p14 D14.18, M14.25).
cp -p "$HUB" "$DIR/promptflow-sync.x" && mv "$DIR/promptflow-sync.x" "$DIR/promptflow-sync"
cp -p "$W/modern" "$DIR/promptflow-sync.prev"
rm -f "$DIR"/promptflow-sync.rolled-back-* "$DIR"/config.toml.bak-*
remote_sh "launchctl kickstart -k gui/\$(id -u)/com.ryandiv.promptflow-sync"
wait_health >/dev/null
cp -p "$DIR/config.toml" "$W/config.before"
echo 20 > "$W/slow-start"
T0=$(date +%s)
deploy --rollback; rc=$?
T1=$(date +%s)
rm -f "$W/slow-start"
check "the slow rollback exits 0 (the 15 s window failed it)" [ "$rc" = 0 ]
check "…having waited out the 20 s start" [ $((T1 - T0)) -ge 20 ]
check "…and said it was done" has "$W/last.out" "done: the hub runs the previous binary"
check "the running binary is the previous one" same "$DIR/promptflow-sync" "$W/modern"
check "the config is unchanged (a 5.3+ binary takes the keys)" same "$DIR/config.toml" "$W/config.before"
check "it answers" wait_health

echo "--- no .prev at all: refused"
rm -f "$DIR/promptflow-sync.prev"
deploy --rollback; rc=$?
check "refused (exit 1)" [ "$rc" = 1 ]
check "…saying there is nothing to roll back to" has "$W/last.out" "nothing to roll back to"

echo "--- a deploy the live config would stop: nothing replaced"
cp -p "$HUB" "$DIR/promptflow-sync.x" && mv "$DIR/promptflow-sync.x" "$DIR/promptflow-sync"
cp -p "$W/modern" "$DIR/promptflow-sync.prev"
cp -p "$DIR/config.toml" "$W/config.good"
echo 'status_bnd = "127.0.0.1"' >> "$DIR/config.toml"
deploy; rc=$?
check "the deploy aborts (exit 1)" [ "$rc" = 1 ]
check "….prev untouched" same "$DIR/promptflow-sync.prev" "$W/modern"
check "…no .new left behind" [ ! -e "$DIR/promptflow-sync.new" ]
cp -p "$W/config.good" "$DIR/config.toml"

echo "--- sync-status.sh: unknown arguments refused; another hub never reads the mini's status"
"$REPO/scripts/sync-status.sh" --stat "http://127.0.0.1:$PORT" > "$W/last.out" 2>&1; rc=$?
check "sync-status.sh --stat exits 2" [ "$rc" = 2 ]
remote_sh "launchctl kickstart -k gui/\$(id -u)/com.ryandiv.promptflow-sync"
wait_health >/dev/null
PF_SYNC_URL="http://127.0.0.1:$PORT" PF_SYNC_BEARER="$BEARER" "$REPO/scripts/sync-status.sh" > "$W/last.out" 2>&1; rc=$?
check "against a local hub it exits 0" [ "$rc" = 0 ]
check "…and skips the status half (no default for another hub)" has "$W/last.out" "status surface: skipped"

echo "--- --install on an empty fake mini"
FAKEHOME2="$W/mini-home-2"
mkdir -p "$FAKEHOME2/Library/LaunchAgents"
sed -e "s|$FAKEHOME|$FAKEHOME2|g" "$STUBS/fake-ssh" > "$STUBS/fake-ssh-2"
sed -e "s|$FAKEHOME|$FAKEHOME2|g" "$STUBS/fake-scp" > "$STUBS/fake-scp-2"
chmod +x "$STUBS/fake-ssh-2" "$STUBS/fake-scp-2"
PF_SYNC_SSH="$STUBS/fake-ssh-2" PF_SYNC_SCP="$STUBS/fake-scp-2" deploy --install; rc=$?
check "the install exits 0" [ "$rc" = 0 ]
check "config.toml is 0600" [ "$(stat -f '%Lp' "$FAKEHOME2/PromptFlow-Sync/config.toml")" = 600 ]
check "…with a generated bearer" hasnt "$FAKEHOME2/PromptFlow-Sync/config.toml" "REPLACE-ME"
check "…and no temp file" [ ! -e "$FAKEHOME2/PromptFlow-Sync/config.toml.tmp" ]
check "the plists carry the fake mini's HOME" has "$FAKEHOME2/Library/LaunchAgents/com.ryandiv.promptflow-sync.plist" "$FAKEHOME2"
check "the agents were bootstrapped (stub)" has "$W/launchctl.log" "bootstrap gui/"

echo "--- the rails held"
check "nothing ran security, cargo, a bare ssh or scp" [ ! -s "$W/banned.log" ]
check "nothing asked for the mini's tailnet address" hasnt "$W/curl.log" "100.71.221.96"
check "every remote command went to the fake host" bash -c "! grep -v '^ssh fake-mini.invalid ' '$W/ssh.log' | grep -q ."

stop_hub
if [ "$FAILED" = 0 ]; then
  echo "DEPLOY TOOLING DRY RUN PASSED ($W)"
  exit 0
fi
echo "DEPLOY TOOLING DRY RUN FAILED — transcripts under $W"
exit 1
