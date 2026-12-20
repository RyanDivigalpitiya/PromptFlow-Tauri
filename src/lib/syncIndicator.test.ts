import { describe, expect, it } from "vitest";
import type { SyncPhase, SyncStatus } from "../state/sync";
import { indicatorIcon, indicatorView } from "./syncIndicator";

const base: SyncStatus = {
  configured: true,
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

/** The Mac's rule exactly as TopBar.tsx had it before Phase 8 — the oracle. */
function oldDesktop(status: SyncStatus) {
  const blocked = (status.blockedDeletes ?? 0) > 0;
  const stopped = status.attention != null;
  const trouble = stopped || (status.configured && (status.failures >= 2 || blocked));
  const conflicts = status.conflicts;
  if (!trouble && conflicts <= 0) return null;
  const kept = conflicts > 0 ? `${conflicts} sync conflict${conflicts === 1 ? "" : "s"} kept — see Settings ▸ Sync` : null;
  const label = trouble ? (kept ? `Sync needs attention · ${kept}` : "Sync needs attention") : kept!;
  const title = trouble ? [status.error ?? "Sync needs attention", kept].filter(Boolean).join(" · ") : kept!;
  return { trouble, dot: conflicts > 0, label, title };
}

const PHASES: (SyncPhase | null)[] = [null, "unconfigured", "seedPending", "seeded", "joinPending", "joined", "needsAttention"];

describe("indicatorView — the Mac", () => {
  it("is exactly the old rule in every state", () => {
    let n = 0;
    for (const phase of PHASES)
      for (const configured of [false, true])
        for (const failures of [0, 1, 2, 5])
          for (const blockedDeletes of [null, 0, 3])
            for (const attention of [null, "another hub"])
              for (const conflicts of [0, 1, 4])
                for (const error of [null, "offline"]) {
                  const status = { ...base, configured, failures, blockedDeletes, attention, conflicts, error };
                  const want = oldDesktop(status);
                  const got = indicatorView(phase, status, false);
                  n++;
                  if (want === null) expect(got.show).toBe(false);
                  else {
                    expect(got.show).toBe(true);
                    expect(got.variant).toBe(want.trouble ? "trouble" : "kept");
                    expect(got.dot).toBe(want.dot);
                    expect(got.label).toBe(want.label);
                    expect(got.title).toBe(want.title);
                  }
                }
    expect(n).toBe(7 * 2 * 4 * 3 * 2 * 3 * 2);
  });
});

describe("indicatorView — mobile", () => {
  it("is hidden only while the phase is unknown", () => {
    expect(indicatorView(null, base, true).show).toBe(false);
    for (const p of PHASES.slice(1)) expect(indicatorView(p, base, true).show).toBe(true);
  });

  it("is a quiet cloud in each ordinary state, and red only for trouble", () => {
    const v = (p: SyncPhase, s: Partial<SyncStatus>) => indicatorView(p, { ...base, ...s }, true);
    expect(v("unconfigured", { configured: false }).variant).toBe("unpaired");
    expect(v("joined", {}).variant).toBe("ok");
    expect(v("joined", { configured: false }).variant).toBe("off");
    expect(v("joined", { failures: 1 }).variant).toBe("ok");
    expect(v("joined", { failures: 2 }).variant).toBe("trouble");
    expect(v("joined", { blockedDeletes: 62 }).variant).toBe("trouble");
    expect(v("needsAttention", { configured: false }).variant).toBe("trouble");
    expect(v("joined", { attention: "x", configured: false }).variant).toBe("trouble");
  });

  it("carries the amber dot and the count whenever something is kept", () => {
    const k = indicatorView("joined", { ...base, conflicts: 2 }, true);
    expect(k.dot).toBe(true);
    expect(k.label).toBe("Sync · 2 sync conflicts kept — see Settings ▸ Sync");
    expect(indicatorView("joined", base, true).dot).toBe(false);
  });
});

describe("indicatorIcon — the SPARC Design System's cloud for each state (Ryan, 2026-12-19)", () => {
  const icon = (p: SyncPhase, st: Partial<SyncStatus>, mobile = true) => {
    const status = { ...base, ...st };
    return indicatorIcon(indicatorView(p, status, mobile), status);
  };

  it("ticks the cloud only once this device has synced since the app opened", () => {
    expect(icon("joined", { lastSyncedAt: 1 })).toBe("successful");
    expect(icon("joined", { lastSyncedAt: 1, failures: 1 })).toBe("successful"); // one is a dropped request
    expect(icon("joined", { lastSyncedAt: null })).toBe("cloud");
    expect(icon("joined", { lastSyncedAt: 1, configured: false })).toBe("cloud");
    expect(icon("unconfigured", { configured: false })).toBe("cloud");
  });

  it("crosses it for trouble, even with something kept, and warns for kept text alone", () => {
    expect(icon("joined", { lastSyncedAt: 1, failures: 2 })).toBe("failure");
    expect(icon("joined", { lastSyncedAt: 1, failures: 2, conflicts: 3 })).toBe("failure");
    expect(icon("joined", { blockedDeletes: 62 })).toBe("failure");
    expect(icon("needsAttention", {})).toBe("failure");
    expect(icon("joined", { lastSyncedAt: 1, conflicts: 1 })).toBe("warning");
    expect(icon("joined", { conflicts: 1, configured: false })).toBe("warning");
  });

  it("is the same two on the Mac, where nothing else shows", () => {
    expect(icon("seeded", { failures: 2 }, false)).toBe("failure");
    expect(icon("seeded", { conflicts: 1 }, false)).toBe("warning");
  });
});
