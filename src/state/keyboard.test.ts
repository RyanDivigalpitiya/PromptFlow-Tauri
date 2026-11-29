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
const { coverPx, installKeyboard, KEYBOARD_REST, nextKeyboard, openStripForKeyboard, stripForcedShut, useKeyboard } = await import("./keyboard");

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
