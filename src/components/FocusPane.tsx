import {
  useCallback,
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
import { claimLivePress, PressMark, trackPress, type PressSource } from "../lib/pointerSession";
import { tapRegionRef } from "../lib/touchPress";
import {
  mirror,
  nodeVersion,
  subscribeNode,
  subscribeStructure,
} from "../state/mirror";
import { useSettings } from "../state/settings";
import {
  clampSidebarWidth,
  FOCUS_TOP_MAX_FRACTION,
  FOCUS_TOP_MIN,
  useWindowState,
} from "../state/windowState";

/** The collapsible strip mirroring the highlighted (⌘⇧F) nodes:
 * ⠿ handle · numbered accent disc · bold accent title, the first line of its NOTE when
 * it has one, the node's CURRENT TASK, and its STAGE selector along the bottom.
 * Clicking the text REVEALS its current task in the outline (the pinned node itself when
 * it has none); clicking the disc shows or hides that row's stage selector; clicking a
 * stage sets it; the handle drag reorders the device-local priority order and shows a
 * drop marker while dragging. */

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
  // Re-subscribe only when the visited SET changes; the closures below are recreated with
  // it, so a stale `visited` can never outlive the key that describes it.
  const key = visited.join("\u0000");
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
  const version = useCallback(
    () => visited.map(nodeVersion).join(","),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `key` describes `visited`
    [key],
  );
  useSyncExternalStore(subscribe, version);
  const taskId = chain.length === 0 ? null : chain[chain.length - 1];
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
  accent,
  onHandlePointerDown,
  onHandleMouseDown,
}: {
  id: string;
  index: number;
  accent: string;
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
  // Read off `rec`, so the per-node subscription above already repaints it on a note
  // edit from any window — a note change is never structural.
  const note = firstNoteLine(rec.note);
  return (
    // On mobile the row and each of its parts are tap regions of their own (Phase 11.3).
    <div ref={tapRegionRef} className="focus-row" data-id={id}>
      {/* One title-line-tall box, so the handle and the disc centre on the TITLE rather
          than on the whole row — which grew a stage bar and would otherwise drag them
          down off the name they number. */}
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
          className="focus-index"
          role="button"
          aria-expanded={!stagesHidden}
          aria-label={stagesHidden ? "Show stages" : "Hide stages"}
          style={{ ["--focus-accent" as string]: accent } as React.CSSProperties}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => useFocusPane.getState().toggleStages(id)}
        >
          {index + 1}
        </span>
      </span>
      <div className="focus-body">
        <span ref={tapRegionRef} className="focus-content" onClick={() => revealNode(target)}>
          <span className="focus-title" style={{ color: accent }}>
            {rec.text || "Untitled"}
          </span>
          {note && <span className="focus-note">{note}</span>}
          {task && (
            <span className="focus-task">{task.text || "Untitled"}</span>
          )}
        </span>
        {/* The auto-height drawer trick (grid rows 0fr↔1fr), so hiding the bar CLOSES the
            row rather than snapping it shut — and, in the top dock, the pane under it with
            it. Stays mounted while hidden: the close needs the bar on screen, and a mount
            has no previous value to transition from, so a row that arrives hidden (the
            pane opening, a re-pin) paints shut in place. `inert` takes the clipped buttons
            out of hit-testing and the a11y tree the moment it is hidden. */}
        <div
          className={"focus-stages-drawer" + (stagesHidden ? "" : " open")}
          inert={stagesHidden}
        >
          <div className="focus-stages-clip">
            <StageBar
              nodeId={id}
              stage={rec.stage}
              prefersExecuting={rec.prefersExecuting === true}
            />
          </div>
        </div>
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
  const fontSize = useWindowState((s) => s.fontSize);
  const sidebarWidth = useWindowState((s) => s.focusSidebarWidth);
  const topHeight = useWindowState((s) => s.focusTopHeight);
  const accent = useSettings((s) => s.highlightColor);

  // Marker offset (content-space px) while a handle drag is live; null when idle.
  const [markerTop, setMarkerTop] = useState<number | null>(null);
  const shellRef = useRef<HTMLDivElement>(null);
  const prevLayoutRef = useRef(layout);

  // A dock switch changes the shell's width/height DISCONTINUOUSLY (top strip auto-height
  // ⇄ sidebar fixed-width), and either edge would otherwise animate through the drawer
  // transition and read as a morph. Pin `.no-anim` for one frame — applied in a LAYOUT
  // effect (before paint), so the new dock's geometry commits with transitions off and
  // no intermediate frame paints — then re-enable next frame for the real open/close.
  useLayoutEffect(() => {
    if (prevLayoutRef.current === layout) return;
    prevLayoutRef.current = layout;
    const shell = shellRef.current;
    if (!shell) return;
    shell.classList.add("no-anim");
    void shell.offsetWidth; // force the reshape to settle with transitions suppressed
    const id = requestAnimationFrame(() => shell.classList.remove("no-anim"));
    return () => cancelAnimationFrame(id);
  }, [layout]);

  // Stays MOUNTED across the collapse: `.open` drives the grid-track drawer, so the
  // close animation can play out instead of the strip vanishing the instant `expanded`
  // flips (an unmount would snap it shut). Rows keep rendering while collapsed — they are
  // clipped to height 0, and the close animation needs them on screen.
  // Membership AND order are node data (`isHighlighted`, `focusPosition`), so every
  // window derives the same list from the same records. Both flips are structural in the
  // mirror, so the structure version is the one dependency: a pin, an un-pin or a
  // reorder from any window or device lands here.
  const members = useMemo(() => focusMembers(), [structureV]);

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
   * down and commits nothing. */
  function armHandle(src: PressSource, handle: HTMLElement, dragId: string) {
    handlePress.current?.();
    const container = handle.closest(".focus-pane") as HTMLElement | null;
    if (!container) return;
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

    let end = () => {};
    const finish = () => {
      end();
      setMarkerTop(null);
      if (handlePress.current === finish) handlePress.current = null;
      releaseSlot();
    };
    end = trackPress(src, {
      move: (ev) => setMarkerTop(markerFor(gapAt(ev.clientY))),
      up: (ev) => {
        finish();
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
  }

  // The grip resizes whichever edge the current dock exposes. Same split as the handle: a
  // mouse arms at pointerdown (never cancelled), and the mousedown keeps the caret, stops a
  // text selection starting across the outline, and arms a press no pointerdown armed.
  const armResize = layout === "sidebar" ? armSidebarResize : armTopResize;
  function onResizePointerDown(e: React.PointerEvent) {
    if (e.button !== 0 || e.pointerType !== "mouse") return;
    gripMark.current.set(e);
    armResize({ pointerId: e.pointerId }, e.clientX, e.clientY);
  }
  function onResizeMouseDown(e: React.MouseEvent) {
    if (e.button !== 0) return;
    e.preventDefault();
    if (!gripMark.current.take(e)) armResize("mouse", e.clientX, e.clientY);
  }

  /** Sidebar resize: drive the width var directly on the shell (bypassing React so it
   * tracks the pointer 1:1) with the drawer transition suppressed via `.resizing`, then
   * commit the final width to per-window state on release, where it persists. A
   * pointercancel puts back the width React rendered — React never re-rendered, so nothing
   * else would — and commits nothing. */
  function armSidebarResize(src: PressSource, startX: number) {
    gripPress.current?.();
    const shell = shellRef.current;
    if (!shell) return;
    const releaseSlot = claimLivePress(() => abort());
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
    };
    const abort = () => {
      finish();
      shell.style.setProperty("--focus-sidebar-width", `${startW}px`);
    };
    end = trackPress(src, {
      move: (ev) => shell.style.setProperty("--focus-sidebar-width", `${widthAt(ev)}px`),
      up: (ev) => {
        finish();
        useWindowState.getState().setFocusSidebarWidth(widthAt(ev));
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
  function armTopResize(src: PressSource, _startX: number, startY: number) {
    gripPress.current?.();
    const shell = shellRef.current;
    if (!shell) return;
    const releaseSlot = claimLivePress(() => abort());
    const pane = shell.querySelector<HTMLElement>(".focus-pane");
    const body = shell.closest<HTMLElement>(".app-body");
    const startH = shell.getBoundingClientRect().height;
    const maxH = Math.round(
      (body?.getBoundingClientRect().height ?? window.innerHeight) *
        FOCUS_TOP_MAX_FRACTION,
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

  return (
    <div
      ref={shellRef}
      className={
        "focus-pane-shell" +
        (expanded ? " open" : "") +
        (fixedTop ? " fixed-top" : "")
      }
      style={shellStyle}
    >
      <div className="focus-pane-clip">
        {/* A tap region on mobile (Phase 11.3): a tap in its padding is never re-aimed onto a
            TopBar button. */}
        <div ref={tapRegionRef} className="focus-pane" style={{ fontSize }}>
          {members.length === 0 ? (
            <div className="focus-empty">
              Highlight nodes with ⌘⇧F to pin them here.
            </div>
          ) : (
            <>
              {members.map((id, i) => (
                <FocusRow
                  key={id}
                  id={id}
                  index={i}
                  accent={accent}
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
      {/* Right-edge resize grip — only interactive in the sidebar layout (CSS hides it in
          the top strip and while collapsed). */}
      <div
        ref={tapRegionRef}
        className="focus-resize-handle"
        onPointerDown={onResizePointerDown}
        onMouseDown={onResizeMouseDown}
      />
    </div>
  );
}
