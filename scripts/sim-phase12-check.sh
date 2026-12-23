#!/bin/bash
# The Phase 12 check, UNATTENDED: the soft keyboard in the iPad SIMULATOR (design-p12 §8) — the
# keyboard's frame and the web view under it, the caret kept in view, the keyboard toolbar, the
# TopBar's Undo / Redo, touch multi-select and text selection — driven by FINGERS (simkeys' `tap:`,
# `dtap:`, `hold:`, `fdown` / `fmove` / `fup` / `fdrag`) and DARWIN NOTIFICATIONS (`notifyutil -p
# com.ryandiv.promptflow-mobile.spike.<cmd>`, the debug harness's command channel), never a key
# until the last group: a HID key event may switch the simulator into hardware-keyboard mode. Read
# back from the native `[pf-kb]` trace, the spike recorder's `kb` / `kb-pre` / `kb-settle` / `sel` /
# `strip` records, the harness's `dom` dump (its `p12` section) and the throwaway demo-seeded
# store (sqlite3 -readonly). Never Ryan's store, keychain, hub or devices; no network at all (the
# store is never paired); and never the SHARED simulator's state: the check creates a simulator
# device of its own and deletes it on the way out.
#
#   PF_SIM_APP=<a DEBUG simulator .app built from a worktree at the commit under test> \
#     [PF_SIM_SHA=…] scripts/sim-phase12-check.sh [--save-shots]
#
#   PF_SIM_UDID      the SHARED simulator whose device type and runtime the check's own device copies
#                    (default 90246A0F-7BF0-4713-A9A5-B542E2FFD926, the iPad Pro 13-inch (M5), iOS
#                    26.5). It is only READ: never booted, shut down, erased or installed on — other
#                    agents' checks run there. A physical device's id is refused.
#   PF_SIM_SHA       the commit the app was built from (transcript, README)
#   PF_P12_GROUPS    run only these groups (space-separated; launch and soft-probe always run) — a
#                    partial run's verdict is never green (exit 2), as a mutation run's shortcut
#   PF_P12_BASELINE=1  the M12.0 baseline, for C1's build only: every expect of every group runs even
#                    after one fails, so the judgement (m12.0-judgement.txt) sees all of them;
#                    avoid-frame's docked frame change (kb-nudge) is recorded, not judged, and its
#                    root-lock step (kb-hold) is NOT run (recorded so); textsel's double tap may go
#                    undriven (recorded). A record, never a verdict: its exit is never 0 (review R20)
#   --save-shots     also write half-size 128-colour palette PNGs of the shots SAVED_SHOTS names
#                    (01–08, 05b) and a README to docs/mobile/phase12/ (a 1.5 MB budget; over it
#                    the check fails)
#   PF_P12_SELFTEST  the check's own exit logic, with no simulator, app or repo file touched (each goes
#                    through the same run_group, judge, verdict, EXIT trap and transcript as a real
#                    run): summary:<dir> — the REAL verdict over synthetic `result.<group>` files in
#                    <dir> (a group with none is `not run`; an optional `only` file stands for
#                    PF_P12_GROUPS, an optional `gating` file for the gating list); group:<pass|fail|
#                    inconclusive|missing|missed|abort:<n>> — every group of the gating list run
#                    through run_group with a body that passes, `fail`s, says `inconclusive`, finds a
#                    target missing (the judge's FAIL), misses a present target (INCONCLUSIVE) or exits
#                    <n> under `set -e`; hold:<pass|fail|inconclusive|abort:<n>> — avoid-frame's
#                    REAL hold_resize, then the group passes, fails, is INCONCLUSIVE or aborts, its
#                    `nf` posts listed (review R17: every way out posts kb-release);
#                    banner:<boot age s>:<window s>:<band,…> — launch's REAL banner_clear, each look
#                    reading the next band value (the last repeats; review R25); top:<n> — the
#                    body exits <n> before its end; pass:<secs> — a
#                    green run that sleeps first (a save to this file meanwhile must change nothing).
#                    PF_P12_GATING (a space-separated list) stands in for the gating file in a
#                    self-test ONLY. src/spike/phase12Check.test.ts pins 0 / 1 / 2 with it.
#
# Exit 0 every GATING group passed (the soft probe never gates: its FAIL alone stays a record in
# summary.txt — every later group raises the row's keyboard by a finger tap itself); 1 a gating group
# FAILED, or the soft probe FAILED and a gating group was INCONCLUSIVE after it (review R21: the
# product's failure, which `focus_row`'s "no soft keyboard" would otherwise report as a re-run), or
# the body did not run to its end — any status but 0, 1 or 2 from the body is mapped to 1, and so is
# a 2 a group's tool exited with rather than its `inconclusive`; 2 INCONCLUSIVE — the soft probe
# could not get the simulator out of hardware-keyboard mode, the harness could not trust its finger,
# its calibration or its staging, a gating group not run, or a partial run: never green, never
# retried inside a run; 2 too for a refusal (a rail); 143 when a signal stops it. Each step prints
# `ok:`, `FAILED:` or `INCONCLUSIVE:`; a record-only step prints `(record)`. The soft probe is the
# one non-gating group; it changes the exit code only as said here.
#
# THE JUDGE (design-p12 §8.1): a step whose TARGET is missing from the dump — a button, a bar or a
# menu item that does not exist yet — is that group's FAIL, recorded; a present target the finger
# missed (the pointerdown's `hit` names another target, or its `row` another row) is INCONCLUSIVE;
# only the soft probe's outcome makes the RUN inconclusive on its own.
#
# Groups, in this order (design-p12 §8.2; docs/mobile/phase12-gating.json lists the ones that gate,
# and from C9 every group but the soft probe gates — vitest pins it): launch (its own device created and booted, `simkeys
# hwkb:off`, install, launch, a fold and a dump, and the window scene's effectiveGeometry observed —
# review R3), soft-probe (never gating: a finger on a row and on
# a plain control <input> — a soft keyboard, else FAIL, or INCONCLUSIVE when the trace says the
# device is in hardware-keyboard mode), avoid-frame (D12.1: the web view ends at the keyboard, the
# visual viewport is the page, tao's Resized after the keyboard's own frame change judges it again
# and changes nothing (review R3), the root never pans — a finger pan on the TopBar, and a docked frame
# CHANGE: `stage-nudge` then `kb-nudge`; and — M12.31's simulator half, C9 — the ROOT LOCK alone:
# the resize held off (`kb-hold`), so the soft keyboard overlaps the web view as before D12.1, and a
# finger pan on the TopBar must still not pan the root), avoid-caret (the caret line inside the outline's box and
# above the keyboard: the last row, a prompt's last line, a note taller than the box), toolbar
# (12.1), undo (12.5), select (12.3), textsel (12.4), caret (design-caret §10.3: a row being edited that a
# gesture takes away hands caret and keyboard to its neighbour in the same step, and no gesture makes a
# caret where there was none), hidekey (gate 4's G4-1: the keyboard's OWN
# hide key ends the edit as Dismiss does, an empty new row pruned), return (informational: the soft keyboard's
# Return), probes (P1–P6, informational: design-p12 §8.3), and hard LAST (`hwkb:on`; HID keys allowed
# from here: a hardware keyboard's bar never resizes the page, and the shell clears one that docks —
# since C9 a synthetic one, `kb-bar`, as the simulator's hardware keyboard docks nothing).
#
# Rails, as scripts/sim-shell-check.sh's (that script is not edited): refuses any *ALLOW_REMOTE_SYNC
# (judged on grep's own status over the variables' NAMES); unsets every inherited SIMCTL_CHILD_*;
# refuses a physical device's id; refuses while Simulator.app runs, and never opens it; refuses an
# app that is not com.ryandiv.promptflow-mobile, and a release build (the debug-only `[pf-shell] main
# menu configured` line must appear); a throwaway store leaf p12-<ts>.sqlite launched with
# PROMPTFLOW_STORE, PROMPTFLOW_SPIKE=1 and PROMPTFLOW_DEMO_SEED=1; its OWN simulator device
# (`pf-p12-<ts>`, the shared device's type and runtime), which the clean-up on EXIT shuts down and
# deletes — after sending `keyup:cmd keyup:shift keyup:alt keyup:ctrl` and `freset`, terminating and
# uninstalling the app, and removing its scratch directory, on a failure too. FAILED lines and the
# evidence path go to the transcript on fd 3. Only a body that ran to its end exits 0. Every log
# reader splits on "\n" only (JSON.stringify leaves U+2028 raw; Phase 3's lesson).
#
# Evidence: target/sim-phase12-check/<ts>/ — transcript.log, evidence.txt (the probes' numbers, the
# soft-mode route, the raw keyboard frames, the device created and deleted), probes.json, spike.jsonl,
# app-log.txt ([pf-kb] / [pf-shell] / [pf-input] lines) and app-log-all.txt (the app's whole unified
# log), summary.txt (per group pass / FAIL / INCONCLUSIVE / record), checks.txt, and the full-size
# shots.
set -euo pipefail

# The groups (design-p12 §8.2), in run order. `return` and `probes` are record-only; `soft-probe`
# never gates (its INCONCLUSIVE makes the run's).
ALL_GROUPS=(launch soft-probe avoid-frame avoid-caret toolbar undo select textsel caret hidekey return probes hard)
RECORD_GROUPS=(return probes)

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BUNDLE=com.ryandiv.promptflow-mobile
SHARED="${PF_SIM_UDID:-90246A0F-7BF0-4713-A9A5-B542E2FFD926}"
SELFTEST="${PF_P12_SELFTEST:-}"
if [ -n "$SELFTEST" ]; then APP=""; else APP="${PF_SIM_APP:?set PF_SIM_APP to a debug simulator build of the commit under test}"; fi
SHA="${PF_SIM_SHA:-unknown}"
BASELINE="${PF_P12_BASELINE:-}"
ONLY="${PF_P12_GROUPS:-}"
GATING_FILE="$REPO/docs/mobile/phase12-gating.json"
NOTIFY_PREFIX=com.ryandiv.promptflow-mobile.spike.
SAVE_SHOTS=""
for arg in "$@"; do
  case "$arg" in
    --save-shots) SAVE_SHOTS=1 ;;
    *) printf 'sim-phase12-check: unknown argument %s\n' "$arg" >&2; exit 2 ;;
  esac
done

die() { printf 'sim-phase12-check: %s\n' "$*" >&2; exit 2; }

# ---- rails (judged before anything starts) ---------------------------------------------
# On grep's own status (sim-shell-check.sh's T8): under pipefail `env | grep -q … && die` could
# skip the die when env took SIGPIPE. Names only, every one read.
if grep -q 'ALLOW_REMOTE_SYNC$' < <(compgen -e); then die "an ALLOW_REMOTE_SYNC variable is set — this check reaches no hub at all"; fi
for v in $(env | sed -n 's/^\(SIMCTL_CHILD_[A-Za-z0-9_]*\)=.*/\1/p'); do unset "$v"; done
command -v jq >/dev/null || die "this needs jq"
# The gating list: docs/mobile/phase12-gating.json ({"schema": 1, "gating": [...]}), each name a group.
if [ -n "$SELFTEST" ] && [ -n "${PF_P12_GATING+x}" ]; then
  read -r -a GATING <<<"$PF_P12_GATING"
else
  [ -f "$GATING_FILE" ] || die "no $GATING_FILE"
  [ "$(jq -r '.schema' "$GATING_FILE")" = 1 ] || die "$GATING_FILE: schema 1 expected"
  read -r -a GATING < <(jq -r '.gating | join(" ")' "$GATING_FILE")
fi
for g in "${GATING[@]+"${GATING[@]}"}"; do
  case " ${ALL_GROUPS[*]} " in *" $g "*) ;; *) die "gating names $g, which is no group" ;; esac
  case "$g" in soft-probe) die "soft-probe never gates (its INCONCLUSIVE decides the run)" ;; esac
done
if [ -n "$SELFTEST" ]; then
  # The self-test touches no simulator, no app and no repo file, so it needs none of the rails below.
  [[ "$SELFTEST" =~ ^(summary:/.+|group:(pass|fail|inconclusive|missing|missed|abort:[0-9]+)|hold:(pass|fail|inconclusive|abort:[0-9]+)|banner:[0-9]+:[0-9]+:[0-9.]+(,[0-9.]+)*|top:[0-9]+|pass:[0-9]+)$ ]] || die "PF_P12_SELFTEST is summary:<absolute dir>, group:<pass|fail|inconclusive|missing|missed|abort:<n>>, hold:<pass|fail|inconclusive|abort:<n>>, banner:<boot age>:<window>:<band,…>, top:<n> or pass:<seconds>"
  if [[ "$SELFTEST" == summary:* ]]; then [ -d "${SELFTEST#summary:}" ] || die "PF_P12_SELFTEST=summary: names no directory"; fi
else
  case "$SHARED" in 4ACFB26F*|4CE17E70*|00008*) die "that is a physical device — the check runs only in a simulator" ;; esac
  xcrun simctl list devices | grep -q "($SHARED)" || die "no simulator $SHARED"
  if pgrep -x Simulator >/dev/null; then die "Simulator.app is running — quit it first (the check drives the simulator headlessly)"; fi
  for t in sqlite3 swiftc python3; do command -v "$t" >/dev/null || die "this needs $t"; done
  [ -z "$SAVE_SHOTS" ] || python3 -c 'from PIL import Image; Image.Quantize.MAXCOVERAGE' 2>/dev/null || die "--save-shots needs Pillow 9.1 or later (python3 -m pip install --user pillow)"
  [ -d "$APP" ] || die "no app at $APP"
  [ "$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$APP/Info.plist")" = "$BUNDLE" ] || die "$APP is not $BUNDLE"
fi

TS=$(date +%Y%m%d-%H%M%S)
LEAF="p12-$TS.sqlite"
[[ "$LEAF" =~ ^[A-Za-z0-9._-]+$ ]] || die "store leaf name"
DEVNAME="pf-p12-$TS"
BASE=$(mktemp -d "${TMPDIR:-/tmp}/pf-p12-check.XXXXXX")
BASE=$(cd "$BASE" && pwd -P)
EV="$REPO/target/sim-phase12-check/$TS"
[ -z "$SELFTEST" ] || EV="$BASE/ev"
mkdir -p "$EV"
SIMKEYS="$BASE/pf-simkeys"
# The self-test drives no finger: its driver is a no-op.
[ -z "$SELFTEST" ] || SIMKEYS=/usr/bin/true
H="$BASE/h.py"
LOGPID=""
LOGALLPID=""
INSTALLED=""
PASSED=""
U=""
: >"$EV/evidence.txt"
: >"$EV/summary.txt"
: >"$EV/checks.txt"
LOG="$EV/app-log.txt"
: >"$LOG"

exec 3>&2

cleanup() {
  local code=$?
  set +e
  if [ "$code" = 0 ] && [ -z "${PASSED:-}" ]; then echo "FAILED: the body did not run to its end (exit 0)" >&3; code=1; fi
  # Only the body's own end gives 0 or 2, and `fail` 1: a body that stopped before its end with any
  # other status (a tool's own 2 under `set -e`, simctl's 149, a SIGTRAP's 133…) is the harness
  # aborting — never INCONCLUSIVE (Phase 3's lesson, Phase 11's R19). A signal's 143 / 130 stays.
  if [ -z "${PASSED:-}" ] && [ "$code" != 1 ] && [ "$code" != 143 ] && [ "$code" != 130 ]; then
    echo "FAILED: the harness aborted (exit $code)" >&3
    code=1
  fi
  [ -f "$BASE/device" ] && U=$(cat "$BASE/device")
  if [ -n "$U" ]; then
    # A background finger sequence (simkeys lifts its finger on SIGTERM), then a lift and every
    # modifier up anyway — whatever ran, nothing is left down.
    if [ -f "$BASE/fg.pid" ]; then kill "$(cat "$BASE/fg.pid")" 2>/dev/null; sleep 0.3; fi
    if [ -x "$SIMKEYS" ]; then "$SIMKEYS" "$U" freset keyup:cmd keyup:shift keyup:alt keyup:ctrl >/dev/null 2>&1; fi
    xcrun simctl terminate "$U" "$BUNDLE" >/dev/null 2>&1
    [ -n "${DATA:-}" ] && [ -f "$DATA/spike.jsonl" ] && cp "$DATA/spike.jsonl" "$EV/spike.jsonl" 2>/dev/null
  fi
  [ -n "$LOGPID" ] && kill "$LOGPID" 2>/dev/null
  [ -n "$LOGALLPID" ] && kill "$LOGALLPID" 2>/dev/null
  if [ -n "$U" ]; then
    [ -n "$INSTALLED" ] && xcrun simctl uninstall "$U" "$BUNDLE" >/dev/null 2>&1
    # The device is this run's own: its name says so, and the shared one is never touched.
    if [ "$U" != "$SHARED" ] && xcrun simctl list devices | grep -q "$DEVNAME ($U)"; then
      xcrun simctl shutdown "$U" >/dev/null 2>&1
      xcrun simctl delete "$U" >/dev/null 2>&1 && echo "device: $DEVNAME ($U) deleted" >>"$EV/evidence.txt"
    fi
  fi
  echo "evidence: $EV" >&3
  sleep 0.5
  [ -f "$BASE/transcript.log" ] && cp "$BASE/transcript.log" "$EV/transcript.log"
  rm -rf "${BASE:?}"
  exit "$code"
}
trap cleanup EXIT

# ---- helpers (python for the JSON; every reader splits on "\n" only) -----------------------
cat >"$H" <<'PY'
# -*- coding: utf-8 -*-
import json, re, sys
cmd = sys.argv[1]

def lines(path, since):
    # "\n" only: str.splitlines() also breaks at U+2028 / U+2029, which JSON.stringify leaves raw.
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

# One `[pf-kb] <phase> k=v …` trace (the unified log can merge two lines into one entry, so every
# occurrence in a line is read).
KB = re.compile(r"\[pf-kb\] (show|change|hide) ((?:[A-Za-z]+=\S+ ?)+)")
def kb_lines(path, since):
    out = []
    for l in lines(path, since):
        for m in KB.finditer(l):
            d = {"phase": m.group(1)}
            for kv in m.group(2).split():
                k, _, v = kv.partition("=")
                try:
                    d[k] = float(v) if re.fullmatch(r"-?[0-9.]+", v) else v
                except ValueError:
                    d[k] = v
            out.append(d)
    return out

# One `[pf-kb] rejudge <why> k=v …` trace (review R3: the keyboard judged again after the window
# changed — tao's Resized, the scene's effectiveGeometry — or the harness held / released the resize).
RJ = re.compile(r"\[pf-kb\] rejudge ([a-z]+) ((?:[A-Za-z]+=\S+ ?)+)")
def rejudge_lines(path, since):
    out = []
    for l in lines(path, since):
        for m in RJ.finditer(l):
            d = {"why": m.group(1)}
            for kv in m.group(2).split():
                k, _, v = kv.partition("=")
                d[k] = float(v) if re.fullmatch(r"-?[0-9.]+", v) else v
            out.append(d)
    return out

def ratio_of(x, y, ax, bx, ay, by):
    return f"{(x - bx) / ax:.4f},{(y - by) / ay:.4f}"

if cmd == "count":                     # count PATH
    print(len(lines(sys.argv[2], 0)))
elif cmd == "first-since":             # first-since PATH N TYPE
    for r in records(sys.argv[2], int(sys.argv[3])):
        if r.get("type") == sys.argv[4]:
            print(json.dumps(r)); sys.exit(0)
    sys.exit(1)
elif cmd == "last-since":              # last-since PATH N TYPE
    rs = [r for r in records(sys.argv[2], int(sys.argv[3])) if r.get("type") == sys.argv[4]]
    if not rs:
        sys.exit(1)
    print(json.dumps(rs[-1]))
elif cmd == "all-since":               # all-since PATH N TYPE → a JSON array
    print(json.dumps([r for r in records(sys.argv[2], int(sys.argv[3])) if r.get("type") == sys.argv[4]]))
elif cmd == "staged":                  # staged PATH N CMD [KEY] → the first `staged` record of CMD after N (that has KEY)
    key = sys.argv[5] if len(sys.argv) > 5 else None
    for r in records(sys.argv[2], int(sys.argv[3])):
        if r.get("type") == "staged" and r.get("cmd") == sys.argv[4] and (key is None or key in r):
            print(json.dumps(r)); sys.exit(0)
    sys.exit(1)
