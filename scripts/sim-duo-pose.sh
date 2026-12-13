#!/bin/bash
# Put an iPhone Duo SIMULATOR into a pose, headlessly, with PromptFlow running on it (design-p15
# D15.1). simctl has no pose command; Xcode 27.3 beta's XCUIHinge does it from a UI test, so this
# builds scripts/duo-pose/ once (xcodegen, then `xcodebuild build-for-testing` into its ignored
# build/) and runs its one test with `test-without-building` for each move. The test ATTACHES to the
# running com.ryandiv.promptflow-mobile by bundle id and never launches or relaunches it; the pose
# persists after it ends.
#
#   scripts/sim-duo-pose.sh <udid> <pose>[,<orient>]
#
#   pose     closed | open | partial (= partial-inner) | partial-inner | partial-outer | <degrees> | -
#            (`-`: the hinge left as it is — only the orientation, the reading and the lit display)
#   orient   portrait | landscapeLeft | landscapeRight | upsideDown — the DEVICE's orientation, set
#            before the hinge moves (open + landscapeLeft is the inner display turned tall; the outer
#            display keeps the app's portrait lock); omitted: left as it is
#
#   PF_POSE_HOLD=<host file>   keep the last move's test open until that file exists (PF_POSE_HOLD_MAX
#                              seconds at most, default 900): the script returns once the pose is
#                              confirmed, the test still running, its pid in the JSON's `hold`
#   PF_DUO_POSE_OUT=<dir>      where the marks and xcodebuild logs go (default target/duo-pose/<ts>-<pid>/)
#   PF_X27_DEVELOPER_DIR       the Xcode 27 to use (default /Applications/Xcode-beta.app/Contents/Developer)
#
# THE PATH RULES (measured, understand-spike-a2): which display the app lands on depends on how the
# angle was reached, not on the angle alone.
#   - 0° and 180° are reached from at least 10° away: a request a few degrees from an end snaps the
#     reading to the end but leaves SpringBoard "partially open", and the next request for the end is
#     then a no-op. So an angle within 10° of an end is refused, and an end is approached through 90°
#     when the hinge reads within 10° of it (already AT it — within 0.5° — is no move at all).
#   - partial-inner (the app on the INNER display, part-folded) = 180° then 90°.
#   - partial-outer (the app on the OUTER display, part-folded) = 180° then 80°.
#   - <degrees> (10…170) is one direct move; which display that gives is reported, not expected.
# The orientation goes with the first test run, which also reads the hinge the path starts from.
#
# THE LIT DISPLAY, confirmed afterwards from the screen, never assumed: the displays are looked up in
# `simctl io <udid> enumerate` by their Default width — 1398 the outer panel, 2007 the inner (the port
# UUID for `--display`, the Screen ID for simkeys' SIMKEYS_SCREEN_ID) — and each is screenshot under a
# 25 s limit (some of the Duo's ports hang a screenshot). An unlit display is pure black; a lit one is
# not. closed and partial-outer expect the outer lit and the inner dark, open and partial-inner the
# reverse, re-read for up to 10 s while the scene lands.
#
# Prints ONE JSON line on stdout: {udid, pose, orient, from (degrees), path, angle, deviceOrient, app,
# lit, expect, lum: {outer, inner}, displays: {outer: {screen, uuid, w, h, scale}, inner: …}, out, hold}
# (w × h the panel's native pixels; ÷ scale its points).
# Exit 0 the pose set and its display confirmed; 1 a move failed (the test failed, the hinge did not
# reach the angle, the app stopped running) or the wrong display is lit; 2 a refusal: the arguments, a
# physical device's id, a device that is not a booted iPhone Duo of this check's own kind (a "SPARC …"
# device is other work's), PromptFlow not running on it, or no Xcode 27.
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DIR="$REPO/scripts/duo-pose"
BUILD="$DIR/build"
export DEVELOPER_DIR="${PF_X27_DEVELOPER_DIR:-/Applications/Xcode-beta.app/Contents/Developer}"
BUNDLE=com.ryandiv.promptflow-mobile
OUTER_W=1398
INNER_W=2007

die() { printf 'sim-duo-pose: %s\n' "$*" >&2; exit 2; }
say() { printf 'sim-duo-pose: %s\n' "$*" >&2; }
tl() { perl -e 'alarm shift; exec @ARGV' "$@"; }

