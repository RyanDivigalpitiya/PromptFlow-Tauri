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
  qaOnly?: boolean;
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
  simulatorLost: Record<string, { evidence: string; folio: string }>;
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
      for (const [text, [s, e]] of [[f.text, f.caret], [f.expect.text, f.expect.caret]] as const) {
        expect(text, f.id).toBe(text.normalize("NFC"));
        expect(0 <= s && s <= e && e <= text.length, `${f.id}: caret [${s}, ${e}] in ${text.length}`).toBe(true);
        expect(splitsPair(text, s) || splitsPair(text, e), `${f.id}: a caret inside a surrogate pair`).toBe(false);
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

  it("exempts only ⌘⇧[ / ⌘⇧] as simulator-only losses, each with evidence under docs/mobile/, never system-reserved, re-checked at gate 3", () => {
    // The folio delivered both at gate 1 (the plan's 1.7 verdict); the simulator never does
    // (docs/mobile/phase3/m3.0/). The lead's decision, 2026-11-26: exempt from the simulator's
    // keys gating with that evidence — never system-reserved, never notSent.
    expect(Object.keys(EXPECT.simulatorLost).sort()).toEqual(["⌘⇧BracketLeft", "⌘⇧BracketRight"]);
    for (const [s, v] of Object.entries(EXPECT.simulatorLost)) {
      expect(SIGS.has(s), s).toBe(true);
      expect(s in EXPECT.systemReserved, `${s} is not system-reserved`).toBe(false);
      expect(EXPECT.notSent.includes(s), `${s} is still sent`).toBe(false);
      expect(v.evidence.startsWith("docs/mobile/"), v.evidence).toBe(true);
      expect(existsSync(join(ROOT, v.evidence)), `${v.evidence} exists`).toBe(true);
      // …which cites both: the gate-1 verdict's words and the M3.0 run's evidence directory.
      for (const cite of ["⌘⇧[ ⌘⇧].", "docs/mobile/phase3/m3.0/", "re-check at gate 3"]) expect(read(v.evidence), `${v.evidence} cites ${cite}`).toContain(cite);
      expect(v.folio).toBe("arrived at gate 1; re-check at gate 3");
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
      "auto-capitalisation", "double-space-period", "math-results", "click-caret", "tap-caret", "arrows-across-rows", "caret-moves", "shortcuts-bar",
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
  const OWNED = ["F3", "F4", "F5", "F6", "F7", "F8", "F9", "F10", "F11", "F12", "⇧F11", "⇧F12"];
  it("index.tsx handles exactly F3–F12 plain and ⇧F11 / ⇧F12, each in one branch", () => {
    const src = read("src/spike/index.tsx");
    const table = /export const HARNESS_KEYS = \[([^\]]*)\] as const;/.exec(src);
    expect(table).not.toBeNull();
    expect(JSON.parse(`[${table![1]}]`)).toEqual(OWNED);
    const cases = [...src.matchAll(/case "(⇧?F\d+)":/g)].map((m) => m[1]);
    expect([...cases].sort()).toEqual([...OWNED].sort());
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
