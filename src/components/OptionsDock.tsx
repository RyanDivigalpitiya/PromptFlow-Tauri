// @sparc-design-system component=popups-menus/options-dock sha=a770bf4 role=origin
// Born in this app and promoted to SPARC_DESIGN_SYSTEM — change it here and promote again, or tune it there and re-adopt.
import { memo, useEffect, useRef, useState } from "react";
import type React from "react";
import { tapRegionRef } from "../lib/touchPress";
import { setAutoCollapse, setShowMarker, setShowStageNumbers } from "../lib/trackerView";
import { useWindowState } from "../state/windowState";
import { Toggle } from "./toggles/Toggle";

/**
 * Presentation Mode's options dock (the Project Tracker plan's step 5.6; the approved mockup's
 * Presentation.dc.html `.pm-dock` and its behaviour script's dockPress / dockShow / dockLeave / dockShut,
 * pt.css's `.pm-dock` … `.pm-opt`, ported in ProjectTracker.css). It sits in Presentation Mode's bottom area
 * (`.pm-bottom`, ProjectTracker.tsx), mounted only while presenting, and it starts closed at every entry.
 *
 * At rest it is three bare dots — no border, no fill. A mouse coming onto them (Ryan, 2026-12-23), a click or
 * a tap opens the row of the three switches, SHOW CURRENT MARKER, AUTO-COLLAPSE OTHER CHEVRONS and SHOW STAGE NUMBERS (Ryan, 2026-12-23): the row opens from zero width (grid columns
 * 0fr → 1fr) with its content centred in the clip, so it grows outwards from where the dots were, while the
 * dots fade and stretch (scaleX 2.4), all on one clock, 500 ms of cubic-bezier(0.16, 1, 0.3, 1), the same
 * both ways. The dock is 44 / 14 em tall in both states, so nothing above it moves.
 *
 * How it closes depends on what opened it, read at the dots' pointerdown (WebKit's click is a `mouse`
 * PointerEvent whatever pressed, so the click cannot say): a MOUSE, whether it hovered or clicked (a trackpad's pointer too) leaving the dock
 * closes it; opened by a finger, a pen or a key (a click with no pointer before it), which have no hover, a
 * press anywhere outside the dock closes it as well (D19) — the mockup's scrim (`.pm-dockscrim`, a fixed layer
 * under the dock), which takes that press, so it does nothing else. Decided
 * here: Escape closes an open dock too, prevented in capture, so Presentation Mode's own Esc stands down (the
 * first Esc closes the dock, the next leaves Presentation Mode), as with the PROJECTS menu — and it stays closed
 * under a mouse that has not moved off it: the dots coming back beneath the pointer are not the pointer coming to them.
 *
 * The switches follow the SPARC Design System: its Toggle (`toggles/Toggle.tsx`, adopted at 3d02d33 in step
 * 5.7), the plain track with no on colour, 36 × 20 at the tracker's em (D17). Each is bound to the window's
 * view (D12, `present.showMarker`, default on, `present.autoCollapse`, default off, and `present.showStageNumbers`, default on) and flips it through
 * `updateTracker`, read from the view at the click: per window, persisted, never synced. Switching SHOW
 * CURRENT MARKER puts every dragged marker back to its default (D15, `setShowMarker`); the marker itself is
 * ProjectTracker.tsx's (step 5.8). AUTO-COLLAPSE is what `TrackerChevron` reads on an expand (D16, step 5.5). Nothing here takes a
 * Tab stop (D20), and a press keeps the outline's caret (the pane's `keepCaret`).
 */
export const OptionsDock = memo(function OptionsDock({ showMarker, autoCollapse, showStageNumbers }: { showMarker: boolean; autoCollapse: boolean; showStageNumbers: boolean }) {
  /** Open, and whether a finger, a pen or a key opened it (then a press outside closes it, not a leave). */
  const [state, setState] = useState<{ open: boolean; touch: boolean }>({ open: false, touch: false });
  /** What pressed the dots last (`pointerType`), taken by the click that follows. */
  const pressedBy = useRef<string | null>(null);
  const open = state.open;
  const shut = () => setState({ open: false, touch: false });
  /** Escape closed the row under the mouse: hovering opens nothing until it has left the dock. */
  const escaped = useRef(false);
  const dockRef = useRef<HTMLDivElement>(null);

  // Escape, while it is open: closes it, and is Presentation Mode's no longer (prevented, in capture — every
  // window bubble listener, Presentation Mode's Esc among them, sees it prevented).
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || e.isComposing || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
      e.preventDefault();
      escaped.current = dockRef.current?.matches(":hover") ?? false;
      setState({ open: false, touch: false });
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [open]);

  const onDotsEnter = (e: React.PointerEvent) => {
    // A row a finger opened keeps its scrim when a stray mouse event follows the tap (an iPad with a trackpad).
    if (e.pointerType === "mouse" && !escaped.current) setState((s) => (s.open ? s : { open: true, touch: false }));
  };
  const onDotsDown = (e: React.PointerEvent) => {
    pressedBy.current = e.pointerType;
  };
  const onDotsClick = (e: React.MouseEvent) => {
    // A click with no press before it (`detail` 0: a key, assistive tech) is no pointer's.
    const by = e.detail === 0 ? null : pressedBy.current;
    pressedBy.current = null;
    setState({ open: true, touch: by !== "mouse" });
  };
  // The mockup's dockLeave: a MOUSE leaving the dock closes it, whatever opened it (a finger's pointerleave,
  // which follows its lift, is no leave).
  const onLeave = (e: React.PointerEvent) => {
    if (e.pointerType !== "mouse") return;
    escaped.current = false;
    if (open) shut();
  };
  const flipMarker = () => useWindowState.getState().updateTracker((v) => setShowMarker(v, !v.present.showMarker));
  const flipAuto = () => useWindowState.getState().updateTracker((v) => setAutoCollapse(v, !v.present.autoCollapse));
  const flipNumbers = () => useWindowState.getState().updateTracker((v) => setShowStageNumbers(v, !v.present.showStageNumbers));

  return (
    <>
      {open && state.touch ? (
        // A finger has no hover: after a tap (or a key) opened the row, a press anywhere outside closes it.
        <button ref={tapRegionRef} type="button" className="pm-dockscrim" tabIndex={-1} aria-label="Hide the presentation options" onClick={shut} />
      ) : null}
      <div ref={dockRef} className={"pm-dock" + (open ? " pm-open" : "")} onPointerLeave={onLeave}>
        <button type="button" className="pm-dots" tabIndex={-1} aria-label="Presentation options" aria-expanded={open} onPointerEnter={onDotsEnter} onPointerDown={onDotsDown} onClick={onDotsClick}>
          <i />
          <i />
          <i />
        </button>
        <div className="pm-row">
          <div className="pm-rowin">
            <div className="pm-rowpad">
              <div className="pm-opt">
                <span>Show current marker</span>
                <Toggle checked={showMarker} onChange={flipMarker} ariaLabel="Show current marker" tabIndex={-1} />
              </div>
              <div className="pm-opt">
                <span>Auto-collapse other chevrons</span>
                <Toggle checked={autoCollapse} onChange={flipAuto} ariaLabel="Auto-collapse other chevrons" tabIndex={-1} />
              </div>
              <div className="pm-opt">
                <span>Show stage numbers</span>
                <Toggle checked={showStageNumbers} onChange={flipNumbers} ariaLabel="Show stage numbers" tabIndex={-1} />
              </div>
            </div>
          </div>
        </div>
      </div>
    </>
  );
});
