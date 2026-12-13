#!/bin/bash
# The Phase 8 check, UNATTENDED: the mobile sync client in the iPad SIMULATOR against a fresh
# LOCAL playground hub — never Ryan's store, keychain, hub or devices. Exit 0 or 1.
#
#   PF_SIM_APP=<a DEBUG simulator .app built from a worktree at the commit under test> \
#     scripts/sim-sync-check.sh
#
#   PF_SIM_UDID   the simulator (default 90246A0F-7BF0-4713-A9A5-B542E2FFD926, the iPad Pro
#                 13-inch (M5), iOS 26.5); a physical device's id is refused
#   PF_SIM_SHA    the commit the app was built from (recorded in the transcript)
#   PF_SIM_PHONE=1  Phase 13's phone mode (design-p13 §8.3, 13.4's rehearsal): the check CREATES its
#                 own iPhone Air device (iOS 26.5, `pf-p13s-<ts>`) instead of using PF_SIM_UDID —
#                 which, set beside it, is a refusal (exit 2) — and deletes it in its clean-up; the
#                 built app's orientation keys read with plutil before it installs (the phone check's
#                 `plist` reads); iOS's slide-to-type card suppressed before the first keyboard; a
#                 fresh device's system banner waited out over the Air's TopBar rows (from
#                 docs/mobile/phase13/phone-pages.sim.json's Air row; none there is a refusal) before
#                 calibrating, a timeout exit 2; calibration taps at phone ratios, and a tap that never
#                 reached the page exit 2 when the TopBar band reads light (a banner, or Settings in
#                 front), FAILED when dark; step 12 asserts two devices labelled "iPhone" (model
#                 iPhone…). Without it every step, rail and clean-up is as before.
#
# What it drives, each line `ok:` or `FAILED:` (then exit 1):
#   1  a playground hub and a Mac device (L, B with 60 children, X), seeded;
#   2  a first run: an empty store, the pairing screen, no sync key at all;
#   3  six wrong codes pasted (not a code, damaged, a wrong bearer, a reset hub, a remote
#      URL, an unreachable hub): each refused in its own words, the field empty, nothing
#      written to the store, no device on the hub;
#   4  the right code: joined, folded (only L B X), the store verified field for field
#      against the hub, the code cleared off the simulator's pasteboard;
#   4b the NON-TRIVIAL join (attack-security M5 — the real iPad holds ~11k demo nodes): a
#      second store with PROMPTFLOW_DEMO_SEED, pasted in Settings, ASKED with its counts,
#      something else copied while the ask is up — and still on the pasteboard after the
#      Join (the clear is keyed to the PASTE), confirmed, backed up (a whole-store document
#      holding every node), wiped, joined — and relaunched with the demo seed again, which
#      is now ignored (attack-security M4);
#   5  an edit typed in the simulator reaches the Mac;
#   6  a Mac edit reaches the simulator at the 15 s poll;
#   7  (poll 600) a background flush pushes an edit typed just before Home; a Mac edit made
#      while in the background arrives on the RETURN, not at a poll;
#   8  (poll 600) Sync Now, discriminating: still old 6 s after the Mac's edit, new within
#      6 s of the tap;
#   2  …and the app's data directory carries the exclude-from-backup attribute;
#   9  the keychain round trip: a reinstall over the app, and a store carried into a NEW
#      container (uninstall, install, copy back), both still sync;
#   10 trouble (the hub down, two failures: the red indicator, "Waiting to send 1"), then
#      the conflicts flag (the simulator's older edit kept as "replaced");
#   11 the hold: L and B deleted as a block (62 nodes), the popover says what it would kill
#      and the limit, /stats shows 62 held, two taps send it;
#   12 the hub's view (/health, /stats); 13 privacy (no code, no bearer, no masked key
#      leaked — in every file swept, each of which must exist and hold something, the
#      app's WHOLE unified log among them, not only its trace; the recorder's private targets masked — key, signature, no code, no matrix
#      row — and, after steps 3 and 4b, no signature of a key pressed into the pairing
#      field in its `seen` map).
#
#   14 clean-up: each store leaf launched once more on an empty store, so the app's own
#      launch clean-up removes this run's keychain items (it says how many), then the app
#      uninstalled and the scratch directory removed — on a failure too, best effort.
#
# Evidence: target/sync-playground/sim-check-<ts>/ — transcript.log, NN-*.png, app-log.txt
# (the [pf-sync] trace, read from the simulator's unified log: tauri routes stderr there, so
# `simctl launch --stderr=` gets nothing), app-log-all.txt (EVERYTHING the app logged — the
# privacy sweep's widest net: `[js:…]` lines, panics, any eprintln), spike.jsonl,
# health.json, stats.json, verify.txt, latencies.txt, wrong-codes.txt. Codes are never
# printed — only their length. A FAILED line and the evidence path go to the transcript
# whatever was redirected when they happened (fd 3).
#
# Rails: refuses any *ALLOW_REMOTE_SYNC in the environment; unsets every inherited
# SIMCTL_CHILD_* (a demo seed from an earlier pass would add 11k nodes); refuses while
# Simulator.app runs (its pasteboard sync would carry codes onto this Mac's pasteboard and
# through Universal Clipboard — attack-security m7) — at the start and again before every
# write or read of the simulator's pasteboard; refuses an app that is not the mobile
# bundle, or not a debug build (the trace must say `launch identity=ns:`); never opens
# Simulator.app; the playground refuses SPARC's and the production hub's ports.
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BUNDLE=com.ryandiv.promptflow-mobile
PHONE="${PF_SIM_PHONE:-}"
case "$PHONE" in ""|1) ;; *) printf 'sim-sync-check: PF_SIM_PHONE is 1 or unset\n' >&2; exit 2 ;; esac
# Phase 13's phone mode never takes a device: it creates its own (design-p13 §8.3).
if [ -n "$PHONE" ] && [ -n "${PF_SIM_UDID+x}" ]; then printf 'sim-sync-check: PF_SIM_PHONE=1 with PF_SIM_UDID set — the phone mode creates its own device\n' >&2; exit 2; fi
U="${PF_SIM_UDID:-90246A0F-7BF0-4713-A9A5-B542E2FFD926}"
APP="${PF_SIM_APP:?set PF_SIM_APP to a debug simulator build of the commit under test}"
SHA="${PF_SIM_SHA:-unknown}"
# Step 12's device label: the hub's view of the two simulator stores (`sync::label_for`).
DEV_LABEL=iPad
[ -z "$PHONE" ] || DEV_LABEL=iPhone

die() { printf 'sim-sync-check: %s\n' "$*" >&2; exit 2; }

