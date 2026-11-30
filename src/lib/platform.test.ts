import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  caps,
  dockFor,
  FINGER_QUIET_MS,
  FINGER_STALE_MS,
  fingerClearAllowed,
  fingerGone,
  fingerMode,
  fingerSeed,
  fingerSeen,
  idiom,
  isPhantomPress,
  lastPointerKind,
  OUTLINE_MIN,
  platform,
  pressKind,
  REGULAR_MIN_WIDTH,
  spreadFor,
  stampedBy,
  sweepFingers,
  widthClass,
  widthClassFor,
  type FingerBook,
} from "./platform";

/** Gate 4's G4-3 and its review: the trailing actions a finger pitch apart only on the iPad, and
 * only in a regular-width window — a compact one keeps the Mac's slots, and so does the phone. */
describe("the spread rule", () => {
  it("spreads on a regular-width iPad only", () => {
    expect(spreadFor(true, widthClassFor(700, "pad"))).toBe(true);
    expect(spreadFor(true, widthClassFor(723, "pad"))).toBe(true);
    expect(spreadFor(true, widthClassFor(699, "pad"))).toBe(false);
    expect(spreadFor(true, widthClassFor(375, "pad"))).toBe(false);
    expect(spreadFor(true, widthClassFor(320, "pad"))).toBe(false);
  });

  it("never where the platform may not spread (the desktop; the iPhone, compact at any width anyway)", () => {
    expect(spreadFor(false, "regular")).toBe(false);
    expect(spreadFor(false, "compact")).toBe(false);
    expect(spreadFor(true, widthClassFor(1400, "phone"))).toBe(false);
  });
});

describe("the width rule", () => {
  it("is regular from REGULAR_MIN_WIDTH up, compact below — the ±1 boundary", () => {
    expect(widthClassFor(699, "pad")).toBe("compact");
    expect(widthClassFor(700, "pad")).toBe("regular");
    expect(widthClassFor(699.5, "pad")).toBe("compact");
    expect(widthClassFor(1600, "pad")).toBe("regular");
    expect(widthClassFor(320, "pad")).toBe("compact");
    expect(widthClassFor(1100, "desktop")).toBe("regular");
  });

  it("keeps an iPhone compact at any width", () => {
    expect(widthClassFor(1400, "phone")).toBe("compact");
    expect(widthClassFor(700, "phone")).toBe("compact");
  });

  it("leaves room for the default sidebar beside the outline's floor", () => {
    expect(REGULAR_MIN_WIDTH).toBe(280 + OUTLINE_MIN);
  });

  it("docks the focus pane as a sidebar when regular, on top when compact — on an iPad", () => {
    expect(dockFor("regular")).toBe("sidebar");
    expect(dockFor("compact")).toBe("top");
    expect(dockFor(widthClassFor(700, "pad"), "pad")).toBe("sidebar");
    expect(dockFor(widthClassFor(699, "pad"), "pad")).toBe("top");
    expect(dockFor("regular", "pad")).toBe("sidebar");
    expect(dockFor("compact", "pad")).toBe("top");
  });

  it("docks an iPhone's focus pane as the sidebar at every width — drawn as a drawer over the outline (Phase 13, D13.23)", () => {
    for (const w of [375, 700, 1400]) expect(dockFor(widthClassFor(w, "phone"), "phone")).toBe("sidebar");
    expect(dockFor("compact", "phone")).toBe("sidebar");
    expect(dockFor("regular", "phone")).toBe("sidebar");
  });
});

describe("pointer kinds", () => {
  it("names touch and pen, and reads anything else as a mouse", () => {
    const table: [string, string][] = [
      ["mouse", "mouse"],
      ["touch", "touch"],
      ["pen", "pen"],
      ["", "mouse"],
      ["trackpad", "mouse"],
      ["Touch", "mouse"],
    ];
    for (const [pointerType, want] of table) expect(pressKind({ pointerType })).toBe(want);
  });

  it("knows iPadOS's fake press: on <html>, at (−1, −1)", () => {
    const html = {};
    const div = {};
    expect(isPhantomPress({ target: html, clientX: -1, clientY: -1 }, html)).toBe(true);
    expect(isPhantomPress({ target: div, clientX: -1, clientY: -1 }, html)).toBe(false);
    expect(isPhantomPress({ target: html, clientX: 0, clientY: -1 }, html)).toBe(false);
    expect(isPhantomPress({ target: html, clientX: -1, clientY: 12 }, html)).toBe(false);
    expect(isPhantomPress({ target: html, clientX: 40, clientY: 60 }, html)).toBe(false);
    expect(isPhantomPress({ target: null, clientX: -1, clientY: -1 }, null)).toBe(false);
  });
});

