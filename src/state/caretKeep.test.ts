// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Delta, DeltaOp, NodeRec, Snapshot } from "../lib/types";

// The caret on the iPad and the iPhone (`caps.caretMakes`, `caps.caretSameStep`): one that was there is
// KEPT, none is made, and it moves in the same step as the change that takes its row away. The controller,
// the window state, the mirror, the flatten, the keyboard and the menus are the real ones; the store is a
// small tree behind a stubbed `api`, whose commands answer when a test lets them, and the animation layer
// runs its `apply` at once. React is not here, so "in the same step" is asserted SYNCHRONOUSLY: `focusId`
// names the new row when the call that hid the old one returns, no timer or microtask having run, while the
// rows on screen (`publishRows`, `draw()` below) are still the old ones. qa section 38 is the same rule in
// WebKit, with the editors.
let snapshot: Snapshot;
let deliver: (d: Delta) => void;
let keyboard: (p: unknown) => void;
/** Every mutation asked of the store, in order. */
const sent: { cmd: string; args: unknown[] }[] = [];
type Out = { newNode: string | null; expand: string[]; moved: boolean };
/** What a command does and answers; none: nothing, `{newNode: null}`. */
let on: Record<string, (...args: never[]) => Promise<Out | void>> = {};
vi.mock("@tauri-apps/api/webviewWindow", () => ({ getCurrentWebviewWindow: () => ({ label: "main" }) }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => undefined) }));
vi.mock("../lib/api", () => ({
  api: new Proxy({} as Record<string, unknown>, {
    get: (_t, cmd: string) =>
      cmd === "snapshot"
        ? async () => snapshot
        : async (...args: never[]) => {
            sent.push({ cmd, args });
            return (await on[cmd]?.(...args)) ?? { newNode: null, expand: [], moved: false };
          },
  }),
  onDelta: async (cb: (d: Delta) => void) => ((deliver = cb), () => {}),
  onKeyboard: async (cb: (p: unknown) => void) => ((keyboard = cb), () => {}),
}));
vi.mock("../lib/confirm", () => ({ confirmAction: vi.fn(async () => true) }));
vi.mock("./collapseAnim", () => ({
  runCollapseAnim: (_m: unknown, _r: unknown, _p: unknown, apply: () => void) => apply(),
  runRowsAnim: (_p: unknown, _n: unknown, apply: () => void) => (apply(), true),
  endAnimNow: vi.fn(),
  isAnimating: () => false,
}));
vi.mock("./rowAnim", () => ({ markCompleting: vi.fn() }));

const IPAD = { platform: "mobile", idiom: "pad" };
const MAC = {};

/** a · b › b1, b2 › b21 · c (a task) · d — every row's text is its own. */
const rec = (id: string, parent: string | null, position: number, text: string, extra: Partial<NodeRec> = {}): NodeRec => ({
  id, parent, position, text, note: "", kind: "bulletPoint", isCompleted: false, isHighlighted: false, stage: "planning", prefersExecuting: false, focusPosition: null, isCollapsed: false,
  boldRanges: [], italicRanges: [], underlineRanges: [], createdAt: 1, updatedAt: 1, structureUpdatedAt: 1, completedAt: null, ...extra,
});
const TREE = () => [rec("a", null, 0, "Alpha"), rec("b", null, 1024, "Bravo"), rec("b1", "b", 0, "one"), rec("b2", "b", 1024, "two"), rec("b21", "b2", 0, "deep"), rec("c", null, 2048, "Charlie", { kind: "checkbox" }), rec("d", null, 3072, "Delta")];

/** x, completed, under a completed top › q › c · r : what a zoom into a ticked project looks like. */
const DONE_ZOOM = () => [rec("top", null, 0, "Top", { isCompleted: true }), rec("x", "top", 0, "Project", { isCompleted: true }), rec("q", "x", 0, "Quebec"), rec("c", "q", 0, "Charlie"), rec("r", "x", 1024, "Romeo")];

let off: () => void = () => {};
/** A window of the app under `stamps`, its modules fresh (the caps are read once, at load), wired as App
 * wires it, showing `nodes`. */
