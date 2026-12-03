#!/bin/bash
# The Phase 15 check, UNATTENDED: the iPhone Duo in the SIMULATOR (design-p15 §3) — the app built
# with the iOS 27.1+ SDK, its launch on the scene lifecycle, and the page on the outer display clear
# of its right-hand status column — on an iPhone Duo simulator device the check CREATES for itself,
# on the iOS 27.3 runtime, and deletes. Started at step 15.1 with its first three groups; 15.2–15.5
# add theirs (see SEAMS below). Driven by DARWIN NOTIFICATIONS (`notifyutil -p
# com.ryandiv.promptflow-mobile.spike.<cmd>`, the debug harness's command channel), the pose driver
# (scripts/sim-duo-pose.sh: XCUIHinge from a UI test attached to the running app) and FINGERS
# (simkeys with SIMKEYS_SCREEN_ID, the display a finger lands on); read back from the native
# `[pf-kb]` / `[pf-shell]` traces, the app's whole unified log, the spike recorder's records (`safe`,
# `pointerdown`, …), the harness's `dom` dump (its `phone` section), time-limited screenshots of each
# display and the throwaway store (sqlite3 -readonly). Never Ryan's store, keychain, hub or devices;
# no network at all (the store is never paired).
#
#   PF_SIM_APP=<a DEBUG simulator .app from `scripts/ios-x27.sh --sim`, built at the commit under test> \
#     [PF_SIM_SHA=…] scripts/sim-duo-check.sh
#
#   PF_SIM_SHA         the commit the app was built from (transcript; default: the sdk-proof.txt
#                      ios-x27.sh writes beside the app, else "unknown")
#   PF_X27_DEVELOPER_DIR  the Xcode 27 every xcrun of this check uses (default
#                      /Applications/Xcode-beta.app/Contents/Developer; `xcode-select` is never touched)
#   PF_P15_SELFTEST    summary:<dir> — the check's REAL gating-file reader and summary over synthetic
#                      evidence in <dir> (its `gating.json`, `groups/*.json` and an optional `BODY_DONE`),
#                      with no simulator, app or repo file touched; prints the run's exit code and exits
#                      with it through the same EXIT trap. src/spike/duoCheck.test.ts pins its cases.
#   PF_SIM_UDID        is REFUSED (exit 2): this check never takes a device, it makes its own.
#
# Exit 0 the body ran to its end (BODY_DONE) and every GATING group passed; 1 a gating group FAILED or
# did not run (a gating group with no file is `not run`, a FAIL), a group's verdict disagreeing with its
# own steps, or the body did not run to its end (with `"gating": []` too); 2 INCONCLUSIVE — the harness
# could not trust its device, its pose or its staging, or a gating group judged nothing — or a refusal
# (a rail, a gating file missing, unreadable, not schema 1 or naming no group, no single iOS 27.3
# runtime): never green, never retried inside a run. FAIL beats INCONCLUSIVE. Each step prints `ok:`,
# `FAILED:`, `INCONCLUSIVE:` or `(record)`; a group that does not gate prints `(record)` in the summary.
#
# THE RUNNER (the Phase 13 check's, design-p13 §8.2): each group writes `groups/<nn>-<name>.json` —
# {name, verdict, reason, steps: [{name, status}], helpers: [{cmd, status}]} — the moment it ends; its
# verdict comes from its COUNTED steps (a `record` step never counts): any FAILED → FAIL, else any
# INCONCLUSIVE → INCONCLUSIVE, else an `ok` → pass, else INCONCLUSIVE ("judged nothing"). A group
# writes its measurement to the evidence BEFORE it judges, and judges each clause as a step of its own:
# a FAILED clause does not stop the next; a clause that needs an earlier one is INCONCLUSIVE "not
# reached". No group's verdict gates another's. summary.txt and the exit code are built ONLY from the
# group files, the gating file and BODY_DONE.
#
# Groups, in this order (the numbers are names): sdk (00, on the host, before anything is installed),
# launch (01), safe-outer (02) — step 15.1's — then step 15.2's layout by width (design-p15 D15.2–D15.5):
# open-wide (03), turned-tall (04), close-layout (05); then the summary. docs/mobile/phase15-gating.json
# lists the ones that gate (vitest pins it against the lists below).
# TAPS (15.2): each group that taps calibrates on the display its pose lit (`calibrate_on outer|inner`):
# with the spike panel folded (the isolation's `fold`) and `stage-calibrate`'s `.spk-cal` over the page,
# five finger taps at fixed ratios of that panel's native portrait frame — four solve an AFFINE map from
# ratios to page px by least squares (x and y each from both ratios: the inner display's wide layout
# maps them rotated, page = (951·(1−ry), 669·rx)), the fifth is held out — and the map is used only
# when its RMS residual is at most 1 pt and the held-out tap lands within 2 pt of its prediction (else
# INCONCLUSIVE). `unstage` ends the calibration and scrolls the outline to its top, so it never runs
# between a staging and the pose move the staging is for (close-layout stages the open sidebar, then
# closes the phone).
# THE POSE: a fresh Duo boots CLOSED (the outer display lit, the inner dark); every group that judges
# a pose first puts the device in it with `pose` (sim-duo-pose.sh: the path rules, then the lit display
# confirmed from the screen) — a pose the driver cannot confirm is that group's INCONCLUSIVE.
# ISOLATION: every group that drives the running app (safe-outer …) starts with `viewport-restore`,
# then `reset`, `blur`, `pane-close`, `unpin-members`, `font-reset`, `unstage`, `fold` and `safe`, and a
# dump that must show no sheet, no menu, no soft keyboard, the drawer closed and the default font —
# else that group is INCONCLUSIVE, the dump named. sdk judges files on the host; launch's isolation is
# its own fresh start.
#
# SEAMS for steps 15.2–15.5 (design-p15 §3). Each adds its groups in five places: a name in ALL_GROUPS
# (run order), its number in num_of and GROUP_KEYS (src/spike/duoCheck.test.ts pins both lists), a
# `g_<name>` function among the groups, its place in `body`'s run_device line, and its name in
# docs/mobile/phase15-gating.json once it gates. Planned (names provisional): 15.2 open-wide,
# turned-tall, close-layout (built; the layout by width; taps on screens 1 and 3); 15.3 close-state,
# keyboard-inner (nothing lost across a fold); 15.4 book, laptop, camera (the fold from the host);
# 15.5 shots on the host, --save-shots, and --commit-pages (docs/mobile/phase15/duo-pages.sim.json, keyed
# by device AND pose — never Phase 13's phone-pages.sim.json). Every pose goes through `pose`, every
# finger through `sk_on <outer|inner>` (simkeys' SIMKEYS_SCREEN_ID; the ratios are of THAT panel's
# native portrait frame), every screenshot through `shot` (--display, time-limited: some of the Duo's
# ports hang a screenshot); the `safe` record gives each pose's page (`page_of`).
#
# Rails, as the Phase 13 check's: refuses any *ALLOW_REMOTE_SYNC (judged on grep's own status over the
# variables' NAMES) and PF_SIM_UDID; unsets every inherited SIMCTL_CHILD_*; refuses while Simulator.app
# or Device Hub runs, and never opens either; refuses an app that is not com.ryandiv.promptflow-mobile,
# and a release build (the debug-only `[pf-shell] main menu configured` line must appear); refuses an
# Xcode older than 27.1 and unless EXACTLY ONE installed runtime is iOS-27-3 (an identifier can name
# two, as iOS-26-4 does); its OWN device ("PF Duo check <ts>", iPhone Duo on iOS 27.3), created, booted,
# its appearance pinned light and iOS's slide-to-type card suppressed, and shut down and deleted in the
# clean-up, on a failure too; never another device ("SPARC Fleet QA Duo", "SPARC Fleet QA 27", "SPARC
# DS QA Duo", the plain "iPhone Duo", "PF P15 Duo spike" — listed below), and any id matching a physical
# device's prefix is refused; a throwaway store leaf p15-<ts>.sqlite launched with PROMPTFLOW_STORE,
# PROMPTFLOW_SPIKE=1 and PROMPTFLOW_DEMO_SEED=1. FAILED lines and the evidence path go to the transcript
# on fd 3. Every log reader splits on "\n" only. A helper's own exit status counts: a judge (python)
# that fails is its group's FAIL; a simkeys, simctl, notifyutil or pose-driver failure is its
# INCONCLUSIVE.
#
# Evidence: target/sim-duo-check/<ts>/ — transcript.log, evidence.txt, judgement.txt (every step of
# every group), summary.txt, groups/, probes.json, duo-pages.sim.json (this run's measured pages — not
# committed before 15.5), poses.jsonl and pose/ (the pose driver's JSON, marks and logs), spike.jsonl,
# app-log.txt ([pf-kb] / [pf-shell] / [pf-input] lines), app-log-all.txt (the app's whole unified log),
# the dumps the isolation named, and the full-size shots.
set -euo pipefail

# The groups (design-p15 §3), in run order.
ALL_GROUPS=(sdk launch safe-outer open-wide turned-tall close-layout)
num_of() {
  case "$1" in
    sdk) echo 00 ;; launch) echo 01 ;; safe-outer) echo 02 ;; open-wide) echo 03 ;; turned-tall) echo 04 ;; close-layout) echo 05 ;; *) echo 99 ;;
  esac
}
# The groups' files in run order (the summary reads them in this order).
GROUP_KEYS="00-sdk 01-launch 02-safe-outer 03-open-wide 04-turned-tall 05-close-layout"

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BUNDLE=com.ryandiv.promptflow-mobile
SELFTEST="${PF_P15_SELFTEST:-}"
GATING_FILE="$REPO/docs/mobile/phase15-gating.json"
NOTIFY_PREFIX=com.ryandiv.promptflow-mobile.spike.
# The command channel's size, pinned in keyboard_model.rs (`spike_notify_is_exactly_the_harness_list`)
# and read as this literal by the Phase 12 and Phase 13 checks too: a step that adds a command bumps
# all four.
NOTIFY_COUNT=41
DUO_TYPE=com.apple.CoreSimulator.SimDeviceType.iPhone-Duo
DUO_RT=com.apple.CoreSimulator.SimRuntime.iOS-27-3
# The SDK the app must be built with: the iOS 27.1 SDK adapts natively to the Duo (an older one runs
# letterboxed in compatibility mode).
SDK_MIN_MAJOR=27
SDK_MIN_MINOR=1
# Devices this check never touches (other work's, design-p15 §4): SPARC Fleet QA Duo, the plain
# iPhone Duo, SPARC Fleet QA 27, SPARC DS QA Duo, PF P15 Duo spike.
NEVER_TOUCH="38B41761-9A75-426C-89A4-F1BE55485D75 23B49885-DB5B-42AD-9B17-F732DE40DB77 4541E768-0889-420B-8C30-AEF34239D434 068A129C-A994-4F89-AE3C-E35F920BDFD3 C72CD914-769D-4F06-AB1F-7036BFEBE1C6"
export DEVELOPER_DIR="${PF_X27_DEVELOPER_DIR:-/Applications/Xcode-beta.app/Contents/Developer}"
for arg in "$@"; do
  case "$arg" in
    *) printf 'sim-duo-check: unknown argument %s\n' "$arg" >&2; exit 2 ;;
  esac
done

