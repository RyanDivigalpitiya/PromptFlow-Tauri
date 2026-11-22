// @sparc-design-system component=modals-dialogs/modal sha=8c1ff77 role=adopted
// Copied from SPARC_DESIGN_SYSTEM — tune it there and re-adopt; a change made here goes back with /promote-ui-component.
// Adopted from the SPARC Design System — components/modals-dialogs/modal, rev 1,
// SPARC_DESIGN_SYSTEM @ 8c1ff77 (identical at 661641e). Ported AS WRITTEN apart from what
// PromptFlow has to translate, each marked "PromptFlow:" below:
//   1. No Tailwind: every class is `Modal.css`, in EM off the scrim's inline font-size
//      (`16 × scale`), so the dialog rides ⌘+/⌘− as the rest of the chrome does (CLAUDE.md,
//      *Chrome scales*; attack-p2-0 M2). At scale 1 every size is the Design System's rem.
//      `widthClass` takes Modal.css's `sds-max-w-*` classes.
//   2. `scale` — the chrome scale the caller rides (the template sheet's and Settings').
//   3. z-index 75, not 50: above PromptFlow's template sheet (60) and popovers (70), below
//      its app notice (80). The Design System's 50 assumes its own modal stack.
//   4. Escape binds in window CAPTURE and, when this modal answers it, stops it all three
//      ways. PromptFlow's template sheet claims Escape in a React BUBBLE handler and its
//      outline in window handlers, so a bubble-phase listener here ran after them: one
//      Escape would also have closed the sheet behind the ask.
//   5. The dialog box is `role="dialog"`, `aria-modal`, `aria-labelledby` its title
//      (attack-p2-1 M2): VoiceOver is told a dialog opened.
//   6. A press anywhere in the modal keeps the caret where it was: the scrim's MOUSEDOWN is
//      prevented (never a pointer event — CLAUDE.md, *Pointer gestures*, rule 2). Nothing
//      in a PromptFlow modal takes focus; without it a press would blur the row editor
//      behind, clear the outline's focus and prune an empty node.
// The rest — the dismissal rules, the topmost-only Escape, the scrim's press-AND-release
// tracking, the dismiss lock, the layout and the motion — is the Design System's,
// unchanged. Update it from there, never by hand here.
//
// MODAL — a SPARC UI Component (components/modals-dialogs/modal).
//
// SPARC CS's one dialog shell (`components/Modal.tsx`): a full-window scrim, a
// rounded dashboard-coloured dialog centred on it, a title row with the ✕ (and an
// optional back chevron for drill-down views), and the body. Every SPARC CS
// dialog — New Experiment, Log Event, the delete and upload confirms, the update
// popup — is this shell with its own children.
//
// Props-driven: the caller owns `open` and closes it in `onClose`. It dismisses on
// the ✕, on Escape (topmost modal only) and on a press-AND-release on the bare
// scrim, and holds itself open while a descendant has a native OS dialog up
// (`useModalDismissLock`, below). `animated` opts into a fade + scale on open and
// close and a smooth body-height grow as async content loads; `portal` renders it
// on <body>; `flush` drops the body's inset for an edge-to-edge child.
//
// EQUAL PADDING (the house rule): the header and the body are both `p-5`, so the
// title, the ✕ and the body's content share one 20px inset on every edge, and the
// scrim's inset is `p-4`. The gap between the title row and the body is therefore
// header-bottom + body-top, 40px.

import {
  createContext,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type SVGProps,
} from "react";
import { createPortal } from "react-dom";
import "./Modal.css";

// Enter/exit timing for `animated` modals. Kept in sync with the Tailwind
// duration-200 on the dialog + scrim so the element unmounts exactly when its
// fade-out finishes. (PromptFlow: Modal.css's `.sds-modal-anim` 200ms.)
const ANIM_MS = 200;

// ⚠ ONE LINE OF TITLE IS SHORTER THAN THE BUTTONS BESIDE IT. A trimmed title line
// is its cap band — 0.72em, the bundled Helvetica Bold's cap height (1474/2048) —
// while the ✕ and the back chevron are h-5. The top row used to `items-center`
// them, which is right for one line and wrong for two: a title that WRAPS (a long
// title at a large interface size) had the ✕ centred on the whole block, between
// its lines. So the row is `items-start`, and the top-row label is pushed down by
// half the difference — which lands a one-line title exactly where centring put it
// (measured identical in both engines) and keeps line ONE of a wrapped title on
// the buttons' centre line. MUST STAY IN SYNC with the buttons' `h-5`.
// PromptFlow: `.sds-modal-nudge` in Modal.css.
const TITLE_ROW_NUDGE = "sds-modal-nudge";

