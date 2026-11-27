/** The two CONTROLLED editors under iPadOS input (mobile plan 3.3; design-p3 §5.1): a row's text
 * (`RowEditor`) and the template body (`TemplateEditor`'s `MarkdownEditor`). Stateless, so it
 * needs no HMR footer.
 *
 * Both editors rebuild their DOM from a model, so the browser's own rich-text editing must never
 * run in them — on the Mac every route into it is a KEY, which their `onKeyDown`s take. iPadOS has
 * keyless routes too, and each arrives only as a cancelable `beforeinput`: the edit menu's Bold /
 * Italic / Underline (`toggleBoldface:` → `formatBold`), its other formats and its lists
 * (`insertUnorderedList`, which would build `<ul><li>` in a contenteditable), WebKit's own undo
 * (`historyUndo`), a paragraph (`insertParagraph` — dictation, the soft keyboard's Return), and a
 * dictated newline (an `insertText` whose data holds one). `editClaimFor` decides, per event, what
 * the app's own code does instead, and `useEditCommandClaims` attaches the listener that does it:
 *
 *   - a style: the editor's ⌘B / ⌘I / ⌘U code over the live selection (a row; the template body,
 *     which has no style runs, swallows it as its ⌘B does);
 *   - swallow: `preventDefault` only;
 *   - a key: `preventDefault`, then ONE synthetic keydown at the event's target — ⌘Z / ⇧⌘Z for
 *     WebKit's undo and redo, Enter / ⇧Enter for a paragraph, a line break or a lone dictated
 *     newline — so the editor's own key path decides (resolveKey: a new node in a bullet, a
 *     newline in a prompt; the template body's history). These are principle 4's page-side
 *     exceptions, `PAGE_SYNTHESIZED`, and no others;
 *   - a model edit: `preventDefault`, then the editor's paste path (one model splice) for text
 *     that holds a newline among other characters — never WebKit's paragraph DOM.
 *
 * A `""` beforeinput is NEVER cancelled (principle 5: dictation uses an edit action that maps to
 * it), nor is any event IME composition owns, nor one that is not cancelable (it could not be
 * claimed, so the editor's `onInput` adopts what WebKit did, as for any native edit).
 *
 * The desktop never attaches it: the hook is inert unless `caps.editCommandClaims`. */

import { useLayoutEffect, type RefObject } from "react";
import { dispatchKey, PAGE_SYNTHESIZED, type NativeKey } from "./nativeInput";
import { caps } from "./platform";

export type StyleWhich = "bold" | "italic" | "underline";

export type EditClaim =
  /** RowEditor only: its ⌘B / ⌘I / ⌘U code (`toggleStyle`); the template body swallows it. */
  | { kind: "style"; which: StyleWhich }
  /** `preventDefault` only. */
  | { kind: "swallow" }
  /** `preventDefault`, then ONE synthetic keydown at the event's target. */
  | { kind: "key"; key: NativeKey; via: "history" | "input" }
  /** `preventDefault`, then the editor's paste path: one model splice of `text`. */
  | { kind: "model"; text: string };

/** What the hook asks of its editor. */
export interface EditClaimOps {
  /** The editor's ⌘B / ⌘I / ⌘U over the live selection. Absent: the claim is swallowed. */
  style?: (which: StyleWhich) => void;
  /** Splice `text` over the live selection as a paste of it would (newlines already `\n`). */
  insertModel: (text: string) => void;
  /** The editor's own composition flag (IME owns those events). */
  composing?: { readonly current: boolean };
}

const STYLES: Readonly<Record<string, StyleWhich>> = { formatBold: "bold", formatItalic: "italic", formatUnderline: "underline" };

/** The five shapes a newline arrives in: LF, CR, CRLF, U+2028 LINE SEPARATOR, U+2029 PARAGRAPH
 * SEPARATOR. */
const NEWLINE = /\r\n|\r|\n|\u2028|\u2029/;
const NEWLINES = /\r\n|\r|\n|\u2028|\u2029/g;
const LONE_NEWLINE = /^(?:\r\n|\r|\n|\u2028|\u2029)$/;

