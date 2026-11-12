import { invoke } from "@tauri-apps/api/core";
import { mirror } from "./mirror";
import { useWindowState } from "./windowState";

/** The joined outline arrives FOLDED (design D8.15): a Join adopts the hub's whole outline
 * at once — on Ryan's iPad, everything the Mac holds — and opening it fully expanded would
 * bury the roots under every descendant. Every node that has children is collapsed in this
 * window, so only the roots show (Q8-1); it applies to a desktop Join too (Q8-7).
 *
 * Two paths, one result:
 * - FAST: `collapseAnim.ts`'s structure seam folds the bootstrap delta itself (origin
 *   `sync-bootstrap`) BEFORE it is published, so no frame is painted expanded;
 * - DURABLE: the store marks the fold in the bootstrap's own transaction (`joinFold`), and
 *   a window takes the mark when it loads and on every `sync://config` — which covers a
 *   window that never saw the delta (a rev-gap reload, a webview suspended through it, a
 *   kill right after the commit). */

/** Collapse each of `ids` that has children, in this window. */
export function foldParents(ids: Iterable<string>): void {
  const parents: string[] = [];
  for (const id of ids) if (mirror.hasChildren(id)) parents.push(id);
  if (parents.length > 0) useWindowState.getState().collapseAll(parents);
}

/** Take the store's fold mark, and fold the whole outline if it was set. Only once this
 * window's mirror has loaded — taking the mark before would fold nothing and lose it. */
export async function takeJoinFold(): Promise<void> {
  if (!mirror.isLoaded()) return;
  let fold = false;
  try {
    fold = await invoke<boolean>("take_join_fold");
  } catch {
    return;
  }
  if (fold) foldParents(mirror.ids());
}

// Module-level state must never be split across HMR generations — decline hot updates.
if (import.meta.hot) {
  import.meta.hot.accept(() => import.meta.hot?.invalidate());
}
