#!/bin/bash
# The Phase 3 check, UNATTENDED: keyboard, typing and caret parity in the iPad SIMULATOR
# (design-p3 §13) — on a throwaway demo-seeded store that is never paired (no network at all).
# Never Ryan's store, keychain, hub or devices.
#
#   PF_SIM_APP=<a DEBUG simulator .app built from a worktree at the commit under test> \
#     scripts/sim-phase3-check.sh
#
#   PF_SIM_UDID   the simulator (default 90246A0F-7BF0-4713-A9A5-B542E2FFD926, the iPad Pro
#                 13-inch (M5), iOS 26.5); a physical device's id is refused
#   PF_SIM_SHA    the commit the app was built from (recorded in the summary)
#   PF_P3_STEPS   a MUTATION run's shortcut: only these steps after launch (comma list of
#                 first-focus, menu, keys, effects, shots; default all). A gating group whose step
#                 did not run is `not run`, which fails the check, and a run whose steps are not
#                 the default is at best INCONCLUSIVE ("a partial run"), so such a run is never green.
#   PF_P3_SELFTEST  the check's own logic, with no simulator, app or repo file touched (each goes
#                 through the same `finish`, EXIT trap and transcript as a real run's):
#                 <verdict>[:<secs>] (pass, FAIL, INCONCLUSIVE, or `fail` — a step's own fail): that
#                   verdict, after <secs> seconds;
#                 summary:<dir> — the REAL summary over synthetic evidence in <dir> (groups.txt,
#                   passes.txt, keys.json, parity/report*.json; optional `gating` and `steps` files,
#                   else every group gates and the default steps ran), and its verdict;
#                 abort:<n> — a step that exits <n> under `set -e`, as a crashed tool would.
#                 src/spike/phase3Check.test.ts pins 0 / 1 / 2 with it, the summary's mapping, and
#                 that a save to this file during a run changes nothing.
#
# The groups (docs/mobile/ipad-parity.expect.json's `gating` names those that fail the check at
# this commit; every other group is run, judged and printed `(record)`):
#   launch       the spike session, an F10 dump with ≥ 10 rows, F9 — nothing focuses an editable —
#                and the `[pf-input] installed:` line, every field read back from the runtime
#   assistant    first (scripts/sim-parity-pass.py --first-focus): the FIRST editable focus since
#                launch, when WebKit writes its groups into the input assistant item; and late
#   menu         the built main menu's key dump: PromptFlow's twelve View key commands (ten shown,
#                ⌘⇧[ / ⌘⇧] hidden), once each, and no
#                other key command on a matrix signature but cut: / copy: / paste: / selectAll:
#   keys:editor, keys:blurred, keys:sheet   scripts/sim-shortcut-pass.py --expect: every press
#                after its context hook (⇧F12 / ⇧F11 / F7), judged against the desktop page's truth
#   actions, format, history, typing, deletes, moves, clipboard, caret   scripts/sim-parity-pass.py
# then informational shots (the hold-⌘ list, an edited row, a shake) and $EV/summary.txt.
#
# Exit: 0 every gating group passed; 1 a gating group FAILED or did not run (`not run` — a
# PF_P3_STEPS run that leaves out a gating step), or the harness aborted (any other status a step
# exits with is mapped to 1 and said so); 2 INCONCLUSIVE, not green — the harness could not trust
# its own context or pointer and nothing gating failed, or a partial run whose gating steps all ran
# (it leaves out only `shots`); re-run, never counted. A refusal (a rail) is 2 too, and says so.
# 143 when it is stopped by a signal.
# Never 127: see the last line. Each pass's own exit code counts (R11): a pass that crashed, was
# refused or did not run leaves its groups FAIL / INCONCLUSIVE / `not run`, never green — and
# `assistant`, which two passes judge, needs both. Evidence: target/sim-phase3-check/<ts>/ —
# summary.txt, judgement.txt (every group's failures, gating or not), keys.json, parity/,
# app-log.txt (the [pf-shell] and [pf-input] lines), app-log-all.txt (everything the app
# logged), spike.jsonl, the shots. A FAILED line and the evidence path go to the transcript on
# fd 3, whatever was redirected when they happened.
#
# Rails (as scripts/sim-shell-check.sh, verbatim in spirit): refuses any *ALLOW_REMOTE_SYNC in the
# environment (judged on grep's own status over the variables' NAMES); unsets every inherited
# SIMCTL_CHILD_*; refuses a physical device's id; refuses while Simulator.app runs — at the start
# and before every pasteboard read or write (the two passes carry the same rails themselves); never opens
# Simulator.app; refuses an app that is not the mobile bundle, and a release build (the debug-only
# `[pf-shell] main menu configured` line must appear); on exit, a failure too, it releases any
# latched modifier, terminates and uninstalls the app and removes its scratch directory. Only a
# body that ran to its end can exit 0. Helpers copied from sim-shell-check.sh; a shared
# scripts/sim-common.sh is later cleanup.
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BUNDLE=com.ryandiv.promptflow-mobile
U="${PF_SIM_UDID:-90246A0F-7BF0-4713-A9A5-B542E2FFD926}"
SHA="${PF_SIM_SHA:-unknown}"
EXPECT="$REPO/docs/mobile/ipad-parity.expect.json"
DESKTOP="$REPO/docs/mobile/ipad-parity.desktop.json"
SELFTEST="${PF_P3_SELFTEST:-}"

