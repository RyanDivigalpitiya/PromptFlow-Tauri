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
import { useMenus } from "../state/menus";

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
    shell: shellGeometry(),
  });
  void flush();
}

/** The Phase 2 check (`scripts/sim-shell-check.sh`): the mobile shell as laid out — the
 * dock, the width class, the pointer kind, the TopBar's left inset against the measured
 * window controls, the pane's and the outline's boxes (and the strip's cap, and what 100vh
 * is), an in-app menu's rows with each item's box, the ask, the template sheet, Settings'
 * sections and UI Style rows, the focused editor's text LENGTH and its node, the node
 * count, the font size, and each row's ⋯ by node ID. Labels are the app's own fixed
 * strings and template names; never a row's text or a field's value. */
function shellGeometry() {
  const rect = (el: Element | null | undefined) => {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) };
  };
  /** A rect, and whether a tap at its centre lands on `el` itself. */
  const target = (el: Element | null | undefined) => {
    const r = rect(el);
    if (!el || !r) return null;
    const at = document.elementFromPoint(r.x + r.w / 2, r.y + r.h / 2);
    return { ...r, hit: !!at && (at === el || el.contains(at)) };
  };
  const bar = document.querySelector(".topbar");
  const shell = document.querySelector(".focus-pane-shell");
  const panel = document.querySelector("[data-row-actions-menu]");
  const dlg = document.querySelector('[data-modal-backdrop] [role="dialog"]');
  const titleId = dlg?.getAttribute("aria-labelledby");
  const a = document.activeElement;
  const editor = a instanceof HTMLElement && a.classList.contains("node-editor") ? a : null;
  const settings = document.querySelector(".settings-panel");
  const uiRows: string[] = [];
  if (settings) {
    let section: string | null = null;
    for (const el of settings.children) {
      if (el.classList.contains("settings-section")) section = el.textContent?.trim() ?? null;
      else if (section === "UI Style" && el.classList.contains("settings-row")) uiRows.push(el.querySelector("span")?.textContent?.trim() ?? "");
    }
  }
  // What 100vh is in px right now (the strip's cap is written in vh: does vh follow the
  // WKWebView's frame?).
  const probe = document.createElement("div");
  probe.style.cssText = "position:fixed;left:0;top:0;width:0;height:100vh;visibility:hidden;pointer-events:none";
  document.body.appendChild(probe);
  const vh100 = Math.round(probe.getBoundingClientRect().height * 10) / 10;
  probe.remove();
  const rowMenus: Record<string, unknown>[] = [];
  for (const row of document.querySelectorAll<HTMLElement>(".node-row[data-node-id]")) {
    const r = row.getBoundingClientRect();
    if (r.bottom < 0 || r.top > window.innerHeight) continue;
    const t = target(row.querySelector('.row-action[aria-label="Node menu"]'));
    if (t) rowMenus.push({ id: row.dataset.nodeId, ...t });
  }
  const open = useMenus.getState().open;
  return {
    layout: document.querySelector(".app-body")?.classList.contains("sidebar") ? "sidebar" : "top",
    paneOpen: !!shell?.classList.contains("open"),
    widthClass: widthClass(),
    idiom,
    pointer: lastPointerKind(),
    topbarPadLeft: bar ? parseFloat(getComputedStyle(bar).paddingLeft) : null,
    topbarBottom: bar ? Math.round(bar.getBoundingClientRect().bottom * 10) / 10 : null,
    wcLeft: parseFloat(document.documentElement.style.getPropertyValue("--pf-wc-left")) || 0,
    dragRegions: document.querySelectorAll("[data-tauri-drag-region]").length,
    shellRect: rect(shell),
    shellMaxH: shell ? getComputedStyle(shell).maxHeight : null,
    outlineRect: rect(document.querySelector(".outline-scroll")),
    vh100,
    menu: {
      open: !!panel && panel.getAttribute("aria-hidden") !== "true",
      align: open?.align ?? null,
      side: panel?.getAttribute("data-row-actions-menu") ?? null,
      panel: rect(panel),
      rows: panel
        ? [...panel.querySelectorAll('[role="menuitem"], [data-row-actions-divider]')].map((el) =>
            el.hasAttribute("data-row-actions-divider") ? "—" : (el.textContent ?? ""),
          )
        : [],
      items: panel
        ? [...panel.querySelectorAll('[role="menuitem"]')].map((el) => ({ label: el.textContent ?? "", ...target(el) }))
        : [],
    },
    ask: {
      open: !!dlg,
      title: titleId ? (document.getElementById(titleId)?.textContent ?? null) : null,
      hold: dlg?.querySelector("[data-hold-button]")?.getAttribute("data-delete-hold") ?? null,
      confirm: target(dlg?.querySelector("[data-ask-confirm]")),
      cancel: target(dlg?.querySelector("[data-ask-cancel]")),
    },
    tplSheet: !!document.querySelector(".tpl-sheet"),
    tplTitle: document.querySelector("#tpl-sheet-title")?.textContent ?? null,
    settingsSections: settings ? [...settings.querySelectorAll(".settings-section")].map((x) => x.textContent?.trim() ?? "") : null,
    settingsRows: settings ? uiRows : null,
    focusedTextLength: editor ? (editor.textContent ?? "").length : null,
    editorNode: editor?.closest(".node-row")?.getAttribute("data-node-id") ?? null,
    nodeCount: mirror.nodeCount(),
    fontSize: useWindowState.getState().fontSize,
    rowMenus,
  };
}

