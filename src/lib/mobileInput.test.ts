// @vitest-environment happy-dom
// The controlled editors' `beforeinput` claims (design-p3 §5.1, §10.1): `editClaimFor`'s table row
// by row — the styles, every other format, the lists, WebKit's history, a paragraph and a line
// break, the five newline forms alone and inside text, `""`, composition — and what the listener
// does with each claim on BOTH surfaces (a row has `style`; the template body has none, so it
// swallows).
import { afterEach, describe, expect, it } from "vitest";
import { claimEditInput, editClaimFor, type EditClaimOps, type StyleWhich } from "./mobileInput";
import { bridgedVia, ENTER_KEY, REDO_KEY, SHIFT_ENTER_KEY, UNDO_KEY } from "./nativeInput";

const ev = (inputType: string, data: string | null = null, isComposing = false) => ({ inputType, data, isComposing });
const NEWLINES = ["\n", "\r", "\r\n", "\u2028", "\u2029"];

describe("editClaimFor (the table)", () => {
  it("formatBold / formatItalic / formatUnderline are the style keys' code", () => {
    expect(editClaimFor(ev("formatBold"))).toEqual({ kind: "style", which: "bold" });
    expect(editClaimFor(ev("formatItalic"))).toEqual({ kind: "style", which: "italic" });
    expect(editClaimFor(ev("formatUnderline"))).toEqual({ kind: "style", which: "underline" });
  });
  it("every other format* is swallowed", () => {
    for (const t of ["formatStrikeThrough", "formatIndent", "formatOutdent", "formatFontColor", "formatBackColor", "formatFontName", "formatSuperscript", "formatSubscript", "formatJustifyLeft", "formatJustifyCenter", "formatRemove", "formatSetBlockTextDirection"])
      expect(editClaimFor(ev(t)), t).toEqual({ kind: "swallow" });
  });
  it("the edit menu's lists are swallowed (R2: native-ios 5 — WebKit would build <ul> / <ol>)", () => {
    expect(editClaimFor(ev("insertUnorderedList"))).toEqual({ kind: "swallow" });
    expect(editClaimFor(ev("insertOrderedList"))).toEqual({ kind: "swallow" });
  });
  it("WebKit's own undo and redo become ⌘Z / ⇧⌘Z, via history", () => {
    expect(editClaimFor(ev("historyUndo"))).toEqual({ kind: "key", key: UNDO_KEY, via: "history" });
    expect(editClaimFor(ev("historyRedo"))).toEqual({ kind: "key", key: REDO_KEY, via: "history" });
  });
  it("a paragraph is Enter and a line break ⇧Enter, via input", () => {
    expect(editClaimFor(ev("insertParagraph"))).toEqual({ kind: "key", key: ENTER_KEY, via: "input" });
    expect(editClaimFor(ev("insertLineBreak"))).toEqual({ kind: "key", key: SHIFT_ENTER_KEY, via: "input" });
  });
  it("an insertText / insertReplacementText that IS one newline — in any of its five forms — is Enter (Q5)", () => {
    for (const t of ["insertText", "insertReplacementText"])
      for (const n of NEWLINES) expect(editClaimFor(ev(t, n)), `${t} ${JSON.stringify(n)}`).toEqual({ kind: "key", key: ENTER_KEY, via: "input" });
  });
  it("one that holds a newline among other text is a model splice, every newline normalised to \\n", () => {
    expect(editClaimFor(ev("insertText", "x\ny"))).toEqual({ kind: "model", text: "x\ny" });
    expect(editClaimFor(ev("insertReplacementText", "one\r\ntwo\rthree\u2028four\u2029"))).toEqual({ kind: "model", text: "one\ntwo\nthree\nfour\n" });
    expect(editClaimFor(ev("insertText", "\n\n"))).toEqual({ kind: "model", text: "\n\n" });
  });
  it("leaves everything else alone: \"\" (principle 5), plain text, a replacement without a newline, deletes, pastes, null data", () => {
    for (const [t, d] of [["", null], ["insertText", "abc"], ["insertReplacementText", "On my way!"], ["insertText", null], ["deleteContentBackward", null], ["deleteWordBackward", null], ["insertFromPaste", null], ["insertFromDrop", null], ["insertCompositionText", "か"], ["historyUndoSomething", null]] as const)
      expect(editClaimFor(ev(t, d)), `${t} ${d}`).toBeNull();
  });
  it("answers null for every row while IME composition is live", () => {
    for (const t of ["formatBold", "formatStrikeThrough", "insertUnorderedList", "historyUndo", "insertParagraph", "insertLineBreak"]) expect(editClaimFor(ev(t, null, true)), t).toBeNull();
    expect(editClaimFor(ev("insertText", "\n", true))).toBeNull();
    expect(editClaimFor(ev("insertText", "x\ny", true))).toBeNull();
  });
});