async function open(stamps: Record<string, string>, nodes: NodeRec[] = TREE()) {
  vi.resetModules();
  document.documentElement.removeAttribute("data-platform");
  document.documentElement.removeAttribute("data-idiom");
  Object.assign(document.documentElement.dataset, stamps);
  snapshot = { rev: 1, nodes, canUndo: false, canRedo: false };
  const { mirror, startMirror } = await import("./mirror");
  const ctl = await import("./controller");
  const { useWindowState } = await import("./windowState");
  const { flattenRoots, flattenDrillRoot } = await import("../lib/flatten");
  const { useMenus } = await import("./menus");
  const kb = await import("./keyboard");
  await startMirror();
  const ws = useWindowState.getState;
  const unDeleted = mirror.onDeleted((ids, prior) => {
    ctl.caretOnDeleted(ids, prior);
    ws().purgeDeleted(ids);
  });
  let unKeep = ctl.installCaretKeeper();
  off = () => (unKeep(), unDeleted());
  let rev = 1;
  const store = {
    /** The next delta, as the store broadcasts it: `ops` on the tree as it stands. */
    send: (ops: DeltaOp[], origin = "main") => deliver({ rev: ++rev, origin, ops, canUndo: true, canRedo: false }),
    up: (id: string, change: Partial<NodeRec>): DeltaOp => ({ type: "upsert", node: { ...mirror.get(id)!, ...change } }),
    del: (id: string): DeltaOp => ({ type: "delete", id }),
    /** A delta this window missed: the next one finds a gap, and the mirror reads `nodes` whole. */
    miss: (nodes: NodeRec[]) => {
      snapshot = { rev: ++rev, nodes, canUndo: true, canRedo: false };
      deliver({ rev: ++rev, origin: "sync", ops: [], canUndo: true, canRedo: false });
      snapshot = { ...snapshot, rev };
    },
  };
  /** OutlineView's render: the rows as they stand reach the screen. */
  const draw = () => {
    const s = ws();
    ctl.publishRows(s.drill ? flattenDrillRoot(s.drill, s.collapsed, s.hideCompleted, s.keepVisible) : flattenRoots(s.collapsed, s.hideCompleted, s.keepVisible));
  };
  draw();
  return {
    ctl, mirror, ws, useWindowState, store, draw, useMenus, kb,
    /** Put the caret in `id` and draw it. */
    edit: (id: string, caret: Parameters<ReturnType<typeof ws>["focusNode"]>[2] = { type: "end" }) => (ws().focusNode(id, "main", caret), draw()),
    /** The row holding the caret, and where in it. */
    at: () => [ws().focusId, ws().focusId === null ? null : ws().caretIntent] as const,
    reinstall: () => (unKeep = ctl.installCaretKeeper()),
    uninstall: () => unKeep(),
  };
}
type App = Awaited<ReturnType<typeof open>>;
const END = { type: "end" };
const START = { type: "start" };
const cmds = (cmd: string) => sent.filter((c) => c.cmd === cmd).map((c) => c.args);
const settle = (ms = 100) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  document.body.innerHTML = "";
  sent.length = 0;
  on = {};
});
afterEach(() => {
  off();
  off = () => {};
  vi.useRealTimers();
});

/** The store's own half of the commands the tests let answer: the delta first, inside the command. */
const kindFlips = (w: App) => (on.setKind = (async (id: string, kind: NodeRec["kind"]) => w.store.send([w.store.up(id, { kind })])) as never);
const deletes = (w: App) => (on.deleteNode = (async (id: string) => w.store.send(w.mirror.descendants(id).map(w.store.del))) as never);
const ticks = (w: App) => (on.toggleCompleted = (async (id: string) => w.store.send([w.store.up(id, { isCompleted: !w.mirror.get(id)!.isCompleted })])) as never);

