#!/usr/bin/env python3
"""The Phase 3 EFFECTS pass in the iPad simulator, unattended (design-p3 §9.4): what typing,
deleting, UIKit's actions, undo and a click DO to the outline — where `sim-shortcut-pass.py`
judges which keys arrive and how.

Usage:  python3 scripts/sim-parity-pass.py <udid> --out <dir> [--groups <gating, comma list>] [--first-focus]

The app must be installed with the spike on and running, on a demo-seeded throwaway store, and
nothing in this launch may have pressed F3 or F4 before (each walks parityFixtures.json in file
order, and every `fixture` / `action` record names its id, so a desync fails loudly).
scripts/sim-phase3-check.sh launches it and runs this twice: `--first-focus` right after launch,
the full run later.

  --first-focus  ONLY the first-focus assistant read (group `assistant`, §6.3): ⇧F12 — the first
                 editable focus since launch, when WebKit builds its accessory view and writes its
                 groups into the input assistant item — then 600 ms, F10: `edit.vvh === edit.ih`,
                 `edit.native.assistant` moved onto PromptFlow's subclass with 0 leading and 0
                 trailing groups, AND the app log shows that write caught — a `[pf-input] assistant
                 write emptied <side> n=<k>` line with k ≥ 1 since the ⇧F12 (Revision 2's minor 1: so
                 the setters' removal, M3.17b, fails whether or not anything re-reads the item
                 through the getter afterwards).
  the full run   deletes / moves (each fixture: F4, its keys, F10, against `expect` — the DESKTOP
                 page's result); typing (§9.5: four gating rows, four informational); actions,
                 format, history (F3's steps through UIKit, F6's WebKit undo, after the store's 2 s
                 text coalescing has passed); caret (↑ / ↓ across rows; ↓ and ↑ with nothing focused
                 bringing back the caret Escape put away, a typed letter landing there; ⌘4, ⌘⇧E, ⌘Z of
                 a Return and ⌘O / ⌘[, a letter typed after each landing where the caret rule puts it; a MOUSE click
                 on a static row's character k — aimed and checked as the Phase 10 pointer pass aims —,
                 and an informational finger tap); assistant again, late; clipboard (⇧⌘C's markdown on the
                 simulator's pasteboard, then two rows copied with ⌘C and pasted with ⌘V as NODES);
                 and, informational, ⌘= held for 1.5 s (key repeat).

Every judged step starts from a state it checks: a fixture's `fixture` record (its id, the staged
text and caret, the editor focused), an action step's `action` record (its step, `sent`), the
history steps' coalescing gap measured on the page's own clock. A step whose harness state could
not be trusted — a context record missing or wrong, a pointer that will not settle, a coalescing
wait cut short — is INCONCLUSIVE, never a failed step.

Rails (copied from scripts/sim-pointer-pass.py, so a standalone run is as safe as one inside the
check; a shared module is later cleanup): a physical device's id is refused; Simulator.app is
refused at the start AND before every pasteboard read or write; the installed app must be the mobile
bundle; every inherited SIMCTL_CHILD_* is unset. Exit 0 every gating group passed, 1 a gating
group failed, 2 INCONCLUSIVE (and no gating group failed). A record-only group never changes the
exit code. Evidence: report.json in the out directory.
"""
import json, os, plistlib, re, statistics, subprocess, sys, time


def nl_lines(text):
    """Lines split on "\n" ONLY. str.splitlines() also breaks at U+2028 / U+2029 (and \x1c-\x1e, \x85),
    which JSON.stringify leaves raw inside a spike.jsonl record, so a record holding one was cut
    into two unparsable halves and silently dropped."""
    ls = text.split("\n")
    if ls and ls[-1] == "":
        ls.pop()
    return ls

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BUNDLE = "com.ryandiv.promptflow-mobile"

args = sys.argv[1:]
if not args:
    sys.exit("usage: sim-parity-pass.py <udid> --out <dir> [--groups G] [--first-focus]")
udid = args.pop(0)
opts = {"first-focus": False}
while args:
    a = args.pop(0)
    if a == "--first-focus":
        opts["first-focus"] = True
    elif a in ("--out", "--groups"):
        opts[a[2:]] = args.pop(0) if args else ""
    else:
        sys.exit(f"sim-parity-pass: unknown argument {a}")
out = opts.get("out") or os.path.join(ROOT, "target", "sim-parity", time.strftime("%Y%m%d-%H%M%S"))
gating = {g for g in (opts.get("groups") or "").split(",") if g}


def refuse(msg):
    print(f"sim-parity-pass: refused: {msg}", file=sys.stderr)
    sys.exit(2)


# ---- rails (copied from scripts/sim-pointer-pass.py) ------------------------------------------
if udid.startswith(("4ACFB26F", "4CE17E70", "00008")):
    refuse("that is a physical device — this pass runs only in a simulator")
if f"({udid})" not in subprocess.check_output(["xcrun", "simctl", "list", "devices"], text=True):
    refuse(f"no simulator {udid}")


def no_simulator_app():
    """Simulator.app syncs its pasteboard with this Mac's: refused at the start, and again before
    every read or write of the simulator's pasteboard."""
    if subprocess.run(["pgrep", "-x", "Simulator"], capture_output=True).returncode == 0:
        refuse("Simulator.app is running — quit it first; this pass drives the simulator headlessly")


no_simulator_app()
for k in [k for k in os.environ if k.startswith("SIMCTL_CHILD_")]:
    del os.environ[k]
try:
    app_dir = subprocess.check_output(["xcrun", "simctl", "get_app_container", udid, BUNDLE, "app"], text=True, stderr=subprocess.DEVNULL).strip()
    info = plistlib.load(open(os.path.join(app_dir, "Info.plist"), "rb"))
except (subprocess.CalledProcessError, OSError):
    refuse(f"{BUNDLE} is not installed in {udid}")
if info.get("CFBundleIdentifier") != BUNDLE:
    refuse(f"the installed app is not the mobile bundle ({info.get('CFBundleIdentifier')})")
os.makedirs(out, exist_ok=True)

container = subprocess.check_output(["xcrun", "simctl", "get_app_container", udid, BUNDLE, "data"], text=True).strip()
log_path = os.path.join(container, "Library/Application Support", BUNDLE, "spike.jsonl")
APP_LOG = os.environ.get("PF_P3_APP_LOG")  # the [pf-shell / [pf-input lines, when the check streams them

