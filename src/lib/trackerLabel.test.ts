import { describe, expect, it } from "vitest";
import { adjustRangesForEdit } from "./bold";
import { carryLabelSelection, firstLineEnd, hasBreak, labelAdoption, labelInput, labelSplice, oneLine, type LabelModel } from "./trackerLabel";
import { trackerLabelOf } from "./trackerPane";

// A tracker label's edit (the Project Tracker plan's D14, steps 4.1 and 4.2): the first line spliced into the
// node's whole text with the rest kept byte for byte, the three run arrays carried through the splice, a
// pasted text made one line, the adoption of a record made elsewhere and the selection carried through it.
// qa section 30 drives the editor itself (`components/TrackerLabel.tsx`) and reads what it sends.

const model = (text: string, bold: number[] = [], italic: number[] = [], underline: number[] = []): LabelModel => ({ text, bold, italic, underline });

describe("firstLineEnd", () => {
  it("is the first newline, or the text's length", () => {
    expect(firstLineEnd("Apollo\nits second line")).toBe(6);
    expect(firstLineEnd("Solo")).toBe(4);
    expect(firstLineEnd("")).toBe(0);
    expect(firstLineEnd("\nsecond")).toBe(0);
  });
});

describe("labelSplice (D14: the first line spliced, the rest kept)", () => {
  it("keeps every later line byte for byte and moves the runs that sit in them", () => {
    // "Apollo" 0–6, "\n" 6, "line two" 7–15, "\n" 15, "line three" 16–26. Bold on the name, italic on "line"
    // of the second line, underline from inside the name across the break into the second line.
    const m = model("Apollo\nline two\nline three", [0, 6], [7, 4], [3, 10]);
    const typed = labelSplice(m, "Apollo X");
    expect(typed.text).toBe("Apollo X\nline two\nline three");
    // Typed at the bold run's END: since Ryan's 2026-12-14 rule the outliner's editor continues the style before
    // the caret, so the label's splice does too — " X" goes in bold ([0, 6] under the old rule, which never
    // extended a run at its end). The label still MAKES no style: it only carries the runs the text has.
    expect(typed.bold).toEqual([0, 8]);
    // Later lines' runs move by the two units inserted; none is dropped.
    expect(typed.italic).toEqual([9, 4]);
    // Typed strictly inside the underline (it runs on over the break): the insertion inherits it.
    expect(typed.underline).toEqual([3, 12]);

    const cut = labelSplice(m, "pollo");
    expect(cut.text).toBe("pollo\nline two\nline three");
    expect(cut.bold).toEqual([0, 5]);
    expect(cut.italic).toEqual([6, 4]);
    expect(cut.underline).toEqual([2, 10]);

    const renamed = labelSplice(m, "Borealis");
    expect(renamed.text.slice(firstLineEnd(renamed.text))).toBe("\nline two\nline three");
    expect(renamed.italic).toEqual([9, 4]);
  });

  it("is the outliner's own adjustment of the whole text, run by run", () => {
    const m = model("Name here\nnotes: **keep**\n- a\n- b", [0, 4, 17, 4], [10, 5], [0, 30]);
    for (const next of ["Name", "A name here", "Name here!", "", "N", "Nme here", "Name  here"]) {
      const s = labelSplice(m, next);
      const whole = next + m.text.slice(firstLineEnd(m.text));
      expect(s.text).toBe(whole);
      expect(s.bold).toEqual(adjustRangesForEdit(m.bold, m.text, whole));
      expect(s.italic).toEqual(adjustRangesForEdit(m.italic, m.text, whole));
      expect(s.underline).toEqual(adjustRangesForEdit(m.underline, m.text, whole));
    }
  });

  it("reads an edit where the label's editor says it was made, as the outliner's does (8.1's review)", () => {
    // "Deploy to prod" with "Deploy" bold, a second line underlined: " staging" typed at 6, key by key, the caret
    // after each key — bold through, the second line's run moved on.
    let m = model("Deploy to prod\nnext", [0, 6], [], [15, 4]);
    let at = 6;
    for (const k of " staging") {
      const first = trackerLabelOf(m.text);
      m = labelSplice(m, first.slice(0, at) + k + first.slice(at), { caret: at + 1 });
      at += 1;
    }
    expect(m.text).toBe("Deploy staging to prod\nnext");
    expect(m.bold).toEqual([0, 14]);
    expect(m.underline).toEqual([23, 4]);
    // The greedy diff alone (no place) reads the first space after the existing one: plain.
    expect(labelSplice(model("Deploy to prod", [0, 6], [], []), "Deploy  to prod").bold).toEqual([0, 6]);
    // A paste over a selection, the span it replaced given: the first replaced character's style for all of it.
    expect(labelSplice(model("abd", [0, 1], [], []), "abc", { from: 0, to: 3 }).bold).toEqual([0, 3]);
  });

  it("never moves a run of the rest, or its text, whatever the first-line edit (seeded sweep)", () => {
    // A deterministic sweep: random first lines and rests over a small alphabet (so prefixes and suffixes
    // repeat, the ambiguous diffs), random runs on the rest, random first-line edits.
    let seed = 7;
    const rnd = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % n;
    };
    const word = (n: number) => Array.from({ length: n }, () => "ab "[rnd(3)]).join("");
    for (let i = 0; i < 400; i++) {
      const first = word(rnd(6));
      const rest = "\n" + word(rnd(6)) + (rnd(2) ? "\n" + word(rnd(4)) : "");
      const text = first + rest;
      const at = first.length + 1 + rnd(rest.length);
      const len = rnd(text.length - at + 1);
      const runs = len > 0 ? [at, len] : [];
      const m = model(text, runs, runs, runs);
      const next = word(rnd(7));
      const s = labelSplice(m, next);
      expect(s.text).toBe(next + rest);
      const shift = next.length - first.length;
      const want = len > 0 ? [at + shift, len] : [];
      expect(s.bold).toEqual(want);
      expect(s.italic).toEqual(want);
      expect(s.underline).toEqual(want);
    }
  });

  it("reads an emoji in the first line as one character", () => {
    // "Ship " 0–5, 🚀 5–7 (two UTF-16 units), " it" 7–10, "\n" 10, "notes" 11–16; the rocket bold.
    const m = model("Ship 🚀 it\nnotes", [5, 2], [11, 5]);
    // Another emoji typed just before it shares its high surrogate (0xD83D): read on code-point
    // boundaries, the insertion is BEFORE the rocket, whose run moves whole.
    const before = labelSplice(m, "Ship 😀🚀 it");
    expect(before.text).toBe("Ship 😀🚀 it\nnotes");
    expect(before.bold).toEqual([7, 2]);
    expect(before.italic).toEqual([13, 5]);
    // The rocket deleted: its run goes with it, the rest's run moves back by two.
    const gone = labelSplice(m, "Ship  it");
    expect(gone.text).toBe("Ship  it\nnotes");
    expect(gone.bold).toEqual([]);
    expect(gone.italic).toEqual([9, 5]);
  });

  it("handles an empty first line, an emptied one and an empty text", () => {
    const m = model("\nsecond line", [], [1, 6]);
    const named = labelSplice(m, "Title");
    expect(named.text).toBe("Title\nsecond line");
    expect(named.italic).toEqual([6, 6]);
    const emptied = labelSplice(named, "");
    expect(emptied.text).toBe("\nsecond line");
    expect(emptied.italic).toEqual([1, 6]);
    expect(labelSplice(model(""), "x").text).toBe("x");
    expect(labelSplice(model("x", [0, 1]), "").bold).toEqual([]);
  });

  it("hands back the same model when nothing changed", () => {
    const m = model("Same\nrest", [0, 4]);
    expect(labelSplice(m, "Same")).toBe(m);
  });

  it("follows the outliner's run rule inside a one-line text", () => {
    // The outliner's rule since 2026-12-14 (Ryan, 8.1): typed text takes the style of the character before the
    // caret — at offset 0 the first character's — so a key at either end of a bold name is bold too. (Under the
    // old rule, a run joined only strictly inside it: [0, 4] and [1, 4].)
    const m = model("Solo", [0, 4]);
    expect(labelSplice(m, "Solo!").bold).toEqual([0, 5]);
    expect(labelSplice(m, "So-lo").bold).toEqual([0, 5]);
    expect(labelSplice(m, "!Solo").bold).toEqual([0, 5]);
    // A name bold only in part: the key at the run's end continues it, the one after a plain character does not.
    const part = model("Solo flight", [0, 4]);
    expect(labelSplice(part, "Solos flight").bold).toEqual([0, 5]);
    expect(labelSplice(part, "Solo flights").bold).toEqual([0, 4]);
    // …each list on its own, exactly as the outliner's editor carries them.
    const styled = model("Solo flight", [0, 4], [5, 6], [0, 11]);
    for (const next of ["Solo flight!", "!Solo flight", "Solo, flight", "Sol"]) {
      const sp = labelSplice(styled, next);
      expect([sp.bold, sp.italic, sp.underline]).toEqual([adjustRangesForEdit(styled.bold, styled.text, next), adjustRangesForEdit(styled.italic, styled.text, next), adjustRangesForEdit(styled.underline, styled.text, next)]);
    }
  });
});

