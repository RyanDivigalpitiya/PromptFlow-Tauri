#!/bin/bash
# The Project Tracker check, UNATTENDED (the Project Tracker plan's step 6.2): the whole feature on the
# iPad SIMULATOR, by finger — nodes promoted through the in-app row menu (a root's ⋯ → Make Project, a
# child's long-press menu and another's ⋯ → Make Stage), the chips, the pane, chevron taps, the
# divider's handle seen at rest and dragged by a finger (and its height kept across a relaunch), a lane
# scrolled sideways by a finger, a phase title edited with the SOFT keyboard up, Presentation Mode (Play
# by tap, the options dock opened by a tap and closed by a tap outside, the current marker dragged by a
# finger, Play and Esc leaving it) and a compact-width window hiding the pane — on a simulator DEVICE
# the check CREATES for itself (the shared iPad's type and runtime) and deletes. Driven by FINGERS
# (simkeys' `tap:`, `hold:`, `fdown` / `fmove` / `fup` / `fdrag`, and taps on the soft keyboard's own
# keys) and DARWIN NOTIFICATIONS (`notifyutil -p com.ryandiv.promptflow-mobile.spike.<cmd>`, the debug
# harness's command channel); after `hwkb:off` no HID key is sent until the `present` group's Esc, and
# then only Esc and the `compact` group's F8. Read back from the spike recorder's records
# (`pointerdown`, `kb`, `beforeinput`, `strip`, `viewport`), the harness's `dom` dump (its `tracker`
# section: ids, rects, flags and numbers, never a node's text — src/spike/trackerDump.ts), the native
# `[pf-kb]` trace and the throwaway store (sqlite3 -readonly). Never Ryan's store, keychain, hub or
# devices; no network at all (the store is never paired).
#
#   PF_SIM_APP=<a DEBUG simulator .app of the commit under test> [PF_SIM_SHA=…] \
#     scripts/sim-tracker-check.sh [--save-shots]
#
#   PF_SIM_UDID      the SHARED simulator whose device type and runtime the check's own device copies
#                    (default 90246A0F-7BF0-4713-A9A5-B542E2FFD926, the iPad Pro 13-inch (M5), iOS
#                    26.5). It is only READ: never booted, shut down, erased or installed on. A
#                    physical device's id is refused.
#   PF_SIM_SHA       the commit the app was built from (transcript, README)
#   PF_TRACKER_GROUPS  run only these groups (space-separated; launch and promote always run, every
#                    later group needs the project promote makes): a group left out writes an
#                    INCONCLUSIVE file, so a partial run is never green (exit 2 at best)
#   --save-shots     copy the shots, half size as 128-colour palette PNGs, and a README to
#                    docs/project-tracker/ipad/ — only on a green run (the `shots` group judges the
#                    set in the evidence, and its byte budget, on every run)
#   PF_TRACKER_SELFTEST  summary:<dir> — the check's REAL gating-file reader and summary over synthetic
#                    evidence in <dir> (its `gating.json`, `groups/*.json` and an optional `BODY_DONE`),
#                    with no simulator, app or repo file touched; prints the run's exit code and exits
#                    with it through the same EXIT trap. shots:<dir> — the same, after the REAL `shots`
#                    group (run_group, g_shots) over <dir>'s group files and its `NN-*.png` shots (the
#                    iPad mode only). lane:<dir> — the lane group's REAL reader (h.py lane-swipe) over
#                    <dir>/spike.jsonl for the project named in <dir>/project; prints its JSON, exit 0.
#                    src/spike/trackerCheck.test.ts pins their cases.
#   PF_TRACKER_PHONE=1  THE PHONE MODE (the Project Tracker plan's step 6.3): the iPhone gets nothing new
#                    and carries a role through its own structural edit. Its own groups, its own gating
#                    file (docs/project-tracker/tracker-phone-gating.json, every group gating) and its own
#                    device — an iPhone Air on iOS 26.5 it CREATES (`pf-ptp-<ts>`) and deletes, never a
#                    shared phone, PF_SIM_UDID beside it a refusal; --save-shots refused (its shots stay
#                    in the evidence, target/sim-tracker-check/phone-<ts>/). The same runner, summary
#                    and exit codes (PF_TRACKER_SELFTEST and PF_TRACKER_GROUPS read the phone groups):
#                    phone-launch (01): install, launch on a throwaway demo-seeded leaf `ptp-<ts>.sqlite`
#                      (never paired), then the ROLES STAGED BY THE HARNESS — the app terminated and its
#                      store written on the host with sqlite3 (the first root with three children a
#                      project, its first two children with six a stage each, the first stage's second
#                      child notPhase), the app launched again; the banner waited out over the Air's
#                      TopBar rows (docs/mobile/phase13/phone-pages.sim.json); the taps calibrated.
#                    phone-hidden (02) — Part A: the mirror holds the roles and the iPhone draws nothing
#                      of them (no chip in any row, no chip / pane / divider / Play element in the
#                      document, no project derived); and no Make / Remove entry (D7) anywhere the iPhone
#                      offers a row's actions — it has no ⋯ and no row menu since Ryan's 2026-12-04
#                      change (95c265c), so a 700 ms hold on the project, a stage, a phase and the
#                      notPhase row selects the row (the menu's old Select) and the selection bar names
#                      no tracker action, and a finger's focus of each brings up the keyboard bar, the
#                      row's actions on the iPhone, which names none either.
#                    phone-sync (03) — Part B, on sim-sync-check.sh's rails and its PF_SIM_PHONE=1
#                      pairing: a playground hub on loopback (scripts/sync-playground.sh, inside this
#                      run's scratch directory) and its desktop-side device a, which sets a project, two
#                      stages and a notPhase row through Store::set_tracker_role and seeds; the iPhone on
#                      an EMPTY leaf `ptp-pair-<ts>.sqlite` pairs by device a's code (pasted with ⌘V,
#                      the run's only HID key) and joins; then its OWN structural edits by finger, a hold
#                      selecting the row and the selection bar acting on it — the project Completed, and
#                      (drilled in by a tap on its glyph) the second stage Indented under the first and
#                      Outdented back; device a pulls each, still has every role and counts them as D3 /
#                      D4 say; the hub's stored rows still carry trackerRole and its oplog's newest upsert
#                      of each edited node is the iPhone's, with the role; a privacy sweep; this run's
#                      keychain items removed by the app's own launch clean-up on an empty store there.
#                    The phone mode's extra rails are sim-sync-check.sh's: Simulator.app refused again
#                    before every write or read of the simulator's pasteboard, a launch on the paired
#                    leaf must trace `launch identity=ns:… poll=15 remote=0` (a debug build that reaches
#                    no remote hub), the playground's own port refusals, the code never printed (its
#                    length only), and in the clean-up — on a failure too — the keychain items removed
#                    by the app's launch clean-up before the uninstall, and the playground hub stopped.
#
# Exit 0 the body ran to its end (BODY_DONE) and every GATING group passed; 1 a gating group FAILED or
# did not run (a gating group with no file is `not run`, a FAIL), a group's verdict disagreeing with its
# own steps, or the body did not run to its end; 2 INCONCLUSIVE — the harness could not trust its
# device, its calibration, its staging or a tap's target, a gating group judged nothing, or a partial
# run — or a refusal (a rail; a gating file missing, unreadable, not schema 1 or naming no group):
# never green, never retried inside a run; re-run it, never count it. FAIL beats INCONCLUSIVE. Each
# step prints `ok:`, `FAILED:`, `INCONCLUSIVE:` or `(record)`.
#
# THE RUNNER (the Phase 13 check's, scripts/sim-phone-check.sh): each group writes
# `groups/<nn>-<name>.json` — {name, verdict, reason, steps: [{name, status}], helpers: [{cmd,
# status}]} — the moment it ends; its verdict comes from its COUNTED steps (a `record` step never
# counts): any FAILED → FAIL, else any INCONCLUSIVE → INCONCLUSIVE, else an `ok` → pass, else
# INCONCLUSIVE ("judged nothing"). Each clause is a step of its own: a FAILED clause does not stop the
# next; a clause that needs an earlier one is INCONCLUSIVE "not reached". A step whose TARGET is missing
# from the dump ends its group FAILED; a present target the finger missed (its pointerdown names
# another target, row, phase or menu item) ends it INCONCLUSIVE. No group's verdict gates another's: a
# group with no app, no calibration or no tracked project (promote's) is INCONCLUSIVE, never skipped.
# summary.txt and the exit code are built ONLY from the group files, the gating file and BODY_DONE.
#
# Groups, in this order (the numbers are names): launch (01), promote (02), pane (03), chevrons (04),
# handle (05; it relaunches the app), lane (06), label (07; the soft keyboard), present (08; its Esc is
# the run's first HID key), compact (09; F8, a HID key), shots (10, on the host).
# docs/project-tracker/tracker-gating.json lists the ones that gate — every group (vitest pins it).
# ISOLATION: every group that drives the app starts with `viewport-restore`, then `reset` (which since
# this check also leaves Presentation Mode, ends a label's edit or a marker's drag and puts the window's
# tracker view back to its default: src/spike/trackerDump.ts), `blur` (the keyboard down), `pane-close`,
# `font-reset`, `unstage` (the outline at its top) and `fold`, and a dump that must show the whole
# regular-width page, no menu, no soft keyboard, nothing presenting, no label edited, no marker dragged,
# the tracker view at its default and the default font — else INCONCLUSIVE, the dump named.
#
# Rails (the iPad mode's; the phone mode adds sim-sync-check.sh's, above), as scripts/sim-shell-check.sh's,
# Phase 12's and Phase 13's: refuses any *ALLOW_REMOTE_SYNC
# (judged on grep's own status over the variables' NAMES); unsets every inherited SIMCTL_CHILD_*;
# refuses while Simulator.app or Device Hub runs, and never opens either; refuses a physical device's
# id; refuses an app that is not com.ryandiv.promptflow-mobile, and a release build (the debug-only
# `[pf-shell] main menu configured` line must appear); its OWN device (`pf-pt-<ts>`, the shared one's
# type and runtime), created, booted, its boot time stamped, its appearance pinned light, the virtual
# mouse removed and `hwkb:off`, and in the clean-up — on a failure too — every finger lifted, the app
# terminated and uninstalled, the device shut down and deleted; a throwaway store leaf pt-<ts>.sqlite
# launched with PROMPTFLOW_STORE, PROMPTFLOW_SPIKE=1 and PROMPTFLOW_DEMO_SEED=1 (never
# PROMPTFLOW_ALLOW_REMOTE_SYNC; the store never pairs). FAILED lines and the evidence path go to the
# transcript on fd 3. Every log reader splits on "\n" only. A helper's own exit status counts: a judge
# (python) that fails is its group's FAIL; a simkeys, simctl or notifyutil failure is its INCONCLUSIVE.
# A "Developer Tools Access" or any other system dialog is never answered here: the check attaches no
# debugger and asks for nothing that raises one.
#
# Evidence: target/sim-tracker-check/<ts>/ — transcript.log, evidence.txt, judgement.txt (every step of
# every group), summary.txt, groups/, spike.jsonl, app-log.txt ([pf-kb] / [pf-shell] / [pf-input]
# lines), app-log-all.txt (the app's whole unified log), the dumps each isolation and each judged
# moment kept, and the full-size shots.
set -euo pipefail

# The groups, in run order.
ALL_GROUPS=(launch promote pane chevrons handle lane label present compact shots)
num_of() {
  case "$1" in
    launch) echo 01 ;; promote) echo 02 ;; pane) echo 03 ;; chevrons) echo 04 ;; handle) echo 05 ;;
    lane) echo 06 ;; label) echo 07 ;; present) echo 08 ;; compact) echo 09 ;; shots) echo 10 ;; *) echo 99 ;;
  esac
}
# The groups' files in run order (the summary reads them in this order).
GROUP_KEYS="01-launch 02-promote 03-pane 04-chevrons 05-handle 06-lane 07-label 08-present 09-compact 10-shots"
# The phone mode's groups (PF_TRACKER_PHONE=1, step 6.3), in run order, and their files.
PHONE_GROUPS=(phone-launch phone-hidden phone-sync)
PHONE_GROUP_KEYS="01-phone-launch 02-phone-hidden 03-phone-sync"
phone_num_of() {
  case "$1" in
    phone-launch) echo 01 ;; phone-hidden) echo 02 ;; phone-sync) echo 03 ;; *) echo 99 ;;
  esac
}

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BUNDLE=com.ryandiv.promptflow-mobile
PHONE="${PF_TRACKER_PHONE:-}"
case "$PHONE" in ""|1) ;; *) printf 'sim-tracker-check: PF_TRACKER_PHONE is 1 or unset\n' >&2; exit 2 ;; esac
# The phone mode never takes a device: it creates its own iPhone Air (as sim-sync-check.sh's
# PF_SIM_PHONE=1 does), so PF_SIM_UDID beside it is a refusal.
if [ -n "$PHONE" ] && [ -n "${PF_SIM_UDID+x}" ]; then printf 'sim-tracker-check: PF_TRACKER_PHONE=1 with PF_SIM_UDID set — the phone mode creates its own device\n' >&2; exit 2; fi
SHARED="${PF_SIM_UDID:-90246A0F-7BF0-4713-A9A5-B542E2FFD926}"
SELFTEST="${PF_TRACKER_SELFTEST:-}"
ONLY="${PF_TRACKER_GROUPS:-}"
SHA="${PF_SIM_SHA:-unknown}"
GATING_FILE="$REPO/docs/project-tracker/tracker-gating.json"
if [ -n "$PHONE" ]; then
  ALL_GROUPS=("${PHONE_GROUPS[@]}")
  GROUP_KEYS=$PHONE_GROUP_KEYS
  num_of() { phone_num_of "$1"; }
  GATING_FILE="$REPO/docs/project-tracker/tracker-phone-gating.json"
fi
# The phone mode's device (sim-phone-check.sh's and sim-sync-check.sh's phone mode's: an iPhone Air on
# iOS 26.5), the devices it never touches (the shared iPhone Air devices), the page its banner band is
# read from (the Air's committed portrait page: its TopBar's rows), and the playground it pairs with.
AIR_TYPE=com.apple.CoreSimulator.SimDeviceType.iPhone-Air
AIR_RT=com.apple.CoreSimulator.SimRuntime.iOS-26-5
SHARED_PHONES="F9F6FD1C-5EB1-4BBD-B5E6-80DF4BCE31ED EA4A6D89-20F0-4108-8ACE-2D23582A3C19"
PAGES_FILE="$REPO/docs/mobile/phase13/phone-pages.sim.json"
PG="$REPO/scripts/sync-playground.sh"
# The banner band (rows of the screen, as fractions) and the wait: the iPad's TopBar at the screen's top,
# 20 s after boot, watched 60 s; the phone's set from its committed page below.
BAND_Y0=0.008
BAND_Y1=0.045
BANNER_FLOOR=20
BANNER_WATCH=60
SHOTS_DIR="$REPO/docs/project-tracker/ipad"
NOTIFY_PREFIX=com.ryandiv.promptflow-mobile.spike.
# The shots --save-shots copies (each staged by its group), and the set's byte budget at half size as
# 128-colour palette PNGs (every re-save is permanent history; the Phase 2 check's 1.5 MB).
SAVED_SHOTS="01-chips 02-pane-large-text 03-chevrons 04-handle-drag 05-lane-scrolled 06-label-keyboard 07-presentation 08-dock-open 09-marker-moved 10-compact"
SHOTS_BUDGET=1572864
# The iPad's soft keyboard, measured on the iPad Pro 13-inch (M5), iOS 26.5, portrait, 1032 pt wide
# (step 6.2): the asdf row's centre 190 pt above the keyboard's bottom, and its `f` and `j` keys' centres
# at these fractions of its width (each key about 62 pt wide and 59 pt tall, so a tap is good to about
# ±25 pt). The keyboard's frame comes from the native trace's `raw=` (the keyboard's own frame on the
# screen) at every use, never assumed. Two letters no phase of the demo seed contains ("Note r.c.g: a
# smaller step with enough text to wrap on narrow windows"), so where they landed reads back unambiguously.
KEY_ROW_UP=190
KEY_F_X=0.3617
KEY_J_X=0.5678
TYPED="fj"
SAVE_SHOTS=""
for arg in "$@"; do
  case "$arg" in
    --save-shots) SAVE_SHOTS=1 ;;
    *) printf 'sim-tracker-check: unknown argument %s\n' "$arg" >&2; exit 2 ;;
  esac
done
if [ -n "$PHONE" ] && [ -n "$SAVE_SHOTS" ]; then printf 'sim-tracker-check: the phone mode saves no shots (they stay in its evidence)\n' >&2; exit 2; fi

die() { printf 'sim-tracker-check: %s\n' "$*" >&2; exit 2; }

# ---- rails (judged before anything starts; each refusal exits 2 and names its rail) ----------
if grep -q 'ALLOW_REMOTE_SYNC$' < <(compgen -e); then die "an ALLOW_REMOTE_SYNC variable is set — this check reaches no hub at all"; fi
for v in $(env | sed -n 's/^\(SIMCTL_CHILD_[A-Za-z0-9_]*\)=.*/\1/p'); do unset "$v"; done
command -v jq >/dev/null || die "this needs jq"
command -v python3 >/dev/null || die "this needs python3"
case "$SHARED" in 4ACFB26F*|4CE17E70*|00008*) die "that is a physical device — the check runs only in a simulator" ;; esac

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
for g in $ONLY; do
  case " ${ALL_GROUPS[*]} " in *" $g "*) ;; *) die "PF_TRACKER_GROUPS names $g, which is no group" ;; esac
done

if [ -n "$SELFTEST" ]; then
  [[ "$SELFTEST" =~ ^(summary|shots|lane):/.+$ ]] || die "PF_TRACKER_SELFTEST is summary:, shots: or lane:<absolute dir>"
  [ -d "${SELFTEST#*:}" ] || die "PF_TRACKER_SELFTEST=${SELFTEST%%:*}: names no directory"
  if [ -n "$PHONE" ] && [ "${SELFTEST%%:*}" = shots ]; then die "the phone mode has no shots group"; fi
  read_gating "${SELFTEST#*:}/gating.json"
  APP=""
else
  APP="${PF_SIM_APP:?set PF_SIM_APP to a debug simulator build of the commit under test}"
  read_gating "$GATING_FILE"
  if pgrep -x Simulator >/dev/null; then die "Simulator.app is running — quit it first (the check drives the simulator headlessly)"; fi
  if pgrep -f '/DeviceHub\.app/Contents/MacOS/' >/dev/null; then die "Device Hub is running — quit it first"; fi
  for t in sqlite3 swiftc; do command -v "$t" >/dev/null || die "this needs $t"; done
  [ -d "$APP" ] || die "no app at $APP"
  [ "$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$APP/Info.plist")" = "$BUNDLE" ] || die "$APP is not $BUNDLE"
  if [ -n "$PHONE" ]; then
    command -v curl >/dev/null || die "this needs curl"
    xcrun simctl list runtimes | grep -q "$AIR_RT" || die "no iOS 26.5 simulator runtime"
    # The banner band: the Air's TopBar rows, from the committed page (sim-sync-check.sh's phone mode).
    jq -e '[.pages[] | select(.device == "iPhone Air")] | length == 1' "$PAGES_FILE" >/dev/null 2>&1 || die "no iPhone Air row in $PAGES_FILE (the phone check's --commit-pages writes it)"
    BAND_Y0=$(jq -r '[.pages[] | select(.device == "iPhone Air")][0] | .safe.top / .frame.h' "$PAGES_FILE")
    BAND_Y1=$(jq -r '[.pages[] | select(.device == "iPhone Air")][0] | (.safe.top + 44) / .frame.h' "$PAGES_FILE")
    BANNER_FLOOR=30
    BANNER_WATCH=120
  else
    python3 -c 'from PIL import Image; Image.Quantize.MAXCOVERAGE' 2>/dev/null || die "the shots group needs Pillow 9.1 or later (python3 -m pip install --user pillow)"
    xcrun simctl list devices | grep -q "($SHARED)" || die "no simulator $SHARED"
  fi
