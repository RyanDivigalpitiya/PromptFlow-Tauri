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
  caretBox,
  describe,
  editableSelection,
  installRecorder,
  kbSettleFacts,
  lastKeyboard,
  lastPointer,
  selRecord,
  safeRecord,
  setWindowFacts,
  TAP_TARGETS,
  uninstallRecorder,
  useRecorder,
} from "./recorder";
import { SpikePanel } from "./SpikePanel";
import { visibleRows } from "../state/controller";
import { useWindowState } from "../state/windowState";
import { useDrag } from "../state/drag";
import { liveTouch, SLOP_PX } from "../lib/touchPress";
import { isAnimating } from "../state/collapseAnim";
import { mirror } from "../state/mirror";
import { fingerMode, idiom, lastPointerKind, phoneFullSheets, phonePaneOverlay, widthClass } from "../lib/platform";
import { closeMenus, useMenus } from "../state/menus";
import { TAIL_INSET } from "../lib/menuModel";
import { answerAsk, askOpen } from "../state/ask";
import { useSelection } from "../state/selection";
import { useTemplateEditor } from "../state/templateEditor";
import { api } from "../lib/api";
import { selectionOffsets, serializeEditor, setSelectionOffsets } from "../lib/caret";
import { dispatchKey, ENTER_KEY, type NativeKey } from "../lib/nativeInput";
import { drillInto } from "../state/controller";
import { walkCurrentTask } from "../lib/currentTask";
import { RESIZE_SETTLE_MS } from "../lib/windowChrome";
import { anchorStats } from "../lib/outlineAnchor";
import { OutlineLayout } from "../lib/layout";
import type { NodeKind } from "../lib/types";
import PARITY from "./parityFixtures.json";
import { resetTrackerContext, trackerState } from "./trackerDump";

/** F10: one `dom` line for the Phase 8 simulator check (`scripts/sim-sync-check.sh`) —
 * the viewport, the outline's visible NODE rows, each tap target's rect (and whether a
 * tap at its centre would land on it), the texts the check asserts, the indicator's
 * variant, the pairing field's value LENGTH, and the signatures the recorder's `seen` map
 * holds (the check's privacy step: a key pressed only into the pairing field is never
 * among them). Never a field's value. */
async function dumpDom() {
  // Phase 3's `edit` (its `native` answer is an invoke), read before anything else is.
  const edit = await editState();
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
    edit,
    touch: touchState(),
    p12: p12State(),
    phone: phoneState(),
    // The Project Tracker check (`scripts/sim-tracker-check.sh`, the tracker plan's step 6.2): ids, rects,
    // flags and numbers, never a node's text (`trackerDump.ts`).
    tracker: trackerState(),
  });
  // …and a record shaped like `kb-settle`, so a read after a pan needs no keyboard event.
  spikeLog("kb-settle", { seq: null, from: "dump", ...kbSettleFacts() });
  void flush();
}

/** F10's `touch` (Phase 11, `scripts/sim-touch-check.sh`): what a finger did to the outline and
 * the pane — ids, rects, numbers and flags, never a row's text. Every field was `null` until the
 * commit that built the code behind it (design-p11 §4.9, R testability m8), so the check's baseline
 * run (M11.0) judged only signals that existed on its build. `live` and `slop` are the touch
 * arena's (C2); `finger` is finger mode's `<html data-finger>` (C3); `menu` is the in-app row menu
 * (C4) — open, the node it acts on, and for one opened at a POINT (the long-press) that point, where
 * its tail sits; `ghost` is the drag ghost's rect and `keptRow` a finger's grabbed row while it is
 * still mounted (C5); `touchHeld` is whether a claimed press holds the outline's or the pane's
 * scroll (`.touch-held`, the overflow locks: the outline's built by C5 on its rule's evidence, the
 * pane's by C10 on its own rule); `lifted` is the focus pane member a finger's handle lift holds and
 * `paneMarker` the pane's drop marker's rect (C10). */
function touchState() {
  const mq = (q: string) => (typeof window.matchMedia === "function" ? window.matchMedia(q).matches : null);
  const ws = useWindowState.getState();
  const d = useDrag.getState();
  const scroller = document.querySelector<HTMLElement>(".outline-scroll");
  const pane = document.querySelector<HTMLElement>(".focus-pane");
  const opacityOf = (row: Element | null | undefined) => {
    const acts = row?.querySelector(".row-actions");
    return acts ? Number(getComputedStyle(acts).opacity) : null;
  };
  const focusedRow = ws.focusId ? document.querySelector(`.node-row[data-node-id="${CSS.escape(ws.focusId)}"]`) : null;
  const unfocusedRow = [...document.querySelectorAll(".node-row[data-node-id]")].find((r) => {
    if (r === focusedRow || !r.querySelector(".row-actions")) return false;
    const b = r.getBoundingClientRect();
    return b.bottom > 0 && b.top < window.innerHeight;
  });
  const sel = document.getSelection();
  const rect = (el: Element | null | undefined) => {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) };
  };
  const onScreen = (el: Element) => {
    const b = el.getBoundingClientRect();
    return b.bottom > 0 && b.top < window.innerHeight && b.height > 0;
  };
  // Where the pointer is now (the folio group reads the hovered row's actions).
  const at = lastPointer ? document.elementFromPoint(lastPointer.x, lastPointer.y)?.closest(".node-row") : null;
  return {
    finger: fingerMode(),
    media: {
      anyHoverNone: mq("(any-hover: none)"),
      anyHoverHover: mq("(any-hover: hover)"),
      hoverNone: mq("(hover: none)"),
      anyPointerFine: mq("(any-pointer: fine)"),
    },
    vvScale: window.visualViewport?.scale ?? null,
    live: liveTouch(),
    slop: SLOP_PX,
    menu: (() => {
      const mo = useMenus.getState().open;
      const panel = document.querySelector("[data-row-actions-menu]");
      return {
        open: !!mo && !!panel && panel.getAttribute("aria-hidden") !== "true",
        nodeId: mo?.nodeId ?? null,
        anchor: mo && !mo.trigger ? { x: Math.round(mo.anchor.left + TAIL_INSET), y: Math.round(mo.anchor.top) } : null,
      };
    })(),
    ghost: rect(document.querySelector(".drag-ghost")),
    dimmed: [...d.subtree],
    marker: d.projection ? { parentId: d.projection.parentId, afterId: d.projection.afterId, depth: d.projection.depth } : null,
    keptRow: d.touch && d.nodeId && document.querySelector(`.node-row[data-node-id="${CSS.escape(d.nodeId)}"]`) ? d.nodeId : null,
    touchHeld: { outline: !!scroller?.classList.contains("touch-held"), pane: !!pane?.classList.contains("touch-held") },
    paneMarker: rect(document.querySelector(".focus-drop-marker")),
    lifted: document.querySelector<HTMLElement>(".focus-pane .focus-row.lifted")?.dataset.id ?? null,
    animating: isAnimating(),
    outlineScrollTop: scroller ? Math.round(scroller.scrollTop) : null,
    paneScrollTop: pane ? Math.round(pane.scrollTop) : null,
    paneScrollable: pane ? { scrollHeight: pane.scrollHeight, clientHeight: pane.clientHeight } : null,
    focusId: ws.focusId,
    drill: ws.drill,
    backLen: ws.back.length,
    collapsed: [...ws.collapsed],
    rowActions: { focused: opacityOf(focusedRow), unfocused: opacityOf(unfocusedRow), pointer: opacityOf(at) },
    selection: { len: sel ? sel.toString().length : 0, rangeCount: sel?.rangeCount ?? 0 },
    fontSize: ws.fontSize,
    // What the check aims a finger at, beyond `gest`: each visible row's chevron and actions,
    // each visible add-child row (and the node row just above it — its list's last row), and
    // each pane member's disc and stage segments.
    rowControls: [...document.querySelectorAll<HTMLElement>(".vrow")]
      .map((v) => ({ v, row: visibleRows()[Number(v.dataset.index)], el: v.querySelector<HTMLElement>(".node-row[data-node-id]") }))
      .filter(({ row, el }) => row?.kind === "node" && !!el && onScreen(el))
      .sort((a, b) => a.el!.getBoundingClientRect().top - b.el!.getBoundingClientRect().top)
      .map(({ row, el }) => ({
        id: row!.nodeId,
        depth: row!.depth,
        focused: row!.nodeId === ws.focusId,
        row: rect(el),
        chevron: rect(el!.querySelector(".chevron")),
        add: rect(el!.querySelector(".row-action-add")),
        zoom: rect(el!.querySelector('.row-action[aria-label="Zoom in"]')),
        menu: rect(el!.querySelector('.row-action[aria-label="Node menu"]')),
      })),
    addRows: [...document.querySelectorAll<HTMLElement>(".vrow")].filter((v) => v.querySelector(".add-child-row") && onScreen(v)).map((v) => {
      const rows = visibleRows();
      const i = Number(v.dataset.index);
      const above = rows[i - 1];
      return { parent: rows[i]?.nodeId ?? null, above: above?.kind === "node" ? above.nodeId : null, row: rect(v.querySelector(".add-child-row")), btn: rect(v.querySelector(".add-child-btn")) };
    }),
    paneRows: [...document.querySelectorAll<HTMLElement>(".focus-pane .focus-row")].filter(onScreen).map((r) => ({
      id: r.dataset.id ?? null,
      disc: rect(r.querySelector(".focus-index")),
      stages: [...r.querySelectorAll(".focus-stage")].map((s) => ({ ...rect(s)!, current: s.classList.contains("current") })),
    })),
  };
}

/** ⇧F9 (Phase 11): slow motion on / off — `--collapse-anim-dur: 3000ms` inline on `<html>`.
 * `cssDurationMs` reads that property from `document.documentElement`'s computed style, so the
 * CSS transitions and the teardown timer slow together, and the touch check's `scroll` group has
 * a three-second collapse to cancel. */
