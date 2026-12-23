import { compareSiblings, type Delta, type NodeRec, type Snapshot } from "../lib/types";
import { api, onDelta } from "../lib/api";

/**
 * The window's mirror of the Rust store, built for MANY nodes and cheap updates:
 *
 * - Data lives in module-level mutable maps (no per-delta cloning of thousands of
 *   records — a text keystroke touches exactly one entry).
 * - React subscribes at two grains via `useSyncExternalStore`:
 *     • per-node listeners — a row re-renders only when ITS node record changes;
 *     • a structure listener — the flattened row list recomputes only when the tree
 *       shape (parent/position/insert/delete/isCompleted/hasChildren) changes, or what
 *       the focus pane or the Project Tracker derive from it (isHighlighted, focusPosition,
 *       trackerRole, a node becoming or ceasing to be a divider).
 * - Every delta carries `rev`; a gap (missed event) triggers a full snapshot reload,
 *   so a window can never silently drift from the store.
 */

export type ParentKey = string | null;

const nodes = new Map<string, NodeRec>();
/** Sibling id lists sorted by (position, id) — `compareSiblings`, the twin of the store's
 * `sibling_order`. */
const children = new Map<ParentKey, string[]>();
let rev = 0;
let loaded = false;
/** The rev of the first snapshot this window loaded — what the join fold asks with (a
 * window that existed before a Join folds the joined outline once, D8.15). */
let firstRev: number | null = null;
/** Called after every full reload (the first load, a rev-gap resync): what a window that
 * missed a delta does about it once it has caught up (`joinFold.ts`). */
const reloadedHooks: (() => void)[] = [];

let structureVersion = 0;
const structureListeners = new Set<() => void>();
const nodeListeners = new Map<string, Set<() => void>>();
const nodeVersions = new Map<string, number>();
let deletedHooks: ((ids: Set<string>, prior: ReadonlyMap<string, string>) => void)[] = [];
let insertedHooks: ((ids: readonly string[], origin: string) => void)[] = [];

let undoState = { canUndo: false, canRedo: false };
let undoVersion = 0;
const undoListeners = new Set<() => void>();

function sortSiblings(list: string[]) {
  list.sort((a, b) => compareSiblings(nodes.get(a)!, nodes.get(b)!));
}

function insertSorted(parent: ParentKey, id: string) {
  let list = children.get(parent);
  if (!list) {
    list = [];
    children.set(parent, list);
  }
  list.push(id);
  sortSiblings(list);
}

function removeFromParent(parent: ParentKey, id: string) {
  const list = children.get(parent);
  if (list) {
    const i = list.indexOf(id);
    if (i >= 0) list.splice(i, 1);
  }
}

function bumpNode(id: string) {
  nodeVersions.set(id, (nodeVersions.get(id) ?? 0) + 1);
  nodeListeners.get(id)?.forEach((cb) => cb());
}

function rebuildAll(recs: NodeRec[]) {
  nodes.clear();
  children.clear();
  for (const r of recs) nodes.set(r.id, r);
  for (const r of recs) {
    let list = children.get(r.parent);
    if (!list) {
      list = [];
      children.set(r.parent, list);
    }
    list.push(r.id);
  }
  for (const list of children.values()) sortSiblings(list);
}

function notifyStructure() {
  structureVersion++;
  structureListeners.forEach((cb) => cb());
}

function setUndoState(canUndo: boolean, canRedo: boolean) {
  if (undoState.canUndo === canUndo && undoState.canRedo === canRedo) return;
  undoState = { canUndo, canRedo };
  undoVersion++;
  undoListeners.forEach((cb) => cb());
}

/** What a structural delta did to the row set, classified in ONE pass over the ops so
 * the animation layer can dispatch without re-deriving any of it. */
export interface StructureChange {
  /** The mutating window's label, or "undo"/"redo"/"auto-archive". */
  origin: string;
  /** Op count — the cheap bulk guard (import, seed_demo, Clear Completed). */
  opCount: number;
  /** Upserts with no previous record. */
  inserted: string[];
  /** Delete ops. `delete_subtree` lists every descendant, so this is the whole set. */
  deleted: ReadonlySet<string>;
  /** Parent changed ⇒ depth changed. The tab glide's input. */
  reparented: string[];
  /** Position changed but parent did NOT (⌥↑/↓, a same-level drag) — vertical only. */
  moved: string[];
  /** isCompleted flipped — a visibility change under hide-completed, a restyle otherwise. */
  completionFlips: string[];
  /** `kind` changed (⌘1/⌘2/⌘3/⌘4, the ⋯ menu, ⌘Z, a remote window). Moves no row in the
   * FLATTEN — which is why it is NOT `structural`, except a flip into or out of a divider,
   * which the Project Tracker reads (see `applyDelta`) — but it changes the row's own HEIGHT
   * (a prompt panel is taller than a text line, a divider shorter), so everything below
   * it has to slide rather than jump. The animation layer's only notice of it. */
  kindFlips: string[];
}

