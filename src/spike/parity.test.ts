// Phase 3's drift guard (design-p3 §7, §10.1): the fixtures the simulator and qa play, the
// hand-written expectations and the derivation of their `via`, the desktop page's truth that
// the judge compares against, the harness's F-key owners, the letter-case rule the truth's
// `compared` flags rely on, and (step 3.5) the parity doc against the matrix, the matrix's
// `file :: needle` sources against the code, and every check group gating. Read from the files
// with fs (node environment), so a change to any of them is checked against the others.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";
import { MATRIX, type MatrixRow } from "./matrix";
import { sigOf } from "./recorder";
// The View commands' signatures, in `native_keys::MENU`'s order (cargo pins the two together); the
// `via` derivation below reads them from the page's own table.
import { MENU_SIGS } from "../lib/nativeInput";

const ROOT = join(__dirname, "..", "..");
const read = (rel: string) => readFileSync(join(ROOT, rel), "utf8");
const json = <T>(rel: string): T => JSON.parse(read(rel)) as T;

interface Fixture {
  id: string;
  group: string;
  kind: string;
  text: string;
  caret: [number, number];
  keys: string | null;
  expect: { text: string; caret: [number, number] };
  mobile?: { text: string; caret: [number, number]; replacement?: boolean };
  qaOnly?: boolean;
  caretInside?: boolean;
  informational?: boolean;
  expectClipboard?: string;
  field?: "note";
}
interface ActionStep {
  step: string;
  action: string;
  sender: string;
  command?: string;
  fixture?: string;
}
interface Claim {
  sig: string;
  ctx: string[];
  prevented: boolean;
  group: string;
  why: string;
}
interface Exception {
  sig: string;
  ctx: string;
  via: string;
  evidence: string;
}
interface Expect {
  schema: number;
  gating: string[];
  contexts: Record<string, { hook: string; target: string; state: string; layers?: string[] }>;
  notSent: string[];
  systemReserved: Record<string, string>;
  via: Record<string, Record<string, string>>;
  exceptions: Exception[];
  claims: Claim[];
}
interface Truth {
  schema: number;
  source: string;
  contexts: Record<string, Record<string, { prevented: boolean; pwKey: string | null; compared: boolean; devOnly?: boolean }>>;
}

const FIX = json<{ fixtures: Fixture[]; actionSteps: ActionStep[] }>("src/spike/parityFixtures.json");
const EXPECT = json<Expect>("docs/mobile/ipad-parity.expect.json");
const TRUTH = json<Truth>("docs/mobile/ipad-parity.desktop.json");
const DOC = read("docs/mobile/ipad-parity.md");
interface SimReport {
  schema: number;
  run: { evidence: string; sha: string; simulator: string; gating: string[] };
  groups: Record<string, string>;
}
const SIM = json<SimReport>("docs/mobile/ipad-parity.sim.json");

/** A `file :: needle` reference (a matrix row's `source` holds one or more, joined by " ; "). */
const parseRef = (ref: string) => {
  const m = /^(\S+) :: (.+)$/.exec(ref);
  return m ? { file: m[1], needle: m[2] } : null;
};
const sourceRefs = (r: MatrixRow) => r.source.split(" ; ").map(parseRef);

const sig = (r: MatrixRow) => sigOf(r.code, r);
const SIGS = new Set(MATRIX.map(sig));
const rowsOf = (s: string) => MATRIX.filter((r) => sig(r) === s);
const CONTEXTS = ["editor", "blurred", "sheet"];
/** The check's groups (design-p3 §13.2). */
const GROUPS = ["launch", "assistant", "menu", "keys:editor", "keys:blurred", "keys:sheet", "actions", "format", "history", "typing", "deletes", "moves", "clipboard", "caret"];