die() { printf 'sim-duo-check: %s\n' "$*" >&2; exit 2; }
# at_least VERSION — whether a dotted version is 27.1 or later.
at_least() {
  local maj min
  maj=${1%%.*}; min=${1#*.}; [ "$min" != "$1" ] || min=0; min=${min%%.*}
  [[ "$maj" =~ ^[0-9]+$ ]] && [[ "$min" =~ ^[0-9]+$ ]] || return 1
  [ "$maj" -gt "$SDK_MIN_MAJOR" ] || { [ "$maj" -eq "$SDK_MIN_MAJOR" ] && [ "$min" -ge "$SDK_MIN_MINOR" ]; }
}

# ---- rails (judged before anything starts; each refusal exits 2 and names its rail) ----------
if grep -q 'ALLOW_REMOTE_SYNC$' < <(compgen -e); then die "an ALLOW_REMOTE_SYNC variable is set — this check reaches no hub at all"; fi
[ -z "${PF_SIM_UDID+x}" ] || die "PF_SIM_UDID is set — this check never takes a device: it creates its own (design-p15 §3)"
for v in $(env | sed -n 's/^\(SIMCTL_CHILD_[A-Za-z0-9_]*\)=.*/\1/p'); do unset "$v"; done
command -v jq >/dev/null || die "this needs jq"
command -v python3 >/dev/null || die "this needs python3"

# read_gating FILE — the gating list ({"schema": 1, "gating": [...]}, each name a group) into GATING; a
# file missing, unreadable, not schema 1, or naming a group that does not exist is a refusal — never
# read as [], which would turn every gate off.
read_gating() {
  local f=$1 schema g list
  [ -f "$f" ] || die "no gating file $f"
  schema=$(jq -r '.schema' "$f" 2>/dev/null) || die "$f is not readable JSON"
  [ "$schema" = 1 ] || die "$f: schema 1 expected (it says $schema)"
  jq -e '.gating | type == "array"' "$f" >/dev/null 2>&1 || die "$f: .gating is not a list"
  list=$(jq -r '.gating | join(" ")' "$f" 2>/dev/null) || die "$f: .gating is not a list of names"
  GATING=()
  [ -z "$list" ] || read -r -a GATING <<<"$list"
  for g in "${GATING[@]+"${GATING[@]}"}"; do
    case " ${ALL_GROUPS[*]} " in *" $g "*) ;; *) die "$f names $g, which is no group" ;; esac
  done
}

RT_BUILD=""
X_BUILD=""
if [ -n "$SELFTEST" ]; then
  [[ "$SELFTEST" =~ ^summary:/.+$ ]] || die "PF_P15_SELFTEST is summary:<absolute dir>"
  [ -d "${SELFTEST#summary:}" ] || die "PF_P15_SELFTEST=summary: names no directory"
  read_gating "${SELFTEST#summary:}/gating.json"
  APP=""
  SHA=unknown
else
  APP="${PF_SIM_APP:?set PF_SIM_APP to a debug simulator build from scripts/ios-x27.sh --sim}"
  read_gating "$GATING_FILE"
  if pgrep -x Simulator >/dev/null; then die "Simulator.app is running — quit it first (the check drives the simulator headlessly)"; fi
  if pgrep -f '/DeviceHub\.app/Contents/MacOS/' >/dev/null; then die "Device Hub is running — quit it first"; fi
  for t in sqlite3 swiftc plutil xcodegen; do command -v "$t" >/dev/null || die "this needs $t"; done
  [ -d "$APP" ] || die "no app at $APP"
  [ "$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$APP/Info.plist")" = "$BUNDLE" ] || die "$APP is not $BUNDLE"
  [ -x "$DEVELOPER_DIR/usr/bin/xcodebuild" ] || die "no Xcode at $DEVELOPER_DIR (PF_X27_DEVELOPER_DIR)"
  XV=$("$DEVELOPER_DIR/usr/bin/xcodebuild" -version 2>/dev/null) || die "$DEVELOPER_DIR's xcodebuild -version failed"
  X_VERSION=$(printf '%s\n' "$XV" | sed -n 's/^Xcode \([0-9][0-9.]*\).*/\1/p' | head -1)
  X_BUILD=$(printf '%s\n' "$XV" | sed -n 's/^Build version \(.*\)$/\1/p' | head -1)
  at_least "${X_VERSION:-0}" || die "$DEVELOPER_DIR is Xcode ${X_VERSION:-?}: the iPhone Duo simulator needs Xcode 27.1 or later"
  xcrun simctl list devicetypes -j | jq -e --arg t "$DUO_TYPE" '[.devicetypes[] | select(.identifier == $t)] | length == 1' >/dev/null || die "no iPhone Duo device type"
  RTS=$(xcrun simctl list runtimes -j | jq -c --arg r "$DUO_RT" '[.runtimes[] | select(.identifier == $r)]')
  [ "$(jq length <<<"$RTS")" = 1 ] || die "$(jq length <<<"$RTS") installed runtimes are $DUO_RT ($(jq -c 'map(.buildversion)' <<<"$RTS")) — exactly one expected, or the device's runtime is ambiguous"
  [ "$(jq -r '.[0].isAvailable' <<<"$RTS")" = true ] || die "the $DUO_RT runtime is not available"
  RT_BUILD=$(jq -r '.[0].buildversion' <<<"$RTS")
  SHA="${PF_SIM_SHA:-}"
  if [ -z "$SHA" ] && [ -f "$APP/../sdk-proof.txt" ]; then SHA=$(sed -n 's/.* from \([^ ]*\) with .*/\1/p' "$APP/../sdk-proof.txt" | head -1); fi
  SHA=${SHA:-unknown}
fi

TS=$(date +%Y%m%d-%H%M%S)
BASE=$(mktemp -d "${TMPDIR:-/tmp}/pf-p15-check.XXXXXX")
BASE=$(cd "$BASE" && pwd -P)
EV="$REPO/target/sim-duo-check/$TS"
[ -z "$SELFTEST" ] || EV="$BASE/ev"
mkdir -p "$EV/groups"
SIMKEYS="$BASE/pf-simkeys"
H="$BASE/h.py"
LOGPID=""
LOGALLPID=""
U=""
DEVNAME=""
DATA=""
STORE=""
LEAF="p15-$TS.sqlite"
: >"$EV/evidence.txt"
: >"$EV/summary.txt"
: >"$EV/judgement.txt"
: >"$BASE/devices"
LOG="$EV/app-log.txt"
: >"$LOG"

exec 3>&2

cleanup() {
  local code=$?
  set +e
  # Only the body's own end (BODY_DONE) gives 0 or 2; any other way out is 1 — the harness aborting,
  # never INCONCLUSIVE — but a signal's 143 / 130 stays.
  if [ ! -f "$EV/BODY_DONE" ] && [ "$code" != 143 ] && [ "$code" != 130 ] && [ "$code" != 1 ]; then
    echo "FAILED: the body did not run to its end (exit $code)" >&3
    code=1
  fi
  [ -n "$LOGPID" ] && kill "$LOGPID" 2>/dev/null
  [ -n "$LOGALLPID" ] && kill "$LOGALLPID" 2>/dev/null
  local d name
  while read -r d name; do
    [ -n "$d" ] || continue
    case "$d" in 4ACFB26F*|4CE17E70*|00008*) continue ;; esac
    case " $NEVER_TOUCH " in *" $d "*) continue ;; esac
    freset_all "$d"
    xcrun simctl terminate "$d" "$BUNDLE" >/dev/null 2>&1
    xcrun simctl uninstall "$d" "$BUNDLE" >/dev/null 2>&1
    # The device is this run's own: its name says so; another one is never touched.
    if xcrun simctl list devices | grep -qF "$name ($d)"; then
      xcrun simctl shutdown "$d" >/dev/null 2>&1
      xcrun simctl delete "$d" >/dev/null 2>&1 && echo "device: $name ($d) deleted" >>"$EV/evidence.txt"
    fi
  done <"$BASE/devices"
  echo "evidence: $EV" >&3
  sleep 0.5
  [ -f "$BASE/transcript.log" ] && cp "$BASE/transcript.log" "$EV/transcript.log"
  rm -rf "${BASE:?}"
  exit "$code"
}
trap cleanup EXIT

# ---- the helper (python for the JSON and the summary) --------------------------------------------
cat >"$H" <<'PY'
# -*- coding: utf-8 -*-
# The Duo check's helper (scripts/sim-duo-check.sh writes it out as h.py): the JSON reads and the
# runner's summary — the Phase 13 check's own (its derive / group-file / summary unchanged). Every log
# reader splits on "\n" only (JSON.stringify leaves U+2028 raw; Phase 3's lesson), and opens its file
# with newline="", so a bare "\r" never splits a line either.
import json, math, os, re, sys
cmd = sys.argv[1]

def lines(path, since):
    try:
        with open(path, encoding="utf-8", errors="replace", newline="") as f:
            out = f.read().split("\n")
    except FileNotFoundError:
        return []
    if out and out[-1] == "":
        out.pop()
    return out[since:]

def records(path, since):
    for l in lines(path, since):
        try:
            yield json.loads(l)
        except ValueError:
            pass

CHROME = re.compile(r"\[pf-shell\] chrome left=(\S+) top_overlap=(\S+) raw=(\[[^\]]*\])")

# The verdict a group's counted steps give: a `record` step never counts; any FAILED → FAIL; else any
# INCONCLUSIVE → INCONCLUSIVE; else at least one ok → pass; else INCONCLUSIVE ("judged nothing").
def derive(steps):
    st = [s.get("status") for s in steps if s.get("status") != "record"]
    if "FAILED" in st:
        return "FAIL"
    if "INCONCLUSIVE" in st:
        return "INCONCLUSIVE"
    if "ok" in st:
        return "pass"
    return "INCONCLUSIVE"

def read_jsonl(path):
    out = []
    for l in lines(path, 0):
        try:
            out.append(json.loads(l))
        except ValueError:
            out.append({"name": "an unreadable step line", "status": "FAILED"})
    return out

if cmd == "count":                     # count PATH
    print(len(lines(sys.argv[2], 0)))
elif cmd == "first-since":             # first-since PATH N TYPE [KEY VALUE]
    for r in records(sys.argv[2], int(sys.argv[3])):
        if r.get("type") == sys.argv[4] and (len(sys.argv) < 7 or str(r.get(sys.argv[5])) == sys.argv[6]):
            print(json.dumps(r)); sys.exit(0)
    sys.exit(1)
elif cmd == "last-since":              # last-since PATH N TYPE
    rs = [r for r in records(sys.argv[2], int(sys.argv[3])) if r.get("type") == sys.argv[4]]
    if not rs:
        sys.exit(1)
    print(json.dumps(rs[-1]))
elif cmd == "staged":                  # staged PATH N CMD → the first `staged` record of CMD after N
    for r in records(sys.argv[2], int(sys.argv[3])):
        if r.get("type") == "staged" and r.get("cmd") == sys.argv[4]:
            print(json.dumps(r)); sys.exit(0)
    sys.exit(1)
elif cmd == "dump-settle":             # dump-settle PATH N → the `kb-settle` a dump wrote after N
    for r in records(sys.argv[2], int(sys.argv[3])):
        if r.get("type") == "kb-settle" and r.get("from") == "dump":
            print(json.dumps(r)); sys.exit(0)
    sys.exit(1)
elif cmd == "kb-since":                # kb-since PATH N PHASE|any [soft]
    soft = len(sys.argv) > 5 and sys.argv[5] == "soft"
    for r in records(sys.argv[2], int(sys.argv[3])):
        if r.get("type") == "kb" and sys.argv[4] in ("any", r.get("phase")) and (not soft or r.get("soft")):
            print(json.dumps(r)); sys.exit(0)
    sys.exit(1)
