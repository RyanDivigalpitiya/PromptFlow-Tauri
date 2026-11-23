// @sparc-design-system component=modals-dialogs/confirm-modal sha=8c1ff77 role=adopted
// Copied from SPARC_DESIGN_SYSTEM — tune it there and re-adopt; a change made here goes back with /promote-ui-component.
// Adopted from the SPARC Design System — components/modals-dialogs/confirm-modal, rev 1,
// SPARC_DESIGN_SYSTEM @ 8c1ff77 (identical at 661641e), on its Modal (./Modal). Ported AS
// WRITTEN apart from what PromptFlow has to translate, each marked "PromptFlow:" below:
//   1. No Tailwind: the classes are Modal.css's, in em off the Modal's `16 × scale` px; a
//      button's `text-sm` sits on its label (`.sds-btn-label`), so its `p-4` stays 1em of
//      the dialog — the Design System's 16px at scale 1 (attack-p2-0 M2).
//   2. `scale` is passed through to the Modal; `portal` too (PromptFlow's one confirm host
//      is mounted inside the app's shell).
//   3. `data-ask-cancel` / `data-ask-confirm` on the two buttons: the simulator pass's tap
//      targets (`src/spike`), and qa's.
// What it is FOR is unchanged: a NON-destructive "are you sure?" — in PromptFlow, the
// template editor's Discard. A delete is not this (`AskHost.tsx` builds the delete confirms
// on the Modal, as the Design System prescribes). Update it from there, never by hand here.
//
// CONFIRM MODAL — a SPARC UI Component (components/modals-dialogs/confirm-modal).
//
// The small generic confirm dialog for NON-delete actions, on the Modal shell
// (components/modals-dialogs/modal). Born in SPARC CS as `ConfirmModal.tsx`: the
// Experiments table's upload retry ("Retry upload?") and the uploads pause /
// resume confirm. A delete wants the delete confirm's copy and red styling (and,
// when nothing can undo it, the Hold To Confirm Button) — not this. Keep it dumb:
// title + body + Cancel + one green confirm button.
//
// While `busy` the request is in flight: both buttons are disabled, the confirm
// shows `busyLabel`, and the modal ignores every dismissal (✕, Escape, scrim) —
// closing mid-request would hide the outcome the operator is waiting for.
//
// EQUAL PADDING (the house rule): both buttons are `p-4`, their labels trimmed to
// the cap band by `text-trim` on a `block` span — a block span trims; a bare
// inline span inside a non-flex button does not, in Chromium.

import type { ReactNode } from "react";
import { Modal } from "./Modal";

type Props = {
  open: boolean;
  title: string;
  body: ReactNode;
  confirmLabel: string;
  busyLabel?: string;
  busy?: boolean;
  errorMessage?: string | null;
  onCancel: () => void;
  onConfirm: () => void;
  /** PromptFlow: the chrome scale (⌘+/⌘−), passed to the Modal. */
  scale?: number;
  /** PromptFlow: render the Modal through a portal on <body>. */
  portal?: boolean;
};

export function ConfirmModal({
  open,
  title,
  body,
  confirmLabel,
  busyLabel,
  busy = false,
  errorMessage,
  onCancel,
  onConfirm,
  scale,
  portal,
}: Props) {
  return (
    <Modal
      open={open}
      onClose={busy ? () => {} : onCancel}
      title={title}
      widthClass="sds-max-w-md"
      scale={scale}
      portal={portal}
    >
      <div className="sds-confirm-col">
        <div className="sds-confirm-text">{body}</div>
        {errorMessage && <p className="sds-confirm-error">{errorMessage}</p>}
        {/* `mt-2`: 8px more than the column's gap-4 above the buttons, so they read
            as the dialog's footer rather than one more line of the body. */}
        <div className="sds-confirm-foot">
          <button type="button" onClick={onCancel} disabled={busy} className="sds-btn sds-btn-cancel" data-ask-cancel="">
            <span className="text-trim sds-btn-label">Cancel</span>
          </button>
          <button type="button" onClick={onConfirm} disabled={busy} className="sds-btn sds-btn-confirm" data-ask-confirm="">
            <span className="text-trim sds-btn-label">{busy ? (busyLabel ?? confirmLabel) : confirmLabel}</span>
          </button>
        </div>
      </div>
    </Modal>
  );
}
