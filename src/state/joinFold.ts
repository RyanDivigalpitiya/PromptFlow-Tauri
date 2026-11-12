import { invoke } from "@tauri-apps/api/core";
import { mirror } from "./mirror";
import { useWindowState } from "./windowState";

/** The joined outline arrives FOLDED (design D8.15): a Join adopts the hub's whole outline
 * at once — on Ryan's iPad, everything the Mac holds — and opening it fully expanded would
 * bury the roots under every descendant. Every node that has children is collapsed in this
 * window, so only the roots show (Q8-1); it applies to a desktop Join too (Q8-7).
 *
 * Two paths, one result, once per window:
 * - FAST: `collapseAnim.ts`'s structure seam folds the bootstrap delta itself (origin
 *   `sync-bootstrap`) BEFORE it is published, so no frame is painted expanded, and notes
 *   the rev it folded at (`noteFolded`);
 * - for a window that never saw that delta — a rev-gap it has not noticed yet, a webview
 *   suspended through it, a kill right after the commit — the store answers from where
 *   this window's mirror stands (`take_join_fold`, `store::join_fold_answer`): RELOAD
 *   first if it is behind the joined outline (it used to fold its old ids, then reload
 *   the joined ones expanded), FOLD if it has caught up and has not folded it, else
 *   nothing. Asked when the window loads, after every reload of its mirror, and on every
 *   `sync://config`. Every window that existed before the Join folds once, however many
 *   others asked first (it used to be one store-wide flag, taken by whichever window
 *   asked first). */

/** The bootstrap rev this window has folded, if any. */
let foldedRev: number | null = null;

/** The seam folded a bootstrap delta at `rev` (the mirror's rev as it publishes it). */
export function noteFolded(rev: number): void {
  foldedRev = Math.max(foldedRev ?? -1, rev);
}

/** Collapse each of `ids` that has children, in this window. */
export function foldParents(ids: Iterable<string>): void {
  const parents: string[] = [];
  for (const id of ids) if (mirror.hasChildren(id)) parents.push(id);
  if (parents.length > 0) useWindowState.getState().collapseAll(parents);
}

type FoldAnswer = { action: "nothing" } | { action: "resync"; rev: number } | { action: "fold"; rev: number };

let asking = false;
let askAgain = false;

/** Ask the store about the join fold, and do what it says. Only once this window's mirror
 * has loaded — asking before would fold nothing and spend the mark. One question at a time;
 * one asked meanwhile is asked again after. */
export async function takeJoinFold(): Promise<void> {
  if (!mirror.isLoaded()) return;
  if (asking) {
    askAgain = true;
    return;
  }
  asking = true;
  try {
    // A resync can find the store moved on again; a couple of rounds is plenty.
    for (let round = 0; round < 3; round++) {
      let a: FoldAnswer;
      try {
        a = await invoke<FoldAnswer>("take_join_fold", {
          ask: { firstRev: mirror.firstRev(), rev: mirror.rev(), foldedRev },
        });
      } catch {
        return;
      }
      if (a.action === "fold") {
        foldParents(mirror.ids());
        noteFolded(a.rev);
        return;
      }
      if (a.action !== "resync") return;
      try {
        await mirror.resync();
      } catch {
        return;
      }
    }
  } finally {
    asking = false;
    if (askAgain) {
      askAgain = false;
      void takeJoinFold();
    }
  }
}

// A full reload — the first load, or a rev-gap resync — may be how a window that missed the
// bootstrap delta catches up with the joined outline.
mirror.onReloaded(() => void takeJoinFold());

// Module-level state must never be split across HMR generations — decline hot updates.
if (import.meta.hot) {
  import.meta.hot.accept(() => import.meta.hot?.invalidate());
}