simkeys = os.environ.get("SIMKEYS") or os.path.join(out, "simkeys")
if not os.environ.get("SIMKEYS"):
    subprocess.run(["swiftc", "-O", os.path.join(ROOT, "scripts/simkeys.swift"), "-o", simkeys], check=True)
MOUSE_AT = os.environ["SIMKEYS_MOUSE"] = os.path.join(out, "mouse-at")
_px = (os.environ.get("SIMKEYS_SCREEN") or "2064x2752").split("x")
SCREEN_PT = (int(_px[0]) / 2, int(_px[1]) / 2)

FIX = json.load(open(os.path.join(ROOT, "src/spike/parityFixtures.json")))
SIM_FIXTURES = [f for f in FIX["fixtures"] if not f.get("qaOnly")]
STEPS = FIX["actionSteps"]


class Inconclusive(Exception):
    """The harness cannot trust its own state: no verdict on the app."""


class AppEnded(Exception):
    """The app under test is gone — it crashed during the step. A verdict on the app: FAIL."""


def app_alive():
    """Whether the app's process still runs (a simulator app is a process on this Mac; matched by
    this simulator's UDID in its path, so no other PromptFlow can answer)."""
    pat = f"CoreSimulator/Devices/{udid}/.*/PromptFlow\\.app/PromptFlow"
    return subprocess.run(["pgrep", "-f", pat], capture_output=True).returncode == 0


def sim(*steps):
    subprocess.run([simkeys, udid, *[str(s) for s in steps]], check=True)


def lines_now():
    return nl_lines(open(log_path).read()) if os.path.exists(log_path) else []


def records(since=0):
    out = []
    for l in lines_now()[since:]:
        if l.strip():
            try:
                out.append(json.loads(l))
            except ValueError:
                pass
    return out


def wait_for(since, pred, secs):
    end = time.time() + secs
    while True:
        hit = [e for e in records(since) if pred(e)]
        if hit or time.time() > end:
            return hit
        time.sleep(0.1)


def dump():
    n = len(lines_now())
    sim("f10")
    got = wait_for(n, lambda e: e.get("type") == "dom", 5)
    if not got:
        raise Inconclusive("F10 wrote no dom line")
    return got[-1]


def app_log_since(mark):
    if not APP_LOG or not os.path.exists(APP_LOG):
        return []
    return nl_lines(open(APP_LOG, errors="replace").read())[mark:]


def app_log_mark():
    if not APP_LOG or not os.path.exists(APP_LOG):
        return 0
    return len(nl_lines(open(APP_LOG, errors="replace").read()))


report = {"udid": udid, "gating": sorted(gating), "groups": {}, "steps": [], "informational": {}}


def step(group, name, ok, inconclusive=None, **evidence):
    """One judged step: ok, a failure, or (inconclusive=reason) no verdict."""
    verdict = "INCONCLUSIVE" if inconclusive else ("pass" if ok else "FAIL")
    rec = {"group": group, "step": name, "verdict": verdict, **evidence}
    if inconclusive:
        rec["why"] = inconclusive
    report["steps"].append(rec)
    tag = "" if group in gating else " (record)"
    line = json.dumps(evidence, ensure_ascii=False)
    print(f"{'ok' if verdict == 'pass' else verdict}: {group} · {name}{tag} {line[:260]}{(' — ' + inconclusive) if inconclusive else ''}")
    return verdict == "pass"


def info_row(name, **evidence):
    report["informational"][name] = evidence
    print(f"info: {name} {json.dumps(evidence, ensure_ascii=False)[:300]}")


def edit_of(d):
    return d.get("edit") or {}


def stage_fixture(want):
    """F4, and the `fixture` record that says it staged `want`, with the editor focused — or, for a
    `field: note` fixture, the row's note textarea, holding `text` with `caret` selected."""
    n = len(lines_now())
    sim("f4")
    got = wait_for(n, lambda e: e.get("type") == "fixture", 8)
    if not got:
        raise Inconclusive(f"F4 logged no fixture record (wanted {want['id']})")
    r = got[-1]
    if r.get("fixture") != want["id"]:
        raise Inconclusive(f"F4 staged {r.get('fixture')}, not {want['id']} — the fixtures are out of step")
    if r.get("text") != want["text"] or r.get("sel") != want["caret"] or r.get("active") != ("textarea" if want.get("field") == "note" else "editor"):
        raise Inconclusive(f"{want['id']} staged as {r.get('text')!r} at {r.get('sel')} ({r.get('active')})")
    return r


def settle_text(want_text=None, secs=3.0, note=False):
    """F10 until the store's text (or, `note`, the row's note) has caught up with the editor's (a
    set_text / set_note round trip), or equals `want_text`; answers the last dump."""
    store, dom = ("note", "noteDom") if note else ("text", "domText")
    end = time.time() + secs
    while True:
        d = dump()
        e = edit_of(d)
        if want_text is not None and e.get(store) == want_text and e.get(dom) in (None, want_text):
            return d
        if want_text is None and e.get(dom) in (None, e.get(store)):
            return d
        if time.time() > end:
            return d
        time.sleep(0.25)


def play(keys):
    if keys.startswith("text:"):
        sim(keys)
    else:
        sim(*keys.split(" "))


# ---- the pointer (copied from scripts/sim-pointer-pass.py: calibrate, settle, aim, click) ------
OFF = [0.0, 0.0]
AIM_TOL = 1.0
AIM_TRIES = 6
aims = {"presses": 0, "corrected": 0, "moves": 0, "worst": 0.0}


def set_mouse_at(x, y):
    mask = "0"
    try:
        parts = open(MOUSE_AT).read().strip().split(",")
        if len(parts) == 3:
            mask = parts[2]
    except OSError:
        pass
    with open(MOUSE_AT, "w") as f:
        f.write(f"{x},{y},{mask}")


def pointer_now():
    d = dump()
    p = d["gest"]["pointer"]
    if not p or p.get("type") != "mouse":
        return d, None
    return d, (p["x"] + OFF[0], p["y"] + OFF[1])


