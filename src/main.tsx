import React from "react";
import ReactDOM from "react-dom/client";
import { invoke } from "@tauri-apps/api/core";
import App from "./App";
import { caps, installPlatformWatches } from "./lib/platform";
import { installCompatBelt } from "./lib/touchPress";
import { installWindowChrome } from "./lib/windowChrome";
import { readLegacyFocusOrder } from "./state/focusPane";
import "./components/sparc-tokens.css";
import "./styles.css";

// Surface frontend failures in the dev terminal — a webview has no visible console.
function report(msg: string) {
  void invoke("log_msg", { msg }).catch(() => {});
}
window.addEventListener("error", (e) =>
  report(`error: ${e.message} @ ${e.filename}:${e.lineno}`),
);
window.addEventListener("unhandledrejection", (e) =>
  report(`unhandled rejection: ${String(e.reason)}`),
);

// Mobile's width-class and pointer-kind watches (lib/platform.ts), the touch arena's compat belt
// (lib/touchPress.ts — before React mounts, so its window capture listeners come first of all,
// D11.18), and the iPadOS window controls' inset the TopBar clears (lib/windowChrome.ts), before
// the first render; the desktop gets none.
installPlatformWatches();
installCompatBelt();
installWindowChrome();

// The mobile spike's measuring harness (Phase 1 of the mobile plan): fetched only on
// mobile or in a dev build, and it stands itself down unless the store's `spike`
// setting is on.
if (caps.spikeHarness || import.meta.env.DEV) {
  void import("./spike").then((m) => m.bootSpike()).catch(() => {});
}

// The focus pane's order used to live in this device's LocalStorage; it is node data now.
// Every window hands the old list to the store's ONE-TIME migration before it first
// renders, so the pane never paints a fallback order and then jumps — the store's own
// per-store flag makes every call after the first a no-op, whichever window wins.
async function start() {
  const legacy = readLegacyFocusOrder();
  if (legacy !== null) {
    try {
      await invoke("migrate_focus_order", { order: legacy });
    } catch {
      // The QA stub, or a store that refused: the pane falls back to creation order.
    }
  }
  ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>,
  );
}
void start();