die() { printf 'sim-phase3-check: refused: %s\n' "$*" >&2; exit 2; }

# ---- rails (judged before anything starts) ---------------------------------------------
if grep -q 'ALLOW_REMOTE_SYNC$' < <(compgen -e); then die "an ALLOW_REMOTE_SYNC variable is set — this check reaches no hub at all"; fi
for v in $(env | sed -n 's/^\(SIMCTL_CHILD_[A-Za-z0-9_]*\)=.*/\1/p'); do unset "$v"; done
if [ -n "$SELFTEST" ]; then
  # The self-test touches no simulator, no app and no repo file, so it needs none of the rails below.
  [[ "$SELFTEST" =~ ^((pass|FAIL|INCONCLUSIVE|fail)(:[0-9]+)?|summary:/.+|abort:[0-9]+)$ ]] || die "PF_P3_SELFTEST is pass, FAIL, INCONCLUSIVE or fail (with an optional :<seconds>), summary:<absolute dir> or abort:<n>"
  if [[ "$SELFTEST" == summary:* ]]; then [ -d "${SELFTEST#summary:}" ] || die "PF_P3_SELFTEST=summary: names no directory"; fi
else
  APP="${PF_SIM_APP:-}"
  [ -n "$APP" ] || die "set PF_SIM_APP to a debug simulator build of the commit under test"
  case "$U" in 4ACFB26F*|4CE17E70*|00008*) die "that is a physical device — the check runs only in a simulator" ;; esac
  xcrun simctl list devices | grep -q "($U)" || die "no simulator $U"
  if pgrep -x Simulator >/dev/null; then die "Simulator.app is running — quit it first (its pasteboard sync would mix this Mac's clipboard into the check)"; fi
  for t in jq swiftc python3; do command -v "$t" >/dev/null || die "this needs $t"; done
  [ -d "$APP" ] || die "no app at $APP"
  [ "$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$APP/Info.plist")" = "$BUNDLE" ] || die "$APP is not $BUNDLE"
  [ -f "$EXPECT" ] && [ -f "$DESKTOP" ] || die "the expect and desktop files are missing under docs/mobile/"
fi

TS=$(date +%Y%m%d-%H%M%S)
LEAF="pf3-$TS.sqlite"
[[ "$LEAF" =~ ^[A-Za-z0-9._-]+$ ]] || die "store leaf name"
BASE=$(mktemp -d "${TMPDIR:-/tmp}/pf-phase3-check.XXXXXX")
BASE=$(cd "$BASE" && pwd -P)
EV="$REPO/target/sim-phase3-check/$TS"
[ -z "$SELFTEST" ] || EV="$BASE/ev"
mkdir -p "$EV" "$EV/parity"
SIMKEYS="$BASE/pf-simkeys"
H="$BASE/h.py"
GROUPS_TXT="$EV/groups.txt"
: >"$GROUPS_TXT"
GATING=""
[ -n "$SELFTEST" ] || GATING=$(jq -r '.gating | join(",")' "$EXPECT")
DEFAULT_STEPS=first-focus,menu,keys,effects,shots
STEPS="${PF_P3_STEPS:-$DEFAULT_STEPS}"
[[ "$STEPS" =~ ^[a-z,-]+$ ]] || die "PF_P3_STEPS names steps (first-focus, menu, keys, effects, shots)"
step_on() { [[ ",$STEPS," == *",$1,"* ]]; }
LOGPID=""
LOGPID2=""
INSTALLED=""
PASSED=""
RESULT=1
exec 3>&2