elif cmd == "dump-settle":             # dump-settle PATH N → the `kb-settle` a dump wrote after N
    for r in records(sys.argv[2], int(sys.argv[3])):
        if r.get("type") == "kb-settle" and r.get("from") == "dump":
            print(json.dumps(r)); sys.exit(0)
    sys.exit(1)
elif cmd == "kb-since":                # kb-since PATH N PHASE|any [soft] → the first `kb` record after N of PHASE (soft only)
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
elif cmd == "kb-lines":                # kb-lines LOG N → the [pf-kb] traces after line N, a JSON array
    print(json.dumps(kb_lines(sys.argv[2], int(sys.argv[3]))))
elif cmd == "rejudge-lines":           # rejudge-lines LOG N → the [pf-kb] rejudge traces after line N, a JSON array
    print(json.dumps(rejudge_lines(sys.argv[2], int(sys.argv[3]))))
elif cmd == "touch-down":              # touch-down PATH N → the first touch pointerdown after N
    for r in records(sys.argv[2], int(sys.argv[3])):
        if r.get("type") == "pointerdown" and r.get("pointerType") == "touch":
            print(json.dumps(r)); sys.exit(0)
    sys.exit(1)
elif cmd == "events":                  # events PATH N → the kb events after N, as "phase@t" with the focus after
    print(json.dumps([{"phase": r.get("phase"), "t": r.get("t"), "height": r.get("height"), "soft": r.get("soft")} for r in records(sys.argv[2], int(sys.argv[3])) if r.get("type") == "kb"]))
elif cmd == "keep":                    # keep EVENTSJSON → kept | hide+show | hide (the keyboard across one action)
    evs = json.loads(sys.argv[2])
    hides = [e for e in evs if e["phase"] == "hide"]
    if not hides:
        print("kept"); sys.exit(0)
    h = hides[0]["t"]
    shows = [e for e in evs if e["phase"] in ("show", "change") and e["t"] > h and e["t"] - h <= 600 and (e.get("height") or 0) > 0]
    print("hide+show" if shows else "hide")
elif cmd == "calibrate":               # calibrate R1x R1y P1 R2x R2y P2 R3x R3y P3 → ax bx ay by
    a = sys.argv[2:]
    r1x, r1y, p1 = float(a[0]), float(a[1]), json.loads(a[2])
    r2x, p2 = float(a[3]), json.loads(a[5])
    r3y, p3 = float(a[7]), json.loads(a[8])
    ax = (p2["x"] - p1["x"]) / (r2x - r1x); bx = p1["x"] - ax * r1x
    ay = (p3["y"] - p1["y"]) / (r3y - r1y); by = p1["y"] - ay * r1y
    print(ax, bx, ay, by)
elif cmd == "point":                   # point X Y ax bx ay by → "rx,ry" for a page point
    x, y = float(sys.argv[2]), float(sys.argv[3])
    print(ratio_of(x, y, *map(float, sys.argv[4:8])))
elif cmd == "screen-point":            # screen-point X Y W H → "rx,ry" for a SCREEN point (pt)
    print(f"{float(sys.argv[2]) / float(sys.argv[4]):.4f},{float(sys.argv[3]) / float(sys.argv[5]):.4f}")
elif cmd == "band":                    # band BMP → the mean luminance of the screen's top-centre band
    # (where iOS draws a notification banner), from `simctl io screenshot --type=bmp`, with no
    # imaging library: x 30–70 %, y 0.8–4.5 % of the screen, every 4th pixel; each pixel's middle
    # two channel values of its sorted bytes, so an alpha byte anywhere never reads as light.
    import struct
    with open(sys.argv[2], "rb") as f:
        b = f.read()
    off = struct.unpack_from("<I", b, 10)[0]
    w, h = struct.unpack_from("<ii", b, 18)
    bpp = struct.unpack_from("<H", b, 28)[0]
    if bpp not in (24, 32):
        sys.exit(1)
    n = bpp // 8
    stride = ((w * bpp + 31) // 32) * 4
    H = abs(h)
    tot = cnt = 0
    for y in range(int(H * 0.008), int(H * 0.045)):
        row = (H - 1 - y) if h > 0 else y
        base = off + row * stride
        for x in range(int(w * 0.30), int(w * 0.70), 4):
            px = sorted(b[base + x * n: base + x * n + n])
            tot += (px[0] + px[1] + px[2]) / 3 if n == 3 else (px[1] + px[2]) / 2
            cnt += 1
    print(round(tot / max(cnt, 1), 1))
elif cmd == "shrink":                  # shrink SRC DST → a half-size 128-colour palette PNG
    from PIL import Image
    im = Image.open(sys.argv[2]).convert("RGB")
    im = im.resize((im.width // 2, im.height // 2), Image.LANCZOS)
    im.quantize(colors=128, method=Image.Quantize.MAXCOVERAGE, dither=Image.Dither.NONE).save(sys.argv[3], optimize=True)
PY

say() { echo "$*"; }
ok() { echo "  ok: $*"; echo "ok      ${GROUP:-?}: $*" >>"$EV/checks.txt"; }
note() { echo "$*" >>"$EV/evidence.txt"; echo "  note: $*"; }
record() { echo "  (record) $*"; echo "${GROUP:-?}: $*" >>"$EV/evidence.txt"; }
# fail — in a group's subshell this ends the group FAILED; at the top level it ends the run.
fail() {
  echo "FAILED: ${GROUP:+$GROUP: }$*" >&3
  echo "FAILED  ${GROUP:-?}: $*" >>"$EV/checks.txt"
  exit 1
}
# missing — the judge's FAIL: the step's TARGET is not in the dump (a button, a bar, a menu item that
# does not exist on this build). It ends the group FAILED even in the baseline: nothing after it can run.
missing() {
  echo "FAILED: ${GROUP:+$GROUP: }missing target: $*" >&3
  echo "FAILED  ${GROUP:-?}: missing target: $*" >>"$EV/checks.txt"
  exit 1
}
inconclusive() {
  echo "INCONCLUSIVE: ${GROUP:+$GROUP: }$*" >&3
  echo "INCONCLUSIVE ${GROUP:-?}: $*" >>"$EV/checks.txt"
  # The marker run_group reads: only THIS says INCONCLUSIVE — a tool's own exit 2 under `set -e`
  # (jq's usage error, a refusing pass) is a FAIL (Phase 11's R19).
  : >"$BASE/group-inconclusive"
  exit 2
}
# expect LABEL CONDITION — a gate. It fails the group; under PF_P12_BASELINE (M12.0) it records the
# failure and the group goes on, so the judgement sees every check.
expect() {
  local label=$1; shift
  if eval "$*" >/dev/null 2>&1; then
    ok "$label"
    return 0
  fi
  if [ -n "$BASELINE" ]; then
    echo "FAILED: ${GROUP:+$GROUP: }$label" >&3
    echo "FAILED  ${GROUP:-?}: $label" >>"$EV/checks.txt"
    : >"$BASE/group-failed"
    return 0
  fi
  fail "$label"
}
sk() { "$SIMKEYS" "$U" "$@"; }
sq() { sqlite3 -readonly "$STORE" "$1"; }
nf() { xcrun simctl spawn "$U" notifyutil -p "$NOTIFY_PREFIX$1" >/dev/null; }
# The self-test posts nothing: its `nf` lists the command in nf.log (the self-test prints it) and
# answers kb-hold / kb-release with the native trace's `[pf-kb] hold on` / `hold off`, as a debug
# build's `ios_keyboard::hold` does — so hold_resize, release_hold and give_back_hold run as written.
if [ -n "$SELFTEST" ]; then
  nf() {
    echo "nf $1" >>"$BASE/nf.log"
    case "$1" in kb-hold) echo "[pf-kb] hold on" >>"$LOG" ;; kb-release) echo "[pf-kb] hold off" >>"$LOG" ;; esac
  }
fi
jl() { echo "$DATA/spike.jsonl"; }
jl_count() { python3 "$H" count "$(jl)"; }
log_count() { python3 "$H" count "$LOG"; }
SHOTS_FILE="$EV/.shots"
: >"$SHOTS_FILE"
shot() { xcrun simctl io "$U" screenshot "$EV/$1.png" >/dev/null 2>&1 && echo "$1" >>"$SHOTS_FILE"; }
container() {
  C=$(xcrun simctl get_app_container "$U" "$BUNDLE" data)
  DATA="$C/Library/Application Support/$BUNDLE"
  STORE="$DATA/$LEAF"
}
until_ok() {
  local secs=$1 label=$2; shift 2
  local end=$(( $(date +%s) + secs ))
  while true; do
    if eval "$*" >/dev/null 2>&1; then ok "$label"; return 0; fi
    [ "$(date +%s)" -gt "$end" ] && fail "$label (not within ${secs} s)"
    sleep 0.5
  done
}

# dump — the harness's F10 through the command channel: the page's `dom` record into $BASE/dom.json
# and the `kb-settle` it writes beside it into $BASE/settle.json.
dump() {
  local n i; n=$(jl_count)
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
sjc() { jq -c "$1" "$BASE/settle.json"; }
# stage CMD [SECS] [KEY] — a harness command, then its `staged` record (with KEY) into $BASE/staged.json.
stage() {
  local cmd=$1 secs=${2:-60} key=${3:-} n i; n=$(jl_count)
  nf "$cmd"
  for i in $(seq 1 $((secs * 4))); do
    sleep 0.25
    if python3 "$H" staged "$(jl)" "$n" "$cmd" $key >"$BASE/staged.json" 2>/dev/null; then return 0; fi
  done
  inconclusive "the harness never staged $cmd"
}
stj() { jq -r "$1" "$BASE/staged.json"; }
# R X Y — a page point as simkeys' screen ratios.
R() { python3 "$H" point "$1" "$2" $CAL; }
node_id() { dj ".p12.nodes[\"$1\"].id // empty"; }
# text_rect ID — a row's text rect from the dump's `gest.rows`, or nothing when it is not on screen.
text_rect() { jq -c --arg id "$1" '[.gest.rows[] | select(.id == $id)][0].text // empty' "$BASE/dom.json"; }

# tap_at X Y HIT [ROW] — a finger tap at a page point; the touch pointerdown it gave must name HIT
# (the recorder's first-match TAP_TARGETS selector; "-" accepts any) and, given, ROW. A tap that
# never reached the page, or landed on another target or row, is INCONCLUSIVE (the judge).
tap_at() {
  local x=$1 y=$2 want=$3 row=${4:-} n down hit at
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
# tap_row NAME [DX] — a finger tap on a staged row's text, DX px in from its left (default 16), aimed
# from a fresh dump.
tap_row() {
  local id r x y
  dump
  id=$(node_id "$1"); [ -n "$id" ] || inconclusive "$1 was not staged"
  r=$(text_rect "$id"); [ -n "$r" ] || inconclusive "$1 is not on screen"
  x=$(echo "$r" | jq --argjson dx "${2:-16}" '.x + ([$dx, .w / 2] | min)')
  y=$(echo "$r" | jq '.y + .h / 2')
  tap_at "$x" "$y" ".node-row[data-node-id] .node-text-wrap" "$id"
}
# kb_wait N PHASE SECS [soft] — a `kb` record of PHASE (or `any`) after line N within SECS → $BASE/kb.json.
kb_wait() {
  local n=$1 phase=$2 secs=$3 soft=${4:-} i
  for i in $(seq 1 $((secs * 5))); do
    if python3 "$H" kb-since "$(jl)" "$n" "$phase" $soft >"$BASE/kb.json" 2>/dev/null; then return 0; fi
    sleep 0.2
  done
  return 1
}
# settle_wait N — the keyboard event's `kb-settle` after line N (up to 3 s) → $BASE/settle.json.
settle_wait() {
  local n=$1 i
  for i in $(seq 1 15); do
    if python3 "$H" settle-since "$(jl)" "$n" >"$BASE/settle.json" 2>/dev/null; then return 0; fi
    sleep 0.2
  done
  return 1
}
# kb_line N PHASE [first] — the LAST (or, with `first`, the FIRST) [pf-kb] trace of PHASE after
# app-log line N (the log stream lags: up to 3 s) → stdout.
kb_line() {
  local n=$1 phase=$2 pick=${3:-last} i out
  for i in $(seq 1 15); do
    out=$(python3 "$H" kb-lines "$LOG" "$n" | jq -c --arg p "$phase" --arg k "$pick" '[.[] | select($p == "any" or .phase == $p)] | (if $k == "first" then first else last end) // empty')
    if [ -n "$out" ]; then echo "$out"; return 0; fi
    sleep 0.2
  done
  return 1
}
# rejudge_line N WHY [first] — the LAST (or FIRST) `[pf-kb] rejudge WHY` trace after app-log line N
# (up to 3 s) → stdout.
rejudge_line() {
  local n=$1 why=$2 pick=${3:-last} i out
  for i in $(seq 1 15); do
    out=$(python3 "$H" rejudge-lines "$LOG" "$n" | jq -c --arg w "$why" --arg k "$pick" '[.[] | select(.why == $w)] | (if $k == "first" then first else last end) // empty')
    if [ -n "$out" ]; then echo "$out"; return 0; fi
    sleep 0.2
  done
  return 1
}
# soft_up — a soft keyboard is up now (the last `kb` record says so).
soft_up() { python3 "$H" last-since "$(jl)" 0 kb 2>/dev/null | jq -e '.soft == true and .phase != "hide"' >/dev/null 2>&1; }
# focus_row NAME — a finger tap on NAME's text, then the soft keyboard up (an event, or one already
# up) and settled; the settle in $BASE/settle.json.
focus_row() {
  local n; n=$(jl_count)
  tap_row "$1"
  if kb_wait "$n" any 3 soft; then settle_wait "$n" || true; fi
  soft_up || inconclusive "no soft keyboard after a finger tap on $1"
  dump
}
# blur_all — focus dropped (the harness's ⇧F11 context, its `context` record) and the keyboard down.
blur_all() {
  local n i; n=$(jl_count)
  nf blur
  for i in $(seq 1 40); do
    sleep 0.25
    python3 "$H" first-since "$(jl)" "$n" context >/dev/null 2>&1 && break
  done
  if soft_up; then kb_wait "$n" hide 3 || true; fi
  sleep 0.4
}
# staged_wait N CMD KEY SECS — wait (sending nothing) for a `staged` record of CMD that has KEY, after line N.
staged_wait() {
  local n=$1 cmd=$2 key=$3 secs=$4 i
  for i in $(seq 1 $((secs * 4))); do
    if python3 "$H" staged "$(jl)" "$n" "$cmd" "$key" >"$BASE/staged.json" 2>/dev/null; then return 0; fi
    sleep 0.25
  done
  return 1
}

# banner_clear — a fresh device posts a system notification soon after it boots (since 2026-11-28
# Settings' "Ready for Apple Intelligence", measured at 13–17 s after boot), and its banner covers the
# TopBar's middle, where calibration taps: a tap there opens Settings and the run goes INCONCLUSIVE.
# So calibration waits until 20 s after boot AND the screen's top-centre band has read dark in four
# screenshots running (a banner reads light: 165 against the TopBar's 21 — light because the check's
# own device is pinned to the LIGHT appearance, make_device; a dark-appearance banner would read as
# clear). It watches for BANNER_WINDOW (60 s) from its OWN start and always looks before giving up
# (review R25: the old limit, 120 s after BOOT, was checked before the first screenshot, so a slow
# launch and seed — 90 s each are allowed — gave up "first seen at ?" without one look); then
# INCONCLUSIVE. Recorded either way.
BANNER_WINDOW=60
# band_now — one screenshot's top-centre band into BAND (false when the screenshot or its read failed).
band_now() { BAND=""; xcrun simctl io "$U" screenshot --type=bmp "$BASE/band.bmp" >/dev/null 2>&1 && BAND=$(python3 "$H" band "$BASE/band.bmp"); }
banner_clear() {
  local bt t0 now t dark=0 seen="" looks=0
  bt=$(cat "$BASE/boot_t"); t0=$(date +%s)
  while :; do
    if band_now && [ -n "$BAND" ]; then
      looks=$((looks + 1))
      now=$(date +%s); t=$((now - bt))
      if awk -v l="$BAND" 'BEGIN { exit !(l > 80) }'; then dark=0; [ -n "$seen" ] || seen="$t s after boot (band $BAND)"; else dark=$((dark + 1)); fi
    else
      dark=0
      now=$(date +%s); t=$((now - bt))
    fi
    [ "$t" -ge 20 ] && [ "$dark" -ge 4 ] && break
    [ $((now - t0)) -lt "$BANNER_WINDOW" ] || inconclusive "a system banner was still over the TopBar's middle after $((now - t0)) s of watching ($looks screenshot(s) read, $t s after boot; first seen at ${seen:-?})"
    sleep 0.5
  done
  rm -f "$BASE/band.bmp"
  record "a system banner before calibrating: ${seen:-none seen} (watched $((now - t0)) s, $looks screenshot(s), to $t s after boot)"
}

# calibrate — three finger taps where a tap does nothing harmful (the TopBar's bare middle twice,
# then the outline's trailing edge low down, which at most focuses a row — `blur` drops it), read back
# as pointerdowns: the screen-ratio → page-px map per axis.
calibrate() {
  local n p1 p2 p3
  n=$(jl_count); sk "tap:0.30,0.04" >/dev/null; sleep 1
  p1=$(python3 "$H" touch-down "$(jl)" "$n") || inconclusive "calibration tap 1 never reached the page"
  n=$(jl_count); sk "tap:0.70,0.04" >/dev/null; sleep 1
  p2=$(python3 "$H" touch-down "$(jl)" "$n") || inconclusive "calibration tap 2 never reached the page"
  n=$(jl_count); sk "tap:0.97,0.80" >/dev/null; sleep 1
  p3=$(python3 "$H" touch-down "$(jl)" "$n") || inconclusive "calibration tap 3 never reached the page"
  CAL=$(python3 "$H" calibrate 0.30 0.04 "$p1" 0.70 0.04 "$p2" 0.97 0.80 "$p3")
  blur_all
  ok "taps calibrated (page px = a·ratio + b: $CAL)"
}

# The store: a node's parent, kind, completion, text and bold ranges (the oracle where the page and
# the store differ).
parent_of() { sq "select coalesce(parent, '') from nodes where id = '$1'"; }
kind_of() { sq "select kind from nodes where id = '$1'"; }
done_of() { sq "select is_completed from nodes where id = '$1'"; }
text_of() { sq "select text from nodes where id = '$1'"; }
bold_of() { sq "select bold_ranges from nodes where id = '$1'"; }

# ---- the groups -----------------------------------------------------------------------------
GROUP=""
result() { cat "$BASE/result.$1" 2>/dev/null || echo "not run"; }
gating() { local g; for g in "${GATING[@]+"${GATING[@]}"}"; do [ "$g" = "$1" ] && return 0; done; return 1; }
record_only() { local g; for g in "${RECORD_GROUPS[@]}"; do [ "$g" = "$1" ] && return 0; done; return 1; }
selected() {
  [ -z "$ONLY" ] && return 0
  case "$1" in launch|soft-probe) return 0 ;; esac
  case " $ONLY " in *" $1 "*) return 0 ;; esac
  return 1
}
# run_group NAME FN — the group in a subshell: `fail` / `missing` end it FAILED, `inconclusive`
# INCONCLUSIVE; a record-only group's verdict is `record` (it gates only on running to its end).
run_group() {
  local name=$1 fn=$2 rc=0 v
  selected "$name" || { echo "not run" >"$BASE/result.$name"; return 0; }
  say "--- $name$(gating "$name" && echo ' (gating)')$(record_only "$name" && echo ' (record)')"
  rm -f "$BASE/group-failed" "$BASE/group-inconclusive"
  # errexit ON inside the group (an unexpected failure ends it), and the subshell not in a
  # checked context — under `|| rc=$?` bash would switch errexit off inside it.
  set +e
  ( set -e; GROUP=$name; "$fn" )
  rc=$?
  set -e
  if [ "$rc" = 0 ] && [ -f "$BASE/group-failed" ]; then rc=1; fi
  if [ "$rc" = 2 ] && [ ! -f "$BASE/group-inconclusive" ]; then
    echo "FAILED: $name: a tool exited 2 under set -e (not the group's own INCONCLUSIVE)" >&3
    rc=1
  fi
  case "$rc" in
    0) v=$(record_only "$name" && echo record || echo pass) ;;
    2) v=INCONCLUSIVE ;;
    *) v=FAIL ;;
  esac
  echo "$v" >"$BASE/result.$name"
  printf '%-12s %s%s\n' "$name" "$v" "$(gating "$name" && echo '  (gating)')" >>"$EV/summary.txt"
  # Whatever a group left behind: no finger down, no probe strip, nothing focused (never a key).
  if [ -f "$BASE/fg.pid" ]; then kill "$(cat "$BASE/fg.pid")" 2>/dev/null; rm -f "$BASE/fg.pid"; fi
  if [ -z "$SELFTEST" ]; then
    sk freset >/dev/null 2>&1 || true
    if [ -n "${DATA:-}" ]; then nf reset >/dev/null 2>&1 || true; sleep 1; fi
  fi
}

