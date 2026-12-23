import { api } from "../lib/api";
import { copiedNodesFor, type ClipNode } from "../lib/nodeClipboard";
import { looksLikePairingCode, PAIRING_CODE_REFUSED_MOBILE } from "../lib/pairingCode";
import { pasteNodesBelow } from "./controller";
import { mirror } from "./mirror";
import { useNotice } from "./notice";

/** The iPhone keyboard toolbar's Paste (Ryan, 2026-12-04). The focused row's editor registers its
 * own paste here (RowEditor), so a toolbar Paste does what a system paste of the same text does:
 * `pasteIntoRow`, the ONE rule for a paste into a row. The text is read natively
 * (`read_pasteboard_text`), since a page cannot read the pasteboard without a gesture of its own. */
let target: { nodeId: string; paste: (text: string) => void } | null = null;

/** Register the focused editor; the returned function unregisters it (only if it is still the one). */
export function setPasteTarget(nodeId: string, paste: (text: string) => void): () => void {
  const mine = { nodeId, paste };
  target = mine;
  return () => {
    if (target === mine) target = null;
  };
}

/** The nodes a paste of `text` into row `nodeId` makes, or null when it goes in as text: a prompt's
 * text panel takes copied nodes as the bullet list the pasteboard holds (lib/nodeClipboard.ts). */
function nodesFor(nodeId: string, text: string): ClipNode[] | null {
  return mirror.get(nodeId)?.kind === "promptDraft" ? null : copiedNodesFor(text);
}

/** What a paste of `text` into the row being edited does, whichever route it came by (the editor's
 * `paste` event, the iPhone toolbar): nodes copied in PromptFlow (a selection's Copy, ⋯ ▸ Copy) go in
 * as NODES below the row, except into a prompt; anything else is `insert`ed at the caret as text. */
export function pasteIntoRow(nodeId: string, text: string, insert: (text: string) => void): void {
  const trees = nodesFor(nodeId, text);
  if (trees) void pasteNodesBelow(nodeId, trees);
  else insert(text);
}

/** Paste the pasteboard's text into `nodeId`'s editor. A pairing code is refused here: no `paste`
 * event fires on this route, so App's `refuseStrayPairingCode` never sees it. If the editor closed
 * while the text was being read (iOS's "Allow Paste" prompt can take the focus), copied nodes still
 * go in below the row, with no focus — it would show a caret with no keyboard —, and text is
 * appended to the node, keeping its styles. */
export async function pasteInto(nodeId: string): Promise<void> {
  const text = await api.readPasteboardText().catch(() => null);
  if (!text) return;
  if (looksLikePairingCode(text)) {
    useNotice.getState().show(PAIRING_CODE_REFUSED_MOBILE);
    return;
  }
  if (target && target.nodeId === nodeId) {
    target.paste(text);
    return;
  }
  const rec = mirror.get(nodeId);
  if (!rec) return;
  const trees = nodesFor(nodeId, text);
  if (trees) await pasteNodesBelow(nodeId, trees, { focus: false });
  else await api.setText(nodeId, rec.text + text, rec.boldRanges, rec.italicRanges, rec.underlineRanges);
}
