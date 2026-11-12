#!/bin/bash
# How is a sync hub doing?
#
#   scripts/sync-status.sh                    # ATTENDED: the production hub, both halves
#   scripts/sync-status.sh --raw              # …its /v1/health, unformatted
#   scripts/sync-status.sh --stats URL        # the status surface at URL only (safe anywhere)
#   scripts/sync-status.sh --stats-raw URL    # …unformatted: {"health":…,"stats":…}
#
# With no argument it asks the PRODUCTION hub THROUGH the tunnel — so a green answer proves
# the whole chain (DNS, Cloudflare edge, Access, the tunnel connector, the LaunchAgent, the
# database) — with this Mac's login-Keychain credentials, then its tokenless status surface
# (Phase 5.3) over the tailnet at $PF_SYNC_STATUS_URL (default http://100.71.221.96:9274 —
# the mini's — but ONLY when the tunnel half is the production hub; with PF_SYNC_URL pointed
# elsewhere there is no default, and without PF_SYNC_STATUS_URL the status half is skipped,
# never read from the mini under another hub's answer). That mode reads production secrets
# and reaches the mini: run it by hand, never from a script, a test or a playground.
#
# Any other argument is refused (exit 2) before anything is read or contacted — a typo like
# `--stat URL` used to fall through to the attended production mode.
#
# `--stats URL` reads ONLY the tokenless status surface at URL (`/health` and `/stats`):
# no Keychain, no tunnel, no bearer. The URL is required — there is deliberately no
# default, so a playground or a test can never fall through to the mini.
#
# Credentials for the tunnel half come from this Mac's login Keychain — never a file:
#   pf-sync-access-client-secret, pf-sync-bearer
# …and ONLY for the production URL. Point PF_SYNC_URL anywhere else and the bearer must
# come from PF_SYNC_BEARER (and the Access pair from PF_SYNC_CLIENT_ID /
# PF_SYNC_CLIENT_SECRET, or none): production secrets are never sent to another host.
set -euo pipefail

PROD_URL="https://pf-sync.ryan-div.com"
PROD_STATUS_URL="http://100.71.221.96:9274"
URL="${PF_SYNC_URL:-$PROD_URL}"
if [ "$URL" = "$PROD_URL" ]; then
  STATUS_URL="${PF_SYNC_STATUS_URL:-$PROD_STATUS_URL}"
else
  STATUS_URL="${PF_SYNC_STATUS_URL:-}"   # another hub: never the mini's by default
fi

usage() { sed -n '4,7p' "$0" >&2; exit 2; }
case "${1:-}" in
  ""|--raw) [ $# -le 1 ] || usage ;;
  --stats|--stats-raw) [ $# = 2 ] || usage ;;
  *) echo "sync-status.sh: unknown argument '$1' — nothing was read or contacted" >&2; usage ;;
esac

need_jq() {
  command -v jq >/dev/null 2>&1 || { echo "this needs jq (brew install jq)" >&2; exit 1; }
}

# ---- The status surface (contract v1): tokenless GETs, formatted -----------------------

# Print the status surface at $1. Returns 0 when /health answered, 1 when it did not.
status_report() {
  local base="${1%/}" health stats
  health=$(curl -s -m 10 -f "$base/health") || return 1
  stats=$(curl -s -m 10 "$base/stats" || true)
  need_jq
  printf '%s' "$health" | jq -r '
    "health         service \(.service), database \(.database)"
      + (if .database_error then " — \(.database_error)" else "" end),
    "apps           \(.apps)"
      + (if .apps == "newer" then " — REDEPLOY THE HUB: "
           + ([.apps_newer[] | "\(.label) \(.app_version) (fieldSet \(.field_set))"] | join(", "))
         else "" end),
    "hub            v\(.version), protocol \(.protocol), fieldSet \(.field_set), up since "
      + (.started_at | fromdateiso8601 | strflocaltime("%Y-%m-%d %H:%M"))'
  if [ -z "$stats" ] || ! printf '%s' "$stats" | jq -e '.stats_version == 1 and (.error | not)' >/dev/null 2>&1; then
    echo "stats          not readable: $(printf '%s' "$stats" | jq -r '.error // "no answer"' 2>/dev/null || echo 'no answer')"
    return 0
  fi
  printf '%s' "$stats" | jq -r '
    def when(t): if t then (t | fromdateiso8601 | strflocaltime("%Y-%m-%d %H:%M")) else "never" end;
    "database       \(.database.live_nodes) live nodes, \(.database.tombstones) tombstones, \(.database.templates) templates, \(.database.bytes / 1048576 * 100 | floor / 100) MB",
    "activity       \(.totals.syncs_today) syncs today · \(.totals.syncs_14d) in 14 days · \(.totals.conflicts_14d) conflicts · last sync \(when(.last_sync_at))",
    "  syncs/day    \([.days[].syncs] | map(tostring) | join(" "))   (\(.days[0].date) → \(.days[-1].date))",
    "  conflicts    \([.days[].conflicts] | map(tostring) | join(" "))",
    "requests       \(.requests.count) since \(when(.requests.since)): \(.requests.pushes) pushes, \(.requests.pulls) pulls, median \(.requests.median_ms) ms, p99 \(.requests.p99_ms) ms, \(.requests.errors_5xx) 5xx, \(.requests.auth_refused) refused, \(.requests.live_connections) live",
    "integrity      \(.integrity.orphan_repairs) orphan repairs, \(.integrity.refused_clock_skew) refused for clock skew, \(.integrity.refused_invalid) refused as invalid",
    "devices:"'
  {
    printf 'LABEL\tMODEL\tAPP\tFS\tLAST-PUSH\tLAST-PULL\tBEHIND\tQUEUED\tHELD\n'
    printf '%s' "$stats" | jq -r '
      def when(t): if t then (t | fromdateiso8601 | strflocaltime("%m-%d %H:%M")) else "never" end;
      def cell(v): if v == "" then "-" else v end;
      .devices[] | [cell(.label), cell(.model), cell(.app_version), (.field_set|tostring),
                    when(.last_push_at), when(.last_pull_at), (.behind|tostring),
                    (.queued|tostring), (.held_deletes|tostring)] | @tsv'
  } | column -t -s "$(printf '\t')" | sed 's/^/  /'
}

