import { useEffect, useState, useSyncExternalStore } from "react";
import { FocusPane } from "./components/FocusPane";
import { useFocusPane } from "./state/focusPane";
import { OutlineView } from "./components/OutlineView";
import { PairScreen } from "./components/PairScreen";
import { ProjectTracker, useTrackerPaneShown } from "./components/ProjectTracker";
import { trackerRowSize } from "./lib/trackerPane";
import { AskHost } from "./components/AskHost";
import { MenuHost } from "./components/MenuHost";
import { SettingsPanel } from "./components/SettingsPanel";
import { TemplateEditor } from "./components/TemplateEditor";
import { TopBar } from "./components/TopBar";
import { KeyboardBar } from "./components/KeyboardBar";
import { SelectionBar } from "./components/SelectionBar";
import {
  api,
  onFocusPaneSync,
  onRowMenuAction,
  onMenuUndoRedo,
  onNativePinch,
  onTemplatesMenuAction,
} from "./lib/api";
import { endAnimNow } from "./state/collapseAnim";
import {
  blockBold,
  blockFold,
  blockIndent,
  blockOutdent,
  blockToggleComplete,
  collapseSelectionToCaret,
  copyBlock,
  restoreCaret,
  caretOnDeleted,
  dbg,
  deleteBlockAndFocus,
  drillInto,
  installCaretKeeper,
  navigate,
  notePress,
  performRowMenuAction,
  setCollapsed,
  setCollapsedAll,
  zoomOut,
} from "./state/controller";
import { askOpen } from "./state/ask";
import { closeMenus } from "./state/menus";
import { mirror, startMirror, subscribeStructure } from "./state/mirror";
import { selectionIds, useSelection } from "./state/selection";
import { useSettings } from "./state/settings";
import {
  handleTemplatesMenuAction,
  templateEditorOpen,
} from "./state/templateEditor";
import { useWindowState } from "./state/windowState";
import { useSync } from "./state/sync";
import { useNotice } from "./state/notice";
import { takeJoinFold } from "./state/joinFold";
import { caps, isPhantomPress, MOBILE_BACKGROUND } from "./lib/platform";
import { installNativeInput, isNativePinchPayload } from "./lib/nativeInput";
import { installAccentKeys } from "./lib/cutComposition";
import { installKeyboard } from "./state/keyboard";
import { installPaneDrawer } from "./state/paneDrawer";
import { installSwitchCancels } from "./lib/switchCancels";
import { installTouchSelection } from "./state/touchSelect";
import { installPresentation, presentingNow, togglePresentation, usePresenting } from "./state/presentation";
import { looksLikePairingCode, PAIRING_CODE_REFUSED, PAIRING_CODE_REFUSED_MOBILE } from "./lib/pairingCode";

/** While a Join waits for the hub's outline, say so — rather than show an empty outline
 * that invites "let me import my backup" (an import is refused until it has landed). */
function JoinPendingBanner() {
  const joining = useSync((s) => s.phase === "joinPending");
  if (!joining) return null;
  return (
    <div className="join-pending" role="status">
      Joining — waiting for the hub's outline. It arrives with the first sync; anything
      you type meanwhile is kept and sent after it.
    </div>
  );
}

/** A transient in-app notice (`state/notice.ts`): something the app declined to do. */
function AppNotice() {
  const text = useNotice((s) => s.text);
  if (!text) return null;
  return (
    <div className="app-notice" role="status" onClick={() => useNotice.getState().clear()}>
      {text}
    </div>
  );
}

/** A pairing code may be pasted (or dropped) in ONE place, the pairing field
 * (`[data-pair-field]`): anywhere else — a row, a note, a template, a settings field — it
 * would become outline data, synced everywhere and kept in the hub's append-only log, with
 * the hub's bearer and Access secret inside it (attack-security M2). Window-level and
 * CAPTURE phase, so it is decided before any editor's own handler (React listens below the
 * window), on the Mac, the iPad and the iPhone alike. Its notice names where the code does belong:
 * the device being paired, on the Mac; Settings ▸ Sync's pairing field, on the device itself
 * (`caps.pairingFirstRun`; Phase 13, D13.12). The iPhone toolbar's Paste fires no event: `pasteInto`
 * (state/pasteTarget.ts) refuses there. */
