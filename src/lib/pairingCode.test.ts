import { describe, expect, it } from "vitest";
import { looksLikePairingCode } from "./pairingCode";

/** The golden v1 code (`pairing.rs`'s first test). */
const GOLDEN =
  "pfpair1-pmrhkir2ejuhi5dqhixs6mjsg4xdalrqfyytunbxgaytcirmejuceorcgbrdszbwmmywkljvme2diljumyygkljzme2toljsmyywmntggbrtoyjrgercyitcei5ce5dfon2c2ytfmfzgk4rcfqrgm4zchi2syituei5dcnzwgmydambqgaydambqpvbby7k52e";

describe("looksLikePairingCode", () => {
  it("knows a code, however it was mangled on the way", () => {
    expect(looksLikePairingCode(GOLDEN)).toBe(true);
    expect(looksLikePairingCode(GOLDEN.toUpperCase())).toBe(true);
    expect(looksLikePairingCode(`  ${GOLDEN}\n`)).toBe(true);
    // Wrapped early — no 40-character run survives on any one line.
    expect(looksLikePairingCode(GOLDEN.slice(0, 30) + "\n" + GOLDEN.slice(30, 60) + "\n" + GOLDEN.slice(60))).toBe(true);
    expect(looksLikePairingCode("﻿" + GOLDEN.slice(0, 30) + "​" + GOLDEN.slice(30))).toBe(true);
    expect(looksLikePairingCode("pfpair2-" + "a".repeat(60))).toBe(true);
    // Inside other text it still carries the bearer.
    expect(looksLikePairingCode(`see ${GOLDEN}`)).toBe(true);
    expect(looksLikePairingCode(GOLDEN + " is the code")).toBe(true);
  });

  it("lets ordinary text through — prose about codes included", () => {
    for (const t of [
      "",
      "hello world",
      "pfpair1-",
      "pfpair1-abc",
      "The pairing code starts pfpair1- and is long",
      "https://pf-sync.example.com",
      "pfpair1-" + "8".repeat(60),
    ]) {
      expect(looksLikePairingCode(t)).toBe(false);
    }
  });
});