[ $# -eq 2 ] || die "usage: sim-duo-pose.sh <udid> <closed|open|partial|partial-inner|partial-outer|<degrees>|->[,<orient>]"
U=$1
SPEC=$2
POSE=${SPEC%%,*}
ORIENT=""
[ "$SPEC" = "$POSE" ] || ORIENT=${SPEC#*,}
case "$U" in 4ACFB26F*|4CE17E70*|00008*) die "$U is a physical device's id — this drives simulators only" ;; esac
[[ "$U" =~ ^[0-9A-F]{8}-([0-9A-F]{4}-){3}[0-9A-F]{12}$ ]] || die "$U is not a simulator UDID"
case "$ORIENT" in ""|portrait|landscapeLeft|landscapeRight|upsideDown) ;; *) die "orientation $ORIENT is not portrait, landscapeLeft, landscapeRight or upsideDown" ;; esac
EXPECT=""
case "$POSE" in
  closed) EXPECT=outer ;;
  open) EXPECT=inner ;;
  partial|partial-inner) POSE=partial-inner; EXPECT=inner ;;
  partial-outer) EXPECT=outer ;;
  -) ;;
  *)
    [[ "$POSE" =~ ^[0-9]+(\.[0-9]+)?$ ]] || die "pose $POSE is not closed, open, partial, partial-inner, partial-outer, a number of degrees or -"
    if awk -v d="$POSE" 'BEGIN { exit !(d == 0) }'; then POSE=closed; EXPECT=outer
    elif awk -v d="$POSE" 'BEGIN { exit !(d == 180) }'; then POSE=open; EXPECT=inner
    elif awk -v d="$POSE" 'BEGIN { exit !(d > 180) }'; then die "${POSE}° is past flat open (180°)"
    elif awk -v d="$POSE" 'BEGIN { exit !(d < 10 || d > 170) }'; then
      die "${POSE}° is within 10° of an end: XCUIHinge snaps there and leaves SpringBoard part-open (ask for closed or open)"
    fi
    ;;
esac
[ -x "$DEVELOPER_DIR/usr/bin/xcodebuild" ] || die "no Xcode at $DEVELOPER_DIR (PF_X27_DEVELOPER_DIR)"
for t in jq python3 xcodegen; do command -v "$t" >/dev/null || die "this needs $t"; done

# The device: a booted iPhone Duo simulator, not another workspace's ("SPARC …").
DEV=$(xcrun simctl list devices -j | jq -c --arg u "$U" '[.devices[][] | select(.udid == $u)][0] // empty')
[ -n "$DEV" ] || die "no simulator $U"
case "$(jq -r .name <<<"$DEV")" in SPARC*) die "$U ($(jq -r .name <<<"$DEV")) belongs to other work" ;; esac
[ "$(jq -r .deviceTypeIdentifier <<<"$DEV")" = com.apple.CoreSimulator.SimDeviceType.iPhone-Duo ] || die "$U is a $(jq -r .deviceTypeIdentifier <<<"$DEV"), not an iPhone Duo"
[ "$(jq -r .state <<<"$DEV")" = Booted ] || die "$U is $(jq -r .state <<<"$DEV"), not booted"
# (read whole, then grep: `grep -q` closing the pipe early would fail it under pipefail)
LAUNCHD=$(xcrun simctl spawn "$U" launchctl list 2>/dev/null || true)
grep -q "UIKitApplication:$BUNDLE\[" <<<"$LAUNCHD" || die "$BUNDLE is not running on $U — launch it first (this never launches it)"

OUT="${PF_DUO_POSE_OUT:-$REPO/target/duo-pose/$(date +%Y%m%d-%H%M%S)-$$}"
mkdir -p "$OUT"
OUT=$(cd "$OUT" && pwd -P)
MARK="$OUT/marks.jsonl"
touch "$MARK"
H=$(mktemp "${TMPDIR:-/tmp}/pf-duo-pose.XXXXXX")
trap 'rm -f "$H"' EXIT