elif cmd == "touch-down":              # touch-down PATH N → the first touch pointerdown after N
    for r in records(sys.argv[2], int(sys.argv[3])):
        if r.get("type") == "pointerdown" and r.get("pointerType") == "touch":
            print(json.dumps(r)); sys.exit(0)
    sys.exit(1)
elif cmd == "chrome-lines":            # chrome-lines LOG → every [pf-shell] chrome trace
    out = []
    for l in lines(sys.argv[2], 0):
        for m in CHROME.finditer(l):
            out.append({"left": m.group(1), "top_overlap": m.group(2), "raw": m.group(3)})
    print(json.dumps(out))
elif cmd == "affine":                  # affine JSON → the tap map from screen ratios to page px, its RMS residual and the held-out error
    # 15.2's per-pose calibration: four taps solve x = a·rx + b·ry + c and y = d·rx + e·ry + f by least
    # squares (three unknowns per axis, four equations each, so the residual is not zero by
    # construction) — an affine map, because the inner display's wide layout maps the panel's ratios
    # ROTATED (page = (951·(1−ry), 669·rx)) — and a fifth, held out, is compared with its prediction.
    d = json.loads(sys.argv[2])
    fit, held = d["fit"], d["held"]
    def solve(axis):
        # The normal equations (MᵀM)p = Mᵀv for rows [rx, ry, 1], solved by Gaussian elimination.
        rows = [[t["rx"], t["ry"], 1.0] for t in fit]
        v = [t[axis] for t in fit]
        A = [[sum(r[i] * r[j] for r in rows) for j in range(3)] + [sum(r[i] * vv for r, vv in zip(rows, v))] for i in range(3)]
        for c in range(3):
            piv = max(range(c, 3), key=lambda k: abs(A[k][c]))
            if abs(A[piv][c]) < 1e-9:
                raise SystemExit(1)
            A[c], A[piv] = A[piv], A[c]
            for k in range(3):
                if k != c:
                    f = A[k][c] / A[c][c]
                    A[k] = [a - f * b for a, b in zip(A[k], A[c])]
        return [A[i][3] / A[i][i] for i in range(3)]
    mx, my = solve("x"), solve("y")
    at = lambda t: (mx[0] * t["rx"] + mx[1] * t["ry"] + mx[2], my[0] * t["rx"] + my[1] * t["ry"] + my[2])
    res = [math.hypot(at(t)[0] - t["x"], at(t)[1] - t["y"]) ** 2 for t in fit]
    rms = math.sqrt(sum(res) / len(res))
    hx, hy = at(held)
    print(json.dumps({"x": [round(c, 3) for c in mx], "y": [round(c, 3) for c in my], "rms": round(rms, 3), "held": round(math.hypot(hx - held["x"], hy - held["y"]), 3)}))
elif cmd == "ratio":                   # ratio X Y CALJSON → "rx,ry" for a page point (the affine map inverted); exit 1 outside the panel
    c = json.loads(sys.argv[4])
    x, y = float(sys.argv[2]) - c["x"][2], float(sys.argv[3]) - c["y"][2]
    a, b, d_, e = c["x"][0], c["x"][1], c["y"][0], c["y"][1]
    det = a * e - b * d_
    if abs(det) < 1e-9:
        sys.exit(1)
    rx, ry = (e * x - b * y) / det, (a * y - d_ * x) / det
    if not (0 <= rx <= 1 and 0 <= ry <= 1):
        sys.exit(1)
    print(f"{rx:.4f},{ry:.4f}")
elif cmd == "group-file":              # group-file OUT NAME STEPS HELPERS RC REASON → writes the group's JSON, prints its verdict
    out, name, steps_p, helpers_p, rc, reason = sys.argv[2:8]
    steps = read_jsonl(steps_p) if os.path.exists(steps_p) else []
    helpers = read_jsonl(helpers_p) if os.path.exists(helpers_p) else []
    rc = int(rc)
    if rc not in (0, 1, 2):
        steps.append({"name": f"the group's body stopped with exit {rc} (a tool failing under set -e, not a judged step)", "status": "FAILED"})
    v = derive(steps)
    if not reason:
        bad = [s["name"] for s in steps if s.get("status") == v.replace("FAIL", "FAILED")] if v != "pass" else []
        reason = bad[0] if bad else ("judged nothing" if v == "INCONCLUSIVE" else "")
    with open(out, "w", encoding="utf-8") as f:
        json.dump({"name": name, "verdict": v, "reason": reason, "steps": steps, "helpers": helpers}, f, indent=1)
    print(v)
elif cmd == "summary":                 # summary EV "GATING…" GROUPS… → summary.txt; prints the exit code
    # Built ONLY from the group files and the gating list, never the transcript. Exit 0 needs BODY_DONE
    # and a pass from every gating group; a gating group with no file is `not run`, a FAIL; FAIL beats
    # INCONCLUSIVE; a verdict that disagrees with its steps is that group's FAIL; no BODY_DONE is 1
    # whatever gates.
    ev, gating = sys.argv[2], sys.argv[3].split()
    order = sys.argv[4:]
    files = {}
    gdir = os.path.join(ev, "groups")
    for fn in sorted(os.listdir(gdir)) if os.path.isdir(gdir) else []:
        if not fn.endswith(".json"):
            continue
        try:
            with open(os.path.join(gdir, fn), encoding="utf-8") as f:
                g = json.load(f)
        except (ValueError, OSError):
            g = {"name": fn[:-5], "verdict": "?", "steps": [{"name": "unreadable group file", "status": "FAILED"}]}
        files[fn[:-5]] = g
    rows, worst = [], 0
    def merge(a, b):
        # FAIL (1) beats INCONCLUSIVE (2) beats pass (0).
        if 1 in (a, b):
            return 1
        return max(a, b)
    seen = set()
    for key in order + sorted(k for k in files if k not in order):
        if key in seen:
            continue
        seen.add(key)
        g = files.get(key)
        name = key.split("-", 1)[1] if re.match(r"^[0-9]{2}-", key) else key
        gates = name in gating
        if g is None:
            status, why = "not run", ""
            code = 1
        else:
            derived = derive(g.get("steps") or [])
            if g.get("verdict") != derived:
                status, why, code = "FAIL", f"verdict mismatch: the file says {g.get('verdict')}, its steps say {derived}", 1
            else:
                status, why = derived, g.get("reason") or ""
                code = {"pass": 0, "FAIL": 1, "INCONCLUSIVE": 2}[derived]
        if gates:
            worst = merge(worst, code)
        rows.append(f"{name:<12} {status:<13}{'(gating)' if gates else '(record)'}{'  — ' + why if why and status != 'pass' else ''}")
    for gname in gating:
        if not any((k.split('-', 1)[1] if re.match(r'^[0-9]{2}-', k) else k) == gname for k in files):
            if not any(r.startswith(gname + " ") for r in rows):
                rows.append(f"{gname:<12} {'not run':<13}(gating)")
                worst = merge(worst, 1)
    done = os.path.exists(os.path.join(ev, "BODY_DONE"))
    if not done:
        rows.append("the body did not run to its end (no BODY_DONE): 1 whatever gates")
        worst = 1
    with open(os.path.join(ev, "summary.txt"), "a", encoding="utf-8") as f:
        f.write("\n".join(rows) + "\n")
        f.write(f"exit {worst}\n")
    print(worst)
PY

say() { echo "$*"; }
note() { echo "$*" >>"$EV/evidence.txt"; echo "  note: $*"; }
# step STATUS TEXT — one judged (or recorded) clause of the running group, into its steps file. Never
# fails: a FAILED clause does not stop the next.
step() {
  local st=$1; shift
  jq -cn --arg n "$*" --arg s "$st" '{name: $n, status: $s}' >>"$STEPS"
  printf '%-14s %s: %s\n' "$st" "${GKEY:-?}" "$*" >>"$EV/judgement.txt"
  case "$st" in
    ok) echo "  ok: $*" ;;
    record) echo "  (record) $*"; echo "${GKEY:-?}: $*" >>"$EV/evidence.txt" ;;
    *) echo "$st: ${GKEY:-?}: $*" >&3 ;;
  esac
  return 0
}
record() { step record "$@"; }
# check LABEL CONDITION — a clause: ok when CONDITION holds, FAILED otherwise; CK says which (1 / 0).
check() {
  local label=$1; shift
  if eval "$*" >/dev/null 2>&1; then step ok "$label"; CK=1; else step FAILED "$label"; CK=0; fi
  return 0
}
# not_reached LABEL — a clause that needs an earlier one which did not hold: INCONCLUSIVE, the group
# going on.
not_reached() { step INCONCLUSIVE "not reached: $*"; }
# inconclusive TEXT — the group cannot go on and cannot be judged from here: an INCONCLUSIVE step, the
# group ended (its earlier steps kept).
inconclusive() { step INCONCLUSIVE "$*"; : >"$BASE/group-exit-2"; exit 2; }
# end_failed TEXT — a FAILED clause nothing after it can be judged without: the group ends FAILED.
end_failed() { step FAILED "$*"; : >"$BASE/group-exit-1"; exit 1; }
# helper_failed CMD STATUS — a simkeys / simctl / notifyutil / pose-driver failure mid-group: its
# INCONCLUSIVE.
helper_failed() {
  jq -cn --arg c "$1" --argjson s "$2" '{cmd: $c, status: $s}' >>"$HELPERS"
  inconclusive "the helper '$1' exited $2"
}

# sk STEP… — simkeys on this run's device, its fingers on 0x32 (no screen named: what nomouse and
# hwkb:off need); sk_on outer|inner STEP… — its fingers on that display (SIMKEYS_SCREEN_ID, the
# display's Screen ID from the pose driver's lookup). A failure is the group's INCONCLUSIVE.
sk() {
  local out st
  if out=$("$SIMKEYS" "$U" "$@" 2>&1); then st=0; else st=$?; fi
  [ "$st" = 0 ] || helper_failed "simkeys $*" "$st"
  printf '%s' "$out"
}
sk_on() {
  local d=$1 id out st; shift
  id=$(jq -r --arg d "$d" '.[$d].screen // empty' "$BASE/displays.json" 2>/dev/null) || id=""
  [ -n "$id" ] || inconclusive "no Screen ID for the $d display (the pose driver has not looked the displays up)"
  if out=$(SIMKEYS_SCREEN_ID="$id" "$SIMKEYS" "$U" "$@" 2>&1); then st=0; else st=$?; fi
  [ "$st" = 0 ] || helper_failed "SIMKEYS_SCREEN_ID=$id simkeys $*" "$st"
  printf '%s' "$out"
}
# nf CMD — a harness command through the notify channel; a failure is the group's INCONCLUSIVE.
nf() {
  local st
  if xcrun simctl spawn "$U" notifyutil -p "$NOTIFY_PREFIX$1" >/dev/null 2>&1; then st=0; else st=$?; fi
  [ "$st" = 0 ] || helper_failed "notifyutil -p $NOTIFY_PREFIX$1" "$st"
}
sq() { sqlite3 -readonly "$STORE" "$1"; }
jl() { echo "$DATA/spike.jsonl"; }
jl_count() { python3 "$H" count "$(jl)"; }
SHOTS_FILE="$EV/.shots"
: >"$SHOTS_FILE"
# shot NAME outer|inner — a full-size screenshot of that display into the evidence, under a 25 s limit
# (some of the Duo's ports hang a screenshot); never a judged step.
shot() {
  local id
  id=$(jq -r --arg d "$2" '.[$d].uuid // empty' "$BASE/displays.json" 2>/dev/null) || id=""
  [ -n "$id" ] || return 0
  perl -e 'alarm shift; exec @ARGV' 25 xcrun simctl io "$U" screenshot --display="$id" "$EV/$1.png" >/dev/null 2>&1 && echo "$1" >>"$SHOTS_FILE"
  return 0
}
container() {
  local c
  c=$(xcrun simctl get_app_container "$U" "$BUNDLE" data) || return 1
  DATA="$c/Library/Application Support/$BUNDLE"
  STORE="$DATA/$LEAF"
}
# app_pid — the app's pid in the device's launchd list (empty when it is not running).
app_pid() {
  local l
  l=$(xcrun simctl spawn "$U" launchctl list 2>/dev/null || true)
  awk -v b="UIKitApplication:$BUNDLE[" 'index($3, b) == 1 { print $1; exit }' <<<"$l"
}
# wait_for SECS CONDITION — poll every 0.25 s; false when it never held.
wait_for() {
  local end=$(( $(date +%s) + $1 )); shift
  while ! eval "$*" >/dev/null 2>&1; do
    [ "$(date +%s)" -le "$end" ] || return 1
    sleep 0.25
  done
}

