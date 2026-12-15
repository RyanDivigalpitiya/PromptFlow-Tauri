/** The spike's event recorder — Phase 1, step 1.6 of the mobile plan. It answers, from
 * events the page actually receives on the iPad:
 *   (a) which shortcuts reach the page at all (every keydown, matched to the matrix);
 *   (b) what iPadOS input does to the editor (beforeinput / input / composition — smart
 *       punctuation, text replacement, autocorrect and dictation all show up there);
 *   (d) whether the trackpad behaves like a mouse (hover, click, drag, wheel, pinch);
 *   (e) what a window resize or split view looks like from inside the page;
 *   (f) keydown-to-paint latency while typing.
 * (c), frame health, is `bench.ts`.
 *
 * Listeners are CAPTURE-phase on `window` and installed at module load, before the app's
 * own (App.tsx installs its window listeners in an effect after the first snapshot), so
 * a handler that stops propagation can never hide a key from this. They only OBSERVE:
 * nothing here calls preventDefault or stopPropagation. Whether the app then handled a
 * key is read after dispatch, from `defaultPrevented`. */

import { create } from "zustand";
import { spikeLog, stamp } from "./log";
import { MATRIX, type MatrixRow } from "./matrix";
import { bridgedVia, isNativePinchPayload } from "../lib/nativeInput";
import { onKeyboard, onNativePinch } from "../lib/api";
import { HIDE_END_EVENT, isKeyboardPayload, isSoft, type KeyboardPayload } from "../lib/keyboardModel";
import { caps, platform } from "../lib/platform";
import { onTouchTrace } from "../lib/touchPress";
import { selectionOffsets } from "../lib/caret";
import { FOLLOW_EVENT } from "../lib/caretFollow";

/** Modifier+code signature: the identity a key has whatever layout or Option rewrite
 * does to `e.key` (⌥⇧F types "Ï" on a Mac). */
export function sigOf(
  code: string,
  m: { meta: boolean; ctrl: boolean; alt: boolean; shift: boolean },
): string {
  return `${m.meta ? "⌘" : ""}${m.ctrl ? "⌃" : ""}${m.alt ? "⌥" : ""}${m.shift ? "⇧" : ""}${code}`;
}

const BY_SIG = new Map<string, MatrixRow[]>();
for (const r of MATRIX) {
  const s = sigOf(r.code, r);
  BY_SIG.set(s, [...(BY_SIG.get(s) ?? []), r]);
}

export interface Arrival {
  at: number;
  count: number;
  /** Whether ANY arrival of this signature was handled by the page (preventDefault). */
  prevented: boolean;
  target: string;
}

export interface InputSample {
  t: number;
  ev: string;
  inputType?: string;
  data?: string | null;
  target: string;
  /** Typographic characters a straight-quote/hyphen keyboard does not type. */
  substituted?: boolean;
}

interface RecorderState {
  /** Matrix signature → first/last arrival. */
  arrivals: Record<string, Arrival>;
  /** Every distinct signature seen, matrix or not (what else iPadOS delivers). */
  seen: Record<string, { key: string; count: number }>;
  inputs: InputSample[];
  substitutions: number;
  pointer: {
    mouseDown: number;
    touchDown: number;
    penDown: number;
    secondary: number;
    hoverMoves: number;
    hoverMatched: boolean;
    dragMoves: number;
    wheel: number;
    ctrlWheel: number;
    gesture: number;
  };
  resizes: { t: number; w: number; h: number; vvw: number; vvh: number; dpr: number }[];
  latency: number[];
  reset(): void;
}

const emptyPointer = () => ({
  mouseDown: 0,
  touchDown: 0,
  penDown: 0,
  secondary: 0,
  hoverMoves: 0,
  hoverMatched: false,
  dragMoves: 0,
  wheel: 0,
  ctrlWheel: 0,
  gesture: 0,
});

export const useRecorder = create<RecorderState>((set) => ({
  arrivals: {},
  seen: {},
  inputs: [],
  substitutions: 0,
  pointer: emptyPointer(),
  resizes: [],
  latency: [],
  reset() {
    set({
      arrivals: {},
      seen: {},
      inputs: [],
      substitutions: 0,
      pointer: emptyPointer(),
      resizes: [],
      latency: [],
    });
    spikeLog("reset");
  },
}));

/** A target inside `[data-private]` (the pairing field, the desktop's secret fields) is
 * recorded as "private", and nothing typed into it is kept — not in `spike.jsonl`, not in
 * the panel's state, not on screen (D8.9, attack-security m9, attack-verify M2). */
const PRIVATE = "private";
/** What a private key or input is recorded as. */
export const MASKED = "•";

/** What one keydown leaves behind, decided purely: the `seen` map after it, and the matrix
 * rows it matched. A key that reached a PRIVATE target leaves NEITHER. Its signature is the
 * key itself (`KeyQ`, `Digit4` — or the character, when iOS reports no code), so keeping it
 * as a `seen` key, or naming the matrix row it hit, kept a per-key histogram of what was
 * typed into the pairing field — on the panel's "Also received" line (`KeyQ (•) ×3`) and in
 * the log's `matrix` — while only `.key` was masked. Only a masked keydown line says one
 * arrived. */
export function keyTrace(
  seen: Record<string, { key: string; count: number }>,
  sig: string,
  key: string,
  priv: boolean,
): { seen: Record<string, { key: string; count: number }>; rows: MatrixRow[] | null } {
  if (priv) return { seen, rows: null };
  return {
    seen: { ...seen, [sig]: { key, count: (seen[sig]?.count ?? 0) + 1 } },
    rows: BY_SIG.get(sig) ?? null,
  };
}

export function describe(t: EventTarget | null): string {
  if (!(t instanceof Element)) return t === window ? "window" : "?";
  if (t.closest("[data-private]")) return PRIVATE;
  if (t instanceof HTMLElement && t.isContentEditable) return "editor";
  if (t instanceof HTMLTextAreaElement) return "textarea";
  if (t instanceof HTMLInputElement) return `input:${t.type}`;
  return t.tagName.toLowerCase();
}

/** Event.timeStamp is a high-resolution time from the page's origin in current WebKit;
 * anything that looks like an epoch time falls back to "now". */
function stampOf(e: Event): number {
  const ts = e.timeStamp;
  return ts > 0 && ts < performance.now() + 1000 ? ts : performance.now();
}