# launch — the device (made by the body) put into SOFT-keyboard mode from the host (`hwkb:off`),
# install, launch, the session record, a DEBUG build, the demo seed, `fold` and a dump with ≥ 10
# rows; no soft keyboard has shown yet (a non-soft line is tolerated: `ios::keyboard_focus` makes
# the web view first responder at load); then the taps calibrated.
g_launch() {
  local out st err
  # Worded by what simkeys said, not assumed: its stdout is empty on any failure, and only its own
  # "hwkb:off refused: <reason>" (exit 1) is CoreSimulator refusing — a SimulatorKit that would not
  # load (exit 3) or a crash is the helper failing. Its stderr still reaches the transcript.
  if out=$(sk hwkb:off 2>"$BASE/hwkb.err"); then st=0; else st=$?; fi
  cat "$BASE/hwkb.err" >&2
  if [ "$st" != 0 ]; then
    err=$(tr '\n' ' ' <"$BASE/hwkb.err"); err=${err:0:600}
    case "$err" in
      *"hwkb:off refused:"*) fail "simkeys hwkb:off: CoreSimulator refused (${err% })" ;;
      *) fail "simkeys hwkb:off exited $st before setting the mode: ${err:-it printed nothing}" ;;
    esac
  fi
  record "soft-mode route: $out on the check's own device"
  xcrun simctl install "$U" "$APP"
  : >"$BASE/installed"
  container
  echo "$DATA" >"$BASE/data"
  SIMCTL_CHILD_PROMPTFLOW_STORE="$LEAF" SIMCTL_CHILD_PROMPTFLOW_DEMO_SEED=1 SIMCTL_CHILD_PROMPTFLOW_SPIKE=1 \
    xcrun simctl launch --terminate-running-process "$U" "$BUNDLE" >/dev/null
  until_ok 90 "the spike harness logs its session" "python3 '$H' first-since '$(jl)' 0 session"
  until_ok 30 "a DEBUG build: the [pf-shell] main menu configured line" "grep -q '\[pf-shell\] main menu configured' '$LOG'"
  # 41: Phase 12's 27, gate 4's two (G4-1's kb-gc-none / kb-gc-real, the hidekey group's) and the
  # phone check's twelve (Phase 13's C1, design-p13 §4.6).
  until_ok 30 "the command channel is installed" "grep -q '\[pf-kb\] spike notify: 41 commands' '$LOG'"
  # Review R3: a window MOVED with the keyboard up changes no bounds (no Resized), so the keyboard is
  # judged again from a KVO observer on the window scene's effectiveGeometry, registered at the page
  # load. Its read-back (C1's build, M12.0's, has none: recorded there).
  if [ -z "$BASELINE" ]; then
    until_ok 30 "the window scene's effectiveGeometry is observed (review R3)" "grep -q '\[pf-kb\] scene observed: effectiveGeometry' '$LOG'"
  else
    record "the scene observer (review R3): $(grep -c '\[pf-kb\] scene observed: effectiveGeometry' "$LOG" || true) read-back line(s)"
  fi
  until_ok 90 "the store holds the demo seed" "[ \"\$(sq 'select count(*) from nodes')\" -gt 10000 ]"
  nf fold
  local i
  for i in $(seq 1 30); do dump; [ "$(dj '.gest.rows | length')" -gt 10 ] && break; sleep 1; done
  expect "the outline on screen ($(dj '.gest.rows | length') rows)" "[ \"\$(dj '.gest.rows | length')\" -gt 10 ]"
  expect "no soft keyboard has shown yet (no [pf-kb] line with soft=1)" "[ \"\$(python3 '$H' kb-lines '$LOG' 0 | jq '[.[] | select(.soft == 1)] | length')\" = 0 ]"
  banner_clear
  calibrate
  echo "$CAL" >"$BASE/cal"
  shot 00-launch
  ok "launched: a debug build, the demo seed, $(dj '.gest.rows | length') rows, the page ${CAL:+calibrated}"
}

# soft-probe (never gating; it decides INCONCLUSIVE, design-p12 §8.2 step 2): a finger on `p12-39`'s
# text (the last row) → a soft keyboard within 2 s — a `[pf-kb] show … soft=1` line and a `kb`
# record with soft — then the CONTROL: a finger on the probe strip's plain <input> (WebKit's own tap
# to focus; its `hit` must name it). The row's keyboard and the control's decide: the row soft →
# pass; the control soft and the row not → FAIL (the product starts no input session); neither, the
# trace saying hardware-keyboard mode (`hw=1`) → INCONCLUSIVE; neither otherwise → FAIL. It records
# the raw frame, the screen, the height, the duration and the curve, and re-reads the docked
# tolerances against the real frame.
g_soft_probe() {
  local n l row ctl line hw r
  stage stage-bottom
  [ "$(stj .ok)" = true ] || inconclusive "stage-bottom could not stage p12"
  dump
  n=$(jl_count); l=$(log_count)
  tap_row p12-39
  row=none
  if kb_wait "$n" any 2 soft; then row=soft; elif kb_wait "$n" any 1; then row=hard; fi
  line=$(kb_line "$l" any || true)
  [ -z "$line" ] || echo "$line" >"$BASE/probe-row-line.json"
  record "the row: $row — trace $(echo "${line:-null}" | jq -c '{phase, h, overlap, docked, soft, hw, raw, screen, dur, curve} // null' 2>/dev/null)"
  if [ "$row" = soft ]; then
    settle_wait "$n" || true
    # The docked tolerances against the real frame (keyboard_model::DOCK_BOTTOM_TOL / DOCK_MIN_WIDTH_FRAC).
    if [ -n "$line" ]; then
      r=$(echo "$line" | jq -r '.raw'); local sw sh
      sw=$(echo "$line" | jq -r '.screen' | cut -d, -f1); sh=$(echo "$line" | jq -r '.screen' | cut -d, -f2)
      echo "$r $sw $sh" | awk '{split($1,a,","); printf "  (record) the real frame: raw %s, screen %sx%s — bottom gap %.1f pt (tolerance 2), width %.3f of the screen (floor 0.95), height %.1f (floor 120)\n", $1, $2, $3, $3-(a[2]+a[4]), a[3]/$2, a[4]}' | tee -a "$EV/evidence.txt"
    fi
    shot 01a-soft-keyboard-c1
  fi
  blur_all
  stage control-input
  [ "$(stj '.probe.input != null')" = true ] || inconclusive "the probe strip's control input is not on screen"
  n=$(jl_count); l=$(log_count)
  r=$(jq -c '.probe.input' "$BASE/staged.json")
  tap_at "$(echo "$r" | jq '.x + .w / 2')" "$(echo "$r" | jq '.y + .h / 2')" ".spk-control-input"
  ctl=none
  if kb_wait "$n" any 2 soft; then ctl=soft; elif kb_wait "$n" any 1; then ctl=hard; fi
  line=$(kb_line "$l" any || true)
  record "the control input: $ctl — trace $(echo "${line:-null}" | jq -c '{phase, h, soft, hw} // null' 2>/dev/null)"
  hw=$( { cat "$BASE/probe-row-line.json" 2>/dev/null; echo "${line:-}"; } | jq -rs '[.[] | .hw? // empty] | last // "none"')
  echo "row=$row control=$ctl hw=$hw" >"$BASE/soft-probe.txt"
  blur_all
  nf reset; sleep 1
  case "$row/$ctl" in
    soft/*) ok "a finger on a row raises the SOFT keyboard (the control: $ctl, hw=$hw)" ;;
    */soft) fail "the control input gets a soft keyboard and the row does not: a tap on a row starts no input session" ;;
    *)
      if [ "$hw" = 1 ] || [ "$hw" = 1.0 ]; then inconclusive "the simulator is in hardware-keyboard mode (neither the row nor the control got a soft keyboard; the trace says hw=1)"; fi
      if [ "$hw" = none ]; then inconclusive "no keyboard notification at all for the row or the control: hardware-keyboard mode cannot be ruled out"; fi
      fail "neither the row nor the control got a soft keyboard, and the trace says hw=$hw" ;;
  esac
}

# avoid-frame (D12.1, design-p12 §8.2 step 3): with the keyboard up on the last row — the native
# trace's `webMaxY === kbTop` (±1 pt), the page's `ih === web − safeTop` (±1 px), `vvh === ih`,
# `vvTop === 0`, `docScrollY === 0` (the show's `root=` only recorded: it reads WebKit's flag before
# WebKit's handler runs, so it says locked with no lock — review R24); the `[pf-kb] rejudge resize` line that tao's
# Resized writes after the keyboard's own frame change (the container lays out again): it set no
# frame and emitted nothing, the web view still ending at the keyboard (review R3: idempotent; a
# real window resize, move or rotation is gate 4's); then a finger pan from the TopBar's middle as far
# up as the screen allows (the root must not pan: `vvTop` 0 and the TopBar's top 0 after); then the
# docked frame CHANGE: `p12-20` focused, `stage-nudge` (the caret line's bottom at
# `band − 1.5 × KB_NUDGE_PT`), `kb-nudge` → a `[pf-kb] change` with `h` 60 more and `web` 60 less and
# `root=locked` (on a change the flag is the one WebKit's handler of the show left: review R24),
# and after it nothing scrolled (`docScrollY` 0, `vvTop` 0, the TopBar at 0, the caret's top within
# 1 px); the same after the restoring post and after the keyboard goes down. Under the M12.0
# baseline the docked frame change is recorded, not judged (at C1 nothing resizes, so its staging
# lies outside WebKit's reveal window — M12.31 at C2 is its proof).
#
# Then the ROOT LOCK on its own (M12.31's simulator half, C9). Everything above holds with the lock
# dropped too (C2's M12.31 run): under D12.1 the soft keyboard leaves the web view no overlap, so
# UIKit gives the root nothing to pan into. So the harness holds the resize off (`kb-hold`, debug
# only: the handler still judges, emits and traces, and leaves the frame alone), the keyboard
# overlaps the web view as it did at C1 — where this pan moved the root 37 pt — and the same finger
# pan on the TopBar must still leave `vvTop` 0, `docScrollY` 0 and the TopBar at 0. Not run under
# the baseline (C1's build has no `kb-hold`). Then, with the keyboard still up, `kb-release` (review
# R4): its `[pf-kb] hold off` confirmed (INCONCLUSIVE without it), and the frame put back there and
# then — the page's `ih` the keyboard's top less the safe area again, not the full height it had held.
# The hold never outlives the group (review R17): `hold_resize` sets an EXIT trap in the group's
# subshell, so a FAILED or INCONCLUSIVE step between the hold and the release — or a tool failing
# under `set -e` — gives the resize back on its way out, and every later group's soft keyboard still
# ends the web view (a leaked hold left the keyboard over the outline: one INCONCLUSIVE step became
# a run of misattributed FAILs).
#
# hold_resize — `kb-hold` posted and confirmed (its `[pf-kb] hold on`), with `release_hold` as the
# group subshell's EXIT trap from just BEFORE the post (a hold whose line the log lags behind is
# given back too). Only ever called inside run_group's subshell, whose own exit runs the trap.
hold_resize() {
  local l i=0
  trap release_hold EXIT
  l=$(log_count)
  nf kb-hold
  until grep -q '\[pf-kb\] hold on' <(tail -n +"$((l + 1))" "$LOG"); do i=$((i + 1)); [ "$i" -lt 15 ] || inconclusive "kb-hold: no [pf-kb] hold on line (an older build?)"; sleep 0.2; done
}
# release_hold — the EXIT trap: `kb-release` posted whatever the group's status, its `[pf-kb] hold
# off` waited for (3 s) and recorded either way; the group's own status kept. A no-op on a build
# with nothing held (`hold(false)` judges the last notification again: with the keyboard down, nothing).
release_hold() {
  local rc=$? l i=0 got=no
  set +e
  l=$(log_count 2>/dev/null) || l=0
  nf kb-release >/dev/null 2>&1
  while [ "$i" -lt 15 ]; do
    if grep -q '\[pf-kb\] hold off' <(tail -n +"$((l + 1))" "$LOG" 2>/dev/null); then got=yes; break; fi
    i=$((i + 1)); sleep 0.2
  done
  record "the resize given back on the group's way out (its exit $rc): kb-release posted, its [pf-kb] hold off $( [ "$got" = yes ] && echo confirmed || echo 'NOT seen within 3 s')"
  exit "$rc"
}
# give_back_hold — the success path's `kb-release`, confirmed (INCONCLUSIVE without its `[pf-kb] hold
# off` — the trap then posts it once more on the way out); confirmed, the trap stands down.
give_back_hold() {
  local l i=0
  l=$(log_count)
  nf kb-release
  until grep -q '\[pf-kb\] hold off' <(tail -n +"$((l + 1))" "$LOG"); do i=$((i + 1)); [ "$i" -lt 15 ] || inconclusive "kb-release: no [pf-kb] hold off line"; sleep 0.2; done
  trap - EXIT
  ok "kb-release confirmed ([pf-kb] hold off)"
}
g_avoid_frame() {
  local n l line s web safe tb x y0 y1 n2 l2 grow restore caret0 c held i from
  stage stage-bottom
  dump
  n=$(jl_count); l=$(log_count)
  focus_row p12-39
  settle_wait "$n" || true
  line=$(kb_line "$l" any) || inconclusive "no [pf-kb] trace for the focus"
  echo "$line" >"$BASE/frame-line.json"
  record "P2 (show): trace $(echo "$line" | jq -c '{h, overlap, web, webMaxY, kbTop, safeTop, root}'), settle $(sjc '{ih, vvh, vvTop, docScrollY}')"
  web=$(echo "$line" | jq -r '.web'); safe=$(echo "$line" | jq -r '.safeTop')
  expect "webMaxY ($(echo "$line" | jq -r .webMaxY)) === kbTop ($(echo "$line" | jq -r .kbTop)) within 1 pt" "echo '$line' | jq -e '((.webMaxY - .kbTop) | fabs) <= 1'"
  expect "ih ($(sj .ih)) === web − safeTop ($web − $safe) within 1 px" "jq -e --argjson w '$web' --argjson s '$safe' '((.ih - (\$w - \$s)) | fabs) <= 1' '$BASE/settle.json'"
  expect "vvh ($(sj .vvh)) === ih ($(sj .ih))" "jq -e '((.vvh - .ih) | fabs) <= 1' '$BASE/settle.json'"
  expect "vvTop === 0 ($(sj .vvTop))" "jq -e '.vvTop == 0' '$BASE/settle.json'"
  expect "docScrollY === 0 ($(sj .docScrollY))" "jq -e '.docScrollY == 0' '$BASE/settle.json'"
  # Review R24: the show's `root=` reads WebKit's flag BEFORE WebKit's own handler of that show runs,
  # so it says locked with no lock at all (C1's baseline, every M12.31 mutant): recorded, never
  # judged here. The lock's flag is judged on the docked frame CHANGE's line below.
  record "root at the show: $(echo "$line" | jq -r .root) (read before WebKit's handler: not a test of the lock)"
  # Review R3: tao's Resized after the keyboard's own frame change (the container lays out again)
  # judges the keyboard again from its last notification — and, the window not having changed, sets
  # no frame and tells the page nothing (idempotent). A real resize, move or rotation of the window
  # cannot be driven here: gate 4.
  local rj; rj=$(rejudge_line "$l" resize) || rj=""
  record "R3: the re-judgment after the show: ${rj:-none}"
  expect "tao's Resized judged the keyboard again after its frame change, and changed nothing (framed=0 emitted=0, webMaxY === kbTop): ${rj:-no [pf-kb] rejudge resize line}" "[ -n '$rj' ] && echo '$rj' | jq -e '.framed == 0 and .emitted == 0 and .held == 0 and ((.webMaxY - .kbTop) | fabs) <= 1'"
  # The pan: from the TopBar's middle straight up to 4 pt below the screen's top — the most a finger
  # starting on the TopBar can travel up (a 240 pt pan from there would leave the screen).
  tb=$(djc '.p12.topbar')
  x=$(echo "$tb" | jq '.x + .w * 0.45'); y0=$(echo "$tb" | jq '.y + .h / 2')
  local from; from=$(R "$x" "$y0")
  sk "fdrag:$from,${from%%,*},0.003,50,300" >/dev/null
  sleep 0.8
  dump
  record "P2 (TopBar pan): settle $(sjc '{vvh, vvTop, docScrollY}'), the TopBar's top $(dj .p12.topbar.y)"
  expect "after a finger pan on the TopBar: vvTop === 0 ($(sj .vvTop)) and the TopBar's top 0 ($(dj .p12.topbar.y)) — the root never pans" "[ \"\$(sj .vvTop)\" = 0 ] && [ \"\$(dj .p12.topbar.y)\" = 0 ]"
  # The docked frame CHANGE. On `p12-20`, not the spec's `p12-30`: the outline is at the END of its
  # range here, and with the web view shortened (D12.1) the band's middle (`b − 90`, ≈ 455 px above
  # the keyboard's top on the iPad Pro 13-inch) is out of reach for a caret nine rows from the end
  # (M12.0 measured p12-30's caret 225 px above the last row's; the shortened scroller gains only
  # the keyboard's overlap, 345 px, of scroll room) — twenty rows up it is in reach.
  blur_all
  focus_row p12-20
  stage stage-nudge
  record "stage-nudge: $(jq -c '{band, target, caretBottom, line, boxTop, unstageable, why}' "$BASE/staged.json")"
  if [ "$(stj .unstageable)" = true ] && [ -z "$BASELINE" ]; then
    inconclusive "stage-nudge could not stage the caret ($(stj '.why // "out of reach"')) — a landscape launch?"
  else
    # Under the baseline an unstageable caret still gets the nudge: its trace (the frame grown, the
    # root's state on a docked change) is P2's record, judged nowhere.
    [ "$(stj .unstageable)" != true ] || record "the docked frame change: the caret unstageable here (the nudge is still sent, for P2's record; M12.0 does not judge it)"
    dump; caret0=$(sj '.caret.top')
    l2=$(log_count); n2=$(jl_count)
    nf kb-nudge
    sleep 0.25
    # The grown frame is the FIRST change after the nudge (its restore follows 400 ms later).
    grow=$(kb_line "$l2" change first) || grow=""
    sleep 0.4
    dump
    record "P2 (kb-nudge): $(echo "${grow:-null}" | jq -c '{h, web, root} // null' 2>/dev/null); settle $(sjc '{vvTop, docScrollY, caret}'), the TopBar's top $(dj .p12.topbar.y)"
    c="[ -n '$grow' ] && echo '$grow' | jq -e --argjson h '$(echo "$line" | jq .h)' --argjson w '$web' '((.h - \$h - 60) | fabs) <= 1 and ((\$w - .web - 60) | fabs) <= 1'"
    if [ -n "$BASELINE" ]; then
      record "kb-nudge (not judged at M12.0): change h +60 and web −60: $(eval "$c" >/dev/null 2>&1 && echo yes || echo no); docScrollY $(sj .docScrollY), vvTop $(sj .vvTop), TopBar $(dj .p12.topbar.y), caret top $caret0 → $(sj .caret.top)"
    else
      expect "kb-nudge: a [pf-kb] change with h 60 more and web 60 less" "$c"
      # Review R24: on a docked frame CHANGE the trace's `root=` reads WebKit's flag as WebKit's handler
      # of the show left it — unlocked when nothing locks the root (C1's build, C2's M12.31 mutant).
      expect "root=locked on the docked frame change's line ($(echo "${grow:-null}" | jq -r '.root // "none"' 2>/dev/null)): WebKit's flag after its own handler, which a dropped lock leaves unlocked" "[ -n '$grow' ] && echo '$grow' | jq -e '.root == \"locked\"'"
      expect "after the grown frame: docScrollY 0, vvTop 0, the TopBar at 0, the caret's top within 1 px ($caret0 → $(sj .caret.top))" "[ \"\$(sj .docScrollY)\" = 0 ] && [ \"\$(sj .vvTop)\" = 0 ] && [ \"\$(dj .p12.topbar.y)\" = 0 ] && jq -e --argjson c '$caret0' '((.caret.top - \$c) | fabs) <= 1' '$BASE/settle.json'"
    fi
    sleep 0.6
    restore=$(kb_line "$l2" change) || restore=""
    dump
    if [ -n "$BASELINE" ]; then
      record "after the restoring post (not judged at M12.0): docScrollY $(sj .docScrollY), vvTop $(sj .vvTop), TopBar $(dj .p12.topbar.y)"
    else
      expect "after the restoring post: docScrollY 0, vvTop 0, the TopBar at 0" "[ \"\$(sj .docScrollY)\" = 0 ] && [ \"\$(sj .vvTop)\" = 0 ] && [ \"\$(dj .p12.topbar.y)\" = 0 ]"
    fi
  fi
  blur_all
  dump
  expect "after the keyboard went down: docScrollY 0, vvTop 0, the TopBar at 0" "[ \"\$(sj .docScrollY)\" = 0 ] && [ \"\$(sj .vvTop)\" = 0 ] && [ \"\$(dj .p12.topbar.y)\" = 0 ]"
  record "the globe / emoji key's frame change: not driven (the second route, informational)"
  # Review R20: under the baseline the lock step is skipped — said so, and the run is never green.
  [ -z "$BASELINE" ] || { record "the root lock (kb-hold): NOT RUN under the M12.0 baseline (C1's build has no kb-hold; the run's exit is never 0)"; return 0; }
  # The root lock alone: the resize held off, the last row focused, the soft keyboard over the page.
  # From the hold on, every way out of this group gives it back (hold_resize's EXIT trap, review R17).
  hold_resize
  stage stage-bottom; dump
  n=$(jl_count); l=$(log_count)
  focus_row p12-39
  held=$(kb_line "$l" any) || inconclusive "no [pf-kb] trace for the focus with the resize held off"
  sleep 0.4; dump
  record "the root lock (kb-hold): trace $(echo "$held" | jq -c '{phase, h, overlap, soft, web, webMaxY, kbTop}'), settle $(sjc '{ih, vvh, vvTop, docScrollY}'), the TopBar's top $(dj .p12.topbar.y)"
  echo "$held" | jq -e '.soft == 1 and ((.webMaxY - .kbTop - .overlap) | fabs) <= 1 and .overlap > 120' >/dev/null || inconclusive "the resize was not held off (the web view does not overlap the keyboard: $(echo "$held" | jq -c '{overlap, webMaxY, kbTop}'))"
  ok "the resize held off: the soft keyboard overlaps the web view by $(echo "$held" | jq .overlap), as before D12.1"
  tb=$(djc '.p12.topbar')
  x=$(echo "$tb" | jq '.x + .w * 0.45'); y0=$(echo "$tb" | jq '.y + .h / 2')
  from=$(R "$x" "$y0")
  sk "fdrag:$from,${from%%,*},0.003,50,300" >/dev/null
  sleep 0.8
  dump
  record "the root lock (kb-hold), after a finger pan on the TopBar: settle $(sjc '{vvh, vvTop, docScrollY}'), the TopBar's top $(dj .p12.topbar.y)"
  expect "the root lock: with the keyboard over the web view, a finger pan on the TopBar leaves vvTop 0 ($(sj .vvTop)), docScrollY 0 ($(sj .docScrollY)) and the TopBar's top 0 ($(dj .p12.topbar.y))" "[ \"\$(sj .vvTop)\" = 0 ] && [ \"\$(sj .docScrollY)\" = 0 ] && [ \"\$(dj .p12.topbar.y)\" = 0 ]"
  # Review R4: the release CONFIRMED, and the frame put back with the keyboard still up — kb-release
  # judges the last notification again at once, so the web view ends at the keyboard there and then
  # (before, only the flag was cleared: the web view stayed full height under the keyboard until the
  # next keyboard event, and a lost release left avoid-caret on an unresized web view).
  soft_up || inconclusive "the keyboard went down before kb-release (the pan blurred the row?)"
  local k rel
  k=$(echo "$held" | jq '.kbTop - .safeTop')
  l=$(log_count)
  give_back_hold
  rel=$(rejudge_line "$l" release) || rel=""
  sleep 0.4; dump
  record "kb-release with the keyboard up (review R4): ${rel:-no [pf-kb] rejudge release line}; settle $(sjc '{ih, vvh, vvTop, docScrollY}')"
  expect "kb-release put the frame back with the keyboard still up: the page ends at the keyboard again (ih $(sj .ih) === kbTop − safeTop, $k, within 1 px; it was the full height while held)" "jq -e --argjson k '$k' '((.ih - \$k) | fabs) <= 1' '$BASE/settle.json'"
  blur_all
}

