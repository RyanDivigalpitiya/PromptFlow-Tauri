/**
 * The notices Settings ▸ Data shows after an export or an import. Pure, so the wording's
 * branches (plurals, templates already here, entries skipped) are pinned by a test.
 */

/** `commands::ExportOut`. */
export interface ExportOut {
  nodes: number;
  templates: number;
}

/** `templates::TemplateImport`: what became of the file's prompt templates. An import
 * never deletes one, so there is no count for that. */
export interface TemplateImport {
  /** Written: new here, or a stored template the file's name and body replaced. */
  imported: number;
  /** Already exactly what is stored: nothing written. */
  unchanged: number;
  /** Unreadable, an unsafe id, a name or body a save would refuse, or a repeated id. */
  skipped: number;
}

/** `commands::ImportOut`. */
export interface ImportOut {
  imported: number;
  collapsed: string[];
  templates: TemplateImport;
}

const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;

export function exportNotice(out: ExportOut): string {
  return out.templates > 0
    ? `Exported ${count(out.nodes, "node")} and ${count(out.templates, "template")}.`
    : `Exported ${count(out.nodes, "node")}.`;
}

export function importNotice(out: ImportOut): string {
  const { imported, unchanged, skipped } = out.templates;
  let text = `Imported ${count(out.imported, "node")}`;
  if (imported > 0) {
    text += ` and ${count(imported, "template")}`;
    if (unchanged > 0) text += ` (${unchanged} more already up to date)`;
    text += ".";
  } else if (unchanged > 0) {
    text += `; ${unchanged === 1 ? "its template was" : `all ${unchanged} of its templates were`} already up to date.`;
  } else {
    text += ".";
  }
  if (skipped > 0) {
    text += ` Skipped ${skipped} unreadable or invalid template${skipped === 1 ? "" : "s"}.`;
  }
  return text;
}
