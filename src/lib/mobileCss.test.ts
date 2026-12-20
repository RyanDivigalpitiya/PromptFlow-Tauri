// The mobile stylesheet's rules for the page inside the safe area (Phase 13.2, design-p13 §4.2.1,
// D13.7, D13.8; principle 3). On iOS `viewport-fit` stays `auto`, so WebKit insets the page by the
// safe area and every `env(safe-area-inset-*)` is 0 — an `env()` is a no-op today and would
// double-inset under `cover`; and the viewport units are the WKWebView's FRAME, not the page:
// `100vh` is the frame's height, safe-area insets included (the page's height is `--pf-vh`, which
// lib/windowChrome.ts keeps at `innerHeight`), and `100vw` the frame's width, which is NOT the page's
// wherever the safe area has a side inset — the iPhone Duo's outer display, a 466 pt window over a 382
// px page (Phase 15, D15.5, measured) — so the page's width is `--pf-vw` (`innerWidth`, from the same
// reads), and no rule that can apply on mobile — a base rule included — sizes by a bare `vw`:
// `var(--pf-vw, 100vw)` is the one form, its fallback the desktop's (it sets no `--pf-vw`). And iPhone
// WebKit's legacy text autosizing is turned off on mobile. And (d, Phase 13.1, C4) the phone's
// full-screen sheets and the heads' ✕ cells win by FILE ORDER over the rules they override at equal
// specificity, declared on the box Phase 11 declares its cells on. qa cannot see the order or the box
// on its own (desktop WebKit has no safe area and no autosizing), so the rules are pinned here, on the
// stylesheets themselves:
// every `.css` under src/ (styles.css, spike/spike.css, every components/**.css), walked rule by
// rule — into every `@media` / `@supports` / `@layer` / `@container` block, every selector of a list.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = join(__dirname, "..");

function walk(dir: string, ext: RegExp, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, ext, out);
    else if (ext.test(name)) out.push(p);
  }
  return out;
}
const rel = (p: string) => relative(SRC, p).split(sep).join("/");
const SHEETS = walk(SRC, /\.css$/).map((p) => ({ file: rel(p), text: readFileSync(p, "utf8") }));

/** Comments blanked (their newlines kept, so a rule's line number stays true). */
const stripComments = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "));
/** The index just past the string that opens at `i`. */
function skipString(s: string, i: number): number {
  const q = s[i];
  let j = i + 1;
  while (j < s.length && s[j] !== q) j += s[j] === "\\" ? 2 : 1;
  return j + 1;
}
/** The index of the `}` that closes the `{` at `open`. */
function closeOf(s: string, open: number, file: string): number {
  let depth = 0;
  for (let i = open; i < s.length; ) {
    const c = s[i];
    if (c === '"' || c === "'") {
      i = skipString(s, i);
      continue;
    }
    if (c === "{") depth += 1;
    else if (c === "}" && --depth === 0) return i;
    i += 1;
  }
  throw new Error(`${file}: an unbalanced brace from offset ${open}`);
}
/** `s` split on the commas at depth 0 — outside (), [] and strings. */
function splitTop(s: string, sepChar: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let from = 0;
  for (let i = 0; i < s.length; ) {
    const c = s[i];
    if (c === '"' || c === "'") {
      i = skipString(s, i);
      continue;
    }
    if (c === "(" || c === "[") depth += 1;
    else if (c === ")" || c === "]") depth -= 1;
    else if (c === sepChar && depth === 0) {
      out.push(s.slice(from, i));
      from = i + 1;
    }
    i += 1;
  }
  out.push(s.slice(from));
  return out.map((x) => x.trim()).filter((x) => x !== "");
}

type Rule = { file: string; line: number; selectors: string[]; body: string; at: string[] };
/** At-rules whose block holds style rules; the others (`@keyframes`, `@font-face`, `@property`, …)
 * hold none a root stamp could key. */
