// @vitest-environment happy-dom
// The page's half of the native key bridge (design-p3 §3.4, §10.1): the payload's shape guard, the
// one synthetic keydown and where it lands, the route it carries, principle 4's page-side table,
// and the View-command claim (the trusted check and the sheet injected — happy-dom cannot make a
// trusted event).
import { afterEach, describe, expect, it } from "vitest";
import {
  bridgedVia,
  claimMenuKeys,
  dispatchKey,
  ENTER_KEY,
  isNativeKeyPayload,
  isNativePinchPayload,
  MENU_SIGS,
  PAGE_SYNTHESIZED,
  REDO_KEY,
  SHIFT_ENTER_KEY,
  UNDO_KEY,
  type NativeKey,
} from "./nativeInput";

/** `native_keys::Payload { key: EQUAL, via: "menu" }` as serde writes it — the literal cargo pins
 * (`src-tauri/src/native_keys.rs`) and qa sends. */
const CARGO_LITERAL = '{"key":"=","code":"Equal","meta":true,"shift":false,"alt":false,"ctrl":false,"via":"menu"}';
const EQUAL: NativeKey = { key: "=", code: "Equal", meta: true, shift: false, alt: false, ctrl: false };

afterEach(() => {
  document.body.innerHTML = "";
});

describe("isNativeKeyPayload", () => {
  it("accepts the cargo literal and each native route", () => {
    expect(isNativeKeyPayload(JSON.parse(CARGO_LITERAL))).toBe(true);
    for (const via of ["menu", "action", "undo"]) expect(isNativeKeyPayload({ ...EQUAL, via }), via).toBe(true);
  });
  it("rejects an unknown route, a page-only route, missing fields and wrong types", () => {
    for (const via of ["native", "synthetic", "history", "input", "MENU", "", undefined, 1]) {
      expect(isNativeKeyPayload({ ...EQUAL, via }), String(via)).toBe(false);
    }
    for (const k of ["key", "code", "meta", "shift", "alt", "ctrl"]) {
      const p: Record<string, unknown> = { ...EQUAL, via: "menu" };
      delete p[k];
      expect(isNativeKeyPayload(p), `without ${k}`).toBe(false);
    }
    expect(isNativeKeyPayload({ ...EQUAL, meta: "true", via: "menu" })).toBe(false);
    expect(isNativeKeyPayload({ ...EQUAL, key: 61, via: "menu" })).toBe(false);
    expect(isNativeKeyPayload({ ...EQUAL, key: "", via: "menu" })).toBe(false);
    for (const p of [null, undefined, "x", 3, [], true]) expect(isNativeKeyPayload(p), String(p)).toBe(false);
  });
});

describe("isNativePinchPayload", () => {
  it("accepts native_keys::Pinch's three phases as serde writes them, a change only with a finite positive scale", () => {
    for (const p of ['{"phase":"start"}', '{"phase":"change","scale":1.5}', '{"phase":"end"}']) expect(isNativePinchPayload(JSON.parse(p)), p).toBe(true);
    for (const p of [{ phase: "change" }, { phase: "change", scale: Number.NaN }, { phase: "change", scale: Infinity }, { phase: "change", scale: 0 }, { phase: "change", scale: "1.5" }, { phase: "begin" }, {}, null, "start", 3]) {
      expect(isNativePinchPayload(p), JSON.stringify(p)).toBe(false);
    }
  });
});

describe("dispatchKey", () => {
  it("dispatches ONE untrusted, cancelable, bubbling keydown with the key's fields, its route set before any listener runs", () => {
    const seen: { via: string; key: string; code: string; meta: boolean; trusted: boolean; cancelable: boolean; bubbles: boolean }[] = [];
    const on = (e: Event) => {
      const k = e as KeyboardEvent;
      seen.push({ via: bridgedVia(e), key: k.key, code: k.code, meta: k.metaKey, trusted: e.isTrusted === true, cancelable: e.cancelable, bubbles: e.bubbles });
    };
    window.addEventListener("keydown", on, true);
    dispatchKey(EQUAL, "menu");
    window.removeEventListener("keydown", on, true);
    expect(seen).toEqual([{ via: "menu", key: "=", code: "Equal", meta: true, trusted: false, cancelable: true, bubbles: true }]);
  });

  it("targets the focused element, and document.body when nothing (or <html>) has focus", () => {
    document.body.innerHTML = '<div id="ed" contenteditable="true" tabindex="0">abc</div>';
    const ed = document.getElementById("ed")!;
    const at: EventTarget[] = [];
    const on = (e: Event) => at.push(e.target!);
    window.addEventListener("keydown", on, true);
    ed.focus();
    expect(document.activeElement).toBe(ed);
    dispatchKey(UNDO_KEY, "undo");
    ed.blur();
    dispatchKey(UNDO_KEY, "undo");
    dispatchKey(UNDO_KEY, "undo", document.documentElement);
    dispatchKey(UNDO_KEY, "undo", null);
    window.removeEventListener("keydown", on, true);
    expect(at).toEqual([ed, document.body, document.body, document.body]);
  });

  it("answers whether a handler prevented it", () => {
    const stop = (e: Event) => e.preventDefault();
    expect(dispatchKey(EQUAL, "action")).toBe(false);
    window.addEventListener("keydown", stop);
    expect(dispatchKey(EQUAL, "action")).toBe(true);
    window.removeEventListener("keydown", stop);
  });

  it("names any other event by its trust: native when trusted, synthetic otherwise", () => {
    expect(bridgedVia(new KeyboardEvent("keydown", { key: "a" }))).toBe("synthetic");
    expect(bridgedVia({ isTrusted: true } as Event)).toBe("native");
  });
});

