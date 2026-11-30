/** The spike's on-screen checklist — Phase 1 of the mobile plan, gate 1. Ryan presses
 * through the shortcut matrix on the iPad's keyboard folio; each row ticks the moment
 * its keydown reaches the page, and everything is logged to `spike.jsonl` for Opus to
 * read off the device. Mounted in its own React root (see `spike/index.ts`), outside
 * the app's tree, so it cannot disturb the outline it is measuring.
 *
 * It never takes focus: every control cancels its MOUSEDOWN, so the outline editor keeps its caret
 * while a button is pressed (the app's own mousedown rule; on iOS that is also what keeps the soft
 * keyboard up, measured in Phase 12). A MOUSE's pointerdown is cancelled too, as it always was; a
 * finger's or a pen's never is: WebKit drops a tap's click when its pointerdown is cancelled (Phase
 * 10's rule 2), which left every control here dead under a finger — and gate 4 is fingers only.
 *
 * On mobile it also carries the printed checklist of the gate Ryan runs on the device, folded under
 * its head until he opens it: gate 4's on the iPad (design-p12 §9, `gate4.ts`), gate 5a's on the
 * iPhone (design-p13 §9, `gate5.ts`). */

import { useEffect, useMemo, useState } from "react";
import { MATRIX, LAYER_TITLES, type MatrixRow } from "./matrix";
import { latencyStats, sigOf, useRecorder } from "./recorder";
import { runBench, type FrameStats } from "./bench";
import { GATE4_HINT, GATE4_ITEMS, useGate4, type Gate4Item } from "./gate4";
import { GATE5_HINT, GATE5_ITEMS, useGate5 } from "./gate5";
import { caps } from "../lib/platform";
import "./spike.css";

const keep = (e: React.MouseEvent) => e.preventDefault();
const keepPointer = (e: React.PointerEvent) => {
  if (e.pointerType === "mouse") e.preventDefault();
};

function Btn(props: { onClick: () => void; children: React.ReactNode; title?: string }) {
  return (
    <button
      type="button"
      className="spk-btn"
      title={props.title}
      tabIndex={-1}
      onPointerDown={keepPointer}
      onMouseDown={keep}
      onClick={props.onClick}
    >
      {props.children}
    </button>
  );
}

function KeyRow({ row }: { row: MatrixRow }) {
  const a = useRecorder((s) => s.arrivals[sigOf(row.code, row)]);
  return (
    <div className={"spk-key" + (a ? " got" : "")} title={`${row.context}\n${row.source}`}>
      <span className="spk-combo">{row.combo}</span>
      <span className="spk-action">{row.action}</span>
      <span className="spk-state">{a ? (a.prevented ? "✓ handled" : "✓ arrived") : "·"}</span>
    </div>
  );
}

/** A gate's printed list, as the panel draws it: its class stem (`spk-g4` / `spk-g5` — every class
 * and each line's `data-g4-item` / `data-g5-item` hang off it), its head's title, the hint, the
 * lines, and the store holding its ticks (a tap writes that gate's one record). */
interface GateList {
  key: "g4" | "g5";
  title: string;
  hint: string;
  items: readonly Gate4Item[];
  useTicks: typeof useGate4 | typeof useGate5;
}

const GATE4: GateList = { key: "g4", title: "Gate 4", hint: GATE4_HINT, items: GATE4_ITEMS, useTicks: useGate4 };
const GATE5: GateList = { key: "g5", title: "Gate 5", hint: GATE5_HINT, items: GATE5_ITEMS, useTicks: useGate5 };

/** One line of a gate's list: a tap ticks it, or takes the tick back, and writes its one record
 * (the store's `tap`). A checkbox to assistive tech, out of the tab order, and its mousedown is
 * cancelled like every control's here, so it never takes focus: a row being edited keeps its caret
 * and the soft keyboard stays up. */
