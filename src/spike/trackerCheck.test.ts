// The Project Tracker check's runner rules (scripts/sim-tracker-check.sh's header; the Project Tracker plan's
// step 6.2, on the Phase 13 check's runner): exit 0 only when the body ran to its end (BODY_DONE) and every
// GATING group passed; 1 when a gating group FAILED or did not run, when a group's file says a verdict its own
// steps do not give, or when the body did not run to its end; 2 INCONCLUSIVE — a gating group that could not be
// judged, judged nothing or was left out of a partial run — or a refusal (a rail, a gating file that is
// missing, unreadable, not schema 1 or names no group). FAIL beats INCONCLUSIVE. Run through the script's
// PF_TRACKER_SELFTEST mode, which touches no simulator, app or repo file: the REAL gating-file reader and the
// REAL summary over synthetic group files. Also the gating file itself. Since step 6.3 the same script has a
// PHONE MODE (PF_TRACKER_PHONE=1: the iPhone gets nothing new and carries a role through its own structural
// edit, three groups of its own and docs/project-tracker/tracker-phone-gating.json) on the same runner.
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { DEFAULT_TRACKER_VIEW } from "../lib/trackerView";

const SCRIPT = join(__dirname, "..", "..", "scripts", "sim-tracker-check.sh");
/** The committed iPad shots: real PNGs for the `shots` group's self-test to shrink. */
const SHOTS_DIR = join(__dirname, "..", "..", "docs", "project-tracker", "ipad");
const README = join(__dirname, "..", "..", "docs", "project-tracker", "README.md");
const GATING_FILE = join(__dirname, "..", "..", "docs", "project-tracker", "tracker-gating.json");
const PHONE_GATING_FILE = join(__dirname, "..", "..", "docs", "project-tracker", "tracker-phone-gating.json");
/** The groups, in run order — the script's ALL_GROUPS. */
const ALL = ["launch", "promote", "pane", "chevrons", "handle", "lane", "label", "present", "compact", "shots"];
/** The phone mode's groups, in run order — the script's PHONE_GROUPS (step 6.3). */
const PHONE = ["phone-launch", "phone-hidden", "phone-sync"];
/** Each group's file name (the two modes' names never collide). */
const keyOf = (list: string[]) => Object.fromEntries(list.map((n, i) => [n, `${String(i + 1).padStart(2, "0")}-${n}`]));
const KEY: Record<string, string> = { ...keyOf(ALL), ...keyOf(PHONE) };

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
const everyPhone = (g: Group) => Object.fromEntries(PHONE.map((n) => [n, g]));
/** The `shots` group's self-test (the Phase 6 review's F2): the REAL g_shots over <dir>'s group files and
 * shots, then the summary. */
const runShots = (dir: string) => run(dir, { PF_TRACKER_SELFTEST: `shots:${dir}` });
/** Each saved shot and the group that stages it (the script's SAVED_SHOTS and shot_group). */
const SHOT_OF: Record<string, string> = {
  "01-chips": "promote",
  "02-pane-large-text": "pane",
  "03-chevrons": "chevrons",
  "04-handle-drag": "handle",
  "05-lane-scrolled": "lane",
  "06-label-keyboard": "label",
  "07-presentation": "present",
  "08-dock-open": "present",
  "09-marker-moved": "present",
  "10-compact": "compact",
};
/** Copy the committed shots into an evidence directory, leaving out `missing`. */
function withShots(dir: string, missing: string[]): string {
  for (const f of readdirSync(SHOTS_DIR).filter((n) => /^\d\d-.*\.png$/.test(n))) {
    if (!missing.includes(f.replace(/\.png$/, ""))) copyFileSync(join(SHOTS_DIR, f), join(dir, f));
  }
  return dir;
}
/** The phone mode's self-test: PF_TRACKER_PHONE=1 beside the summary. */
const runPhone = (dir: string, extra: Record<string, string> = {}) => run(dir, { PF_TRACKER_PHONE: "1", ...extra });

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

  it("isolates against the app's own default tracker view: a field added to it and not here leaves every group after launch INCONCLUSIVE", () => {
    const m = readFileSync(SCRIPT, "utf8").match(/^DEFAULT_VIEW='(.*)'$/m);
    expect(m && JSON.parse(m[1])).toEqual(DEFAULT_TRACKER_VIEW);
  });
});