# ---- rails (judged before anything starts) ---------------------------------------------
# On grep's own status: as `env | grep -q … && die`, under pipefail, `env` took SIGPIPE when grep
# stopped reading at its match with more than a pipe's worth still to write (a large
# environment), the pipeline failed, and `&& die` was skipped (Phase 2 review, T8). Names only,
# every one read.
if grep -q 'ALLOW_REMOTE_SYNC$' < <(compgen -e); then die "an ALLOW_REMOTE_SYNC variable is set — this check reaches nothing but a loopback hub"; fi
for v in $(env | sed -n 's/^\(SIMCTL_CHILD_[A-Za-z0-9_]*\)=.*/\1/p'); do unset "$v"; done
case "$U" in 4ACFB26F*|4CE17E70*|00008*) die "that is a physical device — the check runs only in a simulator" ;; esac
[ -n "$PHONE" ] || xcrun simctl list devices | grep -q "($U)" || die "no simulator $U"
if pgrep -x Simulator >/dev/null; then die "Simulator.app is running — quit it first (its pasteboard sync would put pairing codes on this Mac's pasteboard)"; fi
PAGES_FILE="$REPO/docs/mobile/phase13/phone-pages.sim.json"
if [ -n "$PHONE" ]; then
  # Xcode 27's Device Hub runs as DeviceHub.app/Contents/MacOS/DevicesTrampoline (and DeviceHub): no
  # process is named "Device Hub", so its executables' path is what is matched (step 15.1).
  if pgrep -f '/DeviceHub\.app/Contents/MacOS/' >/dev/null; then die "Device Hub is running — quit it first"; fi
  # The banner band: the Air's TopBar rows, from the committed page (design-p13 §8.3).
  jq -e '[.pages[] | select(.device == "iPhone Air")] | length == 1' "$PAGES_FILE" >/dev/null 2>&1 || die "no iPhone Air row in $PAGES_FILE (the phone check's --commit-pages writes it)"
  BAND_Y0=$(jq -r '[.pages[] | select(.device == "iPhone Air")][0] | .safe.top / .frame.h' "$PAGES_FILE")
  BAND_Y1=$(jq -r '[.pages[] | select(.device == "iPhone Air")][0] | (.safe.top + 44) / .frame.h' "$PAGES_FILE")
  U=""
fi
for t in jq sqlite3 swiftc python3 sips; do command -v "$t" >/dev/null || die "this needs $t"; done
[ -d "$APP" ] || die "no app at $APP"
[ "$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$APP/Info.plist")" = "$BUNDLE" ] || die "$APP is not $BUNDLE"

TS=$(date +%Y%m%d-%H%M%S)
LEAF="pf8-$TS.sqlite"
LEAF2="pf8-demo-$TS.sqlite"
[[ "$LEAF" =~ ^[A-Za-z0-9._-]+$ && "$LEAF2" =~ ^[A-Za-z0-9._-]+$ ]] || die "store leaf names"
BASE=$(mktemp -d "${TMPDIR:-/tmp}/pf-sim-check.XXXXXX")
BASE=$(cd "$BASE" && pwd -P)
EV="$REPO/target/sync-playground/sim-check-$TS"
mkdir -p "$EV"
export PF_PLAYGROUND_DIR="$BASE/playground"
PG="$REPO/scripts/sync-playground.sh"
SIMKEYS="$BASE/pf-simkeys"
H="$BASE/h.py"
LOGPID=""
LOGPID2=""
INSTALLED=""
CLEARED=""

# Where a FAILED line and the evidence path go: the transcript, whatever stdout was
# redirected to when they happened (a `fail` inside `until_ok`'s condition runs with stdout
# on /dev/null). fd 3 is set to the transcript's tee once the body starts; until then it is
# this shell's stderr.
exec 3>&2

cleanup() {
  local code=$?
  set +e
  # The header promises 0 or 1 (and 2 for a refusal or the phone mode's INCONCLUSIVE, each said
  # where it exits): any other status the body stops with (a helper's crash — simkeys' SIGTRAP is
  # 133 —, simctl's 149) is the harness aborting, a FAILED run — said so, never passed through. A
  # signal's 143 / 130 stays.
  if [ "$code" != 0 ] && [ "$code" != 1 ] && [ "$code" != 2 ] && [ "$code" != 143 ] && [ "$code" != 130 ]; then
    echo "FAILED: the harness aborted (exit $code)" >&3
    code=1
  fi
  "$PG" down >/dev/null 2>&1
  [ -z "$U" ] || xcrun simctl terminate "$U" "$BUNDLE" >/dev/null 2>&1
  [ -n "${DATA:-}" ] && [ -f "$DATA/spike.jsonl" ] && cp "$DATA/spike.jsonl" "$EV/spike.jsonl" 2>/dev/null
  # Leave nothing of this run behind (on a failure too, best effort): its keychain items
  # (the app's own launch clean-up, one leaf at a time — an uninstall keeps them; it reads
  # the trace, so the log streams stop after it), the app, and the scratch directory with
  # the playground's bearer and the carried store. In a subshell: a `fail` in there must
  # not end this trap before the rest of it has run.
  if [ -n "$INSTALLED" ] && [ -z "$CLEARED" ]; then (forget_keychain lenient) >/dev/null 2>&1 3>&1; fi
  [ -n "$LOGPID" ] && kill "$LOGPID" 2>/dev/null
  [ -n "$LOGPID2" ] && kill "$LOGPID2" 2>/dev/null
  [ -n "$INSTALLED" ] && xcrun simctl uninstall "$U" "$BUNDLE" >/dev/null 2>&1
  # The phone mode's own device (its name says so; a shared one is never touched).
  if [ -n "$PHONE" ] && [ -n "$U" ] && xcrun simctl list devices | grep -q "pf-p13s-$TS ($U)"; then
    xcrun simctl shutdown "$U" >/dev/null 2>&1
    xcrun simctl delete "$U" >/dev/null 2>&1 && echo "device: pf-p13s-$TS ($U) deleted"
  fi
  echo "evidence: $EV" >&3
  sleep 0.5
  [ -f "$BASE/transcript.log" ] && cp "$BASE/transcript.log" "$EV/transcript.log"
  rm -rf "${BASE:?}"
  exit "$code"
}
trap cleanup EXIT

# ---- helpers (python for the JSON) ------------------------------------------------------
cat >"$H" <<'PY'
import json, sys
cmd = sys.argv[1]

def lines(path, since):
    try:
        with open(path, encoding="utf-8", errors="replace", newline="") as f:
            # "\n" only: str.splitlines() also breaks at U+2028 / U+2029, which JSON.stringify
            # leaves raw (the house rule since Phase 3; design-p13 §8.3, testability m10).
            out = f.read().split("\n")
            if out and out[-1] == "":
                out.pop()
    except FileNotFoundError:
        return []
    return out[since:]

def records(path, since):
    for l in lines(path, since):
        try:
            yield json.loads(l)
        except ValueError:
            pass

if cmd == "count":                     # count PATH
    print(len(lines(sys.argv[2], 0)))
elif cmd == "dom-since":               # dom-since PATH N → the last dom record after line N
    doms = [r for r in records(sys.argv[2], int(sys.argv[3])) if r.get("type") == "dom"]
    if not doms:
        sys.exit(1)
    print(json.dumps(doms[-1]))
