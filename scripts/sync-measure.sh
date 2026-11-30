#!/bin/bash
# The measuring week's kit (Phase 14, design-p14 §4.4): sample a hub's tokenless status surface
# into a JSONL file, as a user LaunchAgent for the week, and summarise the file per day.
#
#   scripts/sync-measure.sh sample  --stats URL --out FILE.jsonl [--every SECS] [--once] [--count N]
#   scripts/sync-measure.sh agent   install --stats URL --out FILE.jsonl | remove
#   scripts/sync-measure.sh summary FILE.jsonl [--baseline-until YYYY-MM-DD]
#
# READ-ONLY and TOKENLESS: it reads `URL/health` and `URL/stats` — the status surface only — and
# never the Keychain, the tunnel or ssh. The URL is required and has no default (as
# `sync-status.sh --stats`), so nothing here can fall through to the mini.
#
# `sample` appends ONE JSON line per sample to --out and writes nothing else:
#   {"t": <epoch s>, "health": {…}, "stats": {…}, "stats_status": <the HTTP status of /stats>}
# or {"t": <epoch s>, "error": "no answer"} when /health gives no JSON answer (a deploy's ~30 s
# without a hub shows as such). `stats` is null when /stats gave no JSON at all. By default it
# samples every --every seconds (≥ 30, default 300) until stopped; --once takes one sample and
# exits (what the LaunchAgent runs); --count N takes N and exits (the playground's check). Any
# other argument, a missing URL, a URL with credentials in it (or anything but
# http(s)://host[:port]), an --every under 30 or an --out whose directory does not exist is
# refused with exit 2 before anything is read. --out may be any such file: the playground's
# check samples into its own temp directory.
#
# `agent install` writes ~/Library/LaunchAgents/com.ryandiv.promptflow-measure.plist — a USER
# agent running this script's `sample --once --stats URL --out FILE` every 300 s (StartInterval;
# RunAtLoad), so a reboot, a logout or a closed terminal does not end the week's record — and
# loads it with `launchctl bootstrap gui/<uid>` (booting out an older copy first). launchd MISSES
# every interval that falls while the Mac sleeps (launchd.plist(5), StartInterval), so a sleeping
# night is a gap in the file: keep the sampling Mac awake across midnight (on AC with the lid
# open), or that night's requests are given to no day (`summary`'s Days rule). It refuses, with
# exit 2 and before writing anything, an --out outside $HOME and a copy of this script outside
# $HOME: the week's file, and the script the agent runs, must outlive a reboot, which empties
# /tmp, $TMPDIR and every scratchpad.
# `agent remove` boots the agent out and deletes the plist; the samples file is kept. Both run
# PF_MEASURE_LAUNCHCTL instead of `launchctl` when it is set (the tests' fake — never the real
# one). Ryan says yes to the agent on deploy day and removes it at the week's end (§4.5).
#
# `summary` reads only FILE, split on "\n" alone (U+2028 is not a line break — a device label may
# hold one), and prints per local day, under these rules (pinned, case by hand-computed case, by
# crates/pf-sync-server/tests/measure_script.rs):
#   - Samples. A line is ANSWERED when /stats answered 200 with its `requests` block; a /stats
#     that answered otherwise (the 503 body) is `stats unavailable`, an `error` line is `no
#     answer`, anything else `unreadable`. Only answered samples give figures.
#   - Segments. A change of `requests.since` (the hub restarted; every counter reset) starts a
#     new segment. Deltas are taken only between CONSECUTIVE ANSWERED samples of ONE segment
#     (an unanswered line between them is skipped: the counters are cumulative, so the totals
#     stay exact). A counter that went DOWN inside a segment is printed as an `error` line and
#     that interval gives no figure — never a negative one. The first answered sample after a
#     restart SEEN in the file (its `since` between that sample and the one before it) is a
#     delta from zero at `since` — every counter, each device's req_* and the process's CPU
#     started there — so the minutes between a restart and the next sample are not lost; CPU
#     there includes the hub's startup. The file's first segment is never taken from zero (the
#     hub may have run for days before sampling began), nor is a `since` outside that interval.
#   - Days. The interval between two consecutive answered samples belongs WHOLLY to the local
#     day of its MIDPOINT (so an interval across midnight goes to the side holding more of it;
#     a midpoint at exactly midnight to the new day). The sampling interval is the median
#     spacing of ALL the file's lines; an interval longer than twice it is a GAP — its deltas
#     count like any other, but its hours print as `gap`, not as coverage. EXCEPT a device's
#     requests in a gap whose two ends fall on DIFFERENT local days (the sampling Mac asleep
#     overnight): no day can be given them — an evening's live use would land on the next,
#     switched-off day — so they print on their own `gap FROM → TO` line under the segments,
#     and every day the gap touches reads `mixed` for each device whose counters moved in it.
#   - Figures per day: samples (by their own time); coverage and gap hours; the hub's CPU % =
#     Σ Δ(cpu_user_ms + cpu_system_ms) ÷ Σ Δwall over the day's intervals; resident and
#     footprint median and max, open files max and `held_peak` max over the day's answered
#     samples — the hub's gauge since its START, so a day after a busy one shows the old peak, and
#     the line says `(since the hub's start)`; requests by kind; waits by outcome; wake, delivery and
#     after-a-wake p50 / p99 from the day's SUMMED BUCKET DELTAS (never the cumulative buckets),
#     each the ceiling of the bucket holding the ⌈p·n⌉-th observation, as the hub reads its own,
#     and every bucket ceiling above 120 000 ms read as the ONE overflow bucket (the hub reports
#     it at the slowest observation so far, which moves between samples), printed `>120000 ms`;
#     and per device (by `id`, its label with control characters escaped) its pulls, pushes and
#     waits, the device-day labelled `mixed` when a cross-midnight gap holds some of its
#     requests, else `live` when its waits grew, `idle` when it made no request at all, and
#     `off` otherwise — so switch-off and switch-on days are told apart from the hub's own
#     counts, with nothing for Ryan to log.
#   - Shapes. A hub before 0.3.0 serves no `live`, `delivery`, `process` or `req_*`: those
#     figures print `-`, never a crash.
#   - --baseline-until DATE: a closing table of the days up to and including DATE against the
#     days after it — the hub's CPU %, memory, delivery p50 / p99 (all and after a wake), and per
#     device its pulls / pushes / waits a day — and, per device over every day, its `off` days
#     against its `live` days, and how many were `mixed`. Per-device means are over the device's
#     `off` and `live` days only, never an idle or a mixed one.
# Exit 0 with a summary, 1 when FILE holds no sample at all, 2 refused or usage.
set -euo pipefail

