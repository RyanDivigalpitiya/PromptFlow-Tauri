// The corpus that judges `macWordRange` (src/lib/editKeys.ts): the Mac's own ⌥⌫ / ⌥⌦, for every
// string below at every UTF-16 offset — ⌥⌫ from each but the first, ⌥⌦ from each but the last —
// short, and again after (⌥⌫) and before (⌥⌦) a 300-unit filler. Writes
// src/lib/macWordBreaks.fixture.json, which editKeys.test.ts and qa (section 19) read, and
// src/lib/macWordContext.ts, the Line_Break table `macWordRange` reads. Run it on a Mac with
// Playwright's WebKit installed (`npx playwright install webkit`, as for qa); it touches nothing
// but those two files:
//
//   node scripts/mac-word-corpus.mjs
//
// The Mac's answer has three parts, and each is measured at its source:
//   1. WebKit's caret positions — the macOS WebKit's own, walked with Selection.modify("move",
//      "forward", "character") in Playwright's WebKit, the engine of qa's desktop page. A caret is
//      never inside a surrogate pair or a cluster: an offset that is not one of them is moved to
//      the next one first (WebCore's VisiblePosition::canonicalPosition).
//   2. AppKit's word, asked of AppKit by scripts/mac-word-probe.swift on the text macOS WebKit
//      hands it (the text before the caret for ⌥⌫, with the context run after it for Thai, Lao,
//      Khmer, Myanmar, ideographs and kana; the text after it for ⌥⌦).
//   3. WebKit's step from AppKit's answer to what it deletes: the answer is moved to the next caret
//      position (the same canonicalisation), and when that leaves nothing, the key takes one caret
//      position (TypingCommand: `selection.modify(extend, …, character)` for a kill-ring delete).
// qa's desktop page plays a spread sample of the result natively, and the review played every
// case of its own corpora (docs/mobile/phase3/deletes-route.md).
import { createRequire } from "node:module";
import { execFileSync, execSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";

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
  chinese: ["中文测试文本", "我今天去商店买东西", "你好，世界", "中文 English 混合", "北京是中国的首都。", "数据库", "我爱你", "用Python写代码"],
  japanese: [
    "日本語のテキスト", "これはテストです", "東京タワーに行きました", "カタカナとひらがな", "Reactのコンポーネント", "今日は、いい天気ですね。",
    "ｶﾀｶﾅ", "ｱｲｳ abc", "東京", "すし", "人々は時々",
  ],
  korean: ["안녕하세요 세계", "한국어 텍스트입니다", "대한민국", "abc한국어", "서울 2026", "ᄒᆞᆫ글 ᄀᆞᆯ", "x ᄀᆞᆯᄒᆞ"],
  thai: ["สวัสดีครับ", "ภาษาไทยง่ายนิดเดียว", "ประเทศไทย 123", "ไทย", "ใช้iPhoneรุ่นใหม่", "น้ำแข็ง"],
  /** Line_Break SA scripts beyond Thai, and Brahmic clusters: Myanmar's kinzi and medials (WebKit's
   * caret clusters are not ICU's), Khmer, Lao, Devanagari conjuncts, a virama before another script. */
  sa: [
    "မင်္ဂလာပါ", "ကျေးဇူးတင်ပါတယ်", "ရန်ကုန်မြို့", "မင်္ဂလာပါ ကျေးဇူးတင်ပါတယ် ရန်ကုန်မြို့", "hi ရန်ကုန်မြို့ ok", "abရန်ကုန်မြို့cd", "ဥဦက္က７１６３ ",
    "សួស្តីពិភពលោក", "ភាសាខ្មែរ", "ສະບາຍດີຫຼາຍ", "ພາສາລາວ", "नमस्ते दुनिया", "क्षत्रिय", "क्ア", "বাংলা ভাষা", "தமிழ் மொழி", "ශ්‍රී ලංකා", "བོད་ཡིག",
  ],
  /** Letters outside the BMP: past 256 units AppKit's window starts INSIDE the first one. */
  astral: [
    "𝐇𝐞𝐥𝐥𝐨 𝐰𝐨𝐫𝐥𝐝", "𝘛𝘩𝘪𝘴 𝘪𝘴 𝘪𝘵𝘢𝘭𝘪𝘤", "𝕯𝖔𝖚𝖇𝖑𝖊", "𐌲𐌿𐍄𐌹𐍃𐌺", "𐐔𐐯𐑅𐐨𐑉𐐯𐐻", "𞤀𞤣𞤤𞤢𞤥", "𓅊𓆖𓅔𓋳𓀵𓂲",
    "𠮷野家", "𩸽", "x 𝐀𝐁𝐂 bold", "𝐁𝐨𝐥𝐝 𝐭𝐢𝐭𝐥𝐞 then text", "(𝐇𝐞) x",
  ],
  /** U+202F (narrow no-break space — Apple's time format, French numbers and punctuation): ICU's
   * ExtendNumLet, but AppKit's long-text window ends at it. And its neighbours. */
  nnbsp: [
    "1\u202f234\u202f567", "10:30\u202fAM", "Bonjour\u202f!", "«\u202fBonjour\u202f»", "Total\u202f: 1\u202f234\u202f567", "Prénom\u202f; nom",
    "le 12\u00a0mars", "1\u00a0000\u00a0000", "a\u202fb c", "x\u0301\u202f!", "a\u203f b", "a_\u202f!",
  ],
  rtl: ["مرحبا بالعالم", "السلام عليكم", "שלום עולם", "עברית text", "abc مرحبا", "١٢٣ رقم"],
  emoji: [
    "😀", "x 😀", "😀 x", "Great job 👍", "hello world 😀", "😀😀", "x 😀😀", "x 😀😀😀", "x 😀😀😀😀", "😀😀 x", "x 😀😀 y",
    "👍🏽", "x 👍🏽", "x 👍🏽👍🏽", "👋🏿👋🏻👋", "x 👨‍👩‍👧‍👦", "👩‍💻 dev", "x 👨‍👩‍👧‍👦👩‍💻", "🏳️‍🌈 pride", "❤️ x", "x ❤️", "❤️‍🔥",
    "🇯🇵", "go 🇨🇦", "x 🇯🇵🇺🇸", "🇨🇦🇫🇷🇩🇪", "x 🏴󠁧󠁢󠁳󠁣󠁴󠁿", "1️⃣", "x 1️⃣2️⃣", "#️⃣ tag", "abc😀", "😀abc", "abc😀def", "a😀b😀c", "😀!", "!😀",
    "(😀)", "😀, 😀.", "hi😀!", "☺ x", "x ✌", "☀️ sun", "⭐ star", "x ⭐⭐", "©️ x", "ok ✅", "I ❤️ you", "done ✅✅", "abc😀 x",
    "x 😀😀a", "a 😀 b", "ab😀😀", "x 🙂🙂🙂", "x 👍🏽😀", "x 😀👍🏽", "'#️⃣", "x #️⃣", "🏃🏼‍♂️ run", "x 🧑🏽‍🚀", "👁️‍🗨️ eye", "🏴‍☠️ x", "x 🐦‍🔥",
    "🇺🇳🇪🇺 x", "x 🇻🇴 y",
  ],
  whitespace: [
    "a  b", "a   b   c", "  leading", "trailing  ", "\ttab", "a\tb", "a\t\tb", "a \t b", "a\nb", "a\n\nb", "line one\nline two",
    "a\n\n", " ", "a\u00a0b", "a\u2009b", "a\u3000b", "a\u200bb", "x \n y", "end \n", "x\u00adb", "x \u00ad",
    "one\u2028two", "one\u2029two", "x\ufeffy z", "a\u2060b c", "a\u200cb", "a\u200db", " \u0301abc", "x \u0301",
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
  "\u202f", "𝐇𝐞", "𝐀", "𓅊", "𐐔𐐯", "𠮷", "မင်္ဂ", "ကျေး", "သ", "ស្តី", "ລາວ", "क्ष", "\ufeff", "\u2028",
];
let seed = 20261126;
const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
TEXTS.mixed = [];
while (TEXTS.mixed.length < 160) {
  let t = "";
  for (let j = 1 + Math.floor(rnd() * 6); j > 0; j--) t += PIECES[Math.floor(rnd() * PIECES.length)];
  t = t.normalize("NFC");
  if (!TEXTS.mixed.includes(t)) TEXTS.mixed.push(t);
}

/** The long regime: AppKit searches a window of the text, not the whole of it, once more than 256
 * UTF-16 units precede the caret (⌥⌫) or follow it (⌥⌦), so every string is played again after
 * (⌥⌫) and before (⌥⌦) this filler. */
const FILL = ` ${"lorem ipsum dolor sit amet ".repeat(12)}`.slice(0, 299) + " ";

const strings = [];
for (const [cls, list] of Object.entries(TEXTS))
  for (const text of list) {
    if (text !== text.normalize("NFC")) throw new Error(`not NFC: ${JSON.stringify(text)}`);
    strings.push({ cls, text, full: text, shift: 0 });
    strings.push({ cls, text, pad: "before", full: FILL + text, shift: FILL.length });
    strings.push({ cls, text, pad: "after", full: text + FILL, shift: 0 });
  }

// ---- 1. WebKit's caret positions (Playwright's WebKit, as qa resolves it) ----
const require = createRequire(import.meta.url);
const candidates = [];
const consider = (spec) => {
  try {
    candidates.push(require(spec));
  } catch {
    // not installed there
  }
};
consider("playwright");
try {
  consider(`${execSync("npm root -g").toString().trim()}/playwright`);
} catch {
  // no global npm root
}
try {
  const found = execSync("find ~/.npm/_npx -maxdepth 3 -type d -name playwright").toString().trim();
  for (const p of found ? found.split("\n") : []) consider(p);
} catch {
  // no npx cache
}
const pw = candidates.find((c) => {
  try {
    return existsSync(c.webkit.executablePath());
  } catch {
    return false;
  }
});
if (!pw) throw new Error("Playwright's WebKit not found — run `npx playwright install webkit`");
const browser = await pw.webkit.launch();
const webkit = `WebKit ${browser.version()} (Playwright)`;
const page = await browser.newPage();
// The row editor's own text setting (styles.css .node-text-wrap / .node-editor).
await page.setContent(`<div id="e" contenteditable="true" style="white-space:pre-wrap;overflow-wrap:anywhere;font:16px -apple-system, BlinkMacSystemFont, system-ui;width:900px"></div>`);
const stopsOf = await page.evaluate((texts) => {
  const e = document.getElementById("e");
  const s = getSelection();
  const off = () => {
    const q = document.createRange();
    q.setStart(e, 0);
    q.setEnd(s.focusNode, s.focusOffset);
    return q.toString().length;
  };
  return texts.map((t) => {
    // A text that ends in a newline gets the row editor's sentinel <br>, without which WebKit
    // has no caret position after that newline (caret.ts, pointAtOffset).
    e.textContent = t;
    if (t.endsWith("\n")) e.appendChild(document.createElement("br"));
    e.focus();
    const r = document.createRange();
    r.setStart(e.firstChild ?? e, 0);
    r.collapse(true);
    s.removeAllRanges();
    s.addRange(r);
    const pos = [0];
    for (let k = 0; k <= t.length; k++) {
      s.modify("move", "forward", "character");
      const o = off();
      if (o <= pos[pos.length - 1]) break;
      pos.push(o);
    }
    return pos;
  });
}, strings.map((s) => s.full));
await browser.close();
// A text that ENDS in U+2028 / U+2029 has no caret position after it: WebKit moves a caret asked
// for there back before the separator (measured), so its walk ends one short.
strings.forEach((s, k) => {
  s.stops = stopsOf[k];
  const end = s.stops[s.stops.length - 1];
  if (end !== s.full.length && !(end === s.full.length - 1 && /[\u2028\u2029]$/.test(s.full))) throw new Error(`the caret walk stopped short in ${JSON.stringify(s.full)}`);
});

// ---- 2. AppKit's word, from the caret WebKit puts there ----
/** The next caret position at or after `x` — where WebKit puts a caret asked for at `x` — or,
 * past the last one, the last (WebCore's VisiblePosition::canonicalPosition). */
const up = (st, x) => st.find((p) => p >= x) ?? st[st.length - 1];
const cases = [];
for (const s of strings) {
  const L = s.full.length;
  for (let at = 0; at <= L; at++) {
    // Short strings at every offset (inside a cluster too); a padded one in its own text (a ⌥⌫
    // after the filler, a ⌥⌦ before it).
    const own = s.pad === "before" ? at > FILL.length : s.pad === "after" ? at < s.text.length : true;
    // A padded string at its caret positions only: the offsets inside a cluster are the short
    // string's to judge, and the filler does not change where WebKit moves them.
    if (!own || (s.pad && !s.stops.includes(at))) continue;
    const a = up(s.stops, at);
    if (at > 0 && s.pad !== "after") cases.push({ s, at, a, dir: "backward" });
    if (at < L && s.pad !== "before") cases.push({ s, at, a, dir: "forward" });
  }
}
const probe = new URL("./mac-word-probe.swift", import.meta.url).pathname;
const units = (t) => Array.from({ length: t.length }, (_, k) => t.charCodeAt(k));
const out = JSON.parse(execFileSync("swift", [probe], { input: JSON.stringify(cases.map((c) => ({ units: units(c.s.full), at: c.a, dir: c.dir }))), maxBuffer: 1 << 30 }).toString());
if (out.results.length !== cases.length) throw new Error("the probe answered a different number of cases");
const ctx = JSON.parse(execFileSync("swift", [probe, "context"], { maxBuffer: 1 << 24 }).toString());

// ---- 3. WebKit's step from AppKit's answer to what it deletes ----
for (const s of strings) {
  s.backward = [];
  s.forward = [];
}
cases.forEach((c, i) => {
  const st = c.s.stops;
  const raw = out.results[i];
  let r = up(st, raw);
  if (c.dir === "backward") {
    if (r >= c.a) r = [...st].reverse().find((p) => p < c.a) ?? 0;
    c.s.backward.push(r === raw ? [c.at, r] : [c.at, r, raw]);
  } else {
    // No caret position after it (a trailing U+2028 / U+2029): nothing to take (measured).
    if (r <= c.a) r = st.find((p) => p > c.a) ?? c.a;
    c.s.forward.push(r === raw ? [c.at, r] : [c.at, r, raw]);
  }
});

const fixture = {
  _doc: "The Mac's ⌥⌫ / ⌥⌦, measured: for each string, `backward` is [caret, the start of the range ⌥⌫ removes] and `forward` is [caret, the end of the range ⌥⌦ removes], from every UTF-16 offset; a third element is AppKit's own answer when WebKit moved it (see below). `inside` lists the offsets that are NOT WebKit caret positions (inside a surrogate pair or a cluster, or after a trailing U+2028 / U+2029): a caret asked for there is moved to the next caret position first (past the last one, to the last), and so is AppKit's answer; when that leaves nothing to remove, the key takes one caret position. An entry with `pad` is that string after (`before`: ⌥⌫ only) or before (`after`: ⌥⌦ only) the 300-unit `fill`, its offsets counted in the padded text: AppKit searches a window of the text, not the whole of it, past 256 units. AppKit's answer is -[NSAttributedString nextWordFromIndex:forward:] — the call macOS WebKit's ⌥⌫ / ⌥⌦ make (WebCore's findNextWordFromIndex) — on the text before the caret (⌥⌫, with the context run after it for Line_Break SA / ID / CJ) or after it (⌥⌦), as WebKit hands it; the caret positions are macOS WebKit's own (Selection.modify by character). Written by scripts/mac-word-corpus.mjs with scripts/mac-word-probe.swift; never edit it by hand. editKeys.test.ts runs macWordRange over every case (Node's ICU) and qa section 19 does the same in the mobile page's WebKit (the system ICU), checks the mobile page's own caret positions against `inside`, and plays a sample on the desktop page natively.",
  probe: { os: out.os, icu: ctx.icu, webkit, call: "-[NSAttributedString nextWordFromIndex:forward:] on the text before the caret (⌥⌫) or after it (⌥⌦)" },
  cases: cases.length,
  fill: FILL,
  strings: strings.map((s) => {
    const inside = [];
    const set = new Set(s.stops);
    for (let k = 1; k <= s.full.length; k++) if (!set.has(k)) inside.push(k);
    const e = { cls: s.cls, text: s.text };
    if (s.pad) e.pad = s.pad;
    e.inside = inside;
    if (s.pad !== "after") e.backward = s.backward;
    if (s.pad !== "before") e.forward = s.forward;
    return e;
  }),
};
const dest = new URL("../src/lib/macWordBreaks.fixture.json", import.meta.url);
writeFileSync(dest, JSON.stringify(fixture, null, 0).replace(/\{"cls"/g, '\n{"cls"') + "\n");

// The Line_Break table macWordRange reads: WebCore's requiresContextForWordBoundary, from this Mac's ICU.
const hex = (n) => n.toString(16);
const table = ctx.ranges.map(([a, b]) => (a === b ? hex(a) : `${hex(a)}-${hex(b)}`)).join(",");
const ts = `/** WebCore's \`requiresContextForWordBoundary\` (TextBoundaries.h): the code points whose ICU
 * Line_Break is SA, ID or CJ — Thai, Lao, Khmer, Myanmar, ideographs, kana, most emoji. Before ⌥⌫
 * after one of them, macOS WebKit shows AppKit the run of them after the caret too.
 *
 * GENERATED by scripts/mac-word-corpus.mjs (the probe's \`context\` mode) from ICU ${ctx.icu} on
 * ${ctx.os}; never edit it by hand. Hex code point ranges, "first-last" or "single". */
export const MAC_WORD_CONTEXT = "${table}";
`;
writeFileSync(new URL("../src/lib/macWordContext.ts", import.meta.url), ts);
console.log(`${cases.length} cases over ${strings.length} strings (${out.os}, ${webkit}, ICU ${ctx.icu}) → ${dest.pathname}`);