/** Wrapper around a delta's structural notification, installed by the animation layer so
 * a row change can be split into the multi-commit sequence a CSS transition needs. (A
 * transition takes its property and duration from the AFTER-change style; what it needs
 * is its FROM value resolved as a SEPARATE style change, on an element that was already
 * mounted at its old position — see collapseAnim.ts.) The wrapper MUST call `publish`
 * exactly once, synchronously; the default just does.
 *
 * Called for EVERY structural delta — insert, delete, reparent, reorder, completion flip
 * — so the wrapper must CLASSIFY before it tears anything down: a ⌘⇧F highlight flip is
 * structural (the breadcrumb walk is global) but moves no row, and an unconditional
 * endAnimNow() at the top would rip a live drawer out on every highlight toggle.
 * `load()`/`reload()` deliberately bypass this seam: a full snapshot (first launch,
 * rev-gap resync) must NEVER animate. Exactly one owner — this OVERWRITES, there is no
 * registry, and a second installer would silently steal the animation. */
type StructureCommit = (c: StructureChange, publish: () => void) => void;
let structureCommit: StructureCommit = (_c, publish) => publish();
export function setStructureCommit(fn: StructureCommit) {
  structureCommit = fn;
}

function applyDelta(delta: Delta) {
  if (!loaded) return;
  if (delta.rev <= rev) return; // stale echo (e.g. snapshot already covered it)
  if (delta.rev !== rev + 1) {
    // Missed a delta — resync from a full snapshot. A rejection here just means the
    // resync will be retried on the next gap delta (the gap persists), so swallow it
    // rather than surfacing an unhandled rejection.
    void reload().catch(() => {});
    return;
  }
  rev = delta.rev;
  let structural = false;
  const touched: string[] = [];
  const deleted = new Set<string>();
  const reparented: string[] = [];
  const inserted: string[] = [];
  const moved: string[] = [];
  const completionFlips: string[] = [];
  const kindFlips: string[] = [];
  /** Records whose map entries are dropped in publish(), not here — see the note there. */
  const pendingDeletes: string[] = [];
  /** The texts this delta replaced, for the deleted-ids hooks (where a caret lost to a delete goes:
   * an undone split's row, at the join). */
  const prior = new Map<string, string>();
  for (const op of delta.ops) {
    if (op.type === "upsert") {
      const rec = op.node;
      const old = nodes.get(rec.id);
      if (old && old.text !== rec.text) prior.set(rec.id, old.text);
      nodes.set(rec.id, rec);
      if (!old) {
        insertSorted(rec.parent, rec.id);
        structural = true;
        inserted.push(rec.id);
        // The parent's row shows a chevron/ring the moment it gains a first child.
        if (rec.parent) touched.push(rec.parent);
      } else if (old.parent !== rec.parent || old.position !== rec.position) {
        removeFromParent(old.parent, rec.id);
        insertSorted(rec.parent, rec.id);
        structural = true;
        if (old.parent) touched.push(old.parent);
        if (rec.parent) touched.push(rec.parent);
        // A changed PARENT changes the row's depth, so it must glide into its new
        // indent rather than snap. A changed position alone (⌥↑/↓, a same-level drag)
        // moves it only vertically, which the reflow transition already covers.
        if (old.parent !== rec.parent) reparented.push(rec.id);
        else moved.push(rec.id);
      }
      if (old && old.isCompleted !== rec.isCompleted) {
        // Visibility under hide-completed + parent progress rings both change.
        structural = true;
        completionFlips.push(rec.id);
        if (rec.parent) touched.push(rec.parent);
      }
      // Deliberately NOT `structural`: the flatten is byte-identical across a kind change,
      // so a structure notify would recompute it for nothing. It still has to reach the
      // seam, which is why the dispatch below tests this list separately. (A flip into or
      // out of a divider IS structural, for the tracker — below; the seam classifies by
      // these lists, never by `structural`, so its kind reflow runs all the same.)
      if (old && old.kind !== rec.kind) kindFlips.push(rec.id);
      if (old && old.isHighlighted !== rec.isHighlighted) {
        // The highlight-ancestor breadcrumb is computed over the whole forest.
        structural = true;
      }
      // The focus pane's order is node data: a reorder from another window or device
      // changes no flatten, but the pane sorts its members on the structure version, so
      // without this a remote reorder would never repaint it.
      if (old && old.focusPosition !== rec.focusPosition) structural = true;
      // The Project Tracker's inputs beyond the shape (`lib/tracker.ts`, the twin of the
      // store's `tracker_inputs_differ`): a node's role flag, and whether it is a divider (a
      // stage's divider is no phase, so a ⌘4 there renumbers its siblings). Neither moves a
      // row, but the tracker — the chips, the pane — re-derives on the structure version,
      // so a flag set or a ⌘4 in another window or on another device must bump it. Absent
      // and null are the same "no role": the qa stub's records carry no key.
      if (old && (old.trackerRole ?? null) !== (rec.trackerRole ?? null)) structural = true;
      if (old && (old.kind === "line") !== (rec.kind === "line")) structural = true;
      touched.push(rec.id);
    } else {
      const old = nodes.get(op.id);
      if (old) {
        // The sibling-list removal is EAGER, so a flatten taken at the seam is already
        // the exact post-delta one (a parent's derived "add:" row drops with its last
        // child, which an id filter over the old flatten could not reproduce). The
        // RECORD and its version survive until publish() — see the note there.
        removeFromParent(old.parent, op.id);
        pendingDeletes.push(op.id);
        if (old.parent) touched.push(old.parent);
      }
      deleted.add(op.id);
      structural = true;
    }
  }
  // EVERY structural delta is routed through the seam so the animation layer can wrap
  // the notification in its commit sequence; it classifies and declines cheaply.
  // `load()`/`reload()` deliberately bypass it: a full snapshot (first load, rev-gap
  // resync) must never animate.
  const publish = () => {
    // Drained HERE, not in the op loop: the animation layer's seam runs BEFORE publish,
    // and its first commit re-renders every mounted row. With the record already gone
    // NodeRow renders null, and nodeVersions.delete changes that row's
    // useSyncExternalStore snapshot, forcing the re-render past `memo` — so the leaving
    // rows would blank out, change height, and drive the virtualizer's ResizeObserver to
    // reposition the whole list WHILE `.rows-animating` is on. Deferring keeps them
    // rendering their (already-detached) records through commit 1, which is exactly what
    // a leave animation needs them to do.
    for (const id of pendingDeletes) {
      nodes.delete(id);
      nodeVersions.delete(id);
    }
    for (const id of touched) if (nodes.has(id)) bumpNode(id);
    if (deleted.size > 0) deletedHooks.forEach((h) => h(deleted, prior));
    if (inserted.length > 0) insertedHooks.forEach((h) => h(inserted, delta.origin));
    if (structural) notifyStructure();
  };
  // A kind change is not structural but still reaches the seam — it resizes a row.
  if (structural || kindFlips.length > 0) {
    structureCommit(
      {
        origin: delta.origin,
        opCount: delta.ops.length,
        inserted,
        deleted,
        reparented,
        moved,
        completionFlips,
        kindFlips,
      },
      publish,
    );
  } else publish();
  setUndoState(delta.canUndo, delta.canRedo);
}

