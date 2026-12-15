#!/bin/bash
# The Phase 11 check, UNATTENDED: fingers on the outline in the iPad SIMULATOR (design-p11 §8.2)
# — taps, holds and drags driven by simkeys' finger verbs (`fdown` / `fmove` / `fup` / `fdrag`),
# read back from the spike's F10 dump (its `touch` and `gest`), the recorder's pointer, compat and
# pointercancel records, and the throwaway demo-seeded store. Never Ryan's store, keychain, hub or
# devices; no network at all (the store is never paired).
#
#   PF_SIM_APP=<a DEBUG simulator .app built from a worktree at the commit under test> \
#     [PF_SIM_SHA=…] scripts/sim-touch-check.sh [--save-shots]
#
#   PF_SIM_UDID      the simulator (default 90246A0F-7BF0-4713-A9A5-B542E2FFD926, the iPad Pro
#                    13-inch (M5), iOS 26.5); a physical device's id is refused
#   PF_SIM_SHA       the commit the app was built from (transcript, README)
#   PF_TOUCH_GROUPS  run only these groups (space-separated; P0 and P0b always run) — a partial
#                    run's verdict is never green (exit 2), as a mutation run's shortcut
#   PF_TOUCH_BASELINE=1  the M11.0 baseline (C1's build): every check of every group runs even
#                    after one fails, so the judgement (m11.0-judgement.txt) sees all of them
#   --save-shots     also write half-size 128-colour palette PNGs of shots 01–10 and a README to
#                    docs/mobile/phase11/ (a 1.5 MB budget; over it the check fails)
#   PF_TOUCH_SELFTEST  the check's own exit logic, with no simulator, app or repo file touched (each
#                    goes through the same run_group, verdict, EXIT trap and transcript as a real run):
#                    summary:<dir> — the REAL verdict over synthetic `result.<group>` files in <dir>
#                      (a group with none is `not run`; an optional `only` file stands for
#                      PF_TOUCH_GROUPS); group:<pass|fail|inconclusive|abort:<n>> — every gating group
#                      run through run_group with a body that passes, `fail`s, says `inconclusive` or
#                      exits <n> under `set -e`; top:<n> — the body exits <n> before its end;
#                      pass:<secs> — a green run that sleeps first (a save to this file meanwhile
#                      must change nothing). src/spike/touchCheck.test.ts pins 0 / 1 / 2 with it.
#
# Exit 0 every GATING group passed; 1 a gating group FAILED (or the body did not run to its end — any
# status but 0, 1 or 2 from the body is mapped to 1, and so is a 2 a group's tool exited with rather
# than its `inconclusive`); 2 INCONCLUSIVE — the harness could not trust its finger, its calibration
# or a precondition (P0's media flags, P0b's finger, a pane that does not scroll), a gating group not
# run, or a partial run: never green, never retried inside a run; 2 too for a refusal (a rail); 143
# when a signal stops it. Each step prints `ok:`, `FAILED:` or `INCONCLUSIVE:`; a record-only group
# prints `(record)`. A variant "×5" is five presses in one launch. Non-gating groups still run and
# are judged (summary.txt); they never change the exit code.
#
# Groups, in this order (design-p11 §8.2; GATING below grew with each feature commit, and every group
# gates from C12): P0 launch (the virtual mouse removed, `(any-hover: none)` required, one reboot
# of the simulated device if not), P0b harness (a finger pan must reach the page and scroll it),
# P0c pan-threshold (record: UIKit's pan threshold T as this build sees it), two-finger (whether
# `fpinch` reaches the page, recorded; it does, so a pinch during a lift must abort it — by the
# arena's own cancel), first-tap, row-menu, reorder (still, jitter ×5, drift ×5, fast ×5 — a record
# while D11.3's lock is not built, gating once it is (review R15) —, park, a still hold, a glyph
# tap), cells (with near misses), scroll, zoom, swipe, pane (its fast ×5 gating: its lock is built),
# haptic, and folio LAST (it adds the mouse on purpose). A guard that something does NOT happen
# confirms its own touch reached the page, else INCONCLUSIVE (review R17).
#
# Rails, copied from scripts/sim-shell-check.sh (its header and code; that script is not edited):
# refuses any *ALLOW_REMOTE_SYNC (judged on grep's own status over the variables' NAMES); unsets
# every inherited SIMCTL_CHILD_*; refuses a physical device's id; refuses while Simulator.app runs,
# and never opens it; refuses an app that is not com.ryandiv.promptflow-mobile, and a release build
# (the debug-only `[pf-shell] main menu configured` line must appear); a throwaway store leaf
# pf11-<ts>.sqlite launched with PROMPTFLOW_STORE, PROMPTFLOW_SPIKE=1 and PROMPTFLOW_DEMO_SEED=1;
# the virtual mouse REMOVED at the start (`simkeys nomouse`: sim-pointer-pass.py and Phase 3's
# checks add it and it outlives their processes); a clean-up on EXIT that kills any background
# finger sequence (simkeys lifts its finger on SIGTERM), sends `freset` and `nomouse`, terminates
# and uninstalls the app and removes its scratch directory, on a failure too. FAILED lines and the
# evidence path go to the transcript on fd 3. Only a body that ran to its end exits 0.
#
# Evidence: target/sim-touch-check/<ts>/ — transcript.log, evidence.txt (the media flags and how P0
# got them, P0c's displacements and T, the per-variant pointercancel counts, the locks' rule, the
# follow-touch path, the `late` traces, what the belt ate, the contextmenu count, the folio's stray
# mouse moves, two-finger reachability), spike.jsonl, app-log.txt ([pf-shell] / [pf-touch] lines,
# read from the simulator's unified log), summary.txt (per group pass / FAIL / INCONCLUSIVE /
# record), and the full-size shots.
set -euo pipefail

# The groups that gate the verdict (design-p11 §9): each feature commit added its own, and from C12
# every group gates (pan-threshold is a record: it gates only on running to its end).
GATING=(launch harness pan-threshold two-finger first-tap row-menu reorder cells scroll zoom swipe pane haptic folio)
ALL_GROUPS=(launch harness pan-threshold two-finger first-tap row-menu reorder cells scroll zoom swipe pane haptic folio)

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BUNDLE=com.ryandiv.promptflow-mobile
U="${PF_SIM_UDID:-90246A0F-7BF0-4713-A9A5-B542E2FFD926}"
SELFTEST="${PF_TOUCH_SELFTEST:-}"
if [ -n "$SELFTEST" ]; then APP=""; else APP="${PF_SIM_APP:?set PF_SIM_APP to a debug simulator build of the commit under test}"; fi
SHA="${PF_SIM_SHA:-unknown}"
BASELINE="${PF_TOUCH_BASELINE:-}"
ONLY="${PF_TOUCH_GROUPS:-}"
SAVE_SHOTS=""
for arg in "$@"; do
  case "$arg" in
    --save-shots) SAVE_SHOTS=1 ;;
    *) printf 'sim-touch-check: unknown argument %s\n' "$arg" >&2; exit 2 ;;
  esac
done

die() { printf 'sim-touch-check: %s\n' "$*" >&2; exit 2; }

# ---- rails (judged before anything starts) ---------------------------------------------
# On grep's own status (sim-shell-check.sh's T8): under pipefail `env | grep -q … && die` could
# skip the die when env took SIGPIPE. Names only, every one read.
if grep -q 'ALLOW_REMOTE_SYNC$' < <(compgen -e); then die "an ALLOW_REMOTE_SYNC variable is set — this check reaches no hub at all"; fi
for v in $(env | sed -n 's/^\(SIMCTL_CHILD_[A-Za-z0-9_]*\)=.*/\1/p'); do unset "$v"; done
if [ -n "$SELFTEST" ]; then
  # The self-test touches no simulator, no app and no repo file, so it needs none of the rails below.
  [[ "$SELFTEST" =~ ^(summary:/.+|group:(pass|fail|inconclusive|abort:[0-9]+)|top:[0-9]+|pass:[0-9]+)$ ]] || die "PF_TOUCH_SELFTEST is summary:<absolute dir>, group:<pass|fail|inconclusive|abort:<n>>, top:<n> or pass:<seconds>"
  if [[ "$SELFTEST" == summary:* ]]; then [ -d "${SELFTEST#summary:}" ] || die "PF_TOUCH_SELFTEST=summary: names no directory"; fi
else
case "$U" in 4ACFB26F*|4CE17E70*|00008*) die "that is a physical device — the check runs only in a simulator" ;; esac
xcrun simctl list devices | grep -q "($U)" || die "no simulator $U"
if pgrep -x Simulator >/dev/null; then die "Simulator.app is running — quit it first (the check drives the simulator headlessly)"; fi
for t in jq sqlite3 swiftc python3; do command -v "$t" >/dev/null || die "this needs $t"; done
[ -z "$SAVE_SHOTS" ] || python3 -c 'from PIL import Image; Image.Quantize.MAXCOVERAGE' 2>/dev/null || die "--save-shots needs Pillow 9.1 or later (python3 -m pip install --user pillow)"
[ -d "$APP" ] || die "no app at $APP"
[ "$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$APP/Info.plist")" = "$BUNDLE" ] || die "$APP is not $BUNDLE"
fi

TS=$(date +%Y%m%d-%H%M%S)
LEAF="pf11-$TS.sqlite"
[[ "$LEAF" =~ ^[A-Za-z0-9._-]+$ ]] || die "store leaf name"
BASE=$(mktemp -d "${TMPDIR:-/tmp}/pf-touch-check.XXXXXX")
BASE=$(cd "$BASE" && pwd -P)
EV="$REPO/target/sim-touch-check/$TS"
[ -z "$SELFTEST" ] || EV="$BASE/ev"
mkdir -p "$EV"
SIMKEYS="$BASE/pf-simkeys"
# The self-test drives no finger: its driver is a no-op.
[ -z "$SELFTEST" ] || SIMKEYS=/usr/bin/true
H="$BASE/h.py"
LOGPID=""
INSTALLED=""
PASSED=""
: >"$EV/evidence.txt"
: >"$EV/summary.txt"
: >"$EV/checks.txt"

exec 3>&2

cleanup() {
  local code=$?
  set +e
  if [ "$code" = 0 ] && [ -z "${PASSED:-}" ]; then echo "FAILED: the body did not run to its end (exit 0)" >&3; code=1; fi
  # Only the body's own end gives 0 or 2, and `fail` 1: a body that stopped before its end with any
  # other status (a tool's own 2 under `set -e`, simctl's 149, a SIGTRAP's 133…) is the harness
  # aborting — never INCONCLUSIVE (Phase 3's lesson, review R19). A signal's 143 / 130 stays.
  if [ -z "${PASSED:-}" ] && [ "$code" != 1 ] && [ "$code" != 143 ] && [ "$code" != 130 ]; then
    echo "FAILED: the harness aborted (exit $code)" >&3
    code=1
  fi
  # A background finger sequence (simkeys lifts its finger on SIGTERM), then a lift anyway, and
  # the virtual mouse removed — whatever ran, nothing is left down or attached.
  if [ -f "$BASE/fg.pid" ]; then kill "$(cat "$BASE/fg.pid")" 2>/dev/null; sleep 0.3; fi
  if [ -x "$SIMKEYS" ]; then "$SIMKEYS" "$U" freset nomouse >/dev/null 2>&1; fi
  [ -n "${SELFTEST:-}" ] || xcrun simctl terminate "$U" "$BUNDLE" >/dev/null 2>&1
  [ -n "${DATA:-}" ] && [ -f "$DATA/spike.jsonl" ] && cp "$DATA/spike.jsonl" "$EV/spike.jsonl" 2>/dev/null
  [ -n "$LOGPID" ] && kill "$LOGPID" 2>/dev/null
  [ -n "$INSTALLED" ] && xcrun simctl uninstall "$U" "$BUNDLE" >/dev/null 2>&1
  echo "evidence: $EV" >&3
  sleep 0.5
  [ -f "$BASE/transcript.log" ] && cp "$BASE/transcript.log" "$EV/transcript.log"
  rm -rf "${BASE:?}"
  exit "$code"
}
trap cleanup EXIT

# ---- helpers (python for the JSON) ------------------------------------------------------
cat >"$H" <<'PY'
# -*- coding: utf-8 -*-
import json, math, sys
cmd = sys.argv[1]

def lines(path, since):
    # "\n" only: str.splitlines() also breaks at U+2028 / U+2029, which JSON.stringify leaves raw.
    try:
        with open(path, encoding="utf-8", errors="replace") as f:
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
elif cmd == "nth-since":               # nth-since PATH N TYPE K → the K-th (1-based) TYPE record after line N
    k = int(sys.argv[5])
    rs = [r for r in records(sys.argv[2], int(sys.argv[3])) if r.get("type") == sys.argv[4]]
    if len(rs) < k:
        sys.exit(1)
    print(json.dumps(rs[k - 1]))
elif cmd == "all-since":               # all-since PATH N TYPE → a JSON array
    print(json.dumps([r for r in records(sys.argv[2], int(sys.argv[3])) if r.get("type") == sys.argv[4]]))
elif cmd == "glide-end":               # glide-end PATH N DOM TX TY → did the mouse's glide since N ARRIVE at (TX, TY)?
    # The dump's pointer is the mouse with its x within 1.5 of TX (iPadOS's drift after a glide moves
    # y only), and the FIRST mouse move recorded at that final x once the glide is under way (a move
    # off that x seen first: the moves an earlier rest left after N are not the glide's) — the
    # glide's arrival: before it the x was still on its way, after it only the drift — lies within
    # 1.5 of (TX, TY). Prints the arrival and the rest place; exit 1 otherwise (no arrival seen: the
    # caller homes again).
    tx, ty = float(sys.argv[5]), float(sys.argv[6])
    p = (json.load(open(sys.argv[4], encoding="utf-8")).get("gest") or {}).get("pointer")
    if not p or p.get("type") != "mouse" or abs(p["x"] - tx) > 1.5:
        sys.exit(1)
    fx = round(p["x"])
    moving = False
    for r in records(sys.argv[2], int(sys.argv[3])):
        if r.get("type") != "pointermove" or r.get("pointerType") != "mouse":
            continue
        if r.get("x") != fx:
            moving = True
        elif moving:
            print(json.dumps({"arrived": {"x": r["x"], "y": r["y"]}, "rest": {"x": round(p["x"], 2), "y": round(p["y"], 2)}}))
            sys.exit(0 if abs(r["x"] - tx) <= 1.5 and abs(r["y"] - ty) <= 1.5 else 1)
    sys.exit(1)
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
elif cmd == "centre":                  # centre RECTJSON [DX DY] → "x y" (page px)
    r = json.loads(sys.argv[2])
    if not r:
        sys.exit(1)
    dx = float(sys.argv[3]) if len(sys.argv) > 3 else 0
    dy = float(sys.argv[4]) if len(sys.argv) > 4 else 0
    print(f"{r['x'] + r['w'] / 2 + dx} {r['y'] + r['h'] / 2 + dy}")
