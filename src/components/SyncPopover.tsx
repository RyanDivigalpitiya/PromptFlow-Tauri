import { useEffect, useLayoutEffect, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { invoke } from "@tauri-apps/api/core";
import { syncPopoverScale } from "../lib/chromeFit";
import { count } from "../lib/counts";
import { isPhantomPress } from "../lib/platform";
import { popoverModel } from "../lib/syncPopover";
import { useSettings } from "../state/settings";
import { useSync, type SyncStatus } from "../state/sync";
import { SendDeletions } from "./SendDeletions";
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

/** The mobile sync popover (Phase 8.5, design D8.16): where sync stands, what is waiting,
 * Sync Now, the conflicts flag and the mass-delete hold with its consequence — opened from
 * the TopBar's indicator, which on mobile is always there.
 *
 * It follows the SPARC Design System's popover construction, step for step
 * (`popover/PopoverTail.tsx`): three-phase open state; placed once, on OPEN, in a layout
 * effect; portaled to <body>, fixed, above the Settings sheet; the tail first, in the
 * panel's own fill; no border, no outline; the content box `relative` and the scroller;
 * the grow-out-of-the-trigger motion; dismissed by an outside pointerdown or Escape, both
 * in CAPTURE, or by a resize (the anchor moves); inert while closing.
 *
 * "Send the deletions" takes TWO taps on a touch screen (attack-security m16; `SendDeletions`,
 * shared with Settings ▸ Sync): a delete that size is not undone by the hub, and a
 * confirmation covers the device for ten minutes.
 *
 * Its own width fit (Phase 13, D13.4): the TopBar's scale is capped again so the panel (300px at
 * scale 1) is never wider than the window less the placement's 8px a side (`syncPopoverScale`) —
 * at the font's cap on a phone it was 540px wide, Sync Now and Settings off-screen. The width is
 * read at render; the popover closes on a resize, so a stale width never stays. */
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
  const { syncNow } = useSync.getState();
  const [box, setBox] = useState<PopoverBox | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const fit = syncPopoverScale(scale, window.innerWidth);
  const panelW = Math.round(300 * fit);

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

  // Dismissal while open: an outside pointerdown and Escape, both in capture — and a resize
  // or a rotation (Split View, Stage Manager, turning the iPad). The indicator is
  // right-aligned, so its anchor really moves while the fixed panel stays where it was
  // placed: the tail would point at nothing, or the panel sit off-screen. The SPARC Design
  // System's popover closes on resize for exactly that case.
  useEffect(() => {
    if (phase !== "open") return;
    const down = (e: PointerEvent) => {
      // iPadOS's fake mouse press (a pointerdown on <html> at (−1, −1), before a finger tap
      // that follows trackpad use) is nobody's press: dismissing on it would close the
      // popover under the tap meant for its Sync Now (attack-p2-1 M1). Never cancelled.
      if (isPhantomPress(e)) return;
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
    window.addEventListener("resize", hide);
    return () => {
      window.removeEventListener("pointerdown", down, true);
      window.removeEventListener("keydown", key, true);
      window.removeEventListener("resize", hide);
    };
  }, [phase, hide, anchor]);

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
        fontSize: 13 * fit,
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
            <SendDeletions twoTaps className="mini-btn mini-btn-danger touch-hit" />
          </div>
        )}
        {m.conflicts > 0 && (
          <button className="sync-pop-row touch-hit" onClick={() => openSettings("sync-conflicts")}>
            {count(m.conflicts)} kept from sync conflicts — Review
          </button>
        )}
        {m.unpaired && (
          <button className="sync-pop-row touch-hit" onClick={() => openSettings()}>
            Pair this device…
          </button>
        )}
        <div className="sync-pop-actions">
          {!m.unpaired && (
            <button className="mini-btn sync-pop-now touch-hit" disabled={!m.canSyncNow} onClick={syncNow}>
              Sync Now
            </button>
          )}
          <button className="mini-btn sync-pop-settings touch-hit" onClick={() => openSettings()}>
            Settings…
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
