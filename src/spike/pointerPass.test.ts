// The Phase 10 pointer pass's aim (scripts/sim-pointer-pass.py): a press goes down only once the
// pointer is on its target — or, since the Phase 12 fix round, once the glide that put it there
// ARRIVED on the target and iPadOS has only moved the pointer on along y, inside the press's own
// element (as the touch check's mouse_home judges its homes since b5a961e). After a glide stops,
// iPadOS sometimes moves the pointer again on its own, back the way it came: at the sweep's start,
// over a note's text, from page y 243 to 239 about 150 ms after every glide got there, which made
// the pass INCONCLUSIVE twice running on 2026-11-29 (fix12/final pointer-1, pointer-2). The pure
// judgement, `glide_arrival` and `inside`, is lifted out of the script exactly as it is written
// and run on that run's recorded moves; the rest is pinned on the script's text.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const SCRIPT = join(__dirname, "..", "..", "scripts", "sim-pointer-pass.py");
const script = readFileSync(SCRIPT, "utf8");
const block = script.slice(script.indexOf("# ---- the arrival judgement"), script.indexOf("# ---- end of the arrival judgement"));
/** The body of the script's function `name` (up to the next top-level line). */
const fn = (name: string) => {
  const i = script.indexOf(`\ndef ${name}(`);
  const rest = script.slice(i + 1);
  const end = rest.search(/\n(?=\S)/);
  return end < 0 ? rest : rest.slice(0, end);
};

