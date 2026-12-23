#!/bin/bash
# The Phase 13 check, UNATTENDED: the iPhone in the SIMULATOR (design-p13 §8.2) — the portrait lock
# as the built app's Info.plist states it and as UIKit loaded it, the page inside the safe area, the
# TopBar's fit, the full-screen sheets and the field follow, Phase 12's keyboard on a phone, Phase
# 11's swipe and touch on a phone, the focus pane as a left drawer, the pairing card — on an iPhone
# Air simulator device the check CREATES for itself and deletes. Driven by FINGERS (simkeys' `tap:`,
# `hold:`, `fdown` / `fmove` / `fup` / `fdrag`) and DARWIN NOTIFICATIONS (`notifyutil -p
# com.ryandiv.promptflow-mobile.spike.<cmd>`, the debug harness's command channel); after `hwkb:off`
# no HID key is ever sent. Read back from the native `[pf-kb]` / `[pf-shell]` traces, the spike
# recorder's records (`safe`, `kb`, `kb-settle`, `pointerdown`, `touch`, `strip`, …), the harness's
# `dom` dump (its `phone` section) and the throwaway store (sqlite3 -readonly). Never Ryan's store,
# keychain, hub or devices; no network at all (the store is never paired).
#
#   PF_SIM_APP=<a DEBUG simulator .app built from a worktree at the commit under test> \
#     [PF_SIM_SHA=…] [PF_P13_SE=1] scripts/sim-phone-check.sh [--save-shots] [--commit-pages]
#
#   PF_SIM_SHA       the commit the app was built from (transcript, README)
#   PF_P13_SE=1      also repeat launch, safe, topbar, sheets and drawer on an iPhone SE (2nd
#                    generation) device created on the iOS 26.4 runtime — RECORD-ONLY, never gating;
#                    its page is P13-2's second row
#   --save-shots     copy the shots, half size as 128-colour palette PNGs, and a README to
#                    docs/mobile/phase13/ — never a gating condition (the `shots` group judges the
#                    set in the evidence on every run)
#   --commit-pages   write this run's measured pages (P13-2) to docs/mobile/phase13/phone-pages.sim.json
#                    — committed ONLY by this explicit flag (C1); every other run compares with the
#                    committed file and prints a (record) line on any difference
#   PF_P13_SELFTEST  summary:<dir> — the check's REAL gating-file reader and summary over synthetic
#                    evidence in <dir> (its `gating.json`, `groups/*.json` and an optional `BODY_DONE`),
#                    with no simulator, app or repo file touched; prints the run's exit code and exits
#                    with it through the same EXIT trap. src/spike/phase13Check.test.ts pins its cases.
#   PF_SIM_UDID      is REFUSED (exit 2): this check never takes a device, it makes its own.
#
# Exit 0 the body ran to its end (BODY_DONE) and every GATING group passed; 1 a gating group FAILED or
# did not run (a gating group with no file is `not run`, a FAIL), a group's verdict disagreeing with its
# own steps, or the body did not run to its end (with `"gating": []` too); 2 INCONCLUSIVE — the harness
# could not trust its device, its calibration or its staging, or a gating group judged nothing — or a
# refusal (a rail, a gating file missing, unreadable, not schema 1 or naming no group): never green,
# never retried inside a run. FAIL beats INCONCLUSIVE. Each step prints `ok:`, `FAILED:`,
# `INCONCLUSIVE:` or `(record)`; a group that does not gate prints `(record)` in the summary.
#
# THE RUNNER (design-p13 §8.2): each group writes `groups/<nn>-<name>.json` — {name, verdict, reason,
# steps: [{name, status}], helpers: [{cmd, status}]} — the moment it ends; its verdict comes from its
# COUNTED steps (a `record` step never counts): any FAILED → FAIL, else any INCONCLUSIVE →
# INCONCLUSIVE, else an `ok` → pass, else INCONCLUSIVE ("judged nothing"). A group writes its
# measurement to the evidence BEFORE it judges, and judges each clause as a step of its own: a FAILED
# clause does not stop the next; a clause that needs an earlier one is INCONCLUSIVE "not reached". A
# step whose TARGET is missing from the dump ends its group FAILED (the judge); a present target the
# finger missed ends it INCONCLUSIVE. No group's verdict gates another's: a group with no app or no
# calibration is INCONCLUSIVE, never skipped. summary.txt and the exit code are built ONLY from the
# group files, the gating file and BODY_DONE.
#
# Groups, in this order (the numbers are names): plist (00, on the host, before anything is
# installed), launch (01), safe (02), topbar (05), sheets (06), keyboard (07), caret (15), swipe (09), touch (10),
# drawer (14), pair (11, a second launch on an EMPTY leaf; it terminates the app), shots (12, on the
# host); then the SE repeat under PF_P13_SE=1; then the summary. Between `pair` and `shots`,
# `foreign_paste` records what a paste of another app's text does: no group, never judged. docs/mobile/phase13-gating.json
# lists the ones that gate (each step's commit adds its groups; from C9 every group — vitest pins it).
# ISOLATION: every group that drives the running app (safe … pair) starts with `viewport-restore`
# FIRST, then `reset`, `blur`, `pane-close`, `unpin-members`, `font-reset`, `unstage` (which also
# returns the outline to the top of its range, C2), `fold` and `safe`, and a dump that must show
# portrait, no sheet, no menu, no soft keyboard, the drawer closed (its state), the default font, the
# web view's frame the screen's and the page the committed portrait page within 1 px (for `safe`,
# which judges the page itself, recorded) — else that group is INCONCLUSIVE, the dump named. plist and
# shots judge files on the host and send nothing; launch's isolation is its own fresh start.
#
# Rails, as scripts/sim-shell-check.sh's and Phase 12's: refuses any *ALLOW_REMOTE_SYNC (judged on
# grep's own status over the variables' NAMES) and PF_SIM_UDID; unsets every inherited SIMCTL_CHILD_*;
# refuses while Simulator.app or Device Hub runs, and never opens either; refuses an app that is not
# com.ryandiv.promptflow-mobile, and a release build (the debug-only `[pf-shell] main menu configured`
# line must appear); its OWN devices (`pf-p13-<ts>`, iPhone Air on iOS 26.5; `pf-p13se-<ts>`, iPhone
# SE (2nd generation) on iOS 26.4), each created, booted, its boot time stamped, its appearance pinned
# light and iOS's slide-to-type card suppressed before its first keyboard, and shut down and deleted
# in the clean-up, on a failure too; never the shared iPhone Air devices or "SPARC Fleet QA", and any
# id matching a physical device's prefix is refused; a throwaway store leaf p13-<ts>.sqlite launched
# with PROMPTFLOW_STORE, PROMPTFLOW_SPIKE=1 and PROMPTFLOW_DEMO_SEED=1, and for `pair` an EMPTY one.
# The one write to the simulator's pasteboard from outside (`foreign_paste`) comes after another look
# for Simulator.app, which would sync it with this Mac's.
# FAILED lines and the evidence path go to the transcript on fd 3. Every log reader splits on "\n"
# only. A helper's own exit status counts: a judge (python) that fails is its group's FAIL; a simkeys,
# simctl or notifyutil failure is its INCONCLUSIVE.
#
# Evidence: target/sim-phone-check/<ts>/ — transcript.log, evidence.txt, judgement.txt (every step of
# every group), summary.txt, groups/, probes.json (P13-2, -3, -7, -8, -9, -10), phone-pages.sim.json,
# spike.jsonl, app-log.txt ([pf-kb] / [pf-shell] / [pf-input] lines), app-log-all.txt (the app's whole
# unified log), the dumps the isolation named, and the full-size shots.
set -euo pipefail

# The groups (design-p13 §8.2), in run order.
ALL_GROUPS=(plist launch safe topbar sheets keyboard caret swipe touch drawer pair shots)
# The groups the SE repeat runs (record-only).
SE_GROUPS=(launch safe topbar sheets drawer)
num_of() {
  case "$1" in
    plist) echo 00 ;; launch) echo 01 ;; safe) echo 02 ;; topbar) echo 05 ;; sheets) echo 06 ;; keyboard) echo 07 ;;
    swipe) echo 09 ;; touch) echo 10 ;; pair) echo 11 ;; shots) echo 12 ;; drawer) echo 14 ;; caret) echo 15 ;; *) echo 99 ;;
  esac
}
# The groups' files in run order (the summary reads them in this order).
GROUP_KEYS="00-plist 01-launch 02-safe 05-topbar 06-sheets 07-keyboard 15-caret 09-swipe 10-touch 14-drawer 11-pair 12-shots"

# What later commits switch on (design-p13 §10) — each a step that is RECORDED until its commit builds
# the thing it judges, so this commit's run neither fails for it nor pretends to judge it:
#   ROUTES_FROM_C6  Pin to Focus / Unpin from Focus / Add Note (C6, D13.13; built in the row menu, on the
#                   iPhone's keyboard bar since Ryan's 2026-12-04, 95c265c): the `touch` group's pin and
#                   note steps — ON since C6, which built them
#   SCENE_FROM_C8   the scene configuration (C8, D13.16): `launch`'s scene-log guard — ON since C8,
#                   which added the configuration
#   WC_GUARD        D13.9's guard, only if P13-3 read a non-zero `chrome left` (C2): `safe` then requires
#                   NO `[pf-shell] chrome left=` line and `phone.wcLeft` 0
ROUTES_FROM_C6="1"
SCENE_FROM_C8="1"
WC_GUARD=""

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BUNDLE=com.ryandiv.promptflow-mobile
SELFTEST="${PF_P13_SELFTEST:-}"
SE="${PF_P13_SE:-}"
SHA="${PF_SIM_SHA:-unknown}"
GATING_FILE="$REPO/docs/mobile/phase13-gating.json"
PAGES_FILE="$REPO/docs/mobile/phase13/phone-pages.sim.json"
NOTIFY_PREFIX=com.ryandiv.promptflow-mobile.spike.
AIR_TYPE=com.apple.CoreSimulator.SimDeviceType.iPhone-Air
AIR_RT=com.apple.CoreSimulator.SimRuntime.iOS-26-5
SE_TYPE=com.apple.CoreSimulator.SimDeviceType.iPhone-SE--2nd-generation-
SE_RT=com.apple.CoreSimulator.SimRuntime.iOS-26-4
# Devices this check never touches (design-p13 §8.2): the shared iPhone Air devices (26.5, 26.4).
SHARED_PHONES="F9F6FD1C-5EB1-4BBD-B5E6-80DF4BCE31ED EA4A6D89-20F0-4108-8ACE-2D23582A3C19"
SAVE_SHOTS=""
COMMIT_PAGES=""
for arg in "$@"; do
  case "$arg" in
    --save-shots) SAVE_SHOTS=1 ;;
    --commit-pages) COMMIT_PAGES=1 ;;
    *) printf 'sim-phone-check: unknown argument %s\n' "$arg" >&2; exit 2 ;;
  esac
done

die() { printf 'sim-phone-check: %s\n' "$*" >&2; exit 2; }

# ---- rails (judged before anything starts; each refusal exits 2 and names its rail) ----------
if grep -q 'ALLOW_REMOTE_SYNC$' < <(compgen -e); then die "an ALLOW_REMOTE_SYNC variable is set — this check reaches no hub at all"; fi
[ -z "${PF_SIM_UDID+x}" ] || die "PF_SIM_UDID is set — this check never takes a device: it creates its own (design-p13 §8.2)"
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

if [ -n "$SELFTEST" ]; then
  [[ "$SELFTEST" =~ ^summary:/.+$ ]] || die "PF_P13_SELFTEST is summary:<absolute dir>"
  [ -d "${SELFTEST#summary:}" ] || die "PF_P13_SELFTEST=summary: names no directory"
  read_gating "${SELFTEST#summary:}/gating.json"
  APP=""
else
  APP="${PF_SIM_APP:?set PF_SIM_APP to a debug simulator build of the commit under test}"
  read_gating "$GATING_FILE"
  if pgrep -x Simulator >/dev/null; then die "Simulator.app is running — quit it first (the check drives the simulator headlessly)"; fi
  # Xcode 27's Device Hub runs as DeviceHub.app/Contents/MacOS/DevicesTrampoline (and DeviceHub): no
  # process is named "Device Hub", so its executables' path is what is matched (step 15.1).
  if pgrep -f '/DeviceHub\.app/Contents/MacOS/' >/dev/null; then die "Device Hub is running — quit it first"; fi
  for t in sqlite3 swiftc plutil; do command -v "$t" >/dev/null || die "this needs $t"; done
  python3 -c 'from PIL import Image; Image.Quantize.MAXCOVERAGE' 2>/dev/null || die "the shots group needs Pillow 9.1 or later (python3 -m pip install --user pillow)"
  [ -d "$APP" ] || die "no app at $APP"
  [ "$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$APP/Info.plist")" = "$BUNDLE" ] || die "$APP is not $BUNDLE"
  xcrun simctl list devicetypes | grep -q "($AIR_TYPE)" || die "no iPhone Air device type"
  xcrun simctl list runtimes | grep -q "$AIR_RT" || die "no iOS 26.5 simulator runtime"
fi

TS=$(date +%Y%m%d-%H%M%S)
BASE=$(mktemp -d "${TMPDIR:-/tmp}/pf-p13-check.XXXXXX")
BASE=$(cd "$BASE" && pwd -P)
EV="$REPO/target/sim-phone-check/$TS"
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
LEAF=""
CAL=""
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
  if [ -f "$BASE/fg.pid" ]; then kill "$(cat "$BASE/fg.pid")" 2>/dev/null; sleep 0.3; fi
  [ -n "$LOGPID" ] && kill "$LOGPID" 2>/dev/null
  [ -n "$LOGALLPID" ] && kill "$LOGALLPID" 2>/dev/null
  local d name
  while read -r d name; do
    [ -n "$d" ] || continue
    case "$d" in 4ACFB26F*|4CE17E70*|00008*) continue ;; esac
    [ -x "$SIMKEYS" ] && "$SIMKEYS" "$d" freset >/dev/null 2>&1
    xcrun simctl terminate "$d" "$BUNDLE" >/dev/null 2>&1
    xcrun simctl uninstall "$d" "$BUNDLE" >/dev/null 2>&1
    # The device is this run's own: its name says so; a shared one is never touched.
    if xcrun simctl list devices | grep -q "$name ($d)"; then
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

# ---- the helper (python for the JSON, the fit, the screenshots and the summary) --------------
cat >"$H" <<'PY'
# -*- coding: utf-8 -*-
# The phone check's helper (scripts/sim-phone-check.sh writes it out as h.py): the JSON reads,
# the calibration's fit, the screenshot reads, the topbar judge and the runner's summary. Every
# log reader splits on "\n" only (JSON.stringify leaves U+2028 raw; Phase 3's lesson), and opens
# its file with newline="", so a bare "\r" never splits a line either (a since-index taken here
# stays in step with a bash `grep` reader of the same file).
import json, math, os, re, struct, sys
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

def kv(s):
    d = {}
    for part in s.split():
        k, _, v = part.partition("=")
        d[k] = float(v) if re.fullmatch(r"-?[0-9.]+", v) else v
    return d

KB = re.compile(r"\[pf-kb\] (show|change|hide) ((?:[A-Za-z]+=\S+ ?)+)")
SAFE = re.compile(r"\[pf-shell\] safe ((?:[A-Za-z-]+=\S+ ?)+)")
CHROME = re.compile(r"\[pf-shell\] chrome left=(\S+) top_overlap=(\S+) raw=(\[[^\]]*\])")

