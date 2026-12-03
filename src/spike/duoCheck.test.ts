// The Phase 15 check's runner rules (scripts/sim-duo-check.sh's header, design-p15 §3 — the Phase 13
// check's runner, unchanged): exit 0 only when the body ran to its end (BODY_DONE) and every GATING
// group passed; 1 when a gating group FAILED or did not run, when a group's file says a verdict its
// own steps do not give, or when the body did not run to its end; 2 INCONCLUSIVE — a gating group that
// could not be judged or judged nothing — or a refusal (a rail, a gating file that is missing,
// unreadable, not schema 1 or names no group). FAIL beats INCONCLUSIVE. Run through the script's
// PF_P15_SELFTEST mode, which touches no simulator, app or repo file: the REAL gating-file reader and
// the REAL summary over synthetic group files (Phase 3's, 12's and 13's pattern). Also the gating file
// itself, the command channel's count the check reads against the Rust list, and step 15.1's Device
// Hub rail in every script that has one.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

const ROOT = join(__dirname, "..", "..");
const SCRIPT = join(ROOT, "scripts", "sim-duo-check.sh");
const GATING_FILE = join(ROOT, "docs", "mobile", "phase15-gating.json");
/** The groups, in run order — the script's ALL_GROUPS (design-p15 §3; 15.2–15.5 add theirs). */
const ALL = ["sdk", "launch", "safe-outer"];
/** Each group's file name (the numbers are names, not the order). */
const KEY: Record<string, string> = {
  sdk: "00-sdk",
  launch: "01-launch",
  "safe-outer": "02-safe-outer",
};

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

type Status = "ok" | "FAILED" | "INCONCLUSIVE" | "record";
type Group = { verdict: string; steps: Status[] };
/** A synthetic evidence directory: its gating file, its group files and (unless told not to) BODY_DONE. */
function evidence(gating: unknown, groups: Record<string, Group>, bodyDone = true): string {
  const dir = mkdtempSync(join(tmpdir(), "p15-selftest-"));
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
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "/tmp", TMPDIR: tmpdir(), PF_P15_SELFTEST: `summary:${dir}`, ...extra },
    encoding: "utf8",
    timeout: 20_000,
  });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
};
const pass: Group = { verdict: "pass", steps: ["ok", "record", "ok"] };
const fail: Group = { verdict: "FAIL", steps: ["ok", "FAILED", "INCONCLUSIVE"] };
const inc: Group = { verdict: "INCONCLUSIVE", steps: ["ok", "INCONCLUSIVE", "record"] };

describe("docs/mobile/phase15-gating.json", () => {
  it("is schema 1 and names only the script's groups, each once — the script's two lists in step", () => {
    const g = JSON.parse(readFileSync(GATING_FILE, "utf8")) as { schema: number; gating: string[] };
    expect(g.schema).toBe(1);
    expect(Array.isArray(g.gating)).toBe(true);
    for (const name of g.gating) expect(ALL, name).toContain(name);
    expect(new Set(g.gating).size).toBe(g.gating.length);
    const script = readFileSync(SCRIPT, "utf8");
    expect(script).toContain(`ALL_GROUPS=(${ALL.join(" ")})`);
    expect(script).toContain(`GROUP_KEYS="${ALL.map((n) => KEY[n]).join(" ")}"`);
  });

  it("gates step 15.1's groups from 15.1 on — sdk (the iOS 27.1+ SDK), launch (the scene lifecycle, no crash) and safe-outer (the page clear of the outer display's status column)", () => {
    const g = JSON.parse(readFileSync(GATING_FILE, "utf8")) as { gating: string[] };
    for (const name of ["sdk", "launch", "safe-outer"]) expect(g.gating, name).toContain(name);
  });
});

