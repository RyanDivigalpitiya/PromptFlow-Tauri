import type { NodeKind } from "./types";

/** Copied NODES, so a paste inside PromptFlow can make nodes again (Ryan, 2026-12-18).
 *
 * A copy of a node selection (⌘C) or of a row's subtree (⋯ ▸ Copy / Copy Subtree) puts ONE
 * thing on the system pasteboard: the indented "- " list it always wrote, which is what a
 * prompt's text panel and every other app receive. Beside it, in this device's LocalStorage
 * (shared by every window), it keeps the same nodes as data — `NodeCopy`. A paste into a
 * row that is NOT a prompt reads the pasteboard's plain text, and when that text is still
 * the list this copy wrote (`copiedNodesFor`), it pastes the nodes below the row instead
 * (`Store::paste_nodes`); anything copied since, here or in another app, replaced the
 * pasteboard's text, so it no longer matches and pastes as text, as before.
 *
 * A copy carries content and kind only — text, note, kind, completion, style runs, the
 * subtree — never an id, a pin, a stage or a Project Tracker flag (see `PasteNode`). */

/** One copied node — `store::PasteNode`'s wire shape. */
export interface ClipNode {
  text: string;
  note: string;
  kind: NodeKind;
  isCompleted: boolean;
  boldRanges: number[];
  italicRanges: number[];
  underlineRanges: number[];
  children: ClipNode[];
}

/** What a copy reads from the outline — the mirror, or a test's own tree. */
export interface ClipSource {
  get(id: string):
    | {
        text: string;
        note: string;
        kind: NodeKind;
        isCompleted: boolean;
        boldRanges: number[];
        italicRanges: number[];
        underlineRanges: number[];
      }
    | undefined;
  childrenOf(id: string): readonly string[];
}

export interface NodeCopy {
  /** The plain text written to the pasteboard with it. */
  text: string;
  trees: ClipNode[];
}

export const NODE_CLIPBOARD_KEY = "pf.nodeClipboard";

/** The copy of `ids`, each with its whole subtree (collapsed and hidden rows included): the
 * pasteboard's text — "- " per node, two spaces per level, a note on its own line one level
 * in, a divider's own row left out — and the trees. */
export function nodeCopy(ids: readonly string[], src: ClipSource): NodeCopy {
  const lines: string[] = [];
  const seen = new Set<string>();
  const walk = (id: string, depth: number): ClipNode | null => {
    const n = src.get(id);
    if (!n || seen.has(id)) return null;
    seen.add(id);
    if (n.kind !== "line") {
      lines.push("  ".repeat(depth) + "- " + n.text);
      if (n.note !== "") lines.push("  ".repeat(depth + 1) + n.note);
    }
    const children: ClipNode[] = [];
    for (const k of src.childrenOf(id)) {
      const c = walk(k, depth + 1);
      if (c) children.push(c);
    }
    return {
      text: n.text,
      note: n.note,
      kind: n.kind,
      isCompleted: n.isCompleted,
      boldRanges: [...n.boldRanges],
      italicRanges: [...n.italicRanges],
      underlineRanges: [...n.underlineRanges],
      children,
    };
  };
  const trees: ClipNode[] = [];
  for (const id of ids) {
    const t = walk(id, 0);
    if (t) trees.push(t);
  }
  return { text: lines.join("\n"), trees };
}

/** The pasteboard's text as compared: line endings unified and trailing whitespace dropped,
 * so a pasteboard that rewrote either still matches. */
export function clipKey(text: string): string {
  return text.replace(/\r\n?/g, "\n").replace(/\s+$/, "");
}

/** The copied trees when `pasted` is still the text `copy` wrote, else null. */
export function matchCopy(copy: NodeCopy | null, pasted: string): ClipNode[] | null {
  if (!copy || copy.trees.length === 0) return null;
  const key = clipKey(pasted);
  return key !== "" && key === clipKey(copy.text) ? copy.trees : null;
}

function storage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

/** Keep `copy` for a later paste, in every window of this device. A copy too large for
 * LocalStorage is simply not kept (its paste is a text paste) — and any older one goes, so
 * it can never be pasted in its place. */
export function rememberNodeCopy(copy: NodeCopy): void {
  const ls = storage();
  if (!ls) return;
  try {
    ls.setItem(NODE_CLIPBOARD_KEY, JSON.stringify(copy));
  } catch {
    try {
      ls.removeItem(NODE_CLIPBOARD_KEY);
    } catch {
      /* nothing kept */
    }
  }
}

function readNodeCopy(): NodeCopy | null {
  const raw = storage()?.getItem(NODE_CLIPBOARD_KEY);
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Partial<NodeCopy>;
    return typeof v.text === "string" && Array.isArray(v.trees) ? (v as NodeCopy) : null;
  } catch {
    return null;
  }
}

/** The nodes to paste for a paste whose plain text is `pasted`, or null for a text paste. */
export function copiedNodesFor(pasted: string): ClipNode[] | null {
  return matchCopy(readNodeCopy(), pasted);
}
