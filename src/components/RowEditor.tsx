import {
  memo,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { api } from "../lib/api";
import { adjustRangesAt, mapOffsetThroughEdit, toggleBold, type EditPlace } from "../lib/bold";
import {
  caretBoxAt,
  caretLineInfo,
  lastVisualLineStart,
  selectionOffsets,
  selectionPoints,
  serializeEditor,
  setSelectionOffsets,
  setSelectionPoints,
  verticalCaretTarget,
} from "../lib/caret";
import { cutComposition, endCutComposition, letterAfterCut } from "../lib/cutComposition";
import { resolveKey, type EditorKey } from "../lib/keys";
import { Theme } from "../lib/layout";
import { deleteKind, deleteRange } from "../lib/deleteRange";
import { claimControlDelete, deleteClaimFor, editableDeleteRange, placeCaretAfterDelete } from "../lib/editKeys";
import {
  bulletAtCaret,
  hasMarkdown,
  indentLines,
  isList,
  mdLines,
} from "../lib/mdLines";
import {
  buildRunDom,
  declFor,
  lineClass,
  mdLineViews,
  segments,
  toMarkdown,
  type RunSegment,
  type StyleSet,
} from "../lib/runs";
import { useEditCommandClaims, type EditClaimOps, type StyleWhich } from "../lib/mobileInput";
import { caps } from "../lib/platform";
import { afterBoldToggle, type StartBold } from "../lib/startBold";
import { MOBILE_TEXT_TRAITS } from "../lib/textTraits";
import { pendingAfterSelection, runsAcrossEdit, toggleAtCaret, type PendingTyping } from "../lib/typingStyle";
import { pasteIntoRow, setPasteTarget } from "../state/pasteTarget";
import { tapRegionRef } from "../lib/touchPress";
import type { NodeRec } from "../lib/types";
import { applyWrap, wrapAction, wrapRuns } from "../lib/wrap";
import {
  convertToDivider,
  deleteAndFocusPrev,
  moveFocused,
  noteCaret,
  noteCaretLeaving,
  performDecision,
  setCollapsed,
  setKindGuarded,
  toggleHighlight,
} from "../state/controller";
import { mirror, nodeVersion, subscribeNode } from "../state/mirror";
import { useSelection } from "../state/selection";
import { isTrackedRow } from "../state/tracker";
import { useWindowState, type CaretIntent } from "../state/windowState";

/** Map a click point to a character offset inside a rendered text element (a row's static text; a
 * tracker label, `ProjectTracker.tsx`'s `pressLabel`). A point that lands outside the element's text
 * maps to its end. */
export function textOffsetFromPoint(
  container: HTMLElement,
  x: number,
  y: number,
): number | null {
  const doc = document as Document & {
    caretRangeFromPoint?(x: number, y: number): Range | null;
  };
  let node: Node | null = null;
  let offset = 0;
  if (doc.caretRangeFromPoint) {
    const r = doc.caretRangeFromPoint(x, y);
    if (!r) return null;
    node = r.startContainer;
    offset = r.startOffset;
  } else if (doc.caretPositionFromPoint) {
    const p = doc.caretPositionFromPoint(x, y);
    if (!p) return null;
    node = p.offsetNode;
    offset = p.offset;
  } else {
    return null;
  }
  let total = 0;
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    if (walker.currentNode === node) return total + offset;
    total += (walker.currentNode.textContent ?? "").length;
  }
  return total;
}

/** The selection the run-DOM effect restores after its next rebuild. `backward` (the mobile carry
 * only) restores it in its own direction; without it the range is set forward, as it always was. */
type CaretReq = { start: number; end: number; snap?: boolean; backward?: boolean };

/** Mobile (`caps.carrySelection`, Phase 12.4, D12.11): the focused editor's NON-collapsed selection,
 * read with its direction (`selectionPoints`) and carried through a change the editor did not make
 * — a peer's edit, the store's undo or redo — by `mapOffsetThroughEdit`, the style runs' one diff
 * (an edit that only touches a boundary falls outside the selection). Null when the editor is not
 * the active element or holds no range, and the caller keeps the desktop's handling. */
function carriedSelection(el: HTMLElement, oldText: string, newText: string): CaretReq | null {
  if (document.activeElement !== el) return null;
  const pts = selectionPoints(el);
  if (!pts || pts.anchor === pts.focus) return null;
  return {
    start: mapOffsetThroughEdit(Math.min(pts.anchor, pts.focus), oldText, newText, "start"),
    end: mapOffsetThroughEdit(Math.max(pts.anchor, pts.focus), oldText, newText, "end"),
    backward: pts.focus < pts.anchor,
  };
}

function recStyles(rec: NodeRec): StyleSet {
  return {
    bold: rec.boldRanges,
    italic: rec.italicRanges,
    underline: rec.underlineRanges,
  };
}

/** How far a completed row's label dims — and, on a project, stage or phase, its tracker chip
 * (NodeRow), which fades with it as the mockup's `.ol-faded` first line does. */
export const COMPLETED_OPACITY = 0.55;

/** Completed/highlight styling shared by the static span and the live editor, so
 * focusing never changes metrics or colors. */
function wrapperStyle(rec: NodeRec, highlightColor: string): React.CSSProperties {
  const style: React.CSSProperties = {};
  if (rec.isCompleted) {
    style.textDecoration = "line-through";
    style.textDecorationColor = Theme.completeColor;
    style.opacity = COMPLETED_OPACITY;
  }
  if (rec.isHighlighted) {
    style.color = highlightColor;
    style.fontWeight = 600;
  }
  return style;
}

/** One run of uniform style, as a span. The imperative twin is `appendSegs` in runs.ts —
 * the two must build the SAME element for the same segment or the row's metrics change
 * when it gains focus. `declFor` is the single place that decides what that is. */
function Run({ seg }: { seg: RunSegment }) {
  return <span style={declFor(seg)}>{seg.text}</span>;
}

/** Static text render: bold/italic/underline runs + completed strike + highlight
 * color, in spans — the exact structure the live editor builds imperatively.
 *
 * `md` switches to the markdown line renderer: one block per line, with a list item's
 * marker and body as the two columns of a grid, which is what makes a wrapped line hang
 * under its own text. It is the same shape `buildRunDom` builds, for the same reason the
 * flat one is: focusing a row must not move a single pixel of it. */
