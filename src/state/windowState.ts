import { create } from "zustand";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { OutlineLayout } from "../lib/layout";
import { caps, dockFor, idiom, onWidthClassChange, phonePaneOverlay, widthClass } from "../lib/platform";
import { DEFAULT_TRACKER_VIEW, pruneTrackerView, sanitizeTrackerView, type TrackerView } from "../lib/trackerView";

/** Per-WINDOW view state — collapse, drill navigation, focus, font size, hide-completed, the Project
 * Tracker's view (D12).
 * The outline DATA is shared through the Rust store; everything here deliberately
 * diverges per window (the SwiftUI app's CollapseState / NavigationModel / OutlineFocus /
 * @SceneStorage split). Persisted per window label, with a device-level "last window
 * state" snapshot that seeds FRESH windows (⌘N inherits how the last one was left). */

export type CaretIntent =
  | { type: "start" }
  | { type: "end" }
  | { type: "at"; offset: number }
  | { type: "lastLineStart" };

export type FocusField = "main" | "note";

/** Focus pane docking: the current top strip, or a left-anchored resizable sidebar. */
export type FocusPaneLayout = "top" | "sidebar";

/** Whether this window offers the top ⇄ sidebar dock SWITCHER. Off: the pane always docks
 * as the left sidebar, whatever a window persisted, and the TopBar's focus button only
 * shows/hides it. The top dock is NOT deleted — it is kept, working and covered by qa.mjs,
 * as the reference for the iPadOS port — it is just unreachable here. The device-local key
 * `pf.focusDockSwitcher` = "1" brings the switcher back (read once, at launch); qa.mjs sets
 * it on the two pages that exercise both docks.
 *
 * Never on mobile (`caps.dockByWidth`, mobile plan 2.5): there the window's WIDTH places the
 * pane — a sidebar when regular, the top strip when compact; an iPhone's always the sidebar dock,
 * drawn as a drawer over the outline (Phase 13, `dockFor`) — live as the window is resized, never
 * persisted and never switched by hand. */
export const FOCUS_DOCK_SWITCHER =
  !caps.dockByWidth &&
  (() => {
    try {
      return localStorage.getItem("pf.focusDockSwitcher") === "1";
    } catch {
      return false;
    }
  })();

export const FOCUS_SIDEBAR_MIN = 180;
export const FOCUS_SIDEBAR_MAX = 640;
export function clampSidebarWidth(w: number): number {
  return Math.min(FOCUS_SIDEBAR_MAX, Math.max(FOCUS_SIDEBAR_MIN, Math.round(w)));
}

/** Top-strip height: "auto" fits content (bottom edge tracks the last pinned row, grows
 * with new pins), or a dragged fixed px. The upper bound is a FRACTION of the body, kept
 * in CSS (`max-height`) so a window resize can't strand a persisted px too tall; only the
 * lower bound is enforced here. */
export type FocusTopHeight = number | "auto";
export const FOCUS_TOP_MIN = 60;
export const FOCUS_TOP_MAX_FRACTION = 0.6;
export function clampTopHeight(h: FocusTopHeight): FocusTopHeight {
  return h === "auto" ? "auto" : Math.max(FOCUS_TOP_MIN, Math.round(h));
}