elif cmd == "cell-point":              # cell-point RECTJSON SIDE INSET ax bx ay by → "rx,ry" INSET px inside SIDE's edge, centred on the other axis
    r = json.loads(sys.argv[2]); side = sys.argv[3]; inset = float(sys.argv[4])
    cx, cy = r["x"] + r["w"] / 2, r["y"] + r["h"] / 2
    x, y = {"left": (r["x"] + inset, cy), "right": (r["x"] + r["w"] - inset, cy), "top": (cx, r["y"] + inset), "bottom": (cx, r["y"] + r["h"] - inset)}[side]
    print(ratio_of(x, y, *map(float, sys.argv[5:9])))
elif cmd == "press":                   # press PATH N → the first touch press after line N: its pointerdown, every later pointermove / pointercancel of that id, and the arena's traces
    rs = list(records(sys.argv[2], int(sys.argv[3])))
    down = next((r for r in rs if r.get("type") == "pointerdown" and r.get("pointerType") == "touch"), None)
    if not down:
        print(json.dumps({"down": None})); sys.exit(0)
    i = rs.index(down); pid = down.get("id")
    after = rs[i + 1:]
    cancels = [r for r in after if r.get("type") == "pointercancel" and r.get("pointerType") == "touch" and r.get("id") == pid]
    moves = [r for r in after if r.get("type") == "pointermove" and r.get("pointerType") == "touch" and r.get("id") == pid]
    claims = [r for r in after if r.get("type") == "touch" and r.get("claim") not in (None, "belt", "late", "orphan", "cancel", "tap", "scroll")]
    traces = [r for r in after if r.get("type") == "touch"]
    # A cancel AFTER the claim: the race D11.3 is about (the claim's prevention lost to a pan).
    claim_i = after.index(claims[0]) if claims else None
    post = [c for c in cancels if claim_i is not None and after.index(c) > claim_i]
    print(json.dumps({"down": down, "cancels": len(cancels), "postClaimCancels": len(post), "moves": len(moves), "claims": [c.get("claim") for c in claims], "traces": traces}))
elif cmd == "pan-d":                   # pan-d PATH N → the displacement (pt) at the first touch pointercancel of the first touch press after N, or null
    rs = list(records(sys.argv[2], int(sys.argv[3])))
    down = next((r for r in rs if r.get("type") == "pointerdown" and r.get("pointerType") == "touch"), None)
    if not down:
        print("null"); sys.exit(0)
    i = rs.index(down); pid = down.get("id")
    last = down
    for r in rs[i + 1:]:
        if r.get("type") == "pointermove" and r.get("pointerType") == "touch" and r.get("id") == pid:
            last = r
        if r.get("type") == "pointercancel" and r.get("pointerType") == "touch" and r.get("id") == pid:
            at = r if (r.get("x") or r.get("y")) else last
            print(f"{math.hypot(at['x'] - down['x'], at['y'] - down['y']):.1f}"); sys.exit(0)
        if r.get("type") == "pointerup" and r.get("id") == pid:
            break
    print("null")
elif cmd == "compat-open":             # compat-open PATH N → the un-prevented, non-phantom compat mousedown / click records after N
    print(json.dumps([r for r in records(sys.argv[2], int(sys.argv[3])) if r.get("type") == "compat" and r.get("event") in ("mousedown", "click") and not r.get("prevented") and not r.get("phantom")]))
elif cmd == "pick-run":                # pick-run DOMJSON DEPTH KIND K → a row of DEPTH/KIND followed on screen by K rows of the same depth (its siblings), not in the bottom third
    d = json.load(open(sys.argv[2])); depth = int(sys.argv[3]); kind = sys.argv[4]; k = int(sys.argv[5])
    rows = d["gest"]["rows"]; h = d["h"]
    for i, r in enumerate(rows):
        if r["depth"] != depth or r["kind"] != kind or not r["glyph"] or r["row"]["y"] < 60 or r["row"]["y"] > h * 0.6:
            continue
        nxt = rows[i + 1:i + 1 + k]
        if len(nxt) == k and all(n["depth"] == depth and n["glyph"] for n in nxt):
            print(json.dumps({"row": r, "next": nxt})); sys.exit(0)
    sys.exit(1)
elif cmd == "row":                     # row DOMJSON ID → that row of gest.rows
    d = json.load(open(sys.argv[2]))
    r = next((r for r in d["gest"]["rows"] if r["id"] == sys.argv[3]), None)
    if not r:
        sys.exit(1)
    print(json.dumps(r))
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
inconclusive() {
  echo "INCONCLUSIVE: ${GROUP:+$GROUP: }$*" >&3
  echo "INCONCLUSIVE ${GROUP:-?}: $*" >>"$EV/checks.txt"
  # The marker run_group reads: only THIS says INCONCLUSIVE — a tool's own exit 2 under `set -e`
  # (jq's usage error, a refusing pass) is a FAIL (review R19).
  : >"$BASE/group-inconclusive"
  exit 2
}
# expect LABEL CONDITION — a gate. It fails the group; under PF_TOUCH_BASELINE (M11.0) it records
# the failure and the group goes on, so the judgement sees every check.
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
jl() { echo "$DATA/spike.jsonl"; }
jl_count() { python3 "$H" count "$(jl)"; }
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
    if eval "$*" >/dev/null 2>&1; then return 0; fi
    [ "$(date +%s)" -gt "$end" ] && fail "$label (not within ${secs} s)"
    sleep 0.5
  done
}
until_ok_quiet() {
  local secs=$1; shift
  local end=$(( $(date +%s) + secs ))
  while [ "$(date +%s)" -le "$end" ]; do
    if eval "$*" >/dev/null 2>&1; then return 0; fi
    sleep 0.4
  done
  return 1
}

# dump — F10, then the page's `dom` record into $BASE/dom.json (F10 again every 2 s: right after a
# launch the key can arrive before the harness has its handler).
dump() {
  local n i; n=$(jl_count)
  for i in $(seq 0 99); do
    [ $((i % 8)) = 0 ] && sk f10 >/dev/null
    sleep 0.25
    if python3 "$H" last-since "$(jl)" "$n" dom >"$BASE/dom.json" 2>/dev/null; then return 0; fi
  done
  fail "the page answered no F10 dump"
}
dj() { jq -r "$1" "$BASE/dom.json"; }
djc() { jq -c "$1" "$BASE/dom.json"; }
dump_until() {
  local secs=$1 label=$2 expr=$3 end
  end=$(( $(date +%s) + secs ))
  while true; do
    dump
    if jq -e "$expr" "$BASE/dom.json" >/dev/null 2>&1; then return 0; fi
    [ "$(date +%s)" -ge "$end" ] && fail "$label (not within ${secs} s; the page: $(jq -c '.touch | {focusId, drill, menu, live, animating, outlineScrollTop}' "$BASE/dom.json"))"
    sleep 0.4
  done
}
# R X Y — a page point as simkeys' screen ratios.
R() { python3 "$H" point "$1" "$2" $CAL; }
# C RECTJSON [DX DY] — a rect's centre (page px), "x y".
C() { python3 "$H" centre "$@"; }

# calibrate — three taps where a tap does nothing harmful (the TopBar's bare middle twice, then the
# outline's trailing edge low down, which at most focuses a row — F11 drops it), read back as
# pointerdowns: the screen-ratio → page-px map per axis.
calibrate() {
  local n p1 p2 p3
  n=$(jl_count); sk "tap:0.30,0.04" >/dev/null; sleep 1
  p1=$(python3 "$H" first-since "$(jl)" "$n" pointerdown) || inconclusive "calibration tap 1 never reached the page"
  n=$(jl_count); sk "tap:0.70,0.04" >/dev/null; sleep 1
  p2=$(python3 "$H" first-since "$(jl)" "$n" pointerdown) || inconclusive "calibration tap 2 never reached the page"
  n=$(jl_count); sk "tap:0.97,0.80" >/dev/null; sleep 1
  p3=$(python3 "$H" first-since "$(jl)" "$n" pointerdown) || inconclusive "calibration tap 3 never reached the page"
  CAL=$(python3 "$H" calibrate 0.30 0.04 "$p1" 0.70 0.04 "$p2" 0.97 0.80 "$p3")
  sk f11 escape >/dev/null
  ok "taps calibrated (page px = a·ratio + b: $CAL)"
}

# fg STEPS… — a simkeys finger sequence in the BACKGROUND (its pid kept for the clean-up); fg_wait
# waits for it. A mid-gesture shot is taken when the sequence's F10 record ARRIVES (`dom_nth`),
# never on a wall-clock guess.
fg() {
  "$SIMKEYS" "$U" "$@" >/dev/null 2>"$BASE/fg.err" &
  FGPID=$!
  echo "$FGPID" >"$BASE/fg.pid"
}
fg_wait() {
  local rc=0
  wait "$FGPID" || rc=$?
  rm -f "$BASE/fg.pid"
  [ "$rc" = 0 ] || inconclusive "the finger sequence exited $rc ($(head -c 300 "$BASE/fg.err"))"
}
# dom_nth N K OUT [SHOT] — wait (up to 8 s) for the K-th `dom` record after line N, into OUT; shoot SHOT then.
dom_nth() {
  local n=$1 k=$2 out=$3 name=${4:-} i
  for i in $(seq 1 80); do
    if python3 "$H" nth-since "$(jl)" "$n" dom "$k" >"$out" 2>/dev/null; then
      [ -n "$name" ] && shot "$name"
      return 0
    fi
    sleep 0.1
  done
  fail "the finger sequence's F10 number $k never arrived"
}
# settle — after any pan: until two dumps 300 ms apart agree on the outline's and the pane's
# scroll, then the rows re-read (every tap after a pan aims from the re-read rects).
settle() {
  local a b i
  for i in $(seq 1 20); do
    dump; a=$(jq -c '[.touch.outlineScrollTop, .touch.paneScrollTop]' "$BASE/dom.json")
    sleep 0.3
    dump; b=$(jq -c '[.touch.outlineScrollTop, .touch.paneScrollTop]' "$BASE/dom.json")
    [ "$a" = "$b" ] && return 0
  done
  inconclusive "the outline never came to rest ($a → $b)"
}
press_of() { python3 "$H" press "$(jl)" "$1"; }
# The store: a node's parent and its previous sibling.
parent_of() { sq "select coalesce(parent, '') from nodes where id = '$1'"; }
prev_of() { sq "select coalesce((select s.id from nodes s, nodes n where n.id = '$1' and s.parent is n.parent and s.position < n.position order by s.position desc limit 1), '')"; }
node_count() { sq 'select count(*) from nodes'; }
# relaunch — the same store, the app started again (the window state survives in LocalStorage,
# the back stack does not).
relaunch() {
  local n; n=$(jl_count)
  xcrun simctl terminate "$U" "$BUNDLE" >/dev/null 2>&1 || true
  sleep 1
  SIMCTL_CHILD_PROMPTFLOW_STORE="$LEAF" SIMCTL_CHILD_PROMPTFLOW_SPIKE=1 \
    xcrun simctl launch "$U" "$BUNDLE" >/dev/null
  until_ok 60 "the relaunch logs a spike session" "python3 '$H' first-since '$(jl)' $n session"
  sleep 2
  sk f9 >/dev/null
  dump_until 20 "the outline on screen after the relaunch" '(.gest.rows | length) > 10'
}
# tap_home — the TopBar's Home (⌂, shown only while drilled): the third of the left group, two
# button pitches (26 + 4) right of Back, whose rect the dump's `targets` has.
tap_home() {
  local x y
  read -r x y < <(jq -r '.targets[".topbar-left .bar-btn[title=\"Back\"]"] | "\(.x + .w / 2 + 2 * (.w + 4)) \(.y + .h / 2)"' "$BASE/dom.json")
  sk "tap:$(R "$x" "$y")" sleep:700 >/dev/null
  dump
}
# home [fresh] — the top of the outline: nothing drilled, nothing focused, no menu, scrolled to
# the top. With `fresh` (every group's start), or when the outline is scrolled, the app is
# relaunched on the same store — a fresh page: no menu, no slow motion, scrollTop 0 (the window
# state, drill included, survives in LocalStorage; the back stack does not, so a drill left after
# a relaunch goes through the TopBar's Home).
home() {
  sk escape f11 >/dev/null
  local i
  for i in 1 2 3 4; do
    dump
    [ "$(dj .touch.drill)" = null ] && break
    sk cmd+[ sleep:500 >/dev/null
  done
  if [ "${1:-}" = fresh ] || [ "$(dj .touch.outlineScrollTop)" != 0 ]; then relaunch; fi
  [ "$(dj .touch.drill)" = null ] || tap_home
  [ "$(dj .touch.drill)" = null ] || fail "could not get back to the top of the outline (drill $(dj .touch.drill))"
  [ "$(dj .touch.outlineScrollTop)" = 0 ] || fail "the outline is not at its top after a relaunch ($(dj .touch.outlineScrollTop))"
}

# ---- the groups -----------------------------------------------------------------------------
GROUP=""
result() { cat "$BASE/result.$1" 2>/dev/null || echo "not run"; }
gating() { local g; for g in "${GATING[@]}"; do [ "$g" = "$1" ] && return 0; done; return 1; }
selected() {
  [ -z "$ONLY" ] && return 0
  case "$1" in launch|harness) return 0 ;; esac
  case " $ONLY " in *" $1 "*) return 0 ;; esac
  return 1
}
# run_group NAME FN [record] — the group in a subshell: `fail` ends it FAILED, `inconclusive`
# INCONCLUSIVE; a record-only group's verdict is `record`.
run_group() {
  local name=$1 fn=$2 kind=${3:-} rc=0 v
  selected "$name" || { echo "not run" >"$BASE/result.$name"; return 0; }
  say "--- $name$(gating "$name" && echo ' (gating)')$([ "$kind" = record ] && echo ' (record)')"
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
    0) v=$([ "$kind" = record ] && echo record || echo pass) ;;
    2) v=INCONCLUSIVE ;;
    *) v=FAIL ;;
  esac
  echo "$v" >"$BASE/result.$name"
  printf '%-14s %s%s\n' "$name" "$v" "$(gating "$name" && echo '  (gating)')" >>"$EV/summary.txt"
  # Whatever a group left behind: no finger down, no menu, nothing focused.
  if [ -f "$BASE/fg.pid" ]; then kill "$(cat "$BASE/fg.pid")" 2>/dev/null; rm -f "$BASE/fg.pid"; fi
  sk freset escape f11 >/dev/null 2>&1 || true
  [ -n "$SELFTEST" ] || sleep 0.4
}