describe("oneLine (a paste into a label)", () => {
  it("drops the breaks at the ends and makes every run of them inside one space", () => {
    expect(oneLine("Pasted\nlines")).toBe("Pasted lines");
    expect(oneLine("a\r\nb")).toBe("a b");
    expect(oneLine("a\rb")).toBe("a b");
    expect(oneLine("\n\nPasted\nlines\n")).toBe("Pasted lines");
    expect(oneLine("a\n\n\r\nb")).toBe("a b");
    expect(oneLine("a\u2028b\u2029c")).toBe("a b c");
    // The spaces round a break are kept as they were.
    expect(oneLine("a \n b")).toBe("a   b");
    expect(oneLine("\n")).toBe("");
  });

  it("leaves a text with no break as it is", () => {
    const s = "no break here\t";
    expect(oneLine(s)).toBe(s);
    expect(hasBreak(s)).toBe(false);
    expect(hasBreak("a\nb")).toBe(true);
  });
});

describe("labelInput (an input in a label: only what it put in made one line)", () => {
  it("leaves the line terminators the first line already held where they were (the Phase 4 review)", () => {
    // Only "\n" ends a first line, so these are the label's own characters: a key typed anywhere keeps them.
    expect(labelInput("Stage\r", "yStage\r")).toBe("yStage\r");
    expect(labelInput("\rStage", "\rStxage")).toBe("\rStxage");
    expect(labelInput("Proj A B", "Proj A xB")).toBe("Proj A xB");
    expect(labelInput("a b", "a bc")).toBe("a bc");
    // A deletion beside one keeps it too.
    expect(labelInput("Proj A B", "Proj  B")).toBe("Proj  B");
    // The whole-text rule it replaces rewrote them: dropped at the ends, a space inside.
    expect(oneLine("yStage\r")).toBe("yStage");
    expect(oneLine("Proj A xB")).toBe("Proj A xB");
  });

  it("makes what it put in one line, as a paste of it is", () => {
    // A drop of lines mid-label (the editor's only unintercepted route): one space for each run inside.
    expect(labelInput("Second phase", "Secondx\ny phase")).toBe("Secondx y phase");
    expect(labelInput("Second phase", "Secondx\r\n\ny phase")).toBe("Secondx y phase");
    // Breaks at the inserted text's ends are dropped, as a paste's are; a lone break puts nothing in.
    expect(labelInput("Second phase", "Second\nx\n phase")).toBe("Secondx phase");
    expect(labelInput("ab", "a\nb")).toBe("ab");
    // Beside a terminator the label already held: the new break dropped, the old one kept.
    expect(labelInput("a\rb", "a\r\rb")).toBe("a\rb");
    expect(labelInput("a b", "a x\nyb")).toBe("a x yb");
  });

  it("hands back the editor's text when nothing broke it", () => {
    expect(labelInput("Name", "Names")).toBe("Names");
    expect(labelInput("Name", "")).toBe("");
    expect(labelInput("", "x")).toBe("x");
    expect(labelInput("Ship 🚀", "Ship 😀🚀")).toBe("Ship 😀🚀");
  });
});