describe("mobile: the caret moves in the same step as the change that takes its row away", () => {
  it("a collapse over the caret (a chevron, ⌘⇧E): to the collapsed row, at its end, at once — and the caret's own row's chevron moves nothing", async () => {
    const w = await open(IPAD);
    w.edit("b21", { type: "at", offset: 2 });
    w.ctl.toggleCollapse("b2");
    expect(w.at()).toEqual(["b2", END]);
    w.draw();
    w.ctl.toggleCollapse("b2");
    w.draw();
    w.edit("b21");
    w.ctl.setCollapsedAll(true);
    expect(w.at(), "⌘⇧E: the outermost collapsed row").toEqual(["b", END]);
    w.draw();
    const epoch = w.ws().focusEpoch;
    w.ctl.toggleCollapse("b");
    expect([w.ws().focusId, w.ws().focusEpoch]).toEqual(["b", epoch]);
  });

  it("a tick under Hide Completed: the caret stays through the grace, then goes to the next row in the grace's own timer", async () => {
    const w = await open(IPAD);
    ticks(w);
    w.ws().setHideCompleted(true);
    w.edit("c", { type: "at", offset: 3 });
    await w.ctl.toggleCompleted("c");
    w.draw();
    await settle(1399);
    expect(w.at()).toEqual(["c", { type: "at", offset: 3 }]);
    vi.advanceTimersByTime(1);
    expect(w.at()).toEqual(["d", END]);
  });

  it("Hide Completed switched on over a ticked row, and a tick from another device (no grace): the next row, at once", async () => {
    const w = await open(IPAD, [...TREE().slice(0, 5), rec("c", null, 2048, "Charlie", { isCompleted: true }), rec("d", null, 3072, "Delta")]);
    w.edit("c");
    w.ctl.setHideCompleted(true);
    expect(w.at()).toEqual(["d", END]);
    w.draw();
    w.edit("b21");
    w.store.send([w.store.up("b2", { isCompleted: true })], "sync");
    expect(w.at(), "a ticked parent of the caret's row").toEqual(["d", END]);
  });

  it("zoomed into a COMPLETED row under Hide Completed: a collapse over the caret goes to the collapsed row, whatever the zoomed row and those above it are; a tick inside the zoom, to the next row", async () => {
    const w = await open(IPAD, DONE_ZOOM());
    w.ws().setHideCompleted(true);
    w.ws().drillIn("x");
    w.draw();
    w.edit("c");
    w.ctl.toggleCollapse("q");
    expect(w.at()).toEqual(["q", END]);
    w.draw();
    w.ctl.toggleCollapse("q");
    w.draw();
    w.edit("c");
    w.store.send([w.store.up("q", { isCompleted: true })], "sync");
    expect(w.at(), "hidden by completion").toEqual(["r", END]);
  });

  it("a divider: the row below at its start; the last row, the one above at its end; the only row, no caret", async () => {
    const w = await open(IPAD);
    kindFlips(w);
    w.edit("a", { type: "at", offset: 2 });
    const done = w.ctl.convertToDivider("a");
    // The command's own delta, inside it: the answer has not come yet.
    expect(w.at()).toEqual(["b", START]);
    w.draw();
    w.edit("b1");
    await done;
    expect(w.ws().focusId, "the answer moves nothing").toBe("b1");
    w.edit("d");
    await w.ctl.convertToDivider("d");
    expect(w.at()).toEqual(["c", END]);
    const one = await open(IPAD, [rec("a", null, 0, "Alpha")]);
    kindFlips(one);
    one.edit("a");
    await one.ctl.convertToDivider("a");
    expect(one.ws().focusId).toBeNull();
  });

  it("an EMPTY row made a divider is not pruned, however late the store's answer; a refused ⌘4 moves nothing", async () => {
    const w = await open(IPAD, [rec("a", null, 0, "Alpha"), rec("e", null, 1024, ""), rec("d", null, 2048, "Delta")]);
    on.setKind = (async (id: string, kind: NodeRec["kind"]) => {
      await new Promise((r) => setTimeout(r, 20));
      w.store.send([w.store.up(id, { kind })]);
    }) as never;
    w.edit("e");
    void w.ctl.convertToDivider("e");
    await settle(19);
    expect(w.ws().focusId, "nothing moves before the store has agreed").toBe("e");
    await settle(1);
    expect(w.at()).toEqual(["d", START]);
    w.draw();
    await settle();
    expect(cmds("deleteNode")).toEqual([]);
    on.setKind = async () => {
      throw "the store refused";
    };
    w.edit("a");
    await expect(w.ctl.convertToDivider("a")).rejects.toBe("the store refused");
    await settle();
    expect(w.at()).toEqual(["a", END]);
  });

  it("a divider this window did not ask for — a redo, another device — and one made of a row whose NOTE is being edited", async () => {
    const w = await open(IPAD);
    w.edit("a");
    w.store.send([w.store.up("a", { kind: "line" })], "redo");
    expect(w.at()).toEqual(["b", START]);
    w.draw();
    w.ws().focusNode("c", "note", END as never);
    w.store.send([w.store.up("c", { kind: "line" })], "sync");
    expect([...w.at(), w.ws().focusField]).toEqual(["d", START, "main"]);
  });

  it("a delete: the row above; the first row, the one below; an undone split, the join; from another device", async () => {
    const w = await open(IPAD);
    w.edit("d");
    w.store.send([w.store.del("d")], "sync");
    expect(w.at()).toEqual(["c", END]);
    w.draw();
    w.edit("a");
    w.store.send([w.store.del("a")]);
    expect(w.at()).toEqual(["b", START]);
    w.draw();
    w.store.send([{ type: "upsert", node: rec("b22", "b2", 2048, "rest") }]);
    w.draw();
    w.edit("b22", START as never);
    w.store.send([w.store.del("b22"), w.store.up("b21", { text: "deeprest" })], "undo");
    expect(w.at(), "the join").toEqual(["b21", { type: "at", offset: 4 }]);
  });

  it("two deletes before one draw; and one delta that deletes the row and hides the row above it", async () => {
    const w = await open(IPAD);
    w.edit("d");
    w.store.send([w.store.del("d")], "sync");
    w.store.send([w.store.del("c")], "sync");
    expect(w.at()).toEqual(["b21", END]);
    const h = await open(IPAD);
    h.ws().setHideCompleted(true);
    h.edit("d");
    h.store.send([h.store.del("d"), h.store.up("c", { isCompleted: true })], "sync");
    expect(h.at(), "never c, which the same delta hid").toEqual(["b21", END]);
  });

  it("a delta this window missed (the mirror reads the store whole, no delete hook): the row above", async () => {
    const w = await open(IPAD);
    w.edit("c");
    w.store.miss(TREE().filter((n) => n.id !== "c"));
    await settle(0);
    expect(w.mirror.get("c")).toBeUndefined();
    expect(w.at()).toEqual(["b21", END]);
  });

  it("nodes pasted over an EMPTY row under a blank one: the blank row is passed through, never pruned, and the pasted row gets the caret", async () => {
    const w = await open(IPAD, [rec("a", null, 0, "Alpha"), rec("x", null, 1024, ""), rec("e", null, 2048, ""), rec("d", null, 3072, "Delta")]);
    on.pasteNodes = (async () => {
      w.store.send([{ type: "upsert", node: rec("n", null, 2500, "Pasted") }, w.store.del("e")]);
      expect(w.at(), "the delta took the edited row: its neighbour holds the caret").toEqual(["x", END]);
      w.draw();
      return { newNode: "n", expand: [], moved: false };
    }) as never;
    w.edit("e");
    await w.ctl.pasteNodesBelow("e", []);
    expect(w.at()).toEqual(["n", END]);
    await settle();
    expect(cmds("deleteNode")).toEqual([]);
    expect(w.ws().exemptPruneOnce, "spent, not left behind").toBeNull();
  });

  it("a BLANK row the caret is put into by an undo (or a divider above it) is not pruned as it leaves; one he backspaced into is", async () => {
    const blank = () => [rec("a", null, 0, "Alpha"), rec("x", null, 1024, ""), rec("e", null, 2048, ""), rec("d", null, 3072, "Delta")];
    const w = await open(IPAD, blank());
    deletes(w);
    w.edit("e");
    w.store.send([w.store.del("e")], "undo");
    expect(w.at()).toEqual(["x", END]);
    w.draw();
    w.ws().clearFocus();
    await settle();
    expect(cmds("deleteNode"), "a delete nobody asked for would sync and empty Redo").toEqual([]);
    expect(w.ws().exemptPruneOnce, "once").toBeNull();
    kindFlips(w);
    w.edit("a");
    await w.ctl.convertToDivider("a");
    expect(w.at()).toEqual(["x", START]);
    w.draw();
    // Another row deleted from its menu meanwhile: the caret did not move, and the blank row is still spared.
    await w.ctl.deleteAndFocusPrev("d");
    w.ws().clearFocus();
    await settle();
    expect(cmds("deleteNode")).toEqual([["d"]]);
    const b = await open(IPAD, blank());
    deletes(b);
    sent.length = 0;
    b.edit("e");
    await b.ctl.deleteAndFocusPrev("e");
    expect(b.at()).toEqual(["x", END]);
    b.draw();
    b.ws().clearFocus();
    await settle();
    expect(cmds("deleteNode"), "⌫ into it, then away: pruned, as on the Mac").toEqual([["e"], ["x"]]);
  });

  it("nodes pasted over the ONLY row in view: a pasted row takes the caret in the delta's commit, the last one at the answer; its undo gives it back", async () => {
    const w = await open(IPAD, [rec("h", null, 0, "done", { isCompleted: true }), rec("e", null, 1024, "")]);
    w.ws().setHideCompleted(true);
    on.pasteNodes = (async () => {
      w.store.send([{ type: "upsert", node: rec("n1", null, 1100, "One") }, { type: "upsert", node: rec("n2", null, 1200, "Two") }, w.store.del("e")]);
      expect(w.at(), "never a moment with nothing focused").toEqual(["n1", END]);
      w.draw();
      return { newNode: "n2", expand: [], moved: false };
    }) as never;
    w.edit("e");
    await w.ctl.pasteNodesBelow("e", []);
    expect(w.at()).toEqual(["n2", END]);
    w.draw();
    w.store.send([w.store.del("n1"), w.store.del("n2"), { type: "upsert", node: rec("e", null, 1024, "") }], "undo");
    expect(w.at()).toEqual(["e", END]);
  });

  it("…but none is made: the zoomed row deleted, a deleted row that was never drawn, and an edit that ended before a paste's answer", async () => {
    const w = await open(IPAD);
    w.ws().drillIn("b2");
    w.draw();
    w.edit("b21");
    w.store.send([w.store.del("b21"), w.store.del("b2")], "sync");
    expect(w.ws().focusId).toBeNull();
    const n = await open(IPAD);
    n.ws().focusNode("n", "main", START as never);
    n.store.send([n.store.del("n")], "sync");
    expect(n.ws().focusId).toBeNull();
    const p = await open(IPAD);
    on.pasteNodes = (async () => {
      p.store.send([{ type: "upsert", node: rec("n", "b2", 2048, "Pasted") }]);
      p.ws().clearFocus(); // he put the keyboard down meanwhile
      return { newNode: "n", expand: ["b2"], moved: false };
    }) as never;
    p.ws().setCollapsed("b2", true);
    p.draw();
    p.edit("a");
    await p.ctl.pasteNodesBelow("a", []);
    expect([p.ws().focusId, p.ws().collapsed.has("b2")]).toEqual([null, false]);
  });

  it("a menu opened for the row that goes closes with it (a hide: MenuHost sees only deletes); one for another row stays", async () => {
    const w = await open(IPAD);
    w.ws().setHideCompleted(true);
    const menu = (nodeId: string) => w.useMenus.setState({ open: { id: 1, nodeId } as never });
    w.edit("c");
    menu("a");
    w.store.send([w.store.up("c", { isCompleted: true })], "sync");
    expect([w.ws().focusId, w.useMenus.getState().open?.nodeId]).toEqual(["d", "a"]);
    w.draw();
    menu("d");
    w.store.send([w.store.up("d", { isCompleted: true })], "sync");
    expect([w.ws().focusId, w.useMenus.getState().open]).toEqual(["b21", null]);
  });

  it("installed, removed and installed again (StrictMode): removed, a collapse moves nothing at once; installed, it does", async () => {
    const w = await open(IPAD);
    w.edit("b21");
    w.uninstall();
    w.ctl.toggleCollapse("b");
    expect(w.ws().focusId).toBe("b21");
    w.ctl.toggleCollapse("b");
    w.reinstall();
    w.ctl.toggleCollapse("b");
    expect(w.ws().focusId).toBe("b");
  });
});