async function load(snapshot: Snapshot) {
  rebuildAll(snapshot.nodes);
  rev = snapshot.rev;
  if (firstRev === null) firstRev = snapshot.rev;
  loaded = true;
  for (const id of nodes.keys()) bumpNode(id);
  notifyStructure();
  setUndoState(snapshot.canUndo, snapshot.canRedo);
}

let reloading = false;
/** A resync was requested while one was already in flight. The snapshot in flight may
 * have been read from the store BEFORE that newer delta committed, so it can't be
 * assumed to cover it — run ONE more reload after the current one rather than dropping
 * the request, or the mirror could settle a rev below the store and stay there (the
 * documented "a window can never silently drift" invariant). */
let reloadQueued = false;
async function reload(): Promise<void> {
  if (reloading) {
    reloadQueued = true;
    return;
  }
  reloading = true;
  try {
    do {
      reloadQueued = false;
      await load(await api.snapshot());
    } while (reloadQueued);
  } finally {
    reloading = false;
  }
  for (const h of reloadedHooks) h();
}

/** Start the mirror: initial snapshot + the delta subscription. Idempotent. */
let started: Promise<void> | null = null;
export function startMirror(): Promise<void> {
  if (!started) {
    started = (async () => {
      await onDelta(applyDelta);
      // The initial snapshot can fail transiently — e.g. a briefly-poisoned store mutex
      // from a background-thread panic. `started` is memoized, so a permanent reject
      // strands THIS window blank forever with no path back. Retry a few times first.
      for (let attempt = 0; ; attempt++) {
        try {
          await reload();
          return;
        } catch (e) {
          if (attempt >= 5) throw e;
          await new Promise((r) => setTimeout(r, 300 * (attempt + 1)));
        }
      }
    })();
  }
  return started;
}

// MARK: Reads (non-reactive)

