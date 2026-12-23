// The Phase 12 check's own exit codes and gating file (scripts/sim-phase12-check.sh's header): 0 every
// gating group passed (the soft probe's FAIL alone is a record: the later groups raise the row's
// keyboard themselves); 1 a gating group FAILED — a step whose TARGET is missing included (the judge)
// —, or the soft probe FAILED and a gating group was INCONCLUSIVE after it (review R21: the product's
// failure), or the body did not run to its end (any status but 0, 1 or
// 2 is mapped to 1, and so is a 2 that a group's TOOL exited with rather than its own `inconclusive`);
// 2 INCONCLUSIVE — a present target the finger missed, the soft probe's hardware-keyboard mode, a
// gating group not run, a partial run (PF_P12_GROUPS), or a refusal. Run through the script's
// PF_P12_SELFTEST mode, which touches no simulator, no app and no repo file: each verdict goes through
// the REAL run_group, judge, verdict line and EXIT trap a real run's does (Phase 11's R19, after
// Phase 3's PF_P3_SELFTEST).
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const SCRIPT = join(__dirname, "..", "..", "scripts", "sim-phase12-check.sh");
const GATING_FILE = join(__dirname, "..", "..", "docs", "mobile", "phase12-gating.json");
/** The groups, in run order — the script's ALL_GROUPS. */
const ALL = ["launch", "soft-probe", "avoid-frame", "avoid-caret", "toolbar", "undo", "select", "textsel", "caret", "hidekey", "return", "probes", "hard"];
/** A self-test's gating list: every group that may gate (all but the soft probe). */
const GATING = ALL.filter((g) => g !== "soft-probe");
/** Nothing inherited but what bash needs: no PF_SIM_*, no SIMCTL_CHILD_*, no ALLOW_REMOTE_SYNC. */
const env = (selftest: string, gating = GATING.join(" "), extra: Record<string, string> = {}) => ({
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  HOME: process.env.HOME ?? "/tmp",
  TMPDIR: tmpdir(),
  PF_P12_SELFTEST: selftest,
  PF_P12_GATING: gating,
  ...extra,
});
const run = (selftest: string, gating?: string, script = SCRIPT, extra: Record<string, string> = {}) => {
  const r = spawnSync("/bin/bash", [script], { env: env(selftest, gating, extra), encoding: "utf8", timeout: 20_000 });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
};
/** Every run past the rails ends through the EXIT trap's clean-up, and bash complained of nothing. */
const clean = (r: { out: string }, label: string) => {
  expect(r.out, label).not.toMatch(/\.sh: line \d+: /);
  expect(r.out, label).toContain("evidence: ");
};

describe("docs/mobile/phase12-gating.json", () => {
  it("is schema 1 and names only the script's groups, never the soft probe (whose INCONCLUSIVE decides the run)", () => {
    const g = JSON.parse(readFileSync(GATING_FILE, "utf8")) as { schema: number; gating: string[] };
    expect(g.schema).toBe(1);
    expect(Array.isArray(g.gating)).toBe(true);
    for (const name of g.gating) expect(GATING, name).toContain(name);
    expect(new Set(g.gating).size).toBe(g.gating.length);
    const script = readFileSync(SCRIPT, "utf8");
    expect(script).toContain(`ALL_GROUPS=(${ALL.join(" ")})`);
  });

  it("from C9 every group gates but the soft probe, in run order (design-p12 §8.2: launch, the feature groups, the caret rule's among them, the two record groups — they gate on running to their end — and hard)", () => {
    const g = JSON.parse(readFileSync(GATING_FILE, "utf8")) as { schema: number; gating: string[] };
    expect(g.gating).toEqual(GATING);
  });
});