describe("mobile: a zoom, Back, Forward, Home and the swipe's `navigate`", () => {
  it("while editing: the zoomed row takes the caret (its own offset when it was in it), and Back, Forward and ⌘⇧O leave it in a row the view draws", async () => {
    const w = await open(IPAD);
    w.edit("a");
    w.ctl.drillInto("b");
    expect([w.ws().drill, ...w.at()]).toEqual(["b", "b", END]);
    w.draw();
    w.edit("b21");
    w.ctl.noteCaret("b21", 2);
    w.ctl.drillInto("b21");
    expect([w.ws().drill, ...w.at()], "⌘O: where it is").toEqual(["b21", "b21", { type: "at", offset: 2 }]);
    w.draw();
    w.ws().setCollapsed("b2", true);
    w.ctl.zoomOut();
    expect([w.ws().drill, ...w.at()], "⌘⇧O to its parent: still drawn there").toEqual(["b2", "b21", { type: "at", offset: 2 }]);
    w.draw();
    w.ctl.zoomOut();
    expect([w.ws().drill, ...w.at()], "…and where the level hides it, the row zoomed out of").toEqual(["b", "b2", END]);
    w.draw();
    w.ctl.navigate(() => w.ws().goBack());
    expect([w.ws().drill, ...w.at()]).toEqual(["b2", "b2", END]);
    w.draw();
    w.ctl.navigate(() => w.ws().goForward());
    w.draw();
    w.ctl.navigate(() => w.ws().goHome());
    expect([w.ws().drill, w.ws().focusId]).toEqual([null, "b2"]);
  });

  it("with nothing being edited: the outline moves, and nothing is focused — wherever the caret last was", async () => {
    const w = await open(IPAD);
    w.edit("b1");
    w.ws().clearFocus();
    w.ctl.drillInto("b");
    expect([w.ws().drill, w.ws().focusId]).toEqual(["b", null]);
    w.draw();
    for (const [move, drill] of [[() => w.ws().goBack(), null], [() => w.ws().goForward(), "b"], [() => w.ws().goHome(), null]] as const) {
      w.ctl.navigate(move);
      expect([w.ws().drill, w.ws().focusId]).toEqual([drill, null]);
      w.draw();
    }
  });
});

