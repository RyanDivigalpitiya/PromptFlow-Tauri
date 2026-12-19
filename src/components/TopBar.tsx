import { useMemo, useRef, useSyncExternalStore } from "react";
import { api } from "../lib/api";
import { topbarFitScale, undoInTopbar } from "../lib/chromeFit";
import { OutlineLayout } from "../lib/layout";
import { caps } from "../lib/platform";
import { indicatorView } from "../lib/syncIndicator";
import { keepCaretOnBarPress, useChromeLeft, useWindowWidth } from "../lib/windowChrome";
import { usePopoverPhase } from "./popover/PopoverTail";
import { SyncPopover } from "./SyncPopover";
import { askOpen } from "../state/ask";
import { dbg, navigate, setHideCompleted } from "../state/controller";
import { keyboardClick, openTemplatesMenu, useMenuOpenFrom } from "../state/menus";
import { mirror, nodeVersion, subscribeNode, subscribeUndo, undoVersionNow } from "../state/mirror";
import { useSettings } from "../state/settings";
import { openStripForKeyboard, useStripForcedShut } from "../state/keyboard";
import { useSync } from "../state/sync";
import { togglePresentation, usePresenting } from "../state/presentation";
import { templateEditorOpen } from "../state/templateEditor";
import { useTrackerPaneShown } from "./ProjectTracker";
import { RedoGlyph, UndoGlyph } from "./stripGlyphs";
import { IconArrowUpCurved } from "../icons/IconArrowUpCurved";
import { IconEyeHidden } from "../icons/IconEyeHidden";
import { IconEyeVisible } from "../icons/IconEyeVisible";
import { IconGear } from "../icons/IconGear";
import { IconHome } from "../icons/IconHome";
import { IconPlay } from "../icons/IconPlay";
import { IconPrompt } from "../icons/IconPrompt";
import { IconSidebarClosed } from "../icons/IconSidebarClosed";
import { IconSidebarOpen } from "../icons/IconSidebarOpen";
import {
  FOCUS_DOCK_SWITCHER,
  type FocusPaneLayout,
  useWindowState,
} from "../state/windowState";

/** Toolbar icons ride ⌘+/⌘− but CAPPED so the buttons never outgrow the fixed
 * 44px strip — the traffic lights can't move at runtime, so the row's midline
 * (and therefore the strip height) must stay put for them to stay aligned. On mobile the
 * TopBar caps it again by the window's width (`topbarFitScale`, Phase 13, D13.2); Phase 12's
 * keyboard and selection bars keep this one. */
export function topbarScale(fontSize: number): number {
  return Math.min(Math.max(OutlineLayout.scale(fontSize), 1), 1.8);
}

function DrillTitle({ id }: { id: string }) {
  const subscribe = useMemo(() => subscribeNode(id), [id]);
  useSyncExternalStore(subscribe, () => nodeVersion(id));
  const rec = mirror.get(id);
  return <span className="topbar-title">{rec?.text || "Untitled"}</span>;
}

/** The sync indicator (`lib/syncIndicator.ts` decides what it shows). On the Mac: a cloud
 * with a slash, shown ONLY while sync has failed repeatedly, is holding back a large
 * delete, or has stopped on a hub this device does not know — and a plain cloud with an
 * amber dot while the conflicts list holds text a merge replaced; a click opens Settings.
 * Deliberately absent the rest of the time — a spinner that blinks on every keystroke's
 * debounce would train the eye to ignore this corner, the wrong reflex for the one state
 * that matters. On mobile (D8.16) it is always there once the phase is known — the only way
 * to Sync Now and to "last synced" — as a quiet cloud, red only for trouble, and a tap opens
 * the sync popover. It reads the sync status itself, so a status that changes nothing else
 * re-renders it alone; the TopBar's fit (Phase 13, mobile) reads only whether it shows. */
