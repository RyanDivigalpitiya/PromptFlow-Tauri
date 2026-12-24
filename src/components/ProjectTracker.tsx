// @sparc-design-system component=status-feedback/phase-chevron-lane sha=41f4746 role=origin
// Born in this app and promoted to SPARC_DESIGN_SYSTEM — change it here and promote again, or tune it there and re-adopt.
import { createContext, Fragment, memo, useContext, useEffect, useLayoutEffect, useMemo, useRef, useSyncExternalStore } from "react";
import type React from "react";
import { IconCheckmark } from "../icons/IconCheckmark";
import { IconSizingCollapse } from "../icons/IconSizingCollapse";
import { useFieldFollow } from "../lib/fieldFollow";
import { caps, onWidthClassChange, widthClass } from "../lib/platform";
import { claimLivePress, PressMark, trackPress, type PressSource } from "../lib/pointerSession";
import { abortOnSecondTouch, BELT_MS, eatGripCompat, SLOP_PX, tapRegionRef } from "../lib/touchPress";
import type { TrackedProject, TrackedStage } from "../lib/tracker";
import {
  chevronPress,
  discIsTwoDigit,
  dragPaneHeight,
  paneDragCommits,
  trackerFontPx,
  trackerLabelOf,
  trackerPaneShown,
  trackerRowSize,
} from "../lib/trackerPane";
import { chevronBodyCentre, CHEVRON_POINT_EM, markerDropCommits, nearestChevron } from "../lib/trackerMarker";
import {
  chevronStatesOf,
  collapseProject,
  expandAlone,
  expandedPhasesFrom,
  isFolded,
  isStageShut,
  markerPhaseOf,
  setChevron,
  setFolded,
  setMarker,
  setPaneHeight,
  setStageShut,
  shutStageKey,
  type ChevronStates,
  type TrackerView,
} from "../lib/trackerView";
import { mirror, subscribeNode, subscribeStructure } from "../state/mirror";
import { presentingNow, subscribePresenting, usePresenting } from "../state/presentation";
import { useSelection } from "../state/selection";
import { currentTracker, takeTrackerAction } from "../state/tracker";
import { beginLabelEdit, endLabelEdit, labelEditOf, labelsReadOnly, subscribeLabelEdit, subscribeLabelsReadOnly, type TrackerLabelKind } from "../state/trackerLabel";
import { abortMarkerDrag, endMarkerDrag, markerDrag, moveMarkerDrag, startMarkerDrag, subscribeMarkerDrag } from "../state/trackerMarker";
import { useWindowState } from "../state/windowState";
import { OptionsDock } from "./OptionsDock";
import { ProjectsMenu } from "./ProjectsMenu";
import { textOffsetFromPoint } from "./RowEditor";
import { TrackerLabel } from "./TrackerLabel";
import "./ProjectTracker.css";

/**
 * The Project Tracker pane (the Project Tracker plan's Phase 3): the window's projects drawn above
 * the outliner, in the main column of `.app-body`, the Focus Pane's sidebar spanning the full height
 * beside them (`lib/trackerPane.ts` has the layout rules, `App.tsx` the grid).
 *
 * Step 3.1 placed it (where it sits, when it is mounted, its em base, its divider's row). Step 3.3
 * draws it from the approved mockup (docs/project-tracker/mockup/Main.dc.html, pt.css; the CSS is
 * `ProjectTracker.css`): one block per counting project — its name and the caret that folds its lane
 * — and the lane, which scrolls sideways and bleeds through the pane's right padding: per stage a
 * head (`STAGE 1:`, the name, a rule) over its row of phase chevrons, and a static bar between two
 * stages. A chevron is the clipped shape with its number disc (a completed phase's in the completion
 * green, holding the adopted Checkmark, with the struck-through PHASE n tag under it); expanded it
 * also shows the word "Phase" and the title, exactly as wide as its content.
 *
 * Render grain (step 3.5: live data). The pane re-derives on the STRUCTURE version only —
 * `currentTracker()`, the shared memo the outline's chips read (`state/tracker.ts`) — and on this
 * window's tracker view (D12). Each label subscribes to its own node and reads its first line (D14,
 * `useLabel`): a keystroke in the outline re-renders only the label of the node typed into, and only
 * when its first line changed. A re-derivation hands back the same stage and project objects where
 * nothing moved (`keepUnchanged`), and every level of the pane is memo'd on them — the pane itself
 * (no props, so the App re-rendering for a new node count re-renders nothing here), each project's
 * lane (its project, its fold, its own clicked chevrons and its own collapsed stages) and each stage — so a promotion, a
 * demotion, a reorder, an indent, a delete, a completion or a remote delta re-renders the lane it
 * changed and nothing else, and an outline change the tracker does not read none of it.
 *
 * The divider (step 3.4, `TrackerSplit`): a 1 px row that stays in the layout, and its handle, which
 * drags the pane's height 1:1 and commits it to the window's view on release (D12, persisted). Both always
 * show: on the desktop the line fades out to either side of the grip, and to solid while the pointer is in the
 * handle's band or a drag is on (Ryan, 2026-12-23); on the iPad the handle is a finger-sized target. A
 * double-click on it shuts the pane.
 *
 * Clicks (D13). A collapsed chevron expands; an expanded one collapses, except a click on its title
 * text, which — like a click on a project's or a stage's name — edits the label (`pressLabel`, Phase
 * 4: `TrackerLabel.tsx` is the one-line editor, D14). A project's caret folds its lane. The fold and
 * the chevrons write only the window's view (`updateTracker`); only a label's edit reaches the store,
 * as the outliner's own `set_text`. A press anywhere in the pane keeps the outline's caret (its
 * mousedown is prevented, as the Focus Pane's stage bar and disc do): showing or hiding a detail is not
 * a navigation — but a press in the label being edited is that label's, and a press anywhere else in
 * the pane ends its edit (`keepCaret`); a press on a label to edit it hands the focus over from the
 * outline (`pressLabel`, step 4.3). The buttons take no Tab stop (D20: no keyboard navigation inside
 * the tracker in this release).
 *
 * A stage collapses too, on the desktop (Ryan, 2026-12-22; `caps.trackerStageCollapse`, `StageHead`): the pointer on
 * its line opens a bare minus at the line's front, the line giving way from its left end exactly as an outline
 * divider's does (`.line-actions`), and pressing it closes the stage's phases vertically, takes the line away and
 * leaves `STAGE 1: NAME` on the lane's centre line with the minus turned into a plus. Its state is the view's
 * (`shutStages`), so both modes share it. While a lane scrolls sideways each stage's name and minus stay at the lane's
 * left edge until the stage's own end pushes them off.
 *
 * Read-only (D13's Presentation Mode, the one switch: `setLabelsReadOnly` in `state/trackerLabel.ts`,
 * read at each click): nothing edits — a project's whole title row is one control that folds it (step
 * 5.5, `ProjectHead`), an expanded chevron's title collapses it as the rest of the chevron does, a
 * stage's name does nothing — and the pane wears `.tracker-readonly`, so no label shows the text cursor.
 * Presenting, an expand with AUTO-COLLAPSE OTHER CHEVRONS on (D16) shuts every other chevron of every
 * project shown (`TrackerChevron`).
 *
 * Presentation Mode (the plan's Phase 5, step 5.2): the SAME pane, re-laid out — never a second instance, so
 * the window's one view state (D12) is the only state and no label remounts. Presenting, the pane wears
 * `.tracker-present`, styles.css lays it over the whole `.app-body` (everything else there hidden and `inert`,
 * kept mounted in its own grid cell), and it is the mockup's `.pm`: a top area (PROJECTS, step 5.3), the stage
 * (`.pm-stage`) centring the block (`.pm-box`) both ways and scrolling whatever is larger, and a bottom area
 * (the options dock, step 5.6). The stage and the block wrap the list in BOTH modes — docked they are
 * `display: contents`, no boxes at all — so the list keeps its place in React's tree and nothing under it
 * remounts; the two areas are rendered only while presenting, in slots of their own before and after the stage.
 * Every chevron then has the row under it (`.tracker-under`, at least 30 / 14 em: the current marker's, step
 * 5.8), so showing or hiding the marker moves nothing; docked, only a completed one has it (its PHASE n tag). The
 * docked pane's own scroll and every lane's sideways scroll are read as Presentation Mode starts and put back when
 * it ends: the presentation layout clamps both, and a round trip must move nothing.
 *
 * PROJECTS (N VISIBLE) (step 5.3, `ProjectsMenu.tsx`) sits in the top area; its checkbox rows flip each
 * project's hidden flag (D12's `present.hidden`). Every project is kept mounted, each in a row of its own
 * (`.pm-prow` > `.pm-prowclip`, rendered in both modes and no boxes while docked, like the stage), which wears
 * `.pm-gone` while its project is hidden: presenting, a gone row is flat (grid rows 0fr), gives the block no
 * width (`max-width: 0`) and takes no click or focus (`visibility: hidden`). The class follows the flag in
 * both modes, and docked it changes nothing drawn. A row opens from flat and closes to flat with a fade on a
 * 500 ms clock (step 5.4, pt.css's `.pm-prow` / `.pm-gone`, all in ProjectTracker.css): its width and
 * visibility switch at the end of a close and the start of an open, so the block re-centres as its width
 * changes; entering or leaving Presentation Mode starts no transition.
 *
 * The options dock (step 5.6, `OptionsDock.tsx`) sits in the bottom area: three bare dots that open into the row of
 * the two switches (the SPARC Design System's Toggle) on the rows' 500 ms clock, 44 / 14 em tall in both states so
 * nothing above it moves; the switches write the window's view (D12's `present.showMarker` and
 * `present.autoCollapse`).
 *
 * The current marker (step 5.8, D15; `armMarker`): presenting, the row under every chevron holds a marker, and the
 * one under each project's marked phase (`markerPhaseOf`: where it was dropped while that phase is in the lane, else
 * the first incomplete phase; none when every phase is complete) is drawn while SHOW CURRENT MARKER is on (the pane's
 * `.tracker-markers`). A drag moves it along its lane, snapping under the chevron whose body is nearest the pointer,
 * live (`state/trackerMarker.ts`); the release stores it on that phase in the window's view, and a cancel puts it
 * back where it was. AUTO-COLLAPSE OTHER CHEVRONS (D16) is Presentation Mode's only: its switch lives in the dock,
 * and docked every chevron stays independent whatever it says (`TrackerChevron`).
 */