function toggleSlowMotion() {
  const root = document.documentElement;
  const on = root.style.getPropertyValue("--collapse-anim-dur") === "";
  if (on) root.style.setProperty("--collapse-anim-dur", "3000ms");
  else root.style.removeProperty("--collapse-anim-dur");
  spikeLog("slow", { on });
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

// ---- Phase 3 (keyboard, typing and caret parity): the staged contexts and the effects ----
//
// The Phase 3 check (`scripts/sim-phase3-check.sh`, its two passes `sim-shortcut-pass.py` and
// `sim-parity-pass.py`) judges every press from a KNOWN state, so each press is preceded by a
// context hook that restores the window, clears the node selection and stages the same fresh
// fixture (design-p3 §9.2, R2: parity-phase2 2): ⇧F11 the blurred context, ⇧F12 the editor
// context (a staged leaf), F7 the template sheet. F3–F6 are the effects pass's: an action through
// UIKit (F3), a fixture (F4), the point to click (F5) and WebKit's own undo (F6). qa's section 20
// stages the same two contracts on the desktop page through the same modules. Text is logged
// only for nodes the harness staged itself (`FIXTURE_NODES`), never a user's.

/** The harness's keys, each with ONE owner and ONE branch in the listener below (vitest pins
 * the table: `parity.test.ts`). */
export const HARNESS_KEYS = ["F3", "F4", "F5", "F6", "F7", "F8", "F9", "F10", "F11", "F12", "⇧F9", "⇧F11", "⇧F12"] as const;
type HarnessKey = (typeof HARNESS_KEYS)[number];

/** The nodes the harness staged: the only ones whose text a record may carry. */
const FIXTURE_NODES = new Set<string>();

interface Fixture {
  id: string;
  group: string;
  kind: NodeKind;
  text: string;
  caret: [number, number];
  keys: string | null;
  expect: { text: string; caret: [number, number] };
  qaOnly?: boolean;
  /** `note`: `text` is the row's NOTE, and the caret is in its textarea (the row reads "note"). */
  field?: "note";
}
interface ActionStep {
  step: string;
  action: string;
  sender: string;
  command?: string;
  fixture?: string;
}
/** The fixtures F4 stages — the simulator's, in file order (`qaOnly` ones are qa's alone). */
const FIXTURES = (PARITY as unknown as { fixtures: Fixture[] }).fixtures.filter((f) => !f.qaOnly);
const ACTION_STEPS = (PARITY as unknown as { actionSteps: ActionStep[] }).actionSteps;

const frames = (n = 2) =>
  new Promise<void>((resolve) => {
    const tick = (left: number) => (left <= 0 ? resolve() : requestAnimationFrame(() => tick(left - 1)));
    tick(n);
  });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Poll (one frame at a time, up to `max` frames) until `ok()` holds; answers whether it did. */
async function until(ok: () => boolean, max = 60): Promise<boolean> {
  for (let i = 0; i < max; i++) {
    if (ok()) return true;
    await frames(1);
  }
  return ok();
}

/** The row editor of a node, when it is the live one. */
const editorOf = (id: string) =>
  document.querySelector<HTMLElement>(`.node-row[data-node-id="${CSS.escape(id)}"] .node-editor`);
/** A node's note textarea, when it is the live one. */
const noteOf = (id: string) =>
  document.querySelector<HTMLTextAreaElement>(`.node-row[data-node-id="${CSS.escape(id)}"] .note-textarea`);

/** Wait until the store's delta has brought `id` the text `text`. */
const landed = (id: string, text: string) => until(() => mirror.get(id)?.text === text, 120);

/** The window as the first context hook of a launch found it — written back by every later one,
 * so ⌘⇧E's collapse-all, ⌘[ / ⌘]'s drill, ⌘= / ⌘−'s font and ⌥⇧F's pane never leak into the next
 * press. A harness-only `setState`: no animation runs and no history entry is recorded. */
let snapshot: {
  collapsed: Set<string>;
  drill: string | null;
  back: (string | null)[];
  forward: (string | null)[];
  hideCompleted: boolean;
  fontSize: number;
  focusPaneExpanded: boolean;
} | null = null;

function restoreWindow() {
  const ws = useWindowState.getState();
  if (!snapshot) {
    snapshot = {
      collapsed: new Set(ws.collapsed),
      drill: ws.drill,
      back: [...ws.back],
      forward: [...ws.forward],
      hideCompleted: ws.hideCompleted,
      fontSize: ws.fontSize,
      focusPaneExpanded: ws.focusPaneExpanded,
    };
    return;
  }
  useWindowState.setState({
    collapsed: new Set(snapshot.collapsed),
    drill: snapshot.drill,
    back: [...snapshot.back],
    forward: [...snapshot.forward],
    hideCompleted: snapshot.hideCompleted,
    fontSize: snapshot.fontSize,
    focusPaneExpanded: snapshot.focusPaneExpanded,
  });
}

/** What ⇧F11 does before it logs, and what ⇧F12 and F7 do first: any ask answered "no", any
 * sheet closed WITHOUT asking, any in-app menu closed, the node selection cleared, the window
 * restored, focus dropped — and (the Project Tracker check, step 6.2) Presentation Mode left, a
 * marker's drag or a label's edit ended and the tracker's view back at its default
 * (`resetTrackerContext`, a no-op on a page that never touched the tracker). */
async function resetContext() {
  if (askOpen()) answerAsk(false);
  resetTrackerContext();
  useTemplateEditor.getState().close();
  closeMenus();
  useSelection.getState().clear();
  restoreWindow();
  (document.activeElement as HTMLElement | null)?.blur?.();
  useWindowState.getState().focusNode(null);
  await frames(2);
}

function contextFacts() {
  return {
    selection: useSelection.getState().isActive(),
    drill: useWindowState.getState().drill,
    active: describe(document.activeElement),
  };
}

/** ⇧F11: the blurred context. */
async function blurredContext() {
  await resetContext();
  spikeLog("context", { ctx: "blurred", ...contextFacts() });
  void flush();
}

/** Delete `id` if the mirror still has it; "node not found" means a prune (or another
 * delete) took it first, which is as good. */
async function deleteIfThere(id: string) {
  if (!mirror.get(id)) return;
  try {
    await api.deleteNode(id);
  } catch {
    // already gone
  }
}

/** A new root at the TOP of the outline (so it is on screen without a scroll), its text set,
 * remembered as a fixture node. The move comes BEFORE the text, so the text's `set_text` is the
 * newest undo entry — what the store's 2 s text coalescing would merge a quick edit into (R2:
 * parity-phase2 5). */
async function stageRoot(kind: NodeKind, text: string): Promise<string | null> {
  const out = await api.appendRoot(kind);
  const id = out.newNode;
  if (!id) return null;
  FIXTURE_NODES.add(id);
  await api.moveTo(id, null, null);
  if (text !== "") {
    await api.setText(id, text, [], [], []);
    await landed(id, text);
  } else {
    await until(() => !!mirror.get(id), 120);
  }
  return id;
}

/** The staged leaf's parent and its first child, made on the first ⇧F12 of a launch. */
let stagedCtx: string | null = null;
let stagedFirst: string | null = null;
let stagedLeaf: string | null = null;

/** ⇧F12: the editor context — a plain bullet leaf `abc`, caret at 3, the LAST child of a root
 * bullet `ctx` whose first child is the plain leaf `first`; nothing selected, not drilled. */
async function editorContext() {
  await resetContext();
  // One task (and a little more) so the defocus prune runs first: it may delete the last
  // press's emptied leaf, or Enter's empty new node, at the same moment as this.
  await sleep(60);
  if (!stagedCtx || !mirror.get(stagedCtx)) {
    stagedCtx = await stageRoot("bulletPoint", "ctx");
    stagedFirst = null;
    stagedLeaf = null;
    if (stagedCtx) {
      const first = (await api.appendChild(stagedCtx, "bulletPoint")).newNode;
      if (first) {
        FIXTURE_NODES.add(first);
        await api.setText(first, "first", [], [], []);
        await landed(first, "first");
        stagedFirst = first;
      }
    }
  }
  const ctx = stagedCtx;
  const first = stagedFirst;
  if (!ctx || !first) {
    spikeLog("context", { ctx: "editor", node: null, error: "could not stage ctx", ...contextFacts() });
    void flush();
    return;
  }
  // Whatever the last press made of the leaf (completed, a divider, emptied, moved under
  // `first` by Tab or out of `ctx` by ⇧Tab), and whatever it created under `ctx` or `first`.
  if (stagedLeaf) await deleteIfThere(stagedLeaf);
  for (const id of [...mirror.childrenOf(ctx)]) if (id !== first) await deleteIfThere(id);
  for (const id of [...mirror.childrenOf(first)]) await deleteIfThere(id);
  if (mirror.get(first)?.text !== "first") {
    await api.setText(first, "first", [], [], []);
    await landed(first, "first");
  }
  const leaf = (await api.appendChild(ctx, "bulletPoint")).newNode;
  if (!leaf) {
    spikeLog("context", { ctx: "editor", node: null, error: "could not stage the leaf", ...contextFacts() });
    void flush();
    return;
  }
  FIXTURE_NODES.add(leaf);
  stagedLeaf = leaf;
  await api.setText(leaf, "abc", [], [], []);
  await landed(leaf, "abc");
  useWindowState.getState().focusNode(leaf, "main", { type: "end" });
  // Focus lands after React's commit and the editor's layout effect: wait for it, and log what
  // was READ, so a press is only ever judged against a context that really held.
  await until(() => {
    const el = editorOf(leaf);
    const sel = el && document.activeElement === el ? selectionOffsets(el) : null;
    return !!sel && sel.start === 3 && sel.end === 3;
  });
  const el = editorOf(leaf);
  const sel = el ? selectionOffsets(el) : null;
  const sibs = mirror.childrenOf(ctx);
  const at = sibs.indexOf(leaf);
  spikeLog("context", {
    ctx: "editor",
    node: leaf,
    parent: mirror.get(leaf)?.parent ?? null,
    prevSibling: at > 0 ? sibs[at - 1] : null,
    text: el ? serializeEditor(el) : null,
    sel: sel ? [sel.start, sel.end] : null,
    ...contextFacts(),
  });
  void flush();
}

/** The harness's own template sheets are keyed from here, far above the app's own counter. */
let harnessEpoch = 1e9;
/** The epoch of the sheet F7 opened, so F10 reports a body only while THAT sheet is up. */
let harnessSheet: number | null = null;

/** F7: the template sheet context — a NEW sheet, name empty, body `abc`, the body focused with
 * the caret at 3, nothing behind it (R2: parity-phase2 2, 8). */
async function sheetContext() {
  await resetContext();
  const epoch = ++harnessEpoch;
  harnessSheet = epoch;
  // A harness-only seam: the sheet is keyed on `epoch`, so it mounts fresh.
  useTemplateEditor.setState({ draft: { id: null, name: "", body: "abc", updatedAt: null, epoch } });
  // The new sheet's own mount effect focuses its NAME field (React 19.2 runs it inside the
  // commit), so the body is focused only once the sheet exists and two frames have passed.
  await until(() => !!document.querySelector(".tpl-sheet"), 120);
  await frames(2);
  const body = document.querySelector<HTMLElement>(".tpl-editor");
  if (body) {
    body.focus({ preventScroll: true });
    setSelectionOffsets(body, 3, 3);
  }
  await frames(1);
  const sel = body ? selectionOffsets(body) : null;
  spikeLog("context", {
    ctx: "sheet",
    active: describe(document.activeElement),
    focused: tplFocus(),
    text: body ? serializeEditor(body) : null,
    sel: sel ? [sel.start, sel.end] : null,
    harness: true,
    selection: useSelection.getState().isActive(),
    drill: useWindowState.getState().drill,
  });
  void flush();
}

const tplFocus = (): "name" | "body" | null => {
  const a = document.activeElement;
  if (!(a instanceof Element)) return null;
  if (a.closest(".tpl-name")) return "name";
  if (a.closest(".tpl-editor")) return "body";
  return null;
};

/** F4: stage the next fixture of `parityFixtures.json`, in file order. */
let fixtureAt = 0;
let lastFixture: { fixture: Fixture; node: string } | null = null;
async function stageFixture() {
  const fixture = FIXTURES[fixtureAt % FIXTURES.length];
  fixtureAt += 1;
  await resetContext();
  await sleep(60);
  const note = fixture.field === "note";
  const node = await stageRoot(fixture.kind, note ? "note" : fixture.text);
  if (!node) {
    spikeLog("fixture", { fixture: fixture.id, node: null, error: "could not stage" });
    void flush();
    return;
  }
  // The host's clock (the simulator shares the Mac's), for the pass's coalescing wait; the
  // record's own `t` stays the log's page clock (R2's minor: `t` is the log's).
  const wallMs = Date.now();
  lastFixture = { fixture, node };
  const [s, e] = fixture.caret;
  if (note) {
    // The row's note: set, then its textarea focused (the editor puts the caret at its end) and
    // the fixture's selection put in it.
    await api.setNote(node, fixture.text);
    await until(() => mirror.get(node)?.note === fixture.text, 120);
    useWindowState.getState().focusNode(node, "note");
    await until(() => {
      const ta = noteOf(node);
      return !!ta && document.activeElement === ta;
    });
    await frames(1);
    const ta = noteOf(node);
    ta?.setSelectionRange(s, e);
    await frames(1);
    spikeLog("fixture", {
      fixture: fixture.id,
      node,
      wallMs,
      field: "note",
      text: ta ? ta.value : null,
      sel: ta ? [ta.selectionStart, ta.selectionEnd] : null,
      active: describe(document.activeElement),
    });
    void flush();
    return;
  }
  useWindowState.getState().focusNode(node, "main", { type: "at", offset: s });
  await until(() => {
    const el = editorOf(node);
    return !!el && document.activeElement === el;
  });
  const el = editorOf(node);
  if (el && e !== s) setSelectionOffsets(el, s, e);
  await frames(1);
  const sel = el ? selectionOffsets(el) : null;
  spikeLog("fixture", {
    fixture: fixture.id,
    node,
    wallMs,
    text: el ? serializeEditor(el) : null,
    sel: sel ? [sel.start, sel.end] : null,
    active: describe(document.activeElement),
  });
  void flush();
}

/** F5: where to click character k = ⌊len/2⌋ of the last fixture's STATIC text — its left edge
 * plus 1 px (a point inside a glyph resolves to the nearer boundary; R2: parity-phase2 13). */
function aimFixture() {
  const f = lastFixture;
  const row = f ? document.querySelector(`.node-row[data-node-id="${CSS.escape(f.node)}"]`) : null;
  const stat = row?.querySelector<HTMLElement>(".node-text-static") ?? null;
  const text = f ? (mirror.get(f.node)?.text ?? "") : "";
  const k = Math.floor(text.length / 2);
  let point: { x: number; y: number; rect: { x: number; y: number; w: number; h: number } } | null = null;
  if (stat) {
    const walker = document.createTreeWalker(stat, NodeFilter.SHOW_TEXT);
    let left = k;
    while (walker.nextNode()) {
      const t = walker.currentNode as Text;
      const len = t.data.length;
      if (left < len) {
        const r = document.createRange();
        r.setStart(t, left);
        r.setEnd(t, left + 1);
        const b = r.getClientRects()[0] ?? r.getBoundingClientRect();
        point = {
          x: Math.round((b.left + 1) * 10) / 10,
          y: Math.round((b.top + b.height / 2) * 10) / 10,
          rect: { x: Math.round(b.left), y: Math.round(b.top), w: Math.round(b.width), h: Math.round(b.height) },
        };
        break;
      }
      left -= len;
    }
  }
  spikeLog("aim", { fixture: f?.fixture.id ?? null, node: f?.node ?? null, k, static: !!stat, ...(point ?? { x: null, y: null }) });
  void flush();
}

/** F6: WebKit's own undo at the focused element — what the app itself never does on mobile —
 * so the check sees where UIKit's undo goes. */
function webkitUndo() {
  let sent = false;
  let error: string | null = null;
  try {
    sent = document.execCommand("undo");
  } catch (e) {
    error = String(e);
  }
  spikeLog("history", { sent, error, active: describe(document.activeElement) });
  void flush();
}

/** F3: the next of `actionSteps` — a UIKit action sent through the debug-only
 * `spike_send_action` (registered by Phase 3's native half; until then it answers an error).
 * `action-begin` comes first, so a step's records are judged from it to the next step's. */
let actionAt = 0;
async function sendAction() {
  const s = ACTION_STEPS[actionAt % ACTION_STEPS.length];
  actionAt += 1;
  spikeLog("action-begin", { step: s.step });
  let sent = false;
  let error: string | null = null;
  const active = describe(document.activeElement);
  try {
    sent = await invoke<boolean>("spike_send_action", {
      action: s.action,
      sender: s.sender,
      command: s.command ?? null,
      step: s.step,
    });
  } catch (e) {
    error = String(e);
  }
  spikeLog("action", { step: s.step, action: s.action, sender: s.sender, command: s.command ?? null, sent, error, active });
  void flush();
}

/** F10's `edit`: the editing state, text and ranges of FIXTURE nodes only. */
async function editState() {
  const ws = useWindowState.getState();
  const a = document.activeElement;
  const ed = a instanceof HTMLElement && a.classList.contains("node-editor") ? a : null;
  const focusId = ws.focusId;
  const rec = focusId ? mirror.get(focusId) : undefined;
  // The node reported: the focused one, else the last staged fixture.
  const nodeId = focusId ?? lastFixture?.node ?? null;
  const shown = nodeId && FIXTURE_NODES.has(nodeId) ? mirror.get(nodeId) : undefined;
  const sel = ed ? selectionOffsets(ed) : null;
  // A note fixture's textarea: its value is the store's note once the edit lands.
  const ta = a instanceof HTMLTextAreaElement && a.classList.contains("note-textarea") && focusId && FIXTURE_NODES.has(focusId) ? a : null;
  const vv = window.visualViewport;
  const draft = useTemplateEditor.getState().draft;
  const body = document.querySelector<HTMLElement>(".tpl-editor");
  const name = document.querySelector<HTMLInputElement>(".tpl-name");
  const ours = !!draft && draft.epoch === harnessSheet;
  let native: unknown;
  try {
    native = await invoke("spike_input_state");
  } catch (e) {
    native = { error: String(e) };
  }
  return {
    fixture: lastFixture?.fixture.id ?? null,
    fixtureNode: lastFixture?.node ?? null,
    focusId,
    node: shown ? nodeId : null,
    field: ws.focusField,
    kind: rec?.kind ?? null,
    len: rec ? rec.text.length : null,
    text: shown ? shown.text : null,
    domText: ed && focusId && FIXTURE_NODES.has(focusId) ? serializeEditor(ed) : null,
    bold: shown ? shown.boldRanges : null,
    italic: shown ? shown.italicRanges : null,
    underline: shown ? shown.underlineRanges : null,
    done: shown ? shown.isCompleted : null,
    sel: sel ? [sel.start, sel.end] : null,
    note: shown ? shown.note : null,
    noteDom: ta ? ta.value : null,
    noteSel: ta ? [ta.selectionStart, ta.selectionEnd] : null,
    fontSize: ws.fontSize,
    drill: ws.drill,
    collapsedCount: ws.collapsed.size,
    paneOpen: ws.focusPaneExpanded,
    selection: useSelection.getState().isActive(),
    vvh: vv ? Math.round(vv.height * 10) / 10 : null,
    ih: window.innerHeight,
    vvTop: vv ? Math.round(vv.offsetTop * 10) / 10 : null,
    scrollY: window.scrollY,
    active: describe(a),
    tpl: {
      open: !!draft,
      focused: tplFocus(),
      nameLen: name ? name.value.length : null,
      bodyLen: body ? serializeEditor(body).length : null,
      body: ours && body ? serializeEditor(body) : null,
      harness: ours,
    },
    native,
  };
}

// ---- Phase 12 (the soft keyboard): the command channel, the stagings, the probe strip --------
//
// The Phase 12 check (`scripts/sim-phase12-check.sh`) drives the harness by DARWIN notification
// (`notifyutil -p com.ryandiv.promptflow-mobile.spike.<cmd>`), never a key: a HID key event may
// switch the simulator into hardware-keyboard mode, which is the one thing a soft-keyboard check
// must not do. Native code (`platform/ios.rs` `install_spike_notify`, debug builds with the spike
// harness on) observes only `keyboard_model::SPIKE_NOTIFY`'s names and hands each but
// `keyboard_model::NATIVE_NOTIFY`'s (`kb-nudge`, `kb-bar`, `kb-bar-off`, `kb-hold`, `kb-release`,
// `kb-gc-none`, `kb-gc-real`, which it runs itself) to the page as `spike://cmd {cmd}`; every one has its `case` below (cargo
// pins it). Each logs `cmd` when it arrives and `staged` (with what it read) when it is done. The
// staged nodes are named `p12`, `p12-0` … `p12-39` (and `p12p`, the prompt) by their TEXT, and
// F10's `p12` maps each name to its node — ids and lengths, never another node's text.

/** `keyboard_model::KB_NUDGE_PT` — `kb-nudge`'s growth of the keyboard's frame, in pt (cargo
 * pins the two together). */
const KB_NUDGE_PT = 60;

/** The staged nodes by name. */
const P12 = new Map<string, string>();
const p12Id = (name: string) => {
  const id = P12.get(name);
  return id && mirror.get(id) ? id : null;
};

const scroller = () => document.querySelector<HTMLElement>(".outline-scroll");

/** Scroll the outline to the end of its range, until it stays there (the virtualizer measures
 * rows as they mount, so the range settles over a few frames). */
async function scrollOutlineToEnd() {
  const sc = scroller();
  if (!sc) return;
  let last = -1;
  for (let i = 0; i < 40; i++) {
    const max = sc.scrollHeight - sc.clientHeight;
    sc.scrollTop = max;
    await frames(2);
    if (Math.abs(sc.scrollTop - last) < 1 && Math.abs(sc.scrollTop - (sc.scrollHeight - sc.clientHeight)) < 1) return;
    last = sc.scrollTop;
  }
}

/** Scroll the outline back to the top of its range, until it stays there — group isolation's
 * `unstage` (the phone check, Phase 13 C2). An earlier group's `stage-bottom` leaves the outline at
 * the end of the demo seed's ~300,000 px range, which finger drags cannot climb: each drag's lift
 * flings it, and iOS spends the next touch on stopping that scroll instead of handing it to the page
 * (C2's first run lost the `swipe` group's glyph tap and the `touch` group's rows that way). */
async function scrollOutlineToTop() {
  const sc = scroller();
  if (!sc) return;
  for (let i = 0; i < 40; i++) {
    sc.scrollTop = 0;
    await frames(2);
    if (sc.scrollTop < 1) return;
  }
}

/** Scroll the outline so `id`'s row top sits `margin` px below the scroller's top. */
async function scrollRowToTop(id: string, margin = 60) {
  const sc = scroller();
  if (!sc) return;
  for (let i = 0; i < 20; i++) {
    const row = document.querySelector(`.node-row[data-node-id="${CSS.escape(id)}"]`);
    if (!row) {
      // Not mounted: walk toward it from the end of the range.
      sc.scrollTop -= sc.clientHeight / 2;
      await frames(2);
      continue;
    }
    const d = row.getBoundingClientRect().top - (sc.getBoundingClientRect().top + margin);
    if (Math.abs(d) < 1) return;
    sc.scrollTop += d;
    await frames(2);
  }
}

/** The staged facts every `staged` record carries. */
function stagedFacts() {
  const ws = useWindowState.getState();
  const sc = scroller();
  return { focusId: ws.focusId, active: describe(document.activeElement), scrollTop: sc ? Math.round(sc.scrollTop) : null, nodes: Object.fromEntries([...P12].map(([k, v]) => [k, v])) };
}

/** A fresh `p12` subtree (the last root): the old one deleted, then `p12` and its 40 plain
 * children `p12-0` … `p12-39`, expanded. */
async function freshP12(): Promise<string | null> {
  const old = P12.get("p12");
  P12.clear();
  siblingEditor = null;
  if (old) await deleteIfThere(old);
  const root = (await api.appendRoot("bulletPoint")).newNode;
  if (!root) return null;
  FIXTURE_NODES.add(root);
  P12.set("p12", root);
  await api.setText(root, "p12", [], [], []);
  for (let i = 0; i < 40; i++) {
    const id = (await api.appendChild(root, "bulletPoint")).newNode;
    if (!id) return null;
    FIXTURE_NODES.add(id);
    P12.set(`p12-${i}`, id);
    await api.setText(id, `p12-${i}`, [], [], []);
  }
  await landed(P12.get("p12-39")!, "p12-39");
  useWindowState.getState().setCollapsed(root, false);
  await frames(2);
  return root;
}

/** `stage-bottom`: the window put back, nothing focused, a fresh `p12` subtree at the END of the
 * outline, scrolled to the end of its range so `p12-39` is the last row on screen. */
async function stageBottom() {
  hideProbe();
  await resetContext();
  await sleep(60);
  const root = await freshP12();
  await scrollOutlineToEnd();
  spikeLog("staged", { cmd: "stage-bottom", ok: !!root, ...stagedFacts() });
}

/** `stage-prompt`: a prompt `p12p` of six lines, the last child of `p12` (staged first if it is
 * not there), at the end of the outline's range. */
async function stagePrompt() {
  await resetContext();
  if (!p12Id("p12")) await freshP12();
  const root = p12Id("p12");
  const old = P12.get("p12p");
  if (old) await deleteIfThere(old);
  P12.delete("p12p");
  const id = root ? (await api.appendChild(root, "promptDraft")).newNode : null;
  if (id) {
    FIXTURE_NODES.add(id);
    P12.set("p12p", id);
    const text = ["line 1", "line 2", "line 3", "line 4", "line 5", "line 6"].join("\n");
    await api.setText(id, text, [], [], []);
    await landed(id, text);
  }
  await scrollOutlineToEnd();
  spikeLog("staged", { cmd: "stage-prompt", ok: !!id, ...stagedFacts() });
}

/** `stage-select`: `p12-37`'s text `hello world`; once a FINGER has focused it (a programmatic
 * focus raises no keyboard) — waited for up to 20 s, outside the command chain — [0, 5] selected. */
async function stageSelect() {
  if (!p12Id("p12-37")) await freshP12();
  const id = p12Id("p12-37");
  if (!id) {
    spikeLog("staged", { cmd: "stage-select", ok: false, ...stagedFacts() });
    return;
  }
  await api.setText(id, "hello world", [], [], []);
  await landed(id, "hello world");
  spikeLog("staged", { cmd: "stage-select", ok: true, waiting: true, ...stagedFacts() });
  void flush();
  void (async () => {
    const focused = await until(() => {
      const el = editorOf(id);
      return !!el && document.activeElement === el;
    }, 1200);
    const el = editorOf(id);
    if (focused && el) setSelectionOffsets(el, 0, 5);
    await frames(2);
    spikeLog("staged", { cmd: "stage-select", ok: focused, selected: selRecord(describe(document.activeElement), editableSelection()), ...stagedFacts() });
    void flush();
  })();
}

/** `stage-note`: `p12-36` given a note TALLER than the outline's box — max(60, ⌈1.5 × the
 * scroller's height ÷ the static note's line height⌉) lines `n1` … — and the outline scrolled so
 * its first lines are on screen. */
async function stageNote() {
  await resetContext();
  if (!p12Id("p12-36")) await freshP12();
  const id = p12Id("p12-36");
  const sc = scroller();
  if (!id || !sc) {
    spikeLog("staged", { cmd: "stage-note", ok: false, ...stagedFacts() });
    return;
  }
  const lines = (n: number) => Array.from({ length: n }, (_, i) => `n${i + 1}`).join("\n");
  let n = 60;
  await api.setNote(id, lines(n));
  await until(() => mirror.get(id)?.note === lines(n), 120);
  await scrollRowToTop(id);
  const stat = document.querySelector<HTMLElement>(`.node-row[data-node-id="${CSS.escape(id)}"] .node-note-static`);
  const L = stat ? parseFloat(getComputedStyle(stat).lineHeight) : NaN;
  const want = Number.isFinite(L) && L > 0 ? Math.max(60, Math.ceil((1.5 * sc.clientHeight) / L)) : 60;
  if (want > n) {
    n = want;
    await api.setNote(id, lines(n));
    await until(() => mirror.get(id)?.note === lines(n), 120);
  }
  await scrollRowToTop(id);
  const noteBox = document.querySelector(`.node-row[data-node-id="${CSS.escape(id)}"] .node-note-static`)?.getBoundingClientRect();
  spikeLog("staged", {
    cmd: "stage-note",
    ok: true,
    lines: n,
    lineHeight: Number.isFinite(L) ? Math.round(L * 10) / 10 : null,
    note: noteBox ? { x: Math.round(noteBox.left), y: Math.round(noteBox.top), w: Math.round(noteBox.width), h: Math.round(noteBox.height) } : null,
    box: Math.round(sc.clientHeight),
    ...stagedFacts(),
  });
}

/** `stage-sheet`: the template sheet opened as the Templates menu's New opens it (the step then
 * taps its body). */
async function stageSheet() {
  await resetContext();
  useTemplateEditor.getState().openNew();
  await until(() => !!document.querySelector(".tpl-sheet"), 120);
  await frames(2);
  const body = document.querySelector(".tpl-editor")?.getBoundingClientRect();
  spikeLog("staged", {
    cmd: "stage-sheet",
    ok: !!body,
    body: body ? { x: Math.round(body.left), y: Math.round(body.top), w: Math.round(body.width), h: Math.round(body.height) } : null,
    ...stagedFacts(),
  });
}

/** `stage-nudge` (portrait): with the focused row's caret placed, the outline scrolled so the
 * caret line's BOTTOM sits at `band − 1.5 × KB_NUDGE_PT`, where `band = innerHeight − height` (the
 * last `kb` record's) is the top of the strip WebKit treats as covered — the middle of the only
 * window in which WebKit reveals once our handler has shortened the frame (design-p12 §4.7). A
 * programmatic `scrollTop` raises no keyboard change, resize or `selectionchange`. `unstageable`
 * when the target is above the box's top plus a line, or the scroll could not reach it. */
async function stageNudge() {
  const kb = lastKeyboard;
  const sc = scroller();
  const before = caretBox();
  const out = (extra: Record<string, unknown>) => spikeLog("staged", { cmd: "stage-nudge", ...extra, ...stagedFacts() });
  if (!kb || !(kb.height > 0) || !sc || !before) {
    out({ ok: false, unstageable: true, why: !kb || !(kb.height > 0) ? "no keyboard" : !sc ? "no outline" : "no caret" });
    return;
  }
  const band = window.innerHeight - kb.height;
  const target = band - 1.5 * KB_NUDGE_PT;
  sc.scrollTop += before.bottom - target;
  await frames(2);
  const after = caretBox();
  const box = sc.getBoundingClientRect();
  const editor = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const line = editor ? parseFloat(getComputedStyle(editor).lineHeight) || 25 : 25;
  const reached = !!after && Math.abs(after.bottom - target) <= 2;
  const unstageable = target < box.top + line || !reached;
  out({ ok: !unstageable, unstageable, band, target, caretBottom: after?.bottom ?? null, line: Math.round(line * 10) / 10, boxTop: Math.round(box.top) });
}

/** How many children `stage-sibling` gives `p12-38` — far more than the virtualizer's overscan
 * (14 rows each side), so Move Down on `p12-37` carries it out of the rendered window. */
const SIBLING_CHILDREN = 40;
/** The editor `stage-sibling` saw a finger focus: F10's `p12.kept` says whether it is still in the
 * document and still the focused element. */
let siblingEditor: HTMLElement | null = null;

/** `stage-sibling` (review R10's simulator step): the window put back, nothing focused, a fresh
 * `p12` subtree whose `p12-38` has `SIBLING_CHILDREN` children `p12-38-0` …, expanded, and the
 * outline scrolled so `p12-37`'s row top sits 60% of the way down the box — low, but above where
 * the soft keyboard a finger raises will reach (on the 13-inch iPad the box is 44–1324 and the
 * keyboard's top 979), so the keyboard's show scrolls nothing and leaves the row mounted: a row the
 * keyboard covers is lifted by the caret follow, and on a build without `focusKeep` that resize and
 * scroll alone remounted its editor (measured: a hide and a show, the caret back at the tap's
 * offset), before any toolbar key. Once a FINGER
 * has focused `p12-37` (waited for up to 20 s, outside the command chain, as `stage-select` does)
 * the caret is put at 4 and that editor remembered (`p12.kept`), and a second record says so. Move
 * Down then carries the row past 41 rows; on mobile OutlineView keeps the focused row mounted
 * (`focusKeep`), so the SAME editor stays focused. */
async function stageSibling() {
  hideProbe();
  await resetContext();
  await sleep(60);
  const root = await freshP12();
  const id = p12Id("p12-37");
  const sib = p12Id("p12-38");
  const fail = (why: string) => spikeLog("staged", { cmd: "stage-sibling", ok: false, why, ...stagedFacts() });
  if (!root || !id || !sib) return fail("no p12");
  let last: string | null = null;
  for (let i = 0; i < SIBLING_CHILDREN; i++) {
    const c = (await api.appendChild(sib, "bulletPoint")).newNode;
    if (!c) return fail("no child");
    FIXTURE_NODES.add(c);
    P12.set(`p12-38-${i}`, c);
    await api.setText(c, `p12-38-${i}`, [], [], []);
    last = c;
  }
  if (!last || !(await landed(last, `p12-38-${SIBLING_CHILDREN - 1}`))) return fail("children never landed");
  useWindowState.getState().setCollapsed(sib, false);
  await frames(2);
  await scrollOutlineToEnd();
  const sc = scroller();
  if (!sc) return fail("no outline");
  await scrollRowToTop(id, Math.round(sc.clientHeight * 0.6));
  const row = document.querySelector(`.node-row[data-node-id="${CSS.escape(id)}"]`)?.getBoundingClientRect();
  const box = sc.getBoundingClientRect();
  spikeLog("staged", {
    cmd: "stage-sibling",
    ok: !!row,
    waiting: true,
    children: SIBLING_CHILDREN,
    expanded: !useWindowState.getState().collapsed.has(sib),
    row: row ? { y: Math.round(row.top), h: Math.round(row.height) } : null,
    box: { top: Math.round(box.top), bottom: Math.round(box.bottom) },
    ...stagedFacts(),
  });
  void flush();
  void (async () => {
    const focused = await until(() => {
      const el = editorOf(id);
      return !!el && document.activeElement === el;
    }, 1200);
    const el = editorOf(id);
    if (focused && el) {
      setSelectionOffsets(el, 4, 4);
      siblingEditor = el;
    }
    await frames(2);
    spikeLog("staged", { cmd: "stage-sibling", ok: focused, caret: selRecord(describe(document.activeElement), editableSelection()), ...stagedFacts() });
    void flush();
  })();
}

/** `remote-edit`: "XY" inserted at offset 0 of `p12-37`'s text by the HARNESS (`api.setText`, so
 * RowEditor's `pendingSent` never holds it — exactly how a peer's delta looks to the editor), its
 * style runs shifted with it. */
async function remoteEdit() {
  const id = p12Id("p12-37");
  const rec = id ? mirror.get(id) : undefined;
  if (!id || !rec) {
    spikeLog("staged", { cmd: "remote-edit", ok: false, ...stagedFacts() });
    return;
  }
  const shift = (rs: number[]) => rs.map((v, i) => (i % 2 === 0 ? v + 2 : v));
  const text = `XY${rec.text}`;
  await api.setText(id, text, shift(rec.boldRanges), shift(rec.italicRanges), shift(rec.underlineRanges));
  await landed(id, text);
  await frames(2);
  spikeLog("staged", { cmd: "remote-edit", ok: true, textLen: text.length, sel: selRecord(describe(document.activeElement), editableSelection()), ...stagedFacts() });
}

// The probe strip: a fixed harness element OUTSIDE the spike panel (so `fold` never hides it), just
// under the TopBar at the right, clear of the rows' text: the soft probe's control <input>, or P4's
// two visible buttons — one whose mousedown is prevented, one with nothing prevented — each tapped
// by a REAL finger (a programmatic click() dispatches no mousedown, so the two could not differ).
let probe: { strip: HTMLDivElement; input: HTMLInputElement; prevented: HTMLButtonElement; plain: HTMLButtonElement } | null = null;
function probeStrip() {
  if (probe) return probe;
  const strip = document.createElement("div");
  strip.className = "spk-probe";
  strip.hidden = true;
  const input = document.createElement("input");
  input.type = "text";
  input.className = "spk-control-input";
  input.setAttribute("aria-label", "Control input");
  const button = (cls: string, label: string, kind: "prevented" | "plain") => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = `spk-p4-btn ${cls}`;
    b.textContent = label;
    b.setAttribute("aria-label", kind === "prevented" ? "Probe: mousedown prevented" : "Probe: nothing prevented");
    // The caret-keeping rule under test is the MOUSEDOWN's (Phase 10: no pointer event prevented).
    if (kind === "prevented") b.addEventListener("mousedown", (e) => e.preventDefault());
    b.addEventListener("click", () => {
      spikeLog("p4", { p4: kind, active: describe(document.activeElement), focusId: useWindowState.getState().focusId });
      void flush();
    });
    return b;
  };
  const prevented = button("spk-p4-prevented", "P", "prevented");
  const plain = button("spk-p4-plain", "N", "plain");
  strip.append(input, prevented, plain);
  document.body.appendChild(strip);
  probe = { strip, input, prevented, plain };
  return probe;
}
function showProbe(which: "input" | "buttons") {
  const p = probeStrip();
  p.input.hidden = which !== "input";
  p.prevented.hidden = which !== "buttons";
  p.plain.hidden = which !== "buttons";
  p.strip.hidden = false;
}
function hideProbe() {
  if (probe) probe.strip.hidden = true;
}

