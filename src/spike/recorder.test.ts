// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { editableSelection, followRecord, KB_SETTLE_KEYS, kbEndRecord, kbRecord, kbSettleFacts, keydownRecord, keyTrace, MASKED, menuItemIndex, rowOf, SAFE_KEYS, safeRecord, selRecord, sigOf, TAP_TARGETS, trackerPhaseOf, trackerProjectOf, xScrollRecord } from "./recorder";
import { MATRIX } from "./matrix";
import { dispatchKey, keySig, UNDO_KEY } from "../lib/nativeInput";

describe("keyTrace", () => {
  it("counts an ordinary key under its signature and names the matrix rows it hit", () => {
    const a = keyTrace({}, "⌘KeyZ", "z", false);
    expect(a.seen).toEqual({ "⌘KeyZ": { key: "z", count: 1 } });
    expect(a.rows?.length).toBeGreaterThan(0);
    const b = keyTrace(a.seen, "⌘KeyZ", "z", false);
    expect(b.seen["⌘KeyZ"].count).toBe(2);
    expect(keyTrace({}, "KeyQ", "q", false).seen).toEqual({ KeyQ: { key: "q", count: 1 } });
  });

  it("keeps NOTHING of a key that reached a private target — no signature, no count, no matrix row", () => {
    const before = { KeyA: { key: "a", count: 1 } };
    for (const [sig, key] of [
      ["KeyQ", "q"],
      ["Digit4", "4"],
      ["⌘KeyV", "v"], // the paste into the pairing field: a matrix key
      ["⌘KeyZ", "z"],
      ["q", "q"], // iOS reported no code: the signature is the character itself
    ]) {
      const t = keyTrace(before, sig, key, true);
      expect(t.seen).toEqual(before);
      expect(t.rows).toBeNull();
    }
  });
});

describe("keydownRecord (Phase 3's `trusted` and `via`)", () => {
  const ev = { key: "v", code: "KeyV", keyCode: 86, repeat: false, isComposing: false, defaultPrevented: false, isTrusted: true };
  it("says whether the key was the keyboard's and by which route", () => {
    expect(keydownRecord(ev, "⌘KeyV", "editor", null)).toMatchObject({ sig: "⌘KeyV", trusted: true, via: "native" });
    expect(keydownRecord({ ...ev, isTrusted: false }, "⌘KeyV", "body", null)).toMatchObject({ trusted: false, via: "synthetic" });
  });
  it("keeps neither of them — nor the signature, key or code — for a key at a private target", () => {
    const r = keydownRecord(ev, "⌘KeyV", "private", null);
    expect(r.sig).toBe(MASKED);
    expect(r.key).toBe(MASKED);
    for (const k of ["code", "keyCode", "trusted", "via"]) expect(r[k], k).toBeUndefined();
    expect(JSON.parse(JSON.stringify(r))).not.toHaveProperty("via");
  });
});

describe("the bridge's routes in the record (Phase 3.1)", () => {
  it("names a bridged keydown by the route that dispatched it, and keeps it from a private target", () => {
    document.body.innerHTML = "";
    let got: Record<string, unknown> | null = null;
    let priv: Record<string, unknown> | null = null;
    const on = (e: Event) => {
      const k = e as KeyboardEvent;
      got = keydownRecord(k, keySig(k), "body", null);
      priv = keydownRecord(k, keySig(k), "private", null);
    };
    window.addEventListener("keydown", on);
    dispatchKey(UNDO_KEY, "undo");
    window.removeEventListener("keydown", on);
    expect(got).toMatchObject({ sig: "⌘KeyZ", via: "undo" });
    expect(got!.trusted).not.toBe(true); // untrusted (happy-dom leaves isTrusted undefined; WebKit says false)
    expect(priv).not.toHaveProperty("via", "undo");
    expect(priv!.via).toBeUndefined();
  });

  it("keySig (lib/nativeInput.ts) is the recorder's signature on every matrix row", () => {
    for (const r of MATRIX) {
      const e = { code: r.code, key: r.key, metaKey: r.meta, ctrlKey: r.ctrl, altKey: r.alt, shiftKey: r.shift };
      expect(keySig(e), r.id).toBe(sigOf(r.code, r));
    }
    // …and the recorder's fallback to the key when iOS reports no code.
    expect(keySig({ code: "Unidentified", key: "Delete", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false })).toBe("Delete");
    expect(keySig({ code: "", key: "q", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false })).toBe("⌘q");
  });
});

describe("menuItemIndex (the Phase 2 check's menu taps, T6)", () => {
  it("names the item a press landed on by its index among the open menu's items — never its label", () => {
    document.body.innerHTML =
      '<div data-row-actions-menu="below"><button role="menuitem"><span>Zoom In</span></button>' +
      '<div data-row-actions-divider></div><button role="menuitem"><span id="in">Copy</span></button></div>' +
      '<button id="out" role="menuitem">not in a menu</button>';
    expect(menuItemIndex(document.getElementById("in"))).toBe(1);
    expect(menuItemIndex(document.getElementById("out"))).toBeNull();
    expect(menuItemIndex(null)).toBeNull();
  });
});

