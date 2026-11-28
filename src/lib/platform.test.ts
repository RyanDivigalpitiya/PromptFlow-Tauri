import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";
import {
  caps,
  dockFor,
  idiom,
  isPhantomPress,
  lastPointerKind,
  OUTLINE_MIN,
  platform,
  pressKind,
  REGULAR_MIN_WIDTH,
  widthClass,
  widthClassFor,
} from "./platform";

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

  it("docks the focus pane as a sidebar when regular, on top when compact", () => {
    expect(dockFor("regular")).toBe("sidebar");
    expect(dockFor("compact")).toBe("top");
    expect(dockFor(widthClassFor(700, "pad"))).toBe("sidebar");
    expect(dockFor(widthClassFor(699, "pad"))).toBe("top");
    expect(dockFor(widthClassFor(1400, "phone"))).toBe("top");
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
        caps.touchGestures,
    ).toBe(false);
    expect(Object.isFrozen(caps)).toBe(true);
    expect(lastPointerKind()).toBe("mouse");
    expect(widthClass()).toBe("regular");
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
      /dataset\.(platform|idiom|pointer|width)\b/,
      /data-(platform|idiom|pointer|width)\b/,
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
