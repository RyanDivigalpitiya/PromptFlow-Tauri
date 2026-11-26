# ⌥⌫ / ⌘⌫ on iPadOS — why the mobile claim splices in the model

The design (design-p3 §5.2) ran the Mac's modified deletes through WebCore: `Selection.modify("extend", …, "word" | "lineboundary")`, then `execCommand("delete")`, on the evidence of a probe in Playwright's macOS WebKit (P2), where that route gives exactly the Mac's text and caret. Built that way at C6, it failed in the iPad simulator, on 8 of the 11 deletes fixtures. Two facts of iOS WebKit, measured there, are why `src/lib/editKeys.ts` does not use it.

| fact | what it does to the route | what the claim does instead |
|---|---|---|
| `execCommand("delete")` SMART-deletes in iOS WebKit | every word or selection it removed took a neighbouring space too: `hello world foo` ⌥⌫ → `hello world` (the Mac: `hello world `); `hello world` with [0,5] ⌘⌫ → `world` (the Mac: ` world`); `- one\n- two` ⌥⌫ → `- one\n-` | the range is removed by the editor's own model splice (a row's `commitText`, the template body's `commit`), or in the note and the name field by `setRangeText` and an `input` event — never `execCommand("delete")` |
| iOS WebCore breaks WORDS with ICU's rules, the Mac's with AppKit's | `modify("extend", "backward", "word")` from the end of `x 😀😀` reaches 0 (ICU: an emoji is no word), where the Mac's ⌥⌫ leaves `x `; every other fixture's word range was the Mac's | `macWordRange` works the word out in the page: ICU's word-like segments (`Intl.Segmenter`) and an emoji or a flag counted as a word, adjoining ones as one; vitest judges it against every ⌥⌫ fixture's DESKTOP result |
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
