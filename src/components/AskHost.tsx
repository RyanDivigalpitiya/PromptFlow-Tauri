import { useEffect, useState } from "react";
import { OutlineLayout } from "../lib/layout";
import { answerAsk, useAsk, type AskRequest } from "../state/ask";
import { useWindowState } from "../state/windowState";
import { HoldToConfirmButton } from "./buttons/HoldToConfirmButton";
import { undoableDeleteButtonClass } from "./buttons/buttonStyles";
import { ConfirmModal } from "./modal/ConfirmModal";
import { Modal } from "./modal/Modal";

/** How long the irreversible delete must be held, as the Design System's own uses do. */
const HOLD_SECONDS = 3;

/** The in-app confirm (mobile plan 2.2): where `confirmAction()` asks when there is no
 * native alert (`caps.nativeConfirm` false — mounted by App.tsx on mobile only). It shows
 * the question `state/ask.ts` holds, following the SPARC Design System, in the shape the
 * Design System prescribes for what is being confirmed (attack-p2-0 M3):
 *  - a non-destructive step (the template editor's Discard): its Confirm Modal;
 *  - a delete ⌘Z undoes (a subtree of 10+): a delete confirm on its Modal — a preview of
 *    what goes, Cancel, and the Action Buttons' delete button in AMBER, the Row Actions
 *    Menu's tone for the reversible destruction;
 *  - a delete nothing undoes (a prompt template): the same, with its Hold To Confirm
 *    Button in red, and the "Hold down button" hint a quick click reveals.
 *
 * It is MODAL, and it takes no focus (attack-p2-1 M2): moving focus into it would blur the
 * row editor behind and prune an empty node, so the caret stays where it was and every key
 * but Escape is swallowed while it is up — Tab included, which would otherwise indent the
 * row behind it — and so is any text input. Escape (the Modal's, in capture) answers no,
 * as do Cancel, the ✕ and the scrim. The question is answered exactly once, by its id, so
 * a late answer can never reach the next one.
 *
 * It rides ⌘+/⌘− as the template sheet and Settings do (attack-p2-0 M2). */
export function AskHost() {
  const req = useAsk((s) => s.req);
  const fontSize = useWindowState((s) => s.fontSize);
  const scale = Math.min(Math.max(OutlineLayout.scale(fontSize), 0.9), 2.2);

  useEffect(() => {
    if (!req) return;
    const swallow = (e: Event) => {
      // The Modal's own capture listener answers Escape.
      if (e instanceof KeyboardEvent && e.key === "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
    };
    window.addEventListener("keydown", swallow, true);
    window.addEventListener("beforeinput", swallow, true);
    return () => {
      window.removeEventListener("keydown", swallow, true);
      window.removeEventListener("beforeinput", swallow, true);
    };
  }, [req]);

  if (!req) return null;
  // Keyed by the question, so each one starts fresh (the hold's hint hidden, no hold live).
  return <AskDialog key={req.id} req={req} scale={scale} />;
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
        {req.preview !== null && <p className="sds-confirm-text ask-preview">“{req.preview || "Untitled"}”</p>}
        <p className="sds-confirm-text">{req.message}</p>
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
                invisible until a quick click on the hold reveals it. */}
            <span className={`ask-hold-hint${hint ? "" : " sds-invisible"}`} aria-live="polite">
              <span className="text-trim sds-btn-label">Hold down button</span>
            </span>
            {cancel}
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
          </div>
        )}
      </div>
    </Modal>
  );
}