# caret_in — the settle's caret line inside the outline scroller's box AND above the keyboard's top
# (the trace's kbTop less safeTop, in page px), else false.
caret_in() {
  local kbtop=$1
  jq -e --argjson k "$kbtop" '.caret != null and .scroller != null and .caret.top >= .scroller.y - 0.5 and .caret.bottom <= .scroller.y + .scroller.h + 0.5 and .caret.bottom <= $k + 0.5' "$BASE/settle.json" >/dev/null 2>&1
}
kb_top_page() { local line; line=$(kb_line "$1" any) || { echo 1e9; return; }; echo "$line" | jq '.kbTop - .safeTop'; }

# avoid-caret (D12.6, design-p12 §8.2 step 4): the caret line inside the scroller's box and above
# the keyboard — on the last row, at the end of a prompt's last line, and in a note TALLER than the
# box (whose top must then be above the box while the caret line is inside it: an element-rect
# follow would show the note's top and leave the caret below).
g_avoid_caret() {
  local n l k r x y
  stage stage-bottom
  dump
  n=$(jl_count); l=$(log_count)
  focus_row p12-39
  settle_wait "$n" || true; sleep 0.3; dump
  k=$(kb_top_page "$l")
  record "the last row: caret $(sjc .caret), scroller $(sjc .scroller), keyboard top $k"
  expect "the last row's caret line is inside the outline's box and above the keyboard" "caret_in '$k'"
  shot 01-soft-keyboard-outline
  blur_all
  stage stage-prompt
  dump
  r=$(text_rect "$(node_id p12p)"); [ -n "$r" ] || inconclusive "the prompt p12p is not on screen"
  x=$(echo "$r" | jq '.x + .w - 6'); y=$(echo "$r" | jq '.y + .h - 8')
  n=$(jl_count); l=$(log_count)
  tap_at "$x" "$y" - "$(node_id p12p)"
  kb_wait "$n" any 3 soft || inconclusive "no soft keyboard after a tap on the prompt"
  settle_wait "$n" || true; sleep 0.3; dump
  k=$(kb_top_page "$l")
  record "the prompt's last line: caret $(sjc .caret), scroller $(sjc .scroller), keyboard top $k"
  expect "the prompt's last line: its caret line inside the box and above the keyboard" "caret_in '$k'"
  blur_all
  stage stage-note
  record "stage-note: $(jq -c '{lines, lineHeight, note, box}' "$BASE/staged.json")"
  r=$(jq -c '.note' "$BASE/staged.json")
  [ "$(echo "$r" | jq -r 'if . == null then "none" else "ok" end')" = ok ] || inconclusive "the note is not on screen"
  dump
  n=$(jl_count); l=$(log_count)
  tap_at "$(echo "$r" | jq '.x + 20')" "$(echo "$r" | jq '.y + 8')" - "$(node_id p12-36)"
  kb_wait "$n" any 3 soft || inconclusive "no soft keyboard after a tap on the static note"
  settle_wait "$n" || true; sleep 0.4; dump
  k=$(kb_top_page "$l")
  [ "$(sj .active)" = textarea ] || inconclusive "the tap on the static note did not focus its textarea ($(sj .active))"
  record "the note: active $(sjc .activeRect), caret $(sjc .caret), scroller $(sjc .scroller), keyboard top $k"
  expect "the note (taller than the box): its top is above the box's top" "jq -e '.activeRect.top < .scroller.y' '$BASE/settle.json'"
  expect "the note: its caret LINE (at its end) is inside the box and above the keyboard" "caret_in '$k'"
  blur_all
  record "the top strip at the compact size: out of reach without F8 (a key) — qa A5's alone ($(dj .shell.layout) here)"
}

# The keyboard toolbar's actions in the table's order (design-p12 §4.3) — the bar's `data-kb-action`s;
# New line after Underline since Phase 13 (C5, design-p13 §4.1.8: ⇧Enter, a line break in the text).
KB_ACTIONS='["outdent","indent","moveUp","moveDown","complete","kind","bold","italic","underline","newline","undo","redo","dismiss"]'
# tap_kb ACTION — a finger tap on the keyboard toolbar's ACTION button (missing → the judge's FAIL),
# its `strip` record naming ACTION (another → INCONCLUSIVE); then the keyboard across it: $BASE/keep
# holds kept | hide+show | hide, and $BASE/stranded "yes" when a hide had no show within 600 ms
# while a row stayed focused. A tap that reached the button (its pointerdown named it) but made no
# click while the keyboard went down is the PRODUCT's failure, not the finger's: the press blurred
# the editor, the bar left with the keyboard before the click (M12.11's simulator half, C4).
tap_kb() {
  local a=$1 b n s
  dump
  b=$(djc ".p12.kbButtons[\"$a\"] // empty")
  [ -n "$b" ] || missing "the keyboard toolbar's $a button"
  n=$(jl_count)
  tap_at "$(echo "$b" | jq '.x + .w / 2')" "$(echo "$b" | jq '.y + .h / 2')" "[data-kb-action]"
  sleep 0.9
  if ! s=$(python3 "$H" last-since "$(jl)" "$n" strip); then
    if python3 "$H" kb-since "$(jl)" "$n" hide >/dev/null 2>&1; then
      fail "the tap on $a dropped the soft keyboard before its click (a keyboard hide and no click: the press blurred the editor)"
    fi
    inconclusive "the tap on $a made no strip record"
  fi
  [ "$(echo "$s" | jq -r .action)" = "$a" ] || inconclusive "the tap meant for $a hit $(echo "$s" | jq -r .action)"
  python3 "$H" keep "$(python3 "$H" events "$(jl)" "$n")" >"$BASE/keep"
  dump
  if [ "$(cat "$BASE/keep")" = hide ] && [ "$(sj .focusId)" != null ]; then echo yes >"$BASE/stranded"; else echo no >"$BASE/stranded"; fi
}
kept_editing() {
  expect "after $1: the keyboard kept ($(cat "$BASE/keep")), the editor still focused ($(sj .active)), not stranded" "[ \"\$(cat '$BASE/keep')\" = kept ] && [ \"\$(sj .active)\" = editor ] && [ \"\$(cat '$BASE/stranded')\" = no ]"
}

# toolbar (12.1, design-p12 §8.2 step 5): above the soft keyboard, in `outline` mode with its thirteen
# actions; Indent (the store: `p12-39` under `p12-38`), Outdent (back), Complete, Kind → Checkbox,
# Undo, each keeping the keyboard and the editor; Bold over a staged [0, 5]; Dismiss — the keyboard
# down within 1 s, nothing focused, the bar gone; Move Down past an expanded sibling of 40 keeping
# the SAME editor, the keyboard and the caret (review R10). Complete is ⌘Enter, which on the LAST sibling (as
# `p12-39` is) spawns the next sibling and moves the caret there, exactly as on the Mac: Kind and
# Undo are judged on the row being edited when Kind is tapped (C4's correction of C1's draft).
g_toolbar() {
  local id38 id39 id37 b n m idx fid
  stage stage-bottom
  dump
  id38=$(node_id p12-38); id39=$(node_id p12-39); id37=$(node_id p12-37)
  focus_row p12-39
  [ "$(sj '.bar != null')" = true ] || missing "the keyboard toolbar (the settle's bar is null)"
  expect "the bar is in outline mode with its thirteen actions in order ($(sjc '.bar.actions'))" "jq -e --argjson a '$KB_ACTIONS' '.bar.mode == \"outline\" and .bar.actions == \$a' '$BASE/settle.json'"
  tap_kb indent; kept_editing Indent
  until_ok 5 "Indent: p12-39's parent is p12-38 in the store" "[ \"\$(parent_of '$id39')\" = '$id38' ]"
  tap_kb outdent; kept_editing Outdent
  until_ok 5 "Outdent: p12-39's parent is p12 again" "[ \"\$(parent_of '$id39')\" = '$(node_id p12)' ]"
  tap_kb complete; kept_editing Complete
  until_ok 5 "Complete: p12-39 completed in the store" "[ \"\$(done_of '$id39')\" = 1 ]"
  fid=$(sj .focusId)
  [ -n "$fid" ] && [ "$fid" != null ] || fail "after Complete nothing is focused"
  record "Complete (⌘Enter on the last sibling): the caret moved to $( [ "$fid" = "$id39" ] && echo "p12-39 itself" || echo "the spawned sibling $fid ($(kind_of "$fid"))" )"
  tap_kb kind
  dump
  [ "$(dj .shell.menu.open)" = true ] || missing "the Kind picker's menu"
  idx=$(dj '[.shell.menu.items[].label] | index("Checkbox") // empty')
  [ -n "$idx" ] || missing "the Kind picker's Checkbox item"
  record "the Kind picker: $(djc '[.shell.menu.items[].label]')"
  shot 02-kind-menu
  m=$(djc ".shell.menu.items[$idx]")
  n=$(jl_count)
  tap_at "$(echo "$m" | jq '.x + .w / 2')" "$(echo "$m" | jq '.y + .h / 2')" '[data-row-actions-menu] [role="menuitem"]'
  [ "$(jq -r .item "$BASE/down.json")" = "$idx" ] || inconclusive "the tap meant for the picker's item $idx landed on item $(jq -r .item "$BASE/down.json")"
  sleep 0.8
  until_ok 5 "Kind → Checkbox: the row being edited is a checkbox in the store" "[ \"\$(kind_of '$fid')\" = checkbox ]"
  tap_kb undo; kept_editing Undo
  until_ok 5 "Undo: the last change (the kind) reverted in the store" "[ \"\$(kind_of '$fid')\" = bulletPoint ]"
  blur_all
  n=$(jl_count)
  stage stage-select 30
  tap_row p12-37
  staged_wait "$n" stage-select selected 25 || inconclusive "stage-select never selected [0, 5] after the finger's focus"
  [ "$(stj '.selected.start == 0 and .selected.end == 5')" = true ] || inconclusive "stage-select's selection is $(jq -c .selected "$BASE/staged.json")"
  tap_kb bold; kept_editing Bold
  until_ok 5 "Bold over [0, 5]: p12-37's bold ranges are [0, 5] in the store" "[ \"\$(bold_of '$id37' | tr -d ' ')\" = '[0,5]' ]"
  shot 03-toolbar-after-bold
  n=$(jl_count)
  tap_kb dismiss
  kb_wait "$n" hide 1 || fail "Dismiss: no keyboard hide within 1 s"
  dump
  expect "Dismiss: nothing focused ($(sj .focusId)), the bar gone" "[ \"\$(sj .focusId)\" = null ] && [ \"\$(sj .bar)\" = null ]"
  # Move Down with a row being edited, past a large EXPANDED sibling (review R10, its fix 3; qa's 22c
  # K17 is the stub's half): `stage-sibling` gives p12-38 40 children, expanded, with p12-37's row
  # low in the box but above where the keyboard will reach (60% down), so the keyboard's show moves
  # nothing; once the finger has focused p12-37 the harness puts the caret at 4 and remembers that
  # editor (F10's `p12.kept`). Move Down then carries the row 41 rows down, far
  # outside the rendered window (the rows on screen and 14 of overscan). On mobile OutlineView keeps
  # the FOCUSED row mounted (`focusKeep`), so the row's editor must survive the move: no hide of the
  # soft keyboard, the SAME editor element still focused, the caret still at 4. Without it the editor
  # unmounted in that commit and a new one took the focus a task later, which starts no input session
  # — the keyboard down and a caret left with none (seen to FAIL so, on a build with focusKeep removed).
  n=$(jl_count)
  stage stage-sibling 90
  [ "$(stj .ok)" = true ] || inconclusive "stage-sibling staged nothing ($(jq -c '{why, row, box}' "$BASE/staged.json"))"
  record "stage-sibling: p12-38 given $(stj .children) children (expanded: $(stj .expanded)), p12-37's row at page y $(stj .row.y) in a box from $(stj .box.top) to $(stj .box.bottom)"
  # The ids from the staged record: the last dump is from before stage-sibling made a fresh subtree.
  id37=$(stj '.nodes["p12-37"] // empty'); id38=$(stj '.nodes["p12-38"] // empty')
  [ -n "$id37" ] && [ -n "$id38" ] || inconclusive "stage-sibling's record names no p12-37 / p12-38"
  focus_row p12-37
  staged_wait "$n" stage-sibling caret 25 || inconclusive "stage-sibling never saw the finger's focus on p12-37"
  [ "$(stj '.ok == true and .caret.start == 4 and .caret.end == 4')" = true ] || inconclusive "stage-sibling's caret after the finger's focus is $(jq -c .caret "$BASE/staged.json")"
  dump
  [ "$(sj '.bar != null')" = true ] || missing "the keyboard toolbar over p12-37 (the settle's bar is null)"
  [ "$(dj '.p12.kept.active')" = true ] || inconclusive "the editor stage-sibling remembered is not the focused one before Move Down ($(djc .p12.kept))"
  record "before Move Down: p12-37's text at $(text_rect "$id37"), the editor $(djc .p12.kept)"
  tap_kb moveDown
  kept_editing "Move Down past an expanded sibling of 40"
  until_ok 5 "Move Down: p12-37 after p12-38 under p12 in the store" "[ \"\$(sq \"select (select parent from nodes where id = '$id37') = (select parent from nodes where id = '$id38') and (select position from nodes where id = '$id37') > (select position from nodes where id = '$id38')\")\" = 1 ]"
  dump
  expect "Move Down: the SAME editor element still in the document and focused, its caret still at 4 ($(djc .p12.kept))" "jq -e '.p12.kept.connected == true and .p12.kept.active == true and .p12.kept.caret.start == 4 and .p12.kept.caret.end == 4' '$BASE/dom.json'"
  record "after Move Down: p12-37's text at $(text_rect "$id37" | grep . || echo 'off screen'), the bar $(sjc '.bar != null')"
  shot 03b-move-down-kept
  # The template sheet's body edited above the keyboard (design-p12 §8.2 step 12, shot 07): the sheet
  # opened as the Templates menu's New opens it (`stage-sheet`, its body's rect in the staged
  # record), a finger tap near the top of its body → the soft keyboard and the bar in `sheet` mode —
  # the sheet's own Undo / Redo, and Dismiss (design-p12 §4.3). The run's `reset` closes the sheet.
  stage stage-sheet
  b=$(jq -c '.body' "$BASE/staged.json")
  [ "$b" != null ] || missing "the template sheet's body"
  n=$(jl_count)
  tap_at "$(echo "$b" | jq '.x + .w / 2')" "$(echo "$b" | jq '.y + ([.h / 2, 40] | min)')" -
  kb_wait "$n" any 3 soft || inconclusive "no soft keyboard after a finger tap on the template sheet's body"
  settle_wait "$n" || true; sleep 0.4; dump
  record "the template sheet over the keyboard: the bar $(sjc '.bar | {mode, actions, rect}'), the body $(sjc .activeRect)"
  expect "the template sheet's body: the bar in sheet mode with Undo, Redo and Dismiss ($(sjc '.bar.actions'))" "jq -e '.bar.mode == \"sheet\" and .bar.actions == [\"undo\", \"redo\", \"dismiss\"]' '$BASE/settle.json'"
  shot 07-sheet-over-keyboard
}

