import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// A SOURCE pin on the SPARC Design System's Toggle as PromptFlow translates it (Phase 14,
// design-p14 §6.1, M14.19). The rule it holds is the Design System's NOTES': the thumb's offsets
// are LITERAL translate()s, never composed from a custom property — WebKit, the macOS Tauri
// WebView, does not reliably transition a transform built from a var(), so a var() glides in a
// browser and SNAPS in the packaged Mac app. qa's WebKit glides a var() transform too (measured),
// so no browser check here can see the rule broken; only the source can.

const css = readFileSync(join(__dirname, "Toggle.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const tsx = readFileSync(join(__dirname, "Toggle.tsx"), "utf8");

/** Every rule of the stylesheet as [selector, { property: value }]. */
const rules: [string, Record<string, string>][] = [...css.matchAll(/([^{}]+)\{([^}]*)\}/g)].map((m) => [
  m[1].trim().replace(/\s+/g, " "),
  Object.fromEntries(
    m[2]
      .split(";")
      .map((d) => d.trim())
      .filter(Boolean)
      .map((d) => [d.slice(0, d.indexOf(":")).trim(), d.slice(d.indexOf(":") + 1).trim()]),
  ),
]);
const rule = (selector: string) => {
  const r = rules.find(([s]) => s === selector);
  if (!r) throw new Error(`Toggle.css has no rule ${selector}`);
  return r[1];
};
/** `calc(<n>em / 13)` — an em of the panel's 13 px — as px at the panel's scale 1. */
const px13 = (v: string) => {
  const m = /^calc\((\d+(?:\.\d+)?)em \/ 13\)$/.exec(v);
  if (!m) throw new Error(`not a literal calc(<n>em / 13): ${v}`);
  return Number(m[1]);
};
/** The x of `translate(calc(<n>em / 13), -50%)`, in px at scale 1. */
const offsetOf = (transform: string) => {
  const m = /^translate\((calc\([^()]*\)), -50%\)$/.exec(transform);
  if (!m) throw new Error(`not a literal translate(calc(…), -50%): ${transform}`);
  return px13(m[1]);
};

describe("the Toggle's thumb offsets are literals", () => {
  it("no transform or translate in Toggle.css is composed from a var()", () => {
    const decls = rules.flatMap(([, d]) => Object.entries(d)).filter(([p]) => /^(transform|translate|-webkit-transform)$/.test(p));
    expect(decls.length).toBeGreaterThanOrEqual(2);
    for (const [, v] of decls) expect(v).not.toContain("var(");
  });

  it("the ON offset is track − thumb − inset, as literals: 36 − 16 − 2 = 18 (calc(18em / 13))", () => {
    const track = rule(".sds-switch-toggle.sds-switch-plain").width;
    const height = rule(".sds-switch-toggle").height;
    const thumb = rule(".sds-switch-toggle > .sds-switch-thumb");
    const off = offsetOf(rule(".sds-switch-toggle.sds-switch-off > .sds-switch-thumb").transform);
    const onT = rule(".sds-switch-toggle.sds-switch-plain.sds-switch-on > .sds-switch-thumb").transform;
    expect(onT).toBe("translate(calc(18em / 13), -50%)");
    expect([px13(track), px13(height), px13(thumb.width), px13(thumb.height), off]).toEqual([36, 20, 16, 16, 2]);
    expect(offsetOf(onT)).toBe(px13(track) - px13(thumb.width) - off);
  });

  it("the thumb's class strings in Toggle.tsx carry no var() — the translated one and the Design System's own", () => {
    // The thumb as rendered here, its comments aside: one class, no inline style.
    const thumb = /<span\s+data-switch-thumb=""[\s\S]*?\/>/.exec(tsx)?.[0].replace(/\/\/.*$/gm, "");
    expect(thumb).toBeDefined();
    expect(thumb).toMatch(/className="sds-switch-thumb"/);
    expect(thumb).not.toMatch(/style=/);
    expect(thumb).not.toContain("var(");
    // …and every transform-bearing utility the copied source keeps (GEOMETRY's offsets, the
    // print slots'), untouched from the Design System: literal rem, never a var().
    const transforms = [...tsx.matchAll(/\[transform:[^\]]*\]/g)].map((m) => m[0]);
    expect(transforms.length).toBeGreaterThanOrEqual(7);
    for (const t of transforms) expect(t).not.toContain("var(");
  });

  it("keeps the NOTES' other rules: left 0 on the thumb, one 200 ms motion, no reduced-motion guard", () => {
    const t = rule(".sds-switch-thumb");
    expect(t.left).toBe("0");
    expect(t["transition-property"]).toBe("transform, background-color");
    expect(t["transition-duration"]).toBe("200ms");
    expect(rule(".sds-switch-track")["transition-duration"]).toBe("200ms");
    expect(rule(".sds-switch-track")["transition-property"]).toContain("background-color");
    expect(css).not.toMatch(/prefers-reduced-motion/);
  });
});
