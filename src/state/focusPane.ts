import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { create } from "zustand";
import { emitFocusPaneSync, type FocusPaneSync } from "../lib/api";
import { isNewer, nextStamp, type Stamp } from "../lib/paneSync";
import { mirror } from "./mirror";

/** The focus pane's DEVICE-LOCAL priority order over the highlighted (⌘⇧F) nodes —
 * the FocusOrderStore port — and which pinned rows have their stage bar hidden. The
 * highlighted SET lives on the nodes (shared store); the order and the hidden-stage set
 * are device-local, and ONE pane across every window: a reorder or a disc click in any
 * window broadcasts the whole state and every other window adopts it (see `share` and
 * `applyRemote`). Whether the pane is open, and its width, stay per window
 * (`windowState`). Reconcile appends newcomers to the BOTTOM in (updatedAt, id) order and
 * prunes anything no longer highlighted. */

const KEY = "pf.focusOrder";
/** The pinned rows whose stage bar is hidden — device-wide since every window shares the
 * pane. It used to be per window, inside `pf.win.<label>`. */
const STAGES_KEY = "pf.focusStagesHidden";
const self = getCurrentWebviewWindow().label;

function load(): string[] {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) return JSON.parse(raw);
  } catch {
    // fall through
  }
  return [];
}

/** The DEVICE's persisted order, read fresh — for the outline export. Every mutation
 * (move/adopt/reconcile, in any window) persists synchronously, so the key is never
 * behind any window's memory. A peer window's memory now follows a drag through the
 * broadcast, but that arrives asynchronously, so the key stays the safer read for a
 * disaster-recovery file. Falls back to this window's memory only when the key is
 * empty/unreadable. */
export function persistedFocusOrder(): string[] {
  const stored = load();
  return stored.length ? stored : useFocusPane.getState().order;
}

/** The rev the last adopted order was minted at (the import delta's rev) — see
 * reconcile. Session-only: by the next launch the snapshot covers the import. */
let adoptRev = 0;

function persist(order: string[]) {
  try {
    localStorage.setItem(KEY, JSON.stringify(order));
  } catch {
    // best-effort
  }
}

const idList = (v: unknown): string[] | null =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : null;

/** The shared hidden-stage set. The first time it is read, it does not exist yet: it
 * starts from what the main window had hidden when this was per window (else the device
 * seed a fresh window inherited), and is written at once so every window starts from the
 * same set. */
function loadStages(): Set<string> {
  try {
    const raw = localStorage.getItem(STAGES_KEY);
    if (raw !== null) return new Set(idList(JSON.parse(raw)) ?? []);
    let ids: string[] = [];
    for (const key of ["pf.win.main", "pf.lastWindowState"]) {
      const w = localStorage.getItem(key);
      const got = w ? idList(JSON.parse(w)?.focusStagesHidden) : null;
      if (got) {
        ids = got;
        break;
      }
    }
    localStorage.setItem(STAGES_KEY, JSON.stringify(ids));
    return new Set(ids);
  } catch {
    return new Set();
  }
}

function persistStages(ids: Set<string>) {
  try {
    localStorage.setItem(STAGES_KEY, JSON.stringify([...ids]));
  } catch {
    // best-effort
  }
}

/** The stamp of the last change this window made or applied — see `lib/paneSync.ts`. */
let last: Stamp | null = null;

/** Tell every other window what the pane now is. Only a USER change broadcasts (a drag,
 * a disc click): a reconcile is derived from the shared store, so every window computes
 * the same one on its own, and an import is broadcast by its own `focus-order-adopt`. */
function share(order: string[], stagesHidden: Set<string>) {
  last = nextStamp(last, Date.now(), self);
  void emitFocusPaneSync({ order, stagesHidden: [...stagesHidden], ...last }).catch(
    () => {},
  );
}

