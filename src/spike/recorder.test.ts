import { describe, expect, it } from "vitest";
import { keyTrace } from "./recorder";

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