describe("labelAdoption (RowEditor's echo guard, keyed on the record)", () => {
  const rec = (text: string, b: number[] = [], i: number[] = [], u: number[] = []) => ({ text, boldRanges: b, italicRanges: i, underlineRanges: u });
  const m = model("Name!\nrest", [0, 4]);

  it("drains this label's own echoes, oldest first, up to the one that came back", () => {
    expect(labelAdoption(["Name\nrest", "Name!\nrest"], m, rec("Name\nrest", [0, 4]))).toEqual({ kind: "echo", drain: 1 });
    expect(labelAdoption(["Name\nrest", "Name!\nrest"], m, rec("Name!\nrest", [0, 4]))).toEqual({ kind: "echo", drain: 2 });
  });

  it("waits while an edit of its own is still on its way", () => {
    expect(labelAdoption(["Name!\nrest"], m, rec("Other\nrest"))).toEqual({ kind: "wait" });
  });

  it("adopts a change made elsewhere, saying whether its first line moved", () => {
    expect(labelAdoption([], m, rec("Renamed\nrest"))).toEqual({ kind: "adopt", firstChanged: true });
    expect(labelAdoption([], m, rec("Name!\nrest changed", [0, 4]))).toEqual({ kind: "adopt", firstChanged: false });
    // A style-only change (another window's ⌘B, the store's ⌘Z of one) is adopted too.
    expect(labelAdoption([], m, rec("Name!\nrest", [0, 5]))).toEqual({ kind: "adopt", firstChanged: false });
    expect(labelAdoption([], m, rec("Name!\nrest", [0, 4], [1, 1]))).toEqual({ kind: "adopt", firstChanged: false });
  });

  it("does nothing when the record holds what the label holds", () => {
    expect(labelAdoption([], m, rec("Name!\nrest", [0, 4]))).toEqual({ kind: "same" });
  });
});