interface WindowState {
  collapsed: Set<string>;
  hideCompleted: boolean;
  fontSize: number;
  drill: string | null;
  back: (string | null)[];
  forward: (string | null)[];
  focusId: string | null;
  focusField: FocusField;
  caretIntent: CaretIntent;
  /** Bumped on every programmatic focus so re-focusing the same node re-applies the caret. */
  focusEpoch: number;
  /** Whether the focus of `focusEpoch` must leave the outline's scroll place as it is (`focusNode`'s
   * `keepScroll`: Presentation Mode giving an edit back, the Project Tracker's Phase 5 review). OutlineView then
   * makes no reveal scroll for that focus, and on mobile the caret follow stands down until the user's own key or
   * press. Session-only. */
  focusKeepsScroll: boolean;
  /** Node exempt from the next defocus-prune (an intentional Enter-at-start split). */
  exemptPruneOnce: string | null;
  /** Just-completed nodes briefly held on screen under hide-completed. */
  keepVisible: Set<string>;
  /** The focus pane (⌥⇧F / the TopBar's sidebar button) — per window. Whether it is open NOW: on a
   * phone page below the pane line that is the drawer's open state, session-only (Phase 15, D15.4). */
  focusPaneExpanded: boolean;
  /** A phone's REGULAR-width preference for the pane (Phase 15, D15.4): set by the user's own opens
   * and closes while the page is 700 px and wider (the in-grid sidebar), never by the drawer, and what
   * a phone persists as `focusPaneExpanded`. A regular launch shows it; a compact launch starts closed
   * (Ryan's "the phone always starts with it closed"); crossing to regular opens the sidebar when the
   * drawer was open or this is. Always false on the Mac and the iPad (nothing reads it there). */
  paneRegularOpen: boolean;
  /** Where the focus pane docks: top strip or left sidebar — per window. Always "sidebar"
   * unless `FOCUS_DOCK_SWITCHER` is on; on mobile, the window's width class's dock
   * (`dockFor`), derived live and never persisted. */
  focusPaneLayout: FocusPaneLayout;
  /** The left-sidebar width in px (resizable, persisted) — per window. */
  focusSidebarWidth: number;
  /** The top-strip height: "auto" (content-fit) or a dragged px — per window. */
  focusTopHeight: FocusTopHeight;
  /** A focus-free reveal asked for (Phase 13, D13.25 (d): the phone drawer's member tap): the row
   * OutlineView brings on screen by the focus effect's own presence-gated scroll, WITHOUT focusing
   * it, then clears. `revealEpoch` is bumped with every ask, so asking for the same row again acts
   * again. Never persisted; null on the Mac and the iPad (nothing else sets it). */
  revealId: string | null;
  revealEpoch: number;
  /** The Project Tracker's view state (the Project Tracker plan's D12, `lib/trackerView.ts`): which
   * chevrons were clicked open or shut, which projects are folded, the pane's height, and Presentation Mode's
   * hidden projects, its two switches and its dragged markers. Per window like collapse: persisted with
   * the rest, seeded into a new window, pruned of deleted ids, never synced, never in the store. */
  tracker: TrackerView;

  toggleCollapse(id: string): void;
  setCollapsed(id: string, value: boolean): void;
  expandMany(ids: string[]): void;
  collapseAll(parentIds: string[]): void;
  expandAll(): void;
  setHideCompleted(on: boolean): void;
  adjustFont(step: number): void;
  /** Absolute size (clamped) — the pinch gesture's continuous path. */
  setFont(size: number): void;
  resetFont(): void;
  drillIn(id: string | null): void;
  goBack(): void;
  goForward(): void;
  goHome(): void;
  /** Restore a drill level WITHOUT recording history (launch/restore). */
  restoreDrill(id: string | null): void;
  /** Focus `id`'s field with `caret`. `keepScroll`: give an edit back without moving the outline (no reveal
   * scroll, no caret follow until the user's own key or press) — `focusKeepsScroll`. */
  focusNode(id: string | null, field?: FocusField, caret?: CaretIntent, opts?: { keepScroll?: boolean }): void;
  clearFocus(): void;
  setExemptPruneOnce(id: string | null): void;
  /** Add to the just-completed grace set. TIMER-FREE by design: the release has to run
   * through controller.holdVisible so it can animate, exactly as a collapse has to run
   * through controller.setCollapsed. A bare `set({keepVisible})` snaps. */
  holdVisible(id: string): void;
  releaseVisible(ids: readonly string[]): void;
  toggleFocusPane(): void;
  /** Close the focus pane (a no-op when it is closed): the phone drawer's closes (Phase 13). */
  closeFocusPane(): void;
  /** Ask OutlineView for a focus-free reveal of `id` (the epoch bumped), or clear the ask (null). */
  revealRow(id: string | null): void;
  toggleFocusPaneLayout(): void;
  setFocusSidebarWidth(w: number): void;
  setFocusTopHeight(h: FocusTopHeight): void;
  /** The tracker view's one writer: apply one of `lib/trackerView.ts`'s edits (`toggleChevron`,
   * `setFolded`, `setPaneHeight`, `setPresentHidden`, `setShowMarker`, `setAutoCollapse`, `setMarker`,
   * …). An edit that changes nothing returns the same view, and then nothing is set or persisted. */
  updateTracker(edit: (view: TrackerView) => TrackerView): void;
  /** Drop references to deleted nodes (fired from the mirror's delete hook). */
  purgeDeleted(ids: Set<string>): void;
}

const label = getCurrentWebviewWindow().label;
const WIN_KEY = `pf.win.${label}`;
const DEVICE_KEY = "pf.lastWindowState";

