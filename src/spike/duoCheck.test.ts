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
const ALL = ["sdk", "launch", "safe-outer", "open-wide", "turned-tall", "close-layout", "keep-state", "keyboard-inner"];
/** Each group's file name (the numbers are names, not the order). */
const KEY: Record<string, string> = {
  sdk: "00-sdk",
  launch: "01-launch",
  "safe-outer": "02-safe-outer",
  "open-wide": "03-open-wide",
  "turned-tall": "04-turned-tall",
  "close-layout": "05-close-layout",
  "keep-state": "06-keep-state",
  "keyboard-inner": "07-keyboard-inner",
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

  it("gates step 15.2's groups from 15.2 on — open-wide (the in-grid sidebar, the iPad's sheets), turned-tall (the drawer, centred sheets) and close-layout (back to the drawer, full-screen sheets, everything inside [0, innerWidth] on the outer display)", () => {
    const g = JSON.parse(readFileSync(GATING_FILE, "utf8")) as { gating: string[] };
    for (const name of ["open-wide", "turned-tall", "close-layout"]) expect(g.gating, name).toContain(name);
  });

  it("gates step 15.3's groups from 15.3 on — keep-state (an edit on a new empty row, the outline's place, the drawer and a sheet across a close and an open) and keyboard-inner (the inner display's keyboard wide and tall, and the turn between them)", () => {
    const g = JSON.parse(readFileSync(GATING_FILE, "utf8")) as { gating: string[] };
    for (const name of ["keep-state", "keyboard-inner"]) expect(g.gating, name).toContain(name);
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

describe("step 15.2's groups in the script (design-p15 §3)", () => {
  const script = readFileSync(SCRIPT, "utf8");
  const fn = (name: string) => {
    const m = new RegExp(`^g_${name.replace(/-/g, "_")}\\(\\) \\{\\n([\\s\\S]*?)^\\}$`, "m").exec(script);
    return m?.[1] ?? "";
  };

  it("each runs on the device, in order, after safe-outer", () => {
    expect(script).toMatch(/^  run_device launch safe-outer open-wide turned-tall close-layout keep-state keyboard-inner$/m);
    for (const g of ["open-wide", "turned-tall", "close-layout"]) expect(fn(g).length, g).toBeGreaterThan(200);
  });

  it("each sets its pose first, then isolates, then calibrates its taps on the display that pose lit", () => {
    const want: [string, string, string][] = [
      ["open-wide", "pose open,portrait\n", "calibrate_on inner"],
      ["turned-tall", "pose open,landscapeLeft\n", "calibrate_on inner"],
      ["close-layout", "pose open,portrait\n", "calibrate_on inner"],
    ];
    for (const [g, pose, cal] of want) {
      const body = fn(g);
      expect(body.indexOf(pose), g).toBeGreaterThanOrEqual(0);
      expect(body.indexOf("isolate"), g).toBeGreaterThan(body.indexOf(pose));
      expect(body.indexOf(cal), g).toBeGreaterThan(body.indexOf("isolate"));
    }
  });

  it("close-layout stages the open sidebar and closes the phone with NO unstage and no calibration between (unstage scrolls the outline to its top), then calibrates on the outer display", () => {
    const body = fn("close-layout");
    const staged = body.indexOf('tap_rect "$(button "Focus pane")"');
    const closed = body.indexOf("pose closed");
    expect(staged).toBeGreaterThan(0);
    expect(closed).toBeGreaterThan(staged);
    const between = body.slice(staged, closed);
    expect(between).not.toMatch(/unstage|calibrate_on|isolate/);
    expect(body.indexOf("calibrate_on outer")).toBeGreaterThan(closed);
  });

  it("the calibration: five taps, four fitted and one held out, folded spike panel first, RMS ≤ 1 pt and the held-out tap within 2 pt", () => {
    const pts = /^CAL_PTS="([^"]*)"$/m.exec(script)?.[1].split(" ") ?? [];
    expect(pts).toHaveLength(5);
    const cal = /^calibrate_on\(\) \{\n([\s\S]*?)^\}$/m.exec(script)?.[1] ?? "";
    expect(cal.indexOf("nf fold")).toBeGreaterThanOrEqual(0);
    expect(cal.indexOf("nf fold")).toBeLessThan(cal.indexOf("staged stage-calibrate"));
    expect(cal).toContain("{fit: .[0:4], held: .[4]}");
    expect(cal).toContain(".rms <= 1 and .held <= 2");
  });

  it("every calibration ratio lands inside the page in each pose's measured map (design-p15 §1, spike-a2)", () => {
    const pts = (/^CAL_PTS="([^"]*)"$/m.exec(script)?.[1].split(" ") ?? []).map((p) => p.split(",").map(Number));
    const maps: [string, (rx: number, ry: number) => [number, number], number, number][] = [
      ["outer", (rx, ry) => [466 * rx, 678 * ry], 382, 644],
      ["inner wide", (rx, ry) => [951 * (1 - ry), 669 * rx], 867, 635],
      ["inner tall", (rx, ry) => [669 * rx, 951 * ry - 82], 669, 835],
    ];
    for (const [name, map, w, h] of maps) {
      for (const [rx, ry] of pts) {
        const [x, y] = map(rx, ry);
        expect(x > 0 && x < w && y > 0 && y < h, `${name}: (${rx}, ${ry}) → (${x}, ${y})`).toBe(true);
        // Clear of the folded spike panel's pill (its 12 px inset and ~90 × 26 box at the bottom right).
        expect(x < w - 110 || y < h - 50, `${name}: (${rx}, ${ry}) on the pill`).toBe(true);
      }
    }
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
    // sim-tracker-check.sh (the Project Tracker plan's step 6.2) takes the phone check's rails, Device Hub's among them.
    expect(withRail.sort()).toEqual(["sim-duo-check.sh", "sim-phone-check.sh", "sim-sync-check.sh", "sim-tracker-check.sh"]);
    for (const f of withRail) expect(readFileSync(join(ROOT, "scripts", f), "utf8"), f).toContain(`pgrep -f '/DeviceHub\\.app/Contents/MacOS/'`);
  });
});

