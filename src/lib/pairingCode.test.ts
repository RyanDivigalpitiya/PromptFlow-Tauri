import { describe, expect, it } from "vitest";
import { looksLikePairingCode, MIN_V1_BODY, NEWER_MIN_BODY } from "./pairingCode";

/** The golden v1 code (`pairing.rs`'s first test). */
const GOLDEN =
  "pfpair1-pmrhkir2ejuhi5dqhixs6mjsg4xdalrqfyytunbxgaytcirmejuceorcgbrdszbwmmywkljvme2diljumyygkljzme2toljsmyywmntggbrtoyjrgercyitcei5ce5dfon2c2ytfmfzgk4rcfqrgm4zchi2syituei5dcnzwgmydambqgaydambqpvbby7k52e";

/** The SHORTEST code the decoder accepts — `{"u":"http://","h":"x","b":"y"}` — byte for byte
 * the literal `pairing.rs` pins (`the_shortest_code_the_decoder_accepts_*`). */
const SHORTEST = "pfpair1-pmrhkir2ejuhi5dqhixs6irmejuceorcparcyitcei5ce6jcpw5sgc3634";

describe("looksLikePairingCode", () => {
  it("knows a code, however it was mangled on the way", () => {
    expect(looksLikePairingCode(GOLDEN)).toBe(true);
    expect(looksLikePairingCode(GOLDEN.toUpperCase())).toBe(true);
    expect(looksLikePairingCode(`  ${GOLDEN}\n`)).toBe(true);
    // Wrapped early — no 40-character run survives on any one line.
    expect(looksLikePairingCode(GOLDEN.slice(0, 30) + "\n" + GOLDEN.slice(30, 60) + "\n" + GOLDEN.slice(60))).toBe(true);
    expect(looksLikePairingCode("﻿" + GOLDEN.slice(0, 30) + "​" + GOLDEN.slice(30))).toBe(true);
    // Inside other text it still carries the bearer.
    expect(looksLikePairingCode(`see ${GOLDEN}`)).toBe(true);
    expect(looksLikePairingCode(GOLDEN + " is the code")).toBe(true);
    expect(looksLikePairingCode("pfpair1-" + GOLDEN)).toBe(true);
  });

  it("knows the shortest code the decoder accepts, and a damaged or cut-short one", () => {
    expect(SHORTEST.length - "pfpair1-".length).toBe(MIN_V1_BODY);
    expect(looksLikePairingCode(SHORTEST)).toBe(true);
    expect(looksLikePairingCode(`code: ${SHORTEST}, thanks`)).toBe(true);
    // One character changed: the check fails, but the bearer is still in it.
    expect(looksLikePairingCode(GOLDEN.replace("pmrhkir2e", "pmrhkir2f"))).toBe(true);
    expect(looksLikePairingCode(GOLDEN.slice(0, 120))).toBe(true);
    // One character short of the shortest is not a code.
    expect(looksLikePairingCode(SHORTEST.slice(0, -1))).toBe(false);
  });

  it("refuses a NEWER version on length alone", () => {
    expect(looksLikePairingCode("pfpair2-" + "a".repeat(NEWER_MIN_BODY))).toBe(true);
    expect(looksLikePairingCode("pfpair12-" + "a".repeat(NEWER_MIN_BODY))).toBe(true);
    expect(looksLikePairingCode("pfpair2-" + "a".repeat(NEWER_MIN_BODY - 1))).toBe(false);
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
      "pfpair0-" + GOLDEN.slice(8),
      // The reviewers' sentences (Phase 8 review): every one ran 43–49 letters after the
      // prefix once its spaces were gone, and the first rule (any 40) refused them all.
      "Pairing codes look like pfpair1- then a long run of lowercase base thirty two letters",
      "the prefix pfpair1- is followed by base32 data in every pairing code we issue",
      "Explain why pfpair1- codes are refused when pasted into a row of the outline",
      "Use pfpair1-codes from Settings on the Mac to pair the iPad with this hub",
      "The code is pfpair1- followed by the base thirty two of the json and its check",
      // Longer than any of them, and still prose: it never opens with `pmr`.
      "Explain why pfpair1- codes are refused when pasted into a row of the outline and why the notice says to paste it on the iPad instead of anywhere else on the Mac",
    ]) {
      expect(looksLikePairingCode(t)).toBe(false);
    }
  });
});