def bmp(path):
    with open(path, "rb") as f:
        b = f.read()
    off = struct.unpack_from("<I", b, 10)[0]
    w, h = struct.unpack_from("<ii", b, 18)
    bpp = struct.unpack_from("<H", b, 28)[0]
    if bpp not in (24, 32):
        sys.exit(1)
    n = bpp // 8
    stride = ((w * bpp + 31) // 32) * 4
    H = abs(h)
    def px(x, y):
        row = (H - 1 - y) if h > 0 else y
        base = off + row * stride + x * n
        # BMP stores B, G, R(, A)
        return b[base + 2], b[base + 1], b[base]
    def lum(x, y):
        row = (H - 1 - y) if h > 0 else y
        base = off + row * stride + x * n
        s = sorted(b[base: base + n])
        return (s[0] + s[1] + s[2]) / 3 if n == 3 else (s[1] + s[2]) / 2
    return w, H, px, lum

# The verdict a group's counted steps give (design-p13 §8.2's runner rules): a `record` step never
# counts; any FAILED → FAIL; else any INCONCLUSIVE → INCONCLUSIVE; else at least one ok → pass;
# else INCONCLUSIVE ("judged nothing").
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
elif cmd == "all-since":               # all-since PATH N TYPE → a JSON array
    print(json.dumps([r for r in records(sys.argv[2], int(sys.argv[3])) if r.get("type") == sys.argv[4]]))
elif cmd == "since":                   # since PATH N → every record after line N, a JSON array
    print(json.dumps(list(records(sys.argv[2], int(sys.argv[3])))))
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
elif cmd == "settle-since":            # settle-since PATH N → the first keyboard-event `kb-settle` after N
    for r in records(sys.argv[2], int(sys.argv[3])):
        if r.get("type") == "kb-settle" and r.get("seq") is not None:
            print(json.dumps(r)); sys.exit(0)
    sys.exit(1)
elif cmd == "touch-down":              # touch-down PATH N → the first touch pointerdown after N
    for r in records(sys.argv[2], int(sys.argv[3])):
        if r.get("type") == "pointerdown" and r.get("pointerType") == "touch":
            print(json.dumps(r)); sys.exit(0)
    sys.exit(1)
elif cmd == "kb-lines":                # kb-lines LOG N → the [pf-kb] show/change/hide traces after line N
    out = []
    for l in lines(sys.argv[2], int(sys.argv[3])):
        for m in KB.finditer(l):
            d = {"phase": m.group(1)}
            d.update(kv(m.group(2)))
            out.append(d)
    print(json.dumps(out))
elif cmd == "safe-lines":              # safe-lines LOG N → the [pf-shell] safe traces after line N
    out = []
    for l in lines(sys.argv[2], int(sys.argv[3])):
        for m in SAFE.finditer(l):
            out.append(kv(m.group(1)))
    print(json.dumps(out))
elif cmd == "chrome-lines":            # chrome-lines LOG → every [pf-shell] chrome trace
    out = []
    for l in lines(sys.argv[2], 0):
        for m in CHROME.finditer(l):
            out.append({"left": m.group(1), "top_overlap": m.group(2), "raw": m.group(3)})
    print(json.dumps(out))
elif cmd == "calibrate":               # calibrate JSON → the portrait map, its residual and the held-out error
    # design-p13 §8.2 *Taps*: three taps solved by least squares per axis — x = sx·rx + bx,
    # y = sy·ry + by (four unknowns, six equations, so the residual is not zero by construction) —
    # and a fourth, held out, compared with its prediction.
    d = json.loads(sys.argv[2])
    fit, held = d["fit"], d["held"]
    def ls(pairs):
        n = len(pairs)
        mx = sum(r for r, _ in pairs) / n
        my = sum(p for _, p in pairs) / n
        sxx = sum((r - mx) ** 2 for r, _ in pairs)
        s = sum((r - mx) * (p - my) for r, p in pairs) / sxx
        return s, my - s * mx
    sx, bx = ls([(t["rx"], t["x"]) for t in fit])
    sy, by = ls([(t["ry"], t["y"]) for t in fit])
    res = [((sx * t["rx"] + bx) - t["x"]) ** 2 + ((sy * t["ry"] + by) - t["y"]) ** 2 for t in fit]
    rms = math.sqrt(sum(res) / len(res))
    hx, hy = sx * held["rx"] + bx, sy * held["ry"] + by
    err = math.hypot(hx - held["x"], hy - held["y"])
    print(json.dumps({"sx": sx, "bx": bx, "sy": sy, "by": by, "rms": round(rms, 3), "held": round(err, 3)}))
elif cmd == "point":                   # point X Y CALJSON → "rx,ry" for a page point
    c = json.loads(sys.argv[4])
    x, y = float(sys.argv[2]), float(sys.argv[3])
    print(f"{(x - c['bx']) / c['sx']:.4f},{(y - c['by']) / c['sy']:.4f}")
elif cmd == "band":                    # band BMP Y0 Y1 → the mean luminance of rows Y0–Y1 (fractions of the screen), x 30–70 %
    # Phase 12's metric (each pixel the mean of the middle two of its sorted bytes, every 4th pixel),
    # its rows as arguments: the phone's TopBar rows (design-p13 §8.2 *A system banner*).
    w, H, px, lum = bmp(sys.argv[2])
    y0, y1 = float(sys.argv[3]), float(sys.argv[4])
    tot = cnt = 0
    for y in range(int(H * y0), max(int(H * y1), int(H * y0) + 1), 4):
        for x in range(int(w * 0.30), int(w * 0.70), 4):
            tot += lum(x, y); cnt += 1
    print(round(tot / max(cnt, 1), 1))
elif cmd == "pixels":                  # pixels BMP SCREENW JSON[[x,y,label],…] (screen pt) → [{label, x, y, rgb}]
    w, H, px, lum = bmp(sys.argv[2])
    k = w / float(sys.argv[3])
    out = []
    for x, y, label in json.loads(sys.argv[4]):
        X, Y = min(w - 1, max(0, int(round(x * k)))), min(H - 1, max(0, int(round(y * k))))
        out.append({"label": label, "x": x, "y": y, "rgb": list(px(X, Y))})
    print(json.dumps(out))
elif cmd == "bmp-size":                # bmp-size BMP → "w h"
    w, H, px, lum = bmp(sys.argv[2])
    print(w, H)
elif cmd == "topbar-expect":           # topbar-expect FONT W N WCLEFT → 16 × topbarFitScale(topbarScale(font), W, the pills' em, max(14, wcLeft))
    # design-p13 §4.1.1's formula over the strip's two pills (2026-12-19), re-derived here from the
    # mockup's numbers, never read from the page: 8px between the strip's three parts, 14px on the right,
    # and in em of the pills' font (1.35 of the strip's from 420px of page, 1.18 below) ‹ › ⌂ 3.516, then
    # Undo, Redo and their rule, the sidebar, the eye, Templates, the cloud (a 10th button) and the gear.
    font, w, n, wc = float(sys.argv[2]), float(sys.argv[3]), int(float(sys.argv[4])), float(sys.argv[5])
    s = min(max(font / 14, 1), 1.8)
    sync = n >= 10
    right = 0.66 + 0.611 + 0.9 + 0.605 + 0.9 + 0.92 + 0.55 + 1.04 + 0.7 + 1.04 + 0.45 + (0.52 + 0.42 + 1.016 + 0.28 + 0.52 if sync else 1.04) + 0.506
    em = (3.516 + right) * (1.35 if w >= 420 else 1.18)
    avail = w - (max(14.0, wc) + 14 + 2 * 8)
    fit = s if not (avail > 0) else min(s, avail / (em * 16))
    print(round(16 * fit, 3))
elif cmd == "shrink":                  # shrink SRC DST → a half-size 128-colour palette PNG
    from PIL import Image
    im = Image.open(sys.argv[2]).convert("RGB")
    im = im.resize((im.width // 2, im.height // 2), Image.LANCZOS)
    im.quantize(colors=128, method=Image.Quantize.MAXCOVERAGE, dither=Image.Dither.NONE).save(sys.argv[3], optimize=True)
elif cmd == "png-size":                # png-size PNG → "w h"
    with open(sys.argv[2], "rb") as f:
        b = f.read(32)
    print(*struct.unpack(">II", b[16:24]))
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
    # design-p13 §8.2: built ONLY from the group files and the gating list, never the transcript.
    # Exit 0 needs BODY_DONE and a pass from every gating group; a gating group with no file is
    # `not run`, a FAIL; FAIL beats INCONCLUSIVE; a verdict that disagrees with its steps is that
    # group's FAIL; no BODY_DONE is 1 whatever gates.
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
        key = fn[:-5]
        files[key] = g
    rows, worst = [], 0
    rank = {"pass": 0, "INCONCLUSIVE": 2, "FAIL": 1}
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
        name = key.split("-", 1)[1] if re.match(r"^(se-)?[0-9]{2}-", key) else key
        se = key.startswith("se-")
        if se:
            name = "se:" + key.split("-", 2)[2]
        gates = (not se) and name in gating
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
# missing TEXT — the judge's FAIL: the step's TARGET is not in the dump; the group ends FAILED.
missing() { step FAILED "missing target: $*"; : >"$BASE/group-exit-1"; exit 1; }
# end_failed TEXT — a FAILED clause nothing after it can be judged without: the group ends FAILED.
end_failed() { step FAILED "$*"; : >"$BASE/group-exit-1"; exit 1; }
# helper_failed CMD STATUS — a simkeys / simctl / notifyutil failure mid-group: its INCONCLUSIVE.
helper_failed() {
  jq -cn --arg c "$1" --argjson s "$2" '{cmd: $c, status: $s}' >>"$HELPERS"
  inconclusive "the helper '$1' exited $2"
}

# sk STEP… — simkeys on this run's device; a failure is the group's INCONCLUSIVE.
sk() {
  local out st
  if out=$("$SIMKEYS" "$U" "$@" 2>&1); then st=0; else st=$?; fi
  [ "$st" = 0 ] || helper_failed "simkeys $*" "$st"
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
log_count() { python3 "$H" count "$LOG"; }
SHOTS_FILE="$EV/.shots"
: >"$SHOTS_FILE"
shot() { xcrun simctl io "$U" screenshot "$EV/$SHOT_PREFIX$1.png" >/dev/null 2>&1 && echo "$SHOT_PREFIX$1" >>"$SHOTS_FILE"; return 0; }
SHOT_PREFIX=""
container() {
  local c
  c=$(xcrun simctl get_app_container "$U" "$BUNDLE" data) || return 1
  DATA="$c/Library/Application Support/$BUNDLE"
  STORE="$DATA/$LEAF"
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
sj() { jq -r "$1" "$BASE/settle.json"; }
# keep_dump NAME — the dump as it is now, into the evidence (the isolation names it).
keep_dump() { cp "$BASE/dom.json" "$EV/$NAME_PREFIX$1.dom.json" 2>/dev/null || true; }
NAME_PREFIX=""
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
# viewport CMD — `viewport-375` / `viewport-restore`, then its `viewport` record into $BASE/viewport.json.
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
# R X Y — a page point as simkeys' screen ratios, through this run's calibration.
R() { python3 "$H" point "$1" "$2" "$CAL"; }
need_cal() { [ -n "$CAL" ] || inconclusive "no calibration"; }
# tap_at X Y HIT [ROW] — a finger tap at a page point; its touch pointerdown must name HIT (the
# recorder's first-match TAP_TARGETS selector; "-" accepts any) and, given, ROW: else INCONCLUSIVE.
tap_at() {
  local x=$1 y=$2 want=$3 row=${4:-} n down hit at
  need_cal
  n=$(jl_count)
  sk "tap:$(R "$x" "$y")" >/dev/null
  sleep 0.6
  down=$(python3 "$H" touch-down "$(jl)" "$n") || { sleep 0.6; down=$(python3 "$H" touch-down "$(jl)" "$n") || inconclusive "the tap at ($x, $y) never reached the page"; }
  hit=$(echo "$down" | jq -r '.hit // "null"')
  at=$(echo "$down" | jq -r '.row // "null"')
  if [ "$want" != "-" ] && [ "$hit" != "$want" ]; then inconclusive "the tap meant for $want at ($x, $y) landed on $hit"; fi
  if [ -n "$row" ] && [ "$at" != "$row" ]; then inconclusive "the tap meant for row $row landed in row $at"; fi
  echo "$down" >"$BASE/down.json"
}
# tap_rect RECTJSON HIT — a tap at a rect's centre.
tap_rect() {
  local r=$1
  [ -n "$r" ] && [ "$r" != null ] || missing "${3:-a target} (no rect in the dump)"
  tap_at "$(echo "$r" | jq '.x + .w / 2')" "$(echo "$r" | jq '.y + .h / 2')" "$2"
}
# button LABEL — the TopBar button's rect by its aria-label, from the dump (null when absent).
button() { jq -c --arg l "$1" '[.phone.topbar.buttons[]? | select(.label == $l)][0].rect // empty' "$BASE/dom.json"; }
# kb_wait N PHASE SECS [soft] — a `kb` record of PHASE (or `any`) after line N → $BASE/kb.json.
kb_wait() {
  local n=$1 phase=$2 secs=$3 soft=${4:-} i
  for i in $(seq 1 $((secs * 5))); do
    if python3 "$H" kb-since "$(jl)" "$n" "$phase" $soft >"$BASE/kb.json" 2>/dev/null; then return 0; fi
    sleep 0.2
  done
  return 1
}
settle_wait() {
  local n=$1 i
  for i in $(seq 1 15); do
    if python3 "$H" settle-since "$(jl)" "$n" >"$BASE/settle.json" 2>/dev/null; then return 0; fi
    sleep 0.2
  done
  return 1
}
# kb_line N PHASE [first] — the LAST (or FIRST) [pf-kb] trace of PHASE after app-log line N (3 s).
kb_line() {
  local n=$1 phase=$2 pick=${3:-last} i out
  for i in $(seq 1 15); do
    out=$(python3 "$H" kb-lines "$LOG" "$n" | jq -c --arg p "$phase" --arg k "$pick" '[.[] | select($p == "any" or .phase == $p)] | (if $k == "first" then first else last end) // empty')
    if [ -n "$out" ]; then echo "$out"; return 0; fi
    sleep 0.2
  done
  return 1
}
# soft_line_since N — whether a `[pf-kb] … soft=1` trace came after app-log line N (3 s).
soft_line_since() {
  local i
  for i in $(seq 1 15); do
    [ "$(python3 "$H" kb-lines "$LOG" "$1" | jq '[.[] | select(.soft == 1)] | length')" -gt 0 ] && return 0
    sleep 0.2
  done
  return 1
}
soft_up() { python3 "$H" last-since "$(jl)" 0 kb 2>/dev/null | jq -e '.soft == true and .phase != "hide"' >/dev/null 2>&1; }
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

# ---- the run's device, the banner, the calibration -------------------------------------------
# make_device KIND (air | se) — this run's OWN simulator device, created, booted, its boot time
# stamped the moment `bootstatus -b` returns (banner_clear's clock), its appearance pinned light (so a
# system banner reads light to the band), and iOS's slide-to-type card suppressed before its first
# keyboard (design-p13 §8.2, platform m6). Its UDID and name go to $BASE/devices for the clean-up.
make_device() {
  local type rt
  case "$1" in
    air) type=$AIR_TYPE; rt=$AIR_RT; DEVNAME="pf-p13-$TS" ;;
    se) type=$SE_TYPE; rt=$SE_RT; DEVNAME="pf-p13se-$TS" ;;
  esac
  U=$(xcrun simctl create "$DEVNAME" "$type" "$rt") || { U=""; return 1; }
  case "$U" in 4ACFB26F*|4CE17E70*|00008*) U=""; return 1 ;; esac
  case " $SHARED_PHONES " in *" $U "*) U=""; return 1 ;; esac
  echo "$U $DEVNAME" >>"$BASE/devices"
  echo "device: $DEVNAME ($U) created — $type, $rt" >>"$EV/evidence.txt"
  xcrun simctl bootstatus "$U" -b >/dev/null 2>&1 || return 1
  date +%s >"$BASE/boot_t"
  if xcrun simctl ui "$U" appearance light >/dev/null 2>&1; then
    echo "device: appearance pinned light" >>"$EV/evidence.txt"
  else
    echo "device: the appearance could NOT be pinned light — banner_clear's band assumes a light banner" >>"$EV/evidence.txt"
  fi
  if xcrun simctl spawn "$U" defaults write com.apple.Preferences DidShowContinuousPathIntroduction -bool true >/dev/null 2>&1; then
    echo "device: the slide-to-type card suppressed (DidShowContinuousPathIntroduction)" >>"$EV/evidence.txt"
  else
    echo "device: the slide-to-type card could NOT be suppressed" >>"$EV/evidence.txt"
  fi
}

# banner_clear — a FRESH iOS 26.5 device posts Settings' "Ready for Apple Intelligence" banner soon
# after boot (Phase 12's harness fix ceab1c2: 13–17 s on the iPad), over the TopBar where the first
# calibration tap lands. So calibration waits until 30 s after the stamped boot (the phone's post time
# is unmeasured) AND four screenshots in a row read the TopBar's own rows — the first `safe` record's
# top inset T to T + 44 pt, as fractions of the frame's height, x 30–70 % — at 80 or below (the band
# measured 22.5–23.2 clear; a light banner reads ~165), up to 120 s after boot, then INCONCLUSIVE.
# What it saw is RECORDED either way (design-p13 §8.2 *A system banner*).
BANNER_FLOOR=30
BANNER_CAP=120
band_now() { BAND=""; xcrun simctl io "$U" screenshot --type=bmp "$BASE/band.bmp" >/dev/null 2>&1 && BAND=$(python3 "$H" band "$BASE/band.bmp" "$BAND_Y0" "$BAND_Y1"); }
banner_clear() {
  local bt now t dark=0 seen="" looks=0
  bt=$(cat "$BASE/boot_t")
  while :; do
    now=$(date +%s); t=$((now - bt))
    if band_now && [ -n "$BAND" ]; then
      looks=$((looks + 1))
      if awk -v l="$BAND" 'BEGIN { exit !(l > 80) }'; then dark=0; [ -n "$seen" ] || seen="$t s after boot (band $BAND)"; else dark=$((dark + 1)); fi
    else
      dark=0
    fi
    [ "$t" -ge "$BANNER_FLOOR" ] && [ "$dark" -ge 4 ] && break
    [ "$t" -lt "$BANNER_CAP" ] || { rm -f "$BASE/band.bmp"; record "the banner wait: first light read ${seen:-none seen}; watched to $t s after boot, $looks screenshot(s)"; inconclusive "a system banner was still over the TopBar $t s after boot"; }
    sleep 0.5
  done
  rm -f "$BASE/band.bmp"
  echo "${seen:-none seen}" >"$BASE/banner"
  record "a system banner before calibrating (rows ${BAND_Y0}–${BAND_Y1} of the screen): ${seen:-none seen} (watched to $t s after boot, $looks screenshot(s))"
}

# calibrate — the run's ONE calibration, with no soft keyboard up (design-p13 §8.2 *Taps*):
# `stage-calibrate` shows `.spk-cal` (a full-page transparent overlay that prevents its own mousedown
# and does nothing else); finger taps at (0.30, 0.10), (0.70, 0.90) and (0.20, 0.60), then a fourth,
# held out, at (0.80, 0.35); `unstage`. The pointerdowns on `.spk-cal` give the portrait map — x =
# sx·rx + bx, y = sy·ry + by — by least squares over the three; an RMS residual above 1 pt or a
# held-out error above 2 pt is INCONCLUSIVE (P13-8). A tap that never reached the page reads the band
# once more, so a late banner is named in the evidence.
calibrate() {
  local n p pts="" fit held rx ry i
  if soft_up; then inconclusive "a calibration attempted with a soft keyboard up"; fi
  staged stage-calibrate
  i=0
  for pt in "0.30 0.10" "0.70 0.90" "0.20 0.60" "0.80 0.35"; do
    read -r rx ry <<<"$pt"
    i=$((i + 1))
    n=$(jl_count)
    sk "tap:$rx,$ry" >/dev/null
    sleep 1
    if ! p=$(python3 "$H" touch-down "$(jl)" "$n"); then
      band_now || true
      record "calibration tap $i missed the page; the TopBar band now reads ${BAND:-?} (over 80: a banner, or Settings in front)"
      inconclusive "no calibration: tap $i at ($rx, $ry) never reached the page"
    fi
    [ "$(echo "$p" | jq -r .hit)" = ".spk-cal" ] || inconclusive "no calibration: tap $i at ($rx, $ry) landed on $(echo "$p" | jq -r '.hit // .target')"
    pts="$pts$(echo "$p" | jq -c --argjson rx "$rx" --argjson ry "$ry" '{rx: $rx, ry: $ry, x: .x, y: .y}'),"
  done
  staged unstage
  fit=$(echo "[${pts%,}]" | jq -c '{fit: .[0:3], held: .[3]}')
  CAL=$(python3 "$H" calibrate "$fit") || inconclusive "the calibration's fit did not solve"
  echo "$fit" >"$BASE/cal-taps.json"
  echo "$CAL" >"$BASE/cal"
  record "P13-8: the tap map $(echo "$CAL" | jq -c '{sx, bx, sy, by}'), RMS residual $(echo "$CAL" | jq .rms) pt, held-out error $(echo "$CAL" | jq .held) pt; taps $fit"
  jq -e '.rms <= 1 and .held <= 2' <<<"$CAL" >/dev/null || inconclusive "no calibration: RMS $(echo "$CAL" | jq .rms) pt (limit 1), held-out $(echo "$CAL" | jq .held) pt (limit 2)"
  step ok "taps calibrated (RMS $(echo "$CAL" | jq .rms) pt, held-out $(echo "$CAL" | jq .held) pt)"
}

# The page a group's isolation compares with: the committed row for this device
# (docs/mobile/phase13/phone-pages.sim.json), else — at C1, before it is committed — the page this
# run's `safe` group measured.
page_ref() {
  local dev=$1
  if [ -f "$PAGES_FILE" ] && jq -e --arg d "$dev" '[.pages[] | select(.device == $d)] | length == 1' "$PAGES_FILE" >/dev/null 2>&1; then
    jq -c --arg d "$dev" '[.pages[] | select(.device == $d)][0].inner' "$PAGES_FILE"
  elif [ -f "$BASE/page.$dev_key.json" ]; then
    jq -c '.inner' "$BASE/page.$dev_key.json"
  fi
}

# isolate NAME — design-p13 §8.2's group isolation: `viewport-restore` FIRST (so Phase 12's keyboard
# handler owns the frame again before anything hides the keyboard), then `reset`, `blur`,
# `pane-close`, `unpin-members`, `font-reset`, `unstage` (the outline back to its top too), `fold` and
# `safe`, then a dump that must show portrait, no sheet, no menu, no soft keyboard, the drawer closed
# (its STATE), the default font, the web view's frame the screen's and the page the committed portrait
# page within 1 px (for `safe`, which judges the page itself, recorded) — else INCONCLUSIVE, the dump
# named.
isolate() {
  local why="" ref
  [ -n "$U" ] && [ -f "$BASE/installed.$dev_key" ] || inconclusive "no app"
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
  [ "$(dj '.phone.inner.h > .phone.inner.w')" = true ] || why="$why not portrait;"
  [ "$(dj '(.phone.sheets.settings == null) and (.phone.sheets.tpl == null)')" = true ] || why="$why a sheet is open;"
  [ "$(dj '.shell.menu.open')" = false ] || why="$why a menu is open;"
  [ "$(dj '(.phone.bottomBar // 0) == 0')" = true ] && ! soft_up || why="$why a soft keyboard is up;"
  [ "$(dj '.phone.drawer.open')" = false ] || why="$why the drawer is open;"
  [ "$(dj '.phone.font')" = 14 ] || why="$why the font is $(dj .phone.font);"
  if [ -f "$BASE/screen.$dev_key.json" ]; then
    jq -e --slurpfile s "$BASE/screen.$dev_key.json" '((.frame[0] - $s[0].frame[0]) | fabs) <= 0.5 and ((.frame[1] - $s[0].frame[1]) | fabs) <= 0.5' "$BASE/safe.json" >/dev/null || why="$why the web view's frame $(jq -c .frame "$BASE/safe.json") is not the screen's;"
  fi
  ref=$(page_ref "$dev_name")
  if [ -n "$ref" ] && [ "${GROUP:-}" = safe ]; then
    # `safe` judges the page itself, clause by clause (its frame less its insets, every env() 0), so
    # for it the committed page is recorded here, never a precondition: a page that left the safe
    # area — M13.20's viewport-fit=cover — is safe's FAIL, not an isolation INCONCLUSIVE (C2).
    step record "the page $(djc .phone.inner) against the committed portrait page $ref (safe's own clauses judge it)"
  elif [ -n "$ref" ]; then
    jq -e --argjson r "$ref" '((.phone.inner.w - $r.w) | fabs) <= 1 and ((.phone.inner.h - $r.h) | fabs) <= 1' "$BASE/dom.json" >/dev/null || why="$why the page $(djc .phone.inner) is not the portrait page $ref;"
  fi
  [ -z "$why" ] || inconclusive "isolation:$why (dump isolation-$GKEY.dom.json)"
  step record "isolation: portrait $(djc .phone.inner), nothing open, the default font, the frame the screen's"
}

# ---- the groups ------------------------------------------------------------------------------

# plist (00) — on the HOST, before anything is installed, a precondition of nothing: the BUILT app's
# orientation keys by `plutil -extract <key> json` (design-p13 §4.2.0, D13.29): the iPhone key exactly
# ["UIInterfaceOrientationPortrait"] (string-equal — a grep would pass PortraitUpsideDown), the iPad
# key exactly the committed file's four in its order, and no `~iphone` key (UIKit would prefer it on a
# phone). plutil's status: 0 with the exact JSON → ok; 1 on a required key → FAILED (the built app
# lacks it); anything else → INCONCLUSIVE. P13-10's "before" / "after".
pl() { PLOUT=""; if PLOUT=$(plutil -extract "$1" json -o - "$2" 2>/dev/null); then PLST=0; else PLST=$?; fi; }
g_plist() {
  local built="$APP/Info.plist" committed="$REPO/src-tauri/gen/apple/promptflow-tauri_iOS/Info.plist" want_ipad ipad_st
  pl UISupportedInterfaceOrientations "$built"
  echo "{\"iphone\": ${PLOUT:-null}, \"iphoneStatus\": $PLST," >"$BASE/plist.json"
  record "P13-10: the built app's UISupportedInterfaceOrientations (plutil $PLST): ${PLOUT:-none}"
  case "$PLST" in
    0) if [ "$PLOUT" = '["UIInterfaceOrientationPortrait"]' ]; then step ok "the iPhone key is exactly [\"UIInterfaceOrientationPortrait\"]"; else step FAILED "the iPhone key is $PLOUT, not exactly [\"UIInterfaceOrientationPortrait\"]"; fi ;;
    1) step FAILED "the built app has no UISupportedInterfaceOrientations" ;;
    *) step INCONCLUSIVE "plutil exited $PLST reading UISupportedInterfaceOrientations" ;;
  esac
  pl 'UISupportedInterfaceOrientations~ipad' "$committed"
  want_ipad=$PLOUT
  pl 'UISupportedInterfaceOrientations~ipad' "$built"
  ipad_st=$PLST
  echo "\"ipad\": ${PLOUT:-null}, \"ipadStatus\": $PLST," >>"$BASE/plist.json"
  record "the built app's UISupportedInterfaceOrientations~ipad (plutil $PLST): ${PLOUT:-none}"
  case "$ipad_st" in
    0) if [ -n "$want_ipad" ] && [ "$PLOUT" = "$want_ipad" ]; then step ok "the iPad key is the committed file's four in order"; else step FAILED "the iPad key is $PLOUT, the committed file's is ${want_ipad:-unreadable}"; fi ;;
    1) step FAILED "the built app has no UISupportedInterfaceOrientations~ipad" ;;
    *) step INCONCLUSIVE "plutil exited $ipad_st reading UISupportedInterfaceOrientations~ipad" ;;
  esac
  pl 'UISupportedInterfaceOrientations~iphone' "$built"
  echo "\"iphoneSuffixed\": ${PLOUT:-null}, \"iphoneSuffixedStatus\": $PLST}" >>"$BASE/plist.json"
  case "$PLST" in
    1) step ok "no UISupportedInterfaceOrientations~iphone key (plutil 1)" ;;
    0) step FAILED "the built app has a UISupportedInterfaceOrientations~iphone key ($PLOUT), which UIKit prefers on a phone" ;;
    *) step INCONCLUSIVE "plutil exited $PLST asking for UISupportedInterfaceOrientations~iphone" ;;
  esac
}

