// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { keydownRecord, keyTrace, MASKED, menuItemIndex, sigOf } from "./recorder";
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