const TYPOGRAPHIC = /[‘’“”–—…]/;

/** What a keydown's log line holds, read after the whole dispatch (`prevented`). A PRIVATE
 * target keeps no signature, key, code or matrix row — and no `trusted` / `via` either (Phase 3's
 * fields), which would say what reached the pairing field and how. */
export function keydownRecord(
  e: Pick<KeyboardEvent, "key" | "code" | "keyCode" | "repeat" | "isComposing" | "defaultPrevented" | "isTrusted">,
  sig: string,
  target: string,
  rows: MatrixRow[] | null,
): Record<string, unknown> {
  const priv = target === PRIVATE;
  return {
    sig: priv ? MASKED : sig,
    key: priv ? MASKED : e.key,
    code: priv ? undefined : e.code,
    keyCode: priv ? undefined : e.keyCode,
    repeat: e.repeat,
    composing: e.isComposing,
    prevented: e.defaultPrevented,
    target,
    matrix: rows ? rows.map((r) => r.id) : null,
    // Phase 3: whether the key came from the keyboard (trusted) or was dispatched by the page,
    // and by which route (`bridgedVia`: native, synthetic, or the bridge's menu / action / undo,
    // and the page's own history / input) — omitted for a private target, like its signature.
    trusted: priv ? undefined : e.isTrusted,
    via: priv ? undefined : bridgedVia(e),
  };
}

/** What a tap may be aimed at in the Phase 8 simulator check (`scripts/sim-sync-check.sh`),
 * most specific first: a pointerdown names the first of these its target lies inside, so
 * the check can tell a hit from a miss (an SVG child of the indicator is still the
 * indicator). Exported for the F10 dump, which reports where each one is. */
export const TAP_TARGETS = [
  ".sync-pop-hold .mini-btn-danger",
  ".sync-pop-now",
  ".sync-pop-row",
  ".pair-ask .mini-btn-danger",
  ".pair-submit",
  ".pair-input",
  ".sync-indicator",
  ".sync-pop",
  ".pair-card",
  // The Phase 2 check (`scripts/sim-shell-check.sh`): the TopBar's Templates and Settings,
  // a row's ⋯, an in-app menu's item, the template sheet's Delete…, and the ask's answers.
  '.topbar-right .bar-btn[aria-label="Templates"]',
  '.topbar-right .bar-btn[title="Settings"]',
  '.row-action[aria-label="Node menu"]',
  '[data-row-actions-menu] [role="menuitem"]',
  ".tpl-btn-danger",
  "[data-ask-confirm]",
  "[data-ask-cancel]",
  // The Phase 11 check (`scripts/sim-touch-check.sh`): the outline's and the pane's finger
  // targets — appended, so every earlier selector still wins where it matched before.
  ".glyph-slot",
  ".prompt-line-bullet",
  ".chevron",
  ".row-action-add",
  '.row-action[aria-label="Zoom in"]',
  ".add-child-btn",
  ".focus-handle",
  ".focus-index",
  ".focus-stage",
  ".focus-resize-handle",
  '.topbar-left .bar-btn[title="Back"]',
  // The Phase 12 check (`scripts/sim-phase12-check.sh`): the keyboard toolbar's and the selection
  // bar's buttons, the TopBar's Undo / Redo, the harness's probe strip (its control input and P4's
  // two buttons), a row's text — appended, order kept (`.glyph-slot` is Phase 11's, above).
  "[data-kb-action]",
  "[data-sel-action]",
  '.topbar-right .bar-btn[aria-label="Undo"]',
  '.topbar-right .bar-btn[aria-label="Redo"]',
  ".spk-control-input",
  ".spk-p4-prevented",
  ".spk-p4-plain",
  ".node-row[data-node-id] .node-text-wrap",
  // The Phase 13 check (`scripts/sim-phone-check.sh`, design-p13 §4.6): the calibration overlay,
  // the two sheets' ✕ and the template sheet's primary, the keyboard bar's New line (C5), the
  // drawer's scrim and a member's title (C5a) — appended, order kept (the pairing field, the TopBar's
  // gear and the bars' buttons are earlier phases').
  ".spk-cal",
  ".settings-head .bar-btn",
  ".tpl-head .bar-btn",
  ".tpl-btn-primary",
  '[data-kb-action="newline"]',
  ".focus-scrim",
  ".focus-content",
  // The Project Tracker check (`scripts/sim-tracker-check.sh`, the tracker plan's step 6.2): the pane's
  // targets, each inner one before what holds it (first match wins: a title is inside its chevron, a
  // marker inside its cell, the name and the caret inside the title row, all of them inside a lane and
  // the pane), then the TopBar's Play, the options dock and its scrim, a switch, PROJECTS, and a chip in
  // the outline — appended, order kept.
  ".tracker-title",
  ".tracker-marker",
  ".tracker-chev",
  ".tracker-pcaret",
  ".tracker-pname",
  ".tracker-sname",
  ".tracker-pheadbtn",
  ".tracker-splithit",
  ".tracker-lane",
  ".pm-dots",
  ".pm-dockscrim",
  ".sds-toggle",
  ".pm-pick",
  ".pm-stage",
  ".tracker-pane",
  '.topbar-right .bar-btn[aria-label="Presentation Mode"]',
  '.topbar-right .bar-btn[aria-label="Leave Presentation Mode"]',
  ".tracker-chip-slot",
] as const;

function tapHit(t: EventTarget | null): string | null {
  if (!(t instanceof Element)) return null;
  return TAP_TARGETS.find((sel) => t.closest(sel)) ?? null;
}

/** The outline row a press landed in — its `data-node-id` — or null (Phase 12: a tap one row off
 * names a different row, so the check can tell a near miss from a hit). */
export function rowOf(t: EventTarget | null): string | null {
  if (!(t instanceof Element)) return null;
  return t.closest<HTMLElement>(".node-row[data-node-id]")?.dataset.nodeId ?? null;
}

/** The Project Tracker's phase chevron (`data-phase-id`) a press landed in, or null (step 6.2). */
export function trackerPhaseOf(t: EventTarget | null): string | null {
  if (!(t instanceof Element)) return null;
  return t.closest<HTMLElement>("[data-phase-id]")?.dataset.phaseId ?? null;
}

/** The Project Tracker's project (`data-project-id`) a press landed in, or null (step 6.2). */
export function trackerProjectOf(t: EventTarget | null): string | null {
  if (!(t instanceof Element)) return null;
  return t.closest<HTMLElement>("[data-project-id]")?.dataset.projectId ?? null;
}

