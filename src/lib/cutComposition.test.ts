import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cutComposition, endCutComposition, letterAfterCut } from "./cutComposition";

/** An editor whose text nodes hold `texts` — what the walker of the real one yields. */
function editor(...texts: string[]) {
  const nodes = texts.map((data) => ({ data }));
  vi.stubGlobal("NodeFilter", { SHOW_TEXT: 4 });
  vi.stubGlobal("document", {
    createTreeWalker: (root: unknown) => {
      expect(root).toBe(nodes);
      let i = -1;
      return { nextNode: () => ++i < nodes.length, get currentNode() { return nodes[i]; } };
    },
  });
  return nodes as unknown as HTMLElement & { data: string }[];
}
const key = (key: string, code = "KeyX", mods: { metaKey?: boolean; ctrlKey?: boolean } = {}) => ({ key, code, metaKey: false, ctrlKey: false, ...mods });

describe("a composition cut off by the end of its edit (iOS)", () => {
  beforeEach(endCutComposition);
  afterEach(() => vi.unstubAllGlobals());

  it("leaves no text behind for WebKit to select", () => {
    const ed = editor("mc-b ", "´", "bravo");
    cutComposition(ed, "´");
    expect(ed.map((n) => n.data)).toEqual(["", "", ""]);
  });

  it("gives the next key's letter without the accent the old row kept, once", () => {
    cutComposition(editor("´"), "´");
    expect(letterAfterCut(key("´x"))).toBe("x");
    expect(letterAfterCut(key("´x"))).toBeNull(); // spent
  });

  it("reads the accent and its letter as one character too, and a space", () => {
    for (const [accent, k, letter] of [["´", "é", "e"], ["¨", "Ü", "U"], ["ˆ", "ê", "e"], ["˜", "ñ", "n"]]) {
      cutComposition(editor(accent), accent);
      expect(letterAfterCut(key(k))).toBe(letter);
    }
    cutComposition(editor("´"), "´");
    expect(letterAfterCut(key("´", "Space"))).toBe(" ");
  });

  it("waits past a shortcut and a key that types nothing: UIKit still holds the dead key", () => {
    cutComposition(editor("´"), "´");
    for (const k of [key("´o", "KeyO", { metaKey: true }), key("´a", "KeyA", { ctrlKey: true }), key("Shift", "ShiftLeft"), key("ArrowLeft", "ArrowLeft")]) expect(letterAfterCut(k)).toBeNull();
    expect(letterAfterCut(key("´X"))).toBe("X");
  });

  it("leaves a key that carries no accent alone, and forgets the old one", () => {
    cutComposition(editor("´"), "´");
    expect(letterAfterCut(key("x"))).toBeNull();
    expect(letterAfterCut(key("´x"))).toBeNull();
  });

  it("knows nothing of a word, of a new composition, or of no composition at all", () => {
    expect(letterAfterCut(key("´x"))).toBeNull();
    cutComposition(editor("にほん"), "にほん");
    expect(letterAfterCut(key("é"))).toBeNull();
    cutComposition(editor("´"), "´");
    endCutComposition();
    expect(letterAfterCut(key("´x"))).toBeNull();
  });
});