/** F8 (the Phase 2 check, D2.11): one step of the page's size per press, through the
 * debug-only `spike_viewport` command, which sets the WKWebView's frame inside the
 * full-screen window — the widths either side of the dock's threshold, a narrow window,
 * two short ones (the strip's cap and the sidebar at 700 high), then the whole window back
 * (null). A `viewport` line follows each press: the size asked for, the frame set, whether
 * a `resize` reached the page within 1.5 s, and the page's size after it. */
const VIEWPORT_STEPS: ([number, number] | null)[] = [[760, 0], [700, 0], [699, 0], [600, 0], [600, 700], [1032, 700], null];
let viewportStep = 0;
async function stepViewport() {
  const step = viewportStep % VIEWPORT_STEPS.length;
  viewportStep += 1;
  const size = VIEWPORT_STEPS[step];
  const resized = new Promise<boolean>((resolve) => {
    const done = (v: boolean) => {
      clearTimeout(timer);
      window.removeEventListener("resize", onResize);
      resolve(v);
    };
    const onResize = () => done(true);
    const timer = setTimeout(() => done(false), 1500);
    window.addEventListener("resize", onResize);
  });
  let frame: [number, number] | null = null;
  let error: string | null = null;
  try {
    frame = await invoke<[number, number]>("spike_viewport", size ? { width: size[0], height: size[1] || null } : {});
  } catch (e) {
    error = String(e);
  }
  const didResize = await resized;
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  spikeLog("viewport", { step, asked: size, frame, error, resized: didResize, w: window.innerWidth, h: window.innerHeight });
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
  // folds this panel away so it covers nothing a tap aims at; F8 steps the page's size
  // (`stepViewport`, the Phase 2 check — a debug build only). F-keys are in no layer of
  // the matrix; plain F8–F12 only.
  window.addEventListener(
    "keydown",
    (e) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
      if (e.code !== "F12" && e.code !== "F11" && e.code !== "F10" && e.code !== "F9" && e.code !== "F8") return;
      // The harness's keys are never the app's: not even a capture listener registered
      // after this one on the window (an open in-app menu closes on any other key, Q4)
      // may see them, or F10 would close the menu it is dumping.
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      if (e.code === "F8") {
        void stepViewport();
        return;
      }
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