/** An `xscroll` record (the Project Tracker's Phase 6 review): an element scrolled SIDEWAYS — its
 * `scrollLeft` (to a tenth), whether it is a tracker lane and the project it is in — or null when its
 * `scrollLeft` is what was last recorded for it (a vertical scroll, a repeat), or the target is no
 * element (the document's own scroll). `last` holds each element's last recorded value (0 before the
 * first). The recorder logs one at each `scroll` event the page dispatches, so a finger's swipe along
 * a lane is read by the PAGE while the finger is still down: F10's dump cannot be answered then (its
 * `spike_input_state` waits on the main thread, which UIKit holds while it tracks the native pan), so
 * the lane check judges these records against the lift's `touchend-done`. Ids and numbers, never text. */
export function xScrollRecord(t: EventTarget | null, last: WeakMap<Element, number>): { left: number; lane: boolean; project: string | null } | null {
  if (!(t instanceof Element)) return null;
  const left = Math.round(t.scrollLeft * 10) / 10;
  if (left === (last.get(t) ?? 0)) return null;
  last.set(t, left);
  return { left, lane: t.classList.contains("tracker-lane"), project: trackerProjectOf(t) };
}

/** Which of an open in-app menu's items a press landed on — its index among the panel's
 * `[role="menuitem"]`s, the order the F10 dump lists them in — or null (T6: every item matches
 * the one TAP_TARGETS selector, so a tap a row off would pass the check). An index, never the
 * label, which can be a template's name. */
export function menuItemIndex(t: EventTarget | null): number | null {
  if (!(t instanceof Element)) return null;
  const item = t.closest('[role="menuitem"]');
  const panel = item?.closest("[data-row-actions-menu]");
  if (!item || !panel) return null;
  return Array.from(panel.querySelectorAll('[role="menuitem"]')).indexOf(item);
}

/** Whether a clipboard write is running INSIDE a click's dispatch: `window.event` is set only
 * while a listener runs, so a write after any await reads another event or none (T2 — qa's
 * Q2.29 oracle). */
export function writeContext(): { event: string | null; inClick: boolean } {
  const ev = (window as Window & { event?: Event }).event;
  return { event: ev?.type ?? null, inClick: ev?.type === "click" };
}

let installed = false;
const cleanups: (() => void)[] = [];

/** Where the last pointer the page saw was, in client coordinates — the F10 dump reports it
 * so the simulator pointer pass (`scripts/sim-pointer-pass.py`) can calibrate screen points
 * against the page without pressing anything. */
export let lastPointer: { x: number; y: number; type: string; id: number } | null = null;

function on<K extends keyof WindowEventMap>(
  type: K,
  fn: (e: WindowEventMap[K]) => void,
  capture = true,
) {
  window.addEventListener(type, fn, { capture, passive: true });
  cleanups.push(() => window.removeEventListener(type, fn, { capture }));
}

