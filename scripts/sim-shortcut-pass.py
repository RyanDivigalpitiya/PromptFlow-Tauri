#!/usr/bin/env python3
"""Drive the spike's shortcut matrix through an iOS simulator, unattended.

Usage:  python3 scripts/sim-shortcut-pass.py <sim-udid> [out.json]

The app must be installed in that simulator with the spike on (PROMPTFLOW_SPIKE=1 once)
and running in the foreground, on a store with an outline in it: a mobile store starts
EMPTY (no welcome outline — it only ever joins), so launch it once with
PROMPTFLOW_DEMO_SEED=1 (SIMCTL_CHILD_PROMPTFLOW_DEMO_SEED=1 through `simctl launch`).
Without rows, F12 has no leaf to focus; the script stops and says so rather than report
"editor" results taken with nothing focused. For every distinct key signature in src/spike/matrix.ts
it sends the combination twice through scripts/simkeys.swift — once right after F12
(the harness focuses a plain leaf row's editor) and once right after F11 (the harness
drops focus) — then reads spike.jsonl back out of the app's container and reports, per
signature and context, whether the keydown reached the page and whether the page handled
it (preventDefault). Mobile plan, Phase 1 step 1.6(a) and Phase 3's check.

Not sent: combinations that are SYSTEM shortcuts on iPadOS 26 and would take the app off
screen mid-run (⌘H, ⌥⌘H, ⌘Q, ⌘W, ⌘M, ⌃⌘F). They are desktop menu-bar items, and the
report lists them as skipped. ⌘⇧3 / ⌘⇧4 (screenshots on iPadOS) are sent LAST.
"""
import json, os, re, subprocess, sys, time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
udid = sys.argv[1]
out_path = sys.argv[2] if len(sys.argv) > 2 else None
BUNDLE = "com.ryandiv.promptflow-mobile"

src = open(os.path.join(ROOT, "src/spike/matrix.ts")).read()
rows = re.findall(
    r'combo: "((?:[^"\\]|\\.)*)", key: "(?:[^"\\]|\\.)*", code: "([^"]+)", meta: (true|false), ctrl: (true|false), alt: (true|false), shift: (true|false), layer: "([^"]+)"',
    src,
)

def sig(code, m, c, a, s):
    return ("⌘" if m else "") + ("⌃" if c else "") + ("⌥" if a else "") + ("⇧" if s else "") + code

CODE_TO_KEY = {
    "Enter": "enter", "Escape": "escape", "Tab": "tab", "Backspace": "backspace",
    "Delete": "delete", "ArrowUp": "up", "ArrowDown": "down", "ArrowLeft": "left",
    "ArrowRight": "right", "Equal": "=", "Minus": "-", "BracketLeft": "[",
    "BracketRight": "]", "Quote": "'", "Backquote": "`", "Space": "space", "Comma": ",",
    "Period": ".", "Slash": "/", "NumpadAdd": "numpadadd", "NumpadSubtract": "numpadsubtract",
    "Numpad0": "numpad0", "NumpadEnter": "numpadenter",
}

def key_name(code):
    if code.startswith("Key"):
        return code[3:].lower()
    if code.startswith("Digit"):
        return code[5:]
    return CODE_TO_KEY.get(code)

SYSTEM = {"⌘KeyH", "⌘⌥KeyH", "⌘KeyQ", "⌘KeyW", "⌘KeyM", "⌘⌃KeyF"}
LAST = {"⌘⇧Digit3", "⌘⇧Digit4"}

sigs, layers, combos = [], {}, {}
for combo, code, m, c, a, s, layer in rows:
    m, c, a, s = (v == "true" for v in (m, c, a, s))
    k = sig(code, m, c, a, s)
    layers.setdefault(k, set()).add(layer)
    if k in combos:
        continue
    name = key_name(code)
    if name is None:
        combos[k] = None
        continue
    mods = (["cmd"] if m else []) + (["ctrl"] if c else []) + (["alt"] if a else []) + (["shift"] if s else [])
    combos[k] = "+".join(mods + [name])
    sigs.append(k)

skipped = sorted(k for k in sigs if k in SYSTEM)
unmapped = sorted(k for k, v in combos.items() if v is None)
run = [k for k in sigs if k not in SYSTEM and k not in LAST] + [k for k in sigs if k in LAST]

container = subprocess.check_output(
    ["xcrun", "simctl", "get_app_container", udid, BUNDLE, "data"], text=True
).strip()
log_path = os.path.join(container, "Library/Application Support", BUNDLE, "spike.jsonl")

# One compiled simkeys for the whole run (the swift interpreter costs ~1 s a call).
simkeys = os.environ.get("SIMKEYS")
if not simkeys:
    simkeys = os.path.join(os.environ.get("TMPDIR", "/tmp"), "pf-simkeys")
    subprocess.run(["swiftc", "-O", os.path.join(ROOT, "scripts/simkeys.swift"), "-o", simkeys], check=True)

def lines_now():
    return open(log_path).read().splitlines() if os.path.exists(log_path) else []

CTX_SIG = {"f12": "F12", "f11": "F11"}
result = {}
for ctx_key, ctx in (("f12", "editor"), ("f11", "blurred")):
    for k in run:
        before = len(lines_now())
        subprocess.run([simkeys, udid, ctx_key, "sleep:150", combos[k]], check=True)
        time.sleep(0.8)  # the harness flushes its log every 500 ms
        new = [json.loads(l) for l in lines_now()[before:] if l.strip()]
        if ctx_key == "f12":
            focused = [e for e in new if e.get("type") == "context" and e.get("ctx") == "editor"]
            if focused and all(e.get("node") is None for e in focused):
                sys.exit(
                    "F12 found no plain leaf row to focus (the harness logged node: null). "
                    "A mobile store starts empty: relaunch with SIMCTL_CHILD_PROMPTFLOW_DEMO_SEED=1 "
                    "and run again."
                )
        kd = [e for e in new if e.get("type") == "keydown"]
        hit = [e for e in kd if e["sig"] == k]
        result.setdefault(k, {})[ctx] = {
            "ctx_arrived": any(e["sig"] == CTX_SIG[ctx_key] for e in kd),
            "arrived": bool(hit),
            "prevented": any(e["prevented"] for e in hit),
            "target": hit[0]["target"] if hit else None,
            "key": hit[0]["key"] if hit else None,
            "other": sorted({e["sig"] for e in kd} - {k, CTX_SIG[ctx_key]}),
        }

report = {
    "skipped_system": skipped,
    "unmapped": unmapped,
    "results": {k: {"combo": combos[k], "layers": sorted(layers[k]), **result.get(k, {})} for k in run},
}
if out_path:
    json.dump(report, open(out_path, "w"), ensure_ascii=False, indent=1)

def mark(r):
    if not r:
        return "?"
    if not r["ctx_arrived"]:
        return "NO-CTX"
    return ("handled" if r["prevented"] else "arrived") if r["arrived"] else "MISSING"

print(f"skipped (system): {', '.join(skipped) or '-'}; unmapped: {', '.join(unmapped) or '-'}")
missing = 0
for k in run:
    r = report["results"][k]
    e, b = mark(r.get("editor")), mark(r.get("blurred"))
    if "MISSING" in (e, b):
        missing += 1
    print(f"{k:22} editor:{e:8} blurred:{b:8} {r['combo']:18} {','.join(r['layers'])}")
print(f"{missing} signatures missing in at least one context")