cleanup() {
  local code=$?
  set +e
  [ "$code" = 0 ] && [ -z "${PASSED:-}" ] && code=1
  [ "$code" = 0 ] && code=$RESULT
  # Only `finish` gives 0 or 2 and only a step's `fail` 1; any other status is a step that aborted
  # under `set -e` (simctl's 149, a tool's own 2, a SIGTRAP's 133…) — never read as INCONCLUSIVE.
  if [ -z "${PASSED:-}" ] && [ "$code" != 1 ] && [ -z "${STOPPED:-}" ]; then
    echo "FAILED: the harness aborted (exit $code)" >&3
    code=1
  fi
  # A key latched down (a held ⌘, a press cut off mid-step) would act on everything after.
  [ -x "$SIMKEYS" ] && "$SIMKEYS" "$U" keyup:cmd keyup:shift keyup:alt keyup:ctrl >/dev/null 2>&1
  [ -n "$INSTALLED" ] && xcrun simctl terminate "$U" "$BUNDLE" >/dev/null 2>&1
  [ -n "${DATA:-}" ] && [ -f "$DATA/spike.jsonl" ] && cp "$DATA/spike.jsonl" "$EV/spike.jsonl" 2>/dev/null
  [ -n "$LOGPID" ] && kill "$LOGPID" 2>/dev/null
  [ -n "$LOGPID2" ] && kill "$LOGPID2" 2>/dev/null
  [ -n "$INSTALLED" ] && xcrun simctl uninstall "$U" "$BUNDLE" >/dev/null 2>&1
  echo "evidence: $EV" >&3
  sleep 0.5
  [ -f "$BASE/transcript.log" ] && cp "$BASE/transcript.log" "$EV/transcript.log"
  rm -rf "${BASE:?}"
  exit "$code"
}
trap cleanup EXIT
# A stopped run cleans up too: a signal ends the shell through `exit`, which runs the trap.
trap 'STOPPED=1; exit 143' TERM INT HUP

cat >"$H" <<'PY'
import json, re, sys
cmd = sys.argv[1]

def nl_lines(text):
    """Lines split on "\n" ONLY. str.splitlines() also breaks at U+2028 / U+2029 (and \x1c-\x1e, \x85),
    which JSON.stringify leaves raw inside a spike.jsonl record, so a record holding one was cut
    into two unparsable halves and silently dropped."""
    ls = text.split("\n")
    if ls and ls[-1] == "":
        ls.pop()
    return ls


def records(path, since=0):
    try:
        with open(path, encoding="utf-8", errors="replace") as f:
            ls = nl_lines(f.read())[since:]
    except FileNotFoundError:
        return []
    out = []
    for l in ls:
        try:
            out.append(json.loads(l))
        except ValueError:
            pass
    return out

def matrix_sigs(repo):
    src = open(f"{repo}/src/spike/matrix.ts", encoding="utf-8").read()
    rows = re.findall(r'code: "([^"]+)", meta: (true|false), ctrl: (true|false), alt: (true|false), shift: (true|false)', src)
    return {("⌘" if m == "true" else "") + ("⌃" if c == "true" else "") + ("⌥" if a == "true" else "") + ("⇧" if s == "true" else "") + code for code, m, c, a, s in rows}

# A UIKeyCommand's input and flags as the page's signature (Command 1<<20, Shift 1<<17,
# Alternate 1<<19, Control 1<<18; the input → code map below).
SPECIAL = {"UIKeyInputUpArrow": "ArrowUp", "UIKeyInputDownArrow": "ArrowDown", "UIKeyInputLeftArrow": "ArrowLeft",
           "UIKeyInputRightArrow": "ArrowRight", "UIKeyInputEscape": "Escape", "UIKeyInputDelete": "Delete",
           "UIKeyInputPageUp": "PageUp", "UIKeyInputPageDown": "PageDown", "UIKeyInputHome": "Home", "UIKeyInputEnd": "End",
           "\r": "Enter", "\n": "Enter", "\t": "Tab", "\b": "Backspace", "\x7f": "Backspace", " ": "Space"}
PUNCT = {"=": "Equal", "-": "Minus", "[": "BracketLeft", "]": "BracketRight", "'": "Quote", "`": "Backquote", ",": "Comma",
         ".": "Period", "/": "Slash", ";": "Semicolon", "\\": "Backslash", "+": "Equal"}
def code_of(inp):
    if inp in SPECIAL: return SPECIAL[inp]
    if len(inp) == 1:
        if inp.isalpha(): return "Key" + inp.upper()
        if inp.isdigit(): return "Digit" + inp
        if inp in PUNCT: return PUNCT[inp]
    return "?" + inp
def sig_of(inp, flags):
    return ("⌘" if flags & (1 << 20) else "") + ("⌃" if flags & (1 << 18) else "") + ("⌥" if flags & (1 << 19) else "") + ("⇧" if flags & (1 << 17) else "") + code_of(inp)