/** P4's keys, each dispatched at the focused element as one untrusted keydown — what a toolbar
 * button will do (design-p12 §8.3 P4: is the soft keyboard kept across the focus change?). */
const P4_KEYS: Record<string, NativeKey> = {
  "p4-enter": ENTER_KEY,
  "p4-backspace-empty": { key: "Backspace", code: "Backspace", meta: false, shift: false, alt: false, ctrl: false },
  "p4-tab": { key: "Tab", code: "Tab", meta: false, shift: false, alt: false, ctrl: false },
  "p4-alt-down": { key: "ArrowDown", code: "ArrowDown", meta: false, shift: false, alt: true, ctrl: false },
  "p4-cmd2": { key: "2", code: "Digit2", meta: true, shift: false, alt: false, ctrl: false },
  "p4-back": { key: "[", code: "BracketLeft", meta: true, shift: false, alt: false, ctrl: false },
};

async function p4Key(cmd: string) {
  const ws = useWindowState.getState();
  const before = { focusId: ws.focusId, active: describe(document.activeElement) };
  // Backspace on an EMPTY row: the focused row is emptied first (through the store, no focus change).
  if (cmd === "p4-backspace-empty" && ws.focusId && (mirror.get(ws.focusId)?.text ?? "") !== "") {
    const id = ws.focusId;
    await api.setText(id, "", [], [], []);
    await landed(id, "");
    await until(() => {
      const el = editorOf(id);
      return !!el && serializeEditor(el) === "";
    });
  }
  let prevented: boolean | null = null;
  if (cmd === "p4-drill") {
    // The glyph's drill, as a tap on a bullet's glyph runs it (a live edit keeps its caret, in the zoomed row).
    if (ws.focusId) drillInto(ws.focusId);
  } else {
    prevented = dispatchKey(P4_KEYS[cmd], "synthetic");
  }
  spikeLog("p4", { cmd, prevented, before });
  void flush();
  await sleep(700);
  spikeLog("p4-after", { cmd, focusId: useWindowState.getState().focusId, active: describe(document.activeElement), drill: useWindowState.getState().drill });
}

