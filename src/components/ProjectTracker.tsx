import { Fragment, memo, useMemo, useRef, useSyncExternalStore } from "react";
import type React from "react";
import { IconCheckmark } from "../icons/IconCheckmark";
import { caps, onWidthClassChange, widthClass } from "../lib/platform";
import type { TrackedProject, TrackedStage } from "../lib/tracker";
import { chevronPress, discIsTwoDigit, trackerFontPx, trackerLabelOf, trackerPaneShown } from "../lib/trackerPane";
import { expandedPhasesOf, isFolded, setChevron, setFolded, type TrackerView } from "../lib/trackerView";
import { mirror, subscribeNode, subscribeStructure } from "../state/mirror";
import { currentTracker } from "../state/tracker";
import { useWindowState } from "../state/windowState";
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
 * head (`STAGE:`, the name, a rule) over its row of phase chevrons, and a static bar between two
 * stages. A chevron is the clipped shape with its number disc (a completed phase's in the completion
 * green, holding the adopted Checkmark, with the struck-through PHASE n tag under it); expanded it
 * also shows the word "Phase" and the title, exactly as wide as its content.
 *
 * Render grain. The pane re-derives on the STRUCTURE version only — `currentTracker()`, the shared
 * memo the outline's chips read (`state/tracker.ts`) — and on this window's tracker view (D12). Each
 * label subscribes to its own node and reads its first line (D14, `useLabel`): a keystroke in the
 * outline re-renders only the label of the node typed into, and only when its first line changed.
 *
 * Clicks (D13). A collapsed chevron expands; an expanded one collapses, except a click on its title
 * text, which — like a click on a project's or a stage's name — belongs to the label (`pressLabel`,
 * the seam Phase 4's editing fills; until then it does nothing). A project's caret folds its lane.
 * Each writes only the window's view (`updateTracker`): nothing reaches the store. A press anywhere
 * in the pane keeps the outline's caret (its mousedown is prevented, as the Focus Pane's stage bar
 * and disc do): showing or hiding a detail is not a navigation. The buttons take no Tab stop (D20:
 * no keyboard navigation inside the tracker in this release).
 */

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

/** Which label a press landed on (D13): a project's name, a stage's name, an expanded chevron's
 * title. */
export type TrackerLabel = "project" | "stage" | "phase";

/** D13's label presses — the seam Phase 4 fills with the one-line label editor (D14). In Phase 3 a
 * press on a label does nothing at all: it neither folds a project nor collapses its chevron, and
 * writes nothing. */
function pressLabel(_id: string, _label: TrackerLabel, _e: React.MouseEvent): void {}

/** A press anywhere in the pane keeps the outline's caret (see the module comment). */
const keepCaret = (e: React.MouseEvent) => e.preventDefault();

/** A tracker label: node `id`'s FIRST line (D14), live through the node's own subscription. The
 * snapshot is the line itself, so an edit that leaves the first line as it was (a later line, a
 * style) re-renders nothing. */
function useLabel(id: string): string {
  const subscribe = useMemo(() => subscribeNode(id), [id]);
  return useSyncExternalStore(subscribe, () => trackerLabelOf(mirror.get(id)?.text ?? ""));
}

/** Write one of `lib/trackerView.ts`'s edits through the window state's one writer. */
const editView = (edit: (view: TrackerView) => TrackerView) => useWindowState.getState().updateTracker(edit);

/** The pane and its divider, one grid row each (`tracker` and `split`), rendered together so they
 * mount and unmount together. Mounted by `App` only while `useTrackerPaneShown()`. */
export function ProjectTracker() {
  const tracker = useSyncExternalStore(subscribeStructure, currentTracker);
  const fontSize = useWindowState((s) => s.fontSize);
  const view = useWindowState((s) => s.tracker);
  return (
    <>
      <section className="tracker-pane" aria-label="Project Tracker" style={{ fontSize: `${trackerFontPx(fontSize)}px` }} onMouseDown={keepCaret}>
        <div className="tracker-list">
          {tracker.projects.map((p) => (
            <TrackerProject key={p.id} project={p} folded={isFolded(view, p.id)} expanded={expandedPhasesOf(view, p)} />
          ))}
        </div>
      </section>
      <div className="tracker-split" aria-hidden="true" />
    </>
  );
}

/** One project: its head, then its lane in the fold drawer (grid rows 1fr ⇄ 0fr). A folded lane is
 * `inert`, so nothing clipped away can be reached. */
