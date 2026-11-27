# ⌥⌫ / ⌘⌫ on iPadOS — why the mobile claim splices in the model

The design (design-p3 §5.2) ran the Mac's modified deletes through WebCore: `Selection.modify("extend", …, "word" | "lineboundary")`, then `execCommand("delete")`, on the evidence of a probe in Playwright's macOS WebKit (P2), where that route gives exactly the Mac's text and caret. Built that way at C6, it failed in the iPad simulator, on 8 of the 11 deletes fixtures. Two facts of iOS WebKit, measured there, are why `src/lib/editKeys.ts` does not use it.

| fact | what it does to the route | what the claim does instead |
|---|---|---|
| `execCommand("delete")` SMART-deletes in iOS WebKit | every word or selection it removed took a neighbouring space too: `hello world foo` ⌥⌫ → `hello world` (the Mac: `hello world `); `hello world` with [0,5] ⌘⌫ → `world` (the Mac: ` world`); `- one\n- two` ⌥⌫ → `- one\n-` | the range is removed by the editor's own model splice (a row's `commitText`, the template body's `commit`), or in the note and the name field by `setRangeText` and an `input` event — never `execCommand("delete")` |
| iOS WebCore breaks WORDS with ICU's rules, the Mac's with AppKit's | `modify("extend", "backward", "word")` from the end of `x 😀😀` reaches 0 (ICU: an emoji is no word), where the Mac's ⌥⌫ leaves `x `; the other fixtures of C6 happened to agree, and the review (R6) found many that do not — see *The word, at scale* below | `macWordRange` works the word out in the page the way AppKit does, and a corpus of AppKit's own answers judges it (below) |
| a LINE edge is layout, and iOS's agrees with the Mac's | `modify("extend", …, "lineboundary")` reached each fixture's line start (`line one\nline two` from 17 → 9) | kept: the claim reads that edge back through the editor's own offset mapping |

## The evidence

