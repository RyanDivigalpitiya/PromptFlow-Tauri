/** The Project Tracker's part of the spike harness (the Project Tracker plan's step 6.2,
 * `scripts/sim-tracker-check.sh`): F10's `tracker` record and the tracker's half of the harness's
 * context reset. Ids, rects, flags and numbers — never a node's TEXT (the dumps are privacy-swept):
 * a label is its rect, its text LENGTH and, while it is edited, its caret OFFSET. */

import { caps, widthClass } from "../lib/platform";
import { DEFAULT_TRACKER_VIEW } from "../lib/trackerView";
import { trackerFontPx, TRACKER_PANE_DEFAULT } from "../lib/trackerPane";
import { mirror } from "../state/mirror";
import { leavePresentation, presentingNow } from "../state/presentation";
import { currentTracker } from "../state/tracker";
import { endLabelEdit, labelEdit, labelsReadOnly } from "../state/trackerLabel";
import { abortMarkerDrag, markerDrag } from "../state/trackerMarker";
import { useWindowState } from "../state/windowState";

const r1 = (n: number) => Math.round(n * 10) / 10;
type Rect = { x: number; y: number; w: number; h: number };
const rect = (el: Element | null | undefined): Rect | null => {
  if (!el) return null;
  const r = el.getBoundingClientRect();
  return { x: r1(r.left), y: r1(r.top), w: r1(r.width), h: r1(r.height) };
};
/** A rect, and whether a tap at its centre lands on `el` itself (WebKit's hit test, which ignores
 * border-radius). */
const target = (el: Element | null | undefined) => {
  const r = rect(el);
  if (!el || !r) return null;
  const at = document.elementFromPoint(r.x + r.w / 2, r.y + r.h / 2);
  return { ...r, hit: !!at && (at === el || el.contains(at)) };
};
const esc = (id: string) => CSS.escape(id);

/** The caret's offset in `el`'s text (UTF-16 units), or null when the selection is not in it. */
function caretIn(el: Element): { caret: number; collapsed: boolean } | null {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0 || !sel.anchorNode || !el.contains(sel.anchorNode)) return null;
  const r = document.createRange();
  r.setStart(el, 0);
  r.setEnd(sel.anchorNode, sel.anchorOffset);
  return { caret: r.toString().length, collapsed: sel.isCollapsed };
}

/** A box's scroll facts. */
const box = (el: HTMLElement | null | undefined) =>
  el ? { scrollTop: r1(el.scrollTop), scrollLeft: r1(el.scrollLeft), scrollWidth: el.scrollWidth, clientWidth: el.clientWidth, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight } : null;

/**
 * F10's `tracker`: what the tracker check judges. The pane (mounted or not, its box, its em, its
 * classes), the divider (its band, its grip and the grip's computed opacity, its `touch-action`), the
 * window's tracker view (D12: ids and flags only), each counting project as drawn — its head, name,
 * caret and fold, its lane's box and scroll and `touch-action`, each stage (its number) and each phase
 * chevron (its number, done, open, its cell's, button's, title's and disc's rects, and — presenting —
 * its marker's rect and whether it shows) —, the outline rows on screen with their parent, kind, child
 * count, STORED role and chip (kind + number, the chip's own word), the TopBar's Play, Presentation
 * Mode (on, PROJECTS and its menu by counts, the options dock, its scrim and its switches), the label
 * being edited (its node, its kind, whether it holds the focus, its caret offset and text length) and
 * a marker drag in progress, and the outline's and the page's scroll. `drawn` counts the tracker's
 * elements in the WHOLE document, on screen or not (step 6.3: the iPhone draws none of them, whatever
 * roles its store holds).
 */