const GROUPING = new Set(["media", "supports", "layer", "container", "scope", "document"]);
function rulesOf(s: string, from: number, to: number, at: string[], file: string, out: Rule[]): void {
  let i = from;
  while (i < to) {
    let j = i;
    let paren = 0;
    while (j < to) {
      const c = s[j];
      if (c === '"' || c === "'") {
        j = skipString(s, j);
        continue;
      }
      if (c === "(") paren += 1;
      else if (c === ")") paren -= 1;
      else if (paren === 0 && (c === "{" || c === ";" || c === "}")) break;
      j += 1;
    }
    if (j >= to) break;
    const prelude = s.slice(i, j).trim();
    if (s[j] !== "{") {
      i = j + 1; // `@import …;`, `@charset …;`
      continue;
    }
    const close = closeOf(s, j, file);
    const line = s.slice(0, j).split("\n").length;
    if (prelude.startsWith("@")) {
      const name = /^@([\w-]+)/.exec(prelude)?.[1] ?? "";
      if (GROUPING.has(name)) rulesOf(s, j + 1, close, [...at, prelude], file, out);
    } else {
      out.push({ file, line, selectors: splitTop(prelude, ","), body: s.slice(j + 1, close), at });
    }
    i = close + 1;
  }
}
const RULES: Rule[] = SHEETS.flatMap(({ file, text }) => {
  const s = stripComments(text);
  const out: Rule[] = [];
  rulesOf(s, 0, s.length, [], file, out);
  return out;
});

/** The stamps a selector's ROOT compound requires — `:root` or `html` (or a selector that opens with
 * a bare attribute) and its attribute selectors, quotes and spaces dropped, negations ignored:
 * `:root[data-platform="mobile"][data-idiom="phone"] .x` → {data-platform=mobile, data-idiom=phone};
 * `:root:not([data-finger]) .x` → {}. */
