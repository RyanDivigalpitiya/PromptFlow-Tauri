// The Project Tracker check's runner rules (scripts/sim-tracker-check.sh's header; the Project Tracker plan's
// step 6.2, on the Phase 13 check's runner): exit 0 only when the body ran to its end (BODY_DONE) and every
// GATING group passed; 1 when a gating group FAILED or did not run, when a group's file says a verdict its own
// steps do not give, or when the body did not run to its end; 2 INCONCLUSIVE — a gating group that could not be
// judged, judged nothing or was left out of a partial run — or a refusal (a rail, a gating file that is
// missing, unreadable, not schema 1 or names no group). FAIL beats INCONCLUSIVE. Run through the script's
// PF_TRACKER_SELFTEST mode, which touches no simulator, app or repo file: the REAL gating-file reader and the
// REAL summary over synthetic group files. Also the gating file itself.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

const SCRIPT = join(__dirname, "..", "..", "scripts", "sim-tracker-check.sh");
const GATING_FILE = join(__dirname, "..", "..", "docs", "project-tracker", "tracker-gating.json");
/** The groups, in run order — the script's ALL_GROUPS. */
const ALL = ["launch", "promote", "pane", "chevrons", "handle", "lane", "label", "present", "compact", "shots"];
/** Each group's file name. */
const KEY: Record<string, string> = Object.fromEntries(ALL.map((n, i) => [n, `${String(i + 1).padStart(2, "0")}-${n}`]));

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

type Status = "ok" | "FAILED" | "INCONCLUSIVE" | "record";
type Group = { verdict: string; steps: Status[] };
/** A synthetic evidence directory: its gating file, its group files and (unless told not to) BODY_DONE. */
function evidence(gating: unknown, groups: Record<string, Group>, bodyDone = true): string {
  const dir = mkdtempSync(join(tmpdir(), "pt-selftest-"));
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
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "/tmp", TMPDIR: tmpdir(), PF_TRACKER_SELFTEST: `summary:${dir}`, ...extra },
    encoding: "utf8",
    timeout: 20_000,
  });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
};
const pass: Group = { verdict: "pass", steps: ["ok", "record", "ok"] };
const fail: Group = { verdict: "FAIL", steps: ["ok", "FAILED", "INCONCLUSIVE"] };
const inc: Group = { verdict: "INCONCLUSIVE", steps: ["ok", "INCONCLUSIVE", "record"] };
const every = (g: Group) => Object.fromEntries(ALL.map((n) => [n, g]));

describe("docs/project-tracker/tracker-gating.json", () => {
  it("is schema 1, names only the script's groups, each once — and gates EVERY group (the step's: each group gating)", () => {
    const g = JSON.parse(readFileSync(GATING_FILE, "utf8")) as { schema: number; gating: string[] };
    expect(g.schema).toBe(1);
    expect(Array.isArray(g.gating)).toBe(true);
    for (const name of g.gating) expect(ALL, name).toContain(name);
    expect(new Set(g.gating).size).toBe(g.gating.length);
    expect([...g.gating].sort()).toEqual([...ALL].sort());
  });

  it("matches the script's own group list and file names, in run order", () => {
    const script = readFileSync(SCRIPT, "utf8");
    expect(script).toContain(`ALL_GROUPS=(${ALL.join(" ")})`);
    expect(script).toContain(`GROUP_KEYS="${ALL.map((n) => KEY[n]).join(" ")}"`);
    expect(script).toContain(`for g in ${ALL.filter((n) => n !== "shots").join(" ")}; do`);
  });
});

