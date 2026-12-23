// The Phase 11 check's own exit codes (scripts/sim-touch-check.sh's header): 0 every gating group
// passed; 1 a gating group FAILED, or the body did not run to its end (any status but 0, 1 or 2 is
// mapped to 1, and so is a 2 that a group's TOOL exited with rather than its own `inconclusive`);
// 2 INCONCLUSIVE, a gating group not run, a partial run (PF_TOUCH_GROUPS), or a refusal. Run through
// the script's PF_TOUCH_SELFTEST mode, which touches no simulator, no app and no repo file: each
// verdict goes through the REAL run_group, judge, verdict line and EXIT trap a real run's does —
// with `summary:<dir>`, the real verdict over synthetic result files (Phase 11 review R19, after
// Phase 3's PF_P3_SELFTEST).
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const SCRIPT = join(__dirname, "..", "..", "scripts", "sim-touch-check.sh");
const GATING = ["launch", "harness", "pan-threshold", "two-finger", "first-tap", "row-menu", "reorder", "cells", "scroll", "zoom", "swipe", "pane", "haptic", "folio"];
/** Nothing inherited but what bash needs: no PF_SIM_*, no SIMCTL_CHILD_*, no ALLOW_REMOTE_SYNC. */
const env = (selftest: string) => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "/tmp", TMPDIR: tmpdir(), PF_TOUCH_SELFTEST: selftest });
const run = (selftest: string, script = SCRIPT) => {
  const r = spawnSync("/bin/bash", [script], { env: env(selftest), encoding: "utf8", timeout: 20_000 });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
};
/** Every run past the rails ends through the EXIT trap's clean-up, and bash complained of nothing. */
const clean = (r: { out: string }, label: string) => {
  expect(r.out, label).not.toMatch(/\.sh: line \d+: /);
  expect(r.out, label).toContain("evidence: ");
};