afterEach(() => {
  document.body.innerHTML = "";
});

/** An editor element and a recording of what the claim did to it. */
function surface(withStyle: boolean) {
  const el = document.createElement("div");
  el.contentEditable = "true";
  document.body.appendChild(el);
  const did = { styles: [] as StyleWhich[], models: [] as string[], keys: [] as { key: string; shift: boolean; meta: boolean; via: string; target: EventTarget | null }[] };
  el.addEventListener("keydown", (e) => did.keys.push({ key: e.key, shift: e.shiftKey, meta: e.metaKey, via: bridgedVia(e), target: e.target }));
  const composing = { current: false };
  const ops: EditClaimOps = { insertModel: (t) => did.models.push(t), composing, ...(withStyle ? { style: (w: StyleWhich) => did.styles.push(w) } : {}) };
  const fire = (inputType: string, data: string | null = null, init: Partial<InputEventInit> = {}) => {
    const e = new InputEvent("beforeinput", { inputType, data, bubbles: true, cancelable: true, ...init });
    let claim: ReturnType<typeof claimEditInput> = null;
    el.addEventListener("beforeinput", (x) => (claim = claimEditInput(x as InputEvent, ops)), { once: true });
    el.dispatchEvent(e);
    return { claim, prevented: e.defaultPrevented };
  };
  return { el, did, fire, composing };
}

describe("claimEditInput (what the listener does)", () => {
  it("a row: formatBold runs its style code and is prevented; the template body (no style) only prevents it", () => {
    const row = surface(true);
    expect(row.fire("formatBold").prevented).toBe(true);
    expect(row.fire("formatItalic").prevented).toBe(true);
    expect(row.fire("formatUnderline").prevented).toBe(true);
    expect(row.did.styles).toEqual(["bold", "italic", "underline"]);
    const body = surface(false);
    expect(body.fire("formatBold").prevented).toBe(true);
    expect(body.did.styles).toEqual([]);
    expect(body.did.keys).toEqual([]);
  });
  it("swallows the lists and other formats on both surfaces, running nothing", () => {
    for (const withStyle of [true, false]) {
      const s = surface(withStyle);
      for (const t of ["insertUnorderedList", "insertOrderedList", "formatStrikeThrough", "formatIndent"]) expect(s.fire(t).prevented, t).toBe(true);
      expect([s.did.styles, s.did.models, s.did.keys]).toEqual([[], [], []]);
    }
  });
  it("historyUndo / historyRedo / insertParagraph / insertLineBreak / a lone newline: prevented, then ONE keydown at the event's target with its route", () => {
    const s = surface(true);
    for (const [t, d] of [["historyUndo", null], ["historyRedo", null], ["insertParagraph", null], ["insertLineBreak", null], ["insertText", "\n"]] as const) expect(s.fire(t, d).prevented, t).toBe(true);
    expect(s.did.keys.map((k) => [k.key, k.meta, k.shift, k.via])).toEqual([
      ["z", true, false, "history"],
      ["z", true, true, "history"],
      ["Enter", false, false, "input"],
      ["Enter", false, true, "input"],
      ["Enter", false, false, "input"],
    ]);
    expect(s.did.keys.every((k) => k.target === s.el)).toBe(true);
  });
  it("text holding a newline goes to the editor's paste path, normalised; a replacement's text may come in dataTransfer", () => {
    const s = surface(false);
    expect(s.fire("insertText", "x\r\ny").prevented).toBe(true);
    const dt = new DataTransfer();
    dt.setData("text/plain", "one\ntwo");
    expect(s.fire("insertReplacementText", null, { dataTransfer: dt }).prevented).toBe(true);
    const lone = new DataTransfer();
    lone.setData("text/plain", "\n");
    expect(s.fire("insertReplacementText", null, { dataTransfer: lone }).prevented).toBe(true);
    expect(s.did.models).toEqual(["x\ny", "one\ntwo"]);
    expect(s.did.keys.map((k) => [k.key, k.via])).toEqual([["Enter", "input"]]);
  });
  it("never cancels \"\", plain text, a non-cancelable event, or anything while the editor composes", () => {
    const s = surface(true);
    expect(s.fire("").prevented).toBe(false);
    expect(s.fire("insertText", "abc").prevented).toBe(false);
    expect(s.fire("formatBold", null, { cancelable: false }).prevented).toBe(false);
    s.composing.current = true;
    expect(s.fire("formatBold").prevented).toBe(false);
    expect(s.fire("insertParagraph").prevented).toBe(false);
    s.composing.current = false;
    expect([s.did.styles, s.did.models, s.did.keys]).toEqual([[], [], []]);
  });
});
