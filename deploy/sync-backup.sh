#!/bin/bash
# Nightly backup of the sync hub's database, run at 03:30 by
# com.ryandiv.promptflow-sync-backup.
#
# `VACUUM INTO`, never a raw file copy: the database runs in WAL mode, so `cp` of the
# .sqlite alone captures a torn image missing everything still in the -wal file.
# VACUUM INTO takes a read transaction and writes a consistent, already-compacted copy
# while the hub keeps serving.
#
# `$HOME`, never `~`, inside the quoted SQL: launchd's cwd is `/` and SQLite does not
# expand tildes — a `~` here writes a file literally named `~` in the root directory.
#
# RESTORING one of these backups (there is no script for it; do it by hand, in order):
#   1. stop the agent:   launchctl bootout gui/$UID/com.ryandiv.promptflow-sync
#   2. move ~/PromptFlow-Sync/sync.sqlite* aside (keep them), copy the chosen
#      backups/sync-<date>.sqlite to ~/PromptFlow-Sync/sync.sqlite
#   3. MANDATORY: ~/PromptFlow-Sync/promptflow-sync --mark-restored
#      It gives the restored database a restore generation it has never had (never just
#      "+1": restoring the same backup twice must not hand out the first restore's
#      generation again). A restored log reuses sequence numbers, so without it a device
#      whose cursor the restored log can still serve pulls on as if nothing happened and
#      never re-offers what the restore lost. With it, every device sees the new generation
#      on its next answer, merges the snapshot and re-offers its whole world (nodes and
#      templates). It prints the new generation and exits 0; it exits 1 — creating
#      nothing — when step 2 left no database there (it never mints a fresh hub, which
#      every device would read as a reset), or when the config does not load.
#   4. start the agent:  launchctl bootstrap gui/$UID ~/Library/LaunchAgents/com.ryandiv.promptflow-sync.plist
# A RESET (a fresh database) needs no step 3: it has a new identity, and every device
# stops until it seeds or joins again.
set -euo pipefail

DIR="$HOME/PromptFlow-Sync"
DB="$DIR/sync.sqlite"
BACKUPS="$DIR/backups"
KEEP=14

if [ ! -f "$DB" ]; then
  echo "$(date -u +%FT%TZ) no database at $DB — nothing to back up"
  exit 0
fi

mkdir -p "$BACKUPS"
OUT="$BACKUPS/sync-$(date +%F).sqlite"
rm -f "$OUT"
sqlite3 "$DB" "VACUUM INTO '$OUT'"
echo "$(date -u +%FT%TZ) wrote $OUT ($(du -h "$OUT" | cut -f1))"

# Prune to the last $KEEP dated backups. Names sort lexicographically because the date
# is ISO — no `ls -t` (whose output cannot be parsed safely) and no `find -delete`
# sweeping anything outside this directory.
cd "$BACKUPS"
COUNT=$(ls -1 sync-*.sqlite 2>/dev/null | wc -l | tr -d ' ')
if [ "$COUNT" -gt "$KEEP" ]; then
  ls -1 sync-*.sqlite | head -n "$((COUNT - KEEP))" | while read -r old; do
    echo "$(date -u +%FT%TZ) pruning $old"
    rm -f -- "$old"
  done
fi

# Log-size floor, in case the newsyslog rule was never installed (it needs one sudo, in
# the same session as the cloudflared install). launchd never rotates StandardOutPath
# itself, and an unbounded log on shared hardware is somebody else's outage.
for LOG in /opt/homebrew/var/log/promptflow-sync.log /opt/homebrew/var/log/promptflow-sync-backup.log; do
  if [ -f "$LOG" ] && [ "$(stat -f%z "$LOG")" -gt 10485760 ]; then
    # COPY-truncate, never move: the running process holds an open fd at an offset, and
    # renaming the file would leave it writing to an unlinked inode forever.
    cp "$LOG" "$LOG.1"
    : > "$LOG"
    echo "$(date -u +%FT%TZ) rotated $LOG (>10MB)"
  fi
done
