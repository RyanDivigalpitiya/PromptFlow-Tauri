// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";
import type { KeyboardPayload } from "../lib/keyboardModel";

// `installKeyboard` listens through `api.onKeyboard`, which reaches Tauri: stubbed, keeping the
// callback so a test can hand it payloads.
const listeners: ((p: unknown) => void)[] = [];
const unlisten = vi.fn();
vi.mock("../lib/api", () => ({
  onKeyboard: vi.fn((cb: (p: unknown) => void) => {
    listeners.push(cb);
    return Promise.resolve(unlisten);
  }),
}));

const api = await import("../lib/api");
const { coverPx, dismissField, DISPLAY_MOVE_WINDOW_MS, HIDE_ALONE_MS, HIDE_END_GRACE_MS, hideAfterMove, hideArmsEnd, hideEndDisarmedBy, hideEndVerdict, installKeyboard, KEYBOARD_REST, keyboardPutDown, nextKeyboard, openStripForKeyboard, stripForcedShut, useKeyboard } = await import("./keyboard");
const { HIDE_END_EVENT } = await import("../lib/keyboardModel");

const pay = (o: Partial<KeyboardPayload>): KeyboardPayload => ({
  phase: "show",
  overlap: 400,
  height: 400,
  duration: 250,
  curve: 7,
  docked: true,
  local: true,
  seq: 1,
  ...o,
});

describe("the keyboard's state", () => {
  it("installs nothing at import: the desktop never listens", () => {
    expect(api.onKeyboard).not.toHaveBeenCalled();
    expect(useKeyboard.getState()).toEqual(KEYBOARD_REST);
  });

  it("moves to a newer payload, and drops one whose seq is not newer", () => {
    const s = nextKeyboard(KEYBOARD_REST, pay({ seq: 3 }));
    expect(s).toMatchObject({ phase: "show", overlap: 400, height: 400, docked: true, soft: true, duration: 250, seq: 3 });
    expect(nextKeyboard(s!, pay({ seq: 3, phase: "hide" }))).toBeNull();
    expect(nextKeyboard(s!, pay({ seq: 2, phase: "hide" }))).toBeNull();
    expect(nextKeyboard(s!, pay({ seq: 4, phase: "hide", overlap: 0, height: 0, docked: false }))).toMatchObject({ phase: "hide", soft: false, seq: 4 });
  });

  it("is soft only docked and 120 px tall, never while hiding", () => {
    expect(nextKeyboard(KEYBOARD_REST, pay({ height: 119, overlap: 119 }))!.soft).toBe(false);
    expect(nextKeyboard(KEYBOARD_REST, pay({ height: 120, overlap: 120 }))!.soft).toBe(true);
    expect(nextKeyboard(KEYBOARD_REST, pay({ docked: false, overlap: 0 }))!.soft).toBe(false);
    expect(nextKeyboard(KEYBOARD_REST, pay({ phase: "hide" }))!.soft).toBe(false);
  });

  it("covers a hardware keyboard's docked bar, and nothing else", () => {
    expect(coverPx({ phase: "show", docked: true, soft: false, overlap: 46 })).toBe(46);
    expect(coverPx({ phase: "change", docked: true, soft: true, overlap: 400 })).toBe(0);
    expect(coverPx({ phase: "show", docked: false, soft: false, overlap: 0 })).toBe(0);
    expect(coverPx({ phase: "hide", docked: true, soft: false, overlap: 46 })).toBe(0);
  });

  it("holds the TOP strip shut while a soft keyboard is up (D12.7) — mobile only, never the sidebar, never once opened by hand", () => {
    const up = { soft: true, local: true, stripOverride: false };
    expect(stripForcedShut(up, "top", true)).toBe(true);
    expect(stripForcedShut(up, "sidebar", true)).toBe(false);
    expect(stripForcedShut({ soft: false, local: true, stripOverride: false }, "top", true)).toBe(false);
    expect(stripForcedShut({ soft: true, local: true, stripOverride: true }, "top", true)).toBe(false);
    expect(stripForcedShut(up, "top", false), "the desktop").toBe(false);
    expect(stripForcedShut(up, "top"), "outside a page the caps are the desktop's").toBe(false);
  });

  it("leaves the strip open for ANOTHER app's soft keyboard (local false) — as the toolbar does (review R6)", () => {
    expect(stripForcedShut({ soft: true, local: false, stripOverride: false }, "top", true)).toBe(false);
    // …from the payload on: a foreign soft keyboard is soft, but holds nothing shut.
    const foreign = nextKeyboard(KEYBOARD_REST, pay({ seq: 1, local: false }))!;
    expect(foreign.soft).toBe(true);
    expect(stripForcedShut(foreign, "top", true)).toBe(false);
    expect(stripForcedShut(nextKeyboard(KEYBOARD_REST, pay({ seq: 1 }))!, "top", true)).toBe(true);
  });

  it("keeps the strip's override across keyboard changes and clears it at a hide", () => {
    const s = nextKeyboard(KEYBOARD_REST, pay({ seq: 1 }))!;
    expect(s.stripOverride).toBe(false);
    const opened = { ...s, stripOverride: true };
    expect(nextKeyboard(opened, pay({ seq: 2, phase: "change", height: 425, overlap: 425 }))!.stripOverride).toBe(true);
    expect(nextKeyboard(opened, pay({ seq: 2, phase: "hide", height: 0, overlap: 0, docked: false }))!.stripOverride).toBe(false);
  });

  it("installKeyboard: guards the shape and the seq, writes --pf-kb-dur and --pf-kb-cover, then the state", () => {
    const off = installKeyboard();
    expect(listeners).toHaveLength(1);
    const send = listeners[0];
    const root = document.documentElement.style;
    send({ phase: "show", overlap: "400" });
    expect(useKeyboard.getState().seq).toBe(0);
    send(pay({ seq: 5, overlap: 46, height: 46, duration: 0 }));
    expect(useKeyboard.getState()).toMatchObject({ seq: 5, soft: false, docked: true, overlap: 46 });
    expect(root.getPropertyValue("--pf-kb-cover")).toBe("46px");
    expect(root.getPropertyValue("--pf-kb-dur")).toBe("0ms");
    send(pay({ seq: 4, overlap: 400, height: 400 }));
    expect(useKeyboard.getState().seq).toBe(5);
    send(pay({ seq: 6, phase: "change", duration: 383.3 }));
    expect(useKeyboard.getState()).toMatchObject({ seq: 6, soft: true, phase: "change" });
    expect(root.getPropertyValue("--pf-kb-cover")).toBe("0px");
    expect(root.getPropertyValue("--pf-kb-dur")).toBe("383ms");
    openStripForKeyboard();
    expect(useKeyboard.getState().stripOverride).toBe(true);
    send(pay({ seq: 7, phase: "hide", overlap: 0, height: 0, docked: false }));
    expect(useKeyboard.getState()).toMatchObject({ seq: 7, soft: false, stripOverride: false });
    off();
  });
});