# PromptFlow's View commands (design-p3 §3.2): (input, flags) once each, as `native_keys::MENU` —
# the ten shown and Back's and Forward's hidden aliases, ⌘⇧[ / ⌘⇧] (R10).
VIEW = [("=", 1 << 20), ("-", 1 << 20), ("0", 1 << 20), ("[", 1 << 20), ("]", 1 << 20),
        ("[", (1 << 20) | (1 << 17)), ("]", (1 << 20) | (1 << 17)), ("e", 1 << 20), ("d", 1 << 20),
        ("e", (1 << 20) | (1 << 17)), ("d", (1 << 20) | (1 << 17)), ("f", (1 << 19) | (1 << 17))]
EDIT_ACTIONS = {"cut:", "copy:", "paste:", "selectAll:"}
# The default steps, and which groups each Python pass judges (R11).
DEFAULT_STEPS = "first-focus,menu,keys,effects,shots"
FEEDS = {"first-focus": ["assistant"], "keys": ["keys:editor", "keys:blurred", "keys:sheet"],
         "effects": ["actions", "format", "history", "typing", "deletes", "moves", "clipboard", "caret", "assistant"]}

if cmd == "count":                         # count PATH
    try:
        print(len(nl_lines(open(sys.argv[2], errors="replace").read())))
    except FileNotFoundError:
        print(0)
elif cmd == "first-since":                 # first-since PATH N TYPE
    for r in records(sys.argv[2], int(sys.argv[3])):
        if r.get("type") == sys.argv[4]:
            print(json.dumps(r)); sys.exit(0)
    sys.exit(1)
elif cmd == "last-since":                  # last-since PATH N TYPE
    rs = [r for r in records(sys.argv[2], int(sys.argv[3])) if r.get("type") == sys.argv[4]]
    if not rs: sys.exit(1)
    print(json.dumps(rs[-1]))
elif cmd == "installed":                   # installed APPLOG REQUIRED… → the judged install line
    line = None
    for l in nl_lines(open(sys.argv[2], errors="replace").read()):
        m = re.search(r"\[pf-input\] installed: (.*)$", l)
        if m: line = m.group(1)
    need = sys.argv[3:]
    if line is None:
        print("FAIL no `[pf-input] installed:` line"); sys.exit(0)
    fields = dict(f.split("=", 1) for f in line.split() if "=" in f)
    bad = []
    if "=PRESENT(" in line: bad.append("a selector was already on the class (=PRESENT)")
    for n in need:
        k, v = n.split("=", 1)
        got = fields.get(k)
        if v.endswith("*"):
            if not (got or "").startswith(v[:-1]): bad.append(f"{k}={got} (want {v})")
        elif v == "!REFUSED":
            if got is None or got.startswith("REFUSED"): bad.append(f"{k}={got}")
        elif got != v: bad.append(f"{k}={got} (want {v})")
    print(("FAIL " + "; ".join(bad)) if bad else "pass", "|", line)
elif cmd == "menu":                        # menu APPLOG REPO NOTSENT_JSON → the judged key dump
    log = nl_lines(open(sys.argv[2], errors="replace").read())
    repo, not_sent = sys.argv[3], set(json.loads(sys.argv[4]))
    built = [i for i, l in enumerate(log) if "[pf-shell] main menu built:" in l]
    if not built:
        print("FAIL the main menu was never BUILT"); sys.exit(0)
    # The last COMPLETE block: a built line, its key lines, its count line.
    block = None
    for b in reversed(built):
        keys, count = [], None
        for l in log[b + 1:]:
            if "[pf-shell] main menu built:" in l: break
            m = re.search(r"\[pf-shell\] menu key: (\S+) (\S+) (\d+) ?(.*)$", l)
            if m: keys.append(m.groups())
            m = re.search(r"\[pf-shell\] menu keys: (\d+)", l)
            if m: count = int(m.group(1)); break
        if count is not None:
            block = (log[b], keys, count); break
    if not block:
        print("FAIL no complete key dump (a built line, its key lines and the count line)"); sys.exit(0)
    built_line, keys, count = block
    bad = []
    if "view commands inserted" not in built_line or f"({len(VIEW)})" not in built_line:
        bad.append("the built line installs no View commands: " + built_line.split("[pf-shell] ", 1)[-1])
    if len(keys) != count:
        bad.append(f"{len(keys)} key lines for a count of {count} (a cut log line?)")
    decoded = []
    for action, hexs, flags, title in keys:
        inp = "" if hexs == "-" else "".join(chr(int(h, 16)) for h in hexs.split("+"))
        decoded.append((action, inp, int(flags), title))
    for inp, fl in VIEW:
        n = sum(1 for a, i, f, _ in decoded if a == "pfNativeCommand:" and i == inp and f == fl)
        if n != 1: bad.append(f"the View command {sig_of(inp, fl)} is there {n}×")
    sigs = matrix_sigs(repo)
    for a, i, f, t in decoded:
        s = sig_of(i, f)
        if a == "pfNativeCommand:" or s not in sigs or a in EDIT_ACTIONS or s in not_sent: continue
        bad.append(f"{a} on {s} ({t}) collides with the page's shortcut")
    print(("FAIL " + "; ".join(bad)) if bad else "pass", "|", f"{count} key commands: " + ", ".join(f"{a}{sig_of(i, f)}" for a, i, f, _ in decoded))
