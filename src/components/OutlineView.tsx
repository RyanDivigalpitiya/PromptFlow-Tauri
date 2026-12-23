import { useVirtualizer, type Range } from "@tanstack/react-virtual";
import { flushSync } from "react-dom";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
} from "react";
import {
  flattenDrillRoot,
  flattenRoots,
  hiddenCompletedCount,
  type RenderRow,
} from "../lib/flatten";
import { serializeEditor } from "../lib/caret";
import { caretLineRect, FOLLOW_EVENT, FOLLOW_SETTLE_MS, followAction, followHand, revealDelta, type FollowDetail, type FollowWhy } from "../lib/caretFollow";
import { OutlineLayout } from "../lib/layout";
import { hasMarkdown } from "../lib/mdLines";
import {
  animDurationMs,
  animVersion,
  endAnimNow,
  mountBand,
  glideLevels,
  isAnimating,
  isDrawerShowing,
  isEntering,
  isGlideArming,
  isGliding,
  isKindReflow,
  isNewRow,
  isReordering,
  publishAnimEnv,
  rowRank,
  subscribeAnim,
  TEARDOWN_BUFFER_MS,
} from "../state/collapseAnim";
import { addAtBottom, appendChildAt, dbg, publishRows } from "../state/controller";
import { useDrag } from "../state/drag";
import { useKeyboard } from "../state/keyboard";
import { publishDragEnv } from "../state/dragGesture";
import { mirror, subscribeStructure } from "../state/mirror";
import { usePresenting } from "../state/presentation";
import { useSelection } from "../state/selection";
import { selectionMouseDown, selectionPointerDown } from "../state/selectionDrag";
import { useSettings } from "../state/settings";
import { trackerChipOf } from "../state/tracker";
import { useWindowState } from "../state/windowState";
import { caps, usePhonePaneOverlay } from "../lib/platform";
import { installOutlineAnchor } from "../lib/outlineAnchor";
import { installTouchHost, tapRegionRef, tapRegionWith } from "../lib/touchPress";
import { outlineTouchDown, withKept } from "../state/touchOutline";
import { AddChildRow, NodeRow } from "./NodeRow";
import { TrackerChip } from "./TrackerChip";

/** Drop marker + floating ghost while a drag is live. Only this component re-renders
 * per pointer move — the rows themselves stay untouched. */
function DragOverlay({ fontSize }: { fontSize: number }) {
  const nodeId = useDrag((s) => s.nodeId);
  const projection = useDrag((s) => s.projection);
  const pointerX = useDrag((s) => s.pointerX);
  const pointerY = useDrag((s) => s.pointerY);
  const ghostText = useDrag((s) => s.ghostText);
  const ghostChip = useDrag((s) => s.ghostChip);
  const touch = useDrag((s) => s.touch);
  if (!nodeId) return null;
  const isChildDrop = projection && projection.afterId === null && projection.parentId !== null;
  const ballX = projection
    ? isChildDrop
      ? OutlineLayout.contentLeadingInset(projection.depth, fontSize)
      : OutlineLayout.bulletCenterInset(projection.depth, fontSize)
    : 0;
  return (
    <>
      {projection && (
        <div className="drop-marker" style={{ top: projection.markerY - 1 }}>
          <span className="drop-ball" style={{ left: ballX - 3 }} />
          <span
            className="drop-line"
            style={{ left: ballX + 5, right: OutlineLayout.documentHInset }}
          />
        </div>
      )}
      {/* A finger's lift (Phase 11.2) puts the ghost above-right of the finger (its bottom edge 16 px
          above it, `.drag-ghost.touch`), not under the fingertip; the desktop's is unchanged. Its
          label is trimmed to its cap band (the SPARC Design System's `.text-trim`), so the ghost's
          equal padding reads as equal ink (Phase 11 review R1). A single node that is a project,
          stage or phase carries its chip before the label (Project Tracker step 2.3): the ghost
          then lays the two out side by side, centred, the label trimmed and ellipsized on its own;
          a node with no chip, or a block, keeps the ghost exactly as it was. */}
      <div
        className={"drag-ghost text-trim" + (touch ? " touch" : "") + (ghostChip ? " with-chip" : "")}
        style={touch ? { left: pointerX + 14, top: pointerY - 16 } : { left: pointerX + 14, top: pointerY + 12 }}
      >
        {ghostChip ? (
          <>
            <TrackerChip chip={ghostChip} />
            <span className="drag-ghost-label text-trim">{ghostText}</span>
          </>
        ) : (
          ghostText
        )}
      </div>
    </>
  );
}

