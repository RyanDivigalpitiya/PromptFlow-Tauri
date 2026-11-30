// @vitest-environment happy-dom
// The live switch's page half (Phase 14, design-p14 §4.2.6, D14.13): `setLive` is its own command,
// `sync_set_live` — never `sync_set_config` (M14.20) — and neither it nor the `sync://live` every
// window hears moves `configEpoch`, whose bump drops an open panel's unsaved server fields
// (qa's L14.3 and L14.6 drive the same through the rendered panel).
import { beforeEach, describe, expect, it, vi } from "vitest";

const invoked: { cmd: string; args: unknown }[] = [];
/** What the stub backend answers `sync_set_live` with: the switch as stored. */
let stored: boolean | null = null;
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (cmd: string, args: { on?: boolean }) => {
    invoked.push({ cmd, args });
    if (cmd === "sync_set_live") return Promise.resolve(stored ?? args.on);
    if (cmd === "sync_phase") return Promise.resolve("joined");
    return Promise.resolve(null);
  },
}));
/** The listeners the module registers at load, by event name. */
const handlers = new Map<string, (e: { payload: unknown }) => void>();
vi.mock("@tauri-apps/api/event", () => ({
  listen: (event: string, cb: (e: { payload: unknown }) => void) => {
    handlers.set(event, cb);
    return Promise.resolve(() => {});
  },
}));
vi.mock("./joinFold", () => ({ takeJoinFold: () => Promise.resolve() }));

const { useSync } = await import("./sync");
type Config = NonNullable<ReturnType<typeof useSync.getState>["config"]>;

const CONFIG: Config = {
  url: "http://127.0.0.1:8787",
  accessClientId: "",
  enabled: true,
  hasBearer: true,
  hasAccessSecret: false,
  deviceId: "d",
  mode: "join",
  phase: "joined",
  attention: null,
  canSeed: false,
  canPair: false,
  canCopyPairing: true,
  live: true,
};

beforeEach(() => {
  invoked.length = 0;
  stored = null;
  useSync.setState({ config: { ...CONFIG }, configEpoch: 0 });
});

describe("the live switch", () => {
  it("setLive sends sync_set_live once with { on } — never sync_set_config — and shows what was stored", async () => {
    await expect(useSync.getState().setLive(false)).resolves.toBe(false);
    expect(invoked).toEqual([{ cmd: "sync_set_live", args: { on: false } }]);
    expect(useSync.getState().config?.live).toBe(false);
    // The store's answer wins over the click: a refused flip shows the switch as it is.
    stored = false;
    await useSync.getState().setLive(true);
    expect(useSync.getState().config?.live).toBe(false);
    expect(invoked.map((c) => c.cmd)).toEqual(["sync_set_live", "sync_set_live"]);
    expect(invoked.some((c) => c.cmd === "sync_set_config")).toBe(false);
    expect(useSync.getState().configEpoch).toBe(0);
  });

  it("a sync://live event patches config.live in this window, and nothing else", () => {
    const before = useSync.getState().config!;
    handlers.get("sync://live")!({ payload: false });
    const after = useSync.getState().config!;
    expect(after.live).toBe(false);
    expect({ ...after, live: true }).toEqual(before);
    expect(useSync.getState().configEpoch).toBe(0);
    expect(invoked).toEqual([]);
    handlers.get("sync://live")!({ payload: true });
    expect(useSync.getState().config?.live).toBe(true);
  });

  it("…while a sync://config does move the epoch (the control: the event this one must not be)", () => {
    handlers.get("sync://config")!({ payload: null });
    expect(useSync.getState().configEpoch).toBe(1);
  });

  it("a window with no config loaded yet takes nothing from it (it reads the switch when Settings opens)", () => {
    useSync.setState({ config: null });
    handlers.get("sync://live")!({ payload: false });
    expect(useSync.getState().config).toBeNull();
  });
});
