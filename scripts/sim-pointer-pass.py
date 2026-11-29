#!/usr/bin/env python3
"""The Phase 10 POINTER pass in the iPad simulator, unattended: the four gestures driven by a
MOUSE — what the iPad's trackpad is to a web page (pointerType "mouse", measured on the real
iPad at gate 1) — never by a finger.

Usage:  PF_SIM_APP=<a DEBUG simulator .app built from a worktree> \\
          python3 scripts/sim-pointer-pass.py [udid] [out-dir]

Phase 10 moved the reorder drag, the multi-select sweep, the focus pane's handle and the resize
grip from mouse events onto pointer events, and the trackpad is the one iOS input that change
really reaches (a finger still arrives through the compat mousedown, as before). So the plan's
rule — no Phase 10 build reaches the iPad until a simulator pointer pass shows parity — is this
script, run on a build from before Phase 10 and on one from after it, with the two reports
compared. It installs the app fresh, launches it with the spike harness on and the demo seed
(~11k nodes: Project 0 ▸ Task 0.0 ▸ Note 0.0.0…9, every fourth note done), and then, with the
mouse that `scripts/simkeys.swift` adds to the simulator (SimulatorHID's virtual mouse service):

  calibrate   where the page sits on the screen, from a FINGER's tap (absolute: it never depends
              on where the mouse is), then the mouse homed into a corner and CHECKED — at a known
              point, and moved by a known step, each within a pixel — re-homed up to three times,
              and the pass refused (exit 2) if it still disagrees
  click       a still click on an open checkbox's glyph ticks it; a second unticks it
  drill       a still click on a bullet's glyph drills into it (⌘[ back out)
  tap         a FINGER's tap on a checkbox's glyph ticks it and a second unticks it, and a tap on a
              bullet's glyph drills — the compat path, which Phase 10 leaves as it was
  glyph drag  a note's glyph dragged two rows down moves the note there
  sweep       a press on a note's text dragged across two more rows selects them as nodes
  pin         (setup, by keys: two notes pinned with ⌘⇧F; the pane is open in the sidebar)
  handle      the pane's second row dragged by its handle above the first reorders the pane
  grip        the sidebar's grip dragged 120 points right widens it, and it stays wider
  right-click a secondary click, then a glyph drag: the drag still works

Every press is AIMED, not dead-reckoned: the mouse's moves are relative, and on a second pass in
a row the simulator's virtual mouse was seen to drift — calibration exact, then every press off
by a constant (+48, +102 page px) and the moves scaled to 80–89% (the Phase 2 review, V1) — so a
press goes down only once the page's own view of the pointer (F10's `gest.pointer`) says it is on
the target, within a pixel; when it is not, simkeys is told where the pointer really rests and
moves it again (and a drag is settled the same way with the button held). A pointer that will not
settle aborts the pass as INCONCLUSIVE (exit 2), never as a failed step. report.json's `aim`
says how many presses needed correcting and by how much.

The glide's ARRIVAL, not only where the pointer rests (the Phase 12 fix round's finding, as
scripts/sim-touch-check.sh's `mouse_home` judges it since b5a961e): after a glide stops, iPadOS
sometimes moves the pointer again on its own, along y only and back the way the glide came — at the
sweep's start, over a note's text, from page y 243 to 239 about 150 ms after every glide got there,
which corrected into the same move six times and made the pass INCONCLUSIVE twice running on
2026-11-29. So a reading off the target is read again until the pointer is still, and then the
glide that put it there is judged on the moves the page recorded: it ARRIVED when the furthest point
it reached along its own path (the first move recorded there, once it was under way) lies within
the aim's pixel of the target, and the pointer's x at rest is still the target's. Such an arrival
is accepted for a PRESS only when the press has an element of its own (`within`: the glyph, the
text, the handle, the grip, the row) and the place iPadOS moved the pointer to is still inside it:
the press goes there, where a real trackpad's would, and simkeys is told where the pointer rests.
A drag's END has no element (where a drop lands depends on where in a row it is), so it is still
judged where the pointer rests. And every press is checked where it LANDED: the page's own
pointerdown must lie inside the press's element, or the pass gives no verdict (exit 2). The
calibration's homes are judged by their arrival the same way (the same move made two of three
homes disagree with the finger, by 7.8 and 15.8 px, on 2026-11-29). report.json's `aim` lists each accepted
arrival (`drifts`) and each press's landing (`landed`).

Every drag is read twice from the app's own F10 dump — mid-drag, with the button still down (the
ghost, the live selection, the marker, the growing width: the moves reached the gesture), and
after the release (what it committed) (`dom` lines in spike.jsonl:
row ids, rects and flags — never text), and the report also counts the pointer events the page
saw (pointerdown by pointerType, pointercancel, compat mousedown). Evidence lands in the out
directory: report.json, spike.jsonl, a screenshot per step. Exit 0 when every step passed, 1 when
a step failed, 2 when the harness could not trust its own pointer (no verdict on the app).

Rails: a physical device's id is refused; refuses while Simulator.app runs (this never opens
it); unsets inherited SIMCTL_CHILD_*; refuses an app that is not the mobile bundle; uninstalls
the app at the end, on a failure too. Never touches the pasteboard or the network.
"""
import json, math, os, plistlib, subprocess, sys, time


