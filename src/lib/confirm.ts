import { confirm } from "@tauri-apps/plugin-dialog";
import { requestAsk, type AskTone } from "../state/ask";
import { caps } from "./platform";

/** How a question reads where the app draws its own confirm (mobile). The desktop's
 * native alert ignores all of it: OK / Cancel and the message, exactly as before. */
export interface ConfirmOptions {
  /** The dialog's title ("Confirm" if omitted). */
  title?: string;
  /** The confirm button's label ("OK" if omitted). */
  confirmLabel?: string;
  /** What is being confirmed, which decides the confirm's look (`state/ask.ts`):
   * "confirm" (the default) a non-destructive step, "delete" one ⌘Z undoes,
   * "delete-permanent" one nothing undoes (a hold to confirm). */
  tone?: AskTone;
  /** What goes, shown above the question on a delete confirm. */
  preview?: string;
}

/** Ask before a destructive action — and WAIT for the answer. The ONE entry point for every
 * confirmation in the app.
 *
 * Never `window.confirm`: the dialog plugin's init script replaces it with an `async`
 * function, so a synchronous read gets a Promise, which is always truthy. Every
 * "Continue?" in the app used to go ahead before the user answered, and Cancel did nothing
 * (Import, Clear Completed, the template editor's Discard and Delete, ⋯ ▸ Delete on a big
 * subtree). `noWindowConfirm.test.ts` keeps `window.confirm` out of `src/`.
 *
 * Desktop (`caps.nativeConfirm`): the plugin's own `confirm`, which shows the same OK /
 * Cancel alert and resolves to the answer; `opts` are ignored, so the alert is exactly the
 * one it always was. Mobile: the in-app confirm (`state/ask.ts` → `AskHost`), following the
 * SPARC Design System — never the plugin, whose iOS alert resolves only from its buttons
 * and so would never answer at all if it could not present (attack-p2-0 N1). */
export function confirmAction(message: string, opts: ConfirmOptions = {}): Promise<boolean> {
  if (caps.nativeConfirm) return confirm(message);
  return requestAsk({
    title: opts.title ?? "Confirm",
    message,
    confirmLabel: opts.confirmLabel ?? "OK",
    tone: opts.tone ?? "confirm",
    preview: opts.preview ?? null,
  });
}