/** The claim for one `beforeinput`, or null to leave it to WebKit and the editor's `onInput`. The
 * template body's column of design-p3 §5.1's table is this one with `style` swallowed (it has no
 * style runs) — `useEditCommandClaims` does that when its editor passes no `style`. */
export function editClaimFor(e: { inputType: string; data: string | null; isComposing: boolean }): EditClaim | null {
  if (e.isComposing) return null;
  const t = e.inputType;
  const which = STYLES[t];
  if (which) return { kind: "style", which };
  // Strike-through, indent / outdent, a colour, a font: no controlled editor has them (the Mac's
  // reaches none of them either). A font SIZE arrives as "" and is left alone (principle 5).
  if (t.startsWith("format")) return { kind: "swallow" };
  // The edit menu's lists (R2: native-ios 5): WebKit would build <ul> / <ol> structure.
  if (t === "insertOrderedList" || t === "insertUnorderedList") return { kind: "swallow" };
  if (t === "historyUndo") return { kind: "key", key: PAGE_SYNTHESIZED.historyUndo, via: "history" };
  if (t === "historyRedo") return { kind: "key", key: PAGE_SYNTHESIZED.historyRedo, via: "history" };
  if (t === "insertParagraph") return { kind: "key", key: PAGE_SYNTHESIZED.insertParagraph, via: "input" };
  if (t === "insertLineBreak") return { kind: "key", key: PAGE_SYNTHESIZED.insertLineBreak, via: "input" };
  if ((t === "insertText" || t === "insertReplacementText") && e.data != null && NEWLINE.test(e.data)) {
    // A lone newline acts as Enter (Q5: a dictated "new line"); one inside a phrase cannot become
    // Enter without inserting the rest into a node that does not exist yet, so the text lands as
    // a paste of it would, its newlines literal.
    if (LONE_NEWLINE.test(e.data)) return { kind: "key", key: PAGE_SYNTHESIZED.newline, via: "input" };
    return { kind: "model", text: e.data.replace(NEWLINES, "\n") };
  }
  return null;
}

/** An `insertReplacementText` in a contenteditable carries its text in `dataTransfer`, not `data`
 * (WebKit's `TypingCommand::inputEventData` answers null there); every other type in the table
 * carries it in `data`. An empty `data` is read as none. */
function eventText(e: InputEvent): string | null {
  if (e.data) return e.data;
  try {
    return e.dataTransfer?.getData("text/plain") ?? null;
  } catch {
    return null;
  }
}

/** What the hook's listener does with ONE `beforeinput`: answers the claim it acted on, or null
 * when it left the event alone. Exported for vitest. */
export function claimEditInput(e: InputEvent, ops: EditClaimOps): EditClaim | null {
  if (e.isComposing || ops.composing?.current || !e.cancelable) return null;
  const c = editClaimFor({ inputType: e.inputType, data: eventText(e), isComposing: e.isComposing });
  if (!c) return null;
  e.preventDefault();
  if (c.kind === "style") ops.style?.(c.which);
  else if (c.kind === "key") dispatchKey(c.key, c.via, e.target);
  else if (c.kind === "model") ops.insertModel(c.text);
  return c;
}

/** Attach the claim to `ref`'s element while `active` (RowEditor: while its row is the live
 * editor; the template body: while the sheet is up) — a NATIVE `beforeinput` listener, because
 * React's `onBeforeInput` is its textInput polyfill and carries no `inputType`. `ops` is read
 * through its ref at every event, so the editor refreshes it each render and the listener always
 * runs the latest render's code. Mobile only (`caps.editCommandClaims`): on the desktop nothing is
 * attached. */
export function useEditCommandClaims(
  ref: RefObject<HTMLElement | null>,
  active: boolean,
  ops: { readonly current: EditClaimOps | null },
): void {
  useLayoutEffect(() => {
    if (!caps.editCommandClaims || !active) return;
    const el = ref.current;
    if (!el) return;
    const on = (e: Event) => {
      const o = ops.current;
      if (o && e instanceof InputEvent) claimEditInput(e, o);
    };
    el.addEventListener("beforeinput", on);
    return () => el.removeEventListener("beforeinput", on);
  }, [active, ref, ops]);
}