def nl_lines(text):
    """Lines split on "\n" ONLY. str.splitlines() also breaks at U+2028 / U+2029 (and \x1c-\x1e, \x85),
    which JSON.stringify leaves raw inside a spike.jsonl record, so a record holding one was cut
    into two unparsable halves and silently dropped."""
    ls = text.split("\n")
    if ls and ls[-1] == "":
        ls.pop()
    return ls

# ---- the arrival judgement (pure; src/spike/pointerPass.test.ts lifts this block out and runs it) ----
def glide_arrival(moves, start, target, rest, tol):
    """Did the glide from `start` to `target` ARRIVE there, even if the pointer has since moved on?

    `moves` are the mouse's recorded pointermoves since the glide began, as (x, y) page px (rounded
    to the pixel, at most one per 50 ms: the recorder's); `rest` is where the page sees the pointer
    now (exact); `tol` is the aim's tolerance. After a glide stops, iPadOS sometimes moves the
    pointer on its own, along y only and back the way it came, so `rest` must keep the target's x.
    The glide's arrival is the FIRST move recorded at the furthest point the moves reach along the
    glide's own direction, counted once the glide is under way (a move more than a pixel past
    `start`: moves an earlier rest left behind are not the glide's). A glide stops at its end, and a
    move back the way it came is never further along; a move on PAST the end makes that place the
    "arrival", judged as the rest place would be. The arrival must be at the rest's x (to the
    recorder's rounding, since iPadOS's move changes y alone), so a move the recorder kept from the
    middle of a glide never stands in for its end, and within `tol` of the target on each axis, as a
    pointer at rest must be. For a glide that moves x this is the touch check's `glide-end` (the
    first move at the final x after a move off it, held to that check's own tolerance); unlike that
    one it also judges a glide along y alone, which is what a correction after iPadOS's move is. A
    recorded move is rounded, so it never places a press: the pass presses where the pointer RESTS,
    inside the press's element, and checks where the press landed. Returns None when no glide can
    be judged (no rest, the rest's x moved, no path to speak of, nothing under way), else
    {"arrived": [x, y], "ok": bool}."""
    if rest is None or abs(rest[0] - target[0]) > tol:
        return None
    dx, dy = target[0] - start[0], target[1] - start[1]
    span = math.hypot(dx, dy)
    if span < 2:
        return None
    ux, uy = dx / span, dy / span
    best = None
    under_way = False
    for x, y in moves:
        along = (x - start[0]) * ux + (y - start[1]) * uy
        if not under_way:
            if along <= 1:
                continue
            under_way = True
        if best is None or along > best[0]:
            best = (along, x, y)
    if best is None:
        return None
    _, ax, ay = best
    return {"arrived": [ax, ay], "ok": abs(ax - rest[0]) <= 0.5 and abs(ax - target[0]) <= tol and abs(ay - target[1]) <= tol}


def inside(p, r, inset=0.5):
    """Point `p` inside rect `r` ({x, y, w, h}), at least `inset` in from its edges."""
    return r["x"] + inset <= p[0] <= r["x"] + r["w"] - inset and r["y"] + inset <= p[1] <= r["y"] + r["h"] - inset
# ---- end of the arrival judgement ----

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BUNDLE = "com.ryandiv.promptflow-mobile"
udid = sys.argv[1] if len(sys.argv) > 1 else "90246A0F-7BF0-4713-A9A5-B542E2FFD926"
out = sys.argv[2] if len(sys.argv) > 2 else os.path.join(ROOT, "target", "sim-pointer", time.strftime("%Y%m%d-%H%M%S"))
app = os.environ.get("PF_SIM_APP") or sys.exit("set PF_SIM_APP to a debug simulator build")

def die(msg):
    sys.exit(f"sim-pointer-pass: {msg}")

class Inconclusive(Exception):
    """The harness cannot trust where its own pointer is: no verdict on the app (exit 2)."""

