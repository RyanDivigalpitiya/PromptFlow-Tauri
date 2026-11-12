import { describe, expect, it } from "vitest";
import { count, plural } from "./counts";

describe("counts", () => {
  it("group thousands the locale's way", () => {
    expect(count(11040, "en-US")).toBe("11,040");
    expect(count(11040, "de-DE")).toBe("11.040");
    expect(count(999, "en-US")).toBe("999");
    expect(count(1203, "en-US")).toBe("1,203");
  });

  it("make a plural only when there is more than one", () => {
    expect(plural(1, "node", undefined, "en-US")).toBe("1 node");
    expect(plural(0, "node", undefined, "en-US")).toBe("0 nodes");
    expect(plural(11040, "node", undefined, "en-US")).toBe("11,040 nodes");
    expect(plural(2, "prompt template", undefined, "en-US")).toBe("2 prompt templates");
  });
});