interface PersistedShape {
  collapsed: string[];
  hideCompleted: boolean;
  fontSize: number;
  drill: string | null;
  focusPaneExpanded?: boolean;
  focusPaneLayout?: FocusPaneLayout;
  focusSidebarWidth?: number;
  focusTopHeight?: FocusTopHeight;
  /** The tracker's view (D12); absent in a blob from before Phase 3, which reads as the default. */
  tracker?: TrackerView;
}

const DEFAULT_PERSISTED: PersistedShape = {
  collapsed: [],
  hideCompleted: false,
  fontSize: OutlineLayout.baseFontSize,
  drill: null,
};

/** Coerce an untrusted parsed blob into a safe shape. `loadInitial`'s try/catch only
 * covered `JSON.parse`; the parsed value was then consumed at module scope with NO
 * validation — so a corrupt or hand-edited localStorage entry (e.g. `collapsed` not an
 * array) threw at `new Set(initial.collapsed)` during module evaluation and left the
 * window permanently blank, or poisoned `fontSize` into `NaN` via `Math.max(9, undefined)`.
 * Every field is now defended; malformed optionals fall back to `undefined` so the
 * `?? default` + clamps at the store site take over. */
function sanitizePersisted(raw: unknown): PersistedShape {
  const o = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const num = (v: unknown): number | undefined =>
    typeof v === "number" && Number.isFinite(v) ? v : undefined;
  return {
    collapsed: Array.isArray(o.collapsed)
      ? o.collapsed.filter((x): x is string => typeof x === "string")
      : [],
    hideCompleted: o.hideCompleted === true,
    fontSize: num(o.fontSize) ?? OutlineLayout.baseFontSize,
    drill: typeof o.drill === "string" ? o.drill : null,
    focusPaneExpanded:
      typeof o.focusPaneExpanded === "boolean" ? o.focusPaneExpanded : undefined,
    focusPaneLayout:
      o.focusPaneLayout === "top" || o.focusPaneLayout === "sidebar"
        ? o.focusPaneLayout
        : undefined,
    focusSidebarWidth: num(o.focusSidebarWidth),
    focusTopHeight:
      o.focusTopHeight === "auto" ? "auto" : num(o.focusTopHeight),
    // Defended part by part (`sanitizeTrackerView`): a bad tracker blob costs only its own bad parts.
    tracker: sanitizeTrackerView(o.tracker),
  };
}

function loadInitial(): PersistedShape {
  try {
    const own = localStorage.getItem(WIN_KEY);
    if (own) return sanitizePersisted(JSON.parse(own));
    // Fresh window: inherit the device's most recent window state.
    const device = localStorage.getItem(DEVICE_KEY);
    if (device) return sanitizePersisted(JSON.parse(device));
  } catch {
    // fall through to defaults
  }
  return { ...DEFAULT_PERSISTED };
}

const initial = loadInitial();

/** A phone's regular-width pane preference at launch (Phase 15, D15.4): what it persisted. */
const initialRegularOpen = caps.paneDrawer ? (initial.focusPaneExpanded ?? false) : false;

/** The pane opened or closed by the USER (`toggleFocusPane`, `closeFocusPane`): on a phone page at
 * regular width — the in-grid sidebar — that is also the regular-width preference (Phase 15, D15.4);
 * the drawer's opens and closes never write it. Everywhere else the pane's state alone. */
function paneByUser(open: boolean): Pick<WindowState, "focusPaneExpanded"> | Pick<WindowState, "focusPaneExpanded" | "paneRegularOpen"> {
  return caps.paneDrawer && !phonePaneOverlay() ? { focusPaneExpanded: open, paneRegularOpen: open } : { focusPaneExpanded: open };
}

