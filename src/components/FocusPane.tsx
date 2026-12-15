import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { walkCurrentTask } from "../lib/currentTask";
import {
  slotRest,
  STAGE_SLOTS,
  stageSlot,
  type NodeRec,
  type Stage,
} from "../lib/types";
import { revealNode, setStage } from "../state/controller";
import { focusMembers, useFocusPane } from "../state/focusPane";
import { api } from "../lib/api";
import { caps, phonePaneOverlay, stampedBy, usePhonePaneOverlay } from "../lib/platform";
import { claimLivePress, PressMark, trackPress, type PressSource } from "../lib/pointerSession";
import {
  abortOnSecondTouch,
  BELT_MS,
  eatGripCompat,
  followTouch,
  followVelocity,
  installTouchHost,
  SLOP_PX,
  tapRegionRef,
  tapRegionWith,
  watchTouchPress,
  type TouchClaim,
  type TouchPoint,
  type TouchRecognizer,
} from "../lib/touchPress";
import { startEdgeAutoScroll } from "../state/dragGesture";
import {
  mirror,
  nodeVersion,
  subscribeNode,
  subscribeStructure,
} from "../state/mirror";
import { useStripForcedShut } from "../state/keyboard";
import { currentTracker } from "../state/tracker";
import { firstLineEnd } from "../lib/trackerLabel";
import { IconNotes } from "../icons/IconNotes";
import { TRACKER_COLUMN_FLOOR } from "../lib/trackerPane";
import { useWindowWidth } from "../lib/windowChrome";
import { setPaneMounted } from "../state/paneDrawer";
import { usePresenting } from "../state/presentation";
import { paneSwipeClaims, selectingText, swipeCommits } from "../state/touchOutline";
import { useSettings } from "../state/settings";
import {
  clampSidebarWidth,
  FOCUS_TOP_MAX_FRACTION,
  FOCUS_TOP_MIN,
  useWindowState,
} from "../state/windowState";

/** The collapsible strip mirroring the highlighted (⌘⇧F) nodes:
 * ⠿ handle · numbered disc · the chips naming the PROJECT and PHASE its current task belongs to,
 * the first line of its NOTE when it has one, its STAGE selector (work inside a phase only), and
 * the node's CURRENT TASK (Ryan's 2026-12-15 mockup).
 * Clicking the text REVEALS its current task in the outline (the pinned node itself when
 * it has none); clicking the disc shows or hides that row's stage selector; clicking a
 * stage sets it; the handle drag reorders the device-local priority order and shows a
 * drop marker while dragging.
 *
 * On mobile a FINGER drives it too (Phase 11.6): a 500 ms hold on a handle lifts its row (the
 * touch arena's `handle` recognizer — the row dimmed, the marker at once, the pane auto-scrolling
 * in its edge bands, as a finger cannot scroll mid-drag), and the grip arms at a finger's
 * pointerdown, as nothing competes for it.
 *
 * On the iPhone (`caps.paneDrawer`, Phase 13, D13.23–D13.27) the pane is a LEFT DRAWER over the
 * outline — the sidebar dock drawn out of the grid (styles.css), its placement and stacking
 * following the SPARC Design System's Side Pane, the pane inside unchanged — with a scrim beside it:
 * a tap on the scrim, a leftward swipe on the pane, Escape, a member's tap or any focus closes it.
 * Below the pane line only (Phase 15, D15.2: `phonePaneOverlay`, 700 px): a wider phone page — the
 * open iPhone Duo — gets the iPad's in-grid sidebar, with no scrim, no swipe-to-close and no close at
 * a member's tap; the member's tap still reveals WITHOUT focusing (the idiom's, D15.3). */

/** The drawer's swipe-to-close asks only once the finger is this far from its start (Phase 13,
 * D13.25 (c)): UIKit's tap tolerance is about that, so a tap on a title, disc or stage segment that
 * drifts a few points stays a tap. */
const DISMISS_FROM_PX = 10;

/* After a finger's MOVED grip drag on the iPhone's drawer, iOS can still send that press's compat
 * mousedown, mouseup and click at the press's START point, by then over the scrim (measured: C5a's
 * phone check) — `eatGripCompat` (lib/touchPress.ts) eats them. The phone's drawer only
 * (`phonePaneOverlay()` at the release): the iPad's grip is Phase 11's, unchanged, and so is a
 * regular-width phone page's in-grid sidebar's. */

/** Re-render whenever `id`'s node record changes (text/style/kind), so a focus row's
 * title tracks live edits from THIS or any other window — the pane's own structure
 * subscription only fires on tree-shape changes, not text edits. */
function useNodeRec(id: string) {
  const subscribe = useMemo(() => subscribeNode(id), [id]);
  useSyncExternalStore(subscribe, () => nodeVersion(id));
  return mirror.get(id);
}

/** The pinned node's live Current Task — the first open thing under it that can be one
 * (`currentTask.ts`), or null when there is nothing left to do there.
 *
 * The walk's result depends on the CHILD LISTS it scanned and on the `kind`/`isCompleted`
 * of the children in them; the DISPLAY depends on the task's own text. A child list change
 * and a completion flip are both STRUCTURAL, so the pane's structure subscription re-runs
 * the walk for those — but a `kind` flip is deliberately NOT structural (the flatten is
 * unchanged), and neither is text. So subscribe to `visited`, which is precisely the
 * records the walk READ: the ones it rejected as much as the ones it descended into, since
 * a rejection is a decision. That is the same two-grain rule the row title already follows,
 * and the same one whose absence left mirrored titles stale. */
