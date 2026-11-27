// The corpus that judges `macWordRange` (src/lib/editKeys.ts): the Mac's own ⌥⌫ / ⌥⌦ word, asked of
// AppKit by scripts/mac-word-probe.swift, for every string below at every grapheme boundary — ⌥⌫
// from each boundary but the first, ⌥⌦ from each but the last. Writes
// src/lib/macWordBreaks.fixture.json, which editKeys.test.ts and qa (section 19) read. Run it on a
// Mac; it touches nothing but that file:
//
//   node scripts/mac-word-corpus.mjs
//
// The probe hands AppKit what macOS WebKit hands it — the text before the caret for ⌥⌫ (and after
// it, the run of characters that need context, for Thai, ideographs, kana and most emoji), the text
// after it for ⌥⌦ — and not the whole string: the two differ for a caret just after a decimal point
// ("1.5" from 2: the whole string gives 1, the text before it gives 0). WebKit then deletes whole
// graphemes only: an answer inside one (AppKit splits a flag, or a mark from the space before it, in
// a long text) moves to that grapheme's end, and when that leaves nothing to delete, ⌥⌫ takes the
// grapheme before the caret — done here as well. The desktop page agreed with the result on every
// case it was played on (docs/mobile/phase3/deletes-route.md).
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";

/** The strings, by class (NFC, as every row's text is). */
const TEXTS = {
  latin: [
    "hello", "hello world", "hello world foo", "The quick brown fox jumps over the lazy dog.", "foo, bar", "Hello, world!",
    "end.", "(parens) here", "[brackets]", "a;b", "x: y", "\"quoted\" text", "wait... what?!", "a—b c", "a–b", "a/b", "a\\b",
    "@user", "#tag", "$5", "%10", "^up", "&and", "*star*", "~tilde", "`code` here", "a|b", "<ok>", "{no}", "x=y+z!",
    "héllo wörld", "naïve café", "Ærøskøbing", "straße", "İstanbul", "ﬁne", "camelCase", "PascalCase", "HTTPServer", "iPhone 17",
  ],
  apostrophe: ["it's", "don't stop", "rock'n'roll", "it’s", "don’t stop", "'quoted'", "‘curly’ quotes", "dogs' bowls", "o'clock", "“double” quotes", "l'été"],
  hyphen: ["co-op", "a-b c", "well-known fact", "e-mail me", "-leading", "trailing-", "a--b", "x - y", "self-driving car"],
  underscore: ["snake_case", "__init__", "_private", "a_b_c d", "trailing_", "CONST_NAME = 1", "x _", "a _ b"],
  digits: [
    "1.5", "3.14159", "1,000", "1,000,000.50", "v1.2.3", "GPT-4o", "2026-11-26", "10:30 am", "$1.99", "50%", "1e10", "0x1F",
    "#42", "a1b2", "123abc", "abc123", "x 42", "42 x", "4.5 stars", "-3.5", "1/2", "3rd place", ".5", "x .5", "a.5", "$.99", "..5",
  ],
  urlPath: [
    "https://example.com/path?q=1", "www.apple.com", "foo@bar.com", "/usr/local/bin", "~/Code/file.txt", "C:\\Users\\x", "file.tar.gz",
    "../src/lib", "a.b.c", "see https://a.co now", "user.name@mail.example.org",
  ],
  symbols: [
    "Brand™", "Apple®", "© 2026", "x²", "H₂O", "½ cup", "20°C", "№5", "€5", "£10", "¥100", "§3", "•item", "a → b", "★ star",
    "♥ love", "✓ done", "x™ y", "Brand™ name", "™", "©", "®", "x ⭐⭐⭐", "x ™™", "x $$",
  ],
  chinese: ["中文测试文本", "我今天去商店买东西", "你好，世界", "中文 English 混合", "北京是中国的首都。", "数据库", "我爱你"],
  japanese: [
    "日本語のテキスト", "これはテストです", "東京タワーに行きました", "カタカナとひらがな", "Reactのコンポーネント", "今日は、いい天気ですね。",
    "ｶﾀｶﾅ", "ｱｲｳ abc", "東京", "すし",
  ],
  korean: ["안녕하세요 세계", "한국어 텍스트입니다", "대한민국", "abc한국어", "서울 2026"],
  thai: ["สวัสดีครับ", "ภาษาไทยง่ายนิดเดียว", "ประเทศไทย 123", "ไทย"],
  rtl: ["مرحبا بالعالم", "السلام عليكم", "שלום עולם", "עברית text", "abc مرحبا", "١٢٣ رقم"],
  emoji: [
    "😀", "x 😀", "😀 x", "Great job 👍", "hello world 😀", "😀😀", "x 😀😀", "x 😀😀😀", "x 😀😀😀😀", "😀😀 x", "x 😀😀 y",
    "👍🏽", "x 👍🏽", "x 👍🏽👍🏽", "👋🏿👋🏻👋", "x 👨‍👩‍👧‍👦", "👩‍💻 dev", "x 👨‍👩‍👧‍👦👩‍💻", "🏳️‍🌈 pride", "❤️ x", "x ❤️", "❤️‍🔥",
    "🇯🇵", "go 🇨🇦", "x 🇯🇵🇺🇸", "🇨🇦🇫🇷🇩🇪", "x 🏴󠁧󠁢󠁳󠁣󠁴󠁿", "1️⃣", "x 1️⃣2️⃣", "#️⃣ tag", "abc😀", "😀abc", "abc😀def", "a😀b😀c", "😀!", "!😀",
    "(😀)", "😀, 😀.", "hi😀!", "☺ x", "x ✌", "☀️ sun", "⭐ star", "x ⭐⭐", "©️ x", "ok ✅", "I ❤️ you", "done ✅✅", "abc😀 x",
    "x 😀😀a", "a 😀 b", "ab😀😀", "x 🙂🙂🙂", "x 👍🏽😀", "x 😀👍🏽", "'#️⃣", "x #️⃣",
  ],
  whitespace: [
    "a  b", "a   b   c", "  leading", "trailing  ", "\ttab", "a\tb", "a\t\tb", "a \t b", "a\nb", "a\n\nb", "line one\nline two",
    "a\n\n", " ", "a\u00a0b", "a\u2009b", "a\u3000b", "a\u200bb", "x \n y", "end \n", "x\u00adb", "x \u00ad",
  ],
};