/** Whether the pane is presenting (Presentation Mode), for the chevrons' row under them. */
const PresentContext = createContext(false);

const subscribeNone = () => () => {};

/** D9, live: whether this window draws the pane now (`trackerPaneShown`) — a page with tracker UI, a
 * regular-width window (the desktop is always; an iPad follows its width class, so a resize across
 * 700 px mounts or unmounts the pane), and at least one counting project (the memoised derivation,
 * read on the structure version). On the iPhone it subscribes to nothing and derives nothing. */
export function useTrackerPaneShown(): boolean {
  const width = useSyncExternalStore(caps.projectTracker && caps.dockByWidth ? onWidthClassChange : subscribeNone, () =>
    caps.projectTracker && caps.dockByWidth ? widthClass() : "regular",
  );
  const projects = useSyncExternalStore(caps.projectTracker ? subscribeStructure : subscribeNone, () =>
    caps.projectTracker ? currentTracker().projects.length : 0,
  );
  return trackerPaneShown({ tracker: caps.projectTracker, width, projects });
}

/**
 * D13's label presses: a click on a project's name, a stage's name or an expanded chevron's title
 * edits that label (D14, step 4.1, `TrackerLabel.tsx`) with the caret where the click landed — read
 * off the label as drawn (`textOffsetFromPoint`, the outliner's own click-to-caret), never select-all
 * and never the end. It neither folds a project nor collapses its chevron, and writes nothing. A click
 * inside the label already being edited is WebKit's: its press was not prevented (`keepCaret`), so it
 * placed the caret, or with a second click selected a word, itself.
 *
 * The hand-off (step 4.3): the label then takes the focus from the outline's editor, whose blur ends
 * that row's edit as any click away does (an emptied row pruned), and a node selection — which a
 * ⇧-press leaves standing (App's `clearSelectionOnOutsidePress`) — ends here, so no block operation
 * acts while a label is typed in. Read-only labels (Presentation Mode) begin nothing. An empty label keeps
 * a box to click (the Phase 4 review, ProjectTracker.css): when its own node is the outline's focused
 * row — a phase row just made, still empty — that row's defocus prune is skipped once, so the click that
 * names it never deletes it (the prune of any other row runs as before).
 */
function pressLabel(id: string, kind: TrackerLabelKind, el: HTMLElement | null, e: React.MouseEvent): void {
  if (!el || e.button !== 0 || labelEditOf(id) !== null || labelsReadOnly()) return;
  const caret = textOffsetFromPoint(el, e.clientX, e.clientY) ?? (el.textContent ?? "").length;
  useSelection.getState().clear();
  const ws = useWindowState.getState();
  if (ws.focusId === id) ws.setExemptPruneOnce(id);
  beginLabelEdit(id, kind, caret);
}

/** A press anywhere in the pane keeps the outline's caret (see the module comment) — except a press in
 * the label being edited, which is the label's own (WebKit places the caret, selects a word, drags a
 * selection). A press anywhere else in the pane leaves that label, which ends its edit (D14) before the
 * press does what it does. */
const keepCaret = (e: React.MouseEvent) => {
  const editing = e.currentTarget.querySelector<HTMLElement>(".tracker-editing");
  if (editing && e.target instanceof Node && editing.contains(e.target)) return;
  e.preventDefault();
  editing?.blur();
};

/** A tracker label: node `id`'s FIRST line (D14), live through the node's own subscription. The
 * snapshot is the line itself, so an edit that leaves the first line as it was (a later line, a
 * style) re-renders nothing. */
function useLabel(id: string): string {
  const subscribe = useMemo(() => subscribeNode(id), [id]);
  return useSyncExternalStore(subscribe, () => trackerLabelOf(mirror.get(id)?.text ?? ""));
}

/** Write one of `lib/trackerView.ts`'s edits through the window state's one writer. */
const editView = (edit: (view: TrackerView) => TrackerView) => useWindowState.getState().updateTracker(edit);