export const useWindowState = create<WindowState>((set, get) => ({
  collapsed: new Set(initial.collapsed),
  hideCompleted: initial.hideCompleted,
  fontSize: OutlineLayout.clampFontSize(initial.fontSize),
  drill: initial.drill,
  back: [],
  forward: [],
  focusId: null,
  focusField: "main",
  caretIntent: { type: "end" },
  focusEpoch: 0,
  focusKeepsScroll: false,
  exemptPruneOnce: null,
  keepVisible: new Set(),
  // The phone's pane is a drawer over the outline below 700 px (Phase 13, D13.25): it starts closed
  // whatever the window persisted — an open drawer at launch would cover the outline. A phone page
  // that launches at regular width shows its regular-width preference (Phase 15, D15.4).
  focusPaneExpanded: caps.paneDrawer ? (phonePaneOverlay() ? false : initialRegularOpen) : (initial.focusPaneExpanded ?? false),
  paneRegularOpen: initialRegularOpen,
  // A window persisted in the top dock must not be stranded there with no switcher to
  // leave it, so the persisted value is honoured only while the switcher is offered. On
  // mobile the width decides, and nothing persisted is read.
  focusPaneLayout: caps.dockByWidth
    ? dockFor(widthClass(), idiom)
    : FOCUS_DOCK_SWITCHER
      ? (initial.focusPaneLayout ?? "top")
      : "sidebar",
  focusSidebarWidth: clampSidebarWidth(initial.focusSidebarWidth ?? 280),
  focusTopHeight: clampTopHeight(initial.focusTopHeight ?? "auto"),
  revealId: null,
  revealEpoch: 0,
  tracker: initial.tracker ?? DEFAULT_TRACKER_VIEW,

  toggleCollapse(id) {
    const next = new Set(get().collapsed);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    set({ collapsed: next });
  },
  setCollapsed(id, value) {
    const cur = get().collapsed;
    if (cur.has(id) === value) return;
    const next = new Set(cur);
    if (value) next.add(id);
    else next.delete(id);
    set({ collapsed: next });
  },
  expandMany(ids) {
    if (ids.length === 0) return;
    const cur = get().collapsed;
    if (!ids.some((id) => cur.has(id))) return;
    const next = new Set(cur);
    for (const id of ids) next.delete(id);
    set({ collapsed: next });
  },
  collapseAll(parentIds) {
    const next = new Set(get().collapsed);
    for (const id of parentIds) next.add(id);
    set({ collapsed: next });
  },
  expandAll() {
    set({ collapsed: new Set() });
  },
  setHideCompleted(on) {
    set({ hideCompleted: on });
  },
  adjustFont(step) {
    set({ fontSize: OutlineLayout.clampFontSize(get().fontSize + step) });
  },
  setFont(size) {
    const next = OutlineLayout.clampFontSize(Math.round(size));
    if (next !== get().fontSize) set({ fontSize: next });
  },
  resetFont() {
    set({ fontSize: OutlineLayout.baseFontSize });
  },

  drillIn(id) {
    const { drill, back } = get();
    if (id === drill) return;
    set({ drill: id, back: [...back, drill], forward: [] });
  },
  goBack() {
    const { back, forward, drill } = get();
    if (back.length === 0) return;
    const prev = back[back.length - 1];
    set({
      drill: prev,
      back: back.slice(0, -1),
      forward: [...forward, drill],
    });
  },
  goForward() {
    const { back, forward, drill } = get();
    if (forward.length === 0) return;
    const next = forward[forward.length - 1];
    set({
      drill: next,
      forward: forward.slice(0, -1),
      back: [...back, drill],
    });
  },
  goHome() {
    get().drillIn(null);
  },
  restoreDrill(id) {
    set({ drill: id, back: [], forward: [] });
  },

  focusNode(id, field = "main", caret = { type: "end" }, opts) {
    set({
      focusId: id,
      focusField: field,
      caretIntent: caret,
      focusEpoch: get().focusEpoch + 1,
      focusKeepsScroll: opts?.keepScroll === true,
    });
  },
  clearFocus() {
    set({ focusId: null, focusField: "main" });
  },
  setExemptPruneOnce(id) {
    set({ exemptPruneOnce: id });
  },

  holdVisible(id) {
    const cur = get().keepVisible;
    if (cur.has(id)) return;
    const next = new Set(cur);
    next.add(id);
    set({ keepVisible: next });
  },
  releaseVisible(ids) {
    const cur = get().keepVisible;
    const next = new Set(cur);
    for (const id of ids) next.delete(id);
    if (next.size === cur.size) return;
    set({ keepVisible: next });
  },

  toggleFocusPane() {
    set(paneByUser(!get().focusPaneExpanded));
  },
  closeFocusPane() {
    if (get().focusPaneExpanded) set(paneByUser(false));
  },
  revealRow(id) {
    if (id === null) {
      if (get().revealId !== null) set({ revealId: null });
      return;
    }
    set({ revealId: id, revealEpoch: get().revealEpoch + 1 });
  },
  toggleFocusPaneLayout() {
    if (!FOCUS_DOCK_SWITCHER) return;
    set({
      focusPaneLayout: get().focusPaneLayout === "top" ? "sidebar" : "top",
    });
  },
  setFocusSidebarWidth(w) {
    set({ focusSidebarWidth: clampSidebarWidth(w) });
  },
  setFocusTopHeight(h) {
    set({ focusTopHeight: clampTopHeight(h) });
  },
  updateTracker(edit) {
    const cur = get().tracker;
    const next = edit(cur);
    if (next !== cur) set({ tracker: next });
  },

  purgeDeleted(ids) {
    const s = get();
    const patch: Partial<WindowState> = {};
    if (s.focusId && ids.has(s.focusId)) {
      patch.focusId = null;
      patch.focusField = "main";
    }
    if (s.drill && ids.has(s.drill)) {
      patch.drill = null;
      patch.back = [];
      patch.forward = [];
    } else {
      // Prune deleted ids out of the history stacks so Back never lands on a ghost.
      const clean = (stack: (string | null)[]) =>
        stack.filter((x) => x === null || !ids.has(x));
      const back = clean(s.back);
      const forward = clean(s.forward);
      if (back.length !== s.back.length) patch.back = back;
      if (forward.length !== s.forward.length) patch.forward = forward;
    }
    // Prune deleted ids out of `collapsed` and `keepVisible` too (the focus pane's hidden-stage
    // set is shared by every window now and prunes itself — see focusPane). `collapsed` is
    // serialized to localStorage on every change, so a collapsed parent that is later
    // deleted would otherwise linger in the set — and the persisted blob — forever,
    // growing without bound over a document's edit history.
    if ([...s.collapsed].some((id) => ids.has(id))) {
      const next = new Set(s.collapsed);
      for (const id of ids) next.delete(id);
      patch.collapsed = next;
    }
    if ([...s.keepVisible].some((id) => ids.has(id))) {
      const next = new Set(s.keepVisible);
      for (const id of ids) next.delete(id);
      patch.keepVisible = next;
    }
    // The tracker's view too (D12): a deleted project's chevrons, fold, hidden tick and marker, and a
    // deleted phase wherever it is named. Ids that only moved stay, as collapse's do.
    const tracker = pruneTrackerView(s.tracker, ids);
    if (tracker !== s.tracker) patch.tracker = tracker;
    if (Object.keys(patch).length > 0) set(patch);
  },
}));