# launch (01) — its isolation is its own fresh start: the device created by this run, `nomouse`,
# `hwkb:off`, the app installed and launched for the first time on a new throwaway leaf; the
# session record, a DEBUG build, the 41-command channel (Phase 12's 27, gate 4's two, Phase 13's
# twelve), the demo seed; gate 5's printed checklist as iOS's own WKWebView draws it, before `fold`
# hides the panel (its head present, folded, 0/10, no line drawn — the final review: qa section 25
# was its only look until then); `fold` and a dump (the phone idiom, the compact width class, at
# least 10 rows); the run's first `safe` record (its top inset and
# frame place the banner band; its frame is "the screen" every isolation compares with), the banner
# wait and the ONE calibration; the scene's configuration name and class RECORDED; from C8 the scene
# log guard (until then recorded).
g_launch() {
  local out i rows
  [ -n "$U" ] || inconclusive "no device: the check could not create and boot its own"
  # Judged by the helper's exit status, not by its output: a crashed simkeys prints nothing either,
  # and `sk` has already recorded its INCONCLUSIVE (the group goes on, as before).
  if out=$(sk nomouse); then
    record "the virtual mouse removed: ${out:-ok}"
  else
    record "the virtual mouse NOT removed: simkeys nomouse failed (the INCONCLUSIVE above names its exit status)"
  fi
  out=$(sk hwkb:off)
  record "soft-keyboard mode: ${out:-set}"
  if ! xcrun simctl install "$U" "$APP" >/dev/null 2>&1; then helper_failed "simctl install" 1; fi
  : >"$BASE/installed.$dev_key"
  container || helper_failed "simctl get_app_container" 1
  echo "$DATA" >"$BASE/data.$dev_key"
  SIMCTL_CHILD_PROMPTFLOW_STORE="$LEAF" SIMCTL_CHILD_PROMPTFLOW_DEMO_SEED=1 SIMCTL_CHILD_PROMPTFLOW_SPIKE=1 \
    xcrun simctl launch --terminate-running-process "$U" "$BUNDLE" >/dev/null 2>&1 || helper_failed "simctl launch" 1
  if wait_for 90 "python3 '$H' first-since '$(jl)' 0 session"; then step ok "the spike harness logs its session"; else end_failed "no session record within 90 s of the launch"; fi
  check "a DEBUG build: the [pf-shell] main menu configured line" "wait_for 30 \"grep -q '\\[pf-shell\\] main menu configured' '$LOG'\""
  check "the command channel is installed with Phase 12's, gate 4's and Phase 13's 41 commands" "wait_for 30 \"grep -q '\\[pf-kb\\] spike notify: 41 commands' '$LOG'\""
  check "the store holds the demo seed" "wait_for 90 \"[ \\\"\\\$(sq 'select count(*) from nodes')\\\" -gt 10000 ]\""
  for i in $(seq 1 30); do dump; [ "$(dj '.phone.gate5 != null')" = true ] && break; sleep 1; done
  record "gate 5's printed checklist before fold: $(djc .phone.gate5)"
  check "gate 5's printed checklist drawn in the spike panel: its head ($(dj '.phone.gate5.title // "absent"')) folded (aria-expanded $(dj '.phone.gate5.expanded // "absent"')), $(dj '.phone.gate5.count // "?"'), no line drawn ($(dj '.phone.gate5.lines // "?"'))" "jq -e '.phone.gate5 != null and .phone.gate5.title == \"Gate 5\" and .phone.gate5.expanded == \"false\" and .phone.gate5.count == \"0/10\" and .phone.gate5.lines == 0 and .phone.gate5.head.w > 0 and .phone.gate5.head.h > 0' '$BASE/dom.json'"
  nf fold
  for i in $(seq 1 30); do dump; [ "$(dj '.gest.rows | length')" -gt 10 ] && break; sleep 1; done
  rows=$(dj '.gest.rows | length')
  check "the phone idiom ($(dj .phone.idiom))" "[ \"\$(dj .phone.idiom)\" = phone ]"
  check "the compact width class ($(dj .phone.widthClass))" "[ \"\$(dj .phone.widthClass)\" = compact ]"
  check "the outline on screen ($rows rows, at least 10)" "[ '$rows' -ge 10 ]"
  safe_now
  cp "$BASE/safe.json" "$BASE/screen.$dev_key.json"
  record "the first safe record: $(jq -c '{top, bottom, frame, orient, mask, statusbar, scene}' "$BASE/safe.json")"
  record "the scene's configuration (recorded, design-p13 §4.3): name $(saj '.scene.name // "none"'), delegate class $(saj '.scene.class // "none"')"
  BAND_Y0=$(jq -r '.top / .frame[1]' "$BASE/safe.json"); BAND_Y1=$(jq -r '(.top + 44) / .frame[1]' "$BASE/safe.json")
  banner_clear
  calibrate
  shot 01-portrait-outline
  local scene_ok adopt
  # UIKit's own line names the scene id twice over: `sceneOfRecord: sceneID: sceneID:<bundle>-default`
  # (iOS 26.5; read in C1's and Phase 8's whole-app logs, at the default level).
  scene_ok=$(grep -c 'sceneOfRecord: sceneID: sceneID:com.ryandiv.promptflow-mobile-default' "$EV/app-log-all.txt" 2>/dev/null || true)
  adopt=$(grep -c 'does not adopt UIScene lifecycle\|UIScene lifecycle will soon be required\|could not load class' "$EV/app-log-all.txt" 2>/dev/null || true)
  if [ -n "$SCENE_FROM_C8" ]; then
    check "the scene of record is the app's default scene ($scene_ok line(s))" "[ '$scene_ok' -gt 0 ]"
    check "no TN3187 adoption line and no 'could not load class' line ($adopt)" "[ '$adopt' = 0 ]"
  else
    record "scene lines (judged from C8): sceneOfRecord ×$scene_ok, TN3187 / could-not-load lines ×$adopt"
  fi
  record "an orientation 'will soon be required' line: $(grep -c 'Support for all orientations will soon be required' "$EV/app-log-all.txt" 2>/dev/null || true) (recorded apart, never judged)"
}

# safe (02) — portrait, the only orientation: the measurement first (P13-2's page, P13-3, P13-7, the
# masks — P13-10's runtime half), then each clause a step (design-p13 §8.2 group 2).
g_safe() {
  local chrome
  isolate
  jq -n --slurpfile s "$BASE/safe.json" --slurpfile d "$BASE/dom.json" --arg dev "$dev_name" --arg rt "$dev_rt" \
    '{device: $dev, runtime: $rt, orientation: "portrait", frame: {w: $s[0].frame[0], h: $s[0].frame[1]}, safe: {top: $s[0].top, left: $s[0].left, bottom: $s[0].bottom, right: $s[0].right}, inner: $d[0].phone.inner, vw100: $d[0].phone.vw100, vh100: $d[0].phone.vh100}' >"$BASE/page.$dev_key.json"
  cp "$BASE/page.$dev_key.json" "$EV/page.$dev_key.json"
  record "P13-2 ($dev_name): $(jq -c . "$BASE/page.$dev_key.json")"
  record "P13-10 (runtime): mask $(jq -c .mask "$BASE/safe.json"), delegate=$(saj '.delegate // "none"') (asked of $(saj '.delegateClass // "none"')), scene-orient=$(saj .sceneOrient) (asked of $(saj '.sceneDelegateClass // "none"')), vc $(saj .mask.vc)"
  record "P13-7: the status bar $(saj 'if .statusbar == null then "hidden" else "shown, \(.statusbar) pt" end'), style $(saj .style)"
  chrome=$(python3 "$H" chrome-lines "$LOG" | jq -c 'last // empty')
  record "P13-3: the window-controls inset ${chrome:-no [pf-shell] chrome line}"
  echo "${chrome:-null}" >"$BASE/chrome.$dev_key.json"
  check "inner.w ($(dj .phone.inner.w)) === frame.w − left − right ($(saj '.frame[0] - .left - .right')) ±1" "jq -e --slurpfile s '$BASE/safe.json' '((.phone.inner.w - (\$s[0].frame[0] - \$s[0].left - \$s[0].right)) | fabs) <= 1' '$BASE/dom.json'"
  check "inner.h ($(dj .phone.inner.h)) === frame.h − top − bottom ($(saj '.frame[1] - .top - .bottom')) ±1" "jq -e --slurpfile s '$BASE/safe.json' '((.phone.inner.h - (\$s[0].frame[1] - \$s[0].top - \$s[0].bottom)) | fabs) <= 1' '$BASE/dom.json'"
  check "every env(safe-area-inset-*) is 0 ($(djc .phone.env))" "jq -e '.phone.env | [.t, .r, .b, .l] | all(. == 0)' '$BASE/dom.json'"
  check "100vh ($(dj .phone.vh100)) === the frame's height ($(saj '.frame[1]')) ±1" "jq -e --slurpfile s '$BASE/safe.json' '((.phone.vh100 - \$s[0].frame[1]) | fabs) <= 1' '$BASE/dom.json'"
  check "100vw ($(dj .phone.vw100)) === the frame's width ($(saj '.frame[0]')) === inner.w ($(dj .phone.inner.w)) ±1" "jq -e --slurpfile s '$BASE/safe.json' '((.phone.vw100 - \$s[0].frame[0]) | fabs) <= 1 and ((.phone.vw100 - .phone.inner.w) | fabs) <= 1' '$BASE/dom.json'"
  check "the TopBar at the page's top ($(djc .phone.topbar.rect))" "jq -e '.phone.topbar.rect.y == 0' '$BASE/dom.json'"
  if [ -n "$WC_GUARD" ]; then
    check "D13.9's guard: no [pf-shell] chrome line, phone.wcLeft 0" "[ -z '$chrome' ] && [ \"\$(dj .phone.wcLeft)\" = 0 ]"
  elif [ -z "$chrome" ]; then
    # The unified log can split the trace's line (Phase 2's V4: read only once it is whole) — the
    # log's transport, never the product's answer.
    step INCONCLUSIVE "no whole [pf-shell] chrome line in the log (D13.9 unread: the line split in the log stream)"
  else
    check "[pf-shell] chrome left=0 (D13.9: $chrome)" "echo '$chrome' | jq -e '(.left | tonumber) == 0'"
  fi
  check "the status bar is shown" "[ \"\$(saj '.statusbar != null')\" = true ]"
  check "orient=portrait ($(saj .orient)) and inner.h > inner.w" "[ \"\$(saj .orient)\" = portrait ] && [ \"\$(dj '.phone.inner.h > .phone.inner.w')\" = true ]"
  check "mask app:2 — the plist's mask as UIKit loaded it, Portrait alone (app:$(saj .mask.app))" "[ \"\$(saj .mask.app)\" = 2 ]"
  # Whose delegates the two probes asked (the final review): a probe that reached no delegate, or not
  # tao's, would read delegate=none and scene-orient=no vacuously — so each clause is judged only once
  # its probe is seen to have asked tao's own class (else that clause is not reached; the class
  # clause's FAIL already fails the group).
  check "the app delegate the orientation probe asked is tao's AppDelegate ($(saj '.delegateClass // "none"'))" "[ \"\$(saj '.delegateClass // \"none\"')\" = AppDelegate ]"
  if [ "$CK" = 1 ]; then
    check "delegate=none — the app delegate does not replace that answer ($(saj '.delegate // "none"'))" "[ \"\$(saj '.delegate // \"none\"')\" = none ]"
  else
    not_reached "delegate= (the probe did not ask tao's app delegate)"
  fi
  check "the scene delegate the twin probe asked is tao's TaoSceneDelegate ($(saj '.sceneDelegateClass // "none"'))" "[ \"\$(saj '.sceneDelegateClass // \"none\"')\" = TaoSceneDelegate ]"
  if [ "$CK" = 1 ]; then
    check "scene-orient=no — no scene-delegate per-window twin ($(saj .sceneOrient))" "[ \"\$(saj .sceneOrient)\" = false ]"
  else
    not_reached "scene-orient= (the probe did not ask tao's scene delegate)"
  fi
  check "eff:2 — the effective mask Portrait alone (eff:$(saj .mask.eff))" "[ \"\$(saj .mask.eff)\" = 2 ]"
  record "vc:$(saj '.mask.vc // "none"') (tao's controller; 26 expected) and the insets top $(saj .top), left $(saj .left), bottom $(saj .bottom), right $(saj .right)"
}