/**
 * The pane mounting takes its height off the top of the outline's box while the outline keeps its scroll
 * place, so every row moves down by it, and a row in the lower part of the window leaves it (the Phase 3
 * review). The row the user is working on is kept in view: the one a row menu's tracker entry has just
 * acted on (`takeTrackerAction` — Make Project, whose answer is what mounts the pane), else the one being
 * edited. If it was in the box before and is now (partly) below it, the least scroll brings it back
 * whole — its top, when it is taller than the box. Every other row moves down as before; a row that was
 * already out of view stays so.
 */
function keepOutlineRowInView(id: string | null, pane: HTMLElement | null): void {
  if (id === null || pane === null) return;
  const sc = document.querySelector<HTMLElement>(".outline-scroll");
  const row = sc?.querySelector<HTMLElement>(`.node-row[data-node-id="${CSS.escape(id)}"]`);
  if (!sc || !row) return;
  const box = sc.getBoundingClientRect();
  const r = row.getBoundingClientRect();
  // What the box lost at its top: the pane and its divider (the next sibling, `.tracker-split`).
  const lost = pane.getBoundingClientRect().height + (pane.nextElementSibling?.getBoundingClientRect().height ?? 0);
  const wasInView = r.top - box.top < box.height + lost && r.bottom > box.top;
  if (!wasInView || r.bottom <= box.bottom) return;
  // Whole px (WebKit keeps scrollTop whole here), rounded so the row ends inside the box — or, taller
  // than the box, so its top does.
  const toBottom = r.bottom - box.bottom;
  const toTop = r.top - box.top;
  sc.scrollTop += toBottom <= toTop ? Math.ceil(toBottom) : Math.floor(toTop);
}

/** The pane and its divider, one grid row each (`tracker` and `split`), rendered together so they
 * mount and unmount together. Mounted by `App` only while `useTrackerPaneShown()`. Memo'd with no
 * props: it re-renders only for its own subscriptions (the tracker, the view, the font size). */
export const ProjectTracker = memo(function ProjectTracker() {
  const tracker = useSyncExternalStore(subscribeStructure, currentTracker);
  const fontSize = useWindowState((s) => s.fontSize);
  const view = useWindowState((s) => s.tracker);
  const readOnly = useSyncExternalStore(subscribeLabelsReadOnly, labelsReadOnly);
  const present = usePresenting();
  // The current marker's drag in progress (step 5.8), if any: its project's marker is drawn where the drag has it.
  const drag = useSyncExternalStore(subscribeMarkerDrag, markerDrag);
  const paneRef = useRef<HTMLElement>(null);
  const font = `${trackerFontPx(fontSize, present)}px`;
  // The docked scroll places — the pane's own and EVERY lane's, by its project — read as Presentation Mode starts,
  // while the pane is still laid out docked (`subscribePresenting`'s callbacks run inside `enterPresentation`, before
  // React commits the presentation layout and its clamps), and put back in the commit that ends it. A lane that
  // mounted while presenting goes back to 0, where a docked lane starts (the Phase 5 review: a lane put back only when
  // a docked scroll event had noted it kept the presentation's scroll).
  const docked = useRef<{ top: number; lanes: Map<string, number> } | null>(null);
  const presentNow = useRef(present);
  useEffect(
    () =>
      subscribePresenting(() => {
        const pane = paneRef.current;
        if (!presentingNow() || presentNow.current || !pane) return;
        const lanes = new Map<string, number>();
        for (const lane of pane.querySelectorAll<HTMLElement>(".tracker-lane")) {
          const id = lane.closest<HTMLElement>(".tracker-project")?.dataset.projectId;
          if (id) lanes.set(id, lane.scrollLeft);
        }
        docked.current = { top: pane.scrollTop, lanes };
      }),
    [],
  );
  useLayoutEffect(() => {
    const was = presentNow.current;
    presentNow.current = present;
    const pane = paneRef.current;
    if (!was || present || !pane) return;
    const d = docked.current;
    docked.current = null;
    pane.scrollTop = d?.top ?? 0;
    for (const lane of pane.querySelectorAll<HTMLElement>(".tracker-lane")) {
      lane.scrollLeft = d?.lanes.get(lane.closest<HTMLElement>(".tracker-project")?.dataset.projectId ?? "") ?? 0;
    }
  }, [present]);
  // Presentation Mode ending (by ⌘⇧P, or by itself — Play and Esc cannot reach it mid-drag) or the pane going while the marker is
  // dragged: the drag ends there, in the commit that takes the markers away, storing nothing.
  useLayoutEffect(() => () => abortMarkerDrag(), [present]);
  // Mobile: the label being edited stays in the pane's own scroll box when the pane's box changes size —
  // the soft keyboard shortening the page (in a landscape iPad the pane yields to the outline's floor),
  // a resize — as Settings' fields are (`lib/fieldFollow.ts`; never the outline's scroller). Inert on
  // the desktop.
  useFieldFollow(paneRef);
  // In the frame that first paints the pane, before its paint — a frame callback registered by the commit
  // runs in that frame — so the kept row never shows below the window. Not in the layout effect itself: a
  // scroll made in the commit's task dispatches its scroll event in the very frame whose ResizeObserver
  // delivers the outline's new height, and the virtualizer's two re-renders there made a ResizeObserver
  // loop (measured in qa's L10); made in the frame callback, its scroll event comes a frame later. The
  // note is taken inside the callback, so a development build's doubled effect still finds it.
  useLayoutEffect(() => {
    const pane = paneRef.current;
    const raf = requestAnimationFrame(() => keepOutlineRowInView(takeTrackerAction() ?? useWindowState.getState().focusId, pane));
    return () => cancelAnimationFrame(raf);
  }, []);
  return (
    <>
      <section
        ref={paneRef}
        className={
          "tracker-pane" +
          (readOnly ? " tracker-readonly" : "") +
          (present ? " tracker-present" : "") +
          (present && view.present.showMarker ? " tracker-markers" : "") +
          (present && !view.present.showStageNumbers ? " tracker-nonumbers" : "") +
          (drag !== null ? " tracker-grabbing" : "")
        }
        aria-label="Project Tracker"
        style={{ fontSize: font }}
        onMouseDown={keepCaret}
        // Dragged shut (step 8.1; a stored 0, `.tracker-collapsed`), and not presenting: out of reach. Its rows
        // keep `visibility: visible` for Presentation Mode (ProjectTracker.css `.pm-prow`), so only `inert`
        // keeps their labels and buttons from focus, presses and the accessibility tree (8.1's review).
        // TrackerSplit's drag sets it with the class as it draws the pane shut or open.
        inert={view.paneHeight === 0 && !present}
      >
        {present ? (
          <div className="pm-top">
            <ProjectsMenu projects={tracker.projects} hidden={view.present.hidden} />
          </div>
        ) : null}
        <div className="pm-stage">
          <div className="pm-box">
            <PresentContext.Provider value={present}>
              <div className="tracker-list">
                {/* Each project in its row (`.pm-prow` > `.pm-prowclip`, in both modes: docked they are no
                    boxes, so nothing under them remounts), which PROJECTS closes while presenting (`.pm-gone`,
                    the project's hidden flag, step 5.3). Presenting, its marked phase (step 5.8): where a drag in
                    progress has it, else where the view puts it; docked none, so nothing docked re-renders for it. */}
                {tracker.projects.map((p) => (
                  <div key={p.id} className={"pm-prow" + (view.present.hidden.includes(p.id) ? " pm-gone" : "")}>
                    <div className="pm-prowclip">
                      <TrackerProject
                        project={p}
                        folded={isFolded(view, p.id)}
                        shut={shutStageKey(view, p)}
                        states={chevronStatesOf(view, p.id)}
                        marker={present ? (drag !== null && drag.projectId === p.id ? drag.phaseId : markerPhaseOf(view, p)) : null}
                      />
                    </div>
                  </div>
                ))}
              </div>
            </PresentContext.Provider>
          </div>
        </div>
        {present ? (
          <div className="pm-bottom">
            <OptionsDock showMarker={view.present.showMarker} autoCollapse={view.present.autoCollapse} showStageNumbers={view.present.showStageNumbers} />
          </div>
        ) : null}
      </section>
      <TrackerSplit paneRef={paneRef} font={font} present={present} />
    </>
  );
});