elif cmd == "pointer-since":           # pointer-since PATH N → the first pointerdown after N
    for r in records(sys.argv[2], int(sys.argv[3])):
        if r.get("type") == "pointerdown":
            print(json.dumps(r))
            sys.exit(0)
    sys.exit(1)
elif cmd == "calibrate":               # calibrate R1x R1y P1json R2x R2y P2json → ax bx ay by
    r1x, r1y, p1, r2x, r2y, p2 = float(sys.argv[2]), float(sys.argv[3]), json.loads(sys.argv[4]), float(sys.argv[5]), float(sys.argv[6]), json.loads(sys.argv[7])
    ax = (p2["x"] - p1["x"]) / (r2x - r1x); bx = p1["x"] - ax * r1x
    ay = (p2["y"] - p1["y"]) / (r2y - r1y); by = p1["y"] - ay * r1y
    print(ax, bx, ay, by)
elif cmd == "tap-ratio":               # tap-ratio DOMJSON SEL ax bx ay by → "rx,ry"
    dom = json.loads(open(sys.argv[2]).read()); sel = sys.argv[3]
    ax, bx, ay, by = map(float, sys.argv[4:8])
    t = dom.get("targets", {}).get(sel)
    if not t:
        print(f"no {sel} on screen", file=sys.stderr); sys.exit(1)
    if not t.get("hit"):
        print(f"{sel} is covered at its centre", file=sys.stderr); sys.exit(1)
    cx, cy = t["x"] + t["w"] / 2, t["y"] + t["h"] / 2
    print(f"{(cx - bx) / ax:.4f},{(cy - by) / ay:.4f}")
elif cmd == "privacy":                 # privacy PATH → every private key masked (key, sig, no code, no matrix row), every private input empty
    keys = inputs = 0
    bad = []
    for r in records(sys.argv[2], 0):
        if r.get("target") != "private":
            continue
        if r.get("type") in ("keydown", "keyup"):
            keys += 1
            if r.get("key") != "•" or "code" in r or "keyCode" in r:
                bad.append(r)
            elif r.get("type") == "keydown" and (r.get("sig") != "•" or r.get("matrix") is not None):
                bad.append(r)
        elif r.get("type") in ("beforeinput", "input", "compositionstart", "compositionupdate", "compositionend"):
            inputs += 1
            if r.get("data") is not None:
                bad.append(r)
    print(f"{keys} private keys, {inputs} private inputs, {len(bad)} unmasked")
    sys.exit(1 if bad or keys == 0 else 0)
elif cmd == "band":                    # band BMP Y0 Y1 → the mean luminance of rows Y0–Y1 (fractions), x 30–70 %
    # The phone check's band (design-p13 §8.2 *A system banner*): every 4th pixel, each the mean of
    # the middle two of its sorted bytes (an alpha byte never reads as light).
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
    y0, y1 = float(sys.argv[3]), float(sys.argv[4])
    tot = cnt = 0
    for y in range(int(H * y0), max(int(H * y1), int(H * y0) + 1), 4):
        row = (H - 1 - y) if h > 0 else y
        base = off + row * stride
        for x in range(int(w * 0.30), int(w * 0.70), 4):
            px = sorted(b[base + x * n: base + x * n + n])
            tot += (px[0] + px[1] + px[2]) / 3 if n == 3 else (px[1] + px[2]) / 2
            cnt += 1
    print(round(tot / max(cnt, 1), 1))
elif cmd == "backup-nodes":            # backup-nodes FILE → the node count of a promptflow.outline document
    doc = json.load(open(sys.argv[2]))
    assert doc.get("format") == "promptflow.outline", doc.get("format")
    def n(xs):
        return sum(1 + n(x.get("children", [])) for x in xs)
    print(n(doc.get("roots", [])))
PY

say() { echo "$*"; }
ok() { echo "  ok: $*"; }
fail() { echo "FAILED: $*" >&3; exit 1; }
# Simulator.app syncs its pasteboard with this Mac's: a code put on the simulator's while it
# runs would land on the Mac's general pasteboard and through Universal Clipboard. Checked
# at the start and again here, before every write or read of the simulator's pasteboard.
no_simulator_app() { if pgrep -x Simulator >/dev/null; then fail "Simulator.app started during the check — its pasteboard sync would carry this onto the Mac's pasteboard"; fi; }
sim_pbcopy() { no_simulator_app; xcrun simctl pbcopy "$U"; }
# Into $PB, in THIS shell: inside a `$(…)` a refusal would only end that subshell.
sim_pbpaste() { no_simulator_app; PB=$(xcrun simctl pbpaste "$U"); }
sk() { "$SIMKEYS" "$U" "$@"; }
a() { "$PG" a "$@"; }
sq() { sqlite3 -readonly "$STORE" "$1"; }
sq2() { sqlite3 -readonly "$STORE2" "$1"; }
jl() { echo "$DATA/spike.jsonl"; }
jl_count() { python3 "$H" count "$(jl)"; }
trace_count() { wc -l <"$EV/app-log.txt" | tr -d ' '; }
trace_since() { tail -n +"$(($1 + 1))" "$EV/app-log.txt" | grep -E "$2"; }
shot() { xcrun simctl io "$U" screenshot "$EV/$1.png" >/dev/null 2>&1; }
container() {
  C=$(xcrun simctl get_app_container "$U" "$BUNDLE" data)
  DATA="$C/Library/Application Support/$BUNDLE"
  STORE="$DATA/$LEAF"
  STORE2="$DATA/$LEAF2"
}

# until_ok SECS LABEL CMD… — poll every 0.5 s; the elapsed seconds go to $ELAPSED.
until_ok() {
  local secs=$1 label=$2; shift 2
  local t0 now
  t0=$(python3 -c 'import time; print(time.time())')
  while true; do
    if eval "$*" >/dev/null 2>&1; then
      now=$(python3 -c 'import time; print(time.time())')
      ELAPSED=$(python3 -c "print(f'{$now - $t0:.1f}')")
      return 0
    fi
    now=$(python3 -c 'import time; print(time.time())')
    if python3 -c "import sys; sys.exit(0 if $now - $t0 > $secs else 1)"; then
      fail "$label (not within ${secs} s)"
    fi
    sleep 0.5
  done
}

