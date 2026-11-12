import { useEffect, useRef, useState } from "react";
import { MAX_PAIRING_PASTE } from "../lib/pairingCode";
import { useSync, type JoinPreview, type SyncPhase } from "../state/sync";

/** What the backend says for anything that is not a code (`pairing::DecodeError::NotACode`)
 * — said here, without a round trip, for a paste too long to be one. */
const NOT_A_CODE =
  "That isn't a pairing code. On the Mac, open Settings ▸ Sync and choose Copy pairing code, then paste it here.";

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** The iPad's (and iPhone's) ONE pairing input (Phase 8.2, design D8.9). The code holds the
 * hub's bearer, so the field never holds or renders it:
 * - a PASTE is read synchronously from the event and `preventDefault`ed — the field's value
 *   stays "" (a cancelled paste fires no `beforeinput`, so even the spike recorder never
 *   sees it), and the text goes straight to `sync_pair`;
 * - TYPED input (the fallback) lives in an UNCONTROLLED input — React would otherwise mirror
 *   a controlled value into the DOM (attack-security m9) — and is read and cleared at once
 *   on Pair / Enter;
 * - the field is `data-private` (the spike recorder logs "•" and no data for it) and
 *   `data-pair-field` (the one place a pasted code is allowed — App's paste guard);
 * - it is NEVER disabled, so focus survives a busy check and the next paste lands
 *   (attack-platform 9): busy is `aria-busy` and a status line;
 * - when the store has an outline of its own, the backend asks first: the code waits in a
 *   ref (never state, never the DOM) until Cancel or "Replace and pair", and is dropped on
 *   unmount or when the phase moves. With it waits the pasteboard count the paste was read
 *   at (`pasteMark`), which "Replace and pair" hands back — so the code is cleared off the
 *   pasteboard only if nothing was copied since the PASTE, and something the user copied
 *   while the ask was up survives.
 * Not `type=password` (iOS would offer to save it to Passwords); `-webkit-text-security`
 * masks typed characters. `spellCheck={false}` is deliberate here: no substitution may
 * touch a code. */
export function PairField({
  expected,
  autoFocus = false,
  onDone,
}: {
  expected: SyncPhase;
  autoFocus?: boolean;
  onDone?: (outcome: "paired" | "refreshed") => void;
}) {
  const pair = useSync((s) => s.pair);
  const input = useRef<HTMLInputElement>(null);
  /** The code awaiting the confirmation — in a ref only, never rendered — and the
   * pasteboard count its paste was read at. */
  const held = useRef<{ code: string; fromPaste: boolean; pasteMark: number | null } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [ask, setAsk] = useState<JoinPreview | null>(null);

  // Dropped when the field goes away and whenever the phase it was asked in moves.
  useEffect(() => {
    held.current = null;
    setAsk(null);
  }, [expected]);
  useEffect(
    () => () => {
      held.current = null;
    },
    [],
  );

  const refocus = () => setTimeout(() => input.current?.focus(), 0);

  const submit = async (code: string, fromPaste: boolean, confirmed: boolean, pasteMark: number | null = null) => {
    setError(null);
    if (code.length > MAX_PAIRING_PASTE) {
      setError(NOT_A_CODE);
      refocus();
      return;
    }
    setBusy(true);
    try {
      const out = await pair(code, confirmed, fromPaste, expected, pasteMark);
      if (out.outcome === "confirm") {
        held.current = { code, fromPaste, pasteMark: out.pasteMark ?? null };
        setAsk(out.preview);
      } else {
        held.current = null;
        setAsk(null);
        onDone?.(out.outcome);
      }
    } catch (e) {
      held.current = null;
      setAsk(null);
      setError(String(e));
      refocus();
    } finally {
      setBusy(false);
    }
  };

  const submitTyped = () => {
    const el = input.current;
    const code = el?.value.trim() ?? "";
    if (el) el.value = "";
    if (code) void submit(code, false, false);
  };

  return (
    <div className="pair-field">
      <div className="pair-row">
        {/* The label is the input's 44 pt target (an input draws no ::before); a tap on it
            focuses the input. */}
        <label className="pair-input-hit touch-hit">
          <input
            ref={input}
            className="pair-input"
            type="text"
            data-private=""
            data-pair-field=""
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck={false}
            enterKeyHint="go"
            aria-label="Pairing code"
            aria-busy={busy}
            placeholder="Paste the pairing code"
            autoFocus={autoFocus}
            onPaste={(e) => {
              const text = e.clipboardData.getData("text/plain");
              e.preventDefault();
              void submit(text, true, false);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                submitTyped();
              }
            }}
          />
        </label>
        <button className="mini-btn pair-submit touch-hit" onMouseDown={(e) => e.preventDefault()} onClick={submitTyped}>
          Pair
        </button>
      </div>
      {busy && (
        <div className="pair-status" role="status">
          Checking the code with the hub…
        </div>
      )}
      {error && (
        <div className="pair-error" role="alert">
          {error}
        </div>
      )}
      {ask && (
        <div className="sync-ask sync-ask-danger pair-ask" role="alertdialog">
          <div className="sync-ask-text">
            Replace this device's {plural(ask.localNodes, "node")} and{" "}
            {plural(ask.localTemplates, "prompt template")} with the hub's{" "}
            {plural(ask.hubNodes, "node")} and {plural(ask.hubTemplates, "template")}? Everything
            here is backed up first, to a pre-join backup in this app's own storage — getting
            it back from there needs a Mac.
          </div>
          <div className="settings-actions">
            <button
              className="mini-btn"
              onClick={() => {
                held.current = null;
                setAsk(null);
                refocus();
              }}
            >
              Cancel
            </button>
            <button
              className="mini-btn mini-btn-danger"
              onClick={() => {
                const h = held.current;
                held.current = null;
                setAsk(null);
                if (h) void submit(h.code, h.fromPaste, true, h.pasteMark);
              }}
            >
              Replace and pair
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