elif cmd == "summary":                     # summary EV GATING DESKTOP STEPS → summary.txt, judgement.txt; prints the verdict
    ev, gating = sys.argv[2], [g for g in sys.argv[3].split(",") if g]
    steps = sys.argv[5] if len(sys.argv) > 5 else DEFAULT_STEPS
    order = ["launch", "assistant", "menu", "keys:editor", "keys:blurred", "keys:sheet", "actions", "format", "history", "typing", "deletes", "moves", "clipboard", "caret"]
    st, why = {}, {}
    try:
        lines = open(f"{ev}/groups.txt", encoding="utf-8").read().splitlines()
    except OSError:
        lines = []
    for l in lines:
        g, s, w = (l.split("\t") + ["", ""])[:3]
        st[g], why[g] = s, w
    def load(p):
        try: return json.load(open(p, encoding="utf-8"))
        except (OSError, ValueError): return None
    keys = load(f"{ev}/keys.json")
    par = load(f"{ev}/parity/report.json")
    ff = load(f"{ev}/parity/report-first-focus.json")
    judgement = []
    # FAIL and `not run` both fail the check; a FAIL already there is kept.
    rank = {"FAIL": 3, "not run": 3, "INCONCLUSIVE": 2, "pass": 1, None: 0}
    def merge(g, s):
        if rank.get(s, 0) > rank.get(st.get(g), 0): st[g] = s
    for rep in [r for r in (keys, ff, par) if r]:
        for g, v in rep.get("groups", {}).items():
            merge(g, v["status"])
            if v.get("failed"): judgement.append(f"{g}: FAIL {json.dumps(v['failed'], ensure_ascii=False)}")
            if v.get("inconclusive"): judgement.append(f"{g}: INCONCLUSIVE {json.dumps(v['inconclusive'], ensure_ascii=False)}")
    for g in ("launch", "menu"):
        if st.get(g) in ("FAIL", "INCONCLUSIVE"): judgement.append(f"{g}: {st[g]} {why.get(g, '')}")
    # R11 — each pass's own exit code counts, and every pass that feeds a group must have judged it
    # (`assistant` is judged by the first-focus pass AND late by the effects pass; the first-focus
    # read is the one that catches M3.17b). passes.txt: `<pass>\t<exit code | skipped>` per pass.
    passes = {}
    try:
        for l in open(f"{ev}/passes.txt", encoding="utf-8").read().splitlines():
            n, rc = (l.split("\t") + [""])[:2]
            passes[n] = int(rc) if rc.lstrip("-").isdigit() else rc
    except OSError:
        pass
    reports = {"first-focus": ff, "keys": keys, "effects": par}
    for name, feeds in FEEDS.items():
        rc, rg = passes.get(name), ((reports[name] or {}).get("groups") or {})
        ran = isinstance(rc, int)
        for g in feeds:
            if g not in rg:
                s = "INCONCLUSIVE" if rc == 2 else "not run"
                merge(g, s)
                judgement.append(f"{g}: {s} — the {name} pass {f'exited {rc} and' if ran else 'did not run, and'} judged nothing for it")
        if ran and rc != 0:
            mine = [rg[g]["status"] for g in feeds if g in rg and g in gating]
            if not ((rc == 1 and "FAIL" in mine) or (rc == 2 and "INCONCLUSIVE" in mine and "FAIL" not in mine)):
                s = "INCONCLUSIVE" if rc == 2 else "FAIL"
                for g in feeds: merge(g, s)
                judgement.append(f"the {name} pass exited {rc}, which its report does not explain: {', '.join(feeds)} {s}")
    out = []
    for g in order:
        s = st.get(g, "not run")
        tag = s if g in gating else ("record" if s == "pass" else f"record ({s})")
        out.append(f"{g:14} {tag}")
    if keys:
        routes = {}
        for ctx, presses in keys.get("contexts", {}).items():
            for k, p in presses.items():
                if p.get("via"): routes.setdefault(f"{ctx}:{p['via']}", []).append(k)
        out.append("routes: " + json.dumps({k: len(v) for k, v in sorted(routes.items())}, ensure_ascii=False))
        out.append("routes (menu, action, undo): " + json.dumps({k: v for k, v in sorted(routes.items()) if not k.endswith(":native")}, ensure_ascii=False))
        # The iOS key of every row whose desktop truth is uncompared (Playwright's key is not the
        # matrix row's): what the Mac key probe has to measure on the Mac (§13.3).
        try:
            truth = json.load(open(sys.argv[4], encoding="utf-8"))["contexts"]
        except (OSError, ValueError, IndexError):
            truth = {}
        unc = {}
        for ctx, m in truth.items():
            for k, v in m.items():
                if not v.get("compared") and not v.get("devOnly"):
                    p = keys.get("contexts", {}).get(ctx, {}).get(k) or {}
                    unc[f"{ctx}:{k}"] = {"ios": p.get("key"), "playwright": v.get("pwKey")}
        out.append("uncompared (iOS key vs Playwright's): " + json.dumps(unc, ensure_ascii=False))
    out.append("install: " + why.get("launch", ""))
    if ff:
        a = [s for s in ff.get("steps", []) if s.get("group") == "assistant"]
        out.append("first-focus assistant: " + json.dumps(a[0] if a else None, ensure_ascii=False)[:400])
    open(f"{ev}/summary.txt", "w", encoding="utf-8").write("\n".join(out) + "\n")
    gate = [st.get(g, "not run") for g in gating]
    verdict = "FAIL" if any(s in ("FAIL", "not run") for s in gate) else ("INCONCLUSIVE" if "INCONCLUSIVE" in gate else "pass")
    if verdict == "pass" and steps != DEFAULT_STEPS:
        verdict = "INCONCLUSIVE"
        judgement.append(f"a partial run (PF_P3_STEPS={steps}) is never green")
    open(f"{ev}/summary.txt", "a", encoding="utf-8").write(f"verdict: {verdict}\n")
    open(f"{ev}/judgement.txt", "w", encoding="utf-8").write("\n".join(judgement) + "\n")
    print(verdict)