function useCurrentTask(focusedId: string): NodeRec | null {
  const { chain, visited } = walkCurrentTask(mirror, focusedId);
  const taskId = chain.length === 0 ? null : chain[chain.length - 1];
  // Re-subscribe only when the visited SET (or the task) changes; the closures below are recreated
  // with it, so a stale `visited` can never outlive the key that describes it.
  const key = visited.join("\u0000") + "\u0001" + (taskId ?? "");
  const subscribe = useMemo(
    () => (cb: () => void) => {
      const offs = visited.map((id) => subscribeNode(id)(cb));
      return () => {
        for (const off of offs) off();
      };
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `key` describes `visited`
    [key],
  );
  // The snapshot reads only what the walk and the display READ: the task's whole record (its text is
  // shown) and, for every other visited node, its kind and completion — so typing into a bullet the
  // walk descended through (a checkbox-only walk descends through many) re-renders nothing.
  const version = useCallback(
    () =>
      visited
        .map((v) => {
          if (v === taskId) return "t" + nodeVersion(v);
          const r = mirror.get(v);
          return r ? r.kind + (r.isCompleted ? "1" : "0") : "-";
        })
        .join(","),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `key` describes `visited`
    [key],
  );
  useSyncExternalStore(subscribe, version);
  return taskId === null ? null : (mirror.get(taskId) ?? null);
}

/** The note's first line with any text on it, trimmed — or null when the note is blank.
 * "First non-blank" rather than literally line 0: a note opening on an empty line would
 * otherwise paint an empty middle row, which says nothing and costs a line of height. */
function firstNoteLine(note: string): string | null {
  for (const line of note.split("\n")) {
    const t = line.trim();
    if (t) return t;
  }
  return null;
}

/** A node's text up to its first line break — what a chip names it by. */
function firstLine(text: string): string {
  return text.slice(0, firstLineEnd(text)).trim();
}

/** The tracked project and phase `id` sits in: the nearest ancestor-or-self the Project Tracker
 * derives a role for (only projects, stages and phases have one, and a phase's subtree none), so
 * the first role met walking up decides — a phase names its project, a stage its project and no
 * phase, a project itself. Neither when nothing above it is tracked. */
function trackerPlace(id: string): { project: string | null; phase: string | null } {
  const roles = currentTracker().roles;
  let cur: string | null = id;
  for (let guard = 0; cur !== null && guard < 10_000; guard++) {
    const role = roles.get(cur);
    if (role) {
      if (role.role === "phase") return { project: role.project, phase: cur };
      if (role.role === "stage") return { project: role.project, phase: null };
      return { project: cur, phase: null };
    }
    cur = mirror.get(cur)?.parent ?? null;
  }
  return { project: null, phase: null };
}

/** One head chip, naming node `id` by its first line; subscribed to that node, so a rename in any
 * window repaints it. */
function FocusChip({ id, tone }: { id: string; tone: "project" | "phase" }) {
  const rec = useNodeRec(id);
  return (
    <span className={"focus-chip focus-chip-" + tone}>
      {firstLine(rec?.text ?? "") || "Untitled"}
    </span>
  );
}

/** Planning ▸ Building ▸ Testing ▸ Deploying — a segmented control whose lit fill
 * SLIDES to the clicked segment.
 *
 * A segment is a SLOT, and a slot may hold more than one stage (`STAGE_SLOTS`): clicking
 * the LIT segment steps to the slot's next stage, which is how Building becomes Executing
 * and back. The fill does not move for that — same slot, same index, same transform — and
 * cannot change width either, since every cell is one `minmax(0, 1fr)` column whatever its
 * label says; only the label swaps. An unlit segment reads the choice the node last made in
 * it (`slotRest`) and a click lands there, so leaving Executing for Testing and coming back
 * reads Executing again — the store remembers it, so it syncs and undoes with the stage.
 *
 * The fill is ONE element (`.focus-stage-thumb`) translated by whole segment widths, never
 * a background on the current button: a per-button background can only swap, it cannot
 * travel. Its offset is a count of its OWN width (and height), and since it is exactly one
 * cell big that is one segment per step at any pane width with no measuring. It is a plain
 * rectangle; the track's rounded `overflow: hidden` clip is what rounds its outer corners
 * at the ends and leaves them square in between, exactly as in the mockup.
 *
 * All three coordinates are handed to CSS — the row index for the one-row bar, and the
 * column/row for the 2×2 grid it wraps into when the bar is narrow (the sidebar dock) —
 * because which layout applies is a CONTAINER query, i.e. CSS's decision, not React's.
 *
 * Driven by the stage VALUE (the row's own `useNodeRec` subscription repaints it), so a
 * click, ⌘Z, and a stage set in another window all slide with one implementation — and
 * because a transition needs a resolved previous value, a row mounting (the pane opening,
 * a node being pinned) paints the fill in place instead of sliding in from Planning.
 *
 * mousedown `preventDefault`s so a stage click never steals focus from an outline editor:
 * a stage is metadata about the row, not a navigation, and the caret should stay put. */
function StageBar({
  nodeId,
  stage,
  prefersExecuting,
}: {
  nodeId: string;
  stage: Stage;
  prefersExecuting: boolean;
}) {
  const current = stageSlot(stage);
  return (
    // Two boxes because a container query cannot restyle the container itself: the outer
    // one is measured, the inner track is what wraps into 2×2.
    <div className="focus-stages">
      <div
        className="focus-stage-track"
        role="radiogroup"
        aria-label="Stage"
        style={
          {
            ["--stage-index" as string]: current,
            ["--stage-col" as string]: current % 2,
            ["--stage-row" as string]: Math.floor(current / 2),
          } as React.CSSProperties
        }
      >
        <span className="focus-stage-thumb" aria-hidden="true" />
        {STAGE_SLOTS.map((slot, i) => {
          const lit = i === current;
          // The lit slot reads the node's own stage; every other reads the choice the node
          // last made there.
          const shown = lit
            ? (slot.find((o) => o.id === stage) ?? slot[0])
            : slotRest(slot, prefersExecuting);
          // A lit slot steps to its next option — itself, i.e. no invoke at all, for a
          // one-stage slot (`setStage` drops an unchanged value). An unlit one lands on
          // what it reads.
          const next = lit ? slot[(slot.indexOf(shown) + 1) % slot.length] : shown;
          const cycles = lit && slot.length > 1;
          return (
            <button
              // Keyed by SLOT, never by the label showing: a label flip must not remount
              // the button (it would drop its hover state and its colour transition).
              key={slot[0].id}
              type="button"
              role="radio"
              aria-checked={lit}
              aria-label={shown.label}
              tabIndex={-1}
              className={"focus-stage" + (lit ? " current" : "") + (cycles ? " cycles" : "")}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => void setStage(nodeId, next.id)}
            >
              <span className="focus-stage-long">{shown.label}</span>
              <span className="focus-stage-short">{shown.short}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

function FocusRow({
  id,
  index,
  lifted,
  onHandlePointerDown,
  onHandleMouseDown,
}: {
  id: string;
  index: number;
  /** A finger's handle lift holds this row (Phase 11.6): dimmed as the outline's drag dims. Never
   * set by a mouse, so the desktop's class string is unchanged. */
  lifted: boolean;
  onHandlePointerDown: (e: React.PointerEvent, id: string) => void;
  onHandleMouseDown: (e: React.MouseEvent, id: string) => void;
}) {
  const rec = useNodeRec(id);
  const task = useCurrentTask(id);
  const stagesHidden = useFocusPane((s) => s.stagesHidden.has(id));
  if (!rec) return null;
  // The whole row navigates to the CURRENT TASK — that is the node the row is pointing
  // at. With nothing left to do under it, it falls back to the pinned node itself.
  const target = task?.id ?? id;
  // On the iPhone (Phase 13, D13.25 (d)) the tap reveals that row WITHOUT focusing it — the Mac's
  // reveal scroll, no caret, so no soft keyboard rises — at every width (the idiom's: a phone has no
  // hardware keyboard to want the caret for, D15.3); to edit the row the user taps it, as choosing in
  // an iPhone sidebar navigates. The drawer (below the pane line, asked at the tap) also closes itself;
  // the in-grid sidebar stays. Elsewhere it reveals and focuses, as ever.
  const reveal = caps.paneDrawer
    ? () => {
        revealNode(target, { focus: false });
        if (phonePaneOverlay()) useWindowState.getState().closeFocusPane();
      }
    : () => revealNode(target);
  // Read off `rec`, so the per-node subscription above already repaints it on a note
  // edit from any window — a note change is never structural.
  const note = firstNoteLine(rec.note);
  // The project and phase the TASK belongs to (the pinned node itself when it has none). The walk
  // reads parents, which only a structural change moves, and the pane re-renders on every one.
  const place = trackerPlace(target);
  // The stage bar is drawn only for work inside a phase (Ryan, 2026-12-15). It stays MOUNTED either
  // way and simply closes, so a row whose task moves into or out of a phase (a tick, a role set in
  // another window) slides its bar open or shut like the disc does, rather than snapping; and the
  // disc is a control only while there is a bar for it to show or hide.
  const hasBar = place.phase !== null;
  const barOpen = hasBar && !stagesHidden;
  // The pinned node's own name beside the project chip, where no chip names it: always when the task
  // is in no phase, and inside a phase when there is no task line either (else the row would not say
  // which pinned node it is).
  const plain = place.project !== null && place.project !== id && place.phase !== id && (!place.phase || !task);
  return (
    // On mobile the row and each of its parts are tap regions of their own (Phase 11.3).
    <div ref={tapRegionRef} className={"focus-row" + (lifted ? " lifted" : "")} data-id={id}>
      {/* One title-line-tall box — the chips line's height — so the handle and the disc centre
          on the head rather than on the whole row, which the stage bar and the task make tall. */}
      <span className="focus-lead">
        <span
          ref={tapRegionRef}
          className="focus-handle"
          onPointerDown={(e) => onHandlePointerDown(e, id)}
          onMouseDown={(e) => onHandleMouseDown(e, id)}
        >
          ⠿
        </span>
        {/* The disc toggles THIS row's stage selector; the text beside it is what
            navigates. Its mousedown `preventDefault`s for the stage buttons' reason: showing
            or hiding a row's detail is not a navigation, so an outline editor keeps its
            caret. */}
        <span
          ref={tapRegionRef}
          className={"focus-index" + (hasBar ? "" : " no-bar")}
          role={hasBar ? "button" : undefined}
          aria-expanded={hasBar ? !stagesHidden : undefined}
          aria-label={hasBar ? (stagesHidden ? "Show stages" : "Hide stages") : undefined}
          onMouseDown={(e) => e.preventDefault()}
          onClick={hasBar ? () => useFocusPane.getState().toggleStages(id) : undefined}
        >
          {index + 1}
        </span>
      </span>
      <div className="focus-body">
        {/* The head (Ryan's 2026-12-15 mockup): the PROJECT the current task belongs to in a blue
            chip and its PHASE in a grey one, then the pinned node's note line behind the Notes
            glyph. A node in no tracked project shows its own title in the blue chip. */}
        <span ref={tapRegionRef} className="focus-content" onClick={reveal}>
          <span className="focus-chips">
            {place.project ? (
              <FocusChip id={place.project} tone="project" />
            ) : (
              <span className="focus-chip focus-chip-project">{firstLine(rec.text) || "Untitled"}</span>
            )}
            {place.phase && <FocusChip id={place.phase} tone="phase" />}
            {/* The pinned node's own name (Ryan, 2026-12-15): the chips' lettering in the project
                chip's blue, with no fill — see `plain` above. */}
            {plain && <span className="focus-chip focus-chip-plain">{firstLine(rec.text) || "Untitled"}</span>}
          </span>
          {note && (
            <span className="focus-note">
              <IconNotes className="focus-note-icon" />
              <span className="focus-note-text">{note}</span>
            </span>
          )}
        </span>
        {/* The stage bar belongs to tracked work (Ryan, 2026-12-15): a task in no phase's
            subtree — the pinned node itself when there is no task — keeps it shut (`barOpen`). */}
        {/* The auto-height drawer trick (grid rows 0fr↔1fr), so hiding the bar CLOSES the
            row rather than snapping it shut — and, in the top dock, the pane under it with
            it. Stays mounted while hidden: the close needs the bar on screen, and a mount
            has no previous value to transition from, so a row that arrives hidden (the
            pane opening, a re-pin) paints shut in place. `inert` takes the clipped buttons
            out of hit-testing and the a11y tree the moment it is hidden. */}
        <div
          className={"focus-stages-drawer" + (barOpen ? " open" : "")}
          inert={!barOpen}
        >
          <div className="focus-stages-clip">
            <StageBar
              nodeId={id}
              stage={rec.stage}
              prefersExecuting={rec.prefersExecuting === true}
            />
          </div>
        </div>
        {task && (
          <span ref={tapRegionRef} className="focus-content focus-task" onClick={reveal}>
            <span className="focus-task-ring" aria-hidden="true" />
            <span className="focus-task-text">{task.text || "Untitled"}</span>
          </span>
        )}
      </div>
    </div>
  );
}

export function FocusPane() {
  const structureV = useSyncExternalStore(subscribeStructure, () =>
    mirror.structureVersion(),
  );
  const expanded = useWindowState((s) => s.focusPaneExpanded);
  const layout = useWindowState((s) => s.focusPaneLayout);
  // Mobile (Phase 12.2, D12.7): while a soft keyboard is up the TOP strip closes — the shell renders
  // the EFFECTIVE open state, so `.open` plays the strip's own drawer animation, and the persisted
  // `focusPaneExpanded` is never touched (it reopens when the keyboard goes down). Always false on the
  // desktop and in the sidebar dock.
  const forcedShut = useStripForcedShut(layout);
  const open = expanded && !forcedShut;
  // Whether the pane is the phone's overlay drawer now (Phase 15, D15.2): false on the Mac and the iPad,
  // and on a phone page 700 px and wider (the in-grid sidebar).
  const overlay = usePhonePaneOverlay();
  // Presentation Mode (step 5.2): hidden behind the presentation and inert, kept mounted.
  const presenting = usePresenting();
  const fontSize = useWindowState((s) => s.fontSize);
  const sidebarWidth = useWindowState((s) => s.focusSidebarWidth);
  const topHeight = useWindowState((s) => s.focusTopHeight);
  const accent = useSettings((s) => s.highlightColor);

  // Marker offset (content-space px) while a handle drag is live; null when idle.
  const [markerTop, setMarkerTop] = useState<number | null>(null);
  // The row a finger's handle lift holds (Phase 11.6), dimmed; null when idle, and always on the
  // desktop (a mouse never sets it).
  const [liftedId, setLifted] = useState<string | null>(null);
  const shellRef = useRef<HTMLDivElement>(null);
  const paneRef = useRef<HTMLDivElement>(null);
  // The page's settled width (mobile; 0 on the Mac, which subscribes to nothing): the sidebar's and
  // the drawer's caps read it through `--pf-vw` (D15.5).
  const pageWidth = useWindowWidth(caps.dockByWidth);
  const prevLayoutRef = useRef(layout);
  const prevOverlayRef = useRef(overlay);
  const prevWidthRef = useRef(pageWidth);

  // A dock switch changes the shell's width/height DISCONTINUOUSLY (top strip auto-height
  // ⇄ sidebar fixed-width), and either edge would otherwise animate through the drawer
  // transition and read as a morph. Pin `.no-anim` for one frame — applied in a LAYOUT
  // effect (before paint), so the new dock's geometry commits with transitions off and
  // no intermediate frame paints — then re-enable next frame for the real open/close.
  // A phone page crossing the pane line (Phase 15, D15.4) is the same kind of switch — the drawer
  // over the outline ⇄ the in-grid sidebar — though `layout` stays "sidebar" on both sides, so the
  // pin keys on the overlay answer too. And so is the page's width changing (D15.5): the caps read it
  // through `--pf-vw`, a property set from script, and a change of it STARTS the width transition where
  // the `100vw` it replaces (a viewport change) never did — so a resize would have animated the cap's
  // new width; pinned, it lands at once, as it did on `100vw`. Its store publishes in the resize's own
  // task, so this runs before that frame's style is resolved.
  useLayoutEffect(() => {
    if (prevLayoutRef.current === layout && prevOverlayRef.current === overlay && prevWidthRef.current === pageWidth) return;
    prevLayoutRef.current = layout;
    prevOverlayRef.current = overlay;
    prevWidthRef.current = pageWidth;
    const shell = shellRef.current;
    if (!shell) return;
    shell.classList.add("no-anim");
    void shell.offsetWidth; // force the reshape to settle with transitions suppressed
    const id = requestAnimationFrame(() => shell.classList.remove("no-anim"));
    return () => cancelAnimationFrame(id);
  }, [layout, overlay, pageWidth]);

  // Stays MOUNTED across the collapse: `.open` drives the grid-track drawer, so the
  // close animation can play out instead of the strip vanishing the instant `expanded`
  // flips (an unmount would snap it shut). Rows keep rendering while collapsed — they are
  // clipped to height 0, and the close animation needs them on screen.
  // Membership AND order are node data (`isHighlighted`, `focusPosition`), so every
  // window derives the same list from the same records. Both flips are structural in the
  // mirror, so the structure version is the one dependency: a pin, an un-pin or a
  // reorder from any window or device lands here.
  const members = useMemo(() => focusMembers(), [structureV]);

  // The touch arena's up-front guards on the pane (mobile only, Phase 11.6), as on the outline's
  // scroller: a touchstart that binds a finger press's node, and a touchmove that prevents only while
  // a claim is live. The desktop adds no listener.
  useEffect(() => (caps.touchGestures && paneRef.current ? installTouchHost(paneRef.current) : undefined), []);

  // The phone's drawer (Phase 13, D13.27): an opening is refused while the pane is not in the page —
  // the pairing card shows in its place — so the drawer's reactions need to know it is mounted. On
  // every phone page, whatever its width (it only records; the reactions ask the live line).
  useEffect(() => {
    if (!caps.paneDrawer) return;
    setPaneMounted(true);
    return () => setPaneMounted(false);
  }, []);

  // The live handle press and the live grip press (a new press of either kind aborts its
  // stale one first), and which press each one's pointerdown armed — see `PressMark`.
  const handlePress = useRef<(() => void) | null>(null);
  const gripPress = useRef<(() => void) | null>(null);
  const handleMark = useRef(new PressMark());
  const gripMark = useRef(new PressMark());

  /** The handle's pointerdown: a MOUSE arms here. Never `preventDefault`s — a cancelled
   * pointerdown silences the compat mousedown, which the window's outside-press clear needs
   * (`pointerSession.ts`, rule 2). */
  function onHandlePointerDown(e: React.PointerEvent, dragId: string) {
    if (e.button !== 0 || e.pointerType !== "mouse") return;
    handleMark.current.set(e);
    armHandle({ pointerId: e.pointerId }, e.currentTarget as HTMLElement, dragId);
  }

  /** The compat mousedown: keeps the outline editor's caret and starts no text selection
   * (`preventDefault`, as before), and arms the drag for a press no pointerdown armed — a
   * finger's tap on the iPad, a left press under a held middle button, a press after a lost
   * release. */
  function onHandleMouseDown(e: React.MouseEvent, dragId: string) {
    if (e.button !== 0) return;
    e.preventDefault();
    if (!handleMark.current.take(e)) armHandle("mouse", e.currentTarget as HTMLElement, dragId);
  }

  /** Handle drag: track the pointer, paint a drop marker at the nearest row gap, and
   * commit the reorder on release as `move_focus(dragged, after)`. The dragged row is
   * carried by ID and everything re-resolved at the release — the order can change mid-drag
   * (a reorder or a pin from another window or device), and committing a press-time index
   * against the new order would move a row the user never touched. Nothing moves until the
   * store's delta comes back, as with every other mutation. A pointercancel takes the marker
   * down and commits nothing.
   *
   * `held` (Phase 11.6): a finger's long-press, which the touch arena's `handle` recognizer
   * claimed at 500 ms. Its claim task installs only the session (the press on the claim's touch
   * source, captured to the pane, and the live-press slot); the lift cue — the row dimmed, the
   * marker at once at the finger's gap, edge auto-scroll inside the pane — and the haptic run in
   * the claim's frame, and only while its press is still live then (D11.21, D11.22). A press
   * that ended before that frame lifted nothing and commits nothing. The desktop's press (no
   * `held`) is unchanged: no lift, no auto-scroll, no threshold. Returns the session's abort. */
  function armHandle(
    src: PressSource,
    handle: HTMLElement,
    dragId: string,
    held?: { claim: TouchClaim; at: TouchPoint },
  ): (() => void) | null {
    handlePress.current?.();
    const container = handle.closest(".focus-pane") as HTMLElement | null;
    if (!container) return null;
    // The one live-press slot (Phase 11.0): a live session of any other gesture is aborted.
    const releaseSlot = claimLivePress(() => finish());

    // Nearest gap in [0, rows.length]: the insertion slot BEFORE removing the drag row.
    const gapAt = (clientY: number): number => {
      const rows = [...container.querySelectorAll(".focus-row")];
      for (let i = 0; i < rows.length; i++) {
        const r = rows[i].getBoundingClientRect();
        if (clientY < r.top + r.height / 2) return i;
      }
      return rows.length;
    };
    const markerFor = (gap: number): number => {
      const rows = [...container.querySelectorAll(".focus-row")];
      if (rows.length === 0) return 0;
      const cRect = container.getBoundingClientRect();
      const row = gap < rows.length ? rows[gap] : rows[rows.length - 1];
      const r = row.getBoundingClientRect();
      const edge = gap < rows.length ? r.top : r.bottom;
      return edge - cRect.top + container.scrollTop;
    };

    // The finger's latest point and whether its claim's frame lifted the row (a held press only).
    let lastY = held ? held.at.y : 0;
    let lifted = false;
    let stopAutoScroll: (() => void) | null = null;

    let end = () => {};
    const finish = () => {
      end();
      stopAutoScroll?.();
      stopAutoScroll = null;
      setMarkerTop(null);
      if (held) setLifted(null);
      if (handlePress.current === finish) handlePress.current = null;
      releaseSlot();
      // Whatever ended the session, a claim's frame still pending is dropped (D11.22).
      held?.claim.end();
    };
    end = trackPress(src, {
      move: (ev) => {
        lastY = ev.clientY;
        // A held press only records until its claim's frame has lifted the row.
        if (!held || lifted) setMarkerTop(markerFor(gapAt(ev.clientY)));
      },
      up: (ev) => {
        finish();
        // A held press released before its frame lifted anything does nothing (D11.22).
        if (held && !lifted) return;
        // Name the drop by what the user SAW: the row painted just above the marker (not
        // the dragged one), read off the DOM — never an index into a member list that a
        // delta could have reordered between the last paint and this release.
        const rows = [...container.querySelectorAll<HTMLElement>(".focus-row")];
        const ids = rows.map((r) => r.dataset.id ?? "");
        const from = ids.indexOf(dragId);
        if (from < 0) return; // the row left the pane mid-drag
        const gap = gapAt(ev.clientY);
        const above = ids.slice(0, gap).filter((id) => id !== dragId);
        const after = above.length ? above[above.length - 1] : null;
        const before = from > 0 ? ids[from - 1] : null;
        if (after === before) return; // dropped where it already is
        // A peer can un-pin either row mid-gesture; the store then refuses, and the pane
        // simply stays as the deltas leave it.
        void api.moveFocus(dragId, after).catch(() => {});
      },
      cancel: finish,
    });
    handlePress.current = finish;
    if (held) {
      held.claim.afterFrame(() => {
        lifted = true;
        setLifted(dragId);
        setMarkerTop(markerFor(gapAt(lastY)));
        stopAutoScroll = startEdgeAutoScroll(
          () => lastY,
          () => setMarkerTop(markerFor(gapAt(lastY))),
          container,
        );
        held.claim.lifted();
      });
    }
    return finish;
  }

  /** The pane's capture-phase pointerdown, a FINGER only (`caps.touchGestures`, Phase 11.6): a
   * press on a handle (its finger-mode cell included) is handed to the touch arena with one
   * recognizer, `handle`, whose 500 ms hold lifts the row (`armHandle`'s `held`). A press that
   * stamped finger mode — the first finger after trackpad use, hit-tested before the cells existed
   * — is watched wherever it landed and classified at its hold from `elementFromPoint(start)`
   * (D11.10). The disc, the stage segments and the text keep their taps (the compat path,
   * unchanged), and a long-press elsewhere in the pane does nothing in Phase 11. Records and
   * installs listeners only (rule 3).
   *
   * On the iPhone's drawer (`phonePaneOverlay()` at the press, Phase 13, D13.25 (c)) EVERY finger press in the pane
   * is watched, with `handle` first when the press is on a handle (or stamped finger mode), then
   * `dismiss`: the swipe-to-close, a mirror of Phase 11's back swipe. It is asked only once the
   * finger is 10 px from its start (`moveFromPx`), claims a move that is leftward and at least twice
   * as far across as down (`paneSwipeClaims`) unless a text selection is live, follows its touch
   * events, and at its end closes the drawer if `swipeCommits` says the swipe went far or fast
   * enough — no visual until then, then the desktop sidebar's own close. Hosted on `.focus-pane`,
   * never on the shell, so the grip (the shell's child beside the clip) is never watched by it. The
   * iPad's pane is unchanged (handle presses only). */
  function paneTouchDown(e: React.PointerEvent) {
    if (!caps.touchGestures || e.pointerType !== "touch") return;
    const handleAt = (t: EventTarget | null) =>
      (t instanceof Element ? t : t instanceof Node ? t.parentElement : null)?.closest<HTMLElement>(".focus-handle") ?? null;
    const target = e.target;
    const onHandle = stampedBy(e.pointerId) || !!handleAt(target);
    // The drawer is the phone page's pane below the pane line only (Phase 15), asked at the press.
    const drawer = phonePaneOverlay();
    if (!onHandle && !drawer) return;
    const handleRecognizer: TouchRecognizer = {
      name: "handle",
      hold(at, claim) {
        const handle = handleAt(claim.stamped ? document.elementFromPoint(claim.start.x, claim.start.y) : target);
        const dragId = handle?.closest<HTMLElement>(".focus-row")?.dataset.id;
        if (!handle || !dragId) return null;
        return armHandle(claim.source, handle, dragId, { claim, at });
      },
    };
    const recognizers: TouchRecognizer[] = onHandle ? [handleRecognizer] : [];
    if (drawer) recognizers.push(dismissRecognizer());
    watchTouchPress(e.nativeEvent, e.currentTarget, recognizers);
  }

  /** The phone drawer's swipe-to-close (see `paneTouchDown`). */
  function dismissRecognizer(): TouchRecognizer {
    return {
      name: "dismiss",
      moveFromPx: DISMISS_FROM_PX,
      move(from, at, claim) {
        if (!paneSwipeClaims(at.x - from.x, at.y - from.y) || selectingText()) return null;
        const width = shellRef.current?.getBoundingClientRect().width ?? 0;
        return followTouch(claim, {
          move() {},
          end(q) {
            if (!swipeCommits(-(q.x - claim.start.x), q.y - claim.start.y, -followVelocity(claim), width)) return;
            useWindowState.getState().closeFocusPane();
          },
          cancel() {},
        });
      },
    };
  }

  // The grip resizes whichever edge the current dock exposes. Same split as the handle: a
  // mouse arms at pointerdown (never cancelled), and the mousedown keeps the caret, stops a
  // text selection starting across the outline, and arms a press no pointerdown armed.
  //
  // A FINGER arms at its own pointerdown too (mobile, Phase 11.6), with no long-press: the grip is
  // `touch-action: none`, so nothing competes for it, and its touch source is captured to the shell
  // (which never unmounts) at once. A still tap commits the unchanged width, and its compat
  // mousedown takes the mark as a mouse's does; a MOVED finger gets no compat mousedown, so its
  // session forgets the mark BELT_MS after it ends — else the next compat-only press on the grip
  // would be swallowed — by its token, so the clear never wipes a newer press's mark.
  const armResize = layout === "sidebar" ? armSidebarResize : armTopResize;
  function onResizePointerDown(e: React.PointerEvent) {
    if (e.button !== 0) return;
    if (e.pointerType === "mouse") {
      gripMark.current.set(e);
      armResize({ pointerId: e.pointerId }, e.clientX, e.clientY);
    } else if (caps.touchGestures && e.pointerType === "touch") {
      const token = gripMark.current.set(e);
      armResize({ pointerId: e.pointerId, touch: true, captureTo: shellRef.current }, e.clientX, e.clientY, token);
    }
  }
  /** A finger's grip press forgets its mark BELT_MS after its session ends (see above). */
  const forgetGripMark = (token: number | undefined) => {
    if (token !== undefined) window.setTimeout(() => gripMark.current.clear(token), BELT_MS);
  };
  function onResizeMouseDown(e: React.MouseEvent) {
    if (e.button !== 0) return;
    e.preventDefault();
    if (!gripMark.current.take(e)) armResize("mouse", e.clientX, e.clientY);
  }

  /** Sidebar resize: drive the width var directly on the shell (bypassing React so it
   * tracks the pointer 1:1) with the drawer transition suppressed via `.resizing`, then
   * commit the final width to per-window state on release, where it persists. A
   * pointercancel puts back the width React rendered — React never re-rendered, so nothing
   * else would — and commits nothing.
   *
   * On mobile (`caps.dockByWidth`) the release commits the width the shell is DRAWN at: the
   * mobile CSS caps it at `max(180px, --pf-vw − 420px)` on the iPad and at `--pf-vw − 56px` on the
   * iPhone's drawer (Phase 13, D13.24; the page's width, Phase 15's D15.5), so a drag past the cap
   * commits what it shows (Phase 2's accepted edge, fixed in 11.6). */
  function armSidebarResize(src: PressSource, startX: number, startY?: number, token?: number) {
    gripPress.current?.();
    const shell = shellRef.current;
    if (!shell) return;
    const releaseSlot = claimLivePress(() => abort());
    // A finger's resize: a second finger or a pinch aborts it, as it aborts every claimed press (R9).
    const releaseCancels = abortOnSecondTouch(src, () => abort());
    const startW = useWindowState.getState().focusSidebarWidth;
    const widthAt = (ev: MouseEvent) =>
      clampSidebarWidth(startW + (ev.clientX - startX));
    shell.classList.add("resizing");
    let end = () => {};
    const finish = () => {
      end();
      shell.classList.remove("resizing");
      if (gripPress.current === abort) gripPress.current = null;
      releaseSlot();
      releaseCancels();
      forgetGripMark(token);
    };
    const abort = () => {
      finish();
      shell.style.setProperty("--focus-sidebar-width", `${startW}px`);
    };
    end = trackPress(src, {
      move: (ev) => shell.style.setProperty("--focus-sidebar-width", `${widthAt(ev)}px`),
      up: (ev) => {
        // The phone (Phase 15, D15.4): a grip press that never moved past the slop commits NOTHING — the
        // drawer and the in-grid sidebar share one `focusSidebarWidth`, and the width DRAWN under a
        // tap is the cap of the page it landed on (382 − 56 on the closed iPhone Duo), which would
        // silently overwrite a wider sidebar chosen open. Put back what React drew, as a cancel does.
        if (caps.paneDrawer && Math.abs(ev.clientX - startX) <= SLOP_PX) {
          abort();
          return;
        }
        const drawn = caps.dockByWidth ? clampSidebarWidth(Math.round(shell.getBoundingClientRect().width)) : null;
        finish();
        useWindowState.getState().setFocusSidebarWidth(drawn ?? widthAt(ev));
        // The phone's drawer: a finger that MOVED the grip leaves no ghost click behind (see
        // eatGripCompat). A still tap's compat mousedown still reaches the grip and takes its mark.
        if (phonePaneOverlay() && src !== "mouse" && src.touch && Math.abs(ev.clientX - startX) > 2) eatGripCompat({ x: startX, y: startY ?? ev.clientY }, { x: ev.clientX, y: ev.clientY });
      },
      cancel: abort,
    });
    gripPress.current = abort;
  }

  /** Top-strip resize: drag the bottom edge to a fixed height, driven directly on the
   * shell (which is put into `.fixed-top` rendering for the drag). Dragging the edge
   * within SNAP_PX of the last row's bottom snaps to "auto" — content-fit that keeps the
   * bottom edge on the last pinned row as pins are added. Commits per-window on release. A
   * pointercancel puts back exactly what React rendered — `.fixed-top` or not, and the
   * height var or none — and commits nothing. */
  function armTopResize(src: PressSource, _startX: number, startY: number, token?: number) {
    gripPress.current?.();
    const shell = shellRef.current;
    if (!shell) return;
    const releaseSlot = claimLivePress(() => abort());
    const releaseCancels = abortOnSecondTouch(src, () => abort());
    const pane = shell.querySelector<HTMLElement>(".focus-pane");
    const body = shell.closest<HTMLElement>(".app-body");
    const startH = shell.getBoundingClientRect().height;
    const bodyH = body?.getBoundingClientRect().height ?? window.innerHeight;
    // With the Project Tracker pane drawn under the strip (the desktop's top dock), the strip also
    // leaves the pane's floor, the divider and the outline's floor below it — the cap styles.css
    // gives it there (`TRACKER_COLUMN_FLOOR`), so a drag never draws past what the strip can be.
    const maxH = Math.round(
      body?.classList.contains("with-tracker")
        ? Math.max(0, Math.min(bodyH * FOCUS_TOP_MAX_FRACTION, bodyH - TRACKER_COLUMN_FLOOR))
        : bodyH * FOCUS_TOP_MAX_FRACTION,
    );
    const SNAP_PX = 12;
    // The pane's EFFECTIVE inset below the last row's border box: its 18px padding less the
    // last row's 12px pull-back (`margin-bottom: -12px`, styles.css; mobile plan 2.5 Q11).
    // Not the padding itself — set to 18, the snap would land 12px below the last row (M6).
    const PANE_PAD_BOTTOM = 6;
    // Natural content height (independent of the pane's current height, which fill:100%
    // would otherwise inflate scrollHeight to): last row's bottom + that effective inset.
    const contentHeight = (): number => {
      if (!pane) return startH;
      const rows = pane.querySelectorAll(".focus-row, .focus-empty");
      if (rows.length === 0) return FOCUS_TOP_MIN;
      const last = rows[rows.length - 1] as HTMLElement;
      const paneTop = pane.getBoundingClientRect().top;
      return (
        last.getBoundingClientRect().bottom -
        paneTop +
        pane.scrollTop +
        PANE_PAD_BOTTOM
      );
    };
    let snapped = false;
    const heightAt = (ev: MouseEvent): number => {
      let h = Math.max(
        FOCUS_TOP_MIN,
        Math.min(maxH, startH + (ev.clientY - startY)),
      );
      const c = contentHeight();
      snapped = Math.abs(h - c) <= SNAP_PX;
      if (snapped) h = c;
      return h;
    };
    // What React rendered, for an abort to put back.
    const wasFixed = shell.classList.contains("fixed-top");
    const startVar = shell.style.getPropertyValue("--focus-top-height");
    // Enter fixed rendering at the current height so nothing jumps as the drag begins.
    shell.classList.add("fixed-top", "resizing");
    shell.style.setProperty("--focus-top-height", `${startH}px`);
    let end = () => {};
    const finish = () => {
      end();
      shell.classList.remove("resizing", "snapping");
      if (gripPress.current === abort) gripPress.current = null;
      releaseSlot();
      releaseCancels();
      forgetGripMark(token);
    };
    const abort = () => {
      finish();
      shell.classList.toggle("fixed-top", wasFixed);
      if (startVar === "") shell.style.removeProperty("--focus-top-height");
      else shell.style.setProperty("--focus-top-height", startVar);
    };
    end = trackPress(src, {
      move: (ev) => {
        shell.style.setProperty("--focus-top-height", `${heightAt(ev)}px`);
        shell.classList.toggle("snapping", snapped);
      },
      up: (ev) => {
        const h = heightAt(ev);
        finish();
        if (snapped) {
          shell.classList.remove("fixed-top");
          shell.style.removeProperty("--focus-top-height");
          useWindowState.getState().setFocusTopHeight("auto");
        } else {
          useWindowState.getState().setFocusTopHeight(h);
        }
      },
      cancel: abort,
    });
    gripPress.current = abort;
  }

  // "fixed-top" switches the top strip from content-fit (grid drawer) to a fixed dragged
  // height (a plain height drawer); "auto" keeps the content-fit grid trick.
  const fixedTop = layout === "top" && typeof topHeight === "number";
  const shellStyle: React.CSSProperties = {
    ["--focus-sidebar-width" as string]: `${sidebarWidth}px`,
    ...(fixedTop
      ? { ["--focus-top-height" as string]: `${topHeight as number}px` }
      : {}),
  };

  const shell = (
    <div
      ref={shellRef}
      className={
        "focus-pane-shell" +
        (open ? " open" : "") +
        (fixedTop ? " fixed-top" : "")
      }
      // While the keyboard holds an expanded strip shut (mobile; the Phase 12 check reads it).
      data-forced={expanded && forcedShut ? "true" : undefined}
      style={shellStyle}
      inert={presenting}
    >
      <div className="focus-pane-clip">
        {/* A tap region on mobile (Phase 11.3): a tap in its padding is never re-aimed onto a
            TopBar button. Its capture pointerdown hands a finger's press on a handle to the
            touch arena (Phase 11.6); the desktop's handlers return at once. */}
        <div
          ref={tapRegionWith(paneRef)}
          className="focus-pane"
          style={{ fontSize }}
          onPointerDownCapture={(e) => {
            if (caps.touchGestures && e.pointerType === "touch") paneTouchDown(e);
          }}
        >
          {members.length === 0 ? (
            // On a touch device the Mac's key is no route (Phase 13, design-p13 §4.1.6, C5 / C6): a
            // touch-only phone has no ⌘⇧F, so mobile names the row menu's Pin to Focus instead.
            <div className="focus-empty">
              {caps.menuPin
                ? "Pin a node from its ⋯ menu to keep it here."
                : caps.touchGestures
                  ? "Pinned nodes appear here."
                  : "Highlight nodes with ⌘⇧F to pin them here."}
            </div>
          ) : (
            <>
              {members.map((id, i) => (
                <FocusRow
                  key={id}
                  id={id}
                  index={i}
                  lifted={liftedId === id}
                  onHandlePointerDown={onHandlePointerDown}
                  onHandleMouseDown={onHandleMouseDown}
                />
              ))}
              {markerTop !== null && (
                <div
                  className="focus-drop-marker"
                  style={
                    {
                      top: markerTop,
                      ["--focus-accent" as string]: accent,
                    } as React.CSSProperties
                  }
                />
              )}
            </>
          )}
        </div>
      </div>
      {/* The resize grip — on whichever edge the current dock exposes (the sidebar's right, the
          top strip's bottom); CSS hides it while collapsed. On mobile a finger's cell widens the
          sidebar's inward (Phase 11.6); the top strip's stays its 7 px strip (review R7). */}
      <div
        ref={tapRegionRef}
        className="focus-resize-handle"
        onPointerDown={onResizePointerDown}
        onMouseDown={onResizeMouseDown}
      />
    </div>
  );
  // The Mac and the iPad render the one shell element, as ever. The iPhone's drawer adds its scrim
  // as the shell's SIBLING (Phase 13, D13.25 (b)): it closes at its own `click`, which the DOM
  // dispatches only for a press that began AND ended on it — a press from the drawer released over
  // the scrim clicks their common ancestor, a finger moved across it clicks nothing — the SPARC
  // Design System Modal's press-and-release rule, kept by the DOM's shape. Acting at the click, never
  // the pointerdown or pointerup, leaves nothing of the tap (its compat mousedown and click, each
  // hit-tested again) to land on the outline row beneath. A tap region, so iOS's tap approximation
  // never re-aims a press on it onto the grip or a member. Only while the pane IS the drawer (Phase 15:
  // below the pane line): beside the in-grid sidebar a scrim would take a grid cell.
  if (!overlay) return shell;
  return (
    <>
      {shell}
      <div
        ref={tapRegionRef}
        className={"focus-scrim" + (open ? " open" : "")}
        aria-hidden="true"
        onClick={() => useWindowState.getState().closeFocusPane()}
      />
    </>
  );
}
