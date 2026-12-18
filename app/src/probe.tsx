// The EQ page's listening tone (ADR-0025): hold C over the graph and hear a
// sine (or a third-octave of noise) at the cursor through your EQ; I / O mark
// a sweep, Space plays it. The engine is `eq_probe` (fletcher-core/probe.rs).
//
// The main window owns the wish (what to play) and writes the store; the
// overlay and the hint read it, so a mouse move redraws only them, never the
// whole page.
import { useEffect, useRef, useState, useSyncExternalStore } from "react";

export type ListenPrefs = {
  sound: "sine" | "noise";
  /** Level the tone along the ISO 226 contour (70 phon). */
  loudness: boolean;
  /** dBFS at 1 kHz. */
  level: number;
  /** Sweep speed, octaves per second. */
  rate: number;
};

export const LISTEN_DEFAULTS: ListenPrefs = { sound: "sine", loudness: true, level: -34, rate: 1 };
export const LISTEN_LEVELS = [-46, -40, -34, -28];
export const LISTEN_RATES = [0.5, 1, 2];
const LS_KEY = "fletcher.listen";

export function loadListen(): ListenPrefs {
  try {
    const p = JSON.parse(localStorage.getItem(LS_KEY) ?? "null");
    if (!p) return LISTEN_DEFAULTS;
    return {
      sound: p.sound === "noise" ? "noise" : "sine",
      loudness: p.loudness !== false,
      level: LISTEN_LEVELS.includes(p.level) ? p.level : LISTEN_DEFAULTS.level,
      rate: LISTEN_RATES.includes(p.rate) ? p.rate : LISTEN_DEFAULTS.rate,
    };
  } catch {
    return LISTEN_DEFAULTS;
  }
}

export function saveListen(p: ListenPrefs) {
  try {
    localStorage.setItem(LS_KEY, JSON.stringify(p));
  } catch {
    /* a nicety: the defaults are fine */
  }
}

export type ProbeView = {
  /** Hz under the cursor, while it's over the plot. */
  hover: number | null;
  /** C is held. */
  held: boolean;
  /** The I / O marks. One alone runs to the band's edge, like Clip Studio's. */
  sweep: { lo: number; hi: number } | null;
  sweeping: boolean;
  /** What the engine is playing (it glides; this is where it is). */
  pos: { hz: number; on: boolean; capped: boolean } | null;
};

export type ProbeStore = {
  get: () => ProbeView;
  set: (patch: Partial<ProbeView>) => void;
  subscribe: (fn: () => void) => () => void;
};

export function createProbeStore(): ProbeStore {
  let v: ProbeView = { hover: null, held: false, sweep: null, sweeping: false, pos: null };
  const subs = new Set<() => void>();
  return {
    get: () => v,
    set: (patch) => {
      v = { ...v, ...patch };
      subs.forEach((fn) => fn());
    },
    subscribe: (fn) => {
      subs.add(fn);
      return () => subs.delete(fn);
    },
  };
}

const useProbe = (store: ProbeStore) => useSyncExternalStore(store.subscribe, store.get);

const NOTE = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
/** The nearest note and how far off it is: "F7 -12¢" (A4 = 440 Hz). */
export function noteOf(hz: number): string {
  const midi = 69 + 12 * Math.log2(hz / 440);
  const n = Math.round(midi);
  const cents = Math.round((midi - n) * 100);
  const name = `${NOTE[((n % 12) + 12) % 12]}${Math.floor(n / 12) - 1}`;
  return cents === 0 ? name : `${name} ${cents > 0 ? "+" : ""}${cents}¢`;
}

const octaves = (lo: number, hi: number) => Math.log2(hi / lo);

type Plot = { x0: number; x1: number; y0: number; y1: number };