# dump — the harness's F10 through the command channel: the page's `dom` record into $BASE/dom.json
# (and the `kb-settle` beside it into $BASE/settle.json).
dump() {
  local n i
  n=$(jl_count)
  nf dump
  for i in $(seq 1 80); do
    sleep 0.25
    if python3 "$H" last-since "$(jl)" "$n" dom >"$BASE/dom.json" 2>/dev/null && python3 "$H" dump-settle "$(jl)" "$n" >"$BASE/settle.json" 2>/dev/null; then return 0; fi
    [ $((i % 16)) = 0 ] && nf dump
  done
  inconclusive "the page answered no dump"
}
dj() { jq -r "$1" "$BASE/dom.json"; }
djc() { jq -c "$1" "$BASE/dom.json"; }
# keep_dump NAME — the dump as it is now, into the evidence (the isolation names it).
keep_dump() { cp "$BASE/dom.json" "$EV/$1.dom.json" 2>/dev/null || true; }
# staged CMD [SECS] — a harness command, then its `staged` record into $BASE/staged.json.
staged() {
  local cmd=$1 secs=${2:-30} n i
  n=$(jl_count)
  nf "$cmd"
  for i in $(seq 1 $((secs * 4))); do
    sleep 0.25
    if python3 "$H" staged "$(jl)" "$n" "$cmd" >"$BASE/staged.json" 2>/dev/null; then return 0; fi
  done
  inconclusive "the harness never staged $cmd"
}
stj() { jq -r "$1" "$BASE/staged.json"; }
# viewport CMD — `viewport-restore`, then its `viewport` record into $BASE/viewport.json.
viewport() {
  local n i
  n=$(jl_count)
  nf "$1"
  for i in $(seq 1 40); do
    sleep 0.25
    if python3 "$H" first-since "$(jl)" "$n" viewport cmd "$1" >"$BASE/viewport.json" 2>/dev/null; then return 0; fi
  done
  inconclusive "the harness answered $1 with no viewport record"
}
# safe_now — the `safe` command, then the page's `safe` record answering it into $BASE/safe.json.
safe_now() {
  local n i
  n=$(jl_count)
  nf safe
  for i in $(seq 1 40); do
    sleep 0.25
    if python3 "$H" first-since "$(jl)" "$n" safe from cmd >"$BASE/safe.json" 2>/dev/null; then
      [ "$(jq -r '.error // empty' "$BASE/safe.json")" = "" ] || inconclusive "spike_safe answered an error: $(jq -r .error "$BASE/safe.json")"
      return 0
    fi
  done
  inconclusive "the page answered the safe command with no safe record"
}
saj() { jq -r "$1" "$BASE/safe.json"; }
soft_up() { python3 "$H" last-since "$(jl)" 0 kb 2>/dev/null | jq -e '.soft == true and .phase != "hide"' >/dev/null 2>&1; }
# kb_wait N PHASE SECS — a `kb` record of PHASE (or `any`) after line N → $BASE/kb.json.
kb_wait() {
  local n=$1 phase=$2 secs=$3 i
  for i in $(seq 1 $((secs * 5))); do
    if python3 "$H" kb-since "$(jl)" "$n" "$phase" >"$BASE/kb.json" 2>/dev/null; then return 0; fi
    sleep 0.2
  done
  return 1
}
# blur_all — Phase 12's Dismiss with no finger (the harness's blurred context) and the keyboard down.
blur_all() {
  local n i
  n=$(jl_count)
  nf blur
  for i in $(seq 1 40); do
    sleep 0.25
    python3 "$H" first-since "$(jl)" "$n" context >/dev/null 2>&1 && break
  done
  if soft_up; then kb_wait "$n" hide 3 || true; fi
  sleep 0.4
}

# pose SPEC — scripts/sim-duo-pose.sh on this run's device: the path rules to SPEC (`closed`, `open`,
# `partial-inner`, … with an optional `,<orient>`), then the lit display confirmed from the screen. Its
# JSON into $BASE/pose.json (the displays into $BASE/displays.json) and poses.jsonl; a pose it cannot
# set or confirm is the group's INCONCLUSIVE — the harness could not put the device where the group
# judges it.
POSES=0
pose() {
  local st
  POSES=$((POSES + 1))
  if PF_DUO_POSE_OUT="$EV/pose/$GKEY-$POSES-${1//,/-}" "$REPO/scripts/sim-duo-pose.sh" "$U" "$1" >"$BASE/pose.json" 2>"$BASE/pose.err"; then st=0; else st=$?; fi
  cat "$BASE/pose.err" >>"$EV/pose.log"
  [ ! -s "$BASE/pose.json" ] || { cat "$BASE/pose.json" >>"$EV/poses.jsonl"; jq -c .displays "$BASE/pose.json" >"$BASE/displays.json" 2>/dev/null || true; }
  if [ "$st" != 0 ]; then
    jq -cn --arg c "sim-duo-pose.sh $1" --argjson s "$st" '{cmd: $c, status: $s}' >>"$HELPERS"
    inconclusive "the pose driver could not set and confirm $1 (exit $st): $(tail -1 "$BASE/pose.err")"
  fi
  record "pose $1: $(jq -c '{from, path, angle, deviceOrient, app, lit, lum}' "$BASE/pose.json")"
}
# display_pt NAME — that display's size in points ("w h"), from the pose driver's lookup.
display_pt() { jq -r --arg d "$1" '.[$d] | "\(.w / .scale) \(.h / .scale)"' "$BASE/displays.json"; }

# ---- taps (15.2): a per-pose affine calibration, and taps at page points through it ------------
# The five ratios of the target panel's native portrait frame: four to fit, the last held out. Each
# lands inside the page in every pose (outer: page = (466·rx, 678·ry) of a 382 × 644 page; inner wide:
# (951·(1−ry), 669·rx) of 867 × 635; inner tall: (669·rx, 951·ry − 82) of 669 × 835) and clear of the
# folded spike panel's pill at the page's bottom right.
CAL_PTS="0.30,0.20 0.75,0.85 0.20,0.60 0.70,0.40 0.50,0.50"
CAL=""
CAL_D=""
# calibrate_on outer|inner — this pose's tap map on that display (see TAPS in the header): the spike
# panel folded first (the isolation's `fold`, again here), `stage-calibrate`, five finger taps that must
# each reach `.spk-cal`, `unstage`; the map and its errors recorded; RMS ≤ 1 pt and the held-out tap
# within 2 pt, else INCONCLUSIVE. Never between a staging and the pose move it is for.
calibrate_on() {
  local d=$1 n p pts="" fit rx ry i=0 pt
  if soft_up; then inconclusive "a calibration attempted with a soft keyboard up"; fi
  nf fold
  staged stage-calibrate
  for pt in $CAL_PTS; do
    rx=${pt%,*}; ry=${pt#*,}
    i=$((i + 1))
    n=$(jl_count)
    sk_on "$d" "tap:$rx,$ry" >/dev/null
    sleep 1
    p=$(python3 "$H" touch-down "$(jl)" "$n") || { sleep 0.8; p=$(python3 "$H" touch-down "$(jl)" "$n") || inconclusive "no calibration on the $d display: tap $i at ($rx, $ry) never reached the page"; }
    [ "$(jq -r '.hit // "null"' <<<"$p")" = ".spk-cal" ] || inconclusive "no calibration on the $d display: tap $i at ($rx, $ry) landed on $(jq -r '.hit // .target' <<<"$p")"
    pts="$pts$(jq -c --argjson rx "$rx" --argjson ry "$ry" '{rx: $rx, ry: $ry, x: .x, y: .y}' <<<"$p"),"
  done
  staged unstage
  fit=$(echo "[${pts%,}]" | jq -c '{fit: .[0:4], held: .[4]}')
  echo "$fit" >"$EV/cal-$GKEY-$d.json"
  CAL=$(python3 "$H" affine "$fit") || inconclusive "the $d display's calibration did not solve"
  CAL_D=$d
  record "the $d display's tap map x = $(jq -c .x <<<"$CAL") · (rx, ry, 1), y = $(jq -c .y <<<"$CAL") · (rx, ry, 1); RMS $(jq .rms <<<"$CAL") pt, held-out $(jq .held <<<"$CAL") pt; taps $fit"
  jq -e '.rms <= 1 and .held <= 2' <<<"$CAL" >/dev/null || inconclusive "no calibration on the $d display: RMS $(jq .rms <<<"$CAL") pt (limit 1), held-out $(jq .held <<<"$CAL") pt (limit 2)"
  step ok "taps calibrated on the $d display: four taps fit an affine map (RMS $(jq .rms <<<"$CAL") pt ≤ 1), the fifth held out lands $(jq .held <<<"$CAL") pt from its prediction (≤ 2)"
}
# cal_against NAME EXPR_X EXPR_Y — RECORD how far the fitted map lies from a pose's expected one (jq
# expressions over .rx / .ry) at the five calibration ratios.
cal_against() {
  local worst
  worst=$(jq -n --argjson c "$CAL" --arg pts "$CAL_PTS" "[\$pts | split(\" \")[] | split(\",\") | {rx: (.[0] | tonumber), ry: (.[1] | tonumber)} | ((\$c.x[0] * .rx + \$c.x[1] * .ry + \$c.x[2]) - ($2)) as \$dx | ((\$c.y[0] * .rx + \$c.y[1] * .ry + \$c.y[2]) - ($3)) as \$dy | ((\$dx * \$dx + \$dy * \$dy) | sqrt)] | max * 10 | round / 10")
  record "the fitted map against $1: at most ${worst:-?} pt apart at the calibration ratios"
}
# R X Y — a page point as the calibrated display's ratios (exit 1 when it lies off the panel).
R() { python3 "$H" ratio "$1" "$2" "$CAL"; }
# tap_at X Y — a finger tap at a page point through this pose's map; its touch pointerdown must reach
# the page (into $BASE/down.json), else INCONCLUSIVE.
tap_at() {
  local x=$1 y=$2 n down r
  [ -n "$CAL" ] || inconclusive "a tap with no calibration"
  r=$(R "$x" "$y") || inconclusive "the page point ($x, $y) maps off the $CAL_D display"
  n=$(jl_count)
  sk_on "$CAL_D" "tap:$r" >/dev/null
  sleep 0.8
  down=$(python3 "$H" touch-down "$(jl)" "$n") || { sleep 0.8; down=$(python3 "$H" touch-down "$(jl)" "$n") || inconclusive "the tap at ($x, $y) never reached the page"; }
  echo "$down" >"$BASE/down.json"
}
# tap_rect RECTJSON WHAT — a tap at a rect's centre (a rect the dump does not have ends the group FAILED).
tap_rect() {
  [ -n "$1" ] && [ "$1" != null ] || end_failed "missing: $2 (no rect in the dump)"
  tap_at "$(jq '.x + .w / 2' <<<"$1")" "$(jq '.y + .h / 2' <<<"$1")"
}
# button LABEL — the TopBar button's rect by its aria-label (or title), from the dump.
button() { jq -c --arg l "$1" '[.phone.topbar.buttons[]? | select(.label == $l)][0].rect // empty' "$BASE/dom.json"; }
# dump_until SECS JQ — dump until the condition holds (true) or SECS pass (false).
dump_until() {
  local end=$(( $(date +%s) + $1 ))
  while :; do
    dump
    jq -e "$2" "$BASE/dom.json" >/dev/null 2>&1 && return 0
    [ "$(date +%s)" -le "$end" ] || return 1
    sleep 0.3
  done
}

# no_crash LABEL — the app is still the process the launch started (launchd's pid for it unchanged),
# and no crash report naming it has appeared on the host since the launch.
no_crash() {
  local pid f ips=""
  pid=$(app_pid)
  check "$1: the app still runs as the launch's pid $PID0 (now ${pid:-not running})" "[ -n '$pid' ] && [ '$pid' = '$PID0' ]"
  while IFS= read -r f; do
    [ -n "$f" ] || continue
    grep -qF "$BUNDLE" "$f" 2>/dev/null && ips="$ips ${f##*/}"
  done < <(find "$HOME/Library/Logs/DiagnosticReports" -maxdepth 1 -name 'PromptFlow*' -newer "$BASE/launch_t" 2>/dev/null || true)
  check "$1: no crash report for $BUNDLE since the launch (${ips:- none})" "[ -z '$ips' ]"
}

# ---- the run's device ------------------------------------------------------------------------
# make_device — this run's OWN iPhone Duo, created on the one iOS 27.3 runtime, booted (it boots
# CLOSED), its appearance pinned light and iOS's slide-to-type card suppressed before any keyboard. Its
# UDID and name go to $BASE/devices for the clean-up.
make_device() {
  DEVNAME="PF Duo check $TS"
  U=$(xcrun simctl create "$DEVNAME" "$DUO_TYPE" "$DUO_RT") || { U=""; return 1; }
  case "$U" in 4ACFB26F*|4CE17E70*|00008*) U=""; return 1 ;; esac
  case " $NEVER_TOUCH " in *" $U "*) U=""; return 1 ;; esac
  echo "$U $DEVNAME" >>"$BASE/devices"
  echo "device: $DEVNAME ($U) created — $DUO_TYPE, $DUO_RT ($RT_BUILD)" >>"$EV/evidence.txt"
  # bootstatus prints "Data Migration Failed" on a fresh Duo and exits 0 with the device booted.
  xcrun simctl bootstatus "$U" -b >/dev/null 2>&1 || return 1
  date +%s >"$BASE/boot_t"
  if xcrun simctl ui "$U" appearance light >/dev/null 2>&1; then
    echo "device: appearance pinned light" >>"$EV/evidence.txt"
  else
    echo "device: the appearance could NOT be pinned light" >>"$EV/evidence.txt"
  fi
  if xcrun simctl spawn "$U" defaults write com.apple.Preferences DidShowContinuousPathIntroduction -bool true >/dev/null 2>&1; then
    echo "device: the slide-to-type card suppressed (DidShowContinuousPathIntroduction)" >>"$EV/evidence.txt"
  else
    echo "device: the slide-to-type card could NOT be suppressed" >>"$EV/evidence.txt"
  fi
}