function SyncIndicator({ scale }: { scale: number }) {
  const status = useSync((s) => s.status);
  const phase = useSync((s) => s.phase);
  const view = indicatorView(phase, status, caps.syncPopover);
  const anchor = useRef<HTMLButtonElement>(null);
  const pop = usePopoverPhase();
  if (!view.show) return null;
  // The Mac keeps exactly the classes it had; mobile names its variant.
  const cls = caps.syncPopover
    ? `bar-btn sync-indicator sync-indicator-${view.variant}`
    : `bar-btn sync-indicator${view.variant === "trouble" ? "" : " sync-indicator-kept"}`;
  return (
    <>
      <button
        ref={anchor}
        className={cls}
        onClick={() => {
          if (caps.syncPopover) {
            if (pop.phase === "open") pop.hide();
            else pop.show();
            return;
          }
          useSettings.getState().openSettings(true, status.conflicts > 0 ? "sync-conflicts" : undefined);
        }}
        title={view.title}
        aria-label={view.label}
        aria-expanded={caps.syncPopover ? pop.phase === "open" : undefined}
      >
        <svg
          width={14 * scale}
          height={14 * scale}
          viewBox="0 0 14 14"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.1"
          strokeLinecap="round"
        >
          <path d="M4 10.4 A2.4 2.4 0 0 1 4.2 5.7 A3.1 3.1 0 0 1 10.1 5.2 A2.6 2.6 0 0 1 10.2 10.4 Z" />
          {view.slash && <line x1="2.4" y1="12.2" x2="11.6" y2="2.4" strokeWidth="1.3" />}
        </svg>
        {view.dot && <span className="sync-indicator-dot" aria-hidden="true" />}
      </button>
      {caps.syncPopover && <SyncPopover anchor={anchor} phase={pop.phase} hide={pop.hide} scale={scale} />}
    </>
  );
}

/** A window-panel glyph whose filled region is where the focus pane docks — the left
 * column (sidebar) or the top strip (top). The sidebar form is the focus button's icon;
 * the switcher, when offered, shows the CURRENT dock with it. */
function DockGlyph({ dock, size }: { dock: FocusPaneLayout; size: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 14 14"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.1"
    >
      <rect x="1.6" y="1.6" width="10.8" height="10.8" rx="2.2" />
      {dock === "sidebar" ? (
        <>
          <rect
            x="1.6"
            y="1.6"
            width="4.1"
            height="10.8"
            rx="2.2"
            fill="currentColor"
            fillOpacity="0.4"
            stroke="none"
          />
          <line x1="5.7" y1="1.6" x2="5.7" y2="12.4" />
        </>
      ) : (
        <>
          <rect
            x="1.6"
            y="1.6"
            width="10.8"
            height="4.1"
            rx="2.2"
            fill="currentColor"
            fillOpacity="0.4"
            stroke="none"
          />
          <line x1="1.6" y1="5.7" x2="12.4" y2="5.7" />
        </>
      )}
    </svg>
  );
}

/** A page with a folded corner and a markdown-ish body: a short heading line over two
 * text lines. Same 14-unit grid and 1.1 stroke as the other TopBar icons. */
function TemplatesGlyph({ size }: { size: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 14 14"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.1"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M3.1 1.8 H8.3 L10.9 4.4 V12.2 H3.1 Z" />
      <path d="M8.3 1.8 V4.4 H10.9" />
      <path d="M5 6.7 H7.2" strokeWidth="1.4" />
      <path d="M5 8.7 H9" />
      <path d="M5 10.4 H8.2" />
    </svg>
  );
}

/** The Settings gear on mobile (V5): drawn on the same 14-unit grid, stroke and box as its
 * neighbours, so it matches their size and sits on their line. The ⚙ glyph cannot: iOS draws
 * a bare one as the colour emoji, and its text form (U+FE0E) falls back to a font whose ink
 * came out ~18px against the neighbours' 22–24 and 1.5pt low (the Phase 2 check's shots) —
 * and qa's WebKit picks another font again, so no nudge could be tuned in both. Eight teeth
 * and a ring, outlined like the Templates page beside it. */
function GearGlyph({ size }: { size: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 14 14"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.1"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M5.79 2.93 L6.03 1.49 L7.97 1.49 L8.21 2.93 L9.03 3.27 L10.21 2.41 L11.59 3.79 L10.73 4.97 L11.07 5.79 L12.51 6.03 L12.51 7.97 L11.07 8.21 L10.73 9.03 L11.59 10.21 L10.21 11.59 L9.03 10.73 L8.21 11.07 L7.97 12.51 L6.03 12.51 L5.79 11.07 L4.97 10.73 L3.79 11.59 L2.41 10.21 L3.27 9.03 L2.93 8.21 L1.49 7.97 L1.49 6.03 L2.93 5.79 L3.27 4.97 L2.41 3.79 L3.79 2.41 L4.97 3.27 Z" />
      <circle cx="7" cy="7" r="1.75" />
    </svg>
  );
}