export function installRecorder() {
  if (installed) return;
  installed = true;

  on("keydown", (e) => {
    // iOS reports some keys with no code at all: forward delete arrives as key "Delete",
    // code "Unidentified" (measured in the iPad simulator). The app matches those by
    // e.key, so the recorder falls back to the key's own name, which for the named keys
    // equals their code.
    const code = e.code && e.code !== "Unidentified" ? e.code : e.key;
    const sig = sigOf(code, {
      meta: e.metaKey,
      ctrl: e.ctrlKey,
      alt: e.altKey,
      shift: e.shiftKey,
    });
    const t0 = stampOf(e);
    const target = describe(e.target);
    const priv = target === PRIVATE;
    const trace = keyTrace(useRecorder.getState().seen, sig, e.key, priv);
    if (!priv) useRecorder.setState({ seen: trace.seen });
    const rows = trace.rows;
    // Read after the whole dispatch: whether the page acted on it.
    setTimeout(() => {
      spikeLog("keydown", keydownRecord(e, sig, target, rows));
      if (!rows) return;
      const cur = useRecorder.getState().arrivals[sig];
      useRecorder.setState((s) => ({
        arrivals: {
          ...s.arrivals,
          [sig]: {
            at: cur?.at ?? t0,
            count: (cur?.count ?? 0) + 1,
            prevented: (cur?.prevented ?? false) || e.defaultPrevented,
            target,
          },
        },
      }));
    }, 0);

    // (f) keydown → the frame that shows it. The input event and React's commit run in
    // this same task, so the next animation frame is the one that paints the change;
    // the message posted from inside it runs once that frame is done.
    const typing =
      (target === "editor" || target === "textarea") &&
      !e.metaKey &&
      !e.ctrlKey &&
      (e.key.length === 1 || e.key === "Backspace" || e.key === "Enter");
    if (typing && !e.isComposing) {
      requestAnimationFrame(() => {
        const ch = new MessageChannel();
        ch.port1.onmessage = () => {
          const dt = Math.round((performance.now() - t0) * 10) / 10;
          useRecorder.setState((s) => ({ latency: [...s.latency.slice(-499), dt] }));
          spikeLog("latency", { key: e.key, ms: dt });
        };
        ch.port2.postMessage(0);
      });
    }
  });

  on("keyup", (e) => {
    const target = describe(e.target);
    const priv = target === PRIVATE;
    spikeLog("keyup", { key: priv ? MASKED : e.key, code: priv ? undefined : e.code, target });
  });

  const input = (ev: string) => (e: Event) => {
    const ie = e as InputEvent;
    const data = "data" in ie && describe(e.target) !== PRIVATE ? ie.data : null;
    const substituted = !!data && TYPOGRAPHIC.test(data);
    const sample: InputSample = {
      t: stampOf(e),
      ev,
      inputType: ie.inputType,
      data,
      target: describe(e.target),
      substituted,
    };
    useRecorder.setState((s) => ({
      inputs: [...s.inputs.slice(-29), sample],
      substitutions: s.substitutions + (substituted ? 1 : 0),
    }));
    spikeLog(ev, { inputType: ie.inputType, data, target: sample.target, substituted });
  };
  on("beforeinput", input("beforeinput"));
  // Phase 3: whether the page took a beforeinput over — read after the whole dispatch, as a
  // keydown's `prevented` is (so gate 3's recorded pass shows an edit menu's Bold claimed).
  on("beforeinput", (e) => {
    const inputType = (e as InputEvent).inputType;
    setTimeout(() => spikeLog("beforeinput-done", { inputType, prevented: e.defaultPrevented }), 0);
  });
  on("input", input("input"));
  on("compositionstart", input("compositionstart"));
  on("compositionupdate", input("compositionupdate"));
  on("compositionend", input("compositionend"));

  let lastHoverCheck = 0;
  on("pointerdown", (e) => {
    useRecorder.setState((s) => ({
      pointer: {
        ...s.pointer,
        mouseDown: s.pointer.mouseDown + (e.pointerType === "mouse" ? 1 : 0),
        touchDown: s.pointer.touchDown + (e.pointerType === "touch" ? 1 : 0),
        penDown: s.pointer.penDown + (e.pointerType === "pen" ? 1 : 0),
        secondary: s.pointer.secondary + (e.button === 2 ? 1 : 0),
      },
    }));
    lastPointer = { x: e.clientX, y: e.clientY, type: e.pointerType, id: e.pointerId };
    spikeLog("pointerdown", {
      pointerType: e.pointerType,
      id: e.pointerId,
      button: e.button,
      x: Math.round(e.clientX),
      y: Math.round(e.clientY),
      // iPadOS's fake mouse press (button 0 on <html> at (−1, −1), attack-p2-1 M1) is told
      // apart from a real one by these.
      primary: e.isPrimary,
      sx: Math.round(e.screenX),
      sy: Math.round(e.screenY),
      target: describe(e.target),
      hit: tapHit(e.target),
      item: menuItemIndex(e.target),
      row: rowOf(e.target),
      // The Project Tracker check (step 6.2): the phase chevron (or, outside one, the project) a press
      // landed in, by node id — so a tap a chevron off names the other chevron.
      phase: trackerPhaseOf(e.target),
      project: trackerProjectOf(e.target),
    });
  });
  // Phase 10: every gesture ABORTS on a pointercancel, so whether iPadOS sends one (for a
  // trackpad drag, a finger pan) is something a pass has to be able to see. And the compat
  // mouse events, which is how a press no pointerdown armed still reaches a gesture.
  on("pointercancel", (e) => {
    // Where (Phase 11): P0c measures how far a finger moved before iOS's pan took it.
    spikeLog("pointercancel", { pointerType: e.pointerType, id: e.pointerId, x: Math.round(e.clientX), y: Math.round(e.clientY) });
  });
  on("mousedown", (e) => {
    spikeLog("mousedown", { button: e.button, buttons: e.buttons, x: Math.round(e.clientX), y: Math.round(e.clientY), target: describe(e.target) });
  });
  on("mouseup", (e) => {
    spikeLog("mouseup", { button: e.button });
  });
  // Phase 11: every compat mousedown, mouseup and click, with whether the page prevented it —
  // read in a LATER task, after the whole dispatch (Phase 3's logger rule) — and whether it is
  // iPadOS's phantom (negative coordinates). `sim-touch-check.sh`'s `row-menu` gates on an
  // UN-prevented compat event after a long-press; what the compat belt eats never reaches this
  // listener (the belt is installed first and stops it), and is its own `touch` trace instead.
  for (const event of ["mousedown", "mouseup", "click"] as const) {
    on(event, (e) => {
      const x = Math.round(e.clientX);
      const y = Math.round(e.clientY);
      setTimeout(() => spikeLog("compat", { event, x, y, phantom: e.clientX < 0 || e.clientY < 0, prevented: e.defaultPrevented, target: describe(e.target) }), 0);
    });
  }
  // …and each touch's end, prevented or not (a claimed long-press prevents it, so iOS sends no
  // compat events), read the same way. `at` is the record clock AT the touchend's dispatch (the
  // record's own `t` is a task later): the lift the lane check orders its `xscroll` records against.
  on("touchend", (e) => {
    const at = stamp();
    setTimeout(() => spikeLog("touchend-done", { prevented: e.defaultPrevented, touches: e.touches.length, at }), 0);
  });
  // The Project Tracker's Phase 6 review: every sideways scroll of an element, as the page sees it
  // (`xScrollRecord`) — so a finger's swipe along a lane is read while the finger is down, which F10's
  // dump cannot be. Scroll events do not bubble: a capture listener on the document sees them all.
  const xLast = new WeakMap<Element, number>();
  const xScrolled = (e: Event) => {
    const r = xScrollRecord(e.target, xLast);
    if (r) spikeLog("xscroll", r);
  };
  document.addEventListener("scroll", xScrolled, { capture: true, passive: true });
  cleanups.push(() => document.removeEventListener("scroll", xScrolled, { capture: true }));
  // Phase 11: one `touch` record per decision of the touch arena (a claim and by whom, a tap, a
  // scroll, a cancel and why, what the compat belt ate, an orphan, a claim whose press ended
  // before its frame). The trace's own `type` (the event the belt ate) is logged as `event`: a
  // record's `type` is its kind.
  cleanups.push(onTouchTrace((r) => spikeLog("touch", { id: r.id, claim: r.claim, reason: r.reason, event: r.type, d: r.d })));
  // Phase 11: the moves themselves, at most one record per 50 ms per pointer kind — a finger's
  // (did the simulator's finger move reach the page, and where was it when iOS took it) and the
  // mouse's (the folio group counts the stray hover moves iOS may send after a finger tap).
  const moveLogged: Record<string, number> = {};
  on("pointermove", (e) => {
    if (e.pointerType !== "touch" && e.pointerType !== "mouse") return;
    const now = performance.now();
    if (now - (moveLogged[e.pointerType] ?? -Infinity) < 50) return;
    moveLogged[e.pointerType] = now;
    spikeLog("pointermove", { pointerType: e.pointerType, id: e.pointerId, x: Math.round(e.clientX), y: Math.round(e.clientY), buttons: e.buttons });
  });
  on("pointermove", (e) => {
    lastPointer = { x: e.clientX, y: e.clientY, type: e.pointerType, id: e.pointerId };
    if (e.buttons === 0 && e.pointerType === "mouse") {
      const now = performance.now();
      let matched = false;
      if (now - lastHoverCheck > 250) {
        lastHoverCheck = now;
        // Does CSS :hover actually follow the trackpad pointer? Several row controls
        // are revealed ONLY by :hover on the desktop.
        const el = document.elementFromPoint(e.clientX, e.clientY);
        matched = !!el?.closest(".node-row")?.matches(":hover");
      }
      useRecorder.setState((s) => ({
        pointer: {
          ...s.pointer,
          hoverMoves: s.pointer.hoverMoves + 1,
          hoverMatched: s.pointer.hoverMatched || matched,
        },
      }));
    } else if (e.buttons !== 0) {
      useRecorder.setState((s) => ({
        pointer: { ...s.pointer, dragMoves: s.pointer.dragMoves + 1 },
      }));
    }
  });
  on("pointerup", (e) => {
    spikeLog("pointerup", { pointerType: e.pointerType, id: e.pointerId, button: e.button });
  });
  on("contextmenu", (e) => {
    spikeLog("contextmenu", { target: describe(e.target) });
  });
  // …and whether the page's own handlers prevented it (the two-finger click's row menu does,
  // outside an editor) — read in the bubble phase, after them.
  on(
    "contextmenu",
    (e) => {
      spikeLog("contextmenu-done", { prevented: e.defaultPrevented });
    },
    false,
  );
  // The clipboard (mobile plan 2.3, for 3.5): which copy / cut / paste reached the page, on
  // what, carrying which TYPES — never the data. A pairing field is "private" like every
  // other record of it. In capture, what arrived; in the bubble phase, whether the page's
  // handlers took it over (the row editor prevents all three to keep the text raw).
  // The event's name is `event`: a record's `type` is its kind ("clipboard",
  // "clipboard-done"), which a payload key of the same name would overwrite.
  for (const type of ["copy", "cut", "paste"] as const) {
    on(type, (e) => {
      spikeLog("clipboard", {
        event: type,
        target: tapHit(e.target) ?? describe(e.target),
        types: e.clipboardData ? [...e.clipboardData.types] : null,
      });
    });
    on(
      type,
      (e) => {
        spikeLog("clipboard-done", { event: type, prevented: e.defaultPrevented });
      },
      false,
    );
  }
  // The clipboard WRITE (T2): whether `navigator.clipboard.writeText` ran while a click was
  // dispatching. iOS WebKit takes a write only inside a gesture's activation, and the pasteboard
  // cannot show where the write ran — the activation outlives an IPC round trip in the
  // simulator, not on every device — so the Phase 2 check's S6 reads this, as qa's Q2.29 reads
  // its own spy. Never the text.
  // Put back exactly what was there: the prototype's method (WebKit's Clipboard), or an own
  // one (a page — qa — that stubbed the clipboard with a plain object before this ran).
  const clip = typeof navigator !== "undefined" ? navigator.clipboard : undefined;
  if (clip && typeof clip.writeText === "function") {
    const original = clip.writeText;
    const hadOwn = Object.prototype.hasOwnProperty.call(clip, "writeText");
    const wrapped = function (this: Clipboard, data: string): Promise<void> {
      spikeLog("clipboard-write", writeContext());
      return original.call(clip, data);
    };
    try {
      clip.writeText = wrapped;
      cleanups.push(() => {
        if (clip.writeText !== wrapped) return;
        if (hadOwn) clip.writeText = original;
        else Reflect.deleteProperty(clip, "writeText");
      });
    } catch {
      // A clipboard whose writeText cannot be replaced: the record is lost, never the write.
    }
  }
  on("wheel", (e) => {
    useRecorder.setState((s) => ({
      pointer: {
        ...s.pointer,
        wheel: s.pointer.wheel + 1,
        ctrlWheel: s.pointer.ctrlWheel + (e.ctrlKey ? 1 : 0),
      },
    }));
  });
  for (const g of ["gesturestart", "gesturechange", "gestureend"] as const) {
    const fn = (e: Event) => {
      if (g === "gesturestart") {
        useRecorder.setState((s) => ({
          pointer: { ...s.pointer, gesture: s.pointer.gesture + 1 },
        }));
      }
      spikeLog(g, { scale: (e as unknown as { scale?: number }).scale });
    };
    window.addEventListener(g, fn, { capture: true, passive: true });
    cleanups.push(() => window.removeEventListener(g, fn, { capture: true }));
  }
  // Phase 3.1: the trackpad pinch from the native recognizer (`input://pinch`, mobile only) —
  // its start, its end, and its first change and every fifth after with the scale, so gate 3's
  // recorded pass can show a pinch without a record per frame.
  if (caps.nativePinch) {
    let changes = 0;
    const un = onNativePinch((p) => {
      if (!isNativePinchPayload(p)) return;
      if (p.phase === "change") {
        changes += 1;
        if (changes % 5 === 1) spikeLog("pinch", { phase: p.phase, scale: p.scale, n: changes });
        return;
      }
      if (p.phase === "start") changes = 0;
      spikeLog("pinch", { phase: p.phase, ...(p.phase === "end" ? { changes } : {}) });
    });
    cleanups.push(() => void un.then((f) => f()));
  }

  installKeyboardRecords();

  const sizes = () => {
    const vv = window.visualViewport;
    const r = {
      t: performance.now(),
      w: window.innerWidth,
      h: window.innerHeight,
      vvw: Math.round(vv?.width ?? 0),
      vvh: Math.round(vv?.height ?? 0),
      dpr: window.devicePixelRatio,
    };
    useRecorder.setState((s) => ({ resizes: [...s.resizes.slice(-19), r] }));
    spikeLog("resize", r);
  };
  on("resize", sizes, false);
  window.visualViewport?.addEventListener("resize", sizes);
  cleanups.push(() => window.visualViewport?.removeEventListener("resize", sizes));
  sizes();

  document.addEventListener("visibilitychange", () =>
    spikeLog("visibility", { state: document.visibilityState }),
  );
}

