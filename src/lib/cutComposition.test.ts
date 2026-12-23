// @vitest-environment happy-dom
// An accent left open on iOS (⌥E, then a finger on another field). The keys and the texts are the ones the
// iPad simulator gave on iOS 26.5 and 27.3 (2026-12-23); what WebKit would type is `execCommand`, recorded.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cutComposition, installAccentKeys } from "./cutComposition";

let uninstall = () => {};
let a: HTMLElement; // the field the accent was left open in
let b: HTMLElement; // the one the finger went to
/** Every keydown the app's own handlers saw at `b`, and those they take. */
let seen: string[];
let takes: string[];
let typed: string[];

const name = (e: KeyboardEvent) => `${e.metaKey ? "⌘" : ""}${e.shiftKey ? "⇧" : ""}${e.key}`;
beforeEach(() => {
  vi.useFakeTimers();
  document.body.innerHTML = `<div id="a" contenteditable>mc-b</div><div id="b" contenteditable>mc-z</div>`;
  a = document.querySelector("#a")!;
  b = document.querySelector("#b")!;
  [seen, takes, typed] = [[], [], []];
  b.addEventListener("keydown", (e) => {
    seen.push(name(e));
    if (takes.includes(name(e))) e.preventDefault();
  });
  document.execCommand = (cmd: string, _ui?: boolean, text?: string) => typed.push(cmd === "insertText" ? text! : cmd) > 0;
  uninstall = installAccentKeys();
});
afterEach(() => {
  uninstall();
  vi.useRealTimers();
});

/** An event with its `data` (happy-dom's own have none); answers whether it was prevented. */
const say = (el: HTMLElement, type: string, data: string) => !el.dispatchEvent(Object.assign(new Event(type, { bubbles: true, cancelable: true }), { data }));
const compose = (el: HTMLElement, data: string) => say(el, "compositionupdate", data);
/** A hardware key at `el`; answers whether it was prevented, so that UIKit types nothing for it. */
const key = (k: string, code: string, init: KeyboardEventInit = {}, el = b) =>
  !el.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: k, code, ...init }));
/** What UIKit types into `b`; answers whether it was stopped. */
const text = (data: string) => say(b, "textInput", data);

describe("the first key after an accent left open in another field (iOS)", () => {
  it("Return, ⌫ and Tab reach the app's handlers as themselves, and their control character is never typed", () => {
    for (const [raw, code, clean] of [["´\r", "Enter", "Enter"], ["´\b", "Backspace", "Backspace"], ["´\t", "Tab", "Tab"]]) {
      compose(a, "´");
      takes = [clean];
      seen = [];
      expect(key(raw, code), clean).toBe(true);
      expect(seen, clean).toEqual([clean]);
    }
    expect(typed).toEqual([]);
  });

  it("…and does what WebKit does with it when no handler takes it: ⌫ deletes, Return breaks the line, Tab is left to its event", () => {
    compose(a, "´");
    expect(key("´\b", "Backspace")).toBe(true);
    compose(a, "´");
    expect(key("´\r", "Enter")).toBe(true);
    compose(a, "´");
    expect(key("´\t", "Tab")).toBe(false);
    expect(typed).toEqual(["delete", "insertLineBreak"]);
  });

  it("a letter goes in alone, before the accent or under it, with its shift; a space is a space", () => {
    for (const [accent, raw, letter, code = "KeyX"] of [["´", "´x", "x"], ["´", "´X", "X"], ["´", "é", "e"], ["¨", "Ü", "U"], ["ˆ", "ê", "e"], ["`", "à", "a"], ["˜", "ñ", "n"], ["´", "ế", "ê"], ["´", "´", " ", "Space"]]) {
      typed = [];
      compose(a, accent);
      expect(key(raw, code), raw).toBe(true);
      expect(typed, raw).toEqual([letter]);
    }
  });

  it("strips the accent that was left open and no other: é is é after a ^", () => {
    compose(a, "^");
    expect(key("é", "Digit2")).toBe(false);
    expect(typed).toEqual([]);
  });

  it("is over with the key that uses the dead key up, whatever that key is; Shift does not", () => {
    for (const [k, code] of [["Escape", "Escape"], ["ArrowLeft", "ArrowLeft"], ["Delete", "Unidentified"], ["é", "KeyE"], ["x", "KeyX"]]) {
      compose(a, "´");
      key("Shift", "ShiftLeft");
      key(k, code);
      typed = [];
      expect(key("é", "Digit2"), k).toBe(false);
      expect(typed, k).toEqual([]);
    }
    compose(a, "´");
    key("Shift", "ShiftLeft");
    expect(key("´X", "KeyX")).toBe(true);
    expect(typed).toEqual(["X"]);
  });

  it("a second ⌥E leaves no accent behind and the letter after it has its own", () => {
    compose(a, "´");
    key("Alt", "AltLeft");
    expect(key("´", "KeyE")).toBe(true);
    expect(seen).toEqual(["Alt"]);
    expect(key("é", "KeyE")).toBe(false); // UIKit types it
    compose(a, "´");
    key("´", "KeyE");
    takes = ["Enter"];
    expect(key("´\r", "Enter")).toBe(true);
    expect(typed).toEqual([]);
  });

  it("a shortcut keeps its meaning: the app's own, and WebKit's when the app has none", () => {
    takes = ["⌘4", "⌘Enter"];
    compose(a, "´");
    expect(key("´4", "Digit4", { metaKey: true })).toBe(true);
    compose(a, "´");
    expect(key("´\r", "Enter", { metaKey: true })).toBe(true);
    compose(a, "´");
    expect(key("á", "KeyA", { metaKey: true })).toBe(false); // Select All
    expect(seen).toEqual(["⌘4", "⌘Enter", "⌘a"]);
    expect(typed).toEqual([]);
  });

  it("starts an empty row with the capital the keyboard gives to what it types itself", () => {
    b.setAttribute("autocapitalize", "sentences");
    compose(a, "´");
    expect(key("´x", "KeyX")).toBe(true);
    b.textContent = "";
    compose(a, "´");
    expect(key("´x", "KeyX")).toBe(false);
    expect(text("´X")).toBe(true);
    compose(a, "´");
    expect(key("´", "Space")).toBe(true);
    expect(typed).toEqual(["x", "X", " "]);
  });

  it("knows nothing of a word, of a letter, or of no composition; and the Mac never installs it", () => {
    for (const data of ["にほん", "か", "n", ""]) {
      compose(a, data);
      expect(key("é", "KeyE"), data).toBe(false);
    }
    uninstall();
    compose(a, "´");
    expect(key("´\r", "Enter")).toBe(false);
    expect(typed).toEqual([]);
  });
});