describe("outside a page (no stamp)", () => {
  it("is the desktop, with the desktop's capabilities", () => {
    expect(platform).toBe("desktop");
    expect(idiom).toBe("desktop");
    expect(caps.nativeMenus && caps.nativeConfirm && caps.windowDrag && caps.dataSection && caps.backgroundDim).toBe(true);
    expect(
      caps.solidBackground ||
        caps.dockByWidth ||
        caps.syncPopover ||
        caps.pairingFirstRun ||
        caps.spikeHarness ||
        caps.gate4Checklist ||
        caps.gate5Checklist ||
        caps.contextRowMenu ||
        caps.windowChromeInsets ||
        caps.layoutViewportHeight ||
        caps.drawnGear ||
        caps.pointerWatch ||
        caps.keyboardTraits ||
        caps.nativeKeyBridge ||
        caps.nativePinch ||
        caps.editCommandClaims ||
        caps.modifiedDeleteClaims ||
        caps.nameFieldHistory ||
        caps.touchGestures ||
        caps.fingerMode ||
        caps.hapticLift ||
        caps.keyboardAvoidance ||
        caps.keyboardToolbar ||
        caps.visibleUndo ||
        caps.touchSelection ||
        caps.carrySelection ||
        caps.topbarFitsWindow ||
        caps.undoAtEveryWidth ||
        caps.fullScreenSheets ||
        caps.newlineBesideIndent ||
        caps.fieldFollow ||
        caps.paneDrawer ||
        caps.menuPin ||
        caps.rowActionsKeepCaret ||
        caps.spacedRowActions ||
        caps.hideKeyEndsEdit ||
        caps.caretFollowSettles,
    ).toBe(false);
    expect(fingerMode()).toBe(false);
    expect(stampedBy(1)).toBe(false);
    expect(Object.isFrozen(caps)).toBe(true);
    expect(lastPointerKind()).toBe("mouse");
    expect(widthClass()).toBe("regular");
  });
});

/** Finger mode (Phase 11.1, D11.6): the seed, the clear rule and the finger book, pure. */
/** Phase 13's answers per idiom: `caps` is read once from the page's stamps at module load, so each
 * row loads a FRESH copy of the module under a stand-in `document` carrying that row's stamps. */