/** simkeys' key names (scripts/simkeys.swift `usage`) and modifiers. */
const SIMKEY_NAMES = new Set([
  ..."abcdefghijklmnopqrstuvwxyz1234567890".split(""),
  ...Array.from({ length: 12 }, (_, i) => `f${i + 1}`),
  "enter", "return", "escape", "esc", "backspace", "tab", "space", "minus", "-", "equal", "=", "[", "]", "\\", ";", "'", "`", ",", ".", "/",
  "delete", "right", "left", "down", "up", "home", "end", "pageup", "pagedown", "numpadadd", "numpadsubtract", "numpad0", "numpadenter",
]);
const SIMKEY_MODS = new Set(["cmd", "ctrl", "alt", "opt", "shift"]);
/** What `text:` can type (simkeys: a US layout, shift added for capitals and symbols). */
const TYPABLE = /^[A-Za-z0-9 \n!@#$%^&*()_+{}|:"~<>?\-=[\]\\;',./`]*$/;
function simkeysStep(k: string): boolean {
  if (k.startsWith("text:")) return TYPABLE.test(k.slice(5));
  // Several combinations, space-separated, pressed in turn.
  return k.split(" ").every((step) => {
    const parts = step.toLowerCase().split("+");
    const key = parts.pop();
    return !!key && SIMKEY_NAMES.has(key) && parts.every((m) => SIMKEY_MODS.has(m));
  });
}
/** An offset that splits a surrogate pair. */
const splitsPair = (t: string, at: number) => at > 0 && at < t.length && /[\uD800-\uDBFF]/.test(t[at - 1]) && /[\uDC00-\uDFFF]/.test(t[at]);

describe("parityFixtures.json (§9.3)", () => {
  it("is well formed: unique ids, known groups, carets inside the text and never inside a surrogate pair, NFC text, simkeys steps", () => {
    const ids = FIX.fixtures.map((f) => f.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const f of FIX.fixtures) {
      expect(GROUPS, f.id).toContain(f.group);
      expect(["bulletPoint", "checkbox", "promptDraft"], f.id).toContain(f.kind);
      const results = f.mobile ? [f.expect, f.mobile] : [f.expect];
      // The iPad's own result, where it differs from the desktop's on purpose: a typing row's only.
      if (f.mobile) expect([f.group, f.informational ?? false, f.mobile.text !== f.expect.text], f.id).toEqual(["typing", false, true]);
      for (const [text, [s, e], staged] of [[f.text, f.caret, true] as const, ...results.map((r) => [r.text, r.caret, false] as const)]) {
        expect(text, f.id).toBe(text.normalize("NFC"));
        expect(0 <= s && s <= e && e <= text.length, `${f.id}: caret [${s}, ${e}] in ${text.length}`).toBe(true);
        // Only a `caretInside` fixture stages a caret inside a pair, on purpose; no result ever has one.
        expect(splitsPair(text, s) || splitsPair(text, e), `${f.id}: a caret inside a surrogate pair`).toBe(staged && f.caretInside === true);
      }
      if (f.keys === null) expect(["actions", "format", "history", "caret"], `${f.id}: only a staged-only fixture has no keys`).toContain(f.group);
      else expect(simkeysStep(f.keys), `${f.id}: ${f.keys}`).toBe(true);
    }
  });

  it("names, in actionSteps, only fixtures it has, the action hook's selectors and its four senders", () => {
    const ids = new Set(FIX.fixtures.map((f) => f.id));
    const steps = FIX.actionSteps.map((s) => s.step);
    expect(new Set(steps).size).toBe(steps.length);
    const HOOK = ["increaseSize:", "decreaseSize:", "alignLeft:", "alignRight:", "alignCenter:", "toggleBoldface:", "toggleItalics:", "toggleUnderline:", "undo:", "redo:", "pfNativeCommand:"];
    for (const s of FIX.actionSteps) {
      expect(HOOK, s.step).toContain(s.action);
      expect(["nil", "key", "object", "menu"], s.step).toContain(s.sender);
      if (s.fixture) expect(ids.has(s.fixture), s.step).toBe(true);
      if (s.sender === "menu") expect(s.command, s.step).toBeTruthy();
    }
    // F4 stages the simulator's fixtures in file order: a step's fixture comes after the last.
    const order = FIX.fixtures.filter((f) => !f.qaOnly).map((f) => f.id);
    const used = FIX.actionSteps.filter((s) => s.fixture).map((s) => order.indexOf(s.fixture!));
    expect([...used].sort((a, b) => a - b)).toEqual(used);
  });
});

describe("ipad-parity.expect.json (§7)", () => {
  it("has the schema's shape: three contexts with their hooks, known groups, matrix signatures only", () => {
    expect(EXPECT.schema).toBe(2);
    expect(Object.keys(EXPECT.contexts).sort()).toEqual([...CONTEXTS].sort());
    expect(EXPECT.contexts.editor.hook).toBe("⇧F12");
    expect(EXPECT.contexts.blurred.hook).toBe("⇧F11");
    expect(EXPECT.contexts.sheet.hook).toBe("F7");
    for (const g of EXPECT.gating) expect(GROUPS).toContain(g);
    for (const s of [...EXPECT.notSent, ...Object.keys(EXPECT.systemReserved)]) expect(SIGS.has(s), s).toBe(true);
    for (const ctx of CONTEXTS) for (const s of Object.keys(EXPECT.via[ctx])) if (s !== "*") expect(SIGS.has(s), `${ctx} ${s}`).toBe(true);
    for (const c of EXPECT.claims) {
      expect(SIGS.has(c.sig), c.sig).toBe(true);
      for (const x of c.ctx) expect(CONTEXTS).toContain(x);
      expect(GROUPS).toContain(c.group);
      expect(typeof c.prevented).toBe("boolean");
    }
  });

  it("exempts NO signature: ⌘⇧[ / ⌘⇧] are sent and judged like every other key, through the menu (R10)", () => {
    // R10: the old `simulatorLost` exemption rested on a misread record (plan 1.6(iii): Phase 1's
    // simulator delivered both with nothing focused). Bisected to Phase 2's
    // `textFormattingPreference = Removed`, they are now Back's and Forward's hidden aliases in the
    // View menu, so the judge holds them to "exactly once, by the menu" in every context.
    expect(Object.keys(EXPECT).sort()).toEqual(["_doc", "claims", "contexts", "exceptions", "gating", "notSent", "schema", "systemReserved", "via"]);
    for (const s of ["⌘⇧BracketLeft", "⌘⇧BracketRight"]) {
      expect(SIGS.has(s), s).toBe(true);
      expect(s in EXPECT.systemReserved, `${s} is not system-reserved`).toBe(false);
      expect(EXPECT.notSent.includes(s), `${s} is sent`).toBe(false);
      expect(MENU_SIGS as readonly string[], `${s} is a View command's key`).toContain(s);
      for (const ctx of CONTEXTS) expect(EXPECT.via[ctx][s], `${ctx} ${s}`).toBe("menu");
    }
    const pass = read("scripts/sim-shortcut-pass.py");
    expect(pass).not.toMatch(/simulatorLost|"exempt"/);
    expect(existsSync(join(ROOT, "docs/mobile/phase3/simulator-lost.md"))).toBe(false);
  });

  it("is the shortcut pass's only source of each context's hook, target and staged state — no tables of its own (R18)", () => {
    const pass = read("scripts/sim-shortcut-pass.py");
    // The pass reads them from this file and refuses what it cannot stage…
    expect(pass).toContain('CTXS = expect["contexts"]');
    expect(pass).toContain('HOOK = {c: hook_combo(v["hook"]) for c, v in CTXS.items()}');
    expect(pass).toContain('TARGET = {c: v["target"] for c, v in CTXS.items()}');
    expect(pass).toContain('STATE = {c: v["state"] for c, v in CTXS.items()}');
    // …so no context's hook or target is spelled in it any more.
    for (const lit of ['"shift+f12"', '"shift+f11"', '"f7"', '{"editor": "editor", "blurred": "body"']) expect(pass, lit).not.toContain(lit);
    // Every state the file names is one `context_ok` judges, and every target one the recorder names.
    const states = /STATES = \{([^}]*)\}/.exec(pass)![1].split(",").map((x) => x.trim().replace(/"/g, ""));
    for (const [ctx, c] of Object.entries(EXPECT.contexts)) {
      expect(states, `${ctx} ${c.state}`).toContain(c.state);
      expect(["editor", "body"], `${ctx} ${c.target}`).toContain(c.target);
      expect(c.hook, ctx).toMatch(/^⇧?F\d{1,2}$/);
    }
  });

  it("derives `via` — never copied from a run: the nine ⌘ View commands through the menu in every context, ⌥⇧F only blurred, every other key native — with only evidenced exceptions", () => {
    for (const ctx of CONTEXTS) {
      const want: Record<string, string> = { "*": "native" };
      for (const s of MENU_SIGS) if (ctx === "blurred" || s.startsWith("⌘")) want[s] = "menu";
      for (const x of EXPECT.exceptions.filter((e) => e.ctx === ctx)) want[x.sig] = x.via;
      expect(EXPECT.via[ctx], ctx).toEqual(want);
    }
    for (const x of EXPECT.exceptions) {
      expect(x.evidence.startsWith("docs/mobile/"), x.evidence).toBe(true);
      expect(existsSync(join(ROOT, x.evidence)), `${x.evidence} exists`).toBe(true);
      expect(SIGS.has(x.sig)).toBe(true);
    }
  });

  it("points every claim's `why` at real code: a `file :: needle` whose file holds the needle", () => {
    expect(parseRef("src/App.tsx :: const onKey = (e: KeyboardEvent)")).toEqual({ file: "src/App.tsx", needle: "const onKey = (e: KeyboardEvent)" });
    expect(read("src/App.tsx")).toContain("const onKey = (e: KeyboardEvent)");
    for (const c of EXPECT.claims) {
      const w = parseRef(c.why);
      expect(w, c.why).not.toBeNull();
      expect(existsSync(join(ROOT, w!.file)), w!.file).toBe(true);
      expect(read(w!.file), c.why).toContain(w!.needle);
    }
  });
});

describe("step 3.5: every group gates, the matrix points at the code, the parity doc covers the matrix (§7)", () => {
  it("gates every one of the check's groups — none is record-only any more", () => {
    expect([...EXPECT.gating].sort()).toEqual([...GROUPS].sort());
    expect(new Set(EXPECT.gating).size).toBe(EXPECT.gating.length);
  });

  it("gives every matrix row a `source` of `file :: needle` pairs whose file exists and holds the needle — never a line number", () => {
    const bad: string[] = [];
    for (const r of MATRIX) {
      for (const ref of sourceRefs(r)) {
        if (!ref) bad.push(`${r.id}: not a \`file :: needle\`: ${r.source}`);
        else if (!existsSync(join(ROOT, ref.file))) bad.push(`${r.id}: no file ${ref.file}`);
        else if (!read(ref.file).includes(ref.needle)) bad.push(`${r.id}: ${ref.file} no longer holds ${JSON.stringify(ref.needle)}`);
      }
      // A line citation anywhere in the row's prose would drift the way the old sources did.
      for (const [field, text] of [["context", r.context], ["action", r.action], ["source", r.source]] as const)
        if (/[\w/.-]+\.(tsx?|rs):\d/.test(text)) bad.push(`${r.id}: its ${field} cites a line number`);
    }
    expect(bad).toEqual([]);
  });

  it("names the DEV gate in every devOnly row's needle and `e.code ===` in every matchesOn-code row's", () => {
    for (const r of MATRIX.filter((x) => x.devOnly)) expect(r.source, r.id).toContain("import.meta.env.DEV");
    for (const r of MATRIX.filter((x) => x.matchesOn === "code")) expect(r.source, r.id).toContain("e.code ===");
  });

  it("has a row in docs/mobile/ipad-parity.md for every matrix id, and for every behaviour §7 lists", () => {
    const rowOf = (id: string) => DOC.split("\n").find((l) => l.startsWith("| ") && l.includes(`\`${id}\``));
    expect(MATRIX.filter((r) => !rowOf(r.id)).map((r) => r.id)).toEqual([]);
    const BEHAVIOURS = [
      "trackpad-pinch", "finger-pinch-behind-an-ask", "globe-delete", "ctrl-enter", "edit-menu-biu", "edit-menu-lists-indent", "edit-menu-font-size",
      "three-finger-undo", "shake", "dictation-lone-newline", "dictation-mixed-newline", "text-replacement", "smart-punctuation", "autocorrect",
      "auto-capitalisation", "double-space-period", "math-results", "click-caret", "tap-caret", "arrows-across-rows", "caret-goes-on", "caret-moves", "shortcuts-bar",
      "hold-cmd-list", "menu-bar-undo-redo", "in-app-menu-keys", "key-repeat", "typing-burst",
    ];
    expect(BEHAVIOURS.filter((b) => !rowOf(`behaviour:${b}`))).toEqual([]);
    // Every matrix row's desktop cell says which of the three it is (§7).
    for (const r of MATRIX) expect(rowOf(r.id), r.id).toMatch(/\| (measured|unmeasured|DEV only|not judged)\b/);
  });

  it("commits, as docs/mobile/ipad-parity.sim.json, a GREEN run with every group gating — evidence, never an oracle", () => {
    expect(SIM.schema).toBe(1);
    expect([...SIM.run.gating].sort()).toEqual([...GROUPS].sort());
    expect(Object.fromEntries(GROUPS.map((g) => [g, SIM.groups[g]]))).toEqual(Object.fromEntries(GROUPS.map((g) => [g, "pass"])));
    // The parity doc cites the run it was filled from.
    expect(DOC).toContain(SIM.run.evidence);
  });
});

describe("ipad-parity.desktop.json — the desktop page's truth (§7, §10.3 section 20)", () => {
  const sent = (ctx: string) =>
    [...SIGS].filter((s) => {
      if (EXPECT.notSent.includes(s) || s in EXPECT.systemReserved) return false;
      if (ctx !== "sheet") return true;
      return rowsOf(s).some((r) => (EXPECT.contexts.sheet.layers ?? []).includes(r.layer));
    });

  it("covers every sent, non-reserved signature in each context (the sheet: the template editor's and the window's)", () => {
    expect(TRUTH.schema).toBe(2);
    for (const ctx of CONTEXTS) expect(Object.keys(TRUTH.contexts[ctx]).sort(), ctx).toEqual(sent(ctx).sort());
  });

  it("marks DEV-only rows and compares only where Playwright's key is the row's key — a letter's case aside — or the row matches on code", () => {
    for (const ctx of CONTEXTS) {
      for (const [s, v] of Object.entries(TRUTH.contexts[ctx])) {
        const rows = rowsOf(s);
        const devOnly = rows.some((r) => r.devOnly);
        expect(!!v.devOnly, `${ctx} ${s} devOnly`).toBe(devOnly);
        const keyMatch = rows.some(
          (r) => r.matchesOn === "code" || v.pwKey === r.key || (/^[a-z]$/i.test(r.key) && v.pwKey?.toLowerCase() === r.key.toLowerCase()),
        );
        expect(v.compared, `${ctx} ${s} compared (pwKey ${JSON.stringify(v.pwKey)})`).toBe(!devOnly && keyMatch);
      }
    }
  });

  it("flags in matrix.ts: the DEV-gated ⌘⌃⇧7 / ⌘⌃⇧8 are devOnly, App's ⌥⇧F matches on code, and nothing else is either", () => {
    expect(MATRIX.filter((r) => r.devOnly).map((r) => r.id).sort()).toEqual(["window:⌘⌃⇧Digit7", "window:⌘⌃⇧Digit8"]);
    expect(MATRIX.filter((r) => r.matchesOn === "code").map((r) => r.id)).toEqual(["window:⌥⇧KeyF"]);
  });
});

describe("the harness's F-keys (§9.2)", () => {
  const OWNED = ["F3", "F4", "F5", "F6", "F7", "F8", "F9", "F10", "F11", "F12", "⇧F9", "⇧F11", "⇧F12"];
  it("index.tsx handles exactly F3–F12 plain and ⇧F9 / ⇧F11 / ⇧F12, each in one branch", () => {
    const src = read("src/spike/index.tsx");
    const table = /export const HARNESS_KEYS = \[([^\]]*)\] as const;/.exec(src);
    expect(table).not.toBeNull();
    expect(JSON.parse(`[${table![1]}]`)).toEqual(OWNED);
    const cases = [...src.matchAll(/case "(⇧?F\d+)":/g)].map((m) => m[1]);
    expect([...cases].sort()).toEqual([...OWNED].sort());
    // The listener's early return lets exactly a lone ⇧ through, on F9, F11 and F12 (Phase 11
    // added ⇧F9, slow motion): its comment names the three, and the shifted names are those.
    expect(src).toContain("Any modifier means \"not ours\" — but a lone ⇧ on F9, F11 or F12.");
    expect(OWNED.filter((k) => k.startsWith("⇧"))).toEqual(["⇧F9", "⇧F11", "⇧F12"]);
  });

  it("no file under src/ outside src/spike/ names an F-key", () => {
    const src = join(ROOT, "src");
    const hits: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const p = join(dir, name);
        const rel = relative(src, p).split(sep).join("/");
        if (statSync(p).isDirectory()) {
          if (rel !== "spike") walk(p);
          continue;
        }
        if (!/\.(ts|tsx)$/.test(name)) continue;
        readFileSync(p, "utf8")
          .split("\n")
          .forEach((line, i) => {
            if (/["'`]⇧?F([1-9]|1[0-9]|2[0-4])["'`]/.test(line)) hits.push(`${rel}:${i + 1}`);
          });
      }
    };
    walk(src);
    expect(hits).toEqual([]);
  });
});

describe("letter case (the truth's `compared` folds a letter's case)", () => {
  it("every comparison of a key with a single letter in src/ names both cases in the same expression", () => {
    const src = join(ROOT, "src");
    const bad: string[] = [];
    let seen = 0;
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const p = join(dir, name);
        if (statSync(p).isDirectory()) {
          walk(p);
          continue;
        }
        if (!/\.(ts|tsx)$/.test(name) || /\.test\.tsx?$/.test(name)) continue;
        const rel = relative(src, p).split(sep).join("/");
        readFileSync(p, "utf8")
          .split("\n")
          .forEach((line, i) => {
            for (const m of line.matchAll(/([\w.]*\bkey) (===|!==) "([A-Za-z])"/g)) {
              seen++;
              const other = m[3] === m[3].toLowerCase() ? m[3].toUpperCase() : m[3].toLowerCase();
              if (!line.includes(`${m[1]} ${m[2]} "${other}"`)) bad.push(`${rel}:${i + 1}: ${line.trim()}`);
            }
          });
      }
    };
    walk(src);
    expect(seen).toBeGreaterThan(20);
    expect(bad).toEqual([]);
  });
});

