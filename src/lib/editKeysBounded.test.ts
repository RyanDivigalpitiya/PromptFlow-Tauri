// The claim's word search is bounded by what its answer needs, not by the row (review, Phase 3:
// 71–86 ms of lone-surrogate scan on every key of a 4.25M-unit row, ICU's dictionary over a whole
// Thai / CJK run, and steps × window over a punctuation run — 3.2 s for 100 dashes after a 4.25M
// blank-free run). Held here three ways: the bounded `appKitWord` equals the whole-window search
// it replaced (`wholeWindow`, below: HEAD's at 3d696c3, which the 12,279-case corpus judged) on a
// seeded fuzz of long runs of every shape; every boundary of any text it starts or ends a window at
// is one in ICU, against every class on both sides; and the review's huge rows and punctuation runs
// take milliseconds.
import { describe, expect, it } from "vitest";
import { anyTextBoundary, appKitWord } from "./editKeys";
import { MAC_WORD_CONTEXT } from "./macWordContext";

// ---- The whole-window search (HEAD's appKit / appKitWord, verbatim but for the plumbing) ----------
/** `Intl.Segmenter`, typed here because the project's lib is ES2020 (as in editKeys.ts). */
interface Segment {
  segment: string;
  index: number;
}
interface Segments extends Iterable<Segment> {
  containing(index: number): Segment | undefined;
}
const WORDS = new (Intl as unknown as { Segmenter: new (l: undefined, o: { granularity: "word" }) => { segment(s: string): Segments } }).Segmenter(undefined, { granularity: "word" });
const isHigh = (c: number) => c >= 0xd800 && c <= 0xdbff;
const isLow = (c: number) => c >= 0xdc00 && c <= 0xdfff;
const cpAt = (s: string, k: number) => (isHigh(s.charCodeAt(k)) && isLow(s.charCodeAt(k + 1)) ? s.codePointAt(k)! : s.charCodeAt(k));
const cpBefore = (s: string, k: number) => {
  const c = s.charCodeAt(k - 1);
  return isLow(c) && k >= 2 && isHigh(s.charCodeAt(k - 2)) ? s.codePointAt(k - 2)! : c;
};
const CONTEXT = MAC_WORD_CONTEXT.split(",").map((r) => r.split("-").map((x) => parseInt(x, 16)));
const needsContext = (c: number) => CONTEXT.some(([a, b = a]) => c >= a && c <= b);
const BLANK = /^[\p{Z}\t\n\v\f\r\u0085​]$/u;
const NON_WORD = /^(?:[\p{Z}\t\n\v\f\r\u0085​]|(?!_)\p{P})$/u;
const isBlank = (s: string, k: number) => BLANK.test(s[k]);
const ND = /^\p{Nd}$/u;
const segmentAt = (segs: Segments, s: string, k: number) => segs.containing(isHigh(s.charCodeAt(k)) && isLow(s.charCodeAt(k + 1)) ? k + 1 : k);
class IcuWords {
  private segs: Segments;
  constructor(private s: string) {
    this.segs = WORDS.segment(s);
  }
  private start(k: number) {
    return k > 0 && k < this.s.length && isLow(this.s.charCodeAt(k)) && isHigh(this.s.charCodeAt(k - 1)) ? k - 1 : k;
  }
  following(k: number) {
    k = this.start(k);
    if (k >= this.s.length) return -1;
    const g = segmentAt(this.segs, this.s, k)!;
    return g.index + g.segment.length;
  }
  preceding(k: number) {
    if (k > this.s.length) return this.s.length;
    k = this.start(k);
    return k <= 0 ? -1 : segmentAt(this.segs, this.s, k - 1)!.index;
  }
}
function appKitWhole(s: string, index: number, forward: boolean): number {
  const len = s.length;
  const long = forward ? len - index > 256 : index > 256;
  const windows = new Map<string, IcuWords>();
  const icu = (from: number, to: number) => {
    const key = `${from}:${to}`;
    let w = windows.get(key);
    if (!w) windows.set(key, (w = new IcuWords(s.slice(from, to))));
    return w;
  };
  let pos = index;
  for (let step = 0; step < 10000; step++) {
    if (forward) {
      if (pos >= len) return len;
      let st = pos;
      while (st < len && isBlank(s, st)) st++;
      if (st >= len) return len;
      if (isHigh(s.charCodeAt(st))) st++;
      let from = pos;
      let to = len;
      if (long) {
        from = st;
        to = st + 1;
        while (to < len && !isBlank(s, to)) to++;
      }
      const b = icu(from, to).following(st - from);
      const r = b < 0 ? to : from + b;
      const c = cpBefore(s, r);
      if (c === 0x202f || !NON_WORD.test(String.fromCodePoint(c))) return r;
      pos = r;
    } else {
      if (pos <= 0) return 0;
      let p = pos;
      while (p > 0 && isBlank(s, p - 1)) p--;
      if (p === 0) return 0;
      let q = p;
      if (isLow(s.charCodeAt(p - 1))) q = p === pos ? p - 1 : p - 2;
      let from = 0;
      let to = index;
      if (long) {
        to = Math.min(q + 1, len);
        from = Math.max(0, q - 1);
        while (from > 0 && !isBlank(s, from - 1)) from--;
      }
      const w = icu(from, to);
      const b = w.preceding(q - from);
      const r = b < 0 ? from : from + b;
      if (!NON_WORD.test(String.fromCodePoint(cpAt(s, r)))) {
        if (r > from && ND.test(String.fromCodePoint(cpAt(s, r))) && (s[r - 1] === "." || s[r - 1] === "٫")) {
          const b2 = w.preceding(r - from);
          return b2 < 0 ? from : from + b2;
        }
        return r;
      }
      pos = r;
    }
  }
  return pos;
}
const LONE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;
const allContext = (s: string) => {
  for (let k = 0; k < s.length; ) {
    const c = cpAt(s, k);
    if (!needsContext(c)) return false;
    k += c > 0xffff ? 2 : 1;
  }
  return true;
};
function wholeWindow(text: string, at: number, dir: "backward" | "forward", runs: readonly number[] = [0]): number {
  const clean = (s: string) => s.replace(LONE, "�");
  const len = text.length;
  if (dir === "forward") {
    const after = (x: number) => runs.find((r) => r > x) ?? len;
    let end = after(at);
    for (;;) {
      const s = text.slice(at, end);
      if (end < len && allContext(s)) {
        end = after(end);
        continue;
      }
      const next = appKitWhole(clean(s), 0, true);
      if (next !== s.length || end >= len) return at + next;
      end = after(end);
    }
  }
  let suffix = at;
  if (at > 0 && needsContext(cpBefore(text, at))) while (suffix < len && needsContext(cpAt(text, suffix))) suffix += cpAt(text, suffix) > 0xffff ? 2 : 1;
  const before = (x: number) => [...runs].reverse().find((r) => r < x) ?? 0;
  let start = before(at);
  for (;;) {
    if (start > 0 && allContext(text.slice(start, at))) {
      start = before(start);
      continue;
    }
    const next = appKitWhole(clean(text.slice(start, suffix)), at - start, false);
    if (next > 1 || start === 0) return start + next;
    start = before(start);
  }
}