describe("which idiom answers what (Phase 13)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });
  const capsUnder = async (dataset: Record<string, string>) => {
    vi.resetModules();
    vi.stubGlobal("document", { documentElement: { dataset } });
    return (await import("./platform")).caps;
  };
  const PHASE13 = ["topbarFitsWindow", "undoAtEveryWidth", "fullScreenSheets", "newlineBesideIndent", "fieldFollow", "paneDrawer", "menuPin"] as const;
  const table: [string, Record<string, string>, Record<(typeof PHASE13)[number], boolean>][] = [
    ["the desktop (no stamp)", {}, { topbarFitsWindow: false, undoAtEveryWidth: false, fullScreenSheets: false, newlineBesideIndent: false, fieldFollow: false, paneDrawer: false, menuPin: false }],
    ["an iPad", { platform: "mobile", idiom: "pad" }, { topbarFitsWindow: true, undoAtEveryWidth: false, fullScreenSheets: false, newlineBesideIndent: false, fieldFollow: true, paneDrawer: false, menuPin: true }],
    ["mobile with no idiom (an iPad)", { platform: "mobile" }, { topbarFitsWindow: true, undoAtEveryWidth: false, fullScreenSheets: false, newlineBesideIndent: false, fieldFollow: true, paneDrawer: false, menuPin: true }],
    ["an iPhone", { platform: "mobile", idiom: "phone" }, { topbarFitsWindow: true, undoAtEveryWidth: true, fullScreenSheets: true, newlineBesideIndent: true, fieldFollow: true, paneDrawer: true, menuPin: true }],
  ];
  for (const [name, dataset, want] of table) {
    it(`${name}: ${PHASE13.map((k) => `${k} ${want[k]}`).join(", ")}`, async () => {
      const c = await capsUnder(dataset);
      expect(Object.fromEntries(PHASE13.map((k) => [k, c[k]]))).toEqual(want);
    });
  }
  // Gate 4's four, per idiom. The iPhone keeps G4-1 (the hide key ends the edit) and G4-2 (the caret
  // follow settles): both are platform-wide — the phone has the same TanStack Virtual outline and the
  // same native pinch behind G4-2's late scroll, and G4-1 arms there only on iOS's own lone hide that
  // leaves the field focused (an iPhone keyboard has no hide key). It keeps G4-3a (+ and zoom keep the
  // caret) and the Mac's 14 px slots (spacedRowActions false: the phone's pitch is an open question for
  // Ryan, and classify() keeps every phone compact anyway).
  const GATE4 = ["rowActionsKeepCaret", "spacedRowActions", "hideKeyEndsEdit", "caretFollowSettles"] as const;
  const gate4Table: [string, Record<string, string>, Record<(typeof GATE4)[number], boolean>][] = [
    ["the desktop (no stamp)", {}, { rowActionsKeepCaret: false, spacedRowActions: false, hideKeyEndsEdit: false, caretFollowSettles: false }],
    ["an iPad", { platform: "mobile", idiom: "pad" }, { rowActionsKeepCaret: true, spacedRowActions: true, hideKeyEndsEdit: true, caretFollowSettles: true }],
    ["mobile with no idiom (an iPad)", { platform: "mobile" }, { rowActionsKeepCaret: true, spacedRowActions: true, hideKeyEndsEdit: true, caretFollowSettles: true }],
    ["an iPhone", { platform: "mobile", idiom: "phone" }, { rowActionsKeepCaret: true, spacedRowActions: false, hideKeyEndsEdit: true, caretFollowSettles: true }],
  ];
  for (const [name, dataset, want] of gate4Table) {
    it(`gate 4 (G4-1, G4-2, G4-3) on ${name}: ${GATE4.map((k) => `${k} ${want[k]}`).join(", ")}`, async () => {
      const c = await capsUnder(dataset);
      expect(Object.fromEntries(GATE4.map((k) => [k, c[k]]))).toEqual(want);
    });
  }
  // The spike panel's printed checklist is the gate Ryan runs on that device: gate 4's on the iPad,
  // gate 5a's on the iPhone (design-p13 §9), never both, and none on the desktop.
  const GATES: [string, Record<string, string>, { gate4Checklist: boolean; gate5Checklist: boolean }][] = [
    ["the desktop (no stamp)", {}, { gate4Checklist: false, gate5Checklist: false }],
    ["an iPad", { platform: "mobile", idiom: "pad" }, { gate4Checklist: true, gate5Checklist: false }],
    ["mobile with no idiom (an iPad)", { platform: "mobile" }, { gate4Checklist: true, gate5Checklist: false }],
    ["an iPhone", { platform: "mobile", idiom: "phone" }, { gate4Checklist: false, gate5Checklist: true }],
  ];
  for (const [name, dataset, want] of GATES) {
    it(`${name}: gate 4's checklist ${want.gate4Checklist}, gate 5's ${want.gate5Checklist}`, async () => {
      const c = await capsUnder(dataset);
      expect({ gate4Checklist: c.gate4Checklist, gate5Checklist: c.gate5Checklist }).toEqual(want);
    });
  }
});