# topbar (05) — drilled and not, at `font-reset` and `font-cap`: the strip fits the page, every
# button inside it, `data-fit-n` the buttons rendered, Undo and Redo present, and the strip's
# font-size 16 × topbarFitScale(topbarScale(font), inner.w, fitN, max(14, wcLeft)) within 0.1 px (the
# judge re-derives it); at the cap a finger tap on the gear opens Settings; then `viewport-375` (the
# Air's frame clamped to 375 pt wide, the full height) at the cap, drilled — Undo and Redo present and
# the gear inside (D13.3's phone rule, which the Air's 420 cannot show); the group ENDS with
# `viewport-restore`, `safe` and a dump — the frame the screen's, the page the portrait page — else
# INCONCLUSIVE "frame not restored" (Phase 12's keyboard handler stands down under the clamp).
topbar_state() {
  local label=$1 want got
  dump
  check "$label: the strip fits (scrollWidth $(dj .phone.topbar.scrollWidth) ≤ clientWidth $(dj .phone.topbar.clientWidth))" "jq -e '.phone.topbar.scrollWidth <= .phone.topbar.clientWidth' '$BASE/dom.json'"
  check "$label: every TopBar button inside [0, $(dj .phone.inner.w)] ($(dj '[.phone.topbar.buttons[] | "\(.label) \(.rect.x)+\(.rect.w)"] | join(", ")'))" "jq -e '.phone.inner.w as \$w | [.phone.topbar.buttons[].rect | (.x >= -0.5 and .x + .w <= \$w + 0.5)] | all' '$BASE/dom.json'"
  check "$label: data-fit-n ($(dj '.phone.topbar.fitN // "absent"')) equals the buttons rendered ($(dj '.phone.topbar.buttons | length'))" "jq -e '.phone.topbar.fitN != null and .phone.topbar.fitN == (.phone.topbar.buttons | length)' '$BASE/dom.json'"
  check "$label: Undo and Redo in the TopBar" "jq -e '[.phone.topbar.buttons[].label] | (index(\"Undo\") != null and index(\"Redo\") != null)' '$BASE/dom.json'"
  if [ "$(dj '.phone.topbar.fitN != null')" = true ]; then
    want=$(python3 "$H" topbar-expect "$(dj .phone.font)" "$(dj .phone.inner.w)" "$(dj .phone.topbar.fitN)" "$(dj .phone.wcLeft)")
    got=$(dj .phone.topbar.fontSize)
    check "$label: the strip's font-size $got px = 16 × topbarFitScale(…) = $want px (±0.1)" "awk -v a='$got' -v b='$want' 'BEGIN { exit !((a - b) <= 0.1 && (b - a) <= 0.1) }'"
  else
    not_reached "$label: the strip's font-size against the fit (no data-fit-n to count from; font-size $(dj .phone.topbar.fontSize) px)"
  fi
}
g_topbar() {
  local g ref
  isolate
  need_cal
  topbar_state "undrilled, font 14"
  staged font-cap
  topbar_state "undrilled, the font's cap"
  staged drill-deep
  [ "$(stj .ok)" = true ] || inconclusive "drill-deep found nothing to drill into"
  topbar_state "drilled, the font's cap"
  shot 05-topbar-font-cap-drilled
  staged font-reset
  topbar_state "drilled, font 14"
  staged font-cap
  dump
  g=$(button Settings)
  if [ -z "$g" ]; then
    step FAILED "missing target: the TopBar's gear (Settings) at the cap"
  elif ! echo "$g" | jq -e --argjson w "$(dj .phone.inner.w)" '.x + .w / 2 < $w' >/dev/null; then
    # Its centre past the page's edge: no finger can reach it (what D13.2's cap prevents).
    step FAILED "at the cap the gear is off the page ($g in a $(dj .phone.inner.w) pt page): no finger can reach it"
  else
    tap_rect "$g" '.topbar-right .bar-btn[title="Settings"]' "the gear"
    sleep 0.8
    dump
    check "at the cap a finger tap on the gear opens Settings (the right-most control is reachable)" "[ \"\$(dj '.phone.sheets.settings != null')\" = true ]"
    if [ "$(dj '.phone.sheets.settingsClose != null')" = true ]; then
      tap_rect "$(djc .phone.sheets.settingsClose)" ".settings-head .bar-btn" "Settings' ✕"
      sleep 0.6
    fi
    staged reset
  fi
  viewport viewport-375
  record "viewport-375: $(jq -c '{frame, resized, w, h, error}' "$BASE/viewport.json")"
  ref=$(page_ref "$dev_name")
  if ! jq -e --argjson r "${ref:-null}" '.error == null and .w == 375 and ($r == null or ((.h - $r.h) | fabs) <= 1)' "$BASE/viewport.json" >/dev/null 2>&1; then
    not_reached "the 375 clamp (the page is $(jq -c '{w, h}' "$BASE/viewport.json"), not 375 × the portrait page's height)"
  else
    staged font-cap
    staged drill-deep
    dump
    check "at 375 wide, the cap, drilled: Undo and Redo in the TopBar (D13.3's phone rule)" "jq -e '[.phone.topbar.buttons[].label] | (index(\"Undo\") != null and index(\"Redo\") != null)' '$BASE/dom.json'"
    check "at 375 wide, the cap, drilled: the gear inside the page ($(button Settings))" "jq -e '.phone.inner.w as \$w | [.phone.topbar.buttons[] | select(.label == \"Settings\") | .rect | (.x >= -0.5 and .x + .w <= \$w + 0.5)] | (length == 1 and all)' '$BASE/dom.json'"
  fi
  viewport viewport-restore
  safe_now
  dump
  if ! jq -e --slurpfile s "$BASE/screen.$dev_key.json" '((.frame[0] - $s[0].frame[0]) | fabs) <= 0.5 and ((.frame[1] - $s[0].frame[1]) | fabs) <= 0.5' "$BASE/safe.json" >/dev/null || \
     { [ -n "$ref" ] && ! jq -e --argjson r "$ref" '((.phone.inner.w - $r.w) | fabs) <= 1 and ((.phone.inner.h - $r.h) | fabs) <= 1' "$BASE/dom.json" >/dev/null; }; then
    inconclusive "frame not restored after viewport-restore (frame $(jq -c .frame "$BASE/safe.json"), page $(djc .phone.inner))"
  fi
  record "the frame restored: $(jq -c .frame "$BASE/safe.json"), the page $(djc .phone.inner)"
}

