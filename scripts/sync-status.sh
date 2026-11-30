#!/bin/bash
# How is a sync hub doing?
#
#   scripts/sync-status.sh                    # ATTENDED: the production hub, both halves
#   scripts/sync-status.sh --raw              # …its /v1/health, unformatted
#   scripts/sync-status.sh --stats URL        # the status surface at URL only (safe anywhere)
#   scripts/sync-status.sh --stats-raw URL    # …unformatted: {"health":…,"stats":…}
#   scripts/sync-status.sh --probe-wait       # ATTENDED, deploy day: one held /v1/wait through the tunnel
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
#
# The status surface's Phase 14 lines (hub 0.3.0, live updates): `live` (the held waits and
# how they ended), `delivery` (how long after a push committed an online device's pull handed
# it over), `process` (the hub's own CPU and memory), and the devices' WAIT (holding a wait
# now) and REQ (pulls/pushes/waits since the hub started) columns. A hub before 0.3.0 serves
# none of them: each line then says so, and the columns read `-`.
#
# `--probe-wait` (the tunnel half, attended, design-p14 §4.5 step 4b — deploy day, after the
# hub and before any app): GET /v1/health for its latestSeq N, then ONE
# GET /v1/wait?since=N&device=pf-probe&wait=50, printing the status and the hold as curl saw
# it: from the moment the request went out (`time_pretransfer`, after the name lookup and the
# TCP and TLS handshakes to the edge) to the answer's first byte (`time_starttransfer`) — the
# hub's hold, which it times from the request's arrival, plus about one round trip. The time
# before the request went out is printed beside it and judged by nothing: a slow DNS answer or
# TLS handshake is not the route holding the answer back. Expect `200 changed:false` at
# 50.0 ± 0.5 s (exit 0). A `changed:true` sooner means a device
# pushed meanwhile: run it again. A 401 / 403 means the Access application does not cover
# /v1/wait; a 524, or a cut before 50 s, means the edge does not pass a held response — both
# are a roll back (or a fix) BEFORE any app moves (exit 1). It writes nothing on the hub (a
# wait never touches `devices`; the `pf-probe` entry in its in-memory request counts is gone
# at the next restart). PF_PROBE_WAIT_SECS (whole seconds, 1–50; default 50) shortens the
# hold — for the tests, which run it against a LOCAL hub only.
set -euo pipefail

PROD_URL="https://pf-sync.ryan-div.com"
PROD_STATUS_URL="http://100.71.221.96:9274"
URL="${PF_SYNC_URL:-$PROD_URL}"
if [ "$URL" = "$PROD_URL" ]; then
  STATUS_URL="${PF_SYNC_STATUS_URL:-$PROD_STATUS_URL}"
else
  STATUS_URL="${PF_SYNC_STATUS_URL:-}"   # another hub: never the mini's by default
fi

usage() { sed -n '4,8p' "$0" >&2; exit 2; }
case "${1:-}" in
  ""|--raw|--probe-wait) [ $# -le 1 ] || usage ;;
  --stats|--stats-raw) [ $# = 2 ] || usage ;;
  *) echo "sync-status.sh: unknown argument '$1' — nothing was read or contacted" >&2; usage ;;