LABEL=com.ryandiv.promptflow-measure
LAUNCHCTL="${PF_MEASURE_LAUNCHCTL:-launchctl}"

usage() { sed -n '5,7p' "$0" >&2; exit 2; }
refuse() { printf 'sync-measure: %s — nothing was read or written\n' "$*" >&2; exit 2; }

# The status surface's base URL: http(s)://host[:port], no credentials, no path.
check_url() {
  local url="$1" re='^https?://([A-Za-z0-9.-]+|\[[0-9A-Fa-f:.]+\])(:[0-9]{1,5})?/?$'
  [ -n "$url" ] || refuse "--stats URL is required (no default: say which hub's status surface)"
  case "$url" in *@*) refuse "credentials in the URL — the status surface is tokenless" ;; esac
  [[ "$url" =~ $re ]] || refuse "the URL must be http(s)://host[:port] — not '$url'"
}

# An --out whose directory exists, as an absolute path with that directory resolved.
abs_out() {
  local out="$1" dir
  [ -n "$out" ] || refuse "--out FILE is required"
  dir=$(dirname "$out")
  [ -d "$dir" ] || refuse "--out's directory does not exist: $dir"
  [ ! -d "$out" ] || refuse "--out names a directory: $out"
  printf '%s/%s' "$(cd "$dir" && pwd -P)" "$(basename "$out")"
}

# ---- sample ----------------------------------------------------------------------------