describe("PAGE_SYNTHESIZED (principle 4's page-side exceptions)", () => {
  it("has exactly its five entries: Enter, ⇧Enter, a lone newline as Enter, ⌘Z and ⇧⌘Z", () => {
    expect(Object.keys(PAGE_SYNTHESIZED).sort()).toEqual(["historyRedo", "historyUndo", "insertLineBreak", "insertParagraph", "newline"]);
    expect(PAGE_SYNTHESIZED).toEqual({ insertParagraph: ENTER_KEY, insertLineBreak: SHIFT_ENTER_KEY, newline: ENTER_KEY, historyUndo: UNDO_KEY, historyRedo: REDO_KEY });
    expect(UNDO_KEY).toEqual({ key: "z", code: "KeyZ", meta: true, shift: false, alt: false, ctrl: false });
    expect(REDO_KEY).toEqual({ key: "z", code: "KeyZ", meta: true, shift: true, alt: false, ctrl: false });
    expect(ENTER_KEY).toEqual({ key: "Enter", code: "Enter", meta: false, shift: false, alt: false, ctrl: false });
    expect(SHIFT_ENTER_KEY).toEqual({ key: "Enter", code: "Enter", meta: false, shift: true, alt: false, ctrl: false });
    expect(Object.isFrozen(PAGE_SYNTHESIZED) && Object.isFrozen(UNDO_KEY)).toBe(true);
  });
});

describe("claimMenuKeys", () => {
  const keyOf = (sig: string): KeyboardEventInit => {
    const meta = sig.includes("⌘");
    const shift = sig.includes("⇧");
    const alt = sig.includes("⌥");
    const ctrl = sig.includes("⌃");
    const code = sig.replace(/[⌘⌃⌥⇧]/g, "");
    return { code, key: code.replace(/^Key|^Digit/, "").toLowerCase(), metaKey: meta, shiftKey: shift, altKey: alt, ctrlKey: ctrl, cancelable: true, bubbles: true };
  };
  const trusted = { trusted: () => true, sheetOpen: () => false };
  const press = (init: KeyboardEventInit, env = trusted, target: EventTarget = document.body) => {
    const e = new KeyboardEvent("keydown", init);
    Object.defineProperty(e, "target", { value: target });
    claimMenuKeys(e, env);
    return e.defaultPrevented;
  };

  it("prevents a trusted keydown with a View command's signature that nothing prevented", () => {
    expect(MENU_SIGS.length).toBe(10);
    for (const s of MENU_SIGS) expect(press(keyOf(s)), s).toBe(true);
  });

  it("leaves an untrusted one (the bridge's own), any other key, and one already prevented", () => {
    for (const s of MENU_SIGS) expect(press(keyOf(s), { trusted: () => false, sheetOpen: () => false }), s).toBe(false);
    for (const s of ["⌘KeyZ", "⌘KeyB", "⌘⇧BracketLeft", "KeyE", "⌘⌥KeyE", "⌘⌃Equal"]) expect(press(keyOf(s)), s).toBe(false);
    // One a handler already prevented is not touched again (a spy stands in for the event).
    let calls = 0;
    const done = { ...keyOf("⌘Equal"), defaultPrevented: true, target: document.body, preventDefault: () => calls++ } as unknown as KeyboardEvent;
    claimMenuKeys(done, trusted);
    expect(calls).toBe(0);
  });

  it("exempts ⌥⇧F at an editable field while the template sheet is open (the Mac types \"Ï\" there) — and only then", () => {
    document.body.innerHTML = '<div id="body" contenteditable="true">abc</div><input id="name" /><textarea id="t"></textarea><button id="b"></button>';
    const sheet = { trusted: () => true, sheetOpen: () => true };
    const f = keyOf("⌥⇧KeyF");
    expect(press(f, sheet, document.getElementById("body")!)).toBe(false);
    expect(press(f, sheet, document.getElementById("name")!)).toBe(false);
    expect(press(f, sheet, document.getElementById("t")!)).toBe(false);
    expect(press(f, sheet, document.getElementById("b")!)).toBe(true);
    expect(press(f, trusted, document.getElementById("body")!)).toBe(true);
    // …and never ⌘[ in the sheet: the claim keeps UIKit from running the View command twice.
    expect(press(keyOf("⌘BracketLeft"), sheet, document.getElementById("body")!)).toBe(true);
  });
});
