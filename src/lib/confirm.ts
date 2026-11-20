import { confirm } from "@tauri-apps/plugin-dialog";

/** Ask before a destructive action — and WAIT for the answer.
 *
 * Never `window.confirm`: the dialog plugin's init script replaces it with an `async`
 * function, so a synchronous read gets a Promise, which is always truthy. Every
 * "Continue?" in the app used to go ahead before the user answered, and Cancel did nothing
 * (Import, Clear Completed, the template editor's Discard and Delete, ⋯ ▸ Delete on a big
 * subtree). The plugin's own `confirm` shows the same OK / Cancel alert and resolves to
 * the answer. `noWindowConfirm.test.ts` keeps `window.confirm` out of `src/`. */
export function confirmAction(message: string): Promise<boolean> {
  return confirm(message);
}
