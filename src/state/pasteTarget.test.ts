// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A paste into a row (pasteTarget.ts): `pasteIntoRow`, the one rule the editor's `paste` event and the
// iPhone toolbar share, and `pasteInto`, the toolbar's read with its pairing-code refusal and its
// closed-editor path. The clipboard's match (`nodeClipboard`), the refusal's rule (`pairingCode`), the
// window state and the controller are the real ones (`pasteNodesBelow` spied on); the store API is a
// recorder whose `readPasteboardText` answers `board`, and the mirror a bullet and a prompt.
let board: string | null | Error = null;
const sent: { cmd: string; args: unknown[] }[] = [];
vi.mock("@tauri-apps/api/webviewWindow", () => ({ getCurrentWebviewWindow: () => ({ label: "main" }) }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => undefined) }));
vi.mock("../lib/api", () => ({
  api: {
    readPasteboardText: async () => {
      if (board instanceof Error) throw board;
      return board;
    },
    setText: async (...args: unknown[]) => void sent.push({ cmd: "setText", args }),
    pasteNodes: async (...args: unknown[]) => {
      sent.push({ cmd: "pasteNodes", args });
      return { newNode: "new", expand: ["b"], moved: false };
    },
  },
}));
vi.mock("../lib/confirm", () => ({ confirmAction: vi.fn(async () => false) }));
vi.mock("./collapseAnim", () => ({ runCollapseAnim: vi.fn(), runRowsAnim: vi.fn(), endAnimNow: vi.fn(), isAnimating: () => false }));
vi.mock("./rowAnim", () => ({ markCompleting: vi.fn() }));
vi.mock("./mirror", () => {
  const rec = (id: string, kind: string, text: string) => ({ id, parent: null, kind, text, note: "", isCompleted: false, boldRanges: [0, 2], italicRanges: [], underlineRanges: [] });
  const recs: Record<string, ReturnType<typeof rec>> = { b: rec("b", "bulletPoint", "Bravo"), p: rec("p", "promptDraft", "Prompt") };
  return { mirror: { get: (id: string) => recs[id], ancestors: () => [], childrenOf: () => [] } };
});
vi.mock("./controller", async (original) => {
  const real = await original<typeof import("./controller")>();
  return { ...real, pasteNodesBelow: vi.fn(real.pasteNodesBelow) };
});

const { pasteInto, pasteIntoRow, setPasteTarget } = await import("./pasteTarget");
const { pasteNodesBelow } = await import("./controller");
const { rememberNodeCopy } = await import("../lib/nodeClipboard");
const { PAIRING_CODE_REFUSED_MOBILE } = await import("../lib/pairingCode");
const { useNotice } = await import("./notice");
const { useWindowState } = await import("./windowState");

/** The golden v1 code (`pairing.rs`'s first test). */
const GOLDEN =
  "pfpair1-pmrhkir2ejuhi5dqhixs6mjsg4xdalrqfyytunbxgaytcirmejuceorcgbrdszbwmmywkljvme2diljumyygkljzme2toljsmyywmntggbrtoyjrgercyitcei5ce5dfon2c2ytfmfzgk4rcfqrgm4zchi2syituei5dcnzwgmydambqgaydambqpvbby7k52e";
const LIST = "- Alpha\n  - one";
const leaf = { note: "", kind: "bulletPoint" as const, isCompleted: false, boldRanges: [], italicRanges: [], underlineRanges: [] };
const TREES = [{ ...leaf, text: "Alpha", children: [{ ...leaf, text: "one", children: [] }] }];

const insert = vi.fn();
let unregister = () => {};

beforeEach(() => {
  board = null;
  sent.length = 0;
  insert.mockClear();
  vi.mocked(pasteNodesBelow).mockClear();
  localStorage.clear();
  rememberNodeCopy({ text: LIST, trees: TREES });
  useNotice.getState().clear();
  useWindowState.setState({ collapsed: new Set(["b"]), drill: null, hideCompleted: false, focusId: null, focusEpoch: 0 });
});
afterEach(() => {
  unregister();
  unregister = () => {};
});
/** Row `id`'s editor, live, as RowEditor registers it. */
const editing = (id: string) => (unregister = setPasteTarget(id, (text) => pasteIntoRow(id, text, insert)));