/** Gate 4's G4-1: the soft keyboard's own hide key ends the edit, as the toolbar's Dismiss does —
 * only with NO hardware keyboard connected, so the folio attached mid-edit (the same hide, as the
 * page sees it) never ends one. */
/** A row's editor, focused; the keyboard up (a docked soft one); the listener's send. `moves` is
 * the phone's display-move rule (Phase 15, D15.6; the iPad's and the desktop's answer false). */
const stage = (hideEnds = true, moves = false) => {
  vi.useFakeTimers();
  useKeyboard.setState({ ...KEYBOARD_REST });
  listeners.length = 0;
  document.body.innerHTML = "";
  const ed = document.createElement("div");
  ed.className = "node-editor";
  ed.contentEditable = "true";
  ed.tabIndex = 0;
  document.body.appendChild(ed);
  ed.focus();
  const ends: unknown[] = [];
  const onEnd = (e: Event) => ends.push((e as CustomEvent).detail);
  window.addEventListener(HIDE_END_EVENT, onEnd);
  const off = installKeyboard(hideEnds, moves);
  const send = listeners[0];
  send(pay({ seq: 1, hardware: false, since: null }));
  const done = () => {
    off();
    window.removeEventListener(HIDE_END_EVENT, onEnd);
    vi.useRealTimers();
  };
  return { ed, send, ends, done };
};