/** Plus `mixed`: strings drawn at random (a fixed seed, so the file is reproducible) from these
 * pieces — every class above side by side, and the characters AppKit treats unlike ICU. */
const PIECES = [
  "a", "b", "Z", "hello", "Wörld", "é", "q\u0301", "1", "42", "3.5", "1,000", " ", "  ", "\t", "\n", ".", ",", ";", ":", "!", "?", "'", "’", "\"", "“", "-", "—", "–", "/", "\\", "(", ")", "[", "]", "{", "}", "_", "@", "#", "&", "*", "%",
  "$", "^", "=", "+", "<", ">", "|", "~", "`", "™", "©", "®", "°", "€", "£", "¥", "§", "¶", "•", "→", "★", "♥", "✓", "²", "½", "₂", "①", "Ⅻ",
  "😀", "🙂", "👍", "👍🏽", "👨‍👩‍👧‍👦", "👩‍💻", "❤️", "❤", "⭐", "☀️", "🇯🇵", "🇺🇸", "1️⃣", "#️⃣", "🏴󠁧󠁢󠁳󠁣󠁴󠁿", "✌️", "☺",
  "日本", "語", "の", "テキスト", "カタカナ", "ひらがな", "中文", "测试", "我", "한국어", "안녕", "ไทย", "สวัสดี", "مرحبا", "שלום", "、", "。", "「", "」", "ＡＢＣ", "１２３", "ｶﾀｶﾅ",
  "\u00a0", "\u2009", "\u3000", "\u200b", "\u200d", "\ufe0f", "\u00ad", "\ue000", "ﬁ", "ß", "İ",
];
let seed = 20261126;
const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
TEXTS.mixed = [];
while (TEXTS.mixed.length < 120) {
  let t = "";
  for (let j = 1 + Math.floor(rnd() * 6); j > 0; j--) t += PIECES[Math.floor(rnd() * PIECES.length)];
  t = t.normalize("NFC");
  if (!TEXTS.mixed.includes(t)) TEXTS.mixed.push(t);
}

/** The long regime: AppKit answers ⌥⌫ differently once the text before the caret is longer than
 * 256 UTF-16 units (and splits a flag on ⌥⌦ once the text after it is longer than 257), so every
 * string is played again after (⌥⌫) and before (⌥⌦) this filler. */
const FILL = ` ${"lorem ipsum dolor sit amet ".repeat(12)}`.slice(0, 299) + " ";