type P = [number, number];
type Judged = { arrived: P; ok: boolean } | null;
/** Run each case through the script's own judgement (python3, as the pass runs it). */
const judge = (cases: { moves: P[]; start: P; target: P; rest: P | null; tol?: number }[]): Judged[] => {
  const dir = mkdtempSync(join(tmpdir(), "pf-aim-"));
  try {
    writeFileSync(join(dir, "aim.py"), `import json, math, sys\n${block}\nfor c in json.load(sys.stdin):\n    print(json.dumps(glide_arrival([tuple(m) for m in c["moves"]], tuple(c["start"]), tuple(c["target"]), tuple(c["rest"]) if c["rest"] else None, c.get("tol", 1.0))))\n`);
    const r = spawnSync("python3", [join(dir, "aim.py")], { input: JSON.stringify(cases), encoding: "utf8" });
    expect(r.status, r.stderr).toBe(0);
    return r.stdout.trim().split("\n").map((l) => JSON.parse(l) as Judged);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};
const insideOf = (p: P, rect: { x: number; y: number; w: number; h: number }) => {
  const dir = mkdtempSync(join(tmpdir(), "pf-aim-"));
  try {
    writeFileSync(join(dir, "in.py"), `import json, math, sys\n${block}\nc = json.load(sys.stdin)\nprint(json.dumps(inside(c["p"], c["r"])))\n`);
    const r = spawnSync("python3", [join(dir, "in.py")], { input: JSON.stringify({ p, r: rect }), encoding: "utf8" });
    return JSON.parse(r.stdout) as boolean;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

// Run 20261129 pointer-2, the sweep's start: the target is a note's text at x + 12, mid-height,
// (98.0, 243.5) in page px, in a text rect of { x: 86, y: 234, w: 456, h: 19 }. The aim's glide
// started at (71.1, 226) — where the glyph drag left the pointer — and the page recorded these mouse
// moves before the pass's read; the pointer then rested at (98.0, 239.42).
const TARGET: P = [98.0, 243.5];
const TEXT = { x: 86, y: 234, w: 456, h: 19 };
const GLIDE: P[] = [[78, 230], [98, 244], [98, 243], [98, 243], [98, 243], [98, 242], [98, 240]];
// Its third correction: a glide along y alone from the rest place, after seven moves the rest left.
const CORRECTION: P[] = [[98, 239], [98, 239], [98, 239], [98, 239], [98, 239], [98, 239], [98, 243], [98, 243], [98, 243], [98, 242], [98, 241], [98, 240]];
// Its first correction, which started from a reading taken DURING iPadOS's move (240.09, the pointer
// by then at 239.4): it landed at 242, short — a glide that did not arrive.
const SHORT: P[] = [[98, 239], [98, 239], [98, 239], [98, 239], [98, 239], [98, 239], [98, 239], [98, 242], [98, 242], [98, 242], [98, 241], [98, 240], [98, 239]];
const shift = (ms: P[], dx: number, dy: number): P[] => ms.map(([x, y]) => [x + dx, y + dy]);

describe("the pointer pass judges a press's glide by its ARRIVAL, not only where iPadOS left the pointer", () => {
  it("the recorded glide that arrived at the sweep's start and was then moved up 4 px is judged arrived, and so is a correction along y alone", () => {
    const [glide, steady, correction] = judge([
      { moves: GLIDE, start: [71.1, 226], target: TARGET, rest: [98.1, 240.09] },
      { moves: GLIDE, start: [71.1, 226], target: TARGET, rest: [98.0, 239.42] },
      { moves: CORRECTION, start: [98.0, 239.42], target: TARGET, rest: [98.0, 239.5] },
    ]);
    expect(glide).toEqual({ arrived: [98, 244], ok: true });
    expect(steady).toEqual({ arrived: [98, 244], ok: true });
    expect(correction).toEqual({ arrived: [98, 243], ok: true });
  });

  it("a glide that fell short, or a MIS-MAPPED copy (3 px off in y either way, 2 px in y, 3 px in x), is never judged arrived", () => {
    const r = judge([
      { moves: SHORT, start: [98.1, 240.09], target: TARGET, rest: [98.0, 239.42] },
      { moves: shift(GLIDE, 0, 3), start: [71.1, 226], target: TARGET, rest: [98.0, 242.42] },
      { moves: shift(GLIDE, 0, -3), start: [71.1, 226], target: TARGET, rest: [98.0, 236.42] },
      { moves: shift(GLIDE, 0, 2), start: [71.1, 226], target: TARGET, rest: [98.0, 241.42] },
      { moves: shift(GLIDE, 3, 0), start: [71.1, 226], target: TARGET, rest: [101.0, 239.42] },
      { moves: shift(CORRECTION, 0, 3), start: [98.0, 239.42], target: TARGET, rest: [98.0, 242.5] },
    ]);
    expect(r[0]).toEqual({ arrived: [98, 242], ok: false });
    expect(r[1]).toEqual({ arrived: [98, 247], ok: false });
    expect(r[2]).toEqual({ arrived: [98, 241], ok: false });
    expect(r[3]).toEqual({ arrived: [98, 246], ok: false });
    expect(r[4]).toBeNull(); // the rest's x moved: not iPadOS's move along y
    expect(r[5]).toEqual({ arrived: [98, 246], ok: false });
  });

  it("a move the recorder kept from the MIDDLE of a glide (one per 50 ms) never stands in for its end: it must be at the rest's x", () => {
    // Run 20261129 pointer-1's third home: the glide down to A (515.9, 656.0) in page px, from the
    // home (399.9, -32), its last kept move at (515, 648) and the pointer read at rest on A. A copy
    // shifted 8 px down puts that mid-glide move on A, with the rest 8 px off.
    const home: P[] = [[10, 376], [400, 376], [405, 0], [413, 48], [422, 96], [430, 144], [436, 184], [446, 240], [453, 280], [458, 312], [465, 352], [473, 400], [478, 432], [485, 472], [493, 520], [500, 560], [507, 600], [515, 648]];
    const [shifted] = judge([{ moves: shift(home, 0, 8), start: [399.9, -32], target: [515.9, 656.0], rest: [516.0, 664.0] }]);
    expect(shifted).toEqual({ arrived: [515, 656], ok: false });
  });

  it("moves an earlier rest left at the start are not the glide's arrival, a move on PAST the target is judged as the rest, and no path is no judgement", () => {
    const r = judge([
      // Only the rest's own moves: nothing under way.
      { moves: CORRECTION.slice(0, 6), start: [98.0, 239.42], target: TARGET, rest: [98.0, 239.42] },
      // Arrived, then carried on down to 247: the furthest point is the rest, 3.5 off.
      { moves: [[78, 230], [98, 243], [98, 245], [98, 247]], start: [71.1, 226], target: TARGET, rest: [98.0, 247] },
      // A glide of no length (the same target twice).
      { moves: [[98, 240], [98, 239]], start: [98.0, 243.0], target: TARGET, rest: [98.0, 239] },
      // No rest the page can name.
      { moves: GLIDE, start: [71.1, 226], target: TARGET, rest: null },
    ]);
    expect(r[0]).toBeNull();
    expect(r[1]).toEqual({ arrived: [98, 247], ok: false });
    expect(r[2]).toBeNull();
    expect(r[3]).toBeNull();
  });

  it("the recorded arrival is held to the aim's own pixel, as the pointer at rest is (run t1 of the fix: the target 243.46, the arrival recorded 244)", () => {
    const [t1, edge, past] = judge([
      { moves: [[78, 230], [98, 244], [98, 243], [98, 243], [98, 243], [98, 241]], start: [71.1, 226], target: [98.0, 243.46], rest: [98.1, 239] },
      { moves: [[78, 230], [98, 244]], start: [71.1, 226], target: [98.0, 243.0], rest: [98.0, 240] },
      { moves: [[78, 230], [98, 244]], start: [71.1, 226], target: [98.0, 242.9], rest: [98.0, 240] },
    ]);
    expect(t1).toEqual({ arrived: [98, 244], ok: true });
    expect(edge?.ok).toBe(true);
    expect(past?.ok).toBe(false);
  });

  it("`inside` keeps the press on its element: the recorded rest is inside the note's text, a point at its edge is not", () => {
    expect(insideOf([98.0, 239.42], TEXT)).toBe(true);
    expect(insideOf([98.0, 234.2], TEXT)).toBe(false);
    expect(insideOf([85.0, 243.5], TEXT)).toBe(false);
  });

  it("settle accepts an arrival only for a press with an element, the rest inside it; a drag's end is judged at rest; every press is checked where it landed", () => {
    const settle = fn("settle");
    expect(settle).toMatch(/if within is not None and since is not None and start is not None:\n\s+j = arrival\(since, start, \(x, y\), at\)\n\s+if j and j\["ok"\] and inside\(at, within\):/);
    // A reading off the target is read again until still, before it is judged or corrected from.
    expect(settle).toMatch(/if off > AIM_TOL:\n\s+d, at = rested\(d, at\)/);
    expect(settle).toMatch(/set_mouse_at\(\*at\)\n\s+since, start = len\(lines\(\)\), at\n/);
    const drag = fn("drag");
    expect(drag).toContain('mid = settle(x2, y2, f"{what}\'s end", held=True)\n');
    expect(fn("aim")).toContain("return settle(x, y, what, since=since, start=start, within=within)");
    expect(fn("click")).toMatch(/aim\(x, y, what, within\)\n\s+pressed\(what, within\)\n/);
    expect(drag).toMatch(/aim\(x1, y1, f"\{what\}'s start", within\)\n\s+pressed\(f"\{what\}'s start", within\)\n/);
    // Every click and drag of the pass names its element.
    expect(script.match(/\n\s+(?:mid = )?(?:click|drag)\(/g)?.length).toBe(9);
    expect(script.match(/\n\s+(?:mid = )?(?:click|drag)\([^\n]*scr_rect\(/g)?.length).toBe(9);
    // A press outside its element withholds the verdict.
    expect(script).toMatch(/astray = \[l for l in aims\["landed"\] if l\["inside"\] is False\]\n\s+if astray:\n\s+raise Inconclusive\(/);
    // The calibration's homes are judged by arrival too.
    expect(fn("calibrate")).toContain("j = arrival(since, start, target, at)");
  });
});
