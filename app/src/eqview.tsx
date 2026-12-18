// The EQ page's view settings (⚙): filter order, ears, and the ghosts behind
// the curve, as a layer list (design A, 2026-11-04). One component, used in the
// popover and in its own window, through the satellite scaffold (satellite.ts:
// main owns the state, the window sends commands; Q-20, rule 10).
// Redesigning the panel means touching this file.
import { invoke } from "@tauri-apps/api/core";
import { useEffect, useState } from "react";
import { HelpTip } from "./controls";
import { useSatellite } from "./satellite";
import { TargetPicker, type GhostPrefs, type TargetLibrary } from "./targets";
import { LISTEN_LEVELS, LISTEN_RATES, type ListenPrefs } from "./probe";

export type EarView = "left" | "right" | "both" | "split";
export type Ordering = "freq" | "importance" | "file";

/** Everything the panel shows, as main sees it. */
export type EqViewState = {
  ordering: Ordering;
  earView: EarView;
  /** Settings › EARS › Edit each ear separately. */
  perEar: boolean;
  /** The active preset's ears differ, so they can be joined. */
  canJoin: boolean;
  otherEar: boolean;
  ghosts: GhostPrefs;
  /** The current output's headphone ("Sennheiser HD 650 · oratory1990"). */
  headphone: string | null;
  measurementError: string | null;
  targetError: string | null;
  hasBounds: boolean;
  deviceName: string | null;
  /** The listening tone (ADR-0025). */
  listen: ListenPrefs;
};

export type EqViewCmd =
  | { type: "ordering"; v: Ordering }
  | { type: "earView"; v: EarView }
  | { type: "otherEar"; on: boolean }
  | { type: "ghosts"; prefs: GhostPrefs }
  | { type: "join"; keep: "left" | "right" }
  | { type: "openDevice" }
  | { type: "listen"; prefs: ListenPrefs };

const ORDERINGS: [Ordering, string][] = [
  ["freq", "Frequency"],
  ["importance", "Importance"],
  ["file", "File"],
];
const EAR_VIEWS: [EarView, string][] = [
  ["left", "Left"],
  ["right", "Right"],
  ["both", "Both"],
  ["split", "Split"],
];
const SMOOTHINGS: [string, string][] = [
  ["none", "none"],
  ["1/24", "1/24"],
  ["1/12", "1/12"],
  ["1/6", "1/6"],
  ["1/3", "1/3"],
  ["erb", "ERB"],
];

const SOUNDS: ["sine" | "noise", string][] = [
  ["sine", "Sine"],
  ["noise", "Noise"],
];
const LEVELS: [string, string][] = LISTEN_LEVELS.map((l) => [String(l), `${l} dB`]);
const RATES: [string, string][] = LISTEN_RATES.map((r) => [String(r), `${r === 0.5 ? "½" : r} oct/s`]);

/** A ghost's swatch: the same line the graph draws for it. */
const Swatch = ({ cls }: { cls: string }) => (
  <svg width="22" height="10" className="ev-swatch">
    <line x1="1" x2="21" y1="5" y2="5" className={cls} />
  </svg>
);

function Switch({ on, enabled = true, onToggle }: { on: boolean; enabled?: boolean; onToggle: () => void }) {
  return (
    <div className={`switch ${on ? "on" : ""} ${enabled ? "" : "disabled"}`} onClick={() => enabled && onToggle()}>
      <div className="knob" />
    </div>
  );
}

function Seg<T extends string>({ opts, value, enabled = true, onPick }: { opts: [T, string][]; value: T; enabled?: boolean; onPick: (v: T) => void }) {
  return (
    <div className="seg seg-sm">
      {opts.map(([v, label]) => (
        <span
          key={v}
          className={`seg-opt ${enabled && value === v ? "on" : ""} ${enabled ? "" : "disabled"}`}
          onClick={() => enabled && onPick(v)}
        >
          {label}
        </span>
      ))}
    </div>
  );
}

