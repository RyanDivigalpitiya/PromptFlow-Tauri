import { create } from "zustand";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { takeJoinFold } from "./joinFold";
import { caps } from "../lib/platform";

/** Sync status, mirrored from the Rust sync thread.
 *
 * Read-only state: the thread is the source of truth and pushes every change as a
 * `sync://status` event to EVERY window, exactly as the store's deltas do. Nothing here
 * ever decides anything — a window that computed its own idea of "synced" would disagree
 * with its peers the moment one of them was in the middle of a cycle. */

export interface SyncStatus {
  configured: boolean;
  syncing: boolean;
  lastSyncedAt: number | null;
  error: string | null;
  /** Consecutive failures. One is a dropped request; several is a problem. */
  failures: number;
  /** Nodes and templates queued for the hub. */
  pending: number;
  /** Deletes held back by the hub's mass-delete tripwire, awaiting an explicit
   * confirmation. Never resolved automatically — that is the whole point of it. */
  blockedDeletes: number | null;
  /** What the HUB said the held push would kill (cascades included) and the threshold it
   * crossed — the hold's real consequence (D8.17). Null from an older hub or no hold. */
  holdKills: number | null;
  holdThreshold: number | null;
  /** Not a failure, but worth knowing: a template the hub refused (it stays queued), or a
   * hub too old to take templates at all. */
  notice: string | null;
  /** The hub is not the one this device seeded or joined (NeedsAttention): why, and the
   * way out. */
  attention: string | null;
  /** Entries in the conflicts list — text a sync merge replaced, kept on this device. */
  conflicts: number;
  /** Moves whenever the list may have changed (a capture, a dismiss in ANY window): what a
   * window re-reads the list on, since a dismiss plus a capture leaves the count as it was. */
  conflictsRev: number;
  /** Live updates (Phase 14, `sync::LiveShown`): what the waiter is doing — `on` (waiting
   * beside the poll), `unavailable` (the hub offers no live updates), `paused` (backing off
   * after trouble) — or null while unknown or switched off. Settings ▸ Sync's dim line
   * (`lib/liveLine.ts`) is its ONLY reader: the indicator and the popover ignore it, so live
   * trouble is never shown as sync trouble (D14.14). Absent from an older backend. */
  live?: LiveShown | null;
}

export type LiveShown = "on" | "unavailable" | "paused";

/** One entry of the conflicts list (`persist::Conflict`). A template's entry carries its
 * name as `lostText` and its body as `lostNote`. */
export interface Conflict {
  id: number;
  record: "node" | "template";
  recordId: string;
  cause: "replaced" | "deleted" | "overwritten";
  lostText: string;
  lostNote: string;
  lostAt: number;
  wonText: string | null;
  wonAt: number | null;
  capturedAt: number;
}

/** Where this device stands with the hub — `store::SyncPhase`, decided by the store. */
export type SyncPhase =
  | "unconfigured"
  | "seedPending"
  | "seeded"
  | "joinPending"
  | "joined"
  | "needsAttention";

export interface SyncConfig {
  url: string;
  accessClientId: string;
  enabled: boolean;
  /** Whether each secret is present in this app's keychain items. The VALUES never cross
   * into the webview — a renderer has no business holding them, and the panel only needs
   * to know whether to say "set". */
  hasBearer: boolean;
  hasAccessSecret: boolean;
  deviceId: string;
  mode: "seed" | "join" | null;
  phase: SyncPhase;
  /** NeedsAttention's reason and way out. */
  attention: string | null;
  /** Only the Mac seeds. */
  canSeed: boolean;
  /** The iPad and iPhone pair by pasting a code (Phase 8.2) — no credential fields. */
  canPair: boolean;
  /** Only the Mac hands codes out ("Copy pairing code"). */
  canCopyPairing: boolean;
  /** Settings ▸ Sync ▸ Live updates (Phase 14): this device's switch (the store's
   * `liveUpdates` setting, absent = on). Device-local, never synced. */
  live: boolean;
}

/** What a pasted pairing code did (`commands::PairOut`). */
export type PairOut =
  | { outcome: "paired"; hubNodes: number; hubTemplates: number; backup: string | null }
  | { outcome: "refreshed" }
  | { outcome: "confirm"; preview: JoinPreview; pasteMark: number | null };