/** F10's `p12`: each staged node by name — its id, parent's name, kind, completion, text length and
 * style runs, and its note's length; the focused editable's selection (offsets); the probe strip's
 * rects (null while it is hidden), which the check aims its taps from; the TopBar's rect (a root pan
 * moves it); each keyboard-toolbar and selection-bar button by its action, with whether a tap at its
 * centre lands on it; the last keyboard payload; and `kept`, the editor `stage-sibling` saw a finger
 * focus (review R10) — still in the document, still the focused element, and its caret's offsets. */
function p12State() {
  const byId = new Map([...P12].map(([k, v]) => [v, k]));
  const nodes: Record<string, unknown> = {};
  for (const [name, id] of P12) {
    const r = mirror.get(id);
    if (!r) continue;
    nodes[name] = {
      id,
      parent: r.parent ? (byId.get(r.parent) ?? r.parent) : null,
      kind: r.kind,
      completed: r.isCompleted,
      textLen: r.text.length,
      noteLen: r.note.length,
      bold: r.boldRanges,
      italic: r.italicRanges,
      underline: r.underlineRanges,
    };
  }
  const rect = (el: HTMLElement | null | undefined) => {
    if (!el || el.hidden) return null;
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) };
  };
  const buttons = (attr: "kbAction" | "selAction", sel: string) => {
    const out: Record<string, unknown> = {};
    for (const b of document.querySelectorAll<HTMLElement>(sel)) {
      const r = b.getBoundingClientRect();
      const at = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      out[b.dataset[attr] ?? "?"] = {
        x: Math.round(r.left),
        y: Math.round(r.top),
        w: Math.round(r.width),
        h: Math.round(r.height),
        hit: !!at && (at === b || b.contains(at)),
        disabled: b.getAttribute("aria-disabled") === "true" || b.hasAttribute("disabled"),
      };
    }
    return out;
  };
  return {
    nodes,
    sel: selRecord(describe(document.activeElement), editableSelection()),
    probe: probe && !probe.strip.hidden ? { input: rect(probe.input), prevented: rect(probe.prevented), plain: rect(probe.plain) } : null,
    topbar: rect(document.querySelector<HTMLElement>(".topbar")),
    kbButtons: buttons("kbAction", ".kb-bar [data-kb-action]"),
    selButtons: buttons("selAction", "[data-selection-bar] [data-sel-action]"),
    kb: lastKeyboard,
    kept: siblingEditor
      ? { connected: siblingEditor.isConnected, active: document.activeElement === siblingEditor, caret: siblingEditor.isConnected ? selectionOffsets(siblingEditor) : null }
      : null,
  };
}