/** Inside the EQ graph's SVG: the sweep's marks, and the tone itself. */
export function ProbeLayer({
  store,
  xOf,
  yOf,
  dbAt,
  plot,
  clipId,
  fmtHz,
  fmtGain,
}: {
  store: ProbeStore;
  xOf: (hz: number) => number;
  yOf: (db: number) => number;
  /** The curve as drawn, at `hz`. */
  dbAt: (hz: number) => number;
  plot: Plot;
  clipId: string;
  fmtHz: (hz: number) => string;
  fmtGain: (db: number) => string;
}) {
  const v = useProbe(store);
  // Where the tone is drawn: the cursor while C is held, else the engine's
  // position (a sweep). Smoothed like the audio's glide, so you see what you hear.
  const target = v.held && v.hover != null ? v.hover : v.pos?.on ? v.pos.hz : null;
  const active = target != null;
  const anim = useRef({ lf: Math.log2(target ?? 1000), phase: 0, alpha: 0, t: 0 });
  const targetRef = useRef(target);
  targetRef.current = target;
  const [, setTick] = useState(0);
  const running = useRef(false);

  useEffect(() => {
    if (!active || running.current) return;
    running.current = true;
    const a = anim.current;
    if (a.alpha === 0 && targetRef.current != null) a.lf = Math.log2(targetRef.current);
    a.t = performance.now();
    let raf = 0;
    const frame = (now: number) => {
      const dt = Math.min(0.1, (now - a.t) / 1000);
      a.t = now;
      const tg = targetRef.current;
      if (tg != null) a.lf += (Math.log2(tg) - a.lf) * (1 - Math.exp(-dt / 0.03));
      a.alpha = tg != null ? Math.min(1, a.alpha + dt / 0.08) : Math.max(0, a.alpha - dt / 0.15);
      // The wiggle runs faster and finer as the pitch rises (log, calm).
      const t = Math.max(0, Math.min(1, (a.lf - Math.log2(20)) / Math.log2(1000)));
      a.phase = (a.phase + dt * (0.6 + 3.4 * t)) % 1;
      setTick((n) => n + 1);
      if (a.alpha > 0 || tg != null) raf = requestAnimationFrame(frame);
      else running.current = false;
    };
    raf = requestAnimationFrame(frame);
    return () => {
      cancelAnimationFrame(raf);
      running.current = false;
    };
  }, [active]);

  const sweepMarks = () => {
    const s = v.sweep;
    if (!s) return null;
    const xa = Math.max(plot.x0, xOf(s.lo));
    const xb = Math.min(plot.x1, xOf(s.hi));
    const g = plot.y0;
    return (
      <g className={`probe-sweep ${v.sweeping ? "playing" : ""}`}>
        <rect x={xa} y={plot.y0} width={Math.max(0, xb - xa)} height={plot.y1 - plot.y0} className="probe-band" />
        <line x1={xa} x2={xa} y1={plot.y0} y2={plot.y1} className="probe-edge" />
        <line x1={xb} x2={xb} y1={plot.y0} y2={plot.y1} className="probe-edge" />
        {/* Grips: in points right, out points left (Clip Studio's idiom). */}
        <path d={`M${xa} ${g + 2} L${xa + 7} ${g + 8} L${xa} ${g + 14} Z`} className="probe-grip" />
        <path d={`M${xb} ${g + 2} L${xb - 7} ${g + 8} L${xb} ${g + 14} Z`} className="probe-grip" />
        <text x={xa + 4} y={plot.y1 - 7} className="probe-io">{`IN ${fmtHz(s.lo)} Hz`}</text>
        <text x={xb - 4} y={plot.y1 - 7} textAnchor="end" className="probe-io">{`OUT ${fmtHz(s.hi)} Hz`}</text>
        {xb - xa > 150 && (
          <text x={(xa + xb) / 2} y={plot.y1 - 7} textAnchor="middle" className="probe-io dim">
            {`${+octaves(s.lo, s.hi).toFixed(1)} oct`}
          </text>
        )}
      </g>
    );
  };

  const a = anim.current;
  let tone = null;
  if (a.alpha > 0) {
    const hz = Math.pow(2, a.lf);
    const x = xOf(hz);
    const db = dbAt(hz);
    const y = Math.max(plot.y0, Math.min(plot.y1, yOf(db)));
    const t = Math.max(0, Math.min(1, (a.lf - Math.log2(20)) / Math.log2(1000)));
    const lambda = 28 - 20 * t;
    const amp = 3.2;
    let d = "";
    for (let yy = plot.y0; yy <= plot.y1; yy += 2) {
      const xx = x + amp * Math.sin(2 * Math.PI * ((yy - plot.y0) / lambda - a.phase));
      d += `${d ? "L" : "M"}${xx.toFixed(1)} ${yy}`;
    }
    // The contour wanted more than the cap allows here: say so (honesty).
    const capped = v.pos?.on && v.pos.capped ? " · capped" : "";
    const label = `${fmtHz(hz)} Hz · ${fmtGain(db)} dB · ${noteOf(hz)}${capped}`;
    const w = label.length * 6.9 + 16;
    const tx = Math.max(plot.x0 + 4, Math.min(x - w / 2, plot.x1 - w - 4));
    const ty = y - 40 < plot.y0 + 2 ? y + 16 : y - 40;
    tone = (
      <g className="probe-tone" style={{ opacity: a.alpha }}>
        <path d={d} className="probe-wave" clipPath={`url(#${clipId})`} />
        <circle cx={x} cy={y} r={5} className="probe-halo" />
        <circle cx={x} cy={y} r={4.5} className="probe-dot" />
        <g transform={`translate(${tx}, ${ty})`} className="probe-tag">
          <rect width={w} height={22} />
          <text x={8} y={15}>
            {label}
          </text>
        </g>
      </g>
    );
  }

  return (
    <g className="probe-layer">
      {sweepMarks()}
      {tone}
    </g>
  );
}

/** Over the graph while the cursor is on it: the keys, quietly. */
export function ProbeHint({ store, style }: { store: ProbeStore; style: React.CSSProperties }) {
  const v = useProbe(store);
  const show = v.hover != null && !v.held;
  const text = v.sweep
    ? `hold C to listen · Space ${v.sweeping ? "stops" : "plays"} the sweep · Esc clears it`
    : "hold C to listen · I / O mark a sweep · click with C held adds a filter";
  return (
    <div className={`probe-hint mono ${show ? "on" : ""}`} style={style}>
      {text}
    </div>
  );
}
