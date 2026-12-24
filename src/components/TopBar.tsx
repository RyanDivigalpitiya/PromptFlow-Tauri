import { useMemo, useRef, useSyncExternalStore } from "react";
import { api } from "../lib/api";
import { topbarFitScale, topbarPillsEm, topbarTouchScale, undoInTopbar } from "../lib/chromeFit";
import { OutlineLayout } from "../lib/layout";
import { caps } from "../lib/platform";
import { indicatorIcon, indicatorView, type IndicatorIcon } from "../lib/syncIndicator";
import { keepCaretOnBarPress, useChromeLeft, useWindowWidth } from "../lib/windowChrome";
import { usePopoverPhase } from "./popover/PopoverTail";
import { SyncPopover } from "./SyncPopover";
import { askOpen } from "../state/ask";
import { dbg, editLive, navigate, setHideCompleted } from "../state/controller";
import { keyboardClick, openTemplatesMenu, useMenuOpenFrom } from "../state/menus";
import { mirror, nodeVersion, subscribeNode, subscribeUndo, undoVersionNow } from "../state/mirror";
import { useSettings } from "../state/settings";
import { openStripForKeyboard, useStripForcedShut } from "../state/keyboard";
import { useSync } from "../state/sync";
import { togglePresentation, usePresenting } from "../state/presentation";
import { templateEditorOpen } from "../state/templateEditor";
import { useTrackerPaneShown } from "./ProjectTracker";
import { IconArrowUpCurved } from "../icons/IconArrowUpCurved";
import { IconCloud } from "../icons/IconCloud";
import { IconCloudFailure } from "../icons/IconCloudFailure";
import { IconCloudSuccessful } from "../icons/IconCloudSuccessful";
import { IconCloudWarning } from "../icons/IconCloudWarning";
import { IconEyeHidden } from "../icons/IconEyeHidden";
import { IconEyeVisible } from "../icons/IconEyeVisible";
import { IconGear } from "../icons/IconGear";
import { IconHome } from "../icons/IconHome";
import { IconPlay } from "../icons/IconPlay";
import { IconPrompt } from "../icons/IconPrompt";
import { IconRedo } from "../icons/IconRedo";
import { IconSidebarClosed } from "../icons/IconSidebarClosed";
import { IconSidebarOpen } from "../icons/IconSidebarOpen";
import { IconUndo } from "../icons/IconUndo";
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

const CLOUDS: Record<IndicatorIcon, (p: { className: string }) => React.ReactNode> = {
  cloud: IconCloud,
  successful: IconCloudSuccessful,
  warning: IconCloudWarning,
  failure: IconCloudFailure,
};

/** The sync indicator (`lib/syncIndicator.ts` decides what it shows, and which of the SPARC Design
 * System's clouds says it). On the Mac: shown ONLY while sync has failed repeatedly, is holding back a
 * large delete, or has stopped on a hub this device does not know (the crossed cloud, red) — or while
 * the conflicts list holds text a merge replaced (the amber one); a click opens Settings.
 * Deliberately absent the rest of the time — a spinner that blinks on every keystroke's
 * debounce would train the eye to ignore this corner, the wrong reflex for the one state
 * that matters. On mobile (D8.16) it is always there once the phase is known — the only way
 * to Sync Now and to "last synced" — ticked while this device is synced, red only for trouble, and a tap
 * opens the sync popover. It reads the sync status itself, so a status that changes nothing else
 * re-renders it alone; the TopBar's fit (Phase 13, mobile) reads only whether it shows. */
function SyncIndicator({ scale }: { scale: number }) {
  const status = useSync((s) => s.status);
  const phase = useSync((s) => s.phase);
  const view = indicatorView(phase, status, caps.syncPopover);
  const anchor = useRef<HTMLButtonElement>(null);
  const pop = usePopoverPhase();
  if (!view.show) return null;
  const icon = indicatorIcon(view, status);
  const Cloud = CLOUDS[icon];
  const cls = `bar-btn sync-indicator sync-indicator-${view.variant} sync-cloud-${icon}`;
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
        <Cloud className={"tb-icon " + (icon === "cloud" ? "tb-ico-cloud-plain" : "tb-ico-cloud")} />
        {/* Kept text has the amber cloud to itself; behind a trouble it is the dot on its shoulder. */}
        {view.dot && icon !== "warning" && <span className="sync-indicator-dot" aria-hidden="true" />}
      </button>
      {caps.syncPopover && <SyncPopover anchor={anchor} phase={pop.phase} hide={pop.hide} scale={scale} />}
    </>
  );
}