// ---- Phase 13 (the iPhone): the phone check's commands and F10's `phone` -----------------------
//
// `scripts/sim-phone-check.sh` (design-p13 §4.6, §8.2) drives the page through the same notify
// channel — twelve names more in `keyboard_model::SPIKE_NOTIFY`, every one the page's — and reads
// F10's `phone`: rects, numbers, ids and the app's own labels, never a row's text or a field's value.

/** `safe`: the debug-only `spike_safe` (UIKit's insets, frame, orientation, masks, status bar, scene
 * and first responder; since Phase 15 the status bar's whole frame, the window's interface
 * orientation, the size classes, `verticalBarEdge` and the root scroll view — D15.9), logged as a
 * `safe` record with the page's own size beside it and `mqWider`: whether `(min-width: <innerWidth +
 * 1>px)` matches — false when the page's media queries follow the PAGE, true if they followed the
 * wider window (the Duo's 466 over a 382 page). `from` says who asked: the check's command, or the
 * page itself after a settled resize. */
let lastSafe: Record<string, unknown> | null = null;
async function logSafe(from: "cmd" | "settle") {
  try {
    const native = await invoke<Record<string, unknown>>("spike_safe");
    lastSafe = native;
    const mqWider = window.matchMedia(`(min-width: ${window.innerWidth + 1}px)`).matches;
    spikeLog("safe", safeRecord({ ...native, mqWider }, from, window.innerWidth, window.innerHeight));
  } catch (e) {
    spikeLog("safe", { from, error: String(e) });
  }
  void flush();
}

