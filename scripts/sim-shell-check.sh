#!/bin/bash
# The Phase 2 check, UNATTENDED: the mobile shell in the iPad SIMULATOR — the focus pane placed
# by the window's width, the in-app menus and asks, Settings, the clipboard keys, ⌘N and the
# icon — on a throwaway demo-seeded store. Never Ryan's store, keychain, hub or devices; no
# network at all (the store is never paired). Exit 0 or 1.
#
#   PF_SIM_APP=<a DEBUG simulator .app built from a worktree at the commit under test> \
#     scripts/sim-shell-check.sh [--save-shots]
#
#   PF_SIM_UDID   the simulator (default 90246A0F-7BF0-4713-A9A5-B542E2FFD926, the iPad Pro
#                 13-inch (M5), iOS 26.5); a physical device's id is refused
#   PF_SIM_SHA    the commit the app was built from (recorded in the transcript and README)
#   --save-shots  also write small copies of shots 01–11 and a README saying what each shows
#                 to docs/mobile/phase2/: half size (1032×1376), 128-colour palette PNGs, 11 cropped
#                 to the dock — about 1 MB for the set, and over SHOTS_BUDGET (1.5 MB) the check
#                 fails, so a re-run can never add megabytes to the history (needs Pillow)
#
# What it drives, each line `ok:` or `FAILED:` (then exit 1):
#   S1  launch: mobile, the dock its width decides, the TopBar's left inset max(14, the
#       measured window controls), no drag region, the iOS main menu configured, the window
#       controls' raw insets and the pointer seed recorded;
#   S2  placement: two rows pinned and the pane opened by keys, then the page stepped through
#       760, 700, 699 and 600 wide, 600×700 and 1032×700, then back (spike F8, the debug-only
#       viewport hook — iPadOS windowed mode cannot be entered or resized unattended): the
#       sidebar from 700 up with the outline ≥ 420, the strip below under the TopBar, the
#       strip's cap 0.6 × (the page − 44) — polled until it settles (V0) —, and the editor's caret
#       and text through every switch;
#   S3  the Templates menu (its right edge ON the Templates button's — the layout, not the
#       request — ending "New Template…", its templates the store's), New Template… opens
#       the sheet, Escape closes it;
#   S4  a template's Delete… asks (the Hold To Confirm Button): Cancel deletes nothing; a held
#       finger deletes it (the store's prompt_templates, read with sqlite3 -readonly);
#   S5  a row's ⋯ opens the in-app menu with the entries its kind gets (menus_fixture.json);
#   S6  Copy puts the row on the pasteboard (xcrun simctl pbpaste), and its write ran INSIDE
#       the tap's click: the recorder's `clipboard-write` record reads `window.event` at the
#       call, qa's Q2.29 oracle on the real IPC and a real finger (T2) — the pasteboard alone
#       cannot tell, since WebKit's activation outlives an IPC round trip;
#   S7  an EMPTY prompt's ⋯ ▸ a template fills it — never pruned — and the editor stays on it
#       (its menu's templates read from the store, however many S4 left);
#   S8  ⋯ ▸ Delete on the first root (the demo's 275 below it, and the prompt S7 added: 276)
#       asks: Cancel keeps it, Delete deletes it, ⌘Z brings it back;
#   S9  Settings: UI Style and Sync only, no Background dim;
#   S10 the clipboard keys in a row (⌘A ⌘X ⌘V, the recorder's cut and paste taken over by the
#       editor), ⌘Z and ⇧⌘Z changing the store; the main menu BUILT by now (attack-p2-1 m1),
#       its Undo / Redo group REPLACING the system's — the trace says what was installed (R0);
#   S11 informational, never fails: does ⌘= reach the page while editing, and ⌘Z with
#       nothing focused (for Phase 3.1);
#   S12 ⌘N makes nothing;
#   S13 the built app's home-screen icons are PromptFlow's (byte for byte icons/ios), and the
#       home screen itself (⌘H; informational).
#
# Evidence: target/sim-shell-check/<ts>/ — transcript.log, evidence.txt (the window controls'
# raw insets, the viewport steps, the S5, S8 and S11 notes), spike.jsonl, app-log.txt (the
# [pf-shell] lines, read from the simulator's unified log: tauri routes stderr there),
# app-log-all.txt (everything the app logged), NN-*.png at full resolution. A FAILED line and
# the evidence path go to the transcript whatever was redirected when they happened (fd 3).
#
# Rails (as scripts/sim-sync-check.sh): refuses any *ALLOW_REMOTE_SYNC in the environment;
# unsets every inherited SIMCTL_CHILD_*; refuses a physical device's id; refuses while
# Simulator.app runs (its pasteboard sync would mix this Mac's clipboard into S6 and S10) — at
# the start and again before every read or write of the simulator's pasteboard; refuses an app
# that is not the mobile bundle, and a release build (the debug-only `[pf-shell] main menu
# configured` line must appear); never opens Simulator.app; uninstalls the app and removes its
# scratch directory at the end, on a failure too. Every tap names what it landed on: the tap
# target's selector, and for a menu item its index among the menu's items (T6). Helpers copied from sim-sync-check.sh
# (until_ok, dump, calibrate, tapon, shot, the python $H); extracting a shared
# scripts/sim-common.sh is later cleanup.
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BUNDLE=com.ryandiv.promptflow-mobile
U="${PF_SIM_UDID:-90246A0F-7BF0-4713-A9A5-B542E2FFD926}"
APP="${PF_SIM_APP:?set PF_SIM_APP to a debug simulator build of the commit under test}"
SHA="${PF_SIM_SHA:-unknown}"
SAVE_SHOTS=""
for arg in "$@"; do
  case "$arg" in
    --save-shots) SAVE_SHOTS=1 ;;
    *) printf 'sim-shell-check: unknown argument %s\n' "$arg" >&2; exit 2 ;;
  esac
done

die() { printf 'sim-shell-check: %s\n' "$*" >&2; exit 2; }

# ---- rails (judged before anything starts) ---------------------------------------------
# On grep's own status (T8): as `env | grep -q … && die`, under pipefail, `env` took SIGPIPE when
# grep stopped reading at its match with more than a pipe's worth still to write (a large
# environment), the pipeline failed, and `&& die` was skipped. Names only, every one read.
if grep -q 'ALLOW_REMOTE_SYNC$' < <(compgen -e); then die "an ALLOW_REMOTE_SYNC variable is set — this check reaches no hub at all"; fi
for v in $(env | sed -n 's/^\(SIMCTL_CHILD_[A-Za-z0-9_]*\)=.*/\1/p'); do unset "$v"; done
case "$U" in 4ACFB26F*|4CE17E70*|00008*) die "that is a physical device — the check runs only in a simulator" ;; esac
xcrun simctl list devices | grep -q "($U)" || die "no simulator $U"
if pgrep -x Simulator >/dev/null; then die "Simulator.app is running — quit it first (its pasteboard sync would mix this Mac's clipboard into the check)"; fi
for t in jq sqlite3 swiftc python3 sips; do command -v "$t" >/dev/null || die "this needs $t"; done
[ -z "$SAVE_SHOTS" ] || python3 -c 'from PIL import Image; Image.Quantize.MAXCOVERAGE' 2>/dev/null || die "--save-shots needs Pillow 9.1 or later (python3 -m pip install --user pillow)"
[ -d "$APP" ] || die "no app at $APP"
[ "$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$APP/Info.plist")" = "$BUNDLE" ] || die "$APP is not $BUNDLE"