def settle(x, y, what):
    for attempt in range(AIM_TRIES):
        d, at = pointer_now()
        if at is None:
            sim(f"mmove:{x + 3},{y + 3}", "sleep:80", f"mmove:{x},{y}", "sleep:150")
            continue
        off = max(abs(at[0] - x), abs(at[1] - y))
        if attempt == 0:
            aims["worst"] = max(aims["worst"], round(off, 1))
        if off <= AIM_TOL:
            if attempt > 0:
                aims["corrected"] += 1
            return d
        aims["moves"] += 1
        set_mouse_at(*at)
        sim(f"mmove:{x},{y}", "sleep:150")
    raise Inconclusive(f"the pointer would not settle on {what} at ({x:.1f}, {y:.1f}) in {AIM_TRIES} tries")


def aim(x, y, what):
    aims["presses"] += 1
    sim(f"mmove:{x},{y}", "sleep:150")
    return settle(x, y, what)


def click(x, y, what):
    aim(x, y, what)
    sim("mdown", "sleep:80", "mup")


def calibrate():
    rx, ry = 0.30, 0.04
    tx, ty = rx * SCREEN_PT[0], ry * SCREEN_PT[1]
    sim(f"tap:{rx},{ry}", "sleep:700")
    p = dump()["gest"]["pointer"]
    if not p or p.get("type") != "touch":
        raise Inconclusive(f"the calibration tap never reached the page: {p}")
    OFF[0], OFF[1] = tx - p["x"], ty - p["y"]
    A, B = (516.0, 688.0), (716.0, 488.0)
    homes = []
    for _ in range(3):
        if os.path.exists(MOUSE_AT):
            os.remove(MOUSE_AT)
        sim("mouse", "sleep:300", f"mmove:{A[0]},{A[1]}", "sleep:300")
        _, at_a = pointer_now()
        sim(f"mmove:{B[0]},{B[1]}", "sleep:300")
        _, at_b = pointer_now()
        homes.append({"a": at_a, "b": at_b})
        if at_a and at_b:
            err_a = max(abs(at_a[0] - A[0]), abs(at_a[1] - A[1]))
            st = (at_b[0] - at_a[0], at_b[1] - at_a[1])
            err_step = max(abs(st[0] - (B[0] - A[0])), abs(st[1] - (B[1] - A[1])))
            if err_a <= AIM_TOL and err_step <= AIM_TOL:
                report["calibration"] = {"offset": OFF[:], "homes": homes}
                return
    report["calibration"] = {"offset": OFF[:], "homes": homes}
    raise Inconclusive(f"inconsistent calibration after 3 homes: {json.dumps(homes)}")


def run_group(group, fn):
    """Run one group; an Inconclusive inside it marks the group's current step and moves on; the
    app ending inside it is that group's FAILURE (M3.25: an unchecked sender ends the app). A tool
    the pass drives failing (simkeys, simctl: a CalledProcessError) is the harness's, so the group
    is INCONCLUSIVE; anything else that escapes is the pass's own crash, a FAIL — either way the
    report says why the pass's exit code is what it is (R11), and the next group still runs."""
    try:
        fn()
    except AppEnded as e:
        step(group, "the app ended during a step", False, why=str(e))
    except Inconclusive as e:
        step(group, "harness", False, inconclusive=str(e))
    except subprocess.CalledProcessError as e:
        step(group, "harness", False, inconclusive=f"a tool failed: {e}")
    except Exception as e:  # noqa: BLE001 — recorded, never swallowed: the group FAILS
        step(group, "the pass crashed", False, why=f"{type(e).__name__}: {e}")


# ---- --first-focus: the assistant read at the first editable focus ------------------------------
EMPTY_ITEM = re.compile(r"^(NSKVONotifying_)?PFEmptyAssistantItem_")
# A write into the item, traced by our setter AFTER its store: what it was handed and what the item
# then holds, read back through WebKit's original getter (review R2); and the getter finding the
# item HOLDING groups, read from the item itself, which only a write our setters did not empty can
# leave after install — the item's own state, whatever setter there is (review V6).
WRITE = re.compile(r"\[pf-input\] assistant write (leading|trailing) handed=(\d+) stored=(\S+)")
HELD = re.compile(r"\[pf-input\] assistant item held leading=(\d+) trailing=(\d+)")
INSTALLED = re.compile(r"\[pf-input\] installed: ")


def item_writes(lines):
    """The writes and the holds in `lines`: ([(side, handed, stored)], [(leading, trailing)])."""
    writes = [(m.group(1), int(m.group(2)), m.group(3)) for m in (WRITE.search(l) for l in lines) if m]
    held = [(int(m.group(1)), int(m.group(2))) for m in (HELD.search(l) for l in lines) if m]
    return writes, held


def since_install():
    """The app log after the LAST `[pf-input] installed:` line (the install's own first fetch, which
    empties UIKit's default groups, comes before it)."""
    lines = app_log_since(0)
    at = max((i for i, l in enumerate(lines) if INSTALLED.search(l)), default=-1)
    return lines[at + 1:] if at >= 0 else []


def assistant_emptied(e):
    """`edit.native.assistant`, read through WebKit's ORIGINAL getter (which never empties it):
    the item's class — `object_getClass`, so a KVO subclass UIKit lays over ours later shows as
    `NSKVONotifying_PFEmptyAssistantItem_…`, still ours underneath — and 0 / 0 groups."""
    a = (e.get("native") or {}).get("assistant") if isinstance(e.get("native"), dict) else None
    return isinstance(a, dict) and bool(EMPTY_ITEM.match(str(a.get("class", "")))) and a.get("leading") == 0 and a.get("trailing") == 0


def first_focus():
    if not APP_LOG:
        raise Inconclusive("the app log is not streamed here (PF_P3_APP_LOG), so WebKit's write into the item cannot be seen")
    mark = app_log_mark()
    n = len(lines_now())
    sim("shift+f12")
    ctx = wait_for(n, lambda e: e.get("type") == "context" and e.get("ctx") == "editor", 8)
    if not ctx or ctx[-1].get("active") != "editor":
        raise Inconclusive(f"⇧F12 did not focus its staged leaf: {ctx[-1] if ctx else None}")
    time.sleep(0.6)
    e = edit_of(dump())
    time.sleep(0.5)  # the log stream lags the app a little
    writes, held = item_writes(app_log_since(mark))
    caught = [w for w in writes if w[1] >= 1 and w[2] == "0"]
    stored_all_empty = all(w[2] == "0" for w in writes)
    step("assistant", "first focus: no shortcuts bar (vvh == ih), the item moved with 0 / 0 groups, WebKit's write into it caught (handed ≥ 1) and read back EMPTY, and the item never found holding groups", e.get("vvh") == e.get("ih") and assistant_emptied(e) and bool(caught) and stored_all_empty and not held,
         vvh=e.get("vvh"), ih=e.get("ih"), native=e.get("native"), writes=writes, held=held)