/** Presentation Mode's Play glyph (the Project Tracker plan's step 5.1): the approved mockup's `.ic-play`
 * (docs/project-tracker/mockup/Main.dc.html), a triangle on the neighbours' 14-unit grid and 1.1 stroke,
 * outlined at rest; while presenting its button is `.active` and the glyph filled in that colour
 * (styles.css `.bar-btn.active .play-glyph`, the mockup's `.pf-btn.on .ic-play`). */
function PlayGlyph({ size }: { size: number }) {
  return (
    <svg
      className="play-glyph"
      width={size}
      height={size}
      viewBox="0 0 14 14"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.1"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M4.4 2.7 L11.2 7 L4.4 11.3 Z" />
    </svg>
  );
}

/** Visible Undo and Redo (Phase 12.5, D12.8; mobile only, `caps.visibleUndo`): first in the right
 * group, drawn on the neighbours' 14-unit grid (`UndoGlyph` / `RedoGlyph`, the keyboard toolbar's).
 * Each is `aria-disabled` — never `disabled`, whose press would blur the row being edited — from the
 * store's own history (`mirror.undoState()`, re-read at every delta), with a no-op click while
 * inert. Its MOUSEDOWN is prevented, as the Templates button's is, so a tap keeps the caret and the
 * soft keyboard. It goes to the store exactly as the iPad menu bar's Edit ▸ Undo does (App's
 * `onMenuUndoRedo`): refused while a question or the template sheet is up, so it never changes the
 * outline behind a modal. `data-keeps-selection`: a press on it does not end a touch selection, as
 * the Mac's ⌘Z keeps one (Phase 12.3). Rendered only where `undoInTopbar` says (Phase 13, D13.3):
 * on the iPad from 420 CSS px of window width (below it the keyboard toolbar, the menu bar and ⌘Z
 * still undo), and on the phone at every width — its only visible undo while nothing is edited. */
function UndoRedo({ ts }: { ts: number }) {
  useSyncExternalStore(subscribeUndo, undoVersionNow);
  const { canUndo, canRedo } = mirror.undoState();
  const run = (which: "undo" | "redo", inert: boolean) => () => {
    if (inert || askOpen() || templateEditorOpen()) return;
    void (which === "undo" ? api.undo() : api.redo()).catch((e) => dbg(`topbar ${which} failed: ${String(e)}`));
  };
  return (
    <>
      <button
        className="bar-btn"
        data-undo=""
        data-keeps-selection=""
        aria-disabled={canUndo ? undefined : "true"}
        onMouseDown={(e) => e.preventDefault()}
        onClick={run("undo", !canUndo)}
        title="Undo"
        aria-label="Undo"
      >
        <UndoGlyph size={14 * ts} />
      </button>
      <button
        className="bar-btn"
        data-undo=""
        data-keeps-selection=""
        aria-disabled={canRedo ? undefined : "true"}
        onMouseDown={(e) => e.preventDefault()}
        onClick={run("redo", !canRedo)}
        title="Redo"
        aria-label="Redo"
      >
        <RedoGlyph size={14 * ts} />
      </button>
    </>
  );
}

