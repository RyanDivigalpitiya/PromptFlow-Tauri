/** The focus pane is ONE pane across every window: its order and which rows show their
 * stage bar. A window that changes either broadcasts the whole state with a stamp, and a
 * window applies a broadcast only when its stamp is newer than the last change it made or
 * applied itself. Comparing stamps — rather than applying whatever arrives last — is what
 * makes two near-simultaneous changes in two windows settle on the SAME winner in every
 * window: each would otherwise end up showing the other's change. */
export interface Stamp {
  /** Wall-clock ms, bumped past the previous stamp so one window's changes never tie. */
  at: number;
  /** The window that made the change — the tie-break between windows. */
  from: string;
}

/** Whether `a` should replace `b` (no previous stamp: always). */
export function isNewer(a: Stamp, b: Stamp | null): boolean {
  if (!b) return true;
  if (a.at !== b.at) return a.at > b.at;
  return a.from > b.from;
}

/** The stamp for a change this window is about to make. */
export function nextStamp(last: Stamp | null, now: number, from: string): Stamp {
  return { at: Math.max(now, (last?.at ?? 0) + 1), from };
}