# P0 — launch. The virtual mouse removed; install, launch, the session record, ≥ 10 rows, a DEBUG
# build, the calibration; and a finger-only iPad's media flags — `(any-hover: none)` (and, once
# finger mode exists, `touch.finger`), else the simulated device rebooted ONCE, then INCONCLUSIVE.
g_launch() {
  sk nomouse >/dev/null
  xcrun simctl bootstatus "$U" -b >/dev/null
  xcrun simctl terminate "$U" "$BUNDLE" >/dev/null 2>&1 || true
  xcrun simctl uninstall "$U" "$BUNDLE" >/dev/null 2>&1 || true
  xcrun simctl install "$U" "$APP"
  : >"$BASE/installed"
  container
  echo "$DATA" >"$BASE/data"
  SIMCTL_CHILD_PROMPTFLOW_STORE="$LEAF" SIMCTL_CHILD_PROMPTFLOW_DEMO_SEED=1 SIMCTL_CHILD_PROMPTFLOW_SPIKE=1 \
    xcrun simctl launch --terminate-running-process "$U" "$BUNDLE" >/dev/null
  until_ok 60 "the spike harness logs its session" "python3 '$H' first-since '$(jl)' 0 session"
  until_ok 30 "a DEBUG build: the [pf-shell] main menu configured line" "grep -q '\[pf-shell\] main menu configured' '$EV/app-log.txt'"
  until_ok 60 "the store holds the demo seed" "[ \"\$(sq 'select count(*) from nodes')\" -gt 10000 ]"
  sk f9 >/dev/null
  dump_until 30 "the outline on screen" '(.gest.rows | length) > 10'
  local how="as launched"
  if [ "$(dj .touch.media.anyHoverNone)" != true ] || { [ "$(dj .touch.finger)" != null ] && [ "$(dj .touch.finger)" != true ]; }; then
    note "P0: the media flags at launch were $(djc .touch.media) (finger $(dj .touch.finger)) — rebooting the simulated device once"
    xcrun simctl terminate "$U" "$BUNDLE" >/dev/null 2>&1 || true
    xcrun simctl shutdown "$U" >/dev/null 2>&1 || true
    xcrun simctl boot "$U" >/dev/null 2>&1 || true
    xcrun simctl bootstatus "$U" -b >/dev/null
    sk nomouse >/dev/null
    relaunch
    how="after one reboot of the simulated device"
    [ "$(dj .touch.media.anyHoverNone)" = true ] || inconclusive "still no (any-hover: none) after a reboot: $(djc .touch.media)"
    [ "$(dj .touch.finger)" = null ] || [ "$(dj .touch.finger)" = true ] || inconclusive "finger mode not seeded after a reboot (touch.finger $(dj .touch.finger))"
  fi
  note "P0: media $(djc .touch.media), vvScale $(dj .touch.vvScale), finger $(dj .touch.finger), slop $(dj .touch.slop) — $how"
  calibrate
  echo "$CAL" >"$BASE/cal"
  shot 00-launch
  ok "launched: $(dj '.gest.rows | length') rows on screen, a debug build, (any-hover: none) $how"
}

# P0b — the harness: a finger PAN from the outline at (0.6, 0.75) to (0.6, 0.45) must reach the page
# (its touch pointerdown, then touch pointermoves or a touch pointercancel) and scroll it. Else the
# finger verbs do not reach the page and nothing below can be judged: INCONCLUSIVE.
g_harness() {
  dump; local top0; top0=$(dj .touch.outlineScrollTop)
  local n; n=$(jl_count)
  sk fdrag:0.6,0.75,0.6,0.45,0,300,150 sleep:600 >/dev/null || inconclusive "simkeys' fdrag failed"
  local p; p=$(press_of "$n")
  [ "$(printf '%s' "$p" | jq -r '.down != null')" = true ] || inconclusive "the finger's pointerdown never reached the page"
  [ "$(printf '%s' "$p" | jq -r '.moves > 0 or .cancels > 0')" = true ] || inconclusive "the finger's moves never reached the page ($p)"
  settle
  [ "$(dj .touch.outlineScrollTop)" != "$top0" ] || inconclusive "the pan did not scroll the outline ($top0)"
  note "P0b: a finger pan: $(printf '%s' "$p" | jq -c '{moves, cancels}'), outline scrollTop $top0 → $(dj .touch.outlineScrollTop)"
  ok "a finger pan reached the page and scrolled the outline ($top0 → $(dj .touch.outlineScrollTop))"
}

# P0c — UIKit's pan threshold as this build sees it (record; C2 sets SLOP_PX = clamp(T − 4, 6, 10)
# from it, D11.21): a finger moved 1 pt every 50 ms, straight down from the outline's middle, and
# rightward from the edge zone (left + 8) with +1 pt of y every 4 pt; three runs each, a settle
# between; the displacement at the touch pointercancel (from the last recorded touch move); T is
# the minimum, `none` if no run was cancelled within 30 pt.
g_pan_threshold() {
  dump
  local ox oy ow oh; read -r ox oy ow oh < <(jq -r '.shell.outlineRect | "\(.x) \(.y) \(.w) \(.h)"' "$BASE/dom.json")
  local all=() run axis x0 y0 steps i x y n d
  for axis in down right; do
    for run in 1 2 3; do
      if [ "$axis" = down ]; then x0=$((ox + ow / 2)); y0=$((oy + oh / 2)); else x0=$((ox + 8)); y0=$((oy + oh / 2)); fi
      steps=("fdown:$(R "$x0" "$y0")" "sleep:60")
      for i in $(seq 1 30); do
        if [ "$axis" = down ]; then x=$x0; y=$((y0 + i)); else x=$((x0 + i)); y=$((y0 + i / 4)); fi
        steps+=("fmove:$(R "$x" "$y"),8" "sleep:42")
      done
      steps+=("sleep:150" "fup")
      n=$(jl_count)
      sk "${steps[@]}" >/dev/null || inconclusive "simkeys' finger failed in P0c"
      sleep 0.4
      d=$(python3 "$H" pan-d "$(jl)" "$n")
      all+=("$d")
      record "P0c $axis run $run: the pan took the finger at $d pt"
      settle
    done
  done
  T=$(printf '%s\n' "${all[@]}" | grep -v null | sort -n | head -1)
  T=${T:-none}
  echo "$T" >"$EV/pan-threshold.txt"
  record "P0c: T = $T (the minimum of: ${all[*]})"
}

# two-finger — whether `fpinch` reaches the page at all: a second pointerdown with another
# pointerId, and a gesturestart (recorded). Both do, so the group gates on what design-p11 §8.2
# then asks (C12): a glyph lifted, then the two-finger pinch — the lift aborted (the arena's cancel,
# no ghost or live lift once the pinch is over) and the store unchanged at the first finger's up.
# `fpinch` is a real 2× pinch-out (its contacts start apart, review R14: both down at one point its
# scale was 0/0, NaN, and the page's font NaN until a ⌘0 here repaired it unnoticed), so the text
# size after either pinch must be a NUMBER — else INCONCLUSIVE, the harness's pinch untrusted —
# and ⌘0 only puts back a real change.
font_after_pinch() { # font_after_pinch WHAT F0 — judge the dump's font after a pinch, and put a real change back
  local f; f=$(dj .touch.fontSize)
  [[ "$f" =~ ^[0-9]+(\.[0-9]+)?$ ]] || inconclusive "$1: the text size came back non-numeric ($2 → $f) — the pinch's scale was not finite"
  if [ "$f" != "$2" ]; then sk escape cmd+0 sleep:400 >/dev/null; dump; [ "$(dj .touch.fontSize)" = "$2" ] || inconclusive "$1: ⌘0 did not put the text size back ($f → $(dj .touch.fontSize), want $2)"; fi
}
g_two_finger() {
  dump
  local ox oy ow oh; read -r ox oy ow oh < <(jq -r '.shell.outlineRect | "\(.x) \(.y) \(.w) \(.h)"' "$BASE/dom.json")
  local f0; f0=$(dj .touch.fontSize)
  local n; n=$(jl_count)
  if ! sk "fpinch:$(R $((ox + ow / 2 - 80)) $((oy + oh / 2 - 80))),$(R $((ox + ow / 2 + 80)) $((oy + oh / 2 + 80))),400" sleep:500 >/dev/null 2>"$BASE/pinch.err"; then
    inconclusive "fpinch: simkeys could not send it ($(head -c 200 "$BASE/pinch.err"))"
  fi
  local ids gs scales; ids=$(python3 "$H" all-since "$(jl)" "$n" pointerdown | jq '[.[] | select(.pointerType == "touch") | .id] | unique | length')
  gs=$(python3 "$H" all-since "$(jl)" "$n" gesturestart | jq length)
  scales=$(python3 "$H" all-since "$(jl)" "$n" gesturechange | jq -c '[.[].scale]')
  dump
  record "fpinch: $ids distinct touch pointerIds, $gs gesturestart, gesturechange scales $scales, font $f0 → $(dj .touch.fontSize)"
  font_after_pinch "fpinch" "$f0"
  settle
  [ "$ids" -ge 2 ] && [ "$gs" -ge 1 ] || inconclusive "two fingers did not both reach the page — the lift-abort gate cannot be judged here (gate 4 takes it)"
  # A lift, then the pinch: the arena must abort the live lift (a second finger's pointerdown or the
  # gesturestart), and the first finger's later up must commit nothing.
  home fresh; settle
  local pick row id prev0 gx gy cx cy
  pick=$(python3 "$H" pick-run "$BASE/dom.json" 2 checkbox 4) || inconclusive "no run of five notes on screen"
  row=$(printf '%s' "$pick" | jq -c .row); id=$(printf '%s' "$row" | jq -r .id)
  # The store's oracle is the row's PLACE (parent and previous sibling), not its previous sibling
  # alone: a drop that nests it as a first child also reads prev '' (review R16).
  prev0="$(parent_of "$id")/$(prev_of "$id")"
  read -r gx gy < <(C "$(printf '%s' "$row" | jq -c .glyph)")
  cx=$((ox + ow / 2)); cy=$((oy + oh / 2))
  n=$(jl_count)
  sk "fdown:$(R "$gx" "$gy")" sleep:700 f10 sleep:400 "fmove:$(R "$gx" "$(echo "$gy + 75" | bc)"),300" sleep:200 \
    "fpinch:$(R $((cx - 80)) $((cy - 80))),$(R $((cx + 80)) $((cy + 80))),400" sleep:400 f10 sleep:400 fup sleep:600 >/dev/null 2>"$BASE/pinch2.err" \
    || inconclusive "the lift-then-pinch sequence failed ($(head -c 200 "$BASE/pinch2.err"))"
  dom_nth "$n" 1 "$BASE/pinch-lift.json"
  dom_nth "$n" 2 "$BASE/pinch-after.json"
  local cancels lid; cancels=$(python3 "$H" all-since "$(jl)" "$n" touch | jq -c '[.[] | select(.claim == "cancel" or .claim == "orphan") | .reason // .claim]')
  lid=$(jq -r '.touch.live.pointerId // "none"' "$BASE/pinch-lift.json")
  dump
  record "two-finger lift: mid-lift $(jq -c '{live: .touch.live, ghost: (.touch.ghost != null)}' "$BASE/pinch-lift.json"); after the pinch $(jq -c '{live: .touch.live, ghost: (.touch.ghost != null)}' "$BASE/pinch-after.json"); the arena's cancels $cancels (the lift's pointer $lid); $id at $(parent_of "$id")/$(prev_of "$id") (was $prev0); font $f0 → $(dj .touch.fontSize)"
  font_after_pinch "the lift-then-pinch" "$f0"
  expect "two-finger: the glyph was lifted before the pinch" "jq -e '.touch.live.name == \"lift\" and .touch.ghost != null' '$BASE/pinch-lift.json'"
  expect "two-finger: the pinch aborted the lift — no ghost and no live lift once it was over" "jq -e '.touch.ghost == null and (.touch.live == null or .touch.live.name != \"lift\")' '$BASE/pinch-after.json'"
  # The ARENA did it (review R16): a cancel of the lift's own pointer for the pinch or the second
  # finger — not just any end, which iOS cancelling the touches itself would also give.
  expect "two-finger: …by the arena's own cancel of the lift's pointer ($lid): pinch or second-pointer" "python3 '$H' all-since '$(jl)' '$n' touch | jq -e --arg id '$lid' 'any(.[]; (.id | tostring) == \$id and .claim == \"cancel\" and (.reason == \"pinch\" or .reason == \"second-pointer\"))'"
  expect "two-finger: …and the first finger's up committed nothing (the row's parent and previous sibling unchanged)" "[ \"\$(parent_of '$id')/\$(prev_of '$id')\" = '$prev0' ]"
  settle
}