// While a modal spawns a native OS dialog — a folder picker or Save-As dialog the
// app's backend pops on the operator's own machine — the modal must stop
// dismissing itself on Escape / scrim-click. On macOS such a dialog does NOT
// steal keyboard focus from the WebView, so an Escape meant to cancel the OS
// picker lands on the WebView instead, closing THIS modal and leaving the OS
// dialog orphaned on screen. A descendant that opens one calls `acquire()` for the
// duration of the native call to hold the modal open; the returned fn releases
// the hold and re-enables dismissal.
type ModalDismissLock = { acquire: () => () => void };
const NOOP_DISMISS_LOCK: ModalDismissLock = { acquire: () => () => {} };
const ModalDismissLockContext = createContext<ModalDismissLock>(NOOP_DISMISS_LOCK);

/** The enclosing modal's dismiss lock. Safe to call outside a <Modal> — falls
 *  back to a no-op lock. */
export function useModalDismissLock(): ModalDismissLock {
  return useContext(ModalDismissLockContext);
}

type Props = {
  open: boolean;
  onClose: () => void;
  // Usually a plain string. ReactNode so a modal whose title changes MEANING with
  // its phase can recolour it and prefix an icon (a "⚠ BLOCKED" upload). The <h2>
  // supplies the 2xl / bold / uppercase / tracking and `text-off-white`; a node
  // that sets its own colour overrides that by sitting on the child. Keep such a
  // node a flex row with `text-trim block` on the text span — the h2's own
  // text-trim cannot reach inside it, and a bare inline span silently no-ops the
  // trim in Chromium.
  title: ReactNode;
  children: ReactNode;
  widthClass?: string;
  // Optional faded overline at the same font size as the title (an "eyebrow" —
  // "Sensor" above a sensor's name). When set, the eyebrow shares the top row
  // with the ✕ and the title drops to its own row below both.
  eyebrow?: string;
  // When set, a back chevron renders left of the title (for drill-down views — a
  // Log Event popup's Customize flow). The ✕ still closes the whole modal.
  onBack?: () => void;
  // Opt-in motion: fade + subtle scale on open/close AND a smooth body-height grow
  // as (async) content loads. OFF by default: instant mount/unmount, no exit
  // delay. (Animating every modal would blank the identity-gated ones — a detail
  // modal that derives both `open` and its children from one nullable prop —
  // during the exit window, so the treatment stays opt-in.)
  animated?: boolean;
  // Opt-in: render through a portal on <body> instead of inline. Every modal is
  // `fixed inset-0 z-50`, so with two of them mounted the one PAINTED ON TOP is
  // simply the one later in document order — and an app-global modal mounted
  // above the page (a quit guard above the login gate) is EARLIER than every modal
  // the page opens, so it would render underneath their opaque scrim and read as
  // a dead close button. A body portal always lands after the app's root, which
  // fixes the paint order and the Escape ownership below with one rule instead of
  // a z-index arms race.
  portal?: boolean;
  // Opt-in: drop the body's `p-5` so a child can run its own content EDGE TO EDGE
  // of the dialog (column dividers that must reach the dialog's sides and meet its
  // rounded corners). A flush child owns ALL of its own insets, its footer's too.
  flush?: boolean;
  // PromptFlow: the chrome scale this dialog rides (⌘+/⌘−). Everything inside is em off
  // the scrim's `16 × scale` px, which is the Design System's rem at scale 1.
  scale?: number;
};

