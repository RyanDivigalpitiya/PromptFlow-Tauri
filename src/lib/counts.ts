/** Counts as the reader's locale writes them — "11,040" in English, "11.040" in German,
 * "11 040" in French — wherever the sync screens and Settings state one. A bare number
 * ("11040 nodes", the first pairing ask) is harder to read at a glance than it needs to be,
 * and these are exactly the numbers a person weighs before replacing an outline. `locale`
 * is for the tests; the app uses the webview's own. */
export function count(n: number, locale?: string): string {
  return n.toLocaleString(locale);
}

/** "1 node", "11,040 nodes". */
export function plural(n: number, one: string, many = `${one}s`, locale?: string): string {
  return `${count(n, locale)} ${n === 1 ? one : many}`;
}