export const mirror = {
  get(id: string): NodeRec | undefined {
    return nodes.get(id);
  },
  childrenOf(parent: ParentKey): readonly string[] {
    return children.get(parent) ?? [];
  },
  roots(): readonly string[] {
    return children.get(null) ?? [];
  },
  hasChildren(id: string): boolean {
    return (children.get(id)?.length ?? 0) > 0;
  },
  nodeCount(): number {
    return nodes.size;
  },
  /** Every node id (no order) — what the join fold walks. */
  ids(): string[] {
    return [...nodes.keys()];
  },
  isLoaded(): boolean {
    return loaded;
  },
  rev(): number {
    return rev;
  },
  /** The rev of the first snapshot this window loaded (0 before any). */
  firstRev(): number {
    return firstRev ?? 0;
  },
  /** Reload from a full snapshot now — what a window told it is behind does. */
  resync(): Promise<void> {
    return reload();
  },
  /** Run `fn` after every full reload of this window's mirror. */
  onReloaded(fn: () => void): void {
    reloadedHooks.push(fn);
  },
  structureVersion(): number {
    return structureVersion;
  },
  undoState(): { canUndo: boolean; canRedo: boolean } {
    return undoState;
  },
  /** Completed fraction of DIRECT children (drives parent progress glyphs). */
  completedChildFraction(id: string): number {
    const kids = children.get(id);
    if (!kids || kids.length === 0) return 0;
    let done = 0;
    for (const k of kids) if (nodes.get(k)?.isCompleted) done++;
    return done / kids.length;
  },
  /** Every highlighted (⌘⇧F) node id — the focus pane's membership scan. */
  highlightedIds(): string[] {
    const out: string[] = [];
    for (const [id, rec] of nodes) if (rec.isHighlighted) out.push(id);
    return out;
  },
  /** `id`'s whole subtree (self included), parents before children. Cycle-guarded. */
  descendants(id: string): string[] {
    const out: string[] = [];
    const stack = [id];
    const seen = new Set<string>();
    while (stack.length > 0) {
      const cur = stack.pop()!;
      if (seen.has(cur)) continue;
      seen.add(cur);
      out.push(cur);
      const kids = children.get(cur);
      if (kids) for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
    }
    return out;
  },
  /** Size of `id`'s subtree, self included. */
  descendantsCount(id: string): number {
    let n = 0;
    const stack = [id];
    const seen = new Set<string>();
    while (stack.length > 0) {
      const cur = stack.pop()!;
      if (seen.has(cur)) continue;
      seen.add(cur);
      n++;
      for (const k of children.get(cur) ?? []) stack.push(k);
    }
    return n;
  },
  /** Ancestor chain from topmost root down to `id`'s parent (excludes `id`). */
  ancestors(id: string): string[] {
    const chain: string[] = [];
    const seen = new Set([id]);
    let p = nodes.get(id)?.parent ?? null;
    while (p) {
      if (seen.has(p)) break;
      seen.add(p);
      chain.push(p);
      p = nodes.get(p)?.parent ?? null;
    }
    chain.reverse();
    return chain;
  },
  /** Register a hook fired with the set of ids removed by a delta (clear focus/nav), and the texts
   * the same delta replaced. */
  onDeleted(hook: (ids: Set<string>, prior: ReadonlyMap<string, string>) => void): () => void {
    deletedHooks.push(hook);
    return () => {
      deletedHooks = deletedHooks.filter((h) => h !== hook);
    };
  },
  /** Register a hook fired with the ids a delta inserted and the delta's origin (the window's label for a
   * command of its own), before the rows render: what it sets is in the commit that draws them. */
  onInserted(hook: (ids: readonly string[], origin: string) => void): () => void {
    insertedHooks.push(hook);
    return () => {
      insertedHooks = insertedHooks.filter((h) => h !== hook);
    };
  },
};

// MARK: React subscriptions (useSyncExternalStore-shaped)

export function subscribeStructure(cb: () => void): () => void {
  structureListeners.add(cb);
  return () => structureListeners.delete(cb);
}

export function subscribeNode(id: string): (cb: () => void) => () => void {
  return (cb: () => void) => {
    let set = nodeListeners.get(id);
    if (!set) {
      set = new Set();
      nodeListeners.set(id, set);
    }
    set.add(cb);
    return () => {
      set!.delete(cb);
      if (set!.size === 0) nodeListeners.delete(id);
    };
  };
}

export function nodeVersion(id: string): number {
  return nodeVersions.get(id) ?? 0;
}

export function subscribeUndo(cb: () => void): () => void {
  undoListeners.add(cb);
  return () => undoListeners.delete(cb);
}

export function undoVersionNow(): number {
  return undoVersion;
}

// Module-level state must never be split across HMR generations — a hot update that
// swapped this module would strand components on a fresh empty instance. Decline hot
// updates so edits here trigger a FULL reload instead.
if (import.meta.hot) {
  import.meta.hot.accept(() => import.meta.hot?.invalidate());
}