cat >"$H" <<'PY'
# -*- coding: utf-8 -*-
# sim-duo-pose.sh's helper: the display lookup, a screenshot's luminance, the path.
import json, struct, sys
cmd = sys.argv[1]
if cmd == "displays":            # displays ENUMERATE OUTER_W INNER_W → {outer: {screen, uuid, w, h, scale}, inner: …}
    ports, screens, cur, scr = [], [], None, None
    for raw in open(sys.argv[2], encoding="utf-8", errors="replace"):
        line = raw.strip()
        if line == "Port:":
            cur = {}; ports.append(cur); scr = None
        elif cur is not None and line.startswith("UUID:") and "uuid" not in cur:
            cur["uuid"] = line.split()[1]
        elif cur is not None and line.startswith("Class:"):
            cur["cls"] = line.split(":", 1)[1].strip()
        elif cur is not None and line.startswith("Default width:"):
            cur["w"] = int(line.split()[-1])
        elif cur is not None and line.startswith("Default height:"):
            cur["h"] = int(line.split()[-1])
        elif line.startswith("Screen ID:"):
            scr = {"screen": int(line.split()[-1])}; screens.append(scr)
        elif scr is not None and line.startswith("Pixel Size:"):
            a, b = line.split("{", 1)[1].rstrip("}").split(",")
            scr["w"], scr["h"] = int(a), int(b)
        elif scr is not None and line.startswith("Screen Type:"):
            scr["type"] = line.split(":", 1)[1].strip()
        elif scr is not None and line.startswith("Preferred UI Scale:"):
            scr["scale"] = float(line.split()[-1])
    out = {}
    for name, w in (("outer", int(sys.argv[3])), ("inner", int(sys.argv[4]))):
        p = [x for x in ports if x.get("cls") == "Display" and x.get("w") == w]
        s = [x for x in screens if x.get("w") == w and x.get("type") == "Integrated"]
        if len(p) != 1 or len(s) != 1:
            sys.exit(f"{len(p)} display port(s) and {len(s)} screen(s) {w} px wide (want one of each)")
        out[name] = {"screen": s[0]["screen"], "uuid": p[0]["uuid"], "w": p[0]["w"], "h": p[0].get("h"), "scale": s[0].get("scale")}
    print(json.dumps(out))