describe("scripts/sim-touch-check.sh's exit codes", () => {
  it("maps each group's verdict through run_group: pass 0, a gate's fail 1, the group's own inconclusive 2; a bad self-test value is a refusal, 2", () => {
    const cases: [string, number, string][] = [
      ["group:pass", 0, "PHASE 11 CHECK PASSED"],
      ["group:fail", 1, "PHASE 11 CHECK FAILED"],
      ["group:inconclusive", 2, "PHASE 11 CHECK INCONCLUSIVE"],
    ];
    for (const [v, code, says] of cases) {
      const r = run(v);
      expect(r.code, `${v}: ${r.out}`).toBe(code);
      expect(r.out, v).toContain(says);
      clean(r, v);
    }
    const refused = run("green");
    expect(refused.code, refused.out).toBe(2);
    expect(refused.out).toContain("PF_TOUCH_SELFTEST is");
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

  describe("the verdict over synthetic results (PF_TOUCH_SELFTEST=summary:<dir>)", () => {
    /** A run's results: every gating group `pass` (pan-threshold a `record`), with `over` applied —
     * null leaves a group's result file out (`not run`); `only` stands for PF_TOUCH_GROUPS. */
    const summary = (over: Record<string, string | null> = {}, only?: string) => {
      const dir = mkdtempSync(join(tmpdir(), "pf-touch-summary-"));
      try {
        const results: Record<string, string | null> = { ...Object.fromEntries(GATING.map((g) => [g, g === "pan-threshold" ? "record" : "pass"])), ...over };
        for (const [g, v] of Object.entries(results)) if (v !== null) writeFileSync(join(dir, `result.${g}`), `${v}\n`);
        if (only !== undefined) writeFileSync(join(dir, "only"), only);
        const r = run(`summary:${dir}`);
        clean(r, JSON.stringify(over));
        return r;
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };

    it("every gating group passed (a record counts) is 0", () => {
      const r = summary();
      expect(r.code, r.out).toBe(0);
      expect(r.out).toContain("PHASE 11 CHECK PASSED");
      expect(r.out).toMatch(/^pan-threshold +record +\(gating\)$/m);
    });

    it("one FAIL is 1; one INCONCLUSIVE is 2; FAIL beats INCONCLUSIVE; any other word is a FAIL", () => {
      expect(summary({ reorder: "FAIL" }).code).toBe(1);
      expect(summary({ swipe: "INCONCLUSIVE" }).code).toBe(2);
      expect(summary({ swipe: "INCONCLUSIVE", folio: "FAIL" }).code).toBe(1);
      expect(summary({ folio: "FAIL", swipe: "INCONCLUSIVE" }).code).toBe(1);
      expect(summary({ zoom: "flaky" }).code).toBe(1);
    }, 20_000);

    it("a gating group that did not run is INCONCLUSIVE, 2 — never green", () => {
      const r = summary({ pane: null });
      expect(r.code, r.out).toBe(2);
      expect(r.out).toMatch(/^pane +not run +\(gating\)$/m);
    });

    it("a partial run (PF_TOUCH_GROUPS) is at best 2, though every group it judged passed; a FAIL in it is still 1", () => {
      const r = summary({}, "reorder");
      expect(r.code, r.out).toBe(2);
      expect(r.out).toContain("PHASE 11 CHECK INCONCLUSIVE");
      expect(summary({ reorder: "FAIL" }, "reorder").code).toBe(1);
    });
  });

  it("keeps its verdict when the script file is saved while it runs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pf-touch-selftest-"));
    try {
      mkdirSync(join(dir, "scripts"));
      const copy = join(dir, "scripts", "sim-touch-check.sh");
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
      expect(out).toContain("PHASE 11 CHECK PASSED");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);
});

// folio's mouse homing (scripts/sim-touch-check.sh, mouse_home): judged on the glide's ARRIVAL, read
// by the script's own `glide-end` helper (its embedded h.py, extracted here as the script writes it).
// After a glide stops iPadOS sometimes moves the pointer on its own, along y only, back the way it
// came (8 to 144 px, in 21 of the 54 home checks recorded in 19 runs); read at rest, that drift made folio INCONCLUSIVE
// three runs out of three on 2026-11-28 with the mapping exact. The records below are run
// 20261128-201032's second home check, as recorded (the glide up and right to (716, 456), then the
// drift to 464).
describe("folio's mouse homing reads the glide's arrival, not the pointer iPadOS moved after it", () => {
  const script = readFileSync(SCRIPT, "utf8");
  const h = script.slice(script.indexOf("cat >\"$H\" <<'PY'\n") + "cat >\"$H\" <<'PY'\n".length, script.indexOf("\nPY\n"));
  const moves = (pts: [number, number][]) => pts.map(([x, y]) => JSON.stringify({ type: "pointermove", pointerType: "mouse", id: 1, x, y, buttons: 0 })).join("\n") + "\n";
  const glide: [number, number][] = [[524, 648], [564, 608], [620, 552], [676, 496], [716, 456], [716, 456], [716, 456], [716, 457], [716, 459], [716, 461], [716, 463], [716, 464], [716, 464]];
  const judge = (pts: [number, number][], rest: { x: number; y: number }, want = { x: 716.6, y: 456.06 }) => {
    const dir = mkdtempSync(join(tmpdir(), "pf-glide-"));
    try {
      writeFileSync(join(dir, "h.py"), h);
      writeFileSync(join(dir, "spike.jsonl"), moves(pts));
      writeFileSync(join(dir, "dom.json"), JSON.stringify({ gest: { pointer: { ...rest, type: "mouse", id: 1 } } }));
      const r = spawnSync("python3", [join(dir, "h.py"), "glide-end", join(dir, "spike.jsonl"), "0", join(dir, "dom.json"), String(want.x), String(want.y)], { encoding: "utf8" });
      return { code: r.status, out: r.stdout };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it("a glide that arrived, then drifted along y, homed (the arrival and the rest place printed)", () => {
    const r = judge(glide, { x: 716.0000000000001, y: 463.9923210144043 });
    expect(r.code, r.out).toBe(0);
    expect(JSON.parse(r.out)).toEqual({ arrived: { x: 716, y: 456 }, rest: { x: 716, y: 463.99 } });
  });

  it("a MIS-MAPPED glide is never homed: the arrival 3 px off in y or in x, or a rest whose x moved", () => {
    expect(judge(glide.map(([x, y]) => [x, y + 3]), { x: 716, y: 467 }).code).toBe(1);
    expect(judge(glide.map(([x, y]) => [x + 3, y]), { x: 719, y: 464 }).code).toBe(1);
    expect(judge(glide, { x: 712, y: 464 }).code).toBe(1);
  });

  it("an earlier rest's moves at the same x before the glide are not its arrival", () => {
    // A rest at (716, 300) left two moves after the line count; the glide then arrived 3 px off.
    const stale: [number, number][] = [[716, 300], [716, 300], ...glide.map(([x, y]): [number, number] => [x, y + 3])];
    expect(judge(stale, { x: 716, y: 467 }).code).toBe(1);
    // And when the glide did arrive, the stale moves do not hide it.
    expect(judge([[716, 300], [716, 300], ...glide], { x: 716, y: 464 }).code).toBe(0);
  });

  it("mouse_home judges each home check by `arrived`, which falls back to the arrival only after the rest place missed", () => {
    const home = script.slice(script.indexOf("mouse_home() {"), script.indexOf("\n}\n", script.indexOf("mouse_home() {")));
    expect(home.match(/if arrived "\$ex" "\$ey" "\$n"; then/g)).toHaveLength(1);
    expect(home.match(/arrived "\$fx" "\$fy" "\$n" &&/g)).toHaveLength(1);
    const arrived = script.slice(script.indexOf("arrived() {"), script.indexOf("\n}\n", script.indexOf("arrived() {")));
    expect(arrived).toMatch(/^arrived\(\) \{\n {2}pointer_is "\$1" "\$2" 1\.5 && return 0\n/);
  });
});