// ---- Phase 12 (the soft keyboard): `kb`, `kb-pre`, `kb-settle`, `sel`, `strip` and `follow` ----
//
// Rects, numbers, ids and flags — never a field's text. Read by `scripts/sim-phase12-check.sh` and
// by gate 4's read-back.

/** What `input://keyboard` carries (`keyboard_model::KeyboardPayload`, `lib/keyboardModel.ts`). */
export type KeyboardPayloadLike = KeyboardPayload;

/** The last keyboard payload the page received (the harness's `stage-nudge` reads its height). */
export let lastKeyboard: KeyboardPayloadLike | null = null;

/** A `kb` record: the payload, and whether it is a SOFT keyboard (docked and at least 120 tall);
 * `hw` the hardware keyboard reading it carried (gate 4's G4-1: GameController's, null when there
 * was none), `since` its native gap to the previous payload, and in a debug build's payload
 * `uikitHw`, UIKit's own mode beside it — so a device re-check reads, at the folio's hide and the
 * hide key's, what the page acted on. */
export function kbRecord(p: KeyboardPayloadLike): Record<string, unknown> {
  return {
    phase: p.phase,
    overlap: p.overlap,
    height: p.height,
    docked: p.docked,
    local: p.local,
    soft: isSoft(p),
    duration: p.duration,
    seq: p.seq,
    hw: p.hardware ?? null,
    since: p.since ?? null,
    ...(p.uikitHw === undefined ? {} : { uikitHw: p.uikitHw }),
    // Phase 15 (D15.6): the time since the window's bounds last changed, when the payload carried it
    // (a build before it, and a window that never moved, carry none).
    ...(p.sinceResize === undefined ? {} : { sinceResize: p.sinceResize }),
  };
}