PY

say() { echo "$*"; }
ok() { echo "  ok: $*"; }
fail() { echo "FAILED: $*" >&3; exit 1; }
note() { echo "$*" >>"$EV/evidence.txt"; echo "  note: $*"; }
sk() { "$SIMKEYS" "$U" "$@"; }
jl() { echo "$DATA/spike.jsonl"; }
jl_count() { python3 "$H" count "$(jl)"; }
container() {
  C=$(xcrun simctl get_app_container "$U" "$BUNDLE" data)
  DATA="$C/Library/Application Support/$BUNDLE"
}
# pass_rc PASS CODE — a Python pass's exit code (or `skipped`), which the summary judges (R11).
pass_rc() { printf '%s\t%s\n' "$1" "$2" >>"$EV/passes.txt"; }
# group NAME STATUS WHY — one group's result, gating or record.
group() { printf '%s\t%s\t%s\n' "$1" "$2" "$3" >>"$GROUPS_TXT"; echo "  $1: $2$([[ ",$GATING," == *",$1,"* ]] || echo ' (record)') ${3:+— $3}"; }
until_ok() {
  local secs=$1 label=$2; shift 2
  local end=$(( $(date +%s) + secs ))
  while true; do
    if eval "$*" >/dev/null 2>&1; then return 0; fi
    [ "$(date +%s)" -ge "$end" ] && fail "$label (not within ${secs} s)"
    sleep 0.5
  done
}
dump() {
  local n i; n=$(jl_count)
  for i in $(seq 0 99); do
    [ $((i % 8)) = 0 ] && sk f10 >/dev/null
    sleep 0.25
    if python3 "$H" last-since "$(jl)" "$n" dom >"$BASE/dom.json" 2>/dev/null; then return 0; fi
  done
  fail "the page answered no F10 dump"
}

