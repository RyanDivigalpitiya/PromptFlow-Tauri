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

  calibrate   the page's view of the pointer (the F10 dump's last pointer) against screen points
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

Every drag is read twice from the app's own F10 dump — mid-drag, with the button still down (the
ghost, the live selection, the marker, the growing width: the moves reached the gesture), and
after the release (what it committed) (`dom` lines in spike.jsonl:
row ids, rects and flags — never text), and the report also counts the pointer events the page
saw (pointerdown by pointerType, pointercancel, compat mousedown). Evidence lands in the out
directory: report.json, spike.jsonl, a screenshot per step. Exit 0 when every step passed.

Rails: a physical device's id is refused; refuses while Simulator.app runs (this never opens
it); unsets inherited SIMCTL_CHILD_*; refuses an app that is not the mobile bundle; uninstalls
the app at the end, on a failure too. Never touches the pasteboard or the network.
"""
import json, os, plistlib, subprocess, sys, time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BUNDLE = "com.ryandiv.promptflow-mobile"
udid = sys.argv[1] if len(sys.argv) > 1 else "90246A0F-7BF0-4713-A9A5-B542E2FFD926"
out = sys.argv[2] if len(sys.argv) > 2 else os.path.join(ROOT, "target", "sim-pointer", time.strftime("%Y%m%d-%H%M%S"))
app = os.environ.get("PF_SIM_APP") or sys.exit("set PF_SIM_APP to a debug simulator build")

def die(msg):
    sys.exit(f"sim-pointer-pass: {msg}")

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

# One pointer position across every call: the pointer is homed once, at the start.
os.environ["SIMKEYS_MOUSE"] = os.path.join(out, "mouse-at")
if os.path.exists(os.environ["SIMKEYS_MOUSE"]):
    os.remove(os.environ["SIMKEYS_MOUSE"])

def sim(*steps):
    subprocess.run([simkeys, udid, *[str(s) for s in steps]], check=True)

def simctl(*a, check=True, env=None):
    return subprocess.run(["xcrun", "simctl", *a], check=check, capture_output=True, text=True, env=env)

report = {"app": app, "udid": udid, "steps": {}, "events": {}}
log_path = None

def lines():
    if not log_path or not os.path.exists(log_path):
        return []
    return [json.loads(l) for l in open(log_path).read().splitlines() if l.strip()]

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

def drag(x1, y1, x2, y2):
    """Press at (x1, y1), glide to (x2, y2) and read F10 there with the button still DOWN — the
    live half of a gesture (a ghost, a marker, a growing width) — then release. Returns that
    mid-drag dump."""
    sim(f"mmove:{x1},{y1}", "sleep:120", "mdown", "sleep:150", f"mmove:{x2},{y2}", "sleep:300")
    mid = dump()
    sim("sleep:100", "mup", "sleep:1000")
    return mid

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
    sim("f9", "sleep:300", "mouse", "mmove:516,688", "sleep:300")
    d = dump()
    p = d["gest"]["pointer"]
    if not p or p["type"] != "mouse":
        die(f"the page saw no mouse pointer after the move: {p}")
    ox, oy = 516 - p["x"], 688 - p["y"]
    report["calibration"] = {"pointer": p, "offset": [ox, oy], "viewport": [d["w"], d["h"]]}
    print(f"calibrated: page = screen − ({ox:.1f}, {oy:.1f}); pointer {p}")
    start = len(lines())

    def scr(x, y):
        return round(x + ox, 1), round(y + oy, 1)

    def rows(dd):
        return {r["id"]: r for r in dd["gest"]["rows"]}

    def order(dd):
        return [r["id"] for r in dd["gest"]["rows"]]

    # ---- click: tick an open checkbox and untick it ------------------------------------------
    d = dump()
    leaf = next(r for r in d["gest"]["rows"] if r["kind"] == "checkbox" and r["depth"] == 2 and r["done"] is False)
    gx, gy = scr(*centre(leaf["glyph"]))
    sim(f"mmove:{gx},{gy}", "sleep:150", "mdown", "sleep:80", "mup", "sleep:700")
    ticked = rows(dump()).get(leaf["id"], {}).get("done")
    sim(f"mmove:{gx},{gy}", "sleep:150", "mdown", "sleep:80", "mup", "sleep:700")
    unticked = rows(dump()).get(leaf["id"], {}).get("done")
    step("click", ticked is True and unticked is False, node=leaf["id"], ticked=ticked, unticked=unticked)

    # ---- drill: a still click on a bullet's glyph, then back out ------------------------------
    d = dump()
    bullet = next(r for r in d["gest"]["rows"] if r["kind"] == "bulletPoint" and r["depth"] == 1)
    gx, gy = scr(*centre(bullet["glyph"]))
    sim(f"mmove:{gx},{gy}", "sleep:150", "mdown", "sleep:80", "mup", "sleep:900")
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
    mid = drag(gx, gy, tx, ty)
    after = order(dump())
    moved_down = src["id"] in after and after.index(src["id"]) > before.index(src["id"])
    step("glyph drag", mid["gest"]["ghost"] and moved_down, node=src["id"], ghost=mid["gest"]["ghost"], was=before.index(src["id"]), now=after.index(src["id"]) if src["id"] in after else None)

    # ---- sweep: from a note's text across two more rows ----------------------------------------
    d = dump()
    notes = [r for r in d["gest"]["rows"] if r["depth"] == 2 and r["text"]]
    a, c = notes[5], notes[7]
    ax, ay = scr(a["text"]["x"] + 12, a["text"]["y"] + a["text"]["h"] / 2)
    cx, cy = scr(a["text"]["x"] + 60, c["row"]["y"] + c["row"]["h"] / 2)
    mid = drag(ax, ay, cx, cy)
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
        mid = drag(hx, hy, tx, ty)
        now = [m["id"] for m in dump()["gest"]["pane"]["members"]]
        step("handle", mid["gest"]["pane"]["marker"] and now[:2] == [second["id"], first["id"]], marker=mid["gest"]["pane"]["marker"], was=[first["id"], second["id"]], now=now)
    else:
        step("handle", False, reason="no two pinned rows")

    # ---- grip: 120 points wider ------------------------------------------------------------------
    d = dump()
    pane = d["gest"]["pane"]
    w0 = pane["shell"]["w"]
    gx, gy = scr(*centre(pane["grip"]))
    mid = drag(gx, gy, gx + 120, gy)
    w1 = dump()["gest"]["pane"]["shell"]["w"]
    live_w = mid["gest"]["pane"]["shell"]["w"]
    step("grip", "resizing" in mid["gest"]["pane"]["cls"].split() and abs((live_w - w0) - 120) <= 3 and abs((w1 - w0) - 120) <= 3, before=w0, live=live_w, after=w1)

    # ---- right-click, then a glyph drag -----------------------------------------------------------
    d = dump()
    notes = [r for r in d["gest"]["rows"] if r["depth"] == 2 and r["kind"] == "checkbox"]
    src, below = notes[1], notes[3]
    before = order(d)
    rx, ry = scr(src["row"]["x"] + src["row"]["w"] - 40, src["row"]["y"] + src["row"]["h"] / 2)
    sim(f"mmove:{rx},{ry}", "sleep:150", "mrdown", "sleep:80", "mrup", "sleep:600", "escape", "sleep:400")
    gx, gy = scr(*centre(src["glyph"]))
    tx, ty = scr(src["glyph"]["x"] + src["glyph"]["w"] / 2, below["row"]["y"] + below["row"]["h"] * 0.8)
    mid = drag(gx, gy, tx, ty)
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
finally:
    if log_path and os.path.exists(log_path):
        subprocess.run(["cp", log_path, os.path.join(out, "spike.jsonl")])
    simctl("terminate", udid, BUNDLE, check=False)
    simctl("uninstall", udid, BUNDLE, check=False)
    json.dump(report, open(os.path.join(out, "report.json"), "w"), indent=1)
    print(f"evidence: {out}")

failed = [k for k, v in report["steps"].items() if not v["ok"]]
print(f"{len(report['steps']) - len(failed)}/{len(report['steps'])} steps passed" + (f"; FAILED: {', '.join(failed)}" if failed else ""))
sys.exit(1 if failed else 0)