const GRAPHEMES = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const graphemeEnds = (t) => [...GRAPHEMES.segment(t)].map((g) => g.index + g.segment.length);
const strings = [];
const cases = [];
for (const [cls, list] of Object.entries(TEXTS))
  for (const text of list) {
    if (text !== text.normalize("NFC")) throw new Error(`not NFC: ${JSON.stringify(text)}`);
    const s = { cls, text, backward: [], forward: [] };
    strings.push(s);
    for (const at of [0, ...graphemeEnds(text)]) {
      if (at > 0) cases.push({ s, text, at, dir: "backward" });
      if (at < text.length) cases.push({ s, text, at, dir: "forward" });
    }
  }
for (const s of [...strings]) {
  const before = { cls: s.cls, text: s.text, pad: "before", backward: [], forward: [] };
  const after = { cls: s.cls, text: s.text, pad: "after", backward: [], forward: [] };
  strings.push(before, after);
  const b = FILL + s.text;
  for (const at of graphemeEnds(b).filter((x) => x > FILL.length)) cases.push({ s: before, text: b, at, dir: "backward" });
  const a = s.text + FILL;
  for (const at of [0, ...graphemeEnds(a)].filter((x) => x < s.text.length)) cases.push({ s: after, text: a, at, dir: "forward" });
}
for (const c of cases) c.q = { text: c.text, at: c.at, dir: c.dir };
const probe = new URL("./mac-word-probe.swift", import.meta.url).pathname;
const out = JSON.parse(execFileSync("swift", [probe], { input: JSON.stringify(cases.map((c) => c.q)), maxBuffer: 1 << 28 }).toString());
if (out.results.length !== cases.length) throw new Error("the probe answered a different number of cases");
/** WebKit's step from AppKit's answer to what it deletes: whole graphemes only (see the header). */
const settle = (c, r) => {
  const ends = [0, ...graphemeEnds(c.text)];
  const up = ends.find((x) => x >= r) ?? c.text.length;
  if (c.dir === "forward") return up;
  return up < c.at ? up : ends.filter((x) => x < c.at).pop() ?? 0;
};
cases.forEach((c, i) => {
  const r = settle(c, out.results[i]);
  // A third element: AppKit was shown text AFTER the caret too (a dictionary or ideographic run
  // the caret sits inside) — the one thing macWordRange does not see.
  if (c.dir === "backward") c.s.backward.push(out.context[i] > 0 ? [c.at, r, 1] : [c.at, r]);
  else c.s.forward.push([c.at, r]);
});
for (const s of strings) {
  if (s.pad === "before") delete s.forward;
  if (s.pad === "after") delete s.backward;
}
const fixture = {
  _doc: "The Mac's ⌥⌫ / ⌥⌦ word, measured: for each string, `backward` is [caret, the start of the word ⌥⌫ removes] and `forward` is [caret, the end of the word ⌥⌦ removes], every caret at a grapheme boundary; a third element `1` marks a ⌥⌫ for which WebKit showed AppKit the run of context characters after the caret too (Thai, ideographs, kana, most emoji). An entry with `pad` is that string after (`before`: ⌥⌫ only) or before (`after`: ⌥⌦ only) the 300-unit `fill`, its carets counted in the padded text: AppKit answers differently past 256 units. Each answer is AppKit's -[NSAttributedString nextWordFromIndex:forward:] — the call macOS WebKit's ⌥⌫ / ⌥⌦ make (WebCore's findNextWordFromIndex) — on the text before the caret (⌥⌫) or after it (⌥⌦), as WebKit hands it. Written by scripts/mac-word-corpus.mjs with scripts/mac-word-probe.swift; never edit it by hand. editKeys.test.ts runs macWordRange over every case (Node's ICU) and qa section 19 does the same in the mobile page's WebKit (the system ICU) and plays a sample on the desktop page natively.",
  probe: { os: out.os, call: "-[NSAttributedString nextWordFromIndex:forward:] on the text before the caret (⌥⌫) or after it (⌥⌦)" },
  cases: cases.length,
  fill: FILL,
  strings,
};
const dest = new URL("../src/lib/macWordBreaks.fixture.json", import.meta.url);
writeFileSync(dest, JSON.stringify(fixture, null, 0).replace(/\{"cls"/g, '\n{"cls"') + "\n");
console.log(`${cases.length} cases over ${strings.length} strings (${out.os}) → ${dest.pathname}`);