/** While the harness is on, a `safe` record 300 ms after every settled resize (`RESIZE_SETTLE_MS`
 * after the last `resize`), so a device run with no host trigger (gate 5a) still has one. Mobile
 * only: `spike_safe` exists only in a debug iOS build. */
function installSelfSafe() {
  if (document.documentElement.dataset.platform !== "mobile") return;
  let timer: ReturnType<typeof setTimeout> | null = null;
  window.addEventListener("resize", () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      void logSafe("settle");
    }, RESIZE_SETTLE_MS + 300);
  });
}

/** `stage-calibrate`: `.spk-cal`, a full-page transparent overlay at z 9998 that records nothing
 * itself (the recorder's pointerdown names it, `TAP_TARGETS`), prevents its own mousedown so a
 * calibration never blurs a focused field, and does nothing else. `unstage` removes it. */
let calOverlay: HTMLDivElement | null = null;
function showCal() {
  if (calOverlay) return;
  const el = document.createElement("div");
  el.className = "spk-cal";
  el.addEventListener("mousedown", (e) => e.preventDefault());
  document.body.appendChild(el);
  calOverlay = el;
}
function hideCal() {
  calOverlay?.remove();
  calOverlay = null;
}

/** `drill-deep`: drill into the demo seed's deepest node that has text — the TopBar's drilled state
 * (‹ › ⌂ and the title) at its longest. By structure; its text is never logged. */
function drillDeep(): { id: string | null; depth: number } {
  let best: { id: string | null; depth: number } = { id: null, depth: -1 };
  const walk = (parent: string | null, depth: number) => {
    for (const id of mirror.childrenOf(parent)) {
      const r = mirror.get(id);
      if (!r || r.kind === "line") continue;
      if (r.text.trim() !== "" && depth > best.depth) best = { id, depth };
      walk(id, depth + 1);
    }
  };
  walk(null, 0);
  if (best.id) drillInto(best.id);
  return best;
}

/** A pinned member's target, as `FocusRow` has it: its current task (`walkCurrentTask(…).chain`'s
 * last id), the member itself when nothing is open under it. */
const targetOf = (id: string) => {
  const chain = walkCurrentTask(mirror, id).chain;
  return chain.length ? chain[chain.length - 1] : id;
};

/** `pin-members`: two demo rows pinned by STRUCTURE, never by text — the first root (its current
 * task an open grandchild, near the top once revealed) and the first open leaf under the LAST root
 * (its own target, far below). The first root is made a PROJECT and its child on the way to that task
 * a STAGE (the store's own `set_tracker_role`), so the task is a phase and the row draws its stage bar —
 * the Focus Pane draws one only for work inside a phase (Ryan, 2026-12-15); the leaf stays in none.
 * `pin-more`: twelve more roots, the second to the thirteenth, so fourteen members overflow the pane on
 * every phone (eight did while every row drew a stage bar; a row in no phase draws none). `unpin-members`: every pinned node unpinned. Each waits
 * for the store's delta and logs the ids it changed. */
async function pinMembers(which: "members" | "more"): Promise<string[]> {
  const roots = mirror.childrenOf(null).filter((id) => mirror.get(id)?.kind !== "line");
  let ids: string[] = [];
  if (which === "members") {
    const first = roots.find((id) => targetOf(id) !== id) ?? null;
    let leaf: string | null = null;
    const last = roots[roots.length - 1];
    const walk = (parent: string): boolean => {
      for (const id of mirror.childrenOf(parent)) {
        const r = mirror.get(id);
        if (!r || r.kind === "line" || r.isCompleted) continue;
        if (mirror.childrenOf(id).length === 0 && r.kind !== "promptDraft") {
          leaf = id;
          return true;
        }
        if (walk(id)) return true;
      }
      return false;
    };
    if (last) walk(last);
    ids = [first, leaf].filter((x): x is string => !!x);
  } else {
    ids = roots.slice(1, 13);
  }
  for (const id of ids) {
    if (!mirror.get(id)?.isHighlighted) await api.setHighlighted(id, true);
  }
  await until(() => ids.every((id) => mirror.get(id)?.isHighlighted === true), 120);
  if (which === "members" && ids.length > 0) {
    const chain = walkCurrentTask(mirror, ids[0]).chain;
    if (chain.length >= 2) {
      if (mirror.get(ids[0])?.trackerRole !== "project") await api.setTrackerRole(ids[0], "project");
      if (mirror.get(chain[0])?.trackerRole !== "stage") await api.setTrackerRole(chain[0], "stage");
      await until(() => mirror.get(ids[0])?.trackerRole === "project" && mirror.get(chain[0])?.trackerRole === "stage", 120);
    }
  }
  await frames(2);
  return ids;
}
async function unpinMembers(): Promise<string[]> {
  const ids = mirror.highlightedIds();
  for (const id of ids) await api.setHighlighted(id, false);
  await until(() => mirror.highlightedIds().length === 0, 120);
  await frames(2);
  return ids;
}

