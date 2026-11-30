import { describe, expect, it } from "vitest";
import type { SyncStatus } from "../state/sync";
import { holdText, popoverModel } from "./syncPopover";

const NOW = 1_800_000_000_000;
const base: SyncStatus = {
  configured: true,
  syncing: false,
  lastSyncedAt: NOW - 5_000,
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

describe("popoverModel", () => {
  it("says where sync stands, in one line", () => {
    const st = (p: Parameters<typeof popoverModel>[0], s: Partial<SyncStatus> = {}) => popoverModel(p, { ...base, ...s }, NOW).state;
    expect(st("joined")).toBe("Synced · just now");
    expect(st("joined", { lastSyncedAt: NOW - 3 * 60_000 })).toBe("Synced · 3 minutes ago");
    expect(st("joined", { lastSyncedAt: null })).toBe("Not synced yet since the app opened");
    expect(st("joined", { syncing: true })).toBe("Syncing…");
    expect(st("joined", { configured: false })).toBe("Sync is off");
    expect(st("joinPending")).toBe("Joining — fetching the hub's outline");
    expect(st("needsAttention", { attention: "x" })).toBe("Stopped");
    expect(st("unconfigured", { configured: false })).toBe("Not paired");
    expect(st("joined", { blockedDeletes: 2, holdKills: 62 })).toBe("Held — a large delete waits for you");
  });

  it("agrees with the red indicator while sync is failing — never 'Synced' over the error", () => {
    const failing = { failures: 3, error: "the sync server is not answering", lastSyncedAt: NOW - 5 * 60_000 };
    const m = popoverModel("joined", { ...base, ...failing }, NOW);
    expect(m.state).toBe("Sync needs attention");
    expect(m.facts).toContain("Last synced: 5 minutes ago");
    expect(m.error).toBe("the sync server is not answering");
    expect(popoverModel("joined", { ...base, ...failing, syncing: true }, NOW).state).toBe("Sync needs attention");
    // One failure is a dropped request, as the indicator reads it.
    expect(popoverModel("joined", { ...base, failures: 1, error: "x" }, NOW).state).toBe("Synced · just now");
  });

  it("states the facts: last synced, and what is waiting", () => {
    expect(popoverModel("joined", base, NOW).facts).toEqual(["Last synced: just now"]);
    expect(popoverModel("joined", { ...base, lastSyncedAt: null, pending: 1 }, NOW).facts).toEqual([
      "Last synced: not yet since the app opened",
      "Waiting to send 1",
    ]);
    expect(popoverModel("joined", { ...base, pending: 12 }, NOW).facts).toContain("Waiting to send 12");
  });

  it("offers Sync Now only when a cycle can run", () => {
    expect(popoverModel("joined", base, NOW).canSyncNow).toBe(true);
    expect(popoverModel("joinPending", base, NOW).canSyncNow).toBe(true);
    expect(popoverModel("joined", { ...base, configured: false }, NOW).canSyncNow).toBe(false);
    expect(popoverModel("joined", { ...base, syncing: true }, NOW).canSyncNow).toBe(false);
    expect(popoverModel("unconfigured", { ...base, configured: false }, NOW).canSyncNow).toBe(false);
    expect(popoverModel("needsAttention", base, NOW).canSyncNow).toBe(false);
  });

  it("carries a hold's consequence, the error and the kept count", () => {
    const m = popoverModel("joined", { ...base, blockedDeletes: 2, holdKills: 62, holdThreshold: 50, error: "sync paused", conflicts: 1 }, NOW);
    expect(m.hold).toBe(holdText(62, 50, 2, true));
    expect(m.error).toBe("sync paused");
    expect(m.conflicts).toBe(1);
    expect(popoverModel("joined", base, NOW).hold).toBe(null);
  });
});

describe("holdText", () => {
  it("states what the hub would kill, its limit, who loses them, and the ten minutes", () => {
    const t = holdText(62, 50, 2, true);
    expect(t).toMatch(/^You deleted 62 nodes here, counting everything under them\./);
    expect(t).toContain("— its limit is 50 —");
    expect(t).toContain("from every other device, the Mac included;");
    expect(t).toContain("until then nothing else from this device reaches it");
    expect(t).toContain("for the next 10 minutes, other large deletes from this device then go through without asking");
    expect(holdText(62, 50, 2, false)).toContain("from every other device;");
  });

  it("states the WHOLE delete when it is bigger than the one push the hub weighed", () => {
    // 800 completed leaves cleared on a 2,000-node hub: the first push (500) is held, and
    // the hub's count is that push's; the device's queue is all 800.
    expect(holdText(500, 400, 800, true)).toMatch(/^You deleted 800 nodes here, counting everything under them\. .*— its limit is 400 —/);
    // A subtree whose children another device added: the hub's count is the larger.
    expect(holdText(64, 50, 61, false)).toMatch(/^You deleted 64 nodes here/);
  });

  it("falls back to this device's queued deletes without the hub's count", () => {
    const t = holdText(null, null, 1, false);
    expect(t).toMatch(/^You deleted 1 node here\. The hub holds back a delete this large until you confirm it/);
  });
});

// Phase 14 (D14.14, M14.12): the popover reads nothing of live updates — for every `live` value
// its model is deep-equal to the live-less one, in every phase and through trouble and a hold.
describe("popoverModel — live updates are never shown as trouble", () => {
  it("is deep-equal to the live-less model for every `live` value", () => {
    let n = 0;
    for (const phase of [null, "unconfigured", "seedPending", "seeded", "joinPending", "joined", "needsAttention"] as const)
      for (const s of [{}, { configured: false }, { syncing: true }, { failures: 2, error: "offline" }, { conflicts: 3 }, { blockedDeletes: 4, holdKills: 9, holdThreshold: 5 }, { pending: 7, lastSyncedAt: NOW - 90_000 }] as Partial<SyncStatus>[]) {
        const plain = popoverModel(phase, { ...base, ...s }, NOW);
        for (const live of [undefined, null, "on", "unavailable", "paused"] as const) {
          expect(popoverModel(phase, { ...base, ...s, live }, NOW)).toEqual(plain);
          n++;
        }
      }
    expect(n).toBe(7 * 7 * 5);
  });
});
