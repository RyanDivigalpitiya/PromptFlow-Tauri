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

  /** The page stays inside the safe area (Phase 13.2, design-p13 D13.7): with `viewport-fit` at its
   * default, `auto`, WebKit insets the page by the safe area on all four edges and hands it ZERO
   * `env(safe-area-inset-*)` — the TopBar, the outline, the sheets, every fixed surface and Phase 2's
   * and Phase 12's oracles (`innerHeight === web − safeTop`) rest on that. `cover` would put the page
   * under the status bar, the Dynamic Island and the home indicator, and every fixed surface would
   * need `env()` padding. The phone check's `safe` group reads the result (every `env()` 0, the page
   * its frame less its insets). */
  it("keeps the page inside the safe area: no viewport-fit token, or exactly viewport-fit=auto", () => {
    // Read from the raw content (WebKit takes `;` as a separator as well as `,`), case-blind.
    const fit = [...(meta?.[1] ?? "").matchAll(/viewport-fit\s*=\s*([^,;\s]*)/gi)].map((m) => m[1].toLowerCase());
    expect(fit.length === 0 || (fit.length === 1 && fit[0] === "auto"), `viewport-fit values: ${JSON.stringify(fit)}`).toBe(true);
  });
});