describe("scripts/sim-tracker-check.sh's runner (PF_TRACKER_SELFTEST=summary:<dir>)", () => {
  it("all pass → 0", () => {
    const r = run(evidence({ schema: 1, gating: ALL }, every(pass)));
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain("PROJECT TRACKER CHECK PASSED");
  });

  it("one gating FAIL → 1; one gating INCONCLUSIVE → 2; a FAIL beside an INCONCLUSIVE → 1 (FAIL beats INCONCLUSIVE)", () => {
    expect(run(evidence({ schema: 1, gating: ALL }, { ...every(pass), label: fail })).code).toBe(1);
    const r2 = run(evidence({ schema: 1, gating: ALL }, { ...every(pass), lane: inc }));
    expect(r2.code, r2.out).toBe(2);
    expect(r2.out).toContain("PROJECT TRACKER CHECK INCONCLUSIVE");
    expect(run(evidence({ schema: 1, gating: ALL }, { ...every(pass), lane: inc, present: fail })).code).toBe(1);
  });

  it("a gating group with no file → `not run`, 1; a group that does not gate changes nothing", () => {
    const groups = every(pass);
    delete (groups as Record<string, Group>).handle;
    const r = run(evidence({ schema: 1, gating: ["launch", "handle"] }, groups));
    expect(r.code, r.out).toBe(1);
    expect(r.out).toMatch(/handle\s+not run\s+\(gating\)/);
    expect(run(evidence({ schema: 1, gating: ["launch"] }, { ...every(pass), compact: fail })).code).toBe(0);
  });

  it("no BODY_DONE → 1, even with \"gating\": []", () => {
    const r = run(evidence({ schema: 1, gating: [] }, every(pass), false));
    expect(r.code, r.out).toBe(1);
    expect(r.out).toContain("no BODY_DONE");
    expect(run(evidence({ schema: 1, gating: [] }, every(fail))).code).toBe(0);
  });

  it("a file whose verdict disagrees with its steps → that group's FAIL, 1", () => {
    const r = run(evidence({ schema: 1, gating: ALL }, { ...every(pass), promote: { verdict: "pass", steps: ["ok", "FAILED"] } }));
    expect(r.code, r.out).toBe(1);
    expect(r.out).toContain("verdict mismatch");
  });

  it("a gating group with no counted step (records only) → INCONCLUSIVE, 2 — a gate that judged nothing is never green", () => {
    const r = run(evidence({ schema: 1, gating: ALL }, { ...every(pass), chevrons: { verdict: "INCONCLUSIVE", steps: ["record", "record"] } }));
    expect(r.code, r.out).toBe(2);
  });

  it("a group a partial run left out (PF_TRACKER_GROUPS: one INCONCLUSIVE step) → 2: a partial run is never green", () => {
    const r = run(evidence({ schema: 1, gating: ALL }, { ...every(pass), compact: { verdict: "INCONCLUSIVE", steps: ["INCONCLUSIVE"] } }));
    expect(r.code, r.out).toBe(2);
  });

  it("the rails refuse with 2: an ALLOW_REMOTE_SYNC variable, a physical device's id, a gating name that is no group, a gating file not schema 1, unreadable or missing, an unknown PF_TRACKER_GROUPS name", () => {
    const ok = () => evidence({ schema: 1, gating: ALL }, every(pass));
    const a = run(ok(), { PROMPTFLOW_ALLOW_REMOTE_SYNC: "1" });
    expect(a.code, a.out).toBe(2);
    expect(a.out).toContain("ALLOW_REMOTE_SYNC");
    const d = run(ok(), { PF_SIM_UDID: "00008110-000A1B2C3D4E5F60" });
    expect(d.code, d.out).toBe(2);
    expect(d.out).toContain("physical device");
    const r = run(evidence({ schema: 1, gating: ["launch", "rotate"] }, every(pass)));
    expect(r.code, r.out).toBe(2);
    expect(r.out).toContain("names rotate, which is no group");
    expect(run(evidence({ schema: 2, gating: [] }, every(pass))).code).toBe(2);
    expect(run(evidence("{ not json", every(pass))).code).toBe(2);
    const gone = evidence({ schema: 1, gating: [] }, every(pass));
    rmSync(join(gone, "gating.json"));
    expect(run(gone).code).toBe(2);
    const g = run(ok(), { PF_TRACKER_GROUPS: "lane spin" });
    expect(g.code, g.out).toBe(2);
    expect(g.out).toContain("PF_TRACKER_GROUPS names spin");
  });

  it("ends with one line, a brace group ending in exit (a save to the file mid-run changes nothing)", () => {
    const lines = readFileSync(SCRIPT, "utf8").trimEnd().split("\n");
    expect(lines[lines.length - 1]).toMatch(/^\{ .*; exit \$\?; \}$/);
  });
});

describe("scripts/sim-tracker-check.sh's rails, read from its source", () => {
  const script = readFileSync(SCRIPT, "utf8");
  it("never opens Ryan's store, sets no ALLOW_REMOTE_SYNC, pairs nothing, attaches no debugger and never touches the shared device", () => {
    expect(script).not.toMatch(/com\.ryandiv\.promptflow-tauri/);
    expect(script).not.toMatch(/SIMCTL_CHILD_PROMPTFLOW_ALLOW_REMOTE_SYNC/);
    expect(script).not.toMatch(/\b(lldb|debugserver|spindump|dtruss)\b/);
    expect(script).not.toMatch(/devicectl/);
    // Every launch is on the check's throwaway leaf, with the harness on; the demo seed only on the first.
    const launches = script.split("\n").filter((l) => l.includes("xcrun simctl launch"));
    expect(launches.length).toBe(2);
    for (const l of script.split("\n").filter((x) => x.includes("SIMCTL_CHILD_PROMPTFLOW_STORE="))) expect(l).toContain('SIMCTL_CHILD_PROMPTFLOW_STORE="$LEAF"');
    // The shared device is only read: no boot, shutdown, erase, install or delete names it.
    expect(script).not.toMatch(/simctl (boot|shutdown|erase|install|delete|uninstall) "\$SHARED"/);
    expect(script).toMatch(/simctl create "\$DEVNAME"/);
  });

  it("sends no HID key before the present group's Esc, and only Esc and F8 after it", () => {
    // `sk` with a key step: escape (present) and f8 (compact) are the only keys the check types.
    const keys = [...script.matchAll(/\bsk ([a-z0-9+:]+)/g)].map((m) => m[1]).filter((s) => !/^(tap|hold|fdown|fmove|fup|fdrag|freset|nomouse|hwkb|"|\$)/.test(s));
    expect([...new Set(keys)].sort()).toEqual(["escape", "f8"]);
    expect(script.indexOf("sk escape")).toBeGreaterThan(script.indexOf("g_label()"));
    expect(script.indexOf("sk f8")).toBeGreaterThan(script.indexOf("g_present()"));
  });
});