interface FocusPaneState {
  order: string[];
  /** Pinned nodes whose STAGE selector is hidden (the row's numbered disc toggles it).
   * Kept across an un-pin, so a re-pin looks the way it was left; pruned only on delete. */
  stagesHidden: Set<string>;
  reconcile(): void;
  move(from: number, to: number): void;
  adopt(order: string[], rev: number): void;
  toggleStages(id: string): void;
  /** Drop deleted nodes from the hidden-stage set (the mirror's delete hook). Every
   * window prunes the same ids from the same set, so nothing is broadcast. */
  purgeDeleted(ids: Set<string>): void;
  /** Another window's broadcast: adopt it when it is newer than what this window last
   * made or applied. */
  applyRemote(s: FocusPaneSync): void;
}

export const useFocusPane = create<FocusPaneState>((set, get) => ({
  order: load(),
  stagesHidden: loadStages(),

  reconcile() {
    const highlighted = mirror.highlightedIds();
    const hset = new Set(highlighted);
    // An id ABSENT from the mirror is pruned as dead only once the mirror has caught
    // up to the rev the adopted order was minted at. Before that, absence means "from
    // a delta this window hasn't processed yet" — an import's fresh ids arrive here
    // via the adopt broadcast, and a reconcile against a pre-import mirror (a stale
    // rev-gap snapshot resolving late, a window mid-spawn) must not prune and PERSIST
    // over the order the import just restored. Present-but-unhighlighted is pruned
    // regardless — that is a real un-⌘⇧F, not mirror lag.
    const keep = (id: string) =>
      hset.has(id) || (!mirror.get(id) && mirror.rev() < adoptRev);
    const kept = get().order.filter(keep);
    const keptSet = new Set(kept);
    const newcomers = highlighted
      .filter((id) => !keptSet.has(id))
      .sort((a, b) => {
        const ua = mirror.get(a)?.updatedAt ?? 0;
        const ub = mirror.get(b)?.updatedAt ?? 0;
        if (ua !== ub) return ua - ub;
        return a < b ? -1 : 1;
      });
    const order = [...kept, ...newcomers];
    if (
      order.length !== get().order.length ||
      order.some((id, i) => get().order[i] !== id)
    ) {
      set({ order });
      persist(order);
    }
  },

  move(from, to) {
    const order = [...get().order];
    if (from < 0 || from >= order.length) return;
    const [x] = order.splice(from, 1);
    order.splice(Math.max(0, Math.min(to, order.length)), 0, x);
    set({ order });
    persist(order);
    share(order, get().stagesHidden);
  },

  toggleStages(id) {
    const next = new Set(get().stagesHidden);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    set({ stagesHidden: next });
    persistStages(next);
    share(get().order, next);
  },

  purgeDeleted(ids) {
    const cur = get().stagesHidden;
    if (![...cur].some((id) => ids.has(id))) return;
    const next = new Set(cur);
    for (const id of ids) next.delete(id);
    set({ stagesHidden: next });
    persistStages(next);
  },

  applyRemote(s) {
    if (s.from === self) return; // Tauri delivers a broadcast to its sender too
    const stamp = { at: s.at, from: s.from };
    if (!isNewer(stamp, last)) return;
    last = stamp;
    const stagesHidden = new Set(s.stagesHidden);
    set({ order: [...s.order], stagesHidden });
    persist(s.order);
    persistStages(stagesHidden);
    // A pin this window has seen and the sender had not yet is appended here exactly as
    // the sender will append it when its own delta lands.
    get().reconcile();
  },

  /** Replace the order wholesale — an outline import carries the exporting device's
   * pane order mapped to the FRESH ids, and every window adopts it (see doImport).
   * `rev` is the import delta's rev: until this window's mirror reaches it, reconcile
   * treats the adopted ids as not-yet-known rather than dead (see the keep rule).
   * The immediate reconcile is what appends highlighted-but-UNRANKED nodes (an
   * archive written by Clear Completed carries flags but no ranks) — without it they
   * stay off the pane until the next structural change, since a bare adopt bumps no
   * structure version. */
  adopt(order, rev) {
    adoptRev = Math.max(adoptRev, rev);
    set({ order: [...order] });
    persist(order);
    get().reconcile();
  },
}));

if (import.meta.hot) {
  import.meta.hot.accept(() => import.meta.hot?.invalidate());
}