- **The route as designed, in the simulator** (C6's first build, `sim-phase3-check.sh`, `deletes` gating — its `parity.txt`, the deletes rows):

```
FAIL: deletes · del-word {"text": "hello world", "sel": [11, 11], "want": {"text": "hello world ", "caret": [12, 12]}}
ok: deletes · del-line {"text": "", "sel": [0, 0], "want": {"text": "", "caret": [0, 0]}}
FAIL: deletes · del-punct {"text": "foo,", "sel": [4, 4], "want": {"text": "foo, ", "caret": [5, 5]}}
FAIL: deletes · del-hyphen {"text": "a-b", "sel": [3, 3], "want": {"text": "a-b ", "caret": [4, 4]}}
FAIL: deletes · del-accent {"text": "héllo", "sel": [5, 5], "want": {"text": "héllo ", "caret": [6, 6]}}
FAIL: deletes · del-emoji {"text": "", "sel": [0, 0], "want": {"text": "x ", "caret": [2, 2]}}
FAIL: deletes · del-range {"text": "world", "sel": [0, 0], "want": {"text": " world", "caret": [0, 0]}}
FAIL: deletes · del-prompt-line {"text": "line one\n", "sel": [8, 8], "want": {"text": "line one\n", "caret": [9, 9]}}
FAIL: deletes · del-md-inline {"text": "- one\n-", "sel": [7, 7], "want": {"text": "- one\n- ", "caret": [8, 8]}}
ok: deletes · del-md-cross {"text": "- - two", "sel": [2, 2], "want": {"text": "- - two", "caret": [2, 2]}}
ok: deletes · del-fwd-ctrl-d {"text": "ac", "sel": [1, 1], "want": {"text": "ac", "caret": [1, 1]}}
```

- **The probe** (a temporary debug build of that route, every claimed delete logged through `log_msg`: the selection before, after `modify`, after `execCommand`, and the text left; read from the run's `app-log-all.txt`). `o1` is WebCore's range and is the Mac's but for the emoji; `o2` shows the extra character smart delete took:

```
PFPROBE {"ed":{"dir":"backward","granularity":"word","command":"delete"},"o0":{"start":15,"end":15},"o1":{"start":12,"end":15},"o2":{"start":11,"end":11},"after":"hello world"}
PFPROBE {"ed":{"dir":"backward","granularity":"lineboundary","command":"delete"},"o0":{"start":15,"end":15},"o1":{"start":0,"end":15},"o2":{"start":0,"end":0},"after":""}
PFPROBE {"ed":{"dir":"backward","granularity":"word","command":"delete"},"o0":{"start":8,"end":8},"o1":{"start":5,"end":8},"o2":{"start":4,"end":4},"after":"foo,"}
PFPROBE {"ed":{"dir":"backward","granularity":"word","command":"delete"},"o0":{"start":5,"end":5},"o1":{"start":4,"end":5},"o2":{"start":3,"end":3},"after":"a-b"}
PFPROBE {"ed":{"dir":"backward","granularity":"word","command":"delete"},"o0":{"start":11,"end":11},"o1":{"start":6,"end":11},"o2":{"start":5,"end":5},"after":"héllo"}
PFPROBE {"ed":{"dir":"backward","granularity":"word","command":"delete"},"o0":{"start":6,"end":6},"o1":{"start":0,"end":6},"o2":{"start":0,"end":0},"after":""}
PFPROBE {"ed":{"dir":"backward","granularity":"lineboundary","command":"delete"},"o0":{"start":0,"end":5},"o1":{"start":0,"end":5},"o2":{"start":0,"end":0},"after":"world"}
PFPROBE {"ed":{"dir":"backward","granularity":"lineboundary","command":"delete"},"o0":{"start":17,"end":17},"o1":{"start":9,"end":17},"o2":{"start":8,"end":8},"after":"line one\n"}
PFPROBE {"ed":{"dir":"backward","granularity":"word","command":"delete"},"o0":{"start":11,"end":11},"o1":{"start":8,"end":11},"o2":{"start":7,"end":7},"after":"- one\n-"}
```

- **The route as built** (C6, model splice): all 11 simulator fixtures equal the desktop's result, and qa's section 19 plays all 12 (the soft-wrap one included) on the mobile and the desktop page, and the note, the template body and its name field, with the same result on both.

## The word, at scale (review R6)

C6's first `macWordRange` treated every run of adjoining word-like segments as one word and every emoji as a word, both fitted to the one emoji fixture. The review measured the desktop page against it on ordinary strings and it disagreed on 11 of 11: `日本語のテキスト` ⌥⌫ removed the whole run where the Mac removes `テキスト`, `x 😀` kept `x ` where the Mac removes everything, `Brand™` lost the whole word where the Mac removes the `™`. So the Mac's word was measured at its source and the function rebuilt against that.

- **The source.** On the Mac, WebKit's ⌥⌫ / ⌥⌦ (`deleteWordBackward:` / `deleteWordForward:`) find the word with WebCore's `findNextWordFromIndex`, which calls AppKit's `-[NSAttributedString nextWordFromIndex:forward:]` on the text WebCore's iterator gathered: the text before the caret for ⌥⌫ (with, when the character before the caret needs context — Line_Break SA, ID, NS or CJ — the run of such characters after it), the text after it for ⌥⌦. `scripts/mac-word-probe.swift` makes that call with that text (no window, no event), and `scripts/mac-word-corpus.mjs` asks it about every grapheme boundary of 361 strings — Latin words and punctuation, apostrophes, hyphens, underscores, digits and decimals, URLs and paths, symbols, Chinese, Japanese, Korean, Thai, Arabic and Hebrew, every emoji shape, whitespace, and 120 random mixes — short, and again after (⌥⌫) and before (⌥⌦) a 300-unit filler: 8,552 carets, written to `src/lib/macWordBreaks.fixture.json` (macOS 26.4.1, build 25E253).
- **The probe is the Mac.** Every one of the 8,552 carets was also played natively on qa's desktop page (Playwright's WebKit 26.5, its own ⌥⌫ / ⌥⌦), and every one removed exactly the corpus's range. Two things were needed for that and are in the probe and the generator: AppKit is handed the one-sided text, not the whole string (the whole string answers differently for a caret just after a decimal point: `1.5` from 2 gives 1, the text before it gives 0, and the desktop removes `1.`); and WebKit deletes whole graphemes, so an answer AppKit gives inside one (in a long text it splits a flag, or a mark from the space before it) moves to that grapheme's end, and ⌥⌫ takes the grapheme before the caret when that leaves nothing.
- **What AppKit does**, as `macWordRange` now reproduces it (`src/lib/editKeys.ts`): it steps back over non-word code UNITS — whitespace and newlines, punctuation but `_`, and U+200B; everything else, symbols, emoji, marks, format and private-use characters included, is a word character (measured for every code point to U+2FFFF) — then takes the ICU word boundary before that point, moved first to its code point's start (so a caret after an astral emoji such as 😀 lands one emoji further back: `x 😀` loses everything, `x 😀😀😀` loses two); if that boundary opens a non-word unit it goes on; and a decimal point directly before a digit belongs to the number (`x .5` loses `.5`). One word only: a dictionary word of Thai or CJK is a word on its own, never the run. Past 256 units before the caret it answers ⌥⌫ a little differently: a mark or format character after whitespace starts a word of its own, and an astral character after whitespace with no whitespace after it is the word itself.
- **Judged where it runs.** vitest runs `macWordRange` over all 8,552 under Node's ICU; qa's section 19 runs it over all of them in the mobile page's WebKit (the system ICU, as the iPad's is), and replays every 53rd natively on the desktop page; the simulator's deletes group played the review's strings (`del-emoji-one` … `del-fwd-emoji-mid`) through the real claim and the iPad's own ICU, every one = desktop (`target/sim-phase3-check/20261126-201455`).
- **The one class it does not reproduce** is a named divergence (docs/mobile/ipad-parity.md): ⌥⌫ from INSIDE a Thai or CJK word with more than 256 units before the caret. There AppKit reads the text after the caret too and answers from its own dictionary (`…我今天去商店买东西` from 8 removes `买东`; `macWordRange` removes `东`); 17 of the corpus's 213 such carets differ, the other 196 match, and every one with fewer than 257 units before the caret matches.

## ⌘⌦ and ⌃⌥⌫ (review R7)

The design took ⌘⌦ to be the Mac's delete to the end of the line. It is not: AppKit's key bindings give ⌘⌦ and ⇧⌘⌦ `noop:` (`interpretKeyEvents:` on synthetic NSEvents in-process; `StandardKeyBinding.dict` has no entry for it), and the desktop page leaves the text and any selection as they were. So the mobile claim takes the key and removes nothing (`granularity: "none"` in `lib/editKeys.ts`); a markdown prompt's delete across a line runs before it on both platforms, so ⌘⌦ at a prompt line's end still joins the two lines, as the desktop page does. The same bindings give ⌃⌥⌫ `deleteWordBackward:`, so the claim gives it ⌥⌫'s word. Their fixtures — `del-fwd-*`, `del-note-*`, `del-ctrl-alt` — are played by qa on both pages and by the simulator's deletes group, and every one equalled the desktop's result there (`target/sim-phase3-check/20261126-201455`).