TS=$(date +%Y%m%d-%H%M%S)
LEAF="pf2-$TS.sqlite"
[[ "$LEAF" =~ ^[A-Za-z0-9._-]+$ ]] || die "store leaf name"
BASE=$(mktemp -d "${TMPDIR:-/tmp}/pf-shell-check.XXXXXX")
BASE=$(cd "$BASE" && pwd -P)
EV="$REPO/target/sim-shell-check/$TS"
mkdir -p "$EV"
SIMKEYS="$BASE/pf-simkeys"
H="$BASE/h.py"
FIXTURE="$REPO/src-tauri/src/menus_fixture.json"
LOGPID=""
LOGPID2=""
INSTALLED=""
PASSED=""

# Where a FAILED line and the evidence path go: the transcript, whatever stdout was
# redirected to when they happened. fd 3 is set to the transcript's tee once the body
# starts; until then it is this shell's stderr.
exec 3>&2

cleanup() {
  local code=$?
  set +e
  # Only a body that ran to its end passes: a shell error (an unset variable, say) must
  # never leave the check reading as passed.
  [ "$code" = 0 ] && [ -z "${PASSED:-}" ] && code=1
  # The header promises 0 or 1: only `fail` gives 1, and any other status the body stops with (a
  # helper's crash — simkeys' SIGTRAP is 133 —, simctl's 149, a tool's own 2 under `set -e`) is the
  # harness aborting, a FAILED run — said so, never passed through. A signal's 143 / 130 stays.
  if [ "$code" != 0 ] && [ "$code" != 1 ] && [ "$code" != 143 ] && [ "$code" != 130 ]; then
    echo "FAILED: the harness aborted (exit $code)" >&3
    code=1
  fi
  xcrun simctl terminate "$U" "$BUNDLE" >/dev/null 2>&1
  [ -n "${DATA:-}" ] && [ -f "$DATA/spike.jsonl" ] && cp "$DATA/spike.jsonl" "$EV/spike.jsonl" 2>/dev/null
  [ -n "$LOGPID" ] && kill "$LOGPID" 2>/dev/null
  [ -n "$LOGPID2" ] && kill "$LOGPID2" 2>/dev/null
  # Leave nothing of this run in the simulator (on a failure too): the app, its container
  # and the throwaway store go with the uninstall. The store was never paired, so the
  # keychain holds nothing of it.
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
import json, sys
cmd = sys.argv[1]

def lines(path, since):
    try:
        with open(path, encoding="utf-8", errors="replace") as f:
            out = f.read().splitlines()
    except FileNotFoundError:
        return []
    return out[since:]

def records(path, since):
    for l in lines(path, since):
        try:
            yield json.loads(l)
        except ValueError:
            pass

def ratio(rect, ax, bx, ay, by):
    if not rect:
        print("not on screen", file=sys.stderr); sys.exit(1)
    if rect.get("hit") is False:
        print("covered at its centre", file=sys.stderr); sys.exit(1)
    cx, cy = rect["x"] + rect["w"] / 2, rect["y"] + rect["h"] / 2
    print(f"{(cx - bx) / ax:.4f},{(cy - by) / ay:.4f}")

if cmd == "count":                     # count PATH
    print(len(lines(sys.argv[2], 0)))
elif cmd == "first-since":             # first-since PATH N TYPE → the first TYPE record after line N
    for r in records(sys.argv[2], int(sys.argv[3])):
        if r.get("type") == sys.argv[4]:
            print(json.dumps(r)); sys.exit(0)
    sys.exit(1)
elif cmd == "last-since":              # last-since PATH N TYPE → the last TYPE record after line N
    rs = [r for r in records(sys.argv[2], int(sys.argv[3])) if r.get("type") == sys.argv[4]]
    if not rs:
        sys.exit(1)
    print(json.dumps(rs[-1]))
elif cmd == "all-since":               # all-since PATH N TYPE → every TYPE record after line N, a JSON array
    print(json.dumps([r for r in records(sys.argv[2], int(sys.argv[3])) if r.get("type") == sys.argv[4]]))
elif cmd == "calibrate":               # calibrate R1x R1y P1 R2x R2y P2 R3x R3y P3 → ax bx ay by (x from taps 1 and 2, y from 1 and 3)
    a = sys.argv[2:]
    r1x, r1y, p1 = float(a[0]), float(a[1]), json.loads(a[2])
    r2x, p2 = float(a[3]), json.loads(a[5])
    r3y, p3 = float(a[7]), json.loads(a[8])
    ax = (p2["x"] - p1["x"]) / (r2x - r1x); bx = p1["x"] - ax * r1x
    ay = (p3["y"] - p1["y"]) / (r3y - r1y); by = p1["y"] - ay * r1y
    print(ax, bx, ay, by)
elif cmd == "ratio":                   # ratio RECTJSON ax bx ay by → "rx,ry" (refused if covered)
    ratio(json.loads(sys.argv[2]), *map(float, sys.argv[3:7]))
elif cmd == "point":                   # point X Y ax bx ay by → "rx,ry" for a page point
    x, y = float(sys.argv[2]), float(sys.argv[3])
    ax, bx, ay, by = map(float, sys.argv[4:8])
    print(f"{(x - bx) / ax:.4f},{(y - by) / ay:.4f}")
elif cmd == "shrink":                  # shrink SRC DST [BOTTOM] → a half-size 128-colour palette PNG (BOTTOM: keep only that fraction of the bottom)
    from PIL import Image
    im = Image.open(sys.argv[2]).convert("RGB")
    if len(sys.argv) > 4:
        im = im.crop((0, round(im.height * (1 - float(sys.argv[4]))), im.width, im.height))
    im = im.resize((im.width // 2, im.height // 2), Image.LANCZOS)
    # MAXCOVERAGE keeps the small runs of colour (the hold's red label, the amber Delete) that
    # median cut folds into grey; no dithering, so text stays crisp.
    im.quantize(colors=128, method=Image.Quantize.MAXCOVERAGE, dither=Image.Dither.NONE).save(sys.argv[3], optimize=True)
elif cmd == "expect-rows":             # expect-rows FIXTURE KIND HASCHILDREN PINNED NOTE_EMPTY → the in-app rows ("—" a divider) for a non-prompt
    f = json.load(open(sys.argv[2]))
    kind, kids = sys.argv[3], sys.argv[4] == "1"
    pinned, note_empty = sys.argv[5] == "1", sys.argv[6] == "1"
    case = next(c for c in f["rowMenu"] if c["kind"] == kind and c["hasChildren"] == kids and c["templates"] == [])
    # The fixture is an UNPINNED node's with NO NOTE (Phase 13, C6); the row's own state, read from
    # the store, maps it as qa's stub does and as menus::row_menu_for builds it: Unpin from Focus in
    # place of Pin to Focus for a pinned row, no Add Note for a row with a note.
    entries = []
    for e in case["entries"]:
        if e.get("action") == "pin" and pinned:
            e = dict(e, action="unpin", label="Unpin from Focus")
        elif e.get("action") == "note" and not note_empty:
            continue
        entries.append(e)
    rows = []
    for e in entries:
        if e["kind"] == "separator":
            rows.append("—")
        elif e["kind"] == "group":
            rows += ["—"] + [i["label"] for i in e["items"]] + ["—"]
        else:
            rows.append(e["label"])
    out = []
    for r in rows:
        if r == "—" and (not out or out[-1] == "—"):
            continue
        out.append(r)
    while out and out[-1] == "—":
        out.pop()
    print(json.dumps(out, ensure_ascii=False, separators=(",", ":")))
PY

say() { echo "$*"; }
ok() { echo "  ok: $*"; }
fail() { echo "FAILED: $*" >&3; exit 1; }
note() { echo "$*" >>"$EV/evidence.txt"; echo "  note: $*"; }
# Simulator.app syncs its pasteboard with this Mac's: checked at the start and again here,
# before every write or read of the simulator's pasteboard.
no_simulator_app() { if pgrep -x Simulator >/dev/null; then fail "Simulator.app started during the check — its pasteboard sync would mix this Mac's clipboard in"; fi; }
sim_pbcopy() { no_simulator_app; xcrun simctl pbcopy "$U"; }
# Into $PB, in THIS shell: inside a `$(…)` a refusal would only end that subshell.
sim_pbpaste() { no_simulator_app; PB=$(xcrun simctl pbpaste "$U"); }
sk() { "$SIMKEYS" "$U" "$@"; }
sq() { sqlite3 -readonly "$STORE" "$1"; }
jl() { echo "$DATA/spike.jsonl"; }
jl_count() { python3 "$H" count "$(jl)"; }
log_count() { wc -l <"$EV/app-log.txt" | tr -d ' '; }
SHOTS=()
shot() { xcrun simctl io "$U" screenshot "$EV/$1.png" >/dev/null 2>&1 && SHOTS+=("$1"); }
container() {
  C=$(xcrun simctl get_app_container "$U" "$BUNDLE" data)
  DATA="$C/Library/Application Support/$BUNDLE"
  STORE="$DATA/$LEAF"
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

# dump — F10, then the page's `dom` record into $BASE/dom.json. F10 is pressed again every
# 2 s: right after a launch the key can arrive before the spike harness has its handler.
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
# dump_until SECS LABEL JQ — dump until JQ holds of the dump (`jq -e`), or fail saying what
# the last dump showed of it.
dump_until() {
  local secs=$1 label=$2 expr=$3 end
  end=$(( $(date +%s) + secs ))
  while true; do
    dump
    if jq -e "$expr" "$BASE/dom.json" >/dev/null 2>&1; then return 0; fi
    [ "$(date +%s)" -ge "$end" ] && fail "$label (not within ${secs} s; the page: $(jq -c '.shell | {layout, paneOpen, menu: {open: .menu.open, rows: .menu.rows}, ask: {open: .ask.open, title: .ask.title}, tplSheet, editorNode, focusedTextLength}' "$BASE/dom.json"))"
    sleep 0.4
  done
}

# calibrate — three taps where a tap does nothing (the TopBar's bare middle twice, the focus
# pane's empty sidebar once), read back as pointerdowns: the screen-ratio → page-px map per
# axis (the page starts below the status bar). x from the two TopBar taps, y from the first
# TopBar tap and the pane's.
calibrate() {
  local n p1 p2 p3
  n=$(jl_count); sk "tap:0.30,0.04" >/dev/null; sleep 1
  p1=$(python3 "$H" first-since "$(jl)" "$n" pointerdown) || fail "calibration tap 1 never reached the page"
  n=$(jl_count); sk "tap:0.70,0.04" >/dev/null; sleep 1
  p2=$(python3 "$H" first-since "$(jl)" "$n" pointerdown) || fail "calibration tap 2 never reached the page"
  n=$(jl_count); sk "tap:0.10,0.80" >/dev/null; sleep 1
  p3=$(python3 "$H" first-since "$(jl)" "$n" pointerdown) || fail "calibration tap 3 never reached the page"
  CAL=$(python3 "$H" calibrate 0.30 0.04 "$p1" 0.70 0.04 "$p2" 0.10 0.80 "$p3")
  ok "taps calibrated (page px = a·ratio + b: $CAL)"
}

# tap_rect WHAT RECTJSON HIT [ITEM] — a finger on the rect's centre; the page must say the
# pointerdown landed on HIT (a TAP_TARGETS selector) and, for a menu item, on the ITEM'th of
# the menu's items (T6: every item matches the one selector, so a tap a row off would pass it).
tap_rect() {
  local what=$1 rect=$2 want=$3 want_item=${4:-} r n p="" hit item
  r=$(python3 "$H" ratio "$rect" $CAL) || fail "cannot tap $what"
  n=$(jl_count)
  sk "tap:$r" >/dev/null
  for _ in $(seq 1 12); do
    sleep 0.25
    p=$(python3 "$H" first-since "$(jl)" "$n" pointerdown) && break
  done
  [ -n "$p" ] || fail "the tap on $what never reached the page"
  hit=$(printf '%s' "$p" | jq -r '.hit')
  [ "$hit" = "$want" ] || fail "the tap aimed at $what landed on ${hit}"
  if [ -n "$want_item" ]; then
    item=$(printf '%s' "$p" | jq -r '.item')
    if [ "$item" != "$want_item" ]; then
      local landed=none
      [[ "$item" =~ ^[0-9]+$ ]] && landed=$(jq -r --argjson i "$item" '.shell.menu.items[$i].label // "none"' "$BASE/dom.json")
      fail "the tap aimed at $what (item $want_item) landed on item $item (\"$landed\")"
    fi
  fi
  sleep 0.4
}
# tapon SEL — a TAP_TARGETS selector's own rect (the dump's `targets`).
tapon() {
  dump
  tap_rect "$1" "$(jq -c --arg s "$1" '.targets[$s]' "$BASE/dom.json")" "$1"
}
# tap_item LABEL — the open in-app menu's item; the tap must land on THAT item.
tap_item() {
  dump
  local i; i=$(jq -r --arg l "$1" '[.shell.menu.items[].label] | index($l) // empty' "$BASE/dom.json")
  [ -n "$i" ] || fail "the menu has no \"$1\" ($(djc '[.shell.menu.items[].label]'))"
  tap_rect "the menu's \"$1\"" "$(jq -c --argjson i "$i" '.shell.menu.items[$i]' "$BASE/dom.json")" '[data-row-actions-menu] [role="menuitem"]' "$i"
}
# tap_rowmenu NODE — that row's ⋯.
tap_rowmenu() {
  dump
  tap_rect "the ⋯ of $1" "$(jq -c --arg id "$1" '[.shell.rowMenus[] | select(.id == $id)][0]' "$BASE/dom.json")" '.row-action[aria-label="Node menu"]'
}
# tap_ask confirm|cancel — the ask's answer.
tap_ask() {
  dump
  tap_rect "the ask's $1" "$(jq -c ".shell.ask.$1" "$BASE/dom.json")" "[data-ask-$1]"
}
# tap_plain X Y — a finger at a page point, wherever it lands.
tap_plain() { sk "tap:$(python3 "$H" point "$1" "$2" $CAL)" >/dev/null; sleep 0.5; }

# Wait for a key's record: a keydown whose signature is SIG after line N.
key_seen() { python3 "$H" all-since "$(jl)" "$1" keydown | jq -e --arg s "$2" 'any(.[]; .sig == $s)' >/dev/null; }

body() {
  local name runtime
  name=$(xcrun simctl list devices | sed -n "s/^ *\(.*\) ($U) .*/\1/p" | head -1)
  runtime=$(xcrun simctl list devices | awk -v u="($U)" '/^-- /{rt=$0} index($0,u){print rt; exit}' | sed 's/^-- \(.*\) --$/\1/')
  say "Phase 2 check — app $(basename "$APP") built from $SHA, simulator $U ($name, $runtime), store leaf $LEAF"
  echo "app $APP, built from $SHA; simulator $U ($name, $runtime); store $LEAF; $(date)" >"$EV/evidence.txt"
  say "--- build the driver"
  swiftc -O "$REPO/scripts/simkeys.swift" -o "$SIMKEYS" 2>&1 | grep -v warning || true
  [ -x "$SIMKEYS" ] || fail "simkeys did not build"

  say "--- S1. launch"
  xcrun simctl bootstatus "$U" -b >/dev/null
  xcrun simctl terminate "$U" "$BUNDLE" >/dev/null 2>&1 || true
  xcrun simctl uninstall "$U" "$BUNDLE" >/dev/null 2>&1 || true
  xcrun simctl install "$U" "$APP"
  INSTALLED=1
  container
  : >"$EV/app-log.txt"
  : >"$EV/app-log-all.txt"
  xcrun simctl spawn "$U" log stream --style compact \
    --predicate 'process == "PromptFlow" AND eventMessage CONTAINS "[pf-shell"' >>"$EV/app-log.txt" 2>/dev/null &
  LOGPID=$!
  xcrun simctl spawn "$U" log stream --style compact --predicate 'process == "PromptFlow"' >>"$EV/app-log-all.txt" 2>/dev/null &
  LOGPID2=$!
  sleep 2
  SIMCTL_CHILD_PROMPTFLOW_STORE="$LEAF" SIMCTL_CHILD_PROMPTFLOW_DEMO_SEED=1 SIMCTL_CHILD_PROMPTFLOW_SPIKE=1 \
    xcrun simctl launch --terminate-running-process "$U" "$BUNDLE" >/dev/null
  until_ok 60 "the spike harness logs its session" "python3 '$H' first-since '$(jl)' 0 session"
  until_ok 30 "a DEBUG build: the [pf-shell] main menu configured line" "grep -q '\[pf-shell\] main menu configured' '$EV/app-log.txt'"
  sk f9 >/dev/null
  local session; session=$(python3 "$H" first-since "$(jl)" 0 session)
  [ "$(printf '%s' "$session" | jq -r .platform)" = mobile ] || fail "the page is not stamped mobile"
  note "session: idiom $(printf '%s' "$session" | jq -r .idiom), width class $(printf '%s' "$session" | jq -r .widthClass), pointer seed $(printf '%s' "$session" | jq -r .pointer), $(printf '%s' "$session" | jq -r '"\(.w)x\(.h)"') at dpr $(printf '%s' "$session" | jq -r .dpr), maxTouchPoints $(printf '%s' "$session" | jq -r .maxTouchPoints)"
  until_ok 30 "the store holds the demo seed" "[ \"\$(sq 'select count(*) from nodes')\" -gt 10000 ]"
  # The WHOLE line, its raw insets closed (V4): `log stream` is still writing app-log.txt, and a
  # read mid-line cut the evidence off at "raw=[0.0,".
  local chrome_line='\[pf-shell\] chrome left=[^ ]* top_overlap=[^ ]* raw=\[[^]]*\]'
  until_ok 20 "the window controls measured" "grep -q '$chrome_line' '$EV/app-log.txt'"
  dump_until 20 "the outline on screen" '(.rows | length) > 10'
  FULL_W=$(dj .w); FULL_H=$(dj .h)
  local want_layout=top; [ "$FULL_W" -ge 700 ] && want_layout=sidebar
  [ "$(dj .shell.layout)" = "$want_layout" ] || fail "S1: at $FULL_W wide the dock is $(dj .shell.layout), not $want_layout"
  [ "$(dj .shell.widthClass)" = "$([ "$want_layout" = sidebar ] && echo regular || echo compact)" ] || fail "S1: the width class $(dj .shell.widthClass)"
  python3 -c "import sys; p, w = $(dj .shell.topbarPadLeft), $(dj .shell.wcLeft); sys.exit(0 if abs(p - max(14, w)) < 0.5 else 1)" \
    || fail "S1: the TopBar's left inset $(dj .shell.topbarPadLeft) is not max(14, the window controls' $(dj .shell.wcLeft))"
  [ "$(dj .shell.dragRegions)" = 0 ] || fail "S1: a drag region on the page"
  [ "$(dj .shell.nodeCount)" = "$(sq 'select count(*) from nodes')" ] || fail "S1: the page's node count $(dj .shell.nodeCount) is not the store's"
  note "window controls (full screen): $(grep -o "$chrome_line" "$EV/app-log.txt" | head -1)"
  note "the main menu: $(grep -o '\[pf-shell\] main menu [a-z]*.*' "$EV/app-log.txt" | sed 's/\[pf-shell\] //' | sort -u | tr '\n' ';')"
  shot 01-launch
  ok "mobile, ${FULL_W}×${FULL_H}, the $want_layout ($(dj .shell.widthClass)); TopBar left $(dj .shell.topbarPadLeft) = max(14, controls $(dj .shell.wcLeft)); no drag region; the main menu configured (a debug build); $(dj .shell.nodeCount) nodes"

  say "--- S2. placement by width"
  sk f12 >/dev/null
  dump_until 10 "S2: F12 focuses a row's editor" '.shell.editorNode != null'
  sk cmd+shift+f sleep:400 down sleep:400 cmd+shift+f sleep:400 >/dev/null
  until_ok 10 "S2: two rows pinned" "[ \"\$(sq 'select count(*) from nodes where is_highlighted = 1')\" = 2 ]"
  sk alt+shift+f >/dev/null
  dump_until 10 "S2: ⌥⇧F opens the pane" '.shell.paneOpen == true'
  sleep 0.6
  dump
  local ed len; ed=$(dj .shell.editorNode); len=$(dj .shell.focusedTextLength)
  [ "$ed" != null ] || fail "S2: the editor lost its row when the pane opened"
  if [ "$want_layout" = sidebar ]; then
    [ "$(dj .shell.shellRect.w)" = 280 ] && [ "$(dj .shell.outlineRect.x)" = 280 ] || fail "S2: the sidebar is $(dj .shell.shellRect.w) wide, the outline at $(dj .shell.outlineRect.x)"
  fi
  shot 02-sidebar
  ok "two rows pinned by ⌘⇧F, the pane opened by ⌥⇧F: the $want_layout, $(dj .shell.shellRect.w) wide; the caret in its row ($len characters)"
  # step WANT_W WANT_H LAYOUT — one F8 press; the page must resize to it, take LAYOUT, and keep
  # the editor's row and text.
  step() {
    local w=$1 h=$2 layout=$3 n vp
    n=$(jl_count)
    sk f8 >/dev/null
    until_ok 10 "S2: F8 answers a viewport line" "python3 '$H' first-since '$(jl)' $n viewport"
    vp=$(python3 "$H" first-since "$(jl)" "$n" viewport)
    [ "$(printf '%s' "$vp" | jq -r .error)" = null ] || fail "S2: the viewport hook refused: $(printf '%s' "$vp" | jq -r .error)"
    [ "$(printf '%s' "$vp" | jq -r .resized)" = true ] || fail "S2: no resize reached the page for $(printf '%s' "$vp" | jq -c .asked)"
    note "F8 $(printf '%s' "$vp" | jq -c .asked): frame $(printf '%s' "$vp" | jq -c .frame), the page $(printf '%s' "$vp" | jq -r '"\(.w)x\(.h)"')"
    sleep 0.5
    dump_until 5 "S2: the page at $w wide takes the $layout" ".w == $w and .shell.layout == \"$layout\""
    [ "$h" = 0 ] || [ "$(dj .h)" -lt "$h" ] || [ "$(dj .h)" = "$h" ] || fail "S2: the page is $(dj .h) high in a $h frame"
    [ "$(dj .shell.widthClass)" = "$([ "$layout" = sidebar ] && echo regular || echo compact)" ] || fail "S2: at $w the width class is $(dj .shell.widthClass)"
    [ "$(dj .shell.editorNode)" = "$ed" ] && [ "$(dj .shell.focusedTextLength)" = "$len" ] \
      || fail "S2: at $w the editor is on $(dj .shell.editorNode) with $(dj .shell.focusedTextLength) characters (was $ed, $len)"
    [ "$(dj .shell.paneOpen)" = true ] || fail "S2: at $w the pane closed"
    if [ "$layout" = sidebar ]; then
      [ "$(dj .shell.outlineRect.w)" -ge 420 ] || fail "S2: at $w the outline is $(dj .shell.outlineRect.w) wide beside the sidebar"
      [ "$(dj .shell.shellMaxH)" = none ] || fail "S2: at $w the sidebar is capped ($(dj .shell.shellMaxH))"
    else
      [ "$(dj .shell.shellRect.y)" = "$(dj .shell.topbarBottom | cut -d. -f1)" ] || fail "S2: at $w the strip starts at $(dj .shell.shellRect.y), not under the TopBar ($(dj .shell.topbarBottom))"
      [ "$(dj '(.shell.outlineRect.y - .shell.shellRect.y - .shell.shellRect.h) | fabs <= 1')" = true ] || fail "S2: at $w the outline ($(djc .shell.outlineRect)) is not under the strip ($(djc .shell.shellRect))"
      # The strip's cap on the drag clamp's basis: 0.6 × (the PAGE − the TopBar), the page
      # being innerHeight, never 100vh (on iOS that is the frame, safe-area insets included).
      # Polled until it holds (V0): a frame change can fire its resize with a height the
      # frame then leaves, and the page reads the height again a frame later and once the
      # resize has rested — a cap still stale after 5 s is the bug, not the timing.
      local cap_ok='((.shell.shellMaxH | rtrimstr("px") | tonumber) - 0.6 * (.h - 44)) | fabs <= 0.5' cap_end
      cap_end=$(( $(date +%s) + 5 ))
      until jq -e "$cap_ok" "$BASE/dom.json" >/dev/null 2>&1; do
        [ "$(date +%s)" -ge "$cap_end" ] && fail "S2: at ${w}×$(dj .h) the strip's cap is still $(dj .shell.shellMaxH) after 5 s, not 0.6 × ($(dj .h) − 44) (100vh here is $(dj .shell.vh100))"
        sleep 0.4
        dump
      done
    fi
    note "  at ${w}×$(dj .h): the $(dj .shell.layout), shell $(djc .shell.shellRect), outline $(djc .shell.outlineRect), cap $(dj .shell.shellMaxH), 100vh = $(dj .shell.vh100)px"
  }
  step 760 0 sidebar
  ok "760: the sidebar, the outline $(dj .shell.outlineRect.w) wide"
  step 700 0 sidebar
  ok "700: the sidebar, the outline $(dj .shell.outlineRect.w) wide"
  step 699 0 top
  shot 03-top-699
  ok "699: the strip under the TopBar, its cap $(dj .shell.shellMaxH) = 0.6 × ($(dj .h) − 44) (100vh is $(dj .shell.vh100))"
  step 600 0 top
  shot 04-top-600
  ok "600: the strip"
  step 600 700 top
  ok "600×700: the strip, its cap $(dj .shell.shellMaxH) = 0.6 × ($(dj .h) − 44) — the page's height, not the frame's (100vh is $(dj .shell.vh100))"
  local side_w=1032; [ "$FULL_W" -lt 1032 ] && side_w=$FULL_W
  step "$side_w" 700 "$([ "$side_w" -ge 700 ] && echo sidebar || echo top)"
  [ "$(dj .shell.vh100 | cut -d. -f1)" = 700 ] || fail "S2: in a 700-high frame 100vh is $(dj .shell.vh100) — vh does not follow the WKWebView's frame"
  ok "${side_w}×700: the $(dj .shell.layout), uncapped; 100vh follows the frame (700) while the page is $(dj .h)"
  local n; n=$(jl_count)
  sk f8 >/dev/null
  until_ok 10 "S2: F8 restores the window" "python3 '$H' first-since '$(jl)' $n viewport"
  sleep 0.5
  dump_until 5 "S2: the whole window back" ".w == $FULL_W and .h == $FULL_H and .shell.layout == \"$want_layout\""
  [ "$(dj .shell.editorNode)" = "$ed" ] && [ "$(dj .shell.focusedTextLength)" = "$len" ] || fail "S2: after the restore the editor moved"
  ok "restored: ${FULL_W}×${FULL_H}, the $want_layout; the caret and its $len characters never left the row through seven switches"

  calibrate

  say "--- S3. the Templates menu"
  tapon '.topbar-right .bar-btn[aria-label="Templates"]'
  dump_until 5 "S3: the Templates menu opens" '.shell.menu.open == true'
  # Right-aligned is the LAYOUT (T4): the panel's right edge on the Templates button's — not
  # the `align` the opener asked for, which only a changed literal could make fail. Both boxes
  # are rounded field by field, hence 2.
  local tb='.targets[".topbar-right .bar-btn[aria-label=\"Templates\"]"]'
  [ "$(dj "((.shell.menu.panel.x + .shell.menu.panel.w) - ($tb.x + $tb.w)) | fabs <= 2")" = true ] \
    || fail "S3: the menu's right edge is at $(dj '.shell.menu.panel.x + .shell.menu.panel.w'), the Templates button's at $(dj "$tb.x + $tb.w")"
  [ "$(dj '.shell.menu.rows[-1]')" = "New Template…" ] || fail "S3: the Templates menu ends $(dj '.shell.menu.rows[-1]')"
  [ "$(dj '.shell.menu.panel.x >= 0 and .shell.menu.panel.x + .shell.menu.panel.w <= .w')" = true ] || fail "S3: the menu leaves the window"
  local templates; templates=$(djc '[.shell.menu.rows[] | select(. != "—" and . != "New Template…")]')
  [ "$templates" = "$(sq "select json_group_array(name) from (select name from prompt_templates order by lower(name), id)")" ] || fail "S3: the menu's templates $templates are not the store's"
  shot 05-templates-menu
  ok "its right edge on the Templates button's, inside the window: $(djc .shell.menu.rows)"
  tap_item "New Template…"
  dump_until 5 "S3: New Template… opens the sheet" '.shell.tplSheet == true and .shell.tplTitle == "New Template"'
  shot 06-template-new
  sk escape >/dev/null
  dump_until 5 "S3: Escape closes the clean sheet" '.shell.tplSheet == false'
  ok "New Template… opened the sheet; Escape closed it"

  say "--- S4. a template's Delete… asks"
  local t0 first; t0=$(sq 'select count(*) from prompt_templates')
  first=$(printf '%s' "$templates" | jq -r '.[0]')
  tapon '.topbar-right .bar-btn[aria-label="Templates"]'
  dump_until 5 "S4: the Templates menu" '.shell.menu.open == true'
  tap_item "$first"
  dump_until 5 "S4: the template opens in the sheet" '.shell.tplSheet == true and .shell.tplTitle == "Edit Template"'
  tapon .tpl-btn-danger
  dump_until 5 "S4: Delete… asks" '.shell.ask.open == true'
  [ "$(dj .shell.ask.title)" = "Delete Template" ] && [ "$(dj .shell.ask.hold)" = idle ] || fail "S4: the ask is \"$(dj .shell.ask.title)\", its hold $(dj .shell.ask.hold)"
  shot 07-ask-delete-template
  tap_ask cancel
  dump_until 5 "S4: Cancel closes the ask" '.shell.ask.open == false'
  [ "$(sq 'select count(*) from prompt_templates')" = "$t0" ] || fail "S4: Cancel deleted a template"
  [ "$(dj .shell.tplSheet)" = true ] || fail "S4: Cancel closed the sheet"
  ok "the Hold To Confirm ask; Cancel deleted nothing, the sheet stayed"
  tapon .tpl-btn-danger
  dump_until 5 "S4: Delete… asks again" '.shell.ask.open == true'
  local r; r=$(python3 "$H" ratio "$(djc .shell.ask.confirm)" $CAL) || fail "S4: the hold is not on screen"
  n=$(jl_count)
  sk "hold:$r,3800" >/dev/null
  if ! until_ok_quiet 6 "[ \"\$(sq 'select count(*) from prompt_templates')\" = $((t0 - 1)) ]"; then
    note "S4: the held finger saw: $(python3 "$H" all-since "$(jl)" "$n" pointercancel | jq -c 'length') pointercancel(s); the hold $(dump; dj .shell.ask.hold)"
    fail "S4: a finger held 3.8 s on the hold deleted nothing"
  fi
  dump_until 5 "S4: the ask and the sheet close" '.shell.ask.open == false and .shell.tplSheet == false'
  [ "$(sq "select count(*) from prompt_templates where name = '${first//\'/\'\'}'")" = 0 ] || fail "S4: \"$first\" is still in the store"
  ok "held 3.8 s: \"$first\" deleted (prompt_templates $t0 → $((t0 - 1))), the sheet closed"

  say "--- S5. a row's ⋯"
  sk f12 >/dev/null
  dump_until 5 "S5: F12 focuses a row" '.shell.editorNode != null'
  local row kind kids pinned noteless; row=$(dj .shell.editorNode)
  kind=$(sq "select kind from nodes where id = '$row'")
  kids=$([ "$(sq "select count(*) from nodes where parent = '$row'")" = 0 ] && echo 0 || echo 1)
  # The row's pin and note, read from the store (Phase 13, C6: its menu offers Pin to Focus or Unpin
  # from Focus, and Add Note only while the note is empty). S2 pinned this very row (F12's first plain
  # leaf), so on a C6 build its menu says Unpin from Focus where the fixture says Pin to Focus.
  pinned=$(sq "select is_highlighted from nodes where id = '$row'")
  noteless=$(sq "select note = '' from nodes where id = '$row'")
  n=$(jl_count)
  tap_rowmenu "$row"
  sleep 1.2
  dump
  # iOS's content-change observer may take a finger's first tap on a control that :hover
  # reveals (the ⋯ is opacity 0 until its row is hovered) as a hover, with no click.
  local downs; downs=$(python3 "$H" all-since "$(jl)" "$n" mousedown | jq length)
  if [ "$(dj .shell.menu.open)" != true ]; then
    note "S5: a finger's FIRST tap on a row's ⋯ opened nothing ($downs compat mousedown) — iOS took it as a hover; the second tap opened the menu (for 11.1: the ⋯ wants a touch reveal)"
    tap_rowmenu "$row"
  else
    note "S5: a finger's first tap on a row's ⋯ opened its menu"
  fi
  dump_until 5 "S5: the row's menu opens" '.shell.menu.open == true'
  local want; want=$(python3 "$H" expect-rows "$FIXTURE" "$kind" "$kids" "$pinned" "$noteless")
  [ "$(djc .shell.menu.rows)" = "$want" ] || fail "S5: a $kind's (pinned $pinned, note empty $noteless) menu is $(djc .shell.menu.rows), not $want"
  [ "$(dj '.shell.menu.panel.x >= 0 and .shell.menu.panel.x + .shell.menu.panel.w <= .w')" = true ] || fail "S5: the menu leaves the window"
  [ "$(dj .shell.editorNode)" = "$row" ] || fail "S5: opening the menu took the caret"
  shot 08-row-menu
  ok "a $kind ($([ "$kids" = 1 ] && echo with || echo without) children, $([ "$pinned" = 1 ] && echo pinned || echo unpinned), $([ "$noteless" = 1 ] && echo no note || echo a note)): $(djc .shell.menu.rows); the caret stayed"

  say "--- S6. Copy, inside the tap"
  printf 'pf-shell-check %s' "$TS" | sim_pbcopy
  n=$(jl_count)
  tap_item Copy
  dump_until 5 "S6: Copy closes the menu" '.shell.menu.open == false'
  sleep 0.5
  # Where the write RAN (T2): the recorder's clipboard-write record, `window.event` at the call
  # (qa's Q2.29 oracle). The pasteboard cannot say — WebKit's activation outlives an IPC round
  # trip, so a write after one await still lands here, and on a device a slower one does not.
  local writes; writes=$(python3 "$H" all-since "$(jl)" "$n" clipboard-write)
  [ "$(printf '%s' "$writes" | jq length)" = 1 ] || fail "S6: Copy made $(printf '%s' "$writes" | jq length) clipboard writes, not one"
  [ "$(printf '%s' "$writes" | jq '.[0].inClick')" = true ] \
    || fail "S6: Copy's write ran OUTSIDE the tap's click (window.event was $(printf '%s' "$writes" | jq -c '.[0].event')) — on a device the activation can be gone by then, and nothing is copied"
  sim_pbpaste
  [ "$(printf '%s\n' "$PB" | head -1)" = "- $(sq "select text from nodes where id = '$row'")" ] || fail "S6: the pasteboard does not hold the row (${#PB} characters)"
  ok "the pasteboard holds \"- <the row's text>\" (${#PB} characters), written inside the tap's click (the recorder's clipboard-write)"

  say "--- S7. a template onto an EMPTY prompt"
  sk f12 sleep:400 enter sleep:500 >/dev/null
  dump_until 5 "S7: Enter makes an empty row" ".shell.editorNode != null and .shell.editorNode != \"$row\" and .shell.focusedTextLength == 0"
  local empty; empty=$(dj .shell.editorNode)
  sk cmd+3 >/dev/null
  until_ok 5 "S7: ⌘3 makes it a prompt" "[ \"\$(sq \"select kind from nodes where id = '$empty'\")\" = promptDraft ]"
  dump
  tap_rowmenu "$empty"
  sleep 0.6
  dump
  [ "$(dj .shell.menu.open)" = true ] || tap_rowmenu "$empty"
  dump_until 5 "S7: the empty prompt's menu opens" '.shell.menu.open == true'
  # The templates from the store, in templates::load's order (T5): however many the repo seeds
  # and S4 left, never a count written in here.
  local names left; names=$(sq "select json_group_array(name) from (select name from prompt_templates order by lower(name), id)")
  [ "$(printf '%s' "$names" | jq length)" -ge 1 ] || fail "S7: no template left to apply (S4 deleted one of $t0)"
  left=$(printf '%s' "$names" | jq -r '.[0]')
  # A new row: unpinned and with no note, so Pin to Focus and Add Note after Select (Phase 13, C6).
  [ "$(djc .shell.menu.rows)" = "$(jq -cn --argjson t "$names" '["Zoom In","Copy Markdown","Copy Raw","Select","Pin to Focus","Add Note","—"] + $t + ["—","Delete"]')" ] || fail "S7: the empty prompt's menu is $(djc .shell.menu.rows), its templates not the store's $names"
  tap_item "$left"
  until_ok 5 "S7: the template fills the prompt" "[ \"\$(sq \"select text = (select body from prompt_templates where name = '${left//\'/\'\'}') from nodes where id = '$empty'\")\" = 1 ]"
  dump_until 5 "S7: the editor stays on the prompt" ".shell.editorNode == \"$empty\" and .shell.menu.open == false"
  ok "the empty prompt (never pruned) holds \"$left\"'s body; the editor is still on it"

  say "--- S8. Delete on a root and its subtree"
  local root below; root=$(sq "select id from nodes where parent is null order by position limit 1")
  below=$(sq "with recursive d(id) as (select id from nodes where parent = '$root' union all select n.id from nodes n join d on n.parent = d.id) select count(*) from d")
  [ "$below" -ge 10 ] || fail "S8: the first root has only $below below it"
  sk f11 >/dev/null
  sleep 0.4
  open_root_delete() {
    # Phase 11.1 (design-p11 D11.7): for a finger an unfocused row's +, zoom and ⋯ are hidden AND
    # inert — a tap where they would be focuses the row at its end — and the focused row shows
    # them. So a finger opens the root's ⋯ as a person would: a tap on its text (it is focused),
    # then a tap on its ⋯.
    dump
    local tx ty
    read -r tx ty < <(jq -r --arg id "$root" '[.gest.rows[] | select(.id == $id)][0].text | "\(.x + .w / 2) \(.y + .h / 2)"' "$BASE/dom.json")
    tap_plain "$tx" "$ty"
    dump_until 5 "S8: a tap on the root's text focuses it" ".shell.editorNode == \"$root\""
    tap_rowmenu "$root"
    sleep 0.6
    dump
    [ "$(dj .shell.menu.open)" = true ] || tap_rowmenu "$root"
    dump_until 5 "S8: the root's menu opens" '.shell.menu.open == true'
    tap_item Delete
    dump_until 5 "S8: Delete asks" '.shell.ask.open == true and .shell.ask.title == "Delete"'
  }
  open_root_delete
  shot 09-ask-delete-node
  tap_ask cancel
  dump_until 5 "S8: Cancel closes the ask" '.shell.ask.open == false'
  [ "$(sq "select count(*) from nodes where id = '$root'")" = 1 ] || fail "S8: Cancel deleted the root"
  ok "⋯ ▸ Delete on a root with $below below asks; Cancel kept it"
  open_root_delete
  tap_ask confirm
  until_ok 5 "S8: Delete deletes the root" "[ \"\$(sq \"select count(*) from nodes where id = '$root'\")\" = 0 ]"
  ok "Delete deleted it and its $below"
  sleep 0.5
  sk cmd+z >/dev/null
  if until_ok_quiet 4 "[ \"\$(sq \"select count(*) from nodes where id = '$root'\")\" = 1 ]"; then
    note "S8: ⌘Z with nothing focused reached the page and undid the delete"
  else
    note "S8: ⌘Z with nothing focused did not undo the delete; with the caret in a row (F12) it did"
    sk f12 sleep:400 cmd+z >/dev/null
    until_ok 5 "S8: ⌘Z brings the root back" "[ \"\$(sq \"select count(*) from nodes where id = '$root'\")\" = 1 ]"
  fi
  [ "$(sq "with recursive d(id) as (select id from nodes where parent = '$root' union all select n.id from nodes n join d on n.parent = d.id) select count(*) from d")" = "$below" ] || fail "S8: ⌘Z brought back only part of the subtree"
  ok "⌘Z brought it back, all $below below it"

  say "--- S9. Settings"
  tapon '.topbar-right .bar-btn[title="Settings"]'
  dump_until 5 "S9: Settings opens" '.shell.settingsSections != null'
  [ "$(djc .shell.settingsSections)" = '["UI Style","Sync"]' ] || fail "S9: the sections are $(djc .shell.settingsSections)"
  [ "$(djc .shell.settingsRows)" = '["Highlight color","Indent guides"]' ] || fail "S9: UI Style is $(djc .shell.settingsRows)"
  shot 10-settings
  tap_plain 100 "$(( $(dj .h) - 100 ))"
  dump_until 5 "S9: a press beside the panel closes it" '.shell.settingsSections == null'
  ok "UI Style (Highlight color, Indent guides — no Background dim) and Sync; a press beside it closed it"

  say "--- S10. the clipboard keys"
  sk f12 >/dev/null
  dump_until 5 "S10: F12 focuses a row" '.shell.editorNode != null'
  local crow clen; crow=$(dj .shell.editorNode); clen=$(dj .shell.focusedTextLength)
  sk text:two >/dev/null
  dump_until 5 "S10: \"two\" typed" ".shell.focusedTextLength == $((clen + 3))"
  until_ok 5 "S10: the typing reaches the store" "[ \"\$(sq \"select substr(text, -3) from nodes where id = '$crow'\")\" = two ]"
  local typed; typed=$(sq "select text from nodes where id = '$crow'")
  n=$(jl_count)
  sk cmd+a sleep:300 cmd+x >/dev/null
  dump_until 5 "S10: ⌘A ⌘X empties the row" '.shell.focusedTextLength == 0'
  sleep 0.4
  sim_pbpaste
  [ "${PB: -3}" = two ] || fail "S10: the pasteboard does not end with \"two\" after ⌘X"
  sk cmd+v >/dev/null
  dump_until 5 "S10: ⌘V puts it back" ".shell.focusedTextLength == $((clen + 3))"
  until_ok 5 "S10: the paste reaches the store" "[ \"\$(sq \"select text from nodes where id = '$crow'\")\" = \"\$(printf '%s' \"\$typed\")\" ]"
  local clips; clips=$(python3 "$H" all-since "$(jl)" "$n" clipboard-done)
  printf '%s' "$clips" | jq -e 'any(.[]; .event == "cut" and .prevented) and any(.[]; .event == "paste" and .prevented)' >/dev/null \
    || fail "S10: the recorder saw $(printf '%s' "$clips" | jq -c '[.[] | {event, prevented}]') — the editor must take over the cut and the paste"
  ok "⌘A ⌘X emptied the row (the pasteboard ends \"two\"), ⌘V restored it; the editor took over the cut and the paste"
  sk cmd+z >/dev/null
  until_ok 5 "S10: ⌘Z changes the store" "[ \"\$(sq \"select text from nodes where id = '$crow'\")\" != \"\$(printf '%s' \"\$typed\")\" ]"
  sk cmd+shift+z >/dev/null
  until_ok 5 "S10: ⇧⌘Z changes it back" "[ \"\$(sq \"select text from nodes where id = '$crow'\")\" = \"\$(printf '%s' \"\$typed\")\" ]"
  ok "⌘Z and ⇧⌘Z undid and redid in the store"
  grep -q '\[pf-shell\] main menu built' "$EV/app-log.txt" || fail "S10: the iOS main menu was never BUILT (only configured)"
  # R0: what the build INSTALLED, not that it ran — the app's Undo / Redo group in place of
  # the system's (any other outcome leaves Edit ▸ Undo on WebKit's stack).
  if grep -q '\[pf-shell\] main menu built: undo/redo NOT installed' "$EV/app-log.txt" || ! grep -q '\[pf-shell\] main menu built: undo/redo replaced' "$EV/app-log.txt"; then
    fail "S10: the main menu's Undo / Redo did not replace the system's ($(grep -o '\[pf-shell\] main menu built.*' "$EV/app-log.txt" | sort -u | tr '\n' ';'))"
  fi
  ok "the iOS main menu was built, its Undo / Redo replacing the system's (attack-p2-1 m1, R0)"

  say "--- S11. informational: ⌘= while editing, ⌘Z with nothing focused"
  sk f12 >/dev/null
  dump_until 5 "S11: F12 focuses a row" '.shell.editorNode != null'
  local f0; f0=$(dj .shell.fontSize)
  n=$(jl_count)
  sk cmd+= >/dev/null
  sleep 0.8
  dump
  if key_seen "$n" "⌘Equal"; then
    note "⌘= while editing: arrives (font $f0 → $(dj .shell.fontSize))"
    sk cmd+0 >/dev/null
  else
    note "⌘= while editing: lost (font $f0 → $(dj .shell.fontSize))"
  fi
  sk f11 >/dev/null
  sleep 0.4
  n=$(jl_count)
  sk cmd+z >/dev/null
  sleep 0.8
  if key_seen "$n" "⌘KeyZ"; then note "⌘Z with nothing focused: arrives"; else note "⌘Z with nothing focused: lost"; fi
  ok "recorded (evidence.txt)"

  say "--- S12. ⌘N"
  sk f12 >/dev/null
  dump_until 5 "S12: F12 focuses a row" '.shell.editorNode != null'
  local c0; c0=$(sq 'select count(*) from nodes')
  sk cmd+n >/dev/null
  sleep 1.5
  dump
  [ "$(sq 'select count(*) from nodes')" = "$c0" ] && [ "$(dj .shell.nodeCount)" = "$c0" ] || fail "S12: ⌘N changed the node count ($c0 → $(sq 'select count(*) from nodes'))"
  ok "⌘N made nothing ($c0 nodes)"

  say "--- S13. the icon"
  local exe pair src built
  for pair in "AppIcon60x60@2x.png:AppIcon-60x60@2x.png" "AppIcon76x76@2x~ipad.png:AppIcon-76x76@2x.png"; do
    built="$APP/${pair%%:*}"; src="$REPO/src-tauri/icons/ios/${pair##*:}"
    [ -f "$built" ] || fail "S13: the app has no ${pair%%:*}"
    if ! cmp -s "$built" "$src"; then
      sips -s format bmp "$built" --out "$BASE/a.bmp" >/dev/null && sips -s format bmp "$src" --out "$BASE/b.bmp" >/dev/null
      cmp -s "$BASE/a.bmp" "$BASE/b.bmp" || fail "S13: ${pair%%:*} is not icons/ios/${pair##*:}"
    fi
  done
  ok "the built app's home-screen icons are PromptFlow's (icons/ios, byte for byte or pixel for pixel)"
  n=$(jl_count)
  sk cmd+h >/dev/null
  sleep 2.5
  if python3 "$H" all-since "$(jl)" "$n" visibility | jq -e 'any(.[]; .state == "hidden")' >/dev/null; then
    note "⌘H went to the home screen"
  else
    note "⌘H did not reach the home screen (the shot shows what is on screen)"
  fi
  shot 11-home-icon
  ok "shot 11-home-icon"

  if [ -n "$SAVE_SHOTS" ]; then
    say "--- the shots, downscaled, into docs/mobile/phase2/"
    save_shots
  fi
  echo
  echo "PHASE 2 CHECK PASSED"
  PASSED=1
}

# until_ok_quiet SECS CMD… — until_ok that answers false instead of failing.
until_ok_quiet() {
  local secs=$1; shift
  local end=$(( $(date +%s) + secs ))
  while [ "$(date +%s)" -le "$end" ]; do
    if eval "$*" >/dev/null 2>&1; then return 0; fi
    sleep 0.5
  done
  return 1
}

# save_shots — small copies of shots 01–11 (`$H shrink`: half size, a 128-colour palette, 11
# cropped to the bottom 13% of the home screen, where the dock is) and a README saying what each
# shows. The set is about 1 MB; over SHOTS_BUDGET it fails rather than commit-sized megabytes.
SHOTS_BUDGET=1500000
save_shots() {
  local out="$REPO/docs/mobile/phase2" s total
  mkdir -p "$out"
  rm -f "$out"/[0-9][0-9]-*.png
  for s in "${SHOTS[@]}"; do
    case "$s" in
      11-home-icon) python3 "$H" shrink "$EV/$s.png" "$out/$s.png" 0.13 ;;
      *) python3 "$H" shrink "$EV/$s.png" "$out/$s.png" ;;
    esac
  done
  total=$(cat "$out"/[0-9][0-9]-*.png | wc -c | tr -d ' ')
  [ "$total" -le "$SHOTS_BUDGET" ] || fail "the saved shots are $total bytes, over the $SHOTS_BUDGET budget — each re-save is permanent history"
  local name runtime
  name=$(xcrun simctl list devices | sed -n "s/^ *\(.*\) ($U) .*/\1/p" | head -1)
  runtime=$(xcrun simctl list devices | awk -v u="($U)" '/^-- /{rt=$0} index($0,u){print rt; exit}' | sed 's/^-- \(.*\) --$/\1/')
  {
    echo "# Phase 2 — the mobile shell in the iPad simulator"
    echo
    echo "Screenshots from \`scripts/sim-shell-check.sh --save-shots\` (the Phase 2 check), taken of a debug build of \`$SHA\` in the $name simulator ($runtime) on a throwaway demo-seeded store, at half size (1032 × 1376) as 128-colour palette PNGs, about 1 MB for the set. The full-resolution shots, the transcript and the evidence stay in \`target/sim-shell-check/<ts>/\`."
    echo
    echo "Shots 03 and 04 narrow the page inside a full-screen window with the spike harness's F8 (the debug-only \`spike_viewport\` hook), because iPadOS windowed mode can be neither entered nor resized unattended: the dark band to the right of the page is the window's background, not the app."
    echo
    echo "The SPIKE badge at the bottom right of every shot of the app is the debug harness's panel, folded. The bar at the bottom of 02, 03, 04, 06 and 08 (keyboard, B I U, arrows, dictation) is iPadOS's shortcuts bar over a focused editor, which Phase 3 hides."
    echo
    for s in "${SHOTS[@]}"; do
      case "$s" in
        01-launch) echo "- \`01-launch.png\` — the app at launch, full screen: the outline, the TopBar 14 px in from the left (no traffic lights; the window controls measured at 0 in full screen), no focus pane yet." ;;
        02-sidebar) echo "- \`02-sidebar.png\` — two rows pinned with ⌘⇧F and the focus pane opened with ⌥⇧F: the sidebar, 280 wide, the outline beside it, the caret still in its row." ;;
        03-top-699) echo "- \`03-top-699.png\` — the page narrowed to 699 px: one under the threshold, so the pane is the top strip under the TopBar." ;;
        04-top-600) echo "- \`04-top-600.png\` — the page at 600 px: still the strip." ;;
        05-templates-menu) echo "- \`05-templates-menu.png\` — the TopBar's Templates menu, in-app (following the SPARC Design System's Row Actions Menu): the templates, a divider, New Template…, pinned to the button's right edge." ;;
        06-template-new) echo "- \`06-template-new.png\` — New Template… opened the template sheet." ;;
        07-ask-delete-template) echo "- \`07-ask-delete-template.png\` — a template's Delete… asks with the SPARC Design System's Hold To Confirm Button: nothing undoes a template delete." ;;
        08-row-menu) echo "- \`08-row-menu.png\` — a row's ⋯ menu, in-app: Zoom In, Copy, a divider, Delete in amber (⌘Z undoes it)." ;;
        09-ask-delete-node) echo "- \`09-ask-delete-node.png\` — ⋯ ▸ Delete on the first root (the demo's 275 below it, and the prompt S7 added) asks in-app; its delete button is amber, because ⌘Z undoes it." ;;
        10-settings) echo "- \`10-settings.png\` — Settings on mobile: UI Style (Highlight color, Indent guides) and Sync only." ;;
        11-home-icon) echo "- \`11-home-icon.png\` — the bottom of the home screen after ⌘H, cropped to the dock: PromptFlow's icon among the recent apps (the check itself compares the built app's icon files with \`src-tauri/icons/ios\`)." ;;
      esac
    done
  } >"$out/README.md"
  ok "$(ls "$out"/*.png | wc -l | tr -d ' ') shots ($(du -sh "$out" | cut -f1)) and README.md in docs/mobile/phase2/"
}

# The body runs in THIS shell (not a pipeline's subshell), so the EXIT trap sees what it set
# up — the log streams' pids, the app's data directory.
exec > >(tee "$BASE/transcript.log") 2>&1
exec 3>&1
body