export function Modal({
  open,
  onClose,
  title,
  children,
  widthClass = "sds-max-w-4xl",
  eyebrow,
  onBack,
  animated = false,
  portal = false,
  flush = false,
  scale = 1,
}: Props) {
  // Mount/unmount state machine. For `animated` modals the EXIT animation must
  // play before the node leaves the tree: `render` keeps it mounted; `entered`
  // drives the fade+scale. For NON-animated modals `render` just mirrors `open`
  // (instant) and `entered` stays true (no transition).
  const [render, setRender] = useState(open);
  const [entered, setEntered] = useState(!animated);
  // PromptFlow: the title's id, for the dialog's `aria-labelledby`.
  const titleId = useId();

  useEffect(() => {
    // The state machine is animated-only. Non-animated modals derive visibility
    // straight from `open` (below), so they stay synchronous (no extra render
    // tick, no exit delay).
    if (!animated) return;
    if (open) {
      setRender(true);
      const id = requestAnimationFrame(() => setEntered(true));
      return () => cancelAnimationFrame(id);
    }
    setEntered(false);
    const id = window.setTimeout(() => setRender(false), ANIM_MS);
    return () => window.clearTimeout(id);
  }, [open, animated]);

  const visible = animated ? render : open;

  // Ref-counted so overlapping native dialogs each have to release before
  // dismissal is re-enabled. Read live inside the keydown / scrim handlers, so a
  // ref (not state) — no re-render on acquire/release.
  const dismissLockCount = useRef(0);
  const dismissLock = useMemo<ModalDismissLock>(
    () => ({
      acquire: () => {
        dismissLockCount.current += 1;
        let released = false;
        return () => {
          if (released) return;
          released = true;
          dismissLockCount.current -= 1;
        };
      },
    }),
    [],
  );

  // Scrim dismissal has to survive a drag that STARTS inside the dialog. A DOM
  // `click` fires on the nearest common ancestor of its press and release targets
  // — so select-dragging text in one of the dialog's inputs and releasing the
  // button out over the scrim delivered a click whose target IS the scrim, and
  // the modal dismissed mid-edit, wiping a half-configured form. The dialog's
  // `stopPropagation` cannot help: that click never passes through the dialog.
  //
  // So the click still DECIDES the dismiss (unchanged timing), but it only counts
  // when the pointer gesture behind it began AND ended on the scrim element
  // itself — tracked below.
  const backdropRef = useRef<HTMLDivElement>(null);
  const backdropGesture = useRef(false);

  useEffect(() => {
    if (!visible) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      // Ignore Escape while a native OS dialog is up (see ModalDismissLock).
      if (dismissLockCount.current !== 0) return;
      // ONLY THE TOPMOST MODAL ANSWERS ESCAPE. Every instance listens on
      // `window`, so with two modals mounted an unqualified handler closed BOTH —
      // one keypress meant to dismiss a confirm also wiped the half-configured
      // form underneath it. Topmost is decided by document order (which is also
      // paint order: every scrim is z-50), so this stays correct for a nested
      // confirm rendered inside its parent's subtree AND for a `portal` modal,
      // which always lands after the app's root.
      //
      // RENDERED scrims only, and that filter is load-bearing: a page that keeps
      // hidden tabs mounted (`display: none`) keeps any modal left open on one of
      // them in the document — matching this selector — while the operator works
      // in another. Counting it made an invisible modal the "topmost" one and
      // Escape stopped closing the visible one entirely. A display:none subtree
      // has no client rects, which is the cheap cross-engine test for "actually
      // on screen".
      const rendered = Array.from(document.querySelectorAll<HTMLElement>("[data-modal-backdrop]")).filter(
        (el) => el.getClientRects().length > 0,
      );
      if (rendered.length > 0 && rendered[rendered.length - 1] !== backdropRef.current) {
        return;
      }
      // PromptFlow: this modal is the topmost layer and answers the Escape, so nothing
      // under it may also act on it — said all three ways, as the house popups do.
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      onClose();
    };
    // POINTER events at window/capture, deliberately — not the scrim's own
    // onMouseDown/onMouseUp. Two reasons. (1) Whether a canceled pointerdown
    // still produces its COMPATIBILITY mouse events is engine-dependent, and a
    // drag-select inside a dialog that cancels every pointerdown (to kill the
    // browser's text-drag) routinely ends its sweeps over the scrim, so a
    // mouse-fed flag would be at the mercy of WKWebView-vs-Chromium behaviour on
    // exactly that gesture. (2) Capture phase on window runs before any
    // descendant can stopPropagation, so the flag is rewritten on EVERY press and
    // cannot latch stale — the failure mode that would dismiss on a release the
    // operator never pressed for.
    const onPointerDown = (e: PointerEvent) => {
      // Arm only for a primary-button press on the bare scrim. A press anywhere
      // inside the dialog — or on a menu portaled out of it — disarms, so
      // wherever that drag is released the modal stays open.
      backdropGesture.current = e.button === 0 && e.target === backdropRef.current;
    };
    const onPointerUp = (e: PointerEvent) => {
      // The release must land on the bare scrim too: a press on the scrim dragged
      // INTO the dialog (selecting its text) is not a dismiss either. Testing
      // against THIS instance's element is also what keeps nested modals
      // independent — dismissing an inner confirm must not take the outer popup
      // with it.
      backdropGesture.current = backdropGesture.current && e.target === backdropRef.current;
    };
    const onPointerCancel = () => {
      backdropGesture.current = false;
    };
    // PromptFlow: Escape in CAPTURE (see the header, translation 4).
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("pointerup", onPointerUp, true);
    window.addEventListener("pointercancel", onPointerCancel, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("pointerup", onPointerUp, true);
      window.removeEventListener("pointercancel", onPointerCancel, true);
    };
  }, [visible, onClose]);

  if (!visible) return null;

  const backdropAnim = animated ? `sds-modal-anim${entered ? "" : " sds-modal-out"}` : "";
  // Non-animated keeps a max-width-only transition (a dialog that widens between
  // views); animated also fades + scales from the centre.
  const dialogAnim = animated
    ? `sds-modal-dialog-anim${entered ? "" : " sds-modal-dialog-out"}`
    : "sds-modal-dialog-static";

  const tree = (
    // Centring is the DIALOG's `m-auto`, not items-center/justify-center on the
    // scrim: a flex-centred child taller than the viewport overflows EQUALLY above
    // and below, and the part above the scrollport can never be scrolled to.
    // Auto margins centre when there is room and collapse to 0 when there is not,
    // so the scrim's padding stays an honest margin and overflow-y-auto can always
    // reach the title row.
    <div
      ref={backdropRef}
      // The marker the Escape handler above uses to find the topmost modal.
      data-modal-backdrop=""
      className={`sds-modal-scrim ${backdropAnim}`}
      style={{ fontSize: 16 * scale }}
      // PromptFlow: no press in the modal moves focus (see the header, translation 6).
      onMouseDown={(e) => e.preventDefault()}
      onClick={() => {
        // Consume the gesture flag whatever the outcome, so it can never carry
        // into a later click.
        const wholeGestureOnBackdrop = backdropGesture.current;
        backdropGesture.current = false;
        if (!wholeGestureOnBackdrop) return;
        // Same guard as Escape: a native OS dialog holding the lock must not be
        // orphaned by a scrim dismiss (see ModalDismissLock).
        if (dismissLockCount.current === 0) onClose();
      }}
    >
      <div
        className={`${widthClass} sds-modal-dialog ${dialogAnim}`}
        // PromptFlow: announced as a modal dialog, named by its title (translation 5).
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        // Kept for click CONTAINMENT only (a modal can render inside another
        // component's subtree). It is NOT what prevents a scrim dismiss —
        // believing that was the bug above. Dismissal keys off the pointer
        // press/release pair, which never passes through here.
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header. `leading-none` on the flex parents + `text-trim` on the title +
            `inline-flex items-center` on the buttons are the fix for the
            Safari/Chrome icon-vs-glyph centring drift.

            `p-5`, the same one value as the body's inset: the inset around a
            dialog's content is ONE value on every edge, so the ✕ sits as far from
            the top edge as from the right one, and the title's left edge lines up
            with the body's. Keep the header and body in step if either changes. */}
        <div className="sds-modal-head">
          {/* Top row: back chevron + the overline (the eyebrow when present, else
              the title) on the left, ✕ on the right aligned to THIS row. With an
              eyebrow the title drops to its own row below (rendered after), so the
              ✕ lines up with the eyebrow instead of floating between the two
              lines. `gap-3`: without it a long title runs right up to the ✕ in
              the last few pixels before it wraps — justify-between keeps no
              minimum. `items-start`: see TITLE_ROW_NUDGE. */}
          <div className="sds-modal-toprow">
            <div className="sds-modal-lead">
              {onBack && (
                <button type="button" aria-label="Back" className="sds-modal-iconbtn" onClick={onBack}>
                  <GlyphChevronLeft className="sds-modal-glyph" />
                </button>
              )}
              {/* Same 2xl size throughout; the eyebrow is faded. When there is no
                  eyebrow the title is the top-row label (kept an <h2>). */}
              {eyebrow ? (
                <span className={`text-trim ${TITLE_ROW_NUDGE} sds-modal-title sds-modal-eyebrow`}>{eyebrow}</span>
              ) : (
                <h2 id={titleId} className={`text-trim ${TITLE_ROW_NUDGE} sds-modal-title`}>
                  {title}
                </h2>
              )}
            </div>
            <button type="button" aria-label="Close" className="sds-modal-iconbtn" onClick={onClose}>
              <GlyphClose className="sds-modal-glyph" />
            </button>
          </div>
          {/* The title, on its own row below both the eyebrow and the ✕. mt-3
              gives the 2xl eyebrow + title a clear gap (they would crowd at mt-1). */}
          {eyebrow && (
            <h2 id={titleId} className="text-trim sds-modal-title sds-modal-title-below">
              {title}
            </h2>
          )}
        </div>
        <ModalDismissLockContext.Provider value={dismissLock}>
          {animated ? (
            <AnimatedBody active={render} flush={flush}>
              {children}
            </AnimatedBody>
          ) : (
            <div className={flush ? "" : "sds-modal-body"}>{children}</div>
          )}
        </ModalDismissLockContext.Provider>
      </div>
    </div>
  );

  // createPortal keeps the REACT tree (and therefore context, event bubbling and
  // the dismiss lock) intact while moving the DOM node to the end of <body> —
  // which is the whole point: paint order and Escape ownership both key off
  // document order.
  return portal ? createPortal(tree, document.body) : tree;
}

