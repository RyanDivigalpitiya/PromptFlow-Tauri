import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/** Page zoom stays off on iOS (Phase 11.4, design-p11 D11.11): the viewport forbids user scaling
 * and caps the scale at 1, so WebKit disables double-tap zoom and pinch-zoom of the page (with
 * min ≥ max zoom there is nothing to zoom to) — a finger pinch scales the OUTLINE'S text through
 * the app's own `gesture*` route instead. `ignoresViewportScaleLimits` would undo it from native
 * code; cargo's `no_page_zoom_override` pins that it is never set. Each token is asserted on its
 * own: either one alone keeps the page from zooming, so a check on the pair would miss losing one. */
describe("the viewport meta (no page zoom)", () => {
  const html = readFileSync(join(__dirname, "..", "..", "index.html"), "utf8");
  const meta = /<meta\s+name="viewport"\s+content="([^"]*)"/.exec(html);
  const tokens = (meta?.[1] ?? "").split(",").map((t) => t.trim().replace(/\s+/g, ""));

  it("index.html has exactly one viewport meta", () => {
    expect(meta).not.toBeNull();
    expect(html.match(/name="viewport"/g)?.length).toBe(1);
  });

  it("forbids user scaling: user-scalable=no", () => {
    expect(tokens).toContain("user-scalable=no");
  });

  it("caps the scale at 1: maximum-scale=1.0", () => {
    expect(tokens).toContain("maximum-scale=1.0");
  });
});