# undo (12.5, design-p12 §8.2 step 6): the TopBar's Undo reverts a text change in the store, Redo
# restores it, the buttons' aria-disabled following the store's history.
g_undo() {
  local id37 u r
  stage stage-bottom
  stage stage-select 30
  dump
  id37=$(node_id p12-37)
  until_ok 5 "stage-select's text landed" "[ \"\$(text_of '$id37')\" = 'hello world' ]"
  dump
  u=$(djc '.targets[".topbar-right .bar-btn[aria-label=\"Undo\"]"] // empty')
  [ -n "$u" ] && [ "$u" != null ] || missing "the TopBar's Undo"
  tap_at "$(echo "$u" | jq '.x + .w / 2')" "$(echo "$u" | jq '.y + .h / 2')" '.topbar-right .bar-btn[aria-label="Undo"]'
  until_ok 5 "TopBar Undo: p12-37's text reverts in the store" "[ \"\$(text_of '$id37')\" = 'p12-37' ]"
  shot 06-topbar-undo
  dump
  r=$(djc '.targets[".topbar-right .bar-btn[aria-label=\"Redo\"]"] // empty')
  [ -n "$r" ] && [ "$r" != null ] || missing "the TopBar's Redo"
  tap_at "$(echo "$r" | jq '.x + .w / 2')" "$(echo "$r" | jq '.y + .h / 2')" '.topbar-right .bar-btn[aria-label="Redo"]'
  until_ok 5 "TopBar Redo: the text is back" "[ \"\$(text_of '$id37')\" = 'hello world' ]"
}

# selected_count — how many staged rows the dump shows selected.
selected_count() { dj '[.gest.rows[] | select(.selected)] | length'; }
# tap_sel ACTION — a finger tap on the selection bar's ACTION (missing → the judge's FAIL).
tap_sel() {
  local b n s
  dump
  b=$(djc ".p12.selButtons[\"$1\"] // empty")
  [ -n "$b" ] || missing "the selection bar's $1 button"
  n=$(jl_count)
  tap_at "$(echo "$b" | jq '.x + .w / 2')" "$(echo "$b" | jq '.y + .h / 2')" "[data-sel-action]"
  sleep 0.9
  s=$(python3 "$H" last-since "$(jl)" "$n" strip) || inconclusive "the tap on $1 made no strip record"
  [ "$(echo "$s" | jq -r .action)" = "$1" ] || inconclusive "the tap meant for $1 hit $(echo "$s" | jq -r .action)"
}
# open_select — the open in-app row menu's Select item tapped (missing → FAIL); Select must come
# after the copy items, Zoom In first where the menu has it.
open_select() {
  local labels idx m
  dump
  [ "$(dj .shell.menu.open)" = true ] || missing "the row menu"
  labels=$(djc '[.shell.menu.items[].label]')
  idx=$(echo "$labels" | jq -r 'index("Select") // empty')
  [ -n "$idx" ] || missing "the row menu's Select item (items $labels)"
  expect "Select comes after the copy items ($labels)" "echo '$labels' | jq -e '((map(startswith(\"Copy\")) | rindex(true)) // -1) < index(\"Select\")'"
  m=$(djc ".shell.menu.items[$idx]")
  tap_at "$(echo "$m" | jq '.x + .w / 2')" "$(echo "$m" | jq '.y + .h / 2')" '[data-row-actions-menu] [role="menuitem"]'
  [ "$(jq -r .item "$BASE/down.json")" = "$idx" ] || inconclusive "the tap meant for Select (item $idx) landed on item $(jq -r .item "$BASE/down.json")"
  sleep 0.8
}

# select (12.3, design-p12 §8.2 step 7): a long-press on `p12-20`'s text → the row menu → Select →
# the selection bar, one selected; finger taps on `p12-22` and `p12-23` extend it to 3 and 4 with
# nothing focused and no keyboard; the bar's Indent puts the four under `p12-19`; Done ends it. Then
# from a FOCUSED row (the keyboard up): its ⋯ → Select → the keyboard down, nothing focused, one bar.
g_select() {
  local id20 r x y l n ids m
  stage stage-bottom
  dump
  id20=$(node_id p12-20)
  r=$(text_rect "$id20"); [ -n "$r" ] || inconclusive "p12-20 is not on screen"
  x=$(echo "$r" | jq '.x + ([16, .w / 2] | min)'); y=$(echo "$r" | jq '.y + .h / 2')
  n=$(jl_count)
  sk "hold:$(R "$x" "$y"),700" >/dev/null
  sleep 0.6
  python3 "$H" touch-down "$(jl)" "$n" | jq -e --arg id "$id20" '.row == $id' >/dev/null || inconclusive "the long-press meant for p12-20 landed elsewhere"
  open_select
  dump
  expect "Select: the selection bar is up with 1 selected ($(selected_count) rows selected)" "[ \"\$(selected_count)\" = 1 ] && [ \"\$(dj '.p12.selButtons | length')\" -gt 0 ]"
  shot 04-selection-bar
  l=$(log_count)
  tap_row p12-22; dump
  expect "a tap on p12-22 extends the selection to 3" "[ \"\$(selected_count)\" = 3 ]"
  tap_row p12-23; dump
  expect "a tap on p12-23 extends it to 4, nothing focused ($(dj .touch.focusId))" "[ \"\$(selected_count)\" = 4 ] && [ \"\$(dj .touch.focusId)\" = null ]"
  expect "no keyboard rose while selecting (no [pf-kb] line)" "[ \"\$(python3 '$H' kb-lines '$LOG' '$l' | jq length)\" = 0 ]"
  tap_sel indent
  ids="$(node_id p12-20) $(node_id p12-21) $(node_id p12-22) $(node_id p12-23)"
  for m in $ids; do until_ok 5 "the bar's Indent: $m under p12-19" "[ \"\$(parent_of '$m')\" = '$(node_id p12-19)' ]"; done
  tap_sel done; dump
  expect "Done: none selected" "[ \"\$(selected_count)\" = 0 ]"
  # From a focused row.
  n=$(jl_count)
  focus_row p12-30
  m=$(jq -c --arg id "$(node_id p12-30)" '[.shell.rowMenus[] | select(.id == $id)][0] // empty' "$BASE/dom.json")
  [ -n "$m" ] || missing "p12-30's ⋯"
  tap_at "$(echo "$m" | jq '.x + .w / 2')" "$(echo "$m" | jq '.y + .h / 2')" '.row-action[aria-label="Node menu"]'
  sleep 0.8
  n=$(jl_count)
  open_select
  kb_wait "$n" hide 2 || fail "Select from a focused row: the keyboard did not go down"
  settle_wait "$n" || true; dump
  expect "Select from a focused row: nothing focused ($(sj .focusId)), exactly one toolbar (no keyboard bar, the selection bar up)" "[ \"\$(sj .focusId)\" = null ] && [ \"\$(sj .bar)\" = null ] && [ \"\$(dj '.p12.selButtons | length')\" -gt 0 ]"
}

# textsel (12.4, design-p12 §8.2 step 8): `p12-37` given the text "hello world" and focused by a
# finger (`stage-select`, which then stages [0, 5] itself). Where the row is above the keyboard the
# SYSTEM selects: first one finger tap at the text's end, so the selection is a caret again (iOS's
# own placement, a collapsed `sel` record) — the double tap then CHANGES it, which is what a `sel`
# record (a `selectionchange`) can show: over the staged [0, 5] the same double tap selects the same
# word, fires no `selectionchange` and leaves no record (measured at C7's build: the staged [0, 5]
# stayed, no record; from a caret, the double tap gave exactly [0, 5], and on "world" [6, 11]) —
# then `dtap:` on the first word → a `sel` record of exactly [0, 5], not collapsed. Else — the row
# under the keyboard, where a tap is the keyboard's — the group FAILS (review R22: the caret follow
# left a finger-focused row there, and 12.4's system selection was never driven); only the M12.0
# baseline (C1's build, before the caret follow) records it and goes on with the staged [0, 5].
# Then a REMOTE edit inserting "XY" at offset 0 (the harness's
# `remote-edit`, which RowEditor did not send) → the editor's text 2 longer and the selection carried
# to start + 2, end + 2, still not collapsed (the insertion is exactly at the selection's start, so
# §4.6's boundary rule keeps it outside); the toolbar's Bold then bolds the shifted word.
g_textsel() {
  local id37 r n l s0 s1 len0 k y down
  stage stage-bottom
  dump
  id37=$(node_id p12-37)
  n=$(jl_count); l=$(log_count)
  stage stage-select 30
  focus_row p12-37
  staged_wait "$n" stage-select selected 25 || inconclusive "stage-select never selected [0, 5] after the finger's focus"
  s0=$(jq -c '.selected' "$BASE/staged.json")
  echo "$s0" | jq -e '.collapsed == false' >/dev/null || inconclusive "stage-select's selection is $s0"
  len0=$(dj '.shell.focusedTextLength')
  r=$(text_rect "$id37"); [ -n "$r" ] || inconclusive "p12-37 is not on screen"
  k=$(kb_top_page "$l")
  if echo "$r" | jq -e --argjson k "$k" '.y + .h <= $k' >/dev/null; then
    y=$(echo "$r" | jq '.y + .h / 2')
    n=$(jl_count)
    tap_at "$(echo "$r" | jq '.x + .w - 4')" "$y" ".node-row[data-node-id] .node-text-wrap" "$id37"
    # Past iOS's double-tap interval, so the double tap below starts a gesture of its own.
    sleep 0.6
    s0=$(python3 "$H" all-since "$(jl)" "$n" sel | jq -c 'last // empty')
    echo "$s0" | jq -e '.collapsed == true' >/dev/null 2>&1 || inconclusive "a finger tap at p12-37's end left no caret (the last sel record: ${s0:-none}), so a double tap could not change the selection"
    record "a finger tap inside the focused editor keeps iOS's own caret placement: the caret at $(echo "$s0" | jq '.start') of $len0"
    n=$(jl_count)
    sk "dtap:$(R "$(echo "$r" | jq '.x + 12')" "$y")" >/dev/null
    sleep 1.2
    down=$(python3 "$H" touch-down "$(jl)" "$n") || inconclusive "the double tap never reached the page"
    [ "$(echo "$down" | jq -r '.row // "null"')" = "$id37" ] || inconclusive "the double tap meant for p12-37 landed in row $(echo "$down" | jq -r '.row // "null"')"
    s0=$(python3 "$H" all-since "$(jl)" "$n" sel | jq -c '[.[] | select(.collapsed == false)] | last // empty')
    expect "the system's double tap on the first word selects it — a sel record of [0, 5], not collapsed (${s0:-none})" "[ -n '$s0' ] && echo '$s0' | jq -e '.collapsed == false and .start == 0 and .end == 5'"
    # The system's own selection, as the double tap left it (its handles, and its edit menu if iOS
    # shows one), before anything else changes it (C9: at C8 the only shot came after the carry).
    sleep 0.3
    shot 05-text-selection
    [ -n "$s0" ] || s0=$(jq -c '.selected' "$BASE/staged.json")
  else
    record "the double tap: not driven — p12-37's text (bottom $(echo "$r" | jq '.y + .h')) is under the keyboard (top $k) on this build; the selection is stage-select's $s0"
    # Review R22: only the M12.0 baseline (C1's build, before D12.6) may go on from here. With the
    # caret follow built, a row focused by a finger and left under the keyboard is the product's
    # failure (what avoid-caret's caret_in judges on other rows), and a textsel judged only on the
    # staged [0, 5] would pass 12.4 without the system's selection ever being driven.
    [ -n "$BASELINE" ] || fail "p12-37's text (bottom $(echo "$r" | jq '.y + .h')) is under the keyboard (top $k) after a finger focus: the caret follow left the focused row there, so the system's double tap (12.4) could not be driven"
  fi
  record "the selection before the remote edit: $(echo "$s0" | jq -c '{start, end, backward}')"
  stage remote-edit
  dump
  shot 05b-selection-carried
  expect "remote-edit: the editor's text is 2 longer ($len0 → $(dj .shell.focusedTextLength))" "[ \"\$(dj .shell.focusedTextLength)\" = $((len0 + 2)) ]"
  s1=$(jq -c '.sel' "$BASE/staged.json")
  record "after the remote edit: $s1"
  expect "remote-edit: the selection carried to start + 2, end + 2, still not collapsed" "echo '$s1' | jq -e --argjson a '$s0' '.collapsed == false and .start == (\$a.start + 2) and .end == (\$a.end + 2)'"
  tap_kb bold
  until_ok 5 "the toolbar's Bold covers the shifted word in the store" "[ \"\$(bold_of '$id37' | tr -d ' ')\" = \"[\$(echo '$s1' | jq '.start'),\$(echo '$s1' | jq '.end - .start')]\" ]"
}