function GateLine({ list, item }: { list: GateList; item: Gate4Item }) {
  const done = list.useTicks((s) => !!s.ticks[item.id]);
  const c = `spk-${list.key}`;
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={done}
      tabIndex={-1}
      className={`${c}-item` + (done ? " done" : "")}
      {...{ [`data-${list.key}-item`]: item.id }}
      onPointerDown={keepPointer}
      onMouseDown={keep}
      onClick={() => list.useTicks.getState().tap(item.id)}
    >
      <span className={`${c}-n text-trim`}>{item.n ?? "+"}</span>
      <span className={`${c}-text text-trim`}>{item.text}</span>
      <span className={`${c}-state text-trim`}>{done ? "✓" : "·"}</span>
    </button>
  );
}

/** A gate's section: a head (its title, the count ticked, the fold) and, once opened, the hint and
 * the lines. `data-keeps-selection`: a tap here never ends a touch selection (App.tsx), so ticking
 * gate 4's item 6 or gate 5's item 5 mid-selection leaves the block as it was. */
function GateSection({ list, open, onToggle }: { list: GateList; open: boolean; onToggle: () => void }) {
  const ticked = list.useTicks((s) => list.items.filter((i) => s.ticks[i.id]).length);
  const c = `spk-${list.key}`;
  return (
    <section className={c} data-keeps-selection="">
      <button
        type="button"
        className={`${c}-head`}
        aria-expanded={open}
        tabIndex={-1}
        onPointerDown={keepPointer}
        onMouseDown={keep}
        onClick={onToggle}
      >
        <span className={`${c}-title text-trim`}>{list.title}</span>
        <span className={`${c}-count text-trim`}>
          {ticked}/{list.items.length}
        </span>
        <span className={`${c}-fold text-trim`}>{open ? "▾" : "▸"}</span>
      </button>
      {open && (
        <>
          <p className={`${c}-hint`}>{list.hint}</p>
          <div className={`${c}-list`}>
            {list.items.map((i) => (
              <GateLine key={i.id} list={list} item={i} />
            ))}
          </div>
        </>
      )}
    </section>
  );
}

/** The gate this device's panel prints: gate 4's on the iPad, gate 5a's on the iPhone, none on the
 * desktop (`caps`). */
const GATE: GateList | null = caps.gate4Checklist ? GATE4 : caps.gate5Checklist ? GATE5 : null;