/** A `kb-end` record (gate 4's G4-1): how a hide the page armed to end the edit ended — the
 * `HIDE_END_EVENT`'s detail, its four keys only (`seq` of the arming hide, `verdict`, `waited` ms,
 * `hasFocus`); null for a detail of any other shape. */
export function kbEndRecord(d: unknown): { seq: number; verdict: string; waited: number; hasFocus: boolean } | null {
  if (typeof d !== "object" || d === null) return null;
  const r = d as Record<string, unknown>;
  if (typeof r.seq !== "number" || typeof r.verdict !== "string" || typeof r.waited !== "number" || typeof r.hasFocus !== "boolean") return null;
  return { seq: r.seq, verdict: r.verdict, waited: r.waited, hasFocus: r.hasFocus };
}

const rnd = (n: number) => Math.round(n * 10) / 10;
type Box = { x: number; y: number; w: number; h: number };
const boxOf = (el: Element | null | undefined): Box | null => {
  if (!el) return null;
  const r = el.getBoundingClientRect();
  return { x: rnd(r.left), y: rnd(r.top), w: rnd(r.width), h: rnd(r.height) };
};

/** A textarea's caret LINE, from a hidden mirror laid out with its typography and width (the
 * prefix up to `selectionEnd`, then a marker): a harness reading, not the product's follow. */
function textareaCaretBox(ta: HTMLTextAreaElement): { top: number; bottom: number } {
  const cs = getComputedStyle(ta);
  const m = document.createElement("div");
  for (const p of [
    "boxSizing", "width", "paddingTop", "paddingRight", "paddingBottom", "paddingLeft", "borderTopWidth", "borderRightWidth",
    "borderBottomWidth", "borderLeftWidth", "borderStyle", "fontFamily", "fontSize", "fontWeight", "fontStyle", "letterSpacing",
    "lineHeight", "textTransform", "wordSpacing", "textIndent", "tabSize",
  ] as const) {
    m.style[p] = cs[p];
  }
  m.style.position = "absolute";
  m.style.visibility = "hidden";
  m.style.left = "-10000px";
  m.style.top = "0";
  m.style.whiteSpace = "pre-wrap";
  m.style.overflowWrap = "break-word";
  m.textContent = ta.value.slice(0, ta.selectionEnd ?? 0);
  const mark = document.createElement("span");
  mark.textContent = "\u200b";
  m.appendChild(mark);
  document.body.appendChild(m);
  const line = mark.offsetHeight || parseFloat(cs.lineHeight) || 16;
  const off = mark.offsetTop;
  m.remove();
  const r = ta.getBoundingClientRect();
  const top = r.top + (parseFloat(cs.borderTopWidth) || 0) + off - ta.scrollTop;
  return { top: rnd(top), bottom: rnd(top + line) };
}

/** The focused field's caret LINE, as a client rect's top and bottom — in a contenteditable a CLONE
 * of the selection's range collapsed to its focus end (the live selection is never touched); in a
 * textarea a mirror's (`textareaCaretBox`); in an input its box. Null when the range gives a zero
 * rect (an empty line): a harness reading, not the product's follow. */
export function caretBox(): { top: number; bottom: number } | null {
  const a = document.activeElement;
  if (!(a instanceof HTMLElement)) return null;
  if (a instanceof HTMLTextAreaElement) return textareaCaretBox(a);
  if (a instanceof HTMLInputElement) {
    const r = a.getBoundingClientRect();
    return { top: rnd(r.top), bottom: rnd(r.bottom) };
  }
  if (!a.isContentEditable) return null;
  const sel = window.getSelection();
  if (sel && sel.rangeCount > 0 && sel.focusNode && a.contains(sel.focusNode)) {
    const r = sel.getRangeAt(0).cloneRange();
    r.setStart(sel.focusNode, sel.focusOffset);
    r.collapse(true);
    const rect = r.getClientRects()[0] ?? r.getBoundingClientRect();
    if (rect && (rect.height > 0 || rect.top !== 0)) return { top: rnd(rect.top), bottom: rnd(rect.bottom) };
  }
  return null;
}

/** Whether the selection runs backward (its focus before its anchor). */
function backwardOf(sel: Selection): boolean {
  if (!sel.anchorNode || !sel.focusNode) return false;
  if (sel.anchorNode === sel.focusNode) return sel.focusOffset < sel.anchorOffset;
  return !!(sel.anchorNode.compareDocumentPosition(sel.focusNode) & Node.DOCUMENT_POSITION_PRECEDING);
}

/** A `sel` record: the field and the selection's offsets and direction — never its text, and for
 * a private field (the pairing code) not even the offsets. */
export function selRecord(active: string, s: { start: number; end: number; backward: boolean } | null): Record<string, unknown> {
  if (active === PRIVATE || !s) return { active, collapsed: null, start: null, end: null, backward: null };
  return { active, collapsed: s.start === s.end, start: s.start, end: s.end, backward: s.start === s.end ? false : s.backward };
}

/** A `gate4` record (design-p12 §9, the spike panel's printed checklist, `gate4.ts`): which line
 * of the list a tap ticked (`done: true`) or took back (`false`), and when — `t` is the record
 * clock every other record carries (`stamp()`), so the session reading `spike.jsonl` back can set
 * a tick beside the `kb`, `sel` and `strip` records around it. The line's id, never its text. */