describe("docs/project-tracker/tracker-phone-gating.json (the phone mode, step 6.3)", () => {
  it("is schema 1, names only the phone mode's groups, each once — and gates every one of them", () => {
    const g = JSON.parse(readFileSync(PHONE_GATING_FILE, "utf8")) as { schema: number; gating: string[] };
    expect(g.schema).toBe(1);
    for (const name of g.gating) expect(PHONE, name).toContain(name);
    expect(new Set(g.gating).size).toBe(g.gating.length);
    expect([...g.gating].sort()).toEqual([...PHONE].sort());
  });

  it("matches the script's phone group list, file names and run order, and the mode's own gating file", () => {
    const script = readFileSync(SCRIPT, "utf8");
    expect(script).toContain(`PHONE_GROUPS=(${PHONE.join(" ")})`);
    expect(script).toContain(`PHONE_GROUP_KEYS="${PHONE.map((n) => KEY[n]).join(" ")}"`);
    expect(script).toContain(`for g in ${PHONE.join(" ")}; do`);
    expect(script).toContain('GATING_FILE="$REPO/docs/project-tracker/tracker-phone-gating.json"');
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

describe("scripts/sim-tracker-check.sh's shots group (PF_TRACKER_SELFTEST=shots:<dir>; the Phase 6 review's F2)", () => {
  // Every group but shots, the group file the run would have written before it.
  const before = (g: Group) => Object.fromEntries(ALL.filter((n) => n !== "shots").map((n) => [n, g]));

  it("names every saved shot's group as the script does", () => {
    const script = readFileSync(SCRIPT, "utf8");
    expect(script).toContain(`SAVED_SHOTS="${Object.keys(SHOT_OF).join(" ")}"`);
    expect(readdirSync(SHOTS_DIR).filter((n) => n.endsWith(".png")).sort()).toEqual(Object.keys(SHOT_OF).map((s) => `${s}.png`));
  });

  it("every shot there and every group passed → shots pass, 0", () => {
    const r = runShots(withShots(evidence({ schema: 1, gating: ALL }, before(pass)), []));
    expect(r.code, r.out).toBe(0);
    expect(r.out).toMatch(/shots\s+pass\s+\(gating\)/);
  });

  it("a shot missing because its group went INCONCLUSIVE (a harness tap miss) → shots INCONCLUSIVE \"not reached\", the run 2 — never a FAIL", () => {
    const r = runShots(withShots(evidence({ schema: 1, gating: ALL }, { ...before(pass), label: inc }), ["06-label-keyboard"]));
    expect(r.code, r.out).toBe(2);
    expect(r.out).toContain("not reached: shot 06-label-keyboard (its group label did not pass: INCONCLUSIVE)");
    expect(r.out).toMatch(/shots\s+INCONCLUSIVE\s+\(gating\)/);
    expect(r.out).not.toContain("missing shot");
  });

  it("a shot missing because its group FAILED, or never wrote a file → shots INCONCLUSIVE (that group's own verdict speaks for it)", () => {
    const failed = runShots(withShots(evidence({ schema: 1, gating: ALL }, { ...before(pass), present: fail }), ["07-presentation", "08-dock-open", "09-marker-moved"]));
    expect(failed.code, failed.out).toBe(1);
    expect(failed.out).toMatch(/shots\s+INCONCLUSIVE\s+\(gating\)/);
    expect(failed.out).toContain("not reached: shot 09-marker-moved (its group present did not pass: FAIL)");
    const groups = before(pass);
    delete (groups as Record<string, Group>).compact;
    const none = runShots(withShots(evidence({ schema: 1, gating: ALL }, groups), ["10-compact"]));
    expect(none.out).toContain("not reached: shot 10-compact (its group compact did not pass: no file)");
    expect(none.out).toMatch(/shots\s+INCONCLUSIVE\s+\(gating\)/);
  }, 20_000);

  it("a shot missing although its group PASSED → shots FAIL, 1: that group's evidence lost", () => {
    const r = runShots(withShots(evidence({ schema: 1, gating: ALL }, before(pass)), ["05-lane-scrolled"]));
    expect(r.code, r.out).toBe(1);
    expect(r.out).toContain("missing shot 05-lane-scrolled (its group lane passed, so it should have staged it)");
    expect(r.out).toMatch(/shots\s+FAIL\s+\(gating\)/);
  });

  it("the phone mode has no shots group: shots: beside PF_TRACKER_PHONE=1 is a refusal, 2", () => {
    const r = run(evidence({ schema: 1, gating: PHONE }, everyPhone(pass)), { PF_TRACKER_PHONE: "1" });
    expect(r.code).toBe(0);
    const dir = evidence({ schema: 1, gating: PHONE }, everyPhone(pass));
    const s = run(dir, { PF_TRACKER_PHONE: "1", PF_TRACKER_SELFTEST: `shots:${dir}` });
    expect(s.code, s.out).toBe(2);
    expect(s.out).toContain("the phone mode has no shots group");
  });
});

describe("scripts/sim-tracker-check.sh's lane reading (PF_TRACKER_SELFTEST=lane:<dir>; the Phase 6 review's F1)", () => {
  /** A synthetic spike log: the records, one per line, in the order the page flushed them. */
  function laneLog(records: Record<string, unknown>[]): string {
    const dir = evidence({ schema: 1, gating: ALL }, {});
    writeFileSync(join(dir, "spike.jsonl"), records.map((r) => JSON.stringify({ s: "S1", ...r })).join("\n") + "\n");
    writeFileSync(join(dir, "project"), "P");
    return dir;
  }
  const read = (dir: string) => {
    const r = run(dir, { PF_TRACKER_SELFTEST: `lane:${dir}` });
    expect(r.code, r.out).toBe(0);
    const line = r.out.split("\n").find((l) => l.startsWith("{"));
    return JSON.parse(line ?? "null") as { down: number; lift: number | null; pre: { t: number; left: number } | null; post: { t: number; left: number } | null; nPre: number; nPost: number };
  };
  const lane = (t: number, left: number, extra: Record<string, unknown> = {}) => ({ t, type: "xscroll", left, lane: true, project: "P", ...extra });

  it("reads the lane's last sideways sample BEFORE the lift — never one of the fling after it", () => {
    const r = read(
      laneLog([
        lane(-50, 40), // before the finger: not this swipe's
        { t: 0, type: "pointerdown", pointerType: "touch" },
        lane(100, 50),
        { t: 120, type: "pointercancel" },
        lane(300, 200),
        lane(620, 281),
        // A dump the page could only answer after the lift, and the fling the lift let go.
        { t: 1400, type: "cmd", cmd: "dump" },
        { t: 2305, type: "touchend-done", at: 2300, touches: 0 },
        lane(2320, 300),
        lane(2450, 343),
        { t: 2460, type: "dom" },
      ]),
    );
    expect(r).toEqual({ down: 0, lift: 2300, pre: { t: 620, left: 281 }, post: { t: 2450, left: 343 }, nPre: 3, nPost: 2 });
  });

  it("orders by the page's own stamps: a sample flushed after the lift's record but stamped before its dispatch is the finger's; one stamped after it is the lift's", () => {
    const r = read(laneLog([{ t: 0, type: "pointerdown", pointerType: "touch" }, lane(500, 270), { t: 905, type: "touchend-done", at: 900 }, lane(899, 280), lane(902, 290)]));
    expect(r.pre).toEqual({ t: 899, left: 280 });
    expect(r.post).toEqual({ t: 902, left: 290 });
    expect(r.lift).toBe(900);
  });

  it("only this lane, only this session: another project's lane, a sideways scroll that is no lane and another launch's records are not read", () => {
    const r = read(
      laneLog([
        { t: 0, type: "pointerdown", pointerType: "touch" },
        lane(100, 120, { project: "Q" }),
        lane(150, 130, { lane: false }),
        lane(200, 140, { s: "S0" }),
        { t: 500, type: "touchend-done", at: 498 },
      ]),
    );
    expect(r).toEqual({ down: 0, lift: 498, pre: null, post: null, nPre: 0, nPost: 0 });
  });

  it("a lift the page never saw → lift null (the group's INCONCLUSIVE); a record with no `at` falls back to its own stamp; no finger → nothing", () => {
    expect(read(laneLog([{ t: 0, type: "pointerdown", pointerType: "touch" }, lane(100, 120)])).lift).toBeNull();
    const old = read(laneLog([{ t: 0, type: "pointerdown", pointerType: "touch" }, lane(100, 120), { t: 400, type: "touchend-done" }, lane(450, 150)]));
    expect(old.lift).toBe(400);
    expect(old.pre).toEqual({ t: 100, left: 120 });
    expect(read(laneLog([lane(100, 120)]))).toEqual({ down: null, lift: null, pre: null, post: null, nPre: 0, nPost: 0 });
  });
});

describe("scripts/sim-tracker-check.sh's phone mode (PF_TRACKER_PHONE=1 beside PF_TRACKER_SELFTEST)", () => {
  it("all pass → 0, said as the phone check", () => {
    const r = runPhone(evidence({ schema: 1, gating: PHONE }, everyPhone(pass)));
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain("PROJECT TRACKER PHONE CHECK PASSED");
    expect(r.out).toMatch(/phone-sync\s+pass\s+\(gating\)/);
  });

  it("phone-sync FAIL → 1; phone-hidden INCONCLUSIVE → 2; both → 1; a missing gating group → `not run`, 1; no BODY_DONE → 1", () => {
    expect(runPhone(evidence({ schema: 1, gating: PHONE }, { ...everyPhone(pass), "phone-sync": fail })).code).toBe(1);
    const r2 = runPhone(evidence({ schema: 1, gating: PHONE }, { ...everyPhone(pass), "phone-hidden": inc }));
    expect(r2.code, r2.out).toBe(2);
    expect(r2.out).toContain("PROJECT TRACKER PHONE CHECK INCONCLUSIVE");
    expect(runPhone(evidence({ schema: 1, gating: PHONE }, { ...everyPhone(pass), "phone-hidden": inc, "phone-sync": fail })).code).toBe(1);
    const groups = everyPhone(pass);
    delete (groups as Record<string, Group>)["phone-sync"];
    const r3 = runPhone(evidence({ schema: 1, gating: PHONE }, groups));
    expect(r3.code, r3.out).toBe(1);
    expect(r3.out).toMatch(/phone-sync\s+not run\s+\(gating\)/);
    expect(runPhone(evidence({ schema: 1, gating: PHONE }, everyPhone(pass), false)).code).toBe(1);
  });

  it("refuses with 2: an iPad group in the phone gating file (and a phone group in the iPad's), PF_TRACKER_PHONE not 1, PF_SIM_UDID beside it, --save-shots, an iPad group in PF_TRACKER_GROUPS", () => {
    const ipadName = runPhone(evidence({ schema: 1, gating: ["phone-launch", "launch"] }, everyPhone(pass)));
    expect(ipadName.code, ipadName.out).toBe(2);
    expect(ipadName.out).toContain("names launch, which is no group");
    const phoneName = run(evidence({ schema: 1, gating: ["launch", "phone-sync"] }, every(pass)));
    expect(phoneName.code, phoneName.out).toBe(2);
    expect(phoneName.out).toContain("names phone-sync, which is no group");
    const ok = () => evidence({ schema: 1, gating: PHONE }, everyPhone(pass));
    expect(run(ok(), { PF_TRACKER_PHONE: "yes" }).code).toBe(2);
    const udid = runPhone(ok(), { PF_SIM_UDID: "90246A0F-7BF0-4713-A9A5-B542E2FFD926" });
    expect(udid.code, udid.out).toBe(2);
    expect(udid.out).toContain("creates its own device");
    const shots = spawnSync("/bin/bash", [SCRIPT, "--save-shots"], {
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "/tmp", TMPDIR: tmpdir(), PF_TRACKER_SELFTEST: `summary:${ok()}`, PF_TRACKER_PHONE: "1" },
      encoding: "utf8",
      timeout: 20_000,
    });
    expect(shots.status, `${shots.stdout}${shots.stderr}`).toBe(2);
    expect(`${shots.stdout}${shots.stderr}`).toContain("saves no shots");
    const g = runPhone(ok(), { PF_TRACKER_GROUPS: "phone-hidden lane" });
    expect(g.code, g.out).toBe(2);
    expect(g.out).toContain("PF_TRACKER_GROUPS names lane");
  });
});

describe("scripts/sim-tracker-check.sh's rails, read from its source", () => {
  const script = readFileSync(SCRIPT, "utf8");
  // The phone mode (step 6.3) is its own section of the file; the iPad mode is everything outside it.
  const phoneAt = script.indexOf("# ---- the phone mode (PF_TRACKER_PHONE=1");
  const runnerAt = script.indexOf("# ---- the runner ---");
  const phoneSection = script.slice(phoneAt, runnerAt);
  const ipadPart = script.slice(0, phoneAt) + script.slice(runnerAt);

  it("never opens Ryan's store, sets no ALLOW_REMOTE_SYNC, attaches no debugger and never touches the shared device", () => {
    expect(phoneAt).toBeGreaterThan(0);
    expect(runnerAt).toBeGreaterThan(phoneAt);
    expect(script).not.toMatch(/com\.ryandiv\.promptflow-tauri/);
    expect(script).not.toMatch(/SIMCTL_CHILD_PROMPTFLOW_ALLOW_REMOTE_SYNC/);
    expect(script).not.toMatch(/\b(lldb|debugserver|spindump|dtruss)\b/);
    expect(script).not.toMatch(/devicectl/);
    // Every launch is on one of the check's throwaway leaves, with the harness on; the demo seed only on
    // the first launch of each mode, at $LEAF. (Step 6.3 changed this pin, which counted the iPad mode's
    // two launches: the phone mode adds its own on the demo leaf and three on the paired leaf $PLEAF —
    // the pairing launch and the keychain clean-up's two, below — four more in all.)
    const launches = script.split("\n").filter((l) => l.includes("xcrun simctl launch"));
    expect(launches.length).toBe(6);
    expect(ipadPart.split("\n").filter((l) => l.includes("xcrun simctl launch")).length).toBe(2);
    for (const l of script.split("\n").filter((x) => x.includes("SIMCTL_CHILD_PROMPTFLOW_STORE="))) expect(l).toMatch(/SIMCTL_CHILD_PROMPTFLOW_STORE="\$(LEAF|PLEAF)"/);
    const seeded = script.split("\n").filter((x) => x.includes("SIMCTL_CHILD_PROMPTFLOW_DEMO_SEED=1"));
    expect(seeded.length).toBe(2);
    for (const l of seeded) expect(l).toContain('SIMCTL_CHILD_PROMPTFLOW_STORE="$LEAF"');
    // The shared device is only read: no boot, shutdown, erase, install or delete names it.
    expect(script).not.toMatch(/simctl (boot|shutdown|erase|install|delete|uninstall) "\$SHARED"/);
    expect(script).toMatch(/simctl create "\$DEVNAME"/);
  });

  it("the iPad mode pairs nothing; the phone mode pairs only its own leaf with a loopback playground, on sim-sync-check.sh's rails", () => {
    // Nothing of the pairing outside the phone section (the trap's clean-up and the playground's place
    // excepted, both keyed on the phone mode).
    for (const needle of ["pair-code", "simctl pbcopy", "simctl pbpaste", "sk cmd+v", 'a role "$', "a seed >", '"$PG" up']) {
      expect(ipadPart, needle).not.toContain(needle);
      expect(phoneSection, needle).toContain(needle);
    }
    expect(script).toContain('export PF_PLAYGROUND_DIR="$BASE/playground"');
    // A launch on the paired leaf is judged a debug build that reaches no remote hub before anything is pasted.
    expect(phoneSection).toContain("launch identity=ns:[0-9a-f]+ poll=15 remote=0");
    expect(phoneSection.indexOf("remote=0")).toBeLessThan(phoneSection.indexOf("pbcopy"));
    // Simulator.app refused again before every write or read of the simulator's pasteboard.
    for (const op of ["pbcopy", "pbpaste"]) {
      const lines = phoneSection.split("\n");
      lines.forEach((l, i) => {
        if (l.includes(`xcrun simctl ${op}`)) expect(lines[i - 1], `${op} at line ${i}`).toContain("no_simulator_app");
      });
    }
    // The code is never printed: only its length.
    expect(phoneSection).not.toMatch(/(say|echo|record|note|step)[^\n]*\$CODE\b/);
    // The clean-up, on a failure too: the app's own keychain clean-up before the uninstall, then the hub stopped.
    const trap = script.slice(script.indexOf("cleanup() {"), script.indexOf("trap cleanup EXIT"));
    expect(trap).toContain("(forget_keychain lenient)");
    expect(trap.indexOf("forget_keychain lenient")).toBeLessThan(trap.indexOf("simctl uninstall"));
    expect(trap).toContain('"$PG" down');
  });

  it("the lane group judges the page's own reading from while the finger was down, never a clock-timed dump (the Phase 6 review's F1)", () => {
    const lane = script.slice(script.indexOf("g_lane() {"), script.indexOf("\n}\n", script.indexOf("g_lane() {")));
    // No dump while the finger is down: the first dump of the group after its isolation comes after the lift.
    const afterIsolate = lane.slice(lane.indexOf("need_project"));
    expect(afterIsolate.indexOf("fingers_wait")).toBeGreaterThan(0);
    expect(afterIsolate.indexOf("dump")).toBeGreaterThan(afterIsolate.indexOf("fingers_wait"));
    expect(lane).not.toContain("mid-swipe");
    // The finger ends on a slow tail (the last SWIPE_TAIL pt over 400 ms, so UIKit lets go with no fling), and the clause reads lane-swipe's `pre`.
    expect(script).toContain("SWIPE_TAIL=4");
    expect(lane).toMatch(/"fmove:\$\(R "\$xt" "\$y"\),500" "fmove:\$\(R "\$x1" "\$y"\),400" fup/);
    expect(lane).toContain('python3 "$H" lane-swipe "$(jl)" "$n" "$ROOT"');
    expect(lane).toContain("while the finger was still down the lane followed it");
  });

  it("the compact group judges each regular width as the hook's real resize to it, and 699 only after 760 and 700 (the Phase 6 review's P6-COMPACT-700-UNJUDGED)", () => {
    const compact = script.slice(script.indexOf("g_compact() {"), script.indexOf("\n}\n", script.indexOf("g_compact() {")));
    const regular = compact.slice(compact.indexOf("760|700)"), compact.indexOf("699)"));
    expect(regular).toContain(".w == \\$a and .resized and .error == null' '$BASE/viewport.json'");
    expect(regular).toContain(".tracker.inner.w == \\$a and .tracker.widthClass == \\\"regular\\\"");
    const compactStep = compact.slice(compact.indexOf("699)"));
    expect(compactStep).toContain('*760*) ;; *) inconclusive "the F8 hook reached 699 without stepping to 760 first');
    expect(compactStep).toContain('*700*) ;; *) inconclusive "the F8 hook reached 699 without stepping to 700 first');
    expect(compactStep.indexOf("inconclusive")).toBeLessThan(compactStep.indexOf("shot 10-compact"));
  });

  it("the README's privacy sentence names exactly the files phone-sync's sweep reads, never \"any kept file\" (the Phase 6 review's F4)", () => {
    const names: Record<string, string> = {
      '"$BASE/spike-now.jsonl"': "spike.jsonl",
      '"$LOG"': "app-log.txt",
      '"$EV/app-log-all.txt"': "app-log-all.txt",
      '"$SYNCLOG"': "app-log-sync.txt",
      '"$BASE/transcript.log"': "transcript.log",
      '"$EV/evidence.txt"': "evidence.txt",
      '"$EV/judgement.txt"': "judgement.txt",
    };
    expect(script).toContain('LOG="$EV/app-log.txt"');
    expect(script).toContain('SYNCLOG="$EV/app-log-sync.txt"');
    const loop = phoneSection.split("\n").find((l) => l.includes('for f in "$BASE/spike-now.jsonl"'));
    expect(loop).toBeDefined();
    const swept = loop!.trim().replace(/^for f in /, "").replace(/; do$/, "").split(" ");
    expect([...swept].sort()).toEqual(Object.keys(names).sort());
    const readme = readFileSync(README, "utf8");
    expect(readme).not.toContain("in any kept file");
    const para = readme.split("\n").find((l) => l.startsWith("**`phone-sync` (Part B)"));
    expect(para).toBeDefined();
    const sentence = para!.slice(para!.indexOf("A privacy sweep"), para!.indexOf("Last, the app's own launch clean-up"));
    expect(sentence).toContain("the seven files it reads");
    for (const n of Object.values(names)) expect(sentence, n).toContain(`\`${n}\``);
  });

  it("sends no HID key before the present group's Esc, and only Esc and F8 after it; the phone mode only ⌘V, in phone-sync", () => {
    // `sk` with a key step: escape (present) and f8 (compact) are the only keys the iPad mode types, and
    // (step 6.3, which added it here) cmd+v — the phone mode's paste of the pairing code — its only one: sent
    // once, and once more only when the first brought no paste (it switched the device out of soft mode).
    const keysOf = (text: string) => [...text.matchAll(/\bsk ([a-z0-9+:]+)/g)].map((m) => m[1]).filter((s) => !/^(tap|hold|fdown|fmove|fup|fdrag|freset|nomouse|hwkb|"|\$)/.test(s));
    expect([...new Set(keysOf(ipadPart))].sort()).toEqual(["escape", "f8"]);
    expect(keysOf(phoneSection)).toEqual(["cmd+v", "cmd+v"]);
    expect(phoneSection).toContain("first-since '$(jl)' '$n' clipboard event paste\"; then");
    expect(script.indexOf("sk escape")).toBeGreaterThan(script.indexOf("g_label()"));
    expect(script.indexOf("sk f8")).toBeGreaterThan(script.indexOf("g_present()"));
    expect(script.indexOf("sk cmd+v")).toBeGreaterThan(script.indexOf("g_phone_sync()"));
  });
});
