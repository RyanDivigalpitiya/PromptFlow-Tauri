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
  describe,
  installRecorder,
  lastPointer,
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
import { fingerMode, idiom, lastPointerKind, widthClass } from "../lib/platform";
import { closeMenus, useMenus } from "../state/menus";
import { TAIL_INSET } from "../lib/menuModel";
import { answerAsk, askOpen } from "../state/ask";
import { useSelection } from "../state/selection";
import { useTemplateEditor } from "../state/templateEditor";
import { api } from "../lib/api";
import { selectionOffsets, serializeEditor, setSelectionOffsets } from "../lib/caret";
import type { NodeKind } from "../lib/types";
import PARITY from "./parityFixtures.json";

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
  });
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
 * restored, focus dropped. */
async function resetContext() {
  if (askOpen()) answerAsk(false);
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