# launch POLL [ENV=…] — the app on the check's store (the same env every time), a fresh
# process; waits for its trace's launch line and a first dump, then folds the spike panel.
launch_store() {
  local leaf=$1 poll=$2; shift 2
  local mark; mark=$(trace_count)
  env "$@" SIMCTL_CHILD_PROMPTFLOW_STORE="$leaf" SIMCTL_CHILD_PROMPTFLOW_SPIKE=1 \
    SIMCTL_CHILD_PROMPTFLOW_SYNC_TRACE=1 SIMCTL_CHILD_PROMPTFLOW_SYNC_POLL_SECS="$poll" \
    xcrun simctl launch --terminate-running-process "$U" "$BUNDLE" >/dev/null
  until_ok 30 "the app traces its launch" "trace_since $mark 'launch identity='"
  LAUNCH_MARK=$mark
  dump
  sk f9 >/dev/null
}
launch() { launch_store "$LEAF" "$@"; }
# Bring the running app back to the front (the same env, no new process).
resume() {
  SIMCTL_CHILD_PROMPTFLOW_STORE="$LEAF" SIMCTL_CHILD_PROMPTFLOW_SPIKE=1 SIMCTL_CHILD_PROMPTFLOW_SYNC_TRACE=1 \
    xcrun simctl launch "$U" "$BUNDLE" >/dev/null
}

# dump — F10, then the page's `dom` record into $BASE/dom.json. F10 is pressed again every
# 2 s: right after a launch the key can arrive before the spike harness has its handler.
dump() {
  local n i; n=$(jl_count)
  for i in $(seq 0 99); do
    [ $((i % 8)) = 0 ] && sk f10 >/dev/null
    sleep 0.25
    if python3 "$H" dom-since "$(jl)" "$n" >"$BASE/dom.json" 2>/dev/null; then return 0; fi
  done
  fail "the page answered no F10 dump"
}
dj() { jq -r "$1" "$BASE/dom.json"; }

# calibrate — two taps on empty screen, read back as pointerdowns: the screen-ratio → CSS-px
# map, per axis (the webview starts below the status bar).
# In the phone mode (design-p13 §8.3) the taps are the TopBar's empty middle and the first-run
# screen's empty bottom, (0.30, 0.10) and (0.70, 0.90); a tap that never reached the page reads the
# TopBar band in a fresh screenshot — light (over 80: a banner, or Settings in front after a tap on
# one) is INCONCLUSIVE, exit 2, the screenshot kept as cal-miss.png; dark is FAILED, as on the iPad.
calibrate() {
  local n p1 p2 r1=0.30 q1=0.62 r2=0.70 q2=0.82
  if [ -n "$PHONE" ]; then q1=0.10; q2=0.90; fi
  n=$(jl_count); sk "tap:$r1,$q1" >/dev/null; sleep 1
  p1=$(python3 "$H" pointer-since "$(jl)" "$n") || cal_miss 1
  n=$(jl_count); sk "tap:$r2,$q2" >/dev/null; sleep 1
  p2=$(python3 "$H" pointer-since "$(jl)" "$n") || cal_miss 2
  CAL=$(python3 "$H" calibrate "$r1" "$q1" "$p1" "$r2" "$q2" "$p2")
  ok "taps calibrated (css = a·ratio + b: $CAL)"
}
cal_miss() {
  local band=""
  if [ -n "$PHONE" ] && xcrun simctl io "$U" screenshot --type=bmp "$BASE/cal-miss.bmp" >/dev/null 2>&1; then
    band=$(python3 "$H" band "$BASE/cal-miss.bmp" "$BAND_Y0" "$BAND_Y1" 2>/dev/null || true)
    xcrun simctl io "$U" screenshot "$EV/cal-miss.png" >/dev/null 2>&1 || true
    if [ -n "$band" ] && awk -v l="$band" 'BEGIN { exit !(l > 80) }'; then
      echo "INCONCLUSIVE: calibration tap $1 never reached the page and the TopBar band reads light ($band: a system banner, or Settings in front) — re-run it, never count it (cal-miss.png)" >&3
      exit 2
    fi
  fi
  fail "calibration tap $1 never reached the page${band:+ (the TopBar band reads $band: dark)}"
}

# banner_wait — the phone mode's device is FRESH, the kind iOS 26.5 posts its "Ready for Apple
# Intelligence" banner on soon after boot (Phase 12's harness fix ceab1c2), over the TopBar where the
# first calibration tap lands. Wait until 30 s after the stamped boot AND four screenshots in a row
# read the Air's TopBar rows at 80 or below, up to 120 s after boot (then exit 2); the wait recorded.
banner_wait() {
  local bt now t dark=0 seen="" looks=0 band
  bt=$(cat "$BASE/boot_t")
  while :; do
    now=$(date +%s); t=$((now - bt))
    band=""
    if xcrun simctl io "$U" screenshot --type=bmp "$BASE/band.bmp" >/dev/null 2>&1; then band=$(python3 "$H" band "$BASE/band.bmp" "$BAND_Y0" "$BAND_Y1" 2>/dev/null || true); fi
    if [ -n "$band" ]; then
      looks=$((looks + 1))
      if awk -v l="$band" 'BEGIN { exit !(l > 80) }'; then dark=0; [ -n "$seen" ] || seen="$t s after boot (band $band)"; else dark=$((dark + 1)); fi
    else
      dark=0
    fi
    [ "$t" -ge 30 ] && [ "$dark" -ge 4 ] && break
    if [ "$t" -ge 120 ]; then
      echo "INCONCLUSIVE: a system banner was still over the TopBar $t s after boot (first seen ${seen:-?}) — re-run it, never count it" >&3
      exit 2
    fi
    sleep 0.5
  done
  rm -f "$BASE/band.bmp"
  ok "the banner wait: ${seen:-none seen} (watched to $t s after boot, $looks screenshot(s))"
}

# phone_plist — the built app's orientation keys, before it installs (the phone check's `plist`
# reads and status classification, design-p13 §4.2.0, §8.3): the iPhone key exactly Portrait, the
# iPad key the committed file's four, no ~iphone key; plutil's 0 with the exact JSON passes, its 1 on
# a required key is the product's FAIL, anything else exit 2.
phone_plist() {
  local out st want
  pl() { out=""; if out=$(plutil -extract "$1" json -o - "$2" 2>/dev/null); then st=0; else st=$?; fi; }
  pl UISupportedInterfaceOrientations "$APP/Info.plist"
  case "$st" in 0) [ "$out" = '["UIInterfaceOrientationPortrait"]' ] || fail "the built app's iPhone orientations are $out, not Portrait alone" ;; 1) fail "the built app has no UISupportedInterfaceOrientations" ;; *) echo "INCONCLUSIVE: plutil exited $st" >&3; exit 2 ;; esac
  pl 'UISupportedInterfaceOrientations~ipad' "$REPO/src-tauri/gen/apple/promptflow-tauri_iOS/Info.plist"; want=$out
  pl 'UISupportedInterfaceOrientations~ipad' "$APP/Info.plist"
  case "$st" in 0) [ -n "$want" ] && [ "$out" = "$want" ] || fail "the built app's iPad orientations are $out, the committed file's $want" ;; 1) fail "the built app has no UISupportedInterfaceOrientations~ipad" ;; *) echo "INCONCLUSIVE: plutil exited $st" >&3; exit 2 ;; esac
  pl 'UISupportedInterfaceOrientations~iphone' "$APP/Info.plist"
  case "$st" in 1) ;; 0) fail "the built app has a UISupportedInterfaceOrientations~iphone key ($out)" ;; *) echo "INCONCLUSIVE: plutil exited $st" >&3; exit 2 ;; esac
  ok "the built app's orientation keys: the iPhone Portrait alone, the iPad's four as committed, no ~iphone key"
}

