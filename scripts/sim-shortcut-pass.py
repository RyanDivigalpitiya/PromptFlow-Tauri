#!/usr/bin/env python3
"""Drive the spike's shortcut matrix through an iOS simulator, unattended.

Usage:  python3 scripts/sim-shortcut-pass.py <sim-udid> [out.json]
        python3 scripts/sim-shortcut-pass.py <sim-udid> --expect <expect.json> --desktop <desktop.json>
                                             --groups <gating groups, comma list> [--out <report.json>]

The app must be installed in that simulator with the spike on (PROMPTFLOW_SPIKE=1 once)
and running in the foreground, on a store with an outline in it: a mobile store starts
EMPTY (no welcome outline — it only ever joins), so launch it once with
PROMPTFLOW_DEMO_SEED=1 (SIMCTL_CHILD_PROMPTFLOW_DEMO_SEED=1 through `simctl launch`).

RECORD-ONLY (Phase 1, no --expect): for every distinct key signature in src/spike/matrix.ts
it sends the combination twice through scripts/simkeys.swift — once right after F12 (the
harness focuses a plain leaf row's editor) and once right after F11 (the harness drops focus)
— then reads spike.jsonl back out of the app's container and reports, per signature and
context, whether the keydown reached the page and whether the page handled it
(preventDefault). Without rows, F12 has no leaf to focus; the script stops and says so rather
than report "editor" results taken with nothing focused. Mobile plan, Phase 1 step 1.6(a).

JUDGED (Phase 3, --expect; design-p3 §7, §9.4): three contexts — editor, blurred, sheet (the
sheet sends only the template editor's and the window's signatures) — and EVERY press is
preceded by its context hook and by nothing else: ⇧F12 (a staged leaf `abc` focused at 3),
⇧F11 (nothing focused, the window restored) or F7 (a new template sheet, its body `abc`
focused at 3). The pass sends the key only once it has READ the hook's `context` record, and a
record that is missing, names no staged node, or shows a node selection, a drill or another
active element makes the press INCONCLUSIVE — never judged. Per press it records `arrived`,
`count`, `trusted`, `via`, `prevented`, `target`, the iOS-delivered `key` and the context
record, and in the sheet, after ⌥⇧F, the staged body's text (F10's `edit.tpl.body`). The judge
derives everything but `via` (which the expect file pins per key and context): every sent
signature that is not system-reserved arrives exactly once, at the context's target; its
`prevented` equals the desktop page's truth where that truth is `compared` and the row is not
DEV-only, unless a gating claim says otherwise; the reserved ones do not arrive; and in the
sheet ⌥⇧F leaves the body `abcÏ`. No signature is exempt from that judging (R10 removed the
old simulator-only exemption of ⌘⇧[ / ⌘⇧]). ⌃Enter, ⌘⇧3 and ⌘⇧4 go LAST in each context, with a 3.5 s
settle after ⌃Enter and then Escape: on iPadOS 26.5 ⌃Return opens the edit menu over an
editable, which takes every key until it is dismissed (its "key blackout"). ⌘⇧4 takes a
screenshot AND opens it in the system's full-screen Markup editor, which takes every later key
(measured at C3a: every hook after the blurred context's ⌘⇧4 was lost, and the effects pass
after it); so after ⌘⇧3 / ⌘⇧4 the pass looks at the screen and, when Markup is up, closes it
with its ✕ (`markup_up`, `dismiss_markup`). Groups: keys:editor, keys:blurred, keys:sheet; those in
--groups gate, the rest are judged and reported as record.

Not sent: combinations that are SYSTEM shortcuts on iPadOS 26 and would take the app off
screen mid-run (⌘H, ⌥⌘H, ⌘Q, ⌘W, ⌘M, ⌃⌘F). They are desktop menu-bar items, and the
report lists them as skipped.

Rails (copied from scripts/sim-pointer-pass.py, so a standalone run is as safe as one inside
scripts/sim-phase3-check.sh; a shared module is later cleanup): a physical device's id is
refused; Simulator.app is refused at the start (this pass never touches the pasteboard); the
installed app must be the mobile bundle; every inherited SIMCTL_CHILD_* is unset.

Exit codes: 0 every gating group passed; 1 a gating group failed; 2 INCONCLUSIVE — the harness
could not trust its own context (or a rail refused) and no gating group failed. A record-only
group never changes the exit code.
"""
import json, os, plistlib, re, struct, subprocess, sys, tempfile, time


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
    sys.exit("usage: sim-shortcut-pass.py <udid> [out.json] | <udid> --expect E --desktop D --groups G [--out R]")