export function trackerState() {
  const ws = useWindowState.getState();
  const pane = document.querySelector<HTMLElement>(".tracker-pane");
  const split = document.querySelector<HTMLElement>(".tracker-split");
  const hit = split?.querySelector<HTMLElement>(".tracker-splithit") ?? null;
  const grip = split?.querySelector<HTMLElement>(".tracker-splitgrip") ?? null;
  const body = document.querySelector<HTMLElement>(".app-body");
  const sc = document.querySelector<HTMLElement>(".outline-scroll");
  const tracker = caps.projectTracker ? currentTracker() : null;
  const projects = (tracker?.projects ?? []).map((p) => {
    const el = pane?.querySelector<HTMLElement>(`.tracker-project[data-project-id="${esc(p.id)}"]`) ?? null;
    const lane = el?.querySelector<HTMLElement>(".tracker-lane") ?? null;
    const head = el?.querySelector<HTMLElement>(".tracker-phead") ?? null;
    const caret = el?.querySelector<HTMLElement>(".tracker-pcaret") ?? null;
    const name = el?.querySelector<HTMLElement>(".tracker-pname") ?? null;
    return {
      id: p.id,
      rect: rect(el),
      drawn: !!el,
      folded: !!el?.classList.contains("tracker-shut"),
      gone: !!el?.closest(".pm-prow")?.classList.contains("pm-gone"),
      head: rect(head),
      headButton: !!head?.classList.contains("tracker-pheadbtn"),
      name: target(name),
      nameLength: (name?.textContent ?? "").length,
      caret: target(caret),
      caretExpanded: caret?.getAttribute("aria-expanded") ?? null,
      lane: lane ? { rect: rect(lane), ...box(lane), touchAction: getComputedStyle(lane).touchAction, overflowX: getComputedStyle(lane).overflowX } : null,
      stages: p.stages.map((s) => {
        const st = el?.querySelector<HTMLElement>(`.tracker-stage[data-stage-id="${esc(s.id)}"]`) ?? null;
        return { id: s.id, number: s.number, rect: rect(st), name: target(st?.querySelector(".tracker-sname")) };
      }),
      phases: p.stages.flatMap((s) =>
        s.phases.map((ph) => {
          const cell = el?.querySelector<HTMLElement>(`.tracker-cell[data-phase-id="${esc(ph.id)}"]`) ?? null;
          const title = cell?.querySelector<HTMLElement>(".tracker-title") ?? null;
          const marker = cell?.querySelector<HTMLElement>(".tracker-marker") ?? null;
          const mcs = marker ? getComputedStyle(marker) : null;
          return {
            id: ph.id,
            stage: s.id,
            number: ph.number,
            done: ph.isCompleted,
            drawnDone: !!cell?.classList.contains("tracker-done"),
            open: !!cell?.classList.contains("tracker-open"),
            marked: !!cell?.classList.contains("tracker-mark"),
            cell: rect(cell),
            chev: target(cell?.querySelector(".tracker-chev")),
            title: rect(title),
            titleLength: (title?.textContent ?? "").length,
            disc: rect(cell?.querySelector(".tracker-disc")),
            marker: marker ? { ...target(marker), visibility: mcs?.visibility ?? null, touchAction: mcs?.touchAction ?? null } : null,
          };
        }),
      ),
    };
  });
  // The outline rows on screen: their parent, kind and child count, the STORED role and the chip drawn.
  const rows: Record<string, unknown>[] = [];
  const view = sc?.getBoundingClientRect();
  for (const row of document.querySelectorAll<HTMLElement>(".node-row[data-node-id]")) {
    const b = row.getBoundingClientRect();
    if (!view || b.bottom <= view.top || b.top >= view.bottom || b.height === 0) continue;
    const id = row.dataset.nodeId ?? "";
    const rec = mirror.get(id);
    const chip = row.querySelector<HTMLElement>(".tracker-chip[data-chip]");
    rows.push({
      id,
      parent: rec?.parent ?? null,
      kind: rec?.kind ?? null,
      done: rec?.isCompleted ?? null,
      children: mirror.childrenOf(id).length,
      role: rec?.trackerRole ?? null,
      chip: chip ? { word: chip.dataset.chip ?? null, tone: chip.classList.contains("tracker-chip-phase") ? "phase" : "key", rect: rect(chip) } : null,
      row: rect(row),
      text: rect(row.querySelector(".node-text-wrap")),
    });
  }
  const bar = document.querySelector<HTMLElement>(".topbar");
  const play = bar?.querySelector<HTMLElement>('.topbar-right .bar-btn[aria-label$="Presentation Mode"]') ?? null;
  const dock = pane?.querySelector<HTMLElement>(".pm-dock") ?? null;
  const scrim = pane?.querySelector<HTMLElement>(".pm-dockscrim") ?? null;
  const pick = pane?.querySelector<HTMLElement>(".pm-pick") ?? null;
  const menu = document.querySelector<HTMLElement>(".pm-menu");
  const editing = document.querySelector<HTMLElement>(".tracker-editing");
  const edit = labelEdit();
  const drag = markerDrag();
  return {
    caps: { projectTracker: caps.projectTracker, dockByWidth: caps.dockByWidth },
    widthClass: widthClass(),
    inner: { w: window.innerWidth, h: window.innerHeight },
    font: ws.fontSize,
    pane: pane
      ? {
          rect: rect(pane),
          ...box(pane),
          fontPx: parseFloat(getComputedStyle(pane).fontSize),
          expectFontPx: trackerFontPx(ws.fontSize),
          defaultHeight: TRACKER_PANE_DEFAULT,
          readonly: pane.classList.contains("tracker-readonly"),
          present: pane.classList.contains("tracker-present"),
          markers: pane.classList.contains("tracker-markers"),
          grabbing: pane.classList.contains("tracker-grabbing"),
        }
      : null,
    body: body
      ? {
          withTracker: body.classList.contains("with-tracker"),
          presenting: body.classList.contains("presenting"),
          resizing: body.classList.contains("tracker-resizing"),
          sidebar: body.classList.contains("sidebar"),
          trackerRow: body.style.getPropertyValue("--tracker-row") || null,
        }
      : null,
    split: split
      ? {
          rect: rect(split),
          hit: target(hit),
          hitTouchAction: hit ? getComputedStyle(hit).touchAction : null,
          grip: rect(grip),
          gripOpacity: grip ? Number(getComputedStyle(grip).opacity) : null,
          gripVisibility: grip ? getComputedStyle(grip).visibility : null,
          inert: split.inert,
        }
      : null,
    view: ws.tracker,
    projects,
    rows,
    drawn: {
      chips: document.querySelectorAll(".tracker-chip-slot, .tracker-chip").length,
      panes: document.querySelectorAll(".tracker-pane, .tracker-split").length,
      play: document.querySelectorAll('.bar-btn[aria-label$="Presentation Mode"]').length,
    },
    play: play ? { ...target(play), pressed: play.getAttribute("aria-pressed"), label: play.getAttribute("aria-label") } : null,
    topbarButtons: bar
      ? [...bar.querySelectorAll<HTMLElement>("button")]
          .filter((b) => {
            const r = b.getBoundingClientRect();
            return r.width > 0 && r.height > 0 && getComputedStyle(b).visibility !== "hidden";
          })
          .map((b) => ({ label: b.getAttribute("aria-label") ?? b.getAttribute("title") ?? b.className, rect: rect(b) }))
      : null,
    presenting: presentingNow(),
    readOnly: labelsReadOnly(),
    present: {
      top: rect(pane?.querySelector(".pm-top")),
      stage: rect(pane?.querySelector(".pm-stage")),
      bottom: rect(pane?.querySelector(".pm-bottom")),
      pick: pick ? { ...target(pick), open: pick.classList.contains("open") } : null,
      menu: menu ? { rect: rect(menu), rows: menu.querySelectorAll('[role="menuitemcheckbox"]').length, checked: menu.querySelectorAll('[role="menuitemcheckbox"][aria-checked="true"]').length } : null,
      dock: dock
        ? {
            rect: rect(dock),
            open: dock.classList.contains("pm-open"),
            dots: target(dock.querySelector(".pm-dots")),
            dotsExpanded: dock.querySelector(".pm-dots")?.getAttribute("aria-expanded") ?? null,
            row: rect(dock.querySelector(".pm-row")),
            toggles: [...dock.querySelectorAll<HTMLElement>(".sds-toggle")].map((t) => ({ label: t.getAttribute("aria-label"), checked: t.getAttribute("aria-checked"), ...target(t) })),
          }
        : null,
      scrim: scrim ? target(scrim) : null,
    },
    label: edit
      ? {
          id: edit.id,
          kind: edit.kind,
          editing: !!editing,
          node: editing?.closest<HTMLElement>("[data-phase-id]")?.dataset.phaseId ?? editing?.closest<HTMLElement>("[data-stage-id]")?.dataset.stageId ?? editing?.closest<HTMLElement>("[data-project-id]")?.dataset.projectId ?? null,
          focused: !!editing && document.activeElement === editing,
          rect: rect(editing),
          length: (editing?.textContent ?? "").length,
          ...(editing ? (caretIn(editing) ?? { caret: null, collapsed: null }) : { caret: null, collapsed: null }),
        }
      : null,
    markerDrag: drag ? { projectId: drag.projectId, phaseId: drag.phaseId } : null,
    outline: sc ? { rect: rect(sc), scrollTop: r1(sc.scrollTop), scrollLeft: r1(sc.scrollLeft) } : null,
    page: { scrollX: r1(window.scrollX), scrollY: r1(window.scrollY) },
  };
}

/** The tracker's half of the harness's context reset (`reset`): Presentation Mode left (no focus given
 * back — the reset drops focus anyway), a marker's drag aborted, a label's edit ended, and the window's
 * tracker view put back to its default (D12's: no chevron touched, nothing folded, the default height,
 * PROJECTS showing every project, the marker shown, auto-collapse off, no dragged marker) — so no group
 * of the tracker check inherits what the last one did. Nothing changes on a page with no tracker view
 * set (every other check's): each step is a no-op there. */
export function resetTrackerContext(): void {
  abortMarkerDrag();
  if (presentingNow()) leavePresentation(false);
  const edit = labelEdit();
  if (edit) {
    const el = document.querySelector<HTMLElement>(".tracker-editing");
    if (el && document.activeElement === el) el.blur();
    endLabelEdit(edit.id);
  }
  const ws = useWindowState.getState();
  if (ws.tracker !== DEFAULT_TRACKER_VIEW) ws.updateTracker(() => DEFAULT_TRACKER_VIEW);
  for (const lane of document.querySelectorAll<HTMLElement>(".tracker-lane")) lane.scrollLeft = 0;
  const pane = document.querySelector<HTMLElement>(".tracker-pane");
  if (pane) pane.scrollTop = 0;
}
