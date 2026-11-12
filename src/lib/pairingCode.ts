/** A pairing code (Phase 8.2) is the hub's URL, its bearer and the Cloudflare Access pair
 * in one pasteable string — `pfpair1-` + base32 (`src-tauri/src/pairing.rs`). It belongs in
 * exactly one place: the iPad's pairing field. Pasted into a row, a note or a template it
 * would become outline data — synced to every device, kept in the hub's append-only log and
 * its nightly backups — and getting it back out would take database surgery and a bearer
 * rotation (attack-security M2). So the app refuses such a paste everywhere else. */

/** The longest text a paste may hand to the backend — a real code is about 485 characters,
 * and arbitrary clipboard content has no business crossing the IPC (attack-security m12). */
export const MAX_PAIRING_PASTE = 8 * 1024;

/** The characters a paste can carry that are no part of the code: zero-width ones. */
const ZERO_WIDTH = /[​-‍⁠﻿]/g;

/** Whether `text` HOLDS a pairing code anywhere — the `pfpair<version>-` prefix and a long
 * base32 run, whitespace, line breaks, zero-width characters and case notwithstanding (the
 * decoder's own leniency). Not only a code on its own: "here it is: pfpair1-…" carries the
 * bearer just the same. Prose that merely mentions the prefix passes. */
export function looksLikePairingCode(text: string): boolean {
  const t = text.replace(ZERO_WIDTH, "").replace(/\s+/g, "");
  return /pfpair\d{1,4}-[a-z2-7]{40,}/i.test(t);
}

/** What the app says instead of pasting one. */
export const PAIRING_CODE_REFUSED =
  "That's a pairing code — it holds the hub's credentials. Paste it on the iPad's pairing screen.";