udid = args.pop(0)
opts = {}
positional = []
while args:
    a = args.pop(0)
    if a in ("--expect", "--desktop", "--groups", "--out"):
        opts[a[2:]] = args.pop(0) if args else ""
    else:
        positional.append(a)
JUDGED = "expect" in opts
out_path = opts.get("out") or (positional[0] if positional else None)


def refuse(msg):
    print(f"sim-shortcut-pass: refused: {msg}", file=sys.stderr)
    sys.exit(2)


# ---- rails (copied from scripts/sim-pointer-pass.py) ------------------------------------------
if udid.startswith(("4ACFB26F", "4CE17E70", "00008")):
    refuse("that is a physical device — this pass runs only in a simulator")
if f"({udid})" not in subprocess.check_output(["xcrun", "simctl", "list", "devices"], text=True):
    refuse(f"no simulator {udid}")
if subprocess.run(["pgrep", "-x", "Simulator"], capture_output=True).returncode == 0:
    refuse("Simulator.app is running — quit it first; this pass drives the simulator headlessly")
for k in [k for k in os.environ if k.startswith("SIMCTL_CHILD_")]:
    del os.environ[k]
try:
    app_dir = subprocess.check_output(["xcrun", "simctl", "get_app_container", udid, BUNDLE, "app"], text=True, stderr=subprocess.DEVNULL).strip()
    info = plistlib.load(open(os.path.join(app_dir, "Info.plist"), "rb"))
except (subprocess.CalledProcessError, OSError):
    refuse(f"{BUNDLE} is not installed in {udid}")
if info.get("CFBundleIdentifier") != BUNDLE:
    refuse(f"the installed app is not the mobile bundle ({info.get('CFBundleIdentifier')})")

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
    return nl_lines(open(log_path).read()) if os.path.exists(log_path) else []

def records(since):
    out = []
    for l in lines_now()[since:]:
        if l.strip():
            try:
                out.append(json.loads(l))
            except ValueError:
                pass
    return out

# ---- record-only: Phase 1's pass, unchanged --------------------------------------------------
if not JUDGED:
    skipped = sorted(k for k in sigs if k in SYSTEM)
    unmapped = sorted(k for k, v in combos.items() if v is None)
    run = [k for k in sigs if k not in SYSTEM and k not in LAST] + [k for k in sigs if k in LAST]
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
    sys.exit(0)

# ---- judged: Phase 3 ---------------------------------------------------------------------------
expect = json.load(open(opts["expect"]))
truth = json.load(open(opts["desktop"]))["contexts"]
gating = {g for g in (opts.get("groups") or "").split(",") if g}
not_sent = set(expect["notSent"])
reserved = set(expect["systemReserved"])
claims = expect.get("claims", [])
# Each context's hook, target and staged state come from the expect file (review R18): its `hook`
# (⇧F12) as simkeys' combination (shift+f12), its `target` as the recorder names it
# (`describe`: a contenteditable is "editor"), its `state` as the check `context_ok` runs. Anything
# else is refused, never guessed.
STATES = {"staged-leaf", "restored", "staged-sheet"}


def hook_combo(h):
    m = re.fullmatch(r"(⇧?)F(\d{1,2})", h or "")
    if not m:
        refuse(f"the expect file's hook {h!r} is not ⇧?F<n>")
    return ("shift+" if m.group(1) else "") + f"f{m.group(2)}"