/** The window chrome strip: nav back/forward/home, the drill title, hide-completed.
 * Chrome-less: no background or divider — it reads as part of the content area,
 * with the traffic lights vertically centered on the same line (trafficLightPosition).
 * "deep" drag region: anywhere in the strip drags the window except the buttons.
 *
 * On mobile (`caps.windowDrag` off) there is no window to drag and no traffic lights: no
 * drag region, a press on the bare strip keeps the caret (`keepCaretOnBarPress`, standing in
 * for what drag.js's mousedown does on the desktop), and the left inset clears the iPadOS
 * window controls by measurement (`lib/windowChrome.ts`, styles.css). The focus button
 * there draws the dock the pane is in — the window's width decides it (`caps.dockByWidth`).
 *
 * On mobile its scale is also capped by the window (`caps.topbarFitsWindow`, Phase 13, D13.2):
 * `topbarFitScale` over the buttons it renders — `n`, each counted from the SAME condition its JSX
 * renders it under — and its left inset, so at a large font the buttons shrink just enough that the
 * gear stays on screen, the title giving way first. The strip carries `data-fit-n={n}` there, so qa
 * can hold the count to the buttons rendered; on the Mac no attribute is set and the scale is the
 * font's own.
 *
 * Presentation Mode's Play (the Project Tracker plan's D11, step 5.1): in the right group, after Undo / Redo
 * and before the focus button, as the mockup draws it (Main.dc.html, iPad.dc.html) — only where the pane can
 * be drawn (D9, `useTrackerPaneShown`: the desktop or a regular-width iPad window, with a counting project;
 * there is nothing to present without one, and the iPhone has no tracker UI, D20). Its mousedown is
 * prevented, as Templates' is, so the outline's caret is still there for `enterPresentation` to note before
 * it ends the edit. While presenting the strip shows Play alone (the mockup's Presentation.dc.html), pressed
 * — the accent, its glyph filled — at the strip's right end, the strip's own height and left inset (the
 * traffic lights', or the iPadOS window controls') kept; `data-fit-n` counts what renders, Play included.
 *
 * The desktop's buttons sit in two PILLS (`caps.toolbarPills`; Ryan's 2026-12-19 toolbar mockup), drawn
 * with the SPARC Design System's icons: ‹ › ⌂ on the left (Arrow-Up-Curved turned each way, Home —
 * always drawn, inert at the outline's root, so the pill never changes width as you drill), and Play,
 * the focus sidebar, hide-completed, Templates, the sync indicator when it shows and Settings on the
 * right. The sidebar and the eye change ICON with their state (Sidebar-Open / -Closed, Eye-Hidden /
 * -Visible) rather than colour; Play turns #0055FF while presenting, when it is the right pill's only
 * button and the left pill is not drawn. Mobile's strip renders exactly as before. */