describe("step 15.3's groups in the script (design-p15 D15.6, §2b)", () => {
  const script = readFileSync(SCRIPT, "utf8");
  const fn = (name: string) => {
    const m = new RegExp(`^g_${name.replace(/-/g, "_")}\\(\\) \\{\\n([\\s\\S]*?)^\\}$`, "m").exec(script);
    return m?.[1] ?? "";
  };
  const keep = fn("keep-state");
  const inner = fn("keyboard-inner");

  it("each sets its pose, isolates, calibrates on the inner display and forces the hardware reading to \"none\" (G4-1 able to arm, as on the real Duo) — given back by an EXIT trap set FIRST", () => {
    for (const [g, body] of [["keep-state", keep], ["keyboard-inner", inner]] as const) {
      expect(body.length, g).toBeGreaterThan(400);
      expect(body.trimStart().startsWith("local "), g).toBe(true);
      const trap = body.indexOf("trap 'gc_override real >/dev/null 2>&1 || true' EXIT");
      const pose = body.indexOf("pose open,portrait\n");
      const iso = body.indexOf("isolate");
      const cal = body.indexOf("calibrate_on inner");
      const none = body.indexOf("gc_override none ||");
      expect(trap, g).toBeGreaterThan(0);
      expect(trap < pose && pose < iso && iso < cal && cal < none, g).toBe(true);
      expect(body.lastIndexOf("gc_override real"), g).toBeGreaterThan(none);
    }
  });

  it("keep-state edits a NEW EMPTY row made by the soft keyboard's Return (the iPhone's rows draw no +, Ryan 2026-12-04) and closes the phone with NO unstage, isolation or calibration between — then judges no kb-end 'ended', the row kept and still focused, the pane closed", () => {
    const made = keep.indexOf('return_key "staging"');
    const closed = keep.indexOf("pose closed");
    expect(made).toBeGreaterThan(keep.indexOf("edit_row"));
    expect(closed).toBeGreaterThan(made);
    expect(keep.slice(made, closed)).not.toMatch(/unstage|calibrate_on|isolate|blur_all/);
    expect(keep).toContain("text = ''");
    const close = keep.slice(closed, keep.indexOf("pose open,portrait", closed));
    expect(close).toMatch(/"! jq -e 'any\(\.\[\]; \.verdict == \\"ended\\"\)'/);
    expect(close).toMatch(/still the focused editor/);
    expect(close).toMatch(/the pane CLOSED/);
  });

  it("keep-state then opens the phone mid-edit (the same judges, the sidebar back), and only THEN ends the edit", () => {
    const closed = keep.indexOf("pose closed");
    const opened = keep.indexOf("pose open,portrait", closed);
    const blur = keep.indexOf("blur_all");
    expect(opened).toBeGreaterThan(closed);
    expect(blur).toBeGreaterThan(opened);
    expect(keep.slice(opened, blur)).toMatch(/opening mid-edit ends nothing/);
    expect(keep.slice(opened, blur)).toMatch(/the in-grid sidebar back/);
  });

  it("keep-state judges the outline's place with NOTHING focused across a close: the top row read after a finger drag, back at its offset within 2 px, overflow-anchor none, the anchor's own restore", () => {
    const blur = keep.indexOf("blur_all");
    const drag = keep.indexOf('sk_on inner "fdrag:');
    const top0 = keep.indexOf("top0=$(djc .phone.outlineTop)");
    const closed = keep.indexOf("pose closed", drag);
    expect(blur > 0 && blur < drag && drag < top0 && top0 < closed).toBe(true);
    expect(keep.slice(drag, closed)).not.toMatch(/unstage|calibrate_on|isolate/);
    expect(keep).toContain("<= 2)' '$BASE/dom.json'");
    expect(keep).toMatch(/overflow-anchor: none/);
    expect(keep).toMatch(/\.phone\.anchor\.restores/);
  });

  it("keep-state takes the drawer (open at 382) and a sheet (the SAME element) across the switch (D15.4)", () => {
    expect(keep).toMatch(/calibrate_on outer[\s\S]*Focus pane[\s\S]*pose open,portrait[\s\S]*becomes the in-grid sidebar/);
    expect(keep).toMatch(/staged stage-sheet[\s\S]*pose closed[\s\S]*sheetIds\.tpl[\s\S]*the SAME sheet[\s\S]*pose open,portrait[\s\S]*the same sheet again/);
  });

  it("keyboard-inner judges the keyboard docked, the web view at it and the caret's line above the bar, wide and then tall — the turn between them arming NOTHING (no kb-end at all) with the edit kept", () => {
    const wide = inner.indexOf('judge_kb_inner "wide"');
    const turn = inner.indexOf("pose open,landscapeLeft");
    const tall = inner.indexOf('judge_kb_inner "tall"');
    expect(wide > 0 && wide < turn && turn < tall).toBe(true);
    expect(inner.slice(turn, tall)).toContain("jq -e 'length == 0'");
    expect(inner.slice(turn, tall)).toMatch(/the edit kept across the turn/);
    const judge = /^judge_kb_inner\(\) \{\n([\s\S]*?)^\}$/m.exec(script)?.[1] ?? "";
    expect(judge).toContain(".docked == 1 and .soft == 1");
    expect(judge).toContain("((.webMaxY - .kbTop) | fabs) <= 1");
    expect(judge).toMatch(/\.caret\.bottom <= \(\[\\\$d\[0\]\.phone\.strip\.rect\.y/);
  });

  it("dismisses iOS 27.3's slide-to-type card after every keyboard a group raises — its blue Continue looked for inside the keyboard's frame, tapped at its SCREEN point through the panel's fixed map, and a card that will not go is INCONCLUSIVE", () => {
    const card = /^slide_card\(\) \{\n([\s\S]*?)^\}$/m.exec(script)?.[1] ?? "";
    expect(card).toContain("--type=bmp");
    expect(card).toContain('python3 "$H" card');
    expect(card).toContain('python3 "$H" screen-ratio');
    expect(card).toMatch(/inconclusive "\$label: iOS's slide-to-type card would not go/);
    for (const body of [keep, inner]) expect((body.match(/slide_card /g) ?? []).length).toBeGreaterThanOrEqual(2);
    // The panels' fixed maps (step 15.1's spike): the outer and the tall inner direct, the wide inner rotated.
    expect(script).toContain("rx, ry = (y / Hh, 1 - x / W) if W > Hh else (x / W, y / Hh)");
  });
});