CTXS = expect["contexts"]
for _c in ("editor", "blurred", "sheet"):
    if _c not in CTXS or CTXS[_c].get("state") not in STATES or CTXS[_c].get("target") not in ("editor", "body"):
        refuse(f"the expect file's {_c} context is not one this pass can stage and judge: {CTXS.get(_c)}")
HOOK = {c: hook_combo(v["hook"]) for c, v in CTXS.items()}
TARGET = {c: v["target"] for c, v in CTXS.items()}
STATE = {c: v["state"] for c, v in CTXS.items()}
SHEET_LAYERS = set(CTXS["sheet"].get("layers", []))


def sent_in(ctx):
    out = []
    for k in sigs:
        if k in not_sent or combos.get(k) is None:
            continue
        if ctx == "sheet" and not (layers[k] & SHEET_LAYERS):
            continue
        out.append(k)
    # The reserved ones LAST: ⌃Enter (then its blackout), ⌘⇧3, ⌘⇧4.
    order = ["⌃Enter", "⌘⇧Digit3", "⌘⇧Digit4"]
    return [k for k in out if k not in reserved] + [k for k in order if k in out]


def via_for(ctx, k):
    m = expect["via"][ctx]
    return m.get(k, m["*"])


def claim_for(ctx, k):
    for c in claims:
        if c["sig"] == k and ctx in c["ctx"] and c["group"] in gating:
            return c
    return None


def context_ok(ctx, r):
    """Whether the hook's record shows the context's staged state (design-p3 §7, §9.2) — the
    expect file's `state` for it: a staged leaf `abc` at 3, the window restored with nothing
    focused, or the harness's sheet with its body `abc` at 3."""
    if not r:
        return "no context record"
    if r.get("selection") is not False:
        return f"a node selection ({r.get('selection')})"
    if r.get("drill") is not None:
        return f"drilled into {r.get('drill')}"
    if STATE[ctx] == "staged-leaf":
        if not r.get("node"):
            return "no staged node"
        if r.get("active") != "editor" or r.get("text") != "abc" or r.get("sel") != [3, 3]:
            return f"active {r.get('active')}, text {r.get('text')!r}, sel {r.get('sel')}"
    elif STATE[ctx] == "restored":
        if r.get("active") != "body":
            return f"active {r.get('active')}"
    else:
        if r.get("active") != "editor" or r.get("focused") != "body" or r.get("text") != "abc" or r.get("sel") != [3, 3] or not r.get("harness"):
            return f"active {r.get('active')} ({r.get('focused')}), text {r.get('text')!r}, sel {r.get('sel')}"
    return None


SHOTS = tempfile.mkdtemp(prefix="pf-shortcut-pass-")


def box_luminance(bmp, rx, ry, r=12):
    """The mean luminance of a (2r)² box centred on (rx, ry) of a 32-bit BMP as `sips` writes it
    (BI_BITFIELDS, its masks in the header)."""
    off = struct.unpack_from("<I", bmp, 10)[0]
    w, h = struct.unpack_from("<ii", bmp, 18)
    bpp, comp = struct.unpack_from("<HI", bmp, 28)
    if bpp != 32:
        return None
    masks = struct.unpack_from("<III", bmp, 54) if comp == 3 else (0x00FF0000, 0x0000FF00, 0x000000FF)
    shifts = [(m & -m).bit_length() - 1 for m in masks]
    top_down = h < 0
    h = abs(h)
    cx, cy = int(rx * w), int(ry * h)
    total, n = 0.0, 0
    for y in range(max(0, cy - r), min(h, cy + r)):
        row = y if top_down else h - 1 - y
        for x in range(max(0, cx - r), min(w, cx + r)):
            v = struct.unpack_from("<I", bmp, off + (row * w + x) * 4)[0]
            rr, gg, bb = ((v & m) >> sh for m, sh in zip(masks, shifts))
            total += 0.299 * rr + 0.587 * gg + 0.114 * bb
            n += 1
    return total / n if n else None