function refuseStrayPairingCode(e: ClipboardEvent | DragEvent) {
  const t = e.target instanceof Element ? e.target : null;
  if (t?.closest("[data-pair-field]")) return;
  const data = "clipboardData" in e ? e.clipboardData : e.dataTransfer;
  const text = data?.getData("text/plain") ?? "";
  if (!looksLikePairingCode(text)) return;
  e.preventDefault();
  e.stopPropagation();
  e.stopImmediatePropagation();
  useNotice.getState().show(caps.pairingFirstRun ? PAIRING_CODE_REFUSED_MOBILE : PAIRING_CODE_REFUSED);
}

/** Keys while a NODE selection is live (nothing is first responder then) — the
 * OutlineSelectionKeyMonitor port. Runs in capture phase; every combo it doesn't
 * claim passes through. The block operations themselves live in `controller.ts`
 * (`blockIndent` … `blockFold`), shared with the touch selection bar (Phase 12, D12.10). */
function handleSelectionKey(e: KeyboardEvent): boolean {
  const sel = useSelection.getState();
  if (!sel.isActive()) return false;
  const ids = selectionIds();
  const s = useWindowState.getState();
  const done = () => {
    e.preventDefault();
    e.stopPropagation();
    sel.refresh();
  };
  if (e.key === "Escape") {
    // No ⋯-menu guard needed. On the Mac that menu is a native NSMenu running AppKit's own
    // modal loop, so while it's open Escape closes IT and never reaches the webview at all.
    // On mobile the in-app menu cannot be open over a live selection — opening it ends the
    // selection (`openRowMenu`) — and its own capture listener takes the Escape. One layer
    // per press, either way.
    e.preventDefault();
    sel.clear();
    return true;
  }
  if (e.key === "ArrowUp" || e.key === "ArrowDown") {
    const dir = e.key === "ArrowUp" ? -1 : 1;
    if (e.shiftKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      sel.step(dir, s.hideCompleted);
      return true;
    }
    if (e.altKey && !e.metaKey) {
      void api.moveBlockBy(ids, dir, s.hideCompleted).then(() => sel.refresh());
      done();
      return true;
    }
    if (!e.shiftKey && !e.altKey && !e.metaKey && !e.ctrlKey) {
      // A BARE arrow ends the selection and puts the caret back in the outline, just
      // outside the block. Nothing is first responder while a selection is live, so
      // before this the key fell through to no one and the selection was a dead end.
      e.preventDefault();
      e.stopPropagation();
      collapseSelectionToCaret(dir);
      return true;
    }
  }
  if (e.key === "Tab" && !e.metaKey) {
    // Indent expands the destination BEFORE the invoke (see blockIndent).
    if (e.shiftKey) void blockOutdent(ids);
    else void blockIndent(ids);
    done();
    return true;
  }
  if (e.metaKey && e.key === "Enter") {
    // Arms the hide-completed grace BEFORE the invoke, as ONE hold (see blockToggleComplete).
    void blockToggleComplete(ids);
    done();
    return true;
  }
  if (
    e.metaKey &&
    !e.shiftKey &&
    !e.altKey &&
    !e.ctrlKey &&
    (e.key === "b" || e.key === "B")
  ) {
    // Whole-text bold across the block, as a UNIFORM toggle (see blockBold). The
    // per-character ⌘B lives in RowEditor and needs a caret; nothing is first responder
    // while a selection is live, so this is the only place it can land.
    void blockBold(ids);
    done();
    return true;
  }
  if (e.metaKey && (e.key === "1" || e.key === "2" || e.key === "3")) {
    const kind =
      e.key === "1" ? "bulletPoint" : e.key === "2" ? "checkbox" : "promptDraft";
    // ⌘3 over two-or-more NON-prompt nodes FOLDS them into a single prompt — the
    // "collect these lines into a prompt" gesture (see blockFoldable for the rule); a
    // prompt already inside the range, or a single member, falls through to the per-node
    // form.
    if (kind === "promptDraft" && blockFold(ids)) {
      e.preventDefault();
      e.stopPropagation();
      return true;
    }
    void api.setKindBlock(ids, kind).then(() => sel.refresh());
    done();
    return true;
  }
  if (e.metaKey && (e.key === "c" || e.key === "C") && !e.shiftKey) {
    void copyBlock(ids);
    e.preventDefault();
    e.stopPropagation();
    return true;
  }
  if ((e.key === "Backspace" || e.key === "Delete") && !e.metaKey) {
    // Clears the selection AND lands the caret where the block was — deleting used to
    // leave nothing focused, so the cursor simply vanished.
    void deleteBlockAndFocus(ids);
    e.preventDefault();
    e.stopPropagation();
    return true;
  }
  return false;
}