describe("mobile: a \"+\" with nothing being edited", () => {
  const made = (id = "n") => rec(id, null, 9000, "");
  const insert = (w: App, id = "n", origin = "main") => w.store.send([{ type: "upsert", node: made(id) }], origin);

  it("the new row takes the caret in the commit of the store's own delta, before the answer; the answer only expands", async () => {
    const w = await open(IPAD);
    on.appendRoot = (async () => {
      insert(w);
      expect(w.at()).toEqual(["n", START]);
      w.draw();
      w.edit("a"); // he has tapped another row by the time the answer comes
      return { newNode: "n", expand: ["b"], moved: false };
    }) as never;
    w.ws().collapseAll(["b"]);
    await w.ctl.addAtBottom();
    expect([w.ws().focusId, w.ws().collapsed.has("b")]).toEqual(["a", false]);
  });

  it("every \"+\" goes that way: a list's, a row's, and a collapsed row's", async () => {
    const w = await open(IPAD);
    let n = 0;
    for (const cmd of ["appendChild", "insertNewNodeRelative", "insertSiblingAfter"])
      on[cmd] = (async () => {
        w.ws().clearFocus();
        insert(w, `n${++n}`);
        const at = w.ws().focusId;
        w.draw();
        expect(at, cmd).toBe(`n${n}`);
        return { newNode: `n${n}`, expand: [], moved: false };
      }) as never;
    await w.ctl.appendChildAt("b");
    await w.ctl.addRelative("a");
    w.ws().setCollapsed("b", true);
    await w.ctl.addRelative("b");
    expect(n).toBe(3);
  });

  it("the answer first: the focus waits for the row, and the delta that draws it finds it there", async () => {
    const w = await open(IPAD);
    on.appendRoot = async () => ({ newNode: "n", expand: [], moved: false });
    await w.ctl.addAtBottom();
    expect(w.at()).toEqual(["n", START]);
    insert(w);
    w.draw();
    await settle(2000);
    expect(w.at()).toEqual(["n", START]);
  });

  it("another device's row between the press and its delta takes nothing; another gesture's of this window (a Return just before) does not use the \"+\" up", async () => {
    const w = await open(IPAD);
    on.appendRoot = (async () => {
      insert(w, "theirs", "sync");
      insert(w, "peer", "w1");
      expect(w.ws().focusId).toBeNull();
      insert(w, "return");
      insert(w, "n");
      expect(w.ws().focusId, "one press, one row").toBe("return");
      w.draw();
      return { newNode: "n", expand: [], moved: false };
    }) as never;
    await w.ctl.addAtBottom();
    expect(w.at()).toEqual(["n", START]);
  });

  it("a refused \"+\" leaves nothing waiting; two presses each get their row", async () => {
    const w = await open(IPAD);
    on.appendRoot = async () => {
      throw "refused";
    };
    await expect(w.ctl.addAtBottom()).rejects.toBe("refused");
    insert(w, "later");
    expect(w.ws().focusId).toBeNull();
    const answers: (() => void)[] = [];
    on.appendRoot = (() => {
      const newNode = `n${answers.length + 1}`;
      return new Promise<Out>((ok) => answers.push(() => ok({ newNode, expand: [], moved: false })));
    }) as never;
    const both = [w.ctl.addAtBottom(), w.ctl.addAtBottom()];
    await settle(0);
    insert(w, "n1");
    expect(w.ws().focusId).toBe("n1");
    insert(w, "n2");
    expect(w.ws().focusId).toBe("n2");
    answers.forEach((a) => a());
    await Promise.all(both);
    expect(w.ws().focusId).toBe("n2");
  });
});

