/** A pairing code (Phase 8.2) is the hub's URL, its bearer and the Cloudflare Access pair
 * in one pasteable string — `pfpair1-` + base32 (`src-tauri/src/pairing.rs`). It belongs in
 * exactly one place: an iPad's or an iPhone's pairing field. Pasted into a row, a note or a
 * template it would become outline data — synced to every device, kept in the hub's append-only
 * log and its nightly backups — and getting it back out would take database surgery and a bearer
 * rotation (attack-security M2). So the app refuses such a paste everywhere else. */

/** The longest text a paste may hand to the backend — a real code is about 485 characters,
 * and arbitrary clipboard content has no business crossing the IPC (attack-security m12). */
export const MAX_PAIRING_PASTE = 8 * 1024;

/** The characters a paste can carry that are no part of the code: zero-width ones. */
const ZERO_WIDTH = /[​-‍⁠﻿]/g;

/** The fewest base32 characters a v1 code can carry after its prefix. The smallest payload
 * the decoder accepts is `{"u":"http://","h":"x","b":"y"}` — 31 bytes, every field at its
 * least — and with its 5-byte check that is 36 bytes, 58 characters. `pairing.rs` pins the
 * number (`the_shortest_code_the_decoder_accepts_*`), so the two cannot drift apart. */
export const MIN_V1_BODY = 58;

/** What every v1 body opens with: `pmr`, the base32 of `{"` — the decoder takes nothing but a
 * JSON object written with no space before its first key. */
export const V1_OPENING = "pmr";

/** A NEWER version's body is not known here, so its length alone has to say it is a code:
 * every format carries the hub's URL, its id and the bearer, and a real v1 code with a real
 * hub's id (a UUID) is already past 100 characters. */
export const NEWER_MIN_BODY = 120;

/** `pfpair<version>-` and the base32 run after it, read from where a prefix starts. */
const AT_PREFIX = /pfpair(\d{1,4})-([a-z2-7]*)/y;

/** Whether `text` HOLDS a pairing code anywhere, whitespace, line breaks, zero-width
 * characters and case notwithstanding (the decoder's own leniency, which is also why the run
 * after the prefix can only be read with every space taken out). Not only a code on its
 * own: "here it is: pfpair1-…" carries the bearer just the same — and so does a damaged or
 * cut-short copy, which is why this asks for a code's SHAPE, not a valid check.
 *
 * Prose that mentions the prefix passes, however long it runs on: after `pfpair1-` a code
 * opens with `pmr` and runs at least 58 characters, so a sentence would have to go on for a
 * dozen words with no comma, full stop or digit, from a word that begins "pmr". (A bare
 * 40-character run, the first rule, refused "Use pfpair1-codes from Settings on the Mac to
 * pair the iPad with this hub".) */
export function looksLikePairingCode(text: string): boolean {
  const t = text.replace(ZERO_WIDTH, "").replace(/\s+/g, "").toLowerCase();
  for (let i = t.indexOf("pfpair"); i >= 0; i = t.indexOf("pfpair", i + 1)) {
    AT_PREFIX.lastIndex = i;
    const m = AT_PREFIX.exec(t);
    if (!m) continue;
    const version = Number(m[1]);
    const body = m[2];
    if (version === 1 && body.length >= MIN_V1_BODY && body.startsWith(V1_OPENING)) return true;
    if (version > 1 && body.length >= NEWER_MIN_BODY) return true;
  }
  return false;
}

/** What the app says instead of pasting one — on the Mac, which issues codes and never takes one:
 * the code belongs on the device being paired (Phase 13, D13.12: the iPhone joins as the iPad does). */
export const PAIRING_CODE_REFUSED =
  "That's a pairing code — it holds the hub's credentials. Paste it on your iPad's or iPhone's pairing screen.";

/** …and on the device itself (`caps.pairingFirstRun`: an iPad or an iPhone, whose own rows are where
 * this guard fired), where "your iPad's or iPhone's pairing screen" would point back at the device in
 * the user's hand: the place it does belong there (Phase 13, D13.12, parity m5). */
export const PAIRING_CODE_REFUSED_MOBILE =
  "That's a pairing code — it holds the hub's credentials. Paste it into Settings ▸ Sync's pairing field, not a row.";
