import { create } from "zustand";

/** The in-app confirm that `confirmAction()` (lib/confirm.ts) asks through where there is
 * no native alert — mobile (mobile plan 2.2). One question at a time, per WINDOW: the
 * question waits here and `AskHost` (components/AskHost.tsx) shows it, following the SPARC
 * Design System's Modal. Nothing is persisted.
 *
 * Every question is ANSWERED, exactly once: Cancel, the confirm, Escape, the ✕ and the
 * scrim each resolve it, and a question asked while another is up answers the first one
 * "no" before it shows — so a caller awaiting a confirm can never be left hanging
 * (attack-p2-0 N1), and a template sheet's guard always comes back down. */

/** What the question confirms — which decides how the confirm LOOKS (attack-p2-0 M3):
 *  - `"confirm"`: a non-destructive step (the template editor's Discard) — the Design
 *    System's Confirm Modal, a green confirm.
 *  - `"delete"`: a delete ⌘Z undoes (a subtree of 10+) — a delete confirm on the Modal,
 *    its button the Action Buttons' delete button in amber, the reversible tone.
 *  - `"delete-permanent"`: a delete nothing undoes (a prompt template, a tombstone the hub
 *    keeps) — a delete confirm whose button is the Hold To Confirm Button. */
export type AskTone = "confirm" | "delete" | "delete-permanent";

export interface AskRequest {
  id: number;
  title: string;
  message: string;
  confirmLabel: string;
  tone: AskTone;
  /** What goes, shown above the question (a delete confirm's preview); null for none. */
  preview: string | null;
  resolve: (ok: boolean) => void;
}

export type AskQuestion = Omit<AskRequest, "id" | "resolve">;

interface AskState {
  req: AskRequest | null;
  /** The id of the last question ANSWERED (0 before any): set in the same update that takes
   * the question down, so AskHost's press catcher (M1) is in the very render that removes
   * the dialog — the second press of a double click can never get there first. A question
   * replaced by a newer one is not "answered" here: the newer dialog takes its place. */
  answered: number;
}

export const useAsk = create<AskState>(() => ({ req: null, answered: 0 }));

let nextId = 0;

/** Ask `q`, and resolve to the answer. A question already up is answered `false` first —
 * the newer one is what the user is looking at now. */
export function requestAsk(q: AskQuestion): Promise<boolean> {
  const pending = useAsk.getState().req;
  if (pending) {
    useAsk.setState({ req: null });
    pending.resolve(false);
  }
  return new Promise<boolean>((resolve) => {
    useAsk.setState({ req: { ...q, id: ++nextId, resolve } });
  });
}

/** Answer the question that is up — `id` names it, so a late answer from a dialog that is
 * already gone (a hold timer, a stray click) can never answer the NEXT question. Resolves
 * it exactly once and takes it down. */
export function answerAsk(ok: boolean, id?: number): void {
  const req = useAsk.getState().req;
  if (!req || (id !== undefined && req.id !== id)) return;
  useAsk.setState({ req: null, answered: req.id });
  req.resolve(ok);
}

/** Whether a question is up. While it is, the window's own shortcuts stand down
 * (App.tsx), as they do behind the template sheet. */
export function askOpen(): boolean {
  return useAsk.getState().req !== null;
}

if (import.meta.hot) {
  import.meta.hot.accept(() => import.meta.hot?.invalidate());
}