# seam LABEL — D13.6's comparison on the RAW screenshot (never the palette PNG): the band 4 and 8 pt
# above the page at x 20 / 50 / 80 % (not 16: on the Air the Dynamic Island's black reaches 57 pt down
# at the centre — measured at C1 — so 52 pt is the island, not the band), the sheet's head between its title and its ✕, and the sheet's
# top padding (page y 2–10); each pixel within 2 per channel of 21 (`#151515`). Page points go to
# the screen through the run's `safe` record.
seam() {
  local label=$1 top fw pts title close res
  top=$(jq -r '.top' "$BASE/screen.$dev_key.json"); fw=$(jq -r '.frame[0]' "$BASE/screen.$dev_key.json")
  title=$(djc "$2"); close=$(djc "$3")
  xcrun simctl io "$U" screenshot --type=bmp "$BASE/seam.bmp" >/dev/null 2>&1 || helper_failed "simctl io screenshot" 1
  pts=$(jq -cn --argjson T "$top" --argjson W "$fw" --argjson t "${title:-null}" --argjson c "${close:-null}" '
    [ ([0.2, 0.5, 0.8][] as $f | [$W * $f, $T - 4, "band \($f * 100 | floor)% −4"], [$W * $f, $T - 8, "band \($f * 100 | floor)% −8"]),
      (if $t != null and $c != null and ($c.x - ($t.x + $t.w)) > 4 then [(($t.x + $t.w) + $c.x) / 2, $T + $t.y + $t.h / 2, "head between title and ✕"] else empty end),
      ([0.2, 0.5, 0.8][] as $f | [$W * $f, $T + 2, "top padding y2 \($f * 100 | floor)%"], [$W * $f, $T + 10, "top padding y10 \($f * 100 | floor)%"]) ]')
  res=$(python3 "$H" pixels "$BASE/seam.bmp" "$fw" "$pts") || step FAILED "$label: the seam's screenshot could not be read"
  echo "$res" >"$EV/seam-$label.json"
  record "$label seam samples: $(echo "$res" | jq -c '[.[] | "\(.label) \(.rgb | join(","))"]')"
  check "$label: no seam — every sample within 2 per channel of 21 (#151515)" "echo '$res' | jq -e 'length >= 9 and ([.[].rgb[] | (. - 21) | fabs <= 2] | all)'"
  rm -f "$BASE/seam.bmp"
}

# sheets (06) — restaged in portrait with Phase 12's real bar (design-p13 §8.2 group 6, §1 I).
g_sheets() {
  local g f n l vis unscrolled i st0 st1 m idx t
  isolate
  need_cal
  # Settings at the font's cap. Where the cap leaves the gear off the page (the TopBar's own fault,
  # judged in `topbar` — the tree before D13.2's fit), Settings is opened at the base font and the cap
  # set with it open, so the sheet's rules are still judged at the cap.
  staged font-cap
  dump
  g=$(button Settings); [ -n "$g" ] || missing "the TopBar's gear"
  if ! echo "$g" | jq -e --argjson w "$(dj .phone.inner.w)" '.x + .w / 2 < $w' >/dev/null; then
    record "at the cap the gear is off the page ($g): Settings opened at the base font, then the cap"
    staged font-reset
    dump
    g=$(button Settings)
    tap_rect "$g" '.topbar-right .bar-btn[title="Settings"]' "the gear"
    sleep 0.8
    staged font-cap
  else
    tap_rect "$g" '.topbar-right .bar-btn[title="Settings"]' "the gear"
  fi
  sleep 0.8
  dump
  [ "$(dj '.phone.sheets.settings != null')" = true ] || missing "Settings (the panel did not open)"
  check "Settings is the page: $(djc .phone.sheets.settings) = (0, 0, $(dj .phone.inner.w), $(dj .phone.inner.h)) ±1" "jq -e '.phone as \$p | \$p.sheets.settings | ((.x | fabs) <= 1 and (.y | fabs) <= 1 and ((.w - \$p.inner.w) | fabs) <= 1 and ((.h - \$p.inner.h) | fabs) <= 1)' '$BASE/dom.json'"
  check "Settings' ✕ inside the page ($(djc .phone.sheets.settingsClose))" "jq -e '.phone as \$p | \$p.sheets.settingsClose | . != null and .x >= 0 and .y >= 0 and .x + .w <= \$p.inner.w and .y + .h <= \$p.inner.h' '$BASE/dom.json'"
  seam settings .phone.sheets.settingsTitle .phone.sheets.settingsClose
  shot 03-settings-sheet
  f=$(djc '.phone.sheets.field // empty')
  if [ -z "$f" ]; then
    step FAILED "missing target: Settings' pairing field (the store is unconfigured, so Sync shows it)"
  else
    n=$(jl_count); l=$(log_count)
    tap_rect "$f" ".pair-input" "the pairing field"
    if kb_wait "$n" any 3 soft; then settle_wait "$n" || true; else inconclusive "no soft keyboard after a finger tap on the pairing field"; fi
    sleep 0.4
    dump
    check "a soft keyboard and Phase 12's bar in field mode ($(dj '.phone.strip.mode // "no bar"'))" "[ \"\$(dj '.phone.strip.mode')\" = field ]"
    # The staging: the field's UNSCROLLED bottom below the panel's visible bottom.
    vis=$(dj '[(.phone.sheets.settings.y + .phone.sheets.settings.h), (.phone.inner.h - .phone.bottomBar)] | min')
    unscrolled=$(dj '.phone.sheets.field.y + .phone.sheets.field.h + .phone.sheets.settingsBox.scrollTop')
    record "the field's unscrolled bottom $unscrolled against the panel's visible bottom $vis (Settings $(djc '.phone.sheets.settingsBox | {scrollTop, scrollHeight, clientHeight, overflowY}'))"
    if awk -v u="$unscrolled" -v v="$vis" 'BEGIN { exit !(u > v) }'; then
      check "the follow: the field inside the panel's visible box and above the bar ($(djc .phone.sheets.field) in 0–$vis)" "jq -e '.phone as \$p | ([(\$p.sheets.settings.y + \$p.sheets.settings.h), (\$p.inner.h - \$p.bottomBar)] | min) as \$v | \$p.sheets.field | (.y >= \$p.sheets.settings.y - 0.5 and .y + .h <= \$v + 0.5)' '$BASE/dom.json'"
      check "Settings scrolls (overflow-y $(dj .phone.sheets.settingsBox.overflowY), $(dj .phone.sheets.settingsBox.scrollHeight) > $(dj .phone.sheets.settingsBox.clientHeight), scrollTop moved to $(dj .phone.sheets.settingsBox.scrollTop))" "jq -e '.phone.sheets.settingsBox | ((.overflowY == \"auto\" or .overflowY == \"scroll\") and .scrollHeight > .clientHeight and .scrollTop > 0)' '$BASE/dom.json'"
    else
      step INCONCLUSIVE "not staged: the field's unscrolled bottom $unscrolled is not below the panel's visible bottom $vis"
    fi
    blur_all
  fi
  dump
  if [ "$(dj '.phone.sheets.settingsClose != null')" = true ]; then
    tap_rect "$(djc .phone.sheets.settingsClose)" ".settings-head .bar-btn" "Settings' ✕"
    sleep 0.6; dump
    check "Settings' ✕ closes it" "[ \"\$(dj '.phone.sheets.settings == null')\" = true ]"
  else
    not_reached "Settings' ✕ closes it (no ✕ in the dump)"
  fi
  staged reset
  staged font-reset
  # The template sheet at the base font: "New Feature: Discuss & Plan", the store's seeded default.
  dump
  t=$(button Templates); [ -n "$t" ] || missing "the TopBar's Templates button"
  tap_rect "$t" '.topbar-right .bar-btn[aria-label="Templates"]' "Templates"
  sleep 0.8
  dump
  [ "$(dj .shell.menu.open)" = true ] || missing "the Templates menu"
  idx=$(dj '[.shell.menu.items[].label] | index("New Feature: Discuss & Plan") // empty')
  [ -n "$idx" ] || missing "the Templates menu's \"New Feature: Discuss & Plan\" ($(djc '[.shell.menu.items[].label]'))"
  m=$(djc ".shell.menu.items[$idx]")
  tap_rect "$m" '[data-row-actions-menu] [role="menuitem"]' "the template's menu item"
  [ "$(jq -r .item "$BASE/down.json")" = "$idx" ] || inconclusive "the tap meant for the menu's item $idx landed on item $(jq -r .item "$BASE/down.json")"
  sleep 1
  dump
  [ "$(dj '.phone.sheets.tpl != null')" = true ] || missing "the template sheet"
  [ "$(dj '.phone.sheets.tplName')" = "New Feature: Discuss & Plan" ] || inconclusive "not the expected template (its Name field reads $(djc .phone.sheets.tplName))"
  check "the template sheet is the page: $(djc .phone.sheets.tpl) = (0, 0, $(dj .phone.inner.w), $(dj .phone.inner.h)) ±1" "jq -e '.phone as \$p | \$p.sheets.tpl | ((.x | fabs) <= 1 and (.y | fabs) <= 1 and ((.w - \$p.inner.w) | fabs) <= 1 and ((.h - \$p.inner.h) | fabs) <= 1)' '$BASE/dom.json'"
  # The template sheet's own seam (C6): M13.16 is run on each sheet (design-p13 §7), and only
  # Settings' was sampled, so the template sheet's half (M13.16b) could not fail here.
  seam template .phone.sheets.tplTitle .phone.sheets.tplClose
  [ "$(dj '.phone.sheets.body != null')" = true ] || missing "the template sheet's body"
  n=$(jl_count)
  # The body's last visible line: its bottom − 12 pt (never inner.h − 40, the actions row on the Air).
  tap_at "$(dj '.phone.sheets.body.x + 24')" "$(dj '[(.phone.sheets.body.y + .phone.sheets.body.h), .phone.inner.h] | min - 12')" "-"
  if kb_wait "$n" any 3 soft; then settle_wait "$n" || true; else inconclusive "no soft keyboard after a finger tap on the template's body"; fi
  sleep 0.5
  dump
  check "a soft keyboard and Phase 12's bar in sheet mode ($(dj '.phone.strip.mode // "no bar"'))" "[ \"\$(dj '.phone.strip.mode')\" = sheet ]"
  check "the sheet's bottom at inner.h − the bar ($(dj '.phone.sheets.tpl.y + .phone.sheets.tpl.h') = $(dj '.phone.inner.h - .phone.bottomBar') ±1)" "jq -e '.phone | ((.sheets.tpl.y + .sheets.tpl.h) - (.inner.h - .bottomBar) | fabs) <= 1' '$BASE/dom.json'"
  if [ "$(dj '.phone.sheets.caret != null')" != true ]; then
    not_reached "the caret's follow (no caret in the dump)"
  else
    unscrolled=$(dj '.phone.sheets.caret.bottom + .phone.sheets.bodyBox.scrollTop + .phone.sheets.tplBox.scrollTop')
    vis=$(dj '[(.phone.sheets.body.y + .phone.sheets.body.h), (.phone.inner.h - .phone.bottomBar)] | min')
    record "the caret $(djc .phone.sheets.caret), its unscrolled bottom $unscrolled against the body's visible bottom $vis (body $(djc '.phone.sheets.bodyBox | {scrollTop, scrollHeight, clientHeight}'), sheet $(djc '.phone.sheets.tplBox | {scrollTop, scrollHeight, clientHeight}'))"
    if awk -v u="$unscrolled" -v v="$vis" 'BEGIN { exit !(u > v) }'; then
      check "the follow: the caret inside the BODY's visible box and the sheet's" "jq -e '.phone as \$p | \$p.sheets.caret as \$c | ([(\$p.sheets.body.y + \$p.sheets.body.h), (\$p.inner.h - \$p.bottomBar)] | min) as \$bv | ([(\$p.sheets.tpl.y + \$p.sheets.tpl.h), (\$p.inner.h - \$p.bottomBar)] | min) as \$sv | \$c.top >= \$p.sheets.body.y - 0.5 and \$c.bottom <= \$bv + 0.5 and \$c.top >= \$p.sheets.tpl.y - 0.5 and \$c.bottom <= \$sv + 0.5' '$BASE/dom.json'"
    else
      step INCONCLUSIVE "not staged: the caret's unscrolled bottom $unscrolled is not below the body's visible bottom $vis"
    fi
  fi
  check "the sheet FITS at the base font ($(dj .phone.sheets.tplBox.scrollHeight) ≤ $(dj .phone.sheets.tplBox.clientHeight) + 1)" "jq -e '.phone.sheets.tplBox | .scrollHeight <= .clientHeight + 1' '$BASE/dom.json'"
  check "the primary (.tpl-btn-primary) inside the sheet ($(djc .phone.sheets.primary))" "jq -e '.phone.sheets as \$s | \$s.primary != null and \$s.primary.y >= \$s.tpl.y and \$s.primary.y + \$s.primary.h <= \$s.tpl.y + \$s.tpl.h + 0.5 and \$s.primary.x + \$s.primary.w <= \$s.tpl.x + \$s.tpl.w + 0.5' '$BASE/dom.json'"
  shot 04-template-sheet-keyboard
  # Then at the font's cap, the keyboard still up: the sheet scrolls, by a finger drag on the Name row.
  staged font-cap
  sleep 0.4
  dump
  check "at the cap the sheet scrolls (overflow-y $(dj .phone.sheets.tplBox.overflowY), $(dj .phone.sheets.tplBox.scrollHeight) > $(dj .phone.sheets.tplBox.clientHeight))" "jq -e '.phone.sheets.tplBox | ((.overflowY == \"auto\" or .overflowY == \"scroll\") and .scrollHeight > .clientHeight)' '$BASE/dom.json'"
  st0=$(dj '.phone.sheets.tplBox.scrollTop')
  local nr from to st1 down=
  # From C4 the field follow keeps the body's caret in view as the cap grows the sheet, which can
  # leave the sheet already at the END of its scroll (C4's guard run: 136 of 538 − 402). Then the
  # first drag goes DOWN — the sheet back towards its top — so a finger is still seen to move it, and
  # the drags up below bring it back to the end for the primary's clause.
  if [ "$(dj '.phone.sheets.nameRow != null')" = true ] && [ "$(dj '.phone.sheets.tplBox | .scrollTop >= .scrollHeight - .clientHeight - 1')" = true ]; then
    nr=$(djc .phone.sheets.nameRow)
    from=$(R "$(echo "$nr" | jq '.x + .w / 2')" "$(echo "$nr" | jq '[.y + .h / 2, 8] | max')")
    to=$(R "$(echo "$nr" | jq '.x + .w / 2')" "$(jq -r --argjson nr "$nr" '[([$nr.y + $nr.h / 2, 8] | max) + 250, .phone.inner.h - .phone.bottomBar - 8] | min' "$BASE/dom.json")")
    sk "fdrag:$from,$to,40,300" >/dev/null
    sleep 0.8
    dump
    down=$(dj '.phone.sheets.tplBox.scrollTop')
    record "the sheet was at the end of its scroll at the cap (the follow); a drag DOWN on the Name row: scrollTop $st0 → $down"
  fi
  for i in 1 2 3; do
    [ "$(dj '.phone.sheets.nameRow != null')" = true ] || break
    [ "$(dj '.phone.sheets.tplBox | .scrollTop >= .scrollHeight - .clientHeight - 1')" = true ] && break
    nr=$(djc .phone.sheets.nameRow)
    from=$(R "$(echo "$nr" | jq '.x + .w / 2')" "$(echo "$nr" | jq '[.y + .h / 2, 8] | max')")
    to=$(R "$(echo "$nr" | jq '.x + .w / 2')" "$(echo "$nr" | jq '[.y + .h / 2 - 250, 4] | max')")
    sk "fdrag:$from,$to,40,300" >/dev/null
    sleep 0.6
    dump
  done
  st1=$(dj '.phone.sheets.tplBox.scrollTop')
  if [ -n "$down" ]; then
    check "a finger drag on the Name row moves the sheet's scrollTop ($st0 → $down down, then → $st1 up)" "awk -v a='$st0' -v d='$down' -v b='$st1' 'BEGIN { exit !(d < a && b > d) }'"
  else
    check "a finger drag on the Name row moves the sheet's scrollTop ($st0 → $st1)" "awk -v a='$st0' -v b='$st1' 'BEGIN { exit !(b > a) }'"
  fi
  check "at the end of the sheet's scroll the primary is inside its visible box" "jq -e '.phone as \$p | \$p.sheets as \$s | ([(\$s.tpl.y + \$s.tpl.h), (\$p.inner.h - \$p.bottomBar)] | min) as \$v | \$s.primary != null and \$s.primary.y >= \$s.tpl.y - 0.5 and \$s.primary.y + \$s.primary.h <= \$v + 0.5' '$BASE/dom.json'"
  # Cancel is tapped with the keyboard still up (at the base font the sheet fits above the bar) —
  # never after the harness's `blur`, which is its `reset` and closes the sheet itself (C4's guard
  # run: "not reached"). The harness's own pill steps aside while a sheet is open on the phone
  # (spike.css, C4): it sat over Cancel and Save in the full-screen sheet's bottom-right corner.
  staged font-reset
  sleep 0.4
  dump
  if [ "$(dj '.phone.sheets.cancel != null')" = true ]; then
    tap_rect "$(djc .phone.sheets.cancel)" "-" "Cancel"
    sleep 0.8; dump
    check "Cancel closes the sheet with no ask (nothing changed)" "[ \"\$(dj '.phone.sheets.tpl == null')\" = true ] && [ \"\$(dj .shell.ask.open)\" = false ]"
  else
    not_reached "Cancel closes the sheet (no Cancel in the dump)"
  fi
}

# The staged p12 rows (Phase 12's `stage-bottom`): a node's id by its name; a row's text rect.
node_id() { dj ".p12.nodes[\"$1\"].id // empty"; }
text_rect() { jq -c --arg id "$1" '[.gest.rows[] | select(.id == $id)][0].text // empty' "$BASE/dom.json"; }
parent_of() { sq "select coalesce(parent, '') from nodes where id = '$1'"; }
# tap_row_text ID [DX] — a finger tap on a row's text, DX px in from its left (default 16).
tap_row_text() {
  local r x y
  r=$(text_rect "$1"); [ -n "$r" ] || inconclusive "row $1 is not on screen"
  x=$(echo "$r" | jq --argjson dx "${2:-16}" '.x + ([$dx, .w / 2] | min)'); y=$(echo "$r" | jq '.y + .h / 2')
  tap_at "$x" "$y" ".node-row[data-node-id] .node-text-wrap" "$1"
}

# keyboard (07) — Phase 12 on a phone (design-p13 §8.2 group 7): `stage-bottom`, a finger on
# `p12-39` → a `[pf-kb] … soft=1` line (with `hw=1` and no soft frame: INCONCLUSIVE, Phase 12's soft
# probe); the `kb-settle` identities; the `safe` record's `accessory=none` (WebKit's ‹ › Done bar
# absent); the keyboard's height and raw frame RECORDED (P13-9); the bar in `outline` mode, its inner
# row wider than its box; its actions in the iPhone's order (Ryan's 2026-12-04) and New line in view
# at rest (the second group's first since that order — at the Air's width and the default text size;
# qa's 24 I39 pins the first group's third, Zoom in, at every width and size — the row unscrolled, its
# centre hits it, its box between the capsule's left edge and Dismiss); a horizontal finger drag across the row → its scrollLeft changed, no `strip`
# record, no `[pf-kb] hide`; Indent → the store; the caret line inside the scroller; Dismiss.
# The iPhone's keyboard bar, in order (`barGroupsFor`'s phone groups, then Dismiss; qa's
# KB_ACTIONS_PHONE, keyboardModel.test.ts reads both): Ryan's 2026-12-04 order — Outdent, Indent,
# Zoom in, Paste, Kind | New line, Move up, Move down | Complete, Pin, Add note, Delete.
KB_ACTIONS_PHONE='["outdent","indent","zoom","paste","kind","newline","moveUp","moveDown","complete","pin","note","delete","dismiss"]'
g_keyboard() {
  local id38 id39 n l line web safe sl0 sl1 b r y from to
  isolate
  need_cal
  staged stage-bottom 60
  [ "$(stj .ok)" = true ] || inconclusive "stage-bottom could not stage p12"
  dump
  id39=$(node_id p12-39); id38=$(node_id p12-38)
  [ -n "$id39" ] || inconclusive "p12-39 was not staged"
  n=$(jl_count); l=$(log_count)
  tap_row_text "$id39"
  kb_wait "$n" any 3 soft || true
  line=$(kb_line "$l" any) || line=""
  if [ -z "$line" ] || ! echo "$line" | jq -e '.soft == 1' >/dev/null; then
    if [ -n "$line" ] && echo "$line" | jq -e '.hw == 1' >/dev/null; then inconclusive "the device is in hardware-keyboard mode (the trace says hw=1 and no soft frame)"; fi
    end_failed "a finger on p12-39 raised no soft keyboard (trace ${line:-none})"
  fi
  step ok "a finger on p12-39 raises the soft keyboard ([pf-kb] $(echo "$line" | jq -r .phase) soft=1)"
  echo "$line" >"$BASE/kb-line.$dev_key.json"
  record "P13-9: the phone's soft keyboard — height $(echo "$line" | jq -r .h) pt, raw $(echo "$line" | jq -r '.raw // "?"'), screen $(echo "$line" | jq -r '.screen // "?"'), docked $(echo "$line" | jq -r .docked), overlap $(echo "$line" | jq -r .overlap)"
  settle_wait "$n" || true
  sleep 0.3
  web=$(echo "$line" | jq -r '.web'); safe=$(echo "$line" | jq -r '.safeTop')
  check "webMaxY ($(echo "$line" | jq -r .webMaxY)) === kbTop ($(echo "$line" | jq -r .kbTop)) within 1 pt" "echo '$line' | jq -e '((.webMaxY - .kbTop) | fabs) <= 1'"
  check "ih ($(sj .ih)) === web − safeTop ($web − $safe) within 1 px" "jq -e --argjson w '$web' --argjson s '$safe' '((.ih - (\$w - \$s)) | fabs) <= 1' '$BASE/settle.json'"
  check "vvh ($(sj .vvh)) === ih ($(sj .ih))" "jq -e '((.vvh - .ih) | fabs) <= 1' '$BASE/settle.json'"
  check "docScrollY === 0 ($(sj .docScrollY))" "jq -e '.docScrollY == 0' '$BASE/settle.json'"
  safe_now
  record "P13-9: the first responder's accessory view $(jq -c '.accessory // "none"' "$BASE/safe.json")"
  check "no WebKit ‹ › Done bar (the first responder's inputAccessoryView is none: $(jq -c '.accessory // "none"' "$BASE/safe.json"))" "[ \"\$(saj '.accessory == null')\" = true ]"
  dump
  [ "$(dj '.phone.strip != null')" = true ] || missing "Phase 12's keyboard bar"
  check "the bar in outline mode ($(dj .phone.strip.mode))" "[ \"\$(dj .phone.strip.mode)\" = outline ]"
  check "its inner row wider than its box ($(dj .phone.strip.row.scrollWidth) > $(dj .phone.strip.row.clientWidth))" "jq -e '.phone.strip.row.scrollWidth > .phone.strip.row.clientWidth' '$BASE/dom.json'"
  check "its actions in the iPhone's order, Ryan's 2026-12-04 ($(jq -c '[.p12.kbButtons | keys_unsorted[]]' "$BASE/dom.json"))" "jq -e --argjson a '$KB_ACTIONS_PHONE' '[.p12.kbButtons | keys_unsorted[]] == \$a' '$BASE/dom.json'"
  check "New line in view at rest: the row unscrolled (scrollLeft $(dj .phone.strip.row.scrollLeft)), its centre hits it, its box inside the capsule left of Dismiss ($(djc '.p12.kbButtons.newline // null'), Dismiss x $(dj '.p12.kbButtons.dismiss.x // null'))" "jq -e '.phone.strip.row.scrollLeft == 0 and .p12.kbButtons.newline.hit == true and .p12.kbButtons.newline.x >= .phone.strip.rect.x and (.p12.kbButtons.newline.x + .p12.kbButtons.newline.w) <= .p12.kbButtons.dismiss.x' '$BASE/dom.json'"
  r=$(djc .phone.strip.rect); sl0=$(dj .phone.strip.row.scrollLeft)
  y=$(echo "$r" | jq '.y + .h / 2')
  from=$(R "$(echo "$r" | jq '.x + .w * 0.75')" "$y"); to=$(R "$(echo "$r" | jq '.x + .w * 0.15')" "$y")
  n=$(jl_count); l=$(log_count)
  sk "fdrag:$from,$to,40,300" >/dev/null
  sleep 0.8
  dump
  sl1=$(dj .phone.strip.row.scrollLeft)
  check "a horizontal finger drag across the row scrolls it (scrollLeft $sl0 → $sl1)" "awk -v a='$sl0' -v b='$sl1' 'BEGIN { exit !(a != b) }'"
  check "…and taps nothing (no strip record) and keeps the keyboard (no [pf-kb] hide)" "! python3 '$H' last-since '$(jl)' '$n' strip >/dev/null 2>&1 && ! kb_line '$l' hide >/dev/null 2>&1"
  b=$(djc '.p12.kbButtons.indent // empty')
  if [ -z "$b" ]; then
    step FAILED "missing target: the bar's Indent (scrolled out of reach?)"
  else
    if [ "$(echo "$b" | jq -r .hit)" != true ]; then
      record "Indent's centre is not hit-testable after the drag ($b): the row scrolled back"
      sk "fdrag:$to,$from,40,300" >/dev/null; sleep 0.8; dump; b=$(djc '.p12.kbButtons.indent // empty')
    fi
    tap_at "$(echo "$b" | jq '.x + .w / 2')" "$(echo "$b" | jq '.y + .h / 2')" "[data-kb-action]"
    sleep 0.9
    check "Indent: p12-39's parent is p12-38 in the store" "wait_for 5 \"[ \\\"\\\$(parent_of '$id39')\\\" = '$id38' ]\""
  fi
  dump
  check "the caret line inside the outline's box ($(sjc '.caret // null' 2>/dev/null || echo null) in $(djc .phone.outline.rect))" "jq -e --slurpfile d '$BASE/dom.json' '.caret != null and .caret.top >= \$d[0].phone.outline.rect.y - 0.5 and .caret.bottom <= (\$d[0].phone.outline.rect.y + \$d[0].phone.outline.rect.h) + 0.5' '$BASE/settle.json'"
  shot 02-keyboard
  blur_all
}
sjc() { jq -c "$1" "$BASE/settle.json"; }

# caret (15) — the caret rule by finger on a phone (design-caret §10.3; docs/mobile/soft-keyboard.md §13),
# as the Phase 12 check's group of the same name on the iPad: a row being edited that a gesture takes away
# hands the caret AND the keyboard to its neighbour in the same step — Kind ▸ Divider, the chevron over
# the caret, the TopBar's Undo of a Return, a tick under Hide Completed; a bullet, ‹ and the back swipe
# keep a caret that was there and make none where there was none; a "+" raises the keyboard for its new
# row, or keeps the one that is up. Each step reads what came after its own last finger (MARK): the `kb`
# records, the editor F10 finds active, and one letter typed by a finger on the soft keyboard, read back
# from the store — a dead caret takes none. The letter's place is proved first, so a letter that goes
# nowhere later is the app's, not the finger's. Seen to FAIL (2026-12-23) with the Mac's waits: the divider
# and the chevron, where that run was stopped; the rest is the iPad's group's to show.
LETTER_X=0.5   # `g` on the Air's soft keyboard, across its frame…
LETTER_UP=201  # …and its height above the keyboard's bottom, pt
RETURN_X=0.868
RETURN_UP=103
MARK=0
# store_has SQL — some node matches SQL within 3 s.
store_has() {
  local i
  for i in $(seq 1 12); do
    [ "$(sq "select count(*) from nodes where $1")" -gt 0 ] && return 0
    sleep 0.25
  done
  return 1
}
# soft_key X UP — a finger on the soft keyboard, X across its own frame (the last soft trace's `raw=`),
# UP pt above its bottom.
soft_key() {
  local line
  line=$(python3 "$H" kb-lines "$LOG" 0 | jq -c '[.[] | select(.soft == 1)] | last // empty')
  [ -n "$line" ] || inconclusive "no soft keyboard trace to aim a key from"
  sk "tap:$(echo "$line" | jq -r --argjson f "$1" --argjson u "$2" '(.raw | split(",") | map(tonumber)) as $r | (.screen | split(",") | map(tonumber)) as $s | "\(($r[0] + $r[2] * $f) / $s[0]),\(($r[1] + $r[3] - $u) / $s[1])"')" >/dev/null
}
kb_events() { python3 "$H" all-since "$(jl)" "$MARK" kb | jq -c 'map({phase, t, height, soft})'; }
# caret_tap RECT HIT [ROW] — a finger at RECT's middle, marked as the step's own.
caret_tap() {
  MARK=$(jl_count)
  tap_at "$(echo "$1" | jq '.x + .w / 2')" "$(echo "$1" | jq '.y + .h / 2')" "$2" "${3:-}"
}
# caret_bar LABEL HIT — a finger on the TopBar's LABEL.
caret_bar() {
  local r
  dump
  r=$(button "$1"); [ -n "$r" ] || missing "the TopBar's $1"
  caret_tap "$r" "$2"
}
# caret_glyph ID — a finger on row ID's glyph: a bullet zooms in, a checkbox ticks.
caret_glyph() {
  local r
  dump
  r=$(jq -c --arg id "$1" '[.gest.rows[] | select(.id == $id)][0].glyph // empty' "$BASE/dom.json"); [ -n "$r" ] || inconclusive "row $1's glyph is not on screen"
  caret_tap "$r" .glyph-slot "$1"
}
# caret_edit ID — a finger on row ID's text, the soft keyboard up (raised, or up already).
caret_edit() {
  local n
  dump
  n=$(jl_count)
  tap_row_text "$1"
  if kb_wait "$n" any 3 soft; then settle_wait "$n" || true; fi
  soft_up || inconclusive "no soft keyboard after a finger tap on row $1's text"
  dump
}
# pick_kind LABEL — the keyboard bar's Kind, then LABEL in its menu.
pick_kind() {
  local m
  kb_tap kind
  sleep 0.6; dump
  m=$(jq -c --arg l "$1" 'select(.shell.menu.open) | [.shell.menu.items[] | select(.label == $l)][0] // empty' "$BASE/dom.json")
  [ -n "$m" ] || missing "the Kind picker's $1 item"
  caret_tap "$m" '[data-row-actions-menu] [role="menuitem"]'
}
# row_name ID — a staged row's name, else "a new row" (one the harness did not stage), "nothing" for none.
row_name() {
  case "$1" in null|"") echo nothing ;; *) jq -r --arg id "$1" '[.p12.nodes | to_entries[] | select(.value.id == $id) | .key][0] // "a new row"' "$BASE/dom.json" ;; esac
}
# zoomed LABEL ID — the outline is zoomed into ID ("null": not zoomed).
zoomed() { check "$1: the outline is zoomed into $(row_name "$2") ($(row_name "$(dj .phone.drill)"))" "[ \"\$(dj .phone.drill)\" = '$2' ]"; }
# caret_kept LABEL ID SQL [show] — since MARK's finger: the caret in row ID, its editor active; no hide of
# the keyboard (or, with `show`, a soft keyboard risen), which is up now; and a letter typed on it goes
# into ID, SQL (a condition on `text`) saying where.
caret_kept() {
  local label=$1 id=$2 sql=$3 how=${4:-} evs
  sleep 0.8
  dump
  evs=$(kb_events)
  record "$label: the keyboard since the finger $evs; active $(sj .active) in $(row_name "$(dj .shell.editorNode)"), focus $(row_name "$(sj .focusId)")"
  if [ "$how" = show ]; then
    check "$label: a soft keyboard rises for it ($evs)" "echo '$evs' | jq -e 'any(.phase != \"hide\" and .soft == true)' && soft_up"
  else
    check "$label: the keyboard never went down ($evs)" "echo '$evs' | jq -e 'all(.phase != \"hide\")' && soft_up"
  fi
  check "$label: the caret in $(row_name "$id") (focus $(row_name "$(sj .focusId)"), $(sj .active) in $(row_name "$(dj .shell.editorNode)"))" "[ \"\$(sj .focusId)\" = '$id' ] && [ \"\$(sj .active)\" = editor ] && [ \"\$(dj .shell.editorNode)\" = '$id' ]"
  soft_up || { not_reached "$label: a letter typed (no soft keyboard to type on)"; return 0; }
  soft_key "$LETTER_X" "$LETTER_UP"
  check "$label: a letter typed on the soft keyboard is in that row, where the caret was" "store_has \"id = '$id' and $sql\""
}
# caret_none LABEL — since MARK's finger: no soft keyboard rose and nothing is focused.
caret_none() {
  local label=$1 evs
  sleep 1.2
  dump
  evs=$(kb_events)
  check "$label: no keyboard rises ($evs)" "echo '$evs' | jq -e 'all(.phase == \"hide\" or .soft != true)' && ! soft_up"
  check "$label: nothing is focused (active $(sj .active), focus $(sj .focusId))" "[ \"\$(sj .active)\" = body ] && [ \"\$(sj .focusId)\" = null ]"
}
# caret_rows — a fresh `p12`; ROW_A, ROW_B, ROW_C: three rows in a run, above where the keyboard reaches.
caret_rows() {
  staged stage-bottom 60
  dump
  ROW_A=$(node_id p12-22); ROW_B=$(node_id p12-23); ROW_C=$(node_id p12-24)
  [ -n "$ROW_A" ] && [ -n "$ROW_B" ] && [ -n "$ROW_C" ] || inconclusive "stage-bottom staged no p12-22 … p12-24"
}
g_caret() {
  local r at n0 id mid
  isolate
  need_cal
  # The letter's place, on a row nothing happens to.
  caret_rows
  caret_edit "$ROW_B"
  soft_key "$LETTER_X" "$LETTER_UP"
  store_has "id = '$ROW_B' and length(text) = 7" || inconclusive "the soft keyboard's letter ($LETTER_X across, $LETTER_UP pt up) typed nothing into the row a finger focused"
  # S1
  caret_rows
  caret_edit "$ROW_B"
  pick_kind Divider
  check "Kind ▸ Divider: the row being edited is a divider in the store" "store_has \"id = '$ROW_B' and kind = 'line'\""
  caret_kept "Kind ▸ Divider" "$ROW_C" "text like '_p12-24'"
  # S2, and S7 on what it leaves: p12-23 under a collapsed p12-22.
  caret_rows
  caret_edit "$ROW_B"
  kb_tap indent
  store_has "id = '$ROW_B' and parent = '$ROW_A'" || inconclusive "the bar's Indent did not put p12-23 under p12-22"
  sleep 0.6; dump
  r=$(jq -c --arg id "$ROW_A" '[.touch.rowControls[] | select(.id == $id)][0].chevron // empty' "$BASE/dom.json")
  [ -n "$r" ] || missing "p12-22's chevron"
  caret_tap "$r" .chevron "$ROW_A"
  caret_kept "the chevron over the caret" "$ROW_A" "text like 'p12-22_'"
  check "…and p12-22 is collapsed" "jq -e --arg id '$ROW_A' '.touch.collapsed | index(\$id) != null' '$BASE/dom.json'"
  caret_glyph "$ROW_A"
  sleep 0.4
  caret_edit "$ROW_B"
  zoomed "the bullet of a collapsed row" "$ROW_A"
  mid=$(jq '[.phone.outline.rect.y, .phone.strip.rect.y] | add / 2' "$BASE/dom.json")
  MARK=$(jl_count)
  sk "fdown:$(R 8 "$mid")" "fmove:$(R 128 "$mid"),200" fup >/dev/null
  sleep 0.6
  dump
  [ "$(dj .phone.drill)" = null ] || inconclusive "the back swipe did not go back (zoomed into $(dj .phone.drill))"
  caret_kept "the back swipe that hides the row being edited" "$ROW_A" "text like 'p12-22__'"
  # Dismiss sits outside the bar's scrolling row, always in view (`kb_tap` asks for left of it).
  if soft_up; then dump; tap_rect "$(djc .p12.kbButtons.dismiss)" "[data-kb-action]" "the bar's Dismiss"; sleep 0.8; fi
  caret_bar Forward null
  sleep 0.4; dump
  zoomed "› after Dismiss" "$ROW_A"
  caret_none "› after Dismiss"
  # S3
  caret_rows
  caret_edit "$ROW_B"
  at=$(dj .p12.sel.start); n0=$(sq 'select count(*) from nodes')
  soft_key "$RETURN_X" "$RETURN_UP"
  sleep 1.2
  dump
  { [ "$(sq 'select count(*) from nodes')" = $((n0 + 1)) ] && [ "$(sj .focusId)" != "$ROW_B" ] && [ "$(sj .active)" = editor ] && soft_up; } || inconclusive "the soft keyboard's Return made no new row with the caret in it (focus $(sj .focusId), $(sj .active))"
  caret_bar Undo '.topbar-right .bar-btn[aria-label="Undo"]'
  caret_kept "Undo of a Return made at $at" "$ROW_B" "length(text) = 7 and substr(text, 1, $at) = substr('p12-23', 1, $at) and substr(text, $((at + 2))) = substr('p12-23', $((at + 1)))"
  check "…and the new row is gone" "[ \"\$(sq 'select count(*) from nodes')\" = $n0 ]"
  # S4: Hide Completed first (its press ends an edit), then the row made a checkbox and ticked.
  caret_rows
  caret_bar "Hide completed" null
  sleep 0.8
  caret_edit "$ROW_B"
  pick_kind Checkbox
  store_has "id = '$ROW_B' and kind = 'checkbox'" || inconclusive "the Kind picker did not make p12-23 a checkbox"
  sleep 0.6
  caret_glyph "$ROW_B"
  check "a finger ticks it" "store_has \"id = '$ROW_B' and is_completed = 1\""
  sleep 1.4
  caret_kept "a tick under Hide Completed, once the row has gone" "$ROW_C" "text like 'p12-24_'"
  check "…and the ticked row is not drawn" "[ -z \"\$(text_rect '$ROW_B')\" ]"
  # S5
  caret_rows
  caret_edit "$ROW_B"
  caret_glyph "$ROW_B"
  caret_kept "a bullet, its row being edited" "$ROW_B" "length(text) = 7"
  zoomed "a bullet, its row being edited" "$ROW_B"
  caret_bar Back '.topbar-left .bar-btn[title="Back"]'
  caret_kept "‹, the row still in view" "$ROW_B" "length(text) = 8"
  zoomed "‹, the row still in view" null
  # S9: zoomed into a row with no child, whose one "+" is the bottom one, just under it.
  caret_rows
  caret_edit "$ROW_B"
  caret_glyph "$ROW_B"
  sleep 0.6; dump
  soft_up || { record "no keyboard up for the \"+\" while editing: a finger puts it back"; caret_edit "$ROW_B"; }
  r=$(djc '.targets[".add-child-btn"] // empty'); [ -n "$r" ] || missing "the bottom \"+\""
  caret_tap "$r" .add-child-btn
  check "a \"+\" while editing: a new row" "store_has \"parent = '$ROW_B'\""
  id=$(sq "select id from nodes where parent = '$ROW_B'")
  caret_kept "a \"+\" while editing" "$id" "length(text) = 1"
  # S6
  caret_rows
  caret_glyph "$ROW_B"
  caret_none "a bullet with nothing being edited"
  zoomed "a bullet with nothing being edited" "$ROW_B"
  caret_bar Back '.topbar-left .bar-btn[title="Back"]'
  caret_none "‹ with nothing being edited"
  zoomed "‹ with nothing being edited" null
  # S8: the "+" that ends p12's own list.
  caret_rows
  n0=$(sq 'select count(*) from nodes'); id=$(node_id p12)
  r=$(jq -c --arg id "$id" '[.touch.addRows[] | select(.parent == $id)][0].btn // empty' "$BASE/dom.json"); [ -n "$r" ] || missing "the \"+\" that ends p12's list"
  caret_tap "$r" .add-child-btn
  check "a \"+\" with nothing being edited: a row more" "wait_for 5 \"[ \\\"\\\$(sq 'select count(*) from nodes')\\\" = $((n0 + 1)) ]\""
  id=$(sq "select id from nodes where parent = '$id' order by position desc limit 1")
  caret_kept "a \"+\" with nothing being edited" "$id" "length(text) = 1" show
  blur_all
}