describe("the text UIKit types past the keydown while a composition is open (iOS)", () => {
  it("Return after an accent in its OWN field: the accent stays, the key is pressed once the composition is over", () => {
    compose(b, "´");
    expect(key("´\r", "Enter", { isComposing: true })).toBe(false);
    expect(text("ć\r")).toBe(true);
    expect(typed).toEqual(["ć"]);
    seen = [];
    b.focus();
    takes = ["Enter"];
    vi.runAllTimers();
    expect(seen).toEqual(["Enter"]);
    expect(typed).toEqual(["ć"]);
  });

  it("⌫ after one takes the accent back, off the letter it was put on, and nothing else", () => {
    compose(b, "´");
    key("´\b", "Backspace", { isComposing: true });
    expect(text("ć\b")).toBe(true);
    compose(b, "´");
    key("´\b", "Backspace", { isComposing: true });
    expect(text("´\b")).toBe(true);
    vi.runAllTimers();
    expect(typed).toEqual(["c"]);
  });

  it("a letter in the accent's own field is the input method's", () => {
    compose(b, "´");
    expect(key("é", "KeyE", { isComposing: true })).toBe(false);
    expect(text("é")).toBe(false);
    expect(typed).toEqual([]);
  });

  it("a composition left open in a NOTE is open to WebKit still: the key is pressed at once, and what UIKit does for it as well is stopped, for that key alone", () => {
    const press = (raw: string, code: string) => {
      compose(a, "´");
      expect(key(raw, code, { isComposing: true })).toBe(true);
    };
    let claims = 0;
    b.addEventListener("beforeinput", () => claims++);
    const edit = () => say(b, "beforeinput", "");
    press("´x", "KeyX");
    expect([edit(), edit(), claims]).toEqual([true, true, 0]); // the letter before the caret, then "ćx"
    expect(key("z", "KeyZ")).toBe(false);
    expect(edit()).toBe(false);
    takes = ["Enter"];
    press("´\r", "Enter");
    vi.advanceTimersByTime(300);
    expect(edit()).toBe(false); // a paste, say
    expect(typed).toEqual(["x"]);
    expect(seen).toEqual(["x", "z", "Enter"]);
    b.setAttribute("autocapitalize", "sentences");
    b.textContent = "";
    press("é", "KeyE");
    expect(typed).toEqual(["x", "E"]);
  });

  it("⌃H, whose keydown says h, types no control character either", () => {
    compose(a, "´");
    key("h", "KeyH", { ctrlKey: true });
    expect(text("ć\b")).toBe(true);
    expect(typed).toEqual(["c"]);
  });

  it("leaves everything else that is typed or pasted alone", () => {
    for (const data of ["x", "´", "\r", "a\t", "a\r", "two words"]) expect(text(data), data).toBe(false);
    expect(typed).toEqual([]);
  });
});

it("cutComposition leaves no text in the old editor for WebKit to select", () => {
  a.innerHTML = "mc-b <b>´</b>bravo";
  cutComposition(a);
  expect(a.textContent).toBe("");
  expect(a.querySelector("b")).not.toBeNull();
});