# ---- rails ---------------------------------------------------------------------------------
if udid.startswith(("4ACFB26F", "4CE17E70", "00008")):
    die("that is a physical device — this pass runs only in a simulator")
if f"({udid})" not in subprocess.check_output(["xcrun", "simctl", "list", "devices"], text=True):
    die(f"no simulator {udid}")
if subprocess.run(["pgrep", "-x", "Simulator"], capture_output=True).returncode == 0:
    die("Simulator.app is running — quit it first; this pass drives the simulator headlessly")
info = plistlib.load(open(os.path.join(app, "Info.plist"), "rb"))
if info.get("CFBundleIdentifier") != BUNDLE:
    die(f"{app} is not the mobile bundle ({info.get('CFBundleIdentifier')})")
for k in [k for k in os.environ if k.startswith("SIMCTL_CHILD_")]:
    del os.environ[k]
os.makedirs(out, exist_ok=True)

simkeys = os.environ.get("SIMKEYS") or os.path.join(out, "simkeys")
if not os.environ.get("SIMKEYS"):
    subprocess.run(["swiftc", "-O", os.path.join(ROOT, "scripts/simkeys.swift"), "-o", simkeys], check=True)

# One pointer position across every call: simkeys keeps "x,y,buttons" here between calls, and
# the pass rewrites x,y whenever the page shows the pointer is elsewhere (`aim`).
MOUSE_AT = os.environ["SIMKEYS_MOUSE"] = os.path.join(out, "mouse-at")
if os.path.exists(MOUSE_AT):
    os.remove(MOUSE_AT)

# The simulator's screen in POINTS (simkeys' tap ratios are of it): the 13-inch iPad's 2064×2752
# screenshot pixels ÷ 2, or SIMKEYS_SCREEN's.
_px = (os.environ.get("SIMKEYS_SCREEN") or "2064x2752").split("x")
SCREEN_PT = (int(_px[0]) / 2, int(_px[1]) / 2)

def sim(*steps):
    subprocess.run([simkeys, udid, *[str(s) for s in steps]], check=True)

def simctl(*a, check=True, env=None):
    return subprocess.run(["xcrun", "simctl", *a], check=check, capture_output=True, text=True, env=env)

report = {"app": app, "udid": udid, "steps": {}, "events": {}}
log_path = None

def lines():
    if not log_path or not os.path.exists(log_path):
        return []
    return [json.loads(l) for l in nl_lines(open(log_path).read()) if l.strip()]

def dump():
    """F10, then the newest `dom` line."""
    n = len(lines())
    sim("f10")
    for _ in range(30):
        time.sleep(0.2)
        new = [e for e in lines()[n:] if e.get("type") == "dom"]
        if new:
            return new[-1]
    die("F10 wrote no dom line")

shots = 0
def shot(name):
    global shots
    shots += 1
    simctl("io", udid, "screenshot", os.path.join(out, f"{shots:02d}-{name}.png"), check=False)

def step(name, ok, **evidence):
    report["steps"][name] = {"ok": bool(ok), **evidence}
    print(f"{'ok' if ok else 'FAILED'}: {name} {json.dumps(evidence, ensure_ascii=False)[:300]}")
    shot(name)

def centre(r):
    return (r["x"] + r["w"] / 2, r["y"] + r["h"] / 2)

# ---- the pointer, closed-loop ----------------------------------------------------------------
# Screen point = page point + OFF (set by `calibrate`). AIM_TOL in points: a target is a rect's
# centre, and a press within a pixel of it is a press on it.
OFF = [0.0, 0.0]
AIM_TOL = 1.0
AIM_TRIES = 6
aims = {"presses": 0, "corrected": 0, "moves": 0, "worst": 0.0, "drifted": 0, "drifts": [], "landed": []}
presses = []  # each press: the spike line count before it, its element (page px) and its name

def set_mouse_at(x, y):
    """Tell simkeys where the pointer REALLY is (its next move starts from there), keeping the
    button mask it recorded."""
    mask = "0"
    try:
        parts = open(MOUSE_AT).read().strip().split(",")
        if len(parts) == 3:
            mask = parts[2]
    except OSError:
        pass
    with open(MOUSE_AT, "w") as f:
        f.write(f"{x},{y},{mask}")

def believed():
    """Where simkeys believes the pointer is (screen points; its next glide starts there), or None."""
    try:
        v = [float(t) for t in open(MOUSE_AT).read().strip().split(",")[:2]]
        return (v[0], v[1]) if len(v) == 2 else None
    except (OSError, ValueError):
        return None