export function gate4Record(item: string, done: boolean, t: number): { item: string; done: boolean; t: number } {
  return { item, done, t };
}

/** Write one `gate4` record now. */
export function recordGate4(item: string, done: boolean): void {
  spikeLog("gate4", gate4Record(item, done, stamp()));
}

/** A `gate5` record (design-p13 §9, gate 5a's printed checklist on the iPhone, `gate5.ts`): gate 4's
 * shape exactly — which line a tap ticked (`done: true`) or took back (`false`), and when, on the
 * record clock (`stamp()`), so a tick sits in `spike.jsonl` beside the `safe`, `kb`, `kb-settle`,
 * `strip`, `touch` and `sel` records 5a reads back. The line's id, never its text. */
export function gate5Record(item: string, done: boolean, t: number): { item: string; done: boolean; t: number } {
  return { item, done, t };
}

/** Write one `gate5` record now. */
export function recordGate5(item: string, done: boolean): void {
  spikeLog("gate5", gate5Record(item, done, stamp()));
}

/** The selection in the focused editable, read now (offsets and direction, never text). */
export function editableSelection(): { start: number; end: number; backward: boolean } | null {
  const a = document.activeElement;
  if (a instanceof HTMLTextAreaElement || (a instanceof HTMLInputElement && a.selectionStart !== null)) {
    const start = a.selectionStart ?? 0;
    const end = a.selectionEnd ?? start;
    return { start, end, backward: a.selectionDirection === "backward" };
  }
  if (a instanceof HTMLElement && a.isContentEditable) {
    const off = selectionOffsets(a);
    const sel = window.getSelection();
    return off ? { ...off, backward: !!sel && backwardOf(sel) } : null;
  }
  return null;
}

/** The window's focus and the pane's dock for `kb-settle` — handed in by the harness at boot
 * (`setWindowFacts`), so the recorder imports no window state of its own. */
let windowFacts: () => { focusId: string | null; dock: string | null } = () => ({ focusId: null, dock: null });
export function setWindowFacts(f: typeof windowFacts) {
  windowFacts = f;
}

/** The keys of a `safe` record (Phase 13, design-p13 §4.6), in order (vitest pins them): who asked
 * (`from`: the check's `safe` command, or the page after a settled resize), the page's own size,
 * and `spike_safe`'s answer — UIKit's insets, frame, orientation, the masks, the delegates, the
 * status bar, the scene's configuration and the first responder's accessory view. Since Phase 15
 * (design-p15 D15.9): the status bar's whole frame, the window's interface orientation (UIKit's raw
 * value), the size classes, the iOS 27.1 `verticalBarEdge` (null before 27.1), the root scroll
 * view's adjusted inset and offset, and the page's own `mqWider` (whether `(min-width: <innerWidth +
 * 1>px)` matches). Numbers, flags and UIKit's own identifiers; never text. */
export const SAFE_KEYS = [
  "from", "iw", "ih", "top", "left", "bottom", "right", "orient", "mask", "delegate", "sceneOrient", "delegateClass", "sceneDelegateClass", "frame", "statusbar", "style", "scene", "accessory",
  "statusbarFrame", "iface", "sizeClass", "verticalBarEdge", "scroll", "mqWider",
] as const;

/** A `safe` record: exactly `SAFE_KEYS`, from one `spike_safe` answer. */
export function safeRecord(native: Record<string, unknown>, from: "cmd" | "settle", iw: number, ih: number): Record<(typeof SAFE_KEYS)[number], unknown> {
  const out = {} as Record<(typeof SAFE_KEYS)[number], unknown>;
  for (const k of SAFE_KEYS) out[k] = native[k] ?? null;
  out.from = from;
  out.iw = iw;
  out.ih = ih;
  return out;
}

/** The keys of a `kb-settle` record, in order (vitest pins them). `scrollTop` is the outline
 * scroller's (gate 4's G4-2: the device re-check reads what moved it between `kb-pre` and here). */
export const KB_SETTLE_KEYS = [
  "ih", "iw", "vvh", "vvTop", "docScrollY", "scroller", "caret", "bar", "selBar", "active", "focusId", "pane", "activeRect", "cover", "scrollTop",
] as const;

/** A `kb-settle` record (also what the harness's `dump` writes): the page's geometry once the
 * keyboard has settled — rects and ids, never text. */
export function kbSettleFacts(): Record<(typeof KB_SETTLE_KEYS)[number], unknown> {
  const vv = window.visualViewport;
  const bar = document.querySelector<HTMLElement>(".kb-bar");
  const selBar = document.querySelector<HTMLElement>("[data-selection-bar]");
  const shell = document.querySelector(".focus-pane-shell");
  const active = document.activeElement;
  const ws = windowFacts();
  const cover = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--pf-kb-cover"));
  const outline = document.querySelector<HTMLElement>(".outline-scroll");
  return {
    ih: window.innerHeight,
    iw: window.innerWidth,
    vvh: vv ? rnd(vv.height) : null,
    vvTop: vv ? rnd(vv.offsetTop) : null,
    docScrollY: rnd(document.scrollingElement?.scrollTop ?? window.scrollY),
    scroller: boxOf(document.querySelector(".outline-scroll")),
    caret: caretBox(),
    bar: bar
      ? { mode: bar.dataset.mode ?? null, rect: boxOf(bar), actions: [...bar.querySelectorAll<HTMLElement>("[data-kb-action]")].map((b) => b.dataset.kbAction ?? "") }
      : null,
    selBar: selBar ? { count: Number(selBar.dataset.count ?? NaN), rect: boxOf(selBar) } : null,
    active: describe(active),
    focusId: ws.focusId,
    pane: { dock: ws.dock, open: !!shell?.classList.contains("open"), forced: shell ? shell.getAttribute("data-forced") === "true" : null },
    activeRect: active instanceof HTMLElement && active !== document.body ? (() => { const r = active.getBoundingClientRect(); return { top: rnd(r.top), bottom: rnd(r.bottom) }; })() : null,
    cover: Number.isFinite(cover) ? cover : 0,
    scrollTop: outline ? rnd(outline.scrollTop) : null,
  };
}

/** A `follow` record (gate 4's G4-2): one scroll of the caret follow — what scheduled it (`why`:
 * keyboard, resize, selection, focus, tap, watch or teardown), the scroll `d` (px, positive down),
 * the caret line and the box it judged (client px) and the scroller's offset before it; null for a
 * detail of any other shape. Numbers only — never the field's text. */