# ---- the full run -------------------------------------------------------------------------------
fixtures = iter(SIM_FIXTURES)
steps_iter = iter(STEPS)


def next_fixture(group):
    f = next(fixtures)
    if f["group"] != group and not (group in ("actions", "format", "history", "caret", "clipboard") and f["group"] in ("actions", "format", "history", "caret", "clipboard")):
        raise Inconclusive(f"the next fixture is {f['id']} ({f['group']}), not a {group} one")
    return f


def keyed_fixtures(group):
    for _ in [f for f in SIM_FIXTURES if f["group"] == group]:
        f = next_fixture(group)
        try:
            stage_fixture(f)
        except Inconclusive as e:
            step(group, f["id"], False, inconclusive=str(e))
            continue
        n = len(lines_now())
        play(f["keys"])
        note = f.get("field") == "note"
        # A press that must change nothing (⌘⌦: the Mac binds no command to it) gets longer to
        # show a wrong edit; its DOM is judged too, so an edit the store has not caught yet fails.
        time.sleep(1.0 if f["expect"]["text"] == f["text"] else 0.4)
        mob = f.get("mobile")
        d = settle_text((mob or f["expect"])["text"], note=note)
        e = edit_of(d)
        got_text, got_sel = (e.get("note"), e.get("noteSel")) if note else (e.get("text"), e.get("sel"))
        dom = e.get("noteDom") if note else e.get("domText")
        ok = got_text == f["expect"]["text"] and got_sel == f["expect"]["caret"] and dom in (None, got_text)
        ins = [r for r in records(n) if r.get("type") in ("beforeinput", "input")]
        if group == "typing":
            evidence = dict(text=got_text, sel=got_sel, want=f["expect"]["text"], substituted=any(r.get("substituted") for r in ins), replacement=any(r.get("inputType") == "insertReplacementText" for r in ins))
            if f.get("informational"):
                info_row(f["id"], **evidence)
                continue
            alt = f.get("acceptMobile")
            if alt:
                # The desktop's result, or the iPad's own substitution (Text Replacement, Q2) —
                # either, but nothing else: a trailing newline fails (review R9).
                ok = ok or (got_text == alt["text"] and got_sel == alt["caret"])
                step(group, f["id"], ok, **evidence, accepted=alt["text"])
                continue
            if mob:
                # Where the iPad differs from the desktop on purpose (Ryan, 2026-12-04: autocorrect on, an
                # empty node starting with a capital): exactly this, never the desktop's result as well.
                ok = got_text == mob["text"] and got_sel == mob["caret"] and dom in (None, got_text)
                evidence.update(want=mob["text"], desktop=f["expect"]["text"])
            ok = ok and not evidence["substituted"] and evidence["replacement"] == bool(mob and mob.get("replacement"))
            if f["id"] == "type-burst":
                lat = [r.get("ms") for r in records(n) if r.get("type") == "latency" and isinstance(r.get("ms"), (int, float))]
                info_row("typing latency (keydown to paint, ms)", n=len(lat), p50=statistics.median(lat) if lat else None)
            step(group, f["id"], ok, **evidence)
        else:
            step(group, f["id"], ok, text=got_text, sel=got_sel, want=f["expect"])


def hook_lines(mark, step, secs=5.0):
    """The app-log lines between `[pf-input] action-hook <step> begin` and its `end` — printed by
    `spike_send_action` on the main thread around `sendAction`, so a step's belt trace is judged
    in ITS window, never the neighbours' (Revision 2's minor 2: the trace precedes the step's own
    page record). None when the log is not streamed here (a standalone run) or the bracket never
    closed within `secs` (the log stream lags the app a little)."""
    if not APP_LOG:
        return None
    begin_tag, end_tag = f"[pf-input] action-hook {step} begin", f"[pf-input] action-hook {step} end"
    end = time.time() + secs
    while True:
        lines = app_log_since(mark)
        b = next((i for i, l in enumerate(lines) if begin_tag in l), None)
        e = next((i for i, l in enumerate(lines) if end_tag in l and (b is None or i > b)), None)
        if b is not None and e is not None:
            return lines[b + 1:e]
        if time.time() > end:
            return None
        time.sleep(0.2)


def send_step(want):
    """F3, and its `action` record (named `want`); answers (record, the records since its
    `action-begin`, the app-log lines between the hook's begin and end — None when they could
    not be read)."""
    s = next(steps_iter)
    if s["step"] != want:
        raise Inconclusive(f"the next action step is {s['step']}, not {want}")
    n = len(lines_now())
    mark = app_log_mark()
    sim("f3")
    got = wait_for(n, lambda e: e.get("type") == "action" and e.get("step") == want, 6)
    if not got:
        if not app_alive():
            raise AppEnded(f"F3's {want} step: no action record, and the app's process is gone")
        raise Inconclusive(f"F3 logged no action record for {want}")
    time.sleep(0.6)
    recs = records(n)
    begin = next((i for i, r in enumerate(recs) if r.get("type") == "action-begin" and r.get("step") == want), 0)
    return got[-1], recs[begin:], hook_lines(mark, want) if got[-1].get("sent") is True else []


MODIFIER_CODES = {"ShiftLeft", "ShiftRight", "MetaLeft", "MetaRight", "AltLeft", "AltRight", "ControlLeft", "ControlRight", "CapsLock"}


def page_keys(recs, sig=None):
    """The keydowns a step caused: not the harness's own F-key, nor a lone modifier."""
    out = []
    for r in recs:
        if r.get("type") != "keydown" or r.get("code") in MODIFIER_CODES:
            continue
        sg = r.get("sig") or ""
        if sg.lstrip("⇧").startswith("F") and sg.lstrip("⇧")[1:].isdigit():
            continue
        if sig is None or sg == sig:
            out.append(r)
    return out


def belt_line(lines, selector, outcome):
    """Whether the step's own hook window holds the belt's trace (`lines` from `hook_lines`)."""
    if lines is None:
        raise Inconclusive("the action hook's begin / end trace was not seen in the app log, so the belt's trace cannot be judged")
    return any(f"[pf-input] belt {selector} {outcome}" in l for l in lines)