# isolate — the Phase 13 check's group isolation, less what depends on the pose (each group judges its
# pose's frame and page itself): `viewport-restore` FIRST, then `reset`, `blur`, `pane-close`,
# `unpin-members`, `font-reset`, `unstage`, `fold` and `safe`, then a dump that must show no sheet, no
# menu, no soft keyboard, the drawer closed (its STATE) and the default font — else INCONCLUSIVE, the
# dump named.
isolate() {
  local why=""
  [ -n "$U" ] && [ -f "$BASE/installed" ] || inconclusive "no app"
  viewport viewport-restore
  staged reset
  blur_all
  staged pane-close
  staged unpin-members
  staged font-reset
  staged unstage
  nf fold
  sleep 0.3
  safe_now
  dump
  keep_dump "isolation-$GKEY"
  [ "$(dj '(.phone.sheets.settings == null) and (.phone.sheets.tpl == null)')" = true ] || why="$why a sheet is open;"
  [ "$(dj '.shell.menu.open')" = false ] || why="$why a menu is open;"
  [ "$(dj '(.phone.bottomBar // 0) == 0')" = true ] && ! soft_up || why="$why a soft keyboard is up;"
  [ "$(dj '.phone.drawer.open')" = false ] || why="$why the drawer is open;"
  [ "$(dj '.phone.font')" = 14 ] || why="$why the font is $(dj .phone.font);"
  [ -z "$why" ] || inconclusive "isolation:$why (dump isolation-$GKEY.dom.json)"
  step record "isolation: nothing open, the default font"
}

# page_of POSE — this pose's measured page (from the `safe` record just taken and the dump) into
# $BASE/page.<pose>.json: the row 15.5's duo-pages.sim.json is made of, keyed by device AND pose.
page_of() {
  jq -n --slurpfile s "$BASE/safe.json" --slurpfile d "$BASE/dom.json" --arg pose "$1" --arg rt "$DUO_RT ($RT_BUILD)" \
    --arg sdk "$(plutil -extract DTSDKName raw -o - "$APP/Info.plist" 2>/dev/null || echo unknown)" \
    '{device: "iPhone Duo", pose: $pose, runtime: $rt, sdk: $sdk, orientation: $s[0].orient,
      frame: {w: $s[0].frame[0], h: $s[0].frame[1]}, safe: {top: $s[0].top, left: $s[0].left, bottom: $s[0].bottom, right: $s[0].right},
      inner: $d[0].phone.inner, vw100: $d[0].phone.vw100, vh100: $d[0].phone.vh100, statusbar: $s[0].statusbar,
      idiom: $d[0].phone.idiom, widthClass: $d[0].phone.widthClass}' >"$BASE/page.$1.json"
  cp "$BASE/page.$1.json" "$EV/page.$1.json"
}

# ---- the groups ------------------------------------------------------------------------------

# sdk (00) — on the HOST, before anything is installed: the app was built with the iOS 27.1 SDK or
# later (D15.1; an older SDK runs letterboxed in compatibility mode on the Duo, 375 × 647 at the left
# of the outer display): the built Info.plist's DTSDKName an iphonesimulator SDK ≥ 27.1, and every
# LC_BUILD_VERSION of its executable IOSSIMULATOR with an sdk ≥ 27.1 (vtool). plutil / vtool's own
# failure is INCONCLUSIVE. DTXcodeBuild and ios-x27.sh's proof recorded.
plr() { PLOUT=""; if PLOUT=$(plutil -extract "$1" raw -o - "$APP/Info.plist" 2>/dev/null); then PLST=0; else PLST=$?; fi; }
g_sdk() {
  local sdk v exe vt sdks plats
  plr DTSDKName
  sdk=$PLOUT
  record "DTSDKName (plutil $PLST): ${sdk:-none}"
  case "$PLST" in
    0)
      v=${sdk#iphonesimulator}
      if [ "$v" = "$sdk" ]; then step FAILED "DTSDKName $sdk is not an iphonesimulator SDK (give PF_SIM_APP an ios-x27.sh --sim app)"
      elif at_least "$v"; then step ok "DTSDKName $sdk ≥ iphonesimulator$SDK_MIN_MAJOR.$SDK_MIN_MINOR"
      else step FAILED "DTSDKName $sdk is older than iphonesimulator$SDK_MIN_MAJOR.$SDK_MIN_MINOR (it would run letterboxed on the Duo: build it with scripts/ios-x27.sh --sim)"; fi
      ;;
    1) step FAILED "the built app has no DTSDKName" ;;
    *) step INCONCLUSIVE "plutil exited $PLST reading DTSDKName" ;;
  esac
  plr CFBundleExecutable
  exe=$PLOUT
  if [ -z "$exe" ] || ! vt=$(xcrun vtool -show-build "$APP/$exe" 2>&1); then
    step INCONCLUSIVE "vtool could not read the executable's LC_BUILD_VERSION (${exe:-no CFBundleExecutable})"
  else
    sdks=$(awk '$1 == "sdk" { print $2 }' <<<"$vt" | tr '\n' ' '); sdks=${sdks% }
    plats=$(awk '$1 == "platform" { print $2 }' <<<"$vt" | tr '\n' ' '); plats=${plats% }
    record "vtool -show-build $exe: platform ${plats:-none}, sdk ${sdks:-none}, minos $(awk '$1 == "minos" { print $2 }' <<<"$vt" | tr '\n' ' ')"
    local good=1 s p
    [ -n "$sdks" ] || good=0
    for s in $sdks; do at_least "$s" || good=0; done
    for p in $plats; do [ "$p" = IOSSIMULATOR ] || good=0; done
    check "every LC_BUILD_VERSION is IOSSIMULATOR with an sdk ≥ $SDK_MIN_MAJOR.$SDK_MIN_MINOR (platform ${plats:-none}, sdk ${sdks:-none})" "[ '$good' = 1 ]"
  fi
  plr DTXcodeBuild
  record "DTXcodeBuild ${PLOUT:-none} (this check's Xcode: ${X_BUILD:-?}); DTPlatformVersion $(plutil -extract DTPlatformVersion raw -o - "$APP/Info.plist" 2>/dev/null || echo none), MinimumOSVersion $(plutil -extract MinimumOSVersion raw -o - "$APP/Info.plist" 2>/dev/null || echo none)"
  if [ -f "$APP/../sdk-proof.txt" ]; then record "ios-x27.sh's proof beside the app: $(tr '\n' ';' <"$APP/../sdk-proof.txt")"; fi
}