def pointer_now():
    """The page's last pointer, in SCREEN points, if it was the mouse's; else None."""
    d = dump()
    p = d["gest"]["pointer"]
    if not p or p.get("type") != "mouse":
        return d, None
    return d, (p["x"] + OFF[0], p["y"] + OFF[1])

def rested(d, at):
    """The pointer read again until two readings in a row agree within half a point: iPadOS's own
    move after a glide (the module's docstring) takes 100–300 ms, and a correction from a reading
    taken during it starts from a place the pointer has already left — and misses (2026-11-29: a
    correction from y 240.1, the pointer by then at 239.4, landed at 242 for 243.5)."""
    for _ in range(3):
        d2, at2 = pointer_now()
        if at2 is None:
            return d, at
        if max(abs(at2[0] - at[0]), abs(at2[1] - at[1])) <= 0.5:
            return d2, at2
        d, at = d2, at2
    return d, at

def arrival(since, start, target, at):
    """`glide_arrival` over the mouse's moves the page recorded after spike line `since`, for the
    glide from `start` to `target` with the pointer now at `at` (all SCREEN points)."""
    moves = [(e["x"], e["y"]) for e in lines()[since:] if e.get("type") == "pointermove" and e.get("pointerType") == "mouse"]
    page = lambda p: (p[0] - OFF[0], p[1] - OFF[1])
    return glide_arrival(moves, page(start), page(target), page(at), AIM_TOL)

def settle(x, y, what, held=False, since=None, start=None, within=None):
    """The pointer onto (x, y), checked on the page and corrected until it is there. Returns the
    dump that showed it there (the mid-drag dump, when `held`). A reading off the target is read
    again until the pointer is still; then, for a press with an element of its own (`within`, a
    SCREEN rect) whose last glide (from `start`, its moves recorded after spike line `since`)
    ARRIVED on the target, a pointer iPadOS has since moved along y but kept inside that element is
    where the press goes (as a real trackpad's would): simkeys is told so and the move recorded in
    `aim.drifts`. Anything else is corrected from where the pointer rests."""
    for attempt in range(AIM_TRIES):
        d, at = pointer_now()
        if at is None:
            # The last pointer the page saw was a finger's (or nothing moved): nudge the mouse so
            # it reports itself, and look again.
            sim(f"mmove:{x + 3},{y + 3}", "sleep:80", f"mmove:{x},{y}", "sleep:150")
            since = start = None
            continue
        off = max(abs(at[0] - x), abs(at[1] - y))
        if attempt == 0:
            aims["worst"] = max(aims["worst"], round(off, 1))
        if off > AIM_TOL:
            d, at = rested(d, at)
            off = max(abs(at[0] - x), abs(at[1] - y))
        if off <= AIM_TOL:
            if attempt > 0:
                aims["corrected"] += 1
            return d
        if within is not None and since is not None and start is not None:
            j = arrival(since, start, (x, y), at)
            if j and j["ok"] and inside(at, within):
                set_mouse_at(*at)
                aims["drifted"] += 1
                aims["drifts"].append({"what": what, "target": [round(x - OFF[0], 2), round(y - OFF[1], 2)], "arrived": j["arrived"], "rest": [round(at[0] - OFF[0], 2), round(at[1] - OFF[1], 2)]})
                print(f"aim: {what}: the glide arrived at {j['arrived']} (want ({x - OFF[0]:.1f}, {y - OFF[1]:.1f})); iPadOS then moved the pointer to ({at[0] - OFF[0]:.1f}, {at[1] - OFF[1]:.1f}), still on it")
                if attempt > 0:
                    aims["corrected"] += 1
                return d
        aims["moves"] += 1
        set_mouse_at(*at)
        since, start = len(lines()), at
        sim(f"mmove:{x},{y}", "sleep:150" if not held else "sleep:250")
    raise Inconclusive(f"the pointer would not settle on {what} at ({x:.1f}, {y:.1f}) in {AIM_TRIES} tries")

def aim(x, y, what, within=None):
    """Glide to (x, y) and make sure the pointer is there before anything is pressed. `within`
    (SCREEN) is the element the press is for."""
    aims["presses"] += 1
    start, since = believed(), len(lines())
    sim(f"mmove:{x},{y}", "sleep:150")
    return settle(x, y, what, since=since, start=start, within=within)

def pressed(what, within):
    """Remember a press about to go down — the spike line count and its element in PAGE px — so the
    end of the pass can check where it landed."""
    presses.append({"what": what, "since": len(lines()), "within": {"x": within["x"] - OFF[0], "y": within["y"] - OFF[1], "w": within["w"], "h": within["h"]}})