# outline_to_top — finger drags down the outline (a still end, no fling) until its scrollTop is 0:
# an earlier group's `stage-bottom` leaves the outline at the end of its range. Since C2 isolation's
# `unstage` scrolls it back to the top itself (the demo seed's ~300,000 px range is past any number of
# drags, and a drag's lift flings it, so iOS spent the next touch on stopping the scroll — C2's first
# run, 20261129-145248), so this normally returns at its first dump (up to eight drags; then the group
# goes on with what it has).
outline_to_top() {
  local i o
  for i in 1 2 3 4 5 6 7 8; do
    dump
    [ "$(dj '.phone.outline.scrollTop <= 0')" = true ] && return 0
    o=$(djc .phone.outline.rect)
    sk "fdrag:$(R "$(echo "$o" | jq '.x + .w * 0.6')" "$(echo "$o" | jq '.y + .h * 0.15')"),$(R "$(echo "$o" | jq '.x + .w * 0.6')" "$(echo "$o" | jq '.y + .h * 0.92')"),40,250" >/dev/null
    sleep 0.5
  done
  dump
}

# swipe (09) — Phase 11's back swipe on a phone: a glyph tap drills into a root; `fdown` at the
# page's left + 8 pt, mid-height, `fmove` 120 pt right in 200 ms, `fup` → back (`drill` null).
g_swipe() {
  local row g mid w
  isolate
  need_cal
  outline_to_top
  row=$(jq -c '[.phone.rowsOnScreen[] | select(.children > 0 and .kind == "bulletPoint" and .glyph != null)][0] // empty' "$BASE/dom.json")
  [ -n "$row" ] || inconclusive "no bullet with children on screen to drill into"
  g=$(echo "$row" | jq -c .glyph)
  tap_rect "$g" ".glyph-slot" "a bullet's glyph"
  sleep 0.9
  dump
  [ "$(dj .phone.drill)" = "$(echo "$row" | jq -r .id)" ] || inconclusive "the glyph tap did not drill into $(echo "$row" | jq -r .id) (drill $(dj .phone.drill))"
  step ok "a glyph tap drills into a root ($(dj .phone.drill))"
  mid=$(dj '.phone.outline.rect.y + .phone.outline.rect.h / 2'); w=$(dj .phone.inner.w)
  sk "fdown:$(R 8 "$mid")" "fmove:$(R 128 "$mid"),200" fup >/dev/null
  sleep 1
  dump
  record "the swipe's fdown edge flag: 0 (simkeys' default; a record-only probe of the system edge is not this group's)"
  check "the back swipe from the page's left + 8 goes back (drill $(dj .phone.drill))" "[ \"\$(dj .phone.drill)\" = null ]"
}

# touch (10) — Phase 11 on a phone, briefly, and the row's own actions where the iPhone has them since
# Ryan's 2026-12-04 (95c265c, approved in 5874d52): no row menu and no ⋯ on any row; a long-press on a
# row starts the touch selection (the row menu's old Select), and Pin to Focus / Unpin from Focus and
# Add note are buttons of the keyboard bar, run on the edited row. Until the Project Tracker's step 6.4
# this group still held a row for the in-app menu and took Pin / Unpin / Add Note from it — the C6
# routes as 13.1 built them —, which the phone has not offered since 95c265c; the group now judges the
# same routes where they live: a first finger tap on a row's text focuses it; a 700 ms hold on an
# unpinned, note-less row's text (claimed by the arena as a hold) opens NO menu and selects that row
# alone under the selection bar, with no ⋯ on any row; then, the row edited with the soft keyboard up,
# the bar's Pin → the store's is_highlighted 1 and the drawer (opened by a finger tap on the focus
# button) lists the row; a tap on the scrim closes it; the bar's same button on the pinned row → 0, no
# longer listed (its label, Unpin from Focus, is qa 24 I40's); the bar's Add note → the row's note
# editor focused, whether the soft keyboard stayed RECORDED. Last, the bar's Paste of the app's OWN copy
# (`paste_own_copy`); text another app copied is `foreign_paste`'s, recorded after every group.
hold_row() {
  local id=$1 r x y n
  r=$(text_rect "$id"); [ -n "$r" ] || inconclusive "row $id is not on screen"
  x=$(echo "$r" | jq '.x + ([16, .w / 2] | min)'); y=$(echo "$r" | jq '.y + .h / 2')
  n=$(jl_count)
  sk "hold:$(R "$x" "$y"),700" >/dev/null
  sleep 0.8
  python3 "$H" touch-down "$(jl)" "$n" | jq -e --arg id "$id" '.row == $id' >/dev/null || inconclusive "the long-press meant for $id landed elsewhere"
  python3 "$H" first-since "$(jl)" "$n" touch claim menu >/dev/null || inconclusive "the long-press on $id was not claimed as a hold"
  dump
}
# edit_row ID — a finger tap on row ID's text, the soft keyboard up and the outline bar over it.
edit_row() {
  local n
  n=$(jl_count)
  tap_row_text "$1"
  kb_wait "$n" any 4 soft || inconclusive "no soft keyboard after a finger tap on row $1's text"
  sleep 0.8
  dump
  [ "$(dj .phone.focusId)" = "$1" ] && [ "$(dj '.phone.strip.mode // "none"')" = outline ] || inconclusive "the tap did not leave row $1 edited under the outline bar (focus $(dj .phone.focusId), bar $(dj '.phone.strip.mode // "none"'))"
}
# kb_tap ACTION — the keyboard bar's ACTION button, tapped by a finger once it is in view: its centre
# hit-tests to it, between the capsule's left edge and Dismiss (the row is wider than its box, so a
# button of the later groups is first dragged into view by a finger, as `keyboard` drags the row — a
# drag taps nothing); the `strip` record must name ACTION.
kb_tap() {
  local a=$1 b r i y from to n
  for i in 1 2 3 4 5; do
    dump
    [ "$(dj '.phone.strip != null')" = true ] || missing "Phase 12's keyboard bar (for its $a)"
    b=$(jq -c --arg a "$a" '.p12.kbButtons[$a] // empty' "$BASE/dom.json")
    [ -n "$b" ] || missing "the keyboard bar's $a ($(djc '.p12.kbButtons | keys'))"
    if jq -e --arg a "$a" '.p12.kbButtons[$a] as $b | $b.hit == true and $b.x >= .phone.strip.rect.x and ($b.x + $b.w) <= .p12.kbButtons.dismiss.x' "$BASE/dom.json" >/dev/null 2>&1; then break; fi
    [ "$i" != 5 ] || inconclusive "the keyboard bar's $a never came into view ($b; the bar $(djc .phone.strip.rect))"
    r=$(djc .phone.strip.rect); y=$(echo "$r" | jq '.y + .h / 2')
    if [ "$(echo "$b" | jq --argjson s "$r" '.x + .w / 2 > $s.x + $s.w / 2')" = true ]; then
      from=$(R "$(echo "$r" | jq '.x + .w * 0.75')" "$y"); to=$(R "$(echo "$r" | jq '.x + .w * 0.15')" "$y")
    else
      from=$(R "$(echo "$r" | jq '.x + .w * 0.15')" "$y"); to=$(R "$(echo "$r" | jq '.x + .w * 0.75')" "$y")
    fi
    sk "fdrag:$from,$to,40,300" >/dev/null
    sleep 0.8
  done
  n=$(jl_count)
  tap_at "$(echo "$b" | jq '.x + .w / 2')" "$(echo "$b" | jq '.y + .h / 2')" "[data-kb-action]"
  python3 "$H" first-since "$(jl)" "$n" strip action "$a" >/dev/null || inconclusive "the tap meant for the keyboard bar's $a was taken as another button's"
}
g_touch() {
  local row id l
  isolate
  need_cal
  outline_to_top
  row=$(jq -c '[.phone.rowsOnScreen[] | select(.pinned == false and .noted == false and .kind == "bulletPoint" and .text != null)][1] // empty' "$BASE/dom.json")
  [ -n "$row" ] || inconclusive "no unpinned, note-less bullet on screen"
  id=$(echo "$row" | jq -r .id)
  tap_row_text "$id"
  sleep 0.8
  dump
  check "a first finger tap on a row's text focuses it (focusId $(dj .phone.focusId))" "[ \"\$(dj .phone.focusId)\" = '$id' ]"
  blur_all
  hold_row "$id"
  record "after the hold: menu $(dj .shell.menu.open), selected $(djc '[.gest.rows[] | select(.selected) | .id]'), the selection bar $(djc '.p12.selButtons | keys'), row ⋯ $(djc '.shell.rowMenus | length')"
  check "a 700 ms hold on the row's text opens no menu (the iPhone has had none since Ryan's 2026-12-04)" "[ \"\$(dj .shell.menu.open)\" = false ]"
  check "…it selects that row alone, under the selection bar (the menu's old Select)" "jq -e --arg id '$id' '([.gest.rows[] | select(.selected) | .id] == [\$id]) and ((.p12.selButtons | length) > 0)' '$BASE/dom.json'"
  check "…and no row on screen has a ⋯ ($(djc '.shell.rowMenus | length'))" "jq -e '(.shell.rowMenus | length) == 0' '$BASE/dom.json'"
  staged reset
  sleep 0.3
  if [ -z "$ROUTES_FROM_C6" ]; then
    record "Pin to Focus / Unpin from Focus / Add note: built in C6 (D13.13), on the keyboard bar since 95c265c"
    return 0
  fi
  edit_row "$id"
  kb_tap pin
  sleep 0.8
  check "the bar's Pin to Focus: the store's is_highlighted is 1" "wait_for 5 \"[ \\\"\\\$(sq \\\"select is_highlighted from nodes where id = '$id'\\\")\\\" = 1 ]\""
  dump
  local fb; fb=$(jq -c '[.phone.topbar.buttons[] | select(.label | startswith("Focus"))][0].rect // empty' "$BASE/dom.json")
  [ -n "$fb" ] || missing "the TopBar's focus button"
  tap_rect "$fb" "-" "the focus button"
  sleep 0.6; dump
  check "the drawer lists the pinned row" "jq -e --arg id '$id' '[.phone.drawer.members[].id] | index(\$id) != null' '$BASE/dom.json'"
  if [ "$(dj '.phone.drawer.scrim != null')" = true ]; then
    tap_at "$(dj '.phone.inner.w - 20')" "$(dj '.phone.inner.h / 2')" ".focus-scrim"
    sleep 0.6; dump
    check "a tap on the scrim closes the drawer" "[ \"\$(dj .phone.drawer.open)\" = false ]"
  else
    step FAILED "missing target: the drawer's scrim"
  fi
  edit_row "$id"
  kb_tap pin
  sleep 0.8
  check "the same button on the pinned row (Unpin from Focus): is_highlighted 0" "wait_for 5 \"[ \\\"\\\$(sq \\\"select is_highlighted from nodes where id = '$id'\\\")\\\" = 0 ]\""
  dump
  check "the drawer no longer lists it" "jq -e --arg id '$id' '[.phone.drawer.members[].id] | index(\$id) == null' '$BASE/dom.json'"
  [ "$(dj .phone.focusId)" = "$id" ] || edit_row "$id"
  l=$(log_count)
  kb_tap note
  sleep 1; dump
  check "the bar's Add note: the row's note editor focused ($(dj .phone.active))" "[ \"\$(dj .phone.focusId)\" = '$id' ] && [ \"\$(dj .phone.active)\" = textarea ]"
  record "after Add note the soft keyboard $(kb_line "$l" hide >/dev/null 2>&1 && echo 'went down' || echo 'stayed up')"
  blur_all
  paste_own_copy
}
# sel_tap ACTION — the selection bar's ACTION button, tapped by a finger once its centre hit-tests to it
# (the row is wider than its box: a finger drags it into view first); the `strip` record must name ACTION.
sel_tap() {
  local a=$1 b i y n
  for i in 1 2 3 4; do
    dump
    b=$(djc ".p12.selButtons[\"$a\"] // empty")
    [ -n "$b" ] || missing "the selection bar's $a ($(djc '.p12.selButtons | keys'))"
    [ "$(echo "$b" | jq .hit)" != true ] || break
    [ "$i" != 4 ] || inconclusive "the selection bar's $a never came into view ($b)"
    y=$(echo "$b" | jq '.y + .h / 2')
    sk "fdrag:$(R "$(dj '.phone.inner.w * 0.7')" "$y"),$(R "$(dj '.phone.inner.w * 0.2')" "$y"),40,300" >/dev/null
    sleep 0.8
  done
  n=$(jl_count)
  tap_rect "$b" "[data-sel-action]" "the selection bar's $a"
  python3 "$H" first-since "$(jl)" "$n" strip action "$a" >/dev/null || inconclusive "the tap meant for the selection bar's $a was taken as another button's"
}
# pasted_row SRC DST — the id of DST's next sibling when it is a copy of SRC (its text and kind, another id).
pasted_row() {
  sq "select n.id from nodes n, nodes s, nodes d where s.id = '$1' and d.id = '$2' and n.id <> s.id and n.text = s.text and n.kind = s.kind and n.parent is d.parent and n.position > d.position and not exists (select 1 from nodes m where m.parent is d.parent and m.position > d.position and m.position < n.position)"
}
# paste_own_copy — a row held, the selection bar's Copy and Done, another row edited, the keyboard bar's
# Paste: the copied row goes in as a NODE below the edited one, whose text stays, the caret in it and the
# soft keyboard still up. iOS asks before an app reads what ANOTHER app copied, never its own copy: a
# prompt here would hold the row back, so its arrival in the store with no answer given is the proof.
paste_own_copy() {
  local two src dst t0 c0 new l n
  dump
  two=$(jq -c '.phone.outline.rect as $o | [.phone.rowsOnScreen[] | select(.children == 0 and .noted == false and .kind == "checkbox" and .text != null and .top >= $o.y and .bottom <= $o.y + $o.h / 2) | .id][0:2]' "$BASE/dom.json")
  [ "$(echo "$two" | jq length)" = 2 ] || inconclusive "no two childless rows in the outline's upper half to copy and paste between"
  src=$(echo "$two" | jq -r '.[0]'); dst=$(echo "$two" | jq -r '.[1]')
  hold_row "$src"
  jq -e --arg id "$src" '[.gest.rows[] | select(.selected) | .id] == [$id]' "$BASE/dom.json" >/dev/null || inconclusive "the hold did not select row $src alone"
  n=$(jl_count)
  sel_tap copy
  check "the selection bar's Copy writes the pasteboard (a clipboard-write record)" "python3 '$H' first-since '$(jl)' '$n' clipboard-write"
  sel_tap done
  sleep 0.3
  edit_row "$dst"
  [ -z "$(pasted_row "$src" "$dst")" ] || inconclusive "a copy of row $src is below row $dst already"
  t0=$(sq "select hex(text) from nodes where id = '$dst'"); c0=$(sq 'select count(*) from nodes')
  l=$(log_count)
  kb_tap paste
  check "the bar's Paste of the app's own copy: the copied row is a new NODE below the edited one, no prompt in the way" "wait_for 5 \"[ -n \\\"\\\$(pasted_row '$src' '$dst')\\\" ]\""
  if [ "$CK" != 1 ]; then shot 08-paste-own-copy; not_reached "the pasted row's caret and keyboard (screenshot 08-paste-own-copy)"; return 0; fi
  new=$(pasted_row "$src" "$dst")
  check "…one row more, the edited row's own text untouched" "[ \"\$(sq 'select count(*) from nodes')\" = $((c0 + 1)) ] && [ \"\$(sq \"select hex(text) from nodes where id = '$dst'\")\" = '$t0' ]"
  sleep 0.8; dump
  check "…the caret in the pasted row (focusId $(dj .phone.focusId), $(dj .phone.active))" "[ \"\$(dj .phone.focusId)\" = '$new' ] && [ \"\$(dj .phone.active)\" = editor ]"
  check "…and the soft keyboard still up" "soft_up"
  record "during the paste the soft keyboard $(kb_line "$l" hide >/dev/null 2>&1 && echo 'went down and came back' || echo 'never moved')"
  blur_all
}