def actions_group():
    f = next_fixture("actions")
    stage_fixture(f)
    base = edit_of(dump()).get("fontSize")
    rec, recs, log = send_step("size-up")
    kd = page_keys(recs, "⌘Equal")
    fs = edit_of(dump()).get("fontSize")
    step("actions", "increaseSize: nil → a bridged ⌘= via action, font +1, the belt's trace", rec.get("sent") is True and len(kd) == 1 and kd[0].get("via") == "action" and fs == (base or 0) + 1 and belt_line(log, "increaseSize:", "emitted"),
         sent=rec.get("sent"), error=rec.get("error"), keydowns=[k.get("via") for k in kd], font=[base, fs])
    rec, recs, log = send_step("size-down")
    fs2 = edit_of(dump()).get("fontSize")
    step("actions", "decreaseSize: nil → font back", rec.get("sent") is True and fs2 == base and belt_line(log, "decreaseSize:", "emitted"), sent=rec.get("sent"), font=fs2)
    for name, sel, sender in (("align-left-key", "alignLeft:", "UIKeyCommand"), ("align-left-nil", "alignLeft:", "nil"), ("align-center-nil", "alignCenter:", "nil")):
        rec, recs, log = send_step(name)
        kd = page_keys(recs)
        bi = [r for r in recs if r.get("type") == "beforeinput-done"]
        step("actions", f"{sel} {sender} → swallowed: no keydown, no beforeinput, the belt's trace", rec.get("sent") is True and not kd and not bi and belt_line(log, sel, f"swallowed sender={sender}"),
             sent=rec.get("sent"), error=rec.get("error"), keydowns=len(kd), beforeinput=[b.get("inputType") for b in bi])
    rec, recs, _ = send_step("command-menu")
    kd = page_keys(recs, "⌘Equal")
    fs3 = edit_of(dump()).get("fontSize")
    step("actions", "pfNativeCommand: from the text-bigger command → a bridged ⌘= via menu, font +1", rec.get("sent") is True and len(kd) == 1 and kd[0].get("via") == "menu" and fs3 == (base or 0) + 1,
         sent=rec.get("sent"), error=rec.get("error"), keydowns=[k.get("via") for k in kd], font=fs3)
    sim("cmd+0", "sleep:400")
    for name in ("command-nil", "command-object"):
        rec, recs, _ = send_step(name)
        kd = page_keys(recs)
        alive = edit_of(dump()) != {}
        step("actions", f"pfNativeCommand: {name.split('-')[1]} sender → nothing sent to the page, and the app is still alive", rec.get("sent") is True and not kd and alive,
             sent=rec.get("sent"), error=rec.get("error"), keydowns=len(kd), alive=alive)


def format_group():
    for which, inputType, key in (("bold", "formatBold", "bold"), ("italic", "formatItalic", "italic"), ("underline", "formatUnderline", "underline")):
        f = next_fixture("format")
        try:
            stage_fixture(f)
        except Inconclusive as e:
            step("format", which, False, inconclusive=str(e))
            next(steps_iter)
            continue
        rec, recs, _ = send_step(which)
        bi = [r for r in recs if r.get("type") == "beforeinput-done" and r.get("inputType") == inputType]
        e = edit_of(settle_text())
        step("format", f"toggle{which.capitalize()}: nil → the store's {which} ranges [0,5], the beforeinput claimed", rec.get("sent") is True and e.get(key) == [0, 5] and len(bi) == 1 and bi[0].get("prevented") is True,
             sent=rec.get("sent"), error=rec.get("error"), ranges=e.get(key), beforeinput=[(b.get("inputType"), b.get("prevented")) for b in bi])


def coalesced_edit(f):
    """The history steps' staging (§9.3): F4, then wait until 2.5 s past the fixture's own time
    — the store merges a set_text into the last within 2 s — F10 (the pre-edit text), `x`, F10
    (the post-edit text). The gap is measured on the page's clock, in one session."""
    r = stage_fixture(f)
    wall = r.get("wallMs")
    if isinstance(wall, (int, float)):
        left = wall / 1000 + 2.5 - time.time()
        if left > 0:
            time.sleep(left)
    pre = edit_of(dump()).get("text")
    n = len(lines_now())
    sim("text:x")
    kx = wait_for(n, lambda e: e.get("type") == "keydown" and e.get("sig") == "KeyX", 3)
    post = edit_of(settle_text(pre + "x" if isinstance(pre, str) else None)).get("text")
    if not kx or kx[0].get("s") != r.get("s"):
        raise Inconclusive("the typed x never reached the page in the fixture's session")
    gap = kx[0]["t"] - r["t"]
    if gap < 2500:
        raise Inconclusive(f"the edit came {gap:.0f} ms after the staging, inside the store's coalescing window")
    return pre, post, gap


def history_group():
    f = next_fixture("history")
    try:
        pre, post, gap = coalesced_edit(f)
        rec, recs, _ = send_step("undo")
        kd = page_keys(recs, "⌘KeyZ")
        t1 = edit_of(settle_text(pre)).get("text")
        step("history", "undo: nil → ONE bridged ⌘Z via undo; the store text back to the pre-edit dump's", rec.get("sent") is True and len(kd) == 1 and kd[0].get("via") == "undo" and t1 == pre,
             sent=rec.get("sent"), error=rec.get("error"), keydowns=[k.get("via") for k in kd], text=t1, pre=pre, gap=gap)
        rec, recs, _ = send_step("redo")
        kd = page_keys(recs, "⌘⇧KeyZ")
        t2 = edit_of(settle_text(post)).get("text")
        step("history", "redo: nil → ONE bridged ⇧⌘Z via undo; the store text back to the post-edit dump's", rec.get("sent") is True and len(kd) == 1 and kd[0].get("via") == "undo" and t2 == post,
             sent=rec.get("sent"), error=rec.get("error"), keydowns=[k.get("via") for k in kd], text=t2, post=post)
    except Inconclusive as e:
        step("history", "undo: / redo:", False, inconclusive=str(e))
    f = next_fixture("history")
    try:
        pre, post, gap = coalesced_edit(f)
        n = len(lines_now())
        sim("f6")
        h = wait_for(n, lambda e: e.get("type") == "history", 4)
        time.sleep(0.6)
        kd = page_keys(records(n), "⌘KeyZ")
        t1 = edit_of(settle_text(pre)).get("text")
        step("history", "F6 (WebKit's own undo) → ONE bridged ⌘Z via undo; the store text back to the pre-edit dump's", bool(h) and len(kd) == 1 and kd[0].get("via") == "undo" and t1 == pre,
             sent=h[-1].get("sent") if h else None, keydowns=[k.get("via") for k in kd], text=t1, pre=pre, gap=gap)
    except Inconclusive as e:
        step("history", "F6", False, inconclusive=str(e))


