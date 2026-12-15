import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useSyncExternalStore } from "react";
import type React from "react";
import { api } from "../lib/api";
import { mapOffsetThroughEdit, type EditPlace } from "../lib/bold";
import { selectionOffsets, selectionPoints, serializeEditor, setSelectionOffsets, setSelectionPoints } from "../lib/caret";
import { deleteClaimFor, editableDeleteRange, placeCaretAfterDelete } from "../lib/editKeys";
import { useEditCommandClaims, type EditClaimOps } from "../lib/mobileInput";
import { caps } from "../lib/platform";
import { MOBILE_TEXT_TRAITS } from "../lib/textTraits";
import { carryLabelSelection, labelAdoption, labelInput, labelSplice, oneLine, type LabelModel } from "../lib/trackerLabel";
import { trackerLabelOf } from "../lib/trackerPane";
import type { NodeRec } from "../lib/types";
import { mirror, subscribeNode } from "../state/mirror";
import { useSelection } from "../state/selection";
import { endLabelEdit, labelEditOf, subscribeLabelEdit } from "../state/trackerLabel";
import { useWindowState } from "../state/windowState";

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
 * autocorrect run untouched — and each `input` is read back (`serializeEditor`), what it put in made
 * one line (`labelInput`: a drop or a dictated break cannot make it two, and a CR, U+2028 or U+2029 the
 * first line already held is left as it was), and sent.
 *
 * Its own selection, while edited. The label notes its selection at every change inside it and puts it
 * back when it takes the focus back mid-edit: React MOVES the element of a label whose chevron or project
 * a peer's reorder passes (keyed siblings), WebKit takes the focus and the selection out of a removed
 * element without a blur, and React's commit then calls `focus()` on it again — restoring a selection
 * only for `contentEditable="true"`, never "plaintext-only" — which would put the caret at the label's
 * start. Only an element that has LEFT the document ends the edit at an unmount, and an edit begins once
 * per `seq`, so a development build's StrictMode, which disconnects and reconnects a moved component's
 * effects, keeps the edit as a production build does. When an edit ends, any selection left in the label
 * is dropped (WebKit's `blur()` leaves the range in place, and the label at rest would paint it).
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
 *
 * One editor at a time, and the hand-off (step 4.3). Beginning an edit takes the focus from the
 * outline's editor — its row's own blur ends that edit the normal way, and the controller's defocus
 * prune removes an abandoned empty row as for any click away, except the row of the label being begun
 * (an empty label keeps a box to click, the Phase 4 review: its own empty row is exempt from that one
 * prune, `pressLabel`, so a click to name a new empty phase never deletes it) — and clears the window's outline focus
 * (`clearFocus`) if anything is left of it (a focused row scrolled out of the rendered window keeps the
 * focus state with no editor to blur, and would take the focus back when it came into view). While a
 * label is edited, the outline taking the focus (a click on a row, a reveal, a row menu's Add Note) or
 * a node selection starting ends the edit, so the label and the outline are never both live; the
 * label's blur ends it (D14). Esc ends the edit and KEEPS what was typed, as Esc in an outline row
 * does: every keystroke is already the store's, one ⌘Z away.
 *
 * Keys (CLAUDE.md's five layers): the label's own handler takes Enter and Esc (ending the edit, both
 * prevented, neither stopped — a later window handler, Presentation Mode's Esc, reads a prevented
 * Escape as taken), Tab (nothing) and ⌘B / ⌘I / ⌘U (nothing); every Enter, ⌘⏎ included, ends the edit.
 * RowEditor's keys never reach a label (⌥↑ / ⌥↓, ⌘↑ / ⌘↓, ⌘1–⌘4, ⌘⇧F, ⌘⇧N, ⇧⌘C are the system's caret
 * moves or nothing here: no node is moved, indented, re-kinded, pinned, completed or deleted from a
 * label, and Backspace in an empty label deletes nothing). App's window handler runs as everywhere — ⌘Z / ⇧⌘Z the store's undo, ⌘= /
 * ⌘− / ⌘0 the text size, ⌥⇧F the Focus Pane, ⌘[ / ⌘] and ⌘⇧E / ⌘⇧D the outline's view — and ⌘E / ⌘D,
 * which act on the outline's focused row, find none (the edit cleared it). The node selection's
 * capture handler never runs (no selection lives beside an edit). On iOS a bridged key lands at the
 * label and runs the same; the keyless edits are claimed as the row's are (`useEditCommandClaims`:
 * WebKit's undo and redo become ⌘Z / ⇧⌘Z, the keyboard's Return or a dictated newline Enter — which
 * ends the edit — the edit menu's formats are swallowed, a newline inside dictated text lands as a
 * one-line paste), and ⌥⌫ / ⌘⌫ / ⌥⌦ / ⌘⌦ remove the Mac's range (`lib/editKeys.ts`). The keyboard
 * toolbar shows in its `field` mode for a label (Dismiss only, `barModeFor`), and its Dismiss — or the
 * soft keyboard's own hide key (gate 4's G4-1) — blurs the label, which ends the edit. The label wears
 * `MOBILE_TEXT_TRAITS` while it is edited, and only then — no capitalisation, but an EMPTY label starts
 * with the shift key on, as an empty node's row does (Ryan's 2026-12-04 rule, RowEditor's `capStart`),
 * decided once as the edit begins; the outline's caret follow
 * never acts for it (it follows `.node-editor` / `.note-textarea` inside the outline only), and the
 * pane's own scroll keeps it in view (`useFieldFollow`, ProjectTracker.tsx).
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
  /** The label's own selection while it is edited (anchor and focus, offsets in its text), as last seen
   * inside it — put back when the label takes the focus back mid-edit (see the module comment). */
  const lastSel = useRef<{ anchor: number; focus: number } | null>(null);
  /** The `seq` of the edit whose begin has run: a begin runs once per edit, never again for a development
   * build's StrictMode re-running a moved component's layout effects (which would put the caret back at
   * the click and forget the sent texts still to be echoed). */
  const begun = useRef<number | null>(null);
  // iOS: an EMPTY label starts its text with the shift key on, as an empty node's row does (Ryan's
  // 2026-12-04 rule, RowEditor's `capStart`) — decided once as the edit begins, so the traits never change
  // under the keyboard mid-edit. A label with text keeps `MOBILE_TEXT_TRAITS`' "none".
  const capWas = useRef(false);
  const capStart = useRef(false);
  if (editing && !capWas.current) capStart.current = text === "";
  capWas.current = editing;
  const noteSelection = () => {
    const el = ref.current;
    const p = el ? selectionPoints(el) : null;
    if (p) lastSel.current = p;
  };

  // At rest: the node's first line, scrolled to its start (an edit may have left a long name scrolled).
  // An edit ended by anything but the label's own blur (the labels made read-only) needs no blur here:
  // WebKit moves the focus off an element that stops being editable (qa 30 E11 reads it on the body).
  // A selection the edit left in the label is dropped: WebKit's blur() leaves the range where it was, and
  // the label at rest would paint it — and a stray ⌘C copy it — until a press in the outline moved it
  // (keepCaret prevents every other press in the pane). Only a selection inside this label: the press that
  // ended the edit may already have put the caret in an outline row.
  useLayoutEffect(() => {
    if (editing) return;
    model.current = null;
    pending.current = [];
    lastSel.current = null;
    const el = ref.current;
    if (!el) return;
    const sel = window.getSelection();
    if (sel && sel.rangeCount > 0 && ((sel.anchorNode && el.contains(sel.anchorNode)) || (sel.focusNode && el.contains(sel.focusNode)))) sel.removeAllRanges();
    if (!holdsOnly(el, text)) el.textContent = text;
    if (el.scrollLeft !== 0) el.scrollLeft = 0;
  }, [editing, text]);

  // An edit begins: seed the model from the mirror, take the focus, put the caret where the click landed.
  // Declared before the adoption below, which then finds the record it was seeded from.
  useLayoutEffect(() => {
    if (edit === null || begun.current === edit.seq) return;
    const el = ref.current;
    if (!el) return;
    begun.current = edit.seq;
    const m = modelOf(mirror.get(id));
    model.current = m;
    pending.current = [];
    composing.current = false;
    lastSel.current = null;
    const first = trackerLabelOf(m.text);
    if (!holdsOnly(el, first)) el.textContent = first;
    if (document.activeElement !== el) el.focus({ preventScroll: true });
    if (document.activeElement !== el) {
      // Nothing to edit in (an element that cannot take the focus): there is no edit.
      endLabelEdit(id);
      return;
    }
    setSelectionOffsets(el, Math.min(edit.caret, first.length));
    noteSelection();
    // One editor at a time: the outline's focus is the outline's, and an edit here ends it. The row's
    // blur (just now, as this label took the focus) has normally cleared it already; what is left — a
    // focused row scrolled out of the rendered window, which had no editor to blur — is cleared here,
    // and the defocus prune runs for that row as for any click away.
    const ws = useWindowState.getState();
    if (ws.focusId !== null) ws.clearFocus();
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

  // The outline taking the focus, or a node selection starting, while this label is edited ends the edit
  // (one editor at a time). Most routes there also move the DOM focus, whose blur ends it first; these
  // hold the rule for those that do not — a focus set on a row not rendered (hidden under a collapsed
  // parent, scrolled away), which would otherwise take the focus from the label when it is shown, and a
  // selection started from code.
  useEffect(() => {
    if (!editing) return;
    const leave = () => {
      const el = ref.current;
      if (el && document.activeElement === el) el.blur();
      else endLabelEdit(id);
    };
    const unFocus = useWindowState.subscribe((s) => {
      if (s.focusId !== null) leave();
    });
    const unSel = useSelection.subscribe((s) => {
      if (s.isActive()) leave();
    });
    return () => {
      unFocus();
      unSel();
    };
  }, [editing, id]);

  // The label's own selection while it is edited (see the module comment): noted at every change inside it,
  // and put back when the label takes the focus back mid-edit — React's commit focusing the element it
  // moved (a peer's reorder), after WebKit took the focus and the selection out of it. A native listener:
  // React dispatches no event during its commit, where that focus() is made. Put back before WebKit's
  // focus() places its own caret (it keeps a selection already inside the editable root it focuses), and
  // only when the selection is outside the label; then revealed, since the move also reset a long name's
  // scroll.
  useEffect(() => {
    const el = ref.current;
    if (!editing || !el) return;
    const restore = () => {
      const p = lastSel.current;
      if (!p || selectionPoints(el) !== null) return;
      const n = (el.textContent ?? "").length;
      setSelectionPoints(el, Math.min(p.anchor, n), Math.min(p.focus, n));
      revealCaret(el);
    };
    document.addEventListener("selectionchange", noteSelection);
    el.addEventListener("focus", restore);
    return () => {
      document.removeEventListener("selectionchange", noteSelection);
      el.removeEventListener("focus", restore);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editing]);

  // Unmounted while edited (its node deleted or moved out of the lane, the pane gone): no edit is left. Only
  // an element that has left the document ends it: a development build's StrictMode disconnects and
  // reconnects the effects of a component React MOVED (a peer's reorder), whose element stays in the
  // document and edited — as a production build keeps it.
  useEffect(() => {
    const el = ref.current;
    return () => {
      if (!el || !el.isConnected) endLabelEdit(id);
    };
  }, [id]);

  /** Send the label's text as the node's whole text: the first line spliced, the rest and its runs kept. */
  const commitFirst = (nextFirst: string, place: EditPlace) => {
    const m = model.current;
    if (!m) return;
    const n = labelSplice(m, nextFirst, place);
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
    // One line where the input put text in; a CR, U+2028 or U+2029 the first line already held (only "\n"
    // ends a first line) is left as it was, as the outliner leaves it (D14: untouched).
    const next = labelInput(trackerLabelOf(model.current.text), raw);
    if (!holdsOnly(el, next)) {
      // A break that got in (a drop), or stray DOM (WebKit's placeholder in an emptied editor, a split
      // text node): back to one text node, the caret where the edit left it.
      const sel = document.activeElement === el ? selectionOffsets(el) : null;
      el.textContent = next;
      if (sel) setSelectionOffsets(el, mapOffsetThroughEdit(sel.end, raw, next, "end"));
    }
    noteSelection();
    // Read at the caret the input left (8.1's review: a key typed after a bold word that a space follows).
    const caret = document.activeElement === el ? selectionOffsets(el) : null;
    commitFirst(next, { caret: caret ? caret.end : null });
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
    commitFirst(next, { from: sel.start, to: sel.end });
  };

  // iOS: the keyless edits (WebKit's own undo and redo, the keyboard's Return, a dictated newline, the edit
  // menu's formats and lists) claimed as the row's editor claims them (lib/mobileInput.ts). A label has no
  // runs, so a format is swallowed; Return and a lone newline become Enter, which ends the edit; text
  // holding a newline lands as a one-line paste. Inert on the desktop.
  const claimOps = useRef<EditClaimOps | null>(null);
  useEditCommandClaims(ref, editing, claimOps);
  claimOps.current = { insertModel: (t) => insertModel(oneLine(t)), composing };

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
      return;
    }
    // iOS: ⌥⌫ / ⌃⌥⌫ / ⌘⌫ / ⌥⌦ / ⌘⌦ remove what they remove on the Mac (iPadOS deletes one character, or
    // nothing), as one edit of the first line — the row's own claim (lib/editKeys.ts). Inert on the
    // desktop, where WebKit's own deletes are the Mac's.
    const el = e.currentTarget;
    if (!editing || !model.current) return;
    const cur = serializeEditor(el);
    const del = deleteClaimFor(e.nativeEvent, cur);
    if (!del) return;
    e.preventDefault();
    const sel = selectionOffsets(el) ?? { start: cur.length, end: cur.length };
    const r = editableDeleteRange(del, el, cur, sel.start, sel.end);
    if (r.from === r.to) return;
    const next = cur.slice(0, r.from) + cur.slice(r.to);
    el.textContent = next;
    setSelectionOffsets(el, r.from);
    placeCaretAfterDelete(el, next, r.from);
    revealCaret(el);
    commitFirst(next, { from: r.from, to: r.to });
  };

  return (
    <span
      ref={setRef}
      className={editing ? `${className} tracker-editing` : className}
      contentEditable={editing ? "plaintext-only" : undefined}
      {...(editing ? MOBILE_TEXT_TRAITS : null)}
      {...(editing && caps.keyboardTraits && capStart.current ? { autoCapitalize: "sentences" } : null)}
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
