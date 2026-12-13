import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useSyncExternalStore } from "react";
import type React from "react";
import { api } from "../lib/api";
import { mapOffsetThroughEdit } from "../lib/bold";
import { selectionOffsets, selectionPoints, serializeEditor, setSelectionOffsets, setSelectionPoints } from "../lib/caret";
import { carryLabelSelection, labelAdoption, labelSplice, oneLine, type LabelModel } from "../lib/trackerLabel";
import { trackerLabelOf } from "../lib/trackerPane";
import type { NodeRec } from "../lib/types";
import { mirror, subscribeNode } from "../state/mirror";
import { endLabelEdit, labelEditOf, subscribeLabelEdit } from "../state/trackerLabel";

/**
 * A tracker label — a project's name, a stage's name, a phase's title — and its one-line editor
 * (the Project Tracker plan's D13 and D14, steps 4.1 and 4.2): the smallest faithful sibling of the
 * outliner's live editor (`RowEditor`).
 *
 * In place. The label is ONE element, the same at rest and while edited: a click on it (`pressLabel`
 * in `ProjectTracker.tsx`, then `state/trackerLabel.ts`) makes that element itself editable
 * (`contenteditable="plaintext-only"`), focuses it and puts the caret where the click landed — never
 * select-all, never the end. Nothing about its box or its type changes: the same class, font,
 * letter-spacing, upper-casing (a stage's name, by CSS only) and line; its text is the node's first
 * line, spaces as typed (`white-space: pre` at rest too, ProjectTracker.css), so not a glyph moves.
 * Only a caret appears: the system's own, painted white as pt.css's `.pt-caretbar` draws it (its
 * width and blink the system's). While edited, a long project name is clipped instead of ellipsized
 * and scrolls inside its own box to keep the caret in view; it never widens the layout.
 *
 * Controlled, as the outliner's editor is, by one text node. React renders the element with NO
 * children; at rest a layout effect writes the node's first line into it, and while it is edited the
 * editor owns it. Typing is native — WebKit edits the text node, so IME, text substitution and
 * autocorrect run untouched — and each `input` is read back (`serializeEditor`), made one line
 * (`oneLine`: a drop or a dictated break cannot make it two), and sent.
 *
 * The commit path (D14, step 4.2). Every edit sends `set_text(node, wholeText, bold, italic,
 * underline)` exactly as RowEditor does — the same command, so the store's 2 s undo coalescing makes a
 * typing burst one ⌘Z — where wholeText is the edited first line and the rest of the node's text kept
 * byte for byte, the three run arrays carried through the splice (`labelSplice`). The echo guard is
 * RowEditor's: every text sent is remembered until the store's delta echoes it, adoption is keyed on
 * the RECORD object (a style-only change counts), and a change made elsewhere — another window, a
 * sync, the store's ⌘Z, which App's window handler sends for a ⌘Z typed here — is adopted at once,
 * the caret carried through it in its own direction (`carryLabelSelection`), on every platform. IME
 * composition is never committed half-way: no `input` is read while composing, and Enter commits the
 * candidate and never ends the edit.
 *
 * A label draws no style runs and makes none: ⌘B / ⌘I / ⌘U do nothing in it (D6 is built: no new
 * bold), and a paste is plain text made one line (`oneLine`). Enter, Esc or leaving the label ends the
 * edit (D14); Tab does nothing (D20: no keyboard navigation inside the tracker).
 */

export interface TrackerLabelProps {
  /** The label's node. */
  id: string;
  /** The node's first line as the mirror holds it — the parent's own subscription (`useLabel`). */
  text: string;
  className: string;
  /** The label's element, for a parent that reads it (the chevron, to tell a press on its title). */
  elRef?: React.MutableRefObject<HTMLSpanElement | null>;
  onClick?: (e: React.MouseEvent<HTMLSpanElement>) => void;
}

const modelOf = (r: NodeRec | undefined): LabelModel => ({
  text: r?.text ?? "",
  bold: r?.boldRanges ?? [],
  italic: r?.italicRanges ?? [],
  underline: r?.underlineRanges ?? [],
});

/** Whether `el` holds exactly `text` as the editor keeps it: one text node, or nothing at all when the
 * text is empty. */
function holdsOnly(el: HTMLElement, text: string): boolean {
  if (text === "") return el.childNodes.length === 0;
  const t = el.firstChild;
  return el.childNodes.length === 1 && t !== null && t.nodeType === Node.TEXT_NODE && t.nodeValue === text;
}

/** How wide a caret may be drawn: room the project name leaves for it at its right edge while edited
 * (`.tracker-pname.tracker-editing`, ProjectTracker.css). */
const CARET_ROOM = 2;