/** How far a press on the divider's handle may travel and still be half of a double-click: a hand's jitter. */
const DBLCLICK_TRAVEL_PX = 4;

/** A box's content height: the grid's own height, which `trackerRowSize`'s percentages resolve against. */
function contentHeight(el: HTMLElement): number {
  const s = getComputedStyle(el);
  const px = (v: string) => parseFloat(v) || 0;
  return el.getBoundingClientRect().height - px(s.paddingTop) - px(s.paddingBottom) - px(s.borderTopWidth) - px(s.borderBottomWidth);
}

/**
 * The divider between the pane and the outline, and its handle (step 3.4; pt.css's divider section and
 * its iPad block, ported in ProjectTracker.css). The divider is the grid's 1 px `split` row, which stays
 * in the layout whether or not it shows, so nothing moves when it does. Its handle is a band across it
 * (15 / 14 em on the desktop; on the iPad a 120 × 44 / 14 em target centred on it) holding the grip.
 *
 * The drag follows the Focus Pane's resize grip and the pointer-gesture rules (CLAUDE.md ▸ Pointer
 * gestures, `lib/pointerSession.ts`): a MOUSE arms at its pointerdown (never prevented), the compat
 * mousedown keeps the outline's caret and arms a press no pointerdown armed (a left under a held middle,
 * a press after a lost release); a FINGER arms at its own pointerdown, outside the touch arena — the band
 * is `touch-action: none`, so nothing competes for it (D19) — with a touch source captured to the
 * divider, and a second finger or a pinch aborts it (`abortOnSecondTouch`), as the Focus Pane's grip is
 * armed. Arming takes the one live-press slot. While it runs, `--tracker-row` is written straight onto
 * `.app-body` (React re-renders nothing mid-drag), as `trackerRowSize` of the height the press began at
 * — the height DRAWN, which a short window or the top dock's strip can hold under the stored one — plus
 * the pointer's travel, 1:1, clamped in the main column (`dragPaneHeight`); `.app-body.tracker-resizing` shows the
 * line and the grip (in the accent) and holds the row-resize cursor. Nothing transitions the pane's row,
 * so there is nothing to switch off. The release commits the drawn height to the window's view
 * (`setPaneHeight` through `updateTracker`, persisted with the window's state, D12) — unless the press
 * never travelled (`paneDragCommits`: a still click, or a finger within the slop), which, like a
 * pointercancel, the pane unmounting mid-drag, a second finger or another gesture's press, puts back
 * exactly what React rendered and commits nothing. A finger's moved drag leaves no ghost click: iOS's
 * compat events at the press's start, by then over a chevron or an outline row, are eaten
 * (`eatGripCompat`). Presenting (step 5.2) it is hidden with the rest of the body and `inert`.
 *
 * Dragged above the pane's 64 px open floor the pane snaps SHUT (step 8.1, Ryan's ask: `dragPaneHeight`
 * gives 0): a `0px` row and `.tracker-collapsed` on `.app-body`, toggled here on every move, on the
 * release and on every abort (put back from what React drew), as App.tsx sets it from a stored 0 — the
 * pane clipped to nothing and `inert` (ProjectTracker sets that from the stored 0 too), only this divider
 * left, right under the TopBar, whose drag opens it again past the floor. Drawn shut, it ends a label
 * edit in the pane (8.1's review): the handle's prevented mousedown kept that label's focus, and its keys
 * would have renamed a node nobody could see. Shut, the handle's band keeps only its part at and below the
 * line (ProjectTracker.css), so it never takes a TopBar button's press.
 *
 * A DOUBLE-CLICK shuts the pane too, at once (Ryan, 2026-12-23), the same stored 0 — one way only: on the shut
 * pane's handle it does nothing, and a drag is what opens it. WebKit sends a `dblclick` for any second press soon
 * after a first, a DRAG too, since the handle under it follows the pointer: so only two presses that stood still
 * count (`DBLCLICK_TRAVEL_PX`), and a click with a drag right after it is that drag.
 */