// Body wrapper that smoothly transitions its height as the (async) content
// resizes — so the dialog grows to fit loaded content instead of snapping.
// Measures the inner content with a ResizeObserver and drives an explicit height;
// the FIRST measure is applied without a transition (so the modal opens already
// at the loading height, then animates to the loaded height).
function AnimatedBody({ active, children, flush = false }: { active: boolean; children: ReactNode; flush?: boolean }) {
  const innerRef = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState<number | undefined>(undefined);
  const [animate, setAnimate] = useState(false);

  useLayoutEffect(() => {
    if (!active) return;
    const el = innerRef.current;
    if (!el) return;
    setHeight(el.scrollHeight); // initial — committed before the first paint
    const ro = new ResizeObserver(() => setHeight(el.scrollHeight));
    ro.observe(el);
    // Enable the height transition only AFTER the initial height is set, so the
    // open (undefined → loading height) is not animated, but loading → loaded is.
    const id = requestAnimationFrame(() => setAnimate(true));
    return () => {
      ro.disconnect();
      cancelAnimationFrame(id);
    };
  }, [active]);

  return (
    <div style={{ height }} className={`sds-modal-grow${animate ? " sds-modal-grow-anim" : ""}`}>
      <div ref={innerRef} className={flush ? "" : "sds-modal-body"}>
        {children}
      </div>
    </div>
  );
}

