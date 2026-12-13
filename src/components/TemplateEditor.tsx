import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { api } from "../lib/api";
import { confirmAction } from "../lib/confirm";
import { selectionOffsets, serializeEditor, setSelectionOffsets } from "../lib/caret";
import { deleteKind, deleteRange } from "../lib/deleteRange";
import { claimControlDelete, deleteClaimFor, editableDeleteRange, placeCaretAfterDelete } from "../lib/editKeys";
import { tplSheetScale } from "../lib/chromeFit";
import { useFieldFollow } from "../lib/fieldFollow";
import { resolveKey } from "../lib/keys";
import { OutlineLayout } from "../lib/layout";
import { caps, phoneFullSheets, usePhoneFullSheets } from "../lib/platform";
import { bulletAtCaret, hasMarkdown, indentLines } from "../lib/mdLines";
import { useEditCommandClaims, type EditClaimOps } from "../lib/mobileInput";
import { buildRunDom, type StyleSet } from "../lib/runs";
import { MOBILE_TEXT_TRAITS } from "../lib/textTraits";
import { TextHistory, type EditKind, type TextSnap } from "../lib/textHistory";
import { keepCaretOnBarPress, useWindowWidth } from "../lib/windowChrome";
import { applyWrap, wrapAction } from "../lib/wrap";
import { useSelection } from "../state/selection";
import { useTemplateEditor, type TemplateDraft } from "../state/templateEditor";
import { useWindowState } from "../state/windowState";

/** A template is plain text: `apply_template` clears a node's style runs, so there are
 * none to edit here. One frozen empty set, so `buildRunDom`'s comparison sees the same
 * thing every time. */
const NO_STYLES: StyleSet = Object.freeze({ bold: [], italic: [], underline: [] }) as StyleSet;

/** The template body: a controlled contenteditable that renders EXACTLY as a prompt
 * node's text does — the same `buildRunDom` (one block per markdown line, dimmed
 * markers, heading sizes, measured list hangs), the same `.md-line` stylesheet, the same
 * row line-height, at the outline's own font size — and edits the way a prompt does:
 * Enter carries a bullet and ends an empty one, Tab/⇧Tab nest lines, a typed delimiter
 * wraps a selection, and an edit that crosses a line boundary in markdown is computed in
 * the model rather than left to WebKit's paragraph logic (see `lib/deleteRange.ts`).
 *
 * It is a SEPARATE component from `RowEditor` on purpose: that one is bound to a node
 * record (the store echo guard, style runs, the outline's focus model, caret paths
 * between nodes), none of which a template has. What the two share is everything below
 * the component — the renderer, the caret mapping and the editing rules — so they cannot
 * render or edit a line differently.
 *
 * The same text-substitution rules apply as in RowEditor: no `spellCheck={false}` (it
 * is WebKit's hard gate on macOS Text Replacement) on the desktop — on iOS,
 * `MOBILE_TEXT_TRAITS` sets it, because there the iOS keyboard, not WebCore's TextChecker,
 * owns substitution — and `buildRunDom` skips the rebuild when the DOM already matches, so
 * a substitution pass is never handed a detached tree. */
