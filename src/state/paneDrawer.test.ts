// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";

// The pure rules only (`drawerReaction`, `drawerTakesEscape`): the stores `installPaneDrawer` reads
// reach Tauri at import, so they are stubbed.
vi.mock("./ask", () => ({ askOpen: () => false }));
vi.mock("./menus", () => ({ useMenus: { getState: () => ({ open: null }) } }));
vi.mock("./settings", () => ({ useSettings: { getState: () => ({ settingsOpen: false }) } }));
vi.mock("./templateEditor", () => ({ templateEditorOpen: () => false }));
vi.mock("./touchSelect", () => ({ endTouchSelection: vi.fn() }));
vi.mock("./windowState", () => ({ useWindowState: { subscribe: vi.fn(), getState: vi.fn() } }));

const { drawerReaction, drawerTakesEscape } = await import("./paneDrawer");

const at = (focusPaneExpanded: boolean, focusId: string | null = null, focusEpoch = 0) => ({ focusPaneExpanded, focusId, focusEpoch });

/** The phone drawer's transitions (design-p13 D13.25–D13.27). */
describe("drawerReaction", () => {
  it("an opening with the pane mounted dismisses — with or without a focus in the same update (opening wins: the dismiss clears it)", () => {
    expect(drawerReaction(at(false), at(true), true)).toBe("dismiss");
    expect(drawerReaction(at(false, "a", 1), at(true, "a", 1), true)).toBe("dismiss");
    expect(drawerReaction(at(false), at(true, "b", 2), true)).toBe("dismiss");
  });

  it("an opening with the pane NOT mounted (the pairing card in its place) is refused", () => {
    expect(drawerReaction(at(false), at(true), false)).toBe("refuse");
    expect(drawerReaction(at(false, "a", 1), at(true, "a", 1), false)).toBe("refuse");
  });

  it("while it stays open, a focus closes it: focusId changing to an id, or focusEpoch bumped with the same id", () => {
    expect(drawerReaction(at(true), at(true, "a", 1), true)).toBe("close");
    expect(drawerReaction(at(true, "a", 1), at(true, "b", 2), true)).toBe("close");
    expect(drawerReaction(at(true, "a", 1), at(true, "a", 2), true)).toBe("close");
  });

  it("…and nothing else does: the same changes while closed, a focus cleared, an unrelated change, the close itself", () => {
    expect(drawerReaction(at(false), at(false, "a", 1), true)).toBeNull();
    expect(drawerReaction(at(false, "a", 1), at(false, "a", 2), true)).toBeNull();
    expect(drawerReaction(at(true, "a", 1), at(true, null, 1), true)).toBeNull();
    expect(drawerReaction(at(true, "a", 1), at(true, "a", 1), true)).toBeNull();
    expect(drawerReaction(at(true), at(true), false)).toBeNull();
    expect(drawerReaction(at(true, "a", 1), at(false, "a", 1), true)).toBeNull();
  });
});

describe("drawerTakesEscape", () => {
  const none = { open: true, settings: false, sheet: false, menu: false, ask: false };
  it("takes Escape when the drawer is open with nothing over it", () => {
    expect(drawerTakesEscape(none)).toBe(true);
  });
  it("…never when it is closed, or Settings, the template sheet, a menu or the ask is over it (Escape closes the topmost)", () => {
    expect(drawerTakesEscape({ ...none, open: false })).toBe(false);
    expect(drawerTakesEscape({ ...none, settings: true })).toBe(false);
    expect(drawerTakesEscape({ ...none, sheet: true })).toBe(false);
    expect(drawerTakesEscape({ ...none, menu: true })).toBe(false);
    expect(drawerTakesEscape({ ...none, ask: true })).toBe(false);
  });
});