# drawer (14) — the focus pane as a left drawer over the outline (D13.23–D13.28; design-p13 §8.2
# group 14). Record from C1 (the phone's pane is the top strip there: M13.0), gating from 13.1's run
# at C6. Members come from the harness (`pin-members`), never the row menu, so the group judges
# whatever Q9 says, from C5a on.
calc() { awk "BEGIN { print $* }"; }
touch_claims_since() { python3 "$H" all-since "$(jl)" "$1" touch | jq -c '[.[] | select(.claim == "dismiss")]'; }
open_drawer() {
  local fb
  dump
  fb=$(jq -c '[.phone.topbar.buttons[] | select(.label | startswith("Focus"))][0].rect // empty' "$BASE/dom.json")
  [ -n "$fb" ] || missing "the TopBar's focus button"
  tap_rect "$fb" "-" "the focus button"
  sleep 0.4
  dump
}
dw() { dj '[280, .phone.inner.w - 56] | min'; }
g_drawer() {
  local n l m0 m1 o0 st0 gx gy gid g x y w w1 mid gr from to drift t i
  isolate
  need_cal
  outline_to_top
  staged pin-members
  dump
  record "pin-members: $(jq -c .ids "$BASE/staged.json")"
  check "pin-members: two members, a root whose target is not itself and a leaf whose target is itself ($(djc '[.phone.drawer.members[] | {id, target}]'))" "jq -e '.phone.drawer.members | length == 2 and .[0].target != .[0].id and .[1].target == .[1].id' '$BASE/dom.json'"
  # The scroll place: a finger drag up the outline.
  o0=$(djc .phone.outline.rect)
  from=$(R "$(echo "$o0" | jq '.x + .w * 0.6')" "$(echo "$o0" | jq '.y + .h * 0.75')"); to=$(R "$(echo "$o0" | jq '.x + .w * 0.6')" "$(echo "$o0" | jq '.y + .h * 0.35')")
  sk "fdrag:$from,$to,40,300" >/dev/null
  sleep 0.8; dump
  [ "$(dj '.phone.outline.scrollTop > 0')" = true ] || inconclusive "the outline did not scroll mid-range before the open (scrollTop $(dj .phone.outline.scrollTop))"
  # The ghost-click point: a plain row spanning a point in the strip the open drawer leaves; first
  # proved, with the drawer closed, to focus that row by a tap there.
  w=$(dw)
  gr=$(jq -c --argjson w "$w" '.phone as $p | [$p.rowsOnScreen[] | select((.kind == "bulletPoint" or .kind == "checkbox") and .top > $p.outline.rect.y + 40 and .bottom < $p.outline.rect.y + $p.outline.rect.h - 40 and .x <= $w + 20 and .x + .w >= $p.inner.w - 8)][0] // empty' "$BASE/dom.json")
  [ -n "$gr" ] || inconclusive "no plain row spans the strip the drawer will leave"
  gid=$(echo "$gr" | jq -r .id)
  gx=$(dj "(($w + 20) + (.phone.inner.w - 8)) / 2"); gy=$(echo "$gr" | jq '(.top + .bottom) / 2')
  n=$(jl_count); l=$(log_count)
  tap_at "$gx" "$gy" "-" "$gid"
  sleep 0.8; dump
  if [ "$(dj .phone.focusId)" != "$gid" ] || ! soft_line_since "$l"; then inconclusive "the guard's tap did not reach the page (focusId $(dj .phone.focusId), no soft keyboard line)"; fi
  step ok "the ghost-click point ($gx, $gy) focuses row $gid with the drawer closed"
  blur_all
  # Open.
  dump; o0=$(djc .phone.outline.rect); st0=$(dj .phone.outline.scrollTop)
  open_drawer
  check "a finger tap on the focus button opens the drawer (drawer.open $(dj .phone.drawer.open))" "[ \"\$(dj .phone.drawer.open)\" = true ]"
  check "the shell is (0, 44, $w, the body's height) ±1 ($(djc .phone.drawer.shell))" "jq -e --argjson w '$w' '.phone.drawer.shell | . != null and (.x | fabs) <= 1 and ((.y - 44) | fabs) <= 1 and ((.w - \$w) | fabs) <= 1' '$BASE/dom.json'"
  check "the outline's full rect and scrollTop unchanged ($o0, $st0 → $(djc .phone.outline.rect), $(dj .phone.outline.scrollTop))" "jq -e --argjson o '$o0' --argjson s '$st0' '.phone.outline | (.rect == \$o and .scrollTop == \$s)' '$BASE/dom.json'"
  shot 07-drawer-open
  [ "$(dj '.phone.drawer.scrim != null')" = true ] || missing "the drawer's scrim (.focus-scrim)"
  # Pans iOS routes in the UI process: vertical drags on a pane that does not overflow, and on the scrim.
  st0=$(dj .phone.outline.scrollTop)
  m1=$(djc '.phone.drawer.members[-1].title // empty')
  x=$(dj "$w / 2"); y=$(dj "[.phone.drawer.members[-1].title.y + .phone.drawer.members[-1].title.h + 20, .phone.inner.h - 230] | min")
  sk "fdrag:$(R "$x" "$(calc "$y + 200")"),$(R "$x" "$y"),40,300" >/dev/null
  sleep 0.6; dump
  check "a vertical drag on the drawer below its members leaves the outline ($(dj .phone.outline.scrollTop)) and the drawer open" "[ \"\$(dj .phone.outline.scrollTop)\" = '$st0' ] && [ \"\$(dj .phone.drawer.open)\" = true ]"
  x=$(dj '.phone.inner.w - 20')
  sk "fdrag:$(R "$x" "$(dj '.phone.inner.h * 0.75')"),$(R "$x" "$(dj '.phone.inner.h * 0.75 - 200')"),40,300" >/dev/null
  sleep 0.6; dump
  check "a vertical drag on the scrim leaves the outline ($(dj .phone.outline.scrollTop)) and the drawer open" "[ \"\$(dj .phone.outline.scrollTop)\" = '$st0' ] && [ \"\$(dj .phone.drawer.open)\" = true ]"
  # The scrim: a tap at the ghost-click point closes it and nothing reaches the row beneath.
  n=$(jl_count); l=$(log_count)
  tap_at "$gx" "$gy" ".focus-scrim"
  sleep 1; dump
  check "a tap on the scrim closes the drawer" "[ \"\$(dj .phone.drawer.open)\" = false ]"
  check "…and focuses nothing (focusId $(dj .phone.focusId)), no soft keyboard, no later record naming a row (no ghost click)" "[ \"\$(dj .phone.focusId)\" = null ] && ! soft_line_since '$l' && [ \"\$(python3 '$H' since '$(jl)' '$n' | jq '[.[] | select(.row != null and .row != \"\")] | length')\" = 0 ]"
  # The swipe.
  open_drawer
  mid=$(dj '.phone.outline.rect.y + .phone.outline.rect.h / 2')
  x=$(dj "$w * 0.75")
  n=$(jl_count)
  sk "fdown:$(R "$x" "$mid")" "fmove:$(R "$(dj "$w * 0.75 - 150")" "$mid"),200" fup >/dev/null
  sleep 0.8; dump
  check "a leftward swipe on the drawer closes it" "[ \"\$(dj .phone.drawer.open)\" = false ]"
  # The left edge: drilled one level, reopened, a rightward finger from the edge leaves it open.
  dump
  local row; row=$(jq -c '[.phone.rowsOnScreen[] | select(.children > 0 and .kind == "bulletPoint" and .glyph != null)][0] // empty' "$BASE/dom.json")
  if [ -n "$row" ]; then
    tap_rect "$(echo "$row" | jq -c .glyph)" ".glyph-slot" "a glyph"
    sleep 0.9; dump
    local drill; drill=$(dj .phone.drill)
    open_drawer
    sk "fdown:$(R 8 "$mid")" "fmove:$(R 128 "$mid"),200" fup >/dev/null
    sleep 0.8; dump
    check "with the drawer open a rightward finger from the left edge leaves it open and the drill ($drill → $(dj .phone.drill))" "[ \"\$(dj .phone.drawer.open)\" = true ] && [ \"\$(dj .phone.drill)\" = '$drill' ]"
  else
    not_reached "the left edge (no glyph to drill with)"
  fi
  # A drifting tap on member 0's first stage segment: no dismiss claim, its touchend not prevented.
  dump
  t=$(djc '.phone.drawer.members[0].stages[0] // empty')
  if [ -n "$t" ]; then
    n=$(jl_count)
    x=$(echo "$t" | jq '.x + .w / 2'); y=$(echo "$t" | jq '.y + .h / 2')
    sk "fdown:$(R "$x" "$y")" "fmove:$(R "$(calc "$x - 7")" "$y"),100" fup >/dev/null
    sleep 0.8; dump
    check "a 7 pt leftward drift on a stage segment: no dismiss claim ($(touch_claims_since "$n" | jq length)), the touchend not prevented, the drawer open" "[ \"\$(touch_claims_since '$n' | jq length)\" = 0 ] && [ \"\$(python3 '$H' all-since '$(jl)' '$n' touchend-done | jq '[.[] | select(.prevented)] | length')\" = 0 ] && [ \"\$(dj .phone.drawer.open)\" = true ]"
    record "the drift tap's stage change (iOS's tap tolerance): $(python3 "$H" all-since "$(jl)" "$n" compat | jq -c '[.[] | select(.event == "click")] | length') click(s)"
  else
    not_reached "the drifting tap (no stage segment on member 0)"
  fi
  # The grip: 40 pt right → min(280 + 40, inner.w − 56); then 40 pt LEFT → that less 40.
  dump
  g=$(djc '.phone.drawer.shell // empty')
  if [ -n "$g" ]; then
    n=$(jl_count)
    x=$(echo "$g" | jq '.x + .w - 4'); y=$(dj '.phone.outline.rect.y + .phone.outline.rect.h * 0.4')
    sk "fdrag:$(R "$x" "$y"),$(R "$(calc "$x + 40")" "$y"),40,300" >/dev/null
    sleep 0.6; dump
    w1=$(dj '.phone.drawer.shell.w')
    check "the grip 40 pt right: the shell $(dj '[280 + 40, .phone.inner.w - 56] | min') wide within 1 pt ($w1)" "jq -e '((.phone.drawer.shell.w - ([280 + 40, .phone.inner.w - 56] | min)) | fabs) <= 1' '$BASE/dom.json'"
    x=$(dj '.phone.drawer.shell.x + .phone.drawer.shell.w - 4')
    sk "fdrag:$(R "$x" "$y"),$(R "$(calc "$x - 40")" "$y"),40,300" >/dev/null
    sleep 0.6; dump
    check "then 40 pt LEFT: $w1 − 40 within 1 pt ($(dj .phone.drawer.shell.w)), no dismiss claim, still open" "jq -e --argjson w1 '$w1' '((.phone.drawer.shell.w - (\$w1 - 40)) | fabs) <= 1 and .phone.drawer.open' '$BASE/dom.json' && [ \"\$(touch_claims_since '$n' | jq length)\" = 0 ]"
  else
    not_reached "the grip (no shell)"
  fi
  # The reorder: member 0's handle held 700 ms and moved below member 1 → the store's focus order swapped.
  dump
  m0=$(djc '.phone.drawer.members[0] // empty'); m1=$(djc '.phone.drawer.members[1] // empty')
  if [ -n "$m0" ] && [ -n "$m1" ] && [ "$(echo "$m0" | jq '.handle != null')" = true ]; then
    local id0 id1 o_before o_after
    id0=$(echo "$m0" | jq -r .id); id1=$(echo "$m1" | jq -r .id)
    o_before=$(sq "select id from nodes where id in ('$id0', '$id1') order by focus_position" 2>/dev/null | tr '\n' ' ')
    x=$(echo "$m0" | jq '.handle.x + .handle.w / 2'); y=$(echo "$m0" | jq '.handle.y + .handle.h / 2')
    # BELOW member 1's rect (§8.2): the lowest of its title, disc, handle and stage segments, + 8. Its
    # title's bottom is not enough: a member's stage bar sits under its title, so a drop there is
    # above the member's middle — the pane's gap before it, where the dragged row already is (C5a's
    # first drawer run on a real drawer: no move_focus).
    sk "fdrag:$(R "$x" "$y"),$(R "$x" "$(echo "$m1" | jq '([.title, .disc, .handle] + (.stages // []) | map(select(. != null) | .y + .h) | max) + 8')"),700,400" >/dev/null
    sleep 1; dump
    o_after=$(sq "select id from nodes where id in ('$id0', '$id1') order by focus_position" 2>/dev/null | tr '\n' ' ')
    check "the handle's reorder swaps the two in the store's focus order ($o_before → $o_after), still open" "[ -n '$o_after' ] && [ '$o_before' != '$o_after' ] && [ \"\$(dj .phone.drawer.open)\" = true ]"
  else
    not_reached "the reorder (no two members with handles)"
  fi
  # The members: a tap on the root member's title, then on the leaf member's — closed, nothing
  # focused, no keyboard, the target on screen.
  local k id tgt st
  for k in 0 1; do
    dump
    [ "$(dj .phone.drawer.open)" = true ] || open_drawer
    m0=$(jq -c --argjson k "$k" '.phone.drawer.members as $m | ($m | map(select(.target != .id)) | first) as $root | ($m | map(select(.target == .id)) | first) as $leaf | (if $k == 0 then $root else $leaf end) // empty' "$BASE/dom.json")
    [ -n "$m0" ] || { not_reached "member $k's tap (no such member)"; continue; }
    id=$(echo "$m0" | jq -r .id); tgt=$(echo "$m0" | jq -r .target); st=$(dj .phone.outline.scrollTop)
    n=$(jl_count); l=$(log_count)
    tap_rect "$(echo "$m0" | jq -c .title)" ".focus-content" "member $id's title"
    sleep 1.2; dump
    check "member $k ($id → $tgt): closed, focusId null, no soft keyboard, its target on screen" "[ \"\$(dj .phone.drawer.open)\" = false ] && [ \"\$(dj .phone.focusId)\" = null ] && ! soft_line_since '$l' && jq -e --arg t '$tgt' '[.phone.rowsOnScreen[].id] | index(\$t) != null' '$BASE/dom.json'"
    [ "$k" = 0 ] || check "the far member's reveal moved the outline (scrollTop $st → $(dj .phone.outline.scrollTop))" "[ \"\$(dj .phone.outline.scrollTop)\" != '$st' ]"
  done
  # The dismiss (a guard): a focused row and a soft keyboard, then the focus button → open, hidden, nothing focused.
  staged pane-close
  dump
  local pr; pr=$(jq -c '[.phone.rowsOnScreen[] | select(.kind == "bulletPoint" and .text != null)][2] // empty' "$BASE/dom.json")
  if [ -n "$pr" ]; then
    n=$(jl_count); l=$(log_count)
    tap_row_text "$(echo "$pr" | jq -r .id)"
    kb_wait "$n" any 3 soft || true
    l=$(log_count)
    open_drawer
    check "the focus button over a focused row: the drawer open, a [pf-kb] hide, focusId null (D13.27)" "[ \"\$(dj .phone.drawer.open)\" = true ] && kb_line '$l' hide >/dev/null && [ \"\$(dj .phone.focusId)\" = null ]"
  else
    not_reached "the dismiss (no row to focus)"
  fi
  # An overflowing pane: fourteen members (pin-more's twelve roots; eight overflowed while every row drew a
  # stage bar, and a row in no phase draws none since 2026-12-15).
  staged pane-close
  staged pin-more
  open_drawer
  [ "$(dj '.phone.drawer.pane != null and .phone.drawer.pane.scrollHeight > .phone.drawer.pane.clientHeight')" = true ] || inconclusive "no overflow (fourteen members, the pane $(djc '.phone.drawer.pane | {scrollHeight, clientHeight}'))"
  # The pane's own scroll: a straight vertical drag in its lower third.
  st=$(dj .phone.drawer.pane.scrollTop); x=$(dj "$w / 2"); y=$(dj '.phone.drawer.pane.rect.y + .phone.drawer.pane.rect.h * 0.8')
  n=$(jl_count)
  sk "fdrag:$(R "$x" "$y"),$(R "$x" "$(calc "$y - 200")"),40,300" >/dev/null
  sleep 0.8; dump
  check "a straight vertical drag scrolls the pane ($st → $(dj .phone.drawer.pane.scrollTop)), no dismiss claim, still open" "[ \"\$(dj .phone.drawer.pane.scrollTop)\" != '$st' ] && [ \"\$(touch_claims_since '$n' | jq length)\" = 0 ] && [ \"\$(dj .phone.drawer.open)\" = true ]"
  # The drift move (M13.58's simulator half): 9 pt left and 6 pt up in 48 ms, then 190 pt up.
  st=$(dj .phone.drawer.pane.scrollTop); y=$(dj '.phone.drawer.pane.rect.y + .phone.drawer.pane.rect.h * 0.8')
  n=$(jl_count)
  sk "fdown:$(R "$x" "$y")" "fmove:$(R "$(calc "$x - 9")" "$(calc "$y - 6")"),48" "fmove:$(R "$(calc "$x - 9")" "$(calc "$y - 196")"),200" fup >/dev/null
  sleep 0.8; dump
  drift=$(python3 "$H" since "$(jl)" "$n" | jq -c '[.[] | select(.type == "pointerdown" or .type == "pointercancel" or .type == "touch")]')
  echo "$drift" >"$EV/drift-move.$dev_key.json"
  if echo "$drift" | jq -e '(map(.type) | index("pointercancel")) as $c | (map(.type) | index("touch")) as $t | $c != null and ($t == null or $c < $t)' >/dev/null; then
    step INCONCLUSIVE "iOS took the drift press before the claim distance — non-discriminating (its pointercancel at $(echo "$drift" | jq -c '[.[] | select(.type == "pointercancel")][0] | {x, y}'))"
  else
    check "the drift move: no dismiss claim (9 < 2 × 6), still open" "[ \"\$(touch_claims_since '$n' | jq length)\" = 0 ] && [ \"\$(dj .phone.drawer.open)\" = true ]"
  fi
  record "after the drift move the pane's scrollTop $st → $(dj .phone.drawer.pane.scrollTop) (recorded, never judged)"
  mid=$(dj '.phone.outline.rect.y + .phone.outline.rect.h / 2')
  sk "fdown:$(R "$(dj "$w * 0.75")" "$mid")" "fmove:$(R "$(dj "$w * 0.75 - 150")" "$mid"),200" fup >/dev/null
  sleep 0.8; dump
  check "the leftward swipe again closes it" "[ \"\$(dj .phone.drawer.open)\" = false ]"
  # Closed, its pane still overflowing: drilled, the back swipe from the page's left + 8 still goes back.
  row=$(jq -c '[.phone.rowsOnScreen[] | select(.children > 0 and .kind == "bulletPoint" and .glyph != null)][0] // empty' "$BASE/dom.json")
  if [ -n "$row" ]; then
    tap_rect "$(echo "$row" | jq -c .glyph)" ".glyph-slot" "a glyph"
    sleep 0.9
    sk "fdown:$(R 8 "$mid")" "fmove:$(R 128 "$mid"),200" fup >/dev/null
    sleep 0.9; dump
    check "with the drawer closed (its pane overflowing) the back swipe goes back (drill $(dj .phone.drill))" "[ \"\$(dj .phone.drill)\" = null ]"
  else
    not_reached "the back swipe beside a closed overflowing pane (no glyph)"
  fi
  staged pane-close
  staged unpin-members
  blur_all
}

