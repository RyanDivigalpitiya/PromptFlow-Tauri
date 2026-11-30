import type { SyncConfig, SyncStatus } from "../state/sync";
import type { Platform } from "./platform";

/** The one dim line under Settings ▸ Sync ▸ Live updates (Phase 14, design-p14 §4.2.6) — what
 * live updates are doing on this device, decided purely from the switch (`config.live`) and the
 * loop's `SyncStatus.live`. It is never trouble: the TopBar indicator and the mobile popover do
 * not read `live` at all (D14.14), so nothing a wait does can turn anything red.
 *
 * "About 20 seconds" is the fallback the poll gives — its 15 s, the other device's 2 s debounce
 * and the trip (the figure gate 3 used). "Within a second or two" is from the other device's
 * push, which lands 2 s after its typing pauses (D14.12). The foreground rule differs per
 * platform (D14.11): the Mac waits while some PromptFlow window is VISIBLE on screen, the iPad
 * and iPhone while the app is open.
 *
 * Null — no line — while sync is off (the switch is disabled then, and "Sync is off" says the
 * rest), while the loop has not judged a cycle yet, and whenever the state is unknown. */
export function liveLine(
  config: Pick<SyncConfig, "enabled" | "live">,
  status: Pick<SyncStatus, "live">,
  platform: Platform,
): string | null {
  if (!config.enabled) return null;
  if (config.live === false) return "Off — edits from your other devices arrive within about 20 seconds.";
  switch (status.live) {
    case "on":
      return platform === "mobile"
        ? "On — edits from your other devices appear within a second or two while PromptFlow is open."
        : "On — edits from your other devices appear within a second or two while a PromptFlow window is visible.";
    case "unavailable":
      return "This hub doesn't offer live updates yet — edits from your other devices arrive within about 20 seconds.";
    case "paused":
      return "Live updates paused — retrying. Edits still arrive within about 20 seconds.";
    default:
      return null;
  }
}
