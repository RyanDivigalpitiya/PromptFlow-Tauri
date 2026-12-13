import { api } from "../lib/api";
import { mirror } from "./mirror";

/** The iPhone keyboard toolbar's Paste (Ryan, 2026-12-04). The focused row's editor registers its
 * own `insertText` here (RowEditor), so a toolbar Paste goes through the very path a system paste
 * takes — plain text at the caret, replacing a selection, one undo step. The text is read natively
 * (`read_pasteboard_text`), since a page cannot read the pasteboard without a gesture of its own. */
let target: { nodeId: string; insert: (text: string) => void } | null = null;

/** Register the focused editor; the returned function unregisters it (only if it is still the one). */
export function setPasteTarget(nodeId: string, insert: (text: string) => void): () => void {
  const mine = { nodeId, insert };
  target = mine;
  return () => {
    if (target === mine) target = null;
  };
}

/** Paste the pasteboard's text into `nodeId`'s editor at its caret. If that editor closed while the
 * text was being read (iOS's "Allow Paste" prompt can take the focus), the text is appended to the
 * node instead, keeping its styles. */
export async function pasteInto(nodeId: string): Promise<void> {
  const text = await api.readPasteboardText().catch(() => null);
  if (!text) return;
  if (target && target.nodeId === nodeId) {
    target.insert(text);
    return;
  }
  const rec = mirror.get(nodeId);
  if (!rec) return;
  await api.setText(nodeId, rec.text + text, rec.boldRanges, rec.italicRanges, rec.underlineRanges);
}