describe("the parity doc's measured cells against the two files they were filled from (R13)", () => {
  interface SimPress { arrived: boolean; count: number; via: string | null; prevented: boolean | null; verdict: string }
  const SIMK = (SIM as unknown as { keys: Record<string, Record<string, SimPress>> }).keys;
  /** The doc's own names for the three contexts. */
  const CTX_OF: Record<string, string> = { row: "editor", "nothing focused": "blurred", sheet: "sheet" };
  /** Which contexts a row's layer is pressed in (the shortcut pass's `sent_in`, per layer). */
  const relevant = (r: MatrixRow) =>
    r.layer === "editor" ? ["editor"] : r.layer === "template-editor" ? ["sheet"] : r.layer === "window" || r.layer === "menu" ? CONTEXTS : [];
  /** A matrix row's cells, split on the table's unescaped pipes. */
  const cellsOf = (id: string) => {
    const line = DOC.split("\n").find((l) => l.startsWith("| ") && l.includes(`\`${id}\``));
    if (!line) return null;
    const cells = line.split(/(?<!\\)\|/).slice(1, -1).map((c) => c.trim());
    return { truth: cells[3], route: cells[4], sim: cells[5], folio: cells[6], verdict: cells[7], n: cells.length };
  };

  /** Every disagreement between a row's cells and the two files, as text (empty when none). */
  function drift(doc: string): string[] {
    const bad: string[] = [];
    const rowCells = (id: string) => {
      const line = doc.split("\n").find((l) => l.startsWith("| ") && l.includes(`\`${id}\``));
      if (!line) return null;
      const c = line.split(/(?<!\\)\|/).slice(1, -1).map((x) => x.trim());
      return { truth: c[3], sim: c[5], verdict: c[7], n: c.length };
    };
    for (const r of MATRIX) {
      const s = sig(r);
      const c = rowCells(r.id);
      if (!c) continue; // the coverage test names a missing row
      if (c.n !== 8) {
        bad.push(`${r.id}: ${c.n} cells, not 8`);
        continue;
      }
      const ctxs = relevant(r).filter((x) => TRUTH.contexts[x]?.[s]);
      // ---- the desktop truth cell ----
      if (c.truth.startsWith("measured:")) {
        const named = new Map<string, boolean>();
        for (const m of c.truth.matchAll(/(not prevented|prevented) \(([^)]*)\)/g))
          for (const n of m[2].split(",").map((x) => x.trim())) named.set(CTX_OF[n] ?? `?${n}`, m[1] === "prevented");
        if ([...named.keys()].sort().join() !== [...ctxs].sort().join()) bad.push(`${r.id}: the desktop cell names ${[...named.keys()]} — the truth file has ${ctxs}`);
        for (const [x, p] of named) {
          const t = TRUTH.contexts[x]?.[s];
          if (!t) bad.push(`${r.id}: the desktop cell names ${x}, which the truth file lacks`);
          else if (!t.compared || t.devOnly) bad.push(`${r.id}: "measured" in ${x}, but the truth file has it uncompared${t.devOnly ? " (DEV only)" : ""}`);
          else if (t.prevented !== p) bad.push(`${r.id}: ${x} ${p ? "prevented" : "not prevented"} in the doc, ${t.prevented ? "prevented" : "not prevented"} in the truth file`);
        }
      } else if (c.truth.startsWith("unmeasured:")) {
        const pw = /Playwright delivers key “([^”]*)”/.exec(c.truth)?.[1];
        if (!ctxs.length || !ctxs.every((x) => !TRUTH.contexts[x][s].compared && TRUTH.contexts[x][s].pwKey === pw))
          bad.push(`${r.id}: "unmeasured" (Playwright's “${pw}”) but the truth file has ${JSON.stringify(ctxs.map((x) => TRUTH.contexts[x][s]))}`);
      } else if (c.truth.startsWith("DEV only")) {
        if (!ctxs.length || !ctxs.every((x) => TRUTH.contexts[x][s].devOnly)) bad.push(`${r.id}: "DEV only" but the truth file does not mark it`);
      } else if (c.truth.startsWith("not judged")) {
        if (ctxs.length && !EXPECT.notSent.includes(s) && !(s in EXPECT.systemReserved)) bad.push(`${r.id}: "not judged" but the truth file measures it in ${ctxs}`);
      } else bad.push(`${r.id}: an unknown desktop cell: ${c.truth}`);
      // ---- the simulator cell ----
      const sent = relevant(r).filter((x) => SIMK[x]?.[s]);
      if (c.sim === "not sent" || c.sim.startsWith("simulator: not driven")) {
        if (c.sim === "not sent" && !EXPECT.notSent.includes(s)) bad.push(`${r.id}: "not sent", but it is sent`);
        if (c.sim.startsWith("simulator: not driven") && sent.length) bad.push(`${r.id}: "not driven", but the report has it in ${sent}`);
      } else {
        const said = new Map<string, { n: number; via?: string; prevented?: boolean }>();
        for (const m of c.sim.matchAll(/(?:^|; )(row|nothing focused|sheet) (\d+)×(?: (\w+), (not prevented|prevented))?/g))
          said.set(CTX_OF[m[1]], { n: Number(m[2]), via: m[3], prevented: m[4] === undefined ? undefined : m[4] === "prevented" });
        if ([...said.keys()].sort().join() !== [...sent].sort().join()) bad.push(`${r.id}: the simulator cell names ${[...said.keys()]} — the report has ${sent}`);
        for (const [x, v] of said) {
          const p = SIMK[x]?.[s];
          if (!p) continue;
          const n = p.arrived ? p.count : 0;
          if (v.n !== n) bad.push(`${r.id}: ${x} ${v.n}× in the doc, ${n}× in the report`);
          if (n > 0 && (v.via !== p.via || v.prevented !== p.prevented)) bad.push(`${r.id}: ${x} "${v.via}, ${v.prevented}" in the doc, "${p.via}, ${p.prevented}" in the report`);
        }
      }
      // ---- the judge's verdict ----
      if (c.verdict.startsWith("= desktop (simulator)")) {
        // A judgement the simulator never made is refused: the row must have been driven.
        if (!sent.length) bad.push(`${r.id}: "= desktop (simulator)", but the simulator never drove it`);
        for (const x of sent) {
          const p = SIMK[x][s];
          const t = TRUTH.contexts[x]?.[s];
          if (p.verdict !== "pass" || p.count !== 1) bad.push(`${r.id}: "= desktop (simulator)", but ${x} was ${p.verdict}, ${p.count}×`);
          if (!t?.compared || t.devOnly) bad.push(`${r.id}: "= desktop (simulator)", but the desktop's ${x} is not measured`);
          else if (t.prevented !== p.prevented && !EXPECT.claims.some((k) => k.sig === s && k.ctx.includes(x))) bad.push(`${r.id}: "= desktop (simulator)", but ${x} prevented ${p.prevented} against the desktop's ${t.prevented}`);
        }
      }
    }
    return bad;
  }

  it("agree: every desktop cell with ipad-parity.desktop.json, every simulator cell (N×, route, prevented) and every \"= desktop (simulator)\" with ipad-parity.sim.json", () => {
    expect(drift(DOC)).toEqual([]);
  });

  it("catch a corrupted cell — the review's: a measured row's route and count, an unmeasured row claimed as judged, an undriven row given the simulator's verdict", () => {
    const row = (id: string) => DOC.split("\n").find((l) => l.startsWith("| ") && l.includes(`\`${id}\``))!;
    const b = row("editor:⌘KeyB");
    const bCorrupt = b.replace("measured: prevented (row)", "measured: not prevented (row)").replace("row 1× native, prevented", "row 2× menu, not prevented");
    expect(bCorrupt).not.toBe(b);
    expect(drift(DOC.replace(b, bCorrupt)).length).toBeGreaterThan(0);
    const u = row("editor:⌘⇧Digit1");
    const cu = u.split(/(?<!\\)\|/);
    cu[4] = " measured: not prevented (row) ";
    cu[8] = " = desktop (simulator) ";
    expect(drift(DOC.replace(u, cu.join("|"))).length).toBeGreaterThan(0);
    // …an undriven row given the verdict alone, its simulator cell left as it was (review R6 round 2);
    const v = row("selection:⇧ArrowUp");
    const cv = v.split(/(?<!\\)\|/);
    expect(cv[6].trim()).toBe("simulator: not driven");
    cv[8] = " = desktop (simulator) ";
    expect(drift(DOC.replace(v, cv.join("|")))).toEqual([`selection:⇧ArrowUp: "= desktop (simulator)", but the simulator never drove it`]);
    // …and one context's count alone.
    const z = row("window:⌘KeyZ");
    expect(drift(DOC.replace(z, z.replace("nothing focused 1× native", "nothing focused 2× native"))).length).toBeGreaterThan(0);
    expect(cellsOf("editor:⌘KeyB")?.n).toBe(8);
  });
});