describe("mobile: a focus never stays on a row nobody draws, and none is made", () => {
  it("a row hidden by something no hook hears: the edit ends (its editor is gone)", async () => {
    const w = await open(IPAD);
    w.edit("b1");
    w.useWindowState.setState({ drill: "a" });
    w.draw();
    expect(w.ws().focusId).toBe("b1");
    vi.advanceTimersByTime(0);
    expect(w.ws().focusId).toBeNull();
  });

  it("a focus ahead of its row waits a second for it: kept when it comes, ended when it never does", async () => {
    const w = await open(IPAD);
    w.ws().focusNode("n", "main", START as never);
    vi.advanceTimersByTime(900);
    expect(w.ws().focusId).toBe("n");
    w.store.send([{ type: "upsert", node: rec("n", null, 4096, "") }]);
    w.draw();
    vi.advanceTimersByTime(1000);
    expect(w.ws().focusId).toBe("n");
    w.ws().focusNode("never", "main", START as never);
    vi.advanceTimersByTime(999);
    expect(w.ws().focusId).toBe("never");
    vi.advanceTimersByTime(1);
    expect(w.ws().focusId).toBeNull();
  });

  it("an abandoned EMPTY row is pruned with no caret made, and a closed sheet gives none back", async () => {
    const w = await open(IPAD, [rec("a", null, 0, "Alpha"), rec("e", null, 1024, "")]);
    deletes(w);
    w.edit("e");
    w.ws().clearFocus();
    await settle();
    expect(cmds("deleteNode")).toEqual([["e"]]);
    expect(w.ws().focusId).toBeNull();
    const { useSettings } = await import("./settings");
    w.draw();
    w.edit("a");
    useSettings.setState({ settingsOpen: true });
    w.ws().clearFocus();
    useSettings.setState({ settingsOpen: false });
    await settle();
    expect(w.ws().focusId).toBeNull();
  });

  it("a row deleted from its menu: no caret made, one in another row left there, one in it already above", async () => {
    const w = await open(IPAD);
    deletes(w);
    await w.ctl.deleteAndFocusPrev("d");
    expect(w.ws().focusId).toBeNull();
    w.draw();
    w.edit("a", { type: "at", offset: 1 });
    await w.ctl.deleteAndFocusPrev("c");
    expect(w.at()).toEqual(["a", { type: "at", offset: 1 }]);
    w.draw();
    w.edit("b21");
    await w.ctl.deleteAndFocusPrev("b21");
    expect(w.at()).toEqual(["b2", END]);
  });

  it("a template filled in: no caret made with nothing edited, nor when the edit ends before the answer; a live edit's goes to the prompt's start", async () => {
    const w = await open(IPAD);
    await w.ctl.applyTemplate("a", "t");
    expect(w.ws().focusId).toBeNull();
    w.edit("a");
    on.applyPromptTemplate = async () => w.ws().clearFocus();
    await w.ctl.applyTemplate("a", "t");
    expect(w.ws().focusId).toBeNull();
    on = {};
    w.edit("a");
    await w.ctl.applyTemplate("a", "t");
    expect(w.at()).toEqual(["a", START]);
  });

  /** A row's editor holding the focus, the soft keyboard up, then its own hide key. */
  const hideKey = (w: App, id: string) => {
    const ed = document.createElement("div");
    ed.className = "node-editor";
    ed.contentEditable = "true";
    ed.tabIndex = 0;
    document.body.appendChild(ed);
    ed.focus();
    w.edit(id);
    w.kb.useKeyboard.setState({ ...w.kb.KEYBOARD_REST });
    const uninstall = w.kb.installKeyboard(true, false);
    const pay = (o: object) => keyboard({ phase: "show", overlap: 400, height: 400, duration: 250, curve: 7, docked: true, local: true, hardware: false, since: 2000, ...o });
    pay({ seq: 1 });
    pay({ seq: 2, phase: "hide", overlap: 0, height: 0, docked: false });
    return { ed, pay, uninstall };
  };

  it("a Return or a ⌘Enter whose edit is put down before the store answers: the row is made with no caret in it; still being edited, it gets one", async () => {
    for (const [cmd, gesture] of [["commitNewNode", "newNode"], ["insertSiblingAfter", "toggleComplete"]] as const) {
      for (const dismissed of [false, true]) {
        const w = await open(IPAD);
        ticks(w);
        let answer = () => {};
        on[cmd] = (async () => {
          await new Promise<void>((ok) => (answer = ok));
          w.store.send([{ type: "upsert", node: rec("new", null, 9000, "") }]);
          return { newNode: "new", expand: ["b2"], moved: false };
        }) as never;
        w.ws().setCollapsed("b2", true);
        w.edit("d");
        void w.ctl.performDecision("d", gesture, 5, 5, "Delta");
        await settle(0);
        if (dismissed) w.ws().clearFocus();
        answer();
        await settle(0);
        expect(w.mirror.get("new")).toBeTruthy();
        expect(w.ws().collapsed.has("b2")).toBe(false); // what the answer opens is opened either way
        expect(w.at()).toEqual(dismissed ? [null, null] : ["new", START]);
        off();
      }
    }
  });
  it("the keyboard's own hide key, then the row goes: the edit ends with it, the caret not moved and the keyboard not brought back", async () => {
    const w = await open(IPAD);
    const k = hideKey(w, "b21");
    expect(w.ctl.editLive()).toBe(false);
    window.dispatchEvent(new PointerEvent("pointerdown", { pointerType: "touch" }));
    expect(w.ctl.editLive(), "the finger that disarms the end does not make the edit live again").toBe(false);
    w.ctl.toggleCollapse("b");
    expect(w.ws().focusId).toBeNull();
    k.uninstall();
  });

  it("…a zoom or Back then ends the edit too, though the row is still in view", async () => {
    const w = await open(IPAD);
    let k = hideKey(w, "b21");
    w.ctl.drillInto("b");
    expect([w.ws().drill, w.ws().focusId]).toEqual(["b", null]);
    k.uninstall();
    w.draw();
    k = hideKey(w, "b21");
    w.ctl.navigate(() => w.ws().goBack());
    expect([w.ws().drill, w.ws().focusId]).toEqual([null, null]);
    k.uninstall();
  });

  it("…and once the keyboard is back, the caret moves as ever", async () => {
    const w = await open(IPAD);
    const k = hideKey(w, "b21");
    k.pay({ seq: 3 });
    expect(w.ctl.editLive()).toBe(true);
    w.ctl.toggleCollapse("b");
    expect(w.at()).toEqual(["b", END]);
    k.uninstall();
  });
});

