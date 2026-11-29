// @vitest-environment happy-dom
// Gate 4's printed checklist (design-p12 §9, `gate4.ts`): the lines in §9's order with
// soft-keyboard.md §10's three beside the item each belongs with, the record a tap writes
// (`recorder.ts` `gate4Record`) and the line it becomes in `spike.jsonl`. qa section 23 drives the
// same list in the spike panel on the mobile page (its ids are written there too: the two suites
// meet at them).
import { beforeEach, describe, expect, it, vi } from "vitest";

const invoked: { cmd: string; args: { lines?: string[] } }[] = [];
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (cmd: string, args: { lines?: string[] }) => {
    invoked.push({ cmd, args });
    return Promise.resolve(null);
  },
}));

const { GATE4_HINT, GATE4_ITEMS, nextTicks, useGate4 } = await import("./gate4");
const { gate4Record } = await import("./recorder");
const { enableLog, flush } = await import("./log");

/** The ids in the order the panel prints them — qa section 23's `G4_IDS`. */
const ORDER = [
  "navigate",
  "reorder",
  "write",
  "edit-menu",
  "undo",
  "dismiss",
  "select",
  "text-selection",
  "keyboard-up",
  "window",
  "writing-tools",
  "judge",
  "folio",
  "folio-switch",
];

describe("the list", () => {
  it("prints §9's eleven items in order, numbered 1–11", () => {
    expect(GATE4_ITEMS.filter((i) => i.n !== null).map((i) => i.n)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  });

  it("puts soft-keyboard.md §10's three lines beside the item each belongs with: the edit menu after Write (3), the window under the keyboard after 8, the folio's switch after 11", () => {
    const added = GATE4_ITEMS.map((it, k) => ({ it, above: GATE4_ITEMS[k - 1] })).filter(({ it }) => it.n === null);
    expect(added.map(({ it, above }) => [it.id, above?.n])).toEqual([
      ["edit-menu", 3],
      ["window", 8],
      ["folio-switch", 11],
    ]);
  });

  it("has one stable id per line, in the order qa reads them", () => {
    expect(GATE4_ITEMS.map((i) => i.id)).toEqual(ORDER);
    expect(new Set(ORDER).size).toBe(ORDER.length);
    expect(Object.isFrozen(GATE4_ITEMS)).toBe(true);
  });

  it("reads as Ryan's words: no review or spec ids, no step numbers, one line each", () => {
    for (const { id, text } of [...GATE4_ITEMS, { id: "hint", text: GATE4_HINT }]) {
      expect(text, id).not.toMatch(/\[R:|\bR\d+\b|\b[A-Z]\d+(\.\d+)*\b|\b\d+\.\d+\b|§|review|design-p|soft-keyboard\.md|\bm\d+\b|\bM\d+\b/);
      expect(text, id).not.toMatch(/\n/);
      expect(text.trim(), id).toBe(text);
    }
  });

  it("names the three things the spec makes the gate's own: the folio stays off until the last line, fingers only, no relaunch from the home screen", () => {
    expect(GATE4_HINT).toMatch(/off the folio/);
    expect(GATE4_HINT).toMatch(/fingers only/);
    expect(GATE4_HINT).toMatch(/relaunch/);
    const folio = GATE4_ITEMS[GATE4_ITEMS.length - 2];
    expect(folio.id).toBe("folio");
    expect(folio.text).toMatch(/^Last\b/);
  });
});

describe("a tap", () => {
  it("ticks an unticked line and takes a ticked one back, leaving the others alone (pure)", () => {
    const a = nextTicks({}, "write");
    expect(a).toEqual({ ticks: { write: true }, done: true });
    const b = nextTicks({ ...a.ticks, undo: true }, "write");
    expect(b).toEqual({ ticks: { undo: true }, done: false });
    const frozen = Object.freeze({ judge: true as const });
    expect(nextTicks(frozen, "judge").ticks).toEqual({});
    expect(frozen).toEqual({ judge: true });
  });

  it("builds a `gate4` record of exactly {item, done, t}", () => {
    const r = gate4Record("select", true, 1234.5);
    expect(r).toEqual({ item: "select", done: true, t: 1234.5 });
    expect(Object.keys(r).sort()).toEqual(["done", "item", "t"]);
  });

  describe("through the store and the log", () => {
    beforeEach(() => {
      invoked.length = 0;
      useGate4.setState({ ticks: {} });
    });

    const logged = () =>
      invoked
        .filter((c) => c.cmd === "spike_log")
        .flatMap((c) => c.args.lines ?? [])
        .map((l) => JSON.parse(l) as Record<string, unknown>);

    it("writes ONE `gate4` line per tap — {s, t, type, item, done}, nothing else — ticking, then untick", async () => {
      enableLog();
      useGate4.getState().tap("write");
      expect(useGate4.getState().ticks).toEqual({ write: true });
      await flush();
      useGate4.getState().tap("write");
      expect(useGate4.getState().ticks).toEqual({});
      await flush();
      const lines = logged().filter((l) => l.type === "gate4");
      expect(lines).toHaveLength(2);
      expect(lines.map((l) => [l.item, l.done])).toEqual([
        ["write", true],
        ["write", false],
      ]);
      for (const l of lines) {
        expect(Object.keys(l).sort()).toEqual(["done", "item", "s", "t", "type"]);
        expect(typeof l.s).toBe("string");
        expect(typeof l.t).toBe("number");
      }
      expect(lines[1].t as number).toBeGreaterThanOrEqual(lines[0].t as number);
      // Only the record: nothing else was logged by a tap.
      expect(logged().filter((l) => l.type !== "gate4")).toEqual([]);
    });

    it("keeps every other line's tick through a tap", () => {
      useGate4.getState().tap("navigate");
      useGate4.getState().tap("folio-switch");
      useGate4.getState().tap("navigate");
      expect(useGate4.getState().ticks).toEqual({ "folio-switch": true });
    });
  });
});