fi

TS=$(date +%Y%m%d-%H%M%S)
LEAF="pt-$TS.sqlite"
DEVNAME="pf-pt-$TS"
# The phone mode's leaves: the demo-seeded one its groups first launch on (never paired), and the EMPTY
# one phone-sync pairs with the playground hub.
PLEAF=""
if [ -n "$PHONE" ]; then
  LEAF="ptp-$TS.sqlite"
  PLEAF="ptp-pair-$TS.sqlite"
  DEVNAME="pf-ptp-$TS"
fi
[[ "$LEAF" =~ ^[A-Za-z0-9._-]+$ && "$PLEAF" =~ ^[A-Za-z0-9._-]*$ ]] || die "store leaf name"
BASE=$(mktemp -d "${TMPDIR:-/tmp}/pf-pt-check.XXXXXX")
BASE=$(cd "$BASE" && pwd -P)
EV="$REPO/target/sim-tracker-check/${PHONE:+phone-}$TS"
[ -z "$SELFTEST" ] || EV="$BASE/ev"
mkdir -p "$EV/groups"
SIMKEYS="$BASE/pf-simkeys"
H="$BASE/h.py"
LOGPID=""
LOGALLPID=""
LOGSYNCPID=""
# The phone mode's playground (a hub on loopback and its desktop-side device a), inside this run's
# scratch directory, and the app's sync trace (sim-sync-check.sh's: tauri routes stderr into the
# unified log, so the [pf-sync] lines are read from there).
export PF_PLAYGROUND_DIR="$BASE/playground"
SYNCLOG="$EV/app-log-sync.txt"
U=""
DATA=""
STORE=""
CAL=""
: >"$EV/evidence.txt"
: >"$EV/summary.txt"
: >"$EV/judgement.txt"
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
  [ -f "$BASE/device" ] && U=$(cat "$BASE/device")
  if [ -n "$U" ]; then
    case "$U" in 4ACFB26F*|4CE17E70*|00008*|F9F6FD1C-5EB1-4BBD-B5E6-80DF4BCE31ED|EA4A6D89-20F0-4108-8ACE-2D23582A3C19) U="" ;; esac
  fi
  [ -n "$DATA" ] || { [ -f "$BASE/data" ] && DATA=$(cat "$BASE/data"); }
  if [ -n "$U" ] && [ "$U" != "$SHARED" ]; then
    [ -x "$SIMKEYS" ] && "$SIMKEYS" "$U" freset >/dev/null 2>&1
    xcrun simctl terminate "$U" "$BUNDLE" >/dev/null 2>&1
    [ -n "$DATA" ] && [ -f "$DATA/spike.jsonl" ] && cp "$DATA/spike.jsonl" "$EV/spike.jsonl" 2>/dev/null
    # The phone mode (sim-sync-check.sh's clean-up): this run's keychain items, removed by the app's own
    # launch clean-up on an EMPTY store at the paired leaf (an uninstall keeps them), unless phone-sync
    # already did; best effort on a failure — in a subshell, so nothing in it ends this trap early. The
    # sync trace's stream is still running for it.
    if [ -n "$PHONE" ] && [ -f "$BASE/paired" ] && [ ! -f "$BASE/keychain-cleared" ] && [ -n "$DATA" ]; then
      (forget_keychain lenient) >/dev/null 2>&1
      echo "clean-up: the paired leaf relaunched on an empty store for the app's keychain clean-up ($(cat "$BASE/forgot" 2>/dev/null || echo 'not confirmed'))" >>"$EV/evidence.txt"
      xcrun simctl terminate "$U" "$BUNDLE" >/dev/null 2>&1
    fi
  fi
  # The playground hub: only the process this playground started (sync-playground.sh's own rule).
  if [ -n "$PHONE" ] && [ -f "$PF_PLAYGROUND_DIR/hub/hub.pid" ]; then "$PG" down >/dev/null 2>&1; fi
  [ -n "$LOGPID" ] && kill "$LOGPID" 2>/dev/null
  [ -n "$LOGALLPID" ] && kill "$LOGALLPID" 2>/dev/null
  [ -n "$LOGSYNCPID" ] && kill "$LOGSYNCPID" 2>/dev/null
  if [ -n "$U" ] && [ "$U" != "$SHARED" ]; then
    xcrun simctl uninstall "$U" "$BUNDLE" >/dev/null 2>&1
    # The device is this run's own: its name says so, and the shared one is never touched.
    if xcrun simctl list devices | grep -q "$DEVNAME ($U)"; then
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

# ---- the helper (python for the JSON, the fit, the screenshots, the judges and the summary) -------
cat >"$H" <<'PY'
# -*- coding: utf-8 -*-
# The tracker check's helper (scripts/sim-tracker-check.sh writes it out as h.py): the JSON reads, the
# calibration's fit, the screenshot band, the typed-text judge and the runner's summary. Every log
# reader splits on "\n" only (JSON.stringify leaves U+2028 raw; Phase 3's lesson), and opens its file
# with newline="", so a bare "\r" never splits a line either.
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
    def lum(x, y):
        row = (H - 1 - y) if h > 0 else y
        base = off + row * stride + x * n
        s = sorted(b[base: base + n])
        return (s[0] + s[1] + s[2]) / 3 if n == 3 else (s[1] + s[2]) / 2
    return w, H, lum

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

def u16(s):
    return s.encode("utf-16-le")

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
elif cmd == "lane-swipe":              # lane-swipe PATH N PROJECT → the swipe as the page saw it (JSON)
    # The lane group's reading (the Phase 6 review): the first touch pointerdown after line N; the
    # lift — the first `touchend-done` after it, at its `at` (the page's clock at the touchend's own
    # dispatch; else the record's `t`); and the `xscroll` records of PROJECT's lane in that session,
    # ordered by the page's stamps: `pre` the last one BEFORE the lift (read by the page while the
    # finger was still down), `post` the last one after it (what the lane did with the finger off).
    # Never a clock-timed dump: F10 cannot be answered while UIKit tracks the pan.
    rs = list(records(sys.argv[2], int(sys.argv[3])))
    down = next((r for r in rs if r.get("type") == "pointerdown" and r.get("pointerType") == "touch"), None)
    out = {"down": None, "lift": None, "pre": None, "post": None, "nPre": 0, "nPost": 0}
    if down is not None:
        mine = [r for r in rs if r.get("s") == down.get("s") and isinstance(r.get("t"), (int, float)) and r["t"] >= down.get("t", 0)]
        lift = next((r for r in mine if r.get("type") == "touchend-done"), None)
        lift_at = None if lift is None else lift.get("at", lift.get("t"))
        samples = [{"t": r["t"], "left": r.get("left")} for r in mine
                   if r.get("type") == "xscroll" and r.get("lane") is True and r.get("project") == sys.argv[4]]
        samples.sort(key=lambda x: x["t"])
        before = [x for x in samples if lift_at is None or x["t"] < lift_at]
        after = [x for x in samples if lift_at is not None and x["t"] >= lift_at]
        out = {"down": down.get("t"), "lift": lift_at, "pre": before[-1] if before else None, "post": after[-1] if after else None, "nPre": len(before), "nPost": len(after)}
    print(json.dumps(out))
elif cmd == "kb-lines":                # kb-lines LOG N → the [pf-kb] show/change/hide traces after line N
    out = []
    for l in lines(sys.argv[2], int(sys.argv[3])):
        for m in KB.finditer(l):
            d = {"phase": m.group(1)}
            d.update(kv(m.group(2)))
            out.append(d)
    print(json.dumps(out))
elif cmd == "calibrate":               # calibrate JSON → the map, its residual and the held-out error
    # Phase 13's: three taps solved by least squares per axis — x = sx·rx + bx, y = sy·ry + by — and a
    # fourth, held out, compared with its prediction.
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
elif cmd == "screen-point":            # screen-point X Y W H → "rx,ry" for a SCREEN point (pt)
    print(f"{float(sys.argv[2]) / float(sys.argv[4]):.4f},{float(sys.argv[3]) / float(sys.argv[5]):.4f}")
elif cmd == "band":                    # band BMP Y0 Y1 → the mean luminance of rows Y0–Y1 (fractions), x 30–70 %
    w, H, lum = bmp(sys.argv[2])
    y0, y1 = float(sys.argv[3]), float(sys.argv[4])
    tot = cnt = 0
    for y in range(int(H * y0), max(int(H * y1), int(H * y0) + 1), 4):
        for x in range(int(w * 0.30), int(w * 0.70), 4):
            tot += lum(x, y); cnt += 1
    print(round(tot / max(cnt, 1), 1))
elif cmd == "newlines":                # newlines FILE → how many "\n" the file's text holds
    with open(sys.argv[2], encoding="utf-8", newline="") as f:
        print(f.read().count("\n"))