export function TopBar() {
  const drill = useWindowState((s) => s.drill);
  const canBack = useWindowState((s) => s.back.length > 0);
  const canForward = useWindowState((s) => s.forward.length > 0);
  const hideCompleted = useWindowState((s) => s.hideCompleted);
  const focusPane = useWindowState((s) => s.focusPaneExpanded);
  const focusLayout = useWindowState((s) => s.focusPaneLayout);
  // Mobile (Phase 12.2, D12.7): while a soft keyboard holds the top strip shut, the focus button
  // shows the EFFECTIVE state (closed), and a tap on it opens the strip for the rest of that
  // keyboard session — without toggling `focusPaneExpanded` when the pane was open (with the pane
  // closed it toggles it, as always, and the strip opens too). Never on the desktop.
  const stripForced = useStripForcedShut(focusLayout);
  const paneOpen = focusPane && !stripForced;
  const onFocusButton = () => {
    if (stripForced) {
      openStripForKeyboard();
      if (!focusPane) s().toggleFocusPane();
      return;
    }
    s().toggleFocusPane();
  };
  const fontSize = useWindowState((s) => s.fontSize);
  const s = useWindowState.getState;
  // Phase 13 (D13.2, D13.3): the settled window width and the window controls' inset (both 0 on the
  // Mac, which subscribes to nothing), whether Undo / Redo render, and whether the sync indicator
  // shows — the ONE boolean the fit needs from the sync status, from the same rule SyncIndicator
  // renders by, so the fit counts exactly what renders; a status that does not flip it re-renders
  // no TopBar. On the Mac (no fit) it answers false always, so a status re-renders SyncIndicator
  // alone, as before Phase 13.
  const width = useWindowWidth(caps.topbarFitsWindow);
  const wcLeft = useChromeLeft(caps.topbarFitsWindow);
  const undo = caps.visibleUndo && undoInTopbar(width, caps.undoAtEveryWidth);
  const syncShows = useSync((st) => caps.topbarFitsWindow && indicatorView(st.phase, st.status, caps.syncPopover).show);
  // Presentation Mode (D11): Play where the pane can be drawn; while presenting, Play alone.
  const presentable = useTrackerPaneShown();
  const present = usePresenting() && presentable;
  const n = present
    ? 1 // Play
    : 2 + // ‹ ›
      (drill ? 1 : 0) + // ⌂
      (undo ? 2 : 0) + // Undo, Redo
      (presentable ? 1 : 0) + // Play
      (FOCUS_DOCK_SWITCHER ? 2 : 1) + // the focus button (and the dock switcher)
      1 + // hide-completed
      1 + // Templates
      (syncShows ? 1 : 0) + // the sync indicator
      1; // the gear
  const ts = caps.topbarFitsWindow ? topbarFitScale(topbarScale(fontSize), width, n, Math.max(14, wcLeft)) : topbarScale(fontSize);
  // The desktop's pane is always the sidebar; mobile's docks by the window's width.
  const paneWord = caps.dockByWidth ? "pane" : "sidebar";
  // m8: whether the Templates menu is the one up (its trigger is this button).
  const tplEl = useRef<HTMLButtonElement>(null);
  const tplOpen = useMenuOpenFrom(tplEl);
  const pills = caps.toolbarPills;

  const backBtn = (
    <button
      className="bar-btn"
      disabled={!canBack}
      onClick={() => navigate(() => s().goBack())}
      title="Back"
    >
      {pills ? <IconArrowUpCurved className="tb-icon tb-ico-back" /> : "‹"}
    </button>
  );
  const forwardBtn = (
    <button
      className="bar-btn"
      disabled={!canForward}
      onClick={() => navigate(() => s().goForward())}
      title="Forward"
    >
      {pills ? <IconArrowUpCurved className="tb-icon tb-ico-fwd" /> : "›"}
    </button>
  );
  const homeBtn = (
    <button
      className="bar-btn home"
      disabled={pills ? !drill : undefined}
      onClick={() => navigate(() => s().goHome())}
      title="Home"
      aria-label="Home"
    >
      {pills ? (
        <IconHome className="tb-icon tb-ico-home" />
      ) : (
        <svg
          width={13 * ts}
          height={13 * ts}
          viewBox="0 0 14 14"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.2"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          {/* Outline house: roof, walls, and a door notch. */}
          <path d="M1.9 6.7 L7 2.1 L12.1 6.7" />
          <path d="M3.15 5.9 V11.9 H10.85 V5.9" />
          <path d="M5.7 11.9 V8.4 H8.3 V11.9" />
        </svg>
      )}
    </button>
  );

  const right = (
    <>
      {!present && undo && <UndoRedo ts={ts} />}
      {presentable && (
        <button
          key="play"
          className={"bar-btn" + (pills ? " tb-primary tb-play" : "") + (present ? " active" : "")}
          onMouseDown={(e) => e.preventDefault()}
          onClick={togglePresentation}
          title={present ? "Leave Presentation Mode" : "Presentation Mode"}
          aria-label={present ? "Leave Presentation Mode" : "Presentation Mode"}
          aria-pressed={present}
        >
          {pills ? <IconPlay className="tb-icon tb-ico-play" /> : <PlayGlyph size={14 * ts} />}
        </button>
      )}
      {present ? null : FOCUS_DOCK_SWITCHER ? (
        <>
          {/* The two-button form — show/hide, plus the dock switcher. Hidden in this app
              (see FOCUS_DOCK_SWITCHER) but kept as the reference for the iPadOS port. */}
          <button
            className={"bar-btn" + (focusPane ? " active" : "")}
            onClick={() => s().toggleFocusPane()}
            title="Focus pane (⌥⇧F)"
          >
            ★
          </button>
          <button
            className="bar-btn"
            onClick={() => s().toggleFocusPaneLayout()}
            title={
              focusLayout === "sidebar"
                ? "Dock focus pane to top"
                : "Dock focus pane to left"
            }
            aria-label="Switch focus pane layout"
          >
            <DockGlyph dock={focusLayout} size={14 * ts} />
          </button>
        </>
      ) : (
        <button
          className={"bar-btn" + (pills ? " tb-primary" : "") + (paneOpen ? " active" : "")}
          onClick={onFocusButton}
          title={`${paneOpen ? "Hide" : "Show"} focus ${paneWord} (⌥⇧F)`}
          aria-label={`Focus ${paneWord}`}
          aria-pressed={paneOpen}
        >
          {pills ? (
            paneOpen ? (
              <IconSidebarOpen className="tb-icon tb-ico-sidebar-open" />
            ) : (
              <IconSidebarClosed className="tb-icon tb-ico-sidebar" />
            )
          ) : (
            <DockGlyph dock={caps.dockByWidth ? focusLayout : "sidebar"} size={14 * ts} />
          )}
        </button>
      )}
      {!present && (
        <>
          <button
            className={"bar-btn" + (hideCompleted ? " active" : "")}
            onClick={() => setHideCompleted(!hideCompleted)}
            title={hideCompleted ? "Show completed" : "Hide completed"}
          >
            {pills ? (
              hideCompleted ? (
                <IconEyeHidden className="tb-icon tb-ico-eye-hidden" />
              ) : (
                <IconEyeVisible className="tb-icon tb-ico-eye" />
              )
            ) : (
              <svg width={14 * ts} height={14 * ts} viewBox="0 0 14 14">
                <path
                  d="M1 7 C3 3.5 5 2.5 7 2.5 C9 2.5 11 3.5 13 7 C11 10.5 9 11.5 7 11.5 C5 11.5 3 10.5 1 7 Z"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.1"
                />
                <circle cx="7" cy="7" r="2.1" fill="currentColor" />
                {hideCompleted && (
                  <line x1="2" y1="12" x2="12" y2="2" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
                )}
              </svg>
            )}
          </button>
          <button
            ref={tplEl}
            className="bar-btn"
            // Kept off the focus chain, like the ⋯ button: dismissing the menu should leave
            // the caret where it was. Choosing a template opens the editor, which takes
            // focus itself.
            onMouseDown={(e) => e.preventDefault()}
            onClick={(e) => {
              // On the Mac, a native NSMenu (Rust builds it from the templates table), popped
              // under the button's leading edge exactly as the ⋯ menu is; the choice comes
              // back as a `templates-menu-action` event (App.tsx). On mobile, the in-app
              // menu from the same model, pinned to the button's right edge at this strip's
              // scale (state/menus.ts → MenuHost).
              void openTemplatesMenu(e.currentTarget, ts, { keyboard: keyboardClick(e) }).catch((err) => dbg(`templates menu failed: ${String(err)}`));
            }}
            title="Templates"
            aria-label="Templates"
            // m8: on mobile it says it opens a menu, and whether that menu is open (the Mac's
            // native menu is modal, and its DOM stays as it was).
            aria-haspopup={caps.nativeMenus ? undefined : "menu"}
            aria-expanded={caps.nativeMenus ? undefined : tplOpen}
          >
            {pills ? <IconPrompt className="tb-icon tb-ico-prompt" /> : <TemplatesGlyph size={14 * ts} />}
          </button>
          <SyncIndicator scale={ts} />
          <button
            className="bar-btn"
            onClick={() => useSettings.getState().openSettings(true)}
            title="Settings"
          >
            {/* The desktop's pill draws the SPARC Design System's Gear; mobile draws its own
                (GearGlyph, V5), and a desktop with no pills would keep the bare ⚙ as text. */}
            {pills ? <IconGear className="tb-icon tb-ico-gear" /> : caps.drawnGear ? <GearGlyph size={14 * ts} /> : "\u2699"}
          </button>
        </>
      )}
    </>
  );

  return (
    <div
      className="topbar"
      data-tauri-drag-region={caps.windowDrag ? "deep" : undefined}
      onMouseDown={caps.windowDrag ? undefined : keepCaretOnBarPress}
      style={{ fontSize: 16 * ts }}
      data-fit-n={caps.topbarFitsWindow ? n : undefined}
    >
      <div className="topbar-left">
        {!present &&
          (pills ? (
            <div className="tb-pill">
              {backBtn}
              {forwardBtn}
              {homeBtn}
            </div>
          ) : (
            <>
              {backBtn}
              {forwardBtn}
              {drill && homeBtn}
            </>
          ))}
      </div>
      <div className="topbar-center">
        {!present && drill && <DrillTitle id={drill} />}
      </div>
      <div className="topbar-right">
        {pills ? <div className="tb-pill">{right}</div> : right}
      </div>
    </div>
  );
}