body() {
  local name runtime
  name=$(xcrun simctl list devices | sed -n "s/^ *\(.*\) ($U) .*/\1/p" | head -1)
  runtime=$(xcrun simctl list devices | awk -v u="($U)" '/^-- /{rt=$0} index($0,u){print rt; exit}' | sed 's/^-- \(.*\) --$/\1/')
  say "Phase 3 check — app $(basename "$APP") built from $SHA, simulator $U ($name, $runtime), store leaf $LEAF; gating: ${GATING:-none}; steps: launch,$STEPS"
  echo "app $APP, built from $SHA; simulator $U ($name, $runtime); store $LEAF; gating ${GATING:-none}; steps launch,$STEPS; $(date)" >"$EV/evidence.txt"
  say "--- build the driver"
  swiftc -O "$REPO/scripts/simkeys.swift" -o "$SIMKEYS" 2>&1 | grep -v warning || true
  [ -x "$SIMKEYS" ] || fail "simkeys did not build"
  export SIMKEYS

  say "--- 1. launch"
  xcrun simctl bootstatus "$U" -b >/dev/null
  xcrun simctl terminate "$U" "$BUNDLE" >/dev/null 2>&1 || true
  xcrun simctl uninstall "$U" "$BUNDLE" >/dev/null 2>&1 || true
  xcrun simctl install "$U" "$APP"
  INSTALLED=1
  container
  : >"$EV/app-log.txt"
  : >"$EV/app-log-all.txt"
  xcrun simctl spawn "$U" log stream --style compact \
    --predicate 'process == "PromptFlow" AND (eventMessage CONTAINS "[pf-shell" OR eventMessage CONTAINS "[pf-input")' >>"$EV/app-log.txt" 2>/dev/null &
  LOGPID=$!
  xcrun simctl spawn "$U" log stream --style compact --predicate 'process == "PromptFlow"' >>"$EV/app-log-all.txt" 2>/dev/null &
  LOGPID2=$!
  sleep 2
  SIMCTL_CHILD_PROMPTFLOW_STORE="$LEAF" SIMCTL_CHILD_PROMPTFLOW_DEMO_SEED=1 SIMCTL_CHILD_PROMPTFLOW_SPIKE=1 \
    xcrun simctl launch --terminate-running-process "$U" "$BUNDLE" >/dev/null
  until_ok 60 "the spike harness logs its session" "python3 '$H' first-since '$(jl)' 0 session"
  until_ok 30 "a DEBUG build: the [pf-shell] main menu configured line" "grep -q '\[pf-shell\] main menu configured' '$EV/app-log.txt'"
  local n; n=$(jl_count)
  dump
  local i
  for i in $(seq 1 40); do
    [ "$(jq '.rows | length' "$BASE/dom.json")" -gt 10 ] && break
    sleep 0.5; dump
  done
  [ "$(jq '.rows | length' "$BASE/dom.json")" -gt 10 ] || fail "launch: the outline never showed (a demo-seeded store)"
  sk f9 >/dev/null
  sleep 1
  # Which fields the install line must show: its own, and those of every gating group (all of
  # them while launch is record-only, so the baseline judges everything).
  local need=("class=!REFUSED")
  if [[ ",$GATING," != *",launch,"* ]] || [[ ",$GATING," == *",actions,"* ]]; then need+=("belt=6/6" "command=ok"); fi
  # The pinch's recognizer is launch's own field from C4 on (design-p3 §13.2).
  need+=("pinch=ok")
  if [[ ",$GATING," != *",launch,"* ]] || [[ ",$GATING," == *",history,"* ]]; then need+=("undo=ok" "internal=capped(WKNSUndoManager)" "shake=off"); fi
  if [[ ",$GATING," != *",launch,"* ]] || [[ ",$GATING," == *",assistant,"* ]]; then need+=("assistant=ok(PFEmptyAssistantItem_*"); fi
  sleep 1
  local inst; inst=$(python3 "$H" installed "$EV/app-log.txt" "${need[@]}")
  group launch "$(printf '%s' "$inst" | cut -d' ' -f1)" "$(printf '%s' "$inst" | sed 's/^[A-Za-z]* *//')"

  local rc=0
  if step_on first-focus; then
    say "--- 2. first focus (the input assistant item, at the first editable focus since launch)"
    PF_P3_APP_LOG="$EV/app-log.txt" python3 -u "$REPO/scripts/sim-parity-pass.py" "$U" --first-focus --out "$EV/parity" --groups "$GATING" || rc=$?
    note "first focus: exit $rc"
    pass_rc first-focus "$rc"
  else
    pass_rc first-focus skipped
  fi

  if step_on menu; then
    say "--- 3. menu (the built main menu's key commands)"
    sk shift+f11 sleep:800 keydown:cmd sleep:1500 keyup:cmd sleep:300 cmd+k sleep:300 escape sleep:300 >/dev/null
    local menu=""
    for i in $(seq 1 20); do
      menu=$(python3 "$H" menu "$EV/app-log.txt" "$REPO" "$(jq -c .notSent "$EXPECT")")
      case "$menu" in "FAIL the main menu was never BUILT"*|"FAIL no complete key dump"*) sleep 0.5 ;; *) break ;; esac
    done
    group menu "$(printf '%s' "$menu" | cut -d' ' -f1)" "$(printf '%s' "$menu" | sed 's/^[A-Za-z]* *//')"
  fi

  if step_on keys; then
    say "--- 4. keys (every press after its context hook)"
    rc=0
    python3 -u "$REPO/scripts/sim-shortcut-pass.py" "$U" --expect "$EXPECT" --desktop "$DESKTOP" --groups "$GATING" --out "$EV/keys.json" >"$EV/keys.txt" 2>&1 || rc=$?
    grep -E '^keys:|INCONCLUSIVE' "$EV/keys.txt" || true
    note "keys: exit $rc"
    pass_rc keys "$rc"
  else
    pass_rc keys skipped
  fi

  if step_on effects; then
    say "--- 5–6. the effects (actions, format, history, typing, deletes, moves, clipboard, caret, assistant)"
    rc=0
    PF_P3_APP_LOG="$EV/app-log.txt" python3 -u "$REPO/scripts/sim-parity-pass.py" "$U" --out "$EV/parity" --groups "$GATING" >"$EV/parity.txt" 2>&1 || rc=$?
    grep -E '^[a-z:]+: (pass|FAIL|INCONCLUSIVE)' "$EV/parity.txt" || true
    note "effects: exit $rc"
    pass_rc effects "$rc"
  else
    pass_rc effects skipped
  fi

  if step_on shots; then
    say "--- 7. informational shots"
    sk shift+f11 sleep:600 >/dev/null
    sk keydown:cmd sleep:1500 >/dev/null
    xcrun simctl io "$U" screenshot "$EV/hold-cmd.png" >/dev/null 2>&1 || true
    sk keyup:cmd >/dev/null
    sk shift+f12 sleep:1200 >/dev/null
    xcrun simctl io "$U" screenshot "$EV/editing.png" >/dev/null 2>&1 || true
    xcrun simctl spawn "$U" notifyutil -p com.apple.UIKit.SimulatorShake >/dev/null 2>&1 || true
    sleep 1
    xcrun simctl io "$U" screenshot "$EV/shake.png" >/dev/null 2>&1 || true
  fi

  say "--- 8. summary"
  local verdict; verdict=$(python3 "$H" summary "$EV" "$GATING" "$DESKTOP" "$STEPS")
  cat "$EV/summary.txt"
  if [ -s "$EV/judgement.txt" ]; then say "judgement (every group, gating or not):"; cat "$EV/judgement.txt"; fi
  finish "$verdict"
}

