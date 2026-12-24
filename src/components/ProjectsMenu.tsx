import { memo, useMemo, useRef, useState, useSyncExternalStore, type SVGProps } from "react";
import { projectsMenuAll, projectsMenuRows, projectsMenuScale, projectsPickLabel, PROJECTS_MENU_W, visibleProjectCount } from "../lib/presentProjects";
import { tapRegionRef } from "../lib/touchPress";
import type { TrackedProject } from "../lib/tracker";
import { trackerLabelOf } from "../lib/trackerPane";
import { setAllPresentHidden, setPresentHidden } from "../lib/trackerView";
import { mirror, subscribeNode } from "../state/mirror";
import { useWindowState } from "../state/windowState";
import { usePopoverPhase, type PopoverPhase } from "./popover/PopoverTail";
import { RowActionsPanel, type MenuAnchor, type RowAction } from "./popover/RowActionsMenu";

/**
 * PROJECTS (N VISIBLE) — Presentation Mode's top area (the Project Tracker plan's step 5.3; the approved
 * mockup's Presentation.dc.html `.pm-pick` and its menu). The trigger counts the projects Presentation Mode
 * shows; a click on it opens, or closes, a menu of one checkbox row per counting project, in the lanes'
 * order, ticked while that project is shown, under Unselect All (Ryan, 2026-12-23), which hides every one of
 * them at once and, with none shown, is Select All. A click on a row flips its project's hidden flag in the
 * window's view state (D12, `setPresentHidden` through `updateTracker`: per window, persisted, never synced)
 * and the menu STAYS OPEN, so several can be ticked in one visit; its row in the lanes closes or opens
 * (`.pm-prow` / `.pm-gone`, ProjectTracker.tsx).
 *
 * The menu follows the SPARC Design System: it is its Row Actions Menu's panel (`RowActionsPanel`) with its
 * Popover Tail — portaled to <body>, placed under the trigger and centred on it with the tail at the
 * trigger's centre, its surface, its 140 ms grow out of the trigger, its rows' hover arriving at once and
 * fading out over 200 ms — and its checkbox entries (`RowAction.checked`, a translation added for this
 * menu: a `menuitemcheckbox` whose click leaves the menu open, its box ticked with the adopted Checkmark,
 * here in the tracker's blue with a white tick, D18). A press outside it lands on the mockup's scrim
 * (`.pm-scrim`; the panel's `scrim`, translation 15: a bare button over the whole window under the panel,
 * the trigger and Play included, a tap region of its own on mobile), whose click closes the menu and does
 * nothing else — so a click on a chevron or a title row with the menu up never expands, collapses or folds
 * anything, as the options dock's scrim does (the Phase 5 review). It also closes on Escape (taken in
 * capture and stopped, so Presentation Mode's own Esc never sees it: the first Esc closes the menu, the next
 * leaves Presentation Mode), any other key, a resize. A scroll does not close it (`fixedAnchor`): the top
 * area never scrolls, so the stage scrolling under the menu — a row closing at the foot of a scrolled stage
 * clamps its scroll — moves nothing the menu was placed against.
 *
 * Keys, decided: Escape closes it; nothing opens it or walks it — the trigger takes no Tab stop and no focus
 * (D20: no keyboard navigation inside the tracker in this release), so the Row Actions Menu's keyboard open
 * never runs. The menu rides the tracker's em (D17), capped by the window. Its rows' names are their nodes'
 * first lines, followed live while it is open.
 */
export const ProjectsMenu = memo(function ProjectsMenu({ projects, hidden }: { projects: readonly TrackedProject[]; hidden: readonly string[] }) {
  const { phase, show, hide } = usePopoverPhase();
  const btnRef = useRef<HTMLButtonElement>(null);
  const [placed, setPlaced] = useState<{ anchor: MenuAnchor; scale: number } | null>(null);
  const open = phase === "open";
  const toggle = () => {
    if (phase === "open") {
      hide();
      return;
    }
    const el = btnRef.current;
    if (!el) return;
    // Read once, at the open, as every in-app menu reads its trigger.
    const r = el.getBoundingClientRect();
    setPlaced({ anchor: { left: r.left, right: r.right, top: r.top, bottom: r.bottom }, scale: projectsMenuScale(useWindowState.getState().fontSize, window.innerWidth) });
    show();
  };
  return (
    <>
      <button
        ref={btnRef}
        type="button"
        className={"pm-pick" + (open ? " open" : "")}
        // No Tab stop (D20). Its press keeps the focus where it is, as every tracker control's does.
        tabIndex={-1}
        aria-haspopup="menu"
        aria-expanded={open}
        onMouseDown={(e) => e.preventDefault()}
        onClick={toggle}
      >
        <span>{projectsPickLabel(visibleProjectCount(projects, hidden))}</span>
        <svg viewBox="0 0 12 12" aria-hidden="true">
          <path d="M3 4.5 L6 7.5 L9 4.5" />
        </svg>
      </button>
      {placed && phase !== "hidden" && (
        <ProjectsPanel anchor={placed.anchor} scale={placed.scale} projects={projects} hidden={hidden} phase={phase} hide={hide} trigger={btnRef.current} />
      )}
    </>
  );
});