case "${1:-}" in
  --stats|--stats-raw)
    [ -n "${2:-}" ] || { echo "usage: $0 $1 URL   (no default: say which hub's status surface)" >&2; exit 2; }
    if [ "$1" = "--stats-raw" ]; then
      h=$(curl -s -m 10 -f "${2%/}/health") || { echo "status surface not answering at $2" >&2; exit 1; }
      s=$(curl -s -m 10 "${2%/}/stats" || echo null)
      printf '{"health":%s,"stats":%s}\n' "$h" "${s:-null}"
      exit 0
    fi
    status_report "$2" || { echo "status surface not answering at $2" >&2; exit 1; }
    exit 0
    ;;
esac

# ---- The tunnel half (attended) -------------------------------------------------------

if [ "$URL" = "$PROD_URL" ]; then
  # Not a secret — the Access service token's public half, pinned server-side as the
  # JWT's common_name.
  CLIENT_ID="${PF_SYNC_CLIENT_ID:-00e0de7f97b61a6ae9ab945972a09298.access}"
  kc() {
    security find-generic-password -s "$1" -w 2>/dev/null || {
      echo "missing Keychain item '$1' on this Mac." >&2
      echo "  add it with: security add-generic-password -U -s $1 -a \"\$USER\" -w" >&2
      exit 1
    }
  }
  SECRET=$(kc pf-sync-access-client-secret)
  BEARER=$(kc pf-sync-bearer)
else
  # Another hub: never the production items.
  BEARER="${PF_SYNC_BEARER:?PF_SYNC_URL is not the production hub, so set PF_SYNC_BEARER (the production Keychain items are never sent elsewhere)}"
  CLIENT_ID="${PF_SYNC_CLIENT_ID:-}"
  SECRET="${PF_SYNC_CLIENT_SECRET:-}"
fi

access=()
if [ -n "$CLIENT_ID" ]; then
  access=(-H "CF-Access-Client-Id: $CLIENT_ID" -H "CF-Access-Client-Secret: $SECRET")
fi
response=$(curl -s -w '\n%{http_code}' -m 20 "${access[@]+"${access[@]}"}" \
  -H "Authorization: Bearer $BEARER" \
  "$URL/v1/health")
code=$(printf '%s' "$response" | tail -n1)
body=$(printf '%s' "$response" | sed '$d')

if [ "${1:-}" = "--raw" ]; then
  printf '%s\n' "$body"
  exit 0
fi

case "$code" in
  200) ;;
  401) echo "401 — the app bearer token is wrong. Access let you in; PromptFlow did not."; exit 1 ;;
  403) echo "403 — Cloudflare Access refused. Check the service-token pair (it expires yearly)."; exit 1 ;;
  502|503) echo "$code — Access passed but no origin answered. The hub is down or the tunnel lost it:"
           echo "  scripts/sync-deploy.sh --status"; exit 1 ;;
  000) echo "no response at all — DNS or network. Is $URL reachable?"; exit 1 ;;
  *)   echo "$code"; printf '%s\n' "$body"; exit 1 ;;
esac

if command -v jq >/dev/null 2>&1; then
  printf '%s' "$body" | jq -r '
    "hub            \(.liveNodes) live nodes, \(.tombstones) tombstones, \(.liveTemplates // 0) templates",
    "identity       hubId \(.hubId // "NONE — a pre-identity database: reset it"), restoreGen \(.restoreGen // 0), fieldSet \(.fieldSet // "?")",
    "oplog          latest seq \(.latestSeq)",
    "uptime         \(.uptime / 3600 | floor)h \((.uptime % 3600) / 60 | floor)m",
    "protocol       v\(.protocolVersion)",
    "",
    "devices:",
    (.perDevice[] |
      "  \(.deviceId)"
      + "  last push "  + (if .lastPushAt  then (.lastPushAt/1000 | strflocaltime("%Y-%m-%d %H:%M")) else "never" end)
      + "  pulled to " + (if .lastPullSeq then (.lastPullSeq|tostring) else "never" end))
  '
else
  printf '%s\n' "$body"
  echo
  echo "(install jq for a readable summary: brew install jq)"
fi

# The status surface — on the tailnet, deployed by Phase 6. Its absence is said, never an
# error: the exit code stays the tunnel's.
echo
if [ -z "$STATUS_URL" ]; then
  echo "status surface: skipped — PF_SYNC_URL is not the production hub, so there is no default"
  echo "  (set PF_SYNC_STATUS_URL to that hub's status surface)"
  exit 0
fi
echo "status surface ($STATUS_URL):"
status_report "$STATUS_URL" | sed 's/^/  /' || echo "  status surface not answering (deployed in Phase 6)"