elif cmd == "u16len":                  # u16len TEXT → its length in UTF-16 code units
    print(len(u16(sys.argv[2])) // 2)
elif cmd == "bold-whole":              # bold-whole TEXT RANGES → exit 0 when RANGES is one run over the whole text
    n = len(u16(sys.argv[2])) // 2
    try:
        r = json.loads(sys.argv[3])
    except ValueError:
        sys.exit(1)
    sys.exit(0 if r == [0, n] else 1)
elif cmd == "typed":                   # typed BEFOREFILE AFTERFILE CARET WANT → exit 0 when AFTER is BEFORE with WANT inserted at CARET (UTF-16)
    # The inserted letters are compared without case: the soft keyboard's own shift state is not the
    # label's to decide. Everything before and after the caret must be byte for byte as it was. The
    # texts come in files (never through a shell's quoting).
    def text(path):
        with open(path, encoding="utf-8", newline="") as f:
            return f.read()
    b, a, c, want = u16(text(sys.argv[2])), u16(text(sys.argv[3])), int(sys.argv[4]) * 2, sys.argv[5]
    w = len(u16(want))
    ok = len(a) == len(b) + w and a[:c] == b[:c] and a[c + w:] == b[c:] and a[c:c + w].decode("utf-16-le").lower() == want.lower()
    sys.exit(0 if ok else 1)
elif cmd == "inserted":                # inserted BEFORE AFTER → what AFTER inserted into BEFORE, as JSON {at, text} (or null)
    b, a = sys.argv[2], sys.argv[3]
    i = 0
    while i < min(len(a), len(b)) and a[i] == b[i]:
        i += 1
    j = 0
    while j < min(len(a), len(b)) - i and a[len(a) - 1 - j] == b[len(b) - 1 - j]:
        j += 1
    if len(a) <= len(b) or b[i:len(b) - j] != "":
        print("null")
    else:
        print(json.dumps({"at": len(u16(a[:i])) // 2, "length": len(u16(a[i:len(a) - j])) // 2}))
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
            status, why, code = "not run", "", 1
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
    if not os.path.exists(os.path.join(ev, "BODY_DONE")):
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
shot() { xcrun simctl io "$U" screenshot "$EV/$1.png" >/dev/null 2>&1 && echo "$1" >>"$SHOTS_FILE"; return 0; }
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

# dump — the harness's F10 through the command channel: the page's `dom` record into $BASE/dom.json.
dump() {
  local n i
  n=$(jl_count)
  nf dump
  for i in $(seq 1 80); do
    sleep 0.25
    if python3 "$H" last-since "$(jl)" "$n" dom >"$BASE/dom.json" 2>/dev/null && python3 "$H" dump-settle "$(jl)" "$n" >/dev/null 2>&1; then return 0; fi
    [ $((i % 16)) = 0 ] && nf dump
  done
  inconclusive "the page answered no dump"
}
dj() { jq -r "$1" "$BASE/dom.json"; }
djc() { jq -c "$1" "$BASE/dom.json"; }
# keep NAME — the dump as it is now, into the evidence.
keep() { cp "$BASE/dom.json" "$EV/$GKEY-$1.dom.json" 2>/dev/null || true; }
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
# R X Y — a page point as simkeys' screen ratios, through this run's calibration.
R() { python3 "$H" point "$1" "$2" "$CAL"; }
need_cal() { [ -n "$CAL" ] || inconclusive "no calibration"; }
# tap_at X Y HIT [FIELD VALUE] — a finger tap at a page point; its touch pointerdown must name HIT (the
# recorder's first-match TAP_TARGETS selector; "-" accepts any) and, given, the FIELD (`row`, `phase`,
# `project`, `item`) VALUE: else INCONCLUSIVE (the finger missed a present target). The pointerdown
# goes to $BASE/down.json.
tap_at() {
  local x=$1 y=$2 want=$3 field=${4:-} val=${5:-} n down hit at
  need_cal
  n=$(jl_count)
  sk "tap:$(R "$x" "$y")" >/dev/null
  sleep 0.6
  down=$(python3 "$H" touch-down "$(jl)" "$n") || { sleep 0.6; down=$(python3 "$H" touch-down "$(jl)" "$n") || inconclusive "the tap at ($x, $y) never reached the page"; }
  hit=$(echo "$down" | jq -r '.hit // "null"')
  if [ "$want" != "-" ] && [ "$hit" != "$want" ]; then inconclusive "the tap meant for $want at ($x, $y) landed on $hit"; fi
  if [ -n "$field" ]; then
    at=$(echo "$down" | jq -r --arg f "$field" '.[$f] // "null"')
    [ "$at" = "$val" ] || inconclusive "the tap meant for $field $val at ($x, $y) landed in $field $at"
  fi
  echo "$down" >"$BASE/down.json"
}
# centre RECTJSON → "x y"
centre() { echo "$1" | jq -r '"\(.x + .w / 2) \(.y + .h / 2)"'; }
# tap_rect RECTJSON HIT WHAT [FIELD VALUE] — a tap at a rect's centre; no rect is WHAT's missing target.
tap_rect() {
  local r=$1 x y
  [ -n "$r" ] && [ "$r" != null ] || missing "$3 (no rect in the dump)"
  read -r x y < <(centre "$r")
  tap_at "$x" "$y" "$2" "${4:-}" "${5:-}"
}
# kb_wait N PHASE SECS [soft] — a `kb` record of PHASE (or `any`) after line N → $BASE/kb.json.
kb_wait() {
  local n=$1 phase=$2 secs=$3 soft=${4:-} i
  for i in $(seq 1 $((secs * 5))); do
    if python3 "$H" kb-since "$(jl)" "$n" "$phase" $soft >"$BASE/kb.json" 2>/dev/null; then return 0; fi
    sleep 0.2
  done
  return 1
}
# kb_line N PHASE — the LAST [pf-kb] trace of PHASE after app-log line N (the log stream lags: 3 s).
kb_line() {
  local n=$1 phase=$2 i out
  for i in $(seq 1 15); do
    out=$(python3 "$H" kb-lines "$LOG" "$n" | jq -c --arg p "$phase" '[.[] | select($p == "any" or .phase == $p)] | last // empty')
    if [ -n "$out" ]; then echo "$out"; return 0; fi
    sleep 0.2
  done
  return 1
}
soft_up() { python3 "$H" last-since "$(jl)" 0 kb 2>/dev/null | jq -e '.soft == true and .phase != "hide"' >/dev/null 2>&1; }
# kb_frame N — the soft keyboard's frame from the last `[pf-kb] show` trace after app-log line N: KBF (its
# raw frame [x, y, w, h] on the screen, pt), SW / SH (the screen); it must be the iPad's docked, full-width
# soft keyboard, else INCONCLUSIVE.
kb_frame() {
  local line
  line=$(kb_line "$1" show) || inconclusive "no [pf-kb] show trace for the keyboard"
  KBLINE=$line
  SW=$(echo "$line" | jq -r '.screen | split(",")[0]'); SH=$(echo "$line" | jq -r '.screen | split(",")[1]')
  KBF=$(echo "$line" | jq -c '.raw | split(",") | map(tonumber)')
  echo "$KBF" | jq -e --argjson w "$SW" --argjson h "$SH" '.[2] >= $w * 0.95 and ((.[1] + .[3] - $h) | fabs) <= 2 and .[3] >= 250' >/dev/null || inconclusive "the keyboard is not the iPad's docked full-width soft keyboard ($KBF on $SW × $SH)"
}
# key_tap FRAC — a finger on the soft keyboard's asdf row (KEY_ROW_UP above its bottom) at FRAC of its
# width, through the frame kb_frame read.
key_tap() {
  local kx ky
  ky=$(echo "$KBF" | jq --argjson u "$KEY_ROW_UP" '.[1] + .[3] - $u')
  kx=$(echo "$KBF" | jq --argjson f "$1" '.[0] + .[2] * $f')
  sk "tap:$(python3 "$H" screen-point "$kx" "$ky" "$SW" "$SH")" sleep:400 >/dev/null
}
# inserts_since N K — wait (5 s) for K `insertText` beforeinputs after spike line N: the soft keyboard's
# keys reached the page as text.
inserts_since() { wait_for 5 "[ \"\$(python3 '$H' all-since '$(jl)' '$1' beforeinput | jq '[.[] | select(.inputType == \"insertText\")] | length')\" -ge $2 ]"; }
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
# fingers_bg STEP… — a finger sequence in the background (its PID in $BASE/fg.pid, which the clean-up
# kills — simkeys lifts its finger on SIGTERM), so the page can be read while the finger is down.
fingers_bg() {
  "$SIMKEYS" "$U" "$@" >"$BASE/fg.out" 2>&1 &
  echo $! >"$BASE/fg.pid"
}
# fingers_wait — the background finger sequence's end; its failure is the group's INCONCLUSIVE.
fingers_wait() {
  local pid st
  pid=$(cat "$BASE/fg.pid" 2>/dev/null) || return 0
  if wait "$pid"; then st=0; else st=$?; fi
  rm -f "$BASE/fg.pid"
  [ "$st" = 0 ] || helper_failed "simkeys (a finger sequence): $(tr '\n' ' ' <"$BASE/fg.out" | cut -c1-200)" "$st"
}

# ---- the run's device, the banner, the calibration -------------------------------------------
# make_device — this run's OWN simulator: the shared device's type and runtime (only read), created as
# `pf-pt-<ts>`, booted, its boot time stamped the moment `bootstatus -b` returns, its appearance pinned
# light (so a system banner reads light to the band). Its UDID goes to $BASE/device for the clean-up.
make_device() {
  local type rt
  read -r type rt < <(xcrun simctl list -j devices | jq -r --arg u "$SHARED" '.devices | to_entries[] | .key as $rt | .value[] | select(.udid == $u) | "\(.deviceTypeIdentifier) \($rt)"') || true
  [ -n "${type:-}" ] && [ -n "${rt:-}" ] || return 1
  U=$(xcrun simctl create "$DEVNAME" "$type" "$rt") || { U=""; return 1; }
  case "$U" in 4ACFB26F*|4CE17E70*|00008*) U=""; return 1 ;; esac
  [ "$U" != "$SHARED" ] || { U=""; return 1; }
  echo "$U" >"$BASE/device"
  echo "device: $DEVNAME ($U) created — $type, $rt" >>"$EV/evidence.txt"
  xcrun simctl bootstatus "$U" -b >/dev/null 2>&1 || return 1
  date +%s >"$BASE/boot_t"
  if xcrun simctl ui "$U" appearance light >/dev/null 2>&1; then
    echo "device: appearance pinned light" >>"$EV/evidence.txt"
  else
    echo "device: the appearance could NOT be pinned light — banner_clear's band assumes a light banner" >>"$EV/evidence.txt"
  fi
}

# banner_clear — a FRESH device posts Settings' "Ready for Apple Intelligence" banner 13–17 s after boot
# (the Phase 12 check's measurement), over the TopBar's middle where calibration taps. So calibration
# waits until 20 s after the stamped boot AND four screenshots in a row read the screen's top-centre
# band (rows 0.8–4.5 %, x 30–70 %) at 80 or below (a light banner reads ~165, the TopBar ~21), watching
# for 60 s from its own start and always looking before giving up; then INCONCLUSIVE. Recorded.
# (The phone mode reads the iPhone Air's TopBar rows instead, BAND_Y0–BAND_Y1 from its committed page,
# from 30 s after boot, watched 120 s: the phone check's wait.)
band_now() { BAND=""; xcrun simctl io "$U" screenshot --type=bmp "$BASE/band.bmp" >/dev/null 2>&1 && BAND=$(python3 "$H" band "$BASE/band.bmp" "$BAND_Y0" "$BAND_Y1"); }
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
    [ "$t" -ge "$BANNER_FLOOR" ] && [ "$dark" -ge 4 ] && break
    [ $((now - t0)) -lt "$BANNER_WATCH" ] || inconclusive "a system banner was still over the TopBar's middle after $((now - t0)) s of watching ($looks screenshot(s), $t s after boot; first seen at ${seen:-?})"
    sleep 0.5
  done
  rm -f "$BASE/band.bmp"
  record "a system banner before calibrating: ${seen:-none seen} (watched $((now - t0)) s, $looks screenshot(s), to $t s after boot)"
}

# calibrate — the run's ONE calibration, with no soft keyboard up (Phase 13's): `stage-calibrate` shows
# `.spk-cal` (a full-page transparent overlay that prevents its own mousedown and does nothing else);
# finger taps at (0.30, 0.10), (0.70, 0.90) and (0.20, 0.60), then a fourth, held out, at (0.80,
# 0.35); `unstage`. The pointerdowns on `.spk-cal` give the map by least squares; an RMS residual
# above 1 pt or a held-out error above 2 pt is INCONCLUSIVE.
calibrate() {
  local n p pts="" fit rx ry i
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
      record "calibration tap $i missed the page; the top band now reads ${BAND:-?} (over 80: a banner)"
      inconclusive "no calibration: tap $i at ($rx, $ry) never reached the page"
    fi
    [ "$(echo "$p" | jq -r .hit)" = ".spk-cal" ] || inconclusive "no calibration: tap $i at ($rx, $ry) landed on $(echo "$p" | jq -r '.hit // .target')"
    pts="$pts$(echo "$p" | jq -c --argjson rx "$rx" --argjson ry "$ry" '{rx: $rx, ry: $ry, x: .x, y: .y}'),"
  done
  staged unstage
  fit=$(echo "[${pts%,}]" | jq -c '{fit: .[0:3], held: .[3]}')
  CAL=$(python3 "$H" calibrate "$fit") || inconclusive "the calibration's fit did not solve"
  echo "$CAL" >"$BASE/cal"
  record "the tap map $(echo "$CAL" | jq -c '{sx, bx, sy, by}'), RMS residual $(echo "$CAL" | jq .rms) pt, held-out error $(echo "$CAL" | jq .held) pt; taps $fit"
  jq -e '.rms <= 1 and .held <= 2' <<<"$CAL" >/dev/null || inconclusive "no calibration: RMS $(echo "$CAL" | jq .rms) pt (limit 1), held-out $(echo "$CAL" | jq .held) pt (limit 2)"
  step ok "taps calibrated (RMS $(echo "$CAL" | jq .rms) pt, held-out $(echo "$CAL" | jq .held) pt)"
}

# The tracker view's default (D12, lib/trackerView.ts DEFAULT_TRACKER_VIEW), as the dump writes it
# (src/spike/trackerCheck.test.ts holds the two together).
DEFAULT_VIEW='{"chevrons":{},"folded":[],"shutStages":[],"paneHeight":null,"present":{"hidden":[],"showMarker":true,"autoCollapse":false,"showStageNumbers":true,"markers":{}}}'

# isolate — the group's clean start: `viewport-restore` first, then `reset` (the tracker's view to its
# default, Presentation Mode left, a label's edit and a marker's drag ended), `blur`, `pane-close`,
# `font-reset`, `unstage` (the outline at its top) and `fold`, then a dump that must show the whole
# regular-width page, no menu, no soft keyboard, nothing presenting, no label edited, no marker dragged,
# the tracker view at its default and the default font — else INCONCLUSIVE, the dump named.
isolate() {
  local why=""
  [ -n "$U" ] && [ -f "$BASE/installed" ] || inconclusive "no app"
  need_cal
  viewport viewport-restore
  staged reset
  blur_all
  staged pane-close
  staged font-reset
  staged unstage
  nf fold
  sleep 0.4
  dump
  keep isolation
  [ "$(dj '.tracker.inner.w')" = "$(cat "$BASE/page_w")" ] || why="$why the page is $(dj .tracker.inner.w) wide, not the screen's $(cat "$BASE/page_w");"
  [ "$(dj '.tracker.widthClass')" = regular ] || why="$why the width class is $(dj .tracker.widthClass);"
  [ "$(dj '.shell.menu.open')" = false ] || why="$why a menu is open;"
  ! soft_up || why="$why a soft keyboard is up;"
  [ "$(dj '.tracker.presenting')" = false ] || why="$why presenting;"
  [ "$(dj '.tracker.label')" = null ] || why="$why a label is being edited;"
  [ "$(dj '.tracker.markerDrag')" = null ] || why="$why a marker is being dragged;"
  jq -e --argjson d "$DEFAULT_VIEW" '.tracker.view == $d' "$BASE/dom.json" >/dev/null || why="$why the tracker view is $(djc .tracker.view);"
  [ "$(dj '.tracker.font')" = "$(cat "$BASE/font0")" ] || why="$why the font is $(dj .tracker.font);"
  [ -z "$why" ] || inconclusive "isolation:$why (dump $GKEY-isolation.dom.json)"
  step record "isolation: the whole $(dj .tracker.inner.w) × $(dj .tracker.inner.h) regular page, nothing open, nothing presenting or edited, the tracker view at its default, font $(dj .tracker.font)"
}

# ---- the fixture: the project promote makes -------------------------------------------------
# fx KEY — the fixture's ids ($BASE/fixture.json: root, s1, s2, and the phases of each stage in order).
fx() { jq -r ".$1" "$BASE/fixture.json"; }
# need_project — promote's project still stands in the store (a project, two stages), else this group
# is INCONCLUSIVE: there is nothing of the tracker's to drive.
need_project() {
  [ -f "$BASE/fixture.json" ] || inconclusive "no tracked project: the promote group made none"
  [ "$(sq "select tracker_role from nodes where id = '$(fx root)'")" = project ] && \
    [ "$(sq "select count(*) from nodes where tracker_role = 'stage' and id in ('$(fx s1)', '$(fx s2)')")" = 2 ] || \
    inconclusive "promote's project and stages are no longer in the store"
  ROOT=$(fx root)
}
# pj FILTER — a jq FILTER on the fixture project as the dump draws it (`.tracker.projects[]` by id).
pj() { jq -r --arg id "$ROOT" "(.tracker.projects[] | select(.id == \$id)) | $1" "$BASE/dom.json"; }
pjc() { jq -c --arg id "$ROOT" "(.tracker.projects[] | select(.id == \$id)) | $1" "$BASE/dom.json"; }

# ---- the groups ------------------------------------------------------------------------------

# launch (01) — the device (made by the body) with the virtual mouse removed and put into SOFT-keyboard
# mode from the host, install, launch on a throwaway demo-seeded store; the session record, a DEBUG
# build, the demo seed and no tracker role in the store; the iPad idiom at regular width with the
# tracker's caps; with no counting project no pane and no Play (D9, D11); the banner waited out; the
# taps calibrated.
g_launch() {
  local out i rows
  [ -n "$U" ] || inconclusive "no device: the check could not create and boot its own"
  if out=$(sk nomouse); then record "the virtual mouse removed: ${out:-ok}"; fi
  out=$(sk hwkb:off)
  record "soft-keyboard mode: ${out:-set}"
  if ! xcrun simctl install "$U" "$APP" >/dev/null 2>&1; then helper_failed "simctl install" 1; fi
  : >"$BASE/installed"
  container || helper_failed "simctl get_app_container" 1
  echo "$DATA" >"$BASE/data"
  SIMCTL_CHILD_PROMPTFLOW_STORE="$LEAF" SIMCTL_CHILD_PROMPTFLOW_DEMO_SEED=1 SIMCTL_CHILD_PROMPTFLOW_SPIKE=1 \
    xcrun simctl launch --terminate-running-process "$U" "$BUNDLE" >/dev/null 2>&1 || helper_failed "simctl launch" 1
  if wait_for 90 "python3 '$H' first-since '$(jl)' 0 session"; then step ok "the spike harness logs its session"; else end_failed "no session record within 90 s of the launch"; fi
  check "a DEBUG build: the [pf-shell] main menu configured line" "wait_for 30 \"grep -q '\\[pf-shell\\] main menu configured' '$LOG'\""
  check "the store holds the demo seed" "wait_for 90 \"[ \\\"\\\$(sq 'select count(*) from nodes')\\\" -gt 10000 ]\""
  check "no node has a tracker role yet ($(sq 'select count(*) from nodes where tracker_role is not null'))" "[ \"\$(sq 'select count(*) from nodes where tracker_role is not null')\" = 0 ]"
  nf fold
  for i in $(seq 1 30); do dump; [ "$(dj '.gest.rows | length')" -gt 10 ] && break; sleep 1; done
  rows=$(dj '.gest.rows | length')
  keep launch
  check "the iPad idiom ($(dj .phone.idiom))" "[ \"\$(dj .phone.idiom)\" = pad ]"
  check "a regular-width window ($(dj .tracker.widthClass), $(dj .tracker.inner.w) wide)" "[ \"\$(dj .tracker.widthClass)\" = regular ]"
  check "the page draws tracker UI here (caps.projectTracker $(dj .tracker.caps.projectTracker))" "[ \"\$(dj .tracker.caps.projectTracker)\" = true ]"
  check "the outline on screen ($rows rows, at least 10)" "[ '$rows' -ge 10 ]"
  check "with no counting project: no pane (D9) and no Play (D11)" "jq -e '.tracker.pane == null and .tracker.play == null and .tracker.body.withTracker == false' '$BASE/dom.json'"
  dj .tracker.inner.w >"$BASE/page_w"
  dj .tracker.font >"$BASE/font0"
  record "the page $(djc .tracker.inner), font $(dj .tracker.font), the focus pane $(dj .shell.layout) ($(dj .shell.paneOpen))"
  banner_clear
  calibrate
}

# promote (02) — D7 by finger: a root's ⋯ (its row focused by a tap, so its ⋯ shows: Phase 11.1) →
# Make Project; a child's long-press menu → Make Stage; another child's ⋯ → Make Stage. Each menu's
# entry read from the in-app menu (its index named by the tap); the roles read back from the store; the
# chips PROJECT, STAGE 1, STAGE 2 and PHASE n read back from the dump (D10); D6's bold in the store.
menu_item() { jq -c --arg l "$1" '[.shell.menu.items[] | select(.label == $l)][0] // empty' "$BASE/dom.json"; }
menu_index() { jq -r --arg l "$1" '[.shell.menu.items[].label] | index($l)' "$BASE/dom.json"; }
row_text() { jq -c --arg id "$1" '[.tracker.rows[] | select(.id == $id)][0].text // empty' "$BASE/dom.json"; }
# focus_then_menu ID — a tap on row ID's text (16 px in) focuses it; then a tap on its ⋯ opens its menu.
focus_then_menu() {
  local id=$1 r x y m
  dump
  r=$(row_text "$id"); [ -n "$r" ] || inconclusive "row $id is not on screen"
  x=$(echo "$r" | jq '.x + ([16, .w / 2] | min)'); y=$(echo "$r" | jq '.y + .h / 2')
  tap_at "$x" "$y" ".node-row[data-node-id] .node-text-wrap" row "$id"
  sleep 1
  dump
  [ "$(dj .phone.focusId)" = "$id" ] || inconclusive "a tap on row $id's text did not focus it (focus $(dj .phone.focusId))"
  m=$(jq -c --arg id "$1" '[.shell.rowMenus[] | select(.id == $id)][0] // empty' "$BASE/dom.json")
  [ -n "$m" ] || missing "row $id's ⋯ while it is focused"
  tap_rect "$m" '.row-action[aria-label="Node menu"]' "row $id's ⋯" row "$id"
  sleep 0.8
  dump
  [ "$(dj .shell.menu.open)" = true ] || end_failed "a finger tap on row $id's ⋯ opened no menu"
}
# hold_then_menu ID — a 700 ms hold on row ID's text opens its menu at the press point (Phase 11).
hold_then_menu() {
  local id=$1 r x y n
  dump
  r=$(row_text "$id"); [ -n "$r" ] || inconclusive "row $id is not on screen"
  x=$(echo "$r" | jq '.x + ([16, .w / 2] | min)'); y=$(echo "$r" | jq '.y + .h / 2')
  n=$(jl_count)
  sk "hold:$(R "$x" "$y"),700" >/dev/null
  sleep 0.8
  python3 "$H" touch-down "$(jl)" "$n" | jq -e --arg id "$id" '.row == $id' >/dev/null || inconclusive "the long-press meant for row $id landed elsewhere"
  dump
  [ "$(dj .shell.menu.open)" = true ] || end_failed "a 700 ms hold on row $id's text opened no menu"
}
# pick ENTRY ID ROLE — the open menu's ENTRY tapped (its index named), then node ID's stored role ROLE.
pick() {
  local entry=$1 id=$2 role=$3 m idx labels
  labels=$(djc '[.shell.menu.items[].label]')
  m=$(menu_item "$entry"); [ -n "$m" ] || missing "the row menu's $entry for row $id (its items: $labels)"
  idx=$(menu_index "$entry")
  record "row $id's menu: $labels"
  tap_rect "$m" '[data-row-actions-menu] [role="menuitem"]' "$entry" item "$idx"
  check "$entry by finger: the store's tracker_role of $id is '$role'" "wait_for 5 \"[ \\\"\\\$(sq \\\"select tracker_role from nodes where id = '$id'\\\")\\\" = '$role' ]\""
}
g_promote() {
  local root s1 s2 i pid k want got cand ph1 ph2 ids bad
  isolate
  # The fixture, from the rows on screen: the first root with three or more children, and its first two
  # children with six or more children each (none a divider). The demo seed's first root and its first
  # two tasks: ten checkboxes each, every fourth one completed.
  root=$(jq -r '[.tracker.rows[] | select(.parent == null and .children >= 3 and .kind != "line")][0].id // empty' "$BASE/dom.json")
  [ -n "$root" ] || inconclusive "no root with three children on screen"
  s1=$(jq -r --arg r "$root" '[.tracker.rows[] | select(.parent == $r and .children >= 6 and .kind != "line")][0].id // empty' "$BASE/dom.json")
  s2=$(jq -r --arg r "$root" '[.tracker.rows[] | select(.parent == $r and .children >= 6 and .kind != "line")][1].id // empty' "$BASE/dom.json")
  [ -n "$s1" ] && [ -n "$s2" ] || inconclusive "the root $root has not two children with six children each on screen"
  [ "$(sq "select count(*) from nodes where tracker_role is not null")" = 0 ] || inconclusive "the store already has a tracker role (a re-run on the same store?)"
  record "the fixture: root $root, stages-to-be $s1 and $s2"
  # A root's ⋯ by finger → Make Project.
  focus_then_menu "$root"
  check "the root's menu offers Make Project and no stage or phase entry (D7)" "jq -e '[.shell.menu.items[].label] | (index(\"Make Project\") != null and index(\"Make Stage\") == null and index(\"Remove Phase\") == null)' '$BASE/dom.json'"
  pick "Make Project" "$root" project
  blur_all
  dump
  keep made-project
  check "the pane appears once a project counts (D9: $(dj '.tracker.pane != null'))" "[ \"\$(dj '.tracker.pane != null')\" = true ]"
  check "the root's chip reads Project, in the key tone (D10)" "jq -e --arg id '$root' '[.tracker.rows[] | select(.id == \$id)][0].chip | (. != null and .word == \"Project\" and .tone == \"key\")' '$BASE/dom.json'"
  # A child's long-press menu → Make Stage.
  hold_then_menu "$s1"
  check "a child of the project offers Make Stage and no project entry (D7)" "jq -e '[.shell.menu.items[].label] | (index(\"Make Stage\") != null and index(\"Make Project\") == null)' '$BASE/dom.json'"
  pick "Make Stage" "$s1" stage
  # Another child's ⋯ → Make Stage.
  focus_then_menu "$s2"
  pick "Make Stage" "$s2" stage
  blur_all
  staged unstage
  dump
  keep promoted
  shot 01-chips
  # The fixture's phases, in the store's sibling order (D3: every non-divider child of a counting stage).
  ph1=$(sq "select id from nodes where parent = '$s1' and kind != 'line' order by position, id" | jq -R . | jq -sc .)
  ph2=$(sq "select id from nodes where parent = '$s2' and kind != 'line' order by position, id" | jq -R . | jq -sc .)
  jq -n --arg root "$root" --arg s1 "$s1" --arg s2 "$s2" --argjson p1 "$ph1" --argjson p2 "$ph2" '{root: $root, s1: $s1, s2: $s2, p1: $p1, p2: $p2}' >"$BASE/fixture.json"
  cp "$BASE/fixture.json" "$EV/fixture.json"
  check "the store holds exactly three roles — the project and its two stages; no phase is stored (D2) ($(sq "select count(*) from nodes where tracker_role is not null"))" "[ \"\$(sq \"select count(*) from nodes where tracker_role is not null\")\" = 3 ]"
  # The chips read back from the dump: every row on screen of the fixture carries its own, every other
  # row none.
  want=$(jq -n --arg root "$root" --arg s1 "$s1" --arg s2 "$s2" --argjson p1 "$ph1" --argjson p2 "$ph2" \
    '{($root): "Project", ($s1): "Stage 1", ($s2): "Stage 2"} + ([$p1 | to_entries[] | {(.value): "Phase \(.key + 1)"}] | add) + ([$p2 | to_entries[] | {(.value): "Phase \(.key + 1)"}] | add)')
  got=$(jq -c '[.tracker.rows[] | {(.id): (.chip.word // null)}] | add' "$BASE/dom.json")
  echo "{\"want\": $want, \"got\": $got}" >"$EV/promote-chips.json"
  check "the chips on screen read PROJECT, STAGE 1, STAGE 2 and PHASE 1… in each stage, and no other row has one ($(jq -n --argjson w "$want" --argjson g "$got" '[$g | to_entries[] | select(.value != null)] | length') chips on screen)" \
    "jq -n -e --argjson w '$want' --argjson g '$got' '[\$g | to_entries[] | .value == (\$w[.key] // null)] | all'"
  check "at least the project, both stages and five phases of the first stage are on screen to be read" \
    "jq -n -e --argjson g '$got' --arg r '$root' --arg a '$s1' --arg b '$s2' --argjson p1 '$ph1' '(\$g[\$r] != null) and (\$g[\$a] != null) and (\$g[\$b] != null) and ([\$p1[] | select(\$g[.] != null)] | length) >= 5'"
  check "the phase chips are in the grey tone, the project's and the stages' in the key tone" \
    "jq -e '[.tracker.rows[] | select(.chip != null) | (.chip.word | startswith(\"Phase\")) == (.chip.tone == \"phase\")] | all' '$BASE/dom.json'"
  # D6: the promoted rows' text bold end to end in the store — the project, both stages and every phase
  # their promotion made, completed ones included.
  bad=""
  ids=$(jq -r '[.root, .s1, .s2] + .p1 + .p2 | .[]' "$BASE/fixture.json")
  for i in $ids; do
    python3 "$H" bold-whole "$(sq "select text from nodes where id = '$i'")" "$(sq "select bold_ranges from nodes where id = '$i'")" || bad="$bad $i"
  done
  check "D6: every promoted row's text is bold end to end in the store (the project, both stages, $(jq '.p1 + .p2 | length' "$BASE/fixture.json") phases)${bad:+ — not:$bad}" "[ -z '$bad' ]"
}

# pane (03) — D9 / D17: mounted at regular width with the project; its height the default 338 px; the
# tracker's em 14 × clamp(scale, 1, 1.6) at the iPad's text size and at its largest; the lane's stages
# and chevrons numbered as the outline (D4), completed phases green (D5), one chevron open by default
# (the first incomplete phase); every chevron 62 / 14 em tall, a collapsed one 64 / 14 em wide, a disc
# 20 / 14 em; the pane in the main column under the TopBar; Play in the TopBar (D11).
pane_sizes() {
  local label=$1 f
  f=$(dj .tracker.pane.fontPx)
  check "$label: the tracker's em is 14 × clamp(font / 14, 1, 1.6) = $(jq -n --argjson s "$(dj .tracker.font)" '14 * ([[$s / 14, 1] | max, 1.6] | min)') px (font $(dj .tracker.font); drawn $f px)" \
    "jq -e '(14 * ([[.tracker.font / 14, 1] | max, 1.6] | min)) as \$e | ((.tracker.pane.fontPx - \$e) | fabs) <= 0.05' '$BASE/dom.json'"
  check "$label: every chevron is 62 / 14 em tall ($(jq -n --argjson f "$f" '62 * $f / 14') px, ±1)" "jq -e --arg id '$ROOT' --argjson f '$f' '[(.tracker.projects[] | select(.id == \$id)).phases[] | ((.chev.h - 62 * \$f / 14) | fabs) <= 1] | (length > 0 and all)' '$BASE/dom.json'"
  check "$label: every collapsed chevron is 64 / 14 em wide and every disc 20 / 14 em ($(jq -n --argjson f "$f" '64 * $f / 14') / $(jq -n --argjson f "$f" '20 * $f / 14') px, ±1)" \
    "jq -e --arg id '$ROOT' --argjson f '$f' '[(.tracker.projects[] | select(.id == \$id)).phases[] | (if .open then true else ((.chev.w - 64 * \$f / 14) | fabs) <= 1 end) and ((.disc.h - 20 * \$f / 14) | fabs) <= 1] | all' '$BASE/dom.json'"
}
g_pane() {
  local exp
  isolate
  need_project
  dump
  keep docked
  check "the pane is mounted in a regular-width window with the project (D9)" "jq -e '.tracker.pane != null and .tracker.body.withTracker and .tracker.widthClass == \"regular\"' '$BASE/dom.json'"
  check "the pane draws the project: its two stages numbered 1 and 2 (D4)" "[ \"\$(pjc '[.stages[].number]')\" = '[1,2]' ] && [ \"\$(pjc '.stages | map(.id)')\" = \"\$(jq -c '[.s1, .s2]' '$BASE/fixture.json')\" ]"
  check "its chevrons are the stages' phases in order, numbered from 1 in each stage (D3, D4)" \
    "[ \"\$(pjc '[.phases[].id]')\" = \"\$(jq -c '.p1 + .p2' '$BASE/fixture.json')\" ] && pj '[.phases | group_by(.stage)[] | [.[].number] == [range(1; length + 1)]] | all' | grep -qx true"
  check "a completed phase's chevron is drawn complete, and only those (D5)" "pj '[.phases[] | .done == .drawnDone] | all' | grep -qx true"
  exp=$(pj '[.phases[] | select(.done | not)][0].id')
  check "exactly one chevron is open by default — the first incomplete phase ($exp) (D12)" "[ \"\$(pjc '[.phases[] | select(.open) | .id]')\" = '[\"$exp\"]' ]"
  check "the pane's height is the default 338 px (±1; drawn $(dj .tracker.pane.rect.h))" "jq -e '.tracker.view.paneHeight == null and ((.tracker.pane.rect.h - 338) | fabs) <= 1' '$BASE/dom.json'"
  check "the pane sits under the TopBar (y $(dj .tracker.pane.rect.y) = the TopBar's foot $(dj .shell.topbarBottom), ±1) across the main column (x $(dj .tracker.pane.rect.x), w $(dj .tracker.pane.rect.w) = the outline's $(djc .shell.outlineRect))" \
    "jq -e '((.tracker.pane.rect.y - .shell.topbarBottom) | fabs) <= 1 and ((.tracker.pane.rect.x - .shell.outlineRect.x) | fabs) <= 1 and ((.tracker.pane.rect.w - .shell.outlineRect.w) | fabs) <= 1' '$BASE/dom.json'"
  check "the outline starts under the pane and its divider ($(djc .shell.outlineRect))" "jq -e '.shell.outlineRect.y >= .tracker.pane.rect.y + .tracker.pane.rect.h' '$BASE/dom.json'"
  check "the lane lies inside the pane across ($(pjc '.lane.rect') in $(djc .tracker.pane.rect))" "pj '.lane.rect' | jq -e --argjson p \"\$(djc .tracker.pane.rect)\" '.x >= \$p.x - 0.5 and .x + .w <= \$p.x + \$p.w + 0.5'"
  check "Play is in the TopBar, unpressed (D11)" "jq -e '.tracker.play != null and .tracker.play.pressed == \"false\" and .tracker.play.label == \"Presentation Mode\" and .tracker.play.hit' '$BASE/dom.json'"
  record "the lane: $(pjc '.lane | {scrollWidth, clientWidth, touchAction, overflowX}'); the project head $(pjc .head)"
  pane_sizes "at the iPad's text size"
  staged font-cap
  dump
  keep font-cap
  shot 02-pane-large-text
  record "at the largest text size: font $(dj .tracker.font), the tracker's em $(dj .tracker.pane.fontPx) px, the pane $(djc .tracker.pane.rect)"
  pane_sizes "at the largest text size"
  check "at the largest text size the tracker's em stops at 1.6 × 14 = 22.4 px (D17's clamp)" "jq -e '.tracker.font >= 22.4 and ((.tracker.pane.fontPx - 22.4) | fabs) <= 0.05' '$BASE/dom.json'"
  staged font-reset
}

# chevrons (04) — D13 by finger: a tap on a collapsed chevron expands it (the other open one stays open:
# per chevron, D12); a tap on an expanded chevron OFF its title collapses it and edits nothing; a tap on
# the project's caret folds the lane, another unfolds it; each written to the window's view.
g_chevrons() {
  local p3 p2 x y c v
  isolate
  need_project
  p2=$(pj '[.phases[] | select(.open)][0].id')
  # A collapsed, incomplete chevron wholly inside the lane's box, after the open one.
  p3=$(jq -r --arg id "$ROOT" '(.tracker.projects[] | select(.id == $id)) as $p | [$p.phases[] | select((.open | not) and (.done | not) and .cell.x >= $p.lane.rect.x and .cell.x + .cell.w <= $p.lane.rect.x + $p.lane.rect.w)][0].id // empty' "$BASE/dom.json")
  [ -n "$p2" ] && [ "$p2" != null ] || inconclusive "no chevron is open at the start"
  [ -n "$p3" ] || inconclusive "no collapsed incomplete chevron wholly in view"
  c=$(pjc "[.phases[] | select(.id == \"$p3\")][0].chev")
  [ "$(echo "$c" | jq .hit)" = true ] || inconclusive "the chevron $p3 is covered at its centre"
  tap_rect "$c" ".tracker-chev" "chevron $p3" phase "$p3"
  sleep 0.9
  dump
  keep expanded
  check "a tap on a collapsed chevron expands it ($p3)" "[ \"\$(pj '[.phases[] | select(.id == \"$p3\")][0].open')\" = true ]"
  check "…and the chevron open before stays open (each chevron its own, D12)" "[ \"\$(pj '[.phases[] | select(.id == \"$p2\")][0].open')\" = true ]"
  check "…written to the window's view as that chevron alone ($(djc .tracker.view.chevrons))" "jq -e --arg r '$ROOT' --arg p '$p3' '.tracker.view.chevrons == {(\$r): {(\$p): true}}' '$BASE/dom.json'"
  check "…and nothing is being edited (a tap on a collapsed chevron edits nothing)" "[ \"\$(dj .tracker.label)\" = null ]"
  shot 03-chevrons
  # Off the title: halfway between the chevron's left edge and its disc, on the word "Phase".
  c=$(pjc "[.phases[] | select(.id == \"$p2\")][0]")
  x=$(echo "$c" | jq '(.chev.x + .disc.x) / 2'); y=$(echo "$c" | jq '.chev.y + .chev.h / 2')
  tap_at "$x" "$y" ".tracker-chev" phase "$p2"
  sleep 0.9
  dump
  check "a tap on an expanded chevron off its title collapses it ($p2)" "[ \"\$(pj '[.phases[] | select(.id == \"$p2\")][0].open')\" = false ]"
  check "…edits nothing (D13: only the title edits)" "[ \"\$(dj .tracker.label)\" = null ] && [ \"\$(dj .phone.focusId)\" = null ]"
  check "…and is written to the window's view ($(djc .tracker.view.chevrons))" "jq -e --arg r '$ROOT' --arg p '$p2' --arg q '$p3' '.tracker.view.chevrons == {(\$r): {(\$q): true, (\$p): false}}' '$BASE/dom.json'"
  c=$(pjc .caret)
  [ -n "$c" ] && [ "$c" != null ] || missing "the project's fold caret"
  tap_rect "$c" ".tracker-pcaret" "the project's caret" project "$ROOT"
  sleep 1
  dump
  keep folded
  check "a tap on the project's caret folds its lane (folded, the caret aria-expanded false, the project's box its head alone: $(pjc .rect))" \
    "[ \"\$(pj '.folded and .caretExpanded == \"false\" and (.rect.h <= .head.h + 2)')\" = true ]"
  check "…written to the window's view ($(djc .tracker.view.folded))" "jq -e --arg r '$ROOT' '.tracker.view.folded == [\$r]' '$BASE/dom.json'"
  check "…and the chevrons' states are kept under the fold" "jq -e --arg r '$ROOT' --arg p '$p2' --arg q '$p3' '.tracker.view.chevrons == {(\$r): {(\$q): true, (\$p): false}}' '$BASE/dom.json'"
  c=$(pjc .caret)
  tap_rect "$c" ".tracker-pcaret" "the project's caret" project "$ROOT"
  sleep 1
  dump
  check "a second tap on the caret unfolds it ($(pjc '{folded, rect}'))" "[ \"\$(pj '(.folded | not) and .caretExpanded == \"true\" and .rect.h > .head.h + 40')\" = true ] && jq -e '.tracker.view.folded == []' '$BASE/dom.json'"
}

# handle (05) — D19 / step 3.4 on the iPad: the divider's grip visible at rest (opacity 1, at its
# centre a tap lands on the handle, `touch-action: none`, a 120 × 44 / 14 em band centred on the line);
# a finger drag down by DRAG_PX follows 1:1 mid-drag (read while the finger is still down) and commits
# that height on the lift; and the height is kept across a relaunch (the window's view, persisted).
DRAG_PX=120
relaunch() {
  local n
  n=$(jl_count)
  xcrun simctl terminate "$U" "$BUNDLE" >/dev/null 2>&1 || true
  sleep 1
  SIMCTL_CHILD_PROMPTFLOW_STORE="$LEAF" SIMCTL_CHILD_PROMPTFLOW_SPIKE=1 \
    xcrun simctl launch "$U" "$BUNDLE" >/dev/null 2>&1 || helper_failed "simctl launch (the relaunch)" 1
  wait_for 60 "python3 '$H' first-since '$(jl)' $n session" || inconclusive "the relaunch logged no session within 60 s"
  sleep 2
  nf fold
  sleep 0.5
}
g_handle() {
  local h x y y2 h0 f n mid
  isolate
  need_project
  f=$(dj .tracker.pane.fontPx)
  h=$(djc .tracker.split.hit)
  [ -n "$h" ] && [ "$h" != null ] || missing "the divider's handle"
  check "the grip is visible at rest on the iPad (opacity $(dj .tracker.split.gripOpacity), $(dj .tracker.split.gripVisibility))" "jq -e '.tracker.split.gripOpacity == 1 and .tracker.split.gripVisibility == \"visible\" and .tracker.split.grip.w > 0 and .tracker.split.grip.h > 0' '$BASE/dom.json'"
  check "a tap at the handle's centre lands on it (nothing covers it)" "jq -e '.tracker.split.hit.hit' '$BASE/dom.json'"
  check "the handle takes touch-action: none (D19: a finger on it drags the pane, never pans the page)" "[ \"\$(dj .tracker.split.hitTouchAction)\" = none ]"
  check "the handle is the iPad's 120 × 44 / 14 em band ($(echo "$h" | jq -c '{w, h}') at $f px a em, ±1) centred on the divider line (y $(dj .tracker.split.rect.y))" \
    "jq -e --argjson f '$f' '.tracker.split.hit as \$h | ((\$h.w - 120 * \$f / 14) | fabs) <= 1 and ((\$h.h - 44 * \$f / 14) | fabs) <= 1 and (((\$h.y + \$h.h / 2) - (.tracker.split.rect.y + .tracker.split.rect.h / 2)) | fabs) <= 1' '$BASE/dom.json'"
  h0=$(dj .tracker.pane.rect.h)
  read -r x y < <(centre "$h")
  y2=$(jq -n --argjson y "$y" --argjson d "$DRAG_PX" '$y + $d')
  n=$(jl_count)
  fingers_bg "fdown:$(R "$x" "$y")" sleep:150 "fmove:$(R "$x" "$y2"),400" sleep:2600 fup
  sleep 1.6
  dump
  keep mid-drag
  shot 04-handle-drag
  python3 "$H" touch-down "$(jl)" "$n" >"$BASE/down.json" || inconclusive "the finger on the handle never reached the page"
  [ "$(jq -r .hit "$BASE/down.json")" = ".tracker-splithit" ] || inconclusive "the finger meant for the handle landed on $(jq -r .hit "$BASE/down.json")"
  mid=$(dj .tracker.pane.rect.h)
  check "mid-drag the pane follows the finger 1:1 ($h0 → $mid px for $DRAG_PX pt, ±2), the drag shown (.tracker-resizing)" \
    "jq -e --argjson a '$h0' --argjson d '$DRAG_PX' '((.tracker.pane.rect.h - (\$a + \$d)) | fabs) <= 2 and .tracker.body.resizing' '$BASE/dom.json'"
  fingers_wait
  sleep 0.5
  dump
  keep dragged
  check "the lift commits the drawn height ($(dj .tracker.pane.rect.h) px) to the window's view (paneHeight $(dj .tracker.view.paneHeight))" \
    "jq -e --argjson a '$h0' --argjson d '$DRAG_PX' '((.tracker.pane.rect.h - (\$a + \$d)) | fabs) <= 2 and ((.tracker.view.paneHeight - .tracker.pane.rect.h) | fabs) <= 1 and (.tracker.body.resizing | not)' '$BASE/dom.json'"
  check "no pointercancel took the drag (the handle's touch-action held it)" "[ \"\$(python3 '$H' all-since '$(jl)' '$n' pointercancel | jq 'length')\" = 0 ]"
  echo "$(dj .tracker.view.paneHeight)" >"$BASE/dragged"
  relaunch
  dump
  keep relaunched
  check "after a relaunch the pane keeps the dragged height (paneHeight $(dj .tracker.view.paneHeight), drawn $(dj .tracker.pane.rect.h) px; dragged $(cat "$BASE/dragged"))" \
    "jq -e --argjson d \"\$(cat '$BASE/dragged')\" '.tracker.view.paneHeight == \$d and ((.tracker.pane.rect.h - \$d) | fabs) <= 1' '$BASE/dom.json'"
}

# lane (06) — D19: a finger swipe along a lane wider than the pane scrolls it sideways. The finger
# glides SWIPE_PX − SWIPE_TAIL in 500 ms, then the last SWIPE_TAIL pt over 400 ms — a slow tail, so UIKit
# lets go of it at about 10 pt/s and the lane does not fling on (measured: a 0-px glide does not do it,
# UIKit ignores samples that do not move, and the lane coasted 245 px after the lift; with the tail, 0) —
# and lifts. The lane's travel is read by the PAGE while the finger is still down: its last `xscroll`
# record of the lane (the recorder's, at each scroll event the page dispatches — about one a frame
# through the swipe) stamped before the lift's touchend (`touchend-done`'s `at`), the helper's
# `lane-swipe`. Never an F10 dump: the page cannot answer one while UIKit tracks the native pan (the
# dump's `spike_input_state` waits on the main thread), so every clock-timed "mid-swipe" dump came back
# about 1 s late, after the lift, in the fling (the Phase 6 review's F1). Judged: the lane followed the
# finger — the finger's travel, less what it moved before iOS's pan took the touch (UIKit's threshold and
# WebKit's touchstart round trip: about 24 pt, so 276 / 277 for 300 measured), SWIPE_LOW below to
# SWIPE_HIGH above; after the lift (a dump) the lane stays scrolled and nothing else has moved — not the
# outline, not the pane's own scroll, not the page; the swipe toggled no chevron and edited nothing. A
# lift the page never saw is INCONCLUSIVE; a lane that moved only after the lift FAILED.
SWIPE_PX=300
SWIPE_TAIL=4
SWIPE_LOW=40
SWIPE_HIGH=10
g_lane() {
  local l y x0 x1 xt n s0 o0 p0 v0 sw pre after
  isolate
  need_project
  l=$(pjc .lane)
  record "the lane: $(echo "$l" | jq -c '{rect, scrollLeft, scrollWidth, clientWidth, touchAction, overflowX}')"
  echo "$l" | jq -e '.scrollWidth > .clientWidth + 100' >/dev/null || inconclusive "the lane is not wider than the pane ($(echo "$l" | jq -c '{scrollWidth, clientWidth}'))"
  check "the lane scrolls sideways (overflow-x $(echo "$l" | jq -r .overflowX)) and leaves a finger's pan to the browser (touch-action $(echo "$l" | jq -r .touchAction))" "echo '$l' | jq -e '(.overflowX == \"auto\" or .overflowX == \"scroll\") and (.touchAction == \"auto\" or (.touchAction | test(\"pan-x\")))'"
  y=$(pj '.phases[0].chev | .y + .h / 2')
  x0=$(echo "$l" | jq '.rect.x + .rect.w * 0.75'); x1=$(jq -n --argjson x "$x0" --argjson d "$SWIPE_PX" '$x - $d'); xt=$(jq -n --argjson x "$x1" --argjson d "$SWIPE_TAIL" '$x + $d')
  s0=$(echo "$l" | jq .scrollLeft); o0=$(dj .tracker.outline.scrollTop); p0=$(dj .tracker.pane.scrollTop); v0=$(djc .tracker.view)
  n=$(jl_count)
  fingers_bg "fdown:$(R "$x0" "$y")" sleep:60 "fmove:$(R "$xt" "$y"),500" "fmove:$(R "$x1" "$y"),400" fup
  fingers_wait
  sleep 1
  # After the lift: the page's records up to here are in the log once this dump's own record is.
  dump
  keep swiped
  shot 05-lane-scrolled
  python3 "$H" touch-down "$(jl)" "$n" >"$BASE/down.json" || inconclusive "the finger on the lane never reached the page"
  jq -e --arg id "$ROOT" '.project == $id' "$BASE/down.json" >/dev/null || inconclusive "the finger meant for the lane landed elsewhere ($(jq -c '{hit, project}' "$BASE/down.json"))"
  sw=$(python3 "$H" lane-swipe "$(jl)" "$n" "$ROOT") || end_failed "the swipe's reader (h.py lane-swipe) failed"
  echo "$sw" >"$EV/$GKEY-swipe.json"
  [ "$(echo "$sw" | jq -r .lift)" != null ] || inconclusive "the page saw no lift (no touchend-done after the finger's pointerdown): the swipe's reading has no end to be judged against"
  record "the swipe as the page saw it: the lift $(echo "$sw" | jq '(.lift - .down) | round') ms after the down; $(echo "$sw" | jq .nPre) sideways sample(s) of the lane before it (the last at +$(echo "$sw" | jq '(.pre.t // .down) - .down | round') ms, scrollLeft $(echo "$sw" | jq -r '.pre.left // "none"')), $(echo "$sw" | jq .nPost) after it (the last scrollLeft $(echo "$sw" | jq -r '.post.left // "none"'))"
  pre=$(echo "$sw" | jq -r '.pre.left // "null"')
  after=$(pj .lane.scrollLeft)
  if [ "$pre" = null ]; then
    if [ "$(echo "$sw" | jq .nPost)" -gt 0 ]; then
      step FAILED "the lane did not move while the finger was down — only after the lift ($(echo "$sw" | jq .nPost) sample(s), to scrollLeft $(echo "$sw" | jq -r .post.left))"
    elif jq -n -e --argjson a "$s0" --argjson b "$after" '(($b - $a) | fabs) > 1' >/dev/null; then
      inconclusive "the lane moved ($s0 → $after) but the page recorded no xscroll for it: the reading is missing, not the scroll"
    else
      step FAILED "the lane never moved under the finger (scrollLeft $s0 → $after after the lift, no xscroll record)"
    fi
    not_reached "after the lift the lane stays scrolled (no reading from while the finger was down to hold it to)"
  else
    check "while the finger was still down the lane followed it: scrollLeft $s0 → $pre for $SWIPE_PX pt (the page's last sideways sample of the lane, $(echo "$sw" | jq '(.lift - .pre.t) | round') ms before the lift; the finger's travel −$SWIPE_LOW / +$SWIPE_HIGH pt)" \
      "jq -n -e --argjson a '$s0' --argjson b '$pre' --argjson d '$SWIPE_PX' --argjson lo '$SWIPE_LOW' --argjson hi '$SWIPE_HIGH' '((\$b - \$a) - \$d) as \$e | \$e >= -\$lo and \$e <= \$hi'"
    check "after the lift the lane stays scrolled (scrollLeft $after ≥ $pre − 1)" \
      "jq -n -e --argjson a '$after' --argjson p '$pre' '\$a >= \$p - 1'"
    record "after the lift the lane moved on by $(jq -n --argjson a "$after" --argjson p "$pre" '$a - $p') px (the slow tail lets go with no fling)"
  fi
  check "…and nothing else has moved: the outline (scrollTop $o0 → $(dj .tracker.outline.scrollTop)), the pane ($p0 → $(dj .tracker.pane.scrollTop)), the page ($(djc .tracker.page))" \
    "jq -e --argjson o '$o0' --argjson p '$p0' '.tracker.outline.scrollTop == \$o and .tracker.pane.scrollTop == \$p and .tracker.page.scrollX == 0 and .tracker.page.scrollY == 0' '$BASE/dom.json'"
  check "the swipe toggled no chevron and edited nothing (the view as it was)" "jq -e --argjson v '$v0' '.tracker.view == \$v and .tracker.label == null' '$BASE/dom.json'"
  record "iOS's pan took the touch: $(python3 "$H" all-since "$(jl)" "$n" pointercancel | jq length) pointercancel(s)"
}

# label (07) — D13 / D14 with the SOFT keyboard (Phase 12's device mode). First, staged by finger, the
# open phase's outline row is given a second line (a tap at the end of its text, the keyboard bar's New
# line, one letter typed on the soft keyboard, then blurred), so the label's FIRST line is not the whole
# text. Then: a tap on the open chevron's title edits it — the label focused with a caret, a soft keyboard
# up, the keyboard bar in its `field` mode; two letters typed on the soft keyboard's own keys land in the
# node's first line at the caret and the second line is kept byte for byte (read back from the store);
# the bar's Dismiss ends the edit and puts the keyboard down.
g_label() {
  local p t r x y n l nl before after caret ins dis
  isolate
  need_project
  p=$(pj '[.phases[] | select(.open)][0].id')
  [ -n "$p" ] && [ "$p" != null ] || inconclusive "no chevron is open"
  # The second line, by finger.
  dump
  r=$(row_text "$p"); [ -n "$r" ] || inconclusive "the open phase's outline row is not on screen"
  n=$(jl_count); l=$(log_count)
  tap_at "$(echo "$r" | jq '.x + .w - 2')" "$(echo "$r" | jq '.y + .h / 2')" ".node-row[data-node-id] .node-text-wrap" row "$p"
  kb_wait "$n" any 3 soft || inconclusive "no soft keyboard after a finger tap at the end of the open phase's row"
  sleep 0.8
  dump
  nl=$(jq -c '.targets["[data-kb-action=\"newline\"]"] // empty' "$BASE/dom.json")
  [ -n "$nl" ] && [ "$(echo "$nl" | jq .hit)" = true ] || inconclusive "the keyboard bar's New line is not on screen (the bar: $(djc .phone.strip))"
  kb_frame "$l"
  # The bar's buttons all match Phase 12's `[data-kb-action]`, which comes first in TAP_TARGETS: the
  # button pressed is named by the strip's own record of the click (its action).
  n=$(jl_count)
  tap_rect "$nl" '[data-kb-action]' "the bar's New line"
  sleep 0.5
  [ "$(python3 "$H" all-since "$(jl)" "$n" strip | jq -r '.[0].action // empty')" = newline ] || inconclusive "the tap meant for the bar's New line pressed $(python3 "$H" all-since "$(jl)" "$n" strip | jq -c 'map(.action)')"
  n=$(jl_count)
  key_tap "$KEY_F_X"
  inserts_since "$n" 1 || inconclusive "the soft keyboard's key on the second line did not reach the page"
  sleep 0.6
  blur_all
  before=$(sq "select text from nodes where id = '$p'")
  printf '%s' "$before" >"$BASE/before.txt"
  [ "$(python3 "$H" newlines "$BASE/before.txt")" = 1 ] || inconclusive "the staging did not give the phase exactly two lines ($(python3 "$H" newlines "$BASE/before.txt") newline(s))"
  record "staged by finger: the phase $p's text now two lines ($(python3 "$H" u16len "$before") units)"
  dump
  t=$(pjc "[.phases[] | select(.id == \"$p\")][0].title")
  [ -n "$t" ] && [ "$t" != null ] || missing "the open chevron's title"
  check "the chevron's title shows the first line only ($(pj "[.phases[] | select(.id == \"$p\")][0].titleLength") of $(python3 "$H" u16len "$before") units; D14)" \
    "[ \"\$(pj '[.phases[] | select(.id == \"$p\")][0].titleLength')\" -lt \"\$(python3 '$H' u16len \"\$(cat '$BASE/before.txt')\")\" ]"
  read -r x y < <(centre "$t")
  n=$(jl_count); l=$(log_count)
  tap_at "$x" "$y" ".tracker-title" phase "$p"
  kb_wait "$n" any 3 soft || inconclusive "no soft keyboard came up after a finger tap on the title (is the device still in soft-keyboard mode?)"
  sleep 0.8
  dump
  keep editing
  check "a tap on an open chevron's title edits it (D13): the label of $p in edit, focused, with a caret ($(djc '.tracker.label | {id, kind, focused, caret, collapsed}'))" \
    "jq -e --arg p '$p' '.tracker.label != null and .tracker.label.id == \$p and .tracker.label.kind == \"phase\" and .tracker.label.editing and .tracker.label.focused and (.tracker.label.caret | type) == \"number\" and .tracker.label.collapsed' '$BASE/dom.json'"
  check "the soft keyboard is up ($(jq -c '{phase, soft, height}' "$BASE/kb.json"))" "soft_up"
  check "the keyboard bar shows in its field mode, Dismiss alone ($(djc .phone.strip.mode))" "[ \"\$(dj .phone.strip.mode)\" = field ]"
  caret=$(dj .tracker.label.caret)
  kb_frame "$l"
  record "the keyboard's trace: $(echo "$KBLINE" | jq -c '{h, soft, docked, raw, screen}')"
  shot 06-label-keyboard
  # f, then j, on the asdf row (KEY_ROW_UP above the keyboard's bottom).
  n=$(jl_count)
  key_tap "$KEY_F_X"
  key_tap "$KEY_J_X"
  inserts_since "$n" 2 || inconclusive "the soft keyboard's two key taps did not both reach the page as text ($(python3 "$H" all-since "$(jl)" "$n" beforeinput | jq -c 'map(.inputType)'))"
  sleep 1
  after=$(sq "select text from nodes where id = '$p'")
  printf '%s' "$after" >"$BASE/after.txt"
  ins=$(python3 "$H" inserted "$before" "$after")
  record "the store's text of $p: $(python3 "$H" u16len "$before") → $(python3 "$H" u16len "$after") units; inserted $ins (the caret at $caret)"
  check "the two letters typed on the soft keyboard land in the node's first line at the caret ($caret), its second line and the rest byte for byte (D14; read back from the store)" \
    "python3 '$H' typed '$BASE/before.txt' '$BASE/after.txt' '$caret' '$TYPED'"
  dump
  check "…and the label is still being edited with the keyboard up" "jq -e --arg p '$p' '.tracker.label.id == \$p and .tracker.label.focused' '$BASE/dom.json' && soft_up"
  dis=$(jq -c '.targets["[data-kb-action]"] // empty' "$BASE/dom.json")
  [ -n "$dis" ] || missing "the keyboard bar's Dismiss"
  n=$(jl_count)
  tap_rect "$dis" "[data-kb-action]" "the bar's Dismiss"
  sleep 1.2
  dump
  keep dismissed
  check "the tap was the bar's Dismiss (a strip record: $(python3 "$H" all-since "$(jl)" "$n" strip | jq -c 'map(.action)'))" "[ \"\$(python3 '$H' all-since '$(jl)' '$n' strip | jq -r '.[0].action // empty')\" = dismiss ]"
  check "Dismiss ends the edit: no label edited, nothing focused ($(dj .phone.active))" "jq -e '.tracker.label == null and .phone.focusId == null and .phone.active != \"editor\"' '$BASE/dom.json'"
  check "…and puts the soft keyboard down" "kb_wait '$n' hide 3 && ! soft_up"
  printf '%s' "$(sq "select text from nodes where id = '$p'")" >"$BASE/kept.txt"
  check "the store keeps the typed text after the edit ends" "cmp -s '$BASE/after.txt' '$BASE/kept.txt'"
}

# present (08) — D11 / D15 / D19 by finger: Play by tap; only Play in the TopBar, pressed; the options
# dock opened by a tap on its dots and closed by a tap outside (on its scrim, which takes that tap, so
# nothing else happens); the current marker dragged by a finger to another chevron along its lane,
# read mid-drag and stored on the phase it was dropped under; Play by tap leaves with the view as it was
# (5.9); entered again, the hardware Esc (the run's first HID key) leaves too.
g_present() {
  local b v0 vin d out mk tgt x0 y0 x1 n vbefore
  isolate
  need_project
  vin=$(djc .tracker.view)
  b=$(djc .tracker.play)
  [ -n "$b" ] && [ "$b" != null ] || missing "the TopBar's Play"
  tap_rect "$b" '.topbar-right .bar-btn[aria-label="Presentation Mode"]' "Play"
  sleep 1.2
  dump
  keep presenting
  shot 07-presentation
  check "Play by tap enters Presentation Mode (presenting, the pane laid over the window, every label read-only)" "jq -e '.tracker.presenting and .tracker.pane.present and .tracker.body.presenting and .tracker.readOnly' '$BASE/dom.json'"
  check "the TopBar shows only Play, pressed ($(djc '[.tracker.topbarButtons[].label]'))" "jq -e '[.tracker.topbarButtons[].label] == [\"Leave Presentation Mode\"] and .tracker.play.pressed == \"true\"' '$BASE/dom.json'"
  check "entering changed nothing in the view (5.9)" "jq -e --argjson v '$vin' '.tracker.view == \$v' '$BASE/dom.json'"
  # The dock: open by a tap on its dots, closed by a tap outside.
  d=$(djc .tracker.present.dock.dots)
  [ -n "$d" ] && [ "$d" != null ] || missing "the options dock's dots"
  tap_rect "$d" ".pm-dots" "the dock's dots"
  sleep 1
  dump
  keep dock-open
  shot 08-dock-open
  check "a tap on the dots opens the dock: its row of three switches (SHOW STAGE NUMBERS since 2026-12-23), the scrim for a finger's outside tap (D19)" "jq -e '.tracker.present.dock.open and .tracker.present.dock.dotsExpanded == \"true\" and (.tracker.present.dock.toggles | length) == 3 and all(.tracker.present.dock.toggles[]; .hit) and .tracker.present.scrim != null' '$BASE/dom.json'"
  # Outside: the stage's top-left corner, away from the lanes, the dock and PROJECTS.
  out=$(jq -c '.tracker.present.stage | {x: (.x + 40), y: (.y + 40)}' "$BASE/dom.json")
  vbefore=$(djc .tracker.view)
  tap_at "$(echo "$out" | jq .x)" "$(echo "$out" | jq .y)" ".pm-dockscrim"
  sleep 1
  dump
  check "a tap outside closes the dock (closed, no scrim)" "jq -e '(.tracker.present.dock.open | not) and .tracker.present.scrim == null' '$BASE/dom.json'"
  check "…and does nothing else (still presenting, the view as it was, nothing folded or toggled)" "jq -e --argjson v '$vbefore' '.tracker.presenting and .tracker.view == \$v' '$BASE/dom.json'"
  # The marker: under the first incomplete phase, dragged two chevrons on.
  mk=$(pjc '[.phases[] | select(.marked)][0] // empty')
  [ -n "$mk" ] || missing "the current marker (D15: under the first incomplete phase)"
  check "the marker sits under the first incomplete phase, shown, touch-action: none (D15, D19)" \
    "[ \"\$(echo '$mk' | jq -r .id)\" = \"\$(pj '[.phases[] | select(.done | not)][0].id')\" ] && echo '$mk' | jq -e '.marker.visibility == \"visible\" and .marker.touchAction == \"none\" and .marker.hit'"
  tgt=$(jq -c --arg id "$ROOT" --arg m "$(echo "$mk" | jq -r .id)" '(.tracker.projects[] | select(.id == $id)) as $p | ($p.phases | map(.id) | index($m)) as $i | [$p.phases[($i + 2):][] | select(.cell.x + .cell.w <= $p.lane.rect.x + $p.lane.rect.w)][0] // empty' "$BASE/dom.json")
  [ -n "$tgt" ] || inconclusive "no chevron two on from the marker's is in view to drop it under"
  read -r x0 y0 < <(centre "$(echo "$mk" | jq -c .marker)")
  x1=$(echo "$tgt" | jq --argjson f "$(dj .tracker.pane.fontPx)" '.cell.x + (.cell.w - 12 * $f / 14) / 2')
  n=$(jl_count)
  fingers_bg "fdown:$(R "$x0" "$y0")" sleep:120 "fmove:$(R "$x1" "$y0"),500" sleep:1800 fup
  sleep 1.4
  dump
  keep mid-marker
  python3 "$H" touch-down "$(jl)" "$n" >"$BASE/down.json" || inconclusive "the finger on the marker never reached the page"
  [ "$(jq -r .hit "$BASE/down.json")" = ".tracker-marker" ] || inconclusive "the finger meant for the marker landed on $(jq -r .hit "$BASE/down.json")"
  check "mid-drag the marker follows the finger to the chevron under it ($(echo "$tgt" | jq -r .id)), the grabbing hand held" \
    "jq -e --arg t \"\$(echo '$tgt' | jq -r .id)\" '.tracker.markerDrag.phaseId == \$t and .tracker.pane.grabbing' '$BASE/dom.json'"
  fingers_wait
  sleep 0.6
  dump
  keep marker-dropped
  shot 09-marker-moved
  check "the lift drops it there: drawn under $(echo "$tgt" | jq -r .id) and stored for the project in the window's view ($(djc .tracker.view.present.markers))" \
    "jq -e --arg r '$ROOT' --arg t \"\$(echo '$tgt' | jq -r .id)\" '.tracker.markerDrag == null and .tracker.view.present.markers == {(\$r): \$t} and ([(.tracker.projects[] | select(.id == \$r)).phases[] | select(.marked) | .id] == [\$t])' '$BASE/dom.json'"
  # Leave by Play.
  v0=$(djc .tracker.view)
  b=$(djc .tracker.play)
  tap_rect "$b" '.topbar-right .bar-btn[aria-label="Leave Presentation Mode"]' "Play (pressed)"
  sleep 1.2
  dump
  keep left-by-play
  check "Play by tap leaves Presentation Mode (docked again, labels editable, the TopBar's other buttons back: $(dj '.tracker.topbarButtons | length'))" \
    "jq -e '(.tracker.presenting | not) and (.tracker.pane.present | not) and (.tracker.readOnly | not) and .tracker.play.label == \"Presentation Mode\" and (.tracker.topbarButtons | length) > 1' '$BASE/dom.json'"
  check "…and nothing changed in the view (5.9: $(djc .tracker.view))" "jq -e --argjson v '$v0' '.tracker.view == \$v' '$BASE/dom.json'"
  check "…the chevrons, folds and height as before Play (only the dragged marker is new)" "jq -e --argjson v '$vin' '.tracker.view.chevrons == \$v.chevrons and .tracker.view.folded == \$v.folded and .tracker.view.paneHeight == \$v.paneHeight' '$BASE/dom.json'"
  # In again by Play, out by the hardware Esc.
  b=$(djc .tracker.play)
  tap_rect "$b" '.topbar-right .bar-btn[aria-label="Presentation Mode"]' "Play"
  sleep 1.2
  dump
  [ "$(dj .tracker.presenting)" = true ] || inconclusive "Play did not enter Presentation Mode the second time"
  v0=$(djc .tracker.view)
  n=$(jl_count)
  sk escape >/dev/null
  sleep 1.2
  dump
  keep left-by-esc
  python3 "$H" all-since "$(jl)" "$n" keydown | jq -e '[.[] | select(.key == "Escape")] | length >= 1' >/dev/null || inconclusive "the hardware Esc never reached the page"
  check "the hardware Esc leaves Presentation Mode" "jq -e '(.tracker.presenting | not) and (.tracker.pane.present | not)' '$BASE/dom.json'"
  check "…and nothing changed in the view" "jq -e --argjson v '$v0' '.tracker.view == \$v' '$BASE/dom.json'"
}

# compact (09) — D9 / D10 / D11: the spike's F8 viewport hook (`spike_viewport`, the WKWebView's frame
# inside the full-screen window: a real resize and a real width class) stepped to 760 and 700 keeps the
# pane (regular), at 699 hides it and Play (compact) while the chips stay; `viewport-restore` brings
# both back. F8 is a HID key: this group runs after every soft-keyboard one. Each width judged is the
# hook's own record of a real resize to it (`w` the width asked, `resized`, no `error`), and 699 is
# judged only after both 760 and 700 were (else INCONCLUSIVE): D9's boundary is 700 against 699 (the
# Phase 6 review's P6-COMPACT-700-UNJUDGED — the regular widths once read only the dump, which the full
# 1032 page passes too).
g_compact() {
  local n i asked w seen=""
  isolate
  need_project
  [ "$(dj '.tracker.pane != null')" = true ] || inconclusive "no pane at full width to begin with"
  for i in 1 2 3 4 5 6 7; do
    n=$(jl_count)
    sk f8 >/dev/null
    wait_for 5 "python3 '$H' first-since '$(jl)' '$n' viewport" || inconclusive "F8 answered no viewport record"
    python3 "$H" first-since "$(jl)" "$n" viewport >"$BASE/viewport.json"
    asked=$(jq -r '.asked[0] // "null"' "$BASE/viewport.json"); w=$(jq -r .w "$BASE/viewport.json")
    sleep 0.6
    dump
    record "F8: asked $asked, frame $(jq -c .frame "$BASE/viewport.json"), resized $(jq -r .resized "$BASE/viewport.json"), the page $w wide, width class $(dj .tracker.widthClass), pane $(dj '.tracker.pane != null'), Play $(dj '.tracker.play != null')"
    case "$asked" in
      760|700)
        seen="$seen $asked"
        check "the F8 hook made the page $asked wide ($w) with a real resize" "jq -e --argjson a '$asked' '.w == \$a and .resized and .error == null' '$BASE/viewport.json'"
        check "at $w wide (regular) the pane and Play stay" "jq -e --argjson a '$asked' '.tracker.inner.w == \$a and .tracker.widthClass == \"regular\" and .tracker.pane != null and .tracker.play != null' '$BASE/dom.json'" ;;
      699)
        case "$seen" in *760*) ;; *) inconclusive "the F8 hook reached 699 without stepping to 760 first (judged:${seen:- none})" ;; esac
        case "$seen" in *700*) ;; *) inconclusive "the F8 hook reached 699 without stepping to 700 first (judged:${seen:- none})" ;; esac
        keep compact
        shot 10-compact
        check "the F8 hook made the page 699 wide ($w) with a real resize" "jq -e '.w == 699 and .resized and .error == null' '$BASE/viewport.json'"
        check "at 699 (compact) the pane is gone (D9) and so is Play (D11)" "jq -e '.tracker.widthClass == \"compact\" and .tracker.pane == null and .tracker.split == null and (.tracker.body.withTracker | not) and .tracker.play == null' '$BASE/dom.json'"
        check "…while the chips stay in the outline at any iPad width (D10)" "jq -e --arg r '$ROOT' '[.tracker.rows[] | select(.id == \$r)][0].chip.word == \"Project\" and ([.tracker.rows[] | select(.chip != null)] | length) >= 3' '$BASE/dom.json'"
        break ;;
      *) record "(an F8 step the group does not judge: $asked)" ;;
    esac
  done
  [ "$asked" = 699 ] || inconclusive "the F8 hook never stepped to 699"
  viewport viewport-restore
  sleep 0.6
  dump
  keep restored
  check "back at full width ($(dj .tracker.inner.w), regular) the pane returns at its height and Play with it" "jq -e '.tracker.widthClass == \"regular\" and .tracker.pane != null and ((.tracker.pane.rect.h - 338) | fabs) <= 1 and .tracker.play != null' '$BASE/dom.json'"
}

