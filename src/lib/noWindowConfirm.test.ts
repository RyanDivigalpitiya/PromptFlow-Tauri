import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/** `window.confirm` is an ASYNC function in this app (the dialog plugin replaces it), so
 * a synchronous read never waits for the answer — see lib/confirm.ts. */
describe("confirmations wait for the answer", () => {
  it("no source file calls window.confirm", () => {
    const hits: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const p = join(dir, name);
        if (statSync(p).isDirectory()) walk(p);
        else if (/\.(ts|tsx)$/.test(name) && !name.endsWith(".test.ts")) {
          readFileSync(p, "utf8")
            .split("\n")
            .forEach((line, i) => {
              if (/\bwindow\.confirm\s*\(/.test(line)) hits.push(`${p}:${i + 1}`);
            });
        }
      }
    };
    walk(join(__dirname, ".."));
    expect(hits).toEqual([]);
  });
});
