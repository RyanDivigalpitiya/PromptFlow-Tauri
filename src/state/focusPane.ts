import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { create } from "zustand";
import { emitFocusPaneSync, type FocusPaneSync } from "../lib/api";
import { sortFocusMembers } from "../lib/focusOrder";
import { isNewer, nextStamp, type Stamp } from "../lib/paneSync";
import type { NodeRec } from "../lib/types";
import { mirror } from "./mirror";

/** The focus pane's members, in order. The order is NODE DATA now (`focusPosition`, kept
 * by the store and synced like the pin) — there is no per-device list to reconcile,
 * persist, adopt or broadcast any more, so every window derives the same order from the
 * same records. Reorders go through `api.moveFocus`. */
export function focusMembers(): string[] {
  const recs: NodeRec[] = [];
  for (const id of mirror.highlightedIds()) {
    const r = mirror.get(id);
    if (r) recs.push(r);
  }
  return sortFocusMembers(recs).map((r) => r.id);
}

/** The order this device kept in LocalStorage BEFORE the order became node data — read
 * once at launch and handed to the store's one-time `migrate_focus_order`. READ-ONLY on
 * purpose: the key is never written or removed again (a release bundle shares this
 * LocalStorage with the installed app, and an older build may still roll back to it).
 * Only canonical UUIDs pass, since the command takes Vec<Uuid> and one bad entry would
 * fail the whole call. An ABSENT key is `[]` (nothing to carry over — migrate). A key
 * that is present but unreadable is `null`: do NOT migrate this launch, because the
 * migration runs once and would record itself done with the device's real order lost. */
export function readLegacyFocusOrder(): string[] | null {
  let raw: string | null;
  try {
    raw = localStorage.getItem("pf.focusOrder");
  } catch {
    return null;
  }
  if (raw === null) return [];
  try {
    const v: unknown = JSON.parse(raw);
    if (!Array.isArray(v)) return null;
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    return v.filter((x): x is string => typeof x === "string" && uuid.test(x));
  } catch {
    return null;
  }
}

// ---- Which pinned rows hide their stage bar: ONE set for every window ----------------
//
// Ryan's 2026-11-20 hotfix (`hotfix/shared-focus-pane`, merged here): every window shows
// ONE focus pane. On this branch the order already is (it is node data); the hotfix's
// other half is this set, which used to be per window inside `pf.win.<label>`. It is
// device-local view state, not a fact about the node, so it is NOT on the node beside
// `stage`, and it is not synced to other devices. A disc click broadcasts the whole set
// with a stamp, and every other window adopts it only when the stamp is newer than the
// last change it made or applied (`lib/paneSync.ts`). Whether the pane is open, and its
// width, stay per window (`windowState`).

/** The device-wide key (the hotfix's; the installed app writes the same one). */
const STAGES_KEY = "pf.focusStagesHidden";
const self = getCurrentWebviewWindow().label;

const idList = (v: unknown): string[] | null =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : null;

/** The shared set. The first time it is read it may not exist yet: it then starts from
 * what the main window had hidden when this was per window (else the device seed a fresh
 * window inherited), and is written at once so every window starts from the same set. */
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

interface FocusStagesState {
  /** Pinned nodes whose STAGE selector is hidden (the row's numbered disc toggles it).
   * Kept across an un-pin, so a re-pin looks the way it was left; pruned only on delete. */
  stagesHidden: Set<string>;
  toggleStages(id: string): void;
  /** Drop deleted nodes (the mirror's delete hook). Every window prunes the same ids
   * from the same set, so nothing is broadcast. */
  purgeDeleted(ids: Set<string>): void;
  /** Another window's broadcast: adopted when newer than what this window last made or
   * applied. */
  applyRemote(s: FocusPaneSync): void;
}

export const useFocusPane = create<FocusStagesState>((set, get) => ({
  stagesHidden: loadStages(),

  toggleStages(id) {
    const next = new Set(get().stagesHidden);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    set({ stagesHidden: next });
    persistStages(next);
    last = nextStamp(last, Date.now(), self);
    void emitFocusPaneSync({ stagesHidden: [...next], ...last }).catch(() => {});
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
    set({ stagesHidden });
    persistStages(stagesHidden);
  },
}));

if (import.meta.hot) {
  import.meta.hot.accept(() => import.meta.hot?.invalidate());
}