# caret — the caret rule by finger (design-caret §10.3; docs/mobile/soft-keyboard.md §13): a row being
# edited that a gesture takes away hands the caret AND the keyboard to its neighbour in the same step —
# Kind ▸ Divider, the chevron over the caret, the TopBar's Undo of a Return, a tick under Hide
# Completed; a bullet, ‹ and the back swipe keep a caret that was there and make none where there was
# none; a "+" raises the keyboard for its new row, or keeps the one that is up; and the keyboard's own
# hide key, then ‹ at once, brings nothing back. Each step stages its rows, and reads what came after
# its own last finger (MARK): the `kb` records, the editor F10 finds active, and one letter typed by a
# finger on the soft keyboard, read back from the store — a dead caret takes none. The letter's place
# is proved first, so a letter that goes nowhere later is the app's, not the finger's.
#
# Seen to FAIL (2026-12-23, iOS 26.5), each on a scratch build: with the Mac's waits (`caretSameStep`
# false) the divider, the chevron, Undo, the tick and the "+" with nothing being edited, and with the
# put-down flag cleared by a finger (the same build) the hide key and ‹; on the app before the rule the
# divider, the chevron, the swipe, › after Dismiss, Undo, the tick, the bullet and ‹ with a caret. Not
# yet seen to fail here: the "+" while editing (the older app's run ended before it), and the bullet and
# ‹ with nothing being edited (their mutant, `caretMakes` true, was built and not run). qa 38 has a
# mutant for each of those (Q5, Q8).
LETTER_X=0.3617 # `f` on the iPad's soft keyboard, across its frame…
LETTER_UP=190   # …and its row's height above the keyboard's bottom, pt: Return's row too (its right end)
RETURN_X=0.93
HIDE_THEN_BACK="430 480 530 400" # ms from the hide key's finger lifting to the finger on ‹: the last step's tries
MARK=0
# soft_key X UP — a finger on the soft keyboard, X across its own frame (the last soft trace's `raw=`),
# UP pt above its bottom.
soft_key() {
  local line x y
  line=$(python3 "$H" kb-lines "$LOG" 0 | jq -c '[.[] | select(.soft == 1)] | last // empty')
  [ -n "$line" ] || inconclusive "no soft keyboard trace to aim a key from"
  x=$(echo "$line" | jq --argjson f "$1" '(.raw | split(",") | map(tonumber)) as $r | $r[0] + $r[2] * $f')
  y=$(echo "$line" | jq --argjson u "$2" '(.raw | split(",") | map(tonumber)) as $r | $r[1] + $r[3] - $u')
  sk "tap:$(python3 "$H" screen-point "$x" "$y" "$(echo "$line" | jq -r '.screen | split(",")[0]')" "$(echo "$line" | jq -r '.screen | split(",")[1]')")" >/dev/null
}
# caret_tap RECT HIT [ROW] — a finger at RECT's middle, marked as the step's own.
caret_tap() {
  MARK=$(jl_count)
  tap_at "$(echo "$1" | jq '.x + .w / 2')" "$(echo "$1" | jq '.y + .h / 2')" "$2" "${3:-}"
}
glyph_rect() { jq -c --arg id "$1" '[.gest.rows[] | select(.id == $id)][0].glyph // empty' "$BASE/dom.json"; }
topbar_rect() { jq -c --arg l "$1" '[.phone.topbar.buttons[]? | select(.label == $l)][0].rect // empty' "$BASE/dom.json"; }
# caret_glyph ID — a finger on row ID's glyph: a bullet zooms in, a checkbox ticks.
caret_glyph() {
  local r
  dump
  r=$(glyph_rect "$1"); [ -n "$r" ] || inconclusive "row $1's glyph is not on screen"
  caret_tap "$r" .glyph-slot "$1"
}
# caret_back — a finger on the TopBar's ‹.
caret_back() {
  local r
  dump
  r=$(topbar_rect Back); [ -n "$r" ] || missing "the TopBar's Back"
  caret_tap "$r" '.topbar-left .bar-btn[title="Back"]'
}
# pick_kind LABEL — the keyboard toolbar's Kind, then LABEL in its menu.
pick_kind() {
  local m
  tap_kb kind
  m=$(jq -c --arg l "$1" 'select(.shell.menu.open) | [.shell.menu.items[] | select(.label == $l)][0] // empty' "$BASE/dom.json")
  [ -n "$m" ] || missing "the Kind picker's $1 item"
  caret_tap "$m" '[data-row-actions-menu] [role="menuitem"]'
}
# row_name ID — a staged row's name, else "a new row" (one the harness did not stage), "nothing" for none.
row_name() {
  case "$1" in null|"") echo nothing ;; *) jq -r --arg id "$1" '[.p12.nodes | to_entries[] | select(.value.id == $id) | .key][0] // "a new row"' "$BASE/dom.json" ;; esac
}
# zoomed LABEL ID — the outline is zoomed into ID ("null": not zoomed).
zoomed() { expect "$1: the outline is zoomed into $(row_name "$2") ($(row_name "$(dj .touch.drill)"))" "[ \"\$(dj .touch.drill)\" = '$2' ]"; }
# caret_kept LABEL ID SQL [show] — since MARK's finger: the caret in row ID, its editor active; no hide of
# the keyboard (or, with `show`, a soft keyboard risen), which is up now; and a letter typed on it goes
# into ID, SQL (a condition on `text`) saying where.
caret_kept() {
  local label=$1 id=$2 sql=$3 how=${4:-} hide show evs i got=0
  sleep 0.8
  dump
  hide=$(python3 "$H" kb-since "$(jl)" "$MARK" hide || true); show=$(python3 "$H" kb-since "$(jl)" "$MARK" any soft || true)
  evs=$(python3 "$H" events "$(jl)" "$MARK")
  record "$label: the keyboard since the finger $evs; active $(sj .active) in $(row_name "$(dj .shell.editorNode)"), focus $(row_name "$(sj .focusId)")"
  if [ "$how" = show ]; then
    expect "$label: a soft keyboard rises for it ($evs)" "[ -n '$show' ] && soft_up"
  else
    expect "$label: the keyboard never went down ($evs)" "[ -z '$hide' ] && soft_up"
  fi
  expect "$label: the caret in $(row_name "$id") (focus $(row_name "$(sj .focusId)"), $(sj .active) in $(row_name "$(dj .shell.editorNode)"))" "[ \"\$(sj .focusId)\" = '$id' ] && [ \"\$(sj .active)\" = editor ] && [ \"\$(dj .shell.editorNode)\" = '$id' ]"
  # No keyboard to type on: only a run that goes on after a failed expect gets here.
  soft_up || { record "$label: no letter typed (no soft keyboard)"; return 0; }
  soft_key "$LETTER_X" "$LETTER_UP"
  for i in $(seq 1 12); do
    sleep 0.25
    got=$(sq "select count(*) from nodes where id = '$id' and $sql")
    [ "$got" = 1 ] && break
  done
  expect "$label: a letter typed on the soft keyboard is in that row, where the caret was" "[ '$got' = 1 ]"
}
# caret_none LABEL — since MARK's finger: no soft keyboard rose and nothing is focused.
caret_none() {
  local label=$1 evs
  sleep 1.2
  dump
  evs=$(python3 "$H" events "$(jl)" "$MARK")
  expect "$label: no keyboard rises ($evs)" "echo '$evs' | jq -e 'all(.phase == \"hide\" or .soft != true)' && ! soft_up"
  expect "$label: nothing is focused (active $(sj .active), focus $(sj .focusId))" "[ \"\$(sj .active)\" = body ] && [ \"\$(sj .focusId)\" = null ]"
}
# caret_rows — a fresh `p12`; ROW_A, ROW_B, ROW_C: three rows in a run, above where the keyboard reaches.
caret_rows() {
  stage stage-bottom
  dump
  ROW_A=$(node_id p12-16); ROW_B=$(node_id p12-17); ROW_C=$(node_id p12-18)
  [ -n "$ROW_A" ] && [ -n "$ROW_B" ] && [ -n "$ROW_C" ] || inconclusive "stage-bottom staged no p12-16 … p12-18"
}
g_caret() {
  local r at n0 n1 id mid hid down ms
  # The letter's place, on a row nothing happens to.
  caret_rows
  focus_row p12-17
  soft_key "$LETTER_X" "$LETTER_UP"
  sleep 1
  [ "$(sq "select length(text) from nodes where id = '$ROW_B'")" = 7 ] || inconclusive "the soft keyboard's letter ($LETTER_X across, $LETTER_UP pt up) typed nothing into the row a finger focused"
  # S1
  caret_rows
  focus_row p12-17
  pick_kind Divider
  until_ok 5 "Kind ▸ Divider: the row being edited is a divider in the store" "[ \"\$(kind_of '$ROW_B')\" = line ]"
  caret_kept "Kind ▸ Divider" "$ROW_C" "text like '_p12-18'"
  # S2, and S7 on what it leaves: p12-17 under a collapsed p12-16.
  caret_rows
  focus_row p12-17
  tap_kb indent
  until_ok 5 "p12-17 is under p12-16" "[ \"\$(parent_of '$ROW_B')\" = '$ROW_A' ]"
  dump
  r=$(jq -c --arg id "$ROW_A" '[.touch.rowControls[] | select(.id == $id)][0].chevron // empty' "$BASE/dom.json")
  [ -n "$r" ] || missing "p12-16's chevron"
  caret_tap "$r" .chevron "$ROW_A"
  caret_kept "the chevron over the caret" "$ROW_A" "text like 'p12-16_'"
  expect "…and p12-16 is collapsed" "jq -e --arg id '$ROW_A' '.touch.collapsed | index(\$id) != null' '$BASE/dom.json'"
  caret_glyph "$ROW_A"
  focus_row p12-17
  zoomed "the bullet of a collapsed row" "$ROW_A"
  mid=$(jq '[.phone.outline.rect.y, .phone.strip.rect.y] | add / 2' "$BASE/dom.json")
  MARK=$(jl_count)
  sk "fdown:$(R 8 "$mid")" "fmove:$(R 308 "$mid"),250" fup >/dev/null
  sleep 0.6
  dump
  [ "$(dj .touch.drill)" = null ] || inconclusive "the back swipe did not go back (zoomed into $(dj .touch.drill))"
  caret_kept "the back swipe that hides the row being edited" "$ROW_A" "text like 'p12-16__'"
  ! soft_up || tap_kb dismiss
  dump
  r=$(topbar_rect Forward); [ -n "$r" ] || missing "the TopBar's Forward"
  caret_tap "$r" null
  sleep 0.4; dump
  zoomed "› after Dismiss" "$ROW_A"
  caret_none "› after Dismiss"
  # S3
  caret_rows
  focus_row p12-17
  at=$(dj .p12.sel.start); n0=$(sq 'select count(*) from nodes')
  soft_key "$RETURN_X" "$LETTER_UP"
  sleep 1.2
  dump
  { [ "$(sq 'select count(*) from nodes')" = $((n0 + 1)) ] && [ "$(sj .focusId)" != "$ROW_B" ] && [ "$(sj .active)" = editor ] && soft_up; } || inconclusive "the soft keyboard's Return made no new row with the caret in it (focus $(sj .focusId), $(sj .active))"
  r=$(djc '.targets[".topbar-right .bar-btn[aria-label=\"Undo\"]"] // empty'); [ -n "$r" ] || missing "the TopBar's Undo"
  caret_tap "$r" '.topbar-right .bar-btn[aria-label="Undo"]'
  until_ok 5 "Undo of a Return: the new row is gone" "[ \"\$(sq 'select count(*) from nodes')\" = $n0 ]"
  caret_kept "Undo of a Return made at $at" "$ROW_B" "length(text) = 7 and substr(text, 1, $at) = substr('p12-17', 1, $at) and substr(text, $((at + 2))) = substr('p12-17', $((at + 1)))"
  # S4: Hide Completed first (its press ends an edit), then the row made a checkbox and ticked.
  caret_rows
  r=$(topbar_rect "Hide completed"); [ -n "$r" ] || missing "the TopBar's Hide completed"
  caret_tap "$r" null
  sleep 0.8
  focus_row p12-17
  pick_kind Checkbox
  until_ok 5 "p12-17 is a checkbox" "[ \"\$(kind_of '$ROW_B')\" = checkbox ]"
  caret_glyph "$ROW_B"
  until_ok 5 "a finger ticks it" "[ \"\$(done_of '$ROW_B')\" = 1 ]"
  sleep 1.4
  caret_kept "a tick under Hide Completed, once the row has gone" "$ROW_C" "text like 'p12-18_'"
  expect "…and the ticked row is not drawn" "[ -z \"\$(text_rect '$ROW_B')\" ]"
  # S5
  caret_rows
  focus_row p12-17
  caret_glyph "$ROW_B"
  caret_kept "a bullet, its row being edited" "$ROW_B" "length(text) = 7"
  zoomed "a bullet, its row being edited" "$ROW_B"
  caret_back
  caret_kept "‹, the row still in view" "$ROW_B" "length(text) = 8"
  zoomed "‹, the row still in view" null
  # S9: zoomed into a row with no child, whose one "+" is the bottom one, just under it.
  caret_rows
  focus_row p12-17
  caret_glyph "$ROW_B"
  sleep 0.6; dump
  soft_up || { record "no keyboard up for the \"+\" while editing: a finger puts it back"; focus_row p12-17; }
  n0=$(sq 'select count(*) from nodes')
  r=$(djc '.targets[".add-child-btn"] // empty'); [ -n "$r" ] || missing "the bottom \"+\""
  caret_tap "$r" .add-child-btn
  until_ok 5 "a \"+\" while editing: a row more" "[ \"\$(sq 'select count(*) from nodes')\" = $((n0 + 1)) ]"
  id=$(sq "select id from nodes where parent = '$ROW_B'")
  caret_kept "a \"+\" while editing" "$id" "length(text) = 1"
  # S6
  caret_rows
  caret_glyph "$ROW_B"
  caret_none "a bullet with nothing being edited"
  zoomed "a bullet with nothing being edited" "$ROW_B"
  caret_back
  caret_none "‹ with nothing being edited"
  zoomed "‹ with nothing being edited" null
  # S8: the "+" that ends p12's own list.
  caret_rows
  n0=$(sq 'select count(*) from nodes'); id=$(node_id p12)
  r=$(jq -c --arg id "$id" '[.touch.addRows[] | select(.parent == $id)][0].btn // empty' "$BASE/dom.json"); [ -n "$r" ] || missing "the \"+\" that ends p12's list"
  caret_tap "$r" .add-child-btn
  until_ok 5 "a \"+\" with nothing being edited: a row more" "[ \"\$(sq 'select count(*) from nodes')\" = $((n0 + 1)) ]"
  id=$(sq "select id from nodes where parent = '$id' order by position desc limit 1")
  caret_kept "a \"+\" with nothing being edited" "$id" "length(text) = 1" show
  # S10, under a reading of no hardware keyboard (as hidekey: the simulator's own always says one, and
  # with one the page takes the hide for the folio's). The ‹ has to land inside the 600 ms before the
  # page ends the edit itself, and past the keyboard's own 383 ms slide, during which no finger reaches
  # the page (measured) — the page says it did (`kb-end`: touched). A finger too early or too late judged
  # nothing: the rows staged again, a little later each time.
  trap 'gc_override real >/dev/null 2>&1 || true' EXIT
  gc_override none || inconclusive "kb-gc-none: no [pf-kb] gc override none line (an older build?)"
  n1=""
  for ms in $HIDE_THEN_BACK; do
    caret_rows
    focus_row p12-17
    caret_glyph "$ROW_B"
    sleep 0.6; dump
    soft_up || { record "no keyboard up for the hide key: a finger puts it back"; focus_row p12-17; }
    r=$(topbar_rect Back); [ -n "$r" ] || missing "the TopBar's Back"
    hid=$(python3 "$H" kb-lines "$LOG" 0 | jq -r --argjson fx "$HIDE_KEY_X" --argjson fy "$HIDE_KEY_Y" '[.[] | select(.soft == 1)] | last | (.raw | split(",") | map(tonumber)) as $r | (.screen | split(",") | map(tonumber)) as $s | "\(($r[0] + $r[2] * $fx) / $s[0]),\(($r[1] + $r[3] * $fy) / $s[1])"')
    MARK=$(jl_count)
    sk "tap:$hid" "sleep:$ms" "tap:$(R "$(echo "$r" | jq '.x + .w / 2')" "$(echo "$r" | jq '.y + .h / 2')")" >/dev/null
    sleep 1.2
    dump
    hid=$(python3 "$H" kb-since "$(jl)" "$MARK" hide || true); down=$(python3 "$H" touch-down "$(jl)" "$MARK" || true)
    n1=$(python3 "$H" first-since "$(jl)" "$MARK" kb-end || true)
    record "the hide key, then ‹ $ms ms after it: the hide $(echo "${hid:-null}" | jq -c '{t, hw} // null'), the finger on ‹ $(echo "${down:-null}" | jq -c '{t, hit} // null'), kb-end $(echo "${n1:-null}" | jq -c '{t, verdict} // null')"
    [ -n "$hid" ] || inconclusive "a finger on the keyboard's hide key put no keyboard down"
    [ "$(echo "${n1:-null}" | jq -r '.verdict // "none"')" != touched ] || break
  done
  [ "$(echo "${down:-null}" | jq -r .hit)" = '.topbar-left .bar-btn[title="Back"]' ] && [ "$(echo "${n1:-null}" | jq -r .verdict)" = touched ] || inconclusive "no finger on ‹ landed inside the grace after the hide key"
  caret_none "the keyboard's own hide key, then ‹ at once"
  zoomed "the keyboard's own hide key, then ‹ at once" null
  gc_override real || inconclusive "kb-gc-real: no [pf-kb] gc override real line"
  trap - EXIT
}

# hidekey — gate 4's G4-1: the soft keyboard's OWN hide key (the iPad keyboard's bottom-right key).
# iPadOS puts the keyboard down and leaves the field focused (Ryan's iPad, t 1402727), so the page
# ends the edit itself, as the toolbar's Dismiss does — a blur after `HIDE_END_GRACE_MS`, so the
# defocus prune removes an abandoned EMPTY row — but only when the payload says NO hardware keyboard
# is connected (GameController's reading: the trace's `gc=`, the `kb` record's `hw`), so the folio
# attached mid-edit (the same hides) never ends one. The simulator's GameController reports a
# keyboard ALWAYS, in soft mode too (measured here: `gc=1` with a soft keyboard up and UIKit's own
# mode 0), so the group runs the hide key twice: (1) with the reading forced to "none" (the debug
# harness's `kb-gc-none`, given back on every way out) — a `kb-end` record `ended`, nothing focused,
# the empty row gone from the store (on a build without G4-1 the editor stays and the row stays:
# FAIL); (2) with the simulator's own reading, a keyboard — nothing armed, the edit left as iPadOS
# left it (the folio's rule, under a REAL hide). Each time: the last row focused by a finger at the
# END of its text, the soft keyboard's Return (a new EMPTY row, its caret in it), then a finger on
# the hide key, aimed inside the keyboard's own frame (the trace's `raw=`). Between the two, still
# under the forced "none", (3) gate 4's G4-3 (a) against G4-1 (the review): a finger's tap on the
# EDITED row's + with the soft keyboard up — the + keeps the caret (`caps.rowActionsKeepCaret`), so
# its new row takes the editor straight from the old one and the keyboard never goes down: a row
# added, the new row in edit, the soft keyboard still up, no hide and no `kb-end` — and again past
# the grace, the new row still in the store. Under the simulator's own reading (a keyboard, gc=1) a
# stranded focus could never arm G4-1's end, so this step would pass where the iPad fails; under
# "none" it cannot. On a build whose + defocuses at its mousedown the tap lands on the row behind and
# adds nothing: FAIL.
HIDE_KEY_X=0.955
HIDE_KEY_Y=0.88
# hidekey_once LABEL [SHOT] — one pass (SHOT: a screenshot with the keyboard up, before the hide key); leaves HK_LINE (the focus's trace), HK_HIDDEN (the hide's kb record),
# HK_END (the kb-end record, or empty), HK_BEFORE / HK_MID / HK_AFTER (nodes) and HK_E0 / HK_E1 / HK_E2
# (empty rows), and the dump after the grace in $BASE/settle.json.
hidekey_once() {
  local label=$1 n l sw sh x y id r i
  stage stage-bottom
  dump
  l=$(log_count)
  id=$(node_id p12-39); [ -n "$id" ] || inconclusive "$label: p12-39 was not staged"
  r=$(text_rect "$id"); [ -n "$r" ] || inconclusive "$label: p12-39 is not on screen"
  n=$(jl_count)
  tap_at "$(echo "$r" | jq '.x + .w - 2')" "$(echo "$r" | jq '.y + .h / 2')" ".node-row[data-node-id] .node-text-wrap" "$id"
  if kb_wait "$n" any 3 soft; then settle_wait "$n" || true; fi
  soft_up || inconclusive "$label: no soft keyboard after a finger tap at the end of p12-39's text"
  HK_LINE=$(kb_line "$l" any) || inconclusive "$label: no keyboard trace for the focus"
  record "$label: the focus's trace $(echo "$HK_LINE" | jq -c '{phase, h, soft, hw, gc, raw, screen}'); its kb record $(python3 "$H" last-since "$(jl)" 0 kb | jq -c '{phase, soft, hw, uikitHw, since}')"
  sw=$(echo "$HK_LINE" | jq -r '.screen | split(",")[0]'); sh=$(echo "$HK_LINE" | jq -r '.screen | split(",")[1]')
  HK_BEFORE=$(sq 'select count(*) from nodes'); HK_E0=$(sq "select count(*) from nodes where text = ''")
  x=$(echo "$HK_LINE" | jq '(.raw | split(",") | map(tonumber)) as $r | $r[0] + $r[2] * 0.93')
  y=$(echo "$HK_LINE" | jq '(.raw | split(",") | map(tonumber)) as $r | $r[1] + $r[3] * 0.5')
  sk "tap:$(python3 "$H" screen-point "$x" "$y" "$sw" "$sh")" >/dev/null
  sleep 1.5
  HK_MID=$(sq 'select count(*) from nodes'); HK_E1=$(sq "select count(*) from nodes where text = ''")
  dump
  { [ "$HK_MID" = $((HK_BEFORE + 1)) ] && [ "$HK_E1" = $((HK_E0 + 1)) ] && [ "$(sj .active)" = editor ] && soft_up; } || inconclusive "$label: the soft keyboard's Return made no new EMPTY row with the caret in it (nodes $HK_BEFORE → $HK_MID, empty rows $HK_E0 → $HK_E1, active $(sj .active))"
  [ -n "${2:-}" ] && shot "$2"
  # The hide key, a finger inside the keyboard's own frame.
  x=$(echo "$HK_LINE" | jq --argjson f "$HIDE_KEY_X" '(.raw | split(",") | map(tonumber)) as $r | $r[0] + $r[2] * $f')
  y=$(echo "$HK_LINE" | jq --argjson f "$HIDE_KEY_Y" '(.raw | split(",") | map(tonumber)) as $r | $r[1] + $r[3] * $f')
  n=$(jl_count); l=$(log_count)
  sk "tap:$(python3 "$H" screen-point "$x" "$y" "$sw" "$sh")" >/dev/null
  kb_wait "$n" hide 3 || inconclusive "$label: a finger on the keyboard's hide key at screen ($x, $y) put no keyboard down (missed?)"
  HK_HIDDEN=$(python3 "$H" kb-since "$(jl)" "$n" hide)
  HK_END=""
  for i in $(seq 1 15); do
    HK_END=$(python3 "$H" first-since "$(jl)" "$n" kb-end 2>/dev/null) && break
    HK_END=""
    sleep 0.2
  done
  sleep 0.5
  dump
  HK_AFTER=$(sq 'select count(*) from nodes'); HK_E2=$(sq "select count(*) from nodes where text = ''")
  record "$label: the hide's kb record $(echo "$HK_HIDDEN" | jq -c '{phase, hw, uikitHw, local, since}'), its traces $(python3 "$H" kb-lines "$LOG" "$l" | jq -c 'map({phase, notif, gc, hw})'); kb-end ${HK_END:-none within 3 s}; then active $(sj .active), focus $(sj .focusId); nodes $HK_BEFORE → $HK_MID → $HK_AFTER, empty rows $HK_E0 → $HK_E1 → $HK_E2"
}
# rowadd_once — (3) above: p12-39 focused by a finger, its + tapped while it is edited. Leaves RA_ID
# (p12-39), RA_NEW (the focus after), RA_C0 / RA_C1 / RA_C2 (nodes before, after the tap, past the
# grace), RA_HIDE / RA_END (a hide `kb` record and a `kb-end` since the tap, or empty) and RA_SOFT1 /
# RA_SOFT2 (the soft keyboard up after the tap / past the grace: yes or no).
rowadd_once() {
  local n rc x y
  stage stage-bottom
  focus_row p12-39
  RA_ID=$(node_id p12-39); [ -n "$RA_ID" ] || inconclusive "rowadd: p12-39 was not staged"
  [ "$(dj .shell.editorNode)" = "$RA_ID" ] || inconclusive "rowadd: p12-39's editor is not the active one after a finger focus (editor $(dj .shell.editorNode))"
  rc=$(jq -c --arg id "$RA_ID" '[.touch.rowControls[] | select(.id == $id)][0]' "$BASE/dom.json")
  [ "$rc" != null ] && [ "$(echo "$rc" | jq -r '.add != null')" = true ] || inconclusive "rowadd: the focused p12-39's + is not on screen ($rc)"
  x=$(echo "$rc" | jq '.add.x + .add.w / 2'); y=$(echo "$rc" | jq '.add.y + .add.h / 2')
  RA_C0=$(sq 'select count(*) from nodes')
  n=$(jl_count)
  tap_at "$x" "$y" ".row-action-add" "$RA_ID"
  sleep 1.5
  dump
  RA_C1=$(sq 'select count(*) from nodes'); RA_NEW=$(sj .focusId)
  RA_SOFT1=no; soft_up && RA_SOFT1=yes
  record "rowadd: the + at ($x, $y); nodes $RA_C0 → $RA_C1, then active $(sj .active), focus $RA_NEW (p12-39 is $RA_ID), editor $(dj .shell.editorNode), the soft keyboard up: $RA_SOFT1; the kb records since $(python3 "$H" events "$(jl)" "$n")"
  # Past G4-1's grace (600 ms after any hide it would have armed): still in edit, still a row more.
  sleep 1
  dump
  RA_C2=$(sq 'select count(*) from nodes')
  RA_SOFT2=no; soft_up && RA_SOFT2=yes
  RA_HIDE=$(python3 "$H" kb-since "$(jl)" "$n" hide 2>/dev/null) || RA_HIDE=""
  RA_END=$(python3 "$H" first-since "$(jl)" "$n" kb-end 2>/dev/null) || RA_END=""
  record "rowadd: past the grace nodes $RA_C2, active $(sj .active), focus $(sj .focusId), the soft keyboard up: $RA_SOFT2; a hide since the tap: ${RA_HIDE:-none}; kb-end: ${RA_END:-none}"
}
# gc_override none|real — the harness's kb-gc-none / kb-gc-real, confirmed by its trace line.
gc_override() {
  local l i; l=$(log_count)
  nf "kb-gc-$1"
  for i in $(seq 1 15); do
    tail -n +"$((l + 1))" "$LOG" | grep -q "\[pf-kb\] gc override $1" && return 0
    sleep 0.2
  done
  return 1
}
g_hidekey() {
  # (1) The reading forced to "none": the hide key ends the edit. Given back on every way out.
  trap 'gc_override real >/dev/null 2>&1 || true' EXIT
  gc_override none || inconclusive "kb-gc-none: no [pf-kb] gc override none line (an older build?)"
  hidekey_once "hidekey (no hardware keyboard)" 09-hidekey-keyboard
  expect "a soft keyboard whose payload reads NO hardware keyboard (gc=0, the kb record's hw false)" "echo '$HK_LINE' | jq -e '.soft == 1 and .gc == 0' && echo '$HK_HIDDEN' | jq -e '.hw == false'"
  expect "the keyboard's own hide key with no hardware keyboard ends the edit: a kb-end record 'ended' after the grace (${HK_END:-none})" "[ -n '$HK_END' ] && echo '$HK_END' | jq -e '.verdict == \"ended\" and .waited >= 590'"
  expect "…nothing focused after it (active $(sj .active), focus $(sj .focusId)), as the toolbar's Dismiss leaves it" "[ \"\$(sj .active)\" = body ] && [ \"\$(sj .focusId)\" = null ]"
  expect "…and the abandoned EMPTY row Return made is pruned from the store (nodes $HK_BEFORE → $HK_MID → $HK_AFTER, empty rows $HK_E0 → $HK_E1 → $HK_E2)" "[ '$HK_AFTER' = '$HK_BEFORE' ] && [ '$HK_E2' = '$HK_E0' ]"
  shot 09-hidekey-ended
  # (3) Gate 4's G4-3 (a) against G4-1, still under "none": the edited row's + keeps the keyboard up.
  rowadd_once
  expect "rowadd: ONE finger tap on the EDITED row's + adds a row (nodes $RA_C0 → $RA_C1) (gate 4's G4-3 (a))" "[ '$RA_C1' = $((RA_C0 + 1)) ]"
  expect "…its new row holds the caret: the editor active, the focus a new row ($RA_NEW, not p12-39's $RA_ID)" "[ '$RA_NEW' != null ] && [ '$RA_NEW' != '$RA_ID' ] && [ \"\$(sq \"select count(*) from nodes where id = '$RA_NEW'\")\" = 1 ]"
  expect "…the soft keyboard still up after the tap ($RA_SOFT1) and past G4-1's grace ($RA_SOFT2), with no hide since the tap (${RA_HIDE:-none})" "[ '$RA_SOFT1' = yes ] && [ '$RA_SOFT2' = yes ] && [ -z '$RA_HIDE' ]"
  expect "…so G4-1 armed nothing (kb-end: ${RA_END:-none}) and the new row is still in edit and in the store past the grace (nodes $RA_C2, active $(sj .active), focus $(sj .focusId))" "[ -z '$RA_END' ] && [ '$RA_C2' = '$RA_C1' ] && [ \"\$(sj .active)\" = editor ] && [ \"\$(sj .focusId)\" = '$RA_NEW' ]"
  shot 09b-rowadd-kept
  gc_override real || inconclusive "kb-gc-real: no [pf-kb] gc override real line"
  trap - EXIT
  # (2) The simulator's own reading — a keyboard, as GameController reports in soft mode here: the
  # same hide key arms nothing, and the edit is left as iPadOS left it (the folio's rule).
  hidekey_once "hidekey (the simulator's reading)"
  record "hidekey: the simulator's GameController in SOFT mode: gc=$(echo "$HK_LINE" | jq -r .gc), UIKit's own mode $(echo "$HK_HIDDEN" | jq -c .uikitHw)"
  expect "with a hardware keyboard reported (gc=$(echo "$HK_LINE" | jq -r .gc)), the hide key arms nothing (no kb-end: ${HK_END:-none})" "echo '$HK_HIDDEN' | jq -e '.hw == true' && [ -z '$HK_END' ]"
  if [ "$(sj .active)" = editor ]; then
    expect "…and the edit is iPadOS's to keep: the empty row still there, its editor focused (nodes $HK_MID → $HK_AFTER)" "[ '$HK_AFTER' = '$HK_MID' ] && [ \"\$(sj .focusId)\" != null ]"
  else
    record "hidekey: the simulator's hide key itself left nothing focused here (active $(sj .active)) — not the device's behaviour (Ryan's iPad kept the editor)"
  fi
}