# first-tap — the content-change observer must not take a finger's FIRST tap for a hover: one tap
# on an unfocused row's text focuses it (one compat mousedown), and one tap on its ⋯ (now shown,
# the focused row's reveal) opens the menu. Gate 4's G4-3 (on the iPad every such tap on + or zoom
# did nothing): the focused row's chevron, +, zoom and ⋯ sit a finger pitch (44 pt) apart, centre
# to centre; ONE tap on its + while it is edited adds a row whose editor then holds the caret; ONE
# tap on that new (empty) row's zoom leaves the edit and prunes it, as the Mac's does, and ONE tap
# on the first row's zoom, edited again, drills into it. This group's keys (the menu's Escape) put the simulator
# in hardware-keyboard mode, so its + steps say nothing about the SOFT keyboard: the Phase 12
# check's `hidekey` group taps the edited row's + with the soft keyboard up (the review of G4-3 (a)).
g_first_tap() {
  home fresh; settle
  local row id n; row=$(python3 "$H" pick-run "$BASE/dom.json" 2 checkbox 1 | jq -c .row) || inconclusive "no note row on screen"
  id=$(printf '%s' "$row" | jq -r .id)
  read -r x y < <(C "$(printf '%s' "$row" | jq -c .text)")
  n=$(jl_count)
  sk "tap:$(R "$x" "$y")" sleep:700 >/dev/null
  dump
  local downs; downs=$(python3 "$H" all-since "$(jl)" "$n" compat | jq '[.[] | select(.event == "mousedown" and (.phantom | not))] | length')
  note "first-tap: the text tap gave $downs compat mousedown; focus $(dj .touch.focusId)"
  expect "one tap on an unfocused row's text focuses it" "[ \"\$(dj .touch.focusId)\" = '$id' ]"
  expect "…with exactly one non-phantom compat mousedown" "[ '$downs' = 1 ]"
  shot 01-focused-row-controls
  local m; m=$(jq -c --arg id "$id" '[.shell.rowMenus[] | select(.id == $id)][0]' "$BASE/dom.json")
  [ "$m" != null ] || inconclusive "the focused row has no ⋯ on screen"
  read -r x y < <(C "$m")
  sk "tap:$(R "$x" "$y")" sleep:800 >/dev/null
  dump
  shot 02-row-menu-first-tap
  expect "ONE tap on the focused row's ⋯ opens its menu" "[ \"\$(dj .shell.menu.open)\" = true ]"
  sk escape >/dev/null
  dump
  # The menu's Escape may hand focus back to its trigger: one more tap on the row's text puts the
  # caret back in it (the first-tap gate above has already passed).
  if [ "$(dj .shell.editorNode)" != "$id" ]; then
    local tx ty; read -r tx ty < <(C "$(printf '%s' "$row" | jq -c .text)")
    sk "tap:$(R "$tx" "$ty")" sleep:700 >/dev/null
    dump
  fi
  [ "$(dj .shell.editorNode)" = "$id" ] || inconclusive "the row's editor is not back after its menu (focus $(dj .touch.focusId), editor $(dj .shell.editorNode))"
  local rc; rc=$(jq -c --arg id "$id" '[.touch.rowControls[] | select(.id == $id)][0]' "$BASE/dom.json")
  [ "$rc" != null ] && [ "$(printf '%s' "$rc" | jq -r '.add != null and .zoom != null and .menu != null')" = true ] || inconclusive "the focused row's actions are not on screen ($rc)"
  note "first-tap: the focused row's controls $(printf '%s' "$rc" | jq -c '{chevron, add, zoom, menu}')"
  # Rects are whole px (the dump rounds), so a centre is good to 1 pt.
  expect "the focused row's chevron, +, zoom and ⋯ sit at least 44 pt apart, centre to centre (gate 4's G4-3)" "printf '%s' '$rc' | jq -e '[(.chevron, .add, .zoom, .menu) | select(. != null) | .x + .w / 2] as \$c | (\$c | length) >= 3 and all(range(1; \$c | length); \$c[.] - \$c[. - 1] >= 43)'"
  local c0; c0=$(node_count)
  read -r x y < <(C "$(printf '%s' "$rc" | jq -c .add)")
  sk "tap:$(R "$x" "$y")" sleep:900 >/dev/null
  dump
  local nid; nid=$(dj .touch.focusId)
  note "first-tap: the + tap: $c0 → $(node_count) nodes, focus $nid, editor $(dj .shell.editorNode)"
  expect "ONE tap on the focused row's + while it is edited adds a row (gate 4's G4-3)" "[ \"\$(node_count)\" = '$((c0 + 1))' ]"
  expect "…and the new row's editor holds the caret (focused, its editor the active element)" "[ '$nid' != '$id' ] && [ '$nid' != null ] && [ \"\$(dj .shell.editorNode)\" = '$nid' ] && [ \"\$(sq \"select count(*) from nodes where id = '$nid'\")\" = 1 ]"
  shot 02b-add-first-tap
  rc=$(jq -c --arg id "$nid" '[.touch.rowControls[] | select(.id == $id)][0]' "$BASE/dom.json")
  [ "$rc" != null ] && [ "$(printf '%s' "$rc" | jq -r '.zoom != null')" = true ] || inconclusive "the new row's zoom is not on screen"
  # The new row is EMPTY: its zoom does as the Mac's does (whose mousedown blur prunes the row
  # before the click) — the edit left, the row pruned, nothing drilled (`zoomFromRow`, the review
  # of G4-3 (a): drilled, the empty row was the drill root and was never pruned).
  read -r x y < <(C "$(printf '%s' "$rc" | jq -c .zoom)")
  sk "tap:$(R "$x" "$y")" sleep:900 >/dev/null
  dump
  note "first-tap: the empty new row's zoom: drill $(dj .touch.drill), focus $(dj .touch.focusId), the row in the store $(sq "select count(*) from nodes where id = '$nid'")"
  expect "ONE tap on the EMPTY new row's zoom while it is edited leaves the edit and prunes the row, drilling nothing — as the Mac's zoom does" "[ \"\$(dj .touch.drill)\" = null ] && [ \"\$(dj .touch.focusId)\" = null ] && [ \"\$(sq \"select count(*) from nodes where id = '$nid'\")\" = 0 ]"
  # …and the row with text, edited again: ONE tap on its zoom drills into it.
  local tx ty; read -r tx ty < <(C "$(printf '%s' "$row" | jq -c .text)")
  sk "tap:$(R "$tx" "$ty")" sleep:700 >/dev/null
  dump
  [ "$(dj .shell.editorNode)" = "$id" ] || inconclusive "the row's editor is not back after a tap on its text (focus $(dj .touch.focusId), editor $(dj .shell.editorNode))"
  rc=$(jq -c --arg id "$id" '[.touch.rowControls[] | select(.id == $id)][0]' "$BASE/dom.json")
  [ "$rc" != null ] && [ "$(printf '%s' "$rc" | jq -r '.zoom != null')" = true ] || inconclusive "the edited row's zoom is not on screen"
  read -r x y < <(C "$(printf '%s' "$rc" | jq -c .zoom)")
  sk "tap:$(R "$x" "$y")" sleep:900 >/dev/null
  dump
  expect "ONE tap on the edited row's zoom drills into it (gate 4's G4-3)" "[ \"\$(dj .touch.drill)\" = '$id' ]"
  home
}

# row-menu — a 700 ms hold on an unfocused row's text opens the row's menu at the press point,
# with nothing focused first (iOS's text gestures are then not confined to an editor); no word is
# selected; no UN-prevented compat mousedown / click reaches the page; the menu stays open after
# the lift. Inside the LIVE editor a hold opens no in-app menu (the system's).
g_row_menu() {
  home fresh; settle
  local row id x y n
  row=$(python3 "$H" pick-run "$BASE/dom.json" 2 checkbox 3 | jq -c '.next[2]') || inconclusive "no note row on screen"
  id=$(printf '%s' "$row" | jq -r .id)
  read -r x y < <(C "$(printf '%s' "$row" | jq -c .text)")
  local f0; f0=$(dj .touch.focusId)
  n=$(jl_count)
  sk "hold:$(R "$x" "$y"),700" >/dev/null
  dump
  local opened; opened=$(dj .shell.menu.open)
  cp "$BASE/dom.json" "$BASE/menu-open.json"
  sleep 0.6
  dump
  shot 03-long-press-menu
  local open_compat td belt ctx nopen
  open_compat=$(python3 "$H" compat-open "$(jl)" "$n"); nopen=$(printf '%s' "$open_compat" | jq length)
  td=$(python3 "$H" all-since "$(jl)" "$n" touchend-done | jq -c '[.[].prevented]')
  belt=$(python3 "$H" all-since "$(jl)" "$n" touch | jq -c '[.[] | select(.claim == "belt") | .event]')
  ctx=$(python3 "$H" all-since "$(jl)" "$n" contextmenu | jq length)
  note "row-menu: the hold: menu $(dj .shell.menu.open) (within 1 s: $opened), selection $(djc .touch.selection), focus $f0 → $(dj .touch.focusId), un-prevented compat $(printf '%s' "$open_compat" | jq -c '[.[].event]'), touchend prevented $td, the belt ate $belt, contextmenu ×$ctx"
  expect "a 700 ms hold on a row's text opens its menu within 1 s" "[ '$opened' = true ]"
  expect "…which is still open 600 ms after the lift" "[ \"\$(dj .shell.menu.open)\" = true ]"
  expect "…no word was selected" "[ \"\$(dj .touch.selection.len)\" = 0 ]"
  expect "…no un-prevented compat mousedown or click reached the page" "[ '$nopen' = 0 ]"
  expect "…nothing was focused by it" "[ \"\$(dj .touch.focusId)\" = '$f0' ]"
  expect "…its anchor within 4 px of the hold point" "jq -e --argjson x $x --argjson y $y '.touch.menu.anchor != null and ((.touch.menu.anchor.x - \$x) | fabs) <= 4 and ((.touch.menu.anchor.y - \$y) | fabs) <= 4' '$BASE/menu-open.json'"
  sk escape >/dev/null
  sleep 0.4
  sk f12 >/dev/null
  dump_until 5 "F12 focuses a row" '.touch.focusId != null'
  local ed; ed=$(jq -c --arg id "$(dj .touch.focusId)" '[.gest.rows[] | select(.id == $id)][0].text' "$BASE/dom.json")
  read -r x y < <(C "$ed")
  n=$(jl_count)
  sk "hold:$(R "$x" "$y"),700" sleep:600 >/dev/null
  dump
  shot 09-editor-long-press
  # A guard that nothing happens must know its touch reached the page (review R17).
  [ "$(press_of "$n" | jq -r '.down != null')" = true ] || inconclusive "the hold inside the live editor never reached the page"
  expect "a hold inside the LIVE editor opens no in-app menu" "[ \"\$(dj .shell.menu.open)\" = false ]"
  sk escape >/dev/null
}

# lift_run NAME ROW TARGET DX PRE… — one glyph lift by a finger: ROW's glyph held (with PRE's
# steps first), moved to TARGET's row (three rows down, DX right of the glyph) and released; gated on no touch pointercancel
# for the press and ONE store move to after TARGET.
lift_run() {
  local name=$1 row=$2 target=$3 dx=$4; shift 4
  local id tid gx gy tx ty n p after
  id=$(printf '%s' "$row" | jq -r .id); tid=$(printf '%s' "$target" | jq -r .id)
  read -r gx gy < <(C "$(printf '%s' "$row" | jq -c .glyph)")
  read -r tx ty < <(C "$(printf '%s' "$target" | jq -c .glyph)" 0 3)
  n=$(jl_count)
  sk "fdown:$(R "$gx" "$gy")" "$@" "fmove:$(R "$(echo "$gx + $dx" | bc)" "$ty"),600" sleep:300 fup >/dev/null || inconclusive "the finger failed in $name"
  sleep 0.8
  p=$(press_of "$n")
  after=$(prev_of "$id")
  echo "$name $(printf '%s' "$p" | jq -c '{cancels, postClaimCancels, claims}')" >>"$EV/variants.txt"
  record "$name: $(printf '%s' "$p" | jq -c '{cancels, postClaimCancels, claims}'); after the up $id follows $after (want $tid)"
  printf '%s' "$p" >"$BASE/last-press.json"
  [ "$after" = "$tid" ]
}