# shots (10) — on the host: every shot the groups staged exists and shrinks (half size, 128-colour
# palette), and the set fits its byte budget. A missing shot whose group PASSED is that group's evidence
# lost: FAILED. One whose group did not pass (an INCONCLUSIVE harness miss, a FAIL that ended it early,
# no file) is INCONCLUSIVE "not reached" — that group's own verdict already speaks for it, and no group's
# verdict gates another's (the Phase 6 review's F2: a label tap miss made this FAIL, exit 1).
# shot_group SHOT — the group that stages it.
shot_group() {
  case "$1" in
    01-*) echo promote ;; 02-*) echo pane ;; 03-*) echo chevrons ;; 04-*) echo handle ;; 05-*) echo lane ;;
    06-*) echo label ;; 07-*|08-*|09-*) echo present ;; 10-*) echo compact ;; *) echo none ;;
  esac
}
g_shots() {
  local s total=0 sz g v
  mkdir -p "$BASE/small"
  for s in $SAVED_SHOTS; do
    if [ ! -f "$EV/$s.png" ]; then
      g=$(shot_group "$s")
      v=$(jq -r '.verdict // "none"' "$EV/groups/$(num_of "$g")-$g.json" 2>/dev/null) || v="no file"
      if [ "$v" = pass ]; then
        step FAILED "missing shot $s (its group $g passed, so it should have staged it)"
      else
        step INCONCLUSIVE "not reached: shot $s (its group $g did not pass: $v)"
      fi
      continue
    fi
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

# ---- the phone mode (PF_TRACKER_PHONE=1, the Project Tracker plan's step 6.3) -----------------------
# The iPhone gets nothing new (D10, D7, D9, D11, D20) and must carry a role through its own structural
# edit (the constraint the plan states for an older client, the other way round). Three groups on an
# iPhone Air the check creates and deletes, all gating (docs/project-tracker/tracker-phone-gating.json):
# phone-launch (01), phone-hidden (02) — Part A, on the demo-seeded leaf whose roles the HARNESS staged —
# and phone-sync (03) — Part B, on an EMPTY leaf paired with a loopback playground hub, on
# sim-sync-check.sh's rails.

# make_phone_device — this run's OWN iPhone Air on iOS 26.5 (`pf-ptp-<ts>`), never one of the shared
# phones: created, booted, its boot time stamped, its appearance pinned light (a banner reads light to the
# band), iOS's slide-to-type card suppressed before any keyboard. Its UDID goes to $BASE/device.
make_phone_device() {
  U=$(xcrun simctl create "$DEVNAME" "$AIR_TYPE" "$AIR_RT") || { U=""; return 1; }
  case "$U" in 4ACFB26F*|4CE17E70*|00008*) U=""; return 1 ;; esac
  case " $SHARED_PHONES " in *" $U "*) U=""; return 1 ;; esac
  echo "$U" >"$BASE/device"
  echo "device: $DEVNAME ($U) created — $AIR_TYPE, $AIR_RT" >>"$EV/evidence.txt"
  xcrun simctl bootstatus "$U" -b >/dev/null 2>&1 || return 1
  date +%s >"$BASE/boot_t"
  if xcrun simctl ui "$U" appearance light >/dev/null 2>&1; then
    echo "device: appearance pinned light" >>"$EV/evidence.txt"
  else
    echo "device: the appearance could NOT be pinned light — banner_clear's band assumes a light banner" >>"$EV/evidence.txt"
  fi
  xcrun simctl spawn "$U" defaults write com.apple.Preferences DidShowContinuousPathIntroduction -bool true >/dev/null 2>&1 || true
}