# The verdict → the exit code the EXIT trap takes (0 / 1 / 2). Only a body that reached it can
# exit 0; a refusal or a step's `fail` never does.
finish() {
  case "$1" in
    pass) RESULT=0; say "PHASE 3 CHECK PASSED (gating: ${GATING:-none})" ;;
    INCONCLUSIVE) RESULT=2; echo "INCONCLUSIVE, not green — re-run" >&3 ;;
    *) RESULT=1; echo "FAILED: a gating group failed (see $EV/summary.txt)" >&3 ;;
  esac
  PASSED=1
}

# PF_P3_SELFTEST's body: no simulator and no app — a verdict straight into `finish` (or a step's
# own `fail`) after the seconds it names; the REAL summary over a directory of synthetic evidence
# (`summary:<dir>`; its `gating` / `steps` files, else every group and the default steps); or a step
# that aborts with a status of its own under `set -e` (`abort:<n>`).
selftest() {
  local v="${SELFTEST%%:*}"
  case "$v" in
    summary)
      local dir="${SELFTEST#summary:}" gating steps
      gating=launch,assistant,menu,keys:editor,keys:blurred,keys:sheet,actions,format,history,typing,deletes,moves,clipboard,caret
      [ -f "$dir/gating" ] && gating=$(cat "$dir/gating")
      steps=$DEFAULT_STEPS
      [ -f "$dir/steps" ] && steps=$(cat "$dir/steps")
      GATING=$gating
      local verdict; verdict=$(python3 "$H" summary "$dir" "$gating" /dev/null "$steps")
      [ -s "$dir/judgement.txt" ] && cat "$dir/judgement.txt"
      finish "$verdict" ;;
    abort) (exit "${SELFTEST#abort:}") ;;
    *)
      [[ "$SELFTEST" == *:* ]] && sleep "${SELFTEST#*:}"
      if [ "$v" = fail ]; then fail "self-test: a step failed"; fi
      finish "$v" ;;
  esac
}

# The last command is ONE line — a brace group ending in `exit` — because bash reads a script AS
# IT RUNS IT. With `body` alone on the last line, a save to this file during a run (the check
# takes about eight minutes) had bash carry on reading at its old byte offset in the NEW text and
# run whatever stood there: C3a's first run (2026-11-26, the script edited meanwhile) printed
# "line 422: 1: command not found" and exited 127, not 2 — a 7-byte growth put the tail of
# `exec 3>&1` under the offset. A group is parsed whole before it runs, and its `exit` leaves
# nothing more to read. The body runs in THIS shell (not a pipeline's subshell), so the EXIT trap
# sees what it set up — the log streams' pids, the app's data directory, the verdict.
{ exec > >(tee "$BASE/transcript.log") 2>&1; exec 3>&1; if [ -n "$SELFTEST" ]; then selftest; else body; fi; exit; }
