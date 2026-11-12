import React from "react";
import ReactDOM from "react-dom/client";
import { invoke } from "@tauri-apps/api/core";
import App from "./App";
import { isMobile } from "./lib/platform";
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

// The mobile spike's measuring harness (Phase 1 of the mobile plan): fetched only on
// mobile or in a dev build, and it stands itself down unless the store's `spike`
// setting is on.
if (isMobile || import.meta.env.DEV) {
  void import("./spike").then((m) => m.bootSpike()).catch(() => {});
}

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
