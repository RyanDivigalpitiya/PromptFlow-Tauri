/** An accent left open on iOS: ⌥E on a hardware keyboard puts a "´" in the row, marked, to wait for its letter,
 * and then the caret goes to another field. All of this was measured in the iPad simulator (iOS 26.5 and 27.3,
 * 2026-12-23), and none of it runs on the Mac, whose text input ends both with the selection change.
 *
 * - WebKit still holds the composition in the text node that left the page. UIKit lets go of the marked text a
 *   moment later, WebKit SELECTS it to confirm it, and a range in a node outside the page clears the page's own
 *   selection: a focused row with no caret, whose keys type nothing. `cutComposition` leaves it nothing to
 *   select. A note's text node is WebKit's own and no script reaches it, so there the caret does go, and the
 *   field that has the focus puts it back (RowEditor, NoteEditor: `selectionchange`).
 * - UIKit still holds the DEAD KEY, however long, and hands the next key over with the accent in it, whatever
 *   the key: "´x", "é", "´\r" for Return, "´\b", "´\t", "´4" under ⌘. No handler knows such a key, and WebKit types
 *   it as it stands, the control character too. The old row has kept the accent, so `onKey` gives the key back
 *   without it. That key uses the dead key up, and so do Escape, an arrow and ⌦, which come under their own names.
 * - A Return or ⌫ after an accent open in ITS OWN field comes the same way, but past the keydown: UIKit types
 *   "´\r" over the marked text. `onText` is where that is stopped. */

import { dispatchKey } from "./nativeInput";

/** The accents that Unicode does not take apart, with the marks they put on a letter (US International's ' makes ç too). */
const MARKS: Record<string, string> = { "`": "\u0300", "'": "\u0301\u0327", "^": "\u0302", "ˆ": "\u0302", "~": "\u0303", '"': "\u0308", "ˇ": "\u030c" };
/** The combining marks of an accent that stands alone ("´"), or undefined for any other text. */
const marksOf = (text: string): string | undefined => MARKS[text] ?? /^ (\p{M})$/u.exec(text.normalize("NFKD"))?.[1];

/** `text` without `accent`, before the letter ("´x") or on it ("é"); as it is when it carries another or none. */
function without(text: string, accent: string): string {
  if (text.startsWith(accent)) return text.slice(accent.length);
  const chars = [...text.normalize("NFD")];
  const at = chars.findIndex((c) => marksOf(accent)?.includes(c));
  return at < 0 ? text : chars.filter((_, i) => i !== at).join("").normalize("NFC");
}

/** The keys that UIKit hands over as a control character behind the accent. */
const CONTROL: Record<string, string> = { "\r": "Enter", "\b": "Backspace", "\t": "Tab" };
const controlOf = (text: string): string | undefined => (text.length > 1 ? CONTROL[text.slice(-1)] : undefined);

/** The accent of the last composition and its field, until the next key. */
let open: { accent: string; field: EventTarget | null } | null = null;
/** The accent that `onText` takes out of the last key's text, "" being the field's own. */
let late: string | null = null;
/** When a key was given back with a gone note's composition still open (`onInput`). */
let pressed = -Infinity;

/** The editor `ed` left the page in mid-composition, and its row has read it. */
export function cutComposition(ed: HTMLElement): void {
  const walker = document.createTreeWalker(ed, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) (walker.currentNode as Text).data = "";
}

/** `key` as it would have come with no accent: ONE keydown, for the app's own handlers. True when one took it. */
const press = (key: string, at: EventTarget | null, e: Partial<KeyboardEvent> = {}): boolean =>
  dispatchKey({ key, code: e.code ?? key, meta: !!e.metaKey, shift: !!e.shiftKey, alt: !!e.altKey, ctrl: !!e.ctrlKey }, "synthetic", at);

/** What WebKit does with a key that no handler took. */
function perform(key: string) {
  if (key === "Backspace") document.execCommand("delete");
  else if (key === "Enter") document.execCommand("insertLineBreak");
  else document.execCommand("insertText", false, key);
}

function onCompose(e: CompositionEvent) {
  if (marksOf(e.data)) open = { accent: e.data, field: e.target };
}

function onKey(e: KeyboardEvent) {
  if (/^(Shift|Alt|Control|Meta|CapsLock)$/.test(e.key)) return; // UIKit holds on past these
  // A composition open HERE is the field's own. To WebKit one left in a note is open as well: on 26.5 for some
  // 100 ms, on 27.3 until this key.
  const own = e.isComposing && e.target === (open?.field ?? e.target);
  const accent = open && !own ? open.accent : "";
  open = late = null;
  pressed = -Infinity;
  let key = controlOf(e.key) ?? (accent ? without(e.key, accent) : e.key);
  if (key === e.key) return;
  if (own) {
    late = "";
    return;
  }
  // The accent alone is a space, or a dead key again: that types nothing, and UIKit holds it for this field.
  if (key === "" && e.code === "Space") key = " ";
  e.stopPropagation();
  if (key !== "" && !press(key, e.target, e)) {
    if (e.metaKey || e.ctrlKey || key === "Tab") return; // Select All, the next field: the event does it itself
    const at = e.target as HTMLElement;
    const first = key.length === 1 && key !== " " && at.getAttribute?.("autocapitalize") === "sentences" && at.textContent === "";
    if (first && !e.isComposing) {
      late = accent; // an empty row's capital, which the keyboard gives, once, to what it types itself
      return;
    }
    perform(first ? key.toUpperCase() : key);
  }
  if (e.isComposing) pressed = performance.now();
  e.preventDefault();
}

/** `textInput`: what is about to be typed. No control character may be, and nothing at the keydown stops one here. */
function onText(e: Event) {
  const data = (e as TextEvent).data;
  const key = controlOf(data);
  const accent = late;
  late = null;
  if (accent === null && key !== "Backspace") return; // ⌃H comes as "h", and types "´\b"
  e.preventDefault();
  let text = key ? data.slice(0, -1) : data;
  if (accent) text = without(text, accent);
  // ⌫ takes back the accent alone, off the letter UIKit has already put it on.
  else if (key === "Backspace") text = text.normalize("NFD").slice(0, -1);
  if (text !== "") document.execCommand("insertText", false, text);
  if (key && (accent || key !== "Backspace")) setTimeout(() => press(key, document.activeElement) || perform(key));
}

/** `beforeinput`: with a gone note's composition open, no keydown stops what UIKit does for a key right behind the
 * finger: it takes the letter before the caret away and types the key once more, with its accent. */
function onInput(e: Event) {
  if (performance.now() - pressed > 200) return;
  e.preventDefault();
  e.stopPropagation(); // the editors' own claims (lib/mobileInput.ts) would still act on it
}

/** Mobile (App, beside `installNativeInput`): every field of the page. Returns the uninstall. */
export function installAccentKeys(): () => void {
  const listeners: [string, (e: never) => void][] = [["compositionupdate", onCompose], ["keydown", onKey], ["textInput", onText], ["beforeinput", onInput]];
  for (const [type, fn] of listeners) window.addEventListener(type, fn as EventListener, true);
  return () => {
    for (const [type, fn] of listeners) window.removeEventListener(type, fn as EventListener, true);
  };
}