export function SpikePanel({ autoBench }: { autoBench: boolean }) {
  const [open, setOpen] = useState(true);
  // The gate's list starts folded, and stays as Ryan left it across a Hide.
  const [gateOpen, setGateOpen] = useState(false);
  // F9 (spike/index.tsx): fold away, so the panel covers nothing a check taps; the Phase 12 check's
  // `fold` / `unfold` commands too.
  useEffect(() => {
    const fold = () => setOpen(false);
    const unfold = () => setOpen(true);
    window.addEventListener("pf-spike-fold", fold);
    window.addEventListener("pf-spike-unfold", unfold);
    return () => {
      window.removeEventListener("pf-spike-fold", fold);
      window.removeEventListener("pf-spike-unfold", unfold);
    };
  }, []);
  const [bench, setBench] = useState<FrameStats[] | null>(null);
  const [benchRunning, setBenchRunning] = useState(false);
  const arrivals = useRecorder((s) => s.arrivals);
  const seen = useRecorder((s) => s.seen);
  const inputs = useRecorder((s) => s.inputs);
  const subs = useRecorder((s) => s.substitutions);
  const pointer = useRecorder((s) => s.pointer);
  const resizes = useRecorder((s) => s.resizes);
  const latency = useRecorder((s) => s.latency);

  const sigs = useMemo(() => new Set(MATRIX.map((r) => sigOf(r.code, r))), []);
  const got = [...sigs].filter((s) => arrivals[s]).length;
  const extra = Object.entries(seen).filter(([s]) => !sigs.has(s));
  const lat = latencyStats(latency);

  const startBench = () => {
    if (benchRunning) return;
    setBenchRunning(true);
    setBench([]);
    void runBench((s) => setBench((b) => [...(b ?? []), s])).finally(() =>
      setBenchRunning(false),
    );
  };

  // A launch with PROMPTFLOW_SPIKE_BENCH=1 runs the benchmark once, unattended, after
  // the outline has settled.
  const [autoStarted, setAutoStarted] = useState(false);
  if (autoBench && !autoStarted) {
    setAutoStarted(true);
    setTimeout(startBench, 4000);
  }

  if (!open) {
    return (
      <button
        type="button"
        className="spk-pill"
        tabIndex={-1}
        onPointerDown={keepPointer}
        onMouseDown={keep}
        onClick={() => setOpen(true)}
      >
        SPIKE {got}/{sigs.size}
      </button>
    );
  }

  const layers = [...new Set(MATRIX.map((r) => r.layer))];
  return (
    <div className="spk-panel" onPointerDown={keepPointer} onMouseDown={keep}>
      <div className="spk-head">
        <span className="spk-title">
          SPIKE · keys {got}/{sigs.size}
        </span>
        <Btn onClick={startBench} title="Frame benchmark (mutates the demo outline, then puts it back)">
          {benchRunning ? "Running…" : "Bench"}
        </Btn>
        <Btn onClick={() => useRecorder.getState().reset()}>Reset</Btn>
        <Btn onClick={() => setOpen(false)}>Hide</Btn>
      </div>
      <div className="spk-body">
        {GATE && <GateSection list={GATE} open={gateOpen} onToggle={() => setGateOpen((o) => !o)} />}
        <p className="spk-hint">
          Press each shortcut on the keyboard. A row turns green when the page receives
          its key; "handled" means the app acted on it. Grey rows have not arrived.
        </p>
        {layers.map((layer) => (
          <section key={layer}>
            <h4>{LAYER_TITLES[layer] ?? layer}</h4>
            {MATRIX.filter((r) => r.layer === layer).map((r) => (
              <KeyRow key={r.id} row={r} />
            ))}
          </section>
        ))}
        {extra.length > 0 && (
          <section>
            <h4>Also received (not in the matrix)</h4>
            <div className="spk-mono">
              {extra.map(([s, v]) => `${s} (${v.key}) ×${v.count}`).join("  ·  ")}
            </div>
          </section>
        )}
        <section>
          <h4>Typing</h4>
          <div className="spk-mono">
            keydown→paint {lat ? `n=${lat.n} p50 ${lat.p50}ms p95 ${lat.p95}ms max ${lat.max}ms` : "—"}
          </div>
          <div className="spk-mono">typographic substitutions: {subs}</div>
          {inputs.slice(-8).map((i, n) => (
            <div key={n} className={"spk-mono" + (i.substituted ? " warn" : "")}>
              {i.ev} {i.inputType ?? ""} {i.data != null ? JSON.stringify(i.data) : ""} @{i.target}
            </div>
          ))}
        </section>
        <section>
          <h4>Trackpad</h4>
          <div className="spk-mono">
            hover moves {pointer.hoverMoves} · :hover on rows {pointer.hoverMatched ? "yes" : "no"} ·
            clicks {pointer.mouseDown} · secondary {pointer.secondary} · drag moves {pointer.dragMoves}
          </div>
          <div className="spk-mono">
            wheel {pointer.wheel} · pinch (ctrl-wheel {pointer.ctrlWheel}, gesture {pointer.gesture}) ·
            touch {pointer.touchDown} · pen {pointer.penDown}
          </div>
        </section>
        <section>
          <h4>Window</h4>
          {resizes.slice(-4).map((r, n) => (
            <div key={n} className="spk-mono">
              {r.w}×{r.h} (visual {r.vvw}×{r.vvh}) @{r.dpr}x
            </div>
          ))}
        </section>
        {bench && (
          <section>
            <h4>Frames</h4>
            {bench.map((b) => (
              <div key={b.label} className={"spk-mono" + (b.late > 0 ? " warn" : "")}>
                {b.label}: avg {b.avg} p95 {b.p95} max {b.max}ms · late {b.late}/{b.frames}
                {b.note ? ` · ${b.note}` : ""}
              </div>
            ))}
          </section>
        )}
      </div>
    </div>
  );
}