describe("scripts/sim-phase12-check.sh's exit codes", () => {
  it("maps each group's verdict through run_group: pass 0, a gate's fail 1, a missing target 1 (the judge), the group's own inconclusive and a missed target 2; a bad self-test value is a refusal, 2", () => {
    const cases: [string, number, string][] = [
      ["group:pass", 0, "PHASE 12 CHECK PASSED"],
      ["group:fail", 1, "PHASE 12 CHECK FAILED"],
      ["group:missing", 1, "PHASE 12 CHECK FAILED"],
      ["group:inconclusive", 2, "PHASE 12 CHECK INCONCLUSIVE"],
      ["group:missed", 2, "PHASE 12 CHECK INCONCLUSIVE"],
    ];
    for (const [v, code, says] of cases) {
      const r = run(v);
      expect(r.code, `${v}: ${r.out}`).toBe(code);
      expect(r.out, v).toContain(says);
      clean(r, v);
    }
    expect(run("group:missing").out).toContain("missing target: self-test");
    const refused = run("green");
    expect(refused.code, refused.out).toBe(2);
    expect(refused.out).toContain("PF_P12_SELFTEST is");
  }, 20_000);

  it("refuses a gating list that names no group, or the soft probe", () => {
    for (const g of ["launch nonsense", "soft-probe"]) {
      const r = run("group:pass", g);
      expect(r.code, `${g}: ${r.out}`).toBe(2);
      expect(r.out).toMatch(/gating names nonsense|soft-probe never gates/);
    }
  });

  it("with nothing gating (C1), a group's FAIL is recorded and the run is green — the groups are judged, not gating", () => {
    const r = run("group:fail", "");
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain("PHASE 12 CHECK PASSED (gating: )");
  });

  it("a group whose tool exits under set -e FAILS it — a tool's own 2 too, which is not the group's INCONCLUSIVE", () => {
    for (const n of [2, 3, 133]) {
      const r = run(`group:abort:${n}`);
      expect(r.code, `${n}: ${r.out}`).toBe(1);
      expect(r.out).toMatch(/^launch +FAIL +\(gating\)$/m);
      if (n === 2) expect(r.out).toContain("a tool exited 2 under set -e (not the group's own INCONCLUSIVE)");
      clean(r, String(n));
    }
  });

  it("a body that stops before its end is 1, said so — whatever it exited with (a 2 included), and a 0 too", () => {
    for (const n of [2, 3, 133, 149]) {
      const r = run(`top:${n}`);
      expect(r.code, `${n}: ${r.out}`).toBe(1);
      expect(r.out).toContain(`FAILED: the harness aborted (exit ${n})`);
      clean(r, String(n));
    }
    const zero = run("top:0");
    expect(zero.code, zero.out).toBe(1);
    expect(zero.out).toContain("FAILED: the body did not run to its end (exit 0)");
    clean(zero, "0");
  });

  describe("the verdict over synthetic results (PF_P12_SELFTEST=summary:<dir>)", () => {
    /** A run's results: every gating group `pass` (the record groups `record`), the soft probe `pass`,
     * with `over` applied — null leaves a group's result file out (`not run`); `only` stands for
     * PF_P12_GROUPS. */
    const summary = (over: Record<string, string | null> = {}, only?: string, extra: Record<string, string> = {}) => {
      const dir = mkdtempSync(join(tmpdir(), "pf-p12-summary-"));
      try {
        const base = Object.fromEntries(ALL.map((g) => [g, g === "return" || g === "probes" ? "record" : "pass"]));
        const results: Record<string, string | null> = { ...base, ...over };
        for (const [g, v] of Object.entries(results)) if (v !== null) writeFileSync(join(dir, `result.${g}`), `${v}\n`);
        if (only !== undefined) writeFileSync(join(dir, "only"), only);
        const r = run(`summary:${dir}`, undefined, SCRIPT, extra);
        clean(r, JSON.stringify(over));
        return r;
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };

    it("every gating group passed (a record counts) is 0", () => {
      const r = summary();
      expect(r.code, r.out).toBe(0);
      expect(r.out).toContain("PHASE 12 CHECK PASSED");
      expect(r.out).toMatch(/^probes +record +\(gating\)$/m);
    });

    it("one FAIL is 1; one INCONCLUSIVE is 2; FAIL beats INCONCLUSIVE; any other word is a FAIL", () => {
      expect(summary({ toolbar: "FAIL" }).code).toBe(1);
      expect(summary({ select: "INCONCLUSIVE" }).code).toBe(2);
      expect(summary({ select: "INCONCLUSIVE", hard: "FAIL" }).code).toBe(1);
      expect(summary({ undo: "flaky" }).code).toBe(1);
    });

    it("the soft probe's INCONCLUSIVE is the run's (2), though it never gates; its FAIL alone is recorded, not gating", () => {
      const r = summary({ "soft-probe": "INCONCLUSIVE" });
      expect(r.code, r.out).toBe(2);
      expect(r.out).toMatch(/^soft-probe +INCONCLUSIVE$/m);
      // Every later group raised the row's keyboard by a finger tap itself, so the probe's FAIL (a slow
      // first keyboard on a fresh device) was disproved: a record, the run green.
      expect(summary({ "soft-probe": "FAIL" }).code).toBe(0);
    });

    it("the soft probe's FAIL with a gating group INCONCLUSIVE after it is the product's FAIL (1), not a re-run — in a partial run too (review R21)", () => {
      const r = summary({ "soft-probe": "FAIL", toolbar: "INCONCLUSIVE" });
      expect(r.code, r.out).toBe(1);
      expect(r.out).toContain("FAILED: the soft probe FAILED (a finger on a row raised no soft keyboard) and a gating group went INCONCLUSIVE after it");
      expect(r.out).toContain("PHASE 12 CHECK FAILED");
      expect(summary({ "soft-probe": "FAIL", toolbar: "FAIL" }).code).toBe(1);
      expect(summary({ "soft-probe": "FAIL", toolbar: "INCONCLUSIVE" }, "toolbar").code).toBe(1);
      // A group merely not run (a partial run's others) is no evidence either way: still 2.
      expect(summary({ "soft-probe": "FAIL", textsel: null }).code).toBe(2);
      // Without the probe's FAIL an INCONCLUSIVE group stays a re-run.
      expect(summary({ toolbar: "INCONCLUSIVE" }).code).toBe(2);
    }, 20_000);

    it("a gating group that did not run is INCONCLUSIVE, 2 — never green", () => {
      const r = summary({ textsel: null });
      expect(r.code, r.out).toBe(2);
      expect(r.out).toMatch(/^textsel +not run +\(gating\)$/m);
    });

    it("the M12.0 baseline (PF_P12_BASELINE=1) is a record, never green: at best 2 though every group passed, a FAIL still 1 (review R20)", () => {
      const r = summary({}, undefined, { PF_P12_BASELINE: "1" });
      expect(r.code, r.out).toBe(2);
      expect(r.out).toContain("PHASE 12 CHECK — the M12.0 BASELINE: a record, never a verdict (m12.0-judgement.txt; exit 2)");
      expect(r.out).not.toContain("PHASE 12 CHECK PASSED");
      expect(summary({ toolbar: "FAIL" }, undefined, { PF_P12_BASELINE: "1" }).code).toBe(1);
      // Without it, the same results are green.
      expect(summary().code).toBe(0);
    }, 20_000);

    it("a partial run (PF_P12_GROUPS) is at best 2, though every group it judged passed; a FAIL in it is still 1", () => {
      const r = summary({}, "toolbar");
      expect(r.code, r.out).toBe(2);
      expect(r.out).toContain("PHASE 12 CHECK INCONCLUSIVE");
      expect(summary({ toolbar: "FAIL" }, "toolbar").code).toBe(1);
    });
  });

  // Review R22: textsel gates 12.4's SYSTEM selection, so its fallback for a row left under the
  // keyboard (no double tap driven, only the staged [0, 5] judged) is the M12.0 baseline's alone —
  // anywhere else it FAILS the group. (The branch needs the simulator; its mutation run is in the
  // commit that added this.)
  it("textsel's undriven double tap FAILS outside the M12.0 baseline", () => {
    const script = readFileSync(SCRIPT, "utf8");
    const g = script.slice(script.indexOf("g_textsel() {"), script.indexOf("\n}\n", script.indexOf("g_textsel() {")));
    const branch = g.slice(g.indexOf('record "the double tap: not driven'));
    expect(branch.slice(0, branch.indexOf("\n  fi\n"))).toMatch(/\n\s*\[ -n "\$BASELINE" \] \|\| fail "p12-37's text/);
  });

  // Review R17: avoid-frame's `kb-hold` (the resize held off, so the root lock shows alone) is given
  // back on EVERY way out of the group — a leaked hold leaves every later group's soft keyboard over
  // an unresized web view, so one INCONCLUSIVE step became a run of misattributed FAILs. The REAL
  // hold_resize / release_hold / give_back_hold, with the self-test's `nf` listing its posts.
  describe("avoid-frame's kb-hold is given back on every way out of the group (PF_P12_SELFTEST=hold:<how>)", () => {
    const posts = (out: string) => [...out.matchAll(/^ {2}self-test posted: (\S+)$/gm)].map((m) => m[1]);
    const cases: [string, number, string][] = [
      ["pass", 0, "PHASE 12 CHECK PASSED"],
      ["fail", 1, "PHASE 12 CHECK FAILED"],
      ["inconclusive", 2, "PHASE 12 CHECK INCONCLUSIVE"],
      ["abort:3", 1, "PHASE 12 CHECK FAILED"],
    ];
    for (const [how, code, says] of cases) {
      it(`${how}: the group's own verdict (${code}), and kb-release posted once after kb-hold`, () => {
        const r = run(`hold:${how}`, "avoid-frame");
        expect(r.code, r.out).toBe(code);
        expect(r.out).toContain(says);
        expect(posts(r.out), r.out).toEqual(["kb-hold", "kb-release"]);
        if (how !== "pass") expect(r.out).toMatch(/\(record\) the resize given back on the group's way out \(its exit \d+\): kb-release posted, its \[pf-kb\] hold off confirmed/);
        clean(r, how);
      }, 20_000);
    }
  });

  // Review R25: launch's banner_clear watches for its own window from its OWN start and always looks
  // before it gives up — the old limit (120 s after BOOT) was checked before the first screenshot,
  // so a slow launch gave up "first seen at ?" without looking. The REAL loop, each look reading the
  // next band value of a list (the last repeats) in place of a screenshot.
  describe("launch's banner_clear looks before it gives up (PF_P12_SELFTEST=banner:<boot age>:<window>:<bands>)", () => {
    it("booted 200 s ago (past the old limit), the band dark: four looks and calibration may start, nothing seen", () => {
      const r = run("banner:200:60:21", "launch");
      expect(r.code, r.out).toBe(0);
      expect(r.out).toMatch(/\(record\) a system banner before calibrating: none seen \(watched \d+ s, 4 screenshot\(s\), to \d+ s after boot\)/);
      expect(r.out).toContain("ok: self-test: calibration may start");
      clean(r, "dark");
    }, 20_000);

    it("a banner seen, then gone: it waits the band out and records when it was first seen", () => {
      const r = run("banner:30:60:165,165,21", "launch");
      expect(r.code, r.out).toBe(0);
      expect(r.out).toMatch(/\(record\) a system banner before calibrating: 3\d s after boot \(band 165\) \(watched \d+ s, 6 screenshot\(s\)/);
      clean(r, "seen");
    }, 20_000);

    it("a banner that stays: INCONCLUSIVE once its own window has passed, having looked", () => {
      const r = run("banner:200:2:165", "launch");
      expect(r.code, r.out).toBe(2);
      expect(r.out).toMatch(/INCONCLUSIVE: launch: a system banner was still over the TopBar's middle after \d+ s of watching \(([1-9]\d*) screenshot\(s\) read, \d+ s after boot; first seen at 2\d\d s after boot \(band 165\)\)/);
      clean(r, "stays");
    }, 20_000);
  });

  it("keeps its verdict when the script file is saved while it runs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pf-p12-selftest-"));
    try {
      mkdirSync(join(dir, "scripts"));
      const copy = join(dir, "scripts", "sim-phase12-check.sh");
      const text = readFileSync(SCRIPT, "utf8");
      writeFileSync(copy, text);
      const child = spawn("/bin/bash", [copy], { env: env("pass:2") });
      let out = "";
      child.stdout.on("data", (d) => (out += d));
      child.stderr.on("data", (d) => (out += d));
      const done = new Promise<number | null>((ok) => child.on("close", ok));
      // While the body sleeps, save the file IN PLACE, seven bytes longer (Phase 3's C3a lesson: bash
      // reads a script as it runs it).
      await new Promise((ok) => setTimeout(ok, 900));
      writeFileSync(copy, text.replace("\n", "\n#12345\n"));
      const code = await done;
      expect(out).not.toMatch(/\.sh: line \d+: /);
      expect(code, out).toBe(0);
      expect(out).toContain("PHASE 12 CHECK PASSED");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);
});