function rootKeys(selector: string): Set<string> {
  const s = selector.trim().replace(/["']/g, "").replace(/\s*=\s*/g, "=").replace(/\[\s+/g, "[").replace(/\s+\]/g, "]");
  if (!/^(:root|html|\[)/i.test(s)) return new Set();
  const m = /^(?::root|html)?((?:\[[^\]]*\]|:not\((?:[^()]|\([^()]*\))*\)|:[\w-]+(?:\((?:[^()]|\([^()]*\))*\))?)*)/i.exec(s);
  const compound = (m?.[1] ?? "").replace(/:not\((?:[^()]|\([^()]*\))*\)/gi, "");
  return new Set([...compound.matchAll(/\[([^\]]+)\]/g)].map((x) => x[1].trim()));
}
const keyed = (sel: string) => {
  const k = rootKeys(sel);
  return { mobile: k.has("data-platform=mobile"), phone: k.has("data-idiom=phone"), finger: k.has("data-finger") };
};
/** Which of a phone page's two lines a selector's root compound keys on (Phase 15, D15.2): the pane
 * line (`data-width="compact"`, the drawer) and the sheet line (`data-sheet-width="compact"`, the
 * full-screen sheets). */
const lines = (sel: string) => {
  const k = rootKeys(sel);
  return { paneCompact: k.has("data-width=compact"), sheetCompact: k.has("data-sheet-width=compact") };
};
/** A rule any selector of whose list only matches on mobile: the platform, the phone idiom or a finger. */
const mobileRule = (r: Rule) => r.selectors.some((x) => {
  const k = keyed(x);
  return k.mobile || k.phone || k.finger;
});
/** The stamps a selector's ROOT compound NEGATES — `:root:not([data-platform="mobile"]) .x` →
 * {data-platform=mobile}: a selector that can never match on mobile. */
function rootNegated(selector: string): Set<string> {
  const s = selector.trim().replace(/["']/g, "").replace(/\s*=\s*/g, "=").replace(/\[\s+/g, "[").replace(/\s+\]/g, "]");
  if (!/^(:root|html|\[)/i.test(s)) return new Set();
  const m = /^(?::root|html)?((?:\[[^\]]*\]|:not\((?:[^()]|\([^()]*\))*\)|:[\w-]+(?:\((?:[^()]|\([^()]*\))*\))?)*)/i.exec(s);
  const nots = [...(m?.[1] ?? "").matchAll(/:not\(((?:[^()]|\([^()]*\))*)\)/gi)].map((x) => x[1]);
  return new Set(nots.flatMap((n) => [...n.matchAll(/\[([^\]]+)\]/g)].map((x) => x[1].trim())));
}
/** A rule that CAN apply on mobile (Phase 15, D15.5): any selector of its list not restricted to the
 * desktop by a negated platform stamp — a base rule (`.app-notice`, `.settings-panel`) included. */
const canApplyOnMobile = (r: Rule) => r.selectors.some((x) => !rootNegated(x).has("data-platform=mobile"));

/** Every `var(…)` removed whole (its fallback with it — `var(--pf-vh, 100vh)` is the house's way to
 * fall back on the desktop, where `--pf-vh` is unset). */
function withoutVar(s: string): string {
  let out = s;
  for (let at = out.search(/var\(/i); at >= 0; at = out.search(/var\(/i)) {
    let depth = 0;
    let end = at + 3;
    for (; end < out.length; end++) {
      if (out[end] === "(") depth += 1;
      else if (out[end] === ")" && --depth === 0) break;
    }
    out = `${out.slice(0, at)} ${out.slice(end + 1)}`;
  }
  return out;
}
/** The page's width with the desktop's fallback (Phase 15, D15.5): the one form a viewport width may
 * take in a rule that can apply on mobile. */
const PF_VW = /var\(\s*--pf-vw\s*,\s*100vw\s*\)/;
const PF_VW_ALL = new RegExp(PF_VW.source, "g");
/** Phase 2's mobile sidebar cap (styles.css, mobile plan 2.5), on the page's width since Phase 15. */
const SIDEBAR_CAP = new RegExp(`max\\(\\s*180px\\s*,\\s*${PF_VW.source}\\s*-\\s*420px\\s*\\)`);
/** A viewport-height or -width length (any number; the small / large / dynamic variants too). */
const VH = /(?<![\w.-])(?:\d*\.)?\d+[sld]?vh\b/i;
const VW = /(?<![\w.-])(?:\d*\.)?\d+[sld]?vw\b/i;

const where = (r: Rule) => `${r.file}:${r.line} ${r.at.length ? `${r.at.join(" › ")} › ` : ""}${r.selectors.join(", ")}`;
/** A rule's declarations as [property, value] pairs (lower-case property). */
const declsOf = (r: Rule) =>
  splitTop(r.body, ";").map((d) => {
    const c = d.indexOf(":");
    return [d.slice(0, c).trim().toLowerCase(), d.slice(c + 1).trim()] as const;
  });

describe("the walk itself", () => {
  it("reads every stylesheet and finds its mobile rules", () => {
    const files = SHEETS.map((x) => x.file);
    expect(files).toContain("styles.css");
    expect(files).toContain("spike/spike.css");
    expect(files.filter((f) => f.startsWith("components/")).length).toBeGreaterThanOrEqual(7);
    expect(RULES.length).toBeGreaterThan(400);
    expect(RULES.filter(mobileRule).length).toBeGreaterThan(40);
    expect(RULES.some((r) => r.at.some((a) => a.startsWith("@media")))).toBe(true);
  });

  it("descends into @media / @supports blocks, skips @keyframes, reads every selector of a list, and is not fooled by a comment or a string (a synthetic sheet)", () => {
    const css = stripComments(
      '/* .x { height: 100vh } */ .a { top: 0 } @media (max-width: 10px) { :root[data-platform="mobile"] .b, .c { height: 100vh } @supports (x: y) { .z, :root[data-finger] .d { width: 50vw } } } @keyframes k { from { top: 0 } to { top: 1px } } .e { content: "{" } :root[data-idiom="phone"] .f { width: 100vw }',
    );
    const out: Rule[] = [];
    rulesOf(css, 0, css.length, [], "synthetic", out);
    expect(out.map((r) => r.selectors.join(", "))).toEqual([".a", ':root[data-platform="mobile"] .b, .c', ".z, :root[data-finger] .d", ".e", ':root[data-idiom="phone"] .f']);
    expect(out[1].at).toEqual(["@media (max-width: 10px)"]);
    expect(out[2].at).toEqual(["@media (max-width: 10px)", "@supports (x: y)"]);
    expect(out.filter(mobileRule).filter((r) => VH.test(withoutVar(r.body))).map((r) => r.selectors[0])).toEqual([':root[data-platform="mobile"] .b']);
    expect(out.filter(canApplyOnMobile).filter((r) => VW.test(withoutVar(r.body))).map((r) => r.selectors[0])).toEqual([".z", ':root[data-idiom="phone"] .f']);
    expect(VH.test(withoutVar("height: min(calc(var(--pf-vh, 100vh) - 88px), 52em)"))).toBe(false);
    expect(VH.test("height: calc(100vh - 1px)")).toBe(true);
    expect(VH.test("height: 100dvh")).toBe(true);
  });

  it("classifies a selector by its root compound alone", () => {
    expect(keyed(':root[data-platform="mobile"] .topbar')).toEqual({ mobile: true, phone: false, finger: false });
    expect(keyed(":root[data-platform='mobile'][data-idiom=\"phone\"] .x")).toEqual({ mobile: true, phone: true, finger: false });
    expect(keyed(':root[data-idiom="phone"] .x')).toEqual({ mobile: false, phone: true, finger: false });
    expect(keyed(":root[data-finger] .bar-btn::before")).toEqual({ mobile: false, phone: false, finger: true });
    expect(keyed(":root:not([data-finger]) .x:hover")).toEqual({ mobile: false, phone: false, finger: false });
    expect(keyed(".settings-panel")).toEqual({ mobile: false, phone: false, finger: false });
    // A selector the desktop alone matches (a negated platform stamp), and the ones mobile can.
    expect(rootNegated(':root:not([data-platform="mobile"]) .x')).toEqual(new Set(["data-platform=mobile"]));
    expect(rootNegated(':root[data-platform="mobile"]:not([data-finger]) .x')).toEqual(new Set(["data-finger"]));
    expect(rootNegated(".x:not([data-platform=mobile])")).toEqual(new Set());
    const rule = (sel: string): Rule => ({ file: "synthetic", line: 1, selectors: [sel], body: "", at: [] });
    expect(canApplyOnMobile(rule(':root:not([data-platform="mobile"]) .x'))).toBe(false);
    expect(canApplyOnMobile(rule(".app-notice"))).toBe(true);
    expect(canApplyOnMobile(rule(':root[data-idiom="phone"] .x'))).toBe(true);
    expect(splitTop(':root[data-platform="mobile"] .a, :root:not([x="a,b"]) .b', ",")).toHaveLength(2);
  });

  it("every style rule is flat — a nested one would hide from the walk (extend it first)", () => {
    const nested = RULES.filter((r) => r.body.includes("{")).map(where);
    expect(nested).toEqual([]);
  });
});

describe("the page sits inside the safe area (D13.7)", () => {
  it("(a) no stylesheet uses env(safe-area-inset-*) (or the old constant())", () => {
    const hits = SHEETS.filter(({ text }) => /(env|constant)\(\s*safe-area-inset/i.test(stripComments(text))).map((x) => x.file);
    expect(hits).toEqual([]);
  });

  it("(a) …nor any inline style in the app's components (the spike's own probe excepted: it MEASURES env())", () => {
    const hits = walk(SRC, /\.(ts|tsx)$/)
      .filter((p) => !/\.test\.tsx?$/.test(p) && !rel(p).startsWith("spike/"))
      .filter((p) => /(env|constant)\(\s*safe-area-inset/i.test(readFileSync(p, "utf8")))
      .map(rel);
    expect(hits).toEqual([]);
  });

  it("(b) no mobile, phone or finger rule sizes by a bare viewport HEIGHT unit (100vh is the WKWebView's frame) — `var(--pf-vh, 100vh)`'s fallback excepted", () => {
    const hits = RULES.filter(mobileRule)
      .filter((r) => VH.test(withoutVar(r.body)))
      .map(where);
    expect(hits).toEqual([]);
  });

  it("(b) no rule that can apply on mobile — a base rule, the phone's, the iPad's — sizes by a bare viewport WIDTH unit: `var(--pf-vw, 100vw)` is the one form, `100vw` only its fallback (Phase 15, D15.5: on the iPhone Duo's outer display 100vw is the 466 pt window over a 382 px page)", () => {
    // Every other var()'s fallback counts too: only `var(--pf-vw, 100vw)` is taken out before the scan.
    const hits = RULES.filter(canApplyOnMobile)
      .filter((r) => VW.test(r.body.replace(PF_VW_ALL, " ")))
      .map(where);
    expect(hits).toEqual([]);
    // The rules D15.5 names read the page's width: the drawer's cap, the iPad sidebar's (a regular
    // phone's too), Settings' base cap, the notice's and the spike panel's.
    const reads = RULES.filter((r) => PF_VW.test(r.body)).map((r) => `${r.file} ${r.selectors.join(", ")}`);
    for (const want of [/^styles\.css \.settings-panel$/, /^styles\.css \.app-notice$/, /^spike\/spike\.css \.spk-panel$/, /data-platform=.mobile.\] \.app-body\.sidebar \.focus-pane-shell\.open/, /data-idiom=.phone.\][^,]* \.app-body\.sidebar \.focus-pane-shell\.open/]) {
      expect(reads.some((x) => want.test(x)), `${want}: ${JSON.stringify(reads)}`).toBe(true);
    }
    // Phase 2's cap, still where it was: a mobile sidebar rule.
    const cap = RULES.filter((r) => SIDEBAR_CAP.test(r.body));
    expect(cap.length).toBe(1);
    expect(cap[0].selectors.every((x) => keyed(x).mobile && x.includes(".sidebar"))).toBe(true);
  });
});

/** Phase 15 (D15.2, D15.3): the phone's LAYOUT rules switch with the page's width, each on its own
 * line; what follows the hardware stays on the idiom. */
describe("the phone's layout keys on the page's width, its hardware rules on the idiom (Phase 15)", () => {
  const phoneRules = RULES.filter((r) => r.selectors.length > 0 && r.selectors.every((x) => keyed(x).phone));
  const subjects = (r: Rule) => r.selectors.map((x) => subjectOf(x));

  it("every drawer rule — the grid's restack, the shell out of the grid, its width, the scrim — keys on the pane line (data-width=\"compact\")", () => {
    const drawer = phoneRules.filter((r) => r.selectors.some((x) => /\.app-body\.sidebar\b|\.focus-scrim\b/.test(x)));
    expect(drawer.length).toBeGreaterThanOrEqual(5);
    for (const r of drawer) for (const x of r.selectors) expect(lines(x).paneCompact, where(r)).toBe(true);
  });

  it("every full-screen sheet rule — Settings, its pinned head and ✕ cell, its scroll padding, both backdrops, the template sheet and its body — keys on the sheet line (data-sheet-width=\"compact\")", () => {
    const sheets = phoneRules.filter((r) => r.selectors.some((x) => /\.(settings-panel|settings-head|menu-backdrop|tpl-backdrop|tpl-sheet|tpl-field-body)\b/.test(x)));
    expect(sheets.length).toBeGreaterThanOrEqual(8);
    for (const r of sheets) for (const x of r.selectors) expect(lines(x).sheetCompact, where(r)).toBe(true);
    const harness = RULES.filter((r) => r.file === "spike/spike.css" && r.selectors.some((x) => /:has\(/.test(x) && keyed(x).phone));
    expect(harness.length).toBe(1);
    expect(harness[0].selectors.every((x) => lines(x).sheetCompact), where(harness[0])).toBe(true);
  });

  it("the template sheet's hidden shortcut hint and its spacer stay on the idiom — no line (D15.3: a phone has no keys for them at any width)", () => {
    const hint = phoneRules.filter((r) => r.selectors.some((x) => /\.tpl-hint\b/.test(x)));
    expect(hint.map((r) => subjects(r).join(", ")).sort()).toEqual([".tpl-btn", ".tpl-hint"]);
    for (const r of hint) for (const x of r.selectors) expect(lines(x), where(r)).toEqual({ paneCompact: false, sheetCompact: false });
  });

  it("no phone rule keys on a line's OTHER value, and none on both lines", () => {
    for (const r of RULES) {
      for (const x of r.selectors) {
        const k = rootKeys(x);
        expect(k.has("data-width=regular") || k.has("data-sheet-width=regular"), where(r)).toBe(false);
        const l = lines(x);
        expect(l.paneCompact && l.sheetCompact, where(r)).toBe(false);
      }
    }
  });
});

describe("text autosizing is off on mobile (D13.8)", () => {
  it("(c) a top-level :root[data-platform=\"mobile\"] rule declares -webkit-text-size-adjust: 100%", () => {
    const own = RULES.filter(
      (r) =>
        r.at.length === 0 &&
        r.selectors.some((x) => /^:root\[data-platform=mobile\]$/i.test(x.replace(/["'\s]/g, ""))) &&
        declsOf(r).some(([p, v]) => p === "-webkit-text-size-adjust" && v.replace(/\s/g, "") === "100%"),
    );
    expect(own.map(where).length).toBeGreaterThanOrEqual(1);
  });

  it("(c) …and no rule anywhere turns autosizing back on (every text-size-adjust is 100% or none)", () => {
    const back = RULES.flatMap((r) =>
      declsOf(r)
        .filter(([p, v]) => /^(-webkit-)?text-size-adjust$/.test(p) && !["100%", "none"].includes(v.replace(/\s|!important/g, "")))
        .map(([p, v]) => `${where(r)} { ${p}: ${v} }`),
    );
    expect(back).toEqual([]);
  });
});

/** styles.css's own rules in file order (the cascade's tie-break between equal specificities). */
const STYLES = RULES.filter((r) => r.file === "styles.css");
/** A selector's subject compound, `::before` included: its last compound after the last combinator. */
const subjectOf = (sel: string) => sel.trim().split(/\s*[\s>+~]\s*(?![^(]*\))/).pop() ?? "";
const declaresCell = (r: Rule) => declsOf(r).some(([p]) => p.startsWith("--cell-"));
const onBefore = (sel: string) => /::before\s*$/.test(sel.trim());

describe("the phone's sheets and the heads' ✕ win by file order (Phase 13.1, D13.5)", () => {
  it("(d) the phone block's .settings-panel, .tpl-sheet, .tpl-backdrop and .menu-backdrop rules come after every other mobile rule for the same element", () => {
    for (const cls of [".settings-panel", ".tpl-sheet", ".tpl-backdrop", ".menu-backdrop"]) {
      const forIt = STYLES.filter((r) => mobileRule(r) && r.selectors.some((x) => subjectOf(x) === cls));
      const phone = forIt.filter((r) => r.selectors.every((x) => keyed(x).phone));
      expect(phone.length, `${cls}: no phone rule`).toBeGreaterThanOrEqual(1);
      const last = Math.max(...phone.map((r) => r.line));
      const after = forIt.filter((r) => !phone.includes(r) && r.line > Math.min(...phone.map((p) => p.line)));
      expect(after.map(where), `${cls}: a mobile rule after the phone block's`).toEqual([]);
      expect(last).toBeGreaterThan(0);
    }
  });

  it("(d) the heads' ✕ cell override comes after Phase 11's finger-mode cell rules, and the template head's and the phone's Settings head's capped rules after it", () => {
    const heads = STYLES.filter((r) => declaresCell(r) && r.selectors.some((x) => /\.settings-head\b/.test(x) && /\.tpl-head\b/.test(x)));
    const tplCap = STYLES.filter((r) => declaresCell(r) && r.selectors.every((x) => /\.tpl-head\b/.test(x) && !/\.settings-head\b/.test(x)));
    const settingsCap = STYLES.filter((r) => declaresCell(r) && r.selectors.every((x) => /\.settings-head\b/.test(x) && !/\.tpl-head\b/.test(x)));
    expect(heads.length).toBe(1);
    expect(tplCap.length).toBe(1);
    expect(settingsCap.length).toBe(1);
    // The Settings head's cap is the phone's alone (its head is pinned there; the iPad's is not).
    expect(settingsCap[0].selectors.every((x) => keyed(x).phone), where(settingsCap[0])).toBe(true);
    const phase11 = STYLES.filter((r) => declaresCell(r) && !heads.includes(r) && !tplCap.includes(r) && !settingsCap.includes(r));
    expect(phase11.length).toBeGreaterThan(5);
    expect(phase11.filter((r) => r.line > heads[0].line).map(where)).toEqual([]);
    expect(tplCap[0].line).toBeGreaterThan(heads[0].line);
    expect(settingsCap[0].line).toBeGreaterThan(heads[0].line);
  });

  it("(d) the phone's pinned Settings head: a phone rule makes `.settings-head` sticky, after every other rule for it, and the phone's `.settings-panel` scroll padding comes after the phone block's sheet rule (final review)", () => {
    const head = STYLES.filter((r) => r.selectors.some((x) => subjectOf(x) === ".settings-head"));
    const sticky = head.filter((r) => declsOf(r).some(([p, v]) => p === "position" && v === "sticky"));
    expect(sticky.length).toBe(1);
    expect(sticky[0].selectors.every((x) => keyed(x).phone), where(sticky[0])).toBe(true);
    expect(head.filter((r) => r.line > sticky[0].line).map(where)).toEqual([]);
    const panel = STYLES.filter((r) => r.selectors.length > 0 && r.selectors.every((x) => keyed(x).phone) && r.selectors.some((x) => subjectOf(x) === ".settings-panel"));
    const sheet = panel.filter((r) => declsOf(r).some(([p]) => p === "inset"));
    const padded = panel.filter((r) => declsOf(r).some(([p]) => p === "scroll-padding-top"));
    expect(sheet.length).toBe(1);
    expect(padded.length).toBe(1);
    expect(padded[0].line).toBeGreaterThan(sheet[0].line);
  });

  it("(d) the phone drawer's rules come after Phase 2's mobile sidebar cap, which its width rule overrides at equal specificity (Phase 13.1, D13.24)", () => {
    const cap = STYLES.filter((r) => SIDEBAR_CAP.test(r.body));
    expect(cap.length).toBe(1);
    const drawer = STYLES.filter((r) => r.selectors.length > 0 && r.selectors.every((x) => keyed(x).phone) && r.selectors.some((x) => /\.app-body\.sidebar\b/.test(x)));
    // The grid's restack, the shell out of the grid, and the width (the shell and the pane).
    expect(drawer.length).toBeGreaterThanOrEqual(3);
    const width = drawer.filter((r) => declsOf(r).some(([p, v]) => p === "width" && new RegExp(`${PF_VW.source}\\s*-\\s*56px`).test(v)));
    expect(width.length).toBe(1);
    expect(width[0].selectors.map((x) => subjectOf(x)).sort()).toEqual([".focus-pane", ".focus-pane-shell.open"]);
    expect(drawer.filter((r) => r.line < cap[0].line).map(where)).toEqual([]);
  });

  it("(d) …and declares its --cell-* on the same box as Phase 11's rule for the TopBar's .bar-btn (both on the element, or both on ::before)", () => {
    const p11 = STYLES.filter((r) => declaresCell(r) && r.selectors.some((x) => /\.topbar\s+\.bar-btn/.test(x)));
    // The button's, and the two that reach out from a pill's ends (its first and last button).
    expect(p11.length).toBe(3);
    const p11Before = p11[0].selectors.every(onBefore);
    for (const r of p11) expect(r.selectors.every(onBefore)).toBe(p11Before);
    const ours = STYLES.filter((r) => declaresCell(r) && r.selectors.some((x) => /\.(settings-head|tpl-head)\b/.test(x)));
    expect(ours.length).toBe(3);
    for (const r of ours) for (const x of r.selectors) expect(onBefore(x), `${where(r)}: on the other box from Phase 11's`).toBe(p11Before);
  });
});