# phone_isolate — the phone mode's clean start: `viewport-restore`, `reset`, `blur`, `pane-close`,
# `font-reset`, `unstage` and `fold`, then a dump that must show the phone idiom in portrait, no menu,
# no soft keyboard, the drawer closed, nothing drilled and the font the launch read — else INCONCLUSIVE,
# the dump named.
phone_isolate() {
  local why=""
  [ -n "$U" ] && [ -f "$BASE/installed" ] || inconclusive "no app"
  need_cal
  viewport viewport-restore
  staged reset
  blur_all
  staged pane-close
  staged font-reset
  staged unstage
  nf fold
  sleep 0.4
  dump
  keep isolation
  [ "$(dj '.phone.idiom')" = phone ] || why="$why the idiom is $(dj .phone.idiom);"
  [ "$(dj '.tracker.inner.h > .tracker.inner.w')" = true ] || why="$why not portrait ($(djc .tracker.inner));"
  [ "$(dj '.shell.menu.open')" = false ] || why="$why a menu is open;"
  ! soft_up || why="$why a soft keyboard is up;"
  [ "$(dj '.phone.drawer.open')" = false ] || why="$why the drawer is open;"
  [ "$(dj '.phone.drill')" = null ] || why="$why drilled into $(dj .phone.drill);"
  [ "$(dj '.tracker.font')" = "$(cat "$BASE/font0")" ] || why="$why the font is $(dj .tracker.font);"
  [ -z "$why" ] || inconclusive "isolation:$why (dump $GKEY-isolation.dom.json)"
  step record "isolation: the iPhone's $(dj .tracker.inner.w) × $(dj .tracker.inner.h) portrait page, nothing open or drilled, font $(dj .tracker.font)"
}

