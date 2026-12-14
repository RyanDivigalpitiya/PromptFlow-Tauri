// @vitest-environment happy-dom
// The SPARC Design System's Toggle as PromptFlow adopted it (the Project Tracker plan's step 5.7; Toggle.tsx,
// Toggle.css): the provenance header sds.py's scan reads, the markup and its behaviour (a switch to assistive
// tech, the caller owning `checked`, `disabled` holding it still, the Tab stop the host asks for), the four
// tokens at the Design System's Dark theme values, and Toggle.css's geometry and motion — the ON offset the
// track's width less the thumb and the inset, every offset a literal translate, Tailwind's curve. qa section
// 31 (T1, O1–O6) reads it as WebKit draws it.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Toggle, type ToggleProps } from "./Toggle";

const read = (rel: string) => readFileSync(join(__dirname, rel), "utf8");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const render = (props: ToggleProps) => act(() => root.render(createElement(Toggle, props)));
const button = () => host.querySelector("button") as HTMLButtonElement;

describe("the provenance header", () => {
  it("opens Toggle.tsx with the machine line and the copied-from line, and Toggle.css with neither", () => {
    const lines = read("Toggle.tsx").split("\n");
    expect(lines[0]).toBe("// @sparc-design-system component=toggles/toggle sha=3d02d33 role=adopted");
    expect(lines[1]).toBe("// Copied from SPARC_DESIGN_SYSTEM — tune it there and re-adopt; a change made here goes back with /promote-ui-component.");
    // Only a file the component lists carries a header; the CSS exists only here.
    expect(read("Toggle.css")).not.toContain("@sparc-design-system");
  });
});

describe("the markup", () => {
  it("is a switch to assistive tech, its track hidden, the state in aria-checked and data-switch-track", () => {
    render({ checked: false, onChange: () => {}, ariaLabel: "Show current marker" });
    const b = button();
    expect(b.getAttribute("type")).toBe("button");
    expect(b.getAttribute("role")).toBe("switch");
    expect(b.getAttribute("aria-checked")).toBe("false");
    expect(b.getAttribute("aria-label")).toBe("Show current marker");
    expect(b.className).toBe("sds-toggle");
    const track = b.firstElementChild as HTMLElement;
    expect(track.getAttribute("aria-hidden")).toBe("true");
    expect(track.dataset.switchTrack).toBe("off");
    expect(track.className).toBe("sds-switch-track");
    expect(track.children.length).toBe(1);
    expect((track.firstElementChild as HTMLElement).className).toBe("sds-switch-thumb");
    expect(track.firstElementChild?.hasAttribute("data-switch-thumb")).toBe(true);
    // The plain track prints nothing.
    expect(track.textContent).toBe("");
    render({ checked: true, onChange: () => {}, ariaLabel: "Show current marker" });
    expect(button().getAttribute("aria-checked")).toBe("true");
    expect((button().firstElementChild as HTMLElement).dataset.switchTrack).toBe("on");
  });

  it("passes title, testId and the host's tabIndex to the button, and leaves the button's own Tab stop when none is given", () => {
    render({ checked: false, onChange: () => {}, ariaLabel: "A", title: "T", testId: "sw", tabIndex: -1 });
    expect(button().getAttribute("title")).toBe("T");
    expect(button().dataset.testid).toBe("sw");
    expect(button().tabIndex).toBe(-1);
    render({ checked: false, onChange: () => {}, ariaLabel: "A" });
    expect(button().hasAttribute("tabindex")).toBe(false);
  });
});

describe("the behaviour", () => {
  it("asks the caller for the other state on a click and changes nothing itself (props-driven)", () => {
    const onChange = vi.fn();
    render({ checked: false, onChange, ariaLabel: "A" });
    act(() => button().click());
    expect(onChange).toHaveBeenCalledWith(true);
    expect(button().getAttribute("aria-checked")).toBe("false");
    render({ checked: true, onChange, ariaLabel: "A" });
    act(() => button().click());
    expect(onChange).toHaveBeenLastCalledWith(false);
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it("holds still while disabled", () => {
    const onChange = vi.fn();
    render({ checked: true, onChange, ariaLabel: "A", disabled: true });
    expect(button().disabled).toBe(true);
    act(() => button().click());
    expect(onChange).not.toHaveBeenCalled();
  });
});

describe("the four tokens", () => {
  it("are the Design System's Dark theme values at 3d02d33, as space-separated channels", () => {
    const css = read("../sparc-tokens.css");
    const val = (name: string) => css.match(new RegExp(`--color-${name}:\\s*([^;]+);`))?.[1].trim();
    expect(val("toggle-track-off")).toBe("42 42 42"); // #2A2A2A
    expect(val("toggle-track-on")).toBe("58 58 58"); // #3A3A3A
    expect(val("toggle-thumb-off")).toBe("90 90 90"); // #5A5A5A
    expect(val("toggle-thumb-on")).toBe("232 232 232"); // #E8E8E8
  });
});

describe("Toggle.css", () => {
  const css = read("Toggle.css").replace(/\/\*[\s\S]*?\*\//g, "");
  const rule = (sel: string) => {
    const at = css.indexOf(`${sel} {`);
    expect(at, sel).toBeGreaterThanOrEqual(0);
    return css.slice(at, css.indexOf("}", at));
  };
  const em = (block: string, prop: string) => {
    const m = block.match(new RegExp(`(?:^|[\\s;{])${prop}:\\s*([\\d.]+)em`));
    return m ? Number(m[1]) : NaN;
  };
  const translateX = (block: string) => Number(block.match(/transform:\s*translate\(([\d.]+)em,\s*-50%\)/)?.[1]);

  it("draws a 2.25 × 1.25 em track, a 1 em thumb inset 0.125 em, and the ON offset = track − thumb − inset", () => {
    const track = rule(".sds-switch-track");
    const thumb = rule(".sds-switch-thumb");
    const on = rule('.sds-switch-track[data-switch-track="on"] > .sds-switch-thumb');
    expect(em(track, "width")).toBe(2.25);
    expect(em(track, "height")).toBe(1.25);
    expect(em(thumb, "width")).toBe(1);
    expect(em(thumb, "height")).toBe(1);
    expect(translateX(thumb)).toBe(0.125);
    expect(translateX(on)).toBe(em(track, "width") - em(thumb, "width") - translateX(thumb));
    expect(thumb).toMatch(/left:\s*0;/);
  });

  it("writes every transform as a literal, never from a custom property", () => {
    for (const m of css.matchAll(/transform:([^;]+);/g)) expect(m[1]).not.toContain("var(");
  });

  it("reads only the four toggle tokens, and runs 200 ms of Tailwind's ease-in-out on the track and the thumb", () => {
    const tokens = [...css.matchAll(/var\(--color-([a-z-]+)\)/g)].map((m) => m[1]);
    expect([...new Set(tokens)].sort()).toEqual(["toggle-thumb-off", "toggle-thumb-on", "toggle-track-off", "toggle-track-on"]);
    const curve = "200ms cubic-bezier(0.4, 0, 0.2, 1)";
    expect(rule(".sds-switch-track")).toContain(`transition: background-color ${curve};`);
    expect(rule(".sds-switch-thumb").replace(/\s+/g, " ")).toContain(`transition: transform ${curve}, background-color ${curve};`);
  });
});