def caret_group():
    # ↑ / ↓ across rows (§6.2), from the staged leaf.
    n = len(lines_now())
    sim("shift+f12")
    ctx = wait_for(n, lambda e: e.get("type") == "context" and e.get("ctx") == "editor", 8)
    if not ctx or ctx[-1].get("active") != "editor":
        raise Inconclusive("⇧F12 did not focus its staged leaf")
    leaf = ctx[-1]["node"]
    d = dump()
    rows = d.get("rows") or []
    nxt = rows[rows.index(leaf) + 1] if leaf in rows and rows.index(leaf) + 1 < len(rows) else None
    sim("down", "sleep:400")
    down = edit_of(dump()).get("focusId")
    sim("up", "sleep:400")
    up = edit_of(dump()).get("focusId")
    step("caret", "↓ moves to the next row, ↑ comes back", nxt is not None and down == nxt and up == leaf, leaf=leaf, next=nxt, down=down, up=up)
    caret_comes_back()
    caret_goes_on()
    # The mouse click on a static row's character k (§6.1).
    f = next_fixture("caret")
    r = stage_fixture(f)
    sim("f11", "sleep:300")
    n = len(lines_now())
    sim("f5")
    a = wait_for(n, lambda e: e.get("type") == "aim", 4)
    if not a or a[-1].get("x") is None or a[-1].get("fixture") != f["id"]:
        raise Inconclusive(f"F5 gave no point to click: {a[-1] if a else None}")
    k = a[-1]["k"]
    calibrate()
    click(a[-1]["x"] + OFF[0], a[-1]["y"] + OFF[1], f"character {k} of {f['id']}")
    sim("sleep:500")
    e = edit_of(dump())
    s0 = (e.get("sel") or [None])[0]
    step("caret", "a MOUSE click on character k of a static row puts the caret there (k ± 1)", e.get("focusId") == r["node"] and isinstance(s0, int) and abs(s0 - k) <= 1, k=k, focus=e.get("focusId"), sel=e.get("sel"))
    # The finger tap, informational (Phase 11.1): did the first tap focus the row, or the second?
    sim("f11", "sleep:300")
    px, py = (a[-1]["x"] + OFF[0]) * 2, (a[-1]["y"] + OFF[1]) * 2
    sim(f"tappx:{px},{py}", "sleep:700")
    e1 = edit_of(dump())
    taps = 1 if e1.get("focusId") == r["node"] else None
    if taps is None:
        sim(f"tappx:{px},{py}", "sleep:700")
        e2 = edit_of(dump())
        taps = 2 if e2.get("focusId") == r["node"] else 0
    info_row("finger tap on a static row", focused_after_taps=taps, sel=edit_of(dump()).get("sel"), k=k)
    caret_past_an_accent()
    escape_after_typing()


def caret_comes_back():
    """A bare ↓, then ↑, with nothing focused (App's window key, `restoreCaret`): the staged leaf's caret
    put away with Escape comes back to that row at the offset it had, and a letter typed at once goes
    in there. The letter is the point: it tells a live caret from a drawn one. Each arrow has a leaf of
    its own, untyped in: an Escape right after typing can be the keyboard's (`escape_after_typing`)."""
    text = "abc"
    for arrow, key, letter in (("↓", "down", "Z"), ("↑", "up", "Y")):
        leaf = staged_leaf()["node"]
        sim("escape", "sleep:400")
        away = edit_of(dump())
        sim(key, "sleep:400")
        back = edit_of(dump())
        at = [len(text), len(text)]
        sim(f"text:{letter}")
        typed = edit_of(settle_text(text + letter))
        step("caret", f"nothing focused, {arrow}: the caret Escape put away is back in its row at its old offset, and a typed letter lands there",
             away.get("focusId") is None and away.get("active") == "body" and back.get("focusId") == leaf and back.get("active") == "editor" and back.get("sel") == at
             and typed.get("focusId") == leaf and typed.get("text") == text + letter and typed.get("domText") == text + letter,
             leaf=leaf, away=[away.get("focusId"), away.get("active")], back=[back.get("focusId"), back.get("active"), back.get("sel")], typed=typed.get("text"), sel=typed.get("sel"))


def caret_goes_on():
    """A key that takes the caret's row away, or zooms: the next letter lands where the caret rule puts it
    (design-caret §10.3) — ⌘4 (the row below, at its start), ⌘⇧E (the row's root, at its end), ⌘Z of a
    Return that split the row (the row, at the join), ⌘O then ⌘[ (the row, where the caret was). Typed at
    once after the read, never clicked: with a hardware keyboard nothing shows a caret that takes no
    letter. A row the harness did not stage gives its text's length alone, so where the letter went in is
    read from the caret too."""
    def lands(name, want, at, text, **evidence):
        """The caret in row `want` at offset `at`, then a typed Z there: one character more, the caret after it."""
        e = edit_of(dump())
        n = e.get("len")
        sim("text:Z")
        end = time.time() + 3
        while True:
            t = edit_of(dump())
            if t.get("len") == (n or 0) + 1 or time.time() > end:
                break
            time.sleep(0.25)
        step("caret", name, e.get("focusId") == want and e.get("active") == "editor" and e.get("sel") == [at, at]
             and t.get("focusId") == want and t.get("len") == (n or 0) + 1 and t.get("sel") == [at + 1, at + 1] and text in (None, t.get("text")),
             want=want, focus=e.get("focusId"), sel=e.get("sel"), typed_in=t.get("focusId"), len=[n, t.get("len")], text=t.get("text"), **evidence)

    leaf = staged_leaf()["node"]
    rows = dump().get("rows") or []
    if leaf not in rows or rows.index(leaf) + 1 >= len(rows):
        raise Inconclusive("no row below the staged leaf")
    below = rows[rows.index(leaf) + 1]
    sim("cmd+4", "sleep:400")
    lands("⌘4: the row becomes a divider and the next letter goes in at the start of the row below", below, 0, None)
    sim("backspace", "sleep:200")
    c = staged_leaf()
    sim("cmd+shift+e", "sleep:600")
    lands("⌘⇧E: the caret's row is collapsed away and the next letter goes in at the end of its root", c["parent"], 3, "ctxZ")
    sim("backspace", "sleep:200")
    leaf = staged_leaf()["node"]
    before = dump().get("rows") or []
    sim("left", "enter", "sleep:400")
    d = dump()
    if len(d.get("rows") or []) != len(before) + 1 or edit_of(d).get("focusId") in (None, leaf):
        raise Inconclusive(f"Return made no new row with the caret in it: {len(before)} → {len(d.get('rows') or [])} rows, focus {edit_of(d).get('focusId')}")
    sim("cmd+z", "sleep:400")
    lands("⌘Z of a Return: the row is whole again and the next letter goes in at the join", leaf, 2, "abZc")
    leaf = staged_leaf()["node"]
    sim("cmd+o", "sleep:400")
    zoomed = edit_of(dump())
    sim("cmd+[", "sleep:400")
    back = edit_of(dump())
    if zoomed.get("drill") != leaf or back.get("drill") is not None:
        raise Inconclusive(f"⌘O and ⌘[ did not zoom in and out: {zoomed.get('drill')}, then {back.get('drill')}")
    lands("⌘O, then ⌘[: the caret stays in its row through both, and the next letter goes in there", leaf, 3, "abcZ", zoomed_focus=zoomed.get("focusId"))


