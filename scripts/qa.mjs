/* Headless visual QA in the REAL engine (Playwright's WebKit — the same rendering
 * engine as the app's WKWebView), against the REAL app: it loads the Vite dev server
 * and boots `src/main.tsx` with a stubbed Tauri IPC, so every component, stylesheet and
 * layout constant under test is the shipping one. No window is driven, nothing touches
 * the user's session, and :hover/:focus states are reachable — which CGEvent hovers are
 * not unless the dev window happens to be frontmost.
 *
 * NOT a substitute for the app for: anything Rust-side (menus, the store, deltas),
 * WebKit-in-Cocoa behaviour (macOS text substitution — see CLAUDE.md), or ProMotion
 * compositing rates. It IS the fastest way to settle a CSS/layout/animation question.
 *
 * Usage:  scripts/dev.sh &                # or any server on :1420
 *         node scripts/qa.mjs [outDir]
 * Playwright is resolved from the npx cache (`npx playwright install webkit` once);
 * it is deliberately NOT a project dependency.
 */
import { createRequire } from "node:module";
import { existsSync, mkdirSync } from "node:fs";
import { readFileSync, writeFileSync } from "node:fs";
import { execSync } from "node:child_process";
import { inflateSync } from "node:zlib";

/** Playwright is deliberately NOT a project dependency, so it is resolved from wherever
 * it happens to live. The npx cache can hold SEVERAL copies of different versions, each
 * pinned to a browser build that may or may not have been downloaded — so take the first
 * candidate whose WebKit is actually ON DISK, not merely the first that imports. Picking
 * blind (`find … | head -1`) made this script die with "Executable doesn't exist" or not,
 * depending on `find`'s directory order, on a machine where both copies were present. */
const require = createRequire(import.meta.url);
const candidates = [];
const consider = (spec) => {
  try {
    candidates.push(require(spec));
  } catch {
    // not installed there
  }
};
consider("playwright");
try {
  consider(`${execSync("npm root -g").toString().trim()}/playwright`);
} catch {
  // no global npm root
}
try {
  const found = execSync("find ~/.npm/_npx -maxdepth 3 -type d -name playwright")
    .toString()
    .trim();
  for (const p of found ? found.split("\n") : []) consider(p);
} catch {
  // no npx cache
}
const usable = candidates.find((pw) => {
  try {
    return existsSync(pw.webkit.executablePath());
  } catch {
    return false;
  }
});
if (!usable) {
  console.error(
    candidates.length
      ? "playwright found but its WebKit is not downloaded — run `npx playwright install webkit`"
      : "playwright not found — run `npx playwright install webkit`",
  );
  process.exit(1);
}
const { webkit } = usable;

const OUT = process.argv[2] ?? "/tmp/pf-qa";
const URL_ = process.env.PF_QA_URL ?? "http://localhost:1420";
mkdirSync(OUT, { recursive: true });

// ---- The fixture tree the stubbed `snapshot` command returns -----------------
// One of every kind, plus the two rows this harness exists for: a divider (its actions
// open between the handle and the rule) and a prompt (its cluster splits down the
// panel's trailing edge).
const T = 1700000000;
const node = (id, parent, position, text, kind, extra = {}) => ({
  id,
  parent,
  position,
  text,
  note: "",
  kind,
  isCompleted: false,
  isHighlighted: false,
  // Every record the Rust store sends carries a stage (NodeRec serializes it always), so
  // the fixture does too — a missing key would test a shape the app never receives.
  stage: "planning",
  prefersExecuting: false,
  // Likewise the focus pane's place (null unless pinned) and the structure clock.
  focusPosition: null,
  isCollapsed: false,
  boldRanges: [],
  italicRanges: [],
  underlineRanges: [],
  createdAt: T,
  updatedAt: T,
  structureUpdatedAt: T,
  completedAt: null,
  ...extra,
});

/** The focus pane's order is node data: number the pinned fixtures in array order, as
 * the store's positions would (a gapped key, 1024 apart). */
const placePinned = (nodes) => {
  let k = 0;
  for (const n of nodes) if (n.isHighlighted && n.focusPosition == null) n.focusPosition = ++k * 1024;
  return nodes;
};

const NODES = [
  node("n1", null, 0, "Welcome to PromptFlow", "bulletPoint"),
  node("n1a", "n1", 0, "Press the + at the bottom to add a node", "bulletPoint"),
  node("n1b", "n1", 1024, "A checkbox child", "checkbox"),
  node("n1c", "n1", 2048, "", "line"),
  node("n1d", "n1", 3072, "After the nested divider", "bulletPoint"),
  node("n2", null, 1024, "", "line"),
  node("n3", null, 2048, "Prompt drafts", "bulletPoint"),
  node("n3a", "n3", 0, "You are a helpful coding agent. Refactor the function below…", "promptDraft"),
  node("n3b", "n3", 1024, "A prompt with children", "promptDraft"),
  node("n3b1", "n3b", 0, "child of the prompt", "bulletPoint"),
  node("n4", null, 3072, "Tail node", "bulletPoint"),
];

const SNAPSHOT = { rev: 1, nodes: NODES, canUndo: false, canRedo: false };

/** Runs BEFORE any app code: stands up just enough of `window.__TAURI_INTERNALS__` for
 * @tauri-apps/api (invoke + the event plugin's callback registry + window metadata).
 * Mutating commands are answered with an empty MutationOut and logged, never applied —
 * this harness renders states, it does not exercise the store (that is `cargo test`).
 *
 * ONE exception: `toggle_completed` flips the flag on the local snapshot copy and
 * broadcasts a real `store://delta`, synchronously inside the invoke exactly as the Rust
 * command does. The completion glyph is an ANIMATION between two store states, so there
 * is nothing to look at unless the second state actually arrives — and going through the
 * delta path means the mirror, the row's re-render and `markCompleting` all run for real
 * rather than being simulated. Still no store semantics: no spawn-a-sibling, no undo.
 *
 * `window.__PF_QA_DELTA` is the same escape hatch opened up for a harness to drive: a
 * test hands it delta ops and they land on the tree and broadcast. Nothing in the app
 * calls it, so no section pays for it that doesn't ask. */
function tauriStub(snapshot) {
  const calls = [];
  window.__PF_QA_CALLS = calls;
  const cbs = new Map();
  let next = 1;
  // Mutable copy — the fixture the page was handed is the initial state, not the truth.
  const nodes = new Map(snapshot.nodes.map((n) => [n.id, { ...n }]));
  let rev = snapshot.rev;
  /** event name -> transformCallback ids, so a delta can reach `api.ts`'s listener. */
  const subs = new Map();
  const emit = (event, payload) => {
    for (const id of subs.get(event) ?? []) window[`_${id}`]?.({ event, id, payload });
  };
  // A page is the window `snapshot.label` (default "main"). The focus pane's broadcast is
  // relayed to every page of the same browser CONTEXT — the two-window section's pages —
  // and to the sender itself, as Tauri's `emit` reaches every webview. Other sections each
  // run in their own context, so nothing reaches them.
  const label = snapshot.label ?? "main";
  const relay = typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel("pf-qa-events");
  if (relay) relay.onmessage = (m) => emit(m.data.event, m.data.payload);
  window.__TAURI_INTERNALS__ = {
    metadata: {
      currentWindow: { label },
      currentWebview: { windowLabel: label, label },
    },
    transformCallback(cb, once) {
      const id = next++;
      cbs.set(id, { cb, once });
      window[`_${id}`] = (payload) => {
        const e = cbs.get(id);
        if (!e) return;
        if (e.once) cbs.delete(id);
        e.cb(payload);
      };
      return id;
    },
    unregisterCallback(id) {
      cbs.delete(id);
    },
    convertFileSrc: (p) => p,
    async invoke(cmd, args) {
      calls.push({ cmd, args });
      // A page that sets `__PF_QA_ASYNC_IPC` gets every answer in a LATER task, as the real
      // IPC to Rust always arrives — not in the microtasks of the event that asked, which
      // would still run inside that event's dispatch (the in-app menus' Copy check needs it).
      if (window.__PF_QA_ASYNC_IPC) await new Promise((r) => setTimeout(r, 0));
      if (cmd === "snapshot")
        return { ...snapshot, rev, nodes: [...nodes.values()] };
      if (cmd === "get_settings") return { autoArchive: false };
      if (cmd === "log_msg") return null;
      if (cmd === "plugin:event|listen") {
        if (!subs.has(args.event)) subs.set(args.event, new Set());
        subs.get(args.event).add(args.handler);
        return args.handler;
      }
      if (cmd === "plugin:event|unlisten") {
        subs.get(args.event)?.delete(args.eventId);
        return null;
      }
      if (cmd === "plugin:event|emit" && args.event === "focus-pane-sync") {
        emit(args.event, args.payload);
        relay?.postMessage({ event: args.event, payload: args.payload });
        return null;
      }
      if (cmd.startsWith("plugin:event|")) return 0;
      if (cmd === "toggle_completed") {
        const n = nodes.get(args.node ?? args.nodeId ?? args.id);
        if (n) {
          n.isCompleted = !n.isCompleted;
          if (n.isCompleted) {
            n.isHighlighted = false;
            n.focusPosition = null; // completing un-pins, place and all (as the store does)
          }
          n.completedAt = n.isCompleted ? Date.now() : null;
          emit("store://delta", {
            rev: ++rev,
            origin: "main",
            ops: [{ type: "upsert", node: { ...n } }],
            canUndo: true,
            canRedo: false,
          });
        }
      }
      // A new command whose ANSWER the caller acts on: `applyTemplate` focuses
      // `newNode`, and the catch-all's `null` would make that assertion vacuous. The
      // TEXT still only lands via __PF_QA_DELTA — this harness renders states.
      if (cmd === "apply_prompt_template") return { newNode: args.node, expand: [], moved: false };
      // The settings sheet loads sync config on open, and SyncSection reads
      // `config.deviceId` unconditionally — without these the WHOLE panel throws during
      // render and nothing in it is testable.
      // A section that drives the Sync panel sets `__PF_QA_SYNC_CONFIG` (and announces it
      // with a `sync://config` event, as the backend does after any configuration change).
      if (cmd === "sync_get_config")
        return (
          window.__PF_QA_SYNC_CONFIG ?? {
            url: "",
            accessClientId: "",
            enabled: false,
            hasBearer: false,
            hasAccessSecret: false,
            deviceId: "qa-device-00000000",
            mode: null,
            phase: "unconfigured",
            attention: null,
            canSeed: true,
          }
        );
      if (cmd === "sync_status")
        return (
          window.__PF_QA_SYNC_STATUS ?? {
            configured: false,
            syncing: false,
            lastSyncedAt: null,
            error: null,
            failures: 0,
            pending: 0,
            blockedDeletes: null,
            holdKills: null,
            holdThreshold: null,
            notice: null,
            attention: null,
            conflicts: (window.__PF_QA_CONFLICTS ?? []).length,
            conflictsRev: window.__PF_QA_CONFLICTS_REV ?? 0,
          }
        );
      // The conflicts list (D8): `__PF_QA_CONFLICTS` is the backend's list, newest first.
      // A dismiss is APPLIED here (unlike the store's mutations): the list re-reads on the
      // `sync://status` it answers with, as every window does, and the re-read is part of
      // what is under test. Both answer exactly as the commands do — "Dismiss all" removes
      // only ids up to its `upTo` (`DELETE … WHERE id <= ?`), so one without it removes none.
      if (cmd === "sync_conflicts") return [...(window.__PF_QA_CONFLICTS ?? [])];
      if (cmd === "sync_dismiss_conflict" || cmd === "sync_dismiss_conflicts") {
        const list = window.__PF_QA_CONFLICTS ?? [];
        const keep =
          cmd === "sync_dismiss_conflict"
            ? list.filter((c) => c.id !== args.id)
            : list.filter((c) => !(c.id <= args?.upTo));
        const gone = list.length - keep.length;
        window.__PF_QA_CONFLICTS = keep;
        window.__PF_QA_CONFLICTS_REV = (window.__PF_QA_CONFLICTS_REV ?? 0) + 1;
        emit("sync://status", {
          ...(window.__PF_QA_STATUS_NOW ?? {}),
          conflicts: keep.length,
          conflictsRev: window.__PF_QA_CONFLICTS_REV,
        });
        return cmd === "sync_dismiss_conflict" ? gone > 0 : gone;
      }
      // Seed / Join / Leave: recorded, never applied. The store's compare-and-set is
      // modelled — a window acting on a phase that moved underneath it is refused with the
      // store's own words — and `__PF_QA_SYNC_ERROR` stands in for any other refusal.
      if (cmd === "sync_configure") {
        if (window.__PF_QA_SYNC_ERROR) throw window.__PF_QA_SYNC_ERROR;
        const now = window.__PF_QA_SYNC_CONFIG?.phase ?? "unconfigured";
        if (args.expected !== now) throw "sync was changed in another window — look again";
        return {
          backup: args.action === "join" ? "/qa/Archive/pre-join-2026-11-11 12-00-00.json" : null,
        };
      }
      // A window's launch asks for the phase alone (no keychain behind it). A section can make
      // it slow (`__PF_QA_PHASE_DELAY` ms) to catch anything painted before it is known.
      if (cmd === "sync_phase") {
        if (window.__PF_QA_PHASE_DELAY) await new Promise((r) => setTimeout(r, window.__PF_QA_PHASE_DELAY));
        return window.__PF_QA_SYNC_CONFIG?.phase ?? "unconfigured";
      }
      // Pairing (Phase 8.2): recorded (the code included — the stub is the backend), never
      // applied. `__PF_QA_PAIR_ERROR` is a refusal, `__PF_QA_PAIR_RESULT` the answer.
      if (cmd === "sync_pair") {
        if (window.__PF_QA_PAIR_DELAY) await new Promise((r) => setTimeout(r, window.__PF_QA_PAIR_DELAY));
        if (window.__PF_QA_PAIR_ERROR) throw window.__PF_QA_PAIR_ERROR;
        return window.__PF_QA_PAIR_RESULT ?? { outcome: "paired", hubNodes: 63, hubTemplates: 3, backup: null };
      }
      // The join fold (D8.15): the store's decision (`store::join_fold_answer`, pinned by
      // `the_join_fold_reaches_every_window_once_whatever_it_missed`), modelled here so the
      // window's half can be driven. `__PF_QA_JOIN_FOLD` is the durable mark,
      // `__PF_QA_JOIN_FOLD_REV` this session's bootstrap rev.
      if (cmd === "take_join_fold") {
        const { firstRev, rev: at, foldedRev } = args.ask;
        const r = window.__PF_QA_JOIN_FOLD_REV ?? null;
        const pending = !!window.__PF_QA_JOIN_FOLD;
        let answer = { action: "nothing" };
        let spent = false;
        if (r != null && at < r) answer = { action: "resync", rev: r };
        else if (r != null && foldedRev != null && foldedRev >= r) spent = true;
        else if (r != null && (firstRev < r || pending)) [answer, spent] = [{ action: "fold", rev: r }, true];
        else if (r == null && pending) [answer, spent] = [{ action: "fold", rev: 0 }, true];
        if (spent) window.__PF_QA_JOIN_FOLD = false;
        return answer;
      }
      // The Mac's Copy pairing code: the answer never carries the code (it went onto the
      // pasteboard from Rust).
      if (cmd === "sync_copy_pairing_code") {
        if (window.__PF_QA_COPY_ERROR) throw window.__PF_QA_COPY_ERROR;
        return { clearsInSecs: 120, hubNodes: 63, ...(window.__PF_QA_COPY_EXTRA ?? {}) };
      }
      if (cmd === "sync_join_preview") {
        if (window.__PF_QA_SYNC_ERROR) throw window.__PF_QA_SYNC_ERROR;
        return { hubNodes: 1203, hubTemplates: 3, localNodes: 630, localTemplates: 2 };
      }
      if (cmd === "archive_dir_path") return "/qa/Library/Application Support/PromptFlow/Archive";
      // The templates table, as `templates::Template` serializes it. A section that
      // needs a particular body passes `templates` in with its fixture.
      // Every READ serves the rows at a fresh, larger clock — as if each had been edited
      // elsewhere since the last read — and records it in `__PF_QA_TPL_CLOCK`. So the
      // `base` a save carries pins WHICH read it came from: the sheet must send the clock
      // it OPENED on, and one that re-read the row before saving would send a later one.
      if (cmd === "prompt_templates") {
        const clock = (window.__PF_QA_TPL_CLOCK = (window.__PF_QA_TPL_CLOCK ?? 1000) + 1);
        return (
          snapshot.templates ?? [
            {
              id: "New-Feature-Discuss-Plan",
              name: "New Feature: Discuss & Plan",
              body: "# New Feature: Discuss & Plan\n\n- one",
            },
          ]
        ).map((t) => ({ ...t, updatedAt: clock }));
      }
      // A save answers `{status, template}` with the row as stored, which is how a NEW
      // template learns its id — so the stub mints one when none was sent, as the backend
      // does. A section that sets `__PF_QA_TPL_STORED` (the stored row's clock, moved on
      // while the sheet was open) gets the store's rule: a save whose `base` is OLDER is
      // `{status: "conflict"}` and writes nothing.
      if (cmd === "save_prompt_template") {
        const stored = window.__PF_QA_TPL_STORED;
        if (stored != null && args.base != null && args.base < stored) {
          return { status: "conflict" };
        }
        return {
          status: "saved",
          template: { id: args.id ?? "qa-new-template", name: args.name.trim(), body: args.body, updatedAt: Date.now() },
        };
      }
      if (cmd === "delete_prompt_template" || cmd === "popup_templates_menu") return null;
      // The dialog plugin's `confirm()` (lib/confirm.ts) is `plugin:dialog|message` with OK /
      // Cancel buttons, resolving to the label pressed. Every question is recorded; the
      // answer is Cancel unless a step arms `__PF_QA_ACCEPT_NEXT` for the next one.
      if (cmd === "plugin:dialog|message") {
        (window.__PF_QA_DIALOGS ??= []).push(args.message);
        // …and which buttons it asked for: `confirm()` sends "OkCancel" (Q2.2, T10).
        (window.__PF_QA_DIALOG_BUTTONS ??= []).push(args.buttons ?? null);
        const ok = window.__PF_QA_ACCEPT_NEXT === true;
        window.__PF_QA_ACCEPT_NEXT = false;
        return ok ? "Ok" : "Cancel";
      }
      if (cmd === "plugin:dialog|open") return window.__PF_QA_OPEN_PATH ?? null;
      if (cmd === "completed_units_info") return { units: 1, nodes: 3 };
      if (cmd === "clear_completed") return { archived: 3, path: "/tmp/qa-archive.json" };
      if (cmd === "import_from_file") return { imported: 0, collapsed: [], templates: { imported: 0, unchanged: 0, skipped: 0 } };
      // The in-app menus' contents (mobile Phase 2): served from `src-tauri/src/menus_fixture.json`
      // — the literal `menus_match_the_qa_fixture` pins to the store's own `menus::row_menu` /
      // `templates_menu` — as `window.__PF_QA_MENUS` (shellPage hands it in). The case is the
      // node's kind, whether it has children in THIS tree, and the page's templates
      // (`snapshot.templates`, else the default list above). No case is an error, never an
      // empty menu: a fixture gap must not read as a menu that shows nothing.
      if (cmd === "row_menu_spec" || cmd === "templates_menu_spec") {
        const fx = window.__PF_QA_MENUS;
        if (!fx) throw "qa: this page has no menus fixture";
        if (window.__PF_QA_MENU_DELAY) await new Promise((r) => setTimeout(r, window.__PF_QA_MENU_DELAY));
        const ids = JSON.stringify((snapshot.templates ?? [{ id: "New-Feature-Discuss-Plan" }]).map((t) => t.id));
        const same = (c) => JSON.stringify(c.templates.map((t) => t.id)) === ids;
        if (cmd === "templates_menu_spec") {
          const c = fx.templatesMenu.find(same);
          if (!c) throw `qa: no templates-menu fixture case for ${ids}`;
          return c.entries;
        }
        const n = nodes.get(args.node);
        if (!n) throw "node not found";
        const hasChildren = [...nodes.values()].some((x) => x.parent === n.id);
        const c = fx.rowMenu.find((x) => x.kind === n.kind && x.hasChildren === hasChildren && same(x));
        if (!c) throw `qa: no row-menu fixture case for ${n.kind} / children ${hasChildren} / ${ids}`;
        return c.entries;
      }
      // The iPadOS window controls' footprint over the page (mobile Phase 2.4,
      // `platform::ios::window_chrome_insets`): none, unless a page arms `__PF_QA_WC`.
      if (cmd === "window_chrome_insets") return window.__PF_QA_WC ?? { left: 0, top_overlap: 0, raw: [0, 0, 0, 0] };
      // A section's own answer for a command it names (Phase 12's section 22: `merge_into_prompt`
      // answered with the folded head, as the store answers it), else the catch-all below.
      if (typeof window.__PF_QA_ANSWER === "function") {
        const a = window.__PF_QA_ANSWER(cmd, args);
        if (a !== undefined) return a;
      }
      return { newNode: null, expand: [], moved: false };
    },
  };
  // The event plugin's unlisten path reaches for this global directly, not through
  // invoke — without it every `listen()` teardown throws an unhandled rejection.
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
  /** Apply `ops` to the tree and broadcast them as a real `store://delta`. A LIVE-UPDATE
   * requirement has nothing to show unless a SECOND store state actually reaches the
   * mirror, and the commands that would produce one are recorded here, not applied — so
   * this is how a section stages an edit the harness cannot otherwise perform. `origin`
   * defaults to a PEER window, the stricter case: no echo guard drains it, and it is the
   * path a change made in another window travels. `rev` advances by exactly 1 so the
   * mirror adopts the ops instead of falling back to a full snapshot resync. */
  /** Deliver a Rust→frontend EVENT the way tauri would. The native ⋯ menu is an NSMenu
   * running AppKit's own modal loop, so Playwright can neither see nor click it — the
   * only testable half is the round trip either side of it: the invoke that opens it,
   * and what the app does with the selection it sends back. */
  window.__PF_QA_EVENT = (event, payload) => emit(event, payload);
  /** Apply `ops` to the tree and move the rev on WITHOUT broadcasting — a delta this window
   * missed (a webview suspended through it). Answers the new rev. */
  window.__PF_QA_MISS = (ops) => {
    for (const op of ops) {
      if (op.type === "upsert") nodes.set(op.node.id, { ...op.node });
      else nodes.delete(op.id);
    }
    return ++rev;
  };
  // `flags` (Phase 12's section 22): the store's history flags the delta carries, `{canUndo,
  // canRedo}` — by default what every staged delta has always carried (undo yes, redo no).
  window.__PF_QA_DELTA = (ops, origin = "w1", flags = {}) => {
    for (const op of ops) {
      if (op.type === "upsert") nodes.set(op.node.id, { ...op.node });
      else nodes.delete(op.id);
    }
    emit("store://delta", { rev: ++rev, origin, ops, canUndo: flags.canUndo ?? true, canRedo: flags.canRedo ?? false });
  };
}

const b = await webkit.launch();
const page = await b.newPage({
  viewport: { width: 1100, height: 760 },
  deviceScaleFactor: 2,
  colorScheme: "dark",
});
const errors = [];
page.on("pageerror", (e) => errors.push(String(e)));
page.on("console", (m) => {
  if (m.type() === "error") errors.push(m.text());
});
await page.addInitScript(tauriStub, SNAPSHOT);
await page.goto(URL_, { waitUntil: "domcontentloaded" });
await page.waitForSelector(".node-row", { timeout: 15000 });
// The window starts with the focus pane's placeholder open; close it so the outline
// owns the frame (⌥⇧F is the app's own toggle).
await page.evaluate(() => localStorage.setItem("pf.win.main", JSON.stringify({
  collapsed: [], hideCompleted: false, fontSize: 16, drill: null,
  focusPaneExpanded: false, focusPaneLayout: "top", focusSidebarWidth: 260,
  focusTopHeight: "auto",
})));
await page.reload({ waitUntil: "domcontentloaded" });
await page.waitForSelector(".node-row", { timeout: 15000 });
// The real window is transparent over a behind-window blur (Tauri windowEffects), which
// screenshots as white here — lay the dark wash in so the shots read like the app.
await page.addStyleTag({ content: "html,body{background:#101014 !important}" });
await page.waitForTimeout(300);

const shot = async (name, locator) => {
  const path = `${OUT}/${name}.png`;
  await (locator ?? page).screenshot({ path });
  console.log(path);
};

/** A row's DOM by its text, so the fixture can move without breaking the selectors. */
const rowOf = (text) =>
  page.locator(".node-row", { hasText: text }).first();
const dividerRows = page.locator(".node-row.kind-line");

// ---- 1. Divider: rest vs hover ---------------------------------------------
const topDivider = dividerRows.nth(1); // the root-level one
const rest = await topDivider.evaluate((el) => {
  const rule = el.querySelector(".node-divider").getBoundingClientRect();
  const content = el.querySelector(".line-content").getBoundingClientRect();
  const clip = el.querySelector(".line-actions").getBoundingClientRect();
  return { ruleLeft: rule.left, contentLeft: content.left, clipW: +clip.width.toFixed(2) };
});
await shot("divider-rest", topDivider);

await topDivider.hover();
await page.waitForTimeout(400); // past --divider-actions-dur
const hovered = await topDivider.evaluate((el) => {
  const rule = el.querySelector(".node-divider").getBoundingClientRect();
  const content = el.querySelector(".line-content").getBoundingClientRect();
  const clip = el.querySelector(".line-actions").getBoundingClientRect();
  const btns = [...el.querySelectorAll(".row-action")].map((b) => ({
    label: b.getAttribute("aria-label"),
    x: +b.getBoundingClientRect().left.toFixed(1),
    opacity: getComputedStyle(b.closest(".row-actions")).opacity,
  }));
  return {
    ruleLeft: rule.left,
    contentLeft: content.left,
    clipW: +clip.width.toFixed(2),
    btns,
  };
});
await shot("divider-hover", topDivider);

// Does the clip WIDTH interpolate, or jump? (The reveal rests on WebKit animating
// `grid-template-columns: 0fr↔1fr`; this is the regression guard for that assumption.)
// The sampler is ARMED BEFORE the pointer moves — :hover answers only to a real pointer,
// and a synthetic mouseover changes no computed style at all.
await page.mouse.move(5, 5);
await page.waitForTimeout(400);
const box = await topDivider.boundingBox();
const sampling = topDivider.evaluate(
  (el) =>
    new Promise((resolve) => {
      const clip = el.querySelector(".line-actions");
      const out = [];
      const t0 = performance.now();
      const tick = () => {
        out.push(+clip.getBoundingClientRect().width.toFixed(1));
        if (performance.now() - t0 > 320) return resolve(out);
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    }),
);
await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
const sweep = await sampling;

// ---- 1b. Divider: the cluster glyphs are INK-centred on the row --------------
// `align-items: center` centres a text glyph's LINE BOX, not its ink, and SF centres
// "+" on the math axis — below the font's ascent/descent midpoint — so the bar rendered
// low (1.33px at fontSize 16, measured off a 4x screenshot). The divider row is where it
// shows: its rule and handle ARE the row centre. Derived here rather than screenshotted,
// so the harness needs no image library: the exact baseline comes from the font's real
// ascent/descent (a zero-height inline-block sits ON the baseline, and with
// line-height:normal the line box IS the content area), and the glyph's ink offset from
// a 10x canvas rasterization. Cross-checked against pixel analysis of a 4x shot: this
// reports the ⋯ at +0.338px where the pixels say +0.33.
const inkOffsets = await topDivider.evaluate((el) => {
  const metrics = (cs) => {
    const d = document.createElement("div");
    d.style.cssText = `position:absolute;visibility:hidden;line-height:normal;white-space:nowrap;font:${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
    d.textContent = "Hxg";
    const s = document.createElement("span");
    s.style.cssText = "display:inline-block;width:0;height:0";
    d.appendChild(s);
    document.body.appendChild(d);
    const db = d.getBoundingClientRect(), base = s.getBoundingClientRect().top;
    d.remove();
    return { A: base - db.top, D: db.bottom - base };
  };
  const inkAboveBaseline = (cs, ch) => {
    const K = 10, px = parseFloat(cs.fontSize) * K, S = Math.ceil(px * 3);
    const cv = document.createElement("canvas");
    cv.width = cv.height = S;
    const c = cv.getContext("2d");
    c.font = `${cs.fontStyle} ${cs.fontWeight} ${px}px ${cs.fontFamily}`;
    c.textBaseline = "alphabetic";
    c.fillStyle = "#fff";
    const bl = Math.round(S * 0.7);
    c.fillText(ch, Math.round(px * 0.5), bl);
    const d = c.getImageData(0, 0, S, S).data;
    let top = -1, bot = -1;
    for (let y = 0; y < S; y++)
      for (let x = 0; x < S; x++)
        if (d[(y * S + x) * 4 + 3] > 8) { if (top < 0) top = y; bot = y; break; }
    return ((bl - top) + (bl - bot)) / 2 / K;
  };
  const inkCentreY = (node) => {
    const cs = getComputedStyle(node), b = node.getBoundingClientRect();
    const contentMid =
      (b.top + parseFloat(cs.paddingTop) + b.bottom - parseFloat(cs.paddingBottom)) / 2;
    const { A, D } = metrics(cs);
    // lineBoxCentre = baseline − (A−D)/2, independent of line-height.
    return contentMid + (A - D) / 2 - inkAboveBaseline(cs, node.textContent);
  };
  const btn = (l) =>
    [...el.querySelectorAll(".row-action")].find((b) => b.getAttribute("aria-label") === l);
  const inner = el.querySelector(".row-inner").getBoundingClientRect();
  const rowMid = (inner.top + inner.bottom) / 2;
  const rule = el.querySelector(".node-divider").getBoundingClientRect();
  return {
    plus: +(inkCentreY(btn("Add node")) - rowMid).toFixed(3),
    menu: +(inkCentreY(btn("Node menu")) - rowMid).toFixed(3),
    rule: +(rule.top + 0.5 - rowMid).toFixed(3),
  };
});

// ---- 2. Prompt: cluster split down the panel edge ---------------------------
const promptRow = rowOf("helpful coding agent");
await promptRow.hover();
await page.waitForTimeout(300);
const prompt = await promptRow.evaluate((el) => {
  const panel = el.querySelector(".prompt-panel").getBoundingClientRect();
  const groups = [...el.querySelectorAll(".cluster-line")].map((g) => {
    const r = g.getBoundingClientRect();
    return {
      top: +r.top.toFixed(1),
      bottom: +r.bottom.toFixed(1),
      left: +r.left.toFixed(1),
      buttons: [...g.querySelectorAll("button")].map((b) => b.getAttribute("aria-label")),
    };
  });
  return {
    panel: { top: +panel.top.toFixed(1), bottom: +panel.bottom.toFixed(1) },
    groups,
  };
});
await shot("prompt-hover", promptRow);
await page.mouse.move(5, 5);
await page.waitForTimeout(300);
await shot("prompt-rest", promptRow);

// A prompt WITH children — the chevron rides the top group.
const promptParent = rowOf("A prompt with children");
await promptParent.hover();
await page.waitForTimeout(300);
await shot("prompt-parent-hover", promptParent);

// A plain bullet is the untouched case: ONE horizontal run hugging the text.
const bulletRow = rowOf("Press the + at the bottom");
await bulletRow.hover();
await page.waitForTimeout(300);
const bullet = await bulletRow.evaluate((el) => {
  const btns = [...el.querySelectorAll(".trailing-cluster button")].map((b) => {
    const r = b.getBoundingClientRect();
    return { label: b.getAttribute("aria-label"), top: +r.top.toFixed(1) };
  });
  const text = el.querySelector(".node-text-wrap").getBoundingClientRect();
  return { btns, textRight: +text.right.toFixed(1), groups: el.querySelectorAll(".cluster-line").length };
});
await shot("bullet-hover", bulletRow);

await page.mouse.move(5, 5);
await page.waitForTimeout(300);
await shot("outline", page.locator(".app-body"));

// ---- 3. Arrows step OVER a divider ------------------------------------------
// A divider renders no editor, so landing focus on one drops the caret out of the
// outline entirely. These press real keys through the real RowEditor handler.
const focusedRowText = () =>
  page.evaluate(() => {
    const row = document.activeElement?.closest?.(".node-row");
    return row ? row.innerText.trim().split("\n")[0] : null;
  });
const caretInto = async (text) => {
  await rowOf(text).locator(".node-text-wrap").first().click();
  await page.waitForTimeout(120);
};

await caretInto("A checkbox child");
const startedIn = await focusedRowText();
await page.keyboard.press("ArrowDown");
await page.waitForTimeout(150);
const downOverNested = await focusedRowText();

await page.keyboard.press("ArrowUp");
await page.waitForTimeout(150);
const upOverNested = await focusedRowText();

// …and over a ROOT-level divider, which also has an add-child row between.
await caretInto("After the nested divider");
await page.keyboard.press("ArrowDown");
await page.waitForTimeout(150);
const downOverRoot = await focusedRowText();
await page.keyboard.press("ArrowUp");
await page.waitForTimeout(150);
const upOverRoot = await focusedRowText();
const arrows = { startedIn, downOverNested, upOverNested, downOverRoot, upOverRoot };

// ---- 4. Mouse multi-select sweep --------------------------------------------
// The pointer half of node multi-select: a press starts as TEXT selection inside the
// pressed row and only becomes a NODE selection once it crosses that row's edge.
const marked = (cls) =>
  page.evaluate(
    (sel) =>
      [...document.querySelectorAll(sel)].map((r) =>
        r.classList.contains("kind-line")
          ? "(divider)"
          : (r
              .querySelector(".node-text-wrap, .node-text-static")
              ?.textContent.trim() ?? ""),
      ),
    `.node-row.${cls}`,
  );
const nativeSelection = () => page.evaluate(() => String(document.getSelection()));
const textBox = async (text) =>
  await rowOf(text).locator(".node-text-wrap").first().boundingBox();

/** Press on `fromText`'s text, drag sideways INSIDE the row (sampled), then out to
 * `toText`'s row (sampled), then release. */
async function sweepSelect(fromText, toText, shotName) {
  const a = await textBox(fromText);
  const bb = await rowOf(toText).boundingBox();
  await page.mouse.move(a.x + 8, a.y + a.height / 2);
  await page.mouse.down();
  // 24px sideways — well past the 4px threshold, but never out of the row's band.
  await page.mouse.move(a.x + 32, a.y + a.height / 2, { steps: 4 });
  await page.waitForTimeout(60);
  const insideRow = await marked("selected");
  await page.mouse.move(bb.x + 120, bb.y + bb.height / 2, { steps: 8 });
  await page.waitForTimeout(60);
  const members = await marked("selected");
  const tinted = await marked("sel-tint");
  const native = await nativeSelection();
  if (shotName) await shot(shotName, page.locator(".app-body"));
  await page.mouse.up();
  await page.keyboard.press("Escape"); // the key handler clears a live selection
  await page.waitForTimeout(80);
  const afterEscape = await marked("selected");
  return { insideRow, members, tinted, native, afterEscape };
}

// Down, between two siblings.
const sweepSiblings = await sweepSelect("Press the + at the bottom", "A checkbox child");
// Down, off the end of the anchor's parent: clamps to the last sibling (the range can
// never collapse to nothing mid-drag), and steps over the nested divider on the way.
const sweepClamp = await sweepSelect("A checkbox child", "Prompt drafts");
// Up, onto a row two levels deeper: maps to the anchor-level sibling containing it.
const sweepUp = await sweepSelect("Tail node", "child of the prompt", "multiselect-drag");

// The takeover from a LIVE editor — the case the Swift version needs a synthetic
// mouseUp for: put the caret in a row, then press INSIDE its contenteditable and drag
// out of it. The in-row samples must still be a plain text selection.
await caretInto("A checkbox child");
const sweepFromEditor = await sweepSelect(
  "A checkbox child",
  "Press the + at the bottom",
);

// A press on the BACKGROUND under the list has no row to anchor to — it adopts the row
// the projection would pick for it (the last one) and sweeps up from there.
const scrollBox = await page.locator(".outline-scroll").boundingBox();
await page.mouse.move(scrollBox.x + 400, scrollBox.y + scrollBox.height - 30);
await page.mouse.down();
const upTo = await rowOf("Prompt drafts").boundingBox();
await page.mouse.move(upTo.x + 400, upTo.y + upTo.height / 2, { steps: 8 });
await page.waitForTimeout(60);
const sweepFromBackground = {
  members: await marked("selected"),
  native: await nativeSelection(),
};
await page.mouse.up();
await page.keyboard.press("Escape");
await page.waitForTimeout(80);

// A press on the GLYPH still belongs to the reorder drag, never to the sweep.
const glyphBox = await rowOf("Tail node").locator(".glyph-slot").first().boundingBox();
await page.mouse.move(glyphBox.x + glyphBox.width / 2, glyphBox.y + glyphBox.height / 2);
await page.mouse.down();
const upRow = await rowOf("Prompt drafts").boundingBox();
await page.mouse.move(upRow.x + 120, upRow.y + upRow.height / 2, { steps: 8 });
await page.waitForTimeout(60);
const glyphDrag = {
  selected: (await marked("selected")).length,
  ghost: await page.locator(".drag-ghost").count(),
};
await page.keyboard.press("Escape");
await page.mouse.up();
await page.waitForTimeout(80);

// ---- 4b. Ending a live selection --------------------------------------------
// A selection used to be somewhere the app could get stuck: nothing is first responder
// while one is live, so only ⇧/⌥/Tab/⌘-combos and Escape did anything at all. A press on
// any BUTTON left the tint behind with nothing acting on it, a bare arrow fell through to
// no one, and ⌫ deleted the block and then focused nothing. These pin the ways out.
//
// The stub records mutations without applying them, so where a check can only see the
// INVOKE that is what it asserts — the store semantics are `cargo test`'s job. The caret
// checks are real: focus is entirely frontend.

/** Sweep a range and LEAVE it live — `sweepSelect` above Escapes out of its own. */
async function selectRange(fromText, toText) {
  const a = await textBox(fromText);
  const bb = await rowOf(toText).boundingBox();
  await page.mouse.move(a.x + 8, a.y + a.height / 2);
  await page.mouse.down();
  await page.mouse.move(bb.x + 120, bb.y + bb.height / 2, { steps: 8 });
  await page.waitForTimeout(60);
  await page.mouse.up();
  await page.waitForTimeout(60);
  return await marked("selected");
}
const lastCall = () => page.evaluate(() => window.__PF_QA_CALLS.at(-1));
/** The two adjacent siblings the checks below sweep over, by their row text. */
const SEL_A = "Press the + at the bottom";
const SEL_B = "A checkbox child";

// A press on a row BUTTON (here the ⋯, whose menu is Rust-side and stubbed out) is still
// a press "elsewhere" — it must drop the selection like any other.
const selBeforeButton = await selectRange(SEL_A, SEL_B);
await rowOf("Tail node").locator('button[aria-label="Node menu"]').first().click();
await page.waitForTimeout(100);
const afterButtonPress = await marked("selected");

// …but a press on a MEMBER's glyph is the block DRAG, and must keep it (dragGesture reads
// selectionIds() at its 4px threshold, long after the outside-press handler has run).
await selectRange(SEL_A, SEL_B);
const memberGlyph = await rowOf(SEL_B).locator(".glyph-slot").first().boundingBox();
await page.mouse.move(
  memberGlyph.x + memberGlyph.width / 2,
  memberGlyph.y + memberGlyph.height / 2,
);
await page.mouse.down();
const dragTo = await rowOf("Tail node").boundingBox();
await page.mouse.move(dragTo.x + 120, dragTo.y + dragTo.height / 2, { steps: 8 });
await page.waitForTimeout(80);
const memberGlyphDrag = {
  selected: await marked("selected"),
  ghost: await page.locator(".drag-ghost").innerText(),
};
await page.keyboard.press("Escape");
await page.mouse.up();
await page.waitForTimeout(80);

// A bare ↓ / ↑ ends the selection and puts the caret just outside the block — past the
// whole TINTED span, and stepping over the divider that sits between here and n1d.
await selectRange(SEL_A, SEL_B);
await page.keyboard.press("ArrowDown");
await page.waitForTimeout(160);
const afterArrowDown = {
  selected: (await marked("selected")).length,
  focused: await focusedRowText(),
};
await selectRange(SEL_A, SEL_B);
await page.keyboard.press("ArrowUp");
await page.waitForTimeout(160);
const afterArrowUp = {
  selected: (await marked("selected")).length,
  focused: await focusedRowText(),
};

// ⌘B over a block: whole-text bold, which only exists as a block command.
await selectRange(SEL_A, SEL_B);
await page.keyboard.press("Meta+b");
await page.waitForTimeout(140);
const boldCall = await lastCall();

// ⌘3 over a block of NON-prompt nodes FOLDS it into one prompt…
await selectRange(SEL_A, SEL_B);
await page.keyboard.press("Meta+3");
await page.waitForTimeout(140);
const foldCall = await lastCall();
// …but a range that already contains a prompt is a conversion, not a collection.
await selectRange("You are a helpful coding agent", "A prompt with children");
await page.keyboard.press("Meta+3");
await page.waitForTimeout(140);
const convertCall = await lastCall();

// ⌫ deletes the block and lands the caret ABOVE it. The stub doesn't actually delete, so
// what this pins is the caret TARGET (resolved before the invoke) and the deselect.
await selectRange(SEL_A, SEL_B);
await page.keyboard.press("Backspace");
await page.waitForTimeout(200);
const afterDelete = {
  selected: (await marked("selected")).length,
  focused: await focusedRowText(),
};

// ---- 5. Completion glyph: a parent's tick REPLACES its progress pie ----------
// A checkbox parent used to draw only the pie, so completing the node itself changed
// nothing inside the circle. Now it draws the same tick a leaf does, at its own circle's
// proportions, and the pie fades out from under it on drawCheck's clock.
//
// Its own page, with its own fixture: the sweep tests above anchor on "the last row" and
// on the empty background under the list, so growing the main fixture would break them.
const CHECK_NODES = [
  node("c1", null, 0, "Parent, half done", "checkbox"),
  node("c1a", "c1", 0, "done child", "checkbox", { isCompleted: true, completedAt: T }),
  node("c1b", "c1", 1024, "open child", "checkbox"),
  node("c2", null, 1024, "Parent, all done", "checkbox"),
  node("c2a", "c2", 0, "done child A", "checkbox", { isCompleted: true, completedAt: T }),
  node("c2b", "c2", 1024, "done child B", "checkbox", { isCompleted: true, completedAt: T }),
  node("c3", null, 2048, "Parent already completed", "checkbox", {
    isCompleted: true,
    completedAt: T,
  }),
  node("c3a", "c3", 0, "its child", "checkbox", { isCompleted: true, completedAt: T }),
  node("c4", null, 3072, "Leaf already completed", "checkbox", {
    isCompleted: true,
    completedAt: T,
  }),
  node("c5", null, 4096, "Leaf, open", "checkbox"),
];

const cp = await b.newPage({
  viewport: { width: 720, height: 620 },
  deviceScaleFactor: 2,
  colorScheme: "dark",
});
cp.on("pageerror", (e) => errors.push(String(e)));
cp.on("console", (m) => {
  if (m.type() === "error") errors.push(m.text());
});
await cp.addInitScript(tauriStub, {
  rev: 1,
  nodes: CHECK_NODES,
  canUndo: false,
  canRedo: false,
});
await cp.addInitScript(() =>
  localStorage.setItem(
    "pf.win.main",
    JSON.stringify({
      collapsed: [],
      hideCompleted: false,
      fontSize: 16,
      drill: null,
      focusPaneExpanded: false,
      focusPaneLayout: "top",
      focusSidebarWidth: 260,
      focusTopHeight: "auto",
    }),
  ),
);
await cp.goto(URL_, { waitUntil: "domcontentloaded" });
await cp.waitForSelector(".node-row", { timeout: 15000 });
await cp.addStyleTag({ content: "html,body{background:#101014 !important}" });
await cp.waitForTimeout(300);

const cRow = (text) => cp.locator(".node-row", { hasText: text }).first();
/** The glyph's numbers: circle radius, the pie's opacity + fill, and the tick's own
 * geometry — measured from the rendered SVG, so it covers the path maths too. */
const glyphState = (text) =>
  cRow(text).evaluate((el) => {
    const circle = el.querySelector(".glyph-circle");
    const wedge = el.querySelector(".glyph-wedge");
    const check = el.querySelector(".glyph-check");
    const num = (v) => (v == null ? null : +parseFloat(v).toFixed(3));
    return {
      r: circle ? num(getComputedStyle(circle).r) : null,
      wedge: wedge
        ? {
            opacity: num(getComputedStyle(wedge).opacity),
            offset: num(getComputedStyle(wedge).strokeDashoffset),
          }
        : null,
      check: check
        ? {
            // Ink box in the svg's own user units == px (no viewBox), so this is
            // directly comparable between a leaf's circle and a parent's.
            w: num(check.getBBox().width),
            h: num(check.getBBox().height),
            cx: num(check.getBBox().x + check.getBBox().width / 2),
            cy: num(check.getBBox().y + check.getBBox().height / 2),
            offset: num(getComputedStyle(check).strokeDashoffset),
            stroke: getComputedStyle(check).stroke,
          }
        : null,
    };
  });

const restDoneParent = await glyphState("Parent already completed");
const restDoneLeaf = await glyphState("Leaf already completed");
const restOpenParent = await glyphState("Parent, all done");
await shot("complete-rest", cp.locator(".app-body"));

/** Click a row's glyph and sample the two interpolating numbers every frame. */
async function toggleAndSample(text, ms = 520) {
  const row = cRow(text);
  const sampling = row.evaluate(
    (el, ms) =>
      new Promise((res) => {
        const out = [];
        const t0 = performance.now();
        const tick = () => {
          const w = el.querySelector(".glyph-wedge");
          const c = el.querySelector(".glyph-check");
          out.push({
            t: Math.round(performance.now() - t0),
            w: w ? +parseFloat(getComputedStyle(w).opacity).toFixed(3) : null,
            c: c ? +parseFloat(getComputedStyle(c).strokeDashoffset).toFixed(3) : null,
          });
          if (performance.now() - t0 < ms) requestAnimationFrame(tick);
          else res(out);
        };
        requestAnimationFrame(tick);
      }),
    ms,
  );
  await row.locator(".glyph-slot").first().click();
  return await sampling;
}

const fullPie = await toggleAndSample("Parent, all done");
const partPie = await toggleAndSample("Parent, half done");
await cp.waitForTimeout(200);
const afterFull = await glyphState("Parent, all done");
const afterPart = await glyphState("Parent, half done");

// Un-checking runs the same transition backwards — the tick goes, the pie comes back.
const unchecked = await toggleAndSample("Parent already completed");
await cp.waitForTimeout(200);
const afterUncheck = await glyphState("Parent already completed");
await shot("complete-toggled", cp.locator(".app-body"));

// A DETERMINISTIC filmstrip: click, then pause every running animation/transition and
// scrub it. Screenshotting in real time perturbs the very timing it is sampling.
await cp.reload({ waitUntil: "domcontentloaded" });
await cp.waitForSelector(".node-row", { timeout: 15000 });
await cp.addStyleTag({ content: "html,body{background:#101014 !important}" });
await cp.waitForTimeout(250);
const filmRow = cRow("Parent, all done");
await filmRow.locator(".glyph-slot").first().click();
await cp.evaluate(() => document.getAnimations().forEach((a) => a.pause()));
const paused = await cp.evaluate(() => document.getAnimations().length);
for (const t of [0, 60, 120, 180, 240, 350]) {
  await cp.evaluate((t) => {
    for (const a of document.getAnimations()) a.currentTime = t;
  }, t);
  await shot(`complete-frame-${String(t).padStart(3, "0")}`, filmRow);
}

// ---- 6. Parent glyphs: a full bullet pie must not read as a checkbox ---------
// At full progress the two parent glyphs used to paint the SAME thing — a solid green
// disc. A bullet parent's centre dot goes green at all-done too, so it vanished into its
// own fill and the glyph looked like a checkbox you could tick off. The bullet's pie is
// now translucent green at the same alpha its incomplete state already had, so the opaque
// dot reads through it and the two glyphs are told apart at a glance.
//
// Its own page and fixture, like section 5: the sweep tests anchor on the main tree.
const PARENT_NODES = [
  node("p1", null, 0, "Bullet parent, all done", "bulletPoint"),
  node("p1a", "p1", 0, "its done child", "checkbox", { isCompleted: true, completedAt: T }),
  node("p2", null, 1024, "Bullet parent, half done", "bulletPoint"),
  node("p2a", "p2", 0, "one done", "checkbox", { isCompleted: true, completedAt: T }),
  node("p2b", "p2", 1024, "one open", "checkbox"),
  node("p3", null, 2048, "Checkbox parent, all done", "checkbox"),
  node("p3a", "p3", 0, "the done child", "checkbox", { isCompleted: true, completedAt: T }),
];

const pp = await b.newPage({
  viewport: { width: 720, height: 520 },
  deviceScaleFactor: 2,
  colorScheme: "dark",
});
pp.on("pageerror", (e) => errors.push(String(e)));
pp.on("console", (m) => {
  if (m.type() === "error") errors.push(m.text());
});
await pp.addInitScript(tauriStub, {
  rev: 1,
  nodes: PARENT_NODES,
  canUndo: false,
  canRedo: false,
});
await pp.goto(URL_, { waitUntil: "domcontentloaded" });
await pp.waitForSelector(".node-row", { timeout: 15000 });
await pp.addStyleTag({ content: "html,body{background:#101014 !important}" });
await pp.waitForTimeout(300);

/** The two colours that decide whether a parent glyph reads as a bullet or a checkbox:
 * the pie's stroke and (bullets only) the centre dot's fill, as WebKit resolved them. */
const parentGlyph = (text) =>
  pp
    .locator(".node-row", { hasText: text })
    .first()
    .evaluate((el) => {
      const wedge = el.querySelector(".glyph-wedge");
      const dot = el.querySelector(".glyph-ring .glyph-tint");
      return {
        wedge: wedge ? getComputedStyle(wedge).stroke : null,
        dot: dot ? getComputedStyle(dot).fill : null,
      };
    });

const bulletDone = await parentGlyph("Bullet parent, all done");
const bulletHalf = await parentGlyph("Bullet parent, half done");
const checkboxDone = await parentGlyph("Checkbox parent, all done");
await shot("parent-glyphs", pp.locator(".app-body"));

/** Alpha of a resolved CSS colour; 1 when it came back as an opaque rgb(). */
const alpha = (c) => {
  const m = /^rgba?\(([^)]+)\)$/.exec(c ?? "");
  if (!m) return null;
  const parts = m[1].split(",").map((s) => parseFloat(s));
  return parts.length > 3 ? parts[3] : 1;
};

// ---- 7. Focus pane: a pinned node's CURRENT TASK -----------------------------
// The pane used to print each pinned node's ANCESTOR breadcrumb under its title — which
// says where the node lives, something the outline already shows. It now prints the
// node's Current Task: the first open leaf under it, found by descending the child lists
// and taking the first child that is neither completed nor a divider. `lib/currentTask.ts`
// owns that rule and `currentTask.test.ts` pins it, so what is left for this section is
// everything the pure walk cannot see — that the task reads WHITE against the accent
// title, that a row with nothing left to do is title-only, that clicking the row
// navigates to the TASK (expanding whatever was collapsed over it), and above all that
// the line stays LIVE: through the app's own completion gesture, and through deltas
// arriving from another window, which is what `__PF_QA_DELTA` exists to stage.
//
// Its own page and fixture — this is the screenshot's tree, whose whole point is that
// `Example`'s task is `Child 1` and NOT its first child `Parent 1`.
const FOCUS_NODES = placePinned([
  // A note that OPENS on a blank line: its middle row is the first line with text on it,
  // and only that one.
  node("fx1", null, 0, "Example", "checkbox", {
    isHighlighted: true,
    note: "  \nShip the beta before Friday\nthis second line never shows",
  }),
  node("fx1a", "fx1", 0, "Parent 1", "checkbox"),
  node("fx1a1", "fx1a", 0, "Child 1", "checkbox"),
  node("fx1a2", "fx1a", 1024, "Parent 2", "checkbox"),
  node("fx1a2a", "fx1a2", 0, "Child 2", "checkbox"),
  node("fx1b", "fx1", 1024, "Parent 3", "checkbox"),
  node("fx1b1", "fx1b", 0, "Parent 4", "checkbox"),
  node("fx1b1a", "fx1b1", 0, "Child 3", "checkbox"),
  // A pinned LEAF — nothing under it, so it has no task line; its note still shows.
  node("fx2", null, 1024, "A lone pinned node", "checkbox", {
    isHighlighted: true,
    note: "Just a note, no task",
  }),
  // Pinned with a child that is already done: also title-only, since nothing is left.
  node("fx3", null, 2048, "All done under here", "checkbox", { isHighlighted: true }),
  node("fx3a", "fx3", 0, "the done child", "checkbox", {
    isCompleted: true,
    completedAt: T,
  }),
  // A prompt can never BE the task, but the walk still descends INTO one: the task here
  // is the prompt's own child, not the plain sibling below it.
  node("fx4", null, 3072, "Work under a prompt", "checkbox", { isHighlighted: true }),
  node("fx4a", "fx4", 0, "You are a helpful coding agent. Refactor…", "promptDraft"),
  node("fx4a1", "fx4a", 0, "Refine the wording", "checkbox"),
  node("fx4b", "fx4", 1024, "A plain sibling task", "checkbox"),
  // …and a prompt with nothing open under it is BACKTRACKED out of, not stopped on.
  node("fx5", null, 4096, "Prompt, then a task", "checkbox", { isHighlighted: true }),
  node("fx5a", "fx5", 0, "A prompt with nothing to do", "promptDraft"),
  node("fx5a1", "fx5a", 0, "its done child", "checkbox", {
    isCompleted: true,
    completedAt: T,
  }),
  node("fx5b", "fx5", 1024, "The real next action", "checkbox"),
  // A prompt is ALL there is: no task at all, exactly as for a childless node.
  node("fx6", null, 5120, "Only a prompt under here", "checkbox", { isHighlighted: true }),
  node("fx6a", "fx6", 0, "Just a prompt, nothing to do", "promptDraft"),
]);
/** A pinned fixture's place, for a staged remote edit: a real delta carries the node's
 * whole record, focusPosition included, and one without it would drop the row to the
 * bottom of the pane. */
const fxPos = (id) => FOCUS_NODES.find((n) => n.id === id).focusPosition;

const fp = await b.newPage({
  viewport: { width: 720, height: 620 },
  deviceScaleFactor: 2,
  colorScheme: "dark",
});
fp.on("pageerror", (e) => errors.push(String(e)));
fp.on("console", (m) => {
  if (m.type() === "error") errors.push(m.text());
});
await fp.addInitScript(tauriStub, {
  rev: 1,
  nodes: FOCUS_NODES,
  canUndo: false,
  canRedo: false,
});
// The pane open, and BOTH ancestors of Child 1 collapsed, so a reveal has something to
// open. The pane's numbering comes from the fixtures' focusPosition (node data). The
// dock SWITCHER is turned on (`pf.focusDockSwitcher`): the app hides it and always docks
// left, but the top dock is kept as the iPadOS port's reference, and this section covers
// both docks. The shipping default has its own section (11).
await fp.addInitScript(
  (seed) => {
    localStorage.setItem("pf.win.main", JSON.stringify(seed.win));
    localStorage.setItem("pf.focusDockSwitcher", "1");
  },
  {
    win: {
      collapsed: ["fx1", "fx1a"],
      hideCompleted: false,
      fontSize: 16,
      drill: null,
      focusPaneExpanded: true,
      focusPaneLayout: "top",
      focusSidebarWidth: 260,
      focusTopHeight: "auto",
    },
  },
);
await fp.goto(URL_, { waitUntil: "domcontentloaded" });
await fp.waitForSelector(".focus-row", { timeout: 15000 });
await fp.addStyleTag({ content: "html,body{background:#101014 !important}" });
await fp.waitForTimeout(400); // past the pane's open animation

/** Every focus row as the pane presents it: the pinned node's title, its note's first
 * line and its Current Task line — the last two ABSENT as elements, not empty, when there
 * is nothing to show — plus the resolved colours that have to differ (accent title, dim
 * note, white task) and the order the lines stack in. */
const focusRows = () =>
  fp.evaluate(() =>
    [...document.querySelectorAll(".focus-row")].map((r) => {
      const t = r.querySelector(".focus-title");
      const n = r.querySelector(".focus-note");
      const k = r.querySelector(".focus-task");
      return {
        title: t?.textContent ?? null,
        titleColor: t ? getComputedStyle(t).color : null,
        note: n?.textContent ?? null,
        noteColor: n ? getComputedStyle(n).color : null,
        task: k?.textContent ?? null,
        taskColor: k ? getComputedStyle(k).color : null,
        // Visual order, by y — not DOM order, which a flex `order` could contradict.
        stack: [t, n, k]
          .filter(Boolean)
          .sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top)
          .map((el) => el.className),
      };
    }),
  );
/** Just the task lines, which is what every live-update step below is watching. */
const focusTasks = async () => (await focusRows()).map((r) => r.task);
const focusNotes = async () => (await focusRows()).map((r) => r.note);
const fpFocusedRow = () =>
  fp.evaluate(() => {
    const row = document.activeElement?.closest?.(".node-row");
    return row ? row.innerText.trim().split("\n")[0] : null;
  });
/** Stage a change as if another window had made it. */
const fpDelta = async (ops) => {
  await fp.evaluate((o) => window.__PF_QA_DELTA(o), ops);
  await fp.waitForTimeout(120);
};
const fpRow = (text) => fp.locator(".node-row", { hasText: text }).first();

const focusRest = await focusRows();

// The pane's order is node data the STORE owns: dragging a row's handle commits
// move_focus(dragged, after) and moves nothing itself (the stub records the invoke and
// applies nothing, so the pane is still in its rest order for every check below).
// Drag a row's handle by its title to a y; return the move_focus invokes it produced.
const dragPaneRow = async (title, toY) => {
  const before = await fp.evaluate(() => window.__PF_QA_CALLS.length);
  const handle = fp.locator(".focus-row", { hasText: title }).locator(".focus-handle");
  const from = await handle.boundingBox();
  await fp.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await fp.mouse.down();
  await fp.mouse.move(from.x + from.width / 2, toY, { steps: 8 });
  await fp.mouse.up();
  await fp.waitForTimeout(100);
  return fp.evaluate(
    (n) => window.__PF_QA_CALLS.slice(n).filter((c) => c.cmd === "move_focus").map((c) => c.args),
    before,
  );
};
const paneRowBox = (title) => fp.locator(".focus-row", { hasText: title }).boundingBox();
// The rest order is Example, A lone pinned node, All done under here, Work under a
// prompt, Prompt then a task, Only a prompt under here (fx1…fx6).
const paneDrag = await dragPaneRow("All done under here", (await paneRowBox("Example")).y + 2);
const paneDragMid = await dragPaneRow("Example", (await paneRowBox("Work under a prompt")).y + 2);
const lastBox = await paneRowBox("Only a prompt under here");
const paneDragEnd = await dragPaneRow("A lone pinned node", lastBox.y + lastBox.height + 8);
const ownBox = await paneRowBox("Work under a prompt");
const paneDragNoop = await dragPaneRow("Work under a prompt", ownBox.y + 3);
const focusStrays = await fp.evaluate(
  () => document.querySelectorAll(".focus-breadcrumb, .crumb, .crumb-sep").length,
);
await shot("focus-pane", fp.locator(".focus-pane-shell"));

// Clicking the row navigates to the TASK, not to the pinned node — through two collapsed
// ancestors, which `revealNode`'s expandMany has to open on the way.
await fp.locator(".focus-row").first().locator(".focus-content").click();
await fp.waitForTimeout(250);
const afterReveal = {
  focused: await fpFocusedRow(),
  rowExists: (await fpRow("Child 1").count()) === 1,
};

// LIVE, through the app's own gesture: ticking Child 1 off in the outline advances the
// task to the first open leaf under the next open branch. `toggle_completed` is the one
// command the stub applies for real, so this runs the whole store→delta→mirror path.
await fpRow("Child 1").locator(".glyph-slot").first().click();
await fp.waitForTimeout(600); // past .just-completed
const afterComplete = await focusTasks();
await shot("focus-pane-advanced", fp.locator(".focus-pane-shell"));
await fpRow("Child 1").locator(".glyph-slot").first().click();
await fp.waitForTimeout(600);
const afterUncomplete = await focusTasks();

// LIVE, from another window: a text edit is not a structural delta, so the row's own
// per-node subscription is the only thing that can repaint this — the exact grain whose
// absence once left mirrored titles stale.
await fpDelta([
  { type: "upsert", node: node("fx1a1", "fx1a", 0, "Child 1, renamed", "checkbox") },
]);
const afterRename = await focusTasks();

// LIVE, structural: a new FIRST child under Parent 1 takes over as the task, and removing
// it hands the task back.
await fpDelta([
  { type: "upsert", node: node("fx1a0", "fx1a", -1024, "Brand new first child", "checkbox") },
]);
const afterInsert = await focusTasks();
await fpDelta([{ type: "delete", id: "fx1a0" }]);
const afterRemove = await focusTasks();

// A completed node is skipped WHOLESALE, never descended into: ticking Parent 1 skips its
// open Child 1 with it, so the task crosses to the next branch entirely.
await fpDelta([
  {
    type: "upsert",
    node: node("fx1a", "fx1", 0, "Parent 1", "checkbox", {
      isCompleted: true,
      completedAt: T,
    }),
  },
]);
const afterParentDone = await focusTasks();

// A pure KIND flip is deliberately NOT a structural delta (the flatten is unchanged), so
// the pane's structure subscription can't see it — `visited` is the only thing that
// repaints this. Turning the prompt's own child into a prompt leaves nothing open under
// `fx4a`, and the walk backtracks out of it to the plain sibling.
await fpDelta([
  {
    type: "upsert",
    node: node("fx4a1", "fx4a", 0, "Refine the wording", "promptDraft"),
  },
]);
const afterKindFlip = (await focusTasks())[3];

// The NOTE line, LIVE from another window: a note edit is not structural either, so the
// row's per-node subscription is again the only thing that can repaint it — adding a
// note grows a middle line, and blanking one removes the ELEMENT, not just its text.
await fpDelta([
  {
    type: "upsert",
    node: node("fx3", null, 2048, "All done under here", "checkbox", {
      isHighlighted: true,
      focusPosition: fxPos("fx3"),
      note: "Added from another window",
    }),
  },
  {
    type: "upsert",
    node: node("fx2", null, 1024, "A lone pinned node", "checkbox", {
      isHighlighted: true,
      focusPosition: fxPos("fx2"),
      note: " \n\n",
    }),
  },
]);
const afterNoteEdits = await focusNotes();

// The task line is now the row's PRIMARY content, so the narrow dock is where it is most
// at risk: give it text no 260px sidebar can hold and check it ellipsizes on ONE line
// rather than wrapping the row open. Same for the note line above it. Dock through the
// app's own switcher.
await fpDelta([
  {
    type: "upsert",
    node: node("fx1b1a", "fx1b1", 0, "Child 3, whose text runs on well past anything a sidebar could hold", "checkbox"),
  },
  {
    type: "upsert",
    node: node("fx1", null, 0, "Example", "checkbox", {
      isHighlighted: true,
      focusPosition: fxPos("fx1"),
      note: "A note whose first line also runs on well past anything a sidebar could hold\nline two",
    }),
  },
]);
await fp.locator('button[aria-label="Switch focus pane layout"]').click();
await fp.waitForTimeout(450); // past --focus-pane-anim-dur
const sidebarTask = await fp.evaluate(() => {
  const k = document.querySelector(".focus-task");
  const t = document.querySelector(".focus-title");
  const line = parseFloat(getComputedStyle(k).fontSize) * 1.6; // a generous one-line box
  return {
    lines: +(k.getBoundingClientRect().height / line).toFixed(2),
    // Overflowing is the GEOMETRY (it stayed on one line and didn't fit); how that
    // overflow is PAINTED is a separate declaration, and `scrollWidth > clientWidth`
    // would hold just the same with the text hard-clipped mid-glyph — so pin both.
    clipped: k.scrollWidth > k.clientWidth,
    ellipsis: getComputedStyle(k).textOverflow,
    withinTitle: k.getBoundingClientRect().width <= t.getBoundingClientRect().width + 0.5,
  };
});
const sidebarNote = await fp.evaluate(() => {
  const n = document.querySelector(".focus-note");
  const line = parseFloat(getComputedStyle(n).fontSize) * 1.6;
  return {
    lines: +(n.getBoundingClientRect().height / line).toFixed(2),
    clipped: n.scrollWidth > n.clientWidth,
    ellipsis: getComputedStyle(n).textOverflow,
  };
});
await shot("focus-pane-sidebar", fp.locator(".app-body"));

// ---- 8. Folding a HIERARCHICAL selection into one prompt ---------------------
// A selection is a sibling range with every member's SUBTREE tinted, so what the user
// sweeps spans levels — and ⌘3 now folds all of it, each descendant its own bullet two
// spaces deeper per level. Two halves, meeting where the harness can see them:
//   • the GESTURE, which is all the stub can watch a mutation do — that ⌘3 over a block
//     whose tint runs deeper still fires `merge_into_prompt`, with the MEMBER ids only
//     (the store owns the tree and expands them itself);
//   • the RESULT rendered, staged through `__PF_QA_DELTA` because the stub records
//     mutations without applying them. The text is the literal `cargo test`'s
//     `merge_into_prompt_nests_descendants_by_depth` asserts over the same tree — the two
//     suites meet at that string, exactly as ⌘B's meet at the command name.
// Worth rendering at all because the indent is LEADING WHITESPACE, which only survives if
// the prompt's text really is `white-space: pre-wrap` — a detail no Rust test can see.
//
// Its own page and fixture: the sweep sections above anchor on "the last row" and on the
// empty background under the list, so growing the main fixture would break them.
const FOLD_NODES = [
  node("g1", null, 0, "Alpha", "bulletPoint"),
  node("g1a", "g1", 0, "Child one", "checkbox"),
  node("g1a1", "g1a", 0, "Grandchild", "bulletPoint"),
  node("g1b", "g1", 1024, "Child two", "bulletPoint"),
  node("g2", null, 1024, "Beta", "bulletPoint"),
  node("g2a", "g2", 0, "Beta's child", "bulletPoint"),
  // Gamma parents a DRAFT: the "is this a conversion instead?" test is member-level, so a
  // draft buried in a member's subtree is content being collected, not a veto.
  node("g3", null, 2048, "Gamma", "bulletPoint"),
  node("g3a", "g3", 0, "a nested draft", "promptDraft"),
];
/** What `Store::merge_into_prompt` makes of [Alpha, Beta] — see the cargo test named above. */
const FOLDED = "- Alpha\n  - Child one\n    - Grandchild\n  - Child two\n- Beta\n  - Beta's child";

const gp = await b.newPage({
  viewport: { width: 720, height: 620 },
  deviceScaleFactor: 2,
  colorScheme: "dark",
});
gp.on("pageerror", (e) => errors.push(String(e)));
gp.on("console", (m) => {
  if (m.type() === "error") errors.push(m.text());
});
await gp.addInitScript(tauriStub, {
  rev: 1,
  nodes: FOLD_NODES,
  canUndo: false,
  canRedo: false,
});
await gp.addInitScript(() =>
  localStorage.setItem(
    "pf.win.main",
    JSON.stringify({
      collapsed: [],
      hideCompleted: false,
      fontSize: 16,
      drill: null,
      focusPaneExpanded: false,
      focusPaneLayout: "top",
      focusSidebarWidth: 260,
      focusTopHeight: "auto",
    }),
  ),
);
await gp.goto(URL_, { waitUntil: "domcontentloaded" });
await gp.waitForSelector(".node-row", { timeout: 15000 });
await gp.addStyleTag({ content: "html,body{background:#101014 !important}" });
await gp.waitForTimeout(300);

const gRow = (text) => gp.locator(".node-row", { hasText: text }).first();
const gMarked = (cls) =>
  gp.evaluate(
    (sel) =>
      [...document.querySelectorAll(sel)].map(
        (r) =>
          r.querySelector(".node-text-wrap, .node-text-static")?.textContent.trim() ?? "",
      ),
    `.node-row.${cls}`,
  );
/** Sweep from `fromText`'s text out to `toText`'s row and LEAVE the selection live. */
async function gSweep(fromText, toText) {
  const a = await gRow(fromText).locator(".node-text-wrap").first().boundingBox();
  const bb = await gRow(toText).boundingBox();
  await gp.mouse.move(a.x + 8, a.y + a.height / 2);
  await gp.mouse.down();
  await gp.mouse.move(bb.x + 160, bb.y + bb.height / 2, { steps: 8 });
  await gp.waitForTimeout(60);
  await gp.mouse.up();
  await gp.waitForTimeout(60);
}

// Sweep root-level Alpha DOWN onto a grandchild-level row: the head resolves to Beta, so
// the members are two root siblings while the tint runs two levels deeper.
await gSweep("Alpha", "Beta's child");
const foldSel = { members: await gMarked("selected"), tinted: await gMarked("sel-tint") };
await shot("fold-selection", gp.locator(".app-body"));
await gp.keyboard.press("Meta+3");
await gp.waitForTimeout(140);
const foldInvoke = await gp.evaluate(() => window.__PF_QA_CALLS.at(-1));
await gp.keyboard.press("Escape");
await gp.waitForTimeout(80);

// A member whose SUBTREE holds a prompt still folds — the veto is member-level.
await gSweep("Beta", "a nested draft");
await gp.keyboard.press("Meta+3");
await gp.waitForTimeout(140);
const nestedDraftInvoke = await gp.evaluate(() => window.__PF_QA_CALLS.at(-1));
await gp.keyboard.press("Escape");
await gp.waitForTimeout(80);

// A LONE member is not a fold, however deep its tint runs: sweeping a parent onto its own
// grandchild resolves the head back to the parent, so the selection is one node — and ⌘3
// there is the ordinary conversion, which must never silently eat a subtree.
await gSweep("Alpha", "Grandchild");
const soloSel = await gMarked("selected");
await gp.keyboard.press("Meta+3");
await gp.waitForTimeout(140);
const soloInvoke = await gp.evaluate(() => window.__PF_QA_CALLS.at(-1));
await gp.keyboard.press("Escape");
await gp.waitForTimeout(80);

// Now stage what the store answers with: the head becomes the folded prompt and every
// node it swallowed — its OWN children included, since they are in its text now — goes.
// Sampled per frame while it lands: the head GROWS (one line → the whole folded list) in
// the same delta that removes six rows, and the rows below have to absorb both at once.
// The seam sends this down the `leave` path — `runKindReflow`'s remeasure fast-path is
// gated on `deleted.size === 0`, so the head's new height reaches the virtualizer only
// when its ResizeObserver reports it, and the slide below re-targets mid-flight. What
// this watches for is the teardown landing BEFORE that corrected slide finishes, which
// would drop `.rows-animating` and snap the remainder.
const foldTrace = await gp.evaluate(
  (folded) =>
    new Promise((resolve) => {
      const survivor = () =>
        [...document.querySelectorAll(".node-row")].find(
          (r) =>
            !r.closest(".collapse-ghosts") &&
            r.querySelector(".node-text-wrap, .node-text-static")?.textContent.trim() ===
              "Gamma",
        );
      const samples = [];
      const t0 = performance.now();
      const tick = () => {
        const el = survivor();
        samples.push({
          t: +(performance.now() - t0).toFixed(1),
          y: el ? +el.getBoundingClientRect().top.toFixed(1) : null,
          on: document.querySelector(".outline-inner")?.classList.contains("rows-animating"),
        });
        if (performance.now() - t0 < 800) requestAnimationFrame(tick);
        else resolve(samples);
      };
      window.__PF_QA_DELTA([
      {
        type: "upsert",
        node: {
          id: "g1",
          parent: null,
          position: 0,
          text: folded,
          note: "",
          kind: "promptDraft",
          isCompleted: false,
          isHighlighted: false,
          isCollapsed: false,
          boldRanges: [],
          italicRanges: [],
          underlineRanges: [],
          createdAt: 1700000000,
          updatedAt: 1700000000,
          completedAt: null,
        },
      },
        ...["g1a1", "g1a", "g1b", "g2a", "g2"].map((id) => ({ type: "delete", id })),
      ]);
      requestAnimationFrame(tick);
    }),
  FOLDED,
);
/** Every LIVE row's first line after the fold: the swallowed nodes are gone — the HEAD's
 * own children included, which is the half that would show every folded line twice —
 * while the untouched ones stand. Ghost clones are excluded (the leave animation owns
 * those and is deliberately left to finish), as is the trailing "+" placeholder. */
const foldSurvivors = await gp.evaluate(() =>
  [...document.querySelectorAll(".node-row")]
    .filter(
      (r) => !r.closest(".collapse-ghosts") && !r.classList.contains("add-child-row"),
    )
    .map(
      (r) =>
        (
          r.querySelector(".node-text-wrap, .node-text-static")?.textContent ?? ""
        ).split("\n")[0],
    ),
);

/** The folded prompt as the engine actually laid it out: the exact text it kept, and for
 * every line the x/y of its first INK (the bullet's dash — a leading space has no glyph to
 * measure, and the dash's x IS the indent a reader sees). */
const folded = await gp.evaluate(() => {
  const row = document.querySelector(".node-row.kind-promptDraft");
  const el = row.querySelector(".node-text-static, .node-text-wrap");
  // Map global text offsets onto the run spans, so a styled fold measures the same way.
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  const parts = [];
  let total = 0;
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    parts.push({ node: n, start: total });
    total += n.data.length;
  }
  const text = parts.map((p) => p.node.data).join("");
  const rectAt = (i) => {
    const p = [...parts].reverse().find((q) => q.start <= i);
    const r = document.createRange();
    r.setStart(p.node, i - p.start);
    r.setEnd(p.node, i - p.start + 1);
    return r.getBoundingClientRect();
  };
  const lines = [];
  let off = 0;
  for (const line of text.split("\n")) {
    const ink = line.search(/\S/);
    const r = ink < 0 ? null : rectAt(off + ink);
    lines.push({ text: line, x: r ? +r.left.toFixed(2) : null, y: r ? +r.top.toFixed(2) : null });
    off += line.length + 1;
  }
  return {
    text,
    lines,
    panelH: +row.querySelector(".prompt-panel").getBoundingClientRect().height.toFixed(2),
    lineH: parseFloat(getComputedStyle(el).fontSize) * 1.35,
  };
});
await shot("fold-result", gp.locator(".app-body"));
/** The landing, read off the trace: the first row BELOW the fold has to absorb six rows
 * leaving AND the head growing into a six-line panel, and the head's new height only
 * reaches the virtualizer through its ResizeObserver. `settled` is the whole point — the
 * distance still to travel at the last frame that had `.rows-animating` on. Anything but
 * ~0 means the teardown fired first and the rest of the slide was a snap. */
const foldFinalY = foldTrace[foldTrace.length - 1].y;
const foldLastOn = [...foldTrace].reverse().find((f) => f.on);
const foldSlide = {
  frames: new Set(foldTrace.map((f) => f.y)).size,
  travel: +(foldTrace[0].y - foldFinalY).toFixed(1),
  maxStep: +Math.max(
    ...foldTrace.slice(1).map((f, i) => Math.abs(f.y - foldTrace[i].y)),
  ).toFixed(1),
  settled: foldLastOn ? +Math.abs(foldLastOn.y - foldFinalY).toFixed(2) : null,
};
const foldX = folded.lines.map((l) => l.x);
// Indent STEP per level, measured off the rendered dashes: depth 0 → 1 → 2.
const foldStep = [foldX[1] - foldX[0], foldX[2] - foldX[1]];

// ---- 9. Prompt templates + markdown in the prompt panel ----------------------
// Two features that meet in one gesture: the ⋯ menu's Prompt Templates submenu fills a
// prompt, and the panel renders what lands there as markdown.
//
// The menu itself is INVISIBLE here — it is a native NSMenu running AppKit's modal loop —
// so what is testable is the round trip either side of it: the invoke that opens it, and
// what the app does with the selection Rust routes back (staged with __PF_QA_EVENT).
// The menu's CONTENTS are `cargo test`'s job (`menus::tests`, and `platform::desktop`'s nsmenu tests), and the
// two suites meet on the action string `tpl-<id>`.
//
// Its own page and fixture: the sweep sections above anchor on "the last row" and on the
// empty background under the list, so the main fixture must not grow.
const MD_TEXT =
  "# New Feature: Discuss & Plan\n\n## Overall Goal\nDiscuss Forming a Development Plan\n\n" +
  "## Immediate Goal(s)\n" +
  "1. First, answer the questions raised above before sketching the plan and we will discuss.\n" +
  "2. Second, bring up concerns.\n\n- a bullet\n  - a nested bullet\n- 2024. That was the year";
const MD_NODES = [
  node("m1", null, 0, "before", "bulletPoint"),
  node("m2", null, 1024, MD_TEXT, "promptDraft"),
  // The control: prose with no marker anywhere must keep the FLAT one-span DOM the
  // editor has always built, which is what keeps the substitution fast path untouched.
  node("m3", null, 2048, "plain prose prompt, no markdown at all", "promptDraft"),
  // An EMPTY prompt — the one the ⋯ button used to delete out from under the menu.
  node("m4", null, 3072, "", "promptDraft"),
  // Ends in a NEWLINE — the trailing-line sentinel case, which is where the static/live
  // split has shipped bugs twice (21.6px on the main text, 17.7px on the note).
  node("m6", null, 4096, "# Title\n- item\n", "promptDraft"),
  // Completed: the strike + dim live on the WRAPPER, and block children have to inherit
  // them the way inline ones did.
  node("m7", null, 5120, "# Done\n- and dusted", "promptDraft", {
    isCompleted: true,
    completedAt: T,
  }),
  node("m5", null, 6144, "after", "bulletPoint"),
  // The EDITING control: the same text in a BULLET row. Markdown rendering is
  // prompt-only, so this is the same string at the same offsets rendered the old flat
  // way — anything the markdown row does differently to a keystroke is a defect.
  node("m8", null, 7168, "## a\n- b\n\nc", "promptDraft"),
  node("m9", null, 8192, "## a\n- b\n\nc", "bulletPoint"),
];

const mp = await b.newPage({
  // Narrow on purpose: the hanging indent only shows on a line long enough to WRAP, and
  // at a comfortable width the ordered item fits on one line and proves nothing. TALL
  // on purpose too: the outline is virtualized, so the editing-parity pair at the bottom
  // of the fixture has to be rendered to be typed into.
  viewport: { width: 700, height: 1400 },
  deviceScaleFactor: 2,
  colorScheme: "dark",
});
mp.on("pageerror", (e) => errors.push(String(e)));
mp.on("console", (m) => {
  if (m.type() === "error") errors.push(m.text());
});
await mp.addInitScript(tauriStub, {
  rev: 1,
  nodes: MD_NODES,
  canUndo: false,
  canRedo: false,
  // The template the editor section opens holds MD_TEXT — the same string prompt m2
  // does — so the two renderings can be compared line for line.
  templates: [{ id: "New-Feature-Discuss-Plan", name: "New Feature: Discuss & Plan", body: MD_TEXT, updatedAt: 1000 }],
});
await mp.addInitScript(() =>
  localStorage.setItem(
    "pf.win.main",
    JSON.stringify({
      collapsed: [],
      hideCompleted: false,
      fontSize: 16,
      drill: null,
      focusPaneExpanded: false,
      focusPaneLayout: "top",
      focusSidebarWidth: 260,
      focusTopHeight: "auto",
    }),
  ),
);
await mp.goto(URL_, { waitUntil: "domcontentloaded" });
await mp.waitForSelector(".node-row", { timeout: 15000 });
await mp.addStyleTag({ content: "html,body{background:#101014 !important}" });
await mp.waitForTimeout(300);

const mdRow = mp.locator(".node-row.kind-promptDraft").first();

/** Every rendered line of the markdown prompt: its box, the class that decides its
 * layout, the first ink's size/weight/colour, and — for a list item — the x its BODY
 * column starts at, which is the column a wrapped line has to come back to. */
const readLines = (sel) =>
  mp.evaluate((s) => {
    const host = document.querySelector(s);
    const rows = [...host.querySelectorAll(":scope > .md-line")];
    return rows.map((l) => {
      // A line is ONE block: its marker is the first inline span and its body the
      // rest, so the "body column" a wrapped line has to return to is the first
      // character AFTER the marker, not a separate box.
      const spans = [...l.querySelectorAll(":scope > span")];
      const mark = l.classList.contains("md-li") || /^#{1,3} /.test(l.textContent ?? "")
        ? spans[0]
        : null;
      const ink = spans[spans.length - 1] ?? null;
      const body = spans.length > 1 ? spans[1] : null;
      const cs = ink ? getComputedStyle(ink) : null;
      const r = l.getBoundingClientRect();
      return {
        cls: l.className,
        display: getComputedStyle(l).display,
        top: +r.top.toFixed(2),
        height: +r.height.toFixed(2),
        fontSize: cs ? parseFloat(cs.fontSize) : null,
        weight: cs ? cs.fontWeight : null,
        markColor: mark ? getComputedStyle(mark).color : null,
        bodyX: body ? +body.getBoundingClientRect().left.toFixed(2) : null,
      };
    });
  }, sel);

const mdStatic = await readLines(".node-row.kind-promptDraft .node-text-static");
const plainHtml = await mp.evaluate(() => {
  const rows = [...document.querySelectorAll(".node-row.kind-promptDraft")];
  const el = rows[1].querySelector(".node-text-static");
  return { html: el.innerHTML, hasMdLine: !!el.querySelector(".md-line") };
});
await shot("md-prompt", mp.locator(".app-body"));

/** The hanging indent, measured where it actually shows: an ordered item long enough to
 * wrap. Each visual line's first ink x comes from a Range over the body's text node —
 * `getClientRects` on the body returns its border box, not one rect per line. */
const hang = await mp.evaluate(() => {
  const li = [...document.querySelectorAll(".node-row.kind-promptDraft .md-line.md-li")].find(
    (l) => (l.textContent || "").startsWith("1. "),
  );
  const tn = [...li.querySelectorAll(":scope > span")][1].firstChild;
  const rg = document.createRange();
  const xs = [];
  for (let i = 0; i < tn.data.length; i++) {
    rg.setStart(tn, i);
    rg.setEnd(tn, i + 1);
    const r = rg.getBoundingClientRect();
    const last = xs[xs.length - 1];
    if (!last || Math.abs(last.y - r.top) > 5) xs.push({ y: +r.top.toFixed(1), x: +r.left.toFixed(2) });
  }
  return {
    lines: xs,
    bodyX: +[...li.querySelectorAll(":scope > span")][1].getBoundingClientRect().left.toFixed(2),
    markX: +li.querySelector(":scope > span").getBoundingClientRect().left.toFixed(2),
  };
});

/** Static vs live: focusing a row must not move one pixel of it. The documented failure
 * is a row that grows or shrinks on click (measured at 21.6px once, 17.7px on the note),
 * and mixed line heights are a fresh way to reproduce it. */
const boxOf = (sel) =>
  mp.evaluate((s) => {
    const r = document.querySelector(s).getBoundingClientRect();
    return { w: +r.width.toFixed(2), h: +r.height.toFixed(2) };
  }, sel);
const parityStatic = await boxOf(".node-row.kind-promptDraft .node-text-wrap");
const hugStatic = await boxOf(".node-row.kind-promptDraft .editor-hug");
await mdRow.locator(".node-text-wrap").click();
await mp.waitForTimeout(150);
const parityLive = await boxOf(".node-row.kind-promptDraft .node-editor");
const hugLive = await boxOf(".node-row.kind-promptDraft .editor-hug");
const mdLive = await readLines(".node-row.kind-promptDraft .node-editor");

/** The substitution fast path, measured by NODE IDENTITY — `isControlledByAutomation()`
 * turns real text replacement off in WebKit, so what is checkable is the mechanism it
 * needs: that our input handler did NOT `replaceChildren` under WebKit's feet between
 * its synchronous `input` dispatch and its own substitution pass.
 *
 * Two cases, and the second is what makes the first mean something. Typing INSIDE a
 * heading's body changes only that text node's data, the model agrees, `domMatchesRuns`
 * returns true and the node survives. Typing at a list marker's BOUNDARY does not:
 * `pointAtOffset` resolves that offset to the END of the marker span's text node (a
 * boundary belongs to the node before it), so WebKit types into the MARKER, the model
 * says the marker is still "- ", and the editor rebuilds. That is the honest rebuild
 * set — a marker-creating keystroke AND the first character typed at a marker boundary. */
const typeAt = async (pick, key) => {
  await mp.evaluate((f) => {
    const el = document.querySelector(".node-row.kind-promptDraft .node-editor");
    const line = [...el.querySelectorAll(".md-line")].find((l) =>
      (l.textContent || "").startsWith(f.starts),
    );
    const span = line.querySelectorAll(":scope > span")[f.span];
    const tn = span.firstChild;
    window.__probeNode = tn;
    const rg = document.createRange();
    rg.setStart(tn, f.offset < 0 ? tn.data.length : f.offset);
    rg.collapse(true);
    const s = getSelection();
    s.removeAllRanges();
    s.addRange(rg);
  }, pick);
  await mp.keyboard.type(key);
  await mp.waitForTimeout(80);
  return mp.evaluate(() => {
    const n = window.__probeNode;
    return { alive: !!n && n.isConnected, text: n ? n.data : null };
  });
};
// Mid-word in "Overall Goal", the heading's BODY span (span 1; span 0 is the "## ").
const typeInHeading = await typeAt({ starts: "## Overall Goal", span: 1, offset: 8 }, "X");
// The end of "- ", which is where model offset 2 resolves to.
const typeAfterMarker = await typeAt({ starts: "- a bullet", span: 0, offset: -1 }, "Y");
await mp.keyboard.press("Escape");
await mp.waitForTimeout(80);

/** The template round trip. The NSMenu is invisible, so: assert the ⋯ click fires the
 * invoke that opens it, then stage the selection Rust would route back and assert what
 * the app does with it. `tpl-<id>` is the string the cargo suite pins too. */
const emptyRow = mp.locator(".node-row.kind-promptDraft").nth(2);
// The PANEL, not the text: an empty prompt's `.node-text-wrap` is a zero-width
// inline-block, which Playwright will not click. The panel focuses the editor on any
// press in its blank space, which is how you would open an empty prompt by hand anyway.
await emptyRow.locator(".prompt-panel").click({ position: { x: 200, y: 12 } });
await mp.waitForTimeout(80);
await emptyRow.locator('.row-action[aria-label="Node menu"]').click();
// Long enough for the blur-prune's setTimeout(…, 0) to have fired if it were going to.
await mp.waitForTimeout(200);
const menuInvoke = await mp.evaluate(() => window.__PF_QA_CALLS.at(-1));
const pruneCalls = await mp.evaluate(() =>
  window.__PF_QA_CALLS.filter((c) => c.cmd === "delete_node").map((c) => c.args),
);

await mp.evaluate(() =>
  window.__PF_QA_EVENT("row-menu-action", {
    action: "tpl-New-Feature-Discuss-Plan",
    node: "m4",
  }),
);
await mp.waitForTimeout(120);
const applyInvoke = await mp.evaluate(() =>
  window.__PF_QA_CALLS.filter((c) => c.cmd === "apply_prompt_template").at(-1),
);
// The store answers with a delta; stage it, then read what the panel makes of it.
await mp.evaluate((text) => {
  const n = { id: "m4", parent: null, position: 3072, text, note: "", kind: "promptDraft",
    isCompleted: false, isHighlighted: false, isCollapsed: false,
    boldRanges: [], italicRanges: [], underlineRanges: [],
    createdAt: 1700000000, updatedAt: 1700000000, completedAt: null };
  window.__PF_QA_DELTA([{ type: "upsert", node: n }], "main");
}, MD_TEXT);
await mp.waitForTimeout(200);
const applied = await mp.evaluate(() => {
  const rows = [...document.querySelectorAll(".node-row.kind-promptDraft")];
  const row = rows[2];
  const el = row.querySelector(".node-editor, .node-text-static");
  const sel = getSelection();
  return {
    lines: el.querySelectorAll(".md-line").length,
    firstFontSize: parseFloat(getComputedStyle(el.querySelector(".md-line span")).fontSize),
    focused: !!row.querySelector(".node-editor"),
    caretAtStart:
      sel.rangeCount > 0 && sel.getRangeAt(0).collapsed
        ? sel.getRangeAt(0).startOffset === 0
        : null,
  };
});
await shot("md-template-applied", mp.locator(".app-body"));

/** The trailing-newline case, static vs live. A text ending in "\n" has one more
 * (empty) line than it has newlines, and the sentinel <br> is what gives that line a box
 * — get it wrong in only one of the two renderers and the row jumps on click, which is
 * the documented failure this pairing exists to catch. */
const nlRow = mp.locator(".node-row.kind-promptDraft").nth(3);
const nlStatic = await mp.evaluate(() => {
  const el = [...document.querySelectorAll(".node-row.kind-promptDraft")][3]
    .querySelector(".node-text-wrap");
  return { h: +el.getBoundingClientRect().height.toFixed(2), lines: el.querySelectorAll(".md-line").length };
});
await nlRow.locator(".prompt-panel").click({ position: { x: 200, y: 12 } });
await mp.waitForTimeout(150);
const nlLive = await mp.evaluate(() => {
  const el = [...document.querySelectorAll(".node-row.kind-promptDraft")][3]
    .querySelector(".node-editor");
  return { h: +el.getBoundingClientRect().height.toFixed(2), lines: el.querySelectorAll(".md-line").length };
});
await mp.keyboard.press("Escape");
await mp.waitForTimeout(100);

/** A completed prompt: the strike and the 0.55 dim are declared on the WRAPPER, and its
 * children are now block boxes rather than inline ones. */
const doneRow = await mp.evaluate(() => {
  const el = [...document.querySelectorAll(".node-row.kind-promptDraft")][4]
    .querySelector(".node-text-static");
  const cs = getComputedStyle(el);
  const ink = getComputedStyle(el.querySelector(".md-line span"));
  return {
    decoration: cs.textDecorationLine,
    opacity: +cs.opacity,
    // `text-decoration` is NOT inherited — a child's computed value is "none" while the
    // line still paints through it. What decides whether it does is the child's box:
    // CSS propagates a decoration into in-flow BLOCK-LEVEL descendants, and skips atomic
    // inlines and out-of-flow boxes. So the checkable claim is the box type.
    inFlowBlocks: [...el.querySelectorAll(".md-line")].every((l) => {
      const d = getComputedStyle(l);
      return (
        (d.display === "block" || d.display === "grid") &&
        d.position === "static" &&
        d.float === "none"
      );
    }),
    inkDecoration: ink.textDecorationLine,
    lines: el.querySelectorAll(".md-line").length,
  };
});

/** EDITING parity against a flat row holding the SAME text.
 *
 * Rendering each line as its own block makes WebKit treat it as a PARAGRAPH, and its
 * paragraph logic does not agree with a flat string carrying literal newlines. Measured
 * before the interception went in: Backspace at a blank-line start took BOTH newlines,
 * ⌥⌫ ate an extra line, ^H and ⌘⌫ lost one, ^D committed a phantom trailing newline, and
 * typing at a blank-line start consumed that line's own newline. A two-column grid for
 * the hanging indent additionally put a SECOND caret position at one model offset, so an
 * ArrowRight was silently swallowed at every list marker.
 *
 * The bullet row is the control: same string, same offsets, flat DOM. */
const PARITY_TEXT = "## a\n- b\n\nc";
const parityRow = (md) =>
  md
    ? mp.locator(".node-row.kind-promptDraft").nth(5)
    : mp.locator(".node-row.kind-bulletPoint").nth(2);
/** Click the first glyph, ArrowRight `k` times, then run `keys`; report the text sent. */
async function parityRun(md, k, keys) {
  await mp.keyboard.press("Escape");
  await mp.waitForTimeout(50);
  const box = await parityRow(md).evaluate((row) => {
    const el = row.querySelector(".node-text-static, .node-editor");
    const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    const n = w.nextNode();
    const rg = document.createRange();
    rg.setStart(n, 0);
    rg.setEnd(n, 1);
    const r = rg.getBoundingClientRect();
    return { x: r.left + 1, y: r.top + r.height / 2 };
  });
  await mp.mouse.click(box.x, box.y);
  await mp.waitForTimeout(70);
  for (let j = 0; j < k; j++) await mp.keyboard.press("ArrowRight");
  for (const key of keys) {
    if (key.length === 1) await mp.keyboard.type(key);
    else await mp.keyboard.press(key);
  }
  await mp.waitForTimeout(90);
  return mp.evaluate(() => window.__PF_QA_CALLS.filter((c) => c.cmd === "set_text").at(-1)?.args?.text ?? null);
}
const PARITY_CASES = [
  ["Backspace at a blank-line start", 9, ["Backspace"]],
  ["typing at a blank-line start", 9, ["X"]],
  ["⌥⌫ just after a list marker", 7, ["Alt+Backspace"]],
  ["^H at a blank-line start", 9, ["Control+h"]],
  ["⌘⌫ at a line start", 5, ["Meta+Backspace"]],
  ["ArrowRight past a list marker, then type", 8, ["X"]],
];
const parity = [];
for (const [name, k, keys] of PARITY_CASES) {
  const a = await parityRun(true, k, keys);
  const b = await parityRun(false, k, keys);
  parity.push({ name, md: a, flat: b, same: a === b });
}

/** Tab / ⇧Tab on a prompt's LIST line nests the bullet in the TEXT; anywhere else in a
 * prompt it still indents the NODE, which is what the outline gesture means. Driven
 * through the real editor: the invoke that comes back says which of the two happened. */
const tabRow = () => mp.locator(".node-row.kind-promptDraft").nth(5); // "## a\n- b\n\nc"
async function tabAt(k, keys) {
  await mp.keyboard.press("Escape");
  await mp.waitForTimeout(50);
  const box = await tabRow().evaluate((row) => {
    const el = row.querySelector(".node-text-static, .node-editor");
    const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    const n = w.nextNode();
    const rg = document.createRange();
    rg.setStart(n, 0);
    rg.setEnd(n, 1);
    const r = rg.getBoundingClientRect();
    return { x: r.left + 1, y: r.top + r.height / 2 };
  });
  await mp.mouse.click(box.x, box.y);
  await mp.waitForTimeout(70);
  for (let j = 0; j < k; j++) await mp.keyboard.press("ArrowRight");
  for (const key of keys) await mp.keyboard.press(key);
  await mp.waitForTimeout(110);
  return mp.evaluate(() => {
    const c = window.__PF_QA_CALLS.at(-1);
    return { cmd: c?.cmd, text: c?.args?.text ?? null };
  });
}
// Offset 7 is inside "- b"; offset 2 is inside the "## a" heading.
const tabOnList = await tabAt(7, ["Tab"]);
const tabTwice = await tabAt(7, ["Tab", "Tab"]);
const untabOnList = await tabAt(7, ["Tab", "Shift+Tab"]);
const untabAtMargin = await tabAt(7, ["Shift+Tab"]);
const tabOnHeading = await tabAt(2, ["Tab"]);

/** Enter on a bulleted line carries the bullet; on an EMPTY one it ends the list.
 * "## a\n- b\n\nc": offset 8 is the END of "- b", 7 is between its marker and its "b",
 * and 3 is just past the heading's "## ". */
const enterOnBullet = await tabAt(8, ["Enter"]);
const enterThenType = await tabAt(8, ["Enter", "z"]);
const enterOnEmptyBullet = await tabAt(8, ["Enter", "Enter"]);
const enterKeepsIndent = await tabAt(8, ["Tab", "Enter", "z"]);
const enterOnHeading = await tabAt(3, ["Enter"]);
const enterMidItem = await tabAt(7, ["Enter"]);

/** The template editor (TopBar ▸ Templates). The dropdown is a native NSMenu, invisible
 * here like the ⋯ one, so the testable halves are the invoke the button fires and what
 * the app does with the selection Rust routes back (`templates-menu-action`, staged with
 * __PF_QA_EVENT). The table itself — seeding, save/update/delete, validation, the menu's
 * contents — is `cargo test`'s (`templates::tests`); the suites meet at the command names
 * `{id, name, body, updatedAt}` rows and the save's `{status, template}` answer.
 *
 * What only the engine can answer is the point of the feature: that the editor renders a
 * template EXACTLY as the prompt it will become, so the template under edit is MD_TEXT —
 * the same string prompt m2 holds — and the two DOMs are compared line by line. */
const tplCalls = (cmd) =>
  mp.evaluate((c) => window.__PF_QA_CALLS.filter((x) => x.cmd === c), cmd);
/** Questions asked through the dialog plugin — the only way the app may ask (lib/confirm.ts). */
const dialogCount = () => mp.evaluate(() => (window.__PF_QA_DIALOGS ?? []).length);
/** Browser-NATIVE dialogs: `window.confirm` / `alert`. The app must raise none — in the real
 * app `window.confirm` is async and never waited for, which is the bug this replaced. */
const tplDialogs = [];
mp.on("dialog", (d) => {
  tplDialogs.push(d.message());
  // Accepted only when a step arms it; otherwise dismissed, i.e. "keep editing".
  if (mp.__acceptNextDialog) {
    mp.__acceptNextDialog = false;
    void d.accept();
  } else void d.dismiss();
});
await mp.keyboard.press("Escape");
await mp.waitForTimeout(60);
const tplButton = mp.locator('.topbar-right button[aria-label="Templates"]');
const tplButtonInfo = await tplButton.evaluate((btn) => {
  const right = [...btn.parentElement.querySelectorAll("button")].map(
    (b) => b.getAttribute("aria-label") ?? b.getAttribute("title"),
  );
  return { order: right, svg: !!btn.querySelector("svg") };
});
await shot("topbar-templates", mp.locator(".topbar-right"));
await tplButton.click();
await mp.waitForTimeout(80);
const tplPopup = (await tplCalls("popup_templates_menu")).at(-1);
const tplButtonRect = await tplButton.evaluate((b) => {
  const r = b.getBoundingClientRect();
  return { left: r.left, bottom: r.bottom };
});

const openTpl = async (action) => {
  await mp.evaluate((a) => window.__PF_QA_EVENT("templates-menu-action", { action: a }), action);
  await mp.waitForSelector(".tpl-sheet", { timeout: 5000 });
  await mp.waitForTimeout(150);
};
/** The editor's model text, read the way the app reads it: the serializer's rules are
 * not reachable from here, so this mirrors its one load-bearing case — the sentinel <br>
 * is not a newline. */
const tplText = () =>
  mp.evaluate(() => {
    const el = document.querySelector(".tpl-editor");
    let out = "";
    const walk = (n) => {
      if (n.nodeType === 3) out += n.nodeValue;
      else if (n.nodeName === "BR") {
        if (!n.hasAttribute("data-pf-sentinel")) out += "\n";
      } else n.childNodes.forEach(walk);
    };
    el.childNodes.forEach(walk);
    return out;
  });

await openTpl("edit-New-Feature-Discuss-Plan");
const tplClockAtOpen = await mp.evaluate(() => window.__PF_QA_TPL_CLOCK);
const tplOpened = await mp.evaluate(() => {
  const sel = getSelection();
  const ed = document.querySelector(".tpl-editor");
  return {
    title: document.querySelector("#tpl-sheet-title")?.textContent,
    name: document.querySelector(".tpl-name")?.value,
    focused: document.activeElement === ed,
    caretAtStart:
      sel.rangeCount > 0 && sel.getRangeAt(0).collapsed && ed.contains(sel.anchorNode)
        ? (() => {
            const r = document.createRange();
            r.setStart(ed, 0);
            r.setEnd(sel.anchorNode, sel.anchorOffset);
            return r.toString().length === 0;
          })()
        : null,
    deleteShown: [...document.querySelectorAll(".tpl-btn")].some((b) => b.textContent.startsWith("Delete")),
  };
});
const tplOpenedText = await tplText();
/** Line-by-line signature: the class that decides layout, the measured hang, and every
 * run's text, resolved size, weight and colour. The two renderers write their inline
 * styles differently (React vs the imperative builder), so compare what they RESOLVE to. */
const lineSig = (sel) =>
  mp.evaluate((s) => {
    const host = document.querySelector(s);
    return [...host.querySelectorAll(":scope > .md-line")].map((l) => ({
      cls: l.className,
      hang: l.style.getPropertyValue("--md-hang"),
      runs: [...l.querySelectorAll(":scope > span")].map((sp) => {
        const cs = getComputedStyle(sp);
        return [sp.textContent, cs.fontSize, cs.fontWeight, cs.color];
      }),
    }));
  }, sel);
const tplSig = await lineSig(".tpl-editor");
// m2, the first prompt row, unfocused — the sheet took focus when it opened.
const promptSig = await lineSig(".node-row.kind-promptDraft .md-root");
const tplMetrics = await mp.evaluate(() => {
  const lines = [...document.querySelectorAll(".tpl-editor > .md-line")];
  const h = (i) => +lines[i].getBoundingClientRect().height.toFixed(2);
  const ed = document.querySelector(".tpl-editor");
  return { lines: lines.length, h1: h(0), plain: h(3), lineHeight: getComputedStyle(ed).lineHeight };
});
await shot("template-editor", mp.locator(".tpl-sheet"));

/** Editing: the prompt's own rules, and an undo that is the FIELD's. Cmd+↓ is the end of
 * the text, which is the end of a bullet line ("- 2024. That was the year"). */
const undoBefore = (await tplCalls("undo")).length;
await mp.keyboard.press("Meta+ArrowDown");
await mp.keyboard.press("Enter");
await mp.waitForTimeout(60);
const tplAfterEnter = await tplText();
await mp.keyboard.type("new item");
await mp.waitForTimeout(60);
const tplAfterType = await tplText();
await mp.keyboard.press("Meta+z");
await mp.waitForTimeout(60);
const tplUndo1 = await tplText();
await mp.keyboard.press("Meta+z");
await mp.waitForTimeout(60);
const tplUndo2 = await tplText();
await mp.keyboard.press("Meta+Shift+z");
await mp.waitForTimeout(60);
const tplRedo = await tplText();
// ⌘Z from the NAME field: its own undo, never the outline's.
await mp.locator(".tpl-name").click();
await mp.keyboard.press("Meta+z");
await mp.waitForTimeout(60);
const undoAfter = (await tplCalls("undo")).length;
// Escape on a DIRTY sheet asks first; dismissing the question keeps the sheet.
const dialogsBefore = await dialogCount();
await mp.keyboard.press("Escape");
await mp.waitForTimeout(80);
const tplDirtyEscape = {
  asked: (await dialogCount()) === dialogsBefore + 1,
  stillOpen: (await mp.locator(".tpl-sheet").count()) === 1,
};
// Save sends what is in the fields, under the id it was opened with, and closes.
await mp.locator(".tpl-btn-primary").click();
await mp.waitForTimeout(150);
const tplSave = (await tplCalls("save_prompt_template")).at(-1);
const tplClosedAfterSave = (await mp.locator(".tpl-sheet").count()) === 0;

/** A NEW template: empty fields, the name focused, Create dead until both are filled. */
await openTpl("new");
const tplNew = await mp.evaluate(() => ({
  title: document.querySelector("#tpl-sheet-title")?.textContent,
  nameFocused: document.activeElement === document.querySelector(".tpl-name"),
  placeholder: !!document.querySelector(".tpl-placeholder"),
  createDisabled: document.querySelector(".tpl-btn-primary").disabled,
  createLabel: document.querySelector(".tpl-btn-primary").textContent,
  deleteShown: [...document.querySelectorAll(".tpl-btn")].some((b) => b.textContent.startsWith("Delete")),
}));
await mp.keyboard.type("Launch Checklist");
const tplNameOnly = await mp.evaluate(() => document.querySelector(".tpl-btn-primary").disabled);
// Enter in the name moves on to the body.
await mp.keyboard.press("Enter");
await mp.waitForTimeout(40);
await mp.keyboard.type("# Launch");
await mp.keyboard.press("Enter");
await mp.keyboard.type("- ship it");
await mp.waitForTimeout(80);
const tplNewBody = await mp.evaluate(() => {
  const lines = [...document.querySelectorAll(".tpl-editor > .md-line")];
  return {
    lines: lines.map((l) => l.className),
    h1Size: lines[0] ? parseFloat(getComputedStyle(lines[0].querySelector("span")).fontSize) : null,
    placeholder: !!document.querySelector(".tpl-placeholder"),
    createDisabled: document.querySelector(".tpl-btn-primary").disabled,
  };
});
await shot("template-editor-new", mp.locator(".tpl-sheet"));
// ⌘S saves, like the button.
await mp.keyboard.press("Meta+s");
await mp.waitForTimeout(150);
const tplCreate = (await tplCalls("save_prompt_template")).at(-1);
const tplClosedAfterCreate = (await mp.locator(".tpl-sheet").count()) === 0;

/** A CLEAN sheet closes on Escape without asking; Delete asks, then deletes by id. */
await openTpl("edit-New-Feature-Discuss-Plan");
const dialogsBeforeClean = await dialogCount();
await mp.keyboard.press("Escape");
await mp.waitForTimeout(80);
const tplCleanEscape = {
  asked: (await dialogCount()) !== dialogsBeforeClean,
  closed: (await mp.locator(".tpl-sheet").count()) === 0,
};
await openTpl("edit-New-Feature-Discuss-Plan");
// Delete asks; Cancel deletes NOTHING and keeps the sheet (the bug: it deleted anyway).
const tplDeleteAsk0 = await dialogCount();
await mp.locator(".tpl-btn-danger").click();
await mp.waitForTimeout(150);
const tplDeleteCancelled = {
  asked: (await dialogCount()) === tplDeleteAsk0 + 1,
  deletes: (await tplCalls("delete_prompt_template")).length,
  open: (await mp.locator(".tpl-sheet").count()) === 1,
};
await mp.evaluate(() => {
  window.__PF_QA_ACCEPT_NEXT = true;
});
await mp.locator(".tpl-btn-danger").click();
await mp.waitForTimeout(150);
const tplDelete = (await tplCalls("delete_prompt_template")).at(-1);
const tplClosedAfterDelete = (await mp.locator(".tpl-sheet").count()) === 0;

/** An UNEDITED Save sends nothing and just closes — by the button, by ⌘S and by ⌘Enter,
 * the natural ways to dismiss the sheet. Sending the text it opened with would stamp it NOW
 * and revert an edit made elsewhere while the sheet was up, with nobody having typed a
 * thing. */
const savesBeforeNoop = (await tplCalls("save_prompt_template")).length;
await openTpl("edit-New-Feature-Discuss-Plan");
await mp.locator(".tpl-btn-primary").click();
await mp.waitForTimeout(150);
const tplNoop = {
  sent: (await tplCalls("save_prompt_template")).length - savesBeforeNoop,
  closed: (await mp.locator(".tpl-sheet").count()) === 0,
};
await openTpl("edit-New-Feature-Discuss-Plan");
await mp.keyboard.press("Meta+s");
await mp.waitForTimeout(150);
const tplNoopKey = {
  sent: (await tplCalls("save_prompt_template")).length - savesBeforeNoop,
  closed: (await mp.locator(".tpl-sheet").count()) === 0,
};
await openTpl("edit-New-Feature-Discuss-Plan");
await mp.keyboard.press("Meta+Enter");
await mp.waitForTimeout(150);
const tplNoopEnter = {
  sent: (await tplCalls("save_prompt_template")).length - savesBeforeNoop,
  closed: (await mp.locator(".tpl-sheet").count()) === 0,
};

/** A save over a row that moved on since the sheet opened: the stored clock is moved one
 * past the one the sheet opened on, the stub answers `conflict` by the store's own rule
 * (base older than stored), and the sheet shows a calm notice — not an error — keeps the
 * edit, and stays open. A save that re-read the row first would carry the NEWER clock, not
 * conflict, and close. (The store half, that nothing is written, is `cargo test`'s.) */
await openTpl("edit-New-Feature-Discuss-Plan");
const tplConflictOpenClock = await mp.evaluate(() => window.__PF_QA_TPL_CLOCK);
await mp.keyboard.press("Meta+ArrowDown");
await mp.keyboard.type(" (mine)");
await mp.evaluate((c) => {
  window.__PF_QA_TPL_STORED = c + 1;
}, tplConflictOpenClock);
await mp.keyboard.press("Meta+s");
await mp.waitForTimeout(150);
const tplConflictCall = (await tplCalls("save_prompt_template")).at(-1);
const tplConflict = await mp.evaluate(() => {
  const n = document.querySelector(".tpl-notice");
  const cs = n && getComputedStyle(n);
  const p = cs ? [cs.paddingTop, cs.paddingRight, cs.paddingBottom, cs.paddingLeft] : [];
  return {
    notice: n?.textContent ?? null,
    role: n?.getAttribute("role") ?? null,
    error: !!document.querySelector(".tpl-error"),
    open: !!document.querySelector(".tpl-sheet"),
    padding: p,
    paddingEqual: p.length === 4 && new Set(p).size === 1 && p[0] !== "0px",
  };
});
// (Read only if the sheet survived: a sheet that closed on a conflict is the failure.)
const tplConflictText = tplConflict.open ? await tplText() : null;
if (tplConflict.open) {
  await shot("template-editor-conflict", mp.locator(".tpl-sheet"));
  // The edit is unsaved, so Escape asks first (through the dialog plugin) — say yes.
  await mp.evaluate(() => {
    window.__PF_QA_ACCEPT_NEXT = true;
  });
  await mp.keyboard.press("Escape");
  await mp.waitForTimeout(100);
}
const tplClosedAfterConflict = (await mp.locator(".tpl-sheet").count()) === 0;
await mp.evaluate(() => {
  window.__PF_QA_TPL_STORED = undefined;
});

/** House rule: every padded box in the sheet is padded equally on all four sides — read
 * as COMPUTED padding, never the class list. */
await openTpl("edit-New-Feature-Discuss-Plan");
const tplPadding = await mp.evaluate(() =>
  [".tpl-backdrop", ".tpl-sheet", ".tpl-name", ".tpl-body", ".tpl-btn", ".tpl-btn-primary"].map(
    (s) => {
      const cs = getComputedStyle(document.querySelector(s));
      const p = [cs.paddingTop, cs.paddingRight, cs.paddingBottom, cs.paddingLeft];
      return { s, p, equal: new Set(p).size === 1 && p[0] !== "0px" };
    },
  ),
);
// Leave it closed for the sections after this one.
await mp.keyboard.press("Escape");
await mp.waitForTimeout(80);

// ---- 10. Focus pane: the STAGE selector -------------------------------------
// Each pinned row ends in Planning ▸ Building ▸ Testing ▸ Deploying, and the lit fill
// SLIDES to the clicked stage. The second segment is a SLOT holding two stages: clicking it
// while it is lit flips Building ⇄ Executing, and the fill neither moves nor resizes. The store half (one undo step, the structure clock, no
// inheritance on split, export) is `cargo test`'s; the two meet at `set_stage {node,
// stage}`. What only the engine can answer is all here: that the fill is ONE element
// sitting exactly on the current cell at rest, that a click does NOT move it (the UI shows
// store state only — the stub records the command and applies nothing), that the delta
// coming back makes it TRAVEL with the --stage-anim clock rather than jump, that it never
// slides in on mount, that hover is instant-in/fade-out, and that the sidebar dock wraps
// the bar into 2×2 rather than truncating it. Its own page and fixture, like 5–9.
const STAGE_NODES = placePinned([
  node("st1", null, 0, "Ship the stage selector", "checkbox", {
    isHighlighted: true,
    note: "Bullet Note Here",
  }),
  node("st1a", "st1", 0, "Write the CSS", "checkbox"),
  node("st2", null, 1024, "Already testing", "checkbox", {
    isHighlighted: true,
    stage: "testing",
  }),
  node("st3", null, 2048, "Out for deploy", "bulletPoint", {
    isHighlighted: true,
    stage: "deploying",
  }),
  // NOT pinned, but staged: a node keeps its stage while it is out of the pane, and
  // shows it — without sliding in — the moment it is pinned. It is at the slot's SECOND
  // stage, so it is also the case that reads "Executing" rather than the default.
  node("st4", null, 3072, "Staged while unpinned", "checkbox", { stage: "executing" }),
]);
const stRec = Object.fromEntries(STAGE_NODES.map((n) => [n.id, n]));
const sp = await b.newPage({
  viewport: { width: 1000, height: 700 },
  deviceScaleFactor: 2,
  colorScheme: "dark",
});
sp.on("pageerror", (e) => errors.push(String(e)));
sp.on("console", (m) => {
  if (m.type() === "error") errors.push(m.text());
});
await sp.addInitScript(tauriStub, { rev: 1, nodes: STAGE_NODES, canUndo: false, canRedo: false });
// The dock switcher on, as for the focus pane section: this one walks both docks too.
await sp.addInitScript(
  (seed) => {
    localStorage.setItem("pf.win.main", JSON.stringify(seed.win));
    localStorage.setItem("pf.focusDockSwitcher", "1");
  },
  {
    win: {
      collapsed: [],
      hideCompleted: false,
      fontSize: 16,
      drill: null,
      focusPaneExpanded: true,
      focusPaneLayout: "top",
      // The dock's real default, so the 2×2 check below is the layout people get.
      focusSidebarWidth: 280,
      focusTopHeight: "auto",
    },
  },
);
await sp.goto(URL_, { waitUntil: "domcontentloaded" });
await sp.waitForSelector(".focus-stage-track", { timeout: 15000 });
await sp.addStyleTag({ content: "html,body{background:#151515 !important}" });
await sp.waitForTimeout(450); // past the pane's open animation

/** Every stage bar as laid out: each cell's box relative to its track (so one row vs 2×2
 * is a matter of how many distinct x/y there are), which label is SHOWING and whether it
 * is clipped, and the thumb's VISUAL box — getBoundingClientRect includes the transform,
 * so this is where the fill actually paints, not where its layout box sits. */
const stageBars = () =>
  sp.evaluate(() =>
    [...document.querySelectorAll(".focus-row")].map((row) => {
      const track = row.querySelector(".focus-stage-track");
      const tr = track.getBoundingClientRect();
      const thumbEl = track.querySelector(".focus-stage-thumb");
      const th = thumbEl.getBoundingClientRect();
      const title = row.querySelector(".focus-title").getBoundingClientRect();
      const r2 = (v) => +v.toFixed(2);
      return {
        title: row.querySelector(".focus-title").textContent,
        alignedWithTitle: r2(tr.left - title.left),
        track: { w: r2(tr.width), h: r2(tr.height) },
        thumb: { x: r2(th.left - tr.left), y: r2(th.top - tr.top), w: r2(th.width), h: r2(th.height) },
        running: thumbEl.getAnimations().length,
        cells: [...track.querySelectorAll(".focus-stage")].map((btn) => {
          const r = btn.getBoundingClientRect();
          const label = [...btn.children].find((c) => getComputedStyle(c).display !== "none");
          return {
            x: r2(r.left - tr.left),
            y: r2(r.top - tr.top),
            w: r2(r.width),
            h: r2(r.height),
            text: label.textContent,
            clipped: label.scrollWidth > label.clientWidth,
            ellipsis: getComputedStyle(label).textOverflow === "ellipsis",
            current: btn.classList.contains("current"),
            checked: btn.getAttribute("aria-checked") === "true",
            color: getComputedStyle(btn).color,
          };
        }),
      };
    }),
  );
/** The report's `eq`, which is declared after this section runs. */
const near = (a, b, tol = 0.6) => Math.abs(a - b) <= tol;
const alphaOf = (c) => {
  const m = /^rgba?\(([^)]+)\)$/.exec(c ?? "");
  if (!m) return null;
  const parts = m[1].split(",").map((x) => parseFloat(x));
  return parts.length === 4 ? parts[3] : 1;
};
/** The bar is in the shape it claims: `cols` distinct x, `rows` distinct y, equal cells,
 * exactly one current cell that is also the one aria-checked, the fill sitting EXACTLY on
 * it, no label clipped (or, at the dock's last-resort width, clipped only behind a real
 * ellipsis), and the current label brighter than every other. Read it with the pointer
 * OFF the bar and the label fades settled, or the colour clause measures a hover or a
 * fade in flight. */
const barOk = (bar, stageIdx, cols, rows, clipOk = false) => {
  const xs = new Set(bar.cells.map((c) => Math.round(c.x)));
  const ys = new Set(bar.cells.map((c) => Math.round(c.y)));
  const cur = bar.cells[stageIdx];
  const others = bar.cells.filter((_, i) => i !== stageIdx);
  return (
    xs.size === cols &&
    ys.size === rows &&
    bar.cells.every((c) => near(c.w, cur.w) && near(c.h, cur.h)) &&
    bar.cells.filter((c) => c.current).length === 1 &&
    cur.current &&
    cur.checked &&
    near(bar.thumb.x, cur.x) &&
    near(bar.thumb.y, cur.y) &&
    near(bar.thumb.w, cur.w) &&
    near(bar.thumb.h, cur.h) &&
    bar.cells.every((c) => !c.clipped || (clipOk && c.ellipsis)) &&
    others.every((c) => alphaOf(c.color) < alphaOf(cur.color) - 0.2)
  );
};
const stageCalls = () =>
  sp.evaluate(() => window.__PF_QA_CALLS.filter((c) => c.cmd === "set_stage").map((c) => c.args));
const barBtn = (row, label) =>
  sp.locator(".focus-row").nth(row).locator(`.focus-stage[aria-label="${label}"]`);
/** Land a stage on the tree as the store would and sample the slide it causes: pause the
 * thumb's transition and scrub it, so the samples are exact rather than whatever real time
 * a screenshot or a rAF happened to land on. Returns the fill's (x, y) per 20ms. */
const stageSlide = (row, id, stage, origin, shotAt = null) =>
  sp.evaluate(
    async ({ row, n, origin, shotAt }) => {
      window.__PF_QA_DELTA([{ type: "upsert", node: n }], origin);
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const track = document.querySelectorAll(".focus-row")[row].querySelector(".focus-stage-track");
      const thumb = track.querySelector(".focus-stage-thumb");
      const anims = thumb.getAnimations();
      anims.forEach((a) => a.pause());
      const tr = track.getBoundingClientRect();
      const t = anims[0]?.effect.getTiming();
      const frames = [];
      for (let ms = 0; ms <= (t?.duration ?? 0); ms += 20) {
        anims.forEach((a) => (a.currentTime = ms));
        const r = thumb.getBoundingClientRect();
        frames.push({ ms, x: +(r.left - tr.left).toFixed(2), y: +(r.top - tr.top).toFixed(2) });
      }
      // Optionally leave it paused mid-flight for a screenshot of the travelling fill.
      // Otherwise settle EVERYTHING — the labels' own 200ms colour fades too, which run in
      // real time and would otherwise still be mid-fade when the next check reads them.
      if (shotAt != null) anims.forEach((a) => (a.currentTime = shotAt));
      else document.getAnimations().forEach((a) => a.finish());
      return {
        count: anims.length,
        prop: anims[0]?.transitionProperty ?? null,
        dur: t?.duration ?? null,
        frames,
      };
    },
    { row, n: { ...stRec[id], isHighlighted: true, stage }, origin, shotAt },
  );
const monotone = (vs) =>
  vs.every((v, i) => i === 0 || v >= vs[i - 1] - 0.01) ||
  vs.every((v, i) => i === 0 || v <= vs[i - 1] + 0.01);

/** The handle's and the disc's vertical centres relative to the TITLE's, per row. They
 * used to centre on the whole row, which the stage bar made tall enough to put the disc
 * beside the note instead of the name it numbers. */
const leadOffsets = () =>
  sp.evaluate(() =>
    [...document.querySelectorAll(".focus-row")].map((row) => {
      const mid = (el) => {
        const r = el.getBoundingClientRect();
        return r.top + r.height / 2;
      };
      const t = mid(row.querySelector(".focus-title"));
      return {
        disc: +(mid(row.querySelector(".focus-index")) - t).toFixed(2),
        handle: +(mid(row.querySelector(".focus-handle")) - t).toFixed(2),
      };
    }),
  );
const stRest = await stageBars();
const leadTop = await leadOffsets();
await shot("focus-stages-top", sp.locator(".focus-pane-shell"));

// Focus an OUTLINE editor first, so the click below can prove it leaves the caret alone.
await sp.locator(".node-row", { hasText: "Out for deploy" }).first().locator(".node-text-static").click();
await sp.waitForTimeout(150);
const editingBefore = await sp.evaluate(() => document.activeElement?.closest(".node-row")?.textContent ?? null);
await barBtn(0, "Building").click();
await sp.waitForTimeout(150);
const editingAfterClick = await sp.evaluate(() => document.activeElement?.closest(".node-row")?.textContent ?? null);
await sp.mouse.move(5, 690); // off the bar, so the colour clause isn't reading a hover
await sp.waitForTimeout(260);
const stClick = {
  calls: await stageCalls(),
  // Nothing moves until the store answers: the stub applies nothing, so the fill must
  // still be on Planning — any movement here would be a local, un-synced mutation.
  barAfterClick: (await stageBars())[0],
  editingAfter: editingAfterClick,
};
// The answer arrives as this window's own delta, and the fill travels one cell.
const slideOwn = await stageSlide(0, "st1", "building", "main");
const stAfterOwn = (await stageBars())[0];
// Clicking a lit ONE-stage segment costs nothing — not even an invoke. (Row 1 is Testing.)
await barBtn(1, "Testing").click();
await sp.mouse.move(5, 690);
await sp.waitForTimeout(100);
const callsAfterReclick = (await stageCalls()).length;
// The lit segment says whether clicking it again does anything.
const litCursors = await sp.evaluate(() => {
  const cur = (row) =>
    getComputedStyle(document.querySelectorAll(".focus-row")[row].querySelector(".focus-stage.current")).cursor;
  return { cycling: cur(0), single: cur(1) };
});
// Clicking the LIT Building segment flips it to Executing: the same slot, so the fill must
// not travel, resize or even start a transition — only the label swaps. Then back again.
const stageFlip = async (label, to) => {
  const before = (await stageCalls()).length;
  await barBtn(0, label).click();
  await sp.mouse.move(5, 690);
  await sp.waitForTimeout(100);
  const calls = (await stageCalls()).slice(before);
  const slide = await stageSlide(0, "st1", to, "main");
  return { calls, slide, bar: (await stageBars())[0] };
};
const flipTo = await stageFlip("Building", "executing");
const flipBack = await stageFlip("Executing", "building");
// From ANOTHER window (or ⌘Z — the same delta path): two cells, same clock.
const slidePeer = await stageSlide(0, "st1", "deploying", "w1", 100);
await shot("focus-stages-midslide", sp.locator(".focus-row").first());
await sp.evaluate(() =>
  document.querySelectorAll(".focus-stage-thumb").forEach((t) => t.getAnimations().forEach((a) => a.finish())),
);

// Hover: the row-hover rule, read as COMPUTED durations in both states — "it lights up on
// hover" passes for a symmetric fade, a jump-cut and the right thing alike.
const hoverBtn = barBtn(1, "Planning");
const hb = await hoverBtn.boundingBox();
await sp.mouse.move(hb.x + hb.width / 2, hb.y + hb.height / 2);
await sp.waitForTimeout(50);
const hoverIn = await hoverBtn.evaluate((el) => ({
  dur: getComputedStyle(el).transitionDuration,
  color: getComputedStyle(el).color,
}));
await sp.mouse.move(5, 690);
await sp.waitForTimeout(50);
const hoverOut = await hoverBtn.evaluate((el) => getComputedStyle(el).transitionDuration);

// The Building/Executing choice OUTLIVES the slot. The store records it on the node
// (`prefersExecuting`, set by `set_stage` — cargo's `the_building_slot_remembers_its_last_
// choice`); staged here as that test's literals, the UI must read it back: at Testing having
// left Executing, the second segment still says Executing and a click lands there.
const remember = async (stage, prefersExecuting) => {
  await sp.evaluate((n) => window.__PF_QA_DELTA([{ type: "upsert", node: n }]), {
    ...stRec.st1,
    isHighlighted: true,
    stage,
    prefersExecuting,
  });
  await sp.waitForTimeout(30);
  await sp.evaluate(() => document.getAnimations().forEach((a) => a.finish()));
  return (await stageBars())[0];
};
const remembered = await remember("testing", true);
const rememberCallMark = (await stageCalls()).length;
// By POSITION, not label: the label is what's under test, and a wrong one should fail the
// check below rather than leave nothing to click.
await sp.locator(".focus-row").first().locator(".focus-stage").nth(1).click();
await sp.mouse.move(5, 690);
await sp.waitForTimeout(260);
const rememberedClick = (await stageCalls()).slice(rememberCallMark);
const rememberedAfterClick = (await stageBars())[0];
// …and once Building is the last choice again, it reads Building. (This is also st1's
// state before the block — Deploying, nothing remembered — which the checks below assume.)
const forgotten = await remember("deploying", false);

// Pinning a node that was staged while unpinned: its row arrives at THAT stage, with the
// fill already in place — no slide in from Planning.
await sp.evaluate((n) => window.__PF_QA_DELTA([{ type: "upsert", node: n }]), {
  ...stRec.st4,
  isHighlighted: true,
});
await sp.waitForTimeout(80);
const stPinned = (await stageBars()).find((b) => b.title === "Staged while unpinned");

// Sidebar dock at its default 280px: the bar is too narrow for one row and wraps into
// 2×2 with the FULL words, and the switch itself slides nothing. (That last check passes
// with or without the `.no-anim` suppression today — this WebKit starts no transition
// across the switch commit — so it pins the OUTCOME, not the clause. The resize drags
// below are the ones that fail without their `.resizing` clause.)
await sp.locator('button[aria-label="Switch focus pane layout"]').click();
await sp.waitForTimeout(30);
const runningAfterSwitch = (await stageBars()).reduce((n, b) => n + b.running, 0);
await sp.waitForTimeout(450);
const stSidebar = await stageBars();
const leadSidebar = await leadOffsets();
await shot("focus-stages-sidebar", sp.locator(".focus-pane-shell"));
// A diagonal move in the grid: Deploying (1,1) → Planning (0,0), both axes on one clock.
await sp.mouse.move(990, 690); // off the pane: the switcher click left the pointer in the TopBar
const slideGrid = await stageSlide(2, "st3", "planning", "main");
const stGridAfter = (await stageBars())[2];

// Resize drags that cross the layout thresholds re-shape the grid under the fill, which
// is a change of its COMPUTED transform — it must not play as a slide.
const dragHandle = async (dx) => {
  const h = await sp.locator(".focus-resize-handle").boundingBox();
  const x = h.x + h.width / 2;
  const y = h.y + h.height / 2;
  await sp.mouse.move(x, y);
  await sp.mouse.down();
  for (let i = 1; i <= 6; i++) await sp.mouse.move(x + (dx * i) / 6, y);
  await sp.mouse.up();
  await sp.waitForTimeout(30);
};
await dragHandle(220); // 280 → 500: wide enough for one row again
const runningAfterWiden = (await stageBars()).reduce((n, b) => n + b.running, 0);
const stWide = await stageBars();
await dragHandle(-320); // → the dock's 180px minimum
const runningAfterNarrow = (await stageBars()).reduce((n, b) => n + b.running, 0);
const stNarrow = await stageBars();
await shot("focus-stages-narrow", sp.locator(".focus-pane-shell"));

// The DISC toggles its own row's stage bar. Back in the top dock, where the pane is
// content-fit and so has to close with the row. The drawer's transition is paused and
// scrubbed like the fill's, so the frames are exact.
await sp.locator('button[aria-label="Switch focus pane layout"]').click();
await sp.mouse.move(990, 690);
await sp.waitForTimeout(450);
/** Per row: its height, the stage clip's, the pane's; the disc's state; and whether the
 * bar's own centre is still THIS row's click target or only clipped paint. */
const discGeom = () =>
  sp.evaluate(() => {
    const r2 = (v) => +v.toFixed(2);
    const pane = r2(document.querySelector(".focus-pane").getBoundingClientRect().height);
    return [...document.querySelectorAll(".focus-row")].map((row) => {
      const disc = row.querySelector(".focus-index");
      const track = row.querySelector(".focus-stage-track");
      const t = track.getBoundingClientRect();
      const at = document.elementFromPoint(t.left + t.width / 2, t.top + t.height / 2);
      return {
        title: row.querySelector(".focus-title").textContent,
        row: r2(row.getBoundingClientRect().height),
        clip: r2(row.querySelector(".focus-stages-clip").getBoundingClientRect().height),
        // Row bottom past the TEXT's bottom: the bar, its gap and the row's 12px padding.
        tail: r2(row.getBoundingClientRect().bottom - row.querySelector(".focus-content").getBoundingClientRect().bottom),
        pane,
        inert: row.querySelector(".focus-stages-drawer").inert,
        running: row.querySelector(".focus-stages-drawer").getAnimations().length,
        expanded: disc.getAttribute("aria-expanded"),
        label: disc.getAttribute("aria-label"),
        hit: at?.closest(".focus-stage-track") === track,
      };
    });
  });
const discToggle = async (label) => {
  await sp.locator(".focus-row").first().locator(`.focus-index[aria-label="${label}"]`).click();
  return sp.evaluate(() => {
    const drawer = document.querySelector(".focus-row .focus-stages-drawer");
    const clip = drawer.querySelector(".focus-stages-clip");
    const anims = drawer.getAnimations();
    anims.forEach((a) => a.pause());
    const t = anims[0]?.effect.getTiming();
    const frames = [];
    for (let ms = 0; ms <= (t?.duration ?? 0); ms += 20) {
      anims.forEach((a) => (a.currentTime = ms));
      frames.push(+clip.getBoundingClientRect().height.toFixed(2));
    }
    document.getAnimations().forEach((a) => a.finish());
    return { count: anims.length, prop: anims[0]?.transitionProperty ?? null, dur: t?.duration ?? null, frames };
  });
};
const activeRow = () => sp.evaluate(() => document.activeElement?.closest(".node-row")?.textContent ?? null);
await sp.locator(".node-row", { hasText: "Out for deploy" }).first().locator(".node-text-static").click();
await sp.waitForTimeout(150);
const discEditingBefore = await activeRow();
const discShown = await discGeom();
const discCallMark = await sp.evaluate(() => window.__PF_QA_CALLS.length);
const discHide = await discToggle("Hide stages");
const discHidden = await discGeom();
const discEditingAfter = await activeRow();
const discCalls = await sp.evaluate(
  (m) => window.__PF_QA_CALLS.slice(m).map((c) => c.cmd).filter((c) => c !== "log_msg" && !c.startsWith("plugin:")),
  discCallMark,
);
// The hidden set is ONE set for every window, persisted at once under its own key.
const discPersisted = await sp.evaluate(() => JSON.parse(localStorage.getItem("pf.focusStagesHidden") ?? "null"));
await shot("focus-stages-hidden", sp.locator(".focus-pane-shell"));
const discShow = await discToggle("Show stages");
const discReshown = await discGeom();
const discBarBack = (await stageBars())[0];
// Hidden, then un-pinned and pinned again: the row comes back the way it was left — shut,
// and painted shut rather than closing on arrival.
await discToggle("Hide stages");
const st1Title = stRec.st1.text;
// As the store sends them: an un-pin clears the place, and a re-pin goes to the bottom.
await sp.evaluate((n) => window.__PF_QA_DELTA([{ type: "upsert", node: n }]), { ...stRec.st1, stage: "deploying", isHighlighted: false, focusPosition: null });
await sp.waitForTimeout(80);
const discUnpinned = !(await discGeom()).some((g) => g.title === st1Title);
await sp.evaluate((n) => window.__PF_QA_DELTA([{ type: "upsert", node: n }]), { ...stRec.st1, stage: "deploying", isHighlighted: true, focusPosition: 100 * 1024 });
await sp.waitForTimeout(30);
const discRepinned = (await discGeom()).find((g) => g.title === st1Title);

const STAGE_IDX = { planning: 0, building: 1, executing: 1, testing: 2, deploying: 3 };
/** A drawer's sampled heights run `from` → `to`, one way only, through real intermediate
 * values (a snap would be two values and nothing between). */
const drawerOk = (d, from, to) => {
  const f = d.frames;
  const interior = f.filter((v) => Math.min(from, to) + 0.5 < v && v < Math.max(from, to) - 0.5);
  return (
    d.count === 1 &&
    d.prop === "grid-template-rows" &&
    d.dur === 280 &&
    near(f[0], from) &&
    near(f.at(-1), to) &&
    monotone(f) &&
    new Set(interior.map((v) => Math.round(v))).size >= 5
  );
};
const slideOk = (sl, axis, from, to) => {
  const vs = sl.frames.map((f) => f[axis]);
  const interior = vs.filter((v) => Math.min(from, to) + 0.5 < v && v < Math.max(from, to) - 0.5);
  return (
    sl.count === 1 &&
    sl.prop === "transform" &&
    near(vs[0], from) &&
    near(vs.at(-1), to) &&
    monotone(vs) &&
    new Set(interior.map((v) => Math.round(v))).size >= 5
  );
};
const cellOf = (bar, i) => bar.cells[i];
/** The fill and every cell occupy exactly the boxes they did in `ref` — a label flip must
 * not move or resize anything, the fill least of all. */
const sameBoxes = (bar, ref) =>
  ["x", "y", "w", "h"].every((k) => near(bar.thumb[k], ref.thumb[k], 0.01)) &&
  bar.cells.every((c, i) => ["x", "y", "w", "h"].every((k) => near(c[k], ref.cells[i][k], 0.01)));
const flipOk = (f, to, label) =>
  JSON.stringify(f.calls) === JSON.stringify([{ node: "st1", stage: to }]) &&
  f.slide.count === 0 &&
  barOk(f.bar, 1, 4, 1) &&
  f.bar.cells[1].text === label &&
  sameBoxes(f.bar, stAfterOwn);
const barOf = (bars, title) => bars.find((b) => b.title === title);
const stageChecks = [
  ["stages: one bar per pinned row, none for the unpinned-but-staged node", stRest.length === 3],
  ["stages: top dock is ONE row of four equal cells, fill exactly on the record's stage", barOk(stRest[0], 0, 4, 1) && barOk(stRest[1], 2, 4, 1) && barOk(stRest[2], 3, 4, 1)],
  ["stages: the bar starts on the title's column (the mockup's alignment)", stRest.every((b) => Math.abs(b.alignedWithTitle) <= 0.5)],
  ["stages: nothing slides on mount", stRest.every((b) => b.running === 0)],
  ["stages: the handle and disc centre on the TITLE, not on the tall row (both docks)", [...leadTop, ...leadSidebar].every((o) => Math.abs(o.disc) <= 0.5 && Math.abs(o.handle) <= 0.5)],
  ["stages: the second segment reads Building by default", stRest.every((b) => b.cells[1].text === "Building")],
  ["stages: a click sends set_stage {node, stage}, landing on the slot's default", JSON.stringify(stClick.calls) === '[{"node":"st1","stage":"building"}]'],
  ["stages: …and moves NOTHING until the store answers (no local mutation)", barOk(stClick.barAfterClick, 0, 4, 1)],
  ["stages: …and leaves the outline editor's caret where it was", editingBefore !== null && stClick.editingAfter === editingBefore],
  ["stages: the answer SLIDES the fill one cell on --stage-anim-dur (240ms)", slideOk(slideOwn, "x", cellOf(stRest[0], 0).x, cellOf(stRest[0], 1).x) && slideOwn.dur === 240],
  ["stages: the slide eases OUT (over half the travel in its first third)", (() => { const f = slideOwn.frames.find((q) => q.ms === 80); const end = cellOf(stRest[0], 1).x; return f && f.x > end * 0.5; })()],
  ["stages: …and lands with the new stage lit and checked", barOk(stAfterOwn, 1, 4, 1)],
  ["stages: re-clicking a lit one-stage segment sends nothing", callsAfterReclick === 1],
  ["stages: re-clicking lit Building flips it to Executing — label only, the fill neither moves, resizes nor animates", flipOk(flipTo, "executing", "Executing")],
  ["stages: …and clicking it again flips back to Building, the same way", flipOk(flipBack, "building", "Building")],
  ["stages: the lit segment's cursor is a pointer only where a click flips it", litCursors.cycling === "pointer" && litCursors.single === "default"],
  ["stages: a peer window's change slides two cells on the same clock", slideOk(slidePeer, "x", cellOf(stRest[0], 1).x, cellOf(stRest[0], 3).x) && slidePeer.dur === 240],
  ["stages: the Building/Executing choice outlives the slot — at Testing the second segment still reads Executing", barOk(remembered, 2, 4, 1) && remembered.cells[1].text === "Executing"],
  ["stages: …and clicking it lands on Executing, not the slot's default (and moves nothing until the store answers)", JSON.stringify(rememberedClick) === '[{"node":"st1","stage":"executing"}]' && barOk(rememberedAfterClick, 2, 4, 1)],
  ["stages: a node whose last choice was Building reads Building again", barOk(forgotten, 3, 4, 1) && forgotten.cells[1].text === "Building"],
  ["stages: hover arrives INSTANTLY (0s while hovered)", hoverIn.dur === "0s" && alphaOf(hoverIn.color) > 0.6],
  ["stages: …and fades out (0.2s once un-hovered)", hoverOut === "0.2s"],
  ["stages: pinning a staged node shows ITS stage (Executing, not the default), with no slide-in", !!stPinned && barOk(stPinned, STAGE_IDX.executing, 4, 1) && stPinned.cells[1].text === "Executing" && stPinned.running === 0],
  ["stages: the dock switch slides nothing", runningAfterSwitch === 0],
  ["stages: the 280px sidebar wraps to 2×2 with the FULL words, fill on its cell", barOk(stSidebar[0], 3, 2, 2) && barOk(stSidebar[1], 2, 2, 2) && stSidebar.every((b) => b.cells.every((c) => !["Plan", "Build", "Exec", "Test", "Deploy"].includes(c.text)))],
  ["stages: …where Executing fits unclipped too", !!barOf(stSidebar, "Staged while unpinned") && barOk(barOf(stSidebar, "Staged while unpinned"), 1, 2, 2) && barOf(stSidebar, "Staged while unpinned").cells[1].text === "Executing"],
  ["stages: a grid move travels BOTH axes on one clock (Deploying → Planning)", slideOk(slideGrid, "x", cellOf(stSidebar[2], 3).x, 0) && slideOk(slideGrid, "y", cellOf(stSidebar[2], 3).y, 0)],
  ["stages: …and lands on Planning", barOk(stGridAfter, 0, 2, 2)],
  ["stages: widening the dock back to one row slides nothing", runningAfterWiden === 0 && barOk(stWide[0], 3, 4, 1)],
  ["stages: the 180px dock keeps 2×2 and abbreviates (only an ellipsis past that)", runningAfterNarrow === 0 && barOk(stNarrow[0], 3, 2, 2, true) && JSON.stringify(stNarrow[0].cells.map((c) => c.text)) === '["Plan","Build","Test","Deploy"]' && barOf(stNarrow, "Staged while unpinned")?.cells[1].text === "Exec"],
  ["stage toggle: every disc starts as a Hide stages button over an open, clickable bar", discShown.length === 4 && discShown.every((g) => g.expanded === "true" && g.label === "Hide stages" && !g.inert && g.clip > 10 && g.hit)],
  ["stage toggle: clicking a disc CLOSES its row's bar on --focus-pane-anim-dur (280ms) — a drawer, not a snap", drawerOk(discHide, discShown[0].clip, 0)],
  ["stage toggle: …the row loses exactly the bar and its gap, and the top-dock pane shrinks by the same", near(discHidden[0].clip, 0, 0.01) && near(discShown[0].row - discHidden[0].row, discShown[0].clip) && near(discShown[0].pane - discHidden[0].pane, discShown[0].clip)],
  ["stage toggle: …leaving the row ending at its text plus its own 12px padding, as if it had no bar", near(discHidden[0].tail, 12, 0.01)],
  ["stage toggle: …only that row — every other bar stays open at its height", discHidden.slice(1).every((g, i) => near(g.row, discShown[i + 1].row, 0.01) && near(g.clip, discShown[i + 1].clip, 0.01) && !g.inert && g.hit)],
  ["stage toggle: …the hidden bar is inert and no click target, and the disc now says Show stages", discHidden[0].inert && !discHidden[0].hit && discHidden[0].expanded === "false" && discHidden[0].label === "Show stages"],
  ["stage toggle: …sends nothing to the store and leaves the outline editor's caret where it was", discCalls.length === 0 && discEditingBefore !== null && discEditingAfter === discEditingBefore],
  ["stage toggle: the hidden set persists device-wide (pf.focusStagesHidden), not in the window's state", JSON.stringify(discPersisted) === '["st1"]'],
  ["stage toggle: clicking again OPENS it on the same clock, to the same height, the fill still on its stage", drawerOk(discShow, 0, discShown[0].clip) && near(discReshown[0].row, discShown[0].row, 0.01) && !discReshown[0].inert && discReshown[0].hit && barOk(discBarBack, 3, 4, 1)],
  ["stage toggle: a hidden bar survives an un-pin and re-pin, and the row arrives shut instead of closing", discUnpinned && !!discRepinned && near(discRepinned.clip, 0, 0.01) && discRepinned.running === 0 && discRepinned.inert],
];

// ---- 11. Focus pane: the SHIPPING dock — a left sidebar, shown/hidden from the TopBar -
// The app hides the top ⇄ sidebar switcher (`FOCUS_DOCK_SWITCHER`, off unless
// `pf.focusDockSwitcher` is "1"), so the pane always docks left and the TopBar's one focus
// button — the left-sidebar glyph, where ★ was — only shows and hides it. Sections 7 and
// 10 turn the switcher ON to keep the retained top dock covered; this page leaves it off,
// and starts from a window that PERSISTED the top dock, which must not strand it there.
const dk = await b.newPage({
  viewport: { width: 1000, height: 700 },
  deviceScaleFactor: 2,
  colorScheme: "dark",
});
dk.on("pageerror", (e) => errors.push(String(e)));
dk.on("console", (m) => {
  if (m.type() === "error") errors.push(m.text());
});
await dk.addInitScript(tauriStub, { rev: 1, nodes: STAGE_NODES, canUndo: false, canRedo: false });
await dk.addInitScript(() => {
  localStorage.setItem("pf.win.main", JSON.stringify({
    collapsed: [], hideCompleted: false, fontSize: 16, drill: null,
    focusPaneExpanded: false, focusPaneLayout: "top", focusSidebarWidth: 280,
    focusTopHeight: "auto",
  }));
});
await dk.goto(URL_, { waitUntil: "domcontentloaded" });
await dk.waitForSelector(".node-row", { timeout: 15000 });
await dk.addStyleTag({ content: "html,body{background:#101014 !important}" });
await dk.waitForTimeout(300);
const dockGeom = () =>
  dk.evaluate(() => {
    const btn = document.querySelector('.topbar button[aria-label="Focus sidebar"]');
    const shell = document.querySelector(".focus-pane-shell");
    const fill = btn?.querySelector('svg rect[fill="currentColor"]');
    return {
      sidebar: document.querySelector(".app-body").classList.contains("sidebar"),
      switchers: document.querySelectorAll('button[aria-label="Switch focus pane layout"]').length,
      stars: [...document.querySelectorAll(".topbar button")].filter((x) => x.textContent.includes("★")).length,
      hasButton: !!btn,
      text: btn?.textContent.trim() ?? null,
      // The filled region of the glyph: the left COLUMN (4.1 wide, full height) is the
      // sidebar form; the top form fills a full-width 4.1-tall strip instead.
      glyph: fill ? `${fill.getAttribute("width")}x${fill.getAttribute("height")}` : null,
      pressed: btn?.getAttribute("aria-pressed") ?? null,
      active: btn?.classList.contains("active") ?? null,
      title: btn?.getAttribute("title") ?? null,
      open: shell.classList.contains("open"),
      shellW: +shell.getBoundingClientRect().width.toFixed(2),
      outlineLeft: +document.querySelector(".outline-scroll").getBoundingClientRect().left.toFixed(2),
    };
  });
const dockRest = await dockGeom();
const dockBtn = dk.locator('.topbar button[aria-label="Focus sidebar"]');
await dockBtn.click();
await dk.waitForTimeout(450); // past --focus-pane-anim-dur and the 250ms persist debounce
const dockOpen = await dockGeom();
const dockPersisted = await dk.evaluate(() => JSON.parse(localStorage.getItem("pf.win.main") ?? "{}").focusPaneLayout);
await shot("focus-dock-open", dk.locator(".app-shell"));
await dockBtn.click();
await dk.waitForTimeout(450);
const dockClosed = await dockGeom();
await dk.keyboard.press("Alt+Shift+KeyF");
await dk.waitForTimeout(450);
const dockKey = await dockGeom();
const dockChecks = [
  ["dock: a window persisted in the TOP dock opens as the sidebar — nothing could move it back", dockRest.sidebar && !dockRest.open && near(dockRest.shellW, 0) && near(dockRest.outlineLeft, 0)],
  ["dock: the TopBar carries no dock switcher and no ★", dockRest.switchers === 0 && dockRest.stars === 0],
  ["dock: the focus button is the left-sidebar glyph, unpressed", dockRest.hasButton && dockRest.text === "" && dockRest.glyph === "4.1x10.8" && dockRest.pressed === "false" && !dockRest.active],
  ["dock: clicking it SHOWS the sidebar at its width, pushing the outline right", dockOpen.open && dockOpen.sidebar && near(dockOpen.shellW, 280) && near(dockOpen.outlineLeft, 280) && dockOpen.pressed === "true" && dockOpen.active && dockOpen.title === "Hide focus sidebar (⌥⇧F)"],
  ["dock: …and the window now persists the sidebar dock", dockPersisted === "sidebar"],
  ["dock: clicking it again HIDES the sidebar", !dockClosed.open && near(dockClosed.shellW, 0) && near(dockClosed.outlineLeft, 0) && dockClosed.pressed === "false" && dockClosed.title === "Show focus sidebar (⌥⇧F)"],
  ["dock: ⌥⇧F toggles the same sidebar", dockKey.open && dockKey.sidebar && near(dockKey.shellW, 280) && dockKey.pressed === "true"],
];

// ---- 12. Settings ▸ Sync: Seed, Join, Leave, NeedsAttention -----------------------
// What the panel OFFERS follows the store's phase (`config.phase`): Unconfigured offers
// Seed (the Mac only) and Join; a configured device shows its mode, the switch and Leave
// sync; a stopped one (NeedsAttention) its reason and Leave sync. Join's confirmation is
// in-app (an iPad webview may never show `window.confirm`) and states both counts, the
// backup path and that the templates go too. Every action carries the phase the panel
// showed, and the stub models the store's compare-and-set — so a STALE window is checked
// both ways: refreshed by `sync://config`, and refused when it acts before the refresh.
// The store semantics behind each command are `cargo test`'s; the two meet at
// `sync_configure {action, expected}`. Its own page, on the main fixture.
const yp = await b.newPage({
  viewport: { width: 1100, height: 1000 },
  deviceScaleFactor: 2,
  colorScheme: "dark",
});
yp.on("pageerror", (e) => errors.push(String(e)));
yp.on("console", (m) => {
  if (m.type() === "error") errors.push(m.text());
});
await yp.addInitScript(tauriStub, SNAPSHOT);
await yp.goto(URL_, { waitUntil: "domcontentloaded" });
await yp.waitForSelector(".node-row", { timeout: 15000 });
await yp.addStyleTag({ content: "html,body{background:#101014 !important}" });
const SYNC_BASE = {
  url: "http://127.0.0.1:8787",
  accessClientId: "",
  enabled: false,
  hasBearer: true,
  hasAccessSecret: false,
  deviceId: "qa-device-00000000",
  mode: null,
  phase: "unconfigured",
  attention: null,
  canSeed: true,
};
/** Move the backend's phase; `announce` = the `sync://config` every window receives. */
const setSync = (patch, announce = true) =>
  yp.evaluate(
    ([base, p, a]) => {
      window.__PF_QA_SYNC_CONFIG = { ...base, ...p };
      if (a) window.__PF_QA_EVENT("sync://config", null);
    },
    [SYNC_BASE, patch, announce],
  );
const configureCalls = () =>
  yp.evaluate(() => window.__PF_QA_CALLS.filter((c) => c.cmd === "sync_configure").map((c) => c.args));
const syncView = () =>
  yp.evaluate(() => {
    const panel = document.querySelector(".settings-panel");
    const find = (re) => [...panel.querySelectorAll("button")].find((b) => re.test(b.textContent.trim()));
    const btn = (re) => !!find(re);
    return {
      seedDisabled: find(/^Seed the hub from this Mac$/)?.disabled ?? null,
      joinDisabled: find(/^Join — replace this device's outline with the hub's$/)?.disabled ?? null,
      saveFirst: !!panel.querySelector(".sync-save-first"),
      urlValue: panel.querySelector('input[placeholder^="https://pf-sync"]').value,
      banner: !!document.querySelector(".join-pending"),
      footnote: [...panel.querySelectorAll(".settings-footnote")].map((f) => f.textContent.replace(/\s+/g, " ").trim()).find((t) => t.startsWith("this device:")) ?? null,
      seed: btn(/^Seed the hub from this Mac$/),
      join: btn(/^Join — replace this device's outline with the hub's$/),
      leave: btn(/^Leave sync$/),
      syncNow: btn(/^Sync Now$/),
      checkbox: [...panel.querySelectorAll(".settings-row")].some((r) => /Sync with the hub/.test(r.textContent)),
      urlDisabled: panel.querySelector('input[placeholder^="https://pf-sync"]').disabled,
      mode: panel.querySelector(".sync-mode-label")?.textContent ?? null,
      attention: panel.querySelector(".sync-attention")?.textContent ?? null,
      ask: panel.querySelector(".sync-ask")?.textContent.replace(/\s+/g, " ").trim() ?? null,
      askDanger: !!panel.querySelector(".sync-ask-danger"),
      error: panel.querySelector(".sync-action-error")?.textContent ?? null,
      backup: panel.querySelector(".sync-backup")?.textContent ?? null,
    };
  });
const PAD_SELECTORS = [
  ".settings-panel", ".mini-btn", ".sync-ask", ".sync-attention", ".sync-action-error",
  ".sync-state", ".sync-confirm", ".settings-notice", ".join-pending",
  ".settings-row-stack input[type=text]", ".settings-row-stack input[type=password]",
];
const syncPads = {};
const measurePads = () =>
  yp
    .evaluate((sels) => {
      const out = {};
      for (const s of sels) {
        for (const el of document.querySelectorAll(s)) {
          const cs = getComputedStyle(el);
          const p = [cs.paddingTop, cs.paddingRight, cs.paddingBottom, cs.paddingLeft];
          const equal = new Set(p).size === 1 && p[0] !== "0px";
          out[s] = (out[s] ?? true) && equal;
        }
      }
      return out;
    }, PAD_SELECTORS)
    .then((o) => {
      for (const [k, v] of Object.entries(o)) syncPads[k] = (syncPads[k] ?? true) && v;
    });

/** The VISIBLE inset of a padded box: from its border to the nearest thing painted in it
 * — a button's border box, or the block a run of text sits in — on each side. Its own
 * padding is only part of that: a child's padding or margin adds to it unseen (the ask
 * box's buttons row once added 6px under the buttons alone). */
const syncInsets = {};
const measureInsets = () =>
  yp
    .evaluate(() => {
      const out = {};
      for (const sel of [".sync-ask", ".sync-confirm"]) {
        for (const box of document.querySelectorAll(sel)) {
          const b = box.getBoundingClientRect();
          const cs = getComputedStyle(box);
          const painted = [...box.querySelectorAll("*")].filter(
            (el) =>
              el.tagName === "BUTTON" ||
              (!el.closest("button") &&
                [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim())),
          );
          if (!painted.length) continue;
          const rs = painted.map((el) => el.getBoundingClientRect());
          const u = {
            top: Math.min(...rs.map((r) => r.top)),
            bottom: Math.max(...rs.map((r) => r.bottom)),
            left: Math.min(...rs.map((r) => r.left)),
            right: Math.max(...rs.map((r) => r.right)),
          };
          const ins = [
            u.top - b.top - parseFloat(cs.borderTopWidth),
            b.right - parseFloat(cs.borderRightWidth) - u.right,
            b.bottom - parseFloat(cs.borderBottomWidth) - u.bottom,
            u.left - b.left - parseFloat(cs.borderLeftWidth),
          ].map((v) => +v.toFixed(2));
          (out[sel] ??= []).push(ins);
        }
      }
      return out;
    })
    .then((o) => {
      for (const [k, v] of Object.entries(o)) (syncInsets[k] ??= []).push(...v);
    });

// A window's LAUNCH asks for the phase only — never the full config, which reads the
// keychain (a process per read) and mints a device id.
const syncLaunchCalls = await yp.evaluate(() => window.__PF_QA_CALLS.map((c) => c.cmd));
await setSync({}, false);
await yp.click('button[title="Settings"]');
await yp.waitForSelector(".settings-panel .sync-start", { timeout: 5000 });
const syncUnconf = await syncView();
// A Mac that has never seeded or joined has no device id (opening Settings mints none): its
// footnote says it is not syncing yet — never the iPad's "not yet paired".
await setSync({ deviceId: "" });
await yp.waitForTimeout(150);
const syncNoIdFootnote = (await syncView()).footnote;
await setSync({});
await yp.waitForTimeout(150);
await measurePads();
await shot("sync-unconfigured", yp.locator(".settings-panel"));

// Seed and Join act on the SAVED server: while the field says something else they wait
// for a save; a `sync://config` drops the unsaved value.
await yp.locator('input[placeholder^="https://pf-sync"]').fill("http://127.0.0.1:9999");
const syncUnsaved = await syncView();
await setSync({});
await yp.waitForTimeout(150);
const syncResaved = await syncView();

// Join: the hub's numbers first, then an in-app confirmation; Cancel sends nothing.
await yp.getByRole("button", { name: /^Join — replace/ }).click();
await yp.waitForSelector(".sync-ask", { timeout: 5000 });
const syncJoinAsk = await syncView();
const syncCallsAtAsk = (await configureCalls()).length;
await measurePads();
await measureInsets();
await shot("sync-join-confirm", yp.locator(".settings-panel"));
await yp.locator(".sync-ask").getByRole("button", { name: "Cancel" }).click();
const syncAfterCancel = { ...(await syncView()), calls: (await configureCalls()).length };
await yp.getByRole("button", { name: /^Join — replace/ }).click();
await yp.waitForSelector(".sync-ask", { timeout: 5000 });
await yp.getByRole("button", { name: "Replace and join" }).click();
await yp.waitForSelector(".sync-backup", { timeout: 5000 });
const syncJoinCall = (await configureCalls()).at(-1);
const syncAfterJoin = await syncView();
await measurePads();

// A STALE window, refreshed: the Join confirmation is open here when another window
// seeds; `sync://config` arrives — the confirmation closes, the panel shows the new phase.
await yp.getByRole("button", { name: /^Join — replace/ }).click();
await yp.waitForSelector(".sync-ask", { timeout: 5000 });
const syncCallsBeforeStale = (await configureCalls()).length;
await setSync({ mode: "seed", phase: "seeded", enabled: true });
await yp.waitForSelector(".sync-mode", { timeout: 5000 });
const syncSeeded = { ...(await syncView()), calls: (await configureCalls()).length - syncCallsBeforeStale };
await shot("sync-seeded", yp.locator(".settings-panel"));

// A STALE window, acting BEFORE the refresh: the phase moves with no event; Leave sends
// the phase this panel showed, and the store's refusal is shown — then the panel
// re-reads and shows the phase as it is (closing the confirmation it was in).
await setSync({ mode: "join", phase: "joined", enabled: true }, false);
await yp.getByRole("button", { name: /^Leave sync$/ }).click();
await yp.locator(".sync-ask").getByRole("button", { name: /^Leave sync$/ }).click();
await yp.waitForSelector(".sync-action-error", { timeout: 5000 });
const syncStaleLeave = { ...(await syncView()), call: (await configureCalls()).at(-1) };
// A joined device's Leave says what syncing again takes; a phase change closes it.
await yp.getByRole("button", { name: /^Leave sync$/ }).click();
const syncLeaveAskJoined = await syncView();
await measureInsets();
await setSync({ mode: "seed", phase: "seeded", enabled: true });
await yp.waitForTimeout(150);
const syncLeaveAfterPhase = await syncView();
// The seeding Mac's Leave says it plainly, and goes through with the phase as it is.
await yp.getByRole("button", { name: /^Leave sync$/ }).click();
const syncLeaveAskSeeded = await syncView();
await yp.locator(".sync-ask").getByRole("button", { name: /^Leave sync$/ }).click();
await yp.waitForTimeout(150);
const syncLeaveCall = (await configureCalls()).at(-1);

// The status block and the mass-delete confirmation, padded like the rest.
await yp.evaluate(() =>
  window.__PF_QA_EVENT("sync://status", {
    configured: true, syncing: false, lastSyncedAt: Date.now(), error: null, failures: 0,
    pending: 3, blockedDeletes: 61, notice: null, attention: null,
  }),
);
await yp.waitForSelector(".sync-confirm", { timeout: 5000 });
await measurePads();
await measureInsets();

// NeedsAttention: the reason and the way out; nothing else to press.
const REASON =
  "The server at this address is not the hub this device synced with — its database was reset or replaced. Sync has stopped here, so nothing goes into an outline this device does not belong to. Leave sync, then join it again.";
await setSync({ mode: "join", phase: "needsAttention", enabled: true, attention: REASON });
await yp.waitForSelector(".sync-attention", { timeout: 5000 });
await yp.evaluate((r) =>
  window.__PF_QA_EVENT("sync://status", {
    configured: true, syncing: false, lastSyncedAt: null, error: r, failures: 0,
    pending: 1, blockedDeletes: null, notice: null, attention: r,
  }), REASON);
await yp.waitForTimeout(100);
const syncAttention = {
  ...(await syncView()),
  indicator: await yp.evaluate(() => !!document.querySelector('[aria-label="Sync needs attention"]')),
};
await measurePads();
await shot("sync-needs-attention", yp.locator(".settings-panel"));

// JoinPending: the outline says it is waiting, instead of looking empty.
await setSync({ mode: "join", phase: "joinPending", enabled: true });
await yp.waitForSelector(".join-pending", { timeout: 5000 });
const syncJoining = await yp.evaluate(() => {
  const b = document.querySelector(".join-pending");
  const top = document.querySelector(".topbar")?.getBoundingClientRect();
  const r = b.getBoundingClientRect();
  return { text: b.textContent, belowTopbar: !top || r.top >= top.bottom - 0.5, label: document.querySelector(".sync-mode-label")?.textContent };
});
await measurePads();
await shot("sync-joining", yp);

// Seed (the Mac): from Unconfigured, with the phase it showed; a refusal is shown
// verbatim. (Its wording — never "Join" — is the store's and the hub's, pinned by the
// e2e suite; here it is only carried.)
await setSync({});
await yp.waitForSelector(".sync-start", { timeout: 5000 });
const syncBannerAfterJoining = await syncView();
const SEED_REFUSAL = "the hub already holds data (12 live, 3 tombstones, seq 40): reset its database before seeding";
await yp.evaluate((e) => (window.__PF_QA_SYNC_ERROR = e), SEED_REFUSAL);
await yp.getByRole("button", { name: "Seed the hub from this Mac" }).click();
await yp.waitForSelector(".sync-action-error", { timeout: 5000 });
const syncSeedRefused = { ...(await syncView()), call: (await configureCalls()).at(-1) };
await yp.evaluate(() => (window.__PF_QA_SYNC_ERROR = undefined));
await measurePads();
// On mobile there is no Seed, no Join and no credential field at all: the server and its
// secrets arrive in a pairing code, pasted into the one pairing field (Phase 8.2).
await setSync({ canSeed: false, canPair: true, canCopyPairing: false });
await yp.waitForTimeout(100);
const syncMobile = await yp.evaluate(() => {
  const panel = document.querySelector(".settings-panel");
  const btn = (re) => [...panel.querySelectorAll("button")].some((b) => re.test(b.textContent.trim()));
  return {
    seed: btn(/^Seed the hub/),
    join: btn(/^Join/),
    save: btn(/^Save Sync Settings$/),
    fields: panel.querySelectorAll(".settings-row-stack input").length,
    pairInput: !!panel.querySelector(".pair-input[data-private][data-pair-field]"),
  };
});

// ---- 12b. The Mac's "Copy pairing code" (Phase 8.2): offered once seeded or joined; the
// click asks the backend, which puts the code on the pasteboard from Rust — the window
// gets only a notice, and no code ever reaches the DOM. A refusal shows verbatim.
await setSync({ canSeed: true, canPair: false, canCopyPairing: true, mode: "seed", phase: "seedPending", enabled: true });
await yp.waitForTimeout(100);
const copyWhileSeeding = await yp.evaluate(() => [...document.querySelectorAll(".settings-panel button")].some((b) => b.textContent.trim() === "Copy pairing code"));
await setSync({ canSeed: true, canPair: false, canCopyPairing: true, mode: "seed", phase: "seeded", enabled: true });
await yp.waitForTimeout(100);
// The answer here carries a code it must never carry — `CopyOut` has no such field, and
// `copy_pairing_code_hands_the_code_to_the_pasteboard_and_never_to_the_window` pins that in
// Rust — so the `leaked` clause below can fail: the panel words its notice from the two
// fields it knows, and nothing else of the answer may reach the DOM.
await yp.evaluate(() => (window.__PF_QA_COPY_EXTRA = { code: "pfpair1-qa-canary-never-rendered" }));
await yp.getByRole("button", { name: "Copy pairing code" }).click();
await yp.waitForSelector(".sync-copied", { timeout: 5000 });
const copyDone = await yp.evaluate(() => ({
  calls: window.__PF_QA_CALLS.filter((c) => c.cmd === "sync_copy_pairing_code").length,
  notice: document.querySelector(".sync-copied")?.textContent ?? null,
  leaked: /pfpair/i.test(document.documentElement.outerHTML),
}));
await yp.evaluate(() => (window.__PF_QA_COPY_EXTRA = undefined));
const COPY_REFUSAL = "Turn sync on first — a device that joins now would not get this Mac's later edits.";
await yp.evaluate((e) => (window.__PF_QA_COPY_ERROR = e), COPY_REFUSAL);
await yp.getByRole("button", { name: "Copy pairing code" }).click();
await yp.waitForSelector(".sync-action-error", { timeout: 5000 });
const copyRefused = await yp.evaluate(() => ({
  error: document.querySelector(".sync-action-error")?.textContent ?? null,
  notice: !!document.querySelector(".sync-copied"),
}));
await yp.evaluate(() => (window.__PF_QA_COPY_ERROR = undefined));
await measurePads();

// ---- 12d. The Mac's hold says its real consequence (Q8-11: the same words as the iPad's
// popover, without "the Mac included"), from the hub's own count; one click still sends.
await yp.evaluate(() =>
  window.__PF_QA_EVENT("sync://status", {
    configured: true, syncing: false, lastSyncedAt: null, error: "sync paused", failures: 1, pending: 2,
    blockedDeletes: 2, holdKills: 62, holdThreshold: 50, notice: null, attention: null, conflicts: 0, conflictsRev: 0,
  }),
);
await yp.waitForSelector(".sync-confirm", { timeout: 5000 });
const macHold = await yp.evaluate(() => document.querySelector(".sync-confirm > div")?.textContent ?? null);
await yp.locator(".sync-confirm .mini-btn").click();
const macHoldCalls = await yp.evaluate(() => window.__PF_QA_CALLS.filter((c) => c.cmd === "sync_confirm_mass_delete").length);
await yp.evaluate(() =>
  window.__PF_QA_EVENT("sync://status", {
    configured: true, syncing: false, lastSyncedAt: null, error: null, failures: 0, pending: 0,
    blockedDeletes: null, holdKills: null, holdThreshold: null, notice: null, attention: null, conflicts: 0, conflictsRev: 0,
  }),
);

// ---- 12c. A pairing code pasted ANYWHERE but the pairing field is refused (attack-security
// M2): into a row editor it never becomes a set_text — the outline, the hub's log and its
// backups never see it — and a notice says why; an ordinary paste into the same row still
// lands (so the check can fail). Dispatched as the browser would, on the focused editor.
const QA_GOLDEN_CODE =
  "pfpair1-pmrhkir2ejuhi5dqhixs6mjsg4xdalrqfyytunbxgaytcirmejuceorcgbrdszbwmmywkljvme2diljumyygkljzme2toljsmyywmntggbrtoyjrgercyitcei5ce5dfon2c2ytfmfzgk4rcfqrgm4zchi2syituei5dcnzwgmydambqgaydambqpvbby7k52e";
await yp.evaluate(() => document.querySelector(".menu-backdrop")?.click());
await yp.waitForTimeout(100);
await yp.locator(".node-row", { hasText: "Tail node" }).first().locator(".node-text-static, [contenteditable]").first().click();
await yp.waitForTimeout(150);
const pasteInto = (text) =>
  yp.evaluate((t) => {
    const ed = document.activeElement;
    const before = window.__PF_QA_CALLS.length;
    const dt = new DataTransfer();
    dt.setData("text/plain", t);
    const ev = new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true });
    ed.dispatchEvent(ev);
    const after = window.__PF_QA_CALLS.slice(before);
    return {
      editable: !!ed?.isContentEditable,
      setTexts: after.filter((c) => c.cmd === "set_text").map((c) => c.args.text ?? ""),
      prevented: ev.defaultPrevented,
    };
  }, text);
const strayCode = await pasteInto(QA_GOLDEN_CODE);
await yp.waitForTimeout(50);
const strayNotice = await yp.evaluate(() => ({
  text: document.querySelector(".app-notice")?.textContent ?? null,
  role: document.querySelector(".app-notice")?.getAttribute("role") ?? null,
  pads: (() => {
    const el = document.querySelector(".app-notice");
    if (!el) return null;
    const cs = getComputedStyle(el);
    return [cs.paddingTop, cs.paddingRight, cs.paddingBottom, cs.paddingLeft];
  })(),
}));
// Wrapped early, so no 40-character base32 run survives on any one line.
const strayWrapped = await pasteInto("here: " + QA_GOLDEN_CODE.slice(0, 30) + "\n" + QA_GOLDEN_CODE.slice(30, 60) + "\n" + QA_GOLDEN_CODE.slice(60));
const strayOrdinary = await pasteInto("ordinary pasted words");

const insetsEqual = (sel) =>
  (syncInsets[sel] ?? []).length > 0 &&
  syncInsets[sel].every((ins) => Math.max(...ins) - Math.min(...ins) <= 0.6);
const syncChecks = [
  ["sync: a window's launch asks for the phase only — never the keychain-reading config", syncLaunchCalls.includes("sync_phase") && !syncLaunchCalls.includes("sync_get_config")],
  ["sync: unconfigured offers Seed and Join — no switch, no Leave, the server editable, no joining banner", syncUnconf.seed && syncUnconf.join && !syncUnconf.leave && !syncUnconf.checkbox && !syncUnconf.urlDisabled && syncUnconf.mode === null && !syncUnconf.banner && syncUnconf.seedDisabled === false],
  ["sync: the Mac's footnote names its device id, and with none says 'not syncing yet' — never 'not yet paired'", syncUnconf.footnote === "this device: qa-devic" && syncNoIdFootnote === "this device: not syncing yet"],
  ["sync: an unsaved server holds Seed and Join back, saying why", syncUnsaved.seedDisabled === true && syncUnsaved.joinDisabled === true && syncUnsaved.saveFirst],
  ["sync: …and a sync://config drops the unsaved value and offers them again", syncResaved.urlValue === SYNC_BASE.url && syncResaved.seedDisabled === false && !syncResaved.saveFirst],
  ["sync: Join asks IN-APP first, stating both counts, the templates and the backup path", syncCallsAtAsk === 0 && syncJoinAsk.askDanger && /Replace this device's 630 nodes with the hub's 1,203 nodes\?/.test(syncJoinAsk.ask ?? "") && /also replaces this device's 2 prompt templates with the hub's 3\./.test(syncJoinAsk.ask ?? "") && (syncJoinAsk.ask ?? "").includes("/qa/Library/Application Support/PromptFlow/Archive/pre-join-")],
  ["sync: …Cancel sends nothing and closes it", syncAfterCancel.calls === 0 && syncAfterCancel.ask === null],
  ["sync: …Replace and join sends join with the phase it showed, and names the backup", syncJoinCall?.action === "join" && syncJoinCall.expected === "unconfigured" && /pre-join-/.test(syncAfterJoin.backup ?? "")],
  ["sync: a stale window is refreshed by sync://config — its open Join confirmation closes; the mode, the switch, Leave; the server locked", syncSeeded.ask === null && syncSeeded.calls === 0 && !syncSeeded.seed && !syncSeeded.join && syncSeeded.leave && syncSeeded.checkbox && syncSeeded.urlDisabled && syncSeeded.mode === "Seeded from this Mac" && syncSeeded.syncNow && !syncSeeded.banner],
  ["sync: a stale window that acts before the refresh is refused, says so, and re-reads", syncStaleLeave.call?.action === "leave" && syncStaleLeave.call.expected === "seeded" && /changed in another window/.test(syncStaleLeave.error ?? "") && syncStaleLeave.mode === "Joined to the hub" && syncStaleLeave.ask === null],
  ["sync: a joined device's Leave says syncing again means joining afresh (after a backup)", /Stop syncing this device\?/.test(syncLeaveAskJoined.ask ?? "") && /joins afresh/.test(syncLeaveAskJoined.ask ?? "")],
  ["sync: …and a phase change closes it", syncLeaveAfterPhase.ask === null && syncLeaveAfterPhase.mode === "Seeded from this Mac"],
  ["sync: the seeding Mac's Leave says plainly what syncing again takes, then sends leave with the phase as it is", /Stop syncing this Mac\?/.test(syncLeaveAskSeeded.ask ?? "") && /reset the hub and seed it again from this Mac, or join/.test(syncLeaveAskSeeded.ask ?? "") && syncLeaveCall?.action === "leave" && syncLeaveCall.expected === "seeded"],
  ["sync: NeedsAttention shows the reason and Leave sync — no switch, no Sync Now, no joining banner", syncAttention.attention === REASON && syncAttention.leave && !syncAttention.checkbox && !syncAttention.syncNow && !syncAttention.seed && !syncAttention.join && !syncAttention.banner],
  ["sync: …and the TopBar indicator shows at once (no second failure needed)", syncAttention.indicator],
  ["sync: JoinPending shows a joining state over the outline, below the TopBar", /Joining — waiting for the hub's outline/.test(syncJoining.text) && syncJoining.belowTopbar && /^Joining/.test(syncJoining.label ?? "")],
  ["sync: …and the banner goes with the phase", !syncBannerAfterJoining.banner],
  ["sync: Seed sends seed with the phase it showed, and a refusal is shown verbatim", syncSeedRefused.call?.action === "seed" && syncSeedRefused.call.expected === "unconfigured" && syncSeedRefused.error === SEED_REFUSAL],
  ["sync: mobile offers no Seed, no Join, no Save and no credential field — only the pairing field (data-private, data-pair-field)", !syncMobile.seed && !syncMobile.join && !syncMobile.save && syncMobile.fields === 0 && syncMobile.pairInput],
  ["pair: Copy pairing code is not offered while the Mac is still seeding", copyWhileSeeding === false],
  ["pair: Copy pairing code asks the backend once and shows the notice — and no code reaches the DOM, even from an answer that (wrongly) carried one", copyDone.calls === 1 && /^Pairing code copied — paste it on the iPad\. It holds this hub's credentials, so this Mac's clipboard is cleared of it in 2 minutes\.$/.test(copyDone.notice ?? "") && !copyDone.leaked],
  ["pair: a Copy refusal is shown verbatim, and the old notice goes", copyRefused.error === COPY_REFUSAL && !copyRefused.notice],
  ["hold (the Mac): the hub's own count and limit, every other device (not 'the Mac included'), the ten minutes — and one click still sends", /^You deleted 62 nodes here, counting everything under them\. The hub holds back a delete this large — its limit is 50 — until you confirm it/.test(macHold ?? "") && /from every other device;/.test(macHold) && !/the Mac included/.test(macHold) && /next 10 minutes/.test(macHold) && macHoldCalls === 1],
  ["pair: a code pasted into a ROW is refused — no set_text, the paste cancelled, a notice saying why (role=status, equal padding)", strayCode.editable && strayCode.setTexts.length === 0 && strayCode.prevented && strayNotice.text === "That's a pairing code — it holds the hub's credentials. Paste it on the iPad's pairing screen." && strayNotice.role === "status" && strayNotice.pads && new Set(strayNotice.pads).size === 1 && strayNotice.pads[0] !== "0px"],
  ["pair: …so is a code inside other text, wrapped across lines", strayWrapped.setTexts.length === 0 && strayWrapped.prevented],
  ["pair: …while an ordinary paste into the same row still lands (a set_text)", strayOrdinary.setTexts.some((t) => t.includes("ordinary pasted words"))],
  ["sync: every padded box in the Sync panel is padded equally on all four sides", PAD_SELECTORS.every((s) => syncPads[s] === true)],
  ["sync: the ask and mass-delete boxes' VISIBLE insets are equal on all four sides (to the buttons and text they hold)", insetsEqual(".sync-ask") && insetsEqual(".sync-confirm") && syncInsets[".sync-ask"].length >= 2],
];

// ---- 13. Settings ▸ Sync: the conflicts list (D8) ---------------------------------
// Text a sync merge replaced is kept on the device (`cargo test` and the e2e suite pin
// WHAT is kept; this pins how it is shown). The TopBar flags it in any phase — a plain
// cloud with an amber dot, not the failure's slashed one — and a click opens Settings with
// the list scrolled into view. Copy writes exactly `copyText` (the clipboard is stubbed
// and its argument recorded); Dismiss sends the id; Dismiss all asks in-app first. Every
// padded box is equal on all four sides, measured as COMPUTED padding, and an entry's
// hover arrives instantly and fades out (computed `transition-duration` in both states).
// A short viewport, so the Sync section starts below the sheet's fold and "scrolled into
// view" has something to prove.
const kp = await b.newPage({
  viewport: { width: 1100, height: 640 },
  deviceScaleFactor: 2,
  colorScheme: "dark",
});
kp.on("pageerror", (e) => errors.push(String(e)));
kp.on("console", (m) => {
  if (m.type() === "error") errors.push(m.text());
});
await kp.addInitScript(tauriStub, SNAPSHOT);
await kp.addInitScript(() => {
  window.__PF_QA_CLIP = [];
  const clip = { writeText: async (t) => void window.__PF_QA_CLIP.push(t) };
  Object.defineProperty(navigator, "clipboard", { value: clip, configurable: true });
});
await kp.goto(URL_, { waitUntil: "domcontentloaded" });
await kp.waitForSelector(".node-row", { timeout: 15000 });
await kp.addStyleTag({ content: "html,body{background:#101014 !important}" });
const T0 = Date.now();
const CONFLICTS = [
  { id: 13, record: "node", recordId: "n1", cause: "overwritten", lostText: "the iPad's line, typed offline", lostNote: "",
    lostAt: T0 - 9000, wonText: "the Mac's line, newer", wonAt: T0 - 5000, capturedAt: T0 - 60_000 },
  { id: 12, record: "node", recordId: "n2", cause: "replaced", lostText: "  my draft\nsecond line", lostNote: "my note",
    lostAt: T0 - 9000, wonText: "their newer draft", wonAt: T0 - 4000, capturedAt: T0 - 3_600_000 },
  { id: 11, record: "template", recordId: "Plan", cause: "deleted", lostText: "Plan", lostNote: "# Plan\n- one",
    lostAt: T0 - 9000, wonText: null, wonAt: T0 - 3000, capturedAt: T0 - 86_400_000 },
];
const STATUS_KEPT = {
  // Not configured — the list outlives a Leave — and no failures: the flag is for the list.
  configured: false, syncing: false, lastSyncedAt: null, error: null, failures: 0,
  pending: 0, blockedDeletes: null, notice: null, attention: null,
};
await kp.evaluate(
  ([list, st]) => {
    window.__PF_QA_CONFLICTS = list;
    window.__PF_QA_CONFLICTS_REV = 1;
    window.__PF_QA_STATUS_NOW = st;
    window.__PF_QA_EVENT("sync://status", { ...st, conflicts: list.length, conflictsRev: 1 });
  },
  [CONFLICTS, STATUS_KEPT],
);
await kp.waitForSelector(".sync-indicator", { timeout: 5000 });
const kIndicator = await kp.evaluate(() => {
  const b = document.querySelector(".sync-indicator");
  const dot = b.querySelector(".sync-indicator-dot");
  const dcs = dot && getComputedStyle(dot);
  return {
    title: b.title,
    label: b.getAttribute("aria-label"),
    slash: !!b.querySelector("line"),
    dot: !!dot,
    dotColor: dcs?.backgroundColor ?? null,
    dotPadding: dcs ? [dcs.paddingTop, dcs.paddingRight, dcs.paddingBottom, dcs.paddingLeft] : null,
  };
});
await shot("conflicts-indicator", kp.locator(".topbar"));
await kp.locator(".sync-indicator").click();
await kp.waitForSelector(".sync-conflict", { timeout: 5000 });
await kp.waitForTimeout(150);
const kOpen = await kp.evaluate(() => {
  const panel = document.querySelector(".settings-panel");
  const block = document.querySelector(".sync-conflicts-block");
  const p = panel.getBoundingClientRect();
  const r = block.getBoundingClientRect();
  return {
    scrolled: panel.scrollTop > 0,
    inView: r.top >= p.top - 0.5 && r.top < p.bottom,
    head: document.querySelector(".sync-conflicts-head span").textContent,
    rows: [...document.querySelectorAll(".sync-conflict")].map((li) => ({
      meta: li.querySelector(".sync-conflict-meta").textContent,
      lost: li.querySelector(".sync-conflict-lost").textContent,
      note: li.querySelector(".sync-conflict-note")?.textContent ?? null,
      won: li.querySelector(".sync-conflict-won")?.textContent ?? null,
      lostWhiteSpace: getComputedStyle(li.querySelector(".sync-conflict-lost")).whiteSpace,
    })),
  };
});
// Computed padding on every padded box the list adds (and the box it sits in).
const kPads = await kp.evaluate(() => {
  const out = {};
  for (const sel of [".sync-conflict", ".sync-conflict .mini-btn", ".sync-conflicts-head .mini-btn", ".settings-panel"]) {
    out[sel] = [...document.querySelectorAll(sel)].map((el) => {
      const cs = getComputedStyle(el);
      return [cs.paddingTop, cs.paddingRight, cs.paddingBottom, cs.paddingLeft];
    });
  }
  // The bare containers stay bare.
  for (const sel of [".sync-conflicts", ".sync-conflicts-block", ".sync-conflicts-head", ".sync-conflict-actions"]) {
    const cs = getComputedStyle(document.querySelector(sel));
    out[sel] = [[cs.paddingTop, cs.paddingRight, cs.paddingBottom, cs.paddingLeft]];
  }
  return out;
});
// The VISIBLE inset of an entry: from its edge to the text and buttons it holds.
const kInsets = await kp.evaluate(() =>
  [...document.querySelectorAll(".sync-conflict")].map((box) => {
    const b = box.getBoundingClientRect();
    const painted = [...box.querySelectorAll("*")].filter(
      (el) => el.tagName === "BUTTON" || (!el.closest("button") && [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim())),
    );
    const rs = painted.map((el) => el.getBoundingClientRect());
    const u = { top: Math.min(...rs.map((r) => r.top)), bottom: Math.max(...rs.map((r) => r.bottom)), left: Math.min(...rs.map((r) => r.left)) };
    const cs = getComputedStyle(box);
    return [u.top - b.top, b.bottom - u.bottom, u.left - b.left].map((v) => +v.toFixed(2)).concat([parseFloat(cs.paddingTop)]);
  }),
);
// Row hover: instant in, ~200ms out — read as COMPUTED durations in both states.
const kRow = kp.locator(".sync-conflict").nth(1);
await kp.mouse.move(5, 5);
const kRest = await kRow.evaluate((el) => getComputedStyle(el).transitionDuration);
await kRow.hover();
const kHover = await kRow.evaluate((el) => ({ d: getComputedStyle(el).transitionDuration, bg: getComputedStyle(el).backgroundColor }));
await shot("conflicts-list", kp.locator(".settings-panel"));
await kp.mouse.move(5, 5);
const kAfter = await kRow.evaluate((el) => getComputedStyle(el).transitionDuration);
// Copy: exactly `copyText` — the node's text, a blank line, its note — and the button says so.
await kRow.getByRole("button", { name: "Copy" }).click();
const kCopy = await kp.evaluate(() => ({
  clip: window.__PF_QA_CLIP.at(-1) ?? null,
  label: document.querySelectorAll(".sync-conflict")[1].querySelector(".sync-conflict-actions button").textContent,
}));
// A template's Copy is its body.
await kp.locator(".sync-conflict").nth(2).getByRole("button", { name: "Copy" }).click();
const kCopyTpl = await kp.evaluate(() => window.__PF_QA_CLIP.at(-1) ?? null);
// Dismiss: the id goes, and the list re-reads on the status that answers it.
await kp.locator(".sync-conflict").first().getByRole("button", { name: "Dismiss" }).click();
await kp.waitForFunction(() => document.querySelectorAll(".sync-conflict").length === 2, null, { timeout: 5000 });
const kDismiss = await kp.evaluate(() => ({
  call: window.__PF_QA_CALLS.filter((c) => c.cmd === "sync_dismiss_conflict").map((c) => c.args).at(-1) ?? null,
  rows: [...document.querySelectorAll(".sync-conflict-lost")].map((e) => e.textContent),
  label: document.querySelector(".sync-indicator")?.getAttribute("aria-label") ?? null,
}));
// Another window dismissed one entry and a pull kept a new one: the COUNT is unchanged,
// and the list must still re-read — it follows `conflictsRev`, not the count.
await kp.evaluate((st) => {
  const list = window.__PF_QA_CONFLICTS;
  window.__PF_QA_CONFLICTS = [
    { id: 14, record: "node", recordId: "n3", cause: "replaced", lostText: "kept in another window's absence", lostNote: "",
      lostAt: 1, wonText: "theirs", wonAt: 2, capturedAt: Date.now() },
    list[list.length - 1],
  ];
  window.__PF_QA_CONFLICTS_REV += 1;
  window.__PF_QA_EVENT("sync://status", { ...st, conflicts: 2, conflictsRev: window.__PF_QA_CONFLICTS_REV });
}, STATUS_KEPT);
await kp.waitForTimeout(200);
const kSameCount = await kp.evaluate(() => [...document.querySelectorAll(".sync-conflict-lost")].map((e) => e.textContent));
// Dismiss all asks in-app first; Cancel sends nothing.
await kp.locator(".sync-conflicts-head").getByRole("button", { name: "Dismiss all" }).click();
const kAsk = await kp.evaluate(() => ({
  ask: document.querySelector(".sync-conflicts-block .sync-ask")?.textContent.replace(/\s+/g, " ").trim() ?? null,
  calls: window.__PF_QA_CALLS.filter((c) => c.cmd === "sync_dismiss_conflicts").length,
}));
const kAskPads = await kp.evaluate(() => {
  const ask = document.querySelector(".sync-conflicts-block .sync-ask");
  if (!ask) return ["0px"];
  const cs = getComputedStyle(ask);
  return [cs.paddingTop, cs.paddingRight, cs.paddingBottom, cs.paddingLeft];
});
if (kAsk.ask) {
  await shot("conflicts-dismiss-all", kp.locator(".settings-panel"));
  // While the question is open a pull keeps another entry (id 15) — committed, but not
  // yet published, so this panel still shows 14 and 11. Confirming must not take it.
  await kp.evaluate(() => {
    window.__PF_QA_CONFLICTS = [
      { id: 15, record: "node", recordId: "n4", cause: "replaced", lostText: "kept while you were deciding", lostNote: "",
        lostAt: 1, wonText: "theirs", wonAt: 2, capturedAt: Date.now() },
      ...window.__PF_QA_CONFLICTS,
    ];
  });
  await kp.locator(".sync-conflicts-block .sync-ask").getByRole("button", { name: "Dismiss all" }).click();
}
await kp.waitForFunction(() => document.querySelectorAll(".sync-conflict").length === 1, null, { timeout: 5000 }).catch(() => {});
const kAll = await kp.evaluate(() => ({
  calls: window.__PF_QA_CALLS.filter((c) => c.cmd === "sync_dismiss_conflicts").length,
  args: window.__PF_QA_CALLS.filter((c) => c.cmd === "sync_dismiss_conflicts").map((c) => c.args).at(-1) ?? null,
  left: (window.__PF_QA_CONFLICTS ?? []).map((c) => c.id),
  rows: [...document.querySelectorAll(".sync-conflict-lost")].map((e) => e.textContent),
}));
// The one kept meanwhile, dismissed on its own: the list and the indicator go.
await kp.locator(".sync-conflict").first().getByRole("button", { name: "Dismiss" }).click().catch(() => {});
await kp.waitForFunction(() => !document.querySelector(".sync-conflict"), null, { timeout: 5000 }).catch(() => {});
const kGone = await kp.evaluate(() => ({
  list: !!document.querySelector(".sync-conflicts-block"),
  indicator: !!document.querySelector(".sync-indicator"),
}));
// Trouble AND kept text: the slashed cloud keeps its alarm, and the dot and the count ride on it.
await kp.evaluate((st) => {
  window.__PF_QA_CONFLICTS = [{ id: 20, record: "node", recordId: "n1", cause: "replaced", lostText: "x", lostNote: "", lostAt: 1, wonText: "y", wonAt: 2, capturedAt: Date.now() }];
  window.__PF_QA_EVENT("sync://status", { ...st, configured: true, failures: 2, error: "the sync server is not answering", conflicts: 1, conflictsRev: 9 });
}, STATUS_KEPT);
await kp.waitForTimeout(100);
const kBoth = await kp.evaluate(() => {
  const b = document.querySelector(".sync-indicator");
  return b && { label: b.getAttribute("aria-label"), title: b.title, slash: !!b.querySelector("line"), dot: !!b.querySelector(".sync-indicator-dot") };
});
const allEqual = (pads) => pads.length > 0 && pads.every((p) => new Set(p).size === 1 && p[0] !== "0px");
const allZero = (pads) => pads.every((p) => p.every((v) => v === "0px"));
const conflictChecks = [
  ["conflicts: the indicator shows with no failures (any phase), a plain cloud with an amber dot, and its title names the count", kIndicator.title === "3 sync conflicts kept — see Settings ▸ Sync" && kIndicator.label === kIndicator.title && !kIndicator.slash && kIndicator.dot && /255, 186, 74/.test(kIndicator.dotColor ?? "")],
  ["conflicts: …the dot is a bare circle (no padding)", allZero([kIndicator.dotPadding ?? ["1px"]])],
  ["conflicts: a click opens Settings with the list scrolled into view", kOpen.scrolled && kOpen.inView],
  ["conflicts: entries newest first, each with its cause", kOpen.head === "Kept from sync conflicts · 3" && kOpen.rows.length === 3 && kOpen.rows[0].meta.startsWith("Another device's edit — replaced by yours ·") && kOpen.rows[1].meta.startsWith("Your edit — replaced by a newer one from another device ·") && kOpen.rows[2].meta.startsWith("Your template edit — the template was deleted on another device ·")],
  ["conflicts: the kept text as typed (pre-wrap), its note, and what it is now — no 'now' for a delete", kOpen.rows[1].lost === "  my draft\nsecond line" && kOpen.rows[1].lostWhiteSpace === "pre-wrap" && kOpen.rows[1].note === "my note" && kOpen.rows[1].won === "Now: their newer draft" && kOpen.rows[2].won === null && kOpen.rows[2].note === "# Plan\n- one"],
  ["conflicts: Copy writes exactly copyText (text, blank line, note) and says Copied", kCopy.clip === "  my draft\nsecond line\n\nmy note" && kCopy.label === "Copied"],
  ["conflicts: …a template's Copy is its body", kCopyTpl === "# Plan\n- one"],
  ["conflicts: Dismiss sends the id and the row goes (the list re-reads on the answering status)", kDismiss.call?.id === 13 && JSON.stringify(kDismiss.rows) === JSON.stringify(["  my draft\nsecond line", "Plan"]) && kDismiss.label === "2 sync conflicts kept — see Settings ▸ Sync"],
  ["conflicts: the list re-reads on conflictsRev — a same-count change from another window shows", JSON.stringify(kSameCount) === JSON.stringify(["kept in another window's absence", "Plan"])],
  ["conflicts: Dismiss all asks in-app first, saying the text goes for good", /^Dismiss all 2\? The kept text is gone for good\./.test(kAsk.ask ?? "") && kAsk.calls === 0],
  ["conflicts: …once confirmed it dismisses only what the panel showed: the invoke carries upTo = 14 (the newest id shown), and an entry kept meanwhile (15) survives and shows", kAll.calls === 1 && kAll.args?.upTo === 14 && JSON.stringify(kAll.left) === "[15]" && JSON.stringify(kAll.rows) === JSON.stringify(["kept while you were deciding"])],
  ["conflicts: …and once that one is dismissed too, the list and the indicator are gone", !kGone.list && !kGone.indicator],
  ["conflicts: failures AND kept text: the slashed cloud, the dot, and both in the label", kBoth?.slash && kBoth.dot && kBoth.label === "Sync needs attention · 1 sync conflict kept — see Settings ▸ Sync" && /the sync server is not answering · 1 sync conflict kept/.test(kBoth.title)],
  ["conflicts: every padded box is padded equally on all four sides (computed)", allEqual(kPads[".sync-conflict"]) && allEqual(kPads[".sync-conflict .mini-btn"]) && allEqual(kPads[".sync-conflicts-head .mini-btn"]) && allEqual(kPads[".settings-panel"]) && allEqual([kAskPads])],
  ["conflicts: the bare list, head and actions row carry no padding", allZero(kPads[".sync-conflicts"]) && allZero(kPads[".sync-conflicts-block"]) && allZero(kPads[".sync-conflicts-head"]) && allZero(kPads[".sync-conflict-actions"])],
  ["conflicts: an entry's VISIBLE insets are its padding on top, bottom and left (to the text and buttons)", kInsets.length === 3 && kInsets.every(([t, bt, l, p]) => Math.max(t, bt, l) - Math.min(t, bt, l) <= 0.6 && Math.abs(l - p) <= 0.6)],
  ["conflicts: row hover arrives instantly and fades out (computed 0.2s at rest, 0s hovered, 0.2s after)", kRest === "0.2s" && kHover.d === "0s" && kAfter === "0.2s" && /255, 186, 74, 0\.14/.test(kHover.bg)],
];

// ---- 14. Mobile: first run, pairing (Phase 8.2 / 8.3) ---------------------------------
// A page that IS mobile: index.html is served with `<html data-platform="mobile">`, as the
// pf-platform plugin stamps it before any script — `isMobile` is read once at module load,
// and the first assertion is that it took (attack-verify 16). Its store starts EMPTY and
// unconfigured, so it opens on the pairing screen.
const mobilePage = async (snapshot, init = () => {}) => {
  const p = await b.newPage({ viewport: { width: 1024, height: 1366 }, deviceScaleFactor: 2, colorScheme: "dark" });
  p.on("pageerror", (e) => errors.push(String(e)));
  p.on("console", (m) => {
    if (m.type() === "error") errors.push(m.text());
  });
  await p.route(URL_ + "/", async (route) => {
    const res = await route.fetch();
    const html = (await res.text()).replace("<html lang=\"en\">", '<html lang="en" data-platform="mobile">');
    await route.fulfill({ response: res, body: html, headers: { ...res.headers(), "content-type": "text/html" } });
  });
  await p.addInitScript(tauriStub, snapshot);
  await p.addInitScript(init);
  await p.goto(URL_, { waitUntil: "domcontentloaded" });
  return p;
};
const padsOf = (page, sels) =>
  page.evaluate((list) => {
    const out = {};
    for (const sel of list) {
      const el = document.querySelector(sel);
      if (!el) continue;
      const cs = getComputedStyle(el);
      out[sel] = [cs.paddingTop, cs.paddingRight, cs.paddingBottom, cs.paddingLeft];
    }
    return out;
  }, sels);
/** The touch rule — 44 pt hit areas that LOOK unchanged (`.touch-hit`) — measured per
 * control: its computed padding; whether its box is its content and no more (line box +
 * padding + border: no `min-height` stretching it); the VISIBLE insets from its text's range
 * to its inner edges, top/right/bottom/left (the reviewers' "ink" measure, which found 14 px
 * against 7.4 when a min-height did the stretching; the right one is left out of the
 * comparison, since a full-width row's label is left-aligned); and `elementFromPoint` on each edge of
 * its 44 px target, 1 px in, through its centre — every one must land on the control. `box`
 * names an inner element whose box is measured instead of the hit element's (the pairing
 * input, whose 44 pt target is the label around it). */
const touchOf = (page, list) =>
  page.evaluate((items) => {
    const out = {};
    for (const [sel, boxSel] of items) {
      const el = document.querySelector(sel);
      if (!el) {
        out[sel] = null;
        continue;
      }
      const box = boxSel ? el.querySelector(boxSel) : el;
      const cs = getComputedStyle(box);
      const px = (v) => parseFloat(v);
      const r = box.getBoundingClientRect();
      const natural = px(cs.lineHeight) + px(cs.paddingTop) + px(cs.paddingBottom) + px(cs.borderTopWidth) + px(cs.borderBottomWidth);
      let insets = null;
      if (!boxSel) {
        const range = document.createRange();
        range.selectNodeContents(box);
        const rects = [...range.getClientRects()].filter((q) => q.width > 0 && q.height > 0);
        if (rects.length) {
          const t = Math.min(...rects.map((q) => q.top));
          const b = Math.max(...rects.map((q) => q.bottom));
          const l = Math.min(...rects.map((q) => q.left));
          const rr = Math.max(...rects.map((q) => q.right));
          const bt = px(cs.borderTopWidth), bl = px(cs.borderLeftWidth);
          insets = [t - r.top - bt, r.right - rr - bl, r.bottom - b - bt, l - r.left - bl].map((v) => Math.round(v * 10) / 10);
        }
      }
      const hr = el.getBoundingClientRect();
      const cx = hr.left + hr.width / 2;
      const cy = hr.top + hr.height / 2;
      const hy = Math.max(22, hr.height / 2) - 1;
      const hx = Math.max(22, hr.width / 2) - 1;
      const hits = [[cx, cy - hy], [cx + hx, cy], [cx, cy + hy], [cx - hx, cy]].map(([x, y]) => {
        const at = document.elementFromPoint(x, y);
        return !!at && (at === el || el.contains(at));
      });
      // …and its own centre lands on the CONTROL itself (the field, not the label around it):
      // the extension must sit behind what it extends.
      const atCentre = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      const centre = !!atCentre && (atCentre === box || box.contains(atCentre));
      out[sel] = {
        pads: [cs.paddingTop, cs.paddingRight, cs.paddingBottom, cs.paddingLeft],
        h: Math.round(r.height * 100) / 100,
        natural: Math.round(natural * 100) / 100,
        insets,
        hits,
        centre,
        hitH: Math.round(Math.max(44, hr.height)),
      };
    }
    return out;
  }, list);
/** Equal computed padding, a box no taller than its content, and every edge of the 44 px
 * target landing on the control — and, where the control holds text, the visible insets
 * within 1.5 px of each other (the stretched boxes measured 2:1). */
const touchOk = (t) =>
  !!t &&
  new Set(t.pads).size === 1 &&
  t.pads[0] !== "0px" &&
  Math.abs(t.h - t.natural) <= 0.5 &&
  t.h < 44 &&
  t.hits.every(Boolean) &&
  t.centre &&
  (t.insets == null || Math.max(t.insets[0], t.insets[2], t.insets[3]) - Math.min(t.insets[0], t.insets[2], t.insets[3]) <= 1.5);

const EMPTY = { rev: 1, nodes: [], canUndo: false, canRedo: false };
const pm = await mobilePage(EMPTY);
await pm.waitForSelector(".pair-screen", { timeout: 15000 });
const mobileTook = await pm.evaluate(() => ({
  platform: document.documentElement.dataset.platform ?? null,
  bg: getComputedStyle(document.querySelector(".app-shell")).backgroundColor,
}));
const firstRun = await pm.evaluate(() => ({
  screen: !!document.querySelector(".pair-screen"),
  rows: document.querySelectorAll(".vrow").length,
  outline: !!document.querySelector(".outline-scroll"),
  title: document.querySelector(".pair-title")?.textContent ?? null,
  lede: document.querySelector(".pair-lede")?.textContent ?? null,
  focused: document.activeElement?.classList.contains("pair-input") ?? false,
}));
await pm.screenshot({ path: `${OUT}/14-first-run.png` });
/** Paste `text` into the pairing field as the browser would; whether the default (inserting
 * it) was cancelled, and what the field and the DOM hold afterwards. */
const pastePair = (text) =>
  pm.evaluate((t) => {
    const input = document.querySelector(".pair-input");
    input.focus();
    const dt = new DataTransfer();
    dt.setData("text/plain", t);
    const ev = new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true });
    const notCancelled = input.dispatchEvent(ev);
    return { notCancelled, value: input.value, inDom: document.documentElement.outerHTML.includes(t) };
  }, text);
const pairCalls = () => pm.evaluate(() => window.__PF_QA_CALLS.filter((c) => c.cmd === "sync_pair").map((c) => c.args));
// A paste: straight to the backend, never into the field or the DOM.
await pm.evaluate(() => (window.__PF_QA_PAIR_RESULT = { outcome: "paired", hubNodes: 63, hubTemplates: 3, backup: null }));
const pasted = await pastePair(QA_GOLDEN_CODE);
await pm.waitForTimeout(100);
const pastedCall = (await pairCalls()).at(-1);
// The typed fallback: the field is UNCONTROLLED, so what is typed is never in the DOM, and
// Pair sends it and empties the field.
await pm.fill(".pair-input", QA_GOLDEN_CODE);
const typedInDom = await pm.evaluate((t) => document.documentElement.outerHTML.includes(t), QA_GOLDEN_CODE);
await pm.getByRole("button", { name: "Pair", exact: true }).click();
await pm.waitForTimeout(100);
const typedCall = (await pairCalls()).at(-1);
const typedAfter = await pm.evaluate((t) => ({ value: document.querySelector(".pair-input").value, inDom: document.documentElement.outerHTML.includes(t) }), QA_GOLDEN_CODE);
// A refusal: verbatim, and the field keeps focus for the next paste (it is never disabled).
const PAIR_REFUSAL = "The hub refused this code's credentials — its bearer may have changed since the code was copied. Copy a fresh code on the Mac.";
await pm.evaluate((e) => {
  window.__PF_QA_PAIR_ERROR = e;
  window.__PF_QA_PAIR_DELAY = 400;
}, PAIR_REFUSAL);
await pastePair(QA_GOLDEN_CODE.replace("pmrh", "pmrj"));
await pm.waitForTimeout(120);
// While the hub is being asked: busy is said (aria-busy, a status line) — the field is NOT
// disabled and keeps focus (disabling it would blur it, and the next paste would go nowhere).
const busyView = await pm.evaluate(() => {
  const input = document.querySelector(".pair-input");
  return {
    disabled: input.disabled,
    ariaBusy: input.getAttribute("aria-busy"),
    focused: document.activeElement === input,
    status: document.querySelector(".pair-status")?.textContent ?? null,
  };
});
await pm.waitForSelector(".pair-error", { timeout: 5000 });
await pm.evaluate(() => (window.__PF_QA_PAIR_DELAY = 0));
await pm.waitForTimeout(50);
const refused = await pm.evaluate(() => ({
  error: document.querySelector(".pair-error")?.textContent ?? null,
  role: document.querySelector(".pair-error")?.getAttribute("role") ?? null,
  focused: document.activeElement?.classList.contains("pair-input") ?? false,
  disabled: document.querySelector(".pair-input").disabled,
}));
await pm.screenshot({ path: `${OUT}/14-refused.png` });
const pairPads = await padsOf(pm, [".pair-card", ".pair-input", ".pair-submit", ".pair-error"]);
const pairTouch = await touchOf(pm, [[".pair-submit"], [".pair-input-hit", ".pair-input"]]);
// A tap on the input's hit margin — above the field, outside its box — focuses it.
const pairMarginTap = await (async () => {
  const r = await pm.evaluate(() => {
    document.querySelector(".pair-input").blur();
    const b = document.querySelector(".pair-input").getBoundingClientRect();
    return { x: b.left + b.width / 2, y: b.top - 3, blurred: document.activeElement !== document.querySelector(".pair-input") };
  });
  await pm.mouse.click(r.x, r.y);
  await pm.waitForTimeout(50);
  return { ...r, focused: await pm.evaluate(() => document.activeElement === document.querySelector(".pair-input")) };
})();
await pm.evaluate(() => (window.__PF_QA_PAIR_ERROR = undefined));
// A store with an outline of its own: the backend asks first; the ask states both counts
// and where the backup goes; "Replace and pair" re-sends THE SAME code, confirmed.
// The ask carries the pasteboard count the paste was read at (`pasteMark`), and "Replace
// and pair" must hand THAT back — re-read at the confirmation, the clear would wipe whatever
// the user copied while the ask was up (attack-security m6).
await pm.evaluate(() => (window.__PF_QA_PAIR_RESULT = { outcome: "confirm", preview: { hubNodes: 63, hubTemplates: 3, localNodes: 11046, localTemplates: 3 }, pasteMark: 17 }));
await pastePair(QA_GOLDEN_CODE);
await pm.waitForSelector(".pair-ask", { timeout: 5000 });
const askCall = (await pairCalls()).at(-1);
const ask = await pm.evaluate((t) => ({
  text: document.querySelector(".pair-ask")?.textContent.replace(/\s+/g, " ").trim() ?? null,
  inDom: document.documentElement.outerHTML.includes(t),
}), QA_GOLDEN_CODE);
await pm.screenshot({ path: `${OUT}/14-confirm.png` });
Object.assign(pairPads, await padsOf(pm, [".pair-ask", ".pair-ask .mini-btn"]));
const callsAtAsk = (await pairCalls()).length;
await pm.evaluate(() => (window.__PF_QA_PAIR_RESULT = { outcome: "paired", hubNodes: 63, hubTemplates: 3, backup: "/c/Archive/pre-join-x.json" }));
await pm.getByRole("button", { name: "Replace and pair" }).click();
await pm.waitForTimeout(100);
const confirmedCall = (await pairCalls()).at(-1);
// Joining: the screen says it is fetching the outline…
await pm.evaluate(() => {
  window.__PF_QA_SYNC_CONFIG = { url: "http://127.0.0.1:47011", accessClientId: "", enabled: true, hasBearer: true, hasAccessSecret: false, deviceId: "d", mode: "join", phase: "joinPending", attention: null, canSeed: false, canPair: true, canCopyPairing: false };
  window.__PF_QA_EVENT("sync://config", null);
});
await pm.waitForTimeout(150);
const joiningView = await pm.evaluate(() => ({
  screen: !!document.querySelector(".pair-screen"),
  status: document.querySelector(".pair-status")?.textContent ?? null,
  field: !!document.querySelector(".pair-input"),
  banner: !!document.querySelector(".join-pending"),
}));
// A failing first pull: the error and "Try again" — and the card's insets equal on all four
// sides, its last row adding none of its own (`.settings-actions`' 6 px made it 24.75 against
// 18.75).
await pm.evaluate(() =>
  window.__PF_QA_EVENT("sync://status", {
    configured: true, syncing: false, lastSyncedAt: null, error: "the sync server is not answering", failures: 1, pending: 0,
    blockedDeletes: null, holdKills: null, holdThreshold: null, notice: null, attention: null, conflicts: 0, conflictsRev: 0,
  }),
);
await pm.waitForSelector(".pair-card .settings-actions .mini-btn", { timeout: 3000 });
const cardInsets = await pm.evaluate(() => {
  const c = document.querySelector(".pair-card");
  const r = c.getBoundingClientRect();
  const first = c.firstElementChild.getBoundingClientRect();
  const btn = c.querySelector(".settings-actions .mini-btn").getBoundingClientRect();
  const pad = parseFloat(getComputedStyle(c).paddingTop);
  return { pad, top: Math.round((first.top - r.top) * 100) / 100, bottom: Math.round((r.bottom - btn.bottom) * 100) / 100 };
});
await pm.evaluate(() =>
  window.__PF_QA_EVENT("sync://status", {
    configured: true, syncing: false, lastSyncedAt: null, error: null, failures: 0, pending: 0,
    blockedDeletes: null, holdKills: null, holdThreshold: null, notice: null, attention: null, conflicts: 0, conflictsRev: 0,
  }),
);
// …and goes away by itself when the joined outline lands — FOLDED (D8.15): a three-level
// tree arrives as the bootstrap delta and only its roots render; opening the first root
// shows its child still folded (its own child stays hidden).
await pm.evaluate(() => {
  const T = 1700000000;
  const n = (id, parent, position, text) => ({ id, parent, position, text, note: "", kind: "bulletPoint", isCompleted: false, completedAt: null, isHighlighted: false, createdAt: T, updatedAt: T, boldRanges: [], italicRanges: [], underlineRanges: [], focusPosition: null, stage: "planning", prefersExecuting: false });
  window.__PF_QA_DELTA(
    [
      { type: "upsert", node: n("j1", null, 1024, "Joined root") },
      { type: "upsert", node: n("j2", "j1", 1024, "Joined child") },
      { type: "upsert", node: n("j3", "j2", 1024, "Joined grandchild") },
      { type: "upsert", node: n("j4", null, 2048, "Second root") },
    ],
    "sync-bootstrap",
  );
});
await pm.waitForTimeout(250);
const rowTexts = () => pm.evaluate(() => [...document.querySelectorAll(".node-row")].map((r) => r.textContent.trim()));
const joinedView = await pm.evaluate(() => ({
  screen: !!document.querySelector(".pair-screen"),
  rows: [...document.querySelectorAll(".node-row")].map((r) => r.textContent.trim()),
}));
await pm.screenshot({ path: `${OUT}/14-joined-folded.png` });
await pm.locator(".node-row", { hasText: "Joined root" }).first().locator(".chevron").first().click({ force: true }).catch(() => {});
await pm.waitForTimeout(400);
const joinedOpened = await rowTexts();
// Mobile Settings: no Data section, no Finder.
await pm.evaluate(() => {
  window.__PF_QA_SYNC_CONFIG = { ...window.__PF_QA_SYNC_CONFIG, phase: "joined" };
  window.__PF_QA_EVENT("sync://config", null);
});
await pm.locator('.topbar .bar-btn[title="Settings"]').click();
await pm.waitForSelector(".settings-panel", { timeout: 5000 });
await pm.waitForTimeout(150);
const mobileNoIdFootnote = await (async () => {
  await pm.evaluate(() => {
    window.__PF_QA_SYNC_CONFIG = { ...window.__PF_QA_SYNC_CONFIG, deviceId: "" };
    window.__PF_QA_EVENT("sync://config", null);
  });
  await pm.waitForTimeout(150);
  const t = await pm.evaluate(() => [...document.querySelectorAll(".settings-panel .settings-footnote")].map((f) => f.textContent.replace(/\s+/g, " ").trim()).find((x) => x.startsWith("this device:")) ?? null);
  await pm.evaluate(() => {
    window.__PF_QA_SYNC_CONFIG = { ...window.__PF_QA_SYNC_CONFIG, deviceId: "d" };
    window.__PF_QA_EVENT("sync://config", null);
  });
  await pm.waitForTimeout(150);
  return t;
})();
const mobileSettings = await pm.evaluate(() => {
  const panel = document.querySelector(".settings-panel");
  return {
    sections: [...panel.querySelectorAll(".settings-section")].map((s) => s.textContent.trim()),
    finder: [...panel.querySelectorAll("button")].some((b) => /Finder/.test(b.textContent)),
    server: panel.querySelector(".sync-server")?.textContent ?? null,
    repair: [...panel.querySelectorAll("button")].some((b) => b.textContent.trim() === "Paste a fresh pairing code"),
    fields: panel.querySelectorAll(".settings-row-stack input").length,
  };
});
await pm.screenshot({ path: `${OUT}/14-mobile-settings.png` });
// Mobile Settings ▸ Sync's hold takes TWO taps, as the popover's does (attack-security m16 —
// one `SendDeletions` for both): the first only arms it. (The Mac's one click is pinned in 12d.)
await pm.evaluate(() =>
  window.__PF_QA_EVENT("sync://status", {
    configured: true, syncing: false, lastSyncedAt: null, error: "sync paused", failures: 1, pending: 0,
    blockedDeletes: 62, holdKills: 62, holdThreshold: 50, notice: null, attention: null, conflicts: 0, conflictsRev: 0,
  }),
);
await pm.waitForSelector(".settings-panel .sync-confirm .mini-btn", { timeout: 3000 });
const mobileConfirms = () => pm.evaluate(() => window.__PF_QA_CALLS.filter((c) => c.cmd === "sync_confirm_mass_delete").length);
const mobileHoldBtn = pm.locator(".settings-panel .sync-confirm .mini-btn");
await mobileHoldBtn.click();
const mobileHoldOne = { calls: await mobileConfirms(), label: ((await mobileHoldBtn.textContent()) ?? "").trim() };
await mobileHoldBtn.click();
const mobileHoldTwo = { calls: await mobileConfirms(), label: ((await mobileHoldBtn.textContent()) ?? "").trim() };

// No flash: a store whose phase is still on its way paints NO pairing screen — sampled
// every frame while `sync_phase` takes 300 ms (here the answer is "joined", with no rows).
const np = await mobilePage(EMPTY, () => {
  window.__PF_QA_PHASE_DELAY = 300;
  window.__PF_QA_SYNC_CONFIG = { phase: "joined" };
});
const flashed = await np.evaluate(
  () =>
    new Promise((resolve) => {
      let seen = false;
      const t0 = performance.now();
      const tick = () => {
        if (document.querySelector(".pair-screen")) seen = true;
        if (performance.now() - t0 < 700) requestAnimationFrame(tick);
        else resolve({ seen, shell: !!document.querySelector(".app-shell") });
      };
      tick();
    }),
);
await np.close();

// The DURABLE fold (D8.15): a window that missed the bootstrap delta takes the store's mark
// when it loads and folds the whole outline — on the Mac too (Q8-7).
const JOIN_FOLD_NODES = [
  node("f1", null, 1024, "Fold root", "bulletPoint"),
  node("f2", "f1", 1024, "Fold child", "bulletPoint"),
  node("f3", "f2", 1024, "Fold grandchild", "bulletPoint"),
  node("f4", null, 2048, "Fold second root", "bulletPoint"),
];
const fdp = await b.newPage({ viewport: { width: 1100, height: 800 }, deviceScaleFactor: 2, colorScheme: "dark" });
fdp.on("pageerror", (e) => errors.push(String(e)));
await fdp.addInitScript(tauriStub, { rev: 1, nodes: JOIN_FOLD_NODES, canUndo: false, canRedo: false });
await fdp.addInitScript(() => (window.__PF_QA_JOIN_FOLD = true));
await fdp.goto(URL_, { waitUntil: "domcontentloaded" });
await fdp.waitForSelector(".node-row", { timeout: 15000 });
await fdp.waitForTimeout(300);
const foldAtLoad = await fdp.evaluate(() => ({
  rows: [...document.querySelectorAll(".node-row")].map((r) => r.textContent.trim()),
  taken: window.__PF_QA_CALLS.filter((c) => c.cmd === "take_join_fold").length,
}));
await fdp.close();

// A window that MISSED the bootstrap delta and has not noticed the rev gap yet (the review's
// #7): the `sync://config` after the Join asks the fold, is told to reload first — it used to
// fold its old ids and then reload the joined outline expanded — and folds the JOINED
// outline once it holds it.
const fgp = await b.newPage({ viewport: { width: 1100, height: 800 }, deviceScaleFactor: 2, colorScheme: "dark" });
fgp.on("pageerror", (e) => errors.push(String(e)));
await fgp.addInitScript(tauriStub, { rev: 1, nodes: [node("old1", null, 1024, "The old outline", "bulletPoint"), node("old2", "old1", 1024, "Its child", "bulletPoint")], canUndo: false, canRedo: false });
await fgp.goto(URL_, { waitUntil: "domcontentloaded" });
await fgp.waitForSelector(".node-row", { timeout: 15000 });
await fgp.waitForTimeout(200);
const gapBefore = await fgp.evaluate(() => [...document.querySelectorAll(".node-row")].map((r) => r.textContent.trim()));
await fgp.evaluate(() => {
  const T = 1700000000;
  const n = (id, parent, position, text) => ({ id, parent, position, text, note: "", kind: "bulletPoint", isCompleted: false, completedAt: null, isHighlighted: false, createdAt: T, updatedAt: T, structureUpdatedAt: T, boldRanges: [], italicRanges: [], underlineRanges: [], focusPosition: null, stage: "planning", prefersExecuting: false, isCollapsed: false });
  window.__PF_QA_MISS([{ type: "delete", id: "old2" }, { type: "delete", id: "old1" }]);
  const r = window.__PF_QA_MISS([
    { type: "upsert", node: n("g1", null, 1024, "Gap root") },
    { type: "upsert", node: n("g2", "g1", 1024, "Gap child") },
    { type: "upsert", node: n("g3", "g2", 1024, "Gap grandchild") },
    { type: "upsert", node: n("g4", null, 2048, "Gap second root") },
  ]);
  window.__PF_QA_JOIN_FOLD = true;
  window.__PF_QA_JOIN_FOLD_REV = r;
  window.__PF_QA_GAP_CALLS = window.__PF_QA_CALLS.length;
  window.__PF_QA_EVENT("sync://config", null);
});
await fgp.waitForTimeout(500);
const gapAfter = await fgp.evaluate(() => {
  const after = window.__PF_QA_CALLS.slice(window.__PF_QA_GAP_CALLS);
  return {
    rows: [...document.querySelectorAll(".node-row")].map((r) => r.textContent.trim()),
    answers: after.filter((c) => c.cmd === "take_join_fold").map((c) => c.args.ask),
    snapshots: after.filter((c) => c.cmd === "snapshot").length,
    markLeft: !!window.__PF_QA_JOIN_FOLD,
  };
});
await fgp.close();

// ---- 14b. Mobile shell (Phase 2): the platform module at iPad sizes -------------------
// Phase 2's mobile pages. `shellPage` is `mobilePage`'s proven route rewrite (attack-p2-0
// N4) stamping what the pf-platform plugin stamps on a real device — `<html
// data-platform="mobile" data-idiom="pad|phone">` — over a JOINED store, so the outline
// shows (no pairing card). Not Playwright's isMobile/hasTouch: the iPad's trackpad is a
// mouse. Later Phase 2 steps add their checks to this section (the in-app menus, the
// dock by width, Settings, the TopBar); its checks are `shellChecks`.
const SHELL_JOINED = { url: "http://127.0.0.1:47011", accessClientId: "", enabled: true, hasBearer: true, hasAccessSecret: false, deviceId: "d", mode: "join", phase: "joined", attention: null, canSeed: false, canPair: true, canCopyPairing: false };
// The in-app menus' fixture (`menus_match_the_qa_fixture` pins it to the store's model),
// handed to every shell page's stub as `__PF_QA_MENUS`.
const MENUS_FIXTURE = JSON.parse(readFileSync(new URL("../src-tauri/src/menus_fixture.json", import.meta.url), "utf8"));
const shellPage = async (snapshot, { width = 1024, height = 1366, idiom = "pad", init = () => {}, hasTouch = false } = {}) => {
  // `hasTouch` (Phase 11's touch pages, section 21): a touchscreen, so `(any-hover: none)` holds
  // and trusted `touchscreen.tap`s reach the page. Every Phase 2 page opens without one — the
  // iPad's trackpad is a mouse.
  const p = await b.newPage({ viewport: { width, height }, deviceScaleFactor: 2, colorScheme: "dark", hasTouch });
  p.on("pageerror", (e) => errors.push(String(e)));
  p.on("console", (m) => {
    if (m.type() === "error") errors.push(m.text());
  });
  await p.route(URL_ + "/", async (route) => {
    const res = await route.fetch();
    const stamp = idiom ? ` data-platform="mobile" data-idiom="${idiom}"` : ' data-platform="mobile"';
    const html = (await res.text()).replace("<html lang=\"en\">", `<html lang="en"${stamp}>`);
    await route.fulfill({ response: res, body: html, headers: { ...res.headers(), "content-type": "text/html" } });
  });
  await p.addInitScript(tauriStub, snapshot);
  await p.addInitScript((cfg) => {
    window.__PF_QA_SYNC_CONFIG = cfg;
  }, SHELL_JOINED);
  await p.addInitScript((m) => {
    window.__PF_QA_MENUS = m;
  }, MENUS_FIXTURE);
  await p.addInitScript(init);
  await p.goto(URL_, { waitUntil: "domcontentloaded" });
  await p.waitForSelector(".node-row", { timeout: 15000 });
  return p;
};
const shellStampsOf = (pg) =>
  pg.evaluate(() => {
    const d = document.documentElement.dataset;
    return { platform: d.platform ?? null, idiom: d.idiom ?? null, width: d.width ?? null, pointer: d.pointer ?? null };
  });
const shellFrames = (pg) => pg.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

// Q2.5: the platform module's answers — the stamps it reads and the ones it keeps current —
// and none of them on the desktop.
const shellMain = await shellPage(SNAPSHOT);
const shellStamps = await shellStampsOf(shellMain);
await shellMain.setViewportSize({ width: 699, height: 1366 });
await shellFrames(shellMain);
const shellAt699 = (await shellStampsOf(shellMain)).width;
await shellMain.setViewportSize({ width: 700, height: 1366 });
await shellFrames(shellMain);
const shellAt700 = (await shellStampsOf(shellMain)).width;
await shellMain.setViewportSize({ width: 1024, height: 1366 });
await shellFrames(shellMain);
const shellBack = (await shellStampsOf(shellMain)).width;
const shellPhonePage = await shellPage(SNAPSHOT, { width: 1100, height: 800, idiom: "phone" });
const shellPhone = await shellStampsOf(shellPhonePage);
await shellPhonePage.close();
const shellDesktop = await shellStampsOf(page);

// Q2.44: the pointer watch only RECORDS in pointerdown (Phase 10 rules 2 and 3) and
// publishes a frame after the release: a capture listener registered AFTER the watch's
// still reads the old kind during a touch's pointerdown, the press is never cancelled, and
// the kind lands two frames after its pointerup — or its pointercancel.
const shellPointer = await shellMain.evaluate(async () => {
  const html = document.documentElement;
  const frames = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  const out = { initial: html.dataset.pointer ?? null };
  let seenInDown = null;
  window.addEventListener("pointerdown", () => (seenInDown = html.dataset.pointer ?? null), { capture: true, once: true });
  const row = document.querySelector(".node-row");
  const r = row.getBoundingClientRect();
  const at = { bubbles: true, cancelable: true, composed: true, clientX: r.left + 40, clientY: r.top + r.height / 2 };
  const down = new PointerEvent("pointerdown", { ...at, pointerType: "touch", pointerId: 7, isPrimary: true });
  row.dispatchEvent(down);
  out.inDown = seenInDown;
  out.afterDown = html.dataset.pointer ?? null;
  out.downPrevented = down.defaultPrevented;
  row.dispatchEvent(new PointerEvent("pointerup", { ...at, pointerType: "touch", pointerId: 7, isPrimary: true }));
  out.afterUp = html.dataset.pointer ?? null;
  await frames();
  out.afterFrames = html.dataset.pointer ?? null;
  row.dispatchEvent(new PointerEvent("pointerdown", { ...at, pointerType: "pen", pointerId: 9 }));
  row.dispatchEvent(new PointerEvent("pointercancel", { ...at, pointerType: "pen", pointerId: 9 }));
  await frames();
  out.afterPenCancel = html.dataset.pointer ?? null;
  return out;
});
await shellMain.mouse.click(512, 22);
await shellFrames(shellMain);
shellPointer.afterMouse = (await shellStampsOf(shellMain)).pointer;
await shellMain.close();

// ---- 14b · the in-app confirm (Phase 2 C5b): `confirmAction()` on mobile ----------------
// Mobile has no native alert: `confirmAction()` asks through AskHost, following the SPARC
// Design System — its Confirm Modal for a non-destructive step (Discard), a delete confirm
// on its Modal for a delete (amber, ⌘Z undoes), and its Hold To Confirm Button for a
// delete nothing undoes (a template). Never the dialog plugin (attack-p2-0 N1: its iOS
// alert resolves only from its buttons). Modal, keyboard-swallowing and focus-keeping
// (attack-p2-1 M2): Tab never indents the row behind it, Escape closes only the ask.
const ASK_NODES = [
  node("ak1", null, 0, "A big parent", "bulletPoint"),
  ...Array.from({ length: 11 }, (_, i) => node(`ak1c${i}`, "ak1", i * 1024, `Child ${i}`, "bulletPoint")),
  node("ak2", null, 1024, "Keep the caret here", "bulletPoint"),
];
const askPage = await shellPage({ rev: 1, nodes: ASK_NODES, canUndo: false, canRedo: false });
await askPage.waitForTimeout(200);
const askCount = (cmd) => askPage.evaluate((c) => window.__PF_QA_CALLS.filter((x) => x.cmd === c).length, cmd);
/** The ask on screen: whether it is up, what its dialog says it is, its texts, and every
 * button's computed padding and LABEL insets (the label's box inside the button's padding
 * box: top, right, bottom, left — equal padding round a trimmed label reads as equal ink). */
const askLook = (pg) =>
  pg.evaluate(() => {
    const scrim = document.querySelector("[data-modal-backdrop]");
    if (!scrim) return { open: false };
    const dlg = scrim.querySelector('[role="dialog"]');
    const labelId = dlg?.getAttribute("aria-labelledby");
    const r1 = (v) => Math.round(v * 10) / 10;
    const buttons = [...scrim.querySelectorAll("button.sds-btn, button.sds-btn-delete, button.sds-hold")].map((b) => {
      const cs = getComputedStyle(b);
      const br = b.getBoundingClientRect();
      const label = [...b.querySelectorAll(".text-trim")].find((s) => getComputedStyle(s).visibility !== "hidden") ?? b;
      const lr = label.getBoundingClientRect();
      return {
        label: label.textContent,
        cls: b.className,
        pad: [cs.paddingTop, cs.paddingRight, cs.paddingBottom, cs.paddingLeft],
        insets: [lr.top - br.top, br.right - lr.right, br.bottom - lr.bottom, lr.left - br.left].map(r1),
        color: getComputedStyle(label).color,
        bg: cs.backgroundColor,
      };
    });
    const pads = (sel) => {
      const el = scrim.querySelector(sel);
      if (!el) return null;
      const cs = getComputedStyle(el);
      return [cs.paddingTop, cs.paddingRight, cs.paddingBottom, cs.paddingLeft];
    };
    const hint = scrim.querySelector(".ask-hold-hint-label");
    const hold = scrim.querySelector("[data-hold-button]");
    return {
      open: true,
      role: dlg?.getAttribute("role") ?? null,
      modal: dlg?.getAttribute("aria-modal") ?? null,
      title: labelId ? document.getElementById(labelId)?.textContent ?? null : null,
      texts: [...scrim.querySelectorAll(".sds-confirm-text")].map((e) => e.textContent),
      buttons,
      headPad: pads(".sds-modal-head"),
      bodyPad: pads(".sds-modal-body"),
      scrimPad: pads(".sds-modal-scrim") ?? [getComputedStyle(scrim).paddingTop, getComputedStyle(scrim).paddingRight, getComputedStyle(scrim).paddingBottom, getComputedStyle(scrim).paddingLeft],
      z: getComputedStyle(scrim).zIndex,
      hint: hint ? getComputedStyle(hint).visibility : null,
      hintLook: hint ? { font: getComputedStyle(hint).fontSize, color: getComputedStyle(hint).color } : null,
      hold: hold ? { shape: hold.getAttribute("data-hold-button"), state: hold.getAttribute("data-delete-hold"), sweep: hold.firstElementChild?.getBoundingClientRect().width ?? null } : null,
    };
  });
const askActive = (pg) =>
  pg.evaluate(() => {
    const a = document.activeElement;
    return { editor: !!a?.classList?.contains("node-editor"), row: a?.closest?.(".node-row")?.textContent ?? null, tag: a?.tagName ?? null };
  });
// The caret sits in a row, as it would when ⋯ ▸ Delete is chosen on another one.
await askPage.locator(".node-row", { hasText: "Keep the caret here" }).locator(".node-text-wrap").click();
await askPage.waitForTimeout(120);
const askCaretBefore = await askActive(askPage);
const askDelete = () => askPage.evaluate(() => window.__PF_QA_EVENT("row-menu-action", { action: "delete", node: "ak1" }));
await askDelete();
await askPage.waitForTimeout(150);
const askDeleteLook = await askLook(askPage);
await askPage.screenshot({ path: `${OUT}/shell-ask-delete.png` });
// Tab and a typed letter while it is up: swallowed — no indent behind it, no text typed.
await askPage.keyboard.press("Tab");
await askPage.keyboard.type("q");
await askPage.waitForTimeout(120);
const askKeys = {
  indents: (await askCount("indent_node")) + (await askCount("outdent_node")),
  setTexts: await askCount("set_text"),
  text: await askPage.evaluate(() => document.querySelector(".node-editor")?.textContent ?? null),
  still: (await askLook(askPage)).open,
  active: await askActive(askPage),
};
// Escape answers NO and closes only the ask: the row editor behind still has the caret.
await askPage.keyboard.press("Escape");
await askPage.waitForTimeout(120);
const askAfterEscape = { open: (await askLook(askPage)).open, deletes: await askCount("delete_node"), active: await askActive(askPage) };
// Cancel answers NO, and pressing it never takes the caret.
await askDelete();
await askPage.waitForTimeout(150);
await askPage.click("[data-ask-cancel]");
await askPage.waitForTimeout(150);
const askAfterCancel = { open: (await askLook(askPage)).open, deletes: await askCount("delete_node"), active: await askActive(askPage) };
// The scrim answers NO too (a press AND release on it).
await askDelete();
await askPage.waitForTimeout(150);
await askPage.mouse.click(6, 6);
await askPage.waitForTimeout(150);
const askAfterScrim = { open: (await askLook(askPage)).open, deletes: await askCount("delete_node") };
// Delete answers YES: exactly one delete.
await askDelete();
await askPage.waitForTimeout(150);
await askPage.click("[data-ask-confirm]");
await askPage.waitForTimeout(200);
const askAfterConfirm = { open: (await askLook(askPage)).open, deletes: await askCount("delete_node"), args: await askPage.evaluate(() => window.__PF_QA_CALLS.filter((c) => c.cmd === "delete_node").map((c) => c.args)) };
// M2: while it is up, a paste and a cut — what the iPadOS menu bar's Edit ▸ Paste and Cut
// send, with no key before them — change nothing behind it. The row editor commits both
// itself (onPaste / onCut), so they are swallowed in capture like the keys.
await askPage.locator(".node-row", { hasText: "Keep the caret here" }).locator(".node-text-wrap").click();
await askPage.waitForTimeout(120);
await askDelete();
await askPage.waitForTimeout(150);
const askClipSetTexts = await askCount("set_text");
const askClip = await askPage.evaluate(() => {
  const ed = document.querySelector(".node-editor");
  // A selection for the cut to take (a collapsed one cuts nothing either way).
  const r = document.createRange();
  r.selectNodeContents(ed);
  getSelection().removeAllRanges();
  getSelection().addRange(r);
  const fire = (type) => {
    const dt = new DataTransfer();
    dt.setData("text/plain", "PASTED BEHIND THE ASK");
    const ev = new ClipboardEvent(type, { clipboardData: dt, bubbles: true, cancelable: true, composed: true });
    ed.dispatchEvent(ev);
    return ev.defaultPrevented;
  };
  return { paste: fire("paste"), cut: fire("cut") };
});
await askPage.waitForTimeout(150);
const askAfterClip = {
  ...askClip,
  setTexts: (await askCount("set_text")) - askClipSetTexts,
  text: await askPage.evaluate(() => document.querySelector(".node-editor")?.textContent ?? null),
  still: (await askLook(askPage)).open,
};
await askPage.keyboard.press("Escape");
await askPage.waitForTimeout(500);
// M1: a double click on an answer — its first press answers, and its second is caught for a
// moment instead of landing on the outline where the dialog was. Every mousedown is
// recorded by what it hit.
await askPage.evaluate(() => {
  window.__PF_QA_DOWNS = [];
  window.addEventListener(
    "mousedown",
    (e) => {
      const t = e.target instanceof Element ? e.target : null;
      window.__PF_QA_DOWNS.push(!t ? null : t.closest("[data-ask-guard]") ? "guard" : t.closest("[data-modal-backdrop]") ? "ask" : t.closest(".node-row") ? "row" : "outline");
    },
    true,
  );
});
const askDbl = async (sel) => {
  await askDelete();
  await askPage.waitForTimeout(150);
  const box = await askPage.locator(sel).boundingBox();
  const n = await askPage.evaluate(() => {
    window.__PF_QA_DOWNS.length = 0;
    return window.__PF_QA_CALLS.length;
  });
  await askPage.mouse.dblclick(box.x + box.width / 2, box.y + box.height / 2);
  await askPage.waitForTimeout(150);
  const guardUp = await askPage.evaluate(() => !!document.querySelector("[data-ask-guard]"));
  await askPage.waitForTimeout(450);
  return {
    downs: await askPage.evaluate(() => window.__PF_QA_DOWNS.slice()),
    calls: await askPage.evaluate((k) => window.__PF_QA_CALLS.slice(k).map((c) => c.cmd).filter((c) => !c.startsWith("plugin:")), n),
    open: (await askLook(askPage)).open,
    guardUp,
    guardGone: await askPage.evaluate(() => !document.querySelector("[data-ask-guard]")),
    active: await askActive(askPage),
  };
};
const askDblDelete = await askDbl("[data-ask-confirm]");
// (A confirmed delete moves the outline's focus itself; for Cancel the caret must stay.)
await askPage.locator(".node-row", { hasText: "Keep the caret here" }).locator(".node-text-wrap").click();
await askPage.waitForTimeout(120);
const askDblCancel = await askDbl("[data-ask-cancel]");

// The template sheet: its Discard is the Confirm Modal; Escape over the sheet closes only
// the ask (attack-p2-1 M2's twin of Q2.42).
const askOpenSheet = () =>
  askPage.evaluate(() => window.__PF_QA_EVENT("templates-menu-action", { action: "edit-New-Feature-Discuss-Plan" }));
await askOpenSheet();
await askPage.waitForSelector(".tpl-sheet");
await askPage.locator(".tpl-name").click();
await askPage.keyboard.press("End");
await askPage.keyboard.type(" (edited)");
await askPage.keyboard.press("Escape");
await askPage.waitForTimeout(150);
const askDiscardLook = await askLook(askPage);
await askPage.screenshot({ path: `${OUT}/shell-ask-discard.png` });
// M2: …and the template DRAFT behind the Discard ask takes no paste either.
const askDraftPaste = await askPage.evaluate(async () => {
  const ed = document.querySelector(".tpl-editor");
  const before = ed.textContent;
  const dt = new DataTransfer();
  dt.setData("text/plain", "PASTED BEHIND THE ASK");
  ed.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true, composed: true }));
  // The editor re-renders from its draft: read it after React has.
  await new Promise((r) => setTimeout(r, 100));
  return { same: ed.textContent === before, pasted: ed.textContent.includes("PASTED BEHIND THE ASK") };
});
await askPage.keyboard.press("Escape");
await askPage.waitForTimeout(150);
const askDiscardEscape = { ask: (await askLook(askPage)).open, sheet: (await askPage.locator(".tpl-sheet").count()) === 1 };
await askPage.keyboard.press("Escape");
await askPage.waitForTimeout(150);
const askDiscardAgain = (await askLook(askPage)).open;
await askPage.click("[data-ask-confirm]");
await askPage.waitForTimeout(150);
const askDiscarded = { ask: (await askLook(askPage)).open, sheet: (await askPage.locator(".tpl-sheet").count()) === 1 };

// The template's Delete — nothing undoes it — is a HOLD.
await askOpenSheet();
await askPage.waitForSelector(".tpl-sheet");
await askPage.locator(".tpl-btn-danger").click();
await askPage.waitForTimeout(150);
const askHoldLook = await askLook(askPage);
await askPage.screenshot({ path: `${OUT}/shell-ask-hold.png` });
// P2: its Cancel wears the instant-in / fade-out hover (the house 200ms).
const askHoldCancel = askPage.locator("[data-ask-cancel]");
const askHoldCancelHover = { rest: await askHoldCancel.evaluate((el) => getComputedStyle(el).transitionDuration) };
await askHoldCancel.hover();
askHoldCancelHover.hover = await askHoldCancel.evaluate((el) => getComputedStyle(el).transitionDuration);
askHoldCancelHover.bg = await askHoldCancel.evaluate((el) => getComputedStyle(el).backgroundColor);
await askPage.mouse.move(4, 4);
askHoldCancelHover.left = await askHoldCancel.evaluate((el) => getComputedStyle(el).transitionDuration);
// A quick click on it deletes nothing and reveals the hint.
await askPage.locator("button.sds-hold").click();
await askPage.waitForTimeout(150);
const askHoldClick = { look: await askLook(askPage), deletes: await askCount("delete_prompt_template") };
// Held, then dragged off it before the countdown ends: cancelled (with no pointer capture,
// leaving the button is the drag-away cancel).
const askHoldBox = await askPage.locator("button.sds-hold").boundingBox();
const askHoldAt = { x: askHoldBox.x + askHoldBox.width / 2, y: askHoldBox.y + askHoldBox.height / 2 };
await askPage.mouse.move(askHoldAt.x, askHoldAt.y);
await askPage.mouse.down();
await askPage.waitForTimeout(600);
await askPage.mouse.move(askHoldAt.x, askHoldAt.y - askHoldBox.height * 2, { steps: 4 });
await askPage.waitForTimeout(3000);
await askPage.mouse.up();
await askPage.waitForTimeout(150);
const askHoldDragged = { look: await askLook(askPage), deletes: await askCount("delete_prompt_template") };
// Held to the end: deleted, once, and the sheet closes.
await askPage.mouse.move(askHoldAt.x, askHoldAt.y);
await askPage.mouse.down();
await askPage.waitForTimeout(1300);
const askHoldMid = (await askLook(askPage)).hold;
await askPage.waitForTimeout(2000);
await askPage.mouse.up();
await askPage.waitForTimeout(200);
const askHoldDone = {
  ask: (await askLook(askPage)).open,
  deletes: await askPage.evaluate(() => window.__PF_QA_CALLS.filter((c) => c.cmd === "delete_prompt_template").map((c) => c.args.id)),
  sheet: (await askPage.locator(".tpl-sheet").count()) === 1,
};
// T0 (the ask half of attack-p2-0 M2): the ask rides ⌘+/⌘− like the menus. Seven ⌘+ take the
// font to 21, scale 1.5 — 24px to the em, which a 1024 window does not cap — so every size the
// confirms have at scale 1 is half as big again. Each confirm is read at that size.
for (let i = 0; i < 7; i++) await askPage.keyboard.press("Meta+=");
await askPage.waitForTimeout(150);
/** The open ask's em, the dialog's width and max-width, and the window's width. */
const askBox = () =>
  askPage.evaluate(() => {
    const scrim = document.querySelector("[data-modal-backdrop]");
    const dlg = scrim?.querySelector('[role="dialog"]');
    return dlg ? { em: getComputedStyle(scrim).fontSize, w: Math.round(dlg.getBoundingClientRect().width), maxW: getComputedStyle(dlg).maxWidth, iw: innerWidth } : null;
  });
await askDelete();
await askPage.waitForTimeout(150);
const askScaled = { del: { look: await askLook(askPage), box: await askBox() } };
await askPage.keyboard.press("Escape");
await askPage.waitForTimeout(500);
await askOpenSheet();
await askPage.waitForSelector(".tpl-sheet");
await askPage.locator(".tpl-name").click();
await askPage.keyboard.press("End");
await askPage.keyboard.type(" (scaled)");
await askPage.keyboard.press("Escape");
await askPage.waitForTimeout(150);
askScaled.discard = { look: await askLook(askPage), box: await askBox() };
await askPage.click("[data-ask-confirm]");
await askPage.waitForTimeout(500);
await askOpenSheet();
await askPage.waitForSelector(".tpl-sheet");
await askPage.locator(".tpl-btn-danger").click();
await askPage.waitForTimeout(150);
askScaled.hold = { look: await askLook(askPage), box: await askBox() };
await askPage.keyboard.press("Escape");
await askPage.waitForTimeout(500);
await askPage.keyboard.press("Meta+0");
await askPage.waitForTimeout(150);
const askPluginCalls = await askCount("plugin:dialog|message");
await askPage.close();
// The desktop control: the same delete asks the native alert, and no in-app ask exists.
const askDesk = await b.newPage({ viewport: { width: 1100, height: 760 }, deviceScaleFactor: 2, colorScheme: "dark" });
askDesk.on("pageerror", (e) => errors.push(String(e)));
await askDesk.addInitScript(tauriStub, { rev: 1, nodes: ASK_NODES, canUndo: false, canRedo: false });
await askDesk.goto(URL_, { waitUntil: "domcontentloaded" });
await askDesk.waitForSelector(".node-row", { timeout: 15000 });
await askDesk.evaluate(() => window.__PF_QA_EVENT("row-menu-action", { action: "delete", node: "ak1" }));
await askDesk.waitForTimeout(200);
const askDesktop = await askDesk.evaluate(() => ({
  asked: (window.__PF_QA_DIALOGS ?? []).length,
  inApp: !!document.querySelector("[data-modal-backdrop]"),
  deletes: window.__PF_QA_CALLS.filter((c) => c.cmd === "delete_node").length,
}));
await askDesk.close();
const askEqualPads = (look) => look.buttons.length > 0 && look.buttons.every((x) => new Set(x.pad).size === 1);
const askEqualInsets = (look) => look.buttons.every((x) => Math.max(...x.insets) - Math.min(...x.insets) <= 1);

// ---- 14b · the in-app menus (Phase 2 C5a): the SPARC Design System's Row Actions Menu ----
// On mobile the ⋯ and Templates menus are in-app, following the SPARC Design System's Row
// Actions Menu, their rows from the same model the Mac's NSMenus use (served from
// `menus_fixture.json`). One menu per window (MenuHost), opened from a button or from the
// point of a two-finger click; sized in em off the chrome's scale (attack-p2-0 M2); hover
// instant in, a 200 ms fade out (PromptFlow's house rule, Q12); iPadOS's fake (−1, −1)
// presses ignored (attack-p2-1 M1); a Copy written INSIDE the click (attack-p2-0 M4).
const MENU_TEMPLATES = [
  { id: "New-Feature-Discuss-Plan", name: "New Feature: Discuss & Plan", body: "# New Feature: Discuss & Plan\n\n- one" },
  { id: "Other", name: "Other", body: "other" },
];
const MENU_NODES = [
  node("mb1", null, 0, "A bullet", "bulletPoint"),
  node("mb2", null, 1024, "Copy me", "bulletPoint"),
  node("mb2c", "mb2", 0, "and my child", "bulletPoint"),
  // "prompt" in bold, so the prompt's Copy Markdown and Copy Raw write different texts (T1).
  node("mp1", null, 2048, "A prompt with children", "promptDraft", { boldRanges: [2, 6] }),
  node("mp1c", "mp1", 0, "the prompt's child", "bulletPoint"),
  node("mp2", null, 3072, "", "promptDraft"),
  node("ml1", null, 4096, "", "line"),
  node("mbig", null, 5120, "Ten below", "bulletPoint"),
  ...Array.from({ length: 10 }, (_, i) => node(`mbig${i}`, "mbig", i * 1024, `Below ${i}`, "bulletPoint")),
];
const MENU_SNAPSHOT = { rev: 1, nodes: MENU_NODES, canUndo: false, canRedo: false, templates: MENU_TEMPLATES };
const mpg = await shellPage(MENU_SNAPSHOT);
await mpg.waitForTimeout(250);
// From here every answer arrives in a later task, as real IPC does.
await mpg.evaluate(() => { window.__PF_QA_ASYNC_IPC = true; });
// A writeText spy that records whether the write happened WHILE a click was dispatching:
// `window.event` is set only while a listener runs, so a write after any await reads
// undefined there (attack-p2-0 M4 — the bubble-listener depth count could not fail).
await mpg.evaluate(() => {
  window.__PF_QA_CLIP = [];
  const clip = {
    writeText: (text) => {
      window.__PF_QA_CLIP.push({ text, inClick: window.event?.type === "click" });
      return Promise.resolve();
    },
  };
  Object.defineProperty(navigator, "clipboard", { value: clip, configurable: true });
  // Whether the page's own handlers prevented each contextmenu, read after them (bubble).
  window.__PF_QA_CTX = [];
  window.addEventListener("contextmenu", (e) => window.__PF_QA_CTX.push(e.defaultPrevented));
});
const menuCalls = (cmd) => mpg.evaluate((c) => window.__PF_QA_CALLS.filter((x) => x.cmd === c).map((x) => x.args ?? null), cmd);
const menuRow = (id) => mpg.locator(`.node-row[data-node-id="${id}"]`);
const menuBtn = (id) => menuRow(id).locator('.row-action[aria-label="Node menu"]').first();
const menuSettle = () => mpg.waitForTimeout(200);
/** The open menu as drawn: its rows in order (a divider as "—"), each row's tone and box,
 * the panel's surface, the tail, and what is focused. */
const menuLook = (pg) =>
  pg.evaluate(() => {
    const panel = document.querySelector("[data-row-actions-menu]");
    const a = document.activeElement;
    const active = { editor: !!a?.classList?.contains("node-editor"), node: a?.closest?.(".node-row")?.dataset.nodeId ?? null };
    if (!panel) return { open: false, active };
    const rows = [];
    for (const el of panel.querySelectorAll('[role="menuitem"], [data-row-actions-divider]')) {
      rows.push(el.hasAttribute("data-row-actions-divider") ? "—" : el.textContent);
    }
    const items = [...panel.querySelectorAll('[role="menuitem"]')];
    const it = items[0];
    const lab = it.querySelector(".ram-label");
    const ics = getComputedStyle(it);
    const ir = it.getBoundingClientRect();
    // The label's CONTENT box (its trimmed cap band): its `py-1 -my-1` clip headroom is
    // padding on a box with no fill, which the ink never reaches.
    const lcs = getComputedStyle(lab);
    const lb = lab.getBoundingClientRect();
    const lr = { top: lb.top + parseFloat(lcs.paddingTop), bottom: lb.bottom - parseFloat(lcs.paddingBottom) };
    const pcs = getComputedStyle(panel);
    const pr = panel.getBoundingClientRect();
    const tail = panel.querySelector(".popover-tail")?.getBoundingClientRect() ?? null;
    const scroller = getComputedStyle(panel.querySelector(".ram-scroller"));
    return {
      open: true,
      side: panel.getAttribute("data-row-actions-menu"),
      rows,
      tones: items.map((x) => [...x.classList].find((c) => c.startsWith("ram-tone-"))),
      colors: items.map((x) => getComputedStyle(x).color),
      rect: { left: pr.left, right: pr.right, top: pr.top, bottom: pr.bottom, width: pr.width },
      font: pcs.fontSize,
      border: pcs.borderTopWidth,
      outline: pcs.outlineStyle,
      fill: pcs.backgroundColor,
      ariaHidden: panel.getAttribute("aria-hidden"),
      pointer: pcs.pointerEvents,
      tail: tail && { cx: tail.left + tail.width / 2, top: tail.top, bottom: tail.bottom },
      itemPad: [ics.paddingTop, ics.paddingRight, ics.paddingBottom, ics.paddingLeft],
      itemH: ir.height,
      labelH: lr.bottom - lr.top,
      labelFont: getComputedStyle(lab).fontSize,
      labelInsets: [lr.top - ir.top, lr.bottom - ir.bottom].map((v) => Math.round(v * 10) / 10),
      scrollerPad: [scroller.paddingTop, scroller.paddingRight, scroller.paddingBottom, scroller.paddingLeft],
      active,
    };
  });
/** Click an open menu's item; a menu that is not there is a FAILED check below, not a stall. */
const menuClickItem = async (label) => {
  await mpg.locator('[data-row-actions-menu] [role="menuitem"]', { hasText: label }).first().click({ timeout: 3000 }).catch(() => {});
  await menuSettle();
};

// Q2.24: a bullet's ⋯.
await menuBtn("mb1").click();
await menuSettle();
const mBullet = await menuLook(mpg);
const mBulletSpec = await menuCalls("row_menu_spec");
const mBulletNative = (await menuCalls("popup_row_menu")).length;
await mpg.screenshot({ path: `${OUT}/shell-menu-row.png` });
// Q2.34: a second click on the same ⋯ closes it.
await menuBtn("mb1").click();
await menuSettle();
const mToggled = (await menuLook(mpg)).open;
// Q2.25 / Q2.26: a prompt with children and two templates; a line.
await menuBtn("mp1").click();
await menuSettle();
const mPrompt = await menuLook(mpg);
await mpg.keyboard.press("Escape");
await menuSettle();
await menuRow("ml1").hover();
// A divider's actions open between its handle and its rule (--divider-actions-dur): let
// them finish opening before pressing one.
await mpg.waitForTimeout(300);
await menuBtn("ml1").click();
await menuSettle();
const mLine = await menuLook(mpg);
await mpg.keyboard.press("Escape");
await menuSettle();
// Q2.27: Templates.
const mTplBtn = mpg.locator('.topbar-right .bar-btn[aria-label="Templates"]');
const mTplRect = await mTplBtn.boundingBox();
await mTplBtn.click();
await menuSettle();
const mTpl = await menuLook(mpg);
const mTplCalls = { spec: (await menuCalls("templates_menu_spec")).length, native: (await menuCalls("popup_templates_menu")).length };
await mpg.screenshot({ path: `${OUT}/shell-menu-templates.png` });
// "New Template…" opens the editor; Escape closes the clean sheet.
await menuClickItem("New Template…");
const mTplOpened = await mpg.evaluate(() => document.querySelector("#tpl-sheet-title")?.textContent ?? null);
await mpg.keyboard.press("Escape");
await menuSettle();

// Q2.39 / Q2.40: the look and the hover, on the bullet's menu.
await menuBtn("mb1").click();
await menuSettle();
const mItem = mpg.locator('[data-row-actions-menu] [role="menuitem"]').first();
const mRest = await mItem.evaluate((el) => ({ dur: getComputedStyle(el).transitionDuration, bg: getComputedStyle(el).backgroundColor }));
await mItem.hover();
const mHover = await mItem.evaluate((el) => ({ dur: getComputedStyle(el).transitionDuration, bg: getComputedStyle(el).backgroundColor }));
await mpg.locator('[data-row-actions-menu] [role="menuitem"]').nth(1).hover();
const mLeft = await mItem.evaluate((el) => ({ dur: getComputedStyle(el).transitionDuration }));
await mpg.emulateMedia({ reducedMotion: "reduce" });
const mReduced = await mItem.evaluate((el) => getComputedStyle(el).transitionDuration);
await mItem.hover();
const mReducedHover = await mItem.evaluate((el) => getComputedStyle(el).backgroundColor);
await mpg.emulateMedia({ reducedMotion: "no-preference" });
await mpg.keyboard.press("Escape");
await menuSettle();

// Attack-p2-1 M1: iPadOS's fake (−1, −1) press on <html> neither closes an open menu nor —
// while an editor has the caret — takes it; the next click on an item still runs.
await menuRow("mb1").locator(".node-text-wrap").click();
// The caret to the end of the row (End scrolls on macOS's WebKit rather than moving it).
await mpg.evaluate(() => {
  const r = document.createRange();
  r.selectNodeContents(document.querySelector(".node-editor"));
  r.collapse(false);
  getSelection().removeAllRanges();
  getSelection().addRange(r);
});
await menuSettle();
await menuBtn("mb2").click();
await menuSettle();
const mPhantom = await mpg.evaluate(() => {
  const html = document.documentElement;
  const at = { bubbles: true, cancelable: true, composed: true, clientX: -1, clientY: -1, button: 0, buttons: 1 };
  const down = new PointerEvent("pointerdown", { ...at, pointerType: "mouse", pointerId: 1, isPrimary: true });
  html.dispatchEvent(down);
  const md = new MouseEvent("mousedown", at);
  html.dispatchEvent(md);
  html.dispatchEvent(new PointerEvent("pointerup", { ...at, buttons: 0, pointerType: "mouse", pointerId: 1, isPrimary: true }));
  html.dispatchEvent(new MouseEvent("mouseup", { ...at, buttons: 0 }));
  return { pointerPrevented: down.defaultPrevented, mousePrevented: md.defaultPrevented };
});
await menuSettle();
const mAfterPhantom = await menuLook(mpg);
// Q2.29: "Copy" writes the subtree INSIDE the item's click.
await menuClickItem("Copy");
const mCopied = await mpg.evaluate(() => window.__PF_QA_CLIP.slice());
const mAfterCopy = await menuLook(mpg);
// …and so does each of a prompt's three copies (T1) — Copy Markdown, Copy Raw and Copy
// Subtree, PromptFlow's core use — each its own case in performRowMenuAction, each reopened.
const mPromptCopies = [];
for (const label of ["Copy Markdown", "Copy Raw", "Copy Subtree"]) {
  await menuBtn("mp1").click();
  await menuSettle();
  const k = await mpg.evaluate(() => window.__PF_QA_CLIP.length);
  await menuClickItem(label);
  mPromptCopies.push(await mpg.evaluate((k) => window.__PF_QA_CLIP.slice(k), k));
}

// Q2.31 / Q2.33: Escape closes the menu (inert and hidden while it goes), and reaches no row
// handler — the caret stays in its row, its text whole.
await menuBtn("mb2").click();
await menuSettle();
const mEscBefore = await mpg.evaluate(() => document.querySelector(".node-editor")?.textContent ?? null);
await mpg.keyboard.press("Escape");
const mClosing = await menuLook(mpg);
await menuSettle();
const mAfterEsc = { look: await menuLook(mpg), text: await mpg.evaluate(() => document.querySelector(".node-editor")?.textContent ?? null) };
// Q2.38: any other key closes it and goes on to the editor.
await menuBtn("mb2").click();
await menuSettle();
await mpg.keyboard.type("q");
await menuSettle();
const mAfterKey = { look: await menuLook(mpg), text: await mpg.evaluate(() => document.querySelector(".node-editor")?.textContent ?? null) };
// Q2.32: an outside press, a scroll of the outline, a resize — each closes it.
await menuBtn("mb2").click();
await menuSettle();
await mpg.mouse.click(512, 22);
await menuSettle();
const mOutside = (await menuLook(mpg)).open;
await menuBtn("mb2").click();
await menuSettle();
await mpg.evaluate(() => document.querySelector(".outline-scroll").dispatchEvent(new Event("scroll")));
await menuSettle();
const mScrolled = (await menuLook(mpg)).open;
await menuBtn("mb2").click();
await menuSettle();
await mpg.setViewportSize({ width: 1000, height: 1366 });
await menuSettle();
const mResized = (await menuLook(mpg)).open;
await mpg.setViewportSize({ width: 1024, height: 1366 });
await menuSettle();

// Q2.35 / Q2.36: the two-finger click. On a row's text: that row's menu, its tail on the
// click's x, the system menu prevented — and the caret, in another row, stays.
await menuRow("mb1").locator(".node-text-wrap").click();
await menuSettle();
const mCtxTarget = await menuRow("mp1").locator(".node-text-wrap").boundingBox();
const mCtxAt = { x: mCtxTarget.x + 30, y: mCtxTarget.y + mCtxTarget.height / 2 };
await mpg.mouse.click(mCtxAt.x, mCtxAt.y, { button: "right" });
await menuSettle();
const mCtx = { look: await menuLook(mpg), prevented: await mpg.evaluate(() => window.__PF_QA_CTX.at(-1)), spec: (await menuCalls("row_menu_spec")).at(-1) };
await mpg.screenshot({ path: `${OUT}/shell-menu-context.png` });
await mpg.keyboard.press("Escape");
await menuSettle();
// Inside the live editor: left to the system's edit menu.
const mEdBox = await mpg.locator(".node-editor").boundingBox();
await mpg.mouse.click(mEdBox.x + 10, mEdBox.y + mEdBox.height / 2, { button: "right" });
await menuSettle();
const mCtxEditor = { open: (await menuLook(mpg)).open, prevented: await mpg.evaluate(() => window.__PF_QA_CTX.at(-1)) };
await mpg.mouse.click(512, 22);
await menuSettle();
// Q2.37: with a node selection live, a two-finger click ends it as the menu opens; Escape
// then closes the menu and nothing else.
await menuRow("mb1").locator(".node-text-wrap").click();
await menuRow("mb2").locator(".node-text-wrap").click({ modifiers: ["Shift"] });
await menuSettle();
const mSelBefore = await mpg.evaluate(() => document.querySelectorAll(".node-row.selected").length);
await mpg.mouse.click(mCtxAt.x, mCtxAt.y, { button: "right" });
await menuSettle();
const mSelAtOpen = { open: (await menuLook(mpg)).open, selected: await mpg.evaluate(() => document.querySelectorAll(".node-row.selected").length) };
const mCallsBeforeEsc = await mpg.evaluate(() => window.__PF_QA_CALLS.length);
await mpg.keyboard.press("Escape");
await menuSettle();
const mSelEsc = { open: (await menuLook(mpg)).open, calls: (await mpg.evaluate(() => window.__PF_QA_CALLS.length)) - mCallsBeforeEsc };

// Q2.28: an EMPTY prompt, the caret in it: ⋯ → a template fills it, and the prune never
// fires (the item's mousedown keeps the caret).
await menuRow("mp2").locator(".prompt-panel").click({ position: { x: 200, y: 12 } });
await menuSettle();
await menuBtn("mp2").click();
await menuSettle();
const mEmptyMenu = await menuLook(mpg);
await menuClickItem("New Feature: Discuss & Plan");
await mpg.waitForTimeout(150);
const mApplied = {
  apply: await menuCalls("apply_prompt_template"),
  deletes: (await menuCalls("delete_node")).length,
  editor: await mpg.evaluate(() => !!document.querySelector('.node-row[data-node-id="mp2"] .node-editor')),
};
// Q2.30: ⋯ ▸ Delete on 10+ nested asks in-app; Cancel deletes nothing; Delete deletes once.
await menuBtn("mbig").click();
await menuSettle();
await menuClickItem("Delete");
const mAsk = await mpg.evaluate(() => document.querySelector('[data-modal-backdrop] [role="dialog"]') ? document.querySelector(".sds-confirm-text:last-of-type")?.textContent ?? "" : null);
await mpg.click("[data-ask-cancel]");
await menuSettle();
const mAskCancel = (await menuCalls("delete_node")).length;
await menuBtn("mbig").click();
await menuSettle();
await menuClickItem("Delete");
await mpg.click("[data-ask-confirm]");
await menuSettle();
const mAskDone = (await menuCalls("delete_node")).map((x) => x.node);

// M2: the menus ride ⌘+/⌘− — at scale 1.5 the panel is 312 wide, its rows padded 12px.
for (let i = 0; i < 7; i++) await mpg.keyboard.press("Meta+=");
await menuSettle();
await menuBtn("mb1").click();
await menuSettle();
const mScaled = await menuLook(mpg);
await mpg.keyboard.press("Escape");
await mTplBtn.click();
await menuSettle();
const mScaledTpl = await menuLook(mpg);
await mpg.keyboard.press("Escape");
await mpg.keyboard.press("Meta+0");
await menuSettle();

// Attack-p2-1 M1 for the sync popover: the fake press does not close it either.
await mpg.locator(".sync-indicator").click();
await menuSettle();
const mPopOpen = await mpg.evaluate(() => !!document.querySelector(".sync-pop"));
await mpg.evaluate(() => {
  const at = { bubbles: true, cancelable: true, composed: true, clientX: -1, clientY: -1, button: 0, buttons: 1 };
  document.documentElement.dispatchEvent(new PointerEvent("pointerdown", { ...at, pointerType: "mouse", pointerId: 1, isPrimary: true }));
});
await menuSettle();
const mPopAfterPhantom = await mpg.evaluate(() => !!document.querySelector(".sync-pop:not([aria-hidden])"));
await mpg.keyboard.press("Escape");
await menuSettle();
const mNative = { row: (await menuCalls("popup_row_menu")).length, tpl: (await menuCalls("popup_templates_menu")).length };

// M4 (attack-p2-1 m7): the rows come from the store, whose lock a pull can hold. With the
// answer held back 600ms: the user's next press elsewhere, a key, a scroll, or a second
// press on the same ⋯ CANCELS the open — no menu ever appears, late, over what they did
// next; untouched, the panel shows a "Loading…" row after 150ms and the rows fill that SAME
// panel when they come. Every panel that ever appears is recorded.
await mpg.evaluate(() => {
  window.__PF_QA_PANELS = 0;
  new MutationObserver((ms) => {
    for (const m of ms) for (const n of m.addedNodes) if (n instanceof Element && n.matches("[data-row-actions-menu]")) window.__PF_QA_PANELS++;
  }).observe(document.body, { childList: true });
  window.__PF_QA_MENU_DELAY = 600;
});
const mPanels = () => mpg.evaluate(() => window.__PF_QA_PANELS);
const mWaitOut = () => mpg.waitForTimeout(900);
// Presses by point, read beforehand: a locator click waits on actionability first, which
// can outlast the 150ms before "Loading…" shows.
const mCentre = async (loc) => {
  const r = await loc.boundingBox();
  return [r.x + r.width / 2, r.y + r.height / 2];
};
const mB1 = await mCentre(menuBtn("mb1"));
const mT2 = await mCentre(menuRow("mb2").locator(".node-text-wrap"));
// A press on another row's text 60ms after the tap.
let mP0 = await mPanels();
await mpg.mouse.click(...mB1);
await mpg.waitForTimeout(60);
await mpg.mouse.click(...mT2);
await mWaitOut();
const mPendPress = { panels: (await mPanels()) - mP0, look: await menuLook(mpg) };
// A key (nothing focused): "q".
await mpg.evaluate(() => (document.activeElement instanceof HTMLElement ? document.activeElement.blur() : null));
mP0 = await mPanels();
await mpg.mouse.click(...mB1);
await mpg.waitForTimeout(60);
await mpg.keyboard.press("q");
await mWaitOut();
const mPendKey = (await mPanels()) - mP0;
// A scroll of the outline.
mP0 = await mPanels();
await mpg.mouse.click(...mB1);
await mpg.waitForTimeout(60);
await mpg.evaluate(() => document.querySelector(".outline-scroll").dispatchEvent(new Event("scroll")));
await mWaitOut();
const mPendScroll = (await mPanels()) - mP0;
// A second press on the same ⋯ before anything showed.
mP0 = await mPanels();
await mpg.mouse.click(...mB1);
await mpg.waitForTimeout(60);
await mpg.mouse.click(...mB1);
await mWaitOut();
const mPendTwice = (await mPanels()) - mP0;
// Untouched: "Loading…" at 300ms, the rows at 900 in the same panel.
mP0 = await mPanels();
await menuBtn("mb1").click();
await mpg.waitForTimeout(300);
const mLoading = await mpg.evaluate(() => {
  const p = document.querySelector("[data-row-actions-menu]");
  window.__PF_QA_LOADING_PANEL = p;
  return p ? { rows: [...p.querySelectorAll('[role="menuitem"]')].map((x) => [x.textContent, x.getAttribute("aria-disabled"), x.getAttribute("data-row-action-disabled")]) } : null;
});
await mpg.waitForTimeout(600);
const mFilled = { look: await menuLook(mpg), same: await mpg.evaluate(() => window.__PF_QA_LOADING_PANEL?.isConnected === true && document.querySelector("[data-row-actions-menu]") === window.__PF_QA_LOADING_PANEL), panels: (await mPanels()) - mP0 };
await mpg.keyboard.press("Escape");
await menuSettle();
// …and a press elsewhere while it shows "Loading…" closes it: no rows arrive later.
mP0 = await mPanels();
await menuBtn("mb1").click();
await mpg.waitForTimeout(300);
await menuRow("mb2").locator(".node-text-wrap").click();
await mWaitOut();
const mPendShown = { panels: (await mPanels()) - mP0, look: await menuLook(mpg) };
await mpg.evaluate(() => {
  window.__PF_QA_MENU_DELAY = 0;
});

// M3: on mobile a row's contextmenu is prevented, so WebKit keeps tracking the chord and a
// LEFT press made while the right is held can arrive with no pointerdown — a pointermove
// (`button` 0, `buttons` 3) and the compat mousedown, measured in a fresh page; whether it
// does depends on the page's history, so the shape is dispatched as measured. The open menu
// closes on that mousedown too; nothing is prevented.
await mpg.mouse.click(mCtxAt.x, mCtxAt.y, { button: "right" });
await menuSettle();
const mChordOpen = (await menuLook(mpg)).open;
const mChordPress = await mpg.evaluate(() => {
  const t = document.querySelector('.node-row[data-node-id="mbig"] .node-text-wrap');
  const r = t.getBoundingClientRect();
  const at = { bubbles: true, cancelable: true, composed: true, clientX: r.left + 20, clientY: r.top + r.height / 2, button: 0, buttons: 3 };
  t.dispatchEvent(new PointerEvent("pointermove", { ...at, pointerType: "mouse", pointerId: 1, isPrimary: true }));
  const md = new MouseEvent("mousedown", at);
  t.dispatchEvent(md);
  return { prevented: md.defaultPrevented };
});
await menuSettle();
const mChord = { opened: mChordOpen, after: (await menuLook(mpg)).open, ...mChordPress };
await mpg.evaluate(() => {
  const t = document.querySelector('.node-row[data-node-id="mbig"] .node-text-wrap');
  t.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true, composed: true, button: 0, buttons: 2 }));
});
await menuSettle();

// M5: a row menu whose node is deleted (a sync, an undo, another window) closes.
await menuBtn("mb1").click();
await menuSettle();
const mDelOpen = (await menuLook(mpg)).open;
await mpg.evaluate(() => window.__PF_QA_DELTA([{ type: "delete", id: "mb1" }]));
await menuSettle();
const mDeleted = { opened: mDelOpen, after: (await menuLook(mpg)).open };

// m8 (attack-p2-1): the ⋯ and the Templates button say they open a menu, and whether THEIRS is
// open; a menu opened from the KEYBOARD — Enter on its focused trigger — takes focus onto its
// first item, ↓ / ↑ / Tab / ⇧Tab / Home / End walk the items (round the ends, never onto a
// divider) and reach nothing behind, Enter runs the focused one, and Escape closes it with
// focus back on its trigger. Opened by a click, it takes no focus (Q2.24 onwards).
const mAria = () =>
  mpg.evaluate(() => {
    const at = (b) => (b ? [b.getAttribute("aria-haspopup"), b.getAttribute("aria-expanded")] : null);
    return {
      row: at(document.querySelector('.node-row[data-node-id="mb2"] .row-action[aria-label="Node menu"]')),
      other: at(document.querySelector('.node-row[data-node-id="mp1"] .row-action[aria-label="Node menu"]')),
      tpl: at(document.querySelector('.topbar-right .bar-btn[aria-label="Templates"]')),
    };
  });
/** What has focus: a menu item by its label, else the element's aria-label or tag. */
const mFocus = () =>
  mpg.evaluate(() => {
    const a = document.activeElement;
    return a?.getAttribute("role") === "menuitem" ? a.textContent : (a?.getAttribute("aria-label") ?? a?.tagName ?? null);
  });
const mOutlineCalls = () => mpg.evaluate(() => window.__PF_QA_CALLS.filter((c) => !c.cmd.startsWith("plugin:") && !c.cmd.endsWith("_spec")).length);
const mKb = { rest: await mAria(), before: await mFocus() };
await menuBtn("mb2").click();
await menuSettle();
mKb.clicked = { aria: await mAria(), focus: await mFocus() };
await mpg.keyboard.press("Escape");
await menuSettle();
mKb.closed = await mAria();
await mTplBtn.focus();
await mpg.keyboard.press("Enter");
await menuSettle();
mKb.tpl = { aria: await mAria(), focus: await mFocus() };
const mCallsBeforeWalk = await mOutlineCalls();
mKb.walk = [];
for (const k of ["ArrowDown", "ArrowDown", "ArrowDown", "ArrowUp", "Home", "End", "Tab", "Shift+Tab"]) {
  await mpg.keyboard.press(k);
  mKb.walk.push(await mFocus());
}
mKb.walkCalls = (await mOutlineCalls()) - mCallsBeforeWalk;
mKb.walkOpen = (await menuLook(mpg)).open;
await mpg.keyboard.press("Escape");
await menuSettle();
mKb.escaped = { open: (await menuLook(mpg)).open, focus: await mFocus(), aria: await mAria() };
await mpg.keyboard.press("Enter");
await menuSettle();
await mpg.keyboard.press("End");
await mpg.keyboard.press("Enter");
await menuSettle();
mKb.ran = { sheet: await mpg.evaluate(() => document.querySelector("#tpl-sheet-title")?.textContent ?? null), open: (await menuLook(mpg)).open };
await mpg.keyboard.press("Escape");
await menuSettle();
await menuBtn("mb2").focus();
await mpg.keyboard.press("Enter");
await menuSettle();
mKb.row = { aria: await mAria(), focus: await mFocus() };
await mpg.keyboard.press("Escape");
await menuSettle();
mKb.rowBack = await mFocus();
await mpg.close();

// Q2.41 (D): the desktop keeps its native menus; no in-app menu ever, and a right-click
// opens nothing.
const mDesk = await b.newPage({ viewport: { width: 1100, height: 760 }, deviceScaleFactor: 2, colorScheme: "dark" });
mDesk.on("pageerror", (e) => errors.push(String(e)));
await mDesk.addInitScript(tauriStub, MENU_SNAPSHOT);
await mDesk.goto(URL_, { waitUntil: "domcontentloaded" });
await mDesk.waitForSelector(".node-row", { timeout: 15000 });
await mDesk.waitForTimeout(200);
await mDesk.evaluate(() => {
  window.__PF_QA_CTX = [];
  window.addEventListener("contextmenu", (e) => window.__PF_QA_CTX.push(e.defaultPrevented));
});
const mDeskBtn = mDesk.locator('.node-row[data-node-id="mb1"] .row-action[aria-label="Node menu"]').first();
const mDeskBtnRect = await mDeskBtn.boundingBox();
await mDeskBtn.click();
const mDeskTpl = mDesk.locator('.topbar-right .bar-btn[aria-label="Templates"]');
const mDeskTplRect = await mDeskTpl.boundingBox();
await mDeskTpl.click();
const mDeskTxt = await mDesk.locator('.node-row[data-node-id="mp1"] .node-text-wrap').boundingBox();
await mDesk.mouse.click(mDeskTxt.x + 20, mDeskTxt.y + mDeskTxt.height / 2, { button: "right" });
await mDesk.waitForTimeout(200);
const mDesktop = await mDesk.evaluate(() => ({
  row: window.__PF_QA_CALLS.filter((c) => c.cmd === "popup_row_menu").map((c) => c.args),
  tpl: window.__PF_QA_CALLS.filter((c) => c.cmd === "popup_templates_menu").map((c) => c.args),
  specs: window.__PF_QA_CALLS.filter((c) => c.cmd === "row_menu_spec" || c.cmd === "templates_menu_spec").length,
  inApp: !!document.querySelector("[data-row-actions-menu]"),
  ctxPrevented: window.__PF_QA_CTX.at(-1) ?? null,
  // m8 is mobile's: the desktop's triggers carry neither attribute, as before.
  aria: [...document.querySelectorAll('.row-action[aria-label="Node menu"], .topbar-right .bar-btn[aria-label="Templates"]')].filter((b) => b.hasAttribute("aria-haspopup") || b.hasAttribute("aria-expanded")).length,
}));
await mDesk.close();
const mRowsOf = (look) => JSON.stringify(look.rows);
const mEq = (a, b) => Math.abs(a - b) <= 0.6;

// ---- 14b · ⌘Z on mobile (Phase 2 C6) ------------------------------------------------------
// The iPad's menu-bar Undo / Redo carry NO key equivalent (platform/ios.rs), so ⌘Z and ⇧⌘Z
// stay the page's: with nothing focused they reach App.tsx and undo / redo the store, as
// on the Mac (Q2.45). The menu itself is native — the cargo pins and the simulator hold it.
const zPage = await shellPage(SNAPSHOT);
await zPage.waitForTimeout(200);
await zPage.evaluate(() => (document.activeElement instanceof HTMLElement ? document.activeElement.blur() : null));
await zPage.keyboard.press("Meta+z");
await zPage.waitForTimeout(80);
await zPage.keyboard.press("Meta+Shift+z");
await zPage.waitForTimeout(80);
const zKeys = await zPage.evaluate(() => ({
  undo: window.__PF_QA_CALLS.filter((c) => c.cmd === "undo").length,
  redo: window.__PF_QA_CALLS.filter((c) => c.cmd === "redo").length,
  focused: document.activeElement?.tagName ?? null,
}));
await zPage.close();
// M2: the iPad menu bar's Edit ▸ Undo / Redo come to the page (`menu-undo-redo`, from
// platform/ios.rs) and run the store's undo — but never behind a question or the template
// sheet, where they would change the outline the user cannot see.
const zmPage = await shellPage({ rev: 1, nodes: ASK_NODES, canUndo: false, canRedo: false });
await zmPage.waitForTimeout(200);
const zmCounts = () => zmPage.evaluate(() => ({ undo: window.__PF_QA_CALLS.filter((c) => c.cmd === "undo").length, redo: window.__PF_QA_CALLS.filter((c) => c.cmd === "redo").length }));
const zmMenu = async (which) => {
  await zmPage.evaluate((w) => window.__PF_QA_EVENT("menu-undo-redo", w), which);
  await zmPage.waitForTimeout(120);
};
await zmMenu("undo");
await zmMenu("redo");
const zmFree = await zmCounts();
await zmPage.evaluate(() => window.__PF_QA_EVENT("row-menu-action", { action: "delete", node: "ak1" }));
await zmPage.waitForSelector("[data-modal-backdrop]");
await zmMenu("undo");
await zmMenu("redo");
const zmAsk = await zmCounts();
await zmPage.keyboard.press("Escape");
await zmPage.waitForTimeout(500);
await zmPage.evaluate(() => window.__PF_QA_EVENT("templates-menu-action", { action: "new" }));
await zmPage.waitForSelector(".tpl-sheet");
await zmMenu("undo");
await zmMenu("redo");
const zmSheet = await zmCounts();
await zmPage.keyboard.press("Escape");
await zmPage.waitForTimeout(300);
await zmMenu("undo");
const zmAfter = { ...(await zmCounts()), sheet: (await zmPage.locator(".tpl-sheet").count()) === 1 };
await zmPage.close();

// ---- 14b · the TopBar on mobile (Phase 2 C7) ----------------------------------------------
// No traffic lights and no window to drag on mobile (2.4): the strip's left inset is its
// right one, 14px, or the iPadOS window controls' measured footprint (`window_chrome_insets`
// → `--pf-wc-left`, asked at load and again once a resize settles — attack-p2-1 m6); no drag
// region anywhere; a press on the bare strip — and on the template sheet's, which covers it
// (attack-p2-1 m10) — keeps the caret, as drag.js's mousedown does on the Mac; the focus
// button names the PANE and draws the dock it is in. The desktop keeps all of its own.
const TB_NODES = [
  node("tb1", null, 0, "Some text", "bulletPoint"),
  node("tb2", null, 1024, "", "bulletPoint"),
  node("tb3", null, 2048, "More text", "bulletPoint"),
];
const TB_SNAPSHOT = { rev: 1, nodes: TB_NODES, canUndo: false, canRedo: false };
const tbCount = (pg, cmd) => pg.evaluate((c) => window.__PF_QA_CALLS.filter((x) => x.cmd === c).length, cmd);
/** The strip as laid out: its computed side padding, ‹'s left edge, the drag regions on the
 * page, `--pf-wc-left`, and the focus button's names and glyph (the filled rect's size). */
const tbLook = (pg) =>
  pg.evaluate(() => {
    const bar = document.querySelector(".topbar");
    const cs = getComputedStyle(bar);
    const back = document.querySelector(".topbar-left .bar-btn");
    const focus = document.querySelector('.topbar-right .bar-btn[aria-pressed]');
    const fill = focus?.querySelector('rect[fill="currentColor"]');
    return {
      padLeft: cs.paddingLeft,
      padRight: cs.paddingRight,
      backLeft: back.getBoundingClientRect().left,
      dragRegions: document.querySelectorAll("[data-tauri-drag-region]").length,
      barDrag: bar.getAttribute("data-tauri-drag-region"),
      stripDrag: document.querySelector(".tpl-drag-strip")?.getAttribute("data-tauri-drag-region") ?? null,
      wcLeft: document.documentElement.style.getPropertyValue("--pf-wc-left"),
      focus: focus
        ? { label: focus.getAttribute("aria-label"), title: focus.getAttribute("title"), glyph: fill ? `${fill.getAttribute("width")}x${fill.getAttribute("height")}` : null }
        : null,
    };
  });
const tbActive = (pg) =>
  pg.evaluate(() => {
    const a = document.activeElement;
    return { cls: a?.className ?? null, node: a?.closest?.(".node-row")?.getAttribute("data-node-id") ?? null };
  });

// Q2.6, Q2.8, Q2.11: no controls measured — 14px both sides; no drag region; the focus
// button names the pane and, at 1024 (a sidebar), draws the sidebar.
const tbPage = await shellPage(TB_SNAPSHOT);
await tbPage.waitForTimeout(200);
const tbPlain = await tbLook(tbPage);
const tbAskedAtLoad = await tbCount(tbPage, "window_chrome_insets");
await tbPage.locator('.topbar-right .bar-btn[aria-label="Focus pane"]').click();
await tbPage.waitForTimeout(350);
const tbOpen = await tbLook(tbPage);
// Q2.9: the caret in an EMPTY row (a blur would prune it), a press on the bare strip: the
// caret stays, nothing is pruned, no window drag is asked for.
await tbPage.locator('.node-row[data-node-id="tb2"]').click({ position: { x: 200, y: 10 } });
await tbPage.waitForTimeout(120);
const tbCaretBefore = await tbActive(tbPage);
const tbBarRect = await tbPage.locator(".topbar-center").boundingBox();
await tbPage.mouse.click(tbBarRect.x + tbBarRect.width / 2, tbBarRect.y + tbBarRect.height / 2);
await tbPage.waitForTimeout(150);
const tbAfterBar = { active: await tbActive(tbPage), deletes: await tbCount(tbPage, "delete_node") };
// …and the template sheet's strip, over a template field with the caret in it.
await tbPage.evaluate(() => window.__PF_QA_EVENT("templates-menu-action", { action: "new" }));
await tbPage.waitForSelector(".tpl-sheet");
await tbPage.waitForTimeout(200);
await tbPage.locator(".tpl-name").click();
await tbPage.waitForTimeout(100);
const tbSheet = await tbLook(tbPage);
const tbStripBefore = await tbActive(tbPage);
const tbStripRect = await tbPage.locator(".tpl-drag-strip").boundingBox();
await tbPage.mouse.click(tbStripRect.x + tbStripRect.width / 2, tbStripRect.y + tbStripRect.height / 2);
await tbPage.waitForTimeout(150);
const tbAfterStrip = { active: await tbActive(tbPage), sheet: (await tbPage.locator(".tpl-sheet").count()) === 1 };
await tbPage.close();

// Q2.7: the controls measured at 72px — the strip clears them, ‹ starts past them; a resize
// asks again ONCE it settles (a burst of three asks once), and the new answer lands.
const tbWcPage = await shellPage(TB_SNAPSHOT, {
  init: () => {
    window.__PF_QA_WC = { left: 72, top_overlap: 20, raw: [0, 24, 72, 44] };
  },
});
await tbWcPage.waitForTimeout(200);
const tbWc = await tbLook(tbWcPage);
await tbWcPage.screenshot({ path: `${OUT}/shell-topbar-wc72.png`, clip: { x: 0, y: 0, width: 400, height: 44 } });
const tbWcAsked = await tbCount(tbWcPage, "window_chrome_insets");
await tbWcPage.evaluate(() => {
  window.__PF_QA_WC = { left: 0, top_overlap: 0, raw: [0, 24, 0, 24] };
});
await tbWcPage.setViewportSize({ width: 1000, height: 1366 });
await tbWcPage.setViewportSize({ width: 980, height: 1366 });
await tbWcPage.setViewportSize({ width: 960, height: 1366 });
const tbWcMidBurst = await tbCount(tbWcPage, "window_chrome_insets");
await tbWcPage.waitForTimeout(400);
const tbWcAfter = { asked: await tbCount(tbWcPage, "window_chrome_insets"), look: await tbLook(tbWcPage) };
await tbWcPage.close();

// Q2.10, Q2.8 (D): the desktop keeps its 84px for the traffic lights, its deep drag region,
// the template sheet strip's region, its focus button's words and the sidebar glyph, and
// never asks for the window controls.
const tbDesk = await b.newPage({ viewport: { width: 1100, height: 760 }, deviceScaleFactor: 2, colorScheme: "dark" });
tbDesk.on("pageerror", (e) => errors.push(String(e)));
await tbDesk.addInitScript(tauriStub, TB_SNAPSHOT);
await tbDesk.goto(URL_, { waitUntil: "domcontentloaded" });
await tbDesk.waitForSelector(".node-row", { timeout: 15000 });
await tbDesk.waitForTimeout(200);
const tbDeskLook = await tbLook(tbDesk);
await tbDesk.evaluate(() => window.__PF_QA_EVENT("templates-menu-action", { action: "new" }));
await tbDesk.waitForSelector(".tpl-sheet");
await tbDesk.waitForTimeout(150);
const tbDeskSheet = await tbLook(tbDesk);
const tbDeskAsked = await tbCount(tbDesk, "window_chrome_insets");
await tbDesk.close();

// ---- 14b · the focus pane placed by width (Phase 2 C8) -------------------------------------
// On mobile the window's WIDTH places the focus pane (2.5): a sidebar from 700 CSS px up
// (the default 280 + the outline's 420 floor), the top strip below it, an iPhone always the
// strip — live as the window is resized, never persisted, never switched by hand (no ★, no
// switcher, whatever `pf.focusDockSwitcher` says). The sidebar never squeezes the outline
// under 420. The pane's padding is ONE value, 18px, on both docks and on the desktop too
// (Q11, Ryan's equal-padding rule): its rows' outer half-gaps reach back into it, so the ink
// sits 18px in from every edge and every row box stays where the pane's gestures measure it.
const PL_NODES = placePinned([
  node("pl1", null, 0, "Pinned one", "checkbox", { isHighlighted: true }),
  node("pl2", null, 1024, "Pinned two", "checkbox", { isHighlighted: true }),
  node("pl3", null, 2048, "Keep the caret here", "bulletPoint"),
]);
const PL_SNAPSHOT = { rev: 1, nodes: PL_NODES, canUndo: false, canRedo: false };
/** The dock as laid out: the body's class, the shell's box and state, the outline's box, the
 * focus button, and the pane's computed padding with its rows' (or empty line's) box offsets
 * from the pane's padding box — first box's top, last box's bottom, the content's left. */
const plLook = (pg) =>
  pg.evaluate(() => {
    const r1 = (v) => Math.round(v * 10) / 10;
    const body = document.querySelector(".app-body");
    const shell = document.querySelector(".focus-pane-shell");
    const pane = document.querySelector(".focus-pane");
    const sr = shell.getBoundingClientRect();
    const or = document.querySelector(".outline-scroll").getBoundingClientRect();
    const tr = document.querySelector(".topbar").getBoundingClientRect();
    const pb = pane.getBoundingClientRect();
    const pcs = getComputedStyle(pane);
    // The pane's PADDING box: its border (the strip's bottom rule, the sidebar's right one)
    // is not padding.
    const pr = {
      top: pb.top + parseFloat(pcs.borderTopWidth),
      bottom: pb.bottom - parseFloat(pcs.borderBottomWidth),
      left: pb.left + parseFloat(pcs.borderLeftWidth),
    };
    const items = [...pane.querySelectorAll(".focus-row, .focus-empty")];
    const first = items[0]?.getBoundingClientRect();
    const last = items.at(-1)?.getBoundingClientRect();
    const firstPadTop = items[0] ? parseFloat(getComputedStyle(items[0]).paddingTop) : 0;
    const lastPadBottom = items.at(-1) ? parseFloat(getComputedStyle(items.at(-1)).paddingBottom) : 0;
    const btn = document.querySelector('.topbar-right .bar-btn[aria-pressed]');
    const fill = btn?.querySelector('rect[fill="currentColor"]');
    const a = document.activeElement;
    return {
      sidebar: body.classList.contains("sidebar"),
      open: shell.classList.contains("open"),
      noAnim: shell.classList.contains("no-anim"),
      shell: { left: r1(sr.left), top: r1(sr.top), w: r1(sr.width), h: r1(sr.height), bottom: r1(sr.bottom) },
      body: { top: r1(body.getBoundingClientRect().top), h: r1(body.getBoundingClientRect().height) },
      outline: { left: r1(or.left), top: r1(or.top), w: r1(or.width) },
      topbarBottom: r1(tr.bottom),
      glyph: fill ? `${fill.getAttribute("width")}x${fill.getAttribute("height")}` : null,
      button: btn ? { label: btn.getAttribute("aria-label"), title: btn.getAttribute("title") } : null,
      stars: [...document.querySelectorAll(".topbar button")].filter((x) => x.textContent.includes("★")).length,
      switchers: document.querySelectorAll('button[aria-label="Switch focus pane layout"]').length,
      panePad: [pcs.paddingTop, pcs.paddingRight, pcs.paddingBottom, pcs.paddingLeft],
      // Row BOX edges from the pane's border box, and the CONTENT (ink) edges: the first
      // box's content top, the last's content bottom, and the content's left.
      firstBoxTop: first ? r1(first.top - pr.top) : null,
      lastBoxBottom: last ? r1(pr.bottom - last.bottom) : null,
      inkTop: first ? r1(first.top + firstPadTop - pr.top) : null,
      inkBottom: last ? r1(pr.bottom - (last.bottom - lastPadBottom)) : null,
      inkLeft: first ? r1(first.left - pr.left) : null,
      rows: items.length,
      editorRow: a?.classList?.contains("node-editor") ? a.closest(".node-row")?.getAttribute("data-node-id") ?? null : null,
    };
  });
/** Every `.no-anim` the shell wears from now on, as the class list changes. */
const plWatchNoAnim = (pg) =>
  pg.evaluate(() => {
    window.__PF_QA_NOANIM = [];
    const shell = document.querySelector(".focus-pane-shell");
    new MutationObserver(() => window.__PF_QA_NOANIM.push(shell.classList.contains("no-anim"))).observe(shell, { attributes: true, attributeFilter: ["class"] });
  });
const plResize = async (pg, width, height = 1366) => {
  await pg.setViewportSize({ width, height });
  await shellFrames(pg);
};

// Q2.12: regular at 1024 — the sidebar, 280 wide, the outline beside it at 280.
const plPage = await shellPage(PL_SNAPSHOT);
await plPage.waitForTimeout(200);
const plRest = await plLook(plPage);
await plPage.locator('.topbar-right .bar-btn[aria-label="Focus pane"]').click();
await plPage.waitForTimeout(450);
const plWide = await plLook(plPage);
await plPage.screenshot({ path: `${OUT}/shell-dock-1024.png` });
await plPage.locator('.node-row[data-node-id="pl3"] .node-text-wrap').click();
await plPage.waitForTimeout(120);
const plCaret = (await plLook(plPage)).editorRow;
// Q2.13, Q2.11: compact at 699 — the strip, under the TopBar, the outline under it; the
// switch frame without transitions; the button draws the strip.
await plWatchNoAnim(plPage);
await plResize(plPage, 699);
const plNarrow = await plLook(plPage);
const plNoAnimSeen = await plPage.evaluate(() => window.__PF_QA_NOANIM.slice());
await shellFrames(plPage);
const plNoAnimAfter = (await plLook(plPage)).noAnim;
await plPage.screenshot({ path: `${OUT}/shell-dock-699.png` });
// Q2.14: the ±1 boundary, live.
await plResize(plPage, 700);
const plAt700 = await plLook(plPage);
await plResize(plPage, 699);
const plAt699 = await plLook(plPage);
// Q2.15: back to regular — the sidebar, still open, the caret where it was.
await plResize(plPage, 1024);
await plPage.waitForTimeout(300);
const plBack = await plLook(plPage);
const plStored = await plPage.evaluate(() =>
  Object.keys(localStorage)
    .filter((k) => k.startsWith("pf.win.") || k === "pf.lastWindowState")
    .map((k) => JSON.parse(localStorage.getItem(k) ?? "{}")),
);
await plPage.close();

// Q2.16: mobile ignores the switcher key AND a persisted top dock: a sidebar at 1024, no ★,
// no switcher.
const plSwitcher = await shellPage(PL_SNAPSHOT, {
  init: () => {
    localStorage.setItem("pf.focusDockSwitcher", "1");
    localStorage.setItem("pf.win.main", JSON.stringify({
      collapsed: [], hideCompleted: false, fontSize: 16, drill: null,
      focusPaneExpanded: true, focusPaneLayout: "top", focusSidebarWidth: 280, focusTopHeight: "auto",
    }));
  },
});
await plSwitcher.waitForTimeout(450);
const plSw = await plLook(plSwitcher);
await plSwitcher.close();

// Q2.17: an iPhone is the strip at any width — here with nothing pinned, the empty line
// inset 18px on all four sides like a row.
const plPhone = await shellPage({ rev: 1, nodes: [node("pe1", null, 0, "Nothing pinned", "bulletPoint")], canUndo: false, canRedo: false }, { width: 1100, height: 800, idiom: "phone" });
await plPhone.waitForTimeout(200);
await plPhone.locator('.topbar-right .bar-btn[aria-label="Focus pane"]').click();
await plPhone.waitForTimeout(450);
const plPh = await plLook(plPhone);
await plPhone.close();

// Q2.19: a sidebar persisted 640 wide in a 760 window keeps the outline at 420 (and at 700,
// the 280 that is left); the cap is mobile's.
const plCap = await shellPage(PL_SNAPSHOT, {
  width: 760,
  height: 1000,
  init: () => {
    localStorage.setItem("pf.win.main", JSON.stringify({
      collapsed: [], hideCompleted: false, fontSize: 16, drill: null,
      focusPaneExpanded: true, focusPaneLayout: "sidebar", focusSidebarWidth: 640, focusTopHeight: "auto",
    }));
  },
});
await plCap.waitForTimeout(450);
const plCap760 = await plLook(plCap);
await plResize(plCap, 700, 1000);
const plCap700 = await plLook(plCap);
await plResize(plCap, 1600, 1000);
const plCap1600 = await plLook(plCap);
await plCap.close();

// Q2.18 (D): the desktop at 700 wide is the sidebar, as ever; its pane padded 18px all
// round, its rows where they always were.
const plDesk = await b.newPage({ viewport: { width: 700, height: 760 }, deviceScaleFactor: 2, colorScheme: "dark" });
plDesk.on("pageerror", (e) => errors.push(String(e)));
await plDesk.addInitScript(tauriStub, PL_SNAPSHOT);
await plDesk.goto(URL_, { waitUntil: "domcontentloaded" });
await plDesk.waitForSelector(".node-row", { timeout: 15000 });
await plDesk.waitForTimeout(200);
await plDesk.locator('.topbar-right .bar-btn[aria-label="Focus sidebar"]').click();
await plDesk.waitForTimeout(450);
const plD = await plLook(plDesk);
const plDeskStored = await plDesk.evaluate(() => JSON.parse(localStorage.getItem("pf.win.main") ?? "{}").focusPaneLayout ?? null);
await plDesk.close();

// ---- 14b · Settings on mobile (Phase 2 C9) -----------------------------------------------
// Mobile's Settings are UI Style and Sync only (2.6): no Data section (export and import go
// through the Mac, the Mac is the only archiver) and no Background dim (there is no glass
// for its wash to dim). The panel stays inside a narrow window. The desktop keeps all three
// sections and the dim. (The data commands themselves are unregistered on mobile —
// `desktop_only_commands_are_not_registered_on_mobile`.)
/** The open Settings panel: its section titles, the UI Style rows' names, any range input,
 * any data action, and its rect against the viewport. */
const stLook = (pg) =>
  pg.evaluate(() => {
    const panel = document.querySelector(".settings-panel");
    if (!panel) return { open: false };
    const r = panel.getBoundingClientRect();
    const uiRows = [];
    let section = null;
    for (const el of panel.children) {
      if (el.classList.contains("settings-section")) section = el.textContent.trim();
      else if (section === "UI Style" && el.classList.contains("settings-row")) uiRows.push(el.querySelector("span")?.textContent.trim() ?? null);
    }
    return {
      open: true,
      sections: [...panel.querySelectorAll(".settings-section")].map((x) => x.textContent.trim()),
      uiRows,
      ranges: panel.querySelectorAll('input[type="range"]').length,
      dataActions: [...panel.querySelectorAll("button")].map((x) => x.textContent.trim()).filter((t) => /^(Export|Import|Clear Completed|Reveal)/.test(t)),
      rect: { left: r.left, top: r.top, right: r.right, bottom: r.bottom },
      inside: r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight,
    };
  });
const stOpen = async (pg) => {
  await pg.locator('.topbar-right .bar-btn[title="Settings"]').click();
  await pg.waitForSelector(".settings-panel");
  await pg.waitForTimeout(150);
  return stLook(pg);
};
// Q2.21: the iPad at 1024.
const stPage = await shellPage(TB_SNAPSHOT);
await stPage.waitForTimeout(200);
const stMobile = await stOpen(stPage);
await stPage.screenshot({ path: `${OUT}/shell-settings-1024.png` });
// Q2.22: a narrow window — 600×900, and a Slide Over-wide 375×812 (attack-p2-1 m9) — keeps
// the whole panel on screen.
await stPage.setViewportSize({ width: 600, height: 900 });
await shellFrames(stPage);
const stAt600 = await stLook(stPage);
await stPage.setViewportSize({ width: 375, height: 812 });
await shellFrames(stPage);
const stAt375 = await stLook(stPage);
await stPage.screenshot({ path: `${OUT}/shell-settings-375.png` });
await stPage.close();
// Q2.23 (D): the desktop keeps UI Style, Data and Sync, and the dim.
const stDesk = await b.newPage({ viewport: { width: 1100, height: 760 }, deviceScaleFactor: 2, colorScheme: "dark" });
stDesk.on("pageerror", (e) => errors.push(String(e)));
await stDesk.addInitScript(tauriStub, TB_SNAPSHOT);
await stDesk.goto(URL_, { waitUntil: "domcontentloaded" });
await stDesk.waitForSelector(".node-row", { timeout: 15000 });
await stDesk.waitForTimeout(200);
const stD = await stOpen(stDesk);
await stDesk.close();

// ---- 14b · the top strip's cap on mobile (Phase 2 C10) --------------------------------------
// The strip's height cap on the SAME basis as FocusPane's drag clamp (2.7): 0.6 × the body
// under the 44px TopBar, not 60vh of the window — so a content-fit strip with many pins
// stops exactly where a drag would. Only the strip: the mobile SIDEBAR stays the body's full
// height (attack-p2-0 M1), and the desktop keeps 60vh in its (switcher-only) strip.
const VH_NODES = placePinned(Array.from({ length: 14 }, (_, i) => node(`vh${i}`, null, i * 1024, `Pinned ${i}`, "checkbox", { isHighlighted: true })));
const VH_SNAPSHOT = { rev: 1, nodes: VH_NODES, canUndo: false, canRedo: false };
const VH_OPEN = () => {
  localStorage.setItem("pf.win.main", JSON.stringify({
    collapsed: [], hideCompleted: false, fontSize: 16, drill: null,
    focusPaneExpanded: true, focusPaneLayout: "top", focusSidebarWidth: 280, focusTopHeight: "auto",
  }));
};
/** The shell's computed cap and box against the body, with the window's height. */
const vhLook = (pg) =>
  pg.evaluate(() => {
    const shell = document.querySelector(".focus-pane-shell");
    const body = document.querySelector(".app-body");
    return {
      sidebar: body.classList.contains("sidebar"),
      open: shell.classList.contains("open"),
      maxH: getComputedStyle(shell).maxHeight,
      h: shell.getBoundingClientRect().height,
      bodyH: body.getBoundingClientRect().height,
      innerH: innerHeight,
    };
  });
const vhCap = (l) => 0.6 * (l.innerH - 44);
const vhPx = (v) => parseFloat(v);
// Q2.20: the strip at 699×1366 and 699×800 — the cap is 0.6 × (window − 44), and fourteen
// pins fill it to exactly that.
const vhPage = await shellPage(VH_SNAPSHOT, { width: 699, height: 1366, init: VH_OPEN });
await vhPage.waitForTimeout(450);
const vhTall = await vhLook(vhPage);
await vhPage.setViewportSize({ width: 699, height: 800 });
await shellFrames(vhPage);
await vhPage.waitForTimeout(100);
const vhShort = await vhLook(vhPage);
await vhPage.screenshot({ path: `${OUT}/shell-strip-699x800.png` });
// attack-p2-0 M1: a SIDEBAR on mobile is the body's full height, uncapped — at 1024×1366
// and at a short 1032×700.
await vhPage.setViewportSize({ width: 1024, height: 1366 });
await shellFrames(vhPage);
await vhPage.waitForTimeout(100);
const vhSideTall = await vhLook(vhPage);
await vhPage.setViewportSize({ width: 1032, height: 700 });
await shellFrames(vhPage);
await vhPage.waitForTimeout(100);
const vhSideShort = await vhLook(vhPage);
await vhPage.close();
// Q2.20 (D): the desktop's strip (switcher on) keeps 60vh of the window; its sidebar, none.
const vhDesk = await b.newPage({ viewport: { width: 1100, height: 760 }, deviceScaleFactor: 2, colorScheme: "dark" });
vhDesk.on("pageerror", (e) => errors.push(String(e)));
await vhDesk.addInitScript(tauriStub, VH_SNAPSHOT);
await vhDesk.addInitScript(() => localStorage.setItem("pf.focusDockSwitcher", "1"));
await vhDesk.addInitScript(VH_OPEN);
await vhDesk.goto(URL_, { waitUntil: "domcontentloaded" });
await vhDesk.waitForSelector(".node-row", { timeout: 15000 });
await vhDesk.waitForTimeout(450);
const vhD = await vhLook(vhDesk);
await vhDesk.close();
const vhDeskSide = await b.newPage({ viewport: { width: 1100, height: 760 }, deviceScaleFactor: 2, colorScheme: "dark" });
vhDeskSide.on("pageerror", (e) => errors.push(String(e)));
await vhDeskSide.addInitScript(tauriStub, VH_SNAPSHOT);
await vhDeskSide.addInitScript(VH_OPEN);
await vhDeskSide.goto(URL_, { waitUntil: "domcontentloaded" });
await vhDeskSide.waitForSelector(".node-row", { timeout: 15000 });
await vhDeskSide.waitForTimeout(450);
const vhDS = await vhLook(vhDeskSide);
await vhDeskSide.close();

// ---- 14b · ⌘N on mobile (Phase 2 C11) ------------------------------------------------------
// The app is one window on mobile (2.8): ⌘N is absent — no new_window (it is not even
// registered there), no menu item carrying it (the iPad menu bar's new-scene group is
// removed), and the page gives it no meaning of its own. With the caret in a row and with
// nothing focused, it makes no node, types nothing and asks for no window (Q2.43).
const nPage = await shellPage(TB_SNAPSHOT);
await nPage.waitForTimeout(200);
const N_MAKERS = ["new_window", "commit_new_node", "append_root", "append_child", "insert_sibling_after", "insert_new_node_relative"];
const nLook = () =>
  nPage.evaluate((makers) => ({
    makers: window.__PF_QA_CALLS.filter((c) => makers.includes(c.cmd)).map((c) => c.cmd),
    rows: document.querySelectorAll(".node-row").length,
    setTexts: window.__PF_QA_CALLS.filter((c) => c.cmd === "set_text").length,
    editorText: document.querySelector(".node-editor")?.textContent ?? null,
  }), N_MAKERS);
const nBefore = await nLook();
await nPage.locator('.node-row[data-node-id="tb1"] .node-text-wrap').click();
await nPage.waitForTimeout(120);
await nPage.keyboard.press("Meta+n");
await nPage.waitForTimeout(250);
const nInRow = await nLook();
await nPage.evaluate(() => (document.activeElement instanceof HTMLElement ? document.activeElement.blur() : null));
await nPage.waitForTimeout(120);
await nPage.keyboard.press("Meta+n");
await nPage.waitForTimeout(250);
const nNothing = await nLook();
await nPage.close();

// ---- 14b · the iPad-size sweep (Phase 2 C12) -----------------------------------------------
// The rules above at the sizes an iPad's windows come in (2.9): the window widths measured
// on Ryan's iPad at gate 1 (1600, 1239, 907 and 890 × 1148), the simulator's full screen in
// portrait (1032×1376), one under the threshold (699×1148), a narrow window (600×900), one
// as narrow as Slide Over with the window controls measured over the strip (375×812,
// attack-p2-1 m9), an iPhone-idiom page (1100×800) and the desktop's control page
// (1100×760). At each, with the pane open: the dock the width decides and the stamp that
// says so, the outline's room beside or under the pane, nothing wider than the window, the
// TopBar's insets and its three groups in order, the pane's equal padding, both in-app menus
// and the ask kept inside the window, and Settings inside it. A shot of each:
// shell-<w>x<h>.png (the 375 page's menu and ask too).
const SW_NODES = placePinned([
  node("sw1", null, 0, "Ship the iPad shell", "checkbox", { isHighlighted: true }),
  node("sw2", null, 1024, "Tune the width threshold in the simulator", "checkbox", { isHighlighted: true }),
  node("sw3", null, 2048, "Plan the next phase", "bulletPoint"),
  node("sw3a", "sw3", 0, "Keyboard and caret parity on iPadOS", "bulletPoint"),
  node("sw3b", "sw3", 1024, "Fingers on the outline", "checkbox"),
  node("sw4", null, 3072, "Review the mobile shell against its spec and list what changed since the red team", "promptDraft"),
  node("swl", null, 4096, "", "line"),
  node("swbig", null, 5120, "A long list", "bulletPoint"),
  ...Array.from({ length: 10 }, (_, i) => node(`swbig${i}`, "swbig", i * 1024, `Item ${i + 1}`, "bulletPoint")),
]);
const SW_SNAPSHOT = { rev: 1, nodes: SW_NODES, canUndo: false, canRedo: false, templates: MENU_TEMPLATES };
const SW_SIZES = [
  { w: 1600, h: 1148 },
  { w: 1239, h: 1148 },
  { w: 907, h: 1148 },
  { w: 890, h: 1148 },
  { w: 1032, h: 1376 },
  { w: 699, h: 1148 },
  { w: 600, h: 900 },
  { w: 375, h: 812, wc: 72 },
  { w: 1100, h: 800, idiom: "phone" },
];
/** The page as laid out: the stamps, the dock and the outline's box, the page's scroll
 * width, the TopBar's insets and its groups' edges, and the pane's padding. */
const swLook = (pg) =>
  pg.evaluate(() => {
    const r1 = (v) => Math.round(v * 10) / 10;
    const box = (el) => {
      const r = el.getBoundingClientRect();
      return { left: r1(r.left), top: r1(r.top), right: r1(r.right), bottom: r1(r.bottom), w: r1(r.width), h: r1(r.height) };
    };
    const bar = document.querySelector(".topbar");
    const bcs = getComputedStyle(bar);
    const pcs = getComputedStyle(document.querySelector(".focus-pane"));
    const d = document.documentElement.dataset;
    return {
      iw: innerWidth,
      ih: innerHeight,
      width: d.width ?? null,
      idiom: d.idiom ?? null,
      platform: d.platform ?? null,
      sidebar: document.querySelector(".app-body").classList.contains("sidebar"),
      open: document.querySelector(".focus-pane-shell").classList.contains("open"),
      shell: box(document.querySelector(".focus-pane-shell")),
      outline: box(document.querySelector(".outline-scroll")),
      scrollW: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth),
      bar: { ...box(bar), padLeft: bcs.paddingLeft, padRight: bcs.paddingRight },
      left: box(document.querySelector(".topbar-left")),
      center: box(document.querySelector(".topbar-center")),
      right: box(document.querySelector(".topbar-right")),
      // Every TopBar control's box: none may leave the window.
      controls: [...bar.querySelectorAll("button")].map(box),
      panePad: [pcs.paddingTop, pcs.paddingRight, pcs.paddingBottom, pcs.paddingLeft],
    };
  });
/** The open ask's dialog box and its buttons' boxes, against the window. */
const swAskBox = (pg) =>
  pg.evaluate(() => {
    const dlg = document.querySelector('[data-modal-backdrop] [role="dialog"]');
    if (!dlg) return { open: false };
    const inside = (r) => r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight;
    // Its answers (Cancel and the action), and every button it has (the header's ✕ too).
    const answers = dlg.querySelectorAll("button.sds-btn, button.sds-btn-delete, button.sds-hold").length;
    const buttons = [...dlg.querySelectorAll("button")].map((b) => b.getBoundingClientRect());
    const r = dlg.getBoundingClientRect();
    return { open: true, w: Math.round(r.width), inside: inside(r), answers, buttonsInside: buttons.every(inside) };
  });
const swInside = (rect, iw) => rect.left >= -0.5 && rect.right <= iw + 0.5;
const swSweep = [];
for (const sz of SW_SIZES) {
  const pg = await shellPage(SW_SNAPSHOT, {
    width: sz.w,
    height: sz.h,
    idiom: sz.idiom ?? "pad",
    // The window controls over the strip, as Q2.7 measures them (only the 375 page has them).
    init: sz.wc
      ? () => {
          window.__PF_QA_WC = { left: 72, top_overlap: 20, raw: [0, 24, 72, 44] };
        }
      : () => {},
  });
  await pg.waitForTimeout(200);
  await pg.locator('.topbar-right .bar-btn[aria-label="Focus pane"]').click();
  await pg.waitForTimeout(450);
  const look = await swLook(pg);
  const name = `shell-${sz.w}x${sz.h}${sz.idiom === "phone" ? "-phone" : ""}`;
  await pg.screenshot({ path: `${OUT}/${name}.png` });
  // The Templates menu, from its TopBar button: inside the window, and pinned to the
  // button's right edge wherever it fits.
  const tplBtn = await pg.locator('.topbar-right .bar-btn[aria-label="Templates"]').boundingBox();
  await pg.locator('.topbar-right .bar-btn[aria-label="Templates"]').click();
  await pg.waitForTimeout(250);
  const tpl = await menuLook(pg);
  await pg.keyboard.press("Escape");
  await pg.waitForTimeout(250);
  // A row's ⋯: the bullet with children, its button at the row's right end.
  await pg.locator('.node-row[data-node-id="sw3"] .row-action[aria-label="Node menu"]').first().click();
  await pg.waitForTimeout(250);
  const row = await menuLook(pg);
  if (sz.w === 375) await pg.screenshot({ path: `${OUT}/shell-menu-375.png` });
  await pg.keyboard.press("Escape");
  await pg.waitForTimeout(250);
  // The ask: ⋯ ▸ Delete on the long list (10 below it).
  await pg.evaluate(() => window.__PF_QA_EVENT("row-menu-action", { action: "delete", node: "swbig" }));
  await pg.waitForSelector("[data-modal-backdrop]", { timeout: 3000 }).catch(() => {});
  await pg.waitForTimeout(250);
  const ask = await swAskBox(pg);
  if (sz.w === 375) await pg.screenshot({ path: `${OUT}/shell-ask-375.png` });
  await pg.keyboard.press("Escape");
  await pg.waitForTimeout(250);
  const askGone = (await swAskBox(pg)).open === false;
  const deletes = await pg.evaluate(() => window.__PF_QA_CALLS.filter((c) => c.cmd === "delete_node").length);
  const settings = await stOpen(pg);
  swSweep.push({ ...sz, look, tplBtn, tpl, row, ask, askGone, deletes, settings });
  await pg.close();
}
// The desktop's control page: its sidebar by its own rule, 84px for the traffic lights, no
// mobile stamp; Settings inside the window.
const swDesk = await b.newPage({ viewport: { width: 1100, height: 760 }, deviceScaleFactor: 2, colorScheme: "dark" });
swDesk.on("pageerror", (e) => errors.push(String(e)));
await swDesk.addInitScript(tauriStub, SW_SNAPSHOT);
await swDesk.goto(URL_, { waitUntil: "domcontentloaded" });
await swDesk.waitForSelector(".node-row", { timeout: 15000 });
await swDesk.waitForTimeout(200);
await swDesk.locator('.topbar-right .bar-btn[aria-label="Focus sidebar"]').click();
await swDesk.waitForTimeout(450);
const swD = await swLook(swDesk);
await swDesk.screenshot({ path: `${OUT}/shell-desktop-1100x760.png` });
const swDSettings = await stOpen(swDesk);
await swDesk.close();
/** Does the sweep's page `s` take the dock its width decides (700 up the sidebar on an
 * iPad; an iPhone always the strip)? */
const swWantsSidebar = (s) => (s.idiom ?? "pad") === "pad" && s.w >= 700;
// ---- 14b · the page's own height on mobile (found by the Phase 2 check in the simulator) ----
// On iOS `100vh` is the WKWebView's FRAME, safe-area insets included — taller than the page
// they leave (the simulator's full screen: 1376 over a 1324px page) — so a cap written in vh
// measured the wrong height there. In Playwright the two agree, which is why Q2.20 could
// not see it. Mobile keeps `--pf-vh` at innerHeight (lib/windowChrome.ts), before the first
// render and in every resize, and the strip's cap and the template sheet read it. Here: the
// variable at load and after a resize, then the page made shorter than 100vh, as iOS has it.
const pvPage = await shellPage(VH_SNAPSHOT, { width: 699, height: 1366, init: VH_OPEN });
await pvPage.waitForTimeout(450);
const pvLook = (pg) =>
  pg.evaluate(() => ({
    pfVh: document.documentElement.style.getPropertyValue("--pf-vh"),
    innerH: innerHeight,
    maxH: getComputedStyle(document.querySelector(".focus-pane-shell")).maxHeight,
    sheetH: document.querySelector(".tpl-sheet")?.getBoundingClientRect().height ?? null,
    sheetEm: document.querySelector(".tpl-sheet") ? parseFloat(getComputedStyle(document.querySelector(".tpl-sheet")).fontSize) : null,
  }));
const pvLoad = await pvLook(pvPage);
await pvPage.setViewportSize({ width: 699, height: 800 });
await shellFrames(pvPage);
const pvResized = await pvLook(pvPage);
await pvPage.evaluate(() => window.__PF_QA_EVENT("templates-menu-action", { action: "new" }));
await pvPage.waitForSelector(".tpl-sheet");
await pvPage.evaluate(() => document.documentElement.style.setProperty("--pf-vh", "500px"));
await shellFrames(pvPage);
const pvIos = await pvLook(pvPage);
// V0: a resize can report a height the frame then leaves, with no resize after it (the
// simulator's F8 fired its resize at 1344 and settled at 1324 ~20 ms later). The page reads
// the height again a frame after the resize and once it has rested, so the later height
// lands with no event of its own — as do the visible box's vars (--pf-vv-top / --pf-vv-h).
const pvLate = await pvPage.evaluate(async () => {
  const root = document.documentElement;
  const vars = () => ({ vh: root.style.getPropertyValue("--pf-vh"), vvTop: root.style.getPropertyValue("--pf-vv-top"), vvH: root.style.getPropertyValue("--pf-vv-h") });
  let h = 777;
  Object.defineProperty(window, "innerHeight", { configurable: true, get: () => h });
  window.dispatchEvent(new Event("resize"));
  const atResize = vars();
  h = 757;
  await new Promise((r) => setTimeout(r, 400));
  const after = vars();
  const maxH = getComputedStyle(document.querySelector(".focus-pane-shell")).maxHeight;
  delete window.innerHeight;
  return { atResize, after, maxH, vvH: Math.round(visualViewport.height) };
});
await pvPage.close();
const pvDesk = await b.newPage({ viewport: { width: 1100, height: 760 }, deviceScaleFactor: 2, colorScheme: "dark" });
pvDesk.on("pageerror", (e) => errors.push(String(e)));
await pvDesk.addInitScript(tauriStub, VH_SNAPSHOT);
await pvDesk.goto(URL_, { waitUntil: "domcontentloaded" });
await pvDesk.waitForSelector(".node-row", { timeout: 15000 });
await pvDesk.evaluate(() => window.__PF_QA_EVENT("templates-menu-action", { action: "new" }));
await pvDesk.waitForSelector(".tpl-sheet");
await pvDesk.waitForTimeout(150);
const pvD = await pvLook(pvDesk);
await pvDesk.close();

// ---- 14b · the Settings gear on mobile (found in the Phase 2 check's shots) ---------------
// iOS draws a bare ⚙ as the colour emoji — a metal cog among the TopBar's line icons — and its
// text form (U+FE0E) came out smaller and lower than its neighbours (V5), so mobile DRAWS its
// gear (caps.drawnGear): an SVG on the neighbours' 14-unit grid. Measured against the
// Templates icon beside it: the same box, the same centre line, at the default font and at
// ⌘+ (the TopBar's scale). The Mac keeps the bare U+2699 text it always had.
const gearOf = (pg) =>
  pg.evaluate(() => {
    const btn = document.querySelector('.topbar .bar-btn[title="Settings"]');
    const svg = btn?.querySelector("svg");
    const nb = document.querySelector('.topbar .bar-btn[aria-label="Templates"] svg');
    const box = (el) => {
      const r = el.getBoundingClientRect();
      return { w: Math.round(r.width * 10) / 10, h: Math.round(r.height * 10) / 10, cy: Math.round((r.top + r.height / 2) * 10) / 10, cx: Math.round((r.left + r.width / 2) * 10) / 10 };
    };
    return {
      text: [...(btn?.textContent ?? "")].map((c) => c.codePointAt(0).toString(16)),
      svg: svg ? { ...box(svg), stroke: getComputedStyle(svg.querySelector("path")).strokeWidth, color: getComputedStyle(svg).color } : null,
      neighbour: nb ? { ...box(nb), color: getComputedStyle(nb).color } : null,
      btn: btn ? box(btn) : null,
    };
  });
const gearPage = await shellPage(TB_SNAPSHOT);
const gearMobile = await gearOf(gearPage);
await gearPage.locator(".topbar-right").screenshot({ path: `${OUT}/shell-topbar-gear.png` });
for (let i = 0; i < 8; i++) await gearPage.keyboard.press("Meta+=");
await gearPage.waitForTimeout(150);
const gearMobileBig = await gearOf(gearPage);
await gearPage.close();
const gearDeskPage = await b.newPage({ viewport: { width: 1100, height: 760 }, deviceScaleFactor: 2, colorScheme: "dark" });
gearDeskPage.on("pageerror", (e) => errors.push(String(e)));
await gearDeskPage.addInitScript(tauriStub, TB_SNAPSHOT);
await gearDeskPage.goto(URL_, { waitUntil: "domcontentloaded" });
await gearDeskPage.waitForSelector(".node-row", { timeout: 15000 });
const gearDesk = await gearOf(gearDeskPage);
await gearDeskPage.close();

// ---- 14b · the ask fits the window at any font (M0) ----------------------------------------
// The ask is sized in em off the chrome's scale, which ⌘+ takes up to 2.2. In a narrow window
// (Slide Over, an iPhone) that pushed Cancel off the dialog's start edge and the ✕ off its
// end, leaving only the destructive answer on screen. Now its scale is capped by the window
// (`askScale`), the footer wraps with its two answers as one unit, the title shrinks beside
// the ✕, the scrim is the VISIBLE part of the page (above the shortcuts bar or the keyboard),
// and a question taller than that scrolls its texts while its header and answers stay. Here:
// 375×812 and 600×900 iPad pages and a 390×844 iPhone, at the font's cap and at 26, each of
// the three confirms (the amber delete, the hold, the Discard) with every button — the ✕
// and both answers — wholly inside the DIALOG and the dialog inside the window.
/** The open ask: its em, whether the dialog is inside the window (or `box`, the visible
 * part), and each of its buttons inside the dialog and the window. */
const fitAsk = (pg, box = null) =>
  pg.evaluate((box) => {
    const dlg = document.querySelector('[data-modal-backdrop] [role="dialog"]');
    if (!dlg) return { open: false };
    const d = dlg.getBoundingClientRect();
    const inside = (r, o) => r.left >= o.left - 0.5 && r.right <= o.right + 0.5 && r.top >= o.top - 0.5 && r.bottom <= o.bottom + 0.5;
    const win = box ?? { left: 0, top: 0, right: innerWidth, bottom: innerHeight };
    const buttons = [...dlg.querySelectorAll("button")].map((b) => {
      const r = b.getBoundingClientRect();
      return { label: (b.getAttribute("aria-label") ?? b.textContent).trim().slice(0, 16), inDialog: inside(r, d), inWindow: inside(r, win) };
    });
    const texts = dlg.querySelector(".ask-texts, .sds-confirm-col > .sds-confirm-text");
    return {
      open: true,
      em: parseFloat(getComputedStyle(dlg.parentElement).fontSize),
      dialog: inside(d, win),
      w: Math.round(d.width),
      h: Math.round(d.height),
      buttons,
      fits: buttons.length >= 3 && buttons.every((b) => b.inDialog && b.inWindow),
      textsScroll: texts ? texts.scrollHeight > texts.clientHeight + 1 : null,
    };
  }, box);
/** ⌘+ until the font stops growing (its cap), or ⌘0 then ⌘+ to `size`. */
const fitFont = async (pg, size) => {
  await pg.keyboard.press("Meta+0");
  for (let i = 0; i < (size === "cap" ? 30 : size - 14); i++) await pg.keyboard.press("Meta+=");
  await pg.waitForTimeout(150);
};
const fitOpenSheet = async (pg) => {
  await pg.evaluate(() => window.__PF_QA_EVENT("templates-menu-action", { action: "edit-New-Feature-Discuss-Plan" }));
  await pg.waitForSelector(".tpl-sheet");
  await pg.waitForTimeout(150);
};
const fitCases = [];
for (const sz of [
  { w: 375, h: 812, idiom: "pad" },
  { w: 390, h: 844, idiom: "phone" },
  { w: 600, h: 900, idiom: "pad" },
]) {
  const pg = await shellPage(SW_SNAPSHOT, { width: sz.w, height: sz.h, idiom: sz.idiom });
  await pg.waitForTimeout(200);
  for (const font of ["cap", 26]) {
    await fitFont(pg, font);
    // M0's menu half: the Templates menu and a row's ⋯, inside the window less 8px a side.
    await pg.locator('.topbar-right .bar-btn[aria-label="Templates"]').click();
    await pg.waitForTimeout(250);
    const tplMenu = await menuLook(pg);
    await pg.keyboard.press("Escape");
    await pg.waitForTimeout(250);
    await pg.locator('.node-row[data-node-id="sw3"] .row-action[aria-label="Node menu"]').first().click();
    await pg.waitForTimeout(250);
    const rowMenu = await menuLook(pg);
    if (sz.w === 375 && font === "cap") await pg.screenshot({ path: `${OUT}/shell-menu-fit-375.png` });
    await pg.keyboard.press("Escape");
    await pg.waitForTimeout(250);
    const menusIn = [tplMenu, rowMenu].every((m) => m.open && m.rect.left >= 8 - 0.5 && m.rect.right <= sz.w - 8 + 0.5);
    // The amber delete (⋯ ▸ Delete on 10 nested).
    await pg.evaluate(() => window.__PF_QA_EVENT("row-menu-action", { action: "delete", node: "swbig" }));
    await pg.waitForTimeout(250);
    const amber = await fitAsk(pg);
    if (sz.w === 375 && font === "cap") await pg.screenshot({ path: `${OUT}/shell-ask-fit-375-amber.png` });
    await pg.keyboard.press("Escape");
    await pg.waitForTimeout(500);
    // The hold (a template's Delete…), then a quick click on it: the hint revealed.
    await fitOpenSheet(pg);
    await pg.locator(".tpl-btn-danger").click();
    await pg.waitForTimeout(250);
    const hold = await fitAsk(pg);
    await pg.locator("button.sds-hold").click();
    await pg.waitForTimeout(200);
    const hint = await pg.evaluate(() => {
      const h = document.querySelector(".ask-hold-hint-label").getBoundingClientRect();
      const c = document.querySelector("[data-ask-cancel]").getBoundingClientRect();
      const d = document.querySelector('[data-modal-backdrop] [role="dialog"]').getBoundingClientRect();
      const apart = h.right <= c.left + 0.5 || h.bottom <= c.top + 0.5 || h.top >= c.bottom - 0.5;
      return { shown: getComputedStyle(document.querySelector(".ask-hold-hint-label")).visibility === "visible", apart, inDialog: h.left >= d.left - 0.5 && h.right <= d.right + 0.5 };
    });
    if (sz.w === 375 && font === "cap") await pg.screenshot({ path: `${OUT}/shell-ask-fit-375-hold.png` });
    await pg.keyboard.press("Escape");
    await pg.waitForTimeout(500);
    // The Discard (the sheet edited, then Escape).
    await pg.locator(".tpl-name").click();
    await pg.keyboard.press("End");
    await pg.keyboard.type(" x");
    await pg.keyboard.press("Escape");
    await pg.waitForTimeout(250);
    const discard = await fitAsk(pg);
    await pg.click("[data-ask-confirm]");
    await pg.waitForTimeout(500);
    fitCases.push({ size: `${sz.w}x${sz.h}-${sz.idiom}`, font, menus: { tpl: tplMenu.open ? [tplMenu.rect.left, tplMenu.rect.right, tplMenu.font] : null, row: rowMenu.open ? [rowMenu.rect.left, rowMenu.rect.right, rowMenu.font] : null, inside: menusIn }, amber, hold, hint, discard, sheetGone: (await pg.locator(".tpl-sheet").count()) === 0 });
  }
  await pg.close();
}
// The visible part of the page: a keyboard (or the shortcuts bar) leaves 450 of 800 visible —
// the ask stays in those 450; and a visible box too short for the whole question (300 at the
// font's cap, 375 wide) scrolls its texts and keeps every button on screen.
const fitVv = async (w, h, vvH, font) => {
  const pg = await shellPage(SW_SNAPSHOT, { width: w, height: h });
  await pg.waitForTimeout(200);
  if (font) await fitFont(pg, font);
  await pg.evaluate((vvH) => {
    const fake = Object.assign(new EventTarget(), { offsetLeft: 0, offsetTop: 0, pageLeft: 0, pageTop: 0, width: innerWidth, height: vvH, scale: 1 });
    Object.defineProperty(window, "visualViewport", { configurable: true, value: fake });
    window.dispatchEvent(new Event("resize"));
  }, vvH);
  await pg.waitForTimeout(250);
  await pg.evaluate(() => window.__PF_QA_EVENT("row-menu-action", { action: "delete", node: "swbig" }));
  await pg.waitForTimeout(250);
  const look = await fitAsk(pg, { left: 0, top: 0, right: w, bottom: vvH });
  const scrimH = await pg.evaluate(() => Math.round(document.querySelector("[data-modal-backdrop]").getBoundingClientRect().height));
  await pg.close();
  return { ...look, scrimH };
};
const fitKeyboard = await fitVv(1024, 800, 450, null);
const fitShort = await fitVv(375, 812, 300, "cap");
// attack-p2-1 m2: a row's ⋯ just above where the keyboard starts (450 of 800 visible) opens
// within the visible 450 — upward, where below there is no room above the keyboard (with
// innerHeight it would open downward under it) — and the visible box changing size closes it.
const fitVvMenu = await (async () => {
  const pg = await shellPage(SW_SNAPSHOT, { width: 1024, height: 800 });
  await pg.waitForTimeout(200);
  await pg.evaluate(() => {
    const fake = Object.assign(new EventTarget(), { offsetLeft: 0, offsetTop: 0, pageLeft: 0, pageTop: 0, width: innerWidth, height: 450, scale: 1 });
    Object.defineProperty(window, "visualViewport", { configurable: true, value: fake });
    window.dispatchEvent(new Event("resize"));
  });
  await pg.waitForTimeout(250);
  // The row whose ⋯ sits lowest while still 20–110px above the keyboard's edge.
  const id = await pg.evaluate(() => {
    let best = null;
    for (const b of document.querySelectorAll('.node-row[data-node-id] .row-action[aria-label="Node menu"]')) {
      const r = b.getBoundingClientRect();
      if (r.bottom <= 430 && r.bottom >= 340 && (!best || r.bottom > best.bottom)) best = { bottom: r.bottom, id: b.closest(".node-row").dataset.nodeId };
    }
    return best?.id ?? null;
  });
  if (!id) {
    await pg.close();
    return { id: null };
  }
  await pg.locator(`.node-row[data-node-id="${id}"] .row-action[aria-label="Node menu"]`).first().click();
  await pg.waitForTimeout(250);
  const look = await menuLook(pg);
  await pg.evaluate(() => window.visualViewport.dispatchEvent(new Event("resize")));
  await pg.waitForTimeout(250);
  const afterResize = (await menuLook(pg)).open;
  await pg.close();
  return { id, open: look.open, side: look.side, rect: look.open ? [look.rect.top, look.rect.bottom] : null, inside: look.open && look.rect.top >= 0 && look.rect.bottom <= 450 - 8 + 0.5, afterResize };
})();

const swSummary = swSweep.map((s) => ({
  size: `${s.w}x${s.h}${s.idiom ? "-" + s.idiom : ""}`,
  sidebar: s.look.sidebar,
  width: s.look.width,
  shell: [s.look.shell.left, s.look.shell.top, s.look.shell.w, s.look.shell.h],
  outline: [s.look.outline.left, s.look.outline.top, s.look.outline.w],
  scrollW: s.look.scrollW,
  bar: [s.look.bar.padLeft, s.look.bar.padRight],
  tpl: s.tpl.open ? [s.tpl.rect.left, s.tpl.rect.right] : null,
  row: s.row.open ? [s.row.rect.left, s.row.rect.right, s.row.side] : null,
  ask: s.ask.open ? s.ask.w : null,
  settings: s.settings.open ? [s.settings.rect.left, s.settings.rect.right] : null,
}));

const shellChecks = [
  ["shell: a mobile page reads its stamps — platform mobile, idiom pad — and is regular at 1024", shellStamps.platform === "mobile" && shellStamps.idiom === "pad" && shellStamps.width === "regular"],
  ["shell: data-width follows a live resize at the ±1 boundary — 699 compact, 700 regular, back to regular", shellAt699 === "compact" && shellAt700 === "regular" && shellBack === "regular"],
  ["shell: an iPhone (data-idiom phone) is compact even at 1100", shellPhone.idiom === "phone" && shellPhone.width === "compact"],
  ["shell: the desktop page carries none of the new stamps (no data-width, data-pointer, data-idiom)", shellDesktop.platform === null && shellDesktop.width === null && shellDesktop.pointer === null && shellDesktop.idiom === null],
  ["shell: the pointer watch seeds data-pointer as mouse (a fine pointer)", shellPointer.initial === "mouse" && shellStamps.pointer === "mouse"],
  ["shell: a touch pointerdown is only RECORDED — a later capture listener and the stamp still read mouse; nothing cancels it", shellPointer.inDown === "mouse" && shellPointer.afterDown === "mouse" && shellPointer.afterUp === "mouse" && !shellPointer.downPrevented],
  ["shell: …and the kind is published two frames after its pointerup (touch), or its pointercancel (pen)", shellPointer.afterFrames === "touch" && shellPointer.afterPenCancel === "pen"],
  ["shell: a mouse click brings it back to mouse", shellPointer.afterMouse === "mouse"],
  // The in-app confirm (C5b).
  ["ask: ⋯ ▸ Delete on 10+ nested asks IN-APP — a dialog (role=dialog, aria-modal) named by its title — never through the dialog plugin", askDeleteLook.open && askDeleteLook.role === "dialog" && askDeleteLook.modal === "true" && askDeleteLook.title === "Delete" && askPluginCalls === 0],
  ["ask: …showing what goes, then the question", JSON.stringify(askDeleteLook.texts) === JSON.stringify(["“A big parent”", "Delete this node and its 11 nested items? (⌘Z undoes)"])],
  ["ask: …Cancel first, then the Action Buttons' delete button in AMBER (⌘Z undoes it)", JSON.stringify(askDeleteLook.buttons.map((x) => x.label)) === '["Cancel","Delete"]' && askDeleteLook.buttons[1].cls.includes("sds-btn-delete-undoable") && askDeleteLook.buttons[1].color === "rgb(255, 195, 107)"],
  ["ask: each button is padded 16px on all four sides round its trimmed label (equal ink); header and body 20px, scrim 16px; z 75", askEqualPads(askDeleteLook) && askEqualInsets(askDeleteLook) && askDeleteLook.buttons.every((x) => x.pad[0] === "16px") && askDeleteLook.headPad.every((v) => v === "20px") && askDeleteLook.bodyPad.every((v) => v === "20px") && askDeleteLook.scrimPad.every((v) => v === "16px") && askDeleteLook.z === "75"],
  ["ask: while it is up, Tab and a typed letter are swallowed — nothing indents behind it, nothing is typed, the caret stays in its row (attack-p2-1 M2)", askCaretBefore.editor && askKeys.indents === 0 && askKeys.setTexts === 0 && askKeys.text === "Keep the caret here" && askKeys.still && askKeys.active.editor && (askKeys.active.row ?? "").includes("Keep the caret here")],
  ["ask: Escape closes it, deletes nothing, and the row editor behind keeps the caret", !askAfterEscape.open && askAfterEscape.deletes === 0 && askAfterEscape.active.editor && (askAfterEscape.active.row ?? "").includes("Keep the caret here")],
  ["ask: Cancel deletes nothing, and pressing it never takes the caret", !askAfterCancel.open && askAfterCancel.deletes === 0 && askAfterCancel.active.editor],
  ["ask: a press and release on the scrim answers no", !askAfterScrim.open && askAfterScrim.deletes === 0],
  ["ask: Delete deletes the subtree, once", !askAfterConfirm.open && askAfterConfirm.deletes === 1 && askAfterConfirm.args[0]?.node === "ak1"],
  ["ask: the template sheet's Discard is the Confirm Modal — Cancel, then a green Discard — each padded 16px all round", askDiscardLook.title === "Discard Changes" && JSON.stringify(askDiscardLook.buttons.map((x) => x.label)) === '["Cancel","Discard"]' && askDiscardLook.buttons[1].bg === "rgba(6, 255, 154, 0.8)" && askEqualPads(askDiscardLook) && askEqualInsets(askDiscardLook) && askDiscardLook.buttons.every((x) => x.pad[0] === "16px")],
  ["ask: Escape over the template sheet closes ONLY the ask — the sheet stays; asked again, Discard closes it", !askDiscardEscape.ask && askDiscardEscape.sheet && askDiscardAgain && !askDiscarded.ask && !askDiscarded.sheet],
  ["ask: a template's Delete (nothing undoes it) is a HOLD — red, idle, its hint hidden — padded 12px all round, its label 12px from top and bottom and centred in a box as wide as its widest state; its Cancel the hold's 12px all round (the Design System's demo footer, P2)", askHoldLook.title === "Delete Template" && askHoldLook.hold?.shape === "hold" && askHoldLook.hold.state === "idle" && askHoldLook.hint === "hidden" && askHoldLook.buttons[1]?.color === "rgb(255, 143, 143)" && askHoldLook.buttons[1].pad.every((v) => v === "12px") && Math.abs(askHoldLook.buttons[1].insets[0] - 12) <= 0.5 && Math.abs(askHoldLook.buttons[1].insets[2] - 12) <= 0.5 && Math.abs(askHoldLook.buttons[1].insets[1] - askHoldLook.buttons[1].insets[3]) <= 1 && askHoldLook.buttons[0].pad.every((v) => v === "12px") && askHoldLook.buttons[0].insets.every((v) => Math.abs(v - 12) <= 0.5)],
  ["ask: …the hold's Cancel hover arrives INSTANTLY (0s hovered) and fades out over 200ms, ink at 5%; the hint a quiet 11px caption at ink 40% (P2)", askHoldCancelHover.rest === "0.2s, 0.2s" && askHoldCancelHover.hover.split(", ").every((d) => d === "0s") && askHoldCancelHover.left === "0.2s, 0.2s" && askHoldCancelHover.bg === "rgba(255, 255, 255, 0.05)" && askHoldLook.hintLook?.font === "11px" && askHoldLook.hintLook.color === "rgba(255, 255, 255, 0.4)"],
  ["ask: while it is up, a paste and a cut on the row editor behind it — the iPad menu bar's Edit ▸ Paste / Cut — are swallowed: nothing set, the text whole (M2)", askAfterClip.paste && askAfterClip.cut && askAfterClip.setTexts === 0 && askAfterClip.text === "Keep the caret here" && askAfterClip.still],
  ["ask: …and the template draft behind the Discard ask takes no paste (M2)", askDraftPaste.same && !askDraftPaste.pasted],
  ["ask: a double click on Delete deletes once — the second press lands on the catcher, not the outline, and the catcher is gone 400ms later (M1)", JSON.stringify(askDblDelete.downs) === '["ask","guard"]' && JSON.stringify(askDblDelete.calls) === '["delete_node"]' && !askDblDelete.open && askDblDelete.guardUp && askDblDelete.guardGone],
  ["ask: …and a double click on Cancel deletes nothing, its second press caught too, and the caret stays in its row (M1)", JSON.stringify(askDblCancel.downs) === '["ask","guard"]' && askDblCancel.calls.length === 0 && !askDblCancel.open && askDblCancel.guardGone && askDblCancel.active.editor && (askDblCancel.active.row ?? "").includes("Keep the caret here")],
  ["ask: a quick click on the hold deletes nothing and reveals \"Hold down button\"", askHoldClick.deletes === 0 && askHoldClick.look.open && askHoldClick.look.hint === "visible"],
  ["ask: a hold dragged off the button before the countdown ends is cancelled — nothing deleted", askHoldDragged.deletes === 0 && askHoldDragged.look.open && askHoldDragged.look.hold?.state === "idle"],
  ["ask: held, it counts down (2 after a second) while the sweep fills", askHoldMid?.state === "2" && askHoldMid.sweep > 0],
  ["ask: …and held to the end it deletes the template, once, and the sheet closes", !askHoldDone.ask && JSON.stringify(askHoldDone.deletes) === '["New-Feature-Discuss-Plan"]' && !askHoldDone.sheet],
  ["ask: the desktop still asks its native alert, and has no in-app ask", askDesktop.asked === 1 && !askDesktop.inApp && askDesktop.deletes === 0],
  ["ask: it rides ⌘+/⌘− — at scale 1.5 (font 21) its em is 24px: each confirm's dialog 28em (672 wide), the scrim 24px, header and body 30px all round; the amber delete's and the Discard's answers 24px on all four sides round equal label insets; the hold and its Cancel 18px (0.75em) (T0, attack-p2-0 M2)", ["del", "discard", "hold"].every((k) => askScaled[k].look.open && askScaled[k].box?.em === "24px" && askScaled[k].box.maxW === "672px" && askScaled[k].box.w === Math.min(672, askScaled[k].box.iw - 48) && askScaled[k].look.scrimPad.every((v) => v === "24px") && askScaled[k].look.headPad?.every((v) => v === "30px") && askScaled[k].look.bodyPad?.every((v) => v === "30px") && askEqualPads(askScaled[k].look)) && askEqualInsets(askScaled.del.look) && askEqualInsets(askScaled.discard.look) && JSON.stringify(askScaled.del.look.buttons.map((x) => [x.label, x.pad[0]])) === '[["Cancel","24px"],["Delete","24px"]]' && JSON.stringify(askScaled.discard.look.buttons.map((x) => [x.label, x.pad[0]])) === '[["Cancel","24px"],["Discard","24px"]]' && askScaled.hold.look.buttons.length === 2 && askScaled.hold.look.buttons.every((x) => x.pad[0] === "18px")],
  // The in-app menus (C5a).
  ["menu: ⋯ on a bullet opens the in-app menu — Zoom In, Copy, Select (Phase 12.3), a divider, Delete in amber — asked of row_menu_spec once, never the native popup (Q2.24)", mBullet.open && mRowsOf(mBullet) === '["Zoom In","Copy","Select","—","Delete"]' && mBullet.tones.at(-1) === "ram-tone-warning" && mBullet.colors.at(-1) === "rgb(255, 195, 107)" && JSON.stringify(mBulletSpec) === '[{"node":"mb1"}]' && mBulletNative === 0],
  ["menu: a second click on the same ⋯ closes it (Q2.34)", !mToggled],
  ["menu: a prompt with children and two templates — its copies, Select (Phase 12.3), then the templates as a divider-led run with raw names, then Delete (Q2.25)", mRowsOf(mPrompt) === JSON.stringify(["Zoom In", "Copy Markdown", "Copy Raw", "Copy Subtree", "Select", "—", "New Feature: Discuss & Plan", "Other", "—", "Delete"])],
  ["menu: a line — Select (Phase 12.3), then Delete set off (Q2.26)", mRowsOf(mLine) === '["Select","—","Delete"]'],
  ["menu: Templates — the templates, a divider, New Template…; pinned to the button's right edge; templates_menu_spec, no native popup (Q2.27)", mRowsOf(mTpl) === JSON.stringify(["New Feature: Discuss & Plan", "Other", "—", "New Template…"]) && Math.abs(mTpl.rect.right - (mTplRect.x + mTplRect.width)) <= 1 && mTplCalls.spec === 1 && mTplCalls.native === 0],
  ["menu: …and New Template… opens the editor on a new template", mTplOpened === "New Template"],
  ["menu: the look — rows padded 8px on all four sides round a trimmed 12px label (equal ink), the scroller 4px all round, no border, no outline, the popover fill, the tail on the top edge of a menu below its button; 208 wide at scale 1 (Q2.39)", mBullet.itemPad.every((v) => v === "8px") && mBullet.labelFont === "12px" && mBullet.labelH > 7 && mBullet.labelH < 10 && Math.abs(mBullet.itemH - (16 + mBullet.labelH)) <= 1 && Math.abs(mBullet.labelInsets[0] - 8) <= 0.6 && Math.abs(mBullet.labelInsets[1] + 8) <= 0.6 && mBullet.scrollerPad.every((v) => v === "4px") && mBullet.border === "0px" && mBullet.outline === "none" && mBullet.fill === "rgba(30, 30, 36, 0.97)" && mBullet.side === "below" && mBullet.tail && Math.abs(mBullet.tail.top + (mBullet.tail.bottom - mBullet.tail.top) / 2 - mBullet.rect.top) <= 1 && mBullet.rect.width === 208 && mBullet.font === "16px"],
  ["menu: hover arrives INSTANTLY (0s while hovered) and fades out over 200ms (un-hovered), ink at 5% (Q2.40, PromptFlow's house rule)", mRest.dur.split(", ").every((d) => d === "0.2s") && mHover.dur.split(", ").every((d) => d === "0s") && mLeft.dur.split(", ").every((d) => d === "0.2s") && mHover.bg === "rgba(255, 255, 255, 0.05)" && mRest.bg === "rgba(0, 0, 0, 0)"],
  ["menu: under reduced motion the fade goes, the highlight stays", mReduced.split(", ").every((d) => d === "0s") && mReducedHover === "rgba(255, 255, 255, 0.05)"],
  ["menu: iPadOS's fake (−1, −1) press on <html> leaves the menu open and the caret in its row — its mousedown prevented, its pointerdown never (attack-p2-1 M1)", mAfterPhantom.open && mAfterPhantom.active.editor && mAfterPhantom.active.node === "mb1" && mPhantom.mousePrevented && !mPhantom.pointerPrevented],
  ["menu: …and the next click on an item still runs it", mCopied.length === 1 && !mAfterCopy.open],
  ["menu: Copy writes the subtree INSIDE the item's click (window.event is the click), so iOS's user activation holds (Q2.29)", mCopied[0]?.text === "- Copy me\n  - and my child" && mCopied[0].inClick === true],
  ["menu: …and a prompt's Copy Markdown (its bold as **…**), Copy Raw (the bare text) and Copy Subtree (the bulleted subtree) each write once, INSIDE the item's click (T1, Q2.29)", JSON.stringify(mPromptCopies) === JSON.stringify([[{ text: "A **prompt** with children", inClick: true }], [{ text: "A prompt with children", inClick: true }], [{ text: "- A prompt with children\n  - the prompt's child", inClick: true }]])],
  ["menu: Escape closes it, and reaches no row handler — the caret and its text stay (Q2.31)", !mAfterEsc.look.open && mAfterEsc.look.active.editor && mAfterEsc.look.active.node === "mb1" && mAfterEsc.text === mEscBefore],
  ["menu: while it closes it is inert and hidden — pointer-events none, aria-hidden (Q2.33)", mClosing.open && mClosing.pointer === "none" && mClosing.ariaHidden === "true"],
  ["menu: any other key closes it and goes on to the editor (Q2.38)", !mAfterKey.look.open && mAfterKey.text === "A bulletq"],
  ["menu: an outside press, a scroll of the outline and a resize each close it (Q2.32)", !mOutside && !mScrolled && !mResized],
  ["menu: a two-finger click on a row's text opens THAT row's menu, its tail on the click, the system menu prevented — and the caret in another row stays (Q2.35)", mCtx.look.open && mCtx.spec?.node === "mp1" && mRowsOf(mCtx.look) === JSON.stringify(["Zoom In", "Copy Markdown", "Copy Raw", "Copy Subtree", "Select", "—", "New Feature: Discuss & Plan", "Other", "—", "Delete"]) && Math.abs(mCtx.look.tail.cx - mCtxAt.x) <= 1 && mCtx.prevented === true && mCtx.look.active.editor && mCtx.look.active.node === "mb1"],
  ["menu: …inside the live editor it is left to the system's edit menu — no in-app menu, nothing prevented (Q2.36)", !mCtxEditor.open && mCtxEditor.prevented === false],
  ["menu: a live node selection ends as the menu opens; Escape then closes the menu and nothing else (Q2.37)", mSelBefore === 2 && mSelAtOpen.open && mSelAtOpen.selected === 0 && !mSelEsc.open && mSelEsc.calls === 0],
  ["menu: an EMPTY prompt with the caret in it — ⋯ ▸ a template fills it, once; no prune; the editor still on it (Q2.28)", mEmptyMenu.open && JSON.stringify(mApplied.apply) === '[{"node":"mp2","template":"New-Feature-Discuss-Plan"}]' && mApplied.deletes === 0 && mApplied.editor],
  ["menu: ⋯ ▸ Delete on 10+ nested asks in-app; Cancel deletes nothing; Delete deletes it once (Q2.30)", mAsk === "Delete this node and its 10 nested items? (⌘Z undoes)" && mAskCancel === 0 && JSON.stringify(mAskDone) === '["mbig"]'],
  ["menu: both menus ride ⌘+/⌘− — at scale 1.5 the panel is 312 wide at 24px, its rows padded 12px all round (attack-p2-0 M2)", mScaled.rect.width === 312 && mScaled.font === "24px" && mScaled.itemPad.every((v) => v === "12px") && mScaledTpl.rect.width === 312 && mScaledTpl.itemPad.every((v) => v === "12px")],
  ["menu: the sync popover ignores the fake press too (attack-p2-1 M1)", mPopOpen && mPopAfterPhantom],
  ["menu: mobile never pops a native menu", mNative.row === 0 && mNative.tpl === 0],
  // ⌘Z (C6).
  ["undo: on mobile with nothing focused, ⌘Z undoes and ⇧⌘Z redoes the store — the page's keys, the menu bar's items carrying none (Q2.45)", zKeys.undo === 1 && zKeys.redo === 1 && zKeys.focused === "BODY"],
  ["undo: the iPad menu bar's Edit ▸ Undo / Redo reach the page and undo / redo the store — refused while a question or the template sheet is up, and working again once it is gone (M2)", zmFree.undo === 1 && zmFree.redo === 1 && zmAsk.undo === 1 && zmAsk.redo === 1 && zmSheet.undo === 1 && zmSheet.redo === 1 && !zmAfter.sheet && zmAfter.undo === 2],
  // The TopBar (C7).
  ["topbar: on mobile the strip's left inset is its right one — 14px both sides — with no window controls measured (Q2.6)", tbPlain.padLeft === "14px" && tbPlain.padRight === "14px" && tbPlain.wcLeft === "0px" && tbAskedAtLoad === 1],
  ["topbar: the iPadOS window controls measured at 72px — the strip clears them and ‹ starts past them (Q2.7)", tbWc.padLeft === "72px" && tbWc.padRight === "14px" && tbWc.wcLeft === "72px" && tbWc.backLeft >= 72 && tbWcAsked === 1],
  ["topbar: a resize asks again ONCE it settles — a burst of three, one question — and the new answer lands (Q2.7, attack-p2-1 m6)", tbWcMidBurst === tbWcAsked && tbWcAfter.asked === tbWcAsked + 1 && tbWcAfter.look.padLeft === "14px" && tbWcAfter.look.wcLeft === "0px"],
  ["topbar: no drag region on mobile — not the strip, not the template sheet's (Q2.8)", tbPlain.dragRegions === 0 && tbPlain.barDrag === null && tbSheet.dragRegions === 0 && tbSheet.stripDrag === null],
  // (No "no window drag" clause: only tauri's drag.js asks for one, and qa never loads it, so
  // the clause could not fail — T9. That no drag can start is Q2.8's: there is no region.)
  ["topbar: a press on the bare strip keeps the caret in its (empty) row — nothing pruned (Q2.9)", tbCaretBefore.node === "tb2" && (tbCaretBefore.cls ?? "").includes("node-editor") && tbAfterBar.active.node === "tb2" && (tbAfterBar.active.cls ?? "").includes("node-editor") && tbAfterBar.deletes === 0],
  ["topbar: …and a press on the template sheet's strip keeps the caret in the template's name, the sheet open (attack-p2-1 m10)", (tbStripBefore.cls ?? "").includes("tpl-name") && (tbAfterStrip.active.cls ?? "").includes("tpl-name") && tbAfterStrip.sheet],
  ["topbar: the mobile focus button names the PANE — Show / Hide focus pane (⌥⇧F) — and draws the sidebar it is at 1024 (Q2.11)", tbPlain.focus?.label === "Focus pane" && tbPlain.focus.title === "Show focus pane (⌥⇧F)" && tbOpen.focus?.title === "Hide focus pane (⌥⇧F)" && tbPlain.focus.glyph === "4.1x10.8"],
  ["topbar: the desktop keeps 84px for the traffic lights, its deep drag region, the sheet strip's region, its focus SIDEBAR words, and never asks for window controls (Q2.10)", tbDeskLook.padLeft === "84px" && tbDeskLook.padRight === "14px" && tbDeskLook.barDrag === "deep" && tbDeskLook.focus?.label === "Focus sidebar" && tbDeskLook.focus.title === "Show focus sidebar (⌥⇧F)" && tbDeskLook.focus.glyph === "4.1x10.8" && tbDeskSheet.stripDrag === "true" && tbDeskLook.wcLeft === "" && tbDeskAsked === 0],
  // The focus pane placed by width (C8).
  ["dock: at 1024 the pane is the sidebar — opened, 280 wide, the outline beside it at 280 (Q2.12)", plRest.sidebar && !plRest.open && plWide.sidebar && plWide.open && plWide.shell.w === 280 && plWide.outline.left === 280],
  ["dock: at 699 it is the top strip — under the TopBar, the outline under it; the switch frame wears .no-anim, gone two frames later (Q2.13)", !plNarrow.sidebar && plNarrow.open && plNarrow.shell.top === plNarrow.topbarBottom && plNarrow.topbarBottom === 44 && plNarrow.outline.top === plNarrow.shell.bottom && plNoAnimSeen[0] === true && plNoAnimAfter === false],
  ["dock: the ±1 boundary, live — 700 the sidebar, 699 the strip (Q2.14)", plAt700.sidebar && !plAt699.sidebar],
  ["dock: back at 1024 the sidebar again, still open, and the caret never left its row through every switch (Q2.15)", plBack.sidebar && plBack.open && plBack.shell.w === 280 && plCaret === "pl3" && plNarrow.editorRow === "pl3" && plAt700.editorRow === "pl3" && plBack.editorRow === "pl3"],
  ["dock: the mobile focus button draws the dock the pane is in — the sidebar at 1024, the strip at 699 (Q2.11)", plWide.glyph === "4.1x10.8" && plNarrow.glyph === "10.8x4.1" && plNarrow.button?.label === "Focus pane" && plNarrow.button.title === "Hide focus pane (⌥⇧F)"],
  ["dock: mobile never persists the dock — no stored window state names a layout", plStored.length > 0 && plStored.every((o) => !("focusPaneLayout" in o))],
  ["dock: mobile ignores pf.focusDockSwitcher and a persisted top dock — the sidebar at 1024, no ★, no switcher (Q2.16)", plSw.sidebar && plSw.open && plSw.stars === 0 && plSw.switchers === 0 && plSw.button?.label === "Focus pane"],
  ["dock: an iPhone is the top strip even at 1100 (Q2.17)", !plPh.sidebar && plPh.open && plPh.glyph === "10.8x4.1"],
  ["dock: a sidebar persisted 640 wide never squeezes the outline under 420 — 340 at 760, 280 at 700, all 640 at 1600 (Q2.19)", plCap760.sidebar && plCap760.shell.w <= 340 && plCap760.outline.w >= 420 && plCap700.shell.w === 280 && plCap700.outline.w === 420 && plCap1600.shell.w === 640],
  ["dock: the desktop at 700 wide is the sidebar, as ever, and still persists it (Q2.18)", plD.sidebar && plD.open && plD.shell.w === 280 && plD.button?.label === "Focus sidebar" && plDeskStored === "sidebar"],
  ["dock: the pane is padded 18px on all four sides on every dock — mobile sidebar, mobile strip, the desktop's sidebar (Q11, the house rule)", [plWide, plNarrow, plPh, plD].every((l) => l.panePad.every((v) => v === "18px"))],
  ["dock: …its rows' ink 18px in from the top, bottom and left, their boxes where the pane's gestures measure them (6px from the top and the bottom) — on both docks and the desktop", [plWide, plD].every((l) => l.inkTop === 18 && l.inkLeft === 18 && l.firstBoxTop === 6) && plNarrow.inkTop === 18 && plNarrow.inkBottom === 18 && plNarrow.lastBoxBottom === 6 && plNarrow.inkLeft === 18],
  ["dock: …and the empty line is inset 18px on all four sides like a row (it was 10px top and bottom)", plPh.rows === 1 && plPh.inkTop === 18 && plPh.inkBottom === 18 && plPh.inkLeft === 18],
  // Settings on mobile (C9).
  ["settings: on mobile the panel is UI Style and Sync only; UI Style is Highlight color and Indent guides — no Background dim, no range, no data action (Q2.21)", stMobile.open && JSON.stringify(stMobile.sections) === '["UI Style","Sync"]' && JSON.stringify(stMobile.uiRows) === '["Highlight color","Indent guides"]' && stMobile.ranges === 0 && stMobile.dataActions.length === 0],
  ["settings: …and it stays inside a narrow window — 600×900 and 375×812 (Q2.22)", stMobile.inside && stAt600.open && stAt600.inside && stAt375.open && stAt375.inside],
  ["settings: the desktop keeps UI Style, Data and Sync, Background dim among its rows, and every data action (Q2.23)", JSON.stringify(stD.sections) === '["UI Style","Data","Sync"]' && JSON.stringify(stD.uiRows) === '["Highlight color","Indent guides","Background dim"]' && stD.ranges === 1 && stD.dataActions.length === 4],
  // The top strip's cap (C10).
  ["strip: on mobile its cap is 0.6 × (window − the 44px TopBar) — 699×1366 and 699×800 — and fourteen pins fill it to exactly that (Q2.20)", [vhTall, vhShort].every((l) => !l.sidebar && l.open && Math.abs(vhPx(l.maxH) - vhCap(l)) <= 0.5 && Math.abs(l.h - vhCap(l)) <= 0.5)],
  ["strip: …the same basis as the drag clamp: 0.6 × the body's own height", [vhTall, vhShort].every((l) => Math.abs(vhPx(l.maxH) - 0.6 * l.bodyH) <= 0.5)],
  ["strip: a mobile SIDEBAR is uncapped — the body's full height at 1024×1366 and at 1032×700 (attack-p2-0 M1)", [vhSideTall, vhSideShort].every((l) => l.sidebar && l.open && l.maxH === "none" && Math.abs(l.h - l.bodyH) <= 0.5)],
  ["strip: the desktop's strip (switcher on) keeps 60vh of the window, and its sidebar none (Q2.20, D)", !vhD.sidebar && vhD.open && Math.abs(vhPx(vhD.maxH) - 0.6 * vhD.innerH) <= 0.5 && vhDS.sidebar && vhDS.maxH === "none" && Math.abs(vhDS.h - vhDS.bodyH) <= 0.5],
  // ⌘N (C11).
  ["⌘N: on mobile it makes no node, types nothing and asks for no window — with the caret in a row and with nothing focused (Q2.43)", nInRow.makers.length === 0 && nNothing.makers.length === 0 && nInRow.rows === nBefore.rows && nNothing.rows === nBefore.rows && nInRow.editorText === "Some text" && nInRow.setTexts === 0],
  // The iPad-size sweep (C12).
  ["sweep: every size — 1600, 1239, 907, 890 × 1148, 1032×1376, 699×1148, 600×900, 375×812 and an iPhone at 1100×800 — took the dock its width decides (the sidebar from 700 up on an iPad, the strip below and on an iPhone), the pane open, and the width stamp agrees", swSweep.length === 9 && swSweep.every((s) => s.look.platform === "mobile" && s.look.open && s.look.sidebar === swWantsSidebar(s) && s.look.width === (swWantsSidebar(s) ? "regular" : "compact"))],
  ["sweep: a sidebar is 280 wide with the outline beside it, at least 420; a strip spans the window under the TopBar with the outline under it", swSweep.every((s) => (s.look.sidebar ? s.look.shell.left === 0 && s.look.shell.w === 280 && s.look.outline.left === 280 && s.look.outline.w === s.look.iw - 280 && s.look.outline.w >= 420 : s.look.shell.left === 0 && s.look.shell.top === 44 && s.look.shell.w === s.look.iw && s.look.outline.top === s.look.shell.bottom && s.look.outline.w === s.look.iw))],
  ["sweep: nothing is wider than the window — no sideways scroll at any size", swSweep.every((s) => s.look.scrollW <= s.look.iw) && swD.scrollW <= swD.iw],
  ["sweep: the TopBar fits every size — 14px on the right, on the left 14 or the window controls' 72 (375), its three groups in order, every control inside the window", swSweep.every((s) => s.look.bar.padRight === "14px" && s.look.bar.padLeft === `${s.wc ?? 14}px` && s.look.left.left >= (s.wc ?? 14) - 0.5 && s.look.left.right <= s.look.center.left + 0.5 && s.look.center.right <= s.look.right.left + 0.5 && Math.abs(s.look.right.right - (s.look.iw - 14)) <= 0.5 && s.look.controls.every((c) => swInside(c, s.look.iw)))],
  ["sweep: the pane is padded 18px on all four sides at every size, on both docks", swSweep.every((s) => s.look.panePad.every((v) => v === "18px"))],
  ["sweep: the Templates menu opens inside the window at every size, pinned to its button's right edge", swSweep.every((s) => s.tpl.open && swInside(s.tpl.rect, s.look.iw) && Math.abs(s.tpl.rect.right - (s.tplBtn.x + s.tplBtn.width)) <= 1)],
  ["sweep: a row's ⋯ menu opens inside the window at every size, below its row", swSweep.every((s) => s.row.open && swInside(s.row.rect, s.look.iw) && s.row.side === "below" && s.row.rect.top >= 0 && s.row.rect.bottom <= s.look.ih)],
  ["ask fit: at the font's cap and at 26, in 375 and 600 iPad windows and a 390 iPhone, every confirm — the amber delete, the hold, the Discard — keeps the ✕ and both answers wholly inside the dialog, and the dialog inside the window; its em capped by the window (M0)", fitCases.length === 6 && fitCases.every((c) => [c.amber, c.hold, c.discard].every((a) => a.open && a.dialog && a.fits) && c.sheetGone) && fitCases.filter((c) => c.font === "cap" && c.size.startsWith("375")).every((c) => c.amber.em <= 375 / 17.5 + 0.01)],
  ["menu fit: at the font's cap and at 26, in 375 and 600 iPad windows and a 390 iPhone, the Templates menu and a row's ⋯ stay inside the window less 8px a side — their scale capped by it (M0)", fitCases.length === 6 && fitCases.every((c) => c.menus.inside)],
  ["menu fit: a ⋯ just above the keyboard (450 of 800 visible) opens within the visible 450 — upward — and the visible box changing size closes it (attack-p2-1 m2)", fitVvMenu.id !== null && fitVvMenu.open && fitVvMenu.side === "above" && fitVvMenu.inside && !fitVvMenu.afterResize],
  ["ask fit: …and the hold's hint, revealed, sits inside the dialog and clear of Cancel — the answers wrap as one unit (M0)", fitCases.every((c) => c.hint.shown && c.hint.apart && c.hint.inDialog)],
  ["ask fit: with a keyboard leaving 450 of 800 visible, the ask stays in the visible 450 — its scrim that tall, the dialog and every button inside it (M0, the visual viewport)", fitKeyboard.open && fitKeyboard.scrimH === 450 && fitKeyboard.dialog && fitKeyboard.fits],
  ["ask fit: a visible box too short for the whole question scrolls its texts, while the ✕ and both answers stay on screen (M0)", fitShort.open && fitShort.textsScroll === true && fitShort.dialog && fitShort.fits],
  ["sweep: the ask fits the window at every size — the dialog (448 wide, the scrim's 16px each side of it at 375: 343), its two answers and every button on screen; Escape answers no", swSweep.every((s) => s.ask.open && s.ask.w === Math.min(448, s.w - 32) && s.ask.inside && s.ask.answers === 2 && s.ask.buttonsInside && s.askGone && s.deletes === 0)],
  ["sweep: Settings opens inside the window at every size, UI Style and Sync only", swSweep.every((s) => s.settings.open && s.settings.inside && JSON.stringify(s.settings.sections) === '["UI Style","Sync"]')],
  ["sweep: the desktop's control page (1100×760) — the sidebar, 280, the outline beside it; 84px for the traffic lights; no width stamp; its Settings whole", !swD.platform && swD.width === null && swD.sidebar && swD.open && swD.shell.w === 280 && swD.outline.left === 280 && swD.bar.padLeft === "84px" && swD.bar.padRight === "14px" && swDSettings.inside && JSON.stringify(swDSettings.sections) === '["UI Style","Data","Sync"]'],
  // The page's own height (the Phase 2 check's finding).
  ["vh: mobile keeps --pf-vh at the page's own height — 1366 at load, 800 after the resize", pvLoad.pfVh === "1366px" && pvLoad.innerH === 1366 && pvResized.pfVh === "800px" && pvResized.innerH === 800],
  ["vh: the strip's cap and the template sheet read it, not 100vh — a page 500 tall where 100vh says 800: the cap 0.6 × (500 − 44), the sheet 500 − 88", Math.abs(parseFloat(pvIos.maxH) - 0.6 * (500 - 44)) <= 0.5 && Math.abs(pvIos.sheetH - (500 - 88)) <= 0.5],
  ["vh: the desktop sets no --pf-vh, and its template sheet keeps 100vh (min(760 − 88, 52em))", pvD.pfVh === "" && Math.abs(pvD.sheetH - Math.min(760 - 88, 52 * pvD.sheetEm)) <= 0.5],
  ["vh: a resize that reports a height the frame then leaves, with no resize after it, still lands — --pf-vh and the strip's cap follow the later height within the rest; the visible box's vars are kept beside it (V0)", pvLate.atResize.vh === "777px" && pvLate.after.vh === "757px" && Math.abs(parseFloat(pvLate.maxH) - 0.6 * (757 - 44)) <= 0.5 && pvLate.after.vvTop === "0px" && pvLate.after.vvH === `${pvLate.vvH}px`],
  ["gear: mobile's Settings gear is DRAWN on its neighbours' grid — the Templates icon's box exactly and its centre line, its stroke and colour — at the default font and at ⌘+ (V5); the desktop's is the bare U+2699 text it always was", [gearMobile, gearMobileBig].every((g) => g.text.length === 0 && g.svg && g.neighbour && g.svg.w === g.neighbour.w && g.svg.h === g.neighbour.h && Math.abs(g.svg.cy - g.neighbour.cy) <= 0.5 && g.svg.stroke === "1.1px" && g.svg.color === g.neighbour.color) && gearMobileBig.svg.w > gearMobile.svg.w && JSON.stringify(gearDesk.text) === '["2699"]' && gearDesk.svg === null],
  ["menu: a ⋯ still waiting for its rows (the store's lock held) is CANCELLED by a press on another row, a key, a scroll, or a second press on it — no menu ever appears late; the press's caret lands (M4, attack-p2-1 m7)", mPendPress.panels === 0 && !mPendPress.look.open && mPendPress.look.active.node === "mb2" && mPendKey === 0 && mPendScroll === 0 && mPendTwice === 0],
  ["menu: …untouched, it shows ONE inert \"Loading…\" row after 150ms, and the rows fill that same panel when they come (M4, m7)", JSON.stringify(mLoading?.rows) === '[["Loading…","true","unavailable"]]' && mFilled.look.open && mRowsOf(mFilled.look) === '["Zoom In","Copy","Select","—","Delete"]' && mFilled.same && mFilled.panels === 1],
  ["menu: …and a press elsewhere while it says \"Loading…\" closes it for good (M4)", mPendShown.panels === 1 && !mPendShown.look.open],
  ["menu: a LEFT press made while the right is held — no pointerdown on mobile, where the row's contextmenu is prevented — closes the open menu through its compat mousedown (M3)", mChord.opened && !mChord.after],
  ["menu: a row menu closes when its node is deleted under it — a sync, an undo, another window (M5)", mDeleted.opened && !mDeleted.after],
  ["menu: the ⋯ and Templates say aria-haspopup=menu, and aria-expanded true only on the trigger whose menu is up — a click opens it with no focus moved (attack-p2-1 m8)", JSON.stringify(mKb.rest) === '{"row":["menu","false"],"other":["menu","false"],"tpl":["menu","false"]}' && JSON.stringify(mKb.clicked.aria) === '{"row":["menu","true"],"other":["menu","false"],"tpl":["menu","false"]}' && mKb.clicked.focus === mKb.before && !["Zoom In", "Copy", "Delete"].includes(mKb.clicked.focus) && JSON.stringify(mKb.closed) === JSON.stringify(mKb.rest)],
  ["menu: opened from the keyboard (Enter on the focused Templates button) its first item has focus; ↓ ↓ ↓ ↑ Home End Tab ⇧Tab walk the items round the ends, never a divider, reaching nothing behind; Escape gives focus back to the button; Enter on New Template… runs it (m8)", JSON.stringify(mKb.tpl.aria.tpl) === '["menu","true"]' && mKb.tpl.focus === "New Feature: Discuss & Plan" && JSON.stringify(mKb.walk) === JSON.stringify(["Other", "New Template…", "New Feature: Discuss & Plan", "New Template…", "New Feature: Discuss & Plan", "New Template…", "New Feature: Discuss & Plan", "New Template…"]) && mKb.walkCalls === 0 && mKb.walkOpen && !mKb.escaped.open && mKb.escaped.focus === "Templates" && JSON.stringify(mKb.escaped.aria.tpl) === '["menu","false"]' && mKb.ran.sheet === "New Template" && !mKb.ran.open],
  ["menu: …and the ⋯ opened from the keyboard focuses its first item, Zoom In, and Escape gives focus back to the ⋯ (m8)", JSON.stringify(mKb.row.aria.row) === '["menu","true"]' && mKb.row.focus === "Zoom In" && mKb.rowBack === "Node menu"],
  ["menu: the desktop's ⋯ and Templates still pop the native menus at the button's bottom-left; no in-app menu, no spec read; a right-click opens nothing and prevents nothing (Q2.41)", mDesktop.row.length === 1 && mDesktop.row[0].node === "mb1" && mEq(mDesktop.row[0].x, mDeskBtnRect.x) && mEq(mDesktop.row[0].y, mDeskBtnRect.y + mDeskBtnRect.height) && mDesktop.tpl.length === 1 && mEq(mDesktop.tpl[0].x, mDeskTplRect.x) && mEq(mDesktop.tpl[0].y, mDeskTplRect.y + mDeskTplRect.height) && mDesktop.specs === 0 && !mDesktop.inApp && mDesktop.ctxPrevented === false && mDesktop.aria === 0],
];

// ---- 15. Mobile: the sync indicator and its popover (Phase 8.5) -------------------------
// On mobile the indicator is always there once the phase is known (D8.16), and a tap opens
// the popover, which follows the SPARC Design System's popover construction: placed on
// open, the tail first, no border and no outline, the grow-out-of-the-trigger motion,
// outside-pointerdown and Escape dismissal, inert while closing, 1 ms under reduced motion.
// The status is driven as the backend does it — a `sync://status` event — and the stub's
// `sync_status` answers the same, so the popover's own 2 s re-read agrees.
const POP_STATUS = { configured: true, syncing: false, lastSyncedAt: null, error: null, failures: 0, pending: 0, blockedDeletes: null, holdKills: null, holdThreshold: null, notice: null, attention: null, conflicts: 0, conflictsRev: 0 };
const pop = await mobilePage(SNAPSHOT, () => {
  window.__PF_QA_SYNC_CONFIG = { url: "http://127.0.0.1:47011", accessClientId: "", enabled: true, hasBearer: true, hasAccessSecret: false, deviceId: "d", mode: "join", phase: "joined", attention: null, canSeed: false, canPair: true, canCopyPairing: false };
});
await pop.waitForSelector(".node-row", { timeout: 15000 });
const setPopStatus = (patch) =>
  pop.evaluate(
    ([b, p]) => {
      const st = { ...b, ...p, lastSyncedAt: p.lastSyncedAt === "now" ? Date.now() : (p.lastSyncedAt ?? null) };
      window.__PF_QA_SYNC_STATUS = st;
      window.__PF_QA_EVENT("sync://status", st);
    },
    [POP_STATUS, patch],
  );
await setPopStatus({ lastSyncedAt: "now" });
await pop.waitForTimeout(100);
const indicatorClass = () => pop.evaluate(() => document.querySelector(".sync-indicator")?.className ?? null);
const popIndicatorOk = await indicatorClass();
const openPop = async () => {
  await pop.locator(".sync-indicator").click();
  await pop.waitForSelector(".sync-pop", { timeout: 3000 });
  await pop.waitForTimeout(200);
};
const popView = () =>
  pop.evaluate(() => {
    const p = document.querySelector(".sync-pop");
    if (!p) return null;
    const cs = getComputedStyle(p);
    const tail = p.querySelector(".popover-tail");
    const ts = tail ? getComputedStyle(tail) : null;
    const now = p.querySelector(".sync-pop-now");
    return {
      cls: p.className,
      state: p.querySelector(".sync-pop-state")?.textContent ?? null,
      facts: p.querySelector(".sync-pop-facts")?.textContent ?? null,
      error: p.querySelector(".sync-pop-error")?.textContent ?? null,
      hold: p.querySelector(".sync-pop-hold")?.textContent ?? null,
      rows: [...p.querySelectorAll(".sync-pop-row")].map((r) => r.textContent.trim()),
      nowDisabled: now ? now.disabled : null,
      tailFirst: p.firstElementChild === tail,
      borders: [cs.borderTopWidth, cs.borderRightWidth, cs.borderBottomWidth, cs.borderLeftWidth, ts?.borderTopWidth ?? "?", ts?.borderLeftWidth ?? "?"],
      outlines: [cs.outlineStyle, ts?.outlineStyle ?? "?"],
      pointer: cs.pointerEvents,
      ariaHidden: p.getAttribute("aria-hidden"),
      anim: cs.animationDuration,
    };
  });
await openPop();
const popOpen = await popView();
await pop.screenshot({ path: `${OUT}/15-popover-synced.png` });
const popPadSels = [".sync-pop-body", ".sync-pop .mini-btn", ".sync-pop-row", ".sync-pop-error", ".sync-pop-hold"];
const popPads = await padsOf(pop, popPadSels);
// State lines, driven by sync://status with the popover open.
const popStates = {};
for (const [name, patch] of [
  ["never", { lastSyncedAt: null }],
  ["syncing", { syncing: true, lastSyncedAt: "now" }],
  ["off", { configured: false }],
  ["error", { failures: 2, error: "the sync server is not answering", lastSyncedAt: "now" }],
  ["attention", { attention: "The server at this address is not the hub this device synced with." }],
  ["pending", { pending: 1, lastSyncedAt: "now" }],
]) {
  await setPopStatus(patch);
  await pop.waitForTimeout(80);
  popStates[name] = { ...(await popView()), indicator: await indicatorClass() };
  if (name === "error") Object.assign(popPads, await padsOf(pop, [".sync-pop-error"]));
}
// Sync Now: one invoke.
await setPopStatus({ lastSyncedAt: "now" });
await pop.waitForTimeout(80);
const syncNowBefore = await pop.evaluate(() => window.__PF_QA_CALLS.filter((c) => c.cmd === "sync_now").length);
await pop.locator(".sync-pop-now").click();
const syncNowCalls = (await pop.evaluate(() => window.__PF_QA_CALLS.filter((c) => c.cmd === "sync_now").length)) - syncNowBefore;
// The hold: its consequence, and TWO taps to send.
await setPopStatus({ lastSyncedAt: "now", blockedDeletes: 2, holdKills: 62, holdThreshold: 50, failures: 1, error: "sync paused" });
await pop.waitForTimeout(100);
const popHold = await popView();
Object.assign(popPads, await padsOf(pop, [".sync-pop-hold"]));
await pop.screenshot({ path: `${OUT}/15-popover-hold.png` });
// Every touch control at once — the hold's button, the conflicts row, Sync Now, Settings… —
// the most crowded the popover gets, so neighbouring 44 px targets would collide here if any.
await setPopStatus({ lastSyncedAt: "now", blockedDeletes: 2, holdKills: 62, holdThreshold: 50, failures: 1, error: "sync paused", conflicts: 1, conflictsRev: 2 });
await pop.waitForTimeout(100);
const popTouch = await touchOf(pop, [[".sync-pop-hold .mini-btn-danger"], [".sync-pop-row"], [".sync-pop-now"], [".sync-pop-settings"]]);
await pop.screenshot({ path: `${OUT}/15-popover-crowded.png` });
await setPopStatus({ lastSyncedAt: "now", blockedDeletes: 2, holdKills: 62, holdThreshold: 50, failures: 1, error: "sync paused" });
await pop.waitForTimeout(100);
const confirmCalls = () => pop.evaluate(() => window.__PF_QA_CALLS.filter((c) => c.cmd === "sync_confirm_mass_delete").length);
await pop.locator(".sync-pop-hold .mini-btn-danger").click();
const holdAfterOne = { calls: await confirmCalls(), label: await pop.locator(".sync-pop-hold .mini-btn-danger").textContent() };
await pop.locator(".sync-pop-hold .mini-btn-danger").click();
const holdAfterTwo = await confirmCalls();
// Row hover: instant in, a fade out — computed in both states.
await setPopStatus({ lastSyncedAt: "now", conflicts: 1, conflictsRev: 3 });
await pop.evaluate(() => (window.__PF_QA_CONFLICTS = [{ id: 31, record: "node", recordId: "n1", cause: "replaced", lostText: "kept text", lostNote: "", lostAt: 1, wonText: "now text", wonAt: 2, capturedAt: Date.now() }]));
await pop.waitForTimeout(100);
Object.assign(popPads, await padsOf(pop, [".sync-pop-row"]));
const popRowRest = await pop.evaluate(() => getComputedStyle(document.querySelector(".sync-pop-row")).transitionDuration);
await pop.locator(".sync-pop-row").hover();
await pop.waitForTimeout(50);
const popRowHover = await pop.evaluate(() => getComputedStyle(document.querySelector(".sync-pop-row")).transitionDuration);
const popWithConflicts = await popView();
// The conflicts row: the popover goes, Settings opens scrolled to the list.
await pop.locator(".sync-pop-row").click();
await pop.waitForSelector(".settings-panel", { timeout: 3000 });
await pop.waitForTimeout(400);
const popReview = await pop.evaluate(() => {
  const block = document.querySelector(".sync-conflicts-block");
  const panel = document.querySelector(".settings-panel");
  const b = block?.getBoundingClientRect();
  const pr = panel?.getBoundingClientRect();
  return { pop: !!document.querySelector(".sync-pop"), block: !!block, inView: !!(b && pr && b.top >= pr.top - 1 && b.top < pr.bottom) };
});
await pop.evaluate(() => document.querySelector(".menu-backdrop")?.click());
await pop.waitForTimeout(200);
// Dismissal: an outside pointerdown, then Escape — each closing (inert, aria-hidden), then gone.
await setPopStatus({ lastSyncedAt: "now" });
await openPop();
await pop.mouse.click(300, 900);
await pop.waitForTimeout(40);
const popClosingClick = await popView();
await pop.waitForTimeout(250);
const popGoneClick = await pop.evaluate(() => !document.querySelector(".sync-pop"));
await openPop();
await pop.keyboard.press("Escape");
await pop.waitForTimeout(40);
const popClosingEsc = await popView();
await pop.waitForTimeout(250);
const popGoneEsc = await pop.evaluate(() => !document.querySelector(".sync-pop"));
// A resize or a rotation closes it: the right-aligned indicator moves, the placed panel does
// not (the iPad turned to portrait: 1024×1366 → 1366×1024 and back).
await openPop();
const popBeforeResize = await pop.evaluate(() => !!document.querySelector(".sync-pop"));
await pop.setViewportSize({ width: 1366, height: 1024 });
await pop.waitForTimeout(300);
const popGoneResize = await pop.evaluate(() => !document.querySelector(".sync-pop"));
await pop.setViewportSize({ width: 1024, height: 1366 });
await pop.waitForTimeout(150);
// Reduced motion: the panel still appears and goes, for 1 ms.
await pop.emulateMedia({ reducedMotion: "reduce" });
await openPop();
const popReduced = await popView();
await pop.emulateMedia({ reducedMotion: "no-preference" });
await pop.keyboard.press("Escape");
await pop.close();
// Unpaired: the first-run page's indicator is the dim "not paired" cloud, and its popover
// offers pairing, not Sync Now.
const up = await mobilePage(EMPTY);
await up.waitForSelector(".pair-screen", { timeout: 15000 });
await up.waitForTimeout(150);
const upIndicator = await up.evaluate(() => document.querySelector(".sync-indicator")?.className ?? null);
await up.locator(".sync-indicator").click();
await up.waitForSelector(".sync-pop", { timeout: 3000 });
await up.waitForTimeout(200);
const upPop = await up.evaluate(() => ({
  state: document.querySelector(".sync-pop-state")?.textContent ?? null,
  rows: [...document.querySelectorAll(".sync-pop-row")].map((r) => r.textContent.trim()),
  now: !!document.querySelector(".sync-pop-now"),
}));
await up.close();
// No indicator while the phase is unknown (sampled through a 300 ms sync_phase), then there.
const ip = await mobilePage(SNAPSHOT, () => {
  window.__PF_QA_PHASE_DELAY = 300;
  window.__PF_QA_SYNC_CONFIG = { phase: "joined" };
});
const indicatorEarly = await ip.evaluate(
  () =>
    new Promise((resolve) => {
      const t0 = performance.now();
      let early = false;
      const tick = () => {
        const el = document.querySelector(".sync-indicator");
        if (el && performance.now() - t0 < 200) early = true;
        if (performance.now() - t0 < 900) requestAnimationFrame(tick);
        else resolve({ early, late: !!document.querySelector(".sync-indicator") });
      };
      tick();
    }),
);
await ip.close();

const zeroBorders = (v) => v && v.borders.every((w) => w === "0px") && v.outlines.every((o) => o === "none");
const popChecks = [
  ["popover: on mobile the indicator is there when synced — a quiet cloud", /sync-indicator-ok/.test(popIndicatorOk ?? "")],
  ["popover: …the dim 'not paired' cloud on a first run, whose popover offers pairing and no Sync Now", /sync-indicator-unpaired/.test(upIndicator ?? "") && upPop.state === "Not paired" && upPop.rows.includes("Pair this device…") && !upPop.now],
  ["popover: …absent while the phase is still unknown, there once it is", !indicatorEarly.early && indicatorEarly.late],
  ["popover: a tap opens it growing down out of the indicator, the tail its first child", /popover-in-below-right/.test(popOpen?.cls ?? "") && popOpen.tailFirst],
  ["popover: no border and no outline on the panel or the tail (computed)", zeroBorders(popOpen)],
  ["popover: synced — 'Synced · just now' and the last-synced fact", popOpen?.state === "Synced · just now" && /Last synced: just now/.test(popOpen.facts ?? "")],
  ["popover: never since launch / syncing / off (Sync Now disabled, the slashed dim cloud) / error (the red slashed cloud, 'Sync needs attention', the error) / attention (Stopped)", popStates.never.state === "Not synced yet since the app opened" && popStates.syncing.state === "Syncing…" && popStates.syncing.nowDisabled === true && popStates.off.state === "Sync is off" && popStates.off.nowDisabled === true && /sync-indicator-off/.test(popStates.off.indicator ?? "") && /sync-indicator-trouble/.test(popStates.error.indicator ?? "") && popStates.error.error === "the sync server is not answering" && popStates.error.state === "Sync needs attention" && popStates.attention.state === "Stopped"],
  ["popover: what is waiting to send is said", /Waiting to send 1/.test(popStates.pending.facts ?? "")],
  ["popover: Sync Now sends one sync_now", syncNowCalls === 1],
  ["popover: a hold states what it would kill and the limit, the Mac included, and the ten minutes", popHold?.state === "Held — a large delete waits for you" && /You deleted 62 nodes here, counting everything under them\./.test(popHold?.hold ?? "") && /its limit is 50/.test(popHold.hold) && /the Mac included/.test(popHold.hold) && /next 10 minutes/.test(popHold.hold)],
  ["popover: Send the deletions takes TWO taps — the first only arms it", holdAfterOne.calls === 0 && holdAfterOne.label === "Tap again to send them" && holdAfterTwo === 1],
  ["popover: the conflicts row says the count, and opens Settings scrolled to the list (the popover gone)", popWithConflicts?.rows.includes("1 kept from sync conflicts — Review") && !popReview.pop && popReview.block && popReview.inView],
  ["popover: row hover arrives instantly and fades out (computed 0.2s at rest, 0s hovered)", popRowRest === "0.2s, 0.2s" || popRowRest === "0.2s" ? popRowHover === "0s" || popRowHover === "0s, 0s" : false],
  ["popover: every padded box is padded equally on all four sides (computed)", popPadSels.every((k) => popPads[k] && new Set(popPads[k]).size === 1 && popPads[k][0] !== "0px")],
  ["popover: the touch controls look compact and equal — no box stretched past its content, the visible insets equal — and each 44 px target, edge to edge, lands on its control (hold button, conflicts row, Sync Now, Settings…, all at once)", Object.values(popTouch).length === 4 && Object.values(popTouch).every(touchOk)],
  ["popover: an outside pointerdown closes it — retracting, inert and aria-hidden — then it is gone", /popover-out-below-right/.test(popClosingClick?.cls ?? "") && popClosingClick.pointer === "none" && popClosingClick.ariaHidden === "true" && popGoneClick],
  ["popover: …and so does Escape", /popover-out-below-right/.test(popClosingEsc?.cls ?? "") && popClosingEsc.pointer === "none" && popGoneEsc],
  ["popover: …and so does a resize or rotation (the indicator moves; the placed panel would not)", popBeforeResize && popGoneResize],
  ["popover: under reduced motion it still opens, in 1 ms", popReduced?.anim === "0.001s"],
];

const pairChecksMobile = [
  ["mobile: the page IS mobile (data-platform stamped, the solid #151515 background)", mobileTook.platform === "mobile" && mobileTook.bg === "rgb(21, 21, 21)"],
  ["mobile: an empty unconfigured store opens on the pairing screen — no rows, no outline (no +), the field focused", firstRun.screen && firstRun.rows === 0 && !firstRun.outline && firstRun.title === "Pair with your Mac" && /Copy pairing code\. Then paste it here\./.test(firstRun.lede ?? "") && firstRun.focused],
  ["mobile: a paste is CANCELLED (defaultPrevented), the field stays empty, the code never in the DOM", pasted.notCancelled === false && pasted.value === "" && !pasted.inDom],
  ["mobile: …and goes straight to sync_pair {code, expected: unconfigured, confirmed: false, fromPaste: true}", pastedCall?.code === QA_GOLDEN_CODE && pastedCall.expected === "unconfigured" && pastedCall.confirmed === false && pastedCall.fromPaste === true],
  ["mobile: a TYPED code is never in the DOM (an uncontrolled field); Pair sends it (fromPaste: false) and empties the field", !typedInDom && typedCall?.code === QA_GOLDEN_CODE && typedCall.fromPaste === false && typedAfter.value === "" && !typedAfter.inDom],
  ["mobile: while the hub is asked the field says busy (aria-busy, a status line) and is NOT disabled — it keeps focus", busyView.disabled === false && busyView.ariaBusy === "true" && busyView.focused && busyView.status === "Checking the code with the hub…"],
  ["mobile: a refusal is shown verbatim (role=alert) and the field keeps focus — never disabled", refused.error === PAIR_REFUSAL && refused.role === "alert" && refused.focused && refused.disabled === false],
  ["mobile: a store with its own outline is ASKED first: both counts (grouped the locale's way), the templates, where the backup goes and that it needs a Mac — no code in the DOM, nothing more sent", /^Replace this device's 11,046 nodes and 3 prompt templates with the hub's 63 nodes and 3 templates\? Everything here is backed up first, to a pre-join backup in this app's own storage — getting it back from there needs a Mac\./.test(ask.text ?? "") && !ask.inDom && callsAtAsk === 4],
  ["mobile: …Replace and pair re-sends the SAME code, confirmed", confirmedCall?.code === QA_GOLDEN_CODE && confirmedCall.confirmed === true && confirmedCall.fromPaste === true],
  ["mobile: …and hands back the pasteboard count the PASTE was read at (the ask's pasteMark) — the paste itself carried none", askCall?.pasteMark == null && confirmedCall?.pasteMark === 17],
  ["mobile: the pairing field and Pair look compact and equal (no box stretched, the visible insets equal) and each 44 px target lands on it — a tap on the field's margin focuses it", touchOk(pairTouch[".pair-submit"]) && touchOk(pairTouch[".pair-input-hit"]) && pairMarginTap.blurred && pairMarginTap.focused],
  ["mobile: the joining card with an error is inset equally on all four sides — its last row adds none of its own", Math.abs(cardInsets.top - cardInsets.pad) <= 0.5 && Math.abs(cardInsets.bottom - cardInsets.pad) <= 0.5],
  ["mobile: every padded box of the pairing screen is padded equally on all four sides (computed)", [".pair-card", ".pair-input", ".pair-submit", ".pair-error", ".pair-ask", ".pair-ask .mini-btn"].every((k) => pairPads[k] && new Set(pairPads[k]).size === 1 && pairPads[k][0] !== "0px")],
  ["mobile: joinPending with no rows: the screen says it is fetching the hub's outline (63 nodes) — no field, no banner", joiningView.screen && joiningView.status === "Joining — fetching the hub's outline (63 nodes)…" && !joiningView.field && !joiningView.banner],
  ["mobile: …and goes away by itself when the joined outline lands — FOLDED: only the two roots render", !joinedView.screen && joinedView.rows.length === 2 && joinedView.rows[0].includes("Joined root") && joinedView.rows[1].includes("Second root")],
  ["mobile: …and the parents inside it are folded too: opening the root shows its child, not the grandchild", joinedOpened.some((t) => t.includes("Joined child")) && !joinedOpened.some((t) => t.includes("Joined grandchild"))],
  ["mobile: a device with no id yet still says 'not yet paired' (only the Mac's wording changed)", mobileNoIdFootnote === "this device: not yet paired"],
  ["mobile: Settings has no Data section and no Finder; the server is read-only, a fresh code can be pasted", !mobileSettings.sections.includes("Data") && !mobileSettings.finder && mobileSettings.server === "Server http://127.0.0.1:47011" && mobileSettings.repair && mobileSettings.fields === 0],
  ["mobile: Settings ▸ Sync's Send the deletions takes TWO taps — the first only arms it, the second sends one", mobileHoldOne.calls === 0 && mobileHoldOne.label === "Tap again to send them" && mobileHoldTwo.calls === 1 && mobileHoldTwo.label === "Send the deletions"],
  ["mobile: no pairing screen is ever painted while the phase is still unknown", flashed.shell && !flashed.seen],
  ["fold: a window that MISSED the bootstrap delta is told to reload first, then folds the JOINED outline (only its roots) — not its old ids", gapBefore.some((t) => t.includes("The old outline")) && gapAfter.snapshots >= 1 && gapAfter.answers.length >= 2 && gapAfter.answers[0].rev < gapAfter.answers.at(-1).rev && gapAfter.rows.length === 2 && gapAfter.rows[0].includes("Gap root") && gapAfter.rows[1].includes("Gap second root") && !gapAfter.markLeft],
  ["fold: a window that loads with the store's join-fold mark folds the whole outline — only the roots (the Mac too)", foldAtLoad.taken >= 1 && foldAtLoad.rows.length === 2 && foldAtLoad.rows[0].includes("Fold root") && foldAtLoad.rows[1].includes("Fold second root")],
];

// ---- 16. Pointer gestures (Phase 10) -----------------------------------------------------
// The four gestures — the glyph's drill/toggle/reorder machine, the multi-select sweep, the
// focus pane's handle and the resize grip — arm on POINTER events for a mouse, and every
// other press still reaches them through the compat mousedown. What the sections above
// already drive passes whichever path runs a gesture, so this section pins two things. Part
// A, written against the mouse code before the port and passing on both sides of it: the
// behaviour the port must keep that nothing above asserts — a drop that is RELEASED (every
// drag above Escapes first), the glide suppression around it, a block drop, a non-member
// press ending a selection, Escape during a sweep, the native text range inside one row,
// shift-click and shift-sweep, a release outside the window, :hover during a drag, the top
// dock's grip and its snap, edge auto-scroll. Part B, landing with each conversion: that the
// pointer path is the one running — a pointercancel aborts, a foreign pointerId is ignored, a
// touch arms nothing, a press no pointerdown armed still works, the pointerdown is never
// cancelled, and under a chord a press ends at its LEFT release (M1-M7). Its own pages: the
// main fixture (`xp`, whose rows the sweeps above anchor on), eighty rows for auto-scroll
// (`lp`), a focus pane with three short rows (`fq`), and a fresh copy of the main fixture for
// the chords (`cp`).
const gesture = await (async () => {
  const checks = [];
  const log = {};
  const WIN = (over = {}) => ({
    collapsed: [], hideCompleted: false, fontSize: 16, drill: null, focusPaneExpanded: false,
    focusPaneLayout: "top", focusSidebarWidth: 260, focusTopHeight: "auto", ...over,
  });
  const newPage = async (nodes, win, switcher = false) => {
    const pg = await b.newPage({ viewport: { width: 1100, height: 760 }, deviceScaleFactor: 2, colorScheme: "dark" });
    pg.on("pageerror", (e) => errors.push(String(e)));
    pg.on("console", (m) => {
      if (m.type() === "error") errors.push(m.text());
    });
    await pg.addInitScript(tauriStub, { rev: 1, nodes, canUndo: false, canRedo: false });
    await pg.addInitScript(
      (seed) => {
        localStorage.setItem("pf.win.main", JSON.stringify(seed.win));
        if (seed.switcher) localStorage.setItem("pf.focusDockSwitcher", "1");
        // Every pointerdown the page sees, so a synthetic pointercancel can name the REAL
        // press's pointerId instead of assuming one. Observes only.
        window.__PF_QA_PDOWN = [];
        window.addEventListener("pointerdown", (e) => window.__PF_QA_PDOWN.push({ id: e.pointerId, type: e.pointerType, trusted: e.isTrusted }), true);
      },
      { win, switcher },
    );
    await pg.goto(URL_, { waitUntil: "domcontentloaded" });
    await pg.waitForSelector(".node-row", { timeout: 15000 });
    await pg.addStyleTag({ content: "html,body{background:#101014 !important}" });
    await pg.waitForTimeout(450);
    return pg;
  };
  const READS = /^(snapshot|get_settings|get_setting|log_msg|plugin:event\|.*|sync_status|sync_get_config|sync_phase|prompt_templates|take_join_fold|migrate_focus_order)$/;
  /** Every invoke since `n` that is not a read — what a gesture asked the store to DO. */
  const doneSince = (pg, n) => pg.evaluate((k) => window.__PF_QA_CALLS.slice(k), n).then((cs) => cs.filter((c) => !READS.test(c.cmd)));
  const callCount = (pg) => pg.evaluate(() => window.__PF_QA_CALLS.length);
  const rowIn = (pg, text) => pg.locator(".node-row", { hasText: text }).first();
  const glyphIn = (pg, text) => rowIn(pg, text).locator(".glyph-slot").first();
  const centre = async (loc) => {
    const bb = await loc.boundingBox();
    return { x: bb.x + bb.width / 2, y: bb.y + bb.height / 2, bb };
  };
  const selectedIn = (pg) =>
    pg.evaluate(() =>
      [...document.querySelectorAll(".node-row.selected")].map((r) =>
        r.classList.contains("kind-line") ? "(divider)" : (r.querySelector(".node-text-wrap, .node-text-static")?.textContent.trim() ?? ""),
      ),
    );
  const focusedIn = (pg) =>
    pg.evaluate(() => {
      const row = document.activeElement?.closest?.(".node-row");
      return row ? row.innerText.trim().split("\n")[0] : null;
    });
  const caretIn = async (pg, text) => {
    await rowIn(pg, text).locator(".node-text-wrap").first().click();
    await pg.waitForTimeout(120);
  };
  const ghosts = (pg) => pg.locator(".drag-ghost").count();
  /** Sweep from `from`'s text to `to`'s row and release, leaving the selection live. */
  const selectIn = async (pg, from, to) => {
    const a = await rowIn(pg, from).locator(".node-text-wrap").first().boundingBox();
    const t = await rowIn(pg, to).boundingBox();
    await pg.mouse.move(a.x + 8, a.y + a.height / 2);
    await pg.mouse.down();
    await pg.mouse.move(t.x + 120, t.y + t.height / 2, { steps: 8 });
    await pg.waitForTimeout(60);
    await pg.mouse.up();
    await pg.waitForTimeout(60);
    return selectedIn(pg);
  };
  /** A still press and release at a locator's centre. */
  const stillPress = async (pg, loc) => {
    const c = await centre(loc);
    await pg.mouse.move(c.x, c.y);
    await pg.mouse.down();
    await pg.mouse.up();
    await pg.waitForTimeout(120);
  };

  // ---- A. the main fixture -------------------------------------------------------------
  const xp = await newPage(NODES, WIN());

  // G1 — a drag that is RELEASED commits the projected drop (every glyph drag above presses
  // Escape first). Tail node into the top quarter of Prompt drafts: the gap above it, after
  // the root divider, which cannot parent — so a root move after n2.
  let n0 = await callCount(xp);
  const tailG = await centre(glyphIn(xp, "Tail node"));
  const promptBox = await rowIn(xp, "Prompt drafts").boundingBox();
  await xp.mouse.move(tailG.x, tailG.y);
  await xp.mouse.down();
  await xp.mouse.move(tailG.x, promptBox.y + promptBox.height * 0.25, { steps: 8 });
  await xp.waitForTimeout(60);
  const g1During = await ghosts(xp);
  await xp.mouse.up();
  await xp.waitForTimeout(150);
  const g1 = { during: g1During, after: await ghosts(xp), done: await doneSince(xp, n0) };
  checks.push(["gesture G1: a glyph drag RELEASED over a row commits one move_node_to — the projected drop, {n4, root, after n2} — and the ghost goes", g1.during === 1 && g1.after === 0 && g1.done.length === 1 && g1.done[0].cmd === "move_node_to" && g1.done[0].args.node === "n4" && g1.done[0].args.newParent === null && g1.done[0].args.after === "n2"]);

  // G3 — a MEMBER's glyph released drops the whole block.
  await selectIn(xp, SEL_A, SEL_B);
  n0 = await callCount(xp);
  const memberG = await centre(glyphIn(xp, SEL_B));
  const tailBox = await rowIn(xp, "Tail node").boundingBox();
  await xp.mouse.move(memberG.x, memberG.y);
  await xp.mouse.down();
  await xp.mouse.move(memberG.x, tailBox.y + tailBox.height * 0.8, { steps: 8 });
  await xp.waitForTimeout(60);
  await xp.mouse.up();
  await xp.waitForTimeout(150);
  const g3 = await doneSince(xp, n0);
  checks.push(["gesture G3: a member's glyph released drops the BLOCK — one move_block_to {ids: [n1a, n1b]}", g3.length === 1 && g3[0].cmd === "move_block_to" && JSON.stringify(g3[0].args.ids) === '["n1a","n1b"]']);
  await xp.keyboard.press("Escape");
  await xp.waitForTimeout(80);

  // G4 — with A..B live, pressing a NON-member's glyph ends the selection (the outside-press
  // clear still runs for a glyph press) and drags just that node.
  await selectIn(xp, SEL_A, SEL_B);
  await xp.mouse.move(tailG.x, tailG.y);
  await xp.mouse.down();
  await xp.mouse.move(tailG.x, promptBox.y + promptBox.height / 2, { steps: 8 });
  await xp.waitForTimeout(60);
  const g4 = { selected: (await selectedIn(xp)).length, ghost: await xp.locator(".drag-ghost").innerText().catch(() => null) };
  await xp.keyboard.press("Escape");
  await xp.mouse.up();
  await xp.waitForTimeout(80);
  checks.push(["gesture G4: with a selection live, pressing a NON-member's glyph ends it and drags only that node", g4.selected === 0 && g4.ghost?.trim() === "Tail node"]);

  // G5 — a checkbox glyph clicked while another row has the caret: ONE toggle, and the caret
  // stays where it was (the glyph's mousedown preventDefault).
  await caretIn(xp, "After the nested divider");
  n0 = await callCount(xp);
  await glyphIn(xp, SEL_B).click();
  await xp.waitForTimeout(150);
  const g5 = { done: await doneSince(xp, n0), focused: await focusedIn(xp) };
  checks.push(["gesture G5: clicking a checkbox's glyph toggles it ONCE and leaves the caret in the row that had it", g5.done.length === 1 && g5.done[0].cmd === "toggle_completed" && g5.done[0].args.node === "n1b" && g5.focused === "After the nested divider"]);
  await glyphIn(xp, SEL_B).click(); // and back, so the fixture is as it was
  await xp.waitForTimeout(600);

  // G7 — Escape DURING a sweep (the sweep's own handler, not the selection keys' one) ends
  // it: nothing selected, the outline selectable again, and later moves select nothing.
  const aText = await rowIn(xp, SEL_A).locator(".node-text-wrap").first().boundingBox();
  const bRow = await rowIn(xp, SEL_B).boundingBox();
  await xp.mouse.move(aText.x + 8, aText.y + aText.height / 2);
  await xp.mouse.down();
  await xp.mouse.move(bRow.x + 120, bRow.y + bRow.height / 2, { steps: 8 });
  await xp.waitForTimeout(60);
  const g7During = (await selectedIn(xp)).length;
  await xp.keyboard.press("Escape");
  await xp.waitForTimeout(60);
  const g7Esc = { selected: (await selectedIn(xp)).length, selecting: await xp.locator(".selecting-nodes").count() };
  await xp.mouse.move(promptBox.x + 120, promptBox.y + promptBox.height / 2, { steps: 6 });
  await xp.waitForTimeout(60);
  const g7Later = (await selectedIn(xp)).length;
  await xp.mouse.up();
  await xp.waitForTimeout(60);
  checks.push(["gesture G7: Escape during a sweep ends it — nothing selected, text selectable again, and later moves select nothing", g7During >= 2 && g7Esc.selected === 0 && g7Esc.selecting === 0 && g7Later === 0]);

  // G8 — inside ONE row, a press in the live editor still drags out a native text range (the
  // sweep is passive until the pointer leaves the row's band).
  await caretIn(xp, SEL_A);
  const edBox = await rowIn(xp, SEL_A).locator(".node-text-wrap").first().boundingBox();
  await xp.mouse.move(edBox.x + 8, edBox.y + edBox.height / 2);
  await xp.mouse.down();
  await xp.mouse.move(edBox.x + 32, edBox.y + edBox.height / 2, { steps: 4 });
  await xp.waitForTimeout(60);
  const g8 = { native: await xp.evaluate(() => String(document.getSelection())), selected: (await selectedIn(xp)).length };
  await xp.mouse.up();
  await xp.waitForTimeout(60);
  checks.push(["gesture G8: a press in the live editor dragged sideways inside its row selects TEXT, not nodes", g8.native.length > 0 && g8.selected === 0]);

  // G9 — shift-click from the caret makes a node range; a shift-sweep extends from the anchor
  // that survives it (dragging back up keeps n1a and moves the head to n1b).
  await caretIn(xp, SEL_A);
  await rowIn(xp, "After the nested divider").locator(".node-text-wrap").first().click({ modifiers: ["Shift"] });
  await xp.waitForTimeout(120);
  const g9Click = await selectedIn(xp);
  const dText = await rowIn(xp, "After the nested divider").locator(".node-text-wrap").first().boundingBox();
  await xp.keyboard.down("Shift");
  await xp.mouse.move(dText.x + 8, dText.y + dText.height / 2);
  await xp.mouse.down();
  await xp.mouse.move(bRow.x + 120, bRow.y + bRow.height / 2, { steps: 8 });
  await xp.waitForTimeout(60);
  await xp.mouse.up();
  await xp.keyboard.up("Shift");
  await xp.waitForTimeout(60);
  const g9Sweep = await selectedIn(xp);
  await xp.keyboard.press("Escape");
  await xp.waitForTimeout(60);
  checks.push(["gesture G9: shift-click from the caret selects the range n1a…n1d", JSON.stringify(g9Click) === JSON.stringify([SEL_A + " to add a node", SEL_B, "(divider)", "After the nested divider"])]);
  checks.push(["gesture G9: …and a shift-sweep from there back up keeps anchor n1a, moving the head to n1b", JSON.stringify(g9Sweep) === JSON.stringify([SEL_A + " to add a node", SEL_B])]);

  // G10 — a glyph drag released OUTSIDE the window still commits.
  n0 = await callCount(xp);
  await xp.mouse.move(tailG.x, tailG.y);
  await xp.mouse.down();
  await xp.mouse.move(-30, promptBox.y + promptBox.height * 0.25, { steps: 8 });
  await xp.waitForTimeout(60);
  await xp.mouse.up();
  await xp.waitForTimeout(150);
  const g10 = { done: await doneSince(xp, n0), ghost: await ghosts(xp) };

  // G11 — no pointer capture for a mouse: mid drag, the pressed glyph does NOT keep :hover
  // once the pointer has left it.
  await xp.mouse.move(tailG.x, tailG.y);
  await xp.mouse.down();
  await xp.mouse.move(promptBox.x + 300, promptBox.y + promptBox.height / 2, { steps: 8 });
  await xp.waitForTimeout(60);
  const g11Glyph = await xp.evaluate(() => {
    const row = [...document.querySelectorAll(".node-row")].find((r) => r.textContent.includes("Tail node"));
    return { hover: row.querySelector(".glyph-slot").matches(":hover"), ghost: !!document.querySelector(".drag-ghost") };
  });
  await xp.keyboard.press("Escape");
  await xp.mouse.up();
  await xp.waitForTimeout(80);

  // G2 — LAST on this page, since the staged delta moves n4: a drop that changes the parent
  // arms `suppressGlideOnce`, so the store's delta for it does not glide the row. Two levels
  // right of "child of the prompt" makes n4 that row's sibling under n3b.
  n0 = await callCount(xp);
  const kidBox = await rowIn(xp, "child of the prompt").boundingBox();
  await xp.mouse.move(tailG.x, tailG.y);
  await xp.mouse.down();
  await xp.mouse.move(tailG.x + 44, kidBox.y + kidBox.height * 0.8, { steps: 8 });
  await xp.waitForTimeout(60);
  await xp.mouse.up();
  const g2Move = (await doneSince(xp, n0)).find((c) => c.cmd === "move_node_to");
  const g2Rec = g2Move && {
    ...NODES.find((n) => n.id === "n4"),
    parent: g2Move.args.newParent,
    position: g2Move.args.after ? NODES.find((n) => n.id === g2Move.args.after).position + 512 : -1024,
  };
  const g2Glided = g2Rec
    ? await xp.evaluate(async (rec) => {
        // The store's answer, as soon as it could arrive: the caller's own delta.
        window.__PF_QA_DELTA([{ type: "upsert", node: rec }], "main");
        let seen = !!document.querySelector(".node-row.gliding, .node-row.glide-arm");
        for (let i = 0; i < 5; i++) {
          await new Promise((r) => requestAnimationFrame(r));
          seen ||= !!document.querySelector(".node-row.gliding, .node-row.glide-arm");
        }
        return seen;
      }, g2Rec)
    : null;
  checks.push(["gesture G2: a released drop that reparents the node arms the glide suppression — its delta lands with no glide", g2Move?.args.newParent === "n3b" && g2Glided === false]);
  checks.push(["gesture G10: a glyph drag released OUTSIDE the window still commits its one move_node_to", g10.done.length === 1 && g10.done[0].cmd === "move_node_to" && g10.done[0].args.node === "n4" && g10.ghost === 0]);
  log.a = { g1, g3, g4, g5, g7: { g7During, g7Esc, g7Later }, g8, g9: { g9Click, g9Sweep }, g10, g11Glyph, g2: { move: g2Move?.args, glided: g2Glided } };

  // ---- A. the focus pane: handle, grips, both docks --------------------------------------
  const PANE_NODES = placePinned([
    node("q1", null, 0, "Pinned one", "checkbox", { isHighlighted: true }),
    node("q2", null, 1024, "Pinned two", "checkbox", { isHighlighted: true }),
    node("q3", null, 2048, "Pinned three", "checkbox", { isHighlighted: true }),
    node("q4", null, 3072, "Outline row A", "bulletPoint"),
    node("q5", null, 4096, "Outline row B", "bulletPoint"),
    node("q6", null, 5120, "Outline row C", "bulletPoint"),
  ]);
  // Sidebar dock, open; the stage bars hidden so the top dock's three rows stay short (its
  // snap needs room under the 60% cap); the switcher on, so the top dock can be walked.
  const fq = await newPage(PANE_NODES, WIN({ focusPaneExpanded: true, focusPaneLayout: "sidebar", focusStagesHidden: ["q1", "q2", "q3"] }), true);
  const handleOf = (title) => fq.locator(".focus-row", { hasText: title }).locator(".focus-handle");
  const grip = fq.locator(".focus-resize-handle");
  const persisted = () => fq.evaluate(() => JSON.parse(localStorage.getItem("pf.win.main") ?? "{}"));

  // G6 — a still press on a handle or on the grip keeps the outline's caret and sends nothing.
  await caretIn(fq, "Outline row A");
  n0 = await callCount(fq);
  await stillPress(fq, handleOf("Pinned two"));
  const g6Handle = await focusedIn(fq);
  await stillPress(fq, grip);
  const g6 = { handle: g6Handle, grip: await focusedIn(fq), done: await doneSince(fq, n0) };
  checks.push(["gesture G6: a still press on a pane handle, or on the grip, keeps the outline's caret and sends nothing", g6.handle === "Outline row A" && g6.grip === "Outline row A" && g6.done.length === 0]);

  // G6b — and with a node selection live, either press ENDS it: the window's outside-press
  // clear must still get its mousedown (a cancelled pointerdown would starve it).
  const g6bSel = await selectIn(fq, "Outline row A", "Outline row B");
  await stillPress(fq, handleOf("Pinned two"));
  const g6bHandle = (await selectedIn(fq)).length;
  await selectIn(fq, "Outline row A", "Outline row B");
  await stillPress(fq, grip);
  const g6bGrip = (await selectedIn(fq)).length;
  checks.push(["gesture G6b: with a selection live, a press on a pane handle ends it, and so does a press on the grip", g6bSel.length === 2 && g6bHandle === 0 && g6bGrip === 0]);

  // G10 (grip) — released outside the window, the sidebar grip commits its clamped width.
  let gc = await centre(grip);
  await fq.mouse.move(gc.x, gc.y);
  await fq.mouse.down();
  await fq.mouse.move(1200, gc.y, { steps: 8 });
  await fq.mouse.up();
  await fq.waitForTimeout(350); // the 250ms persist debounce
  const g10Grip = (await persisted()).focusSidebarWidth;
  checks.push(["gesture G10: …and the sidebar grip released outside the window commits its clamped width, 640", g10Grip === 640]);

  // G11 (grip) — dragged past its 180 floor, the grip stops while the pointer goes on: the
  // grip no longer matches :hover (a captured pointer would keep it lit).
  gc = await centre(grip);
  await fq.mouse.move(gc.x, gc.y);
  await fq.mouse.down();
  await fq.mouse.move(gc.x - 600, gc.y, { steps: 8 });
  await fq.waitForTimeout(60);
  const g11Grip = await fq.evaluate(() => ({ hover: document.querySelector(".focus-resize-handle").matches(":hover"), w: Math.round(document.querySelector(".focus-pane-shell").getBoundingClientRect().width) }));
  await fq.mouse.up();
  await fq.waitForTimeout(350);
  checks.push(["gesture G11: no pointer capture for a mouse — mid drag, neither the pressed glyph nor the clamped grip keeps :hover", g11Glyph.ghost && !g11Glyph.hover && g11Grip.w === 180 && !g11Grip.hover]);

  // G12 — the TOP dock's grip (live on mobile): from content-fit, +40 commits a fixed height;
  // a drag ending within 12px of the content snaps back to "auto".
  await fq.locator('button[aria-label="Switch focus pane layout"]').click();
  await fq.mouse.move(1000, 700);
  await fq.waitForTimeout(500);
  const topGeom = () =>
    fq.evaluate(() => {
      const shell = document.querySelector(".focus-pane-shell");
      const pane = shell.querySelector(".focus-pane");
      const rows = pane.querySelectorAll(".focus-row");
      const last = rows[rows.length - 1].getBoundingClientRect();
      const body = shell.closest(".app-body").getBoundingClientRect();
      return {
        h: shell.getBoundingClientRect().height,
        content: last.bottom - pane.getBoundingClientRect().top + pane.scrollTop + 6,
        maxH: Math.round(body.height * 0.6),
        cls: shell.className,
        snapping: shell.classList.contains("snapping"),
      };
    });
  const g12Start = await topGeom();
  gc = await centre(grip);
  await fq.mouse.move(gc.x, gc.y);
  await fq.mouse.down();
  await fq.mouse.move(gc.x, gc.y + 40, { steps: 6 });
  await fq.mouse.up();
  await fq.waitForTimeout(450);
  const g12Fixed = { ...(await topGeom()), saved: (await persisted()).focusTopHeight };
  gc = await centre(grip);
  await fq.mouse.move(gc.x, gc.y);
  await fq.mouse.down();
  await fq.mouse.move(gc.x, gc.y + (g12Start.content + 4 - g12Fixed.h), { steps: 6 });
  await fq.waitForTimeout(60);
  const g12Snapping = await topGeom();
  await fq.mouse.up();
  await fq.waitForTimeout(450);
  const g12Auto = { ...(await topGeom()), saved: (await persisted()).focusTopHeight };
  checks.push(["gesture G12: the top dock's grip dragged +40 from content-fit commits a FIXED height (room under the cap checked first)", g12Start.h + 40 < g12Start.maxH && g12Start.content + 24 < g12Start.maxH && / fixed-top/.test(g12Fixed.cls) && typeof g12Fixed.saved === "number" && Math.abs(g12Fixed.saved - (g12Start.h + 40)) <= 1]);
  checks.push(["gesture G12: …and dragged back to within 12px of its content it shows .snapping, then commits \"auto\"", g12Snapping.snapping && g12Auto.saved === "auto" && !/ fixed-top/.test(g12Auto.cls) && !/snapping/.test(g12Auto.cls)]);
  log.pane = { g6, g6b: { g6bSel, g6bHandle, g6bGrip }, g10Grip, g11Grip, g12: { g12Start, g12Fixed, g12Snapping, g12Auto } };

  // ---- A. edge auto-scroll -----------------------------------------------------------------
  const LONG = Array.from({ length: 80 }, (_, i) => node(`r${i}`, null, i * 1024, `Row ${String(i).padStart(2, "0")}`, "bulletPoint"));
  const lp = await newPage(LONG, WIN());
  const scroll = () =>
    lp.evaluate(() => {
      const s = document.querySelector(".outline-scroll");
      return { top: s.scrollTop, max: s.scrollHeight - s.clientHeight };
    });
  const pollScroll = async (min) => {
    const t0 = Date.now();
    let s = await scroll();
    while (s.top < min && Date.now() - t0 < 2500) {
      await lp.waitForTimeout(50);
      s = await scroll();
    }
    return s.top;
  };
  const band = await lp.locator(".outline-scroll").boundingBox();
  // G13 — a glyph drag held in the bottom 44px band scrolls the outline (and the dragged row
  // scrolls out of the virtualizer's window while the ghost stays up); Escape stops it.
  const r3 = await centre(glyphIn(lp, "Row 03"));
  await lp.mouse.move(r3.x, r3.y);
  await lp.mouse.down();
  await lp.mouse.move(r3.x, band.y + band.height - 20, { steps: 10 });
  const g13Reached = await pollScroll(700);
  const g13Mid = { mounted: await lp.locator(".node-row", { hasText: "Row 03" }).count(), ghost: await ghosts(lp) };
  await lp.keyboard.press("Escape");
  const g13Stop1 = await scroll();
  await lp.waitForTimeout(200);
  const g13Stop2 = await scroll();
  await lp.mouse.up();
  await lp.waitForTimeout(80);
  checks.push(["gesture G13: a glyph drag held at the bottom edge auto-scrolls (its row scrolls out, the ghost stays) and Escape stops it", g13Reached >= 700 && g13Mid.mounted === 0 && g13Mid.ghost === 1 && g13Stop1.top === g13Stop2.top && g13Stop1.top < g13Stop1.max - 100]);
  // …and a sweep held there scrolls too, and stops on release.
  await lp.evaluate(() => (document.querySelector(".outline-scroll").scrollTop = 0));
  await lp.waitForTimeout(150);
  const r2 = await rowIn(lp, "Row 02").locator(".node-text-wrap").first().boundingBox();
  await lp.mouse.move(r2.x + 8, r2.y + r2.height / 2);
  await lp.mouse.down();
  await lp.mouse.move(r2.x + 40, band.y + band.height - 20, { steps: 10 });
  const g13SweepReached = await pollScroll(700);
  const g13SweepSel = (await selectedIn(lp)).length;
  await lp.mouse.up();
  const g13SweepStop1 = await scroll();
  await lp.waitForTimeout(200);
  const g13SweepStop2 = await scroll();
  await lp.keyboard.press("Escape");
  checks.push(["gesture G13: …and so does a sweep held there, which stops on release", g13SweepReached >= 700 && g13SweepSel > 2 && g13SweepStop1.top === g13SweepStop2.top && g13SweepStop1.top < g13SweepStop1.max - 100]);
  log.scroll = { g13Reached, g13Mid, g13Stop1, g13Stop2, g13SweepReached, g13SweepSel, g13SweepStop1, g13SweepStop2 };

  // ---- B. the pointer path: helpers ----------------------------------------------------------
  // Synthetic events reach `window` with their pointerId and pointerType intact; each bubbles
  // and is composed, like the real ones (a non-bubbling one would reach only capture handlers
  // and pass the bubble-phase halves vacuously). A synthetic cancel does not stop Playwright's
  // real stream, so the real `mouse.up()` after it is exactly the "commits nothing" probe.
  /** WebKit taking the press away: a pointercancel at the pointer's real position, naming the
   * real press's pointerId (read from the page's own record, never assumed). */
  const cancelAt = (pg, x, y) =>
    pg.evaluate(
      ({ x, y }) => {
        const id = window.__PF_QA_PDOWN.filter((p) => p.trusted).at(-1)?.id ?? -1;
        const t = document.elementFromPoint(x, y) ?? document.body;
        t.dispatchEvent(new PointerEvent("pointercancel", { pointerId: id, pointerType: "mouse", isPrimary: true, clientX: x, clientY: y, bubbles: true, composed: true }));
        return id;
      },
      { x, y },
    );
  /** A FINGER pressing at (x, y) and dragging by (dx, dy): pointerType "touch", pointerId 7,
   * every event aimed at the pressed element (a touch is implicitly captured), and no compat
   * mouse events — iOS sends those only for a TAP, after its pointerup (measured in the iPad
   * simulator). `probe` is read in the page between the last move and the release, two
   * animation frames after the moves. React commits what a probe looks for only after the
   * dispatch returns — the zustand-driven ghost and selection in a microtask, the focus pane's
   * drop marker (a useState set in a pointermove listener) in a Scheduler task — so a probe
   * read synchronously would see nothing even when the finger HAD armed the gesture. */
  const touchDrag = (pg, x, y, dx, dy, probe = "null") =>
    pg.evaluate(
      async ({ x, y, dx, dy, probe }) => {
        const t = document.elementFromPoint(x, y);
        const ev = (type, px, py, buttons) =>
          t.dispatchEvent(new PointerEvent(type, { pointerId: 7, pointerType: "touch", isPrimary: true, button: type === "pointermove" ? -1 : 0, buttons, clientX: px, clientY: py, bubbles: true, cancelable: true, composed: true }));
        ev("pointerdown", x, y, 1);
        for (let i = 1; i <= 6; i++) ev("pointermove", x + (dx * i) / 6, y + (dy * i) / 6, 1);
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        const seen = new Function(`return (${probe});`)();
        ev("pointerup", x + dx, y + dy, 0);
        return { target: t.className?.baseVal ?? t.className, seen };
      },
      { x, y, dx, dy, probe },
    );
  /** A press NO pointerdown armed — the compat path: a mousedown on the element under (x, y),
   * then mousemoves and a mouseup at the elements under each point. It is how a finger's tap
   * arrives on iOS, how a left press under a held middle button arrives, and how a press after
   * a lost release arrives. */
  const compatPress = (pg, x, y, path = [], tap = false) =>
    pg.evaluate(
      ({ x, y, path, tap }) => {
        const at = (px, py) => document.elementFromPoint(px, py) ?? document.body;
        const ev = (type, px, py, buttons) =>
          at(px, py).dispatchEvent(new MouseEvent(type, { button: 0, buttons, clientX: px, clientY: py, bubbles: true, cancelable: true, composed: true }));
        if (tap) {
          // A finger's TAP as iOS delivers it: the touch's own pointer events first, then the
          // compat mouse events after its pointerup.
          const t = at(x, y);
          for (const type of ["pointerdown", "pointerup"])
            t.dispatchEvent(new PointerEvent(type, { pointerId: 7, pointerType: "touch", isPrimary: true, button: 0, buttons: type === "pointerdown" ? 1 : 0, clientX: x, clientY: y, bubbles: true, cancelable: true, composed: true }));
        }
        ev("mousedown", x, y, 1);
        let [lx, ly] = [x, y];
        for (const [px, py] of path) {
          ev("mousemove", px, py, 1);
          [lx, ly] = [px, py];
        }
        ev("mouseup", lx, ly, 0);
        if (tap) ev("click", lx, ly, 0);
      },
      { x, y, path, tap },
    );
  const paneState = () =>
    fq.evaluate(() => {
      const shell = document.querySelector(".focus-pane-shell");
      return {
        marker: !!document.querySelector(".focus-drop-marker"),
        cls: shell.className,
        widthVar: shell.style.getPropertyValue("--focus-sidebar-width"),
        topVar: shell.style.getPropertyValue("--focus-top-height"),
        w: +shell.getBoundingClientRect().width.toFixed(2),
        h: +shell.getBoundingClientRect().height.toFixed(2),
        order: [...document.querySelectorAll(".focus-row")].map((r) => r.dataset.id),
      };
    });
  const dockTo = async (layout) => {
    const now = await fq.evaluate(() => (document.querySelector(".app-body").classList.contains("sidebar") ? "sidebar" : "top"));
    if (now !== layout) {
      await fq.locator('button[aria-label="Switch focus pane layout"]').click();
      await fq.mouse.move(1000, 700);
      await fq.waitForTimeout(500);
    }
  };

  // ---- B. the handle and the grip (C2) --------------------------------------------------------
  // G14 — a pointercancel mid handle-drag takes the marker down and commits NOTHING at the real
  // release. A non-first row, so a commit would be a real move (the first row dropped at the
  // top is a no-op either way).
  await dockTo("top");
  const p3 = await centre(handleOf("Pinned three"));
  const p1Box = await fq.locator(".focus-row", { hasText: "Pinned one" }).boundingBox();
  n0 = await callCount(fq);
  await fq.mouse.move(p3.x, p3.y);
  await fq.mouse.down();
  await fq.mouse.move(p3.x, p1Box.y + 2, { steps: 6 });
  await fq.waitForTimeout(60);
  const g14During = await paneState();
  const g14Id = await cancelAt(fq, p3.x, p1Box.y + 2);
  await fq.waitForTimeout(60);
  const g14Cancelled = await paneState();
  await fq.mouse.up();
  await fq.waitForTimeout(120);
  const g14 = { during: g14During.marker, cancelled: g14Cancelled.marker, id: g14Id, done: await doneSince(fq, n0) };
  checks.push(["gesture G14: a pointercancel mid handle-drag takes the drop marker down, and the real release then commits nothing", g14.during && !g14.cancelled && g14.id === 1 && g14.done.length === 0]);

  // G22 (handle) — a foreign pointerId's move and release are ignored: the marker stays where
  // the real pointer put it, and the real release commits exactly one move_focus.
  n0 = await callCount(fq);
  await fq.mouse.move(p3.x, p3.y);
  await fq.mouse.down();
  await fq.mouse.move(p3.x, p1Box.y + 2, { steps: 6 });
  await fq.waitForTimeout(60);
  const g22hBefore = await fq.evaluate(() => document.querySelector(".focus-drop-marker")?.style.top ?? null);
  await fq.evaluate(({ x, y }) => {
    for (const type of ["pointermove", "pointerup"])
      document.elementFromPoint(x, y).dispatchEvent(new PointerEvent(type, { pointerId: 2, pointerType: "mouse", clientX: x, clientY: y + 200, bubbles: true, composed: true }));
  }, { x: p3.x, y: p1Box.y + 2 });
  await fq.waitForTimeout(60);
  const g22hAfter = await fq.evaluate(() => document.querySelector(".focus-drop-marker")?.style.top ?? null);
  await fq.mouse.up();
  await fq.waitForTimeout(120);
  const g22h = { before: g22hBefore, after: g22hAfter, done: await doneSince(fq, n0) };
  checks.push(["gesture G22: a second pointer's move and release never reach a handle drag — the marker stays, and the real release commits ONE move_focus", g22h.before !== null && g22h.after === g22h.before && g22h.done.length === 1 && g22h.done[0].cmd === "move_focus" && g22h.done[0].args.node === "q3" && g22h.done[0].args.after === null]);

  // G16 — the top dock's grip, from content-fit: a cancel mid-drag puts back exactly what React
  // rendered — no fixed height, no var, no .resizing/.snapping — and the real release commits
  // nothing.
  const g16Start = await paneState();
  const g16Saved = (await persisted()).focusTopHeight;
  gc = await centre(grip);
  await fq.mouse.move(gc.x, gc.y);
  await fq.mouse.down();
  await fq.mouse.move(gc.x, gc.y + 40, { steps: 6 });
  await fq.waitForTimeout(60);
  const g16During = await paneState();
  await cancelAt(fq, gc.x, gc.y + 40);
  await fq.mouse.up();
  await fq.waitForTimeout(500); // past the pane's own height transition and the persist debounce
  const g16After = await paneState();
  const g16 = { start: g16Start, saved: g16Saved, during: g16During, after: g16After, savedAfter: (await persisted()).focusTopHeight };
  checks.push(["gesture G16: a pointercancel mid top-grip drag restores content-fit — no .fixed-top, no var, no .resizing/.snapping, the height back — and commits nothing", g16Saved === "auto" && / fixed-top/.test(g16During.cls) && !/fixed-top|resizing|snapping/.test(g16After.cls) && g16After.topVar === "" && Math.abs(g16After.h - g16Start.h) < 1 && g16.savedAfter === "auto"]);

  // G16b — the same cancel from a FIXED height, the other half of what the abort restores:
  // `.fixed-top` stays and the height var goes back to the committed px — not to the drag's
  // last value, and not to content-fit. +40 and released first (G12's commit), then +60 and
  // cancelled, then snapped back to "auto" so the sections after this start as before.
  gc = await centre(grip);
  await fq.mouse.move(gc.x, gc.y);
  await fq.mouse.down();
  await fq.mouse.move(gc.x, gc.y + 40, { steps: 6 });
  await fq.mouse.up();
  await fq.waitForTimeout(500);
  const g16bFixed = { ...(await paneState()), saved: (await persisted()).focusTopHeight };
  gc = await centre(grip);
  await fq.mouse.move(gc.x, gc.y);
  await fq.mouse.down();
  await fq.mouse.move(gc.x, gc.y + 60, { steps: 6 });
  await fq.waitForTimeout(60);
  const g16bDuring = await paneState();
  await cancelAt(fq, gc.x, gc.y + 60);
  await fq.mouse.up();
  await fq.waitForTimeout(500);
  const g16bAfter = { ...(await paneState()), saved: (await persisted()).focusTopHeight };
  const g16b = { fixed: g16bFixed, during: g16bDuring, after: g16bAfter };
  checks.push(["gesture G16b: …and from a FIXED height a cancel keeps .fixed-top and puts the committed px back — not the drag's, not content-fit — and commits nothing", typeof g16bFixed.saved === "number" && / fixed-top/.test(g16bFixed.cls) && g16bFixed.topVar === `${g16bFixed.saved}px` && g16bDuring.topVar !== g16bFixed.topVar && / fixed-top/.test(g16bAfter.cls) && !/resizing|snapping/.test(g16bAfter.cls) && g16bAfter.topVar === g16bFixed.topVar && Math.abs(g16bAfter.h - g16bFixed.h) < 1 && g16bAfter.saved === g16bFixed.saved]);
  // …then back to content-fit the way G12 does it (its own check, so a miss here never reads as
  // a cancel regression): the grip dropped at the measured content + 4 snaps to "auto".
  const g16bGeom = await topGeom();
  gc = await centre(grip);
  await fq.mouse.move(gc.x, gc.y);
  await fq.mouse.down();
  await fq.mouse.move(gc.x, gc.y + (g16bGeom.content + 4 - g16bGeom.h), { steps: 6 });
  await fq.mouse.up();
  await fq.waitForTimeout(500);
  g16b.reset = (await persisted()).focusTopHeight;
  checks.push(["gesture G16b: …after which the grip still arms, and a drop within 12px of the content snaps back to \"auto\"", g16b.reset === "auto"]);

  // G15 — the sidebar grip: a cancel puts the width var back to the width React rendered and
  // drops .resizing; the real release then commits nothing.
  await dockTo("sidebar");
  const g15Start = await paneState();
  const g15Saved = (await persisted()).focusSidebarWidth;
  gc = await centre(grip);
  await fq.mouse.move(gc.x, gc.y);
  await fq.mouse.down();
  await fq.mouse.move(gc.x + 100, gc.y, { steps: 6 });
  await fq.waitForTimeout(60);
  const g15During = await paneState();
  await cancelAt(fq, gc.x + 100, gc.y);
  const g15Cancelled = await paneState();
  await fq.mouse.up();
  await fq.waitForTimeout(350);
  const g15 = { start: g15Start, during: g15During, cancelled: g15Cancelled, saved: g15Saved, savedAfter: (await persisted()).focusSidebarWidth };
  checks.push(["gesture G15: a pointercancel mid sidebar-grip drag puts the width back and drops .resizing — and the real release commits nothing", g15During.widthVar === `${g15Saved + 100}px` && g15Cancelled.widthVar === `${g15Saved}px` && !/resizing/.test(g15Cancelled.cls) && g15.savedAfter === g15Saved]);

  // G17 — a FINGER on the handle or the grip arms nothing in Phase 10 (Phase 11 designs touch):
  // no marker, no .resizing, no invoke.
  n0 = await callCount(fq);
  const h3 = await centre(handleOf("Pinned three"));
  const g17Handle = await touchDrag(fq, h3.x, h3.y, 0, -60, `!!document.querySelector(".focus-drop-marker")`);
  gc = await centre(grip);
  const g17Grip = await touchDrag(fq, gc.x, gc.y, 80, 0, `document.querySelector(".focus-pane-shell").className`);
  await fq.waitForTimeout(350);
  const g17 = { handle: g17Handle, grip: g17Grip, done: await doneSince(fq, n0), saved: (await persisted()).focusSidebarWidth };
  checks.push(["gesture G17: a finger dragging a handle or the grip arms nothing — no marker, no .resizing, nothing sent", g17.handle.target === "focus-handle" && g17.handle.seen === false && g17.grip.target === "focus-resize-handle" && !/resizing/.test(g17.grip.seen) && g17.done.length === 0 && g17.saved === g15Saved]);

  // G18 — a press no pointerdown armed still runs both: the compat path.
  n0 = await callCount(fq);
  const p1Top = (await fq.locator(".focus-row", { hasText: "Pinned one" }).boundingBox()).y + 2;
  await compatPress(fq, h3.x, h3.y, [[h3.x, (h3.y + p1Top) / 2], [h3.x, p1Top]]);
  await fq.waitForTimeout(120);
  const g18Handle = await doneSince(fq, n0);
  gc = await centre(grip);
  await compatPress(fq, gc.x, gc.y, [[gc.x + 30, gc.y], [gc.x + 60, gc.y]]);
  await fq.waitForTimeout(350);
  const g18 = { handle: g18Handle, saved: (await persisted()).focusSidebarWidth };
  checks.push(["gesture G18: a press no pointerdown armed still works — the compat mousedown drags a handle (one move_focus) and the grip (+60)", g18.handle.length === 1 && g18.handle[0].cmd === "move_focus" && g18.handle[0].args.node === "q3" && g18.handle[0].args.after === null && g18.saved === g15Saved + 60]);

  // G19 — touch-action: the grip is `none` (a finger on it must never pan), and the handle and
  // the glyph are NOT (a finger must still be able to scroll from them).
  const g19 = await fq.evaluate(() => ({
    grip: getComputedStyle(document.querySelector(".focus-resize-handle")).touchAction,
    handle: getComputedStyle(document.querySelector(".focus-handle")).touchAction,
    glyph: getComputedStyle(document.querySelector(".glyph-slot")).touchAction,
  }));
  checks.push(["gesture G19: touch-action is none on the grip and on nothing else Phase 10 owns (the handle, the glyph)", g19.grip === "none" && g19.handle !== "none" && g19.glyph !== "none"]);

  // L1 (handle, grip) — a press after a LOST release gets no pointerdown (WebKit still thinks
  // the pointer is down): Playwright's second `mouse.down()` is exactly that. It must act as
  // the NEW press — abort the stale session (restore, no commit) — not feed the stale one.
  n0 = await callCount(fq);
  const h1 = await centre(handleOf("Pinned one"));
  await fq.mouse.move(h3.x, h3.y);
  await fq.mouse.down();
  await fq.mouse.move(h1.x, h1.y, { steps: 6 });
  await fq.mouse.down();
  await fq.waitForTimeout(40);
  const l1HandleMid = await paneState();
  await fq.mouse.up();
  await fq.waitForTimeout(120);
  const l1Handle = { pdowns: await fq.evaluate(() => window.__PF_QA_PDOWN.length), mid: l1HandleMid.marker, done: await doneSince(fq, n0) };
  const l1WStart = (await persisted()).focusSidebarWidth;
  gc = await centre(grip);
  await fq.mouse.move(gc.x, gc.y);
  await fq.mouse.down();
  await fq.mouse.move(gc.x + 50, gc.y, { steps: 5 });
  await fq.mouse.down();
  await fq.mouse.up();
  await fq.waitForTimeout(350);
  const l1Grip = { start: l1WStart, saved: (await persisted()).focusSidebarWidth, state: await paneState() };
  checks.push(["gesture L1: a press after a lost release (no pointerdown) on a handle is a NEW press — the stale drag is dropped, its marker gone, nothing moved", !l1Handle.mid && l1Handle.done.length === 0]);
  checks.push(["gesture L1: …and on the grip — the stale resize is put back, and the new press commits the width it started from", l1Grip.saved === l1Grip.start && l1Grip.state.widthVar === `${l1Grip.start}px` && !/resizing/.test(l1Grip.state.cls)]);
  log.b2 = { g14, g22h, g16, g16b, g15, g17, g18, g19, l1Handle, l1Grip };

  // ---- B. the glyph (C3) ----------------------------------------------------------------------
  // On xp, where G2's staged delta has made n4 a child of "A prompt with children".
  const drilledIn = (pg) => rowIn(pg, "Welcome to PromptFlow").count().then((n) => n === 0);
  const ghostAt = (pg) => pg.evaluate(() => {
    const g = document.querySelector(".drag-ghost");
    return g ? `${Math.round(g.getBoundingClientRect().left)},${Math.round(g.getBoundingClientRect().top)}` : null;
  });
  const promptBox2 = await rowIn(xp, "Prompt drafts").boundingBox();

  // G20 — a pointercancel mid glyph-drag: the ghost goes, the real release commits nothing and
  // drills nowhere. (On lp below: and the auto-scroll stops.)
  const tail2 = await centre(glyphIn(xp, "Tail node"));
  n0 = await callCount(xp);
  await xp.mouse.move(tail2.x, tail2.y);
  await xp.mouse.down();
  await xp.mouse.move(tail2.x, promptBox2.y + promptBox2.height * 0.25, { steps: 8 });
  await xp.waitForTimeout(60);
  const g20During = await ghosts(xp);
  await cancelAt(xp, tail2.x, promptBox2.y + promptBox2.height * 0.25);
  await xp.waitForTimeout(60);
  const g20Cancelled = await ghosts(xp);
  await xp.mouse.up();
  await xp.waitForTimeout(250);
  const g20 = { during: g20During, cancelled: g20Cancelled, done: await doneSince(xp, n0), drilled: await drilledIn(xp) };
  await lp.evaluate(() => (document.querySelector(".outline-scroll").scrollTop = 0));
  await lp.waitForTimeout(150);
  const r3b = await centre(glyphIn(lp, "Row 03"));
  n0 = await callCount(lp);
  await lp.mouse.move(r3b.x, r3b.y);
  await lp.mouse.down();
  await lp.mouse.move(r3b.x, band.y + band.height - 20, { steps: 10 });
  const g20Reached = await pollScroll(400);
  await cancelAt(lp, r3b.x, band.y + band.height - 20);
  const g20Stop1 = await scroll();
  await lp.waitForTimeout(200);
  const g20Stop2 = await scroll();
  const g20LpGhost = await ghosts(lp);
  await lp.mouse.up();
  await lp.waitForTimeout(150);
  const g20Lp = { reached: g20Reached, stop1: g20Stop1, stop2: g20Stop2, ghost: g20LpGhost, done: await doneSince(lp, n0) };
  checks.push(["gesture G20: a pointercancel mid glyph-drag takes the ghost down; the real release moves nothing and drills nowhere", g20.during === 1 && g20.cancelled === 0 && g20.done.length === 0 && !g20.drilled]);
  checks.push(["gesture G20: …and a cancel during edge auto-scroll stops the scrolling", g20Lp.reached >= 400 && g20Lp.stop1.top === g20Lp.stop2.top && g20Lp.stop1.top < g20Lp.stop1.max - 100 && g20Lp.ghost === 0 && g20Lp.done.length === 0]);

  // G21 — a cancelled STILL press does nothing at the release: no toggle on a checkbox, and
  // no drill from a prompt's bar (the second glyph site, `.prompt-line-bullet`).
  const chk = await centre(glyphIn(xp, SEL_B));
  n0 = await callCount(xp);
  await xp.mouse.move(chk.x, chk.y);
  await xp.mouse.down();
  await cancelAt(xp, chk.x, chk.y);
  await xp.mouse.up();
  await xp.waitForTimeout(200);
  const g21 = await doneSince(xp, n0);
  const bar = await centre(rowIn(xp, "You are a helpful coding agent").locator(".prompt-line-bullet").first());
  n0 = await callCount(xp);
  await xp.mouse.move(bar.x, bar.y);
  await xp.mouse.down();
  await cancelAt(xp, bar.x, bar.y);
  await xp.mouse.up();
  await xp.waitForTimeout(250);
  const g21b = { done: await doneSince(xp, n0), drilled: await drilledIn(xp) };
  checks.push(["gesture G21: a still press on a checkbox's glyph, cancelled, toggles nothing at the release", g21.length === 0]);
  checks.push(["gesture G21: …and one on a prompt's bar, cancelled, drills nowhere (the bar is armed by its own pointerdown)", g21b.done.length === 0 && !g21b.drilled]);

  // G22 — a second pointer's moves and release never reach a glyph drag: the ghost stays where
  // the real pointer put it, and the real release commits exactly one move_node_to.
  n0 = await callCount(xp);
  await xp.mouse.move(tail2.x, tail2.y);
  await xp.mouse.down();
  await xp.mouse.move(tail2.x, promptBox2.y + promptBox2.height * 0.25, { steps: 8 });
  await xp.waitForTimeout(60);
  const g22Before = await ghostAt(xp);
  await xp.evaluate(({ x, y }) => {
    for (const type of ["pointermove", "pointerup"])
      document.elementFromPoint(x, y).dispatchEvent(new PointerEvent(type, { pointerId: 2, pointerType: "mouse", clientX: x + 150, clientY: y + 150, bubbles: true, composed: true }));
  }, { x: tail2.x, y: promptBox2.y + promptBox2.height * 0.25 });
  await xp.waitForTimeout(60);
  const g22After = await ghostAt(xp);
  await xp.mouse.up();
  await xp.waitForTimeout(150);
  const g22 = { before: g22Before, after: g22After, done: await doneSince(xp, n0) };
  checks.push(["gesture G22: a second pointer's move and release never reach a glyph drag — the ghost stays put and live; the real release commits ONE move_node_to", g22.before !== null && g22.after === g22.before && g22.done.length === 1 && g22.done[0].cmd === "move_node_to" && g22.done[0].args.node === "n4"]);

  // G23 — a FINGER dragging a glyph arms nothing in Phase 10: no ghost, no invoke, no drill.
  n0 = await callCount(xp);
  const g23Drag = await touchDrag(xp, tail2.x, tail2.y, 0, -60, `!!document.querySelector(".drag-ghost")`);
  await xp.waitForTimeout(250);
  const g23 = { ...g23Drag, done: await doneSince(xp, n0), drilled: await drilledIn(xp) };
  checks.push(["gesture G23: a finger dragging a glyph arms nothing — no ghost, nothing sent, no drill", g23.seen === false && g23.done.length === 0 && !g23.drilled]);

  // G24 — the compat path: a press no pointerdown armed still toggles a checkbox, once; and a
  // finger's TAP as iOS delivers it (touch pointerdown + pointerup, THEN the compat mousedown,
  // mouseup and click — measured in the iPad simulator) toggles it once too.
  n0 = await callCount(xp);
  await compatPress(xp, chk.x, chk.y);
  await xp.waitForTimeout(600);
  const g24 = await doneSince(xp, n0);
  n0 = await callCount(xp);
  await compatPress(xp, chk.x, chk.y, [], true);
  await xp.waitForTimeout(600);
  const g24b = await doneSince(xp, n0);
  checks.push(["gesture G24: a press no pointerdown armed toggles a checkbox's glyph exactly once", g24.length === 1 && g24[0].cmd === "toggle_completed" && g24[0].args.node === "n1b"]);
  checks.push(["gesture G24: …and so does a finger's tap, in iOS's own order (touch pointer events, then the compat mouse events)", g24b.length === 1 && g24b[0].cmd === "toggle_completed" && g24b[0].args.node === "n1b"]);

  // L1 (glyph) — attack-webkit's shape: a drag of one glyph whose release was lost, then a press
  // on ANOTHER glyph (no pointerdown) and a release. The new press is the one that counts: one
  // toggle of the checkbox, and the stale drag commits nothing.
  n0 = await callCount(xp);
  const pdowns0 = await xp.evaluate(() => window.__PF_QA_PDOWN.filter((p) => p.trusted).length);
  await xp.mouse.move(tail2.x, tail2.y);
  await xp.mouse.down();
  await xp.mouse.move(chk.x, chk.y, { steps: 8 });
  await xp.waitForTimeout(60);
  const l1GlyphGhost = await ghosts(xp);
  await xp.mouse.down();
  await xp.waitForTimeout(40);
  const l1GlyphGhost2 = await ghosts(xp);
  await xp.mouse.up();
  await xp.waitForTimeout(600);
  const l1Glyph = {
    pdowns: (await xp.evaluate(() => window.__PF_QA_PDOWN.filter((p) => p.trusted).length)) - pdowns0,
    ghost: l1GlyphGhost,
    ghostAfterPress: l1GlyphGhost2,
    done: await doneSince(xp, n0),
  };
  checks.push(["gesture L1: a press on another glyph after a lost release (no pointerdown) is a NEW press — the stale drag is dropped uncommitted, the checkbox toggles once", l1Glyph.pdowns === 1 && l1Glyph.ghost === 1 && l1Glyph.ghostAfterPress === 0 && l1Glyph.done.length === 1 && l1Glyph.done[0].cmd === "toggle_completed" && l1Glyph.done[0].args.node === "n1b"]);
  log.b3 = { g20, g20Lp, g21, g21b, g22, g23, g24, g24b, l1Glyph };

  // ---- B. the sweep (C4) ------------------------------------------------------------------------
  const textAt = async (pg, text) => {
    const bb = await rowIn(pg, text).locator(".node-text-wrap").first().boundingBox();
    return { x: bb.x + 8, y: bb.y + bb.height / 2 };
  };
  const selecting = (pg) => pg.locator(".selecting-nodes").count();
  const sA = await textAt(xp, SEL_A);
  const sB = await rowIn(xp, SEL_B).boundingBox();
  const sP = await rowIn(xp, "Prompt drafts").boundingBox();

  // G25 — a pointercancel mid sweep ends it like Escape: nothing selected, the outline selectable
  // again, and the real moves after it select nothing.
  await xp.mouse.move(sA.x, sA.y);
  await xp.mouse.down();
  await xp.mouse.move(sB.x + 120, sB.y + sB.height / 2, { steps: 8 });
  await xp.waitForTimeout(60);
  const g25During = (await selectedIn(xp)).length;
  await cancelAt(xp, sB.x + 120, sB.y + sB.height / 2);
  await xp.waitForTimeout(60);
  const g25Cancelled = { selected: (await selectedIn(xp)).length, selecting: await selecting(xp) };
  await xp.mouse.move(sP.x + 120, sP.y + sP.height / 2, { steps: 6 });
  await xp.waitForTimeout(60);
  const g25Later = (await selectedIn(xp)).length;
  await xp.mouse.up();
  await xp.waitForTimeout(60);
  checks.push(["gesture G25: a pointercancel mid sweep ends it — nothing selected, text selectable again, and the real moves after it select nothing", g25During >= 2 && g25Cancelled.selected === 0 && g25Cancelled.selecting === 0 && g25Later === 0]);

  // G26 — a FINGER dragging from a row's text across rows starts no sweep in Phase 10 (Phase 12
  // designs touch selection): nothing selected, and the caret stays where it was.
  await caretIn(xp, "After the nested divider");
  const g26Drag = await touchDrag(xp, sA.x, sA.y, 0, sP.y + sP.height / 2 - sA.y, `document.querySelectorAll(".node-row.selected").length`);
  await xp.waitForTimeout(80);
  const g26 = { ...g26Drag, focused: await focusedIn(xp), selected: (await selectedIn(xp)).length };
  checks.push(["gesture G26: a finger dragging across rows selects nothing and leaves the caret where it was", g26.seen === 0 && g26.selected === 0 && g26.focused === "After the nested divider"]);

  // G27 — a press no pointerdown armed still sweeps: compat mousedown + mousemoves across rows
  // form a node selection, and the mouseup ends the sweep (the selection stays).
  await xp.keyboard.press("Escape");
  await compatPress(xp, sA.x, sA.y, [[sA.x + 30, sA.y], [sB.x + 120, sB.y + sB.height / 2], [sB.x + 120, sB.y + sB.height]]);
  await xp.waitForTimeout(80);
  const g27 = { selected: await selectedIn(xp), selecting: await selecting(xp) };
  await xp.keyboard.press("Escape");
  await xp.waitForTimeout(60);
  checks.push(["gesture G27: a press no pointerdown armed still sweeps — a node selection forms, and the mouseup ends the sweep", g27.selected.length >= 2 && g27.selected[0] === SEL_A + " to add a node" && g27.selecting === 0]);

  // L1 (sweep) — after a lost release, a press on another row's text (no pointerdown) starts a
  // NEW sweep from there; the stale one is dropped. And with Shift held, dropping the stale
  // sweep must NOT clear the anchor the shift-press is about to extend.
  const sT = await textAt(xp, "Tail node");
  await xp.mouse.move(sA.x, sA.y);
  await xp.mouse.down();
  await xp.mouse.move(sB.x + 120, sB.y + sB.height / 2, { steps: 8 });
  await xp.mouse.move(sT.x, sT.y, { steps: 8 });
  await xp.mouse.down();
  await xp.mouse.move(sP.x + 120, sP.y + sP.height / 2, { steps: 8 });
  await xp.waitForTimeout(60);
  await xp.mouse.up();
  await xp.waitForTimeout(60);
  const l1SweepSel = await selectedIn(xp);
  await xp.mouse.move(sA.x, sA.y, { steps: 4 }); // a plain move after the release changes nothing
  await xp.waitForTimeout(60);
  const l1Sweep = { selected: l1SweepSel, afterMove: await selectedIn(xp), selecting: await selecting(xp) };
  await xp.keyboard.press("Escape");
  await xp.waitForTimeout(60);
  const sD = await textAt(xp, "After the nested divider");
  await xp.mouse.move(sA.x, sA.y);
  await xp.mouse.down();
  await xp.mouse.move(sB.x + 120, sB.y + sB.height / 2, { steps: 8 });
  await xp.mouse.move(sD.x, sD.y, { steps: 6 });
  await xp.keyboard.down("Shift");
  await xp.mouse.down();
  await xp.mouse.up();
  await xp.keyboard.up("Shift");
  await xp.waitForTimeout(80);
  const l1Shift = await selectedIn(xp);
  await xp.keyboard.press("Escape");
  await xp.waitForTimeout(60);
  checks.push(["gesture L1: a press on another row after a lost release (no pointerdown) starts a NEW sweep there; the stale one is gone", JSON.stringify(l1Sweep.selected) === JSON.stringify(["child of the prompt", "Tail node"]) && JSON.stringify(l1Sweep.afterMove) === JSON.stringify(l1Sweep.selected) && l1Sweep.selecting === 0]);
  checks.push(["gesture L1: …and a SHIFT-press there keeps the anchor: dropping the stale sweep does not clear it (n1a…n1d)", JSON.stringify(l1Shift) === JSON.stringify([SEL_A + " to add a node", SEL_B, "(divider)", "After the nested divider"])]);
  log.b4 = { g25: { g25During, g25Cancelled, g25Later }, g26, g27, l1Sweep, l1Shift };

  // ---- B. chords: a press ends at its LEFT release, whatever else is held -----------------------
  // A second button pressed during a left press is a chord, and WebKit reports the left's release
  // differently then (measured): with a MIDDLE button still down (or a RIGHT pressed before the
  // left) it is a pointermove (button 0, buttons 4) and the pointerup waits for the LAST button;
  // once a RIGHT press's contextmenu has run its default and reset WebKit's chord tracking
  // (headless; on a real Mac the native menu takes the events that follow), the right's release
  // is a pointerup of its own with the left still held. Before Phase 10 a gesture ended at its
  // first mouseup — the left's, unless another button came up first (M2, M3); a pointer press
  // that ended only at a pointerup ran on under the middle button and committed at ITS release.
  // A fresh copy of the main fixture (`cp`); the pane chords on `fq`.
  const cp = await newPage(NODES, WIN());
  const cTail = await centre(glyphIn(cp, "Tail node"));
  const cPrompt = await rowIn(cp, "Prompt drafts").boundingBox();
  const cDrop = { x: cTail.x, y: cPrompt.y + cPrompt.height * 0.25 }; // G1's drop: {n4, root, after n2}
  const isG1Drop = (c) => c?.cmd === "move_node_to" && c.args.node === "n4" && c.args.newParent === null && c.args.after === "n2";

  // M1 (glyph) — drag the Tail node's glyph to G1's drop, press the MIDDLE button, release the
  // LEFT: the drop commits there, once; a move with only the middle held raises no ghost and the
  // middle's release sends nothing more.
  n0 = await callCount(cp);
  await cp.mouse.move(cTail.x, cTail.y);
  await cp.mouse.down();
  await cp.mouse.move(cDrop.x, cDrop.y, { steps: 8 });
  await cp.waitForTimeout(60);
  const m1During = await ghosts(cp);
  await cp.mouse.down({ button: "middle" });
  await cp.mouse.up();
  await cp.waitForTimeout(150);
  const m1AtLeft = { done: await doneSince(cp, n0), ghost: await ghosts(cp) };
  await cp.mouse.move(cDrop.x, cDrop.y + 120, { steps: 6 });
  await cp.waitForTimeout(60);
  const m1MiddleOnly = await ghosts(cp);
  await cp.mouse.up({ button: "middle" });
  await cp.waitForTimeout(150);
  const m1 = { during: m1During, atLeft: m1AtLeft, middleOnly: m1MiddleOnly, done: await doneSince(cp, n0) };
  checks.push(["gesture M1: a glyph drag chorded with the MIDDLE button ends at the LEFT release — the drop commits there, once; nothing follows the middle", m1.during === 1 && m1.atLeft.ghost === 0 && m1.atLeft.done.length === 1 && isG1Drop(m1.atLeft.done[0]) && m1.middleOnly === 0 && m1.done.length === 1]);

  // M1b (glyph, a still press) — a checkbox's glyph pressed, the middle with it, the left
  // released: ONE toggle, at the left's release.
  const cChk = await centre(glyphIn(cp, SEL_B));
  n0 = await callCount(cp);
  await cp.mouse.move(cChk.x, cChk.y);
  await cp.mouse.down();
  await cp.mouse.down({ button: "middle" });
  await cp.mouse.up();
  await cp.waitForTimeout(150);
  const m1bAtLeft = await doneSince(cp, n0);
  await cp.mouse.move(cChk.x, cChk.y + 60, { steps: 6 });
  await cp.waitForTimeout(60);
  const m1bGhost = await ghosts(cp);
  await cp.mouse.up({ button: "middle" });
  await cp.waitForTimeout(600); // the completion animation
  const m1b = { atLeft: m1bAtLeft, ghost: m1bGhost, done: await doneSince(cp, n0) };
  checks.push(["gesture M1b: …and a still press on a checkbox chorded the same way toggles it ONCE, at the left release", m1b.atLeft.length === 1 && m1b.atLeft[0].cmd === "toggle_completed" && m1b.atLeft[0].args.node === "n1b" && m1b.ghost === 0 && m1b.done.length === 1]);

  // M2 (glyph, the other order) — the MIDDLE pressed and released first: the left press runs on
  // (a ghost while the left drags) and ends at the LEFT release with G1's drop. Before Phase 10
  // the middle's mouseup ended it (a still click: a drill into the Tail node).
  n0 = await callCount(cp);
  await cp.mouse.move(cTail.x, cTail.y);
  await cp.mouse.down();
  await cp.mouse.down({ button: "middle" });
  await cp.mouse.up({ button: "middle" });
  await cp.waitForTimeout(60);
  const m2AfterMiddle = await doneSince(cp, n0);
  await cp.mouse.move(cDrop.x, cDrop.y, { steps: 8 });
  await cp.waitForTimeout(60);
  const m2During = await ghosts(cp);
  await cp.mouse.up();
  await cp.waitForTimeout(150);
  const m2 = { afterMiddle: m2AfterMiddle, during: m2During, done: await doneSince(cp, n0), drilled: await drilledIn(cp) };
  checks.push(["gesture M2: with the middle pressed and released FIRST, a glyph drag runs on to the LEFT release and commits its drop there", m2.afterMiddle.length === 0 && m2.during === 1 && m2.done.length === 1 && isG1Drop(m2.done[0]) && !m2.drilled]);

  // M3 (glyph, a RIGHT chord) — the right pressed and released mid-press: its pointerup is not the
  // left's. The drag that follows raises a ghost and commits at the left release.
  n0 = await callCount(cp);
  await cp.mouse.move(cTail.x, cTail.y);
  await cp.mouse.down();
  await cp.mouse.down({ button: "right" });
  await cp.mouse.up({ button: "right" });
  await cp.waitForTimeout(60);
  const m3AfterRight = await doneSince(cp, n0);
  await cp.mouse.move(cDrop.x, cDrop.y, { steps: 8 });
  await cp.waitForTimeout(60);
  const m3During = await ghosts(cp);
  await cp.mouse.up();
  await cp.waitForTimeout(150);
  const m3 = { afterRight: m3AfterRight, during: m3During, done: await doneSince(cp, n0), drilled: await drilledIn(cp) };
  checks.push(["gesture M3: …and so does one with the RIGHT button pressed and released first (its pointerup is not the left's)", m3.afterRight.length === 0 && m3.during === 1 && m3.done.length === 1 && isG1Drop(m3.done[0]) && !m3.drilled]);
  if (m2.drilled || m3.drilled) {
    // A failed M2 or M3 drilled into the Tail node; start M4 from the whole outline again (the
    // init script re-seeds the window state on every load).
    await cp.reload({ waitUntil: "domcontentloaded" });
    await cp.waitForSelector(".node-row", { timeout: 15000 });
    await cp.waitForTimeout(450);
  }

  // M4 (sweep) — a sweep from n1a's text across n1b, the middle pressed, the left released: the
  // sweep ends there (the selection stays, the outline selectable again), and a move with only
  // the middle held extends nothing.
  const cA = await textAt(cp, SEL_A);
  const cB = await rowIn(cp, SEL_B).boundingBox();
  await cp.mouse.move(cA.x, cA.y);
  await cp.mouse.down();
  await cp.mouse.move(cB.x + 120, cB.y + cB.height / 2, { steps: 8 });
  await cp.waitForTimeout(60);
  const m4During = await selectedIn(cp);
  await cp.mouse.down({ button: "middle" });
  await cp.mouse.up();
  await cp.waitForTimeout(60);
  const m4AtLeft = { selected: await selectedIn(cp), selecting: await selecting(cp) };
  await cp.mouse.move(cPrompt.x + 120, cPrompt.y + cPrompt.height / 2, { steps: 8 });
  await cp.waitForTimeout(60);
  const m4MiddleOnly = await selectedIn(cp);
  await cp.mouse.up({ button: "middle" });
  await cp.waitForTimeout(60);
  const m4 = { during: m4During, atLeft: m4AtLeft, middleOnly: m4MiddleOnly, after: await selectedIn(cp) };
  await cp.keyboard.press("Escape");
  await cp.waitForTimeout(60);
  const m4Pair = JSON.stringify([SEL_A + " to add a node", SEL_B]);
  checks.push(["gesture M4: a sweep chorded with the middle button ends at the LEFT release — the selection stays, and a move with only the middle held extends nothing", JSON.stringify(m4.during) === m4Pair && JSON.stringify(m4.atLeft.selected) === m4Pair && m4.atLeft.selecting === 0 && JSON.stringify(m4.middleOnly) === m4Pair && JSON.stringify(m4.after) === m4Pair]);

  // M7 (glyph) — a move of the press's OWN pointer that reads the left as already up, with no
  // button change (`button` -1, `buttons` 0), is ONLY a move: WebKit on macOS fills `buttons`
  // from the hardware when the UI process takes the event, so a move made just before the
  // release and taken just after it looks exactly like this while the real release is still
  // queued behind it. The drag must survive it (the ghost stays) and the real release commit
  // G1's drop, once. Synthetic, like `cancelAt`: Playwright keeps the button down, so it cannot
  // send this shape itself. Two things show the move was really the POINTER session's to hear:
  // the press was armed by its own pointerdown (exactly one more trusted one), and the move,
  // sent 3px below the real pointer, moves the ghost down by about that much (`h.move` ran on
  // it; Playwright delivers the real pointer at a whole pixel and `cDrop.y` is fractional, so
  // the shift is 3–4px) — a compat-armed press would ignore a pointermove and leave the ghost
  // where it was.
  const pdowns = () => cp.evaluate(() => window.__PF_QA_PDOWN.filter((p) => p.trusted).length);
  const ghostTop = () => cp.evaluate(() => document.querySelector(".drag-ghost")?.getBoundingClientRect().top ?? null);
  n0 = await callCount(cp);
  const m7Pd0 = await pdowns();
  await cp.mouse.move(cTail.x, cTail.y);
  await cp.mouse.down();
  await cp.mouse.move(cDrop.x, cDrop.y, { steps: 8 });
  await cp.waitForTimeout(60);
  const m7During = { ghost: await ghosts(cp), top: await ghostTop(), pdowns: (await pdowns()) - m7Pd0 };
  const m7Id = await cp.evaluate(({ x, y }) => {
    const id = window.__PF_QA_PDOWN.filter((p) => p.trusted).at(-1)?.id ?? -1;
    (document.elementFromPoint(x, y) ?? document.body).dispatchEvent(new PointerEvent("pointermove", { pointerId: id, pointerType: "mouse", isPrimary: true, button: -1, buttons: 0, clientX: x, clientY: y + 3, bubbles: true, composed: true }));
    return id;
  }, cDrop);
  await cp.waitForTimeout(60);
  const m7Stale = { ghost: await ghosts(cp), top: await ghostTop(), done: await doneSince(cp, n0) };
  await cp.mouse.up();
  await cp.waitForTimeout(150);
  const m7 = { during: m7During, id: m7Id, stale: m7Stale, done: await doneSince(cp, n0), drilled: await drilledIn(cp) };
  checks.push(["gesture M7: a move that reads the left as already up (button -1, buttons 0 — a move taken late) is only a move: the pointer-armed drag follows it and survives, and the real release commits G1's drop, once", m7.during.ghost === 1 && m7.during.pdowns === 1 && m7.id === 1 && m7.stale.ghost === 1 && m7.during.top !== null && m7.stale.top - m7.during.top > 2 && m7.stale.top - m7.during.top < 4.5 && m7.stale.done.length === 0 && m7.done.length === 1 && isG1Drop(m7.done[0]) && !m7.drilled]);

  // M5 (grip) — the sidebar grip dragged +40, the middle pressed, the left released: +40 commits
  // there and .resizing goes; a move with only the middle held changes nothing.
  await dockTo("sidebar");
  const m5Start = (await persisted()).focusSidebarWidth;
  gc = await centre(grip);
  await fq.mouse.move(gc.x, gc.y);
  await fq.mouse.down();
  await fq.mouse.move(gc.x + 40, gc.y, { steps: 4 });
  await fq.waitForTimeout(60);
  await fq.mouse.down({ button: "middle" });
  await fq.mouse.up();
  await fq.waitForTimeout(350); // the persist debounce
  const m5AtLeft = { saved: (await persisted()).focusSidebarWidth, state: await paneState() };
  await fq.mouse.move(gc.x + 160, gc.y, { steps: 4 });
  await fq.waitForTimeout(60);
  const m5MiddleOnly = await paneState();
  await fq.mouse.up({ button: "middle" });
  await fq.waitForTimeout(350);
  const m5 = { start: m5Start, atLeft: m5AtLeft, middleOnly: m5MiddleOnly, saved: (await persisted()).focusSidebarWidth };
  checks.push(["gesture M5: the grip chorded with the middle button commits its width at the LEFT release, and a move with only the middle held changes nothing", m5.atLeft.saved === m5Start + 40 && !/resizing/.test(m5.atLeft.state.cls) && m5.middleOnly.widthVar === `${m5Start + 40}px` && m5.saved === m5Start + 40]);

  // M6 (handle) — "Pinned three" dragged above "Pinned one", the middle pressed, the left
  // released: one move_focus there, the marker gone, and nothing follows the middle.
  const m6From = await centre(handleOf("Pinned three"));
  const m6To = (await fq.locator(".focus-row", { hasText: "Pinned one" }).boundingBox()).y + 2;
  n0 = await callCount(fq);
  await fq.mouse.move(m6From.x, m6From.y);
  await fq.mouse.down();
  await fq.mouse.move(m6From.x, m6To, { steps: 6 });
  await fq.waitForTimeout(60);
  const m6During = (await paneState()).marker;
  await fq.mouse.down({ button: "middle" });
  await fq.mouse.up();
  await fq.waitForTimeout(120);
  const m6AtLeft = { done: await doneSince(fq, n0), marker: (await paneState()).marker };
  await fq.mouse.move(m6From.x, m6From.y + 40, { steps: 6 });
  await fq.waitForTimeout(60);
  const m6MiddleOnly = (await paneState()).marker;
  await fq.mouse.up({ button: "middle" });
  await fq.waitForTimeout(120);
  const m6 = { during: m6During, atLeft: m6AtLeft, middleOnly: m6MiddleOnly, done: await doneSince(fq, n0) };
  checks.push(["gesture M6: a handle drag chorded with the middle button commits ONE move_focus at the LEFT release; nothing follows the middle", m6.during && !m6.atLeft.marker && m6.atLeft.done.length === 1 && m6.atLeft.done[0].cmd === "move_focus" && m6.atLeft.done[0].args.node === "q3" && m6.atLeft.done[0].args.after === null && !m6.middleOnly && m6.done.length === 1]);
  log.chord = { m1, m1b, m2, m3, m4, m7, m5, m6 };

  // Section 21 (Phase 11) reuses these pages as its desktop controls, and these helpers.
  return {
    checks,
    log,
    pages: { xp, fq, lp, cp },
    helpers: { newPage, WIN, PANE_NODES, touchDrag, compatPress, cancelAt, rowIn, glyphIn, centre, callCount, doneSince, selectedIn, focusedIn, caretIn, ghosts, drilledIn },
  };
})();
const gestureChecks = gesture.checks;

// ---- 17. Two windows share ONE focus pane (the 2026-11-20 desktop hotfix) -----------
// Every window shows one pane. Its ORDER is node data here, so a reorder reaches the other
// windows by the store's own delta, which this stub never applies (the Rust and e2e suites
// pin that half). What this section pins is the hotfix's other half: which rows hide their
// stage bar is ONE set, so a disc click in one window lands in the other, while whether the
// pane is open, and its width, stay per window. Two pages in ONE browser context are two
// windows: they share localStorage, and the stub relays `focus-pane-sync` between them as
// Tauri's `emit` does.
const twoCtx = await b.newContext({ viewport: { width: 1000, height: 700 }, deviceScaleFactor: 2, colorScheme: "dark" });
const twoWin = async (label, width) => {
  const p = await twoCtx.newPage();
  p.on("pageerror", (e) => errors.push(String(e)));
  p.on("console", (m) => {
    if (m.type() === "error") errors.push(m.text());
  });
  await p.addInitScript(tauriStub, { rev: 1, nodes: STAGE_NODES, canUndo: false, canRedo: false, label });
  // Seeded only once per context: the second window must find what the first one wrote.
  await p.addInitScript(
    (seed) => {
      if (localStorage.getItem("pf.focusOrder") === null) localStorage.setItem("pf.focusOrder", JSON.stringify(seed.order));
      const key = `pf.win.${seed.label}`;
      if (localStorage.getItem(key) === null) localStorage.setItem(key, JSON.stringify(seed.win));
    },
    {
      label,
      order: ["st1", "st2", "st3"],
      win: { collapsed: [], hideCompleted: false, fontSize: 16, drill: null, focusPaneExpanded: true, focusPaneLayout: "sidebar", focusSidebarWidth: width, focusTopHeight: "auto" },
    },
  );
  await p.goto(URL_, { waitUntil: "domcontentloaded" });
  await p.waitForSelector(".focus-row", { timeout: 15000 });
  await p.waitForTimeout(450); // past the pane's open animation
  return p;
};
const wa = await twoWin("main", 280);
const wb = await twoWin("w1", 340);
const paneTitles = (p) => p.evaluate(() => [...document.querySelectorAll(".focus-row .focus-title")].map((t) => t.textContent));
const stagesShut = (p) =>
  p.evaluate(() => [...document.querySelectorAll(".focus-row .focus-index")].map((d) => d.getAttribute("aria-label") === "Show stages"));
const paneGeom = (p) =>
  p.evaluate(() => {
    const shell = document.querySelector(".focus-pane-shell");
    return { open: shell.classList.contains("open"), w: Math.round(shell.getBoundingClientRect().width) };
  });
const twoBefore = { a: await paneTitles(wa), b: await paneTitles(wb) };
// Window B: the first row's disc hides its stage bar — in BOTH windows.
// (Every disc click names no label: a window that missed a broadcast must fail a check
// below, not time out looking for a disc that never changed.)
await wb.locator(".focus-row").first().locator(".focus-index").click();
await wb.waitForTimeout(200);
const twoAfterDisc = { a: await stagesShut(wa), b: await stagesShut(wb) };
const twoStoredStages = await wa.evaluate(() => JSON.parse(localStorage.getItem("pf.focusStagesHidden") ?? "null"));
// Window A: the same disc shows it again — in BOTH windows.
await wa.locator(".focus-row").first().locator(".focus-index").click();
await wa.waitForTimeout(200);
const twoAfterBack = { a: await stagesShut(wa), b: await stagesShut(wb) };
// Hide it once more from B, then a broadcast OLDER than the last change a window made or
// applied: stamped at the epoch, claiming nothing is hidden. Both windows ignore it.
await wb.locator(".focus-row").first().locator(".focus-index").click();
await wb.waitForTimeout(200);
await wa.evaluate(() =>
  new BroadcastChannel("pf-qa-events").postMessage({
    event: "focus-pane-sync",
    payload: { stagesHidden: [], at: 1, from: "w9" },
  }),
);
await wb.waitForTimeout(200);
const twoAfterStale = { a: await stagesShut(wa), b: await stagesShut(wb) };
// Per window: each kept its own width, and closing the pane in A leaves B's open.
const twoWidths = { a: await paneGeom(wa), b: await paneGeom(wb) };
await wa.locator('.topbar button[aria-label="Focus sidebar"]').click();
await wa.waitForTimeout(450);
const twoAfterClose = { a: await paneGeom(wa), b: await paneGeom(wb) };
await twoCtx.close();

/** The first launch of the shared set: a store whose windows kept the hidden set per
 * window starts the shared set from the MAIN window's. */
const migCtx = await b.newContext({ viewport: { width: 1000, height: 700 }, deviceScaleFactor: 2, colorScheme: "dark" });
const mig = await migCtx.newPage();
mig.on("pageerror", (e) => errors.push(String(e)));
await mig.addInitScript(tauriStub, { rev: 1, nodes: STAGE_NODES, canUndo: false, canRedo: false });
await mig.addInitScript(() => {
  if (localStorage.getItem("pf.focusOrder") !== null) return;
  localStorage.setItem("pf.focusOrder", JSON.stringify(["st1", "st2", "st3"]));
  localStorage.setItem(
    "pf.win.main",
    JSON.stringify({ collapsed: [], hideCompleted: false, fontSize: 16, drill: null, focusPaneExpanded: true, focusPaneLayout: "sidebar", focusSidebarWidth: 280, focusTopHeight: "auto", focusStagesHidden: ["st2"] }),
  );
});
await mig.goto(URL_, { waitUntil: "domcontentloaded" });
await mig.waitForSelector(".focus-row", { timeout: 15000 });
await mig.waitForTimeout(300);
const migShut = await stagesShut(mig);
const migStored = await mig.evaluate(() => JSON.parse(localStorage.getItem("pf.focusStagesHidden") ?? "null"));
await migCtx.close();

const twoChecks = [
  ["two windows: both show the same pane, in the same order", JSON.stringify(twoBefore.a) === JSON.stringify(twoBefore.b) && twoBefore.a.length === 3],
  ["two windows: a disc click in one hides that row's stage bar in BOTH", JSON.stringify(twoAfterDisc.a) === "[true,false,false]" && JSON.stringify(twoAfterDisc.b) === "[true,false,false]"],
  ["two windows: …and a click in the other shows it again in BOTH", JSON.stringify(twoAfterBack.a) === "[false,false,false]" && JSON.stringify(twoAfterBack.b) === "[false,false,false]"],
  ["two windows: the hidden set is stored once, device-wide", JSON.stringify(twoStoredStages) === '["st1"]'],
  ["two windows: an OLDER broadcast is ignored", JSON.stringify(twoAfterStale.a) === "[true,false,false]" && JSON.stringify(twoAfterStale.b) === "[true,false,false]"],
  ["two windows: each keeps its OWN width", near(twoWidths.a.w, 280) && near(twoWidths.b.w, 340)],
  ["two windows: closing the pane in one leaves the other open", !twoAfterClose.a.open && twoAfterClose.b.open],
  ["first launch: the shared hidden set starts from the main window's", JSON.stringify(migShut) === "[false,true,false]" && JSON.stringify(migStored) === '["st2"]'],
];

// ---- 18. Confirmations WAIT for the answer (the 2026-11-20 desktop hotfix) -----------
// In the real app `window.confirm` is the dialog plugin's ASYNC replacement, so reading it
// synchronously went ahead before the user answered: Cancel did nothing. Every question
// now goes through the plugin's `confirm()` and is awaited (lib/confirm.ts). Here: Cancel
// does nothing, and OK does the thing — Clear Completed, Import, and ⋯ ▸ Delete on a
// subtree of 10+.
const CONFIRM_NODES = [
  node("cf1", null, 0, "A big parent", "bulletPoint"),
  ...Array.from({ length: 11 }, (_, i) => node(`cf1c${i}`, "cf1", i * 1024, `Child ${i}`, "bulletPoint")),
  node("cf2", null, 1024, "Done already", "checkbox", { isCompleted: true, completedAt: 1 }),
];
const cq = await b.newPage({ viewport: { width: 1000, height: 700 }, deviceScaleFactor: 2, colorScheme: "dark" });
cq.on("pageerror", (e) => errors.push(String(e)));
cq.on("console", (m) => {
  if (m.type() === "error") errors.push(m.text());
});
const cqNative = [];
cq.on("dialog", (d) => {
  cqNative.push(d.message());
  void d.dismiss();
});
await cq.addInitScript(tauriStub, { rev: 1, nodes: CONFIRM_NODES, canUndo: false, canRedo: false });
await cq.goto(URL_, { waitUntil: "domcontentloaded" });
await cq.waitForSelector(".node-row", { timeout: 15000 });
await cq.waitForTimeout(300);
const cqCalls = (cmd) => cq.evaluate((c) => window.__PF_QA_CALLS.filter((x) => x.cmd === c).length, cmd);
const cqAsked = () => cq.evaluate(() => (window.__PF_QA_DIALOGS ?? []).length);
const cqArm = () => cq.evaluate(() => { window.__PF_QA_ACCEPT_NEXT = true; });
/** Press `click`, answering Cancel then OK: what was asked, and how often `cmd` ran. */
const cancelThenOk = async (click, cmd) => {
  const a0 = await cqAsked();
  await click();
  await cq.waitForTimeout(150);
  const cancel = { asked: (await cqAsked()) - a0, ran: await cqCalls(cmd) };
  await cqArm();
  await click();
  await cq.waitForTimeout(150);
  return { cancel, ok: { asked: (await cqAsked()) - a0, ran: await cqCalls(cmd) } };
};
await cq.locator('.topbar button[title="Settings"]').click();
await cq.waitForTimeout(200);
const cqClear = await cancelThenOk(() => cq.getByText("Clear Completed…").click(), "clear_completed");
await cq.evaluate(() => { window.__PF_QA_OPEN_PATH = "/tmp/qa-outline.json"; });
const cqImport = await cancelThenOk(() => cq.getByText("Import Outline…").click(), "import_from_file");
await cq.keyboard.press("Escape");
await cq.waitForTimeout(150);
const cqDelete = await cancelThenOk(
  () => cq.evaluate(() => window.__PF_QA_EVENT("row-menu-action", { action: "delete", node: "cf1" })),
  "delete_node",
);
const cqButtons = await cq.evaluate(() => window.__PF_QA_DIALOG_BUTTONS ?? []);
const confirmChecks = [
  ["confirm: Clear Completed — Cancel archives nothing; OK archives", cqClear.cancel.asked === 1 && cqClear.cancel.ran === 0 && cqClear.ok.asked === 2 && cqClear.ok.ran === 1],
  ["confirm: Import — Cancel imports nothing; OK imports", cqImport.cancel.asked === 1 && cqImport.cancel.ran === 0 && cqImport.ok.asked === 2 && cqImport.ok.ran === 1],
  ["confirm: ⋯ ▸ Delete on 10+ nested — Cancel deletes nothing; OK deletes", cqDelete.cancel.asked === 1 && cqDelete.cancel.ran === 0 && cqDelete.ok.asked === 2 && cqDelete.ok.ran === 1],
  ["confirm: no browser-native dialog is ever raised", cqNative.length === 0],
  ["confirm: every desktop question is the plugin's OK / Cancel alert — `buttons: \"OkCancel\"`, six times (Q2.2, T10)", cqButtons.length === 6 && cqButtons.every((x) => x === "OkCancel")],
];

// ---- 19. Mobile keyboard parity (Phase 3): the logger, and its self-check --------------------
// Phase 3's sections share one init script (`kbInit`) on every page they open: it records each
// `keydown` and `beforeinput` with whether the page PREVENTED it — read after the WHOLE dispatch.
// The logger is a window CAPTURE listener that does nothing in the listener but schedule its
// read in a LATER TASK (`setTimeout(…, 0)`), after every listener of every phase (R2:
// parity-phase2 1, the blocker): App's shortcut handler (window BUBBLE) registers after an init
// script's listener, so a bubble logger registered first, read synchronously, read
// `defaultPrevented` before App had prevented anything — and so did a microtask, because for a
// trusted event the microtask checkpoint runs after EACH listener. The same script registers that
// old shape as a throwaway CONTROL, and the self-check below requires the two to disagree, so the
// check is seen to discriminate. It also spies on `document.execCommand` and `Selection.modify`,
// and watches the two editors for formatting elements WebKit would add on its own. The checks
// stage state through the app's OWN modules (a dynamic import of the URL the page loaded
// `/src/state/…` from returns the app's instance on the Vite dev server — `__PF_APP_IMPORT`),
// exactly as the simulator's context hooks do (§9.2).
const kbInit = () => {
  // An unprevented Backspace (with nothing focused), ⌘[ or ⌘] is history navigation in
  // Playwright's WebKit — the app's WKWebView has no history to go to. Same-document entries
  // keep those presses inside this document (the measurement is the page's `preventDefault`,
  // not where the browser would go), and the load count says whether one ever left it.
  try {
    sessionStorage.setItem("pf-kb-loads", String(Number(sessionStorage.getItem("pf-kb-loads") ?? 0) + 1));
    for (let i = 0; i < 400; i++) history.pushState({ pfKb: i }, "", location.href);
  } catch {
    // no history to pad
  }
  // The APP's own instance of a module: the URL the page actually loaded it from. On a Vite dev
  // server that has seen an edit, importers name a changed module with a `?t=` stamp, and a bare
  // `import("/src/…")` would load a SECOND instance — a store nobody renders.
  window.__PF_APP_IMPORT = (path) => {
    const hit = performance
      .getEntriesByType("resource")
      .map((e) => e.name)
      .filter((n) => new URL(n).pathname === path)
      .pop();
    return import(hit ?? path);
  };
  const log = (window.__PF_KB_LOG = []);
  const control = (window.__PF_KB_CONTROL = []);
  const sig = (e) =>
    `${e.metaKey ? "⌘" : ""}${e.ctrlKey ? "⌃" : ""}${e.altKey ? "⌥" : ""}${e.shiftKey ? "⇧" : ""}${e.code && e.code !== "Unidentified" ? e.code : e.key}`;
  const describe = (t) => {
    if (!(t instanceof Element)) return "?";
    if (t.isContentEditable) return t.closest(".tpl-editor") ? "body" : "editor";
    if (t instanceof HTMLInputElement) return t.classList.contains("tpl-name") ? "name" : "input";
    if (t instanceof HTMLTextAreaElement) return "textarea";
    return t.tagName.toLowerCase();
  };
  for (const type of ["keydown", "beforeinput"]) {
    window.addEventListener(
      type,
      (e) => {
        const rec = { type, key: e.key, code: e.code, sig: type === "keydown" ? sig(e) : null, inputType: e.inputType ?? null, target: describe(e.target), trusted: e.isTrusted };
        setTimeout(() => log.push({ ...rec, prevented: e.defaultPrevented }), 0);
      },
      true,
    );
    // The OLD shape (M3.27's negative control): window BUBBLE, registered first, read at once.
    window.addEventListener(type, (e) => control.push({ type, key: e.key, sig: type === "keydown" ? sig(e) : null, prevented: e.defaultPrevented }));
  }
  const spied = (window.__PF_KB_SPY = []);
  const exec = Document.prototype.execCommand;
  Document.prototype.execCommand = function (cmd, ...rest) {
    spied.push({ fn: "execCommand", cmd });
    return exec.call(this, cmd, ...rest);
  };
  const modify = Selection.prototype.modify;
  if (modify) {
    Selection.prototype.modify = function (alter, dir, gran) {
      spied.push({ fn: "modify", alter, dir, gran });
      return modify.call(this, alter, dir, gran);
    };
  }
  // What the page writes to the clipboard (⇧⌘C's markdown): recorded, then written as before.
  const clip = (window.__PF_KB_CLIP = []);
  if (navigator.clipboard?.writeText) {
    const write = navigator.clipboard.writeText.bind(navigator.clipboard);
    navigator.clipboard.writeText = (t) => {
      clip.push(t);
      return write(t).catch(() => {});
    };
  }
  const added = (window.__PF_KB_ADDED = []);
  const WATCH = new Set(["B", "STRONG", "I", "EM", "U", "FONT", "S", "STRIKE", "DIV", "UL", "OL", "LI"]);
  new MutationObserver((ms) => {
    for (const m of ms)
      for (const n of m.addedNodes)
        if (n instanceof Element && WATCH.has(n.tagName) && n.closest(".node-editor, .tpl-editor")) added.push(n.tagName);
  }).observe(document, { subtree: true, childList: true });
};

/** Staging through the app's own modules (the simulator's ⇧F11 / ⇧F12 / F7, §9.2), in the page. */
const P3_STAGE = async ({ ctx, ops, focus, sheet }) => {
  const frames = (n = 2) => new Promise((r) => { const t = (k) => (k <= 0 ? r() : requestAnimationFrame(() => t(k - 1))); t(n); });
  const { useWindowState } = await window.__PF_APP_IMPORT("/src/state/windowState.ts");
  const { useSelection } = await window.__PF_APP_IMPORT("/src/state/selection.ts");
  const { useTemplateEditor } = await window.__PF_APP_IMPORT("/src/state/templateEditor.ts");
  const { closeMenus } = await window.__PF_APP_IMPORT("/src/state/menus.ts");
  const { askOpen, answerAsk } = await window.__PF_APP_IMPORT("/src/state/ask.ts");
  const { selectionOffsets, setSelectionOffsets, serializeEditor } = await window.__PF_APP_IMPORT("/src/lib/caret.ts");
  // The reset every hook does first: ask answered "no", sheet closed without asking, menus
  // closed, node selection cleared, the window put back as the first hook found it, focus dropped.
  if (askOpen()) answerAsk(false);
  useTemplateEditor.getState().close();
  closeMenus();
  useSelection.getState().clear();
  const ws = useWindowState.getState();
  if (!window.__PF_P3_SNAP) {
    window.__PF_P3_SNAP = { collapsed: [...ws.collapsed], drill: ws.drill, back: [...ws.back], forward: [...ws.forward], hideCompleted: ws.hideCompleted, fontSize: ws.fontSize, focusPaneExpanded: ws.focusPaneExpanded };
  } else {
    const s = window.__PF_P3_SNAP;
    useWindowState.setState({ collapsed: new Set(s.collapsed), drill: s.drill, back: [...s.back], forward: [...s.forward], hideCompleted: s.hideCompleted, fontSize: s.fontSize, focusPaneExpanded: s.focusPaneExpanded });
  }
  document.activeElement?.blur?.();
  useWindowState.getState().focusNode(null);
  await frames(2);
  await new Promise((r) => setTimeout(r, 20));
  if (ops?.length) {
    window.__PF_QA_DELTA(ops);
    await frames(2);
  }
  const until = async (ok, max = 90) => {
    for (let i = 0; i < max; i++) {
      if (ok()) return true;
      await frames(1);
    }
    return ok();
  };
  const active = () => {
    const a = document.activeElement;
    if (!(a instanceof Element) || a === document.body) return "body";
    if (a.closest(".tpl-editor")) return "body-editor";
    if (a.classList.contains("node-editor")) return "editor";
    if (a.classList.contains("tpl-name")) return "name";
    return a.tagName.toLowerCase();
  };
  const facts = (extra) => ({ ctx, selection: useSelection.getState().isActive(), drill: useWindowState.getState().drill, active: active(), ...extra });
  if (focus) {
    const ed = () => document.querySelector(`.node-row[data-node-id="${focus.id}"] .node-editor`);
    useWindowState.getState().focusNode(focus.id, "main", focus.at === "end" ? { type: "end" } : { type: "at", offset: focus.sel[0] });
    await until(() => !!ed() && document.activeElement === ed());
    const el = ed();
    if (el && focus.sel && focus.sel[1] !== focus.sel[0]) setSelectionOffsets(el, focus.sel[0], focus.sel[1]);
    await frames(1);
    const sel = el ? selectionOffsets(el) : null;
    return facts({ node: focus.id, text: el ? serializeEditor(el) : null, sel: sel ? [sel.start, sel.end] : null });
  }
  if (sheet) {
    useTemplateEditor.setState({ draft: { id: null, name: "", body: "abc", updatedAt: null, epoch: (window.__PF_P3_EPOCH = (window.__PF_P3_EPOCH ?? 1e9) + 1) } });
    await until(() => !!document.querySelector(".tpl-sheet"));
    await frames(2);
    const body = document.querySelector(".tpl-editor");
    body?.focus({ preventScroll: true });
    if (body) setSelectionOffsets(body, 3, 3);
    await frames(1);
    const sel = body ? selectionOffsets(body) : null;
    return facts({ text: body ? serializeEditor(body) : null, sel: sel ? [sel.start, sel.end] : null });
  }
  return facts({});
};

const P3_NODE = (id, parent, position, text, kind = "bulletPoint") => node(id, parent, position, text, kind);
/** The staged-leaf contract (§9.2): `ctx` (a root bullet, first in the outline) whose children are
 * the plain leaf `first` and, LAST, the plain leaf `abc` — a fresh id each time, the previous one
 * deleted. Answers the stage args. */
let p3LeafN = 0;
const p3Leaf = (prev) => {
  const id = `p3leaf${++p3LeafN}`;
  return {
    id,
    args: {
      ctx: "editor",
      ops: [
        ...(prev ? [{ type: "delete", id: prev }] : []),
        { type: "upsert", node: P3_NODE("p3ctx", null, -4096, "ctx") },
        { type: "upsert", node: P3_NODE("p3first", "p3ctx", 0, "first") },
        { type: "upsert", node: P3_NODE(id, "p3ctx", 1024 + p3LeafN, "abc") },
      ],
      focus: { id, at: "end", sel: [3, 3] },
    },
  };
};
/** A context as the simulator's judge requires it (§7): the expected active element, no node
 * selection, not drilled, and (editor / sheet) the staged text with the caret at 3. */
const p3ContextHeld = (f, want) =>
  !!f && f.selection === false && f.drill === null &&
  (want === "blurred" ? f.active === "body" : want === "sheet" ? f.active === "body-editor" && f.text === "abc" && JSON.stringify(f.sel) === "[3,3]" : f.active === "editor" && f.text === "abc" && JSON.stringify(f.sel) === "[3,3]");

/** A Playwright key for a matrix row: its modifiers, then its CODE ("Meta+Shift+BracketLeft"). */
const pwCombo = (r) => [r.meta && "Meta", r.ctrl && "Control", r.alt && "Alt", r.shift && "Shift", r.code].filter(Boolean).join("+");
const kbFrames = (pg) => pg.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 0)))));
/** Press `combo` and answer the logger's (and the control's) record of that keydown. */
const kbPress = async (pg, combo, sig) => {
  await pg.evaluate(() => {
    window.__PF_KB_LOG.length = 0;
    window.__PF_KB_CONTROL.length = 0;
  });
  await pg.keyboard.press(combo);
  await kbFrames(pg);
  return pg.evaluate((s) => ({
    rec: window.__PF_KB_LOG.find((x) => x.type === "keydown" && x.sig === s) ?? null,
    control: window.__PF_KB_CONTROL.find((x) => x.type === "keydown" && x.sig === s) ?? null,
  }), sig);
};

const P3_SNAPSHOT = { rev: 1, nodes: NODES.map((n) => ({ ...n })), canUndo: false, canRedo: false };
/** The DESKTOP page Phase 3 compares against: the same stub and snapshot, 1024 × 1366 so soft wraps
 * match the mobile page's. */
const p3Desktop = async () => {
  const p = await b.newPage({ viewport: { width: 1024, height: 1366 }, deviceScaleFactor: 2, colorScheme: "dark" });
  p.on("pageerror", (e) => errors.push(String(e)));
  p.on("console", (m) => {
    if (m.type() === "error") errors.push(m.text());
  });
  await p.addInitScript(tauriStub, P3_SNAPSHOT);
  await p.addInitScript(kbInit);
  await p.goto(URL_, { waitUntil: "domcontentloaded" });
  await p.waitForSelector(".node-row", { timeout: 15000 });
  await p.waitForTimeout(200);
  return p;
};
const p3Mobile = () => shellPage(P3_SNAPSHOT, { init: kbInit });

const dp = await p3Desktop();
// The self-check, before anything is judged or written: ⌘= in a focused row and ⌘[ with nothing
// focused are prevented ONLY by App's window-bubble handler, so the logger must read `true` for
// both — and the old shape, `false`, or the check has stopped discriminating (M3.27).
const kbSelf = {};
{
  let s = p3Leaf(null);
  kbSelf.editorCtx = await dp.evaluate(P3_STAGE, s.args);
  kbSelf.equal = await kbPress(dp, "Meta+Equal", "⌘Equal");
  kbSelf.blurredCtx = await dp.evaluate(P3_STAGE, { ctx: "blurred", ops: [{ type: "delete", id: s.id }] });
  kbSelf.back = await kbPress(dp, "Meta+BracketLeft", "⌘BracketLeft");
  await dp.evaluate(P3_STAGE, { ctx: "blurred" });
}
const kbSelfOk = kbSelf.equal.rec?.prevented === true && kbSelf.back.rec?.prevented === true;
const kbSelfDiscriminates = kbSelf.equal.control?.prevented === false && kbSelf.back.control?.prevented === false;
if (!kbSelfOk) console.log("qa: the logger cannot see App's preventDefault — section 20 writes no truth file", JSON.stringify(kbSelf));

// The mobile page Phase 3 checks on (section 13 already owns `kp`).
const kbm = await p3Mobile();

// ---- 19 · the keyboard traits (Phase 3.2) ---------------------------------------------------
// On mobile every text surface carries the four attributes that turn the iOS keyboard's smart
// punctuation, autocorrect, auto-capitalisation and inline predictions off (`lib/textTraits.ts`):
// the row editor, the note, the template sheet's name and body — and every other text input,
// textarea and contenteditable reachable there, the pairing field (`[data-private]`) aside. On the
// desktop NONE of them: `spellcheck="false"` is WebKit's hard gate on macOS Text Replacement.
const P3_TRAITS = ["spellcheck", "autocorrect", "autocapitalize", "writingsuggestions"];
const TRAITS_ON = { spellcheck: "false", autocorrect: "off", autocapitalize: "none", writingsuggestions: "false" };
const traitsSweep = (pg) =>
  pg.evaluate((names) => {
    const els = [...document.querySelectorAll('input[type="text"], input:not([type]), textarea, [contenteditable]')].filter((el) => !el.closest("[data-private]"));
    return els.map((el) => ({ el: el.className || el.tagName.toLowerCase(), attrs: Object.fromEntries(names.map((n) => [n, el.getAttribute(n)])) }));
  }, P3_TRAITS);
/** The four surfaces, each reached as a user reaches it, and what each (and everything editable
 * beside it) carries. */
const traitsOf = async (pg) => {
  const out = {};
  const leaf = p3Leaf(null);
  await pg.evaluate(P3_STAGE, leaf.args);
  out.row = await traitsSweep(pg);
  await pg.evaluate(async (id) => {
    const { useWindowState } = await window.__PF_APP_IMPORT("/src/state/windowState.ts");
    useWindowState.getState().focusNode(id, "note");
    for (let i = 0; i < 60 && !document.querySelector(".note-textarea"); i++) await new Promise((r) => requestAnimationFrame(r));
  }, leaf.id);
  out.note = await traitsSweep(pg);
  await pg.evaluate(P3_STAGE, { ctx: "sheet", sheet: true });
  out.sheet = await traitsSweep(pg);
  await pg.evaluate(P3_STAGE, { ctx: "blurred", ops: [{ type: "delete", id: leaf.id }] });
  return out;
};
const traitsMobile = await traitsOf(kbm);
const traitsDesktop = await traitsOf(dp);
const findSurface = (list, cls) => list.find((x) => typeof x.el === "string" && x.el.split(" ").includes(cls));
const carries = (x) => !!x && P3_TRAITS.every((n) => x.attrs[n] === TRAITS_ON[n]);
const bare = (x) => !!x && P3_TRAITS.every((n) => x.attrs[n] === null);
/** Section 19's checks (Phase 3; each step adds its own). */
const kbChecks = [
  ["19 · traits: mobile — the row editor carries spellcheck=false, autocorrect=off, autocapitalize=none, writingsuggestions=false", carries(findSurface(traitsMobile.row, "node-editor"))],
  ["19 · traits: mobile — so does the note", carries(findSurface(traitsMobile.note, "note-textarea"))],
  ["19 · traits: mobile — and the template sheet's name and body", carries(findSurface(traitsMobile.sheet, "tpl-name")) && carries(findSurface(traitsMobile.sheet, "tpl-editor"))],
  ["19 · traits: mobile — every text input, textarea and contenteditable reachable there carries them (the pairing field aside)", [...traitsMobile.row, ...traitsMobile.note, ...traitsMobile.sheet].length >= 4 && [...traitsMobile.row, ...traitsMobile.note, ...traitsMobile.sheet].every(carries)],
  ["19 · traits: the desktop page — none of the four attributes on the row, the note, the sheet's name or body (Text Replacement stays alive)", ["row", "note", "sheet"].every((k) => traitsDesktop[k].length > 0 && traitsDesktop[k].every(bare)) && !!findSurface(traitsDesktop.note, "note-textarea") && !!findSurface(traitsDesktop.sheet, "tpl-name")],
];

// ---- 19 · the native key bridge (Phase 3.1, the page half) -----------------------------------
// Native code turns a View command (⌘= ⌘− ⌘0 ⌘[ ⌘] ⌘E ⌘D ⌘⇧E ⌘⇧D ⌥⇧F), an edit action or UIKit's
// undo into ONE `input://key` event, and the page dispatches ONE untrusted keydown where a real one
// would have gone (`lib/nativeInput.ts`), so every handler runs as for the key. Sent here as the
// stub's event, exactly as tauri delivers it. The ⌘= payload is `native_keys`' own serde literal,
// verbatim — cargo pins that it occurs in this file, so the two suites meet at the string.
const NATIVE_EQUAL = '{"key":"=","code":"Equal","meta":true,"shift":false,"alt":false,"ctrl":false,"via":"menu"}';
const nk = (key, code, m = {}, via = "menu") => ({ key, code, meta: !!m.meta, shift: !!m.shift, alt: !!m.alt, ctrl: !!m.ctrl, via });
const VIEW_PAYLOADS = {
  "⌘Equal": JSON.parse(NATIVE_EQUAL),
  "⌘Minus": nk("-", "Minus", { meta: true }),
  "⌘Digit0": nk("0", "Digit0", { meta: true }),
  "⌘BracketLeft": nk("[", "BracketLeft", { meta: true }),
  "⌘BracketRight": nk("]", "BracketRight", { meta: true }),
  // Back's and Forward's hidden aliases (R10): the matrix's own key, "[" / "]" with ⌘⇧.
  "⌘⇧BracketLeft": nk("[", "BracketLeft", { meta: true, shift: true }),
  "⌘⇧BracketRight": nk("]", "BracketRight", { meta: true, shift: true }),
  "⌘KeyE": nk("e", "KeyE", { meta: true }),
  "⌘KeyD": nk("d", "KeyD", { meta: true }),
  "⌘⇧KeyE": nk("e", "KeyE", { meta: true, shift: true }),
  "⌘⇧KeyD": nk("d", "KeyD", { meta: true, shift: true }),
  "⌥⇧KeyF": nk("Ï", "KeyF", { alt: true, shift: true }),
};
const UNDO_PAYLOAD = nk("z", "KeyZ", { meta: true }, "undo");
/** Send one payload as native code would, and let it land (a collapse animates: `settle` waits it out). */
const bridgeKey = async (pg, p, settle = 0) => {
  await pg.evaluate((x) => window.__PF_QA_EVENT("input://key", x), p);
  await kbFrames(pg);
  if (settle) await pg.waitForTimeout(settle);
};
/** What a bridged key can move: the font (the store's and the computed size of the first row and of
 * the sheet's body), the drill, the collapsed set, the focus pane, the focused row and its caret,
 * the body's text, and the invokes. */
const bridgeState = (pg) =>
  pg.evaluate(async () => {
    const { useWindowState } = await window.__PF_APP_IMPORT("/src/state/windowState.ts");
    const { selectionOffsets, serializeEditor } = await window.__PF_APP_IMPORT("/src/lib/caret.ts");
    const ws = useWindowState.getState();
    const row = document.querySelector(".node-row");
    const a = document.activeElement;
    const ed = a instanceof HTMLElement && a.classList.contains("node-editor") ? a : null;
    const sel = ed ? selectionOffsets(ed) : null;
    const tpl = document.querySelector(".tpl-editor");
    return {
      font: ws.fontSize,
      rowPx: row ? parseFloat(getComputedStyle(row).fontSize) : null,
      tplPx: tpl ? parseFloat(getComputedStyle(tpl).fontSize) : null,
      body: tpl ? serializeEditor(tpl) : null,
      drill: ws.drill,
      collapsed: [...ws.collapsed].sort(),
      pane: ws.focusPaneExpanded,
      paneOpen: !!document.querySelector(".focus-pane-shell.open"),
      active: ed ? `editor:${ed.closest(".node-row")?.getAttribute("data-node-id")}` : !a || a === document.body ? "body" : a.closest(".tpl-editor") ? "tpl-editor" : a.className,
      sel: sel ? [sel.start, sel.end] : null,
      // Every invoke but the debug log's (`dbg` → `log_msg`, which records, never acts).
      calls: window.__PF_QA_CALLS.filter((c) => c.cmd !== "log_msg").length,
      cmds: window.__PF_QA_CALLS.map((c) => c.cmd),
      undoCalls: window.__PF_QA_CALLS.filter((c) => c.cmd === "undo" || c.cmd === "redo").length,
      firstShown: !!document.querySelector('.node-row[data-node-id="p3first"]'),
    };
  });
/** A real bullet click: the glyph of `id`'s row, pressed and released in place (a drill). */
const clickBullet = async (pg, id) => {
  const r = await pg.evaluate((i) => {
    const g = document.querySelector(`.node-row[data-node-id="${i}"] .glyph-slot`)?.getBoundingClientRect();
    return g ? { x: g.left + g.width / 2, y: g.top + g.height / 2 } : null;
  }, id);
  if (!r) return false;
  await pg.mouse.click(r.x, r.y);
  await kbFrames(pg);
  await pg.waitForTimeout(150);
  return true;
};

const bridgeRun = { font: [], fold: [], all: [], pane: [], drill: [], sheet: [], claim: {}, claimCtx: {}, ask: [], desk: [] };
{
  const pg = kbm;
  // A PARENT focused, its caret at the end of "ctx": `first` and the staged leaf are its children.
  const leaf = p3Leaf(null);
  bridgeRun.ctx = await pg.evaluate(P3_STAGE, { ...leaf.args, focus: { id: "p3ctx", at: "end", sel: [3, 3] } });
  bridgeRun.font.push(await bridgeState(pg));
  for (const k of ["⌘Equal", "⌘Equal", "⌘Minus", "⌘Digit0"]) {
    await bridgeKey(pg, VIEW_PAYLOADS[k]);
    bridgeRun.font.push(await bridgeState(pg));
  }
  bridgeRun.fold.push(await bridgeState(pg));
  for (const k of ["⌘KeyE", "⌘KeyD"]) {
    await bridgeKey(pg, VIEW_PAYLOADS[k], 600);
    bridgeRun.fold.push(await bridgeState(pg));
  }
  for (const k of ["⌘⇧KeyE", "⌘⇧KeyD"]) {
    await bridgeKey(pg, VIEW_PAYLOADS[k], 600);
    bridgeRun.all.push(await bridgeState(pg));
  }
  bridgeRun.pane.push(await bridgeState(pg));
  for (const k of ["⌥⇧KeyF", "⌥⇧KeyF"]) {
    await bridgeKey(pg, VIEW_PAYLOADS[k], 400);
    bridgeRun.pane.push(await bridgeState(pg));
  }
  // The drill: a bullet click into `ctx`, another into `first`; then ⌘[ back ONE level and ⌘] forward,
  // and the same again from their hidden aliases ⌘⇧[ / ⌘⇧] (R10).
  await pg.evaluate(P3_STAGE, { ctx: "blurred" });
  bridgeRun.clicked = (await clickBullet(pg, "p3ctx")) && (await clickBullet(pg, "p3first"));
  bridgeRun.drill.push(await bridgeState(pg));
  for (const k of ["⌘BracketLeft", "⌘BracketRight", "⌘⇧BracketLeft", "⌘⇧BracketRight"]) {
    await bridgeKey(pg, VIEW_PAYLOADS[k], 200);
    bridgeRun.drill.push(await bridgeState(pg));
  }
  // The template sheet: ⌘= scales its body, ⌘[ does nothing; UIKit's undo undoes the BODY.
  bridgeRun.sheetCtx = await pg.evaluate(P3_STAGE, { ctx: "sheet", sheet: true });
  bridgeRun.sheet.push(await bridgeState(pg));
  for (const k of ["⌘Equal", "⌘BracketLeft"]) {
    await bridgeKey(pg, VIEW_PAYLOADS[k]);
    bridgeRun.sheet.push(await bridgeState(pg));
  }
  await pg.keyboard.type("xyz", { delay: 20 });
  await kbFrames(pg);
  bridgeRun.sheet.push(await bridgeState(pg));
  await bridgeKey(pg, UNDO_PAYLOAD, 100);
  bridgeRun.sheet.push(await bridgeState(pg));
  // The claim (insurance; M3.22): a TRUSTED ⌘[ in the sheet's body is prevented on mobile — nothing
  // else prevents ⌘[ there — and ⌥⇧F is not (the Mac types "Ï"); on the desktop page neither is.
  // Each press is judged only against a sheet its stage confirms (review R18): with the sheet not
  // staged, App's own ⌘[ would prevent it on its own.
  for (const [name, p] of [["mobile", kbm], ["desktop", dp]]) {
    bridgeRun.claimCtx[`${name}:back`] = await p.evaluate(P3_STAGE, { ctx: "sheet", sheet: true });
    bridgeRun.claim[`${name}:back`] = (await kbPress(p, "Meta+BracketLeft", "⌘BracketLeft")).rec;
    bridgeRun.claimCtx[`${name}:pane`] = await p.evaluate(P3_STAGE, { ctx: "sheet", sheet: true });
    bridgeRun.claim[`${name}:pane`] = (await kbPress(p, "Alt+Shift+KeyF", "⌥⇧KeyF")).rec;
  }
  // Behind an ask (⋯ ▸ Delete on a subtree of ten): every payload is swallowed with the question up.
  const big = [{ type: "upsert", node: P3_NODE("p3big", null, -8192, "big") }, ...Array.from({ length: 10 }, (_, i) => ({ type: "upsert", node: P3_NODE(`p3big${i}`, "p3big", i * 1024, `kid ${i}`) }))];
  await pg.evaluate(P3_STAGE, { ctx: "blurred", ops: big });
  await pg.evaluate(() => window.__PF_QA_EVENT("row-menu-action", { action: "delete", node: "p3big" }));
  bridgeRun.askUp = await pg.evaluate(async () => {
    const { askOpen } = await window.__PF_APP_IMPORT("/src/state/ask.ts");
    for (let i = 0; i < 60 && !askOpen(); i++) await new Promise((r) => requestAnimationFrame(r));
    return askOpen();
  });
  bridgeRun.ask.push(await bridgeState(pg));
  for (const p of [...Object.values(VIEW_PAYLOADS), UNDO_PAYLOAD]) await bridgeKey(pg, p);
  await pg.waitForTimeout(300);
  bridgeRun.ask.push(await bridgeState(pg));
  await pg.evaluate(P3_STAGE, { ctx: "blurred", ops: [{ type: "delete", id: leaf.id }, ...big.map((o) => ({ type: "delete", id: o.node.id })).reverse()] });
}
{
  // The desktop page takes no `input://key`: the twelve View payloads and the undo change nothing.
  const leaf = p3Leaf(null);
  await dp.evaluate(P3_STAGE, { ...leaf.args, focus: { id: "p3ctx", at: "end", sel: [3, 3] } });
  bridgeRun.desk.push(await bridgeState(dp));
  for (const p of [...Object.values(VIEW_PAYLOADS), UNDO_PAYLOAD]) await bridgeKey(dp, p);
  await dp.waitForTimeout(300);
  bridgeRun.desk.push(await bridgeState(dp));
  await dp.evaluate(P3_STAGE, { ctx: "blurred", ops: [{ type: "delete", id: leaf.id }] });
}
if (process.env.PF_QA_P3_TRACE) {
  const fresh = (a, b) => b.cmds.slice(a.cmds.length);
  console.log("bridge new invokes: ask", JSON.stringify(fresh(...bridgeRun.ask)), "desk", JSON.stringify(fresh(...bridgeRun.desk)), "fold", JSON.stringify(fresh(bridgeRun.fold[0], bridgeRun.fold[2])));
}
{
  const [f0, f1, f2, f3, f4] = bridgeRun.font;
  const kept = (s) => s.active === "editor:p3ctx" && JSON.stringify(s.sel) === "[3,3]";
  const [d0, d1, d2] = bridgeRun.fold;
  const [a1, a2] = bridgeRun.all;
  const [p0, p1, p2] = bridgeRun.pane;
  const [r0, r1, r2, r3, r4] = bridgeRun.drill;
  const [t0, t1, t2, t3, t4] = bridgeRun.sheet;
  const [k0, k1] = bridgeRun.ask;
  const [w0, w1] = bridgeRun.desk;
  const same = (a, b) => a.font === b.font && a.rowPx === b.rowPx && a.drill === b.drill && JSON.stringify(a.collapsed) === JSON.stringify(b.collapsed) && a.pane === b.pane && a.calls === b.calls;
  const c = bridgeRun.claim;
  kbChecks.push(
    ["19 · bridge: ⌘= ⌘= ⌘− ⌘0 from the View menu move the font +1, +1, −1 and back to the default — the first row's computed size with it, ONE step per payload — and the focused row keeps its caret", f0.font === 14 && f1.font === 15 && f2.font === 16 && f3.font === 15 && f4.font === 14 && f1.rowPx === f0.rowPx + 1 && f2.rowPx === f0.rowPx + 2 && f3.rowPx === f0.rowPx + 1 && f4.rowPx === f0.rowPx && [f0, f1, f2, f3, f4].every(kept)],
    ["19 · bridge: ⌘E / ⌘D on a focused parent hide and show its children, and the row keeps focus and its caret", d0.firstShown && d1.collapsed.includes("p3ctx") && !d1.firstShown && !d2.collapsed.includes("p3ctx") && d2.firstShown && [d0, d1, d2].every(kept)],
    ["19 · bridge: ⌘⇧E / ⌘⇧D collapse and expand every parent", a1.collapsed.includes("p3ctx") && a1.collapsed.includes("n1") && a1.collapsed.includes("n3") && a2.collapsed.length === 0],
    ["19 · bridge: ⌥⇧F toggles the focus pane open and shut", p1.pane !== p0.pane && p1.paneOpen !== p0.paneOpen && p2.pane === p0.pane && p2.paneOpen === p0.paneOpen],
    ["19 · bridge: after a bullet-click drill (ctx, then first), ⌘[ goes back ONE level and ⌘] forward again — and so do their hidden aliases ⌘⇧[ / ⌘⇧] (R10)", bridgeRun.clicked && r0.drill === "p3first" && r1.drill === "p3ctx" && r2.drill === "p3first" && r3.drill === "p3ctx" && r4.drill === "p3first"],
    ["19 · bridge: with the template sheet open, ⌘= scales the body's computed font one step and ⌘[ changes nothing", p3ContextHeld(bridgeRun.sheetCtx, "sheet") && t1.tplPx === t0.tplPx + 1 && t1.font === t0.font + 1 && t2.font === t1.font && t2.drill === t1.drill && t2.body === "abc"],
    ["19 · bridge: UIKit's undo (via undo) with the sheet's body focused undoes the BODY's typing, and no undo reaches the store", t3.body === "abcxyz" && t4.body === "abc" && t4.undoCalls === t0.undoCalls],
    ["19 · claim: on mobile a TRUSTED ⌘[ in the sheet's body is prevented (claimMenuKeys — nothing else prevents it there) and ⌥⇧F is not; on the desktop page neither is — each press in a sheet its stage confirmed (M3.22, R18)", ["mobile:back", "mobile:pane", "desktop:back", "desktop:pane"].every((k) => p3ContextHeld(bridgeRun.claimCtx[k], "sheet")) && c["mobile:back"]?.prevented === true && c["mobile:pane"]?.prevented === false && c["desktop:back"]?.prevented === false && c["desktop:pane"]?.prevented === false],
    ["19 · bridge behind an ask (⋯ ▸ Delete on ten): none of the twelve View payloads nor UIKit's undo moves the font, the drill, the collapsed set or the pane, and nothing is invoked", bridgeRun.askUp === true && same(k0, k1)],
    ["19 · bridge: the desktop page takes no input://key — the twelve View payloads and the undo change nothing and invoke nothing", same(w0, w1) && w0.active === w1.active && JSON.stringify(w0.sel) === JSON.stringify(w1.sel)],
  );
}

// ---- 19 · the pinch (Phase 3.1): the trackpad's native route and WebKit's finger route ----------
// iPadOS hands the page no `gesture*` event for a TRACKPAD pinch (a transform event, never two
// touches), so a native recognizer sends `input://pinch` ({phase, scale}) and App scales from the
// SAME anchor the `gesture*` route uses: anchored, never compounding; a second start mid-gesture
// leaves the anchor alone; a change after the end does nothing. Either route obeys what a key does
// on mobile (principle 8): behind a question nothing moves (AskHost swallows keys, never gestures),
// and a start closes an open in-app menu. WebKit's FINGER pinch (`gesture*`) gets the same two
// guards, on mobile only. The desktop's `gesture*` path — which no qa check pinned before — is
// pinned first, on `dp`, and was seen green on the old code; the desktop takes no `input://pinch`.
const nativePinch = async (pg, phase, scale) => {
  await pg.evaluate(([ph, sc]) => window.__PF_QA_EVENT("input://pinch", sc === null ? { phase: ph } : { phase: ph, scale: sc }), [phase, scale ?? null]);
  await kbFrames(pg);
};
/** A finger pinch's `gesture*` event as iOS WebKit sends it: App reads only its `scale`. */
const fingerPinch = async (pg, type, scale) => {
  await pg.evaluate(([t, sc]) => {
    const e = new Event(t, { bubbles: true, cancelable: true });
    Object.defineProperty(e, "scale", { value: sc });
    document.body.dispatchEvent(e);
  }, [type, scale]);
  await kbFrames(pg);
};
const pinchFont = (pg) => pg.evaluate(async () => (await window.__PF_APP_IMPORT("/src/state/windowState.ts")).useWindowState.getState().fontSize);
/** Whether an in-app menu is OPEN — the menus' own state: a closed panel stays in the DOM through
 * its exit animation (inert, aria-hidden), so its presence says nothing. */
const pinchMenuUp = (pg) => pg.evaluate(async () => (await window.__PF_APP_IMPORT("/src/state/menus.ts")).useMenus.getState().open !== null);
/** Open a row's in-app ⋯ menu (the app's own `openRowMenu`) and wait for it to show. */
const pinchOpenMenu = (pg) =>
  pg.evaluate(async () => {
    const { openRowMenu } = await window.__PF_APP_IMPORT("/src/state/menus.ts");
    const row = document.querySelector(".node-row[data-node-id]");
    if (!row) return false;
    void openRowMenu(row.getAttribute("data-node-id"), row);
    const { useMenus } = await window.__PF_APP_IMPORT("/src/state/menus.ts");
    for (let i = 0; i < 90 && !(useMenus.getState().open && document.querySelector('[data-row-actions-menu]:not([aria-hidden="true"])')); i++) await new Promise((r) => requestAnimationFrame(r));
    return useMenus.getState().open !== null && !!document.querySelector('[data-row-actions-menu]:not([aria-hidden="true"])');
  });
const pinchRun = {};
{
  // The desktop's finger route: gesturestart + gesturechange (scale 1.5) → round(base × 1.5).
  await dp.evaluate(P3_STAGE, { ctx: "blurred" });
  const base = await pinchFont(dp);
  await fingerPinch(dp, "gesturestart", 1);
  await fingerPinch(dp, "gesturechange", 1.5);
  const moved = await pinchFont(dp);
  await fingerPinch(dp, "gestureend", 1.5);
  // …and the native route is not listened for on the desktop.
  await dp.evaluate(P3_STAGE, { ctx: "blurred" });
  await nativePinch(dp, "start");
  await nativePinch(dp, "change", 1.5);
  await nativePinch(dp, "end");
  pinchRun.desk = { base, moved, native: await pinchFont(dp) };
  await dp.evaluate(P3_STAGE, { ctx: "blurred" });
}
{
  const pg = kbm;
  await pg.evaluate(P3_STAGE, { ctx: "blurred" });
  const base = await pinchFont(pg);
  const seq = [];
  await nativePinch(pg, "start");
  await nativePinch(pg, "change", 1.5);
  seq.push(await pinchFont(pg));
  await nativePinch(pg, "change", 1.25);
  seq.push(await pinchFont(pg));
  // A second start mid-gesture: the anchor stays the first one's.
  await nativePinch(pg, "start");
  await nativePinch(pg, "change", 1.5);
  seq.push(await pinchFont(pg));
  await nativePinch(pg, "end");
  // A change with no start after the end: nothing.
  await nativePinch(pg, "change", 2);
  seq.push(await pinchFont(pg));
  pinchRun.native = { base, seq };
  // A start with an in-app ⋯ menu open closes it — on both routes.
  await pg.evaluate(P3_STAGE, { ctx: "blurred" });
  const up1 = await pinchOpenMenu(pg);
  await nativePinch(pg, "start");
  const after1 = await pinchMenuUp(pg);
  await nativePinch(pg, "end");
  await pg.evaluate(P3_STAGE, { ctx: "blurred" });
  const up2 = await pinchOpenMenu(pg);
  await fingerPinch(pg, "gesturestart", 1);
  const after2 = await pinchMenuUp(pg);
  await fingerPinch(pg, "gestureend", 1);
  pinchRun.menu = { up1, after1, up2, after2 };
  // Behind a question (⋯ ▸ Delete on a subtree of ten): neither route moves the font.
  const big = [{ type: "upsert", node: P3_NODE("p3pinchbig", null, -8192, "big") }, ...Array.from({ length: 10 }, (_, i) => ({ type: "upsert", node: P3_NODE(`p3pinchbig${i}`, "p3pinchbig", i * 1024, `kid ${i}`) }))];
  await pg.evaluate(P3_STAGE, { ctx: "blurred", ops: big });
  await pg.evaluate(() => window.__PF_QA_EVENT("row-menu-action", { action: "delete", node: "p3pinchbig" }));
  const askUp = await pg.evaluate(async () => {
    const { askOpen } = await window.__PF_APP_IMPORT("/src/state/ask.ts");
    for (let i = 0; i < 60 && !askOpen(); i++) await new Promise((r) => requestAnimationFrame(r));
    return askOpen();
  });
  const before = await pinchFont(pg);
  await nativePinch(pg, "start");
  await nativePinch(pg, "change", 1.5);
  const nativeBehind = await pinchFont(pg);
  await nativePinch(pg, "end");
  await fingerPinch(pg, "gesturestart", 1);
  await fingerPinch(pg, "gesturechange", 1.5);
  const fingerBehind = await pinchFont(pg);
  await fingerPinch(pg, "gestureend", 1.5);
  pinchRun.ask = { askUp, before, nativeBehind, fingerBehind };
  await pg.evaluate(P3_STAGE, { ctx: "blurred", ops: big.map((o) => ({ type: "delete", id: o.node.id })).reverse() });
}
if (process.env.PF_QA_P3_TRACE) console.log("pinch", JSON.stringify(pinchRun));
{
  const clampRound = (x) => Math.min(40, Math.max(9, Math.round(x)));
  const { desk, native, menu, ask } = pinchRun;
  const b = native.base;
  kbChecks.push(
    ["19 · pinch: the DESKTOP page's finger route — gesturestart then gesturechange (scale 1.5) sets the font to round(base × 1.5) (pinned on the old code first; the desktop's guard)", desk.moved === clampRound(desk.base * 1.5) && desk.moved !== desk.base],
    ["19 · pinch: the desktop page takes no input://pinch — the font stays", desk.native === desk.base],
    ["19 · pinch: input://pinch start + change 1.5 → round(base × 1.5); change 1.25 → round(base × 1.25), anchored at the start, never compounding", native.seq[0] === clampRound(b * 1.5) && native.seq[1] === clampRound(b * 1.25) && native.seq[0] !== b],
    ["19 · pinch: a second start mid-gesture leaves the anchor alone (change 1.5 → round(base × 1.5) again)", native.seq[2] === clampRound(b * 1.5)],
    ["19 · pinch: after the end, a change with no start changes nothing", native.seq[3] === native.seq[2]],
    ["19 · pinch: a native start with an in-app ⋯ menu open closes it", menu.up1 === true && menu.after1 === false],
    ["19 · pinch: a finger gesturestart with an in-app ⋯ menu open closes it (mobile)", menu.up2 === true && menu.after2 === false],
    ["19 · pinch behind an ask (⋯ ▸ Delete on ten): neither a native pinch nor a finger pinch moves the font", ask.askUp === true && ask.nativeBehind === ask.before && ask.fingerBehind === ask.before],
  );
}

// ---- 19 · the controlled editors under iPadOS input (Phase 3.3): format, history, Enter, newlines --
// iPadOS also reaches a controlled editor's DOM by KEYLESS routes, each only a cancelable
// `beforeinput`: the edit menu's Bold / Italic / Underline (`formatBold` …), its other formats and
// its lists (`insertUnorderedList` would build <ul><li>), WebKit's own undo stack (`historyUndo`), a
// paragraph and a line break, a dictated newline (`insertText` holding one). On mobile the row editor
// and the template body claim them (`lib/mobileInput.ts`): a style runs the ⌘B / ⌘I / ⌘U code
// (`toggleStyle`; the template body has none and swallows it), the rest is swallowed, routed as ONE
// synthetic key (⌘Z, Enter, ⇧Enter — `PAGE_SYNTHESIZED`) or spliced as a paste of the text would be;
// a `""` beforeinput is never cancelled (principle 5). Driven here by `execCommand` and Playwright's
// `insertText`, which fire exactly those events (design-p3 §0, P1). The desktop page attaches nothing.
let edN = 0;
/** What the claims checks read after one action: the logger's beforeinputs and keydowns, the
 * formatting elements WebKit added, the spies, the invokes since `mark`, the row's last set_text,
 * its DOM, the first run's computed style, the focus, and (in a sheet) the body. */
const edRead = (pg, id, mark) =>
  pg.evaluate(
    async ({ id, mark }) => {
      const { serializeEditor } = await window.__PF_APP_IMPORT("/src/lib/caret.ts");
      const calls = window.__PF_QA_CALLS.slice(mark).filter((c) => c.cmd !== "log_msg");
      const sets = id ? calls.filter((c) => c.cmd === "set_text" && c.args.node === id) : [];
      const last = sets[sets.length - 1]?.args ?? null;
      const ed = id ? document.querySelector(`.node-row[data-node-id="${id}"] .node-editor`) : null;
      const tpl = document.querySelector(".tpl-editor");
      let run = null;
      if (ed) {
        const t = document.createTreeWalker(ed, NodeFilter.SHOW_TEXT).nextNode();
        const cs = t?.parentElement ? getComputedStyle(t.parentElement) : null;
        if (cs) run = { weight: cs.fontWeight, style: cs.fontStyle, decoration: cs.textDecorationLine };
      }
      const a = document.activeElement;
      return {
        before: window.__PF_KB_LOG.filter((x) => x.type === "beforeinput").map((x) => ({ inputType: x.inputType, prevented: x.prevented, trusted: x.trusted })),
        keys: window.__PF_KB_LOG.filter((x) => x.type === "keydown").map((x) => ({ sig: x.sig, trusted: x.trusted, prevented: x.prevented, target: x.target })),
        added: window.__PF_KB_ADDED.slice(),
        spy: window.__PF_KB_SPY.slice(),
        cmds: calls.map((c) => c.cmd),
        newNode: calls.find((c) => c.cmd === "commit_new_node")?.args ?? null,
        sets: sets.length,
        last: last && { text: last.text, bold: last.boldRanges, italic: last.italicRanges, underline: last.underlineRanges },
        dom: ed ? serializeEditor(ed) : null,
        body: tpl ? serializeEditor(tpl) : null,
        active: a === ed && ed ? "editor" : a && tpl && a === tpl ? "body" : !a || a === document.body ? "none" : a.className,
        run,
      };
    },
    { id, mark },
  );
/** Clear the logger, the observer and the spies; answer the invoke mark. */
const edMark = (pg) =>
  pg.evaluate(() => {
    window.__PF_KB_LOG.length = 0;
    window.__PF_KB_ADDED.length = 0;
    window.__PF_KB_SPY.length = 0;
    return window.__PF_QA_CALLS.length;
  });
/** One action on a fresh row (`kind`, `text`, the selection `sel`) focused on `pg`: optionally
 * typed into first (`type`, before the mark), then an `exec` ([command, value]) or Playwright's
 * `insertText(insert)`. */
const edRun = async (pg, { kind = "bulletPoint", text, sel, type, exec, insert }) => {
  const id = `p3ed${++edN}`;
  const f = await pg.evaluate(P3_STAGE, { ctx: "ed", ops: [{ type: "upsert", node: P3_NODE(id, null, -12288 - edN, text, kind) }], focus: { id, at: "at", sel } });
  if (type) {
    await pg.keyboard.type(type, { delay: 15 });
    await kbFrames(pg);
  }
  const mark = await edMark(pg);
  if (exec) await pg.evaluate(([c, v]) => document.execCommand(c, false, v ?? undefined), exec);
  if (insert != null) await pg.keyboard.insertText(insert);
  await kbFrames(pg);
  await pg.waitForTimeout(80);
  const got = await edRead(pg, id, mark);
  return { ...got, staged: f.text === text && JSON.stringify(f.sel) === JSON.stringify(sel) && f.active === "editor" };
};
/** The same on the staged template sheet (body `abc`, caret at 3): `sel` re-selects first. */
const edSheet = async (pg, { sel, type, exec }) => {
  const f = await pg.evaluate(P3_STAGE, { ctx: "sheet", sheet: true });
  if (sel) await pg.evaluate(async (s) => (await window.__PF_APP_IMPORT("/src/lib/caret.ts")).setSelectionOffsets(document.querySelector(".tpl-editor"), s[0], s[1]), sel);
  if (type) {
    await pg.keyboard.type(type, { delay: 15 });
    await kbFrames(pg);
  }
  const mark = await edMark(pg);
  if (exec) await pg.evaluate(([c, v]) => document.execCommand(c, false, v ?? undefined), exec);
  await kbFrames(pg);
  await pg.waitForTimeout(80);
  const got = await edRead(pg, null, mark);
  return { ...got, staged: p3ContextHeld(f, "sheet") };
};
const HW = { text: "hello world", sel: [0, 5] };
const edRuns = {};
for (const [name, pg] of [["mobile", kbm], ["desktop", dp]]) {
  const r = (edRuns[name] = {});
  for (const [k, cmd] of [["bold", "bold"], ["italic", "italic"], ["underline", "underline"], ["strike", "strikeThrough"], ["ul", "insertUnorderedList"], ["ol", "insertOrderedList"]]) r[k] = await edRun(pg, { ...HW, exec: [cmd] });
  r.size = await edRun(pg, { ...HW, exec: ["fontSize", "5"] });
  // The history belt: typing leaves an entry on WebKit's own undo stack, and its undo is claimed.
  r.undo = await edRun(pg, { text: "undo me", sel: [7, 7], type: "x", exec: ["undo"] });
  if (name === "mobile") {
    r.para = await edRun(pg, { text: "ab", sel: [1, 1], exec: ["insertParagraph"] });
    r.lineBreak = await edRun(pg, { text: "ab", sel: [1, 1], exec: ["insertLineBreak"] });
    r.nl = await edRun(pg, { text: "ab", sel: [1, 1], insert: "\n" });
    r.mixed = await edRun(pg, { text: "ab", sel: [1, 1], insert: "x\ny" });
    r.promptNl = await edRun(pg, { kind: "promptDraft", text: "ab", sel: [1, 1], insert: "\n" });
    r.sheetBold = await edSheet(pg, { sel: [0, 3], exec: ["bold"] });
    r.sheetPara = await edSheet(pg, { exec: ["insertParagraph"] });
    r.sheetUndo = await edSheet(pg, { type: "x", exec: ["undo"] });
    await pg.evaluate(P3_STAGE, { ctx: "blurred" });
    // Behind a question (⋯ ▸ Delete on ten), with the caret still in the row behind it (the ask
    // takes no focus): neither the edit menu's Bold nor a dictated newline reaches the row.
    const id = `p3ed${++edN}`;
    const big = [{ type: "upsert", node: P3_NODE("p3edbig", null, -8192, "big") }, ...Array.from({ length: 10 }, (_, i) => ({ type: "upsert", node: P3_NODE(`p3edbig${i}`, "p3edbig", i * 1024, `kid ${i}`) }))];
    await pg.evaluate(P3_STAGE, { ctx: "ed", ops: [...big, { type: "upsert", node: P3_NODE(id, null, -12288 - edN, "hello world") }], focus: { id, at: "at", sel: [0, 5] } });
    await pg.evaluate(() => window.__PF_QA_EVENT("row-menu-action", { action: "delete", node: "p3edbig" }));
    const askUp = await pg.evaluate(async () => {
      const { askOpen } = await window.__PF_APP_IMPORT("/src/state/ask.ts");
      for (let i = 0; i < 60 && !askOpen(); i++) await new Promise((res) => requestAnimationFrame(res));
      return askOpen();
    });
    const mark = await edMark(pg);
    const activeBefore = (await edRead(pg, id, mark)).active;
    await pg.evaluate(() => document.execCommand("bold"));
    await pg.keyboard.insertText("\n");
    await kbFrames(pg);
    await pg.waitForTimeout(80);
    r.ask = { askUp, activeBefore, ...(await edRead(pg, id, mark)) };
    await pg.evaluate(P3_STAGE, { ctx: "blurred", ops: [{ type: "delete", id }, ...big.map((o) => ({ type: "delete", id: o.node.id })).reverse()] });
  }
  await pg.evaluate(P3_STAGE, { ctx: "blurred" });
}
if (process.env.PF_QA_P3_TRACE) console.log("claims", JSON.stringify(edRuns));
{
  const m = edRuns.mobile;
  const d = edRuns.desktop;
  const bi = (x, t) => x.before.find((b) => b.inputType === t) ?? null;
  const claimed = (x, t) => x.staged && bi(x, t)?.prevented === true && bi(x, t)?.trusted === true;
  const none = (x, tags) => !x.added.some((t) => tags.includes(t));
  const styled = (x, which) => {
    const want = { bold: [], italic: [], underline: [] };
    want[which] = [0, 5];
    return !!x.last && x.last.text === "hello world" && JSON.stringify([x.last.bold, x.last.italic, x.last.underline]) === JSON.stringify([want.bold, want.italic, want.underline]);
  };
  const keyed = (x, sig) => x.keys.filter((k) => k.sig === sig && k.trusted === false && k.target === "editor");
  const noSplit = (x) => none(x, ["DIV"]) && x.newNode === null;
  kbChecks.push(
    ["19 · claims: the edit menu's Bold (execCommand bold) over [0,5] in a row — formatBold prevented, WebKit added no B / STRONG / FONT, the last set_text carries bold [0,5] (italic and underline []), the run paints 700", claimed(m.bold, "formatBold") && none(m.bold, ["B", "STRONG", "FONT"]) && styled(m.bold, "bold") && m.bold.run?.weight === "700"],
    ["19 · claims: …Italic: formatItalic prevented, no I / EM, italic [0,5], the run paints italic", claimed(m.italic, "formatItalic") && none(m.italic, ["I", "EM", "FONT"]) && styled(m.italic, "italic") && m.italic.run?.style === "italic"],
    ["19 · claims: …Underline: formatUnderline prevented, no U, underline [0,5], the run paints an underline", claimed(m.underline, "formatUnderline") && none(m.underline, ["U", "FONT"]) && styled(m.underline, "underline") && (m.underline.run?.decoration ?? "").includes("underline")],
    ["19 · claims: strike-through (formatStrikeThrough) is prevented: no S / STRIKE, and no set_text", claimed(m.strike, "formatStrikeThrough") && none(m.strike, ["S", "STRIKE", "FONT"]) && m.strike.sets === 0],
    ["19 · claims: the edit menu's lists (insertUnorderedList / insertOrderedList) are prevented: no UL / OL / LI, and no set_text (R2: native-ios 5)", claimed(m.ul, "insertUnorderedList") && claimed(m.ol, "insertOrderedList") && none(m.ul, ["UL", "OL", "LI", "DIV"]) && none(m.ol, ["UL", "OL", "LI", "DIV"]) && m.ul.sets === 0 && m.ol.sets === 0],
    ["19 · claims: a font size (execCommand fontSize, a \"\" beforeinput) is NOT prevented (principle 5) and no text change is sent", m.size.staged && bi(m.size, "")?.prevented === false && m.size.sets === 0],
    ["19 · claims: the history belt — after typing x, WebKit's own undo (execCommand undo) is prevented as historyUndo and becomes ONE untrusted ⌘Z at the row (App's, prevented), an `undo` invoke, the DOM NOT reverted, and the app calls no execCommand of its own", claimed(m.undo, "historyUndo") && keyed(m.undo, "⌘KeyZ").length === 1 && keyed(m.undo, "⌘KeyZ")[0].prevented === true && m.undo.cmds.filter((c) => c === "undo").length === 1 && m.undo.dom === "undo mex" && m.undo.spy.length === 1 && m.undo.spy[0].cmd === "undo"],
    ["19 · claims: a paragraph (execCommand insertParagraph) in bullet `ab` at 1 is Enter — ONE untrusted Enter keydown, a commit_new_node splitting `a` | `b`, no DIV", claimed(m.para, "insertParagraph") && keyed(m.para, "Enter").length === 1 && m.para.newNode?.before === "a" && m.para.newNode?.after === "b" && none(m.para, ["DIV"])],
    ["19 · claims: a line break (insertLineBreak) is ⇧Enter — set_text `a\\nb`, no DIV, no new node", claimed(m.lineBreak, "insertLineBreak") && keyed(m.lineBreak, "⇧Enter").length === 1 && m.lineBreak.last?.text === "a\nb" && noSplit(m.lineBreak)],
    ["19 · claims: a lone dictated newline (insertText \"\\n\") in a bullet is Enter — a commit_new_node, no DIV", m.nl.staged && keyed(m.nl, "Enter").length === 1 && m.nl.newNode?.before === "a" && m.nl.newNode?.after === "b" && none(m.nl, ["DIV"])],
    ["19 · claims: text holding a newline (insertText \"x\\ny\") is spliced at the caret as a paste would — set_text `ax\\nyb`, no DIV, no new node (A0-4)", claimed(m.mixed, "insertText") && m.mixed.last?.text === "ax\nyb" && noSplit(m.mixed)],
    ["19 · claims: a lone newline in a PROMPT is Enter there too — a newline in its text (set_text `a\\nb`), no DIV", m.promptNl.staged && keyed(m.promptNl, "Enter").length === 1 && m.promptNl.last?.text === "a\nb" && noSplit(m.promptNl)],
    ["19 · claims: the template body swallows the edit menu's Bold (no style runs, as its ⌘B): formatBold prevented, no B, the body still `abc`, nothing invoked", m.sheetBold.staged && bi(m.sheetBold, "formatBold")?.prevented === true && none(m.sheetBold, ["B", "STRONG", "FONT"]) && m.sheetBold.body === "abc" && m.sheetBold.cmds.length === 0],
    ["19 · claims: …a paragraph there is its Enter (the body reads `abc\\n`), and WebKit's own undo after typing x is ITS undo (back to `abc`, no store undo)", m.sheetPara.staged && bi(m.sheetPara, "insertParagraph")?.prevented === true && m.sheetPara.body === "abc\n" && m.sheetUndo.staged && bi(m.sheetUndo, "historyUndo")?.prevented === true && m.sheetUndo.body === "abc" && !m.sheetUndo.cmds.includes("undo")],
    ["19 · claims behind an ask (⋯ ▸ Delete on ten), the caret still in the row behind: the edit menu's Bold and a dictated newline change nothing — no set_text, no new node, no B, the text unchanged", m.ask.askUp === true && m.ask.activeBefore === "editor" && m.ask.sets === 0 && m.ask.newNode === null && none(m.ask, ["B", "STRONG", "FONT", "DIV"]) && m.ask.dom === "hello world"],
    ["19 · claims: the DESKTOP page attaches nothing — its Bold (execCommand bold) is not prevented and sends no set_text, and its WebKit undo is WebKit's (no `undo` invoke)", d.bold.staged && bi(d.bold, "formatBold")?.prevented === false && d.bold.sets === 0 && d.undo.staged && bi(d.undo, "historyUndo")?.prevented === false && !d.undo.cmds.includes("undo")],
  );
}

// ---- 19 · the modified deletes (Phase 3.3): ⌥⌫ / ⌘⌫ / ⌥⌦ / ⌘⌦, route and result --------------------
// iPadOS does not delete as the Mac does (gate 1: ⌥⌫ took ONE character and ⌘⌫ nothing; the 26.5
// simulator empties `x 😀😀` on ⌥⌫ and its smart delete takes a selection's following space on ⌘⌫),
// so on mobile the editors claim the four keys on a non-empty field and remove the Mac's range
// themselves (`lib/editKeys.ts`): a word worked out in the page (iOS's ICU word breaks skip an
// emoji the Mac's take), a line edge read back from WebCore's `Selection.modify(…, "lineboundary")`
// — the visual line is layout —, a selection as it is; removed as the editor's own model splice,
// never `execCommand("delete")`, which in iOS WebKit smart-deletes a neighbouring space too
// (measured at C6). Every deletes fixture is played with Playwright's keys on the mobile page AND
// the desktop page: the two results are equal and equal its `expect` (the desktop's, written at
// C1), the soft-wrap one included. The ROUTE is this table's, never derived from the code under
// test: `claim` — on mobile prevented, the spies saw ONLY the line edge's modify (a word or a
// selection: nothing at all) and no execCommand; on the desktop neither; `model` — a markdown
// delete across a line, spliced in the model on both pages (lib/deleteRange.ts); `native` —
// unclaimed on both. The review's word strings (R6: single emoji, an emoji triple, a flag pair, a
// skin-tone pair, ™, Chinese, Japanese, Thai, ⌥⌦ over emoji) are fixtures here too. Then the note,
// the template body and its name field: one ⌥⌫ and one ⌘⌫ each, the same assertions.
const DEL_FIX = JSON.parse(readFileSync(new URL("../src/spike/parityFixtures.json", import.meta.url), "utf8")).fixtures.filter((f) => f.group === "deletes");
const DEL_ROUTE = {
  "del-word": ["claim", "word"],
  "del-line": ["claim", "lineboundary"],
  "del-punct": ["claim", "word"],
  "del-hyphen": ["claim", "word"],
  "del-accent": ["claim", "word"],
  "del-emoji": ["claim", "word"],
  "del-range": ["claim", null],
  "del-prompt-line": ["claim", "lineboundary"],
  "del-md-inline": ["claim", "word"],
  "del-md-cross": ["model", null],
  "del-fwd-ctrl-d": ["native", null],
  "del-softwrap": ["claim", "lineboundary"],
  "del-fwd-word": ["claim", "word"],
  "del-fwd-punct": ["claim", "word"],
  "del-fwd-sel": ["claim", null],
  "del-fwd-md-inline": ["claim", "word"],
  "del-fwd-md-cross": ["model", null],
  "del-fwd-line": ["claim", "none"],
  "del-fwd-line-sel": ["claim", "none"],
  "del-fwd-line-end": ["claim", "none"],
  "del-fwd-line-md": ["claim", "none"],
  "del-fwd-line-md-end": ["model", null],
  "del-note-word": ["claim", "word"],
  "del-note-fwd-word": ["claim", "word"],
  "del-note-fwd-line": ["claim", "none"],
  "del-ctrl-alt": ["claim", "word"],
  "del-emoji-one": ["claim", "word"],
  "del-emoji-thumb": ["claim", "word"],
  "del-emoji-three": ["claim", "word"],
  "del-skin-pair": ["claim", "word"],
  "del-flags": ["claim", "word"],
  "del-tm": ["claim", "word"],
  "del-ja": ["claim", "word"],
  "del-ja-kana": ["claim", "word"],
  "del-zh": ["claim", "word"],
  "del-zh-short": ["claim", "word"],
  "del-th": ["claim", "word"],
  "del-fwd-ja": ["claim", "word"],
  "del-fwd-emoji-pair": ["claim", "word"],
  "del-fwd-emoji-word": ["claim", "word"],
  "del-fwd-emoji-mid": ["claim", "word"],
  "del-long-astral-fwd": ["claim", "word"],
  "del-long-nnbsp": ["claim", "word"],
  "del-long-nnbsp-fwd": ["claim", "word"],
  "del-long-zh": ["claim", "word"],
  "del-long-th": ["claim", "word"],
  "del-long-km": ["claim", "word"],
  "del-long-lo": ["claim", "word"],
  "del-my-kinzi": ["claim", "word"],
  "del-my-end": ["claim", "word"],
  "del-my-fwd": ["claim", "word"],
  "del-pair-caret": ["claim", "word"],
  "del-md-runs": ["claim", "word"],
  "del-virama-fwd": ["claim", "word"],
  "del-virama-flag": ["claim", "word"],
  "del-virama-bn": ["claim", "word"],
  "del-virama-kn": ["claim", "word"],
  "del-note-virama": ["claim", "word"],
  "del-trailing-ls": ["claim", "word"],
  "del-trailing-ps": ["claim", "word"],
};
/** simkeys' step names as Playwright keys ("alt+backspace" → "Alt+Backspace"). */
const pwKeys = (k) => k.split("+").map((p) => ({ cmd: "Meta", ctrl: "Control", alt: "Alt", shift: "Shift", backspace: "Backspace", delete: "Delete" })[p] ?? p).join("+");
const keySigOf = (k) => {
  const parts = k.split("+");
  const code = parts.pop();
  const m = new Set(parts);
  return `${m.has("cmd") ? "⌘" : ""}${m.has("ctrl") ? "⌃" : ""}${m.has("alt") ? "⌥" : ""}${m.has("shift") ? "⇧" : ""}${({ backspace: "Backspace", delete: "Delete" })[code] ?? `Key${code.toUpperCase()}`}`;
};
/** The route's evidence: the keydown's `prevented`, and what the spies saw. */
const delEvidence = (pg, sig) =>
  pg.evaluate((s) => ({ prevented: window.__PF_KB_LOG.find((x) => x.type === "keydown" && x.sig === s)?.prevented ?? null, spy: window.__PF_KB_SPY.map((x) => (x.fn === "modify" ? `modify ${x.alter} ${x.dir} ${x.gran}` : `exec ${x.cmd}`)) }), sig);
let delN = 0;
/** A `field: note` fixture: the row's note holds `text`, its textarea focused with `caret`
 * selected (the editor first puts the caret at its end). Answers what the textarea holds. */
const stageNote = async (pg, id, fx, position) => {
  await pg.evaluate(P3_STAGE, { ctx: "del", ops: [{ type: "upsert", node: { ...P3_NODE(id, null, position, "note", fx.kind), note: fx.text } }] });
  return pg.evaluate(
    async ({ id, sel }) => {
      (await window.__PF_APP_IMPORT("/src/state/windowState.ts")).useWindowState.getState().focusNode(id, "note");
      const ta = () => document.querySelector(`.node-row[data-node-id="${id}"] .note-textarea`);
      for (let k = 0; k < 60 && !(ta() && document.activeElement === ta()); k++) await new Promise((r) => requestAnimationFrame(r));
      await new Promise((r) => requestAnimationFrame(r));
      const el = ta();
      if (!el || document.activeElement !== el) return { text: null, sel: null, active: "none" };
      el.setSelectionRange(sel[0], sel[1]);
      return { text: el.value, sel: [el.selectionStart, el.selectionEnd], active: "note" };
    },
    { id, sel: fx.caret },
  );
};
/** What a note fixture's textarea holds now. */
const noteNow = (pg, id) =>
  pg.evaluate((id) => {
    const el = document.querySelector(`.node-row[data-node-id="${id}"] .note-textarea`);
    const sets = window.__PF_QA_CALLS.filter((c) => c.cmd === "set_note" && c.args.node === id);
    return { text: el ? el.value : sets.length ? sets[sets.length - 1].args.note : null, sel: el ? [el.selectionStart, el.selectionEnd] : null };
  }, id);
const delRun = async (pg, fx) => {
  const id = `p3del${++delN}`;
  if (fx.field === "note") {
    const f = await stageNote(pg, id, fx, -14336 - delN);
    await edMark(pg);
    await pg.keyboard.press(pwKeys(fx.keys));
    await kbFrames(pg);
    await pg.waitForTimeout(80);
    const ev = await delEvidence(pg, keySigOf(fx.keys));
    return { staged: f.text === fx.text && JSON.stringify(f.sel) === JSON.stringify(fx.caret) && f.active === "note", ...(await noteNow(pg, id)), ...ev };
  }
  const f = await pg.evaluate(P3_STAGE, { ctx: "del", ops: [{ type: "upsert", node: P3_NODE(id, null, -14336 - delN, fx.text, fx.kind) }], focus: { id, at: "at", sel: fx.caret } });
  await edMark(pg);
  await pg.keyboard.press(pwKeys(fx.keys));
  await kbFrames(pg);
  await pg.waitForTimeout(80);
  const ev = await delEvidence(pg, keySigOf(fx.keys));
  const got = await pg.evaluate(async (id) => {
    const { selectionOffsets, serializeEditor } = await window.__PF_APP_IMPORT("/src/lib/caret.ts");
    const ed = document.querySelector(`.node-row[data-node-id="${id}"] .node-editor`);
    const sets = window.__PF_QA_CALLS.filter((c) => c.cmd === "set_text" && c.args.node === id);
    const sel = ed ? selectionOffsets(ed) : null;
    return { text: sets.length ? sets[sets.length - 1].args.text : ed ? serializeEditor(ed) : null, sel: sel && [sel.start, sel.end] };
  }, id);
  return { staged: f.text === fx.text && JSON.stringify(f.sel) === JSON.stringify(fx.caret) && f.active === "editor", ...got, ...ev };
};
/** A text control's modified delete: `abc def` typed into the note, the template body (after its
 * `abc`, so a space and `def`) or the name, the caret at its end — or, for ⌥⌦ / ⌘⌦, after `abc` —
 * then the key. */
const delField = async (pg, field, combo) => {
  const id = `p3del${++delN}`;
  if (field === "note") {
    await pg.evaluate(P3_STAGE, { ctx: "del", ops: [{ type: "upsert", node: P3_NODE(id, null, -14336 - delN, "row") }], focus: { id, at: "end", sel: [3, 3] } });
    await pg.evaluate(async (i) => {
      (await window.__PF_APP_IMPORT("/src/state/windowState.ts")).useWindowState.getState().focusNode(i, "note");
      for (let k = 0; k < 60 && document.activeElement?.classList?.contains("note-textarea") !== true; k++) await new Promise((r) => requestAnimationFrame(r));
    }, id);
    await pg.keyboard.type("abc def", { delay: 15 });
  } else {
    await pg.evaluate(P3_STAGE, { ctx: "sheet", sheet: true });
    if (field === "name") {
      await pg.evaluate(() => document.querySelector(".tpl-name")?.focus());
      await pg.keyboard.type("abc def", { delay: 15 });
    } else await pg.keyboard.type(" def", { delay: 15 });
  }
  await kbFrames(pg);
  if (combo.endsWith("Delete"))
    await pg.evaluate(async (f) => {
      const { setSelectionOffsets } = await window.__PF_APP_IMPORT("/src/lib/caret.ts");
      const el = f === "note" ? document.querySelector(".note-textarea") : f === "name" ? document.querySelector(".tpl-name") : document.querySelector(".tpl-editor");
      if (f === "body") setSelectionOffsets(el, 3, 3);
      else el.setSelectionRange(3, 3);
    }, field);
  await edMark(pg);
  await pg.keyboard.press(combo);
  await kbFrames(pg);
  await pg.waitForTimeout(80);
  const ev = await delEvidence(pg, { "Alt+Backspace": "⌥Backspace", "Meta+Backspace": "⌘Backspace", "Alt+Delete": "⌥Delete", "Meta+Delete": "⌘Delete" }[combo]);
  const got = await pg.evaluate(async (f) => {
    const { serializeEditor } = await window.__PF_APP_IMPORT("/src/lib/caret.ts");
    const el = f === "note" ? document.querySelector(".note-textarea") : f === "name" ? document.querySelector(".tpl-name") : document.querySelector(".tpl-editor");
    const a = document.activeElement;
    return { text: !el ? null : f === "body" ? serializeEditor(el) : el.value, focused: !!el && a === el };
  }, field);
  await pg.evaluate(P3_STAGE, { ctx: "blurred", ops: field === "note" ? [{ type: "delete", id }] : [] });
  return { ...got, ...ev };
};
/** The caret after the splice where the removed range's start is no caret position once it is
 * gone (a virama joined to the letter after it), in the template body and the template name: ⌥⌦
 * on `ক্😀a end` at 2, then `Z` typed — the text, the caret between, and where `Z` went. */
const VIRAMA = { text: "ক্😀a end", at: 2, left: "ক্a end", caret: [3, 3], typed: "ক্aZ end" };
const delViramaField = async (pg, field) => {
  await pg.evaluate(P3_STAGE, { ctx: "sheet", sheet: true });
  const staged = await pg.evaluate(
    async ({ field, text, at }) => {
      const { useTemplateEditor } = await window.__PF_APP_IMPORT("/src/state/templateEditor.ts");
      const { setSelectionOffsets, selectionOffsets, serializeEditor } = await window.__PF_APP_IMPORT("/src/lib/caret.ts");
      const frame = () => new Promise((r) => requestAnimationFrame(r));
      if (field === "body") {
        useTemplateEditor.setState({ draft: { id: null, name: "", body: text, updatedAt: null, epoch: (window.__PF_P3_EPOCH = (window.__PF_P3_EPOCH ?? 1e9) + 1) } });
        for (let k = 0; k < 10; k++) await frame();
        const el = document.querySelector(".tpl-editor");
        el?.focus({ preventScroll: true });
        if (el) setSelectionOffsets(el, at, at);
        await frame();
        const sel = el ? selectionOffsets(el) : null;
        return { text: el ? serializeEditor(el) : null, sel: sel && [sel.start, sel.end] };
      }
      const el = document.querySelector(".tpl-name");
      el?.focus();
      await frame();
      return { focused: document.activeElement === el };
    },
    { field, text: VIRAMA.text, at: VIRAMA.at },
  );
  if (field === "name") {
    await pg.keyboard.insertText(VIRAMA.text);
    await kbFrames(pg);
    Object.assign(staged, await pg.evaluate((at) => {
      const el = document.querySelector(".tpl-name");
      el.setSelectionRange(at, at);
      return { text: el.value, sel: [el.selectionStart, el.selectionEnd] };
    }, VIRAMA.at));
  }
  await edMark(pg);
  await pg.keyboard.press("Alt+Delete");
  await kbFrames(pg);
  await pg.waitForTimeout(80);
  const read = (f) =>
    pg.evaluate(async (f) => {
      const { selectionOffsets, serializeEditor } = await window.__PF_APP_IMPORT("/src/lib/caret.ts");
      const el = document.querySelector(f === "body" ? ".tpl-editor" : ".tpl-name");
      if (!el) return { text: null, sel: null };
      if (f === "name") return { text: el.value, sel: [el.selectionStart, el.selectionEnd] };
      const sel = selectionOffsets(el);
      return { text: serializeEditor(el), sel: sel && [sel.start, sel.end] };
    }, f);
  const after = await read(field);
  const ev = await delEvidence(pg, "⌥Delete");
  await pg.keyboard.type("Z");
  await kbFrames(pg);
  const typed = (await read(field)).text;
  await pg.evaluate(P3_STAGE, { ctx: "blurred" });
  return { staged: staged.text === VIRAMA.text && JSON.stringify(staged.sel) === JSON.stringify([VIRAMA.at, VIRAMA.at]), ...after, typed, ...ev };
};
const delRuns = { mobile: {}, desktop: {} };
/** Each text control's keys: ⌥⌫ at the end leaves `abc `, ⌘⌫ there empties it, ⌥⌦ after `abc`
 * leaves `abc`, and ⌘⌦ there changes nothing (the Mac binds no command to it: `noop:`). */
const FIELD_COMBOS = ["Alt+Backspace", "Meta+Backspace", "Alt+Delete", "Meta+Delete"];
const FIELD_WANT = { "Alt+Backspace": ["abc ", "word"], "Meta+Backspace": ["", "lineboundary"], "Alt+Delete": ["abc", "word"], "Meta+Delete": ["abc def", "none"] };
for (const [name, pg] of [["mobile", kbm], ["desktop", dp]]) {
  for (const fx of DEL_FIX) delRuns[name][fx.id] = await delRun(pg, fx);
  await pg.evaluate(P3_STAGE, { ctx: "blurred" });
  for (const field of ["note", "body", "name"]) for (const combo of FIELD_COMBOS) delRuns[name][`${field}:${combo}`] = await delField(pg, field, combo);
  await pg.evaluate(P3_STAGE, { ctx: "blurred" });
  for (const field of ["body", "name"]) delRuns[name][`virama:${field}`] = await delViramaField(pg, field);
  await pg.evaluate(P3_STAGE, { ctx: "blurred" });
}
if (process.env.PF_QA_P3_TRACE) console.log("deletes", JSON.stringify(delRuns));
// The Mac's word, at scale (R6): src/lib/macWordBreaks.fixture.json is the Mac's ⌥⌫ / ⌥⌦ for every
// UTF-16 offset of a few hundred strings, short and after / before a 300-unit filler
// (scripts/mac-word-corpus.mjs: AppKit's own answer and macOS WebKit's own caret positions). The
// mobile page runs `macWordRange` over EVERY case in its own WebKit — the system ICU, the iPad's kind,
// where vitest runs Node's — on the corpus's caret positions, and each must match, with no
// exception; it reads its OWN caret positions (`editableCaretStops`, the claim's, on a live
// editable) for every offset of every short string, and each must be the corpus's; and the desktop
// page plays a spread sample natively, so a macOS whose word differs from the file's fails here.
const WORD_FX = JSON.parse(readFileSync(new URL("../src/lib/macWordBreaks.fixture.json", import.meta.url), "utf8"));
const wordText = (s) => (s.pad === "before" ? WORD_FX.fill + s.text : s.pad === "after" ? s.text + WORD_FX.fill : s.text);
const wordCases = WORD_FX.strings.flatMap((s, si) => {
  const text = wordText(s);
  return [
    ...(s.backward ?? []).map(([at, from]) => ({ si, cls: s.cls, text, at, dir: "backward", end: from })),
    ...(s.forward ?? []).map(([at, to]) => ({ si, cls: s.cls, text, at, dir: "forward", end: to })),
  ];
});
const wordOnMobile = await kbm.evaluate(
  async ({ cases, strings, fill }) => {
    const { macWordRange, listStops, editableCaretStops, graphemeStops } = await window.__PF_APP_IMPORT("/src/lib/editKeys.ts");
    const text = (s) => (s.pad === "before" ? fill + s.text : s.pad === "after" ? s.text + fill : s.text);
    const stops = strings.map((s) => {
      const inside = new Set(s.inside);
      const t = text(s);
      return Array.from({ length: t.length + 1 }, (_, k) => k).filter((k) => !inside.has(k));
    });
    const lists = stops.map((l) => listStops(l));
    const off = [];
    for (const c of cases) {
      const st = lists[c.si];
      const r = macWordRange(c.text, c.at, c.dir, st);
      const want = c.dir === "backward" ? { from: c.end, to: st.snap(c.at) } : { from: st.snap(c.at), to: c.end };
      if (r.from !== want.from || r.to !== want.to) off.push({ dir: c.dir, at: c.at, text: c.text.length > 40 ? `…${c.text.slice(-40)}` : c.text, want, got: r });
    }
    // The page's own caret positions, as the claim reads them, on a live editable laid out as a row.
    const el = document.createElement("div");
    el.contentEditable = "true";
    el.className = "node-text-wrap";
    el.style.cssText = "position:fixed;left:0;top:0;width:900px;opacity:0;pointer-events:none";
    document.body.appendChild(el);
    const caretOff = [];
    const pureOff = [];
    let asked = 0;
    strings.forEach((s, k) => {
      if (s.pad) return;
      el.textContent = s.text;
      if (s.text.endsWith("\n")) el.appendChild(document.createElement("br"));
      el.focus({ preventScroll: true });
      const live = editableCaretStops(el, s.text);
      for (let x = 0; x <= s.text.length; x++) {
        const want = lists[k].snap(x);
        const got = live.snap(x);
        if (got !== want) caretOff.push({ text: s.text, x, want, got });
      }
      if (live.touched) asked += 1;
      // The pure stand-in, where no page can be asked: ICU's graphemes, read around one offset
      // (`containing`) — each must be the boundary a full walk of the segments gives.
      const walk = [0, ...[...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(s.text)].map((g) => g.index + g.segment.length)];
      const pure = graphemeStops(s.text);
      for (let x = 0; x <= s.text.length; x++) {
        const want = walk.find((p) => p >= x) ?? s.text.length;
        if (pure.snap(x) !== want) pureOff.push({ text: s.text, x, want, got: pure.snap(x) });
      }
    });
    el.remove();
    return { n: cases.length, off: off.slice(0, 20), offCount: off.length, caretOff: caretOff.slice(0, 20), caretOffCount: caretOff.length, asked, short: strings.filter((s) => !s.pad).length, pureOff: pureOff.slice(0, 10), pureOffCount: pureOff.length };
  },
  { cases: wordCases, strings: WORD_FX.strings, fill: WORD_FX.fill },
);
const WORD_SAMPLE = wordCases.filter((_, i) => i % 53 === 0);
const wordOnDesktop = [];
{
  let prev = null;
  for (const c of WORD_SAMPLE) {
    const id = `p3wd${++delN}`;
    const f = await dp.evaluate(P3_STAGE, { ctx: "del", ops: [...(prev ? [{ type: "delete", id: prev }] : []), { type: "upsert", node: P3_NODE(id, null, -14336 - delN, c.text) }], focus: { id, at: "at", sel: [c.at, c.at] } });
    prev = id;
    await dp.keyboard.press(c.dir === "backward" ? "Alt+Backspace" : "Alt+Delete");
    await kbFrames(dp);
    const got = await dp.evaluate(async (id) => {
      const { selectionOffsets, serializeEditor } = await window.__PF_APP_IMPORT("/src/lib/caret.ts");
      const ed = document.querySelector(`.node-row[data-node-id="${id}"] .node-editor`);
      const sel = ed ? selectionOffsets(ed) : null;
      return { text: ed ? serializeEditor(ed) : null, sel: sel && [sel.start, sel.end] };
    }, id);
    // The removed range runs from the caret where WebKit puts it (the next caret position, past
    // the last one the last) to the corpus's end; when nothing is removed the caret is left as staged.
    const inside = new Set(WORD_FX.strings[c.si].inside);
    let snapped = c.at;
    while (inside.has(snapped) && snapped < c.text.length) snapped++;
    while (inside.has(snapped) && snapped > 0) snapped--;
    const [a, b] = c.dir === "backward" ? [c.end, snapped] : [snapped, c.end];
    const want = c.text.slice(0, Math.min(a, b)) + c.text.slice(Math.max(a, b));
    wordOnDesktop.push({ ...c, staged: f.text === c.text && JSON.stringify(f.sel) === JSON.stringify([c.at, c.at]), ok: got.text === want && (a === b || JSON.stringify(got.sel) === JSON.stringify([Math.min(a, b), Math.min(a, b)])), got });
  }
  await dp.evaluate(P3_STAGE, { ctx: "blurred", ops: prev ? [{ type: "delete", id: prev }] : [] });
}
if (process.env.PF_QA_P3_TRACE) console.log("word corpus", JSON.stringify({ mobile: wordOnMobile, desktopOff: wordOnDesktop.filter((r) => !r.ok || !r.staged) }));
// A formatting run splits a row's text into nodes, and WebKit hands AppKit the caret's own node
// first: after the 300-unit filler and an `x` made bold with ⌘B, ⌥⌫ at the end of ` 1 234`
// (U+202F) is a SHORT search, which joins the number — `1 234` goes, where a one-node text loses
// `234` (measured on the desktop page). Both pages, the runs read from the editor's own DOM.
const RUN_TEXT = `${WORD_FX.fill}x 1\u202f234`;
const runOn = async (pg) => {
  const id = `p3run${++delN}`;
  // The `x` made bold with the page's own ⌘B, then the caret put at the end.
  const f = await pg.evaluate(P3_STAGE, { ctx: "del", ops: [{ type: "upsert", node: P3_NODE(id, null, -14336 - delN, RUN_TEXT) }], focus: { id, at: "at", sel: [WORD_FX.fill.length, WORD_FX.fill.length + 1] } });
  await pg.keyboard.press("Meta+B");
  await kbFrames(pg);
  const runs = await pg.evaluate(
    async ({ id, at }) => {
      const { setSelectionOffsets, selectionOffsets, textRuns } = await window.__PF_APP_IMPORT("/src/lib/caret.ts");
      const ed = document.querySelector(`.node-row[data-node-id="${id}"] .node-editor`);
      if (!ed) return null;
      setSelectionOffsets(ed, at, at);
      const sel = selectionOffsets(ed);
      return { runs: textRuns(ed), sel: sel && [sel.start, sel.end] };
    },
    { id, at: RUN_TEXT.length },
  );
  await kbFrames(pg);
  await pg.keyboard.press("Alt+Backspace");
  await kbFrames(pg);
  await pg.waitForTimeout(80);
  const got = await pg.evaluate(async (id) => {
    const { selectionOffsets, serializeEditor } = await window.__PF_APP_IMPORT("/src/lib/caret.ts");
    const ed = document.querySelector(`.node-row[data-node-id="${id}"] .node-editor`);
    const sets = window.__PF_QA_CALLS.filter((c) => c.cmd === "set_text" && c.args.node === id);
    const sel = ed ? selectionOffsets(ed) : null;
    return { text: sets.length ? sets[sets.length - 1].args.text : ed ? serializeEditor(ed) : null, sel: sel && [sel.start, sel.end] };
  }, id);
  await pg.evaluate(P3_STAGE, { ctx: "blurred", ops: [{ type: "delete", id }] });
  const L = WORD_FX.fill.length;
  return { staged: f.text === RUN_TEXT && JSON.stringify(runs?.runs) === JSON.stringify([0, L, L + 1]) && JSON.stringify(runs?.sel) === JSON.stringify([RUN_TEXT.length, RUN_TEXT.length]), runs, ...got };
};
const runRuns = { mobile: await runOn(kbm), desktop: await runOn(dp) };
if (process.env.PF_QA_P3_TRACE) console.log("format run", JSON.stringify(runRuns));
const runWant = RUN_TEXT.slice(0, -5);
kbChecks.push([
  `19 · word: a bold run splits the row — ⌥⌫ at the end of \`${WORD_FX.fill.length} units, x (⌘B), " 1 234"\` removes \`1 234\` (WebKit hands AppKit the caret's own text node) on the mobile page and natively on the desktop page`,
  ["mobile", "desktop"].every((k) => runRuns[k].staged && runRuns[k].text === runWant && JSON.stringify(runRuns[k].sel) === JSON.stringify([runWant.length, runWant.length])),
]);
kbChecks.push(
  [`19 · word: the corpus (src/lib/macWordBreaks.fixture.json, ${wordCases.length} cases, the Mac's answer on ${WORD_FX.probe.os}, ${WORD_FX.probe.webkit}) — \`macWordRange\` in the MOBILE page's WebKit gives the Mac's range for every one, no exception`, wordCases.length >= 10000 && wordOnMobile.n === wordCases.length && wordOnMobile.offCount === 0],
  [`19 · word: …the MOBILE page's own caret positions, as the claim reads them (\`editableCaretStops\`), are the corpus's at every offset of its ${wordOnMobile.short} short strings (asked of the page in ${wordOnMobile.asked}; the rest settled without asking)`, wordOnMobile.short >= 400 && wordOnMobile.caretOffCount === 0 && wordOnMobile.asked >= 50],
  [`19 · word: …and the pure stand-in (\`graphemeStops\`, ICU's graphemes read around one offset) is a full walk's at every offset there, in JavaScriptCore too (whose \`containing()\` answers the segment before at an astral character's first unit)`, wordOnMobile.pureOffCount === 0],
  [`19 · word: …and the DESKTOP page's native ⌥⌫ / ⌥⌦ remove exactly the corpus's range on a spread sample (${WORD_SAMPLE.length} cases, every 53rd), so the file is still this Mac's`, WORD_SAMPLE.length >= 200 && wordOnDesktop.every((r) => r.staged && r.ok)],
);
// The search is bounded by what its answer needs (review, Phase 3; lib/editKeys.ts, `appKit`): past
// 256 units a window starts (⌥⌫) or ends one unit past (⌥⌦) a boundary of any text, never at
// AppKit's whole blank-free run, and the punctuation steps of one run share it. In the MOBILE
// page's JavaScriptCore — the system ICU, the iPad's kind — every such boundary (`anyTextBoundary`)
// is one ICU's word breaks give, against every class on both sides; and the claim's search on the
// review's 4,256,149-unit rows and its punctuation runs takes milliseconds, where the whole-window
// search took 38 ms to 3.2 s (25.7 s for 1,000 dashes after a blank-free run).
const bounded = await kbm.evaluate(async () => {
  const { anyTextBoundary, appKitWord } = await window.__PF_APP_IMPORT("/src/lib/editKeys.ts");
  const W = new Intl.Segmenter(undefined, { granularity: "word" });
  const ch = (c) => String.fromCharCode(c);
  const units = Array.from({ length: 0x10000 }, (_, c) => c).filter((c) => c < 0xd800 || c > 0xdfff);
  const before = units.filter((c) => anyTextBoundary("a" + ch(c), 1));
  const mid = units.filter((c) => !before.includes(c) && anyTextBoundary("." + ch(c), 1));
  const ideo = units.filter((c) => !before.includes(c) && !mid.includes(c) && anyTextBoundary(ch(c) + ".", 1));
  const FEW = ["a", "Z", "é", "1", "٣", "א", "ア", "ｱ", "漢", "ひ", "한", "ก", "_", "‿", ".", ",", ":", "'", '"', "\u0301", "\u200d", "\u00ad", "\u{1f1e6}", "😀", "©", "+", " ", "\ufffd", "\ud800", "\udc00", "x\u0301", "\u05d0'", "a."];
  const off = [];
  const judge = (pairs) => {
    for (const [a, b] of pairs) {
      let s = "";
      const at = [];
      for (const x of FEW) for (const y of FEW) {
        at.push(s.length + x.length + a.length);
        s += x + a + b + y + "\n";
      }
      const bounds = new Set([...W.segment(s)].map((g) => g.index));
      if (!at.every((k) => bounds.has(k))) off.push(a + b);
    }
  };
  judge(before.flatMap((c) => FEW.map((x) => [x, ch(c)])));
  judge(mid.flatMap((m) => [...before, ...mid].map((p) => [ch(p), ch(m)])));
  judge(mid.flatMap((m) => ideo.filter((_, i) => i % 499 === 0).map((h) => [ch(h), ch(m)])));
  // The review's rows, 4,256,149 units, and its punctuation runs.
  const N = 4256149;
  let seed = 0x7e57c0de;
  const rnd = () => ((seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) / 4294967296);
  const block = (alphabet, n) => Array.from({ length: n }, () => alphabet[Math.floor(rnd() * alphabet.length)]).join("");
  const fill = (unit) => unit.repeat(Math.ceil(N / unit.length)).slice(0, N);
  const b64 = fill(block("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/", 8191));
  const rows = {
    spindump: fill("  10  mach_msg2_trap + 8 (libsystem_kernel.dylib + 4520) [0x18d2a1b3c]\n—"),
    prose: fill("the quick brown fox jumps over the lazy dog, élève déjà 10:30 AM 1 234 567 "),
    base64: b64,
    cjk: fill("我今天去商店买东西这是一个测试数据库连接失败人工智能中华人民共和国今日は天気がいいですね東京タワープログラミング"),
    thai: fill("สวัสดีครับภาษาไทยขอบคุณมากค่ะกรุงเทพมหานครประเทศไทยโปรแกรมเมอร์"),
    json: fill('{"id":12,"name":"item12","tags":["a","b"],"v":341.07},') + "]}}",
  };
  const cases = [];
  for (const [name, t] of Object.entries(rows)) cases.push([`${name} end ⌥⌫`, t, t.length, "backward"], [`${name} start ⌥⌦`, t, 0, "forward"], [`${name} mid ⌥⌫`, t, N >> 1, "backward"]);
  cases.push(["base64 + 100 dashes ⌥⌫", b64 + "-".repeat(100), N + 100, "backward"], ["100 parens + base64 ⌥⌦", "(".repeat(100) + b64, 0, "forward"], ["10,001 dashes ⌥⌫", "-".repeat(10001), 10001, "backward"], ["Loading + 9,994 dots ⌥⌫", "Loading" + ".".repeat(9994), 10001, "backward"]);
  appKitWord("warm up", 7, "backward");
  const times = cases.map(([name, t, at, dir]) => {
    const t0 = performance.now();
    const r = appKitWord(t, at, dir);
    return { name, ms: performance.now() - t0, r };
  });
  return { before: before.length, mid: mid.length, ideo: ideo.length, off: off.slice(0, 10), offCount: off.length, times, slow: times.filter((x) => x.ms > 25).map((x) => `${x.name} ${x.ms.toFixed(1)} ms`) };
});
if (process.env.PF_QA_P3_TRACE) console.log("bounded search", JSON.stringify(bounded));
kbChecks.push(
  [`19 · word: every boundary of any text the bounded search starts or ends a window at (${bounded.before} break-before, ${bounded.mid} MID and ${bounded.ideo} ideograph / kana / Hangul units) is one in the MOBILE page's ICU, after and before every class`, bounded.before > 150 && bounded.mid > 25 && bounded.ideo === 39502 && bounded.offCount === 0],
  [`19 · word: …and the claim's search costs milliseconds on 4,256,149-unit rows (a spindump, prose, base64, CJK, Thai, minified JSON: ${bounded.times.length - 4} of them) and on the punctuation runs (100 dashes after base64, 100 parens before it, 10,001 dashes, \`Loading\` + 9,994 dots): each under 25 ms in the mobile page's JavaScriptCore`, bounded.times.length === 22 && bounded.slow.length === 0],
);
{
  const routeOk = (r, route, gran, mobile, sel) => {
    if (route === "native") return r.prevented === false && r.spy.length === 0;
    if (route === "model") return r.prevented === true && r.spy.length === 0;
    if (!mobile) return r.prevented === false && r.spy.length === 0;
    const dir = sel.startsWith("⌥Delete") || sel.startsWith("⌘Delete") ? "forward" : "backward";
    // Besides the line edge, the claim may read the page's own caret positions — a move by
    // character, never an extend by word and never an execCommand (lib/editKeys.ts, CaretStops).
    const spy = gran === "lineboundary" ? r.spy.slice(0, -1) : r.spy;
    const edge = gran === "lineboundary" ? r.spy[r.spy.length - 1] === `modify extend ${dir} lineboundary` : true;
    return r.prevented === true && edge && spy.every((x) => /^modify move (backward|forward) character$/.test(x));
  };
  kbChecks.push(["19 · deletes: every deletes fixture has its route in this table (claim / model / native)", DEL_FIX.length >= 12 && DEL_FIX.every((f) => DEL_ROUTE[f.id]) && Object.keys(DEL_ROUTE).length === DEL_FIX.length]);
  for (const fx of DEL_FIX) {
    const [route, gran] = DEL_ROUTE[fx.id] ?? ["?", null];
    const m = delRuns.mobile[fx.id];
    const d = delRuns.desktop[fx.id];
    const same = (r) => r.staged && r.text === fx.expect.text && JSON.stringify(r.sel) === JSON.stringify(fx.expect.caret);
    const sig = keySigOf(fx.keys);
    kbChecks.push([
      `19 · deletes: ${fx.id} (${fx.keys}) — the mobile and desktop pages both give ${JSON.stringify(fx.expect.text)} at ${JSON.stringify(fx.expect.caret)}; route ${route}${route === "claim" ? (gran === "none" ? " (mobile: prevented, nothing removed, no execCommand; desktop: native — the Mac's noop:)" : ` (mobile: prevented, ${gran === "lineboundary" ? "the line edge read by modify, " : ""}spliced in the model, no execCommand; desktop: native)`) : ""}`,
      same(m) && same(d) && routeOk(m, route, gran, true, sig) && routeOk(d, route, gran, false, sig),
    ]);
  }
  for (const field of ["note", "body", "name"]) {
    const ok = FIELD_COMBOS.every((combo) => {
      const m = delRuns.mobile[`${field}:${combo}`];
      const d = delRuns.desktop[`${field}:${combo}`];
      const [want, gran] = FIELD_WANT[combo];
      return m.text === want && d.text === want && m.focused && d.focused && m.prevented === true && JSON.stringify(m.spy) === JSON.stringify(gran === "lineboundary" ? ["modify extend backward lineboundary"] : []) && d.prevented === false && d.spy.length === 0;
    });
    kbChecks.push([`19 · deletes: the ${field === "note" ? "note (a textarea)" : field === "body" ? "template body" : "template name (an input)"} — on \`abc def\` ⌥⌫ leaves \`abc \`, ⌘⌫ empties it, ⌥⌦ after \`abc\` leaves \`abc\` and ⌘⌦ there changes nothing, on both pages; on mobile prevented and done by the field's own edit (no execCommand), on the desktop native`, ok]);
  }
  for (const field of ["body", "name"]) {
    const m = delRuns.mobile[`virama:${field}`];
    const d = delRuns.desktop[`virama:${field}`];
    const same = (r) => r.staged && r.text === VIRAMA.left && JSON.stringify(r.sel) === JSON.stringify(VIRAMA.caret) && r.typed === VIRAMA.typed;
    kbChecks.push([`19 · deletes: the ${field === "body" ? "template body" : "template name (an input)"} — ⌥⌦ on \`${VIRAMA.text}\` at ${VIRAMA.at} leaves \`${VIRAMA.left}\` with the caret at ${VIRAMA.caret[0]}, past the cluster the virama now makes with \`a\`, and \`Z\` typed then lands after \`a\`, on both pages (mobile prevented, its claim's splice; the desktop native)`, same(m) && same(d) && m.prevented === true && d.prevented === false && m.spy.every((x) => /^modify move (backward|forward) character$/.test(x)) && d.spy.length === 0]);
  }
}

// ---- 19 · the template name's history (Phase 3.3) ---------------------------------------------------
// The sheet's ⌘Z for the NAME field asks WebKit for the field's native undo (`execCommand("undo")`) on
// the desktop. On iOS that would go WebKit → UIKit's undo manager → PromptFlow's, which sends a ⌘Z back
// to the page — to the same branch, for ever (design-p3 §5.4) — so on mobile the name keeps a model
// history (`TextHistory`) and ⌘Z / ⇧⌘Z step through it, the caret put back; the spy proves no
// execCommand undo or redo is ever called there, and UIKit's own undo (the bridged ⌘Z, via undo)
// lands in the same history. The desktop page keeps execCommand.
const nameState = (pg) =>
  pg.evaluate(() => {
    const el = document.querySelector(".tpl-name");
    return { name: el?.value ?? null, sel: el ? [el.selectionStart, el.selectionEnd] : null, focused: !!el && document.activeElement === el, spy: window.__PF_KB_SPY.filter((x) => x.fn === "execCommand").map((x) => x.cmd) };
  });
const nameRuns = {};
for (const [label, pg] of [["mobile", kbm], ["desktop", dp]]) {
  const r = (nameRuns[label] = {});
  r.ctx = await pg.evaluate(P3_STAGE, { ctx: "sheet", sheet: true });
  await pg.evaluate(() => document.querySelector(".tpl-name")?.focus());
  await pg.keyboard.type("Name", { delay: 20 });
  await kbFrames(pg);
  r.typed = await nameState(pg);
  await edMark(pg);
  await pg.keyboard.press("Meta+z");
  await kbFrames(pg);
  r.undone = await nameState(pg);
  if (label === "mobile") {
    await edMark(pg);
    await pg.keyboard.press("Meta+Shift+z");
    await kbFrames(pg);
    r.redone = await nameState(pg);
    // UIKit's undo (PFUndoManager's bridged ⌘Z, via undo) with the name focused: the same history.
    await edMark(pg);
    await bridgeKey(pg, UNDO_PAYLOAD, 60);
    r.bridged = await nameState(pg);
  }
  await pg.evaluate(P3_STAGE, { ctx: "blurred" });
}
if (process.env.PF_QA_P3_TRACE) console.log("name history", JSON.stringify(nameRuns));
{
  const m = nameRuns.mobile;
  const d = nameRuns.desktop;
  kbChecks.push(
    ["19 · name history: on mobile ⌘Z in the template name undoes the typed `Name` from the field's own history (empty, caret at 0), and no execCommand undo / redo is called", p3ContextHeld(m.ctx, "sheet") && m.typed.name === "Name" && m.typed.focused && m.undone.name === "" && JSON.stringify(m.undone.sel) === "[0,0]" && m.undone.focused && m.undone.spy.length === 0],
    ["19 · name history: …⇧⌘Z redoes it (`Name`, caret at 4), and UIKit's undo (a bridged ⌘Z, via undo) undoes it again — still no execCommand", m.redone.name === "Name" && JSON.stringify(m.redone.sel) === "[4,4]" && m.redone.spy.length === 0 && m.bridged.name === "" && m.bridged.spy.length === 0],
    ["19 · name history: the DESKTOP page keeps WebKit's own undo for the name — its ⌘Z calls execCommand(\"undo\")", p3ContextHeld(d.ctx, "sheet") && d.typed.name === "Name" && JSON.stringify(d.undone.spy) === '["undo"]'],
  );
}

// ---- 19 · the template body's history after a claimed edit (R8) ---------------------------------
// The body's undo records what a NATIVE edit leaves from the state at its keydown (`before`). A
// key the editor handles itself (Enter, Tab, a wrap, a markdown splice, ⌘Z / ⇧⌘Z and, on mobile,
// the claimed ⌥⌫ / ⌘⌫) commits as its own step — and once left that keydown's snapshot behind, so
// the next KEYLESS edit (dictation, Scribble, a QuickType or emoji-picker insert: an `input` with no
// keydown) recorded the state from BEFORE the claimed edit: one ⌘Z undid both, the next did nothing,
// and after a ⌘Z it brought the undone text back. Now `adopt` clears it. On both pages: Enter, a
// wait past the body's coalescing (textHistory's COALESCE_MS, 1 s), a keyless insert, then two ⌘Zs
// must reach the state between; and a ⌘Z, then a keyless insert, then ⌘Z must not resurrect the
// undone text. On mobile also the claimed ⌥⌫ then a keyless insert.
const tplBody = (pg) =>
  pg.evaluate(async () => {
    const { serializeEditor } = await window.__PF_APP_IMPORT("/src/lib/caret.ts");
    const el = document.querySelector(".tpl-editor");
    return el ? serializeEditor(el) : null;
  });
const tplKeyless = async (pg, t) => {
  await pg.evaluate((s) => document.execCommand("insertText", false, s), t);
  await kbFrames(pg);
};
const tplUndo = async (pg) => {
  await pg.keyboard.press("Meta+z");
  await kbFrames(pg);
  return tplBody(pg);
};
const tplHist = {};
for (const [label, pg] of [["mobile", kbm], ["desktop", dp]]) {
  const r = (tplHist[label] = {});
  r.enterCtx = await pg.evaluate(P3_STAGE, { ctx: "sheet", sheet: true });
  await pg.keyboard.press("Enter");
  await kbFrames(pg);
  r.afterEnter = await tplBody(pg);
  await pg.waitForTimeout(1100);
  await tplKeyless(pg, "def");
  r.afterInsert = await tplBody(pg);
  r.undo1 = await tplUndo(pg);
  r.undo2 = await tplUndo(pg);
  r.undoCtx = await pg.evaluate(P3_STAGE, { ctx: "sheet", sheet: true });
  await pg.keyboard.type("XY", { delay: 15 });
  await pg.waitForTimeout(1100);
  r.undoneXY = await tplUndo(pg);
  await tplKeyless(pg, "q");
  r.afterQ = await tplBody(pg);
  r.undoQ = await tplUndo(pg);
  if (label === "mobile") {
    r.delCtx = await pg.evaluate(P3_STAGE, { ctx: "sheet", sheet: true });
    await pg.keyboard.type(" def", { delay: 15 });
    await pg.waitForTimeout(1100);
    await pg.keyboard.press("Alt+Backspace");
    await kbFrames(pg);
    r.afterDel = await tplBody(pg);
    await pg.waitForTimeout(1100);
    await tplKeyless(pg, "xyz");
    r.afterXyz = await tplBody(pg);
    r.delUndo1 = await tplUndo(pg);
    r.delUndo2 = await tplUndo(pg);
  }
  await pg.evaluate(P3_STAGE, { ctx: "blurred" });
}
if (process.env.PF_QA_P3_TRACE) console.log("template body history", JSON.stringify(tplHist));
for (const [label, r] of Object.entries(tplHist))
  kbChecks.push(
    [`19 · body history (${label}): Enter, a keyless insert past the 1 s coalescing, then ⌘Z gives \`abc\\n\` and a second ⌘Z \`abc\` — the claimed Enter and the insert are two steps`, p3ContextHeld(r.enterCtx, "sheet") && r.afterEnter === "abc\n" && r.afterInsert === "abc\ndef" && r.undo1 === "abc\n" && r.undo2 === "abc"],
    [`19 · body history (${label}): typed \`XY\`, ⌘Z (\`abc\`), a keyless \`q\`, then ⌘Z gives \`abc\` again — never the undone \`abcXY\``, p3ContextHeld(r.undoCtx, "sheet") && r.undoneXY === "abc" && r.afterQ === "abcq" && r.undoQ === "abc"],
  );
kbChecks.push(["19 · body history (mobile): the CLAIMED ⌥⌫ (`abc def` → `abc `), a keyless `xyz`, then ⌘Z gives `abc ` and a second ⌘Z `abc def`", p3ContextHeld(tplHist.mobile.delCtx, "sheet") && tplHist.mobile.afterDel === "abc " && tplHist.mobile.afterXyz === "abc xyz" && tplHist.mobile.delUndo1 === "abc " && tplHist.mobile.delUndo2 === "abc def"]);

// ---- 19 · a keyless replacement of a whole row leaves no phantom newline (R9) --------------------
// When a keyless insertion with a space in it replaces a row's WHOLE text — iPadOS's Text
// Replacement (`omw ` → "On my way!" fires over the whole `omw`, before the space), and on either
// platform an IME commit or any `insertText` over a whole-row selection — WebKit removes the run
// spans and leaves its placeholder `<br>` after the bare text: `On my way!<br>`, read here at the
// `input` event. The serializer counted that <br> as a newline, so the row stored
// "On my way!\n" (measured on both pages, and `On my way! \n` in the simulator), a blank line
// that rendered, persisted and synced. It is zero-width now (`zeroWidthBrs`: a final <br> straight
// under the editor after bare text). A genuine trailing newline never takes that shape — ⇧Enter and
// a paste are model edits rendered by buildRunDom — and stays.
const r9N = { n: 0 };
const r9Run = async (pg, { text, sel, act }) => {
  const id = `p3r9${++r9N.n}`;
  const f = await pg.evaluate(P3_STAGE, { ctx: "r9", ops: [{ type: "upsert", node: P3_NODE(id, null, -18432 - r9N.n, text) }], focus: { id, at: "at", sel } });
  const mark = await pg.evaluate(() => window.__PF_QA_CALLS.length);
  await act(pg);
  await kbFrames(pg);
  await pg.waitForTimeout(80);
  const got = await pg.evaluate(({ id, mark }) => window.__PF_QA_CALLS.slice(mark).filter((c) => c.cmd === "set_text" && c.args.node === id).map((c) => c.args.text), { id, mark });
  await pg.evaluate(P3_STAGE, { ctx: "blurred", ops: [{ type: "delete", id }] });
  return { staged: f.text === text && JSON.stringify(f.sel) === JSON.stringify(sel), sets: got, last: got[got.length - 1] ?? null };
};
const r9Exec = (c, v) => (pg) => pg.evaluate(([c, v]) => document.execCommand(c, false, v), [c, v]);
const r9Runs = {};
for (const [label, pg] of [["mobile", kbm], ["desktop", dp]]) {
  r9Runs[label] = {
    replace: await r9Run(pg, { text: "omw", sel: [0, 3], act: r9Exec("insertText", "On my way!") }),
    // The IME-shaped route: while composing the editor neither serializes nor rebuilds, so a
    // whole-row delete leaves WebKit's placeholder and the commit lands in front of it.
    ime: await r9Run(pg, {
      text: "omw",
      sel: [0, 3],
      act: async (p) => {
        await p.evaluate(() => document.activeElement.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "" })));
        await r9Exec("delete")(p);
        await r9Exec("insertText", "hello there")(p);
        await p.evaluate(() => document.activeElement.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "hello there" })));
      },
    }),
    shiftEnter: await r9Run(pg, { text: "abc", sel: [3, 3], act: (p) => p.keyboard.press("Shift+Enter") }),
    paste: await r9Run(pg, {
      text: "abc",
      sel: [3, 3],
      act: (p) =>
        p.evaluate(() => {
          const dt = new DataTransfer();
          dt.setData("text/plain", "x\n");
          document.activeElement.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
        }),
    }),
  };
}
if (process.env.PF_QA_P3_TRACE) console.log("whole-row replacement", JSON.stringify(r9Runs));
for (const [label, r] of Object.entries(r9Runs))
  kbChecks.push(
    [`19 · replacement (${label}): \`omw\` selected whole, a keyless insertText "On my way!" stores "On my way!" — no trailing newline`, r.replace.staged && r.replace.last === "On my way!"],
    [`19 · replacement (${label}): …the IME-shaped route (composing: the whole row deleted, then "hello there" committed in front of WebKit's placeholder) stores "hello there"`, r.ime.staged && r.ime.last === "hello there"],
    [`19 · replacement (${label}): a GENUINE trailing newline stays — ⇧Enter at the end of \`abc\` stores "abc\\n", a paste of "x\\n" there "abcx\\n"`, r.shiftEnter.staged && r.shiftEnter.last === "abc\n" && r.paste.staged && r.paste.last === "abcx\n"],
  );

// ---- 19 · click-to-caret (Phase 3.4) ----------------------------------------------------------------
// A trackpad click is a mouse event, and a static row's mousedown places the caret from the point
// (RowEditor's `textOffsetFromPoint`; Phase 10 keeps it on mousedown). A mouse click at the LEFT
// EDGE + 1 px of character k of a static row — a Range rect over [k, k+1] — puts the caret at k, for
// every k of the row's text, on the desktop page and on the mobile one. Aimed at the edge because a
// point INSIDE a glyph resolves to the nearer boundary, a coin flip on the font's metrics (R2:
// parity-phase2 13: the centre gave k for 12 of 18 characters, the left edge + 1 px 18 of 18). The
// simulator clicks the same point with its virtual mouse (sim-parity-pass.py, group `caret`).
const CARET_TEXT = "the quick brown fox";
const caretRun = async (pg, label) => {
  const id = `p3caret${label}`;
  const out = { staged: await pg.evaluate(P3_STAGE, { ctx: "blurred", ops: [{ type: "upsert", node: P3_NODE(id, null, -16384, CARET_TEXT) }] }), clicks: [] };
  for (let k = 0; k < CARET_TEXT.length; k++) {
    await pg.evaluate(P3_STAGE, { ctx: "blurred" });
    const pt = await pg.evaluate(
      ({ id, k }) => {
        const stat = document.querySelector(`.node-row[data-node-id="${id}"] .node-text-static`);
        if (!stat) return null;
        const w = document.createTreeWalker(stat, NodeFilter.SHOW_TEXT);
        let left = k;
        while (w.nextNode()) {
          const t = w.currentNode;
          if (left < t.data.length) {
            const r = document.createRange();
            r.setStart(t, left);
            r.setEnd(t, left + 1);
            const b = r.getClientRects()[0] ?? r.getBoundingClientRect();
            return { x: b.left + 1, y: b.top + b.height / 2 };
          }
          left -= t.data.length;
        }
        return null;
      },
      { id, k },
    );
    if (!pt) {
      out.clicks.push({ k, got: null, why: "no static text" });
      continue;
    }
    await pg.mouse.click(pt.x, pt.y);
    await kbFrames(pg);
    out.clicks.push({
      k,
      got: await pg.evaluate(async (id) => {
        const { selectionOffsets } = await window.__PF_APP_IMPORT("/src/lib/caret.ts");
        const ed = document.querySelector(`.node-row[data-node-id="${id}"] .node-editor`);
        if (!ed || document.activeElement !== ed) return null;
        const s = selectionOffsets(ed);
        return s.start === s.end ? s.start : [s.start, s.end];
      }, id),
    });
  }
  await pg.evaluate(P3_STAGE, { ctx: "blurred", ops: [{ type: "delete", id }] });
  return out;
};
const caretRuns = { desktop: await caretRun(dp, "desktop"), mobile: await caretRun(kbm, "mobile") };
if (process.env.PF_QA_P3_TRACE) console.log("click-to-caret", JSON.stringify(caretRuns));
for (const [label, page] of [["the desktop page", "desktop"], ["the mobile page", "mobile"]]) {
  const r = caretRuns[page];
  kbChecks.push([
    `19 · click-to-caret: ${label} — a mouse click at the left edge + 1 px of character k of a static row puts the caret at k, for every k of \`${CARET_TEXT}\` (${CARET_TEXT.length} clicks)`,
    r.staged.active === "body" && r.clicks.length === CARET_TEXT.length && r.clicks.every((c) => c.got === c.k),
  ]);
}

// ---- 19a. The per-character style keys, pinned before the refactor (Phase 3) ---------------------
// ⌘B / ⌘I / ⌘U over a selection in a ROW (RowEditor's own keydown, not the block ⌘B over a node
// selection): written and seen green on the old RowEditor (C1), so Phase 3.3's `toggleStyle`
// factor-out must keep it green (R2: parity-phase2 4; M3.26). Each case from a fresh row
// `hello world` with [0, 5] selected, on the desktop page (`dp`) and on the mobile one (`kbm`; section 13 already owns `kp`).
const styleCase = async (pg, which, n) => {
  const id = `p3style${which}${n}`;
  const f = await pg.evaluate(P3_STAGE, {
    ctx: "style",
    ops: [{ type: "upsert", node: P3_NODE(id, null, -8192 - n, "hello world") }],
    focus: { id, at: "at", sel: which === "collapsed" ? [3, 3] : [0, 5] },
  });
  const key = which === "collapsed" ? "b" : which[0];
  const got = await kbPress(pg, `Meta+${key}`, `⌘Key${key.toUpperCase()}`);
  await pg.waitForTimeout(60);
  return pg.evaluate(
    async ({ id, f, got }) => {
      const { selectionOffsets } = await window.__PF_APP_IMPORT("/src/lib/caret.ts");
      const calls = window.__PF_QA_CALLS.filter((c) => c.cmd === "set_text" && c.args.node === id);
      const last = calls[calls.length - 1]?.args ?? null;
      const ed = document.querySelector(`.node-row[data-node-id="${id}"] .node-editor`);
      const sel = ed ? selectionOffsets(ed) : null;
      // The run holding the first character, as painted.
      let run = null;
      if (ed) {
        const w = document.createTreeWalker(ed, NodeFilter.SHOW_TEXT);
        const t = w.nextNode();
        const el = t?.parentElement;
        if (el) {
          const cs = getComputedStyle(el);
          run = { weight: cs.fontWeight, style: cs.fontStyle, decoration: cs.textDecorationLine };
        }
      }
      return { staged: f.sel, prevented: got.rec?.prevented ?? null, sets: calls.length, last: last && { text: last.text, bold: last.boldRanges, italic: last.italicRanges, underline: last.underlineRanges }, sel: sel && [sel.start, sel.end], run };
    },
    { id, f, got },
  );
};
const styleRuns = {};
for (const [name, pg] of [["desktop", dp], ["mobile", kbm]]) {
  let n = 0;
  for (const which of ["bold", "italic", "underline", "collapsed"]) styleRuns[`${name}:${which}`] = await styleCase(pg, which, ++n);
}
const styleOk = (r, which) => {
  if (!r || r.prevented !== true || !r.last || r.last.text !== "hello world") return false;
  const want = { bold: [], italic: [], underline: [] };
  if (which !== "collapsed") want[which] = [0, 5];
  if (JSON.stringify([r.last.bold, r.last.italic, r.last.underline]) !== JSON.stringify([want.bold, want.italic, want.underline])) return false;
  if (which === "collapsed") return true;
  if (JSON.stringify(r.sel) !== "[0,5]") return false;
  if (which === "bold") return r.run?.weight === "700";
  if (which === "italic") return r.run?.style === "italic";
  return (r.run?.decoration ?? "").includes("underline");
};
const styleChecks = [];
for (const name of ["desktop", "mobile"]) {
  for (const which of ["bold", "italic", "underline"])
    styleChecks.push([`19a: ${name} — ⌘${which[0].toUpperCase()} over [0,5] in a row is prevented; the last set_text has ${which} [0,5] and the other two []; the selection stays [0,5]; the run paints it`, styleOk(styleRuns[`${name}:${which}`], which)]);
  styleChecks.push([`19a: ${name} — ⌘B on a collapsed caret is prevented and leaves the three range arrays [] [] []`, styleOk(styleRuns[`${name}:collapsed`], "collapsed")]);
}

// ---- 20. Editing keys and shortcuts, the desktop page's truth (Phase 3) -------------------------
// The DESKTOP page — the shipping React code, DOM and handlers in Playwright's macOS WebKit on the
// Vite DEV server, with Playwright's synthesized keys, read after every handler has run — is the
// oracle the simulator's judge compares against (design-p3 §7). What it stands for: whether the
// page's own handlers prevent a key with THAT key, code and modifiers in THAT staged state. What
// it does NOT: the real Mac's `key` for a shifted punctuation or ⌥ key (Playwright's own US layout:
// ⌘⇧[ is "{"), the text a key types under ⌥ / ⌘, a production build, AppKit's menu bar or text
// substitution. So each entry carries `pwKey` (what Playwright delivered) and `compared` (true only
// where that is the matrix row's key, a letter's case aside, or the row matches on `code`); the
// judge uses `prevented` only where `compared`, and never for a `devOnly` row. One honest gap: the
// stub records mutations without applying them (all but `toggle_completed`), so a press that would
// change the leaf changes nothing here — `prevented` is decided before any mutation lands.
const PARITY_FIX = JSON.parse(readFileSync(new URL("../src/spike/parityFixtures.json", import.meta.url), "utf8"));
const EXPECT_FILE = JSON.parse(readFileSync(new URL("../docs/mobile/ipad-parity.expect.json", import.meta.url), "utf8"));
const MATRIX_SRC = readFileSync(new URL("../src/spike/matrix.ts", import.meta.url), "utf8");
const MATRIX_ROWS = [...MATRIX_SRC.matchAll(/\{ id: "([^"]+)", combo: "(?:[^"\\]|\\.)*", key: "((?:[^"\\]|\\.)*)", code: "([^"]+)", meta: (true|false), ctrl: (true|false), alt: (true|false), shift: (true|false), layer: "([^"]+)"([^\n]*)/g)].map((m) => ({
  id: m[1], key: JSON.parse(`"${m[2]}"`), code: m[3], meta: m[4] === "true", ctrl: m[5] === "true", alt: m[6] === "true", shift: m[7] === "true", layer: m[8],
  devOnly: / devOnly: true(,| \})/.test(m[9]), matchesOn: / matchesOn: "code"(,| \})/.test(m[9]) ? "code" : null,
}));
const rowSig = (r) => `${r.meta ? "⌘" : ""}${r.ctrl ? "⌃" : ""}${r.alt ? "⌥" : ""}${r.shift ? "⇧" : ""}${r.code}`;
const truthSigs = new Map();
for (const r of MATRIX_ROWS) {
  const s = rowSig(r);
  const cur = truthSigs.get(s) ?? { sig: s, rows: [] };
  cur.rows.push(r);
  truthSigs.set(s, cur);
}
const notSent = new Set(EXPECT_FILE.notSent);
const reserved = new Set(Object.keys(EXPECT_FILE.systemReserved));
/** The contexts and the signatures each sends: the sheet only the template editor's and the
 * window's (§9.4). */
const TRUTH_CTX = {
  editor: [...truthSigs.values()].filter((x) => !notSent.has(x.sig) && !reserved.has(x.sig)),
  blurred: [...truthSigs.values()].filter((x) => !notSent.has(x.sig) && !reserved.has(x.sig)),
  sheet: [...truthSigs.values()].filter((x) => !notSent.has(x.sig) && !reserved.has(x.sig) && x.rows.some((r) => r.layer === "template-editor" || r.layer === "window")),
};
/** `compared` (§7): Playwright's key IS the row's key — a single letter's case aside — or the
 * row's handlers match on `code`. */
const comparedFor = (rows, pwKey) =>
  rows.some((r) => r.matchesOn === "code") ||
  rows.some((r) => pwKey === r.key || (/^[a-z]$/i.test(r.key) && typeof pwKey === "string" && pwKey.toLowerCase() === r.key.toLowerCase()));

// The fixtures, played natively on the desktop page: each must equal its `expect` (the desktop's
// own result, written into the file at C1).
const fixtureRuns = [];
let fixN = 0;
const PW_STEP = (k) => k.split("+").map((p) => ({ cmd: "Meta", ctrl: "Control", alt: "Alt", shift: "Shift", backspace: "Backspace", delete: "Delete", left: "ArrowLeft", right: "ArrowRight", up: "ArrowUp", down: "ArrowDown", enter: "Enter", tab: "Tab", escape: "Escape" })[p] ?? (p.length === 1 ? p : p)).join("+");
for (const fx of PARITY_FIX.fixtures) {
  if (fx.keys == null) continue;
  const id = `p3fx${++fixN}`;
  if (fx.field === "note") {
    const f = await stageNote(dp, id, fx, -16384 - fixN);
    for (const step of fx.keys.split(" ")) await dp.keyboard.press(PW_STEP(step));
    await dp.waitForTimeout(80);
    const got = await noteNow(dp, id);
    fixtureRuns.push({ id: fx.id, staged: { text: f.text, sel: f.sel }, text: got.text, sel: got.sel, clip: [], ok: f.text === fx.text && JSON.stringify(f.sel) === JSON.stringify(fx.caret) && got.text === fx.expect.text && JSON.stringify(got.sel) === JSON.stringify(fx.expect.caret) });
    continue;
  }
  const f = await dp.evaluate(P3_STAGE, {
    ctx: "fixture",
    ops: [{ type: "upsert", node: P3_NODE(id, null, -16384 - fixN, fx.text, fx.kind) }],
    focus: { id, at: "at", sel: fx.caret },
  });
  await dp.evaluate(() => (window.__PF_KB_CLIP.length = 0));
  if (fx.keys.startsWith("text:")) await dp.keyboard.type(fx.keys.slice(5), { delay: 5 });
  else for (const step of fx.keys.split(" ")) await dp.keyboard.press(PW_STEP(step));
  await dp.waitForTimeout(80);
  const got = await dp.evaluate(async (id) => {
    const { selectionOffsets, serializeEditor } = await window.__PF_APP_IMPORT("/src/lib/caret.ts");
    const ed = document.querySelector(`.node-row[data-node-id="${id}"] .node-editor`);
    const calls = window.__PF_QA_CALLS.filter((c) => c.cmd === "set_text" && c.args.node === id);
    const sel = ed ? selectionOffsets(ed) : null;
    return { text: calls.length ? calls[calls.length - 1].args.text : null, dom: ed ? serializeEditor(ed) : null, sel: sel && [sel.start, sel.end], clip: window.__PF_KB_CLIP.slice() };
  }, id);
  const text = got.text ?? got.dom;
  const clipOk = fx.expectClipboard == null || (got.clip.length === 1 && got.clip[0] === fx.expectClipboard);
  fixtureRuns.push({ id: fx.id, staged: { text: f.text, sel: f.sel }, text, sel: got.sel, clip: got.clip, ok: clipOk && f.text === fx.text && JSON.stringify(f.sel) === JSON.stringify(fx.caret) && text === fx.expect.text && JSON.stringify(got.sel) === JSON.stringify(fx.expect.caret) });
}
await dp.evaluate(P3_STAGE, { ctx: "blurred" });

// The truth: every sent, non-reserved signature, in each context, from its staged state.
const truth = { editor: {}, blurred: {}, sheet: {} };
const truthHeld = { editor: 0, blurred: 0, sheet: 0 };
const truthBroken = [];
let prevLeaf = null;
for (const [ctx, list] of Object.entries(TRUTH_CTX)) {
  for (const x of list) {
    let args;
    if (ctx === "editor") {
      const s = p3Leaf(prevLeaf);
      prevLeaf = s.id;
      args = s.args;
    } else if (ctx === "sheet") args = { ctx: "sheet", sheet: true };
    else args = { ctx: "blurred" };
    const f = await dp.evaluate(P3_STAGE, args);
    if (!p3ContextHeld(f, ctx)) {
      truthBroken.push({ ctx, sig: x.sig, f });
      continue;
    }
    truthHeld[ctx] += 1;
    if (process.env.PF_QA_P3_TRACE) console.log("truth press:", ctx, x.sig);
    const got = await kbPress(dp, pwCombo(x.rows[0]), x.sig);
    const pwKey = got.rec?.key ?? null;
    const devOnly = x.rows.some((r) => r.devOnly);
    truth[ctx][x.sig] = { prevented: got.rec?.prevented ?? null, pwKey, compared: !devOnly && comparedFor(x.rows, pwKey), ...(devOnly ? { devOnly: true } : {}) };
  }
}
await dp.evaluate(P3_STAGE, { ctx: "blurred" });
const truthLoads = await dp.evaluate(() => sessionStorage.getItem("pf-kb-loads"));
const truthFile = { schema: 2, source: `Playwright WebKit ${b.version()}, Vite dev server (DEV)`, contexts: truth };
const TRUTH_PATH = new URL("../docs/mobile/ipad-parity.desktop.json", import.meta.url);
let committedTruth = null;
try {
  committedTruth = JSON.parse(readFileSync(TRUTH_PATH, "utf8"));
} catch {
  committedTruth = null;
}
if (process.env.PF_QA_PARITY_OUT && kbSelfOk && kbSelfDiscriminates && truthBroken.length === 0) {
  writeFileSync(process.env.PF_QA_PARITY_OUT, JSON.stringify(truthFile, null, 1) + "\n");
  console.log(`qa: wrote the desktop page's truth to ${process.env.PF_QA_PARITY_OUT}`);
}
const truthSame = !!committedTruth && JSON.stringify(committedTruth.contexts) === JSON.stringify(truth);
const truthUncompared = Object.fromEntries(Object.entries(truth).map(([c, m]) => [c, Object.entries(m).filter(([, v]) => !v.compared && !v.devOnly).map(([k, v]) => `${k}(${JSON.stringify(v.pwKey)})`)]));
const editTruthChecks = [
  ["20: the logger reads App's preventDefault — ⌘= in a row and ⌘[ blurred log prevented (the self-check, run before anything is judged or written)", kbSelfOk],
  ["20: …and the old shape (window bubble, registered first, read at once) logs NOT prevented for the same two presses: the self-check discriminates (M3.27)", kbSelfDiscriminates],
  ["20: the self-check's own contexts held (a staged leaf focused at 3; blurred)", p3ContextHeld(kbSelf.editorCtx, "editor") && p3ContextHeld(kbSelf.blurredCtx, "blurred")],
  [`20: every fixture played natively on the desktop page equals its \`expect\` (${fixtureRuns.length})`, fixtureRuns.length > 0 && fixtureRuns.every((r) => r.ok)],
  ["20: every press started from its context's staged state (the active element, no selection, not drilled, `abc` at 3)", truthBroken.length === 0 && truthHeld.editor === TRUTH_CTX.editor.length && truthHeld.blurred === TRUTH_CTX.blurred.length && truthHeld.sheet === TRUTH_CTX.sheet.length],
  ["20: no press navigated the desktop page away (it loaded once)", truthLoads === "1"],
  ["20: every sent, non-reserved signature reached the logger in each context", Object.values(truth).every((m) => Object.values(m).every((v) => v.prevented !== null))],
  ["20: the desktop page's truth equals the committed docs/mobile/ipad-parity.desktop.json (re-generate it with PF_QA_PARITY_OUT on a deliberate desktop change)", truthSame],
];

await kbm.close();
await dp.close();

// ---- 21. Touch, part 1 (Phase 11): fingers on the outline -----------------------------------
// design-p11 §6.3. Its own pages: `tp`, Phase 2's mobile shell page opened WITH a touchscreen (so
// `(any-hover: none)` holds and trusted `touchscreen.tap`s bring the compat events and a sticky
// :hover), `fp` the same without one (the folio: a trackpad, hover mode until a finger presses),
// and `D`, a desktop page whose init script records every listener the page adds (TD4). The
// desktop controls are section 16's `xp` and `fq`. Each Phase 11 commit adds its own checks here;
// what holds on the code before Phase 11 (the guards: T6, T23, T76, TD1–TD4, the desktop halves of
// T13, T14 and T42, and T43–T45 on the folio and the desktop) lands first, with the helpers.
const touch = await (async () => {
  const checks = [];
  const log = {};
  const { xp, fq } = gesture.pages;
  const { WIN, touchDrag, rowIn, glyphIn, centre, callCount, drilledIn, ghosts } = gesture.helpers;

  /** Every touch page's init: section 16's pointerdown record; a RESPONDER registry (every element
   * given a click / mousedown / mouseup / mouseover / mousemove / mouseout listener — what makes a
   * node a responder to iOS's tap approximation — React's root among them); a window CAPTURE count
   * of pointer events (`fingerHold`'s self-check: an event dispatched at a node that has left the
   * document reaches no window listener); the time of the page's last finger event (`unstamp`); a
   * FRAME HOLD (`__PF_QA_RAF(false)` queues new rAF callbacks, a cancel removes a queued one, and
   * `__PF_QA_RAF(true)` hands the queue to the real rAF in order — React 19 renders through
   * MessageChannel, never rAF, so the app keeps rendering while frames are held); an INTERVAL
   * registry (`__PF_QA_INTERVALS()` is the number still live); and section 19's app-module import. */
  const TOUCH_INIT = () => {
    window.__PF_QA_PDOWN = [];
    window.addEventListener("pointerdown", (e) => window.__PF_QA_PDOWN.push({ id: e.pointerId, type: e.pointerType, trusted: e.isTrusted }), true);
    const RESP = new WeakMap();
    const RTYPES = new Set(["click", "mousedown", "mouseup", "mouseover", "mousemove", "mouseout"]);
    const add0 = EventTarget.prototype.addEventListener;
    const rem0 = EventTarget.prototype.removeEventListener;
    EventTarget.prototype.addEventListener = function (type, fn, o) {
      if (RTYPES.has(type) && this instanceof Element && fn) RESP.set(this, (RESP.get(this) ?? 0) + 1);
      return add0.call(this, type, fn, o);
    };
    EventTarget.prototype.removeEventListener = function (type, fn, o) {
      if (RTYPES.has(type) && this instanceof Element && fn && RESP.get(this)) RESP.set(this, RESP.get(this) - 1);
      return rem0.call(this, type, fn, o);
    };
    window.__PF_QA_IS_RESPONDER = (el) => (RESP.get(el) ?? 0) > 0;
    window.__PF_QA_PCOUNT = 0;
    window.__PF_QA_FH_COUNTING = true;
    window.__PF_QA_LASTFINGER = 0;
    for (const t of ["pointerdown", "pointermove", "pointerup", "pointercancel"]) {
      window.addEventListener(
        t,
        (e) => {
          window.__PF_QA_PCOUNT += 1;
          if (e.pointerType !== "mouse") window.__PF_QA_LASTFINGER = performance.now();
        },
        true,
      );
    }
    const raf0 = window.requestAnimationFrame.bind(window);
    const caf0 = window.cancelAnimationFrame.bind(window);
    let held = false;
    let next = -1;
    const queued = new Map();
    const forwarded = new Map();
    window.requestAnimationFrame = (cb) => {
      if (!held) return raf0(cb);
      const id = next--;
      queued.set(id, cb);
      return id;
    };
    window.cancelAnimationFrame = (id) => {
      if (queued.delete(id)) return;
      if (forwarded.has(id)) {
        caf0(forwarded.get(id));
        forwarded.delete(id);
        return;
      }
      caf0(id);
    };
    window.__PF_QA_RAF = (run) => {
      held = !run;
      if (!run) return;
      const all = [...queued];
      queued.clear();
      for (const [id, cb] of all) forwarded.set(id, raf0((t) => (forwarded.delete(id), cb(t))));
    };
    const si0 = window.setInterval.bind(window);
    const ci0 = window.clearInterval.bind(window);
    const live = new Set();
    window.setInterval = (fn, ms, ...a) => {
      const id = si0(fn, ms, ...a);
      live.add(id);
      return id;
    };
    window.clearInterval = (id) => {
      live.delete(id);
      ci0(id);
    };
    window.__PF_QA_INTERVALS = () => live.size;
    window.__PF_APP_IMPORT = (path) => {
      const hit = performance.getEntriesByType("resource").map((e) => e.name).filter((n) => new URL(n).pathname === path).pop();
      return import(hit ?? path);
    };
  };

  /** `D`'s init (TD4): every listener the page adds, by target, type and phase, minus every one it
   * takes off (matched on the same function and phase, as the DOM matches a removal). A `once`
   * listener is kept too until it has run (review R18: skipping it let a desktop-leaking `{once:
   * true}` listener pass): it removes itself unseen at its first dispatch, so a companion `once`
   * listener on the same target, type and phase drops its record then. Each entry also keeps whether
   * it asked to be passive and its function, whose source names its owner (TD4's identity read). */
  const LISTENER_INIT = () => {
    const live = [];
    const cap = (o) => (typeof o === "boolean" ? o : !!o?.capture);
    const passive = (o) => typeof o === "object" && o?.passive === true;
    const add0 = EventTarget.prototype.addEventListener;
    const rem0 = EventTarget.prototype.removeEventListener;
    // `fingerHold`'s pointer counter, registered BEFORE the registry wraps addEventListener: the
    // harness's own listener is never one of the page's.
    window.__PF_QA_FH_COUNTING = true;
    window.__PF_QA_PCOUNT = 0;
    for (const t of ["pointerdown", "pointermove", "pointerup", "pointercancel"]) add0.call(window, t, () => (window.__PF_QA_PCOUNT += 1), true);
    EventTarget.prototype.addEventListener = function (type, fn, o) {
      const c = cap(o);
      if (fn && !live.some((l) => l.target === this && l.type === type && l.fn === fn && l.capture === c)) {
        const entry = { target: this, type, fn, capture: c, passive: passive(o) };
        live.push(entry);
        if (typeof o === "object" && o?.once)
          add0.call(this, type, () => {
            const i = live.indexOf(entry);
            if (i >= 0) live.splice(i, 1);
          }, { capture: c, once: true });
      }
      return add0.call(this, type, fn, o);
    };
    EventTarget.prototype.removeEventListener = function (type, fn, o) {
      const c = cap(o);
      const i = live.findIndex((l) => l.target === this && l.type === type && l.fn === fn && l.capture === c);
      if (i >= 0) live.splice(i, 1);
      return rem0.call(this, type, fn, o);
    };
    window.__PF_QA_LISTENERS = () => live;
    window.__PF_APP_IMPORT = (path) => {
      const hit = performance.getEntriesByType("resource").map((e) => e.name).filter((n) => new URL(n).pathname === path).pop();
      return import(hit ?? path);
    };
  };

  /** A mobile page (Phase 2's shell shape over a joined store) with the touch init. */
  const touchPage = (snapshot, { hasTouch = true, width = 1024, height = 1366 } = {}) => shellPage(snapshot, { width, height, hasTouch, init: TOUCH_INIT });
  /** A DESKTOP page (section 16's shape) whose init records every listener (TD4). */
  const listenerPage = async (nodes, win) => {
    const pg = await b.newPage({ viewport: { width: 1100, height: 760 }, deviceScaleFactor: 2, colorScheme: "dark" });
    pg.on("pageerror", (e) => errors.push(String(e)));
    pg.on("console", (m) => {
      if (m.type() === "error") errors.push(m.text());
    });
    await pg.addInitScript(LISTENER_INIT);
    await pg.addInitScript(tauriStub, { rev: 1, nodes, canUndo: false, canRedo: false });
    await pg.addInitScript((w) => localStorage.setItem("pf.win.main", JSON.stringify(w)), win);
    await pg.goto(URL_, { waitUntil: "domcontentloaded" });
    await pg.waitForSelector(".node-row", { timeout: 15000 });
    await pg.addStyleTag({ content: "html,body{background:#101014 !important}" });
    await pg.waitForTimeout(450);
    return pg;
  };

  // ---- helpers (section 21's own; section 16's are untouched) ------------------------------
  /** The invokes that only READ (section 16's READS, plus the in-app menus' specs, which the long
   * press's menu asks for), and the haptic, counted on its own (`haptics`). */
  const READS21 = /^(snapshot|get_settings|get_setting|log_msg|plugin:event\|.*|sync_status|sync_get_config|sync_phase|prompt_templates|take_join_fold|migrate_focus_order|row_menu_spec|templates_menu_spec)$/;
  const doneSince21 = (pg, n) => pg.evaluate((k) => window.__PF_QA_CALLS.slice(k), n).then((cs) => cs.filter((c) => !READS21.test(c.cmd) && c.cmd !== "haptic_lift"));
  const callsSince = (pg, n, cmd) => pg.evaluate(({ k, cmd }) => window.__PF_QA_CALLS.slice(k).filter((c) => c.cmd === cmd).length, { k: n, cmd });
  const haptics = (pg, n) => callsSince(pg, n, "haptic_lift");
  const frames2 = (pg) => pg.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

  /** A synthetic finger on a TIMELINE (design-p11 §6.3). At t = 0 a touch `pointerdown` and a
   * cancelable `touchstart` at the element under (x, y), remembered as the touch's NODE; then each
   * step at its `t` (ms from the press, with real waits between, so the arena's performance.now()
   * clock advances): `move` (a pointermove + a cancelable touchmove), `probe` (page expressions
   * read after two rAFs, finger down), `up` (pointerup + cancelable touchend), `cancel` (a
   * pointercancel only — later moves send only an uncancelable touchmove and `up` only a touchend,
   * as iOS does once a pan has taken the pointer), `touchcancel` (pointercancel + touchcancel),
   * `touchend` (a cancelable touchend at the node and NO pointer event: a release whose pointerup
   * was lost), `compat` (mousedown, mouseup, click at the NODE at the touch's last point — `always`,
   * or `ifNotPrevented`: only if the touchend was not prevented), `key` (a real key press),
   * `freeze` / `thaw` (the frame hold, so a step can land between a claim's timer task and its
   * frame), `eval` (page code at that moment: a second finger, a store delta, a stray event), `node`
   * (Node-side code at that moment, after two rAFs — a screenshot of what the finger shows). Touch
   * events always go to the NODE, even detached; pointer events go to a capture host
   * that holds the pointer (never in qa: a synthetic id throws), else to the node while it is
   * connected, else (`route: "live"`) to `elementFromPoint` or `<html>`, or (`route: "origin"`) to
   * the node anyway — and after each one the window's counter must have seen it, or this throws
   * `event lost`. Returns the touch events' `prevented` flags, the probes and the arena's trace. */
  const fingerHold = async (pg, x, y, steps = [], { id = 7, route = "live" } = {}) => {
    const t0 = Date.now();
    await pg.evaluate(
      ({ x, y, id, route }) => {
        // A page without the touch init (section 16's desktop pages) gets the counter now.
        if (!window.__PF_QA_FH_COUNTING) {
          window.__PF_QA_FH_COUNTING = true;
          window.__PF_QA_PCOUNT = 0;
          for (const t of ["pointerdown", "pointermove", "pointerup", "pointercancel"]) window.addEventListener(t, () => (window.__PF_QA_PCOUNT += 1), true);
        }
        const node = document.elementFromPoint(x, y) ?? document.documentElement;
        const st = (window.__PF_QA_FH = { node, id, route, x, y, cancelled: false, flags: { touchstart: null, moves: [], touchend: null, touchendStep: null, touchcancel: null }, probes: {}, trace0: window.__PF_QA_TT?.length ?? 0 });
        const tch = () => document.createTouch(window, st.node, st.id, st.x, st.y, st.x, st.y);
        // WebKit's TouchEvent takes TouchLists (an array is a TypeError), made by the document.
        st.touchEv = (type, cancelable) => {
          const t = tch();
          const one = document.createTouchList(t);
          const live = type === "touchend" || type === "touchcancel" ? document.createTouchList() : one;
          return st.node.dispatchEvent(new TouchEvent(type, { bubbles: true, cancelable, composed: true, touches: live, targetTouches: live, changedTouches: one }));
        };
        st.pointerEv = (type) => {
          const hosts = [...document.querySelectorAll(".outline-scroll, .focus-pane, .focus-pane-shell")];
          const host = hosts.find((h) => {
            try {
              return h.hasPointerCapture(st.id);
            } catch {
              return false;
            }
          });
          const target = host ?? (st.node.isConnected ? st.node : st.route === "origin" ? st.node : (document.elementFromPoint(st.x, st.y) ?? document.documentElement));
          const before = window.__PF_QA_PCOUNT;
          target.dispatchEvent(new PointerEvent(type, { pointerId: st.id, pointerType: "touch", isPrimary: true, button: type === "pointermove" ? -1 : 0, buttons: type === "pointerdown" || type === "pointermove" ? 1 : 0, clientX: st.x, clientY: st.y, bubbles: true, cancelable: true, composed: true }));
          if (window.__PF_QA_PCOUNT === before) throw new Error(`event lost: ${type} at ${target === st.node ? "the node" : target.className || target.tagName}`);
        };
        // When the finger went down (page clock): a probe can read how late it ran (T20's `dt`).
        st.tDown = performance.now();
        st.pointerEv("pointerdown");
        st.flags.touchstart = !st.touchEv("touchstart", true);
      },
      { x, y, id, route },
    );
    for (const s of [...steps].sort((a, c) => a.t - c.t)) {
      await pg.waitForTimeout(Math.max(0, t0 + s.t - Date.now()));
      if (s.do === "key") {
        await pg.keyboard.press(s.key);
        continue;
      }
      // `node`: Node-side code at that moment, finger down (a screenshot of what the finger shows).
      if (s.do === "node") {
        await frames2(pg);
        await s.fn();
        continue;
      }
      if (s.do === "probe") {
        await frames2(pg);
        // A probe may be async (an app module read through `__PF_APP_IMPORT`): each is awaited.
        const got = await pg.evaluate(async (probe) => {
          const out = {};
          for (const [k, expr] of Object.entries(probe)) out[k] = await new Function(`return (${expr});`)();
          return out;
        }, typeof s.probe === "string" ? { value: s.probe } : s.probe);
        await pg.evaluate(({ t, got }) => (window.__PF_QA_FH.probes[t] = got), { t: s.t, got });
        continue;
      }
      await pg.evaluate((s) => {
        const st = window.__PF_QA_FH;
        if (s.x !== undefined) [st.x, st.y] = [s.x, s.y];
        switch (s.do) {
          case "move":
            if (!st.cancelled) st.pointerEv("pointermove");
            st.flags.moves.push({ t: s.t, prevented: !st.touchEv("touchmove", !st.cancelled) });
            break;
          case "up":
            if (!st.cancelled) st.pointerEv("pointerup");
            st.flags.touchend = !st.touchEv("touchend", !st.cancelled);
            break;
          case "cancel":
            st.pointerEv("pointercancel");
            st.cancelled = true;
            break;
          case "touchcancel":
            if (!st.cancelled) st.pointerEv("pointercancel");
            st.cancelled = true;
            st.flags.touchcancel = !st.touchEv("touchcancel", false);
            break;
          case "touchend":
            st.flags.touchendStep = !st.touchEv("touchend", true);
            break;
          case "compat": {
            if (s.mode === "ifNotPrevented" && st.flags.touchend) break;
            for (const type of ["mousedown", "mouseup", "click"])
              st.node.dispatchEvent(new MouseEvent(type, { button: 0, buttons: type === "mousedown" ? 1 : 0, clientX: st.x, clientY: st.y, bubbles: true, cancelable: true, composed: true }));
            st.flags.compatSent = true;
            break;
          }
          case "freeze":
            window.__PF_QA_RAF(false);
            break;
          case "eval":
            new Function(s.fn)();
            break;
          case "thaw":
            window.__PF_QA_RAF(true);
            break;
        }
      }, s);
    }
    return pg.evaluate(() => {
      const st = window.__PF_QA_FH;
      return { flags: st.flags, probes: st.probes, trace: (window.__PF_QA_TT ?? []).slice(st.trace0), node: st.node.className?.baseVal ?? st.node.className };
    });
  };
  /** A trusted finger tap (`page.touchscreen.tap`): on an app page it brings the compat events and
   * a sticky :hover, and it sends no mouse-type pointermove, so it never clears `data-finger`. */
  const tap = (pg, x, y) => pg.touchscreen.tap(x, y);
  /** A synthetic touch pointerdown + pointerup (id 99) at <body> — no arena host — to stamp finger
   * mode again on a page a check drove with Playwright's mouse. */
  const restamp = (pg) =>
    pg.evaluate(() => {
      for (const type of ["pointerdown", "pointerup"])
        document.body.dispatchEvent(new PointerEvent(type, { pointerId: 99, pointerType: "touch", isPrimary: true, button: 0, buttons: type === "pointerdown" ? 1 : 0, clientX: 5, clientY: 5, bubbles: true, composed: true }));
    });
  /** Back to hover mode: wait until 450 ms after the page's last finger event, move Playwright's
   * mouse, wait two frames; answers whether `data-finger` is gone (every `fp` check that needs
   * hover mode starts with it — earlier checks on `fp` stamp it). */
  const unstamp = async (pg, at = { x: 1000, y: 1300 }) => {
    const since = await pg.evaluate(() => performance.now() - (window.__PF_QA_LASTFINGER ?? 0));
    if (since < 450) await pg.waitForTimeout(450 - since);
    await pg.mouse.move(at.x, at.y);
    await pg.mouse.move(at.x - 4, at.y - 4);
    await frames2(pg);
    await frames2(pg);
    return pg.evaluate(() => !("finger" in document.documentElement.dataset));
  };
  /** ⇧F9's mechanism: the collapse animation's clock at 3 s, or back. */
  const slow = (pg, on) => pg.evaluate((on) => (on ? document.documentElement.style.setProperty("--collapse-anim-dur", "3000ms") : document.documentElement.style.removeProperty("--collapse-anim-dur")), on);
  /** A control's box and its `::before` box (the hit cell: its computed offsets read back into
   * client coordinates; null when it has no content). */
  const cellOf = (pg, sel, i = 0) =>
    pg.evaluate(
      ({ sel, i }) => {
        const el = document.querySelectorAll(sel)[i];
        if (!el) return null;
        const r = el.getBoundingClientRect();
        const cs = getComputedStyle(el, "::before");
        const box = { left: r.left, top: r.top, right: r.right, bottom: r.bottom, w: r.width, h: r.height };
        if (cs.content === "none" || cs.content === "normal") return { box, cell: null };
        const px = (v) => parseFloat(v) || 0;
        return { box, cell: { left: r.left + px(cs.left), top: r.top + px(cs.top), right: r.right - px(cs.right), bottom: r.bottom - px(cs.bottom) } };
      },
      { sel, i },
    );
  /** What `elementFromPoint` lands on, named by the control it belongs to. */
  const CONTROLS = ".glyph-slot, .prompt-line-bullet, .chevron, .row-action, .add-child-btn, .bar-btn, .focus-handle, .focus-index, .focus-stage, .focus-resize-handle, .tap-trailing, .prompt-panel, .editor-hug, .node-row";
  const probe = (pg, x, y) =>
    pg.evaluate(
      ({ x, y, CONTROLS }) => {
        const el = document.elementFromPoint(x, y);
        const c = el?.closest(CONTROLS);
        return c ? { cls: typeof c.className === "string" ? c.className : String(c.className.baseVal), label: c.getAttribute("aria-label"), node: c.closest(".node-row")?.dataset.nodeId ?? null } : null;
      },
      { x, y, CONTROLS },
    );
  /** A port of WebKit's `qualifyingNodeAtViewportLocation` (FrameIOS.mm), the tap approximation:
   * hit-test (x, y); walk up to the first RESPONDER (a non-disabled button, input, select, textarea,
   * a[href], a [tabindex] element, an editable, or an element with a mouse listener — the page's
   * registry); in an editable, its root editable and no approximation; else the four probes
   * (−.3, −.3), (−.6, −.6), (+.3, +.3), (−.9, −.9) × r, each offset truncated toward zero as
   * IntSize does, taking the first probe whose responder is a STRICT descendant of the first one.
   * Returns where a synthetic click would go, named as `probe` names it. */
  const iosTapTarget = (pg, x, y, r = 12) =>
    pg.evaluate(
      ({ x, y, r, CONTROLS }) => {
        const responds = (el) =>
          (el instanceof HTMLButtonElement && !el.disabled) ||
          ((el instanceof HTMLInputElement || el instanceof HTMLSelectElement || el instanceof HTMLTextAreaElement) && !el.disabled) ||
          (el instanceof HTMLAnchorElement && el.hasAttribute("href")) ||
          el.hasAttribute?.("tabindex") ||
          el.isContentEditable ||
          window.__PF_QA_IS_RESPONDER?.(el);
        const responderAt = (px, py) => {
          for (let el = document.elementFromPoint(px, py); el; el = el.parentElement ?? el.getRootNode()?.host ?? null) if (el instanceof Element && responds(el)) return el;
          return null;
        };
        const name = (c0) => {
          if (!c0) return null;
          const c = c0.closest(CONTROLS) ?? c0;
          return { cls: typeof c.className === "string" ? c.className : String(c.className?.baseVal ?? c.tagName), label: c.getAttribute?.("aria-label") ?? null, node: c.closest?.(".node-row")?.dataset.nodeId ?? null, el: c0.className && typeof c0.className === "string" ? c0.className : c0.tagName };
        };
        const orig = responderAt(x, y);
        if (!orig) return null;
        if (orig.isContentEditable) {
          let root = orig;
          while (root.parentElement?.isContentEditable) root = root.parentElement;
          return name(root);
        }
        for (const [fx, fy] of [[-0.3, -0.3], [-0.6, -0.6], [0.3, 0.3], [-0.9, -0.9]]) {
          const c = responderAt(x + Math.trunc(fx * r), y + Math.trunc(fy * r));
          if (c && c !== orig && orig.contains(c)) return name(c);
        }
        return name(orig);
      },
      { x, y, r, CONTROLS },
    );

  // ---- the pages ---------------------------------------------------------------------------
  const tp = await touchPage(SNAPSHOT);
  const fp = await touchPage(SNAPSHOT, { hasTouch: false });
  // D: the same tree at tp's font (the base, 14) with the focus pane open in the sidebar, so TD4
  // has a `.focus-pane` to watch; n4 pinned so the pane has a member.
  const D_NODES = placePinned(NODES.map((n) => (n.id === "n4" ? { ...n, isHighlighted: true } : { ...n })));
  const D = await listenerPage(D_NODES, WIN({ fontSize: 14, focusPaneExpanded: true, focusPaneLayout: "sidebar" }));

  // ---- guards: what holds before Phase 11 and must keep holding ------------------------------
  // T6 — the desktop's and the folio's hover reveal is untouched: a hovered row's actions at
  // opacity 1; and no `pf-focused` anywhere on the desktop page, a row focused or not.
  const hoverActs = async (pg, text) => {
    const bb = await pg.locator(".node-row", { hasText: text }).first().locator(".node-text-wrap, .node-text-static").first().boundingBox();
    await pg.mouse.move(bb.x + 6, bb.y + bb.height / 2);
    await pg.waitForTimeout(250);
    return pg.evaluate((text) => {
      const row = [...document.querySelectorAll(".node-row")].find((r) => r.textContent.includes(text));
      return Number(getComputedStyle(row.querySelector(".row-actions")).opacity);
    }, text);
  };
  const t6Fp = { unstamped: await unstamp(fp), opacity: await hoverActs(fp, "Tail node") };
  const t6D = await hoverActs(D, "Tail node");
  await D.locator(".node-row", { hasText: "Tail node" }).first().locator(".node-text-wrap, .node-text-static").first().click();
  await D.waitForTimeout(150);
  const t6DFocused = await D.evaluate(() => ({ pf: document.querySelectorAll(".pf-focused").length, editing: !!document.activeElement?.closest(".node-row") }));
  await D.keyboard.press("Escape");
  await D.mouse.move(1050, 740);
  checks.push(["touch T6: the hover reveal is the Mac's on the desktop page and on the folio (a hovered row's actions at opacity 1, hover mode first); no pf-focused on the desktop page, a row focused or not", t6Fp.unstamped && t6Fp.opacity === 1 && t6D === 1 && t6DFocused.editing && t6DFocused.pf === 0]);

  // T23 — section 16's G23 shape: a 2-frame finger drag of a glyph on the desktop page arms nothing.
  let n0 = await callCount(xp);
  const tailXp = await centre(glyphIn(xp, "Tail node"));
  const t23Drag = await touchDrag(xp, tailXp.x, tailXp.y, 0, -60, `!!document.querySelector(".drag-ghost")`);
  await xp.waitForTimeout(250);
  const t23 = { ...t23Drag, done: await doneSince21(xp, n0), drilled: await drilledIn(xp) };
  checks.push(["touch T23: on the desktop page a finger dragging a glyph arms nothing — no ghost, nothing sent, no drill", t23.seen === false && t23.done.length === 0 && !t23.drilled]);

  // T76 — section 16's G19: the grip is touch-action none; the handle and the glyph are not.
  const t76 = await fq.evaluate(() => ({
    grip: getComputedStyle(document.querySelector(".focus-resize-handle")).touchAction,
    handle: getComputedStyle(document.querySelector(".focus-handle")).touchAction,
    glyph: getComputedStyle(document.querySelector(".glyph-slot")).touchAction,
  }));
  checks.push(["touch T76: touch-action is still none on the grip only (the handle and the glyph keep a finger's scroll)", t76.grip === "none" && t76.handle !== "none" && t76.glyph !== "none"]);

  // TD1 — on the desktop page a finger held 600 ms on a row's static text opens no menu, asks for
  // none, and its touchend is not prevented.
  const textOf = async (pg, text) => {
    const bb = await rowIn(pg, text).locator(".node-text-wrap, .node-text-static").first().boundingBox();
    return { x: bb.x + Math.min(30, bb.width / 2), y: bb.y + bb.height / 2 };
  };
  n0 = await callCount(xp);
  const afterText = await textOf(xp, "After the nested divider");
  // …and the touch arena watched nothing (C4: its live press, read mid-hold, is null — every gate on
  // the outline's path to it is mobile-only).
  const td1Hold = await fingerHold(xp, afterText.x, afterText.y, [{ t: 600, do: "probe", probe: { menu: `!!document.querySelector("[data-row-actions-menu]")`, live: `(async () => (await (window.__PF_APP_IMPORT ?? ((p) => import(p)))("/src/lib/touchPress.ts")).liveTouch())()` } }, { t: 650, do: "up" }]);
  await xp.waitForTimeout(150);
  const td1 = { hold: td1Hold, menus: (await callsSince(xp, n0, "row_menu_spec")) + (await callsSince(xp, n0, "popup_row_menu")), done: await doneSince21(xp, n0) };
  checks.push(["touch TD1: on the desktop page a finger held 600 ms on a row's text opens no menu (no row_menu_spec, no popup_row_menu), the touch arena watches nothing, and its touchend is not prevented", td1.hold.probes[600].menu === false && td1.hold.probes[600].live === null && td1.menus === 0 && td1.hold.flags.touchend === false && td1.done.length === 0]);

  // TD2 — …held 600 ms on a glyph and then moved 60 px: no ghost, no touchmove prevented, nothing sent.
  n0 = await callCount(xp);
  const td2Hold = await fingerHold(xp, tailXp.x, tailXp.y, [
    { t: 600, do: "move", x: tailXp.x, y: tailXp.y - 20 },
    { t: 640, do: "move", x: tailXp.x, y: tailXp.y - 40 },
    { t: 680, do: "move", x: tailXp.x, y: tailXp.y - 60 },
    { t: 700, do: "probe", probe: { ghost: `!!document.querySelector(".drag-ghost")` } },
    { t: 750, do: "up" },
  ]);
  await xp.waitForTimeout(250);
  const td2 = { hold: td2Hold, done: await doneSince21(xp, n0), drilled: await drilledIn(xp) };
  checks.push(["touch TD2: on the desktop page a finger held 600 ms on a glyph and moved 60 px shows no ghost, prevents no touchmove, sends nothing", td2.hold.probes[700].ghost === false && td2.hold.flags.moves.length === 3 && td2.hold.flags.moves.every((m) => !m.prevented) && td2.done.length === 0 && !td2.drilled]);

  // TD3 — …and a 150 ms rightward swipe of 120 px from the outline's left + 8, drilled in, goes
  // nowhere.
  await xp.evaluate(async () => (await (window.__PF_APP_IMPORT ?? ((p) => import(p)))("/src/state/windowState.ts")).useWindowState.getState().drillIn("n1"));
  await xp.waitForTimeout(200);
  const scrollBox = await xp.locator(".outline-scroll").boundingBox();
  const td3Y = scrollBox.y + scrollBox.height / 2;
  const td3X = scrollBox.x + 8;
  const td3Before = await xp.evaluate(async () => (await (window.__PF_APP_IMPORT ?? ((p) => import(p)))("/src/state/windowState.ts")).useWindowState.getState().drill);
  await fingerHold(xp, td3X, td3Y, [
    ...[1, 2, 3, 4, 5, 6].map((i) => ({ t: i * 25, do: "move", x: td3X + i * 20, y: td3Y })),
    { t: 160, do: "up" },
  ]);
  await xp.waitForTimeout(200);
  const td3After = await xp.evaluate(async () => (await (window.__PF_APP_IMPORT ?? ((p) => import(p)))("/src/state/windowState.ts")).useWindowState.getState().drill);
  await xp.evaluate(async () => (await (window.__PF_APP_IMPORT ?? ((p) => import(p)))("/src/state/windowState.ts")).useWindowState.getState().goBack());
  await xp.waitForTimeout(200);
  checks.push(["touch TD3: on the desktop page a rightward finger swipe from the outline's leading edge, drilled in, changes nothing (drill n1 before and after)", td3Before === "n1" && td3After === "n1" && !(await drilledIn(xp))]);

  // TD4 — the desktop page gains no touch listener, no lostpointercapture, gesture or pointercancel
  // listener and no mouseover listener — on a row, an add-child row, the bottom add or the pane (or
  // inside them), and nowhere else on the page either: every listener of those kinds the page holds
  // (by target, type, phase and passive; a `once` one too, until it has run) is exactly the committed
  // set below, recorded by this same read on the tree Phase 11 started from (C1, 24b9186: no product
  // change since 5c3be81 — re-recorded there when review R18 added the gesture and pointercancel
  // types and the `once` listeners) and identical after load, the drag and the hold. That set is
  // React's root container's own, the window's three gesture listeners (App's trackpad pinch, long
  // before Phase 11) and, on the outline's
  // scroller (the touch arena's host on mobile), @tanstack/virtual-core's passive touchstart and
  // touchend — its iOS scroll deferral (`Virtualizer._willUpdate`, 3.17.4), there since long
  // before Phase 11 — which the read also checks BY IDENTITY: each scroller listener of those kinds
  // is virtual-core's (its source reads `_iosTouching`). Playwright's own injected hit-target
  // interceptor (window capture touchstart / touchend / touchcancel, its source reads
  // `_hitTargetInterceptor`) is the harness, not the page, and is left out by the same identity
  // read. Its window keeps exactly the mousedown / mouseup / click / pointerdown listeners it had
  // before Phase 11. All three read after load, after a mouse glyph drag, and after a 600 ms
  // finger hold.
  const TD4_WINDOW_BASELINE = { "click (capture)": 1, "mousedown (capture)": 2, "mouseup (capture)": 1, "pointerdown (capture)": 1 };
  const TD4_PAGE_BASELINE = {
    "div#root lostpointercapture": 1,
    "div#root lostpointercapture (capture)": 1,
    "div#root mouseover": 1,
    "div#root mouseover (capture)": 1,
    "div#root pointercancel": 1,
    "div#root pointercancel (capture)": 1,
    "div#root touchcancel": 1,
    "div#root touchcancel (capture)": 1,
    "div#root touchend": 1,
    "div#root touchend (capture)": 1,
    "div#root touchmove (capture) (passive)": 1,
    "div#root touchmove (passive)": 1,
    "div#root touchstart (capture) (passive)": 1,
    "div#root touchstart (passive)": 1,
    "div.outline-scroll touchend (passive)": 1,
    "div.outline-scroll touchstart (passive)": 1,
    "window gesturechange": 1,
    "window gestureend": 1,
    "window gesturestart": 1,
  };
  const td4Read = () =>
    D.evaluate(() => {
      const L = window.__PF_QA_LISTENERS();
      const BAD = new Set(["touchstart", "touchmove", "touchend", "touchcancel", "lostpointercapture", "mouseover", "gesturestart", "gesturechange", "gestureend", "pointercancel"]);
      const elementHits = L.filter((l) => l.target instanceof Element && BAD.has(l.type) && l.target.closest(".node-row, .bottom-add, .focus-pane")).map((l) => `${l.type}@${l.target.className}`);
      const where = (t) =>
        t === window ? "window" : t === document ? "document" : t instanceof Element ? `${t.localName}${t.id ? `#${t.id}` : ""}${t.classList[0] ? `.${t.classList[0]}` : ""}` : (t?.constructor?.name ?? "?");
      const page = {};
      const harness = (l) => String(l.fn).includes("_hitTargetInterceptor");
      for (const l of L) {
        if (!BAD.has(l.type) || harness(l)) continue;
        const k = `${where(l.target)} ${l.type}${l.capture ? " (capture)" : ""}${l.passive ? " (passive)" : ""}`;
        page[k] = (page[k] ?? 0) + 1;
      }
      const scrollerOwners = L.filter((l) => BAD.has(l.type) && l.target instanceof Element && l.target.matches(".outline-scroll")).map((l) => `${l.type}:${String(l.fn).includes("_iosTouching") ? "virtual-core" : "other"}`).sort();
      const win = {};
      for (const l of L) {
        if (l.target !== window || !["mousedown", "mouseup", "click", "pointerdown"].includes(l.type)) continue;
        const k = `${l.type}${l.capture ? " (capture)" : ""}`;
        win[k] = (win[k] ?? 0) + 1;
      }
      const sorted = (o) => Object.fromEntries(Object.entries(o).sort(([a], [c]) => (a < c ? -1 : 1)));
      return { elementHits, page: sorted(page), scrollerOwners, win: sorted(win) };
    });
  const td4Load = await td4Read();
  const dTail = await centre(D.locator(".node-row", { hasText: "Prompt drafts" }).first().locator(".glyph-slot").first());
  const dFirst = await D.locator(".node-row", { hasText: "Welcome to PromptFlow" }).first().boundingBox();
  await D.mouse.move(dTail.x, dTail.y);
  await D.mouse.down();
  await D.mouse.move(dTail.x, dFirst.y + 2, { steps: 6 });
  await D.waitForTimeout(60);
  await D.keyboard.press("Escape");
  await D.mouse.up();
  await D.waitForTimeout(120);
  const td4Drag = await td4Read();
  const dText = await textOf(D, "After the nested divider");
  await fingerHold(D, dText.x, dText.y, [{ t: 600, do: "up" }]);
  await D.waitForTimeout(150);
  const td4Hold = await td4Read();
  log.td4 = { td4Load, td4Drag, td4Hold };
  const td4Same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  checks.push(["touch TD4: the desktop page adds no touch, lostpointercapture, gesture, pointercancel or mouseover listener on a row, an add-child row, the bottom add or the pane (or inside them) — after load, a mouse drag, a finger hold", [td4Load, td4Drag, td4Hold].every((r) => r.elementHits.length === 0)]);
  checks.push(["touch TD4: …nor anywhere else on the page — its touch, lostpointercapture, gesture, pointercancel and mouseover listeners (target, phase, passive; a `once` one until it runs) are exactly the pre-Phase-11 set committed beside this check, and the outline's scroller holds only virtual-core's own touchstart and touchend (by identity), at all three moments", [td4Load, td4Drag, td4Hold].every((r) => td4Same(r.page, TD4_PAGE_BASELINE) && td4Same(r.scrollerOwners, ["touchend:virtual-core", "touchstart:virtual-core"]))]);
  checks.push(["touch TD4: …and its window's mousedown / mouseup / click / pointerdown listeners are exactly the pre-Phase-11 set (the baseline committed beside this check), at all three moments", [td4Load, td4Drag, td4Hold].every((r) => td4Same(r.win, TD4_WINDOW_BASELINE))]);

  // T13 (the desktop half) — static row text keeps its selectable text on the desktop page.
  const t13D = await D.evaluate(() => getComputedStyle(document.querySelector(".node-text-static")).webkitUserSelect);
  checks.push(["touch T13 (desktop): static row text is still webkitUserSelect text on the desktop page", t13D === "text"]);
  // T14 (the desktop half) — WebKit's default tap highlight is untouched on the desktop page.
  const t14D = await D.evaluate(() => getComputedStyle(document.querySelector(".bar-btn")).webkitTapHighlightColor);
  checks.push(["touch T14 (desktop): the desktop page keeps WebKit's default tap highlight, rgba(0, 0, 0, 0.4)", t14D === "rgba(0, 0, 0, 0.4)"]);

  // T42 (the desktop half) — every outline control is the same size on the touch page as on the
  // desktop page at the same font (the look unchanged), and none has a ::before on the desktop
  // page or on the folio before a finger.
  const boxesOf = (pg) =>
    pg.evaluate(() => {
      const one = (sel) => {
        const el = document.querySelector(`.outline-scroll ${sel}`);
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { w: +r.width.toFixed(2), h: +r.height.toFixed(2), before: getComputedStyle(el, "::before").content };
      };
      return { glyph: one(".glyph-slot"), bar: one(".prompt-line-bullet"), chevron: one(".chevron"), add: one(".row-action-add"), zoom: one('.row-action[aria-label="Zoom in"]'), menu: one('.row-action[aria-label="Node menu"]'), addChild: one(".add-child-btn") };
    });
  const t42 = { tp: await boxesOf(tp), D: await boxesOf(D), fp: (await unstamp(fp)) ? await boxesOf(fp) : null };
  const t42Same = Object.keys(t42.tp).every((k) => t42.tp[k] && t42.D[k] && Math.abs(t42.tp[k].w - t42.D[k].w) <= 0.5 && Math.abs(t42.tp[k].h - t42.D[k].h) <= 0.5);
  const noBefore = (set) => !!set && Object.values(set).every((c) => c && (c.before === "none" || c.before === "normal"));
  checks.push(["touch T42: every outline control (glyph, prompt bar, chevron, + / zoom / ⋯, add-child) is the same size on the touch page as on the desktop page at the same font", t42Same]);
  checks.push(["touch T42: …and none has a ::before on the desktop page, or on the folio before a finger", noBefore(t42.D) && noBefore(t42.fp)]);
  log.t42 = t42;

  // T43–T45 — the folio's TRACKPAD keeps the Mac's hit areas (Phase 11's cells are a finger's
  // only): checked on the folio in hover mode and on the desktop page, both with the mouse.
  const t43 = async (pg) => {
    const n = await callCount(pg);
    await pg.keyboard.press("Escape");
    const a = await pg.locator(".node-row", { hasText: "Welcome to PromptFlow" }).first().boundingBox();
    const c = await pg.locator(".node-row", { hasText: "Prompt drafts" }).first().boundingBox();
    const scroller = await pg.locator(".outline-scroll").boundingBox();
    await pg.mouse.move(scroller.x + 5, a.y + a.height / 2);
    await pg.mouse.down();
    await pg.mouse.move(scroller.x + 60, c.y + c.height / 2, { steps: 8 });
    await pg.waitForTimeout(60);
    await pg.mouse.up();
    await pg.waitForTimeout(120);
    const sel = await pg.evaluate(() => document.querySelectorAll(".node-row.selected").length);
    const done = (await doneSince21(pg, n)).filter((c) => c.cmd === "move_node_to" || c.cmd === "move_block_to");
    await pg.keyboard.press("Escape");
    await pg.waitForTimeout(60);
    return { sel, done: done.length };
  };
  const t44 = async (pg) => {
    const n = await callCount(pg);
    const g = await pg.evaluate(() => {
      const row = [...document.querySelectorAll(".node-row")].find((r) => r.textContent.includes("A checkbox child"));
      const slot = row.querySelector(".glyph-slot");
      const ink = [...slot.querySelectorAll("svg, circle, rect, path")].map((e) => e.getBoundingClientRect()).filter((r) => r.width > 0);
      const s = slot.getBoundingClientRect();
      const text = row.querySelector(".node-text-wrap, .node-text-static").getBoundingClientRect();
      return { inkRight: Math.max(...ink.map((r) => r.right)), slotRight: s.right, textLeft: text.left, y: s.top + s.height / 2 };
    });
    const x = Math.max(g.inkRight + 3, g.slotRight + 0.5);
    await pg.mouse.click(x, g.y);
    await pg.waitForTimeout(250);
    return { x, g, done: (await doneSince21(pg, n)).length, inGap: x > g.slotRight && x < g.textLeft };
  };
  const t45 = async (pg) => {
    const n = await callCount(pg);
    const tb = await textOf(pg, "After the nested divider");
    await pg.mouse.click(tb.x, tb.y);
    await pg.waitForTimeout(150);
    const m = await pg.evaluate(() => {
      const row = [...document.querySelectorAll(".node-row")].find((r) => r.textContent.includes("After the nested divider"));
      const r = row.querySelector('.row-action[aria-label="Node menu"]').getBoundingClientRect();
      return { x: r.right + 8, y: r.top + r.height / 2 };
    });
    await pg.mouse.move(m.x, m.y);
    await pg.waitForTimeout(150);
    await pg.mouse.click(m.x, m.y);
    await pg.waitForTimeout(200);
    const after = await pg.evaluate(() => {
      const ed = document.activeElement;
      const row = ed?.closest(".node-row");
      const sel = getSelection();
      let atEnd = false;
      if (ed?.isContentEditable && sel.rangeCount) {
        const pre = sel.getRangeAt(0).cloneRange();
        pre.selectNodeContents(ed);
        pre.setEnd(sel.getRangeAt(0).endContainer, sel.getRangeAt(0).endOffset);
        atEnd = pre.toString().length === ed.textContent.length;
      }
      return { row: row?.textContent.includes("After the nested divider") ?? false, atEnd, menu: !!document.querySelector("[data-row-actions-menu]") };
    });
    const menus = (await callsSince(pg, n, "row_menu_spec")) + (await callsSince(pg, n, "popup_row_menu"));
    await pg.keyboard.press("Escape");
    await pg.waitForTimeout(80);
    return { ...after, menus };
  };
  const t43Fp = { unstamped: await unstamp(fp), ...(await t43(fp)) };
  const t43Xp = await t43(xp);
  checks.push(["touch T43: a press-drag in a depth-0 row's leading margin (+5 px) sweeps three rows with the trackpad on the folio, as on the Mac — no move", t43Fp.unstamped && t43Fp.sel === 3 && t43Fp.done === 0 && t43Xp.sel === 3 && t43Xp.done === 0]);
  const t44Fp = { unstamped: await unstamp(fp), ...(await t44(fp)) };
  const t44Xp = await t44(xp);
  checks.push(["touch T44: a click in a checkbox glyph's glyph–text gap (3 px right of its ink) sends nothing, on the folio's trackpad as on the Mac", t44Fp.unstamped && t44Fp.inGap && t44Fp.done === 0 && t44Xp.inGap && t44Xp.done === 0]);
  const t45Fp = { unstamped: await unstamp(fp), ...(await t45(fp)) };
  const t45Xp = await t45(xp);
  checks.push(["touch T45: a click 8 px right of the focused row's ⋯ focuses that row at its end and opens no menu, on the folio's trackpad as on the Mac", t45Fp.unstamped && t45Fp.row && t45Fp.atEnd && !t45Fp.menu && t45Fp.menus === 0 && t45Xp.row && t45Xp.atEnd && t45Xp.menus === 0]);
  // ---- 11.0: the one live-press slot (C2) ------------------------------------------------------
  // L2 — Phase 10's L1 shape ACROSS gestures, on the desktop page: a mouse glyph drag whose
  // release is lost (a second `mouse.down()` while down gives no pointerdown), then that press on
  // a pane handle, dragged to a NAMED gap — the top — and released. Arming the handle aborts the
  // glyph's stale session (its ghost goes at once, it commits nothing): exactly one move_focus.
  // Before the slot the glyph's session survived the handle's arm and committed a move_node_to at
  // the release too.
  await fq.keyboard.press("Escape");
  await fq.mouse.move(1050, 700);
  await fq.waitForTimeout(200);
  n0 = await callCount(fq);
  const l2Glyph = await centre(glyphIn(fq, "Outline row A"));
  const l2Handle = await centre(fq.locator(".focus-row", { hasText: "Pinned three" }).locator(".focus-handle"));
  const l2Top = (await fq.locator(".focus-row", { hasText: "Pinned one" }).boundingBox()).y + 2;
  await fq.mouse.move(l2Glyph.x, l2Glyph.y);
  await fq.mouse.down();
  await fq.mouse.move(l2Glyph.x + 4, l2Glyph.y + 40, { steps: 6 });
  await fq.waitForTimeout(60);
  const l2Dragging = await ghosts(fq);
  await fq.mouse.move(l2Handle.x, l2Handle.y, { steps: 6 });
  await fq.mouse.down();
  await fq.waitForTimeout(80);
  const l2AtArm = await ghosts(fq);
  await fq.mouse.move(l2Handle.x, l2Top, { steps: 6 });
  await fq.waitForTimeout(60);
  await fq.mouse.up();
  await fq.waitForTimeout(250);
  const l2 = { dragging: l2Dragging, atArm: l2AtArm, ghostAfter: await ghosts(fq), done: await doneSince21(fq, n0) };
  checks.push(["touch L2: a mouse glyph drag whose release was lost, then that press on a pane handle — the glyph's session is aborted at the handle's arm (its ghost gone, no move_node_to), and exactly one move_focus names the top gap", l2.dragging === 1 && l2.atArm === 0 && l2.ghostAfter === 0 && l2.done.length === 1 && l2.done[0].cmd === "move_focus" && l2.done[0].args.node === "q3" && l2.done[0].args.after === null]);
  log.l2 = l2;

  // L3 — the same slot for every OTHER arm site a Playwright mouse can reach (review R2: L2 pinned only
  // the handle's arm; the slot dropped from armSweep, armSidebarResize and armTopResize passed every
  // suite). Each pair stages the lost release as L2 does (a second `mouse.down()` while down, so no
  // pointerdown: the new press arrives through the compat mousedown).
  //   (a) a glyph drag lost, then that press on another row's TEXT — the sweep's arm aborts the drag:
  //       its ghost gone at the arm, no move_node_to at the release;
  //   (b) a sweep lost (rows A–B selected), then that press on the sidebar's GRIP at row A's height,
  //       dragged right and down past row C — the grip's arm aborts the sweep: the selection never
  //       grows or moves (only drops), and the grip commits its width;
  //   (c) the same in the TOP strip (the pane toggled to the top dock): the strip's grip dragged down
  //       past its 60 % cap, so the pointer goes on into the outline's rows — the selection never
  //       moves, and the strip commits its height.
  // A stale sweep re-selects only when its head ROW changes, so each drag crosses rows after the arm.
  const sameSel = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
  // Section 16's own two reads, on fq (its `persisted` and `selectedIn` are not handed to this section).
  const persisted = () => fq.evaluate(() => JSON.parse(localStorage.getItem("pf.win.main") ?? "{}"));
  const selectedIn = (pg) =>
    pg.evaluate(() => [...document.querySelectorAll(".node-row.selected")].map((r) => (r.classList.contains("kind-line") ? "(divider)" : (r.querySelector(".node-text-wrap, .node-text-static")?.textContent.trim() ?? ""))));
  /** fq's window state (a desktop page with no app-module hook): the module instance the app loaded. */
  const fqWs = (body) =>
    fq.evaluate(async (body) => {
      const hit = performance.getEntriesByType("resource").map((e) => e.name).filter((n) => new URL(n).pathname === "/src/state/windowState.ts").pop();
      const m = await import(hit ?? "/src/state/windowState.ts");
      return new Function("s", body)(m.useWindowState.getState());
    }, body);
  const l3Clear = async () => {
    await fq.keyboard.press("Escape");
    await fq.mouse.move(1050, 700);
    await fq.waitForTimeout(200);
  };
  await l3Clear();
  n0 = await callCount(fq);
  const l3aGlyph = await centre(glyphIn(fq, "Outline row A"));
  const l3aText = await fq.locator(".node-row", { hasText: "Outline row C" }).locator(".node-text-wrap, .node-text-static").first().boundingBox();
  await fq.mouse.move(l3aGlyph.x, l3aGlyph.y);
  await fq.mouse.down();
  await fq.mouse.move(l3aGlyph.x + 2, l3aGlyph.y + 40, { steps: 6 });
  await fq.waitForTimeout(60);
  const l3aMid = await ghosts(fq);
  await fq.mouse.move(l3aText.x + 10, l3aText.y + l3aText.height / 2, { steps: 6 });
  await fq.mouse.down();
  await fq.waitForTimeout(80);
  const l3aAtArm = await ghosts(fq);
  await fq.mouse.up();
  await fq.waitForTimeout(250);
  const l3a = { mid: l3aMid, atArm: l3aAtArm, after: await ghosts(fq), done: (await doneSince21(fq, n0)).map((c) => c.cmd) };
  /** A sweep from row A's text to row B (lost), then a press on the grip (at row A's height in the
   * sidebar, at its centre in the strip) dragged by (dx, dy). */
  const l3Sweep = async (dx, dy) => {
    await l3Clear();
    const n = await callCount(fq);
    const a = await fq.locator(".node-row", { hasText: "Outline row A" }).locator(".node-text-wrap, .node-text-static").first().boundingBox();
    const bRow = await fq.locator(".node-row", { hasText: "Outline row B" }).boundingBox();
    const g = await centre(fq.locator(".focus-resize-handle"));
    if (await fq.evaluate(() => document.querySelector(".app-body").classList.contains("sidebar"))) g.y = a.y + a.height / 2;
    await fq.mouse.move(a.x + 8, a.y + a.height / 2);
    await fq.mouse.down();
    await fq.mouse.move(a.x + 30, bRow.y + bRow.height / 2, { steps: 8 });
    await fq.waitForTimeout(60);
    const mid = await selectedIn(fq);
    await fq.mouse.move(g.x, g.y, { steps: 6 });
    const beforeArm = await selectedIn(fq);
    await fq.mouse.down();
    await fq.waitForTimeout(60);
    const seen = [];
    for (let i = 1; i <= 8; i++) {
      await fq.mouse.move(g.x + (dx * i) / 8, g.y + (dy * i) / 8);
      await fq.waitForTimeout(16);
      seen.push(await selectedIn(fq));
    }
    await fq.mouse.up();
    await fq.waitForTimeout(350);
    return { mid, beforeArm, seen, after: await selectedIn(fq), saved: await persisted(), done: (await doneSince21(fq, n)).map((c) => c.cmd) };
  };
  const l3bW0 = (await persisted()).focusSidebarWidth;
  const l3b = { w0: l3bW0, ...(await l3Sweep(40, 160)) };
  await fqWs("s.toggleFocusPaneLayout()");
  await fq.waitForTimeout(500);
  const l3cTop = await fq.evaluate(() => !document.querySelector(".app-body").classList.contains("sidebar"));
  const l3c = { top: l3cTop, ...(await l3Sweep(0, 400)) };
  await fqWs(`s.setFocusTopHeight("auto"); s.toggleFocusPaneLayout(); s.setFocusSidebarWidth(${l3bW0})`);
  await l3Clear();
  await fq.waitForTimeout(300);
  log.l3 = { l3a, l3b, l3c };
  const l3Kept = (r) => sameSel(r.mid, ["Outline row A", "Outline row B"]) && [...r.seen, r.after].every((x) => x.length === 0 || sameSel(x, r.mid));
  checks.push(["touch L3: a mouse glyph drag whose release was lost, then that press on another row's text — the SWEEP's arm aborts the drag: its ghost gone at the arm, no move_node_to at the release (review R2)", l3a.mid === 1 && l3a.atArm === 0 && l3a.after === 0 && !l3a.done.includes("move_node_to")]);
  checks.push(["touch L3: …a sweep whose release was lost (rows A–B), then that press on the sidebar's GRIP at row A, dragged right and down past the last row — the GRIP's arm aborts the sweep: the selection never grows or moves, and the grip commits its +40 width", l3Kept(l3b) && l3b.saved.focusSidebarWidth === l3b.w0 + 40]);
  checks.push(["touch L3: …and the same press on the TOP strip's grip dragged down past its cap into the outline's rows — the selection never moves, and the strip commits a fixed height", l3c.top && l3Kept(l3c) && typeof l3c.saved.focusTopHeight === "number"]);

  // ---- 11.1: finger mode (C3) ---------------------------------------------------------------------
  // `<html data-finger>`: stamped synchronously at a finger's (or pen's) pointerdown, cleared only by
  // a real trackpad event in a frame, once no finger has been down for 400 ms (lib/platform.ts). What
  // keys on it may only hide, make inert, recolour to rest and size invisible cells; the focused
  // row's controls key on the STATIC stamp (design-p11 §4.2).
  const { compatPress, PANE_NODES } = gesture.helpers;
  const hasFinger = (pg) => pg.evaluate(() => "finger" in document.documentElement.dataset);
  /** Run `body` (a function body over `s`, the window state, and `arg`) in the page's own module. */
  const wsDo = (pg, body, arg = null) =>
    pg.evaluate(
      async ({ body, arg }) => {
        const m = await window.__PF_APP_IMPORT("/src/state/windowState.ts");
        return new Function("s", "arg", body)(m.useWindowState.getState(), arg);
      },
      { body, arg },
    );
  const unfocus = async (pg) => {
    await wsDo(pg, "s.clearFocus(); document.activeElement?.blur?.();");
    await pg.waitForTimeout(150);
  };
  /** The resolved colour of a custom property (a probe element's computed colour). */
  const colorVar = (pg, v) =>
    pg.evaluate((v) => {
      const el = document.createElement("span");
      el.style.color = `var(${v})`;
      document.body.appendChild(el);
      const c = getComputedStyle(el).color;
      el.remove();
      return c;
    }, v);
  const rowSel = (id) => `.node-row[data-node-id="${id}"]`;
  const centreOf = (pg, sel) =>
    pg.evaluate((sel) => {
      const el = document.querySelector(sel);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2, left: r.left, right: r.right, top: r.top, bottom: r.bottom };
    }, sel);
  /** The focused editor's row and whether its caret is at the end. */
  const caretState = (pg) =>
    pg.evaluate(() => {
      const ed = document.activeElement;
      const row = ed?.closest?.(".node-row");
      const sel = getSelection();
      let atEnd = false;
      if (ed?.isContentEditable && sel.rangeCount) {
        const pre = sel.getRangeAt(0).cloneRange();
        pre.selectNodeContents(ed);
        pre.setEnd(sel.getRangeAt(0).endContainer, sel.getRangeAt(0).endOffset);
        atEnd = pre.toString().length === ed.textContent.length;
      }
      return { id: row?.dataset.nodeId ?? null, atEnd };
    });
  const menuOpen = (pg) => pg.evaluate(() => !!document.querySelector("[data-row-actions-menu]"));

  // T1 — the stamp at load: the touch page (no hovering pointer) is in finger mode; the folio (a
  // trackpad) and the desktop page are not.
  const t1 = { tp: await hasFinger(tp), fp: await hasFinger(fp), D: await hasFinger(D) };
  checks.push(["touch T1: finger mode is seeded from (any-hover: none): the touch page has data-finger, the folio and the desktop page do not", t1.tp && !t1.fp && !t1.D]);

  // T2 — the stamp is synchronous at a touch or pen pointerdown, and only a real trackpad event
  // clears it: not within 400 ms of a finger, not iPadOS's phantom press, not at negative
  // coordinates, not when a finger pressed in the same task (the generation), not while a finger is
  // down; and a finger whose release was lost outside the arena's hosts stops counting after a
  // second (the sweep). Run on the folio, in hover mode first.
  const t2 = await fp.evaluate(async () => {
    const root = document.documentElement;
    const has = () => "finger" in root.dataset;
    const raf2 = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const wait = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));
    const pe = (target, type, id, pointerType, x = 50, y = 50) =>
      target.dispatchEvent(new PointerEvent(type, { pointerId: id, pointerType, isPrimary: true, button: type === "pointermove" ? -1 : 0, buttons: type === "pointerdown" ? 1 : 0, clientX: x, clientY: y, bubbles: true, cancelable: true, composed: true }));
    const mouseMove = (x = 60, y = 60, target = document.body) => pe(target, "pointermove", 1, "mouse", x, y);
    const clear = async () => {
      await wait(450);
      mouseMove();
      await raf2();
      return !has();
    };
    const out = {};
    out.start = await clear();
    // (a) a LATER capture listener of the same pointerdown already reads it.
    let seen = null;
    const later = (e) => {
      if (e.pointerId === 41) seen = has();
    };
    window.addEventListener("pointerdown", later, true);
    pe(document.body, "pointerdown", 41, "touch");
    window.removeEventListener("pointerdown", later, true);
    out.sync = seen;
    pe(document.body, "pointerup", 41, "touch");
    // (c) the quiet window: 100 ms after the finger's pointerup a mouse move leaves it, 450 ms after clears it.
    await wait(100);
    mouseMove();
    await raf2();
    out.quiet100 = has();
    await wait(350);
    mouseMove();
    await raf2();
    out.cleared450 = !has();
    // (b) a pen stamps too.
    pe(document.body, "pointerdown", 42, "pen");
    out.pen = has();
    pe(document.body, "pointerup", 42, "pen");
    out.penCleared = await clear();
    // (d) iPadOS's phantom press (a mouse pointerdown on <html> at (−1, −1)) leaves it.
    pe(document.body, "pointerdown", 43, "touch");
    pe(document.body, "pointerup", 43, "touch");
    await wait(450);
    pe(root, "pointerdown", 1, "mouse", -1, -1);
    await raf2();
    out.phantom = has();
    // (e) a mouse pointermove at (−1, −1) on <body> leaves it.
    mouseMove(-1, -1);
    await raf2();
    out.negative = has();
    // (f) a valid mouse move followed in the same task by a touch pointerdown leaves it.
    mouseMove();
    pe(document.body, "pointerdown", 44, "touch");
    await raf2();
    out.generation = has();
    pe(document.body, "pointerup", 44, "touch");
    out.genCleared = await clear();
    // (g) a mouse event while a finger is down leaves it.
    pe(document.body, "pointerdown", 45, "touch");
    await wait(450);
    mouseMove();
    await raf2();
    out.fingerDown = has();
    pe(document.body, "pointerup", 45, "touch");
    out.downCleared = await clear();
    // (ii) a lost release outside the arena's hosts: a touch pointerdown + touchstart at a <div>
    // appended to <body>, the div removed, its pointerup lost with it, no touchend.
    const div = document.createElement("div");
    div.style.cssText = "position:fixed;left:0;top:0;width:40px;height:40px";
    document.body.appendChild(div);
    const t0 = performance.now();
    pe(div, "pointerdown", 46, "touch", 10, 10);
    const t = document.createTouch(window, div, 46, 10, 10, 10, 10);
    div.dispatchEvent(new TouchEvent("touchstart", { bubbles: true, cancelable: true, composed: true, touches: document.createTouchList(t), targetTouches: document.createTouchList(t), changedTouches: document.createTouchList(t) }));
    div.remove();
    pe(div, "pointerup", 46, "touch", 10, 10);
    await wait(450 - (performance.now() - t0));
    mouseMove();
    await raf2();
    out.lost450 = has();
    await wait(1100 - (performance.now() - t0));
    mouseMove();
    await raf2();
    out.lost1100 = !has();
    return out;
  });
  log.t2 = t2;
  checks.push(["touch T2: a touch pointerdown stamps data-finger synchronously (a later capture listener of the same event reads it), and so does a pen's", t2.start && t2.sync === true && t2.pen]);
  checks.push(["touch T2: …a mouse pointermove 100 ms after the finger's pointerup leaves it (the quiet window), one 450 ms after clears it within two frames", t2.quiet100 && t2.cleared450 && t2.penCleared]);
  checks.push(["touch T2: …iPadOS's phantom press leaves it, and so does a mouse move at (−1, −1)", t2.phantom && t2.negative]);
  checks.push(["touch T2: …a mouse move followed in the same task by a touch pointerdown leaves it (the generation), and so does a mouse move while a finger is down", t2.generation && t2.genCleared && t2.fingerDown && t2.downCleared]);
  checks.push(["touch T2: …a finger whose release was lost outside the arena's hosts still blocks the clear 450 ms after its press, and no longer at 1100 ms (the sweep)", t2.lost450 && t2.lost1100]);

  // T3 — a finger's sticky :hover reveals nothing: tap row A's text, then focus row B through the
  // app — A keeps its :hover and its actions stay hidden and inert; B's show.
  await tp.keyboard.press("Escape");
  const t3Text = await textOf(tp, "Tail node");
  await tap(tp, t3Text.x, t3Text.y);
  await tp.waitForTimeout(200);
  const t3Tapped = await caretState(tp);
  await wsDo(tp, "s.focusNode(arg)", "n1d");
  await tp.waitForTimeout(250);
  const t3 = await tp.evaluate(() => {
    const a = document.querySelector('.node-row[data-node-id="n4"]');
    const b = document.querySelector('.node-row[data-node-id="n1d"]');
    const acts = (r) => getComputedStyle(r.querySelector(".row-actions"));
    return { hover: a.matches(":hover"), aOpacity: Number(acts(a).opacity), aEvents: acts(a).pointerEvents, bOpacity: Number(acts(b).opacity), bFocused: b.classList.contains("pf-focused"), finger: "finger" in document.documentElement.dataset };
  });
  log.t3 = { t3Tapped, t3 };
  checks.push(["touch T3: a tapped row keeps its sticky :hover, and in finger mode its actions stay at opacity 0 and inert once another row is focused; that row's show (opacity 1)", t3Tapped.id === "n4" && t3.finger && t3.hover && t3.aOpacity === 0 && t3.aEvents === "none" && t3.bOpacity === 1 && t3.bFocused]);

  // T4 — the focused row shows its +, zoom and ⋯ (opacity 1, live, on the hover reveal's 0.12 s
  // clock), every other row's stay hidden, and the row carries pf-focused; its note focused, the
  // same; and on the folio (no finger yet) at rest too — the STATIC stamp.
  const t4Read = (pg, id) =>
    pg.evaluate((id) => {
      const r = document.querySelector(`.node-row[data-node-id="${id}"]`);
      const cs = getComputedStyle(r.querySelector(".row-actions"));
      const others = [...document.querySelectorAll(".node-row[data-node-id]")].filter((x) => x !== r && x.querySelector(".row-actions") && !x.matches(":hover"));
      return { opacity: Number(cs.opacity), events: cs.pointerEvents, dur: cs.transitionDuration, pf: r.classList.contains("pf-focused"), othersOpacity: [...new Set(others.map((x) => Number(getComputedStyle(x.querySelector(".row-actions")).opacity)))], pfCount: document.querySelectorAll(".pf-focused").length, finger: "finger" in document.documentElement.dataset };
    }, id);
  await wsDo(tp, "s.focusNode(arg)", "n1a");
  await tp.waitForTimeout(250);
  const t4Tp = await t4Read(tp, "n1a");
  await wsDo(tp, 's.focusNode(arg, "note")', "n1a");
  await tp.waitForTimeout(250);
  const t4TpNote = await t4Read(tp, "n1a");
  await unfocus(tp);
  const t4FpUnstamped = await unstamp(fp);
  await wsDo(fp, "s.focusNode(arg)", "n1a");
  await fp.waitForTimeout(250);
  const t4Fp = await t4Read(fp, "n1a");
  await unfocus(fp);
  log.t4 = { t4Tp, t4TpNote, t4Fp };
  const t4Ok = (r) => r.opacity === 1 && r.events === "auto" && r.dur === "0.12s" && r.pf && r.pfCount === 1 && r.othersOpacity.length === 1 && r.othersOpacity[0] === 0;
  checks.push(["touch T4: the focused row's actions show — opacity 1, live, on the 0.12 s clock — with pf-focused, every other row's at 0; its note focused, the same", t4Ok(t4Tp) && t4Ok(t4TpNote)]);
  checks.push(["touch T4: …and on the folio, before any finger, the focused row's actions show at rest too (the static stamp)", t4FpUnstamped && !t4Fp.finger && t4Ok(t4Fp)]);

  // T5 — a finger's tap on a divider leaves its actions' clip shut: the rule does not shift.
  const t5Read = () =>
    tp.evaluate(() => {
      const row = document.querySelector('.node-row[data-node-id="n1c"]');
      return { cols: getComputedStyle(row.querySelector(".line-actions")).gridTemplateColumns, ruleLeft: row.querySelector(".node-divider").getBoundingClientRect().left };
    });
  const t5Before = await t5Read();
  const t5Hr = await centreOf(tp, `${rowSel("n1c")} .node-divider`);
  await tap(tp, t5Hr.x, t5Hr.y);
  await tp.waitForTimeout(450);
  const t5After = await t5Read();
  const t5Hover = await tp.evaluate(() => document.querySelector('.node-row[data-node-id="n1c"] .line-content').matches(":hover"));
  log.t5 = { t5Before, t5After, t5Hover };
  checks.push(["touch T5: a tapped divider keeps its actions' clip shut (grid-template-columns 0px) and its rule where it was (± 0.5)", t5Hover && t5Before.cols === "0px" && t5After.cols === "0px" && Math.abs(t5After.ruleLeft - t5Before.ruleLeft) <= 0.5]);

  // T7 — the rest colours under a finger's sticky :hover: chevrons (always shown) stay faint;
  // a TopBar button stays dim, an active one keeps its accent, the sync indicator keeps red for
  // trouble and dim otherwise; the add-child + stays at its rest look; on a touch page with the
  // focus pane open, the grip shows no gradient and a stage segment keeps its rest colour, the lit
  // one its own.
  await unfocus(tp);
  const faint = await colorVar(tp, "--text-faint");
  const dim = await colorVar(tp, "--text-dim");
  const accent = await colorVar(tp, "--accent");
  const textC = await colorVar(tp, "--text");
  const chevrons = () =>
    tp.evaluate(() => [...document.querySelectorAll(".outline-scroll .chevron")].map((c) => ({ o: Number(getComputedStyle(c).opacity), c: getComputedStyle(c).color, row: c.closest(".node-row").dataset.nodeId })));
  const t7Rest = await chevrons();
  const t7N1 = await textOf(tp, "Welcome to PromptFlow");
  await tap(tp, t7N1.x, t7N1.y);
  await tp.waitForTimeout(250);
  const t7AfterTap = await chevrons();
  await unfocus(tp);
  const colorOf = (pg, sel) => pg.evaluate((sel) => { const el = document.querySelector(sel); return el ? { c: getComputedStyle(el).color, o: Number(getComputedStyle(el).opacity), hover: el.matches(":hover") } : null; }, sel);
  const tapOn = async (pg, sel, wait = 250) => {
    const c = await centreOf(pg, sel);
    await tap(pg, c.x, c.y);
    await pg.waitForTimeout(wait);
  };
  // Hide completed: one tap makes it active (its accent under the sticky :hover), the next one
  // makes it plain again (--text-dim under the same :hover).
  const hideBtn = '.topbar-right .bar-btn[title$="completed"]';
  await tapOn(tp, hideBtn);
  const t7Active = await colorOf(tp, hideBtn);
  await tapOn(tp, hideBtn);
  const t7Home = await colorOf(tp, hideBtn);
  await tapOn(tp, ".topbar .sync-indicator", 300);
  await tp.keyboard.press("Escape");
  await tp.waitForTimeout(300);
  const syncAs = async (status, phase = null) => {
    await tp.evaluate(
      async ({ status, phase }) => {
        if (phase) (await window.__PF_APP_IMPORT("/src/state/sync.ts")).useSync.setState({ phase });
        window.__PF_QA_EVENT("sync://status", { configured: false, syncing: false, lastSyncedAt: null, error: null, failures: 0, pending: 0, blockedDeletes: null, notice: null, attention: null, conflicts: 0, conflictsRev: 0, ...status });
      },
      { status, phase },
    );
    await tp.waitForTimeout(150);
    return tp.evaluate(() => { const el = document.querySelector(".topbar .sync-indicator"); return el ? { cls: el.className, c: getComputedStyle(el).color, hover: el.matches(":hover") } : null; });
  };
  const t7Trouble = await syncAs({ configured: true, failures: 2, error: "qa" });
  const t7Ok = await syncAs({ configured: true });
  const t7Off = await syncAs({ configured: false });
  const t7Unpaired = await syncAs({ configured: false }, "unconfigured");
  await syncAs({ configured: false }, "joined");
  await tapOn(tp, ".vrow .add-child-row .add-child-btn");
  const t7Add = await colorOf(tp, ".vrow .add-child-row .add-child-btn:hover");
  const t7AddCalls = await tp.evaluate(() => window.__PF_QA_CALLS.filter((c) => /^add_|append/.test(c.cmd)).length);
  await unfocus(tp);
  // The pane's half, on a touch page with the focus pane open in the sidebar and its stage bars shown.
  const tq = await shellPage(
    { rev: 1, nodes: PANE_NODES, canUndo: false, canRedo: false },
    { hasTouch: true, init: `(${TOUCH_INIT.toString()})(); localStorage.setItem("pf.win.main", ${JSON.stringify(JSON.stringify(WIN({ fontSize: 14, focusPaneExpanded: true, focusPaneLayout: "sidebar" })))});` },
  );
  await tq.waitForSelector(".focus-pane .focus-row", { timeout: 5000 });
  const tqStages = await tq.evaluate(() => [...document.querySelectorAll(".focus-row")][0]?.querySelectorAll(".focus-stage").length ?? 0);
  const stageOf = (i) => `.focus-row:first-of-type .focus-stage:nth-of-type(${i})`;
  const tqStage = await tq.evaluate(() => {
    const row = document.querySelector(".focus-row");
    const all = [...row.querySelectorAll(".focus-stage")];
    const lit = all.findIndex((s) => s.classList.contains("current"));
    const other = all.findIndex((s) => !s.classList.contains("current"));
    const box = (el) => { const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height }; };
    return { lit, other, litBox: lit >= 0 ? box(all[lit]) : null, otherBox: other >= 0 ? box(all[other]) : null };
  });
  let t7Stage = null;
  let t7Lit = null;
  if (tqStage.otherBox && tqStage.otherBox.w > 0 && tqStage.otherBox.h > 0) {
    await tap(tq, tqStage.otherBox.x, tqStage.otherBox.y);
    await tq.waitForTimeout(300);
    t7Stage = await tq.evaluate((i) => { const s = [...document.querySelector(".focus-row").querySelectorAll(".focus-stage")][i]; return { c: getComputedStyle(s).color, hover: s.matches(":hover"), current: s.classList.contains("current") }; }, tqStage.other);
  }
  if (tqStage.litBox && tqStage.litBox.w > 0 && tqStage.litBox.h > 0) {
    await tap(tq, tqStage.litBox.x, tqStage.litBox.y);
    await tq.waitForTimeout(300);
    t7Lit = await tq.evaluate((i) => { const s = [...document.querySelector(".focus-row").querySelectorAll(".focus-stage")][i]; return { c: getComputedStyle(s).color, hover: s.matches(":hover"), current: s.classList.contains("current") }; }, tqStage.lit);
  }
  const gripBox = await centreOf(tq, ".focus-resize-handle");
  await tap(tq, gripBox.x, gripBox.y);
  await tq.waitForTimeout(300);
  const t7Grip = await tq.evaluate(() => { const g = document.querySelector(".focus-resize-handle"); return { bg: getComputedStyle(g).backgroundImage, hover: g.matches(":hover"), finger: "finger" in document.documentElement.dataset }; });
  const restStage = "rgba(255, 255, 255, 0.45)";
  log.t7 = { faint, dim, accent, t7Rest, t7AfterTap, t7Home, t7Active, t7Trouble, t7Ok, t7Off, t7Unpaired, t7Add, t7AddCalls, tqStages, tqStage, t7Stage, t7Lit, t7Grip };
  checks.push(["touch T7: every chevron shows at rest (opacity 1, --text-faint), and still after a tap on its row", t7Rest.length >= 3 && t7Rest.every((c) => c.o === 1 && c.c === faint) && t7AfterTap.length === t7Rest.length && t7AfterTap.every((c) => c.o === 1 && c.c === faint)]);
  checks.push(["touch T7: …under a finger's sticky :hover a TopBar button stays --text-dim and an active one keeps its accent (Hide completed, tapped on and off)", t7Home?.hover && t7Home.c === dim && t7Active?.hover && t7Active.c === accent]);
  checks.push(["touch T7: …the sync indicator stays #ff8f8f for trouble and --text-dim for ok, off and unpaired", t7Trouble?.hover && /sync-indicator-trouble/.test(t7Trouble.cls) && t7Trouble.c === "rgb(255, 143, 143)" && /sync-indicator-ok/.test(t7Ok?.cls) && t7Ok.c === dim && /sync-indicator-off/.test(t7Off?.cls) && t7Off.c === dim && /sync-indicator-unpaired/.test(t7Unpaired?.cls) && t7Unpaired.c === dim]);
  checks.push(["touch T7: …the add-child + stays at its rest look (opacity 0.6, --text-faint)", !!t7Add && t7Add.o === 0.6 && t7Add.c === faint]);
  checks.push(["touch T7: …on the focus pane the grip shows no hover gradient, a stage segment keeps its rest colour and the lit one its own (--text)", t7Grip.hover && t7Grip.finger && t7Grip.bg === "none" && !!t7Stage && t7Stage.hover && !t7Stage.current && t7Stage.c === restStage && !!t7Lit && t7Lit.hover && t7Lit.current && t7Lit.c === textC]);
  await tq.close();

  // T8 — an unfocused inline row's invisible + and ⋯ are inert in finger mode, and their slots
  // focus the row at its end (`.tap-trailing`'s forwarder, three slots wide, ending at the
  // chevron's right edge); the chevron keeps its own pixels. (T8 cannot show M11.4 — the forwarder
  // is later in tree order and wins these points with or without the inert rule, probe R2; T8b can.)
  await unfocus(tp);
  const t8Geo = await tp.evaluate(() => {
    const r = document.querySelector('.node-row[data-node-id="n1"]');
    const box = (el) => { const b = el.getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2, left: b.left, right: b.right }; };
    const tt = r.querySelector(".firstline > .tap-trailing");
    const cs = getComputedStyle(tt, "::before");
    const ttR = tt.getBoundingClientRect();
    return { add: box(r.querySelector(".row-action-add")), menu: box(r.querySelector('.row-action[aria-label="Node menu"]')), chevron: box(r.querySelector(".chevron")), fwdLeft: ttR.left - parseFloat(cs.width), fwdContent: cs.content };
  });
  const t8At = async (pt) => {
    await unfocus(tp);
    const n = await callCount(tp);
    const hit = await probe(tp, pt.x, pt.y);
    await compatPress(tp, pt.x, pt.y, [], true);
    await tp.waitForTimeout(200);
    const after = { hit, caret: await caretState(tp), menu: await menuOpen(tp), menus: await callsSince(tp, n, "row_menu_spec"), adds: (await doneSince21(tp, n)).filter((c) => /^add_|append/.test(c.cmd)).length, collapsed: await wsDo(tp, "return [...s.collapsed]") };
    await tp.keyboard.press("Escape");
    return after;
  };
  const t8Add = await t8At(t8Geo.add);
  const t8Menu = await t8At(t8Geo.menu);
  await unfocus(tp);
  const t8ChevN = await callCount(tp);
  const t8ChevHit = await probe(tp, t8Geo.chevron.x, t8Geo.chevron.y);
  await compatPress(tp, t8Geo.chevron.x, t8Geo.chevron.y, [], true);
  await tp.waitForTimeout(450);
  const t8Chev = { hit: t8ChevHit, collapsed: await wsDo(tp, "return [...s.collapsed]"), done: await doneSince21(tp, t8ChevN) };
  if (t8Chev.collapsed.includes("n1")) {
    const c = await centreOf(tp, `${rowSel("n1")} .chevron`);
    await compatPress(tp, c.x, c.y, [], true);
    await tp.waitForTimeout(450);
  }
  log.t8 = { t8Geo, t8Add, t8Menu, t8Chev };
  const t8Fwd = (r) => r.hit?.cls === "tap-trailing" && r.caret.id === "n1" && r.caret.atEnd && !r.menu && r.menus === 0 && r.adds === 0;
  checks.push(["touch T8: a finger's tap on an unfocused row's invisible ⋯ or + (a row with a chevron) lands on .tap-trailing and focuses that row at its end — no menu, no add", t8Fwd(t8Add) && t8Fwd(t8Menu)]);
  checks.push(["touch T8: …the forwarder's left edge is the chevron's right edge (± 0.5), and a tap on the chevron collapses the row (its own pixels)", t8Geo.fwdContent !== "none" && Math.abs(t8Geo.fwdLeft - t8Geo.chevron.right) <= 0.5 && t8Chev.hit?.cls?.includes("chevron") && t8Chev.collapsed.includes("n1")]);

  // T8b — a prompt's invisible zoom, ⋯ and + (its actions column sits outside the panel) are inert,
  // and the panel's ::after takes them: a tap focuses the prompt at its end — M11.4's detector (the
  // unfocused .row-actions, at opacity 0, is a stacking context LATER in tree order than the
  // ::after, so without the inert rule its buttons take these points: probe R2). The ::after's right
  // edge is the cluster's; the chevron (positioned in finger mode) keeps its own pixels.
  await unfocus(tp);
  const t8bGeo = await tp.evaluate(() => {
    const r = document.querySelector('.node-row[data-node-id="n3b"]');
    const box = (el) => { const b = el.getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2, left: b.left, right: b.right }; };
    const panel = r.querySelector(".prompt-panel");
    const cs = getComputedStyle(panel, "::after");
    const pr = panel.getBoundingClientRect();
    return { zoom: box(r.querySelector('.row-action[aria-label="Zoom in"]')), menu: box(r.querySelector('.row-action[aria-label="Node menu"]')), add: box(r.querySelector(".row-action-add")), chevron: box(r.querySelector(".chevron")), clusterRight: r.querySelector(".trailing-cluster").getBoundingClientRect().right, afterRight: pr.right + parseFloat(cs.width), afterContent: cs.content };
  });
  const t8bAt = async (pt) => {
    await unfocus(tp);
    const n = await callCount(tp);
    const drill0 = await wsDo(tp, "return s.drill");
    const hit = await probe(tp, pt.x, pt.y);
    await compatPress(tp, pt.x, pt.y, [], true);
    await tp.waitForTimeout(200);
    const out = { hit, caret: await caretState(tp), menu: await menuOpen(tp), menus: await callsSince(tp, n, "row_menu_spec"), adds: (await doneSince21(tp, n)).filter((c) => /^add_|append/.test(c.cmd)).length, drilled: (await wsDo(tp, "return s.drill")) !== drill0 };
    await tp.keyboard.press("Escape");
    if (out.drilled) await wsDo(tp, "s.goBack()");
    return out;
  };
  const t8bZoom = await t8bAt(t8bGeo.zoom);
  const t8bMenu = await t8bAt(t8bGeo.menu);
  const t8bAdd = await t8bAt(t8bGeo.add);
  await unfocus(tp);
  const t8bChevHit = await probe(tp, t8bGeo.chevron.x, t8bGeo.chevron.y);
  log.t8b = { t8bGeo, t8bZoom, t8bMenu, t8bAdd, t8bChevHit };
  const t8bFwd = (r) => r.hit?.cls?.startsWith("prompt-panel") && r.caret.id === "n3b" && r.caret.atEnd && !r.menu && r.menus === 0 && r.adds === 0 && !r.drilled;
  checks.push(["touch T8b: a finger's tap on an unfocused prompt's invisible zoom, ⋯ or + lands on its panel and focuses the prompt at its end — no menu, no zoom, no add (the inert rule)", t8bFwd(t8bZoom) && t8bFwd(t8bMenu) && t8bFwd(t8bAdd)]);
  checks.push(["touch T8b: …the panel's ::after ends at the cluster's right edge (± 0.5), and the prompt's chevron keeps its own pixels", t8bGeo.afterContent !== "none" && Math.abs(t8bGeo.afterRight - t8bGeo.clusterRight) <= 0.5 && !!t8bChevHit?.cls?.includes("chevron") && t8bChevHit.node === "n3b"]);

  // T8c — the kind morph's fill (`.prompt-panel.kind-enter::before`) is untouched in finger mode: a
  // morph staged on an UNFOCUSED bullet row through the store's delta (the morph follows the kind
  // value, so a peer's change plays it) reads the same ::before on the touch page as on the desktop.
  const t8cRun = async (pg, id) => {
    await unfocus(pg);
    const rec = await pg.evaluate(async (id) => (await window.__PF_APP_IMPORT("/src/state/mirror.ts")).mirror.get(id), id);
    await pg.evaluate((n) => window.__PF_QA_DELTA([{ type: "upsert", node: n }]), { ...rec, kind: "promptDraft" });
    await pg.waitForTimeout(30);
    const r = await pg.evaluate((id) => {
      const row = document.querySelector(`.node-row[data-node-id="${id}"]`);
      const panel = row?.querySelector(".prompt-panel");
      if (!panel) return null;
      const cs = getComputedStyle(panel, "::before");
      return { pf: row.classList.contains("pf-focused"), enter: panel.classList.contains("kind-enter"), top: cs.top, right: cs.right, bottom: cs.bottom, left: cs.left, z: cs.zIndex, bg: cs.backgroundColor, content: cs.content };
    }, id);
    await pg.waitForTimeout(500);
    await pg.evaluate((n) => window.__PF_QA_DELTA([{ type: "upsert", node: n }]), rec);
    await pg.waitForTimeout(500);
    return r;
  };
  const t8cTp = await t8cRun(tp, "n1a");
  const t8cD = await t8cRun(D, "n1a");
  log.t8c = { t8cTp, t8cD };
  const t8cShape = (r) => !!r && !r.pf && r.enter && r.top === "-1px" && r.right === "-1px" && r.bottom === "-1px" && r.left === "-1px" && r.z === "auto";
  checks.push(["touch T8c: a kind morph staged on an unfocused row keeps its fill on the panel's ::before in finger mode — inset −1px, no z-index, the same background as on the desktop page", t8cShape(t8cTp) && t8cShape(t8cD) && t8cTp.bg === t8cD.bg && t8cTp.content === t8cD.content]);

  // T13 (the touch half) — static row text is unselectable on mobile (prefixed), the live editor
  // stays editable, and a finger's tap at the left edge + 1 px of character k still puts the caret
  // at k (k = 0 and ⌊len/2⌋, Phase 3's aim rule).
  await unfocus(tp);
  const t13Sel = await tp.evaluate(() => ({ text: getComputedStyle(document.querySelector(".node-text-static")).webkitUserSelect, live: document.querySelector(".node-text-static").isContentEditable }));
  const t13Aim = (k) =>
    tp.evaluate((k) => {
      const stat = document.querySelector('.node-row[data-node-id="n1d"] .node-text-static');
      const w = document.createTreeWalker(stat, NodeFilter.SHOW_TEXT);
      let left = k;
      while (w.nextNode()) {
        const t = w.currentNode;
        if (left < t.data.length) {
          const r = document.createRange();
          r.setStart(t, left);
          r.setEnd(t, left + 1);
          const b = r.getClientRects()[0] ?? r.getBoundingClientRect();
          return { x: b.left + 1, y: b.top + b.height / 2, len: stat.textContent.length };
        }
        left -= t.data.length;
      }
      return null;
    }, k);
  const t13Caret = async (k) => {
    await unfocus(tp);
    const pt = await t13Aim(k);
    await compatPress(tp, pt.x, pt.y, [], true);
    await tp.waitForTimeout(200);
    return tp.evaluate(async () => {
      const { selectionOffsets } = await window.__PF_APP_IMPORT("/src/lib/caret.ts");
      const ed = document.activeElement;
      if (!ed?.isContentEditable || !ed.closest('.node-row[data-node-id="n1d"]')) return { editable: false, start: null };
      const s = selectionOffsets(ed);
      return { editable: true, start: s.start, end: s.end };
    });
  };
  const t13Half = Math.floor("After the nested divider".length / 2);
  const t13K0 = await t13Caret(0);
  const t13KHalf = await t13Caret(t13Half);
  await unfocus(tp);
  log.t13 = { t13Sel, t13K0, t13KHalf };
  checks.push(["touch T13: static row text is webkitUserSelect none on the touch page", t13Sel.text === "none" && !t13Sel.live]);
  checks.push(["touch T13: …and a finger's tap at the left edge + 1 px of character k still puts the live editor's caret at k (k = 0 and ⌊len/2⌋)", t13K0.editable && t13K0.start === 0 && t13K0.end === 0 && t13KHalf.editable && t13KHalf.start === t13Half && t13KHalf.end === t13Half]);
  // T14 (the touch half) — no grey tap flash on mobile.
  const t14Tp = await tp.evaluate(() => getComputedStyle(document.querySelector(".bar-btn")).webkitTapHighlightColor);
  checks.push(["touch T14: the touch page has no tap highlight (rgba(0, 0, 0, 0))", t14Tp === "rgba(0, 0, 0, 0)"]);

  // T15 — the stamp only hides: on the folio with row A focused and the trackpad over row B, a
  // finger's pointerdown on row C stamps finger mode — and no button, editable, textarea or input
  // goes from hidden to visible (iOS's content-change observer would take that for a hover).
  const t15Unstamped = await unstamp(fp);
  await wsDo(fp, "s.focusNode(arg)", "n1a");
  await fp.waitForTimeout(250);
  const t15B = await textOf(fp, "Tail node");
  await fp.mouse.move(t15B.x, t15B.y);
  await fp.waitForTimeout(250);
  const t15 = await fp.evaluate(async () => {
    const els = () => [...document.querySelectorAll("button, [contenteditable], textarea, input")];
    const hidden = (el) => {
      for (let e = el, i = 0; e && i <= 4; e = e.parentElement, i++) {
        const cs = getComputedStyle(e);
        if (cs.display === "none" || cs.visibility === "hidden" || Number(cs.opacity) === 0) return true;
      }
      const r = el.getBoundingClientRect();
      return r.width === 0 || r.height === 0;
    };
    const list = els();
    const before = list.map(hidden);
    const c = document.querySelector('.node-row[data-node-id="n1d"] .node-text-static');
    const r = c.getBoundingClientRect();
    for (const type of ["pointerdown", "pointerup"])
      c.dispatchEvent(new PointerEvent(type, { pointerId: 61, pointerType: "touch", isPrimary: true, button: 0, buttons: type === "pointerdown" ? 1 : 0, clientX: r.left + 6, clientY: r.top + r.height / 2, bubbles: true, cancelable: true, composed: true }));
    const finger = "finger" in document.documentElement.dataset;
    const read = () => list.map((el, i) => (before[i] && el.isConnected && !hidden(el) ? (el.getAttribute("aria-label") ?? el.className ?? el.tagName) : null)).filter(Boolean);
    await new Promise((res) => setTimeout(res, 50));
    const at50 = read();
    await new Promise((res) => setTimeout(res, 200));
    const at250 = read();
    return { count: list.length, hiddenBefore: before.filter(Boolean).length, finger, at50, at250, bOpacityBefore: null };
  });
  await unfocus(fp);
  log.t15 = { t15Unstamped, t15 };
  checks.push(["touch T15: on the folio a finger's pointerdown stamps finger mode with the focused row's controls shown and the trackpad hovering another row — and nothing goes from hidden to visible (at 50 and 250 ms)", t15Unstamped && t15.finger && t15.count > 10 && t15.hiddenBefore > 0 && t15.at50.length === 0 && t15.at250.length === 0]);

  // ---- 11.1: the long-press row menu (C4) -----------------------------------------------------------
  // A finger held 500 ms on a row (anywhere but its glyph or the live editor) opens the row's menu at
  // the press point (the arena's `menu` recognizer, state/touchOutline.ts), in the claim's frame and
  // only while the press is still live then; the lift is swallowed (the touchend prevention, and the
  // compat belt installed before React mounts). The arena's trace is read through `onTouchTrace`.
  const traceHook = (pg) =>
    pg.evaluate(async () => {
      if (window.__PF_QA_TT) return;
      window.__PF_QA_TT = [];
      (await window.__PF_APP_IMPORT("/src/lib/touchPress.ts")).onTouchTrace((r) => window.__PF_QA_TT.push(r));
    });
  await traceHook(tp);
  await traceHook(fp);
  const MENU = `(() => { const m = document.querySelector("[data-row-actions-menu]"); return !!m && m.getAttribute("aria-hidden") !== "true"; })()`;
  const menuRead = (pg) =>
    pg.evaluate(() => {
      const m = document.querySelector("[data-row-actions-menu]");
      if (!m || m.getAttribute("aria-hidden") === "true") return { open: false, items: [], tailX: null };
      const tail = m.querySelector(".popover-tail")?.getBoundingClientRect();
      return { open: true, items: [...m.querySelectorAll('[role="menuitem"]')].map((e) => e.textContent.trim()), tailX: tail ? tail.left + tail.width / 2 : null };
    });
  const closeMenu = async (pg) => {
    await pg.evaluate(async () => (await window.__PF_APP_IMPORT("/src/state/menus.ts")).closeMenus());
    await pg.waitForTimeout(300);
  };
  // A bullet's in-app menu items, as a LITERAL (Phase 12's C7: Select after the copies) — a
  // fixture-derived expectation would only re-read what the stub serves.
  const bulletItems = ["Zoom In", "Copy", "Select", "Delete"];
  const selIds = (pg) => pg.evaluate(async () => (await window.__PF_APP_IMPORT("/src/state/selection.ts")).useSelection.getState().resolved?.ids ?? []);

  // T2 (i) — a lost release the ARENA still hears: a finger down on a row's static text (the arena
  // binds its node), the row deleted by the store, its pointerup lost with it (dispatched at the
  // detached node, where no window listener hears it) and its touchend at the detached node — the
  // node's touchend tells finger mode the finger is off the glass (`fingerEnded`), so a trackpad
  // move 450 ms later clears the stamp. Run on the folio, in hover mode first.
  const t2iUnstamped = await unstamp(fp);
  const t2iRec = await fp.evaluate(async () => (await window.__PF_APP_IMPORT("/src/state/mirror.ts")).mirror.get("n1d"));
  const t2i = await fp.evaluate(async () => {
    const has = () => "finger" in document.documentElement.dataset;
    const raf2 = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const wait = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));
    const node = document.querySelector('.node-row[data-node-id="n1d"] .node-text-static');
    const b = node.getBoundingClientRect();
    const [x, y] = [b.left + 8, b.top + b.height / 2];
    const pe = (target, type) => target.dispatchEvent(new PointerEvent(type, { pointerId: 51, pointerType: "touch", isPrimary: true, button: 0, buttons: type === "pointerdown" ? 1 : 0, clientX: x, clientY: y, bubbles: true, cancelable: true, composed: true }));
    const t = document.createTouch(window, node, 51, x, y, x, y);
    const te = (type, live) => node.dispatchEvent(new TouchEvent(type, { bubbles: true, cancelable: true, composed: true, touches: live ? document.createTouchList(t) : document.createTouchList(), targetTouches: live ? document.createTouchList(t) : document.createTouchList(), changedTouches: document.createTouchList(t) }));
    pe(node, "pointerdown");
    te("touchstart", true);
    const stamped = has();
    window.__PF_QA_DELTA([{ type: "delete", id: "n1d" }]);
    await raf2();
    const detached = !node.isConnected;
    pe(node, "pointerup");
    const prevented = !te("touchend", false);
    const tEnd = performance.now();
    await wait(450 - (performance.now() - tEnd));
    window.dispatchEvent(new PointerEvent("pointermove", { pointerId: 1, pointerType: "mouse", clientX: 60, clientY: 60, bubbles: true, composed: true }));
    await raf2();
    const cleared = !has();
    await wait(300);
    return { stamped, detached, prevented, cleared, menu: !!document.querySelector("[data-row-actions-menu]") };
  });
  await fp.evaluate((n) => window.__PF_QA_DELTA([{ type: "upsert", node: n }]), t2iRec);
  await fp.waitForTimeout(200);
  log.t2i = { t2iUnstamped, t2i };
  // T2 (j) — a LONG pan (review R5): a finger on a row's static text moves past the slop (the arena
  // lets go), iOS takes it (a pointercancel — the book ends the finger there, at the pan's START),
  // and its touchmoves go on for 1.3 s before its touchend. A trackpad move MID-pan (the finger
  // still on the glass) and one 30 ms after the lift both leave the stamp: the node's touchmoves keep
  // the finger live in the book, and its touchend — still bound, however long the pan — moves the
  // book's end to the real lift. A move 450 ms after the lift then clears it. On the folio.
  const t2jUnstamped = await unstamp(fp);
  const t2j = await fp.evaluate(async () => {
    const has = () => "finger" in document.documentElement.dataset;
    const raf2 = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const wait = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));
    const node = document.querySelector('.node-row[data-node-id="n1d"] .node-text-static');
    const b = node.getBoundingClientRect();
    let [x, y] = [b.left + 8, b.top + b.height / 2];
    const pe = (type) => node.dispatchEvent(new PointerEvent(type, { pointerId: 52, pointerType: "touch", isPrimary: true, button: type === "pointermove" ? -1 : 0, buttons: type === "pointerup" || type === "pointercancel" ? 0 : 1, clientX: x, clientY: y, bubbles: true, cancelable: true, composed: true }));
    const te = (type, cancelable) => {
      const t = document.createTouch(window, node, 52, x, y, x, y);
      const ended = type === "touchend";
      return node.dispatchEvent(new TouchEvent(type, { bubbles: true, cancelable, composed: true, touches: ended ? document.createTouchList() : document.createTouchList(t), targetTouches: ended ? document.createTouchList() : document.createTouchList(t), changedTouches: document.createTouchList(t) }));
    };
    const mouse = () => window.dispatchEvent(new PointerEvent("pointermove", { pointerId: 1, pointerType: "mouse", clientX: 60, clientY: 60, bubbles: true, composed: true }));
    pe("pointerdown");
    te("touchstart", true);
    const stamped = has();
    y += 12;
    pe("pointermove");
    te("touchmove", true);
    pe("pointercancel");
    const out = { stamped };
    for (let k = 1; k <= 13; k++) {
      await wait(100);
      y += 8;
      te("touchmove", false);
      if (k === 8) {
        mouse();
        await raf2();
        out.midPan = has();
      }
    }
    te("touchend", false);
    await wait(30);
    mouse();
    await raf2();
    out.afterLift = has();
    await wait(450);
    mouse();
    await raf2();
    out.cleared = !has();
    return out;
  });
  log.t2j = { t2jUnstamped, t2j };
  checks.push(["touch T2: …a LONG pan (let go, iOS's pointercancel, 1.3 s of touchmoves): a trackpad move mid-pan and one 30 ms after the lift leave the stamp — the finger counted live by its touchmoves and ended at its real lift — and one 450 ms later clears it (review R5)", t2jUnstamped && t2j.stamped && t2j.midPan && t2j.afterLift && t2j.cleared]);
  checks.push(["touch T2: …a finger whose row was deleted under it (its pointerup lost with the node) is let go at its node's touchend: a trackpad move 450 ms later clears the stamp, and its hold never claims", t2iUnstamped && t2i.stamped && t2i.detached && !t2i.prevented && t2i.cleared && !t2i.menu]);

  // T9 — the long-press opens the row's menu at the press point; a live node selection elsewhere is
  // cleared at the open; the touchend is prevented, and compat events sent anyway at the row node
  // are eaten by the belt (three traces), so the menu is still open 300 ms after them.
  await unfocus(tp);
  await closeMenu(tp);
  const t9Text = await textOf(tp, "After the nested divider");
  const t9Hold = async (steps, prep = null) => {
    await unfocus(tp);
    await closeMenu(tp);
    await tp.evaluate(async () => (await window.__PF_APP_IMPORT("/src/state/selection.ts")).useSelection.getState().start("n1a", "n1b"));
    await tp.waitForTimeout(100);
    const sel0 = await selIds(tp);
    if (prep) await tp.evaluate(prep);
    const n = await callCount(tp);
    const h = await fingerHold(tp, t9Text.x, t9Text.y, steps);
    return { h, sel0, n };
  };
  const t9 = await t9Hold([
    { t: 600, do: "up" },
    { t: 620, do: "compat", mode: "always" },
    { t: 920, do: "probe", probe: { menu: MENU } },
  ]);
  const t9Menu = await menuRead(tp);
  const t9Sel = await selIds(tp);
  const t9Belt = t9.h.trace.filter((r) => r.claim === "belt").map((r) => r.type);
  const t9Done = await doneSince21(tp, t9.n);
  await closeMenu(tp);
  log.t9 = { flags: t9.h.flags, probes: t9.h.probes, trace: t9.h.trace, t9Menu, sel0: t9.sel0, t9Sel, t9Belt, t9Done };
  checks.push(["touch T9: a 600 ms finger hold on a row's text opens that row's menu (a bullet's entries), its tail on the hold point (± 1 px), and clears a live node selection at the open", t9.sel0.length === 2 && t9Menu.open && JSON.stringify(t9Menu.items) === JSON.stringify(bulletItems) && t9Menu.tailX !== null && Math.abs(t9Menu.tailX - t9Text.x) <= 1 && t9Sel.length === 0]);
  checks.push(["touch T9: …its touchend is prevented, and compat events sent at the row anyway are eaten by the belt (mousedown, mouseup, click traced): the menu is still open 300 ms after them, nothing sent", t9.h.flags.touchend === true && t9.h.flags.compatSent === true && t9.h.probes[920].menu === true && JSON.stringify(t9Belt) === JSON.stringify(["mousedown", "mouseup", "click"]) && t9Done.length === 0]);

  // T9b — …and when compat events follow only an UNprevented touchend, none are sent: the menu open.
  const t9b = await t9Hold([
    { t: 600, do: "up" },
    { t: 620, do: "compat", mode: "ifNotPrevented" },
    { t: 920, do: "probe", probe: { menu: MENU } },
  ]);
  await closeMenu(tp);
  checks.push(["touch T9b: with the touchend prevented no compat event follows, and the menu is open", t9b.h.flags.touchend === true && !t9b.h.flags.compatSent && t9b.h.probes[920].menu === true]);

  // T9c — a slow store (the menu's rows 300 ms late: the panel shows "Loading…" first): compat
  // events right after the up never reach `watchPending`, so the open is not cancelled and the menu
  // fills with its rows.
  const t9c = await t9Hold(
    [
      { t: 600, do: "up" },
      { t: 610, do: "compat", mode: "always" },
      { t: 1200, do: "probe", probe: { menu: MENU } },
    ],
    () => (window.__PF_QA_MENU_DELAY = 300),
  );
  const t9cMenu = await menuRead(tp);
  await tp.evaluate(() => (window.__PF_QA_MENU_DELAY = 0));
  await closeMenu(tp);
  log.t9c = { probes: t9c.h.probes, t9cMenu, trace: t9c.h.trace };
  checks.push(["touch T9c: with the menu's rows 300 ms late, compat events right after the up do not cancel the open: the menu opens and fills with its rows", t9c.h.probes[1200].menu === true && t9cMenu.open && JSON.stringify(t9cMenu.items) === JSON.stringify(bulletItems)]);

  // T9d — a quick tap on the menu's first item 150 ms after the hold's up reaches the item: a new
  // finger's pointerdown disarms the belt.
  const t9d = await t9Hold([{ t: 600, do: "up" }]);
  await tp.waitForTimeout(80);
  const t9dItem = await tp.evaluate(() => {
    const it = document.querySelector('[data-row-actions-menu] [role="menuitem"]');
    if (!it) return null;
    const r = it.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, label: it.textContent.trim() };
  });
  if (t9dItem) await tap(tp, t9dItem.x, t9dItem.y);
  await tp.waitForTimeout(300);
  const t9dDrill = await wsDo(tp, "return s.drill");
  const t9dBelt = (await tp.evaluate((k) => window.__PF_QA_TT.slice(k), 0)).filter((r) => r.claim === "belt").length;
  if (t9dDrill) await wsDo(tp, "s.goBack()");
  await tp.waitForTimeout(150);
  await closeMenu(tp);
  log.t9d = { t9dItem, t9dDrill, t9dBelt, touchend: t9d.h.flags.touchend };
  checks.push(["touch T9d: a finger tap on the long-press menu's first item 150 ms after the hold's up runs it (Zoom In: drilled into the row)", t9dItem?.label === bulletItems[0] && t9dDrill === "n1d"]);

  // T9e — a hold whose finger lifts between the claim's timer task and its frame (frames held at
  // 450, the up at 560, released at 600) opens nothing: no menu and no row_menu_spec at 900; the
  // press stayed claimed (its touchend prevented, so no tap either); a `late` trace.
  const t9e = await t9Hold([
    { t: 450, do: "freeze" },
    { t: 560, do: "up" },
    { t: 600, do: "thaw" },
    { t: 900, do: "probe", probe: { menu: MENU } },
  ]);
  const t9eSpecs = await callsSince(tp, t9e.n, "row_menu_spec");
  await closeMenu(tp);
  log.t9e = { flags: t9e.h.flags, probes: t9e.h.probes, trace: t9e.h.trace, t9eSpecs };
  checks.push(["touch T9e: a hold released before its claim's frame opens no menu (none at 900 ms, no row_menu_spec), its touchend still prevented, and the arena traces it late", t9e.h.probes[900].menu === false && t9eSpecs === 0 && t9e.h.flags.touchend === true && t9e.h.trace.some((r) => r.claim === "late")]);

  // T10 — inside the LIVE editor a hold is the system's: no menu, the touchend not prevented.
  await wsDo(tp, "s.focusNode(arg)", "n1d");
  await tp.waitForTimeout(250);
  const t10Ed = await tp.evaluate(() => {
    const ed = document.querySelector('.node-row[data-node-id="n1d"] .node-editor');
    if (!ed) return null;
    const r = ed.getBoundingClientRect();
    return { x: r.left + Math.min(30, r.width / 2), y: r.top + r.height / 2 };
  });
  const t10 = await fingerHold(tp, t10Ed.x, t10Ed.y, [{ t: 600, do: "probe", probe: { menu: MENU } }, { t: 650, do: "up" }]);
  await tp.waitForTimeout(200);
  const t10After = await menuRead(tp);
  await unfocus(tp);
  await closeMenu(tp);
  checks.push(["touch T10: a 600 ms hold inside the live editor opens no in-app menu and leaves its touchend alone (the system's long-press)", !!t10Ed && t10.probes[600].menu === false && !t10After.open && t10.flags.touchend === false]);

  // T11 — a finger that moves 12 px at 200 ms is a scroll: no menu at 600 ms, no touchmove prevented.
  const t11 = await fingerHold(tp, t9Text.x, t9Text.y, [{ t: 200, do: "move", x: t9Text.x, y: t9Text.y + 12 }, { t: 600, do: "probe", probe: { menu: MENU } }, { t: 650, do: "up" }]);
  await closeMenu(tp);
  checks.push(["touch T11: a hold that moves 12 px at 200 ms opens no menu and prevents no touchmove", t11.probes[600].menu === false && t11.flags.moves.length === 1 && t11.flags.moves.every((m) => !m.prevented) && t11.flags.touchend === false]);

  // T12 — a press iOS takes for a pan (a pointercancel at 300 ms) opens no menu.
  const t12 = await fingerHold(tp, t9Text.x, t9Text.y, [{ t: 300, do: "cancel" }, { t: 700, do: "probe", probe: { menu: MENU } }, { t: 750, do: "up" }]);
  await closeMenu(tp);
  checks.push(["touch T12: a hold whose pointer iOS cancels at 300 ms opens no menu", t12.probes[700].menu === false]);

  // ---- 11.2: reorder by long-press on the glyph (C5) ------------------------------------------------
  // A finger held 500 ms on a glyph LIFTS it (the arena's `lift` recognizer → `armGlyphHeld`): the
  // desktop's own drag visuals in the claim's frame (a running animation ended first), the ghost
  // above-right of the finger, the drop marker at once; a lift released where it was picked up is
  // put back (nothing happens); a moved one drops exactly as a mouse drag does. The grabbed row stays
  // mounted however far the edge auto-scroll carries it.
  const LONG2 = Array.from({ length: 80 }, (_, i) => node(`r${i}`, null, i * 1024, `Row ${String(i).padStart(2, "0")}`, "bulletPoint"));
  const lp2 = await touchPage({ rev: 1, nodes: LONG2, canUndo: false, canRedo: false });
  await traceHook(lp2);
  const STATE = {
    ghost: `!!document.querySelector(".drag-ghost")`,
    marker: `!!document.querySelector(".drop-marker")`,
    dimmed: `document.querySelectorAll('.node-row[style*="opacity: 0.35"]').length`,
    animating: `!!document.querySelector(".rows-animating")`,
  };
  const glyphAt = (pg, id) => centreOf(pg, `${rowSel(id)} .glyph-slot`);
  const moves = (cs) => cs.filter((c) => c.cmd === "move_node_to" || c.cmd === "move_block_to");
  const dragState = (pg) => pg.evaluate(async () => { const d = (await window.__PF_APP_IMPORT("/src/state/drag.ts")).useDrag.getState(); return { nodeId: d.nodeId, subtree: d.subtree.size, projection: d.projection, touch: d.touch }; });
  /** A held glyph is never the still click's: whatever drilled (a mutation's), back home — so one
   * check's drill never moves the next one's rows — and answer what it was. */
  const homeIfDrilled = async (pg) => {
    const d = await wsDo(pg, "return s.drill");
    if (d) {
      await wsDo(pg, "s.goHome()");
      await pg.waitForTimeout(250);
    }
    return d;
  };

  // No node selection carried over from the menu's checks (T9e's hold never opened the menu that
  // clears it): a held member of a live selection drags the whole block (T22d's case).
  await tp.evaluate(async () => (await window.__PF_APP_IMPORT("/src/state/selection.ts")).useSelection.getState().clear());
  // T20 — the lift ends a running animation (slowed to 3 s, `.rows-animating` present at 400 ms,
  // the precondition) in its frame: gone at 550; the ghost sits above-right of the finger; the
  // grabbed row is dimmed to 0.35; a drop marker shows at once — the frame's own `reproject()`: the
  // glyph (n1a) sits OUTSIDE the scroller's 44 px edge bands, where the edge auto-scroll's tick
  // would project too.
  await unfocus(tp);
  await slow(tp, true);
  const t20G = await glyphAt(tp, "n1a");
  const t20Band = await tp.evaluate(() => document.querySelector(".outline-scroll").getBoundingClientRect().top + 44);
  await tp.evaluate(async () => (await window.__PF_APP_IMPORT("/src/state/controller.ts")).toggleCollapse("n3"));
  const t20 = await fingerHold(tp, t20G.x, t20G.y, [
    // The precondition's probe at 400, not 450 (Phase 12 C5): a probe runs after two frames and a
    // round trip, measured at 480 ms after the press on C4's tree and 518 on C5's, against the
    // claim at 500 — a 20 ms margin that C5's two TopBar buttons used up in this page, though a
    // fresh page shows the same frame cadence and claim time with them and without. `dt` records
    // when each probe really ran, and the check requires the first to have run before the claim.
    { t: 400, do: "probe", probe: { ...STATE, dt: "Math.round(performance.now() - window.__PF_QA_FH.tDown)" } },
    { t: 550, do: "probe", probe: { ...STATE, dt: "Math.round(performance.now() - window.__PF_QA_FH.tDown)", ghostBox: `(() => { const g = document.querySelector(".drag-ghost"); if (!g) return null; const r = g.getBoundingClientRect(); return { left: r.left, bottom: r.bottom }; })()`, rowOpacity: `getComputedStyle(document.querySelector('.node-row[data-node-id="n1a"]')).opacity` } },
    { t: 900, do: "up" },
  ]);
  await tp.waitForTimeout(200);
  const t20Drill = await homeIfDrilled(tp);
  await slow(tp, false);
  await tp.evaluate(async () => (await window.__PF_APP_IMPORT("/src/state/controller.ts")).toggleCollapse("n3"));
  await tp.waitForTimeout(800);
  log.t20 = { t20G, t20Band, probes: t20.probes, trace: t20.trace, t20Drill };
  const p550 = t20.probes[550];
  checks.push(["touch T20: a glyph lifted while a (slowed) collapse animation runs ends it in the claim's frame — .rows-animating at 400 ms (that probe run before the 500 ms claim), gone at 550", t20.probes[400].dt < 500 && t20.probes[400].animating === true && t20.probes[400].ghost === false && p550.animating === false]);
  checks.push(["touch T20: …the ghost above-right of the finger (its bottom ≤ y − 8, its left right of x), the grabbed row at opacity 0.35, a drop marker at once", p550.ghost && !!p550.ghostBox && p550.ghostBox.bottom <= t20G.y - 8 && p550.ghostBox.left > t20G.x && p550.rowOpacity === "0.35" && p550.marker === true && t20G.y > t20Band + 4 && t20Drill === null]);

  // T20b — a lift whose press ends between the claim's timer task and its frame (frames held at 450,
  // the end at 560, released at 600) — by its up, a pointercancel, or Escape — never lifts: at 700
  // and 1200 ms no ghost, no dimmed row, no marker, the drag store empty, no edge-scroll interval
  // left running (the glyph sits in the bottom 44 px band), the scroller still; nothing sent; a late
  // trace; and afterwards a mouse-path drag on another glyph moves it (nothing stranded).
  const t20bTarget = await lp2.evaluate(() => {
    const sc = document.querySelector(".outline-scroll").getBoundingClientRect();
    for (const g of document.querySelectorAll(".glyph-slot")) {
      const r = g.getBoundingClientRect();
      const y = r.top + r.height / 2;
      if (y > sc.bottom - 40 && y < sc.bottom - 6) return { x: r.left + r.width / 2, y, id: g.closest(".node-row").dataset.nodeId, bottom: sc.bottom };
    }
    return null;
  });
  const t20bCase = async (name, end) => {
    await lp2.waitForTimeout(500);
    const n = await callCount(lp2);
    const iv0 = await lp2.evaluate(() => window.__PF_QA_INTERVALS());
    const PROBE = { ...STATE, intervals: `window.__PF_QA_INTERVALS()`, top: `document.querySelector(".outline-scroll").scrollTop`, drag: `null` };
    const h = await fingerHold(lp2, t20bTarget.x, t20bTarget.y, [{ t: 450, do: "freeze" }, ...end, { t: 600, do: "thaw" }, { t: 700, do: "probe", probe: PROBE }, { t: 1200, do: "probe", probe: PROBE }]);
    const d = await dragState(lp2);
    const done = await doneSince21(lp2, n);
    const p = [h.probes[700], h.probes[1200]];
    // No drill either (a hold is never the still click's), and back home if one happened.
    const drill = await wsDo(lp2, "return s.drill");
    if (drill) await wsDo(lp2, "s.goHome()");
    return { name, iv0, p, d, done, drill, late: h.trace.some((r) => r.claim === "late"), ok: p.every((x) => !x.ghost && !x.marker && x.dimmed === 0 && x.intervals === iv0) && p[0].top === p[1].top && d.nodeId === null && d.subtree === 0 && done.length === 0 && drill === null };
  };
  const t20b = t20bTarget
    ? [
        await t20bCase("up", [{ t: 560, do: "up" }]),
        await t20bCase("cancel", [{ t: 560, do: "cancel" }, { t: 1300, do: "up" }]),
        await t20bCase("escape", [{ t: 560, do: "key", key: "Escape" }, { t: 1300, do: "up" }]),
      ]
    : [];
  await lp2.waitForTimeout(500);
  const t20bAfterN = await callCount(lp2);
  const t20bOther = await glyphAt(lp2, "r2");
  if (t20bOther) await compatPress(lp2, t20bOther.x, t20bOther.y, [[t20bOther.x, t20bOther.y + 20], [t20bOther.x, t20bOther.y + 60], [t20bOther.x, t20bOther.y + 80]]);
  await lp2.waitForTimeout(250);
  const t20bAfter = moves(await doneSince21(lp2, t20bAfterN));
  log.t20b = { t20bTarget, t20b, t20bAfter };
  checks.push(["touch T20b: a lift whose press ends (up, pointercancel, or Escape) before its claim's frame never lifts: no ghost, dim or marker, the drag store empty, no edge-scroll interval left, the scroller still, nothing sent, no drill, a late trace", !!t20bTarget && t20b.length === 3 && t20b.every((c) => c.ok && c.late)]);
  checks.push(["touch T20b: …and nothing is stranded: a mouse-path drag on another glyph afterwards moves it (one move_node_to)", t20bAfter.length === 1 && t20bAfter[0].args.node === "r2"]);

  // T21 — before the claim a finger's touchmove is never prevented (a 3 px move at 200 ms); after it,
  // it is (650 ms). Released within 4 px of the claim point: put back, nothing sent.
  await unfocus(tp);
  const t21G = await glyphAt(tp, "n4");
  let n0c5 = await callCount(tp);
  const t21 = await fingerHold(tp, t21G.x, t21G.y, [{ t: 200, do: "move", x: t21G.x, y: t21G.y + 3 }, { t: 650, do: "move", x: t21G.x, y: t21G.y + 5 }, { t: 720, do: "up" }]);
  await tp.waitForTimeout(200);
  const t21Done = await doneSince21(tp, n0c5);
  const t21Drill = await homeIfDrilled(tp);
  checks.push(["touch T21: a 3 px move at 200 ms (before the claim) is not prevented; one at 650 ms (after it) is; released within 4 px of the claim point, nothing is sent", t21.flags.moves.length === 2 && t21.flags.moves[0].prevented === false && t21.flags.moves[1].prevented === true && t21Done.length === 0 && t21Drill === null]);

  // T22 — (a) a held glyph moved two rows up and released commits ONE move_node_to, to where the
  // marker said; (b) a 3 px move instead puts it back: nothing sent, no drill, no toggle, ghost gone;
  // (c) a right drift of SLOP_PX − 1 at 300 ms (inside the slop) does not count toward the depth: the
  // drop measures from the CLAIM point, so 12 px right of the pointerdown is 7 px right of the claim
  // and lands at the SAME depth (from the pointerdown it would round one level deeper).
  const slopPx = await tp.evaluate(async () => (await window.__PF_APP_IMPORT("/src/lib/touchPress.ts")).SLOP_PX);
  const t22aG = await glyphAt(tp, "n4");
  const t22aUp = await centreOf(tp, `${rowSel("n3b")} .glyph-slot`);
  n0c5 = await callCount(tp);
  const t22a = await fingerHold(tp, t22aG.x, t22aG.y, [
    { t: 600, do: "move", x: t22aG.x, y: (t22aG.y + t22aUp.y) / 2 },
    { t: 650, do: "move", x: t22aG.x, y: t22aUp.y },
    { t: 700, do: "probe", probe: { proj: `(async () => { const d = (await window.__PF_APP_IMPORT("/src/state/drag.ts")).useDrag.getState(); return d.projection; })()` } },
    { t: 720, do: "up" },
  ]);
  await tp.waitForTimeout(250);
  const t22aDone = moves(await doneSince21(tp, n0c5));
  n0c5 = await callCount(tp);
  const drill22 = await wsDo(tp, "return s.drill");
  const t22b = await fingerHold(tp, t22aG.x, t22aG.y, [{ t: 600, do: "move", x: t22aG.x, y: t22aG.y + 3 }, { t: 650, do: "up" }, { t: 800, do: "probe", probe: STATE }]);
  const t22bDone = await doneSince21(tp, n0c5);
  const t22bDrill = await homeIfDrilled(tp);
  const t22cGeo = await tp.evaluate(() => {
    const g = document.querySelector('.node-row[data-node-id="n1a"] .glyph-slot').getBoundingClientRect();
    const b = document.querySelector('.node-row[data-node-id="n1b"]').getBoundingClientRect();
    return { x: g.left + g.width / 2, y: g.top + g.height / 2, ty: b.bottom - 2 };
  });
  n0c5 = await callCount(tp);
  const t22c = await fingerHold(tp, t22cGeo.x, t22cGeo.y, [
    { t: 300, do: "move", x: t22cGeo.x + (slopPx - 1), y: t22cGeo.y },
    { t: 650, do: "move", x: t22cGeo.x + 8, y: (t22cGeo.y + t22cGeo.ty) / 2 },
    { t: 700, do: "move", x: t22cGeo.x + 12, y: t22cGeo.ty },
    { t: 750, do: "probe", probe: { proj: `(async () => (await window.__PF_APP_IMPORT("/src/state/drag.ts")).useDrag.getState().projection)()` } },
    { t: 780, do: "up" },
  ]);
  await tp.waitForTimeout(250);
  const t22cDone = moves(await doneSince21(tp, n0c5));
  log.t22 = { t22aG, t22aUp, a: { probes: t22a.probes, done: t22aDone, trace: t22a.trace }, b: { probes: t22b.probes, done: t22bDone, drill: t22bDrill }, c: { geo: t22cGeo, slopPx, probes: t22c.probes, done: t22cDone } };
  const proj = t22a.probes[700]?.proj;
  checks.push(["touch T22: a glyph held 600 ms, moved two rows up and released commits ONE move_node_to, where the drop marker said", t22aDone.length === 1 && t22aDone[0].cmd === "move_node_to" && t22aDone[0].args.node === "n4" && !!proj && t22aDone[0].args.newParent === proj.parentId && t22aDone[0].args.after === proj.afterId]);
  checks.push(["touch T22: …held and moved only 3 px it is put back: nothing sent, no drill, no toggle, the ghost gone", t22bDone.length === 0 && t22bDrill === null && drill22 === null && t22b.probes[800].ghost === false]);
  checks.push(["touch T22: …a drift inside the slop before the claim never becomes depth: 12 px right of the pointerdown (SLOP_PX − 1 of it before the claim) drops at the grabbed row's own depth", t22cDone.length === 1 && t22cDone[0].args.node === "n1a" && t22cDone[0].args.newParent === "n1" && t22cDone[0].args.after === "n1b"]);

  // T22d — a held member of a two-row block selection drags the BLOCK (one move_block_to); compat
  // events sent at its glyph anyway (a selected member's glyph, which the outside-press clear
  // exempts) are the belt's: no drill, no toggle; the selection is still live 300 ms later, as on
  // the Mac.
  await unfocus(tp);
  await tp.evaluate(async () => (await window.__PF_APP_IMPORT("/src/state/selection.ts")).useSelection.getState().start("n1a", "n1b"));
  await tp.waitForTimeout(150);
  const t22dG = await glyphAt(tp, "n1a");
  const t22dTo = await tp.evaluate(() => { const r = document.querySelector('.node-row[data-node-id="n1d"]').getBoundingClientRect(); return r.bottom - 2; });
  n0c5 = await callCount(tp);
  const drill22d = await wsDo(tp, "return s.drill");
  const t22d = await fingerHold(tp, t22dG.x, t22dG.y, [
    { t: 600, do: "move", x: t22dG.x, y: (t22dG.y + t22dTo) / 2 },
    { t: 650, do: "move", x: t22dG.x, y: t22dTo },
    { t: 700, do: "up" },
    { t: 720, do: "compat", mode: "always" },
  ]);
  await tp.waitForTimeout(300);
  const t22dDone = await doneSince21(tp, n0c5);
  const t22dSel = await selIds(tp);
  const t22dDrill = await homeIfDrilled(tp);
  await tp.evaluate(async () => (await window.__PF_APP_IMPORT("/src/state/selection.ts")).useSelection.getState().clear());
  log.t22d = { t22dDone, t22dSel, t22dDrill, trace: t22d.trace };
  checks.push(["touch T22d: a held member of a two-row block selection drags the block (ONE move_block_to); compat events at its glyph after the up drill nothing and toggle nothing; the selection is still live 300 ms later", t22dDone.length === 1 && t22dDone[0].cmd === "move_block_to" && drill22d === null && t22dDrill === null && t22dSel.length === 2]);

  // T24 — a glyph held 600 ms still on a bullet, with compat events after its up: no drill from the
  // hold; 450 ms later a plain finger tap on the same glyph drills once.
  await unfocus(tp);
  const t24G = await glyphAt(tp, "n4");
  const t24 = await fingerHold(tp, t24G.x, t24G.y, [{ t: 600, do: "up" }, { t: 620, do: "compat", mode: "always" }]);
  await tp.waitForTimeout(250);
  const t24Hold = await wsDo(tp, "return s.drill");
  await tp.waitForTimeout(450);
  await compatPress(tp, t24G.x, t24G.y, [], true);
  await tp.waitForTimeout(250);
  const t24Tap = await wsDo(tp, "return s.drill");
  if (t24Tap) await wsDo(tp, "s.goBack()");
  await tp.waitForTimeout(250);
  log.t24 = { t24Hold, t24Tap, touchend: t24.flags.touchend };
  checks.push(["touch T24: a glyph held still 600 ms drills nothing (compat events after it included); a tap on it 450 ms later drills once", t24Hold === null && t24Tap === "n4"]);

  // T25 — a held drag that iOS cancels (a pointercancel) commits nothing; ghost, dim and marker go.
  const heldMove = (g, dy) => [{ t: 600, do: "move", x: g.x, y: g.y - dy / 2 }, { t: 650, do: "move", x: g.x, y: g.y - dy }];
  n0c5 = await callCount(tp);
  const t25 = await fingerHold(tp, t24G.x, t24G.y, [...heldMove(t24G, 40), { t: 700, do: "probe", probe: STATE }, { t: 750, do: "cancel" }, { t: 900, do: "probe", probe: STATE }, { t: 950, do: "up" }]);
  await tp.waitForTimeout(200);
  const t25Done = await doneSince21(tp, n0c5);
  await homeIfDrilled(tp);
  checks.push(["touch T25: a held drag cancelled by iOS (a pointercancel) commits nothing, and its ghost, dim and marker go", t25.probes[700].ghost === true && t25Done.length === 0 && !t25.probes[900].ghost && !t25.probes[900].marker && t25.probes[900].dimmed === 0]);

  // T26 — a second finger aborts a held drag (its own press then cancelled, so its watch never lifts);
  // iPadOS's phantom press does not; a compat mouseup (another finger's tap) neither ends nor commits
  // it — it commits at its own finger's up.
  const ev = (body) => ({ do: "eval", fn: body });
  const secondFinger = `for (const t of ["pointerdown", "pointercancel"]) document.body.dispatchEvent(new PointerEvent(t, { pointerId: 8, pointerType: "touch", isPrimary: false, button: 0, buttons: t === "pointerdown" ? 1 : 0, clientX: 900, clientY: 900, bubbles: true, cancelable: true, composed: true }));`;
  const phantom = `document.documentElement.dispatchEvent(new PointerEvent("pointerdown", { pointerId: 1, pointerType: "mouse", isPrimary: true, button: 0, buttons: 1, clientX: -1, clientY: -1, bubbles: true, cancelable: true, composed: true }));`;
  const compatUp = `document.body.dispatchEvent(new MouseEvent("mouseup", { button: 0, buttons: 0, clientX: 900, clientY: 900, bubbles: true, cancelable: true, composed: true }));`;
  const t26Run = async (fn) => {
    n0c5 = await callCount(tp);
    const h = await fingerHold(tp, t24G.x, t24G.y, [...heldMove(t24G, 40), { t: 700, ...ev(fn) }, { t: 750, do: "probe", probe: STATE }, { t: 800, do: "up" }]);
    await tp.waitForTimeout(250);
    const done = moves(await doneSince21(tp, n0c5));
    return { probes: h.probes, done, trace: h.trace, drill: await homeIfDrilled(tp) };
  };
  const t26a = await t26Run(secondFinger);
  const t26b = await t26Run(phantom);
  const t26c = await t26Run(compatUp);
  log.t26 = { t26a, t26b, t26c };
  checks.push(["touch T26: a second finger's pointerdown aborts a held drag: nothing sent at the first finger's up", t26a.probes[750].ghost === false && t26a.done.length === 0]);
  checks.push(["touch T26: …iPadOS's phantom press does not: the drag commits ONE move", t26b.probes[750].ghost === true && t26b.done.length === 1]);
  checks.push(["touch T26: …nor does a compat mouseup (another finger's tap) end it: still live after it, ONE move at its own finger's up", t26c.probes[750].ghost === true && t26c.done.length === 1]);

  // T27 — the grabbed row stays MOUNTED: a held drag parked 1.5 s in the bottom band auto-scrolls the
  // outline, the grabbed glyph still in the document though its row is far off-screen, its touchmoves
  // prevented; moved up two rows and released it commits ONE move — with every pointer event routed
  // to the touch's own node, as WebKit routes them, and every one of them seen by the window.
  await lp2.evaluate(() => (document.querySelector(".outline-scroll").scrollTop = 0));
  await lp2.waitForTimeout(300);
  const t27G = (await glyphAt(lp2, "r3")) ?? { x: -100, y: -100 };
  const t27Band = await lp2.evaluate(() => { const r = document.querySelector(".outline-scroll").getBoundingClientRect(); return { top: r.top, bottom: r.bottom }; });
  const top0 = await lp2.evaluate(() => document.querySelector(".outline-scroll").scrollTop);
  let t27 = null;
  let t27Err = null;
  n0c5 = await callCount(lp2);
  try {
    t27 = await fingerHold(
      lp2,
      t27G.x,
      t27G.y,
      [
        { t: 600, do: "move", x: t27G.x, y: (t27G.y + t27Band.bottom - 20) / 2 },
        { t: 650, do: "move", x: t27G.x, y: t27Band.bottom - 20 },
        { t: 2150, do: "probe", probe: { top: `document.querySelector(".outline-scroll").scrollTop`, connected: `window.__PF_QA_FH.node.isConnected`, offscreen: `window.__PF_QA_FH.node.getBoundingClientRect().bottom < document.querySelector(".outline-scroll").getBoundingClientRect().top` } },
        { t: 2200, do: "move", x: t27G.x, y: t27Band.bottom - 70 },
        { t: 2250, do: "up" },
      ],
      { route: "origin" },
    );
  } catch (e) {
    t27Err = String(e);
  }
  await lp2.waitForTimeout(250);
  const t27Done = moves(await doneSince21(lp2, n0c5));
  log.t27 = { t27G, t27Band, top0, probes: t27?.probes, moves: t27?.flags.moves, t27Err, t27Done };
  const p27 = t27?.probes[2150];
  checks.push(["touch T27: a held drag parked 1.5 s in the bottom band auto-scrolls the outline, and the grabbed glyph stays in the document with its row far off-screen (kept mounted)", !t27Err && !!p27 && p27.top > top0 + 200 && p27.connected === true && p27.offscreen === true]);
  checks.push(["touch T27: …its touchmoves are prevented, every pointer event routed to the touch's node reached the window, and the up commits ONE move", !t27Err && t27.flags.moves.length === 3 && t27.flags.moves.every((m) => m.prevented) && t27Done.length === 1 && t27Done[0].args.node === "r3"]);

  // T27b — the ORPHAN: a held drag whose grabbed node the store deletes (the row unmounts); a move
  // (the touchmove at the detached node still prevented — the node binding); then its touchend with
  // NO pointerup (lost with the node): at the next task the session is aborted (an `orphan` trace),
  // ghost and dim gone, nothing sent, and a mouse glyph press then arms normally (the slot is free).
  await lp2.evaluate(() => (document.querySelector(".outline-scroll").scrollTop = 0));
  await lp2.waitForTimeout(300);
  const t27bG = (await glyphAt(lp2, "r5")) ?? { x: -100, y: -100 };
  const t27bRec = await lp2.evaluate(async () => (await window.__PF_APP_IMPORT("/src/state/mirror.ts")).mirror.get("r5"));
  n0c5 = await callCount(lp2);
  const t27b = await fingerHold(lp2, t27bG.x, t27bG.y, [
    { t: 600, do: "move", x: t27bG.x, y: t27bG.y + 30 },
    { t: 650, do: "probe", probe: STATE },
    { t: 700, ...ev(`window.__PF_QA_DELTA([{ type: "delete", id: "r5" }]);`) },
    { t: 800, do: "move", x: t27bG.x, y: t27bG.y + 40 },
    { t: 850, do: "probe", probe: { connected: `window.__PF_QA_FH.node.isConnected` } },
    { t: 900, do: "touchend" },
    { t: 1000, do: "probe", probe: STATE },
  ]);
  const t27bDone = await doneSince21(lp2, n0c5);
  const t27bG2 = await glyphAt(lp2, "r8");
  let t27bMouse = -1;
  if (t27bG2) {
    await lp2.mouse.move(t27bG2.x, t27bG2.y);
    await lp2.mouse.down();
    await lp2.mouse.move(t27bG2.x, t27bG2.y + 30, { steps: 5 });
    await lp2.waitForTimeout(80);
    t27bMouse = await ghosts(lp2);
  }
  await lp2.keyboard.press("Escape");
  await lp2.mouse.up();
  await lp2.waitForTimeout(150);
  await lp2.evaluate((n) => window.__PF_QA_DELTA([{ type: "upsert", node: n }]), t27bRec);
  await lp2.waitForTimeout(200);
  log.t27b = { probes: t27b.probes, flags: t27b.flags, trace: t27b.trace, t27bDone, t27bMouse };
  checks.push(["touch T27b: a held drag whose node the store deletes keeps its touchmoves prevented at the detached node; its touchend with no pointerup aborts it at the next task (an orphan trace): ghost and dim gone, nothing sent", t27b.probes[650].ghost === true && t27b.probes[850].connected === false && t27b.flags.moves[1]?.prevented === true && t27b.trace.some((r) => r.claim === "orphan") && t27b.probes[1000].ghost === false && t27b.probes[1000].dimmed === 0 && t27bDone.length === 0]);
  checks.push(["touch T27b: …and a mouse glyph drag afterwards arms normally (the live-press slot is free)", t27bMouse === 1]);

  // T28 — Escape (a hardware key) aborts a held drag: nothing sent.
  await unfocus(tp);
  n0c5 = await callCount(tp);
  const t28 = await fingerHold(tp, t24G.x, t24G.y, [...heldMove(t24G, 40), { t: 700, do: "key", key: "Escape" }, { t: 750, do: "probe", probe: STATE }, { t: 800, do: "up" }]);
  await tp.waitForTimeout(200);
  const t28Done = await doneSince21(tp, n0c5);
  await homeIfDrilled(tp);
  checks.push(["touch T28: Escape aborts a held drag: its ghost goes and nothing is sent", t28.probes[750].ghost === false && t28Done.length === 0]);

  // T30 — a synthetic pointer's capture throws, so the session runs uncaptured: a lostpointercapture
  // for its id is then NOT a cancel (one is wired only under a capture really taken — the captured
  // case is pointerSession.test's): one move committed at the up.
  n0c5 = await callCount(tp);
  const t30 = await fingerHold(tp, t24G.x, t24G.y, [...heldMove(t24G, 40), { t: 700, ...ev(`document.dispatchEvent(new PointerEvent("lostpointercapture", { pointerId: 7, pointerType: "touch", bubbles: true, composed: true }));`) }, { t: 750, do: "probe", probe: STATE }, { t: 800, do: "up" }]);
  await tp.waitForTimeout(250);
  const t30Done = moves(await doneSince21(tp, n0c5));
  await homeIfDrilled(tp);
  checks.push(["touch T30: an uncaptured held drag ignores a lostpointercapture for its pointer: still live, ONE move committed at the up", t30.probes[750].ghost === true && t30Done.length === 1]);

  // T31 (the outline's half) — the overflow lock, built by C5 on its rule's evidence (D11.3: in the
  // iPad simulator 3 of 5 "fast" lifts got a touch pointercancel after their claim without it):
  // `.outline-scroll` carries `touch-held` from the claim's TASK (read synchronously with the frames
  // held, before the claim's frame) to the end and not before, its clientWidth unchanged, and loses
  // it at every end — the up, a pointercancel, Escape, the orphan rule.
  const HELD = `document.querySelector(".outline-scroll").classList.contains("touch-held")`;
  const WIDTH = `document.querySelector(".outline-scroll").clientWidth`;
  const t31Run = async (name, endSteps) => {
    await tp.evaluate(() => (window.__PF_QA_T31 = null));
    const h = await fingerHold(tp, t24G.x, t24G.y, [
      { t: 430, do: "probe", probe: { held: HELD, w: WIDTH } },
      { t: 470, do: "freeze" },
      { t: 540, ...ev(`window.__PF_QA_T31 = ${HELD};`) },
      { t: 560, do: "thaw" },
      { t: 620, do: "probe", probe: { held: HELD, w: WIDTH } },
      ...endSteps,
      { t: 850, do: "probe", probe: { held: HELD } },
    ]);
    await tp.waitForTimeout(200);
    return { name, before: h.probes[430], during: h.probes[620], after: h.probes[850], inTask: await tp.evaluate(() => window.__PF_QA_T31), drill: await homeIfDrilled(tp) };
  };
  n0c5 = await callCount(tp);
  const t31 = [
    await t31Run("up", [{ t: 700, do: "up" }]),
    await t31Run("cancel", [{ t: 700, do: "cancel" }, { t: 760, do: "up" }]),
    await t31Run("escape", [{ t: 700, do: "key", key: "Escape" }, { t: 760, do: "up" }]),
    await t31Run("orphan", [{ t: 700, do: "touchend" }]),
  ];
  const t31Done = await doneSince21(tp, n0c5);
  log.t31 = { t31, t31Done };
  checks.push(["touch T31: the overflow lock — .outline-scroll has touch-held from the claim's task (before its frame), not before the claim, with its clientWidth unchanged", t31.every((r) => r.before.held === false && r.inTask === true && r.during.held === true && r.during.w === r.before.w)]);
  checks.push(["touch T31: …and loses it at every end: the up, a pointercancel, Escape, the orphan rule (nothing sent)", t31.every((r) => r.after.held === false) && t31Done.length === 0]);
  await lp2.close();

  // ---- the drag ghost's equal padding (C6), read as INK (review R1) ---------------------------------
  // T29 — mid-drag, the ghost's COMPUTED padding is 10 px on all four sides, on the desktop page (a
  // mouse drag) and on the touch page (a finger's lift) alike (design-p11 Q9; the house rule) — and,
  // because Ryan reads the ink and not the box, its INK sits that padding (and the 1 px border) from
  // the ghost's edge on every side: its label is trimmed to the cap band (the SPARC Design System's
  // `.text-trim`). Untrimmed, `line-height: normal` put 14 px above the cap and below the baseline
  // against 11.5 at the sides (the reviewers' measure); `line-height: 1` alone still leaves 13.
  /** A screenshot PNG (8-bit RGB or RGBA, non-interlaced — Playwright's) to its luminance per pixel. */
  const pngLuma = (buf) => {
    let o = 8, w = 0, h = 0, ct = 0;
    const idat = [];
    while (o < buf.length) {
      const len = buf.readUInt32BE(o);
      const type = buf.toString("ascii", o + 4, o + 8);
      const data = buf.subarray(o + 8, o + 8 + len);
      if (type === "IHDR") {
        [w, h, ct] = [data.readUInt32BE(0), data.readUInt32BE(4), data[9]];
        if (data[8] !== 8 || data[12] !== 0) throw new Error("pngLuma: not an 8-bit non-interlaced PNG");
      } else if (type === "IDAT") idat.push(data);
      else if (type === "IEND") break;
      o += 12 + len;
    }
    const bpp = ct === 6 ? 4 : ct === 2 ? 3 : 0;
    if (!bpp) throw new Error(`pngLuma: colour type ${ct}`);
    const raw = inflateSync(Buffer.concat(idat));
    const stride = w * bpp;
    const lum = new Float64Array(w * h);
    let prev = Buffer.alloc(stride);
    for (let y = 0; y < h; y++) {
      const f = raw[y * (stride + 1)];
      const line = Buffer.from(raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)));
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? line[i - bpp] : 0, up = prev[i], c = i >= bpp ? prev[i - bpp] : 0;
        let q = 0;
        if (f === 1) q = a;
        else if (f === 2) q = up;
        else if (f === 3) q = (a + up) >> 1;
        else if (f === 4) {
          const pp = a + up - c, pa = Math.abs(pp - a), pb = Math.abs(pp - up), pc = Math.abs(pp - c);
          q = pa <= pb && pa <= pc ? a : pb <= pc ? up : c;
        }
        line[i] = (line[i] + q) & 255;
      }
      for (let x = 0; x < w; x++) lum[y * w + x] = 0.2126 * line[x * bpp] + 0.7152 * line[x * bpp + 1] + 0.0722 * line[x * bpp + 2];
      prev = line;
    }
    return { w, h, lum };
  };
  /** The live drag ghost's INK gaps (CSS px from its border box's edge, DPR 2): a screenshot of it,
   * ink = luminance 40 over the fill's median, read clear of the 1 px border and the rounded corners;
   * `top` is the first inked row (the cap or an ascender), `bottom` the BASELINE — the lowest row
   * with at least a quarter of the busiest row's ink (a descender's stem is a few columns, the glyph
   * bodies' feet are many) — and `left` / `right` the outermost inked columns. Null with no ghost. */
  const ghostInk = async (pg) => {
    const r = await pg.evaluate(() => {
      const g = document.querySelector(".drag-ghost");
      if (!g) return null;
      const b = g.getBoundingClientRect();
      const cs = getComputedStyle(g);
      return { x: b.left, y: b.top, w: b.width, h: b.height, radius: parseFloat(cs.borderTopLeftRadius) || 0, border: parseFloat(cs.borderTopWidth) || 0 };
    });
    if (!r) return null;
    const dpr = 2;
    const cx = Math.floor(r.x), cy = Math.floor(r.y);
    const img = pngLuma(await pg.screenshot({ clip: { x: cx, y: cy, width: Math.ceil(r.x + r.w) - cx, height: Math.ceil(r.y + r.h) - cy } }));
    const L = (r.x - cx) * dpr, T = (r.y - cy) * dpr, R = L + r.w * dpr, B = T + r.h * dpr;
    const inset = Math.ceil((r.border + 1) * dpr), corner = Math.ceil((r.radius + 1) * dpr);
    const lum = (x, y) => img.lum[y * img.w + x];
    const inner = [];
    for (let y = Math.ceil(T) + inset; y < Math.floor(B) - inset; y++) for (let x = Math.ceil(L) + inset; x < Math.floor(R) - inset; x++) inner.push(lum(x, y));
    inner.sort((a, c) => a - c);
    const fill = inner[Math.floor(inner.length / 2)];
    const ink = (x, y) => lum(x, y) > fill + 40;
    const rows = [];
    for (let y = Math.ceil(T) + inset; y < Math.floor(B) - inset; y++) {
      let n = 0;
      for (let x = Math.ceil(L) + corner; x < Math.floor(R) - corner; x++) if (ink(x, y)) n++;
      rows.push([y, n]);
    }
    const busiest = Math.max(0, ...rows.map(([, n]) => n));
    const top = rows.find(([, n]) => n > 0)?.[0];
    const base = [...rows].reverse().find(([, n]) => n > 0 && n >= busiest / 4)?.[0];
    let left = null, right = null;
    for (let x = Math.ceil(L) + inset; x < Math.floor(R) - inset; x++) {
      let hit = false;
      for (let y = Math.ceil(T) + corner; y < Math.floor(B) - corner && !hit; y++) hit = ink(x, y);
      if (hit) [left, right] = [left ?? x, x];
    }
    if (top === undefined || base === undefined || left === null) return { h: r.h, gaps: null };
    const px = (v) => Math.round((v / dpr) * 100) / 100;
    return { h: Math.round(r.h * 100) / 100, gaps: { top: px(top - T), right: px(R - (right + 1)), bottom: px(B - (base + 1)), left: px(left - L) } };
  };
  const PADS = `(() => { const g = document.querySelector(".drag-ghost"); if (!g) return null; const c = getComputedStyle(g); return [c.paddingTop, c.paddingRight, c.paddingBottom, c.paddingLeft]; })()`;
  const dG = await centre(D.locator(".node-row", { hasText: "Prompt drafts" }).first().locator(".glyph-slot").first());
  await D.mouse.move(dG.x, dG.y);
  await D.mouse.down();
  await D.mouse.move(dG.x, dG.y + 40, { steps: 6 });
  await D.waitForTimeout(80);
  const t29D = await D.evaluate((e) => new Function(`return (${e});`)(), PADS);
  const t29DInk = await ghostInk(D);
  await D.keyboard.press("Escape");
  await D.mouse.up();
  await D.waitForTimeout(120);
  await unfocus(tp);
  let t29TpInk = null;
  const t29Tp = (await fingerHold(tp, t24G.x, t24G.y, [...heldMove(t24G, 30), { t: 700, do: "probe", probe: { pads: PADS } }, { t: 710, do: "node", fn: async () => (t29TpInk = await ghostInk(tp)) }, { t: 1500, do: "key", key: "Escape" }, { t: 1540, do: "up" }])).probes[700].pads;
  log.t29 = { t29D, t29Tp, t29DInk, t29TpInk };
  const ten = (p) => Array.isArray(p) && p.length === 4 && p.every((v) => v === "10px");
  // Every side's ink within 1.25 px of the padding plus the border (11): what is left is a glyph's
  // side bearing and an ascender's overshoot of the cap band — ink, not leading.
  const evenInk = (k) => !!k?.gaps && Object.values(k.gaps).every((v) => Math.abs(v - 11) <= 1.25);
  checks.push(["touch T29: the drag ghost's computed padding is 10 px on all four sides mid-drag, on the desktop page and on the touch page", ten(t29D) && ten(t29Tp)]);
  checks.push(["touch T29: …and it reads as equal INK — the label trimmed to its cap band, so the cap / baseline / left / right ink sits 11 ± 1.25 px (padding + border) from the ghost's edge, on the desktop page and on the touch page (review R1: untrimmed it was 14 above and below, 11.5 at the sides)", evenInk(t29DInk) && evenInk(t29TpInk)]);

  // ---- 11.3: hit cells, looks unchanged (C7) ------------------------------------------------------
  // In finger mode each control's invisible ::before CELL takes its row's band and the free room
  // beside it, never a neighbour's (a partition, design-p11 §4.4.1), and every tap region is a
  // responder of its own — a no-op native mouseover listener (lib/touchPress.ts `tapRegionRef`) — so
  // iOS's tap approximation never re-aims a finger's tap onto a nearby button (§4.4.2, D11.20).
  /** The pane page (11.3's and 11.6's): Phase 2's mobile shell with a focus pane of twenty pins in
   * the sidebar dock, their stage bars shown (so it scrolls), and two outline rows besides. */
  const PQ_NODES = placePinned([
    ...Array.from({ length: 20 }, (_, i) => node(`p${i + 1}`, null, i * 1024, `Pinned ${i + 1}`, "checkbox", { isHighlighted: true })),
    node("o1", null, 20 * 1024, "Outline row A", "bulletPoint"),
    node("o2", null, 21 * 1024, "Outline row B", "bulletPoint"),
  ]);
  const pq = await shellPage(
    { rev: 1, nodes: PQ_NODES, canUndo: false, canRedo: false },
    { hasTouch: true, init: `(${TOUCH_INIT.toString()})(); localStorage.setItem("pf.win.main", ${JSON.stringify(JSON.stringify(WIN({ fontSize: 14, focusPaneExpanded: true, focusPaneLayout: "sidebar" })))});` },
  );
  await pq.waitForSelector(".focus-pane .focus-row", { timeout: 5000 });
  await pq.waitForTimeout(300);

  /** T40's read of one control (the `i`th match of `sel`): its cell (the ::before's box, or its own
   * box when it has none) against the cell design-p11 §4.4.1's table gives it (`expect`, page code
   * over `el`, its box `r`, and `px`), each edge ± 0.5; whether a hit just inside each corner of the
   * cell, and at the control's ink centre, is the control (a hit IS the control — its own box, its
   * contents or its cell); and whether a hit just outside the middle of each EXPECTED edge is
   * anything but the control. "Just" is 1.5 px, not 1: at a fractional edge (the cluster's buttons
   * sit at x.09) WebKit's `elementFromPoint` already answers the NEXT box 1 px short of it, in hover
   * mode as much as in finger mode, with no cell anywhere (measured). A stage segment has no cell:
   * its own box is read just inside each edge's middle instead of the corners (its track's rounded
   * clip takes the corners). */
  const cellRead = (pg, sel, i, expect) =>
    pg.evaluate(
      ({ sel, i, expect }) => {
        const el = document.querySelectorAll(sel)[i];
        if (!el) return null;
        const r = el.getBoundingClientRect();
        const cs = getComputedStyle(el, "::before");
        const px = (v) => parseFloat(v) || 0;
        const has = cs.content !== "none" && cs.content !== "normal";
        const c = has ? { l: r.left + px(cs.left), t: r.top + px(cs.top), r: r.right - px(cs.right), b: r.bottom - px(cs.bottom) } : { l: r.left, t: r.top, r: r.right, b: r.bottom };
        const e = new Function("el", "r", "px", `return (${expect});`)(el, r, px);
        const mine = (x, y) => {
          const h = document.elementFromPoint(x, y);
          return !!h && (h === el || el.contains(h));
        };
        const mx = (c.l + c.r) / 2;
        const my = (c.t + c.b) / 2;
        const ex = (e.l + e.r) / 2;
        const ey = (e.t + e.b) / 2;
        const fit = ["l", "t", "r", "b"].every((k) => Math.abs(c[k] - e[k]) <= 0.5);
        const d = 1.5;
        const inside = has ? [mine(c.l + d, c.t + d), mine(c.r - d, c.t + d), mine(c.l + d, c.b - d), mine(c.r - d, c.b - d)] : [mine(c.l + d, my), mine(c.r - d, my), mine(mx, c.t + d), mine(mx, c.b - d)];
        const outside = [mine(e.l - d, ey), mine(e.r + d, ey), mine(ex, e.t - d), mine(ex, e.b + d)];
        const round = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, +v.toFixed(2)]));
        return { has, fit, cell: round(c), want: round(e), inside, ink: mine(r.left + r.width / 2, r.top + r.height / 2), outside };
      },
      { sel, i, expect },
    );
  const cellOk = (c) => !!c && c.fit && c.inside.every(Boolean) && c.ink && c.outside.every((o) => !o);
  // The table's cells, as page code (`el`, its box `r`, `px`). A row's band is its `.node-row` box;
  // the content starts at `.content`'s left; a prompt's bar spans its panel's padding box.
  const ROW = `el.closest(".node-row").getBoundingClientRect()`;
  const GLYPH_CELL = `({ l: r.left - 18, t: ${ROW}.top, r: el.closest(".row-inner").querySelector(".content").getBoundingClientRect().left, b: ${ROW}.bottom })`;
  const BAR_CELL = `(() => { const row = el.closest(".node-row"); const slot = row.querySelector(".glyph-slot").getBoundingClientRect(); const p = el.closest(".prompt-panel").getBoundingClientRect(); const bw = px(getComputedStyle(el.closest(".prompt-panel")).borderTopWidth); return { l: slot.left - 18, t: p.top + bw, r: p.left, b: p.bottom - bw }; })()`;
  const ADD_CELL = `({ l: r.left - 18, t: r.top - 3, r: r.right + 0.43 * px(getComputedStyle(el).fontSize), b: r.bottom + 3 })`;
  const CLUSTER_CELL = (extraR) => `({ l: r.left, t: ${ROW}.top, r: r.right + ${extraR}, b: ${ROW}.bottom })`;
  const BAR_BTN_CELL = `(() => { const s = el.closest(".topbar").getBoundingClientRect(); return { l: r.left - 2, t: s.top, r: r.right + 2, b: s.bottom }; })()`;
  const LEAD = `el.closest(".focus-lead").getBoundingClientRect()`;
  const HANDLE_CELL = `({ l: el.closest(".focus-pane").getBoundingClientRect().left, t: ${LEAD}.top - 12, r: r.right + 4.5, b: ${LEAD}.bottom + 12 })`;
  const DISC_CELL = `({ l: r.left - 4.5, t: ${LEAD}.top - 12, r: el.closest(".focus-row").querySelector(".focus-body").getBoundingClientRect().left, b: ${LEAD}.bottom + 12 })`;
  const OWN_BOX = `({ l: r.left, t: r.top, r: r.right, b: r.bottom })`;

  // T40 — every control's cell is where the table puts it, a hit anywhere in it is the control, and
  // a hit just outside it is not: on the touch page, and on the folio once a finger has stamped it.
  const t40Outline = async (pg) => {
    await wsDo(pg, `s.focusNode("n1", "main", { type: "end" })`);
    await pg.waitForTimeout(250);
    const out = {
      glyph0: await cellRead(pg, `${rowSel("n1")} .glyph-slot`, 0, GLYPH_CELL),
      glyph2: await cellRead(pg, `${rowSel("n3b1")} .glyph-slot`, 0, GLYPH_CELL),
      bar: await cellRead(pg, `${rowSel("n3a")} .prompt-line-bullet`, 0, BAR_CELL),
      addChild: await cellRead(pg, `.vrow .add-child-row .add-child-btn`, 0, ADD_CELL),
      bottomAdd: await cellRead(pg, `.bottom-add .add-child-btn`, 0, ADD_CELL),
      chevron: await cellRead(pg, `${rowSel("n1")} .chevron`, 0, CLUSTER_CELL(0)),
      add: await cellRead(pg, `${rowSel("n1")} .row-action-add`, 0, CLUSTER_CELL(0)),
      zoom: await cellRead(pg, `${rowSel("n1")} .row-action[aria-label="Zoom in"]`, 0, CLUSTER_CELL(0)),
      menu: await cellRead(pg, `${rowSel("n1")} .row-action[aria-label="Node menu"]`, 0, CLUSTER_CELL(15)),
    };
    // The TopBar with the drill on, so ‹ is live and ⌂ shows.
    await wsDo(pg, `s.drillIn("n1")`);
    await pg.waitForTimeout(250);
    const n = await pg.evaluate(() => document.querySelectorAll(".topbar .bar-btn").length);
    out.bar_btns = [];
    for (let i = 0; i < n; i++) out.bar_btns.push(await cellRead(pg, ".topbar .bar-btn", i, BAR_BTN_CELL));
    await wsDo(pg, "s.goBack()");
    await unfocus(pg);
    return out;
  };
  const t40Pane = async (pg) => ({
    handle0: await cellRead(pg, ".focus-row .focus-handle", 0, HANDLE_CELL),
    handle3: await cellRead(pg, ".focus-row .focus-handle", 3, HANDLE_CELL),
    disc0: await cellRead(pg, ".focus-row .focus-index", 0, DISC_CELL),
    disc3: await cellRead(pg, ".focus-row .focus-index", 3, DISC_CELL),
    // The sidebar's stage bar is 2 × 2: a segment in each of its rows.
    stageTop: await cellRead(pg, ".focus-row:first-of-type .focus-stage", 0, OWN_BOX),
    stageBottom: await cellRead(pg, ".focus-row:first-of-type .focus-stage", 3, OWN_BOX),
  });
  const t40Tp = await t40Outline(tp);
  await restamp(fp);
  const t40Fp = { stamped: await hasFinger(fp), ...(await t40Outline(fp)) };
  const t40Pq = await t40Pane(pq);
  log.t40 = { t40Tp, t40Fp, t40Pq };
  const outlineOk = (o) => ["glyph0", "glyph2", "bar", "addChild", "bottomAdd", "chevron", "add", "zoom", "menu"].every((k) => o[k]?.has && cellOk(o[k]));
  checks.push(["touch T40: in finger mode every outline control's cell is where design-p11's table puts it (± 0.5) — the glyph at depth 0 and 2, a prompt's bar, both add-child +s, a chevron, the focused row's + / zoom / ⋯ — a hit just inside each corner and at the ink centre is the control, just outside each edge is not", outlineOk(t40Tp)]);
  checks.push(["touch T40: …the same on the folio once a finger has stamped it", t40Fp.stamped && outlineOk(t40Fp)]);
  checks.push(["touch T40: …and each TopBar button (‹ › ⌂ and the right group) takes the strip's 44 px and half of each 4 px gap", t40Tp.bar_btns.length >= 7 && t40Tp.bar_btns.every((c) => c?.has && cellOk(c))]);
  checks.push(["touch T40: …on the focus pane a handle and a disc take their row's padding (the handle the pane's padding on its left, the two meeting at their midpoint), and a stage segment's cell is its own box", ["handle0", "handle3", "disc0", "disc3"].every((k) => t40Pq[k]?.has && cellOk(t40Pq[k])) && ["stageTop", "stageBottom"].every((k) => t40Pq[k] && !t40Pq[k].has && cellOk(t40Pq[k]))]);

  // T41 — no cell crosses a row: a vertical scan down the glyph column and down the focused row's ⋯
  // column over five rows, at each band's centre and 1 px inside its top and bottom (never on a
  // fractional boundary), resolves each point to the row whose band holds it.
  await wsDo(tp, `s.focusNode("n1", "main", { type: "end" })`);
  await tp.waitForTimeout(250);
  const t41 = await tp.evaluate(() => {
    const ids = ["n1", "n1a", "n1b", "n1c", "n1d"];
    const row = (id) => document.querySelector(`.node-row[data-node-id="${id}"]`);
    const g = row("n1").querySelector(".glyph-slot").getBoundingClientRect();
    const m = row("n1").querySelector('.row-action[aria-label="Node menu"]').getBoundingClientRect();
    const miss = [];
    for (const x of [g.left + g.width / 2, m.left + m.width / 2]) {
      for (const id of ids) {
        const b = row(id).getBoundingClientRect();
        const c = (b.top + b.bottom) / 2;
        for (const y of [c - (b.height / 2 - 1), c, c + (b.height / 2 - 1)]) {
          const got = document.elementFromPoint(x, y)?.closest(".node-row")?.dataset.nodeId ?? null;
          if (got !== id) miss.push({ x: +x.toFixed(1), y: +y.toFixed(1), want: id, got });
        }
      }
    }
    return { miss, n: 30 };
  });
  await unfocus(tp);
  log.t41 = t41;
  checks.push(["touch T41: a scan down the glyph column and the focused row's ⋯ column over five rows (each band's centre and 1 px inside its edges) resolves every point to the row whose band holds it", t41.miss.length === 0]);

  // T42 (the touch half) — in finger mode each outline control has its cell (a ::before), at the
  // same box as the desktop page's (the look unchanged; read above).
  const t42Tp = await boxesOf(tp);
  checks.push(["touch T42: …and in finger mode on the touch page each of those controls has its cell (a ::before)", Object.values(t42Tp).every((c) => c && c.before !== "none" && c.before !== "normal")]);

  // T8d — M11.4 on an inline row: 1 px inside the TOP edge of an unfocused row's + cell and 1 px
  // inside the BOTTOM edge of its ⋯ cell (the row's padding, above and below the forwarder) are
  // the inert buttons' cells, so a tap there is no button: no add, no menu.
  await unfocus(tp);
  const t8dPts = await tp.evaluate(() => {
    const row = document.querySelector('.node-row[data-node-id="n4"]');
    const b = row.getBoundingClientRect();
    const add = row.querySelector(".row-action-add").getBoundingClientRect();
    const menu = row.querySelector('.row-action[aria-label="Node menu"]').getBoundingClientRect();
    return [{ x: add.left + add.width / 2, y: b.top + 1 }, { x: menu.left + menu.width / 2, y: b.bottom - 1 }];
  });
  const t8d = [];
  for (const pt of t8dPts) {
    await unfocus(tp);
    const n = await callCount(tp);
    const hit = await tp.evaluate(({ x, y }) => !!document.elementFromPoint(x, y)?.closest(".row-action"), pt);
    await compatPress(tp, pt.x, pt.y, [], true);
    await tp.waitForTimeout(200);
    t8d.push({ hit, menu: await menuOpen(tp), menus: await callsSince(tp, n, "row_menu_spec"), adds: (await doneSince21(tp, n)).filter((c) => /^add_|append/.test(c.cmd)).length });
    await tp.keyboard.press("Escape");
  }
  await unfocus(tp);
  log.t8d = { t8dPts, t8d };
  checks.push(["touch T8d: on an unfocused inline row, 1 px inside the top of its + cell and the bottom of its ⋯ cell is no button: a tap there adds nothing and opens no menu (the inert rule over the cells)", t8d.length === 2 && t8d.every((r) => !r.hit && !r.menu && r.menus === 0 && r.adds === 0)]);

  // T46–T49 — iOS's tap approximation (`iosTapTarget`, a port of FrameIOS.mm's): a near miss is
  // never re-aimed onto a neighbour's button, because every tap region is a responder of its own.
  await unfocus(tp);
  const geo = await tp.evaluate(() => {
    const row = (id) => document.querySelector(`.node-row[data-node-id="${id}"]`);
    const box = (el) => el.getBoundingClientRect().toJSON();
    return {
      n1: box(row("n1")),
      n1Chev: box(row("n1").querySelector(".chevron")),
      n1Menu: box(row("n1").querySelector('.row-action[aria-label="Node menu"]')),
      n1aText: box(row("n1a").querySelector(".node-text-static, .node-text-wrap")),
      n1d: box(row("n1d")),
      n1dText: box(row("n1d").querySelector(".node-text-static, .node-text-wrap")),
      n1dGlyph: box(row("n1d").querySelector(".glyph-slot")),
      n4: box(row("n4")),
    };
  });
  // T46 — 4 px right of an unfocused parent's chevron (over its inert slots), at the band's centre.
  const t46 = await iosTapTarget(tp, geo.n1Chev.right + 4, geo.n1.top + geo.n1.height / 2);
  checks.push(["touch T46: iOS's tap 4 px right of an unfocused parent's chevron (over its inert slots) goes to its .tap-trailing, never the chevron", t46?.cls === "tap-trailing" && t46.node === "n1"]);
  // T47 — row N+1's text 4 px below the boundary and 5 px right of row N's chevron (N unfocused);
  // then below the FOCUSED row N's ⋯ cell.
  const t47a = await iosTapTarget(tp, geo.n1Chev.right + 5, geo.n1.bottom + 4);
  await wsDo(tp, `s.focusNode("n1", "main", { type: "end" })`);
  await tp.waitForTimeout(250);
  const t47b = await iosTapTarget(tp, geo.n1Menu.left + geo.n1Menu.width / 2, geo.n1.bottom + 4);
  await unfocus(tp);
  log.t46_47 = { geo, t46, t47a, t47b };
  const inN1aText = (t) => t?.node === "n1a" && /editor-hug/.test(t.cls);
  checks.push(["touch T47: iOS's tap on row N+1's text 4 px below the boundary, 5 px right of row N's chevron, stays in row N+1's text — and below a FOCUSED row N's ⋯ cell too — never row N's chevron or ⋯", geo.n1aText.right > geo.n1Menu.right && inN1aText(t47a) && inN1aText(t47b)]);
  // T48 — 2 px above the bottom of a child list's last bullet's glyph cell (the add-child + below).
  const t48 = await iosTapTarget(tp, geo.n1dGlyph.left + geo.n1dGlyph.width / 2, geo.n1d.bottom - 2);
  log.t48 = t48;
  checks.push(["touch T48: iOS's tap 2 px above the bottom of a child list's last bullet's glyph cell stays on that glyph, never the add-child + below", t48?.cls === "glyph-slot" && t48.node === "n1d"]);
  // T49 — the containers: (a) an add-child row's empty space 4 px below a list's last row; (b) the
  // bottom add's top padding 2 px below the last root row; (c) the pane's top padding, 3 px below
  // its top edge at the TopBar's ‹ (live: drilled in) — then a tap at (a) and (b) does nothing. In
  // (c) the tap may land on the pane's first member (its handle's cell is a probe away), never on
  // the TopBar.
  const t49aPt = { x: geo.n1dText.left + 20, y: geo.n1d.bottom + 4 };
  const t49bPt = { x: geo.n1dText.left + 20, y: geo.n4.bottom + 2 };
  const t49a = await iosTapTarget(tp, t49aPt.x, t49aPt.y);
  const t49b = await iosTapTarget(tp, t49bPt.x, t49bPt.y);
  const t49Taps = [];
  for (const pt of [t49aPt, t49bPt]) {
    await unfocus(tp);
    const n = await callCount(tp);
    const f0 = await wsDo(tp, "return s.focusId");
    await compatPress(tp, pt.x, pt.y, [], true);
    await tp.waitForTimeout(200);
    t49Taps.push({ focus: (await wsDo(tp, "return s.focusId")) === f0, adds: (await doneSince21(tp, n)).filter((c) => /^add_|append/.test(c.cmd)).length });
  }
  await unfocus(tp);
  await wsDo(pq, `s.drillIn("o1")`);
  await pq.waitForTimeout(250);
  const t49cGeo = await pq.evaluate(() => {
    const pane = document.querySelector(".focus-pane").getBoundingClientRect();
    const bar = document.querySelector(".topbar").getBoundingClientRect();
    const back = document.querySelector('.topbar .bar-btn[title="Back"]');
    const bb = back.getBoundingClientRect();
    return { paneTop: pane.top, barBottom: bar.bottom, backX: bb.left + bb.width / 2, backLive: !back.disabled };
  });
  const t49c = await iosTapTarget(pq, t49cGeo.backX, t49cGeo.paneTop + 3);
  const t49cIn = await pq.evaluate(({ x, y }) => !!document.elementFromPoint(x, y)?.closest(".focus-pane"), { x: t49cGeo.backX, y: t49cGeo.paneTop + 3 });
  await wsDo(pq, "s.goBack()");
  await pq.waitForTimeout(200);
  log.t49 = { t49aPt, t49bPt, t49a, t49b, t49Taps, t49cGeo, t49c };
  checks.push(["touch T49: iOS's tap in an add-child row's empty space 4 px below a list's last row stays on that add-child row, and in the bottom add's top padding 2 px below the last root row on the bottom add — never the row above; a tap at each changes no focus and adds nothing", t49a?.cls?.includes("add-child-row") && /bottom-add/.test(t49b?.el ?? "") && t49Taps.length === 2 && t49Taps.every((r) => r.focus && r.adds === 0)]);
  checks.push(["touch T49: …and on the pane page (sidebar dock, the pane's top at the TopBar's bottom) a tap 3 px into the pane's top padding at the live ‹'s centre stays in the pane (on the pane or its first member), never a TopBar button", Math.abs(t49cGeo.paneTop - t49cGeo.barBottom) <= 4 && t49cGeo.backLive && t49cIn && !!t49c && !/bar-btn/.test(t49c.cls) && /^focus-/.test(t49c.cls)]);

  // ---- 11.4: scrolling and zoom (C8) --------------------------------------------------------------
  // A finger's pan ends a running expand / collapse animation, as the wheel does: its signal is iOS's
  // touch pointercancel inside `.outline-scroll` — exactly when a pan (or pinch) takes the finger,
  // never for a programmatic scroll or a layout clamp. Zoom stays off (the viewport: vitest's and
  // cargo's pins, the simulator's `zoom`); a finger pinch scales the text as before and, at its
  // gesturestart, cancels a live touch press.
  /** lp3: sixty root rows and, last, a root `p` of fifteen children, expanded — scrolled to the
   * bottom, a collapse of `p` shortens the list under the scroller, whose scrollTop then CLAMPS. */
  const LP3 = [
    ...Array.from({ length: 60 }, (_, i) => node(`s${i + 1}`, null, i * 1024, `Root row ${i + 1}`, "bulletPoint")),
    node("p", null, 60 * 1024, "The parent at the end", "bulletPoint"),
    ...Array.from({ length: 15 }, (_, i) => node(`p${i + 1}`, "p", i * 1024, `Child ${i + 1}`, "bulletPoint")),
  ];
  const lp3 = await touchPage({ rev: 1, nodes: LP3, canUndo: false, canRedo: false });
  const animOn = (pg) => pg.evaluate(async () => (await window.__PF_APP_IMPORT("/src/state/collapseAnim.ts")).isAnimating());
  const animEnd = (pg) => pg.evaluate(async () => (await window.__PF_APP_IMPORT("/src/state/collapseAnim.ts")).endAnimNow());
  const toggleP = (pg) => pg.evaluate(async () => (await window.__PF_APP_IMPORT("/src/state/controller.ts")).toggleCollapse("p"));
  const cancelOn = (pg, pointerType) =>
    pg.evaluate((pointerType) => {
      const row = document.querySelector(".outline-scroll .node-row[data-node-id]");
      const r = row.getBoundingClientRect();
      row.dispatchEvent(new PointerEvent("pointercancel", { pointerId: pointerType === "touch" ? 31 : 1, pointerType, isPrimary: true, clientX: r.left + 60, clientY: r.top + r.height / 2, bubbles: true, cancelable: false, composed: true }));
    }, pointerType);
  await slow(lp3, true);
  // T50 — (a) the clamp: scrolled to the bottom, a collapse of `p` clamps the scroller (a scroll
  // event) and the animation runs on; (b) a touch pointercancel on a row ends it within a frame;
  // (c) a MOUSE pointercancel in a fresh collapse leaves it running.
  const t50Clamp = await lp3.evaluate(async () => {
    const sc = document.querySelector(".outline-scroll");
    sc.scrollTop = sc.scrollHeight;
    await new Promise((r) => setTimeout(r, 300));
    const top0 = sc.scrollTop;
    window.__PF_QA_SCROLLS = 0;
    window.addEventListener("scroll", (e) => e.target === sc && (window.__PF_QA_SCROLLS += 1), true);
    (await window.__PF_APP_IMPORT("/src/state/controller.ts")).toggleCollapse("p");
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    await new Promise((r) => setTimeout(r, 50));
    return { top0, top1: sc.scrollTop, scrolls: window.__PF_QA_SCROLLS, animating: (await window.__PF_APP_IMPORT("/src/state/collapseAnim.ts")).isAnimating() };
  });
  await cancelOn(lp3, "touch");
  await frames2(lp3);
  const t50Touch = await animOn(lp3);
  // (c): p back open (its animation ended at once), then collapsed again, fresh.
  await toggleP(lp3);
  await animEnd(lp3);
  await frames2(lp3);
  await toggleP(lp3);
  await frames2(lp3);
  const t50MouseBefore = await animOn(lp3);
  await cancelOn(lp3, "mouse");
  await frames2(lp3);
  const t50Mouse = await animOn(lp3);
  await animEnd(lp3);
  await slow(lp3, false);
  log.t50 = { t50Clamp, t50Touch, t50MouseBefore, t50Mouse };
  checks.push(["touch T50: scrolled to the bottom, a (slowed) collapse that CLAMPS the scroller (a scroll event, scrollTop smaller) does not end its own animation", t50Clamp.scrolls >= 1 && t50Clamp.top1 < t50Clamp.top0 && t50Clamp.animating === true]);
  checks.push(["touch T50: …a touch pointercancel inside the outline (iOS's pan taking a finger) ends it within a frame, and a MOUSE pointercancel in a fresh collapse does not", t50Touch === false && t50MouseBefore === true && t50Mouse === true]);
  await lp3.close();

  // T51 — a pinch (gesturestart) aborts a held drag: nothing sent at the finger's up; after its
  // gestureend the text size is what it was (App's pinch anchor cleared).
  await unfocus(tp);
  const t51G = await glyphAt(tp, "n4");
  const t51Font0 = await wsDo(tp, "return s.fontSize");
  let t51N = await callCount(tp);
  const GESTURE = (type, scale) => `const e = new Event("${type}", { bubbles: true, cancelable: true }); Object.defineProperty(e, "scale", { value: ${scale} }); document.body.dispatchEvent(e);`;
  const t51 = await fingerHold(tp, t51G.x, t51G.y, [
    ...heldMove(t51G, 30),
    { t: 680, do: "probe", probe: { ghost: `!!document.querySelector(".drag-ghost")` } },
    { t: 720, do: "eval", fn: GESTURE("gesturestart", 1) },
    { t: 760, do: "probe", probe: { ghost: `!!document.querySelector(".drag-ghost")`, live: `(async () => (await window.__PF_APP_IMPORT("/src/lib/touchPress.ts")).liveTouch())()` } },
    { t: 800, do: "eval", fn: GESTURE("gestureend", 1) },
    { t: 840, do: "move", x: t51G.x, y: t51G.y - 50 },
    { t: 880, do: "up" },
  ]);
  await tp.waitForTimeout(250);
  const t51Done = await doneSince21(tp, t51N);
  const t51Font = await wsDo(tp, "return s.fontSize");
  log.t51 = { t51, t51Done, t51Font0, t51Font };
  // T51b — a DEGENERATE pinch (two contacts down at one point: WebKit's scale is 0/0, NaN — what the
  // simulator's `fpinch` sent until review R14) and a zero or infinite scale leave the text size
  // alone (App's pinch takes only a finite, positive scale, as the native pinch's shape guard does):
  // the outline keeps its rows. A real scale still sizes it.
  const t51bFont0 = await wsDo(tp, "return s.fontSize");
  const t51b = {};
  for (const [k, sc] of [["nan", "NaN"], ["zero", "0"], ["inf", "Infinity"], ["real", "1.5"]]) {
    await tp.evaluate((js) => new Function(js)(), GESTURE("gesturestart", 1));
    await tp.evaluate((js) => new Function(js)(), GESTURE("gesturechange", sc));
    await tp.evaluate((js) => new Function(js)(), GESTURE("gestureend", sc));
    await tp.waitForTimeout(150);
    t51b[k] = { font: await wsDo(tp, "return s.fontSize"), rows: await tp.locator(".node-row").count() };
    if (k === "real") await wsDo(tp, "s.setFont(arg)", t51bFont0);
  }
  await tp.waitForTimeout(150);
  log.t51b = { t51bFont0, t51b };
  checks.push(["touch T51b: a pinch whose scale is NaN (a degenerate two-point pinch), 0 or Infinity leaves the text size and the rows as they were; a real 1.5 still sizes it (review R14)", ["nan", "zero", "inf"].every((k) => t51b[k].font === t51bFont0 && t51b[k].rows > 3) && t51b.real.font === Math.round(t51bFont0 * 1.5)]);
  checks.push(["touch T51: a pinch's gesturestart aborts a held drag (its ghost gone, the arena's press over) and nothing is sent at the finger's up; after the gestureend the text size is unchanged", t51.probes[680]?.ghost === true && t51.probes[760]?.ghost === false && t51.probes[760]?.live === null && t51Done.length === 0 && t51Font === t51Font0]);

  // ---- 11.5: drill-back by edge swipe (C9) --------------------------------------------------------
  // A finger that starts in the outline's leading 20 px and first moves past the slop rightward, at
  // least twice as far across as down, is claimed as a back swipe; it follows its TOUCH events (so a
  // late pointercancel cannot kill it) and, at its end, goes back one level if it went far enough
  // (72 px, or a fifth of the outline's width) or fast enough (36 px at 0.45 px/ms) — the same
  // `goBack()` as ‹ and ⌘[, instantly, as they do.
  const drillTo = async (...ids) => {
    await wsDo(tp, "s.goHome(); s.restoreDrill(null)");
    for (const id of ids) await wsDo(tp, "s.drillIn(arg)", id);
    await tp.waitForTimeout(250);
  };
  const nav = () => wsDo(tp, "return { drill: s.drill, back: s.back.length, forward: s.forward.length }");
  const edge = await tp.evaluate(() => {
    const r = document.querySelector(".outline-scroll").getBoundingClientRect();
    return { left: r.left, y: r.top + r.height * 0.6 };
  });
  /** A rightward finger from `x0` (the outline's left + x0): `steps` moves of `dx` px, `every` ms
   * apart, each also `dy` px down, then the up 10 ms after the last. */
  const swipe = (x0, steps, dx, every, dy = 0, extra = []) =>
    fingerHold(tp, edge.left + x0, edge.y, [...Array.from({ length: steps }, (_, i) => ({ t: (i + 1) * every, do: "move", x: edge.left + x0 + (i + 1) * dx, y: edge.y + (i + 1) * dy })), { t: steps * every + 10, do: "up" }, ...extra]);
  // T60 — drilled in twice, a 120 px swipe over 150 ms from the outline's left + 8 goes back ONE
  // level, with Forward then holding the level it left.
  await unfocus(tp);
  await drillTo("n3", "n3b");
  const t60 = await swipe(8, 6, 20, 25);
  await tp.waitForTimeout(150);
  const t60Nav = await nav();
  // T61 — the same from the left + 40 (outside the zone): nothing.
  await drillTo("n3", "n3b");
  const t61 = await swipe(40, 6, 20, 25);
  await tp.waitForTimeout(150);
  const t61Nav = await nav();
  // T62 — from the left + 8, the first past-slop move (+4, +12), then mostly down: nothing, and no
  // touchmove prevented (its dx > 0, so only the 2:1 rule declines it).
  await drillTo("n3", "n3b");
  const t62 = await fingerHold(tp, edge.left + 8, edge.y, [
    { t: 25, do: "move", x: edge.left + 12, y: edge.y + 12 },
    ...[2, 3, 4, 5, 6].map((i) => ({ t: i * 25, do: "move", x: edge.left + 8 + 4 + i * 2, y: edge.y + 12 + i * 20 })),
    { t: 170, do: "up" },
  ]);
  await tp.waitForTimeout(150);
  const t62Nav = await nav();
  // T63 — 50 px rightward over 400 ms: under the distance and too slow (0.125 px/ms) — nothing.
  await drillTo("n3", "n3b");
  const t63 = await swipe(8, 10, 5, 40);
  await tp.waitForTimeout(150);
  const t63Nav = await nav();
  // T64 — with nothing to go back to (a relaunch into a drilled view: `restoreDrill`), a full swipe
  // does nothing.
  await wsDo(tp, "s.restoreDrill(arg)", "n3b");
  await tp.waitForTimeout(250);
  const t64Errors = errors.length;
  const t64 = await swipe(8, 6, 50, 25);
  await tp.waitForTimeout(150);
  const t64Nav = await nav();
  // T65 — a TAP on the depth-0 glyph's cell inside the zone still drills, once.
  await drillTo();
  const t65G = await tp.evaluate(() => {
    const row = document.querySelector('.node-row[data-node-id="n1"]');
    const g = row.querySelector(".glyph-slot").getBoundingClientRect();
    const sc = document.querySelector(".outline-scroll").getBoundingClientRect();
    return { x: sc.left + 10, y: g.top + g.height / 2, inCell: document.elementFromPoint(sc.left + 10, g.top + g.height / 2)?.closest(".glyph-slot") === row.querySelector(".glyph-slot") };
  });
  await compatPress(tp, t65G.x, t65G.y, [], true);
  await tp.waitForTimeout(250);
  const t65Nav = await nav();
  // T67 — a claimed swipe whose pointer iOS then cancels (its pan) follows its touch events: the
  // uncancelable touchmoves to +120 and the touchend still go back; one ended by a touchcancel does
  // nothing.
  await drillTo("n3", "n3b");
  const t67a = await fingerHold(tp, edge.left + 8, edge.y, [
    { t: 25, do: "move", x: edge.left + 28, y: edge.y },
    { t: 40, do: "cancel" },
    ...[2, 3, 4, 5, 6].map((i) => ({ t: 25 + i * 20, do: "move", x: edge.left + 8 + i * 20, y: edge.y + i })),
    { t: 160, do: "up" },
  ]);
  await tp.waitForTimeout(150);
  const t67aNav = await nav();
  await drillTo("n3", "n3b");
  const t67b = await fingerHold(tp, edge.left + 8, edge.y, [
    ...[1, 2, 3, 4, 5, 6].map((i) => ({ t: i * 25, do: "move", x: edge.left + 8 + i * 20, y: edge.y })),
    { t: 160, do: "touchcancel" },
  ]);
  await tp.waitForTimeout(150);
  const t67bNav = await nav();
  // T68 — the swipe stands down under a live text SELECTION in the focused editor (§4.1.3, design-p12
  // A8: the system's selection handles can sit near the leading edge; review R8 — no check failed with
  // the rule removed). Drilled in twice, n3b1's editor focused with two characters selected, a full
  // swipe from the left + 8 claims nothing, leaves the drill and keeps the selection; with the caret
  // collapsed there the same swipe goes back.
  const t68Select = (collapse) =>
    tp.evaluate((collapse) => {
      const ed = document.querySelector('.node-row[data-node-id="n3b1"] [contenteditable="true"]');
      if (!ed) return null;
      ed.focus();
      const tn = document.createTreeWalker(ed, NodeFilter.SHOW_TEXT).nextNode();
      if (!tn) return null;
      const r = document.createRange();
      r.setStart(tn, 6);
      r.setEnd(tn, collapse ? 6 : 8);
      const s = document.getSelection();
      s.removeAllRanges();
      s.addRange(r);
      return { text: s.toString(), collapsed: s.isCollapsed };
    }, collapse);
  const t68Read = () => tp.evaluate(() => ({ collapsed: document.getSelection().isCollapsed, text: document.getSelection().toString(), focused: !!document.activeElement?.isContentEditable }));
  await drillTo("n3", "n3b");
  await wsDo(tp, `s.focusNode("n3b1", "main", { type: "end" })`);
  await tp.waitForTimeout(250);
  const t68aSel = await t68Select(false);
  const t68a = await swipe(8, 6, 20, 25);
  await tp.waitForTimeout(150);
  const t68aNav = await nav();
  const t68aAfter = await t68Read();
  const t68bSel = await t68Select(true);
  const t68b = await swipe(8, 6, 20, 25);
  await tp.waitForTimeout(150);
  const t68bNav = await nav();
  await unfocus(tp);
  await drillTo();
  const claimedSwipe = (h) => h.trace.some((r) => r.claim === "swipe");
  log.t60_67 = { edge, t60: { trace: t60.trace, nav: t60Nav }, t61: { trace: t61.trace, nav: t61Nav }, t62: { flags: t62.flags, trace: t62.trace, nav: t62Nav }, t63: { trace: t63.trace, nav: t63Nav }, t64: { trace: t64.trace, nav: t64Nav }, t65: { t65G, nav: t65Nav }, t67a: { flags: t67a.flags, trace: t67a.trace, nav: t67aNav }, t67b: { trace: t67b.trace, nav: t67bNav } };
  checks.push(["touch T60: drilled in twice, a finger swiped 120 px rightward in 150 ms from the outline's left + 8 goes back ONE level (Forward then holds the level it left)", claimedSwipe(t60) && t60Nav.drill === "n3" && t60Nav.forward === 1]);
  checks.push(["touch T61: …the same swipe from the left + 40 (outside the 20 px zone) does nothing", !claimedSwipe(t61) && t61Nav.drill === "n3b"]);
  checks.push(["touch T62: a press from the left + 8 whose first past-slop move is (+4, +12), then mostly down, is no swipe: nothing, and no touchmove prevented", !claimedSwipe(t62) && t62Nav.drill === "n3b" && t62.flags.moves.length === 6 && t62.flags.moves.every((m) => !m.prevented)]);
  checks.push(["touch T63: a claimed swipe of only 50 px over 400 ms (0.125 px/ms) goes nowhere", claimedSwipe(t63) && t63Nav.drill === "n3b" && t63Nav.back === 2]);
  checks.push(["touch T64: with nothing to go back to (a relaunch into a drilled view), a full swipe changes nothing and raises no error", claimedSwipe(t64) && t64Nav.drill === "n3b" && t64Nav.back === 0 && errors.length === t64Errors]);
  checks.push(["touch T65: a finger's tap on the depth-0 glyph's cell inside the swipe zone still drills into it, once", t65G.inCell && t65Nav.drill === "n1" && t65Nav.back === 1]);
  checks.push(["touch T67: a claimed swipe whose pointer iOS then cancels follows its touch events — uncancelable touchmoves to +120 and the touchend still go back one level", claimedSwipe(t67a) && t67aNav.drill === "n3" && t67aNav.forward === 1]);
  checks.push(["touch T67: …and one ended by a touchcancel does nothing", claimedSwipe(t67b) && t67bNav.drill === "n3b"]);
  log.t68 = { t68aSel, t68aNav, t68aAfter, t68bSel, t68bNav, t68aTrace: t68a.trace, t68bTrace: t68b.trace, t68aMoves: t68a.flags.moves };
  checks.push(["touch T68: with two characters SELECTED in the focused editor, a full swipe from the outline's left + 8 claims nothing, prevents no touchmove, leaves the drill (back 2) and keeps the selection; with the caret collapsed there the same swipe goes back one level (review R8)", t68aSel?.text.length === 2 && !claimedSwipe(t68a) && t68a.flags.moves.every((m) => !m.prevented) && t68aNav.drill === "n3b" && t68aNav.back === 2 && !t68aAfter.collapsed && t68aAfter.text === t68aSel.text && t68bSel?.collapsed === true && claimedSwipe(t68b) && t68bNav.drill === "n3"]);

  // ---- 11.6: the focus pane on touch (C10) --------------------------------------------------------
  // A finger's 500 ms hold on a pane handle lifts its row (the arena's `handle` recognizer): the row
  // dimmed, the marker at once and edge auto-scroll inside the pane, all in the claim's frame and
  // only while the press still lives. The grip arms at a finger's own pointerdown (it is
  // touch-action: none, so nothing competes), its finger cell grows 11 px inward in the sidebar (the
  // top strip's keeps its 7 px: review R7, T79), a second finger or a pinch aborts it (R9, T81), a finger resizing
  // shows the desktop's hover gradient, and on mobile a release commits the width the shell is DRAWN
  // at. The pane's overflow lock is built by its own rule (D11.3: C5 built the outline's). Section
  // 16's G17 stays verbatim as the desktop guard: on the Mac a finger on the grip or a handle arms
  // nothing.
  await traceHook(pq);
  await wsDo(pq, "s.goHome(); s.restoreDrill(null)");
  await pq.waitForTimeout(250);
  const paneTop0 = () => pq.evaluate(() => (document.querySelector(".focus-pane").scrollTop = 0));
  const handleC = (id) => centreOf(pq, `.focus-row[data-id="${id}"] .focus-handle`);
  const gripAt = () =>
    pq.evaluate(() => {
      const r = document.querySelector(".focus-resize-handle").getBoundingClientRect();
      const s = document.querySelector(".focus-pane-shell").getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2, left: r.left, right: r.right, top: r.top, bottom: r.bottom, shell: { left: s.left, right: s.right, top: s.top, bottom: s.bottom, w: s.width } };
    });
  const paneMoves = (cs) => cs.filter((c) => c.cmd === "move_focus");
  const sideW = () => wsDo(pq, "return s.focusSidebarWidth");
  /** The pane's state, as page expressions for `fingerHold`'s probes. `above` is the member painted
   * just above the marker (the dragged one left out): what a drop there names as its `after`. */
  const PANE = {
    lifted: `document.querySelector(".focus-pane .focus-row.lifted")?.dataset.id ?? null`,
    dim: `(() => { const r = document.querySelector(".focus-pane .focus-row.lifted"); return r ? getComputedStyle(r).opacity : null; })()`,
    marker: `(() => { const m = document.querySelector(".focus-drop-marker"); return m ? parseFloat(m.style.top) : null; })()`,
    top: `document.querySelector(".focus-pane").scrollTop`,
    intervals: `window.__PF_QA_INTERVALS()`,
  };
  const ABOVE = (drag) =>
    `(() => { const m = document.querySelector(".focus-drop-marker"); if (!m) return null; const y = m.getBoundingClientRect().top; return [...document.querySelectorAll(".focus-pane .focus-row")].filter((r) => r.dataset.id !== "${drag}" && r.getBoundingClientRect().top < y - 1).pop()?.dataset.id ?? null; })()`;

  // T70 — a finger held on member 5's handle lifts its row in the claim's frame (dimmed to 0.35, the
  // marker shown at once); moved up three rows and released it commits ONE move_focus naming the
  // member painted just above the marker; released in place it commits nothing.
  await paneTop0();
  const h5 = await handleC("p5");
  const p2Top = await pq.evaluate(() => document.querySelector('.focus-row[data-id="p2"]').getBoundingClientRect().top);
  let n70 = await callCount(pq);
  const t70 = await fingerHold(pq, h5.x, h5.y, [
    { t: 450, do: "probe", probe: PANE },
    { t: 560, do: "probe", probe: PANE },
    { t: 600, do: "move", x: h5.x, y: (h5.y + p2Top) / 2 },
    { t: 650, do: "move", x: h5.x, y: p2Top + 3 },
    { t: 700, do: "probe", probe: { ...PANE, above: ABOVE("p5") } },
    { t: 750, do: "up" },
  ]);
  await pq.waitForTimeout(250);
  const t70Done = paneMoves(await doneSince21(pq, n70));
  const t70After = await pq.evaluate((PANE) => Object.fromEntries(Object.entries(PANE).map(([k, e]) => [k, new Function(`return (${e});`)()])), PANE);
  n70 = await callCount(pq);
  const t70Still = await fingerHold(pq, h5.x, h5.y, [{ t: 600, do: "probe", probe: PANE }, { t: 700, do: "up" }]);
  await pq.waitForTimeout(250);
  const t70StillDone = await doneSince21(pq, n70);
  log.t70 = { h5, p2Top, probes: t70.probes, flags: t70.flags, trace: t70.trace, t70Done, t70After, still: { probes: t70Still.probes, done: t70StillDone } };
  checks.push(["touch T70: a finger held 500 ms on a pane member's handle lifts it in the claim's frame — the row dimmed to 0.35 and the drop marker shown at once (neither before the claim)", t70.probes[450].lifted === null && t70.probes[450].marker === null && t70.probes[560].lifted === "p5" && t70.probes[560].dim === "0.35" && t70.probes[560].marker !== null && t70.trace.some((r) => r.claim === "handle")]);
  checks.push(["touch T70: …moved up three rows and released, ONE move_focus naming the member painted just above the marker, and the lift's dim and marker gone", t70.probes[700].above === "p1" && t70Done.length === 1 && t70Done[0].args.node === "p5" && t70Done[0].args.after === t70.probes[700].above && t70After.lifted === null && t70After.marker === null]);
  checks.push(["touch T70: …and a lift released in place commits nothing", t70Still.probes[600].lifted === "p5" && t70StillDone.length === 0]);

  // T70b — a handle lift whose press ends (its up, or a pointercancel) between the claim's timer task
  // and its frame (frames held at 450, the end at 560, released at 600) never lifts: at 700 and 1200 no
  // lifted row, no marker, no edge-scroll interval left running (the handle sits in the pane's bottom
  // 44 px band), the pane still; no move_focus; a late trace.
  const t70bTarget = await pq.evaluate(() => {
    const pane = document.querySelector(".focus-pane");
    pane.scrollTop = 0;
    const pr = pane.getBoundingClientRect();
    const handles = [...document.querySelectorAll(".focus-pane .focus-handle")];
    const yOf = (h) => {
      const r = h.getBoundingClientRect();
      return r.top + r.height / 2;
    };
    const first = handles.find((h) => yOf(h) > pr.bottom - 22);
    if (first) pane.scrollTop = yOf(first) - (pr.bottom - 22);
    const h = handles.find((h) => yOf(h) > pr.bottom - 40 && yOf(h) < pr.bottom - 6);
    if (!h) return null;
    const r = h.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: yOf(h), id: h.closest(".focus-row").dataset.id, top: pane.scrollTop, bottom: pr.bottom, scrollable: pane.scrollHeight > pane.clientHeight };
  });
  const t70bCase = async (name, end) => {
    await pq.waitForTimeout(500);
    const n = await callCount(pq);
    const iv0 = await pq.evaluate(() => window.__PF_QA_INTERVALS());
    const h = await fingerHold(pq, t70bTarget.x, t70bTarget.y, [{ t: 450, do: "freeze" }, ...end, { t: 600, do: "thaw" }, { t: 700, do: "probe", probe: PANE }, { t: 1200, do: "probe", probe: PANE }]);
    const done = paneMoves(await doneSince21(pq, n));
    const p = [h.probes[700], h.probes[1200]];
    return { name, iv0, p, done, late: h.trace.some((r) => r.claim === "late"), ok: p.every((x) => x.lifted === null && x.marker === null && x.intervals === iv0) && p[0].top === p[1].top && done.length === 0 };
  };
  const t70b = t70bTarget ? [await t70bCase("up", [{ t: 560, do: "up" }]), await t70bCase("cancel", [{ t: 560, do: "cancel" }, { t: 1300, do: "up" }])] : [];
  log.t70b = { t70bTarget, t70b };
  checks.push(["touch T70b: a handle lift whose press ends (up, or a pointercancel) before its claim's frame never lifts: no dimmed row, no marker, no edge-scroll interval left, the pane still (its handle in the bottom band), no move_focus, a late trace", !!t70bTarget && t70bTarget.scrollable && t70b.length === 2 && t70b.every((c) => c.ok && c.late)]);

  // T74 — the pane scrolls (precondition), and a held handle parked in its bottom 44 px band
  // auto-scrolls it, the marker following (a finger cannot scroll the pane mid-drag, as a trackpad
  // can on the Mac).
  await paneTop0();
  const h2 = await handleC("p2");
  const paneBox = await pq.evaluate(() => {
    const p = document.querySelector(".focus-pane");
    const r = p.getBoundingClientRect();
    return { bottom: r.bottom, scrollable: p.scrollHeight > p.clientHeight };
  });
  const t74 = await fingerHold(pq, h2.x, h2.y, [
    { t: 600, do: "move", x: h2.x, y: (h2.y + paneBox.bottom - 20) / 2 },
    { t: 650, do: "move", x: h2.x, y: paneBox.bottom - 20 },
    { t: 700, do: "probe", probe: PANE },
    { t: 2150, do: "probe", probe: PANE },
    { t: 2200, do: "cancel" },
    { t: 2250, do: "up" },
  ]);
  await pq.waitForTimeout(250);
  log.t74 = { paneBox, probes: t74.probes };
  checks.push(["touch T74: a held handle parked in the scrolling pane's bottom band auto-scrolls the pane, and the marker follows", paneBox.scrollable && t74.probes[700].lifted === "p2" && t74.probes[2150].top > t74.probes[700].top + 100 && t74.probes[2150].marker > t74.probes[700].marker]);

  // T31 (the pane's half) — the pane's overflow lock, by its own rule (built because C5 built the
  // outline's): `.focus-pane` carries `touch-held` from the handle claim's TASK (read with the frames
  // held, before its frame) to the end and not before, its clientWidth unchanged, and loses it at
  // every end — the up, a pointercancel, an abort (a second finger), the orphan rule.
  const PHELD = `document.querySelector(".focus-pane").classList.contains("touch-held")`;
  const PWIDTH = `document.querySelector(".focus-pane").clientWidth`;
  const POVER = `getComputedStyle(document.querySelector(".focus-pane")).overflowY`;
  const SECOND_FINGER = `for (const type of ["pointerdown", "pointerup"]) document.body.dispatchEvent(new PointerEvent(type, { pointerId: 8, pointerType: "touch", isPrimary: false, button: 0, buttons: type === "pointerdown" ? 1 : 0, clientX: 5, clientY: 5, bubbles: true, cancelable: true, composed: true }));`;
  const t31pRun = async (name, endSteps) => {
    await paneTop0();
    await pq.evaluate(() => (window.__PF_QA_T31 = null));
    const h = await fingerHold(pq, h5.x, h5.y, [
      { t: 430, do: "probe", probe: { held: PHELD, w: PWIDTH, over: POVER } },
      { t: 470, do: "freeze" },
      { t: 540, do: "eval", fn: `window.__PF_QA_T31 = ${PHELD};` },
      { t: 560, do: "thaw" },
      { t: 620, do: "probe", probe: { held: PHELD, w: PWIDTH, over: POVER, lifted: PANE.lifted } },
      ...endSteps,
      { t: 850, do: "probe", probe: { held: PHELD, over: POVER, lifted: PANE.lifted } },
    ]);
    await pq.waitForTimeout(200);
    return { name, before: h.probes[430], during: h.probes[620], after: h.probes[850], inTask: await pq.evaluate(() => window.__PF_QA_T31) };
  };
  const n31p = await callCount(pq);
  const t31p = [
    await t31pRun("up", [{ t: 700, do: "up" }]),
    await t31pRun("cancel", [{ t: 700, do: "cancel" }, { t: 760, do: "up" }]),
    await t31pRun("abort", [{ t: 700, do: "eval", fn: SECOND_FINGER }, { t: 760, do: "up" }]),
    await t31pRun("orphan", [{ t: 700, do: "touchend" }]),
  ];
  const t31pDone = paneMoves(await doneSince21(pq, n31p));
  log.t31p = { t31p, t31pDone };
  checks.push(["touch T31: the pane's overflow lock — .focus-pane has touch-held from a handle claim's task (before its frame), not before the claim, its overflow-y hidden while held and its clientWidth unchanged", t31p.every((r) => r.before.held === false && r.before.over === "auto" && r.inTask === true && r.during.held === true && r.during.over === "hidden" && r.during.lifted === "p5" && r.during.w === r.before.w)]);
  checks.push(["touch T31: …and loses it at every end: the up, a pointercancel, an abort (a second finger), the orphan rule (the pane scrolls again, the lift gone, nothing sent)", t31p.every((r) => r.after.held === false && r.after.over === "auto" && r.after.lifted === null) && t31pDone.length === 0]);

  // T71 — a finger on the grip resizes (`.resizing` while it moves; the width committed +80, or the
  // drawn cap if that is smaller); a finger dragging a HANDLE (no hold) arms nothing.
  await paneTop0();
  const w71 = await sideW();
  let g = await gripAt();
  let n71 = await callCount(pq);
  const t71Grip = await touchDrag(pq, g.x, g.y, 80, 0, `document.querySelector(".focus-pane-shell").className`);
  await pq.waitForTimeout(250);
  const t71W = await sideW();
  const cap71 = await pq.evaluate(() => Math.max(180, window.innerWidth - 420));
  const h3 = await handleC("p3");
  const t71Handle = await touchDrag(pq, h3.x, h3.y, 0, -60, `!!document.querySelector(".focus-drop-marker") || !!document.querySelector(".focus-pane .focus-row.lifted")`);
  await pq.waitForTimeout(250);
  const t71Done = paneMoves(await doneSince21(pq, n71));
  log.t71 = { w71, t71Grip, t71W, cap71, t71Handle, t71Done };
  checks.push(["touch T71: a finger dragging the pane's grip resizes it — .resizing while it moves, the width committed +80 (or the drawn cap)", /focus-resize-handle/.test(t71Grip.target) && /resizing/.test(t71Grip.seen) && t71W === Math.min(w71 + 80, cap71)]);
  checks.push(["touch T71: …and a finger dragging a handle with no hold arms nothing — no marker, no lifted row, no move_focus", /focus-handle/.test(t71Handle.target) && t71Handle.seen === false && t71Done.length === 0]);

  // T73 — at 1024 px wide a grip drag of +500 commits the width the shell is DRAWN at — the mobile
  // cap, max(180, 1024 − 420) = 604 — not the dragged one (Phase 2's accepted edge, fixed).
  await wsDo(pq, "s.setFocusSidebarWidth(280)");
  await pq.waitForTimeout(300);
  g = await gripAt();
  const t73 = await touchDrag(pq, g.x, g.y, 500, 0, `document.querySelector(".focus-pane-shell").getBoundingClientRect().width`);
  await pq.waitForTimeout(250);
  const t73W = await sideW();
  log.t73 = { t73, t73W, inner: await pq.evaluate(() => window.innerWidth) };
  checks.push(["touch T73: at 1024 px wide a grip drag of +500 commits the shell's DRAWN width, the mobile cap max(180, 1024 − 420) = 604", Math.round(t73.seen) === 604 && t73W === 604]);
  await wsDo(pq, "s.setFocusSidebarWidth(280)");
  await pq.waitForTimeout(300);

  // T77 — while a finger resizes, the grip shows the desktop's hover gradient; none once it ends; and
  // none after a still finger TAP on the grip (its sticky :hover neutralised in finger mode).
  g = await gripAt();
  const GRIP_BG = `getComputedStyle(document.querySelector(".focus-resize-handle")).backgroundImage`;
  const t77During = await touchDrag(pq, g.x, g.y, 20, 0, GRIP_BG);
  await pq.waitForTimeout(250);
  const t77After = await pq.evaluate((e) => new Function(`return (${e});`)(), GRIP_BG);
  g = await gripAt();
  const w77 = await sideW();
  await tap(pq, g.x, g.y);
  await pq.waitForTimeout(350);
  const t77Tap = await pq.evaluate((e) => ({ bg: new Function(`return (${e});`)(), hover: document.querySelector(".focus-resize-handle").matches(":hover"), resizing: document.querySelector(".focus-pane-shell").classList.contains("resizing") }), GRIP_BG);
  const w77Tap = await sideW();
  log.t77 = { t77During, t77After, t77Tap, w77, w77Tap };
  checks.push(["touch T77: a finger resizing shows the grip's hover gradient; none once it ends; and none after a still finger tap on the grip (its sticky hover neutralised), which commits the width unchanged", /linear-gradient/.test(t77During.seen) && t77After === "none" && t77Tap.bg === "none" && t77Tap.hover === true && !t77Tap.resizing && w77Tap === w77]);

  // T78 — a MOVED finger resize gets no compat mousedown to take its press mark, so its session
  // forgets the mark 400 ms after it ends: a compat-only (mouse-path) grip drag 450 ms later resizes.
  g = await gripAt();
  const w78a = await sideW();
  await touchDrag(pq, g.x, g.y, 40, 0);
  await pq.waitForTimeout(450);
  const w78b = await sideW();
  g = await gripAt();
  await compatPress(pq, g.x, g.y, [[g.x + 10, g.y], [g.x + 30, g.y]]);
  await pq.waitForTimeout(250);
  const w78c = await sideW();
  log.t78 = { w78a, w78b, w78c };
  checks.push(["touch T78: a moved finger resize does not strand the grip's press mark — a compat-only grip drag 450 ms later resizes (+30 committed)", w78b === w78a + 40 && w78c === w78b + 30]);
  await wsDo(pq, "s.setFocusSidebarWidth(280)");
  await pq.waitForTimeout(300);

  // T81 — a finger's grip resize is aborted by a SECOND finger or a PINCH, as every claimed press is
  // (principle 5; review R9: the grip arms outside the arena, so neither reached it, and a pinch whose
  // first finger landed on the pane's edge resized the pane while the text scaled). A finger on the
  // grip moved +30, then (a) a second touch pointerdown on an outline row or (b) a `gesturestart`;
  // then the first finger moves on to +80 and lifts. At once `.resizing` is gone and the shell is put
  // back (the sidebar's width var, or the strip's content-fit rendering); nothing is committed; the
  // arena traced the cancel. In both docks (the strip at 600 px wide).
  const t81Run = (dock, how) =>
    pq.evaluate(
      async ({ dock, how }) => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        const shell = document.querySelector(".focus-pane-shell");
        const grip = document.querySelector(".focus-resize-handle");
        const gb = grip.getBoundingClientRect();
        const [x0, y0] = [gb.left + gb.width / 2, gb.top + gb.height / 2];
        const [dx, dy] = dock === "sidebar" ? [1, 0] : [0, 1];
        const pe = (target, type, id, x, y) =>
          target.dispatchEvent(new PointerEvent(type, { pointerId: id, pointerType: "touch", isPrimary: id === 7, button: type === "pointermove" ? -1 : 0, buttons: type === "pointerup" ? 0 : 1, clientX: x, clientY: y, bubbles: true, cancelable: true, composed: true }));
        const look = () => ({ resizing: shell.classList.contains("resizing"), fixed: shell.classList.contains("fixed-top"), widthVar: shell.style.getPropertyValue("--focus-sidebar-width"), heightVar: shell.style.getPropertyValue("--focus-top-height") });
        const t0 = window.__PF_QA_TT.length;
        const rest = look();
        pe(grip, "pointerdown", 7, x0, y0);
        await wait(30);
        pe(window, "pointermove", 7, x0 + 30 * dx, y0 + 30 * dy);
        await wait(30);
        const moved = look();
        const o = document.querySelector('.node-row[data-node-id="o1"] .editor-hug').getBoundingClientRect();
        if (how === "second") pe(document.elementFromPoint(o.left + 20, o.top + 6), "pointerdown", 8, o.left + 20, o.top + 6);
        else window.dispatchEvent(new Event("gesturestart"));
        await wait(30);
        const cancelled = look();
        pe(window, "pointermove", 7, x0 + 80 * dx, y0 + 80 * dy);
        await wait(30);
        const later = look();
        pe(window, "pointerup", 7, x0 + 80 * dx, y0 + 80 * dy);
        if (how === "second") pe(window, "pointerup", 8, o.left + 20, o.top + 6);
        else window.dispatchEvent(new Event("gestureend"));
        await wait(100);
        return { rest, moved, cancelled, later, trace: window.__PF_QA_TT.slice(t0).filter((t) => t.id === 7) };
      },
      { dock, how },
    );
  const t81 = [];
  for (const dock of ["sidebar", "top"]) {
    if (dock === "top") {
      await pq.setViewportSize({ width: 600, height: 1366 });
      await pq.waitForTimeout(700);
    }
    for (const how of ["second", "pinch"]) {
      const before = await wsDo(pq, "return { w: s.focusSidebarWidth, h: s.focusTopHeight }");
      const n = await callCount(pq);
      const r = await t81Run(dock, how);
      await pq.waitForTimeout(250);
      t81.push({ dock, how, ...r, before, after: await wsDo(pq, "return { w: s.focusSidebarWidth, h: s.focusTopHeight }"), done: await doneSince21(pq, n) });
    }
  }
  await pq.setViewportSize({ width: 1024, height: 1366 });
  await pq.waitForTimeout(700);
  log.t81 = t81;
  const t81Ok = (r) =>
    r.moved.resizing && !r.cancelled.resizing && !r.later.resizing && r.after.w === r.before.w && r.after.h === r.before.h && r.done.length === 0 &&
    (r.dock === "sidebar" ? r.cancelled.widthVar === r.rest.widthVar && r.later.widthVar === r.rest.widthVar : !r.cancelled.fixed && r.cancelled.heightVar === r.rest.heightVar && r.later.heightVar === r.rest.heightVar) &&
    r.trace.some((t) => t.claim === "cancel" && t.reason === (r.how === "second" ? "second-pointer" : "pinch") && t.type === "outside");
  checks.push(["touch T81: a finger's grip resize is aborted by a second finger's pointerdown and by a gesturestart, in the sidebar and the top strip — `.resizing` gone at once, the shell put back, the first finger's further moves and lift commit nothing, the cancel traced (review R9)", t81.length === 4 && t81.every(t81Ok)]);

  // T72 + T40's grip — the grip's finger cell: in the sidebar its 7 px strip grown 11 px inward over
  // the pane's right padding, the full length of the edge; the top strip's (a window under 700 px
  // wide) stays its 7 px — its 18 px is bottom padding a scrolling strip carries at the END of its
  // content, so an inward cell would cover the member drawn at the visible bottom edge (review R7).
  const GRIP_SIDE = `({ l: r.right - 18, t: r.top, r: r.right, b: r.bottom })`;
  const GRIP_STRIP = `({ l: r.left, t: r.bottom - 7, r: r.right, b: r.bottom })`;
  const onGrip = (x, y) => pq.evaluate(({ x, y }) => !!document.elementFromPoint(x, y)?.closest(".focus-resize-handle"), { x, y });
  g = await gripAt();
  const t72Side = { dock: await pq.evaluate(() => document.querySelector(".app-body").classList.contains("sidebar")), at17: await onGrip(g.shell.right - 17, g.y), at1: await onGrip(g.shell.right - 1, g.y), at19: await onGrip(g.shell.right - 19, g.y) };
  const t40GripSide = await cellRead(pq, ".focus-resize-handle", 0, GRIP_SIDE);
  await pq.setViewportSize({ width: 600, height: 1366 });
  await pq.waitForTimeout(700);
  g = await gripAt();
  const gx = (g.shell.left + g.shell.right) / 2;
  const t72Strip = { dock: await pq.evaluate(() => !document.querySelector(".app-body").classList.contains("sidebar")), at6: await onGrip(gx, g.shell.bottom - 6), at1: await onGrip(gx, g.shell.bottom - 1), at8: await onGrip(gx, g.shell.bottom - 8), at17: await onGrip(gx, g.shell.bottom - 17) };
  const t40GripStrip = await cellRead(pq, ".focus-resize-handle", 0, GRIP_STRIP);
  // T79 — the partition holds in an OVERFLOWING strip (twenty members at 600 px wide, its 60 % cap):
  // a member's stage segment, disc and handle scrolled so each one's centre sits 12 px above the
  // strip's bottom edge (the band an 11 px inward cell would cover) — a hit there, and 9 px above the
  // edge, is that control, never the grip. Review R7: a tap on a segment's lower half there armed a
  // grip resize and turned the content-fit strip into a fixed height.
  const t79 = await pq.evaluate(() => {
    const shell = document.querySelector(".focus-pane-shell");
    const pane = shell.querySelector(".focus-pane");
    const out = { overflows: pane.scrollHeight > pane.clientHeight + 40, hits: [] };
    // A member low enough that bringing it to the edge scrolls DOWN (at scrollTop 0 the middle ones
    // already sit near the edge and could not be raised).
    const rows = [...pane.querySelectorAll(".focus-row")];
    const row = rows[rows.length - 5];
    const controls = [
      ["segment", row.querySelectorAll(".focus-stage")[1]],
      ["disc", row.querySelector(".focus-index")],
      ["handle", row.querySelector(".focus-handle")],
    ];
    for (const [name, el] of controls) {
      if (!el) {
        out.hits.push({ name, missing: true });
        continue;
      }
      const edge = shell.getBoundingClientRect().bottom;
      const r0 = el.getBoundingClientRect();
      pane.scrollTop += r0.top + r0.height / 2 - (edge - 12);
      const r = el.getBoundingClientRect();
      const x = r.left + r.width / 2;
      const at = (y) => {
        const h = document.elementFromPoint(x, y);
        return { mine: !!h && (h === el || el.contains(h)), grip: !!h?.closest(".focus-resize-handle") };
      };
      out.hits.push({ name, centreAt: +(edge - (r.top + r.height / 2)).toFixed(2), at12: at(edge - 12), at9: at(edge - 9) });
    }
    pane.scrollTop = 0;
    return out;
  });
  // T80 — iOS's tap approximation from the outline's background just under the strip (its top inset,
  // 0–8 px below the strip's bottom edge): the walk starts at the outline (a tap region of its own),
  // so the probes up into the strip — its grip, its last visible member — are never taken; the tap
  // stays in the outline (review R10). The model is FrameIOS.mm's (`iosTapTarget`).
  const t80 = [];
  for (const off of [0, 2, 4, 6, 8]) {
    const st = await pq.evaluate(() => document.querySelector(".focus-pane-shell").getBoundingClientRect().bottom);
    const y = st + off;
    const hit = await pq.evaluate(({ x, y }) => !!document.elementFromPoint(x, y)?.closest(".outline-scroll"), { x: gx, y });
    t80.push({ off, inOutline: hit, target: await iosTapTarget(pq, gx, y) });
  }
  // …and Playwright's own WebKit, whose touch adjustment re-aims a trusted tap's compat events too
  // (not iOS's algorithm, but it moved these taps onto the grip until the outline was a tap region,
  // and the strip went from content-fit to a fixed height): a trusted tap 2, 4 and 6 px under the
  // strip sends its mousedown and click to the outline, and the strip stays "auto".
  const t80Real = [];
  for (const off of [2, 4, 6]) {
    const y = (await pq.evaluate(() => document.querySelector(".focus-pane-shell").getBoundingClientRect().bottom)) + off;
    const h0 = await wsDo(pq, "return s.focusTopHeight");
    await pq.evaluate(() => {
      window.__PF_QA_T80 = [];
      window.__PF_QA_T80_REC = (e) => window.__PF_QA_T80.push({ type: e.type, inOutline: !!e.target.closest?.(".outline-scroll"), cls: String(e.target.className?.baseVal ?? e.target.className ?? e.target.tagName) });
      for (const t of ["mousedown", "click"]) window.addEventListener(t, window.__PF_QA_T80_REC, true);
    });
    await tap(pq, gx, y);
    await pq.waitForTimeout(400);
    const ev = await pq.evaluate(() => {
      for (const t of ["mousedown", "click"]) window.removeEventListener(t, window.__PF_QA_T80_REC, true);
      return window.__PF_QA_T80;
    });
    t80Real.push({ off, ev, h0, h1: await wsDo(pq, "return s.focusTopHeight") });
  }
  await pq.setViewportSize({ width: 1024, height: 1366 });
  await pq.waitForTimeout(700);
  log.t72 = { t72Side, t72Strip, t40GripSide, t40GripStrip, t79, t80, t80Real };
  checks.push(["touch T72: the grip's finger cell — in the sidebar dock a hit 17 px and 1 px inside the shell's right edge is the grip (19 px is not); in the top strip (a 600 px window) the 7 px strip alone: 1 and 6 px inside its bottom edge are the grip, 8 and 17 px are not (review R7)", t72Side.dock && t72Side.at17 && t72Side.at1 && !t72Side.at19 && t72Strip.dock && t72Strip.at6 && t72Strip.at1 && !t72Strip.at8 && !t72Strip.at17]);
  checks.push(["touch T40: …and the grip's cell is its 7 px strip grown 11 px inward over the full edge in the sidebar, its 7 px strip alone in the top strip — a hit just inside each corner is the grip, just outside each edge is not", [t40GripSide, t40GripStrip].every((c) => c?.has && cellOk(c))]);
  checks.push(["touch T79: in an OVERFLOWING top strip a member's stage segment, disc and handle scrolled to 12 px above the strip's bottom edge are hit there and 9 px above it — never the grip (review R7: the cells are a partition)", t79.overflows && t79.hits.length === 3 && t79.hits.every((h) => !h.missing && Math.abs(h.centreAt - 12) <= 1 && h.at12.mine && !h.at12.grip && h.at9.mine && !h.at9.grip)]);
  checks.push(["touch T80: iOS's tap in the outline's background 0–8 px under the top strip stays in the outline — never re-aimed onto the grip or a strip member (review R10: the outline is a tap region)", t80.every((t) => t.inOutline && !!t.target && !/focus-/.test(t.target.cls) && !/focus-/.test(t.target.el ?? ""))]);
  checks.push(["touch T80: …and a trusted tap 2, 4 and 6 px under the strip (Playwright's own touch adjustment) sends its mousedown and click into the outline, and the strip stays content-fit (it became a fixed 793 px on the grip's compat press)", t80Real.every((t) => t.ev.length === 2 && t.ev.every((e) => e.inOutline) && t.h0 === "auto" && t.h1 === "auto")]);

  // T75 — the pane's taps are unchanged: a finger tap on a stage segment sets that stage (one
  // set_stage), and on a disc toggles its row's stage bar.
  await paneTop0();
  const seg = await pq.evaluate(() => {
    const row = document.querySelector('.focus-row[data-id="p1"]');
    const b = [...row.querySelectorAll(".focus-stage")].find((x) => !x.classList.contains("current"));
    const r = b.getBoundingClientRect();
    const d = row.querySelector(".focus-index").getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, disc: { x: d.left + d.width / 2, y: d.top + d.height / 2 }, open: !!row.querySelector(".focus-stages-drawer.open") };
  });
  const n75 = await callCount(pq);
  await compatPress(pq, seg.x, seg.y, [], true);
  await pq.waitForTimeout(250);
  const t75Stage = (await doneSince21(pq, n75)).filter((c) => c.cmd === "set_stage");
  await compatPress(pq, seg.disc.x, seg.disc.y, [], true);
  await pq.waitForTimeout(400);
  const t75Open = await pq.evaluate(() => !!document.querySelector('.focus-row[data-id="p1"] .focus-stages-drawer.open'));
  await compatPress(pq, seg.disc.x, seg.disc.y, [], true);
  await pq.waitForTimeout(400);
  log.t75 = { seg, t75Stage, t75Open };
  checks.push(["touch T75: a finger tap on a pane stage segment sets that stage (one set_stage), and one on its disc toggles the row's stage bar", t75Stage.length === 1 && t75Stage[0].args.node === "p1" && seg.open === true && t75Open === false]);

  // T66 — the sidebar's grip and the outline's back swipe never share a pixel: a finger dragged from
  // the shell's last 10 px (the grip's cell) resizes and leaves the drill alone; a swipe from the
  // outline's left + 8 then goes back one level.
  await wsDo(pq, "s.goHome(); s.restoreDrill(null); s.drillIn(arg)", "o1");
  await pq.waitForTimeout(300);
  const d66 = await wsDo(pq, "return { drill: s.drill, back: s.back.length }");
  g = await gripAt();
  const w66 = await sideW();
  const t66Grip = await touchDrag(pq, g.shell.right - 10, g.y, 40, 0, `document.querySelector(".focus-pane-shell").className`);
  await pq.waitForTimeout(300);
  const w66b = await sideW();
  const d66b = await wsDo(pq, "return { drill: s.drill, back: s.back.length }");
  const oe = await pq.evaluate(() => {
    const r = document.querySelector(".outline-scroll").getBoundingClientRect();
    return { left: r.left, y: r.top + r.height * 0.5 };
  });
  const t66Swipe = await fingerHold(pq, oe.left + 8, oe.y, [...Array.from({ length: 6 }, (_, i) => ({ t: (i + 1) * 25, do: "move", x: oe.left + 8 + (i + 1) * 20, y: oe.y })), { t: 160, do: "up" }]);
  await pq.waitForTimeout(250);
  const d66c = await wsDo(pq, "return { drill: s.drill, back: s.back.length }");
  await wsDo(pq, "s.setFocusSidebarWidth(280); s.goHome(); s.restoreDrill(null)");
  await pq.waitForTimeout(300);
  log.t66 = { d66, w66, t66Grip, w66b, d66b, oe, swipeTrace: t66Swipe.trace, d66c };
  checks.push(["touch T66: in the sidebar dock a finger dragged from the shell's last 10 px resizes the pane and leaves the drill alone; a swipe from the outline's left + 8 then goes back one level", d66.drill === "o1" && /focus-resize-handle/.test(t66Grip.target) && /resizing/.test(t66Grip.seen) && w66b === w66 + 40 && d66b.drill === "o1" && t66Swipe.trace.some((r) => r.claim === "swipe") && d66c.drill === null]);

  // ---- the haptic (C11) -----------------------------------------------------------------------------
  // H1 — a finger's LIFT asks native code for exactly one haptic tick (`haptic_lift`, from the claim's
  // frame through `claim.lifted()`): a glyph's, a pane handle's. A tap, the long-press menu, a swipe,
  // and a lift whose press ended before its frame (T20b's and T70b's up shapes) ask for none. The
  // tick is counted on its own (`haptics`), never as something the gesture sent.
  const hapticRun = async (pg, run) => {
    const n = await callCount(pg);
    const h = await run();
    await pg.waitForTimeout(250);
    return { n: await haptics(pg, n), h };
  };
  await unfocus(tp);
  await closeMenu(tp);
  await drillTo();
  const h1G = await glyphAt(tp, "n4");
  const h1Text = await textOf(tp, "After the nested divider");
  const GHOST = `!!document.querySelector(".drag-ghost")`;
  const h1 = {
    glyph: await hapticRun(tp, () => fingerHold(tp, h1G.x, h1G.y, [{ t: 600, do: "probe", probe: { ghost: GHOST } }, { t: 650, do: "up" }])),
  };
  await homeIfDrilled(tp);
  await paneTop0();
  h1.handle = await hapticRun(pq, () => fingerHold(pq, h5.x, h5.y, [{ t: 600, do: "probe", probe: PANE }, { t: 650, do: "up" }]));
  h1.tap = await hapticRun(tp, () => fingerHold(tp, h1Text.x, h1Text.y, [{ t: 80, do: "up" }]));
  h1.menu = await hapticRun(tp, () => fingerHold(tp, h1Text.x, h1Text.y, [{ t: 650, do: "probe", probe: { menu: MENU } }, { t: 700, do: "up" }]));
  await closeMenu(tp);
  await drillTo("n3", "n3b");
  h1.swipe = await hapticRun(tp, () => swipe(8, 6, 20, 25));
  h1.swipeNav = await nav();
  await drillTo();
  await tp.waitForTimeout(450);
  h1.lateGlyph = await hapticRun(tp, () => fingerHold(tp, h1G.x, h1G.y, [{ t: 450, do: "freeze" }, { t: 560, do: "up" }, { t: 600, do: "thaw" }, { t: 700, do: "probe", probe: { ghost: GHOST } }]));
  await homeIfDrilled(tp);
  await pq.waitForTimeout(450);
  h1.lateHandle = await hapticRun(pq, () => fingerHold(pq, h5.x, h5.y, [{ t: 450, do: "freeze" }, { t: 560, do: "up" }, { t: 600, do: "thaw" }, { t: 700, do: "probe", probe: PANE }]));
  const lateOf = (r) => r.h.trace.some((t) => t.claim === "late");
  log.h1 = Object.fromEntries(Object.entries(h1).map(([k, v]) => [k, v?.h ? { n: v.n, probes: v.h.probes, trace: v.h.trace } : v]));
  checks.push(["touch H1: a glyph's lift and a pane handle's lift each ask for exactly ONE haptic tick (haptic_lift)", h1.glyph.h.probes[600].ghost === true && h1.glyph.n === 1 && h1.handle.h.probes[600].lifted === "p5" && h1.handle.n === 1]);
  checks.push(["touch H1: …and a tap, the long-press menu, a back swipe, and a lift whose press ended before its claim's frame (a glyph's, a handle's) ask for none", h1.tap.n === 0 && h1.menu.h.probes[650].menu === true && h1.menu.n === 0 && h1.swipe.h.trace.some((t) => t.claim === "swipe") && h1.swipeNav.drill === "n3" && h1.swipe.n === 0 && lateOf(h1.lateGlyph) && h1.lateGlyph.h.probes[700].ghost === false && h1.lateGlyph.n === 0 && lateOf(h1.lateHandle) && h1.lateHandle.h.probes[700].lifted === null && h1.lateHandle.n === 0]);
  await closeMenu(tp);
  await drillTo();

  // ---- gate 4 · G4-3 (a): the focused row's + and zoom take a finger's tap while it is edited ----
  // On the iPad (gate 4, item 10) a finger's tap on the focused row's + or zoom never acted: the
  // compat mousedown was not prevented, so its focus steal blurred the editor, the row lost focus,
  // its controls (shown only on the focused row for a finger, Phase 11.1) hid, and the mouseup and
  // click landed on the row behind. Playwright's trusted tap gives the device's sequence exactly
  // (mousedown on the button, mouseup on .tap-trailing, click on .firstline, nothing done). Now
  // both prevent their mousedown on mobile, as ⋯ does: the click reaches the button. + inserts —
  // the store's answer in a LATER task, as the real IPC's — and its new row takes the caret
  // straight from the old one, which never stops being the active element until then (what keeps
  // iOS's keyboard up: focus moved inside one task, as Enter's new row moves it); zoom drills.
  // The desktop's + still defocuses at its mousedown and still adds (its DOM has no handler).
  const G4A_NEW = node("g4new", null, 4096, "", "bulletPoint");
  const g4aRecord = (pg) =>
    pg.evaluate(() => {
      const name = (t) => {
        const el = t?.nodeType === 1 ? t : t?.parentElement;
        const btn = el?.closest?.("button");
        if (btn) return btn.getAttribute("aria-label") ?? btn.className;
        const c = el?.closest?.(".tap-trailing, .firstline, .editor-hug, .node-row");
        return c ? String(c.className).split(" ")[0] : (el?.tagName ?? null);
      };
      const editing = () => {
        const a = document.activeElement;
        return a?.isContentEditable ? (a.closest(".node-row")?.dataset.nodeId ?? "?") : null;
      };
      window.__PF_G4A = [];
      // Bubble on the window: after React's root listener, so `prevented` is what the app did.
      window.addEventListener("mousedown", (e) => window.__PF_G4A.push({ t: "mousedown", on: name(e.target), prevented: e.defaultPrevented }), false);
      window.addEventListener("mouseup", (e) => window.__PF_G4A.push({ t: "mouseup", on: name(e.target), editing: editing() }), true);
      window.addEventListener("click", (e) => window.__PF_G4A.push({ t: "click", on: name(e.target), editing: editing() }), true);
      // Every moment focus left an editor for NOTHING (body): the stranded focus iOS drops its
      // keyboard for. A focus moved editor to editor inside one task never shows here.
      window.__PF_G4A_BARE = 0;
      document.addEventListener("focusout", (e) => {
        if (e.target?.isContentEditable) queueMicrotask(() => setTimeout(() => {
          const a = document.activeElement;
          if (!a || a === document.body || !a.isContentEditable) window.__PF_G4A_BARE += 1;
        }, 0));
      }, true);
    });
  const g4aTap = async (pg, focusId, sel) => {
    await wsDo(pg, `s.focusNode("${focusId}", "main", { type: "end" })`);
    await pg.waitForTimeout(300);
    const before = await caretState(pg);
    const at = await centreOf(pg, `${rowSel(focusId)} ${sel}`);
    const n = await callCount(pg);
    await pg.evaluate(() => {
      window.__PF_G4A.length = 0;
      window.__PF_G4A_BARE = 0;
    });
    await tap(pg, at.x, at.y);
    await pg.waitForTimeout(500);
    return {
      before,
      at,
      ev: await pg.evaluate(() => window.__PF_G4A.slice()),
      bare: await pg.evaluate(() => window.__PF_G4A_BARE),
      done: (await doneSince21(pg, n)).map((c) => ({ cmd: c.cmd, node: c.args?.node ?? null })),
      caret: await caretState(pg),
      ws: await wsDo(pg, "return { focus: s.focusId, drill: s.drill }"),
      finger: await pg.evaluate(() => "finger" in document.documentElement.dataset),
    };
  };
  const ga = await touchPage(SNAPSHOT);
  await ga.evaluate((n) => {
    window.__PF_QA_ASYNC_IPC = true;
    window.__PF_QA_ANSWER = (cmd, args) => {
      if (cmd !== "insert_new_node_relative" || args.node !== "n4") return undefined;
      window.__PF_QA_DELTA([{ type: "upsert", node: n }]);
      return { newNode: n.id, expand: [], moved: false };
    };
  }, G4A_NEW);
  await g4aRecord(ga);
  const g4aAdd = await g4aTap(ga, "n4", ".row-action-add");
  await wsDo(ga, "s.clearFocus()");
  await ga.waitForTimeout(200);
  const g4aZoom = await g4aTap(ga, "n1", '.row-action[aria-label="Zoom in"]');
  await wsDo(ga, "s.clearFocus(); if (s.drill) s.goBack();");
  await ga.close();
  // The desktop's control: hover reveals the cluster, a mouse click on + — its mousedown is NOT
  // prevented (the Mac's defocus), the editor has blurred by its mouseup, and + still adds.
  const gd = await listenerPage(NODES, WIN({ fontSize: 14 }));
  await g4aRecord(gd);
  await wsDo(gd, `s.focusNode("n4", "main", { type: "end" })`);
  await gd.waitForTimeout(300);
  const gdBefore = await caretState(gd);
  const gdAt = await centreOf(gd, `${rowSel("n4")} .row-action-add`);
  await gd.mouse.move(gdAt.x - 30, gdAt.y);
  await gd.mouse.move(gdAt.x, gdAt.y);
  await gd.waitForTimeout(200);
  const gdN = await callCount(gd);
  await gd.mouse.click(gdAt.x, gdAt.y);
  await gd.waitForTimeout(300);
  const g4aDesk = { before: gdBefore, ev: await gd.evaluate(() => window.__PF_G4A.slice()), done: (await doneSince21(gd, gdN)).map((c) => ({ cmd: c.cmd, node: c.args?.node ?? null })) };
  await gd.close();
  log.g4a = { g4aAdd, g4aZoom, g4aDesk };
  const g4aEv = (r, t) => r.ev.find((e) => e.t === t) ?? {};
  checks.push(["touch G4-3a: a finger's tap on the FOCUSED row's + while it is edited acts — its compat mousedown prevented, the mouseup and click on the + with the editor still live, one insert_new_node_relative for that row, and the new row then holds the caret; the editor was never left with nothing focused (the soft keyboard's condition)", g4aAdd.finger && g4aAdd.before.id === "n4" && g4aEv(g4aAdd, "mousedown").on === "Add node" && g4aEv(g4aAdd, "mousedown").prevented === true && g4aEv(g4aAdd, "mouseup").on === "Add node" && g4aEv(g4aAdd, "mouseup").editing === "n4" && g4aEv(g4aAdd, "click").on === "Add node" && g4aAdd.done.filter((c) => c.cmd === "insert_new_node_relative" && c.node === "n4").length === 1 && g4aAdd.ws.focus === "g4new" && g4aAdd.caret.id === "g4new" && g4aAdd.bare === 0]);
  checks.push(["touch G4-3a: …and its zoom drills into that row (mousedown prevented, the click on Zoom in with the editor still live), as the Mac's click does", g4aZoom.finger && g4aZoom.before.id === "n1" && g4aEv(g4aZoom, "mousedown").on === "Zoom in" && g4aEv(g4aZoom, "mousedown").prevented === true && g4aEv(g4aZoom, "click").on === "Zoom in" && g4aEv(g4aZoom, "click").editing === "n1" && g4aZoom.ws.drill === "n1"]);
  checks.push(["touch G4-3a (desktop): the Mac's + is as it was — its mousedown not prevented, the editor blurred by the mouseup (the defocus), and the click still adds", g4aDesk.before.id === "n4" && g4aEv(g4aDesk, "mousedown").on === "Add node" && g4aEv(g4aDesk, "mousedown").prevented === false && g4aEv(g4aDesk, "mouseup").editing === null && g4aEv(g4aDesk, "click").on === "Add node" && g4aDesk.done.some((c) => c.cmd === "insert_new_node_relative" && c.node === "n4")]);

  log.guards = { t6: { t6Fp, t6D, t6DFocused }, t23, t76, td1: { flags: td1.hold.flags, menus: td1.menus }, td2: td2.hold.flags, td3: { td3Before, td3After }, t13D, t14D, t43: { t43Fp, t43Xp }, t44: { t44Fp, t44Xp }, t45: { t45Fp, t45Xp } };

  return { checks, log, pages: { tp, fp, D, pq }, helpers: { fingerHold, tap, restamp, unstamp, slow, cellOf, probe, iosTapTarget, doneSince21, haptics, callsSince, pngLuma } };
})();
const touchChecks = touch.checks;

// ---- 22. Touch, part 2 (Phase 12): the soft keyboard ----------------------------------------
// design-p12 §6.3. Its own tree, SNAPSHOT_P12: the S1 rows at the top (a COLLAPSED parent, then
// three sibling bullets, a prompt and one more bullet) and, LAST in the outline, the `p12` root
// with its forty children `p12-0` … `p12-39` (the soft-keyboard checks' bottom rows). Its pages:
// `dp`, the desktop control page, and `kp`, the mobile shell WITH a touchscreen (Phase 11's
// `hasTouch` option of `shellPage`; the spec's `{touch: true}`). Each Phase 12 commit adds its own
// checks here; what holds on the code before Phase 12 lands first (22a, C1): S1 — the selection
// keys' invokes, arguments, selection and caret after, pinned BEFORE C6 extracts them into
// controller.ts — U1, the TopBar's buttons on both pages, and U7a, the two narrow TopBar stagings
// U7 will rely on, seen green on the old code. The section's stub answers `merge_into_prompt` with
// its head (`__PF_QA_ANSWER`) and stages the fold's delta, section 8's pattern, so a fold's `.then`
// runs as in the app.
const kbd = await (async () => {
  const checks = [];
  const log = {};
  const P12_NODES = [
    node("s1-prev", null, 0, "S1 previous sibling", "bulletPoint"),
    node("s1-prev-a", "s1-prev", 0, "S1 previous child", "bulletPoint"),
    node("s1-a", null, 1024, "S1 row A", "bulletPoint"),
    node("s1-b", null, 2048, "S1 row B", "bulletPoint"),
    node("s1-c", null, 3072, "S1 row C", "bulletPoint"),
    node("s1-d", null, 4096, "S1 a prompt", "promptDraft"),
    node("s1-e", null, 5120, "S1 row E", "bulletPoint"),
    node("p12", null, 6144, "p12", "bulletPoint"),
    ...Array.from({ length: 40 }, (_, i) =>
      i === 38
        ? node("p12-38", "p12", i * 1024, "# p12-38\nplain a\nplain b", "promptDraft")
        : node(`p12-${i}`, "p12", i * 1024, `p12-${i}`, "bulletPoint", i === 5 ? { isHighlighted: true } : {}),
    ),
    // 22b: `p12-35` is a parent (A8's slow collapse), `p12-38` a markdown prompt (A2's Enter), `p12-5`
    // pinned to the focus pane (A5's strip has a member).
    node("p12-35a", "p12-35", 0, "p12-35a", "bulletPoint"),
    node("p12-35b", "p12-35", 1024, "p12-35b", "bulletPoint"),
  ];
  const SNAPSHOT_P12 = { rev: 1, nodes: P12_NODES, canUndo: false, canRedo: false };
  /** Every section-22 page's init: the clipboard recorded, `merge_into_prompt` answered with its
   * head (the first id), and each invoke's window state at the moment it is sent (`__PF_QA_AT`):
   * the collapsed set and the held-visible set, read from the app's own module. */
  const KB_INIT = () => {
    // The app's OWN module instance of a path (section 19's helper): after a dev-server update the
    // app imports it with a timestamp query, and a bare `import()` would get a second, idle copy.
    window.__PF_APP_IMPORT = (path) => {
      const hit = performance
        .getEntriesByType("resource")
        .map((e) => e.name)
        .filter((n) => new URL(n).pathname === path)
        .pop();
      return import(hit ?? path);
    };
    window.__PF_QA_CLIP = [];
    const clip = { writeText: (text) => (window.__PF_QA_CLIP.push({ text, inClick: window.event?.type === "click" }), Promise.resolve()) };
    Object.defineProperty(navigator, "clipboard", { value: clip, configurable: true });
    window.__PF_QA_ANSWER = (cmd, args) => (cmd === "merge_into_prompt" ? { newNode: args.ids[0], expand: [], moved: false } : undefined);
    window.__PF_QA_AT = [];
  };
  /** The qa's own caret oracle on a section-22 page (`window.__pfCaret()`), never the product's
   * follow: the focused field's caret LINE — a range collapsed to the selection's FOCUS, or, on a
   * zero rect (a line with no text: a prompt's trailing empty line), the line block the focus sits in
   * (`fallback: true`); in a textarea, a mirror of its own typography up to its selection end — with
   * the outline scroller's client box, its scroll, the page's height and the focused row's id. */
  const CARET_ORACLE = () => {
    window.__pfCaret = () => {
      const a = document.activeElement;
      const sc = document.querySelector(".outline-scroll");
      const sr = sc?.getBoundingClientRect();
      const box = sc ? { top: sr.top + sc.clientTop, bottom: sr.top + sc.clientTop + sc.clientHeight } : null;
      const out = {
        caret: null,
        box,
        scrollTop: sc ? sc.scrollTop : null,
        max: sc ? sc.scrollHeight - sc.clientHeight : null,
        ih: window.innerHeight,
        active: a?.closest?.(".node-row[data-node-id]")?.dataset.nodeId ?? (a ? a.tagName.toLowerCase() : null),
      };
      if (a instanceof HTMLTextAreaElement) {
        const cs = getComputedStyle(a);
        const m = document.createElement("div");
        for (const k of ["fontFamily", "fontSize", "fontWeight", "fontStyle", "lineHeight", "letterSpacing", "wordSpacing", "tabSize", "textTransform"]) m.style[k] = cs[k];
        const padX = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0);
        Object.assign(m.style, { position: "absolute", visibility: "hidden", left: "-10000px", top: "0", width: `${a.clientWidth - padX}px`, whiteSpace: "pre-wrap", overflowWrap: cs.overflowWrap });
        m.textContent = a.value.slice(0, a.selectionEnd);
        const mark = document.createElement("span");
        mark.textContent = "\u200b";
        m.appendChild(mark);
        document.body.appendChild(m);
        const off = mark.offsetTop;
        const lh = mark.offsetHeight;
        m.remove();
        const ar = a.getBoundingClientRect();
        const top = ar.top + (parseFloat(cs.borderTopWidth) || 0) + (parseFloat(cs.paddingTop) || 0) - a.scrollTop + off;
        out.caret = { top, bottom: top + lh, fallback: false };
      } else if (a instanceof HTMLElement && a.isContentEditable) {
        const sel = window.getSelection();
        if (sel && sel.rangeCount && sel.focusNode && a.contains(sel.focusNode)) {
          const rg = document.createRange();
          rg.setStart(sel.focusNode, sel.focusOffset);
          rg.collapse(true);
          const rc = rg.getClientRects()[0] ?? rg.getBoundingClientRect();
          if (rc && rc.height > 0) out.caret = { top: rc.top, bottom: rc.bottom, fallback: false };
          else {
            let el = sel.focusNode.nodeType === 1 ? sel.focusNode : sel.focusNode.parentElement;
            if (el === a) el = a.childNodes[sel.focusOffset] ?? a.lastChild;
            if (el && el.nodeType !== 1) el = el.parentElement;
            const blk = el?.closest(".md-line") ?? el;
            const br = blk.getBoundingClientRect();
            out.caret = { top: br.top, bottom: br.bottom, fallback: true };
          }
        }
      }
      return out;
    };
  };
  const kbPage = async ({ mobile = false, width = 1100, height = 760, init = () => {}, preload = () => {}, touch = true, idiom = "pad" } = {}) => {
    let pg;
    if (mobile) {
      pg = await shellPage(SNAPSHOT_P12, { width, height, hasTouch: touch, idiom, init: preload });
    } else {
      pg = await b.newPage({ viewport: { width, height }, deviceScaleFactor: 2, colorScheme: "dark" });
      pg.on("pageerror", (e) => errors.push(String(e)));
      pg.on("console", (m) => {
        if (m.type() === "error") errors.push(m.text());
      });
      await pg.addInitScript(tauriStub, SNAPSHOT_P12);
      await pg.goto(URL_, { waitUntil: "domcontentloaded" });
      await pg.waitForSelector(".node-row", { timeout: 15000 });
    }
    await pg.evaluate(KB_INIT);
    await pg.evaluate(CARET_ORACLE);
    await pg.evaluate(init);
    // Each invoke's window state as it is SENT (the app's own module instance, Vite's dev server).
    await pg.evaluate(async () => {
      const { useWindowState } = await import("/src/state/windowState.ts");
      const inv = window.__TAURI_INTERNALS__.invoke;
      window.__TAURI_INTERNALS__.invoke = (cmd, args, o) => {
        const s = useWindowState.getState();
        window.__PF_QA_AT.push({ cmd, collapsed: [...s.collapsed], keepVisible: [...s.keepVisible] });
        return inv(cmd, args, o);
      };
    });
    await pg.waitForTimeout(200);
    return pg;
  };
  const frames2 = (pg) => pg.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  const rowText = (pg, id) => pg.locator(`.node-row[data-node-id="${id}"] .node-text-wrap`).first();
  /** Sweep from `from`'s text across to `to`'s row with the mouse and LEAVE the selection live. */
  const sweep = async (pg, from, to) => {
    await pg.keyboard.press("Escape");
    const a = await rowText(pg, from).boundingBox();
    const z = await pg.locator(`.node-row[data-node-id="${to}"]`).first().boundingBox();
    await pg.mouse.move(a.x + 8, a.y + a.height / 2);
    await pg.mouse.down();
    await pg.mouse.move(z.x + 160, z.y + z.height / 2, { steps: 8 });
    await pg.waitForTimeout(60);
    await pg.mouse.up();
    await pg.waitForTimeout(80);
    return pg.evaluate(() => [...document.querySelectorAll(".node-row.selected")].map((r) => r.dataset.nodeId));
  };
  /** A key over the live selection: the invoke(s) it sent, the selection and the focus after. */
  const press = async (pg, key) => {
    const n = await pg.evaluate(() => window.__PF_QA_CALLS.length);
    await pg.keyboard.press(key);
    await pg.waitForTimeout(220);
    return pg.evaluate(async (n) => {
      const { useWindowState } = await import("/src/state/windowState.ts");
      const s = useWindowState.getState();
      return {
        calls: window.__PF_QA_CALLS.slice(n).filter((c) => !c.cmd.startsWith("plugin:") && c.cmd !== "log_msg"),
        at: window.__PF_QA_AT.slice(-4),
        selected: [...document.querySelectorAll(".node-row.selected")].map((r) => r.dataset.nodeId),
        focusId: s.focusId,
        caret: s.caretIntent ?? null,
        clip: window.__PF_QA_CLIP.slice(-1)[0] ?? null,
      };
    }, n);
  };
  const ABC = ["s1-a", "s1-b", "s1-c"];
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

  // ---- 22a · S1 (desktop): the selection keys, pinned on the OLD code before C6 extracts them ----
  const dp = await kbPage();
  const s1 = {};
  s1.swept = await sweep(dp, "s1-a", "s1-c");
  s1.tab = await press(dp, "Tab");
  await sweep(dp, "s1-a", "s1-c");
  s1.shiftTab = await press(dp, "Shift+Tab");
  await sweep(dp, "s1-a", "s1-c");
  s1.cmdEnter = await press(dp, "Meta+Enter");
  await sweep(dp, "s1-a", "s1-c");
  s1.cmdB = await press(dp, "Meta+b");
  await sweep(dp, "s1-a", "s1-c");
  s1.cmdC = await press(dp, "Meta+c");
  await sweep(dp, "s1-a", "s1-c");
  s1.backspace = await press(dp, "Backspace");
  await dp.keyboard.press("Escape");
  await sweep(dp, "s1-a", "s1-c");
  s1.fold = await press(dp, "Meta+3");
  // …and the fold's delta as the store sends it (the head a prompt holding the block's lines, the
  // other members gone), so the page carries on from the state the app would be in.
  const head = P12_NODES.find((n) => n.id === "s1-a");
  await dp.evaluate((h) => window.__PF_QA_DELTA([{ type: "upsert", node: h }, { type: "delete", id: "s1-b" }, { type: "delete", id: "s1-c" }]), { ...head, kind: "promptDraft", text: "- S1 row A\n- S1 row B\n- S1 row C" });
  await dp.waitForTimeout(700);
  // The outline's rows as the model has them (a leaving row's DOM lingers through its animation).
  s1.folded = await dp.evaluate(async () => ({ rows: (await import("/src/state/controller.ts")).visibleRows().filter((r) => r.kind === "node" && r.nodeId.startsWith("s1-")).map((r) => r.nodeId) }));
  log.s1 = s1;
  const sel = (r) => same(r.selected, ABC);
  checks.push(["22a S1 (desktop): a mouse sweep selects the three sibling rows", same(s1.swept, ABC)]);
  checks.push(["22a S1: Tab over the block — ONE indent_block {ids: [A, B, C], hideCompleted: false}, the selection kept, nothing focused", s1.tab.calls.length === 1 && s1.tab.calls[0].cmd === "indent_block" && same(s1.tab.calls[0].args, { ids: ABC, hideCompleted: false }) && sel(s1.tab) && s1.tab.focusId === null]);
  checks.push(["22a S1: ⇧Tab — ONE outdent_block {ids}, kept, nothing focused", s1.shiftTab.calls.length === 1 && s1.shiftTab.calls[0].cmd === "outdent_block" && same(s1.shiftTab.calls[0].args, { ids: ABC }) && sel(s1.shiftTab) && s1.shiftTab.focusId === null]);
  checks.push(["22a S1: ⌘Enter — ONE toggle_completed_block {ids}, kept", s1.cmdEnter.calls.length === 1 && s1.cmdEnter.calls[0].cmd === "toggle_completed_block" && same(s1.cmdEnter.calls[0].args, { ids: ABC }) && sel(s1.cmdEnter) && s1.cmdEnter.focusId === null]);
  checks.push(["22a S1: ⌘B — ONE toggle_bold_block {ids}, kept", s1.cmdB.calls.length === 1 && s1.cmdB.calls[0].cmd === "toggle_bold_block" && same(s1.cmdB.calls[0].args, { ids: ABC }) && sel(s1.cmdB) && s1.cmdB.focusId === null]);
  checks.push(["22a S1: ⌘C — no invoke, the block's lines on the clipboard, kept", s1.cmdC.calls.length === 0 && s1.cmdC.clip?.text === "- S1 row A\n- S1 row B\n- S1 row C" && sel(s1.cmdC)]);
  checks.push(["22a S1: ⌫ — ONE delete_block {ids}, the selection cleared, the caret at the END of the row above (the previous sibling's child, the row on screen above the block)", s1.backspace.calls.length === 1 && s1.backspace.calls[0].cmd === "delete_block" && same(s1.backspace.calls[0].args, { ids: ABC }) && s1.backspace.selected.length === 0 && s1.backspace.focusId === "s1-prev-a" && s1.backspace.caret?.type === "end"]);
  checks.push(["22a S1: ⌘3 over three bullets — ONE merge_into_prompt {ids}, cleared, the caret at the END of the folded head (the stub's newNode); its delta leaves the head and the rows around it", s1.fold.calls.length === 1 && s1.fold.calls[0].cmd === "merge_into_prompt" && same(s1.fold.calls[0].args, { ids: ABC }) && s1.fold.selected.length === 0 && s1.fold.focusId === "s1-a" && s1.fold.caret?.type === "end" && same(s1.folded.rows, ["s1-prev", "s1-prev-a", "s1-a", "s1-d", "s1-e"])]);
  await dp.close();

  // With hide-completed ON: Tab expands a COLLAPSED destination BEFORE the invoke; ⌘Enter holds the
  // block's open members visible; ⌘3 over a range holding a prompt, and over ONE member, converts.
  const dh = await kbPage();
  await dh.evaluate(async () => {
    const { useWindowState } = await import("/src/state/windowState.ts");
    useWindowState.getState().setHideCompleted(true);
    useWindowState.getState().setCollapsed("s1-prev", true);
  });
  await dh.waitForTimeout(300);
  const s1h = {};
  s1h.collapsedBefore = await dh.evaluate(async () => [...(await import("/src/state/windowState.ts")).useWindowState.getState().collapsed]);
  await sweep(dh, "s1-a", "s1-c");
  s1h.tab = await press(dh, "Tab");
  await sweep(dh, "s1-a", "s1-c");
  s1h.cmdEnter = await press(dh, "Meta+Enter");
  await sweep(dh, "s1-b", "s1-d");
  s1h.withPrompt = await press(dh, "Meta+3");
  await dh.keyboard.press("Escape");
  await dh.evaluate(async () => {
    const { useSelection } = await import("/src/state/selection.ts");
    useSelection.getState().start("s1-e", "s1-e");
  });
  await frames2(dh);
  s1h.one = await press(dh, "Meta+3");
  log.s1h = s1h;
  const atOf = (r, cmd) => r.at.find((a) => a.cmd === cmd);
  checks.push(["22a S1 (hide-completed): Tab on a block whose previous sibling is COLLAPSED — indent_block {ids, hideCompleted: true}, and the sibling is out of the collapsed set BEFORE the invoke is sent", s1h.collapsedBefore.includes("s1-prev") && s1h.tab.calls.some((c) => c.cmd === "indent_block" && same(c.args, { ids: ABC, hideCompleted: true })) && !!atOf(s1h.tab, "indent_block") && !atOf(s1h.tab, "indent_block").collapsed.includes("s1-prev")]);
  checks.push(["22a S1 (hide-completed): ⌘Enter — toggle_completed_block {ids}, and the block's open members are held visible when it is sent", s1h.cmdEnter.calls.some((c) => c.cmd === "toggle_completed_block" && same(c.args, { ids: ABC })) && !!atOf(s1h.cmdEnter, "toggle_completed_block") && ABC.every((id) => atOf(s1h.cmdEnter, "toggle_completed_block").keepVisible.includes(id))]);
  checks.push(["22a S1: ⌘3 over a range holding a prompt — set_kind_block {ids: [B, C, D], kind: promptDraft}, no fold", s1h.withPrompt.calls.length === 1 && s1h.withPrompt.calls[0].cmd === "set_kind_block" && same(s1h.withPrompt.calls[0].args, { ids: ["s1-b", "s1-c", "s1-d"], kind: "promptDraft" })]);
  checks.push(["22a S1: ⌘3 over ONE member — set_kind_block {ids: [E], kind: promptDraft}, no fold", s1h.one.calls.length === 1 && s1h.one.calls[0].cmd === "set_kind_block" && same(s1h.one.calls[0].args, { ids: ["s1-e"], kind: "promptDraft" })]);
  await dh.close();

  // ---- 22a · U1: the TopBar's buttons, desktop and mobile (C5 adds exactly Undo and Redo on mobile)
  // Each shown button by its label (else its title); the sync indicator, whose label follows the
  // sync state, as "sync".
  const U1_DESKTOP = ["Back", "Forward", "Focus sidebar", "Hide completed", "Templates", "Settings"];
  // C5 (12.5): the mobile strip gains exactly Undo and Redo, first in its right group; the
  // desktop's is C1's, unchanged.
  const U1_MOBILE = ["Back", "Forward", "Undo", "Redo", "Focus pane", "Hide completed", "Templates", "sync", "Settings"];
  const barButtons = (pg) =>
    pg.evaluate(() =>
      [...document.querySelectorAll(".topbar button")]
        .filter((b) => getComputedStyle(b).display !== "none")
        .map((b) => (b.classList.contains("sync-indicator") ? "sync" : (b.getAttribute("aria-label") ?? b.getAttribute("title") ?? b.textContent.trim()))),
    );
  const du = await kbPage();
  const kp = await kbPage({ mobile: true, width: 1024, height: 1366 });
  const u1 = { desktop: await barButtons(du), mobile: await barButtons(kp) };
  log.u1 = u1;
  checks.push([`22a U1: the TopBar's buttons on the desktop page are today's ${JSON.stringify(U1_DESKTOP)}`, same(u1.desktop, U1_DESKTOP)]);
  checks.push([`22a U1 (from C5): the TopBar's buttons on the mobile page are C1's plus Undo and Redo first in the right group, ${JSON.stringify(U1_MOBILE)}`, same(u1.mobile, U1_MOBILE)]);
  await du.close();
  await kp.close();

  // ---- 22a · U7a: U7's two narrow stagings on the OLD code — 375 × 812 with the window controls
  // measured (72) and DRILLED, and 320 wide UNDRILLED: no TopBar control leaves the window. (320
  // DRILLED needs 334 px today, Phase 2's pre-existing limit — Phase 13's — and is not staged.)
  const WC = () => {
    window.__PF_QA_WC = { left: 72, top_overlap: 20, raw: [0, 24, 72, 44] };
  };
  const narrow = async (width, height, drilled) => {
    const pg = await shellPage(SNAPSHOT_P12, { width, height, init: WC });
    await pg.waitForTimeout(250);
    if (drilled) {
      await pg.evaluate(async () => (await import("/src/state/windowState.ts")).useWindowState.getState().drillIn("p12"));
      await pg.waitForTimeout(300);
    }
    const look = await swLook(pg);
    await pg.screenshot({ path: `${OUT}/kb-u7a-${width}x${height}${drilled ? "-drilled" : ""}.png` });
    await pg.close();
    return look;
  };
  const u7a = { d375: await narrow(375, 812, true), u320: await narrow(320, 812, false) };
  log.u7a = { d375: { iw: u7a.d375.iw, pad: u7a.d375.bar.padLeft, controls: u7a.d375.controls.length, right: u7a.d375.right }, u320: { iw: u7a.u320.iw, pad: u7a.u320.bar.padLeft, controls: u7a.u320.controls.length, right: u7a.u320.right } };
  checks.push(["22a U7a (old code): 375 × 812 DRILLED with the window controls (72) — the TopBar's left inset is 72 and no control leaves the window", u7a.d375.bar.padLeft === "72px" && u7a.d375.controls.length > 0 && u7a.d375.controls.every((c) => swInside(c, u7a.d375.iw)) && u7a.d375.scrollW <= u7a.d375.iw]);
  checks.push(["22a U7a (old code): 320 wide UNDRILLED with the window controls (72) — no control leaves the window", u7a.u320.bar.padLeft === "72px" && u7a.u320.controls.length > 0 && u7a.u320.controls.every((c) => swInside(c, u7a.u320.iw)) && u7a.u320.scrollW <= u7a.u320.iw]);

  // ---- 22b · the soft keyboard, emulated (C2) ---------------------------------------------------
  // `kbShow` emulates D12.1 exactly: native code shortens the web view only for a SOFT keyboard
  // (docked and ≥ 120 px tall) — here `setViewportSize`, a shorter layout viewport, as the web
  // view's frame is — and emits `input://keyboard` once the frame is set; a hardware keyboard's
  // docked bar, or an undocked keyboard, resizes nothing. Every payload is built from the literal
  // cargo pins (`keyboard_model::tests`), so the two suites meet at the string. `order` sends the
  // resize first (native code's order) or the event first; `setViewportSize` resolves after both
  // the `resize` and the scroller's ResizeObserver. Geometry checks send `duration: 0`.
  const KB_LITERAL = '{"phase":"show","overlap":400.0,"height":400.0,"duration":250.0,"curve":7,"docked":true,"local":true,"seq":1}';
  const kbPages = new WeakMap();
  const kbOf = (pg) => {
    let st = kbPages.get(pg);
    if (!st) {
      st = { base: pg.viewportSize(), seq: 0, up: false };
      kbPages.set(pg, st);
    }
    return st;
  };
  const kbViewport = async (pg, height) => {
    const st = kbOf(pg);
    const now = pg.viewportSize();
    if (now.width !== st.base.width || now.height !== height) await pg.setViewportSize({ width: st.base.width, height });
  };
  const kbSend = (pg, payload) => pg.evaluate((p) => window.__PF_QA_EVENT("input://keyboard", p), payload);
  const kbShow = async (pg, { overlap, height = overlap, docked = true, local = true, duration = 0 } = {}, order = "resize-first") => {
    const st = kbOf(pg);
    st.seq += 1;
    const soft = docked && height >= 120;
    const payload = { ...JSON.parse(KB_LITERAL), phase: st.up ? "change" : "show", overlap, height, docked, local, duration, seq: st.seq };
    const resize = () => kbViewport(pg, soft ? st.base.height - overlap : st.base.height);
    if (order === "event-first") {
      await kbSend(pg, payload);
      await resize();
    } else {
      await resize();
      await kbSend(pg, payload);
    }
    st.up = true;
    await frames2(pg);
    return payload;
  };
  const kbHide = async (pg) => {
    const st = kbOf(pg);
    st.seq += 1;
    await kbViewport(pg, st.base.height);
    await kbSend(pg, { ...JSON.parse(KB_LITERAL), phase: "hide", overlap: 0, height: 0, docked: false, duration: 0, seq: st.seq });
    st.up = false;
    await frames2(pg);
  };
  /** The window's keyboard state (the app's own module) and the two properties it writes. */
  const kbRead = (pg) =>
    pg.evaluate(async () => {
      const s = (await window.__PF_APP_IMPORT("/src/state/keyboard.ts")).useKeyboard.getState();
      const css = document.documentElement.style;
      return { ih: window.innerHeight, soft: s.soft, docked: s.docked, overlap: s.overlap, height: s.height, phase: s.phase, seq: s.seq, dur: css.getPropertyValue("--pf-kb-dur"), cover: css.getPropertyValue("--pf-kb-cover") };
    });

  // E1–E4 (C2): the event reaches the window's keyboard state on mobile, and only there.
  const ke = await kbPage({ mobile: true, width: 1024, height: 1366 });
  const e1 = {};
  e1.rest = await kbRead(ke);
  await kbShow(ke, { overlap: 400 });
  e1.soft = await kbRead(ke);
  await kbShow(ke, { overlap: 46, height: 46 });
  e1.bar = await kbRead(ke);
  await kbSend(ke, { ...JSON.parse(KB_LITERAL), seq: 1 });
  await kbSend(ke, { ...JSON.parse(KB_LITERAL), phase: "float", seq: 99 });
  await frames2(ke);
  e1.stale = await kbRead(ke);
  await kbHide(ke);
  e1.hidden = await kbRead(ke);
  await kbShow(ke, { overlap: 400, duration: 250 }, "event-first");
  e1.eventFirst = await kbRead(ke);
  await kbHide(ke);
  await ke.close();
  const de = await kbPage();
  const deIh = await de.evaluate(() => window.innerHeight);
  await kbShow(de, { overlap: 400 });
  e1.desktop = await kbRead(de);
  await kbHide(de);
  await de.close();
  log.e1 = { ...e1, deIh };
  // Review R26: the page's height here is `kbShow`'s own `setViewportSize` (qa's emulation of D12.1:
  // shorter only for a soft keyboard), so reading it back proves nothing of the product — only that
  // the emulation the checks below stand on ran. It is E0, named a precondition; E1–E3 judge only
  // what the page itself did with the event (its state, --pf-kb-dur, --pf-kb-cover). That D12.1
  // resizes for a soft keyboard alone is the simulator's (avoid-frame, hard's kb-bar) and cargo's.
  checks.push(["22b E0 (qa's own emulation of D12.1 — a precondition, not a product check): kbShow left the page 400 px shorter for the 400 px soft keyboard (966), full height for the 46 px bar and after the hide (1366), and 966 again with the event sent first", e1.soft.ih === 966 && e1.bar.ih === 1366 && e1.hidden.ih === 1366 && e1.eventFirst.ih === 966]);
  checks.push(["22b E1 (C2): a soft keyboard (400 px, docked) — the window's state is soft with its overlap, a show with seq 1, --pf-kb-dur set and no cover", e1.rest.seq === 0 && e1.rest.phase === "none" && e1.soft.soft && e1.soft.overlap === 400 && e1.soft.seq === 1 && e1.soft.phase === "show" && e1.soft.dur === "0ms" && e1.soft.cover === "0px"]);
  checks.push(["22b E2 (C2): a hardware keyboard's 46 px docked bar — docked, not soft, a change, and --pf-kb-cover 46px (the page's own clearance for a bar nothing resizes for)", !e1.bar.soft && e1.bar.docked && e1.bar.phase === "change" && e1.bar.cover === "46px"]);
  checks.push(["22b E3 (C2): a payload whose seq is not newer, and a malformed one, are dropped; a hide is not soft and covers nothing; an event sent BEFORE the resize lands soft with its own duration", e1.stale.seq === 2 && e1.stale.cover === "46px" && e1.hidden.phase === "hide" && !e1.hidden.soft && e1.hidden.cover === "0px" && e1.eventFirst.soft && e1.eventFirst.dur === "250ms"]);
  checks.push(["22b E4 (C2, desktop): the desktop never listens — the same event leaves its keyboard state at rest and writes nothing", e1.desktop.seq === 0 && e1.desktop.phase === "none" && e1.desktop.dur === "" && e1.desktop.cover === ""]);

  // ---- 22b · avoidance (C3): the caret line kept in view, the top strip, the bottom clearance ----
  // Under D12.1 the page's layout viewport IS the visible area, so `kbShow` (above) is the keyboard.
  // Every caret reading here is an ORACLE of the qa's own (`__pfCaret`, installed on each section-22
  // page): the focused field's caret line from a range collapsed to the selection's focus, or — on a
  // zero rect (a prompt's trailing empty line) — the line block the focus sits in, or a textarea's
  // line from a mirror of its own typography; never the product's `caretLineRect`. The box is the
  // outline scroller's client box.
  const inBox = (r) => !!r && !!r.caret && r.caret.top >= r.box.top - 0.5 && r.caret.bottom <= r.box.bottom + 0.5;
  const caretNow = (pg) => pg.evaluate(() => window.__pfCaret());
  const settle = async (pg, ms = 80) => {
    await frames2(pg);
    await pg.waitForTimeout(ms);
    await frames2(pg);
  };
  /** A trusted FINGER tap on a row's static text, `dx` px in from its left. */
  const tapText = async (pg, id, dx = 12) => {
    const bb = await rowText(pg, id).boundingBox();
    await pg.touchscreen.tap(bb.x + Math.min(dx, bb.width / 2), bb.y + Math.min(10, bb.height / 2));
    await settle(pg);
  };
  const scrollBy = async (pg, dy) => {
    await pg.evaluate((d) => (document.querySelector(".outline-scroll").scrollTop += d), dy);
    await frames2(pg);
  };
  /** The outline scrolled to the END of its range, until the virtualizer's measurements settle. */
  const toEnd = async (pg) => {
    for (let i = 0; i < 30; i++) {
      const done = await pg.evaluate(() => {
        const sc = document.querySelector(".outline-scroll");
        const max = sc.scrollHeight - sc.clientHeight;
        const was = sc.scrollTop;
        sc.scrollTop = max;
        return Math.abs(was - max) < 1;
      });
      await frames2(pg);
      if (done && i > 1) return;
    }
  };
  /** Scroll so `id`'s text top sits at client y `y`. */
  const rowAt = async (pg, id, y) => {
    for (let i = 0; i < 12; i++) {
      const bb = await rowText(pg, id).boundingBox().catch(() => null);
      if (!bb) {
        await scrollBy(pg, -400);
        continue;
      }
      if (Math.abs(bb.y - y) < 1) return;
      await scrollBy(pg, bb.y - y);
    }
  };
  const p12Page = async (opts = {}) => {
    const pg = await kbPage({ mobile: true, width: 1024, height: 1366, ...opts });
    return pg;
  };

  // A1: the last row focused by a finger, a 400 px keyboard → its caret line inside the box, the
  // outline scrolled to it; in both orders (the resize first, as native code sends it, and the event
  // first). The TopBar's top is recorded (desktop WebKit has no inset to pan into, so only the
  // simulator's avoid-frame group can fail it).
  const a1 = {};
  for (const order of ["resize-first", "event-first"]) {
    const pg = await p12Page();
    await toEnd(pg);
    await tapText(pg, "p12-39");
    const before = await caretNow(pg);
    await kbShow(pg, { overlap: 400 }, order);
    await settle(pg);
    const after = await caretNow(pg);
    const topbar = await pg.evaluate(() => document.querySelector(".topbar").getBoundingClientRect().top);
    a1[order] = { before, after, topbar };
    await pg.close();
  }
  log.a1 = a1;
  for (const order of ["resize-first", "event-first"]) {
    const { before, after } = a1[order];
    checks.push([`22b A1 (${order}): the last row focused by a finger, then a 400 px keyboard — its caret line (under the keyboard's top before, ${Math.round(before.caret?.bottom ?? -1)} > 966) is inside the outline's box, and the outline scrolled to it`, before.active === "p12-39" && before.caret.bottom > 966 && inBox(after) && after.active === "p12-39" && after.scrollTop > before.scrollTop + 1 && after.ih === 966]);
  }

  // A2: a markdown prompt near the bottom, its caret on its last line held at the box's bottom edge;
  // ONLY Enter, three times — a prompt's Enter is RowEditor's controlled newline (it rebuilds the DOM
  // and sets the selection, so WebKit reveals nothing itself). After each: the caret line was outside
  // the box when its `selectionchange` came (a probe registered on the page), and is inside after the
  // follow's frame. Each new line is the trailing EMPTY line, whose range rect is zero, so the caret
  // mirror's fallback is what passes it.
  const pa2 = await p12Page();
  await toEnd(pa2);
  await tapText(pa2, "p12-38");
  await pa2.evaluate(async () => {
    const { serializeEditor, setSelectionOffsets } = await window.__PF_APP_IMPORT("/src/lib/caret.ts");
    const el = document.activeElement;
    setSelectionOffsets(el, serializeEditor(el).length);
  });
  await settle(pa2);
  await kbShow(pa2, { overlap: 400 });
  await settle(pa2);
  const a2 = { staged: await caretNow(pa2), enters: [] };
  await scrollBy(pa2, a2.staged.caret.bottom - (a2.staged.box.bottom - 1));
  await settle(pa2);
  a2.edge = await caretNow(pa2);
  await pa2.evaluate(() => {
    window.__A2 = [];
    document.addEventListener("selectionchange", () => window.__A2.push(window.__pfCaret()));
  });
  for (let i = 0; i < 3; i++) {
    const n = await pa2.evaluate(() => window.__A2.length);
    await pa2.keyboard.press("Enter");
    await settle(pa2, 120);
    const probes = await pa2.evaluate((n) => window.__A2.slice(n), n);
    const after = await caretNow(pa2);
    a2.enters.push({ outsideAtChange: probes.some((p) => p.caret && p.caret.bottom > p.box.bottom + 0.5), probes: probes.length, after });
  }
  a2.text = await pa2.evaluate(() => document.activeElement?.textContent ?? null);
  await pa2.close();
  log.a2 = { edge: a2.edge, enters: a2.enters.map((e) => ({ outside: e.outsideAtChange, probes: e.probes, caret: e.after.caret, box: e.after.box })) };
  checks.push(["22b A2: a prompt's last line held at the box's bottom edge, then ONLY Enter ×3 — each time the caret line was outside the box at its selectionchange and is inside after the follow's frame, on the trailing empty line (the zero-rect fallback)", a2.edge.active === "p12-38" && inBox(a2.edge) && a2.enters.length === 3 && a2.enters.every((e) => e.outsideAtChange && inBox(e.after) && e.after.caret.fallback === true && e.after.active === "p12-38")]);

  // A3 / A4: a caret already inside the box stays where it is when the keyboard rises (the follow
  // never yanks a visible caret); and an outline scrolled away from the caret, with nothing typed,
  // stays scrolled away (no selection change, no keyboard change: no follow).
  const pa3 = await p12Page();
  await toEnd(pa3);
  await tapText(pa3, "p12-6");
  // The outline put back at the end of its range by a programmatic scroll (no trigger), so a follow
  // that moved a visible caret would have somewhere to scroll it.
  await toEnd(pa3);
  const a3 = { before: await caretNow(pa3) };
  await kbShow(pa3, { overlap: 400 });
  await settle(pa3);
  a3.after = await caretNow(pa3);
  await scrollBy(pa3, 300);
  await settle(pa3, 200);
  a3.away = await caretNow(pa3);
  await pa3.waitForTimeout(250);
  await frames2(pa3);
  a3.later = await caretNow(pa3);
  await pa3.close();
  log.a3 = a3;
  checks.push(["22b A3: a caret line already inside the shortened box — the keyboard rises and the outline does not move (never yanks)", a3.before.active === "p12-6" && a3.before.caret.bottom < 900 && a3.before.scrollTop > 50 && inBox(a3.after) && a3.after.scrollTop === a3.before.scrollTop]);
  checks.push(["22b A4: the outline scrolled 300 px away from the caret (now above the box), nothing typed — it stays scrolled away", a3.away.caret.bottom < a3.away.box.top && Math.abs(a3.away.scrollTop - (a3.after.scrollTop + 300)) <= 1 && a3.later.scrollTop === a3.away.scrollTop && a3.later.active === "p12-6"]);

  // A5: at 600 × 900 (compact: the focus pane is the TOP strip) with the pane open, a soft keyboard
  // closes the strip with its own drawer animation, and the TopBar's focus button shows it closed; a
  // tap on it opens the strip for the rest of this keyboard session without touching
  // `focusPaneExpanded`; the keyboard going down opens it and clears the override. The persisted
  // `focusPaneExpanded` stays true throughout. At 1024 (the sidebar dock) nothing changes.
  const OPEN_TOP = () =>
    localStorage.setItem("pf.win.main", JSON.stringify({ collapsed: [], hideCompleted: false, fontSize: 16, drill: null, focusPaneExpanded: true, focusPaneLayout: "top", focusSidebarWidth: 280, focusTopHeight: "auto" }));
  const paneLook = (pg) =>
    pg.evaluate(async () => {
      const shell = document.querySelector(".focus-pane-shell");
      const btn = document.querySelector('.topbar-right .bar-btn[aria-label="Focus pane"]');
      const k = (await window.__PF_APP_IMPORT("/src/state/keyboard.ts")).useKeyboard.getState();
      const w = (await window.__PF_APP_IMPORT("/src/state/windowState.ts")).useWindowState.getState();
      return {
        open: shell.classList.contains("open"),
        forced: shell.getAttribute("data-forced"),
        h: Math.round(shell.getBoundingClientRect().height * 10) / 10,
        w: Math.round(shell.getBoundingClientRect().width * 10) / 10,
        pressed: btn?.getAttribute("aria-pressed") ?? null,
        active: btn?.classList.contains("active") ?? null,
        expanded: w.focusPaneExpanded,
        layout: w.focusPaneLayout,
        stored: JSON.parse(localStorage.getItem("pf.win.main") ?? "{}").focusPaneExpanded ?? null,
        soft: k.soft,
        override: k.stripOverride,
      };
    });
  const pa5 = await p12Page({ width: 600, height: 900, preload: OPEN_TOP });
  await pa5.waitForTimeout(400);
  const a5 = { rest: await paneLook(pa5) };
  const paneDur = await pa5.evaluate(() => parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--focus-pane-anim-dur")) || 280);
  await kbShow(pa5, { overlap: 400 });
  await pa5.waitForTimeout(paneDur / 3);
  a5.closing = await paneLook(pa5);
  await pa5.waitForTimeout(paneDur + 200);
  a5.closed = await paneLook(pa5);
  const fb = await pa5.locator('.topbar-right .bar-btn[aria-label="Focus pane"]').boundingBox();
  await pa5.touchscreen.tap(fb.x + fb.width / 2, fb.y + fb.height / 2);
  await pa5.waitForTimeout(paneDur + 200);
  a5.tapped = await paneLook(pa5);
  await kbHide(pa5);
  await pa5.waitForTimeout(paneDur + 200);
  a5.hidden = await paneLook(pa5);
  await kbShow(pa5, { overlap: 400 });
  await pa5.waitForTimeout(paneDur + 200);
  a5.again = await paneLook(pa5);
  await kbHide(pa5);
  await pa5.waitForTimeout(paneDur + 200);
  // Another app's soft keyboard (`local: false`, multitasking) leaves the strip alone (review R6).
  await kbShow(pa5, { overlap: 400, local: false });
  await pa5.waitForTimeout(paneDur + 200);
  a5.foreign = await paneLook(pa5);
  await kbHide(pa5);
  await pa5.close();
  const OPEN_SIDE = () =>
    localStorage.setItem("pf.win.main", JSON.stringify({ collapsed: [], hideCompleted: false, fontSize: 16, drill: null, focusPaneExpanded: true, focusPaneLayout: "sidebar", focusSidebarWidth: 280, focusTopHeight: "auto" }));
  const pa5s = await p12Page({ preload: OPEN_SIDE });
  await pa5s.waitForTimeout(400);
  a5.side = await paneLook(pa5s);
  await kbShow(pa5s, { overlap: 400 });
  await pa5s.waitForTimeout(paneDur + 200);
  a5.sideKb = await paneLook(pa5s);
  await pa5s.close();
  log.a5 = { ...a5, paneDur };
  const storedTrue = (l) => l.stored === true && l.expanded === true;
  checks.push(["22b A5: the top strip open at 600 × 900; a soft keyboard closes it — .open dropped at once, its height down to 0 over --focus-pane-anim-dur — and the focus button reads not-pressed (data-forced on the shell)", a5.rest.layout === "top" && a5.rest.open && a5.rest.h > 20 && a5.rest.pressed === "true" && !a5.closing.open && a5.closing.forced === "true" && a5.closing.h > 0 && a5.closing.h < a5.rest.h && a5.closed.h === 0 && a5.closed.pressed === "false" && a5.closed.active === false && storedTrue(a5.closing) && storedTrue(a5.closed)]);
  checks.push(["22b A5: a tap on the focus button then opens the strip while the keyboard stays, focusPaneExpanded untouched; the keyboard going down keeps it open and clears the override, and the next keyboard closes it again", a5.tapped.soft && a5.tapped.open && a5.tapped.forced === null && a5.tapped.h > 20 && a5.tapped.pressed === "true" && a5.tapped.override === true && storedTrue(a5.tapped) && a5.hidden.open && !a5.hidden.soft && a5.hidden.override === false && storedTrue(a5.hidden) && !a5.again.open && a5.again.forced === "true" && storedTrue(a5.again)]);
  checks.push(["22b A5 (review R6): ANOTHER app's soft keyboard (local: false) leaves the top strip open — no data-forced, the focus button still pressed, focusPaneExpanded untouched", a5.foreign.soft && a5.foreign.open && a5.foreign.forced === null && a5.foreign.h > 20 && a5.foreign.pressed === "true" && storedTrue(a5.foreign)]);
  checks.push(["22b A5: at 1024 (the sidebar dock) a soft keyboard changes nothing — the pane stays open, the button pressed", a5.side.layout === "sidebar" && a5.side.open && a5.sideKb.soft && a5.sideKb.open && a5.sideKb.forced === null && a5.sideKb.pressed === "true" && a5.sideKb.w === a5.side.w && a5.side.w > 200]);

  // A6 (desktop): the same shrink and the same event — no follow (the caret is left under the
  // emulated keyboard), no strip change, no bar: the listener does not exist there.
  const da6 = await kbPage();
  await toEnd(da6);
  const t39 = await rowText(da6, "p12-39").boundingBox();
  await da6.mouse.click(t39.x + 12, t39.y + 8);
  await settle(da6);
  const a6 = { before: await caretNow(da6), paneBefore: await da6.evaluate(() => document.querySelector(".focus-pane-shell")?.className ?? null) };
  await kbShow(da6, { overlap: 400 });
  await settle(da6, 200);
  a6.after = await caretNow(da6);
  a6.paneAfter = await da6.evaluate(() => document.querySelector(".focus-pane-shell")?.className ?? null);
  a6.bar = await da6.evaluate(() => !!document.querySelector(".kb-bar, [data-selection-bar]"));
  await da6.close();
  log.a6 = a6;
  checks.push(["22b A6 (desktop): a shorter page and the keyboard event — the outline does not follow (the last row's caret left below the box), the pane unchanged, no bar", a6.before.active === "p12-39" && inBox(a6.before) && !inBox(a6.after) && a6.after.scrollTop === a6.before.scrollTop && a6.paneAfter === a6.paneBefore && !a6.bar]);

  // A8 / A8b: an outline animation running (an expand in 3 s slow motion: `--collapse-anim-dur`
  // inline on <html>, Phase 11's ⇧F9 mechanism) when the keyboard rises. A caret line the keyboard
  // hides WHOLLY: the follow ends the animation, then scrolls. A caret line left PARTLY visible: the
  // animation plays out, and the follow runs after its teardown. The animating row (`p12-35`, a
  // parent launched collapsed) is BELOW the caret and EXPANDS, so the caret does not move while it
  // runs — a collapse at the end of the outline shrinks its range and clamps the scroll, moving
  // everything above it down — and it is expanded through the controller (the chevron's own path;
  // a chevron press defocuses the editor by design). Each keyboard's overlap is chosen from the
  // staged caret: its top edge 20 px above the caret line (A8), or through its middle (A8b).
  const COLLAPSED_35 = () =>
    localStorage.setItem("pf.win.main", JSON.stringify({ collapsed: ["p12-35"], hideCompleted: false, fontSize: 16, drill: null, focusPaneExpanded: false, focusPaneLayout: "sidebar", focusSidebarWidth: 280, focusTopHeight: "auto" }));
  const slowExpand = async (pg) => {
    await pg.evaluate(async () => {
      document.documentElement.style.setProperty("--collapse-anim-dur", "3000ms");
      const { setCollapsed } = await window.__PF_APP_IMPORT("/src/state/controller.ts");
      setCollapsed("p12-35", false);
    });
    await frames2(pg);
    return pg.evaluate(() => !!document.querySelector(".rows-animating"));
  };
  const a8 = {};
  /** The keyboard toolbar's footprint (C4) at the page's chrome scale: a capsule of 3.25em + its 2 px
   * border, and 0.5em margins above and below, the em being 16 px × the TopBar's scale (70 px at
   * scale 1). A8b's staging subtracts it, and asserts the bar published exactly this. */
  const kbBarPx = (pg) =>
    pg.evaluate(async () => {
      const { topbarScale } = await window.__PF_APP_IMPORT("/src/components/TopBar.tsx");
      const { useWindowState } = await window.__PF_APP_IMPORT("/src/state/windowState.ts");
      return 4.25 * 16 * topbarScale(useWindowState.getState().fontSize) + 2;
    });
  {
    const pg = await p12Page({ preload: COLLAPSED_35 });
    await rowAt(pg, "p12-30", 800);
    await tapText(pg, "p12-30");
    a8.staged = await caretNow(pg);
    a8.animating = await slowExpand(pg);
    a8.atAnim = await caretNow(pg);
    a8.overlap = Math.round(a8.staged.ih - (a8.staged.caret.top - 20));
    await kbShow(pg, { overlap: a8.overlap });
    await frames2(pg);
    a8.after = await caretNow(pg);
    a8.after.animating = await pg.evaluate(() => !!document.querySelector(".rows-animating"));
    await pg.close();
  }
  {
    const pg = await p12Page({ preload: COLLAPSED_35 });
    await rowAt(pg, "p12-30", 800);
    await tapText(pg, "p12-30");
    a8.bStaged = await caretNow(pg);
    a8.bAnimating = await slowExpand(pg);
    a8.bAtAnim = await caretNow(pg);
    const c = a8.bAtAnim.caret;
    // From C4 the keyboard toolbar mounts with the keyboard (a row is focused) and the shell ends
    // above it too: the box's bottom is the page's less the keyboard AND the bar's footprint.
    a8.bBarWant = await kbBarPx(pg);
    a8.bOverlap = Math.round(a8.bAtAnim.ih - (c.top + c.bottom) / 2 - a8.bBarWant);
    await kbShow(pg, { overlap: a8.bOverlap });
    await pg.waitForTimeout(300);
    a8.bDuring = await caretNow(pg);
    a8.bBar = await pg.evaluate(() => parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--pf-bottom-bar")) || 0);
    a8.bDuring.animating = await pg.evaluate(() => !!document.querySelector(".rows-animating"));
    const t0 = Date.now();
    let inside = null;
    while (Date.now() - t0 < 3500) {
      await pg.waitForTimeout(100);
      const r = await caretNow(pg);
      if (inBox(r)) {
        inside = { ...r, at: Date.now() - t0 + 300 };
        break;
      }
    }
    a8.bInside = inside;
    a8.bEnd = await pg.evaluate(() => !!document.querySelector(".rows-animating"));
    await pg.close();
  }
  log.a8 = a8;
  const sameCaret = (x, y) => Math.abs(x.caret.top - y.caret.top) <= 0.5;
  checks.push(["22b A8: a 3 s expand running and a keyboard that hides the caret line WHOLLY — the follow ends the animation (no .rows-animating left) and scrolls, the caret line inside", a8.animating && a8.atAnim.active === "p12-30" && sameCaret(a8.staged, a8.atAnim) && a8.overlap >= 120 && a8.after.box.bottom < a8.atAnim.caret.top && !a8.after.animating && a8.after.scrollTop !== a8.atAnim.scrollTop && inBox(a8.after)]);
  checks.push(["22b A8b: the same with the caret line left HALF under the box's bottom edge — the animation plays on (.rows-animating 300 ms after the keyboard, nothing scrolled), and the caret line is inside within 3.5 s, after its teardown", Math.abs(a8.bBar - a8.bBarWant) <= 0.5 && a8.bAnimating && a8.bAtAnim.active === "p12-30" && sameCaret(a8.bStaged, a8.bAtAnim) && a8.bOverlap >= 120 && a8.bDuring.caret.top < a8.bDuring.box.bottom && a8.bDuring.caret.bottom > a8.bDuring.box.bottom && a8.bDuring.animating && a8.bDuring.scrollTop === a8.bAtAnim.scrollTop && !!a8.bInside && !a8.bEnd]);

  // A9: a note TALLER than the box (120 lines, n1 … n120), focused by a finger on its static text
  // (the caret goes to its end), then a 400 px keyboard — the caret LINE is inside the box and the
  // note's top above it. An element-rect follow would put the note's top at the box's top and leave
  // the caret line below. Staging guard first: the note is taller than the box.
  const pa9 = await p12Page();
  const NOTE = Array.from({ length: 120 }, (_, i) => `n${i + 1}`).join("\n");
  const n36 = P12_NODES.find((n) => n.id === "p12-36");
  await pa9.evaluate((n) => window.__PF_QA_DELTA([{ type: "upsert", node: n }]), { ...n36, note: NOTE });
  await settle(pa9, 200);
  await rowAt(pa9, "p12-36", 200);
  const noteBox = await pa9.locator('.node-row[data-node-id="p12-36"] .node-note-static').first().boundingBox();
  await pa9.touchscreen.tap(noteBox.x + 12, noteBox.y + 8);
  await settle(pa9, 200);
  await kbShow(pa9, { overlap: 400 });
  await settle(pa9, 120);
  const a9 = await pa9.evaluate(() => {
    const r = window.__pfCaret();
    const ta = document.activeElement;
    const tr = ta.getBoundingClientRect();
    return { ...r, taTop: tr.top, taH: tr.height, cls: ta.className, end: ta.selectionEnd === ta.value.length };
  });
  await pa9.close();
  log.a9 = a9;
  checks.push(["22b A9: a 120-line note taller than the box (the staging guard), focused at its end, then a 400 px keyboard — its caret LINE inside the box and the note's top above it", a9.cls.includes("note-textarea") && a9.end && a9.taH > a9.box.bottom - a9.box.top && inBox(a9) && a9.taTop < a9.box.top]);

  // A10: the root never scrolls on a mobile surface with a 400 px keyboard at 1024 × 1366 — the
  // outline, a template sheet, Settings, the first-run pairing card.
  const rootFits = (pg) => pg.evaluate(() => ({ sh: document.scrollingElement.scrollHeight, ih: window.innerHeight }));
  const a10 = {};
  {
    const pg = await p12Page();
    await kbShow(pg, { overlap: 400 });
    a10.outline = await rootFits(pg);
    await kbHide(pg);
    await pg.evaluate(() => window.__PF_QA_EVENT("templates-menu-action", { action: "new" }));
    await pg.waitForSelector(".tpl-sheet", { timeout: 5000 });
    await kbShow(pg, { overlap: 400 });
    a10.sheet = await rootFits(pg);
    a10.sheetShown = await pg.evaluate(() => !!document.querySelector(".tpl-sheet"));
    await kbHide(pg);
    await pg.keyboard.press("Escape");
    await pg.waitForTimeout(200);
    await pg.evaluate(async () => (await window.__PF_APP_IMPORT("/src/state/settings.ts")).useSettings.getState().openSettings(true));
    await pg.waitForSelector(".settings-panel", { timeout: 5000 });
    await kbShow(pg, { overlap: 400 });
    a10.settings = await rootFits(pg);
    await kbHide(pg);
    await pg.close();
  }
  {
    const pg = await mobilePage(EMPTY);
    await pg.waitForSelector(".pair-screen", { timeout: 15000 });
    await kbShow(pg, { overlap: 400 });
    a10.pairing = await rootFits(pg);
    a10.pairShown = await pg.evaluate(() => !!document.querySelector(".pair-screen"));
    await pg.close();
  }
  log.a10 = a10;
  checks.push(["22b A10: the root never needs to scroll with a 400 px keyboard — the outline, a template sheet, Settings and the pairing card each fit the shortened page", ["outline", "sheet", "settings", "pairing"].every((k) => a10[k] && a10[k].ih === 966 && a10[k].sh <= a10[k].ih) && a10.sheetShown && a10.pairShown]);

  // A11: a hardware keyboard's docked bar (under 120 px: no resize) over the outline's LAST row,
  // scrolled to its maximum — `--pf-kb-cover` shortens the shell by the bar, so the scroller's box
  // ends above it, its range grows, and the follow brings the caret line in. The bar is 100 px, not
  // the spec's 46: the outline's own `.bottom-add` leaves more than 46 px under the last row's caret,
  // so a 46 px bar covers nothing there and could not fail. Precondition first: before the event the
  // caret line's bottom is within 100 px of the page's bottom, at the end of the range.
  const pa11 = await p12Page();
  await toEnd(pa11);
  await tapText(pa11, "p12-39");
  const shellPad = (pg) =>
    pg.evaluate(() => ({ pad: getComputedStyle(document.querySelector(".app-shell")).paddingBottom, cover: getComputedStyle(document.documentElement).getPropertyValue("--pf-kb-cover").trim() }));
  const a11 = { before: await caretNow(pa11) };
  await kbShow(pa11, { overlap: 100, height: 100 });
  await settle(pa11, 120);
  a11.after = await caretNow(pa11);
  a11.shell = await shellPad(pa11);
  a11.bar = await pa11.evaluate(() => !!document.querySelector(".kb-bar"));
  await kbHide(pa11);
  await settle(pa11);
  a11.hidden = await shellPad(pa11);
  await pa11.close();
  log.a11 = a11;
  checks.push(["22b A11: precondition — the last row focused at the end of the outline's range, its caret line within 100 px of the page's bottom", a11.before.active === "p12-39" && Math.abs(a11.before.scrollTop - a11.before.max) <= 1 && a11.before.caret.bottom > a11.before.ih - 100]);
  // Review R26: a bar is never resized for in qa's emulation either, so the page's height is not judged.
  checks.push(["22b A11: a hardware keyboard's 100 px docked bar — no keyboard toolbar, --pf-kb-cover and the shell's bottom padding 100px, the scroller's box ending above it, the range grown and the caret line inside", !a11.bar && a11.shell.cover === "100px" && a11.shell.pad === "100px" && a11.after.box.bottom <= a11.after.ih - 100 + 0.5 && a11.after.scrollTop > a11.before.scrollTop + 1 && inBox(a11.after)]);
  checks.push(["22b A11: the bar gone — the cover and the shell's padding back to 0px", a11.hidden.cover === "0px" && a11.hidden.pad === "0px"]);

  // ---- 22c · the toolbar above the soft keyboard (C4) -------------------------------------------
  // `.kb-bar` (KeyboardBar.tsx): shown above a docked SOFT keyboard of this app's while a field is
  // focused, in the focused field's mode; each button dispatches the desktop's key at the field
  // (`TOOLBAR_KEYS`, `via: "toolbar"`). Pages: `kp` (the mobile shell with a touchscreen), `kpm`
  // (the same with no touchscreen — the iPad's trackpad, so `data-pointer="mouse"` never leaks into
  // `kp`'s checks), `kph` (an iPhone, 390 × 844) and `dp`, the desktop. A caret-keeping check taps
  // with a TRUSTED `touchscreen.tap`, whose compat mousedown's default WOULD blur the editor (a
  // synthetic event has no default, so it could never fail one).
  const KB_ACTIONS = ["outdent", "indent", "moveUp", "moveDown", "complete", "kind", "bold", "italic", "underline", "undo", "redo", "dismiss"];
  // The store commands a press sent (not the event plugin's, the log's, or the window-chrome read a
  // resize makes).
  const callsSince = (pg, n) => pg.evaluate((n) => window.__PF_QA_CALLS.slice(n).filter((c) => !c.cmd.startsWith("plugin:") && c.cmd !== "log_msg" && c.cmd !== "window_chrome_insets"), n);
  const callCount = (pg) => pg.evaluate(() => window.__PF_QA_CALLS.length);
  /** The bar as it stands: its mode and actions, its box, the four computed paddings of the capsule,
   * the group row, the Dismiss cell and each button, the ink inset (the first button's box to the
   * capsule's inner border edge; Dismiss's on the right), the row's scroll, `--pf-bottom-bar`. */
  const barLook = (pg) =>
    pg.evaluate(() => {
      const bar = document.querySelector(".kb-bar");
      if (!bar) return null;
      const pads = (el) => (el ? ["Top", "Right", "Bottom", "Left"].map((k) => getComputedStyle(el)[`padding${k}`]) : null);
      const box = (el) => {
        const r = el.getBoundingClientRect();
        return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, w: r.width, h: r.height };
      };
      const cs = getComputedStyle(bar);
      const row = bar.querySelector(".strip-row");
      const cell = bar.querySelector(".strip-cell");
      const btns = [...bar.querySelectorAll("[data-kb-action]")];
      const cap = box(bar);
      const inner = { left: cap.left + parseFloat(cs.borderLeftWidth), top: cap.top + parseFloat(cs.borderTopWidth), right: cap.right - parseFloat(cs.borderRightWidth), bottom: cap.bottom - parseFloat(cs.borderBottomWidth) };
      const first = btns[0] ? box(btns[0]) : null;
      const last = btns.length ? box(btns[btns.length - 1]) : null;
      return {
        mode: bar.dataset.mode,
        role: bar.getAttribute("role"),
        label: bar.getAttribute("aria-label"),
        actions: btns.map((b) => b.dataset.kbAction),
        labels: btns.map((b) => b.getAttribute("aria-label")),
        rect: cap,
        z: cs.zIndex,
        ih: window.innerHeight,
        iw: window.innerWidth,
        bottomBar: getComputedStyle(document.documentElement).getPropertyValue("--pf-bottom-bar").trim(),
        pads: { cap: pads(bar), row: pads(row), cell: pads(cell), btns: btns.map(pads) },
        ink: first && last ? { left: first.left - inner.left, top: first.top - inner.top, bottom: inner.bottom - first.bottom, right: inner.right - last.right } : null,
        dismissInRow: !!row?.querySelector('[data-kb-action="dismiss"]'),
        dismissInCell: !!cell?.querySelector('[data-kb-action="dismiss"]'),
        row: row ? { sw: row.scrollWidth, cw: row.clientWidth } : null,
        dismiss: cell ? box(cell.querySelector("button")) : null,
        disabledAttr: btns.filter((b) => b.hasAttribute("disabled")).length,
        aria: Object.fromEntries(btns.map((b) => [b.dataset.kbAction, b.getAttribute("aria-disabled")])),
        transform: cs.transform,
      };
    });
  /** Each button's 44 px target (`touchOf`'s rule: 1 px inside each edge of the target, and its
   * centre) lands on the button, each probed with the group row scrolled to put THAT button at its
   * centre (clamped by the browser at the row's ends). */
  const barHits = (pg) =>
    pg.evaluate(async () => {
      const bar = document.querySelector(".kb-bar");
      const row = bar.querySelector(".strip-row");
      const out = {};
      for (const b of bar.querySelectorAll("[data-kb-action]")) {
        if (row && row.contains(b)) {
          row.scrollLeft = b.offsetLeft + b.offsetWidth / 2 - row.clientWidth / 2;
          await new Promise((r) => requestAnimationFrame(() => r()));
        }
        const r = b.getBoundingClientRect();
        const cx = r.left + r.width / 2;
        const cy = r.top + r.height / 2;
        const hy = Math.max(22, r.height / 2) - 1;
        const hx = Math.max(22, r.width / 2) - 1;
        const pts = [[cx, cy - hy], [cx + hx, cy], [cx, cy + hy], [cx - hx, cy], [cx, cy]];
        out[b.dataset.kbAction] = pts.map(([x, y]) => {
          const at = document.elementFromPoint(x, y);
          return !!at && (at === b || b.contains(at));
        });
      }
      if (row) row.scrollLeft = 0;
      return out;
    });
  /** A trusted finger tap at the centre of the bar's `action` button — false (and no tap) when the
   * bar or the button is not there, so a check reads the absence instead of the run aborting. */
  const tapKb = async (pg, action) => {
    const bb = await pg.locator(`.kb-bar [data-kb-action="${action}"]`).boundingBox({ timeout: 2000 }).catch(() => null);
    if (!bb) return false;
    await pg.touchscreen.tap(bb.x + bb.width / 2, bb.y + bb.height / 2);
    await settle(pg, 60);
    return true;
  };
  /** What the page has focused: the row of the focused editor, or the tag; the window's focus id. */
  const focusOf = (pg) =>
    pg.evaluate(async () => {
      const a = document.activeElement;
      const w = (await window.__PF_APP_IMPORT("/src/state/windowState.ts")).useWindowState.getState();
      return { row: a?.closest?.(".node-row[data-node-id]")?.dataset.nodeId ?? null, editor: !!a?.classList?.contains("node-editor"), tag: a ? a.tagName.toLowerCase() : null, focusId: w.focusId };
    });
  /** Select [start, end] in the focused editor (the app's own `setSelectionOffsets`). */
  const selectIn = (pg, start, end) =>
    pg.evaluate(
      async ({ start, end }) => {
        const { setSelectionOffsets } = await window.__PF_APP_IMPORT("/src/lib/caret.ts");
        setSelectionOffsets(document.activeElement, start, end);
      },
      { start, end },
    );
  const selNow = (pg) =>
    pg.evaluate(async () => {
      const { selectionOffsets } = await window.__PF_APP_IMPORT("/src/lib/caret.ts");
      return selectionOffsets(document.activeElement);
    });
  /** The store's history flags as a (no-op) delta carries them. */
  const history = (pg, canUndo, canRedo) =>
    pg.evaluate(({ canUndo, canRedo }) => window.__PF_QA_DELTA([], "w1", { canUndo, canRedo }), { canUndo, canRedo });
  /** A row focused by a finger and a 400 px soft keyboard up, the bar mounted. */
  const kbOnRow = async (pg, id, overlap = 400) => {
    await rowAt(pg, id, 300);
    await tapText(pg, id);
    await kbShow(pg, { overlap });
    await settle(pg, 60);
  };

  // K1 (desktop): no keyboard toolbar, a row focused and the event sent.
  const dk1 = await kbPage();
  {
    const t = await rowText(dk1, "s1-a").boundingBox();
    await dk1.mouse.click(t.x + 12, t.y + 8);
    await settle(dk1);
  }
  const k1 = { focus: await focusOf(dk1), before: await dk1.evaluate(() => !!document.querySelector(".kb-bar")) };
  await kbShow(dk1, { overlap: 400 });
  await settle(dk1, 120);
  k1.after = await dk1.evaluate(() => !!document.querySelector(".kb-bar, .action-strip"));
  await dk1.close();
  log.k1 = k1;
  checks.push(["22c K1 (desktop): no keyboard toolbar — a row focused, before and after the keyboard event", k1.focus.editor && !k1.before && !k1.after]);

  // K2: the bar's shape on `kp` (1024) and `kph` (an iPhone, 390): outline mode, its actions in the
  // table's order, Dismiss outside the scrolling row; equal computed padding on the capsule (4),
  // the row (4), Dismiss's cell (4) and every button (8); the ink 8 px from the capsule's inner
  // edge on every side; every button's 44 px target landing on it, each centred in the row first;
  // z-index 65; 8 px above the page's bottom; `--pf-bottom-bar` its height + 16.
  const k2 = {};
  for (const [name, opts] of [["kp", {}], ["kph", { width: 390, height: 844, idiom: "phone" }]]) {
    const pg = await p12Page(opts);
    await kbOnRow(pg, "p12-20", name === "kph" ? 336 : 400);
    k2[name] = { look: await barLook(pg), hits: await barHits(pg), focus: await focusOf(pg) };
    await pg.screenshot({ path: `${OUT}/kb-k2-${name}.png` });
    const r = k2[name].look?.rect;
    if (r) await pg.screenshot({ path: `${OUT}/kb-k2-${name}-bar.png`, clip: { x: Math.max(0, r.left - 8), y: r.top - 8, width: Math.min(r.w + 16, k2[name].look.iw - Math.max(0, r.left - 8)), height: r.h + 16 } });
    await pg.close();
  }
  log.k2 = k2;
  const eqPad = (p, v) => !!p && p.every((x) => x === v);
  for (const name of ["kp", "kph"]) {
    const { look: L, hits: H, focus: F } = k2[name];
    checks.push([`22c K2 (${name}): a row focused + a soft keyboard — the bar, outline mode, role toolbar, its ${KB_ACTIONS.length} actions in the table's order, Dismiss pinned in its own cell outside the row`, !!L && F.editor && L.mode === "outline" && L.role === "toolbar" && L.label === "Keyboard toolbar" && same(L.actions, KB_ACTIONS) && L.dismissInCell && !L.dismissInRow]);
    checks.push([`22c K2 (${name}): computed padding equal on all four sides — capsule 4px, row 4px, Dismiss's cell 4px, every button 8px`, !!L && eqPad(L.pads.cap, "4px") && eqPad(L.pads.row, "4px") && eqPad(L.pads.cell, "4px") && L.pads.btns.every((p) => eqPad(p, "8px"))]);
    checks.push([`22c K2 (${name}): the ink inset — the first button 8 px from the capsule's inner edge left, top and bottom, Dismiss 8 px from its right`, !!L?.ink && ["left", "top", "bottom", "right"].every((k) => Math.abs(L.ink[k] - 8) <= 0.5)]);
    checks.push([`22c K2 (${name}): every button's 44 px target lands on it — 1 px inside each edge and at its centre — with the row scrolled to centre it`, KB_ACTIONS.every((a) => H[a]?.length === 5 && H[a].every(Boolean))]);
    checks.push([`22c K2 (${name}): z-index 65, its bottom 8 px above the page's bottom, --pf-bottom-bar its height + 16`, !!L && L.z === "65" && Math.abs(L.ih - L.rect.bottom - 8) <= 0.5 && Math.abs(parseFloat(L.bottomBar) - (L.rect.h + 16)) <= 0.5]);
  }

  // K3: no bar above a hardware keyboard's 80 px docked bar, an undocked keyboard or another app's
  // keyboard; a window wholly ABOVE a soft keyboard (overlap 0, height 400 — nothing resized) gets
  // the bar at its own bottom.
  const pk3 = await p12Page();
  await rowAt(pk3, "p12-20", 300);
  await tapText(pk3, "p12-20");
  const k3 = {};
  const barThere = (pg) => pg.evaluate(() => !!document.querySelector(".kb-bar"));
  await kbShow(pk3, { overlap: 80, height: 80 });
  k3.hardware = await barThere(pk3);
  await kbShow(pk3, { overlap: 400, docked: false });
  k3.undocked = await barThere(pk3);
  await kbShow(pk3, { overlap: 400, local: false });
  k3.foreign = await barThere(pk3);
  await kbShow(pk3, { overlap: 0, height: 400 });
  k3.above = await barLook(pk3);
  k3.focus = await focusOf(pk3);
  await pk3.close();
  log.k3 = { ...k3, above: k3.above && { mode: k3.above.mode, ih: k3.above.ih, bottom: k3.above.rect.bottom } };
  checks.push(["22c K3: no bar above a hardware keyboard's 80 px bar, an undocked keyboard, or another app's (local: false) keyboard", k3.focus.editor && k3.hardware === false && k3.undocked === false && k3.foreign === false]);
  // Review R26: with overlap 0 qa's emulation resizes nothing, so the page's height is not judged here.
  checks.push(["22c K3: a window wholly above a soft keyboard (overlap 0, height 400) — the bar shows (judged on the keyboard's height, never its overlap), in outline mode, at the page's own bottom", !!k3.above && k3.above.mode === "outline" && Math.abs(k3.above.ih - k3.above.rect.bottom - 8) <= 0.5]);

  // K4: each action by a trusted finger tap, read back as the invoke it sends (the stub records,
  // never applies — but `toggle_completed`). Every dispatched key reports `bridgedVia` "toolbar"
  // (a window capture logger with the app's own module, its `defaultPrevented` read a task later).
  const pk4 = await p12Page();
  await pk4.evaluate(async () => {
    const ni = await window.__PF_APP_IMPORT("/src/lib/nativeInput.ts");
    window.__K4 = [];
    window.addEventListener(
      "keydown",
      (e) => {
        const rec = { key: e.key, meta: e.metaKey, shift: e.shiftKey, alt: e.altKey, via: ni.bridgedVia(e), prevented: null };
        window.__K4.push(rec);
        setTimeout(() => (rec.prevented = e.defaultPrevented), 0);
      },
      true,
    );
  });
  await history(pk4, true, true);
  await kbOnRow(pk4, "p12-20");
  const id20 = "p12-20";
  const k4 = { rows: {} };
  const act = async (action, ms = 120) => {
    k4.rows[action] = (await focusOf(pk4)).row;
    const n = await callCount(pk4);
    await tapKb(pk4, action);
    await pk4.waitForTimeout(ms);
    return callsSince(pk4, n);
  };
  k4.indent = await act("indent");
  k4.outdent = await act("outdent");
  k4.moveUp = await act("moveUp");
  k4.moveDown = await act("moveDown");
  k4.complete = await act("complete");
  await selectIn(pk4, 0, 5);
  await settle(pk4, 60);
  k4.bold = await act("bold");
  await selectIn(pk4, 0, 5);
  await settle(pk4, 60);
  k4.italic = await act("italic");
  await selectIn(pk4, 0, 5);
  await settle(pk4, 60);
  k4.underline = await act("underline");
  // (Complete's toggle_completed delta carried "nothing to redo": the history flags again.)
  await history(pk4, true, true);
  await settle(pk4, 40);
  k4.undo = await act("undo");
  k4.redo = await act("redo");
  // Kind: the picker, its four items, Checkbox → set_kind checkbox — on the row being edited now
  // (Complete's ⌘Enter spawned the next sibling, as on the Mac, so the caret may have moved on).
  {
    k4.rows.kind = (await focusOf(pk4)).row;
    const n = await callCount(pk4);
    await tapKb(pk4, "kind");
    await pk4.waitForTimeout(150);
    k4.menu = await pk4.evaluate(() => [...document.querySelectorAll('[data-row-actions-menu] [role="menuitem"]')].map((i) => i.textContent.trim()));
    const cb = await pk4.locator('[data-row-actions-menu] [role="menuitem"]', { hasText: "Checkbox" }).boundingBox({ timeout: 2000 }).catch(() => null);
    if (cb) await pk4.touchscreen.tap(cb.x + cb.width / 2, cb.y + cb.height / 2);
    await pk4.waitForTimeout(200);
    k4.checkbox = await callsSince(pk4, n);
    k4.afterCheckbox = await focusOf(pk4);
    k4.menuAfter = await pk4.evaluate(() => !!document.querySelector("[data-row-actions-menu]"));
  }
  // Divider → set_kind line, focus cleared (a divider has no editor), the bar gone.
  {
    const n = await callCount(pk4);
    await tapKb(pk4, "kind");
    await pk4.waitForTimeout(150);
    const dv = await pk4.locator('[data-row-actions-menu] [role="menuitem"]', { hasText: "Divider" }).boundingBox({ timeout: 2000 }).catch(() => null);
    if (dv) await pk4.touchscreen.tap(dv.x + dv.width / 2, dv.y + dv.height / 2);
    await pk4.waitForTimeout(300);
    k4.divider = await callsSince(pk4, n);
    k4.afterDivider = { focus: await focusOf(pk4), bar: await barThere(pk4) };
  }
  k4.keys = await pk4.evaluate(() => window.__K4.map((r) => ({ ...r })));
  await pk4.close();
  // …and on a prompt's LIST line, Indent splices four spaces into the TEXT (no indent_node).
  const pk4b = await p12Page();
  {
    const n37 = P12_NODES.find((n) => n.id === "p12-37");
    await pk4b.evaluate((n) => window.__PF_QA_DELTA([{ type: "upsert", node: n }]), { ...n37, kind: "promptDraft", text: "- one\n- two" });
    await settle(pk4b, 200);
    await rowAt(pk4b, "p12-37", 300);
    await tapText(pk4b, "p12-37");
    await kbShow(pk4b, { overlap: 400 });
    await settle(pk4b, 60);
    await selectIn(pk4b, 11, 11);
    await settle(pk4b, 60);
    const n = await callCount(pk4b);
    await tapKb(pk4b, "indent");
    await pk4b.waitForTimeout(200);
    k4.listLine = await callsSince(pk4b, n);
  }
  await pk4b.close();
  log.k4 = k4;
  const one = (calls, cmd, args) => calls.length === 1 && calls[0].cmd === cmd && Object.entries(args).every(([k, v]) => same(calls[0].args[k], v));
  checks.push(["22c K4: Indent → indent_node for the row; Outdent → outdent_node", one(k4.indent, "indent_node", { node: id20 }) && one(k4.outdent, "outdent_node", { node: id20 })]);
  checks.push(["22c K4: on a prompt's list line Indent → a set_text with the line indented four spaces, and no indent_node", k4.listLine.length === 1 && k4.listLine[0].cmd === "set_text" && k4.listLine[0].args.text === "- one\n    - two" && !k4.listLine.some((c) => c.cmd === "indent_node")]);
  checks.push(["22c K4: Move up → move_node_by −1; Move down → move_node_by +1", one(k4.moveUp, "move_node_by", { node: id20, offset: -1 }) && one(k4.moveDown, "move_node_by", { node: id20, offset: 1 })]);
  checks.push(["22c K4: Complete → toggle_completed for the row (⌘Enter: the next sibling spawned, as on the Mac)", k4.complete.some((c) => c.cmd === "toggle_completed" && c.args.node === id20)]);
  const kindRow = k4.rows.kind;
  checks.push(["22c K4: Kind → the in-app picker with Bullet, Checkbox, Prompt, Divider; Checkbox → set_kind checkbox for the row being edited, the picker closed and the row still being edited", !!kindRow && same(k4.menu, ["Bullet", "Checkbox", "Prompt", "Divider"]) && one(k4.checkbox, "set_kind", { node: kindRow, kind: "checkbox" }) && !k4.menuAfter && k4.afterCheckbox.editor && k4.afterCheckbox.row === kindRow]);
  checks.push(["22c K4: Kind → Divider → set_kind line, then nothing focused and the bar gone", !!kindRow && one(k4.divider, "set_kind", { node: kindRow, kind: "line" }) && k4.afterDivider.focus.focusId === null && !k4.afterDivider.focus.editor && k4.afterDivider.bar === false]);
  const styled = (calls, field) => calls.length === 1 && calls[0].cmd === "set_text" && same(calls[0].args[field], [0, 5]) && calls[0].args.node === k4.rows.bold;
  checks.push(["22c K4: Bold / Italic / Underline with [0, 5] selected → a set_text whose bold / italic / underline ranges are [0, 5]", styled(k4.bold, "boldRanges") && styled(k4.italic, "italicRanges") && styled(k4.underline, "underlineRanges")]);
  checks.push(["22c K4: Undo → undo; Redo → redo", one(k4.undo, "undo", {}) && one(k4.redo, "redo", {})]);
  const k4Keys = ["Tab", "Tab", "ArrowUp", "ArrowDown", "Enter", "b", "i", "u", "z", "z", "2", "4"];
  checks.push(["22c K4: every key the bar dispatched reached the window as `toolbar` (bridgedVia), each prevented by the app's handler, in order", same(k4.keys.map((k) => k.key), k4Keys) && k4.keys.every((k) => k.via === "toolbar" && k.prevented === true)]);

  // K5: the caret survives a TRUSTED finger tap on Indent, Bold and Undo — the editor is still the
  // active element (after a blur WebKit keeps the [0, 5] range, so the offsets alone cannot fail).
  const pk5 = await p12Page();
  await history(pk5, true, true);
  await kbOnRow(pk5, "p12-20");
  const k5 = {};
  await tapKb(pk5, "indent");
  k5.indent = await focusOf(pk5);
  await selectIn(pk5, 0, 5);
  await settle(pk5, 60);
  await tapKb(pk5, "bold");
  k5.bold = { ...(await focusOf(pk5)), sel: await selNow(pk5) };
  await tapKb(pk5, "undo");
  k5.undo = await focusOf(pk5);
  k5.bar = await barThere(pk5);
  await pk5.close();
  log.k5 = k5;
  const editing = (f, id) => f.editor && f.row === id && f.focusId === id;
  checks.push(["22c K5: a trusted finger tap on Indent, Bold and Undo leaves the row's editor focused (the caret kept), the bar still up", editing(k5.indent, "p12-20") && editing(k5.bold, "p12-20") && editing(k5.undo, "p12-20") && k5.bar]);

  // K6: Dismiss is a BLUR, never Escape. On a non-empty row: nothing focused, no delete. On an EMPTY
  // new row with a non-empty row above it: the defocus prune's delete_node — the same invoke the
  // desktop's click-away sends — and nothing focused (Escape would have focused the row above).
  const pk6 = await p12Page();
  await kbOnRow(pk6, "p12-20");
  const k6 = {};
  {
    const n = await callCount(pk6);
    await tapKb(pk6, "dismiss");
    await pk6.waitForTimeout(150);
    k6.plain = { calls: await callsSince(pk6, n), focus: await focusOf(pk6), bar: await barThere(pk6) };
  }
  await kbHide(pk6);
  await pk6.evaluate((n) => window.__PF_QA_DELTA([{ type: "upsert", node: n }]), { ...P12_NODES.find((x) => x.id === "p12-20"), id: "p12-empty", text: "", position: 20 * 1024 + 512 });
  await settle(pk6, 200);
  await pk6.evaluate(async () => (await window.__PF_APP_IMPORT("/src/state/windowState.ts")).useWindowState.getState().focusNode("p12-empty", "main", { type: "end" }));
  await settle(pk6, 120);
  await kbShow(pk6, { overlap: 400 });
  await settle(pk6, 60);
  k6.emptyFocused = await focusOf(pk6);
  {
    const n = await callCount(pk6);
    await tapKb(pk6, "dismiss");
    await pk6.waitForTimeout(250);
    k6.empty = { calls: await callsSince(pk6, n), focus: await focusOf(pk6) };
  }
  await pk6.close();
  // The desktop's click-away from the same empty row.
  const dk6 = await kbPage();
  await rowAt(dk6, "p12-20", 300);
  await dk6.evaluate((n) => window.__PF_QA_DELTA([{ type: "upsert", node: n }]), { ...P12_NODES.find((x) => x.id === "p12-20"), id: "p12-empty", text: "", position: 20 * 1024 + 512 });
  await settle(dk6, 200);
  await dk6.evaluate(async () => (await window.__PF_APP_IMPORT("/src/state/windowState.ts")).useWindowState.getState().focusNode("p12-empty", "main", { type: "end" }));
  await settle(dk6, 150);
  {
    const n = await callCount(dk6);
    const t = await rowText(dk6, "p12-18").boundingBox();
    await dk6.mouse.click(t.x + 12, t.y + 8);
    await dk6.waitForTimeout(250);
    k6.desktop = await callsSince(dk6, n);
  }
  await dk6.close();
  log.k6 = k6;
  const del = (calls) => calls.filter((c) => c.cmd === "delete_node");
  checks.push(["22c K6: Dismiss on a non-empty row — nothing focused (activeElement body), the bar gone, no delete_node", k6.plain.focus.tag === "body" && k6.plain.focus.focusId === null && !k6.plain.bar && del(k6.plain.calls).length === 0]);
  checks.push(["22c K6: Dismiss on an EMPTY new row with a row above — the defocus prune's delete_node for it (the desktop's click-away sends the same), and nothing focused (Escape would focus the row above)", k6.emptyFocused.row === "p12-empty" && same(del(k6.empty.calls).map((c) => c.args), [{ node: "p12-empty" }]) && same(del(k6.desktop).map((c) => c.args), [{ node: "p12-empty" }]) && k6.empty.focus.focusId === null && k6.empty.focus.tag === "body"]);

  // K7: a row's note → `note` mode: Undo, Redo, Dismiss only.
  const pk7 = await p12Page();
  {
    const n36 = P12_NODES.find((n) => n.id === "p12-36");
    await pk7.evaluate((n) => window.__PF_QA_DELTA([{ type: "upsert", node: n }]), { ...n36, note: "a note\nline two" });
    await settle(pk7, 200);
    await rowAt(pk7, "p12-36", 300);
    const nb = await pk7.locator('.node-row[data-node-id="p12-36"] .node-note-static').first().boundingBox();
    await pk7.touchscreen.tap(nb.x + 12, nb.y + 6);
    await settle(pk7, 150);
    await kbShow(pk7, { overlap: 400 });
    await settle(pk7, 60);
  }
  const k7 = { look: await barLook(pk7), active: await pk7.evaluate(() => document.activeElement?.className ?? null) };
  await pk7.close();
  log.k7 = { mode: k7.look?.mode, actions: k7.look?.actions, active: k7.active };
  checks.push(["22c K7: a row's note focused → `note` mode, its buttons Undo, Redo, Dismiss only", String(k7.active).includes("note-textarea") && k7.look?.mode === "note" && same(k7.look.actions, ["undo", "redo", "dismiss"])]);

  // K8: the template sheet → `sheet` mode. Its body: type, then the bar's Undo → the text is back
  // and no `undo` invoke (the body's own history); its name: type, Undo → the name is back, with no
  // `execCommand("undo")` (the name field keeps a model history on mobile, Phase 3).
  const pk8 = await p12Page();
  await pk8.evaluate(() => {
    window.__K8_EXEC = [];
    const orig = document.execCommand.bind(document);
    document.execCommand = (cmd, ...rest) => {
      window.__K8_EXEC.push(cmd);
      return orig(cmd, ...rest);
    };
  });
  await pk8.evaluate(() => window.__PF_QA_EVENT("templates-menu-action", { action: "new" }));
  await pk8.waitForSelector(".tpl-sheet", { timeout: 5000 });
  await settle(pk8, 300);
  const k8 = {};
  {
    const ed = await pk8.locator(".tpl-editor").boundingBox();
    await pk8.touchscreen.tap(ed.x + 20, ed.y + 12);
    await settle(pk8, 100);
    await kbShow(pk8, { overlap: 400 });
    await settle(pk8, 60);
    k8.bodyBefore = await pk8.evaluate(() => document.querySelector(".tpl-editor").innerText);
    await pk8.keyboard.type("abc");
    await settle(pk8, 600);
    k8.bodyTyped = await pk8.evaluate(() => document.querySelector(".tpl-editor").innerText);
    k8.bodyLook = await barLook(pk8);
    const n = await callCount(pk8);
    await tapKb(pk8, "undo");
    await settle(pk8, 120);
    k8.bodyAfter = await pk8.evaluate(() => ({ text: document.querySelector(".tpl-editor").innerText, active: document.activeElement?.className ?? null }));
    k8.bodyCalls = await callsSince(pk8, n);
  }
  {
    const nm = await pk8.locator(".tpl-name").boundingBox();
    await pk8.touchscreen.tap(nm.x + 20, nm.y + nm.height / 2);
    await settle(pk8, 100);
    k8.nameBefore = await pk8.evaluate(() => document.querySelector(".tpl-name").value);
    await pk8.keyboard.type("xyz");
    await settle(pk8, 600);
    k8.nameTyped = await pk8.evaluate(() => document.querySelector(".tpl-name").value);
    k8.nameLook = await barLook(pk8);
    const n = await callCount(pk8);
    const ex = await pk8.evaluate(() => window.__K8_EXEC.length);
    await tapKb(pk8, "undo");
    await settle(pk8, 120);
    k8.nameAfter = await pk8.evaluate(() => ({ value: document.querySelector(".tpl-name").value, active: document.activeElement?.className ?? null }));
    k8.nameCalls = await callsSince(pk8, n);
    k8.exec = await pk8.evaluate((ex) => window.__K8_EXEC.slice(ex), ex);
  }
  await pk8.close();
  log.k8 = { ...k8, bodyLook: k8.bodyLook && { mode: k8.bodyLook.mode, actions: k8.bodyLook.actions, aria: k8.bodyLook.aria }, nameLook: k8.nameLook && { mode: k8.nameLook.mode, actions: k8.nameLook.actions } };
  checks.push(["22c K8: the template body → `sheet` mode (Undo, Redo, Dismiss, both enabled); typed, then the bar's Undo → its text back, no undo invoke, still editing it", k8.bodyLook?.mode === "sheet" && same(k8.bodyLook.actions, ["undo", "redo", "dismiss"]) && k8.bodyLook.aria.undo === null && k8.bodyLook.aria.redo === null && k8.bodyTyped !== k8.bodyBefore && k8.bodyAfter.text === k8.bodyBefore && String(k8.bodyAfter.active).includes("tpl-editor") && !k8.bodyCalls.some((c) => c.cmd === "undo")]);
  checks.push(["22c K8: the template's name → `sheet` mode; typed, then Undo → the name back, no undo invoke and no execCommand(\"undo\")", k8.nameLook?.mode === "sheet" && k8.nameTyped === k8.nameBefore + "xyz" && k8.nameAfter.value === k8.nameBefore && String(k8.nameAfter.active).includes("tpl-name") && !k8.nameCalls.some((c) => c.cmd === "undo") && !k8.exec.includes("undo")]);

  // K9: the pairing field → `field` mode, Dismiss alone (the capsule hugging it at the right).
  const pk9 = await mobilePage(EMPTY);
  await pk9.waitForSelector(".pair-screen", { timeout: 15000 });
  await pk9.locator(".pair-input").click();
  await pk9.waitForTimeout(100);
  await kbShow(pk9, { overlap: 400 });
  await frames2(pk9);
  const k9 = { look: await barLook(pk9), active: await pk9.evaluate(() => document.activeElement?.hasAttribute("data-pair-field") ?? false) };
  await pk9.close();
  log.k9 = { mode: k9.look?.mode, actions: k9.look?.actions, rect: k9.look?.rect, active: k9.active };
  checks.push(["22c K9: the pairing field → `field` mode, Dismiss alone, inside the window at its right", k9.active && k9.look?.mode === "field" && same(k9.look.actions, ["dismiss"]) && k9.look.rect.right <= k9.look.iw - 7.5 && k9.look.rect.left > k9.look.iw / 2]);

  // K10: behind an ask the bar cannot be reached — the point at its centre is the ask's — and a
  // toolbar ⌘Z dispatched there sends no undo (AskHost swallows it).
  const pk10 = await p12Page();
  await history(pk10, true, true);
  await kbOnRow(pk10, "p12-20");
  const k10 = {};
  k10.bar = await barLook(pk10);
  await pk10.evaluate(async () => {
    void (await window.__PF_APP_IMPORT("/src/lib/confirm.ts")).confirmAction("Delete it?", { title: "Delete" });
  });
  await pk10.waitForSelector(".sds-modal-scrim", { timeout: 5000 });
  await settle(pk10, 300);
  {
    const n = await callCount(pk10);
    k10.at = await pk10.evaluate(() => {
      const bar = document.querySelector(".kb-bar");
      if (!bar) return { mounted: false, inAsk: false, inBar: false };
      const r = bar.getBoundingClientRect();
      const at = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return { mounted: !!bar, inAsk: !!at?.closest(".sds-modal-scrim"), inBar: !!at?.closest(".kb-bar") };
    });
    await pk10.evaluate(async () => {
      const ni = await window.__PF_APP_IMPORT("/src/lib/nativeInput.ts");
      ni.dispatchKey(ni.TOOLBAR_KEYS.undo, "toolbar");
      document.querySelector('.kb-bar [data-kb-action="undo"]')?.click();
    });
    await pk10.waitForTimeout(150);
    k10.calls = await callsSince(pk10, n);
  }
  await pk10.close();
  log.k10 = k10;
  checks.push(["22c K10: behind an ask — the point at the bar's centre is the ask's scrim, and a toolbar ⌘Z (dispatched, and the Undo button's own click) sends no undo", !!k10.bar && k10.at.inAsk && !k10.at.inBar && !k10.calls.some((c) => c.cmd === "undo")]);

  // K11 (an iPhone): the group row scrolls sideways; Dismiss stays visible inside the window.
  const k11 = k2.kph.look;
  checks.push(["22c K11 (iPhone, 390): the group row is wider than its box (it scrolls sideways), Dismiss visible inside the window", !!k11?.row && k11.row.sw > k11.row.cw && k11.dismiss.right <= k11.iw && k11.dismiss.left >= 0 && k11.dismiss.w > 30]);

  // K12: the house rule's highlights. A finger (`kp`): `:active` fills at once (read at the
  // touchstart), the click reads the 200 ms fade back; 250 ms later the button keeps the sticky
  // `:hover` a trusted tap leaves, finger mode is still on, and NO hover fill (keyed on
  // `:root:not([data-finger])`). The trackpad (`kpm`, no touchscreen): hovered → the fill at once
  // (0s); un-hovered → 0.2s.
  const pk12 = await p12Page();
  await kbOnRow(pk12, "p12-20");
  const k12 = { stamps: await pk12.evaluate(() => ({ finger: document.documentElement.hasAttribute("data-finger"), pointer: document.documentElement.dataset.pointer ?? null })) };
  await pk12.evaluate(() => {
    const b = document.querySelector('.kb-bar [data-kb-action="moveDown"]');
    window.__K12 = {};
    if (!b) return;
    const read = () => {
      const cs = getComputedStyle(b);
      return { bg: cs.backgroundColor, dur: cs.transitionDuration, active: b.matches(":active") };
    };
    b.addEventListener("touchstart", () => (window.__K12.start = read()), { passive: true });
    b.addEventListener("click", () => (window.__K12.click = read()));
  });
  await tapKb(pk12, "moveDown");
  await pk12.waitForTimeout(250);
  k12.finger = await pk12.evaluate(() => {
    const b = document.querySelector('.kb-bar [data-kb-action="moveDown"]');
    if (!b) return { missing: true };
    const cs = getComputedStyle(b);
    return { ...window.__K12, hover: b.matches(":hover"), finger: document.documentElement.hasAttribute("data-finger"), bg: cs.backgroundColor };
  });
  await pk12.close();
  const pk12m = await p12Page({ touch: false });
  {
    await rowAt(pk12m, "p12-20", 300);
    const t = await rowText(pk12m, "p12-20").boundingBox();
    await pk12m.mouse.click(t.x + 12, t.y + 8);
    await settle(pk12m);
    await kbShow(pk12m, { overlap: 400 });
    await settle(pk12m, 60);
    const bb = (await pk12m.locator('.kb-bar [data-kb-action="moveDown"]').boundingBox({ timeout: 2000 }).catch(() => null)) ?? { x: 0, y: 400, width: 0, height: 0 };
    await pk12m.mouse.move(bb.x + bb.width / 2, bb.y + bb.height / 2, { steps: 3 });
    await frames2(pk12m);
    const read = () =>
      pk12m.evaluate(() => {
        const b = document.querySelector('.kb-bar [data-kb-action="moveDown"]');
        if (!b) return { missing: true };
        const cs = getComputedStyle(b);
        return { hover: b.matches(":hover"), bg: cs.backgroundColor, dur: cs.transitionDuration, finger: document.documentElement.hasAttribute("data-finger") };
      });
    k12.hovered = await read();
    await pk12m.mouse.move(bb.x + bb.width / 2, bb.y - 200, { steps: 3 });
    await frames2(pk12m);
    k12.left = await read();
  }
  await pk12m.close();
  log.k12 = k12;
  const FILL = "rgba(255, 255, 255, 0.1)";
  checks.push(["22c K12 (finger): finger mode on (data-finger, data-pointer touch); the pressed fill arrives at once (:active at the touchstart, 0s) and the click reads the 200 ms fade back", k12.stamps.finger && k12.stamps.pointer === "touch" && k12.finger.start?.active === true && k12.finger.start.bg === FILL && k12.finger.start.dur === "0s" && k12.finger.click?.dur === "0.2s"]);
  checks.push(["22c K12 (finger): 250 ms after the tap the button keeps the sticky :hover, finger mode is still on, and no hover fill shows", k12.finger.hover === true && k12.finger.finger === true && k12.finger.bg === "rgba(0, 0, 0, 0)"]);
  checks.push(["22c K12 (trackpad): hovered — the fill at once (0s); un-hovered — the 0.2s fade", k12.hovered.finger === false && k12.hovered.hover && k12.hovered.bg === FILL && k12.hovered.dur === "0s" && !k12.left.hover && k12.left.dur === "0.2s"]);

  // K13: an inert Redo (`{canUndo: false, canRedo: false}`) is `aria-disabled`, never `disabled`:
  // a trusted trackpad click (`kpm`) and a finger tap (`kp`) on it keep the editor and its
  // selection, and send no redo.
  const k13 = {};
  for (const [name, touch] of [["kpm", false], ["kp", true]]) {
    const pg = await p12Page({ touch });
    await rowAt(pg, "p12-20", 300);
    if (touch) await tapText(pg, "p12-20");
    else {
      const t = await rowText(pg, "p12-20").boundingBox();
      await pg.mouse.click(t.x + 12, t.y + 8);
      await settle(pg);
    }
    await kbShow(pg, { overlap: 400 });
    await history(pg, false, false);
    await settle(pg, 60);
    await selectIn(pg, 1, 4);
    await settle(pg, 60);
    const n = await callCount(pg);
    const bb = await pg.locator('.kb-bar [data-kb-action="redo"]').boundingBox({ timeout: 2000 }).catch(() => null);
    if (bb && touch) await pg.touchscreen.tap(bb.x + bb.width / 2, bb.y + bb.height / 2);
    else if (bb) await pg.mouse.click(bb.x + bb.width / 2, bb.y + bb.height / 2);
    await settle(pg, 80);
    k13[name] = { look: await barLook(pg), focus: await focusOf(pg), sel: await selNow(pg), calls: await callsSince(pg, n) };
    await pg.close();
  }
  log.k13 = Object.fromEntries(Object.entries(k13).map(([k, v]) => [k, { aria: v.look?.aria, focus: v.focus, sel: v.sel, calls: v.calls.map((c) => c.cmd) }]));
  for (const name of ["kpm", "kp"]) {
    const r = k13[name];
    checks.push([`22c K13 (${name === "kp" ? "finger" : "trackpad"}): with nothing to undo or redo, Undo and Redo are aria-disabled (no button carries \`disabled\`); a press on Redo keeps the editor and its [1, 4] selection and sends no redo`, r.look?.aria.redo === "true" && r.look.aria.undo === "true" && r.look.disabledAttr === 0 && editing(r.focus, "p12-20") && r.sel?.start === 1 && r.sel?.end === 4 && !r.calls.some((c) => c.cmd === "redo")]);
  }

  // K14: Bold / Italic / Underline are inert on a collapsed caret (a press sends no set_text) and
  // live over a selection.
  const pk14 = await p12Page();
  await kbOnRow(pk14, "p12-20");
  await selectIn(pk14, 2, 2);
  await settle(pk14, 60);
  const k14 = { collapsed: (await barLook(pk14))?.aria ?? {} };
  {
    const n = await callCount(pk14);
    await tapKb(pk14, "bold");
    await pk14.waitForTimeout(150);
    k14.calls = await callsSince(pk14, n);
  }
  await selectIn(pk14, 0, 5);
  await settle(pk14, 60);
  k14.selected = (await barLook(pk14))?.aria ?? {};
  await pk14.close();
  log.k14 = k14;
  checks.push(["22c K14: on a collapsed caret Bold, Italic and Underline are aria-disabled and a tap on Bold sends no set_text; over [0, 5] all three are live", ["bold", "italic", "underline"].every((a) => k14.collapsed[a] === "true" && k14.selected[a] === null) && !k14.calls.some((c) => c.cmd === "set_text")]);

  // K15: the Kind button says it opens a menu and whether its menu is up; deleting the row while
  // the picker is up closes it.
  const pk15 = await p12Page();
  await kbOnRow(pk15, "p12-20");
  const kindAttrs = (pg) => pg.evaluate(() => {
    const b = document.querySelector('.kb-bar [data-kb-action="kind"]');
    return b ? { popup: b.getAttribute("aria-haspopup"), expanded: b.getAttribute("aria-expanded") } : null;
  });
  const k15 = { rest: await kindAttrs(pk15) };
  await tapKb(pk15, "kind");
  await pk15.waitForTimeout(150);
  k15.open = { ...(await kindAttrs(pk15)), menu: await pk15.evaluate(() => !!document.querySelector("[data-row-actions-menu]")) };
  await pk15.evaluate(() => window.__PF_QA_DELTA([{ type: "delete", id: "p12-20" }]));
  await pk15.waitForTimeout(250);
  k15.deleted = { menu: await pk15.evaluate(() => !!document.querySelector("[data-row-actions-menu]")) };
  await pk15.close();
  log.k15 = k15;
  checks.push(["22c K15: the Kind button says aria-haspopup=menu and aria-expanded true only while its picker is up; the row deleted under it closes the picker", k15.rest?.popup === "menu" && k15.rest.expanded === "false" && k15.open.popup === "menu" && k15.open.expanded === "true" && k15.open.menu && !k15.deleted.menu]);

  // K16: the entrance rides the keyboard — at a `show` with a 250 ms keyboard the bar starts
  // translated down (sampled each frame from the event) and rests at `none` after its
  // transitionend; with reduced motion it is `none` at once.
  const entrance = async (reduce) => {
    const pg = await p12Page();
    if (reduce) await pg.emulateMedia({ reducedMotion: "reduce" });
    await rowAt(pg, "p12-20", 300);
    await tapText(pg, "p12-20");
    await pg.evaluate(() => {
      window.__K16 = { samples: [], ended: false };
      const t0 = performance.now();
      const tick = () => {
        const bar = document.querySelector(".kb-bar");
        if (bar) {
          if (!bar.__k16) {
            bar.__k16 = true;
            bar.addEventListener("transitionend", (e) => e.target === bar && (window.__K16.ended = true));
          }
          window.__K16.samples.push(getComputedStyle(bar).transform);
        }
        if (performance.now() - t0 < 900) requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });
    await kbShow(pg, { overlap: 400, duration: 250 });
    await pg.waitForTimeout(800);
    const out = await pg.evaluate(() => ({ ...window.__K16, end: document.querySelector(".kb-bar") ? getComputedStyle(document.querySelector(".kb-bar")).transform : null }));
    await pg.close();
    return out;
  };
  const ty = (m) => {
    const x = /^matrix\(([^)]+)\)$/.exec(m ?? "");
    return x ? parseFloat(x[1].split(",")[5]) : m === "none" ? 0 : NaN;
  };
  const k16 = { motion: await entrance(false), still: await entrance(true) };
  log.k16 = { motion: { first: k16.motion.samples.slice(0, 3), n: k16.motion.samples.length, end: k16.motion.end, ended: k16.motion.ended }, still: { first: k16.still.samples.slice(0, 2), end: k16.still.end } };
  checks.push(["22c K16: at a 250 ms keyboard show the bar's first frame is translated down (translateY > 0) and it rests at none after its transitionend", ty(k16.motion.samples[0]) > 0 && k16.motion.ended && k16.motion.end === "none"]);
  checks.push(["22c K16: with prefers-reduced-motion, the bar is at none from its first frame", k16.still.samples.length > 0 && k16.still.samples.every((m) => m === "none") && k16.still.end === "none"]);

  // K17 (review R10): a toolbar key that carries the row being edited far outside the rendered
  // window keeps its editor — the SAME element, focused in the delta's (or the tap's) own task and a
  // task later, never <body>, its caret where it was, no other editor ever focused — and the row is
  // then scrolled back into view: on mobile the focused row stays mounted (OutlineView's
  // rangeExtractor, `focusKeep`), as Phase 11 keeps a finger's lifted row. Without it the editor
  // unmounted in that commit and a new one was focused a task later, after the focus effect's scroll
  // — a focus iOS starts no input session for (a caret with no keyboard; design-p12 §0 risk 3). The
  // stub records an invoke and never applies it, so each case delivers the store's own delta for it:
  // Move Down past an expanded sibling of 30 children (the row near the box's bottom), Outdent of a
  // row with 60 more later siblings (store.rs: after its parent), and Indent under a COLLAPSED
  // sibling of 30, whose destination expand moves the row inside the tap.
  const recOf = (pg, id) => pg.evaluate(async (id) => (await window.__PF_APP_IMPORT("/src/state/mirror.ts")).mirror.get(id), id);
  const upsertAll = (pg, nodes) => pg.evaluate((nodes) => window.__PF_QA_DELTA(nodes.map((n) => ({ type: "upsert", node: n }))), nodes);
  /** Arm the watch on the focused editor: the element, its caret, and every focusin from now on
   * (whether it was that element); one-shot reads when `cmd`'s invoke is sent — two microtasks
   * later (after React's sync flush) and a task later. */
  const keepArm = (pg, cmd = null) =>
    pg.evaluate(
      async (cmd) => {
        const { selectionOffsets } = await window.__PF_APP_IMPORT("/src/lib/caret.ts");
        const w = (window.__K17 = { ed: document.activeElement, caret: selectionOffsets(document.activeElement), focusins: [], tap: null });
        w.look = () => ({ connected: w.ed.isConnected, active: document.activeElement === w.ed, body: document.activeElement === document.body });
        if (!window.__K17_ON) {
          window.__K17_ON = true;
          document.addEventListener("focusin", (e) => window.__K17.focusins.push(e.target === window.__K17.ed), true);
          const inv = window.__TAURI_INTERNALS__.invoke;
          window.__TAURI_INTERNALS__.invoke = (c, a, o) => {
            const k = window.__K17;
            if (k.cmd === c && !k.tap) {
              const t = (k.tap = {});
              queueMicrotask(() => queueMicrotask(() => (t.now = k.look())));
              setTimeout(() => (t.next = k.look()), 0);
            }
            return inv(c, a, o);
          };
        }
        w.cmd = cmd;
      },
      cmd,
    );
  /** Deliver `nodes` as a peer's delta and read the watch in that task (after its microtasks) and a
   * task later. */
  const keepDelta = (pg, nodes) =>
    pg.evaluate(async (nodes) => {
      const w = window.__K17;
      window.__PF_QA_DELTA(nodes.map((n) => ({ type: "upsert", node: n })));
      for (let i = 0; i < 6; i++) await Promise.resolve();
      const now = w.look();
      await new Promise((r) => setTimeout(r, 0));
      return { now, next: w.look() };
    }, nodes);
  /** The watch at rest: the editor, its caret, the focusins, and whether its row is inside the box. */
  const keepEnd = (pg) =>
    pg.evaluate(async () => {
      const { selectionOffsets } = await window.__PF_APP_IMPORT("/src/lib/caret.ts");
      const w = window.__K17;
      const sc = document.querySelector(".outline-scroll").getBoundingClientRect();
      const r = w.ed.isConnected ? w.ed.getBoundingClientRect() : null;
      return { ...w.look(), caret0: w.caret, caret: w.ed.isConnected ? selectionOffsets(w.ed) : null, others: w.focusins.filter((x) => !x).length, inView: !!r && r.bottom > sc.top && r.top < sc.bottom, tap: w.tap };
    });
  const k17 = {};
  {
    // Move Down past an expanded sibling of 30 children, the row near the bottom of the box.
    const pg = await p12Page();
    const b21 = await recOf(pg, "p12-21");
    await upsertAll(pg, Array.from({ length: 30 }, (_, k) => ({ ...b21, id: `k17y-${k}`, parent: "p12-21", text: `k17y-${k}`, position: k * 1024 })));
    await settle(pg, 120);
    await rowAt(pg, "p12-20", 820);
    await tapText(pg, "p12-20");
    await kbShow(pg, { overlap: 400 });
    await settle(pg, 60);
    await selectIn(pg, 4, 4);
    await settle(pg, 40);
    const y = await pg.evaluate(() => document.activeElement.getBoundingClientRect().top);
    await keepArm(pg);
    const n = await callCount(pg);
    await tapKb(pg, "moveDown");
    const sent = await callsSince(pg, n);
    const rec = await recOf(pg, "p12-20");
    const d = await keepDelta(pg, [{ ...rec, position: 21 * 1024 + 512 }]);
    await settle(pg, 300);
    k17.moveDown = { sent: sent.map((c) => c.cmd), y, ...d, end: await keepEnd(pg), bar: await barThere(pg) };
    await pg.close();
  }
  {
    // Outdent of p12-1 with 60 more later siblings: the store moves it after its parent, p12.
    const pg = await p12Page();
    const b1 = await recOf(pg, "p12-1");
    await upsertAll(pg, Array.from({ length: 60 }, (_, k) => ({ ...b1, id: `k17x-${k}`, text: `k17x-${k}`, position: 1100 + k })));
    await settle(pg, 120);
    await kbOnRow(pg, "p12-1");
    await selectIn(pg, 4, 4);
    await settle(pg, 40);
    await keepArm(pg);
    const n = await callCount(pg);
    await tapKb(pg, "outdent");
    const sent = await callsSince(pg, n);
    const rec = await recOf(pg, "p12-1");
    const d = await keepDelta(pg, [{ ...rec, parent: null, position: 7168 }]);
    await settle(pg, 300);
    k17.outdent = { sent: sent.map((c) => c.cmd), ...d, end: await keepEnd(pg), bar: await barThere(pg) };
    await pg.close();
  }
  {
    // Indent under a COLLAPSED previous sibling of 30 children: the destination expand, inside the
    // tap and before the invoke, pushes the row 30 rows down; then the store's delta.
    const pg = await p12Page();
    const b19 = await recOf(pg, "p12-19");
    await upsertAll(pg, Array.from({ length: 30 }, (_, k) => ({ ...b19, id: `k17z-${k}`, parent: "p12-19", text: `k17z-${k}`, position: k * 1024 })));
    await pg.evaluate(async () => (await window.__PF_APP_IMPORT("/src/state/windowState.ts")).useWindowState.getState().setCollapsed("p12-19", true));
    await settle(pg, 400);
    await kbOnRow(pg, "p12-20");
    await rowAt(pg, "p12-20", 820);
    await selectIn(pg, 4, 4);
    await settle(pg, 40);
    await keepArm(pg, "indent_node");
    const n = await callCount(pg);
    await tapKb(pg, "indent");
    await settle(pg, 300);
    const sent = await callsSince(pg, n);
    const mid = await keepEnd(pg);
    const rec = await recOf(pg, "p12-20");
    const d = await keepDelta(pg, [{ ...rec, parent: "p12-19", position: 30 * 1024 }]);
    await settle(pg, 300);
    k17.indent = { sent: sent.map((c) => c.cmd), tap: mid.tap, mid: { connected: mid.connected, active: mid.active }, ...d, end: await keepEnd(pg), bar: await barThere(pg) };
    await pg.close();
  }
  log.k17 = k17;
  const keptIn = (l) => !!l && l.connected && l.active && !l.body;
  const keptEnd = (e) => keptIn(e) && e.others === 0 && same(e.caret, e.caret0) && e.caret0?.start === 4 && e.inView;
  checks.push(["22c K17 (review R10): Move Down past an expanded sibling of 30 children, the row near the box's bottom — move_node_by sent, and through the store's delta the SAME editor stays focused (its task and the next, never <body>), its caret at 4, no other editor focused, the row back in view, the bar up", same(k17.moveDown.sent, ["move_node_by"]) && k17.moveDown.y > 700 && keptIn(k17.moveDown.now) && keptIn(k17.moveDown.next) && keptEnd(k17.moveDown.end) && k17.moveDown.bar]);
  checks.push(["22c K17 (review R10): Outdent of a row with 60 more later siblings (the store moves it after its parent) — outdent_node sent, and the same editor stays focused through the delta, its caret kept, the row back in view", same(k17.outdent.sent, ["outdent_node"]) && keptIn(k17.outdent.now) && keptIn(k17.outdent.next) && keptEnd(k17.outdent.end) && k17.outdent.bar]);
  checks.push(["22c K17 (review R10): Indent under a COLLAPSED sibling of 30 children — its expand moves the row inside the tap, and the same editor is focused in the tap's own task and the next, then through the store's delta, its caret kept, the row in view", same(k17.indent.sent, ["indent_node"]) && keptIn(k17.indent.tap?.now) && keptIn(k17.indent.tap?.next) && keptIn(k17.indent.mid) && keptIn(k17.indent.now) && keptIn(k17.indent.next) && keptEnd(k17.indent.end) && k17.indent.bar]);

  // A7: the template sheet above the bar — on `kph` with a 336 px keyboard and on `kp` with 700,
  // the two stagings where `--pf-vh − bar − 88` is below the sheet's 52em cap, so the bar's term
  // decides its height. The bar is up (`--pf-bottom-bar` > 0, the precondition); the sheet is
  // `--pf-vh − --pf-bottom-bar − 88` tall within 1 px; its backdrop still covers the whole page
  // (inset 0) with a bottom padding of 16 + the bar, and the sheet ends above the bar.
  const a7 = {};
  for (const [name, opts, overlap] of [["kph", { width: 390, height: 844, idiom: "phone" }, 336], ["kp", {}, 700]]) {
    const pg = await p12Page(opts);
    await pg.evaluate(() => window.__PF_QA_EVENT("templates-menu-action", { action: "new" }));
    await pg.waitForSelector(".tpl-sheet", { timeout: 5000 });
    await settle(pg, 300);
    const ed = await pg.locator(".tpl-editor").boundingBox();
    await pg.touchscreen.tap(ed.x + 20, ed.y + 12);
    await settle(pg, 100);
    await kbShow(pg, { overlap });
    await settle(pg, 250);
    a7[name] = await pg.evaluate(() => {
      const root = getComputedStyle(document.documentElement);
      const sheet = document.querySelector(".tpl-sheet").getBoundingClientRect();
      const bd = getComputedStyle(document.querySelector(".tpl-backdrop"));
      return {
        ih: window.innerHeight,
        vh: parseFloat(root.getPropertyValue("--pf-vh")),
        bar: parseFloat(root.getPropertyValue("--pf-bottom-bar")),
        mode: document.querySelector(".kb-bar")?.dataset.mode ?? null,
        sheetH: sheet.height,
        sheetBottom: sheet.bottom,
        cap: parseFloat(getComputedStyle(document.querySelector(".tpl-sheet")).fontSize) * 52,
        inset: [bd.top, bd.right, bd.bottom, bd.left],
        padB: parseFloat(bd.paddingBottom),
      };
    });
    await pg.close();
  }
  log.a7 = a7;
  for (const name of ["kph", "kp"]) {
    const r = a7[name];
    checks.push([`22b A7 (${name}, from C4): the template body focused over a soft keyboard — the bar up in sheet mode (--pf-bottom-bar ${r.bar}px > 0) and the sheet's 52em cap not binding`, r.mode === "sheet" && r.bar > 0 && r.vh - r.bar - 88 < r.cap]);
    checks.push([`22b A7 (${name}): the sheet is --pf-vh − --pf-bottom-bar − 88 tall within 1 px (${Math.round(r.sheetH)} vs ${Math.round(r.vh - r.bar - 88)})`, Math.abs(r.sheetH - (r.vh - r.bar - 88)) <= 1]);
    checks.push([`22b A7 (${name}): the backdrop still covers the page (inset 0) with a bottom padding of 16 + the bar, and the sheet ends above the bar`, r.inset.every((v) => v === "0px") && Math.abs(r.padB - (16 + r.bar)) <= 0.5 && r.sheetBottom <= r.ih - r.bar + 0.5]);
  }

  // ---- 22d · visible undo and redo in the TopBar (C5) --------------------------------------------
  // Mobile only (`caps.visibleUndo`): Undo and Redo first in the TopBar's right group, `aria-disabled`
  // (never `disabled`) from the store's own history, their mousedown prevented (the caret and the
  // soft keyboard stay), refused behind a question or the template sheet as the iPad menu bar's are,
  // and hidden below 420 CSS px of window width. U1 (22a) shows the mobile page gained exactly these
  // two and the desktop nothing.
  const topUndo = (pg) =>
    pg.evaluate(() => {
      const get = (l) => document.querySelector(`.topbar-right .bar-btn[aria-label="${l}"]`);
      const look = (b) => {
        if (!b) return null;
        const r = b.getBoundingClientRect();
        const cs = getComputedStyle(b);
        return { aria: b.getAttribute("aria-disabled"), disabledAttr: b.hasAttribute("disabled"), keeps: b.hasAttribute("data-keeps-selection"), display: cs.display, opacity: cs.opacity, x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height };
      };
      const first = document.querySelector(".topbar-right")?.firstElementChild;
      return { undo: look(get("Undo")), redo: look(get("Redo")), first: first?.getAttribute("aria-label") ?? null };
    });
  const tapTop = async (pg, label) => {
    const bb = await pg.locator(`.topbar-right .bar-btn[aria-label="${label}"]`).boundingBox({ timeout: 2000 }).catch(() => null);
    if (!bb) return false;
    await pg.touchscreen.tap(bb.x + bb.width / 2, bb.y + bb.height / 2);
    await settle(pg, 80);
    return true;
  };

  // U2: the buttons follow the store's history flags.
  const pu2 = await p12Page();
  const u2 = { first: await topUndo(pu2) };
  await history(pu2, false, false);
  await settle(pu2, 40);
  u2.none = await topUndo(pu2);
  await history(pu2, true, true);
  await settle(pu2, 40);
  u2.both = await topUndo(pu2);
  await history(pu2, true, false);
  await settle(pu2, 40);
  u2.undoOnly = await topUndo(pu2);
  await pu2.close();
  log.u2 = u2;
  checks.push(["22d U2: the TopBar's Undo and Redo lead its right group; aria-disabled with nothing to undo or redo, live with both, each following its own flag — never the `disabled` attribute", u2.first.first === "Undo" && u2.none.undo?.aria === "true" && u2.none.redo?.aria === "true" && u2.none.undo.opacity === "0.3" && u2.both.undo?.aria === null && u2.both.redo?.aria === null && u2.undoOnly.undo?.aria === null && u2.undoOnly.redo?.aria === "true" && [u2.none, u2.both].every((l) => !l.undo.disabledAttr && !l.redo.disabledAttr)]);

  // U3 / U6: with a row being edited (the soft keyboard up), a trusted finger tap on Undo sends ONE
  // undo and leaves the editor focused, the same row in focus; Redo sends redo; and an inert Redo
  // (nothing to redo) keeps the editor and sends nothing.
  const pu3 = await p12Page();
  await history(pu3, true, true);
  await kbOnRow(pu3, "p12-20");
  const u3 = {};
  {
    let n = await callCount(pu3);
    await tapTop(pu3, "Undo");
    u3.undo = { calls: await callsSince(pu3, n), focus: await focusOf(pu3) };
    await history(pu3, true, true);
    await settle(pu3, 40);
    n = await callCount(pu3);
    await tapTop(pu3, "Redo");
    u3.redo = { calls: await callsSince(pu3, n), focus: await focusOf(pu3) };
    await history(pu3, true, false);
    await settle(pu3, 40);
    n = await callCount(pu3);
    await tapTop(pu3, "Redo");
    u3.inert = { calls: await callsSince(pu3, n), focus: await focusOf(pu3), look: await topUndo(pu3) };
    u3.bar = await barThere(pu3);
  }
  await pu3.close();
  log.u3 = u3;
  checks.push(["22d U3: with a row being edited, a trusted finger tap on the TopBar's Undo sends ONE undo and the row's editor stays focused (focus id unchanged); Redo sends redo, likewise", same(u3.undo.calls.map((c) => c.cmd), ["undo"]) && editing(u3.undo.focus, "p12-20") && same(u3.redo.calls.map((c) => c.cmd), ["redo"]) && editing(u3.redo.focus, "p12-20") && u3.bar]);
  checks.push(["22d U6: with nothing to redo, a finger tap on the TopBar's Redo (aria-disabled) keeps the editor focused and sends no redo", u3.inert.look.redo?.aria === "true" && editing(u3.inert.focus, "p12-20") && !u3.inert.calls.some((c) => c.cmd === "redo")]);

  // U4: behind an ask the point at Undo is the ask's, and the button's own click sends no undo (the
  // gate itself, not only the scrim); with the template sheet open its backdrop covers the buttons,
  // and their click sends none.
  const pu4 = await p12Page();
  await history(pu4, true, true);
  await settle(pu4, 40);
  const u4 = {};
  const clickTop = (pg, label) =>
    pg.evaluate((l) => {
      const b = document.querySelector(`.topbar-right .bar-btn[aria-label="${l}"]`);
      if (!b) return { missing: true };
      const r = b.getBoundingClientRect();
      const at = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      b.click();
      return { onIt: !!at && (at === b || b.contains(at)), atAsk: !!at?.closest(".sds-modal-scrim"), atSheet: !!at?.closest(".tpl-backdrop") };
    }, label);
  await pu4.evaluate(async () => {
    void (await window.__PF_APP_IMPORT("/src/lib/confirm.ts")).confirmAction("Delete it?", { title: "Delete" });
  });
  await pu4.waitForSelector(".sds-modal-scrim", { timeout: 5000 });
  await settle(pu4, 300);
  {
    const n = await callCount(pu4);
    u4.ask = { undo: await clickTop(pu4, "Undo"), redo: await clickTop(pu4, "Redo") };
    await pu4.waitForTimeout(120);
    u4.ask.calls = await callsSince(pu4, n);
  }
  await pu4.close();
  const pu4b = await p12Page();
  await history(pu4b, true, true);
  await pu4b.evaluate(() => window.__PF_QA_EVENT("templates-menu-action", { action: "new" }));
  await pu4b.waitForSelector(".tpl-sheet", { timeout: 5000 });
  await settle(pu4b, 300);
  {
    const n = await callCount(pu4b);
    u4.sheet = { undo: await clickTop(pu4b, "Undo"), redo: await clickTop(pu4b, "Redo") };
    await pu4b.waitForTimeout(120);
    u4.sheet.calls = await callsSince(pu4b, n);
  }
  await pu4b.close();
  log.u4 = u4;
  checks.push(["22d U4: behind an ask the point at Undo and Redo is the ask's scrim, and the buttons' own clicks send no undo or redo", u4.ask.undo.atAsk && !u4.ask.undo.onIt && u4.ask.redo.atAsk && !u4.ask.calls.some((c) => c.cmd === "undo" || c.cmd === "redo")]);
  checks.push(["22d U4: with the template sheet open its backdrop covers Undo and Redo, and their clicks send no undo or redo", u4.sheet.undo.atSheet && !u4.sheet.undo.onIt && u4.sheet.redo.atSheet && !u4.sheet.calls.some((c) => c.cmd === "undo" || c.cmd === "redo")]);

  // U5: the drawn glyphs sit on the strip's line — each the Templates icon's box size and its centre
  // line within 0.5 px (the gear's check), at the default font and at ⌘+ ×4.
  const glyphLine = (pg) =>
    pg.evaluate(() => {
      const box = (el) => {
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { w: Math.round(r.width * 10) / 10, h: Math.round(r.height * 10) / 10, cy: r.top + r.height / 2, cx: r.left + r.width / 2 };
      };
      const svg = (l) => document.querySelector(`.topbar .bar-btn[aria-label="${l}"] svg`);
      const btn = (l) => document.querySelector(`.topbar .bar-btn[aria-label="${l}"]`);
      const path = svg("Undo")?.querySelector("path");
      return { undo: box(svg("Undo")), redo: box(svg("Redo")), tpl: box(svg("Templates")), undoBtn: box(btn("Undo")), redoBtn: box(btn("Redo")), stroke: path ? getComputedStyle(path).strokeWidth : null };
    });
  const pu5 = await p12Page();
  const u5 = { rest: await glyphLine(pu5) };
  await pu5.evaluate(async () => (await window.__PF_APP_IMPORT("/src/state/windowState.ts")).useWindowState.getState().setFont(22));
  await settle(pu5, 150);
  u5.big = await glyphLine(pu5);
  await pu5.close();
  log.u5 = u5;
  const onLine = (g) => ["undo", "redo"].every((k) => !!g[k] && !!g[`${k}Btn`] && g[k].w === g.tpl.w && g[k].h === g.tpl.h && Math.abs(g[k].cy - g.tpl.cy) <= 0.5 && Math.abs(g[k].cx - g[`${k}Btn`].cx) <= 0.5 && Math.abs(g[k].cy - g[`${k}Btn`].cy) <= 0.5);
  checks.push(["22d U5: Undo's and Redo's glyphs are the Templates icon's box and centre line within 0.5 px, centred in their buttons, on the 1.1 stroke — at the default font and a larger one", onLine(u5.rest) && onLine(u5.big) && u5.big.undo?.w > u5.rest.undo?.w && u5.rest.stroke === "1.1px"]);

  // U5b (review R1): the INK, not the box — Ryan reads the ink. In the TopBar, Undo's and Redo's
  // ink centres sit on the Templates and Focus icons' within 0.4 px, at the default font and a
  // larger one (drawn on the box's centre they sat 0.75 and 1 px low); in the keyboard toolbar their
  // ink centres sit within 0.4 px of the middle of Indent's and Complete's (they sat 1.25 px low).
  // Read from a screenshot at DPR 2 (a centre moves in 0.25 px steps): ink is luminance 40 over the
  // button's own median (its fill).
  const pngLuma = touch.helpers.pngLuma;
  /** The ink's centre in page px, and its offset from the element's own centre. */
  const inkMid = async (pg, sel) => {
    const r = await pg.evaluate((sel) => {
      const el = document.querySelector(sel);
      if (!el) return null;
      const b = el.getBoundingClientRect();
      return { x: b.left, y: b.top, w: b.width, h: b.height };
    }, sel);
    if (!r || r.w === 0) return null;
    const dpr = 2;
    const cx = Math.floor(r.x), cy = Math.floor(r.y);
    const img = pngLuma(await pg.screenshot({ clip: { x: cx, y: cy, width: Math.ceil(r.x + r.w) - cx, height: Math.ceil(r.y + r.h) - cy } }));
    const fill = [...img.lum].sort((a, c) => a - c)[Math.floor(img.lum.length / 2)];
    let top = null, bottom = null, left = null, right = null;
    for (let y = 0; y < img.h; y++)
      for (let x = 0; x < img.w; x++)
        if (img.lum[y * img.w + x] > fill + 40) {
          top ??= y;
          bottom = y;
          left = left === null ? x : Math.min(left, x);
          right = right === null ? x : Math.max(right, x);
        }
    if (top === null) return null;
    const y = cy + (top + bottom + 1) / 2 / dpr;
    const x = cx + (left + right + 1) / 2 / dpr;
    return { y, x, dy: y - (r.y + r.h / 2), dx: x - (r.x + r.w / 2), inkH: (bottom + 1 - top) / dpr };
  };
  const topInk = async (pg) => {
    const out = {};
    for (const l of ["Undo", "Redo", "Templates", "Focus pane"]) out[l] = await inkMid(pg, `.topbar .bar-btn[aria-label="${l}"]`);
    return out;
  };
  const pu5b = await p12Page();
  await history(pu5b, true, true);
  await settle(pu5b, 60);
  const u5b = { rest: await topInk(pu5b) };
  await pu5b.evaluate(async () => (await window.__PF_APP_IMPORT("/src/state/windowState.ts")).useWindowState.getState().setFont(22));
  await settle(pu5b, 150);
  u5b.big = await topInk(pu5b);
  await pu5b.evaluate(async () => (await window.__PF_APP_IMPORT("/src/state/windowState.ts")).useWindowState.getState().setFont(16));
  await settle(pu5b, 150);
  await kbOnRow(pu5b, "p12-20");
  u5b.bar = {};
  for (const a of ["indent", "complete", "undo", "redo"]) u5b.bar[a] = await inkMid(pu5b, `.kb-bar [data-kb-action="${a}"]`);
  await pu5b.close();
  log.u5b = u5b;
  const inkLine = (g) => ["Undo", "Redo"].every((k) => !!g[k] && !!g.Templates && !!g["Focus pane"] && Math.abs(g[k].y - g.Templates.y) <= 0.4 && Math.abs(g[k].y - g["Focus pane"].y) <= 0.4);
  checks.push(["22d U5b (review R1): Undo's and Redo's INK centres sit on the Templates and Focus icons' within 0.4 px in the TopBar — at the default font and a larger one", inkLine(u5b.rest) && inkLine(u5b.big)]);
  const barMid = u5b.bar.indent && u5b.bar.complete ? (u5b.bar.indent.y + u5b.bar.complete.y) / 2 : null;
  checks.push(["22d U5b (review R1): in the keyboard toolbar Undo's and Redo's INK centres sit within 0.4 px of Indent's and Complete's", barMid !== null && ["undo", "redo"].every((a) => !!u5b.bar[a] && Math.abs(u5b.bar[a].y - barMid) <= 0.4)]);

  // U7: Phase 2's "no control leaves the window" (swLook) at 375 × 812 DRILLED and 320 UNDRILLED with
  // the window controls measured (72): Undo and Redo are not shown there (below 420 px) and nothing
  // leaves the window; at 1024 they are shown, and nothing leaves it either.
  const narrowU = async (width, height, drilled) => {
    const pg = await shellPage(SNAPSHOT_P12, { width, height, init: WC });
    await pg.waitForTimeout(250);
    if (drilled) {
      await pg.evaluate(async () => (await import("/src/state/windowState.ts")).useWindowState.getState().drillIn("p12"));
      await pg.waitForTimeout(300);
    }
    const look = await swLook(pg);
    look.undo = await topUndo(pg);
    await pg.screenshot({ path: `${OUT}/kb-u7-${width}x${height}${drilled ? "-drilled" : ""}.png` });
    await pg.close();
    return look;
  };
  const u7 = { d375: await narrowU(375, 812, true), u320: await narrowU(320, 812, false), w1024: await narrowU(1024, 1366, true) };
  log.u7 = Object.fromEntries(Object.entries(u7).map(([k, v]) => [k, { iw: v.iw, controls: v.controls.length, right: v.right, undo: v.undo.undo?.display, redo: v.undo.redo?.display }]));
  const fits = (l) => l.bar.padLeft === "72px" && l.controls.length > 0 && l.controls.every((c) => swInside(c, l.iw)) && l.scrollW <= l.iw;
  checks.push(["22d U7: 375 × 812 drilled, the window controls measured — Undo and Redo not shown (below 420 px), no control leaves the window", u7.d375.undo.undo?.display === "none" && u7.d375.undo.redo?.display === "none" && fits(u7.d375)]);
  checks.push(["22d U7: 320 wide undrilled, likewise — Undo and Redo not shown, no control leaves the window", u7.u320.undo.undo?.display === "none" && u7.u320.undo.redo?.display === "none" && fits(u7.u320)]);
  checks.push(["22d U7: at 1024 (drilled) Undo and Redo are shown and no control leaves the window", u7.w1024.undo.undo?.display !== "none" && u7.w1024.undo.redo?.display !== "none" && u7.w1024.undo.undo?.w > 0 && fits(u7.w1024)]);

  // ---- 22e · touch multi-select (C7) -------------------------------------------------------------
  // Mobile only (`caps.touchSelection`): the row menu's "Select" enters a MODE
  // (`state/touchSelect.ts`); while it is live a finger TAP on a row moves the selection's far end
  // there (shift-click semantics) through Phase 11's arena — the `extend` tap recognizer, which
  // CONSUMES the tap (its touchend prevented, so no compat mousedown, click, clear, focus, drill or
  // toggle follows); a held member's glyph lifts the block; nothing else on a row holds. The
  // selection bar (`[data-selection-bar]`, SelectionBar.tsx) runs the keys' own block operations
  // (C6). The checks enter the mode through the real menu where the entry is what they test, and
  // through `beginTouchSelection` otherwise.
  const SEL_ACTIONS = ["outdent", "indent", "complete", "bold", "fold", "copy", "delete", "done"];
  const selState = (pg) =>
    pg.evaluate(async () => {
      const sel = (await window.__PF_APP_IMPORT("/src/state/selection.ts")).useSelection.getState();
      const ts = (await window.__PF_APP_IMPORT("/src/state/touchSelect.ts")).useTouchSelect.getState();
      const w = (await window.__PF_APP_IMPORT("/src/state/windowState.ts")).useWindowState.getState();
      const bar = document.querySelector("[data-selection-bar]");
      return {
        ids: sel.resolved?.ids ?? [],
        live: ts.live,
        focusId: w.focusId,
        drill: w.drill,
        active: document.activeElement ? document.activeElement.tagName.toLowerCase() : null,
        bar: bar ? { count: Number(bar.dataset.count), label: bar.querySelector(".strip-label")?.innerText ?? null, rect: bar.getBoundingClientRect().toJSON() } : null,
        kbBar: !!document.querySelector(".kb-bar"),
        toolbars: document.querySelectorAll('[role="toolbar"]').length,
        bottomBar: getComputedStyle(document.documentElement).getPropertyValue("--pf-bottom-bar").trim(),
      };
    });
  const beginSel = async (pg, id) => {
    await pg.evaluate(async (id) => (await window.__PF_APP_IMPORT("/src/state/touchSelect.ts")).beginTouchSelection(id), id);
    await settle(pg, 40);
  };
  /** The page's spies, once: every mousedown and click reaching `window` (capture, after the belt),
   * every touchend's `defaultPrevented` read a task later, and the arena's trace. */
  const selSpy = (pg) =>
    pg.evaluate(async () => {
      if (window.__PF_QA_SS) return;
      window.__PF_QA_SS = [];
      for (const t of ["mousedown", "click"]) window.addEventListener(t, () => window.__PF_QA_SS.push({ type: t }), true);
      window.addEventListener("touchend", (e) => setTimeout(() => window.__PF_QA_SS.push({ type: "touchend", prevented: e.defaultPrevented }), 0));
      if (!window.__PF_QA_TT) {
        window.__PF_QA_TT = [];
        (await window.__PF_APP_IMPORT("/src/lib/touchPress.ts")).onTouchTrace((r) => window.__PF_QA_TT.push(r));
      }
    });
  const spyMark = (pg) => pg.evaluate(() => ({ ss: window.__PF_QA_SS.length, tt: window.__PF_QA_TT.length }));
  const spySince = (pg, m) => pg.evaluate((m) => ({ ss: window.__PF_QA_SS.slice(m.ss), tt: window.__PF_QA_TT.slice(m.tt) }), m);
  /** The centre of a row's glyph. */
  const glyphOf = async (pg, id) => {
    const bb = await pg.locator(`.node-row[data-node-id="${id}"] .glyph-slot`).first().boundingBox({ timeout: 2000 }).catch(() => null);
    return bb ? { x: bb.x + bb.width / 2, y: bb.y + bb.height / 2 } : { x: -100, y: -100 };
  };
  /** A synthetic finger held still for `ms` at (x, y) (Phase 11's `fingerHold`, reduced): a touch
   * pointerdown and a cancelable touchstart at the element there, then — after an optional probe
   * read at `probeAt`, finger down — a pointerup and a cancelable touchend at the same point.
   * Answers whether the touchend was prevented and the probe's value. */
  const hold22 = async (pg, x, y, ms, { probeAt = null, probe = null, id = 23 } = {}) => {
    await pg.evaluate(
      ({ x, y, id }) => {
        const node = document.elementFromPoint(x, y) ?? document.documentElement;
        const st = (window.__PF_QA_H22 = { node });
        st.te = (type) => {
          const one = document.createTouchList(document.createTouch(window, node, id, x, y, x, y));
          const live = type === "touchend" ? document.createTouchList() : one;
          return node.dispatchEvent(new TouchEvent(type, { bubbles: true, cancelable: true, composed: true, touches: live, targetTouches: live, changedTouches: one }));
        };
        st.pe = (type) => node.dispatchEvent(new PointerEvent(type, { pointerId: id, pointerType: "touch", isPrimary: true, button: 0, buttons: type === "pointerdown" ? 1 : 0, clientX: x, clientY: y, bubbles: true, cancelable: true, composed: true }));
        st.pe("pointerdown");
        st.te("touchstart");
      },
      { x, y, id },
    );
    const t0 = Date.now();
    let probed = null;
    if (probeAt !== null) {
      await pg.waitForTimeout(Math.max(0, t0 + probeAt - Date.now()));
      await frames2(pg);
      probed = await pg.evaluate(probe);
    }
    await pg.waitForTimeout(Math.max(0, t0 + ms - Date.now()));
    const prevented = await pg.evaluate(() => {
      const st = window.__PF_QA_H22;
      st.pe("pointerup");
      return !st.te("touchend");
    });
    await settle(pg, 120);
    return { prevented, probed };
  };
  const menuOpen = (pg) =>
    pg.evaluate(() => {
      const m = document.querySelector("[data-row-actions-menu]");
      if (!m || m.getAttribute("aria-hidden") === "true") return null;
      return [...m.querySelectorAll('[role="menuitem"]')].map((e) => e.textContent.trim());
    });
  /** Select from a row's long-press menu: a 600 ms hold on its text, then a finger tap on the menu's
   * Select item — the real entry (§2 A1). */
  const selectByHold = async (pg, id) => {
    await holdRow(pg, id, 600);
    await settle(pg, 120);
    const items = await menuOpen(pg);
    const sel = pg.locator('[data-row-actions-menu] [role="menuitem"]', { hasText: /^Select$/ }).first();
    const sb = await sel.boundingBox({ timeout: 2000 }).catch(() => null);
    if (sb) await pg.touchscreen.tap(sb.x + sb.width / 2, sb.y + sb.height / 2);
    await settle(pg, 120);
    return items;
  };
  /** A finger's TAP as iOS delivers it, synthetic (section 16's `compatPress(…, tap = true)`): the
   * touch's pointerdown and pointerup, then mousedown, mouseup and click at the element there. */
  const compatTap = (pg, x, y, pointerType = "touch") =>
    pg.evaluate(
      ({ x, y, pointerType }) => {
        const t = document.elementFromPoint(x, y) ?? document.body;
        for (const type of ["pointerdown", "pointerup"])
          t.dispatchEvent(new PointerEvent(type, { pointerId: 31, pointerType, isPrimary: true, button: 0, buttons: type === "pointerdown" ? 1 : 0, clientX: x, clientY: y, bubbles: true, cancelable: true, composed: true }));
        for (const type of ["mousedown", "mouseup", "click"]) t.dispatchEvent(new MouseEvent(type, { button: 0, buttons: type === "mousedown" ? 1 : 0, clientX: x, clientY: y, bubbles: true, cancelable: true, composed: true }));
      },
      { x, y, pointerType },
    );
  const selBtn = async (pg, action) => {
    const bb = await pg.locator(`[data-selection-bar] [data-sel-action="${action}"]`).boundingBox({ timeout: 2000 }).catch(() => null);
    return bb ? { x: bb.x + bb.width / 2, y: bb.y + bb.height / 2 } : null;
  };
  const span = (a, z) => Array.from({ length: z - a + 1 }, (_, i) => `p12-${a + i}`);
  /** A row's text box, or null when the row is not there (a broken build drilled away, say): a
   * check then fails instead of the run aborting. */
  const textBox = (pg, id) => rowText(pg, id).boundingBox({ timeout: 2000 }).catch(() => null);
  /** `rowAt` for a row that may be gone (a broken build drilled away): no scrolling, and no wait, when
   * the outline's rows do not hold it. */
  const rowAtIf = async (pg, id, y) => {
    const there = await pg.evaluate(async (id) => (await window.__PF_APP_IMPORT("/src/state/controller.ts")).visibleRows().some((r) => r.kind === "node" && r.nodeId === id), id);
    if (there) await rowAt(pg, id, y);
  };
  /** A trusted finger tap on a row's text (`tapText`), false when the row is not there. */
  const tapRow = async (pg, id) => {
    const bb = await textBox(pg, id);
    if (!bb) return false;
    await pg.touchscreen.tap(bb.x + Math.min(12, bb.width / 2), bb.y + Math.min(10, bb.height / 2));
    await settle(pg);
    return true;
  };
  /** A still finger held on a row's text (`hold22`), null when the row is not there. */
  const holdRow = async (pg, id, ms) => {
    const bb = await textBox(pg, id);
    return bb ? hold22(pg, bb.x + Math.min(12, bb.width / 2), bb.y + Math.min(10, bb.height / 2), ms) : null;
  };

  // S2: the long-press menu on `kp` lists Select after the copy items, Zoom In first; the desktop's
  // ⋯ still pops the native menu with its old arguments (Phase 2's rewritten menu checks and m8 run
  // in section 14b).
  const ps2 = await p12Page();
  const s2 = { items: null };
  {
    await holdRow(ps2, "p12-10", 600);
    await settle(ps2, 150);
    s2.items = await menuOpen(ps2);
  }
  await ps2.close();
  const ds2 = await kbPage();
  {
    await rowAt(ds2, "s1-a", 200);
    const t = await rowText(ds2, "s1-a").boundingBox();
    await ds2.mouse.click(t.x + 12, t.y + 8);
    await settle(ds2);
    const n = await callCount(ds2);
    const dots = ds2.locator('.node-row[data-node-id="s1-a"] .row-action[aria-label="Node menu"]').first();
    const db = await dots.boundingBox({ timeout: 2000 }).catch(() => null);
    if (db) await ds2.mouse.click(db.x + db.width / 2, db.y + db.height / 2);
    await settle(ds2, 120);
    s2.desktop = (await callsSince(ds2, n)).filter((c) => c.cmd === "popup_row_menu" || c.cmd === "row_menu_spec");
  }
  await ds2.close();
  log.s2 = s2;
  checks.push(["22e S2: a row's long-press menu on mobile — Zoom In first, Copy, then Select after the copy items, Delete last", same(s2.items, ["Zoom In", "Copy", "Select", "Delete"])]);
  checks.push(["22e S2: the desktop's ⋯ still pops the native menu — popup_row_menu {node, x, y}, never row_menu_spec", s2.desktop.length === 1 && s2.desktop[0].cmd === "popup_row_menu" && same(Object.keys(s2.desktop[0].args).sort(), ["node", "x", "y"]) && s2.desktop[0].args.node === "s1-a"]);

  // S3: Select (the long-press menu) on p12-10, then trusted finger taps: p12-13's text extends to
  // [10…13] with no compat event at all; a checkbox's glyph (p12-12) and a bullet's (p12-11) move
  // the far end with no toggle and no drill; the anchor shrinks it to one row; a child at another
  // level re-levels exactly as RowEditor's shift-click does on the desktop; still presses of 450 ms
  // and of 2 s extend like a quick tap (no recognizer holds there), with no menu.
  const ps3 = await p12Page();
  await selSpy(ps3);
  await ps3.evaluate((n) => window.__PF_QA_DELTA([{ type: "upsert", node: n }]), { ...P12_NODES.find((n) => n.id === "p12-12"), kind: "checkbox" });
  await settle(ps3, 60);
  const s3 = {};
  s3.menu = await selectByHold(ps3, "p12-10");
  s3.entered = await selState(ps3);
  {
    let m = await spyMark(ps3);
    let n = await callCount(ps3);
    await tapRow(ps3, "p12-13");
    await settle(ps3, 60);
    s3.text = { st: await selState(ps3), spy: await spySince(ps3, m), calls: await callsSince(ps3, n) };
    m = await spyMark(ps3);
    n = await callCount(ps3);
    const g12 = await glyphOf(ps3, "p12-12");
    await ps3.touchscreen.tap(g12.x, g12.y);
    await settle(ps3, 120);
    s3.glyphCheckbox = { st: await selState(ps3), spy: await spySince(ps3, m), calls: await callsSince(ps3, n) };
    m = await spyMark(ps3);
    const g11 = await glyphOf(ps3, "p12-11");
    await ps3.touchscreen.tap(g11.x, g11.y);
    await settle(ps3, 120);
    s3.glyphBullet = { st: await selState(ps3), spy: await spySince(ps3, m) };
    await tapRow(ps3, "p12-10");
    s3.anchor = await selState(ps3);
    await rowAtIf(ps3, "p12-35a", 900);
    await tapRow(ps3, "p12-35a");
    s3.child = await selState(ps3);
    await rowAtIf(ps3, "p12-15", 400);
    m = await spyMark(ps3);
    s3.hold450 = { h: await holdRow(ps3, "p12-15", 450), st: await selState(ps3), menu: await menuOpen(ps3) };
    s3.hold2s = { h: await holdRow(ps3, "p12-16", 2000), st: await selState(ps3), menu: await menuOpen(ps3), spy: await spySince(ps3, m) };
  }
  await ps3.close();
  // The desktop's shift-click from the same anchor onto the same child, for the level rule.
  const ds3 = await kbPage();
  {
    await rowAt(ds3, "p12-10", 200);
    const a = await rowText(ds3, "p12-10").boundingBox();
    await ds3.mouse.click(a.x + 12, a.y + 8);
    await settle(ds3);
    await rowAt(ds3, "p12-35a", 500);
    const c = await rowText(ds3, "p12-35a").boundingBox();
    await ds3.keyboard.down("Shift");
    await ds3.mouse.click(c.x + 12, c.y + 8);
    await ds3.keyboard.up("Shift");
    await settle(ds3);
    s3.desktopChild = await ds3.evaluate(async () => (await window.__PF_APP_IMPORT("/src/state/selection.ts")).useSelection.getState().resolved?.ids ?? []);
  }
  await ds3.close();
  log.s3 = s3;
  const noCompat = (spy) => !spy.ss.some((e) => e.type === "mousedown" || e.type === "click") && !spy.tt.some((r) => r.claim === "belt");
  const consumed = (spy) => spy.ss.some((e) => e.type === "touchend" && e.prevented === true) && spy.tt.some((r) => r.claim === "tap" && r.reason === "consumed");
  checks.push(["22e S3: Select in a row's long-press menu enters the mode — one row selected, the bar up with \"1 SELECTED\"", same(s3.entered.ids, ["p12-10"]) && s3.entered.live && s3.entered.bar?.count === 1 && s3.entered.bar?.label === "1 SELECTED"]);
  checks.push(["22e S3: a trusted finger tap on p12-13's text extends to [p12-10 … p12-13], nothing focused, activeElement body, the bar's count 4", same(s3.text.st.ids, span(10, 13)) && s3.text.st.focusId === null && s3.text.st.active === "body" && s3.text.st.bar?.count === 4 && s3.text.st.live]);
  checks.push(["22e S3: …the tap was CONSUMED — its touchend prevented (read a task later), and NO mousedown or click reached window, nor did the compat belt have to eat one", consumed(s3.text.spy) && noCompat(s3.text.spy) && s3.text.calls.length === 0]);
  checks.push(["22e S3: a tap on a checkbox's glyph (p12-12) moves the far end there — no toggle_completed, no compat event", same(s3.glyphCheckbox.st.ids, span(10, 12)) && !s3.glyphCheckbox.calls.some((c) => c.cmd === "toggle_completed") && noCompat(s3.glyphCheckbox.spy)]);
  checks.push(["22e S3: a tap on a bullet's glyph (p12-11) moves it there — no drill (the window's drill unchanged)", same(s3.glyphBullet.st.ids, span(10, 11)) && s3.glyphBullet.st.drill === null && noCompat(s3.glyphBullet.spy)]);
  checks.push(["22e S3: a tap on the anchor shrinks the selection to its one row, still live", same(s3.anchor.ids, ["p12-10"]) && s3.anchor.live && s3.anchor.bar?.count === 1]);
  checks.push(["22e S3: a tap on a child at another level (p12-35a) re-levels exactly as the desktop's shift-click from the same anchor", s3.child.ids.length > 1 && same(s3.child.ids, s3.desktopChild) && s3.child.ids.at(-1) === "p12-35"]);
  checks.push(["22e S3: a still press of 450 ms on p12-15 extends to it like a tap (consumed, no menu)", !!s3.hold450.h?.prevented && same(s3.hold450.st.ids, span(10, 15)) && s3.hold450.menu === null]);
  checks.push(["22e S3: …and one of 2 s on p12-16's text extends to it too — no menu opens, no compat event", !!s3.hold2s.h?.prevented && same(s3.hold2s.st.ids, span(10, 16)) && s3.hold2s.menu === null && s3.hold2s.st.live && noCompat(s3.hold2s.spy)]);

  // S4 (kpm, the folio's trackpad): a trackpad click on a row while the mode is live takes the
  // desktop's path — the selection clears and the row focuses. S4b: an Apple Pencil's tap (a pen
  // pointer, then its compat events) is not the arena's either: the same.
  const ps4 = await p12Page({ touch: false });
  await beginSel(ps4, "p12-10");
  {
    const t = await textBox(ps4, "p12-13");
    if (t) await ps4.mouse.click(t.x + 12, t.y + 8);
    await settle(ps4, 80);
  }
  const s4 = await selState(ps4);
  await ps4.close();
  const ps4b = await p12Page();
  await beginSel(ps4b, "p12-10");
  {
    const t = await textBox(ps4b, "p12-13");
    if (t) await compatTap(ps4b, t.x + 12, t.y + 8, "pen");
    await settle(ps4b, 80);
  }
  const s4b = await selState(ps4b);
  await ps4b.close();
  log.s4 = { s4, s4b };
  checks.push(["22e S4: a trackpad click on a row while live clears the selection and focuses the row (the desktop's path)", s4.ids.length === 0 && !s4.live && s4.focusId === "p12-13" && s4.bar === null]);
  checks.push(["22e S4b: a Pencil's tap on a row while live takes the compat path too — the selection clears and the row focuses", s4b.ids.length === 0 && !s4b.live && s4b.focusId === "p12-13" && s4b.bar === null]);

  // S5: iPadOS's phantom press (a mousedown at <html>, −1, −1) never ends a touch selection; on the
  // desktop the same press clears a selection, as today.
  const phantom = (pg) =>
    pg.evaluate(() => document.documentElement.dispatchEvent(new MouseEvent("mousedown", { button: 0, buttons: 1, clientX: -1, clientY: -1, bubbles: true, cancelable: true, composed: true })));
  const ps5 = await p12Page();
  await beginSel(ps5, "p12-10");
  await phantom(ps5);
  await settle(ps5, 40);
  const s5 = { mobile: await selState(ps5) };
  await ps5.close();
  const ds5 = await kbPage();
  await sweep(ds5, "s1-a", "s1-c");
  s5.deskBefore = await ds5.evaluate(() => [...document.querySelectorAll(".node-row.selected")].length);
  await phantom(ds5);
  await settle(ds5, 40);
  s5.deskAfter = await ds5.evaluate(() => [...document.querySelectorAll(".node-row.selected")].length);
  s5.deskBar = await ds5.evaluate(() => !!document.querySelector("[data-selection-bar]"));
  await ds5.close();
  log.s5 = s5;
  checks.push(["22e S5: the phantom press (<html>, −1, −1) leaves a touch selection live, its bar up", same(s5.mobile.ids, ["p12-10"]) && s5.mobile.live && !!s5.mobile.bar]);

  // S6: a finger tap anywhere that is not a row — the TopBar, the outline's blank background, a
  // row's own chevron — is not consumed: its compat press ends the selection and the bar goes.
  const ps6 = await p12Page();
  await ps6.evaluate(async () => (await window.__PF_APP_IMPORT("/src/state/windowState.ts")).useWindowState.getState().setCollapsed("p12", true));
  await settle(ps6, 400);
  const s6 = {};
  {
    await beginSel(ps6, "s1-b");
    await ps6.touchscreen.tap(512, 22);
    await settle(ps6, 80);
    s6.topbar = await selState(ps6);
    await beginSel(ps6, "s1-b");
    await ps6.touchscreen.tap(500, 1100);
    await settle(ps6, 80);
    s6.background = await selState(ps6);
    s6.backgroundCalls = await callsSince(ps6, 0).then((cs) => cs.filter((c) => /^(append|insert|commit)/.test(c.cmd)));
    await beginSel(ps6, "s1-b");
    const ch = await ps6.locator('.node-row[data-node-id="s1-prev"] button.chevron').first().boundingBox({ timeout: 2000 }).catch(() => null);
    if (ch) await ps6.touchscreen.tap(ch.x + ch.width / 2, ch.y + ch.height / 2);
    await settle(ps6, 80);
    s6.chevron = await selState(ps6);
  }
  await ps6.close();
  log.s6 = s6;
  const gone = (st) => st.ids.length === 0 && !st.live && st.bar === null;
  checks.push(["22e S6: a finger tap on the TopBar, on the outline's blank background (no row added) and on a row's chevron each ends the selection and the bar goes", gone(s6.topbar) && gone(s6.background) && s6.backgroundCalls.length === 0 && gone(s6.chevron)]);

  // S6b (review R11): a committed back SWIPE from the outline's leading edge ends a live touch
  // selection, as the TopBar's ‹ does — so the bar never offers a Delete over rows the level change
  // hid. `p12` collapsed and drilled into, [p12-3 … p12-5] live: a 120 px swipe over 150 ms from the
  // outline's left + 8 goes back one level and the selection, its mode and the bar are gone; a 50 px
  // swipe over 400 ms (under the distance, too slow) goes nowhere and keeps them; with nothing to go
  // back to (a restored drill) a committed swipe keeps them too.
  const ps6b = await p12Page();
  const s6b = {};
  {
    const stage6b = async (restored) => {
      await ps6b.evaluate(async (restored) => {
        const w = (await window.__PF_APP_IMPORT("/src/state/windowState.ts")).useWindowState.getState();
        w.setCollapsed("p12", true);
        w.restoreDrill(restored ? "p12" : null);
        if (!restored) w.drillIn("p12");
      }, restored);
      await settle(ps6b, 300);
      await beginSel(ps6b, "p12-3");
      await tapRow(ps6b, "p12-5");
    };
    const swipe6b = async (steps, dx, every) => {
      const e = await ps6b.evaluate(() => {
        const r = document.querySelector(".outline-scroll").getBoundingClientRect();
        const row = document.querySelector('.node-row[data-node-id="p12-8"]')?.getBoundingClientRect();
        return { x: r.left + 8, y: row ? row.top + row.height / 2 : r.top + r.height / 2 };
      });
      const h = await touch.helpers.fingerHold(ps6b, e.x, e.y, [...Array.from({ length: steps }, (_, i) => ({ t: (i + 1) * every, do: "move", x: e.x + (i + 1) * dx, y: e.y })), { t: steps * every + 10, do: "up" }]);
      await settle(ps6b, 200);
      return h.trace.some((r) => r.claim === "swipe");
    };
    await selSpy(ps6b);
    await stage6b(false);
    s6b.staged = await selState(ps6b);
    s6b.claimed = await swipe6b(6, 20, 25);
    s6b.committed = await selState(ps6b);
    await stage6b(false);
    s6b.shortStaged = await selState(ps6b);
    await swipe6b(10, 5, 40);
    s6b.short = await selState(ps6b);
    await stage6b(true);
    s6b.noBackStaged = await selState(ps6b);
    await swipe6b(6, 20, 25);
    s6b.noBack = await selState(ps6b);
  }
  await ps6b.close();
  log.s6b = s6b;
  const live3 = (st, drill) => same(st.ids, span(3, 5)) && st.live && st.bar?.count === 3 && st.drill === drill;
  checks.push(["22e S6b (review R11): drilled into a collapsed p12 with [p12-3 … p12-5] live, a committed back swipe (claimed, 120 px) goes back one level and ENDS the selection — no ids, the mode off, the bar gone — as the TopBar's ‹ does", live3(s6b.staged, "p12") && s6b.claimed && s6b.committed.drill === null && gone(s6b.committed)]);
  checks.push(["22e S6b (review R11): a swipe that does not commit (50 px over 400 ms) keeps the drill and the selection; with nothing to go back to, a committed swipe keeps them too", live3(s6b.shortStaged, "p12") && live3(s6b.short, "p12") && live3(s6b.noBackStaged, "p12") && live3(s6b.noBack, "p12")]);

  // S7: each bar action, by a synthetic finger tap (the compat order): Outdent / Indent / Complete /
  // Bold send the block's invoke with its member ids and keep the selection; Copy writes inside the
  // click; Delete sends delete_block, clears, focuses nothing; Fold over three bullets sends
  // merge_into_prompt, clears (its `.then` ran: the stub answers the head), focuses nothing; Fold
  // with a prompt among them is aria-disabled, sends nothing and says why in a notice above the bar;
  // Done ends the mode.
  const ps7 = await p12Page();
  const s7 = {};
  const act7 = async (action, ids = span(10, 12)) => {
    await beginSel(ps7, ids[0]);
    await ps7.evaluate(async (ids) => (await window.__PF_APP_IMPORT("/src/state/selection.ts")).useSelection.getState().start(ids[0], ids.at(-1)), ids);
    await settle(ps7, 40);
    const n = await callCount(ps7);
    const b = await selBtn(ps7, action);
    if (b) await compatTap(ps7, b.x, b.y);
    await settle(ps7, 150);
    return { calls: await callsSince(ps7, n), st: await selState(ps7), clip: await ps7.evaluate(() => window.__PF_QA_CLIP.slice(-1)[0] ?? null), missing: !b };
  };
  for (const a of ["outdent", "indent", "complete", "bold", "copy", "delete", "fold"]) s7[a] = await act7(a);
  await ps7.evaluate((n) => window.__PF_QA_DELTA([{ type: "upsert", node: n }]), { ...P12_NODES.find((n) => n.id === "p12-21"), kind: "promptDraft", text: "p12-21" });
  await settle(ps7, 80);
  s7.foldPrompt = await act7("fold", span(20, 22));
  s7.notice = await ps7.evaluate(() => {
    const n = document.querySelector(".app-notice");
    const bar = document.querySelector("[data-selection-bar]");
    return n ? { text: n.textContent, bottom: n.getBoundingClientRect().bottom, barTop: bar?.getBoundingClientRect().top ?? null } : null;
  });
  s7.foldAria = await ps7.evaluate(() => document.querySelector('[data-selection-bar] [data-sel-action="fold"]')?.getAttribute("aria-disabled") ?? null);
  s7.done = await act7("done");
  await ps7.close();
  log.s7 = s7;
  const one7 = (r, cmd, ids) => r.calls.length === 1 && r.calls[0].cmd === cmd && same(r.calls[0].args.ids, ids);
  const kept7 = (r) => same(r.st.ids, span(10, 12)) && r.st.live && !!r.st.bar;
  checks.push(["22e S7: the bar's Outdent / Indent / Complete / Bold each send the block's invoke with the member ids — outdent_block, indent_block {hideCompleted}, toggle_completed_block, toggle_bold_block — and keep the selection", one7(s7.outdent, "outdent_block", span(10, 12)) && kept7(s7.outdent) && one7(s7.indent, "indent_block", span(10, 12)) && s7.indent.calls[0].args.hideCompleted === false && kept7(s7.indent) && one7(s7.complete, "toggle_completed_block", span(10, 12)) && kept7(s7.complete) && one7(s7.bold, "toggle_bold_block", span(10, 12)) && kept7(s7.bold)]);
  checks.push(["22e S7: Copy writes the block's lines to the clipboard INSIDE the tap's click (window.event), no invoke, the selection kept", s7.copy.calls.length === 0 && s7.copy.clip?.text === "- p12-10\n- p12-11\n- p12-12" && s7.copy.clip?.inClick === true && kept7(s7.copy)]);
  checks.push(["22e S7: Delete sends ONE delete_block with the member ids, clears the selection and focuses nothing (no caret after the await)", one7(s7.delete, "delete_block", span(10, 12)) && s7.delete.st.ids.length === 0 && !s7.delete.st.live && s7.delete.st.focusId === null && s7.delete.st.bar === null]);
  checks.push(["22e S7: Fold over three bullets sends ONE merge_into_prompt, and once its answer lands the selection is cleared with nothing focused", one7(s7.fold, "merge_into_prompt", span(10, 12)) && s7.fold.st.ids.length === 0 && !s7.fold.st.live && s7.fold.st.focusId === null]);
  checks.push(["22e S7: Fold with a prompt among the rows is aria-disabled — no invoke, the selection kept, and a notice says why ABOVE the bar", s7.foldAria === "true" && s7.foldPrompt.calls.length === 0 && same(s7.foldPrompt.st.ids, span(20, 22)) && !!s7.notice && s7.notice.text === "Fold needs two or more rows that aren't prompts." && s7.notice.barTop !== null && s7.notice.bottom <= s7.notice.barTop]);
  checks.push(["22e S7: Done ends the mode — no invoke, nothing selected, the bar gone", s7.done.calls.length === 0 && s7.done.st.ids.length === 0 && !s7.done.st.live && s7.done.st.bar === null]);

  // S8: the bar's shape — the label then the actions in order, Done pinned in its own cell; equal
  // computed padding (capsule 4, row 4, Done's cell 4, every button 8, Done 8); the ink 8 px from
  // the capsule's inner edge on every side (the label on the left, Done on the right); every
  // button's 44 px target lands on it; Done's label inset equally on all four sides; z 65, 8 px
  // above the page's bottom, --pf-bottom-bar its height + 16.
  const selLook = (pg) =>
    pg.evaluate(() => {
      const bar = document.querySelector("[data-selection-bar]");
      if (!bar) return null;
      const pads = (el) => (el ? ["Top", "Right", "Bottom", "Left"].map((k) => getComputedStyle(el)[`padding${k}`]) : null);
      const box = (el) => el.getBoundingClientRect();
      const cs = getComputedStyle(bar);
      const row = bar.querySelector(".strip-row");
      const cell = bar.querySelector(".strip-cell");
      const btns = [...bar.querySelectorAll("[data-sel-action]")];
      const label = bar.querySelector(".strip-label");
      const done = bar.querySelector('[data-sel-action="done"]');
      const doneText = done?.querySelector(".strip-text");
      const cap = box(bar);
      const inner = { left: cap.left + parseFloat(cs.borderLeftWidth), top: cap.top + parseFloat(cs.borderTopWidth), right: cap.right - parseFloat(cs.borderRightWidth), bottom: cap.bottom - parseFloat(cs.borderBottomWidth) };
      const b0 = btns[0] ? box(btns[0]) : null;
      const lb = label ? box(label) : null;
      const db = done ? box(done) : null;
      const tb = doneText ? box(doneText) : null;
      return {
        role: bar.getAttribute("role"),
        label: bar.getAttribute("aria-label"),
        actions: btns.map((b) => b.dataset.selAction),
        firstInRow: row?.firstElementChild?.className ?? null,
        doneInCell: !!cell?.contains(done),
        pads: { cap: pads(bar), row: pads(row), cell: pads(cell), btns: btns.map(pads) },
        ink: b0 && lb && db ? { left: lb.left - inner.left, top: b0.top - inner.top, bottom: inner.bottom - b0.bottom, right: inner.right - db.right } : null,
        doneInset: db && tb ? { top: tb.top - db.top, right: db.right - tb.right, bottom: db.bottom - tb.bottom, left: tb.left - db.left } : null,
        labelPad: label ? pads(label) : null,
        rect: cap.toJSON(),
        z: cs.zIndex,
        ih: window.innerHeight,
        bottomBar: getComputedStyle(document.documentElement).getPropertyValue("--pf-bottom-bar").trim(),
        disabledAttr: btns.filter((b) => b.hasAttribute("disabled")).length,
      };
    });
  const selHits = (pg) =>
    pg.evaluate(async () => {
      const bar = document.querySelector("[data-selection-bar]");
      const row = bar.querySelector(".strip-row");
      const out = {};
      for (const b of bar.querySelectorAll("[data-sel-action]")) {
        if (row.contains(b)) {
          row.scrollLeft = b.offsetLeft + b.offsetWidth / 2 - row.clientWidth / 2;
          await new Promise((r) => requestAnimationFrame(() => r()));
        }
        const r = b.getBoundingClientRect();
        const cx = r.left + r.width / 2;
        const cy = r.top + r.height / 2;
        const hy = Math.max(22, r.height / 2) - 1;
        const hx = Math.max(22, r.width / 2) - 1;
        out[b.dataset.selAction] = [[cx, cy - hy], [cx + hx, cy], [cx, cy + hy], [cx - hx, cy], [cx, cy]].map(([x, y]) => {
          const at = document.elementFromPoint(x, y);
          return !!at && (at === b || b.contains(at));
        });
      }
      row.scrollLeft = 0;
      return out;
    });
  const s8 = {};
  for (const [name, opts] of [["kp", {}], ["kph", { width: 390, height: 844, idiom: "phone" }]]) {
    const pg = await p12Page(opts);
    await beginSel(pg, "p12-10");
    await pg.evaluate(async () => (await window.__PF_APP_IMPORT("/src/state/selection.ts")).useSelection.getState().start("p12-10", "p12-12"));
    await settle(pg, 60);
    s8[name] = { look: await selLook(pg), hits: await selHits(pg) };
    const r = s8[name].look?.rect;
    if (r) await pg.screenshot({ path: `${OUT}/kb-s8-${name}-bar.png`, clip: { x: Math.max(0, r.left - 8), y: r.top - 8, width: Math.min(r.width + 16, (opts.width ?? 1024) - Math.max(0, r.left - 8)), height: r.height + 16 } });
    await pg.close();
  }
  log.s8 = s8;
  for (const name of ["kp", "kph"]) {
    const { look: L, hits: H } = s8[name];
    checks.push([`22e S8 (${name}): the bar — role toolbar "Selection", the count first in the row, then ${SEL_ACTIONS.length - 1} actions in order and Done pinned in its own cell; none \`disabled\``, !!L && L.role === "toolbar" && L.label === "Selection" && same(L.actions, SEL_ACTIONS) && L.firstInRow === "strip-label" && L.doneInCell && L.disabledAttr === 0]);
    checks.push([`22e S8 (${name}): computed padding equal on all four sides — capsule 4px, row 4px, Done's cell 4px, every button 8px (Done's too); the count is bare text (0 on every side)`, !!L && eqPad(L.pads.cap, "4px") && eqPad(L.pads.row, "4px") && eqPad(L.pads.cell, "4px") && L.pads.btns.every((p) => eqPad(p, "8px")) && eqPad(L.labelPad, "0px")]);
    checks.push([`22e S8 (${name}): the ink inset — the count 8 px from the capsule's inner left edge, the buttons 8 px from its top and bottom, Done 8 px from its right; Done's trimmed label 8 px from Done's own edge on every side`, !!L?.ink && ["left", "top", "bottom", "right"].every((k) => Math.abs(L.ink[k] - 8) <= 0.5) && !!L.doneInset && ["top", "right", "bottom", "left"].every((k) => Math.abs(L.doneInset[k] - 8) <= 0.5)]);
    checks.push([`22e S8 (${name}): every button's 44 px target lands on it (1 px inside each edge and at its centre), each centred in the row first — Done included`, SEL_ACTIONS.every((a) => H[a]?.length === 5 && H[a].every(Boolean))]);
    checks.push([`22e S8 (${name}): z-index 65, its bottom 8 px above the page's bottom, --pf-bottom-bar its height + 16`, !!L && L.z === "65" && Math.abs(L.ih - L.rect.bottom - 8) <= 0.5 && Math.abs(parseFloat(L.bottomBar) - (L.rect.height + 16)) <= 0.5]);
  }

  // S8b: the house rule's highlights on the selection bar's own buttons (the `.strip-btn` rules K12
  // reads on the toolbar), as COMPUTED durations in both states on a trackpad page (`kpm`): an icon
  // button (Delete) and the label button (Done) hovered → the fill at once (0s); un-hovered → the
  // 0.2s fade. Delete is inked in the row menu's amber "undoable" tone.
  const ps8b = await p12Page({ touch: false });
  await beginSel(ps8b, "p12-10");
  const s8b = {};
  {
    const read = (action) =>
      ps8b.evaluate((action) => {
        const b = document.querySelector(`[data-selection-bar] [data-sel-action="${action}"]`);
        if (!b) return { missing: true };
        const cs = getComputedStyle(b);
        return { hover: b.matches(":hover"), bg: cs.backgroundColor, dur: cs.transitionDuration, color: cs.color, finger: document.documentElement.hasAttribute("data-finger") };
      }, action);
    for (const action of ["delete", "done"]) {
      const bb = await selBtn(ps8b, action);
      s8b[action] = { rest: await read(action) };
      if (bb) {
        await ps8b.mouse.move(bb.x, bb.y, { steps: 3 });
        await frames2(ps8b);
      }
      s8b[action].hovered = await read(action);
      if (bb) {
        await ps8b.mouse.move(bb.x, bb.y - 300, { steps: 3 });
        await frames2(ps8b);
      }
      s8b[action].left = await read(action);
    }
  }
  await ps8b.close();
  log.s8b = s8b;
  for (const action of ["delete", "done"]) {
    const r = s8b[action];
    checks.push([`22e S8b (trackpad): the bar's ${action === "done" ? "Done" : "Delete"} — hovered, the fill at once (0s); un-hovered, the 0.2s fade`, !r.rest.missing && r.rest.dur === "0.2s" && r.hovered.hover && !r.hovered.finger && r.hovered.bg === "rgba(255, 255, 255, 0.1)" && r.hovered.dur === "0s" && !r.left.hover && r.left.dur === "0.2s"]);
  }
  checks.push(["22e S8b: Delete is inked in the row menu's amber (rgb(255, 195, 107)), Done in the bar's text colour", s8b.delete.rest.color === "rgb(255, 195, 107)" && !!s8b.done.rest.color && s8b.done.rest.color !== s8b.delete.rest.color]);

  // S9: a field taking focus while the mode is live (a programmatic focusNode) clears the selection
  // and the bar goes.
  const ps9 = await p12Page();
  await beginSel(ps9, "p12-10");
  await ps9.evaluate(async () => (await window.__PF_APP_IMPORT("/src/state/windowState.ts")).useWindowState.getState().focusNode("p12-20", "main", { type: "end" }));
  await settle(ps9, 80);
  const s9 = await selState(ps9);
  await ps9.close();
  log.s9 = s9;
  checks.push(["22e S9: a field focused while live (focusNode) clears the selection, ends the mode and takes the bar away", s9.ids.length === 0 && !s9.live && s9.bar === null && s9.focusId === "p12-20"]);

  // S10 (desktop): a sweep selection shows no bar, and the phantom-shaped press still clears it there
  // (no phantom check on the desktop).
  log.s10 = { bar: s5.deskBar, before: s5.deskBefore, after: s5.deskAfter };
  checks.push(["22e S10 (desktop): a mouse sweep selection shows no selection bar, and a phantom-shaped press (<html>, −1, −1) still clears it, as today", s5.deskBar === false && s5.deskBefore === 3 && s5.deskAfter === 0]);

  // S11: from a FOCUSED row with the soft keyboard up, its ⋯ → Select: the editor blurred and focus
  // cleared first — nothing focused, no keyboard toolbar, exactly one toolbar at the bottom (the
  // selection bar) and --pf-bottom-bar its; the keyboard going down then leaves the mode live.
  const ps11 = await p12Page();
  await kbOnRow(ps11, "p12-10");
  const s11 = { before: await focusOf(ps11) };
  {
    const dots = await ps11.locator('.node-row[data-node-id="p12-10"] .row-action[aria-label="Node menu"]').first().boundingBox({ timeout: 2000 }).catch(() => null);
    if (dots) await ps11.touchscreen.tap(dots.x + dots.width / 2, dots.y + dots.height / 2);
    await settle(ps11, 150);
    s11.items = await menuOpen(ps11);
    const sb = await ps11.locator('[data-row-actions-menu] [role="menuitem"]', { hasText: /^Select$/ }).first().boundingBox({ timeout: 2000 }).catch(() => null);
    if (sb) await ps11.touchscreen.tap(sb.x + sb.width / 2, sb.y + sb.height / 2);
    await settle(ps11, 150);
    s11.after = await selState(ps11);
    await kbHide(ps11);
    await settle(ps11, 80);
    s11.hidden = await selState(ps11);
  }
  await ps11.close();
  log.s11 = s11;
  checks.push(["22e S11: ⋯ → Select on the row being edited (the soft keyboard up) — activeElement body, nothing focused, no keyboard toolbar, exactly one toolbar (the selection bar), --pf-bottom-bar its height + 16", s11.before.editor && same(s11.after.ids, ["p12-10"]) && s11.after.live && s11.after.active === "body" && s11.after.focusId === null && !s11.after.kbBar && s11.after.toolbars === 1 && !!s11.after.bar && Math.abs(parseFloat(s11.after.bottomBar) - (s11.after.bar.rect.height + 16)) <= 0.5]);
  checks.push(["22e S11: …and the keyboard going down leaves the mode live", same(s11.hidden.ids, ["p12-10"]) && s11.hidden.live && !!s11.hidden.bar]);

  // S12: while live, a 600 ms hold on a MEMBER's glyph lifts the whole block (every member dimmed),
  // and released in place commits nothing and leaves the selection live; a 600 ms hold on a
  // NON-member's text opens no menu, and moves the far end there (it is a tap).
  const ps12 = await p12Page();
  await beginSel(ps12, "p12-10");
  await ps12.evaluate(async () => (await window.__PF_APP_IMPORT("/src/state/selection.ts")).useSelection.getState().start("p12-10", "p12-12"));
  await settle(ps12, 60);
  const s12 = {};
  {
    const g = await glyphOf(ps12, "p12-11");
    const n = await callCount(ps12);
    s12.lift = await hold22(ps12, g.x, g.y, 800, {
      probeAt: 680,
      probe: () => Object.fromEntries(["p12-10", "p12-11", "p12-12", "p12-13"].map((id) => [id, document.querySelector(`.node-row[data-node-id="${id}"]`)?.style.opacity ?? null])),
    });
    await settle(ps12, 200);
    s12.liftCalls = (await callsSince(ps12, n)).filter((c) => /move/.test(c.cmd));
    s12.afterLift = await selState(ps12);
    s12.other = await holdRow(ps12, "p12-14", 600);
    s12.otherMenu = await menuOpen(ps12);
    s12.afterOther = await selState(ps12);
  }
  await ps12.close();
  log.s12 = s12;
  checks.push(["22e S12: a 600 ms hold on a MEMBER's glyph lifts the whole block — every member dimmed (0.35), a non-member not", s12.lift.probed?.["p12-10"] === "0.35" && s12.lift.probed?.["p12-11"] === "0.35" && s12.lift.probed?.["p12-12"] === "0.35" && s12.lift.probed?.["p12-13"] !== "0.35"]);
  checks.push(["22e S12: …released in place it commits nothing, and the selection is still live", s12.liftCalls.length === 0 && same(s12.afterLift.ids, span(10, 12)) && s12.afterLift.live]);
  checks.push(["22e S12: a 600 ms hold on a NON-member's text opens no menu — a tap: the selection survives with its far end there", s12.otherMenu === null && same(s12.afterOther.ids, span(10, 14)) && s12.afterOther.live && !!s12.other?.prevented]);

  // U8 (moved from C5): with a touch selection live, a finger tap on the TopBar's Undo sends ONE undo
  // and keeps the selection (the Mac's ⌘Z keeps one too): the bar still up, the same range.
  const pu8 = await p12Page();
  await history(pu8, true, true);
  await beginSel(pu8, "p12-10");
  await pu8.evaluate(async () => (await window.__PF_APP_IMPORT("/src/state/selection.ts")).useSelection.getState().start("p12-10", "p12-12"));
  await settle(pu8, 60);
  const u8 = {};
  {
    const n = await callCount(pu8);
    u8.tapped = await tapTop(pu8, "Undo");
    u8.calls = await callsSince(pu8, n);
    u8.st = await selState(pu8);
  }
  await pu8.close();
  log.u8 = u8;
  checks.push(["22d U8: with a touch selection live, a finger tap on the TopBar's Undo sends ONE undo and the selection stays — the bar up, the same range", u8.tapped && same(u8.calls.map((c) => c.cmd), ["undo"]) && same(u8.st.ids, span(10, 12)) && u8.st.live && !!u8.st.bar]);

  // ---- 22f · text selection (C8) ------------------------------------------------------------------
  // 12.4: the live editor keeps the system's selection (handles, loupe, edit menu — the simulator's
  // textsel group drives its double tap), and on mobile (`caps.carrySelection`) RowEditor's adoption
  // of a change it did not make — a peer's delta, the store's undo — happens AT ONCE and carries a
  // live selection through it in its own direction (`mapOffsetThroughEdit`: an edit that only
  // touches a boundary falls outside the selection), where the desktop collapses it as it always has.
  // Every selection here is read twice: by the qa's own oracle (a Range from the editor's start to
  // the anchor / the focus, its text length — the editor's text is flat, one run, no <br>) and by
  // the app's `selectionPoints`, which must agree.
  /** `id`'s record from the mirror, `patch`ed, delivered as a delta from `origin` (a PEER window by
   * default — no echo of the editor's own, exactly how another device's change arrives). */
  const remote22 = (pg, id, patch, origin = "w1") =>
    pg.evaluate(
      async ({ id, patch, origin }) => {
        const { mirror } = await window.__PF_APP_IMPORT("/src/state/mirror.ts");
        window.__PF_QA_DELTA([{ type: "upsert", node: { ...mirror.get(id), ...patch } }], origin);
      },
      { id, patch, origin },
    );
  /** The focused editor: its text, the selection's anchor and focus (the qa's own and the app's), and
   * the text of every run painted bold. */
  const sel22 = (pg) =>
    pg.evaluate(async () => {
      const { selectionPoints } = await window.__PF_APP_IMPORT("/src/lib/caret.ts");
      const a = document.activeElement;
      const ed = a?.classList?.contains("node-editor") ? a : null;
      const s = window.getSelection();
      if (!ed) return { editor: false };
      const inside = !!s?.anchorNode && ed.contains(s.anchorNode) && ed.contains(s.focusNode);
      const off = (n, o) => {
        const r = document.createRange();
        r.setStart(ed, 0);
        r.setEnd(n, o);
        return r.toString().length;
      };
      return {
        editor: true,
        row: ed.closest(".node-row[data-node-id]")?.dataset.nodeId ?? null,
        text: ed.textContent,
        anchor: inside ? off(s.anchorNode, s.anchorOffset) : null,
        focus: inside ? off(s.focusNode, s.focusOffset) : null,
        collapsed: inside ? s.isCollapsed : null,
        app: selectionPoints(ed),
        bold: [...ed.querySelectorAll("span")].filter((x) => parseInt(getComputedStyle(x).fontWeight, 10) >= 600).map((x) => x.textContent),
      };
    });
  /** The editor's selection set with its DIRECTION by the qa itself (`setBaseAndExtent` on its text
   * nodes), never the app's helpers. */
  const setPts22 = (pg, anchor, focus) =>
    pg.evaluate(
      ({ anchor, focus }) => {
        const ed = document.activeElement;
        const at = (o) => {
          const w = document.createTreeWalker(ed, NodeFilter.SHOW_TEXT);
          let n;
          while ((n = w.nextNode())) {
            if (o <= n.nodeValue.length) return [n, o];
            o -= n.nodeValue.length;
          }
          return [ed, ed.childNodes.length];
        };
        const [an, ao] = at(anchor);
        const [fn, fo] = at(focus);
        window.getSelection().setBaseAndExtent(an, ao, fn, fo);
      },
      { anchor, focus },
    );
  const is22 = (r, text, anchor, focus) => !!r?.editor && r.text === text && r.anchor === anchor && r.focus === focus && r.app?.anchor === anchor && r.app?.focus === focus;
  const HW = "hello world";

  // T1: the live editor is the system's to select — a contenteditable whose computed
  // `-webkit-user-select` is not `none` — and a static row's text is `none` (§2 A2's rule, Phase 11's).
  const pt1 = await p12Page();
  await rowAt(pt1, "p12-20", 300);
  await tapText(pt1, "p12-20");
  const t1 = await pt1.evaluate(() => {
    const us = (el) => (el ? getComputedStyle(el).getPropertyValue("-webkit-user-select") : null);
    const ed = document.activeElement;
    const other = document.querySelector('.node-row[data-node-id="p12-21"] .node-text-wrap');
    return {
      editor: ed?.classList?.contains("node-editor") ?? false,
      editable: ed?.isContentEditable ?? false,
      edUs: us(ed),
      staticWrap: us(other),
      staticText: us(other?.querySelector(".node-text-static")),
    };
  });
  await pt1.close();
  log.t1 = t1;
  checks.push([`22f T1: the live editor is a contenteditable the system selects (computed -webkit-user-select ${t1.edUs}, not none); a static row's text is -webkit-user-select: none`, t1.editor && t1.editable && !!t1.edUs && t1.edUs !== "none" && t1.staticWrap === "none" && t1.staticText === "none"]);

  // T2 (kp): [0, 5] selected in "hello world", then REMOTE deltas, each read within two frames: "XY"
  // at 0 (the selection's START — outside it, §4.6's tie) → [2, 7]; back to "hello world" (a
  // deletion before it) → [0, 5]; "XY" at 5 (its END) → [0, 5]; a BACKWARD [5, 0] through "XY" at 0 →
  // backward [7, 2]; then a STYLE delta (bold [0, 3]) → the text and the backward selection
  // unchanged, the bold painted.
  const pt2 = await p12Page();
  await rowAt(pt2, "p12-21", 300);
  await remote22(pt2, "p12-21", { text: HW, boldRanges: [], italicRanges: [], underlineRanges: [] });
  await settle(pt2, 40);
  await tapText(pt2, "p12-21");
  const t2 = {};
  const step2 = async (name, patch) => {
    await remote22(pt2, "p12-21", patch);
    await frames2(pt2);
    t2[name] = await sel22(pt2);
  };
  await selectIn(pt2, 0, 5);
  await frames2(pt2);
  t2.staged = await sel22(pt2);
  await step2("atStart", { text: "XY" + HW });
  await step2("deletedBefore", { text: HW });
  await selectIn(pt2, 0, 5);
  await frames2(pt2);
  await step2("atEnd", { text: "helloXY world" });
  await step2("deletedAtEnd", { text: HW });
  await setPts22(pt2, 5, 0);
  await frames2(pt2);
  t2.backStaged = await sel22(pt2);
  await step2("backward", { text: "XY" + HW });
  await step2("style", { text: "XY" + HW, boldRanges: [0, 3] });
  await pt2.close();
  log.t2 = t2;
  checks.push(["22f T2: [0, 5] selected in the live editor (read by the qa's own oracle and the app's selectionPoints alike)", is22(t2.staged, HW, 0, 5)]);
  checks.push(["22f T2: a remote \"XY\" inserted at 0 — the selection's START — is in the editor within two frames and the selection is carried to [2, 7], not collapsed (an edit touching a boundary falls outside it)", is22(t2.atStart, "XY" + HW, 2, 7) && t2.atStart.collapsed === false]);
  checks.push(["22f T2: …and a remote deletion of that \"XY\" (before the selection) carries it back to [0, 5]", is22(t2.deletedBefore, HW, 0, 5)]);
  checks.push(["22f T2: \"XY\" inserted at 5 — the selection's END — leaves it [0, 5] (a peer's text typed against a selected word never joins it)", is22(t2.atEnd, "helloXY world", 0, 5) && is22(t2.deletedAtEnd, HW, 0, 5)]);
  checks.push(["22f T2: a BACKWARD [5, 0] selection is carried backward — anchor 7, focus 2", is22(t2.backStaged, HW, 5, 0) && is22(t2.backward, "XY" + HW, 7, 2)]);
  checks.push(["22f T2: a remote STYLE delta (bold [0, 3]) — the bold painted, the text, the selection and its direction unchanged", is22(t2.style, "XY" + HW, 7, 2) && same(t2.style.bold, ["XYh"])]);

  // T2b (review R12): an emoji a peer types just BEFORE a selected emoji stays outside the selection.
  // "😀 hi" with the emoji selected ([0, 2]); the peer's text is "👍😀 hi" — both emoji start 0xD83D,
  // so a diff of code units would read the insertion one unit INSIDE 😀 and the carry would grow the
  // selection over 👍 ([0, 4]). Read on code-point boundaries it moves to [2, 4], still exactly 😀.
  const E_SMILE = "\u{1F600}";
  const E_THUMB = "\u{1F44D}";
  const pt2b = await p12Page();
  await rowAt(pt2b, "p12-24", 300);
  await remote22(pt2b, "p12-24", { text: `${E_SMILE} hi`, boldRanges: [], italicRanges: [], underlineRanges: [] });
  await settle(pt2b, 40);
  await tapText(pt2b, "p12-24");
  const t2b = {};
  await selectIn(pt2b, 0, 2);
  await frames2(pt2b);
  t2b.staged = await sel22(pt2b);
  await remote22(pt2b, "p12-24", { text: `${E_THUMB}${E_SMILE} hi` });
  await frames2(pt2b);
  t2b.carried = await sel22(pt2b);
  t2b.selected = await pt2b.evaluate(() => String(window.getSelection()));
  await pt2b.close();
  log.t2b = t2b;
  checks.push(["22f T2b (review R12): an emoji a peer types just before a selected emoji (👍 before 😀, both starting 0xD83D) stays outside it — [0, 2] carried to [2, 4], the selection still exactly 😀", is22(t2b.staged, `${E_SMILE} hi`, 0, 2) && is22(t2b.carried, `${E_THUMB}${E_SMILE} hi`, 2, 4) && t2b.selected === E_SMILE]);

  // T4 (desktop `dp`) — T2's desktop half, today's adoption byte for byte: the same remote text
  // delta is in the editor within two frames and the selection COLLAPSES to a caret at its old
  // start; a style delta restores the range SORTED (a backward selection comes back forward).
  const dt4 = await kbPage();
  await remote22(dt4, "s1-a", { text: HW });
  await settle(dt4, 40);
  {
    const t = await rowText(dt4, "s1-a").boundingBox();
    await dt4.mouse.click(t.x + 12, t.y + 8);
    await settle(dt4);
  }
  const t4 = {};
  await selectIn(dt4, 0, 5);
  await frames2(dt4);
  t4.staged = await sel22(dt4);
  await remote22(dt4, "s1-a", { text: "XY" + HW });
  await frames2(dt4);
  t4.text = await sel22(dt4);
  await setPts22(dt4, 5, 0);
  await frames2(dt4);
  t4.backStaged = await sel22(dt4);
  await remote22(dt4, "s1-a", { text: "XY" + HW, boldRanges: [0, 3] });
  await frames2(dt4);
  t4.style = await sel22(dt4);
  await dt4.close();
  log.t4 = t4;
  checks.push(["22f T4 (desktop): a remote text delta over a [0, 5] selection is adopted within two frames and the selection collapses to a caret at its old start (0), as today", is22(t4.staged, HW, 0, 5) && is22(t4.text, "XY" + HW, 0, 0) && t4.text.collapsed === true]);
  checks.push(["22f T4 (desktop): a remote style delta restores a backward [5, 0] selection SORTED — forward [0, 5] — with the bold painted, as today", is22(t4.backStaged, "XY" + HW, 5, 0) && is22(t4.style, "XY" + HW, 0, 5) && same(t4.style.bold, ["XYh"])]);

  // T4b (review R12, a DESKTOP fix): an emoji typed just before a bold emoji is not bolded. "😀 hi"
  // with 😀 bold ([0, 2]), the caret at 0, 👍 typed: the set_text's bold run moves with 😀 to [2, 2]
  // and 👍 stays plain. The style runs read the same one diff as the carry, which read the shared
  // high half (0xD83D) as common and the typed emoji as an insertion INSIDE the run, so it inherited
  // the bold ([0, 4]) — a pre-existing desktop bug, now fixed on both platforms.
  const dt4b = await kbPage();
  await remote22(dt4b, "s1-b", { text: `${E_SMILE} hi`, boldRanges: [0, 2], italicRanges: [], underlineRanges: [] });
  await settle(dt4b, 40);
  {
    const t = await rowText(dt4b, "s1-b").boundingBox();
    await dt4b.mouse.click(t.x + t.width - 4, t.y + 8);
    await settle(dt4b);
  }
  const t4b = {};
  await selectIn(dt4b, 0, 0);
  await frames2(dt4b);
  {
    const n = await callCount(dt4b);
    await dt4b.keyboard.insertText(E_THUMB);
    await settle(dt4b, 300);
    t4b.calls = (await callsSince(dt4b, n)).filter((c) => c.cmd === "set_text");
    t4b.after = await sel22(dt4b);
  }
  await dt4b.close();
  log.t4b = t4b;
  const last4b = t4b.calls.at(-1)?.args;
  checks.push(["22f T4b (review R12, desktop): 👍 typed just before a bold 😀 — the set_text's bold run moves with 😀 to [2, 2] and 👍 stays plain (it used to inherit the bold: [0, 4])", !!last4b && last4b.text === `${E_THUMB}${E_SMILE} hi` && same(last4b.boldRanges, [2, 2]) && same(t4b.after.bold, [E_SMILE])]);

  // T3: the edit menu's Bold (`execCommand("bold")`, Phase 3's claim) over [0, 5] on `kp` — a
  // set_text with bold [0, 5], and WebKit adds no element of its own (a guard).
  const pt3 = await p12Page();
  await rowAt(pt3, "p12-21", 300);
  await remote22(pt3, "p12-21", { text: HW, boldRanges: [], italicRanges: [], underlineRanges: [] });
  await settle(pt3, 40);
  await tapText(pt3, "p12-21");
  await selectIn(pt3, 0, 5);
  await frames2(pt3);
  const t3 = {};
  {
    const n = await callCount(pt3);
    await pt3.evaluate(() => document.execCommand("bold"));
    await settle(pt3, 60);
    t3.calls = (await callsSince(pt3, n)).filter((c) => c.cmd === "set_text");
    t3.after = await sel22(pt3);
    t3.foreign = await pt3.evaluate(() => document.activeElement.querySelectorAll("b, strong, font").length);
  }
  await pt3.close();
  log.t3 = t3;
  checks.push(["22f T3: the edit menu's Bold (execCommand) over [0, 5] — ONE set_text with bold [0, 5], no B / STRONG / FONT from WebKit, the run painted bold", t3.calls.length === 1 && same(t3.calls[0].args.boldRanges, [0, 5]) && t3.calls[0].args.text === HW && t3.foreign === 0 && same(t3.after.bold, ["hello"])]);

  // T5: select [0, 5], the toolbar's Bold (a set_text with bold [0, 5]; its echo staged), then the
  // store's UNDO as a delta (`origin: "undo"`) restoring the un-bolded runs → within two frames the
  // editor's runs are the store's (no bold) and the selection still [0, 5]; a typed character then
  // sends a set_text with no bold range.
  const pt5 = await p12Page();
  await history(pt5, true, false);
  await rowAt(pt5, "p12-22", 300);
  await remote22(pt5, "p12-22", { text: HW, boldRanges: [], italicRanges: [], underlineRanges: [] });
  await settle(pt5, 40);
  await kbOnRow(pt5, "p12-22");
  await selectIn(pt5, 0, 5);
  await settle(pt5, 60);
  const t5 = {};
  {
    let n = await callCount(pt5);
    t5.tapped = await tapKb(pt5, "bold");
    await pt5.waitForTimeout(120);
    t5.bold = (await callsSince(pt5, n)).filter((c) => c.cmd === "set_text");
    await remote22(pt5, "p12-22", { text: HW, boldRanges: [0, 5] }, "main");
    await settle(pt5, 40);
    t5.echoed = await sel22(pt5);
    await remote22(pt5, "p12-22", { text: HW, boldRanges: [] }, "undo");
    await frames2(pt5);
    t5.undone = await sel22(pt5);
    n = await callCount(pt5);
    await pt5.keyboard.type("z");
    await settle(pt5, 120);
    t5.typed = (await callsSince(pt5, n)).filter((c) => c.cmd === "set_text");
  }
  await pt5.close();
  log.t5 = t5;
  checks.push(["22f T5: the toolbar's Bold over [0, 5] sends ONE set_text with bold [0, 5]; its echo leaves the run bold and the selection [0, 5]", t5.tapped && t5.bold.length === 1 && same(t5.bold[0].args.boldRanges, [0, 5]) && same(t5.echoed.bold, ["hello"]) && is22(t5.echoed, HW, 0, 5)]);
  checks.push(["22f T5: the store's undo (a delta, origin undo) is adopted within two frames — no run bold — with the selection still [0, 5] (adopted at once, never deferred)", same(t5.undone.bold, []) && is22(t5.undone, HW, 0, 5)]);
  checks.push(["22f T5: …and a typed character then sends a set_text with NO bold range", t5.typed.length >= 1 && t5.typed.at(-1).args.text === "z world" && same(t5.typed.at(-1).args.boldRanges, [])]);

  // T6: a remote text delta ("XY" appended) while [0, 5] is selected, then a typed character → the
  // set_text it sends holds the remote text, and the character replaced the carried selection.
  const pt6 = await p12Page();
  await rowAt(pt6, "p12-23", 300);
  await remote22(pt6, "p12-23", { text: HW, boldRanges: [], italicRanges: [], underlineRanges: [] });
  await settle(pt6, 40);
  await tapText(pt6, "p12-23");
  await selectIn(pt6, 0, 5);
  await frames2(pt6);
  const t6 = {};
  {
    await remote22(pt6, "p12-23", { text: HW + "XY" });
    await frames2(pt6);
    t6.after = await sel22(pt6);
    const n = await callCount(pt6);
    await pt6.keyboard.type("z");
    await settle(pt6, 120);
    t6.typed = (await callsSince(pt6, n)).filter((c) => c.cmd === "set_text");
  }
  await pt6.close();
  log.t6 = t6;
  checks.push(["22f T6: a remote \"XY\" while [0, 5] is selected, then a typed character — the set_text carries the remote text, the character in place of the carried [0, 5] (\"z worldXY\")", is22(t6.after, HW + "XY", 0, 5) && t6.typed.length >= 1 && t6.typed.at(-1).args.text === "z worldXY"]);

  // H1 (review R2): the debug harness's probe strip (src/spike/spike.css — the Phase 12 check's
  // control input and P4's buttons) adds no rule to the DESKTOP page: each of its rules is scoped to
  // `:root[data-platform="mobile"]`, as the panel offset beside them is. The dev server loads the
  // spike chunk on the desktop page too, so the rules are in its CSSOM to be read.
  const dh1 = await kbPage();
  await dh1.waitForFunction(() => [...document.styleSheets].some((sh) => { try { return [...sh.cssRules].some((r) => String(r.selectorText ?? "").includes(".spk-panel")); } catch { return false; } }), null, { timeout: 5000 }).catch(() => {});
  const h1 = await dh1.evaluate(() => {
    const out = [];
    const walk = (rules) => {
      for (const r of rules) {
        if (r.cssRules) walk(r.cssRules);
        const sel = r.selectorText;
        if (sel && /\.spk-(probe|control-input|p4-btn)\b/.test(sel)) out.push(sel);
      }
    };
    for (const sh of document.styleSheets) {
      try {
        walk(sh.cssRules);
      } catch {
        // a cross-origin sheet
      }
    }
    return out;
  });
  await dh1.close();
  log.h1 = h1;
  checks.push(["22 H1 (review R2): the probe strip's rules (.spk-probe, its [hidden], .spk-control-input, .spk-p4-btn) are in the desktop page's CSSOM only scoped to mobile — every selector of theirs starts :root[data-platform=\"mobile\"]", h1.length >= 4 && h1.every((sel) => sel.split(",").every((x) => x.trim().startsWith(':root[data-platform="mobile"]')))]);

  return { checks, log };
})();
const kbdChecks = kbd.checks;

// ---- 23. Gate 4's printed checklist (the spike panel, mobile) ----------------------------------
// design-p12 §9: each of gate 4's items is "one line on a printed checklist the build shows in the
// spike panel (folded until he opens it)" — `src/spike/gate4.ts`, drawn by `SpikePanel.tsx` behind
// `caps.gate4Checklist`. Its pages run the spike HARNESS (the stub answers the store's `spike` setting
// "1", as on a device launched with PROMPTFLOW_SPIKE=1): `gm`, the mobile shell with a mouse (the
// folio's trackpad, where hover exists), `gt`, the mobile shell with a touchscreen (finger mode), and
// `gd`, the desktop page, whose panel must not change. A tick's record is read where the harness
// sends it: the `spike_log` invoke's lines, `{s, t, type: "gate4", item, done}` (gate4.test.ts pins
// the same line through the real log module).
const gate4 = await (async () => {
  const checks = [];
  const log = {};
  /** The ids in the order the panel prints them — gate4.test.ts's ORDER: §9's eleven, with
   * soft-keyboard.md §10's three after items 3, 8 and 11. */
  const G4_IDS = ["navigate", "reorder", "write", "edit-menu", "undo", "dismiss", "select", "text-selection", "keyboard-up", "window", "writing-tools", "judge", "folio", "folio-switch"];
  const G4_NS = ["1", "2", "3", "+", "4", "5", "6", "7", "8", "+", "9", "10", "11", "+"];
  /** The harness ON (only `spike`; `spikeBench` / `spikeFocus` stay off), and the app's OWN module
   * instance of a path (section 22's helper). */
  const SPIKE_ON = () => {
    window.__PF_QA_ANSWER = (cmd, args) => (cmd === "get_setting" ? (args?.key === "spike" ? "1" : null) : undefined);
    window.__PF_APP_IMPORT = (path) => {
      const hit = performance
        .getEntriesByType("resource")
        .map((e) => e.name)
        .filter((n) => new URL(n).pathname === path)
        .pop();
      return import(hit ?? path);
    };
  };
  const frames = (pg) => pg.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  const settle = async (pg, ms = 80) => {
    await frames(pg);
    await pg.waitForTimeout(ms);
    await frames(pg);
  };
  const harnessPage = async (opts) => {
    const pg = await shellPage(SNAPSHOT, { width: 1024, height: 1366, init: SPIKE_ON, ...opts });
    await pg.waitForSelector(".spk-panel", { timeout: 10000 });
    // Every focus change from here on, and where it went (a spike element or not).
    await pg.evaluate(() => {
      window.__PF_QA_G4F = [];
      for (const t of ["focusin", "focusout"]) window.addEventListener(t, (e) => window.__PF_QA_G4F.push({ t, spike: !!e.target?.closest?.("#pf-spike") }), true);
    });
    await settle(pg);
    return pg;
  };
  const state = (pg) =>
    pg.evaluate(() => {
      const sec = document.querySelector(".spk-g4");
      const head = sec?.querySelector(".spk-g4-head");
      return {
        panel: !!document.querySelector(".spk-panel"),
        section: !!sec,
        first: !!sec && document.querySelector(".spk-body")?.firstElementChild === sec,
        expanded: head?.getAttribute("aria-expanded") ?? null,
        headTab: head ? head.tabIndex : null,
        title: sec?.querySelector(".spk-g4-title")?.textContent ?? null,
        count: sec?.querySelector(".spk-g4-count")?.textContent ?? null,
        hint: !!sec?.querySelector(".spk-g4-hint"),
        items: [...document.querySelectorAll(".spk-g4-item")].map((b) => ({
          id: b.dataset.g4Item,
          n: b.querySelector(".spk-g4-n")?.textContent ?? null,
          checked: b.getAttribute("aria-checked"),
          role: b.getAttribute("role"),
          done: b.classList.contains("done"),
          tab: b.tabIndex,
          text: b.querySelector(".spk-g4-text")?.textContent ?? "",
        })),
      };
    });
  /** The `gate4` lines the harness has logged since call `n` (its batches flush 500 ms after a write). */
  const g4Lines = (pg, n = 0) =>
    pg.evaluate(
      (n) =>
        window.__PF_QA_CALLS.slice(n)
          .filter((c) => c.cmd === "spike_log")
          .flatMap((c) => c.args?.lines ?? [])
          .map((l) => JSON.parse(l))
          .filter((l) => l.type === "gate4"),
      n,
    );
  const callCount = (pg) => pg.evaluate(() => window.__PF_QA_CALLS.length);
  const item = (pg, id) => pg.locator(`.spk-g4-item[data-g4-item="${id}"]`);
  /** Where focus is: the active element (a row's editor names its row), the selection's place in it,
   * and the focus changes since `k`. */
  const focusAt = (pg, k = 0) =>
    pg.evaluate((k) => {
      const a = document.activeElement;
      const sel = getSelection();
      return {
        row: a?.closest?.(".node-row[data-node-id]")?.dataset.nodeId ?? null,
        editor: !!a?.isContentEditable,
        tag: a ? a.tagName.toLowerCase() : null,
        spike: !!a?.closest?.("#pf-spike"),
        sel: sel && sel.rangeCount && a?.contains(sel.anchorNode) ? [sel.anchorOffset, sel.focusOffset] : null,
        changes: window.__PF_QA_G4F.slice(k),
        mark: window.__PF_QA_G4F.length,
      };
    }, k);
  const rowTextBox = (pg, id) => pg.locator(`.node-row[data-node-id="${id}"] .node-text-wrap`).first().boundingBox();

  // ---- G1–G3, on the folio-style page (a mouse) -----------------------------------------------
  const gm = await harnessPage();
  // G1: folded at launch — the head alone, first in the panel's body.
  const g1 = await state(gm);
  // G2: a tap on the head opens it: the hint and the fourteen lines, in order.
  const m0 = await focusAt(gm);
  await gm.click(".spk-g4-head");
  await settle(gm);
  const g2 = await state(gm);
  const g2f = await focusAt(gm, m0.mark);
  // (A list that was open at launch has just been folded: open it again, so the steps below run.)
  if (g2.expanded !== "true") {
    await gm.click(".spk-g4-head");
    await settle(gm);
  }
  // G3: a tap on a line ticks it and writes ONE record; a second tap takes it back, ONE more.
  let n = await callCount(gm);
  await item(gm, "write").click();
  await settle(gm, 40);
  const g3tick = await state(gm);
  await gm.waitForTimeout(700);
  const g3rec = await g4Lines(gm, n);
  n = await callCount(gm);
  await item(gm, "write").click();
  await settle(gm, 40);
  const g3untick = await state(gm);
  await gm.waitForTimeout(700);
  const g3rec2 = await g4Lines(gm, n);
  // G4: the ticks outlive the list's fold and the panel's Hide, as gate 1's arrivals do; Reset (the
  // key matrix's) leaves them.
  await item(gm, "select").click();
  await item(gm, "folio-switch").click();
  await gm.click(".spk-g4-head");
  await gm.locator(".spk-panel .spk-btn", { hasText: "Hide" }).click();
  await settle(gm);
  const g4hidden = await gm.evaluate(() => ({ panel: !!document.querySelector(".spk-panel"), pill: !!document.querySelector(".spk-pill") }));
  await gm.click(".spk-pill");
  await settle(gm);
  const g4folded = await state(gm);
  await gm.click(".spk-g4-head");
  await gm.locator(".spk-panel .spk-btn", { hasText: "Reset" }).click();
  await settle(gm);
  const g4back = await state(gm);
  log.g = { g1, g2: { ...g2, items: g2.items.map((i) => `${i.n}:${i.id}`) }, g3rec, g3rec2, g4hidden, g4folded: { expanded: g4folded.expanded, count: g4folded.count }, g4back: g4back.items.filter((i) => i.done).map((i) => i.id) };
  checks.push(["23 G1: on mobile with the spike harness on, the panel opens with a Gate 4 section FIRST in its body, folded — the head (\"Gate 4\", 0/14), no hint, no lines", g1.panel && g1.section && g1.first && g1.expanded === "false" && g1.title === "Gate 4" && g1.count === "0/14" && !g1.hint && g1.items.length === 0]);
  checks.push(["23 G2: a tap on the head opens it — the hint and design-p12 §9's eleven lines in order, numbered 1–11, with soft-keyboard.md §10's three (\"+\") after items 3, 8 and 11; each line a checkbox, unticked", g2.expanded === "true" && g2.hint && JSON.stringify(g2.items.map((i) => i.id)) === JSON.stringify(G4_IDS) && JSON.stringify(g2.items.map((i) => i.n)) === JSON.stringify(G4_NS) && g2.items.every((i) => i.role === "checkbox" && i.checked === "false" && !i.done && i.text.length > 20)]);
  checks.push(["23 G2: no line names a review or spec id (Ryan's words)", g2.items.length === 14 && g2.items.every((i) => !/\[R:|\bR\d+\b|§|review|design-p|\b\d+\.\d+\b/.test(i.text))]);
  checks.push(["23 G3: a tap on a line ticks it (aria-checked, .done, the head's count 1/14) and writes ONE gate4 record {s, t, type, item, done: true}", g3tick.items.find((i) => i.id === "write")?.checked === "true" && g3tick.items.find((i) => i.id === "write")?.done && g3tick.count === "1/14" && g3rec.length === 1 && g3rec[0].item === "write" && g3rec[0].done === true && typeof g3rec[0].t === "number" && JSON.stringify(Object.keys(g3rec[0]).sort()) === JSON.stringify(["done", "item", "s", "t", "type"])]);
  checks.push(["23 G3: a second tap takes the tick back and writes ONE record, done: false", g3untick.items.find((i) => i.id === "write")?.checked === "false" && g3untick.count === "0/14" && g3rec2.length === 1 && g3rec2[0].item === "write" && g3rec2[0].done === false && g3rec2[0].t >= g3rec[0].t]);
  checks.push(["23 G4: the ticks outlive folding the list, hiding the panel and its Reset — reopened it is folded as left, 2/14, the same two lines ticked", g4hidden.pill && !g4hidden.panel && g4folded.expanded === "false" && g4folded.count === "2/14" && JSON.stringify(g4back.items.filter((i) => i.done).map((i) => i.id)) === JSON.stringify(["select", "folio-switch"])]);

  // ---- G5: it never takes focus — with nothing focused, and over a row being edited -------------
  const g5 = {};
  g5.head = g2f;
  let k = (await focusAt(gm)).mark;
  await item(gm, "navigate").click();
  await settle(gm);
  g5.blank = await focusAt(gm, k);
  const tb = await rowTextBox(gm, "n4");
  await gm.mouse.click(tb.x + 20, tb.y + tb.height / 2);
  await settle(gm, 120);
  g5.editing = await focusAt(gm);
  k = g5.editing.mark;
  await item(gm, "navigate").click();
  await settle(gm);
  await gm.click(".spk-g4-head");
  await settle(gm);
  await gm.click(".spk-g4-head");
  await settle(gm);
  g5.after = await focusAt(gm, k);
  g5.tabs = await gm.evaluate(() => [...document.querySelectorAll(".spk-g4 button")].map((b) => b.tabIndex));
  log.g5 = g5;
  checks.push(["23 G5: with nothing focused a tap on the head or a line focuses nothing (the body stays active; no focus event in the panel)", g5.head.tag === "body" && g5.head.changes.length === 0 && g5.blank.tag === "body" && g5.blank.changes.length === 0]);
  checks.push(["23 G5: over a row being edited, a tap on a line and on the head leaves the row's editor focused with its caret where it was (no focusout, no focusin)", g5.editing.row === "n4" && g5.editing.editor && g5.editing.sel !== null && g5.after.row === "n4" && g5.after.editor && !g5.after.spike && JSON.stringify(g5.after.sel) === JSON.stringify(g5.editing.sel) && g5.after.changes.length === 0]);
  checks.push(["23 G5: no control of the section is in the tab order (tabIndex −1)", g5.tabs.length === 15 && g5.tabs.every((t) => t === -1)]);

  // ---- G6: equal padding on all four sides, computed — and as ink, each label trimmed ----------
  const g6 = await gm.evaluate(() =>
    [...document.querySelectorAll(".spk-g4-head, .spk-g4-item")].map((el) => {
      const cs = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      const kids = [...el.children].map((s) => s.getBoundingClientRect());
      const bw = ["Top", "Right", "Bottom", "Left"].map((s) => parseFloat(cs[`border${s}Width`]) || 0);
      const lead = el.firstElementChild;
      const lcs = getComputedStyle(lead);
      return {
        id: el.dataset.g4Item ?? "head",
        pad: [cs.paddingTop, cs.paddingRight, cs.paddingBottom, cs.paddingLeft].map((v) => parseFloat(v)),
        ink: [
          Math.min(...kids.map((b) => b.top)) - r.top - bw[0],
          r.right - bw[1] - Math.max(...kids.map((b) => b.right)),
          r.bottom - bw[2] - Math.max(...kids.map((b) => b.bottom)),
          Math.min(...kids.map((b) => b.left)) - r.left - bw[3],
        ].map((v) => +v.toFixed(2)),
        trimmed: [...el.children].every((s) => s.classList.contains("text-trim")),
        // The lead span is one line ("Gate 4", a number): trimmed to its cap band it is well under
        // its font size; an untrimmed line box is 1.35 × it.
        leadH: +lead.getBoundingClientRect().height.toFixed(2),
        leadFs: parseFloat(lcs.fontSize),
      };
    }),
  );
  log.g6 = { head: g6[0], first: g6[1], rest: g6.slice(2).map((x) => `${x.id}:${x.ink.join("/")}`) };
  checks.push(["23 G6: the head and every line are padded EQUALLY on all four sides (computed, 12px)", g6.length === 15 && g6.every((x) => x.pad.every((p) => p === 12))]);
  checks.push(["23 G6: …and as ink — each label trimmed to its cap band (.text-trim), the labels sit exactly the padding in from every edge", g6.every((x) => x.trimmed && x.leadH < 0.85 * x.leadFs && x.ink.every((v, i) => Math.abs(v - x.pad[i]) <= 0.5))]);

  // ---- G7: the rows' highlight arrives at once and leaves over 200ms (computed, both states) -----
  const hoverRead = async (pg, sel) => {
    const el = pg.locator(sel).first();
    await el.scrollIntoViewIfNeeded();
    const read = () =>
      el.evaluate((e) => {
        const cs = getComputedStyle(e);
        return { hover: e.matches(":hover"), prop: cs.transitionProperty, dur: cs.transitionDuration, bg: cs.backgroundColor };
      });
    // At rest: the pointer well away, and any fade an earlier press left run out.
    await pg.mouse.move(2, 600);
    await pg.waitForTimeout(300);
    const rest = await read();
    const bb = await el.boundingBox();
    await pg.mouse.move(bb.x + bb.width / 2, bb.y + bb.height / 2);
    await frames(pg);
    const on = await read();
    await pg.mouse.move(2, 600);
    await frames(pg);
    const off = await read();
    await pg.waitForTimeout(300);
    const gone = await read();
    return { rest, on, off, gone };
  };
  const g7 = { head: await hoverRead(gm, ".spk-g4-head"), line: await hoverRead(gm, '.spk-g4-item[data-g4-item="judge"]'), last: await hoverRead(gm, '.spk-g4-item[data-g4-item="folio-switch"]') };
  log.g7 = g7;
  const fadeOut = (s) => !s.hover && /background-color/.test(s.prop) && s.dur === "0.2s";
  const CLEAR = "rgba(0, 0, 0, 0)";
  const FILL = "rgba(255, 255, 255, 0.08)";
  checks.push(["23 G7: un-hovered, the head and two lines carry `background-color 200ms` (the fade OUT) and no fill; hovered, `0s` (the instant IN)", Object.values(g7).every((h) => fadeOut(h.rest) && h.rest.bg === CLEAR && h.on.hover && h.on.dur === "0s" && /background-color/.test(h.on.prop) && fadeOut(h.off) && fadeOut(h.gone))]);
  checks.push(["23 G7: …as it paints — the full fill two frames after the pointer arrives, still part-way out two frames after it leaves, gone by 300ms", Object.values(g7).every((h) => h.on.bg === FILL && h.off.bg !== CLEAR && h.off.bg !== FILL && h.gone.bg === CLEAR)]);
  await gm.close();

  // ---- G8–G10, on the touch page: fingers, the keyboard toolbar, the selection bar -------------
  const gt = await harnessPage({ hasTouch: true });
  /** A trusted FINGER tap at the middle of `sel` (a selector or a locator), scrolled into the panel's
   * view first. */
  const tap = async (pg, sel) => {
    const el = typeof sel === "string" ? pg.locator(sel).first() : sel;
    await el.scrollIntoViewIfNeeded();
    const bb = await el.boundingBox();
    await pg.touchscreen.tap(bb.x + bb.width / 2, bb.y + bb.height / 2);
    await settle(pg);
  };
  // A finger opens the list (with the pointerdown cancelled, WebKit drops the tap's click: if it did,
  // the list is opened with the mouse so the steps below still run, and the check fails).
  await tap(gt, ".spk-g4-head");
  const g8 = { fingerOpened: (await state(gt)).expanded === "true" };
  if (!g8.fingerOpened) await gt.click(".spk-g4-head");
  const tb2 = await rowTextBox(gt, "n4");
  await gt.touchscreen.tap(tb2.x + 20, tb2.y + Math.min(10, tb2.height / 2));
  await settle(gt, 120);
  g8.editing = await focusAt(gt);
  // The soft keyboard, as section 22 emulates D12.1: the web view shortened by the overlap, then the
  // event (the payload's literal is cargo's).
  const base = gt.viewportSize();
  await gt.setViewportSize({ width: base.width, height: base.height - 400 });
  await gt.evaluate(() => window.__PF_QA_EVENT("input://keyboard", { phase: "show", overlap: 400, height: 400, duration: 0, curve: 7, docked: true, local: true, seq: 1 }));
  await settle(gt, 120);
  const rects = (pg) =>
    pg.evaluate(() => {
      const r = (s) => document.querySelector(s)?.getBoundingClientRect().toJSON() ?? null;
      return { panel: r(".spk-panel"), pill: r(".spk-pill"), kb: r(".kb-bar"), sel: r("[data-selection-bar]"), ih: innerHeight };
    });
  g8.kbUp = await rects(gt);
  const k8 = (await focusAt(gt)).mark;
  await tap(gt, '.spk-g4-item[data-g4-item="dismiss"]');
  g8.afterTap = { focus: await focusAt(gt, k8), bar: !!(await gt.$(".kb-bar")), done: (await state(gt)).items.find((i) => i.id === "dismiss")?.done };
  await tap(gt, gt.locator(".spk-panel .spk-btn", { hasText: "Hide" }));
  g8.pillUp = await rects(gt);
  if (g8.pillUp.pill) await tap(gt, ".spk-pill");
  // Keyboard down, then a touch selection (the row menu's Select, through the app's own module).
  await gt.evaluate(() => (document.activeElement)?.blur());
  await gt.setViewportSize(base);
  await gt.evaluate(() => window.__PF_QA_EVENT("input://keyboard", { phase: "hide", overlap: 0, height: 0, duration: 0, curve: 7, docked: false, local: true, seq: 2 }));
  await settle(gt, 120);
  await gt.evaluate(async () => (await window.__PF_APP_IMPORT("/src/state/touchSelect.ts")).beginTouchSelection("n4"));
  await settle(gt, 120);
  g8.selUp = await rects(gt);
  log.g8 = g8;
  const above = (box, bar) => !!box && !!bar && box.bottom <= bar.top + 0.5;
  checks.push(["23 G8: a finger's tap on the head opens the list (the panel never cancels a finger's pointerdown)", g8.fingerOpened]);
  checks.push(["23 G8: a finger's tap on a line over a row being edited keeps the editor focused (no focus change) and the keyboard toolbar up, and ticks it", g8.editing.row === "n4" && g8.editing.editor && g8.afterTap.focus.row === "n4" && g8.afterTap.focus.editor && g8.afterTap.focus.changes.length === 0 && g8.afterTap.bar && g8.afterTap.done === true]);
  checks.push(["23 G8: with the list open the panel covers neither bar — its bottom above the keyboard toolbar's top, and above the selection bar's; a finger on Hide folds it to the pill, also above the toolbar, and a finger on the pill brings it back", above(g8.kbUp.panel, g8.kbUp.kb) && !g8.pillUp.panel && above(g8.pillUp.pill, g8.pillUp.kb) && above(g8.selUp.panel, g8.selUp.sel) && g8.kbUp.panel.height > 300 && g8.selUp.panel.height > 300]);

  // G10: a tap on a line never ends a touch selection (`data-keeps-selection`): a finger's tap, and the
  // compat mousedown iOS sends after one (dispatched as WebKit would, at the line).
  const selLive = (pg) => pg.evaluate(async () => ({ live: (await window.__PF_APP_IMPORT("/src/state/touchSelect.ts")).useTouchSelect.getState().live, ids: (await window.__PF_APP_IMPORT("/src/state/selection.ts")).useSelection.getState().resolved?.ids ?? [] }));
  const g10 = { before: await selLive(gt) };
  await tap(gt, '.spk-g4-item[data-g4-item="select"]');
  g10.afterTap = await selLive(gt);
  await gt.evaluate(() => {
    const el = document.querySelector('.spk-g4-item[data-g4-item="select"]');
    const r = el.getBoundingClientRect();
    el.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, composed: true, button: 0, buttons: 1, clientX: r.left + 20, clientY: r.top + 10, view: window }));
  });
  await settle(gt);
  g10.afterCompat = await selLive(gt);
  g10.ticked = (await state(gt)).items.find((i) => i.id === "select")?.done;
  log.g10 = g10;
  checks.push(["23 G10: in a touch selection, a tap on a line — and the compat mousedown after it — leaves the selection live (item 6 can be ticked mid-selection)", g10.before.live && JSON.stringify(g10.before.ids) === '["n4"]' && g10.afterTap.live && JSON.stringify(g10.afterTap.ids) === '["n4"]' && g10.afterCompat.live && JSON.stringify(g10.afterCompat.ids) === '["n4"]' && g10.ticked === true]);
  // …while hovering, under a finger, shows no fill: the hover rule is keyed on `data-finger`.
  g10.finger = await gt.evaluate(() => {
    const el = document.querySelector('.spk-g4-item[data-g4-item="judge"]');
    return { finger: document.documentElement.hasAttribute("data-finger"), hover: el.matches(":hover"), bg: getComputedStyle(el).backgroundColor };
  });
  await gt.close();

  // ---- G9: the desktop page — the same harness, its panel as it was, no rule of the list ---------
  const gd = await b.newPage({ viewport: { width: 1100, height: 760 }, deviceScaleFactor: 2, colorScheme: "dark" });
  gd.on("pageerror", (e) => errors.push(String(e)));
  await gd.addInitScript(tauriStub, SNAPSHOT);
  await gd.addInitScript(SPIKE_ON);
  await gd.goto(URL_, { waitUntil: "domcontentloaded" });
  await gd.waitForSelector(".spk-panel", { timeout: 10000 });
  await settle(gd);
  const g9 = await gd.evaluate(() => {
    const out = [];
    const walk = (rules) => {
      for (const r of rules) {
        if (r.cssRules) walk(r.cssRules);
        const sel = r.selectorText;
        if (sel && /\.spk-g4/.test(sel)) out.push(sel);
      }
    };
    for (const sh of document.styleSheets) {
      try {
        walk(sh.cssRules);
      } catch {
        // a cross-origin sheet
      }
    }
    const body = document.querySelector(".spk-body");
    return { section: !!document.querySelector(".spk-g4, .spk-g4-item, .spk-g4-head"), firstClass: body?.firstElementChild?.className ?? null, rules: out };
  });
  await gd.close();
  log.g9 = g9;
  checks.push(["23 G9 (desktop): the spike harness on the desktop dev page draws no Gate 4 section — its panel opens on the hint as before", !g9.section && g9.firstClass === "spk-hint"]);
  checks.push(["23 G9 (desktop): every rule of the list (.spk-g4…) is scoped to mobile — each selector starts :root[data-platform=\"mobile\"]", g9.rules.length >= 8 && g9.rules.every((sel) => sel.split(",").every((x) => x.trim().startsWith(':root[data-platform="mobile"]')))]);

  return { checks, log };
})();
const gate4Checks = gate4.checks;

// ---- Report ------------------------------------------------------------------
const eq = (a, b, tol = 0.6) => Math.abs(a - b) <= tol;
const distinct = (xs) => new Set(xs.filter((v) => v != null)).size;
// The tick's ink as a fraction of its own circle's diameter — the one number that says
// "the same check mark" across two circle sizes.
const inkRatio = (g) => (g.check ? +(g.check.w / (2 * g.r + 2)).toFixed(3) : null);
/** Is a resolved colour white (whatever its alpha)? `--text` is white at 0.92. */
const white = (c) => {
  const m = /^rgba?\(([^)]+)\)$/.exec(c ?? "");
  if (!m) return false;
  const [r, g, bl] = m[1].split(",").map((s) => parseFloat(s));
  return r === 255 && g === 255 && bl === 255;
};
const checks = [
  ["divider at rest: rule starts at the row's content edge", eq(rest.ruleLeft, rest.contentLeft)],
  ["divider at rest: actions clip is 0 wide", rest.clipW === 0],
  ["divider hovered: clip opens", hovered.clipW > 20],
  ["divider hovered: rule gives up exactly the clip's width", eq(hovered.ruleLeft - rest.ruleLeft, hovered.clipW)],
  ["divider hovered: actions are + then ⋯, no zoom", JSON.stringify(hovered.btns.map((b) => b.label)) === '["Add node","Node menu"]'],
  ["divider hovered: actions faded in", hovered.btns.every((b) => b.opacity === "1")],
  ["divider: clip width interpolates (>4 distinct frames)", new Set(sweep).size > 4],
  ["divider: the rule IS the row centre (the reference the glyphs align to)", Math.abs(inkOffsets.rule) <= 0.1],
  ["divider: the + is INK-centred on the row, not line-box centred", Math.abs(inkOffsets.plus) <= 0.35],
  ["prompt: two cluster groups", prompt.groups.length === 2],
  ["prompt: top group is flush with the panel's top edge", eq(prompt.groups[0].top, prompt.panel.top, 1)],
  ["prompt: top group is zoom + ⋯", JSON.stringify(prompt.groups[0].buttons) === '["Zoom in","Node menu"]'],
  ["prompt: bottom group is the +", JSON.stringify(prompt.groups[1].buttons) === '["Add node"]'],
  ["prompt: + is flush with the panel's bottom edge", eq(prompt.groups[1].bottom, prompt.panel.bottom, 1)],
  ["prompt: + is LEFT-justified against the panel, not under the ⋯", eq(prompt.groups[1].left, prompt.groups[0].left)],
  ["bullet: one horizontal run, + then zoom then ⋯", JSON.stringify(bullet.btns.map((b) => b.label)) === '["Add node","Zoom in","Node menu"]'],
  ["bullet: the run is one line (all buttons share a top)", new Set(bullet.btns.map((b) => b.top)).size === 1],
  ["bullet: the run hugs the end of the text", bullet.btns[0].top >= 0 && bullet.groups === 0],
  ["arrows: a click puts the caret in the clicked row", arrows.startedIn === "A checkbox child"],
  ["arrows: ↓ steps over a nested divider", arrows.downOverNested === "After the nested divider"],
  ["arrows: ↑ steps back over it", arrows.upOverNested === "A checkbox child"],
  ["arrows: ↓ steps over a root divider", arrows.downOverRoot === "Prompt drafts"],
  ["arrows: ↑ steps back over it", arrows.upOverRoot === "After the nested divider"],
  ["sweep: a drag INSIDE the pressed row selects no node", sweepSiblings.insideRow.length === 0],
  ["sweep: crossing to the next sibling selects both", JSON.stringify(sweepSiblings.members) === '["Press the + at the bottom to add a node","A checkbox child"]'],
  ["sweep: no native text selection survives it", sweepSiblings.native === ""],
  ["sweep: Escape clears the selection", sweepSiblings.afterEscape.length === 0],
  ["sweep: past the parent's last child clamps there (over the divider)", JSON.stringify(sweepClamp.members) === '["A checkbox child","(divider)","After the nested divider"]'],
  ["sweep: upward, a deeper row maps to the anchor-level sibling", JSON.stringify(sweepUp.members) === '["Prompt drafts","Tail node"]'],
  ["sweep: the members' descendants are tinted", sweepUp.tinted.includes("child of the prompt")],
  ["sweep: dragging out of the LIVE editor takes the selection over", JSON.stringify(sweepFromEditor.members) === '["Press the + at the bottom to add a node","A checkbox child"]'],
  ["sweep: the editor's own text selection is gone with it", sweepFromEditor.native === ""],
  ["sweep: a background press anchors on the last row", JSON.stringify(sweepFromBackground.members) === '["Prompt drafts","Tail node"]' && sweepFromBackground.native === ""],
  ["sweep: a glyph press is still the reorder drag", glyphDrag.selected === 0 && glyphDrag.ghost === 1],
  // --- ending a selection ---
  ["end sel: the sweep left a two-node selection live", selBeforeButton.length === 2],
  ["end sel: pressing a row BUTTON drops it", afterButtonPress.length === 0],
  ["end sel: pressing a MEMBER's glyph keeps it", memberGlyphDrag.selected.length === 2],
  ["end sel: …and drags the whole block", memberGlyphDrag.ghost === "2 items"],
  ["end sel: ↓ clears it and focuses past the block (over the divider)", afterArrowDown.selected === 0 && afterArrowDown.focused === "After the nested divider"],
  ["end sel: ↑ clears it and focuses the row above", afterArrowUp.selected === 0 && afterArrowUp.focused === "Welcome to PromptFlow"],
  ["end sel: ⌘B runs the block bold over both members", boldCall.cmd === "toggle_bold_block" && boldCall.args.ids.length === 2],
  ["end sel: ⌘3 over non-prompts FOLDS them into one prompt", foldCall.cmd === "merge_into_prompt" && foldCall.args.ids.length === 2],
  ["end sel: ⌘3 over a range holding a prompt converts instead", convertCall.cmd === "set_kind_block" && convertCall.args.kind === "promptDraft"],
  ["end sel: ⌫ clears it and leaves the caret above the block", afterDelete.selected === 0 && afterDelete.focused === "Welcome to PromptFlow"],
  // --- completion glyph ---
  ["complete: a completed PARENT draws a check mark", restDoneParent.check !== null],
  ["complete: an incomplete parent draws none", restOpenParent.check === null],
  ["complete: its pie is mounted but invisible", restDoneParent.wedge?.opacity === 0],
  ["complete: an incomplete parent's pie is visible", restOpenParent.wedge?.opacity === 1],
  ["complete: the parent's circle stays the PARENT size", restDoneParent.r > restDoneLeaf.r],
  ["complete: the tick is bigger on the bigger circle", restDoneParent.check.w > restDoneLeaf.check.w],
  ["complete: …by the SAME proportion of its circle", eq(inkRatio(restDoneParent), inkRatio(restDoneLeaf), 0.02)],
  ["complete: the tick is centred in the glyph box", eq(restDoneParent.check.cx, restDoneLeaf.check.cx, 0.6) && eq(restDoneParent.check.cy, restDoneLeaf.check.cy, 0.6)],
  ["complete: the tick is the completion green", restDoneParent.check.stroke === restDoneLeaf.check.stroke],
  ["complete: a resting tick is fully drawn (no self-start)", restDoneParent.check.offset === 0],
  ["complete: checking a parent strokes the tick in (>4 frames)", distinct(fullPie.map((f) => f.c)) > 4],
  ["complete: …and fades the pie out under it (>4 frames)", distinct(fullPie.map((f) => f.w)) > 4],
  ["complete: the pie starts opaque and ends invisible", fullPie[0].w === 1 && afterFull.wedge.opacity === 0],
  ["complete: the tick ends fully drawn", afterFull.check?.offset === 0],
  ["complete: a PARTIAL pie fades the same way", distinct(partPie.map((f) => f.w)) > 4 && afterPart.wedge.opacity === 0],
  ["complete: un-checking removes the tick", afterUncheck.check === null],
  ["complete: …and brings the pie back, interpolated", distinct(unchecked.map((f) => f.w)) > 4 && afterUncheck.wedge.opacity === 1],
  ["complete: the pie and the tick are both live animations", paused >= 2],
  // --- parent glyph identity (bullet vs checkbox at full progress) ---
  ["parent glyph: an all-done BULLET's pie is translucent", alpha(bulletDone.wedge) < 1],
  ["parent glyph: its centre dot stays opaque", alpha(bulletDone.dot) === 1],
  ["parent glyph: so the dot is not lost in its own fill", bulletDone.wedge !== bulletDone.dot],
  ["parent glyph: an all-done CHECKBOX's pie is opaque", alpha(checkboxDone.wedge) === 1],
  ["parent glyph: the two all-done glyphs no longer paint the same fill", bulletDone.wedge !== checkboxDone.wedge],
  ["parent glyph: the bullet's last child is a pure HUE change (alpha unchanged)", alpha(bulletDone.wedge) === alpha(bulletHalf.wedge)],
  // --- focus pane: the Current Task line ---
  ["focus: dragging a row's handle to the top commits move_focus(that row, null) — and nothing else", paneDrag.length === 1 && paneDrag[0].node === "fx3" && paneDrag[0].after === null],
  ["focus: …into the middle names the row painted just above the drop as `after`", paneDragMid.length === 1 && paneDragMid[0].node === "fx1" && paneDragMid[0].after === "fx3"],
  ["focus: …past the last row puts it after the last one", paneDragEnd.length === 1 && paneDragEnd[0].node === "fx2" && paneDragEnd[0].after === "fx6"],
  ["focus: …and a drop where it already is sends nothing", paneDragNoop.length === 0],
  ["focus: the task is the first LEAF, not the first child", focusRest[0].task === "Child 1"],
  ["focus: …under the pinned node's own accent title", focusRest[0].title === "Example"],
  ["focus: the task is white, the title is not", white(focusRest[0].taskColor) && !white(focusRest[0].titleColor)],
  ["focus: a pinned node with no children has NO task element", focusRest[1].task === null],
  ["focus: …nor has one whose every child is done", focusRest[2].task === null],
  ["focus: a prompt is never the task, but is DESCENDED into", focusRest[3].task === "Refine the wording"],
  ["focus: a prompt with nothing open under it is backtracked out of", focusRest[4].task === "The real next action"],
  ["focus: a prompt alone leaves no task at all", focusRest[5].task === null],
  ["focus: the ancestor breadcrumb is gone entirely", focusStrays === 0],
  ["focus: clicking the row reveals the TASK through collapsed ancestors", afterReveal.focused === "Child 1" && afterReveal.rowExists],
  ["focus: ticking the task off in the outline advances it, live", afterComplete[0] === "Child 2"],
  ["focus: …and un-ticking it hands it back", afterUncomplete[0] === "Child 1"],
  ["focus: a remote text edit repaints the task line", afterRename[0] === "Child 1, renamed"],
  ["focus: a new first child takes over as the task", afterInsert[0] === "Brand new first child"],
  ["focus: …and deleting it hands the task back", afterRemove[0] === "Child 1, renamed"],
  ["focus: completing a parent skips its whole subtree", afterParentDone[0] === "Child 3"],
  ["focus: the other rows never moved", JSON.stringify(afterParentDone.slice(1)) === JSON.stringify(focusRest.slice(1).map((r) => r.task))],
  ["focus: converting the task to a prompt backtracks off it — on a KIND flip alone", afterKindFlip === "A plain sibling task"],
  ["focus: an over-long task stays on ONE line in the sidebar dock, overflowing", sidebarTask.lines <= 1 && sidebarTask.clipped],
  ["focus: …and that overflow is painted as an ellipsis, not a hard clip", sidebarTask.ellipsis === "ellipsis"],
  ["focus: …without pushing the row wider than the title above it", sidebarTask.withinTitle],
  // --- focus pane: the note line ---
  ["focus note: a pinned node's note shows its first line WITH text, trimmed", focusRest[0].note === "Ship the beta before Friday"],
  ["focus note: …as the MIDDLE line: title, note, task", JSON.stringify(focusRest[0].stack) === '["focus-title","focus-note","focus-task"]'],
  ["focus note: dimmer than the white task line, and not the accent", alpha(focusRest[0].noteColor) < alpha(focusRest[0].taskColor) && focusRest[0].noteColor !== focusRest[0].titleColor],
  ["focus note: a note with no task under it is title + note", focusRest[1].note === "Just a note, no task" && focusRest[1].task === null],
  ["focus note: a node with no note has NO note element", focusRest[2].note === null && focusRest[3].note === null],
  ["focus note: a remote note edit grows the middle line, live", afterNoteEdits[2] === "Added from another window"],
  ["focus note: …and a note blanked to whitespace removes it", afterNoteEdits[1] === null],
  ["focus note: an over-long note stays on ONE line in the sidebar, ellipsized", sidebarNote.lines <= 1 && sidebarNote.clipped && sidebarNote.ellipsis === "ellipsis"],
  // --- folding a hierarchical selection ---
  ["fold: a sweep onto a deeper row still selects two root members", JSON.stringify(foldSel.members) === '["Alpha","Beta"]'],
  ["fold: …with both subtrees, two levels deep, tinted", ["Child one", "Grandchild", "Child two", "Beta's child"].every((t) => foldSel.tinted.includes(t))],
  ["fold: ⌘3 folds the block rather than converting it", foldInvoke.cmd === "merge_into_prompt"],
  ["fold: it sends the MEMBERS, not the tint — the store expands them", JSON.stringify(foldInvoke.args.ids) === '["g1","g2"]'],
  ["fold: a draft nested inside a member does not veto the fold", nestedDraftInvoke.cmd === "merge_into_prompt"],
  ["fold: a LONE member with a deep tint is converted, not folded", soloSel.length === 1 && soloInvoke.cmd === "set_kind_block"],
  // textContent is CSS-blind, so this pins the STRING the store's literal produced, not
  // its rendering; the indent-step checks below are what prove the spaces actually paint.
  ["fold: the prompt's text is the folded list, verbatim", folded.text === FOLDED],
  ["fold: every folded node is gone, the untouched ones stand", JSON.stringify(foldSurvivors) === '["- Alpha","Gamma","a nested draft"]'],
  ["fold: each line is its own line box", distinct(folded.lines.map((l) => l.y)) === 6],
  ["fold: the panel is six lines tall", folded.panelH >= 6 * folded.lineH],
  ["fold: the leading spaces PAINT — depth 1 starts right of depth 0, depth 2 right of 1 (pre-wrap holds them)", foldStep[0] > 2 && foldStep[1] > 2],
  ["fold: …by the SAME step per level", eq(foldStep[0], foldStep[1], 0.2)],
  ["fold: siblings at one depth share an indent", eq(foldX[1], foldX[3]) && eq(foldX[0], foldX[4]) && eq(foldX[3], foldX[5])],
  ["fold: the rows below SLIDE up as the block leaves (>8 interpolated frames)", foldSlide.frames > 8 && foldSlide.travel > 40],
  ["fold: …and land before `.rows-animating` drops — the remainder is never snapped", foldSlide.settled !== null && foldSlide.settled <= 1],
  // --- prompt markdown ---
  ["md: a prose prompt with no marker keeps the FLAT one-span DOM", !plainHtml.hasMdLine && plainHtml.html === "<span>plain prose prompt, no markdown at all</span>"],
  ["md: every line of a markdown prompt is its own block", mdStatic.length === 12],
  ["md: # renders 1.5x the body, ## 1.25x", eq(mdStatic[0].fontSize, 24, 0.2) && eq(mdStatic[2].fontSize, 20, 0.2)],
  ["md: …at 600, so ⌘B's 700 is still heavier inside a heading", mdStatic[0].weight === "600"],
  ["md: a heading's line box grows with it — the unitless --row-line-height", eq(mdStatic[0].height, 32.4, 0.5)],
  ["md: a plain line stays one body line", eq(mdStatic[3].height, 21.6, 0.5)],
  // `cls.includes("md-li")` would be true for EVERY line — "md-li" is a prefix of
  // "md-line". Split, or the check passes on nothing.
  ["md: an ordered item hangs its wrap, a heading does not", mdStatic[6].cls.split(" ").includes("md-li") && !mdStatic[5].cls.split(" ").includes("md-li")],
  ["md: the marker is dimmed, not the body", /0\.3/.test(mdStatic[6].markColor ?? "")],
  ["md: a nested bullet indents past a flat one", mdStatic[10].bodyX > mdStatic[9].bodyX + 4],
  ["md: '- 2024. That was the year' is a BULLET, not item 2024", eq(mdStatic[11].bodyX, mdStatic[9].bodyX)],
  ["md: a wrapped list line hangs under its own text", hang.lines.length > 1 && hang.lines.every((l) => eq(l.x, hang.lines[0].x, 0.5))],
  ["md: …which is right of the marker, not at the left edge", hang.lines[0].x > hang.markX + 4 && eq(hang.lines[0].x, hang.bodyX, 0.5)],
  ["md: focusing the row changes NOTHING about its box", eq(parityStatic.w, parityLive.w) && eq(parityStatic.h, parityLive.h)],
  ["md: …nor about the flex box around it", eq(hugStatic.h, hugLive.h)],
  ["md: the live editor builds the same lines as the static render", JSON.stringify(mdLive.map((l) => [l.cls, l.height])) === JSON.stringify(mdStatic.map((l) => [l.cls, l.height]))],
  ["md: typing inside a heading keeps WebKit's own text node — the substitution fast path", typeInHeading.alive],
  ["md: …and the check discriminates: typing at a marker boundary rebuilds", !typeAfterMarker.alive],
  // --- prompt templates ---
  ["templates: the ⋯ button opens the native menu for the pressed node", menuInvoke.cmd === "popup_row_menu" && menuInvoke.args.node === "m4"],
  ["templates: …and does NOT blur-prune the empty prompt out from under it", pruneCalls.length === 0],
  ["templates: a tpl- selection invokes apply_prompt_template with the BARE id", applyInvoke?.cmd === "apply_prompt_template" && applyInvoke.args.node === "m4" && applyInvoke.args.template === "New-Feature-Discuss-Plan"],
  ["templates: the applied template renders as markdown in the panel", applied.lines === 12 && eq(applied.firstFontSize, 24, 0.2)],
  ["templates: …with the caret at the start of it", applied.focused && applied.caretAtStart === true],
  ["md: a text ending in a newline renders its empty last line…", nlStatic.lines === 3 && eq(nlStatic.h, 32.4 + 21.6 + 21.6, 1)],
  ["md: …identically focused and unfocused (the row must not jump on click)", nlLive.lines === 3 && eq(nlStatic.h, nlLive.h)],
  ["md: a completed prompt is still struck through and dimmed", doneRow.decoration === "line-through" && eq(doneRow.opacity, 0.55, 0.01)],
  // …and it reaches the ink: every line box is an in-flow block-level box, which is
  // exactly the condition under which CSS propagates the wrapper's decoration into it
  // (an atomic inline or a floated box would swallow it). Confirmed visually in
  // md-prompt.png, where a completed prompt is struck through across both of its lines.
  ["md: …through every line box, all of which are in-flow blocks", doneRow.inFlowBlocks && doneRow.lines === 2],
  // --- markdown editing parity, against the same text in a flat row ---
  ...parity.map((p) => [
    `md/flat: ${p.name} — ${JSON.stringify(p.md)}`,
    p.same,
  ]),
  // --- Tab nests a prompt's bullet ---
  ["tab: Tab on a prompt's list line indents the TEXT, not the node", tabOnList.cmd === "set_text" && tabOnList.text === "## a\n    - b\n\nc"],
  ["tab: …one level per press", tabTwice.text === "## a\n        - b\n\nc"],
  ["tab: ⇧Tab takes it back", untabOnList.text === "## a\n- b\n\nc"],
  ["tab: ⇧Tab at the left margin is a no-op, NOT an outdent of the node", untabAtMargin.cmd !== "outdent_node"],
  ["tab: on a heading line it still indents the NODE", tabOnHeading.cmd === "indent_node"],
  // --- Enter carries a bullet ---
  ["enter: Enter on a bulleted line opens the next one already bulleted", enterOnBullet.text === "## a\n- b\n- \n\nc"],
  ["enter: …and typing lands after the marker", enterThenType.text === "## a\n- b\n- z\n\nc"],
  ["enter: Enter on the now-EMPTY bullet ends the list instead of minting another", enterOnEmptyBullet.text === "## a\n- b\n\n\nc"],
  ["enter: the new bullet keeps the indent it came from", enterKeepsIndent.text === "## a\n    - b\n    - z\n\nc"],
  ["enter: a heading line still just breaks", enterOnHeading.text === "## \na\n- b\n\nc"],
  ["enter: mid-item it splits, both halves bulleted", enterMidItem.text === "## a\n- \n- b\n\nc"],
  // --- the template editor ---
  ["tpl: a Templates icon button sits in the TopBar's right group, before Settings", tplButtonInfo.svg && tplButtonInfo.order.indexOf("Templates") >= 0 && tplButtonInfo.order.indexOf("Templates") < tplButtonInfo.order.indexOf("Settings")],
  ["tpl: pressing it pops the native menu under the button's leading edge", tplPopup?.args && eq(tplPopup.args.x, tplButtonRect.left) && eq(tplPopup.args.y, tplButtonRect.bottom)],
  ["tpl: choosing a template opens the editor on it", tplOpened.title === "Edit Template" && tplOpened.name === "New Feature: Discuss & Plan" && tplOpenedText === MD_TEXT],
  ["tpl: …focused, caret at the start", tplOpened.focused && tplOpened.caretAtStart === true],
  ["tpl: the body renders line for line as the SAME text does in a prompt", tplSig.length === 12 && JSON.stringify(tplSig) === JSON.stringify(promptSig)],
  ["tpl: …at the prompt's metrics (# line 32.4px, plain 21.6px)", eq(tplMetrics.h1, 32.4, 0.5) && eq(tplMetrics.plain, 21.6, 0.5)],
  ["tpl: Enter on a bullet line carries the bullet, as in a prompt", tplAfterEnter === MD_TEXT + "\n- "],
  ["tpl: …and typing lands after it", tplAfterType === MD_TEXT + "\n- new item"],
  ["tpl: ⌘Z undoes the typing burst as ONE step", tplUndo1 === MD_TEXT + "\n- "],
  ["tpl: …then the bullet, as its own step", tplUndo2 === MD_TEXT],
  ["tpl: ⇧⌘Z redoes", tplRedo === MD_TEXT + "\n- "],
  ["tpl: ⌘Z in the sheet never reaches the OUTLINE's undo", undoAfter === undoBefore],
  ["tpl: Escape on unsaved changes asks first, and No keeps the sheet", tplDirtyEscape.asked && tplDirtyEscape.stillOpen],
  ["tpl: Save sends the fields under the id it was opened with, and the updatedAt it opened on as `base`", tplSave?.args.id === "New-Feature-Discuss-Plan" && tplSave.args.name === "New Feature: Discuss & Plan" && tplSave.args.body === MD_TEXT + "\n- " && typeof tplClockAtOpen === "number" && tplSave.args.base === tplClockAtOpen],
  ["tpl: …and closes", tplClosedAfterSave],
  ["tpl: New Template opens empty, name focused, no Delete", tplNew.title === "New Template" && tplNew.nameFocused && tplNew.placeholder && !tplNew.deleteShown],
  ["tpl: Create is dead until BOTH name and body have text", tplNew.createDisabled && tplNameOnly && !tplNewBody.createDisabled],
  ["tpl: typed markdown renders as it is typed (heading, then a bullet)", JSON.stringify(tplNewBody.lines) === '["md-line","md-line md-li"]' && eq(tplNewBody.h1Size, 24, 0.2) && !tplNewBody.placeholder],
  ["tpl: ⌘S creates it with NO id (the backend mints one) and no base", tplCreate?.args.id === null && tplCreate.args.base === null && tplCreate.args.name === "Launch Checklist" && tplCreate.args.body === "# Launch\n- ship it" && tplClosedAfterCreate],
  ["tpl: a clean sheet closes on Escape without asking", !tplCleanEscape.asked && tplCleanEscape.closed],
  ["tpl: Delete asks, and Cancel deletes NOTHING and keeps the sheet", tplDeleteCancelled.asked && tplDeleteCancelled.deletes === 0 && tplDeleteCancelled.open],
  ["tpl: Delete asks, then deletes by id and closes", tplDelete?.args.id === "New-Feature-Discuss-Plan" && tplClosedAfterDelete],
  ["tpl: Save with nothing changed sends nothing and just closes", tplNoop.sent === 0 && tplNoop.closed],
  ["tpl: …and so does ⌘S on an unedited sheet", tplNoopKey.sent === 0 && tplNoopKey.closed],
  ["tpl: …and so does ⌘Enter on an unedited sheet", tplNoopEnter.sent === 0 && tplNoopEnter.closed],
  ["tpl: a save over a row edited elsewhere carries its base and gets a calm notice, not an error", typeof tplConflictOpenClock === "number" && tplConflictCall?.args.base === tplConflictOpenClock && tplConflict.notice === "Changed elsewhere since you opened it — reopen to see it" && tplConflict.role === "status" && !tplConflict.error],
  ["tpl: …and the sheet stays open with the edit in it", tplConflict.open && tplConflictText === MD_TEXT + " (mine)" && tplClosedAfterConflict],
  ["tpl: the conflict notice is padded equally on all four sides", tplConflict.paddingEqual],
  ["tpl: no browser-native dialog is ever raised (window.confirm is async in the app)", tplDialogs.length === 0],
  ["tpl: every padded box in the sheet is padded equally on all four sides", tplPadding.every((x) => x.equal)],
  ...stageChecks,
  ...dockChecks,
  ...shellChecks,
  ...syncChecks,
  ...conflictChecks,
  ...pairChecksMobile,
  ...popChecks,
  ...gestureChecks,
  ...twoChecks,
  ...confirmChecks,
  ...kbChecks,
  ...styleChecks,
  ...editTruthChecks,
  ...touchChecks,
  ...kbdChecks,
  ...gate4Checks,
  ["no page errors", errors.length === 0],
];
console.log("\nrest    :", JSON.stringify(rest));
console.log("hover   :", JSON.stringify(hovered));
console.log("sweep   :", sweep.join(" "));
console.log("prompt  :", JSON.stringify(prompt));
console.log("bullet  :", JSON.stringify(bullet));
console.log("ink     :", JSON.stringify(inkOffsets), "(px from the row centre; + was +1.33 before the padding fix)");
console.log("arrows  :", JSON.stringify(arrows));
console.log("sweep   :", JSON.stringify({ sweepSiblings, sweepClamp, sweepUp, sweepFromEditor, sweepFromBackground, glyphDrag }));
console.log("end sel :", JSON.stringify({ selBeforeButton, afterButtonPress, memberGlyphDrag, afterArrowDown, afterArrowUp, boldCall, foldCall, convertCall, afterDelete }));
console.log("complete:", JSON.stringify({ restDoneParent, restDoneLeaf, restOpenParent, afterFull, afterPart, afterUncheck }));
console.log("  ratio :", "parent", inkRatio(restDoneParent), "leaf", inkRatio(restDoneLeaf), "(tick ink / circle diameter)");
console.log("  pie   :", fullPie.map((f) => `${f.t}:${f.w}`).join(" "));
console.log("  tick  :", fullPie.map((f) => `${f.t}:${f.c}`).join(" "));
console.log("parents :", JSON.stringify({ bulletDone, bulletHalf, checkboxDone }));
console.log("focus   :", JSON.stringify(focusRest));
console.log("  live  :", JSON.stringify({ afterReveal, afterComplete, afterUncomplete, afterRename, afterInsert, afterRemove, afterParentDone, afterKindFlip }));
console.log("  dock  :", JSON.stringify(sidebarTask));
console.log("tpl     :", JSON.stringify({ tplButtonInfo, tplPopup, tplOpened, tplMetrics, tplNew, tplNewBody, tplDirtyEscape, tplCleanEscape, tplPadding, tplNoop, tplNoopKey, tplNoopEnter, tplClockAtOpen, tplConflictOpenClock, tplConflict }));
console.log("fold    :", JSON.stringify({ foldSel, foldInvoke, nestedDraftInvoke, soloSel, soloInvoke }));
console.log("  rows  :", JSON.stringify(foldSurvivors));
console.log("  lines :", JSON.stringify(folded.lines));
console.log("  indent:", foldStep.map((s) => s.toFixed(2)).join(" / "), "px per level");
console.log("  slide :", JSON.stringify(foldSlide));
console.log("  trace :", foldTrace.filter((f) => f.on).map((f) => `${f.t}:${f.y}`).join(" "), "| then", foldFinalY);
console.log("stages  :", JSON.stringify(stRest.map((b) => ({ track: b.track, thumb: b.thumb, cells: b.cells.map((c) => `${c.text}@${c.x},${c.y}`) }))));
console.log("  slide :", slideOwn.frames.map((f) => `${f.ms}:${f.x}`).join(" "));
console.log("  grid  :", slideGrid.frames.map((f) => `${f.ms}:${f.x},${f.y}`).join(" "));
console.log("  hover :", JSON.stringify({ hoverIn, hoverOut }), "| calls", JSON.stringify(stClick.calls));
console.log("  docks :", JSON.stringify({ sidebar: stSidebar[0].track, wide: stWide[0].track, narrow: stNarrow[0].track }));
console.log("  lead  :", JSON.stringify({ leadTop, leadSidebar }), "(px from the title's centre)");
console.log("dock    :", JSON.stringify({ dockRest, dockOpen, dockClosed, dockKey, dockPersisted }));
console.log("shell   :", JSON.stringify({ shellStamps, shellAt699, shellAt700, shellBack, shellPhone, shellDesktop, shellPointer }));
console.log("topbar  :", JSON.stringify({ tbPlain, tbWc, tbWcMidBurst, tbWcAfter, tbAfterBar, tbAfterStrip, tbDeskLook, tbDeskSheet: tbDeskSheet.stripDrag }));
console.log("dock2   :", JSON.stringify({ plWide, plNarrow, plNoAnimSeen, plNoAnimAfter, plBack, plStored, plSw, plPh, plCap760, plCap700, plCap1600, plD, plDeskStored }));
console.log("settings:", JSON.stringify({ stMobile, stAt600, stAt375, stD }));
console.log("strip   :", JSON.stringify({ vhTall, vhShort, vhSideTall, vhSideShort, vhD, vhDS }));
console.log("cmd-n   :", JSON.stringify({ nBefore, nInRow, nNothing }));
console.log("menu z  :", JSON.stringify({ zmFree, zmAsk, zmSheet, zmAfter }));
console.log("ask fit :", JSON.stringify({ fitCases, fitKeyboard, fitShort, fitVvMenu }));
console.log("pf-vh   :", JSON.stringify({ pvLoad, pvResized, pvIos, pvLate, pvD }));
console.log("gear    :", JSON.stringify({ gearMobile, gearMobileBig, gearDesk }));
console.log("sizes   :", JSON.stringify({ swSummary, desktop: { sidebar: swD.sidebar, shell: swD.shell.w, outline: swD.outline.left, bar: [swD.bar.padLeft, swD.bar.padRight] } }));
console.log("menu    :", JSON.stringify({ mBullet, mBulletSpec, mToggled, mPrompt: mPrompt.rows, mLine: mLine.rows, mTpl, mTplRect, mTplCalls, mTplOpened, mRest, mHover, mLeft, mReduced, mReducedHover, mPhantom, mAfterPhantom, mCopied, mClosing, mAfterEsc, mAfterKey, mOutside, mScrolled, mResized, mCtx, mCtxAt, mCtxEditor, mSelBefore, mSelAtOpen, mSelEsc, mApplied, mAsk, mAskCancel, mAskDone, mScaled, mScaledTpl, mPopOpen, mPopAfterPhantom, mNative, mPendPress, mPendKey, mPendScroll, mPendTwice, mLoading, mFilled, mPendShown, mChord, mDeleted, mDesktop }));
console.log("undo    :", JSON.stringify(zKeys));
console.log("ask     :", JSON.stringify({ askCaretBefore, askDeleteLook, askKeys, askAfterEscape, askAfterCancel, askAfterScrim, askAfterConfirm, askAfterClip, askDblDelete, askDblCancel, askDraftPaste, askHoldCancelHover, askDiscardLook, askDiscardEscape, askDiscardAgain, askDiscarded, askHoldLook, askHoldClick, askHoldDragged, askHoldMid, askHoldDone, askPluginCalls, askDesktop }));
console.log("sync    :", JSON.stringify({ syncLaunchCalls, syncUnconf, syncUnsaved, syncResaved, syncJoinAsk, syncAfterCancel, syncJoinCall, syncSeeded, syncStaleLeave, syncLeaveAskJoined, syncLeaveAfterPhase, syncLeaveAskSeeded, syncLeaveCall, syncAttention, syncJoining, syncSeedRefused, syncMobile, syncPads, syncInsets }));
console.log("pair    :", JSON.stringify({ gapBefore, gapAfter, mobileNoIdFootnote, syncNoIdFootnote, pairTouch, pairMarginTap, cardInsets, mobileHoldOne, mobileHoldTwo, syncMobile, copyWhileSeeding, copyDone, copyRefused, strayCode, strayNotice, strayWrapped, strayOrdinary, mobileTook, firstRun, pasted, typedInDom, typedAfter, busyView, refused, ask, pairPads, joiningView, joinedView, mobileSettings, flashed, joinedView, joinedOpened, foldAtLoad }));
console.log("popover :", JSON.stringify({ popBeforeResize, popGoneResize, popTouch, popIndicatorOk, popOpen, popStates, syncNowCalls, popHold, holdAfterOne, holdAfterTwo, popRowRest, popRowHover, popWithConflicts, popReview, popClosingClick, popClosingEsc, popReduced, popPads, upIndicator, upPop, indicatorEarly }));
console.log("conflict:", JSON.stringify({ kIndicator, kOpen, kPads, kInsets, kRest, kHover, kAfter, kCopy, kCopyTpl, kDismiss, kSameCount, kAsk, kAskPads, kAll, kGone, kBoth }));
console.log("gesture :", JSON.stringify(gesture.log));
console.log("confirm :", JSON.stringify({ cqClear, cqImport, cqDelete, cqNative }));
console.log("two win :", JSON.stringify({ twoBefore, twoAfterDisc, twoAfterBack, twoStoredStages, twoAfterStale, twoWidths, twoAfterClose, migShut, migStored }));
console.log("kb self:", JSON.stringify(kbSelf));
console.log("traits  :", JSON.stringify({ mobile: traitsMobile, desktop: traitsDesktop }));
console.log("style   :", JSON.stringify(styleRuns));
console.log("fixtures:", JSON.stringify(fixtureRuns.filter((r) => !r.ok)), `${fixtureRuns.filter((r) => r.ok).length}/${fixtureRuns.length} ok`);
console.log("truth   :", JSON.stringify({ held: truthHeld, broken: truthBroken.slice(0, 3), uncompared: truthUncompared }));
console.log("touch   :", JSON.stringify(touch.log));
console.log("kbd     :", JSON.stringify(kbd.log));
console.log("gate 4  :", JSON.stringify(gate4.log));
if (errors.length) console.log("errors  :", errors.slice(0, 5));
console.log();
let failed = 0;
for (const [name, ok] of checks) {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}`);
}
await b.close();
process.exit(failed ? 1 : 0);