describe("the Mac, unchanged: it waits, and it makes a caret where there was none", () => {
  it("a collapse moves the caret after its 40 ms", async () => {
    const w = await open(MAC);
    w.edit("b21");
    w.ctl.toggleCollapse("b");
    w.draw();
    vi.advanceTimersByTime(39);
    expect(w.ws().focusId).toBe("b21");
    vi.advanceTimersByTime(1);
    expect(w.at()).toEqual(["b", END]);
  });

  it("…and zoomed into a COMPLETED row under Hide Completed, to the collapsed row, not the one after it (Ryan's case 3)", async () => {
    const w = await open(MAC, DONE_ZOOM());
    w.ws().setHideCompleted(true);
    w.ws().drillIn("x");
    w.draw();
    w.edit("c");
    w.ctl.toggleCollapse("q");
    w.draw();
    vi.advanceTimersByTime(40);
    expect(w.at()).toEqual(["q", END]);
  });

  it("a delete moves it a task later; a divider at the store's answer", async () => {
    const w = await open(MAC);
    w.edit("d");
    w.store.send([w.store.del("d")], "sync");
    expect(w.ws().focusId).toBeNull();
    w.draw();
    vi.advanceTimersByTime(0);
    expect(w.at()).toEqual(["c", END]);
    kindFlips(w);
    w.edit("a");
    const done = w.ctl.convertToDivider("a");
    expect(w.ws().focusId).toBe("a");
    await done;
    expect(w.at()).toEqual(["b", START]);
  });

  it("a \"+\" focuses its row at the store's answer, not at the delta", async () => {
    const w = await open(MAC);
    on.appendRoot = (async () => {
      w.store.send([{ type: "upsert", node: rec("n", null, 9000, "") }]);
      expect(w.ws().focusId).toBeNull();
      return { newNode: "n", expand: [], moved: false };
    }) as never;
    await w.ctl.addAtBottom();
    expect(w.at()).toEqual(["n", START]);
  });

  it("a delete and a template with nothing being edited still place one", async () => {
    const w = await open(MAC);
    deletes(w);
    await w.ctl.deleteAndFocusPrev("d");
    expect(w.at()).toEqual(["c", END]);
    w.draw();
    w.ws().clearFocus();
    await w.ctl.applyTemplate("a", "t");
    expect(w.at()).toEqual(["a", START]);
  });

  it("a zoom and Back put a caret where there was none", async () => {
    const w = await open(MAC);
    w.ctl.drillInto("b");
    expect(w.at()).toEqual(["b", END]);
    w.draw();
    w.ws().clearFocus();
    w.ctl.navigate(() => w.ws().goBack());
    expect(w.ws().focusId).toBe("b");
  });

  it("an abandoned EMPTY row gives the caret to the row above, and a closed sheet gives it back", async () => {
    const w = await open(MAC, [rec("a", null, 0, "Alpha"), rec("e", null, 1024, "")]);
    deletes(w);
    w.edit("e");
    w.ws().clearFocus();
    await settle();
    expect(w.at()).toEqual(["a", END]);
    const { useSettings } = await import("./settings");
    useSettings.setState({ settingsOpen: true });
    w.ws().clearFocus();
    useSettings.setState({ settingsOpen: false });
    await settle();
    expect(w.ws().focusId).toBe("a");
  });
});