/** Controls that are USING the live selection rather than leaving it behind — the glyph
 * column, which drags the whole block. Everything else drops it. */
const SELECTION_KEEPING_PRESS = ".glyph-slot, .prompt-line-bullet";

/** Any plain press outside a live selection drops it. The outline's own handlers only
 * covered rows and the blank background, so pressing a row's chevron/+/zoom/⋯, the top
 * bar, the focus pane or the settings popover left a tinted block on screen with nothing
 * acting on it — it read as stuck.
 *
 * Window-level and CAPTURE phase, so it resolves before React's root listeners. It stays a
 * MOUSEDOWN listener under the pointer gestures (Phase 10): no pointer event is ever
 * cancelled, so every press still delivers its mousedown — and on iOS a mousedown follows
 * only a TAP, so a finger landing to scroll never ends a selection. The sweep now arms at
 * pointerdown, i.e. BEFORE this runs; nothing depends on the old order: the sweep clears on
 * its own at a plain press, reads its anchor only when it begins, and the glyph reads
 * `selectionIds()` at its drag threshold. Two exemptions:
 *   • SHIFT, because that press EXTENDS the selection — RowEditor's static branch and the
 *     mouse sweep both resolve their range from the surviving anchor.
 *   • a glyph press on a row that is itself a MEMBER, because that drags the whole block:
 *     `dragGesture` reads `selectionIds()` at its 4px threshold, long after this ran.
 * The modifier guard otherwise matches the sweep's (`sweepGuard`), so "is this a plain
 * press" has ONE definition across the two.
 *
 * On mobile (`caps.touchSelection`, Phase 12.3) two presses come first and never end it:
 * iPadOS's phantom (−1, −1) press, which precedes the first finger tap after trackpad use
 * (it used to clear a trackpad-made selection too), and a press on the selection bar's own
 * buttons or on a control that keeps the selection (`[data-keeps-selection]`: the TopBar's
 * Undo / Redo — the Mac's ⌘Z keeps a selection too — and an inert ‹ › ⌂). The desktop runs neither line.
 *
 * `Element`, not `HTMLElement`: half the glyph column is SVG (`<circle>`, `<path>`), and
 * an instanceof HTMLElement test would miss exactly the presses the exemption is for. */
function clearSelectionOnOutsidePress(e: MouseEvent) {
  if (caps.touchSelection) {
    if (isPhantomPress(e)) return;
    if (e.target instanceof Element && e.target.closest("[data-selection-bar], [data-keeps-selection]")) return;
  }
  if (e.button !== 0 || e.shiftKey || e.metaKey || e.altKey || e.ctrlKey) return;
  const sel = useSelection.getState();
  if (!sel.isActive()) return;
  const t = e.target instanceof Element ? e.target : null;
  if (t && t.closest(SELECTION_KEEPING_PRESS) && t.closest(".node-row.selected")) {
    return;
  }
  sel.clear();
}

