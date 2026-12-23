// The Phase 13 check's runner rules (scripts/sim-phone-check.sh's header, design-p13 §8.2): exit 0
// only when the body ran to its end (BODY_DONE) and every GATING group passed; 1 when a gating group
// FAILED or did not run, when a group's file says a verdict its own steps do not give, or when the
// body did not run to its end; 2 INCONCLUSIVE — a gating group that could not be judged or judged
// nothing — or a refusal (a rail, a gating file that is missing, unreadable, not schema 1 or names no
// group). FAIL beats INCONCLUSIVE. Run through the script's PF_P13_SELFTEST mode, which touches no
// simulator, app or repo file: the REAL gating-file reader and the REAL summary over synthetic group
// files (Phase 3's and Phase 12's pattern). Also the gating file itself and the committed pages file,
// which only the check's own --commit-pages may write (it must be a measurement, never typed in).
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

const SCRIPT = join(__dirname, "..", "..", "scripts", "sim-phone-check.sh");
const GATING_FILE = join(__dirname, "..", "..", "docs", "mobile", "phase13-gating.json");
const PAGES_FILE = join(__dirname, "..", "..", "docs", "mobile", "phase13", "phone-pages.sim.json");
/** The groups, in run order — the script's ALL_GROUPS (design-p13 §8.2's run order). */
const ALL = ["plist", "launch", "safe", "topbar", "sheets", "keyboard", "caret", "swipe", "touch", "drawer", "pair", "shots"];
/** Each group's file name (the numbers are names, not the order). */
const KEY: Record<string, string> = {
  plist: "00-plist",
  launch: "01-launch",
  safe: "02-safe",
  topbar: "05-topbar",
  sheets: "06-sheets",
  keyboard: "07-keyboard",
  swipe: "09-swipe",
  touch: "10-touch",
  pair: "11-pair",
  shots: "12-shots",
  drawer: "14-drawer",
  caret: "15-caret",
};

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

type Status = "ok" | "FAILED" | "INCONCLUSIVE" | "record";
type Group = { verdict: string; steps: Status[] };
/** A synthetic evidence directory: its gating file, its group files and (unless told not to) BODY_DONE. */
function evidence(gating: unknown, groups: Record<string, Group>, bodyDone = true): string {
  const dir = mkdtempSync(join(tmpdir(), "p13-selftest-"));
  dirs.push(dir);
  mkdirSync(join(dir, "groups"));
  writeFileSync(join(dir, "gating.json"), typeof gating === "string" ? gating : JSON.stringify(gating));
  for (const [name, g] of Object.entries(groups)) {
    writeFileSync(
      join(dir, "groups", `${KEY[name]}.json`),
      JSON.stringify({ name, verdict: g.verdict, reason: "", steps: g.steps.map((status, i) => ({ name: `step ${i}`, status })), helpers: [] }),
    );
  }
  if (bodyDone) writeFileSync(join(dir, "BODY_DONE"), "");
  return dir;
}
/** Nothing inherited but what bash needs: no PF_SIM_*, no SIMCTL_CHILD_*, no ALLOW_REMOTE_SYNC. */
const run = (dir: string, extra: Record<string, string> = {}) => {
  const r = spawnSync("/bin/bash", [SCRIPT], {
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "/tmp", TMPDIR: tmpdir(), PF_P13_SELFTEST: `summary:${dir}`, ...extra },
    encoding: "utf8",
    timeout: 20_000,
  });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
};
const pass: Group = { verdict: "pass", steps: ["ok", "record", "ok"] };
const fail: Group = { verdict: "FAIL", steps: ["ok", "FAILED", "INCONCLUSIVE"] };
const inc: Group = { verdict: "INCONCLUSIVE", steps: ["ok", "INCONCLUSIVE", "record"] };

describe("docs/mobile/phase13-gating.json", () => {
  it("is schema 1 and names only the script's groups, each once", () => {
    const g = JSON.parse(readFileSync(GATING_FILE, "utf8")) as { schema: number; gating: string[] };
    expect(g.schema).toBe(1);
    expect(Array.isArray(g.gating)).toBe(true);
    for (const name of g.gating) expect(ALL, name).toContain(name);
    expect(new Set(g.gating).size).toBe(g.gating.length);
    const script = readFileSync(SCRIPT, "utf8");
    expect(script).toContain(`ALL_GROUPS=(${ALL.join(" ")})`);
    expect(script).toContain(`GROUP_KEYS="${ALL.map((n) => KEY[n]).join(" ")}"`);
  });

  it("gates step 13.2's groups from C2 on — plist (the portrait lock in the built app), launch, safe, keyboard, swipe and touch (design-p13 §8.4)", () => {
    const g = JSON.parse(readFileSync(GATING_FILE, "utf8")) as { gating: string[] };
    for (const name of ["plist", "launch", "safe", "keyboard", "swipe", "touch"]) expect(g.gating, name).toContain(name);
  });

  it("gates step 13.1's groups from C6 on — topbar, sheets and drawer (design-p13 §8.4)", () => {
    const g = JSON.parse(readFileSync(GATING_FILE, "utf8")) as { gating: string[] };
    for (const name of ["topbar", "sheets", "drawer"]) expect(g.gating, name).toContain(name);
  });

  it("gates step 13.4's group from C7 on — pair (design-p13 §8.4)", () => {
    const g = JSON.parse(readFileSync(GATING_FILE, "utf8")) as { gating: string[] };
    expect(g.gating).toContain("pair");
  });

  it("gates the caret rule's group — caret (design-caret §10.3)", () => {
    const g = JSON.parse(readFileSync(GATING_FILE, "utf8")) as { gating: string[] };
    expect(g.gating).toContain("caret");
  });

  it("gates EVERY group from C9 on — step 13.5, shots among them: no group of the check is record-only (design-p13 §8.4)", () => {
    const g = JSON.parse(readFileSync(GATING_FILE, "utf8")) as { gating: string[] };
    expect([...g.gating].sort()).toEqual([...ALL].sort());
  });
});