// ---- The fuzz ----------------------------------------------------------------------------------
let seed = 0x5eed2b0d;
const rnd = () => {
  seed = (seed + 0x6d2b79f5) >>> 0;
  let t = seed;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const pick = <T,>(a: readonly T[]) => a[Math.floor(rnd() * a.length)];
const ATOMS: Record<string, string[]> = {
  latin: ["a", "Z", "é", "ß", "word", "Test", "x"],
  digit: ["1", "9", "0", "٣", "１"],
  safe: [..."!#$%&()*+-/<=>?@[\\]^`{|}~«»—–…•、。「」！？（）［］"],
  mid: [..."'.,;:\"·’‘，．；"],
  other: ["™", "©", "§", "‼", "⁉", "‽", "‿", "_", "＿", "〰", "ๆ", "๚", "၊", "।"],
  blank: [" ", " ", " ", "\t", "\n", "　", "​", " "],
  mark: ["́", "्", "ั", "‍", "‌", "­", "️", "⃣", "\u{1f3fb}", "\u{e0041}"],
  emoji: ["😀", "👍", "🇨", "🇯🇵", "👨‍👩‍👧", "#️⃣"],
  astral: ["𝐇", "𝐞", "𠀀", "𐌰"],
  cjk: [..."我今天去商店买东西这是一个测试数据库连接失败人工智能北京ひらがなカタカナテストー々"],
  thai: [..."สวัสดีครับภาษาไทยขอบคุณมากค่ะกรุงเทพมหานคร"],
  sa: [..."សួស្តីភាសាខ្មែរສະບາຍດີພາສາລາວမြန်မာ"],
  hangul: [..."안녕하세요한국어"],
  dev: [..."नमस्तेमहान्क्ष"],
  lone: ["\ud800", "\udc00"],
};
/** Punctuation-only mixes stay short: the whole-window search is steps × window on them. */
const SHORT_MIXES = new Set(["mid", "other", "mid+other", "safe+mid+other+latin+lone"]);
const MIXES = [Object.keys(ATOMS), ["latin", "digit", "safe", "mid"], ["latin", "digit", "mid", "other", "mark"], ["cjk", "safe", "mid"], ["cjk"], ["thai"], ["thai", "mid", "other"], ["thai", "sa", "latin"], ["emoji", "astral", "mark", "latin"], ["latin", "blank", "safe", "mid", "digit"], ["mid", "other"], ["safe", "mid", "other", "latin", "lone"], ["hangul", "cjk", "mid", "digit"], ["dev", "mark", "latin", "emoji"], ["latin", "digit"], ["mid"], ["other"]];
const genText = (n: number, mix: string[]) => {
  let s = "";
  while (s.length < n) {
    const k = pick(mix);
    const run = 1 + Math.floor(rnd() * (k === "safe" || k === "mid" ? 4 : 12));
    for (let i = 0; i < run && s.length < n; i++) s += pick(ATOMS[k]);
  }
  return s;
};

describe("the bounded word search", () => {
  it("equals the whole-window search on a seeded fuzz of long runs: blank-free, punctuation runs, dictionary runs past 2 × 4,096 units, astral, marks, lone surrogates, a node at a time", () => {
    const off: string[] = [];
    let cases = 0;
    for (let i = 0; i < 260; i++) {
      const mix = MIXES[i % MIXES.length];
      const long = i % 4 === 0 && !SHORT_MIXES.has(mix.join("+"));
      const n = 1 + Math.floor(long ? 9000 + rnd() * 9000 : rnd() * rnd() * (SHORT_MIXES.has(mix.join("+")) ? 2500 : 9000));
      const text = genText(n, mix);
      const len = text.length;
      const runs = rnd() < 0.25 ? [...new Set([0, Math.floor(rnd() * len), Math.floor(rnd() * len)])].sort((a, b) => a - b) : [0];
      for (let at of [0, len, Math.floor(rnd() * (len + 1)), Math.max(0, len - 1 - Math.floor(rnd() * 300)), Math.min(len, Math.floor(rnd() * 300))]) {
        if (at > 0 && at < len && isLow(text.charCodeAt(at)) && isHigh(text.charCodeAt(at - 1))) at--;
        for (const dir of ["backward", "forward"] as const) {
          cases++;
          const want = wholeWindow(text, at, dir, runs);
          const got = appKitWord(text, at, dir, runs);
          if (got !== want && off.length < 10) off.push(`${mix.join("+")} ${dir} @${at}/${len} runs ${JSON.stringify(runs)}: whole ${want}, bounded ${got} …${JSON.stringify(text.slice(Math.max(0, Math.min(want, got) - 12), Math.max(want, got) + 12))}`);
        }
      }
    }
    expect(cases).toBe(2600);
    expect(off).toEqual([]);
  }, 120_000);

  it("…and on long words that cross a MID character or a mark, where a window started there would split the word ICU joins", () => {
    const x = (n: number) => "x".repeat(n);
    const d = (n: number) => "7".repeat(n);
    const he = (n: number) => "א".repeat(n);
    for (const t of [
      `${x(1500)}.${x(1500)}`,
      `${x(1500)}'${x(1500)}`,
      `${x(1500)}·${x(1500)}`,
      `${x(1500)}:${x(1500)}`,
      `${d(1500)},${d(1500)}`,
      `${d(1500)};${d(1500)}`,
      `${d(1500)}.${d(1500)}`,
      `${he(1500)}"${he(1500)}`,
      `${x(1500)}\u0301.\u0301${x(1500)}`,
      `${x(3000)}.${x(3000)}.${x(3000)}`,
      `ก${x(2000)}.${x(2000)}`,
      `${x(5000)}`,
      `a+${x(1500)}.${x(1500)}`,
    ]) {
      for (const [at, dir] of [[t.length, "backward"], [0, "forward"], [t.length >> 1, "backward"], [t.length >> 1, "forward"]] as const)
        expect(appKitWord(t, at, dir), `${JSON.stringify(t.slice(1495, 1506))} ${dir} @${at}`).toBe(wholeWindow(t, at, dir));
    }
  });

  it("every boundary of any text is one in ICU: each such pair, after and before every class", () => {
    // The table, read back through the export: a BREAK_BEFORE unit is a boundary after `a`; a MID
    // one after `.`; an IDEO one before `.`.
    const units = Array.from({ length: 0x10000 }, (_, c) => c).filter((c) => c < 0xd800 || c > 0xdfff);
    const ch = (c: number) => String.fromCharCode(c);
    const before = units.filter((c) => anyTextBoundary("a" + ch(c), 1));
    const mid = units.filter((c) => !before.includes(c) && anyTextBoundary("." + ch(c), 1));
    const ideo = units.filter((c) => !before.includes(c) && !mid.includes(c) && anyTextBoundary(ch(c) + ".", 1));
    expect(before.length).toBeGreaterThan(150);
    expect(mid.length).toBeGreaterThan(25);
    expect(ideo.length).toBe(39502);
    // Nothing else is one: a letter, a digit, `_`, a mark, a space, an emoji, after anything.
    for (const t of ["ab", "a1", "a_", "á", "a ", "a😀", "1.1", "a.b", "a'b", "ก.ข", "‍+", "x "]) for (let x = 1; x < t.length; x++) if (!/[+.']/.test(t[x])) expect(anyTextBoundary(t, x), `${JSON.stringify(t)}@${x}`).toBe(false);
    const ALL = ["a", "Z", "é", "א", "1", "٣", "１", "ア", "ｱ", "ー", "漢", "ひ", "한", "ก", "ກ", "က", "ក", "_", "‿", ".", ",", ";", ":", "'", '"', "·", "’", "́", "‍", "­", "‌", "\u{1f1e6}", "😀", "©", "+", " ", "　", "\t", "�", "\ud800", "\udc00", "ⓐ", "Ⅻ", "ั", "क", "्", "ـ", " ", " ", "⁠", "﻿", "\u{e0041}", "\u{1f3fb}", "⃣", "️", "x́", "1́", "a.", "1,", "א\"", "\u{1f1e6}\u{1f1e7}\u{1f1e8}", "‍😀", "a‍", "א'"];
    const FEW = ["a", "1", "א", "ア", "漢", "ก", "_", ".", "'", '"', "\u0301", "\u200d", "\u{1f1e6}", "😀", "+", " ", "\ufffd", "\ud800", "x\u0301", "\u05d0'"];
    // One segmentation per pair under test: every `x a b y` on a line of its own.
    const off: string[] = [];
    const judge = (pairs: [string, string][], REPS: string[]) => {
      for (const [a, b] of pairs) {
        let s = "";
        const at: number[] = [];
        for (const x of REPS) for (const y of REPS) {
          at.push(s.length + x.length + a.length);
          s += x + a + b + y + "\n";
        }
        const bounds = new Set([...WORDS.segment(s)].map((g) => g.index));
        if (!at.every((k) => bounds.has(k))) off.push(JSON.stringify(a + b));
      }
    };
    judge(before.map((c) => ["a", ch(c)]), ALL);
    judge(before.flatMap((c) => ALL.map((x) => [x, ch(c)] as [string, string])), FEW);
    judge(mid.flatMap((m) => [...before, ...mid].map((p) => [ch(p), ch(m)] as [string, string])), FEW);
    judge(mid.flatMap((m) => ideo.filter((_, i) => i % 499 === 0).map((h) => [ch(h), ch(m)] as [string, string])), FEW);
    expect(off).toEqual([]);
  }, 120_000);

  it("costs milliseconds on the review's 4.25M-unit rows and its punctuation runs, where the whole-window search took 50 ms to 3.4 s", () => {
    const N = 4256149;
    const block = (alphabet: string, n: number) => Array.from({ length: n }, () => alphabet[Math.floor(rnd() * alphabet.length)]).join("");
    const fill = (unit: string) => unit.repeat(Math.ceil(N / unit.length)).slice(0, N);
    const b64 = fill(block("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/", 8191));
    const cjk = fill(["我今天去商店买东西", "这是一个测试", "数据库连接失败", "人工智能", "中华人民共和国", "今日は天気がいいですね", "東京タワー", "プログラミング"].join(""));
    const thai = fill(["สวัสดีครับ", "ภาษาไทย", "ขอบคุณมากค่ะ", "กรุงเทพมหานคร", "ประเทศไทย", "โปรแกรมเมอร์"].join(""));
    const json = fill('{"id":12,"name":"item12","tags":["a","b"],"v":341.07},') + "]}}";
    const prose = fill("the quick brown fox jumps over the lazy dog, élève déjà 10:30 AM 1 234 567 ");
    const cases: [string, string, number, "backward" | "forward"][] = [
      ["base64", b64, b64.length, "backward"],
      ["base64", b64, 0, "forward"],
      ["CJK", cjk, cjk.length, "backward"],
      ["CJK", cjk, 0, "forward"],
      ["Thai", thai, thai.length, "backward"],
      ["Thai", thai, N >> 1, "forward"],
      ["JSON", json, json.length, "backward"],
      ["prose (two-byte)", "—" + prose, prose.length + 1, "backward"],
      ["base64 + 100 dashes", b64 + "-".repeat(100), b64.length + 100, "backward"],
      ["10,001 dashes", "-".repeat(10001), 10001, "backward"],
      ["Loading + 9,994 dots", "Loading" + ".".repeat(9994), 10001, "backward"],
      ["100 parens + base64", "(".repeat(100) + b64, 0, "forward"],
    ];
    appKitWord("warm up", 7, "backward");
    const slow = cases
      .map(([name, text, at, dir]) => {
        const t0 = performance.now();
        appKitWord(text, at, dir);
        return [name, dir, performance.now() - t0] as const;
      })
      .filter(([, , ms]) => ms > 25)
      .map(([name, dir, ms]) => `${name} ${dir}: ${ms.toFixed(1)} ms`);
    expect(slow).toEqual([]);
    // …and the answers are the whole window's (the huge rows' ends; the runs in full).
    expect(appKitWord(b64 + "-".repeat(100), b64.length + 100, "backward")).toBe(wholeWindow(b64.slice(-20000) + "-".repeat(100), 20100, "backward") + b64.length - 20000);
    expect(appKitWord("-".repeat(10001), 10001, "backward")).toBe(1);
    expect(appKitWord("Loading" + ".".repeat(9994), 10001, "backward")).toBe(0);
  }, 60_000);
});