export function followRecord(d: unknown): { why: string; d: number; caret: { top: number; bottom: number }; box: { top: number; bottom: number }; scrollTop: number } | null {
  if (typeof d !== "object" || d === null) return null;
  const r = d as Record<string, unknown>;
  const span = (v: unknown) => {
    const o = v as { top?: unknown; bottom?: unknown } | null;
    return o && typeof o.top === "number" && typeof o.bottom === "number" ? { top: rnd(o.top), bottom: rnd(o.bottom) } : null;
  };
  const caret = span(r.caret);
  const box = span(r.box);
  if (typeof r.why !== "string" || typeof r.d !== "number" || typeof r.scrollTop !== "number" || !caret || !box) return null;
  return { why: r.why, d: rnd(r.d), caret, box, scrollTop: rnd(r.scrollTop) };
}

/** Phase 12's listeners: the keyboard event (mobile only — the desktop has no keyboard to
 * observe) and gate 4's `kb-end` and `follow` beside it, the selection in an editable, and a bar's
 * taps. */
function installKeyboardRecords() {
  let lastResize = performance.now();
  const resized = () => (lastResize = performance.now());
  on("resize", resized, false);
  window.visualViewport?.addEventListener("resize", resized);
  cleanups.push(() => window.visualViewport?.removeEventListener("resize", resized));
  if (platform === "mobile") {
    // The outline's own scroll too (gate 4's G4-2): a `kb-settle` is the page once nothing has moved
    // for 150 ms — on iOS the virtualizer's held-back correction lands after the follow's scroll, and
    // the follow's watch answers it, so a settle read before both would record a passing moment.
    let lastScroll = 0;
    const scrolled = (e: Event) => {
      if (e.target instanceof Element && e.target.classList.contains("outline-scroll")) lastScroll = performance.now();
    };
    document.addEventListener("scroll", scrolled, { capture: true, passive: true });
    cleanups.push(() => document.removeEventListener("scroll", scrolled, { capture: true }));
    let settle: ReturnType<typeof setTimeout> | null = null;
    const un = onKeyboard((raw) => {
      if (!isKeyboardPayload(raw)) return;
      const p = raw;
      lastKeyboard = p;
      spikeLog("kb", kbRecord(p));
      // At the event, before anything the page does about it runs a frame.
      const scroller = document.querySelector<HTMLElement>(".outline-scroll");
      spikeLog("kb-pre", {
        seq: p.seq,
        ih: window.innerHeight,
        vvh: window.visualViewport ? rnd(window.visualViewport.height) : null,
        vvTop: window.visualViewport ? rnd(window.visualViewport.offsetTop) : null,
        docScrollY: rnd(document.scrollingElement?.scrollTop ?? window.scrollY),
        scroller: scroller ? { scrollTop: rnd(scroller.scrollTop) } : null,
        caret: caretBox(),
      });
      // Once 150 ms have passed with no resize (`windowChrome.ts`'s RESIZE_SETTLE_MS), or 600 ms.
      const t0 = performance.now();
      if (settle) clearTimeout(settle);
      const poll = () => {
        const now = performance.now();
        if (now - Math.max(lastResize, lastScroll, t0) >= 150 || now - t0 >= 600) {
          settle = null;
          spikeLog("kb-settle", { seq: p.seq, waited: Math.round(now - t0), ...kbSettleFacts() });
          return;
        }
        settle = setTimeout(poll, 25);
      };
      settle = setTimeout(poll, 25);
    });
    cleanups.push(() => void un.then((f) => f()));
    // `kb-end`: how a hide the page armed to end the edit ended (gate 4's G4-1).
    const onEnd = (e: Event) => {
      const r = kbEndRecord((e as CustomEvent).detail);
      if (r) spikeLog("kb-end", r);
    };
    window.addEventListener(HIDE_END_EVENT, onEnd);
    cleanups.push(() => window.removeEventListener(HIDE_END_EVENT, onEnd));
    // `follow`: each scroll of the caret follow (gate 4's G4-2).
    const onFollow = (e: Event) => {
      const r = followRecord((e as CustomEvent).detail);
      if (r) spikeLog("follow", r);
    };
    window.addEventListener(FOLLOW_EVENT, onFollow);
    cleanups.push(() => window.removeEventListener(FOLLOW_EVENT, onFollow));
  }
  // `sel`: the selection in a focused editable, at most one record per 100 ms — the last change
  // of a burst always written (a trailing record).
  let lastSel = -Infinity;
  let pending: ReturnType<typeof setTimeout> | null = null;
  const writeSel = () => {
    pending = null;
    lastSel = performance.now();
    const a = document.activeElement;
    spikeLog("sel", selRecord(describe(a), editableSelection()));
  };
  const onSel = () => {
    const a = document.activeElement;
    const editable = a instanceof HTMLTextAreaElement || a instanceof HTMLInputElement || (a instanceof HTMLElement && a.isContentEditable);
    if (!editable || pending) return;
    const wait = 100 - (performance.now() - lastSel);
    if (wait <= 0) writeSel();
    else pending = setTimeout(writeSel, wait);
  };
  document.addEventListener("selectionchange", onSel);
  cleanups.push(() => document.removeEventListener("selectionchange", onSel));
  // `strip`: a tap on a keyboard-toolbar or selection-bar button.
  let lastKind = "?";
  on("pointerdown", (e) => (lastKind = e.pointerType));
  on("click", (e) => {
    const t = e.target instanceof Element ? e.target : null;
    const kb = t?.closest<HTMLElement>("[data-kb-action]");
    const sb = t?.closest<HTMLElement>("[data-sel-action]");
    if (!kb && !sb) return;
    spikeLog("strip", { bar: kb ? "kb" : "sel", action: kb ? kb.dataset.kbAction : sb!.dataset.selAction, active: describe(document.activeElement), via: lastKind });
  });
}

export function uninstallRecorder() {
  for (const c of cleanups.splice(0)) c();
  installed = false;
}

export function latencyStats(xs: number[]) {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const q = (p: number) => s[Math.min(s.length - 1, Math.floor(s.length * p))];
  return { n: s.length, p50: q(0.5), p95: q(0.95), max: s[s.length - 1] };
}

// Module-level state must never be split across HMR generations — decline hot updates.
if (import.meta.hot) {
  import.meta.hot.accept(() => import.meta.hot?.invalidate());
}