const TrackerSplit = memo(function TrackerSplit({ paneRef, font, present }: { paneRef: React.RefObject<HTMLElement | null>; font: string; present: boolean }) {
  const splitRef = useRef<HTMLDivElement>(null);
  /** The live drag's abort (a new press aborts a stale one first). */
  const press = useRef<(() => void) | null>(null);
  /** Which press the handle's pointerdown armed (`PressMark`), for its compat mousedown. */
  const mark = useRef(new PressMark());
  /** How far the last press on the handle travelled at most, and the one before it (`onDoubleClick`). */
  const travel = useRef({ before: 0, last: 0 });
  // The pane unmounted mid-drag (its last project gone, an iPad window narrowed under 700 px): the drag
  // ends there, committing nothing.
  useEffect(() => () => press.current?.(), []);

  function arm(src: PressSource, startX: number, startY: number, token?: number) {
    press.current?.();
    const split = splitRef.current;
    const pane = paneRef.current;
    const body = split?.closest<HTMLElement>(".app-body") ?? null;
    if (!split || !pane || !body) return;
    const releaseSlot = claimLivePress(() => abort());
    const releaseCancels = abortOnSecondTouch(src, () => abort());
    const touch = src !== "mouse" && src.touch === true;
    // What React rendered (`App.tsx`: `trackerRowSize` of the stored height), for a press that commits
    // nothing to put back; and the height drawn now, which the drag starts from.
    const rendered = body.style.getPropertyValue("--tracker-row");
    const startH = pane.getBoundingClientRect().height;
    // The main column the pane is clamped in: the grid's own height, less the Focus Pane's strip in the
    // desktop's top dock, where it sits above the pane in the same column (styles.css).
    const strip = body.classList.contains("sidebar") ? 0 : (body.querySelector<HTMLElement>(":scope > .focus-pane-shell")?.getBoundingClientRect().height ?? 0);
    const columnH = contentHeight(body) - strip;
    const heightAt = (ev: MouseEvent) => dragPaneHeight(startH, ev.clientY - startY, columnH);
    body.classList.add("tracker-resizing");
    travel.current = { before: travel.current.last, last: 0 };
    const travelled = (ev: MouseEvent) => {
      travel.current.last = Math.max(travel.current.last, Math.abs(ev.clientY - startY));
    };
    let end = () => {};
    const finish = () => {
      end();
      body.classList.remove("tracker-resizing");
      if (press.current === abort) press.current = null;
      releaseSlot();
      releaseCancels();
      // A finger's press that got no compat mousedown (a moved one) forgets its mark, by its token, so
      // the next compat-only press on the handle is never swallowed (the Focus Pane grip's rule).
      if (token !== undefined) window.setTimeout(() => mark.current.clear(token), BELT_MS);
    };
    /** The pane drawn shut or open: the class App.tsx sets from a stored 0, and the pane's `inert`, which
     * ProjectTracker sets from it — and drawn shut, any label edit in the pane ended (its blur ends it). */
    const drawShut = (shut: boolean) => {
      body.classList.toggle("tracker-collapsed", shut);
      pane.inert = shut;
      const active = document.activeElement;
      if (shut && active instanceof HTMLElement && pane.contains(active)) active.blur();
    };
    const abort = () => {
      finish();
      // Not once the pane is gone: React has taken the row off `.app-body` with it.
      if (body.classList.contains("with-tracker")) {
        body.style.setProperty("--tracker-row", rendered);
        drawShut(rendered === "0px");
      }
    };
    end = trackPress(src, {
      move: (ev) => {
        travelled(ev);
        const h = heightAt(ev);
        body.style.setProperty("--tracker-row", trackerRowSize(h));
        drawShut(h === 0);
      },
      up: (ev) => {
        travelled(ev);
        if (!paneDragCommits(ev.clientY - startY, touch ? SLOP_PX : 0)) {
          abort();
          return;
        }
        const h = heightAt(ev);
        body.style.setProperty("--tracker-row", trackerRowSize(h));
        drawShut(h === 0);
        finish();
        editView((v) => setPaneHeight(v, h));
        if (touch) eatGripCompat({ x: startX, y: startY }, { x: ev.clientX, y: ev.clientY });
      },
      cancel: abort,
    });
    press.current = abort;
  }

  function onPointerDown(e: React.PointerEvent) {
    if (e.button !== 0) return;
    if (e.pointerType === "mouse") {
      mark.current.set(e);
      arm({ pointerId: e.pointerId }, e.clientX, e.clientY);
    } else if (caps.touchGestures && e.pointerType === "touch") {
      const token = mark.current.set(e);
      arm({ pointerId: e.pointerId, touch: true, captureTo: splitRef.current }, e.clientX, e.clientY, token);
    }
  }
  function onMouseDown(e: React.MouseEvent) {
    if (e.button !== 0) return;
    e.preventDefault();
    if (!mark.current.take(e)) arm("mouse", e.clientX, e.clientY);
  }
  function onDoubleClick() {
    if (useWindowState.getState().tracker.paneHeight === 0) return;
    if (Math.max(travel.current.before, travel.current.last) > DBLCLICK_TRAVEL_PX) return;
    // As the drag's `drawShut`: a label's edit ends with the pane it is in.
    const active = document.activeElement;
    if (active instanceof HTMLElement && paneRef.current?.contains(active)) active.blur();
    editView((v) => setPaneHeight(v, 0));
  }

  return (
    <div ref={splitRef} className="tracker-split" style={{ fontSize: font }} inert={present}>
      {/* No Tab stop (D20). A tap region on mobile (`tapRegionRef`), so iOS's tap approximation never
          re-aims a finger on it onto a chevron or a row. */}
      <button
        ref={tapRegionRef}
        type="button"
        className="tracker-splithit"
        tabIndex={-1}
        aria-label="Resize the Project Tracker pane"
        onPointerDown={onPointerDown}
        onMouseDown={onMouseDown}
        onDoubleClick={onDoubleClick}
      >
        <span className="tracker-splitgrip" />
      </button>
    </div>
  );
});

/** One project: its head, then its lane in the fold drawer (grid rows 1fr ⇄ 0fr). A folded lane is
 * `inert`, so nothing clipped away can be reached. Memo'd on the derived project (the same object
 * while its lane is unchanged, `keepUnchanged`), its fold and its own clicked chevrons (`states`, the
 * same object until one of its chevrons is clicked; undefined while none has been, when every chevron
 * is on its default — the first incomplete phase, read from the project), its own collapsed stages
 * (`shut`, their ids in one string: `shutStageKey`) and, presenting, the phase its current
 * marker sits under (`marker`, step 5.8; null docked, and when every phase is complete). */
