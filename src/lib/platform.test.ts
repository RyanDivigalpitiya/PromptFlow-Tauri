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
  fullSheetsFor,
  idiom,
  isPhantomPress,
  lastPointerKind,
  OUTLINE_MIN,
  paneOverlayFor,
  PHONE_REGULAR_LAYOUT,
  PHONE_SHEET_MIN_WIDTH,
  phoneFullSheets,
  phonePaneOverlay,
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

  it("never where the platform may not spread (the desktop; the iPhone, whose cap is off — Phase 15 leaves its tight slots alone, D15.3, at any width)", () => {
    expect(spreadFor(false, "regular")).toBe(false);
    expect(spreadFor(false, "compact")).toBe(false);
    for (const w of [382, 669, 867, 951, 1400]) expect(spreadFor(false, widthClassFor(w, "phone"))).toBe(false);
    expect(spreadFor(true, widthClassFor(1400, "phone", false))).toBe(false);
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

  it("lays a phone page out by its width (Phase 15, D15.2): compact below 700, regular from it — and with PHONE_REGULAR_LAYOUT off, compact at any width (Phase 13's rule, D15.11)", () => {
    expect(PHONE_REGULAR_LAYOUT).toBe(true);
    expect(widthClassFor(699, "phone")).toBe("compact");
    expect(widthClassFor(700, "phone")).toBe("regular");
    expect(widthClassFor(1400, "phone")).toBe("regular");
    expect(widthClassFor(1400, "phone", false)).toBe("compact");
    expect(widthClassFor(700, "phone", false)).toBe("compact");
    // The flag is the phone's alone: the iPad and the Mac answer the same either way.
    for (const w of [382, 699, 700, 1100]) {
      expect(widthClassFor(w, "pad", false)).toBe(widthClassFor(w, "pad"));
      expect(widthClassFor(w, "desktop", false)).toBe(widthClassFor(w, "desktop"));
    }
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

  it("docks an iPhone's focus pane as the sidebar at every width — a drawer over the outline when compact, in the grid when regular (Phase 13, D13.23; Phase 15)", () => {
    for (const w of [375, 700, 1400]) expect(dockFor(widthClassFor(w, "phone"), "phone")).toBe("sidebar");
    expect(dockFor("compact", "phone")).toBe("sidebar");
    expect(dockFor("regular", "phone")).toBe("sidebar");
  });
});

/** Phase 15 (D15.2, D15.11): the phone page's two lines, per idiom, at the widths the iPhone Duo and
 * its neighbours give — the outer display (382), the inner Split View (385), the outer window (466,
 * what 100vw says there), each line ±1 (599/600, 699/700), the inner display tall (669) and wide (867),
 * and its window (951) — for the pane (the drawer, `paneOverlayFor`), the sheets (full-screen,
 * `fullSheetsFor`) and the dock. The iPad's and the Mac's answers are the same with the flag on or off. */
describe("the phone page's two lines (Phase 15, D15.2)", () => {
  const WIDTHS = [382, 385, 466, 599, 600, 669, 699, 700, 867, 951] as const;
  // [width, pane overlay, full-screen sheets, width class] for a phone page.
  const PHONE: Record<(typeof WIDTHS)[number], [boolean, boolean, "compact" | "regular"]> = {
    382: [true, true, "compact"],
    385: [true, true, "compact"],
    466: [true, true, "compact"],
    599: [true, true, "compact"],
    600: [true, false, "compact"],
    669: [true, false, "compact"],
    699: [true, false, "compact"],
    700: [false, false, "regular"],
    867: [false, false, "regular"],
    951: [false, false, "regular"],
  };

  it("the lines: the sheets at 600 (PHONE_SHEET_MIN_WIDTH), the pane at 700 (REGULAR_MIN_WIDTH, the iPad's own) — the sheet line is the narrower", () => {
    expect(PHONE_SHEET_MIN_WIDTH).toBe(600);
    expect(REGULAR_MIN_WIDTH).toBe(700);
    expect(PHONE_SHEET_MIN_WIDTH).toBeLessThan(REGULAR_MIN_WIDTH);
  });

  for (const w of WIDTHS) {
    const [overlay, full, cls] = PHONE[w];
    it(`a phone page at ${w}: the pane ${overlay ? "the overlay drawer" : "the in-grid sidebar"}, the sheets ${full ? "full-screen" : "the iPad's"}, ${cls}, docked as the sidebar`, () => {
      expect(paneOverlayFor(w, "phone")).toBe(overlay);
      expect(fullSheetsFor(w, "phone")).toBe(full);
      expect(widthClassFor(w, "phone")).toBe(cls);
      expect(dockFor(widthClassFor(w, "phone"), "phone")).toBe("sidebar");
    });
    it(`an iPad page at ${w}: never the drawer, never full-screen sheets, its dock Phase 2's (${w >= 700 ? "sidebar" : "top"}) — the flag changes nothing`, () => {
      for (const flag of [true, false]) {
        expect(paneOverlayFor(w, "pad", flag)).toBe(false);
        expect(fullSheetsFor(w, "pad", flag)).toBe(false);
        expect(dockFor(widthClassFor(w, "pad", flag), "pad")).toBe(w >= 700 ? "sidebar" : "top");
      }
    });
    it(`the desktop at ${w}: neither, either way`, () => {
      for (const flag of [true, false]) {
        expect(paneOverlayFor(w, "desktop", flag)).toBe(false);
        expect(fullSheetsFor(w, "desktop", flag)).toBe(false);
      }
    });
    it(`with PHONE_REGULAR_LAYOUT off, a phone page at ${w} is Phase 13's: the drawer, full-screen sheets, compact`, () => {
      expect(paneOverlayFor(w, "phone", false)).toBe(true);
      expect(fullSheetsFor(w, "phone", false)).toBe(true);
      expect(widthClassFor(w, "phone", false)).toBe("compact");
      expect(dockFor(widthClassFor(w, "phone", false), "phone")).toBe("sidebar");
    });
  }

  it("the measured Duo pages (design-p15 §1): outer 382 × 644 the drawer and full sheets; inner tall 669 × 835 the drawer and the iPad's sheets; inner wide 867 × 635 the sidebar and the iPad's sheets", () => {
    expect([paneOverlayFor(382, "phone"), fullSheetsFor(382, "phone")]).toEqual([true, true]);
    expect([paneOverlayFor(669, "phone"), fullSheetsFor(669, "phone")]).toEqual([true, false]);
    expect([paneOverlayFor(867, "phone"), fullSheetsFor(867, "phone")]).toEqual([false, false]);
  });
});

/** The live answers (Phase 15): each from its own media query, read at the moment it is asked, with
 * `<html data-width>` and `<html data-sheet-width>` following them — a fresh module under a stand-in
 * page whose width the test moves, firing each query's `change` as WebKit does. */
describe("the live lines and their stamps (Phase 15, D15.2)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });
  /** A stand-in page `width` wide: `matchMedia("(min-width: Npx)")` answers by it, and `resize(w)`
   * moves it and fires every crossed query's change listeners. */
  const page = (width: number, dataset: Record<string, string>) => {
    let w = width;
    const queries: { n: number; last: boolean; ls: ((e: { matches: boolean }) => void)[]; mql: { matches: boolean; addEventListener: (t: string, l: (e: { matches: boolean }) => void) => void } }[] = [];
    const matchMedia = (q: string) => {
      const m = /\(min-width:\s*(\d+)px\)/.exec(q);
      const n = m ? Number(m[1]) : Infinity;
      const entry = {
        n,
        last: w >= n,
        ls: [] as ((e: { matches: boolean }) => void)[],
        mql: {
          get matches() {
            return w >= n;
          },
          addEventListener: (_t: string, l: (e: { matches: boolean }) => void) => entry.ls.push(l),
        },
      };
      if (m) queries.push(entry);
      return entry.mql;
    };
    vi.resetModules();
    vi.stubGlobal("document", { documentElement: { dataset } });
    vi.stubGlobal("window", { matchMedia, addEventListener: () => {} });
    vi.stubGlobal("requestAnimationFrame", (cb: () => void) => setTimeout(cb, 0));
    return {
      resize(to: number) {
        w = to;
        for (const q of queries) {
          if (q.last === w >= q.n) continue;
          q.last = w >= q.n;
          for (const l of [...q.ls]) l({ matches: q.last });
        }
      },
      queries: () => queries.map((q) => q.n),
    };
  };

  it("a phone page: the pane and the sheets switch live, each on its own line, the stamps with them — 382 → 867 → 669 → 867 → 382 (the Duo's sweep)", async () => {
    const dataset: Record<string, string> = { platform: "mobile", idiom: "phone" };
    const pg = page(382, dataset);
    const P = await import("./platform");
    P.installPlatformWatches();
    const seen: [number, boolean, boolean, string, string][] = [];
    const at = (w: number) => seen.push([w, P.phonePaneOverlay(), P.phoneFullSheets(), dataset.width, dataset.sheetWidth]);
    at(382);
    for (const w of [867, 669, 867, 382]) {
      pg.resize(w);
      at(w);
    }
    expect(seen).toEqual([
      [382, true, true, "compact", "compact"],
      [867, false, false, "regular", "regular"],
      [669, true, false, "compact", "regular"],
      [867, false, false, "regular", "regular"],
      [382, true, true, "compact", "compact"],
    ]);
    // One query per line, no more (the width class's and the sheets').
    expect(pg.queries().filter((n) => n === 700).length).toBe(1);
    expect(pg.queries().filter((n) => n === 600).length).toBe(1);
  });

  it("subscribers hear each line's crossings only: 669 → 699 → 700 → 600 → 599", async () => {
    const pg = page(669, { platform: "mobile", idiom: "phone" });
    const P = await import("./platform");
    const pane: string[] = [];
    const sheets: boolean[] = [];
    P.onWidthClassChange((w) => pane.push(w));
    P.onPhoneSheetsChange((full) => sheets.push(full));
    for (const w of [699, 700, 600, 599]) pg.resize(w);
    expect(pane).toEqual(["regular", "compact"]);
    expect(sheets).toEqual([true]);
  });

  it("an iPad page: never the drawer or full-screen sheets at any width, no data-sheet-width, and no sheet query made", async () => {
    const dataset: Record<string, string> = { platform: "mobile", idiom: "pad" };
    const pg = page(382, dataset);
    const P = await import("./platform");
    P.installPlatformWatches();
    P.onPhoneSheetsChange(() => {});
    for (const w of [382, 669, 867]) {
      pg.resize(w);
      expect([P.phonePaneOverlay(), P.phoneFullSheets()]).toEqual([false, false]);
    }
    expect(dataset.width).toBe("regular");
    expect("sheetWidth" in dataset).toBe(false);
    expect(pg.queries()).not.toContain(600);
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
    expect(caps.nativeMenus && caps.nativeConfirm && caps.windowDrag && caps.dataSection && caps.backgroundDim && caps.projectTracker).toBe(true);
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
        caps.displayMoveKeepsEdit ||
        caps.outlineAnchor ||
        caps.caretFollowSettles ||
        caps.caretSameStep,
    ).toBe(false);
    expect(fingerMode()).toBe(false);
    expect(stampedBy(1)).toBe(false);
    expect(Object.isFrozen(caps)).toBe(true);
    expect(lastPointerKind()).toBe("mouse");
    expect(widthClass()).toBe("regular");
    expect(phonePaneOverlay()).toBe(false);
    expect(phoneFullSheets()).toBe(false);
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
  // The caret rule's two answers: the Mac may MAKE a caret where there was none (Ryan, 2026-12-18); mobile
  // makes none, and moves one that was there in the same step as the change that takes its row away.
  for (const [name, dataset, makes, sameStep] of [
    ["the desktop (no stamp)", {}, true, false],
    ["an iPad", { platform: "mobile", idiom: "pad" }, false, true],
    ["an iPhone", { platform: "mobile", idiom: "phone" }, false, true],
  ] as const) {
    it(`caretMakes and caretSameStep on ${name}: ${makes}, ${sameStep}`, async () => {
      const c = await capsUnder(dataset);
      expect([c.caretMakes, c.caretSameStep]).toEqual([makes, sameStep]);
    });
  }
  // Ryan's 2026-12-19 mockup: the row's +, zoom and ⋯ in one pill on the desktop; mobile keeps its
  // slots and finger cells until he says otherwise.
  for (const [name, dataset, want] of [
    ["the desktop (no stamp)", {}, true],
    ["an iPad", { platform: "mobile", idiom: "pad" }, false],
    ["an iPhone", { platform: "mobile", idiom: "phone" }, false],
  ] as const) {
    it(`rowActionsPill on ${name}: ${want}`, async () => {
      expect((await capsUnder(dataset)).rowActionsPill).toBe(want);
    });
  }
  // Ryan, 2026-12-22: a stage's minus and its sticky name, "on the mac desktop app only".
  for (const [name, dataset, want] of [
    ["the desktop (no stamp)", {}, true],
    ["an iPad", { platform: "mobile", idiom: "pad" }, false],
    ["an iPhone", { platform: "mobile", idiom: "phone" }, false],
  ] as const) {
    it(`trackerStageCollapse on ${name}: ${want}`, async () => {
      expect((await capsUnder(dataset)).trackerStageCollapse).toBe(want);
    });
  }
  // Phase 15 (design-p15 D15.6, D15.10): what keeps an edit and the outline's place across a fold —
  // the phone only; the iPad and the desktop answer false, so their G4-1 and their scrolling are as
  // they were.
  const PHASE15 = ["displayMoveKeepsEdit", "outlineAnchor"] as const;
  const phase15Table: [string, Record<string, string>, Record<(typeof PHASE15)[number], boolean>][] = [
    ["the desktop (no stamp)", {}, { displayMoveKeepsEdit: false, outlineAnchor: false }],
    ["an iPad", { platform: "mobile", idiom: "pad" }, { displayMoveKeepsEdit: false, outlineAnchor: false }],
    ["mobile with no idiom (an iPad)", { platform: "mobile" }, { displayMoveKeepsEdit: false, outlineAnchor: false }],
    ["an iPhone", { platform: "mobile", idiom: "phone" }, { displayMoveKeepsEdit: true, outlineAnchor: true }],
  ];
  for (const [name, dataset, want] of phase15Table) {
    it(`Phase 15 (D15.6) on ${name}: ${PHASE15.map((k) => `${k} ${want[k]}`).join(", ")}`, async () => {
      const c = await capsUnder(dataset);
      expect(Object.fromEntries(PHASE15.map((k) => [k, c[k]]))).toEqual(want);
    });
  }
  // The Project Tracker (its plan's D9, D10, D20): its UI — the ⋯ menu's entries, the chips, the pane,
  // Presentation Mode — on the desktop and the iPad, never on the iPhone, which only carries the data.
  // Mobile with no idiom stamp is an iPad, as everywhere above, so it gets the tracker too.
  const TRACKER: [string, Record<string, string>, boolean][] = [
    ["the desktop (no stamp)", {}, true],
    ["an iPad", { platform: "mobile", idiom: "pad" }, true],
    ["mobile with no idiom (an iPad)", { platform: "mobile" }, true],
    ["an iPhone", { platform: "mobile", idiom: "phone" }, false],
  ];
  for (const [name, dataset, want] of TRACKER) {
    it(`the Project Tracker (D10, D20) on ${name}: projectTracker ${want}`, async () => {
      const c = await capsUnder(dataset);
      expect(c.projectTracker).toBe(want);
    });
  }
  // Ryan, 2026-12-19: the chips alone, on a phone page wide enough for them (the Duo unfolded, held wide).
  for (const [name, dataset] of TRACKER) {
    const want = name === "an iPhone";
    it(`the outliner's chips when wide on ${name}: trackerChipsWhenWide ${want}`, async () => {
      expect((await capsUnder(dataset)).trackerChipsWhenWide).toBe(want);
    });
  }
  // A desktop stamp the module does not know (anything but "mobile") is the desktop: the tracker.
  it("the Project Tracker on a page whose platform stamp is not \"mobile\" (the desktop, whatever its idiom stamp says): projectTracker true", async () => {
    expect((await capsUnder({ platform: "desktop", idiom: "phone" })).projectTracker).toBe(true);
  });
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
      /dataset\.(platform|idiom|pointer|width|sheetWidth|finger)\b/,
      /data-(platform|idiom|pointer|width|sheet-width|finger)\b/,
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