# launch (01) — its isolation is its own fresh start: the device created by this run (closed, as a Duo
# boots), `nomouse`, `hwkb:off`, the app installed and launched for the first time on a new throwaway
# leaf: the session record, a DEBUG build, the command channel's NOTIFY_COUNT commands, the demo seed;
# `fold` and a dump (the phone idiom; the width class recorded — 15.2 decides it by width; at least
# 10 rows); the run's first `safe` record; the scene lifecycle as UIKit logged it — the scene of
# record the app's default scene, no TN3187 adoption line and no "could not load class" (the iOS 27 SDK
# requires the lifecycle); and no crash: the launch's pid still running and no crash report naming the
# app. It never moves the hinge: the device is as it booted, closed.
g_launch() {
  local out i rows scene_ok adopt
  [ -n "$U" ] || inconclusive "no device: the check could not create and boot its own"
  out=$(sk nomouse) || true
  record "the virtual mouse removed: ${out:-ok}"
  out=$(sk hwkb:off)
  record "soft-keyboard mode: ${out:-set}"
  if ! xcrun simctl install "$U" "$APP" >/dev/null 2>&1; then helper_failed "simctl install" 1; fi
  : >"$BASE/installed"
  container || helper_failed "simctl get_app_container" 1
  echo "$DATA" >"$BASE/data"
  : >"$BASE/launch_t"
  SIMCTL_CHILD_PROMPTFLOW_STORE="$LEAF" SIMCTL_CHILD_PROMPTFLOW_DEMO_SEED=1 SIMCTL_CHILD_PROMPTFLOW_SPIKE=1 \
    xcrun simctl launch --terminate-running-process "$U" "$BUNDLE" >/dev/null 2>&1 || helper_failed "simctl launch" 1
  if wait_for 90 "python3 '$H' first-since '$(jl)' 0 session"; then step ok "the spike harness logs its session"; else end_failed "no session record within 90 s of the launch"; fi
  wait_for 20 '[ -n "$(app_pid)" ]' || true
  PID0=$(app_pid)
  echo "${PID0:-}" >"$BASE/pid0"
  record "the app's pid at launch: ${PID0:-none}"
  check "a DEBUG build: the [pf-shell] main menu configured line" "wait_for 30 \"grep -q '\\[pf-shell\\] main menu configured' '$LOG'\""
  check "the command channel is installed with its $NOTIFY_COUNT commands" "wait_for 30 \"grep -q '\\[pf-kb\\] spike notify: $NOTIFY_COUNT commands' '$LOG'\""
  check "the store holds the demo seed" "wait_for 90 \"[ \\\"\\\$(sq 'select count(*) from nodes')\\\" -gt 10000 ]\""
  nf fold
  for i in $(seq 1 30); do dump; [ "$(dj '.gest.rows | length')" -gt 10 ] && break; sleep 1; done
  rows=$(dj '.gest.rows | length')
  check "the phone idiom ($(dj .phone.idiom))" "[ \"\$(dj .phone.idiom)\" = phone ]"
  record "the width class $(dj .phone.widthClass) at $(djc .phone.inner) (by the page's width since 15.2: compact below 700)"
  check "the outline on screen ($rows rows, at least 10)" "[ '$rows' -ge 10 ]"
  safe_now
  cp "$BASE/safe.json" "$BASE/screen.json"
  record "the first safe record: $(jq -c '{iw, ih, top, left, bottom, right, frame, orient, mask, statusbar, scene}' "$BASE/safe.json")"
  record "the scene's configuration: name $(saj '.scene.name // "none"'), delegate class $(saj '.scene.class // "none"')"
  # UIKit's own line names the scene id twice over: `sceneOfRecord: sceneID: sceneID:<bundle>-default`
  # (iOS 26.5, and the iOS 27.3 runtime — read in the step 15.1 spike's whole-app log).
  wait_for 20 "grep -q 'sceneOfRecord: sceneID: sceneID:$BUNDLE-default' '$EV/app-log-all.txt'" || true
  scene_ok=$(grep -c "sceneOfRecord: sceneID: sceneID:$BUNDLE-default" "$EV/app-log-all.txt" 2>/dev/null || true)
  adopt=$(grep -c 'does not adopt UIScene lifecycle\|UIScene lifecycle will soon be required\|could not load class' "$EV/app-log-all.txt" 2>/dev/null || true)
  check "the scene of record is the app's default scene (${scene_ok:-0} line(s))" "[ '${scene_ok:-0}' -gt 0 ]"
  check "no TN3187 adoption line and no 'could not load class' line (${adopt:-0})" "[ '${adopt:-0}' = 0 ]"
  record "an orientation 'will soon be required' line: $(grep -c 'Support for all orientations will soon be required' "$EV/app-log-all.txt" 2>/dev/null || true) (recorded apart, never judged)"
  no_crash "after the launch"
}

# safe-outer (02) — the closed pose, the outer display (design-p15 §1: window 466 × 678 pt, insets
# 0 / 0 / 34 / 84, page 382 × 644): `pose closed` (the outer display lit, the inner dark, confirmed),
# the isolation, then the measurement first (the page, the `safe` record, the dump) and each clause a
# step: the app's window is the outer display's — the display the pose driver saw lit — else the
# group ends FAILED (the app does not fill the display: compatibility mode; no clause below means
# anything then);
# the status column is a right-hand inset; the page's width is the window's less that inset (and its
# left one), its height the window's less its top and bottom; every env(safe-area-inset-*) 0
# (viewport-fit=auto); the page's right edge — measured from the `safe` record, its left inset plus
# its innerWidth — left of the status column (the window's width less the right inset); every TopBar
# button inside the page, so nothing tappable sits under the column; the outer display portrait (the
# app's lock holds there); and no crash. 100vw against the page is RECORDED: it counts the window, not
# the page (D15.5's miscount, which 15.2 fixes). Recorded too: both displays' shots, and one finger on
# the outer display (SIMKEYS_SCREEN_ID) reaching the page.
g_safe_outer() {
  local ow oh chrome
  pose closed
  isolate
  page_of closed
  record "the closed pose's page: $(jq -c . "$BASE/page.closed.json")"
  read -r ow oh <<<"$(display_pt outer)"
  record "the outer display: $ow × $oh pt (from simctl io enumerate)"
  jq -e --argjson w "$ow" --argjson h "$oh" '((.frame[0] - $w) | fabs) <= 0.5 and ((.frame[1] - $h) | fabs) <= 0.5' "$BASE/safe.json" >/dev/null \
    || end_failed "the app's window $(jq -c .frame "$BASE/safe.json") is not the outer display's $ow × $oh, which the pose driver saw lit: the app does not fill the outer display (an iOS 26-SDK build runs there letterboxed, 375 × 667)"
  step ok "the app's window $(jq -c .frame "$BASE/safe.json") is the outer display's ($ow × $oh pt)"
  [ "$(saj '.right > 0')" = true ] || inconclusive "the closed pose shows no right-hand status column (insets $(jq -c '[.top, .left, .bottom, .right]' "$BASE/safe.json"))"
  record "the status column: a right inset of $(saj .right) pt (insets t/l/b/r $(saj .top) / $(saj .left) / $(saj .bottom) / $(saj .right)); the status bar frame reads $(saj '.statusbar // "none"')"
  check "page width $(dj .phone.inner.w) = window width $(saj '.frame[0]') − right inset $(saj .right) − left inset $(saj .left) (±1)" "jq -e --slurpfile s '$BASE/safe.json' '((.phone.inner.w - (\$s[0].frame[0] - \$s[0].left - \$s[0].right)) | fabs) <= 1' '$BASE/dom.json'"
  check "page height $(dj .phone.inner.h) = window height $(saj '.frame[1]') − top $(saj .top) − bottom $(saj .bottom) (±1)" "jq -e --slurpfile s '$BASE/safe.json' '((.phone.inner.h - (\$s[0].frame[1] - \$s[0].top - \$s[0].bottom)) | fabs) <= 1' '$BASE/dom.json'"
  check "every env(safe-area-inset-*) is 0 ($(djc .phone.env))" "jq -e '.phone.env | [.t, .r, .b, .l] | all(. == 0)' '$BASE/dom.json'"
  check "the page's right edge $(saj '.left + .iw') (the safe record's left inset + innerWidth) is left of the status column at $(saj '.frame[0] - .right') (±0.5)" "[ \"\$(saj '(.left + .iw) <= (.frame[0] - .right) + 0.5')\" = true ]"
  check "every TopBar button inside the page [0, $(dj .phone.inner.w)], so none under the column ($(dj '[.phone.topbar.buttons[]? | "\(.label) \(.rect.x)+\(.rect.w)"] | join(", ")'))" "jq -e '.phone.inner.w as \$w | (.phone.topbar.buttons | length) > 0 and ([.phone.topbar.buttons[].rect | (.x >= -0.5 and .x + .w <= \$w + 0.5)] | all)' '$BASE/dom.json'"
  check "the outer display is portrait (orient $(saj .orient), page $(djc .phone.inner))" "[ \"\$(saj .orient)\" = portrait ] && [ \"\$(dj '.phone.inner.h > .phone.inner.w')\" = true ]"
  record "100vw ($(dj .phone.vw100)) against the page ($(dj .phone.inner.w)) and the window ($(saj '.frame[0]')): the window's, not the page's, when they differ — mobile CSS reads --pf-vw $(dj .phone.pfVw) since 15.2 (D15.5); 100vh $(dj .phone.vh100)"
  chrome=$(python3 "$H" chrome-lines "$LOG" | jq -c 'last // empty')
  record "the window-controls inset ${chrome:-no [pf-shell] chrome line}; phone.wcLeft $(dj .phone.wcLeft)"
  record "masks $(jq -c .mask "$BASE/safe.json"), the scene $(jq -c .scene "$BASE/safe.json")"
  shot 02-closed-outer outer
  shot 02-closed-inner inner
  # A finger on the outer display — RECORDED, never judged at 15.1 (15.5's taps gate): one tap at the
  # page's centre on `.spk-cal`, through `sk_on outer` — the channel every later group's taps use.
  local n p
  staged stage-calibrate
  n=$(jl_count)
  sk_on outer tap:0.5,0.5 >/dev/null
  sleep 1
  if p=$(python3 "$H" touch-down "$(jl)" "$n"); then
    record "a finger on the outer display (SIMKEYS_SCREEN_ID=$(jq -r .outer.screen "$BASE/displays.json"), ratios (0.5, 0.5)) reached the page at ($(jq -r .x <<<"$p"), $(jq -r .y <<<"$p")) on $(jq -r '.hit // "nothing listed"' <<<"$p")"
  else
    record "a finger on the outer display (SIMKEYS_SCREEN_ID=$(jq -r .outer.screen "$BASE/displays.json")) reached no page within 1 s"
  fi
  staged unstage
  no_crash "after the closed pose"
}