# reorder — the glyph lifts after a 500 ms hold: still, jittered, drifted inside the slop, fast
# (record), parked in the bottom band; a still hold puts it back; a tap still drills.
g_reorder() {
  home fresh; settle
  local pick row target id tid n gx gy tx ty
  pick=$(python3 "$H" pick-run "$BASE/dom.json" 2 checkbox 4) || inconclusive "no run of five notes on screen"
  row=$(printf '%s' "$pick" | jq -c .row); target=$(printf '%s' "$pick" | jq -c '.next[2]')
  id=$(printf '%s' "$row" | jq -r .id); tid=$(printf '%s' "$target" | jq -r .id)
  read -r gx gy < <(C "$(printf '%s' "$row" | jq -c .glyph)")
  read -r tx ty < <(C "$(printf '%s' "$target" | jq -c .glyph)" 0 3)
  n=$(jl_count)
  fg "fdown:$(R "$gx" "$gy")" sleep:700 f10 sleep:400 "fmove:$(R "$gx" "$ty"),600" f10 sleep:400 sleep:2100 fup
  dom_nth "$n" 1 "$BASE/lift1.json" 04-lift
  dom_nth "$n" 2 "$BASE/lift2.json" 05-drag
  fg_wait
  sleep 0.8
  local p nc; p=$(press_of "$n"); nc=$(printf '%s' "$p" | jq .cancels)
  note "reorder still: $(printf '%s' "$p" | jq -c '{cancels, moves, claims}'); mid-drag 1 $(jq -c '{live: .touch.live, ghost: .touch.ghost, dimmed: (.touch.dimmed | length), marker: .touch.marker}' "$BASE/lift1.json"), 2 $(jq -c '{live: .touch.live, marker: .touch.marker}' "$BASE/lift2.json")"
  expect "still: no touch pointercancel anywhere in the press" "[ '$nc' = 0 ]"
  expect "still: the store moved the note to after the row three below ($tid)" "[ \"\$(prev_of '$id')\" = '$tid' ]"
  expect "still: the row is dimmed mid-drag" "jq -e --arg id '$id' '.touch.dimmed | index(\$id) != null' '$BASE/lift1.json'"
  expect "still: a drop marker mid-drag" "jq -e '.touch.marker != null' '$BASE/lift1.json'"
  expect "still: the arena's live press is the lift, with a ghost" "jq -e '.touch.live.name == \"lift\" and .touch.ghost != null' '$BASE/lift1.json'"
  expect "still: the projection moved by the second dump (still the lift)" "jq -e --slurpfile a '$BASE/lift1.json' '.touch.live.name == \"lift\" and .touch.marker != \$a[0].touch.marker' '$BASE/lift2.json'"
  # The outline's overflow lock (D11.3), built in C5: the claimed press's host holds the pan mid-drag.
  expect "still: the outline's overflow lock held mid-drag (.touch-held)" "jq -e '.touch.touchHeld.outline == true' '$BASE/lift1.json'"
  local slop; slop=$(jq -r '.touch.slop // 10' "$BASE/lift1.json")
  # jitter ×5: the first-touchmove deferral spent inside the slop, as a real fingertip spends it.
  local k ok_runs=0
  : >"$EV/variants.txt"
  for k in 1 2 3 4 5; do
    home; settle
    pick=$(python3 "$H" pick-run "$BASE/dom.json" 2 checkbox 4) || inconclusive "no run of five notes on screen"
    row=$(printf '%s' "$pick" | jq -c .row); target=$(printf '%s' "$pick" | jq -c '.next[2]')
    read -r gx gy < <(C "$(printf '%s' "$row" | jq -c .glyph)")
    if lift_run "jitter $k" "$row" "$target" 0 sleep:100 "fmove:$(R "$gx" "$(echo "$gy + 1" | bc)"),16" sleep:134 "fmove:$(R "$gx" "$gy"),16" sleep:434 \
      && [ "$(jq .cancels "$BASE/last-press.json")" = 0 ]; then ok_runs=$((ok_runs + 1)); fi
  done
  expect "jitter ×5: no pointercancel and ONE move each ($ok_runs of 5)" "[ $ok_runs = 5 ]"
  ok_runs=0
  for k in 1 2 3 4 5; do
    home; settle
    pick=$(python3 "$H" pick-run "$BASE/dom.json" 2 checkbox 4) || inconclusive "no run of five notes on screen"
    row=$(printf '%s' "$pick" | jq -c .row); target=$(printf '%s' "$pick" | jq -c '.next[2]')
    read -r gx gy < <(C "$(printf '%s' "$row" | jq -c .glyph)")
    if lift_run "drift $k" "$row" "$target" "$((slop - 2))" sleep:150 "fmove:$(R "$(echo "$gx + $slop - 2" | bc)" "$gy"),40" sleep:510 \
      && [ "$(jq .cancels "$BASE/last-press.json")" = 0 ]; then ok_runs=$((ok_runs + 1)); fi
  done
  expect "drift ×5 (SLOP_PX − 2 before the claim): no pointercancel and ONE move each ($ok_runs of 5)" "[ $ok_runs = 5 ]"
  # fast ×5: the jitter shape, then 12 pt in one 8 ms step — the race D11.3's lock exists for (C5: 3
  # of 5 got a touch pointercancel after the claim without it). A record while the lock is not built;
  # GATING once it is (review R15): no post-claim pointercancel and ONE store move each.
  local post=0 fast_ok=0
  for k in 1 2 3 4 5; do
    home; settle
    pick=$(python3 "$H" pick-run "$BASE/dom.json" 2 checkbox 4) || inconclusive "no run of five notes on screen"
    row=$(printf '%s' "$pick" | jq -c .row); target=$(printf '%s' "$pick" | jq -c '.next[2]')
    read -r gx gy < <(C "$(printf '%s' "$row" | jq -c .glyph)")
    if lift_run "fast $k" "$row" "$target" 0 sleep:100 "fmove:$(R "$gx" "$(echo "$gy + 1" | bc)"),16" sleep:134 "fmove:$(R "$gx" "$gy"),16" sleep:434 "fmove:$(R "$gx" "$(echo "$gy + 12" | bc)"),8" \
      && [ "$(jq .postClaimCancels "$BASE/last-press.json")" = 0 ]; then fast_ok=$((fast_ok + 1)); fi
    post=$((post + $(jq .postClaimCancels "$BASE/last-press.json")))
  done
  if [ "$(jq -r '.touch.touchHeld.outline // "none"' "$BASE/lift1.json")" = true ]; then
    expect "fast ×5 with the outline's lock: no pointercancel after the claim and ONE move each ($fast_ok of 5)" "[ $fast_ok = 5 ]"
  else
    record "fast ×5 without the outline's lock: $fast_ok of 5 with no post-claim pointercancel and one move"
  fi
  local jit_post jit_claimed; jit_post=$(grep -E '^(jitter|fast) ' "$EV/variants.txt" | grep -c '"postClaimCancels":[1-9]' || true)
  jit_claimed=$(grep -E '^(jitter|fast) ' "$EV/variants.txt" | grep -c '"claims":\["lift"' || true)
  if [ "$jit_claimed" = 0 ]; then
    record "the lock's rule (D11.3): no jittered or fast run was claimed — the rule cannot be judged on this build"
  else
    if [ "$(jq -r '.touch.touchHeld.outline // "none"' "$BASE/lift1.json")" = true ]; then
      record "the lock's rule (D11.3): the outline lock is BUILT (C5: 3 of 5 fast runs got a pointercancel after the claim without it) and held mid-drag in this run; $jit_post of the $jit_claimed claimed jittered or fast runs got a touch pointercancel after the claim with it"
    else
      record "the lock's rule (D11.3): $jit_post of the $jit_claimed claimed jittered or fast runs got a touch pointercancel after the claim — $([ "$jit_post" = 0 ] && echo 'the outline lock is not called for' || echo 'BUILD the outline lock (.touch-held) and re-run this group with it')"
    fi
  fi
  # park: lifted in the top third, held in the bottom band 3 s (far past 14 rows of overscan).
  home; settle
  pick=$(python3 "$H" pick-run "$BASE/dom.json" 2 checkbox 1) || inconclusive "no note row on screen"
  row=$(printf '%s' "$pick" | jq -c .row); id=$(printf '%s' "$row" | jq -r .id)
  read -r gx gy < <(C "$(printf '%s' "$row" | jq -c .glyph)")
  local ob; ob=$(jq -r '.shell.outlineRect | .y + .h - 20' "$BASE/dom.json")
  local top0; top0=$(dj .touch.outlineScrollTop)
  local before; before="$(parent_of "$id")/$(prev_of "$id")"
  n=$(jl_count)
  fg "fdown:$(R "$gx" "$gy")" sleep:700 "fmove:$(R "$gx" "$ob"),400" sleep:3000 f10 sleep:400 "fmove:$(R "$gx" "$(echo "$ob - 60" | bc)"),300" sleep:300 fup
  dom_nth "$n" 1 "$BASE/park.json"
  fg_wait
  sleep 0.8
  p=$(press_of "$n"); nc=$(printf '%s' "$p" | jq .cancels)
  note "reorder park: $(printf '%s' "$p" | jq -c '{cancels, claims}'), scrollTop $top0 → $(jq .touch.outlineScrollTop "$BASE/park.json"), kept $(jq -c .touch.keptRow "$BASE/park.json"), on screen $(jq --arg id "$id" '[.gest.rows[] | select(.id == $id)] | length' "$BASE/park.json")"
  expect "park: no touch pointercancel" "[ '$nc' = 0 ]"
  expect "park: ONE store move" "[ \"\$(parent_of '$id')/\$(prev_of '$id')\" != '$before' ]"
  expect "park: the outline auto-scrolled" "jq -e --argjson t '$top0' '.touch.outlineScrollTop > \$t' '$BASE/park.json'"
  expect "park: the grabbed row is off-screen and still mounted (kept), the lift live" "jq -e --arg id '$id' '([.gest.rows[] | select(.id == \$id)] | length) == 0 and .touch.keptRow == \$id and .touch.live.name == \"lift\"' '$BASE/park.json'"
  settle
  expect "park: ghost and dim gone after the up" "[ \"\$(dj '.gest.ghost == false and (.touch.dimmed | length) == 0')\" = true ]"
  # A still hold puts the glyph back: no drill, no store change.
  home; settle
  pick=$(python3 "$H" pick-run "$BASE/dom.json" 1 bulletPoint 0) || inconclusive "no task row on screen"
  row=$(printf '%s' "$pick" | jq -c .row); id=$(printf '%s' "$row" | jq -r .id)
  read -r gx gy < <(C "$(printf '%s' "$row" | jq -c .glyph)")
  before="$(parent_of "$id")/$(prev_of "$id")"
  n=$(jl_count)
  sk "hold:$(R "$gx" "$gy"),700" sleep:900 >/dev/null
  dump
  [ "$(press_of "$n" | jq -r '.down != null')" = true ] || inconclusive "the still hold on a glyph never reached the page"
  expect "a still 700 ms hold on a glyph drills nowhere and moves nothing" "[ \"\$(dj .touch.drill)\" = null ] && [ \"\$(parent_of '$id')/\$(prev_of '$id')\" = '$before' ]"
  # …and a TAP on a bullet's glyph still drills (the compat path, unchanged): a guard.
  home; settle
  pick=$(python3 "$H" pick-run "$BASE/dom.json" 1 bulletPoint 0) || inconclusive "no task row on screen"
  row=$(printf '%s' "$pick" | jq -c .row); id=$(printf '%s' "$row" | jq -r .id)
  read -r gx gy < <(C "$(printf '%s' "$row" | jq -c .glyph)")
  sk "tap:$(R "$gx" "$gy")" sleep:900 >/dev/null
  dump
  expect "a TAP on a bullet's glyph drills into it" "[ \"\$(dj .touch.drill)\" = '$id' ]"
  sk cmd+[ sleep:600 >/dev/null
}

# cells — a finger's hit cells: a tap left of a glyph's ink and right of the focused row's ⋯ take
# their control; near misses never move to a neighbour (the tap regions).
g_cells() {
  home fresh; settle
  local pick row id x y n c0
  pick=$(python3 "$H" pick-run "$BASE/dom.json" 1 bulletPoint 0) || inconclusive "no task row on screen"
  row=$(printf '%s' "$pick" | jq -c .row); id=$(printf '%s' "$row" | jq -r .id)
  read -r x y < <(C "$(printf '%s' "$row" | jq -c .glyph)")
  local gl; gl=$(printf '%s' "$row" | jq -r .glyph.x)
  sk "tap:$(R "$(echo "$gl - 6" | bc)" "$y")" sleep:900 >/dev/null
  dump
  expect "a tap 6 pt left of a task's glyph box (inside its finger cell) drills into it" "[ \"\$(dj .touch.drill)\" = '$id' ]"
  home; settle
  sk f12 >/dev/null
  dump_until 5 "F12 focuses a row" '.touch.focusId != null'
  local fid m; fid=$(dj .touch.focusId)
  m=$(jq -c --arg id "$fid" '[.shell.rowMenus[] | select(.id == $id)][0]' "$BASE/dom.json")
  [ "$m" != null ] || inconclusive "the focused row's ⋯ is not on screen"
  read -r x y < <(C "$m")
  sk "tap:$(R "$(echo "$(printf '%s' "$m" | jq -r '.x + .w') + 9" | bc)" "$y")" sleep:800 >/dev/null
  dump
  expect "a tap 9 pt right of the focused row's ⋯ (inside its cell) opens the menu" "[ \"\$(dj .shell.menu.open)\" = true ]"
  sk escape f11 >/dev/null
  # Gate 4's G4-3: a finger 14 pt off a control's centre, toward its neighbour, is still that
  # control — the slots are a pitch (44 pt) wide. + (toward zoom) adds a row; then, on the F12 row
  # again (the new row is empty, and an empty row's zoom leaves the edit as the Mac's does), zoom
  # (toward ⋯) drills; then ⋯ (toward zoom) opens the menu.
  home; settle
  sk f12 >/dev/null
  dump_until 5 "F12 focuses a row" '.touch.focusId != null'
  fid=$(dj .touch.focusId)
  local rc c0; rc=$(jq -c --arg id "$fid" '[.touch.rowControls[] | select(.id == $id)][0]' "$BASE/dom.json")
  [ "$rc" != null ] || inconclusive "the focused row's controls are not on screen"
  c0=$(node_count)
  read -r x y < <(C "$(printf '%s' "$rc" | jq -c .add)" 14 0)
  sk "tap:$(R "$x" "$y")" sleep:900 >/dev/null
  dump
  expect "a tap 14 pt right of the focused row's + centre (toward zoom) adds a row, no zoom" "[ \"\$(node_count)\" = '$((c0 + 1))' ] && [ \"\$(dj .touch.drill)\" = null ]"
  home; settle
  sk f12 >/dev/null
  dump_until 5 "F12 focuses a row" '.touch.focusId != null'
  fid=$(dj .touch.focusId)
  rc=$(jq -c --arg id "$fid" '[.touch.rowControls[] | select(.id == $id)][0]' "$BASE/dom.json")
  [ "$rc" != null ] && [ "$fid" != null ] || inconclusive "the F12 row is not focused on screen"
  read -r x y < <(C "$(printf '%s' "$rc" | jq -c .zoom)" 14 0)
  sk "tap:$(R "$x" "$y")" sleep:900 >/dev/null
  dump
  expect "a tap 14 pt right of the focused row's zoom centre (toward ⋯) drills into it, no menu" "[ \"\$(dj .touch.drill)\" = '$fid' ] && [ \"\$(dj .shell.menu.open)\" != true ]"
  home; settle
  sk f12 >/dev/null
  dump_until 5 "F12 focuses a row" '.touch.focusId != null'
  fid=$(dj .touch.focusId)
  rc=$(jq -c --arg id "$fid" '[.touch.rowControls[] | select(.id == $id)][0]' "$BASE/dom.json")
  read -r x y < <(C "$(printf '%s' "$rc" | jq -c .menu)" -14 0)
  sk "tap:$(R "$x" "$y")" sleep:800 >/dev/null
  dump
  expect "a tap 14 pt left of the focused row's ⋯ centre (toward zoom) opens the menu, no zoom" "[ \"\$(dj .shell.menu.open)\" = true ] && [ \"\$(dj .touch.drill)\" = null ]"
  sk escape f11 >/dev/null
  # Near misses that must NOT move.
  home; settle
  local par; par=$(jq -c '[.touch.rowControls[] | select(.chevron != null and .focused == false)][0]' "$BASE/dom.json")
  [ "$par" != null ] || inconclusive "no unfocused parent with a chevron on screen"
  local pid; pid=$(printf '%s' "$par" | jq -r .id)
  read -r x y < <(C "$(printf '%s' "$par" | jq -c .chevron)")
  # Since gate 4's G4-3 the room after a chevron (up to its + slot) is the chevron's cell: 4 pt
  # into the inert + slot past it focuses the row.
  local ax; ax=$(printf '%s' "$par" | jq -r '.add.x')
  c0=$(node_count)
  sk "tap:$(R "$(echo "$ax + 4" | bc)" "$y")" sleep:800 >/dev/null
  dump
  expect "4 pt into an unfocused parent's inert + slot (past its chevron and the room after it): that row focused, not collapsed, no node added" "[ \"\$(dj .touch.focusId)\" = '$pid' ] && [ \"\$(jq --arg id '$pid' '.touch.collapsed | index(\$id)' '$BASE/dom.json')\" = null ] && [ \"\$(node_count)\" = '$c0' ]"
  home; settle
  # Row N+1's text, 4 pt below the band boundary and 5 pt right of row N's chevron.
  local pair; pair=$(jq -c '[.touch.rowControls as $rc | range(0; ($rc | length) - 1) as $i | select($rc[$i].chevron != null and $rc[$i].focused == false) | {n: $rc[$i], m: $rc[$i + 1]}][0]' "$BASE/dom.json")
  [ "$pair" != null ] || inconclusive "no parent row followed by a row on screen"
  local nid mid; nid=$(printf '%s' "$pair" | jq -r .n.id); mid=$(printf '%s' "$pair" | jq -r .m.id)
  x=$(printf '%s' "$pair" | jq -r '.n.chevron.x + .n.chevron.w + 5'); y=$(printf '%s' "$pair" | jq -r '.n.row.y + .n.row.h + 4')
  sk "tap:$(R "$x" "$y")" sleep:800 >/dev/null
  dump
  expect "row N+1 4 pt below the boundary, 5 pt right of row N's chevron: N+1 focused, N not collapsed" "[ \"\$(dj .touch.focusId)\" = '$mid' ] && [ \"\$(jq --arg id '$nid' '.touch.collapsed | index(\$id)' '$BASE/dom.json')\" = null ]"
  home; settle
  # 2 pt above the bottom of a child list's last glyph (the demo's lists end in notes, so it is a
  # checkbox: its own action is a toggle) — never the add-child + below it.
  local add last; add=$(jq -c '[.touch.addRows[] | select(.above != null)][0]' "$BASE/dom.json")
  [ "$add" != null ] || inconclusive "no add-child row with a row above it on screen"
  last=$(python3 "$H" row "$BASE/dom.json" "$(printf '%s' "$add" | jq -r .above)") || inconclusive "the add-child row's last row is not in gest.rows"
  local lid done0; lid=$(printf '%s' "$last" | jq -r .id); done0=$(sq "select is_completed from nodes where id = '$lid'")
  x=$(printf '%s' "$last" | jq -r '.glyph.x + .glyph.w / 2'); y=$(printf '%s' "$last" | jq -r '.glyph.y + .glyph.h - 2')
  c0=$(node_count)
  sk "tap:$(R "$x" "$y")" sleep:900 >/dev/null
  expect "2 pt above the bottom of a list's last glyph: its own action (toggled), no node added" "[ \"\$(sq \"select is_completed from nodes where id = '$lid'\")\" != '$done0' ] && [ \"\$(node_count)\" = '$c0' ]"
  [ "$(sq "select is_completed from nodes where id = '$lid'")" = "$done0" ] || sk "tap:$(R "$x" "$(printf '%s' "$last" | jq -r '.glyph.y + .glyph.h / 2')")" sleep:900 >/dev/null
  home; settle
  # 4 pt below a list's last row, in its add-child row's empty space at that row's text left + 20.
  add=$(jq -c '[.touch.addRows[] | select(.above != null)][0]' "$BASE/dom.json")
  last=$(python3 "$H" row "$BASE/dom.json" "$(printf '%s' "$add" | jq -r .above)") || inconclusive "the add-child row's last row is not in gest.rows"
  local f0; f0=$(dj .touch.focusId)
  x=$(printf '%s' "$last" | jq -r '.text.x + 20'); y=$(printf '%s' "$last" | jq -r '.row.y + .row.h + 4')
  c0=$(node_count)
  n=$(jl_count)
  sk "tap:$(R "$x" "$y")" sleep:800 >/dev/null
  dump
  [ "$(press_of "$n" | jq -r '.down != null')" = true ] || inconclusive "the tap below a list's last row never reached the page"
  expect "4 pt below a list's last row (its add-child row's empty space): focus unchanged, no node added" "[ \"\$(dj .touch.focusId)\" = '$f0' ] && [ \"\$(node_count)\" = '$c0' ]"
}

# scroll — a finger pan cancels a running collapse animation (slowed to 3 s with ⇧F9); without a
# pan it runs on.
g_scroll() {
  home fresh; settle
  local par; par=$(jq -c '.shell.outlineRect.y as $top | [.touch.rowControls[] | select(.chevron != null and .depth == 0 and .row.y >= $top + 2)][0]' "$BASE/dom.json")
  [ "$par" != null ] || inconclusive "no root with a chevron on screen below the TopBar"
  local x y n; read -r x y < <(C "$(printf '%s' "$par" | jq -c .chevron)")
  sk shift+f9 >/dev/null
  sk "tap:$(R "$x" "$y")" >/dev/null
  dump
  # Before 11.1 a finger's first tap on a row is iOS's hover (its controls revealed under the
  # finger): the second tap acts. The precondition is the animation, however many taps it took.
  if [ "$(dj .touch.animating)" != true ]; then
    note "scroll: the chevron's first tap started nothing — tapping again"
    sk "tap:$(R "$x" "$y")" >/dev/null
    dump
  fi
  [ "$(dj .touch.animating)" = true ] || inconclusive "the chevron's taps started no (slowed) collapse animation"
  # A pan with the outline at its top: the finger pulls DOWN, the outline rubber-bands and comes
  # back (the root stays where it is for the twin) — and iOS's pan takes the finger all the same.
  n=$(jl_count)
  sk fdrag:0.6,0.5,0.6,0.7,0,250,0 >/dev/null
  until_ok_quiet 3 "python3 '$H' first-since '$(jl)' $n pointercancel" || true
  dump
  note "scroll: after the pan animating $(dj .touch.animating) (a pointercancel: $(python3 "$H" all-since "$(jl)" "$n" pointercancel | jq length))"
  expect "a finger pan during the (slowed) collapse animation ends it" "[ \"\$(dj .touch.animating)\" = false ]"
  sleep 3.2
  settle
  # The twin: the same toggle back, no pan — at 1 s it is still running.
  par=$(jq -c --arg id "$(printf '%s' "$par" | jq -r .id)" '[.touch.rowControls[] | select(.id == $id)][0]' "$BASE/dom.json")
  if [ "$par" != null ]; then
    read -r x y < <(C "$(printf '%s' "$par" | jq -c .chevron)")
    sk "tap:$(R "$x" "$y")" sleep:1000 >/dev/null
    dump
    expect "…and the same animation with no pan is still running at 1 s (the twin)" "[ \"\$(dj .touch.animating)\" = true ]"
  else
    inconclusive "the root scrolled away before the twin"
  fi
  sk shift+f9 >/dev/null
  sleep 3.2
}

# zoom — a guard: two taps 120 ms apart on the outline zoom nothing (the viewport forbids it).
g_zoom() {
  home fresh; settle
  local f0; f0=$(dj .touch.fontSize)
  local ox oy ow; read -r ox oy ow < <(jq -r '.shell.outlineRect | "\(.x) \(.y) \(.w)"' "$BASE/dom.json")
  local r n downs; r=$(R $((ox + ow - 30)) $((oy + 300)))
  n=$(jl_count)
  sk "tap:$r" sleep:120 "tap:$r" sleep:800 >/dev/null
  dump
  downs=$(python3 "$H" all-since "$(jl)" "$n" pointerdown | jq '[.[] | select(.pointerType == "touch")] | length')
  [ "$downs" -ge 2 ] || inconclusive "the double tap's two touches did not both reach the page ($downs touch pointerdowns)"
  expect "a double tap leaves the page at scale 1 and the font as it was" "[ \"\$(dj .touch.vvScale)\" = 1 ] && [ \"\$(dj .touch.fontSize)\" = '$f0' ]"
}

# swipe — a rightward swipe from the outline's leading 20 px goes back one level (drifted ×5 each
# way, a slow start ×5), with nothing to go back to does nothing.
swipe_once() { # swipe_once DY PRE… — from (left + 8, mid): (+300, DY) over 250 ms
  local dy=$1; shift
  local ox oy oh; read -r ox oy oh < <(jq -r '.shell.outlineRect | "\(.x) \(.y) \(.h)"' "$BASE/dom.json")
  local x0=$((ox + 8)) y0=$((oy + oh / 2)) n
  n=$(jl_count)
  sk "fdown:$(R "$x0" "$y0")" "$@" "fmove:$(R $((x0 + 300)) $((y0 + dy))),250" sleep:100 fup sleep:700 >/dev/null
  printf '%s' "$(press_of "$n")" >"$BASE/last-press.json"
}
g_swipe() {
  home fresh; settle
  local p0 t0 r
  p0=$(jq -c '[.gest.rows[] | select(.depth == 0 and .kind == "bulletPoint")][0]' "$BASE/dom.json")
  [ "$p0" != null ] || inconclusive "no root row on screen"
  read -r x y < <(C "$(printf '%s' "$p0" | jq -c .glyph)")
  sk "tap:$(R "$x" "$y")" sleep:900 >/dev/null
  dump
  [ "$(dj .touch.drill)" = "$(printf '%s' "$p0" | jq -r .id)" ] || inconclusive "a tap on a root's glyph did not drill into it"
  local root; root=$(dj .touch.drill)
  t0=$(jq -c '[.gest.rows[] | select(.depth == 1 and .kind == "bulletPoint")][0]' "$BASE/dom.json")
  local task; task=$(printf '%s' "$t0" | jq -r .id)
  drill_task() {
    dump
    local t; t=$(jq -c --arg id "$task" '[.gest.rows[] | select(.id == $id)][0]' "$BASE/dom.json")
    [ "$t" != null ] || inconclusive "the task is not on screen to drill back into"
    read -r x y < <(C "$(printf '%s' "$t" | jq -c .glyph)")
    sk "tap:$(R "$x" "$y")" sleep:900 >/dev/null
    dump
    [ "$(dj .touch.drill)" = "$task" ] || inconclusive "could not drill into the task again"
  }
  drill_task
  local k back=0 exercised=0 v
  : >"$BASE/swipes"
  for v in "30" "-30"; do
    for k in 1 2 3 4 5; do
      swipe_once "$v"
      dump
      [ "$(dj .touch.drill)" = "$root" ] && back=$((back + 1))
      [ "$(jq .postClaimCancels "$BASE/last-press.json")" -gt 0 ] && exercised=$((exercised + 1))
      echo "drift $v $k: drill $(dj .touch.drill) $(jq -c '{cancels, postClaimCancels, claims}' "$BASE/last-press.json")" >>"$BASE/swipes"
      [ "$(dj .touch.drill)" = "$task" ] || drill_task
    done
  done
  expect "(+300, ±30) swipes ×10 each go back one level ($back of 10)" "[ $back = 10 ]"
  back=0
  for k in 1 2 3 4 5; do
    local ox oy oh; read -r ox oy oh < <(jq -r '.shell.outlineRect | "\(.x) \(.y) \(.h)"' "$BASE/dom.json")
    swipe_once 0 "sleep:40" "fmove:$(R $((ox + 10)) $((oy + oh / 2))),8" "sleep:40" "fmove:$(R $((ox + 12)) $((oy + oh / 2))),8" "sleep:40" "fmove:$(R $((ox + 14)) $((oy + oh / 2))),8"
    dump
    [ "$(dj .touch.drill)" = "$root" ] && back=$((back + 1))
    [ "$(jq .postClaimCancels "$BASE/last-press.json")" -gt 0 ] && exercised=$((exercised + 1))
    echo "slow start $k: drill $(dj .touch.drill) $(jq -c '{cancels, postClaimCancels, claims}' "$BASE/last-press.json")" >>"$BASE/swipes"
    [ "$(dj .touch.drill)" = "$task" ] || drill_task
  done
  expect "slow-start swipes ×5 go back ($back of 5)" "[ $back = 5 ]"
  cat "$BASE/swipes" >>"$EV/evidence.txt"
  if [ "$exercised" = 0 ]; then record "follow-touch: unexercised (no drifted or slow-start swipe got a pointercancel after its claim — gate 4 takes it)"; else record "follow-touch: exercised $exercised"; fi
  swipe_once 0
  dump
  record "a straight (+300, 0) swipe: drill $(dj .touch.drill)"
  shot 06-after-swipe-back
  # An edge-flagged touch down, once (whether anything system-side reacts).
  local n; n=$(jl_count)
  sk "fdown:0.01,0.5,1" sleep:300 "fmove:0.3,0.5,250" fup sleep:600 >/dev/null || true
  record "an fdown with edge 1: $(python3 "$H" all-since "$(jl)" "$n" pointerdown | jq length) pointerdowns reached the page"
  # Read the page again: from 11.5 on that touch starts in the outline's swipe zone and moves right,
  # so the page's own back swipe can take it (a stale dump here once named a drill already left).
  dump
  record "…and after it the drill is $(dj .touch.drill)"
  # With an empty back stack (a relaunch into a drilled view), a swipe does nothing. The view
  # relaunched into is the ROOT's: more than ten rows, the relaunch's own readiness test (a task's
  # view has fewer). The edge-flagged swipe above may have gone back from it.
  if [ "$(dj .touch.drill)" != "$root" ]; then
    [ "$(dj .touch.drill)" = null ] || tap_home
    local rr; rr=$(jq -c --arg id "$root" '[.gest.rows[] | select(.id == $id)][0]' "$BASE/dom.json")
    [ "$rr" != null ] || inconclusive "the root is not on screen to drill back into"
    read -r x y < <(C "$(printf '%s' "$rr" | jq -c .glyph)")
    sk "tap:$(R "$x" "$y")" sleep:900 >/dev/null
    dump
    [ "$(dj .touch.drill)" = "$root" ] || inconclusive "could not drill into the root again"
  fi
  local here; here=$(dj .touch.drill)
  relaunch
  [ "$(dj .touch.drill)" = "$here" ] && [ "$(dj .touch.backLen)" = 0 ] || inconclusive "the relaunch did not restore the drill with an empty back ($(dj .touch.drill), back $(dj .touch.backLen))"
  swipe_once 30
  dump
  jq -e '.down != null' "$BASE/last-press.json" >/dev/null || inconclusive "the swipe with nothing to go back to never reached the page"
  expect "with nothing to go back to, a swipe changes nothing" "[ \"\$(dj .touch.drill)\" = '$here' ]"
  home
}

# pane — the focus pane's handle lifts after a hold (and the pane auto-scrolls), the grip follows a
# finger, a stage segment and a disc keep their taps.
g_pane() {
  home fresh; settle
  sk f12 sleep:400 >/dev/null
  local k
  # Fourteen rows pinned (F12, ⌘⇧F, ↓ … as Phase 2's S2), the pane opened in the sidebar dock —
  # and more, up to thirty, until the pane overflows: a pane that does not scroll races nothing.
  for k in $(seq 1 14); do sk cmd+shift+f sleep:250 down sleep:250 >/dev/null; done
  until_ok 10 "fourteen rows pinned" "[ \"\$(sq 'select count(*) from nodes where is_highlighted = 1')\" -ge 14 ]"
  sk f11 >/dev/null
  dump
  [ "$(dj '.gest.pane != null and (.gest.pane.cls | contains("open"))')" = true ] || sk alt+shift+f sleep:800 >/dev/null
  dump_until 5 "the pane opens in the sidebar" '.shell.paneOpen == true and .shell.layout == "sidebar"'
  for k in $(seq 15 30); do
    [ "$(dj '.touch.paneScrollable.scrollHeight > .touch.paneScrollable.clientHeight + 40')" = true ] && break
    sk f12 sleep:300 >/dev/null
    local j; for j in $(seq 1 "$k"); do sk down >/dev/null; done
    sk cmd+shift+f sleep:300 f11 >/dev/null
    dump
  done
  note "pane: $(sq 'select count(*) from nodes where is_highlighted = 1') rows pinned, the pane $(djc .touch.paneScrollable)"
  [ "$(dj '.touch.paneScrollable.scrollHeight > .touch.paneScrollable.clientHeight')" = true ] || inconclusive "the pane does not scroll ($(djc .touch.paneScrollable)) — it races nothing"
  local m5 m2 x y tx ty n
  m5=$(jq -c '.gest.pane.members[4]' "$BASE/dom.json"); m2=$(jq -c '.gest.pane.members[1]' "$BASE/dom.json")
  local id5; id5=$(printf '%s' "$m5" | jq -r .id)
  read -r x y < <(C "$(printf '%s' "$m5" | jq -c .handle)")
  read -r tx ty < <(C "$(printf '%s' "$m2" | jq -c .row)" 0 -4)
  local order0; order0=$(sq "select group_concat(id) from (select id from nodes where is_highlighted = 1 order by focus_position)")
  n=$(jl_count)
  fg "fdown:$(R "$x" "$y")" sleep:700 f10 sleep:400 "fmove:$(R "$x" "$ty"),600" f10 sleep:400 sleep:1100 fup
  dom_nth "$n" 1 "$BASE/pane1.json"
  dom_nth "$n" 2 "$BASE/pane2.json" 07-pane-lift
  fg_wait
  sleep 0.8
  local order1; order1=$(sq "select group_concat(id) from (select id from nodes where is_highlighted = 1 order by focus_position)")
  local p; p=$(press_of "$n")
  note "pane handle: $(printf '%s' "$p" | jq -c '{cancels, claims}'), order $order0 → $order1; mid-drag $(jq -c '{lifted: .touch.lifted, paneMarker: .touch.paneMarker, marker: .gest.pane.marker}' "$BASE/pane2.json")"
  expect "a 700 ms hold on member 5's handle, moved up to member 2: the store's focus order has it before member 2" "python3 -c \"import sys; o='$order1'.split(','); sys.exit(0 if o.index('$id5') < o.index('$(printf '%s' "$m2" | jq -r .id)') else 1)\""
  expect "…the row lifted, the marker shown and the pane's scroll held (its overflow lock) mid-drag" "jq -e '.touch.lifted == \"$id5\" and .touch.paneMarker != null and .touch.touchHeld.pane == true' '$BASE/pane2.json'"
  local ok_runs=0 fast_ok=0 i
  : >"$BASE/pane-variants"
  for i in 1 2 3 4 5 6 7 8 9 10; do
    dump
    m5=$(jq -c '.gest.pane.members[4]' "$BASE/dom.json"); m2=$(jq -c '.gest.pane.members[1]' "$BASE/dom.json")
    id5=$(printf '%s' "$m5" | jq -r .id)
    read -r x y < <(C "$(printf '%s' "$m5" | jq -c .handle)")
    read -r tx ty < <(C "$(printf '%s' "$m2" | jq -c .row)" 0 -4)
    order0=$(sq "select group_concat(id) from (select id from nodes where is_highlighted = 1 order by focus_position)")
    n=$(jl_count)
    local fast="sleep:0"; [ "$i" -gt 5 ] && fast="fmove:$(R "$x" "$(echo "$y - 12" | bc)"),8"
    sk "fdown:$(R "$x" "$y")" sleep:100 "fmove:$(R "$x" "$(echo "$y + 1" | bc)"),16" sleep:134 "fmove:$(R "$x" "$y"),16" sleep:434 "$fast" "fmove:$(R "$x" "$ty"),600" sleep:300 fup >/dev/null || inconclusive "the finger failed"
    sleep 0.8
    p=$(press_of "$n")
    order1=$(sq "select group_concat(id) from (select id from nodes where is_highlighted = 1 order by focus_position)")
    echo "$([ "$i" -gt 5 ] && echo fast || echo jitter) $i $(printf '%s' "$p" | jq -c '{cancels, postClaimCancels, claims}') moved $([ "$order0" != "$order1" ] && echo yes || echo no)" >>"$BASE/pane-variants"
    if [ "$i" -le 5 ] && [ "$(printf '%s' "$p" | jq .cancels)" = 0 ] && [ "$order0" != "$order1" ]; then ok_runs=$((ok_runs + 1)); fi
    if [ "$i" -gt 5 ] && [ "$(printf '%s' "$p" | jq .postClaimCancels)" = 0 ] && [ "$order0" != "$order1" ]; then fast_ok=$((fast_ok + 1)); fi
  done
  cat "$BASE/pane-variants" >>"$EV/evidence.txt"
  expect "a handle's jitter ×5: no pointercancel and one move each ($ok_runs of 5)" "[ $ok_runs = 5 ]"
  # The pane's lock is built (C10), so its fast ×5 gate too (review R15).
  expect "a handle's fast ×5 with the pane's lock: no pointercancel after the claim and one move each ($fast_ok of 5)" "[ $fast_ok = 5 ]"
  record "the pane's lock rule (D11.3): $(grep -c '"postClaimCancels":[1-9]' "$BASE/pane-variants" || true) of the $(grep -c '"claims":\["handle"' "$BASE/pane-variants" || true) claimed handle runs (of ten) got a pointercancel after the claim — the pane's lock is built (C10) because C5 built the outline's, so these runs are WITH it"
  # Parked in the pane's bottom band 2 s: the pane scrolls and the marker follows.
  dump
  local pr; pr=$(jq -c '.gest.pane.shell' "$BASE/dom.json")
  m2=$(jq -c '.gest.pane.members[1]' "$BASE/dom.json")
  read -r x y < <(C "$(printf '%s' "$m2" | jq -c .handle)")
  local pb; pb=$(printf '%s' "$pr" | jq -r '.y + .h - 20')
  local st0; st0=$(dj .touch.paneScrollTop)
  n=$(jl_count)
  fg "fdown:$(R "$x" "$y")" sleep:700 "fmove:$(R "$x" "$pb"),400" sleep:2000 f10 sleep:400 fup
  dom_nth "$n" 1 "$BASE/panepark.json"
  fg_wait
  expect "a handle lift parked in the pane's bottom band: the pane scrolled, the marker followed" "jq -e --argjson t '$st0' '.touch.paneScrollTop > \$t and .touch.paneMarker != null' '$BASE/panepark.json'"
  settle
  # The grip: 14 pt inside the shell's right edge (its finger cell, off the 7 pt strip), +60 right.
  local w0; w0=$(dj .gest.pane.shell.w)
  x=$(echo "$(dj '.gest.pane.shell.x + .gest.pane.shell.w') - 14" | bc); y=$(dj '.gest.pane.shell.y + .gest.pane.shell.h / 2')
  n=$(jl_count)
  fg "fdown:$(R "$x" "$y")" "fmove:$(R "$(echo "$x + 60" | bc)" "$(echo "$y + 20" | bc)"),300" f10 sleep:400 sleep:150 fup
  dom_nth "$n" 1 "$BASE/grip.json" 08-grip-resize
  fg_wait
  sleep 0.6
  p=$(press_of "$n"); local gc; gc=$(printf '%s' "$p" | jq .cancels)
  dump
  expect "a finger on the grip's cell, +60: the shell grew 60 ± 3 mid-drag and kept it, no pointercancel" "jq -e --argjson w '$w0' '((.gest.pane.shell.w - \$w - 60) | fabs) <= 3' '$BASE/grip.json' && [ \"\$(dj '.gest.pane.shell.w')\" = \"\$(jq '.gest.pane.shell.w' '$BASE/grip.json')\" ] && [ '$gc' = 0 ]"
  # A stage segment's tap and a disc's tap: their taps, unchanged. The Focus Pane draws a stage bar only
  # for work inside a PHASE (Ryan, 2026-12-15) and the demo seed tracks nothing, so the root above pane
  # member 0 is made a project and each of its children a stage — every leaf under it a phase — in this
  # throwaway store, with the app stopped, and the app relaunched to read it; put back after the taps.
  local m0id root
  m0id=$(jq -r '.gest.pane.members[0].id' "$BASE/dom.json")
  root=$(sq "with recursive up(id, parent) as (select id, parent from nodes where id = '$m0id' union all select n.id, n.parent from nodes n join up on n.id = up.parent) select id from up where parent is null")
  [ -n "$root" ] || inconclusive "no root above pane member 0 ($m0id)"
  xcrun simctl terminate "$U" "$BUNDLE" >/dev/null 2>&1 || true
  sleep 1
  sqlite3 "$STORE" "update nodes set tracker_role = 'project' where id = '$root'; update nodes set tracker_role = 'stage' where parent = '$root' and kind != 'line';" || inconclusive "could not write the roles into the throwaway store"
  note "pane: root $root made a project, its $(sq "select count(*) from nodes where parent = '$root' and tracker_role = 'stage'") children stages"
  relaunch
  dump_until 10 "the pane's rows after the relaunch" '(.touch.paneRows // []) | length > 0'
  local seg sid stage0
  seg=$(jq -c '.gest.pane.shell as $sh | [.touch.paneRows[] | select((.stages | length) > 1 and .disc.y >= $sh.y + 2 and .stages[-1].y + .stages[-1].h <= $sh.y + $sh.h - 2)][0]' "$BASE/dom.json")
  if [ "$seg" != null ]; then
    sid=$(printf '%s' "$seg" | jq -r .id); stage0=$(sq "select stage from nodes where id = '$sid'")
    local other; other=$(printf '%s' "$seg" | jq -c '[.stages[] | select(.current | not)][0]')
    read -r x y < <(C "$other")
    sk "tap:$(R "$x" "$y")" sleep:800 >/dev/null
    expect "a tap on a stage segment sets that node's stage" "[ \"\$(sq \"select stage from nodes where id = '$sid'\")\" != '$stage0' ]"
    dump
    seg=$(jq -c --arg id "$sid" '[.touch.paneRows[] | select(.id == $id)][0]' "$BASE/dom.json")
    # The stage bar is a drawer: hidden, it stays in the DOM at height 0 — so the member BELOW
    # moves up (or down, shown again). Its disc's y is the signal.
    local below y0; below=$(jq -r --arg id "$sid" '[.touch.paneRows | to_entries[] | select(.value.id == $id)][0].key as $i | .touch.paneRows[$i + 1].id // empty' "$BASE/dom.json")
    [ -n "$below" ] || inconclusive "no pane member below the stage row to see its bar fold"
    y0=$(jq -r --arg id "$below" '[.touch.paneRows[] | select(.id == $id)][0].disc.y' "$BASE/dom.json")
    read -r x y < <(C "$(printf '%s' "$seg" | jq -c .disc)")
    sk "tap:$(R "$x" "$y")" sleep:900 >/dev/null
    dump
    expect "a tap on its disc toggles its stage bar (the member below moves)" "[ \"\$(jq -r --arg id '$below' '[.touch.paneRows[] | select(.id == \$id)][0].disc.y' '$BASE/dom.json')\" != '$y0' ]"
  else
    inconclusive "no pinned row with a stage bar on screen"
  fi
  # The roles put back, so the groups after this one see the demo outline as it was.
  xcrun simctl terminate "$U" "$BUNDLE" >/dev/null 2>&1 || true
  sleep 1
  sqlite3 "$STORE" "update nodes set tracker_role = null where id = '$root' or parent = '$root';" || inconclusive "could not put the roles back"
  relaunch
}

# haptic — every lift above left exactly one `[pf-touch] haptic lift` line in the app's log (the
# simulator has no haptics; the trace is the oracle).
g_haptic() {
  local lifts lines; lifts=$(python3 "$H" all-since "$(jl)" 0 touch | jq '[.[] | select(.claim == "lift" or .claim == "handle")] | length')
  lines=$(grep -c '\[pf-touch\] haptic lift' "$EV/app-log.txt" || true)
  note "haptic: $lifts lifts (the arena's traces), $lines haptic lines"
  expect "there were lifts to judge" "[ '$lifts' -gt 0 ]"
  expect "one haptic line per lift ($lines for $lifts)" "[ '$lines' = '$lifts' ]"
}

# folio — LAST, because it adds the mouse: with the trackpad hovering one row, a finger's first tap
# on another row's text focuses it at once, finger mode survives iOS's stray hover moves, a finger
# tap on the focused row's ⋯ opens its menu, and the trackpad's next move clears finger mode.
# The mouse in SCREEN points (simkeys' `mmove:`), the page in CSS px: the finger's calibration says
# where a screen point lands on the page (ratio = point / the screen's points), so the mouse is
# checked against the FINGER, never against itself (sim-pointer-pass.py's V1).
SCREEN_PT_W=1032; SCREEN_PT_H=1376
page_of_screen() { python3 -c "a,b,c,d=map(float,'$CAL'.split()); print(f'{a*$1/$SCREEN_PT_W+b:.2f} {c*$2/$SCREEN_PT_H+d:.2f}')"; }
screen_of_page() { python3 -c "a,b,c,d=map(float,'$CAL'.split()); print(f'{($1-b)/a*$SCREEN_PT_W:.2f} {($2-d)/c*$SCREEN_PT_H:.2f}')"; }
pointer_is() { # pointer_is X Y TOL — the page's last pointer is the mouse, within TOL px of (X, Y)
  python3 -c "import json,sys; p=json.load(open('$BASE/dom.json'))['gest']['pointer']; sys.exit(0 if p and p['type']=='mouse' and abs(p['x']-$1)<=$3 and abs(p['y']-$2)<=$3 else 1)"
}
# arrived X Y N — the mouse's glide since spike line N ARRIVED at the page point (X, Y), within 1.5 px:
# the page's pointer is there now, or — iPadOS having moved it on since (below) — the first mouse
# move the page recorded at the pointer's final x was there. Then the drift is noted and the
# pointer's true place handed to simkeys (SIMKEYS_MOUSE), as mouse_onto does after a miss: the drift
# is real motion, and the next relative glide starts where it left the pointer.
arrived() {
  pointer_is "$1" "$2" 1.5 && return 0
  local a px py
  a=$(python3 "$H" glide-end "$(jl)" "$3" "$BASE/dom.json" "$1" "$2") || return 1
  note "folio: the glide arrived at $(echo "$a" | jq -c .arrived) (want ($1, $2)); iPadOS then moved the pointer to $(echo "$a" | jq -c .rest) on its own"
  read -r px py < <(screen_of_page "$(dj .gest.pointer.x)" "$(dj .gest.pointer.y)")
  echo "$px,$py,0" >"$SIMKEYS_MOUSE"
}
# mouse_home — the mouse added, homed into a corner, and checked against the FINGER's calibration at
# a known point and across a known step — up to three homes. Judged on the glide's ARRIVAL, not on
# where the pointer rests 300 ms later: after a glide stops iPadOS sometimes moves the pointer on
# its own, along y only, back the way the glide came — by 8 to 144 px, in 21 of the 54 home checks
# recorded in 19 of this check's runs (2026-11-27/28): each time the glide had reached the target to
# the pixel, and the drift began about 100 ms later. Read at rest, that drift made folio INCONCLUSIVE on
# three runs out of three on 2026-11-28 ("the mouse would not home") with nothing wrong in the
# mapping. The tolerance against the finger (1.5 px) is unchanged.
mouse_home() {
  local i n ex ey fx fy
  read -r ex ey < <(page_of_screen 516 688)
  read -r fx fy < <(page_of_screen 716 488)
  for i in 1 2 3; do
    rm -f "$SIMKEYS_MOUSE"
    n=$(jl_count)
    sk mouse sleep:300 mmove:516,688 sleep:300 >/dev/null
    dump
    if arrived "$ex" "$ey" "$n"; then
      n=$(jl_count)
      sk mmove:716,488 sleep:300 >/dev/null
      dump
      arrived "$fx" "$fy" "$n" && { note "folio: the mouse homed and checked against the finger (home $i)"; return 0; }
    fi
    note "folio: the mouse disagrees with the finger (home $i: $(djc .gest.pointer), want ($ex, $ey) then ($fx, $fy))"
  done
  inconclusive "the mouse would not home onto the finger's calibration"
}
mouse_onto() { # mouse_onto X Y [TOL] (page px) — glide there, read the page, correct up to six times
  local x=$1 y=$2 tol=${3:-1.5} i sx sy px py
  read -r sx sy < <(screen_of_page "$x" "$y")
  for i in 1 2 3 4 5 6; do
    sk "mmove:$sx,$sy" sleep:250 >/dev/null
    dump
    pointer_is "$x" "$y" "$tol" && return 0
    if [ "$(dj .gest.pointer.type)" = mouse ]; then
      read -r px py < <(screen_of_page "$(dj .gest.pointer.x)" "$(dj .gest.pointer.y)")
      echo "$px,$py,0" >"$SIMKEYS_MOUSE"
    else
      sk "mmove:$(echo "$sx + 3" | bc),$(echo "$sy + 3" | bc)" sleep:150 >/dev/null
    fi
  done
  inconclusive "the mouse would not settle within $tol of ($x, $y) (the page last saw it at $(djc .gest.pointer))"
}
g_folio() {
  export SIMKEYS_MOUSE="$BASE/mouse-at"
  home fresh; settle
  mouse_home
  sk f12 >/dev/null
  dump_until 5 "F12 focuses row A" '.touch.focusId != null'
  local a b c; a=$(dj .touch.focusId)
  b=$(jq -c --arg a "$a" '[.gest.rows[] | select(.id != $a and .depth == 2)][2]' "$BASE/dom.json")
  c=$(jq -c --arg a "$a" '[.gest.rows[] | select(.id != $a and .depth == 2)][5]' "$BASE/dom.json")
  local bx by btol; read -r bx by < <(C "$(printf '%s' "$b" | jq -c .text)")
  btol=$(printf '%s' "$b" | jq -r '.row.h / 2 - 3')
  mouse_onto "$bx" "$by" "$btol"
  note "folio: hovering B: finger $(dj .touch.finger), B's actions $(dj .touch.rowActions.pointer), A's $(dj .touch.rowActions.focused)"
  expect "with the trackpad over B: hover mode (finger mode off), B's ⋯ shown by the hover, A's at rest" "[ \"\$(dj .touch.finger)\" = false ] && [ \"\$(dj .touch.rowActions.pointer)\" = 1 ] && [ \"\$(dj .touch.rowActions.focused)\" = 1 ]"
  local cid x y n; cid=$(printf '%s' "$c" | jq -r .id)
  read -r x y < <(C "$(printf '%s' "$c" | jq -c .text)")
  n=$(jl_count)
  sk "tap:$(R "$x" "$y")" sleep:600 >/dev/null
  dump
  local downs strays; downs=$(python3 "$H" all-since "$(jl)" "$n" compat | jq '[.[] | select(.event == "mousedown" and (.phantom | not))] | length')
  strays=$(python3 "$H" all-since "$(jl)" "$n" pointermove | jq '[.[] | select(.pointerType == "mouse")] | length')
  record "folio: the stray mouse pointermoves in the 600 ms after a finger tap: $strays"
  expect "ONE finger tap on row C's text focuses C, with exactly one non-phantom compat mousedown" "[ \"\$(dj .touch.focusId)\" = '$cid' ] && [ '$downs' = 1 ]"
  expect "…and 600 ms later finger mode is still on" "[ \"\$(dj .touch.finger)\" = true ]"
  sk f11 sleep:300 >/dev/null
  # A focused again, B hovered, then ONE finger tap on A's ⋯.
  sk f12 >/dev/null
  dump_until 5 "F12 focuses row A" '.touch.focusId != null'
  a=$(dj .touch.focusId)
  b=$(jq -c --arg a "$a" '[.gest.rows[] | select(.id != $a and .depth == 2)][2]' "$BASE/dom.json")
  read -r bx by < <(C "$(printf '%s' "$b" | jq -c .text)")
  btol=$(printf '%s' "$b" | jq -r '.row.h / 2 - 3')
  mouse_onto "$bx" "$by" "$btol"
  local m; m=$(jq -c --arg id "$a" '[.shell.rowMenus[] | select(.id == $id)][0]' "$BASE/dom.json")
  [ "$m" != null ] || inconclusive "A's ⋯ is not on screen"
  read -r x y < <(C "$m")
  sk "tap:$(R "$x" "$y")" sleep:800 >/dev/null
  dump
  expect "ONE finger tap on the focused row's ⋯ (the trackpad over another row) opens its menu" "[ \"\$(dj .shell.menu.open)\" = true ]"
  shot 10-folio-first-tap
  sk escape >/dev/null
  sleep 0.5
  mouse_onto "$bx" "$(echo "$by + 30" | bc)" 12
  local cleared=false
  dump; [ "$(dj .touch.finger)" = false ] && cleared=true
  [ "$cleared" = true ] || { sleep 0.3; dump; [ "$(dj .touch.finger)" = false ] && cleared=true; }
  expect "the trackpad's next move (over 400 ms after the finger) clears finger mode within two dumps" "[ '$cleared' = true ]"
  sk nomouse >/dev/null
}

# ---- the run --------------------------------------------------------------------------------
body() {
  local name runtime
  name=$(xcrun simctl list devices | sed -n "s/^ *\(.*\) ($U) .*/\1/p" | head -1)
  runtime=$(xcrun simctl list devices | awk -v u="($U)" '/^-- /{rt=$0} index($0,u){print rt; exit}' | sed 's/^-- \(.*\) --$/\1/')
  say "Phase 11 check — app $(basename "$APP") built from $SHA, simulator $U ($name, $runtime), store leaf $LEAF"
  say "gating: ${GATING[*]}${BASELINE:+ — the M11.0 BASELINE: every check runs}${ONLY:+ — only: $ONLY}"
  echo "app $APP, built from $SHA; simulator $U ($name, $runtime); store $LEAF; gating ${GATING[*]}; $(date)" >>"$EV/evidence.txt"
  say "--- build the driver"
  swiftc -O "$REPO/scripts/simkeys.swift" -o "$SIMKEYS" 2>&1 | grep -v warning || true
  [ -x "$SIMKEYS" ] || fail "simkeys did not build"
  : >"$EV/app-log.txt"
  xcrun simctl spawn "$U" log stream --style compact \
    --predicate 'process == "PromptFlow" AND (eventMessage CONTAINS "[pf-shell" OR eventMessage CONTAINS "[pf-touch")' >>"$EV/app-log.txt" 2>/dev/null &
  LOGPID=$!
  sleep 2
  # P0 and P0b decide whether anything below can be judged: their failures end the run.
  local rc=0
  run_group launch g_launch
  [ -f "$BASE/installed" ] && INSTALLED=1
  [ -f "$BASE/data" ] && { DATA=$(cat "$BASE/data"); STORE="$DATA/$LEAF"; }
  [ -f "$BASE/cal" ] && CAL=$(cat "$BASE/cal")
  if [ "$(result launch)" != pass ]; then
    say "the launch did not pass — nothing below can be judged"
    if [ "$(result launch)" = INCONCLUSIVE ]; then rc=2; else rc=1; fi
  else
    run_group harness g_harness
    if [ "$(result harness)" != pass ]; then
      say "the harness's finger did not reach the page — nothing below can be judged"
      rc=2
    else
      run_group pan-threshold g_pan_threshold record
      run_group two-finger g_two_finger
      run_group first-tap g_first_tap
      run_group row-menu g_row_menu
      run_group reorder g_reorder
      run_group cells g_cells
      run_group scroll g_scroll
      run_group zoom g_zoom
      run_group swipe g_swipe
      run_group pane g_pane
      run_group haptic g_haptic
      run_group folio g_folio
    fi
  fi
  rc=$(judge "$rc")
  [ -f "$EV/variants.txt" ] && cat "$EV/variants.txt" >>"$EV/evidence.txt"
  [ -f "$EV/pan-threshold.txt" ] && echo "pan threshold T: $(cat "$EV/pan-threshold.txt")" >>"$EV/evidence.txt"
  # What the arena decided, press by press, and the claims whose press ended before their frame.
  if [ -n "${DATA:-}" ] && [ -f "$DATA/spike.jsonl" ]; then
    echo "late traces: $(python3 "$H" all-since "$(jl)" 0 touch | jq -c '[.[] | select(.claim == "late")]')" >>"$EV/evidence.txt"
    echo "belt ate: $(python3 "$H" all-since "$(jl)" 0 touch | jq -c '[.[] | select(.claim == "belt") | .event]')" >>"$EV/evidence.txt"
    echo "decisions: $(python3 "$H" all-since "$(jl)" 0 touch | jq -c 'group_by(.claim) | map({(.[0].claim): length}) | add // {}')" >>"$EV/evidence.txt"
    echo "contextmenu: $(python3 "$H" all-since "$(jl)" 0 contextmenu | jq length)" >>"$EV/evidence.txt"
  fi
  echo
  say "--- summary"
  cat "$EV/summary.txt"
  if [ -n "$BASELINE" ]; then
    {
      echo "M11.0 — the Phase 11 check on the build before any product change ($SHA), every check judged."
      echo "Expected to FAIL (each a discriminating check): first-tap (the focused row's ⋯ needs two taps; the row-text tap only if swallowed too), row-menu (no menu; the hold selects a word), reorder in every variant, cells (but its tap below a list's last row), scroll, swipe, pane, folio. Expected to PASS (guards): launch, harness, zoom, reorder's glyph TAP drill, cells' tap below a list's last row. A check that passes here where it was expected to fail is non-discriminating."
      echo
      cat "$EV/summary.txt"
      echo
      cat "$EV/checks.txt"
    } >"$EV/m11.0-judgement.txt"
  fi
  if [ -n "$SAVE_SHOTS" ] && [ "$rc" = 0 ]; then
    say "--- the shots, downscaled, into docs/mobile/phase11/"
    save_shots
  fi
  echo
  verdict "$rc"
  PASSED=1
  return "$rc"
}

# judge RC — the run's code from the gating groups' results, unless the body already decided (RC not
# 0): FAIL beats INCONCLUSIVE beats pass; a gating group `not run` is INCONCLUSIVE; a partial run
# (PF_TOUCH_GROUPS) is never green.
judge() {
  local rc=$1 g
  if [ "$rc" = 0 ]; then
    for g in "${GATING[@]}"; do
      case "$(result "$g")" in
        pass|record) ;;
        INCONCLUSIVE) [ "$rc" = 1 ] || rc=2 ;;
        "not run") [ "$rc" = 1 ] || rc=2 ;;
        *) rc=1 ;;
      esac
    done
    [ -z "$ONLY" ] || { [ "$rc" = 1 ] || rc=2; }
  fi
  echo "$rc"
}
verdict() {
  case "$1" in
    0) echo "PHASE 11 CHECK PASSED (gating: ${GATING[*]})" ;;
    2) echo "PHASE 11 CHECK INCONCLUSIVE — re-run it, never count it" ;;
    *) echo "PHASE 11 CHECK FAILED" ;;
  esac
}

