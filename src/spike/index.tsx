/** Boots the mobile spike's measuring harness (Phase 1 of the mobile plan) when this
 * store's `spike` setting is on — set by launching once with `PROMPTFLOW_SPIKE=1` (see
 * `lib.rs`). Loaded lazily from `main.tsx`, and only on mobile or in a dev build, so a
 * release desktop app never even fetches it. With the setting off it removes every
 * listener it added and leaves nothing behind. */

import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { createRoot } from "react-dom/client";
import { disableLog, enableLog, flush, spikeLog } from "./log";
import { installRecorder, uninstallRecorder } from "./recorder";
import { SpikePanel } from "./SpikePanel";
import { visibleRows } from "../state/controller";
import { useWindowState } from "../state/windowState";
import { mirror } from "../state/mirror";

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
  let autoFocus = false;
  try {
    autoFocus = (await invoke<string | null>("get_setting", { key: "spikeFocus" })) === "1";
    if (autoFocus) await invoke("set_setting", { key: "spikeFocus", value: "0" });
  } catch {
    autoFocus = false;
  }
  if (autoFocus) {
    // Focus the first visible row's editor the way a click would, minus the touch.
    // Logged with what the page could see afterwards: whether the editor holds DOM
    // focus. Whether KEYS then arrive is what the recorder shows.
    setTimeout(() => {
      const first = visibleRows().find((r) => r.kind === "node");
      if (!first) return;
      useWindowState.getState().focusNode(first.nodeId, "main", { type: "end" });
      setTimeout(() => {
        const a = document.activeElement as HTMLElement | null;
        spikeLog("autofocus", {
          node: first.nodeId,
          active: a ? `${a.tagName.toLowerCase()}${a.isContentEditable ? "[editable]" : ""}` : null,
          hasFocus: document.hasFocus(),
        });
      }, 500);
    }, 2500);
  }
  // Test hooks for the unattended simulator pass (`scripts/simkeys.swift` drives it):
  // F12 focuses a plain leaf row's editor, F11 drops focus, so each shortcut can be tried
  // in a known context. F-keys are in no layer of the matrix; plain F11/F12 only.
  window.addEventListener(
    "keydown",
    (e) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
      if (e.code !== "F12" && e.code !== "F11") return;
      e.preventDefault();
      e.stopPropagation();
      const ws = useWindowState.getState();
      if (e.code === "F11") {
        (document.activeElement as HTMLElement | null)?.blur();
        ws.focusNode(null);
        spikeLog("context", { ctx: "blurred" });
        return;
      }
      const leaf = visibleRows().find((r) => {
        if (r.kind !== "node" || r.hasChildren) return false;
        const rec = mirror.get(r.nodeId);
        return !!rec && !rec.isCompleted && (rec.kind === "bulletPoint" || rec.kind === "checkbox");
      });
      if (leaf) ws.focusNode(leaf.nodeId, "main", { type: "end" });
      spikeLog("context", { ctx: "editor", node: leaf?.nodeId ?? null });
    },
    true,
  );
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
  const root = createRoot(host);
  root.render(<SpikePanel autoBench={autoBench} />);
  // A release build that has just paired turns the harness off for good (attack-security
  // M3: on a paired device it would be recording the user's real typing). Stand down now,
  // not at the next launch: no more recording, no more log, no panel.
  void listen("spike://off", () => {
    uninstallRecorder();
    disableLog();
    root.unmount();
    host.remove();
  });
}