def markup_up():
    """Whether the system's screenshot Markup editor covers the screen: its solid ✓ button lights
    the top-right corner (luminance > 120; the app's TopBar there is ≤ 63) while its glass ✕
    greys the top-left (60–140; the app's ≈ 24, the home screen's ≈ 21). Calibrated on the C3a
    run's shots and Phase 2's (`target/sim-shell-check/…`)."""
    png, bmp = os.path.join(SHOTS, "screen.png"), os.path.join(SHOTS, "screen.bmp")
    subprocess.run(["xcrun", "simctl", "io", udid, "screenshot", png], capture_output=True)
    subprocess.run(["sips", "-s", "format", "bmp", png, "--out", bmp], capture_output=True)
    try:
        data = open(bmp, "rb").read()
    except OSError:
        return False
    done, close = box_luminance(data, 0.968, 0.039), box_luminance(data, 0.030, 0.039)
    return done is not None and close is not None and done > 120 and 60 < close < 140


def dismiss_markup():
    """Close the screenshot Markup editor with its ✕ when it is up (a tap; no key reaches it —
    Escape does not close it). Answers whether it was up."""
    if not markup_up():
        return False
    subprocess.run([simkeys, udid, "tap:0.030,0.039", "sleep:1500"], check=True)
    if markup_up():
        subprocess.run([simkeys, udid, "tap:0.030,0.039", "sleep:1500"], check=True)
    return True


def wait_for(since, pred, secs):
    end = time.time() + secs
    while True:
        hit = [e for e in records(since) if pred(e)]
        if hit:
            return hit
        if time.time() > end:
            return []
        time.sleep(0.1)


def dump(since_hint=None):
    n = len(lines_now())
    subprocess.run([simkeys, udid, "f10"], check=True)
    got = wait_for(n, lambda e: e.get("type") == "dom", 4)
    return got[-1] if got else None