/** `viewport-375` / `viewport-restore`: Phase 2's `spike_viewport` without F8's key (no HID key is
 * sent once `hwkb:off` has run) — the frame clamped to 375 pt wide at the full height, or put back on
 * the superview's bounds and its flexible mask. Logged as F8's `viewport` record, named by `cmd`. */
async function viewportCmd(cmd: "viewport-375" | "viewport-restore") {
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
    frame = await invoke<[number, number]>("spike_viewport", cmd === "viewport-375" ? { width: 375 } : {});
  } catch (e) {
    error = String(e);
  }
  const didResize = await resized;
  await sleep(RESIZE_SETTLE_MS + 50);
  await frames(2);
  spikeLog("viewport", { cmd, asked: cmd === "viewport-375" ? [375, 0] : null, frame, error, resized: didResize, w: window.innerWidth, h: window.innerHeight });
}

/** F10's `phone` (design-p13 §4.6): what the phone check judges — the stamps and the page, the
 * TopBar, the keyboard bar's mode, the outline, the focus pane as the drawer it becomes (its state,
 * the shell, the pane, the scrim and each member with its target and rects), the rows on screen, the
 * two sheets and the pairing card, the focus, Phase 12's bottom bar and the last `spike_safe`
 * answer. Rects and numbers; the TopBar's buttons by their `aria-label`s; never a row's text.
 * Phase 15 (the Duo check, design-p15 §3): the two lines' stamps and live answers (`lines`), the
 * page's width variable (`pfVw`), the shell's position (the drawer is absolute, the in-grid sidebar
 * not) and the regular-width preference, the spike panel's and pill's rects, and a long NOTICE laid
 * out by the shipping `.app-notice` rule (a probe element, added and removed inside the dump — no
 * notice is shown), so the check can hold each inside [0, innerWidth]. Step 15.3 (the Duo check's
 * keep-state and keyboard-inner): the outline's top visible row and its offset from the outline's top
 * (`outlineTop`, the first row whose bottom is below it), the outline anchor's own state
 * (`anchor`, `lib/outlineAnchor.ts`), the outline's computed `overflow-anchor`, and each sheet's
 * identity (`sheetIds`: the same number while it is the same element — restyled in place across a
 * switch, never remounted). */
const elementIds = new WeakMap<Element, number>();
let elementSeq = 0;
const idOf = (el: Element | null | undefined): number | null => {
  if (!el) return null;
  let id = elementIds.get(el);
  if (id === undefined) {
    id = ++elementSeq;
    elementIds.set(el, id);
  }
  return id;
};
function phoneState() {
  const r1 = (n: number) => Math.round(n * 10) / 10;
  const rect = (el: Element | null | undefined) => {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r1(r.left), y: r1(r.top), w: r1(r.width), h: r1(r.height) };
  };
  const box = (el: HTMLElement | null | undefined) =>
    el
      ? { scrollTop: r1(el.scrollTop), scrollLeft: r1(el.scrollLeft), scrollHeight: el.scrollHeight, clientHeight: el.clientHeight, scrollWidth: el.scrollWidth, clientWidth: el.clientWidth, overflowY: getComputedStyle(el).overflowY }
      : null;
  const ws = useWindowState.getState();
  const root = document.documentElement;
  // 100vw / 100vh and the env() insets, as laid out now.
  const probe = document.createElement("div");
  probe.style.cssText =
    "position:fixed;left:0;top:0;width:100vw;height:100vh;visibility:hidden;pointer-events:none;padding:env(safe-area-inset-top,0px) env(safe-area-inset-right,0px) env(safe-area-inset-bottom,0px) env(safe-area-inset-left,0px);box-sizing:content-box";
  document.body.appendChild(probe);
  const pcs = getComputedStyle(probe);
  const vw100 = r1(parseFloat(pcs.width));
  const vh100 = r1(parseFloat(pcs.height));
  const env = { t: parseFloat(pcs.paddingTop), r: parseFloat(pcs.paddingRight), b: parseFloat(pcs.paddingBottom), l: parseFloat(pcs.paddingLeft) };
  probe.remove();
  const bar = document.querySelector<HTMLElement>(".topbar");
  const fitN = bar?.getAttribute("data-fit-n");
  const kbBar = document.querySelector<HTMLElement>(".kb-bar");
  const kbRow = kbBar?.querySelector<HTMLElement>(".strip-row");
  const sc = document.querySelector<HTMLElement>(".outline-scroll");
  const shell = document.querySelector<HTMLElement>(".focus-pane-shell");
  const pane = document.querySelector<HTMLElement>(".focus-pane");
  const scrim = document.querySelector<HTMLElement>(".focus-scrim");
  const settings = document.querySelector<HTMLElement>(".settings-panel");
  const sheet = document.querySelector<HTMLElement>(".tpl-sheet");
  const body = document.querySelector<HTMLElement>(".tpl-body");
  const pair = document.querySelector<HTMLElement>(".pair-screen");
  const name = document.querySelector<HTMLInputElement>(".tpl-name");
  const rows: Record<string, unknown>[] = [];
  const view = sc?.getBoundingClientRect();
  for (const row of document.querySelectorAll<HTMLElement>(".node-row[data-node-id]")) {
    const b = row.getBoundingClientRect();
    if (!view || b.bottom <= view.top || b.top >= view.bottom || b.height === 0) continue;
    const id = row.dataset.nodeId ?? "";
    const rec = mirror.get(id);
    rows.push({ id, top: r1(b.top), bottom: r1(b.bottom), x: r1(b.left), w: r1(b.width), text: rect(row.querySelector(".node-text-wrap")), glyph: rect(row.querySelector(".glyph-slot")), pinned: !!rec?.isHighlighted, noted: !!rec && rec.note !== "", children: mirror.childrenOf(id).length, kind: rec?.kind ?? null });
  }
  const bottomBar = parseFloat(getComputedStyle(root).getPropertyValue("--pf-bottom-bar")) || 0;
  const top = view ? [...rows].sort((a, b) => (a.top as number) - (b.top as number)).find((r) => (r.bottom as number) > view.top + 0.5) : undefined;
  const outlineTop = top && view ? { id: top.id as string, offset: r1((top.top as number) - view.top), h: r1((top.bottom as number) - (top.top as number)) } : null;
  // A long notice (the pairing refusal's length) laid out by the shipping rule, then removed.
  const noticeProbe = document.createElement("div");
  noticeProbe.className = "app-notice";
  noticeProbe.style.visibility = "hidden";
  noticeProbe.textContent = "A pairing code goes in Settings ▸ Sync's pairing field — it was not pasted here, so nothing was written to this row.";
  document.body.appendChild(noticeProbe);
  const notice = rect(noticeProbe);
  noticeProbe.remove();
  return {
    idiom,
    widthClass: widthClass(),
    lines: { width: root.dataset.width ?? null, sheetWidth: root.dataset.sheetWidth ?? null, overlay: phonePaneOverlay(), full: phoneFullSheets() },
    pfVw: root.style.getPropertyValue("--pf-vw") || null,
    notice,
    spike: { panel: rect(document.querySelector(".spk-panel")), pill: rect(document.querySelector(".spk-pill")) },
    dock: ws.focusPaneLayout,
    inner: { w: window.innerWidth, h: window.innerHeight },
    vvScale: window.visualViewport ? window.visualViewport.scale : null,
    vw100,
    vh100,
    env,
    wcLeft: parseFloat(root.style.getPropertyValue("--pf-wc-left")) || 0,
    font: ws.fontSize,
    drill: ws.drill,
    topbar: bar
      ? {
          rect: rect(bar),
          scrollWidth: bar.scrollWidth,
          clientWidth: bar.clientWidth,
          fitN: fitN == null ? null : Number(fitN),
          fontSize: parseFloat(getComputedStyle(bar).fontSize),
          buttons: [...bar.querySelectorAll<HTMLElement>(".bar-btn")].map((b) => ({ label: b.getAttribute("aria-label") ?? b.getAttribute("title") ?? "", rect: rect(b) })),
        }
      : null,
    strip: kbBar ? { mode: kbBar.dataset.mode ?? null, rect: rect(kbBar), row: box(kbRow) } : null,
    outline: sc ? { rect: rect(sc), clientH: sc.clientHeight, rowH: rows.length ? r1((rows[0].bottom as number) - (rows[0].top as number)) : null, scrollTop: r1(sc.scrollTop) } : null,
    drawer: {
      open: ws.focusPaneExpanded,
      width: ws.focusSidebarWidth,
      regularOpen: ws.paneRegularOpen,
      position: shell ? getComputedStyle(shell).position : null,
      shell: rect(shell),
      pane: pane ? { rect: rect(pane), scrollTop: r1(pane.scrollTop), scrollHeight: pane.scrollHeight, clientHeight: pane.clientHeight } : null,
      scrim: scrim ? { rect: rect(scrim), opacity: Number(getComputedStyle(scrim).opacity), visibility: getComputedStyle(scrim).visibility } : null,
      grip: rect(shell?.querySelector(".focus-resize-handle")),
      members: [...document.querySelectorAll<HTMLElement>(".focus-row")].map((m) => {
        const id = m.dataset.id ?? "";
        return {
          id,
          target: targetOf(id),
          title: rect(m.querySelector(".focus-content")),
          disc: rect(m.querySelector(".focus-index")),
          handle: rect(m.querySelector(".focus-handle")),
          stages: [...m.querySelectorAll(".focus-stage")].map((s) => rect(s)),
        };
      }),
    },
    rowsOnScreen: rows,
    outlineTop,
    anchor: anchorStats(),
    overflowAnchor: sc ? (getComputedStyle(sc).getPropertyValue("overflow-anchor") || null) : null,
    sheetIds: { tpl: idOf(sheet), settings: idOf(settings) },
    sheets: {
      settings: rect(settings),
      settingsBox: box(settings),
      settingsClose: rect(settings?.querySelector(".settings-head .bar-btn")),
      settingsTitle: rect(settings?.querySelector(".settings-head > span")),
      field: rect(settings?.querySelector(".pair-input")),
      tpl: rect(sheet),
      tplBox: box(sheet),
      tplClose: rect(sheet?.querySelector(".tpl-head .bar-btn")),
      tplTitle: rect(sheet?.querySelector("#tpl-sheet-title")),
      tplName: name ? name.value : null,
      nameRow: rect(sheet?.querySelector(".tpl-field")),
      body: rect(body),
      bodyBox: box(body),
      primary: rect(sheet?.querySelector(".tpl-btn-primary")),
      cancel: rect(sheet?.querySelector(".tpl-actions .tpl-btn:not(.tpl-btn-primary):not(.tpl-btn-danger)")),
      caret: caretBox(),
      backdropBg: (() => {
        const b = document.querySelector(".menu-backdrop") ?? document.querySelector(".tpl-backdrop");
        return b ? getComputedStyle(b).backgroundColor : null;
      })(),
      settingsBg: settings ? getComputedStyle(settings).backgroundColor : null,
      tplBg: sheet ? getComputedStyle(sheet).backgroundColor : null,
    },
    pair: pair
      ? {
          screen: rect(pair),
          card: rect(pair.querySelector(".pair-card")),
          title: rect(pair.querySelector(".pair-title")),
          field: rect(pair.querySelector(".pair-input")),
          ...box(pair),
        }
      : null,
    // Gate 5's printed checklist (the final review: the phone check reads its folded head at launch,
    // before `fold`, so iOS's own WKWebView is seen to draw it).
    gate5: (() => {
      const h = document.querySelector<HTMLElement>(".spk-g5-head");
      if (!h) return null;
      return {
        head: rect(h),
        expanded: h.getAttribute("aria-expanded"),
        title: h.querySelector(".spk-g5-title")?.textContent ?? null,
        count: h.querySelector(".spk-g5-count")?.textContent ?? null,
        lines: document.querySelectorAll(".spk-g5-item").length,
      };
    })(),
    focusId: ws.focusId,
    active: describe(document.activeElement),
    bottomBar,
    native: lastSafe,
  };
}