describe("scripts/sim-phone-check.sh's runner (PF_P13_SELFTEST=summary:<dir>, design-p13 §8.2's ten cases)", () => {
  const every = (g: Group) => Object.fromEntries(ALL.map((n) => [n, g]));

  it("all pass → 0", () => {
    const r = run(evidence({ schema: 1, gating: ALL }, every(pass)));
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain("PHASE 13 CHECK PASSED");
  });

  it("one gating FAIL → 1; one gating INCONCLUSIVE → 2; a FAIL beside an INCONCLUSIVE → 1 (FAIL beats INCONCLUSIVE)", () => {
    expect(run(evidence({ schema: 1, gating: ALL }, { ...every(pass), safe: fail })).code).toBe(1);
    const r2 = run(evidence({ schema: 1, gating: ALL }, { ...every(pass), topbar: inc }));
    expect(r2.code, r2.out).toBe(2);
    expect(r2.out).toContain("PHASE 13 CHECK INCONCLUSIVE");
    expect(run(evidence({ schema: 1, gating: ALL }, { ...every(pass), topbar: inc, drawer: fail })).code).toBe(1);
  });

  it("a gating group with no file → `not run`, 1; a group that does not gate changes nothing", () => {
    const groups = every(pass);
    delete (groups as Record<string, Group>).keyboard;
    const r = run(evidence({ schema: 1, gating: ["plist", "keyboard"] }, groups));
    expect(r.code, r.out).toBe(1);
    expect(r.out).toMatch(/keyboard\s+not run\s+\(gating\)/);
    expect(run(evidence({ schema: 1, gating: ["plist"] }, { ...every(pass), drawer: fail })).code).toBe(0);
  });

  it("no BODY_DONE → 1, even with \"gating\": []", () => {
    const r = run(evidence({ schema: 1, gating: [] }, every(pass), false));
    expect(r.code, r.out).toBe(1);
    expect(r.out).toContain("no BODY_DONE");
    expect(run(evidence({ schema: 1, gating: [] }, every(fail))).code).toBe(0);
  });

  it("an unknown gating name → a refusal, 2 — and so is any other rail (PF_SIM_UDID set; a gating file not schema 1, unreadable or missing)", () => {
    const r = run(evidence({ schema: 1, gating: ["plist", "rotate"] }, every(pass)));
    expect(r.code, r.out).toBe(2);
    expect(r.out).toContain("names rotate, which is no group");
    const u = run(evidence({ schema: 1, gating: ALL }, every(pass)), { PF_SIM_UDID: "90246A0F-7BF0-4713-A9A5-B542E2FFD926" });
    expect(u.code, u.out).toBe(2);
    expect(u.out).toContain("PF_SIM_UDID is set");
    expect(run(evidence({ schema: 2, gating: [] }, every(pass))).code).toBe(2);
    expect(run(evidence("{ not json", every(pass))).code).toBe(2);
    const gone = evidence({ schema: 1, gating: [] }, every(pass));
    rmSync(join(gone, "gating.json"));
    expect(run(gone).code).toBe(2);
  });

  it("a file whose verdict disagrees with its steps → that group's FAIL, 1", () => {
    const r = run(evidence({ schema: 1, gating: ALL }, { ...every(pass), sheets: { verdict: "pass", steps: ["ok", "FAILED"] } }));
    expect(r.code, r.out).toBe(1);
    expect(r.out).toContain("verdict mismatch");
  });

  it("a gating group with no counted step (records only) → INCONCLUSIVE, 2 — a gate that judged nothing is never green", () => {
    const r = run(evidence({ schema: 1, gating: ALL }, { ...every(pass), swipe: { verdict: "INCONCLUSIVE", steps: ["record", "record"] } }));
    expect(r.code, r.out).toBe(2);
  });

  it("ends with one line, a brace group ending in exit (a save to the file mid-run changes nothing)", () => {
    const lines = readFileSync(SCRIPT, "utf8").trimEnd().split("\n");
    expect(lines[lines.length - 1]).toMatch(/^\{ .*; exit \$\?; \}$/);
  });
});

describe("docs/mobile/phase13/phone-pages.sim.json (P13-2, committed only by --commit-pages)", () => {
  it("is a measurement: every row portrait, its page its frame less its insets", () => {
    expect(existsSync(PAGES_FILE), "C1 commits the measured pages").toBe(true);
    const f = JSON.parse(readFileSync(PAGES_FILE, "utf8")) as {
      schema: number;
      pages: { device: string; runtime: string; orientation: string; frame: { w: number; h: number }; safe: { top: number; left: number; bottom: number; right: number }; inner: { w: number; h: number } }[];
    };
    expect(f.schema).toBe(1);
    expect(f.pages.length).toBeGreaterThan(0);
    expect(f.pages.map((p) => p.device)).toContain("iPhone Air");
    for (const p of f.pages) {
      expect(p.orientation, p.device).toBe("portrait");
      expect(p.inner.w, p.device).toBe(p.frame.w - p.safe.left - p.safe.right);
      expect(p.inner.h, p.device).toBe(p.frame.h - p.safe.top - p.safe.bottom);
      expect(p.inner.h, p.device).toBeGreaterThan(p.inner.w);
    }
  });
});