report = {"udid": udid, "gating": sorted(gating), "contexts": {}, "groups": {}}
for ctx in ("editor", "blurred", "sheet"):
    group = f"keys:{ctx}"
    presses = {}
    for k in sent_in(ctx):
        n0 = len(lines_now())
        subprocess.run([simkeys, udid, HOOK[ctx]], check=True)
        got = wait_for(n0, lambda e: e.get("type") == "context" and e.get("ctx") == ctx, 6)
        retried = False
        if not got:
            # The hook key itself was dropped (measured at C1: once, right after ⌘⇧3's
            # screenshot): send it once more. The press is still judged only against a context
            # record it READ, and the report says the hook was re-sent.
            retried = True
            n0 = len(lines_now())
            subprocess.run([simkeys, udid, HOOK[ctx]], check=True)
            got = wait_for(n0, lambda e: e.get("type") == "context" and e.get("ctx") == ctx, 6)
        cr = got[-1] if got else None
        bad = context_ok(ctx, cr)
        p = {"combo": combos[k], "context": cr, "hookResent": retried}
        if bad:
            p.update(verdict="INCONCLUSIVE", reasons=[f"context: {bad}"])
            presses[k] = p
            print(f"  {group} {k}: INCONCLUSIVE ({bad})")
            continue
        n1 = len(lines_now())
        subprocess.run([simkeys, udid, combos[k]], check=True)
        if k in reserved:
            # ⌃Enter's edit menu, and ⌘⇧3 / ⌘⇧4's screenshot (its thumbnail), settle first.
            time.sleep(3.5 if k == "⌃Enter" else 3.0)
            if k == "⌃Enter":
                # iPadOS 26.5 opens the EDIT MENU on ⌃Return over an editable (measured at C1:
                # Paste / Select / Select All / AutoFill / Format), and it holds every key after
                # it until dismissed — the "blackout". Escape closes it (or, with no menu up,
                # reaches the page, which the next hook resets anyway).
                subprocess.run([simkeys, udid, "escape", "sleep:500"], check=True)
            else:
                # ⌘⇧4 opens the screenshot in the system's Markup editor, over the app, and it
                # takes every key after it: closed here, and the report says so.
                p["markupClosed"] = dismiss_markup()
        else:
            wait_for(n1, lambda e: e.get("type") == "keydown" and e.get("sig") == k, 2.0)
            time.sleep(0.6)  # one more flush: a second delivery would land by now
        new = records(n1)
        # The press's own keydowns: after its context record, in the same session (a relaunch
        # would start another).
        kd = [e for e in new if e.get("type") == "keydown" and e.get("sig") == k and e.get("s") == cr.get("s")]
        first = kd[0] if kd else {}
        p.update(
            arrived=bool(kd),
            count=len(kd),
            trusted=first.get("trusted"),
            via=first.get("via"),
            vias=[e.get("via") for e in kd],
            prevented=any(e.get("prevented") for e in kd) if kd else None,
            target=first.get("target"),
            key=first.get("key"),
        )
        reasons = []
        if k in reserved:
            if kd:
                reasons.append(f"system-reserved ({expect['systemReserved'][k]}) but arrived {len(kd)}×")
        else:
            if len(kd) != 1:
                reasons.append(f"arrived {len(kd)}× (want exactly once)")
            if kd:
                if first.get("target") != TARGET[ctx]:
                    reasons.append(f"target {first.get('target')} (want {TARGET[ctx]})")
                want_via = via_for(ctx, k)
                if first.get("via") != want_via:
                    reasons.append(f"via {first.get('via')} (want {want_via})")
                c = claim_for(ctx, k)
                t = truth.get(ctx, {}).get(k)
                if c is not None:
                    if p["prevented"] != c["prevented"]:
                        reasons.append(f"prevented {p['prevented']} (claim: {c['prevented']}, {c['why']})")
                elif t and t.get("compared") and not t.get("devOnly"):
                    if p["prevented"] != t["prevented"]:
                        reasons.append(f"prevented {p['prevented']} (the desktop page: {t['prevented']})")
            if ctx == "sheet" and k == "⌥⇧KeyF":
                d = dump()
                body = ((d or {}).get("edit") or {}).get("tpl", {}).get("body")
                p["body"] = body
                if body != "abcÏ":
                    reasons.append(f"the sheet's body is {body!r} after ⌥⇧F (want 'abcÏ', as the Mac types)")
        p["verdict"] = "FAIL" if reasons else "pass"
        p["reasons"] = reasons
        presses[k] = p
        if reasons:
            print(f"  {group} {k}: FAIL — {'; '.join(reasons)}")
    report["contexts"][ctx] = presses
    fails = [k for k, v in presses.items() if v["verdict"] == "FAIL"]
    inconc = [k for k, v in presses.items() if v["verdict"] == "INCONCLUSIVE"]
    status = "FAIL" if fails else ("INCONCLUSIVE" if inconc else "pass")
    report["groups"][group] = {
        "status": status,
        "gating": group in gating,
        "presses": len(presses),
        "failed": {k: presses[k]["reasons"] for k in fails},
        "inconclusive": {k: presses[k]["reasons"] for k in inconc},
        "routes": {via: sorted(k for k, v in presses.items() if v.get("via") == via) for via in sorted({v.get("via") for v in presses.values() if v.get("via")})},
    }
    print(f"{group}: {status}{'' if group in gating else ' (record)'} — {len(presses)} presses, {len(fails)} failed, {len(inconc)} inconclusive")

if out_path:
    json.dump(report, open(out_path, "w"), ensure_ascii=False, indent=1)
gate = [g for g in report["groups"].values() if g["gating"]]
if any(g["status"] == "FAIL" for g in gate):
    sys.exit(1)
if any(g["status"] == "INCONCLUSIVE" for g in gate):
    print("INCONCLUSIVE, not green — re-run")
    sys.exit(2)
sys.exit(0)
