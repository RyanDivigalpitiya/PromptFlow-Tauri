import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import { confirmAction } from "../lib/confirm";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { causeLabel, copyText, preview } from "../lib/conflicts";
import { count, plural } from "../lib/counts";
import { exportNotice, importNotice, type ExportOut, type ImportOut } from "../lib/dataNotices";
import { OutlineLayout, Theme } from "../lib/layout";
import { useFieldFollow } from "../lib/fieldFollow";
import { liveLine } from "../lib/liveLine";
import { caps, platform } from "../lib/platform";
import { holdText } from "../lib/syncPopover";
import { PairField } from "./PairField";
import { SendDeletions } from "./SendDeletions";
import { Toggle } from "./toggles/Toggle";
import { setHideCompleted } from "../state/controller";
import { mirror } from "../state/mirror";
import { useSettings } from "../state/settings";
import { agoLabel, useSync, type Conflict, type JoinPreview, type SyncPhase } from "../state/sync";
import { useWindowState } from "../state/windowState";

function todayStamp(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** What the panel says the device IS, per phase — the mode as a label. */
const PHASE_LABEL: Record<SyncPhase, string> = {
  unconfigured: "Not syncing",
  seedPending: "Seeding the hub from this Mac — waiting for the first sync",
  seeded: "Seeded from this Mac",
  joinPending: "Joining — waiting for the hub's outline",
  joined: "Joined to the hub",
  needsAttention: "Stopped",
};

/** The conflicts list (D8): text a sync merge replaced, kept on this device, newest first,
 * each with Copy and Dismiss. Shown in ANY phase whenever it holds something — the list
 * outlives a Leave and a Join. Re-read on opening and on every `conflictsRev` (a capture,
 * or a dismiss in any window), since a dismiss plus a capture leaves the count as it was.
 *
 * Copy writes the WHOLE kept text synchronously inside the click — the entry already holds
 * it — because WebKit on iOS allows a clipboard write only while the click's user
 * activation lasts. Dismiss all asks in-app first (never `window.confirm`, which an iPad's
 * webview may not show): the kept text is the last copy there is — and it dismisses only
 * what the list shows (`upTo`, the newest id rendered), never an entry kept since. */
function ConflictsList() {
  const count = useSync((s) => s.status.conflicts);
  const rev = useSync((s) => s.status.conflictsRev);
  const { loadConflicts, dismissConflict, dismissAllConflicts } = useSync.getState();
  const focus = useSettings((s) => s.settingsFocus);
  const [list, setList] = useState<Conflict[]>([]);
  const [copied, setCopied] = useState<number | null>(null);
  const [askAll, setAskAll] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let live = true;
    loadConflicts()
      .then((l) => live && setList(l))
      .catch(() => {});
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rev]);

  const shown = count > 0 && list.length > 0;
  // Opened from the sync indicator: bring the list into view, once.
  useEffect(() => {
    if (shown && focus === "sync-conflicts") {
      ref.current?.scrollIntoView({ block: "nearest" });
      useSettings.getState().clearSettingsFocus();
    }
  }, [shown, focus]);

  if (!shown) return null;

  const copy = (c: Conflict) => {
    void navigator.clipboard?.writeText(copyText(c)).catch(() => {});
    setCopied(c.id);
    setTimeout(() => setCopied((id) => (id === c.id ? null : id)), 1500);
  };

  return (
    <div className="sync-conflicts-block" ref={ref}>
      <div className="sync-conflicts-head">
        <span>Kept from sync conflicts · {list.length}</span>
        <button className="mini-btn" onClick={() => setAskAll(true)}>
          Dismiss all
        </button>
      </div>
      {askAll && (
        <div className="sync-ask" role="alertdialog">
          <div className="sync-ask-text">
            Dismiss all {list.length}? The kept text is gone for good.
          </div>
          <div className="settings-actions">
            <button className="mini-btn" onClick={() => setAskAll(false)}>
              Cancel
            </button>
            <button
              className="mini-btn mini-btn-danger"
              onClick={() => {
                setAskAll(false);
                // Only what this list SHOWS: an entry a pull kept since it was read has a
                // newer id and stays, to be shown on the next re-read.
                void dismissAllConflicts(Math.max(...list.map((c) => c.id))).catch(() => {});
              }}
            >
              Dismiss all
            </button>
          </div>
        </div>
      )}
      <ul className="sync-conflicts">
        {list.map((c) => (
          <li key={c.id} className="sync-conflict" data-cause={c.cause}>
            <div className="sync-conflict-meta">
              {causeLabel(c)} · {agoLabel(c.capturedAt)}
            </div>
            <div className="sync-conflict-lost">{preview(c.lostText)}</div>
            {c.lostNote.length > 0 && (
              <div className="sync-conflict-note">{preview(c.lostNote)}</div>
            )}
            {c.cause !== "deleted" && c.wonText != null && (
              <div className="sync-conflict-won">Now: {preview(c.wonText, 120)}</div>
            )}
            <div className="sync-conflict-actions">
              <button className="mini-btn" onClick={() => copy(c)}>
                {copied === c.id ? "Copied" : "Copy"}
              </button>
              <button className="mini-btn" onClick={() => void dismissConflict(c.id).catch(() => {})}>
                Dismiss
              </button>
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Sync configuration and state.
 *
 * The two SECRETS are write-only from here: the backend reports only whether each one is
 * present in the keychain, and an empty field on save means "leave it alone" — so
 * opening the panel and pressing Save never wipes a working credential.
 *
 * What it OFFERS follows the store's phase (`config.phase`), never a guess of its own:
 * unconfigured → Seed (the Mac only) or Join; configured → the mode, the on/off switch,
 * Leave sync; stopped (NeedsAttention) → the reason and Leave sync. Every change sends
 * the phase the panel shows. A change made elsewhere arrives as `sync://config`: the
 * panel re-reads, closes any open confirmation (so a stale one can never be acted on)
 * and drops unsaved server fields; one that has not arrived yet is refused by the store
 * with "changed in another window". Seed and Join act on the SAVED server, so they are
 * offered only while the fields show it.
 *
 * The error line is deliberately verbose. Everything this feature can do wrong looks
 * identical from the outline ("my iPad doesn't have it"), so the one place that knows the
 * difference between a wrong token, a sleeping office and a paused mass delete has to
 * say which. */
function SyncSection() {
  const {
    status,
    config,
    configEpoch,
    loadConfig,
    save,
    configure,
    joinPreview,
    syncNow,
    copyPairingCode,
    setLive,
  } = useSync();
  const [url, setUrl] = useState<string | null>(null);
  const [clientId, setClientId] = useState<string | null>(null);
  const [bearer, setBearer] = useState("");
  const [secret, setSecret] = useState("");
  const [saved, setSaved] = useState(false);
  /** The Join confirmation, once the hub's numbers are in (null = not asking). */
  const [joinAsk, setJoinAsk] = useState<(JoinPreview & { dir: string }) | null>(null);
  const [leaveAsk, setLeaveAsk] = useState(false);
  const [busy, setBusy] = useState(false);
  /** The last Seed / Join / Leave refusal, verbatim from the store or the hub. */
  const [actionError, setActionError] = useState<string | null>(null);
  /** Where the last Join's backup went. */
  const [backup, setBackup] = useState<string | null>(null);
  /** The Mac: what the last "Copy pairing code" said (never the code). */
  const [copied, setCopied] = useState<string | null>(null);
  /** Mobile: the "Paste a fresh pairing code" disclosure, and what the last paste did. */
  const [repair, setRepair] = useState(false);
  const [refreshed, setRefreshed] = useState(false);
  /** Live updates' own `sync_set_live` is in flight: the switch holds still until it answers,
   * so a second click cannot race the first. */
  const [liveBusy, setLiveBusy] = useState(false);

  // On opening, and after any configuration change anywhere: re-read, and drop the
  // unsaved server fields held for the old configuration (or every later save would send
  // a stale value).
  useEffect(() => {
    void loadConfig();
    setUrl(null);
    setClientId(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [configEpoch]);
  // A confirmation belongs to the phase it was asked in: whatever moves the phase — a
  // `sync://config` re-read, the refusal of a stale action — closes it.
  const phase = config?.phase;
  useEffect(() => {
    setJoinAsk(null);
    setLeaveAsk(false);
  }, [phase]);

  if (!config) return <div className="settings-footnote">Loading…</div>;

  const configured = config.phase !== "unconfigured";
  // The inputs are uncontrolled until first touched, so a status event arriving
  // mid-typing cannot yank the field out from under the cursor.
  const urlValue = url ?? config.url;
  const idValue = clientId ?? config.accessClientId;
  // Seed and Join weigh the SAVED server; while the fields say something else they would
  // act on a server the user is not looking at.
  const serverUnsaved =
    urlValue.trim() !== config.url.trim() || idValue.trim() !== config.accessClientId.trim();

  const commit = async (enabled: boolean) => {
    setActionError(null);
    try {
      await save({
        url: urlValue,
        accessClientId: idValue,
        bearer,
        accessClientSecret: secret,
        enabled,
      });
    } catch (e) {
      setActionError(String(e));
      return;
    }
    setBearer("");
    setSecret("");
    setUrl(null);
    setClientId(null);
    setSaved(true);
    setTimeout(() => setSaved(false), 2000);
  };

  /** Run a Seed / Join / Leave, showing a refusal rather than throwing it away. */
  const act = async (action: "seed" | "join" | "leave") => {
    setBusy(true);
    setActionError(null);
    try {
      const out = await configure(action);
      setBackup(out.backup);
      return out;
    } catch (e) {
      setActionError(String(e));
      return null;
    } finally {
      setBusy(false);
      setJoinAsk(null);
      setLeaveAsk(false);
    }
  };

  const askJoin = async () => {
    setBusy(true);
    setActionError(null);
    try {
      const [preview, dir] = await Promise.all([
        joinPreview(),
        invoke<string>("archive_dir_path"),
      ]);
      setJoinAsk({ ...preview, dir });
    } catch (e) {
      setActionError(String(e));
    } finally {
      setBusy(false);
    }
  };

  /** Live updates on or off (Phase 14): the switch shows what the store answers, never a guess. */
  const flipLive = async (on: boolean) => {
    setLiveBusy(true);
    setActionError(null);
    try {
      await setLive(on);
    } catch (e) {
      setActionError(String(e));
    } finally {
      setLiveBusy(false);
    }
  };

  /** The Mac hands a pairing code to the pasteboard, from Rust; the window learns only that
   * it went, and when it will be cleared. */
  const copyCode = async () => {
    setActionError(null);
    setCopied(null);
    try {
      const out = await copyPairingCode();
      const mins = Math.round(out.clearsInSecs / 60);
      setCopied(
        `Pairing code copied — paste it on your iPad or iPhone. It holds this hub's credentials, so this Mac's clipboard is cleared of it in ${mins} minute${mins === 1 ? "" : "s"}.`,
      );
    } catch (e) {
      setActionError(String(e));
    }
  };

  // Mobile (Phase 8.2): no credential fields at all. The server and its secrets arrive in a
  // pairing code; the panel shows the saved server read-only.
  const mobile = config.canPair;
  const liveText = liveLine(config, status, platform);

  return (
    <>
      {mobile ? (
        configured && (
          <div className="sync-server">
            Server <span className="sync-path">{config.url}</span>
          </div>
        )
      ) : (
        <>
      <label className="settings-row settings-row-stack">
        <span>Server URL</span>
        <input
          type="text"
          placeholder="https://pf-sync.example.com"
          value={urlValue}
          disabled={configured}
          title={configured ? "Leave sync to point this device at a different server" : undefined}
          onChange={(e) => setUrl(e.target.value)}
        />
      </label>
      <label className="settings-row settings-row-stack">
        <span>Access client ID</span>
        <input
          type="text"
          placeholder="leave empty for a local server"
          value={idValue}
          onChange={(e) => setClientId(e.target.value)}
        />
      </label>
      <label className="settings-row settings-row-stack">
        <span>Bearer token {config.hasBearer && <em>· set</em>}</span>
        <input
          type="password"
          data-private=""
          placeholder={config.hasBearer ? "unchanged" : "required"}
          value={bearer}
          onChange={(e) => setBearer(e.target.value)}
        />
      </label>
      <label className="settings-row settings-row-stack">
        <span>Access client secret {config.hasAccessSecret && <em>· set</em>}</span>
        <input
          type="password"
          data-private=""
          placeholder={config.hasAccessSecret ? "unchanged" : "leave empty for a local server"}
          value={secret}
          onChange={(e) => setSecret(e.target.value)}
        />
      </label>
      <div className="settings-actions">
        <button className="mini-btn" onClick={() => void commit(config.enabled)}>
          {saved ? "Saved" : "Save Sync Settings"}
        </button>
        {configured && config.phase !== "needsAttention" && (
          <button className="mini-btn" disabled={!config.enabled} onClick={syncNow}>
            Sync Now
          </button>
        )}
      </div>
        </>
      )}

      {mobile && configured && config.phase !== "needsAttention" && (
        <div className="settings-actions">
          <button className="mini-btn" disabled={!config.enabled} onClick={syncNow}>
            Sync Now
          </button>
        </div>
      )}

      {mobile && config.phase === "unconfigured" && (
        <div className="sync-start">
          <div className="sync-start-lede">
            This device is not syncing. On the Mac, open Settings ▸ Sync and choose Copy
            pairing code, then paste it here:
          </div>
          <PairField expected="unconfigured" />
        </div>
      )}

      {!mobile && config.phase === "unconfigured" && (
        <div className="sync-start">
          <div className="sync-start-lede">
            This device is not syncing. Save the server above, then choose how it starts:
          </div>
          <div className="settings-actions">
            {config.canSeed && (
              <button
                className="mini-btn sync-seed"
                disabled={busy || serverUnsaved}
                onClick={() => void act("seed")}
              >
                Seed the hub from this Mac
              </button>
            )}
            <button
              className="mini-btn sync-join"
              disabled={busy || serverUnsaved}
              onClick={() => void askJoin()}
            >
              Join — replace this device's outline with the hub's
            </button>
          </div>
          {serverUnsaved && (
            <div className="sync-start-lede sync-save-first">
              Save the server above first — Seed and Join use the saved one.
            </div>
          )}
          <div className="settings-footnote">
            {config.canSeed &&
              "Seed makes this Mac's outline the hub's — the hub must be empty. "}
            Join makes this device a copy of the hub's outline.
          </div>
        </div>
      )}

      {joinAsk && (
        <div className="sync-ask sync-ask-danger" role="alertdialog">
          <div className="sync-ask-text">
            Replace this device's {plural(joinAsk.localNodes, "node")} with the hub's{" "}
            {plural(joinAsk.hubNodes, "node")}? This also replaces this device's{" "}
            {plural(joinAsk.localTemplates, "prompt template")} with the hub's{" "}
            {count(joinAsk.hubTemplates)}. A backup of everything here is written first, to{" "}
            <span className="sync-path">{joinAsk.dir}/pre-join-….json</span>.
          </div>
          <div className="settings-actions">
            <button className="mini-btn" onClick={() => setJoinAsk(null)}>
              Cancel
            </button>
            <button
              className="mini-btn mini-btn-danger"
              disabled={busy}
              onClick={() => void act("join")}
            >
              Replace and join
            </button>
          </div>
        </div>
      )}

      {configured && (
        <div className="sync-mode">
          <div className="sync-mode-label">{PHASE_LABEL[config.phase]}</div>
          {config.phase === "needsAttention" ? (
            <div className="sync-attention" role="alert">
              {config.attention ??
                "The server is not the hub this device synced with. Leave sync, then seed or join again."}
            </div>
          ) : (
            <label className="settings-row">
              <span>Sync with the hub</span>
              <input
                type="checkbox"
                checked={config.enabled}
                onChange={(e) => void commit(e.target.checked)}
              />
            </label>
          )}
          {/* Live updates (Phase 14, D14.13): this device's switch, following the SPARC Design
              System's Toggle (On colour Blue), and one dim line of what it is doing — never
              trouble (D14.14). Seeded or joined only. The row is a <label>, as every row of the
              panel is, so a click or a tap anywhere on it flips the switch exactly once. */}
          {(config.phase === "seeded" || config.phase === "joined") && (
            <>
              <label className="settings-row sync-live">
                <span id="sync-live-label">Live updates</span>
                <Toggle
                  checked={config.live}
                  onChange={(on) => void flipLive(on)}
                  ariaLabel="Live updates"
                  onColour="blue"
                  disabled={!config.enabled || liveBusy}
                />
              </label>
              {liveText && <div className="sync-live-state">{liveText}</div>}
            </>
          )}
          {config.canCopyPairing && (config.phase === "seeded" || config.phase === "joined") && (
            <div className="settings-actions">
              <button className="mini-btn sync-copy-pairing" onClick={() => void copyCode()}>
                Copy pairing code
              </button>
            </div>
          )}
          {leaveAsk ? (
            <div className="sync-ask" role="alertdialog">
              <div className="sync-ask-text">
                {config.mode === "seed"
                  ? "Stop syncing this Mac? Its outline stays exactly as it is. To sync again, either reset the hub and seed it again from this Mac, or join — which replaces this Mac's outline with the hub's (after a backup)."
                  : "Stop syncing this device? Its outline stays exactly as it is. To sync again it joins afresh, which replaces its outline with the hub's (after a backup)."}
              </div>
              <div className="settings-actions">
                <button className="mini-btn" onClick={() => setLeaveAsk(false)}>
                  Cancel
                </button>
                <button
                  className="mini-btn"
                  disabled={busy}
                  onClick={() => void act("leave")}
                >
                  Leave sync
                </button>
              </div>
            </div>
          ) : (
            <div className="settings-actions">
              <button className="mini-btn sync-leave" onClick={() => setLeaveAsk(true)}>
                Leave sync
              </button>
            </div>
          )}
        </div>
      )}

      {actionError && (
        <div className="sync-action-error" role="alert">
          {actionError}
        </div>
      )}
      {copied && <div className="settings-notice sync-copied">{copied}</div>}
      {backup && (
        <div className="settings-notice sync-backup">
          {mobile
            ? `This device's outline and templates were backed up to ${backup.split("/").pop()} in this app's own storage — getting them back from there needs a Mac.`
            : `This device's outline and templates were backed up to ${backup.split("/").pop()} (Settings ▸ Reveal Archive in Finder).`}
        </div>
      )}

      {configured && config.phase !== "needsAttention" && (
        <div className={`sync-state${status.error ? " sync-state-error" : ""}`}>
          {!config.enabled ? (
            "Sync is off. This device keeps working exactly as before."
          ) : (
            <>
              <div>
                {status.syncing
                  ? "Syncing…"
                  : `Last synced ${agoLabel(status.lastSyncedAt)}`}
                {status.pending > 0 && ` · ${count(status.pending)} waiting to send`}
              </div>
              {status.error && <div className="sync-error">{status.error}</div>}
              {status.notice && <div className="sync-notice">{status.notice}</div>}
            </>
          )}
        </div>
      )}

      {status.blockedDeletes != null && status.blockedDeletes > 0 && (
        <div className="sync-confirm">
          <div>{holdText(status.holdKills, status.holdThreshold, status.blockedDeletes, mobile)}</div>
          {/* Two taps on a touch screen, as in the popover; one click on the Mac. */}
          <SendDeletions twoTaps={mobile} className="mini-btn touch-hit" />
        </div>
      )}
      {mobile && configured && (
        <div className="sync-repair">
          {repair ? (
            <PairField
              expected={config.phase}
              onDone={(o) => {
                setRepair(false);
                setRefreshed(o === "refreshed");
              }}
            />
          ) : (
            <button className="mini-btn" onClick={() => setRepair(true)}>
              Paste a fresh pairing code
            </button>
          )}
          {refreshed && (
            <div className="settings-notice">
              Pairing refreshed — this device keeps its outline and everything waiting to send.
            </div>
          )}
        </div>
      )}
      <ConflictsList />
      <div className="settings-footnote">
        {/* A device gets its id when it seeds, joins or pairs (opening Settings mints none).
            Until then the iPad is "not yet paired"; the Mac never pairs — it seeds or joins. */}
        this device:{" "}
        {config.deviceId ? config.deviceId.slice(0, 8) : mobile ? "not yet paired" : "not syncing yet"}
      </div>
    </>
  );
}

/** Settings — appearance (highlight color, indent guides, background tint), Data
 * (export/import, Clear Completed, archive) and Sync. A modal sheet, per window. */
export function SettingsPanel() {
  const s = useSettings();
  const [notice, setNotice] = useState<string | null>(null);
  const fontSize = useWindowState((st) => st.fontSize);
  // The panel rides ⌘+/⌘− (all internals are em); clamped so it neither
  // shrinks unreadably nor outgrows the window.
  const ss = Math.min(Math.max(OutlineLayout.scale(fontSize), 0.9), 2.2);
  // Mobile (Phase 13, D13.19): a focused field — the Sync section's pairing field — brought back into
  // the panel's scroll once the soft keyboard shortens the page.
  const panelRef = useRef<HTMLDivElement>(null);
  useFieldFollow(panelRef);

  useEffect(() => {
    if (s.settingsOpen) {
      void s.loadBackend();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [s.settingsOpen]);

  if (!s.settingsOpen) return null;

  const doExport = async () => {
    const path = await saveDialog({
      defaultPath: `PromptFlow Outline ${todayStamp()}.json`,
      filters: [{ name: "PromptFlow Outline", extensions: ["json"] }],
    });
    if (!path) return;
    const collapsed = [...useWindowState.getState().collapsed];
    // The focus pane's order rides the nodes, so the store writes it (as focusRank), and
    // every prompt template rides beside them.
    const out = await invoke<ExportOut>("export_to_file", { path, collapsed });
    setNotice(exportNotice(out));
  };

  const doImport = async () => {
    const path = await openDialog({
      multiple: false,
      filters: [{ name: "PromptFlow Outline", extensions: ["json"] }],
    });
    if (typeof path !== "string") return;
    const ok = await confirmAction(
      "Importing replaces the ENTIRE outline in every window. This cannot be undone. " +
        "Prompt templates in the file are added or updated; none are deleted. Continue?",
    );
    if (!ok) return;
    let out: ImportOut;
    try {
      out = await invoke<ImportOut>("import_from_file", { path });
    } catch (e) {
      // e.g. "joining — waiting for the hub": the store refuses an import while a Join's
      // first pull is still to come.
      setNotice(String(e));
      return;
    }
    const ws = useWindowState.getState();
    ws.restoreDrill(null);
    ws.clearFocus();
    // The file's collapse flags seed THIS window's collapse state.
    ws.expandAll();
    ws.collapseAll(out.collapsed);
    // The file's focus-pane order arrives on the imported nodes themselves, and its
    // templates are in the table the next time a templates menu opens.
    setNotice(importNotice(out));
  };

  const doClearCompleted = async () => {
    const info = await invoke<{ units: number; nodes: number }>(
      "completed_units_info",
    );
    if (info.nodes === 0) {
      setNotice("Nothing completed to clear.");
      return;
    }
    const ok = await confirmAction(
      `Archive and remove ${plural(info.nodes, "completed node")} ` +
        `(${plural(info.units, "top-level item")})? ` +
        "They are saved to an archive file first. This cannot be undone in-app.",
    );
    if (!ok) return;
    const out = await invoke<{ archived: number; path: string }>(
      "clear_completed",
    );
    setHideCompleted(false);
    setNotice(`Archived ${count(out.archived)} nodes to ${out.path.split("/").pop()}.`);
  };

  const doReveal = async () => {
    const dir = await invoke<string>("archive_dir_path");
    await revealItemInDir(dir);
  };

  return (
    <>
      {/* On the phone (Phase 13, D13.5) Settings is a full-screen sheet: no inline width (it would
          beat the sheet's rule and pin it 340 px wide at the left), and its backdrop is inert — the
          only part of it a finger can reach is the strip round Phase 12's floating bar, which must
          not close Settings; the ✕ is the close. */}
      <div className="menu-backdrop" onClick={caps.fullScreenSheets ? undefined : () => s.openSettings(false)} />
      <div
        ref={panelRef}
        className="settings-panel"
        style={{ fontSize: 13 * ss, width: caps.fullScreenSheets ? undefined : 340 * ss }}
      >
        <div className="settings-head">
          <span>Settings</span>
          <button className="bar-btn" onClick={() => s.openSettings(false)}>
            ✕
          </button>
        </div>

        <div className="settings-section">UI Style</div>
        <label className="settings-row">
          <span>Highlight color</span>
          <span className="settings-controls">
            <input
              type="color"
              value={s.highlightColor}
              onChange={(e) => s.set({ highlightColor: e.target.value })}
            />
            <button
              className="mini-btn"
              onClick={() => s.set({ highlightColor: Theme.defaultHighlightHex })}
            >
              Reset
            </button>
          </span>
        </label>
        <label className="settings-row">
          <span>Indent guides</span>
          <span className="settings-controls">
            <input
              type="checkbox"
              checked={s.showIndentGuides}
              onChange={(e) => s.set({ showIndentGuides: e.target.checked })}
            />
            <input
              type="color"
              value={s.indentGuideColor}
              disabled={!s.showIndentGuides}
              onChange={(e) => s.set({ indentGuideColor: e.target.value })}
            />
          </span>
        </label>
        {/* The wash it dims lies over the window's glass; mobile has no glass (a solid
            #151515, caps.solidBackground), so nothing to dim (mobile plan 2.6). */}
        {caps.backgroundDim && (
          <label className="settings-row">
            <span>Background dim</span>
            <input
              type="range"
              min={0}
              max={Theme.maxBgTint}
              step={0.05}
              value={s.bgTint}
              onChange={(e) => s.set({ bgTint: Number(e.target.value) })}
            />
          </label>
        )}

        {/* Mobile has no Data section (Phase 8 takes 2.6's sync-touching slice, D8.19):
            export and import go through the Mac, the Mac is the only archiver, and there
            is no Finder to reveal anything in. */}
        {caps.dataSection && (
          <>
            <div className="settings-section">Data</div>
            <label className="settings-row">
              <span>Auto-archive completed after 3 days</span>
              <input
                type="checkbox"
                checked={s.autoArchive}
                onChange={(e) => s.setAutoArchive(e.target.checked)}
              />
            </label>
            <div className="settings-actions">
              <button className="mini-btn" onClick={() => void doExport()}>
                Export Outline…
              </button>
              <button className="mini-btn" onClick={() => void doImport()}>
                Import Outline…
              </button>
              <button className="mini-btn" onClick={() => void doClearCompleted()}>
                Clear Completed…
              </button>
              <button className="mini-btn" onClick={() => void doReveal()}>
                Reveal Archive in Finder
              </button>
            </div>
          </>
        )}
        <div className="settings-section">Sync</div>
        <SyncSection />

        {notice && <div className="settings-notice">{notice}</div>}
        <div className="settings-footnote">
          {count(mirror.nodeCount())} nodes in the outline
        </div>
      </div>
    </>
  );
}