describe("the folio column against gate 3's list (V4, V5, R17)", () => {
  /** The parity doc's *What gate 3 must still show*: design-p3 §13.3's items, by number. */
  const GATE3 = (() => {
    const at = DOC.indexOf("## What gate 3 must still show");
    const rest = DOC.slice(at + 1);
    const section = rest.slice(0, rest.indexOf("\n## ") === -1 ? undefined : rest.indexOf("\n## "));
    return new Map([...section.matchAll(/^(\d+)\. (.+)$/gm)].map((m) => [Number(m[1]), m[2]]));
  })();
  const ROWS = DOC.split("\n")
    .filter((l) => l.startsWith("| `"))
    .map((l) => l.split(/(?<!\\)\|/).slice(1, -1).map((c) => c.trim()))
    .map((c) => ({ id: c[0].replace(/`/g, ""), shortcut: c[1], folio: c.length === 8 ? c[6] : c[5], cells: c }));

  it("has gate 3's eleven items, numbered as §13.3 numbers them", () => {
    expect([...GATE3.keys()]).toEqual(Array.from({ length: 11 }, (_, i) => i + 1));
    // The keys gate 3 must press that gate 1 never pressed where Phase 3 changed their route.
    for (const k of ["⌘⇧[", "⌘⇧]"]) expect(GATE3.get(1), `item 1 presses ${k}`).toContain(k);
    expect(GATE3.get(4)).toMatch(/template body/);
    expect(GATE3.get(3)).toMatch(/Back and Forward listed ONCE/);
  });

  it("every folio cell is a gate-1 observation, \"pending gate 3 (item N)\" for an item that presses it, or \"not device-checked: <why>\"", () => {
    const bad: string[] = [];
    expect(ROWS.length).toBeGreaterThan(150);
    for (const r of ROWS) {
      const f = r.folio;
      const pending = [...f.matchAll(/pending gate 3(?: \(item (\d+))?/g)];
      if (pending.length) {
        for (const m of pending) {
          const item = m[1] ? GATE3.get(Number(m[1])) : undefined;
          if (!m[1]) bad.push(`${r.id}: "pending gate 3" names no item`);
          else if (!item) bad.push(`${r.id}: gate 3 has no item ${m[1]}`);
          // A matrix row's key is pressed by name in the item that is to check it.
          else if (!r.id.startsWith("behaviour:") && !item.includes(r.shortcut)) bad.push(`${r.id}: item ${m[1]} does not press ${r.shortcut}`);
        }
      } else if (f.startsWith("not device-checked")) {
        if (!/^not device-checked: \S.{15,}/.test(f)) bad.push(`${r.id}: "not device-checked" without its reason`);
      } else if (/^(—|not pressed|$)/.test(f)) bad.push(`${r.id}: neither a gate-1 observation, a gate-3 item nor "not device-checked": ${f}`);
      // …and any "gate 3 item N" elsewhere in the row names an item that exists.
      for (const m of r.cells.join(" | ").matchAll(/gate 3 item (\d+)/g)) if (!GATE3.has(Number(m[1]))) bad.push(`${r.id}: gate 3 has no item ${m[1]}`);
    }
    expect(bad).toEqual([]);
  });
});
