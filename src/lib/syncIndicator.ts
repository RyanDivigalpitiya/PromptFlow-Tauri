import type { SyncPhase, SyncStatus } from "../state/sync";
import { plural } from "./counts";

/** The TopBar's sync indicator, decided purely (Phase 8.5, design D8.16).
 *
 * THE MAC: exactly the rule it always had — absent unless something is wrong (a hub this
 * device does not know, two failures in a row, a held delete) or the conflicts list holds
 * text a merge replaced; a slashed red cloud for trouble, a dim cloud for kept text, an
 * amber dot whenever something is kept. A click opens Settings. A spinner that blinks on
 * every debounce would train the eye to ignore the corner — the wrong reflex for the one
 * state that matters.
 *
 * MOBILE: always there once the phase is known (Q8-5) — it is the only way to Sync Now and
 * to "last synced" there — but quiet: a dim cloud when synced, a dim SLASHED cloud when
 * sync is off, a dim cloud when not yet paired, the red slashed cloud only for trouble,
 * the amber dot for kept text. Still no syncing animation. A tap opens the popover. */
export type IndicatorVariant = "ok" | "off" | "trouble" | "unpaired" | "kept";

export interface IndicatorView {
  show: boolean;
  variant: IndicatorVariant;
  /** The slash across the cloud. */
  slash: boolean;
  /** The amber "something was kept for you" dot. */
  dot: boolean;
  label: string;
  title: string;
}

const NONE: IndicatorView = { show: false, variant: "ok", slash: false, dot: false, label: "", title: "" };

export function indicatorView(phase: SyncPhase | null, status: SyncStatus, mobile: boolean): IndicatorView {
  const blocked = (status.blockedDeletes ?? 0) > 0;
  // A device stopped by a hub it does not know shows at once: nothing clears it but
  // leaving sync, so there is no "one dropped request" to wait out.
  const stopped = status.attention != null || (mobile && phase === "needsAttention");
  const trouble = stopped || (status.configured && (status.failures >= 2 || blocked));
  const conflicts = status.conflicts;
  const kept =
    conflicts > 0
      ? `${plural(conflicts, "sync conflict")} kept — see Settings ▸ Sync`
      : null;
  const dot = conflicts > 0;
  if (!mobile) {
    if (!trouble && conflicts <= 0) return NONE;
    const label = trouble ? (kept ? `Sync needs attention · ${kept}` : "Sync needs attention") : kept!;
    const title = trouble ? [status.error ?? "Sync needs attention", kept].filter(Boolean).join(" · ") : kept!;
    return { show: true, variant: trouble ? "trouble" : "kept", slash: trouble, dot, label, title };
  }
  if (phase === null) return NONE;
  const with_ = (base: string) => (kept ? `${base} · ${kept}` : base);
  if (phase === "unconfigured") {
    return { show: true, variant: "unpaired", slash: false, dot, label: with_("Not paired"), title: with_("Not paired — tap to pair this device") };
  }
  if (trouble) {
    const base = "Sync needs attention";
    return { show: true, variant: "trouble", slash: true, dot, label: with_(base), title: with_(status.error ?? base) };
  }
  if (!status.configured) {
    return { show: true, variant: "off", slash: true, dot, label: with_("Sync is off"), title: with_("Sync is off") };
  }
  return { show: true, variant: "ok", slash: false, dot, label: with_("Sync"), title: with_("Sync — tap for its state") };
}