elif cmd == "lum":               # lum BMP → the mean and the max luminance (every 6th pixel each way)
    b = open(sys.argv[2], "rb").read()
    off = struct.unpack_from("<I", b, 10)[0]
    w, h = struct.unpack_from("<ii", b, 18)
    bpp = struct.unpack_from("<H", b, 28)[0]
    if bpp not in (24, 32):
        sys.exit(f"a {bpp}-bit BMP")
    n, H = bpp // 8, abs(h)
    stride = ((w * bpp + 31) // 32) * 4
    tot = cnt = mx = 0
    for y in range(0, H, 6):
        row = off + y * stride
        for x in range(0, w, 6):
            i = row + x * n
            l = (b[i] + b[i + 1] + b[i + 2]) / 3
            tot += l; cnt += 1
            if l > mx: mx = l
    print(f"{tot / max(cnt, 1):.2f} {mx:.0f}")
elif cmd == "path":              # path POSE FROM → the angles to set, in order
    pose, cur = sys.argv[2], float(sys.argv[3])
    def to_end(t):
        if abs(cur - t) <= 0.5: return []
        return [t] if abs(cur - t) >= 10 else [90, t]
    if pose == "closed": p = to_end(0)
    elif pose == "open": p = to_end(180)
    elif pose == "partial-inner": p = to_end(180) + [90]
    elif pose == "partial-outer": p = to_end(180) + [80]
    elif pose == "-": p = []
    else:
        d = float(pose)
        p = [] if abs(cur - d) <= 0.5 else [d]
    print(" ".join(f"{a:g}" for a in p))
PY

# ---- build once -----------------------------------------------------------------------------------
xctestrun() { { ls -t "$BUILD"/Build/Products/DuoPoseUITests_iphonesimulator*.xctestrun 2>/dev/null || true; } | head -1; }
XR=$(xctestrun)
if [ -z "$XR" ] || [ "$DIR/project.yml" -nt "$XR" ] || [ "$DIR/DuoPoseUITests/DuoPoseUITests.swift" -nt "$XR" ]; then
  mkdir -p "$BUILD"
  # One builder at a time (a check and a by-hand run may start together).
  for _ in $(seq 1 600); do mkdir "$BUILD/.lock" 2>/dev/null && break; sleep 0.5; done
  [ -d "$BUILD/.lock" ] || die "the pose driver's build lock $BUILD/.lock is held"
  trap 'rm -f "$H"; rmdir "$BUILD/.lock" 2>/dev/null || true' EXIT
  XR=$(xctestrun)
  if [ -z "$XR" ] || [ "$DIR/project.yml" -nt "$XR" ] || [ "$DIR/DuoPoseUITests/DuoPoseUITests.swift" -nt "$XR" ]; then
    say "building the pose driver (xcodegen, build-for-testing) into ${BUILD#"$REPO"/}"
    rm -rf "$BUILD/Build/Products"
    xcodegen generate --spec "$DIR/project.yml" --quiet >"$BUILD/xcodegen.log" 2>&1 || { say "xcodegen failed: $BUILD/xcodegen.log"; exit 1; }
    tl 600 xcodebuild build-for-testing -project "$DIR/DuoPose.xcodeproj" -scheme DuoPoseUITests \
      -destination 'generic/platform=iOS Simulator' -derivedDataPath "$BUILD" >"$BUILD/build-for-testing.log" 2>&1 \
      || { say "build-for-testing failed: $BUILD/build-for-testing.log"; exit 1; }
    XR=$(xctestrun)
    [ -n "$XR" ] || { say "build-for-testing left no .xctestrun in $BUILD/Build/Products"; exit 1; }
  fi
  rmdir "$BUILD/.lock" 2>/dev/null || true
  trap 'rm -f "$H"' EXIT
fi

# ---- the moves ------------------------------------------------------------------------------------
N=0
HOLD_PID=""
# run_test POSE ORIENT [HOLD] — one test run (a move, or a read when POSE is empty); its mark is the
# new last line of $MARK, into $LAST_MARK. Fails (exit 1) on a failed test or an error mark.
run_test() {
  local pose=$1 orient=$2 hold=${3:-} n0 rc log res i
  N=$((N + 1))
  log="$OUT/test-$N.log"; res="$OUT/test-$N.xcresult"
  rm -rf "$res"
  n0=$(wc -l <"$MARK" | tr -d ' ')
  local envs=(TEST_RUNNER_PF_POSE="$pose" TEST_RUNNER_PF_ORIENT="$orient" TEST_RUNNER_PF_POSE_MARK="$MARK")
  local run=(xcodebuild test-without-building -xctestrun "$XR" -destination "id=$U"
    -only-testing:DuoPoseUITests/DuoPoseUITests/testPose -resultBundlePath "$res")
  if [ -n "$hold" ]; then
    envs+=(TEST_RUNNER_PF_POSE_HOLD="$hold" TEST_RUNNER_PF_POSE_HOLD_MAX="${PF_POSE_HOLD_MAX:-900}")
    env "${envs[@]}" "${run[@]}" >"$log" 2>&1 </dev/null &
    HOLD_PID=$!
    for i in $(seq 1 240); do
      [ "$(wc -l <"$MARK" | tr -d ' ')" -gt "$n0" ] && break
      kill -0 "$HOLD_PID" 2>/dev/null || break
      sleep 0.5
    done
    rc=0
    [ "$(wc -l <"$MARK" | tr -d ' ')" -gt "$n0" ] || { kill -0 "$HOLD_PID" 2>/dev/null && rc=124 || { wait "$HOLD_PID" || rc=$?; }; }
  else
    if env "${envs[@]}" perl -e 'alarm shift; exec @ARGV' 240 "${run[@]}" >"$log" 2>&1 </dev/null; then rc=0; else rc=$?; fi
  fi
  LAST_MARK=$(tail -n +"$((n0 + 1))" "$MARK" | tail -1)
  local why=""
  [ -z "$LAST_MARK" ] || why=$(jq -r '.error // empty' <<<"$LAST_MARK" 2>/dev/null || echo "an unreadable mark")
  if [ "$rc" != 0 ] || [ -z "$LAST_MARK" ] || [ -n "$why" ]; then
    say "the pose test failed (xcodebuild $rc): ${why:-no mark written} — $log"
    exit 1
  fi
  [ -n "$hold" ] || rm -rf "$res"
}

# The first run: the orientation (when asked) and the angle the path starts from.
run_test "" "$ORIENT"
FROM=$(jq -r .angleDeg <<<"$LAST_MARK")
PATH_ANGLES=$(python3 "$H" path "$POSE" "$FROM")
say "from $(printf '%.1f' "$FROM")° to $POSE${ORIENT:+ ($ORIENT)}: path [${PATH_ANGLES:-no move}]"
set -- $PATH_ANGLES
if [ $# -eq 0 ] && [ -n "${PF_POSE_HOLD:-}" ]; then
  run_test "" "" "$PF_POSE_HOLD"
fi
while [ $# -gt 0 ]; do
  a=$1; shift
  if [ $# -eq 0 ] && [ -n "${PF_POSE_HOLD:-}" ]; then run_test "$a" "" "$PF_POSE_HOLD"; else run_test "$a" ""; fi
done
ANGLE=$(jq -r .angleDeg <<<"$LAST_MARK")
DEVICE_ORIENT=$(jq -r .orient <<<"$LAST_MARK")
APP_STATE=$(jq -r .state <<<"$LAST_MARK")

# ---- the lit display ------------------------------------------------------------------------------
tl 20 xcrun simctl io "$U" enumerate >"$OUT/enumerate.txt" 2>&1 || { say "simctl io enumerate failed or hung"; exit 1; }
DISPLAYS=$(python3 "$H" displays "$OUT/enumerate.txt" "$OUTER_W" "$INNER_W") || { say "the displays: $DISPLAYS"; exit 1; }
# lum NAME — that display's mean and max luminance, from a time-limited screenshot.
lum() {
  local uuid f
  uuid=$(jq -r ".$1.uuid" <<<"$DISPLAYS")
  f="$OUT/lum-$1.bmp"
  rm -f "$f"
  tl 25 xcrun simctl io "$U" screenshot --display="$uuid" --type=bmp "$f" >/dev/null 2>&1 || { echo "? ?"; return 0; }
  python3 "$H" lum "$f" 2>/dev/null || echo "? ?"
  rm -f "$f"
}
end=$(( $(date +%s) + 10 ))
while :; do
  read -r OM OX <<<"$(lum outer)"
  read -r IM IX <<<"$(lum inner)"
  LIT=$(awk -v om="$OM" -v im="$IM" 'BEGIN {
    if (om == "?" || im == "?") { print "unread"; exit }
    ol = om >= 2; od = om < 0.5; il = im >= 2; id = im < 0.5
    if (ol && id) print "outer"; else if (il && od) print "inner"; else if (ol && il) print "both"; else if (od && id) print "none"; else print "unclear" }')
  { [ -z "$EXPECT" ] && [ "$LIT" != unread ]; } && break
  [ "$LIT" = "$EXPECT" ] && break
  [ "$(date +%s)" -lt "$end" ] || break
  sleep 1.5
done

HOLD_JSON=null
[ -z "$HOLD_PID" ] || HOLD_JSON=$(jq -cn --arg f "$PF_POSE_HOLD" --argjson p "$HOLD_PID" '{file: $f, pid: $p}')
jq -cn --arg u "$U" --arg pose "$POSE" --arg orient "$ORIENT" --argjson from "$FROM" --arg path "$PATH_ANGLES" \
  --argjson angle "$ANGLE" --arg dorient "$DEVICE_ORIENT" --arg app "$APP_STATE" --arg lit "$LIT" --arg expect "$EXPECT" \
  --arg om "$OM" --arg im "$IM" --argjson displays "$DISPLAYS" --arg out "$OUT" --argjson hold "$HOLD_JSON" \
  '{udid: $u, pose: $pose, orient: (if $orient == "" then null else $orient end), from: ($from * 10 | round / 10),
    path: ($path | split(" ") | map(select(. != "") | tonumber)), angle: ($angle * 10 | round / 10), deviceOrient: $dorient,
    app: $app, lit: $lit, expect: (if $expect == "" then null else $expect end),
    lum: {outer: ($om | tonumber? // null), inner: ($im | tonumber? // null)}, displays: $displays, out: $out, hold: $hold}'
if [ "$LIT" = unread ]; then say "a display could not be read (a screenshot failed or hung)"; exit 1; fi
if [ -n "$EXPECT" ] && [ "$LIT" != "$EXPECT" ]; then say "$POSE wants the $EXPECT display lit and the other dark; the screens read $LIT (outer $OM, inner $IM)"; exit 1; fi
exit 0