def click(x, y, what, within, button="m"):
    aim(x, y, what, within)
    pressed(what, within)
    sim(f"{button}down", "sleep:80", f"{button}up")

def drag(x1, y1, x2, y2, what, within):
    """Press at (x1, y1) — on `within`, the element the press is for — glide to (x2, y2) and read
    F10 there with the button still DOWN — the live half of a gesture (a ghost, a marker, a growing
    width) — then release. Both ends are aimed: the press only once the pointer is on (x1, y1), the
    release only once it is on (x2, y2), corrected with the button held (a drag's end has no element:
    it is judged where the pointer rests). Returns that mid-drag dump."""
    aim(x1, y1, f"{what}'s start", within)
    pressed(f"{what}'s start", within)
    sim("mdown", "sleep:150", f"mmove:{x2},{y2}", "sleep:300")
    mid = settle(x2, y2, f"{what}'s end", held=True)
    sim("sleep:100", "mup", "sleep:1000")
    return mid

def landings():
    """Where every press LANDED: the first mouse pointerdown the page recorded after it — inside the
    press's element (a pixel's slack for the recorder's rounding), or the pass has no verdict."""
    seen = lines()
    out = []
    for p in presses:
        down = next((e for e in seen[p["since"]:] if e.get("type") == "pointerdown" and e.get("pointerType") == "mouse"), None)
        r = p["within"]
        at = [down["x"], down["y"]] if down else None
        ok = at is not None and r["x"] - 1 <= at[0] <= r["x"] + r["w"] + 1 and r["y"] - 1 <= at[1] <= r["y"] + r["h"] + 1
        out.append({"what": p["what"], "at": at, "hit": down and down.get("hit"), "inside": ok if at else None})
    return out

HOME = (400.0, 0.0)  # simkeys' `mouse` leaves the pointer here (screen points), after its corner clamp

def calibrate():
    """Where the page sits on the screen, from a finger; then the mouse homed and checked — at a
    known point and moved by a known step — re-homed up to three times; refused if it still
    disagrees. A run must never report a step failed because its own pointer was elsewhere. Each
    check is judged by the glide's ARRIVAL as a press's is (the touch check's mouse_home, b5a961e):
    the drift iPadOS adds after a glide is real motion, so after it simkeys is told where the
    pointer rests and the step is judged from there."""
    # 1. A finger's tap on the TopBar's bare middle (a tap there does nothing): its position is
    #    absolute — a screen ratio — so the page's view of it gives the page's offset exactly.
    rx, ry = 0.30, 0.04
    tx, ty = rx * SCREEN_PT[0], ry * SCREEN_PT[1]
    sim(f"tap:{rx},{ry}", "sleep:700")
    p = dump()["gest"]["pointer"]
    if not p or p.get("type") != "touch":
        raise Inconclusive(f"the calibration tap never reached the page: {p}")
    OFF[0], OFF[1] = tx - p["x"], ty - p["y"]
    cal = {"finger": {"screen": [round(tx, 2), round(ty, 2)], "page": [p["x"], p["y"]]}, "offset": [round(OFF[0], 2), round(OFF[1], 2)], "homes": []}
    # 2. The mouse: home it (re-add the service, clamp it into the top-left corner), glide to A
    #    and then by a known step to B, and read both on the page. Both must agree with the
    #    finger to a pixel: A says the homing is where simkeys thinks, B that a move is 1:1.
    #    `got` is where a glide arrived (the pointer's place, or its recorded arrival after
    #    iPadOS moved it on) and `rest` where the pointer then rests.
    def check(target, since, start):
        d, at = pointer_now()
        if at is None:
            return None, None
        if max(abs(at[0] - target[0]), abs(at[1] - target[1])) > AIM_TOL:
            d, at = rested(d, at)
        if max(abs(at[0] - target[0]), abs(at[1] - target[1])) <= AIM_TOL:
            return at, at
        j = arrival(since, start, target, at)
        if j and j["ok"]:
            return (j["arrived"][0] + OFF[0], j["arrived"][1] + OFF[1]), at
        return at, at
    A, B = (516.0, 688.0), (716.0, 488.0)
    r2 = lambda p: p and [round(p[0], 2), round(p[1], 2)]
    for home in range(1, 4):
        if os.path.exists(MOUSE_AT):
            os.remove(MOUSE_AT)
        n = len(lines())
        sim("mouse", "sleep:300", f"mmove:{A[0]},{A[1]}", "sleep:300")
        at_a, rest_a = check(A, n, HOME)
        # The step's glide starts where the pointer rests; simkeys starts it from where it believes
        # that is — A, or the rest place it is told of after a drift.
        if at_a and rest_a != at_a:
            set_mouse_at(*rest_a)
        from_b = rest_a if at_a and rest_a != at_a else A
        n = len(lines())
        sim(f"mmove:{B[0]},{B[1]}", "sleep:300")
        # Where the step should land: the place it started from (rest_a) plus the step simkeys sent.
        want_b = rest_a and (rest_a[0] + B[0] - from_b[0], rest_a[1] + B[1] - from_b[1])
        at_b, rest_b = check(want_b, n, rest_a) if want_b else (None, None)
        if at_b and rest_b != at_b:
            set_mouse_at(*rest_b)
        rec = {"a": r2(at_a), "b": r2(at_b)}
        if rest_a != at_a or rest_b != at_b:
            rec.update(rest_a=r2(rest_a), rest_b=r2(rest_b))
        cal["homes"].append(rec)
        if at_a and at_b:
            err_a = max(abs(at_a[0] - A[0]), abs(at_a[1] - A[1]))
            step = (at_b[0] - rest_a[0], at_b[1] - rest_a[1])
            err_step = max(abs(step[0] - (B[0] - from_b[0])), abs(step[1] - (B[1] - from_b[1])))
            rec.update(err_home=round(err_a, 2), err_step=round(err_step, 2))
            if err_a <= AIM_TOL and err_step <= AIM_TOL:
                report["calibration"] = cal
                drift = " (each judged by the glide's arrival; iPadOS then moved the pointer on its own)" if "rest_a" in rec else ""
                print(f"calibrated: page = screen − ({OFF[0]:.1f}, {OFF[1]:.1f}) by a finger; the mouse homed and moved 1:1 (home {home}){drift}")
                return
        print(f"calibration: the mouse disagrees with the finger ({json.dumps(rec)}) — homing again")
    report["calibration"] = cal
    raise Inconclusive(f"inconsistent calibration after 3 homes: {json.dumps(cal['homes'])}")

