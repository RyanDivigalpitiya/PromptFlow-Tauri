import { useEffect, useLayoutEffect, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { invoke } from "@tauri-apps/api/core";
import { popoverModel } from "../lib/syncPopover";
import { useSettings } from "../state/settings";
import { useSync, type SyncStatus } from "../state/sync";
import {
  placePopover,
  POPOVER_BLUR,
  POPOVER_FILL,
  POPOVER_RADIUS,
  POPOVER_SHADOW,
  POPOVER_STYLE,
  PopoverTail,
  TAIL_REACH,
  type PopoverBox,
  type PopoverPhase,
} from "./popover/PopoverTail";

/** How often the open popover re-reads the status — a fresh "waiting to send" count, and the
 * "synced … ago" line ticking. Stops when it closes. */
const REFRESH_MS = 2000;
/** How long the first tap on "Send the deletions" stays armed for the second. */
const ARM_MS = 4000;

/** The mobile sync popover (Phase 8.5, design D8.16): where sync stands, what is waiting,
 * Sync Now, the conflicts flag and the mass-delete hold with its consequence — opened from
 * the TopBar's indicator, which on mobile is always there.
 *
 * It follows the SPARC Design System's popover construction, step for step
 * (`popover/PopoverTail.tsx`): three-phase open state; placed once, on OPEN, in a layout
 * effect; portaled to <body>, fixed, above the Settings sheet; the tail first, in the
 * panel's own fill; no border, no outline; the content box `relative` and the scroller;
 * the grow-out-of-the-trigger motion; dismissed by an outside pointerdown or Escape, both
 * in CAPTURE; inert while closing.
 *
 * "Send the deletions" takes TWO taps on a touch screen (attack-security m16): a delete that
 * size is not undone by the hub, and a confirmation covers the device for ten minutes. */
export function SyncPopover({
  anchor,
  phase,
  hide,
  scale,
}: {
  anchor: RefObject<HTMLElement | null>;
  phase: PopoverPhase;
  hide: () => void;
  scale: number;
}) {
  const syncPhase = useSync((s) => s.phase);
  const status = useSync((s) => s.status);
  const { syncNow, confirmMassDelete } = useSync.getState();
  const [box, setBox] = useState<PopoverBox | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [armed, setArmed] = useState(false);
  const panelW = Math.round(300 * scale);

  // Placement — on OPEN only (never on closing: a panel on its way out has finished moving).
  useLayoutEffect(() => {
    if (phase !== "open" || !anchor.current) return;
    const r = anchor.current.getBoundingClientRect();
    setBox(
      placePopover({
        rect: { left: r.left, right: r.right, top: r.top, bottom: r.bottom },
        panelW,
        viewportW: window.innerWidth,
        viewportH: window.innerHeight,
        align: "right",
        prefer: "below",
        tailInset: POPOVER_RADIUS + TAIL_REACH,
      }),
    );
  }, [phase, anchor, panelW]);

  // While open: a fresh status now and every 2 s (`sync_status` recounts what is waiting).
  useEffect(() => {
    if (phase !== "open") return;
    const read = () => {
      setNow(Date.now());
      void invoke<SyncStatus>("sync_status")
        .then((s) => useSync.setState({ status: s }))
        .catch(() => {});
    };
    read();
    const t = window.setInterval(read, REFRESH_MS);
    return () => window.clearInterval(t);
  }, [phase]);

  // Dismissal while open: an outside pointerdown and Escape, both in capture.
  useEffect(() => {
    if (phase !== "open") return;
    const down = (e: PointerEvent) => {
      const t = e.target instanceof Node ? e.target : null;
      if (t && (document.querySelector(".sync-pop")?.contains(t) || anchor.current?.contains(t))) return;
      hide();
    };
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      hide();
    };
    window.addEventListener("pointerdown", down, true);
    window.addEventListener("keydown", key, true);
    return () => {
      window.removeEventListener("pointerdown", down, true);
      window.removeEventListener("keydown", key, true);
    };
  }, [phase, hide, anchor]);

  // The first tap's arming lapses.
  useEffect(() => {
    if (!armed) return;
    const t = window.setTimeout(() => setArmed(false), ARM_MS);
    return () => window.clearTimeout(t);
  }, [armed]);

  if (phase === "hidden" || !box) return null;
  const closing = phase === "closing";
  const m = popoverModel(syncPhase, status, now);
  const motion = box.above
    ? closing
      ? "popover-out-above-right"
      : "popover-in-above-right"
    : closing
      ? "popover-out-below-right"
      : "popover-in-below-right";
  const openSettings = (focus?: "sync-conflicts") => {
    hide();
    useSettings.getState().openSettings(true, focus);
  };

  return createPortal(
    <div
      className={`sync-pop ${motion}`}
      role="dialog"
      aria-label="Sync"
      aria-hidden={closing || undefined}
      style={{
        ...POPOVER_STYLE,
        boxShadow: POPOVER_SHADOW,
        position: "fixed",
        zIndex: 70,
        left: box.left,
        top: box.top,
        bottom: box.bottom,
        width: panelW,
        fontSize: 13 * scale,
        pointerEvents: closing ? "none" : undefined,
      }}
    >
      <PopoverTail side={box.above ? "bottom" : "top"} tailCx={box.tailCx} fill={POPOVER_FILL} blur={POPOVER_BLUR} />
      <div className="sync-pop-body" style={{ maxHeight: box.maxH }}>
        <div className="sync-pop-state">{m.state}</div>
        {m.facts.length > 0 && (
          <div className="sync-pop-facts">
            {m.facts.map((f) => (
              <div key={f}>{f}</div>
            ))}
          </div>
        )}
        {m.error && m.hold == null && (
          <div className="sync-pop-error" role="alert">
            {m.error}
          </div>
        )}
        {m.notice && <div className="sync-pop-notice">{m.notice}</div>}
        {m.hold && (
          <div className="sync-confirm sync-pop-hold">
            <div>{m.hold}</div>
            <button
              className="mini-btn mini-btn-danger"
              onClick={() => {
                if (!armed) {
                  setArmed(true);
                  return;
                }
                setArmed(false);
                confirmMassDelete();
              }}
            >
              {armed ? "Tap again to send them" : "Send the deletions"}
            </button>
          </div>
        )}
        {m.conflicts > 0 && (
          <button className="sync-pop-row" onClick={() => openSettings("sync-conflicts")}>
            {m.conflicts} kept from sync conflicts — Review
          </button>
        )}
        {m.unpaired && (
          <button className="sync-pop-row" onClick={() => openSettings()}>
            Pair this device…
          </button>
        )}
        <div className="sync-pop-actions">
          {!m.unpaired && (
            <button className="mini-btn sync-pop-now" disabled={!m.canSyncNow} onClick={syncNow}>
              Sync Now
            </button>
          )}
          <button className="mini-btn" onClick={() => openSettings()}>
            Settings…
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
