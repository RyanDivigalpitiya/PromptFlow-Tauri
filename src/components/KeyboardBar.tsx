import { Fragment, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { barGroupsFor, barMayShow, barModeFor, fieldFacts, KB_EASE, type BarAction, type BarMode } from "../lib/keyboardModel";
import { dispatchKey, TOOLBAR_KEYS, type ToolbarKey } from "../lib/nativeInput";
import { caps } from "../lib/platform";
import { tapRegionWith } from "../lib/touchPress";
import { dbg, performRowMenuAction, zoomFromRow } from "../state/controller";
import { dismissField, useKeyboard, type KeyboardState } from "../state/keyboard";
import { pasteInto } from "../state/pasteTarget";
import { keyboardClick, openKindMenu, useMenuOpenFrom } from "../state/menus";
import { mirror, nodeVersion, subscribeNode, subscribeUndo, undoVersionNow } from "../state/mirror";
import { useWindowState } from "../state/windowState";
import { keepCaretOnStripPress, StripButton, StripDivider, useBottomBar } from "./ActionStrip";
import {
  CompleteGlyph,
  HideKeyboardGlyph,
  IndentGlyph,
  KindGlyph,
  LetterGlyph,
  MoveGlyph,
  NewLineGlyph,
  NoteGlyph,
  OutdentGlyph,
  PasteGlyph,
  PinGlyph,
  RedoGlyph,
  TrashGlyph,
  UndoGlyph,
  ZoomGlyph,
} from "./stripGlyphs";
import { topbarScale } from "./TopBar";

/** The toolbar above the soft keyboard (Phase 12.1, design-p12 §4.3; mobile only, behind
 * `caps.keyboardToolbar`, rendered by App after the notice).
 *
 * WHEN IT SHOWS: a field is focused (`barModeFor(document.activeElement)`) and the keyboard is a
 * docked SOFT keyboard of this app's (`barMayShow` — never above a hardware keyboard's bar, a
 * floating keyboard or another app's), recomputed at every focus change and keyboard event. A
 * window wholly above the keyboard (overlap 0) still gets it, at its own bottom. Its MODE is the
 * focused field's: `outline` (a row's editor) offers the outline's actions (New line among them, Phase
 * 13: ⇧Enter, a line break inside a bullet or a checkbox, which a touch-only phone had no route to —
 * after Indent on the iPhone, so it is in view without a scroll; after Underline on the iPad),
 * `note` and `sheet`
 * Undo / Redo, `field` (the pairing field) Dismiss alone — WebKit's own ‹ › Done bar is switched off
 * (`disableInputAccessoryView`), so on an iPhone this is the one way to put the keyboard down.
 *
 * WHAT A BUTTON DOES (D12.4): it dispatches the desktop's key at the focused field —
 * `dispatchKey(TOOLBAR_KEYS[k], "toolbar")`, so `bridgedVia` says `toolbar` — and every layer the
 * Mac has runs as for the key: RowEditor's `resolveKey` (Tab on a prompt's list line indents the
 * TEXT), its ⌘B/I/U at the live selection, App's ⌘Z, the template sheet's own histories, AskHost's
 * swallow. Kind opens a picker (`openKindMenu`). Dismiss is a BLUR, never Escape (D12.5: Escape on an
 * empty row deletes it and focuses the row above; a blur lets the defocus prune remove it, as a
 * click-away does on the Mac). Every button keeps the caret with its MOUSEDOWN; inert ones are
 * `aria-disabled`: Undo / Redo from the store's history in `outline` and `note`, B / I / U while
 * the editor's selection is collapsed (a collapsed ⌘B would still send a `set_text`).
 *
 * ITS ENTRANCE RIDES THE KEYBOARD (D12.12): mounted at a keyboard `show`, it starts translated down
 * by the keyboard's overlap and, a frame later, eases to rest over the event's duration on
 * `KB_EASE`; at a `change` it is already in place; at a `hide` it unmounts at once (the web view
 * grows at that moment, so an exit would play at the bottom of a taller page). Reduced motion: no
 * transition. While mounted it publishes `--pf-bottom-bar`. */
export function KeyboardBar() {
  const kb = useKeyboard();
  const active = useSyncExternalStore(subscribeFocus, activeElementNow);
  // A row's editor can leave the document with no focus event (its row deleted with none to take the
  // caret): the focus id changing re-reads the active element.
  const focusId = useWindowState((s) => s.focusId);
  const fontSize = useWindowState((s) => s.fontSize);
  // The keyboard `show` whose entrance has played, so a remount within one keyboard session (focus
  // moving between fields) never replays it.
  const played = useRef(0);
  // A commit that removed the focused editor (no focus event follows a removal in WebKit) is read
  // once it has landed: the active element is no longer the one this render saw.
  const [, recheck] = useReducer((n: number) => n + 1, 0);
  useLayoutEffect(() => {
    if (document.activeElement !== active) recheck();
  });
  const field = active && active.isConnected ? active : null;
  const mode = barModeFor(fieldFacts(field));
  if (!caps.keyboardToolbar || mode === null || !field || !shows(kb)) return null;
  return <Strip mode={mode} field={field} focusId={focusId} fontSize={fontSize} kb={kb} played={played} />;
}

/** The keyboard as it now stands may carry the toolbar: not hiding, and `barMayShow`. */
function shows(kb: KeyboardState): boolean {
  return kb.phase !== "hide" && barMayShow(kb);
}

/** Focus changes, for `useSyncExternalStore`: a field gaining focus re-reads at once; one losing it
 * re-reads a task later, so focus moving from one field to the next inside one React commit (a new
 * row's editor taking over from the old one's) never unmounts the bar between them. */
function subscribeFocus(cb: () => void): () => void {
  let t = 0;
  const later = () => {
    window.clearTimeout(t);
    t = window.setTimeout(cb, 0);
  };
  document.addEventListener("focusin", cb, true);
  document.addEventListener("focusout", later, true);
  return () => {
    window.clearTimeout(t);
    document.removeEventListener("focusin", cb, true);
    document.removeEventListener("focusout", later, true);
  };
}
const activeElementNow = (): Element | null => document.activeElement;

/** `run`: a row action on the editor's row (the iPhone's, 2026-12-04), instead of a key. */
type Act = { action: string; label: string; key?: ToolbarKey; glyph: ReactNode; run?: (nodeId: string) => void; tone?: "warning" };

const ACT: Record<Exclude<BarAction, "kind">, Act> = {
  outdent: { action: "outdent", label: "Outdent", key: "outdent", glyph: <OutdentGlyph /> },
  indent: { action: "indent", label: "Indent", key: "indent", glyph: <IndentGlyph /> },
  moveUp: { action: "moveUp", label: "Move up", key: "moveUp", glyph: <MoveGlyph dir="up" /> },
  moveDown: { action: "moveDown", label: "Move down", key: "moveDown", glyph: <MoveGlyph dir="down" /> },
  complete: { action: "complete", label: "Complete", key: "complete", glyph: <CompleteGlyph /> },
  bold: { action: "bold", label: "Bold", key: "bold", glyph: <LetterGlyph letter="B" /> },
  italic: { action: "italic", label: "Italic", key: "italic", glyph: <LetterGlyph letter="I" /> },
  underline: { action: "underline", label: "Underline", key: "underline", glyph: <LetterGlyph letter="U" /> },
  newline: { action: "newline", label: "New line", key: "newline", glyph: <NewLineGlyph /> },
  undo: { action: "undo", label: "Undo", key: "undo", glyph: <UndoGlyph /> },
  redo: { action: "redo", label: "Redo", key: "redo", glyph: <RedoGlyph /> },
  // The row's own actions, which left the iPhone's rows (Ryan, 2026-12-04). Each runs inside the
  // tap, as the row menu's items do: Add note focuses the note synchronously, so the keyboard stays.
  zoom: { action: "zoom", label: "Zoom in", glyph: <ZoomGlyph />, run: (id) => zoomFromRow(id) },
  paste: { action: "paste", label: "Paste", glyph: <PasteGlyph />, run: (id) => void pasteInto(id) },
  pin: {
    action: "pin",
    label: "Pin to Focus",
    glyph: <PinGlyph pinned={false} />,
    run: (id) => void performRowMenuAction(mirror.get(id)?.isHighlighted ? "unpin" : "pin", id),
  },
  note: { action: "note", label: "Add note", glyph: <NoteGlyph />, run: (id) => void performRowMenuAction("note", id) },
  delete: { action: "delete", label: "Delete", glyph: <TrashGlyph />, run: (id) => void performRowMenuAction("delete", id), tone: "warning" },
};

const STYLE_ACTIONS: ReadonlySet<string> = new Set(["bold", "italic", "underline"]);
const HISTORY_ACTIONS: ReadonlySet<string> = new Set(["undo", "redo"]);

/** The mode's groups, left to right, split by dividers (the Kind button is placed by `Strip`): the
 * order is `barGroupsFor`'s — on the iPhone New line sits after Indent, in view at rest
 * (`caps.newlineBesideIndent`, Ryan's), on the iPad after Underline. */
function groupsFor(mode: BarMode): (Act | "kind")[][] {
  return barGroupsFor(mode, caps.newlineBesideIndent).map((g) => g.map((a) => (a === "kind" ? "kind" : ACT[a])));
}

const noSubscribe = () => () => {};

function Strip({
  mode,
  field,
  focusId,
  fontSize,
  kb,
  played,
}: {
  mode: BarMode;
  field: Element;
  focusId: string | null;
  fontSize: number;
  kb: KeyboardState;
  played: { current: number };
}) {
  const fontPx = 16 * topbarScale(fontSize);
  const rootRef = useRef<HTMLDivElement>(null);
  const region = useMemo(() => tapRegionWith(rootRef), []);
  useBottomBar(rootRef, fontPx);

  // The row the editor belongs to (its glyph is the Kind button's; the picker acts on it).
  const nodeId = mode === "outline" ? ((field.closest<HTMLElement>(".node-row[data-node-id]")?.dataset.nodeId ?? focusId) || null) : null;
  const subNode = useMemo(() => (nodeId ? subscribeNode(nodeId) : noSubscribe), [nodeId]);
  useSyncExternalStore(subNode, () => (nodeId ? nodeVersion(nodeId) : 0));
  const kind = nodeId ? mirror.get(nodeId)?.kind : undefined;
  const pinned = nodeId ? mirror.get(nodeId)?.isHighlighted === true : false;
  const kindRef = useRef<HTMLButtonElement>(null);
  const kindOpen = useMenuOpenFrom(kindRef);

  // Undo / Redo follow the store's own history in `outline` and `note`; the sheet's histories are
  // its own and not observable, so there both stay enabled.
  useSyncExternalStore(subscribeUndo, undoVersionNow);
  const history = mirror.undoState();

  // B / I / U are inert while the editor's selection is collapsed (re-read at every change).
  const [collapsed, setCollapsed] = useState(true);
  useEffect(() => {
    if (mode !== "outline") return;
    const read = () => {
      const s = window.getSelection();
      setCollapsed(!s || s.rangeCount === 0 || s.isCollapsed || !field.contains(s.anchorNode) || !field.contains(s.focusNode));
    };
    read();
    document.addEventListener("selectionchange", read);
    return () => document.removeEventListener("selectionchange", read);
  }, [mode, field]);

  // The entrance (D12.12): only at a keyboard `show` not yet played, with an overlap to ride and
  // motion allowed. Starts translated by the overlap; the layout effect flushes that style, and the
  // next frame eases it to rest.
  const [enter, setEnter] = useState<{ y: number; run: boolean } | null>(() => {
    if (kb.phase !== "show" || kb.seq === played.current) return null;
    const still = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
    return !still && kb.overlap > 0 && kb.duration > 0 ? { y: kb.overlap, run: false } : null;
  });
  // Marked played once mounted (never during render: StrictMode renders twice).
  useLayoutEffect(() => {
    if (kb.phase === "show") played.current = kb.seq;
  }, [kb.phase, kb.seq, played]);
  useLayoutEffect(() => {
    if (!enter || enter.run) return;
    void rootRef.current?.getBoundingClientRect();
    const id = requestAnimationFrame(() => setEnter({ y: enter.y, run: true }));
    return () => cancelAnimationFrame(id);
  }, [enter]);
  const motion = enter
    ? enter.run
      ? { transform: "none", transition: `transform ${Math.round(kb.duration)}ms ${KB_EASE}` }
      : { transform: `translateY(${enter.y}px)`, transition: "none" }
    : {};

  const press = (a: Act) => () => {
    if (a.run) {
      if (nodeId) a.run(nodeId);
      return;
    }
    if (a.key) dispatchKey(TOOLBAR_KEYS[a.key], "toolbar");
  };
  const inert = (a: Act): boolean => {
    if (a.run) return !nodeId || (a.action !== "delete" && a.action !== "paste" && kind === "line");
    if (STYLE_ACTIONS.has(a.action)) return collapsed;
    if (HISTORY_ACTIONS.has(a.action) && mode !== "sheet") return a.action === "undo" ? !history.canUndo : !history.canRedo;
    return false;
  };
  const groups = groupsFor(mode);

  return (
    <div
      ref={region}
      className={"action-strip kb-bar" + (groups.length === 0 ? " strip-lone" : "")}
      role="toolbar"
      aria-label="Keyboard toolbar"
      data-mode={mode}
      style={{ fontSize: fontPx, ...motion }}
      onMouseDown={keepCaretOnStripPress}
      onTransitionEnd={(e) => {
        if (e.target === e.currentTarget && e.propertyName === "transform") setEnter(null);
      }}
    >
      {groups.length > 0 && (
        <div className="strip-row">
          {groups.map((g, i) => (
            <Fragment key={i}>
              {i > 0 && <StripDivider />}
              {g.map((a) =>
                a === "kind" ? (
                  <StripButton
                    key="kind"
                    label="Kind"
                    data={{ "data-kb-action": "kind" }}
                    buttonRef={kindRef}
                    popup={{ expanded: kindOpen }}
                    onPress={(e) => {
                      if (!nodeId) return;
                      void openKindMenu(e.currentTarget, nodeId, { keyboard: keyboardClick(e) }).catch((err) => dbg(`kind menu failed: ${String(err)}`));
                    }}
                  >
                    <KindGlyph kind={kind} />
                  </StripButton>
                ) : (
                  <StripButton
                    key={a.action}
                    label={a.action === "pin" && pinned ? "Unpin from Focus" : a.label}
                    data={{ "data-kb-action": a.action }}
                    inert={inert(a)}
                    tone={a.tone}
                    onPress={press(a)}
                  >
                    {a.action === "pin" ? <PinGlyph pinned={pinned} /> : a.glyph}
                  </StripButton>
                ),
              )}
            </Fragment>
          ))}
        </div>
      )}
      <div className="strip-cell">
        <StripButton
          label="Hide keyboard"
          data={{ "data-kb-action": "dismiss" }}
          onPress={() => {
            // D12.5: a blur, never Escape — the row's onBlur clears focus and the controller's
            // defocus prune removes an abandoned empty row, exactly as a click-away does on the Mac
            // (the keyboard's own hide key ends an edit through the same call: gate 4's G4-1).
            dismissField();
          }}
        >
          <HideKeyboardGlyph />
        </StripButton>
      </div>
    </div>
  );
}