/** Bring the caret into a label's clipped box when it is out of it — the project name, whose long text
 * scrolls inside its own box while edited. WebKit reveals a caret it moved itself; this one is for a
 * caret the editor placed (a paste, a change adopted from elsewhere). */
function revealCaret(el: HTMLElement): void {
  if (el.scrollWidth <= el.clientWidth) return;
  const sel = window.getSelection();
  if (!sel || !sel.focusNode || !el.contains(sel.focusNode)) return;
  const r = document.createRange();
  r.setStart(sel.focusNode, sel.focusOffset);
  r.collapse(true);
  const c = r.getBoundingClientRect();
  if (c.height === 0) return;
  const box = el.getBoundingClientRect();
  if (c.left + CARET_ROOM > box.right) el.scrollLeft += c.left + CARET_ROOM - box.right;
  else if (c.left < box.left) el.scrollLeft -= box.left - c.left;
}

/** A key that follows a composition's end this closely is the IME's own commit key: Safari can deliver
 * the keydown of the Enter that commits a candidate just AFTER `compositionend`, with `isComposing`
 * already false. */
const IME_COMMIT_MS = 100;

export const TrackerLabel = memo(function TrackerLabel({ id, text, className, elRef, onClick }: TrackerLabelProps) {
  const ref = useRef<HTMLSpanElement | null>(null);
  const setRef = useCallback(
    (el: HTMLSpanElement | null) => {
      ref.current = el;
      if (elRef) elRef.current = el;
    },
    [elRef],
  );
  const edit = useSyncExternalStore(subscribeLabelEdit, () => labelEditOf(id));
  const editing = edit !== null;
  // While edited, the node's RECORD — fresh per delta, so a style-only change is seen (RowEditor's key);
  // at rest nothing, so no delta re-renders the label but its first line's (the parent's `useLabel`).
  const subscribe = useMemo(() => subscribeNode(id), [id]);
  const rec = useSyncExternalStore(subscribe, () => (editing ? mirror.get(id) : undefined));
  /** The node's whole text and runs as this editor last left them or adopted them. */
  const model = useRef<LabelModel | null>(null);
  /** Whole texts sent to the store whose echoes have not come back yet (RowEditor's `pendingSent`). */
  const pending = useRef<string[]>([]);
  const composing = useRef(false);
  const imeEndedAt = useRef(Number.NEGATIVE_INFINITY);

  // At rest: the node's first line, scrolled to its start (an edit may have left a long name scrolled).
  useLayoutEffect(() => {
    if (editing) return;
    model.current = null;
    pending.current = [];
    const el = ref.current;
    if (!el) return;
    if (!holdsOnly(el, text)) el.textContent = text;
    if (el.scrollLeft !== 0) el.scrollLeft = 0;
  }, [editing, text]);

  // An edit begins: seed the model from the mirror, take the focus, put the caret where the click landed.
  // Declared before the adoption below, which then finds the record it was seeded from.
  useLayoutEffect(() => {
    if (edit === null) return;
    const el = ref.current;
    if (!el) return;
    const m = modelOf(mirror.get(id));
    model.current = m;
    pending.current = [];
    composing.current = false;
    const first = trackerLabelOf(m.text);
    if (!holdsOnly(el, first)) el.textContent = first;
    if (document.activeElement !== el) el.focus({ preventScroll: true });
    if (document.activeElement !== el) {
      // Nothing to edit in (an element that cannot take the focus): there is no edit.
      endLabelEdit(id);
      return;
    }
    setSelectionOffsets(el, Math.min(edit.caret, first.length));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [edit?.seq]);

  // A record while edited: this label's own echo, or a change made elsewhere, adopted at once.
  useLayoutEffect(() => {
    if (!editing || !rec) return;
    const el = ref.current;
    const m = model.current;
    if (!el || !m) return;
    const a = labelAdoption(pending.current, m, rec);
    if (a.kind === "echo") {
      pending.current.splice(0, a.drain);
      return;
    }
    if (a.kind !== "adopt") return;
    model.current = modelOf(rec);
    // A composition owns the DOM until it ends; its commit then splices into the adopted text.
    if (!a.firstChanged || composing.current) return;
    const oldFirst = trackerLabelOf(m.text);
    const newFirst = trackerLabelOf(rec.text);
    const pts = document.activeElement === el ? selectionPoints(el) : null;
    el.textContent = newFirst;
    if (pts) {
      const c = carryLabelSelection(pts.anchor, pts.focus, oldFirst, newFirst);
      setSelectionPoints(el, c.anchor, c.focus);
      revealCaret(el);
    }
  }, [rec, editing]);

  // One line, whatever asks for a break: the keys are refused below, and this refuses the edits that
  // arrive with no key of their own (an iPad keyboard's return, a dictated paragraph).
  useEffect(() => {
    const el = ref.current;
    if (!editing || !el) return;
    const refuseBreak = (e: InputEvent) => {
      if (e.inputType === "insertParagraph" || e.inputType === "insertLineBreak") e.preventDefault();
    };
    el.addEventListener("beforeinput", refuseBreak);
    return () => el.removeEventListener("beforeinput", refuseBreak);
  }, [editing]);

  // Unmounted while edited (its node deleted or moved out of the lane, the pane gone): no edit is left.
  useEffect(() => () => endLabelEdit(id), [id]);

  /** Send the label's text as the node's whole text: the first line spliced, the rest and its runs kept. */
  const commitFirst = (nextFirst: string) => {
    const m = model.current;
    if (!m) return;
    const n = labelSplice(m, nextFirst);
    if (n === m) return;
    model.current = n;
    pending.current.push(n.text);
    void api.setText(id, n.text, n.bold, n.italic, n.underline).catch(() => {
      // No echo will come for a send that failed: forget it, or adoption would wait for it for ever
      // (RowEditor's rule).
      const i = pending.current.indexOf(n.text);
      if (i >= 0) pending.current.splice(i, 1);
    });
  };

  const onInput = () => {
    const el = ref.current;
    if (!el || !model.current || composing.current) return;
    const raw = serializeEditor(el);
    const next = oneLine(raw);
    if (!holdsOnly(el, next)) {
      // A break that got in (a drop), or stray DOM (WebKit's placeholder in an emptied editor, a split
      // text node): back to one text node, the caret where the edit left it.
      const sel = document.activeElement === el ? selectionOffsets(el) : null;
      el.textContent = next;
      if (sel) setSelectionOffsets(el, mapOffsetThroughEdit(sel.end, raw, next, "end"));
    }
    commitFirst(next);
  };

  /** Put `ins` in place of the selection, as one edit of the model (a paste, a cut's removal). */
  const insertModel = (ins: string) => {
    const el = ref.current;
    const m = model.current;
    if (!el || !m) return;
    const cur = trackerLabelOf(m.text);
    const sel = selectionOffsets(el) ?? { start: cur.length, end: cur.length };
    const next = cur.slice(0, sel.start) + ins + cur.slice(sel.end);
    el.textContent = next;
    setSelectionOffsets(el, sel.start + ins.length);
    revealCaret(el);
    commitFirst(next);
  };

  /** The selected characters as the node holds them — never as drawn (a stage's name is upper-cased on
   * screen only). */
  const selected = (): string => {
    const el = ref.current;
    const sel = el ? selectionOffsets(el) : null;
    if (!el || !sel || sel.start === sel.end) return "";
    return serializeEditor(el).slice(sel.start, sel.end);
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLSpanElement>) => {
    if (composing.current || e.nativeEvent.isComposing || e.timeStamp - imeEndedAt.current < IME_COMMIT_MS) return;
    if (e.key === "Enter" || e.key === "Escape") {
      // D14: either ends the edit (every Enter: a label is one line). What was typed is already sent.
      e.preventDefault();
      e.currentTarget.blur();
      return;
    }
    if (e.key === "Tab") {
      // D20: no keyboard navigation inside the tracker — Tab moves nowhere, and types nothing.
      e.preventDefault();
      return;
    }
    if (e.metaKey && !e.altKey && !e.ctrlKey && !e.shiftKey && /^[biu]$/i.test(e.key)) {
      // A label draws no runs and makes none (D6 is built): ⌘B / ⌘I / ⌘U do nothing here, and the
      // browser's own rich-text engine never gets them.
      e.preventDefault();
    }
  };

  return (
    <span
      ref={setRef}
      className={editing ? `${className} tracker-editing` : className}
      contentEditable={editing ? "plaintext-only" : undefined}
      onClick={onClick}
      onInput={onInput}
      onKeyDown={onKeyDown}
      onKeyUp={(e) => {
        // The phase title sits inside its chevron's <button>, which takes a space's keyup as a press of
        // itself: the space is typed, the press must not happen.
        if (editing && e.key === " ") e.preventDefault();
      }}
      onBlur={() => endLabelEdit(id)}
      onCompositionStart={() => {
        composing.current = true;
      }}
      onCompositionEnd={(e) => {
        composing.current = false;
        imeEndedAt.current = e.timeStamp;
        onInput();
      }}
      onPaste={(e) => {
        if (!editing) return;
        e.preventDefault();
        insertModel(oneLine(e.clipboardData.getData("text/plain")));
      }}
      onCopy={(e) => {
        if (!editing) return;
        e.preventDefault();
        e.clipboardData.setData("text/plain", selected());
      }}
      onCut={(e) => {
        if (!editing) return;
        e.preventDefault();
        const s = selected();
        if (s === "") return;
        e.clipboardData.setData("text/plain", s);
        insertModel("");
      }}
    />
  );
});