# One sample of $STATS appended to $OUT.
take_sample() {
  local t hresp hcode hbody sresp scode sbody sjson
  t=$(date +%s)
  hresp=$(curl -s -m 10 -w '\n%{http_code}' "$STATS/health" 2>/dev/null || true)
  hcode=${hresp##*$'\n'}
  hbody=${hresp%$'\n'*}
  if [ "$hcode" != 200 ] || ! printf '%s' "$hbody" | jq -e 'type == "object"' >/dev/null 2>&1; then
    jq -cn --argjson t "$t" '{t: $t, error: "no answer"}' >>"$OUT"
    return 0
  fi
  sresp=$(curl -s -m 10 -w '\n%{http_code}' "$STATS/stats" 2>/dev/null || true)
  scode=${sresp##*$'\n'}
  sbody=${sresp%$'\n'*}
  [[ "$scode" =~ ^[0-9]{3}$ ]] || scode=000
  sjson=null
  if printf '%s' "$sbody" | jq -e 'type == "object"' >/dev/null 2>&1; then sjson=$sbody; fi
  jq -cn --argjson t "$t" --argjson h "$hbody" --argjson s "$sjson" --argjson c "$((10#$scode))" \
    '{t: $t, health: $h, stats: $s, stats_status: $c}' >>"$OUT"
}

cmd_sample() {
  local url="" out="" every=300 count="" once=0 n=0
  while [ $# -gt 0 ]; do
    case "$1" in
      --stats) [ $# -ge 2 ] || refuse "--stats needs a URL"; url="$2"; shift 2 ;;
      --out) [ $# -ge 2 ] || refuse "--out needs a file"; out="$2"; shift 2 ;;
      --every) [ $# -ge 2 ] || refuse "--every needs seconds"; every="$2"; shift 2 ;;
      --count) [ $# -ge 2 ] || refuse "--count needs a number"; count="$2"; shift 2 ;;
      --once) once=1; shift ;;
      *) refuse "unknown argument '$1'" ;;
    esac
  done
  check_url "$url"
  [[ "$every" =~ ^[0-9]+$ ]] && [ "$every" -ge 30 ] || refuse "--every is whole seconds, at least 30 (not '$every')"
  [ -z "$count" ] || [[ "$count" =~ ^[1-9][0-9]*$ ]] || refuse "--count is a whole number of samples (not '$count')"
  [ "$once" = 0 ] || [ -z "$count" ] || refuse "--once and --count together"
  [ "$once" = 0 ] || count=1
  OUT=$(abs_out "$out")
  STATS="${url%/}"
  command -v jq >/dev/null 2>&1 || { echo "sync-measure: this needs jq" >&2; exit 1; }
  while :; do
    take_sample
    n=$((n + 1))
    if [ -n "$count" ] && [ "$n" -ge "$count" ]; then break; fi
    sleep "$every"
  done
}

# ---- agent -------------------------------------------------------------------------------

xml() { printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g' -e 's/"/\&quot;/g' -e "s/'/\&apos;/g"; }

# Whether $1 (an absolute, resolved path) lies under $HOME (resolved).
under_home() {
  local home
  home=$(cd "$HOME" 2>/dev/null && pwd -P) || return 1
  case "$1" in "$home"/*) return 0 ;; *) return 1 ;; esac
}

cmd_agent() {
  local sub="${1:-}" url="" out="" plist self path uid
  [ $# -ge 1 ] && shift
  uid=$(id -u)
  plist="$HOME/Library/LaunchAgents/$LABEL.plist"
  case "$sub" in
    install)
      while [ $# -gt 0 ]; do
        case "$1" in
          --stats) [ $# -ge 2 ] || refuse "--stats needs a URL"; url="$2"; shift 2 ;;
          --out) [ $# -ge 2 ] || refuse "--out needs a file"; out="$2"; shift 2 ;;
          *) refuse "unknown argument '$1'" ;;
        esac
      done
      check_url "$url"
      out=$(abs_out "$out")
      under_home "$out" || refuse "--out must lie under \$HOME ($HOME): the week's file has to outlive a reboot, which empties /tmp and \$TMPDIR — not $out"
      self="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)/$(basename "${BASH_SOURCE[0]}")"
      under_home "$self" || refuse "this script lies outside \$HOME ($self): the agent runs it all week, so install from a checkout that outlives a reboot"
      command -v jq >/dev/null 2>&1 && command -v curl >/dev/null 2>&1 || { echo "sync-measure: the agent needs jq and curl" >&2; exit 1; }
      # launchd's own PATH has neither Homebrew nor anything else: name the directories of the
      # jq and curl this install found.
      path="$(dirname "$(command -v jq)"):$(dirname "$(command -v curl)"):/usr/bin:/bin:/usr/sbin:/sbin"
      mkdir -p "$HOME/Library/LaunchAgents"
      "$LAUNCHCTL" bootout "gui/$uid/$LABEL" >/dev/null 2>&1 || true
      cat >"$plist.tmp" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/bash</string>
    <string>$(xml "$self")</string>
    <string>sample</string>
    <string>--once</string>
    <string>--stats</string>
    <string>$(xml "$url")</string>
    <string>--out</string>
    <string>$(xml "$out")</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>$(xml "$path")</string>
  </dict>
  <key>StartInterval</key>
  <integer>300</integer>
  <key>RunAtLoad</key>
  <true/>
</dict>
</plist>
EOF
      mv "$plist.tmp" "$plist"
      if ! "$LAUNCHCTL" bootstrap "gui/$uid" "$plist"; then
        rm -f "$plist"
        echo "sync-measure: launchctl refused the agent — nothing is installed" >&2
        exit 1
      fi
      echo "installed $LABEL: every 300 s, $url/stats → $out"
      echo "  check:  launchctl print gui/$uid/$LABEL   and, within a minute:  tail -n 1 '$out'"
      echo "  remove: $self agent remove   (the samples file is kept)"
      ;;
    remove)
      [ $# = 0 ] || refuse "agent remove takes no argument"
      "$LAUNCHCTL" bootout "gui/$uid/$LABEL" >/dev/null 2>&1 || echo "($LABEL was not loaded)"
      rm -f "$plist"
      echo "removed $LABEL (the samples file is kept)"
      ;;
    *) refuse "agent install --stats URL --out FILE.jsonl | agent remove" ;;
  esac
}

# ---- summary -----------------------------------------------------------------------------

cmd_summary() {
  local file="" baseline=""
  while [ $# -gt 0 ]; do
    case "$1" in
      --baseline-until) [ $# -ge 2 ] || refuse "--baseline-until needs a date"; baseline="$2"; shift 2 ;;
      -*) refuse "unknown argument '$1'" ;;
      *) [ -z "$file" ] || refuse "one file only"; file="$1"; shift ;;
    esac
  done
  [ -n "$file" ] || refuse "summary FILE.jsonl [--baseline-until YYYY-MM-DD]"
  [ -f "$file" ] && [ -r "$file" ] || refuse "no readable file at $file"
  [ -z "$baseline" ] || [[ "$baseline" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]] || refuse "--baseline-until is YYYY-MM-DD (not '$baseline')"
  python3 -I - "$file" "$baseline" <<'PY'
# -*- coding: utf-8 -*-
# sync-measure.sh summary — the rules are the script's header; every figure is pinned by
# crates/pf-sync-server/tests/measure_script.rs.
import calendar, json, statistics, sys, time, unicodedata

OVERFLOW_MS = 120000
OVF = OVERFLOW_MS + 1  # the one overflow bucket's key: every ceiling above 120000 ms
REQ = ("count", "pulls", "pushes", "errors_5xx", "auth_refused")
LIVE = ("waits", "woken", "immediate", "timed_out", "superseded", "abandoned", "refused", "closed")
DELIV = ("batches", "woken_batches", "clamped")
DEVREQ = ("req_pulls", "req_pushes", "req_waits")


def isnum(v):
    return isinstance(v, (int, float)) and not isinstance(v, bool)


def num(d, k):
    v = d.get(k) if isinstance(d, dict) else None
    return v if isnum(v) else None


def esc(s):
    out = []
    for c in s if isinstance(s, str) else "":
        cat = unicodedata.category(c)
        if c == "\\":
            out.append("\\\\")
        elif cat[0] == "C" or cat in ("Zl", "Zp"):
            o = ord(c)
            out.append("\\u%04x" % o if o <= 0xFFFF else "\\U%08x" % o)
        else:
            out.append(c)
    return "".join(out) or "-"


def day_of(t):
    return time.strftime("%Y-%m-%d", time.localtime(t))


def hm(t):
    return time.strftime("%Y-%m-%d %H:%M", time.localtime(t))


def since_local(s):
    try:
        return hm(calendar.timegm(time.strptime(s, "%Y-%m-%dT%H:%M:%SZ")))
    except (ValueError, TypeError):
        return esc(str(s))


def buckets(lst):
    """A bucket list as {ceiling: count}, every ceiling above 120000 ms merged into OVF."""
    if not isinstance(lst, list):
        return None
    out = {}
    for pair in lst:
        if not (isinstance(pair, list) and len(pair) == 2 and isnum(pair[0]) and isnum(pair[1])):
            return None
        key = OVF if pair[0] > OVERFLOW_MS else int(pair[0])
        out[key] = out.get(key, 0) + pair[1]
    return out


def bucket_delta(a, b, name, downs):
    d = {}
    for k in set(a) | set(b):
        v = b.get(k, 0) - a.get(k, 0)
        if v < 0:
            downs.append(("%s[%s]" % (name, ">%d" % OVERFLOW_MS if k == OVF else k), a.get(k, 0), b.get(k, 0)))
        elif v:
            d[k] = v
    return d


def add_buckets(into, d):
    for k, v in d.items():
        into[k] = into.get(k, 0) + v


def pct(b, num_, den):
    n = sum(b.values())
    if n == 0:
        return None
    rank = max(1, min(n, -(-num_ * n // den)))
    seen = 0
    for k in sorted(b):
        seen += b[k]
        if seen >= rank:
            return k
    return max(b)


def ms(v):
    if v is None:
        return "-"
    return ">%d ms" % OVERFLOW_MS if v > OVERFLOW_MS else "%d ms" % v


def spread(b):
    return "p50 %s, p99 %s" % (ms(pct(b, 1, 2)), ms(pct(b, 99, 100)))


def mb(v):
    return "%.1f MB" % (v / 1048576.0)


def med_max(vals):
    return "-" if not vals else "median %s, max %s" % (mb(statistics.median(vals)), mb(max(vals)))


def cpu(ms_, wall):
    return "-" if wall <= 0 else "%.2f %%" % (100.0 * ms_ / (wall * 1000.0))


def hours(s):
    return "%.1f h" % (s / 3600.0)


class Day:
    def __init__(self):
        self.samples = self.unavailable = self.noanswer = 0
        self.cover = self.gap = 0.0
        self.cpu_ms = 0
        self.cpu_wall = 0.0
        self.req = dict.fromkeys(REQ, 0)
        self.has_req = False
        self.live = dict.fromkeys(LIVE, 0)
        self.has_live = False
        self.wake = {}
        self.dl = dict.fromkeys(DELIV, 0)
        self.has_deliv = False
        self.deliv = {}
        self.deliv_woken = {}
        self.rss, self.foot, self.fds, self.held_peak = [], [], [], []
        self.dev = {}
        self.mixed = set()  # devices whose requests a cross-midnight gap holds: no label is known

    def mode(self, did):
        if did in self.mixed:
            return "mixed"
        d = self.dev.get(did)
        if d is None:
            return "-"
        if d["req_waits"] > 0:
            return "live"
        if d["req_pulls"] + d["req_pushes"] == 0:
            return "idle"
        return "off"


def zero_like(sb):
    """A sample of zeros shaped like `sb`: the counters of a hub that has just started at
    `requests.since` (every counter, each device's req_* and the process's CPU start at 0)."""
    z = {"requests": dict(dict.fromkeys(REQ, 0), since=sb["requests"]["since"]), "devices": []}
    if isinstance(sb.get("process"), dict):
        z["process"] = {"cpu_user_ms": 0, "cpu_system_ms": 0}
    if isinstance(sb.get("live"), dict):
        z["live"] = dict(dict.fromkeys(LIVE, 0), wake_buckets=[])
    if isinstance(sb.get("delivery"), dict):
        z["delivery"] = dict(dict.fromkeys(DELIV, 0), buckets=[], woken_buckets=[])
    return z


def days_touched(t0, t1):
    """Every local day from t0's to t1's, both included."""
    out, t = set(), t0
    while t < t1:
        out.add(day_of(t))
        t += 3600
    out.add(day_of(t1))
    return out


def main(path, baseline):
    with open(path, "rb") as f:
        text = f.read().decode("utf-8", errors="replace")
    samples, unreadable = [], 0
    # "\n" only: str.splitlines() would also break a line at a U+2028 inside a device label.
    for raw in text.split("\n"):
        if raw.strip(" \t\r") == "":
            continue
        try:
            o = json.loads(raw)
        except ValueError:
            unreadable += 1
            continue
        if not isinstance(o, dict) or not isnum(o.get("t")):
            unreadable += 1
            continue
        if "error" in o:
            kind = "noanswer"
        else:
            st = o.get("stats")
            req = st.get("requests") if isinstance(st, dict) else None
            ok = o.get("stats_status") == 200 and isinstance(req, dict) and isinstance(req.get("since"), str)
            kind = "ok" if ok else "unavailable"
        samples.append({"t": o["t"], "kind": kind, "o": o})
    if not samples:
        sys.stderr.write("sync-measure: no sample in %s (%d unreadable lines)\n" % (path, unreadable))
        return 1

    days = {}
    labels, order = {}, []

    def day(d):
        if d not in days:
            days[d] = Day()
        return days[d]

    oks = [s for s in samples if s["kind"] == "ok"]
    times = [s["t"] for s in samples]
    diffs = [b - a for a, b in zip(times, times[1:]) if b > a]
    spacing = statistics.median(diffs) if diffs else None

    for s in samples:
        d = day(day_of(s["t"]))
        d.samples += 1
        if s["kind"] == "unavailable":
            d.unavailable += 1
        elif s["kind"] == "noanswer":
            d.noanswer += 1
        if s["kind"] != "ok":
            continue
        st = s["o"]["stats"]
        p = st.get("process")
        for key, into in (("rss_bytes", d.rss), ("footprint_bytes", d.foot), ("open_fds", d.fds)):
            v = num(p, key)
            if v is not None:
                into.append(v)
        v = num(st.get("live"), "held_peak")
        if v is not None:
            d.held_peak.append(v)
        for dev in st.get("devices") or []:
            if isinstance(dev, dict) and isinstance(dev.get("id"), str):
                if dev["id"] not in labels:
                    order.append(dev["id"])
                labels[dev["id"]] = dev.get("label")

    # Segments: a change of requests.since is a restart.
    segments = []
    for s in oks:
        since = s["o"]["stats"]["requests"]["since"]
        if not segments or segments[-1]["since"] != since:
            h = s["o"].get("health")
            ver = h.get("version") if isinstance(h, dict) else None
            segments.append({"since": since, "version": ver, "n": 0, "first": s["t"], "last": s["t"]})
        segments[-1]["n"] += 1
        segments[-1]["last"] = s["t"]

    errors = []
    held = []  # the cross-midnight gaps whose per-device requests no day is given
    for a, b in zip(oks, oks[1:]):
        dt = b["t"] - a["t"]
        if dt <= 0:
            errors.append("%s: a sample's time went backwards (%s after %s) — that interval is left out" % (hm(b["t"]), b["t"], a["t"]))
            continue
        d = day(day_of(a["t"] + dt / 2.0))
        if spacing is not None and dt > 2 * spacing:
            d.gap += dt
        else:
            d.cover += dt
        sa, sb = a["o"]["stats"], b["o"]["stats"]
        start = a["t"]
        if sa["requests"]["since"] != sb["requests"]["since"]:
            # A restart seen inside the file: every counter of the new hub started at 0 at its
            # `since`, so b's own counters ARE the delta from then — the "head" interval
            # [since, b]. Not when `since` cannot be read, or falls outside [a, b] (a restart the
            # file did not see, or clocks that disagree): then nothing, as before. Its wall is
            # not added to coverage or gap again ([a, b] already was).
            try:
                ts = calendar.timegm(time.strptime(sb["requests"]["since"], "%Y-%m-%dT%H:%M:%SZ"))
            except (ValueError, TypeError, OverflowError):
                continue
            if not (a["t"] <= ts <= b["t"]):
                continue
            sa, start = zero_like(sb), ts
            dt = b["t"] - ts
            d = day(day_of(ts + dt / 2.0))
        # A GAP whose ends fall on different local days: the hub's own figures still go to its
        # midpoint's day, but a device's requests in it cannot be given to either day — the
        # evening's live use and the morning's switched-off use would land on one — so they are
        # held apart and the days it touches read `mixed` for each device that moved in it.
        cross = spacing is not None and dt > 2 * spacing and day_of(start) != day_of(b["t"])
        downs, delta = [], {}

        def diff(name, va, vb):
            if va is None or vb is None:
                return None
            if vb < va:
                downs.append((name, va, vb))
                return None
            return vb - va

        req = {k: diff("requests." + k, num(sa["requests"], k), num(sb["requests"], k)) for k in REQ}
        pa, pb = sa.get("process"), sb.get("process")
        ca = [num(pa, "cpu_user_ms"), num(pa, "cpu_system_ms")]
        cb = [num(pb, "cpu_user_ms"), num(pb, "cpu_system_ms")]
        cpu_d = diff("process.cpu_ms", sum(ca), sum(cb)) if None not in ca + cb else None
        live = wake = None
        if isinstance(sa.get("live"), dict) and isinstance(sb.get("live"), dict):
            live = {k: diff("live." + k, num(sa["live"], k), num(sb["live"], k)) for k in LIVE}
            wa, wb = buckets(sa["live"].get("wake_buckets")), buckets(sb["live"].get("wake_buckets"))
            if wa is not None and wb is not None:
                d2 = []
                wake = bucket_delta(wa, wb, "live.wake_buckets", d2)
                downs.extend(d2)
        deliv = dbk = dwk = None
        if isinstance(sa.get("delivery"), dict) and isinstance(sb.get("delivery"), dict):
            deliv = {k: diff("delivery." + k, num(sa["delivery"], k), num(sb["delivery"], k)) for k in DELIV}
            for key, slot in (("buckets", "dbk"), ("woken_buckets", "dwk")):
                ba, bb = buckets(sa["delivery"].get(key)), buckets(sb["delivery"].get(key))
                if ba is not None and bb is not None:
                    d2 = []
                    got = bucket_delta(ba, bb, "delivery." + key, d2)
                    downs.extend(d2)
                    if slot == "dbk":
                        dbk = got
                    else:
                        dwk = got
        before = {}
        for dev in sa.get("devices") or []:
            if isinstance(dev, dict) and isinstance(dev.get("id"), str):
                before[dev["id"]] = dev
        devs = {}
        for dev in sb.get("devices") or []:
            if not (isinstance(dev, dict) and isinstance(dev.get("id"), str)):
                continue
            vb = [num(dev, k) for k in DEVREQ]
            if None in vb:
                continue  # a hub before 0.3.0 counts no requests per device
            prev = before.get(dev["id"])
            va = [num(prev, k) for k in DEVREQ] if prev is not None else [0, 0, 0]
            if None in va:
                va = [0, 0, 0]
            devs[dev["id"]] = {k: diff("devices[%s].%s" % (esc(dev.get("label")), k), x, y) for k, x, y in zip(DEVREQ, va, vb)}
        if downs:
            errors.append("%s: %s inside one segment — that interval is left out" % (
                hm(b["t"]), "; ".join("%s went down (%s → %s)" % x for x in downs)))
            continue
        if None not in req.values():
            d.has_req = True
            for k in REQ:
                d.req[k] += req[k]
        if cpu_d is not None and dt > 0:
            d.cpu_ms += cpu_d
            d.cpu_wall += dt
        if live is not None and None not in live.values():
            d.has_live = True
            for k in LIVE:
                d.live[k] += live[k]
            add_buckets(d.wake, wake or {})
        if deliv is not None and None not in deliv.values():
            d.has_deliv = True
            for k in DELIV:
                d.dl[k] += deliv[k]
            add_buckets(d.deliv, dbk or {})
            add_buckets(d.deliv_woken, dwk or {})
        moved = {did: r for did, r in devs.items() if cross and any(r[k] for k in DEVREQ)}
        if moved:
            held.append((start, b["t"], moved))
        for did, r in devs.items():
            if did in moved:
                continue
            acc = d.dev.setdefault(did, dict.fromkeys(DEVREQ, 0))
            for k in DEVREQ:
                acc[k] += r[k]
    for t0, t1, moved in held:
        for date in days_touched(t0, t1):
            if date in days:
                days[date].mixed.update(moved)

    def who(did):
        return "%s [%s]" % (esc(labels.get(did)), esc(did[:8]))

    n_ok = len(oks)
    n_un = sum(1 for s in samples if s["kind"] == "unavailable")
    n_na = sum(1 for s in samples if s["kind"] == "noanswer")
    print("sync-measure summary of %s" % path)
    print("lines          %d: %d answered, %d stats unavailable, %d no answer, %d unreadable · %d segment%s (%d hub restart%s) · median spacing %s" % (
        len(samples) + unreadable, n_ok, n_un, n_na, unreadable, len(segments), "" if len(segments) == 1 else "s",
        max(0, len(segments) - 1), "" if len(segments) == 2 else "s",
        "-" if spacing is None else "%g s" % spacing))
    for i, g in enumerate(segments, 1):
        print("segment        %d: hub %s up since %s · %d answered samples, %s → %s" % (
            i, esc(str(g["version"])) if g["version"] is not None else "?", since_local(g["since"]), g["n"], hm(g["first"]), hm(g["last"])))
    for t0, t1, moved in held:
        print("gap            %s → %s (%s): these requests are given to no day, and the days it touches read `mixed`" % (hm(t0), hm(t1), hours(t1 - t0)))
        for did in order:
            if did in moved:
                r = moved[did]
                print("  device       %s: %d pulls, %d pushes, %d waits" % (who(did), r["req_pulls"], r["req_pushes"], r["req_waits"]))
    for e in errors:
        print("error          %s" % e)

    for date in sorted(days):
        d = days[date]
        print()
        print("day %s" % date)
        extra = []
        if d.unavailable or d.noanswer:
            extra.append(" (%d stats unavailable, %d no answer)" % (d.unavailable, d.noanswer))
        print("  samples      %d%s · coverage %s%s" % (d.samples, "".join(extra), hours(d.cover), " · gap %s" % hours(d.gap) if d.gap > 0 else ""))
        print("  hub          cpu %s · resident %s · footprint %s · open files %s" % (
            cpu(d.cpu_ms, d.cpu_wall), med_max(d.rss), med_max(d.foot), "-" if not d.fds else "max %d" % max(d.fds)))
        if d.has_req:
            r = d.req
            print("  requests     %d: %d pulls, %d pushes, %d 5xx, %d refused" % (r["count"], r["pulls"], r["pushes"], r["errors_5xx"], r["auth_refused"]))
        else:
            print("  requests     -")
        if d.has_live:
            v = d.live
            print("  waits        %d: %d woken, %d at once, %d quiet, %d superseded, %d gone, %d refused, %d closed · held peak %s (since the hub's start)" % (
                v["waits"], v["woken"], v["immediate"], v["timed_out"], v["superseded"], v["abandoned"], v["refused"], v["closed"],
                "-" if not d.held_peak else max(d.held_peak)))
            print("  wake         %s" % spread(d.wake))
        else:
            print("  waits        -")
            print("  wake         -")
        if d.has_deliv:
            print("  delivery     %d batches: %s · after a wake %d: %s%s" % (
                d.dl["batches"], spread(d.deliv), d.dl["woken_batches"], spread(d.deliv_woken),
                " · %d clamped" % d.dl["clamped"] if d.dl["clamped"] else ""))
        else:
            print("  delivery     -")
        for did in order:
            r = d.dev.get(did)
            if r is None and did in d.mixed:
                r = dict.fromkeys(DEVREQ, 0)
            if r is None:
                print("  device       %s -" % who(did))
            else:
                print("  device       %s %s: %d pulls, %d pushes, %d waits" % (who(did), d.mode(did), r["req_pulls"], r["req_pushes"], r["req_waits"]))

    def per_day(did, dates, modes):
        used = [days[x].dev[did] for x in dates if days[x].mode(did) in modes]
        if not used:
            return "-", 0
        n = len(used)
        return "%.1f pulls, %.1f pushes, %.1f waits a day" % (
            sum(u["req_pulls"] for u in used) / float(n), sum(u["req_pushes"] for u in used) / float(n),
            sum(u["req_waits"] for u in used) / float(n)), n

    def plural(n):
        return "%d day%s" % (n, "" if n == 1 else "s")

    if baseline:
        periods = (("baseline", [x for x in sorted(days) if x <= baseline]), ("after", [x for x in sorted(days) if x > baseline]))
        print()
        print("baseline       the days through %s (%s) against the days after (%s)" % (baseline, plural(len(periods[0][1])), plural(len(periods[1][1]))))
        rows = {"cpu": [], "resident": [], "footprint": [], "delivery": [], "woken": []}
        for name, dates in periods:
            ds = [days[x] for x in dates]
            rows["cpu"].append("%s %s" % (name, cpu(sum(x.cpu_ms for x in ds), sum(x.cpu_wall for x in ds))))
            rows["resident"].append("%s %s" % (name, med_max([v for x in ds for v in x.rss])))
            rows["footprint"].append("%s %s" % (name, med_max([v for x in ds for v in x.foot])))
            dv, dw = {}, {}
            for x in ds:
                add_buckets(dv, x.deliv)
                add_buckets(dw, x.deliv_woken)
            have = any(x.has_deliv for x in ds)
            rows["delivery"].append("%s %s" % (name, "%d batches: %s" % (sum(dv.values()), spread(dv)) if have else "-"))
            rows["woken"].append("%s %s" % (name, "%d batches: %s" % (sum(dw.values()), spread(dw)) if have else "-"))
        print("  cpu          %s" % " · ".join(rows["cpu"]))
        print("  resident     %s" % " · ".join(rows["resident"]))
        print("  footprint    %s" % " · ".join(rows["footprint"]))
        print("  delivery     %s" % " · ".join(rows["delivery"]))
        print("  after a wake %s" % " · ".join(rows["woken"]))
        for did in order:
            parts = []
            for name, dates in periods:
                txt, n = per_day(did, dates, ("off", "live"))
                parts.append("%s %s (%s)" % (name, txt, plural(n)))
            print("  device       %s %s" % (who(did), " · ".join(parts)))
        print()
        print("off and live   per device, every day (idle and mixed days left out)")
        for did in order:
            parts = []
            for mode in ("off", "live"):
                txt, n = per_day(did, sorted(days), (mode,))
                parts.append("%s %s: %s" % (mode, plural(n), txt))
            n_mixed = sum(1 for x in days if days[x].mode(did) == "mixed")
            if n_mixed:
                parts.append("mixed %s" % plural(n_mixed))
            print("  device       %s %s" % (who(did), " · ".join(parts)))
    return 0


sys.exit(main(sys.argv[1], sys.argv[2]))
PY
}

# ---- dispatch ------------------------------------------------------------------------------

[ $# -ge 1 ] || usage
cmd="$1"; shift
case "$cmd" in
  sample) cmd_sample "$@" ;;
  agent) cmd_agent "$@" ;;
  summary) cmd_summary "$@" ;;
  *) refuse "unknown command '$cmd' (sample, agent or summary)" ;;
esac