describe("pasteIntoRow", () => {
  it("nodes copied in PromptFlow go in below a row as nodes, nothing inserted — line endings and trailing space aside", () => {
    pasteIntoRow("b", "- Alpha\r\n  - one\n", insert);
    expect(vi.mocked(pasteNodesBelow).mock.calls).toEqual([["b", TREES]]);
    expect(insert).not.toHaveBeenCalled();
  });

  it("into a prompt the same copy is its list as text", () => {
    pasteIntoRow("p", LIST, insert);
    expect(insert.mock.calls).toEqual([[LIST]]);
    expect(pasteNodesBelow).not.toHaveBeenCalled();
  });

  it("any other text is inserted, whatever was copied before it", () => {
    pasteIntoRow("b", "- Alpha", insert);
    expect(insert.mock.calls).toEqual([["- Alpha"]]);
    expect(pasteNodesBelow).not.toHaveBeenCalled();
  });
});

describe("pasteInto (the iPhone toolbar's Paste)", () => {
  it("with the row's editor live, follows the same rule: nodes with the caret going to them, a prompt or other text through the editor's insert", async () => {
    editing("b");
    board = LIST;
    await pasteInto("b");
    await vi.waitFor(() => expect(useWindowState.getState().focusId).toBe("new"));
    expect(vi.mocked(pasteNodesBelow).mock.calls).toEqual([["b", TREES]]);
    expect(insert).not.toHaveBeenCalled();
    board = "plain";
    await pasteInto("b");
    unregister();
    editing("p");
    board = LIST;
    await pasteInto("p");
    expect(insert.mock.calls).toEqual([["plain"], [LIST]]);
    expect(sent.map((c) => c.cmd)).toEqual(["pasteNodes"]);
  });

  it("the editor closed meanwhile: nodes still go in below the row, their parent expanded and the focus left alone", async () => {
    board = LIST;
    await pasteInto("b");
    expect(vi.mocked(pasteNodesBelow).mock.calls).toEqual([["b", TREES, { focus: false }]]);
    expect(sent.map((c) => c.cmd)).toEqual(["pasteNodes"]);
    expect(useWindowState.getState().collapsed.has("b")).toBe(false);
    expect(useWindowState.getState().focusId).toBeNull();
    expect(useWindowState.getState().focusEpoch).toBe(0);
  });

  it("the editor closed meanwhile: text, and any copy meant for a prompt, is appended to the node with its styles kept", async () => {
    board = " tail";
    await pasteInto("b");
    board = LIST;
    await pasteInto("p");
    expect(sent).toEqual([
      { cmd: "setText", args: ["b", "Bravo tail", [0, 2], [], []] },
      { cmd: "setText", args: ["p", `Prompt${LIST}`, [0, 2], [], []] },
    ]);
  });

  it("a pairing code goes nowhere — not the editor, not the store — and the device's own notice says why; the same with the editor closed", async () => {
    for (const live of [true, false]) {
      if (live) editing("b");
      for (const code of [GOLDEN, `here: ${GOLDEN.slice(0, 40)}\n${GOLDEN.slice(40)}`]) {
        useNotice.getState().clear();
        board = code;
        await pasteInto("b");
        expect(useNotice.getState().text).toBe(PAIRING_CODE_REFUSED_MOBILE);
      }
      unregister();
    }
    expect(insert).not.toHaveBeenCalled();
    expect(pasteNodesBelow).not.toHaveBeenCalled();
    expect(sent).toEqual([]);
  });

  it("an empty pasteboard, a refused or failed read and a row that is gone do nothing", async () => {
    editing("b");
    for (const b of [null, "", new Error("no pasteboard")]) {
      board = b;
      await pasteInto("b");
    }
    board = "text";
    await pasteInto("gone");
    expect(insert).not.toHaveBeenCalled();
    expect(sent).toEqual([]);
    expect(useNotice.getState().text).toBeNull();
  });
});