describe("the soft keyboard's own hide key (gate 4's G4-1)", () => {
  const up = { soft: true, local: true };
  const hide = (o: Partial<KeyboardPayload> = {}): KeyboardPayload => pay({ phase: "hide", overlap: 0, height: 0, docked: false, hardware: false, since: 2322.4, ...o });

  it("arms only a hide of a docked SOFT keyboard of this app's, with NO hardware keyboard — exactly false", () => {
    expect(hideArmsEnd(up, hide())).toBe(true);
    expect(hideArmsEnd(up, hide({ hardware: true })), "the folio attached: a hardware keyboard").toBe(false);
    expect(hideArmsEnd(up, hide({ hardware: null })), "GameController could not say").toBe(false);
    expect(hideArmsEnd(up, hide({ hardware: undefined })), "a build before G4-1").toBe(false);
    expect(hideArmsEnd(up, hide({ local: false })), "another app's keyboard").toBe(false);
    expect(hideArmsEnd({ soft: true, local: false }, hide()), "another app's keyboard was up").toBe(false);
    expect(hideArmsEnd({ soft: false, local: true }, hide()), "nothing soft was up: UIKit's second hide of the pair, a bar's, a floating keyboard's").toBe(false);
    expect(hideArmsEnd(up, pay({ phase: "change", hardware: false })), "not a hide").toBe(false);
  });

  it("arms only a hide that came ALONE — never iPadOS's own, straight after a frame change (Ryan's log)", () => {
    expect(HIDE_ALONE_MS).toBe(100);
    expect(hideArmsEnd(up, hide({ since: 399 })), "the hide key's, 399 ms after the last keyboard event").toBe(true);
    expect(hideArmsEnd(up, hide({ since: HIDE_ALONE_MS })), "at the floor").toBe(true);
    expect(hideArmsEnd(up, hide({ since: 14 })), "a Stage Manager window dragged with the keyboard up (t 7847028)").toBe(false);
    expect(hideArmsEnd(up, hide({ since: 24 })), "the folio's, after its frame change (t 8437788)").toBe(false);
    expect(hideArmsEnd(up, hide({ since: 8 })), "leaving Stage Manager (t 7878610)").toBe(false);
    expect(hideArmsEnd(up, hide({ since: null })), "no gap: the first payload").toBe(false);
    expect(hideArmsEnd(up, hide({ since: undefined })), "a build before it").toBe(false);
  });

  it("is disarmed by a keyboard back or a reading that is no longer 'none', never by UIKit's second hide", () => {
    expect(hideEndDisarmedBy(hide())).toBeNull();
    expect(hideEndDisarmedBy(hide({ hardware: true })), "the folio's keyboard connected after UIKit's hide").toBe("hardware");
    expect(hideEndDisarmedBy(hide({ hardware: null }))).toBe("hardware");
    expect(hideEndDisarmedBy(pay({ phase: "show", hardware: false }))).toBe("keyboard");
    expect(hideEndDisarmedBy(pay({ phase: "change", overlap: 46, height: 46, hardware: false }))).toBe("keyboard");
  });

  it("ends the edit at the grace's end only on the same field, the page visible throughout", () => {
    expect(hideEndVerdict({ sameField: true, visible: true, wasHidden: false })).toBe("ended");
    expect(hideEndVerdict({ sameField: false, visible: true, wasHidden: false })).toBe("moved");
    expect(hideEndVerdict({ sameField: true, visible: false, wasHidden: false })).toBe("hidden");
    expect(hideEndVerdict({ sameField: true, visible: true, wasHidden: true })).toBe("hidden");
  });


  it("the hide key: the editor still focused, no hardware keyboard — blurred after the grace, as Dismiss blurs it", () => {
    const { ed, send, ends, done } = stage();
    expect(document.activeElement).toBe(ed);
    send(hide({ seq: 2 }));
    send(hide({ seq: 3, since: 8.6 }));
    vi.advanceTimersByTime(HIDE_END_GRACE_MS - 1);
    expect(document.activeElement, "not before the grace").toBe(ed);
    vi.advanceTimersByTime(1);
    expect(document.activeElement).toBe(document.body);
    expect(ends).toEqual([expect.objectContaining({ seq: 2, verdict: "ended" })]);
    done();
  });

  it("the folio attached mid-edit (a hardware keyboard at the hide) never ends the edit", () => {
    const { ed, send, ends, done } = stage();
    send(hide({ seq: 2, hardware: true }));
    send(hide({ seq: 3, hardware: true }));
    vi.advanceTimersByTime(HIDE_END_GRACE_MS * 3);
    expect(document.activeElement).toBe(ed);
    expect(ends, "nothing armed").toEqual([]);
    done();
  });

  it("…nor when GameController reports the folio's keyboard after UIKit's hide, inside the grace", () => {
    const { ed, send, ends, done } = stage();
    send(hide({ seq: 2 }));
    vi.advanceTimersByTime(HIDE_END_GRACE_MS / 2);
    send(hide({ seq: 3, hardware: true }));
    vi.advanceTimersByTime(HIDE_END_GRACE_MS * 3);
    expect(document.activeElement).toBe(ed);
    expect(ends).toEqual([expect.objectContaining({ seq: 2, verdict: "hardware" })]);
    done();
  });

  it("a keyboard back inside the grace, focus moved, or the page hidden: the edit is left alone", () => {
    {
      const { ed, send, ends, done } = stage();
      send(hide({ seq: 2 }));
      send(pay({ seq: 3, phase: "show", hardware: false }));
      vi.advanceTimersByTime(HIDE_END_GRACE_MS * 2);
      expect(document.activeElement).toBe(ed);
      expect(ends).toEqual([expect.objectContaining({ verdict: "keyboard" })]);
      done();
    }
    {
      const { send, ends, done } = stage();
      send(hide({ seq: 2 }));
      const other = document.createElement("input");
      document.body.appendChild(other);
      other.focus();
      vi.advanceTimersByTime(HIDE_END_GRACE_MS);
      expect(document.activeElement).toBe(other);
      expect(ends).toEqual([expect.objectContaining({ verdict: "moved" })]);
      done();
    }
    {
      const { ed, send, ends, done } = stage();
      send(hide({ seq: 2 }));
      const vis = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
      document.dispatchEvent(new Event("visibilitychange"));
      vis.mockReturnValue("visible");
      vi.advanceTimersByTime(HIDE_END_GRACE_MS);
      vis.mockRestore();
      expect(document.activeElement).toBe(ed);
      expect(ends).toEqual([expect.objectContaining({ verdict: "hidden" })]);
      done();
    }
  });

  it("a Stage Manager window dragged with the keyboard up (a frame change, its hide 14 ms after, the keyboard back 1.3 s later) never ends the edit", () => {
    const { ed, send, ends, done } = stage();
    send(pay({ seq: 2, phase: "change", overlap: 392, hardware: false, since: 5000 }));
    send(hide({ seq: 3, since: 14 }));
    vi.advanceTimersByTime(1300);
    send(pay({ seq: 4, phase: "show", hardware: false, since: 1300 }));
    vi.advanceTimersByTime(HIDE_END_GRACE_MS * 2);
    expect(document.activeElement).toBe(ed);
    expect(ends, "nothing armed").toEqual([]);
    done();
  });

  it("a finger on the page inside the grace hands the decision to its tap (a trackpad's pointer does not)", () => {
    const { ed, send, ends, done } = stage();
    send(hide({ seq: 2 }));
    window.dispatchEvent(new PointerEvent("pointerdown", { pointerType: "mouse" }));
    vi.advanceTimersByTime(HIDE_END_GRACE_MS / 2);
    window.dispatchEvent(new PointerEvent("pointerdown", { pointerType: "touch" }));
    vi.advanceTimersByTime(HIDE_END_GRACE_MS * 2);
    expect(document.activeElement).toBe(ed);
    expect(ends).toEqual([expect.objectContaining({ seq: 2, verdict: "touched" })]);
    done();
  });

  it("keyboardPutDown: true from the hide key on, through the finger that disarms the end — until a keyboard is back, a field takes the focus, or the edit ends", () => {
    const put = (then: (s: ReturnType<typeof stage>) => void) => {
      const s = stage();
      expect(keyboardPutDown(), "the keyboard up").toBe(false);
      s.send(hide({ seq: 2 }));
      s.send(hide({ seq: 3, since: 8.6 }));
      expect(keyboardPutDown(), "UIKit's pair of hides").toBe(true);
      window.dispatchEvent(new PointerEvent("pointerdown", { pointerType: "touch" }));
      vi.advanceTimersByTime(HIDE_END_GRACE_MS * 2);
      expect([document.activeElement, keyboardPutDown()], "a finger: the edit is his tap's to decide").toEqual([s.ed, true]);
      then(s);
      const now = keyboardPutDown();
      s.done();
      return now;
    };
    expect(put(() => {}), "nothing since").toBe(true);
    expect(keyboardPutDown(), "uninstalled").toBe(false);
    expect(put((s) => s.send(pay({ seq: 4, hardware: false })))).toBe(false);
    expect(put((s) => s.send(hide({ seq: 4, hardware: true }))), "a hardware keyboard connected").toBe(false);
    expect(put((s) => (s.ed.blur(), s.ed.focus())), "a field takes the focus").toBe(false);
  });

  it("…the edit ended by the grace clears it; a page hidden meanwhile keeps the edit, and keeps it", () => {
    {
      const { send, done } = stage();
      send(hide({ seq: 2 }));
      vi.advanceTimersByTime(HIDE_END_GRACE_MS);
      expect([document.activeElement, keyboardPutDown()]).toEqual([document.body, false]);
      done();
    }
    {
      const { ed, send, done } = stage();
      send(hide({ seq: 2 }));
      const vis = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
      document.dispatchEvent(new Event("visibilitychange"));
      vis.mockReturnValue("visible");
      vi.advanceTimersByTime(HIDE_END_GRACE_MS);
      vis.mockRestore();
      expect([document.activeElement, keyboardPutDown()]).toEqual([ed, true]);
      done();
    }
  });

  it("arms nothing with nothing focused (Dismiss's own hide, a tap away), and nothing on the desktop's answer", () => {
    {
      const { ed, send, ends, done } = stage();
      ed.blur();
      send(hide({ seq: 2 }));
      vi.advanceTimersByTime(HIDE_END_GRACE_MS * 2);
      expect(ends).toEqual([]);
      done();
    }
    {
      const { ed, send, ends, done } = stage(false);
      send(hide({ seq: 2 }));
      vi.advanceTimersByTime(HIDE_END_GRACE_MS * 2);
      expect(document.activeElement).toBe(ed);
      expect(ends).toEqual([]);
      done();
    }
  });

  it("dismissField is the toolbar's Dismiss: a blur of the focused field", () => {
    document.body.innerHTML = "";
    const ed = document.createElement("div");
    ed.contentEditable = "true";
    ed.tabIndex = 0;
    document.body.appendChild(ed);
    ed.focus();
    expect(document.activeElement).toBe(ed);
    dismissField();
    expect(document.activeElement).toBe(document.body);
  });
});