# The iPhone has no row menu and no ⋯ (Ryan, 2026-12-04, 95c265c: a long-press on a row starts the touch
# selection — the menu's old Select — and the row's actions moved to the keyboard bar). So the places a
# tracker entry could show on the iPhone are the selection bar and the keyboard bar: an action of either
# whose name says project, stage or phase would be one.
TRACKER_ACTION='project|stage|phase'
# hold_row ID — a 700 ms hold on row ID's text (16 px in): its pointerdown must name the row and the touch
# arena must claim it as a hold (`touch` claim "menu", the recognizer that on the iPhone starts the touch
# selection); then a dump.
hold_row() {
  local id=$1 r x y n
  dump
  r=$(row_text "$id"); [ -n "$r" ] || inconclusive "row $id is not on screen"
  x=$(echo "$r" | jq '.x + ([16, .w / 2] | min)'); y=$(echo "$r" | jq '.y + .h / 2')
  n=$(jl_count)
  sk "hold:$(R "$x" "$y"),700" >/dev/null
  sleep 0.8
  python3 "$H" touch-down "$(jl)" "$n" | jq -e --arg id "$id" '.row == $id' >/dev/null || inconclusive "the long-press meant for row $id landed elsewhere"
  python3 "$H" first-since "$(jl)" "$n" touch claim menu >/dev/null || inconclusive "the long-press on row $id was not claimed as a hold"
  dump
}
# selected_alone ID — the last dump shows no menu, a touch selection of row ID alone and its selection bar.
selected_alone() {
  jq -e --arg id "$1" '.shell.menu.open == false and ([.gest.rows[] | select(.selected) | .id] == [$id]) and ((.p12.selButtons | length) > 0)' "$BASE/dom.json" >/dev/null 2>&1
}
# no_tracker_action FIELD — none of the last dump's `.p12.FIELD` actions (selButtons / kbButtons) names
# a project, a stage or a phase.
no_tracker_action() {
  jq -e --arg re "$TRACKER_ACTION" --arg f "$1" '(.p12[$f] | keys) as $k | ($k | length) > 0 and ([$k[] | select(test($re; "i"))] | length == 0)' "$BASE/dom.json" >/dev/null 2>&1
}
# nothing_drawn LABEL — the last dump shows no tracker UI at all: no chip in any row on screen, none of
# the tracker's elements anywhere in the document, no pane and no Play, and no project derived.
nothing_drawn() {
  check "$1: no chip on any of the $(dj '.tracker.rows | length') rows on screen, $(dj '[.tracker.rows[] | select(.role != null)] | length') of them with a stored role (D10)" \
    "jq -e '(.tracker.rows | length) > 0 and ([.tracker.rows[] | .chip == null] | all)' '$BASE/dom.json'"
  check "$1: no chip, pane, divider or Play anywhere in the document ($(djc .tracker.drawn))" \
    "jq -e '.tracker.drawn == {chips: 0, panes: 0, play: 0}' '$BASE/dom.json'"
  check "$1: no pane (D9) and no Play in the TopBar (D11): its buttons $(djc '[.tracker.topbarButtons[]?.label]')" \
    "jq -e '.tracker.pane == null and .tracker.split == null and (.tracker.body.withTracker | not) and .tracker.play == null and ([.tracker.topbarButtons[]?.label | select(test(\"Presentation\"))] | length == 0)' '$BASE/dom.json'"
  check "$1: the page asks for no tracker UI (caps.projectTracker $(dj .tracker.caps.projectTracker)) and derives no project" \
    "jq -e '.tracker.caps.projectTracker == false and .tracker.projects == []' '$BASE/dom.json'"
}

# phx KEY — the phone fixture's ids ($BASE/phone-fixture.json: root, s1, s2, phase, np).
phx() { jq -r ".$1" "$BASE/phone-fixture.json"; }
# The staged roles as the store holds them, one "id|role" line each, in id order.
roles_now() { sq "select id || '|' || tracker_role from nodes where tracker_role is not null order by id"; }
roles_want() { jq -r '[[.root, "project"], [.s1, "stage"], [.s2, "stage"], [.np, "notPhase"]] | sort_by(.[0])[] | "\(.[0])|\(.[1])"' "$BASE/phone-fixture.json"; }

# phone-launch (01) — the device (made by the body) with the virtual mouse removed and in soft-keyboard
# mode (`hwkb:off`); the app installed
# and launched on a throwaway demo-seeded leaf (never paired); the session, a DEBUG build, the demo seed
# and no role yet; then the ROLES STAGED BY THE HARNESS — the app terminated and its store written on
# the host with sqlite3 (a store the harness prepares, never a release path and never the app's own
# command): the first root with three or more children a project, its first two children with six or
# more a stage each, the second child of the first stage notPhase — and the app launched again on it;
# the four roles read back; the phone idiom at the compact width with no tracker caps; the banner waited
# out over the Air's TopBar; the taps calibrated.
g_phone_launch() {
  local out i rows root s1 s2 kids phase np
  [ -n "$U" ] || inconclusive "no device: the check could not create and boot its own"
  if out=$(sk nomouse); then record "the virtual mouse removed: ${out:-ok}"; fi
  # Soft-keyboard mode (phone-hidden reads the keyboard bar a finger's focus brings up); phone-sync's ⌘V,
  # the run's last group, is its only HID key.
  out=$(sk hwkb:off)
  record "soft-keyboard mode: ${out:-set}"
  if ! xcrun simctl install "$U" "$APP" >/dev/null 2>&1; then helper_failed "simctl install" 1; fi
  : >"$BASE/installed"
  container || helper_failed "simctl get_app_container" 1
  echo "$DATA" >"$BASE/data"
  SIMCTL_CHILD_PROMPTFLOW_STORE="$LEAF" SIMCTL_CHILD_PROMPTFLOW_DEMO_SEED=1 SIMCTL_CHILD_PROMPTFLOW_SPIKE=1 \
    xcrun simctl launch --terminate-running-process "$U" "$BUNDLE" >/dev/null 2>&1 || helper_failed "simctl launch" 1
  if wait_for 90 "python3 '$H' first-since '$(jl)' 0 session"; then step ok "the spike harness logs its session"; else end_failed "no session record within 90 s of the launch"; fi
  check "a DEBUG build: the [pf-shell] main menu configured line" "wait_for 30 \"grep -q '\\[pf-shell\\] main menu configured' '$LOG'\""
  check "the store holds the demo seed" "wait_for 90 \"[ \\\"\\\$(sq 'select count(*) from nodes')\\\" -gt 10000 ]\""
  [ "$(sq 'select count(*) from nodes where tracker_role is not null')" = 0 ] || inconclusive "the store already has a tracker role (a re-run on the same leaf?)"
  step ok "no node has a tracker role yet"
  # The fixture, from the store in its sibling order (position, then id).
  root=$(sq "select id from nodes n where parent is null and kind != 'line' and (select count(*) from nodes c where c.parent = n.id) >= 3 order by position, id limit 1")
  [ -n "$root" ] || inconclusive "the demo seed has no root with three children"
  kids=$(sq "select id from nodes n where parent = '$root' and kind != 'line' and (select count(*) from nodes c where c.parent = n.id and c.kind != 'line') >= 6 order by position, id limit 2")
  s1=$(echo "$kids" | sed -n 1p); s2=$(echo "$kids" | sed -n 2p)
  [ -n "$s1" ] && [ -n "$s2" ] || inconclusive "the root $root has not two children with six children each"
  kids=$(sq "select id from nodes where parent = '$s1' and kind != 'line' order by position, id limit 2")
  phase=$(echo "$kids" | sed -n 1p); np=$(echo "$kids" | sed -n 2p)
  jq -n --arg root "$root" --arg s1 "$s1" --arg s2 "$s2" --arg phase "$phase" --arg np "$np" '{root: $root, s1: $s1, s2: $s2, phase: $phase, np: $np}' >"$BASE/phone-fixture.json"
  cp "$BASE/phone-fixture.json" "$EV/phone-fixture.json"
  record "the fixture: project $root, stages $s1 and $s2, a phase $phase and the notPhase row $np (the first stage's first two children)"
  # The roles staged on the host, the app not running: one transaction, the only write this check makes
  # to an app store.
  xcrun simctl terminate "$U" "$BUNDLE" >/dev/null 2>&1 || true
  sleep 1.5
  if sqlite3 -cmd ".timeout 5000" "$STORE" "begin; update nodes set tracker_role = 'project' where id = '$root'; update nodes set tracker_role = 'stage' where id in ('$s1', '$s2'); update nodes set tracker_role = 'notPhase' where id = '$np'; commit;" >/dev/null 2>&1; then
    step ok "the harness staged the roles in the throwaway store (the app terminated)"
  else
    inconclusive "the harness could not write the roles into the throwaway store"
  fi
  relaunch
  check "the relaunched store holds exactly the four staged roles — project, two stages, notPhase ($(roles_now | tr '\n' ' '))" "[ \"\$(roles_now)\" = \"\$(roles_want)\" ]"
  for i in $(seq 1 30); do dump; [ "$(dj '.gest.rows | length')" -gt 10 ] && break; sleep 1; done
  rows=$(dj '.gest.rows | length')
  keep launch
  check "the phone idiom ($(dj .phone.idiom))" "[ \"\$(dj .phone.idiom)\" = phone ]"
  check "the compact width class ($(dj .phone.widthClass))" "[ \"\$(dj .phone.widthClass)\" = compact ]"
  check "the outline on screen ($rows rows, at least 10)" "[ '$rows' -ge 10 ]"
  dj .tracker.font >"$BASE/font0"
  record "the page $(djc .tracker.inner), font $(dj .tracker.font), the banner band rows ${BAND_Y0}–${BAND_Y1} of the screen"
  banner_clear
  calibrate
}

