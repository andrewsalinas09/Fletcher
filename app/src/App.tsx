import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { invoke } from "@tauri-apps/api/core";
import { emit, emitTo, listen } from "@tauri-apps/api/event";
import { openUrl as openUrlInBrowser } from "@tauri-apps/plugin-opener";
import { setThemeChoice, themeChoice, tok, tokA, useThemeTick, type ThemeChoice } from "./theme";
import { SliderField } from "./controls";
import { EV_CHANNEL, EqViewPanel, PopoutEqView, type EqViewCmd, type EqViewState } from "./eqview";
import { PresetPalette, type AutoeqEntry } from "./presetmenu";
import {
  createProbeStore,
  loadListen,
  ProbeLayer,
  saveListen,
  type ListenPrefs,
  type ProbeStore,
  type ProbeView,
} from "./probe";
import { openSatellite, useSatelliteHost } from "./satellite";
import {
  anyGhost,
  GhostLayers,
  ghostPeak,
  HeadphonePicker,
  headphoneLine,
  PopoutTargetEditor,
  readGhosts,
  TargetEditor,
  TE_CHANNEL,
  writeGhosts,
  type EditorDraft,
  type GhostPrefs,
  type TeCmd,
  type TeState,
  type HeadphoneBinding,
  type HeadphoneRow,
  type Overlay,
  type TargetLibrary,
  type TargetRef,
  type UserTarget,
} from "./targets";
import "./App.css";

type EqFilter = {
  enabled: boolean;
  kind: string;
  fcHz: number;
  gainDb: number;
  q: number;
  responseDb: number[];
  sourceFile: string;
  /** The ears it plays on (ADR-0017): "none" = a Channel: selection naming only other positions. */
  channel?: "both" | "left" | "right" | "none";
};

type Ear = "left" | "right";
/** A chain as the backend takes it: `right` is a split chain's right ear,
 *  null = `filters` plays on both. */
type EarChains = { filters: ChainSnap; right: ChainSnap | null };
const otherEar = (e: Ear): Ear => (e === "left" ? "right" : "left");
/** How the EQ page shows a split preset (Q-28). */
type EarView = "left" | "right" | "both" | "split";

/** One ear of the backend state: that ear's filters and summed curve. With a
 *  split preset, every view and edit on the EQ page works on this, exactly as
 *  on an unsplit preset; only the writer adds the other ear back (Q-28). An
 *  unsplit preset passes through untouched. */
function projectEar(s: EqState, ear: Ear): EqState {
  if (!s.split) return s;
  const other = otherEar(ear);
  return {
    ...s,
    filters: s.filters.filter((f) => f.channel !== other),
    sumDb: ear === "right" ? (s.sumDbRight ?? s.sumDb) : s.sumDb,
  };
}

/** Whether Equalizer APO processes a device at all (TB-32). */
type ApoOnDevice = "active" | "missing" | "disabled" | "unknown";

type EqState = {
  deviceName: string | null;
  apoOnDevice: ApoOnDevice;
  /** APO was registered on this device during this run — usually live at once; older APO may need a restart. */
  apoRebootPending: boolean;
  /** Every Preamp line APO applies, summed (Fletcher's + outside ones). */
  preampDb: number;
  /** Fletcher's own auto preamp alone. */
  ownPreampDb: number;
  freqs: number[];
  /** The left ear's summed curve (both ears' unless they differ). */
  sumDb: number[];
  /** The right ear's, only when it differs from the left. */
  sumDbRight?: number[] | null;
  /** The active preset has a chain per ear (ADR-0017). */
  split?: boolean;
  /** Its two chains when split: each ear's truth, whatever fletcher.txt
   *  holds right now (A/B side B, a preview). */
  ears?: { filters: ChainSnap; right: ChainSnap | null; differ: boolean } | null;
  filters: EqFilter[];
  sourceFiles: string[];
  includes: string[];
};

const OWN_FILE = "fletcher.txt";
const KINDS = ["PK", "LSC", "LS", "HSC", "HS", "LP", "LPQ", "HP", "HPQ", "NO", "BP", "AP"];

// ---- graph geometry (design/Main.dc.html v5) ----
// The EQ graph is drawn at its panel's real pixel size (measured), so it never
// letterboxes; these are only the size before the first measurement.
const GW = 1090;
const GH = 330;
/** Gutters around the plot: dB labels left, Hz labels below, the scale control above. */
const PLOT_PAD = { l: 48, r: 18, t: 30, b: 26 };
/** EQ graphs start at 10 Hz, the lowest Fc a filter can have. */
const FMIN = 10;
const FMAX = 20000;
/** Every 1–9 step of each decade in range: the faint log grid (GitHub issue #4). */
const FREQ_GRID = [10, 100, 1000, 10000]
  .flatMap((decade) => [1, 2, 3, 4, 5, 6, 7, 8, 9].map((m) => m * decade))
  .filter((f) => f >= FMIN && f <= FMAX);
/** The labeled lines: 2-5-10 in every decade, edge to edge. */
const FREQ_LABELS = [10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000];

const fmtHz = (hz: number) =>
  hz >= 1000 ? `${+(hz / 1000).toFixed(2)}k` : `${+hz.toFixed(0)}`;
const fmtGain = (g: number) => `${g > 0 ? "+" : ""}${+g.toFixed(1)}`;
/** ADR-0016 / TB-39: system-wide matching is an estimate, so the UI says so. */
const LEVEL_ESTIMATE_NOTE =
  "System-wide, the match is an estimate: each preset's loudness effect measured the way LUFS hears it, on pink noise. Music isn't pink noise, so a preset that mostly changes one region (a big bass shelf, say) can still sound a little louder or quieter on some songs. Clip trials measure the actual audio instead.";

/** ADR-0016: in Clip Studio, the flip is measured on the playing song. */
const MEASURED_NOTE =
  "Measured on the song playing in Clip Studio: the 20 seconds around the playhead were run through your preset and through Flat, and the louder side brought down to match. Measured at the moment you flipped; after an EQ edit, flip again to re-measure.";

/** Imports compute exact Qs (a REW shelf's equivalent Q is 0.6708203932…); show three places. */
const fmtQ = (q: number) => `${+q.toFixed(3)}`;
/** The tool behind an APO config file, in words a user knows; unknown files keep their name. */
const toolOfFile = (file: string) => {
  const f = file.toLowerCase();
  if (f === "fletcher.txt") return "Fletcher";
  if (f === "peace.txt") return "Peace";
  if (f === "config.txt") return "Equalizer APO";
  return file;
};

/** Release notes come from CHANGELOG.md: render its "- " bullets and **bold**, nothing more. */
function ReleaseNotes({ text }: { text: string }) {
  const inline = (s: string) =>
    s.split(/(\*\*[^*]+\*\*)/).map((part, i) =>
      part.startsWith("**") && part.endsWith("**") ? <b key={i}>{part.slice(2, -2)}</b> : part,
    );
  const lines = text.split(/\r?\n/).filter((l) => l.trim());
  return (
    <ul className="update-notes">
      {lines.map((l, i) => (
        <li key={i}>{inline(l.replace(/^\s*-\s+/, ""))}</li>
      ))}
    </ul>
  );
}

function pathFrom(
  freqs: number[],
  dbs: number[],
  xOf: (f: number) => number,
  yOf: (db: number) => number,
): string {
  return dbs
    .map((db, i) => `${i === 0 ? "M" : "L"}${xOf(freqs[i]).toFixed(1)} ${yOf(db).toFixed(1)}`)
    .join(" ");
}

function TypeGlyph({ kind, boost, dark }: { kind: string; boost: boolean; dark?: boolean }) {
  const color = boost ? (dark ? "var(--boost-dark)" : "var(--boost)") : dark ? "var(--cut-dark)" : "var(--cut)";
  const d = (() => {
    switch (kind) {
      case "LSC":
      case "LS":
        return boost ? "M1 4 L5 4 C9 4 10 9 13 9 L15 9" : "M1 8 L5 8 C9 8 10 3 13 3 L15 3";
      case "HSC":
      case "HS":
        return boost ? "M1 9 L3 9 C6 9 7 4 10 4 L15 4" : "M1 3 L3 3 C6 3 7 8 10 8 L15 8";
      case "LP":
      case "LPQ":
        return "M1 4 L6 4 C10 4 11 10 15 11";
      case "HP":
      case "HPQ":
        return "M1 11 C5 10 6 4 10 4 L15 4";
      case "NO":
        return "M1 4 L5 4 L8 11 L11 4 L15 4";
      case "BP":
        return "M1 11 C5 11 5 3 8 3 C11 3 11 11 15 11";
      default:
        return boost ? "M1 10 C4 10 5 4 8 4 C11 4 12 10 15 10" : "M1 3 C4 3 5 9 8 9 C11 9 12 3 15 3";
    }
  })();
  return (
    <svg width="18" height="12" viewBox="0 0 16 12" fill="none" stroke={color} strokeWidth="1.5">
      <path d={d} />
    </svg>
  );
}

function GainGauge({ gainDb, dark }: { gainDb: number; dark?: boolean }) {
  const clamped = Math.max(-12, Math.min(12, gainDb));
  const theta = (Math.abs(clamped) / 12) * (Math.PI * 0.75);
  const boost = clamped >= 0;
  const sign = boost ? 1 : -1;
  const tip = `${(11 + sign * 8 * Math.sin(theta)).toFixed(2)} ${(11 - 8 * Math.cos(theta)).toFixed(2)}`;
  const fill = boost ? `M11 3 A8 8 0 0 1 ${tip}` : `M${tip} A8 8 0 0 1 11 3`;
  const color = boost ? (dark ? "var(--boost-dark)" : "var(--boost)") : dark ? "var(--cut-dark)" : "var(--cut)";
  return (
    <svg width="26" height="26" viewBox="0 0 22 22" fill="none">
      <line x1="11" y1="1.5" x2="11" y2="4" stroke={dark ? "var(--inv-line-strong)" : "var(--line-strong)"} strokeWidth="1.2" />
      <path d="M5.34 16.66 A8 8 0 1 1 16.66 16.66" stroke={dark ? "var(--inv-line)" : "var(--line)"} strokeWidth="3" />
      {Math.abs(clamped) > 0.05 && <path d={fill} stroke={color} strokeWidth="3.5" strokeLinecap="round" />}
    </svg>
  );
}

/** Click-to-edit numeric value: span until clicked, input until committed. */
function ValueEdit({
  display,
  value,
  onCommit,
  disabled,
  className,
}: {
  display: string;
  value: number;
  onCommit: (v: number) => void;
  disabled?: boolean;
  className?: string;
}) {
  const [editing, setEditing] = useState<string | null>(null);
  if (editing == null) {
    return (
      <span
        className={`${className ?? ""} ${disabled ? "" : "clickable-val"}`}
        onClick={(e) => {
          if (disabled) return;
          e.stopPropagation();
          setEditing(String(value));
        }}
        title={disabled ? undefined : "click to type a value"}
      >
        {display}
      </span>
    );
  }
  const commit = () => {
    const v = parseFloat(editing.replace(",", "."));
    if (!Number.isNaN(v)) onCommit(v);
    setEditing(null);
  };
  return (
    <input
      className="value-input mono"
      autoFocus
      value={editing}
      onClick={(e) => e.stopPropagation()}
      onFocus={(e) => e.target.select()}
      onChange={(e) => setEditing(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === "Enter") commit();
        if (e.key === "Escape") setEditing(null);
      }}
      onBlur={commit}
    />
  );
}

// This bundle serves every window; the query param picks the personality.
const IS_HISTORY_WINDOW = new URLSearchParams(window.location.search).get("view") === "history";
const IS_DIFF_WINDOW = new URLSearchParams(window.location.search).get("view") === "diff";
const IS_FILTER_WINDOW = new URLSearchParams(window.location.search).get("view") === "filter";
const IS_SCOPE_SPEC_WINDOW = new URLSearchParams(window.location.search).get("view") === "scope-spec";
const IS_SCOPE_FFT_WINDOW = new URLSearchParams(window.location.search).get("view") === "scope-fft";
const IS_OSD_WINDOW = new URLSearchParams(window.location.search).get("view") === "osd";
const IS_EQVIEW_WINDOW = new URLSearchParams(window.location.search).get("view") === "eqview";
const IS_TARGET_WINDOW = new URLSearchParams(window.location.search).get("view") === "targeteditor";

type ChainSnap = { enabled: boolean; kind: string; fcHz: number; gainDb: number; q: number }[];
type HistTreeNode = {
  id: number;
  parent: number | null;
  children: number[];
  label: string;
  ts: number;
  snap: ChainSnap;
  note?: string;
  pinned?: boolean;
};
type HistTreeData = { nodes: HistTreeNode[]; current: number; name?: string };
type NodePatch = { label?: string; note?: string; pinned?: boolean };

/** One filter as a real APO config line — shared by filter Ctrl+C and the
 *  inspector's copy-node (one formatter, never two drifting ones). */
const apoLine = (f: ChainSnap[number]) =>
  `Filter: ${f.enabled ? "ON" : "OFF"} ${f.kind} Fc ${f.fcHz} Hz Gain ${f.gainDb} dB Q ${f.q}`;

// ---- inspector curve math (Q-24): all responses come from Rust, TS only
// subtracts. "Audible" = response + matched preamp — what actually plays.
type ChainCurvesResp = { freqs: number[]; curves: { responseDb: number[]; matchedPreampDb: number; shortfallDb: number }[] };
/** One chain's response and its level plan (matched preamp, shortfall). */
type CurvePlan = { responseDb: number[]; preamp: number; shortfall: number };
type CurveMap = { freqs: number[]; byId: Map<number, CurvePlan> };

const planOf = (c: ChainCurvesResp["curves"][number]): CurvePlan => ({
  responseDb: c.responseDb,
  preamp: c.matchedPreampDb,
  shortfall: c.shortfallDb,
});

/** What two chains actually play when COMPARED: the backend's `pair_levels`
 *  rule (ADR-0016). Feasible → both come down by the larger shortfall;
 *  infeasible (a negative shortfall, or the floor) → each plays its own plan,
 *  and the difference shows it unmatched (follow-up R6). */
const PREAMP_FLOOR_DB = -120;
function pairedAudible(a: CurvePlan, b: CurvePlan): [number[], number[]] {
  let [oa, ob] = [a.preamp, b.preamp];
  if (a.shortfall >= -0.05 && b.shortfall >= -0.05) {
    const below = Math.max(a.shortfall, b.shortfall);
    const [la, lb] = [a.preamp - (below - a.shortfall), b.preamp - (below - b.shortfall)];
    if (la >= PREAMP_FLOOR_DB && lb >= PREAMP_FLOOR_DB) [oa, ob] = [la, lb];
  }
  return [a.responseDb.map((db) => db + oa), b.responseDb.map((db) => db + ob)];
}
const diffOf = (a: number[], b: number[]) => a.map((v, i) => v - (b[i] ?? 0));
/** The biggest |dB| from 20 Hz up: what auto scales fit. The graphs start at
 *  10 Hz, but a high-pass's roll-off below 20 Hz would otherwise zoom
 *  everything out; it rides the edge instead. */
const peakFrom20 = (dbs: number[], freqs: number[]) =>
  dbs.reduce((m, v, i) => (freqs[i] >= 20 && Number.isFinite(v) ? Math.max(m, Math.abs(v)) : m), 0);
const meanAbs = (xs: number[]) => (xs.length ? xs.reduce((s, x) => s + Math.abs(x), 0) / xs.length : 0);

/** Series colors for multi-node compare — legend, rings, and curves agree. */
const CMP_COLORS = ["var(--boost)", "var(--cut)", "var(--ok)", "var(--cmp-4)", "var(--warn)", "var(--cmp-6)"];

type DiffRow =
  | { t: "changed"; a: ChainSnap[number]; b: ChainSnap[number] }
  | { t: "added"; b: ChainSnap[number] }
  | { t: "removed"; a: ChainSnap[number] };

/** Parametric diff base→node. Filters have no stable identity across nodes,
 *  so pair greedily: same kind + nearest log-Fc first, then leftovers at
 *  (nearly) the same Fc pair as type changes; the rest are added/removed. */
function diffChains(base: ChainSnap, node: ChainSnap): { rows: DiffRow[]; unchanged: number } {
  const usedN = new Set<number>();
  const pair = new Map<number, number>();
  const claim = (bi: number, sameKind: boolean, maxD: number) => {
    const bf = base[bi];
    let best = -1;
    let bestD = Infinity;
    node.forEach((nf, j) => {
      if (usedN.has(j)) return;
      if (sameKind && nf.kind !== bf.kind) return;
      const d = Math.abs(Math.log(nf.fcHz / bf.fcHz));
      if (d < bestD) {
        bestD = d;
        best = j;
      }
    });
    if (best >= 0 && bestD <= maxD) {
      usedN.add(best);
      pair.set(bi, best);
    }
  };
  base.forEach((_, bi) => claim(bi, true, Infinity));
  base.forEach((_, bi) => {
    if (!pair.has(bi)) claim(bi, false, 0.12);
  });
  const rows: DiffRow[] = [];
  let unchanged = 0;
  base.forEach((bf, bi) => {
    const ni = pair.get(bi);
    if (ni == null) {
      rows.push({ t: "removed", a: bf });
      return;
    }
    const nf = node[ni];
    const same =
      nf.kind === bf.kind &&
      nf.enabled === bf.enabled &&
      Math.abs(Math.log(nf.fcHz / bf.fcHz)) < 1e-6 &&
      Math.abs(nf.gainDb - bf.gainDb) < 0.005 &&
      Math.abs(nf.q - bf.q) < 0.005;
    if (same) unchanged++;
    else rows.push({ t: "changed", a: bf, b: nf });
  });
  node.forEach((nf, j) => {
    if (!usedN.has(j)) rows.push({ t: "added", b: nf });
  });
  const fcOf = (r: DiffRow) => (r.t === "removed" ? r.a.fcHz : r.b.fcHz);
  rows.sort((r1, r2) => fcOf(r1) - fcOf(r2));
  return { rows, unchanged };
}

/** Mini spectral plot for the inspector: difference curves (single diff gets
 *  boost/cut shading) over optional faint context curves. Own geometry —
 *  independent of the main graph's fixed width. */
function DiffPlot({
  freqs,
  diffs,
  faint,
  range,
  w = 300,
  h = 132,
}: {
  freqs: number[];
  diffs: { dbs: number[]; color: string }[];
  faint?: number[][];
  range: number;
  w?: number;
  h?: number;
}) {
  const PW = w;
  const PH = h;
  const px = (f: number) =>
    ((Math.log10(f) - Math.log10(FMIN)) / (Math.log10(FMAX) - Math.log10(FMIN))) * PW;
  const py = (db: number) => PH / 2 - (db / range) * (PH / 2 - 6);
  const path = (dbs: number[]) =>
    dbs
      .map(
        (db, i) =>
          `${i === 0 ? "M" : "L"}${px(freqs[i]).toFixed(1)} ${Math.max(0, Math.min(PH, py(db))).toFixed(1)}`,
      )
      .join(" ");
  const zero = py(0);
  const area = (dbs: number[]) => `${path(dbs)} L${PW} ${zero.toFixed(1)} L0 ${zero.toFixed(1)} Z`;
  return (
    <svg viewBox={`0 0 ${PW} ${PH}`} className="diff-plot">
      <clipPath id="dp-up">
        <rect x={0} y={0} width={PW} height={zero} />
      </clipPath>
      <clipPath id="dp-dn">
        <rect x={0} y={zero} width={PW} height={PH - zero} />
      </clipPath>
      {[100, 1000, 10000].map((f) => (
        <line key={f} x1={px(f)} x2={px(f)} y1={0} y2={PH} className="dp-grid" />
      ))}
      {[range / 2, -range / 2].map((db) => (
        <line key={db} x1={0} x2={PW} y1={py(db)} y2={py(db)} className="dp-grid" />
      ))}
      <line x1={0} x2={PW} y1={zero} y2={zero} className="dp-zero" />
      {faint?.map((dbs, k) => (
        <path key={`f${k}`} d={path(dbs)} className="dp-faint" />
      ))}
      {diffs.length === 1 && (
        <>
          <path d={area(diffs[0].dbs)} clipPath="url(#dp-up)" className="dp-fill boost" />
          <path d={area(diffs[0].dbs)} clipPath="url(#dp-dn)" className="dp-fill cut" />
        </>
      )}
      {diffs.map((d, k) => (
        <path key={k} d={path(d.dbs)} className="dp-line" style={{ stroke: d.color }} />
      ))}
      <text x={3} y={11} className="dp-label">{`+${range}`}</text>
      <text x={3} y={PH - 4} className="dp-label">{`−${range}`}</text>
      {[100, 1000, 10000].map((f) => (
        <text key={f} x={px(f) + 3} y={PH - 4} className="dp-label">
          {fmtHz(f)}
        </text>
      ))}
    </svg>
  );
}

/** One parametric-diff line: what changed on a filter, boost/cut colored. */
function DiffRowView({ row }: { row: DiffRow }) {
  if (row.t !== "changed") {
    const f = row.t === "added" ? row.b : row.a;
    return (
      <div className={`diff-row ${row.t}`}>
        <span className="mono d-tag">{row.t === "added" ? "+add" : "−rem"}</span>
        <TypeGlyph kind={f.kind} boost={f.gainDb >= 0} />
        <span className="mono d-txt">{`${f.kind} ${fmtHz(f.fcHz)} ${fmtGain(f.gainDb)} dB Q ${fmtQ(f.q)}`}</span>
      </div>
    );
  }
  const { a, b } = row;
  const parts: React.ReactNode[] = [];
  if (b.kind !== a.kind) parts.push(<span key="k" className="d-delta">{`${a.kind}→${b.kind}`}</span>);
  if (Math.abs(Math.log(b.fcHz / a.fcHz)) > 1e-6)
    parts.push(<span key="f" className="d-delta">{`Fc ${fmtHz(a.fcHz)}→${fmtHz(b.fcHz)}`}</span>);
  const dg = b.gainDb - a.gainDb;
  if (Math.abs(dg) >= 0.005)
    parts.push(
      <span key="g" className={`d-delta ${dg >= 0 ? "boost" : "cut"}`}>{`${fmtGain(dg)} dB`}</span>,
    );
  if (Math.abs(b.q - a.q) >= 0.005)
    parts.push(<span key="q" className="d-delta">{`Q ${fmtQ(a.q)}→${fmtQ(b.q)}`}</span>);
  if (b.enabled !== a.enabled)
    parts.push(<span key="e" className="d-delta">{b.enabled ? "enabled" : "bypassed"}</span>);
  return (
    <div className="diff-row changed">
      <span className="mono d-tag">Δ</span>
      <TypeGlyph kind={b.kind} boost={b.gainDb >= 0} />
      <span className="mono d-fc">{fmtHz(b.fcHz)}</span>
      <span className="d-parts">{parts}</span>
    </div>
  );
}

/** The family-tree canvas + the node inspector (Q-24): cursor-anchored zoom,
 *  drag pan, armed deletes, and a right-side panel that answers "what is this
 *  node, and how does it differ from that one". Shared by the in-app panel
 *  and the pop-out window; the inspector never claims audibility — the blind
 *  test button is the only arbiter. */
function HistoryTree({
  data,
  onJump,
  onDelete,
  onEdit,
  onPreview,
  onAbx,
  onPromote,
  onCompare,
  onPopoutDiff,
  onGraft,
  notify,
  onPickNode,
}: {
  data: HistTreeData;
  onJump: (id: number) => void;
  onDelete: (id: number) => void;
  onEdit: (id: number, patch: NodePatch) => void;
  onPreview: (snap: ChainSnap | null, partner?: ChainSnap | null) => void;
  onAbx: (aId: number, bId: number) => void;
  onPromote: (id: number) => void;
  /** Drag-graft: copy `id`'s exact sound as one clean step under `ontoId`. */
  onGraft?: (id: number, ontoId: number) => void;
  /** Reports the inspector's compare (sel/base/cmp, nulls = follow current/parent)
   *  so the difference pop-out can mirror it. */
  onCompare?: (spec: { sel: number | null; base: number | null; cmp: number[] }) => void;
  onPopoutDiff?: () => void;
  notify?: (msg: string) => void;
  /** Contender-pick mode: clicking a node calls this instead of jumping —
   *  the tree renders read-only-ish for choosing a blind-test side. */
  onPickNode?: (id: number) => void;
}) {
  const [zoom, setZoom] = useState(1);
  const [armed, setArmed] = useState<{ id: number; count: number } | null>(null);
  const armedT = useRef<number | null>(null);
  const vpRef = useRef<HTMLDivElement | null>(null);
  const pan = useRef<{ x: number; y: number; sl: number; st: number } | null>(null);
  const pending = useRef<{ ox: number; oy: number; sl: number; st: number; prevZ: number } | null>(null);

  const map = useMemo(() => new Map(data.nodes.map((n) => [n.id, n])), [data]);

  // ---- inspector state ----
  const [selId, setSelId] = useState<number | null>(null);
  const [baseSel, setBaseSel] = useState<number | null>(null); // null = parent of selected
  const [pickMode, setPickMode] = useState(false);
  const [cmp, setCmp] = useState<ReadonlySet<number>>(new Set()); // extra compare members
  const [previewing, setPreviewing] = useState<"node" | "base" | null>(null);
  const [editingLabel, setEditingLabel] = useState<string | null>(null);
  const [diffScale, setDiffScale] = useState<number | "auto">(loadDiffScale);
  const [curves, setCurves] = useState<CurveMap | null>(null);

  // A preview must never outlive the panel (or the selection that started it).
  const onPreviewRef = useRef(onPreview);
  onPreviewRef.current = onPreview;
  useEffect(() => () => onPreviewRef.current(null), []);

  // Undo/redo are keyboard clicks on the graph: whenever the current node
  // moves (Ctrl+Z/Y, pop-out commands, prunes), the inspector follows it,
  // exactly as if the node had been clicked. Only Alt+click (silent inspect)
  // deliberately diverges selection from current — until the next move.
  useEffect(() => {
    setSelId(null); // effective selection falls back to data.current
    setCmp(new Set());
    setEditingLabel(null);
    setPreviewing(null);
  }, [data.current]);

  // Keep the difference pop-out mirroring this inspector's compare.
  const onCompareRef = useRef(onCompare);
  onCompareRef.current = onCompare;
  useEffect(() => {
    onCompareRef.current?.({ sel: selId, base: baseSel, cmp: [...cmp] });
  }, [selId, baseSel, cmp]);

  // All node curves in one batched call — feeds the diff plot AND the edge
  // weights. Trees only change on completed gestures, so this stays cheap.
  useEffect(() => {
    const nodes = data.nodes;
    const t = window.setTimeout(() => {
      invoke<ChainCurvesResp>("chain_curves", { chains: nodes.map((n) => n.snap ?? []) })
        .then((r) =>
          setCurves({
            freqs: r.freqs,
            byId: new Map(
              nodes.map((n, k) => [n.id, planOf(r.curves[k])]),
            ),
          }),
        )
        .catch(() => {});
    }, 150);
    return () => window.clearTimeout(t);
  }, [data]);

  const selNodeId = selId != null && map.has(selId) ? selId : data.current;
  const selNode = map.get(selNodeId);
  const baseId =
    baseSel != null && map.has(baseSel) && baseSel !== selNodeId ? baseSel : selNode?.parent ?? null;
  const baseNode = baseId != null ? map.get(baseId) ?? null : null;
  const group = useMemo(
    () => [selNodeId, ...[...cmp].filter((id) => id !== selNodeId && map.has(id))],
    [selNodeId, cmp, map],
  );
  const multi = group.length >= 2;

  /** The audible difference id − base, at the levels comparing them plays. */
  const pairDiffOf = (id: number, base: number) => {
    const [a, b] = [curves?.byId.get(id), curves?.byId.get(base)];
    if (!a || !b) return null;
    const [pa, pb] = pairedAudible(a, b);
    return diffOf(pa, pb);
  };
  const madBetween = (i: number, j: number) => {
    const d = pairDiffOf(i, j);
    return d ? meanAbs(d) : null;
  };
  const edgeW = (child: number, parent: number) => {
    const mad = madBetween(child, parent);
    return mad == null ? 1.5 : 1.2 + Math.min(4.8, mad * 1.6);
  };

  const stopPreview = () => {
    if (previewing) {
      onPreviewRef.current(null);
      setPreviewing(null);
    }
  };

  // ---- drag-graft state: a node dragged onto another copies itself there ----
  const svgElRef = useRef<SVGSVGElement | null>(null);
  const dragStart = useRef<{ id: number; sx: number; sy: number } | null>(null);
  const suppressClick = useRef(false);
  const [ghost, setGhost] = useState<{ id: number; x: number; y: number; target: number | null } | null>(
    null,
  );

  const nodeClick = (e: React.MouseEvent, id: number) => {
    stopPreview();
    // Contender-pick mode (the Lab's A/B picker): a click PICKS the node —
    // nothing jumps, nothing mutates. Alt+click inspects without picking
    // (the same Alt = look-don't-touch convention as the EQ history).
    if (onPickNode) {
      setSelId(id);
      if (!e.altKey) onPickNode(id);
      return;
    }
    if (pickMode) {
      setBaseSel(id === selNodeId ? null : id);
      setPickMode(false);
      return;
    }
    if (e.ctrlKey) {
      setCmp((prev) => {
        const n = new Set(prev);
        if (n.has(id)) n.delete(id);
        else n.add(id);
        n.delete(selNodeId); // the selected node is an implicit member
        return n;
      });
      return;
    }
    setCmp(new Set());
    setEditingLabel(null);
    setSelId(id);
    if (!e.altKey) onJump(id);
  };

  const rows = useMemo(() => {
    const path = new Set<number>();
    let c: number | null | undefined = data.current;
    while (c != null) {
      path.add(c);
      c = map.get(c)?.parent;
    }
    const depth = new Map<number, number>();
    return [...map.keys()]
      .sort((a, b) => a - b)
      .map((id) => {
        const n = map.get(id)!;
        const d = n.parent == null ? 0 : (depth.get(n.parent) ?? 0) + 1;
        depth.set(id, d);
        return { id, label: n.label, ts: n.ts, depth: d, onPath: path.has(id), isCurrent: id === data.current };
      });
  }, [data, map]);

  const subCount = (id: number) => {
    let count = 0;
    const stack = [id];
    while (stack.length) {
      const n = stack.pop()!;
      count++;
      stack.push(...(map.get(n)?.children ?? []));
    }
    return count;
  };

  const requestDelete = (id: number) => {
    const count = subCount(id);
    if (count <= 1 || armed?.id === id) {
      onDelete(id);
      setArmed(null);
      return;
    }
    setArmed({ id, count });
    if (armedT.current != null) window.clearTimeout(armedT.current);
    armedT.current = window.setTimeout(() => setArmed(null), 3000);
  };

  // Wheel zoom, non-passive; the scroll correction lands after resize.
  useEffect(() => {
    const vp = vpRef.current;
    if (!vp) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const rect = vp.getBoundingClientRect();
      const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
      setZoom((z) => {
        const z2 = Math.max(0.3, Math.min(3, z * factor));
        if (z2 !== z) {
          pending.current = {
            ox: e.clientX - rect.left,
            oy: e.clientY - rect.top,
            sl: vp.scrollLeft,
            st: vp.scrollTop,
            prevZ: z,
          };
        }
        return z2;
      });
    };
    vp.addEventListener("wheel", onWheel, { passive: false });
    return () => vp.removeEventListener("wheel", onWheel);
  }, []);

  useLayoutEffect(() => {
    const p = pending.current;
    const vp = vpRef.current;
    if (!p || !vp) return;
    pending.current = null;
    const ratio = zoom / p.prevZ;
    vp.scrollLeft = (p.sl + p.ox) * ratio - p.ox;
    vp.scrollTop = (p.st + p.oy) * ratio - p.oy;
  }, [zoom]);

  useLayoutEffect(() => {
    const vp = vpRef.current;
    if (!vp) return;
    vp.scrollLeft = (vp.scrollWidth - vp.clientWidth) / 2;
    vp.scrollTop = 0;
  }, []);

  if (!map.has(0)) return null;

  const NODE_W = 130;
  const LEVEL_H = 130;
  const PAD = 90;
  let leaf = 0;
  const pos = new Map<number, { x: number; y: number }>();
  const assign = (id: number, depth: number): number => {
    const n = map.get(id)!;
    let x: number;
    if (n.children.length === 0) {
      x = leaf++ * NODE_W;
    } else {
      const xs = n.children.map((c) => assign(c, depth + 1));
      x = (Math.min(...xs) + Math.max(...xs)) / 2;
    }
    pos.set(id, { x, y: depth * LEVEL_H });
    return x;
  };
  assign(0, 0);
  const maxDepth = rows.reduce((m, r) => Math.max(m, r.depth), 0);
  const W = Math.max(Math.max(leaf, 1) * NODE_W + PAD * 2, 1400);
  const H = Math.max((maxDepth + 1) * LEVEL_H + PAD * 2, 900);
  const PADX = (W - Math.max(leaf - 1, 0) * NODE_W) / 2;

  // ---- inspector derivations ----
  const fmtWhenShort = (ts: number) =>
    new Date(ts).toLocaleString([], { dateStyle: "short", timeStyle: "short" });
  const selCurve = selNode ? curves?.byId.get(selNode.id) : null;
  const baseCurve = baseNode ? curves?.byId.get(baseNode.id) : null;

  let pairDiff: number[] | null = null;
  let faint: number[][] | undefined;
  if (!multi && selCurve && baseCurve) {
    const [a, b] = pairedAudible(selCurve, baseCurve);
    pairDiff = diffOf(a, b);
    // Context curves centered on their joint mean: shapes AND their relative
    // offset survive; absolute level (≈ the reference) is not the story here.
    const center = (a.reduce((s, x) => s + x, 0) + b.reduce((s, x) => s + x, 0)) / (a.length + b.length);
    faint = [a.map((x) => x - center), b.map((x) => x - center)];
  }
  const multiDiffs =
    multi && baseNode
      ? group.map((id, k) => ({
          id,
          color: CMP_COLORS[k % CMP_COLORS.length],
          dbs: pairDiffOf(id, baseNode.id),
        }))
      : [];
  const autoRange = (() => {
    const peaks = [
      ...(pairDiff && curves ? [peakFrom20(pairDiff, curves.freqs)] : []),
      ...multiDiffs.filter((d) => d.dbs && curves).map((d) => peakFrom20(d.dbs!, curves!.freqs)),
    ];
    const m = peaks.length ? Math.max(...peaks) : 0;
    // 33 = the "±30" chip, with the main graph's edge margin trick.
    return [3, 6, 12, 18, 33].find((r) => r >= m + 0.4) ?? 33;
  })();
  const range = diffScale === "auto" ? autoRange : diffScale;
  const par = !multi && selNode && baseNode ? diffChains(baseNode.snap ?? [], selNode.snap ?? []) : null;

  const commitLabel = () => {
    if (editingLabel == null || !selNode) return;
    const v = editingLabel.trim();
    if (v && v !== selNode.label) onEdit(selNode.id, { label: v });
    setEditingLabel(null);
  };
  const doPreview = (which: "node" | "base") => {
    const target = which === "node" ? selNode : baseNode;
    if (!target) return;
    if (previewing === which) {
      setPreviewing(null);
      onPreview(null);
    } else {
      setPreviewing(which);
      onPreview(target.snap ?? [], (which === "node" ? baseNode : selNode)?.snap ?? null);
    }
  };
  const copyNode = () => {
    const snap = selNode?.snap ?? [];
    if (!snap.length) return;
    navigator.clipboard?.writeText(snap.map(apoLine).join("\r\n")).catch(() => {});
    notify?.(`copied ${snap.length} filter${snap.length === 1 ? "" : "s"} as APO text`);
  };
  const pickDiffScale = (v: number | "auto") => {
    setDiffScale(v);
    storeDiffScale(v);
  };
  const scaleChips = (
    <div className="diff-scale">
      <span className={`scale-opt ${diffScale === "auto" ? "on" : ""}`} onClick={() => pickDiffScale("auto")}>
        auto
      </span>
      {DIFF_SCALES.map((s) => (
        <span
          key={s.v}
          className={`scale-opt ${diffScale === s.v ? "on" : ""}`}
          onClick={() => pickDiffScale(s.v)}
        >
          {s.label}
        </span>
      ))}
      <span className="spacer" />
      {onPopoutDiff && (
        <span
          className="row-act"
          title="pop the difference graph into its own window — stays live while you edit"
          onClick={onPopoutDiff}
        >
          ⇱
        </span>
      )}
    </div>
  );
  const baseLabel = baseNode
    ? baseSel == null || baseId === selNode?.parent
      ? `parent · #${baseId}`
      : `#${baseId} ${baseNode.label}`
    : "— (root)";

  // ---- drag-graft handlers (need pos/PADX/PAD, so they live after layout) ----
  const svgPt = (e: { clientX: number; clientY: number }) => {
    const el = svgElRef.current;
    if (!el) return { x: 0, y: 0 };
    const r = el.getBoundingClientRect(); // reflects the zoom transform
    return { x: (e.clientX - r.left) / zoom, y: (e.clientY - r.top) / zoom };
  };
  const nodeDown = (id: number) => (e: React.PointerEvent) => {
    // Delete glyphs keep their own click path — capturing would retarget it.
    if (e.button !== 0 || (e.target as Element).closest(".tree-del, .tree-confirm")) return;
    dragStart.current = { id, sx: e.clientX, sy: e.clientY };
    (e.currentTarget as Element).setPointerCapture(e.pointerId);
  };
  const dropTarget = (id: number, e: { clientX: number; clientY: number }) => {
    const p = svgPt(e);
    let target: number | null = null;
    let best = 48;
    pos.forEach((c, nid) => {
      if (nid === id) return;
      const dist = Math.hypot(c.x + PADX - p.x, c.y + PAD - p.y);
      if (dist < best) {
        best = dist;
        target = nid;
      }
    });
    return { target, p };
  };
  const nodeMove = (id: number) => (e: React.PointerEvent) => {
    const d = dragStart.current;
    if (!d || d.id !== id) return;
    if (!ghost && Math.hypot(e.clientX - d.sx, e.clientY - d.sy) < 6) return;
    const { target, p } = dropTarget(id, e);
    setGhost({ id, x: p.x, y: p.y, target });
  };
  const nodeUp = (id: number) => (e: React.PointerEvent) => {
    const d = dragStart.current;
    dragStart.current = null;
    setGhost(null);
    if (!d || d.id !== id) return;
    // Decide from the UP event itself — never from possibly-stale ghost state.
    if (Math.hypot(e.clientX - d.sx, e.clientY - d.sy) < 6) return; // a click; onClick handles it
    suppressClick.current = true;
    const { target } = dropTarget(id, e);
    if (target != null) onGraft?.(id, target);
  };

  return (
    <div
      className="hist-body"
      onPointerDownCapture={(e) => {
        // Click-away disarms a pending delete confirm.
        if (!(e.target as Element).closest(".tree-del, .tree-confirm")) setArmed(null);
      }}
    >
      <div className="hist-main">
      <div
        className="hist-viewport"
        ref={vpRef}
        onPointerDown={(e) => {
          if ((e.target as Element).closest(".tree-g")) return;
          const vp = vpRef.current;
          if (!vp) return;
          pan.current = { x: e.clientX, y: e.clientY, sl: vp.scrollLeft, st: vp.scrollTop };
          (e.currentTarget as Element).setPointerCapture(e.pointerId);
        }}
        onPointerMove={(e) => {
          const p = pan.current;
          const vp = vpRef.current;
          if (!p || !vp) return;
          vp.scrollLeft = p.sl - (e.clientX - p.x);
          vp.scrollTop = p.st - (e.clientY - p.y);
        }}
        onPointerUp={() => {
          pan.current = null;
        }}
      >
        <div className="hist-graph" style={{ width: W * zoom, height: H * zoom }}>
          <div className="hist-scale" style={{ transform: `scale(${zoom})`, width: W, height: H }}>
            <svg width={W} height={H} ref={svgElRef}>
              {rows.map((r) => {
                const n = map.get(r.id);
                if (!n || n.parent == null) return null;
                const p = pos.get(n.parent)!;
                const c = pos.get(r.id)!;
                const px = p.x + PADX;
                const py = p.y + PAD;
                const cxx = c.x + PADX;
                const cyy = c.y + PAD;
                // Edge thickness = mean |audible diff| across it: the tree's
                // shape shows where the big sonic moves happened.
                return (
                  <path
                    key={`e${r.id}`}
                    d={`M ${px} ${py + 26} C ${px} ${py + 70}, ${cxx} ${cyy - 70}, ${cxx} ${cyy - 26}`}
                    className={`hist-edge ${r.onPath ? "on" : ""}`}
                    style={{ strokeWidth: edgeW(r.id, n.parent) }}
                  />
                );
              })}
              {rows.map((r) => {
                const c = pos.get(r.id)!;
                const x = c.x + PADX;
                const y = c.y + PAD;
                const isArmed = armed?.id === r.id;
                const nodeR = r.isCurrent ? 28 : 24;
                const gi = group.indexOf(r.id);
                // Long (renamed) labels overflow the circle — truncate on the
                // canvas to what the circle actually fits (the current node is
                // larger); the full name lives on hover and in the inspector.
                const cap = r.isCurrent ? 12 : 9;
                const shortLabel = r.label.length > cap ? `${r.label.slice(0, cap - 1)}…` : r.label;
                const note = map.get(r.id)?.note;
                return (
                  <g
                    key={`n${r.id}`}
                    className={`tree-g ${r.onPath ? "on" : "off"}`}
                    onClick={(e) => {
                      if (suppressClick.current) {
                        suppressClick.current = false;
                        return;
                      }
                      nodeClick(e, r.id);
                    }}
                    onPointerDown={nodeDown(r.id)}
                    onPointerMove={nodeMove(r.id)}
                    onPointerUp={nodeUp(r.id)}
                  >
                    <circle cx={x} cy={y} r={44} fill="transparent" />
                    {!multi && r.id === selNodeId && (
                      <circle cx={x} cy={y} r={nodeR + 5} className="sel-ring" />
                    )}
                    {multi && gi >= 0 && (
                      <circle
                        cx={x}
                        cy={y}
                        r={nodeR + 5}
                        className="cmp-ring"
                        style={{ stroke: CMP_COLORS[gi % CMP_COLORS.length] }}
                      />
                    )}
                    {r.id === baseId && <circle cx={x} cy={y} r={nodeR + 9} className="base-ring" />}
                    <circle
                      cx={x}
                      cy={y}
                      r={nodeR}
                      className={`hist-node ${r.isCurrent ? "current" : ""} ${r.onPath ? "on" : ""}`}
                    />
                    <text x={x} y={y - 13} className={`tree-id ${r.isCurrent ? "inv" : ""}`}>
                      {`#${r.id}`}
                    </text>
                    {map.get(r.id)?.pinned && (
                      <text x={x - 26} y={y - 22} className="tree-pin">
                        ★
                      </text>
                    )}
                    <title>{note ? `${r.label} — ${note}` : r.label}</title>
                    <text x={x} y={y - 1} className={`tree-label ${r.isCurrent ? "inv" : ""}`}>
                      {shortLabel}
                    </text>
                    <text x={x} y={y + 11} className={`tree-time ${r.isCurrent ? "inv" : ""}`}>
                      {new Date(r.ts).toLocaleTimeString([], { timeStyle: "short" })}
                    </text>
                    {r.id !== 0 && !isArmed && (
                      <text
                        x={x + 26}
                        y={y - 22}
                        className="tree-del"
                        onClick={(e) => {
                          e.stopPropagation();
                          requestDelete(r.id);
                        }}
                      >
                        ×
                      </text>
                    )}
                    {isArmed && (
                      <g
                        className="tree-confirm"
                        onClick={(e) => {
                          e.stopPropagation();
                          requestDelete(r.id);
                        }}
                      >
                        <rect x={x - 52} y={y - 56} width={104} height={22} />
                        <text x={x} y={y - 41}>{`delete ${armed.count} steps?`}</text>
                      </g>
                    )}
                  </g>
                );
              })}
              {ghost && (
                <g className="graft-ghost">
                  {ghost.target != null &&
                    (() => {
                      const t = pos.get(ghost.target)!;
                      return <circle cx={t.x + PADX} cy={t.y + PAD} r={36} className="graft-target" />;
                    })()}
                  <circle cx={ghost.x} cy={ghost.y} r={20} className="graft-drag" />
                  <text x={ghost.x} y={ghost.y + 3} className="tree-label">
                    {`#${ghost.id}`}
                  </text>
                </g>
              )}
            </svg>
          </div>
        </div>
      </div>
      <div className="hist-hint mono">
        {pickMode
          ? "pick-mode: click the node to compare against · the chip cancels"
          : ghost
            ? ghost.target != null
              ? `drop: copy #${ghost.id} under #${ghost.target} as one step`
              : "drop on a node to copy this sound there as one clean step"
            : "click = jump (audible) · Alt+click = inspect silently · Ctrl+click = add to compare · drag node onto node = copy it there as one step · thicker edge = bigger sound change · scroll = zoom · × prunes"}
      </div>
      </div>

      <div className="hist-inspector">
        <span className="mono lab-label">{multi ? `NODE #${selNodeId} · +${group.length - 1} compared` : `NODE #${selNodeId}`}</span>
        <div className="insp-head">
          {editingLabel != null ? (
            <input
              className="rename-input"
              autoFocus
              value={editingLabel}
              onChange={(e) => setEditingLabel(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") commitLabel();
                if (e.key === "Escape") setEditingLabel(null);
              }}
              onBlur={commitLabel}
            />
          ) : (
            <span className="insp-name" title={selNode?.label}>
              {selNode?.label}
            </span>
          )}
          <span
            className="row-act"
            title="rename this step"
            onClick={() => setEditingLabel(selNode?.label ?? "")}
          >
            ✎
          </span>
          <span
            className={`insp-pin ${selNode?.pinned ? "on" : ""}`}
            title={selNode?.pinned ? "unpin" : "pin this node"}
            onClick={() => selNode && onEdit(selNode.id, { pinned: !selNode.pinned })}
          >
            ★
          </span>
        </div>
        <div className="mono dim-sm">
          {selNode ? `${fmtWhenShort(selNode.ts)} · ${(selNode.snap ?? []).length} filters` : ""}
        </div>
        <input
          key={`note-${selNodeId}`}
          className="insp-note"
          placeholder="add a note…"
          defaultValue={selNode?.note ?? ""}
          onKeyDown={(e) => {
            if (e.key === "Enter") (e.target as HTMLInputElement).blur();
          }}
          onBlur={(e) => {
            const v = e.target.value.trim();
            if (selNode && v !== (selNode.note ?? "")) onEdit(selNode.id, { note: v });
          }}
        />

        <div className="insp-vs">
          <span className="dim-sm">compared to</span>
          <span
            className={`hist-chip mono ${pickMode ? "picking" : ""}`}
            title="everything below — the graph, the changes, hearing, the blind test — is this node against the one named here. Click, then click any node on the tree to change it."
            onClick={() => setPickMode((p) => !p)}
          >
            {pickMode ? "click a node on the tree…" : baseLabel}
          </span>
          {baseSel != null && !pickMode && (
            <span className="row-act" title="back to comparing against the parent" onClick={() => setBaseSel(null)}>
              ↺
            </span>
          )}
        </div>

        {!multi && (
          <>
            {!baseNode && (
              <p className="dim-sm">
                the root has nothing before it — use the chip above to compare it to any node.
              </p>
            )}
            {baseNode && (
              <>
                {pairDiff && curves && (
                  <>
                    <DiffPlot
                      freqs={curves.freqs}
                      diffs={[{ dbs: pairDiff, color: "var(--ink)" }]}
                      faint={faint}
                      range={range}
                    />
                    <p className="dim-sm insp-cap">
                      {`how #${selNodeId} differs from #${baseId} — flat at 0 = they sound identical`}
                    </p>
                  </>
                )}
                {scaleChips}
                {par && (
                  <div className="diff-rows">
                    {par.rows.length === 0 && <span className="dim-sm">no parametric changes</span>}
                    {par.rows.map((row, k) => (
                      <DiffRowView key={k} row={row} />
                    ))}
                    {par.unchanged > 0 && (
                      <span className="dim-sm">{`${par.unchanged} filter${par.unchanged === 1 ? "" : "s"} unchanged`}</span>
                    )}
                  </div>
                )}
              </>
            )}
          </>
        )}

        {multi && (
          <>
            {!baseNode && (
              <p className="dim-sm">nothing to compare against — use the chip above to pick a node.</p>
            )}
            {baseNode && curves && (
              <>
                <DiffPlot
                  freqs={curves.freqs}
                  diffs={multiDiffs.filter((d) => d.dbs).map((d) => ({ dbs: d.dbs!, color: d.color }))}
                  range={range}
                />
                <p className="dim-sm insp-cap">{`each curve: how that node differs from #${baseId}`}</p>
                {scaleChips}
                <div className="diff-rows">
                  {multiDiffs.map((d) => {
                    const n = map.get(d.id)!;
                    return (
                      <div
                        key={d.id}
                        className={`legend-row ${d.id === selNodeId ? "sel" : ""}`}
                        onClick={() => setSelId(d.id)}
                      >
                        <span className="sw" style={{ background: d.color }} />
                        <span className="mono">{`#${d.id}`}</span>
                        <span className="legend-name">{n.label}</span>
                        <span className="spacer" />
                        {d.id !== selNodeId && (
                          <span
                            className="row-act"
                            onClick={(e) => {
                              e.stopPropagation();
                              setCmp((p) => {
                                const s = new Set(p);
                                s.delete(d.id);
                                return s;
                              });
                            }}
                          >
                            ×
                          </span>
                        )}
                      </div>
                    );
                  })}
                </div>
                <p className="dim-sm">Ctrl+click nodes on the tree to add or remove them.</p>
              </>
            )}
          </>
        )}

        <div className="insp-actions">
          <button
            className="primary"
            disabled={!baseNode}
            onClick={() => baseNode && selNode && onAbx(selNode.id, baseNode.id)}
            title="blind ABX test these two — find out if you can really hear the difference"
          >
            {baseNode ? `⚖ blind test #${selNodeId} vs #${baseId}` : "⚖ blind test"}
          </button>
        </div>
        <div className="insp-vs">
          <span className="dim-sm">hear</span>
          <div className="insp-ab mono">
            <span
              className={`insp-ab-side ${previewing === "node" ? "active" : ""} ${
                selNodeId === data.current && previewing !== "node" ? "disabled" : ""
              }`}
              title={
                selNodeId === data.current
                  ? `#${selNodeId} is what you're hearing already`
                  : `hear #${selNodeId} without moving to it — click again to go back`
              }
              onClick={() => {
                if (selNodeId !== data.current || previewing === "node") doPreview("node");
              }}
            >
              {`#${selNodeId}`}
            </span>
            <span
              className={`insp-ab-side ${previewing === "base" ? "active" : ""} ${!baseNode ? "disabled" : ""}`}
              title={
                baseNode
                  ? `hear #${baseId} without moving to it — click again to go back`
                  : "nothing to compare against yet"
              }
              onClick={() => baseNode && doPreview("base")}
            >
              {baseNode ? `#${baseId}` : "—"}
            </span>
          </div>
          {previewing && <span className="dim-sm">click again to go back</span>}
        </div>
        <div className="insp-actions">
          <button
            onClick={() => selNode && onPromote(selNode.id)}
            disabled={!(selNode?.snap ?? []).length}
            title="save this node's chain as a new preset in the preset menu"
          >
            save as preset
          </button>
          <button
            onClick={copyNode}
            disabled={!(selNode?.snap ?? []).length}
            title="copy this node's filters to the clipboard as APO text"
          >
            copy APO
          </button>
        </div>
      </div>
    </div>
  );
}

/** The FFT pane (artboard): instantaneous spectrum at the playhead with the
 *  EQ curve overlaid and boost/cut shading — shows where the EQ acts on what
 *  is playing right now. Never claims audibility. */
function FftView({
  trackId,
  posS,
  eq,
}: {
  trackId: number;
  posS: number;
  eq: { freqs: number[]; sumDb: number[]; preampDb: number } | null;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [spectrum, setSpectrum] = useState<number[] | null>(null);
  const [cur, setCur] = useState<{ x: number; y: number } | null>(null);
  const [resizeTick, setResizeTick] = useState(0);
  const themeTick = useThemeTick();
  const busy = useRef(false);
  useEffect(() => {
    const cv = canvasRef.current;
    if (!cv || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => setResizeTick((t) => t + 1));
    ro.observe(cv);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    if (busy.current) return;
    busy.current = true;
    invoke<number[]>("track_fft", { id: trackId, tS: posS, points: 240 })
      .then(setSpectrum)
      .catch(() => {})
      .finally(() => {
        busy.current = false;
      });
  }, [trackId, posS]);

  useEffect(() => {
    const cv = canvasRef.current;
    if (!cv) return;
    const dpr = window.devicePixelRatio || 1;
    const w = cv.clientWidth;
    const h = cv.clientHeight;
    if (cv.width !== Math.round(w * dpr)) cv.width = Math.round(w * dpr);
    if (cv.height !== Math.round(h * dpr)) cv.height = Math.round(h * dpr);
    const ctx = cv.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    const xOfF = (f: number) =>
      ((Math.log10(f) - Math.log10(20)) / (Math.log10(20000) - Math.log10(20))) * w;
    // frequency grid
    ctx.strokeStyle = tok("--grid");
    ctx.font = "9px 'IBM Plex Mono', monospace";
    for (const f of [100, 1000, 10000]) {
      const x = xOfF(f);
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, h);
      ctx.stroke();
      ctx.fillStyle = tok("--dim");
      ctx.fillText(f >= 1000 ? `${f / 1000}k` : `${f}`, x + 3, h - 4);
    }
    // spectrum: filled gray, −90..−10 dB mapped to the pane
    if (spectrum) {
      const yOfDb = (db: number) => h - ((db + 90) / 80) * (h - 14);
      ctx.beginPath();
      spectrum.forEach((db, i) => {
        const x = (i / (spectrum.length - 1)) * w;
        const y = yOfDb(db);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      });
      ctx.strokeStyle = tok("--ink-2");
      ctx.lineWidth = 1.2;
      ctx.stroke();
      ctx.lineTo(w, h);
      ctx.lineTo(0, h);
      ctx.closePath();
      ctx.fillStyle = tokA("--ink-2", 0.25);
      ctx.fill();
      ctx.lineWidth = 1;
    }
    // the EQ overlay: dashed 0-line, curve, boost/cut shading (artboard)
    if (eq && eq.freqs.length) {
      const zeroY = h * 0.3;
      const pxPerDb = 3.0;
      const yOfGain = (g: number) => zeroY - g * pxPerDb;
      ctx.strokeStyle = tok("--line-mid");
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(0, zeroY);
      ctx.lineTo(w, zeroY);
      ctx.stroke();
      ctx.setLineDash([]);
      const gains = eq.freqs.map((f, i) => ({ x: xOfF(f), g: eq.sumDb[i] - eq.preampDb }));
      // shading between the curve and 0: orange above, blue below
      for (const on of [true, false]) {
        ctx.beginPath();
        ctx.moveTo(gains[0].x, zeroY);
        for (const p of gains) {
          const y = on ? Math.min(yOfGain(p.g), zeroY) : Math.max(yOfGain(p.g), zeroY);
          ctx.lineTo(p.x, y);
        }
        ctx.lineTo(gains[gains.length - 1].x, zeroY);
        ctx.closePath();
        ctx.fillStyle = on ? tok("--boost-wash") : tok("--cut-wash");
        ctx.fill();
      }
      ctx.beginPath();
      gains.forEach((p, i) => {
        if (i === 0) ctx.moveTo(p.x, yOfGain(p.g));
        else ctx.lineTo(p.x, yOfGain(p.g));
      });
      ctx.strokeStyle = tokA("--boost", 0.75);
      ctx.lineWidth = 1.6;
      ctx.stroke();
      ctx.lineWidth = 1;
    }
    // legend
    ctx.fillStyle = tok("--dim");
    ctx.font = "9.5px 'IBM Plex Mono', monospace";
    const legend = "FFT at playhead · — your EQ · ▮▮ where it boosts/cuts";
    ctx.fillText(legend, w - ctx.measureText(legend).width - 8, 12);

    // cursor readout: frequency + level under the pointer, and the signal's
    // actual dB at that frequency.
    if (cur && cur.x >= 0 && cur.x <= w) {
      const f = 10 ** (Math.log10(20) + (cur.x / w) * (Math.log10(20000) - Math.log10(20)));
      const curDb = ((h - cur.y) / (h - 14)) * 80 - 90;
      let sig = "";
      if (spectrum) {
        const i = Math.min(
          Math.max(Math.round((cur.x / w) * (spectrum.length - 1)), 0),
          spectrum.length - 1,
        );
        sig = ` · signal ${spectrum[i].toFixed(1)} dB`;
      }
      const label = `${fmtHz(f)}Hz · ${curDb.toFixed(1)} dB${sig}`;
      ctx.font = "10px 'IBM Plex Mono', monospace";
      const tw = ctx.measureText(label).width;
      ctx.fillStyle = tokA("--paper", 0.92);
      ctx.fillRect(6, 4, tw + 10, 15);
      ctx.strokeStyle = tok("--line-mid");
      ctx.strokeRect(5.5, 3.5, tw + 11, 16);
      ctx.fillStyle = tok("--ink-2");
      ctx.fillText(label, 11, 15);
    }
  }, [spectrum, eq, cur, resizeTick, themeTick]);

  return (
    <canvas
      ref={canvasRef}
      className="fft-pane"
      onPointerMove={(e) => {
        const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
        setCur({ x: e.clientX - rect.left, y: e.clientY - rect.top });
      }}
      onPointerLeave={() => setCur(null)}
    />
  );
}

/** The pop-out window: renders the shared tree, fed by the main window over events. */
function PopoutHistory() {
  const [data, setData] = useState<HistTreeData | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);

  const handleKey = (e: { ctrlKey: boolean; shiftKey: boolean; key: string; preventDefault: () => void }) => {
    const k = e.key.toLowerCase();
    if (e.ctrlKey && !e.shiftKey && k === "z") {
      e.preventDefault();
      emitTo("main", "hist-cmd", { type: "undo", id: 0 });
    } else if ((e.ctrlKey && k === "y") || (e.ctrlKey && e.shiftKey && k === "z")) {
      e.preventDefault();
      emitTo("main", "hist-cmd", { type: "redo", id: 0 });
    }
  };

  // Trampoline (dev law, Q-20) for the document-level key listener.
  const keyRef = useRef(handleKey);
  keyRef.current = handleKey;

  useEffect(() => {
    // Hello only after the listener is live — a race leaves the reply unheard.
    // `alive` = post-unmount setState hygiene (the unlisten promise is async).
    let alive = true;
    const un = listen<HistTreeData>("hist-sync", (e) => {
      if (alive) setData(e.payload);
    });
    un.then(() => emitTo("main", "hist-hello", {}));
    const onKey = (e: KeyboardEvent) => keyRef.current(e);
    // Capture phase + document: maximum chance of delivery in a secondary webview.
    document.addEventListener("keydown", onKey, true);
    const grabFocus = () => rootRef.current?.focus();
    window.addEventListener("focus", grabFocus);
    grabFocus();
    return () => {
      alive = false;
      un.then((f) => f());
      document.removeEventListener("keydown", onKey, true);
      window.removeEventListener("focus", grabFocus);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return (
    <div
      className="hist-panel full"
      ref={rootRef}
      tabIndex={0}
      onKeyDown={handleKey}
      onPointerDown={(e) => {
        // Keyboard reclaim — but never mid-node-press: stealing focus while a
        // drag-graft is starting can disturb its pointer capture.
        if (!(e.target as Element).closest(".tree-g")) rootRef.current?.focus();
      }}
      style={{ outline: "none" }}
    >
      <div className="hist-head">
        <span className="mono hist-title">{`HISTORY${data?.name ? ` — ${data.name}` : ""}`}</span>
        <span className="spacer" />
        <button
          onClick={() => emitTo("main", "hist-cmd", { type: "import", id: 0 })}
          title="load a history file — its tree replaces this one and you land on its current node"
        >
          import
        </button>
        <button
          onClick={() => emitTo("main", "hist-cmd", { type: "export", id: 0 })}
          title="save this tree (with every branch and snapshot) as a shareable file"
        >
          export
        </button>
        <span className="mono dim-sm">live-synced with the main window</span>
      </div>
      {data ? (
        <HistoryTree
          data={data}
          onJump={(id) => emitTo("main", "hist-cmd", { type: "jump", id })}
          onDelete={(id) => emitTo("main", "hist-cmd", { type: "del", id })}
          onEdit={(id, patch) => emitTo("main", "hist-cmd", { type: "edit", id, patch })}
          onPreview={(snap, partner) =>
            emitTo("main", "hist-cmd", { type: snap ? "preview" : "restore", id: 0, snap, partner })
          }
          onAbx={(a, b) => emitTo("main", "hist-cmd", { type: "abx", id: a, base: b })}
          onPromote={(id) => emitTo("main", "hist-cmd", { type: "promote", id })}
          onCompare={(spec) => emitTo("main", "hist-cmd", { type: "compare", id: 0, spec })}
          onPopoutDiff={() => emitTo("main", "hist-cmd", { type: "popdiff", id: 0 })}
          onGraft={(id, onto) => emitTo("main", "hist-cmd", { type: "graft", id, base: onto })}
        />
      ) : (
        <p className="dim-sm" style={{ padding: 20 }}>
          waiting for the main window…
        </p>
      )}
    </div>
  );
}

/** Satellite scopes feed themselves: transport orientation via track_status,
 *  then the broadcast track-state/track-pos events. Commands (seek, fft,
 *  spectrogram) invoke Rust directly — no main-window routing needed. */
function useTrackFeed() {
  const [sess, setSess] = useState<{ id: number; durationS: number } | null>(null);
  const [pos, setPos] = useState({ posS: 0, paused: false });
  useEffect(() => {
    invoke<{
      active: boolean;
      trackId: number | null;
      paused: boolean;
      posS: number;
      durationS: number;
    }>("track_status")
      .then((s) => {
        if (s.active && s.trackId != null) {
          setSess({ id: s.trackId, durationS: s.durationS });
          setPos({ posS: s.posS, paused: s.paused });
        }
      })
      .catch(() => {});
    const u1 = listen<Record<string, unknown>>("track-state", (e) => {
      const p = e.payload;
      if (p.event === "started") {
        setSess({ id: p.trackId as number, durationS: p.durationS as number });
      } else if (p.event === "ended") {
        setSess(null);
      }
    });
    const u2 = listen<{ posS: number; paused: boolean }>("track-pos", (e) =>
      setPos({ posS: e.payload.posS, paused: e.payload.paused }),
    );
    return () => {
      u1.then((f) => f());
      u2.then((f) => f());
    };
  }, []);
  return { sess, pos };
}

type RoomState = {
  tcDec: number;
  specOn: boolean;
  waveOn: boolean;
  fftOn: boolean;
  specWin: number;
  specFloor: number;
  specLinear: boolean;
  mode: "bypass" | "eq";
  scrubTau: number;
  scrubMax: number;
};

/**
 * The Clip Studio ⚙ menu, satellite edition: the SAME menu as the main
 * window, but the state has one owner — main feeds it over "room-state" and
 * every change goes back over "room-cmd". Typed input works here (Q-20
 * refinement: focused inputs get keys; only document-level handlers don't).
 */
function ScopeRoomMenu() {
  const [open, setOpen] = useState(false);
  const [st, setSt] = useState<RoomState | null>(null);
  useEffect(() => {
    const un = listen<RoomState>("room-state", (e) => setSt(e.payload));
    emit("scope-hello", "room-menu");
    return () => {
      un.then((f) => f());
    };
  }, []);
  const cmd = (key: string, value: number | string) => emit("room-cmd", { key, value });
  return (
    <span style={{ position: "relative" }}>
      <span
        className="row-act"
        title="Clip Studio view settings — shared with the main window"
        onClick={() => setOpen((o) => !o)}
      >
        ⚙
      </span>
      {open && st && (
        <div className="preset-menu device-menu room-menu">
          <span className="mono lab-label">CLIP STUDIO VIEW</span>
          <div className="room-row">
            <span
              className="room-key"
              title="One-click view setups. Melody: 8k window, spectrogram solo, log axis, ~1 ms view at the playhead — the harmonics become live pitch lines that ride the melody as it plays. Standard: all scopes, 2k window, whole track."
            >
              View preset
            </span>
            <div className="seg seg-sm">
              <span className="seg-opt" onClick={() => cmd("viewpreset", "melody")}>
                Melody
              </span>
              <span className="seg-opt" onClick={() => cmd("viewpreset", "standard")}>
                Standard
              </span>
            </div>
          </div>
          <div className="room-row">
            <span className="room-key">Timecode decimals</span>
            <div className="seg seg-sm">
              {[1, 2, 3].map((v) => (
                <span
                  key={v}
                  className={`seg-opt ${st.tcDec === v ? "on" : ""}`}
                  onClick={() => cmd("tcdec", v)}
                >
                  {`.${"0".repeat(v)}`}
                </span>
              ))}
            </div>
          </div>
          <div className="room-row">
            <span className="room-key">Scopes</span>
            <div className="is-tags">
              {(
                [
                  ["spec", "Spec", st.specOn],
                  ["wave", "Wave", st.waveOn],
                  ["fft", "FFT", st.fftOn],
                ] as const
              ).map(([k, label, on]) => (
                <span
                  key={k}
                  className={`scale-opt ${on ? "on" : ""}`}
                  onClick={() => cmd("scope", k)}
                >
                  {label}
                </span>
              ))}
            </div>
          </div>
          <div className="room-row">
            <span
              className="room-key"
              title="FFT window: smaller = sharper in time (transients, rhythm), bigger = sharper in frequency (tones, harmonics). 256 ≈ 5 ms slices; 8k ≈ 170 ms."
            >
              Spectrogram window
            </span>
            <div className="seg seg-sm">
              {(
                [
                  [256, "256"],
                  [512, "512"],
                  [1024, "1k"],
                  [2048, "2k"],
                  [4096, "4k"],
                  [8192, "8k"],
                ] as const
              ).map(([v, label]) => (
                <span
                  key={v}
                  className={`seg-opt ${st.specWin === v ? "on" : ""}`}
                  onClick={() => cmd("specwin", v)}
                >
                  {label}
                </span>
              ))}
            </div>
          </div>
          <div className="room-row">
            <span
              className="room-key"
              title="Log matches hearing (octaves get equal space). Linear gives every Hz equal space — harmonic stacks read as evenly spaced lines, and the treble half isn't squeezed."
            >
              Spectrogram axis
            </span>
            <div className="seg seg-sm">
              <span
                className={`seg-opt ${!st.specLinear ? "on" : ""}`}
                onClick={() => cmd("speclinear", 0)}
              >
                Log
              </span>
              <span
                className={`seg-opt ${st.specLinear ? "on" : ""}`}
                onClick={() => cmd("speclinear", 1)}
              >
                Linear
              </span>
            </div>
          </div>
          <div className="room-row">
            <span className="room-key">Spectrogram floor</span>
            <div className="seg seg-sm">
              {(
                [
                  [-70, "hot"],
                  [-90, "normal"],
                  [-110, "deep"],
                ] as const
              ).map(([v, label]) => (
                <span
                  key={v}
                  className={`seg-opt ${st.specFloor === v ? "on" : ""}`}
                  onClick={() => cmd("specfloor", v)}
                >
                  {label}
                </span>
              ))}
            </div>
          </div>
          <div className="room-row">
            <span
              className="room-key"
              title="How held-C chases your cursor. Chase is its reaction time — every chase interval it closes ~63% of the remaining gap to the mouse (smaller = tighter to your hand, larger = smoother tape-like glide). Max caps how fast it may play while catching up, in multiples of real time. Defaults: 60 ms · 8×."
            >
              Scrub feel
            </span>
            <div className="trials-ctl">
              <GenNum
                value={st.scrubTau}
                min={5}
                max={1000}
                unit="ms chase"
                onCommit={(v) => cmd("scrubtau", v)}
              />
              <GenNum
                value={st.scrubMax}
                min={0.5}
                max={64}
                unit="× max"
                onCommit={(v) => cmd("scrubmax", v)}
              />
            </div>
          </div>
          <div className="room-row">
            <span className="room-key">Play method</span>
            <div className="seg seg-sm">
              <span
                className={`seg-opt ${st.mode === "bypass" ? "on" : ""}`}
                onClick={() => cmd("mode", "bypass")}
                title="Curation: the track itself — exclusive device, no EQ, level-matched toward the reference. Takes effect on the next play."
              >
                Bypass
              </span>
              <span
                className={`seg-opt ${st.mode === "eq" ? "on" : ""}`}
                onClick={() => cmd("mode", "eq")}
                title="A regular player: the normal shared path — your EQ and the level-matched A/B apply like for any stream. Takes effect on the next play."
              >
                Through EQ
              </span>
            </div>
          </div>
        </div>
      )}
    </span>
  );
}

/** The spectrogram in its own window — zoom/pan/seek, fed by broadcasts. */
function PopoutScopeSpec() {
  const { sess, pos } = useTrackFeed();
  const [spec, setSpec] = useState<SpecData | null>(null);
  const posRef = useRef(pos);
  posRef.current = pos;
  // The I/O region lives in the main window's state — it broadcasts changes
  // and answers our hello with the current value (satellite law: same view
  // everywhere).
  const [region, setRegion] = useState<{ a: number; b: number } | null>(null);
  useEffect(() => {
    const un = listen<{ a: number; b: number } | null>("io-region", (e) =>
      setRegion(e.payload ?? null),
    );
    emit("scope-hello", "scope-spec");
    return () => {
      un.then((f) => f());
    };
  }, []);
  // C arrives as a forwarded OS shortcut with press/release (Q-20 law):
  // held C = scrub mode, same semantics as the main window.
  const hover = useRef<number | null>(null);
  const scrub = useRef(false);
  useEffect(() => {
    const un = listen<{ key: string; state: string }>("scope-key", (e) => {
      const p = e.payload;
      if (p.key !== "c") return;
      if (p.state === "down") {
        if (scrub.current || hover.current == null) return;
        scrub.current = true;
        invoke("track_scrub", { on: true }).catch(() => {});
        invoke("track_seek", { seconds: hover.current }).catch(() => {});
      } else {
        if (!scrub.current) return;
        scrub.current = false;
        invoke("track_scrub", { on: false }).catch(() => {});
      }
    });
    return () => {
      un.then((f) => f());
    };
  }, []);
  // Spectrogram parameters: seeded from localStorage (same origin), kept
  // live by the main window's "spec-params" broadcasts (localStorage changes
  // don't notify other webviews).
  const [specParams, setSpecParams] = useState(() => {
    const lsN = (key: string, dflt: number) => {
      try {
        const v = Number(localStorage.getItem(key));
        return Number.isFinite(v) && v !== 0 ? v : dflt;
      } catch {
        return dflt;
      }
    };
    let linear = false;
    try {
      linear = localStorage.getItem("fletcher.speclinear") === "1";
    } catch {
      /* default */
    }
    return { win: lsN("fletcher.specwin", 2048), floor: lsN("fletcher.specfloor", -90), linear };
  });
  useEffect(() => {
    const un = listen<{ win: number; floor: number; linear: boolean }>("spec-params", (e) =>
      setSpecParams({ win: e.payload.win, floor: e.payload.floor, linear: !!e.payload.linear }),
    );
    return () => {
      un.then((f) => f());
    };
  }, []);
  useEffect(() => {
    setSpec(null);
    if (!sess) return;
    let alive = true;
    invoke<SpecData>("track_spectrogram", {
      id: sess.id,
      win: specParams.win,
      floorDb: specParams.floor,
      linear: specParams.linear,
    })
      .then((s) => {
        if (alive) setSpec(s);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sess?.id, specParams.win, specParams.floor, specParams.linear]);
  return (
    <div className="hist-panel full scope-window">
      <div className="hist-head">
        <span className="mono hist-title">SPECTROGRAM</span>
        <span className="spacer" />
        <span className="mono dim-sm">live · click = seek · scroll = zoom · drag = pan</span>
        <ScopeRoomMenu />
      </div>
      {sess ? (
        <div className="scope-body">
          <TimelineView
            trackId={sess.id}
            durationS={sess.durationS}
            posS={pos.posS}
            onSeek={(s) => invoke("track_seek", { seconds: s }).catch(() => {})}
            onHover={(t) => {
              hover.current = t;
              if (t != null && scrub.current) {
                invoke("track_seek", { seconds: t }).catch(() => {});
              }
            }}
            region={region}
            spec={spec}
            showSpec
            showWave={false}
            syncKey="scope-spec"
          />
        </div>
      ) : (
        <p className="dim-sm" style={{ padding: 20 }}>
          no track playing — start one in Clip Studio
        </p>
      )}
    </div>
  );
}

/** The FFT pane in its own window — spectrum at the playhead + the live EQ. */
function PopoutScopeFft() {
  const { sess, pos } = useTrackFeed();
  const [eq, setEq] = useState<{ freqs: number[]; sumDb: number[]; preampDb: number } | null>(null);
  useEffect(() => {
    // The ear the main window edits (Q-28): it keeps it in localStorage,
    // which this window shares, and a `storage` event says when it changes.
    const activeEar = (): Ear => {
      try {
        return localStorage.getItem("fletcher.ear") === "right" ? "right" : "left";
      } catch {
        return "left";
      }
    };
    const load = () =>
      invoke<EqState>("eq_state")
        .then((s) => {
          const p = projectEar(s, activeEar());
          setEq({ freqs: p.freqs, sumDb: p.sumDb, preampDb: p.preampDb });
        })
        .catch(() => {});
    load();
    const u = listen("apo-config-changed", load);
    const onStorage = (e: StorageEvent) => {
      if (e.key === "fletcher.ear") load();
    };
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener("storage", onStorage);
      u.then((f) => f());
    };
  }, []);
  return (
    <div className="hist-panel full scope-window">
      <div className="hist-head">
        <span className="mono hist-title">FFT</span>
        <span className="spacer" />
        <span className="mono dim-sm">spectrum at the playhead · your EQ overlaid</span>
        <ScopeRoomMenu />
      </div>
      {sess ? (
        <div className="scope-body">
          <FftView trackId={sess.id} posS={pos.posS} eq={eq} />
        </div>
      ) : (
        <p className="dim-sm" style={{ padding: 20 }}>
          no track playing — start one in Clip Studio
        </p>
      )}
    </div>
  );
}

// What the difference pop-out mirrors: the compared nodes, resolved by the
// main window against the live tree (so it keeps tracking as the tree grows).
type DiffSync = {
  base: { id: number; label: string; snap: ChainSnap } | null;
  series: { id: number; label: string; color: string; snap: ChainSnap }[];
};

const DIFF_SCALES = [
  { label: "±3", v: 3 },
  { label: "±6", v: 6 },
  { label: "±12", v: 12 },
  { label: "±18", v: 18 },
  { label: "±30", v: 33 }, // main-graph margin trick: a ±30 curve isn't pinned to the edge
];

const loadDiffScale = (): number | "auto" => {
  try {
    const s = localStorage.getItem("fletcher.diffscale");
    return s === null || s === "auto" ? "auto" : Number(s);
  } catch {
    return "auto";
  }
};
const storeDiffScale = (v: number | "auto") => {
  try {
    localStorage.setItem("fletcher.diffscale", String(v));
  } catch {
    /* per-viewer nicety only */
  }
};

/** The difference-graph pop-out: mirrors whichever history inspector the user
 *  last touched and keeps tracking the live tree. With the default compare
 *  (current node vs its parent) it continuously shows "what did my last
 *  gesture change" while sculpting. */
function PopoutDiff() {
  const [sync, setSync] = useState<DiffSync | null>(null);
  const [curves, setCurves] = useState<{ freqs: number[]; plans: CurvePlan[] } | null>(null);
  const [scale, setScale] = useState<number | "auto">(loadDiffScale);

  useEffect(() => {
    // Say hello only AFTER the listener is registered — the reply is a one-shot
    // (re-emits only happen on tree changes), so a race here means a window
    // that sits on "waiting" forever.
    let un: (() => void) | undefined;
    let gone = false;
    listen<DiffSync>("diff-sync", (e) => {
      if (!gone) setSync(e.payload);
    }).then((f) => {
      if (gone) {
        f();
        return;
      }
      un = f;
      emitTo("main", "diff-hello", {});
    });
    return () => {
      gone = true;
      un?.();
    };
  }, []);

  useEffect(() => {
    if (!sync?.base) {
      setCurves(null);
      return;
    }
    const chains = [sync.base.snap, ...sync.series.map((s) => s.snap)];
    const t = window.setTimeout(() => {
      invoke<ChainCurvesResp>("chain_curves", { chains })
        .then((r) =>
          setCurves({ freqs: r.freqs, plans: r.curves.map(planOf) }),
        )
        .catch(() => {});
    }, 100);
    return () => window.clearTimeout(t);
  }, [sync]);

  const diffs =
    sync && curves
      ? sync.series.map((s, k) => ({
          // Each series vs the base at the levels comparing THEM plays (R6).
          dbs: diffOf(...pairedAudible(curves.plans[k + 1], curves.plans[0])),
          color: sync.series.length === 1 ? "var(--ink)" : s.color,
        }))
      : [];
  const faint =
    sync && curves && sync.series.length === 1
      ? (() => {
          const [a, b] = pairedAudible(curves.plans[1], curves.plans[0]);
          const center =
            (a.reduce((s, x) => s + x, 0) + b.reduce((s, x) => s + x, 0)) / (a.length + b.length);
          return [a.map((x) => x - center), b.map((x) => x - center)];
        })()
      : undefined;
  const autoR = (() => {
    const peaks = curves ? diffs.map((d) => peakFrom20(d.dbs, curves.freqs)) : [];
    const m = peaks.length ? Math.max(...peaks) : 0;
    return [3, 6, 12, 18, 33].find((r) => r >= m + 0.4) ?? 33;
  })();
  const range = scale === "auto" ? autoR : scale;
  const pick = (v: number | "auto") => {
    setScale(v);
    storeDiffScale(v);
  };

  return (
    <div className="hist-panel full">
      <div className="hist-head">
        <span className="mono hist-title">DIFFERENCE</span>
        {sync?.base && sync.series.length === 1 && (
          <span className="mono dim-sm">
            {`#${sync.series[0].id} ${sync.series[0].label} vs #${sync.base.id} ${sync.base.label}`}
          </span>
        )}
        <span className="spacer" />
        <span className="mono dim-sm">live-synced · flat at 0 = they sound identical</span>
      </div>
      {sync?.base && curves ? (
        <div className="diff-win-body">
          <DiffPlot freqs={curves.freqs} diffs={diffs} faint={faint} range={range} w={760} h={420} />
          <div className="diff-scale">
            <span className={`scale-opt ${scale === "auto" ? "on" : ""}`} onClick={() => pick("auto")}>
              auto
            </span>
            {DIFF_SCALES.map((s) => (
              <span key={s.v} className={`scale-opt ${scale === s.v ? "on" : ""}`} onClick={() => pick(s.v)}>
                {s.label}
              </span>
            ))}
          </div>
          {sync.series.length > 1 && (
            <div className="diff-rows">
              {sync.series.map((s) => (
                <div key={s.id} className="legend-row">
                  <span className="sw" style={{ background: s.color }} />
                  <span className="mono">{`#${s.id}`}</span>
                  <span className="legend-name">{s.label}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      ) : (
        <p className="dim-sm" style={{ padding: 20 }}>
          {sync && !sync.base
            ? "nothing to compare — the current node is the root"
            : "waiting for the main window…"}
        </p>
      )}
    </div>
  );
}

type PresetsState = { presets: string[]; active: string | null };
type AbInfo = {
  side: string;
  levelDb: number;
  shortfallDb: number;
  matched: boolean;
  /** The last flip was measured on the Clip Studio song (ADR-0016). */
  measured: boolean;
};
type Device = {
  id: string;
  name: string;
  isDefault: boolean;
  apo: ApoOnDevice;
  /** Loads whenever this device becomes the default (#7). */
  preset: string | null;
  /** This device's switch hotkey (#10), kept while off. */
  hotkey: string | null;
  hotkeyOn: boolean;
  /** The headphone on this output: its measurement (ADR-0021). */
  headphone: HeadphoneBinding | null;
};
type UpdateStatus = {
  current: string;
  available: { version: string; notes: string | null; date: string | null } | null;
  /** False in dev builds, which an installer can't replace. */
  canInstall: boolean;
};

type AbxState = {
  active: boolean;
  aName: string;
  bName?: string;
  planned: number;
  answered: number;
  audition: string;
  levelMatched?: boolean;
  runningCorrect: number | null;
  /** Unified trial engine fields (absent from nothing new — always sent). */
  protocol?: "abx" | "pref";
  material?: "system" | "clips";
  adaptive?: boolean;
  clipName?: string;
  trackTitle?: string;
  clipIndex?: number;
  clipCount?: number;
  batteryName?: string;
  suspended?: boolean;
};

type SetupCheck = { status: "ok" | "warn" | "fail" | "info"; title: string; detail: string };
type PathResult = {
  verdict: "post-mix" | "pre-mix" | "none" | "unmeasured";
  postDropDb: number | null;
  preDropDb: number | null;
  detail: string;
};

type SettingsState = {
  referenceDb: number;
  preampTrimDb: number;
  /** Attenuation from lines Fletcher doesn't own — explainable, not editable. */
  foreignPreampDb: number;
  trimMinDb: number;
  trimMaxDb: number;
  levelMatching: boolean;
  /** "Edit each ear separately" (Q-28). */
  perEar: boolean;
  apoInstallPath: string | null;
  apoConfigPath: string | null;
};
type AbxTrial = {
  xWasA: boolean;
  answeredA: boolean;
  correct: boolean;
  clipId?: number;
  clipName?: string;
  trackId?: number;
};
type AbxResult = {
  id: string;
  aName: string;
  // Sessions recorded before node-vs-node ABX lack these; B was always Flat.
  bName?: string;
  aChain?: ChainSnap;
  bChain?: ChainSnap;
  /** The right ears of split contenders (ADR-0017); absent = one chain for both. */
  aChainRight?: ChainSnap;
  bChainRight?: ChainSnap;
  referenceDb?: number;
  levelMatched?: boolean;
  trials: number;
  /** ABX records; preference records carry preferredA/pValueTwoSided instead. */
  correct?: number;
  pValue?: number;
  preferredA?: number;
  pValueTwoSided?: number;
  protocol?: "abx" | "pref";
  material?: {
    kind: string;
    batteryId?: number | null;
    batteryName?: string | null;
    clipIds?: number[];
    trackIds?: number[];
  };
  stopRule?: { kind: string; planned?: number; maxTrials?: number };
  sequential?: boolean;
  decision?: "difference" | "noDifference" | "cap";
  finishedEarly?: boolean;
  statsViewed: number[];
  log: AbxTrial[];
  startedMs: number;
};

/** A blind-test contender: what plays as A or as B. */
type Contender =
  | { kind: "active" }
  | { kind: "flat" }
  | { kind: "preset"; name: string }
  | { kind: "node"; id: number }
  /** A node picked from any preset's history — chain captured at pick time. */
  | { kind: "picked"; name: string; chain: ChainSnap };

// ---- the mic-free hearing profile (Q-19 / ADR-0013) ----
type HpBandRec = {
  loHz: number;
  hiHz: number;
  centerHz: number;
  pseDb: number | null;
  uncertaintyDb: number | null;
  disagreementDb: number | null;
  pseBoundDb: number | null;
  end: string[];
  trials: number;
};
type ProfileRecord = {
  id: string;
  headphone: string;
  startedMs: number;
  finished: boolean;
  anchor: { centerHz: number; acceptedRmsDbfs: number | null };
  bands: HpBandRec[];
  catch: {
    lapse: { total: number; missed: number };
    order: { total: number; choseSecond: number };
  };
  lowReliability: boolean;
  presentations: number;
  resumes?: number;
};
type HpState = {
  active: boolean;
  phase?: "levelSet" | "trial" | "done";
  paused?: boolean;
  headphone?: string;
  levelDbfs?: number;
  levelWarn?: boolean;
  presentations?: number;
  answered?: number;
  replays?: number;
  pairMs?: number;
  bands?: { centerHz: number; banked: number; state: string }[];
};

/** Rough ISO 226-shaped typical offsets vs 500 Hz (display context only). */
const HP_TYPICAL: [number, number][] = [
  [63, 16], [125, 8], [250, 3], [500, 0], [1000, -1], [2000, -3],
  [4000, -4], [8000, 5], [12500, 11], [16000, 13],
];

/** The profile curve: offsets vs log-f with error bars, rail arrows, gaps. */
function ProfileCurve({ bands, title }: { bands: HpBandRec[]; title: string }) {
  const ref = useRef<HTMLCanvasElement | null>(null);
  const themeTick = useThemeTick();
  useEffect(() => {
    const cv = ref.current;
    if (!cv) return;
    const dpr = window.devicePixelRatio || 1;
    const w = cv.clientWidth;
    const h = cv.clientHeight;
    cv.width = Math.round(w * dpr);
    cv.height = Math.round(h * dpr);
    const ctx = cv.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    const fMin = 40, fMax = 22000, dbMax = 26;
    const xOf = (f: number) =>
      30 + ((Math.log10(f) - Math.log10(fMin)) / (Math.log10(fMax) - Math.log10(fMin))) * (w - 45);
    const yOf = (db: number) => h / 2 - (db / dbMax) * (h / 2 - 24);
    // zero line + label
    ctx.strokeStyle = tok("--line-mid");
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(0, yOf(0));
    ctx.lineTo(w, yOf(0));
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = tok("--dim");
    ctx.font = "9.5px 'IBM Plex Mono', monospace";
    ctx.fillText("0 dB = as loud as 500 Hz", 34, yOf(0) - 5);
    // typical range (±6 dB around the ISO-shaped context curve)
    ctx.beginPath();
    HP_TYPICAL.forEach(([f, db], i) => {
      const x = xOf(f), y = yOf(db + 6);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    [...HP_TYPICAL].reverse().forEach(([f, db]) => ctx.lineTo(xOf(f), yOf(db - 6)));
    ctx.closePath();
    ctx.fillStyle = tok("--cut-wash-faint");
    ctx.fill();
    ctx.fillStyle = tok("--cut");
    ctx.fillText("typical range for normal hearing", w - 230, 16);
    // frequency ticks
    ctx.fillStyle = tok("--dim");
    for (const f of [63, 125, 250, 500, 1000, 2000, 4000, 8000, 16000]) {
      ctx.fillText(f >= 1000 ? `${f / 1000}k` : `${f}`, xOf(f) - 8, h - 6);
    }
    // the measured curve: line between measured points only
    const pts = bands
      .filter((b) => b.pseDb != null)
      .sort((a, b) => a.centerHz - b.centerHz);
    ctx.strokeStyle = tok("--boost");
    ctx.lineWidth = 2;
    ctx.beginPath();
    pts.forEach((b, i) => {
      const x = xOf(b.centerHz), y = yOf(b.pseDb!);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.stroke();
    ctx.lineWidth = 1.4;
    for (const b of pts) {
      const x = xOf(b.centerHz), y = yOf(b.pseDb!);
      const u = b.uncertaintyDb ?? 0;
      ctx.beginPath();
      ctx.moveTo(x, yOf(b.pseDb! + u));
      ctx.lineTo(x, yOf(b.pseDb! - u));
      ctx.stroke();
      ctx.fillStyle = tok("--boost");
      ctx.beginPath();
      ctx.arc(x, y, 3.5, 0, Math.PI * 2);
      ctx.fill();
    }
    // railed bands: arrows from the bound, never dots
    ctx.strokeStyle = tok("--warn");
    ctx.fillStyle = tok("--warn");
    for (const b of bands) {
      if (b.pseDb != null || b.pseBoundDb == null) continue;
      const railedHigh = b.end.includes("railedHigh");
      const x = xOf(b.centerHz);
      const y0 = yOf(b.pseBoundDb);
      const y1 = y0 + (railedHigh ? -26 : 26);
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(x, y0);
      ctx.lineTo(x, y1);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(x - 5, y1 + (railedHigh ? 8 : -8));
      ctx.lineTo(x, y1);
      ctx.lineTo(x + 5, y1 + (railedHigh ? 8 : -8));
      ctx.closePath();
      ctx.fill();
    }
    ctx.lineWidth = 1;
    ctx.fillStyle = tok("--ink-2");
    ctx.font = "10px 'IBM Plex Mono', monospace";
    ctx.fillText(title, 34, 16);
  }, [bands, title, themeTick]);
  return <canvas ref={ref} className="hp-curve" />;
}

type BatteryItem = { kind: "clip" | "track"; id: number };
type BatteryRow = {
  id: number;
  name: string;
  note: string | null;
  items: BatteryItem[];
  createdMs: number;
};

type TrackRow = {
  id: number;
  kind: string;
  title: string;
  artist: string | null;
  genre: string | null;
  path: string | null;
  sourceUrl: string | null;
  signalParams: string | null;
  durationS: number | null;
  addedMs: number;
};

/** A generated signal's recipe (mirrors the Rust SigSpec; the future API/MCP surface). */
type SigSpec = {
  kind: "white" | "pink" | "sine" | "sweepLog" | "sweepLinear" | "band" | "mix";
  seconds: number;
  levelDb: number;
  hz?: number;
  fromHz?: number;
  toHz?: number;
  sweepS?: number;
  loHz?: number;
  hiHz?: number;
  /** Tremolo: rate Hz + depth 0..1 (both or neither). */
  amHz?: number;
  amDepth?: number;
  /** Vibrato (tonal kinds): rate Hz + ±deviation Hz. */
  fmHz?: number;
  fmDevHz?: number;
  /** kind === "mix": primitives summed (one level deep, cap binds the sum). */
  layers?: SigSpec[];
};

/** A typed number field for the generator: commit on blur/Enter, clamped. */
function GenNum({
  value,
  min,
  max,
  unit,
  onCommit,
}: {
  value: number | undefined;
  min: number;
  max: number;
  unit: string;
  onCommit: (v: number) => void;
}) {
  return (
    <span className="gen-num">
      <input
        key={value}
        className="trials-input mono"
        type="number"
        min={min}
        max={max}
        defaultValue={value}
        onBlur={(e) => {
          const v = +e.target.value;
          if (Number.isFinite(v) && v !== value) onCommit(Math.min(max, Math.max(min, v)));
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter") (e.target as HTMLInputElement).blur();
        }}
      />
      <span className="dim-sm">{unit}</span>
    </span>
  );
}

/** Short name for one layer of a mix (or any primitive spec). */
const layerName = (l: SigSpec): string => {
  const hz = (v?: number) => (v == null ? "?" : v >= 1000 ? `${+(v / 1000).toFixed(2)}k` : `${v}`);
  switch (l.kind) {
    case "white":
      return "white";
    case "pink":
      return "pink";
    case "sine":
      return `sine ${hz(l.hz)}`;
    case "band":
      return `band ${hz(l.loHz)}–${hz(l.hiHz)}`;
    case "sweepLog":
      return `sweep ${hz(l.fromHz)}–${hz(l.toHz)} log`;
    case "sweepLinear":
      return `sweep ${hz(l.fromHz)}–${hz(l.toHz)} lin`;
    default:
      return l.kind;
  }
};

/** The rail's metadata line for a signal row — what the title doesn't say. */
const sigSummary = (t: TrackRow): string => {
  try {
    const s = JSON.parse(t.signalParams ?? "") as SigSpec;
    if (s.kind === "mix") {
      const ls = s.layers ?? [];
      return ls.map((l) => `${layerName(l)} ${l.levelDb} dB`).join(" + ") || "empty mix";
    }
    const sweep =
      (s.kind === "sweepLog" || s.kind === "sweepLinear") && s.sweepS != null
        ? ` · repeats every ${s.sweepS} s`
        : "";
    const am = s.amHz != null ? ` · trem ${s.amHz} Hz` : "";
    const fm = s.fmHz != null ? ` · vib ${s.fmHz} Hz` : "";
    return `${s.levelDb} dB peak${sweep}${am}${fm}`;
  } catch {
    return "generated signal";
  }
};
type ClipRow = {
  id: number;
  trackId: number;
  kind: string;
  name: string;
  tIn: number;
  tOut: number;
  note: string | null;
  tags: string[];
  createdMs: number;
};

/** Band tags color the library (artboard: lows = blue, highs = boost-orange). */
const clipDotColor = (tags: string[]) =>
  tags.includes("lows")
    ? "var(--cut)"
    : tags.includes("highs")
      ? "var(--boost)"
      : tags.includes("mids")
        ? "var(--ok)"
        : "var(--line-strong)";
type LibraryState = { tracks: TrackRow[]; clips: ClipRow[] };
type ToolsState = { ffmpeg: string | null; ytdlp: string | null };
type TrackSess = {
  id: number;
  sess: number;
  title: string;
  durationS: number;
  mode: string; // "bypass" | "eq"
  exclusive?: boolean;
  gainDb?: number;
  device?: string;
  rate?: number;
  bits?: number;
  phase?: "decoding";
};

const fmtTime = (s: number) => {
  const m = Math.floor(s / 60);
  const sec = Math.floor(s % 60);
  return `${m}:${sec.toString().padStart(2, "0")}`;
};

/** Timecode with configurable decimals (Clip Studio room setting). */
const fmtTcN = (s: number, decimals: number) => {
  const m = Math.floor(s / 60);
  const sec = s - m * 60;
  return `${m}:${sec.toFixed(decimals).padStart(decimals > 0 ? 3 + decimals : 2, "0")}`;
};

type WaveData = { durationS: number; mins: number[]; maxs: number[] };

const RULER_H = 24;
const TICK_STEPS = [0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600];
const fmtTick = (s: number, step: number) => {
  const m = Math.floor(s / 60);
  const sec = s - m * 60;
  return step < 1
    ? `${m}:${sec.toFixed(1).padStart(4, "0")}`
    : `${m}:${Math.round(sec).toString().padStart(2, "0")}`;
};

/** The Clip Studio timeline (M4): a mini NLE lane for audio — adaptive
 *  timecode ruler, scroll = zoom around the cursor, drag = pan, click =
 *  seek, playhead follows playback (never during a gesture — the
 *  interaction-inert law). Peaks are Rust-computed at ~2.7 ms resolution so
 *  deep zooms stay sharp without refetching. */
type SampleWindow = { rate: number; startS: number; mono: number[] };
type SpecData = {
  cols: number;
  rows: number;
  durationS: number;
  minDb: number;
  maxDb: number;
  /** true = linear 0–20 kHz axis; false = log 20 Hz–20 kHz. */
  linear: boolean;
  data: string; // base64 u8 grid, row 0 = lowest frequency
};

/// The scope palette: ink ground into the boost-orange family (artboard).
const SPEC_PALETTE: [number, number, number][] = (() => {
  const stops: [number, [number, number, number]][] = [
    [0.0, [20, 23, 26]],
    [0.45, [90, 45, 20]],
    [0.7, [200, 90, 19]],
    [0.88, [232, 154, 95]],
    [1.0, [242, 239, 233]],
  ];
  const out: [number, number, number][] = [];
  for (let i = 0; i < 256; i++) {
    const t = i / 255;
    let k = 0;
    while (k < stops.length - 2 && t > stops[k + 1][0]) k++;
    const [t0, c0] = stops[k];
    const [t1, c1] = stops[k + 1];
    const f = Math.min(Math.max((t - t0) / (t1 - t0), 0), 1);
    out.push([
      Math.round(c0[0] + (c1[0] - c0[0]) * f),
      Math.round(c0[1] + (c1[1] - c0[1]) * f),
      Math.round(c0[2] + (c1[2] - c0[2]) * f),
    ]);
  }
  return out;
})();

/** Decode the spectrogram grid into an offscreen canvas (cols × rows px). */
function specToCanvas(spec: SpecData): HTMLCanvasElement {
  const bytes = Uint8Array.from(atob(spec.data), (c) => c.charCodeAt(0));
  const cv = document.createElement("canvas");
  cv.width = spec.cols;
  cv.height = spec.rows;
  const ctx = cv.getContext("2d")!;
  const img = ctx.createImageData(spec.cols, spec.rows);
  for (let r = 0; r < spec.rows; r++) {
    const srcRow = r * spec.cols;
    // row 0 = lowest frequency → bottom of the image
    const dstRow = (spec.rows - 1 - r) * spec.cols;
    for (let c = 0; c < spec.cols; c++) {
      const [rr, gg, bb] = SPEC_PALETTE[bytes[srcRow + c]];
      const o = (dstRow + c) * 4;
      img.data[o] = rr;
      img.data[o + 1] = gg;
      img.data[o + 2] = bb;
      img.data[o + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  return cv;
}
/// Below this span the timeline wants raw samples, not peak buckets.
const SAMPLE_SPAN = 2.0;
const MIN_SPAN = 0.0008; // ~38 samples @ 48 kHz — single-sample territory

function TimelineView({
  trackId,
  durationS,
  posS,
  onSeek,
  onHover,
  region,
  onRegionChange,
  spec,
  showSpec = false,
  showWave = true,
  heightPx,
  decimals = 1,
  syncKey,
  focus,
  onFocusDone,
}: {
  trackId: number;
  durationS: number;
  posS: number;
  onSeek: (s: number) => void;
  onHover?: (t: number | null) => void;
  region?: { a: number; b: number } | null;
  onRegionChange?: (r: { a: number; b: number }) => void;
  spec?: SpecData | null;
  showSpec?: boolean;
  showWave?: boolean;
  heightPx?: number;
  /// IN/OUT label precision (room setting).
  decimals?: number;
  /// Participate in cross-window view sync under this window label.
  syncKey?: string;
  /// A double-clicked clip: jump + zoom the view to this range once the
  /// waveform is ready (synced windows follow via the normal broadcast).
  focus?: { a: number; b: number; trackId: number } | null;
  onFocusDone?: () => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [wave, setWave] = useState<WaveData | null>(null);
  const [view, setView] = useState<{ start: number; span: number } | null>(null);
  const viewRef = useRef(view);
  viewRef.current = view;
  const [win, setWin] = useState<SampleWindow | null>(null);
  const winRef = useRef(win);
  winRef.current = win;
  const winReq = useRef(false);
  const drag = useRef<{ x0: number; start0: number; moved: boolean; edge?: "a" | "b" } | null>(
    null,
  );
  const follow = useRef(true);
  const regionRef = useRef(region);
  regionRef.current = region;
  const specCanvas = useRef<HTMLCanvasElement | null>(null);
  const specBytes = useRef<Uint8Array | null>(null);
  useEffect(() => {
    specCanvas.current = spec ? specToCanvas(spec) : null;
    specBytes.current = spec ? Uint8Array.from(atob(spec.data), (c) => c.charCodeAt(0)) : null;
  }, [spec]);
  // Cursor readout: where the pointer is in data terms (time / amplitude /
  // frequency+level), drawn on the canvas so satellites get it for free.
  const [cur, setCur] = useState<{ x: number; y: number } | null>(null);
  // The pane flexes now — redraw whenever the canvas box actually changes.
  const [resizeTick, setResizeTick] = useState(0);
  const themeTick = useThemeTick();
  useEffect(() => {
    const cv = canvasRef.current;
    if (!cv || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => setResizeTick((t) => t + 1));
    ro.observe(cv);
    return () => ro.disconnect();
  }, []);

  // Clamp the SPAN first, then anchor — clamping after anchoring made every
  // wheel notch at the zoom limit drift the view sideways.
  const clampView = (start: number, span: number) => {
    const s = Math.min(Math.max(span, MIN_SPAN), durationS || span);
    return { start: Math.min(Math.max(start, 0), Math.max(0, (durationS || s) - s)), span: s };
  };

  // Cross-window view sync: local changes broadcast; remote changes apply
  // without re-broadcasting (src guards the loop).
  const applyingExternal = useRef(false);
  const setViewSynced = (v: { start: number; span: number }) => {
    setView(v);
    if (syncKey && !applyingExternal.current) {
      emit("scope-view", { start: v.start, span: v.span, src: syncKey });
    }
  };
  useEffect(() => {
    if (!syncKey) return;
    const un = listen<{ start: number; span: number; src: string }>("scope-view", (e) => {
      if (e.payload.src === syncKey) return;
      applyingExternal.current = true;
      setView(clampView(e.payload.start, e.payload.span));
      applyingExternal.current = false;
    });
    return () => {
      un.then((f) => f());
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [syncKey, durationS]);

  useEffect(() => {
    setWave(null);
    setView(null);
    setWin(null);
    follow.current = true;
    let alive = true;
    invoke<WaveData>("track_waveform", { id: trackId, buckets: 0 })
      .then((w) => {
        if (alive) {
          setWave(w);
          setView({ start: 0, span: w.durationS });
        }
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [trackId]);

  // A double-clicked clip: zoom to its range with breathing room. Waits for
  // the waveform (a fresh session resets the view when it lands), then fires
  // once — MainApp clears the request via onFocusDone.
  useEffect(() => {
    if (!focus || !wave || focus.trackId !== trackId) return;
    const len = Math.max(focus.b - focus.a, MIN_SPAN);
    const span = Math.min(len * 1.3, durationS || len * 1.3);
    setViewSynced(clampView(focus.a - len * 0.15, span));
    onFocusDone?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focus, wave]);

  // Deep zoom: fetch a raw-sample window (with margin) when the view drops
  // below the peak-bucket resolution; refetch only when the view escapes it.
  useEffect(() => {
    if (!view || view.span > SAMPLE_SPAN || winReq.current) return;
    const cur = winRef.current;
    const covered =
      cur &&
      cur.startS <= view.start &&
      view.start + view.span <= cur.startS + cur.mono.length / cur.rate;
    if (covered) return;
    winReq.current = true;
    const fetchStart = Math.max(0, view.start + view.span / 2 - 3);
    invoke<SampleWindow>("track_samples", { id: trackId, startS: fetchStart, spanS: 6.0 })
      .then((w) => setWin(w))
      .catch(() => {})
      .finally(() => {
        winReq.current = false;
      });
  }, [view, trackId]);

  // Zoom around the cursor — non-passive so the page never scrolls.
  useEffect(() => {
    const cv = canvasRef.current;
    if (!cv) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const v = viewRef.current;
      if (!v) return;
      const rect = cv.getBoundingClientRect();
      const frac = Math.min(Math.max((e.clientX - rect.left) / rect.width, 0), 1);
      const t = v.start + frac * v.span;
      const factor = e.deltaY < 0 ? 1 / 1.25 : 1.25;
      // Clamp span BEFORE anchoring so a wheel notch at the limit is a no-op.
      const span = Math.min(Math.max(v.span * factor, MIN_SPAN), durationS || v.span);
      setViewSynced(clampView(t - frac * span, span));
    };
    cv.addEventListener("wheel", onWheel, { passive: false });
    return () => cv.removeEventListener("wheel", onWheel);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [durationS]);

  // Keep the playhead in view while it advances past the right edge — but
  // never fight a pan: once the user moves the playhead out of view, follow
  // re-arms only when it's visible again.
  useEffect(() => {
    const v = viewRef.current;
    if (!v || drag.current || durationS <= 0) return;
    const end = v.start + v.span;
    if (follow.current && posS > end && posS <= durationS) {
      setViewSynced(clampView(posS - v.span * 0.1, v.span));
      return;
    }
    follow.current = posS >= v.start && posS <= end;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [posS]);

  useEffect(() => {
    const cv = canvasRef.current;
    if (!cv) return;
    const dpr = window.devicePixelRatio || 1;
    const w = cv.clientWidth;
    const h = cv.clientHeight;
    if (cv.width !== Math.round(w * dpr)) cv.width = Math.round(w * dpr);
    if (cv.height !== Math.round(h * dpr)) cv.height = Math.round(h * dpr);
    const ctx = cv.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    // ruler ground
    ctx.fillStyle = tok("--panel-alt");
    ctx.fillRect(0, 0, w, RULER_H);
    ctx.strokeStyle = tok("--line-strong");
    ctx.beginPath();
    ctx.moveTo(0, RULER_H - 0.5);
    ctx.lineTo(w, RULER_H - 0.5);
    ctx.stroke();

    if (!wave || !view) {
      ctx.fillStyle = tok("--dim");
      ctx.font = "11px 'IBM Plex Mono', monospace";
      ctx.fillText("building waveform…", 12, RULER_H + 24);
      return;
    }
    const { start, span } = view;
    const xOfT = (t: number) => ((t - start) / span) * w;

    // adaptive ticks: majors ≥ ~70 px apart, minors at a fifth
    const step = TICK_STEPS.find((s) => (s / span) * w >= 70) ?? 600;
    const minor = step / 5;
    ctx.font = "9px 'IBM Plex Mono', monospace";
    for (let t = Math.floor(start / minor) * minor; t <= start + span; t += minor) {
      if (t < 0) continue;
      const x = xOfT(t);
      const isMajor = Math.abs(t / step - Math.round(t / step)) < 1e-6;
      ctx.strokeStyle = tok("--line-mid");
      ctx.beginPath();
      ctx.moveTo(x, isMajor ? 8 : 15);
      ctx.lineTo(x, RULER_H - 1);
      ctx.stroke();
      if (isMajor) {
        ctx.fillStyle = tok("--dim");
        ctx.fillText(fmtTick(t, step), x + 3, 12);
      }
      // grid line through the lane on majors
      if (isMajor) {
        ctx.strokeStyle = tok("--grid");
        ctx.beginPath();
        ctx.moveTo(x, RULER_H);
        ctx.lineTo(x, h);
        ctx.stroke();
      }
    }

    // lane layout: spectrogram on top (artboard order), waveform below
    const lanesTop = RULER_H;
    const lanesH = h - lanesTop;
    const specH = showSpec ? (showWave ? Math.round(lanesH * 0.55) : lanesH) : 0;
    if (showSpec) {
      ctx.fillStyle = tok("--ink");
      ctx.fillRect(0, lanesTop, w, specH);
      const off = specCanvas.current;
      if (off && spec && spec.durationS > 0) {
        const sx = (start / spec.durationS) * spec.cols;
        const sw = (span / spec.durationS) * spec.cols;
        ctx.drawImage(off, sx, 0, sw, spec.rows, 0, lanesTop, w, specH);
        ctx.font = "9px 'IBM Plex Mono', monospace";
        ctx.fillStyle = tok("--dim");
        for (const f of spec.linear ? [5000, 10000, 15000] : [100, 1000, 10000]) {
          const frac = spec.linear
            ? f / 20000
            : (Math.log10(f) - Math.log10(20)) / (Math.log10(20000) - Math.log10(20));
          const yf = lanesTop + specH * (1 - frac);
          ctx.fillText(f >= 1000 ? `${f / 1000}k` : `${f}`, 4, yf + 3);
        }
      } else {
        ctx.fillStyle = tok("--dim");
        ctx.font = "11px 'IBM Plex Mono', monospace";
        ctx.fillText("building spectrogram…", 12, lanesTop + 24);
      }
    }

    // waveform lane: per-pixel min/max aggregated from the peak buckets
    const laneTop = lanesTop + specH + 4;
    const laneH = Math.max(h - laneTop - 4, 10);
    const mid = laneTop + laneH / 2;
    if (showWave) {
      ctx.strokeStyle = tok("--line-soft");
      ctx.beginPath();
      ctx.moveTo(0, mid);
      ctx.lineTo(w, mid);
      ctx.stroke();
    }
    // One renderer for every zoom (the Resolve look): per-pixel lo/hi values —
    // peak buckets zoomed out, raw-sample min/max zoomed in, linear
    // interpolation past one sample per pixel — then a single bridged draw
    // pass so adjacent columns always connect. No gaps, no mode pop.
    if (showWave) {
    const sampleWin =
      win &&
      span <= SAMPLE_SPAN &&
      win.startS <= start &&
      start + span <= win.startS + win.mono.length / win.rate
        ? win
        : null;
    const colLo = new Float32Array(w);
    const colHi = new Float32Array(w);
    let cols = 0;
    if (sampleWin) {
      const spp = (span * sampleWin.rate) / w;
      for (let x = 0; x < w; x++) {
        const t0 = start + (x / w) * span;
        if (t0 >= wave.durationS) break;
        if (spp >= 1) {
          const a = Math.floor((t0 - sampleWin.startS) * sampleWin.rate);
          const b = Math.max(a + 1, Math.floor((t0 + span / w - sampleWin.startS) * sampleWin.rate));
          let mn = 1;
          let mx = -1;
          for (let i = a; i < b; i++) {
            const v = sampleWin.mono[i] ?? 0;
            if (v < mn) mn = v;
            if (v > mx) mx = v;
          }
          colLo[x] = mn;
          colHi[x] = mx;
        } else {
          // Sub-sample zoom: interpolate the curve between neighboring samples.
          const p = (start + ((x + 0.5) / w) * span - sampleWin.startS) * sampleWin.rate;
          const i = Math.floor(p);
          const frac = p - i;
          const v0 = sampleWin.mono[i] ?? 0;
          const v1 = sampleWin.mono[i + 1] ?? v0;
          const v = v0 + (v1 - v0) * frac;
          colLo[x] = v;
          colHi[x] = v;
        }
        cols = x + 1;
      }
    } else {
      const n = wave.mins.length;
      const bucketDur = wave.durationS / n;
      for (let x = 0; x < w; x++) {
        const t0 = start + (x / w) * span;
        if (t0 >= wave.durationS) break;
        let i0 = Math.floor(t0 / bucketDur);
        let i1 = Math.min(Math.ceil((t0 + span / w) / bucketDur), n);
        if (i0 >= n) break;
        if (i1 <= i0) i1 = i0 + 1;
        let mn = 1;
        let mx = -1;
        for (let i = i0; i < i1; i++) {
          if (wave.mins[i] < mn) mn = wave.mins[i];
          if (wave.maxs[i] > mx) mx = wave.maxs[i];
        }
        colLo[x] = mn;
        colHi[x] = mx;
        cols = x + 1;
      }
    }
    ctx.fillStyle = tok("--ink-2");
    for (let x = 0; x < cols; x++) {
      let lo = colLo[x];
      let hi = colHi[x];
      if (x > 0) {
        // Bridge to the neighbor's range so the contour never breaks.
        if (lo > colHi[x - 1]) lo = colHi[x - 1];
        if (hi < colLo[x - 1]) hi = colLo[x - 1];
      }
      const y1 = mid - hi * (laneH / 2);
      const y2 = mid - lo * (laneH / 2);
      ctx.fillRect(x, y1, 1, Math.max(1.2, y2 - y1));
    }
    }

    // the I/O region: shaded span, edge grips, IN/OUT/Δ readouts (artboard)
    if (region && region.b > region.a) {
      const xa = xOfT(region.a);
      const xb = xOfT(region.b);
      if (xb > 0 && xa < w) {
        ctx.fillStyle = tok("--boost-wash-faint");
        ctx.fillRect(Math.max(xa, 0), RULER_H, Math.min(xb, w) - Math.max(xa, 0), h - RULER_H);
        ctx.strokeStyle = tok("--boost");
        ctx.lineWidth = 1.4;
        for (const x of [xa, xb]) {
          if (x < 0 || x > w) continue;
          ctx.beginPath();
          ctx.moveTo(x, RULER_H);
          ctx.lineTo(x, h);
          ctx.stroke();
        }
        ctx.lineWidth = 1;
        // edge grips (in points right, out points left — Resolve idiom)
        ctx.fillStyle = tok("--boost");
        if (xa >= 0 && xa <= w) {
          ctx.beginPath();
          ctx.moveTo(xa, RULER_H + 2);
          ctx.lineTo(xa + 7, RULER_H + 8);
          ctx.lineTo(xa, RULER_H + 14);
          ctx.closePath();
          ctx.fill();
        }
        if (xb >= 0 && xb <= w) {
          ctx.beginPath();
          ctx.moveTo(xb, RULER_H + 2);
          ctx.lineTo(xb - 7, RULER_H + 8);
          ctx.lineTo(xb, RULER_H + 14);
          ctx.closePath();
          ctx.fill();
        }
        ctx.font = "10px 'IBM Plex Mono', monospace";
        ctx.fillStyle = tok("--boost");
        ctx.fillText(`IN ${fmtTcN(region.a, decimals)}`, Math.max(xa, 0) + 4, h - 8);
        const outLabel = `OUT ${fmtTcN(region.b, decimals)}`;
        ctx.fillText(outLabel, Math.min(xb, w) - ctx.measureText(outLabel).width - 4, h - 8);
        ctx.fillStyle = tok("--dim");
        const dLabel = `Δ ${(region.b - region.a).toFixed(1)}s`;
        ctx.fillText(dLabel, (Math.max(xa, 0) + Math.min(xb, w)) / 2 - ctx.measureText(dLabel).width / 2, h - 8);
      }
    }

    // playhead: line through the lane + a grip on the ruler
    if (posS >= start && posS <= start + span) {
      const x = xOfT(posS);
      ctx.strokeStyle = tok("--ink");
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, h);
      ctx.stroke();
      ctx.lineWidth = 1;
      ctx.fillStyle = tok("--ink");
      ctx.beginPath();
      ctx.moveTo(x - 5, 0);
      ctx.lineTo(x + 5, 0);
      ctx.lineTo(x, 8);
      ctx.closePath();
      ctx.fill();
    }

    // cursor readout — the coordinates under the pointer, in data terms:
    // time everywhere; + frequency/level in the spectrogram lane (z from the
    // tile grid); + amplitude/dBFS in the waveform lane.
    if (cur && cur.y > RULER_H && cur.x >= 0 && cur.x <= w) {
      const tC = Math.min(Math.max(start + (cur.x / w) * span, 0), durationS || 0);
      let label: string;
      if (showSpec && cur.y >= lanesTop && cur.y < lanesTop + specH) {
        const frac = 1 - (cur.y - lanesTop) / specH; // bottom → top of the freq axis
        const f = spec?.linear
          ? frac * 20000
          : 10 ** (Math.log10(20) + frac * (Math.log10(20000) - Math.log10(20)));
        let z = "";
        const bytes = specBytes.current;
        if (spec && bytes && spec.durationS > 0) {
          const c = Math.min(Math.max(Math.floor((tC / spec.durationS) * spec.cols), 0), spec.cols - 1);
          const r = Math.min(Math.max(Math.floor(frac * spec.rows), 0), spec.rows - 1);
          const v = bytes[r * spec.cols + c];
          z =
            v === 0
              ? ` · ≤${spec.minDb.toFixed(0)} dB`
              : ` · ${(spec.minDb + (v / 255) * (spec.maxDb - spec.minDb)).toFixed(1)} dB`;
        }
        label = `${fmtTcN(tC, decimals)} · ${fmtHz(f)}Hz${z}`;
      } else if (showWave && cur.y >= laneTop) {
        const amp = (mid - cur.y) / (laneH / 2);
        const dbfs =
          Math.abs(amp) > 1e-4 ? `${(20 * Math.log10(Math.abs(amp))).toFixed(1)} dBFS` : "−∞";
        label = `${fmtTcN(tC, decimals)} · ${amp >= 0 ? "+" : ""}${amp.toFixed(2)} (${dbfs})`;
      } else {
        label = fmtTcN(tC, decimals);
      }
      ctx.font = "10px 'IBM Plex Mono', monospace";
      const tw = ctx.measureText(label).width;
      const bx = w - tw - 14;
      const by = h - 24;
      ctx.fillStyle = tokA("--paper", 0.92);
      ctx.fillRect(bx - 5, by - 11, tw + 10, 15);
      ctx.strokeStyle = tok("--line-mid");
      ctx.strokeRect(bx - 5.5, by - 11.5, tw + 11, 16);
      ctx.fillStyle = tok("--ink-2");
      ctx.fillText(label, bx, by);
    }
  }, [wave, view, win, posS, durationS, region, spec, showSpec, showWave, decimals, cur, resizeTick, themeTick]);

  return (
    <canvas
      ref={canvasRef}
      className="timeline"
      style={heightPx ? { height: heightPx } : undefined}
      onPointerDown={(e) => {
        const v = viewRef.current;
        if (!v) return;
        // Grabbing an I/O edge (±6 px) trims the region instead of panning.
        let edge: "a" | "b" | undefined;
        const r = regionRef.current;
        if (r && onRegionChange) {
          const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
          const xOf = (t: number) => ((t - v.start) / v.span) * rect.width + rect.left;
          if (Math.abs(e.clientX - xOf(r.a)) <= 6) edge = "a";
          else if (Math.abs(e.clientX - xOf(r.b)) <= 6) edge = "b";
        }
        drag.current = { x0: e.clientX, start0: v.start, moved: false, edge };
        (e.currentTarget as Element).setPointerCapture(e.pointerId);
      }}
      onPointerMove={(e) => {
        const v = viewRef.current;
        if (!v) return;
        const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
        const tAt = Math.min(
          Math.max(v.start + ((e.clientX - rect.left) / rect.width) * v.span, 0),
          durationS || 0,
        );
        // C = seek to the cursor: report where the mouse hovers, always.
        onHover?.(tAt);
        setCur({ x: e.clientX - rect.left, y: e.clientY - rect.top });
        const d = drag.current;
        if (!d) {
          // Near an I/O edge → the resize cursor announces the trim grab.
          let cursor = "crosshair";
          const r = regionRef.current;
          if (r && onRegionChange) {
            const xOf = (t: number) => ((t - v.start) / v.span) * rect.width + rect.left;
            if (Math.abs(e.clientX - xOf(r.a)) <= 6 || Math.abs(e.clientX - xOf(r.b)) <= 6) {
              cursor = "ew-resize";
            }
          }
          (e.currentTarget as HTMLElement).style.cursor = cursor;
          return;
        }
        if (d.edge) {
          const r = regionRef.current;
          if (r && onRegionChange) {
            if (d.edge === "a") onRegionChange({ a: Math.min(tAt, r.b - 0.05), b: r.b });
            else onRegionChange({ a: r.a, b: Math.max(tAt, r.a + 0.05) });
          }
          d.moved = true;
          return;
        }
        const dx = e.clientX - d.x0;
        if (!d.moved && Math.abs(dx) < 5) return;
        d.moved = true;
        setViewSynced(clampView(d.start0 - (dx / rect.width) * v.span, v.span));
      }}
      onPointerLeave={() => {
        onHover?.(null);
        setCur(null);
      }}
      onPointerUp={(e) => {
        const d = drag.current;
        drag.current = null;
        const v = viewRef.current;
        if (!d || !v) return;
        if (!d.moved && !d.edge && durationS > 0) {
          const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
          const t = v.start + ((e.clientX - rect.left) / rect.width) * v.span;
          follow.current = true;
          onSeek(Math.min(Math.max(t, 0), durationS));
        }
      }}
    />
  );
}

const fmtP = (p: number) => (p < 0.001 ? "< 0.001" : `= ${p.toFixed(3)}`);
const fmtWhen = (ms: number) => new Date(ms).toLocaleString([], { dateStyle: "short", timeStyle: "short" });
const verdictOf = (r: AbxResult): { text: string; good: boolean } => {
  // Preference: no correct answer exists (TB-15) — never the word "correct".
  if (r.protocol === "pref") {
    const n = r.trials;
    const a = r.preferredA ?? 0;
    const p = r.pValueTwoSided ?? 1;
    const winner = a * 2 >= n ? r.aName : (r.bName ?? "B");
    return p <= 0.05
      ? { text: `preferred ${winner} — ${Math.max(a, n - a)}/${n} · p ${fmtP(p)} (two-sided)`, good: true }
      : { text: `no reliable preference — ${a}/${n} for A · p ${fmtP(p)} (two-sided)`, good: false };
  }
  const correct = r.correct ?? 0;
  const p = r.pValue ?? 1;
  // Sequential sessions: the SPRT decision is the calibrated verdict; the p
  // was computed at a data-dependent stop and is nominal.
  if (r.sequential) {
    const base = `${correct}/${r.trials} · p ${fmtP(p)} at stop`;
    if (r.decision === "difference")
      return { text: `you heard it — adaptive test, stopped early · ${base}`, good: true };
    if (r.decision === "noDifference")
      return { text: `no difference at this sensitivity — adaptive test, stopped early · ${base}`, good: false };
    return { text: `undecided at the ${r.trials}-trial cap — ${base}`, good: false };
  }
  return p <= 0.05
    ? { text: `you heard it — ${correct}/${r.trials} correct · p ${fmtP(p)}`, good: true }
    : { text: `couldn't reliably tell — ${correct}/${r.trials} · p ${fmtP(p)} (guessing gets there ${Math.round(p * 100)}% of the time)`, good: false };
};

// Deep teaching copy for the tooltip layer. A lot of detail, gated behind a
// deliberate 1.5 s still-hover so it never gets in the way.
/** What each filter type does, in plain facts (Q-27: no adjectives that claim how
 *  something sounds). Fletcher writes Fc, Gain and Q on every line, and
 *  Equalizer APO honors a written Q on every type, so Q always applies. */
const TYPE_INFO: Record<string, { name: string; desc: string }> = {
  PK: {
    name: "Peaking",
    desc: "Raises or lowers a band centered on Fc by the gain. Q sets the width: higher Q, narrower band (Q 1 is about 1.4 octaves wide at half the gain).",
  },
  LSC: {
    name: "Low shelf · center",
    desc: "Raises or lowers everything below Fc by the gain. Fc is where the shelf reaches half its gain. Q shapes the bend: above about 0.7 the curve overshoots before settling.",
  },
  LS: {
    name: "Low shelf · corner",
    desc: "The same shelf as LSC, but Fc marks the shelf's corner instead of its half-gain point.",
  },
  HSC: {
    name: "High shelf · center",
    desc: "Raises or lowers everything above Fc by the gain. Fc is where the shelf reaches half its gain. Q shapes the bend.",
  },
  HS: {
    name: "High shelf · corner",
    desc: "The same shelf as HSC, but Fc marks the shelf's corner instead of its half-gain point.",
  },
  LP: {
    name: "Low pass",
    desc: "Removes content above Fc, falling 12 dB per octave. Gain is not used. At Q 0.707 it is 3 dB down at Fc; higher Q adds a peak at Fc before the roll-off.",
  },
  LPQ: {
    name: "Low pass · Q",
    desc: "The same low pass as LP. Fletcher always writes Q, so the two behave identically.",
  },
  HP: {
    name: "High pass",
    desc: "Removes content below Fc, falling 12 dB per octave. Gain is not used. At Q 0.707 it is 3 dB down at Fc; higher Q adds a peak at Fc before the roll-off.",
  },
  HPQ: {
    name: "High pass · Q",
    desc: "The same high pass as HP. Fletcher always writes Q, so the two behave identically.",
  },
  NO: {
    name: "Notch",
    desc: "Removes a narrow band at Fc entirely. Gain is not used. Q sets the width: higher Q, narrower notch.",
  },
  BP: {
    name: "Band pass",
    desc: "Keeps the band around Fc and removes the rest. Gain is not used. Q sets the width: higher Q, narrower band.",
  },
  AP: {
    name: "All pass",
    desc: "Leaves the level unchanged at every frequency and shifts the phase around Fc. Gain is not used. Q sets how quickly the phase turns.",
  },
};

/** The filter types whose Gain is used; the rest ignore it. */
const GAIN_KINDS = new Set(["PK", "LSC", "LS", "HSC", "HS"]);

/** Keyboard nudges (ADR-0024), as [plain, Shift = coarse, Ctrl = fine]. Plain
 *  is about the smallest audible change; fine is the shown precision. Gain in
 *  dB; Fc in octaves (hearing is logarithmic: Hz steps mean nothing across
 *  20 Hz–20 kHz); Q as a factor, since Q is proportional too. */
const NUDGE = {
  gain: [0.5, 2, 0.1],
  oct: [1 / 12, 1 / 3, 1 / 48],
  q: [1.12, 1.5, 1.02],
} as const;
/** The keys the EQ page takes for editing: arrows, Tab, Delete. */
const EQ_KEYS = new Set(["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Tab", "Delete", "Backspace"]);
type EqKey = { key: string; shift: boolean; ctrl: boolean; alt: boolean; repeat?: boolean };

/** One global hotkey action (GitHub issue #5). `combo` uses KeyboardEvent.code
 *  names ("ctrl+shift+KeyA") and is kept while the hotkey is switched off. */
type HotkeyInfo = {
  id: string;
  label: string;
  combo: string;
  enabled: boolean;
  default: string;
  popup: boolean;
  /** The A/B flip only: held, it switches; let go, it switches back. */
  hold: "to_flat" | "from_flat" | null;
};

const MOD_CODES = new Set([
  "ControlLeft",
  "ControlRight",
  "ShiftLeft",
  "ShiftRight",
  "AltLeft",
  "AltRight",
  "MetaLeft",
  "MetaRight",
]);

const KEY_NAMES: Record<string, string> = {
  Backquote: "`",
  Minus: "-",
  Equal: "=",
  BracketLeft: "[",
  BracketRight: "]",
  Backslash: "\\",
  Semicolon: ";",
  Quote: "'",
  Comma: ",",
  Period: ".",
  Slash: "/",
  ArrowUp: "↑",
  ArrowDown: "↓",
  ArrowLeft: "←",
  ArrowRight: "→",
  Space: "Space",
  Escape: "Esc",
  PageUp: "PgUp",
  PageDown: "PgDn",
};

/** "ctrl+shift+KeyA" → ["Ctrl", "Shift", "A"]: keycap labels. */
function comboParts(combo: string): string[] {
  return combo.split("+").map((p) => {
    const l = p.toLowerCase();
    if (l === "ctrl" || l === "control") return "Ctrl";
    if (l === "shift") return "Shift";
    if (l === "alt") return "Alt";
    if (l === "super" || l === "meta") return "Win";
    if (/^Key[A-Z]$/.test(p)) return p.slice(3);
    if (/^Digit\d$/.test(p)) return p.slice(5);
    if (/^Numpad\d$/.test(p)) return `Num ${p.slice(6)}`;
    return KEY_NAMES[p] ?? p;
  });
}

/** Compact one-line form for hints: "Ctrl·Shift·A". */
const fmtCombo = (combo: string) => comboParts(combo).join("·");

/** A remappable hotkey: click to listen, press a combination, done. Esc
 *  cancels. While listening, Fletcher's hotkeys are paused so pressing the old
 *  one doesn't fire it, and no other shortcut in the app sees the keys. */
/** Key capture for choosing a combination: while `listening`, Fletcher's
 *  hotkeys are paused (pressing the old one doesn't fire it) and no other
 *  shortcut in the app sees the keys. Esc alone cancels. Returns the modifiers
 *  held so far, for the live keycaps. */
function useComboCapture(listening: boolean, stop: () => void, onCombo: (combo: string) => void) {
  const [held, setHeld] = useState<string[]>([]);
  const onComboRef = useRef(onCombo);
  onComboRef.current = onCombo;
  const stopRef = useRef(stop);
  stopRef.current = stop;
  useEffect(() => {
    if (!listening) return;
    invoke("hotkeys_pause", { paused: true }).catch(() => {});
    const mods = (e: KeyboardEvent) =>
      [e.ctrlKey && "ctrl", e.altKey && "alt", e.shiftKey && "shift", e.metaKey && "super"].filter(
        Boolean,
      ) as string[];
    const end = () => stopRef.current();
    const down = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      const m = mods(e);
      if (e.code === "Escape" && m.length === 0) return end();
      if (MOD_CODES.has(e.code)) return setHeld(m);
      end();
      onComboRef.current([...m, e.code].join("+"));
    };
    const up = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      setHeld(mods(e));
    };
    window.addEventListener("keydown", down, true);
    window.addEventListener("keyup", up, true);
    window.addEventListener("blur", end);
    return () => {
      window.removeEventListener("keydown", down, true);
      window.removeEventListener("keyup", up, true);
      window.removeEventListener("blur", end);
      setHeld([]);
      invoke("hotkeys_pause", { paused: false }).catch(() => {});
    };
  }, [listening]);
  return held;
}

const keycaps = (parts: string[]) =>
  parts.map((p, n) => (
    <span key={n} className="kbd-cap mono">
      {p}
    </span>
  ));

/** A device without a hotkey: "assign" takes the next free Ctrl+Shift+digit;
 *  once all ten are taken it asks for a combination instead. */
function DeviceHotkeyAssign({ id, onDone }: { id: string; onDone: (list: Device[]) => void }) {
  const [listening, setListening] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const assign = (combo: string | null) =>
    invoke<Device[]>("device_hotkey_assign", { id, combo })
      .then((list) => {
        setError(null);
        onDone(list);
      })
      .catch((e) => {
        if (combo === null && String(e) === NO_FREE_DIGIT) setListening(true);
        else setError(String(e));
      });
  const held = useComboCapture(listening, () => setListening(false), (c) => assign(c));
  return (
    <div className="hk-row">
      {listening ? (
        <>
          <button
            className="hk-field listening"
            onClick={() => setListening(false)}
            title="Press a key combination (Esc to cancel)"
          >
            {keycaps(held.map((m) => comboParts(m)[0]))}
            <span className="hk-prompt">{held.length ? "+ a key…" : "press a combination…"}</span>
          </button>
          <span className="dim-sm">Ctrl+Shift+1 to 0 are taken</span>
        </>
      ) : (
        <span className="fe-btn mono" onClick={() => assign(null)}>
          assign
        </span>
      )}
      {error && <span className="hk-error">{error}</span>}
    </div>
  );
}

/** A preset without a hotkey: "assign" waits for a combination the user
 *  presses; nothing is picked for them (Q-29). */
function PresetHotkeyAssign({ name, onDone }: { name: string; onDone: (list: HotkeyInfo[]) => void }) {
  const [listening, setListening] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const held = useComboCapture(
    listening,
    () => setListening(false),
    (combo) =>
      invoke<HotkeyInfo[]>("preset_hotkey_assign", { name, combo })
        .then((list) => {
          setError(null);
          onDone(list);
        })
        .catch((e) => setError(String(e))),
  );
  return (
    <div className="hk-row">
      {listening ? (
        <button
          className="hk-field listening"
          onClick={() => setListening(false)}
          title="Press a key combination (Esc to cancel)"
        >
          {keycaps(held.map((m) => comboParts(m)[0]))}
          <span className="hk-prompt">{held.length ? "+ a key…" : "press a combination…"}</span>
        </button>
      ) : (
        <span
          className="fe-btn mono"
          onClick={() => {
            setError(null);
            setListening(true);
          }}
        >
          assign…
        </span>
      )}
      {error && <span className="hk-error">{error}</span>}
    </div>
  );
}

/** `device_hotkey_assign`'s "every digit is taken" (lib.rs NO_FREE_DIGIT). */
const NO_FREE_DIGIT = "no free Ctrl+Shift+digit";

/** Open settings panels, innermost last: Esc closes only the top one. */
const modalStack: number[] = [];
let modalSerial = 0;

/** The centered settings panel (device settings, hotkey settings, …): a
 *  heading, the thing's name, then one section per setting. Closes on ×, a
 *  click outside or Esc. One opened from inside another stacks above it. */
function SettingsModal({
  heading,
  title,
  onClose,
  onPopOut,
  children,
}: {
  heading: string;
  title: React.ReactNode;
  onClose: () => void;
  /** Offered as ⧉ beside ×: the same content in its own window. */
  onPopOut?: () => void;
  children: React.ReactNode;
}) {
  const [me] = useState(() => ++modalSerial);
  const depth = useRef(0);
  if (!modalStack.includes(me)) {
    depth.current = modalStack.length;
    modalStack.push(me);
  }
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    if (!modalStack.includes(me)) modalStack.push(me);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && modalStack[modalStack.length - 1] === me) closeRef.current();
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      const i = modalStack.indexOf(me);
      if (i >= 0) modalStack.splice(i, 1);
    };
  }, [me]);
  const z = 590 + depth.current * 20;
  return createPortal(
    <>
      <div className="hist-backdrop" style={{ zIndex: z }} onClick={onClose} />
      <div className="palette dev-modal" style={{ zIndex: z + 10 }}>
        <div className="dev-modal-head">
          <span className="mono lab-label">{heading}</span>
          {onPopOut && (
            <span className="row-act dev-modal-pop" title="Pop out into its own window" onClick={onPopOut}>
              ⧉
            </span>
          )}
          <span className="row-act" title="Close (Esc)" onClick={onClose}>
            ×
          </span>
        </div>
        <div className="dev-modal-name">{title}</div>
        {children}
      </div>
    </>,
    document.body,
  );
}

/** A preset's name in its settings: commits on Enter or leaving the field.
 *  `fresh` = a preset just made with a placeholder name: it comes selected. */
function PresetNameField({
  name,
  fresh,
  onRename,
}: {
  name: string;
  fresh: boolean;
  onRename: (to: string) => Promise<unknown>;
}) {
  const [v, setV] = useState(name);
  const [err, setErr] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => setV(name), [name]);
  useEffect(() => {
    if (fresh) input.current?.select();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // Esc drops the typing and lets the key through, so the modal closes as
  // everywhere else; the blur that follows must not save what was dropped.
  const dropped = useRef(false);
  const commit = () => {
    if (dropped.current) return;
    const to = v.trim();
    if (!to || to === name) return setV(name);
    onRename(to)
      .then(() => setErr(null))
      .catch((e) => setErr(String(e)));
  };
  return (
    <div className="dev-sect">
      <span className="room-key">Name</span>
      <input
        className="dev-name-input"
        value={v}
        autoFocus={fresh}
        ref={input}
        onChange={(e) => setV(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") (e.target as HTMLInputElement).blur();
          if (e.key === "Escape") {
            dropped.current = true;
            setV(name);
          }
        }}
        onBlur={commit}
      />
      {err && <span className="dim-sm warn-text">{err}</span>}
    </div>
  );
}

function HotkeyField({
  info,
  onChange,
  showLabel = true,
  extra,
}: {
  info: HotkeyInfo;
  onChange: (list: HotkeyInfo[]) => void;
  /** Off where the context already names the action (a device's settings). */
  showLabel?: boolean;
  /** More actions in its settings, after reset (a device's "remove"). */
  extra?: React.ReactNode;
}) {
  const [listening, setListening] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [opts, setOpts] = useState(false);

  const set = (patch: { combo?: string; enabled?: boolean; popup?: boolean; hold?: string }) =>
    invoke<HotkeyInfo[]>("hotkey_set", {
      id: info.id,
      combo: patch.combo ?? null,
      enabled: patch.enabled ?? null,
      popup: patch.popup ?? null,
      hold: patch.hold ?? null,
    })
      .then((list) => {
        setError(null);
        onChange(list);
      })
      .catch((e) => setError(String(e)));

  const held = useComboCapture(listening, () => setListening(false), (combo) => set({ combo }));
  const caps = keycaps;
  return (
    <div className="hk-row">
      {showLabel && <span className="set-key">{info.label}</span>}
      <div
        className={`switch ${info.enabled ? "on" : ""}`}
        title={info.enabled ? "On: works from any app" : "Off: your combination is kept for when you switch it back on"}
        onClick={() => set({ enabled: !info.enabled })}
      >
        <div className="knob" />
      </div>
      <button
        className={`hk-field ${listening ? "listening" : ""} ${info.enabled ? "" : "off"}`}
        onClick={() => {
          setError(null);
          setListening((l) => !l);
        }}
        title={listening ? "Press a key combination (Esc to cancel)" : "Click, then press a new combination"}
      >
        {listening ? (
          <>
            {caps(held.map((m) => comboParts(m)[0]))}
            <span className="hk-prompt">{held.length ? "+ a key…" : "press a combination…"}</span>
          </>
        ) : (
          caps(comboParts(info.combo))
        )}
      </button>
      {/* Everything else lives in its settings, so the row stays one clean line. */}
      <span className="row-act" title="Settings for this hotkey" onClick={() => setOpts(true)}>
        ⚙
      </span>
      {error && <span className="hk-error">{error}</span>}
      {opts && (
        <SettingsModal
          heading="HOTKEY SETTINGS"
          title={
            <>
              <b>{info.label}</b>
              <span className="hk-caps">{caps(comboParts(info.combo))}</span>
            </>
          }
          onClose={() => setOpts(false)}
        >
          {info.id !== "open_app" && (
          <div className="dev-sect">
            <div className="room-row">
              <div className={`switch ${info.popup ? "on" : ""}`} onClick={() => set({ popup: !info.popup })}>
                <div className="knob" />
              </div>
              <span className="room-key">Show a popup</span>
            </div>
            <span className="dim-sm">
              {info.id === "ab_flip"
                ? "Names the side you switched to. Never during a blind test."
                : "Names the device and its preset."}
            </span>
          </div>
          )}
          {info.id === "ab_flip" && (
            <div className="dev-sect">
              <div className="room-row">
                <div
                  className={`switch ${info.hold ? "on" : ""}`}
                  onClick={() => set({ hold: info.hold ? "off" : "to_flat" })}
                >
                  <div className="knob" />
                </div>
                <span className="room-key">Hold to compare</span>
              </div>
              <span className="dim-sm">
                Hold the hotkey to switch, let go to switch back. Blind tests still switch on each press.
              </span>
              {info.hold && (
                <>
                  <div className="room-row">
                    <div className="seg seg-sm">
                      <span
                        className={`seg-opt ${info.hold === "to_flat" ? "on" : ""}`}
                        onClick={() => set({ hold: "to_flat" })}
                      >
                        hold for flat
                      </span>
                      <span
                        className={`seg-opt ${info.hold === "from_flat" ? "on" : ""}`}
                        onClick={() => set({ hold: "from_flat" })}
                      >
                        hold for your EQ
                      </span>
                    </div>
                  </div>
                  <span className="dim-sm">
                    {info.hold === "to_flat"
                      ? "You hear your EQ; holding plays flat."
                      : "You hear flat; holding plays your EQ."}
                  </span>
                </>
              )}
            </div>
          )}
          <div className="dev-sect">
            <div className="room-row">
              <span
                className={`fe-btn mono ${info.combo === info.default ? "disabled" : ""}`}
                title={`Back to ${fmtCombo(info.default)}`}
                onClick={() => info.combo !== info.default && set({ combo: info.default })}
              >
                reset to {fmtCombo(info.default)}
              </span>
              {extra}
            </div>
            {error && <span className="hk-error">{error}</span>}
          </div>
        </SettingsModal>
      )}
    </div>
  );
}

const FC_RANGE: [number, number] = [10, 23500];
const Q_RANGE: [number, number] = [0.05, 50];

/** Main → filter-editor window: the filter it shows (follows the selection). */
/** The EQ graph's ghosts, for another graph to draw the same way (ADR-0021). */
type GhostView = { overlay: Overlay; prefs: GhostPrefs; ear: Ear; split: boolean };
type FeSync = {
  index: number | null;
  filter: EqFilter | null;
  freqs: number[];
  totalDb: number[];
  /** The EQ graph's ghosts, drawn in the editor's plot too. */
  ghosts: GhostView | null;
  /** "Your EQ" is on in the EQ view. */
  showEq: boolean;
};
/** Filter-editor window → main: everything the editor can do. */
type FeCmd =
  | { type: "patch"; patch: Partial<EqFilter>; immediate: boolean }
  | { type: "gesture"; label: string }
  | { type: "duplicate" }
  | { type: "delete" }
  | { type: "slide"; active: boolean };

type FilterShape = { kind: string; fcHz: number; gainDb: number; q: number };

/** This filter's response plus every type's at its Fc and Q, straight from the
 *  engine (`filter_responses`: no planning, no config reads). No debounce: the
 *  newest settings are requested as soon as the previous answer lands, so the
 *  curves follow the hand as fast as the engine replies. */
function useFilterCurves(f: FilterShape, thumbGain: number) {
  const [res, setRes] = useState<{ freqs: number[]; own: number[]; byKind: Record<string, number[]> } | null>(null);
  const busy = useRef(false);
  const next = useRef<(() => void) | null>(null);
  useEffect(() => {
    const run = () => {
      busy.current = true;
      const own = { enabled: true, kind: f.kind, fcHz: f.fcHz, gainDb: f.gainDb, q: f.q };
      const thumbs = KINDS.map((k) => ({ enabled: true, kind: k, fcHz: f.fcHz, gainDb: thumbGain, q: f.q }));
      invoke<{ freqs: number[]; curves: number[][] }>("filter_responses", { filters: [own, ...thumbs] })
        .then((r) =>
          setRes({
            freqs: r.freqs,
            own: r.curves[0],
            byKind: Object.fromEntries(KINDS.map((k, n) => [k, r.curves[n + 1]])),
          }),
        )
        .catch(() => {})
        .finally(() => {
          busy.current = false;
          const n = next.current;
          next.current = null;
          n?.();
        });
    };
    if (busy.current) next.current = run;
    else run();
  }, [f.kind, f.fcHz, f.gainDb, f.q, thumbGain]);
  return res;
}

/** The large filter editor (Q-27), as a popover over the EQ page or as the body
 *  of its own window. Everything edits the same model as the graph and strip. */
function FilterEditor({
  mode,
  filter,
  freqs,
  totalDb,
  ghosts,
  showEq = true,
  pos,
  onPatch,
  onGesture,
  onDuplicate,
  onDelete,
  onPopOut,
  onSlide,
  onClose,
}: {
  mode: "popover" | "window";
  filter: EqFilter;
  freqs: number[];
  /** The whole chain's response (no preamp), drawn faintly for context. */
  totalDb: number[];
  /** The EQ graph's ghosts (target, measurement…), drawn behind, as they're switched on there. */
  ghosts?: GhostView | null;
  /** Draw the whole EQ's line (off when "Your EQ" is off in the EQ view). */
  showEq?: boolean;
  pos?: { left: number; bottom: number };
  /** Change the filter. `immediate` = write now (typed values, clicks). */
  onPatch: (patch: Partial<EqFilter>, immediate: boolean) => void;
  /** A gesture finished: record it in the undo graph. */
  onGesture: (label: string) => void;
  onDuplicate: () => void;
  onDelete: () => void;
  onPopOut?: () => void;
  /** A slider is held (true) or let go (false): main protects the value meanwhile. */
  onSlide?: (active: boolean) => void;
  onClose?: () => void;
}) {
  const [hoverKind, setHoverKind] = useState<string | null>(null);
  const [draft, setDraft] = useState<{ fc?: string; gain?: string; q?: string }>({});
  const usesGain = GAIN_KINDS.has(filter.kind);
  // Thumbnails use the filter's own Fc and Q. A gain under 1 dB would draw the
  // gain types flat, so they're shown at +6 dB then (and say so).
  const thumbGain = Math.abs(filter.gainDb) >= 1 ? filter.gainDb : 6;
  const curves = useFilterCurves(filter, thumbGain);

  useEffect(() => {
    if (mode !== "popover" || !onClose) return;
    const key = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [mode, onClose]);

  // The big plot: this filter in its color, the whole chain dashed behind it.
  const W = 576;
  const H = 180;
  const pad = { l: 34, r: 8, t: 8, b: 18 };
  const lf0 = Math.log10(FMIN);
  const lf1 = Math.log10(20000);
  const xOf = (f: number) => pad.l + ((Math.log10(f) - lf0) / (lf1 - lf0)) * (W - pad.l - pad.r);
  const ownFreqs = curves?.freqs ?? freqs;
  const ownDb = curves?.own ?? filter.responseDb;
  const finite = (xs: number[]) => xs.filter((v) => Number.isFinite(v)).map(Math.abs);
  const peak = Math.max(6, ...finite(ownDb), ...finite(totalDb), ghosts ? ghostPeak(ghosts.overlay, ghosts.prefs) : 0);
  const range = Math.min(36, Math.ceil((peak + 1) / 3) * 3);
  const yOf = (db: number) =>
    pad.t + ((range - Math.max(-range, Math.min(range, Number.isFinite(db) ? db : -range))) / (2 * range)) * (H - pad.t - pad.b);
  const color = !usesGain ? "var(--ink)" : filter.gainDb >= 0 ? "var(--boost)" : "var(--cut)";
  const fcIdx = ownFreqs.reduce(
    (best, f, n) => (Math.abs(Math.log(f / filter.fcHz)) < Math.abs(Math.log(ownFreqs[best] / filter.fcHz)) ? n : best),
    0,
  );

  // One control row: a slider (log for Fc and Q) and a number box.
  const row = (key: "fc" | "gain" | "q", label: string, unit: string, value: number, enabled: boolean) => {
    const log = key !== "gain";
    const [lo, hi] = key === "fc" ? FC_RANGE : key === "q" ? Q_RANGE : [-30, 30];
    const field = key === "fc" ? "fcHz" : key === "gain" ? "gainDb" : "q";
    const set = (v: number, immediate: boolean) =>
      onPatch({ [field]: Math.max(lo, Math.min(hi, v)) } as Partial<EqFilter>, immediate);
    const shown = key === "fc" ? fmtHz(value) : key === "q" ? fmtQ(value) : fmtGain(value);
    return (
      <div className={`fe-row ${enabled ? "" : "unused"}`} key={key}>
        <span className="mono fe-label">{label}</span>
        <input
          type="range"
          disabled={!enabled}
          min={log ? Math.log10(lo) : lo}
          max={log ? Math.log10(hi) : hi}
          step={log ? 0.001 : 0.1}
          value={log ? Math.log10(value) : value}
          onChange={(e) => set(log ? Math.pow(10, +e.target.value) : +e.target.value, false)}
          // A slide is one gesture: while held, replies from the engine can't
          // snap the value back (onSlide); on release the final value is
          // written at once and recorded as one undo step. Window-level
          // listeners, because the release often lands off the thumb.
          onPointerDown={(e) => {
            const el = e.currentTarget;
            onSlide?.(true);
            const end = () => {
              window.removeEventListener("pointerup", end, true);
              window.removeEventListener("pointercancel", end, true);
              onSlide?.(false);
              set(log ? Math.pow(10, +el.value) : +el.value, true);
              onGesture(`${label} slid`);
            };
            window.addEventListener("pointerup", end, true);
            window.addEventListener("pointercancel", end, true);
          }}
          onKeyUp={(e) => {
            if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End"].includes(e.key))
              return;
            const el = e.currentTarget;
            set(log ? Math.pow(10, +el.value) : +el.value, true);
            onGesture(`${label} nudged`);
          }}
        />
        <input
          className="mono fe-num"
          disabled={!enabled}
          value={draft[key] ?? shown}
          onChange={(e) => setDraft((d) => ({ ...d, [key]: e.target.value }))}
          onBlur={() => {
            const txt = draft[key];
            setDraft((d) => ({ ...d, [key]: undefined }));
            if (txt === undefined) return;
            const v = parseFloat(txt.trim().replace(/k$/i, "e3").replace(",", "."));
            if (Number.isFinite(v)) {
              set(v, true);
              onGesture(`${label} typed`);
            }
          }}
          onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
        />
        <span className="dim-sm fe-unit">{enabled ? unit : "not used"}</span>
      </div>
    );
  };

  const shownKind = hoverKind ?? filter.kind;
  const thumbRange = Math.max(6, Math.abs(thumbGain)) + 3;
  const body = (
    <div className={`filter-editor ${mode}`} style={mode === "popover" && pos ? pos : undefined}>
      <div className="fe-head">
        <span className="mono fe-title">{filter.kind}</span>
        <span className="dim-sm">{TYPE_INFO[filter.kind]?.name}</span>
        <span className="spacer" />
        <span
          className={`fe-btn mono ${filter.enabled ? "on" : ""}`}
          // On/off is live state, not history (it destroys nothing): no undo step.
          onClick={() => onPatch({ enabled: !filter.enabled }, true)}
        >
          {filter.enabled ? "on" : "off"}
        </span>
        <span className="fe-btn mono" onClick={onDuplicate}>
          duplicate
        </span>
        <span className="fe-btn mono" onClick={onDelete}>
          delete
        </span>
        {onPopOut && (
          <span className="fe-icon" title="open in its own window" onClick={onPopOut}>
            ⇱
          </span>
        )}
        {onClose && (
          <span className="fe-icon" title="close (Esc)" onClick={onClose}>
            ×
          </span>
        )}
      </div>

      <svg className="fe-plot" viewBox={`0 0 ${W} ${H}`}>
        {[100, 1000, 10000].map((f) => (
          <line key={f} x1={xOf(f)} x2={xOf(f)} y1={pad.t} y2={H - pad.b} className="grid-minor" />
        ))}
        <line x1={pad.l} x2={W - pad.r} y1={yOf(0)} y2={yOf(0)} className="fe-zero" />
        {ghosts && (
          <GhostLayers
            overlay={ghosts.overlay}
            prefs={ghosts.prefs}
            ear={ghosts.ear}
            split={ghosts.split}
            drawn={totalDb}
            xOf={xOf}
            yOf={yOf}
            plot={{ x0: pad.l, x1: W - pad.r, y0: pad.t, y1: H - pad.b }}
            id={`fe-${mode}-ghosts`}
          />
        )}
        {showEq && <path d={pathFrom(freqs, totalDb, xOf, yOf)} className="fe-total" />}
        <path d={pathFrom(ownFreqs, ownDb, xOf, yOf)} fill="none" stroke={color} strokeWidth="2.2" />
        <circle cx={xOf(filter.fcHz)} cy={yOf(ownDb[fcIdx] ?? 0)} r="5" fill="none" stroke={color} strokeWidth="2" />
        <g className="axis">
          {[100, 1000, 10000].map((f) => (
            <text key={f} x={xOf(f)} y={H - 4} textAnchor="middle">
              {fmtHz(f)}
            </text>
          ))}
          {[range, 0, -range].map((db) => (
            <text key={db} x={pad.l - 6} y={yOf(db) + 3.5} textAnchor="end">
              {db === 0 ? "0" : fmtGain(db)}
            </text>
          ))}
        </g>
      </svg>

      <div className="fe-controls">
        {row("fc", "Fc", "Hz", filter.fcHz, true)}
        {row("gain", "Gain", "dB", filter.gainDb, usesGain)}
        {row("q", "Q", "", filter.q, true)}
      </div>

      <div className="fe-types" onMouseLeave={() => setHoverKind(null)}>
        {KINDS.map((k) => {
          const db = curves?.byKind[k];
          const tx = (f: number) => 3 + ((Math.log10(f) - lf0) / (lf1 - lf0)) * 106;
          const ty = (v: number) =>
            3 + ((thumbRange - Math.max(-thumbRange, Math.min(thumbRange, Number.isFinite(v) ? v : -thumbRange))) / (2 * thumbRange)) * 30;
          const current = filter.kind === k;
          return (
            <div
              key={k}
              className={`fe-type ${current ? "current" : ""}`}
              onMouseEnter={() => setHoverKind(k)}
              onClick={() => {
                if (current) return;
                onPatch({ kind: k }, true);
                onGesture(`type → ${k}`);
              }}
            >
              <svg viewBox="0 0 112 36" className="fe-thumb">
                <line x1="3" x2="109" y1={ty(0)} y2={ty(0)} className="fe-zero" />
                {db && curves && (
                  <path d={pathFrom(curves.freqs, db, tx, ty)} style={current ? { stroke: color } : undefined} />
                )}
              </svg>
              <span className="mono fe-code">{k}</span>
            </div>
          );
        })}
      </div>
      {/* Every description stacked in one grid cell, only the shown one visible:
          the box is always as tall as the longest, so hovering never jumps. */}
      <div className="fe-desc">
        {KINDS.map((k) => (
          <div key={k} className={`fe-desc-item ${k === shownKind ? "" : "hidden"}`}>
            <b>{`${k} · ${TYPE_INFO[k]?.name}`}</b>
            <span>{TYPE_INFO[k]?.desc}</span>
          </div>
        ))}
      </div>
      <span className="dim-sm">
        {Math.abs(filter.gainDb) >= 1 ? "Previews use this filter's settings." : "Previews use this filter's settings, at +6 dB."}
      </span>
    </div>
  );
  return mode === "popover" ? createPortal(body, document.body) : body;
}

/** The filter editor in its own window (Q-27, Q-20 pattern): main owns the
 *  truth and sends `fe-sync` (the selected filter, so it stays linked when you
 *  pick another); this window sends `fe-cmd` back. Edits apply locally at once
 *  so sliders don't wait for the round trip, then the next sync takes over. */
function PopoutFilter() {
  const [sync, setSync] = useState<FeSync | null>(null);
  const [local, setLocal] = useState<Partial<EqFilter>>({});
  const lastLocal = useRef(0);
  const shownIndex = useRef<number | null>(null);

  useEffect(() => {
    // Say hello only after the listener is registered (the reply is a one-shot).
    let un: (() => void) | undefined;
    let gone = false;
    listen<FeSync>("fe-sync", (e) => {
      if (gone) return;
      const switched = e.payload.index !== shownIndex.current;
      shownIndex.current = e.payload.index;
      // Keep our own just-made edits until main has caught up with them.
      if (switched || Date.now() - lastLocal.current > 250) setLocal({});
      setSync(e.payload);
    }).then((f) => {
      if (gone) {
        f();
        return;
      }
      un = f;
      emitTo("main", "fe-hello", {});
    });
    return () => {
      gone = true;
      un?.();
    };
  }, []);

  const send = (cmd: FeCmd) => emitTo("main", "fe-cmd", cmd).catch(() => {});
  if (!sync) return <div className="fe-window-empty dim">waiting for the main window…</div>;
  if (sync.index == null || !sync.filter)
    return <div className="fe-window-empty dim">Select one of your filters in the main window.</div>;
  // Its arrows, Tab and Delete are OS shortcuts while this window has focus
  // (Q-20: no DOM keys here); a number field with the caret keeps them.
  const typing = (e: React.FocusEvent) => {
    const el = e.target as HTMLInputElement;
    const text = el.tagName === "INPUT" && el.type !== "range";
    invoke("filter_typing", { typing: text && e.type === "focus" }).catch(() => {});
  };
  return (
    <div className="fe-window" onFocus={typing} onBlur={typing}>
      <FilterEditor
        mode="window"
        filter={{ ...sync.filter, ...local }}
        freqs={sync.freqs}
        totalDb={sync.totalDb}
        ghosts={sync.ghosts}
        showEq={sync.showEq}
        onPatch={(patch, immediate) => {
          lastLocal.current = Date.now();
          setLocal((l) => ({ ...l, ...patch }));
          send({ type: "patch", patch, immediate });
        }}
        onGesture={(label) => send({ type: "gesture", label })}
        onDuplicate={() => send({ type: "duplicate" })}
        onDelete={() => send({ type: "delete" })}
        onSlide={(active) => send({ type: "slide", active })}
      />
    </div>
  );
}

export default function App() {
  // Pop-out windows render only their view (fed over events). Constant per
  // window lifetime, so the early returns are hook-safe.
  if (IS_HISTORY_WINDOW) return <PopoutHistory />;
  if (IS_DIFF_WINDOW) return <PopoutDiff />;
  if (IS_FILTER_WINDOW) return <PopoutFilter />;
  if (IS_SCOPE_SPEC_WINDOW) return <PopoutScopeSpec />;
  if (IS_SCOPE_FFT_WINDOW) return <PopoutScopeFft />;
  if (IS_OSD_WINDOW) return <OsdNotice />;
  if (IS_EQVIEW_WINDOW) return <PopoutEqView />;
  if (IS_TARGET_WINDOW) return <PopoutTargetEditor />;
  // eslint-disable-next-line react-hooks/rules-of-hooks
  return <MainApp />;
}

/** The brief on-screen notice after a device hotkey: which device is now playing
 *  and its preset. The window can't take focus. It shows itself once the new
 *  text is painted (never blank); the backend hides it. */
function OsdNotice() {
  const [text, setText] = useState<{ title: string; detail: string; n: number } | null>(null);
  useEffect(() => {
    const load = () =>
      invoke<{ title: string; detail: string; on: boolean }>("osd_text")
        .then((t) => {
          if (!t.on) return;
          // A new key remounts the card, so the fade-in plays on every notice.
          setText((cur) => ({ title: t.title, detail: t.detail, n: (cur?.n ?? 0) + 1 }));
        })
        .catch(() => {});
    load();
    const u = listen("osd", load);
    return () => {
      u.then((f) => f());
    };
  }, []);
  useEffect(() => {
    // Straight after the commit: a hidden page may never run animation frames.
    if (!text) return;
    import("@tauri-apps/api/window").then(({ getCurrentWindow }) => getCurrentWindow().show()).catch(() => {});
  }, [text]);
  return (
    <div className="osd" key={text?.n ?? 0}>
      {text && (
        <>
          <b>{text.title}</b>
          {text.detail && <span className="dim-sm">{text.detail}</span>}
        </>
      )}
    </div>
  );
}

function MainApp() {
  const [state, setStateRaw] = useState<EqState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [, setSelected] = useState<number | null>(null);
  const [multiSel, setMultiSel] = useState<ReadonlySet<number>>(new Set());
  const multiSelRef = useRef<ReadonlySet<number>>(new Set());
  multiSelRef.current = multiSel;
  const anchorSelRef = useRef<number | null>(null);

  const selectOnly = (i: number | null) => {
    setSelected(i);
    setMultiSel(i == null ? new Set() : new Set([i]));
    anchorSelRef.current = i;
  };
  const [presets, setPresets] = useState<PresetsState>({ presets: [], active: null });
  const [menuOpen, setMenuOpen] = useState(false);
  const [eqMenu, setEqMenu] = useState(false);
  const [typeMenu, setTypeMenu] = useState<{ i: number; x: number; y: number } | null>(null);
  /** The large filter editor's popover (Q-27): where it opened, if open. */
  const [editor, setEditor] = useState<{ left: number; bottom: number } | null>(null);
  /** Which filter the editor shows, popover and window alike: follows the selection. */
  const [feIndex, setFeIndex] = useState<number | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const noticeTimer = useRef<number | null>(null);

  // ---- deliberate-hover tooltip layer: 1.5 s still hover, motion re-arms ----
  const [tip, setTip] = useState<{ content: React.ReactNode; x: number; y: number } | null>(null);
  const tipShown = useRef(false);
  const tipTimer = useRef<number | null>(null);
  const tipAnchor = useRef<{ x: number; y: number } | null>(null);
  /** The element the tip belongs to. A click often removes it (a menu row that
   *  closes its menu), and a removed element never fires mouseleave, so the tip
   *  must check it's still there, or it sticks forever. */
  const tipEl = useRef<HTMLElement | null>(null);
  /** Pressed on the current element: no tip until the mouse leaves it. */
  const tipMuted = useRef(false);

  const clearTip = () => {
    if (tipTimer.current != null) window.clearTimeout(tipTimer.current);
    tipTimer.current = null;
    tipAnchor.current = null;
    tipShown.current = false;
    setTip(null);
  };

  const armTip = (content: React.ReactNode, x: number, y: number, el: HTMLElement) => {
    if (tipMuted.current) return;
    tipAnchor.current = { x, y };
    tipEl.current = el;
    if (tipTimer.current != null) window.clearTimeout(tipTimer.current);
    tipTimer.current = window.setTimeout(() => {
      tipTimer.current = null;
      if (!el.isConnected) return;
      tipShown.current = true;
      setTip({ content, x, y });
    }, 1500);
  };

  // While a tip shows, any pointer motion off its element (or with the element
  // gone) dismisses it: the safety net for every way a mouseleave can go missing.
  useEffect(() => {
    if (!tip) return;
    const move = (e: PointerEvent) => {
      const el = tipEl.current;
      if (!el || !el.isConnected || !el.contains(e.target as Node)) clearTip();
    };
    document.addEventListener("pointermove", move);
    return () => document.removeEventListener("pointermove", move);
  }, [tip]);

  const tipProps = (content: React.ReactNode) => ({
    onMouseEnter: (e: React.MouseEvent) => {
      tipMuted.current = false;
      armTip(content, e.clientX, e.clientY, e.currentTarget as HTMLElement);
    },
    onMouseMove: (e: React.MouseEvent) => {
      if (tipShown.current) return; // once shown, small motion keeps it
      const a = tipAnchor.current;
      if (!a || Math.hypot(e.clientX - a.x, e.clientY - a.y) > 6) {
        armTip(content, e.clientX, e.clientY, e.currentTarget as HTMLElement); // moved → restart the clock
      }
    },
    onMouseLeave: () => {
      tipMuted.current = false;
      clearTip();
    },
    onMouseDown: () => {
      tipMuted.current = true;
      clearTip();
    },
  });

  const showNotice = (msg: string) => {
    setNotice(msg);
    if (noticeTimer.current != null) window.clearTimeout(noticeTimer.current);
    noticeTimer.current = window.setTimeout(() => setNotice(null), 6000);
  };
  const svgRef = useRef<SVGSVGElement>(null);
  // The EQ graph's real pixel size: the SVG draws 1:1 at whatever size its panel is.
  const [gsize, setGsize] = useState({ w: GW, h: GH });
  const stateRef = useRef<EqState | null>(null);
  stateRef.current = state;
  /** Set the EQ state AND its ref at once. Edits record their history step
   *  from the ref on a timeout; after an `await` (paste reads the clipboard)
   *  React may not have rendered by then, and a ref only updated on render
   *  made the step look like "no change", so it was never recorded. */
  const setState = (s: EqState | null) => {
    stateRef.current = s;
    setStateRaw(s);
  };
  // Per-ear EQ (Q-28). `raw` is the backend's full state, both ears; `state`
  // is the active ear of it (`projectEar`), which everything else edits.
  const [raw, setRaw] = useState<EqState | null>(null);
  const rawRef = useRef<EqState | null>(null);
  const readPref = <T extends string>(key: string, ok: readonly T[], dflt: T): T => {
    try {
      const v = localStorage.getItem(key);
      return ok.includes(v as T) ? (v as T) : dflt;
    } catch {
      return dflt;
    }
  };
  const writePref = (key: string, v: string) => {
    try {
      localStorage.setItem(key, v);
    } catch {
      /* per-viewer nicety only */
    }
  };
  // A Left or Right view decides the ear; Both and Split keep the last one picked.
  const [ear, setEarState] = useState<Ear>(() => {
    const v = readPref("fletcher.earview", ["left", "right", "both", "split"] as const, "left");
    return v === "left" || v === "right" ? v : readPref("fletcher.ear", ["left", "right"] as const, "left");
  });
  const earRef = useRef<Ear>(ear);
  earRef.current = ear;
  // Both ears unless you pick one (owner, 2026-11-04): per-ear editing splits
  // the preset by itself, and showing one ear then looked like a choice.
  const [earView, setEarViewState] = useState<EarView>(() =>
    readPref("fletcher.earview", ["left", "right", "both", "split"] as const, "both"),
  );
  const earViewRef = useRef(earView);
  earViewRef.current = earView;
  // L+R (ADR-0026, issue #22): in the Both and Split views, whatever you do to
  // the ear you're editing happens to the other too (its response moves by
  // the same amount). Left and Right stay explicit.
  const [earLink, setEarLinkState] = useState(() => readPref("fletcher.earlink", ["on", "off"] as const, "off") === "on");
  const earLinkRef = useRef(earLink);
  earLinkRef.current = earLink;
  /** Where the current L+R gesture started: both ears as the preset had them.
   *  Every step is mirrored from here (so a drag is live and never piles up);
   *  cleared when a gesture ends or anything else changes the chains. */
  const mirrorBase = useRef<{ preset: string | null; ear: Ear; base: ChainSnap; other: ChainSnap } | null>(null);
  const linkOn = () =>
    earLinkRef.current && !!rawRef.current?.split && (earViewRef.current === "both" || earViewRef.current === "split");
  const setEarLink = (on: boolean) => {
    mirrorBase.current = null;
    setEarLinkState(on);
    writePref("fletcher.earlink", on ? "on" : "off");
  };
  const [ghost, setGhostState] = useState(() => readPref("fletcher.ghost", ["on", "off"] as const, "off") === "on");
  const setGhost = (on: boolean) => {
    setGhostState(on);
    writePref("fletcher.ghost", on ? "on" : "off");
  };
  // ---- targets and measurements (ADR-0021) ----
  const [ghosts, setGhostsState] = useState<GhostPrefs>(readGhosts);
  const setGhosts = (p: GhostPrefs) => {
    setGhostsState(p);
    writeGhosts(p);
  };
  const [overlay, setOverlay] = useState<Overlay | null>(null);
  /** Why the ghosts couldn't be fetched, shown in the EQ view (never silent). */
  const [overlayError, setOverlayError] = useState<string | null>(null);
  const [targetLib, setTargetLib] = useState<TargetLibrary | null>(null);
  const loadTargets = () => invoke<TargetLibrary>("targets").then(setTargetLib).catch(() => {});
  const [hpRows, setHpRows] = useState<HeadphoneRow[]>([]);
  const loadHpRows = () => invoke<HeadphoneRow[]>("headphone_bindings").then(setHpRows).catch(() => {});
  /** The target editor (Settings › TARGETS): null = closed, `initial` null = new. */
  const [targetEdit, setTargetEdit] = useState<{ initial: UserTarget | null } | null>(null);
  // The target editor's window (satellite.ts): popping out carries the
  // modal's unsaved draft there; the window reports saves back.
  const teDraftRef = useRef<EditorDraft | null>(null);
  const [teState, setTeState] = useState<Omit<TeState, "library">>({ draft: null, seq: 0 });
  useSatelliteHost<TeState, TeCmd>(TE_CHANNEL, { ...teState, library: targetLib }, (c) => {
    if (c.type === "saved") setTargetLib(c.lib);
    else setTeState((s) => ({ ...s, draft: null }));
  });
  const popOutTargetEditor = () => {
    const draft = teDraftRef.current;
    if (!draft) return;
    setTeState((s) => ({ draft, seq: s.seq + 1 }));
    setTargetEdit(null);
    openSatellite("targeteditor", "Fletcher — target", 600, 720).catch((e) => showNotice(String(e)));
  };
  /** Settings › TARGETS › import: a response file, and optionally preference
   *  bounds (two files; the backend tells upper from lower by their levels). */
  const importTarget = async () => {
    try {
      const { open, ask } = await import("@tauri-apps/plugin-dialog");
      const path = await open({
        multiple: false,
        filters: [{ name: "Target (REW text, AutoEq CSV)", extensions: ["txt", "csv", "frd"] }],
      });
      if (typeof path !== "string") return;
      const name = path.split(/[\\/]/).pop()!.replace(/\.[^.]+$/, "");
      let bounds: string[] | null = null;
      if (await ask("Add preference bounds for this target? (two files: the band's upper and lower edges)", { title: "Bounds" })) {
        const picked = await open({ multiple: true, filters: [{ name: "Bounds", extensions: ["txt", "csv", "frd"] }] });
        if (Array.isArray(picked) && picked.length === 2) bounds = picked;
        else if (picked) throw new Error("Bounds need exactly two files: the upper and lower edges.");
      }
      setTargetLib(await invoke<TargetLibrary>("target_import", { name, path, bounds }));
    } catch (e) {
      showNotice(String(e));
    }
  };
  /** An output's headphone, edited from Settings (works while it's unplugged). */
  const [hpEdit, setHpEdit] = useState<HeadphoneRow | { deviceId: string; deviceName: string; headphone: null } | null>(null);
  /** Take a state from the backend: keep both ears, show the active one. */
  const adopt = (s: EqState) => {
    mirrorBase.current = null;
    rawRef.current = s;
    setRaw(s);
    setState(projectEar(s, earRef.current));
  };
  /** One ear's chain as the PRESET has it (its saved file), never what's
   *  playing: on side B, or mid-preview, fletcher.txt holds something else.
   *  The one source for history roots and for "the other ear". Without a
   *  preset, the live chain is all there is. */
  const earSnap = (s: EqState, e: Ear): ChainSnap => {
    if (s.ears) return e === "right" ? (s.ears.right ?? s.ears.filters) : s.ears.filters;
    return s.filters
      .filter((f) => f.sourceFile === OWN_FILE)
      .map(({ enabled, kind, fcHz, gainDb, q }) => ({ enabled, kind, fcHz, gainDb, q }));
  };
  /** A chain for `e` (default: the active ear), as the backend's (filters,
   *  right) pair: the other ear keeps what it has now. Unsplit: one chain. */
  const withOtherEar = (mine: ChainSnap, e: Ear = earRef.current): { filters: ChainSnap; right: ChainSnap | null } => {
    const r = rawRef.current;
    if (!r?.split) return { filters: mine, right: null };
    const other = earSnap(r, otherEar(e));
    return e === "left" ? { filters: mine, right: other } : { filters: other, right: mine };
  };
  const dragging = useRef(false);
  const pushTimer = useRef<number | null>(null);

  const refresh = () =>
    invoke<EqState>("eq_state")
      .then((s) => {
        adopt(s);
        setError(null);
      })
      .catch((e) => setError(String(e)));

  const [ab, setAb] = useState<AbInfo>({ side: "a", levelDb: -8, shortfallDb: 0, matched: true, measured: false });
  const abRef = useRef(ab);
  abRef.current = ab;
  /** On side B the EQ page shows Flat, not the preset, and an edit is built
   *  from what's shown: it would be saved over the preset (TB-54). So B is
   *  for listening only. True = refused (and says why). */
  const editBlocked = () => {
    if (abRef.current.side !== "b") return false;
    showNotice("You're hearing B (Flat). Switch to A to edit.");
    return true;
  };
  const [devices, setDevices] = useState<Device[]>([]);
  const [deviceMenu, setDeviceMenu] = useState(false);
  /** The device whose settings panel is open (null = closed). */
  const [deviceCfg, setDeviceCfg] = useState<string | null>(null);
  const cfgDevice = devices.find((d) => d.id === deviceCfg) ?? null;
  // The EQ graph's ghosts: fetched when what they show changes (the output,
  // its headphone, the target, smoothing), not on every edit. Measurement +
  // EQ is drawn from the live curve, so it follows a drag.
  const defaultDevice = devices.find((d) => d.isDefault) ?? null;
  const overlayKey = JSON.stringify([
    anyGhost(ghosts),
    ghosts.target ? ghosts.targetRef : null,
    ghosts.smoothing,
    defaultDevice?.id,
    defaultDevice?.headphone,
    targetLib,
  ]);
  useEffect(() => {
    if (!anyGhost(ghosts)) return setOverlay(null);
    let live = true;
    invoke<Overlay>("eq_overlay", {
      target: ghosts.target ? ghosts.targetRef : null,
      smoothing: ghosts.smoothing,
    })
      .then((o) => {
        if (!live) return;
        setOverlay(o);
        setOverlayError(null);
      })
      .catch((e) => {
        if (!live) return;
        setOverlay(null);
        setOverlayError(String(e));
      });
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [overlayKey]);
  /** The preset whose settings panel is open (null = closed). */
  const [presetCfg, setPresetCfg] = useState<string | null>(null);
  /** The open settings are for a preset just made (its name gets selected). */
  const cfgFresh = useRef(false);
  /** Delete was clicked once in the preset's settings: the second click deletes. */
  const [delArm, setDelArm] = useState(false);
  const [importing, setImporting] = useState(false);

  /** Rename a preset (from its settings). Its history and hotkey follow. */
  const renamePreset = (from: string, to: string) =>
    invoke<PresetsState>("preset_rename", { from, to }).then((p) => {
      // The backend moved the history files; the tree in memory follows,
      // or its saves would keep going to the old name.
      const owner = histOwner.current;
      if (owner?.preset === from) histOwner.current = { ...owner, preset: to };
      setPresets(p);
      invoke<HotkeyInfo[]>("hotkeys").then(setHotkeyList).catch(() => {});
    });

  // GitHub issue #1: REW's "Export filter settings as text" → a new preset,
  // read exactly as Equalizer APO would play it. Skipped lines are named, never hidden.
  const importRew = async () => {
    try {
      const { open } = await import("@tauri-apps/plugin-dialog");
      const path = await open({
        multiple: false,
        filters: [{ name: "REW filter settings", extensions: ["txt"] }],
      });
      if (typeof path !== "string") return;
      setImporting(true);
      const r = await invoke<{
        preset: string;
        imported: number;
        skipped: { line: number; text: string; reason: string }[];
        state: EqState;
      }>("rew_import", { path });
      adopt(r.state);
      refreshPresets();
      loadOrInitHistory(r.preset, earSnap(r.state, earRef.current));
      setMenuOpen(false);
      const head = `imported ${r.imported} filter${r.imported === 1 ? "" : "s"} from REW as “${r.preset}”`;
      showNotice(
        r.skipped.length === 0
          ? `${head} — it's your active preset now`
          : `${head}. Skipped ${r.skipped.length}: ${r.skipped.map((s) => `line ${s.line} (${s.reason})`).join("; ")}`,
      );
    } catch (e) {
      showNotice(String(e));
    } finally {
      setImporting(false);
    }
  };

  // "A target…" (ADR-0021 step 6): the playing output's headphone fitted to
  // a target, AutoEQ's way, saved as a new preset that then plays.
  const [fitting, setFitting] = useState(false);
  const fitToTarget = (target: TargetRef, name: string) => {
    setFitting(true);
    invoke<{ preset: string; filters: number; state: EqState }>("target_fit", { target, name })
      .then((r) => {
        adopt(r.state);
        refreshPresets();
        loadOrInitHistory(r.preset, earSnap(r.state, earRef.current));
        setMenuOpen(false);
        showNotice(`fitted ${r.filters} filters as “${r.preset}” — it's your active preset now`);
      })
      .catch((e) => showNotice(String(e)))
      .finally(() => setFitting(false));
  };

  const importAeq = (entry: AutoeqEntry) => {
    setImporting(true);
    invoke<EqState>("autoeq_import", { name: entry.name, path: entry.path })
      .then((s) => {
        adopt(s);
        refreshPresets();
        invoke<PresetsState>("presets_state")
          .then((p) => loadOrInitHistory(p.active ?? "chain", earSnap(s, earRef.current)))
          .catch(() => initHistory(earSnap(s, earRef.current)));
        setMenuOpen(false);
        showNotice(`imported “${entry.name}” from AutoEQ — it's your active preset now`);
      })
      .catch((e) => showNotice(String(e)))
      .finally(() => setImporting(false));
  };

  // ---- Clip Studio (M2: library + track engine transport) ----
  const [view, setView] = useState<"eq" | "lab" | "settings" | "clips" | "prints">("eq");
  // The target library and the headphone list load when something shows them.
  useEffect(() => {
    if (eqMenu || menuOpen || view === "settings") loadTargets();
    if (view === "settings") loadHpRows();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [eqMenu, menuOpen, view]);
  // Measure the EQ graph's panel whenever it's on screen (it mounts with the EQ view).
  useLayoutEffect(() => {
    const panel = svgRef.current?.parentElement;
    if (!panel) return;
    const measure = () => {
      // Inner size (no border), so the drawing maps 1:1 onto screen pixels.
      const w = panel.clientWidth;
      const h = panel.clientHeight;
      if (w > 0 && h > 0) setGsize((g) => (g.w === w && g.h === h ? g : { w, h }));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(panel);
    return () => ro.disconnect();
  }, [view, state != null, !!raw?.split && earView === "split"]);
  const viewModeRef = useRef(view);
  viewModeRef.current = view;
  const [library, setLibrary] = useState<LibraryState | null>(null);
  const libraryRef = useRef<LibraryState | null>(null);
  libraryRef.current = library;
  const [tools, setTools] = useState<ToolsState | null>(null);
  const [toolsProg, setToolsProg] = useState<{ which: string; pct: number | null } | null>(null);
  const [trackSess, setTrackSess] = useState<TrackSess | null>(null);
  const trackSessRef = useRef<TrackSess | null>(null);
  trackSessRef.current = trackSess;
  const [trackPos, setTrackPos] = useState<{ posS: number; paused: boolean }>({ posS: 0, paused: false });
  const [studioMode, setStudioMode] = useState<"bypass" | "eq">("bypass");
  const loadStudioMode = () =>
    invoke<{ mode: string }>("studio_state")
      .then((s) => setStudioMode(s.mode === "eq" ? "eq" : "bypass"))
      .catch(() => {});
  const pickStudioMode = (m: "bypass" | "eq") => {
    setStudioMode(m);
    invoke("set_studio_mode", { mode: m }).catch(() => {});
  };
  const playPending = useRef(false);
  /// C = seek to cursor (Resolve): where the mouse hovers on the timeline.
  const timelineHover = useRef<number | null>(null);
  const trackPosRef = useRef(trackPos);
  trackPosRef.current = trackPos;
  // The I/O region (Resolve: I = in at playhead, O = out) — clip raw material.
  const [ioRegion, setIoRegion] = useState<{ a: number; b: number } | null>(null);
  const ioRegionRef = useRef(ioRegion);
  ioRegionRef.current = ioRegion;
  const [loopOn, setLoopOn] = useState(false);
  // Which saved clip the region currently IS (by identity, not by time —
  // duplicated ranges must not co-highlight).
  const [activeClipId, setActiveClipId] = useState<number | null>(null);
  // A clip clicked before its track was playing: applied on session start.
  const pendingClip = useRef<ClipRow | null>(null);
  const [clipRename, setClipRename] = useState<string | null>(null);
  // The scopes: combinable view toggles (artboard: Spec ✓ Wave ✓ FFT ✓).
  const scopeInit = (key: string) => {
    try {
      return localStorage.getItem(key) !== "0";
    } catch {
      return true;
    }
  };
  const [specOn, setSpecOn] = useState(() => scopeInit("fletcher.scope.spec"));
  const [waveOn, setWaveOn] = useState(() => scopeInit("fletcher.scope.wave"));
  const [fftOn, setFftOn] = useState(() => scopeInit("fletcher.scope.fft"));
  const toggleScope = (which: "spec" | "wave" | "fft") => {
    const [get, set] =
      which === "spec"
        ? [specOn, setSpecOn]
        : which === "wave"
          ? [waveOn, setWaveOn]
          : [fftOn, setFftOn];
    set(!get);
    try {
      localStorage.setItem(`fletcher.scope.${which}`, get ? "0" : "1");
    } catch {
      /* per-viewer nicety only */
    }
  };
  const [specData, setSpecData] = useState<SpecData | null>(null);
  // Panes leave the main page while they live in their own window.
  const [popped, setPopped] = useState({ spec: false, fft: false });
  const [clipsMenu, setClipsMenu] = useState(false);
  // Timecode precision — Clip Studio's first room setting.
  const [tcDec, setTcDec] = useState<number>(() => {
    try {
      const v = Number(localStorage.getItem("fletcher.tcdec"));
      return [1, 2, 3].includes(v) ? v : 2;
    } catch {
      return 2;
    }
  });
  const pickTcDec = (v: number) => {
    setTcDec(v);
    try {
      localStorage.setItem("fletcher.tcdec", String(v));
    } catch {
      /* per-viewer nicety only */
    }
  };
  // Spectrogram parameters (room settings; satellites read the same keys).
  const lsNum = (key: string, dflt: number, allowed: number[]) => {
    try {
      const v = Number(localStorage.getItem(key));
      return allowed.includes(v) ? v : dflt;
    } catch {
      return dflt;
    }
  };
  const [specWin, setSpecWin] = useState(() =>
    lsNum("fletcher.specwin", 2048, [256, 512, 1024, 2048, 4096, 8192]),
  );
  const [specFloor, setSpecFloor] = useState(() =>
    lsNum("fletcher.specfloor", -90, [-70, -90, -110]),
  );
  const [specLinear, setSpecLinear] = useState(() => {
    try {
      return localStorage.getItem("fletcher.speclinear") === "1";
    } catch {
      return false;
    }
  });
  const pickSpecParam = (key: "specwin" | "specfloor" | "speclinear", v: number) => {
    (key === "specwin" ? setSpecWin : key === "specfloor" ? setSpecFloor : (x: number) => setSpecLinear(x === 1))(v);
    try {
      localStorage.setItem(`fletcher.${key}`, String(v));
    } catch {
      /* per-viewer nicety only */
    }
    // localStorage doesn't notify other webviews — broadcast the change so a
    // popped-out spectrogram re-renders with the new parameters.
    emit("spec-params", {
      win: key === "specwin" ? v : specWin,
      floor: key === "specfloor" ? v : specFloor,
      linear: key === "speclinear" ? v === 1 : specLinear,
    });
  };
  // Scrub feel — typed-in, not preset. Chase = the scrub's reaction time in ms
  // (it closes ~63% of the gap to your cursor per chase interval); max = the
  // catch-up speed ceiling in multiples of real time.
  const lsRange = (key: string, dflt: number, lo: number, hi: number) => {
    try {
      const v = Number(localStorage.getItem(key));
      return Number.isFinite(v) && v >= lo && v <= hi ? v : dflt;
    } catch {
      return dflt;
    }
  };
  const [scrubTau, setScrubTau] = useState(() => lsRange("fletcher.scrubtau", 60, 5, 1000));
  const [scrubMax, setScrubMax] = useState(() => lsRange("fletcher.scrubmax", 8, 0.5, 64));
  const commitScrub = (which: "tau" | "max", raw: number) => {
    if (!Number.isFinite(raw)) return;
    if (which === "tau") setScrubTau(Math.min(1000, Math.max(5, raw)));
    else setScrubMax(Math.min(64, Math.max(0.5, raw)));
  };
  useEffect(() => {
    // Live in the engine (mid-scrub included) and remembered across sessions.
    invoke("track_scrub_params", { tauMs: scrubTau, maxSpeed: scrubMax }).catch(() => {});
    try {
      localStorage.setItem("fletcher.scrubtau", String(scrubTau));
      localStorage.setItem("fletcher.scrubmax", String(scrubMax));
    } catch {
      /* per-viewer nicety only */
    }
  }, [scrubTau, scrubMax]);

  // View presets — one-click setups of the whole scope stack. "Melody" is
  // the user's discovery (2026-08-23): 8k window + spectrogram solo + a tight
  // time zoom turns vocal lines into readable pitch traces — "the lines
  // literally look like the song".
  const applyViewPreset = (which: "melody" | "standard") => {
    if (which === "melody") {
      if (!specOn) toggleScope("spec");
      if (waveOn) toggleScope("wave");
      if (fftOn) toggleScope("fft");
      pickSpecParam("specwin", 8192);
      pickSpecParam("speclinear", 0); // pitch is log-natural
      const dur = trackSessRef.current?.durationS ?? 0;
      if (dur > 0) {
        // ~1 ms wide (user-calibrated): the view is essentially one FFT
        // column stretched across the screen — harmonics become horizontal
        // lines, and playhead-follow makes them ride the melody live.
        const span = Math.min(0.001, dur);
        const start = Math.max(0, Math.min(trackPosRef.current.posS - span / 2, dur - span));
        emit("scope-view", { start, span, src: "preset" });
      }
    } else {
      if (!specOn) toggleScope("spec");
      if (!waveOn) toggleScope("wave");
      if (!fftOn) toggleScope("fft");
      pickSpecParam("specwin", 2048);
      const dur = trackSessRef.current?.durationS ?? 0;
      if (dur > 0) emit("scope-view", { start: 0, span: dur, src: "preset" });
    }
  };

  // The satellites' ⚙ menus mirror this state — rebroadcast on any change.
  useEffect(() => {
    emit("room-state", {
      tcDec,
      specOn,
      waveOn,
      fftOn,
      specWin,
      specFloor,
      specLinear,
      mode: studioMode,
      scrubTau,
      scrubMax,
    });
  }, [tcDec, specOn, waveOn, fftOn, specWin, specFloor, specLinear, studioMode, scrubTau, scrubMax]);

  // Audible scrub (Resolve): while C is held the cursor IS the playhead —
  // each move sounds a short burst at the new spot, stillness holds silent,
  // and releasing C hands the transport back exactly as it was.
  const scrub = useRef(false);
  const scrubStart = () => {
    const sess = trackSessRef.current;
    if (scrub.current || !sess || sess.phase || timelineHover.current == null) return;
    scrub.current = true;
    invoke("track_scrub", { on: true }).catch(() => {});
    invoke("track_seek", { seconds: timelineHover.current }).catch(() => {});
  };
  const scrubMove = (t: number) => {
    if (scrub.current) invoke("track_seek", { seconds: t }).catch(() => {});
  };
  const scrubEnd = () => {
    if (!scrub.current) return;
    scrub.current = false;
    invoke("track_scrub", { on: false }).catch(() => {});
  };
  useEffect(() => {
    setSpecData(null);
    if (!trackSess || trackSess.phase) return;
    let alive = true;
    invoke<SpecData>("track_spectrogram", {
      id: trackSess.id,
      win: specWin,
      floorDb: specFloor,
      linear: specLinear,
    })
      .then((s) => {
        if (alive) setSpecData(s);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [trackSess?.id, trackSess?.phase, specWin, specFloor, specLinear]);

  const popOutScope = async (kind: "spec" | "fft") => {
    try {
      const { WebviewWindow } = await import("@tauri-apps/api/webviewWindow");
      const label = `scope-${kind}`;
      const existing = await WebviewWindow.getByLabel(label);
      if (existing) {
        await existing.show().catch(() => {});
        await existing.setFocus();
      } else {
        new WebviewWindow(label, {
          url: `index.html?view=${label}`,
          title: kind === "spec" ? "Fletcher — Spectrogram" : "Fletcher — FFT",
          width: 960,
          height: kind === "spec" ? 440 : 320,
        });
      }
      setPopped((p) => ({ ...p, [kind]: true }));
    } catch (e) {
      showNotice(String(e));
    }
  };
  const activeClip = library?.clips.find((c) => c.id === activeClipId) ?? null;
  const updateClip = (id: number, patch: { name?: string; note?: string }) =>
    invoke<LibraryState>("clip_update", { id, ...patch })
      .then(setLibrary)
      .catch((e) => showNotice(String(e)));
  const toggleTag = (c: ClipRow, tag: string) =>
    invoke<LibraryState>("clip_tag", { id: c.id, tag, on: !c.tags.includes(tag) })
      .then(setLibrary)
      .catch((e) => showNotice(String(e)));

  const setIn = (t: number) => {
    setActiveClipId(null);
    setIoRegion((cur) => {
      const b = cur && cur.b > t ? cur.b : (trackSessRef.current?.durationS ?? t + 1);
      return { a: t, b };
    });
  };
  const setOut = (t: number) => {
    setActiveClipId(null);
    setIoRegion((cur) => ({ a: cur && cur.a < t ? cur.a : 0, b: t }));
  };
  const clearRegion = () => {
    setIoRegion(null);
    setLoopOn(false);
    setActiveClipId(null);
  };
  // Satellites render the region too — broadcast every change.
  useEffect(() => {
    emit("io-region", ioRegion ?? null);
  }, [ioRegion]);

  // The engine's loop follows the region + toggle (session-scoped).
  useEffect(() => {
    if (!trackSess || trackSess.phase) return;
    const r = ioRegion;
    invoke("track_loop", {
      aS: r?.a ?? 0,
      bS: r?.b ?? 0,
      on: loopOn && !!r,
    }).catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ioRegion, loopOn, trackSess?.sess, trackSess?.phase]);

  const saveClip = () => {
    const r = ioRegionRef.current;
    const sess = trackSessRef.current;
    if (!r || !sess) return;
    invoke<LibraryState>("clip_create", { trackId: sess.id, tIn: r.a, tOut: r.b })
      .then((l) => {
        setLibrary(l);
        // The newborn clip becomes active — name/tags/note are one strip away.
        const newest = l.clips
          .filter((c) => c.trackId === sess.id)
          .reduce<ClipRow | null>((best, c) => (best && best.id > c.id ? best : c), null);
        if (newest) setActiveClipId(newest.id);
      })
      .catch((e) => showNotice(String(e)));
  };

  /** Click a clip: solo it on loop (play its track first if needed). */
  const openClip = (c: ClipRow) => {
    const sess = trackSessRef.current;
    if (sess && sess.id === c.trackId && !sess.phase) {
      setIoRegion({ a: c.tIn, b: c.tOut });
      setLoopOn(true);
      setActiveClipId(c.id);
      invoke("track_seek", { seconds: c.tIn }).catch(() => {});
    } else {
      pendingClip.current = c;
      const t = libraryRef.current?.tracks.find((x) => x.id === c.trackId);
      if (t) playTrack(t);
    }
  };

  // Double-click: open the clip AND zoom the timeline to it (satellites
  // follow through the normal view-sync broadcast).
  const [clipFocus, setClipFocus] = useState<{ a: number; b: number; trackId: number } | null>(
    null,
  );
  const focusClip = (c: ClipRow) => {
    openClip(c);
    setClipFocus({ a: c.tIn, b: c.tOut, trackId: c.trackId });
  };

  // The signal generator: primitives → library items (kind='signal'). The
  // recipe lives on the row; audio synthesizes deterministically on first use.
  const [genOpen, setGenOpen] = useState(false);
  const [genSpec, setGenSpec] = useState<SigSpec>({ kind: "pink", seconds: 30, levelDb: -18 });
  const [genPreview, setGenPreview] = useState(false);
  const genPreviewRef = useRef(genPreview);
  genPreviewRef.current = genPreview;
  // The serial of the preview we most recently started: a replaced stream's
  // "ended" event arrives late and must not flip the button off.
  const genSerial = useRef(0);
  const genPreviewSet = (spec: SigSpec | null) => {
    invoke<number>("signal_preview", { spec })
      .then((n) => {
        genSerial.current = n ?? 0;
        setGenPreview(!!spec);
      })
      .catch((e) => {
        setGenPreview(false);
        showNotice(String(e));
      });
  };
  // Param edits retune a running preview live.
  const mutateGen = (fn: (cur: SigSpec) => SigSpec) => {
    setGenSpec((cur) => {
      const next = fn(cur);
      if (genPreviewRef.current) {
        invoke<number>("signal_preview", { spec: next })
          .then((n) => {
            genSerial.current = n ?? 0;
          })
          .catch(() => {});
      }
      return next;
    });
  };
  const updateGen = (patch: Partial<SigSpec>) => mutateGen((cur) => ({ ...cur, ...patch }));
  // Mix mode: the primitive controls below the layer list edit the SELECTED layer.
  const [selLayer, setSelLayer] = useState(0);
  const isMix = genSpec.kind === "mix";
  const curSpec: SigSpec = isMix ? (genSpec.layers?.[selLayer] ?? genSpec) : genSpec;
  const updateCur = (patch: Partial<SigSpec>) =>
    isMix
      ? mutateGen((cur) => ({
          ...cur,
          layers: (cur.layers ?? []).map((l, i) => (i === selLayer ? { ...l, ...patch } : l)),
        }))
      : updateGen(patch);
  const kindDefaults = (kind: SigSpec["kind"], base: SigSpec): Partial<SigSpec> =>
    kind === "sine"
      ? { hz: base.hz ?? 1000 }
      : kind === "sweepLog" || kind === "sweepLinear"
        ? { fromHz: base.fromHz ?? 20, toHz: base.toHz ?? 20000 }
        : kind === "band"
          ? { loHz: base.loHz ?? 500, hiHz: base.hiHz ?? 2000 }
          : {};
  const pickGenKind = (kind: SigSpec["kind"]) => {
    if (kind === "mix") {
      if (isMix) return;
      // The current primitive becomes layer 1.
      mutateGen((cur) => ({
        kind: "mix",
        seconds: cur.seconds,
        levelDb: cur.levelDb,
        layers: [{ ...cur }],
      }));
      setSelLayer(0);
    } else if (isMix) {
      // Leaving mix: the selected layer survives, retyped.
      mutateGen((cur) => {
        const base = cur.layers?.[selLayer] ?? cur;
        return { ...base, kind, ...kindDefaults(kind, base), seconds: cur.seconds, layers: undefined };
      });
    } else {
      updateGen({ kind, ...kindDefaults(kind, genSpec) });
    }
  };
  const addLayer = () => {
    setSelLayer(genSpec.layers?.length ?? 0);
    mutateGen((cur) => ({
      ...cur,
      layers: [...(cur.layers ?? []), { kind: "pink", seconds: cur.seconds, levelDb: -24 }],
    }));
  };
  const removeLayer = (idx: number) => {
    setSelLayer((s) => Math.max(0, s >= idx ? s - 1 : s));
    mutateGen((cur) => ({ ...cur, layers: (cur.layers ?? []).filter((_, i) => i !== idx) }));
  };
  // The text tier: the recipe JSON itself — validate + apply. This format is
  // the future API/MCP surface, so the editor IS the power path.
  const [genText, setGenText] = useState<string | null>(null);
  const [genErr, setGenErr] = useState<string | null>(null);
  const applyGenText = () => {
    let parsed: SigSpec;
    try {
      parsed = JSON.parse(genText ?? "");
    } catch (e) {
      setGenErr(`not valid JSON — ${e}`);
      return;
    }
    invoke<string>("signal_validate", { spec: parsed })
      .then(() => {
        mutateGen(() => parsed);
        setSelLayer(0);
        setGenText(null);
        setGenErr(null);
      })
      .catch((e) => setGenErr(String(e)));
  };

  // URL import (M7): paste a link, yt-dlp extracts the audio into the
  // managed media dir, provenance kept on the track row.
  const [urlOpen, setUrlOpen] = useState(false);
  const [urlText, setUrlText] = useState("");
  const [urlBusy, setUrlBusy] = useState<number | null>(null);
  useEffect(() => {
    if (!urlOpen) return;
    const un = listen<number>("ytdlp-progress", (e) => setUrlBusy(e.payload));
    return () => {
      un.then((f) => f());
    };
  }, [urlOpen]);
  const openUrl = () => {
    setUrlText("");
    setUrlBusy(null);
    setUrlOpen(true);
    // Prefill when the clipboard already holds a link — the paste flow.
    navigator.clipboard
      ?.readText?.()
      .then((t) => {
        if (/^https?:\/\//.test(t.trim())) setUrlText(t.trim());
      })
      .catch(() => {});
  };
  const importUrl = () => {
    if (urlBusy != null || !urlText.trim()) return;
    setUrlBusy(0);
    invoke<LibraryState>("track_import_url", { url: urlText.trim() })
      .then((l) => {
        setLibrary(l);
        setUrlOpen(false);
        setUrlBusy(null);
        showNotice("added to the library — audio extracted, source link kept");
      })
      .catch((e) => {
        setUrlBusy(null);
        showNotice(String(e));
      });
  };
  // Editing an existing created signal reuses the whole modal; saving
  // replaces the recipe and invalidates every derived artifact.
  const [genEditId, setGenEditId] = useState<number | null>(null);
  const openGenEdit = (t: TrackRow) => {
    try {
      const spec = JSON.parse(t.signalParams ?? "") as SigSpec;
      setGenSpec(spec);
      setSelLayer(0);
      setGenText(null);
      setGenErr(null);
      setGenEditId(t.id);
      setGenOpen(true);
    } catch {
      showNotice("this signal's recipe is unreadable — delete and recreate it");
    }
  };
  const closeGen = () => {
    if (genPreviewRef.current) genPreviewSet(null);
    setGenOpen(false);
    setGenEditId(null);
  };
  const addSignal = () => {
    const editing = genEditId != null;
    (editing
      ? invoke<LibraryState>("signal_update", { id: genEditId, spec: genSpec })
      : invoke<LibraryState>("signal_create", { spec: genSpec })
    )
      .then((l) => {
        setLibrary(l);
        closeGen();
        showNotice(
          editing
            ? "signal updated — it re-renders the next time it plays"
            : "added to the library — it synthesizes the first time you play it",
        );
      })
      .catch((e) => showNotice(String(e)));
  };
  // If anything else claims the aux stream (track play, calibration), the
  // preview thread ends and tells us — un-stick the button.
  useEffect(() => {
    if (!genOpen) return;
    const un = listen<number>("sig-preview-ended", (e) => {
      // Only the CURRENT preview's ending un-sticks the button — a replaced
      // stream's late "ended" is stale.
      if ((e.payload ?? 0) >= genSerial.current) setGenPreview(false);
    });
    return () => {
      un.then((f) => f());
    };
  }, [genOpen]);

  const loadLibrary = () =>
    invoke<LibraryState>("library_state").then(setLibrary).catch((e) => showNotice(String(e)));
  const loadTools = () => invoke<ToolsState>("tools_state").then(setTools).catch(() => {});
  const titleOf = (id: number) =>
    libraryRef.current?.tracks.find((t) => t.id === id)?.title ?? `track #${id}`;

  const importTrack = async () => {
    try {
      const { open } = await import("@tauri-apps/plugin-dialog");
      const path = await open({
        multiple: false,
        filters: [
          {
            name: "Audio",
            extensions: ["mp3", "flac", "wav", "m4a", "aac", "ogg", "opus", "wma", "aiff", "webm", "mp4", "mkv"],
          },
        ],
      });
      if (typeof path !== "string") return;
      setLibrary(await invoke<LibraryState>("track_import", { path }));
    } catch (e) {
      showNotice(String(e));
    }
  };

  const playTrack = async (t: TrackRow) => {
    if (playPending.current) return; // one handoff at a time — no stream overlap
    playPending.current = true;
    try {
      await invoke("track_play", { id: t.id });
    } catch (e) {
      showNotice(String(e));
    } finally {
      playPending.current = false;
    }
  };

  const installTool = (which: "ffmpeg" | "yt-dlp") => {
    setToolsProg({ which, pct: 0 });
    invoke<ToolsState>("tools_install", { which })
      .then((t) => {
        setTools(t);
        setToolsProg(null);
        showNotice(`${which} installed — it lives in Fletcher's tools folder and never touches your system`);
      })
      .catch((e) => {
        setToolsProg(null);
        showNotice(String(e));
      });
  };

  // ---- Settings (v1: the approved artboard) ----
  const [settings, setSettings] = useState<SettingsState | null>(null);
  /** The global hotkeys and what they're mapped to (issue #5). */
  const [hotkeyList, setHotkeyList] = useState<HotkeyInfo[]>([]);
  useEffect(() => {
    invoke<HotkeyInfo[]>("hotkeys").then(setHotkeyList).catch(() => {});
  }, []);
  const abInfo = hotkeyList.find((h) => h.id === "ab_flip");
  const abHotkey = abInfo?.enabled ? abInfo.combo : null;
  /** The open device settings' hotkey row, if the device has one. */
  const cfgHotkey = cfgDevice?.hotkey ? hotkeyList.find((h) => h.id === `device:${cfgDevice.id}`) : undefined;
  /** A preset's hotkey row (Q-29), if it has one. */
  const presetHotkey = (name: string) => hotkeyList.find((h) => h.id === `preset:${name}`);
  const [autostart, setAutostart] = useState<boolean | null>(null);
  const [calNoise, setCalNoise] = useState(false);
  const toggleCalNoise = () => {
    const next = !calNoise;
    setCalNoise(next);
    invoke("calibration_noise", { on: next }).catch((e) => {
      showNotice(String(e));
      setCalNoise(false);
    });
  };
  const [testingTone, setTestingTone] = useState(false);
  const testTone = (mode: "exclusive" | "shared") => {
    setTestingTone(true);
    invoke<string>("engine_test_tone", { mode })
      .then((info) => showNotice(`Clip Studio playback OK — ${info}`))
      .catch((e) => showNotice(String(e)))
      .finally(() => setTestingTone(false));
  };
  // Settings › SETUP (ADR-0018): what could keep APO from playing Fletcher's
  // file, a measured test of it, and a zip of everything for a bug report.
  const [setupChecks, setSetupChecks] = useState<SetupCheck[] | null>(null);
  const [pathResult, setPathResult] = useState<PathResult | null>(null);
  const [setupBusy, setSetupBusy] = useState<"checking" | "exporting" | null>(null);
  const checkSetup = async () => {
    setSetupBusy("checking");
    setPathResult(null);
    try {
      setSetupChecks(await invoke<SetupCheck[]>("setup_checks"));
      setPathResult(await invoke<PathResult>("path_test"));
    } catch (e) {
      showNotice(String(e));
    } finally {
      setSetupBusy(null);
    }
  };
  const exportDiagnostics = async () => {
    try {
      const { save } = await import("@tauri-apps/plugin-dialog");
      const path = await save({
        defaultPath: "Fletcher diagnostics.zip",
        filters: [{ name: "Zip", extensions: ["zip"] }],
      });
      if (!path) return;
      setSetupBusy("exporting");
      await invoke("export_diagnostics", {
        path,
        pathResult: pathResult ? `${pathResult.verdict}: ${pathResult.detail} ${JSON.stringify(pathResult)}` : null,
      });
      showNotice(`diagnostics saved to ${path}`);
    } catch (e) {
      showNotice(String(e));
    } finally {
      setSetupBusy(null);
    }
  };
  const loadSettings = () => invoke<SettingsState>("settings_state").then(setSettings).catch(() => {});
  // Self-update (ADR-0015). One shared result for the tab dot and Settings.
  const [update, setUpdate] = useState<UpdateStatus | null>(null);
  const [updateNote, setUpdateNote] = useState("");
  const [updateBusy, setUpdateBusy] = useState<"checking" | "installing" | null>(null);
  const [updateProg, setUpdateProg] = useState<[number, number | null] | null>(null);
  const checkUpdates = (quiet: boolean) => {
    if (!quiet) {
      setUpdateBusy("checking");
      setUpdateNote("");
    }
    invoke<UpdateStatus>("update_check")
      .then((s) => {
        setUpdate(s);
        if (!quiet && !s.available) setUpdateNote("You have the latest version.");
      })
      // Offline is normal; only say so when the user asked — and say what actually happened.
      .catch((e) => !quiet && setUpdateNote(String(e)))
      .finally(() => !quiet && setUpdateBusy(null));
  };
  useEffect(() => {
    const first = setTimeout(() => checkUpdates(true), 8_000);
    const daily = setInterval(() => checkUpdates(true), 24 * 60 * 60 * 1000);
    const off = listen<[number, number | null]>("update-progress", (e) => setUpdateProg(e.payload));
    return () => {
      clearTimeout(first);
      clearInterval(daily);
      off.then((f) => f());
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const installUpdate = () => {
    setUpdateBusy("installing");
    setUpdateNote("");
    setUpdateProg(null);
    // On success the installer closes Fletcher and reopens the new version; this never resolves.
    invoke("update_install").catch((e) => {
      setUpdateNote(String(e));
      setUpdateBusy(null);
    });
  };
  const updatePct = updateProg?.[1] ? Math.min(100, Math.round((updateProg[0] / updateProg[1]) * 100)) : null;

  const loadAutostart = () =>
    import("@tauri-apps/plugin-autostart")
      .then((m) => m.isEnabled())
      .then(setAutostart)
      .catch(() => setAutostart(null));
  const toggleAutostart = async () => {
    try {
      const m = await import("@tauri-apps/plugin-autostart");
      if (await m.isEnabled()) await m.disable();
      else await m.enable();
      setAutostart(await m.isEnabled());
    } catch (e) {
      showNotice(String(e));
    }
  };
  /** TB-20: a typed value can be a big jump (or a typo — "8" for "−8"). The
   *  backend fades any rise in 1 dB steps; this asks first when it's large. */
  const confirmLouder = async (by: number) => {
    if (by <= 3) return true;
    const { ask } = await import("@tauri-apps/plugin-dialog");
    return ask(`This makes everything ${by.toFixed(1)} dB louder. Turn your volume down first if needed.`, {
      title: "Raise the level?",
      kind: "warning",
      okLabel: `Raise ${by.toFixed(1)} dB`,
      cancelLabel: "Cancel",
    });
  };
  const setReference = async (db: number) => {
    if (settings && !(await confirmLouder(db - settings.referenceDb))) return;
    invoke<EqState>("set_reference_db", { db })
      .then((s) => {
        adopt(s);
        loadSettings();
        refreshPresets();
      })
      .catch((e) => showNotice(String(e)));
  };
  /** Output trim (TB-31). ± buttons step 1 dB; typed rises over 3 dB are confirmed (TB-20). */
  const setTrim = async (db: number) => {
    if (!settings) return;
    const clamped = Math.max(settings.trimMinDb, Math.min(settings.trimMaxDb, Math.round(db * 10) / 10));
    if (clamped === settings.preampTrimDb) return;
    if (!(await confirmLouder(clamped - settings.preampTrimDb))) return;
    invoke<EqState>("set_preamp_trim", { db: clamped })
      .then((s) => {
        adopt(s);
        loadSettings();
        refreshPresets();
      })
      .catch((e) => showNotice(String(e)));
  };
  const toggleLevelMatching = () => {
    if (!settings) return;
    invoke<EqState>("set_level_matching", { on: !settings.levelMatching })
      .then((s) => {
        adopt(s);
        loadSettings();
        refreshPresets();
      })
      .catch((e) => showNotice(String(e)));
  };
  // Display-only preferences live client-side (like the y-scale).
  const [ordering, setOrdering] = useState<"freq" | "importance" | "file">(() => {
    try {
      const v = localStorage.getItem("fletcher.order");
      return v === "importance" || v === "file" ? v : "freq";
    } catch {
      return "freq";
    }
  });
  const pickOrdering = (v: "freq" | "importance" | "file") => {
    setOrdering(v);
    try {
      localStorage.setItem("fletcher.order", v);
    } catch {
      /* per-viewer nicety only */
    }
  };
  const [uiMode, setUiMode] = useState<"standard" | "advanced">(() => {
    try {
      return localStorage.getItem("fletcher.mode") === "advanced" ? "advanced" : "standard";
    } catch {
      return "standard";
    }
  });
  /** Light, dark or match Windows (ADR-0020); every window follows. */
  const [theme, setTheme] = useState<ThemeChoice>(themeChoice);
  const pickTheme = (v: ThemeChoice) => {
    setTheme(v);
    setThemeChoice(v);
  };
  const pickUiMode = (v: "standard" | "advanced") => {
    setUiMode(v);
    try {
      localStorage.setItem("fletcher.mode", v);
    } catch {
      /* per-viewer nicety only */
    }
  };

  // ---- Listening Lab state ----
  const [abx, setAbx] = useState<AbxState | null>(null);
  const abxRef = useRef<AbxState | null>(null);
  abxRef.current = abx;
  const [abxResult, setAbxResult] = useState<AbxResult | null>(null);
  const [sessions, setSessions] = useState<AbxResult[]>([]);
  const [trials, setTrials] = useState(16);
  const [expanded, setExpanded] = useState<string | null>(null);
  // The four decisions of a new test (the LabHome artboard).
  const [labA, setLabA] = useState<Contender>({ kind: "active" });
  const [labB, setLabB] = useState<Contender>({ kind: "flat" });
  const [labProto, setLabProto] = useState<"abx" | "pref">("abx");
  const [labAdaptive, setLabAdaptive] = useState(false);
  /** null = live system audio; a battery id = clip trials (L4). */
  const [labMaterial, setLabMaterial] = useState<number | null>(null);
  const [batteries, setBatteries] = useState<BatteryRow[]>([]);
  const [labPick, setLabPick] = useState<null | "a" | "b">(null);
  const [recordFilter, setRecordFilter] = useState<"all" | "abx" | "pref">("all");
  const loadBatteries = () =>
    invoke<{ batteries: BatteryRow[] }>("battery_state")
      .then((s) => setBatteries(s.batteries))
      .catch(() => {});

  const loadSessions = () =>
    invoke<AbxResult[]>("abx_sessions").then(setSessions).catch(() => {});

  const contenderName = (c: Contender): string => {
    switch (c.kind) {
      case "active":
        return presets.active ? `${presets.active} · active` : "Current chain";
      case "flat":
        return "Flat reference";
      case "preset":
        return c.name;
      case "node": {
        const n = hist.current?.nodes.get(c.id);
        return n ? `node #${n.id} · ${n.label}` : `node #${c.id} (gone)`;
      }
      case "picked":
        return c.name;
    }
  };

  /** `right`: a split preset's right ear (ADR-0017); absent = both ears. */
  const resolveContender = async (c: Contender): Promise<{ chain: ChainSnap; right?: ChainSnap; name: string }> => {
    switch (c.kind) {
      case "flat":
        return { chain: [], name: "Flat" };
      case "active":
      {
        // Both ears of the preset as it plays now (a split preset is not one chain).
        const r = rawRef.current;
        const name = presetsRef.current.active ?? "Current chain";
        if (r?.split) return { chain: earSnap(r, "left"), right: earSnap(r, "right"), name };
        return { chain: r ? earSnap(r, "left") : ownSnap(), name };
      }
      case "preset": {
        const p = await invoke<{ filters: ChainSnap; right: ChainSnap | null }>("preset_chain", { name: c.name });
        return { chain: p.filters, right: p.right ?? undefined, name: c.name };
      }
      case "node": {
        const n = hist.current?.nodes.get(c.id);
        if (!n) throw new Error(`node #${c.id} is gone from the history`);
        // A node is one ear's step; the other ear plays what it has now.
        const { filters, right } = withOtherEar(n.snap);
        return { chain: filters, right: right ?? undefined, name: `node #${n.id} · ${n.label}` };
      }
      case "picked":
        return { chain: c.chain, name: c.name };
    }
  };

  // ---- the contender palette: search presets, then pick from history ----
  const [ctQ, setCtQ] = useState("");
  const [ctSel, setCtSel] = useState(0);
  const [pickTree, setPickTree] = useState<{ preset: string; data: HistTreeData } | null>(null);
  const pickContenderDone = (side: "a" | "b", c: Contender) => {
    (side === "a" ? setLabA : setLabB)(c);
    setLabPick(null);
    setPickTree(null);
    setCtQ("");
    setCtSel(0);
  };
  /** Preset chosen in the palette → its history opens (the exact history
   *  popover); no saved tree (or just a root) → the saved chain directly. */
  const openPresetContender = (side: "a" | "b", preset: string) => {
    const finish = () => pickContenderDone(side, { kind: "preset", name: preset });
    // The active preset's live tree is fresher than its disk copy.
    if (preset === presetsRef.current.active && treeDataRef.current) {
      if (treeDataRef.current.nodes.length > 1) {
        setPickTree({ preset, data: { ...treeDataRef.current, name: preset } });
      } else {
        finish();
      }
      return;
    }
    invoke<string | null>("history_load", { preset })
      .then((raw) => {
        if (raw) {
          try {
            const d = JSON.parse(raw);
            if (d?.version === 1 && Array.isArray(d.nodes) && d.nodes.length > 1) {
              setPickTree({
                preset,
                data: { nodes: d.nodes, current: d.current ?? 0, name: preset },
              });
              return;
            }
          } catch {
            /* unreadable tree — fall through to the saved chain */
          }
        }
        finish();
      })
      .catch(finish);
  };

  // ---- the Finder: search clips AND whole songs, assemble batteries ----
  const [finderQ, setFinderQ] = useState("");
  /** Selection keys: `c:{clipId}` | `t:{trackId}` (whole song). */
  const [finderSel, setFinderSel] = useState<Set<string>>(new Set());
  const [batName, setBatName] = useState("");
  const [batMenu, setBatMenu] = useState(false);
  /** Query operators: `tag:lows genre:electronic note:"sub"` + free text. */
  const finderMatches = (): ClipRow[] => {
    const clips = library?.clips ?? [];
    const tracks = library?.tracks ?? [];
    const terms = { tag: [] as string[], genre: [] as string[], note: [] as string[], free: [] as string[] };
    const re = /(tag|genre|note):"([^"]*)"|(tag|genre|note):(\S+)|(\S+)/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(finderQ.toLowerCase())) != null) {
      if (m[1]) terms[m[1] as "tag" | "genre" | "note"].push(m[2]);
      else if (m[3]) terms[m[3] as "tag" | "genre" | "note"].push(m[4]);
      else if (m[5]) terms.free.push(m[5]);
    }
    return clips.filter((c) => {
      const t = tracks.find((x) => x.id === c.trackId);
      const hay = `${c.name} ${t?.title ?? ""} ${t?.artist ?? ""} ${c.tags.join(" ")}`.toLowerCase();
      return (
        terms.tag.every((q) => c.tags.some((x) => x.toLowerCase().includes(q))) &&
        terms.genre.every((q) => (t?.genre ?? "").toLowerCase().includes(q)) &&
        terms.note.every((q) => (c.note ?? "").toLowerCase().includes(q)) &&
        terms.free.every((q) => hay.includes(q))
      );
    });
  };
  /** Whole songs matching the query (free terms + genre:). */
  const finderSongs = (): TrackRow[] => {
    const tracks = library?.tracks ?? [];
    const q = finderQ.toLowerCase();
    const free = q
      .replace(/(tag|note):("[^"]*"|\S+)/g, "")
      .replace(/genre:("[^"]*"|\S+)/g, " $1 ")
      .replace(/"/g, "")
      .split(/\s+/)
      .filter(Boolean);
    // tag:/note: are clip concepts — a query using only those shows no songs.
    if (/(^|\s)(tag|note):/.test(q)) return [];
    return tracks.filter((t) => {
      const hay = `${t.title} ${t.artist ?? ""} ${t.genre ?? ""}`.toLowerCase();
      return free.every((w) => hay.includes(w));
    });
  };
  /** Trial provenance: sessions that exercised this clip / whole song. */
  const testedCount = (clipId: number) =>
    sessions.filter((s) => s.log.some((t) => t.clipId === clipId)).length;
  const testedTrackCount = (trackId: number) =>
    sessions.filter((s) => s.log.some((t) => t.clipId == null && t.trackId === trackId)).length;
  const toggleFinderSel = (key: string) =>
    setFinderSel((cur) => {
      const next = new Set(cur);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  const selItems = (): BatteryItem[] =>
    [...finderSel].map((k) => ({
      kind: k.startsWith("t:") ? ("track" as const) : ("clip" as const),
      id: Number(k.slice(2)),
    }));
  const saveBattery = () => {
    const items = selItems();
    if (!items.length) return;
    const name = batName.trim();
    if (!name) {
      showNotice("give the battery a name first");
      return;
    }
    invoke<{ batteries: BatteryRow[] }>("battery_create", { name, items })
      .then((s) => {
        setBatteries(s.batteries);
        setBatName("");
        setBatMenu(false);
        const made = s.batteries.find((b) => b.name === name);
        if (made) setLabMaterial(made.id);
        showNotice(`battery "${name}" saved — it's selected under MATERIAL`);
      })
      .catch((e) => showNotice(String(e)));
  };
  const overwriteBattery = (id: number) => {
    invoke<{ batteries: BatteryRow[] }>("battery_set_clips", { id, items: selItems() })
      .then((s) => {
        setBatteries(s.batteries);
        setBatMenu(false);
        showNotice("battery updated");
      })
      .catch((e) => showNotice(String(e)));
  };
  const deleteBattery = (id: number) => {
    invoke<{ batteries: BatteryRow[] }>("battery_delete", { id })
      .then((s) => {
        setBatteries(s.batteries);
        if (labMaterial === id) setLabMaterial(null);
      })
      .catch((e) => showNotice(String(e)));
  };
  /** Load a battery's items into the finder selection for editing. */
  const editBattery = (b: BatteryRow) => {
    setFinderSel(new Set(b.items.map((i) => `${i.kind === "track" ? "t" : "c"}:${i.id}`)));
    setBatName(b.name);
  };

  // ---- the mic-free hearing profile (Fingerprints tab) ----
  const [hp, setHp] = useState<HpState | null>(null);
  const hpRef = useRef<HpState | null>(null);
  hpRef.current = hp;
  const [hpResult, setHpResult] = useState<ProfileRecord | null>(null);
  const [profiles, setProfiles] = useState<ProfileRecord[]>([]);
  const [hpName, setHpName] = useState("");
  const [hpSel, setHpSel] = useState<string | null>(null);
  const [hpLit, setHpLit] = useState<0 | 1 | 2>(0);
  const hpTimers = useRef<number[]>([]);
  const loadProfiles = () =>
    invoke<ProfileRecord[]>("profile_results").then(setProfiles).catch(() => {});
  /** Light the interval tiles in step with the pair (client-timed). */
  const hpAnimate = () => {
    for (const t of hpTimers.current) window.clearTimeout(t);
    hpTimers.current = [];
    setHpLit(1);
    hpTimers.current.push(window.setTimeout(() => setHpLit(0), 800));
    hpTimers.current.push(window.setTimeout(() => setHpLit(2), 1100));
    hpTimers.current.push(window.setTimeout(() => setHpLit(0), 1900));
  };
  const startProfile = () => {
    invoke<HpState>("profile_start", { headphone: hpName.trim() || "unnamed headphone" })
      .then((s) => {
        setHp(s);
        setHpResult(null);
      })
      .catch((e) => showNotice(String(e)));
  };
  const hpSetLevel = (dbfs: number) => {
    invoke<HpState>("profile_set_level", { dbfs }).then(setHp).catch(() => {});
  };
  const hpAccept = () =>
    invoke<HpState>("profile_accept_level")
      .then((s) => {
        setHp(s);
        hpAnimate();
      })
      .catch((e) => showNotice(String(e)));
  const hpAnswer = (secondLouder: boolean) => {
    if (hpRef.current?.phase !== "trial" || hpRef.current?.paused) return;
    invoke<{ done: boolean; state?: HpState; result?: ProfileRecord }>("profile_answer", {
      secondLouder,
    })
      .then((r) => {
        if (r.done && r.result) {
          setHp(null);
          setHpResult(r.result);
          loadProfiles();
        } else if (r.state) {
          setHp(r.state);
          hpAnimate();
        }
      })
      .catch((e) => showNotice(String(e)));
  };
  const hpReplay = () => invoke("profile_replay").then(() => hpAnimate()).catch(() => {});
  const hpPause = () => invoke<HpState>("profile_pause").then(setHp).catch(() => {});
  const hpResume = () =>
    invoke<HpState>("profile_resume")
      .then((s) => {
        setHp(s);
        if (s.phase === "trial") hpAnimate();
      })
      .catch((e) => showNotice(String(e)));
  const hpDiscard = () =>
    invoke("profile_cancel").finally(() => {
      setHp(null);
      loadProfiles();
    });
  /** Keep everything, close the room — resume later from the rail. */
  const hpLater = () => {
    invoke("profile_pause").catch(() => {});
    setHp(null);
    loadProfiles();
  };
  const hpResumeSaved = (id: string) => {
    // In-memory session first (paused this app-run), else rebuild from disk.
    invoke<HpState>("profile_resume")
      .then((s) => {
        setHp(s);
        hpAnimate();
      })
      .catch(() =>
        invoke<HpState>("profile_resume_saved", { id })
          .then((s) => {
            setHp(s);
            hpAnimate();
          })
          .catch((e) => showNotice(String(e))),
      );
  };
  // Hearing-room keyboard (trampoline; registered only while a session runs).
  const hpKeyRef = useRef<(e: KeyboardEvent) => void>(() => {});
  hpKeyRef.current = (e: KeyboardEvent) => {
    const s = hpRef.current;
    if (!s) return;
    if (e.key === "Escape") {
      e.preventDefault();
      if (s.paused) hpResume();
      else hpPause();
      return;
    }
    if (s.phase !== "trial" || s.paused) return;
    if (e.key === "ArrowLeft") {
      e.preventDefault();
      hpAnswer(false);
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      hpAnswer(true);
    } else if (e.key.toLowerCase() === "r") {
      e.preventDefault();
      hpReplay();
    }
  };
  useEffect(() => {
    if (!hp) return;
    const onKey = (e: KeyboardEvent) => hpKeyRef.current(e);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hp != null]);
  /** The MASTER curve per headphone: inverse-variance weighted mean across
   *  finished sessions; repeats tighten bars, disagreement widens them. */
  const masterBands = (headphone: string): HpBandRec[] => {
    const recs = profiles.filter((p) => p.headphone === headphone && p.finished);
    const per = new Map<number, { pses: [number, number][]; bounds: number[]; base: HpBandRec }>();
    for (const r of recs) {
      for (const b of r.bands) {
        const e = per.get(b.centerHz) ?? { pses: [], bounds: [], base: b };
        if (b.pseDb != null) e.pses.push([b.pseDb, Math.max(b.uncertaintyDb ?? 0.5, 0.5)]);
        else if (b.pseBoundDb != null) e.bounds.push(b.pseBoundDb);
        per.set(b.centerHz, e);
      }
    }
    const out: HpBandRec[] = [];
    for (const e of per.values()) {
      if (e.pses.length > 0) {
        const wsum = e.pses.reduce((a, [, u]) => a + 1 / (u * u), 0);
        const mean = e.pses.reduce((a, [p, u]) => a + p / (u * u), 0) / wsum;
        const n = e.pses.length;
        const sd =
          n > 1 ? Math.sqrt(e.pses.reduce((a, [p]) => a + (p - mean) ** 2, 0) / (n - 1)) : 0;
        const u = Math.max(1 / Math.sqrt(wsum), sd / Math.sqrt(n), 0.5);
        out.push({
          ...e.base,
          pseDb: mean,
          uncertaintyDb: u,
          disagreementDb: sd,
          pseBoundDb: null,
          end: ["master"],
        });
      } else if (e.bounds.length > 0) {
        out.push({
          ...e.base,
          pseDb: null,
          uncertaintyDb: null,
          disagreementDb: null,
          pseBoundDb: Math.max(...e.bounds),
        });
      }
    }
    return out.sort((a, b) => a.centerHz - b.centerHz);
  };

  /** Start from the full setup — the unified trial engine. */
  const beginTrial = async () => {
    try {
      const [ra, rb] = await Promise.all([resolveContender(labA), resolveContender(labB)]);
      const spec = {
        protocol: labProto,
        material:
          labMaterial == null
            ? { kind: "system" }
            : { kind: "clips", batteryId: labMaterial },
        a: ra.chain,
        b: rb.chain,
        aRight: ra.right ?? null,
        bRight: rb.right ?? null,
        aName: ra.name,
        bName: rb.name,
        stop:
          labAdaptive && labProto === "abx"
            ? { kind: "sprt" }
            : { kind: "fixedN", trials },
      };
      const s = await invoke<AbxState>("trial_start", { spec });
      setAbx(s);
      setAbxResult(null);
    } catch (e) {
      showNotice(String(e));
    }
  };

  /** Classic mode (no chains): active preset vs flat. With chains: any two —
   *  node-vs-node from the history inspector, or a recorded session's re-run. */
  const startAbx = (n?: number, chains?: { a: ChainSnap; b: ChainSnap; aName: string; bName: string }) => {
    invoke<AbxState>("abx_start", {
      trials: n ?? trials,
      ...(chains ?? {}),
    })
      .then((s) => {
        setAbx(s);
        setAbxResult(null);
      })
      .catch((e) => showNotice(String(e)));
  };
  /** Re-run a recorded session: exact chains, protocol, and material when
   *  recorded (clip sessions re-test the same clips); else classic. */
  const rerunAbx = (r: AbxResult) => {
    if (!(r.aChain && r.bChain)) {
      startAbx(r.trials);
      return;
    }
    const spec = {
      protocol: r.protocol ?? "abx",
      material:
        r.material?.kind === "clips" &&
        ((r.material.clipIds?.length ?? 0) > 0 || (r.material.trackIds?.length ?? 0) > 0)
          ? { kind: "clips", clipIds: r.material.clipIds, trackIds: r.material.trackIds }
          : { kind: "system" },
      a: r.aChain,
      b: r.bChain,
      // Exactly the ears it recorded (absent = one chain for both).
      aRight: r.aChainRight ?? null,
      bRight: r.bChainRight ?? null,
      aName: r.aName,
      bName: r.bName ?? "Flat",
      stop:
        r.stopRule?.kind === "sprt"
          ? { kind: "sprt" }
          : { kind: "fixedN", trials: r.trials },
    };
    invoke<AbxState>("trial_start", { spec })
      .then((s) => {
        setAbx(s);
        setAbxResult(null);
      })
      .catch((e) => showNotice(String(e)));
  };

  const abxAudition = (target: string) => {
    invoke<AbxState>("abx_audition", { target })
      .then(setAbx)
      .catch((e) => showNotice(String(e)));
  };

  const abxVote = (xIsA: boolean) => {
    invoke<{ done: boolean; state?: AbxState; result?: AbxResult }>("abx_vote", { xIsA })
      .then((r) => {
        if (r.done && r.result) {
          setAbx(null);
          setAbxResult(r.result);
          loadSessions();
          refresh();
        } else if (r.state) {
          setAbx(r.state);
        }
      })
      .catch((e) => showNotice(String(e)));
  };

  const abxReveal = () => {
    invoke<AbxState>("abx_reveal").then(setAbx).catch(() => {});
  };

  const abxCancel = () => {
    invoke("abx_cancel").finally(() => {
      setAbx(null);
      refresh();
    });
  };

  // Trial-room keyboard: a/b/x audition, arrows vote, Esc leaves.
  // Trampoline (dev law, Q-20): registered only while a session runs, but the
  // body must stay current across hot reloads mid-session too.
  const abxKeyRef = useRef<(e: KeyboardEvent) => void>(() => {});
  abxKeyRef.current = (e: KeyboardEvent) => {
    const proto = abxRef.current?.protocol ?? "abx";
    const k = e.key.toLowerCase();
    if (proto === "abx" && (k === "a" || k === "b" || k === "x")) {
      e.preventDefault();
      abxAudition(k);
    } else if (proto === "pref" && (e.key === "1" || e.key === "2")) {
      e.preventDefault();
      abxAudition(e.key);
    } else if (e.key === "ArrowLeft") {
      e.preventDefault();
      abxVote(true);
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      abxVote(false);
    } else if (e.key === "Escape") {
      e.preventDefault();
      abxCancel();
    }
  };
  useEffect(() => {
    if (!abx) return;
    const onKey = (e: KeyboardEvent) => abxKeyRef.current(e);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [abx != null]);

  const openDeviceMenu = () => {
    invoke<Device[]>("devices_list").then(setDevices).catch(() => {});
    setDeviceMenu((o) => !o);
  };

  // TB-32: when the EQ can't be heard on this device, the banner needs to know
  // whether some OTHER device would hear it — so load the list unprompted.
  const apoBroken = !!state && state.apoOnDevice !== "active" && state.apoOnDevice !== "unknown";
  // The device list follows the current output from the start (#8): an open
  // device menu tracks a switch made outside Fletcher, and the EQ page's
  // ghosts need the current output's headphone before any menu is opened.
  useEffect(() => {
    invoke<Device[]>("devices_list").then(setDevices).catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [apoBroken, state?.deviceName]);
  // Open device settings follow every reload: APO's device selector closing
  // re-pushes state, and the panel's APO line must show the new answer.
  useEffect(() => {
    if (deviceCfg) invoke<Device[]>("devices_list").then(setDevices).catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deviceCfg ? state : null]);

  const [apoSelectorOpen, setApoSelectorOpen] = useState(false);
  // The "now registered" note stays true until Windows restarts, so a dismissal
  // is remembered per device; it's forgotten once the device no longer needs
  // the restart, so a later registration shows the note again.
  const [rebootDismissed, setRebootDismissed] = useState<string[]>(() => {
    try {
      return JSON.parse(localStorage.getItem("fletcher.rebootdismissed") ?? "[]");
    } catch {
      return [];
    }
  });
  const saveRebootDismissed = (list: string[]) => {
    setRebootDismissed(list);
    try {
      localStorage.setItem("fletcher.rebootdismissed", JSON.stringify(list));
    } catch {
      /* the note just comes back next launch */
    }
  };
  useEffect(() => {
    const dev = state?.deviceName;
    if (dev && state && !state.apoRebootPending && rebootDismissed.includes(dev))
      saveRebootDismissed(rebootDismissed.filter((d) => d !== dev));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state?.deviceName, state?.apoRebootPending]);
  const openApoSelector = () => {
    setApoSelectorOpen(true);
    invoke("apo_open_device_selector")
      .catch((e) => showNotice(String(e)))
      // the backend re-pushes state when the selector closes; clear the hint after a beat either way
      .finally(() => setTimeout(() => setApoSelectorOpen(false), 4000));
  };

  const chooseDevice = (id: string) => {
    invoke<EqState>("device_set_default", { id })
      .then((s) => {
        adopt(s);
        setDeviceMenu(false);
      })
      .catch((e) => showNotice(String(e)));
  };

  const refreshPresets = () => {
    invoke<PresetsState>("presets_state").then(setPresets).catch(() => {});
    invoke<AbInfo>("ab_info").then(setAb).catch(() => {});
  };

  // Trampoline (dev law, Q-20): fast-refresh never re-runs []-effects, so
  // registered callbacks are permanent — they dispatch through this ref,
  // whose body is refreshed every render.
  const pushRef = useRef({
    config: () => {},
    ab: (_s: string) => {},
    abx: (_t: string) => {},
    calEnded: (_e: string | null) => {},
    toolsProgress: (_p: { which: string; pct: number | null }) => {},
    trackState: (_p: Record<string, unknown>) => {},
    trackPos: (_p: { posS: number; paused: boolean }) => {},
    scopeClosed: (_label: string) => {},
    scopeKey: (_p: { key: string; state: string }) => {},
    scopeHello: () => {},
    roomCmd: (_p: { key: string; value: number | string }) => {},
    presetSwitched: () => {},
  });
  pushRef.current = {
    // Push-based updates from the Rust config watcher — no polling. Ignored
    // mid-drag (our own writes fire it; the drag state is fresher).
    config: () => {
      if (!dragging.current) {
        refresh();
        invoke<AbInfo>("ab_info").then(setAb).catch(() => {});
      }
    },
    // Hotkey / tray flips land here.
    ab: (side: string) => setAb((cur) => ({ ...cur, side })),
    // During a session the hotkey cycles the audition target.
    abx: (target: string) => setAbx((cur) => (cur ? { ...cur, audition: target } : cur)),
    // The leveling noise stopped (finished fading, was preempted, or errored).
    calEnded: (err: string | null) => {
      setCalNoise(false);
      if (err) showNotice(err);
    },
    toolsProgress: (p) => setToolsProg(p),
    // The new default device's preset was loaded (#7): same as picking it here.
    // A preset hotkey also does it, and loading a preset lands on side A.
    presetSwitched: () => {
      presetAction(invoke<EqState>("eq_state"));
      invoke<AbInfo>("ab_info").then(setAb).catch(() => {});
    },
    // A scope window closed → its pane comes back inline.
    scopeClosed: (label) => {
      if (label === "scope-spec") setPopped((p) => ({ ...p, spec: false }));
      if (label === "scope-fft") setPopped((p) => ({ ...p, fft: false }));
    },
    // I/O keys forwarded from focused scope windows (Q-20 OS shortcuts).
    scopeKey: (p) => {
      if (!trackSessRef.current || trackSessRef.current.phase || p.state !== "down") return;
      if (p.key === "i") setIn(trackPosRef.current.posS);
      else if (p.key === "o") setOut(trackPosRef.current.posS);
      else if (p.key === "escape") clearRegion();
    },
    // A satellite just opened and wants the shared state it can't derive.
    scopeHello: () => {
      emit("io-region", ioRegionRef.current ?? null);
      emit("spec-params", { win: specWin, floor: specFloor, linear: specLinear });
      emit("room-state", {
        tcDec,
        specOn,
        waveOn,
        fftOn,
        specWin,
        specFloor,
        specLinear,
        mode: studioMode,
        scrubTau,
        scrubMax,
      });
    },
    // A satellite's ⚙ menu made a change — main owns the state, applies it
    // through the same pick functions, and rebroadcasts.
    roomCmd: (p) => {
      const num = typeof p.value === "number" ? p.value : Number(p.value);
      if (p.key === "tcdec") pickTcDec(num);
      else if (p.key === "scope") toggleScope(p.value as "spec" | "wave" | "fft");
      else if (p.key === "specwin" || p.key === "specfloor" || p.key === "speclinear")
        pickSpecParam(p.key, num);
      else if (p.key === "mode") pickStudioMode(p.value === "eq" ? "eq" : "bypass");
      else if (p.key === "scrubtau") commitScrub("tau", num);
      else if (p.key === "scrubmax") commitScrub("max", num);
      else if (p.key === "viewpreset") applyViewPreset(p.value === "melody" ? "melody" : "standard");
    },
    trackState: (p) => {
      const id = p.trackId as number;
      const sess = (p.sess as number) ?? 0;
      if (p.event === "decoding") {
        setTrackSess({ id, sess, title: titleOf(id), durationS: 0, mode: "", phase: "decoding" });
      } else if (p.event === "started") {
        setTrackSess({
          id,
          sess,
          title: titleOf(id),
          durationS: p.durationS as number,
          mode: p.mode as string,
          exclusive: p.exclusive as boolean,
          gainDb: p.gainDb as number,
          device: p.device as string,
          rate: p.rate as number,
          bits: p.bits as number,
        });
        // A clicked clip carries its region into the fresh session. A session
        // reopened on a new output device keeps everything as it was.
        const pc = pendingClip.current;
        pendingClip.current = null;
        if (p.resumed) {
          // nothing to reset
        } else if (pc && pc.trackId === id) {
          setIoRegion({ a: pc.tIn, b: pc.tOut });
          setLoopOn(true);
          setActiveClipId(pc.id);
          invoke("track_seek", { seconds: pc.tIn }).catch(() => {});
        } else {
          clearRegion();
        }
        loadLibrary(); // duration got written
      } else if (p.event === "ended") {
        // A superseded session's death must not clobber its successor.
        const cur = trackSessRef.current;
        if (cur && cur.sess !== sess) {
          if (p.error) showNotice(String(p.error));
          return;
        }
        setTrackSess(null);
        setTrackPos({ posS: 0, paused: false });
        if (p.error) showNotice(String(p.error));
      }
    },
    trackPos: (p) => setTrackPos(p),
  };
  useEffect(() => {
    refresh();
    refreshPresets();
    loadSessions();
    loadBatteries();
    loadLibrary(); // the Lab's finder searches clips across every track
    loadSettings(); // the A/B bar's matched/unmatched state needs it
    loadAutostart();
    const unlisten = listen("apo-config-changed", () => pushRef.current.config());
    const unlistenApoSel = listen<string>("apo-selector-error", (e) => showNotice(e.payload));
    const unlistenAb =listen<string>("ab-changed", (e) => pushRef.current.ab(e.payload));
    const unlistenAbx = listen<string>("abx-audition", (e) => pushRef.current.abx(e.payload));
    const unlistenCal = listen<string | null>("cal-noise-ended", (e) => pushRef.current.calEnded(e.payload));
    const unlistenTools = listen<{ which: string; pct: number | null }>("tools-progress", (e) =>
      pushRef.current.toolsProgress(e.payload),
    );
    const unlistenTrackState = listen<Record<string, unknown>>("track-state", (e) =>
      pushRef.current.trackState(e.payload),
    );
    const unlistenTrackPos = listen<{ posS: number; paused: boolean }>("track-pos", (e) =>
      pushRef.current.trackPos(e.payload),
    );
    const unlistenScopeClosed = listen<string>("scope-closed", (e) =>
      pushRef.current.scopeClosed(e.payload),
    );
    const unlistenScopeKey = listen<{ key: string; state: string }>("scope-key", (e) =>
      pushRef.current.scopeKey(e.payload),
    );
    const unlistenScopeHello = listen("scope-hello", () => pushRef.current.scopeHello());
    const unlistenPresetSwitched = listen("preset-switched", () => pushRef.current.presetSwitched());
    const unlistenRoomCmd = listen<{ key: string; value: number | string }>("room-cmd", (e) =>
      pushRef.current.roomCmd(e.payload),
    );
    return () => {
      unlistenApoSel.then((f) => f());
      unlistenRoomCmd.then((f) => f());
      unlistenScopeHello.then((f) => f());
      unlistenPresetSwitched.then((f) => f());
      unlistenScopeClosed.then((f) => f());
      unlistenScopeKey.then((f) => f());
      unlisten.then((f) => f());
      unlistenAb.then((f) => f());
      unlistenAbx.then((f) => f());
      unlistenCal.then((f) => f());
      unlistenTools.then((f) => f());
      unlistenTrackState.then((f) => f());
      unlistenTrackPos.then((f) => f());
    };
  }, []);

  const setSide = (side: "a" | "b") => {
    if (side === ab.side) return;
    invoke<EqState>("ab_set", { side })
      .then((s) => {
        adopt(s);
        setAb((cur) => ({ ...cur, side }));
      })
      .catch((e) => showNotice(String(e)));
  };

  const presetAction = (p: Promise<EqState>) =>
    p.then((s) => {
      adopt(s);
      refreshPresets();
      setMenuOpen(false);
      invoke<PresetsState>("presets_state")
        .then((p) => loadOrInitHistory(p.active ?? "chain", earSnap(s, earRef.current)))
        .catch(() => initHistory(earSnap(s, earRef.current))); // each preset keeps its own timeline
    }).catch((e) => showNotice(String(e)));

  // Root the history at the first loaded state.
  useEffect(() => {
    if (state && !hist.current) {
      invoke<PresetsState>("presets_state")
        .then((p) => loadOrInitHistory(p.active ?? "chain", earSnap(rawRef.current ?? state, earRef.current)))
        .catch(() => initHistory(earSnap(rawRef.current ?? state, earRef.current)));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state != null]);


  const switchPreset = (name: string | null) =>
    presetAction(invoke<EqState>("preset_switch", { name }));
  /** A name not taken yet: `base`, else "base 2", "base 3"… */
  const freeName = (base: string) => {
    let name = base;
    for (let n = 2; presets.presets.includes(name); n++) name = `${base} ${n}`;
    return name;
  };
  /** A new preset arrives with a placeholder name, so its settings open with
   *  the name selected, ready to type over. */
  const openFresh = (name: string) => {
    cfgFresh.current = true;
    setDelArm(false);
    setPresetCfg(name);
  };
  const createPreset = (fromLive: boolean) => {
    const name = freeName(fromLive ? "Live copy" : "New preset");
    presetAction(invoke<EqState>("preset_create", { name, fromLive })).then(() => openFresh(name));
  };
  const duplicatePreset = (from: string) => {
    const to = freeName(`${from} copy`);
    invoke<PresetsState>("preset_duplicate", { from, to })
      .then((p) => {
        setPresets(p);
        openFresh(to);
      })
      .catch((e) => showNotice(String(e)));
  };
  const copyFromSource = (source: string) => {
    const name = freeName(`${source.replace(/.txt$/i, "")} copy`);
    invoke<PresetsState>("preset_copy_from_source", { source, name })
      .then((p) => {
        setPresets(p);
        setMenuOpen(false);
        openFresh(name);
      })
      .catch((e) => showNotice(String(e)));
  };
  const deletePreset = (name: string) =>
    presetAction(invoke<EqState>("preset_delete", { name })).then(() =>
      invoke<HotkeyInfo[]>("hotkeys").then(setHotkeyList).catch(() => {}),
    );

  /** Send Fletcher's own chain to the backend (throttled during drags). */
  /** The newest chain waiting for the throttled write: the timer must send the
   *  LATEST values, not the ones from the call that started it, or the final
   *  position of a drag can be dropped (and the reply then snaps it back). */
  // Every write names what it edits: the preset it was made on and the ear
  // (Q-28, 0.7.0 review). The backend applies it to that preset's SAVED
  // chains, replacing only that ear, and drops it if the preset is no longer
  // active. So nothing in flight can land on the wrong preset or ear, and the
  // other ear is never rebuilt here from a possibly stale copy.
  type Push = {
    filters: EqFilter[];
    ear: Ear;
    preset: string | null;
    /** L+R: where the gesture started (ADR-0026). */
    mirror?: { base: ChainSnap; other: ChainSnap } | null;
  };
  const pendingPush = useRef<Push | null>(null);
  const pushChain = (filters: EqFilter[], immediate = false) => {
    // The net under every edit path (pop-outs, keys, the filter editor): on
    // side B nothing is written, and the screen goes back to what plays.
    if (editBlocked()) {
      void refresh();
      return;
    }
    const send = (w: Push) =>
      invoke<EqState>("set_fletcher_chain", {
        filters: snapOf(w.filters),
        right: null,
        preset: w.preset,
        ear: w.ear,
        mirrorFrom: w.mirror ?? null,
      })
        .then((s) => {
          rawRef.current = s;
          setRaw(s);
          const p = projectEar(s, earRef.current);
          // Mid-drag, the response reflects an already-stale position; letting
          // it win snaps the handle back and forth under the cursor. Keep the
          // fresh local values for every filter, take the server's curves.
          const local = stateRef.current;
          if (dragging.current && local && w.ear === earRef.current) {
            setState({
              ...p,
              filters: p.filters.map((f, i) =>
                local.filters[i]
                  ? {
                      ...f,
                      fcHz: local.filters[i].fcHz,
                      gainDb: local.filters[i].gainDb,
                      q: local.filters[i].q,
                    }
                  : f,
              ),
            });
          } else {
            setState(p);
          }
        })
        .catch((e) => {
          showNotice(String(e));
          // A refused L+R edit wasn't written: show what plays.
          if (w.mirror) void refresh();
        });
    const stopTimer = () => {
      if (pushTimer.current != null) window.clearTimeout(pushTimer.current);
      pushTimer.current = null;
    };
    const mine: Push = { filters, ear: earRef.current, preset: presetsRef.current.active };
    if (linkOn()) {
      const r = rawRef.current!;
      const mb = mirrorBase.current;
      if (!mb || mb.preset !== mine.preset || mb.ear !== mine.ear) {
        mirrorBase.current = {
          preset: mine.preset,
          ear: mine.ear,
          base: earSnap(r, mine.ear),
          other: earSnap(r, otherEar(mine.ear)),
        };
      }
      mine.mirror = { base: mirrorBase.current!.base, other: mirrorBase.current!.other };
    }
    // A pending edit for another preset or ear is an edit of its own: send it
    // now rather than let this one replace it.
    const pending = pendingPush.current;
    if (pending && (pending.ear !== mine.ear || pending.preset !== mine.preset)) {
      pendingPush.current = null;
      stopTimer();
      send(pending);
    }
    if (immediate) {
      stopTimer();
      pendingPush.current = null;
      send(mine);
    } else {
      pendingPush.current = mine;
      if (pushTimer.current == null) {
        pushTimer.current = window.setTimeout(() => {
          pushTimer.current = null;
          const latest = pendingPush.current;
          pendingPush.current = null;
          if (latest) send(latest);
        }, 60);
      }
    }
  };

  // ---- the undo graph (Q-17 v1): nodes are COMPLETED gestures ----
  // A snapshot lands only when a gesture finishes: mouse drop, Enter commit,
  // or a wheel burst settling for 250 ms. Undoing then editing doesn't discard
  // the future — it branches. Session-scoped for now.
  type HistNode = {
    id: number;
    parent: number | null;
    children: number[];
    snap: ChainSnap;
    label: string;
    ts: number;
    note?: string;
    pinned?: boolean;
  };
  const hist = useRef<{ nodes: Map<number, HistNode>; current: number; next: number } | null>(null);
  /** Which preset (and, for a split preset, which ear) the tree in `hist` belongs to. */
  const histOwner = useRef<{ preset: string; ear: Ear | null } | null>(null);
  const [histVersion, setHistVersion] = useState(0);
  const [histOpen, setHistOpen] = useState(false);
  const wheelCommit = useRef<number | null>(null);

  const snapOf = (filters: EqFilter[]): ChainSnap =>
    filters
      .filter((f) => f.sourceFile === OWN_FILE)
      .map(({ enabled, kind, fcHz, gainDb, q }) => ({ enabled, kind, fcHz, gainDb, q }));

  const ownSnap = (): ChainSnap => snapOf(stateRef.current?.filters ?? []);

  const initHistory = (snap: ChainSnap) => {
    hist.current = {
      nodes: new Map([
        [0, { id: 0, parent: null, children: [], snap, label: "start", ts: Date.now() }],
      ]),
      current: 0,
      next: 1,
    };
    rail.current = [0];
    setHistVersion((v) => v + 1);
  };

  /** A gesture finished: record the resulting state as a new node. */
  const commitGesture = (label: string) => {
    const wasLinked = mirrorBase.current != null;
    mirrorBase.current = null;
    if (wasLinked) label = `${label} · L+R`;
    const h = hist.current;
    if (!h) return;
    const snap = ownSnap();
    const cur = h.nodes.get(h.current)!;
    // No-op gesture: nothing changed but on/off, which isn't history.
    const shape = (s: ChainSnap) => JSON.stringify(s.map(({ enabled: _on, ...rest }) => rest));
    if (shape(snap) === shape(cur.snap)) return;
    const node: HistNode = {
      id: h.next++,
      parent: cur.id,
      children: [],
      snap,
      label,
      ts: Date.now(),
    };
    cur.children.push(node.id);
    h.nodes.set(node.id, node);
    h.current = node.id;
    buildRail(node.id);
    setHistVersion((v) => v + 1);
  };

  /** A burst (wheel notches, held arrow keys) becomes one history node once it
   *  pauses for a second; an undo or redo before then records it first. */
  const wheelLabel = useRef("");
  const settleGesture = (label: string) => {
    if (wheelCommit.current != null) window.clearTimeout(wheelCommit.current);
    wheelLabel.current = label;
    wheelCommit.current = window.setTimeout(() => {
      wheelCommit.current = null;
      commitGesture(label);
    }, 1000);
  };
  const settleWheelGesture = () => settleGesture("Q scroll");
  const flushGesture = () => {
    if (wheelCommit.current == null) return;
    window.clearTimeout(wheelCommit.current);
    wheelCommit.current = null;
    commitGesture(wheelLabel.current);
  };

  const applySnap = (snap: ChainSnap) => {
    // A real move supersedes any inspector preview — never "restore" over it.
    previewRestore.current = null;
    const cur = stateRef.current;
    if (!cur) return;
    const foreign = cur.filters.filter((f) => f.sourceFile !== OWN_FILE);
    const own: EqFilter[] = snap.map((s) => ({
      ...s,
      responseDb: [],
      sourceFile: OWN_FILE,
    }));
    const filters = [...foreign, ...own];
    setState({ ...cur, filters });
    // Same filters as now: keep what's selected (undoing a move shouldn't
    // drop the filter you're working on). A different set: indexes no longer
    // mean the same filters, so clear.
    if (filters.length !== cur.filters.length) selectOnly(null);
    pushChain(filters, true);
  };

  // The RAIL: clicking a node fixes the whole undo/redo track — its ancestry
  // up to root, its descent to a leaf via latest-created children. Ctrl+Z/Y
  // walk this fixed rail; only jumps and new gestures re-lay it.
  const rail = useRef<number[]>([]);

  const buildRail = (id: number) => {
    const h = hist.current;
    if (!h || !h.nodes.has(id)) return;
    const up: number[] = [];
    let c: number | null = id;
    while (c != null) {
      up.push(c);
      c = h.nodes.get(c)?.parent ?? null;
    }
    up.reverse();
    let cur = id;
    for (;;) {
      const kids = h.nodes.get(cur)?.children ?? [];
      if (!kids.length) break;
      const latest = kids[kids.length - 1];
      up.push(latest);
      cur = latest;
    }
    rail.current = up;
  };

  /** Move along the existing rail without re-laying it. */
  const moveTo = (id: number) => {
    // Undo/redo would write the step and silently land on A (TB-54).
    if (editBlocked()) return;
    const h = hist.current;
    const node = h?.nodes.get(id);
    if (!h || !node) return;
    h.current = id;
    // On/off isn't history: keep each filter's live on/off when the step has
    // the same filters, so undoing a gain change can't switch one back on.
    const live = ownSnap();
    const snap =
      live.length === node.snap.length
        ? node.snap.map((f, k) => ({ ...f, enabled: live[k].enabled }))
        : node.snap;
    applySnap(snap);
    mirrorBase.current = null;
    setHistVersion((v) => v + 1);
  };

  /** A deliberate jump (click): move AND re-lay the rail through this node. */
  const jumpTo = (id: number) => {
    if (editBlocked()) return;
    buildRail(id);
    moveTo(id);
  };

  const railIndex = (): number => {
    const h = hist.current;
    if (!h) return -1;
    let idx = rail.current.indexOf(h.current);
    if (idx < 0) {
      buildRail(h.current);
      idx = rail.current.indexOf(h.current);
    }
    return idx;
  };

  const undo = () => {
    flushGesture();
    const idx = railIndex();
    if (idx > 0) moveTo(rail.current[idx - 1]);
  };

  const redo = () => {
    flushGesture();
    const idx = railIndex();
    if (idx >= 0 && idx < rail.current.length - 1) moveTo(rail.current[idx + 1]);
  };

  /** Delete a node and its whole subtree (a branch prune). Root is immortal. */
  const deleteNode = (id: number) => {
    const h = hist.current;
    if (!h || id === 0) return;
    const node = h.nodes.get(id);
    if (!node || node.parent == null) return;
    const doomed: number[] = [];
    const stack = [id];
    while (stack.length) {
      const n = stack.pop()!;
      doomed.push(n);
      stack.push(...(h.nodes.get(n)?.children ?? []));
    }
    const parent = h.nodes.get(node.parent)!;
    parent.children = parent.children.filter((c) => c !== id);
    const wasInside = doomed.includes(h.current);
    doomed.forEach((d) => h.nodes.delete(d));
    if (wasInside) {
      h.current = parent.id;
      applySnap(parent.snap);
    }
    buildRail(h.current);
    setHistVersion((v) => v + 1);
  };

  // ---- the history inspector's actions (Q-24) ----

  /** Drag-graft: copy a node's exact sound in as ONE clean step under any
   *  other node — a chain of 100 messy edits becomes a single child of the
   *  ancestor you dropped it on. The original branch stays until pruned
   *  (history never lies); nodes are full snapshots, so the copy is exact
   *  wherever it lands. The graft becomes current, audibly. */
  const graftNode = (id: number, ontoId: number) => {
    const h = hist.current;
    const src = h?.nodes.get(id);
    const onto = h?.nodes.get(ontoId);
    // Dropping on its own parent is allowed: that's a plain node duplicate.
    if (!h || !src || !onto || id === ontoId) return;
    // steps from src up to onto, when onto is an ancestor — names the label
    let d = 0;
    let c: number | null = src.parent;
    for (let steps = 1; c != null; steps++) {
      if (c === ontoId) {
        d = steps;
        break;
      }
      c = h.nodes.get(c)?.parent ?? null;
    }
    const node: HistNode = {
      id: h.next++,
      parent: onto.id,
      children: [],
      snap: src.snap.map((f) => ({ ...f })),
      label: d ? `${d} edit${d === 1 ? "" : "s"} in one` : `from #${src.id}`,
      ts: Date.now(),
      note: src.note,
    };
    onto.children.push(node.id);
    h.nodes.set(node.id, node);
    h.current = node.id;
    applySnap(node.snap);
    buildRail(node.id);
    setHistVersion((v) => v + 1);
  };

  /** Rename / annotate / pin — labels become intentions, notes become memory. */
  const editNode = (id: number, patch: NodePatch) => {
    const h = hist.current;
    const n = h?.nodes.get(id);
    if (!n) return;
    if (patch.label !== undefined && patch.label) n.label = patch.label;
    if (patch.note !== undefined) n.note = patch.note || undefined;
    if (patch.pinned !== undefined) n.pinned = patch.pinned || undefined;
    setHistVersion((v) => v + 1);
  };

  /** Level-matched preview of an arbitrary snap; null restores what played
   *  before the first preview. Uses preview_chain — fletcher.txt only, no
   *  preset mutation, no A/B side reset. */
  const previewRestore = useRef<{ snap: ChainSnap; ear: Ear } | null>(null);
  /** Audition `a` at the level it plays when compared with `partner`. The
   *  backend says whether that pair CAN be matched; when it can't, say so
   *  rather than imply an honest comparison (ADR-0016, follow-up R6). */
  const previewPaired = (a: EarChains, partner: EarChains | null) =>
    invoke<boolean>("preview_chain", {
      filters: a.filters,
      right: a.right,
      partner: partner?.filters ?? null,
      partnerRight: partner?.right ?? null,
    })
      .then((matched) => {
        if (!matched)
          showNotice("These two can't be loudness-matched — the boosts are too large in total, so this is louder-vs-quieter.");
      })
      .catch((e) => showNotice(String(e)));
  /** The active preset as saved, both ears (not what side B or a preview plays). */
  const currentChains = (): EarChains => {
    const r = rawRef.current;
    return r ? { filters: earSnap(r, "left"), right: r.split ? earSnap(r, "right") : null } : withOtherEar(ownSnap());
  };
  /** A recorded contender: the right ear when it was split, else one chain. */
  const recorded = (filters: ChainSnap, right?: ChainSnap | null): EarChains => ({ filters, right: right ?? null });
  const previewSnap = (snap: ChainSnap | null, partner?: ChainSnap | null) => {
    if (snap) {
      if (previewRestore.current == null) previewRestore.current = { snap: ownSnap(), ear: earRef.current };
      // A node is one ear's step: the other ear plays what it has now. With a
      // partner (the node it's compared to), both play at the paired level.
      previewPaired(withOtherEar(snap), partner ? withOtherEar(partner) : null);
    } else {
      const back = previewRestore.current;
      previewRestore.current = null;
      if (back)
        invoke("preview_chain", withOtherEar(back.snap, back.ear)).catch((e) => showNotice(String(e)));
    }
  };

  // The hist-cmd listener runs in a [] effect; these refs keep it (and the
  // inspector callbacks) reading fresh state instead of stale closures.
  const trialsRef = useRef(trials);
  trialsRef.current = trials;
  const presetsRef = useRef(presets);
  presetsRef.current = presets;

  /** Blind-test two tree nodes — closes Q-17's last residual. The trial room
   *  lives in the main window, so surface it (the pop-out may have started this). */
  const abxNodes = (aId: number, bId: number) => {
    const h = hist.current;
    const a = h?.nodes.get(aId);
    const b = h?.nodes.get(bId);
    if (!a || !b) return;
    previewRestore.current = null; // the session owns fletcher.txt now
    setHistOpen(false);
    const name = (n: HistNode) => `node #${n.id} · ${n.label}`;
    // Nodes are one ear's steps: each plays on its ear, the other ear as now.
    const [ca, cb] = [withOtherEar(a.snap), withOtherEar(b.snap)];
    invoke<AbxState>("trial_start", {
      spec: {
        protocol: "abx",
        material: { kind: "system" },
        a: ca.filters,
        b: cb.filters,
        aRight: ca.right,
        bRight: cb.right,
        aName: name(a),
        bName: name(b),
        stop: { kind: "fixedN", trials: trialsRef.current },
      },
    })
      .then((s) => {
        setAbx(s);
        setAbxResult(null);
      })
      .catch((e) => showNotice(String(e)));
    import("@tauri-apps/api/window")
      .then(({ getCurrentWindow }) => {
        const w = getCurrentWindow();
        return w.show().then(() => w.setFocus());
      })
      .catch(() => {});
  };

  /** Promote a node's chain into a preset (auto-suffixed name, not activated). */
  const promoteNode = (id: number) => {
    const n = hist.current?.nodes.get(id);
    if (!n) return;
    // sanitize_name caps at 60 bytes — leave headroom for the auto-suffix.
    const base = `${presetsRef.current.active ?? "chain"} · ${n.label === "start" ? "root" : n.label}`.slice(0, 48);
    // What a preview of this node plays: it on its ear, the other ear as now.
    invoke<string>("preset_create_from_chain", { name: base, ...withOtherEar(n.snap) })
      .then((saved) => {
        refreshPresets();
        showNotice(`saved as preset “${saved}” — select it in the preset menu to activate`);
      })
      .catch((e) => showNotice(String(e)));
  };

  // ---- history persistence: trees survive restarts; files are the export ----
  const serializeHistory = (): string | null => {
    const h = hist.current;
    if (!h) return null;
    return JSON.stringify({
      version: 1,
      current: h.current,
      nodes: [...h.nodes.values()].map((n) => ({
        id: n.id,
        parent: n.parent,
        children: [...n.children],
        label: n.label,
        ts: n.ts,
        snap: n.snap,
        note: n.note,
        pinned: n.pinned,
      })),
    });
  };

  const installHistory = (raw: string): boolean => {
    try {
      const d = JSON.parse(raw);
      if (d?.version !== 1 || !Array.isArray(d.nodes)) return false;
      const nodes = new Map<number, HistNode>();
      for (const n of d.nodes) {
        nodes.set(n.id, {
          id: n.id,
          parent: n.parent ?? null,
          children: [...(n.children ?? [])],
          snap: n.snap ?? [],
          label: String(n.label ?? "step"),
          ts: n.ts ?? Date.now(),
          note: typeof n.note === "string" && n.note ? n.note : undefined,
          pinned: n.pinned === true ? true : undefined,
        });
      }
      if (!nodes.has(0)) return false;
      const next = Math.max(...nodes.keys()) + 1;
      const current = nodes.has(d.current) ? d.current : 0;
      hist.current = { nodes, current, next };
      buildRail(current);
      setHistVersion((v) => v + 1);
      return true;
    } catch {
      return false;
    }
  };

  /** Load a preset's saved tree, or root a fresh one. If the live chain has
   *  drifted from the tree's current node, append a "resumed" node. */
  const loadOrInitHistory = (name: string, currentSnap: ChainSnap) => {
    // A split preset keeps a tree per ear, like two presets (Q-28).
    const treeEar = rawRef.current?.split ? earRef.current : null;
    const owner = { preset: name, ear: treeEar };
    // Only the newest load installs: an older one answering late (a preset
    // switch racing a split, an ear switch) must not put its tree back.
    const gen = ++histLoadGen.current;
    invoke<string | null>("history_load", { preset: name, ear: treeEar })
      .then((raw) => {
        if (gen !== histLoadGen.current) return;
        // The owner changes together with the tree, never before it.
        histOwner.current = owner;
        if (raw && installHistory(raw)) {
          const h = hist.current!;
          const nodeSnap = h.nodes.get(h.current)!.snap;
          if (JSON.stringify(nodeSnap) !== JSON.stringify(currentSnap)) {
            const cur = h.nodes.get(h.current)!;
            const node: HistNode = {
              id: h.next++,
              parent: cur.id,
              children: [],
              snap: currentSnap,
              label: "resumed",
              ts: Date.now(),
            };
            cur.children.push(node.id);
            h.nodes.set(node.id, node);
            h.current = node.id;
            buildRail(node.id);
            setHistVersion((v) => v + 1);
          }
        } else {
          initHistory(currentSnap);
        }
      })
      .catch(() => {
        if (gen !== histLoadGen.current) return;
        histOwner.current = owner;
        initHistory(currentSnap);
      });
  };
  const histLoadGen = useRef(0);

  // Debounced autosave of the tree, to the preset (and ear) it was loaded for.
  // No owner = a split, join or load is replacing the tree: nothing to save.
  const autosaveTimer = useRef<number | null>(null);
  const cancelAutosave = () => {
    if (autosaveTimer.current != null) window.clearTimeout(autosaveTimer.current);
    autosaveTimer.current = null;
  };
  useEffect(() => {
    if (!hist.current) return;
    const owner = histOwner.current;
    if (!owner) return;
    autosaveTimer.current = window.setTimeout(() => {
      autosaveTimer.current = null;
      const data = serializeHistory();
      if (data) {
        invoke("history_save", { preset: owner.preset, ear: owner.ear, data }).catch(() => {});
      }
    }, 400);
    return cancelAutosave;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [histVersion, presets.active]);

  // ---- per-ear EQ (Q-28): each ear of a split preset is like a preset of its own ----
  /** Presets with a chain per ear (null = not loaded yet). */
  const [splitList, setSplitList] = useState<string[] | null>(null);
  const [joinOpen, setJoinOpen] = useState(false);
  const [perEarErr, setPerEarErr] = useState<string | null>(null);
  const loadSplitList = () =>
    invoke<string[]>("split_presets")
      .then(setSplitList)
      .catch(() => {});
  /** Settings › Edit each ear separately. Off is refused while any preset is
   *  split; the reason comes with a way to join them. */
  const togglePerEar = async () => {
    if (!settings) return;
    // Off may join the active preset (keeping the left tree): save the tree
    // first, never after, or a joined preset could get a right tree back.
    if (settings.perEar) await flushHistory();
    invoke<SettingsState>("set_per_ear", { on: !settings.perEar })
      .then((s) => {
        setSettings(s);
        setPerEarErr(null);
        if (!s.perEar) {
          // Presets whose ears were the same are joined: reload what plays,
          // and the active preset's one tree (owning nothing until then).
          histOwner.current = null;
          refresh().then(() => {
            const r = rawRef.current;
            if (r) loadOrInitHistory(presetsRef.current.active ?? "chain", earSnap(r, earRef.current));
          });
        }
      })
      .catch((e) => {
        setPerEarErr(String(e));
        loadSplitList();
      });
  };
  /** Join a preset's ears, keeping one ear's chain and its history. */
  const joinPreset = async (name: string, keep: Ear) => {
    const active = presetsRef.current.active === name;
    if (active) await flushHistory();
    try {
      const s = await invoke<EqState>("chains_split", { name, join: keep });
      if (active) {
        // The tree in memory may be the dropped ear's: own nothing until the
        // kept ear's tree, now the preset's one tree, is installed.
        histOwner.current = null;
        adopt(s);
        loadOrInitHistory(name, earSnap(s, earRef.current));
      }
      const left = await invoke<string[]>("split_presets");
      setSplitList(left);
      if (!left.length) {
        setJoinOpen(false);
        // Joined because switching off was refused: finish switching off.
        if (perEarErr) {
          setPerEarErr(null);
          void togglePerEar();
        }
      }
    } catch (e) {
      showNotice(String(e));
    }
  };
  useEffect(() => {
    if (view === "settings") loadSplitList();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view]);

  /** Save the tree now (not after the autosave's delay): an ear switch or a
   *  split is about to replace it, and the backend copies it on a split. */
  const flushHistory = () => {
    // Saved now, so the pending autosave mustn't fire later with an owner that
    // a split or join is about to make wrong.
    cancelAutosave();
    const owner = histOwner.current;
    const data = serializeHistory();
    return owner && data
      ? invoke("history_save", { preset: owner.preset, ear: owner.ear, data }).catch(() => {})
      : Promise.resolve();
  };
  /** Make `e` the ear the EQ page edits: its filters, curve and history. */
  const switchEar = (e: Ear) => {
    if (e === earRef.current) return;
    mirrorBase.current = null;
    void flushHistory();
    earRef.current = e;
    setEarState(e);
    writePref("fletcher.ear", e);
    const r = rawRef.current;
    if (!r?.split) return;
    const p = projectEar(r, e);
    setState(p);
    selectOnly(null);
    setEditor(null);
    loadOrInitHistory(presetsRef.current.active ?? "chain", earSnap(r, e));
  };
  /** Pick how a split preset is shown. On an unsplit preset this splits it:
   *  both ears start the same, so nothing audible changes (Q-28). */
  /** Give the active preset its two ears (both start the same, so nothing
   *  audible changes), landing on the ear the view asks for. */
  const splitActive = async (active: string): Promise<boolean> => {
    await flushHistory();
    try {
      const s = await invoke<EqState>("chains_split", { name: active, join: null });
      // The tree in memory may not even be this preset's yet (a preset switch
      // still loading): own nothing until the ear's own tree is installed.
      histOwner.current = null;
      rawRef.current = s;
      setRaw(s);
      const p = projectEar(s, earRef.current);
      setState(p);
      selectOnly(null);
      // The left ear keeps the preset's tree file; the right got a copy.
      loadOrInitHistory(active, earSnap(s, earRef.current));
      return true;
    } catch (e) {
      showNotice(String(e));
      return false;
    }
  };
  const pickEarView = async (v: EarView) => {
    if (!settings?.perEar) return;
    const active = presetsRef.current.active;
    if (!rawRef.current?.split) {
      if (!active) {
        showNotice("pick a preset first: each ear's chain belongs to a preset");
        return;
      }
      if (!(await splitActive(active))) return;
    }
    setEarViewState(v);
    writePref("fletcher.earview", v);
    if (v === "left" || v === "right") switchEar(v);
  };
  // While per-ear editing is on, the active preset always has its two ears:
  // the view is there as soon as you look, no click needed (owner, Q-28).
  // Tried once per preset activation, so a refusal (a blind test) can't loop.
  // A preset already split when it became active counts as tried too: joining
  // it from ⚙ must not split it straight back. A new activation resets this.
  const autoSplitTried = useRef<string | null>(null);
  useEffect(() => {
    autoSplitTried.current = null;
  }, [presets.active]);
  useEffect(() => {
    const active = presets.active;
    if (!settings?.perEar) {
      autoSplitTried.current = null;
      return;
    }
    if (!raw || !active || abx || autoSplitTried.current === active) return;
    autoSplitTried.current = active;
    if (!raw.split) void splitActive(active);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settings?.perEar, raw?.split, presets.active, abx != null]);

  const exportHistory = async () => {
    try {
      const { save } = await import("@tauri-apps/plugin-dialog");
      const path = await save({
        defaultPath: `${presets.active ?? "chain"} history.json`,
        filters: [{ name: "Fletcher history", extensions: ["json"] }],
      });
      if (!path) return;
      const data = serializeHistory();
      if (!data) return;
      await invoke("history_export", { path, data });
      showNotice(`history exported to ${path}`);
    } catch (e) {
      showNotice(String(e));
    }
  };

  const importHistory = async () => {
    try {
      const { open } = await import("@tauri-apps/plugin-dialog");
      const path = await open({
        multiple: false,
        filters: [{ name: "Fletcher history", extensions: ["json"] }],
      });
      if (typeof path !== "string") return;
      const raw = await invoke<string>("history_import", { path });
      if (installHistory(raw)) {
        const h = hist.current!;
        applySnap(h.nodes.get(h.current)!.snap);
        showNotice("history imported — you're on its latest node, audibly");
      } else {
        showNotice("that file isn't a Fletcher history");
      }
    } catch (e) {
      showNotice(String(e));
    }
  };

  // Serializable tree for the shared canvas + pop-out sync. Snapshots ride
  // along since Q-24: the inspector needs them in both windows (they're small,
  // and curves are recomputed per window through chain_curves).
  const treeData = useMemo<HistTreeData | null>(() => {
    const h = hist.current;
    if (!h) return null;
    return {
      nodes: [...h.nodes.values()].map((n) => ({
        id: n.id,
        parent: n.parent,
        children: [...n.children],
        label: n.label,
        ts: n.ts,
        snap: n.snap,
        note: n.note,
        pinned: n.pinned,
      })),
      current: h.current,
      // A split preset's tree is one ear's: say which (the pop-out shows this too).
      name: `${presets.active ?? "chain"}${histOwner.current?.ear ? ` · ${histOwner.current.ear} ear` : ""}`,
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [histVersion, presets.active, ear]);
  const treeDataRef = useRef<HistTreeData | null>(null);
  treeDataRef.current = treeData;

  // Live-sync the pop-out window; answer its hello; act on its commands.
  useEffect(() => {
    if (treeData) emit("hist-sync", treeData);
  }, [treeData]);
  // The command bus dispatches through a ref refreshed every render. Vite
  // fast-refresh does NOT re-run []-effects, so a listener that captures app
  // closures directly keeps executing STALE code after hot reloads — the
  // pop-out path acting on old behavior while the main path uses new. The
  // registered callbacks below are permanent trampolines; only this ref's
  // body ever swaps, so both paths are always the same code.
  type HistCmd = {
    type: string;
    id: number;
    base?: number;
    patch?: NodePatch;
    snap?: ChainSnap | null;
    /** A preview's comparison partner: both play at the paired level (ADR-0016). */
    partner?: ChainSnap | null;
    spec?: { sel: number | null; base: number | null; cmp: number[] };
  };
  const busRef = useRef<{
    hello: () => void;
    cmd: (p: HistCmd) => void;
    diffHello: () => void;
    feHello: () => void;
    feCmd: (c: FeCmd) => void;
    eqKey: (k: EqKey) => void;
  }>({
    hello: () => {},
    cmd: () => {},
    diffHello: () => {},
    feHello: () => {},
    feCmd: () => {},
    eqKey: () => {},
  });
  busRef.current = {
    hello: () => {
      if (treeDataRef.current) emit("hist-sync", treeDataRef.current);
    },
    cmd: (p) => {
      if (p.type === "jump") jumpTo(p.id);
      else if (p.type === "del") deleteNode(p.id);
      else if (p.type === "undo") undo();
      else if (p.type === "redo") redo();
      else if (p.type === "edit" && p.patch) editNode(p.id, p.patch);
      else if (p.type === "preview" && p.snap) previewSnap(p.snap, p.partner);
      else if (p.type === "restore") previewSnap(null);
      else if (p.type === "abx" && p.base != null) abxNodes(p.id, p.base);
      else if (p.type === "promote") promoteNode(p.id);
      else if (p.type === "compare" && p.spec) onCompareSpec(p.spec);
      else if (p.type === "popdiff") popOutDiff();
      else if (p.type === "graft" && p.base != null) graftNode(p.id, p.base);
      else if (p.type === "import") importHistory();
      else if (p.type === "export") exportHistory();
    },
    diffHello: () => emitDiffSync(),
    feHello: () => emitFeSync(),
    feCmd: (c) => onFeCmd(c),
    // The filter editor pop-out's editing keys (focus-scoped OS shortcuts).
    eqKey: (k) => {
      eqKey(k, feIndex);
    },
  };
  useEffect(() => {
    const u1 = listen("hist-hello", () => busRef.current.hello());
    const u2 = listen<HistCmd>("hist-cmd", (e) => busRef.current.cmd(e.payload));
    const u3 = listen("diff-hello", () => busRef.current.diffHello());
    const u4 = listen("fe-hello", () => busRef.current.feHello());
    const u5 = listen<FeCmd>("fe-cmd", (e) => busRef.current.feCmd(e.payload));
    const u6 = listen<EqKey>("eq-key", (e) => busRef.current.eqKey(e.payload));
    return () => {
      for (const u of [u1, u2, u3, u4, u5, u6]) u.then((f) => f());
    };
  }, []);

  const popOutHistory = async () => {
    try {
      const { WebviewWindow } = await import("@tauri-apps/api/webviewWindow");
      const existing = await WebviewWindow.getByLabel("history");
      if (existing) {
        await existing.show().catch(() => {});
        await existing.setFocus();
      } else {
        new WebviewWindow("history", {
          url: "index.html?view=history",
          title: "Fletcher — History",
          width: 1050,
          height: 760,
        });
      }
      setHistOpen(false);
    } catch (e) {
      showNotice(String(e));
    }
  };

  // ---- the difference pop-out: mirrors the last-touched inspector's compare,
  // re-resolved against the live tree so it keeps tracking while you edit ----
  const diffSpecRef = useRef<{ sel: number | null; base: number | null; cmp: number[] }>({
    sel: null,
    base: null,
    cmp: [],
  });
  const emitDiffSync = () => {
    const h = hist.current;
    if (!h) return;
    const spec = diffSpecRef.current;
    const selId = spec.sel != null && h.nodes.has(spec.sel) ? spec.sel : h.current;
    const selN = h.nodes.get(selId)!;
    const baseId =
      spec.base != null && h.nodes.has(spec.base) && spec.base !== selId ? spec.base : selN.parent;
    const base = baseId != null ? h.nodes.get(baseId) ?? null : null;
    const ids = [selId, ...spec.cmp.filter((id) => id !== selId && h.nodes.has(id))];
    const payload: DiffSync = {
      base: base ? { id: base.id, label: base.label, snap: base.snap } : null,
      series: ids.map((id, k) => {
        const n = h.nodes.get(id)!;
        return { id: n.id, label: n.label, color: CMP_COLORS[k % CMP_COLORS.length], snap: n.snap };
      }),
    };
    emit("diff-sync", payload);
  };
  const onCompareSpec = (spec: { sel: number | null; base: number | null; cmp: number[] }) => {
    diffSpecRef.current = spec;
    emitDiffSync();
  };
  // Any tree change (gesture, undo, prune, preset switch) re-resolves the compare.
  useEffect(() => {
    emitDiffSync();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [histVersion]);

  const popOutDiff = async () => {
    try {
      const { WebviewWindow } = await import("@tauri-apps/api/webviewWindow");
      const existing = await WebviewWindow.getByLabel("diff");
      if (existing) {
        await existing.show().catch(() => {});
        await existing.setFocus();
      } else {
        new WebviewWindow("diff", {
          url: "index.html?view=diff",
          title: "Fletcher — Difference",
          width: 880,
          height: 560,
        });
      }
    } catch (e) {
      showNotice(String(e));
    }
  };

  const histStats = useMemo(() => {
    const h = hist.current;
    if (!h) return { edits: 0, branches: 0 };
    let branches = 0;
    h.nodes.forEach((n) => {
      if (n.children.length > 1) branches++;
    });
    return { edits: h.nodes.size - 1, branches };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [histVersion]);

  // Filter clipboard: Ctrl+C writes the selected filter as a real APO line
  // to the OS clipboard (shareable anywhere); Ctrl+V parses clipboard text
  // through the engine — one filter, many lines, or a whole pasted preset.
  const filterClipboard = useRef<{ enabled: boolean; kind: string; fcHz: number; gainDb: number; q: number }[]>([]);

  const copySelectedFilter = () => {
    const cur = stateRef.current;
    if (!cur) return;
    const ord = orderedRef.current;
    const members = ord.filter((o) => multiSelRef.current.has(o.i)).map((o) => cur.filters[o.i]);
    if (members.length === 0) return;
    filterClipboard.current = members.map((f) => ({
      enabled: f.enabled,
      kind: f.kind,
      fcHz: f.fcHz,
      gainDb: f.gainDb,
      q: f.q,
    }));
    const text = members.map(apoLine).join("\r\n");
    navigator.clipboard?.writeText(text).catch(() => {});
    showNotice(
      members.length === 1
        ? `copied ${members[0].kind} ${fmtHz(members[0].fcHz)} Hz — Ctrl+V pastes it into any preset`
        : `copied ${members.length} filters — Ctrl+V pastes them into any preset`,
    );
  };

  const pasteFilters = async () => {
    if (editBlocked()) return;
    let pasted: { enabled: boolean; kind: string; fcHz: number; gainDb: number; q: number }[] = [];
    try {
      const text = await navigator.clipboard.readText();
      if (text?.trim()) {
        pasted = await invoke("parse_filters", { text });
      }
    } catch {
      /* clipboard unreadable — fall through to the internal copy */
    }
    if (pasted.length === 0 && filterClipboard.current.length) pasted = filterClipboard.current;
    if (pasted.length === 0) return;
    const cur = stateRef.current;
    if (!cur) return;
    const fresh: EqFilter[] = pasted.map((p) => ({
      ...p,
      responseDb: [],
      sourceFile: OWN_FILE,
    }));
    const filters = [...cur.filters, ...fresh];
    setState({ ...cur, filters });
    setSelected(filters.length - 1);
    setMultiSel(new Set(fresh.map((_, k) => cur.filters.length + k)));
    anchorSelRef.current = filters.length - 1;
    pushChain(filters, true);
    window.setTimeout(() => commitGesture(pasted.length === 1 ? "paste filter" : `paste ${pasted.length} filters`), 0);
    showNotice(`pasted ${pasted.length} filter${pasted.length > 1 ? "s" : ""}`);
  };

  // Trampoline (same reason as the command bus): the registered handler is
  // permanent; the ref body carries the always-current behavior.
  const keyRef = useRef<(e: KeyboardEvent) => void>(() => {});
  keyRef.current = (e: KeyboardEvent) => {
    // Typing targets keep their keys; a slider or checkbox that merely has focus
    // (after you dragged it) must not swallow Ctrl+Z and the other shortcuts.
    const el = e.target as HTMLElement;
    const typing =
      el?.tagName === "TEXTAREA" ||
      el?.tagName === "SELECT" ||
      (el?.tagName === "INPUT" && !["range", "checkbox", "radio", "button"].includes((el as HTMLInputElement).type));
    if (typing) return;
    // EQ editing keys, unless a control has focus (a slider keeps its own
    // arrows, Tab still walks buttons) or a menu or dialog is open on top.
    if (
      viewModeRef.current === "eq" &&
      EQ_KEYS.has(e.key) &&
      !el?.closest?.("input, select, textarea, button, a") &&
      !document.querySelector(".palette, .preset-menu, .hist-backdrop") &&
      eqKey({ key: e.key, shift: e.shiftKey, ctrl: e.ctrlKey, alt: e.altKey, repeat: e.repeat })
    ) {
      e.preventDefault();
      return;
    }
    const k = e.key.toLowerCase();
    if (viewModeRef.current === "eq" && probeKey(e, k)) {
      e.preventDefault();
      return;
    }
    if (e.ctrlKey && !e.shiftKey && k === "z") {
      e.preventDefault();
      undo();
    } else if ((e.ctrlKey && k === "y") || (e.ctrlKey && e.shiftKey && k === "z")) {
      e.preventDefault();
      redo();
    } else if (e.ctrlKey && k === "c" && !window.getSelection()?.toString()) {
      copySelectedFilter();
    } else if (e.ctrlKey && k === "v") {
      pasteFilters();
    } else if (e.key === "Escape") {
      selectOnly(null);
      setTypeMenu(null);
      if (viewModeRef.current === "clips") clearRegion();
    } else if (k === "x" && e.altKey && ioRegionRef.current) {
      // Resolve: Alt+X clears the in/out region.
      e.preventDefault();
      clearRegion();
    } else if (e.key === " " && trackSessRef.current) {
      // Resolve: space = play/pause, wherever you are while a track session runs.
      e.preventDefault();
      invoke("track_toggle").catch(() => {});
    } else if (k === "c" && timelineHover.current != null) {
      // Resolve: C = playhead to cursor; HELD C + drag = audible scrub.
      e.preventDefault();
      if (!e.repeat) scrubStart();
    } else if (k === "i" && trackSessRef.current && !trackSessRef.current.phase) {
      e.preventDefault();
      setIn(trackPosRef.current.posS);
    } else if (k === "o" && trackSessRef.current && !trackSessRef.current.phase) {
      e.preventDefault();
      setOut(trackPosRef.current.posS);
    }
  };
  const keyUpRef = useRef<(e: KeyboardEvent) => void>(() => {});
  keyUpRef.current = (e: KeyboardEvent) => {
    if (e.key.toLowerCase() === "c") {
      scrubEnd();
      probeFns.current.stop(false);
    }
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => keyRef.current(e);
    const onKeyUp = (e: KeyboardEvent) => keyUpRef.current(e);
    window.addEventListener("keydown", onKey);
    window.addEventListener("keyup", onKeyUp);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("keyup", onKeyUp);
    };
  }, []);

  const mutateFilter = (i: number, patch: Partial<EqFilter>, immediate = false) => {
    const cur = stateRef.current;
    if (!cur) return;
    const filters = cur.filters.map((f, j) => (j === i ? { ...f, ...patch } : f));
    setState({ ...cur, filters });
    pushChain(filters, immediate);
  };


  /** A new peak at 1 kHz, or at `atHz` (narrow: found by ear, ADR-0025). */
  const addFilter = (atHz: number | null = null) => {
    if (editBlocked()) return;
    const cur = stateRef.current;
    if (!cur) return;
    const fresh: EqFilter = {
      enabled: true,
      kind: "PK",
      fcHz: atHz == null ? 1000 : +atHz.toFixed(atHz < 100 ? 1 : 0),
      gainDb: 0,
      q: atHz == null ? 1 : 4,
      responseDb: cur.freqs.map(() => 0),
      sourceFile: OWN_FILE,
    };
    const filters = [...cur.filters, fresh];
    setState({ ...cur, filters });
    selectOnly(filters.length - 1);
    pushChain(filters, true);
    window.setTimeout(() => commitGesture("add filter"), 0);
  };

  /** Insert a copy of filter i right after it, and select the copy. */
  const duplicateFilter = (i: number) => {
    const cur = stateRef.current;
    if (!cur || !cur.filters[i]) return;
    const filters = [...cur.filters.slice(0, i + 1), { ...cur.filters[i] }, ...cur.filters.slice(i + 1)];
    setState({ ...cur, filters });
    selectOnly(i + 1);
    pushChain(filters, true);
    window.setTimeout(() => commitGesture("duplicate filter"), 0);
  };

  /** Open the large editor above filter i's card (the strip sits at the bottom). */
  const openEditor = (i: number, card: HTMLElement) => {
    const r = card.getBoundingClientRect();
    const width = 600;
    setFeIndex(i);
    setEditor({
      left: Math.max(8, Math.min(r.left, window.innerWidth - width - 8)),
      bottom: Math.max(8, window.innerHeight - r.top + 8),
    });
  };
  const closeEditor = useCallback(() => setEditor(null), []);
  // The editor follows the selection: pick another of your filters (graph or
  // strip) and the popover and the window both show that one.
  useEffect(() => {
    if (multiSel.size !== 1) return;
    const j = [...multiSel][0];
    if (j !== feIndex && stateRef.current?.filters[j]?.sourceFile === OWN_FILE) setFeIndex(j);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [multiSel]);

  /** The EQ graph's ghosts, for the filter editor's plot (popover and window). */
  const feGhosts: GhostView | null = overlay && anyGhost(ghosts) ? { overlay, prefs: ghosts, ear, split: !!settings?.perEar } : null;
  // The filter-editor window (Q-20 pattern): main owns the truth.
  const emitFeSync = () => {
    const f = state && feIndex != null ? state.filters[feIndex] : undefined;
    const own = f?.sourceFile === OWN_FILE;
    const payload: FeSync = {
      index: own ? feIndex : null,
      filter: own ? f! : null,
      freqs: state?.freqs ?? [],
      totalDb: state ? state.sumDb.map((db) => db - state.preampDb) : [],
      ghosts: feGhosts,
      showEq: ghosts.eq,
    };
    emit("fe-sync", payload);
  };
  useEffect(() => {
    emitFeSync();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state, feIndex, overlay, ghosts, ear]);
  const onFeCmd = (c: FeCmd) => {
    if (c.type === "slide") {
      dragging.current = c.active;
      return;
    }
    if (feIndex == null || stateRef.current?.filters[feIndex]?.sourceFile !== OWN_FILE) return;
    if (c.type === "patch") mutateFilter(feIndex, c.patch, c.immediate);
    else if (c.type === "gesture") window.setTimeout(() => commitGesture(c.label), 0);
    else if (c.type === "duplicate") duplicateFilter(feIndex);
    else if (c.type === "delete") {
      deleteSelected(feIndex);
      setFeIndex(null);
    }
  };
  const popOutEditor = async () => {
    try {
      const { WebviewWindow } = await import("@tauri-apps/api/webviewWindow");
      const existing = await WebviewWindow.getByLabel("filter");
      if (existing) {
        await existing.show().catch(() => {});
        await existing.setFocus();
      } else {
        new WebviewWindow("filter", {
          url: "index.html?view=filter",
          title: "Fletcher — Filter",
          width: 640,
          height: 720,
        });
      }
      setEditor(null);
    } catch (e) {
      showNotice(String(e));
    }
  };

  const ordered = useMemo(() => {
    if (!state) return [];
    const rows = state.filters.map((f, i) => ({ f, i }));
    if (ordering === "file") return rows; // as parsed — never reordered on disk
    if (ordering === "importance") return rows.sort((a, b) => Math.abs(b.f.gainDb) - Math.abs(a.f.gainDb));
    return rows.sort((a, b) => a.f.fcHz - b.f.fcHz);
  }, [state, ordering]);

  const orderedRef = useRef(ordered);
  orderedRef.current = ordered;

  /** Click selection: plain = only this; Ctrl = toggle; Shift = range in strip order. */
  const handleSelect = (e: { ctrlKey: boolean; shiftKey: boolean }, i: number) => {
    if (e.ctrlKey) {
      setMultiSel((prev) => {
        const n = new Set(prev);
        if (n.has(i)) n.delete(i);
        else n.add(i);
        setSelected(n.has(i) ? i : n.size ? [...n][0] : null);
        return n;
      });
      anchorSelRef.current = i;
    } else if (e.shiftKey && anchorSelRef.current != null) {
      const ord = orderedRef.current;
      const di = ord.findIndex((o) => o.i === i);
      const da = ord.findIndex((o) => o.i === anchorSelRef.current);
      if (di >= 0 && da >= 0) {
        const [lo, hi] = di < da ? [di, da] : [da, di];
        setMultiSel(new Set(ord.slice(lo, hi + 1).map((o) => o.i)));
        setSelected(i);
      }
    } else {
      selectOnly(i);
    }
  };

  const sel = multiSel.size === 1 && state ? state.filters[[...multiSel][0]] : null;


  // ---- y scale: explicit and interaction-inert (the Pro-Q resolution) ----
  // auto re-fits ONLY at non-interactive moments; a chosen scale never moves.
  const SCALES = [
    { label: "±6", v: 6 },
    { label: "±12", v: 12 },
    { label: "±20", v: 20 },
  ];
  const [yScale, setYScale] = useState<number | "auto" | "custom">(() => {
    try {
      const s = localStorage.getItem("fletcher.yscale");
      if (s === null || s === "auto") return "auto";
      if (s === "custom" || s === "33") return "custom"; // 33 = the old ±30
      if (s === "18") return 20;
      return SCALES.some((o) => o.v === Number(s)) ? Number(s) : "auto";
    } catch {
      return "auto";
    }
  });
  const pickScale = (v: number | "auto" | "custom") => {
    setYScale(v);
    try {
      localStorage.setItem("fletcher.yscale", String(v));
    } catch {
      /* per-viewer nicety only */
    }
  };

  // Custom scale: top and bottom set independently (two sliders + two boxes).
  // No fixed limits: each slider's track is a 40 dB window around a center, and
  // releasing the handle in the outer 20% of the track re-centers it on the
  // value, so you can grab it again and keep going ("infinite" travel).
  const CUSTOM_TRACK_DB = 40;
  const CUSTOM_LIMIT_DB = 200; // sanity only
  const [custom, setCustom] = useState<{ top: number; bot: number }>(() => {
    try {
      const c = JSON.parse(localStorage.getItem("fletcher.yscale.custom") ?? "");
      if (Number.isFinite(c.top) && Number.isFinite(c.bot)) return { top: c.top, bot: c.bot };
    } catch {
      /* fall through to the default */
    }
    return { top: 30, bot: -30 };
  });
  const [customOpen, setCustomOpen] = useState(false);
  const customRef = useRef<HTMLSpanElement>(null);
  const [customCenter, setCustomCenter] = useState(() => ({ top: custom.top, bot: custom.bot }));
  const customTrack = (edge: "top" | "bot") => [
    customCenter[edge] - CUSTOM_TRACK_DB / 2,
    customCenter[edge] + CUSTOM_TRACK_DB / 2,
  ];
  /** Re-center a slider's track when its value sits in the outer 20% (or off it). */
  const recenterCustom = (edge: "top" | "bot", v: number) => {
    const [lo, hi] = customTrack(edge);
    const frac = (v - lo) / (hi - lo);
    if (!(frac > 0.2 && frac < 0.8)) setCustomCenter((c) => ({ ...c, [edge]: v }));
  };
  const setCustomEdge = (edge: "top" | "bot", v: number) => {
    // Top stays at least 1 dB above bottom.
    const lo = edge === "top" ? custom.bot + 1 : -CUSTOM_LIMIT_DB;
    const hi = edge === "top" ? CUSTOM_LIMIT_DB : custom.top - 1;
    const next = { ...custom, [edge]: Math.round(Math.max(lo, Math.min(hi, v)) * 2) / 2 };
    setCustom(next);
    try {
      localStorage.setItem("fletcher.yscale.custom", JSON.stringify(next));
    } catch {
      /* per-viewer nicety only */
    }
  };
  useEffect(() => {
    if (!customOpen) return;
    const down = (e: PointerEvent) => {
      if (!customRef.current?.contains(e.target as Node)) setCustomOpen(false);
    };
    const key = (e: KeyboardEvent) => e.key === "Escape" && setCustomOpen(false);
    document.addEventListener("pointerdown", down);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("pointerdown", down);
      document.removeEventListener("keydown", key);
    };
  }, [customOpen]);

  const autoFit = useMemo(() => {
    if (!state) return 12;
    // Fit from 20 Hz up, as before the graph started at 10 Hz: a high-pass's
    // roll-off below 20 Hz would otherwise zoom everything out (it rides the
    // edge instead). Filter gains still count wherever they sit.
    const peaks = [
      ...state.sumDb.filter((_, i) => state.freqs[i] >= 20).map((db) => Math.abs(db - state.preampDb)),
      ...state.filters.filter((f) => f.enabled).map((f) => Math.abs(f.gainDb)),
    ];
    // Ghosts that are shown count too, from 20 Hz up like the curve.
    peaks.push(ghostPeak(overlay, ghosts));
    const maxAbs = peaks.length ? Math.max(...peaks) : 0;
    return SCALES.find((s) => s.v >= maxAbs + 1.5)?.v ?? 33;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state, overlay, ghosts]);

  // Freeze the mapping during a drag even in auto mode: the fit is only
  // allowed to change while nothing is being held.
  const frozenRange = useRef({ top: 12, bot: -12 });
  if (!dragging.current)
    frozenRange.current =
      yScale === "auto"
        ? { top: autoFit, bot: -autoFit }
        : yScale === "custom"
          ? custom
          : { top: yScale, bot: -yScale };
  const { top: yTop, bot: yBot } = frozenRange.current;

  // The plot rectangle inside the measured SVG: yBot..yTop spans it exactly, so
  // the grid fills the frame edge to edge and labels live in the gutters.
  const px0 = PLOT_PAD.l;
  const px1 = Math.max(px0 + 120, gsize.w - PLOT_PAD.r);
  const py0 = PLOT_PAD.t;
  const py1 = Math.max(py0 + 80, gsize.h - PLOT_PAD.b);
  const lf0 = Math.log10(FMIN);
  const lf1 = Math.log10(FMAX);
  const xOf = (f: number) => px0 + ((Math.log10(f) - lf0) / (lf1 - lf0)) * (px1 - px0);
  const fOf = (x: number) => Math.pow(10, lf0 + ((x - px0) / (px1 - px0)) * (lf1 - lf0));
  const dbOf = (y: number) => yTop - ((y - py0) / (py1 - py0)) * (yTop - yBot);
  const yOf = (db: number) => py0 + ((yTop - db) / (yTop - yBot)) * (py1 - py0);
  // Curves beyond the scale ride the plot's edge instead of vanishing: a chain
  // far below the floor (a REW import stacking LP + HP) stays one continuous,
  // visibly off-scale line. Handles still use the exact yOf.
  const plotFloorDb = yBot;
  const plotCeilDb = yTop;
  const yOfPinned = (db: number) => yOf(Math.max(plotFloorDb, Math.min(plotCeilDb, db)));

  // Grid and labels on multiples of a step, strictly inside the frame; 0 dB is
  // drawn separately. Wider spans get coarser steps so lines stay readable.
  const span = yTop - yBot;
  const stepsBetween = (step: number) => {
    const out: number[] = [];
    for (let db = Math.floor(yBot / step + 1) * step; db < yTop; db += step) out.push(db);
    return out;
  };
  // Label every `labelStep` dB (3, 6, 12, 24, …: at most ~14 labels, however
  // wide a custom scale gets); grid lines on the labels, every other one major.
  let labelStep = 3;
  while (span / labelStep > 14) labelStep *= 2;
  const gridSteps = useMemo(() => {
    const minor: number[] = [];
    const major: number[] = [];
    for (const db of stepsBetween(labelStep))
      if (db !== 0) (db % (2 * labelStep) === 0 ? major : minor).push(db);
    return { minor, major };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [yTop, yBot]);
  const labelSteps = useMemo(
    () => stepsBetween(labelStep),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [yTop, yBot],
  );

  // The flag sits above everything drawn: the curve's highest point and the
  // highest handle, whichever is taller. It never covers the plot.
  const flagY = useMemo(() => {
    if (!state) return 6;
    const ys = [
      ...state.sumDb.map((db) => yOf(db - state.preampDb)),
      ...state.filters.map((f) => yOf(f.gainDb)),
    ];
    const top = ys.length ? Math.min(...ys) : (py0 + py1) / 2;
    return Math.max(py0 + 4, top - 34);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state, yTop, yBot, gsize]);

  // ---- per-ear drawing (Q-28) ----
  const splitOn = !!raw?.split;
  const splitView = splitOn && earView === "split";
  // Joining only means something once the ears differ (the backend decides: `Chains::ears_differ`).
  const earsDiffer = splitOn && !!raw?.ears?.differ;
  const EAR_NAME: Record<Ear, string> = { left: "LEFT", right: "RIGHT" };
  /** An ear's summed curve as drawn (preamp removed, like the main curve). */
  const earCurve = (e: Ear): number[] | null => {
    if (!raw?.split) return null;
    const sum = e === "right" ? (raw.sumDbRight ?? raw.sumDb) : raw.sumDb;
    return sum.map((db) => db - raw.preampDb);
  };
  /** The other ear over this one: solid in Both, faint as the ghost. */
  const otherEarPath = (shown: Ear, clipId: string) => {
    if (!splitOn) return null;
    const both = earView === "both" && !splitView;
    if (!both && !ghost) return null;
    const o = otherEar(shown);
    const c = earCurve(o);
    return c ? (
      <path
        d={pathFrom(raw!.freqs, c, xOf, yOfPinned)}
        className={`ear-curve ear-${o} ${both ? "" : "faint"}`}
        clipPath={`url(#${clipId})`}
      />
    ) : null;
  };
  // The listening tone's state (ADR-0025; its handlers sit below, by the keys).
  const probeRef = useRef<ProbeStore | null>(null);
  if (!probeRef.current) probeRef.current = createProbeStore();
  const probeStore = probeRef.current;
  const [listenPrefs, setListenPrefs] = useState<ListenPrefs>(loadListen);
  const listenRef = useRef(listenPrefs);
  listenRef.current = listenPrefs;
  // L+R's strip tags: the other ear's chain, and the partner rule (the same
  // type, frequency and Q as fletcher_core::mirror uses).
  const linkedOther =
    earLink && raw?.split && (earView === "both" || splitView) ? earSnap(raw, otherEar(ear)) : null;
  const partnerOf = (o: { kind: string; fcHz: number; q: number }, f: { kind: string; fcHz: number; q: number }) =>
    o.kind === f.kind && Math.abs(o.fcHz - f.fcHz) <= 1e-6 * Math.max(o.fcHz, f.fcHz, 1) && Math.abs(o.q - f.q) < 1e-6;
  // ---- the EQ view panel (eqview.tsx): popover and window share it ----
  const evState: EqViewState = {
    ordering,
    earView,
    perEar: !!settings?.perEar,
    canJoin: earsDiffer && !!presets.active,
    otherEar: ghost,
    ghosts,
    // The output owns its headphone: read it from the device list (loaded at
    // start), not from the overlay, which is only fetched while a ghost is on.
    // From the overlay, an all-off panel said "none" and kept Measurement
    // disabled: a deadlock.
    headphone: defaultDevice?.headphone
      ? [defaultDevice.headphone.name, defaultDevice.headphone.source === "you" ? null : defaultDevice.headphone.source]
          .filter(Boolean)
          .join(" · ")
      : null,
    measurementError: overlay?.measurementError ?? overlayError,
    targetError: overlay?.targetError ?? null,
    hasBounds: !!overlay?.boundsUpper.some((v) => v != null),
    deviceName: defaultDevice?.name ?? null,
    listen: listenPrefs,
  };
  /** The playing output's settings. Fresh, so it's the output playing now;
   *  the main window comes forward when this was asked from a pop-out. */
  const openOutputSettings = () => {
    invoke<Device[]>("devices_list")
      .then((list) => {
        setDevices(list);
        const cur = list.find((d) => d.isDefault);
        if (cur) setDeviceCfg(cur.id);
        else showNotice("No output is the Windows default right now.");
      })
      .catch((e) => showNotice(String(e)));
    import("@tauri-apps/api/window").then(({ getCurrentWindow }) => getCurrentWindow().setFocus()).catch(() => {});
  };
  const onEvCmd = (c: EqViewCmd) => {
    if (c.type === "ordering") pickOrdering(c.v);
    else if (c.type === "earView") pickEarView(c.v);
    else if (c.type === "otherEar") setGhost(c.on);
    else if (c.type === "ghosts") setGhosts(c.prefs);
    else if (c.type === "join" && presets.active) joinPreset(presets.active, c.keep);
    else if (c.type === "listen") setListenPrefs(c.prefs);
    else if (c.type === "openDevice") {
      setEqMenu(false);
      openOutputSettings();
    }
  };
  useSatelliteHost(EV_CHANNEL, evState, onEvCmd);
  const popOutEqView = () => {
    setEqMenu(false);
    openSatellite("eqview", "Fletcher — EQ view", 420, 560).catch((e) => showNotice(String(e)));
  };
  /** The ghosts behind the curve (ADR-0021): bounds, target, measurement, and
   *  measurement + the EQ as drawn here (live, so it follows a drag). */
  const ghostLayers = (clipId: string) =>
    overlay && state ? (
      <GhostLayers
        overlay={overlay}
        prefs={ghosts}
        ear={ear}
        split={!!settings?.perEar}
        drawn={state.sumDb.map((db) => db - state.preampDb)}
        xOf={xOf}
        yOf={yOfPinned}
        plot={{ x0: px0, x1: px1, y0: py0, y1: py1 }}
        id={`${clipId}-ghosts`}
      />
    ) : null;
  /** What each ghost is, and where it came from. */
  const ghostLegend = () => {
    if (!overlay || !anyGhost(ghosts)) return null;
    const hp = overlay.headphone;
    const rows: [string, string][] = [];
    if (ghosts.measurement && hp) rows.push(["ghost-meas", headphoneLine(hp)]);
    if (ghosts.predicted && hp) rows.push(["ghost-pred", `${hp.name} with your EQ`]);
    if (ghosts.target && ghosts.targetName) rows.push(["ghost-target", ghosts.targetName]);
    if (ghosts.bounds && overlay.boundsUpper.some((v) => v != null)) rows.push(["ghost-bounds", "preference bounds"]);
    return rows.length ? (
      <div className="ghost-legend">
        {rows.map(([cls, text]) => (
          <span key={cls}>
            <svg width="18" height="8">
              <line x1="0" x2="18" y1="4" y2="4" className={cls} />
            </svg>
            {text}
          </span>
        ))}
      </div>
    ) : null;
  };
  /** The grid, frame and axis labels every EQ graph shares. */
  const graphGrid = (clipId: string) => (
    <>
      <defs>
        <clipPath id={clipId}>
          <rect x={px0} y={py0} width={px1 - px0} height={py1 - py0} />
        </clipPath>
      </defs>
      <rect x={px0} y={py0} width={px1 - px0} height={py1 - py0} className="plot-bg" />
      {gridSteps.minor.map((db) => (
        <line key={`n${db}`} x1={px0} x2={px1} y1={yOf(db)} y2={yOf(db)} className="grid-minor" />
      ))}
      {gridSteps.major.map((db) => (
        <line key={`j${db}`} x1={px0} x2={px1} y1={yOf(db)} y2={yOf(db)} className="grid-major" />
      ))}
      {FREQ_GRID.map((f) => (
        <line
          key={f}
          x1={xOf(f)}
          x2={xOf(f)}
          y1={py0}
          y2={py1}
          className={FREQ_LABELS.includes(f) ? "grid-vert" : "grid-vert-minor"}
        />
      ))}
      <line x1={px0} x2={px1} y1={yOf(0)} y2={yOf(0)} className="grid-zero" />
      <rect x={px0} y={py0} width={px1 - px0} height={py1 - py0} className="plot-frame" />
    </>
  );
  const graphAxis = () => (
    <g className="axis">
      {/* Gutter labels: Hz centered under their lines, dB right-aligned to the frame. */}
      {FREQ_LABELS.map((f) => (
        <text key={f} x={xOf(f)} y={py1 + 16} textAnchor="middle">
          {fmtHz(f)}
        </text>
      ))}
      {labelSteps.map((db) => (
        <text key={db} x={px0 - 7} y={yOf(db) + 3.5} textAnchor="end">
          {db === 0 ? "0 dB" : fmtGain(db)}
        </text>
      ))}
    </g>
  );
  /** Split view: the ear you're not editing, drawn but not editable. A click
   *  makes it the ear you edit. */
  const idleEarGraph = (e: Ear) => {
    if (!raw) return null;
    const c = earCurve(e);
    const filters = projectEar(raw, e).filters;
    return (
      <div className={`graph-half idle ear-${e}`} onClick={() => switchEar(e)} title={`Edit the ${e} ear`}>
        <span className={`ear-tag ear-${e}`}>{EAR_NAME[e]}</span>
        <svg viewBox={`0 0 ${gsize.w} ${gsize.h}`} className="graph">
          {graphGrid(`eq-plot-${e}`)}
          {otherEarPath(e, `eq-plot-${e}`)}
          {c && ghosts.eq && (
            <path
              d={pathFrom(raw.freqs, c, xOf, yOfPinned)}
              className={`sum-curve ear-${e}`}
              clipPath={`url(#eq-plot-${e})`}
            />
          )}
          {filters.map((f, i) => (
            <circle
              key={i}
              cx={xOf(f.fcHz)}
              cy={yOf(f.gainDb)}
              r={5}
              className={`handle static ${f.gainDb >= 0 ? "boost" : "cut"} ${
                f.sourceFile === OWN_FILE ? "editable" : "locked"
              } ${f.enabled ? "" : "bypassed"}`}
            />
          ))}
          {graphAxis()}
        </svg>
      </div>
    );
  };

  const filterTip = (f: EqFilter) => {
    const info = TYPE_INFO[f.kind] ?? { name: f.kind, desc: "" };
    const editable = f.sourceFile === OWN_FILE;
    return (
      <div>
        <div className="t-title">{`${f.kind} — ${info.name}`}</div>
        <p>{info.desc}</p>
        <p className="t-vals mono">
          {`Fc ${fmtHz(f.fcHz)} Hz · ${fmtGain(f.gainDb)} dB · Q ${fmtQ(f.q)}${f.enabled ? "" : " · bypassed"}`}
        </p>
        {editable ? (
          <p className="t-keys">
            drag handle — move Fc &amp; gain · scroll — Q · green dot — bypass ·
            select the cell for type dropdown &amp; delete
          </p>
        ) : (
          <p className="t-keys">
            {`Read-only: this filter belongs to another tool (${toolOfFile(f.sourceFile)}). Fletcher never edits files it doesn't own — duplicate From live
            (or copy the external entry in the preset menu) to make an editable version.`}
          </p>
        )}
      </div>
    );
  };

  /** Client → SVG user coordinates via the SVG's own transform — exact under
   *  any letterboxing/scaling (a rect-ratio mapping drifts toward the edges). */
  const svgPoint = (e: React.PointerEvent) => {
    const ctm = svgRef.current?.getScreenCTM();
    if (!ctm) return { x: 0, y: 0 };
    const p = new DOMPoint(e.clientX, e.clientY).matrixTransform(ctm.inverse());
    return { x: p.x, y: p.y };
  };

  const grabOffset = useRef({ dx: 0, dy: 0 });
  const dragGrab = useRef<number | null>(null);
  const dragOrig = useRef<Map<number, { fc: number; gain: number }>>(new Map());

  const mutateMany = (patches: Map<number, Partial<EqFilter>>, immediate = false) => {
    const cur = stateRef.current;
    if (!cur) return;
    const filters = cur.filters.map((f, j) => (patches.has(j) ? { ...f, ...patches.get(j)! } : f));
    setState({ ...cur, filters });
    pushChain(filters, immediate);
  };

  const startDrag = (i: number) => (e: React.PointerEvent) => {
    const f = state?.filters[i];
    if (f?.sourceFile !== OWN_FILE || e.ctrlKey || e.shiftKey) {
      handleSelect(e, i); // selection gesture, not a drag
      return;
    }
    let selNow: ReadonlySet<number> = multiSelRef.current;
    if (!selNow.has(i)) {
      selectOnly(i);
      selNow = new Set([i]);
    }
    const cur = stateRef.current!;
    dragOrig.current = new Map(
      [...selNow]
        .filter((j) => cur.filters[j]?.sourceFile === OWN_FILE)
        .map((j) => [j, { fc: cur.filters[j].fcHz, gain: cur.filters[j].gainDb }]),
    );
    dragging.current = true;
    dragGrab.current = i;
    const p = svgPoint(e);
    grabOffset.current = { dx: xOf(f.fcHz) - p.x, dy: yOf(f.gainDb) - p.y };
    (e.target as Element).setPointerCapture(e.pointerId);
  };

  const onDragMove = (i: number) => (e: React.PointerEvent) => {
    if (!dragging.current || dragGrab.current !== i) return;
    const o = dragOrig.current.get(i);
    if (!o) return;
    const p = svgPoint(e);
    const x = Math.max(px0, Math.min(px1, p.x + grabOffset.current.dx));
    const f = fOf(x);
    const db = dbOf(p.y + grabOffset.current.dy);
    const clamped = Math.max(yBot, Math.min(yTop, db));
    // The grabbed filter follows the cursor; the rest of the selection moves
    // with it — same dB delta, same log-frequency ratio.
    const dGain = clamped - o.gain;
    const rFc = f / o.fc;
    const patches = new Map<number, Partial<EqFilter>>();
    dragOrig.current.forEach((oj, j) => {
      const nf = Math.max(10, Math.min(24000, oj.fc * rFc));
      patches.set(j, {
        fcHz: +nf.toFixed(nf < 100 ? 1 : 0),
        gainDb: +Math.max(-30, Math.min(30, oj.gain + dGain)).toFixed(1),
      });
    });
    mutateMany(patches);
  };

  const endDrag = (_i: number) => () => {
    if (!dragging.current) return;
    dragging.current = false;
    const n = dragOrig.current.size;
    const cur = stateRef.current;
    if (cur) pushChain(cur.filters, true);
    window.setTimeout(() => commitGesture(n > 1 ? `move x${n}` : "move"), 0);
  };

  const onWheelQ = (i: number) => (e: React.WheelEvent) => {
    const cur = stateRef.current;
    const f = cur?.filters[i];
    if (!cur || !f || f.sourceFile !== OWN_FILE) return;
    const factor = e.deltaY < 0 ? 1.12 : 1 / 1.12;
    const targets = multiSelRef.current.has(i) ? [...multiSelRef.current] : [i];
    const patches = new Map<number, Partial<EqFilter>>();
    targets.forEach((j) => {
      const fj = cur.filters[j];
      if (fj?.sourceFile === OWN_FILE) {
        patches.set(j, { q: +Math.max(0.05, Math.min(50, fj.q * factor)).toFixed(2) });
      }
    });
    mutateMany(patches, true);
    settleWheelGesture(); // the burst becomes one history node
  };

  /** A selected cell's x deletes the whole (editable) selection; else just one. */
  const deleteSelected = (i: number) => {
    const cur = stateRef.current;
    if (!cur) return;
    const targets = multiSelRef.current.has(i) ? multiSelRef.current : new Set([i]);
    const filters = cur.filters.filter((f, j) => !(targets.has(j) && f.sourceFile === OWN_FILE));
    const n = cur.filters.length - filters.length;
    if (n === 0) return;
    setState({ ...cur, filters });
    selectOnly(null);
    pushChain(filters, true);
    window.setTimeout(() => commitGesture(n > 1 ? `delete x${n}` : "delete"), 0);
  };

  /** The EQ page's editing keys (ADR-0024), from this window or the filter
   *  editor pop-out (`fallback`: the filter it shows). ←→ Fc, ↑↓ gain, Alt+↑↓
   *  Q, on the whole selection like a drag; Tab / Shift+Tab walk your filters
   *  by frequency; Delete removes the selection. False = not ours, let it be. */
  const eqKey = (k: EqKey, fallback: number | null = null): boolean => {
    const cur = stateRef.current;
    if (!cur) return false;
    const own = (j: number) => cur.filters[j]?.sourceFile === OWN_FILE;
    if (k.key === "Tab") {
      const order = cur.filters
        .map((f, j) => ({ fc: f.fcHz, j }))
        .filter(({ j }) => own(j))
        .sort((a, b) => a.fc - b.fc)
        .map(({ j }) => j);
      if (!order.length) return false;
      const at = order.indexOf(anchorSelRef.current ?? -1);
      const next = at < 0 ? (k.shift ? order.length - 1 : 0) : (at + (k.shift ? -1 : 1) + order.length) % order.length;
      selectOnly(order[next]);
      return true;
    }
    let sel = [...multiSelRef.current].filter(own);
    if (!sel.length && fallback != null && own(fallback)) sel = [fallback];
    if (!sel.length) return false;
    if (k.key === "Delete" || k.key === "Backspace") {
      if (editBlocked()) return true;
      deleteSelected(sel[0]);
      setFeIndex(null);
      return true;
    }
    const dir = k.key === "ArrowUp" || k.key === "ArrowRight" ? 1 : k.key === "ArrowDown" || k.key === "ArrowLeft" ? -1 : 0;
    if (!dir) return false;
    if (editBlocked()) return true;
    const size = k.shift ? 1 : k.ctrl ? 2 : 0;
    const what = k.key === "ArrowLeft" || k.key === "ArrowRight" ? "Fc" : k.alt ? "Q" : "gain";
    // A step that rounds back to where it was still moves by the last digit.
    const step = (v: number, next: number, digits: number) => {
      const r = +next.toFixed(digits);
      return r !== v ? r : +(v + dir * 10 ** -digits).toFixed(digits);
    };
    const patches = new Map<number, Partial<EqFilter>>();
    for (const j of sel) {
      const f = cur.filters[j];
      if (what === "Fc") {
        const nf = Math.max(10, Math.min(24000, f.fcHz * 2 ** (dir * NUDGE.oct[size])));
        patches.set(j, { fcHz: Math.max(10, Math.min(24000, step(f.fcHz, nf, nf < 100 ? 1 : 0))) });
      } else if (what === "Q") {
        const nq = f.q * NUDGE.q[size] ** dir;
        patches.set(j, { q: Math.max(0.05, Math.min(50, step(f.q, nq, 2))) });
      } else if (GAIN_KINDS.has(f.kind)) {
        patches.set(j, { gainDb: Math.max(-30, Math.min(30, step(f.gainDb, f.gainDb + dir * NUDGE.gain[size], 1))) });
      }
    }
    if (!patches.size) return true;
    mutateMany(patches, !k.repeat);
    settleGesture(`nudge ${what}`);
    return true;
  };

  // ---- the listening tone (ADR-0025, probe.tsx): hold C over the graph ----
  /** Tell the engine the whole wish (it's idempotent). */
  const sendProbe = () => {
    const v = probeStore.get();
    const p = listenRef.current;
    invoke("eq_probe", {
      wish: {
        held: (v.held && v.hover != null) || v.locked != null,
        hz: v.held && v.hover != null ? v.hover : (v.locked ?? v.hover ?? v.pos?.hz ?? 1000),
        sweep: v.sweeping && v.sweep ? [v.sweep.lo, v.sweep.hi] : null,
        noise: p.sound === "noise",
        loudness: p.loudness,
        levelDb: p.level,
        rate: p.rate,
      },
    }).catch((e) => {
      probeStore.set({ held: false, sweeping: false, locked: null });
      showNotice(String(e));
    });
  };
  /** Let go of C (a lock keeps sounding), or with `all` stop everything. */
  const probeStop = (all: boolean) => {
    const v = probeStore.get();
    if (!v.held && !(all && (v.sweeping || v.locked != null))) return;
    probeStore.set(all ? { held: false, sweeping: false, locked: null } : { held: false });
    sendProbe();
  };
  const probeFns = useRef({ stop: probeStop, notice: showNotice });
  probeFns.current = { stop: probeStop, notice: showNotice };
  /** The EQ page's listening keys. True = handled. */
  const probeKey = (e: KeyboardEvent, k: string): boolean => {
    if (e.ctrlKey || e.metaKey) return false;
    const v = probeStore.get();
    if (k === "c" && !e.altKey && v.hover != null) {
      if (!e.repeat && !v.held) {
        // C while locked plays here once more and lets the lock go.
        probeStore.set({ held: true, locked: null });
        sendProbe();
      }
      return true;
    }
    if ((k === "i" || k === "o") && !e.altKey && v.hover != null) {
      // Clip Studio's semantics: one mark alone runs to the band's edge.
      const f = v.hover;
      const s = v.sweep;
      const sweep = k === "i" ? { lo: f, hi: s && s.hi > f ? s.hi : 20000 } : { lo: s && s.lo < f ? s.lo : 20, hi: f };
      probeStore.set({ sweep });
      if (v.sweeping) sendProbe();
      return true;
    }
    if (e.key === " " && v.held && v.hover != null) {
      // Space while holding C: lock the tone on, hands free to edit.
      if (!e.repeat) probeStore.set({ locked: v.hover });
      return true;
    }
    if (e.key === " " && v.sweep && !e.altKey) {
      if (!e.repeat) {
        // A sweep replaces a lock.
        probeStore.set({ sweeping: !v.sweeping, locked: null });
        sendProbe();
      }
      return true;
    }
    if (e.key === "Escape" || (k === "x" && e.altKey && v.sweep)) {
      // Esc removes the tone's cursor and the sweep (C again brings it back).
      const was = v.held || v.sweeping || v.locked != null;
      probeStore.set({ held: false, sweep: null, sweeping: false, locked: null });
      if (was) sendProbe();
      return k === "x"; // Esc goes on to clear the selection too, as ever
    }
    return false;
  };
  /** The curve as drawn at `hz` (log-interpolated): the dot rides it. */
  const curveAt = (hz: number) => {
    if (!state || !state.freqs.length) return 0;
    const fr = state.freqs;
    const j = fr.findIndex((f) => f >= hz);
    if (j === 0) return state.sumDb[0] - state.preampDb;
    if (j < 0) return state.sumDb[fr.length - 1] - state.preampDb;
    const t = Math.log(hz / fr[j - 1]) / Math.log(fr[j] / fr[j - 1]);
    return state.sumDb[j - 1] + t * (state.sumDb[j] - state.sumDb[j - 1]) - state.preampDb;
  };
  const probeMove = (e: React.PointerEvent) => {
    const p = svgPoint(e);
    const inside = p.x >= px0 && p.x <= px1 && p.y >= py0 && p.y <= py1;
    probeStore.set({ hover: inside ? Math.max(20, Math.min(FMAX, fOf(p.x))) : null });
    if (probeStore.get().held) {
      if (inside) sendProbe();
      else probeStop(false);
    }
  };
  const probeLeave = () => {
    probeStore.set({ hover: null });
    probeStop(false);
  };
  /** Click with C held: a narrow peak right where you're listening. */
  const probeClick = (e: React.PointerEvent) => {
    const v = probeStore.get();
    if (!v.held || v.hover == null || e.button !== 0) return;
    if ((e.target as Element).classList?.contains("handle")) return;
    e.preventDefault();
    addFilter(v.hover);
  };
  useEffect(() => {
    const blur = () => probeFns.current.stop(false);
    const hidden = () => document.hidden && probeFns.current.stop(true);
    window.addEventListener("blur", blur);
    document.addEventListener("visibilitychange", hidden);
    const unPos = listen<ProbeView["pos"]>("probe-pos", (e) => probeStore.set({ pos: e.payload }));
    const unErr = listen<string>("probe-error", (e) => {
      probeStore.set({ held: false, sweeping: false, locked: null });
      probeFns.current.notice(e.payload);
    });
    return () => {
      window.removeEventListener("blur", blur);
      document.removeEventListener("visibilitychange", hidden);
      unPos.then((u) => u());
      unErr.then((u) => u());
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // Leaving the EQ page stops it; changed settings apply while it sounds.
  useEffect(() => {
    if (view !== "eq") probeFns.current.stop(true);
  }, [view]);
  useEffect(() => {
    saveListen(listenPrefs);
    const v = probeStore.get();
    if (v.held || v.sweeping) sendProbe();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [listenPrefs]);

  return (
    <div className="frame">
      <header>
        <span className="wordmark">FLETCHER</span>
        <nav>
          <span className={`tab ${view === "eq" ? "active" : ""}`} onClick={() => setView("eq")}>EQ</span>
          <span className={`tab ${view === "lab" ? "active" : ""}`} onClick={() => setView("lab")}>LISTENING LAB</span>
          <span
            className={`tab ${view === "clips" ? "active" : ""}`}
            onClick={() => {
              setView("clips");
              loadLibrary();
              loadTools();
              loadStudioMode();
            }}
          >
            CLIP STUDIO
          </span>
          <span
            className={`tab ${view === "prints" ? "active" : ""}`}
            title="The Fingerprint Lab — first resident: the mic-free hearing profile"
            onClick={() => {
              setView("prints");
              loadProfiles();
            }}
          >
            FINGERPRINTS
          </span>
          <span
            className={`tab ${view === "settings" ? "active" : ""}`}
            onClick={() => {
              setView("settings");
              loadSettings();
              loadAutostart();
              loadTools();
            }}
            title={update?.available ? `Fletcher ${update.available.version} is available` : undefined}
          >
            SETTINGS
            {update?.available && <span className="tab-dot" />}
          </span>
        </nav>
        <span className="spacer" />
        <span className="preset-wrap">
          <span
            className="device-chip"
            onClick={openDeviceMenu}
            {...tipProps(
              <div>
                <div className="t-title">Output device</div>
                <p>
                  The Windows default playback device — where all audio (and the EQ) goes.
                  Click to switch. Equalizer APO must be installed on a device for EQ to
                  apply there (APO's Configurator handles that).
                </p>
              </div>,
            )}
          >
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4">
              <path d="M3 6v4h3l4 3V3L6 6H3z" />
              <path d="M12 6c1 1 1 3 0 4" />
            </svg>
            {state?.deviceName ?? "no device"}
            <svg width="10" height="10" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6">
              <path d="M4 6l4 4 4-4" />
            </svg>
          </span>
          {deviceMenu && (
            <div className="preset-menu device-menu">
              {devices.map((d) => (
                <div
                  key={d.id}
                  className={`preset-row ${d.isDefault ? "current" : ""}`}
                  onClick={() => chooseDevice(d.id)}
                >
                  <span>{d.name}</span>
                  {d.apo === "missing" && (
                    <span className="dim-sm warn-text" title="Equalizer APO isn't installed on this device — EQ won't apply here">
                      no APO
                    </span>
                  )}
                  {d.apo === "disabled" && (
                    <span className="dim-sm warn-text" title="Windows' “Disable all enhancements” is on for this device — EQ won't apply here">
                      enhancements off
                    </span>
                  )}
                  {d.hotkey && d.hotkeyOn && <span className="dim-sm mono">{fmtCombo(d.hotkey)}</span>}
                  <span
                    className="row-act dev-cfg-btn"
                    title="Settings for this device"
                    onClick={(e) => {
                      e.stopPropagation();
                      setDeviceMenu(false);
                      setDeviceCfg(d.id);
                    }}
                  >
                    ⚙
                  </span>
                </div>
              ))}
              {devices.length === 0 && <div className="preset-row">no devices found</div>}
            </div>
          )}
        </span>
      </header>

      {cfgDevice && (
        <SettingsModal
          heading="DEVICE SETTINGS"
          title={
            <>
              <b>{cfgDevice.name}</b>
              {cfgDevice.isDefault && <span className="dim-sm">current</span>}
              {cfgDevice.apo !== "active" && cfgDevice.apo !== "unknown" && (
                <span className="dim-sm warn-text">
                  {cfgDevice.apo === "disabled" ? "enhancements off" : "no APO"}
                </span>
              )}
            </>
          }
          onClose={() => setDeviceCfg(null)}
        >
              <div className="dev-sect">
                <span className="room-key">Preset</span>
                <span className="dim-sm">Loads whenever this device becomes the default, however it was switched.</span>
                <div className="dev-presets">
                  {[null, ...presets.presets].map((p) => (
                    <div
                      key={p ?? ""}
                      className={`preset-row ${cfgDevice.preset === p ? "current" : ""}`}
                      onClick={() =>
                        invoke<Device[]>("device_set_preset", { id: cfgDevice.id, preset: p })
                          .then(setDevices)
                          .catch((err) => showNotice(String(err)))
                      }
                    >
                      {p ?? <span className="dim-sm">keep whatever is playing</span>}
                    </div>
                  ))}
                </div>
              </div>
              <div className="dev-sect">
                <span className="room-key">Headphone</span>
                <HeadphonePicker<Device>
                  deviceId={cfgDevice.id}
                  binding={cfgDevice.headphone}
                  onDevices={(list) => {
                    setDevices(list);
                    loadHpRows();
                  }}
                />
              </div>
              <div className="dev-sect">
                <span className="room-key">Hotkey</span>
                <span className="dim-sm">Switches to this device from any app.</span>
                <div className="room-row">
                  {cfgHotkey ? (
                    // The same field as Settings › Hotkeys; its ⚙ holds reset and remove.
                    <HotkeyField
                      info={cfgHotkey}
                      showLabel={false}
                      onChange={(list) => {
                        setHotkeyList(list);
                        invoke<Device[]>("devices_list").then(setDevices).catch(() => {});
                      }}
                      extra={
                        <span
                          className="fe-btn mono"
                          onClick={() =>
                            invoke<Device[]>("device_hotkey_remove", { id: cfgDevice.id })
                              .then((list) => {
                                setDevices(list);
                                invoke<HotkeyInfo[]>("hotkeys").then(setHotkeyList).catch(() => {});
                              })
                              .catch((err) => showNotice(String(err)))
                          }
                        >
                          remove
                        </span>
                      }
                    />
                  ) : (
                    <DeviceHotkeyAssign
                      id={cfgDevice.id}
                      onDone={(list) => {
                        setDevices(list);
                        invoke<HotkeyInfo[]>("hotkeys").then(setHotkeyList).catch(() => {});
                      }}
                    />
                  )}
                </div>
              </div>
              <div className="dev-sect">
                <span className="room-key">Equalizer APO</span>
                <span className={`dim-sm ${cfgDevice.apo === "active" || cfgDevice.apo === "unknown" ? "" : "warn-text"}`}>
                  {cfgDevice.apo === "active"
                    ? "Installed on this device: the EQ applies here."
                    : cfgDevice.apo === "disabled"
                      ? "Windows' “Disable all enhancements” is on for this device: the EQ can't apply here."
                      : cfgDevice.apo === "missing"
                        ? "Not installed on this device: the EQ can't apply here."
                        : "Couldn't read whether APO is on this device."}
                </span>
                <div className="room-row">
                  <button onClick={openApoSelector} disabled={apoSelectorOpen}>
                    {apoSelectorOpen ? "waiting for APO's device selector…" : "open APO's device selector"}
                  </button>
                </div>
              </div>
        </SettingsModal>
      )}

      {targetEdit && (
        <SettingsModal
          heading={targetEdit.initial ? "TARGET" : "NEW TARGET"}
          title={<b>{targetEdit.initial?.name ?? "A target of your own"}</b>}
          onClose={() => setTargetEdit(null)}
          onPopOut={popOutTargetEditor}
        >
          <TargetEditor
            initial={targetEdit.initial}
            draftOut={teDraftRef}
            library={targetLib}
            onSaved={setTargetLib}
            onClose={() => setTargetEdit(null)}
          />
        </SettingsModal>
      )}

      {hpEdit && (
        <SettingsModal heading="HEADPHONE" title={<b>{hpEdit.deviceName}</b>} onClose={() => setHpEdit(null)}>
          <div className="dev-sect">
            <HeadphonePicker<Device>
              deviceId={hpEdit.deviceId}
              binding={hpRows.find((r) => r.deviceId === hpEdit.deviceId)?.headphone ?? null}
              onDevices={(list) => {
                setDevices(list);
                loadHpRows();
              }}
            />
          </div>
        </SettingsModal>
      )}

      {presetCfg && presets.presets.includes(presetCfg) && (
        <SettingsModal
          heading="PRESET SETTINGS"
          title={
            <>
              <b>{presetCfg}</b>
              {presets.active === presetCfg && <span className="dim-sm">current</span>}
            </>
          }
          onClose={() => {
            cfgFresh.current = false;
            setDelArm(false);
            setPresetCfg(null);
          }}
        >
          <PresetNameField
            key={presetCfg}
            name={presetCfg}
            fresh={cfgFresh.current}
            onRename={(to) =>
              renamePreset(presetCfg, to).then(() => {
                cfgFresh.current = false;
                setPresetCfg(to);
              })
            }
          />
          <div className="dev-sect">
            <span className="room-key">Hotkey</span>
            <span className="dim-sm">Loads this preset from any app.</span>
            <div className="room-row">
              {presetHotkey(presetCfg) ? (
                <HotkeyField
                  info={presetHotkey(presetCfg)!}
                  showLabel={false}
                  onChange={setHotkeyList}
                  extra={
                    <span
                      className="fe-btn mono"
                      onClick={() =>
                        invoke<HotkeyInfo[]>("preset_hotkey_remove", { name: presetCfg })
                          .then(setHotkeyList)
                          .catch((err) => showNotice(String(err)))
                      }
                    >
                      remove
                    </span>
                  }
                />
              ) : (
                <PresetHotkeyAssign name={presetCfg} onDone={setHotkeyList} />
              )}
            </div>
          </div>
          <div className="room-row">
            <button onClick={() => duplicatePreset(presetCfg)}>Duplicate</button>
            {delArm ? (
              <>
                <button
                  className="warn-text"
                  onClick={() => {
                    setDelArm(false);
                    const gone = presetCfg;
                    setPresetCfg(null);
                    deletePreset(gone);
                  }}
                >
                  Delete for good
                </button>
                <span className="dim-sm">It can't be undone.</span>
              </>
            ) : (
              <button onClick={() => setDelArm(true)}>Delete…</button>
            )}
          </div>
        </SettingsModal>
      )}

      {notice && (
        <div className="notice" onClick={() => setNotice(null)}>
          {notice}
          <span className="dim-sm"> · dismiss</span>
        </div>
      )}

      {abx &&
        createPortal(
          <div className="trial-room">
            <div className="trial-top mono">
              <span className="ink">{abx.protocol === "pref" ? "PREFERENCE" : "ABX"}</span>
              <span>{`${abx.aName} vs ${abx.bName ?? "Flat"}`}</span>
              {abx.clipName && (
                <span>{`· clip ${abx.clipIndex ?? "?"}/${abx.clipCount ?? "?"} — ${abx.clipName}`}</span>
              )}
              <span className="spacer" />
              <span>
                {abx.adaptive
                  ? `trial ${abx.answered + 1} · adaptive — stops when settled (cap ${abx.planned})`
                  : `trial ${Math.min(abx.answered + 1, abx.planned)} of ${abx.planned}`}
              </span>
              <span className="trial-leave" onClick={abxCancel}>esc · leave</span>
            </div>
            {abx.suspended && (
              <div className="trial-center">
                <div className="trial-q"><b>The audio device was lost.</b></div>
                <p className="result-note">
                  Your {abx.answered} answered trial{abx.answered === 1 ? "" : "s"} are safe. Resume
                  when the device is back, keep what exists, or discard the session.
                </p>
                <div className="trial-vote">
                  <button
                    className="vote-btn"
                    onClick={() =>
                      invoke<AbxState>("trial_resume")
                        .then(setAbx)
                        .catch((e) => showNotice(String(e)))
                    }
                  >
                    Resume
                  </button>
                  <button
                    onClick={() =>
                      invoke<AbxResult>("trial_finish_early")
                        .then((r) => {
                          setAbx(null);
                          setAbxResult(r);
                          loadSessions();
                        })
                        .catch((e) => showNotice(String(e)))
                    }
                  >
                    Finish early — record what exists
                  </button>
                  <button onClick={abxCancel}>Discard</button>
                </div>
              </div>
            )}
            {!abx.suspended && abx.protocol === "pref" && (
              <div className="trial-center">
                <div className="trial-q">Listen freely. Then answer: <b>which do you prefer?</b></div>
                <div className="trial-targets">
                  {(["1", "2"] as const).map((t) => (
                    <div
                      key={t}
                      className={`target ${abx.audition === t ? "playing" : ""}`}
                      onClick={() => abxAudition(t)}
                    >
                      <span className="target-letter">{t}</span>
                      <span className="mono target-sub">{abx.audition === t ? "● playing" : " "}</span>
                    </div>
                  ))}
                </div>
                <span className="mono dim-sm">
                  press 1 · 2 to switch — the slots reshuffle every trial · there is no right answer
                </span>
                <div className="trial-vote">
                  <button className="vote-btn" onClick={() => abxVote(true)}>
                    I prefer 1 <span className="mono dim-sm">←</span>
                  </button>
                  <button className="vote-btn" onClick={() => abxVote(false)}>
                    I prefer 2 <span className="mono dim-sm">→</span>
                  </button>
                </div>
                <div className="trial-dots">
                  {Array.from({ length: abx.planned }, (_, i) => (
                    <span key={i} className={`t-dot ${i < abx.answered ? "done" : i === abx.answered ? "now" : ""}`} />
                  ))}
                </div>
              </div>
            )}
            {!abx.suspended && abx.protocol !== "pref" && (
            <div className="trial-center">
              <div className="trial-q">Listen freely. Then answer: <b>which one is X?</b></div>
              <div className="trial-targets">
                {(["a", "b", "x"] as const).map((t) => (
                  <div
                    key={t}
                    className={`target ${t === "x" ? "mystery" : ""} ${abx.audition === t ? "playing" : ""}`}
                    onClick={() => abxAudition(t)}
                  >
                    <span className="target-letter">{t.toUpperCase()}</span>
                    <span className="mono target-sub">
                      {abx.audition === t ? "● playing" : t === "x" ? "the mystery" : " "}
                    </span>
                  </div>
                ))}
              </div>
              <span className="mono dim-sm">
                {`press A · B · X to switch — ${abx.material === "clips" ? "sample-accurate, in-engine" : "seamless, level-matched"}${abHotkey ? ` · ${fmtCombo(abHotkey)} cycles` : ""}`}
              </span>
              <div className="trial-vote">
                <button className="vote-btn" onClick={() => abxVote(true)}>X is A <span className="mono dim-sm">←</span></button>
                <button className="vote-btn" onClick={() => abxVote(false)}>X is B <span className="mono dim-sm">→</span></button>
              </div>
              <div className="trial-dots">
                {Array.from({ length: abx.adaptive ? abx.answered + 1 : abx.planned }, (_, i) => (
                  <span key={i} className={`t-dot ${i < abx.answered ? "done" : i === abx.answered ? "now" : ""}`} />
                ))}
              </div>
            </div>
            )}
            <div className="trial-foot mono">
              {abx.levelMatched === false ? (
                <span className="warn-text">▲ levels NOT matched — this result measures loudness too</span>
              ) : (
                <span
                  className="ok-text"
                  title={abx.material === "clips" ? "Measured on these clips, then corrected." : LEVEL_ESTIMATE_NOTE}
                >
                  {abx.material === "clips" ? "● levels matched (measured)" : "● levels matched (estimate)"}
                </span>
              )}
              <span>every trial recorded — replay with labels afterwards</span>
              <span className="spacer" />
              {abx.runningCorrect != null ? (
                <span>
                  {abx.protocol === "pref"
                    ? `running tally ${abx.runningCorrect}/${abx.answered} for A`
                    : `running score ${abx.runningCorrect}/${abx.answered}`}
                </span>
              ) : (
                <span className="reveal-link" onClick={abxReveal}>
                  {abx.protocol === "pref"
                    ? "show running tally — viewing it can bias your remaining votes"
                    : "show running score — viewing interim results can bias your remaining trials"}
                </span>
              )}
            </div>
          </div>,
          document.body,
        )}

      {abxResult &&
        createPortal(
          <div className="trial-room">
            <div className="trial-center result-center">
              <span className="mono dim-sm">SESSION COMPLETE</span>
              <div className={`result-verdict ${verdictOf(abxResult).good ? "good" : "meh"}`}>
                {abxResult.protocol === "pref"
                  ? verdictOf(abxResult).good
                    ? `You preferred ${(abxResult.preferredA ?? 0) * 2 >= abxResult.trials ? abxResult.aName : (abxResult.bName ?? "B")}.`
                    : "No reliable preference."
                  : verdictOf(abxResult).good
                    ? "You heard it."
                    : "You couldn't reliably tell."}
              </div>
              <div className="mono result-stats">
                {abxResult.protocol === "pref"
                  ? `${abxResult.preferredA ?? 0}/${abxResult.trials} for A · p ${fmtP(abxResult.pValueTwoSided ?? 1)} (two-sided)`
                  : `${abxResult.correct ?? 0}/${abxResult.trials} correct · p ${fmtP(abxResult.pValue ?? 1)}${abxResult.sequential ? " · sequential" : ""}`}
              </div>
              <p className="result-note">
                {abxResult.protocol === "pref"
                  ? verdictOf(abxResult).good
                    ? "A split this lopsided happens by coin-flip less than 5% of the time — the preference is real."
                    : "The votes are within coin-flip range: on this material the two are interchangeable to your taste. That's information too."
                  : verdictOf(abxResult).good
                    ? "Guessing alone would score this well less than 5% of the time — the difference is real to your ears."
                    : "This result is within the range of guessing. That's not failure — it's information most listeners never get."}
              </p>
              <div className="trial-vote">
                <button onClick={() => { setAbxResult(null); setExpanded(abxResult.id); setView("lab"); }}>
                  Replay labeled
                </button>
                <button onClick={() => { const r = abxResult; setAbxResult(null); rerunAbx(r); }}>
                  {`Run again · ${abxResult.trials}`}
                </button>
                <button className="primary" onClick={() => { setAbxResult(null); setView("lab"); }}>Done</button>
              </div>
            </div>
          </div>,
          document.body,
        )}

      {hp &&
        createPortal(
          <div className="trial-room">
            <div className="trial-top mono">
              <span className="ink">HEARING PROFILE</span>
              <span>{hp.headphone}</span>
              <span className="spacer" />
              {hp.phase === "trial" && !hp.paused && <span>{`answer ${(hp.answered ?? 0) + 1}`}</span>}
              <span
                className="trial-leave"
                onClick={() => (hp.paused ? hpResume() : hpPause())}
              >
                {hp.paused ? "esc · resume" : "esc · pause"}
              </span>
            </div>
            {hp.paused ? (
              <div className="trial-center">
                <div className="trial-q"><b>Paused.</b></div>
                <p className="result-note">
                  The device is released; your {hp.answered ?? 0} answer
                  {(hp.answered ?? 0) === 1 ? " is" : "s are"} safe on disk.
                </p>
                <div className="trial-vote">
                  <button className="vote-btn" onClick={hpResume}>Resume</button>
                  <button onClick={hpLater}>Finish later</button>
                  <button onClick={hpDiscard}>Discard session</button>
                </div>
              </div>
            ) : hp.phase === "levelSet" ? (
              <div className="trial-center">
                <div className="trial-q">
                  Set your listening level: <b>raise until comfortable</b>, then accept.
                </div>
                <p className="result-note">
                  The whole session lives at this one level — don't touch the volume afterwards.
                  Comfortable-but-not-loud is right: the low bands need headroom above it.
                </p>
                <input
                  className="hp-level"
                  type="range"
                  min={-80}
                  max={-18}
                  step={0.5}
                  value={hp.levelDbfs ?? -65}
                  onChange={(e) => hpSetLevel(+e.target.value)}
                />
                <span className="mono dim-sm">
                  {`${(hp.levelDbfs ?? -70).toFixed(1)} dBFS RMS`}
                  {hp.levelWarn &&
                    " · ▲ loud anchor — low bands may hit their ceiling; go lower here and raise your hardware volume instead"}
                </span>
                <div className="trial-vote">
                  <button className="vote-btn" onClick={hpAccept}>Accept — begin</button>
                </div>
              </div>
            ) : (
              <div className="trial-center">
                <div className="trial-q">
                  Which sounded <b>louder</b>?{" "}
                  <span className="dim-sm">(louder — not brighter, not fuller)</span>
                </div>
                <div className="trial-targets">
                  {[1, 2].map((n) => (
                    <div key={n} className={`target ${hpLit === n ? "playing" : ""}`}>
                      <span className="target-letter">{n}</span>
                      <span className="mono target-sub">{hpLit === n ? "● playing" : " "}</span>
                    </div>
                  ))}
                </div>
                <div className="trial-vote">
                  <button className="vote-btn" onClick={() => hpAnswer(false)}>
                    1 was louder <span className="mono dim-sm">←</span>
                  </button>
                  <button className="vote-btn" onClick={() => hpAnswer(true)}>
                    2 was louder <span className="mono dim-sm">→</span>
                  </button>
                </div>
                <span className="mono dim-sm">R · hear the pair again</span>
                <div className="hp-progress">
                  {(hp.bands ?? []).map((b) => (
                    <div
                      key={b.centerHz}
                      className="hp-bar-wrap"
                      title={`${b.centerHz >= 1000 ? `${b.centerHz / 1000}k` : b.centerHz} Hz — ${b.state}`}
                    >
                      <div className="hp-bar">
                        <div
                          className={`hp-fill ${b.state === "open" ? "" : b.state === "converged" ? "done" : "odd"}`}
                          style={{ height: `${Math.min(100, (b.banked / 12) * 100)}%` }}
                        />
                      </div>
                      <span className="mono hp-bar-label">
                        {b.centerHz >= 1000 ? `${b.centerHz / 1000}k` : b.centerHz}
                      </span>
                    </div>
                  ))}
                  <span className="mono dim-sm hp-progress-note">
                    progress per band — the curve stays hidden until the end
                  </span>
                </div>
              </div>
            )}
            <div className="trial-foot mono">
              <span>don't touch the volume — the whole session lives at one level</span>
              <span>·</span>
              <span>a break every few minutes is part of the design</span>
              <span className="spacer" />
            </div>
          </div>,
          document.body,
        )}

      {hpResult &&
        createPortal(
          <div className="trial-room">
            <div className="trial-center result-center hp-result">
              <span className="mono dim-sm">SESSION COMPLETE</span>
              <div className="result-verdict good">Your equal-loudness profile.</div>
              <div className="hp-result-curve">
                <ProfileCurve bands={hpResult.bands} title="" />
              </div>
              <p className="result-note">
                A description of your hearing at one loudness — not an EQ target. The full
                caveats live with the saved profile in the Fingerprints tab.
              </p>
              <div className="trial-vote">
                <button
                  className="primary"
                  onClick={() => {
                    const id = hpResult.id;
                    setHpResult(null);
                    setView("prints");
                    setHpSel(id);
                    loadProfiles();
                  }}
                >
                  Done
                </button>
              </div>
            </div>
          </div>,
          document.body,
        )}

      {editor && feIndex != null && state?.filters[feIndex]?.sourceFile === OWN_FILE && (
        <FilterEditor
          mode="popover"
          filter={state.filters[feIndex]}
          freqs={state.freqs}
          totalDb={state.sumDb.map((db) => db - state.preampDb)}
          ghosts={feGhosts}
          showEq={ghosts.eq}
          pos={editor}
          onPatch={(patch, immediate) => mutateFilter(feIndex, patch, immediate)}
          onGesture={(label) => window.setTimeout(() => commitGesture(label), 0)}
          onDuplicate={() => duplicateFilter(feIndex)}
          onDelete={() => {
            deleteSelected(feIndex);
            setEditor(null);
            setFeIndex(null);
          }}
          onPopOut={popOutEditor}
          onSlide={(active) => (dragging.current = active)}
          onClose={closeEditor}
        />
      )}

      {typeMenu &&
        state &&
        createPortal(
          <>
            <div className="type-backdrop" onClick={() => setTypeMenu(null)} />
            <div
              className="type-menu"
              style={{
                left: Math.min(typeMenu.x, window.innerWidth - 250),
                top: Math.min(typeMenu.y, window.innerHeight - 380),
              }}
            >
              {KINDS.map((k) => {
                const info = TYPE_INFO[k];
                const cur = state.filters[typeMenu.i];
                const boost = (cur?.gainDb ?? 0) >= 0;
                return (
                  <div
                    key={k}
                    className={`type-row ${cur?.kind === k ? "current" : ""}`}
                    onClick={() => {
                      mutateFilter(typeMenu.i, { kind: k }, true);
                      setTypeMenu(null);
                      window.setTimeout(() => commitGesture(`type → ${k}`), 0);
                    }}
                    {...tipProps(
                      <div>
                        <div className="t-title">{`${k} — ${info.name}`}</div>
                        <p>{info.desc}</p>
                      </div>,
                    )}
                  >
                    <span className="mono type-code">{k}</span>
                    <span className="type-desc">{info.name}</span>
                    <span className="spacer" />
                    <TypeGlyph kind={k} boost={boost} dark={cur?.kind === k} />
                  </div>
                );
              })}
            </div>
          </>,
          document.body,
        )}

      {tip &&
        createPortal(
          <div
            className="tooltip"
            style={{
              left: Math.min(tip.x + 14, window.innerWidth - 356),
              top: Math.min(tip.y + 18, window.innerHeight - 190),
            }}
          >
            {tip.content}
          </div>,
          document.body,
        )}

      {error && (
        <section className="alert">
          <h2>Equalizer APO problem</h2>
          <p>{error}</p>
          <p className="dim">
            Install it from sourceforge.net/projects/equalizerapo, enable it for your
            output device, then <button onClick={refresh}>retry</button>.
          </p>
        </section>
      )}

      {view === "lab" && (
        <div className="lab">
          <div className="lab-setup">
            <span className="mono lab-label">NEW TEST</span>
            {(["a", "b"] as const).map((side) => {
              const c = side === "a" ? labA : labB;
              const q = ctQ.trim().toLowerCase();
              const liveLabel = presets.active
                ? `${presets.active} · the live chain`
                : "Current chain";
              const ctRows: { key: string; label: string; sub?: string; run: () => void }[] = [];
              if (!q || "flat reference".includes(q)) {
                ctRows.push({
                  key: "flat",
                  label: "Flat reference",
                  sub: "no filters",
                  run: () => pickContenderDone(side, { kind: "flat" }),
                });
              }
              if (!q || liveLabel.toLowerCase().includes(q)) {
                ctRows.push({
                  key: "live",
                  label: liveLabel,
                  sub: "exactly as it sounds right now",
                  run: () => pickContenderDone(side, { kind: "active" }),
                });
              }
              presets.presets
                .filter((p) => !q || p.toLowerCase().includes(q))
                .sort((x, y) => {
                  const sx = x.toLowerCase().startsWith(q) ? 0 : 1;
                  const sy = y.toLowerCase().startsWith(q) ? 0 : 1;
                  return sx - sy || x.localeCompare(y);
                })
                .forEach((p) =>
                  ctRows.push({
                    key: `p:${p}`,
                    label: p,
                    sub: "preset — Enter opens its history",
                    run: () => openPresetContender(side, p),
                  }),
                );
              const cur = Math.min(ctSel, Math.max(0, ctRows.length - 1));
              return (
                <div key={side} className="lab-cfield">
                  <span className="mono lab-ckey">{side.toUpperCase()}</span>
                  <div
                    className="contender"
                    onClick={() => {
                      setCtQ("");
                      setCtSel(0);
                      setLabPick(labPick === side ? null : side);
                    }}
                  >
                    <span className="contender-name">{contenderName(c)}</span>
                    <span className="spacer" />
                    <span className="dim-sm">▾</span>
                  </div>
                  {labPick === side && !pickTree && (
                    <>
                      <div
                        className="hist-backdrop"
                        onClick={() => {
                          setLabPick(null);
                          setCtQ("");
                        }}
                      />
                      <div className="palette">
                        <input
                          className="pal-input mono"
                          autoFocus
                          placeholder={`search presets for ${side.toUpperCase()}…`}
                          value={ctQ}
                          onChange={(e) => {
                            setCtQ(e.target.value);
                            setCtSel(0);
                          }}
                          onKeyDown={(e) => {
                            if (e.key === "ArrowDown") {
                              e.preventDefault();
                              setCtSel((s) => Math.min(s + 1, ctRows.length - 1));
                            } else if (e.key === "ArrowUp") {
                              e.preventDefault();
                              setCtSel((s) => Math.max(s - 1, 0));
                            } else if (e.key === "Enter") {
                              e.preventDefault();
                              ctRows[cur]?.run();
                            } else if (e.key === "Escape") {
                              setLabPick(null);
                              setCtQ("");
                            }
                          }}
                        />
                        <div className="pal-list">
                          {ctRows.length === 0 && (
                            <p className="dim-sm finder-pad">nothing matches</p>
                          )}
                          {ctRows.map((r, i) => (
                            <div
                              key={r.key}
                              className={`preset-row ${i === cur ? "kbd" : ""}`}
                              onMouseEnter={() => setCtSel(i)}
                              onClick={r.run}
                            >
                              <span>{r.label}</span>
                              <span className="spacer" />
                              {r.sub && <span className="dim-sm">{r.sub}</span>}
                            </div>
                          ))}
                        </div>
                        <div className="pal-foot mono dim-sm">
                          ↑↓ navigate · Enter select · Esc close · picking a preset opens its
                          history to choose any node
                        </div>
                      </div>
                    </>
                  )}
                </div>
              );
            })}
            {pickTree && labPick && (
              <>
                <div className="hist-backdrop" onClick={() => setPickTree(null)} />
                <div className="hist-panel">
                  <div className="hist-head">
                    <span className="mono hist-title">{`PICK ${labPick.toUpperCase()} — HISTORY · ${pickTree.preset}`}</span>
                    <span className="dim-sm">click a node to use its exact sound · Alt+click inspects it first</span>
                    <span className="spacer" />
                    <button
                      onClick={() =>
                        pickContenderDone(labPick, { kind: "preset", name: pickTree.preset })
                      }
                    >
                      Use as saved
                    </button>
                    <span className="row-act" onClick={() => setPickTree(null)}>
                      ×
                    </span>
                  </div>
                  <HistoryTree
                    data={pickTree.data}
                    onJump={() => {}}
                    onDelete={() => {}}
                    onEdit={() => {}}
                    onPreview={() => {}}
                    onAbx={() => {}}
                    onPromote={() => {}}
                    notify={showNotice}
                    onPickNode={(id) => {
                      const n = pickTree.data.nodes.find((x) => x.id === id);
                      if (!n) return;
                      pickContenderDone(labPick, {
                        kind: "picked",
                        name: `#${n.id} · ${n.label} (${pickTree.preset})`,
                        chain: n.snap,
                      });
                    }}
                  />
                </div>
              </>
            )}
            <div className="lab-cfield">
              <span className="mono lab-ckey">QUESTION</span>
              <div
                className={`q-card ${labProto === "abx" ? "on" : ""}`}
                onClick={() => setLabProto("abx")}
              >
                <b>Can I hear it?</b>
                <span className="mono dim-sm">ABX · has a right answer</span>
              </div>
              <div
                className={`q-card ${labProto === "pref" ? "on" : ""}`}
                onClick={() => {
                  setLabProto("pref");
                  setLabAdaptive(false);
                }}
              >
                <b>Which do I prefer?</b>
                <span className="mono dim-sm">blind vote · taste</span>
              </div>
            </div>
            <div className="lab-cfield">
              <span className="mono lab-ckey">MATERIAL</span>
              <div
                className={`q-card ${labMaterial == null ? "on" : ""}`}
                onClick={() => setLabMaterial(null)}
              >
                Live system audio
                <span className="mono dim-sm">whatever's playing</span>
              </div>
              {batteries.map((b) => (
                <div
                  key={b.id}
                  className={`q-card ${labMaterial === b.id ? "on" : ""}`}
                  onClick={() => setLabMaterial(b.id)}
                >
                  {b.name}
                  <span className="mono dim-sm">{`${b.items.length} item${b.items.length === 1 ? "" : "s"} · in-engine`}</span>
                  <span className="spacer" />
                  <span
                    className="row-act"
                    title="load into the finder to edit"
                    onClick={(e) => {
                      e.stopPropagation();
                      editBattery(b);
                    }}
                  >
                    ✎
                  </span>
                  <span
                    className="row-act"
                    title="delete this battery (clips stay)"
                    onClick={(e) => {
                      e.stopPropagation();
                      deleteBattery(b.id);
                    }}
                  >
                    ×
                  </span>
                </div>
              ))}
              {batteries.length === 0 && (
                <span className="dim-sm">no batteries yet — build one from clips in the finder</span>
              )}
            </div>
            <div className="lab-cfield">
              <span className="mono lab-ckey">TRIALS</span>
              <div className="trials-ctl">
                {[8, 16, 24].map((n) => (
                  <span
                    key={n}
                    className={`scale-opt ${!labAdaptive && trials === n ? "on" : ""}`}
                    onClick={() => {
                      setLabAdaptive(false);
                      setTrials(n);
                    }}
                  >
                    {n}
                  </span>
                ))}
                <input
                  className="trials-input mono"
                  type="number"
                  min={4}
                  max={100}
                  value={trials}
                  disabled={labAdaptive}
                  onChange={(e) => setTrials(Math.max(4, Math.min(100, +e.target.value || 16)))}
                />
                <span
                  className={`scale-opt ${labAdaptive ? "on" : ""}`}
                  title={
                    labProto === "pref"
                      ? "preference runs a fixed count — sequential stopping would inflate the preference score"
                      : "adaptive: the test ends the moment the answer is statistically settled — usually ~10–20 trials, capped at 40. The stop rule is declared up front and recorded."
                  }
                  onClick={() => {
                    if (labProto === "pref") return;
                    setLabAdaptive((v) => !v);
                  }}
                  style={labProto === "pref" ? { opacity: 0.4, cursor: "default" } : undefined}
                >
                  adaptive
                </span>
              </div>
            </div>
            <p className="dim-sm lab-note">
              {labProto === "abx"
                ? "You'll hear A, B, and a mystery X — switch freely, then answer which one X is. The score stays hidden until the end unless you ask."
                : "Each trial presents the two, blind, as 1 and 2 (freshly shuffled every trial) — pick the one you prefer. There is no right answer; the tally stays hidden until the end."}
            </p>
            <span className="spacer" />
            <span
              className="mono dim-sm ok-text"
              title={
                labMaterial == null
                  ? `${LEVEL_ESTIMATE_NOTE} If one side can't reach your reference level without clipping, both play a little below it.`
                  : "Measured: each clip's loudness is measured through both contenders and corrected, so they match on the actual audio. If one side can't come up without clipping, the other comes down instead."
              }
            >
              {labMaterial == null ? "● level-matched (estimate)" : "● level-matched (measured)"}
            </span>
            <button className="primary lab-begin" onClick={() => beginTrial()}>
              Begin — enters focus mode
            </button>
          </div>

          <div className="lab-finder">
            <span className="mono lab-label finder-pad">FINDER — build the battery</span>
            <div className="finder-search-wrap">
              <input
                className="finder-search mono"
                placeholder={'search clips — tag:lows genre:electronic note:"sub"'}
                value={finderQ}
                onChange={(e) => setFinderQ(e.target.value)}
              />
              <div className="finder-meta mono dim-sm">
                <span>{`${finderMatches().length} clip${finderMatches().length === 1 ? "" : "s"} · ${finderSongs().length} song${finderSongs().length === 1 ? "" : "s"}`}</span>
                <span className="spacer" />
                {finderSel.size > 0 && (
                  <span className="reveal-link" onClick={() => setFinderSel(new Set())}>
                    clear selection
                  </span>
                )}
              </div>
            </div>
            <div className="finder-list">
              {finderMatches().length === 0 && finderSongs().length === 0 && (
                <p className="dim-sm finder-pad">
                  {library?.clips.length || library?.tracks.length
                    ? "nothing matches that query"
                    : "no material yet — import tracks and cut clips in Clip Studio first"}
                </p>
              )}
              {finderMatches().length > 0 && (
                <span className="mono lab-label c-sect">CLIPS</span>
              )}
              {finderMatches().map((c) => {
                const t = library?.tracks.find((x) => x.id === c.trackId);
                const n = testedCount(c.id);
                const sel = finderSel.has(`c:${c.id}`);
                return (
                  <div
                    key={c.id}
                    className={`finder-row ${sel ? "sel" : ""}`}
                    onClick={() => toggleFinderSel(`c:${c.id}`)}
                  >
                    <span className={`f-check ${sel ? "on" : ""}`}>{sel ? "✓" : ""}</span>
                    {c.kind === "moment" ? (
                      <span className="mono f-moment">▸</span>
                    ) : (
                      <span className="clip-dot" style={{ background: clipDotColor(c.tags) }} />
                    )}
                    <span className={`f-name ${sel ? "b" : ""}`}>{c.name}</span>
                    <span className="dim-sm f-track">{`${t?.title ?? "?"} · ${fmtTime(Math.max(0, c.tOut - c.tIn))}`}</span>
                    <span className="spacer" />
                    <span className="mono dim-sm">{n > 0 ? `tested ${n}×` : "new"}</span>
                  </div>
                );
              })}
              {finderSongs().length > 0 && (
                <span className="mono lab-label c-sect">SONGS — the whole track</span>
              )}
              {finderSongs().map((t) => {
                const n = testedTrackCount(t.id);
                const sel = finderSel.has(`t:${t.id}`);
                return (
                  <div
                    key={t.id}
                    className={`finder-row ${sel ? "sel" : ""}`}
                    onClick={() => toggleFinderSel(`t:${t.id}`)}
                  >
                    <span className={`f-check ${sel ? "on" : ""}`}>{sel ? "✓" : ""}</span>
                    <span className="mono f-moment">{t.kind === "signal" ? "∿" : "♪"}</span>
                    <span className={`f-name ${sel ? "b" : ""}`}>{t.title}</span>
                    <span className="dim-sm f-track">
                      {`${t.artist ? `${t.artist} · ` : ""}${t.durationS ? fmtTime(t.durationS) : "full track"}`}
                    </span>
                    <span className="spacer" />
                    <span className="mono dim-sm">{n > 0 ? `tested ${n}×` : "new"}</span>
                  </div>
                );
              })}
            </div>
            <div className="finder-foot">
              <span className="dim-sm">{`${finderSel.size} selected`}</span>
              <span className="spacer" />
              <span style={{ position: "relative" }}>
                <button disabled={finderSel.size === 0} onClick={() => setBatMenu((o) => !o)}>
                  Save battery ▾
                </button>
                {batMenu && (
                  <div className="preset-menu bat-menu">
                    <div className="bat-new">
                      <input
                        className="trials-input mono bat-name"
                        placeholder="battery name"
                        value={batName}
                        onChange={(e) => setBatName(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") saveBattery();
                        }}
                      />
                      <button className="primary" onClick={saveBattery}>
                        Save new
                      </button>
                    </div>
                    {batteries.length > 0 && (
                      <span className="mono lab-label c-sect">OVERWRITE</span>
                    )}
                    {batteries.map((b) => (
                      <div key={b.id} className="c-opt" onClick={() => overwriteBattery(b.id)}>
                        {`${b.name} · ${b.items.length} → ${finderSel.size} items`}
                      </div>
                    ))}
                  </div>
                )}
              </span>
            </div>
          </div>

          <div className="lab-record">
            <div className="record-head">
              <span className="mono lab-label">THE RECORD</span>
              <span className="spacer" />
              <div className="seg seg-sm">
                {(["all", "abx", "pref"] as const).map((f) => (
                  <span
                    key={f}
                    className={`seg-opt ${recordFilter === f ? "on" : ""}`}
                    onClick={() => setRecordFilter(f)}
                  >
                    {f === "all" ? "all" : f.toUpperCase()}
                  </span>
                ))}
              </div>
            </div>
            {sessions.length === 0 && (
              <p className="dim-sm">No sessions yet. Your first blind test writes history here.</p>
            )}
            {(() => {
              // Per-tag ABX success across every clip trial (provenance join:
              // log[].clipId → clip tags). Tags under 8 trials are hidden —
              // small-N percentages mislead (TB-10).
              const acc: Record<string, { hit: number; total: number }> = {};
              for (const s of sessions) {
                if ((s.protocol ?? "abx") !== "abx") continue;
                for (const t of s.log) {
                  if (t.clipId == null) continue;
                  const clip = library?.clips.find((c) => c.id === t.clipId);
                  if (!clip) continue;
                  for (const tag of clip.tags) {
                    const e = (acc[tag] ??= { hit: 0, total: 0 });
                    e.total += 1;
                    if (t.correct) e.hit += 1;
                  }
                }
              }
              const rows = Object.entries(acc)
                .filter(([, v]) => v.total >= 8)
                .sort((a, b) => b[1].total - a[1].total)
                .slice(0, 6);
              return rows.length > 0 ? (
                <div className="agg-strip">
                  <div className="dim-sm">ABX success by tag · every clip trial you've recorded</div>
                  <div className="agg-bars">
                    {rows.map(([tag, v]) => (
                      <span key={tag} className="agg-item mono">
                        <span
                          className="agg-bar"
                          style={{
                            width: Math.max(6, Math.round((v.hit / v.total) * 56)),
                            background: clipDotColor([tag]),
                          }}
                        />
                        {`${tag} ${Math.round((v.hit / v.total) * 100)}% · ${v.total} trials`}
                      </span>
                    ))}
                  </div>
                </div>
              ) : null;
            })()}
            {sessions
              .filter((r) => recordFilter === "all" || (r.protocol ?? "abx") === recordFilter)
              .map((r) => {
              const v = verdictOf(r);
              const pref = r.protocol === "pref";
              return (
                <div key={r.id} className="session">
                  <div className="session-head" onClick={() => setExpanded(expanded === r.id ? null : r.id)}>
                    <span className={`mono ${pref ? "badge-pref" : "badge-abx"}`}>
                      {pref ? "PREF" : "ABX"}
                    </span>
                    <div className="session-main">
                      <div className="session-title">
                        {`${r.aName} vs ${r.bName ?? "Flat"}`}
                        {r.material?.kind === "clips" && (
                          <span className="dim-sm">{` · ${r.material.batteryName ?? "clips"}`}</span>
                        )}
                      </div>
                      <div className={`session-verdict ${v.good ? "good" : "meh"}`}>{v.text}</div>
                      {r.levelMatched === false && (
                        <div className="dim-sm warn-text">levels were NOT matched — loudness was audible</div>
                      )}
                      {r.finishedEarly && (
                        <div className="dim-sm">finished early — partial session, recorded honestly</div>
                      )}
                      {r.statsViewed.length > 0 && (
                        <div className="dim-sm">{`score viewed mid-session at trial ${r.statsViewed.join(", ")}`}</div>
                      )}
                    </div>
                    <span className="mono dim-sm">{fmtWhen(r.startedMs)}</span>
                  </div>
                  {expanded === r.id && (
                    <div className="session-detail">
                      <div className="trial-grid">
                        {r.log.map((t, i) => (
                          <span
                            key={i}
                            className={`trial-chip ${t.correct ? "hit" : "miss"}`}
                            title={
                              pref
                                ? `trial ${i + 1}: preferred ${t.correct ? "A" : "B"}${t.clipName ? ` · ${t.clipName}` : ""}`
                                : `trial ${i + 1}: X was ${t.xWasA ? "A" : "B"}, you said ${t.answeredA ? "A" : "B"}${t.clipName ? ` · ${t.clipName}` : ""}`
                            }
                          >
                            {pref
                              ? `${i + 1}·${t.correct ? "A" : "B"}`
                              : `${i + 1}·X=${t.xWasA ? "A" : "B"} ${t.correct ? "✓" : "✗"}`}
                          </span>
                        ))}
                      </div>
                      <div className="session-actions">
                        <span className="dim-sm">listen again, labels on:</span>
                        <button
                          onClick={() =>
                            r.aChain
                              ? // Paired with B, exactly as the blind trials played them (ADR-0016).
                                previewPaired(recorded(r.aChain, r.aChainRight), recorded(r.bChain ?? [], r.bChainRight))
                              : setSide("a")
                          }
                        >
                          {`A · ${r.aName}`}
                        </button>
                        <button
                          onClick={() =>
                            r.bChain
                              ? previewPaired(
                                  recorded(r.bChain, r.bChainRight),
                                  r.aChain ? recorded(r.aChain, r.aChainRight) : currentChains(),
                                )
                              : setSide("b")
                          }
                        >
                          {`B · ${r.bName ?? "Flat"}`}
                        </button>
                        <span className="spacer" />
                        <button onClick={() => rerunAbx(r)}>{`Run again · ${r.trials} trials`}</button>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {view === "prints" && (
        <div className="prints">
          <div className="hp-rail">
            <span className="mono lab-label">HEARING PROFILE — no mic needed</span>
            <div className="hp-new">
              <span className="dim-sm">
                ~45 min of quick "which was louder?" answers → your equal-loudness curve, with
                honest error bars.
              </span>
              <div className="hp-new-row">
                <input
                  className="hp-name mono"
                  placeholder="which headphone? e.g. HD 650"
                  value={hpName}
                  onChange={(e) => setHpName(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") startProfile();
                  }}
                />
                <button className="primary" onClick={startProfile}>
                  New session
                </button>
              </div>
              <span className="mono dim-sm">exclusive device · pausable anytime · resume later</span>
            </div>
            {[...new Set(profiles.map((p) => p.headphone))].map((hpn) => {
              const group = profiles.filter((p) => p.headphone === hpn);
              const finished = group.filter((p) => p.finished);
              return (
                <div key={hpn} className="hp-group">
                  <span className="mono lab-label">{`${hpn.toUpperCase()} · ${group.length} session${group.length === 1 ? "" : "s"}`}</span>
                  {finished.length > 1 && (
                    <div
                      className={`hp-card master ${hpSel === `m:${hpn}` ? "on" : ""}`}
                      onClick={() => setHpSel(`m:${hpn}`)}
                    >
                      <span className="mono badge-abx">MASTER</span>
                      <div>
                        <div className="hp-card-title">{`Average of ${finished.length} sessions`}</div>
                        <div className="dim-sm">repeats tighten the bars · disagreement widens them</div>
                      </div>
                    </div>
                  )}
                  {group.map((p) => (
                    <div
                      key={p.id}
                      className={`hp-card ${hpSel === p.id ? "on" : ""}`}
                      onClick={() => setHpSel(p.id)}
                    >
                      <div style={{ flex: 1 }}>
                        <div className="hp-card-title">
                          {`${fmtWhen(p.startedMs)}${p.finished ? "" : " · unfinished"}`}
                        </div>
                        <div className={`dim-sm ${p.lowReliability ? "warn-text" : "ok-text"}`}>
                          {p.finished
                            ? `${p.lowReliability ? "low reliability" : "reliable"} — ${p.catch.lapse.missed}/${p.catch.lapse.total} catch misses`
                            : `${p.presentations} answers so far`}
                        </div>
                        {!p.finished && (
                          <span
                            className="reveal-link"
                            onClick={(e) => {
                              e.stopPropagation();
                              hpResumeSaved(p.id);
                            }}
                          >
                            resume →
                          </span>
                        )}
                      </div>
                      <span
                        className="row-act"
                        title="delete this session's record"
                        onClick={(e) => {
                          e.stopPropagation();
                          invoke("profile_delete", { id: p.id })
                            .then(loadProfiles)
                            .catch(() => {});
                        }}
                      >
                        ×
                      </span>
                    </div>
                  ))}
                </div>
              );
            })}
            <span className="spacer" />
            <div className="hp-coming">
              <span className="mono lab-label">COMING TO THIS TAB</span>
              <span>Capture — mic + sweeps, reseating statistics</span>
              <span>Library — fingerprints per headphone</span>
              <span>Bridging — audition headphones you don't own</span>
            </div>
          </div>
          <div className="hp-main">
            {(() => {
              const sel = hpSel?.startsWith("m:")
                ? {
                    title: `MASTER · ${hpSel.slice(2)}`,
                    bands: masterBands(hpSel.slice(2)),
                    rec: null as ProfileRecord | null,
                  }
                : (() => {
                    const p =
                      profiles.find((x) => x.id === hpSel) ??
                      profiles.find((x) => x.finished) ??
                      profiles[0];
                    return p
                      ? { title: `${p.headphone} · ${fmtWhen(p.startedMs)}`, bands: p.bands, rec: p }
                      : null;
                  })();
              if (!sel) {
                return (
                  <p className="dim-sm" style={{ padding: 24 }}>
                    No profiles yet — run your first session from the left.
                  </p>
                );
              }
              return (
                <>
                  <div className="hp-head">
                    <span className="mono lab-label">{sel.title}</span>
                    <span className="dim-sm">
                      equal-loudness offsets vs your 500 Hz anchor —{" "}
                      <b>a description of your hearing at one loudness, not an EQ target</b>
                    </span>
                  </div>
                  <ProfileCurve bands={sel.bands} title="" />
                  <div className="hp-honesty dim-sm">
                    Equal loudness across bands IS natural hearing, not a defect — this contour
                    shape is what normal hearing looks like; flattening it with EQ would sound
                    wrong for everyone. · Measured at one loudness you chose — a different volume
                    gives a different curve (Fletcher–Munson). · This is your ears AND your
                    headphone AND that session, combined — it cannot separate them. · Not a
                    hearing test in the medical sense.
                  </div>
                  {sel.rec && (
                    <div className={`mono dim-sm ${sel.rec.lowReliability ? "warn-text" : "ok-text"}`}>
                      {`${sel.rec.lowReliability ? "▲ low reliability" : "● reliable"} — ${sel.rec.catch.lapse.missed} missed of ${sel.rec.catch.lapse.total} catch trials`}
                      {sel.rec.catch.order.total > 0 &&
                        ` · order: chose the 2nd interval ${Math.round((sel.rec.catch.order.choseSecond / sel.rec.catch.order.total) * 100)}% on identical pairs`}
                    </div>
                  )}
                </>
              );
            })()}
          </div>
        </div>
      )}

      {view === "clips" && (
        <div className="clips">
          <div className="clips-rail">
            <div className="rail-head">
              <span className="mono lab-label rail-pad">LIBRARY</span>
              <span className="spacer" />
              <span
                className="row-act"
                title="open Fletcher's data folder — downloaded media, caches, the clip library"
                onClick={() => invoke("open_data_dir").catch(() => {})}
              >
                📁
              </span>
            </div>
            {tools && !tools.ffmpeg && (
              <div className="tool-banner">
                <p>
                  Clip Studio plays files using <b>ffmpeg</b> — a ~180 MB download into Fletcher's own
                  tools folder, never installed system-wide.
                </p>
                {toolsProg?.which === "ffmpeg" ? (
                  <span className="mono dim-sm">{`downloading… ${toolsProg.pct ?? 0}%`}</span>
                ) : (
                  <button onClick={() => installTool("ffmpeg")}>Install ffmpeg</button>
                )}
              </div>
            )}
            <div className="clips-tracks">
              {library?.tracks.length === 0 && (
                <p className="dim-sm rail-pad">No tracks yet — import one below.</p>
              )}
              {[
                { label: "IMPORTED", rows: (library?.tracks ?? []).filter((t) => t.kind !== "signal") },
                { label: "CREATED", rows: (library?.tracks ?? []).filter((t) => t.kind === "signal") },
              ]
                .filter((g) => g.rows.length > 0)
                .map((g, _gi, groups) => (
                  <div key={g.label}>
                    {groups.length > 1 && <div className="mono lab-label rail-sec">{g.label}</div>}
                    {g.rows.map((t) => {
                const playing = trackSess?.id === t.id && !trackSess?.phase;
                const clipCount = (library?.clips ?? []).filter((c) => c.trackId === t.id).length;
                return (
                  <div key={t.id}>
                    <div
                      className={`clips-track ${playing ? "playing" : ""}`}
                      onClick={() =>
                        playing ? invoke("track_toggle").catch(() => {}) : playTrack(t)
                      }
                      title={playing ? "click = play/pause" : "play in Clip Studio"}
                    >
                      <div className="ct-main">
                        <div className="ct-line">
                          {t.kind === "signal" && <span className="mono sig-glyph">∿</span>}
                          <span className="ct-title">{t.title}</span>
                          {t.artist && <span className="dim-sm">{t.artist}</span>}
                          {playing && (
                            <span className="mono play-ind">{trackPos.paused ? "❚❚" : "▶"}</span>
                          )}
                        </div>
                        <span className="dim-sm">
                          {`${t.kind === "signal" ? `${sigSummary(t)} · ` : ""}${clipCount ? `${clipCount} clip${clipCount === 1 ? "" : "s"}` : "no clips yet"}${
                            t.kind !== "signal" && t.durationS ? ` · ${fmtTime(t.durationS)}` : ""
                          }`}
                        </span>
                      </div>
                      {t.kind === "signal" && (
                        <span
                          className="row-act"
                          title="edit this signal's recipe"
                          onClick={(e) => {
                            e.stopPropagation();
                            openGenEdit(t);
                          }}
                        >
                          ✎
                        </span>
                      )}
                      <span
                        className="row-act"
                        title="remove from library, clips included (the file itself is untouched)"
                        onClick={(e) => {
                          e.stopPropagation();
                          invoke<LibraryState>("track_delete", { id: t.id })
                            .then(setLibrary)
                            .catch((e2) => showNotice(String(e2)));
                        }}
                      >
                        ×
                      </span>
                    </div>
                    {(library?.clips ?? [])
                      .filter((c) => c.trackId === t.id)
                      .map((c) => (
                        <div
                          key={c.id}
                          className={`clips-clip ${c.id === activeClipId ? "active" : ""}`}
                          onClick={() => openClip(c)}
                          onDoubleClick={() => focusClip(c)}
                          title="solo this clip on loop · double-click zooms to it"
                        >
                          <span className="clip-dot" style={{ background: clipDotColor(c.tags) }} />
                          <span className="clip-name">{c.name}</span>
                          <span className="mono dim-sm">{`${fmtTcN(c.tIn, tcDec)}–${fmtTcN(c.tOut, tcDec)}`}</span>
                          <span className="spacer" />
                          {c.tags.length > 0 && (
                            <span className="mono clip-tag">{c.tags[0].toUpperCase()}</span>
                          )}
                          <span
                            className="row-act"
                            title="delete clip"
                            onClick={(e) => {
                              e.stopPropagation();
                              invoke<LibraryState>("clip_delete", { id: c.id })
                                .then(setLibrary)
                                .catch((e2) => showNotice(String(e2)));
                            }}
                          >
                            ×
                          </span>
                        </div>
                      ))}
                  </div>
                );
                    })}
                  </div>
                ))}
            </div>
            <div className="clips-rail-foot">
              <button onClick={importTrack}>+ Import track…</button>
              <button onClick={openUrl} title="paste any link — yt-dlp extracts the audio into the library">
                + From link…
              </button>
              <button onClick={() => setGenOpen(true)} title="build a signal from primitives — it lands in the library like any track">
                ∿ Generate…
              </button>
            </div>
            {genOpen && (
              <>
                <div className="hist-backdrop" onClick={closeGen} />
                <div className="hist-panel gen-panel">
                  <div className="hist-head">
                    <span className="mono hist-title">
                      {genEditId != null ? "EDIT SIGNAL" : "SIGNAL GENERATOR"}
                    </span>
                    <span className="spacer" />
                    <span
                      className={`scale-opt mono ${genText != null ? "on" : ""}`}
                      title="the recipe itself, as JSON — everything the generator can do, checked when you apply it"
                      onClick={() => {
                        setGenErr(null);
                        setGenText(genText != null ? null : JSON.stringify(genSpec, null, 2));
                      }}
                    >
                      {"{ }"}
                    </span>
                    <span className="row-act" onClick={closeGen}>
                      ×
                    </span>
                  </div>
                  {genText != null ? (
                    <div className="gen-body">
                      <textarea
                        className="gen-json mono"
                        value={genText}
                        spellCheck={false}
                        onChange={(e) => setGenText(e.target.value)}
                      />
                      {genErr && <p className="gen-err mono">{genErr}</p>}
                      <p className="dim-sm gen-note">
                        The recipe, raw. kinds: white · pink · sine · sweepLog · sweepLinear · band ·
                        mix (with "layers"). Optional per layer: amHz+amDepth (tremolo), fmHz+fmDevHz
                        (vibrato). Apply validates before anything plays.
                      </p>
                      <div className="gen-actions">
                        <button onClick={() => setGenText(JSON.stringify(genSpec, null, 2))}>Revert</button>
                        <span className="spacer" />
                        <button className="primary" onClick={applyGenText}>
                          Apply recipe
                        </button>
                      </div>
                    </div>
                  ) : (
                  <div className="gen-body">
                    <div className="room-row">
                      <span className="room-key">Type</span>
                      <div className="seg seg-sm">
                        {(
                          [
                            ["pink", "Pink"],
                            ["white", "White"],
                            ["sine", "Sine"],
                            ["sweepLog", "Sweep log"],
                            ["sweepLinear", "Sweep lin"],
                            ["band", "Band"],
                            ["mix", "Mix"],
                          ] as const
                        ).map(([k, label]) => (
                          <span
                            key={k}
                            className={`seg-opt ${genSpec.kind === k ? "on" : ""}`}
                            onClick={() => pickGenKind(k)}
                          >
                            {label}
                          </span>
                        ))}
                      </div>
                    </div>
                    {isMix && (
                      <div className="room-row gen-layers-row">
                        <span className="room-key" title="the layers are summed; the −12 dBFS cap binds the sum, so hot layers can't stack past it">
                          Layers
                        </span>
                        <div className="gen-layers">
                          {(genSpec.layers ?? []).map((l, i) => (
                            <div
                              key={i}
                              className={`gen-layer ${i === selLayer ? "on" : ""}`}
                              onClick={() => setSelLayer(i)}
                            >
                              <span className="mono sig-glyph">∿</span>
                              <span>{`${layerName(l)} · ${l.levelDb} dB`}</span>
                              <span className="spacer" />
                              {(genSpec.layers?.length ?? 0) > 1 && (
                                <span
                                  className="row-act"
                                  title="remove layer"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    removeLayer(i);
                                  }}
                                >
                                  ×
                                </span>
                              )}
                            </div>
                          ))}
                          <button className="gen-add-layer" onClick={addLayer}>
                            + Add layer
                          </button>
                          {(() => {
                            const sum = (genSpec.layers ?? []).reduce(
                              (a, l) => a + 10 ** (Math.min(l.levelDb, -12) / 20),
                              0,
                            );
                            return sum > 0.25 ? (
                              <span className="dim-sm">
                                {`auto-trim ${(20 * Math.log10(0.25 / sum)).toFixed(1)} dB — every layer scaled together so the sum stays under the −12 dBFS cap`}
                              </span>
                            ) : null;
                          })()}
                        </div>
                      </div>
                    )}
                    {isMix && (
                      <div className="room-row">
                        <span className="room-key">{`Layer ${selLayer + 1} type`}</span>
                        <div className="seg seg-sm">
                          {(
                            [
                              ["pink", "Pink"],
                              ["white", "White"],
                              ["sine", "Sine"],
                              ["sweepLog", "Swp log"],
                              ["sweepLinear", "Swp lin"],
                              ["band", "Band"],
                            ] as const
                          ).map(([k, label]) => (
                            <span
                              key={k}
                              className={`seg-opt ${curSpec.kind === k ? "on" : ""}`}
                              onClick={() => updateCur({ kind: k, ...kindDefaults(k, curSpec) })}
                            >
                              {label}
                            </span>
                          ))}
                        </div>
                      </div>
                    )}
                    {curSpec.kind === "sine" && (
                      <div className="room-row">
                        <span className="room-key">Frequency</span>
                        <GenNum value={curSpec.hz} min={10} max={24000} unit="Hz" onCommit={(v) => updateCur({ hz: v })} />
                      </div>
                    )}
                    {(curSpec.kind === "sweepLog" || curSpec.kind === "sweepLinear") && (
                      <>
                        <div className="room-row">
                          <span className="room-key">Range</span>
                          <div className="trials-ctl">
                            <GenNum value={curSpec.fromHz} min={10} max={24000} unit="→" onCommit={(v) => updateCur({ fromHz: v })} />
                            <GenNum value={curSpec.toHz} min={10} max={24000} unit="Hz" onCommit={(v) => updateCur({ toHz: v })} />
                          </div>
                        </div>
                        <div className="room-row">
                          <span
                            className="room-key"
                            title="One pass: the sweep takes the whole duration to cross the range once. Repeat: it crosses the range every N seconds, starting over until the duration runs out."
                          >
                            Pacing
                          </span>
                          <div className="trials-ctl">
                            <div className="seg seg-sm">
                              <span
                                className={`seg-opt ${curSpec.sweepS == null ? "on" : ""}`}
                                onClick={() => updateCur({ sweepS: undefined })}
                              >
                                One pass
                              </span>
                              <span
                                className={`seg-opt ${curSpec.sweepS != null ? "on" : ""}`}
                                onClick={() => updateCur({ sweepS: Math.min(genSpec.seconds, 4) })}
                              >
                                Repeat
                              </span>
                            </div>
                            {curSpec.sweepS != null && (
                              <GenNum
                                value={curSpec.sweepS}
                                min={0.1}
                                max={600}
                                unit="s each"
                                onCommit={(v) => updateCur({ sweepS: v })}
                              />
                            )}
                          </div>
                        </div>
                      </>
                    )}
                    {curSpec.kind === "band" && (
                      <div className="room-row">
                        <span className="room-key">Band</span>
                        <div className="trials-ctl">
                          <GenNum value={curSpec.loHz} min={10} max={24000} unit="→" onCommit={(v) => updateCur({ loHz: v })} />
                          <GenNum value={curSpec.hiHz} min={10} max={24000} unit="Hz" onCommit={(v) => updateCur({ hiHz: v })} />
                        </div>
                      </div>
                    )}
                    <div className="room-row">
                      <span className="room-key">{isMix ? `Layer ${selLayer + 1} level` : "Level"}</span>
                      <div className="seg seg-sm">
                        {[-30, -24, -18, -12].map((db) => (
                          <span
                            key={db}
                            className={`seg-opt ${curSpec.levelDb === db ? "on" : ""}`}
                            onClick={() => updateCur({ levelDb: db })}
                          >
                            {`${db} dB`}
                          </span>
                        ))}
                      </div>
                    </div>
                    <div className="room-row">
                      <span className="room-key" title="amplitude modulation: the level pulses between full and (1 − depth) at the given rate — depth 100% gates to silence each cycle">
                        Tremolo
                      </span>
                      <div className="trials-ctl">
                        <div className="seg seg-sm">
                          <span
                            className={`seg-opt ${curSpec.amHz == null ? "on" : ""}`}
                            onClick={() => updateCur({ amHz: undefined, amDepth: undefined })}
                          >
                            Off
                          </span>
                          <span
                            className={`seg-opt ${curSpec.amHz != null ? "on" : ""}`}
                            onClick={() => updateCur({ amHz: 4, amDepth: curSpec.amDepth ?? 0.8 })}
                          >
                            On
                          </span>
                        </div>
                        {curSpec.amHz != null && (
                          <>
                            <GenNum value={curSpec.amHz} min={0.1} max={100} unit="Hz" onCommit={(v) => updateCur({ amHz: v })} />
                            <GenNum
                              value={Math.round((curSpec.amDepth ?? 0.8) * 100)}
                              min={1}
                              max={100}
                              unit="% depth"
                              onCommit={(v) => updateCur({ amDepth: v / 100 })}
                            />
                          </>
                        )}
                      </div>
                    </div>
                    {(curSpec.kind === "sine" || curSpec.kind === "sweepLog" || curSpec.kind === "sweepLinear") && (
                      <div className="room-row">
                        <span className="room-key" title="frequency modulation: the pitch swings ± the deviation at the given rate">
                          Vibrato
                        </span>
                        <div className="trials-ctl">
                          <div className="seg seg-sm">
                            <span
                              className={`seg-opt ${curSpec.fmHz == null ? "on" : ""}`}
                              onClick={() => updateCur({ fmHz: undefined, fmDevHz: undefined })}
                            >
                              Off
                            </span>
                            <span
                              className={`seg-opt ${curSpec.fmHz != null ? "on" : ""}`}
                              onClick={() => updateCur({ fmHz: 5, fmDevHz: curSpec.fmDevHz ?? 25 })}
                            >
                              On
                            </span>
                          </div>
                          {curSpec.fmHz != null && (
                            <>
                              <GenNum value={curSpec.fmHz} min={0.1} max={100} unit="Hz" onCommit={(v) => updateCur({ fmHz: v })} />
                              <GenNum value={curSpec.fmDevHz} min={1} max={5000} unit="±Hz" onCommit={(v) => updateCur({ fmDevHz: v })} />
                            </>
                          )}
                        </div>
                      </div>
                    )}
                    <div className="room-row">
                      <span className="room-key">Duration</span>
                      <GenNum value={genSpec.seconds} min={1} max={600} unit="s" onCommit={(v) => updateGen({ seconds: v })} />
                    </div>
                    <p className="dim-sm gen-note">
                      The same recipe always renders the exact same audio — that's its provenance.
                      {isMix
                        ? " A hot mix auto-trims all layers together so the sum stays under −12 dBFS — no clipping, ratios kept."
                        : " Peak is hard-capped at −12 dBFS."}{" "}
                      Preview loops through the shared path, so your volume knob stays live; edits
                      retune it as it plays.
                    </p>
                    <div className="gen-actions">
                      <button onClick={() => (genPreview ? genPreviewSet(null) : genPreviewSet(genSpec))}>
                        {genPreview ? "■ Stop preview" : "▶ Preview"}
                      </button>
                      <span className="spacer" />
                      <button className="primary" onClick={addSignal}>
                        {genEditId != null ? "Save changes" : "Add to library"}
                      </button>
                    </div>
                  </div>
                  )}
                </div>
              </>
            )}
            {urlOpen && (
              <>
                <div className="hist-backdrop" onClick={() => urlBusy == null && setUrlOpen(false)} />
                <div className="hist-panel gen-panel">
                  <div className="hist-head">
                    <span className="mono hist-title">IMPORT FROM LINK</span>
                    <span className="spacer" />
                    <span className="row-act" onClick={() => setUrlOpen(false)}>
                      ×
                    </span>
                  </div>
                  <div className="gen-body">
                    {tools?.ytdlp && tools?.ffmpeg ? (
                      <>
                        <input
                          className="url-input mono"
                          placeholder="paste a link — YouTube, SoundCloud, most anywhere"
                          value={urlText}
                          autoFocus
                          onChange={(e) => setUrlText(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") importUrl();
                          }}
                        />
                        <p className="dim-sm gen-note">
                          yt-dlp extracts the audio (m4a) into Fletcher's media folder and the
                          source link stays on the track. One item only — never a whole playlist.
                        </p>
                        <div className="gen-actions">
                          {urlBusy != null && (
                            <span className="mono dim-sm">
                              {urlBusy < 0 ? "extracting audio…" : `downloading… ${Math.round(urlBusy)}%`}
                            </span>
                          )}
                          <span className="spacer" />
                          <button
                            className="primary"
                            disabled={urlBusy != null || !urlText.trim()}
                            onClick={importUrl}
                          >
                            {urlBusy != null ? "working…" : "Add to library"}
                          </button>
                        </div>
                      </>
                    ) : (
                      <>
                        <p className="dim-sm gen-note">
                          {`Link import needs ${!tools?.ytdlp ? "yt-dlp" : ""}${
                            !tools?.ytdlp && !tools?.ffmpeg ? " and " : ""
                          }${!tools?.ffmpeg ? "ffmpeg" : ""} — fetched on demand into Fletcher's tools folder, never touching your system.`}
                        </p>
                        <div className="gen-actions">
                          {!tools?.ytdlp && (
                            <button onClick={() => installTool("yt-dlp")} disabled={toolsProg != null}>
                              {toolsProg?.which === "yt-dlp"
                                ? `yt-dlp… ${toolsProg.pct ?? 0}%`
                                : "Install yt-dlp"}
                            </button>
                          )}
                          {!tools?.ffmpeg && (
                            <button onClick={() => installTool("ffmpeg")} disabled={toolsProg != null}>
                              {toolsProg?.which === "ffmpeg"
                                ? `ffmpeg… ${toolsProg.pct ?? 0}%`
                                : "Install ffmpeg"}
                            </button>
                          )}
                        </div>
                      </>
                    )}
                  </div>
                </div>
              </>
            )}
          </div>
          <div className="clips-main">
            <div className="clips-toolbar">
              {trackSess ? (
                <>
                  <span className="ct-title">{trackSess.title}</span>
                  {trackSess.phase ? (
                    <span className="mono dim-sm">decoding…</span>
                  ) : (
                    <span className="mono dim-sm">
                      {`${trackSess.mode === "bypass" ? (trackSess.exclusive ? "bypass · exclusive" : "bypass unavailable · shared") : "through your EQ · shared"}${
                        trackSess.device ? ` · ${trackSess.device}` : ""
                      }${trackSess.rate ? ` · ${trackSess.bits} bit @ ${trackSess.rate} Hz` : ""}${
                        trackSess.mode === "bypass" && trackSess.exclusive
                          ? ` · level ${(trackSess.gainDb ?? 0).toFixed(1)} dB`
                          : ""
                      }`}
                    </span>
                  )}
                </>
              ) : (
                <span className="dim-sm">no track playing</span>
              )}
              <span className="spacer" />
              <span className="mono dim-sm">space · C = cursor · I·O = in/out · scroll zoom · drag pan</span>
              {ioRegion && (
                <>
                  <span
                    className={`scale-opt ${loopOn ? "on" : ""}`}
                    title="loop the I/O region"
                    onClick={() => setLoopOn((o) => !o)}
                  >
                    loop
                  </span>
                  <span
                    className="scale-opt"
                    title="clear the I/O region (Alt+X or Esc)"
                    onClick={clearRegion}
                  >
                    ×
                  </span>
                </>
              )}
              <span className="preset-wrap">
                <span
                  className="hist-chip mono"
                  title="Clip Studio display options"
                  onClick={() => setClipsMenu((o) => !o)}
                >
                  ⚙
                </span>
                {clipsMenu && (
                  <div className="preset-menu device-menu room-menu">
                    <span className="mono lab-label">CLIP STUDIO VIEW</span>
                    <div className="room-row">
                      <span
                        className="room-key"
                        title="One-click view setups. Melody: 8k window, spectrogram solo, log axis, ~1 ms view at the playhead — the harmonics become live pitch lines that ride the melody as it plays. Standard: all scopes, 2k window, whole track."
                      >
                        View preset
                      </span>
                      <div className="seg seg-sm">
                        <span className="seg-opt" onClick={() => applyViewPreset("melody")}>
                          Melody
                        </span>
                        <span className="seg-opt" onClick={() => applyViewPreset("standard")}>
                          Standard
                        </span>
                      </div>
                    </div>
                    <div className="room-row">
                      <span className="room-key">Timecode decimals</span>
                      <div className="seg seg-sm">
                        {[1, 2, 3].map((v) => (
                          <span
                            key={v}
                            className={`seg-opt ${tcDec === v ? "on" : ""}`}
                            onClick={() => pickTcDec(v)}
                          >
                            {`.${"0".repeat(v)}`}
                          </span>
                        ))}
                      </div>
                    </div>
                    <div className="room-row">
                      <span className="room-key">Scopes</span>
                      <div className="is-tags">
                        <span
                          className={`scale-opt ${specOn ? "on" : ""}`}
                          onClick={() => toggleScope("spec")}
                        >
                          Spec
                        </span>
                        <span
                          className={`scale-opt ${waveOn ? "on" : ""}`}
                          onClick={() => toggleScope("wave")}
                        >
                          Wave
                        </span>
                        <span
                          className={`scale-opt ${fftOn ? "on" : ""}`}
                          onClick={() => toggleScope("fft")}
                        >
                          FFT
                        </span>
                      </div>
                    </div>
                    <div className="room-row">
                      <span
                        className="room-key"
                        title="FFT window: smaller = sharper in time (transients, rhythm), bigger = sharper in frequency (tones, harmonics). 256 ≈ 5 ms slices; 8k ≈ 170 ms."
                      >
                        Spectrogram window
                      </span>
                      <div className="seg seg-sm">
                        {(
                          [
                            [256, "256"],
                            [512, "512"],
                            [1024, "1k"],
                            [2048, "2k"],
                            [4096, "4k"],
                            [8192, "8k"],
                          ] as const
                        ).map(([v, label]) => (
                          <span
                            key={v}
                            className={`seg-opt ${specWin === v ? "on" : ""}`}
                            onClick={() => pickSpecParam("specwin", v)}
                          >
                            {label}
                          </span>
                        ))}
                      </div>
                    </div>
                    <div className="room-row">
                      <span
                        className="room-key"
                        title="Log matches hearing (octaves get equal space). Linear gives every Hz equal space — harmonic stacks read as evenly spaced lines, and the treble half isn't squeezed."
                      >
                        Spectrogram axis
                      </span>
                      <div className="seg seg-sm">
                        <span
                          className={`seg-opt ${!specLinear ? "on" : ""}`}
                          onClick={() => pickSpecParam("speclinear", 0)}
                        >
                          Log
                        </span>
                        <span
                          className={`seg-opt ${specLinear ? "on" : ""}`}
                          onClick={() => pickSpecParam("speclinear", 1)}
                        >
                          Linear
                        </span>
                      </div>
                    </div>
                    <div className="room-row">
                      <span className="room-key">Spectrogram floor</span>
                      <div className="seg seg-sm">
                        {(
                          [
                            [-70, "hot"],
                            [-90, "normal"],
                            [-110, "deep"],
                          ] as const
                        ).map(([v, label]) => (
                          <span
                            key={v}
                            className={`seg-opt ${specFloor === v ? "on" : ""}`}
                            onClick={() => pickSpecParam("specfloor", v)}
                          >
                            {label}
                          </span>
                        ))}
                      </div>
                    </div>
                    <div className="room-row">
                      <span
                        className="room-key"
                        title="How held-C chases your cursor. Chase is its reaction time — every chase interval it closes ~63% of the remaining gap to the mouse (smaller = tighter to your hand, larger = smoother tape-like glide). Max caps how fast it may play while catching up, in multiples of real time. Defaults: 60 ms · 8×."
                      >
                        Scrub feel
                      </span>
                      <div className="trials-ctl">
                        <input
                          key={`scrubtau-${scrubTau}`}
                          className="trials-input mono"
                          type="number"
                          min={5}
                          max={1000}
                          step={5}
                          defaultValue={scrubTau}
                          onBlur={(e) => commitScrub("tau", +e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") (e.target as HTMLInputElement).blur();
                          }}
                        />
                        <span className="dim-sm">ms chase</span>
                        <input
                          key={`scrubmax-${scrubMax}`}
                          className="trials-input mono"
                          type="number"
                          min={0.5}
                          max={64}
                          step={0.5}
                          defaultValue={scrubMax}
                          onBlur={(e) => commitScrub("max", +e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") (e.target as HTMLInputElement).blur();
                          }}
                        />
                        <span className="dim-sm">× max</span>
                      </div>
                    </div>
                    <div className="room-row">
                      <span className="room-key">Play method</span>
                      <div className="seg seg-sm">
                        <span
                          className={`seg-opt ${studioMode === "bypass" ? "on" : ""}`}
                          onClick={() => pickStudioMode("bypass")}
                          title="Curation: the track itself — exclusive device, no EQ, level-matched toward the reference. Takes effect on the next play."
                        >
                          Bypass
                        </span>
                        <span
                          className={`seg-opt ${studioMode === "eq" ? "on" : ""}`}
                          onClick={() => pickStudioMode("eq")}
                          title="A regular player: the normal shared path — your EQ and the level-matched A/B apply like for any stream. Takes effect on the next play."
                        >
                          Through EQ
                        </span>
                      </div>
                    </div>
                  </div>
                )}
              </span>
            </div>
            <div className="clips-viewer">
              {trackSess && !trackSess.phase ? (
                <>
                  <div
                    className="pane-wrap"
                    style={{
                      // Weight ∝ visible lanes; the whole column when FFT is away.
                      flex: `${(specOn && !popped.spec ? 3 : 0) + (waveOn ? 2 : 0) || 1} 1 0`,
                    }}
                  >
                    <TimelineView
                      trackId={trackSess.id}
                      durationS={trackSess.durationS}
                      posS={trackPos.posS}
                      onSeek={(s) => invoke("track_seek", { seconds: s }).catch(() => {})}
                      onHover={(t) => {
                        timelineHover.current = t;
                        if (t != null) scrubMove(t);
                      }}
                      region={ioRegion}
                      onRegionChange={(r) => {
                        setActiveClipId(null); // a trimmed region is no longer that clip
                        setIoRegion(r);
                      }}
                      spec={specData}
                      showSpec={specOn && !popped.spec}
                      showWave={waveOn}
                      decimals={tcDec}
                      syncKey="main"
                      focus={clipFocus}
                      onFocusDone={() => setClipFocus(null)}
                    />
                    {specOn && !popped.spec && (
                      <span
                        className="pane-pop row-act"
                        title="pop the spectrogram into its own window (it leaves this page while open)"
                        onClick={() => popOutScope("spec")}
                      >
                        ⇱
                      </span>
                    )}
                  </div>
                  {fftOn && !popped.fft && (
                    <div className="pane-wrap" style={{ flex: "2 1 0" }}>
                      <FftView
                        trackId={trackSess.id}
                        posS={trackPos.posS}
                        eq={
                          state
                            ? { freqs: state.freqs, sumDb: state.sumDb, preampDb: state.preampDb }
                            : null
                        }
                      />
                      <span
                        className="pane-pop row-act"
                        title="pop the FFT into its own window (it leaves this page while open)"
                        onClick={() => popOutScope("fft")}
                      >
                        ⇱
                      </span>
                    </div>
                  )}
                </>
              ) : (
                <p className="dim-sm clips-empty">
                  Play a track to see its waveform, spectrogram and FFT, and to cut clips.
                </p>
              )}
            </div>
            {trackSess && !trackSess.phase && (activeClip || ioRegion) && (
              <div className="insp-strip">
                {activeClip ? (
                  <>
                    <div className="is-cell">
                      <span className="mono is-label">CLIP NAME</span>
                      {clipRename != null ? (
                        <input
                          className="rename-input"
                          autoFocus
                          value={clipRename}
                          onChange={(e) => setClipRename(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") {
                              updateClip(activeClip.id, { name: clipRename });
                              setClipRename(null);
                            }
                            if (e.key === "Escape") setClipRename(null);
                          }}
                          onBlur={() => {
                            updateClip(activeClip.id, { name: clipRename });
                            setClipRename(null);
                          }}
                        />
                      ) : (
                        <span className="is-value">
                          {activeClip.name}
                          <span
                            className="row-act"
                            title="rename"
                            onClick={() => setClipRename(activeClip.name)}
                          >
                            ✎
                          </span>
                        </span>
                      )}
                    </div>
                    <div className="is-cell">
                      <span className="mono is-label">RANGE</span>
                      <span className="mono is-value">{`${fmtTcN(activeClip.tIn, tcDec)} → ${fmtTcN(activeClip.tOut, tcDec)}`}</span>
                    </div>
                    <div className="is-cell">
                      <span className="mono is-label">TAGS</span>
                      <div className="is-tags">
                        {["lows", "mids", "highs"].map((tag) => (
                          <span
                            key={tag}
                            className={`tag-chip ${activeClip.tags.includes(tag) ? `on ${tag}` : ""}`}
                            onClick={() => toggleTag(activeClip, tag)}
                          >
                            {tag.toUpperCase()}
                          </span>
                        ))}
                        {activeClip.tags
                          .filter((t) => !["lows", "mids", "highs"].includes(t))
                          .map((t) => (
                            <span
                              key={t}
                              className="tag-chip on custom"
                              title="click to remove"
                              onClick={() => toggleTag(activeClip, t)}
                            >
                              {t}
                            </span>
                          ))}
                        <input
                          className="tag-input mono"
                          placeholder="+tag"
                          onKeyDown={(e) => {
                            if (e.key === "Enter") {
                              const v = (e.target as HTMLInputElement).value.trim();
                              if (v) {
                                invoke<LibraryState>("clip_tag", {
                                  id: activeClip.id,
                                  tag: v,
                                  on: true,
                                })
                                  .then(setLibrary)
                                  .catch((e2) => showNotice(String(e2)));
                                (e.target as HTMLInputElement).value = "";
                              }
                            }
                          }}
                        />
                      </div>
                    </div>
                    <div className="is-cell is-grow">
                      <span className="mono is-label">NOTE</span>
                      <input
                        key={`note-${activeClip.id}`}
                        className="insp-note"
                        placeholder="what should the listener notice here?"
                        defaultValue={activeClip.note ?? ""}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") (e.target as HTMLInputElement).blur();
                        }}
                        onBlur={(e) => {
                          const v = e.target.value;
                          if (v.trim() !== (activeClip.note ?? "")) {
                            updateClip(activeClip.id, { note: v });
                          }
                        }}
                      />
                    </div>
                  </>
                ) : (
                  ioRegion && (
                    <>
                      <div className="is-cell">
                        <span className="mono is-label">RANGE</span>
                        <span className="mono is-value">{`${fmtTcN(ioRegion.a, tcDec)} → ${fmtTcN(ioRegion.b, tcDec)}`}</span>
                      </div>
                      <span className="dim-sm">unsaved region — I·O and edge drags adjust it</span>
                      <span className="spacer" />
                      <button className="primary" onClick={saveClip}>
                        Save clip
                      </button>
                    </>
                  )
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {view === "settings" && settings && (
        <div className="settings-frame">
        <div className="settings">
          <div className="set-col">
            <div className="set-sect">
              <span className="mono set-head">HONESTY</span>
              <div className="set-row">
                <span className="set-key">Level matching</span>
                <div className={`switch ${settings.levelMatching ? "on ok" : ""}`} onClick={toggleLevelMatching}>
                  <div className="knob" />
                </div>
                {settings.levelMatching ? (
                  <span className="set-live ok-text" title={LEVEL_ESTIMATE_NOTE}>
                    on — comparisons are loudness-matched
                  </span>
                ) : (
                  <span className="set-live warn-text">off — comparisons are marked unmatched</span>
                )}
              </div>
            </div>

            <div className="set-sect">
              <span className="mono set-head">EARS</span>
              <div className="set-row">
                <span className="set-key">Edit each ear separately</span>
                <div className={`switch ${settings.perEar ? "on" : ""}`} onClick={togglePerEar}>
                  <div className="knob" />
                </div>
                <span className="set-live dim-sm">
                  {settings.perEar
                    ? "on — pick an ear in the EQ page's ⚙"
                    : "off — every preset plays one chain on both ears"}
                </span>
              </div>
              {(perEarErr || (splitList?.length ?? 0) > 0) && (
                <div className="set-row">
                  <span className={perEarErr ? "set-live warn-text" : "set-live dim-sm"}>
                    {perEarErr ??
                      `${splitList!.length} preset${splitList!.length === 1 ? " has" : "s have"} different left and right chains`}
                  </span>
                  <span className="fe-btn mono" onClick={() => setJoinOpen(true)}>
                    show them
                  </span>
                </div>
              )}
              {joinOpen && (
                <SettingsModal
                  heading="PRESETS WITH DIFFERENT EARS"
                  title={<b>Join each preset's ears</b>}
                  onClose={() => setJoinOpen(false)}
                >
                  <div className="dev-sect">
                    <span className="dim-sm">
                      Keep one ear's chain for both. Its history comes with it; the other ear's is
                      dropped.
                    </span>
                    {(splitList ?? []).map((name) => (
                      <div key={name} className="room-row">
                        <span className="room-key">{name}</span>
                        <span className="fe-btn mono" onClick={() => joinPreset(name, "left")}>
                          keep left
                        </span>
                        <span className="fe-btn mono" onClick={() => joinPreset(name, "right")}>
                          keep right
                        </span>
                      </div>
                    ))}
                    {splitList?.length === 0 && <span className="dim-sm">No preset has different ears.</span>}
                  </div>
                </SettingsModal>
              )}
            </div>

            <div className="set-sect">
              <span className="mono set-head">REFERENCE</span>
              <div className="set-row">
                <span className="set-key">Reference loudness</span>
                <ValueEdit
                  className="set-val mono"
                  display={`${fmtGain(settings.referenceDb)} dB`}
                  value={settings.referenceDb}
                  onCommit={(v) => setReference(Math.max(-30, Math.min(0, v)))}
                />
              </div>
              <div className="set-row">
                <span className="set-key">Set your volume</span>
                <button onClick={toggleCalNoise}>{calNoise ? "■ stop noise" : "▶ pink noise"}</button>
                <span className="set-live dim-sm">
                  {calNoise
                    ? "playing — adjust your volume until this sits comfortably"
                    : "plays Flat at exactly your reference level"}
                </span>
              </div>
              <span className="set-note">Set your volume knob while the pink noise plays. Everything then plays at that level.</span>
            </div>

            <div className="set-sect">
              <span className="mono set-head">OUTPUT</span>
              <div className="set-row">
                <span className="set-key">Output trim</span>
                <button
                  title="quieter by 1 dB"
                  disabled={settings.preampTrimDb <= settings.trimMinDb}
                  onClick={() => setTrim(settings.preampTrimDb - 1)}
                >
                  −
                </button>
                <ValueEdit
                  className="set-val mono"
                  display={`${fmtGain(settings.preampTrimDb)} dB`}
                  value={settings.preampTrimDb}
                  onCommit={setTrim}
                />
                <button
                  title="louder by 1 dB"
                  disabled={settings.preampTrimDb >= settings.trimMaxDb}
                  onClick={() => setTrim(settings.preampTrimDb + 1)}
                >
                  +
                </button>
                {settings.preampTrimDb !== 0 && (
                  <button onClick={() => setTrim(0)}>reset</button>
                )}
                <span className="set-live dim-sm">
                  {settings.preampTrimDb === 0
                    ? "no trim — levels play as matched"
                    : `${fmtGain(settings.preampTrimDb)} dB added to everything Fletcher plays, A and B alike`}
                </span>
              </div>
              {settings.foreignPreampDb !== 0 && (
                <div className="set-row">
                  <span className="set-key">Outside attenuation</span>
                  <span className="set-val mono warn-text">{fmtGain(settings.foreignPreampDb)} dB</span>
                  <span className="set-live warn-text">
                    from Preamp lines outside Fletcher
                  </span>
                </div>
              )}
              <span className="set-note">For when outside Preamp lines leave everything too quiet. A and B move together, so matching holds.</span>
            </div>

            <div className="set-sect">
              <span className="mono set-head">SYSTEM</span>
              <div className="set-row">
                <span className="set-key">Start with Windows</span>
                <div className={`switch ${autostart ? "on" : ""}`} onClick={toggleAutostart}>
                  <div className="knob" />
                </div>
                <span className="set-live dim-sm">starts in the tray, so the A/B hotkey works</span>
              </div>
            </div>
            <div className="set-sect">
              <span className="mono set-head">HOTKEYS</span>
              {hotkeyList.map((h) => (
                <HotkeyField key={h.id} info={h} onChange={setHotkeyList} />
              ))}
            </div>
            <div className="set-sect">
              <span className="mono set-head">UPDATES</span>
              <div className="set-row">
                <span className="set-key">Version</span>
                <span className="mono">{update?.current ?? "—"}</span>
                <button onClick={() => checkUpdates(false)} disabled={updateBusy !== null}>
                  {updateBusy === "checking" ? "checking…" : "check for updates"}
                </button>
              </div>
              {update?.available && (
                <>
                  <div className="set-row">
                    <span className="set-key">
                      {`${update.available.version} available`}
                      {update.available.date ? ` · ${update.available.date}` : ""}
                    </span>
                    <button
                      onClick={installUpdate}
                      disabled={updateBusy !== null || !update.canInstall}
                      title={update.canInstall ? undefined : "Development builds aren't replaced by the installer."}
                    >
                      {updateBusy === "installing"
                        ? updatePct === null
                          ? "downloading…"
                          : `downloading ${updatePct}%`
                        : `install ${update.available.version}`}
                    </button>
                  </div>
                  <ReleaseNotes text={update.available.notes ?? "No release notes for this version."} />
                  <span className="set-note">Fletcher restarts to install; your presets and history are kept.</span>
                </>
              )}
              {updateNote && <span className="set-note">{updateNote}</span>}
            </div>
          </div>

          <div className="set-col">
            <div className="set-sect">
              <span className="mono set-head">SETUP</span>
              <div className="set-row">
                <span className="set-key">Is the EQ reaching you?</span>
                <button onClick={checkSetup} disabled={setupBusy !== null}>
                  {setupBusy === "checking" ? "checking…" : "check setup"}
                </button>
                <span className="set-live dim-sm">plays a faint tone for a few seconds and measures it</span>
              </div>
              {pathResult && (
                <div className={`setup-check ${pathResult.verdict === "post-mix" ? "ok" : pathResult.verdict === "unmeasured" ? "warn" : "fail"}`}>
                  <span className="mono setup-mark">{pathResult.verdict === "post-mix" ? "✓" : pathResult.verdict === "unmeasured" ? "?" : "✕"}</span>
                  <span>
                    {pathResult.verdict === "post-mix"
                      ? "Measured: Fletcher's EQ reaches your output"
                      : pathResult.verdict === "pre-mix"
                        ? "Measured: APO only runs before mixing on this output"
                        : pathResult.verdict === "none"
                          ? "Measured: Fletcher's EQ doesn't reach your output"
                          : "Couldn't measure"}
                    <span className="setup-detail">{pathResult.detail}</span>
                  </span>
                </div>
              )}
              {setupChecks?.map((c, i) => (
                <div key={i} className={`setup-check ${c.status}`}>
                  <span className="mono setup-mark">
                    {c.status === "ok" ? "✓" : c.status === "fail" ? "✕" : c.status === "warn" ? "!" : "·"}
                  </span>
                  <span>
                    {c.title}
                    {c.detail && <span className="setup-detail">{c.detail}</span>}
                  </span>
                </div>
              ))}
              <div className="set-row">
                <span className="set-key">Clip Studio playback</span>
                <button onClick={() => testTone("exclusive")} disabled={testingTone}>
                  {testingTone ? "playing…" : "play test tone"}
                </button>
                <span className="set-live dim-sm">quiet 2 s tone, exclusive path — other audio pauses</span>
              </div>
              <div className="set-row">
                <span className="set-key">Diagnostics</span>
                <button onClick={exportDiagnostics} disabled={setupBusy !== null}>
                  {setupBusy === "exporting" ? "saving…" : "export…"}
                </button>
                <span className="set-live dim-sm">a zip for a bug report</span>
              </div>
              <span className="set-note">
                The zip holds this check (it runs the test if you haven't), Equalizer APO's config files, your
                playback devices and their effects, audio software by name, and Fletcher's state and presets. Nothing is
                sent anywhere; attach it to a GitHub issue. It shows your Windows user name and device names.
              </span>
            </div>

            <div className="set-sect">
              <span className="mono set-head">INTERFACE</span>
              <div className="set-row">
                <span className="set-key">Mode</span>
                <div className="seg">
                  <span className={`seg-opt ${uiMode === "standard" ? "on" : ""}`} onClick={() => pickUiMode("standard")}>
                    Standard
                  </span>
                  <span className={`seg-opt ${uiMode === "advanced" ? "on" : ""}`} onClick={() => pickUiMode("advanced")}>
                    Advanced
                  </span>
                </div>
              </div>
              <span className="set-note">Standard grays out advanced tools; hover one to see what it does.</span>
              <div className="set-row">
                <span className="set-key">Theme</span>
                <div className="seg">
                  {(
                    [
                      ["light", "Light"],
                      ["dark", "Dark"],
                      ["system", "Match Windows"],
                    ] as const
                  ).map(([v, label]) => (
                    <span key={v} className={`seg-opt ${theme === v ? "on" : ""}`} onClick={() => pickTheme(v)}>
                      {label}
                    </span>
                  ))}
                </div>
              </div>
            </div>


            {hpRows.length > 0 && (
              <div className="set-sect">
                <span className="mono set-head">HEADPHONES</span>
                {hpRows.map((r) => (
                  <div key={r.deviceId} className="set-row">
                    <span className="set-key">
                      {r.deviceName}
                      {!r.connected && <span className="dim-sm"> · not connected</span>}
                    </span>
                    <span className="set-text">{headphoneLine(r.headphone)}</span>
                    <span className="row-act" title="Change this output's headphone" onClick={() => setHpEdit(r)}>
                      ⚙
                    </span>
                  </div>
                ))}
              </div>
            )}

            <div className="set-sect">
              <span className="mono set-head">TARGETS</span>
              {(targetLib?.yours ?? []).map((t) => (
                <div key={t.name} className="set-row">
                  <span className="set-key">{t.name}</span>
                  <span className="set-text dim-sm">{t.rig ? `made for ${t.rig}` : ""}</span>
                  <span
                    className="row-act"
                    title="Edit this target"
                    onClick={() =>
                      invoke<UserTarget[]>("targets_user")
                        .then((all) => setTargetEdit({ initial: all.find((u) => u.name === t.name) ?? null }))
                        .catch((e) => showNotice(String(e)))
                    }
                  >
                    ⚙
                  </span>
                </div>
              ))}
              <div className="set-row">
                <span className="set-key">{targetLib?.yours.length ? "" : "Your targets"}</span>
                <button onClick={() => setTargetEdit({ initial: null })}>new target…</button>
                <button onClick={importTarget}>import…</button>
              </div>
              <span className="set-note">
                A target is a frequency response to aim for. The EQ page shows one (⚙ › GHOSTS), measured against your
                output's headphone. AutoEq's targets are there to pick from; yours start from one of them, or from a file.
              </span>
            </div>

            <div className="set-sect">
              <span className="mono set-head">TOOL PATHS</span>
              <div className="set-row">
                <span className={`apo-dot ${settings.apoInstallPath ? "ok" : "bad"}`} />
                <span className="set-tool mono">Equalizer APO</span>
                {settings.apoInstallPath ? (
                  <span className="set-path mono">{settings.apoInstallPath}</span>
                ) : (
                  <span className="set-text">not detected — sourceforge.net/projects/equalizerapo</span>
                )}
              </div>
              <div className="set-row">
                <span className={`apo-dot ${tools?.ffmpeg ? "ok" : "bad"}`} />
                <span className="set-tool mono">ffmpeg</span>
                {tools?.ffmpeg ? (
                  <span className="set-path mono">{tools.ffmpeg}</span>
                ) : toolsProg?.which === "ffmpeg" ? (
                  <span className="mono dim-sm">{`downloading… ${toolsProg.pct ?? 0}%`}</span>
                ) : (
                  <button onClick={() => installTool("ffmpeg")}>Install</button>
                )}
              </div>
              <div className="set-row">
                <span className={`apo-dot ${tools?.ytdlp ? "ok" : "bad"}`} />
                <span className="set-tool mono">yt-dlp</span>
                {tools?.ytdlp ? (
                  <span className="set-path mono">{tools.ytdlp}</span>
                ) : toolsProg?.which === "yt-dlp" ? (
                  <span className="mono dim-sm">{`downloading… ${toolsProg.pct ?? 0}%`}</span>
                ) : (
                  <button onClick={() => installTool("yt-dlp")}>Install</button>
                )}
              </div>
              <span className="set-note">Fletcher only writes its own fletcher.txt. ffmpeg plays Clip Studio audio and yt-dlp imports from links; both live in Fletcher's folder.</span>
            </div>
          </div>
        </div>
        {/* Pinned to the panel's corner, outside the scroll: there whatever the size. */}
        <span
          className="set-tip"
          title="buymeacoffee.com/andrewsalinas09"
          onClick={() => openUrlInBrowser("https://buymeacoffee.com/andrewsalinas09").catch(() => {})}
        >
          buy me a coffee
        </span>
        </div>
      )}

      {state && view === "eq" && (
        <>
          {apoBroken && (
            <div className="tool-banner apo-banner">
              <p>
                <b>
                  {state.apoOnDevice === "disabled"
                    ? `Windows has “Disable all enhancements” turned on for ${state.deviceName ?? "this device"}.`
                    : `Equalizer APO isn't installed on ${state.deviceName ?? "this device"}.`}
                </b>{" "}
                Nothing you change here is audible until that's fixed — Fletcher is still saving your EQ, it just
                isn't reaching your ears. Windows updates and driver reinstalls cause this.
              </p>
              <p>
                {state.apoOnDevice === "disabled"
                  ? "Turn audio enhancements back on for this device in Windows Sound settings (device properties), or re-run APO's device selector for it."
                  : "Open APO's device selector, tick this device, press OK, then restart Windows."}{" "}
                Windows will ask for admin permission — APO needs it to register itself on the device.
              </p>
              <div className="apo-banner-actions">
                <button onClick={openApoSelector} disabled={apoSelectorOpen}>
                  {apoSelectorOpen ? "waiting for APO's device selector…" : `Enable EQ on ${state.deviceName ?? "this device"}`}
                </button>
                {devices
                  .filter((d) => !d.isDefault && d.apo === "active")
                  .slice(0, 2)
                  .map((d) => (
                    <button key={d.id} onClick={() => chooseDevice(d.id)} title="make this the Windows default playback device">
                      or switch to {d.name}
                    </button>
                  ))}
              </div>
            </div>
          )}
          {state.apoRebootPending && !rebootDismissed.includes(state.deviceName ?? "") && (
            <div className="tool-banner apo-banner">
              <p>
                <b>APO is now registered on {state.deviceName ?? "this device"}.</b> The EQ should be audible right away — if
                it isn't, restart Windows (older APO versions need it).
              </p>
              <div className="apo-banner-actions">
                <button onClick={() => saveRebootDismissed([...rebootDismissed, state.deviceName ?? ""])}>
                  dismiss
                </button>
              </div>
            </div>
          )}
          <div className="preset-line">
            <span className="preset-wrap">
              <span
                className="preset-chip"
                onClick={() => setMenuOpen((o) => !o)}
              >
                <b>{presets.active ?? "No preset"}</b>
                <span className="dim-sm">{state.sourceFiles.map(toolOfFile).join(" + ")}</span>
                <svg width="10" height="10" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6">
                  <path d="M4 6l4 4 4-4" />
                </svg>
                {presets.active && (
                  <span
                    className="chip-cfg"
                    title={`Settings for ${presets.active}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      setMenuOpen(false);
                      setPresetCfg(presets.active);
                    }}
                  >
                    ⚙
                  </span>
                )}
              </span>
              {menuOpen && (
                <PresetPalette
                  presets={presets.presets}
                  active={presets.active}
                  hotkeyOf={(p) => {
                    const h = presetHotkey(p);
                    return h?.enabled ? fmtCombo(h.combo) : null;
                  }}
                  externals={state.includes
                    .filter((inc) => inc.toLowerCase() !== OWN_FILE)
                    .map((inc) => ({
                      file: inc,
                      label: toolOfFile(inc) === inc ? inc.replace(/\.txt$/i, "") : toolOfFile(inc),
                      filtersOn: state.filters.filter((f) => f.sourceFile === inc && f.enabled).length,
                    }))}
                  busy={importing}
                  flatTip={tipProps(
                    <div>
                      <div className="t-title">Flat</div>
                      <p>
                        Turns off all of Fletcher's filters so Fletcher adds nothing to the signal. External EQs like
                        Peace are unaffected: if their filters are on, you'll still hear those.
                      </p>
                    </div>,
                  )}
                  onPick={switchPreset}
                  onImportAeq={importAeq}
                  onCreate={createPreset}
                  onRew={importRew}
                  onCopyExternal={copyFromSource}
                  onSettings={(p) => {
                    setMenuOpen(false);
                    setPresetCfg(p);
                  }}
                  onClose={() => setMenuOpen(false)}
                  onError={showNotice}
                  fit={{
                    headphone: defaultDevice?.headphone ?? null,
                    deviceName: defaultDevice?.name ?? state.deviceName ?? null,
                    library: targetLib,
                    initial: ghosts.targetRef ? { target: ghosts.targetRef, name: ghosts.targetName ?? "" } : null,
                    busy: fitting,
                    onFit: fitToTarget,
                    onSetHeadphone: () => {
                      setMenuOpen(false);
                      openOutputSettings();
                    },
                  }}
                />
              )}
            </span>
            <span className="preset-wrap">
              <span
                className="hist-chip mono"
                onClick={() => setHistOpen((o) => !o)}
                {...tipProps(
                  <div>
                    <div className="t-title">The undo graph</div>
                    <p>
                      Every finished gesture (a drag, a typed value, a settled scroll) is a
                      node. Ctrl+Z walks up, Ctrl+Y walks down the newest branch — and
                      editing after an undo doesn't erase the future, it forks a new
                      branch. Click any node to jump straight there, audibly.
                    </p>
                  </div>,
                )}
              >
                {`⟲ ${histStats.edits}${histStats.branches ? ` · ⑂${histStats.branches}` : ""}`}
              </span>
              {histOpen &&
                treeData &&
                createPortal(
                  <>
                    <div className="hist-backdrop" onClick={() => setHistOpen(false)} />
                    <div className="hist-panel">
                      <div className="hist-head">
                        <span className="mono hist-title">{`HISTORY — ${presets.active ?? "chain"}${splitOn ? ` · ${ear} ear` : ""}`}</span>
                        <span className="mono dim-sm">{`${histStats.edits} steps${histStats.branches ? ` · ${histStats.branches} branch points` : ""}`}</span>
                        <span className="spacer" />
                        <button onClick={importHistory} title="load a history file — its tree replaces this one and you land on its current node">
                          import…
                        </button>
                        <button onClick={exportHistory} title="save this tree (with every branch and snapshot) as a shareable file">
                          export…
                        </button>
                        <button onClick={popOutHistory} title="open the history tree in its own window — stays live-synced">
                          ⇱ pop out
                        </button>
                        <span className="hist-close" onClick={() => setHistOpen(false)}>×</span>
                      </div>
                      <HistoryTree
                        data={treeData}
                        onJump={jumpTo}
                        onDelete={deleteNode}
                        onEdit={editNode}
                        onPreview={previewSnap}
                        onAbx={abxNodes}
                        onPromote={promoteNode}
                        onCompare={onCompareSpec}
                        onPopoutDiff={popOutDiff}
                        onGraft={graftNode}
                        notify={showNotice}
                      />
                    </div>
                  </>,
                  document.body,
                )}
            </span>
            <span className="dim-sm preset-hint">
              {ab.side === "b" ? "hearing B (Flat) · switch to A to edit" : "drag handles · scroll for Q"}
            </span>
            <span className="spacer" />
            {state.filters.some((f) => f.enabled && f.sourceFile !== OWN_FILE) &&
              state.filters.some((f) => f.enabled && f.sourceFile === OWN_FILE) && (
                <span className="warn-chip" title="Filters from another tool (e.g. Peace) are active alongside Fletcher's — you may be hearing both EQs stacked.">
                  ⚠ another EQ is also active
                </span>
              )}
            {!!settings?.foreignPreampDb && (
              <span
                className="warn-chip"
                title={`${fmtGain(settings.foreignPreampDb)} dB of Preamp comes from lines you or another tool added — Fletcher can't remove them. Settings › OUTPUT › Output trim offsets it.`}
              >
                ⚠ {fmtGain(settings.foreignPreampDb)} dB from outside Fletcher
              </span>
            )}
            {!!settings?.preampTrimDb && (
              <span className="mono dim-sm" title="Settings › OUTPUT › Output trim">
                trim {fmtGain(settings.preampTrimDb)} dB
              </span>
            )}
            <span
              className="mono dim-sm"
              title={
                Math.abs(state.preampDb - state.ownPreampDb) > 0.05
                  ? `Fletcher's automatic preamp. Equalizer APO also applies ${fmtGain(state.preampDb - state.ownPreampDb)} dB from Preamp lines outside Fletcher — ${fmtGain(state.preampDb)} dB in total.`
                  : "Fletcher's automatic preamp: sets the level and keeps boosts from clipping."
              }
            >
              auto preamp
            </span>
            <span className="mono preamp-val">{fmtGain(state.ownPreampDb)} dB</span>
            <span className="preset-wrap">
              <span
                className="hist-chip mono"
                title="EQ display options (app-wide settings are in the Settings tab)"
                onClick={() => setEqMenu((o) => !o)}
              >
                ⚙
              </span>
              {eqMenu && (
                <div className="preset-menu device-menu room-menu">
                  <EqViewPanel st={evState} send={onEvCmd} library={targetLib} onPopOut={popOutEqView} />
                </div>
              )}
            </span>
          </div>

          <div className="graph-panel">
            <div className="scale-ctl">
              <span
                className={`scale-opt ${yScale === "auto" ? "on" : ""}`}
                onClick={() => pickScale("auto")}
                {...tipProps(
                  <div>
                    <div className="t-title">Auto scale</div>
                    <p>
                      Fits the view to your loudest filter or curve peak — but only re-fits
                      between interactions, never while you're dragging. Pick a fixed scale
                      when you want big sweeps: the mapping then never changes at all.
                    </p>
                  </div>,
                )}
              >
                auto
              </span>
              {SCALES.map((s) => (
                <span
                  key={s.v}
                  className={`scale-opt ${yScale === s.v ? "on" : ""}`}
                  onClick={() => pickScale(s.v)}
                >
                  {s.label}
                </span>
              ))}
              <span className="scale-custom" ref={customRef}>
                <span
                  className={`scale-opt ${yScale === "custom" ? "on" : ""}`}
                  onClick={() => {
                    pickScale("custom");
                    setCustomOpen((o) => !o);
                  }}
                  title="Set the top and bottom of the scale yourself"
                >
                  {yScale === "custom" ? `${fmtGain(custom.top)} / ${fmtGain(custom.bot)}` : "custom"}
                </span>
                {customOpen && (
                  <div className="scale-pop">
                    {(["top", "bot"] as const).map((edge) => {
                      const [lo, hi] = customTrack(edge);
                      return (
                        <SliderField
                          key={edge}
                          className="scale-row"
                          label={edge === "top" ? "top" : "bottom"}
                          value={custom[edge]}
                          min={lo}
                          max={hi}
                          step={0.5}
                          digits={1}
                          unit="dB"
                          onChange={(v) => setCustomEdge(edge, v)}
                          onTyped={(v) => {
                            setCustomEdge(edge, v);
                            if (v < lo || v > hi) setCustomCenter((c) => ({ ...c, [edge]: v }));
                          }}
                          onRelease={(v) => recenterCustom(edge, v)}
                        />
                      );
                    })}
                    <span
                      className="scale-opt scale-reset"
                      onClick={() => {
                        // Stay in custom, with top/bottom set to what auto would show.
                        const fit = { top: autoFit, bot: -autoFit };
                        setCustom(fit);
                        setCustomCenter(fit);
                        try {
                          localStorage.setItem("fletcher.yscale.custom", JSON.stringify(fit));
                        } catch {
                          /* per-viewer nicety only */
                        }
                      }}
                    >
                      reset
                    </span>
                  </div>
                )}
              </span>
            </div>
            {splitView && ear === "right" && idleEarGraph("left")}
            <div className={splitView ? `graph-half active ear-${ear}` : "graph-solo"}>
            {splitOn &&
              (earView === "both" || splitView ? (
                <select
                  className={`ear-pick ${earLink ? "linked" : ""}`}
                  value={earLink ? "lr" : ear}
                  title={
                    earLink
                      ? `L+R: you edit the ${ear} ear, and the ${otherEar(ear)} ear's response moves the same way`
                      : "Which ear the filter strip edits; L+R edits both"
                  }
                  onChange={(e) => {
                    const v = e.target.value;
                    if (v === "lr") setEarLink(true);
                    else {
                      setEarLink(false);
                      switchEar(v as Ear);
                    }
                  }}
                >
                  <option value="left">LEFT</option>
                  <option value="right">RIGHT</option>
                  <option value="lr">L+R</option>
                </select>
              ) : (
                <span className={`ear-tag ear-${ear}`}>{EAR_NAME[ear]}</span>
              ))}
            <svg
              viewBox={`0 0 ${gsize.w} ${gsize.h}`}
              className="graph"
              ref={svgRef}
              onPointerMove={probeMove}
              onPointerLeave={probeLeave}
              onPointerDown={probeClick}
            >
              {/* Curves stay inside the plot: a deep chain (a REW import stacking LP + HP)
                  must not paint over the labels in the gutters. */}
              {graphGrid("eq-plot-area")}
              {ghostLayers("eq-plot-area")}

              {[...multiSel].map((si) => {
                const sf = state.filters[si];
                return sf?.enabled && sf.responseDb.length ? (
                  <path
                    key={`sc${si}`}
                    d={pathFrom(state.freqs, sf.responseDb, xOf, yOfPinned)}
                    className={`sel-curve ${sf.gainDb >= 0 ? "boost" : "cut"}`}
                    clipPath="url(#eq-plot-area)"
                  />
                ) : null;
              })}
              {otherEarPath(ear, "eq-plot-area")}
              {/* Your EQ's own line, unless switched off in the EQ view (the
                  handles and the strip stay: only the line goes). */}
              {ghosts.eq && (
                <path
                  d={pathFrom(state.freqs, state.sumDb.map((db) => db - state.preampDb), xOf, yOfPinned)}
                  className={`sum-curve ${splitOn ? `ear-${ear}` : ""}`}
                  clipPath="url(#eq-plot-area)"
                />
              )}

              {state.filters.map((f, i) => (
                <circle
                  key={i}
                  cx={xOf(f.fcHz)}
                  cy={yOf(f.gainDb)}
                  r={multiSel.has(i) ? 7 : 5}
                  className={`handle ${f.gainDb >= 0 ? "boost" : "cut"} ${multiSel.has(i) ? "selected" : ""} ${
                    f.sourceFile === OWN_FILE ? "editable" : "locked"
                  } ${f.enabled ? "" : "bypassed"}`}
                  onPointerDown={startDrag(i)}
                  onPointerMove={onDragMove(i)}
                  onPointerUp={endDrag(i)}
                  onWheel={onWheelQ(i)}
                  {...tipProps(filterTip(f))}
                />
              ))}

              <ProbeLayer
                store={probeStore}
                xOf={xOf}
                yOf={yOfPinned}
                dbAt={curveAt}
                plot={{ x0: px0, x1: px1, y0: py0, y1: py1 }}
                fmtHz={fmtHz}
                fmtGain={fmtGain}
                showNote={listenPrefs.note}
              />

              {sel && (
                <g
                  className="flag"
                  transform={`translate(${Math.max(px0 + 4, Math.min(xOf(sel.fcHz) - 94, px1 - 216))}, ${flagY})`}
                >
                  <rect width="212" height="24" />
                  <text x="9" y="16">
                    {`${sel.kind} ${fmtHz(sel.fcHz)} Hz ${fmtGain(sel.gainDb)} dB Q ${fmtQ(sel.q)}${sel.enabled ? "" : " · off"}`}
                  </text>
                </g>
              )}

              {graphAxis()}
            </svg>
            {ghostLegend()}
            </div>
            {splitView && ear === "left" && idleEarGraph("right")}
          </div>

          <div className={`strip ${splitOn ? `ear-${ear}` : ""}`}>
            <div className="cell pre">
              <span className="cell-type mono dim-sm">PRE · AUTO</span>
              <GainGauge gainDb={state.ownPreampDb} />
              <span className="cell-gain mono">{fmtGain(state.ownPreampDb)}</span>
              <span className="cell-fc mono">amp</span>
              <span className="cell-q">no clip</span>
            </div>
            {ordered.map(({ f, i }) => {
              const isSel = multiSel.has(i);
              const oneSided = linkedOther != null && f.sourceFile === OWN_FILE && !linkedOther.some((o) => partnerOf(o, f));
              const boost = f.gainDb >= 0;
              const editable = f.sourceFile === OWN_FILE;
              return (
                <div
                  key={i}
                  className={`cell ${isSel ? "selected" : ""} ${f.enabled ? "" : "off"} ${editable ? "" : "locked"}`}
                  onClick={(e) => handleSelect(e, i)}
                  onWheel={onWheelQ(i)}
                  {...tipProps(filterTip(f))}
                >
                  {editable && (
                    <span
                      className={`cell-expand ${editor && feIndex === i ? "on" : ""}`}
                      title="open the filter editor"
                      onClick={(e) => {
                        e.stopPropagation();
                        clearTip();
                        selectOnly(i);
                        if (editor && feIndex === i) setEditor(null);
                        else openEditor(i, e.currentTarget.parentElement as HTMLElement);
                      }}
                    >
                      <svg width="10" height="10" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7">
                        <path d="M10 2h4v4M14 2l-5 5M6 14H2v-4M2 14l5-5" />
                      </svg>
                    </span>
                  )}
                  <span className="cell-type">
                    <span
                      className={`toggle-dot ${f.enabled ? "on" : ""}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        // On/off is live state, not history: no undo step.
                        if (editable) mutateFilter(i, { enabled: !f.enabled }, true);
                      }}
                    />
                    <span
                      className={`type-open ${editable ? "openable" : ""}`}
                      onClick={(e) => {
                        if (!editable) return;
                        e.stopPropagation();
                        selectOnly(i);
                        clearTip();
                        const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
                        setTypeMenu(typeMenu?.i === i ? null : { i, x: r.left, y: r.bottom + 4 });
                      }}
                    >
                      <span className="mono type-name">{f.kind}</span>
                      <TypeGlyph kind={f.kind} boost={boost} dark={isSel} />
                      {editable && (
                        <svg width="8" height="8" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" className="caret">
                          <path d="M4 6l4 4 4-4" />
                        </svg>
                      )}
                    </span>
                  </span>
                  <GainGauge gainDb={f.gainDb} dark={isSel} />
                  <ValueEdit
                    className={`cell-gain mono ${boost ? "boost" : "cut"} ${isSel ? "on-dark" : ""}`}
                    display={fmtGain(f.gainDb)}
                    value={f.gainDb}
                    disabled={!editable}
                    onCommit={(v) => {
                      mutateFilter(i, { gainDb: Math.max(-30, Math.min(30, v)) }, true);
                      window.setTimeout(() => commitGesture("gain typed"), 0);
                    }}
                  />
                  <ValueEdit
                    className="cell-fc mono"
                    display={fmtHz(f.fcHz)}
                    value={f.fcHz}
                    disabled={!editable}
                    onCommit={(v) => {
                      mutateFilter(i, { fcHz: Math.max(10, Math.min(24000, v)) }, true);
                      window.setTimeout(() => commitGesture("Fc typed"), 0);
                    }}
                  />
                  <ValueEdit
                    className="cell-q"
                    display={`Q ${fmtQ(f.q)}`}
                    value={f.q}
                    disabled={!editable}
                    onCommit={(v) => {
                      mutateFilter(i, { q: Math.max(0.05, Math.min(50, v)) }, true);
                      window.setTimeout(() => commitGesture("Q typed"), 0);
                    }}
                  />
                  {oneSided && (
                    <span
                      className="cell-side mono"
                      title={`Only the ${ear} ear has this filter. In L+R, changing it gives the other ear the new filter plus the old one's inverse, so both ears move the same way.`}
                    >
                      {ear === "left" ? "L only" : "R only"}
                    </span>
                  )}
                  {isSel && editable && (
                    <span
                      className="cell-delete"
                      title="delete filter"
                      onClick={(e) => {
                        e.stopPropagation();
                        deleteSelected(i);
                      }}
                    >
                      ×
                    </span>
                  )}
                </div>
              );
            })}
            <div
              className={`cell add ${ab.side === "b" ? "disabled" : ""}`}
              title={ab.side === "b" ? "You're hearing B (Flat): switch to A to edit" : "add a filter"}
              onClick={() => addFilter()}
            >
              <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5">
                <path d="M8 3v10M3 8h10" />
              </svg>
            </div>
          </div>
        </>
      )}

      <footer className="ab-bar">
        <div className="ab-toggle">
          <span
            className={`ab-side ${ab.side === "a" ? "active" : ""}`}
            onClick={() => setSide("a")}
            {...tipProps(
              <div>
                <div className="t-title">A — your chain</div>
                <p>
                  {`The active preset (${presets.active ?? "none — Fletcher adds nothing"}). `}
                  {abHotkey
                    ? `Flip with ${fmtCombo(abHotkey)} from anywhere — Fletcher listens even while hidden in the tray.`
                    : "The A/B hotkey is off (Settings › Hotkeys); click A or B to flip."}
                </p>
              </div>,
            )}
          >
            {`A · ${presets.active ?? "Fletcher chain"}`}
          </span>
          <span
            className={`ab-side ${ab.side === "b" ? "active" : ""}`}
            onClick={() => setSide("b")}
            {...tipProps(
              <div>
                <div className="t-title">B — flat, loudness-matched to A</div>
                <p>
                  No filters — but not naive bypass: Flat plays at the same loudness as
                  your preset, so flipping compares tone, not volume. Louder always sounds
                  better; matched is honest. You can set the reference level in
                  Settings › Reference.
                </p>
                <p className="t-vals mono">{`both play at ${fmtGain(ab.levelDb)} dB`}</p>
              </div>,
            )}
          >
            B · Flat
          </span>
        </div>
        {trackSess && (
          <div className="transport">
            <span
              className="tr-btn"
              title={trackPos.paused ? "play" : "pause"}
              onClick={() => invoke("track_toggle").catch((e) => showNotice(String(e)))}
            >
              {trackPos.paused ? "▶" : "❚❚"}
            </span>
            <span
              className="tr-btn"
              title="stop and release the device"
              onClick={() => invoke("track_stop").catch(() => {})}
            >
              ■
            </span>
            <input
              type="range"
              className="tr-seek"
              min={0}
              max={trackSess.durationS || 0}
              step={0.1}
              value={Math.min(trackPos.posS, trackSess.durationS || 0)}
              onChange={(e) => invoke("track_seek", { seconds: +e.target.value }).catch(() => {})}
            />
            <span className="mono dim-sm">{`${fmtTime(trackPos.posS)} / ${fmtTime(trackSess.durationS)}`}</span>
            {trackSess.mode === "bypass" ? (
              trackSess.exclusive ? (
                <span
                  className="mono dim-sm tr-mode ok-text"
                  title={`Curation: the track itself — exclusive device, no EQ, level ${(trackSess.gainDb ?? 0).toFixed(1)} dB toward the reference. Other apps' audio pauses; your amp knob is the volume.`}
                >
                  bypass · the track itself
                </span>
              ) : (
                <span
                  className="mono dim-sm tr-mode warn-text"
                  title="The device refused exclusive mode, so this plays on the shared path — Equalizer APO still applies your EQ. Not a true bypass."
                >
                  bypass unavailable · via APO
                </span>
              )
            ) : (
              <span
                className="mono dim-sm tr-mode"
                title="A regular player: the normal shared path — your EQ and the level-matched A/B apply exactly as everywhere else."
              >
                through your EQ
              </span>
            )}
          </div>
        )}
        {abHotkey && <span className="mono dim-sm">{fmtCombo(abHotkey)}</span>}
        {settings?.levelMatching === false ? (
          <span
            className="matched mono unmatched"
            title="Level matching is off (Settings → Honesty) — the louder side reliably sounds better."
          >
            <span className="dot bad" />
            unmatched — louder side wins
          </span>
        ) : !ab.matched ? (
          <span
            className="matched mono unmatched"
            title="This preset boosts so much in total that Fletcher can't bring it down to Flat's loudness, so this comparison is louder-vs-quieter. Reduce the biggest boosts to make it matchable."
          >
            <span className="dot bad" />
            unmatched — boosts too large to level
          </span>
        ) : ab.shortfallDb > 0.05 ? (
          <span
            className="matched mono"
            title={`This preset can't reach your reference loudness without clipping, so both sides play ${ab.shortfallDb.toFixed(1)} dB quieter than the reference. They're still matched to each other.${
              settings ? ` To compare at the reference level, set Reference loudness in Settings to ${fmtGain(Math.round((settings.referenceDb - ab.shortfallDb) * 10) / 10)} dB or lower.` : ""
            } ${ab.measured ? MEASURED_NOTE : LEVEL_ESTIMATE_NOTE}`}
          >
            <span className="dot" />
            {`matched (${ab.measured ? "measured on this song" : "estimate"}) · ${ab.shortfallDb.toFixed(1)} dB below reference`}
          </span>
        ) : (
          <span
            className="matched mono"
            title={`Both sides set to the same loudness. ${ab.measured ? MEASURED_NOTE : LEVEL_ESTIMATE_NOTE}`}
          >
            <span className="dot" />
            {ab.measured ? "matched (measured on this song)" : "matched (estimate)"}
          </span>
        )}
        <span className="spacer" />
      </footer>
    </div>
  );
}