// Phase 15 (design-p15 D15.6, §2b; measure-15.1.md §2): G4-1 across a DISPLAY MOVE, the phone only.
// On the iPhone Duo simulator every turn of the open phone (wide ↔ tall) and every close armed G4-1 on
// a lone hide, and only a keyboard frame coming back inside the 600 ms grace kept the edit — the turns
// 501–553 ms in (a 47 ms margin), the closes 22–28 ms in. The turn's lone hide comes ~1 ms after the
// window's bounds change native code sees (`sinceResize`); the close's comes BEFORE it, 148–157 ms
// before the page's first resize to the new width.
describe("G4-1 across a display move (Phase 15, D15.6) — the phone only", () => {
  const up = { soft: true, local: true };
  const hide = (o: Partial<KeyboardPayload> = {}): KeyboardPayload => pay({ phase: "hide", overlap: 0, height: 0, docked: false, hardware: false, since: 2322.4, ...o });
  /** The page's width (happy-dom keeps `innerWidth` as a plain property). */
  const setWidth = (w: number) => Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: w });
  const setHeight = (h: number) => Object.defineProperty(window, "innerHeight", { configurable: true, writable: true, value: h });

  it("a hide inside the window of a bounds change never arms on the phone; the iPad's and the desktop's rule is gate 4's exactly", () => {
    expect(DISPLAY_MOVE_WINDOW_MS).toBe(1500);
    // The turn of the open Duo (step b05): the lone hide 14729 ms after the last payload, 4.2 ms after
    // the window's bounds changed.
    const turn = hide({ since: 14729, sinceResize: 4.2 });
    expect(hideAfterMove(turn)).toBe(true);
    expect(hideArmsEnd(up, turn, true), "the phone: a display move's hide").toBe(false);
    expect(hideArmsEnd(up, turn, false), "the iPad: as gate 4 left it").toBe(true);
    expect(hideArmsEnd(up, turn), "the default is the iPad's").toBe(true);
    expect(hideArmsEnd(up, hide({ sinceResize: DISPLAY_MOVE_WINDOW_MS - 0.1 }), true), "just inside the window").toBe(false);
    expect(hideArmsEnd(up, hide({ sinceResize: DISPLAY_MOVE_WINDOW_MS }), true), "at its end: the hide key's again").toBe(true);
    expect(hideArmsEnd(up, hide({ sinceResize: null }), true), "no bounds change seen yet").toBe(true);
    expect(hideArmsEnd(up, hide({ sinceResize: undefined }), true), "a build before it").toBe(true);
    // The close (step k10): the lone hide comes with the window still 951 × 669 — its sinceResize
    // reaches back to the open ~22 s before, so it arms; the page's resize disarms it (below).
    expect(hideArmsEnd(up, hide({ since: 21263.4, sinceResize: 21999.2 }), true)).toBe(true);
    // Everything gate 4 required still holds inside the window's complement.
    expect(hideArmsEnd(up, hide({ sinceResize: 60_000, hardware: true }), true)).toBe(false);
    expect(hideArmsEnd(up, hide({ sinceResize: 60_000, since: 14 }), true)).toBe(false);
  });

  it("the turn's own hides on the phone (UIKit's four, then the keyboard back 502 ms later): nothing armed, the edit kept", () => {
    const { ed, send, ends, done } = stage(true, true);
    send(hide({ seq: 2, since: 14729, sinceResize: 4.2 }));
    send(hide({ seq: 3, since: 0.5, sinceResize: 4.7 }));
    vi.advanceTimersByTime(113);
    send(hide({ seq: 4, since: 113, sinceResize: 117.7 }));
    vi.advanceTimersByTime(335);
    send(hide({ seq: 5, since: 335, sinceResize: 452.7 }));
    vi.advanceTimersByTime(HIDE_END_GRACE_MS * 2);
    expect(document.activeElement).toBe(ed);
    expect(ends, "nothing armed: no kb-end at all").toEqual([]);
    send(pay({ seq: 6, phase: "show", overlap: 311, height: 311, hardware: false, since: 1300, sinceResize: 1752.7 }));
    expect(document.activeElement).toBe(ed);
    done();
  });

  it("the close on the phone: the lone hide arms, and the page's WIDTH changing inside the grace disarms it ('resized'), the edit kept", () => {
    setWidth(867);
    setHeight(442);
    const { ed, send, ends, done } = stage(true, true);
    send(hide({ seq: 2, since: 21263.4, sinceResize: 21999.2 }));
    send(hide({ seq: 3, since: 3.2, sinceResize: 22002.4 }));
    // An old-size resize re-reported 5–9 ms after the hide: the same width, nothing.
    vi.advanceTimersByTime(7);
    window.dispatchEvent(new Event("resize"));
    vi.advanceTimersByTime(143);
    setWidth(382);
    setHeight(678);
    window.dispatchEvent(new Event("resize"));
    vi.advanceTimersByTime(HIDE_END_GRACE_MS * 2);
    expect(document.activeElement).toBe(ed);
    expect(ends).toEqual([expect.objectContaining({ seq: 2, verdict: "resized" })]);
    expect(keyboardPutDown(), "iOS's hide, not the user's: the edit is live").toBe(false);
    done();
    setWidth(1024);
    setHeight(768);
  });

  it("the hide key on the phone with no display move still ends the edit — and the page growing TALLER as the keyboard goes (its height alone) never disarms it", () => {
    setWidth(382);
    setHeight(413);
    const { send, ends, done } = stage(true, true);
    send(hide({ seq: 2, sinceResize: 60_000 }));
    vi.advanceTimersByTime(100);
    setHeight(644);
    window.dispatchEvent(new Event("resize"));
    vi.advanceTimersByTime(HIDE_END_GRACE_MS);
    expect(document.activeElement).toBe(document.body);
    expect(ends).toEqual([expect.objectContaining({ seq: 2, verdict: "ended" })]);
    done();
    setWidth(1024);
    setHeight(768);
  });

  it("the iPad keeps gate 4's rule exactly: the same hide inside the window arms and ends, and a width change inside the grace changes nothing", () => {
    setWidth(1032);
    const { send, ends, done } = stage(true, false);
    send(hide({ seq: 2, sinceResize: 4.2 }));
    vi.advanceTimersByTime(150);
    setWidth(1376);
    window.dispatchEvent(new Event("resize"));
    vi.advanceTimersByTime(HIDE_END_GRACE_MS);
    expect(document.activeElement).toBe(document.body);
    expect(ends).toEqual([expect.objectContaining({ seq: 2, verdict: "ended" })]);
    done();
    setWidth(1024);
  });
});
