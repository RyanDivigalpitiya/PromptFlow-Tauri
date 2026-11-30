import { describe, expect, it } from "vitest";
import { liveLine } from "./liveLine";

// Settings ▸ Sync ▸ Live updates' dim line (Phase 14, design-p14 §4.2.6): every row of the copy
// table, per platform, as literals — qa's L14.5 reads the same strings off the rendered panel.
const OFF = "Off — edits from your other devices arrive within about 20 seconds.";
const ON_MAC = "On — edits from your other devices appear within a second or two while a PromptFlow window is visible.";
const ON_MOBILE = "On — edits from your other devices appear within a second or two while PromptFlow is open.";
const UNAVAILABLE = "This hub doesn't offer live updates yet — edits from your other devices arrive within about 20 seconds.";
const PAUSED = "Live updates paused — retrying. Edits still arrive within about 20 seconds.";

describe("liveLine", () => {
  it("says what the waiter is doing, per platform", () => {
    const on = { enabled: true, live: true };
    expect(liveLine(on, { live: "on" }, "desktop")).toBe(ON_MAC);
    expect(liveLine(on, { live: "on" }, "mobile")).toBe(ON_MOBILE);
    for (const p of ["desktop", "mobile"] as const) {
      expect(liveLine(on, { live: "unavailable" }, p)).toBe(UNAVAILABLE);
      expect(liveLine(on, { live: "paused" }, p)).toBe(PAUSED);
    }
  });

  it("says Off whenever the switch is off, whatever the loop last showed", () => {
    for (const p of ["desktop", "mobile"] as const)
      for (const live of [undefined, null, "on", "unavailable", "paused"] as const)
        expect(liveLine({ enabled: true, live: false }, { live }, p)).toBe(OFF);
  });

  it("says nothing while the state is unknown", () => {
    for (const p of ["desktop", "mobile"] as const) {
      expect(liveLine({ enabled: true, live: true }, { live: null }, p)).toBeNull();
      expect(liveLine({ enabled: true, live: true }, {}, p)).toBeNull();
    }
  });

  it("says nothing at all while sync is off — the switch is disabled then", () => {
    for (const p of ["desktop", "mobile"] as const)
      for (const on of [true, false])
        for (const live of [undefined, null, "on", "unavailable", "paused"] as const)
          expect(liveLine({ enabled: false, live: on }, { live }, p)).toBeNull();
  });
});