# return (informational, design-p12 §8.2 step 9; P5): the soft keyboard's Return key, aimed from the
# trace's raw frame (its right edge, the middle row: iPadOS's Return), with the last row focused →
# whether a keydown Enter arrived or only an `insertParagraph`, and whether a row was created.
g_return() {
  local n l line x y before after kd bi
  stage stage-bottom
  dump
  n=$(jl_count); l=$(log_count)
  focus_row p12-39
  line=$(kb_line "$l" any) || { record "no keyboard trace: Return not driven"; return 0; }
  x=$(echo "$line" | jq '(.raw | split(",") | map(tonumber)) as $r | $r[0] + $r[2] * 0.93')
  y=$(echo "$line" | jq '(.raw | split(",") | map(tonumber)) as $r | $r[1] + $r[3] * 0.5')
  before=$(sq 'select count(*) from nodes')
  n=$(jl_count)
  sk "tap:$(python3 "$H" screen-point "$x" "$y" "$(echo "$line" | jq -r '.screen | split(",")[0]')" "$(echo "$line" | jq -r '.screen | split(",")[1]')")" >/dev/null
  sleep 1.5
  after=$(sq 'select count(*) from nodes')
  kd=$(python3 "$H" all-since "$(jl)" "$n" keydown | jq -c '[.[] | select(.key == "Enter")] | length')
  bi=$(python3 "$H" all-since "$(jl)" "$n" beforeinput | jq -c '[.[] | .inputType] | unique')
  record "P5 Return at screen ($x, $y): keydown Enter ×$kd, beforeinput $bi, nodes $before → $after"
  echo "{\"keydownEnter\": $kd, \"beforeinput\": $bi, \"nodesBefore\": $before, \"nodesAfter\": $after}" >"$BASE/p5.json"
}

# p4_step CMD — one P4 key path in TRUE soft mode: the keyboard across it, kept / hide+show / hide,
# and STRANDED when a hide had no show within 600 ms while a row stayed focused.
p4_step() {
  local cmd=$1 n after keep stranded
  # A row focused with the keyboard up first — but ⌘[ goes back from p4-drill's drill as it is.
  [ "$cmd" = p4-back ] || soft_up || focus_row p12-39
  n=$(jl_count)
  nf "$cmd"
  local i; for i in $(seq 1 20); do sleep 0.25; python3 "$H" last-since "$(jl)" "$n" p4-after >"$BASE/p4.json" 2>/dev/null && break; done
  [ -s "$BASE/p4.json" ] || { echo "\"$cmd\": null" >>"$BASE/p4-list"; return 0; }
  sleep 0.5
  keep=$(python3 "$H" keep "$(python3 "$H" events "$(jl)" "$n")")
  after=$(jq -r '.focusId' "$BASE/p4.json")
  stranded=no; [ "$keep" = hide ] && [ "$after" != null ] && stranded=yes
  [ "$keep" = hide ] && [ "$after" = null ] && keep="hide (focus cleared)"
  record "P4 $cmd: $keep$([ "$stranded" = yes ] && echo ' — STRANDED') (focus after: $after)"
  echo "\"$cmd\": {\"keyboard\": \"$keep\", \"stranded\": $([ "$stranded" = yes ] && echo true || echo false), \"focusAfter\": \"$after\"}," >>"$BASE/p4-list"
  rm -f "$BASE/p4.json"
}
# p4_button WHICH — a real finger tap on the probe strip's WHICH button with a row focused: kept or hide.
p4_button() {
  local which=$1 r n keep p
  soft_up || focus_row p12-39
  stage p4-buttons
  r=$(jq -c ".probe.$which" "$BASE/staged.json")
  [ "$r" != null ] || { record "P4 button $which: not on screen"; echo "\"button-$which\": null," >>"$BASE/p4-list"; return 0; }
  n=$(jl_count)
  tap_at "$(echo "$r" | jq '.x + .w / 2')" "$(echo "$r" | jq '.y + .h / 2')" ".spk-p4-$which"
  sleep 1.2
  p=$(python3 "$H" last-since "$(jl)" "$n" p4 | jq -r '.p4 // empty')
  keep=$(python3 "$H" keep "$(python3 "$H" events "$(jl)" "$n")")
  record "P4 button $which (click: ${p:-none}): the keyboard $keep"
  echo "\"button-$which\": \"$keep\"," >>"$BASE/p4-list"
  nf reset; sleep 0.8
}

# probes (informational, design-p12 §8.3): P3 the caret on focus (did WebKit scroll anything at the
# keyboard's event, before the page's frame?); P4 the keyboard across the toolbar's focus changes in
# TRUE soft mode, then real finger taps on a mousedown-prevented and a plain button; P1 the soft mode
# itself (`hwkb:on` then off), and LAST whether a HID key flips the device back into hardware mode —
# the first key this check sends. P2 is avoid-frame's records, P5 `return`'s, and P6 (the floating
# keyboard: a pinch on it) is not drivable.
g_probes() {
  local n l st0 pre line
  : >"$BASE/p4-list"
  stage stage-bottom
  dump
  st0=$(dj '.touch.outlineScrollTop')
  n=$(jl_count)
  focus_row p12-39
  pre=$(python3 "$H" last-since "$(jl)" "$n" kb-pre || echo null)
  record "P3: before the tap scrollTop $st0, docScrollY 0; at the keyboard's event (kb-pre) $(echo "$pre" | jq -c '{docScrollY, scroller, caret}')"
  echo "$pre" >"$BASE/p3.json"
  for c in p4-enter p4-backspace-empty p4-tab p4-alt-down p4-cmd2 p4-drill p4-back; do p4_step "$c"; done
  blur_all
  stage stage-bottom
  p4_button prevented
  blur_all
  stage stage-bottom
  p4_button plain
  blur_all
  # P1: the host's switch both ways, then a HID key's own effect.
  stage stage-bottom; dump
  sk hwkb:on >/dev/null || record "P1: hwkb:on refused"
  n=$(jl_count); l=$(log_count)
  tap_row p12-39 || true
  sleep 2
  line=$(kb_line "$l" any || echo null)
  record "P1 hwkb:on + a finger focus: $(python3 "$H" kb-since "$(jl)" "$n" any 2>/dev/null | jq -c '{phase, height, soft}' || echo 'no keyboard event'); trace $(echo "$line" | jq -c '{h, soft, hw} // null' 2>/dev/null)"
  echo "{\"hwkbOn\": $(python3 "$H" kb-since "$(jl)" "$n" any 2>/dev/null || echo null), \"hwkbOnTrace\": $line" >"$BASE/p1.json"
  blur_all
  sk hwkb:off >/dev/null
  n=$(jl_count); l=$(log_count)
  tap_row p12-39 || true
  sleep 2
  line=$(kb_line "$l" any || echo null)
  record "P1 hwkb:off + a finger focus: $(python3 "$H" kb-since "$(jl)" "$n" any 2>/dev/null | jq -c '{phase, height, soft}' || echo 'no keyboard event'); trace $(echo "$line" | jq -c '{h, soft, hw} // null' 2>/dev/null)"
  echo ", \"hwkbOff\": $(python3 "$H" kb-since "$(jl)" "$n" any 2>/dev/null || echo null), \"hwkbOffTrace\": $line" >>"$BASE/p1.json"
  n=$(jl_count); l=$(log_count)
  sk text:x >/dev/null
  sleep 2
  line=$(kb_line "$l" any || echo null)
  record "P1 then a HID key (text:x): keyboard events $(python3 "$H" events "$(jl)" "$n" | jq -c 'map(.phase)'); trace $(echo "$line" | jq -c '{phase, h, soft, hw} // null' 2>/dev/null)"
  echo ", \"afterHidKey\": $(python3 "$H" events "$(jl)" "$n"), \"afterHidKeyTrace\": $line}" >>"$BASE/p1.json"
  blur_all
  record "P6: the floating keyboard (a pinch on it) is not drivable — gate 4 item 8"
}

# hard (LAST; HID keys allowed from here; design-p12 §8.2 step 11): `hwkb:on`; a row focused by a
# finger, a HID key typed → no soft keyboard, no bar, and the web view's height and the page's ih
# unchanged across the focus and a blur; when a docked frame with overlap > 0 shows, the shell clears
# it (`--pf-kb-cover`); Phase 3's emptied assistant item read back. The simulator's hardware keyboard
# docks nothing (Phase 3's emptied assistant item, and a plain <input> too: no keyboard notification
# at all, measured at C9), so the cover half above is `n/a` there, and so are the "no soft= line" and
# "web= unchanged" halves (recorded n/a when no line came, review R19; `ih` unchanged stays, as a
# guard) — and since C9 a SYNTHETIC docked
# bar runs it: `kb-bar` posts one through UIKit's own center (as `kb-nudge`; `KB_BAR_PT` 100 across
# the screen's bottom, too short to resize for) with a row focused by a finger — the web view still
# ends at the screen's bottom, the page's cover equals the bar's overlap with the caret line above
# it, nothing scrolled the root, and a finger pan on the TopBar moves nothing; `kb-bar-off` puts the
# cover back to 0. (WebKit's visual viewport takes the bar in — its height drops by the bar's
# overlap less the safe area — but UIKit gives the root no inset for a synthetic notification, so
# this pan is no test of the root lock: it stayed still with the lock dropped too, C9. The lock's
# test is avoid-frame's `kb-hold` step.)
g_hard() {
  local n l ih0 ih1 ih2 lines dock a bar tb x y0 from
  # The host's switch alone leaves a finger's focus a SOFT keyboard (P1, measured at C1: `hwkb:on`
  # then a tap showed the 365 pt keyboard with the trace saying hw=1); a HID key event is what puts
  # iOS into hardware-keyboard mode, and only one typed INTO a field: a lone ⇧ with nothing focused
  # left the next focus a soft keyboard (C9, a run of this group alone, where `probes` had not
  # already switched it). So: `hwkb:on`, a row focused by a finger, a HID key typed (P1's), and
  # every keyboard down again before anything is measured.
  # The priming is judged on its OWN evidence, before the blur (review R18): blur_all waits for the
  # keyboard's hide, so after it the last `kb` record is a hide in either mode and `soft_up` can never
  # be true there — a priming that missed then read as the product's FAIL below ("a [pf-kb] line with
  # soft=1"). Here: the row's editor focused, then the key; a soft keyboard still up after the key
  # (its hide waited for) is the harness's failure to switch the mode, INCONCLUSIVE. On a full run
  # `probes` has already switched it (the tap raises nothing, the key changes nothing); on a run of
  # this group alone the key's own hide clears `soft_up`.
  sk hwkb:on >/dev/null
  stage stage-bottom; dump
  tap_row p12-39
  sleep 0.8; dump
  [ "$(sj .active)" = editor ] || inconclusive "priming: the finger tap on p12-39 left no editor focused ($(sj .active))"
  n=$(jl_count)
  sk text:x >/dev/null
  if soft_up; then kb_wait "$n" hide 2 || true; fi
  record "priming (hwkb:on and a HID key typed into p12-39): the keyboard events after the key $(python3 "$H" events "$(jl)" "$n" | jq -c 'map({phase, soft})')"
  soft_up && inconclusive "the simulator would not leave soft-keyboard mode (hwkb:on and a HID key typed into a focused row: a soft keyboard is still up)"
  # Gate 4's G4-1, the simulator's stand-in for the folio attached mid-edit: the soft keyboard went
  # down because a hardware keyboard typed into the row being edited. Recorded: what GameController
  # read at that hide (the kb records' `hw`, a debug build's `uikitHw`, the traces' `gc=`), and
  # whether the page armed and how it ended (`kb-end`) — after the grace has run out.
  sleep 1
  dump
  record "G4-1, the switch to a hardware keyboard mid-edit: kb records $(python3 "$H" all-since "$(jl)" "$n" kb | jq -c 'map({phase, soft, hw, uikitHw, since})'), kb-end $(python3 "$H" all-since "$(jl)" "$n" kb-end | jq -c .), gc lines $(grep -c '\[pf-kb\] gc ' "$LOG" || true), the focus after the grace: active $(sj .active), focus $(sj .focusId)"
  blur_all
  stage stage-bottom
  dump; ih0=$(sj .ih)
  n=$(jl_count); l=$(log_count)
  tap_row p12-39
  sk text:x >/dev/null
  sleep 1.5
  settle_wait "$n" || true; dump; ih1=$(sj .ih)
  lines=$(python3 "$H" kb-lines "$LOG" "$l")
  record "hard: traces $(echo "$lines" | jq -c 'map({phase, h, overlap, docked, soft, web, hw})')"
  # Review R19: the simulator's hardware keyboard posts NO keyboard notification at all, so on the
  # simulator `lines` is empty and "no soft= line" / "web= never changed" would count nothing and
  # still print ok. With no line they are recorded n/a — kb-bar below is the simulator's no-resize
  # oracle (M12.32) — and judged only where a hardware keyboard reports (a device).
  local nlines; nlines=$(echo "$lines" | jq length)
  if [ "$nlines" = 0 ]; then
    record "a hardware keyboard: no keyboard notification at all (the simulator's hardware keyboard docks nothing) — the soft= and web= checks are n/a here; kb-bar below is the no-resize oracle"
  else
    expect "a hardware keyboard: no [pf-kb] line with soft=1" "[ \"\$(echo '$lines' | jq '[.[] | select(.soft == 1)] | length')\" = 0 ]"
  fi
  expect "a hardware keyboard: no keyboard toolbar ($(sj .bar))" "[ \"\$(sj .bar)\" = null ]"
  dock=$(echo "$lines" | jq -c '[.[] | select(.docked == 1 and .overlap > 0)] | last // empty')
  a=$(djc '.edit.native.assistant // null')
  record "Phase 3's assistant item: $a"
  expect "Phase 3's assistant item is PromptFlow's emptied one, 0 / 0 groups" "echo '$a' | jq -e '(.class | test(\"^(NSKVONotifying_)?PFEmptyAssistantItem_\")) and .leading == 0 and .trailing == 0'"
  blur_all; dump; ih2=$(sj .ih)
  [ "$nlines" = 0 ] || expect "the web view's height never changed across the hardware keyboard's notifications (web= $(echo "$lines" | jq -c '[.[].web] | unique'))" "[ \"\$(echo '$lines' | jq '[.[].web] | unique | length')\" -le 1 ]"
  # A guard, not M12.32's oracle: nothing else (WebKit, the page) changed the page's height.
  expect "a guard: ih stayed $ih0 ($ih1, $ih2) across a hardware-keyboard focus, a typed key and a blur" "[ '$ih0' = '$ih1' ] && [ '$ih1' = '$ih2' ]"
  if [ -z "$dock" ]; then
    record "the cover: n/a — no docked frame with an overlap (Phase 3's emptied assistant item left nothing docked)"
  else
    stage stage-bottom; dump
    n=$(jl_count)
    tap_row p12-39
    sleep 1.2; settle_wait "$n" || true; sleep 0.3; dump
    local ov; ov=$(echo "$dock" | jq .overlap)
    expect "a docked bar of $ov: the settle's cover equals it ($(sj .cover)), the scroller's box ends at least that far above ih, the caret inside" "jq -e --argjson o '$ov' '((.cover - \$o) | fabs) <= 1 and (.scroller.y + .scroller.h) <= (.ih - \$o + 1) and .caret != null and .caret.bottom <= .scroller.y + .scroller.h + 0.5' '$BASE/settle.json'"
    blur_all; dump
    expect "after a blur the cover is 0 ($(sj .cover))" "[ \"\$(sj .cover)\" = 0 ]"
  fi
  # The cover under a synthetic docked bar (`kb-bar`), with p12-39 focused by a finger at the outline's end.
  stage stage-bottom; dump
  tap_row p12-39
  sleep 1.2; dump
  [ "$(sj .active)" = editor ] || inconclusive "the finger tap on p12-39 left no editor focused ($(sj .active))"
  [ "$(sj .docScrollY)" = 0 ] && [ "$(sj .vvTop)" = 0 ] || inconclusive "the root was already scrolled before the bar (docScrollY $(sj .docScrollY), vvTop $(sj .vvTop))"
  l=$(log_count); n=$(jl_count)
  nf kb-bar
  bar=$(kb_line "$l" any) || inconclusive "kb-bar: no [pf-kb] trace (the bar refused: no keyboard notification before it?)"
  settle_wait "$n" || true; sleep 0.4; dump
  record "kb-bar: trace $(echo "$bar" | jq -c '{phase, h, overlap, docked, soft, web, webMaxY, kbTop, root}'); settle $(sjc '{ih, vvTop, docScrollY, cover, scroller, caret}'), the TopBar's top $(dj .p12.topbar.y)"
  expect "kb-bar: a docked bar of 100 pt, not soft, and the web view not resized (it still ends 100 below the bar's top)" "echo '$bar' | jq -e '.docked == 1 and .soft == 0 and ((.h - 100) | fabs) <= 1 and ((.overlap - 100) | fabs) <= 1 and ((.webMaxY - .kbTop - 100) | fabs) <= 1'"
  # Review R19: the page's half of the same rule on the simulator — no keyboard toolbar over a
  # docked bar that is not soft (M12.16, M12.5, M12.42's height half).
  expect "kb-bar: no keyboard toolbar over a docked bar that is not soft ($(sj .bar))" "[ \"\$(sj .bar)\" = null ]"
  expect "under the bar: the cover equals its overlap ($(sj .cover)), the outline's box ends at least that far above ih, the caret line inside the box" "jq -e '((.cover - 100) | fabs) <= 1 and (.scroller.y + .scroller.h) <= (.ih - 100 + 1) and .caret != null and .caret.top >= .scroller.y - 0.5 and .caret.bottom <= .scroller.y + .scroller.h + 0.5' '$BASE/settle.json'"
  expect "under the bar: nothing scrolled the root (docScrollY $(sj .docScrollY), vvTop $(sj .vvTop), the TopBar at $(dj .p12.topbar.y))" "[ \"\$(sj .docScrollY)\" = 0 ] && [ \"\$(sj .vvTop)\" = 0 ] && [ \"\$(dj .p12.topbar.y)\" = 0 ]"
  # avoid-frame's pan: from the TopBar's middle straight up as far as the screen allows.
  tb=$(djc '.p12.topbar')
  x=$(echo "$tb" | jq '.x + .w * 0.45'); y0=$(echo "$tb" | jq '.y + .h / 2')
  from=$(R "$x" "$y0")
  sk "fdrag:$from,${from%%,*},0.003,50,300" >/dev/null
  sleep 0.8
  dump
  record "kb-bar, after a finger pan on the TopBar: settle $(sjc '{vvh, vvTop, docScrollY}'), the TopBar's top $(dj .p12.topbar.y)"
  expect "under the bar, a finger pan on the TopBar: vvTop 0 ($(sj .vvTop)), docScrollY 0 ($(sj .docScrollY)) and the TopBar's top 0 ($(dj .p12.topbar.y))" "[ \"\$(sj .vvTop)\" = 0 ] && [ \"\$(sj .docScrollY)\" = 0 ] && [ \"\$(dj .p12.topbar.y)\" = 0 ]"
  l=$(log_count); n=$(jl_count)
  nf kb-bar-off
  kb_line "$l" hide >/dev/null || inconclusive "kb-bar-off: no hide trace"
  settle_wait "$n" || true; sleep 0.4; dump
  expect "kb-bar-off: the cover 0 ($(sj .cover)), docScrollY 0, vvTop 0, the TopBar at 0" "[ \"\$(sj .cover)\" = 0 ] && [ \"\$(sj .docScrollY)\" = 0 ] && [ \"\$(sj .vvTop)\" = 0 ] && [ \"\$(dj .p12.topbar.y)\" = 0 ]"
  blur_all
}

