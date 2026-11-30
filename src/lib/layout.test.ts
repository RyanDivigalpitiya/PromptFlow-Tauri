import { describe, expect, it } from "vitest";
import { OutlineLayout } from "./layout";

/** Gate 4's G4-3 (b): in a regular-width iPad window the trailing actions sit a finger pitch apart (`useSpacedRowActions`). */
describe("the spread trailing cluster's slots", () => {
  const fonts: number[] = [];
  for (let f = OutlineLayout.minFontSize; f <= OutlineLayout.maxFontSize; f += 0.5) fonts.push(f);

  it("puts every pair of neighbouring centres at least a finger pitch (44 pt) apart, at every font", () => {
    expect(OutlineLayout.fingerPitch).toBe(44);
    for (const f of fonts) {
      const slot = OutlineLayout.disclosureWidth(f);
      const w = OutlineLayout.spacedActionWidth(f);
      const gap = OutlineLayout.spacedChevronGap(f);
      // + → zoom → ⋯: tiling slots, so a centre is a slot from the next.
      expect(w).toBeGreaterThanOrEqual(44);
      // chevron → +: half the chevron's slot, the room, half the +'s slot.
      expect(slot / 2 + gap + w / 2).toBeGreaterThanOrEqual(44);
      // …and no more than a pixel over (the room is whole px, rounded up).
      expect(slot / 2 + gap + w / 2).toBeLessThan(45);
      expect(Number.isInteger(gap)).toBe(true);
    }
  });

  it("is the Mac's slot nowhere, and the pitch itself below 44 px of font", () => {
    expect(OutlineLayout.spacedActionWidth(14)).toBe(44);
    expect(OutlineLayout.disclosureWidth(14)).toBe(14);
    expect(OutlineLayout.spacedChevronGap(14)).toBe(15);
    expect(OutlineLayout.spacedChevronGap(30)).toBe(7);
    expect(OutlineLayout.spacedChevronGap(OutlineLayout.maxFontSize)).toBe(2);
  });
});