// Ryan, 2026-12-23, the Mac and mobile alike.
describe("the \"+\" at the end of a list makes what the last row he can see is", () => {
  const kinds = () => sent.filter((c) => c.cmd === "appendRoot" || c.cmd === "appendChild").map((c) => c.args[c.args.length - 1]);
  const LIST = (...extra: NodeRec[]) => [rec("a", null, 0, "Alpha"), rec("p", null, 1024, "Papa", { kind: "promptDraft" }), rec("p1", "p", 0, "one", { kind: "checkbox" }), rec("t", null, 2048, "Tango", { kind: "checkbox" }), ...extra];

  it("the outline's: the last root's kind, whatever is nested under it", async () => {
    const w = await open(MAC, LIST(rec("t1", "t", 0, "deep", { kind: "promptDraft" })));
    await w.ctl.addAtBottom();
    expect(kinds()).toEqual(["checkbox"]);
  });

  it("a nested list's: that list's last row, not the parent's kind or the outline's", async () => {
    const w = await open(MAC, LIST());
    await w.ctl.appendChildAt("p");
    expect(sent[sent.length - 1]).toEqual({ cmd: "appendChild", args: ["p", "checkbox"] });
  });

  it("zoomed in, the list is the zoomed row's children", async () => {
    const w = await open(MAC, LIST());
    w.ws().drillIn("p");
    await w.ctl.addAtBottom();
    expect(sent[sent.length - 1]).toEqual({ cmd: "appendChild", args: ["p", "checkbox"] });
  });

  it("a completed row hidden by Hide Completed is not seen; one shown, or kept visible, is", async () => {
    const w = await open(MAC, LIST(rec("z", null, 4096, "Zulu", { kind: "promptDraft", isCompleted: true })));
    await w.ctl.addAtBottom();
    w.useWindowState.setState({ hideCompleted: true });
    await w.ctl.addAtBottom();
    w.useWindowState.setState({ keepVisible: new Set(["z"]) });
    await w.ctl.addAtBottom();
    expect(kinds()).toEqual(["promptDraft", "checkbox", "promptDraft"]);
  });

  it("every child hidden: the parent's own kind; an outline with nothing to see: a bullet; after a divider: a bullet", async () => {
    const w = await open(MAC, [rec("p", null, 0, "Papa", { kind: "checkbox" }), rec("p1", "p", 0, "one", { kind: "promptDraft", isCompleted: true })]);
    w.useWindowState.setState({ hideCompleted: true });
    await w.ctl.appendChildAt("p");
    expect(kinds()).toEqual(["checkbox"]);
    off();
    const none = await open(MAC, []);
    await none.ctl.addAtBottom();
    expect(kinds().pop()).toBe("bulletPoint");
    off();
    const line = await open(MAC, LIST(rec("l", null, 4096, "", { kind: "line" })));
    await line.ctl.addAtBottom();
    expect(kinds().pop()).toBe("bulletPoint");
  });
});

describe("⌘↑ / ⌘↓: the first and the last row of the caret's own list", () => {
  it("among the roots, past everything nested between; at the end already, the key is left alone", async () => {
    const w = await open(MAC);
    w.edit("c");
    expect(w.ctl.focusListEnd("c", -1)).toBe(true);
    expect(w.at()).toEqual(["a", START]);
    expect(w.ctl.focusListEnd("a", -1)).toBe(false);
    expect(w.at()).toEqual(["a", START]);
    expect(w.ctl.focusListEnd("a", 1)).toBe(true);
    expect(w.at()).toEqual(["d", END]);
    expect(w.ctl.focusListEnd("d", 1)).toBe(false);
  });

  it("in a nested list it stays in that list, and an only child goes nowhere", async () => {
    const w = await open(MAC);
    w.edit("b2");
    expect(w.ctl.focusListEnd("b2", -1)).toBe(true);
    expect(w.at()).toEqual(["b1", START]);
    expect(w.ctl.focusListEnd("b1", 1)).toBe(true);
    expect(w.at()).toEqual(["b2", END]);
    expect([w.ctl.focusListEnd("b21", -1), w.ctl.focusListEnd("b21", 1)]).toEqual([false, false]);
  });

  it("dividers and hidden completed rows at the ends are stepped over", async () => {
    const w = await open(MAC, [rec("l0", null, -1, "", { kind: "line" }), rec("done", null, 0, "Done", { isCompleted: true }), ...TREE().filter((n) => n.id !== "a"), rec("l1", null, 9000, "", { kind: "line" })]);
    w.useWindowState.setState({ hideCompleted: true });
    w.draw();
    w.edit("c");
    expect(w.ctl.focusListEnd("c", -1)).toBe(true);
    expect(w.at()[0]).toBe("b");
    expect(w.ctl.focusListEnd("b", 1)).toBe(true);
    expect(w.at()[0]).toBe("d");
  });

  it("the zoomed row's own list is not on screen: its key is left alone, its children's is not", async () => {
    const w = await open(MAC);
    w.ws().drillIn("b");
    w.draw();
    expect([w.ctl.focusListEnd("b", -1), w.ctl.focusListEnd("b", 1)]).toEqual([false, false]);
    expect(w.ctl.focusListEnd("b1", 1)).toBe(true);
    expect(w.at()[0]).toBe("b2");
  });
});
