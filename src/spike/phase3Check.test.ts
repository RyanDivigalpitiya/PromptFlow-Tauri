// The Phase 3 check's own exit codes (design-p3 §13.1): 0 every gating group passed, 1 one
// FAILED or did not run (a partial run that leaves out a gating step) or the harness aborted (every
// other status a step exits with is mapped to 1), 2 INCONCLUSIVE, a partial run whose gating steps
// all ran, or a refusal — and 143 only when a signal stops it. Run through the
// script's PF_P3_SELFTEST mode, which touches no simulator, no app and no repo file: the verdict
// goes through the same `finish`, EXIT trap and transcript a real run's does — and with
// `summary:<dir>`, through the REAL summary over synthetic evidence, so the group-rank merge, the
// "not run" rule and each pass's own exit code (R11) are pinned, not only the last step (R12).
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

  describe("the summary's verdict over synthetic evidence (PF_P3_SELFTEST=summary:<dir>, R11 / R12)", () => {
    const EFFECTS = ["actions", "format", "history", "typing", "deletes", "moves", "clipboard", "caret", "assistant"];
    const KEYS = ["keys:editor", "keys:blurred", "keys:sheet"];
    type Groups = Record<string, string>;
    interface Ev {
      groups?: string;
      passes?: Record<string, number | "skipped"> | null;
      keys?: Groups | null;
      ff?: Groups | null;
      effects?: Groups | null;
      steps?: string;
    }
    const all = (names: string[], s = "pass"): Groups => Object.fromEntries(names.map((g) => [g, s]));
    const report = (g: Groups) => ({ groups: Object.fromEntries(Object.entries(g).map(([k, v]) => [k, { status: v, gating: true, failed: v === "FAIL" ? [`${k} step`] : [], inconclusive: v === "INCONCLUSIVE" ? [`${k} step: why`] : [] }])), steps: [], contexts: {} });
    /** A green run's evidence, with `over` applied (null removes a file). */
    const run = (over: Ev = {}) => {
      const e: Required<Ev> = {
        groups: "launch\tpass\t| install\nmenu\tpass\t| 23 key commands\n",
        passes: { "first-focus": 0, keys: 0, effects: 0 },
        keys: all(KEYS),
        ff: { assistant: "pass" },
        effects: all(EFFECTS),
        steps: "",
        ...over,
      } as Required<Ev>;
      const dir = mkdtempSync(join(tmpdir(), "pf-p3-summary-"));
      try {
        mkdirSync(join(dir, "parity"));
        writeFileSync(join(dir, "groups.txt"), e.groups);
        if (e.passes) writeFileSync(join(dir, "passes.txt"), Object.entries(e.passes).map(([k, v]) => `${k}\t${v}\n`).join(""));
        if (e.keys) writeFileSync(join(dir, "keys.json"), JSON.stringify(report(e.keys)));
        if (e.ff) writeFileSync(join(dir, "parity", "report-first-focus.json"), JSON.stringify(report(e.ff)));
        if (e.effects) writeFileSync(join(dir, "parity", "report.json"), JSON.stringify(report(e.effects)));
        if (e.steps) writeFileSync(join(dir, "steps"), e.steps);
        const r = spawnSync("/bin/bash", [SCRIPT], { env: env(`summary:${dir}`), encoding: "utf8", timeout: 20_000 });
        return { code: r.status, out: `${r.stdout}${r.stderr}`, summary: readFileSync(join(dir, "summary.txt"), "utf8") };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };

    it("a green run is 0, and its summary lists every group pass", () => {
      const r = run();
      expect(r.code, r.out).toBe(0);
      expect(r.out).toContain("PHASE 3 CHECK PASSED");
      for (const g of ["launch", "menu", ...KEYS, ...EFFECTS]) expect(r.summary, g).toMatch(new RegExp(`^${g} +pass$`, "m"));
    });

    it("FAIL beats everything, INCONCLUSIVE beats pass, a gating group no report judged is `not run` — FAIL", () => {
      expect(run({ effects: { ...all(EFFECTS), caret: "INCONCLUSIVE" } }).code).toBe(2);
      expect(run({ effects: { ...all(EFFECTS), caret: "INCONCLUSIVE", moves: "FAIL" }, passes: { "first-focus": 0, keys: 0, effects: 1 } }).code).toBe(1);
      const missing = run({ effects: Object.fromEntries(Object.entries(all(EFFECTS)).filter(([g]) => g !== "caret")) });
      expect(missing.code, missing.out).toBe(1);
      expect(missing.summary).toMatch(/^caret +not run$/m);
      // A report's FAIL beats groups.txt's pass, and the first-focus read's INCONCLUSIVE the late pass.
      expect(run({ groups: "launch\tpass\t\nmenu\tpass\t\nkeys:editor\tpass\t\n", keys: { ...all(KEYS), "keys:editor": "FAIL" }, passes: { "first-focus": 0, keys: 1, effects: 0 } }).code).toBe(1);
      expect(run({ ff: { assistant: "INCONCLUSIVE" }, passes: { "first-focus": 2, keys: 0, effects: 0 } }).code).toBe(2);
      // launch / menu come from groups.txt alone; one missing is `not run`.
      expect(run({ groups: "launch\tpass\t\n" }).code).toBe(1);
    });

    it("assistant needs BOTH reads: a first-focus pass skipped, or crashed with an empty report, never leaves the late read green (R11)", () => {
      const skipped = run({ ff: null, passes: { "first-focus": "skipped", keys: 0, effects: 0 } });
      expect(skipped.code, skipped.out).toBe(1);
      expect(skipped.summary).toMatch(/^assistant +not run$/m);
      expect(skipped.out).toContain("the first-focus pass did not run");
      expect(run({ ff: {}, passes: { "first-focus": 1, keys: 0, effects: 0 } }).code).toBe(1);
      // …and one that said INCONCLUSIVE (a refusal, exit 2) with nothing judged is INCONCLUSIVE.
      expect(run({ ff: {}, passes: { "first-focus": 2, keys: 0, effects: 0 } }).code).toBe(2);
      // The late read missing is `not run` too.
      expect(run({ effects: Object.fromEntries(Object.entries(all(EFFECTS)).filter(([g]) => g !== "assistant")) }).code).toBe(1);
    });

    it("a pass's exit code its report does not explain is that pass's verdict on all its groups (R11)", () => {
      // The effects pass crashed after its last group (held_repeat): every group passed, exit 1.
      const crashed = run({ passes: { "first-focus": 0, keys: 0, effects: 1 } });
      expect(crashed.code, crashed.out).toBe(1);
      expect(crashed.out).toContain("the effects pass exited 1, which its report does not explain");
      // The keys pass refused (exit 2) and wrote no report: INCONCLUSIVE, not `not run`.
      const refused = run({ keys: null, passes: { "first-focus": 0, keys: 2, effects: 0 } });
      expect(refused.code, refused.out).toBe(2);
      for (const g of KEYS) expect(refused.summary).toMatch(new RegExp(`^${g} +INCONCLUSIVE$`, "m"));
      // A pass killed by a signal (no exit code a report can explain) FAILS its groups.
      expect(run({ passes: { "first-focus": 0, keys: 137, effects: 0 } }).code).toBe(1);
    });

    it("a partial run (PF_P3_STEPS not the default) is never green, though every group it judged passed", () => {
      const r = run({ steps: "first-focus,menu,keys,effects" });
      expect(r.code, r.out).toBe(2);
      expect(r.out).toContain("a partial run (PF_P3_STEPS=first-focus,menu,keys,effects) is never green");
    });

    it("…and one that leaves out a gating step exits 1, its groups `not run` (review R6 round 2: CLAUDE.md said 2)", () => {
      const r = run({ steps: "first-focus,menu,keys", passes: { "first-focus": 0, keys: 0, effects: "skipped" }, effects: null });
      expect(r.code, r.out).toBe(1);
      for (const g of EFFECTS.filter((x) => x !== "assistant")) expect(r.summary, g).toMatch(new RegExp(`^${g} +not run`, "m"));
    });
  });

  it("maps a step that aborts with any other status to 1, said so — never 2 (a tool's own 2 is not INCONCLUSIVE)", () => {
    for (const n of [2, 3, 133, 149]) {
      const r = spawnSync("/bin/bash", [SCRIPT], { env: env(`abort:${n}`), encoding: "utf8", timeout: 20_000 });
      const out = `${r.stdout}${r.stderr}`;
      expect(r.status, `${n}: ${out}`).toBe(1);
      expect(out).toContain(`FAILED: the harness aborted (exit ${n})`);
      expect(out).toContain("evidence: ");
    }
  });

  it("the parity pass's report explains its own exit: a tool that fails mid-group is that group's INCONCLUSIVE, and the pass exits 2 (R11)", () => {
    // A fake `xcrun` / `pgrep` on PATH and a fake simkeys that dies, so the REAL pass runs its
    // rails and its first-focus group against no simulator at all.
    const dir = mkdtempSync(join(tmpdir(), "pf-p3-pass-"));
    try {
      const bin = join(dir, "bin");
      const app = join(dir, "PromptFlow.app");
      const data = join(dir, "data");
      for (const d of [bin, app, data, join(dir, "out")]) mkdirSync(d, { recursive: true });
      writeFileSync(join(app, "Info.plist"), '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>com.ryandiv.promptflow-mobile</string></dict></plist>');
      const sh = (name: string, body: string) => writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
      sh("xcrun", `case "$2" in list) echo "    Fake iPad (FAKE-UDID-0000) (Booted)";; get_app_container) [ "$5" = app ] && echo "${app}" || echo "${data}";; *) exit 1;; esac`);
      sh("pgrep", "exit 1");
      sh("simkeys", "exit 134");
      writeFileSync(join(dir, "app-log.txt"), "");
      const r = spawnSync("python3", [join(__dirname, "..", "..", "scripts", "sim-parity-pass.py"), "FAKE-UDID-0000", "--first-focus", "--out", join(dir, "out"), "--groups", "assistant"], {
        env: { PATH: `${bin}:/usr/bin:/bin`, HOME: process.env.HOME ?? "/tmp", SIMKEYS: join(bin, "simkeys"), PF_P3_APP_LOG: join(dir, "app-log.txt") },
        encoding: "utf8",
        timeout: 20_000,
      });
      const rep = JSON.parse(readFileSync(join(dir, "out", "report-first-focus.json"), "utf8"));
      expect(r.status, `${r.stdout}${r.stderr}`).toBe(2);
      expect(rep.groups.assistant?.status).toBe("INCONCLUSIVE");
      expect(JSON.stringify(rep.steps)).toContain("a tool failed");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});


// The final check of 57abd1c went INCONCLUSIVE on del-trailing-ls / del-trailing-ps: their spike.jsonl
// records hold a raw U+2028 / U+2029 (JSON.stringify leaves both unescaped), and every reader split
// the log with Python's str.splitlines(), which also breaks there, so each record became two
// unparsable halves and was dropped. Every log reader now splits on "\n" only, through nl_lines.
describe("the simulator checks' log readers", () => {
  const ROOT = join(__dirname, "..", "..");
  const READERS = ["scripts/sim-parity-pass.py", "scripts/sim-shortcut-pass.py", "scripts/sim-pointer-pass.py", "scripts/sim-phase3-check.sh"];

  it("never read a log with str.splitlines() (only the check's own groups.txt / passes.txt may)", () => {
    for (const f of READERS) {
      const bad = readFileSync(join(ROOT, f), "utf8").split("\n")
        .filter((l) => /\.splitlines\(\)/.test(l) && !/str\.splitlines\(\) also/.test(l) && !/groups\.txt|passes\.txt/.test(l));
      expect(bad, f).toEqual([]);
    }
  });

  it("keep a record that holds U+2028 or U+2029 whole, and count lines as splitlines did for plain text", () => {
    const log = [
      JSON.stringify({ type: "fixture", id: "ls", text: "one two" }),
      JSON.stringify({ type: "fixture", id: "ps", text: "one two" }),
      JSON.stringify({ type: "fixture", id: "plain", text: "x" }),
    ].join("\n") + "\n";
    const dir = mkdtempSync(join(tmpdir(), "pf-nl-"));
    try {
      const logPath = join(dir, "spike.jsonl");
      writeFileSync(logPath, log, "utf8");
      for (const f of READERS) {
        const src = readFileSync(join(ROOT, f), "utf8");
        const m = src.match(/^def nl_lines\(text\):\n(?:(?: {4}.*)?\n)+/m);
        expect(m, `${f} defines nl_lines`).not.toBeNull();
        const probe = join(dir, "probe.py");
        writeFileSync(probe, `import json, sys\n${m![0]}\nt = open(sys.argv[1], encoding="utf-8").read()\nids = [json.loads(l)["id"] for l in nl_lines(t)]\nassert ids == ["ls", "ps", "plain"], ids\nfor s in ["", "a", "a\\n", "a\\nb", "a\\nb\\n", "\\n", "a\\n\\nb\\n"]:\n    assert nl_lines(s) == s.splitlines(), repr(s)\nprint("ok")\n`, "utf8");
        const r = spawnSync("python3", ["-I", probe, logPath], { encoding: "utf8", timeout: 20_000 });
        expect(`${r.stdout}${r.stderr}`.trim(), f).toBe("ok");
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