# PF_TOUCH_SELFTEST's body: no simulator, no app — the REAL run_group, judge, verdict and EXIT trap.
selftest() {
  local v="${SELFTEST%%:*}" arg="${SELFTEST#*:}" g rc=0
  case "$v" in
    summary)
      for g in "${ALL_GROUPS[@]}"; do
        if [ -f "$arg/result.$g" ]; then cp "$arg/result.$g" "$BASE/result.$g"; fi
        printf '%-14s %s%s\n' "$g" "$(result "$g")" "$(gating "$g" && echo '  (gating)')" >>"$EV/summary.txt"
      done
      [ -f "$arg/only" ] && ONLY=$(cat "$arg/only") ;;
    group)
      st_group() {
        case "$arg" in
          pass) ok "self-test: a group that passes" ;;
          fail) fail "self-test: a group's gate failed" ;;
          inconclusive) inconclusive "self-test: a group that cannot be judged" ;;
          abort:*) (exit "${arg#abort:}") ;;
        esac
      }
      for g in "${GATING[@]}"; do run_group "$g" st_group; done ;;
    # The body ending early: 0 by an `exit` (no end reached), anything else as a tool failing under
    # `set -e` does.
    top) if [ "$arg" = 0 ]; then exit 0; fi; (exit "$arg") ;;
    pass)
      sleep "$arg"
      for g in "${GATING[@]}"; do echo pass >"$BASE/result.$g"; done ;;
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
save_shots() {
  local out="$REPO/docs/mobile/phase11" s total
  mkdir -p "$out"
  rm -f "$out"/[0-9][0-9]-*.png
  while read -r s; do
    case "$s" in 0[1-9]-*|10-*) python3 "$H" shrink "$EV/$s.png" "$out/$s.png" ;; esac
  done <"$SHOTS_FILE"
  total=$(cat "$out"/[0-9][0-9]-*.png 2>/dev/null | wc -c | tr -d ' ')
  [ "$total" -le "$SHOTS_BUDGET" ] || fail "the saved shots are $total bytes, over the $SHOTS_BUDGET budget — each re-save is permanent history"
  local name runtime
  name=$(xcrun simctl list devices | sed -n "s/^ *\(.*\) ($U) .*/\1/p" | head -1)
  runtime=$(xcrun simctl list devices | awk -v u="($U)" '/^-- /{rt=$0} index($0,u){print rt; exit}' | sed 's/^-- \(.*\) --$/\1/')
  {
    echo "# Phase 11 — fingers on the outline, in the iPad simulator"
    echo
    echo "Screenshots from \`scripts/sim-touch-check.sh --save-shots\` (the Phase 11 check), taken of a debug build of \`$SHA\` in the $name simulator ($runtime) on a throwaway demo-seeded store, at half size as 128-colour palette PNGs. The full-resolution shots, the transcript and the evidence stay in \`target/sim-touch-check/<ts>/\`."
    echo
    while read -r s; do
      case "$s" in
        01-focused-row-controls) echo "- \`01-focused-row-controls.png\` — one finger tap on an unfocused row's text focused it; the focused row shows its +, zoom and ⋯." ;;
        02-row-menu-first-tap) echo "- \`02-row-menu-first-tap.png\` — ONE tap on that row's ⋯ opened the row menu." ;;
        03-long-press-menu) echo "- \`03-long-press-menu.png\` — a 700 ms hold on a row's text opened the SPARC Design System's Row Actions Menu at the press point, its tail on the finger." ;;
        04-lift) echo "- \`04-lift.png\` — a 500 ms hold on a note's glyph lifted it: the row dimmed, the ghost above-right of the finger, the drop marker." ;;
        05-drag) echo "- \`05-drag.png\` — the lifted note dragged three rows down, the marker following." ;;
        06-after-swipe-back) echo "- \`06-after-swipe-back.png\` — after a rightward swipe from the outline's leading edge: back one level." ;;
        07-pane-lift) echo "- \`07-pane-lift.png\` — a focus pane member lifted by a hold on its handle, dragged up, the marker at its gap." ;;
        08-grip-resize) echo "- \`08-grip-resize.png\` — a finger on the grip's cell widening the sidebar, the resizing look on." ;;
        09-editor-long-press) echo "- \`09-editor-long-press.png\` — a hold inside the live editor: no in-app menu (the system's long-press)." ;;
        10-folio-first-tap) echo "- \`10-folio-first-tap.png\` — with the simulator's mouse hovering another row (the folio), ONE finger tap on the focused row's ⋯ opened its menu." ;;
      esac
    done <"$SHOTS_FILE"
  } >"$out/README.md"
  ok "$(ls "$out"/*.png | wc -l | tr -d ' ') shots ($(du -sh "$out" | cut -f1)) and README.md in docs/mobile/phase11/"
}

# The body runs in THIS shell, so the EXIT trap sees what it set up. Its last command is one line,
# so a save to this file mid-run never has bash read stray text (Phase 3's lesson).
exec > >(tee "$BASE/transcript.log") 2>&1
exec 3>&1
{ if [ -n "$SELFTEST" ]; then selftest; else body; fi; exit $?; }
