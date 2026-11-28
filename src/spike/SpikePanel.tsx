/** The spike's on-screen checklist — Phase 1 of the mobile plan, gate 1. Ryan presses
 * through the shortcut matrix on the iPad's keyboard folio; each row ticks the moment
 * its keydown reaches the page, and everything is logged to `spike.jsonl` for Opus to
 * read off the device. Mounted in its own React root (see `spike/index.ts`), outside
 * the app's tree, so it cannot disturb the outline it is measuring.
 *
 * It never takes focus: every control cancels its pointerdown, so the outline editor
 * keeps its caret while a button is pressed (the app's own mousedown rule). */

import { useEffect, useMemo, useState } from "react";
import { MATRIX, LAYER_TITLES, type MatrixRow } from "./matrix";
import { latencyStats, sigOf, useRecorder } from "./recorder";
import { runBench, type FrameStats } from "./bench";
import "./spike.css";

const keep = (e: React.PointerEvent | React.MouseEvent) => e.preventDefault();

function Btn(props: { onClick: () => void; children: React.ReactNode; title?: string }) {
  return (
    <button
      type="button"
      className="spk-btn"
      title={props.title}
      tabIndex={-1}
      onPointerDown={keep}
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

export function SpikePanel({ autoBench }: { autoBench: boolean }) {
  const [open, setOpen] = useState(true);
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
        onPointerDown={keep}
        onMouseDown={keep}
        onClick={() => setOpen(true)}
      >
        SPIKE {got}/{sigs.size}
      </button>
    );
  }

  const layers = [...new Set(MATRIX.map((r) => r.layer))];
  return (
    <div className="spk-panel" onPointerDown={keep} onMouseDown={keep}>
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