function MarkdownEditor(p: {
  initial: string;
  fontSize: number;
  autoFocus: boolean;
  placeholder: string;
  onChange(text: string): void;
}) {
  const edRef = useRef<HTMLDivElement | null>(null);
  const [value, setValue] = useState(p.initial);
  /** Bumped to force a rebuild check when the text did not change (stray browser DOM). */
  const [epoch, setEpoch] = useState(0);
  /** Caret to restore after the next rebuild; `snap` as RowEditor's (lib/editKeys.ts, `placeCaretAfterDelete`). */
  const caretReq = useRef<{ start: number; end: number; snap?: boolean } | null>(null);
  const composing = useRef(false);
  const history = useRef(new TextHistory());
  /** The state at the last keydown — what a NATIVE edit (ordinary typing, which only
   * shows up afterwards as `input`) is undone back to. */
  const before = useRef<TextSnap | null>(null);
  const md = hasMarkdown(value);
  // Mobile only: the keyless edits iPadOS sends as `beforeinput` are claimed as in a row
  // (lib/mobileInput.ts) — but with no `style`, since a template has no style runs: the edit
  // menu's Bold is swallowed, as ⌘B is here. Refreshed below on every render.
  const editOps = useRef<EditClaimOps | null>(null);
  useEditCommandClaims(edRef, true, editOps);

  useLayoutEffect(() => {
    const el = edRef.current;
    if (!el || composing.current) return;
    const rebuilt = buildRunDom(el, value, NO_STYLES, md, p.fontSize);
    const req = caretReq.current;
    if (req && document.activeElement === el) {
      // Same rule as RowEditor: never touch a selection that is already right — a
      // redundant addRange fires selectionchange and unseats text substitution.
      const cur = rebuilt ? null : selectionOffsets(el);
      if (!cur || cur.start !== req.start || cur.end !== req.end) {
        setSelectionOffsets(el, req.start, req.end);
      }
      if (req.snap && req.start === req.end) placeCaretAfterDelete(el, value, req.start);
      caretReq.current = null;
    }
  }, [value, epoch, md, p.fontSize]);

  // Declared after the builder: layout effects run in order, and the caret needs the
  // run DOM to exist.
  useLayoutEffect(() => {
    const el = edRef.current;
    if (!p.autoFocus || !el) return;
    el.focus({ preventScroll: true });
    setSelectionOffsets(el, 0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const adopt = (next: string, start: number, end: number, snap = false) => {
    // Whatever the editor adopts itself — a claimed key's commit, ⌘Z / ⇧⌘Z, a claimed keyless
    // edit — leaves the keydown's snapshot behind, so the next NATIVE edit with no keydown of its
    // own (dictation, Scribble, a QuickType or emoji-picker insert) must not record it: it would
    // undo past this state, or bring an undone one back (review R8). That edit records the state
    // it actually leaves, `value` as rendered now.
    before.current = null;
    caretReq.current = { start, end, snap };
    setValue(next);
    setEpoch((v) => v + 1);
    p.onChange(next);
  };

  /** A model-computed edit: recorded, rendered, caret restored. */
  const commit = (
    next: string,
    start: number,
    end: number,
    kind: EditKind,
    from: TextSnap,
    snap = false,
  ) => {
    history.current.record(from, kind);
    adopt(next, start, end, snap);
  };

  const onInput = () => {
    const el = edRef.current;
    if (!el || composing.current) return;
    const next = serializeEditor(el);
    const sel = selectionOffsets(el);
    const at = sel?.start ?? next.length;
    if (next === value) {
      caretReq.current = { start: at, end: sel?.end ?? at };
      setEpoch((v) => v + 1);
      return;
    }
    history.current.record(before.current ?? { text: value, start: at, end: at }, "type");
    before.current = null;
    caretReq.current = { start: at, end: sel?.end ?? at };
    setValue(next);
    p.onChange(next);
  };

  const insert = (ins: string, kind: EditKind) => {
    const el = edRef.current;
    if (!el) return;
    const sel = selectionOffsets(el) ?? { start: value.length, end: value.length };
    const at = sel.start + ins.length;
    commit(value.slice(0, sel.start) + ins + value.slice(sel.end), at, at, kind, {
      text: value,
      ...sel,
    });
  };
  editOps.current = { insertModel: (text) => insert(text, "edit"), composing };

  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (composing.current || e.nativeEvent.isComposing) return;
    const el = e.currentTarget;
    const sel = selectionOffsets(el) ?? { start: value.length, end: value.length };
    const { start, end } = sel;
    const here: TextSnap = { text: value, start, end };
    const meta = e.metaKey;
    before.current = here;

    // ⌘Z / ⇧⌘Z undo THIS FIELD. preventDefault is what keeps them from falling through
    // to the native Edit ▸ Undo, which is the OUTLINE's (the store's global history);
    // stopPropagation keeps App's window fallback from doing the same.
    if (meta && !e.altKey && !e.ctrlKey && (e.key === "z" || e.key === "Z")) {
      e.preventDefault();
      e.stopPropagation();
      const snap = e.shiftKey ? history.current.redo(here) : history.current.undo(here);
      if (snap) adopt(snap.text, snap.start, snap.end);
      return;
    }
    // ⌘S / ⌘Enter belong to the sheet (they save); let them bubble untouched.
    if (meta && (e.key === "Enter" || e.key === "s" || e.key === "S")) return;
    // ⌘B/⌘I/⌘U: a template has no style runs, and the browser's own rich-text engine
    // must never get to mutate a controlled editor's DOM.
    if (meta && !e.altKey && !e.ctrlKey && !e.shiftKey && /^[biu]$/i.test(e.key)) {
      e.preventDefault();
      return;
    }

    // A typed delimiter over a selection wraps / unwraps it, as in a node.
    if (!meta && !e.ctrlKey && !e.altKey && e.key.length === 1 && start !== end) {
      const action = wrapAction(e.key, value, start, end);
      if (action) {
        e.preventDefault();
        const r = applyWrap(action, e.key, value, start, end);
        commit(r.text, r.selStart, r.selEnd, "edit", here);
        return;
      }
    }

    // Markdown's two places where WebKit's paragraph model takes over a printable key:
    // replacing a selection that spans lines, and typing at a line start (RowEditor has
    // the measurements).
    if (
      md &&
      !meta &&
      !e.ctrlKey &&
      !e.altKey &&
      e.key.length === 1 &&
      (start !== end
        ? value.slice(start, end).includes("\n")
        : start > 0 && value[start - 1] === "\n")
    ) {
      e.preventDefault();
      const at = start + e.key.length;
      commit(value.slice(0, start) + e.key + value.slice(end), at, at, "type", here);
      return;
    }

    // A delete that crosses a line boundary in markdown is spliced in the model.
    if (md && value !== "") {
      const kind = deleteKind(e.nativeEvent);
      if (kind) {
        const r = deleteRange(kind, value, start, end);
        if (value.slice(r.from, r.to).includes("\n")) {
          e.preventDefault();
          commit(value.slice(0, r.from) + value.slice(r.to), r.from, r.from, "edit", here);
          return;
        }
      }
    }

    // Mobile only: the Mac's ⌥⌫ / ⌘⌫ / ⌥⌦ / ⌘⌦ (lib/editKeys.ts), as in a row: its range removed
    // as one model edit, undoable on its own.
    const del = deleteClaimFor(e.nativeEvent, value);
    if (del) {
      e.preventDefault();
      const r = editableDeleteRange(del, el, value, start, end);
      if (r.from !== r.to) commit(value.slice(0, r.from) + value.slice(r.to), r.from, r.from, "edit", here, true);
      return;
    }

    if (e.key === "Enter" && !meta && !e.ctrlKey) {
      // Routed through the SAME truth table a prompt node uses, so a bullet carries and
      // an empty one ends the list exactly as it does there. ⌥Enter — a new NODE in a
      // prompt — has no node to make here, and is just a line break.
      e.preventDefault();
      const bullet = bulletAtCaret(value, start, end);
      const decision = resolveKey("enter", {
        isPrompt: true,
        bulletLine: bullet !== null,
        bulletBodyEmpty: bullet?.bodyEmpty ?? false,
        shift: e.shiftKey,
        cmd: false,
        opt: e.altKey,
        caretAtStartEmpty: value === "",
        atFirstLine: false,
        atLastLine: false,
      });
      if (decision === "endBullet" && bullet) {
        const at = bullet.lineStart;
        commit(value.slice(0, at) + value.slice(bullet.markerEnd), at, at, "edit", here);
      } else if (decision === "newlineBullet" && bullet) {
        const ins = "\n" + bullet.marker;
        const at = start + ins.length;
        commit(value.slice(0, start) + ins + value.slice(end), at, at, "edit", here);
      } else {
        const at = start + 1;
        commit(value.slice(0, start) + "\n" + value.slice(end), at, at, "type", here);
      }
      return;
    }

    // Tab / ⇧Tab nest the lines the selection touches. In a prompt NODE that is a list
    // line's job only, because elsewhere Tab moves the node; a template has no node to
    // move, so every line nests.
    if (e.key === "Tab" && !meta && !e.ctrlKey && !e.altKey) {
      e.preventDefault();
      const r = indentLines(value, start, end, !e.shiftKey);
      if (r) commit(r.text, r.start, r.end, "edit", here);
    }
  };

  return (
    <div
      className="tpl-body"
      style={{ fontSize: p.fontSize }}
      onMouseDown={(e) => {
        // A press in the box's own padding (not on a line): put the caret at the end,
        // the way a press in a prompt panel's blank space opens its editor.
        if (e.target !== e.currentTarget || e.button !== 0) return;
        e.preventDefault();
        const el = edRef.current;
        if (!el) return;
        el.focus({ preventScroll: true });
        setSelectionOffsets(el, value.length);
      }}
    >
      {value === "" && (
        <div className="tpl-placeholder" aria-hidden="true">
          {p.placeholder}
        </div>
      )}
      <div
        ref={edRef}
        className="tpl-editor"
        contentEditable
        {...MOBILE_TEXT_TRAITS}
        role="textbox"
        aria-multiline="true"
        aria-label="Template text"
        onInput={onInput}
        onKeyDown={onKeyDown}
        onCompositionStart={() => {
          composing.current = true;
        }}
        onCompositionEnd={() => {
          composing.current = false;
          onInput();
        }}
        onPaste={(e) => {
          e.preventDefault();
          insert(e.clipboardData.getData("text/plain").replace(/\r\n?/g, "\n"), "edit");
        }}
        onCopy={(e) => {
          // RAW text, never the browser's styled-HTML flavour (it would carry the
          // heading sizes and marker colours into whatever it is pasted into).
          e.preventDefault();
          const el = edRef.current;
          const sel = el ? selectionOffsets(el) : null;
          if (sel && sel.start !== sel.end)
            e.clipboardData.setData("text/plain", value.slice(sel.start, sel.end));
        }}
        onCut={(e) => {
          e.preventDefault();
          const el = edRef.current;
          const sel = el ? selectionOffsets(el) : null;
          if (!sel || sel.start === sel.end) return;
          e.clipboardData.setData("text/plain", value.slice(sel.start, sel.end));
          commit(value.slice(0, sel.start) + value.slice(sel.end), sel.start, sel.start, "edit", {
            text: value,
            ...sel,
          });
        }}
      />
    </div>
  );
}

/** The sheet itself: name, body, and Delete / Cancel / Save. Mounted per open (keyed on
 * the draft's epoch), so it always starts from what the backend had. */
function TemplateEditorSheet({ draft }: { draft: TemplateDraft }) {
  const close = useTemplateEditor((s) => s.close);
  const fontSize = useWindowState((s) => s.fontSize);
  const [name, setName] = useState(draft.name);
  const [body, setBody] = useState(draft.body);
  const [error, setError] = useState<string | null>(null);
  // Set when a save found the stored row newer than the one this sheet opened on: it was
  // edited meanwhile — on another device, or in another window on this one — and nothing
  // was written over it.
  const [conflict, setConflict] = useState(false);
  const [busy, setBusy] = useState(false);
  const nameRef = useRef<HTMLInputElement | null>(null);
  // Mobile only (`caps.nameFieldHistory`): the name's own undo history. The desktop asks WebKit
  // for the field's native undo (`execCommand`), but on iOS that goes WebKit → UIKit's undo
  // manager → PromptFlow's (platform/ios_input.rs), which sends a ⌘Z back to the page — to the
  // sheet's ⌘Z branch below, and round again, for ever (design-p3 §5.4). So on mobile every
  // change records the state it leaves (the text, and the selection `onSelect` last saw), and
  // ⌘Z / ⇧⌘Z step through that, the caret put back after the render.
  const nameHist = useRef(new TextHistory());
  const nameSel = useRef<{ start: number; end: number }>({ start: draft.name.length, end: draft.name.length });
  const nameCaret = useRef<{ start: number; end: number } | null>(null);
  useLayoutEffect(() => {
    const req = nameCaret.current;
    const el = nameRef.current;
    if (!req || !el) return;
    nameCaret.current = null;
    el.setSelectionRange(req.start, req.end);
    nameSel.current = req;
  });
  const isNew = draft.id === null;
  // The chrome rides ⌘+/⌘− the way the Settings sheet does; the BODY renders at the
  // outline's own font size, because it has to look exactly like the prompt it becomes.
  const ss = Math.min(Math.max(OutlineLayout.scale(fontSize), 0.9), 2.2);
  // On a phone page below the sheet line (Phase 13, D13.21; Phase 15, D15.2 — 600 px, live) the
  // sheet fills the page and its scale is also fitted to the window, so its actions row — Delete…,
  // Cancel, Save — never runs past a narrow page at a large font; from the line it is the iPad's
  // centred sheet, restyled in place (the draft and its scroll kept). A focused field is brought back
  // into the sheet's scroll once the soft keyboard shortens the page (D13.19).
  const full = usePhoneFullSheets();
  const width = useWindowWidth(caps.fullScreenSheets);
  const sheetScale = full ? tplSheetScale(ss, width) : ss;
  const sheetRef = useRef<HTMLDivElement | null>(null);
  useFieldFollow(sheetRef);
  const dirty = name !== draft.name || body !== draft.body;
  const canSave = name.trim() !== "" && body.trim() !== "" && !busy;

  // A modal owns the window: whatever the outline had (a caret, a node selection) must
  // not keep taking keys behind it. Focusing the sheet blurs a row editor, which clears
  // the outline's focus the ordinary way.
  useEffect(() => {
    useSelection.getState().clear();
    if (isNew) nameRef.current?.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // A second Escape, ✕ or backdrop press while the question is up does nothing. Released
  // in a `finally`, so whatever happens to the question the sheet can always close again
  // (attack-p2-0 N1).
  const asking = useRef(false);
  const requestClose = async () => {
    if (asking.current) return;
    if (dirty) {
      asking.current = true;
      try {
        const ok = await confirmAction("Discard your changes to this template?", {
          title: "Discard Changes",
          confirmLabel: "Discard",
          tone: "confirm",
        });
        if (!ok) return;
      } finally {
        asking.current = false;
      }
    }
    close();
  };

  const save = async () => {
    if (!canSave) return;
    // Nothing changed: Save (or ⌘S / ⌘Enter, the natural way to dismiss the sheet) just
    // closes. Sending the text the sheet opened with would stamp it NOW and revert an edit
    // made elsewhere while the sheet was up — with nobody having typed a thing.
    if (!isNew && !dirty) {
      close();
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const out = await api.savePromptTemplate(draft.id, name, body, draft.updatedAt);
      if (out.status === "conflict") {
        // The stored row moved on since this sheet opened. Nothing was written; the
        // edit stays in the sheet (copyable), and reopening shows the newer one.
        setConflict(true);
        setBusy(false);
        return;
      }
      close();
    } catch (e) {
      setError(String(e));
      setBusy(false);
    }
  };

  const remove = async () => {
    if (draft.id === null) return;
    // Irreversible (the hub keeps the tombstone), so on mobile the confirm is a hold
    // (`state/ask.ts`); the Mac's alert is unchanged.
    const ok = await confirmAction(`Delete “${draft.name}”? This cannot be undone.`, {
      title: "Delete Template",
      confirmLabel: "Delete",
      tone: "delete-permanent",
    });
    if (!ok) return;
    try {
      await api.deletePromptTemplate(draft.id);
      close();
    } catch (e) {
      setError(String(e));
    }
  };

  return (
    <div
      className="tpl-backdrop"
      onMouseDown={(e) => {
        // Inert while the sheet fills a phone page (Phase 13, D13.5; asked at the press, Phase 15): the
        // backdrop shows only round Phase 12's floating bar, where a mistyped finger must not close it.
        if (!phoneFullSheets() && e.target === e.currentTarget) requestClose();
      }}
    >
      {/* The backdrop covers the TopBar strip, which is the window's drag handle — so
          the strip it covers drags the window too. Mobile has no window to drag: there the
          strip only keeps the template field's caret through a press on it, as the TopBar's
          does (lib/windowChrome.ts; attack-p2-1 m10). */}
      <div
        className="tpl-drag-strip"
        data-tauri-drag-region={caps.windowDrag ? true : undefined}
        onMouseDown={caps.windowDrag ? undefined : keepCaretOnBarPress}
      />
      <div
        ref={sheetRef}
        className="tpl-sheet"
        role="dialog"
        aria-modal="true"
        aria-labelledby="tpl-sheet-title"
        style={{ fontSize: 13 * sheetScale }}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return;
          if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            requestClose();
            return;
          }
          const meta = e.metaKey && !e.altKey && !e.ctrlKey;
          if (meta && (e.key === "s" || e.key === "S" || e.key === "Enter")) {
            e.preventDefault();
            e.stopPropagation();
            void save();
            return;
          }
          if (meta && (e.key === "z" || e.key === "Z")) {
            // Only the NAME field gets here (the body claims its own ⌘Z). Its native
            // undo, asked for directly — left unhandled, ⌘Z falls through to the Edit
            // menu's Undo, which is the outline's.
            e.preventDefault();
            e.stopPropagation();
            if (caps.nameFieldHistory) {
              // Mobile: the name's model history (above). Any other target that gets here
              // (a button) has nothing to undo.
              const el = nameRef.current;
              if (!el || e.target !== el) return;
              const cur = { text: name, start: el.selectionStart ?? name.length, end: el.selectionEnd ?? name.length };
              const snap = e.shiftKey ? nameHist.current.redo(cur) : nameHist.current.undo(cur);
              if (snap) {
                nameCaret.current = { start: snap.start, end: snap.end };
                setName(snap.text);
              }
              return;
            }
            document.execCommand(e.shiftKey ? "redo" : "undo");
          }
        }}
      >
        <div className="tpl-head">
          <span id="tpl-sheet-title">{isNew ? "New Template" : "Edit Template"}</span>
          <button className="bar-btn" onClick={requestClose} aria-label="Close" title="Close (Esc)">
            ✕
          </button>
        </div>
        <label className="tpl-field">
          <span>Name</span>
          <input
            ref={nameRef}
            type="text"
            className="tpl-name"
            value={name}
            maxLength={80}
            {...MOBILE_TEXT_TRAITS}
            placeholder="e.g. New Feature: Plan"
            onChange={(e) => {
              if (caps.nameFieldHistory) nameHist.current.record({ text: name, ...nameSel.current }, "type");
              setName(e.target.value);
            }}
            onSelect={
              caps.nameFieldHistory
                ? (e) => {
                    const t = e.currentTarget;
                    nameSel.current = { start: t.selectionStart ?? 0, end: t.selectionEnd ?? 0 };
                  }
                : undefined
            }
            onKeyDown={(e) => {
              // Mobile only: the Mac's ⌥⌫ / ⌘⌫ / ⌥⌦ / ⌘⌦ (lib/editKeys.ts).
              if (claimControlDelete(e, e.currentTarget)) return;
              // Enter moves on to the body — a name is one line, and the body is what
              // you came to write.
              if (e.key !== "Enter" || e.metaKey || e.nativeEvent.isComposing) return;
              e.preventDefault();
              document.querySelector<HTMLElement>(".tpl-editor")?.focus();
            }}
          />
        </label>
        <div className="tpl-field tpl-field-body">
          <span>Template</span>
          <MarkdownEditor
            initial={draft.body}
            fontSize={fontSize}
            autoFocus={!isNew}
            placeholder="# Heading, - bullet, 1. numbered — rendered as a prompt renders them"
            onChange={setBody}
          />
        </div>
        {conflict && (
          <div className="tpl-notice" role="status">
            Changed elsewhere since you opened it — reopen to see it
          </div>
        )}
        {error && (
          <div className="tpl-error" role="alert">
            {error}
          </div>
        )}
        <div className="tpl-actions">
          {!isNew && (
            <button className="tpl-btn tpl-btn-danger" onClick={() => void remove()}>
              Delete…
            </button>
          )}
          <span className="tpl-hint">⌘S to save · Esc to close</span>
          <button className="tpl-btn" onClick={requestClose}>
            Cancel
          </button>
          <button
            className="tpl-btn tpl-btn-primary"
            disabled={!canSave}
            onClick={() => void save()}
          >
            {isNew ? "Create" : "Save"}
          </button>
        </div>
      </div>
    </div>
  );
}

/** Mounted once in App; renders nothing until the Templates menu opens a draft. */
export function TemplateEditor() {
  const draft = useTemplateEditor((s) => s.draft);
  if (!draft) return null;
  return <TemplateEditorSheet key={draft.epoch} draft={draft} />;
}