# phone_device — the phone mode's OWN device: an iPhone Air on iOS 26.5, created as pf-p13s-<ts>,
# booted, its boot time stamped as `bootstatus -b` returns (the banner wait's clock), iOS's
# slide-to-type card suppressed before its first keyboard; deleted in the clean-up.
phone_device() {
  U=$(xcrun simctl create "pf-p13s-$TS" com.apple.CoreSimulator.SimDeviceType.iPhone-Air com.apple.CoreSimulator.SimRuntime.iOS-26-5) || { U=""; fail "could not create the phone mode's iPhone Air device"; }
  case "$U" in 4ACFB26F*|4CE17E70*|00008*|F9F6FD1C-5EB1-4BBD-B5E6-80DF4BCE31ED|EA4A6D89-20F0-4108-8ACE-2D23582A3C19) die "the created device's id is a refused one ($U)" ;; esac
  xcrun simctl bootstatus "$U" -b >/dev/null
  date +%s >"$BASE/boot_t"
  xcrun simctl ui "$U" appearance light >/dev/null 2>&1 || true
  xcrun simctl spawn "$U" defaults write com.apple.Preferences DidShowContinuousPathIntroduction -bool true >/dev/null 2>&1 || true
  ok "the phone mode's own device pf-p13s-$TS ($U) created and booted, the slide-to-type card suppressed"
}

# tapon SEL — a finger on SEL's centre; the page must say the pointerdown landed on SEL.
tapon() {
  local sel=$1 r n p hit
  dump
  r=$(python3 "$H" tap-ratio "$BASE/dom.json" "$sel" $CAL) || fail "cannot tap $sel"
  n=$(jl_count)
  sk "tap:$r" >/dev/null
  for _ in $(seq 1 12); do
    sleep 0.25
    p=$(python3 "$H" pointer-since "$(jl)" "$n") && break
  done
  [ -n "${p:-}" ] || fail "the tap on $sel never reached the page"
  hit=$(printf '%s' "$p" | jq -r '.hit')
  [ "$hit" = "$sel" ] || fail "the tap aimed at $sel landed on ${hit}"
  sleep 0.4
}

simtext() { sq "select text from nodes where id='$1'"; }
# seen_clean WHAT — the recorder's `seen` map (in the last dump) holds no signature of a key
# pressed only into the pairing field: ⌘V pasted every code there, so its signature must be
# absent — and the map must be there at all, or the check would test nothing.
seen_clean() {
  [ "$(dj '.seen | type')" = array ] || fail "the dump carries no recorder seen map"
  [ "$(dj '[.seen[] | select(test("KeyV"))] | length')" = 0 ] || fail "the recorder kept a key from the pairing field ($1): $(dj '.seen | join(" ")')"
  ok "the recorder kept no signature of $1 ($(dj '.seen | length') others seen)"
}
latency() { echo "$1: $2 s" >>"$EV/latencies.txt"; echo "  latency $1: $2 s"; }

