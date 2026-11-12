import { useEffect, useState } from "react";
import { useSync } from "../state/sync";

/** How long the first tap stays armed for the second. */
const ARM_MS = 4000;

/** "Send the deletions" — the ONE control in either client that sets the hub's mass-delete
 * confirmation. A delete that size is not undone by the hub, and one confirmation covers
 * the device for ten minutes, so on a touch screen it takes TWO taps (attack-security m16):
 * the first only arms it ("Tap again to send them") for four seconds. The sync popover and
 * Settings ▸ Sync both use this, so neither can be the one-tap way round the other (mobile
 * Settings once was). With a pointer — the Mac's Settings — one click sends, as it always
 * has. */
export function SendDeletions({ twoTaps, className }: { twoTaps: boolean; className: string }) {
  const confirmMassDelete = useSync((s) => s.confirmMassDelete);
  const [armed, setArmed] = useState(false);

  // The first tap's arming lapses.
  useEffect(() => {
    if (!armed) return;
    const t = window.setTimeout(() => setArmed(false), ARM_MS);
    return () => window.clearTimeout(t);
  }, [armed]);

  return (
    <button
      className={className}
      onClick={() => {
        if (twoTaps && !armed) {
          setArmed(true);
          return;
        }
        setArmed(false);
        confirmMassDelete();
      }}
    >
      {armed ? "Tap again to send them" : "Send the deletions"}
    </button>
  );
}