try:
    # ---- a fresh install, the spike on, the demo outline ------------------------------------
    simctl("terminate", udid, BUNDLE, check=False)
    simctl("uninstall", udid, BUNDLE, check=False)
    simctl("install", udid, app)
    env = dict(os.environ, SIMCTL_CHILD_PROMPTFLOW_SPIKE="1", SIMCTL_CHILD_PROMPTFLOW_DEMO_SEED="1")
    simctl("launch", udid, BUNDLE, env=env)
    container = simctl("get_app_container", udid, BUNDLE, "data").stdout.strip()
    log_path = os.path.join(container, "Library/Application Support", BUNDLE, "spike.jsonl")
    for _ in range(100):
        if any(e.get("type") == "session" for e in lines()):
            break
        time.sleep(0.3)
    else:
        die("the app never logged a spike session (is it a debug build?)")
    time.sleep(3)
    sim("f9", "sleep:300")
    calibrate()
    ox, oy = OFF
    start = len(lines())

    def scr(x, y):
        return round(x + ox, 1), round(y + oy, 1)

    def scr_rect(r):
        """A page rect on the screen: the element a press is for (`within`)."""
        return {"x": r["x"] + ox, "y": r["y"] + oy, "w": r["w"], "h": r["h"]}

    def rows(dd):
        return {r["id"]: r for r in dd["gest"]["rows"]}

    def order(dd):
        return [r["id"] for r in dd["gest"]["rows"]]

    # ---- click: tick an open checkbox and untick it ------------------------------------------
    d = dump()
    leaf = next(r for r in d["gest"]["rows"] if r["kind"] == "checkbox" and r["depth"] == 2 and r["done"] is False)
    gx, gy = scr(*centre(leaf["glyph"]))
    click(gx, gy, "an open checkbox's glyph", scr_rect(leaf["glyph"]))
    sim("sleep:700")
    ticked = rows(dump()).get(leaf["id"], {}).get("done")
    click(gx, gy, "the ticked checkbox's glyph", scr_rect(leaf["glyph"]))
    sim("sleep:700")
    unticked = rows(dump()).get(leaf["id"], {}).get("done")
    step("click", ticked is True and unticked is False, node=leaf["id"], ticked=ticked, unticked=unticked)

    # ---- drill: a still click on a bullet's glyph, then back out ------------------------------
    d = dump()
    bullet = next(r for r in d["gest"]["rows"] if r["kind"] == "bulletPoint" and r["depth"] == 1)
    gx, gy = scr(*centre(bullet["glyph"]))
    click(gx, gy, "a bullet's glyph", scr_rect(bullet["glyph"]))
    sim("sleep:900")
    drilled = dump()["gest"]["drill"]
    sim("cmd+[", "sleep:900")
    back = dump()["gest"]["drill"]
    step("drill", drilled == bullet["id"] and back is None, node=bullet["id"], drilled=drilled, back=back)

    # ---- a FINGER: a tap still ticks and drills — the compat mousedown, unchanged by design -----
    # (`tappx:` is in screenshot pixels: the 13-inch iPad's points × 2.)
    d = dump()
    leaf = next(r for r in d["gest"]["rows"] if r["kind"] == "checkbox" and r["depth"] == 2 and r["done"] is False)
    gx, gy = scr(*centre(leaf["glyph"]))
    sim(f"tappx:{gx * 2},{gy * 2}", "sleep:900")
    ticked = rows(dump()).get(leaf["id"], {}).get("done")
    sim(f"tappx:{gx * 2},{gy * 2}", "sleep:900")
    unticked = rows(dump()).get(leaf["id"], {}).get("done")
    step("tap", ticked is True and unticked is False, node=leaf["id"], ticked=ticked, unticked=unticked)
    d = dump()
    bullet = next(r for r in d["gest"]["rows"] if r["kind"] == "bulletPoint" and r["depth"] == 1)
    gx, gy = scr(*centre(bullet["glyph"]))
    sim(f"tappx:{gx * 2},{gy * 2}", "sleep:900")
    drilled = dump()["gest"]["drill"]
    sim("cmd+[", "sleep:900")
    back = dump()["gest"]["drill"]
    step("tap drill", drilled == bullet["id"] and back is None, node=bullet["id"], drilled=drilled, back=back)

    # ---- glyph drag: a note two rows down, under the same task ---------------------------------
    d = dump()
    notes = [r for r in d["gest"]["rows"] if r["depth"] == 2 and r["kind"] == "checkbox"]
    src, below = notes[2], notes[4]
    before = order(d)
    gx, gy = scr(*centre(src["glyph"]))
    tx, ty = scr(src["glyph"]["x"] + src["glyph"]["w"] / 2, below["row"]["y"] + below["row"]["h"] * 0.8)
    mid = drag(gx, gy, tx, ty, "the glyph drag", scr_rect(src["glyph"]))
    after = order(dump())
    moved_down = src["id"] in after and after.index(src["id"]) > before.index(src["id"])
    step("glyph drag", mid["gest"]["ghost"] and moved_down, node=src["id"], ghost=mid["gest"]["ghost"], was=before.index(src["id"]), now=after.index(src["id"]) if src["id"] in after else None)

    # ---- sweep: from a note's text across two more rows ----------------------------------------
    d = dump()
    notes = [r for r in d["gest"]["rows"] if r["depth"] == 2 and r["text"]]
    a, c = notes[5], notes[7]
    ax, ay = scr(a["text"]["x"] + 12, a["text"]["y"] + a["text"]["h"] / 2)
    cx, cy = scr(a["text"]["x"] + 60, c["row"]["y"] + c["row"]["h"] / 2)
    mid = drag(ax, ay, cx, cy, "the sweep", scr_rect(a["text"]))
    live = [r["id"] for r in mid["gest"]["rows"] if r["selected"]]
    sel = [r["id"] for r in dump()["gest"]["rows"] if r["selected"]]
    sim("escape", "sleep:500")
    cleared = [r["id"] for r in dump()["gest"]["rows"] if r["selected"]]
    step("sweep", len(live) >= 2 and live == sel and a["id"] in sel and not cleared, live=live, selected=sel, after_escape=cleared)

    # ---- pin two notes (keys), the pane open in the sidebar ------------------------------------
    sim("f12", "sleep:400", "cmd+shift+f", "sleep:400", "down", "sleep:300", "down", "sleep:300", "cmd+shift+f", "sleep:500", "f11", "sleep:300")
    d = dump()
    pane = d["gest"]["pane"]
    if pane and " open" not in f" {pane['cls']} ":
        sim("alt+shift+f", "sleep:800")
        d = dump()
        pane = d["gest"]["pane"]
    members = pane["members"] if pane else []
    step("pin", pane is not None and len(members) >= 2 and "open" in pane["cls"].split(), members=[m["id"] for m in members], cls=pane and pane["cls"])

    # ---- handle: the second row above the first -------------------------------------------------
    if len(members) >= 2:
        first, second = members[0], members[1]
        hx, hy = scr(*centre(second["handle"]))
        tx, ty = scr(hx - ox, first["row"]["y"] + 3)
        mid = drag(hx, hy, tx, ty, "the handle drag", scr_rect(second["handle"]))
        now = [m["id"] for m in dump()["gest"]["pane"]["members"]]
        step("handle", mid["gest"]["pane"]["marker"] and now[:2] == [second["id"], first["id"]], marker=mid["gest"]["pane"]["marker"], was=[first["id"], second["id"]], now=now)
    else:
        step("handle", False, reason="no two pinned rows")

    # ---- grip: 120 points wider ------------------------------------------------------------------
    d = dump()
    pane = d["gest"]["pane"]
    w0 = pane["shell"]["w"]
    gx, gy = scr(*centre(pane["grip"]))
    mid = drag(gx, gy, gx + 120, gy, "the grip drag", scr_rect(pane["grip"]))
    w1 = dump()["gest"]["pane"]["shell"]["w"]
    live_w = mid["gest"]["pane"]["shell"]["w"]
    step("grip", "resizing" in mid["gest"]["pane"]["cls"].split() and abs((live_w - w0) - 120) <= 3 and abs((w1 - w0) - 120) <= 3, before=w0, live=live_w, after=w1)

    # ---- right-click, then a glyph drag -----------------------------------------------------------
    d = dump()
    notes = [r for r in d["gest"]["rows"] if r["depth"] == 2 and r["kind"] == "checkbox"]
    src, below = notes[1], notes[3]
    before = order(d)
    rx, ry = scr(src["row"]["x"] + src["row"]["w"] - 40, src["row"]["y"] + src["row"]["h"] / 2)
    click(rx, ry, "a row's end (the secondary click)", scr_rect(src["row"]), button="mr")
    sim("sleep:600", "escape", "sleep:400")
    gx, gy = scr(*centre(src["glyph"]))
    tx, ty = scr(src["glyph"]["x"] + src["glyph"]["w"] / 2, below["row"]["y"] + below["row"]["h"] * 0.8)
    mid = drag(gx, gy, tx, ty, "the drag after a right-click", scr_rect(src["glyph"]))
    after = order(dump())
    step("right-click then drag", mid["gest"]["ghost"] and src["id"] in after and after.index(src["id"]) > before.index(src["id"]), node=src["id"], was=before.index(src["id"]), now=after.index(src["id"]) if src["id"] in after else None)

    # ---- what the page saw -------------------------------------------------------------------------
    seen = lines()[start:]
    downs = [e for e in seen if e.get("type") == "pointerdown"]
    report["events"] = {
        "pointerdown": {t: sum(1 for e in downs if e.get("pointerType") == t) for t in sorted({e.get("pointerType") for e in downs})},
        "secondary": sum(1 for e in downs if e.get("button") == 2),
        "pointercancel": sum(1 for e in seen if e.get("type") == "pointercancel"),
        "mousedown": sum(1 for e in seen if e.get("type") == "mousedown"),
    }
    print("events:", json.dumps(report["events"]))

    # ---- where every press landed: inside its own element, or no verdict ----------------------------
    aims["landed"] = landings()
    astray = [l for l in aims["landed"] if l["inside"] is False]
    if astray:
        raise Inconclusive("a press landed outside its target: " + "; ".join(f"{l['what']} at {l['at']} ({l['hit']})" for l in astray))