esac
PROBE_SECS="${PF_PROBE_WAIT_SECS:-50}"
case "$PROBE_SECS" in
  [1-9]|[1-4][0-9]|50) ;;
  *) echo "sync-status.sh: PF_PROBE_WAIT_SECS must be whole seconds, 1–50 (not '$PROBE_SECS') — nothing was read or contacted" >&2; exit 2 ;;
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
    # A number with exactly n decimals (jq writes 9.0 as 9).
    def fix(n): (pow(10; n) | round) as $p | (. * $p | round) as $t
      | "\($t / $p | floor)" + (if n > 0 then "." + ($t % $p | tostring | ("0" * (n - length)) + .) else "" end);
    def mb: if . == null then "-" else "\(. / 1048576 | fix(1)) MB" end;
    def cpu: if . == null then "-" else "\(. / 1000 | fix(1)) s" end;
    # A latency in ms, as the eye reads it: 4 ms, 0.24 s, 7.3 s.
    def secs: if . < 100 then "\(.) ms" elif . < 1000 then "\(. / 1000 | fix(2)) s" else "\(. / 1000 | fix(1)) s" end;
    def spread(n; m; p): if n > 0 then "median \(m | secs), p99 \(p | secs)" else "median -, p99 -" end;
    def absent(what): "\(what) not on this hub (live updates need hub 0.3.0)";
    "database       \(.database.live_nodes) live nodes, \(.database.tombstones) tombstones, \(.database.templates) templates, \(.database.bytes / 1048576 * 100 | floor / 100) MB",
    "activity       \(.totals.syncs_today) syncs today · \(.totals.syncs_14d) in 14 days · \(.totals.conflicts_14d) conflicts · last sync \(when(.last_sync_at))",
    "  syncs/day    \([.days[].syncs] | map(tostring) | join(" "))   (\(.days[0].date) → \(.days[-1].date))",
    "  conflicts    \([.days[].conflicts] | map(tostring) | join(" "))",
    "requests       \(.requests.count) since \(when(.requests.since)): \(.requests.pushes) pushes, \(.requests.pulls) pulls, median \(.requests.median_ms) ms, p99 \(.requests.p99_ms) ms, \(.requests.errors_5xx) 5xx, \(.requests.auth_refused) refused, \(.requests.live_connections) live",
    (if (.live | type) == "object" then .live
       | "live           \(.waits) waits: \(.woken) woken, \(.immediate) at once, \(.timed_out) quiet, \(.superseded) superseded, \(.abandoned) gone, \(.refused) refused · held \(.held_now) now, \(.held_peak) peak · wake \(spread(.woken; .wake_median_ms; .wake_p99_ms)) · holds up to \(.wait_max_s) s"
     else absent("live          ") end),
    (if (.delivery | type) == "object" then .delivery
       | "delivery       \(.batches) batches to online devices: \(spread(.batches; .median_ms; .p99_ms)) · after a wake: \(.woken_batches), \(spread(.woken_batches; .woken_median_ms; .woken_p99_ms))"
         + (if .clamped > 0 then " · \(.clamped) clamped (a clock step)" else "" end)
     else absent("delivery      ") end),
    (if (.process | type) == "object" then .process
       | "process        cpu \(.cpu_user_ms | cpu) user + \(.cpu_system_ms | cpu) system since start · resident \(.rss_bytes | mb) (peak \(.rss_peak_bytes | mb)) · footprint \(.footprint_bytes | mb) · \(.open_fds // "-") open files"
     else absent("process       ") end),
    "integrity      \(.integrity.orphan_repairs) orphan repairs, \(.integrity.refused_clock_skew) refused for clock skew, \(.integrity.refused_invalid) refused as invalid",
    "devices:"'
  {
    printf 'LABEL\tMODEL\tAPP\tFS\tLAST-PUSH\tLAST-PULL\tBEHIND\tQUEUED\tHELD\tWAIT\tREQ\n'
    printf '%s' "$stats" | jq -r '
      def when(t): if t then (t | fromdateiso8601 | strflocaltime("%m-%d %H:%M")) else "never" end;
      def cell(v): if v == "" then "-" else v end;
      .devices[] | [cell(.label), cell(.model), cell(.app_version), (.field_set|tostring),
                    when(.last_push_at), when(.last_pull_at), (.behind|tostring),
                    (.queued|tostring), (.held_deletes|tostring),
                    (if .waiting == true then "yes" else "-" end),
                    (if .req_pulls == null then "-" else "\(.req_pulls)/\(.req_pushes)/\(.req_waits)" end)] | @tsv'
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

# ---- --probe-wait: one held /v1/wait through the tunnel (deploy day, attended) ------------
probe_wait() {
  need_jq
  local hresp hcode hbody seq out last code total pre first t sent body changed
  hresp=$(curl -s -w '\n%{http_code}' -m 20 "${access[@]+"${access[@]}"}" \
    -H "Authorization: Bearer $BEARER" "$URL/v1/health" || true)
  hcode=$(printf '%s' "$hresp" | tail -n1)
  hbody=$(printf '%s' "$hresp" | sed '$d')
  if [ "$hcode" != 200 ]; then
    echo "probe-wait     /v1/health answered $hcode — the tunnel half itself is not healthy: run scripts/sync-status.sh first"
    exit 1
  fi
  seq=$(printf '%s' "$hbody" | jq -r '.latestSeq')
  if [ "$(printf '%s' "$hbody" | jq -r '.liveWait // "none"')" = none ]; then
    echo "probe-wait     /v1/health names no liveWait: this hub predates live updates (0.3.0)"
  fi
  echo "probe-wait     GET $URL/v1/wait?since=$seq&device=pf-probe&wait=$PROBE_SECS — expect 200 changed:false after $PROBE_SECS.0 ± 0.5 s"
  out=$(curl -s -w '\n%{http_code} %{time_total} %{time_pretransfer} %{time_starttransfer}' -m $((PROBE_SECS + 15)) \
    "${access[@]+"${access[@]}"}" \
    -H "Authorization: Bearer $BEARER" "$URL/v1/wait?since=$seq&device=pf-probe&wait=$PROBE_SECS" || true)
  last=$(printf '%s' "$out" | tail -n1)
  read -r code total pre first <<<"$last"
  # The hold: from the request's send to the answer's first byte; with no answer at all (a cut,
  # or nothing reachable), from the send to the end. Never the handshake before the send.
  t=$(awk -v tot="${total:-0}" -v pre="${pre:-0}" -v first="${first:-0}" \
    'BEGIN { end = (first > 0) ? first : tot; h = end - pre; if (h < 0) h = 0; printf "%.3f", h }')
  sent=$(awk -v pre="${pre:-0}" 'BEGIN { printf "%.1f", pre }')
  body=$(printf '%s' "$out" | sed '$d')
  changed=$(printf '%s' "$body" | jq -r 'if type == "object" and has("changed") then (.changed | tostring) else "-" end' 2>/dev/null || echo -)
  [ -n "$changed" ] || changed=-
  printf 'probe-wait     %s changed:%s after %.1f s (the request went out %s s after curl started: name lookup, TCP, TLS)\n' \
    "$code" "$changed" "$t" "$sent"
  within() { awk -v t="$t" -v s="$PROBE_SECS" 'BEGIN { d = t - s; if (d < 0) d = -d; exit !(d <= 0.5) }'; }
  early() { awk -v t="$t" -v s="$PROBE_SECS" 'BEGIN { exit !(t < s - 0.5) }'; }
  case "$code" in
    200)
      if [ "$changed" = false ] && within; then
        echo "probe-wait     ok — the route, Access over /v1/wait and the edge passed a held answer whole"
        exit 0
      elif [ "$changed" = true ]; then
        echo "probe-wait     inconclusive — a device pushed meanwhile (changed:true): run it again"
      elif early; then
        echo "probe-wait     inconclusive — answered quiet before its hold ended (another pf-probe wait superseded it?): run it again"
      else
        echo "probe-wait     answered after its hold — something on the way held the answer back"
      fi ;;
    401|403)
      echo "probe-wait     $code — the Access application does not cover /v1/wait (or the bearer is wrong). A path-scoped"
      echo "               application leaves every wait without an assertion, and live sits Paused on every device:"
      echo "               fix its path, or roll back, BEFORE any app is updated" ;;
    404)
      echo "probe-wait     404 — this hub has no /v1/wait: it predates live updates (hub 0.3.0)" ;;
    524)
      echo "probe-wait     524 — the edge cut the held request: Cloudflare does not pass a held response. Roll back" ;;
    503)
      echo "probe-wait     503 — the hub refused the wait: $(printf '%s' "$body" | jq -r '.error // "no reason given"' 2>/dev/null || echo 'no reason given')" ;;
    000)
      if early; then
        echo "probe-wait     cut before its hold ended — the edge does not pass a held response. Roll back"
      else
        echo "probe-wait     no answer at all — is $URL reachable?"
      fi ;;
    *)
      echo "probe-wait     unexpected $code:"
      printf '%s\n' "$body" ;;
  esac
  exit 1
}
if [ "${1:-}" = "--probe-wait" ]; then
  probe_wait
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
    "identity       hubId \(.hubId // "NONE — a pre-identity database: reset it"), restoreGen \(.restoreGen // 0), fieldSet \(.fieldSet // "?"), liveWait \(.liveWait // "none")",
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
