// @vitest-environment happy-dom
// Gate 5a's printed checklist (design-p13 §9, `gate5.ts`): the lines in §9's order with the one
// added after the ninth, each carrying its item's own actions in Ryan's words, the record a tap
// writes (`recorder.ts` `gate5Record`) and the line it becomes in `spike.jsonl` — and that gate 4's
// list and records are untouched by it. qa section 25 drives the same list in the spike panel on the
// phone pages (its ids are written there too: the two suites meet at them).
import { beforeEach, describe, expect, it, vi } from "vitest";

const invoked: { cmd: string; args: { lines?: string[] } }[] = [];
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (cmd: string, args: { lines?: string[] }) => {
    invoked.push({ cmd, args });
    return Promise.resolve(null);
  },
}));

const { GATE5_HINT, GATE5_ITEMS, useGate5 } = await import("./gate5");
const { GATE4_ITEMS, useGate4 } = await import("./gate4");
const { gate5Record } = await import("./recorder");
const { enableLog, flush } = await import("./log");

/** The ids in the order the panel prints them — qa section 25's `G5_IDS`. */
const ORDER = ["navigate", "turn", "write", "undo", "select", "drawer", "settings", "largest-text", "judge", "row-buttons"];

/** Each line's own actions, from its §9 item: a line that lost one of them is no longer the item. */
const CARRIES: Record<string, RegExp[]> = {
  navigate: [/portrait/, /chevron/, /glyph/, /‹/, /left edge/, /tap the status bar/],
  turn: [/landscape/, /upright/, /status bar/],
  write: [/near the bottom/, /New line/, /sideways/, /⇧Tab/, /complete a row/, /kind/, /Dismiss/],
  undo: [/Undo/, /Redo/, /TopBar/],
  select: [/Select/, /two more rows/, /indent/, /Done/, /glyph/],
  drawer: [/pin seven or eight/, /focus button/, /dimmed outline/, /handle/, /grip/, /swipe it closed/, /stage segment/, /pinned row's title/, /keyboard down/, /brand-new empty row/, /unpin/, /add a note/],
  settings: [/fills the screen/, /highlight colour/, /indent guides/, /colour well/, /New Template/, /Cancel/],
  "largest-text": [/largest/, /TopBar/, /keyboard toolbar/, /pairing field/, /Settings now scrolls/, /pinch the text back/],
  judge: [/Mac app in the hand/, /Collapse All/, /Expand All/, /Actual Text Size/, /left drawer/],
  "row-buttons": [/\+, zoom, ⋯/, /finger/, /narrower/],
};

describe("the list", () => {
  // Ryan, 2026-11-30 ("yes move it up"): on the iPhone New line is the toolbar's third button, after
  // Indent, in view at rest on every phone at every text size (qa's 24 I39), where it had been the 10th
  // of 12, past the bar's right edge until a scroll. So item 3 asks for it before the sideways scroll
  // and never tells him to scroll first (qa's 25 L2 reads the same off the drawn line).
  it("item 3 asks for New line where it sits at rest — before the sideways scroll, and no scroll first", () => {
    const write = GATE5_ITEMS.find((i) => i.id === "write")!.text;
    expect(write.indexOf("New line")).toBeGreaterThan(-1);
    expect(write.indexOf("New line")).toBeLessThan(write.indexOf("sideways"));
    expect(write).toMatch(/after Indent/);
    expect(write).not.toMatch(/until you scroll|right edge|scroll[^;]*, then[^;]*New line/);
  });

  it("prints §9's nine 5a items in order, numbered 1–9, and one line (+) after the ninth", () => {
    expect(GATE5_ITEMS.map((i) => i.n)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, null]);
  });

  it("has one stable id per line, in the order qa reads them, frozen", () => {
    expect(GATE5_ITEMS.map((i) => i.id)).toEqual(ORDER);
    expect(new Set(ORDER).size).toBe(ORDER.length);
    expect(Object.isFrozen(GATE5_ITEMS)).toBe(true);
  });

  it("keeps each item's own actions (the spec's words, not a summary of them)", () => {
    for (const { id, text } of GATE5_ITEMS) for (const re of CARRIES[id]) expect(text, id).toMatch(re);
  });

  it("reads as Ryan's words: no review, spec or question ids, no step numbers, nothing addressed to the session, one line each", () => {
    for (const { id, text } of [...GATE5_ITEMS, { id: "hint", text: GATE5_HINT }]) {
      expect(text, id).not.toMatch(/\[R|\bR\d+\b|\b[A-Z]\d+(\.\d+)*\b|\b\d+\.\d+\b|§|review|design-p|\bm\d+\b|\bM\d+\b|\bQ\d+/);
      expect(text, id).not.toMatch(/\b(Opus|devicectl|harness|spike|pin-members|pin-more|notify)\b/);
      expect(text, id).not.toMatch(/\n/);
      expect(text.trim(), id).toBe(text);
    }
  });

  it("names the three things the spec makes the gate's own: Portrait Orientation Lock off first, fingers only, no relaunch from the home screen", () => {
    expect(GATE5_HINT).toMatch(/Portrait Orientation Lock off/);
    expect(GATE5_HINT).toMatch(/fingers only/);
    expect(GATE5_HINT).toMatch(/relaunch from the home screen/);
  });

  it("shares no line with gate 4's list", () => {
    const g4 = new Set(GATE4_ITEMS.map((i) => i.text));
    expect(GATE5_ITEMS.filter((i) => g4.has(i.text))).toEqual([]);
  });
});

describe("a tap", () => {
  it("builds a `gate5` record of exactly {item, done, t}", () => {
    const r = gate5Record("drawer", true, 1234.5);
    expect(r).toEqual({ item: "drawer", done: true, t: 1234.5 });
    expect(Object.keys(r).sort()).toEqual(["done", "item", "t"]);
  });

  describe("through the store and the log", () => {
    beforeEach(() => {
      invoked.length = 0;
      useGate5.setState({ ticks: {} });
      useGate4.setState({ ticks: {} });
    });

    const logged = () =>
      invoked
        .filter((c) => c.cmd === "spike_log")
        .flatMap((c) => c.args.lines ?? [])
        .map((l) => JSON.parse(l) as Record<string, unknown>);

    it("writes ONE `gate5` line per tap — {s, t, type, item, done}, nothing else — ticking, then untick", async () => {
      enableLog();
      useGate5.getState().tap("drawer");
      expect(useGate5.getState().ticks).toEqual({ drawer: true });
      await flush();
      useGate5.getState().tap("drawer");
      expect(useGate5.getState().ticks).toEqual({});
      await flush();
      const lines = logged();
      expect(lines.map((l) => [l.type, l.item, l.done])).toEqual([
        ["gate5", "drawer", true],
        ["gate5", "drawer", false],
      ]);
      for (const l of lines) {
        expect(Object.keys(l).sort()).toEqual(["done", "item", "s", "t", "type"]);
        expect(typeof l.s).toBe("string");
        expect(typeof l.t).toBe("number");
      }
      expect(lines[1].t as number).toBeGreaterThanOrEqual(lines[0].t as number);
    });

    it("keeps every other line's tick through a tap, and leaves gate 4's ticks alone", () => {
      useGate4.getState().tap("navigate");
      useGate5.getState().tap("navigate");
      useGate5.getState().tap("judge");
      useGate5.getState().tap("navigate");
      expect(useGate5.getState().ticks).toEqual({ judge: true });
      expect(useGate4.getState().ticks).toEqual({ navigate: true });
    });
  });
});