// Persist (debounced) — per-window restore + the device seed for fresh windows.
let persistTimer: ReturnType<typeof setTimeout> | null = null;
useWindowState.subscribe((s) => {
  if (persistTimer) clearTimeout(persistTimer);
  persistTimer = setTimeout(() => {
    const payload: PersistedShape = {
      collapsed: [...s.collapsed],
      hideCompleted: s.hideCompleted,
      fontSize: s.fontSize,
      drill: s.drill,
      // A phone persists its REGULAR-width preference (Phase 15, D15.4): the drawer is session-only.
      focusPaneExpanded: caps.paneDrawer ? s.paneRegularOpen : s.focusPaneExpanded,
      // Mobile's dock is the window's width, never a stored choice (`undefined` is left out
      // of the JSON); the desktop's payload is unchanged.
      focusPaneLayout: caps.dockByWidth ? undefined : s.focusPaneLayout,
      focusSidebarWidth: s.focusSidebarWidth,
      focusTopHeight: s.focusTopHeight,
      tracker: s.tracker,
    };
    try {
      const json = JSON.stringify(payload);
      localStorage.setItem(WIN_KEY, json);
      localStorage.setItem(DEVICE_KEY, json);
    } catch {
      // storage full/unavailable — view state is best-effort
    }
  }, 250);
});

export const windowLabel = label;

// Mobile: the pane follows the window's width class live — a window resize, a split view —
// and FocusPane pins `.no-anim` for the frame of the switch, so it never morphs. (An iPhone's
// dock never changes: its pane is the sidebar dock at every width, Phase 13 — the drawer below 700 px,
// in the grid from 700, Phase 15; its open state across that switch is `state/paneDrawer.ts`'s.)
if (caps.dockByWidth) {
  onWidthClassChange((w) => useWindowState.setState({ focusPaneLayout: dockFor(w, idiom) }));
}

// Module-level state must never be split across HMR generations — a hot update that
// swapped this module would strand components on a fresh empty instance. Decline hot
// updates so edits here trigger a FULL reload instead.
if (import.meta.hot) {
  import.meta.hot.accept(() => import.meta.hot?.invalidate());
}