function StaticText({
  rec,
  highlightColor,
  md,
  fontSize,
}: {
  rec: NodeRec;
  highlightColor: string;
  md: boolean;
  /** The row's font size — the marker's hang is measured at it. */
  fontSize: number;
}) {
  const style = wrapperStyle(rec, highlightColor);
  // The same trailing-line sentinel buildRunDom appends to the editor, for the
  // same measured reason: WebKit gives a text ending in "\n" no line box for that
  // last empty line (`<span>a\n</span>` renders exactly as tall as `<span>a</span>`).
  // Without it the row is a full line SHORTER unfocused than focused — measured at
  // 21.6px — so deleting the last line of a node and clicking away snapped the row
  // up, and clicking back in grew it again. The original has no static/live split
  // at all (every row is one NSTextView, whose extra line fragment renders the
  // empty line always), so matching it means rendering the line box in both.
  const sentinel = rec.text.endsWith("\n");

  if (md) {
    const views = mdLineViews(rec.text, recStyles(rec), fontSize);
    return (
      // `md-root` makes this BLOCK. It is an extra inline box the live editor does not
      // have, and an inline box holding block children is a block-in-inline split — a
      // different box tree from the editor's, i.e. exactly the metrics divergence the
      // static/live split exists to avoid.
      <span className="node-text-static md-root" style={style}>
        {views.map((view, i) => (
          <span
            key={i}
            className={lineClass(view.kind)}
            style={
              view.hang > 0
                ? ({ "--md-hang": `${view.hang}px` } as React.CSSProperties)
                : undefined
            }
          >
            {view.segs.map((seg, j) => (
              <Run key={j} seg={seg} />
            ))}
            {sentinel && i === views.length - 1 && <br data-pf-sentinel="1" />}
          </span>
        ))}
      </span>
    );
  }

  const segs = segments(rec.text, recStyles(rec));
  return (
    <span className="node-text-static" style={style}>
      {segs.map((s, i) => (
        <Run key={i} seg={s} />
      ))}
      {rec.text === "" && "\u200b"}
      {sentinel && <br data-pf-sentinel="1" />}
    </span>
  );
}

export interface RowEditorProps {
  nodeId: string;
  isFocused: boolean;
  isDrillRoot: boolean;
  highlightColor: string;
  /** The row's font size. Needed only for a markdown prompt: a list item's hanging
   * indent is its marker's RENDERED width, which has to be measured at the size the row
   * actually draws — and both renderers have to arrive at the same number. */
  fontSize: number;
}

/** One row's main text. Unfocused rows are cheap static spans (thousands of them);
 * the ONE focused row becomes a contenteditable div — SAME span structure, so
 * styled runs stay visible while editing and focusing shifts nothing. The DOM is
 * controlled: every input re-renders from the local model and restores the caret;
 * the browser's own rich-text editing (⌘B, styled paste) is suppressed. */