export default function App() {
  const [ready, setReady] = useState(false);

  useEffect(() => {
    void startMirror().then(() => {
      setReady(true);
      // A Join's outline that landed while no window was looking arrives folded (D8.15).
      void takeJoinFold();
    });
  }, []);

  // Deleted nodes must never linger as focus/drill/history targets. The caret's own row first: it
  // moves to the row above while the outline still draws the deleted one (`caretOnDeleted`).
  useEffect(() => {
    return mirror.onDeleted((ids, prior) => {
      caretOnDeleted(ids, prior);
      useWindowState.getState().purgeDeleted(ids);
      useFocusPane.getState().purgeDeleted(ids);
    });
  }, []);

  // The caret's keeper. On the Mac it gives the caret back when Settings, the template editor or a tracker
  // label edit closes, to the row that opening it took the caret from (Ryan, 2026-12-18). On mobile it holds
  // the hooks that move a live caret in the commit that takes its row away, and that focus a "+"'s new row.
  // Never gate it.
  useEffect(() => installCaretKeeper(), []);

  // A structural change can move/remove selection members — re-resolve.
  useEffect(() => {
    return subscribeStructure(() => useSelection.getState().refresh());
  }, []);

  useEffect(() => {
    window.addEventListener("paste", refuseStrayPairingCode, true);
    window.addEventListener("drop", refuseStrayPairingCode, true);
    return () => {
      window.removeEventListener("paste", refuseStrayPairingCode, true);
      window.removeEventListener("drop", refuseStrayPairingCode, true);
    };
  }, []);

  // A press anywhere outside the selection ends it (see the handler for the two presses
  // that are exempt). Window-level so it also covers the chrome the outline never sees. The same
  // listener notes the row the caret is in as the press begins, before the press blurs it, so a sheet
  // that press opens gives the caret back there when it closes (`notePress`): ONE listener, since qa's
  // TD4 pins the desktop window's press listeners.
  useEffect(() => {
    const onPress = (e: MouseEvent) => {
      notePress();
      clearSelectionOnOutsidePress(e);
    };
    window.addEventListener("mousedown", onPress, true);
    return () => window.removeEventListener("mousedown", onPress, true);
  }, []);

  // Native row (⋯) menu selections arrive as events from Rust — run them here.
  useEffect(() => {
    const un = onRowMenuAction((action, node) => {
      // Bare `void`: a rejection here (a template id that is no longer in the table, a store
      // error) would otherwise be an unhandled promise, which only reaches the dev
      // terminal via main.tsx's listener. Log it explicitly instead.
      void performRowMenuAction(action, node).catch((e) =>
        dbg(`row-menu-action ${action} failed: ${String(e)}`),
      );
    });
    return () => void un.then((f) => f());
  }, []);

  // The iPad main menu's Edit ▸ Undo / Redo (M2) reach the store through here, so they are
  // refused while a question or the template sheet is up — the menu bar must never change
  // the outline behind a modal, as ⌘Z is swallowed there below. The Mac's menu bar goes to
  // the store directly: its clicked Edit ▸ Undo behind the sheet, and while presenting, is the
  // accepted gap (an amendment on the Project Tracker's hub plan since its Phase 5 review).
  useEffect(() => {
    const un = onMenuUndoRedo((which) => {
      // Presentation Mode too (D13: nothing edits while it is on).
      if (askOpen() || templateEditorOpen() || presentingNow()) return;
      void (which === "undo" ? api.undo() : api.redo()).catch((e) => dbg(`menu ${which} failed: ${String(e)}`));
    });
    return () => void un.then((f) => f());
  }, []);

  // The TopBar Templates menu is native too; its choice opens the template editor.
  useEffect(() => {
    const un = onTemplatesMenuAction((action) => {
      void handleTemplatesMenuAction(action).catch((e) =>
        dbg(`templates-menu-action ${action} failed: ${String(e)}`),
      );
    });
    return () => void un.then((f) => f());
  }, []);

  // The focus pane is ONE pane across every window: a disc click in another window
  // arrives here (see focusPane's applyRemote). Its order needs no broadcast — it is node
  // data, so every window derives it from the same records.
  useEffect(() => {
    const un = onFocusPaneSync((s) => useFocusPane.getState().applyRemote(s));
    return () => void un.then((f) => f());
  }, []);

  // Trackpad pinch → font size (the MagnifyGesture port): WebKit delivers pinch as
  // proprietary gesture events with a cumulative scale; size = anchor × scale,
  // rounded and clamped, exactly like the SwiftUI app. Some configurations send
  // ctrl+wheel instead — same mapping through an accumulated float.
  //
  // Mobile (`caps.nativePinch`, Phase 3.1): iOS WebKit sends `gesture*` only for a two-finger
  // TOUCH pinch, and a pinch obeys what a key does there (principle 8) — AskHost swallows keys,
  // never gestures, so the handlers refuse it behind a question themselves, and its start closes
  // an open in-app menu (whose anchor row it would move). The trackpad's pinch arrives from a
  // native recognizer instead (`input://pinch`, below), sharing the same anchor.
  useEffect(() => {
    let anchor = 0;
    const start = (e: Event) => {
      e.preventDefault();
      if (caps.nativePinch) {
        if (askOpen()) return;
        closeMenus();
      }
      anchor = useWindowState.getState().fontSize;
    };
    const change = (e: Event) => {
      e.preventDefault();
      if (caps.nativePinch && askOpen()) return;
      const scale = (e as { scale?: number }).scale;
      // A degenerate pinch (two contacts down at one point: WebKit's scale is 0/0) reports NaN, and
      // NaN font size empties the outline until ⌘0 — only a finite, positive scale moves the size,
      // as the native pinch's shape guard already requires (Phase 11 review R14).
      if (anchor > 0 && typeof scale === "number" && Number.isFinite(scale) && scale > 0) {
        // A scale change invalidates every px offset an animation is mid-way through
        // (indents, drawer height), and a pinch is not a wheel event, so
        // OutlineView's onWheel guard never sees it. Cheap when nothing is running.
        endAnimNow();
        useWindowState.getState().setFont(anchor * scale);
      }
    };
    const end = (e: Event) => {
      e.preventDefault();
      anchor = 0;
    };
    let wheelFloat: number | null = null;
    let wheelReset: ReturnType<typeof setTimeout> | null = null;
    const wheel = (e: WheelEvent) => {
      if (!e.ctrlKey) return; // plain wheel = scroll
      e.preventDefault();
      const s = useWindowState.getState();
      if (wheelFloat === null) wheelFloat = s.fontSize;
      wheelFloat = Math.min(40, Math.max(9, wheelFloat * Math.exp(-e.deltaY * 0.01)));
      s.setFont(wheelFloat);
      if (wheelReset) clearTimeout(wheelReset);
      wheelReset = setTimeout(() => {
        wheelFloat = null;
      }, 300);
    };
    window.addEventListener("gesturestart", start, { passive: false });
    window.addEventListener("gesturechange", change, { passive: false });
    window.addEventListener("gestureend", end, { passive: false });
    window.addEventListener("wheel", wheel, { passive: false });
    // iOS: the trackpad pinch (a transform event, never touches) from the native recognizer on
    // the web view's superview. A start anchors only once, so a later WebKit that also sent
    // `gesture*` could not re-anchor mid-gesture; behind a question nothing moves.
    const unPinch = caps.nativePinch
      ? onNativePinch((p) => {
          if (!isNativePinchPayload(p)) return;
          if (p.phase === "end") {
            anchor = 0;
            return;
          }
          if (askOpen()) return;
          if (p.phase === "start") {
            closeMenus();
            if (anchor === 0) anchor = useWindowState.getState().fontSize;
          } else if (anchor > 0 && p.scale !== undefined) {
            endAnimNow();
            useWindowState.getState().setFont(anchor * p.scale);
          }
        })
      : null;
    return () => {
      window.removeEventListener("gesturestart", start);
      window.removeEventListener("gesturechange", change);
      window.removeEventListener("gestureend", end);
      window.removeEventListener("wheel", wheel);
      void unPinch?.then((f) => f());
    };
  }, []);

  // Window-level shortcuts (the OutlineView keyboardShortcuts / commands port).
  useEffect(() => {
    const onSelKey = (e: KeyboardEvent) => {
      // The template editor is modal, and so is the in-app confirm: no node selection acts
      // behind either. (This listener registers before AskHost's, so the ask's own key
      // swallow cannot reach it first.) Nor behind Presentation Mode, which ended the selection
      // on entering and hides the outline (step 5.1).
      if (templateEditorOpen() || askOpen() || presentingNow()) return;
      handleSelectionKey(e);
    };
    window.addEventListener("keydown", onSelKey, true);
    const onKey = (e: KeyboardEvent) => {
      const s = useWindowState.getState();
      // ⌘⇧P is Play (Ryan, 2026-12-23): into Presentation Mode and out of it, so it is read before the
      // gate below. Not over what is modal, nor over open Settings, whose Esc is not Presentation Mode's
      // either; one press, one toggle, however long it is held.
      if (e.metaKey && e.shiftKey && !e.altKey && !e.ctrlKey && (e.key === "p" || e.key === "P")) {
        e.preventDefault();
        if (!e.repeat && !templateEditorOpen() && !askOpen() && !useSettings.getState().settingsOpen) togglePresentation();
        return;
      }
      if (templateEditorOpen() || presentingNow()) {
        // The template editor is modal, so the outline behind it takes none of these —
        // except the font size, which scales the editor too. ⌘Z is SWALLOWED rather
        // than ignored: left unhandled it falls through to the native Edit ▸ Undo,
        // which would undo the outline the user cannot see. (The editor's own fields
        // claim their ⌘Z before it gets here.) Presentation Mode (step 5.1) is the same:
        // the outline and the focus pane are hidden behind it and nothing edits (D13), so
        // ⌥⇧F, ⌘[ / ⌘], ⌘E / ⌘D and ⌘⇧E / ⌘⇧D stand down and ⌘Z / ⇧⌘Z are swallowed, while
        // ⌘= / ⌘− / ⌘0 still scale the lanes with the text size (D17).
        if (!e.metaKey || e.ctrlKey || e.altKey) return;
        if (e.key === "z" || e.key === "Z") {
          e.preventDefault();
          return;
        }
        if (e.shiftKey || !["=", "+", "-", "0"].includes(e.key)) return;
      }
      // ⌥⇧F toggles the focus pane. It carries no ⌘, so it must resolve BEFORE the
      // ⌘ gate below. Matched on e.code, NEVER e.key: macOS rewrites the character
      // under Option (⌥⇧F yields "Ï"), so e.key has no usable identity here — and
      // the preventDefault is what stops that "Ï" being typed into a focused editor.
      if (e.altKey && e.shiftKey && !e.metaKey && !e.ctrlKey && e.code === "KeyF") {
        e.preventDefault();
        s.toggleFocusPane();
        return;
      }
      // A bare ↑ / ↓ with nothing holding the caret brings it back (Ryan, 2026-12-18: Escape is
      // the one way to put it away) — to the row it was last in, else a row on screen
      // (`restoreCaret`). A row being edited took its own arrows first; a live node selection
      // took them in capture; a field anywhere else keeps them, as does a modal.
      if (
        (e.key === "ArrowUp" || e.key === "ArrowDown") &&
        !e.metaKey &&
        !e.altKey &&
        !e.ctrlKey &&
        !e.shiftKey
      ) {
        if (!e.defaultPrevented && !e.isComposing && restoreCaret(e.key === "ArrowUp" ? -1 : 1)) {
          e.preventDefault();
        }
        return;
      }
      const meta = e.metaKey;
      if (!meta) return;
      if (import.meta.env.DEV && e.ctrlKey && e.shiftKey && e.code === "Digit7") {
        // Dev: ⌘⌃⇧7 seeds a large synthetic tree for performance testing. DEV-gated: the
        // seed_demo command ships registered, so an ungated hook let ⌘⌃⇧7 inject ~11k
        // nodes into the user's real outline in a release build.
        e.preventDefault();
        void api.seedDemo(40, 25, 10).then((n) => console.log(`seeded ${n}`));
      } else if (import.meta.env.DEV && e.ctrlKey && e.shiftKey && e.code === "Digit8") {
        // Dev: ⌘⌃⇧8 measures the idle rAF ceiling (no animation) — tells 60Hz-capped
        // webview apart from animation jank.
        e.preventDefault();
        void import("./state/perfMeter").then((m) =>
          m.measureFrames("idle-baseline", 600),
        );
      } else if (!e.shiftKey && (e.key === "=" || e.key === "+")) {
        e.preventDefault();
        endAnimNow(); // a scale change invalidates in-flight px offsets — see the pinch
        s.adjustFont(1);
      } else if (!e.shiftKey && e.key === "-") {
        e.preventDefault();
        endAnimNow();
        s.adjustFont(-1);
      } else if (!e.shiftKey && e.key === "0") {
        e.preventDefault();
        endAnimNow();
        s.resetFont();
      } else if (e.key === "[") {
        // Back / Forward leave the caret somewhere (`navigate`; Ryan, 2026-12-18).
        e.preventDefault();
        navigate(() => s.goBack());
      } else if (e.key === "]") {
        e.preventDefault();
        navigate(() => s.goForward());
      } else if (!e.altKey && !e.ctrlKey && (e.key === "o" || e.key === "O")) {
        // ⌘O zooms into the row the caret is in, the caret kept where it is; ⌘⇧O zooms out one
        // level (Ryan, 2026-12-18). ⌘O with no caret does nothing.
        e.preventDefault();
        if (e.shiftKey) zoomOut();
        else if (s.focusId !== null) drillInto(s.focusId);
      } else if (e.shiftKey && (e.key === "d" || e.key === "D")) {
        e.preventDefault();
        setCollapsedAll(false); // ⌘⇧D expand all (per window)
      } else if (e.shiftKey && (e.key === "e" || e.key === "E")) {
        e.preventDefault();
        setCollapsedAll(true); // ⌘⇧E collapse all (per window)
      } else if (!e.shiftKey && !e.altKey && (e.key === "e" || e.key === "E")) {
        // ⌘E collapse / ⌘D expand the focused node (the setCollapsedFocused
        // port) — no-ops without a focused parent node, like the original.
        e.preventDefault();
        if (s.focusId && mirror.hasChildren(s.focusId))
          setCollapsed(s.focusId, true);
      } else if (!e.shiftKey && !e.altKey && (e.key === "d" || e.key === "D")) {
        e.preventDefault();
        if (s.focusId && mirror.hasChildren(s.focusId))
          setCollapsed(s.focusId, false);
      } else if (!e.shiftKey && (e.key === "z" || e.key === "Z")) {
        // The page sees ⌘Z first and claims it, so this IS the outline's ⌘Z — on the Mac,
        // whose Edit ▸ Undo carries the ⌘Z key equivalent but fires only for a ⌘Z the page
        // left unprevented (which this preventDefault makes none), and on the iPad, whose
        // menu-bar Undo carries no key equivalent at all (platform/ios.rs). Both menus'
        // Undo items, when CLICKED, go to the same store undo directly.
        e.preventDefault();
        void api.undo();
      } else if (e.shiftKey && (e.key === "z" || e.key === "Z")) {
        e.preventDefault();
        void api.redo();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("keydown", onSelKey, true);
    };
  }, []);

  // iOS: the native key bridge (Phase 3.1). A View command, an edit action or UIKit's undo
  // arrives from native code as ONE synthetic keydown at the focused element, so every handler
  // above runs exactly as for the key; and a View command's trusted key that nothing prevented
  // is claimed. Declared AFTER the window-level shortcuts, so the claim (window bubble) runs
  // after App's own handler. The desktop never listens.
  useEffect(() => (caps.nativeKeyBridge ? installNativeInput() : undefined), []);

  // iOS: the key after an accent left open in another field (⌥E, then a finger), without the accent.
  useEffect(() => (caps.nativeKeyBridge ? installAccentKeys() : undefined), []);

  // Mobile: the soft keyboard (Phase 12.2, D12.1) — native code ends the web view at a docked
  // soft keyboard and says so on `input://keyboard`; this window keeps what it heard
  // (`state/keyboard.ts`). The desktop never listens.
  useEffect(() => (caps.keyboardAvoidance ? installKeyboard() : undefined), []);

  // The iPhone: the focus pane is a left drawer over the outline (Phase 13, D13.25–D13.27) — its
  // opening dismisses the soft keyboard (and is refused while the pairing card shows), a focus while
  // it is open closes it, and Escape closes it when it is topmost (`state/paneDrawer.ts`). Installed
  // for the phone idiom at every width: each reaction asks the live pane line (Phase 15, D15.2 — from
  // 700 px the pane is the iPad's in-grid sidebar), and the module carries the pane's state across that
  // line (D15.4). The Mac and the iPad install nothing.
  useEffect(() => (caps.paneDrawer ? installPaneDrawer() : undefined), []);

  // The phone: at a layout switch — either line crossed, or the page's width moved by more than a few
  // px (the iPhone Duo opening, closing or turning) — a press in progress is cancelled, so no row menu,
  // lift, reorder or grip write from before it lands after it (Phase 15, D15.4; `lib/switchCancels.ts`).
  // The Mac and the iPad install nothing.
  useEffect(() => (caps.paneDrawer ? installSwitchCancels() : undefined), []);

  // Mobile: touch multi-select (Phase 12.3) — the mode ends with its selection, and a field taking
  // focus ends the selection (`state/touchSelect.ts`). The desktop installs nothing.
  useEffect(() => (caps.touchSelection ? installTouchSelection() : undefined), []);

  // Presentation Mode (the Project Tracker plan's D11, step 5.1; `state/presentation.ts`): Esc leaves it
  // when no other layer owns that Esc, and it leaves by itself when the pane can no longer be drawn. Where
  // there is tracker UI (the desktop and the iPad); the iPhone installs nothing.
  useEffect(() => (caps.projectTracker ? installPresentation() : undefined), []);

  const bgTint = useSettings((s) => s.bgTint);
  // Mobile has no glass behind the window to tint, so its background is solid.
  const shellStyle = {
    background: caps.solidBackground ? MOBILE_BACKGROUND : `rgba(10, 10, 14, ${bgTint})`,
  } as React.CSSProperties;

  const focusLayout = useWindowState((s) => s.focusPaneLayout);
  const trackerShown = useTrackerPaneShown();
  // Presentation Mode (step 5.2): the pane laid over the whole body, the rest of it hidden (styles.css).
  const presenting = usePresenting() && trackerShown;
  const trackerHeight = useWindowState((s) => s.tracker.paneHeight);
  const phase = useSync((s) => s.phase);
  const nodes = useSyncExternalStore(subscribeStructure, () => mirror.nodeCount());
  // Mobile's first run (Phase 8.3): an EMPTY store that has not joined yet (or is waiting
  // for its first pull) shows the pairing screen in place of the outline — no "+", nothing
  // to type into. Only once the phase is KNOWN: a joined device must never flash it while
  // `sync_phase` is still on its way.
  const showPair =
    caps.pairingFirstRun && nodes === 0 && (phase === "unconfigured" || phase === "joinPending");

  if (!ready) return <div className="app-shell" style={shellStyle} />;
  return (
    <div className="app-shell" style={shellStyle}>
      <TopBar />
      {showPair ? (
        <PairScreen joining={phase === "joinPending"} />
      ) : (
        <>
          <JoinPendingBanner />
          {/* The focus pane and the outline share a grid whose areas restack: "top" stacks
              them (focus strip above outline), "sidebar" puts them side by side (focus left).
              Both stay MOUNTED across the switch, so it never remounts the outline. The Project
              Tracker pane and its divider (D9: while a project counts, in a regular-width window)
              take two more rows of the main column, above the outline (`.with-tracker`); they
              mount and unmount in a slot of their own, so neither the focus pane nor the outline
              ever remounts for them. Presenting (`.presenting`, Presentation Mode), the pane is laid over the
              whole body and the rest of it is hidden and inert, each still mounted in its own cell. */}
          <div
            className={"app-body" + (focusLayout === "sidebar" ? " sidebar" : "") + (trackerShown ? " with-tracker" : "") + (trackerShown && trackerHeight === 0 ? " tracker-collapsed" : "") + (presenting ? " presenting" : "")}
            style={trackerShown ? ({ "--tracker-row": trackerRowSize(trackerHeight) } as React.CSSProperties) : undefined}
          >
            <FocusPane />
            {trackerShown && <ProjectTracker />}
            <OutlineView />
          </div>
        </>
      )}
      <SettingsPanel />
      {/* The window's one in-app menu (the ⋯ and Templates menus on mobile; idle on the Mac). */}
      <MenuHost />
      <TemplateEditor />
      {/* The in-app confirm, where `confirmAction()` has no native alert (mobile). */}
      {!caps.nativeConfirm && <AskHost />}
      <AppNotice />
      {/* Mobile: the toolbar above the soft keyboard (Phase 12.1); never on the Mac. */}
      {caps.keyboardToolbar && <KeyboardBar />}
      {/* Mobile: the selection bar while a touch selection is live (Phase 12.3); never on the Mac.
          Nothing is focused while one is live, so it and the keyboard toolbar never coexist. */}
      {caps.touchSelection && <SelectionBar />}
    </div>
  );
}