def caret_past_an_accent():
    """⌥E leaves an accent open in the staged leaf, and a finger goes to the row above it. iOS closes that
    composition only after its editor has gone, and keeps the dead key (`lib/cutComposition.ts`): the new
    row lost its caret, and with the caret kept the next letter accented the one before it. So: the caret
    stays, the letter goes in alone, and the accent is in its own row and nowhere else."""
    c = staged_leaf()
    first, leaf, text = c["prevSibling"], c["node"], "first"
    at = {r["id"]: r for r in dump()["gest"]["rows"]}.get(first)
    if not at or not at.get("text"):
        raise Inconclusive("the row above the staged leaf is not on screen")
    px, py = (at["text"]["x"] + 12 + OFF[0]) * 2, (at["text"]["y"] + at["text"]["h"] / 2 + OFF[1]) * 2
    n = len(lines_now())
    sim("alt+e", "sleep:300")
    if not wait_for(n, lambda e: e.get("type") == "compositionstart", 3):
        raise Inconclusive("⌥E opened no composition")
    sim(f"tappx:{px},{py}", "sleep:700")
    there = edit_of(dump())
    k = (there.get("sel") or [None])[0]
    if there.get("focusId") != first:
        raise Inconclusive(f"the finger did not reach the row above: {there.get('focusId')}")
    want = text[:k] + "Z" + text[k:] if isinstance(k, int) else None
    sim("text:Z")
    typed = edit_of(settle_text(want))
    sim("down", "sleep:500")
    left = edit_of(dump())
    step("caret", "an accent left open (⌥E), then a finger on another row: the caret stays there, the next letter goes in alone, and the accent is kept in its own row",
         there.get("active") == "editor" and want is not None and typed.get("text") == want and left.get("focusId") == leaf and left.get("text") == "abc´",
         sel=there.get("sel"), typed=typed.get("text"), want=want, left=left.get("text"))


def escape_after_typing():
    """Informational: how many Escapes put the caret away right after typing. Autocorrect is on in a row
    since 2026-12-04, and one run of 2026-12-23 saw the first Escape after a typed `Z` never reach the
    page. The same letter; a word autocorrect would change, still open; the same with a space after it.
    `escape-*.png` is the screen just before the first Escape."""
    for name, typed in (("a letter", "Z"), ("a misspelt word", " teh"), ("the word and a space", " teh ")):
        staged_leaf()
        sim(f"text:{typed}", "sleep:1200")
        subprocess.run(["xcrun", "simctl", "io", udid, "screenshot", os.path.join(out, f"escape-{name.replace(' ', '-')}.png")], capture_output=True)
        presses = []
        for _ in range(3):
            n = len(lines_now())
            sim("escape", "sleep:500")
            e = edit_of(dump())
            presses.append({"reached": sum(1 for r in records(n) if r.get("type") == "keydown" and r.get("sig") == "Escape"), "focused": e.get("focusId") is not None, "text": e.get("text")})
            if not presses[-1]["focused"]:
                break
        info_row(f"Escape after typing ({name})", presses=presses)


def clipboard_group():
    f = next_fixture("clipboard")
    stage_fixture(f)
    # A sentinel first: the simulator's pasteboard outlives the app (an earlier run's ⇧⌘C left
    # `**hello**` there), so without it a ⇧⌘C that wrote nothing would read as a pass. Written and
    # read back behind the same Simulator.app refusal as every pasteboard access.
    sentinel = f"pf-phase3-clipboard-sentinel-{int(time.time() * 1000)}"
    no_simulator_app()
    subprocess.run(["xcrun", "simctl", "pbcopy", udid], input=sentinel, text=True, check=True)
    no_simulator_app()
    before = subprocess.run(["xcrun", "simctl", "pbpaste", udid], capture_output=True, text=True).stdout
    if before != sentinel:
        raise Inconclusive(f"the pasteboard did not take the sentinel (read back {before!r})")
    sim(*f["keys"].split(" "), "sleep:600")
    no_simulator_app()
    pb = subprocess.run(["xcrun", "simctl", "pbpaste", udid], capture_output=True, text=True).stdout
    step("clipboard", "⇧⌘C puts the desktop's markdown on the pasteboard (never bridged)", pb == f["expectClipboard"], pasteboard=pb, want=f["expectClipboard"])
    nodes_paste()


def staged_leaf():
    """⇧F12's `context` record: the staged leaf `abc` under `ctx`, after its sibling `first`."""
    n = len(lines_now())
    sim("shift+f12")
    ctx = wait_for(n, lambda e: e.get("type") == "context" and e.get("ctx") == "editor", 8)
    if not ctx or ctx[-1].get("active") != "editor" or not ctx[-1].get("prevSibling"):
        raise Inconclusive(f"⇧F12 did not focus its staged leaf: {ctx[-1] if ctx else None}")
    return ctx[-1]