# ---- step 15.2: the layout by width (design-p15 D15.2–D15.5) ----------------------------------
# Shared judges over the dump just taken. Each writes its clause as a step of its own.
# judge_lines WIDTH SHEETWIDTH — the two lines' stamps and live answers, and --pf-vw the page's width.
judge_lines() {
  local overlay=false full=false
  [ "$1" = compact ] && overlay=true
  [ "$2" = compact ] && full=true
  check "the stamps: data-width $(dj .phone.lines.width) (want $1, the pane line at 700) and data-sheet-width $(dj .phone.lines.sheetWidth) (want $2, the sheet line at 600) at a $(dj .phone.inner.w)-px page; the live answers phonePaneOverlay $(dj .phone.lines.overlay), phoneFullSheets $(dj .phone.lines.full)" "jq -e '.phone.lines.width == \"$1\" and .phone.lines.sheetWidth == \"$2\" and .phone.lines.overlay == $overlay and .phone.lines.full == $full' '$BASE/dom.json'"
  check "--pf-vw $(dj .phone.pfVw) is the page's own width $(dj .phone.inner.w) (100vw reads $(dj .phone.vw100), the window's: D15.5)" "jq -e '.phone.pfVw == \"\(.phone.inner.w)px\"' '$BASE/dom.json'"
}
# judge_drawer — the pane is the OVERLAY drawer, open: out of the grid (absolute) at (0, 44),
# min(280, page − 56) wide (the default width; the isolation's pane-close put it back), over the
# outline, which keeps the page's whole width from 0, and the scrim open.
judge_drawer() {
  check "the pane is the DRAWER, open: absolute ($(dj .phone.drawer.position)) at ($(dj .phone.drawer.shell.x), $(dj .phone.drawer.shell.y)), $(dj .phone.drawer.shell.w) wide = min(280, $(dj .phone.inner.w) − 56); the outline from $(dj .phone.outline.rect.x), $(dj .phone.outline.rect.w) wide (the page's); the scrim open" "jq -e '.phone.drawer as \$d | .phone.inner.w as \$w | \$d.open == true and \$d.position == \"absolute\" and (\$d.shell.x | fabs) <= 0.5 and ((\$d.shell.y - 44) | fabs) <= 0.5 and ((\$d.shell.w - ([280, \$w - 56] | min)) | fabs) <= 1 and (.phone.outline.rect.x | fabs) <= 0.5 and ((.phone.outline.rect.w - \$w) | fabs) <= 1 and \$d.scrim != null and \$d.scrim.visibility == \"visible\"' '$BASE/dom.json'"
}
# judge_sidebar — the pane is the iPad's IN-GRID sidebar, open: not absolute, at x 0, 280 wide, the
# outline beside it at 280, no scrim at all.
judge_sidebar() {
  check "the pane is the iPad's IN-GRID sidebar, open: $(dj .phone.drawer.position) (not absolute), at x $(dj .phone.drawer.shell.x), $(dj .phone.drawer.shell.w) wide (280), the outline beside it at $(dj .phone.outline.rect.x) (280), no scrim ($(djc .phone.drawer.scrim))" "jq -e '.phone.drawer as \$d | \$d.open == true and \$d.position != \"absolute\" and (\$d.shell.x | fabs) <= 0.5 and ((\$d.shell.w - 280) | fabs) <= 1 and ((.phone.outline.rect.x - 280) | fabs) <= 1 and \$d.scrim == null' '$BASE/dom.json'"
}
# open_settings / close_settings — a finger on the TopBar's gear, and on Settings' ✕.
open_settings() {
  tap_rect "$(button Settings)" "the TopBar's Settings gear"
  dump_until 4 '.phone.sheets.settings != null' || end_failed "a finger on the gear opened no Settings ($(jq -c '{hit, x, y}' "$BASE/down.json"))"
  sleep 0.3
  dump
}
close_settings() {
  tap_rect "$(djc .phone.sheets.settingsClose)" "Settings' ✕"
  dump_until 4 '.phone.sheets.settings == null' || inconclusive "Settings' ✕ did not close it ($(jq -c '{hit, x, y}' "$BASE/down.json"))"
}
# judge_popover / judge_centred — Settings as the iPad's popover (340 wide at the default font, 16 from
# the page's right, 60 from the top, not the phone sheet's #151515); the template sheet as the iPad's
# centred sheet (inside the page, at least 16 px clear of each side, not #151515).
judge_popover() {
  check "Settings is the iPad's POPOVER: $(djc '.phone.sheets.settings | {x, y, w}') — 340 wide, its right edge 16 from the page's ($(dj .phone.inner.w)), 60 from the top, its fill $(dj .phone.sheets.settingsBg) (not the full-screen sheet's #151515)" "jq -e '.phone.sheets.settings as \$s | .phone.inner.w as \$w | \$s != null and ((\$s.w - 340) | fabs) <= 1 and (((\$s.x + \$s.w) - (\$w - 16)) | fabs) <= 1 and ((\$s.y - 60) | fabs) <= 1 and .phone.sheets.settingsBg != \"rgb(21, 21, 21)\"' '$BASE/dom.json'"
}
judge_centred() {
  check "the template sheet is the iPad's CENTRED sheet: $(djc '.phone.sheets.tpl | {x, y, w, h}') inside the $(dj .phone.inner.w)-px page, 16 px or more clear of each side, its fill $(dj .phone.sheets.tplBg) (not #151515)" "jq -e '.phone.sheets.tpl as \$t | .phone.inner.w as \$w | \$t != null and \$t.x >= 15.5 and (\$t.x + \$t.w) <= (\$w - 15.5) and .phone.sheets.tplBg != \"rgb(21, 21, 21)\"' '$BASE/dom.json'"
}
# inside NAME JQ — a rect from the dump lies within [0, innerWidth] (±0.5). (Its x and w are read into
# a variable first: bash 3.2 brace-expands a `{x, w}` inside "$(…)" inside a double-quoted string.)
inside() {
  local at
  at=$(jq -c "($2) | if . == null then null else [.x, .x + .w] end" "$BASE/dom.json" 2>/dev/null) || at=error
  check "$1 lies within [0, $(dj .phone.inner.w)]: from x to x + w $at" "jq -e '($2) as \$r | \$r != null and \$r.x >= -0.5 and (\$r.x + \$r.w) <= (.phone.inner.w + 0.5)' '$BASE/dom.json'"
}

# open-wide (03) — the open Duo held like a book, the inner display (design-p15 §1: 951 × 669 pt, page
# 867 × 635): `pose open,portrait` (the device's orientation named: a bare `open` keeps the last one,
# and turned-tall leaves it landscapeLeft), the isolation, the inner display's calibration (the fitted map recorded
# against the expected page = (951·(1−ry), 669·rx)); the page wide (≥ 700); both lines REGULAR, --pf-vw
# the page's width; a finger on the TopBar's focus button opens the iPad's IN-GRID sidebar (D15.2: 867
# tiles); a finger on the gear opens Settings as the iPad's POPOVER (its ✕ closes it); `stage-sheet`
# opens the template editor as the iPad's CENTRED sheet; no crash.
g_open_wide() {
  pose open,portrait
  isolate
  page_of open
  record "the open pose's page: $(jq -c . "$BASE/page.open.json")"
  check "the app is on the inner display held wide: page $(djc .phone.inner) — 700 or wider, wider than tall (the measured 867 × 635)" "[ \"\$(dj '.phone.inner.w >= 700 and .phone.inner.w > .phone.inner.h')\" = true ]"
  [ "$CK" = 1 ] || end_failed "not the wide inner display: nothing below means anything here"
  calibrate_on inner
  cal_against "the inner wide display's expected map, page = (951·(1−ry), 669·rx)" "951 * (1 - .ry)" "669 * .rx"
  dump
  judge_lines regular regular
  tap_rect "$(button "Focus pane")" "the TopBar's focus button"
  dump_until 4 '.phone.drawer.open == true' || true
  sleep 0.5
  dump
  keep_dump 03-sidebar
  judge_sidebar
  shot 03-open-wide-sidebar inner
  staged pane-close
  open_settings
  keep_dump 03-settings
  judge_popover
  shot 03-open-wide-settings inner
  close_settings
  staged stage-sheet
  dump
  keep_dump 03-sheet
  judge_centred
  shot 03-open-wide-sheet inner
  staged reset
  no_crash "after the open pose"
}

# turned-tall (04) — the open Duo turned (device landscapeLeft), the inner display tall (§1: 669 × 951
# pt, page 669 × 835): `pose open,landscapeLeft`, the isolation, the calibration (recorded against page =
# (669·rx, 951·ry − 82)); the page tall, 600 ≤ width < 700; the pane line COMPACT and the sheet line
# REGULAR; a finger on the focus button opens the DRAWER (as Apple's own split view declines to tile at
# 669 pt) and a finger on its scrim closes it; Settings the popover; the template sheet centred; no crash.
g_turned_tall() {
  local mid
  pose open,landscapeLeft
  isolate
  page_of open-tall
  record "the turned pose's page: $(jq -c . "$BASE/page.open-tall.json")"
  check "the app is on the inner display turned tall: page $(djc .phone.inner) — taller than wide, 600 ≤ width < 700 (the measured 669 × 835)" "[ \"\$(dj '.phone.inner.h > .phone.inner.w and .phone.inner.w >= 600 and .phone.inner.w < 700')\" = true ]"
  [ "$CK" = 1 ] || end_failed "not the tall inner display: nothing below means anything here"
  calibrate_on inner
  cal_against "the inner tall display's expected map, page = (669·rx, 951·ry − 82)" "669 * .rx" "951 * .ry - 82"
  dump
  judge_lines compact regular
  tap_rect "$(button "Focus pane")" "the TopBar's focus button"
  dump_until 4 '.phone.drawer.open == true' || true
  sleep 0.6
  dump
  keep_dump 04-drawer
  judge_drawer
  shot 04-turned-tall-drawer inner
  mid=$(dj '.phone.drawer.shell.y + .phone.drawer.shell.h / 2')
  tap_at "$(dj '.phone.inner.w - 40')" "$mid"
  dump_until 4 '.phone.drawer.open == false' || true
  check "a finger on the scrim closed the drawer (open $(dj .phone.drawer.open); the tap landed on $(jq -r '.hit // .target' "$BASE/down.json"))" "[ \"\$(dj .phone.drawer.open)\" = false ]"
  open_settings
  keep_dump 04-settings
  judge_popover
  shot 04-turned-tall-settings inner
  close_settings
  staged stage-sheet
  dump
  keep_dump 04-sheet
  judge_centred
  shot 04-turned-tall-sheet inner
  staged reset
  no_crash "after the turned pose"
}

