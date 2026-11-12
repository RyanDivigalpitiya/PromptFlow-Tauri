import type { SyncPhase, SyncStatus } from "../state/sync";
import { count, plural } from "./counts";

/** What the mobile sync popover says (Phase 8.5, design D8.16–D8.17), decided purely. */
export interface PopoverModel {
  /** One line: where sync stands. */
  state: string;
  /** Plain facts under it: last synced, what is waiting to send. */
  facts: string[];
  error: string | null;
  notice: string | null;
  /** Entries in the conflicts list. */
  conflicts: number;
  /** The mass-delete hold's consequence, spelled out — or null. */
  hold: string | null;
  /** Whether Sync Now can do anything. */
  canSyncNow: boolean;
  /** Not paired yet: the popover offers pairing instead. */
  unpaired: boolean;
}

/** "3 minutes ago" at `now` — coarse on purpose; "is it keeping up" is the question. */
export function ago(ms: number, now: number): string {
  const secs = Math.max(0, Math.round((now - ms) / 1000));
  if (secs < 45) return "just now";
  const mins = Math.round(secs / 60);
  if (mins < 60) return `${mins} minute${mins === 1 ? "" : "s"} ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours} hour${hours === 1 ? "" : "s"} ago`;
  const days = Math.round(hours / 24);
  return `${days} day${days === 1 ? "" : "s"} ago`;
}

/** The hold's REAL consequence (D8.17; Q8-11: the Mac's Settings says the same). Two counts
 * meet here, and the larger is stated:
 * - `kills`, the HUB's — the live nodes the held push would take, cascades included (nodes
 *   another device added under a deleted one too). But the hub weighs ONE request, and a
 *   push carries at most 500 ops, so for a larger delete it is only the first push's share
 *   (deleting 800 completed leaves was held at 500);
 * - `blocked`, this device's WHOLE queue of node deletes, every node under a deleted one
 *   counted (each is queued).
 * Without `kills` (an older hub, whose `deletes` is not used — it adds the device's recent
 * kills) the queue is stated on its own. `threshold` is the hub's limit. The hub refuses
 * the whole push on a 428, so nothing else from this device reaches it until the user
 * decides; and one confirmation covers the device for ten minutes (attack-security m16),
 * which the text says. */
export function holdText(
  kills: number | null,
  threshold: number | null,
  blocked: number | null,
  mobile: boolean,
): string {
  const n = kills != null ? Math.max(kills, blocked ?? 0) : (blocked ?? 0);
  const counted = kills != null ? ", counting everything under them" : "";
  const limit = threshold != null ? ` — its limit is ${count(threshold)} —` : "";
  return (
    `You deleted ${plural(n, "node")} here${counted}. ` +
    `The hub holds back a delete this large${limit} until you confirm it, and until then nothing else from this device reaches it. ` +
    `Sending them removes them from the hub and from every other device${mobile ? ", the Mac included" : ""}; ` +
    `for the next 10 minutes, other large deletes from this device then go through without asking. ` +
    `⌘Z here brings them back instead, if it still can.`
  );
}

export function popoverModel(phase: SyncPhase | null, status: SyncStatus, now: number): PopoverModel {
  const configuredPhase = phase === "seeded" || phase === "joined" || phase === "joinPending";
  const held = (status.blockedDeletes ?? 0) > 0 || status.holdKills != null;
  let state: string;
  if (phase === "unconfigured" || phase === null) state = "Not paired";
  else if (phase === "needsAttention" || status.attention != null) state = "Stopped";
  else if (phase === "joinPending") state = "Joining — fetching the hub's outline";
  else if (phase === "seedPending") state = "Seeding the hub";
  else if (held) state = "Held — a large delete waits for you";
  else if (!status.configured) state = "Sync is off";
  // Failing (two in a row — one is a dropped request): the indicator is the red slashed
  // cloud, and the headline says the same, not "Synced · 5 minutes ago" over the error box.
  // Last synced stays below as a fact. A retry in flight does not change it.
  else if (status.failures >= 2) state = "Sync needs attention";
  else if (status.syncing) state = "Syncing…";
  else if (status.lastSyncedAt == null) state = "Not synced yet since the app opened";
  else state = `Synced · ${ago(status.lastSyncedAt, now)}`;

  const facts: string[] = [];
  if (configuredPhase && status.configured) {
    facts.push(
      status.lastSyncedAt == null
        ? "Last synced: not yet since the app opened"
        : `Last synced: ${ago(status.lastSyncedAt, now)}`,
    );
  }
  if (status.pending > 0) facts.push(`Waiting to send ${count(status.pending)}`);

  return {
    state,
    facts,
    error: status.error && status.attention == null ? status.error : (status.attention ?? null),
    notice: status.notice,
    conflicts: status.conflicts,
    hold: held ? holdText(status.holdKills, status.holdThreshold, status.blockedDeletes, true) : null,
    canSyncNow: configuredPhase && status.configured && !status.syncing,
    unpaired: phase === "unconfigured",
  };
}