def clear_of_edges(first, leaf):
    """The two staged rows' rects once both lie well inside the outline: ↓ or ↑ walks the caret on, which
    scrolls them away from an edge. A sweep held within 44 px of one auto-scrolls (`EDGE_BAND`), and the
    staged rows start at the bottom of the screen: the selection was live but its rows scrolled away."""
    for _ in range(6):
        d = dump()
        at = {r["id"]: r for r in d["gest"]["rows"]}
        a, z = at.get(first), at.get(leaf)
        if not a or not z or not a.get("text"):
            break
        if z["row"]["y"] + z["row"]["h"] > d["h"] - 150:
            sim(*["down"] * 10, "sleep:500")
        elif a["row"]["y"] < 44 + 150:
            sim(*["up"] * 10, "sleep:500")
        else:
            return a, z
    raise Inconclusive("the two staged rows are not on screen, clear of its edges, to sweep")


def nodes_paste():
    """Two rows (`first` and `abc`) selected by a mouse sweep, ⌘C, a fresh leaf `abc` focused, ⌘V: the
    two go in below it as NODES. Read back from the dump alone, which names a pasted row by its id and
    its text's length: the caret at the end of the last one, then ↑ to the other and ↑ to the leaf."""
    calibrate()
    c = staged_leaf()
    first, leaf = c["prevSibling"], c["node"]
    a, z = clear_of_edges(first, leaf)
    aim(a["text"]["x"] + 12 + OFF[0], a["text"]["y"] + a["text"]["h"] / 2 + OFF[1], "the sweep's start")
    zx, zy = a["text"]["x"] + 60 + OFF[0], z["row"]["y"] + z["row"]["h"] / 2 + OFF[1]
    sim("mdown", "sleep:150", f"mmove:{zx},{zy}", "sleep:300")
    try:
        settle(zx, zy, "the sweep's end")
    finally:
        sim("mup", "sleep:600")
    sel = [r["id"] for r in dump()["gest"]["rows"] if r["selected"]]
    if sel != [first, leaf]:
        raise Inconclusive(f"the sweep did not select the two staged rows: {sel}")
    sim("cmd+c", "sleep:600")
    no_simulator_app()
    pb = subprocess.run(["xcrun", "simctl", "pbpaste", udid], capture_output=True, text=True).stdout
    if not step("clipboard", "⌘C over two selected rows puts their bullet list on the pasteboard", pb == "- first\n- abc", pasteboard=pb):
        return
    leaf = staged_leaf()["node"]
    before = dump()["rows"]
    sim("cmd+v", "sleep:900")
    d = dump()
    rows, depth = d["rows"], {r["id"]: r["depth"] for r in d["gest"]["rows"]}
    new = [i for i in rows if i not in before]
    below = rows[rows.index(leaf) + 1:][:2] if leaf in rows else []
    carets = [edit_of(d)]
    for _ in range(2):
        sim("up", "sleep:400")
        carets.append(edit_of(dump()))
    walk = [[e.get("focusId"), e.get("len")] for e in carets]
    step("clipboard", "⌘V of them into a row pastes two NODES below it, its siblings, the caret at the end of the last — and nothing into the row's text",
         len(new) == 2 and below == new and all(depth.get(i) == depth.get(leaf) for i in new)
         and walk == [[new[1], 3], [new[0], 5], [leaf, 3]] and carets[0].get("sel") == [3, 3] and carets[2].get("text") == "abc",
         leaf=leaf, new=new, below=below, walk=walk, sel=carets[0].get("sel"), text=carets[2].get("text"))


def assistant_late():
    sim("shift+f12", "sleep:600")
    e = edit_of(dump())
    time.sleep(0.5)  # the log stream lags the app a little
    writes, held = item_writes(since_install()) if APP_LOG else (None, None)
    if writes is None:
        raise Inconclusive("the app log is not streamed here (PF_P3_APP_LOG), so the item's writes since install cannot be read")
    step("assistant", "late (after many focuses): vvh == ih, the item still moved with 0 / 0, every write since install read back empty, and the item never found holding groups", e.get("vvh") == e.get("ih") and assistant_emptied(e) and all(w[2] == "0" for w in writes) and not held,
         vvh=e.get("vvh"), ih=e.get("ih"), native=e.get("native"), writes=len(writes), held=held)


def held_repeat():
    for hook, ctx in (("shift+f12", "editor"), ("shift+f11", "blurred")):
        sim(hook, "sleep:900")
        n = len(lines_now())
        sim("keydown:cmd", "keydown:=", "sleep:1500", "keyup:=", "keyup:cmd", "sleep:700")
        kd = [r for r in records(n) if r.get("type") == "keydown" and r.get("sig") == "⌘Equal"]
        info_row(f"⌘= held 1.5 s ({ctx})", keydowns=len(kd), repeats=sum(1 for r in kd if r.get("repeat")), via=sorted({r.get("via") for r in kd if r.get("via")}))
    sim("shift+f11", "sleep:600")


try:
    if opts["first-focus"]:
        run_group("assistant", first_focus)
    else:
        run_group("deletes", lambda: keyed_fixtures("deletes"))
        run_group("moves", lambda: keyed_fixtures("moves"))
        run_group("typing", lambda: keyed_fixtures("typing"))
        run_group("actions", actions_group)
        run_group("format", format_group)
        run_group("history", history_group)
        run_group("caret", caret_group)
        run_group("clipboard", clipboard_group)
        run_group("assistant", assistant_late)
        held_repeat()
finally:
    report["aim"] = aims
    groups = {}
    for s in report["steps"]:
        g = groups.setdefault(s["group"], {"status": "pass", "gating": s["group"] in gating, "failed": [], "inconclusive": []})
        if s["verdict"] == "FAIL":
            g["failed"].append(s["step"])
        elif s["verdict"] == "INCONCLUSIVE":
            g["inconclusive"].append(f"{s['step']}: {s.get('why')}")
    for g in groups.values():
        g["status"] = "FAIL" if g["failed"] else ("INCONCLUSIVE" if g["inconclusive"] else "pass")
    report["groups"] = groups
    name = "report-first-focus.json" if opts["first-focus"] else "report.json"
    json.dump(report, open(os.path.join(out, name), "w"), ensure_ascii=False, indent=1)
    for k, g in groups.items():
        print(f"{k}: {g['status']}{'' if g['gating'] else ' (record)'}")

gate = [g for g in report["groups"].values() if g["gating"]]
if any(g["status"] == "FAIL" for g in gate):
    sys.exit(1)
if any(g["status"] == "INCONCLUSIVE" for g in gate):
    print("INCONCLUSIVE, not green — re-run")
    sys.exit(2)
sys.exit(0)
