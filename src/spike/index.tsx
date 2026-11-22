/** Boots the mobile spike's measuring harness (Phase 1 of the mobile plan) when this
 * store's `spike` setting is on — set by launching once with `PROMPTFLOW_SPIKE=1` (see
 * `lib.rs`). Loaded lazily from `main.tsx`, and only on mobile or in a dev build, so a
 * release desktop app never even fetches it. With the setting off it removes every
 * listener it added and leaves nothing behind. */

import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { createRoot } from "react-dom/client";
import { disableLog, enableLog, flush, spikeLog } from "./log";
import {
  installRecorder,
  lastPointer,
  TAP_TARGETS,
  uninstallRecorder,
  useRecorder,
} from "./recorder";
import { SpikePanel } from "./SpikePanel";
import { visibleRows } from "../state/controller";
import { useWindowState } from "../state/windowState";
import { mirror } from "../state/mirror";
import { idiom, lastPointerKind, widthClass } from "../lib/platform";

/** F10: one `dom` line for the Phase 8 simulator check (`scripts/sim-sync-check.sh`) —
 * the viewport, the outline's visible NODE rows, each tap target's rect (and whether a
 * tap at its centre would land on it), the texts the check asserts, the indicator's
 * variant, the pairing field's value LENGTH, and the signatures the recorder's `seen` map
 * holds (the check's privacy step: a key pressed only into the pairing field is never
 * among them). Never a field's value. */
function dumpDom() {
  const targets: Record<string, { x: number; y: number; w: number; h: number; hit: boolean } | null> = {};
  for (const sel of TAP_TARGETS) {
    const el = document.querySelector(sel);
    if (!el) {
      targets[sel] = null;
      continue;
    }
    const r = el.getBoundingClientRect();
    const at = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    targets[sel] = { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height), hit: !!at?.closest(sel) };
  }
  const text = (sel: string) => document.querySelector(sel)?.textContent?.replace(/\s+/g, " ").trim() ?? null;
  const ind = document.querySelector(".sync-indicator");
  const input = document.querySelector<HTMLInputElement>(".pair-input");
  spikeLog("dom", {
    w: window.innerWidth,
    h: window.innerHeight,
    dpr: window.devicePixelRatio,
    rows: visibleRows()
      .filter((r) => r.kind === "node")
      .map((r) => r.nodeId),
    targets,
    texts: {
      pairError: text(".pair-error"),
      pairStatus: text(".pair-status"),
      pairAsk: text(".pair-ask"),
      popState: text(".sync-pop-state"),
      popFacts: text(".sync-pop-facts"),
      popHold: text(".sync-pop-hold"),
      popError: text(".sync-pop-error"),
      notice: text(".app-notice"),
    },
    indicator: ind ? { cls: ind.className, label: ind.getAttribute("aria-label"), dot: !!ind.querySelector(".sync-indicator-dot") } : null,
    pairScreen: !!document.querySelector(".pair-screen"),
    pairValueLength: input ? input.value.length : null,
    seen: Object.keys(useRecorder.getState().seen),
    focused: document.activeElement?.className ?? null,
    gest: gestureGeometry(),
  });
  void flush();
}

/** The Phase 10 simulator pointer pass (`scripts/sim-pointer-pass.py`): where each gesture's
 * handle is and what each gesture has done, by node ID and rect only — never a row's text.
 * The outline rows on screen (glyph and text rects, kind, done), the node selection, the
 * focus pane (open, dock, members in painted order, each handle, the grip, the shell's
 * size), whether a drag ghost is up, and the last pointer the page saw. */
function gestureGeometry() {
  const rect = (el: Element | null) => {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) };
  };
  const rows = visibleRows();
  const onScreen: Record<string, unknown>[] = [];
  for (const v of document.querySelectorAll<HTMLElement>(".vrow")) {
    const row = rows[Number(v.dataset.index)];
    if (row?.kind !== "node") continue;
    const r = v.getBoundingClientRect();
    if (r.bottom < 0 || r.top > window.innerHeight) continue;
    const el = v.querySelector(".node-row");
    onScreen.push({
      id: row.nodeId,
      depth: row.depth,
      kind: mirror.get(row.nodeId)?.kind ?? null,
      done: mirror.get(row.nodeId)?.isCompleted ?? null,
      selected: !!el?.classList.contains("selected"),
      row: rect(el),
      glyph: rect(v.querySelector(".glyph-slot")),
      text: rect(v.querySelector(".node-text-wrap")),
    });
  }
  const shell = document.querySelector(".focus-pane-shell");
  return {
    pointer: lastPointer,
    rows: onScreen,
    ghost: !!document.querySelector(".drag-ghost"),
    pane: shell
      ? {
          cls: shell.className,
          shell: rect(shell),
          grip: rect(shell.querySelector(".focus-resize-handle")),
          members: [...shell.querySelectorAll<HTMLElement>(".focus-row")].map((r) => ({
            id: r.dataset.id ?? null,
            row: rect(r),
            handle: rect(r.querySelector(".focus-handle")),
          })),
          marker: !!shell.querySelector(".focus-drop-marker"),
        }
      : null,
    drill: useWindowState.getState().drill,
  };
}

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
  // Test hooks for the unattended simulator passes (`scripts/simkeys.swift` drives them):
  // F12 focuses a plain leaf row's editor, F11 drops focus, so each shortcut can be tried
  // in a known context; F10 dumps what the Phase 8 sync check needs to see (`dumpDom`); F9
  // folds this panel away so it covers nothing a tap aims at. F-keys are in no layer of
  // the matrix; plain F9–F12 only.
  window.addEventListener(
    "keydown",
    (e) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
      if (e.code !== "F12" && e.code !== "F11" && e.code !== "F10" && e.code !== "F9") return;
      e.preventDefault();
      e.stopPropagation();
      if (e.code === "F10") {
        dumpDom();
        return;
      }
      if (e.code === "F9") {
        window.dispatchEvent(new Event("pf-spike-fold"));
        return;
      }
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
    // What lib/platform.ts made of the stamps (Phase 2.1): the idiom UIKit gave the
    // pf-platform plugin, the width class and the pointer watch's seed.
    idiom,
    widthClass: widthClass(),
    pointer: lastPointerKind(),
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
