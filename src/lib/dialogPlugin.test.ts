import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";

/** R3: mobile's capability grants no `dialog:*` (`capabilities/mobile.json`, pinned by
 * `platform::tests::the_capabilities_split_by_platform`), because nothing on mobile reaches
 * the dialog plugin. This is the proof, kept: the plugin is imported by two files, and each
 * reaches it only behind a cap that is false on mobile — and nothing calls the window
 * functions its init script replaces with IPC (`window.alert` / `window.confirm` /
 * `window.prompt`), which mobile would now refuse. */
const SRC = join(__dirname, "..");

function sources(): { rel: string; text: string }[] {
  const out: { rel: string; text: string }[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name)) {
        out.push({ rel: relative(SRC, p).split(sep).join("/"), text: readFileSync(p, "utf8") });
      }
    }
  };
  walk(SRC);
  return out;
}

const read = (rel: string) => readFileSync(join(SRC, rel), "utf8");
const count = (text: string, needle: string) => text.split(needle).length - 1;

describe("the dialog plugin is the desktop's alone (R3)", () => {
  it("is imported by lib/confirm.ts and components/SettingsPanel.tsx only", () => {
    const importers = sources()
      .filter((f) => f.text.includes("@tauri-apps/plugin-dialog"))
      .map((f) => f.rel)
      .sort();
    expect(importers).toEqual(["components/SettingsPanel.tsx", "lib/confirm.ts"]);
  });

  it("confirm.ts asks it only where caps.nativeConfirm (false on mobile)", () => {
    const text = read("lib/confirm.ts");
    expect(text).toContain("if (caps.nativeConfirm) return confirm(message);");
    // The import and that one call, nothing else.
    expect(count(text, "confirm(message)")).toBe(1);
    expect(read("lib/platform.ts")).toContain("nativeConfirm: !mobile,");
  });

  it("Settings opens its file dialogs only from Settings ▸ Data, which caps.dataSection (false on mobile) gates", () => {
    const text = read("components/SettingsPanel.tsx");
    expect(count(text, "openDialog(")).toBe(1);
    expect(count(text, "saveDialog(")).toBe(1);
    const fnOf = (name: string) => {
      const at = text.indexOf(`const ${name} = async () => {`);
      expect(at).toBeGreaterThan(-1);
      return text.slice(at, text.indexOf("\n  };\n", at));
    };
    expect(fnOf("doExport")).toContain("saveDialog(");
    expect(fnOf("doImport")).toContain("openDialog(");
    // Every call of the two is inside the `{caps.dataSection && ( … )}` block.
    const gate = text.indexOf("{caps.dataSection && (");
    expect(gate).toBeGreaterThan(-1);
    const indent = text.slice(text.lastIndexOf("\n", gate) + 1, gate);
    const end = text.indexOf(`\n${indent})}`, gate);
    expect(end).toBeGreaterThan(gate);
    for (const call of ["doExport()", "doImport()"]) {
      let at = text.indexOf(call);
      expect(at).toBeGreaterThan(-1);
      while (at !== -1) {
        expect(at > gate && at < end).toBe(true);
        at = text.indexOf(call, at + 1);
      }
    }
    expect(read("lib/platform.ts")).toContain("dataSection: !mobile,");
  });

  it("nothing calls the window functions the plugin's init script turns into IPC", () => {
    const hits = sources().flatMap((f) =>
      f.text
        .split("\n")
        .map((line, i) => (/\bwindow\.(alert|confirm|prompt)\s*\(/.test(line) ? `${f.rel}:${i + 1}` : null))
        .filter((x): x is string => x !== null),
    );
    expect(hits).toEqual([]);
  });
});