# ---- the run --------------------------------------------------------------------------------
# make_device — the check's OWN simulator: the shared device's type and runtime, created as
# `pf-p12-<ts>`, booted; the shared device itself is only read. Its UDID goes to $BASE/device, which
# the clean-up reads to shut it down and delete it.
make_device() {
  local type rt
  read -r type rt < <(xcrun simctl list -j devices | jq -r --arg u "$SHARED" '.devices | to_entries[] | .key as $rt | .value[] | select(.udid == $u) | "\(.deviceTypeIdentifier) \($rt)"') || true
  [ -n "${type:-}" ] && [ -n "${rt:-}" ] || return 1
  U=$(xcrun simctl create "$DEVNAME" "$type" "$rt") || return 1
  echo "$U" >"$BASE/device"
  case "$U" in 4ACFB26F*|4CE17E70*|00008*) return 1 ;; esac
  echo "device: $DEVNAME ($U) created — $type, $rt" >>"$EV/evidence.txt"
  xcrun simctl bootstatus "$U" -b >/dev/null 2>&1 || return 1
  date +%s >"$BASE/boot_t"
  # Review R25: the LIGHT appearance pinned (a fresh device's default), so a system banner reads light
  # to banner_clear's band (a dark one would read as clear). Recorded either way.
  if xcrun simctl ui "$U" appearance light >/dev/null 2>&1; then
    echo "device: appearance pinned light ($(xcrun simctl ui "$U" appearance 2>/dev/null))" >>"$EV/evidence.txt"
  else
    echo "device: the appearance could NOT be pinned light — banner_clear's band assumes a light banner" >>"$EV/evidence.txt"
  fi
}

body() {
  say "Phase 12 check — app $(basename "$APP") built from $SHA, a device of its own copied from $SHARED, store leaf $LEAF"
  say "gating: ${GATING[*]+${GATING[*]}}${BASELINE:+ — the M12.0 BASELINE: every check runs}${ONLY:+ — only: $ONLY}"
  echo "app $APP, built from $SHA; store $LEAF; gating [${GATING[*]+${GATING[*]}}]; $(date)" >>"$EV/evidence.txt"
  say "--- build the driver"
  swiftc -O "$REPO/scripts/simkeys.swift" -o "$SIMKEYS" 2>&1 | grep -v warning || true
  [ -x "$SIMKEYS" ] || fail "simkeys did not build"
  say "--- the check's own simulator device"
  local rc=0
  if ! make_device; then
    echo "INCONCLUSIVE: could not create and boot a simulator device of the shared one's type and runtime" >&3
    rc=2
  else
    say "  $DEVNAME ($U) booted"
    xcrun simctl spawn "$U" log stream --style compact \
      --predicate 'process == "PromptFlow" AND (eventMessage CONTAINS "[pf-kb" OR eventMessage CONTAINS "[pf-shell" OR eventMessage CONTAINS "[pf-input")' >>"$LOG" 2>/dev/null &
    LOGPID=$!
    xcrun simctl spawn "$U" log stream --style compact --predicate 'process == "PromptFlow"' >>"$EV/app-log-all.txt" 2>/dev/null &
    LOGALLPID=$!
    sleep 2
    run_group launch g_launch
    [ -f "$BASE/installed" ] && INSTALLED=1
    [ -f "$BASE/data" ] && { DATA=$(cat "$BASE/data"); STORE="$DATA/$LEAF"; }
    [ -f "$BASE/cal" ] && CAL=$(cat "$BASE/cal")
    if [ "$(result launch)" != pass ]; then
      say "the launch did not pass — nothing below can be judged"
      if [ "$(result launch)" = INCONCLUSIVE ]; then rc=2; else rc=1; fi
    else
      run_group soft-probe g_soft_probe
      [ -f "$BASE/soft-probe.txt" ] && echo "soft probe: $(cat "$BASE/soft-probe.txt")" >>"$EV/evidence.txt"
      if [ "$(result soft-probe)" = INCONCLUSIVE ]; then
        say "the soft probe could not get a soft keyboard on a device in soft mode — nothing below can be judged"
        rc=2
      else
        run_group avoid-frame g_avoid_frame
        run_group avoid-caret g_avoid_caret
        run_group toolbar g_toolbar
        run_group undo g_undo
        run_group select g_select
        run_group textsel g_textsel
        run_group caret g_caret
        run_group hidekey g_hidekey
        run_group return g_return
        run_group probes g_probes
        run_group hard g_hard
      fi
    fi
  fi
  rc=$(judge "$rc")
  # The probes' numbers, for the plan (design-p12 §8.3, §13).
  {
    echo "{"
    echo "\"softProbe\": \"$(cat "$BASE/soft-probe.txt" 2>/dev/null || echo none)\","
    echo "\"p1\": $(cat "$BASE/p1.json" 2>/dev/null | tr '\n' ' ' || true)$( [ -f "$BASE/p1.json" ] || echo null),"
    echo "\"p3\": $(cat "$BASE/p3.json" 2>/dev/null || echo null),"
    echo "\"p4\": {$(sed '$ s/,$//' "$BASE/p4-list" 2>/dev/null | tr '\n' ' ')},"
    echo "\"p5\": $(cat "$BASE/p5.json" 2>/dev/null || echo null),"
    echo "\"frame\": $(cat "$BASE/frame-line.json" 2>/dev/null || cat "$BASE/probe-row-line.json" 2>/dev/null || echo null)"
    echo "}"
  } >"$EV/probes.json"
  jq . "$EV/probes.json" >/dev/null 2>&1 || note "probes.json is not valid JSON (a probe did not run to its end)"
  echo
  say "--- summary"
  cat "$EV/summary.txt"
  if [ -n "$BASELINE" ]; then
    {
      echo "M12.0 — the Phase 12 check on the build before any product change ($SHA): every expect run even after one fails, avoid-frame's kb-nudge step recorded rather than judged and its kb-hold lock step not run; a record, never a verdict (its exit is never 0)."
      echo "Expected to FAIL (each a discriminating group): avoid-frame (webMaxY ≠ kbTop, vvh < ih, a root pan; its kb-nudge step is recorded, not judged), avoid-caret (the last row's caret under the keyboard), toolbar (no bar: a missing target), undo (no TopBar Undo), select (no Select item), textsel (the remote edit collapses the selection). Expected to PASS: launch, soft-probe. A group that passes here is non-discriminating: it claims no mutation, and its gate-4 item stays."
      echo
      cat "$EV/summary.txt"
      echo
      cat "$EV/checks.txt"
    } >"$EV/m12.0-judgement.txt"
  fi
  if [ -n "$SAVE_SHOTS" ] && [ "$rc" = 0 ]; then
    say "--- the shots, downscaled, into docs/mobile/phase12/"
    save_shots
  fi
  echo
  verdict "$rc"
  PASSED=1
  return "$rc"
}

# judge RC — the run's code from the gating groups' results, unless the body already decided (RC not
# 0): FAIL beats INCONCLUSIVE beats pass; a gating group `not run` is INCONCLUSIVE; the soft probe's
# INCONCLUSIVE is the run's whatever gates; a partial run (PF_P12_GROUPS) is never green.
# The soft probe's FAIL is the PRODUCT's verdict (review R21: the control input got a soft keyboard,
# so the device is in soft mode, and a finger on the row got none — a tap on a row starts no input
# session). It never gates on its own: every later group raises the row's keyboard by a finger tap
# again, so when they all pass the row's keyboard was proved after all (a slow first keyboard on a
# fresh device) and the FAIL stays a record in summary.txt. But a gating group INCONCLUSIVE after it
# is most likely that same failure (`focus_row`'s "no soft keyboard after a finger tap"), so the run
# is FAILED, not re-run: the product's verdict reaches the exit code.
judge() {
  local rc=$1 g inc=""
  if [ "$rc" = 0 ]; then
    for g in "${GATING[@]+"${GATING[@]}"}"; do
      case "$(result "$g")" in
        pass|record) ;;
        INCONCLUSIVE) inc=1; [ "$rc" = 1 ] || rc=2 ;;
        "not run") [ "$rc" = 1 ] || rc=2 ;;
        *) rc=1 ;;
      esac
    done
    if [ "$(result soft-probe)" = INCONCLUSIVE ]; then [ "$rc" = 1 ] || rc=2; fi
    if [ "$(result soft-probe)" = FAIL ] && [ -n "$inc" ]; then
      echo "FAILED: the soft probe FAILED (a finger on a row raised no soft keyboard) and a gating group went INCONCLUSIVE after it: the product's failure, not a run to repeat" >&3
      rc=1
    fi
    [ -z "$ONLY" ] || { [ "$rc" = 1 ] || rc=2; }
    # Review R20: the M12.0 baseline skips avoid-frame's lock step and textsel may not drive the
    # system's double tap, so whatever its groups say it is a record, never green.
    [ -z "$BASELINE" ] || { [ "$rc" = 1 ] || rc=2; }
  fi
  echo "$rc"
}
verdict() {
  if [ -n "$BASELINE" ]; then
    echo "PHASE 12 CHECK — the M12.0 BASELINE: a record, never a verdict (m12.0-judgement.txt; exit $1)"
    return 0
  fi
  case "$1" in
    0) echo "PHASE 12 CHECK PASSED (gating: ${GATING[*]+${GATING[*]}})" ;;
    2) echo "PHASE 12 CHECK INCONCLUSIVE — re-run it, never count it" ;;
    *) echo "PHASE 12 CHECK FAILED" ;;
  esac
}

# PF_P12_SELFTEST's body: no simulator, no app — the REAL run_group, judge, verdict and EXIT trap.
selftest() {
  local v="${SELFTEST%%:*}" arg="${SELFTEST#*:}" g rc=0
  case "$v" in
    summary)
      [ -f "$arg/gating" ] && read -r -a GATING <"$arg/gating"
      for g in "${ALL_GROUPS[@]}"; do
        if [ -f "$arg/result.$g" ]; then cp "$arg/result.$g" "$BASE/result.$g"; fi
        printf '%-12s %s%s\n' "$g" "$(result "$g")" "$(gating "$g" && echo '  (gating)')" >>"$EV/summary.txt"
      done
      [ -f "$arg/only" ] && ONLY=$(cat "$arg/only") ;;
    group)
      st_group() {
        case "$arg" in
          pass) ok "self-test: a group that passes" ;;
          fail) fail "self-test: a group's gate failed" ;;
          inconclusive) inconclusive "self-test: a group that cannot be judged" ;;
          missing) missing "self-test: a target this build does not have" ;;
          missed) inconclusive "self-test: the tap meant for a present target landed on another" ;;
          abort:*) (exit "${arg#abort:}") ;;
        esac
      }
      for g in "${GATING[@]+"${GATING[@]}"}"; do run_group "$g" st_group; done ;;
    # avoid-frame's hold (review R17): the REAL hold_resize, then the group passes (give_back_hold),
    # `fail`s, says `inconclusive` or exits <n> under `set -e` — the posts it made listed after.
    hold)
      st_hold() {
        hold_resize
        ok "self-test: the resize held"
        case "$arg" in
          pass) give_back_hold ;;
          fail) fail "self-test: a step between the hold and its release failed" ;;
          inconclusive) inconclusive "self-test: a step between the hold and its release could not be judged" ;;
          abort:*) (exit "${arg#abort:}") ;;
        esac
      }
      run_group avoid-frame st_hold
      if [ -f "$BASE/nf.log" ]; then sed 's/^nf /  self-test posted: /' "$BASE/nf.log"; fi ;;
    # launch's banner_clear (review R25): the REAL loop, booted <age> s ago, watching <window> s, each
    # look reading the next band of the list (the last one repeats) instead of a screenshot.
    banner)
      local age seq
      IFS=: read -r age BANNER_WINDOW seq <<<"$arg"
      echo $(( $(date +%s) - age )) >"$BASE/boot_t"
      IFS=, read -r -a BANNER_SEQ <<<"$seq"
      band_now() { BAND=${BANNER_SEQ[0]}; [ "${#BANNER_SEQ[@]}" -le 1 ] || BANNER_SEQ=("${BANNER_SEQ[@]:1}"); }
      st_banner() { banner_clear; ok "self-test: calibration may start"; }
      run_group launch st_banner ;;
    # The body ending early: 0 by an `exit` (no end reached), anything else as a tool failing under
    # `set -e` does.
    top) if [ "$arg" = 0 ]; then exit 0; fi; (exit "$arg") ;;
    pass)
      sleep "$arg"
      for g in "${GATING[@]+"${GATING[@]}"}"; do echo pass >"$BASE/result.$g"; done ;;
  esac
  say "--- summary"
  cat "$EV/summary.txt"
  rc=$(judge "$rc")
  echo
  verdict "$rc"
  PASSED=1
  return "$rc"
}

SHOTS_BUDGET=1500000
# The shots --save-shots keeps (design-p12 §8.2 step 12, and 05b since C9); every other shot stays
# in the evidence directory only.
SAVED_SHOTS=" 01-soft-keyboard-outline 02-kind-menu 03-toolbar-after-bold 04-selection-bar 05-text-selection 05b-selection-carried 06-topbar-undo 07-sheet-over-keyboard 08-pane-strip-closed "
save_shots() {
  local out="$REPO/docs/mobile/phase12" s total
  mkdir -p "$out"
  rm -f "$out"/[0-9][0-9]*-*.png
  while read -r s; do
    case "$SAVED_SHOTS" in *" $s "*) python3 "$H" shrink "$EV/$s.png" "$out/$s.png" ;; esac
  done <"$SHOTS_FILE"
  total=$(cat "$out"/[0-9][0-9]*-*.png 2>/dev/null | wc -c | tr -d ' ')
  [ "$total" -le "$SHOTS_BUDGET" ] || fail "the saved shots are $total bytes, over the $SHOTS_BUDGET budget — each re-save is permanent history"
  {
    echo "# Phase 12 — the soft keyboard, in the iPad simulator"
    echo
    echo "Screenshots from \`scripts/sim-phase12-check.sh --save-shots\` (the Phase 12 check), taken of a debug build of \`$SHA\` on a simulator device the check created for itself (the iPad Pro 13-inch (M5)'s type and runtime) on a throwaway demo-seeded store, at half size as 128-colour palette PNGs. The full-resolution shots, the transcript and the evidence stay in \`target/sim-phase12-check/<ts>/\`."
    echo
    while read -r s; do
      case "$s" in
        01-soft-keyboard-outline) echo "- \`01-soft-keyboard-outline.png\` — the last row being edited at the bottom of the outline, above the soft keyboard and the toolbar riding it." ;;
        02-kind-menu) echo "- \`02-kind-menu.png\` — the keyboard toolbar's Kind picker open." ;;
        03-toolbar-after-bold) echo "- \`03-toolbar-after-bold.png\` — the toolbar's Bold over a selected word." ;;
        04-selection-bar) echo "- \`04-selection-bar.png\` — a touch selection of one row and the selection bar." ;;
        05-text-selection) echo "- \`05-text-selection.png\` — a word selected by the system's double tap in the live editor, before anything else changes it: WebKit's handles and the system's edit menu (on the last row iOS draws it below the word, over the toolbar's Outdent … Underline: the B / I / U the double tap has just made live are under it; a named gate-4 item, docs/mobile/soft-keyboard.md §10)." ;;
        05b-selection-carried) echo "- \`05b-selection-carried.png\` — the same selection after a remote edit inserted two characters before it: carried, not collapsed, the handles redrawn (restoring it programmatically dismissed the edit menu)." ;;
        06-topbar-undo) echo "- \`06-topbar-undo.png\` — after the TopBar's Undo: the row's text put back, and Redo now live beside Undo." ;;
        07-sheet-over-keyboard) echo "- \`07-sheet-over-keyboard.png\` — the template sheet's body being edited above the keyboard, the toolbar in its sheet mode." ;;
        08-pane-strip-closed) echo "- \`08-pane-strip-closed.png\` — the focus pane's top strip closed while the keyboard is up." ;;
      esac
    done < <(sort "$SHOTS_FILE")
    case "$(cat "$SHOTS_FILE")" in *08-pane-strip-closed*) ;; *) echo; echo "No \`08-pane-strip-closed.png\`: the check's device launched at the regular size, where the focus pane is the sidebar dock and has no top strip (qa A5 pins the strip's close at the compact size)." ;; esac
  } >"$out/README.md"
  ok "$(ls "$out"/*.png | wc -l | tr -d ' ') shots ($total bytes) and README.md in docs/mobile/phase12/"
}

# The body runs in THIS shell, so the EXIT trap sees what it set up. Its last command is one line,
# so a save to this file mid-run never has bash read stray text (Phase 3's lesson).
exec > >(tee "$BASE/transcript.log") 2>&1
exec 3>&1
{ if [ -n "$SELFTEST" ]; then selftest; else body; fi; exit $?; }