body() {
  say "Phase 8 check — app $(basename "$APP") built from $SHA, simulator $U, store leaf $LEAF"
  say "--- build the hub, the driver and simkeys"
  "$PG" up 2>&1 | tail -1
  swiftc -O "$REPO/scripts/simkeys.swift" -o "$SIMKEYS" 2>&1 | grep -v warning || true
  [ -x "$SIMKEYS" ] || fail "simkeys did not build"
  local status_url hub_url bearer
  hub_url=$("$PG" info | sed -n 's/^url=//p')
  status_url=$("$PG" info | sed -n 's/^status_url=//p')
  bearer=$(cat "$("$PG" info | sed -n 's/^bearer_file=//p')")
  stats() { curl -s -m 5 "$status_url/stats"; }

  say "--- 1. the hub and the Mac: L, B (60 children), X, seeded"
  L=$(a add "PF8-L"); B=$(a add "PF8-B"); a add-tree "$B" 60; X=$(a add "PF8-X")
  a seed
  [ "$(curl -s -m 5 "$status_url/stats" | jq '.database.live_nodes')" = 63 ] || fail "the hub holds 63 nodes"
  ok "a seeded 63 nodes (L=$L B=$B X=$X)"
  CODE=$(a pair-code)
  ok "a's pairing code issued (${#CODE} characters)"

  say "--- 2. a first run"
  if [ -n "$PHONE" ]; then phone_plist; phone_device; else xcrun simctl bootstatus "$U" -b >/dev/null; fi
  xcrun simctl terminate "$U" "$BUNDLE" >/dev/null 2>&1 || true
  xcrun simctl uninstall "$U" "$BUNDLE" >/dev/null 2>&1 || true
  xcrun simctl install "$U" "$APP"
  container
  INSTALLED=1
  : >"$EV/app-log.txt"
  : >"$EV/app-log-all.txt"
  xcrun simctl spawn "$U" log stream --style compact \
    --predicate 'process == "PromptFlow" AND (eventMessage CONTAINS "[pf-sync" OR eventMessage CONTAINS "PROMPTFLOW_")' \
    >>"$EV/app-log.txt" 2>/dev/null &
  LOGPID=$!
  # …and EVERYTHING the app logs, for the privacy sweep: a code or a bearer could only leak
  # through a line the trace filter never admits (`[js:…]`, a panic, any eprintln).
  xcrun simctl spawn "$U" log stream --style compact --predicate 'process == "PromptFlow"' \
    >>"$EV/app-log-all.txt" 2>/dev/null &
  LOGPID2=$!
  sleep 2
  launch 15
  trace_since "$LAUNCH_MARK" 'launch identity=ns:[0-9a-f]+ poll=15 remote=0' >/dev/null || fail "not a debug build in the simulator (no 'launch identity=ns:… remote=0')"
  until_ok 10 "the network watch's baseline" "trace_since $LAUNCH_MARK 'net baseline'"
  [ "$(sq 'select count(*) from nodes')" = 0 ] || fail "a first run is empty"
  [ -z "$(sq "select key from settings where key like 'sync.%'")" ] || fail "a first run holds a sync key"
  [ "$(dj '.pairScreen')" = true ] && [ "$(dj '.rows | length')" = 0 ] || fail "the pairing screen, no rows"
  [[ "$(dj '.indicator.cls')" == *sync-indicator-unpaired* ]] || fail "the not-paired indicator"
  shot 01-first-run
  ok "empty, the pairing screen, the not-paired cloud, no sync key; trace: launch (ns, poll 15, remote=0) and the net baseline"
  # The app's data directory is kept out of backups (NSURLIsExcludedFromBackupKey): in the
  # simulator the attribute is the host directory's extended attribute.
  xattr -p com.apple.metadata:com_apple_backup_excludeItem "$DATA" >/dev/null 2>&1 \
    || fail "the app's data directory is not excluded from backups (no com_apple_backup_excludeItem on $DATA)"
  grep -q "could not keep the app's data out of backups" "$EV/app-log-all.txt" && fail "the app said it could not exclude its data from backups"
  ok "the app's data directory carries the exclude-from-backup attribute"
  [ -z "$PHONE" ] || banner_wait
  calibrate

  say "--- 3. wrong codes"
  local unreach; unreach=$("$REPO/src-tauri/target/debug/examples/sync_playground" free-ports 1)
  paste_code() { # paste_code VARIANT… → pastes, dumps
    if [ "$1" = "--text" ]; then printf '%s' "$2" | sim_pbcopy; else a pair-code "$@" | tr -d '\n' | sim_pbcopy; fi
    tapon .pair-input
    sk cmd+v >/dev/null
    sleep 2.5
    dump
  }
  local i=0 want variant msg
  while IFS='|' read -r want variant; do
    i=$((i + 1))
    # shellcheck disable=SC2086
    if [ "${variant%% *}" = "--text" ]; then paste_code --text "${variant#--text }"; else paste_code $variant; fi
    msg=$(dj '.texts.pairError // ""')
    printf '%s\t%s\n' "${variant%% *}" "$msg" >>"$EV/wrong-codes.txt"
    [[ "$msg" == *"$want"* ]] || fail "wrong code $i ($variant): expected '$want', got '$msg'"
    [ "$(dj '.pairValueLength')" = 0 ] || fail "wrong code $i: the code went INTO the field"
    [ -z "$(sq "select key from settings where key like 'sync.%'")" ] || fail "wrong code $i wrote a sync key"
    [ "$(sq 'select count(*) from nodes')" = 0 ] || fail "wrong code $i wrote nodes"
    [ "$(stats | jq '.devices | length')" = 1 ] || fail "wrong code $i left a device on the hub"
    shot "02-wrong-$i"
    ok "wrong code $i refused: $msg"
  done <<EOF
isn't a pairing code|--text hello world
damaged or incomplete|--tamper
refused this code's credentials|--wrong-bearer
has since been reset|--hub-id 00000000-0000-0000-0000-000000000000
localhost|--url https://pf-sync.example.invalid
could not reach the sync server|--url http://127.0.0.1:$unreach
EOF
  seen_clean "the six pastes into the pairing field"

  say "--- 4. the right code"
  printf '%s' "$CODE" | sim_pbcopy
  tapon .pair-input
  sk cmd+v >/dev/null
  until_ok 30 "joined with the hub's 63 nodes" \
    "[ \"\$(sq \"select value from settings where key='sync.mode'\")\" = join ] && [ \"\$(sq \"select value from settings where key='sync.bootstrapped'\")\" = 1 ] && [ \"\$(sq 'select count(*) from nodes')\" = 63 ]"
  latency "paste to joined" "$ELAPSED"
  sleep 1
  dump
  [ "$(dj '.rows | join(",")')" = "$L,$B,$X" ] || fail "the joined outline arrives folded: rows $(dj '.rows | length')"
  [ "$(dj '.pairValueLength // 0')" = 0 ] || fail "the code in the field"
  sim_pbpaste
  [ "$PB" != "$CODE" ] || fail "the code is still on the simulator's pasteboard"
  shot 03-joined-folded
  mkdir -p "$PF_PLAYGROUND_DIR/sim"
  rm -f "$PF_PLAYGROUND_DIR/sim/promptflow.sqlite"
  sqlite3 -readonly "$STORE" "VACUUM INTO '$PF_PLAYGROUND_DIR/sim/promptflow.sqlite'"
  "$PG" sim verify >"$EV/verify.txt" 2>&1 || { cat "$EV/verify.txt"; fail "the simulator's store differs from the hub"; }
  ok "joined: only L B X shown (B's 60 children folded), the code cleared off the pasteboard; $(cat "$EV/verify.txt")"

  say "--- 5. simulator → Mac"
  sk f12 "text: from-sim" >/dev/null
  until_ok 25 "the Mac has the simulator's edit" "a sync && a expect-text $L 'PF8-L from-sim'"
  latency "simulator edit to Mac" "$ELAPSED"
  ok "typed in the simulator, read on the Mac"

  say "--- 6. Mac → simulator at the 15 s poll"
  a edit "$X" "PF8-X mac-1"; a sync
  until_ok 25 "the simulator has the Mac's edit" "[ \"\$(simtext $X)\" = 'PF8-X mac-1' ]"
  latency "Mac edit to simulator (poll 15)" "$ELAPSED"
  ok "the Mac's edit arrived"

  say "--- 4b. the non-trivial join: an outline of its own, asked, backed up, replaced"
  launch_store "$LEAF2" 15 SIMCTL_CHILD_PROMPTFLOW_DEMO_SEED=1
  until_ok 30 "the demo outline" "[ \"\$(sq2 'select count(*) from nodes')\" -gt 10000 ]"
  local demo; demo=$(sq2 'select count(*) from nodes')
  tapon .sync-indicator
  tapon .sync-pop-row
  printf '%s' "$CODE" | sim_pbcopy
  tapon .pair-input
  sk cmd+v >/dev/null
  until_ok 15 "the in-app ask" "dump && [ -n \"\$(dj '.texts.pairAsk // empty')\" ]"
  local askt demo_grouped; askt=$(dj '.texts.pairAsk')
  demo_grouped=$(python3 -c "print(f'{$demo:,}')")   # the ask groups thousands (en_US: 11,040)
  [[ "$askt" == *"Replace this device's $demo_grouped nodes"* && "$askt" == *"the hub's 63 nodes"* && "$askt" == *"needs a Mac"* ]] || fail "the ask names the counts and the backup: $askt"
  [ "$(sq2 "select value from settings where key='sync.mode'")" = "" ] || fail "asking wrote the mode"
  seen_clean "the paste into the pairing field in Settings"
  shot 04b-ask
  # The user copies something of their own while the ask is up. The clear after the Join is
  # keyed to the PASTE's pasteboard count, so this must survive it (read again at "Replace
  # and pair", as it first was, the count matched this and the clear wiped it).
  local mine="copied while the ask was up $TS"
  printf '%s' "$mine" | sim_pbcopy
  tapon ".pair-ask .mini-btn-danger"
  until_ok 60 "the demo store joined" \
    "[ \"\$(sq2 \"select value from settings where key='sync.bootstrapped'\")\" = 1 ] && [ \"\$(sq2 'select count(*) from nodes')\" = 63 ]"
  # The newest: the first store's own Join wrote one too (of nothing — a Join always backs up).
  local backup; backup=$(ls -t "$DATA"/Archive/pre-join-*.json 2>/dev/null | head -1)
  [ -n "$backup" ] || fail "no pre-join backup in the app's Archive"
  [ "$(python3 "$H" backup-nodes "$backup")" = "$demo" ] || fail "the backup holds every node ($demo)"
  shot 04b-joined
  sleep 1
  sim_pbpaste
  [ "$PB" = "$mine" ] || fail "the clear after the Join wiped what was copied while the ask was up"
  ok "asked ($demo nodes vs the hub's 63), backed up whole to $(basename "$backup"), wiped, joined with 63; what was copied during the ask is still on the pasteboard"
  local m2; m2=$(trace_count)
  launch_store "$LEAF2" 15 SIMCTL_CHILD_PROMPTFLOW_DEMO_SEED=1
  sleep 4
  [ "$(sq2 'select count(*) from nodes')" = 63 ] || fail "a demo seed on a joined store must be ignored"
  trace_since "$m2" 'PROMPTFLOW_DEMO_SEED ignored' >/dev/null || fail "the app did not say it ignored the demo seed"
  ok "relaunched with PROMPTFLOW_DEMO_SEED: ignored on a joined store (63 nodes)"

  say "--- 7. the background flush, and the pull on return (poll 600)"
  launch 600
  until_ok 20 "the launch cycle" "trace_since $LAUNCH_MARK 'cycle Done'"
  local m7; m7=$(trace_count)
  sk f12 "text: bg" >/dev/null
  sleep 0.4
  xcrun simctl launch "$U" com.apple.Preferences >/dev/null
  until_ok 25 "the Mac has the edit flushed at Home" "a sync && a expect-text $L 'PF8-L from-sim bg'"
  latency "edit flushed at Home to Mac" "$ELAPSED"
  until_ok 10 "a resign-active flush" "trace_since $m7 'lifecycle WillResignActive -> Some\\(Flush\\)'"
  until_ok 10 "the app in the background" "trace_since $m7 'lifecycle DidEnterBackground -> Some\\(Background\\)'"
  until_ok 10 "a flush that sent" "trace_since $m7 'flush end Sent'"
  until_ok 10 "the background task ended" "trace_since $m7 'task end'"
  a edit "$X" "PF8-X bg-mac"; a sync
  sleep 2
  [ "$(simtext "$X")" != "PF8-X bg-mac" ] || fail "bg-mac arrived while the app was in the background (the step cannot discriminate)"
  local m7b; m7b=$(trace_count)
  resume
  until_ok 8 "the Mac's background-time edit on the RETURN (poll is 600)" "[ \"\$(simtext $X)\" = 'PF8-X bg-mac' ]"
  latency "return to pull (poll 600; after simctl launch returned)" "$ELAPSED"
  until_ok 5 "a foreground on return" "trace_since $m7b 'lifecycle (WillEnterForeground|DidBecomeActive) -> Some\\(Foreground\\)'"
  ok "flushed at Home (resign-active), backgrounded, the task ended; pulled on return"

  say "--- 8. Sync Now, discriminating (poll 600)"
  sleep 1
  a edit "$X" "PF8-X mac-2"; a sync
  sleep 6
  [ "$(simtext "$X")" != "PF8-X mac-2" ] || fail "mac-2 arrived with no Sync Now (the step cannot discriminate)"
  local m8; m8=$(trace_count)
  tapon .sync-indicator
  shot 05-popover-synced
  tapon .sync-pop-now
  until_ok 6 "Sync Now brings mac-2" "[ \"\$(simtext $X)\" = 'PF8-X mac-2' ]"
  latency "Sync Now to arrival (after the tap's 0.4 s settle)" "$ELAPSED"
  # (The unified log can split two threads' lines written in the same instant — "nudge Now"
  # and "step Cycle" once came out as one mangled entry — so the cycle is read off its
  # outcome line, written a moment later.)
  until_ok 5 "Now → a cycle in the trace" "trace_since $m8 'nudge Now' && trace_since $m8 'cycle (Done|Failed)'"
  shot 06-after-sync-now
  sk escape >/dev/null
  ok "still old after 6 s; new within ${ELAPSED} s of the tap"

  say "--- 9. the keychain round trip: reinstall, and a store in a NEW container"
  xcrun simctl terminate "$U" "$BUNDLE"
  xcrun simctl install "$U" "$APP"
  container
  launch 15
  a edit "$X" "PF8-X mac-3"; a sync
  until_ok 25 "synced after a reinstall over the app" "[ \"\$(simtext $X)\" = 'PF8-X mac-3' ]"
  ok "reinstalled over itself: the bearer read back, mac-3 arrived"
  xcrun simctl terminate "$U" "$BUNDLE"
  cp "$DATA/spike.jsonl" "$EV/spike-before-move.jsonl" || fail "no spike.jsonl to keep before the move"
  mkdir -p "$BASE/carry"
  local oldc="$C"
  cp "$DATA/$LEAF"* "$BASE/carry/"
  xcrun simctl uninstall "$U" "$BUNDLE"
  xcrun simctl install "$U" "$APP"
  container
  [ "$C" != "$oldc" ] || say "  (the container path came back the same)"
  mkdir -p "$DATA"
  cp "$BASE/carry/"* "$DATA/"
  launch 15
  a edit "$X" "PF8-X mac-4"; a sync
  until_ok 25 "synced from a NEW container" "[ \"\$(simtext $X)\" = 'PF8-X mac-4' ]"
  ok "a store carried into a new container ($( [ "$C" != "$oldc" ] && echo moved || echo same path)) found its keychain items and synced"

  say "--- 10. trouble, then the conflicts flag (poll 600)"
  launch 600
  until_ok 20 "the launch cycle" "trace_since $LAUNCH_MARK 'cycle Done'"
  "$PG" down >/dev/null
  sk f12 "text: simside" >/dev/null
  sleep 4
  tapon .sync-indicator
  tapon .sync-pop-now
  sleep 2.5
  dump
  [[ "$(dj '.indicator.cls')" == *sync-indicator-trouble* ]] || fail "two failures: the trouble indicator ($(dj '.indicator.cls'))"
  [[ "$(dj '.texts.popFacts // ""')" == *"Waiting to send 1"* ]] || fail "the popover says what is waiting: $(dj '.texts.popFacts')"
  shot 07-trouble
  sk escape >/dev/null
  a edit "$L" "PF8-L macside"
  "$PG" up >/dev/null 2>&1
  a sync
  tapon .sync-indicator
  tapon .sync-pop-now
  until_ok 15 "the simulator keeps its older edit as replaced" \
    "[ \"\$(sq \"select count(*) from sync_conflicts where cause='replaced' and lost_text like '%simside%'\")\" = 1 ]"
  [ "$(simtext "$L")" = "PF8-L macside" ] || fail "the newer Mac edit won"
  sk escape >/dev/null
  sleep 0.5
  dump
  [ "$(dj '.indicator.dot')" = true ] || fail "the amber dot"
  shot 08-conflicts-flag
  ok "hub down: the red indicator and 'Waiting to send 1'; back up: the simulator's older edit kept as replaced, the dot shown"

  say "--- 11. the hold"
  local m11; m11=$(trace_count)
  sk f12 sleep:300 shift+down sleep:300 backspace >/dev/null
  until_ok 20 "a 428 holding 62" "trace_since $m11 'hold kills=62 threshold=50'"
  tapon .sync-indicator
  sleep 2.2
  dump
  local holdt; holdt=$(dj '.texts.popHold // ""')
  [[ "$holdt" == *"You deleted 62 nodes here"* && "$holdt" == *"its limit is 50"* && "$holdt" == *"the Mac included"* ]] || fail "the hold's consequence: $holdt"
  [ "$(stats | jq '[.devices[].held_deletes] | max')" = 62 ] || fail "/stats shows 62 held"
  shot 09-hold
  tapon ".sync-pop-hold .mini-btn-danger"
  tapon ".sync-pop-hold .mini-btn-danger"
  until_ok 25 "the deletes reach the Mac" "a sync && a expect-gone $L && a expect-gone $B"
  until_ok 10 "the hold cleared on /stats" "[ \"\$(curl -s -m 5 $status_url/stats | jq '[.devices[].held_deletes] | max')\" = 0 ]"
  shot 10-after-confirm
  ok "62 held, said (kills, limit, the Mac included), two taps sent them"

  say "--- 12. the hub's view"
  curl -s -m 5 "$status_url/health" >"$EV/health.json"
  stats >"$EV/stats.json"
  jq -e '.service == "ok" and .database == "ok" and .apps == "ok"' "$EV/health.json" >/dev/null || fail "health: $(cat "$EV/health.json")"
  jq -e --arg l "$DEV_LABEL" '[.devices[] | select(.label == $l and (.model | startswith($l)))] | length == 2' "$EV/stats.json" >/dev/null || fail "two simulator devices as $DEV_LABEL / $DEV_LABEL*"
  jq -e 'all(.devices[]; .queued == 0)' "$EV/stats.json" >/dev/null || fail "a device still has something queued"
  jq -e '[.devices[].field_set] | unique | length == 1' "$EV/stats.json" >/dev/null || fail "field sets differ"
  jq -e '.integrity.orphan_repairs == 0' "$EV/stats.json" >/dev/null || fail "orphan repairs"
  ok "health ok; the two simulator stores report as $DEV_LABEL (model $(jq -r --arg l "$DEV_LABEL" '[.devices[] | select(.label == $l)][0].model' "$EV/stats.json")); nothing queued; one field set; no orphan repairs"

  say "--- 13. privacy"
  cp "$DATA/spike.jsonl" "$EV/spike.jsonl"
  local mid="${CODE:60:32}"
  for f in "$EV/spike.jsonl" "$EV/spike-before-move.jsonl" "$EV/app-log.txt" "$EV/app-log-all.txt" "$BASE/transcript.log" "$EV/health.json" "$EV/stats.json" "$EV/wrong-codes.txt"; do
    # A file that is not there, or empty, would pass every grep below without testing
    # anything (grep on a missing file exits 2, which `&& fail` reads as "not found").
    [ -s "$f" ] || fail "nothing to sweep in $(basename "$f")"
    grep -qi 'pfpair' "$f" && fail "a pairing code in $(basename "$f")"
    grep -qF "$mid" "$f" && fail "a piece of the code in $(basename "$f")"
    grep -qF "$bearer" "$f" && fail "the bearer in $(basename "$f")"
  done
  grep -q 'PF8-' "$EV/health.json" "$EV/stats.json" && fail "outline text on the status surface"
  cat "$EV/spike-before-move.jsonl" "$EV/spike.jsonl" >"$BASE/spike-all.jsonl" 2>/dev/null || true
  python3 "$H" privacy "$BASE/spike-all.jsonl" || fail "the recorder kept something typed into a private field"
  ok "no code, no piece of it, no bearer anywhere — $(wc -l <"$EV/app-log-all.txt" | tr -d ' ') lines of the app's whole log among the eight files; no outline text on the status surface; every key and input on the pairing field masked ($(python3 "$H" privacy "$BASE/spike-all.jsonl"))"

  say "--- 14. clean-up: this run's keychain items, the app, the scratch directory"
  forget_keychain
  CLEARED=1
  ok "both store leaves relaunched on an empty store: the app removed this run's keychain items ($FORGOT); the app and the scratch directory go as the check exits"

  echo
  cat "$EV/latencies.txt"
  echo "PHASE 8 CHECK PASSED"
}

