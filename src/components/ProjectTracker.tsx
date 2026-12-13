import { useMemo, useSyncExternalStore } from "react";
import { caps, onWidthClassChange, widthClass } from "../lib/platform";
import { trackerFontPx, trackerPaneShown } from "../lib/trackerPane";
import { mirror, nodeVersion, subscribeNode, subscribeStructure } from "../state/mirror";
import { currentTracker } from "../state/tracker";
import { useWindowState } from "../state/windowState";

/**
 * The Project Tracker pane (the Project Tracker plan's Phase 3): the window's projects drawn above
 * the outliner, in the main column of `.app-body`, the Focus Pane's sidebar spanning the full height
 * beside them (`lib/trackerPane.ts` has the layout rules, `App.tsx` the grid).
 *
 * Step 3.1 is the LAYOUT: where the pane sits, when it is mounted, its em base (D17) and its divider's
 * place. What it draws inside is a shell, one line per derived project with the project's name, until
 * step 3.3 builds the lanes from the mockup.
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

/** A project's name: its node's FIRST line (D14), live through the node's own subscription. */
function ProjectName({ id }: { id: string }) {
  const subscribe = useMemo(() => subscribeNode(id), [id]);
  useSyncExternalStore(subscribe, () => nodeVersion(id));
  const text = mirror.get(id)?.text ?? "";
  const nl = text.indexOf("\n");
  return <span className="tracker-pname">{nl < 0 ? text : text.slice(0, nl)}</span>;
}

/** The pane and its divider, one grid row each (`tracker` and `split`), rendered together so they
 * mount and unmount together. Mounted by `App` only while `useTrackerPaneShown()`. */
export function ProjectTracker() {
  const tracker = useSyncExternalStore(subscribeStructure, currentTracker);
  const fontSize = useWindowState((s) => s.fontSize);
  return (
    <>
      <section className="tracker-pane" aria-label="Project Tracker" style={{ fontSize: `${trackerFontPx(fontSize)}px` }}>
        <div className="tracker-list">
          {tracker.projects.map((p) => (
            <div key={p.id} className="tracker-project" data-project-id={p.id}>
              <div className="tracker-phead">
                <ProjectName id={p.id} />
              </div>
            </div>
          ))}
        </div>
      </section>
      <div className="tracker-split" aria-hidden="true" />
    </>
  );
}