export const RowEditor = memo(function RowEditor(p: RowEditorProps) {
  // Memoized: a fresh subscribeNode(id) per render makes React re-subscribe every commit.
  const subscribe = useMemo(() => subscribeNode(p.nodeId), [p.nodeId]);
  useSyncExternalStore(subscribe, () => nodeVersion(p.nodeId));
  const rec = mirror.get(p.nodeId);
  const edRef = useRef<HTMLDivElement | null>(null);
  /** The column ↑ / ↓ keep in a markdown prompt (`verticalCaretTarget`): the x the last vertical
   * move aimed at, valid while the caret is still where that move put it — WebKit's own sticky
   * column, which a click or any other caret move ends. */
  const vGoal = useRef<{ x: number; offset: number } | null>(null);
  const [local, setLocal] = useState<string | null>(null);
  /** Bumped when only styles change so the run DOM rebuilds. */
  const [styleEpoch, setStyleEpoch] = useState(0);
  /** Texts sent to the store whose delta echoes haven't arrived yet. */
  const pendingSent = useRef<string[]>([]);
  /** Style runs tracked through the live edit (sent alongside each set_text). */
  const localBold = useRef<number[]>([]);
  const localItalic = useRef<number[]>([]);
  const localUnderline = useRef<number[]>([]);
  /** D6's editor half (Project Tracker step 2.4, `lib/startBold.ts`): whether the first text going
   * into an EMPTY project, stage or phase row starts bold (`armed`), went in bold and is held bold end
   * to end while it is edited (`held`), or was declined by a ⌘B on the empty row (`declined`). Every
   * focus session starts armed, and so does every adoption of a change made elsewhere. */
  const startBold = useRef<StartBold>("armed");
  /** The pending typing style a ⌘B / ⌘I / ⌘U with a COLLAPSED caret leaves (`lib/typingStyle.ts`, Ryan's
   * 8.1 change and its companion): an explicit value per style for the next text typed at that caret,
   * consumed by the next edit, dropped when the caret moves elsewhere, on blur and on an adoption. */
  const pendingTyping = useRef<PendingTyping | null>(null);
  /** Caret to restore after the next run-DOM rebuild; `snap`: a claimed delete's, moved on to the
   * page's next caret position when it is none (lib/editKeys.ts, `placeCaretAfterDelete`). */
  const caretReq = useRef<CaretReq | null>(null);
  const composing = useRef(false);
  /** What is being composed, as the input method last gave it (read only when the edit ends in the middle). */
  const composed = useRef("");

  const focusEpoch = useWindowState((s) => (p.isFocused ? s.focusEpoch : 0));
  const caretIntent = useWindowState((s) => (p.isFocused ? s.caretIntent : null));

  /** Whether this focus session's buffer and style refs are seeded (and its start bold and pending
   * typing style reset) — once per session, so an effect re-run while focused (StrictMode's replay of a
   * mounted or moved row) keeps the live edit's runs and a ⌘B / ⌘I / ⌘U already pending at the caret. */
  const seeded = useRef(false);

  // Entering/leaving focus: seed/drop the local editing buffer. LAYOUT effect,
  // declared BEFORE the run-DOM builder: the builder reads the style refs in the
  // same commit, and a passive effect would seed them one paint too late (bold
  // text flashed unstyled on focus).
  //
  // The refs are seeded HERE, in the effect's own body — never inside a `setLocal` updater — and the
  // session's other state (`startBold`, `pendingTyping`) is reset beside them, never in one either. React
  // runs an updater at the call only on its eager path (a fiber with no pending update); otherwise it
  // runs in the NEXT render, after the builder below has already built this commit's editor from the
  // refs as the last session left them ([] on a row's first focus), and that render's `value` is the
  // same text, so nothing rebuilds. In a dev build every row's first focus took that path (StrictMode
  // re-runs the mount's `setLocal(null)` at the default lane, which the focus's sync render skips), so
  // a bold project, stage or phase — any styled row — drew plain until its first edit (Ryan's Phase 8
  // sitting, 2026-12-14; latent since 213b7be; fixed; qa 28 B13). Never put a side effect in an updater.
  useLayoutEffect(() => {
    if (p.isFocused) {
      if (seeded.current) return;
      seeded.current = true;
      startBold.current = "armed";
      pendingTyping.current = null;
      const r = mirror.get(p.nodeId);
      localBold.current = r?.boldRanges ?? [];
      localItalic.current = r?.italicRanges ?? [];
      localUnderline.current = r?.underlineRanges ?? [];
      setLocal(r?.text ?? "");
    } else {
      seeded.current = false;
      setLocal(null);
      pendingSent.current = [];
      startBold.current = "armed";
      pendingTyping.current = null;
    }
  }, [p.isFocused, p.nodeId]);

  // Remote-edit adoption while focused (echo-guarded: our own in-flight texts are
  // acknowledged and skipped; anything else is a REAL remote change and wins).
  // Keyed on the REC OBJECT (fresh per delta), not rec.text: style-only deltas —
  // another window's ⌘B, a store ⌘Z of a style toggle — carry identical text and
  // must still drain their echo / be adopted, or the next local send silently
  // reverts them. Adopted AT ONCE on every platform; on mobile (`caps.carrySelection`)
  // a live text selection is carried through the change in its own direction instead
  // of collapsing to a caret at its old start, as the desktop's does.
  useEffect(() => {
    if (!p.isFocused || local === null || !rec) return;
    const idx = pendingSent.current.indexOf(rec.text);
    if (idx >= 0) {
      pendingSent.current.splice(0, idx + 1);
      return;
    }
    if (pendingSent.current.length !== 0) return;
    // A change made elsewhere is adopted exactly as it came — a remote change never bolds anything
    // (D6) — and the start bold re-arms: a hold must not re-bold another window's ⌘B on the next key.
    // A pending typing style is dropped: it was set against the text that was there.
    if (rec.text !== local) {
      startBold.current = "armed";
      pendingTyping.current = null;
      localBold.current = rec.boldRanges;
      localItalic.current = rec.italicRanges;
      localUnderline.current = rec.underlineRanges;
      const el = edRef.current;
      const carried = caps.carrySelection && el ? carriedSelection(el, local, rec.text) : null;
      if (carried) caretReq.current = carried;
      else {
        const sel = el ? selectionOffsets(el) : null;
        const at = Math.min(sel?.start ?? rec.text.length, rec.text.length);
        caretReq.current = { start: at, end: at };
      }
      setLocal(rec.text);
      return;
    }
    const stylesDiffer =
      JSON.stringify(localBold.current) !== JSON.stringify(rec.boldRanges) ||
      JSON.stringify(localItalic.current) !== JSON.stringify(rec.italicRanges) ||
      JSON.stringify(localUnderline.current) !==
        JSON.stringify(rec.underlineRanges);
    if (stylesDiffer) {
      startBold.current = "armed";
      pendingTyping.current = null;
      localBold.current = rec.boldRanges;
      localItalic.current = rec.italicRanges;
      localUnderline.current = rec.underlineRanges;
      const el = edRef.current;
      // A style-only delta maps nothing; on mobile the selection keeps its direction.
      const kept = caps.carrySelection && el ? carriedSelection(el, local, local) : null;
      if (kept) caretReq.current = kept;
      else {
        const sel = el ? selectionOffsets(el) : null;
        if (sel) caretReq.current = sel;
      }
      setStyleEpoch((v) => v + 1);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rec, p.isFocused]);

  const value = local ?? rec?.text ?? "";
  /** Markdown rendering is PROMPTS ONLY, and only when the text actually carries a
   * marker. Prompts only because a bullet's glyph slot is a fixed
   * `OutlineLayout.lineHeight(fontSize)` tall, so it would ride visibly high beside a
   * 1.5em first line. Only when there is a marker so an ordinary prose prompt keeps the
   * FLAT one-span-per-run DOM it has always had, which is what makes the substitution
   * fast path provably untouched for it.
   *
   * This doubles as the run-DOM effect's kind dependency: ⌘3 on a FOCUSED row changes
   * `rec.kind` without changing `value`, and a `[isFocused, value, styleEpoch]` dep list
   * would leave the live editor rendering the old shape while the static branch flipped. */
  const md = rec?.kind === "promptDraft" && hasMarkdown(value);

  // Rebuild the editor's run DOM from the model, then restore the caret. Runs on
  // every text/style change — the editor is CONTROLLED (browser DOM mutations are
  // always replaced by a model render).
  useLayoutEffect(() => {
    if (!p.isFocused) return;
    const el = edRef.current;
    if (!el || composing.current) return;
    const rebuilt = buildRunDom(
      el,
      value,
      {
        bold: localBold.current,
        italic: localItalic.current,
        underline: localUnderline.current,
      },
      md,
      p.fontSize,
    );
    const req = caretReq.current;
    if (req && document.activeElement === el) {
      // Only touch the selection when it isn't already where we want it. On the
      // no-rebuild path (ordinary typing) a redundant removeAllRanges/addRange
      // still fires selectionchange, which is enough to unseat WebKit's pending
      // text-substitution pass — the thing the no-rebuild path exists to protect.
      const cur = rebuilt ? null : selectionOffsets(el);
      if (!cur || cur.start !== req.start || cur.end !== req.end) {
        if (req.backward === undefined) setSelectionOffsets(el, req.start, req.end);
        else if (req.backward) setSelectionPoints(el, req.end, req.start);
        else setSelectionPoints(el, req.start, req.end);
      }
      if (req.snap && req.start === req.end) placeCaretAfterDelete(el, value, req.start);
      caretReq.current = null;
    }
  }, [p.isFocused, value, styleEpoch, md]);

  // Apply focus + caret intent (after the run DOM exists — declared later on
  // purpose; layout effects run in declaration order).
  //
  // On mobile one focus's intent is applied ONCE (`appliedEpoch`): the focused row stays mounted
  // through a move (OutlineView's `focusKeep`, Phase 12 review R10), and React's StrictMode replays
  // a MOVED row's effects in a dev build, which would put the caret back where the row was first
  // tapped while its editor kept the focus. A production build never re-runs this effect with the
  // same deps, so the guard changes nothing there; the desktop keeps the plain effect.
  const appliedEpoch = useRef(-1);
  useLayoutEffect(() => {
    if (!p.isFocused || !caretIntent) return;
    const el = edRef.current;
    if (!el) return;
    if (caps.keyboardAvoidance) {
      if (appliedEpoch.current === focusEpoch && document.activeElement === el) return;
      appliedEpoch.current = focusEpoch;
    }
    if (document.activeElement !== el) el.focus({ preventScroll: true });
    const len = value.length;
    let at = len;
    if (caretIntent.type === "start") at = 0;
    else if (caretIntent.type === "end") at = len;
    else if (caretIntent.type === "at") at = Math.min(caretIntent.offset, len);
    else if (caretIntent.type === "lastLineStart")
      at = lastVisualLineStart(el, value, md, p.fontSize);
    setSelectionOffsets(el, at);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p.isFocused, focusEpoch]);

  // Mobile only (`caps.editCommandClaims`): the keyless edits iPadOS sends as `beforeinput` — the
  // edit menu's Bold / Italic / Underline, its other formats and lists, WebKit's own undo, a
  // paragraph, a dictated newline — are claimed while this row is the live editor and run this
  // component's own code (lib/mobileInput.ts). `editOps` is refreshed below on every render, so the
  // claim always runs the current render's `toggleStyle` and `insertText`.
  const editOps = useRef<EditClaimOps | null>(null);
  useEditCommandClaims(edRef, p.isFocused, editOps);

  // Ryan, 2026-12-04: on iOS an EMPTY node starts its text with the shift key on — the keyboard's
  // own `sentences` capitalisation, decided once as the edit begins (so the editor's traits never
  // change under the keyboard mid-edit; above the `!rec` return, as hooks must be). A node that already has text keeps `MOBILE_TEXT_TRAITS`'
  // "none", as do notes and templates. The desktop's DOM is unchanged (no attribute).
  const capWasFocused = useRef(false);
  const capStart = useRef(false);
  if (p.isFocused && !capWasFocused.current) capStart.current = rec?.text === "";
  capWasFocused.current = p.isFocused;

  // The iPhone toolbar's Paste (state/pasteTarget.ts): while focused, this editor is the target, and
  // it pastes as `onPaste` does, by `pasteIntoRow` (assigned to the ref below, beside `insertText`).
  const pasteRef = useRef<((text: string) => void) | null>(null);
  useEffect(() => {
    if (!p.isFocused) return;
    return setPasteTarget(p.nodeId, (text) => pasteRef.current?.(text));
  }, [p.isFocused, p.nodeId]);

  // A pending typing style (`pendingTyping`) belongs to the caret it was set at: a selection change that
  // leaves that collapsed caret — a click, an arrow, a range, the focus elsewhere — drops it. Not while an
  // IME composes: its marked text moves the caret, and its commit is the insertion the style is for.
  // `selectionchange` is queued as a task, so the edit a typed key makes (its `input`) consumes the style
  // before the caret's move after it arrives here.
  // The caret's last offset in this row, for ↑ / ↓ to bring it back after it leaves (`noteCaretLeaving`):
  // by the time a blur runs, a click elsewhere may already have moved the document's selection out.
  const lastSel = useRef<number | null>(null);
  useEffect(() => {
    if (!p.isFocused) return;
    const onSelection = () => {
      const ed = edRef.current;
      const at = ed && document.activeElement === ed ? selectionOffsets(ed) : null;
      if (at) {
        lastSel.current = at.start;
        // Kept live, so a zoom, Back / Forward or a sheet's close puts the caret back right here.
        noteCaret(p.nodeId, at.start);
      } else if (caps.caretSameStep && ed && document.activeElement === ed && document.getSelection()?.rangeCount === 0) {
        // iOS: an accent left open in a NOTE takes the page's selection with it (lib/cutComposition.ts).
        setSelectionOffsets(ed, lastSel.current ?? 0);
      }
    };
    document.addEventListener("selectionchange", onSelection);
    return () => {
      document.removeEventListener("selectionchange", onSelection);
      // The edit ended. If the caret went NOWHERE — by any path: Escape, a click away (which clears the
      // focus before it blurs), a drill — this row is where ↑ / ↓ bring it back to, at this offset.
      if (useWindowState.getState().focusId === null && lastSel.current !== null) noteCaretLeaving(p.nodeId, lastSel.current);
    };
  }, [p.isFocused, p.nodeId]);
  useEffect(() => {
    if (!p.isFocused) return;
    const onSelection = () => {
      if (pendingTyping.current === null || composing.current) return;
      const el = edRef.current;
      pendingTyping.current = pendingAfterSelection(pendingTyping.current, el && document.activeElement === el ? selectionOffsets(el) : null);
    };
    document.addEventListener("selectionchange", onSelection);
    return () => document.removeEventListener("selectionchange", onSelection);
  }, [p.isFocused]);

  // A focus session can end in the middle of a composition: the commit that moves the focus — a "+", a
  // chevron over the caret, a delta — takes this editor out of the page with no blur before it, so its
  // `compositionend` never comes here. What stood in the editor is then saved as that end would have saved
  // it, and the flag is cleared, or the row's next edit would send nothing and answer no key. A composition
  // that has ended leaves nothing to do here. A LAYOUT cleanup: it runs before the seeding effect above
  // drops the session's runs. The editor is out of the page by then, so its element is kept from the
  // session's start.
  const saveComposed = useRef<((ed: HTMLElement) => void) | null>(null);
  useLayoutEffect(() => {
    const ed = edRef.current;
    if (!p.isFocused || !ed) return;
    return () => {
      if (!composing.current) return;
      composing.current = false;
      if (mirror.get(p.nodeId)) saveComposed.current?.(ed); // a deleted row's text has nowhere to go
      if (caps.caretSameStep) cutComposition(ed, composed.current); // iOS: see lib/cutComposition.ts
    };
  }, [p.isFocused, p.nodeId]);

  if (!rec) return null;

  const send = (text: string) => {
    pendingSent.current.push(text);
    void api
      .setText(
        p.nodeId,
        text,
        localBold.current,
        localItalic.current,
        localUnderline.current,
      )
      .catch(() => {
        // The mutation failed (e.g. SQLITE_BUSY from a second writer): no delta echo
        // will ever arrive to drain this entry, and a non-empty pendingSent makes the
        // adoption effect ignore every remote edit and ⌘Z for this row. Drop the
        // un-echoed text so adoption resumes. (indexOf: a later echo may already have
        // spliced it out.)
        const i = pendingSent.current.indexOf(text);
        if (i >= 0) pendingSent.current.splice(i, 1);
      });
  };

  /** Every edit's style runs (`runsAcrossEdit`, lib/typingStyle.ts): italic and underline carried by
   * `carry` (the edit's usual adjustment: typed text takes the style before the caret), bold too unless
   * D6's editor half starts or holds it bold end to end (`boldAcrossEdit`: the first text into an empty
   * project, stage or phase row; the row's role is read only then) — and a pending typing style, if the
   * edit inserted text at its caret, given to that text. Every edit consumes the pending style. */
  const carryRuns = (prev: string, next: string, carry: (ranges: number[]) => number[]) => {
    const r = runsAcrossEdit(
      { pending: pendingTyping.current, startBold: startBold.current },
      { bold: localBold.current, italic: localItalic.current, underline: localUnderline.current },
      prev,
      next,
      () => isTrackedRow(p.nodeId),
      carry,
    );
    pendingTyping.current = null;
    startBold.current = r.startBold;
    localBold.current = r.runs.bold;
    localItalic.current = r.runs.italic;
    localUnderline.current = r.runs.underline;
  };

  /** Adopt an edited text: adjust every style run across the splice, then render,
   * restore the caret, and persist. Every route text takes into the editor ends here (a typed key,
   * a paste, an IME commit, dictation and the iPad's keyless claims, the iPhone toolbar's Paste, a
   * drop), but for the typed delimiter that wraps a selection, which runs `carryRuns` itself.
   *
   * `place` says where the edit was made (`adjustRangesAt`, 8.1's review): an edit WebKit made is read at
   * the caret after it (the default, `caretEnd`) — a key typed after a bold word that a space follows is
   * that word's, never the space's —, a model splice at the exact span it replaced. */
  const commitText = (next: string, caretStart: number, caretEnd = caretStart, snap = false, place: EditPlace = { caret: caretEnd }) => {
    const prev = local ?? rec.text;
    carryRuns(prev, next, (ranges) => adjustRangesAt(ranges, prev, next, place));
    caretReq.current = { start: caretStart, end: caretEnd, snap };
    setLocal(next);
    setStyleEpoch((v) => v + 1);
    send(next);
  };

  const onInput = () => {
    const el = edRef.current;
    if (!el || composing.current) return;
    const next = serializeEditor(el);
    const sel = selectionOffsets(el);
    const at = sel?.start ?? next.length;
    if (next === (local ?? rec.text)) {
      // No text change (e.g. a formatting keystroke the browser swallowed) — still
      // re-render so any stray browser DOM is replaced.
      caretReq.current = { start: at, end: sel?.end ?? at };
      setStyleEpoch((v) => v + 1);
      return;
    }
    // Read at the caret WebKit left (the end of what went in), or by the diff alone when there is none.
    commitText(next, at, sel?.end ?? at, false, { caret: sel ? sel.end : null });
  };

  const insertText = (ins: string) => {
    const el = edRef.current;
    if (!el) return;
    const sel = selectionOffsets(el) ?? { start: value.length, end: value.length };
    const next = value.slice(0, sel.start) + ins + value.slice(sel.end);
    commitText(next, sel.start + ins.length, undefined, false, { from: sel.start, to: sel.end });
  };
  pasteRef.current = (text) => pasteIntoRow(p.nodeId, text, insertText);

  /** ⌘B / ⌘I / ⌘U over [selStart, selEnd): the style's runs toggled there, the selection kept,
   * the text re-sent with its runs. The keydown's path — and, on mobile, the edit menu's Bold /
   * Italic / Underline, which arrive as `formatBold` / `formatItalic` / `formatUnderline`, and the
   * keyboard bar's B / I / U, which dispatch the key. With the caret COLLAPSED there is nothing to
   * toggle, so — as on macOS — it flips the style of the text typed NEXT at that caret instead, a
   * one-shot pending typing style (`toggleAtCaret`, lib/typingStyle.ts), which a second press flips back,
   * and sends nothing. */
  const toggleStyle = (which: StyleWhich, selStart: number, selEnd: number) => {
    const runs = which === "bold" ? localBold : which === "italic" ? localItalic : localUnderline;
    if (selStart === selEnd) {
      // The pending value is the opposite of what typing here would get (D6's start bold included), and
      // for bold the start bold follows it: a ⌘B ends the hold, and on the empty row plain declines it.
      // Nothing else changes — neither the text nor a run — so nothing is drawn and nothing SENT: a
      // set_text here would stamp the node edited for nothing, an undo step that undoes nothing and a
      // sync push of an unchanged node (8.1's review). The text typed next carries it.
      const t = toggleAtCaret({ pending: pendingTyping.current, startBold: startBold.current }, which, runs.current, value, selStart, () => isTrackedRow(p.nodeId));
      pendingTyping.current = t.pending;
      startBold.current = t.startBold;
      return;
    }
    pendingTyping.current = null;
    runs.current = toggleBold(runs.current, value.length, selStart, selEnd);
    // A ⌘B ends D6's hold, so its un-bold stays.
    if (which === "bold") startBold.current = afterBoldToggle(value);
    caretReq.current = { start: selStart, end: selEnd };
    setStyleEpoch((v) => v + 1);
    send(value);
  };

  // Only the live editor's: a static row (thousands of them) attaches no claim, and the session's last
  // render is the one its end saves by.
  if (p.isFocused) {
    saveComposed.current = (ed) => {
      const prev = local ?? rec.text;
      const next = serializeEditor(ed);
      if (next === prev) return;
      carryRuns(prev, next, (ranges) => adjustRangesAt(ranges, prev, next, { caret: null }));
      // The prune of an empty row left behind reads the mirror, where this text has not arrived yet.
      if (mirror.get(p.nodeId)?.text === "") useWindowState.getState().setExemptPruneOnce(p.nodeId);
      send(next);
    };
    editOps.current = {
      style: (which) => {
        const el = edRef.current;
        const sel = (el && selectionOffsets(el)) ?? { start: value.length, end: value.length };
        toggleStyle(which, sel.start, sel.end);
      },
      insertModel: insertText,
      composing,
    };
  }

  const selectedRaw = (): string => {
    const el = edRef.current;
    const sel = el ? selectionOffsets(el) : null;
    if (sel && sel.start !== sel.end) return value.slice(sel.start, sel.end);
    return value;
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    // The first key after an accent left open in ANOTHER row (iOS): its letter alone, with the keyboard's
    // own capital in an empty row, as the key would have typed it.
    const bare = composing.current ? null : letterAfterCut(e);
    if (bare !== null) {
      e.preventDefault();
      insertText(capStart.current && value === "" ? bare.toUpperCase() : bare);
      return;
    }
    // During IME composition every key belongs to the IME (Enter commits the
    // candidate — intercepting it would split the node mid-composition).
    if (composing.current || e.nativeEvent.isComposing) return;
    const el = e.currentTarget;
    const sel = selectionOffsets(el) ?? { start: value.length, end: value.length };
    const selStart = sel.start;
    const selEnd = sel.end;
    const meta = e.metaKey;
    const s = useWindowState.getState();

    // Wrap-selection: a typed delimiter over a non-empty selection wraps/unwraps.
    if (
      !meta &&
      !e.ctrlKey &&
      !e.altKey &&
      e.key.length === 1 &&
      selStart !== selEnd
    ) {
      const action = wrapAction(e.key, value, selStart, selEnd);
      if (action) {
        e.preventDefault();
        const r = applyWrap(action, e.key, value, selStart, selEnd);
        // A wrap edits TWO positions, which one splice mis-models: its runs follow both, placed where
        // the action makes them, and both delimiters take the first selected character's style
        // (`wrapRuns`, 8.1's review).
        carryRuns(value, r.text, (ranges) => wrapRuns(ranges, value.length, action, selStart, selEnd));
        caretReq.current = { start: r.selStart, end: r.selEnd };
        setLocal(r.text);
        setStyleEpoch((v) => v + 1);
        send(r.text);
        return;
      }
    }

    // A printable key in a markdown prompt, in the two places WebKit's paragraph model
    // takes over: replacing a selection that SPANS a line boundary, and typing at a LINE
    // START (measured — at the start of a blank line WebKit consumed that line's own
    // newline instead of inserting before it). Typing anywhere INSIDE a line, the end of
    // one included, stays native — that is where macOS text substitution lives, and a
    // line start has no preceding word for it to act on anyway.
    if (
      md &&
      !meta &&
      !e.ctrlKey &&
      !e.altKey &&
      e.key.length === 1 &&
      (selStart !== selEnd
        ? value.slice(selStart, selEnd).includes("\n")
        : selStart > 0 && value[selStart - 1] === "\n")
    ) {
      e.preventDefault();
      commitText(
        value.slice(0, selStart) + e.key + value.slice(selEnd),
        selStart + e.key.length,
        undefined,
        false,
        { from: selStart, to: selEnd },
      );
      return;
    }

    // Command-modified shortcuts (the AutoSizingTextView.keyDown ports). ⌘B/⌘I/⌘U
    // must preventDefault even with no selection — the browser's own contenteditable
    // rich-text engine would mutate the DOM behind the model's back.
    if (meta && !e.altKey && !e.ctrlKey) {
      if (!e.shiftKey && (e.key === "b" || e.key === "B")) {
        e.preventDefault();
        toggleStyle("bold", selStart, selEnd);
        return;
      }
      if (!e.shiftKey && (e.key === "i" || e.key === "I")) {
        e.preventDefault();
        toggleStyle("italic", selStart, selEnd);
        return;
      }
      if (!e.shiftKey && (e.key === "u" || e.key === "U")) {
        e.preventDefault();
        toggleStyle("underline", selStart, selEnd);
        return;
      }
      if (e.shiftKey && (e.key === "c" || e.key === "C")) {
        // ⇧⌘C: the selection (or whole text) as markdown.
        e.preventDefault();
        const raw = selectedRaw();
        const off = raw === value ? 0 : selStart;
        const slice = (r: number[]) =>
          r.length === 0
            ? r
            : segRanges(r, off, off + raw.length);
        void navigator.clipboard.writeText(
          toMarkdown(raw, {
            bold: slice(localBold.current),
            italic: slice(localItalic.current),
            underline: slice(localUnderline.current),
          }),
        );
        return;
      }
      if (e.key === "1" || e.key === "2" || e.key === "3") {
        e.preventDefault();
        void setKindGuarded(
          p.nodeId,
          e.key === "1" ? "bulletPoint" : e.key === "2" ? "checkbox" : "promptDraft",
        );
        return;
      }
      if (e.key === "4") {
        // ⌘4 converts to a divider — which has no editor, so the caret moves to the row
        // below (or above) rather than leaving the outline (`convertToDivider`).
        e.preventDefault();
        void convertToDivider(p.nodeId);
        return;
      }
      if (e.shiftKey && (e.key === "f" || e.key === "F")) {
        e.preventDefault();
        void toggleHighlight(p.nodeId);
        return;
      }
      if (e.shiftKey && (e.key === "n" || e.key === "N")) {
        e.preventDefault();
        s.focusNode(p.nodeId, "note", { type: "end" });
        return;
      }
    }

    // ⌥↑ / ⌥↓ move the node (resolved before resolveKey, like the Swift keyDown path).
    if (e.altKey && !meta && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
      e.preventDefault();
      void moveFocused(p.nodeId, e.key === "ArrowUp" ? -1 : 1);
      return;
    }

    // ⌘↑ collapse / ⌘↓ expand the node the caret is in (NodeTextView keyDown
    // parity). A childless node falls through to the native caret jump.
    if (
      meta &&
      !e.altKey &&
      !e.ctrlKey &&
      !e.shiftKey &&
      (e.key === "ArrowUp" || e.key === "ArrowDown")
    ) {
      if (mirror.hasChildren(p.nodeId)) {
        e.preventDefault();
        setCollapsed(p.nodeId, e.key === "ArrowUp");
      }
      return;
    }

    if (e.key === "Escape") {
      e.preventDefault();
      // Where the caret was, so ↑ / ↓ can bring it back here (`restoreCaret`).
      noteCaretLeaving(p.nodeId, selStart);
      if (value === "") {
        void deleteAndFocusPrev(p.nodeId);
      } else {
        el.blur();
        s.clearFocus();
      }
      return;
    }

    // A markdown prompt renders every line as its own BLOCK box — and a list line's
    // marker and body as two more — which WebKit treats as PARAGRAPHS. Any delete that
    // reaches across one of those boundaries runs its paragraph-merge logic instead of
    // removing characters, and that logic does not agree with a flat string carrying
    // literal newlines. Measured against a length-identical NON-markdown prompt, which is
    // the ground truth: ^H at a blank-line start lost a newline, ⌥⌫ ate an extra line,
    // ⌘⌫ lost one, ^D committed a phantom trailing newline, and a plain Backspace at a
    // blank line took both.
    //
    // So a delete whose range CROSSES a newline is computed in the model and spliced
    // (`lib/deleteRange.ts`). One that does not cross stays NATIVE, which is where
    // grapheme clusters (a single Backspace removes a whole emoji), the
    // revert-a-substitution behaviour, and macOS text substitution itself live.
    // `resolveKey`'s empty-node `deleteEmpty` still runs first: an empty text has no
    // boundary to cross, so nothing here claims it.
    if (md && value !== "") {
      const kind = deleteKind(e.nativeEvent);
      if (kind) {
        const r = deleteRange(kind, value, selStart, selEnd);
        if (value.slice(r.from, r.to).includes("\n")) {
          e.preventDefault();
          commitText(value.slice(0, r.from) + value.slice(r.to), r.from, r.from, false, { from: r.from, to: r.to });
          return;
        }
      }
    }

    // Mobile only: ⌥⌫ / ⌘⌫ / ⌥⌦ / ⌘⌦ remove the Mac's range — its word, or to the visual line's
    // edge as WebCore lays it out — as a model splice (lib/editKeys.ts); iPadOS deletes one
    // character, or nothing. After the markdown block, so a delete across a line stays that
    // block's; an EMPTY text is left to resolveKey's deleteEmpty below (its key map ignores
    // modifiers), as on the Mac.
    const del = deleteClaimFor(e.nativeEvent, value);
    if (del) {
      e.preventDefault();
      const r = editableDeleteRange(del, el, value, selStart, selEnd);
      if (r.from !== r.to) commitText(value.slice(0, r.from) + value.slice(r.to), r.from, r.from, true, { from: r.from, to: r.to });
      return;
    }

    let key: EditorKey = "other";
    if (e.key === "Enter") key = "enter";
    else if (e.key === "Tab") key = e.shiftKey ? "backtab" : "tab";
    else if (e.key === "Backspace") key = "deleteBackward";
    else if (e.key === "ArrowUp") key = e.shiftKey ? "shiftMoveUp" : "moveUp";
    else if (e.key === "ArrowDown")
      key = e.shiftKey ? "shiftMoveDown" : "moveDown";
    if (key === "other") return;

    let atFirstLine = true;
    let atLastLine = true;
    if (key === "moveUp" || key === "shiftMoveUp") {
      atFirstLine = caretLineInfo(el, value, selStart, md, p.fontSize).atFirstLine;
    }
    if (key === "moveDown" || key === "shiftMoveDown") {
      atLastLine = caretLineInfo(el, value, selEnd, md, p.fontSize).atLastLine;
    }

    // Only Tab/⇧Tab and Enter read the line under the caret, so only they pay to look.
    const isPrompt = rec.kind === "promptDraft";
    const listLine =
      isPrompt &&
      (key === "tab" || key === "backtab") &&
      mdLines(value).some(
        (l) => l.start <= selEnd && l.end >= selStart && isList(l.kind),
      );
    const bullet =
      isPrompt && key === "enter" ? bulletAtCaret(value, selStart, selEnd) : null;

    const decision = resolveKey(key, {
      isPrompt,
      listLine,
      bulletLine: bullet !== null,
      bulletBodyEmpty: bullet?.bodyEmpty ?? false,
      shift: e.shiftKey,
      cmd: meta,
      opt: e.altKey,
      caretAtStartEmpty: value === "",
      atFirstLine,
      atLastLine,
    });

    // ↑ / ↓ (and ⇧↑ / ⇧↓) inside a MARKDOWN prompt are computed from the editor's own layout
    // (`verticalCaretTarget`), never left to WebKit: its line navigation misreads the one-block-
    // per-line DOM and skips lines — a blank line, and with it the line beyond — on the Mac and
    // the iPad alike (Ryan, 2026-12-02; qa's `md/flat` ArrowUp block pins it against a flat row).
    // Only where resolveKey left the key native: on a first or last line it still leaves the node
    // or grows the node selection, as in every row. A prompt with no marker renders flat, which
    // WebKit navigates correctly, and stays native.
    if (
      md &&
      decision === "passthrough" &&
      !meta &&
      !e.altKey &&
      !e.ctrlKey &&
      (key === "moveUp" || key === "moveDown" || key === "shiftMoveUp" || key === "shiftMoveDown")
    ) {
      const up = key === "moveUp" || key === "shiftMoveUp";
      const extend = key === "shiftMoveUp" || key === "shiftMoveDown";
      const pts = selectionPoints(el) ?? { anchor: selStart, focus: selEnd };
      // A plain ↑ / ↓ over a selection leaves from its top or bottom edge, as on the Mac.
      const from = extend || selStart === selEnd ? pts.focus : up ? selStart : selEnd;
      const goal = vGoal.current && vGoal.current.offset === from ? vGoal.current.x : null;
      const t = verticalCaretTarget(el, value, from, up ? -1 : 1, goal);
      const to = t ? t.offset : up ? 0 : value.length;
      e.preventDefault();
      if (extend) setSelectionPoints(el, pts.anchor, to);
      else setSelectionOffsets(el, to);
      vGoal.current = t ? { x: t.x, offset: to } : null;
      // WebKit scrolls a caret it moved into view; one the page placed is scrolled here, by the
      // least that shows its line.
      const sc = el.closest(".outline-scroll") as HTMLElement | null;
      if (sc) {
        const c = caretBoxAt(el, to);
        const r = sc.getBoundingClientRect();
        if (c.top < r.top) sc.scrollTop -= r.top - c.top;
        else if (c.bottom > r.bottom) sc.scrollTop += c.bottom - r.bottom;
      }
      return;
    }

    if (decision === "newline") {
      // The contenteditable default would insert <div>/<br> structure — take over
      // and splice a literal newline into the model instead.
      e.preventDefault();
      insertText("\n");
      return;
    }
    if (decision === "newlineBullet" && bullet) {
      // Carry the marker verbatim — its own indent and its own bullet character, so the
      // new item lines up under the one it came from whatever level that was.
      e.preventDefault();
      insertText("\n" + bullet.marker);
      return;
    }
    if (decision === "endBullet" && bullet) {
      // Enter on an empty bullet ENDS the list: the marker goes and the caret stays on
      // the now-blank line. Without this the only way out of a list is to backspace the
      // marker you did not type.
      e.preventDefault();
      commitText(
        value.slice(0, bullet.lineStart) + value.slice(bullet.markerEnd),
        bullet.lineStart,
        undefined,
        false,
        { from: bullet.lineStart, to: bullet.markerEnd },
      );
      return;
    }
    if (decision === "indentText" || decision === "outdentText") {
      // Nest the BULLET, not the node. `indentLines` returns null when nothing would
      // move (⇧Tab on a list already at the left margin), and then this is a no-op
      // rather than an outdent of the node — Tab and ⇧Tab have to mean the same KIND of
      // thing on the same line, or the gesture is unpredictable.
      e.preventDefault();
      const r = indentLines(value, selStart, selEnd, decision === "indentText");
      // Several lines may move: no one splice to name, so the diff reads it (as before 8.1's review).
      if (r) commitText(r.text, r.start, r.end, false, { caret: null });
      return;
    }
    if (decision === "passthrough") {
      if (key === "tab" || key === "backtab") e.preventDefault();
      return; // native editing (typing, caret moves, backspace mid-text)
    }
    e.preventDefault();
    void performDecision(p.nodeId, decision, selStart, selEnd, value);
  };

  const onBlur = () => {
    // A pending typing style is the caret's, and the caret goes with the focus.
    pendingTyping.current = null;
    const s = useWindowState.getState();
    // The controller's focus-state subscription owns empty-node pruning — a
    // direct call here would double-schedule and the second delete rejects.
    if (s.focusId === p.nodeId && s.focusField === "main") {
      // The caret is leaving for nowhere (not another row): where it was, for ↑ / ↓.
      const el = edRef.current;
      noteCaretLeaving(p.nodeId, (el && selectionOffsets(el))?.start ?? lastSel.current);
      s.clearFocus();
    }
  };

  if (p.isFocused) {
    return (
      <div
        // Distinct key: the editor's children are imperative (buildRunDom), which
        // React doesn't know about — swapping branches must replace the DOM node,
        // or React appends the static span NEXT TO the leftover editor spans.
        key="editor"
        ref={edRef}
        className="node-text-wrap node-editor"
        style={wrapperStyle(rec, p.highlightColor)}
        contentEditable
        {...MOBILE_TEXT_TRAITS}
        autoCapitalize={caps.keyboardTraits ? (capStart.current ? "sentences" : "none") : undefined}
        onInput={onInput}
        onKeyDown={onKeyDown}
        onBlur={onBlur}
        onCompositionStart={() => {
          composing.current = true;
          composed.current = "";
          endCutComposition();
        }}
        onCompositionUpdate={(e) => {
          composed.current = e.data;
        }}
        onCompositionEnd={() => {
          composing.current = false;
          onInput();
        }}
        onPaste={(e) => {
          e.preventDefault();
          pasteIntoRow(p.nodeId, e.clipboardData.getData("text/plain"), insertText);
        }}
        onCopy={(e) => {
          // ⌘C is RAW text (never the browser's styled-HTML flavor).
          e.preventDefault();
          e.clipboardData.setData("text/plain", selectedRaw());
        }}
        onCut={(e) => {
          e.preventDefault();
          const el = edRef.current;
          const sel = el ? selectionOffsets(el) : null;
          if (!sel || sel.start === sel.end) return;
          e.clipboardData.setData("text/plain", value.slice(sel.start, sel.end));
          commitText(value.slice(0, sel.start) + value.slice(sel.end), sel.start, sel.start, false, { from: sel.start, to: sel.end });
        }}
        // NEVER set spellCheck={false} here. In WebKit that attribute is a HARD
        // GATE on the whole text-checking pipeline: Editor::markAllMisspellings-
        // AndBadGrammarInRanges early-returns on !isSpellCheckingEnabledFor()
        // BEFORE resolving which check types to run, so "false" also kills macOS
        // TEXT SUBSTITUTION — System Settings ▸ Keyboard ▸ Text Replacements
        // ("->" ⇒ "→") silently never fired (shipped bug, fixed). It costs no red
        // squiggles: continuous spell checking is a SEPARATE bit that WebKit reads
        // from the app's WebContinuousSpellCheckingEnabled default with a bare
        // boolForKey:, and we never set it, so absent ⇒ NO. Smart quotes/dashes DO
        // ride along on this gate — they are turned off in macos_defaults.rs.
        // …on the desktop. On iOS, `MOBILE_TEXT_TRAITS` sets it, because there the iOS
        // keyboard, not WebCore's TextChecker, owns substitution (lib/textTraits.ts).
      />
    );
  }

  return (
    <div
      key="static"
      className="node-text-wrap"
      onMouseDown={(e) =>
        pressRowText(e, p.nodeId, () => {
          const offset =
            e.currentTarget &&
            textOffsetFromPoint(e.currentTarget, e.clientX, e.clientY);
          return offset != null ? { type: "at", offset } : { type: "end" };
        })
      }
    >
      <StaticText
        rec={rec}
        highlightColor={p.highlightColor}
        md={md}
        fontSize={p.fontSize}
      />
    </div>
  );
});

/** A left press on a row's static text — or on its tracker chip (NodeRow, step 2.3), which is
 * the text's START: ⇧ extends a NODE selection from the live anchor or the focused node; any other
 * press clears the selection and focuses the row with the caret `caret()` names (read only then,
 * inside the press). Other buttons are left alone. */
export function pressRowText(e: React.MouseEvent, nodeId: string, caret: () => CaretIntent): void {
  if (e.button !== 0) return;
  // Without this, the mousedown's DEFAULT action (post-handler focus steal to
  // body) blurs the editor the click just focused.
  e.preventDefault();
  const sel = useSelection.getState();
  if (e.shiftKey) {
    // Shift-click extends a NODE selection from the focused node / live anchor.
    const anchor =
      sel.anchor ?? useWindowState.getState().focusId ?? nodeId;
    (document.activeElement as HTMLElement | null)?.blur();
    useWindowState.getState().clearFocus();
    sel.start(anchor, nodeId);
    return;
  }
  sel.clear();
  useWindowState.getState().focusNode(nodeId, "main", caret());
}

/** Clip flat [loc,len] ranges to [lo,hi) and rebase to lo — for markdown of a
 * selection slice. */
function segRanges(ranges: number[], lo: number, hi: number): number[] {
  const out: number[] = [];
  for (let i = 0; i + 1 < ranges.length; i += 2) {
    const a = Math.max(ranges[i], lo);
    const b = Math.min(ranges[i] + ranges[i + 1], hi);
    if (b > a) out.push(a - lo, b - a);
  }
  return out;
}

/** The secondary note line (⌘⇧N) — smaller, grey, below the text. Rendered only
 * while non-empty or focused. Plain text (no style runs — notes have no style
 * storage, matching the SwiftUI original). */
export const NoteEditor = memo(function NoteEditor(p: {
  nodeId: string;
  isNoteFocused: boolean;
}) {
  const subscribe = useMemo(() => subscribeNode(p.nodeId), [p.nodeId]);
  useSyncExternalStore(subscribe, () => nodeVersion(p.nodeId));
  const rec = mirror.get(p.nodeId);
  const taRef = useRef<HTMLTextAreaElement | null>(null);
  const [local, setLocal] = useState<string | null>(null);
  const focusEpoch = useWindowState((s) => (p.isNoteFocused ? s.focusEpoch : 0));
  const caretIntent = useWindowState((s) => (p.isNoteFocused ? s.caretIntent : null));

  useEffect(() => {
    if (p.isNoteFocused) setLocal((cur) => cur ?? mirror.get(p.nodeId)?.note ?? "");
    else setLocal(null);
  }, [p.isNoteFocused, p.nodeId]);

  useLayoutEffect(() => {
    if (!p.isNoteFocused) return;
    const ta = taRef.current;
    if (!ta) return;
    if (document.activeElement !== ta) ta.focus({ preventScroll: true });
    // The caret where it was asked for: ↑ / ↓ or a closed sheet bring it back to its old offset.
    const len = ta.value.length;
    const at = caretIntent?.type === "at" ? Math.min(caretIntent.offset, len) : caretIntent?.type === "start" ? 0 : len;
    ta.setSelectionRange(at, at);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p.isNoteFocused, focusEpoch]);

  // A composition the end of the edit cuts off, as in RowEditor; the note's text is sent as it is typed.
  const composed = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (!p.isNoteFocused) return;
    return () => {
      if (composed.current !== null && caps.caretSameStep) cutComposition(null, composed.current);
      composed.current = null;
    };
  }, [p.isNoteFocused, p.nodeId]);

  if (!rec) return null;
  if (rec.note === "" && !p.isNoteFocused) return null;

  if (p.isNoteFocused) {
    const value = local ?? rec.note;
    return (
      <div className="grow-wrap note-wrap" data-value={value}>
        <textarea
          ref={taRef}
          className="node-textarea note-textarea"
          value={value}
          rows={1}
          {...MOBILE_TEXT_TRAITS}
          onChange={(e) => {
            setLocal(e.target.value);
            void api.setNote(p.nodeId, e.target.value);
          }}
          onKeyDown={(e) => {
            // The first key after an accent left open in a row, as in RowEditor's own keydown (iOS).
            const bare = letterAfterCut(e);
            if (bare !== null) {
              e.preventDefault();
              document.execCommand("insertText", false, bare);
              return;
            }
            // Mobile only: the Mac's ⌥⌫ / ⌘⌫ / ⌥⌦ / ⌘⌦ (lib/editKeys.ts). A textarea has no IME
            // guard of its own; the claim stands down while composing.
            if (claimControlDelete(e, e.currentTarget)) return;
            const s = useWindowState.getState();
            if (
              e.key === "Escape" ||
              (e.metaKey && e.shiftKey && (e.key === "n" || e.key === "N"))
            ) {
              e.preventDefault();
              s.focusNode(p.nodeId, "main", { type: "end" });
            }
          }}
          onCompositionStart={() => {
            composed.current = "";
            endCutComposition();
          }}
          onCompositionUpdate={(e) => {
            composed.current = e.data;
          }}
          onCompositionEnd={() => {
            composed.current = null;
          }}
          onSelect={(e) => noteCaret(p.nodeId, e.currentTarget.selectionStart, "note")}
          onBlur={(e) => {
            const s = useWindowState.getState();
            if (s.focusId === p.nodeId && s.focusField === "note") {
              noteCaretLeaving(p.nodeId, e.currentTarget.selectionStart, "note");
              s.clearFocus();
            }
          }}
          // Same gate as the main editor above — spellCheck={false} would disable
          // macOS Text Replacement in notes too — on the desktop. On iOS,
          // `MOBILE_TEXT_TRAITS` sets it, because there the iOS keyboard, not WebCore's
          // TextChecker, owns substitution. This <textarea> is React-
          // controlled, and React skips writing .value when it already matches, so
          // unlike the contenteditable its DOM survives the input dispatch on its
          // own and needs no domMatchesRuns equivalent.
        />
      </div>
    );
  }
  return (
    <div
      // A tap region of its own on mobile (Phase 11.3); undefined, so no ref, on the desktop.
      ref={tapRegionRef}
      className="node-note-static"
      onMouseDown={(e) => {
        e.preventDefault();
        useWindowState.getState().focusNode(p.nodeId, "note", { type: "end" });
      }}
    >
      {rec.note}
      {/* Same trailing line box as the main text's sentinel, for the same reason — and
        * here the FOCUSED side already has one: the .grow-wrap::after mirror that
        * autosizes the textarea appends \200B, so a note ending in "\n" measured a line
        * taller focused (63px) than static (45.3px) until this. */}
      {rec.note.endsWith("\n") && <br />}
    </div>
  );
});