describe("carryLabelSelection (a change made elsewhere, mid-edit)", () => {
  it("keeps a caret in its place in the text round it", () => {
    // Text added before the caret moves it; after it, leaves it.
    expect(carryLabelSelection(4, 4, "Name", "My Name")).toEqual({ anchor: 7, focus: 7 });
    expect(carryLabelSelection(2, 2, "Name", "Name tag")).toEqual({ anchor: 2, focus: 2 });
    // A deletion round the caret leaves it where the deletion was.
    expect(carryLabelSelection(3, 3, "Name tag", "Ntag")).toEqual({ anchor: 1, focus: 1 });
    // The store's undo of typing and its redo: back where the typing began, then after the text put back.
    expect(carryLabelSelection(7, 7, "Nameabc", "Name")).toEqual({ anchor: 4, focus: 4 });
    expect(carryLabelSelection(4, 4, "Name", "Nameabc")).toEqual({ anchor: 7, focus: 7 });
  });

  it("carries a range in its own direction, an edit at its edge staying outside it", () => {
    expect(carryLabelSelection(1, 3, "abcd", "XYabcd")).toEqual({ anchor: 3, focus: 5 });
    expect(carryLabelSelection(3, 1, "abcd", "XYabcd")).toEqual({ anchor: 5, focus: 3 });
    // Inserted exactly at the range's end: outside it.
    expect(carryLabelSelection(0, 2, "abcd", "abXYcd")).toEqual({ anchor: 0, focus: 2 });
    // Inserted strictly inside: the range grows round it.
    expect(carryLabelSelection(0, 3, "abcd", "abXYcd")).toEqual({ anchor: 0, focus: 5 });
  });

  it("never splits an emoji", () => {
    // 😀 typed before a selected 🚀: the selection stays on the rocket.
    expect(carryLabelSelection(5, 7, "Ship 🚀", "Ship 😀🚀")).toEqual({ anchor: 7, focus: 9 });
    expect(carryLabelSelection(7, 7, "Ship 🚀", "Ship 😀🚀")).toEqual({ anchor: 9, focus: 9 });
  });
});