/** What "Copy pairing code" answers — never the code, which went onto the pasteboard from
 * Rust (`commands::CopyOut`). */
export interface CopyOut {
  clearsInSecs: number;
  hubNodes: number;
}

/** What a Join's confirmation states. */
export interface JoinPreview {
  hubNodes: number;
  hubTemplates: number;
  localNodes: number;
  localTemplates: number;
}

export type SyncAction = "seed" | "join" | "leave";

interface SyncState {
  status: SyncStatus;
  config: SyncConfig | null;
  /** The phase alone — all a window needs at launch (the joining banner), read through
   * `sync_phase`, which touches no keychain. The full config is loaded only by the
   * Settings panel. */
  phase: SyncPhase | null;
  /** Bumped by every `sync://config` (a Seed, Join, Leave or switch in ANY window, or the
   * loop stopping on a hub it does not know). The Settings panel re-reads on it and drops
   * whatever it held for the old configuration: an open confirmation, unsaved fields. */
  configEpoch: number;
  loadConfig(): Promise<void>;
  loadPhase(): Promise<void>;
  save(patch: {
    url: string;
    accessClientId: string;
    bearer?: string;
    accessClientSecret?: string;
    enabled: boolean;
  }): Promise<void>;
  /** Seed, Join or Leave, compare-and-set on the phase this window SHOWS (its loaded
   * config). A change another window made is announced by `sync://config`, which re-reads
   * the panel and closes any open confirmation, so no stale confirmation can be acted on;
   * one not yet announced is refused by the store ("changed in another window"). */
  configure(action: SyncAction): Promise<{ backup: string | null }>;
  joinPreview(): Promise<JoinPreview>;
  syncNow(): void;
  confirmMassDelete(): void;
  /** Paste a pairing code, compare-and-set on `expected` (the phase the caller shows).
   * `fromPaste`: it came from a paste event, so the system pasteboard may be cleared of it
   * once paired — only if nothing was copied since the PASTE: a confirmation hands back the
   * `pasteMark` its ask answered (the count read when the code was pasted), and the backend
   * never re-reads it. The code is never kept here. */
  pair(
    code: string,
    confirmed: boolean,
    fromPaste: boolean,
    expected: SyncPhase,
    pasteMark?: number | null,
  ): Promise<PairOut>;
  /** The Mac: put a pairing code on the pasteboard (from Rust). */
  copyPairingCode(): Promise<CopyOut>;
  /** Live updates on or off for THIS device (Phase 14, D14.13): `sync_set_live`, its own
   * command — never `sync_set_config`, and never a `configEpoch` bump, so an open panel keeps
   * its unsaved server fields. Patches `config.live` with the switch as stored; every window
   * learns it from `sync://live`. */
  setLive(on: boolean): Promise<boolean>;
  /** Set by a pairing that joined: the hub's outline size, for the joining screen. */
  joining: { hubNodes: number } | null;
  /** The conflicts list, newest first. */
  loadConflicts(): Promise<Conflict[]>;
  /** Each publishes the new count to every window (`sync://status`). */
  dismissConflict(id: number): Promise<boolean>;
  /** "Dismiss all" of what the panel showed: every entry up to `upTo`, the newest id it
   * rendered. One kept after the panel last read the list (a larger id) stays. */
  dismissAllConflicts(upTo: number): Promise<number>;
}

const idle: SyncStatus = {
  configured: false,
  syncing: false,
  lastSyncedAt: null,
  error: null,
  failures: 0,
  pending: 0,
  blockedDeletes: null,
  holdKills: null,
  holdThreshold: null,
  notice: null,
  attention: null,
  conflicts: 0,
  conflictsRev: 0,
};