# forget_keychain [lenient] — the app's own launch clean-up, once per store leaf: a store that
# is not paired and names no server removes its namespace's keychain items (and says how many
# in the trace). The namespace is the leaf, so an EMPTY store at the same leaf reaches this
# run's items; an uninstall would leave them in the simulator's keychain for good. A passing
# run requires an item removed per leaf; the trap's `lenient` pass (a run that failed before
# it paired has none) does not.
forget_keychain() {
  FORGOT=""
  local leaf mark n
  container
  for leaf in "$LEAF" "$LEAF2"; do
    xcrun simctl terminate "$U" "$BUNDLE" >/dev/null 2>&1 || true
    rm -f "${DATA:?}/${leaf:?}" "${DATA:?}/${leaf:?}-wal" "${DATA:?}/${leaf:?}-shm"
    mark=$(trace_count)
    SIMCTL_CHILD_PROMPTFLOW_STORE="$leaf" SIMCTL_CHILD_PROMPTFLOW_SYNC_TRACE=1 \
      xcrun simctl launch --terminate-running-process "$U" "$BUNDLE" >/dev/null
    until_ok 30 "the launch clean-up on an empty $leaf" "trace_since $mark 'launch keychain cleanup removed='"
    n=$(trace_since "$mark" 'launch keychain cleanup removed=' | sed -n 's/.*removed=\([0-9]*\).*/\1/p' | tail -1)
    [ "${1:-}" = lenient ] || [ "${n:-0}" -ge 1 ] || fail "the launch clean-up on $leaf removed nothing — this run's keychain item was not there to remove"
    FORGOT="${FORGOT:+$FORGOT, }$leaf: $n"
    # …and gone: the same leaf again finds nothing to remove.
    mark=$(trace_count)
    SIMCTL_CHILD_PROMPTFLOW_STORE="$leaf" SIMCTL_CHILD_PROMPTFLOW_SYNC_TRACE=1 \
      xcrun simctl launch --terminate-running-process "$U" "$BUNDLE" >/dev/null
    until_ok 30 "a second launch on $leaf" "trace_since $mark 'launch keychain cleanup removed=0'"
  done
  xcrun simctl terminate "$U" "$BUNDLE" >/dev/null 2>&1 || true
}

# The body runs in THIS shell (not a pipeline's subshell), so the EXIT trap sees what it
# set up — the log stream's pid, the app's data directory.
exec > >(tee "$BASE/transcript.log") 2>&1
exec 3>&1
body