describe("finger mode's rules", () => {
  it("seeds from (any-hover: none) alone", () => {
    expect(fingerSeed({ anyHoverNone: true })).toBe(true);
    expect(fingerSeed({ anyHoverNone: false })).toBe(false);
  });

  it("lets a mouse event clear it only when not phantom, at non-negative coordinates, with no finger live, 400 ms after the last one", () => {
    const ok = { phantom: false, clientX: 10, clientY: 10, liveFingers: 0, msSinceFingerEnd: 400 };
    expect(FINGER_QUIET_MS).toBe(400);
    expect(fingerClearAllowed(ok)).toBe(true);
    expect(fingerClearAllowed({ ...ok, clientX: 0, clientY: 0 })).toBe(true);
    expect(fingerClearAllowed({ ...ok, phantom: true })).toBe(false);
    expect(fingerClearAllowed({ ...ok, clientX: -1 })).toBe(false);
    expect(fingerClearAllowed({ ...ok, clientY: -1 })).toBe(false);
    expect(fingerClearAllowed({ ...ok, liveFingers: 1 })).toBe(false);
    expect(fingerClearAllowed({ ...ok, msSinceFingerEnd: 399 })).toBe(false);
    expect(fingerClearAllowed({ ...ok, msSinceFingerEnd: 400.5 })).toBe(true);
    expect(fingerClearAllowed({ ...ok, msSinceFingerEnd: Infinity })).toBe(true);
  });

  it("sweeps a finger silent for FINGER_STALE_MS: 999 ms kept, 1000 ms dropped", () => {
    expect(FINGER_STALE_MS).toBe(1000);
    const b: FingerBook = fingerSeen({ live: new Map(), endAt: -Infinity }, 7, 100);
    const kept = sweepFingers(b, 1099);
    expect(kept.live.has(7)).toBe(true);
    expect(kept).toBe(b);
    const gone = sweepFingers(b, 1100);
    expect(gone.live.has(7)).toBe(false);
    // The press's end for the sweep is its last event.
    expect(gone.endAt).toBe(100);
    // The input is never mutated.
    expect(b.live.has(7)).toBe(true);
  });

  it("refreshes an entry at a finger's pointermove, so a moving finger is never swept", () => {
    let b: FingerBook = fingerSeen({ live: new Map(), endAt: -Infinity }, 7, 100);
    b = fingerSeen(b, 7, 900);
    expect(sweepFingers(b, 1500).live.has(7)).toBe(true);
    expect(sweepFingers(b, 1900).live.has(7)).toBe(false);
  });

  it("moves endAt to the press's end at a removal, never backwards", () => {
    let b: FingerBook = fingerSeen(fingerSeen({ live: new Map(), endAt: -Infinity }, 7, 100), 8, 200);
    b = fingerGone(b, 8, 500);
    expect(b.endAt).toBe(500);
    expect([...b.live.keys()]).toEqual([7]);
    // An earlier end (a stale entry swept later, its last event at 100) never moves it back.
    b = sweepFingers(b, 1200);
    expect(b.live.size).toBe(0);
    expect(b.endAt).toBe(500);
    // A removal of a finger already gone still moves the end forward (the arena's fingerEnded
    // after the window's pointerup), and never back.
    expect(fingerGone(b, 7, 900).endAt).toBe(900);
    expect(fingerGone(b, 7, 300).endAt).toBe(500);
  });

  it("is given the count AFTER the sweep: a lost release silent for a second no longer blocks the clear", () => {
    const b: FingerBook = fingerSeen({ live: new Map(), endAt: -Infinity }, 7, 0);
    const at = 1100;
    const before = { phantom: false, clientX: 5, clientY: 5, liveFingers: b.live.size, msSinceFingerEnd: at - b.endAt };
    expect(fingerClearAllowed(before)).toBe(false);
    const swept = sweepFingers(b, at);
    expect(fingerClearAllowed({ ...before, liveFingers: swept.live.size, msSinceFingerEnd: at - swept.endAt })).toBe(true);
  });
});

describe("HMR", () => {
  it("platform.ts declines hot updates: its watches and finger mode's book are module state", () => {
    const src = readFileSync(join(__dirname, "platform.ts"), "utf8");
    expect(src.trimEnd().endsWith("if (import.meta.hot) {\n  import.meta.hot.accept(() => import.meta.hot?.invalidate());\n}")).toBe(true);
  });
});

/** `lib/platform.ts` is the ONLY reader of the page's stamps (mobile plan 2.1): every other
 * module asks it, through `caps`, so a platform check can never be scattered again. CSS may
 * key on the attributes; the spike harness (a measuring tool that records the platform it
 * ran on) is exempt. */
describe("one platform module", () => {
  it("no other source file reads or writes the stamps", () => {
    const src = join(__dirname, "..");
    const banned = [
      /dataset\.(platform|idiom|pointer|width|finger)\b/,
      /data-(platform|idiom|pointer|width|finger)\b/,
      /\bisMobile\b/,
    ];
    const hits: string[] = [];
    let scanned = 0;
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const p = join(dir, name);
        const rel = relative(src, p).split(sep).join("/");
        if (statSync(p).isDirectory()) {
          if (rel !== "spike") walk(p);
          continue;
        }
        if (!/\.(ts|tsx)$/.test(name) || name.endsWith(".test.ts") || rel === "lib/platform.ts") continue;
        scanned++;
        readFileSync(p, "utf8")
          .split("\n")
          .forEach((line, i) => {
            if (banned.some((re) => re.test(line))) hits.push(`${rel}:${i + 1}: ${line.trim()}`);
          });
      }
    };
    walk(src);
    expect(scanned).toBeGreaterThan(40);
    expect(hits).toEqual([]);
  });
});