/** One command from the channel. The stagings run one at a time (`chain`); a dump never waits for
 * one (it reads the page as it is), and `stage-select`'s wait for a finger runs outside the chain. */
let chain: Promise<void> = Promise.resolve();
function spikeCommand(cmd: string) {
  spikeLog("cmd", { cmd });
  const run = async () => {
    switch (cmd) {
      case "dump":
        await dumpDom();
        return;
      case "fold":
        window.dispatchEvent(new Event("pf-spike-fold"));
        return;
      case "unfold":
        window.dispatchEvent(new Event("pf-spike-unfold"));
        return;
      case "stage-bottom":
        await stageBottom();
        return;
      case "stage-prompt":
        await stagePrompt();
        return;
      case "stage-select":
        await stageSelect();
        return;
      case "stage-note":
        await stageNote();
        return;
      case "stage-sheet":
        await stageSheet();
        return;
      case "stage-nudge":
        await stageNudge();
        return;
      case "stage-sibling":
        await stageSibling();
        return;
      case "control-input":
        showProbe("input");
        await frames(2);
        spikeLog("staged", { cmd, ok: true, probe: p12State().probe });
        return;
      case "p4-buttons":
        showProbe("buttons");
        await frames(2);
        spikeLog("staged", { cmd, ok: true, probe: p12State().probe });
        return;
      case "blur":
        await blurredContext();
        return;
      case "reset":
        hideProbe();
        await resetContext();
        spikeLog("staged", { cmd, ok: true, ...stagedFacts() });
        return;
      case "remote-edit":
        await remoteEdit();
        return;
      // Phase 13 (the phone check, design-p13 §4.6).
      case "safe":
        await logSafe("cmd");
        return;
      case "font-cap":
        useWindowState.getState().setFont(OutlineLayout.maxFontSize);
        await sleep(RESIZE_SETTLE_MS);
        await frames(2);
        spikeLog("staged", { cmd, ok: true, font: useWindowState.getState().fontSize });
        return;
      case "font-reset":
        useWindowState.getState().resetFont();
        await sleep(RESIZE_SETTLE_MS);
        await frames(2);
        spikeLog("staged", { cmd, ok: true, font: useWindowState.getState().fontSize });
        return;
      case "drill-deep": {
        const d = drillDeep();
        await frames(3);
        spikeLog("staged", { cmd, ok: !!d.id, drill: d.id, depth: d.depth });
        return;
      }
      case "stage-calibrate":
        showCal();
        await frames(2);
        spikeLog("staged", { cmd, ok: true });
        return;
      case "unstage":
        hideCal();
        hideProbe();
        await scrollOutlineToTop();
        await frames(2);
        spikeLog("staged", { cmd, ok: true });
        return;
      case "viewport-375":
      case "viewport-restore":
        await viewportCmd(cmd);
        return;
      case "pane-close":
        // The window state's own store, so the command exists before the drawer's
        // `closeFocusPane()` (C5a) does; the width back to the default, so no group inherits a
        // width a grip step left (design-p13 §4.6, checker c4, parity m10) — and the phone's
        // regular-width preference closed, so no group inherits a sidebar another opened at 867
        // (Phase 15, D15.4).
        useWindowState.setState({ focusPaneExpanded: false, paneRegularOpen: false, focusSidebarWidth: 280 });
        await frames(2);
        spikeLog("staged", { cmd, ok: true });
        return;
      case "pin-members":
      case "pin-more": {
        const ids = await pinMembers(cmd === "pin-members" ? "members" : "more");
        spikeLog("staged", { cmd, ok: ids.length === (cmd === "pin-members" ? 2 : 12), ids });
        return;
      }
      case "unpin-members": {
        const ids = await unpinMembers();
        spikeLog("staged", { cmd, ok: mirror.highlightedIds().length === 0, ids });
        return;
      }
      case "p4-enter":
      case "p4-backspace-empty":
      case "p4-tab":
      case "p4-alt-down":
      case "p4-cmd2":
      case "p4-drill":
      case "p4-back":
        await p4Key(cmd);
        return;
      default:
        spikeLog("cmd-unknown", { cmd });
    }
  };
  if (cmd === "dump") {
    void run().catch((e) => spikeLog("cmd-error", { cmd, error: String(e) }));
    return;
  }
  chain = chain.then(run).catch((e) => spikeLog("cmd-error", { cmd, error: String(e) })).then(() => void flush());
}

export async function bootSpike() {
  // Recording starts now, so nothing pressed during the snapshot load is missed; it is
  // kept only if the setting says so.
  setWindowFacts(() => {
    const ws = useWindowState.getState();
    return { focusId: ws.focusId, dock: ws.focusPaneLayout };
  });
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
  // Test hooks for the unattended simulator passes (`scripts/simkeys.swift` drives them), each
  // key with ONE owner (vitest pins the table, `src/spike/parity.test.ts`):
  //   F3–F7    Phase 3: an action through UIKit, a fixture, the point to click, WebKit's own
  //            undo, the template sheet context (see the Phase 3 block above);
  //   F8       the Phase 2 check: a step of the page's size (`stepViewport`, a debug build only);
  //   F9       fold this panel away so it covers nothing a tap aims at;  ⇧F9 slow motion on /
  //            off (Phase 11: `--collapse-anim-dur` 3000ms, `toggleSlowMotion`);
  //   F10      dump what the checks need to see (`dumpDom`);
  //   F11      drop focus;  ⇧F11 the blurred context, RESTORED (Phase 3);
  //   F12      focus a plain leaf row's editor;  ⇧F12 the editor context, STAGED (Phase 3).
  // F11 / F12 keep their Phase 1 meanings: the Phase 2 check and the record-only shortcut pass
  // press them. F-keys are in no layer of the matrix.
  window.addEventListener(
    "keydown",
    (e) => {
      // Any modifier means "not ours" — but a lone ⇧ on F9, F11 or F12.
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const name = (e.shiftKey ? "⇧" : "") + e.code;
      if (!(HARNESS_KEYS as readonly string[]).includes(name)) return;
      // The harness's keys are never the app's: not even a capture listener registered
      // after this one on the window (an open in-app menu closes on any other key, Q4)
      // may see them, or F10 would close the menu it is dumping.
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      const ws = useWindowState.getState();
      switch (name as HarnessKey) {
        case "F3":
          void sendAction();
          return;
        case "F4":
          void stageFixture();
          return;
        case "F5":
          aimFixture();
          return;
        case "F6":
          webkitUndo();
          return;
        case "F7":
          void sheetContext();
          return;
        case "F8":
          void stepViewport();
          return;
        case "F9":
          window.dispatchEvent(new Event("pf-spike-fold"));
          return;
        case "⇧F9":
          toggleSlowMotion();
          return;
        case "F10":
          void dumpDom();
          return;
        case "F11":
          (document.activeElement as HTMLElement | null)?.blur();
          ws.focusNode(null);
          spikeLog("context", { ctx: "blurred" });
          return;
        case "⇧F11":
          void blurredContext();
          return;
        case "F12": {
          const leaf = visibleRows().find((r) => {
            if (r.kind !== "node" || r.hasChildren) return false;
            const rec = mirror.get(r.nodeId);
            return !!rec && !rec.isCompleted && (rec.kind === "bulletPoint" || rec.kind === "checkbox");
          });
          if (leaf) ws.focusNode(leaf.nodeId, "main", { type: "end" });
          spikeLog("context", { ctx: "editor", node: leaf?.nodeId ?? null });
          return;
        }
        case "⇧F12":
          void editorContext();
          return;
      }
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
  // Phase 12: the check's commands (Darwin notifications, through native code — never a key).
  void listen<{ cmd: string }>("spike://cmd", (ev) => spikeCommand(String(ev.payload?.cmd ?? "")));
  // Phase 13: a `safe` record of its own after every settled resize (design-p13 §4.6).
  installSelfSafe();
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
