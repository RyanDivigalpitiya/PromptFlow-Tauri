import { sortFocusMembers } from "../lib/focusOrder";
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