export function EqViewPanel({
  st,
  send,
  library,
  onPopOut,
}: {
  st: EqViewState;
  send: (c: EqViewCmd) => void;
  library: TargetLibrary | null;
  /** Present in the popover; the window has no pop-out of its own. */
  onPopOut?: () => void;
}) {
  const [picking, setPicking] = useState(false);
  const g = st.ghosts;
  const set = (patch: Partial<GhostPrefs>) => send({ type: "ghosts", prefs: { ...g, ...patch } });
  const li = st.listen;
  const setLi = (patch: Partial<ListenPrefs>) => send({ type: "listen", prefs: { ...li, ...patch } });
  const hp = st.headphone;
  const layer = (swatch: string, name: string, detail: React.ReactNode, on: boolean, enabled: boolean, toggle: () => void, sub = false) => (
    <div className={`ev-layer ${on && enabled ? "" : "off"} ${sub ? "sub" : ""}`}>
      <Swatch cls={swatch} />
      <div className="ev-what">
        <b>{name}</b>
        {detail && <span className="dim-sm">{detail}</span>}
      </div>
      <Switch on={on && enabled} enabled={enabled} onToggle={toggle} />
    </div>
  );
  const noHp = (
    <>
      {`none on ${st.deviceName ?? "this output"} · `}
      <span className="link-like" onClick={() => send({ type: "openDevice" })}>
        set one…
      </span>
    </>
  );
  return (
    <div className="ev-panel">
      {onPopOut && (
        <div className="ev-head">
          <span className="mono lab-label">EQ VIEW</span>
          <span className="spacer" />
          <span className="ev-popout" title="Pop out into its own window" onClick={onPopOut}>
            ⧉
          </span>
        </div>
      )}
      <div className="ev-sect">
        <div className="ev-row">
          <span className="room-key">Filter order</span>
          <Seg opts={ORDERINGS} value={st.ordering} onPick={(v) => send({ type: "ordering", v })} />
        </div>
      </div>

      <div className="ev-sect">
        <span className="mono lab-label">EARS</span>
        <div className="ev-row">
          <span className="room-key">Show</span>
          <Seg opts={EAR_VIEWS} value={st.earView} enabled={st.perEar} onPick={(v) => send({ type: "earView", v })} />
        </div>
        {!st.perEar && <span className="dim-sm">Each ear's own EQ is off (Settings › EARS).</span>}
        {st.canJoin && (
          <div className="ev-row">
            <span className="room-key">Join ears</span>
            <div className="room-row">
              {(["left", "right"] as const).map((keep) => (
                <span
                  key={keep}
                  className="fe-btn mono"
                  title={`One chain for both ears: the ${keep} ear's, with its history. The other ear's chain and history are dropped.`}
                  onClick={() => send({ type: "join", keep })}
                >
                  keep {keep}
                </span>
              ))}
            </div>
          </div>
        )}
      </div>

      <div className="ev-sect">
        <span className="mono lab-label">CURVES</span>
        {layer("ev-eq-sw", "Your EQ", null, g.eq, true, () => set({ eq: !g.eq }))}
        {layer("ghost-other", "Other ear", null, st.otherEar, st.perEar, () => send({ type: "otherEar", on: !st.otherEar }))}
        {layer("ghost-meas", "Measurement", hp ?? noHp, g.measurement, !!hp, () => set({ measurement: !g.measurement }))}
        {st.measurementError && hp && <span className="dim-sm warn-text ev-indent">{st.measurementError}</span>}
        {layer("ghost-pred", "Measurement with your EQ", null, g.predicted, !!hp, () => set({ predicted: !g.predicted }))}
        <div className={`ev-layer ${g.target ? "" : "off"}`}>
          <Swatch cls="ghost-target" />
          <div className="ev-what ev-inline">
            <b>Target</b>
            <span className="ev-field" onClick={() => setPicking((p) => !p)}>
              <span className="t">{g.targetName ?? "choose a target"}</span>
              <span className="v">{picking ? "▲" : "▼"}</span>
            </span>
          </div>
          <Switch on={g.target} enabled={!!g.targetRef || g.target} onToggle={() => set({ target: !g.target })} />
        </div>
        {picking && (
          <div className="ev-pick">
            <TargetPicker
              value={g.targetRef}
              library={library}
              onPick={(i) => {
                set({ targetRef: i?.target ?? null, targetName: i?.name ?? null, target: !!i });
                setPicking(false);
              }}
            />
          </div>
        )}
        {st.targetError && g.target && <span className="dim-sm warn-text ev-indent">{st.targetError}</span>}
        {layer(
          "ghost-bounds-sw",
          "Bounds",
          st.hasBounds ? null : "none for this target",
          g.bounds,
          st.hasBounds && g.target,
          () => set({ bounds: !g.bounds }),
          true,
        )}
        <div className="ev-row">
          <span className="room-key">Smoothing</span>
          <Seg opts={SMOOTHINGS} value={g.smoothing} onPick={(v) => set({ smoothing: v })} />
        </div>
      </div>

      <div className="ev-sect">
        <span className="mono lab-label lab-label-help">
          LISTEN
          <HelpTip>
            <div className="t-title">Hear a frequency on the graph</div>
            <p>A tone through your EQ: what you hear is your headphones plus your EQ at that frequency.</p>
            <dl className="t-keylist">
              <dt>hold C</dt>
              <dd>play the frequency under the cursor</dd>
              <dt>click, C held</dt>
              <dd>add a filter there</dd>
              <dt>Space, C held</dt>
              <dd>lock the tone on; C again lets it go</dd>
              <dt>I / O</dt>
              <dd>mark a sweep; Space plays it</dd>
              <dt>Esc</dt>
              <dd>stop it all</dd>
            </dl>
            <p className="t-keys">Level is at 1 kHz, through your volume.</p>
          </HelpTip>
        </span>
        <div className="ev-row">
          <span className="room-key">Sound</span>
          <Seg opts={SOUNDS} value={li.sound} onPick={(v) => setLi({ sound: v })} />
        </div>
        <div className="ev-row">
          <span className="room-key" title="Levels the tone along the ISO 226 equal-loudness contour (70 phon), so a flat system would sound even across a sweep. An average listener in a free field: a guide for spotting bumps, not a measurement of your ears.">
            Equal loudness
          </span>
          <Switch on={li.loudness} onToggle={() => setLi({ loudness: !li.loudness })} />
        </div>
        <div className="ev-row">
          <span className="room-key" title="Show the nearest note and how far off it is (A4 = 440 Hz) in the tone's readout">
            Note name
          </span>
          <Switch on={li.note} onToggle={() => setLi({ note: !li.note })} />
        </div>
        <div className="ev-row">
          <span className="room-key">Level</span>
          <Seg opts={LEVELS} value={String(li.level)} onPick={(v) => setLi({ level: +v })} />
        </div>
        <div className="ev-row">
          <span className="room-key">Sweep</span>
          <Seg opts={RATES} value={String(li.rate)} onPick={(v) => setLi({ rate: +v })} />
        </div>
      </div>
    </div>
  );
}

/** The satellite channel the panel's window and main talk on (satellite.ts). */
export const EV_CHANNEL = "ev";

/** The panel in its own window. It loads the target library itself; the rest
 *  comes from the main window through the satellite scaffold. */
export function PopoutEqView() {
  const { state: st, send } = useSatellite<EqViewState, EqViewCmd>(EV_CHANNEL);
  const [library, setLibrary] = useState<TargetLibrary | null>(null);
  useEffect(() => {
    invoke<TargetLibrary>("targets").then(setLibrary).catch(() => {});
  }, [st?.ghosts.targetRef]);
  if (!st) return <div className="fe-window-empty dim">waiting for the main window…</div>;
  return (
    <div className="ev-window">
      <EqViewPanel st={st} library={library} send={send} />
    </div>
  );
}