function TrackerProject({ project, folded, expanded }: { project: TrackedProject; folded: boolean; expanded: ReadonlySet<string> }) {
  const last = project.stages.length - 1;
  return (
    <div className={"tracker-project" + (folded ? " tracker-shut" : "")} data-project-id={project.id}>
      <ProjectHead id={project.id} folded={folded} />
      <div className="tracker-fold">
        <div className="tracker-foldclip" inert={folded}>
          <div className="tracker-lane">
            {project.stages.map((s, i) => (
              <Fragment key={s.id}>
                <TrackerStage projectId={project.id} stage={s} expanded={expanded} />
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
}

/** A project's name (its first line, ellipsized when long) and the caret that folds its lane. */
const ProjectHead = memo(function ProjectHead({ id, folded }: { id: string; folded: boolean }) {
  const name = useLabel(id);
  return (
    <div className="tracker-phead">
      <span className="tracker-pname" onClick={(e) => pressLabel(id, "project", e)}>
        {name}
      </span>
      <button
        type="button"
        className="tracker-pcaret"
        tabIndex={-1}
        aria-label={`${folded ? "Expand" : "Collapse"} ${name}`}
        aria-expanded={!folded}
        onClick={() => editView((v) => setFolded(v, id, !folded))}
      >
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <path d="M4 6 L8 10 L12 6" />
        </svg>
      </button>
    </div>
  );
});

/** A stage: its head (`STAGE:`, its name upper-cased by CSS, a rule that stops short of the last
 * chevron's point) over its row of chevrons. */
function TrackerStage({ projectId, stage, expanded }: { projectId: string; stage: TrackedStage; expanded: ReadonlySet<string> }) {
  return (
    <div className="tracker-stage" data-stage-id={stage.id}>
      <div className="tracker-shead">
        <span className="tracker-skey">STAGE:</span>
        <StageName id={stage.id} />
        <span className="tracker-srule" />
      </div>
      <div className="tracker-chevs">
        {stage.phases.map((ph) => (
          <TrackerChevron key={ph.id} projectId={projectId} phaseId={ph.id} number={ph.number} done={ph.isCompleted} open={expanded.has(ph.id)} />
        ))}
      </div>
    </div>
  );
}

const StageName = memo(function StageName({ id }: { id: string }) {
  const name = useLabel(id);
  return (
    <span className="tracker-sname" onClick={(e) => pressLabel(id, "stage", e)}>
      {name}
    </span>
  );
});

/** A phase chevron (D13). Collapsed it shows only its disc; expanded, "Phase", the disc and the title,
 * which open from zero width (grid columns 0fr ⇄ 1fr), so it is exactly as wide as its content at both
 * ends. Completed (D5, its node's own completion — Hide Completed is ignored): the green disc with the
 * adopted Checkmark, and the struck-through PHASE n tag under it. */
const TrackerChevron = memo(function TrackerChevron({ projectId, phaseId, number, done, open }: { projectId: string; phaseId: string; number: number; done: boolean; open: boolean }) {
  const title = useLabel(phaseId);
  const titleRef = useRef<HTMLSpanElement>(null);
  const onClick = (e: React.MouseEvent) => {
    const onTitle = e.target instanceof Node && !!titleRef.current?.contains(e.target);
    const act = chevronPress(open, onTitle);
    if (act === "label") {
      pressLabel(phaseId, "phase", e);
      return;
    }
    // The project as it stands NOW, so the first touch of an untouched project starts from what it
    // shows (`setChevron`).
    const project = currentTracker().projects.find((p) => p.id === projectId);
    if (project) editView((v) => setChevron(v, project, phaseId, act === "expand"));
  };
  return (
    <div className={"tracker-cell" + (done ? " tracker-done" : "") + (open ? " tracker-open" : "")} data-phase-id={phaseId}>
      <button
        type="button"
        className="tracker-chev"
        tabIndex={-1}
        aria-expanded={open}
        aria-label={`Phase ${number}${title ? `, ${title}` : ""}${done ? ", complete" : ""}`}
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
            <span ref={titleRef} className="tracker-title">
              {title}
            </span>
          </span>
        </span>
      </button>
      {done && (
        <div className="tracker-under">
          <span className="tracker-donetag">{`Phase ${number}`}</span>
        </div>
      )}
    </div>
  );
});
