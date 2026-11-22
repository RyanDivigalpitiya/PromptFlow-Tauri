import { describe, expect, it } from "vitest";
import { askScale, fitScale, menuScale } from "./chromeFit";

describe("the chrome's scale, capped by the window (M0)", () => {
  it("keeps the scale wherever there is room", () => {
    expect(askScale(1.5, 1024)).toBe(1.5);
    expect(menuScale(2.2, 1024)).toBe(2.2);
    expect(askScale(1, 375)).toBe(1);
  });

  it("caps it where the window is narrower than the surface needs", () => {
    // The ask at the font's cap (2.2) in a 375px window: 17.5em of 375px.
    expect(askScale(2.2, 375)).toBeCloseTo(375 / (17.5 * 16), 6);
    // The menu's 208px panel at that scale would be 458px: capped to the window less 16.
    expect(menuScale(2.2, 375) * 208).toBeCloseTo(375 - 16, 6);
    expect(menuScale(2.2, 390) * 208).toBeLessThanOrEqual(390 - 16);
  });

  it("caps nothing for a width or a need it cannot use", () => {
    expect(fitScale(2, 0, 13)).toBe(2);
    expect(fitScale(2, Number.NaN, 13)).toBe(2);
    expect(fitScale(2, 400, 0)).toBe(2);
  });
});
