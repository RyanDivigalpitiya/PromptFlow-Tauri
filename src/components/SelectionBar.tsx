import { Fragment, useMemo, useRef, useSyncExternalStore, type ReactNode } from "react";
import { caps } from "../lib/platform";
import { tapRegionWith } from "../lib/touchPress";
import {
  blockBold,
  blockFold,
  blockFoldable,
  blockIndent,
  blockOutdent,
  blockToggleComplete,
  copyBlock,
  deleteBlockAndFocus,
} from "../state/controller";
import { nodeVersion, subscribeNode } from "../state/mirror";
import { useNotice } from "../state/notice";
import { useSelection } from "../state/selection";
import { endTouchSelection, useTouchSelect } from "../state/touchSelect";
import { useWindowState } from "../state/windowState";
import { keepCaretOnStripPress, StripButton, StripDivider, useBottomBar } from "./ActionStrip";
import { CompleteGlyph, CopyGlyph, FoldGlyph, IndentGlyph, LetterGlyph, OutdentGlyph, TrashGlyph } from "./stripGlyphs";
import { topbarScale } from "./TopBar";

/** What a tap on the inert Fold says (a native tooltip never shows on a finger). */
export const FOLD_REFUSED = "Fold needs two or more rows that aren't prompts.";

/** The selection bar (Phase 12.3, design-p12 §4.5; mobile only, behind `caps.touchSelection`,
 * rendered by App after the notice while a TOUCH selection is live — `useTouchSelect`): the block
 * operations a live selection takes from the keyboard on the Mac, as buttons — on the same shell as
 * the keyboard toolbar, following the SPARC Design System's Graph Controls Row (`ActionStrip.css`).
 * Left to right: "N SELECTED" (bare text, the row's label style) ‖ Outdent · Indent ‖ Complete ·
 * Bold · Fold ‖ Copy · Delete, and Done pinned at the right.
 *
 * Each button runs the SAME function the key does (`controller.ts`'s `blockIndent` … `blockFold`,
 * `copyBlock`, `deleteBlockAndFocus` — D12.10), so its invoke, its side effects and the selection
 * after are the Mac's: Outdent / Indent / Complete / Bold keep the selection; Copy keeps it and
 * writes inside the tap's activation (`copyBlock` writes before its first await); Delete (one undo
 * step, no confirmation, amber: the TopBar's Undo undoes it) and Fold clear it and land NO caret
 * (`focus: false` — a focus after the await is outside the tap's user interaction, so iOS would show
 * a caret with no keyboard); Done ends the mode. Fold is `aria-disabled` unless the block folds
 * (`blockFoldable`), and a tap on it then says why in a notice above the bar.
 *
 * A press keeps what it found: every button prevents its MOUSEDOWN (never a pointer event, Phase 10
 * rule 2), and App's outside-press clear exempts `[data-selection-bar]`, so the first tap on a
 * button never ends the selection before its click. The capsule is a Phase 11 tap region, so a tap
 * in its padding is never re-aimed onto a neighbour. While mounted it publishes `--pf-bottom-bar`;
 * the keyboard toolbar never shows at the same time (nothing is focused while a selection is live). */
export function SelectionBar() {
  const live = useTouchSelect((s) => s.live);
  const ids = useSelection((s) => s.resolved?.ids ?? null);
  if (!caps.touchSelection || !live || !ids || ids.length === 0) return null;
  return <Bar ids={ids} />;
}

type SelAct = { action: string; label: string; glyph: ReactNode; run: (ids: string[]) => void; tone?: "warning" };

const ACTS = {
  outdent: { action: "outdent", label: "Outdent", glyph: <OutdentGlyph />, run: (ids) => void blockOutdent(ids) },
  indent: { action: "indent", label: "Indent", glyph: <IndentGlyph />, run: (ids) => void blockIndent(ids) },
  complete: { action: "complete", label: "Complete", glyph: <CompleteGlyph />, run: (ids) => void blockToggleComplete(ids) },
  bold: { action: "bold", label: "Bold", glyph: <LetterGlyph letter="B" />, run: (ids) => void blockBold(ids) },
  fold: { action: "fold", label: "Fold into a prompt", glyph: <FoldGlyph />, run: (ids) => void blockFold(ids, { focus: false }) },
  // Synchronously in the click: the clipboard write happens inside the tap's user activation.
  copy: { action: "copy", label: "Copy", glyph: <CopyGlyph />, run: (ids) => void copyBlock(ids) },
  delete: { action: "delete", label: "Delete", glyph: <TrashGlyph />, run: (ids) => void deleteBlockAndFocus(ids, { focus: false }), tone: "warning" },
} as const satisfies Record<string, SelAct>;

const GROUPS: SelAct[][] = [[ACTS.outdent, ACTS.indent], [ACTS.complete, ACTS.bold, ACTS.fold], [ACTS.copy, ACTS.delete]];

function Bar({ ids }: { ids: string[] }) {
  const fontSize = useWindowState((s) => s.fontSize);
  const fontPx = 16 * topbarScale(fontSize);
  const rootRef = useRef<HTMLDivElement>(null);
  const region = useMemo(() => tapRegionWith(rootRef), []);
  useBottomBar(rootRef, fontPx);
  // Fold's condition reads the members' kinds, so a member's change (a peer's ⌘3, say) re-reads it;
  // a structural change re-resolves the selection, which re-renders the bar anyway.
  const key = ids.join(",");
  const subMembers = useMemo(() => {
    const list = key.split(",");
    return (cb: () => void) => {
      const offs = list.map((id) => subscribeNode(id)(cb));
      return () => offs.forEach((off) => off());
    };
  }, [key]);
  useSyncExternalStore(subMembers, () => ids.reduce((n, id) => n + nodeVersion(id), 0));
  const foldable = blockFoldable(ids) !== null;
  return (
    <div
      ref={region}
      className="action-strip sel-bar"
      role="toolbar"
      aria-label="Selection"
      data-selection-bar=""
      data-count={ids.length}
      style={{ fontSize: fontPx }}
      onMouseDown={keepCaretOnStripPress}
    >
      <div className="strip-row">
        <span className="strip-label">{ids.length} selected</span>
        {GROUPS.map((g, i) => (
          <Fragment key={i}>
            <StripDivider />
            {g.map((a) => (
              <StripButton
                key={a.action}
                label={a.label}
                data={{ "data-sel-action": a.action }}
                inert={a === ACTS.fold && !foldable}
                tone={"tone" in a ? a.tone : undefined}
                onPress={() => a.run(ids)}
                onInertPress={() => useNotice.getState().show(FOLD_REFUSED)}
              >
                {a.glyph}
              </StripButton>
            ))}
          </Fragment>
        ))}
      </div>
      <div className="strip-cell">
        <StripButton label="Done" data={{ "data-sel-action": "done" }} onPress={() => endTouchSelection()}>
          <span className="strip-text text-trim">Done</span>
        </StripButton>
      </div>
    </div>
  );
}