export const useSync = create<SyncState>((set, get) => ({
  status: idle,
  config: null,
  phase: null,
  configEpoch: 0,
  joining: null,

  async loadConfig() {
    const [config, status] = await Promise.all([
      invoke<SyncConfig>("sync_get_config"),
      invoke<SyncStatus>("sync_status"),
    ]);
    set({ config, status, phase: config.phase });
  },

  async loadPhase() {
    set({ phase: await invoke<SyncPhase>("sync_phase") });
  },

  async save(patch) {
    await invoke("sync_set_config", {
      url: patch.url,
      accessClientId: patch.accessClientId,
      // An omitted secret means "leave the Keychain alone", so the panel can show a
      // blank field without wiping a working credential every time it is saved.
      bearer: patch.bearer || null,
      accessClientSecret: patch.accessClientSecret || null,
      enabled: patch.enabled,
    });
    const config = await invoke<SyncConfig>("sync_get_config");
    set({ config, phase: config.phase });
  },

  async configure(action) {
    const expected = get().config?.phase ?? "unconfigured";
    try {
      return await invoke<{ backup: string | null }>("sync_configure", { action, expected });
    } finally {
      // Whatever happened — done, refused, or "changed in another window" — show the
      // phase as it now is.
      await get().loadConfig();
    }
  },

  joinPreview() {
    return invoke<JoinPreview>("sync_join_preview");
  },

  syncNow() {
    void invoke("sync_now");
  },

  confirmMassDelete() {
    void invoke("sync_confirm_mass_delete");
  },

  async pair(code, confirmed, fromPaste, expected, pasteMark = null) {
    const out = await invoke<PairOut>("sync_pair", { code, expected, confirmed, fromPaste, pasteMark });
    if (out.outcome === "paired") set({ joining: { hubNodes: out.hubNodes } });
    return out;
  },

  copyPairingCode() {
    return invoke<CopyOut>("sync_copy_pairing_code");
  },

  async setLive(on) {
    const stored = await invoke<boolean>("sync_set_live", { on });
    patchLive(stored);
    return stored;
  },

  loadConflicts() {
    return invoke<Conflict[]>("sync_conflicts");
  },

  dismissConflict(id) {
    return invoke<boolean>("sync_dismiss_conflict", { id });
  },

  dismissAllConflicts(upTo) {
    return invoke<number>("sync_dismiss_conflicts", { upTo });
  },
}));

void listen<SyncStatus>("sync://status", (e) => {
  useSync.setState({ status: e.payload });
});

// Any configuration change in ANY window (or the loop stopping on a hub it does not
// know): re-read the phase here, and bump the epoch the Settings panel re-reads on, so
// this window never offers an action that no longer applies.
void listen("sync://config", () => {
  useSync.setState((s) => ({ configEpoch: s.configEpoch + 1 }));
  void useSync.getState().loadPhase().catch(() => {});
  // A Join's outline may have landed while this window was not looking (D8.15).
  void takeJoinFold();
});

/** The switch as stored, into this window's loaded config (if it has one — a window that never
 * opened Settings reads it with the rest when it does). */
function patchLive(live: boolean) {
  useSync.setState((s) => (s.config && s.config.live !== live ? { config: { ...s.config, live } } : {}));
}

// The live switch, flipped in ANY window (Phase 14): patch `config.live` here and nothing else.
// Not `sync://config` — its epoch bump would drop an open panel's unsaved server fields.
void listen<boolean>("sync://live", (e) => patchLive(e.payload));

// Read once at launch: the outline shows a joining state while the phase is joinPending.
// The phase only — no keychain at window launch.
void useSync
  .getState()
  .loadPhase()
  .catch(() => {});

// On mobile the TopBar's sync indicator is always there (D8.16), so it needs the status from
// the first frame — primed by the store at launch, no keychain (D8.18). The Mac reads it
// only from events and from Settings, exactly as before.
if (caps.syncPopover) {
  void invoke<SyncStatus>("sync_status")
    .then((status) => useSync.setState({ status }))
    .catch(() => {});
}

/** "3 minutes ago" — deliberately coarse. The exact second is never the question; "is it
 * keeping up" is, and a relative phrase answers that at a glance. */
export function agoLabel(ms: number | null): string {
  if (ms == null) return "never";
  const secs = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (secs < 45) return "just now";
  const mins = Math.round(secs / 60);
  if (mins < 60) return `${mins} minute${mins === 1 ? "" : "s"} ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours} hour${hours === 1 ? "" : "s"} ago`;
  const days = Math.round(hours / 24);
  return `${days} day${days === 1 ? "" : "s"} ago`;
}

if (import.meta.hot) {
  import.meta.hot.accept(() => import.meta.hot?.invalidate());
}