const TrackerProject = memo(function TrackerProject({
  project,
  folded,
  shut,
  states,
  marker,
}: {
  project: TrackedProject;
  folded: boolean;
  shut: string;
  states: ChevronStates | undefined;
  marker: string | null;
}) {
  const expanded = useMemo(() => expandedPhasesFrom(states, project), [states, project]);
  const shutStages = useMemo(() => new Set(shut === "" ? [] : shut.split(" ")), [shut]);
  const last = project.stages.length - 1;
  return (
    <div className={"tracker-project" + (folded ? " tracker-shut" : "")} data-project-id={project.id}>
      <ProjectHead id={project.id} folded={folded} />
      <div className="tracker-fold">
        <div className="tracker-foldclip" inert={folded}>
          {/* With every stage collapsed there are no chevrons to stand level with: the lane is one line tall. */}
          <div className={"tracker-lane" + (caps.trackerStageCollapse && project.stages.every((s) => shutStages.has(s.id)) ? " tracker-laneshut" : "")}>
            {project.stages.map((s, i) => (
              <Fragment key={s.id}>
                <TrackerStage projectId={project.id} stage={s} expanded={expanded} marker={marker} shut={shutStages.has(s.id)} />
                {i < last && (
                  <span className="tracker-sdiv" aria-hidden="true">
                    <span className="tracker-sbar" />
                  </span>
                )}
              </Fragment>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
});

/** Fold project `id` if it is open, unfold it if it is folded — read from the window's view at the click. */
const flipFold = (id: string) => editView((v) => setFolded(v, id, !isFolded(v, id)));

/**
 * A project's title row: its name (its first line, ellipsized when long) and the caret that folds its lane.
 *
 * Docked (D13), a click on the name edits it and the caret folds; the rest of the row does nothing. With the
 * labels read-only — Presentation Mode, whose one switch that is (`setLabelsReadOnly`) — the WHOLE row is one
 * control (step 5.5, pt.css's `.pt-pheadbtn`): a click or a tap anywhere along it, the name, the gap, the caret
 * or the empty row past it, right across the block, folds or unfolds the project, and the name edits nothing.
 * The row keeps its element and its children in both modes (no label remounts, step 5.2's rule), so it becomes
 * the control by its own click handler, which acts only while read-only, and the name's and the caret's own
 * handlers stand down then: one click, one fold. It is then a `button` to assistive tech, named and expanded as
 * the caret is docked, the caret inside it hidden from them (it is the row's glyph then, not a second control);
 * no Tab stop (D20). On the iPad it is a tap region of its own (`tapRegionRef`), so iOS's tap approximation never
 * re-aims a finger on the row's empty part onto a neighbouring chevron, and its hit band is the caret's 44 / 14 em
 * (ProjectTracker.css).
 *
 * Presenting on the desktop, where stages collapse (`caps.trackerStageCollapse`), a small upright rule and a second
 * button follow the caret (Ryan, 2026-12-23): it collapses every stage and every phase of this project at once
 * (`collapseProject`), and there is no expand all. Its click is its own, never the row's. A button inside a `button`
 * is none to assistive tech, so there the row has no role and the caret, whose click the row takes, is the control.
 */
const ProjectHead = memo(function ProjectHead({ id, folded }: { id: string; folded: boolean }) {
  const name = useLabel(id);
  const control = useSyncExternalStore(subscribeLabelsReadOnly, labelsReadOnly);
  const collapses = control && caps.trackerStageCollapse;
  const rowIsButton = control && !collapses;
  const what = `${folded ? "Expand" : "Collapse"} ${name}`;
  return (
    <div
      ref={control ? tapRegionRef : undefined}
      className={"tracker-phead" + (control ? " tracker-pheadbtn" : "")}
      role={rowIsButton ? "button" : undefined}
      aria-label={rowIsButton ? what : undefined}
      aria-expanded={rowIsButton ? !folded : undefined}
      onClick={(e) => {
        if (e.button === 0 && labelsReadOnly()) flipFold(id);
      }}
    >
      <TrackerLabel
        id={id}
        text={name}
        className="tracker-pname"
        onClick={(e) => {
          if (!labelsReadOnly()) pressLabel(id, "project", e.currentTarget, e);
        }}
      />
      <button
        type="button"
        className="tracker-pcaret"
        tabIndex={-1}
        aria-label={what}
        aria-expanded={!folded}
        aria-hidden={rowIsButton || undefined}
        onClick={() => {
          if (!labelsReadOnly()) flipFold(id);
        }}
      >
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <path d="M4 6 L8 10 L12 6" />
        </svg>
      </button>
      {collapses && (
        <>
          <span className="tracker-pdiv" aria-hidden="true" />
          <button
            type="button"
            className="tracker-pall"
            tabIndex={-1}
            title="Collapse all stages and phases"
            aria-label={`Collapse every stage and phase of ${name}`}
            onClick={(e) => {
              e.stopPropagation();
              // Its lane as it is at the click: the row takes the id alone, so a change in the lane never re-renders it.
              const project = currentTracker().projects.find((p) => p.id === id);
              if (project) editView((v) => collapseProject(v, project));
            }}
          >
            <IconSizingCollapse />
          </button>
        </>
      )}
    </div>
  );
});

interface TrackerStageProps {
  projectId: string;
  stage: TrackedStage;
  expanded: ReadonlySet<string>;
  /** The phase the project's current marker sits under (presenting; step 5.8), or null. */
  marker: string | null;
  /** The stage is collapsed: only its name and its plus are drawn (the desktop's, `StageHead`). */
  shut: boolean;
}

/** A stage re-renders only when its own derived stage changed (`keepUnchanged` keeps the object
 * otherwise) or one of ITS chevrons opened or closed, or the marker came to or left one of them: the
 * project's expanded set is a new object whenever the project's lane changes anywhere, and the marker
 * moves along the whole lane, so both are compared by this stage's phases only. */
const sameStage = (a: TrackerStageProps, b: TrackerStageProps): boolean =>
  a.projectId === b.projectId &&
  a.stage === b.stage &&
  a.shut === b.shut &&
  a.stage.phases.every((ph) => a.expanded.has(ph.id) === b.expanded.has(ph.id) && (a.marker === ph.id) === (b.marker === ph.id));

/** A stage's key: `STAGE 1:`, its number in its project, the one its row's chip shows (D4; Ryan, 2026-12-23 — it was
 * `STAGE:`). The number is a box of its own, which Presentation Mode's SHOW STAGE NUMBERS hides by the pane's class
 * (`.tracker-nonumbers`), so the switch re-renders no stage. */
const stageKey = (n: number) => (
  <>
    STAGE<span className="tracker-snum">{` ${n}`}</span>:
  </>
);

/** A stage: its head (`STAGE 1:`, its name upper-cased by CSS, a rule that stops short of the last
 * chevron's point) over its row of chevrons. On the desktop the head carries the stage's minus and the
 * chevrons sit in a drawer it closes, `inert` while closed so nothing clipped away can be reached. */
const TrackerStage = memo(function TrackerStage({ projectId, stage, expanded, marker, shut }: TrackerStageProps) {
  const chevs = (
    <div className="tracker-chevs">
      {stage.phases.map((ph) => (
        <TrackerChevron key={ph.id} projectId={projectId} phaseId={ph.id} number={ph.number} done={ph.isCompleted} open={expanded.has(ph.id)} marked={marker === ph.id} />
      ))}
    </div>
  );
  if (!caps.trackerStageCollapse) {
    return (
      <div className="tracker-stage" data-stage-id={stage.id}>
        <div className="tracker-shead">
          <span className="tracker-skey">{stageKey(stage.number)}</span>
          <StageName id={stage.id} />
          <span className="tracker-srule" />
        </div>
        {chevs}
      </div>
    );
  }
  return (
    <div className={"tracker-stage" + (shut ? " tracker-stageshut" : "")} data-stage-id={stage.id}>
      <StageHead id={stage.id} number={stage.number} shut={shut} />
      <div
        className="tracker-sdrawer"
        inert={shut}
        // The second click of a double-click on the plus lands on a chevron coming up under the pointer: not a press of it.
        onClickCapture={(e) => {
          if (justOpened.id === stage.id && performance.now() - justOpened.at < STAGE_FOLD_WATCH_MS) e.stopPropagation();
        }}
      >
        {chevs}
      </div>
    </div>
  );
}, sameStage);

/**
 * The desktop's stage head (Ryan, 2026-12-22). One group — `STAGE 1:`, the name, then the line — that is `position:
 * sticky` at the lane's left edge, so a long stage scrolled sideways keeps its name, and the minus, in view until its
 * own end pushes them off. The LINE is inside that group and runs on from it, cut at the stage's end by the head's
 * `overflow-x: clip`: it always starts after the name, so nothing has to be painted behind the name to hide it (the
 * desktop window is glass; there is no flat colour to paint).
 *
 * The line's box (`.tracker-sline`: the minus's slot, then the line itself) is the hover target, a band as tall as the
 * head. The slot opens as an outline divider's actions do — grid columns 0fr → 1fr and a fade on that reveal's own
 * clock — and takes its width off the line's left end, from room the box always keeps, so nothing else moves.
 *
 * A group WIDER than the lane (a long name in a narrow window, or at a large text size) sticks by its other end: its
 * `left` is then the lane's width less its own, so scrolling brings in the end of the name and the minus first, and
 * holds those. CSS cannot compare the two widths, so an observer of both sets it; nothing it writes changes a size.
 */
const StageHead = memo(function StageHead({ id, number, shut }: { id: string; number: number; shut: boolean }) {
  const labelRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const label = labelRef.current;
    const lane = label?.closest<HTMLElement>(".tracker-lane");
    if (!label || !lane) return;
    const ro = new ResizeObserver(() => {
      const room = lane.clientWidth - parseFloat(getComputedStyle(lane).paddingRight) - label.offsetWidth;
      label.style.left = room < 0 ? `${room}px` : "";
    });
    ro.observe(label);
    ro.observe(lane);
    return () => ro.disconnect();
  }, []);
  return (
    <div className="tracker-shead tracker-sheadrun">
      <div ref={labelRef} className="tracker-slabel">
        <span className="tracker-skey">{stageKey(number)}</span>
        <StageName id={id} />
        <span className="tracker-sline">
          <span className="tracker-sact">
            <span className="tracker-sactclip">
              <StageToggle id={id} shut={shut} />
            </span>
          </span>
          <span className="tracker-sband">
            <span className="tracker-srule" />
          </span>
        </span>
      </div>
    </div>
  );
});

/** The minus that collapses a stage and the plus that opens it again: ONE icon of two bars, both lying flat as the
 * minus; collapsing turns one a half turn and the other a quarter, so the minus spins into the plus (CSS, on the
 * stage's own clock). Each bar is an arm of the SPARC Design System's Plus-rounded corners (`IconPlusRoundedCorners`,
 * the outline rows' +), 6.72 of its 32 units thick with round ends. No Tab stop (D20). */
const StageToggle = memo(function StageToggle({ id, shut }: { id: string; shut: boolean }) {
  const name = useLabel(id);
  return (
    <button
      type="button"
      className="tracker-stoggle"
      tabIndex={-1}
      aria-label={`${shut ? "Expand" : "Collapse"} stage ${name}`}
      aria-expanded={!shut}
      onClick={(e) => {
        const stage = e.currentTarget.closest<HTMLElement>(".tracker-stage");
        const next = !isStageShut(useWindowState.getState().tracker, id);
        editView((v) => setStageShut(v, id, next));
        if (!next) justOpened = { id, at: performance.now() };
        else if (stage) holdStageInView(stage);
      }}
    >
      <svg viewBox="0 0 32 32" aria-hidden="true">
        <rect className="tracker-stoggle-flat" x="0" y="12.64" width="32" height="6.72" rx="3.36" />
        <rect className="tracker-stoggle-turn" x="0" y="12.64" width="32" height="6.72" rx="3.36" />
      </svg>
    </button>
  );
});

/** How long a stage takes to collapse (ProjectTracker.css `--stage-fold`, 280 ms), and a little over. */
const STAGE_FOLD_WATCH_MS = 400;

/** The stage last opened by its plus, and when (`TrackerStage`'s guard against a double-click's second click). */
let justOpened = { id: "", at: -Infinity };

/** A stage collapsed while its lane was scrolled into the middle of it: the stage shrinks to its name from the right,
 * and its name — and the plus just pressed — would go off the lane's left edge with it. So while it closes, whatever
 * of its name the stage's end has pushed past that edge is scrolled back, frame by frame: the name stays put at the
 * edge and the next stage comes up to it. A stage whose name was never past the edge is not scrolled, a name wider
 * than the lane may stand as far past it as it does stuck (`StageHead`), and Presentation Mode starting or ending ends
 * it: that commit puts the lanes' own scroll places back. */
function holdStageInView(stage: HTMLElement): void {
  const lane = stage.closest<HTMLElement>(".tracker-lane");
  const label = stage.querySelector<HTMLElement>(".tracker-slabel");
  if (!lane || !label) return;
  const until = performance.now() + STAGE_FOLD_WATCH_MS;
  const mode = presentingNow();
  const step = () => {
    if (!label.isConnected || !stage.classList.contains("tracker-stageshut") || presentingNow() !== mode) return;
    const past = lane.getBoundingClientRect().left - label.getBoundingClientRect().left + (parseFloat(label.style.left) || 0);
    if (past > 0.5) lane.scrollLeft -= Math.ceil(past);
    if (performance.now() < until) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

const StageName = memo(function StageName({ id }: { id: string }) {
  const name = useLabel(id);
  return <TrackerLabel id={id} text={name} className="tracker-sname" onClick={(e) => pressLabel(id, "stage", e.currentTarget, e)} />;
});

/** A phase chevron (D13). Collapsed it shows only its disc; expanded, "Phase", the disc and the title,
 * which open from zero width (grid columns 0fr ⇄ 1fr), so it is exactly as wide as its content at both
 * ends. Completed (D5, its node's own completion — Hide Completed is ignored): the green disc with the
 * adopted Checkmark, and the struck-through PHASE n tag under it. Presenting, the row under it also
 * holds the current marker (step 5.8), drawn when `marked` and SHOW CURRENT MARKER is on. */
const TrackerChevron = memo(function TrackerChevron({
  projectId,
  phaseId,
  number,
  done,
  open,
  marked,
}: {
  projectId: string;
  phaseId: string;
  number: number;
  done: boolean;
  open: boolean;
  marked: boolean;
}) {
  const title = useLabel(phaseId);
  // Presenting, every chevron has its row under it (the current marker's, step 5.8); docked only a completed one.
  const present = useContext(PresentContext);
  const titleRef = useRef<HTMLSpanElement | null>(null);
  // Whether this chevron's title is being edited: the chevron is a <button> whose aria-label is all
  // assistive tech reads of it, so it says so, as States.dc.html's edited title does ("Phase 2, Multi-RMD
  // Boards, being edited"). Re-renders only this chevron, only when its own answer flips.
  const titleEdited = useSyncExternalStore(subscribeLabelEdit, () => labelEditOf(phaseId) !== null);
  // The chevron closing under its title's edit — not by a click, which ended the edit at its press, but
  // because it was open only by default and its phase is now complete (D12: the first incomplete phase is
  // the open one), or later Presentation Mode's auto-collapse — takes the title out of view: the edit
  // ends with it.
  useEffect(() => {
    if (open || labelEditOf(phaseId) === null) return;
    const t = titleRef.current;
    if (t && document.activeElement === t) t.blur();
    else endLabelEdit(phaseId);
  }, [open, phaseId]);
  const onClick = (e: React.MouseEvent) => {
    const onTitle = e.target instanceof Node && !!titleRef.current?.contains(e.target);
    // While its title is edited, a click not on the title can only be the button's own activation by a
    // key typed in the title (a press elsewhere on the chevron ended the edit at its mousedown,
    // `keepCaret`): it is no press of the chevron.
    if (!onTitle && labelEditOf(phaseId) !== null) return;
    const act = chevronPress(open, onTitle, !labelsReadOnly());
    if (act === "label") {
      pressLabel(phaseId, "phase", titleRef.current, e);
      return;
    }
    // Only the chevron clicked is written (`setChevron`); every other one keeps its own state, the
    // never-clicked ones following the first incomplete phase (D12, the mockup's rule) — except an expand in
    // Presentation Mode with AUTO-COLLAPSE OTHER CHEVRONS on (D16, the window's `present.autoCollapse`, the
    // options dock's switch), which shuts every other chevron of every project Presentation Mode shows
    // (`expandAlone`, read from the view and the projects at the click). Docked the switch never acts (decided in
    // step 5.8: it lives in Presentation Mode's dock only), and what it wrote is the docked tracker's own
    // expanded state (D12), drawn as left.
    editView((v) =>
      act === "expand" && presentingNow() && v.present.autoCollapse ? expandAlone(v, currentTracker().projects, projectId, phaseId) : setChevron(v, projectId, phaseId, act === "expand"),
    );
  };
  return (
    <div className={"tracker-cell" + (done ? " tracker-done" : "") + (open ? " tracker-open" : "") + (marked ? " tracker-mark" : "")} data-phase-id={phaseId}>
      <button
        type="button"
        className="tracker-chev"
        tabIndex={-1}
        aria-expanded={open}
        aria-label={`Phase ${number}${title ? `, ${title}` : ""}${done ? ", complete" : ""}${titleEdited ? ", being edited" : ""}`}
        onClick={onClick}
      >
        <span className="tracker-grow">
          <span className="tracker-growin">
            <span className="tracker-word">Phase</span>
          </span>
        </span>
        {done ? (
          <span className="tracker-disc tracker-disc-done">
            <IconCheckmark />
          </span>
        ) : (
          <span className={"tracker-disc" + (discIsTwoDigit(number) ? " tracker-d2" : "")}>{number}</span>
        )}
        <span className="tracker-grow">
          <span className="tracker-growin">
            <TrackerLabel id={phaseId} text={title} className="tracker-title" elRef={titleRef} />
          </span>
        </span>
      </button>
      {(done || present) && (
        <div className="tracker-under">
          {done && <span className="tracker-donetag">{`Phase ${number}`}</span>}
          {/* The current marker (step 5.8): one under every chevron while presenting, hidden unless it is the
              marked one — so a drag moves only a class from cell to cell, and the element pressed stays in the
              document (CLAUDE.md ▸ Pointer gestures, rule 3). No Tab stop (D20). A tap region on mobile, so iOS
              never re-aims a finger's tap on it onto the chevron above. */}
          {present && (
            <button
              ref={tapRegionRef}
              type="button"
              className="tracker-marker"
              tabIndex={-1}
              aria-label="Current marker. Drag it along the lane."
              onPointerDown={(e) => onMarkerPointerDown(e, projectId, phaseId)}
              onMouseDown={(e) => onMarkerMouseDown(e, projectId, phaseId)}
            >
              <i />
            </button>
          )}
        </div>
      )}
    </div>
  );
});

/** Which press a marker's pointerdown armed (`PressMark`), for its compat mousedown — one for every marker, as
 * WebKit sends the compat mousedown to the very node its pointerdown hit. */
const markerMark = new PressMark();

/** A press on a marker (step 5.8), by the pointer-gesture rules (CLAUDE.md ▸ Pointer gestures, as the divider's
 * handle arms): a MOUSE arms at its pointerdown (never prevented); a FINGER arms at its own pointerdown with a touch
 * source captured to the lane — the marker is `touch-action: none` (D19), so the lane's sideways scroll never takes
 * a touch that starts on it and nothing else competes for the press, which therefore stays outside the touch arena,
 * as the divider's handle and the Focus Pane's grip do; any other press (a pen, a left under a held middle, a
 * press after a lost release) arrives through the compat mousedown. */
function onMarkerPointerDown(e: React.PointerEvent, projectId: string, phaseId: string): void {
  if (e.button !== 0) return;
  if (e.pointerType === "mouse") {
    markerMark.set(e);
    armMarker({ pointerId: e.pointerId }, e.currentTarget, projectId, phaseId, e.clientX, e.clientY);
  } else if (caps.touchGestures && e.pointerType === "touch") {
    const token = markerMark.set(e);
    const lane = e.currentTarget.closest(".tracker-lane");
    armMarker({ pointerId: e.pointerId, touch: true, captureTo: lane }, e.currentTarget, projectId, phaseId, e.clientX, e.clientY, token);
  }
}

/** The marker's compat mousedown: keeps the outline's caret, and arms a press no pointerdown armed. */
function onMarkerMouseDown(e: React.MouseEvent, projectId: string, phaseId: string): void {
  if (e.button !== 0) return;
  e.preventDefault();
  if (!markerMark.take(e)) armMarker("mouse", e.currentTarget, projectId, phaseId, e.clientX, e.clientY);
}

/**
 * The current marker's drag (D15, step 5.8; the approved mockup's grab / dragMove / dragEnd). The marker pressed
 * sits under `from`; while the press lasts, each move snaps project `projectId`'s marker under the chevron of its
 * lane whose BODY centre — the cell less its 12 / 14 em point — is nearest the pointer, across only
 * (`nearestChevron`), drawn live through `state/trackerMarker.ts` with the window's view untouched. The press
 * follows its pointer wherever it goes: a mouse through `window`'s listeners (never captured, rule 4), a finger
 * captured to the lane; while it lasts the grabbing hand holds over the pane (`.tracker-grabbing`).
 *
 * The release stores the marker on the phase it was dropped under (`setMarker` through `updateTracker`: D12, by
 * the phase's id, persisted, never synced) — unless the press never travelled across (`markerDropCommits`: a
 * still click, or a finger within the slop), which stores nothing. A pointercancel, a second finger or a pinch
 * (`abortOnSecondTouch`), another gesture's press (the live-press slot), Escape (prevented in capture, so the
 * first Esc cancels the drag and the next leaves Presentation Mode), Presentation Mode ending or the lane leaving
 * the document end it storing nothing, so the marker is drawn back where it was. A finger's moved drag leaves no
 * ghost click: iOS's compat events at the press's start, by then over the chevron the marker left, are eaten
 * (`eatGripCompat`).
 */
function armMarker(src: PressSource, el: Element, projectId: string, from: string, startX: number, startY: number, token?: number): void {
  const lane = el.closest<HTMLElement>(".tracker-lane");
  const pane = el.closest<HTMLElement>(".tracker-pane");
  if (!lane || !pane) return;
  const touch = src !== "mouse" && src.touch === true;
  // The chevron's point in px at the pane's em (D17).
  const point = parseFloat(getComputedStyle(pane).fontSize) * CHEVRON_POINT_EM;
  /** The phase whose chevron's body centre is nearest the pointer at `x`, along this lane. */
  const nearest = (x: number): string | null => {
    // A collapsed stage's chevrons are clipped away, their boxes still under the stages after it: no drop there.
    const cells = [...lane.querySelectorAll<HTMLElement>(".tracker-stage:not(.tracker-stageshut) .tracker-cell")];
    const at = nearestChevron(
      cells.map((c) => {
        const r = c.getBoundingClientRect();
        return chevronBodyCentre(r.left, r.width, point);
      }),
      x,
    );
    return at < 0 ? null : (cells[at].dataset.phaseId ?? null);
  };
  let at = from;
  let done = false;
  let end = () => {};
  const releaseSlot = claimLivePress(() => abort());
  const releaseCancels = abortOnSecondTouch(src, () => abort());
  const onKey = (e: KeyboardEvent) => {
    if (e.key !== "Escape" || e.defaultPrevented || e.isComposing || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
    e.preventDefault();
    abort();
  };
  const finish = () => {
    if (done) return;
    done = true;
    end();
    window.removeEventListener("keydown", onKey, true);
    releaseSlot();
    releaseCancels();
    endMarkerDrag(abort);
    // A finger's press that got no compat mousedown (a moved one) forgets its mark, by its token, so the next
    // compat-only press on a marker is never swallowed (the divider's rule).
    if (token !== undefined) window.setTimeout(() => markerMark.clear(token), BELT_MS);
  };
  const abort = () => finish();
  window.addEventListener("keydown", onKey, true);
  startMarkerDrag(projectId, from, abort);
  end = trackPress(src, {
    move: (ev) => {
      if (!lane.isConnected) {
        abort();
        return;
      }
      const id = nearest(ev.clientX);
      if (id !== null && id !== at) {
        at = id;
        moveMarkerDrag(id);
      }
    },
    up: (ev) => {
      if (!lane.isConnected || !markerDropCommits(ev.clientX - startX, touch ? SLOP_PX : 0)) {
        abort();
        return;
      }
      const id = nearest(ev.clientX) ?? at;
      // The view first, then the drag's end: no render draws the marker back at its old place in between.
      editView((v) => setMarker(v, projectId, id));
      finish();
      if (touch) eatGripCompat({ x: startX, y: startY }, { x: ev.clientX, y: ev.clientY });
    },
    cancel: abort,
  });
}
