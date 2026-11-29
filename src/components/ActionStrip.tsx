import { useLayoutEffect, type MouseEvent as ReactMouseEvent, type ReactNode, type Ref, type RefObject } from "react";
import "./ActionStrip.css";

/** The pieces the mobile bottom bars share — the keyboard toolbar (Phase 12.1, `KeyboardBar.tsx`)
 * and the selection bar (12.3) — on the shell that follows the SPARC Design System's Graph Controls
 * Row (`ActionStrip.css` says how). Mobile only: neither bar is rendered on the Mac. */

/** Publish a mounted bar's footprint as `--pf-bottom-bar` on `<html>`: its height plus its margins
 * above and below (2 × 0.5em at the strip's font, `fontPx`), kept current by a ResizeObserver, and
 * `0px` once it unmounts. The shell's bottom clearance, the template sheet, Settings, the notice
 * and the spike panel read it (styles.css, "Touch, part 2"). The two bars never coexist, so one
 * property serves both. A transform (the toolbar's entrance) moves the bar but not its height. */
export function useBottomBar(ref: RefObject<HTMLElement | null>, fontPx: number): void {
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const root = document.documentElement;
    const write = () => root.style.setProperty("--pf-bottom-bar", `${el.getBoundingClientRect().height + fontPx}px`);
    write();
    const ro = new ResizeObserver(write);
    ro.observe(el);
    return () => {
      ro.disconnect();
      root.style.setProperty("--pf-bottom-bar", "0px");
    };
  }, [ref, fontPx]);
}

/** A press on the strip's own padding or a divider keeps the caret (the field being edited, and so
 * the soft keyboard) — a MOUSEDOWN prevent, never a pointer event's (Phase 10, rule 2). A press on
 * a button is left to the button, which keeps the caret itself. */
export function keepCaretOnStripPress(e: ReactMouseEvent): void {
  if (e.target instanceof Element && e.target.closest("button")) return;
  e.preventDefault();
}

/** The thin rule between two groups, for the eye only (the Graph Controls Row's RowDivider). */
export function StripDivider() {
  return <span className="strip-divider" aria-hidden="true" />;
}

/** One bar button: `.strip-btn` (36 × 36 at scale 1, the house rule's highlights) with a 44 pt
 * target (`.touch-hit`). Its MOUSEDOWN is prevented, so a press keeps the caret, the selection
 * under it and the soft keyboard (Phase 10 rule 2: never a pointer event); it acts in `onClick`.
 * Inert is `aria-disabled` and a click that only runs `onInertPress` (the selection bar's Fold says
 * why it cannot) — never `disabled`, whose press blurs the editor. A label button (the selection
 * bar's Done) passes its trimmed label as `children`: the same 0.5em on all four sides round it.
 * `tone: "warning"` inks it amber, the row menu's tone for a delete ⌘Z undoes. */
export function StripButton(p: {
  label: string;
  /** `{"data-kb-action": "indent"}` or `{"data-sel-action": …}`: what the checks and the recorder read. */
  data: Record<`data-${string}`, string>;
  inert?: boolean;
  onPress: (e: ReactMouseEvent<HTMLButtonElement>) => void;
  onInertPress?: () => void;
  children: ReactNode;
  buttonRef?: Ref<HTMLButtonElement>;
  popup?: { expanded: boolean };
  tone?: "warning";
}) {
  return (
    <button
      ref={p.buttonRef}
      type="button"
      className={"strip-btn touch-hit" + (p.tone ? ` strip-tone-${p.tone}` : "")}
      aria-label={p.label}
      aria-disabled={p.inert ? "true" : undefined}
      aria-haspopup={p.popup ? "menu" : undefined}
      aria-expanded={p.popup ? p.popup.expanded : undefined}
      {...p.data}
      onMouseDown={(e) => e.preventDefault()}
      onClick={(e) => {
        if (p.inert) {
          p.onInertPress?.();
          return;
        }
        p.onPress(e);
      }}
    >
      {p.children}
    </button>
  );
}
