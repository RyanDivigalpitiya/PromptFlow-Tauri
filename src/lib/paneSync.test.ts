import { describe, expect, it } from "vitest";
import { isNewer, nextStamp } from "./paneSync";

describe("paneSync stamps", () => {
  it("anything beats no stamp", () => {
    expect(isNewer({ at: 1, from: "w1" }, null)).toBe(true);
  });

  it("a later stamp wins, an earlier one is ignored", () => {
    expect(isNewer({ at: 20, from: "main" }, { at: 10, from: "w1" })).toBe(true);
    expect(isNewer({ at: 10, from: "w1" }, { at: 20, from: "main" })).toBe(false);
  });

  it("a tie goes to the same window everywhere, and a duplicate is not newer", () => {
    const a = { at: 10, from: "main" };
    const b = { at: 10, from: "w1" };
    // Exactly one of the two wins, whichever window weighs them.
    expect(isNewer(b, a)).toBe(true);
    expect(isNewer(a, b)).toBe(false);
    expect(isNewer(a, { ...a })).toBe(false);
  });

  it("two windows changing at once converge on one winner", () => {
    // Each window applies its own change, then the other's broadcast — in either order.
    const mine = nextStamp(null, 100, "main");
    const theirs = nextStamp(null, 100, "w1");
    const settle = (first: typeof mine, second: typeof mine) =>
      isNewer(second, first) ? second : first;
    expect(settle(mine, theirs)).toEqual(settle(theirs, mine));
  });

  it("a window's next change always outranks its previous one, even on a stalled clock", () => {
    const first = nextStamp(null, 500, "main");
    const second = nextStamp(first, 500, "main");
    expect(second.at).toBeGreaterThan(first.at);
    expect(isNewer(second, first)).toBe(true);
    // And after applying a peer's change stamped in the future, a change made here
    // still outranks it.
    const peer = { at: 900, from: "w1" };
    expect(isNewer(nextStamp(peer, 500, "main"), peer)).toBe(true);
  });
});