/** A window-panel glyph whose filled region is where the focus pane docks — the left
 * column (sidebar) or the top strip (top): the dock switcher's, when one is offered
 * (`FOCUS_DOCK_SWITCHER`), showing the CURRENT dock. */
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

/** Visible Undo and Redo (Phase 12.5, D12.8; mobile only, `caps.visibleUndo`): first in the right
 * pill with a thin rule after them (Ryan's 2026-12-19 mobile toolbar mockup), in the SPARC Design
 * System's Undo and Redo.
 * Each is `aria-disabled` — never `disabled`, whose press would blur the row being edited — from the
 * store's own history (`mirror.undoState()`, re-read at every delta), with a no-op click while
 * inert. Its MOUSEDOWN is prevented, as the Templates button's is, so a tap keeps the caret and the
 * soft keyboard. It goes to the store exactly as the iPad menu bar's Edit ▸ Undo does (App's
 * `onMenuUndoRedo`): refused while a question or the template sheet is up, so it never changes the
 * outline behind a modal. `data-keeps-selection`: a press on it does not end a touch selection, as
 * the Mac's ⌘Z keeps one (Phase 12.3). Rendered only where `undoInTopbar` says (Phase 13, D13.3):
 * on the iPad from 420 CSS px of window width (below it the keyboard toolbar, the menu bar and ⌘Z
 * still undo), and on the phone at every width — its only visible undo while nothing is edited. */
