/** The spike harness's event log: buffered in memory and flushed in batches to
 * `spike.jsonl` beside the store (the `spike_log` command), so recording never costs an
 * invoke per keystroke. Nothing is written until `enableLog()` — the harness records
 * from the first event, but only a store whose `spike` setting is on keeps a log.
 *
 * Phase 1 of the mobile plan (the iPad spike). Dev instrumentation: it is not part of
 * the shipping app's behaviour and comes out once the spike's verdict is in. */

import { invoke } from "@tauri-apps/api/core";

let enabled = false;
let pending: string[] = [];
let timer: ReturnType<typeof setTimeout> | null = null;

/** Session id, so one log file can hold several launches and still be read apart. */
export const SESSION = `${Math.round(performance.timeOrigin)}`;

export function enableLog() {
  enabled = true;
  schedule();
}

export function disableLog() {
  enabled = false;
  pending = [];
}

/** A record's clock: ms since the page's time origin, to a tenth, comparable to every
 * `event.timeStamp` the recorder sees. */
export function stamp(): number {
  return Math.round(performance.now() * 10) / 10;
}

/** Append one event, stamped `t` (`stamp()`). A payload's own `t` is written in its place — Gate
 * 4's and gate 5's records carry the stamp they were built with (`gate4Record`, `gate5Record`). */
export function spikeLog(type: string, data: Record<string, unknown> = {}) {
  pending.push(JSON.stringify({ s: SESSION, t: stamp(), type, ...data }));
  if (pending.length > 4000) pending.splice(0, pending.length - 4000);
  schedule();
}

function schedule() {
  if (!enabled || timer || pending.length === 0) return;
  timer = setTimeout(flush, 500);
}

export function flush(): Promise<void> {
  timer = null;
  if (!enabled || pending.length === 0) return Promise.resolve();
  const lines = pending;
  pending = [];
  return invoke("spike_log", { lines }).then(
    () => {},
    () => {},
  );
}

// Module-level state must never be split across HMR generations — decline hot updates.
if (import.meta.hot) {
  import.meta.hot.accept(() => import.meta.hot?.invalidate());
}