// writeContext (T2) reads `window.event`, which happy-dom does not set: its oracle is checked in
// WebKit — qa's Q2.29 uses the same expression, and the Phase 2 check's S6 failed on a build
// whose Copy awaited an IPC before its write.

describe("Phase 12's records (the soft keyboard check)", () => {
  const payload = { phase: "show" as const, overlap: 400, height: 400, duration: 250, curve: 7, docked: true, local: true, seq: 1 };

  it("a `kb` record is the payload's numbers and flags, soft only when docked and at least 120 tall", () => {
    expect(Object.keys(kbRecord(payload)).sort()).toEqual(["docked", "duration", "height", "hw", "local", "overlap", "phase", "seq", "since", "soft"]);
    // Gate 4's G4-1: the hardware keyboard reading (null when the payload had none), and a debug
    // build's UIKit mode only when the payload carried it.
    expect(kbRecord(payload).hw).toBeNull();
    expect(kbRecord({ ...payload, hardware: false }).hw).toBe(false);
    expect(kbRecord(payload).since).toBeNull();
    expect(kbRecord({ ...payload, since: 14.2 }).since).toBe(14.2);
    expect(kbRecord({ ...payload, hardware: true, uikitHw: false })).toMatchObject({ hw: true, uikitHw: false });
    expect("uikitHw" in kbRecord({ ...payload, hardware: true })).toBe(false);
    expect(kbRecord(payload).soft).toBe(true);
    expect(kbRecord({ ...payload, height: 120 }).soft).toBe(true);
    expect(kbRecord({ ...payload, height: 119 }).soft).toBe(false);
    expect(kbRecord({ ...payload, docked: false }).soft).toBe(false);
    // Phase 15 (D15.6): the time since the window's bounds last changed, only when the payload carried it.
    expect("sinceResize" in kbRecord(payload)).toBe(false);
    expect(kbRecord({ ...payload, phase: "hide", sinceResize: 4.2 }).sinceResize).toBe(4.2);
    expect(kbRecord({ ...payload, sinceResize: null }).sinceResize).toBeNull();
  });

  it("a `kb-end` record (gate 4's G4-1) is the hide-end event's four keys, and nothing of another shape", () => {
    expect(kbEndRecord({ seq: 4, verdict: "ended", waited: 601, hasFocus: true, extra: "x" })).toEqual({ seq: 4, verdict: "ended", waited: 601, hasFocus: true });
    expect(kbEndRecord({ seq: 4, verdict: "ended", waited: 601 })).toBeNull();
    expect(kbEndRecord(null)).toBeNull();
    expect(kbEndRecord("ended")).toBeNull();
  });

  it("a `sel` record has exactly its keys — offsets and a direction, never text — and a private field keeps not even the offsets", () => {
    const r = selRecord("editor", { start: 0, end: 5, backward: true });
    expect(r).toEqual({ active: "editor", collapsed: false, start: 0, end: 5, backward: true });
    expect(selRecord("editor", { start: 3, end: 3, backward: true })).toEqual({ active: "editor", collapsed: true, start: 3, end: 3, backward: false });
    expect(selRecord("private", { start: 0, end: 5, backward: false })).toEqual({ active: "private", collapsed: null, start: null, end: null, backward: null });
    expect(selRecord("body", null)).toEqual({ active: "body", collapsed: null, start: null, end: null, backward: null });
  });

  it("reads the selection's direction in a textarea and a contenteditable, and a private field's records carry no text", () => {
    document.body.innerHTML = '<textarea id="t">hello world</textarea><div data-private><input id="p" value="secret-code"></div>';
    const t = document.getElementById("t") as HTMLTextAreaElement;
    t.focus();
    t.setSelectionRange(2, 7, "backward");
    expect(editableSelection()).toEqual({ start: 2, end: 7, backward: true });
    const p = document.getElementById("p") as HTMLInputElement;
    p.focus();
    p.setSelectionRange(0, 6);
    const rec = selRecord("private", editableSelection());
    expect(JSON.stringify(rec)).not.toContain("secret");
    expect(rec.start).toBeNull();
  });

  it("a `kb-settle` record has exactly its keys, in order — rects and ids, never text", () => {
    document.body.innerHTML = '<div class="outline-scroll"><div class="node-row" data-node-id="n1"><div class="node-editor" contenteditable="true">private words</div></div></div>';
    const f = kbSettleFacts();
    expect(Object.keys(f)).toEqual([...KB_SETTLE_KEYS]);
    expect(JSON.stringify(f)).not.toContain("private words");
    expect(f.bar).toBeNull();
    expect(f.selBar).toBeNull();
    expect(f.cover).toBe(0);
    expect(f.scrollTop).toBe(0);
  });

  it("a `follow` record (gate 4's G4-2): the trigger, the scroll, the caret line and the box, rounded — and null for any other shape", () => {
    const r = followRecord({ why: "watch", d: 97.66, caret: { top: 470.29, bottom: 486.77 }, box: { top: 44, bottom: 398.04 }, scrollTop: 79519.4, text: "private words" });
    expect(r).toEqual({ why: "watch", d: 97.7, caret: { top: 470.3, bottom: 486.8 }, box: { top: 44, bottom: 398 }, scrollTop: 79519.4 });
    expect(JSON.stringify(r)).not.toContain("private");
    expect(followRecord(null)).toBeNull();
    expect(followRecord({ why: "watch", d: 1, caret: null, box: { top: 0, bottom: 1 }, scrollTop: 0 })).toBeNull();
    expect(followRecord({ why: 3, d: 1, caret: { top: 0, bottom: 1 }, box: { top: 0, bottom: 1 }, scrollTop: 0 })).toBeNull();
  });

  it("a pointerdown names the row it landed in, and the tap targets gained Phase 12's, appended after Phase 11's", () => {
    document.body.innerHTML = '<div class="node-row" data-node-id="row-7"><span class="node-text-wrap"><span id="x">t</span></span></div><div id="y"></div>';
    expect(rowOf(document.getElementById("x"))).toBe("row-7");
    expect(rowOf(document.getElementById("y"))).toBeNull();
    const added = ["[data-kb-action]", "[data-sel-action]", '.topbar-right .bar-btn[aria-label="Undo"]', '.topbar-right .bar-btn[aria-label="Redo"]', ".spk-control-input", ".spk-p4-prevented", ".spk-p4-plain", ".node-row[data-node-id] .node-text-wrap"];
    const at = TAP_TARGETS.indexOf('.topbar-left .bar-btn[title="Back"]');
    expect(at).toBeGreaterThan(0);
    expect(TAP_TARGETS.slice(at + 1, at + 1 + added.length)).toEqual(added);
    expect(TAP_TARGETS.filter((t) => t === ".glyph-slot")).toHaveLength(1);
    // Phase 13's (design-p13 §4.6), appended after Phase 12's, order kept, none a duplicate.
    const p13 = [".spk-cal", ".settings-head .bar-btn", ".tpl-head .bar-btn", ".tpl-btn-primary", '[data-kb-action="newline"]', ".focus-scrim", ".focus-content"];
    // Bounded to Phase 13's own length since the Project Tracker's step 6.2 appended the tracker's targets after
    // them (it read `slice(at + 1 + added.length)` to the end, which pinned that nothing came after Phase 13's).
    expect(TAP_TARGETS.slice(at + 1 + added.length, at + 1 + added.length + p13.length)).toEqual(p13);
    // The Project Tracker's (its plan's step 6.2, scripts/sim-tracker-check.sh), appended after Phase 13's, order
    // kept: every inner target before what holds it, since the first match names the hit.
    const tracker = [
      ".tracker-title",
      ".tracker-marker",
      ".tracker-chev",
      ".tracker-pcaret",
      ".tracker-pname",
      ".tracker-sname",
      ".tracker-pheadbtn",
      ".tracker-splithit",
      ".tracker-lane",
      ".pm-dots",
      ".pm-dockscrim",
      ".sds-toggle",
      ".pm-pick",
      ".pm-stage",
      ".tracker-pane",
      '.topbar-right .bar-btn[aria-label="Presentation Mode"]',
      '.topbar-right .bar-btn[aria-label="Leave Presentation Mode"]',
      ".tracker-chip-slot",
    ];
    expect(TAP_TARGETS.slice(at + 1 + added.length + p13.length)).toEqual(tracker);
    expect(new Set(TAP_TARGETS).size).toBe(TAP_TARGETS.length);
  });

  it("a press in the Project Tracker names its target, its chevron and its project (step 6.2): the title inside its chevron, the marker inside its cell", () => {
    document.body.innerHTML =
      '<section class="tracker-pane"><div class="tracker-project" data-project-id="p1"><div class="tracker-phead"><span class="tracker-pname" id="nm">n</span></div>' +
      '<div class="tracker-lane" id="ln"><div class="tracker-cell" data-phase-id="ph2"><button class="tracker-chev" id="cv"><span class="tracker-title" id="tt">t</span></button>' +
      '<div class="tracker-under"><button class="tracker-marker" id="mk"><i id="mki"></i></button></div></div></div></div></section>';
    const hit = (id: string) => TAP_TARGETS.find((sel) => document.getElementById(id)!.closest(sel)) ?? null;
    expect(hit("tt")).toBe(".tracker-title");
    expect(hit("cv")).toBe(".tracker-chev");
    expect(hit("mki")).toBe(".tracker-marker");
    expect(hit("nm")).toBe(".tracker-pname");
    expect(hit("ln")).toBe(".tracker-lane");
    expect(trackerPhaseOf(document.getElementById("tt"))).toBe("ph2");
    expect(trackerPhaseOf(document.getElementById("mki"))).toBe("ph2");
    expect(trackerPhaseOf(document.getElementById("nm"))).toBeNull();
    expect(trackerProjectOf(document.getElementById("nm"))).toBe("p1");
    expect(trackerProjectOf(document.body)).toBeNull();
  });

  it("an `xscroll` record (the Project Tracker's Phase 6 review) is a sideways scroll alone: the lane's scrollLeft, its project, never a repeat or a vertical scroll", () => {
    document.body.innerHTML =
      '<div class="tracker-project" data-project-id="p1"><div class="tracker-lane" id="ln"></div></div><div class="outline-scroll" id="os"></div>';
    const lane = document.getElementById("ln")!;
    const outline = document.getElementById("os")!;
    let left = 0;
    let top = 0;
    Object.defineProperty(lane, "scrollLeft", { get: () => left, configurable: true });
    Object.defineProperty(outline, "scrollLeft", { get: () => 0, configurable: true });
    Object.defineProperty(outline, "scrollTop", { get: () => top, configurable: true });
    const last = new WeakMap<Element, number>();
    // A vertical scroll of the outline: its scrollLeft never moved, so no record.
    top = 400;
    expect(xScrollRecord(outline, last)).toBeNull();
    // The lane at rest (0, as an element starts): nothing to record.
    expect(xScrollRecord(lane, last)).toBeNull();
    left = 123.46;
    expect(xScrollRecord(lane, last)).toEqual({ left: 123.5, lane: true, project: "p1" });
    // The same place again (a second scroll event in the frame): no repeat.
    expect(xScrollRecord(lane, last)).toBeNull();
    left = 0;
    expect(xScrollRecord(lane, last)).toEqual({ left: 0, lane: true, project: "p1" });
    expect(xScrollRecord(document, last)).toBeNull();
    expect(xScrollRecord(null, last)).toBeNull();
  });

  it("a `safe` record (Phase 13) has exactly its keys, in order — numbers, flags and UIKit's identifiers, never text", () => {
    const native = {
      top: 68,
      left: 0,
      bottom: 34,
      right: 0,
      orient: "portrait",
      mask: { app: 26, vc: 26, eff: 26 },
      delegate: null,
      sceneOrient: false,
      delegateClass: "AppDelegate",
      sceneDelegateClass: "TaoSceneDelegate",
      frame: [420, 912],
      statusbar: 54,
      style: 0,
      scene: { name: "Default Configuration", class: "TaoSceneDelegate" },
      accessory: null,
      // Phase 15 (D15.9), as the Duo's outer display answered them (measure-15.1.md §1b): the status
      // bar a 2 pt strip the window's width, portrait (1), compact × regular, the column trailing (2),
      // the root scroll view's inset its safe area; and the page's own media-query answer.
      statusbarFrame: [0, 0, 466, 2],
      iface: 1,
      sizeClass: { h: 1, v: 2 },
      verticalBarEdge: 2,
      scroll: { adjusted: [0, 0, 34, 84], offset: [0, 0] },
      mqWider: false,
      // Anything else the native answer carries is not the record's.
      extra: "private words",
    };
    const r = safeRecord(native, "cmd", 420, 810);
    expect(Object.keys(r)).toEqual([...SAFE_KEYS]);
    expect(r).toMatchObject({ from: "cmd", iw: 420, ih: 810, top: 68, orient: "portrait", mask: { app: 26 }, delegate: null, delegateClass: "AppDelegate", sceneDelegateClass: "TaoSceneDelegate" });
    expect(r).toMatchObject({ statusbarFrame: [0, 0, 466, 2], iface: 1, sizeClass: { h: 1, v: 2 }, verticalBarEdge: 2, scroll: { adjusted: [0, 0, 34, 84], offset: [0, 0] }, mqWider: false });
    expect(SAFE_KEYS.slice(-6)).toEqual(["statusbarFrame", "iface", "sizeClass", "verticalBarEdge", "scroll", "mqWider"]);
    expect(JSON.stringify(r)).not.toContain("private words");
    const settle = safeRecord({}, "settle", 375, 647);
    expect(Object.keys(settle)).toEqual([...SAFE_KEYS]);
    expect(settle.accessory).toBeNull();
    // An iOS before 27.1 (the Air's, the iPad's) answers no verticalBarEdge: null, never absent.
    expect(settle.verticalBarEdge).toBeNull();
  });
});