# phone-hidden (02) — Part A, on the demo-seeded leaf whose project, stages and notPhase row the harness
# staged: the mirror holds the roles, and the iPhone draws nothing of them — no chip in any row (D10), no
# chip, pane, divider or Play element anywhere in the document, no pane (D9), no Play (D11), no project
# derived. And no Make / Remove entry anywhere the iPhone offers a row's actions (D7): no row has a ⋯ (the
# iPhone has no row menu since Ryan's 2026-12-04 change); a 700 ms hold on the project's, the first
# stage's, a phase's, the notPhase row's and — when on screen — the second stage's text opens no menu, it
# starts the touch selection on that row alone, and the selection bar names no tracker action; a finger
# tap on each of those rows' text focuses it with the soft keyboard up, and the keyboard bar's actions —
# the row's own since 2026-12-04 (Zoom in, Pin to Focus, Add note, Delete) — name none either; the
# store's roles unchanged after.
g_phone_hidden() {
  local k id kids what n r x y
  phone_isolate
  [ -f "$BASE/phone-fixture.json" ] || inconclusive "no staged fixture: phone-launch staged none"
  [ "$(roles_now)" = "$(roles_want)" ] || inconclusive "the staged roles are no longer in the store"
  dump
  keep outline
  shot 01-phone-outline
  for k in root s1 phase np; do
    [ -n "$(row_text "$(phx "$k")")" ] || inconclusive "the fixture's $k row ($(phx "$k")) is not on screen"
  done
  check "the mirror holds the staged roles on the rows on screen: the project, the first stage and the notPhase row" \
    "jq -e --arg r '$(phx root)' --arg s '$(phx s1)' --arg n '$(phx np)' '([.tracker.rows[] | {(.id): .role}] | add) as \$m | \$m[\$r] == \"project\" and \$m[\$s] == \"stage\" and \$m[\$n] == \"notPhase\"' '$BASE/dom.json'"
  nothing_drawn "the outline with roles"
  check "no row on screen has a ⋯ (the iPhone has no row menu, 2026-12-04): rowMenus $(djc '.shell.rowMenus | length')" "jq -e '.shell.rowMenus == []' '$BASE/dom.json'"
  kids="root s1 phase np"
  if [ -n "$(row_text "$(phx s2)")" ]; then kids="$kids s2"; else record "the second stage's row is below the screen: it is not held or focused"; fi
  for k in $kids; do
    id=$(phx "$k")
    case "$k" in
      root) what="a counting project, offered Remove Project on the iPad" ;;
      s1|s2) what="a counting stage, offered Remove Stage on the iPad" ;;
      phase) what="a phase, offered Remove Phase on the iPad" ;;
      np) what="a notPhase row, offered Make Phase on the iPad" ;;
    esac
    # The long-press: no menu, the touch selection.
    blur_all
    hold_row "$id"
    [ "$k" = root ] && shot 02-phone-hold-selects
    record "after a hold on the $k row ($id): menu $(dj .shell.menu.open), selected $(djc '[.gest.rows[] | select(.selected) | .id]'), the selection bar $(djc '.p12.selButtons | keys')"
    check "a 700 ms hold on the $k row ($what) opens no menu: it selects that row alone, under the selection bar" "selected_alone '$id'"
    check "…and the selection bar's actions name no project, stage or phase ($(djc '.p12.selButtons | keys'))" "no_tracker_action selButtons"
    staged reset
    sleep 0.3
    # The keyboard bar: the row's own actions on the iPhone.
    dump
    r=$(row_text "$id"); [ -n "$r" ] || inconclusive "row $id left the screen"
    x=$(echo "$r" | jq '.x + ([16, .w / 2] | min)'); y=$(echo "$r" | jq '.y + .h / 2')
    n=$(jl_count)
    tap_at "$x" "$y" ".node-row[data-node-id] .node-text-wrap" row "$id"
    kb_wait "$n" any 4 soft || inconclusive "no soft keyboard after a finger tap on the $k row's text"
    sleep 0.8
    dump
    [ "$k" = root ] && shot 03-phone-keyboard-bar
    [ "$(dj .phone.focusId)" = "$id" ] && [ "$(dj '.phone.strip.mode')" = outline ] || inconclusive "the tap did not leave the $k row edited under the outline bar (focus $(dj .phone.focusId), bar $(dj '.phone.strip.mode // "none"'))"
    record "the keyboard bar on the $k row: $(djc '.p12.kbButtons | keys')"
    check "the keyboard bar on the $k row — the row's actions on the iPhone — names no project, stage or phase ($(djc '.p12.kbButtons | keys'))" \
      "no_tracker_action kbButtons && jq -e '.p12.kbButtons | has(\"pin\") and has(\"delete\")' '$BASE/dom.json'"
    blur_all
  done
  staged reset
  dump
  check "the store's roles are as staged after every hold and tap, and no selection is left" "[ \"\$(roles_now)\" = \"\$(roles_want)\" ] && jq -e '[.gest.rows[] | select(.selected)] == []' '$BASE/dom.json'"
}

# The playground (sim-sync-check.sh's): `a` drives its desktop-side device a; the hub's own database is
# read read-only; the paired leaf's store likewise.
a() { "$PG" a "$@"; }
hub_sq() { sqlite3 -readonly "$PF_PLAYGROUND_DIR/hub/home/PromptFlow-Sync/sync.sqlite" "$1"; }
hub_role() { hub_sq "select coalesce(json_extract(payload, '\$.trackerRole'), 'none') from nodes where id = '$1'"; }
# hub_field ID KEY — a key of the hub's stored payload for node ID (a JSON true reads 1).
hub_field() { hub_sq "select json_extract(payload, '\$.$2') from nodes where id = '$1'"; }
# hub_last ID KEY — the hub oplog's NEWEST upsert of node ID: "device|trackerRole|KEY".
hub_last() { hub_sq "select device_id || '|' || coalesce(json_extract(payload, '\$.trackerRole'), 'none') || '|' || coalesce(json_extract(payload, '\$.$2'), 'null') from oplog where node_id = '$1' and op = 'upsert' order by seq desc limit 1"; }
psq() { sqlite3 -readonly "$DATA/$PLEAF" "$1"; }
prole() { psq "select coalesce(tracker_role, 'none') from nodes where id = '$1'"; }
sync_count() { python3 "$H" count "$SYNCLOG"; }
sync_since() { tail -n +"$(($1 + 1))" "$SYNCLOG" | grep -E "$2"; }
# Simulator.app syncs its pasteboard with this Mac's: checked at the start and again before every write
# or read of the simulator's pasteboard (sim-sync-check.sh's rail).
no_simulator_app() { if pgrep -x Simulator >/dev/null; then end_failed "Simulator.app started during the check — its pasteboard sync would carry the pairing code onto this Mac's pasteboard"; fi; }

# forget_keychain [lenient] — sim-sync-check.sh's clean-up: the paired leaf's store removed and the app
# launched on an EMPTY store there, so its own launch clean-up (a store that is not paired and names no
# server) removes this run's keychain items (the namespace is the leaf; an uninstall keeps them) and says
# how many in the trace; a second launch finds none. A passing run needs one removed; the trap's
# `lenient` pass (a run that stopped before the pairing finished has none) does not. 0 done; 1 a launch
# or the trace failed; 2 nothing was removed; 3 the second launch found something. What it saw goes to
# $BASE/forgot.
forget_keychain() {
  local mark n
  [ -n "$U" ] && [ -n "$DATA" ] && [ -n "$PLEAF" ] || return 1
  xcrun simctl terminate "$U" "$BUNDLE" >/dev/null 2>&1 || true
  sleep 0.5
  rm -f "${DATA:?}/${PLEAF:?}" "${DATA:?}/${PLEAF:?}-wal" "${DATA:?}/${PLEAF:?}-shm"
  mark=$(sync_count)
  SIMCTL_CHILD_PROMPTFLOW_STORE="$PLEAF" SIMCTL_CHILD_PROMPTFLOW_SYNC_TRACE=1 \
    xcrun simctl launch --terminate-running-process "$U" "$BUNDLE" >/dev/null 2>&1 || return 1
  wait_for 30 "sync_since $mark 'launch keychain cleanup removed='" || return 1
  n=$(sync_since "$mark" 'launch keychain cleanup removed=' | sed -n 's/.*removed=\([0-9]*\).*/\1/p' | tail -1)
  echo "removed=${n:-?}" >"$BASE/forgot"
  [ "${1:-}" = lenient ] || [ "${n:-0}" -ge 1 ] || return 2
  mark=$(sync_count)
  SIMCTL_CHILD_PROMPTFLOW_STORE="$PLEAF" SIMCTL_CHILD_PROMPTFLOW_SYNC_TRACE=1 \
    xcrun simctl launch --terminate-running-process "$U" "$BUNDLE" >/dev/null 2>&1 || return 1
  wait_for 30 "sync_since $mark 'launch keychain cleanup removed=0'" || return 3
  echo "removed=${n:-?}, then removed=0 on a second launch" >"$BASE/forgot"
  xcrun simctl terminate "$U" "$BUNDLE" >/dev/null 2>&1 || true
  return 0
}