/** Ids of every node with a highlighted (⌘⇧F) descendant at any depth — ONE full
 * forest walk per structural change (the OutlineView.highlightAncestorIDs port). */
function computeHighlightAncestors(): Set<string> {
  const out = new Set<string>();
  const walk = (id: string): boolean => {
    let below = false;
    for (const k of mirror.childrenOf(id)) {
      if (walk(k)) below = true;
    }
    const rec = mirror.get(id);
    if (below) out.add(id);
    return below || (rec?.isHighlighted ?? false);
  };
  for (const r of mirror.roots()) walk(r);
  return out;
}

export function OutlineView() {
  const structureV = useSyncExternalStore(subscribeStructure, () =>
    mirror.structureVersion(),
  );
  // …and when a phone page crosses the 700 px line (the iPhone Duo turned or folded): the rows' tracker
  // chips show only above it (`trackerChipsShown`, read by `trackerChipOf` below). Elsewhere it
  // subscribes to nothing.
  usePhonePaneOverlay();
  // Re-render when an expand/collapse animation starts or ends, so `.outline-inner`
  // gains/loses the gated `.rows-animating` transition class — and so `rangeExtractor`
  // below gets a fresh identity at exactly that moment (see there).
  const animTick = useSyncExternalStore(subscribeAnim, animVersion);
  const collapsed = useWindowState((s) => s.collapsed);
  const hideCompleted = useWindowState((s) => s.hideCompleted);
  const keepVisible = useWindowState((s) => s.keepVisible);
  const drill = useWindowState((s) => s.drill);
  const fontSize = useWindowState((s) => s.fontSize);
  const focusId = useWindowState((s) => s.focusId);
  const focusField = useWindowState((s) => s.focusField);
  const focusEpoch = useWindowState((s) => s.focusEpoch);
  // Presentation Mode (step 5.2): the outline is hidden behind the presentation and inert — kept mounted, its box,
  // scroll place and rendered rows untouched (styles.css hides it by visibility).
  const presenting = usePresenting();
  // The phone drawer's focus-free reveal (Phase 13; always null on the Mac and the iPad).
  const revealId = useWindowState((s) => s.revealId);
  const revealEpoch = useWindowState((s) => s.revealEpoch);

  const rows: RenderRow[] = useMemo(() => {
    void structureV;
    const t0 = performance.now();
    const out = drill
      ? flattenDrillRoot(drill, collapsed, hideCompleted, keepVisible)
      : flattenRoots(collapsed, hideCompleted, keepVisible);
    const dt = performance.now() - t0;
    if (dt > 8) {
      // A slow flatten would be the first thing to hurt at scale — surface it.
      dbg(`flatten: ${out.length} rows in ${dt.toFixed(1)}ms`);
    }
    return out;
  }, [structureV, collapsed, hideCompleted, keepVisible, drill]);
  publishRows(rows);

  const highlightAncestors = useMemo(() => {
    void structureV;
    return computeHighlightAncestors();
  }, [structureV]);

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const innerRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    // Drop any live overlay/timer before the container goes away.
    return () => endAnimNow();
  }, []);
  // The touch arena's up-front guards on the scroller (mobile only, Phase 11): a touchstart that
  // binds a finger press's node, and a touchmove that prevents only while a claim is live. The
  // desktop adds no listener.
  useEffect(() => (caps.touchGestures && scrollRef.current ? installTouchHost(scrollRef.current) : undefined), []);
  const rowEstimate =
    OutlineLayout.lineHeight(fontSize) + OutlineLayout.rowVerticalPadding * 2;

  // A finger's lifted row stays MOUNTED however far the edge auto-scroll carries it (Phase 11.2,
  // D11.19): its glyph is the touch's target, so its pointer and touch events keep bubbling to
  // `window` whatever iOS does with pointer capture. `touch` is a finger's only, so on the desktop
  // this stays null and nothing re-renders.
  const kept = useDrag((s) => (s.touch ? s.nodeId : null));
  const keptIndex = useMemo(() => {
    if (kept === null) return null;
    const i = rows.findIndex((r) => r.kind === "node" && r.nodeId === kept);
    return i >= 0 ? i : null;
  }, [kept, rows]);
  // The FOCUSED row stays mounted too, on mobile (Phase 12 review R10; `caps.keyboardAvoidance`, so
  // the desktop keeps null here and nothing changes): a toolbar Move Up / Move Down, an Outdent past
  // many later siblings or an Indent's destination expand can carry the row being edited far outside
  // the rendered window, and unmounting its editor ends iOS's input session — the refocus after the
  // focus effect's scroll lands a task later, which starts none (design-p12 §0 risk 3): a caret with
  // no keyboard. Kept, the editor element survives the move, React keeps its focus and caret in the
  // same commit, and the focus effect below scrolls it back into view. A finger pan far from the
  // caret no longer unmounts the editor either.
  const focusKeep = useMemo(() => {
    if (!caps.keyboardAvoidance || !focusId) return null;
    const i = rows.findIndex((r) => r.kind === "node" && r.nodeId === focusId);
    return i >= 0 ? i : null;
  }, [focusId, rows]);

  // The natural window plus, during any animated row change, the rows that have to
  // GLIDE with the change (see `mountBand`). A row absent from the DOM when the
  // animation arms has no before-change style and can only snap to its new position, so
  // `overscan` alone caps the animation at subtrees of ~14 rows.
  //
  // Identity is STABLE while idle — none of the deps change on a scroll tick — so
  // `getVirtualIndexes`' memo short-circuits exactly as before and `mountBand` isn't even
  // called. It changes on the anim bump, which is commit 1 of `runCollapseAnim`: that is
  // the one moment it MUST change, because there `count` and the range are still
  // identical and a stable identity would be memoized away, mounting nothing.
  const rangeExtractor = useCallback(
    (range: Range) => {
      const a0 = Math.max(range.startIndex - range.overscan, 0);
      const a1 = Math.min(range.endIndex + range.overscan, range.count - 1);
      const band = mountBand(rows, range.count, rowEstimate);
      // Never extend ABOVE the natural window: virtual-core compensates with a real
      // scrollTo the first time it measures a never-sized row that starts above the
      // scroll offset, which would jump the view mid-animation.
      const lo = band ? Math.max(band.lo, a0) : 0;
      const hi = band ? Math.min(band.hi, range.count - 1) : -1;
      const out: number[] = [];
      const push = (from: number, to: number) => {
        for (let i = from; i <= to; i++) out.push(i);
      };
      if (hi < lo) {
        push(a0, a1); // no band (or it fell inside/behind the window)
      } else if (lo > a1 + 1) {
        push(a0, a1); // natural window …
        push(lo, hi); // … plus a disjoint band, still strictly ascending
      } else {
        push(Math.min(a0, lo), Math.max(a1, hi)); // they touch — one run
      }
      // A finger's grabbed row, wherever it is (D11.19): it was rendered and measured before it
      // left the window, so keeping it costs one off-screen row and no scroll — unlike extending
      // the window above, which the comment above forbids for never-sized rows. Unchanged while
      // nothing is kept. The focused row (mobile, `focusKeep`) is kept the same way.
      return withKept(withKept(out, keptIndex), focusKeep);
    },
    [animTick, rows, rowEstimate, keptIndex, focusKeep],
  );

  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => rowEstimate,
    getItemKey: (i) => rows[i].id,
    overscan: 14,
    rangeExtractor,
    // The document's top margin — must be the virtualizer's own padding (a CSS
    // padding on the container is invisible to its translateY positioning).
    paddingStart: OutlineLayout.documentVInset,
  });

  // Scroll a focused row into view ONLY when it's fully off-screen (presence-gated,
  // like the Swift attemptScroll). A row already at least partly visible — e.g. one
  // the user just clicked — is left exactly where it is, so clicking a node never
  // yanks the view to an "optimal" position for it.
  //
  // A focus that keeps the scroll place (`focusNode`'s `keepScroll`: Presentation Mode giving an edit back, the
  // Project Tracker's Phase 5 review) makes no reveal scroll for its own epoch, so a round trip with the edited row
  // scrolled out of view leaves the outline where it was; a later change of `rows` acts as it always has.
  const revealedEpoch = useRef(focusEpoch);
  useEffect(() => {
    const fresh = revealedEpoch.current !== focusEpoch;
    revealedEpoch.current = focusEpoch;
    if (!focusId) return;
    if (fresh && useWindowState.getState().focusKeepsScroll) return;
    const idx = rows.findIndex((r) => r.kind === "node" && r.nodeId === focusId);
    if (idx < 0) return;
    const scrollEl = scrollRef.current;
    const m = virtualizer.measurementsCache[idx];
    if (scrollEl && m) {
      const top = scrollEl.scrollTop;
      const bottom = top + scrollEl.clientHeight;
      // Any overlap with the viewport ⇒ already present; don't reposition.
      if (m.end > top && m.start < bottom) return;
    }
    // A programmatic scroll mid-animation reprograms every translateY AND scrollTop at
    // once, and it isn't a wheel event, so onWheel's guard never sees it.
    if (isAnimating()) endAnimNow();
    virtualizer.scrollToIndex(idx, { align: "auto" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusId, focusEpoch, rows]);

  // The focus-free reveal (Phase 13, D13.25 (d): the phone drawer's member tap, `revealNode(id,
  // {focus: false})`) — the focus effect's twin, keyed on `revealId`, which nothing on the Mac or the
  // iPad sets, so there it returns at once. Once the row is in `rows` it is left exactly where it is
  // if any part of it is on screen, else brought there by the same `scrollToIndex(…, "auto")` —
  // the Mac's reveal scroll, without the focus — and then the ask is cleared, so a later change of
  // `rows` never pulls the view back to it. While the row is not in `rows` yet (its ancestors'
  // expand not flushed) it waits for the next `rows`.
  useEffect(() => {
    if (!revealId) return;
    const idx = rows.findIndex((r) => r.kind === "node" && r.nodeId === revealId);
    if (idx < 0) return;
    const scrollEl = scrollRef.current;
    const m = virtualizer.measurementsCache[idx];
    const present = !!scrollEl && !!m && m.end > scrollEl.scrollTop && m.start < scrollEl.scrollTop + scrollEl.clientHeight;
    if (!present) {
      if (isAnimating()) endAnimNow();
      virtualizer.scrollToIndex(idx, { align: "auto" });
    }
    useWindowState.getState().revealRow(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [revealId, revealEpoch, rows]);

  // The caret follow (mobile, Phase 12.2, D12.6): while a row's editor or its note is focused, its
  // caret LINE stays inside this scroller — on every keyboard change, scroller resize and selection
  // change in that field — by the minimal scroll, instantly (`lib/caretFollow.ts`). Each trigger
  // schedules ONE frame's run, which measures and acts; it never runs without a focused field, so a
  // finger that pans away from the caret is not yanked back until the caret itself moves or the
  // keyboard changes. A running animation is ended first only when the caret line is wholly hidden;
  // when it is partly visible the follow runs again after the animation's teardown. The desktop's
  // presence-gated focus effect above is untouched, and the desktop installs none of this.
  //
  // Gate 4's G4-2 (`caps.caretFollowSettles`): after a keyboard event, a resize of the box or a field
  // taking focus, the follow keeps WATCHING — every frame for `FOLLOW_SETTLE_MS` after the last of
  // them — because the outline can still move after its scroll without the user: on iOS the
  // virtualizer applies the corrections it held back during a touch as one scroll from its own
  // last-known offset, 150 ms after the touch's end or once scrolling stops, and a quick pinch leaves
  // them held back until the next tap — so that scroll lands just after the follow's and undoes it
  // (Ryan's iPad: the caret line 155 px and 2634 px below the box). A visible caret is still never
  // moved, and the user's own hand ends the watch (`followHand`). A finger lifting never starts one:
  // the tap's compat mousedown and click come after its pointerup and are hit-tested then, so a
  // follow run in between would move the outline under the finger (`lib/caretFollow.ts`).
  const followFont = useRef(fontSize);
  followFont.current = fontSize;
  useEffect(() => {
    const scrollEl = scrollRef.current;
    if (!caps.keyboardAvoidance || !scrollEl) return;
    let raf = 0;
    let why: FollowWhy | null = null;
    let later: ReturnType<typeof setTimeout> | null = null;
    /** Until when the follow watches (`performance.now()` ms; 0 = not watching). */
    let watchUntil = 0;
    /** The focus epoch the user's own last key or press landed in (`focusKeepsScroll`'s stand-down ends there). */
    let handEpoch = -1;
    /** The focused row's editor or note textarea, when it is the active element. */
    const field = (): HTMLElement | null => {
      const id = useWindowState.getState().focusId;
      const a = document.activeElement;
      if (!id || !(a instanceof HTMLElement) || !scrollEl.contains(a) || !a.matches(".node-editor, .note-textarea")) return null;
      return a.closest<HTMLElement>(".node-row[data-node-id]")?.dataset.nodeId === id ? a : null;
    };
    const act = (el: HTMLElement, reason: FollowWhy) => {
      const fontSize = followFont.current;
      const rec = mirror.get(useWindowState.getState().focusId ?? "");
      const md = el.classList.contains("node-editor") && rec?.kind === "promptDraft" && hasMarkdown(serializeEditor(el));
      const measure = () => caretLineRect(el, { md, fontSize });
      const boxOf = () => {
        const r = scrollEl.getBoundingClientRect();
        const top = r.top + scrollEl.clientTop;
        return { top, bottom: top + scrollEl.clientHeight };
      };
      let caret = measure();
      if (!caret) return;
      const action = followAction(caret, boxOf(), isAnimating());
      if (action === "none") return;
      if (action === "after-teardown") {
        if (!later) {
          later = setTimeout(() => {
            later = null;
            schedule("teardown");
          }, animDurationMs() + TEARDOWN_BUFFER_MS);
        }
        return;
      }
      if (action === "end-then-scroll") {
        // The rows snap to their final positions in this commit, so the caret is measured again.
        flushSync(endAnimNow);
        caret = measure();
        if (!caret) return;
      }
      const box = boxOf();
      const d = revealDelta(caret, box, OutlineLayout.lineHeight(fontSize) / 2);
      if (d === 0) return;
      const scrollTop = scrollEl.scrollTop;
      scrollEl.scrollTop = scrollTop + d;
      window.dispatchEvent(new CustomEvent<FollowDetail>(FOLLOW_EVENT, { detail: { why: reason, d, caret, box, scrollTop } }));
    };
    const follow = () => {
      raf = 0;
      const reason = why ?? "watch";
      why = null;
      // A watch frame asked for before the user's hand ended the watch acts on nothing: the hand's
      // pan or tap decides now.
      if (reason === "watch" && watchUntil === 0) return;
      const el = field();
      if (!el) {
        watchUntil = 0;
        return;
      }
      // An edit given back with the scroll place kept (`focusKeepsScroll`: leaving Presentation Mode) is not moved
      // to until the user's own key or press, as the desktop's reveal stands down for it: the caret is where it was
      // before, in view or not.
      const st = useWindowState.getState();
      if (st.focusKeepsScroll && handEpoch !== st.focusEpoch) {
        watchUntil = 0;
        return;
      }
      act(el, reason);
      if (watchUntil > 0) {
        if (performance.now() < watchUntil) schedule("watch");
        else watchUntil = 0;
      }
    };
    const schedule = (reason: FollowWhy) => {
      if (why === null || why === "watch") why = reason;
      if (!raf) raf = requestAnimationFrame(follow);
    };
    /** A trigger that can move the outline after the follow's own scroll: watch from here. */
    const watch = (reason: FollowWhy) => {
      if (caps.caretFollowSettles) watchUntil = performance.now() + FOLLOW_SETTLE_MS;
      schedule(reason);
    };
    const onSelection = () => {
      if (field()) schedule("selection");
    };
    const onFocus = () => {
      if (field()) watch("focus");
    };
    // The user's own hand ends the watch (`followHand`; capture, passive: it only listens).
    const onHand = (e: Event) => {
      if (followHand(e as Event & { pointerType?: string; clientX?: number; clientY?: number }) === "end") watchUntil = 0;
    };
    const HAND = ["pointerdown", "touchstart", "wheel"] as const;
    // The user's own key or press, noted against the focus it lands in (capture, passive: it only listens).
    const onUser = () => {
      handEpoch = useWindowState.getState().focusEpoch;
    };
    const USER = ["keydown", "beforeinput", "pointerdown", "touchstart"] as const;
    for (const t of USER) window.addEventListener(t, onUser, { capture: true, passive: true });
    document.addEventListener("selectionchange", onSelection);
    if (caps.caretFollowSettles) {
      scrollEl.addEventListener("focusin", onFocus);
      for (const t of HAND) window.addEventListener(t, onHand, { capture: true, passive: true });
    }
    const resized = new ResizeObserver(() => watch("resize"));
    resized.observe(scrollEl);
    const unKeyboard = useKeyboard.subscribe(() => watch("keyboard"));
    return () => {
      for (const t of USER) window.removeEventListener(t, onUser, { capture: true });
      document.removeEventListener("selectionchange", onSelection);
      if (caps.caretFollowSettles) {
        scrollEl.removeEventListener("focusin", onFocus);
        for (const t of HAND) window.removeEventListener(t, onHand, { capture: true });
      }
      resized.disconnect();
      unKeyboard();
      if (raf) cancelAnimationFrame(raf);
      if (later) clearTimeout(later);
    };
  }, []);

  // Phase 15 (D15.6, `lib/outlineAnchor.ts`; `caps.outlineAnchor`, the phone only): the outline keeps
  // its place across a change of the page's width — the top visible row and its offset, recorded on
  // scroll with no field focused, put back once the width settles; while a field is focused the caret
  // follow above alone owns scrollTop and the anchor stands down. The Mac and the iPad install nothing.
  const anchorVirtualizer = useRef(virtualizer);
  anchorVirtualizer.current = virtualizer;
  useEffect(() => {
    const scrollEl = scrollRef.current;
    if (!caps.outlineAnchor || !scrollEl) return;
    return installOutlineAnchor({
      scrollEl,
      items: () => anchorVirtualizer.current.measurementsCache,
      editing: () => useWindowState.getState().focusId !== null,
    });
  }, []);

  const natural = virtualizer.getVirtualItems();
  // While an animation is live, emit the rows in the DOM order they had when it armed —
  // otherwise React `insertBefore`s any keyed child that moved backwards, and a DOM move
  // cancels that element's running transition (see `rowRank`). Rows are absolutely
  // positioned, so the order is invisible; `sort` is stable, so equal ranks (the rows
  // that are new this animation) keep their index order.
  const items = isAnimating()
    ? [...natural].sort((a, b) => rowRank(String(a.key)) - rowRank(String(b.key)))
    : natural;

  // Geometry for the expand/collapse drawer: it needs the parent's bottom edge and the
  // revealed block's height, both in the virtualizer's content space. Republished every
  // render (like publishDragEnv) so a toggle always reads current measurements.
  publishAnimEnv({
    inner: innerRef.current,
    scrollEl: scrollRef.current,
    measureAt: (i) => virtualizer.measurementsCache[i],
    totalSize: () => virtualizer.getTotalSize(),
    rows: () => rows,
    // `resizeItem`, NOT `measureElement`: the latter is the row `ref`'s entry point, and
    // when it is called without a ResizeObserver entry it deliberately returns the CACHED
    // size for an already-measured row (virtual-core's own guard) — so it read the old
    // height back, delta 0, and changed nothing. `resizeItem` takes the size we measured.
    // `Math.round` of the border-box height is exactly what the observer path would report
    // (`Math.round(borderBoxSize.blockSize)`), so when the real observation lands a moment
    // later it is a no-op instead of a second, competing move.
    // Top-to-bottom, since resizing one row shifts every row after it.
    remeasure: (rowIds) => {
      const inner = innerRef.current;
      if (!inner) return;
      const want = new Set(rowIds);
      for (let i = 0; i < rows.length; i++) {
        if (!want.has(rows[i].id)) continue;
        const el = inner.querySelector<HTMLElement>(
          `:scope > .vrow[data-index="${i}"]`,
        );
        if (el) {
          virtualizer.resizeItem(i, Math.round(el.getBoundingClientRect().height));
        }
      }
    },
  });

  // Geometry for the drag projection: every flattened row's content-space extent
  // (measured when rendered, estimated otherwise — same numbers the virtualizer uses).
  publishDragEnv({
    scrollEl: scrollRef.current,
    getFrames: () => {
      const frames = new Map<string, { minY: number; maxY: number }>();
      const cache = virtualizer.measurementsCache;
      const n = Math.min(cache.length, rows.length);
      for (let i = 0; i < n; i++) {
        const m = cache[i];
        frames.set(rows[i].id, { minY: m.start, maxY: m.end });
      }
      return frames;
    },
  });

  // Hoisted out of the row map: one read each per render, not one per row.
  const glideArming = isGlideArming();
  const selResolved = useSelection((s) => s.resolved);
  const dragSubtree = useDrag((s) => s.subtree);
  const showGuides = useSettings((s) => s.showIndentGuides);
  const guideColor = useSettings((s) => s.indentGuideColor);
  const highlightColor = useSettings((s) => s.highlightColor);

  return (
    <div
      className="outline-scroll"
      inert={presenting}
      // A tap region (mobile only; on the desktop this is `scrollRef` itself): a tap on the
      // outline's background — its top inset, the band under the top strip — starts iOS's tap
      // approximation at the outline, whose probes then take only the outline's own rows, never the
      // focus pane's grip or a strip member above it (Phase 11 review R10).
      ref={tapRegionWith(scrollRef)}
      onWheel={() => {
        // A user scroll mid-animation would make the gated transform transition lag
        // every repositioned row — snap to final positions instead. (Uses wheel, not
        // scroll, so a layout-induced scrollTop clamp on collapse can't self-cancel.)
        if (isAnimating()) endAnimNow();
      }}
      // 11.4: a finger's pan does what the wheel does. On mobile iOS fires a touch pointercancel
      // inside the outline exactly when its pan (or a pinch) takes a finger — never for a
      // programmatic scroll or a layout clamp, which is why neither handler listens to `scroll`. No
      // compat event follows a cancel, so this may re-render. A key-started animation during a
      // fling stays: a touch landing on a fling is swallowed whole by WebKit, as the wheel's
      // inertial scroll is.
      onPointerCancel={(e) => {
        if (caps.touchGestures && e.pointerType === "touch" && isAnimating()) endAnimNow();
      }}
      // Arms the multi-select sweep: at pointerdown for a mouse, at the compat mousedown for
      // a press no pointerdown armed. CAPTURE phase, and passive at both, so it sees every
      // press — including the ones the row handlers below stop from bubbling (the prompt
      // row's trailing tap area stops its mousedown) — without changing what any of them do.
      // On mobile a FINGER's pointerdown is also handed to the touch arena with the outline's
      // recognizers (state/touchOutline.ts, Phase 11); the desktop's path is unchanged.
      onPointerDownCapture={(e) => {
        selectionPointerDown(e);
        if (caps.touchGestures && e.pointerType === "touch") outlineTouchDown(e);
      }}
      onMouseDownCapture={selectionMouseDown}
      onMouseDown={(e) => {
        // Blank-background click → defocus + clear selection (the clear-tap port).
        if (e.target === e.currentTarget) {
          useWindowState.getState().clearFocus();
          useSelection.getState().clear();
          (document.activeElement as HTMLElement | null)?.blur();
        }
      }}
    >
      <div
        ref={innerRef}
        className={
          "outline-inner" +
          (isAnimating() ? " rows-animating" : "") +
          (isReordering() ? " rows-reorder" : "") +
          (isGliding() ? " rows-glide" : "") +
          (isKindReflow() ? " rows-kind" : "") +
          (isDrawerShowing() ? " drawer-showing" : "")
        }
        style={{ height: virtualizer.getTotalSize() }}
      >
        {items.map((vi) => {
          const row = rows[vi.index];
          const prevDepth = rows[vi.index - 1]?.depth ?? -1;
          const nextDepth = rows[vi.index + 1]?.depth ?? -1;
          // Computed HERE (not inside the memo'd NodeRow) so the flag clears the moment
          // the animation ends — a stale `entering` would wrongly exclude that row from
          // the reflow transition on the NEXT toggle.
          const entering = isEntering(row.id);
          // Two deliberately distinct concepts: `isNewRow` excludes a row that has no
          // OLD position from the reflow transition (all three animations need that),
          // while `entering` additionally plays the rowEnter fade, which only the bulk
          // expand path wants — its keyframe outranks inline style and would mask a
          // glide's transform.
          const isNew = isNewRow(row.id);
          // Levels → px here, so NodeRow never has to know the anim module exists.
          // As a DIFFERENCE of two indentAt() columns, not levels × step: the columns are
          // rounded per depth (see OutlineLayout.indentAt), so a level's width is not
          // constant to the pixel, and multiplying would invert the row to a position up
          // to 1px off the one it actually painted at — a visible hitch on frame 1 of
          // every glide. `lv` is the row's OLD depth relative to its new one, so this is
          // exactly (where it was) − (where it now is).
          const lv = glideLevels(row.nodeId);
          const glideX =
            lv === null
              ? null
              : OutlineLayout.indentAt(row.depth + lv, fontSize) -
                OutlineLayout.indentAt(row.depth, fontSize);
          return (
            <div
              key={vi.key}
              data-index={vi.index}
              ref={virtualizer.measureElement}
              className={"vrow" + (isNew ? " entering-row" : "")}
              style={{ transform: `translateY(${vi.start}px)` }}
            >
              {row.kind === "node" ? (
                <NodeRow
                  nodeId={row.nodeId}
                  depth={row.depth}
                  prevDepth={prevDepth}
                  nextDepth={nextDepth}
                  hasChildren={row.hasChildren}
                  isCollapsed={row.isCollapsed}
                  isFocused={focusId === row.nodeId && focusField === "main"}
                  isNoteFocused={focusId === row.nodeId && focusField === "note"}
                  isDrillRoot={drill === row.nodeId}
                  isEntering={entering}
                  glideX={glideX}
                  glideArming={glideArming}
                  hasHighlightedDescendant={highlightAncestors.has(row.nodeId)}
                  fontSize={fontSize}
                  showGuides={showGuides}
                  guideColor={guideColor}
                  highlightColor={highlightColor}
                  isSelected={selResolved?.ids.includes(row.nodeId) ?? false}
                  isSelTinted={
                    (selResolved?.tint.has(row.nodeId) ?? false) &&
                    !(selResolved?.ids.includes(row.nodeId) ?? false)
                  }
                  isDragDimmed={dragSubtree.has(row.nodeId)}
                  trackerChip={trackerChipOf(row.nodeId)}
                />
              ) : (
                <AddChildRow
                  parentId={row.nodeId}
                  depth={row.depth}
                  prevDepth={prevDepth}
                  nextDepth={nextDepth}
                  fontSize={fontSize}
                  showGuides={showGuides}
                  guideColor={guideColor}
                  isEntering={entering}
                  glideX={glideX}
                  glideArming={glideArming}
                  hiddenCount={
                    hideCompleted
                      ? hiddenCompletedCount(
                          mirror.childrenOf(row.nodeId),
                          hideCompleted,
                          keepVisible,
                        )
                      : null
                  }
                  onAdd={(id) => void appendChildAt(id)}
                />
              )}
            </div>
          );
        })}
        <DragOverlay fontSize={fontSize} />
      </div>
      {/* Its own tap region on mobile (Phase 11.3): a tap in its padding just under the last row
          is never re-aimed onto that row. */}
      <div ref={tapRegionRef} className="bottom-add">
        <button
          className="add-child-btn"
          style={{ width: OutlineLayout.bulletHitSize(fontSize), fontSize }}
          onMouseDown={caps.rowActionsKeepCaret ? (e) => e.preventDefault() : undefined} // as `AddChildRow`'s
          onClick={() => void addAtBottom()}
        >
          +
        </button>
        {(() => {
          if (!hideCompleted) return null;
          const kids = drill ? mirror.childrenOf(drill) : mirror.roots();
          const n = hiddenCompletedCount(kids, hideCompleted, keepVisible);
          return n != null ? (
            <span className="hidden-completed-hint">(All Completed — Hidden)</span>
          ) : null;
        })()}
      </div>
    </div>
  );
}
