// The Phase 3 check's own exit codes (design-p3 §13.1): 0 every gating group passed, 1 one
// FAILED, 2 INCONCLUSIVE (or a refusal) — and never anything else. Run through the script's
// PF_P3_SELFTEST mode, which touches no simulator, no app and no repo file: the verdict goes
// through the same `finish`, EXIT trap and transcript a real run's does.
//
// The second test is the bug that made this file: bash reads a script as it runs it, so a save
// to sim-phase3-check.sh during an eight-minute run had bash read on at its old byte offset in the
// new text — C3a's first run exited 127 ("line 422: 1: command not found") where it meant 2.
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const SCRIPT = join(__dirname, "..", "..", "scripts", "sim-phase3-check.sh");
/** Nothing inherited but what bash needs: no PF_SIM_*, no SIMCTL_CHILD_*, no ALLOW_REMOTE_SYNC. */
const env = (verdict: string) => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "/tmp", PF_P3_SELFTEST: verdict });

describe("scripts/sim-phase3-check.sh's exit codes", () => {
  it("maps every verdict to its code: pass 0, FAIL 1, a step's fail 1, INCONCLUSIVE 2, a refusal 2", () => {
    const cases: [string, number, string][] = [
      ["pass", 0, "PHASE 3 CHECK PASSED"],
      ["FAIL", 1, "FAILED: a gating group failed"],
      ["fail", 1, "FAILED: self-test: a step failed"],
      ["INCONCLUSIVE", 2, "INCONCLUSIVE, not green — re-run"],
      ["green", 2, "refused: PF_P3_SELFTEST is"],
    ];
    for (const [verdict, code, says] of cases) {
      const r = spawnSync("/bin/bash", [SCRIPT], { env: env(verdict), encoding: "utf8", timeout: 20_000 });
      const out = `${r.stdout}${r.stderr}`;
      expect(r.status, `${verdict}: ${out}`).toBe(code);
      expect(out, verdict).toContain(says);
      // …and bash itself complained of nothing ("<script>: line N: …").
      expect(out, verdict).not.toMatch(/\.sh: line \d+: /);
      // Every run that got past the rails ended through the EXIT trap's clean-up.
      if (verdict !== "green") expect(out, verdict).toContain("evidence: ");
    }
  });

  it("keeps its verdict when the script file is saved while it runs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pf-p3-selftest-"));
    try {
      mkdirSync(join(dir, "scripts"));
      const copy = join(dir, "scripts", "sim-phase3-check.sh");
      const text = readFileSync(SCRIPT, "utf8");
      writeFileSync(copy, text);
      const child = spawn("/bin/bash", [copy], { env: env("pass:2") });
      let out = "";
      child.stdout.on("data", (d) => (out += d));
      child.stderr.on("data", (d) => (out += d));
      const done = new Promise<number | null>((ok) => child.on("close", ok));
      // While the body sleeps, save the file IN PLACE (the same inode, as an editor does) seven
      // bytes longer — the growth that, with `body` alone on the last line, put "1" under bash's
      // offset and ended the run 127.
      await new Promise((ok) => setTimeout(ok, 900));
      writeFileSync(copy, text.replace("\n", "\n#12345\n"));
      const code = await done;
      // Bash read nothing of the saved text: no "line N: 1: command not found" (exit 127), and no
      // "line N: syntax error" either, which an EXIT trap would have turned back into this 0.
      expect(out).not.toMatch(/\.sh: line \d+: /);
      expect(code, out).toBe(0);
      expect(out).toContain("PHASE 3 CHECK PASSED");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);
});
