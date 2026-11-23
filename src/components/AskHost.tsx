import { useEffect, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { askScale } from "../lib/chromeFit";
import { OutlineLayout } from "../lib/layout";
import { answerAsk, useAsk, type AskRequest } from "../state/ask";
import { useWindowState } from "../state/windowState";
import { HoldToConfirmButton } from "./buttons/HoldToConfirmButton";
import { undoableDeleteButtonClass } from "./buttons/buttonStyles";
import { ConfirmModal } from "./modal/ConfirmModal";
import { Modal } from "./modal/Modal";

/** How long the irreversible delete must be held, as the Design System's own uses do. */
const HOLD_SECONDS = 3;

/** How long a press after an answer is caught rather than landing on the outline (M1): longer
 * than the second press of any double click or double tap. */
export const ASK_PRESS_GUARD_MS = 400;

/** The in-app confirm (mobile plan 2.2): where `confirmAction()` asks when there is no
 * native alert (`caps.nativeConfirm` false — mounted by App.tsx on mobile only). It shows
 * the question `state/ask.ts` holds, following the SPARC Design System, in the shape the
 * Design System prescribes for what is being confirmed (attack-p2-0 M3):
 *  - a non-destructive step (the template editor's Discard): its Confirm Modal;
 *  - a delete ⌘Z undoes (a subtree of 10+): a delete confirm on its Modal — a preview of
 *    what goes, Cancel, and the Action Buttons' delete button in AMBER, the Row Actions
 *    Menu's tone for the reversible destruction;
 *  - a delete nothing undoes (a prompt template): the same, with its Hold To Confirm
 *    Button in red, and the "Hold down button" hint a quick click reveals — the footer of
 *    the Design System's Hold To Confirm demo: a `p-3` Cancel wearing the instant-in /
 *    fade-out hover (PromptFlow: the house 200ms) and an 11px hint at ink 40% (P2).
 *
 * It is MODAL, and it takes no focus (attack-p2-1 M2): moving focus into it would blur the
 * row editor behind and prune an empty node, so the caret stays where it was, and nothing
 * that would change the outline or the template draft behind it gets through while it is
 * up: every key but Escape — Tab included, which would otherwise indent the row behind
 * it —, any text input (`beforeinput`), and a paste, a cut or a drop (M2: the iPadOS menu
 * bar's Edit ▸ Paste and Cut fire those events with no key before them, and the row editor
 * commits them itself). Copy stays. The menu bar's Undo / Redo come to the page too, which
 * refuses them while a question is up (App.tsx). Escape (the Modal's, in capture) answers
 * no, as do Cancel, the ✕ and the scrim. The question is answered exactly once, by its id,
 * so a late answer can never reach the next one.
 *
 * Once answered, a transparent catcher holds the window for `ASK_PRESS_GUARD_MS` (M1): the
 * Modal is not animated, so it is gone at the first click, and the second press of a double
 * click or tap would otherwise land on whatever row sat under the button. It prevents only
 * its MOUSEDOWN (the caret stays) and swallows its click — never a pointer event.
 *
 * It rides ⌘+/⌘− as the template sheet and Settings do (attack-p2-0 M2), capped by the
 * window's width (`askScale`, M0) so its answers stay side by side and the ✕ beside the
 * title; it lives in the VISIBLE part of the page (the scrim follows `--pf-vv-*`, above the
 * shortcuts bar or the keyboard), and a question taller than that scrolls its text, never
 * its header or its answers (Modal.css). */
export function AskHost() {
  const req = useAsk((s) => s.req);
  const fontSize = useWindowState((s) => s.fontSize);
  const width = useSyncExternalStore(subscribeWidth, windowWidth);
  const scale = askScale(Math.min(Math.max(OutlineLayout.scale(fontSize), 0.9), 2.2), width);
  // M1: the catcher is up from the render that takes an answered question down (the store
  // says which, in the same update) until ASK_PRESS_GUARD_MS later.
  const answered = useAsk((s) => s.answered);
  const [guardDone, setGuardDone] = useState(0);

  useEffect(() => {
    if (!req) return;
    const swallow = (e: Event) => {
      // The Modal's own capture listener answers Escape.
      if (e instanceof KeyboardEvent && e.key === "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
    };
    const kinds = ["keydown", "beforeinput", "paste", "cut", "drop"] as const;
    for (const k of kinds) window.addEventListener(k, swallow, true);
    return () => {
      for (const k of kinds) window.removeEventListener(k, swallow, true);
    };
  }, [req]);

  useEffect(() => {
    if (answered === 0) return;
    const t = window.setTimeout(() => setGuardDone(answered), ASK_PRESS_GUARD_MS);
    return () => window.clearTimeout(t);
  }, [answered]);

  if (!req) {
    return answered !== 0 && guardDone !== answered
      ? createPortal(
          <div
            className="ask-press-guard"
            data-ask-guard=""
            aria-hidden
            onMouseDown={(e) => e.preventDefault()}
            onClick={(e) => e.stopPropagation()}
          />,
          document.body,
        )
      : null;
  }
  // Keyed by the question, so each one starts fresh (the hold's hint hidden, no hold live).
  return <AskDialog key={req.id} req={req} scale={scale} />;
}

function subscribeWidth(cb: () => void): () => void {
  window.addEventListener("resize", cb);
  return () => window.removeEventListener("resize", cb);
}

function windowWidth(): number {
  return window.innerWidth;
}

function AskDialog({ req, scale }: { req: AskRequest; scale: number }) {
  const answer = (ok: boolean) => answerAsk(ok, req.id);
  // The hold's "Hold down button" hint: revealed by a quick click on it, and only by that.
  const [hint, setHint] = useState(false);

  if (req.tone === "confirm") {
    return (
      <ConfirmModal
        open
        title={req.title}
        body={req.message}
        confirmLabel={req.confirmLabel}
        onCancel={() => answer(false)}
        onConfirm={() => answer(true)}
        scale={scale}
        portal
      />
    );
  }

  const cancel = (
    <button type="button" className="sds-btn sds-btn-cancel" data-ask-cancel="" onClick={() => answer(false)}>
      <span className="text-trim sds-btn-label">Cancel</span>
    </button>
  );
  return (
    <Modal open onClose={() => answer(false)} title={req.title} widthClass="sds-max-w-md" scale={scale} portal>
      <div className="sds-confirm-col">
        {/* PromptFlow: the texts scroll in a question taller than the window, so the
            answers below them never leave it (M0). */}
        <div className="ask-texts">
          {req.preview !== null && <p className="sds-confirm-text ask-preview">“{req.preview || "Untitled"}”</p>}
          <p className="sds-confirm-text">{req.message}</p>
        </div>
        {req.tone === "delete" ? (
          <div className="sds-confirm-foot">
            {cancel}
            <button type="button" className={undoableDeleteButtonClass} data-ask-confirm="" onClick={() => answer(true)}>
              <span className="text-trim sds-btn-label">{req.confirmLabel}</span>
            </button>
          </div>
        ) : (
          <div className="sds-confirm-foot">
            {/* Bottom-left, always mounted so the live region exists before it speaks;
                invisible until a quick click on the hold reveals it. The Design System's
                `text-[0.6875rem] text-white/40` caption (P2). */}
            <span className="ask-hold-hint" aria-live="polite">
              <span className={`text-trim ask-hold-hint-label${hint ? "" : " sds-invisible"}`}>Hold down button</span>
            </span>
            {/* PromptFlow: the two answers wrap as ONE unit in a narrow window, so Cancel
                never ends up on a line apart from the hold (M0). */}
            <span className="ask-answers">
              {/* The Design System's demo Cancel: `p-3`, the hold's own padding, with the
                  instant-in / fade-out hover (P2). */}
              <button type="button" className="sds-btn sds-btn-cancel ask-hold-cancel" data-ask-cancel="" onClick={() => answer(false)}>
                <span className="text-trim sds-btn-label">Cancel</span>
              </button>
              <span data-ask-confirm="" className="ask-hold-slot">
                <HoldToConfirmButton
                  seconds={HOLD_SECONDS}
                  onComplete={() => answer(true)}
                  onAbort={(reason) => {
                    if (reason === "release") setHint(true);
                  }}
                  disabled={false}
                  busy={false}
                  restLabel={req.confirmLabel}
                  holdLabel={(n) => `Deleting in ${n}…`}
                  busyLabel="Deleting…"
                  ariaLabel={`Hold for ${HOLD_SECONDS} seconds to ${req.confirmLabel.toLowerCase()}`}
                  stateAttr="data-delete-hold"
                />
              </span>
            </span>
          </div>
        )}
      </div>
    </Modal>
  );
}
