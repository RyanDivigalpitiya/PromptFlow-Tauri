import { useRef } from "react";
import { plural } from "../lib/counts";
import { useFieldFollow } from "../lib/fieldFollow";
import { useSync } from "../state/sync";
import { PairField } from "./PairField";

/** The iPad's (and iPhone's) first run (Phase 8.3): a mobile store starts EMPTY — no welcome
 * outline is ever written there — so until it has paired and the hub's outline has
 * arrived, this stands in for the outline: no "+", nothing to type into. It asks for the
 * Mac's pairing code, then says it is fetching the outline, and goes away by itself when
 * the joined outline lands (App shows it only while the store has no node). A failing
 * first pull says so, verbatim, with a way to try again. */
export function PairScreen({ joining }: { joining: boolean }) {
  const error = useSync((s) => s.status.error);
  const hubNodes = useSync((s) => s.joining?.hubNodes ?? null);
  const syncNow = useSync((s) => s.syncNow);
  // The pairing field, focused by `autoFocus` and then only REfocused by a tap (so WebKit reveals
  // nothing), brought back inside the screen if the soft keyboard leaves it outside (Phase 13, D13.19).
  const screenRef = useRef<HTMLDivElement>(null);
  useFieldFollow(screenRef);
  return (
    <div ref={screenRef} className="pair-screen">
      <div className="pair-card">
        <div className="pair-title">Pair with your Mac</div>
        {joining ? (
          <>
            <div className="pair-status" role="status">
              Joining — fetching the hub's outline
              {hubNodes != null ? ` (${plural(hubNodes, "node")})` : ""}…
            </div>
            {error && (
              <>
                <div className="pair-error" role="alert">
                  {error}
                </div>
                <div className="settings-actions">
                  <button className="mini-btn" onClick={syncNow}>
                    Try again
                  </button>
                </div>
              </>
            )}
          </>
        ) : (
          <>
            <div className="pair-lede">
              On the Mac, open Settings ▸ Sync and choose Copy pairing code. Then paste it here.
            </div>
            <PairField expected="unconfigured" autoFocus />
          </>
        )}
      </div>
    </div>
  );
}