// Glyph: SPARC CS src/icons/IconClose.tsx — converted from the Close.svg Sketch
// export: a filled circle with an X carved out. Fill-only, `currentColor`; the
// export's nested artboard translate(-2780, -554) is kept so the path lands
// inside the 55×55 viewBox.
function GlyphClose(props: SVGProps<SVGSVGElement>) {
  return (
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 55 55" fill="currentColor" {...props}>
      <g transform="translate(-2780, -554)">
        <path
          fillRule="nonzero"
          d="M2807.5,554.05 C2792.31222,554.05 2780.05,566.31222 2780.05,581.5 C2780.05,596.68778 2792.31222,608.95 2807.5,608.95 C2822.68778,608.95 2834.95,596.68778 2834.95,581.5 C2834.95,566.31222 2822.68778,554.05 2807.5,554.05 Z M2816.10222,584.97639 L2819.57873,588.452902 C2821.16571,590.039878 2821.16571,592.60139 2819.57873,594.185926 C2817.99176,595.772902 2815.43024,595.772902 2813.84571,594.185926 L2810.3692,590.709414 C2808.78222,589.122438 2806.22071,589.122438 2804.63617,590.709414 L2801.15966,594.185926 C2799.57268,595.772902 2797.01117,595.772902 2795.42664,594.185926 C2793.83966,592.59895 2793.83966,590.037438 2795.42664,588.452902 L2798.90315,584.97639 C2800.49012,583.389414 2800.49012,580.827902 2798.90315,579.243366 L2795.42664,575.766854 C2793.83966,574.179878 2793.83966,571.618366 2795.42664,570.03383 C2797.01361,568.446854 2799.57512,568.446854 2801.15966,570.03383 L2804.63617,573.510342 C2806.22315,575.097318 2808.78466,575.097318 2810.3692,573.510342 L2813.84571,570.03383 C2815.43268,568.446854 2817.9942,568.446854 2819.57873,570.03383 C2821.16571,571.620806 2821.16571,574.182318 2819.57873,575.766854 L2816.10222,579.243366 C2814.51524,580.827963 2814.51524,583.391854 2816.10222,584.97639 L2816.10222,584.97639 Z"
        />
      </g>
    </svg>
  );
}

// Glyph: SPARC CS src/icons/IconChevronLeft.tsx — a chevron pointing left, the
// "back" affordance in multi-view modal headers. Stroke-only, `currentColor`.
function GlyphChevronLeft(props: SVGProps<SVGSVGElement>) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      {...props}
    >
      <path d="M10 4 L6 8 L10 12" />
    </svg>
  );
}