# close-layout (05) — back to the outer display, and everything a finger opens there inside the page
# (D15.4, D15.5): `pose open,portrait`, the isolation (the page asserted wide), the inner calibration, a finger on the focus button opens
# the in-grid sidebar (staged, asserted), then — no `unstage` in between — `pose closed`: the open
# sidebar is the open DRAWER now (nothing was being edited), both lines COMPACT, --pf-vw the 382 page
# (100vw the 466 window, recorded); the outer display's calibration (recorded against page = (466·rx,
# 678·ry)); a finger drags the drawer's grip to the page's right edge — it stops at --pf-vw − 56 (326 at
# 382; a 100vw cap reaches 410, past the page) — inside [0, innerWidth]; a finger on the scrim closes it;
# Settings FILLS the page (its ✕ closes it), the template sheet FILLS the page, a long notice (the dump's
# probe, laid out by the shipping rule) and the unfolded spike panel — each inside [0, innerWidth]; no
# crash.
g_close_layout() {
  local gx gy r0 r1 mid
  pose open,portrait
  isolate
  [ "$(dj '.phone.inner.w >= 700 and .phone.inner.w > .phone.inner.h')" = true ] || inconclusive "staging: not the wide inner display after pose open,portrait (page $(djc .phone.inner))"
  calibrate_on inner
  dump
  tap_rect "$(button "Focus pane")" "the TopBar's focus button"
  dump_until 4 '.phone.drawer.open == true' || true
  sleep 0.5
  dump
  [ "$(dj '.phone.drawer.open and .phone.drawer.position != "absolute"')" = true ] || inconclusive "staging: the open pose's sidebar did not open (open $(dj .phone.drawer.open), $(dj .phone.drawer.position))"
  step record "staged: the in-grid sidebar open at $(djc .phone.inner)"
  pose closed
  safe_now
  sleep 0.5
  dump
  keep_dump 05-closed-drawer
  page_of closed-after-open
  record "the closed pose's page after the open one: $(jq -c . "$BASE/page.closed-after-open.json")"
  check "the app is back on the outer display: page $(djc .phone.inner) — narrower than 600, taller than wide (the measured 382 × 644)" "[ \"\$(dj '.phone.inner.w < 600 and .phone.inner.h > .phone.inner.w')\" = true ]"
  [ "$CK" = 1 ] || end_failed "not the outer display: nothing below means anything here"
  judge_lines compact compact
  judge_drawer
  record "the regular-width preference: $(dj .phone.drawer.regularOpen) (the user's tap at 867 opened it), the stored width $(dj .phone.drawer.width)"
  shot 05-closed-drawer outer
  calibrate_on outer
  cal_against "the outer display's expected map, page = (466·rx, 678·ry)" "466 * .rx" "678 * .ry"
  dump
  [ "$(dj .phone.drawer.open)" = true ] || inconclusive "the drawer closed during the calibration"
  gx=$(dj '.phone.drawer.grip.x + .phone.drawer.grip.w / 2')
  gy=$(dj '.phone.drawer.grip.y + .phone.drawer.grip.h / 2')
  r0=$(R "$gx" "$gy") || inconclusive "the grip ($gx, $gy) maps off the outer display"
  r1=$(R "$(dj '.phone.inner.w - 3')" "$gy") || inconclusive "the page's right edge maps off the outer display"
  sk_on outer "fdrag:$r0,$r1,80,600" >/dev/null
  sleep 1
  dump
  keep_dump 05-drawer-wide
  check "a finger dragging the drawer's grip to the page's right edge stops it at --pf-vw − 56 = $(dj '.phone.inner.w - 56') ($(dj .phone.drawer.shell.w) drawn, $(dj .phone.drawer.width) stored; a 100vw cap would reach $(dj '.phone.vw100 - 56'))" "jq -e '((.phone.drawer.shell.w - (.phone.inner.w - 56)) | fabs) <= 1' '$BASE/dom.json'"
  inside "the widened drawer" ".phone.drawer.shell"
  shot 05-closed-drawer-wide outer
  mid=$(dj '.phone.drawer.shell.y + .phone.drawer.shell.h / 2')
  tap_at "$(dj '.phone.inner.w - 20')" "$mid"
  dump_until 4 '.phone.drawer.open == false' || true
  check "a finger on the scrim closed the drawer (open $(dj .phone.drawer.open))" "[ \"\$(dj .phone.drawer.open)\" = false ]"
  open_settings
  keep_dump 05-settings
  check "Settings FILLS the page: $(djc '.phone.sheets.settings | {x, y, w}') at x 0, $(dj .phone.inner.w) wide, the phone sheet's #151515 ($(dj .phone.sheets.settingsBg))" "jq -e '.phone.sheets.settings as \$s | (\$s.x | fabs) <= 0.5 and ((\$s.w - .phone.inner.w) | fabs) <= 0.5 and .phone.sheets.settingsBg == \"rgb(21, 21, 21)\"' '$BASE/dom.json'"
  inside "Settings" ".phone.sheets.settings"
  shot 05-closed-settings outer
  close_settings
  staged stage-sheet
  dump
  keep_dump 05-sheet
  check "the template sheet FILLS the page: $(djc '.phone.sheets.tpl | {x, y, w}') at x 0, $(dj .phone.inner.w) wide, #151515 ($(dj .phone.sheets.tplBg))" "jq -e '.phone.sheets.tpl as \$t | (\$t.x | fabs) <= 0.5 and ((\$t.w - .phone.inner.w) | fabs) <= 0.5 and .phone.sheets.tplBg == \"rgb(21, 21, 21)\"' '$BASE/dom.json'"
  inside "the template sheet" ".phone.sheets.tpl"
  shot 05-closed-sheet outer
  staged reset
  dump
  inside "a long notice (the shipping .app-notice rule, the dump's probe)" ".phone.notice"
  nf unfold
  sleep 0.6
  dump
  keep_dump 05-spike
  inside "the unfolded spike panel" ".phone.spike.panel"
  shot 05-closed-spike outer
  nf fold
  no_crash "after the close"
}

# freset_all UDID — a lift on 0x32 and on each display the pose driver has looked up (a lift with no
# finger down is harmless; a finger left down holds every later tap hostage).
freset_all() {
  local id
  [ -x "$SIMKEYS" ] || return 0
  "$SIMKEYS" "$1" freset >/dev/null 2>&1 || true
  for id in $(jq -r '.[].screen' "$BASE/displays.json" 2>/dev/null || true); do
    SIMKEYS_SCREEN_ID="$id" "$SIMKEYS" "$1" freset >/dev/null 2>&1 || true
  done
}

# ---- the runner --------------------------------------------------------------------------------
gating_of() { local g; for g in "${GATING[@]+"${GATING[@]}"}"; do [ "$g" = "$1" ] && return 0; done; return 1; }
# run_group NAME FN — the group in a subshell (errexit on inside it, the subshell not in a checked
# context): its steps collected, then its file written from them the moment it ends.
run_group() {
  local name=$1 fn=$2 rc v
  GKEY="$(num_of "$name")-$name"
  STEPS="$BASE/steps.$GKEY"; HELPERS="$BASE/helpers.$GKEY"
  : >"$STEPS"; : >"$HELPERS"
  rm -f "$BASE/group-exit-1" "$BASE/group-exit-2"
  say "--- $name$(gating_of "$name" && echo ' (gating)' || echo ' (record)')"
  set +e
  ( set -e; GROUP=$name; "$fn" )
  rc=$?
  set -e
  # Only the group's own `end_failed` (1) or `inconclusive` (2) ends it with those codes on purpose;
  # the same code from anything else — a tool failing under set -e, an unbound variable under set -u —
  # is the body stopping, never a verdict (Phase 11's R19): its file gets a FAILED step for it.
  case "$rc" in
    1) [ -f "$BASE/group-exit-1" ] || rc=101 ;;
    2) [ -f "$BASE/group-exit-2" ] || rc=102 ;;
  esac
  if v=$(python3 "$H" group-file "$EV/groups/$GKEY.json" "$name" "$STEPS" "$HELPERS" "$rc" ""); then :; else v="FAIL (no group file: the judge failed)"; fi
  say "  → $name: $v"
  # Whatever a group left behind on the device: no finger down, on any display.
  [ -z "$U" ] || freset_all "$U"
}

# run_device GROUPS… — this run's own iPhone Duo, its logs, and the groups on it.
run_device() {
  local g
  U=""; DATA=""; STORE=""
  say "--- the check's own iPhone Duo ($DUO_RT, $RT_BUILD)"
  if make_device; then
    say "  $DEVNAME ($U) booted"
    : >"$LOG"
    xcrun simctl spawn "$U" log stream --style compact \
      --predicate 'process == "PromptFlow" AND (eventMessage CONTAINS "[pf-kb" OR eventMessage CONTAINS "[pf-shell" OR eventMessage CONTAINS "[pf-input")' >>"$LOG" 2>/dev/null &
    LOGPID=$!
    xcrun simctl spawn "$U" log stream --style compact --predicate 'process == "PromptFlow"' >>"$EV/app-log-all.txt" 2>/dev/null &
    LOGALLPID=$!
    sleep 2
  else
    note "could not create and boot the iPhone Duo device (its groups are INCONCLUSIVE: no device)"
    U=""
  fi
  for g in "$@"; do
    run_group "$g" "g_${g//-/_}"
    if [ "$g" = launch ]; then
      [ -f "$BASE/data" ] && { DATA=$(cat "$BASE/data"); STORE="$DATA/$LEAF"; }
      [ -f "$BASE/pid0" ] && PID0=$(cat "$BASE/pid0")
    fi
  done
  [ -n "$DATA" ] && [ -f "$DATA/spike.jsonl" ] && cp "$DATA/spike.jsonl" "$EV/spike.jsonl"
  return 0
}

body() {
  say "Phase 15 check — app $(basename "$APP") built from $SHA, its own iPhone Duo on $DUO_RT ($RT_BUILD), Xcode at $DEVELOPER_DIR ($X_BUILD), gating [${GATING[*]+${GATING[*]}}]"
  echo "app $APP, built from $SHA; Xcode $DEVELOPER_DIR ($X_BUILD); gating [${GATING[*]+${GATING[*]}}]; $(date)" >>"$EV/evidence.txt"
  say "--- build the driver"
  # Built with DEVELOPER_DIR's swiftc; at run time DEVELOPER_DIR makes simkeys load that Xcode's own
  # SimulatorKit (Contents/SharedFrameworks in Xcode 27).
  swiftc -O "$REPO/scripts/simkeys.swift" -o "$SIMKEYS" 2>&1 | grep -v warning || true
  [ -x "$SIMKEYS" ] || { echo "FAILED: simkeys did not build" >&3; return 1; }
  PID0=""
  run_group sdk g_sdk
  run_device launch safe-outer open-wide turned-tall close-layout
  probes
  : >"$EV/BODY_DONE"
}

# probes — the numbers this run measured (each pose's page, the first safe record, the window-controls
# trace), into probes.json, and the pages into duo-pages.sim.json — in the evidence only: 15.5's
# --commit-pages writes docs/mobile/phase15/duo-pages.sim.json, keyed by device AND pose.
probes() {
  local files="" p
  for p in "$BASE"/page.*.json; do [ -f "$p" ] && files="$files $p"; done
  {
    echo "{"
    echo "\"pages\": $(if [ -n "$files" ]; then jq -s '.' $files; else echo '[]'; fi),"
    echo "\"firstSafe\": $(cat "$BASE/screen.json" 2>/dev/null || echo null),"
    echo "\"chrome\": $(python3 "$H" chrome-lines "$LOG" 2>/dev/null | jq -c 'last' 2>/dev/null || echo null),"
    echo "\"runtime\": \"$DUO_RT ($RT_BUILD)\""
    echo "}"
  } >"$EV/probes.json"
  jq . "$EV/probes.json" >/dev/null 2>&1 || note "probes.json is not valid JSON (a probe did not run to its end)"
  # shellcheck disable=SC2086
  if [ -n "$files" ]; then jq -s '{schema: 1, pages: .}' $files >"$EV/duo-pages.sim.json"; fi
}

# finish — the summary from the group files and the gating list only, then the verdict line.
finish() {
  local rc
  echo
  say "--- summary"
  rc=$(python3 "$H" summary "$EV" "${GATING[*]+${GATING[*]}}" $GROUP_KEYS) || rc=1
  cat "$EV/summary.txt"
  case "$rc" in
    0) say "PHASE 15 CHECK PASSED (gating: ${GATING[*]+${GATING[*]}})" ;;
    2) say "PHASE 15 CHECK INCONCLUSIVE — re-run it, never count it" ;;
    *) say "PHASE 15 CHECK FAILED" ;;
  esac
  return "$rc"
}

# PF_P15_SELFTEST=summary:<dir>: the REAL summary over synthetic evidence — <dir>'s group files and
# its BODY_DONE (when there) — the gating list already read from <dir>/gating.json by read_gating.
selftest() {
  local dir=${SELFTEST#summary:}
  if [ -d "$dir/groups" ]; then cp "$dir"/groups/*.json "$EV/groups/" 2>/dev/null || true; fi
  [ -f "$dir/BODY_DONE" ] && : >"$EV/BODY_DONE"
  local rc=0
  finish || rc=$?
  echo "exit $rc"
  return "$rc"
}

# The body runs in THIS shell, so the EXIT trap sees what it set up. Its last command is one line, so a
# save to this file mid-run never has bash read stray text (Phase 3's lesson).
exec > >(tee "$BASE/transcript.log") 2>&1
exec 3>&1
{ if [ -n "$SELFTEST" ]; then selftest; else body; finish; fi; exit $?; }