function UndoRedo() {
  useSyncExternalStore(subscribeUndo, undoVersionNow);
  const { canUndo, canRedo } = mirror.undoState();
  const run = (which: "undo" | "redo", inert: boolean) => () => {
    if (inert || askOpen() || templateEditorOpen()) return;
    void (which === "undo" ? api.undo() : api.redo()).catch((e) => dbg(`topbar ${which} failed: ${String(e)}`));
  };
  return (
    <>
      <button
        className="bar-btn tb-undo"
        data-undo=""
        data-keeps-selection=""
        aria-disabled={canUndo ? undefined : "true"}
        onMouseDown={(e) => e.preventDefault()}
        onClick={run("undo", !canUndo)}
        title="Undo"
        aria-label="Undo"
      >
        <IconUndo className="tb-icon tb-ico-undo" />
      </button>
      <button
        className="bar-btn tb-redo"
        data-undo=""
        data-keeps-selection=""
        aria-disabled={canRedo ? undefined : "true"}
        onMouseDown={(e) => e.preventDefault()}
        onClick={run("redo", !canRedo)}
        title="Redo"
        aria-label="Redo"
      >
        <IconRedo className="tb-icon tb-ico-redo" />
      </button>
      <span className="tb-rule" aria-hidden="true" />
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
 * `topbarFitScale` over the width its two pills need — `topbarPillsEm`, from the SAME conditions the
 * JSX renders each button under — and its left inset, so at a large font the pills shrink just enough
 * that the gear stays on screen, the title giving way first. The strip carries what it counted there,
 * the buttons (`data-fit-n`) and the pills' ems (`data-fit-em`), so qa can hold both to what is drawn;
 * on the Mac neither is set and the scale is the font's own.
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
 * The buttons sit in two PILLS, drawn with the SPARC Design System's icons (Ryan's 2026-12-19 toolbar
 * mockups, the desktop's and then mobile's): ‹ › ⌂ on the left (Arrow-Up-Curved turned each way, Home —
 * always drawn, inert at the outline's root, so the pill never changes width as you drill), and Play,
 * the focus sidebar, hide-completed, Templates, the sync indicator when it shows and Settings on the
 * right — on mobile after Undo, Redo and a thin rule. The sidebar and the eye change ICON with their
 * state (Sidebar-Open / -Closed, Eye-Hidden / -Visible) rather than colour; Play turns #0055FF while
 * presenting, when it is the right pill's only button and the left pill is not drawn. Mobile draws the
 * same pills larger, for a finger (`topbarTouchScale`), every icon in the mockup's one #D6D6D6, and a
 * compact iPad window's sidebar icon turned to the strip on top its pane then is. */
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
    : 3 + // ‹ › ⌂
      (undo ? 2 : 0) + // Undo, Redo
      (presentable ? 1 : 0) + // Play
      (FOCUS_DOCK_SWITCHER ? 2 : 1) + // the focus button (and the dock switcher)
      1 + // hide-completed
      1 + // Templates
      (syncShows ? 1 : 0) + // the sync indicator
      1; // the gear
  // The pills' own em over the strip's, and what they need across in the strip's ems (mobile only).
  const pillEm = caps.topbarFitsWindow ? topbarTouchScale(width) : 1;
  const fitEm = topbarPillsEm({ present, undo, play: presentable, sync: syncShows }) * pillEm;
  const ts = caps.topbarFitsWindow ? topbarFitScale(topbarScale(fontSize), width, fitEm, Math.max(14, wcLeft)) : topbarScale(fontSize);
  const pillStyle = pillEm === 1 ? undefined : { fontSize: `${pillEm}em` };
  // The desktop's pane is always the sidebar; mobile's docks by the window's width.
  const paneWord = caps.dockByWidth ? "pane" : "sidebar";
  // m8: whether the Templates menu is the one up (its trigger is this button).
  const tplEl = useRef<HTMLButtonElement>(null);
  const tplOpen = useMenuOpenFrom(tplEl);
  // A compact iPad window docks the pane as a strip on top: the sidebar icon, turned to it.
  const dockTurn = caps.dockByWidth && focusLayout === "top" ? " tb-ico-top" : "";

  // Mobile: ‹ › ⌂ are built as Undo and Redo are — the press prevented while a row is being edited, so the
  // edit is still live at the click and `navigate` keeps its caret, and `aria-disabled` rather than
  // `disabled`, whose press would end the edit. With no live edit the press blurs, as it always has: it
  // ends a tracker label's edit. An inert one ends no touch selection either (a `disabled` button's press
  // never reached the page). The desktop's three are as they were.
  const navProps = (live: boolean) =>
    caps.rowActionsKeepCaret
      ? { onMouseDown: (e: React.MouseEvent) => void (editLive() && e.preventDefault()), "aria-disabled": live ? undefined : ("true" as const), "data-keeps-selection": live ? undefined : "" }
      : { disabled: !live };
  const backBtn = (
    <button
      className="bar-btn"
      {...navProps(canBack)}
      onClick={() => navigate(() => s().goBack())}
      title="Back"
    >
      <IconArrowUpCurved className="tb-icon tb-ico-back" />
    </button>
  );
  const forwardBtn = (
    <button
      className="bar-btn"
      {...navProps(canForward)}
      onClick={() => navigate(() => s().goForward())}
      title="Forward"
    >
      <IconArrowUpCurved className="tb-icon tb-ico-fwd" />
    </button>
  );
  const homeBtn = (
    <button
      className="bar-btn home"
      {...navProps(drill !== null)}
      onClick={() => navigate(() => s().goHome())}
      title="Home"
      aria-label="Home"
    >
      <IconHome className="tb-icon tb-ico-home" />
    </button>
  );

  const right = (
    <>
      {!present && undo && <UndoRedo />}
      {presentable && (
        <button
          key="play"
          className={"bar-btn tb-primary tb-play" + (present ? " active" : "")}
          onMouseDown={(e) => e.preventDefault()}
          onClick={togglePresentation}
          title={`${present ? "Leave Presentation Mode" : "Presentation Mode"} (⌘⇧P)`}
          aria-label={present ? "Leave Presentation Mode" : "Presentation Mode"}
          aria-pressed={present}
        >
          <IconPlay className="tb-icon tb-ico-play" />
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
          className={"bar-btn tb-primary" + (paneOpen ? " active" : "")}
          onClick={onFocusButton}
          title={`${paneOpen ? "Hide" : "Show"} focus ${paneWord} (⌥⇧F)`}
          aria-label={`Focus ${paneWord}`}
          aria-pressed={paneOpen}
        >
          {paneOpen ? (
            <IconSidebarOpen className={"tb-icon tb-ico-sidebar-open" + dockTurn} />
          ) : (
            <IconSidebarClosed className={"tb-icon tb-ico-sidebar" + dockTurn} />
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
            {hideCompleted ? (
              <IconEyeHidden className="tb-icon tb-ico-eye-hidden" />
            ) : (
              <IconEyeVisible className="tb-icon tb-ico-eye" />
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
            <IconPrompt className="tb-icon tb-ico-prompt" />
          </button>
          <SyncIndicator scale={ts} />
          <button
            className="bar-btn"
            onClick={() => useSettings.getState().openSettings(true)}
            title="Settings"
          >
            <IconGear className="tb-icon tb-ico-gear" />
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
      data-fit-em={caps.topbarFitsWindow ? Math.round(fitEm * 1000) / 1000 : undefined}
    >
      <div className="topbar-left">
        {!present && (
          <div className="tb-pill" style={pillStyle}>
            {backBtn}
            {forwardBtn}
            {homeBtn}
          </div>
        )}
      </div>
      <div className="topbar-center">
        {!present && drill && <DrillTitle id={drill} />}
      </div>
      <div className="topbar-right">
        <div className="tb-pill" style={pillStyle}>
          {right}
        </div>
      </div>
    </div>
  );
}