/** The open menu: mounted only while it shows, so its names are followed only then. */
function ProjectsPanel({
  anchor,
  scale,
  projects,
  hidden,
  phase,
  hide,
  trigger,
}: {
  anchor: MenuAnchor;
  scale: number;
  projects: readonly TrackedProject[];
  hidden: readonly string[];
  phase: PopoverPhase;
  hide: () => void;
  trigger: Element | null;
}) {
  const names = useProjectNames(projects);
  const all = projectsMenuAll(projects, hidden);
  const actions: RowAction[] = [
    {
      key: "pm-all",
      label: all.label,
      Icon: all.hide ? IconBoxMinus : IconBoxTick,
      keepOpen: true,
      // What the label said, for the projects the menu lists.
      onClick: () => useWindowState.getState().updateTracker((v) => setAllPresentHidden(v, projects.map((p) => p.id), all.hide)),
    },
    ...projectsMenuRows(projects, hidden, (id) => names.get(id) ?? "").map((row, i) => ({
      key: row.id,
      label: row.name,
      checked: row.visible,
      separatorBefore: i === 0,
      // Flipped from the view as it stands at the click, never from this render's tick.
      onClick: () => useWindowState.getState().updateTracker((v) => setPresentHidden(v, row.id, !v.present.hidden.includes(row.id))),
    })),
  ];
  return (
    <RowActionsPanel
      anchor={anchor}
      align="center"
      actions={actions}
      phase={phase}
      hide={hide}
      ignore={trigger}
      scale={scale}
      baseWidth={PROJECTS_MENU_W}
      className="pm-menu"
      fixedAnchor
      scrim={SCRIM}
    />
  );
}

/** The first entry's glyph: a tick box the size of the rows' own (ProjectTracker.css `.pm-menu`), a minus in it
 * for Unselect All and a tick for Select All. */
const box = (mark: string) =>
  function IconBox(props: SVGProps<SVGSVGElement>) {
    return (
      <svg viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" {...props}>
        <rect x="0.75" y="0.75" width="12.5" height="12.5" rx="3.25" strokeOpacity="0.45" />
        <path d={mark} />
      </svg>
    );
  };
const IconBoxMinus = box("M4.5 7 H9.5");
const IconBoxTick = box("M4.2 7.3 L6.2 9.2 L9.8 5");

/** The mockup's `.pm-scrim` (translation 15): a press outside the open menu only closes it. A tap
 * region of its own on mobile, as the options dock's scrim is. */
const SCRIM = { label: "Close the projects menu", ref: tapRegionRef };

/** Each project's name — its node's first line (D14) — through each node's own subscription, so a name a
 * peer changes while the menu is open changes in it. The snapshot is the names themselves, so nothing else
 * about those nodes re-renders the menu. */
function useProjectNames(projects: readonly TrackedProject[]): ReadonlyMap<string, string> {
  const key = JSON.stringify(projects.map((p) => p.id));
  const subscribe = useMemo(() => {
    const ids = JSON.parse(key) as string[];
    return (cb: () => void) => {
      const offs = ids.map((id) => subscribeNode(id)(cb));
      return () => {
        for (const off of offs) off();
      };
    };
  }, [key]);
  const snap = useSyncExternalStore(subscribe, () => JSON.stringify(projects.map((p) => [p.id, trackerLabelOf(mirror.get(p.id)?.text ?? "")])));
  return useMemo(() => new Map(JSON.parse(snap) as [string, string][]), [snap]);
}