# pair (11) — a second launch on an EMPTY, never-configured leaf: the card; a finger on its field → a
# soft keyboard, visualViewport.scale 1, Phase 12's bar in field mode; the focused field inside
# `.pair-screen`'s visible box and the card's title at or below the screen's top; Dismiss; terminate.
# A guard in portrait: the card fits with the keyboard up.
g_pair() {
  local leaf n
  isolate
  need_cal
  leaf="p13-pair-$TS.sqlite"
  xcrun simctl terminate "$U" "$BUNDLE" >/dev/null 2>&1 || true
  n=$(jl_count)
  SIMCTL_CHILD_PROMPTFLOW_STORE="$leaf" SIMCTL_CHILD_PROMPTFLOW_SPIKE=1 \
    xcrun simctl launch --terminate-running-process "$U" "$BUNDLE" >/dev/null 2>&1 || helper_failed "simctl launch (the empty leaf)" 1
  wait_for 60 "python3 '$H' first-since '$(jl)' '$n' session" || inconclusive "no session record from the empty leaf's launch"
  sleep 2
  # A fresh page shows the spike panel unfolded, over the card: fold it first.
  nf fold
  sleep 0.6
  dump
  [ "$(dj '.phone.pair != null')" = true ] || missing "the pairing card (an empty, never-configured store)"
  step ok "the empty store opens on the pairing card"
  n=$(jl_count)
  tap_rect "$(djc .phone.pair.field)" ".pair-input" "the pairing field"
  if kb_wait "$n" any 3 soft; then settle_wait "$n" || true; else inconclusive "no soft keyboard after a finger tap on the pairing field"; fi
  sleep 0.5; dump
  check "visualViewport.scale is 1 ($(dj .phone.vvScale))" "[ \"\$(dj .phone.vvScale)\" = 1 ]"
  check "Phase 12's bar in field mode ($(dj '.phone.strip.mode // "no bar"'))" "[ \"\$(dj '.phone.strip.mode')\" = field ]"
  check "the focused field inside .pair-screen's visible box ($(djc .phone.pair.field) in $(djc .phone.pair.screen))" "jq -e '.phone as \$p | \$p.pair as \$s | ([(\$s.screen.y + \$s.screen.h), (\$p.inner.h - \$p.bottomBar)] | min) as \$v | \$s.field.y >= \$s.screen.y - 0.5 and \$s.field.y + \$s.field.h <= \$v + 0.5' '$BASE/dom.json'"
  check "the card's title at or below the screen's top ($(dj .phone.pair.title.y) ≥ $(dj .phone.pair.screen.y))" "jq -e '.phone.pair | .title.y >= .screen.y - 0.5' '$BASE/dom.json'"
  shot 06-pair-keyboard
  blur_all
  xcrun simctl terminate "$U" "$BUNDLE" >/dev/null 2>&1 || true
  rm -f "$BASE/installed.$dev_key.running"
}

# foreign_paste — the toolbar's Paste of text ANOTHER app copied (`simctl pbcopy`), where iOS may put up
# its "Allow Paste" prompt. RECORDED only, in no group: nothing here can answer that prompt, and it would
# block every later step, so it runs after the device's last group, on a launch of its own, and ends the
# app. Every word of its helpers is a note — a target missing or a finger missed ends it, and judges nothing.
foreign_paste() {
  local n id mark
  step() { shift; note "foreign paste (record only): $*"; }
  GKEY=foreign-paste; HELPERS=/dev/null
  [ -n "$U" ] && [ -f "$BASE/installed.$dev_key" ] || inconclusive "no app"
  need_cal
  mark="pf-phone-check $TS"
  if pgrep -x Simulator >/dev/null; then inconclusive "Simulator.app is running: its pasteboard sync would reach this Mac's"; fi
  printf '%s' "$mark" | xcrun simctl pbcopy "$U" || helper_failed "simctl pbcopy" 1
  n=$(jl_count)
  SIMCTL_CHILD_PROMPTFLOW_STORE="$LEAF" SIMCTL_CHILD_PROMPTFLOW_SPIKE=1 \
    xcrun simctl launch --terminate-running-process "$U" "$BUNDLE" >/dev/null 2>&1 || helper_failed "simctl launch" 1
  wait_for 60 "python3 '$H' first-since '$(jl)' '$n' session" || inconclusive "no session record from its launch"
  sleep 2
  isolate
  outline_to_top
  id=$(jq -r '[.phone.rowsOnScreen[] | select(.children == 0 and .kind == "checkbox" and .text != null)][1].id // empty' "$BASE/dom.json")
  [ -n "$id" ] || inconclusive "no childless row on screen"
  edit_row "$id"
  # Under iOS's prompt the page stands still, so not even the finger's own record arrives (seen twice,
  # 2026-12-23): that is the prompt showing, not a missed finger, and the picture says which.
  ( kb_tap paste ) || true
  sleep 3
  shot 09-foreign-paste
  if [ "$(sq "select instr(text, '$mark') > 0 from nodes where id = '$id'")" = 1 ]; then
    record "the text went into the row with no prompt"
  else
    record "the text had not gone in after 3 s — a prompt, or nothing read: see 09-foreign-paste.png"
  fi
}

# shots (12) — on the HOST, after `pair`: every shot the groups took present, the set at half size as
# 128-colour palette PNGs within the 1.5 MB budget (Phase 2's), each one's pixel size recorded.
SHOTS_BUDGET=1500000
SAVED_SHOTS="01-portrait-outline 02-keyboard 03-settings-sheet 04-template-sheet-keyboard 05-topbar-font-cap-drilled 06-pair-keyboard 07-drawer-open"
g_shots() {
  local s total=0 sz
  mkdir -p "$BASE/small"
  for s in $SAVED_SHOTS; do
    if [ ! -f "$EV/$s.png" ]; then step FAILED "missing shot $s (its group did not stage it)"; continue; fi
    if python3 "$H" shrink "$EV/$s.png" "$BASE/small/$s.png"; then
      sz=$(wc -c <"$BASE/small/$s.png" | tr -d ' ')
      total=$((total + sz))
      step ok "$s present ($(python3 "$H" png-size "$EV/$s.png") px; $sz bytes at half size)"
    else
      step FAILED "the shot $s could not be shrunk"
    fi
  done
  check "the set within the ${SHOTS_BUDGET}-byte budget ($total bytes)" "[ '$total' -le '$SHOTS_BUDGET' ]"
}

# ---- the runner --------------------------------------------------------------------------------
gating_of() { local g; for g in "${GATING[@]+"${GATING[@]}"}"; do [ "$g" = "$1" ] && return 0; done; return 1; }
# run_group NAME FN [PREFIX] — the group in a subshell (errexit on inside it, the subshell not in a
# checked context): its steps collected, then its file written from them the moment it ends.
run_group() {
  local name=$1 fn=$2 pre=${3:-} rc v
  GKEY="${pre}$(num_of "$name")-$name"
  STEPS="$BASE/steps.$GKEY"; HELPERS="$BASE/helpers.$GKEY"
  : >"$STEPS"; : >"$HELPERS"
  rm -f "$BASE/group-exit-1" "$BASE/group-exit-2"
  say "--- ${pre:+SE }$name$( [ -z "$pre" ] && gating_of "$name" && echo ' (gating)' || echo ' (record)')"
  set +e
  ( set -e; GROUP=$name; "$fn" )
  rc=$?
  set -e
  # Only the group's own `missing` (1) or `inconclusive` (2) ends it with those codes on purpose; the
  # same code from anything else — a tool failing under set -e, an unbound variable under set -u —
  # is the body stopping, never a verdict (Phase 11's R19): its file gets a FAILED step for it.
  case "$rc" in
    1) [ -f "$BASE/group-exit-1" ] || rc=101 ;;
    2) [ -f "$BASE/group-exit-2" ] || rc=102 ;;
  esac
  if v=$(python3 "$H" group-file "$EV/groups/$GKEY.json" "$name" "$STEPS" "$HELPERS" "$rc" ""); then :; else v="FAIL (no group file: the judge failed)"; fi
  say "  → $name: $v"
  # Whatever a group left behind on the device: no finger down.
  if [ -n "$U" ] && [ -x "$SIMKEYS" ]; then "$SIMKEYS" "$U" freset >/dev/null 2>&1 || true; fi
}

# run_device KIND PREFIX GROUPS… — this run's own device of KIND, its logs, and the groups on it.
run_device() {
  local kind=$1 pre=$2 g; shift 2
  U=""; DATA=""; STORE=""; CAL=""
  case "$kind" in
    air) dev_key=air; dev_name="iPhone Air"; dev_rt=$AIR_RT; LEAF="p13-$TS.sqlite"; SHOT_PREFIX=""; NAME_PREFIX="" ;;
    se) dev_key=se; dev_name="iPhone SE (2nd generation)"; dev_rt=$SE_RT; LEAF="p13se-$TS.sqlite"; SHOT_PREFIX="se-"; NAME_PREFIX="se-" ;;
  esac
  say "--- the check's own $dev_name"
  if make_device "$kind"; then
    say "  $DEVNAME ($U) booted"
    [ -n "$LOGPID" ] && kill "$LOGPID" 2>/dev/null; [ -n "$LOGALLPID" ] && kill "$LOGALLPID" 2>/dev/null
    : >"$LOG"
    xcrun simctl spawn "$U" log stream --style compact \
      --predicate 'process == "PromptFlow" AND (eventMessage CONTAINS "[pf-kb" OR eventMessage CONTAINS "[pf-shell" OR eventMessage CONTAINS "[pf-input")' >>"$LOG" 2>/dev/null &
    LOGPID=$!
    xcrun simctl spawn "$U" log stream --style compact --predicate 'process == "PromptFlow"' >>"$EV/app-log-all.txt" 2>/dev/null &
    LOGALLPID=$!
    sleep 2
  else
    note "could not create and boot the $dev_name device (its groups are INCONCLUSIVE: no device)"
    U=""
  fi
  for g in "$@"; do
    run_group "$g" "g_$g" "$pre"
    if [ "$g" = launch ]; then
      [ -f "$BASE/data.$dev_key" ] && { DATA=$(cat "$BASE/data.$dev_key"); STORE="$DATA/$LEAF"; }
      [ -f "$BASE/cal" ] && CAL=$(cat "$BASE/cal") && rm -f "$BASE/cal"
    fi
  done
  [ -n "$DATA" ] && [ -f "$DATA/spike.jsonl" ] && cp "$DATA/spike.jsonl" "$EV/${NAME_PREFIX}spike.jsonl"
  [ -n "$U" ] && cp "$LOG" "$EV/${NAME_PREFIX}app-log.txt.snapshot" 2>/dev/null || true
  return 0
}

body() {
  say "Phase 13 check — app $(basename "$APP") built from $SHA, its own iPhone Air${SE:+ and iPhone SE}, gating [${GATING[*]+${GATING[*]}}]"
  echo "app $APP, built from $SHA; gating [${GATING[*]+${GATING[*]}}]; $(date)" >>"$EV/evidence.txt"
  say "--- build the driver"
  swiftc -O "$REPO/scripts/simkeys.swift" -o "$SIMKEYS" 2>&1 | grep -v warning || true
  [ -x "$SIMKEYS" ] || { echo "FAILED: simkeys did not build" >&3; return 1; }
  U=""
  run_group plist g_plist
  run_device air "" launch safe topbar sheets keyboard caret swipe touch drawer pair
  set +e
  ( set -e; foreign_paste )
  set -e
  [ -z "$U" ] || xcrun simctl terminate "$U" "$BUNDLE" >/dev/null 2>&1 || true
  run_group shots g_shots
  if [ -n "$SE" ]; then
    run_device se "se-" "${SE_GROUPS[@]}"
  fi
  probes
  pages
  : >"$EV/BODY_DONE"
}

# probes — the numbers C1 records for the plan (design-p13 §8.2's P13-2, -3, -7, -8, -9, -10).
probes() {
  local k
  {
    echo "{"
    echo "\"plist\": $(cat "$BASE/plist.json" 2>/dev/null | tr '\n' ' ' || echo null)$( [ -f "$BASE/plist.json" ] || echo null),"
    for k in air se; do
      echo "\"$k\": {"
      echo "\"page\": $(cat "$BASE/page.$k.json" 2>/dev/null || echo null),"
      echo "\"firstSafe\": $(cat "$BASE/screen.$k.json" 2>/dev/null || echo null),"
      echo "\"chrome\": $(cat "$BASE/chrome.$k.json" 2>/dev/null || echo null),"
      echo "\"keyboard\": $(cat "$BASE/kb-line.$k.json" 2>/dev/null || echo null)"
      echo "},"
    done
    echo "\"calibration\": $(jq -c -s '.' "$EV"/groups/*launch.json 2>/dev/null | jq -c '[.[] | .steps[] | select(.name | startswith("P13-8"))]' 2>/dev/null || echo null),"
    echo "\"banner\": \"$(cat "$BASE/banner" 2>/dev/null || echo unknown)\""
    echo "}"
  } >"$EV/probes.json"
  jq . "$EV/probes.json" >/dev/null 2>&1 || note "probes.json is not valid JSON (a probe did not run to its end)"
}

# pages — P13-2: this run's measured pages into the evidence (phone-pages.sim.json); compared with the
# committed file, a difference printed as a (record) line; written to docs/mobile/phase13/ ONLY under
# --commit-pages.
pages() {
  local k files=""
  for k in air se; do [ -f "$BASE/page.$k.json" ] && files="$files $BASE/page.$k.json"; done
  if [ -z "$files" ]; then note "P13-2: no page measured"; return 0; fi
  # shellcheck disable=SC2086
  jq -s '{schema: 1, pages: .}' $files >"$EV/phone-pages.sim.json"
  if [ -f "$PAGES_FILE" ]; then
    if jq -e --slurpfile c "$PAGES_FILE" '. as $m | [$m.pages[] | . as $p | ($c[0].pages[] | select(.device == $p.device)) as $q | ($p == $q)] | all' "$EV/phone-pages.sim.json" >/dev/null 2>&1; then
      say "  (record) P13-2: this run's pages equal the committed phone-pages.sim.json"
    else
      say "  (record) P13-2: this run's pages differ from the committed phone-pages.sim.json: $(jq -c '.pages' "$EV/phone-pages.sim.json")"
    fi
  fi
  if [ -n "$COMMIT_PAGES" ]; then
    mkdir -p "$(dirname "$PAGES_FILE")"
    cp "$EV/phone-pages.sim.json" "$PAGES_FILE"
    say "  P13-2: written to ${PAGES_FILE#"$REPO"/} (--commit-pages)"
  fi
}

# finish — the summary from the group files and the gating list only, then the verdict line.
finish() {
  local rc
  echo
  say "--- summary"
  rc=$(python3 "$H" summary "$EV" "${GATING[*]+${GATING[*]}}" $GROUP_KEYS) || rc=1
  cat "$EV/summary.txt"
  if [ -n "$SAVE_SHOTS" ] && [ "$rc" = 0 ] && [ -z "$SELFTEST" ]; then save_shots; fi
  case "$rc" in
    0) say "PHASE 13 CHECK PASSED (gating: ${GATING[*]+${GATING[*]}})" ;;
    2) say "PHASE 13 CHECK INCONCLUSIVE — re-run it, never count it" ;;
    *) say "PHASE 13 CHECK FAILED" ;;
  esac
  return "$rc"
}

# PF_P13_SELFTEST=summary:<dir>: the REAL summary over synthetic evidence — <dir>'s group files and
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

save_shots() {
  local out="$REPO/docs/mobile/phase13" s total
  mkdir -p "$out"
  rm -f "$out"/[0-9][0-9]-*.png
  for s in $SAVED_SHOTS; do [ -f "$EV/$s.png" ] && python3 "$H" shrink "$EV/$s.png" "$out/$s.png"; done
  total=$(cat "$out"/[0-9][0-9]-*.png 2>/dev/null | wc -c | tr -d ' ')
  {
    echo "# Phase 13 — the iPhone, in the simulator"
    echo
    echo "Screenshots from \`scripts/sim-phone-check.sh --save-shots\` (the Phase 13 check), taken of a debug build of \`$SHA\` on an iPhone Air simulator device the check created for itself, on a throwaway demo-seeded store, at half size as 128-colour palette PNGs. The full-resolution shots, the transcript and the evidence stay in \`target/sim-phone-check/<ts>/\`."
    echo
    echo "- \`01-portrait-outline.png\` — the outline in portrait at launch."
    echo "- \`02-keyboard.png\` — a row being edited above the soft keyboard and its toolbar."
    echo "- \`03-settings-sheet.png\` — Settings as a full-screen sheet at the largest text size."
    echo "- \`04-template-sheet-keyboard.png\` — the template sheet's body being edited above the keyboard."
    echo "- \`05-topbar-font-cap-drilled.png\` — the TopBar drilled at the largest text size."
    echo "- \`06-pair-keyboard.png\` — the pairing card with its field focused and the keyboard up."
    echo "- \`07-drawer-open.png\` — the focus pane open as a left drawer over the outline, two members showing."
  } >"$out/README.md"
  say "  $(ls "$out"/*.png 2>/dev/null | wc -l | tr -d ' ') shots ($total bytes) and README.md in docs/mobile/phase13/"
}

# The body runs in THIS shell, so the EXIT trap sees what it set up. Its last command is one line, so a
# save to this file mid-run never has bash read stray text (Phase 3's lesson).
exec > >(tee "$BASE/transcript.log") 2>&1
exec 3>&1
{ if [ -n "$SELFTEST" ]; then selftest; else body; finish; fi; exit $?; }
