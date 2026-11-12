/** Boots the mobile spike's measuring harness (Phase 1 of the mobile plan) when this
 * store's `spike` setting is on — set by launching once with `PROMPTFLOW_SPIKE=1` (see
 * `lib.rs`). Loaded lazily from `main.tsx`, and only on mobile or in a dev build, so a
 * release desktop app never even fetches it. With the setting off it removes every
 * listener it added and leaves nothing behind. */

import { invoke } from "@tauri-apps/api/core";
import { createRoot } from "react-dom/client";
import { disableLog, enableLog, flush, spikeLog } from "./log";
import { installRecorder, uninstallRecorder } from "./recorder";
import { SpikePanel } from "./SpikePanel";

export async function bootSpike() {
  // Recording starts now, so nothing pressed during the snapshot load is missed; it is
  // kept only if the setting says so.
  installRecorder();
  let on = false;
  try {
    on = (await invoke<string | null>("get_setting", { key: "spike" })) === "1";
  } catch {
    on = false;
  }
  if (!on) {
    uninstallRecorder();
    disableLog();
    return;
  }
  enableLog();
  let autoBench = false;
  try {
    autoBench = (await invoke<string | null>("get_setting", { key: "spikeBench" })) === "1";
    if (autoBench) await invoke("set_setting", { key: "spikeBench", value: "0" });
  } catch {
    autoBench = false;
  }
  spikeLog("session", {
    ua: navigator.userAgent,
    platform: document.documentElement.dataset.platform ?? "desktop",
    w: window.innerWidth,
    h: window.innerHeight,
    dpr: window.devicePixelRatio,
    maxTouchPoints: navigator.maxTouchPoints,
    autoBench,
  });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") void flush();
  });
  const host = document.createElement("div");
  host.id = "pf-spike";
  document.body.appendChild(host);
  createRoot(host).render(<SpikePanel autoBench={autoBench} />);
}