describe("scripts/sim-duo-check.sh's runner (PF_P15_SELFTEST=summary:<dir>, the Phase 13 check's ten cases)", () => {
  const every = (g: Group) => Object.fromEntries(ALL.map((n) => [n, g]));

  it("all pass → 0", () => {
    const r = run(evidence({ schema: 1, gating: ALL }, every(pass)));
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain("PHASE 15 CHECK PASSED");
  });

  it("one gating FAIL → 1; one gating INCONCLUSIVE → 2; a FAIL beside an INCONCLUSIVE → 1 (FAIL beats INCONCLUSIVE)", () => {
    expect(run(evidence({ schema: 1, gating: ALL }, { ...every(pass), "safe-outer": fail })).code).toBe(1);
    const r2 = run(evidence({ schema: 1, gating: ALL }, { ...every(pass), launch: inc }));
    expect(r2.code, r2.out).toBe(2);
    expect(r2.out).toContain("PHASE 15 CHECK INCONCLUSIVE");
    expect(run(evidence({ schema: 1, gating: ALL }, { ...every(pass), launch: inc, sdk: fail })).code).toBe(1);
  });

  it("a gating group with no file → `not run`, 1; a group that does not gate changes nothing", () => {
    const groups = every(pass);
    delete (groups as Record<string, Group>)["safe-outer"];
    const r = run(evidence({ schema: 1, gating: ["sdk", "safe-outer"] }, groups));
    expect(r.code, r.out).toBe(1);
    expect(r.out).toMatch(/safe-outer\s+not run\s+\(gating\)/);
    expect(run(evidence({ schema: 1, gating: ["sdk"] }, { ...every(pass), launch: fail })).code).toBe(0);
  });

  it("no BODY_DONE → 1, even with \"gating\": []", () => {
    const r = run(evidence({ schema: 1, gating: [] }, every(pass), false));
    expect(r.code, r.out).toBe(1);
    expect(r.out).toContain("no BODY_DONE");
    expect(run(evidence({ schema: 1, gating: [] }, every(fail))).code).toBe(0);
  });

  it("an unknown gating name → a refusal, 2 — and so is any other rail (PF_SIM_UDID set; a gating file not schema 1, unreadable or missing)", () => {
    const r = run(evidence({ schema: 1, gating: ["sdk", "hinge"] }, every(pass)));
    expect(r.code, r.out).toBe(2);
    expect(r.out).toContain("names hinge, which is no group");
    const u = run(evidence({ schema: 1, gating: ALL }, every(pass)), { PF_SIM_UDID: "C72CD914-769D-4F06-AB1F-7036BFEBE1C6" });
    expect(u.code, u.out).toBe(2);
    expect(u.out).toContain("PF_SIM_UDID is set");
    expect(run(evidence({ schema: 2, gating: [] }, every(pass))).code).toBe(2);
    expect(run(evidence("{ not json", every(pass))).code).toBe(2);
    const gone = evidence({ schema: 1, gating: [] }, every(pass));
    rmSync(join(gone, "gating.json"));
    expect(run(gone).code).toBe(2);
  });

  it("a file whose verdict disagrees with its steps → that group's FAIL, 1", () => {
    const r = run(evidence({ schema: 1, gating: ALL }, { ...every(pass), launch: { verdict: "pass", steps: ["ok", "FAILED"] } }));
    expect(r.code, r.out).toBe(1);
    expect(r.out).toContain("verdict mismatch");
  });

  it("a gating group with no counted step (records only) → INCONCLUSIVE, 2 — a gate that judged nothing is never green", () => {
    const r = run(evidence({ schema: 1, gating: ALL }, { ...every(pass), sdk: { verdict: "INCONCLUSIVE", steps: ["record", "record"] } }));
    expect(r.code, r.out).toBe(2);
  });

  it("ends with one line, a brace group ending in exit (a save to the file mid-run changes nothing)", () => {
    const lines = readFileSync(SCRIPT, "utf8").trimEnd().split("\n");
    expect(lines[lines.length - 1]).toMatch(/^\{ .*; exit \$\?; \}$/);
  });
});

describe("the Duo check's literals", () => {
  it("reads the command channel's count the Rust list pins (keyboard_model.rs), so a step that adds a command cannot leave it behind", () => {
    const rust = readFileSync(join(ROOT, "src-tauri", "src", "keyboard_model.rs"), "utf8");
    const pinned = /assert_eq!\(SPIKE_NOTIFY\.len\(\), (\d+),/.exec(rust)?.[1];
    expect(pinned, "keyboard_model.rs pins SPIKE_NOTIFY's length").toBeDefined();
    expect(readFileSync(SCRIPT, "utf8")).toMatch(new RegExp(`^NOTIFY_COUNT=${pinned}$`, "m"));
  });

  it("never takes another workspace's device or the spike's: each is on its never-touch list", () => {
    const list = /^NEVER_TOUCH="([^"]*)"$/m.exec(readFileSync(SCRIPT, "utf8"))?.[1].split(" ") ?? [];
    // SPARC Fleet QA Duo, the plain iPhone Duo, SPARC Fleet QA 27, SPARC DS QA Duo, PF P15 Duo spike.
    for (const u of ["38B41761-9A75-426C-89A4-F1BE55485D75", "23B49885-DB5B-42AD-9B17-F732DE40DB77", "4541E768-0889-420B-8C30-AEF34239D434", "068A129C-A994-4F89-AE3C-E35F920BDFD3", "C72CD914-769D-4F06-AB1F-7036BFEBE1C6"]) {
      expect(list, u).toContain(u);
    }
  });
});

describe("the Device Hub rail (step 15.1)", () => {
  // Xcode 27's Device Hub runs as DeviceHub.app/Contents/MacOS/DevicesTrampoline (and DeviceHub): no
  // process is ever named "Device Hub", so `pgrep -x "Device Hub"` could never refuse anything.
  const scripts = readdirSync(join(ROOT, "scripts")).filter((f) => f.endsWith(".sh"));

  it("no script asks pgrep for a process named \"Device Hub\"", () => {
    for (const f of scripts) expect(readFileSync(join(ROOT, "scripts", f), "utf8"), f).not.toMatch(/pgrep -x ["']?Device Hub/);
  });

  it("every script that refuses Device Hub matches its executables' path", () => {
    const withRail = scripts.filter((f) => /Device Hub is running/.test(readFileSync(join(ROOT, "scripts", f), "utf8")));
    expect(withRail.sort()).toEqual(["sim-duo-check.sh", "sim-phone-check.sh", "sim-sync-check.sh"]);
    for (const f of withRail) expect(readFileSync(join(ROOT, "scripts", f), "utf8"), f).toContain(`pgrep -f '/DeviceHub\\.app/Contents/MacOS/'`);
  });
});
