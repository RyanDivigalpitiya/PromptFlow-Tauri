import type { Conflict } from "../state/sync";

/** Words for one entry of the conflicts list (Settings ▸ Sync). Pure, so `conflicts.test.ts`
 * pins them. Which device the text was LOST on decides the lead: "Your edit" is this
 * device's own text that a newer one replaced (or whose row was deleted elsewhere);
 * "Another device's edit" is text this device's newer edit is overwriting at the hub —
 * kept here because when the older edit reached the hub first, this is the only device
 * that ever sees it again. */
export function causeLabel(c: Pick<Conflict, "record" | "cause">): string {
  const t = c.record === "template";
  switch (c.cause) {
    case "replaced":
      return t
        ? "Your template edit — replaced by a newer one from another device"
        : "Your edit — replaced by a newer one from another device";
    case "deleted":
      return t
        ? "Your template edit — the template was deleted on another device"
        : "Your edit — the row was deleted on another device";
    case "overwritten":
      return t
        ? "Another device's template edit — replaced by yours"
        : "Another device's edit — replaced by yours";
  }
}

/** What Copy puts on the clipboard: a node's text, then its note after a blank line when
 * it has one; a template's body (what you would paste back into the editor). */
export function copyText(c: Pick<Conflict, "record" | "lostText" | "lostNote">): string {
  if (c.record === "template") return c.lostNote;
  return c.lostNote.length > 0 ? `${c.lostText}\n\n${c.lostNote}` : c.lostText;
}

/** The first `max` characters (code points, so an emoji is never cut in half), with an
 * ellipsis when there was more. */
export function preview(s: string, max = 280): string {
  const chars = [...s];
  return chars.length > max ? `${chars.slice(0, max).join("")}…` : s;
}