except Inconclusive as e:
    report["inconclusive"] = str(e)
    print(f"INCONCLUSIVE: {e} — the harness, not the app")
finally:
    report["aim"] = aims
    if log_path and os.path.exists(log_path):
        subprocess.run(["cp", log_path, os.path.join(out, "spike.jsonl")])
    simctl("terminate", udid, BUNDLE, check=False)
    simctl("uninstall", udid, BUNDLE, check=False)
    json.dump(report, open(os.path.join(out, "report.json"), "w"), indent=1)
    print(f"evidence: {out}")

print(f"aim: {aims['presses']} presses, {aims['corrected']} corrected ({aims['moves']} correcting moves), the worst first landing {aims['worst']} points off; {aims['drifted']} pressed where iPadOS moved the pointer after the glide arrived; {sum(1 for l in aims['landed'] if l['inside'])}/{len(aims['landed'])} presses seen landing on their targets")
if report.get("inconclusive"):
    print(f"no verdict: {report['inconclusive']}")
    sys.exit(2)
failed = [k for k, v in report["steps"].items() if not v["ok"]]
print(f"{len(report['steps']) - len(failed)}/{len(report['steps'])} steps passed" + (f"; FAILED: {', '.join(failed)}" if failed else ""))
sys.exit(1 if failed else 0)