# phone-sync (03) — Part B, on sim-sync-check.sh's rails and its PF_SIM_PHONE=1 pairing: a fresh
# playground hub on loopback and its desktop-side device a (the playground's own store, driven by its CLI:
# the real store and sync client), which makes a project with two stages and a notPhase row through
# `Store::set_tracker_role` and seeds the hub; the iPhone launched on a NEW, EMPTY leaf (the trace: a debug
# build that reaches no remote hub), its first run's pairing card, device a's pairing code pasted (the
# simulator's pasteboard behind the Simulator.app rail, a finger on the field, ⌘V — the run's only HID key,
# sent a second time when the first only switched the device out of soft-keyboard mode)
# and joined; the roles arrived and nothing is drawn of them (D10, D9, D11). Then the iPhone's OWN
# structural edits of role nodes, by finger through its own UI (a hold selects a row; the selection bar):
# the project COMPLETED; then, drilled into the project by a tap on its glyph, the second stage INDENTED
# under the first (its flag kept, dormant: it counts as a phase there, D3) and then OUTDENTED back (a stage
# again, D3's "counts again if the node moves back") — each a push of the node's whole structure group,
# which an older client would have sent without the role. Device a pulls each and still holds every role
# (and counts them as D3 / D4 say, by its own derivation); the hub's stored rows still carry trackerRole,
# and its oplog's newest upsert of each edited node is the iPhone's, with the role; the iPhone reports as
# an iPhone; no code or bearer in any file of the evidence; this run's keychain items removed by the app's
# own launch clean-up.
# sel_tap ACTION — the selection bar's ACTION button, tapped by a finger (its strip record must name it).
sel_tap() {
  local r n
  dump
  r=$(djc ".p12.selButtons[\"$1\"] // empty")
  [ -n "$r" ] || missing "the selection bar's $1 ($(djc '.p12.selButtons | keys'))"
  n=$(jl_count)
  tap_rect "$r" "[data-sel-action]" "the selection bar's $1"
  python3 "$H" first-since "$(jl)" "$n" strip action "$1" >/dev/null || inconclusive "the tap on the selection bar's $1 was taken as another button's"
}
# a_until SECS CMD… — device a syncs until its expectations hold (each round a sync, then the checks).
a_until() { local secs=$1; shift; wait_for "$secs" "a sync >/dev/null 2>&1 && $*"; }
g_phone_sync() {
  local status_url bearer P S1 S2 N X want mark n r out code_mid f bad=""
  phone_isolate
  if pgrep -x Simulator >/dev/null; then inconclusive "Simulator.app is running"; fi
  # 1. The playground hub and device a.
  if ! "$PG" up >"$BASE/pg-up.txt" 2>&1; then record "the playground: $(tail -3 "$BASE/pg-up.txt" | tr '\n' ' ')"; inconclusive "the playground hub did not come up"; fi
  out=$("$PG" info) || inconclusive "the playground answered no info"
  status_url=$(echo "$out" | sed -n 's/^status_url=//p')
  bearer=$(cat "$(echo "$out" | sed -n 's/^bearer_file=//p')")
  [[ "$(echo "$out" | sed -n 's/^url=//p')" =~ ^http://127\.0\.0\.1:[0-9]+$ ]] || end_failed "the playground's hub is not on loopback"
  record "the playground hub at $(echo "$out" | sed -n 's/^url=//p') (status $status_url)"
  P=$(a add "PF63 project") && S1=$(a add --parent "$P" "PF63 stage one") && a add --parent "$S1" "PF63 phase 1.1" >/dev/null && \
    N=$(a add --parent "$S1" "PF63 not a phase") && a add --parent "$S1" "PF63 phase 1.2" >/dev/null && \
    S2=$(a add --parent "$P" "PF63 stage two") && a add --parent "$S2" "PF63 phase 2.1" >/dev/null && a add --parent "$S2" "PF63 phase 2.2" >/dev/null && \
    X=$(a add "PF63 another root") || inconclusive "device a could not build its outline"
  a role "$P" project && a role "$S1" stage && a role "$S2" stage && a role "$N" notPhase || end_failed "device a's set_tracker_role refused the roles"
  a seed >/dev/null || inconclusive "device a could not seed the hub"
  jq -n --arg p "$P" --arg s1 "$S1" --arg s2 "$S2" --arg n "$N" --arg x "$X" '{project: $p, s1: $s1, s2: $s2, notPhase: $n, other: $x}' >"$EV/sync-fixture.json"
  want=$(hub_sq "select count(*) from nodes where deleted = 0")
  check "device a set four roles through Store::set_tracker_role and seeded them: the hub's stored rows carry trackerRole project, stage, stage, notPhase ($want nodes)" \
    "[ \"\$(hub_role $P)\" = project ] && [ \"\$(hub_role $S1)\" = stage ] && [ \"\$(hub_role $S2)\" = stage ] && [ \"\$(hub_role $N)\" = notPhase ]"
  check "device a counts them as D3 / D4 say: the project, stage 1, stage 2" "a expect-effective '$P' project && a expect-effective '$S1' stage 1 && a expect-effective '$S2' stage 2"
  # 2. The iPhone on a NEW, EMPTY leaf: a first run.
  xcrun simctl terminate "$U" "$BUNDLE" >/dev/null 2>&1 || true
  sleep 1
  mark=$(sync_count); n=$(jl_count)
  SIMCTL_CHILD_PROMPTFLOW_STORE="$PLEAF" SIMCTL_CHILD_PROMPTFLOW_SPIKE=1 SIMCTL_CHILD_PROMPTFLOW_SYNC_TRACE=1 SIMCTL_CHILD_PROMPTFLOW_SYNC_POLL_SECS=15 \
    xcrun simctl launch --terminate-running-process "$U" "$BUNDLE" >/dev/null 2>&1 || helper_failed "simctl launch (the paired leaf)" 1
  wait_for 30 "sync_since $mark 'launch identity='" || inconclusive "the app traced no launch on the empty leaf within 30 s"
  if sync_since "$mark" 'launch identity=ns:[0-9a-f]+ poll=15 remote=0' >/dev/null; then
    step ok "a debug build that reaches no remote hub (the trace: launch identity=ns:… poll=15 remote=0)"
  else
    end_failed "not a debug build in the simulator, or a remote hub allowed (no 'launch identity=ns:… poll=15 remote=0')"
  fi
  wait_for 60 "python3 '$H' first-since '$(jl)' '$n' session" || inconclusive "no session record from the empty leaf's launch"
  sleep 2
  nf fold
  sleep 0.6
  dump
  keep first-run
  check "a first run: an empty store with no sync key, on the pairing card" \
    "[ \"\$(psq 'select count(*) from nodes')\" = 0 ] && [ -z \"\$(psq \"select key from settings where key like 'sync.%'\")\" ] && [ \"\$(dj .pairScreen)\" = true ]"
  # 3. Device a's pairing code, pasted by a finger on the field and ⌘V.
  CODE=$(a pair-code) || inconclusive "device a issued no pairing code"
  record "device a's pairing code issued (${#CODE} characters; never printed)"
  r=$(djc '.targets[".pair-input"] // empty')
  [ -n "$r" ] && [ "$(echo "$r" | jq .hit)" = true ] || missing "the pairing field, uncovered (.targets[\".pair-input\"]: ${r:-none})"
  no_simulator_app
  printf '%s' "$CODE" | xcrun simctl pbcopy "$U" || helper_failed "simctl pbcopy" 1
  tap_rect "$r" ".pair-input" "the pairing field"
  : >"$BASE/paired"
  n=$(jl_count)
  sk cmd+v >/dev/null
  # A HID key typed into a field the SOFT keyboard is up for first switches the simulated device into
  # hardware-keyboard mode and reaches no page (measured here, 2026-12-14: the keyboard went down, no
  # keydown and no paste arrived; the field stayed focused). So a ⌘V that brought no paste is sent once
  # more, into the same field — the device is in hardware mode by then, as sim-sync-check.sh's phone
  # mode, which never leaves it, pastes on the first.
  if ! wait_for 3 "python3 '$H' first-since '$(jl)' '$n' clipboard event paste"; then
    record "the first ⌘V reached no page (the soft keyboard went down: the device switched to hardware-keyboard mode); ⌘V once more"
    n=$(jl_count)
    sk cmd+v >/dev/null
    wait_for 3 "python3 '$H' first-since '$(jl)' '$n' clipboard event paste" || inconclusive "no paste reached the pairing field after two ⌘V"
  fi
  step ok "the code pasted into the pairing field (the page's paste event at the field)"
  if wait_for 40 "[ \"\$(psq \"select value from settings where key='sync.mode'\")\" = join ] && [ \"\$(psq \"select value from settings where key='sync.bootstrapped'\")\" = 1 ] && [ \"\$(psq 'select count(*) from nodes')\" = '$want' ]"; then
    step ok "paired by the pasted code and joined: the iPhone's store holds the hub's $want nodes"
  else
    end_failed "the iPhone never joined with the hub's $want nodes (mode $(psq "select value from settings where key='sync.mode'"), $(psq 'select count(*) from nodes') nodes)"
  fi
  no_simulator_app
  PB=$(xcrun simctl pbpaste "$U") || helper_failed "simctl pbpaste" 1
  check "the code cleared off the simulator's pasteboard after the join" '[ "$PB" != "$CODE" ]'
  PB=""
  check "the roles arrived with the join: the iPhone's store holds project, stage, stage and notPhase on the four" \
    "[ \"\$(prole $P)\" = project ] && [ \"\$(prole $S1)\" = stage ] && [ \"\$(prole $S2)\" = stage ] && [ \"\$(prole $N)\" = notPhase ]"
  sleep 1
  dump
  keep joined
  shot 04-phone-joined
  [ -n "$(row_text "$P")" ] || inconclusive "the project's row is not on screen after the join"
  check "the joined outline: the project's row carries its stored role in the mirror" "jq -e --arg p '$P' '[.tracker.rows[] | select(.id == \$p)][0].role == \"project\"' '$BASE/dom.json'"
  nothing_drawn "the joined outline"
  # 4. The iPhone's own structural edits, by finger. (a) The project completed: a hold selects its row,
  # the selection bar's Complete, Done.
  blur_all
  hold_row "$P"
  selected_alone "$P" || inconclusive "a hold on the project's row did not select it alone"
  sel_tap complete
  check "Complete by finger on the project: the iPhone's store has it completed, its role still project" \
    "wait_for 5 \"[ \\\"\\\$(psq \\\"select is_completed from nodes where id = '$P'\\\")\\\" = 1 ] && [ \\\"\\\$(prole $P)\\\" = project ]\""
  sel_tap done
  # (b) Drilled into the project by a tap on its glyph; the second stage indented under the first.
  dump
  r=$(jq -c --arg id "$P" '[.gest.rows[] | select(.id == $id)][0].glyph // empty' "$BASE/dom.json")
  [ -n "$r" ] || missing "the project's glyph"
  tap_rect "$r" ".glyph-slot" "the project's glyph" row "$P"
  sleep 0.9
  dump
  [ "$(dj .phone.drill)" = "$P" ] || inconclusive "the glyph tap did not drill into the project (drill $(dj .phone.drill))"
  hold_row "$S2"
  selected_alone "$S2" || inconclusive "a hold on stage two's row did not select it alone"
  sel_tap indent
  check "Indent by finger on stage two: the iPhone's store has it under stage one, its role still stage" \
    "wait_for 5 \"[ \\\"\\\$(psq \\\"select parent from nodes where id = '$S2'\\\")\\\" = '$S1' ] && [ \\\"\\\$(prole $S2)\\\" = stage ]\""
  shot 05-phone-indented
  # Device a pulls both edits.
  if a_until 45 "a expect-completed '$P' true >/dev/null 2>&1 && a expect-parent '$S2' '$S1' >/dev/null 2>&1"; then
    step ok "device a pulled the iPhone's first two structural edits (the project completed, stage two under stage one)"
  else
    end_failed "device a never received the iPhone's completion and indent within 45 s"
  fi
  check "device a still holds every role after them: project, stage, stage (dormant under stage one), notPhase" \
    "a expect-role '$P' project && a expect-role '$S1' stage && a expect-role '$S2' stage && a expect-role '$N' notPhase"
  check "…and counts them by its own derivation: the completed project still a project, stage one stage 1, stage two now its phase 3 (D3: a stage's child flagged stage is a phase)" \
    "a expect-effective '$P' project && a expect-effective '$S1' stage 1 && a expect-effective '$S2' phase 3"
  # (c) Stage two outdented back: the same selection, the bar's Outdent.
  sel_tap outdent
  check "Outdent by finger on stage two: the iPhone's store has it back under the project, its role still stage" \
    "wait_for 5 \"[ \\\"\\\$(psq \\\"select parent from nodes where id = '$S2'\\\")\\\" = '$P' ] && [ \\\"\\\$(prole $S2)\\\" = stage ]\""
  sel_tap done
  if a_until 45 "a expect-parent '$S2' '$P' >/dev/null 2>&1"; then
    step ok "device a pulled the iPhone's outdent (stage two back under the project)"
  else
    end_failed "device a never received the iPhone's outdent within 45 s"
  fi
  check "device a still holds every role, and stage two counts again as stage 2 (D3: it counts again when it moves back)" \
    "a expect-role '$P' project && a expect-role '$S1' stage && a expect-role '$S2' stage && a expect-role '$N' notPhase && a expect-effective '$S2' stage 2 && a expect-effective '$P' project"
  dev=$(psq "select value from settings where key = 'sync.device_id'")
  record "the iPhone's device id: $dev"
  # 5. The hub's stored payload, and whose push it was.
  check "the hub's stored rows still carry trackerRole project, stage, stage, notPhase — the project completed and stage two back under it, as the iPhone left them" \
    "[ \"\$(hub_role $P)\" = project ] && [ \"\$(hub_role $S1)\" = stage ] && [ \"\$(hub_role $S2)\" = stage ] && [ \"\$(hub_role $N)\" = notPhase ] && [ \"\$(hub_field $P isCompleted)\" = 1 ] && [ \"\$(hub_field $S2 parent)\" = '$P' ]"
  record "the hub oplog's newest upserts (device|trackerRole|the edited key): the project $(hub_last "$P" isCompleted), stage two $(hub_last "$S2" parent)"
  check "the hub's oplog: the newest upsert of the project and of stage two is the iPhone's own push ($dev), each carrying its trackerRole" \
    "[ -n '$dev' ] && [ \"\$(hub_last $P isCompleted)\" = '$dev|project|1' ] && [ \"\$(hub_last $S2 parent)\" = '$dev|stage|$P' ]"
  check "the hub lists the iPhone as an iPhone (label iPhone, model iPhone…)" \
    "curl -s -m 5 '$status_url/stats' | jq -e '[.devices[] | select(.label == \"iPhone\" and (.model | startswith(\"iPhone\")))] | length == 1'"
  dump
  check "the iPhone still draws nothing of the roles inside the project" "jq -e '([.tracker.rows[] | .chip == null] | all) and .tracker.drawn == {chips: 0, panes: 0, play: 0}' '$BASE/dom.json'"
  # 6. Privacy (sim-sync-check.sh's step 13, for the files this run keeps): no code, no piece of it, no
  # bearer — in every file swept, each of which must exist and hold something.
  cp "$DATA/spike.jsonl" "$BASE/spike-now.jsonl" 2>/dev/null || true
  code_mid=${CODE:$(( ${#CODE} / 3 )):24}
  for f in "$BASE/spike-now.jsonl" "$LOG" "$EV/app-log-all.txt" "$SYNCLOG" "$BASE/transcript.log" "$EV/evidence.txt" "$EV/judgement.txt"; do
    if [ ! -s "$f" ]; then bad="$bad $(basename "$f") (missing or empty)"; continue; fi
    if grep -qi 'pfpair' "$f"; then bad="$bad $(basename "$f") (a pairing code)"; fi
    if [ -n "$code_mid" ] && grep -qF "$code_mid" "$f"; then bad="$bad $(basename "$f") (a piece of the code)"; fi
    if grep -qF "$bearer" "$f"; then bad="$bad $(basename "$f") (the bearer)"; fi
  done
  rm -f "$BASE/spike-now.jsonl"
  check "no pairing code, no piece of it and no bearer in the spike log, the app's logs (its whole unified log among them), the transcript, the evidence or the judgement${bad:+ —$bad}" "[ -z '$bad' ]"
  CODE=""
  # 7. This run's keychain items, removed by the app's own launch clean-up.
  if forget_keychain; then
    : >"$BASE/keychain-cleared"
    step ok "this run's keychain items removed by the app's own launch clean-up on an empty store at the paired leaf ($(cat "$BASE/forgot"))"
  else
    step FAILED "the keychain clean-up at the paired leaf (exit $?; $(cat "$BASE/forgot" 2>/dev/null || echo 'nothing traced'))"
  fi
}

# body_phone — the phone mode's run: simkeys, the run's own iPhone Air and its log streams (the sync
# trace's among them), the three groups.
body_phone() {
  local g
  say "Project Tracker check, the PHONE mode — app $(basename "$APP") built from $SHA, an iPhone Air of its own, store leaves $LEAF and $PLEAF, gating [${GATING[*]+${GATING[*]}}]${ONLY:+ — only: $ONLY}"
  echo "app $APP, built from $SHA; the phone mode; stores $LEAF, $PLEAF; gating [${GATING[*]+${GATING[*]}}]; $(date)" >>"$EV/evidence.txt"
  say "--- build the driver"
  swiftc -O "$REPO/scripts/simkeys.swift" -o "$SIMKEYS" 2>&1 | grep -v warning || true
  [ -x "$SIMKEYS" ] || { echo "FAILED: simkeys did not build" >&3; return 1; }
  : >"$SYNCLOG"
  say "--- the check's own iPhone Air"
  if make_phone_device; then
    say "  $DEVNAME ($U) booted"
    xcrun simctl spawn "$U" log stream --style compact \
      --predicate 'process == "PromptFlow" AND (eventMessage CONTAINS "[pf-kb" OR eventMessage CONTAINS "[pf-shell" OR eventMessage CONTAINS "[pf-input")' >>"$LOG" 2>/dev/null &
    LOGPID=$!
    xcrun simctl spawn "$U" log stream --style compact --predicate 'process == "PromptFlow"' >>"$EV/app-log-all.txt" 2>/dev/null &
    LOGALLPID=$!
    xcrun simctl spawn "$U" log stream --style compact \
      --predicate 'process == "PromptFlow" AND (eventMessage CONTAINS "[pf-sync" OR eventMessage CONTAINS "PROMPTFLOW_")' >>"$SYNCLOG" 2>/dev/null &
    LOGSYNCPID=$!
    sleep 2
  else
    note "could not create and boot an iPhone Air on iOS 26.5 (every group is INCONCLUSIVE: no device)"
    U=""
  fi
  for g in phone-launch phone-hidden phone-sync; do
    run_group "$g" "g_${g//-/_}"
    if [ "$g" = phone-launch ]; then
      [ -f "$BASE/data" ] && { DATA=$(cat "$BASE/data"); STORE="$DATA/$LEAF"; }
      [ -f "$BASE/cal" ] && CAL=$(cat "$BASE/cal")
    fi
  done
  [ -n "$DATA" ] && [ -f "$DATA/spike.jsonl" ] && cp "$DATA/spike.jsonl" "$EV/spike.jsonl"
  : >"$EV/BODY_DONE"
}

# ---- the runner --------------------------------------------------------------------------------
gating_of() { local g; for g in "${GATING[@]+"${GATING[@]}"}"; do [ "$g" = "$1" ] && return 0; done; return 1; }
selected() {
  [ -z "$ONLY" ] && return 0
  case "$1" in launch|promote|phone-launch) return 0 ;; esac
  case " $ONLY " in *" $1 "*) return 0 ;; esac
  return 1
}
# run_group NAME FN — the group in a subshell (errexit on inside it, the subshell not in a checked
# context): its steps collected, then its file written from them the moment it ends. A group left out
# by PF_TRACKER_GROUPS writes one INCONCLUSIVE step, so a partial run is never green.
run_group() {
  local name=$1 fn=$2 rc v
  GKEY="$(num_of "$name")-$name"
  STEPS="$BASE/steps.$GKEY"; HELPERS="$BASE/helpers.$GKEY"
  : >"$STEPS"; : >"$HELPERS"
  rm -f "$BASE/group-exit-1" "$BASE/group-exit-2"
  say "--- $name$(gating_of "$name" && echo ' (gating)' || echo ' (record)')"
  if ! selected "$name"; then
    step INCONCLUSIVE "not selected (PF_TRACKER_GROUPS: $ONLY) — a partial run is never green"
    rc=0
  else
    set +e
    ( set -e; GROUP=$name; "$fn" )
    rc=$?
    set -e
    # Only the group's own `missing` (1) or `inconclusive` (2) ends it with those codes on purpose; the
    # same code from anything else — a tool failing under set -e, an unbound variable under set -u — is
    # the body stopping, never a verdict (Phase 11's R19): its file gets a FAILED step for it.
    case "$rc" in
      1) [ -f "$BASE/group-exit-1" ] || rc=101 ;;
      2) [ -f "$BASE/group-exit-2" ] || rc=102 ;;
    esac
  fi
  if v=$(python3 "$H" group-file "$EV/groups/$GKEY.json" "$name" "$STEPS" "$HELPERS" "$rc" ""); then :; else v="FAIL (no group file: the judge failed)"; fi
  say "  → $name: $v"
  # Whatever a group left behind on the device: no finger down.
  if [ -f "$BASE/fg.pid" ]; then kill "$(cat "$BASE/fg.pid")" 2>/dev/null || true; rm -f "$BASE/fg.pid"; fi
  if [ -n "$U" ] && [ -x "$SIMKEYS" ]; then "$SIMKEYS" "$U" freset >/dev/null 2>&1 || true; fi
}

body() {
  local g
  if [ -n "$PHONE" ]; then body_phone; return; fi
  say "Project Tracker check — app $(basename "$APP") built from $SHA, a device of its own copied from $SHARED, store leaf $LEAF, gating [${GATING[*]+${GATING[*]}}]${ONLY:+ — only: $ONLY}"
  echo "app $APP, built from $SHA; store $LEAF; gating [${GATING[*]+${GATING[*]}}]; $(date)" >>"$EV/evidence.txt"
  say "--- build the driver"
  swiftc -O "$REPO/scripts/simkeys.swift" -o "$SIMKEYS" 2>&1 | grep -v warning || true
  [ -x "$SIMKEYS" ] || { echo "FAILED: simkeys did not build" >&3; return 1; }
  say "--- the check's own simulator device"
  if make_device; then
    say "  $DEVNAME ($U) booted"
    xcrun simctl spawn "$U" log stream --style compact \
      --predicate 'process == "PromptFlow" AND (eventMessage CONTAINS "[pf-kb" OR eventMessage CONTAINS "[pf-shell" OR eventMessage CONTAINS "[pf-input")' >>"$LOG" 2>/dev/null &
    LOGPID=$!
    xcrun simctl spawn "$U" log stream --style compact --predicate 'process == "PromptFlow"' >>"$EV/app-log-all.txt" 2>/dev/null &
    LOGALLPID=$!
    sleep 2
  else
    note "could not create and boot a device of the shared one's type and runtime (every group is INCONCLUSIVE: no device)"
    U=""
  fi
  for g in launch promote pane chevrons handle lane label present compact; do
    run_group "$g" "g_$g"
    if [ "$g" = launch ]; then
      [ -f "$BASE/data" ] && { DATA=$(cat "$BASE/data"); STORE="$DATA/$LEAF"; }
      [ -f "$BASE/cal" ] && CAL=$(cat "$BASE/cal")
    fi
  done
  run_group shots g_shots
  [ -n "$DATA" ] && [ -f "$DATA/spike.jsonl" ] && cp "$DATA/spike.jsonl" "$EV/spike.jsonl"
  : >"$EV/BODY_DONE"
}

# finish — the summary from the group files and the gating list only, then the verdict line.
finish() {
  local rc
  echo
  say "--- summary"
  rc=$(python3 "$H" summary "$EV" "${GATING[*]+${GATING[*]}}" $GROUP_KEYS) || rc=1
  cat "$EV/summary.txt"
  if [ -n "$SAVE_SHOTS" ] && [ "$rc" = 0 ] && [ -z "$SELFTEST" ]; then save_shots; fi
  local what="PROJECT TRACKER CHECK"
  [ -z "$PHONE" ] || what="PROJECT TRACKER PHONE CHECK"
  case "$rc" in
    0) say "$what PASSED (gating: ${GATING[*]+${GATING[*]}})" ;;
    2) say "$what INCONCLUSIVE — re-run it, never count it" ;;
    *) say "$what FAILED" ;;
  esac
  return "$rc"
}

# PF_TRACKER_SELFTEST=summary:<dir>: the REAL summary over synthetic evidence — <dir>'s group files and
# its BODY_DONE (when there) — the gating list already read from <dir>/gating.json by read_gating.
# shots:<dir> runs the REAL `shots` group over them and <dir>'s shots first (the Phase 6 review's F2).
selftest() {
  local dir=${SELFTEST#*:}
  if [ -d "$dir/groups" ]; then cp "$dir"/groups/*.json "$EV/groups/" 2>/dev/null || true; fi
  if [ "${SELFTEST%%:*}" = lane ]; then
    # The reader alone: no group, no summary (BODY_DONE so the trap keeps its exit code).
    : >"$EV/BODY_DONE"
    python3 "$H" lane-swipe "$dir/spike.jsonl" 0 "$(cat "$dir/project")"
    return
  fi
  if [ "${SELFTEST%%:*}" = shots ]; then
    cp "$dir"/[0-9][0-9]-*.png "$EV/" 2>/dev/null || true
    run_group shots g_shots
  fi
  [ -f "$dir/BODY_DONE" ] && : >"$EV/BODY_DONE"
  local rc=0
  finish || rc=$?
  echo "exit $rc"
  return "$rc"
}

save_shots() {
  local s total
  mkdir -p "$SHOTS_DIR"
  rm -f "$SHOTS_DIR"/[0-9][0-9]-*.png
  for s in $SAVED_SHOTS; do [ -f "$EV/$s.png" ] && python3 "$H" shrink "$EV/$s.png" "$SHOTS_DIR/$s.png"; done
  total=$(cat "$SHOTS_DIR"/[0-9][0-9]-*.png 2>/dev/null | wc -c | tr -d ' ')
  {
    echo "# The Project Tracker on the iPad, in the simulator"
    echo
    echo "Screenshots from \`scripts/sim-tracker-check.sh --save-shots\` (the Project Tracker plan's step 6.2), taken of a debug build of \`$SHA\` on an iPad Pro 13-inch (M5) simulator device on iOS 26.5 that the check created for itself, on a throwaway demo-seeded store, every gesture a finger's. They are half size, as 128-colour palette PNGs. The full-resolution shots, the transcript and the evidence stay in \`target/sim-tracker-check/<ts>/\`."
    echo
    echo "- \`01-chips.png\` — the pane after a root was made a project through its ⋯ and two of its children stages through the long-press menu and a ⋯; the outline's chips read PROJECT, STAGE 1, STAGE 2 and PHASE n."
    echo "- \`02-pane-large-text.png\` — the pane at its default 338 px at the largest text size, its em held at 1.6 × 14 px (D17), the first incomplete phase's chevron open."
    echo "- \`03-chevrons.png\` — a collapsed chevron expanded by a tap, beside the one open by default."
    echo "- \`04-handle-drag.png\` — the divider's handle mid-drag under a finger, the pane following it."
    echo "- \`05-lane-scrolled.png\` — the lane scrolled sideways by a finger."
    echo "- \`06-label-keyboard.png\` — a phase title being edited in place above the soft keyboard and its bar's Dismiss."
    echo "- \`07-presentation.png\` — Presentation Mode entered by a tap on Play, only Play left in the TopBar."
    echo "- \`08-dock-open.png\` — the options dock opened by a tap on its dots."
    echo "- \`09-marker-moved.png\` — the current marker after a finger dragged it two chevrons on."
    echo "- \`10-compact.png\` — the window at 699 px wide (the spike's viewport hook): no pane and no Play, the chips still in the outline."
  } >"$SHOTS_DIR/README.md"
  say "  $(ls "$SHOTS_DIR"/*.png 2>/dev/null | wc -l | tr -d ' ') shots ($total bytes) and README.md in docs/project-tracker/ipad/"
}

# The body runs in THIS shell, so the EXIT trap sees what it set up. Its last command is one line, so a
# save to this file mid-run never has bash read stray text (Phase 3's lesson).
exec > >(tee "$BASE/transcript.log") 2>&1
exec 3>&1
{ if [ -n "$SELFTEST" ]; then selftest; else body; finish; fi; exit $?; }
