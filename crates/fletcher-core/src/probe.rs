//! The EQ page's listening tone (ADR-0025): a sine or a third-octave of pink
//! noise you steer with the cursor, or that sweeps between two frequencies.
//!
//! It plays through the shared path, so Equalizer APO applies your EQ to it:
//! what you hear is your headphones plus your EQ at that frequency. The UI
//! writes a `ProbeControl` (lock-free, any thread); the audio thread pulls a
//! `ProbeSource`. Nothing here ever jumps: the frequency glides in log steps,
//! the level glides, and the tone opens and closes on a 20 ms raised cosine
//! (TB-20). Amplitudes stay under the generator cap whatever is asked.

use crate::config::FilterKind;
use crate::dsp::{Biquad, BiquadState};
use crate::iso226;
use crate::playback::Source;
use crate::signal::{DEFAULT_AMP, MAX_AMP, Signal, SignalKind};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering::Relaxed};

/// The contour the tone is leveled along: about where headphone listening sits.
pub const PHON: f64 = 70.0;
/// Opening and closing time (s), raised cosine.
pub const GATE_S: f64 = 0.02;
/// Frequency glide time constant (s): fast enough to follow a hand, slow
/// enough that a jump across the graph is a swoop, not a click.
const GLIDE_S: f64 = 0.025;
/// Level glide time constant (s).
const LEVEL_S: f64 = 0.01;
/// Silent this long, the stream ends and the device is let go.
pub const IDLE_S: f64 = 5.0;
/// Per stage, two stages: together a third of an octave wide at −3 dB.
const NOISE_Q: f64 = 2.78;
/// Scales the filtered pink noise to the sine's RMS (measured: see the test
/// `noise_matches_the_sine_rms`).
const NOISE_NORM: f64 = 22.3;
/// Noise peaks run about three times its RMS: its cap sits that much lower,
/// so the clamp never clips it.
const NOISE_CAP: f64 = MAX_AMP / 3.0;
/// Coefficients and telemetry are refreshed every this many frames.
const BLOCK: u32 = 32;
pub const MIN_HZ: f64 = 10.0;
pub const MAX_HZ: f64 = 22000.0;
pub const LEVEL_MIN_DB: f64 = -60.0;
pub const LEVEL_MAX_DB: f64 = -20.0;

/// An f64 you can share between threads without a lock.
#[derive(Debug, Default)]
pub struct AtomicF64(AtomicU64);

impl AtomicF64 {
    pub fn new(v: f64) -> Self {
        AtomicF64(AtomicU64::new(v.to_bits()))
    }
    pub fn get(&self) -> f64 {
        f64::from_bits(self.0.load(Relaxed))
    }
    pub fn set(&self, v: f64) {
        self.0.store(v.to_bits(), Relaxed);
    }
}

/// What the UI asks for, and what is sounding (for the dot on the curve).
#[derive(Debug)]
pub struct ProbeControl {
    /// The cursor's frequency.
    pub hz: AtomicF64,
    /// C is held over the graph: play `hz`.
    pub held: AtomicBool,
    /// Sweep between `sweep_lo` and `sweep_hi` when not held.
    pub sweeping: AtomicBool,
    pub sweep_lo: AtomicF64,
    pub sweep_hi: AtomicF64,
    /// Octaves per second.
    pub sweep_rate: AtomicF64,
    /// Third-octave pink noise instead of a sine.
    pub noise: AtomicBool,
    /// Level along the equal-loudness contour (ISO 226, `PHON`).
    pub loudness: AtomicBool,
    /// dBFS at 1 kHz: the sine's peak, the noise's matching RMS.
    pub level_db: AtomicF64,
    // ---- written by the audio thread ----
    pub now_hz: AtomicF64,
    pub sounding: AtomicBool,
    /// The contour asked for more than the cap allows here.
    pub capped: AtomicBool,
}

impl Default for ProbeControl {
    fn default() -> Self {
        ProbeControl {
            hz: AtomicF64::new(1000.0),
            held: AtomicBool::new(false),
            sweeping: AtomicBool::new(false),
            sweep_lo: AtomicF64::new(20.0),
            sweep_hi: AtomicF64::new(20000.0),
            sweep_rate: AtomicF64::new(1.0),
            noise: AtomicBool::new(false),
            loudness: AtomicBool::new(true),
            level_db: AtomicF64::new(-34.0),
            now_hz: AtomicF64::new(1000.0),
            sounding: AtomicBool::new(false),
            capped: AtomicBool::new(false),
        }
    }
}

/// The amplitude asked for at `hz`, and whether the cap cut it.
pub fn amplitude(hz: f64, level_db: f64, loudness: bool, noise: bool) -> (f64, bool) {
    let lvl = level_db.clamp(LEVEL_MIN_DB, LEVEL_MAX_DB);
    let comp = if loudness {
        iso226::relative_db(hz, PHON)
    } else {
        0.0
    };
    let want = 10f64.powf((lvl + comp) / 20.0);
    let cap = if noise { NOISE_CAP } else { MAX_AMP };
    (want.min(cap), want > cap * 1.001)
}

pub struct ProbeSource {
    ctl: Arc<ProbeControl>,
    fs: f64,
    /// log2 of the frequency sounding now.
    lf: f64,
    phase: f64,
    /// Gate position 0..1 (the envelope is its raised cosine).
    gate: f64,
    gain: f64,
    gain_target: f64,
    sweep_lf: f64,
    sweep_dir: f64,
    was_sweeping: bool,
    pink: Signal,
    bp: Biquad,
    bp_state: [BiquadState; 2],
    block: u32,
    idle: u64,
}

impl ProbeSource {
    pub fn new(ctl: Arc<ProbeControl>) -> Self {
        let lf = ctl.hz.get().clamp(MIN_HZ, MAX_HZ).log2();
        ProbeSource {
            ctl,
            fs: 48000.0,
            lf,
            phase: 0.0,
            gate: 0.0,
            gain: 0.0,
            gain_target: 0.0,
            sweep_lf: lf,
            sweep_dir: 1.0,
            was_sweeping: false,
            pink: Signal::new(SignalKind::Pink, DEFAULT_AMP, 48000.0, 0x5EED),
            bp: Biquad::rbj(FilterKind::BandPass, 48000.0, 1000.0, 0.0, NOISE_Q),
            bp_state: [BiquadState::default(); 2],
            block: 0,
            idle: 0,
        }
    }

    fn top_hz(&self) -> f64 {
        MAX_HZ.min(self.fs * 0.45)
    }

    /// Where the frequency is headed this frame.
    fn target_lf(&mut self, held: bool) -> f64 {
        let c = &self.ctl;
        let sweeping = c.sweeping.load(Relaxed);
        if held {
            self.was_sweeping = false;
            return c.hz.get().clamp(MIN_HZ, self.top_hz()).log2();
        }
        if !sweeping {
            self.was_sweeping = false;
            return self.lf;
        }
        let a = c.sweep_lo.get().clamp(MIN_HZ, self.top_hz()).log2();
        let b = c.sweep_hi.get().clamp(MIN_HZ, self.top_hz()).log2();
        let (lo, hi) = if a <= b { (a, b) } else { (b, a) };
        if !self.was_sweeping {
            // A sweep starts at its low end, going up.
            self.was_sweeping = true;
            self.sweep_lf = lo;
            self.sweep_dir = 1.0;
        }
        if hi - lo > 1e-6 {
            self.sweep_lf += self.sweep_dir * c.sweep_rate.get().clamp(0.05, 8.0) / self.fs;
            if self.sweep_lf > hi {
                self.sweep_lf = hi - (self.sweep_lf - hi);
                self.sweep_dir = -1.0;
            } else if self.sweep_lf < lo {
                self.sweep_lf = lo + (lo - self.sweep_lf);
                self.sweep_dir = 1.0;
            }
        }
        self.sweep_lf = self.sweep_lf.clamp(lo, hi);
        self.sweep_lf
    }

    /// Once a block: filter, level and what the UI sees.
    fn refresh(&mut self) {
        let hz = self.lf.exp2();
        let c = &self.ctl;
        let noise = c.noise.load(Relaxed);
        let (amp, capped) = amplitude(hz, c.level_db.get(), c.loudness.load(Relaxed), noise);
        self.gain_target = amp;
        if noise {
            self.bp = Biquad::rbj(FilterKind::BandPass, self.fs, hz, 0.0, NOISE_Q);
        }
        c.now_hz.set(hz);
        c.capped.store(capped, Relaxed);
        c.sounding.store(self.gate > 0.0, Relaxed);
    }
}

impl Source for ProbeSource {
    fn set_rate(&mut self, fs: f64) {
        self.fs = fs;
        self.pink = Signal::new(SignalKind::Pink, DEFAULT_AMP, fs, 0x5EED);
        self.refresh();
        self.gain = self.gain_target;
    }

    fn fill(&mut self, buf: &mut [f64]) -> bool {
        let k_glide = 1.0 - (-1.0 / (GLIDE_S * self.fs)).exp();
        let k_level = 1.0 - (-1.0 / (LEVEL_S * self.fs)).exp();
        let step = 1.0 / (GATE_S * self.fs);
        let idle_max = (IDLE_S * self.fs) as u64;
        let mut alive = true;
        for frame in buf.as_chunks_mut::<2>().0 {
            if !alive {
                frame[0] = 0.0;
                frame[1] = 0.0;
                continue;
            }
            let held = self.ctl.held.load(Relaxed);
            let want = held || self.ctl.sweeping.load(Relaxed);
            let target = self.target_lf(held);
            if self.gate == 0.0 {
                // Opening from silence: start right there, don't glide in
                // from wherever the last tone stopped.
                self.lf = target;
                self.gain = self.gain_target;
            } else {
                self.lf += (target - self.lf) * k_glide;
            }
            self.gate = if want {
                (self.gate + step).min(1.0)
            } else {
                (self.gate - step).max(0.0)
            };
            if self.block == 0 {
                self.refresh();
                if self.gate == 0.0 {
                    self.gain = self.gain_target;
                }
            }
            self.block = (self.block + 1) % BLOCK;
            self.gain += (self.gain_target - self.gain) * k_level;

            let hz = self.lf.exp2();
            let raw = if self.ctl.noise.load(Relaxed) {
                let mut s = self.pink.next_sample() / DEFAULT_AMP;
                for st in self.bp_state.iter_mut() {
                    s = st.process(&self.bp, s);
                }
                s * NOISE_NORM
            } else {
                self.phase += std::f64::consts::TAU * hz / self.fs;
                if self.phase > std::f64::consts::TAU {
                    self.phase -= std::f64::consts::TAU;
                }
                self.phase.sin()
            };
            let env = 0.5 - 0.5 * (std::f64::consts::PI * self.gate).cos();
            let s = (raw * self.gain * env).clamp(-MAX_AMP, MAX_AMP);
            frame[0] = s;
            frame[1] = s;

            if want || self.gate > 0.0 {
                self.idle = 0;
            } else {
                self.idle += 1;
                if self.idle > idle_max {
                    self.ctl.sounding.store(false, Relaxed);
                    alive = false;
                }
            }
        }
        alive
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const FS: f64 = 48000.0;

    fn source() -> (Arc<ProbeControl>, ProbeSource) {
        let ctl = Arc::new(ProbeControl::default());
        let mut src = ProbeSource::new(ctl.clone());
        src.set_rate(FS);
        (ctl, src)
    }

    fn render(src: &mut ProbeSource, seconds: f64) -> Vec<f64> {
        let mut buf = vec![0.0; (seconds * FS) as usize * 2];
        src.fill(&mut buf);
        buf.chunks(2).map(|f| f[0]).collect()
    }

    fn rms(x: &[f64]) -> f64 {
        (x.iter().map(|v| v * v).sum::<f64>() / x.len() as f64).sqrt()
    }

    #[test]
    fn silent_until_held() {
        let (_ctl, mut src) = source();
        assert!(render(&mut src, 0.2).iter().all(|&s| s == 0.0));
    }

    #[test]
    fn opens_and_closes_on_the_gate_never_a_jump() {
        let (ctl, mut src) = source();
        ctl.loudness.store(false, Relaxed);
        ctl.held.store(true, Relaxed);
        let on = render(&mut src, 0.1);
        ctl.held.store(false, Relaxed);
        let off = render(&mut src, 0.1);
        let all: Vec<f64> = on.iter().chain(off.iter()).copied().collect();
        let (amp, _) = amplitude(1000.0, -34.0, false, false);
        // A 1 kHz sine moves at most 2π·f/fs·amp per sample; the gate adds
        // almost nothing. A click would be far bigger.
        let max_step = std::f64::consts::TAU * 1000.0 / FS * amp * 1.1;
        assert!(all.windows(2).all(|w| (w[1] - w[0]).abs() <= max_step));
        // The first millisecond is still near silent: it ramps.
        assert!(on[..48].iter().all(|s| s.abs() < amp * 0.03));
        // Fully closed after the gate time.
        assert!(off[(GATE_S * FS) as usize + 2..].iter().all(|&s| s == 0.0));
    }

    #[test]
    fn plays_the_frequency_asked() {
        let (ctl, mut src) = source();
        ctl.hz.set(440.0);
        ctl.held.store(true, Relaxed);
        let x = render(&mut src, 1.1);
        let x = &x[(0.1 * FS) as usize..];
        let crossings = x.windows(2).filter(|w| w[0] < 0.0 && w[1] >= 0.0).count();
        assert!((crossings as i64 - 440).abs() <= 1, "{crossings}");
    }

    #[test]
    fn glides_to_a_new_frequency_without_a_click() {
        let (ctl, mut src) = source();
        ctl.loudness.store(false, Relaxed);
        ctl.hz.set(100.0);
        ctl.held.store(true, Relaxed);
        render(&mut src, 0.1);
        ctl.hz.set(8000.0);
        let x = render(&mut src, 0.3);
        let (amp, _) = amplitude(1000.0, -34.0, false, false);
        let max_step = std::f64::consts::TAU * 8000.0 / FS * amp * 1.05;
        assert!(x.windows(2).all(|w| (w[1] - w[0]).abs() <= max_step));
        assert!((ctl.now_hz.get() - 8000.0).abs() < 10.0);
    }

    #[test]
    fn equal_loudness_raises_the_bass_and_respects_the_cap() {
        let (a1k, c1k) = amplitude(1000.0, -34.0, true, false);
        let (a100, _) = amplitude(100.0, -34.0, true, false);
        let (a20, c20) = amplitude(20.0, -34.0, true, false);
        assert!(!c1k);
        let up = 20.0 * (a100 / a1k).log10();
        assert!((up - iso226::relative_db(100.0, PHON)).abs() < 0.01, "{up}");
        assert!(c20 && a20 <= MAX_AMP);
        // Level is clamped too: nobody can ask for full scale.
        assert!(amplitude(1000.0, 0.0, false, false).0 <= 10f64.powf(LEVEL_MAX_DB / 20.0) + 1e-12);
    }

    #[test]
    fn sweeps_back_and_forth_inside_its_range() {
        let (ctl, mut src) = source();
        ctl.sweep_lo.set(200.0);
        ctl.sweep_hi.set(800.0);
        ctl.sweep_rate.set(4.0); // 2 octaves at 4 oct/s: half a second each way
        ctl.sweeping.store(true, Relaxed);
        let mut seen = Vec::new();
        for _ in 0..60 {
            render(&mut src, 0.025);
            seen.push(ctl.now_hz.get());
        }
        assert!(
            seen.iter().all(|&h| (199.0..=801.0).contains(&h)),
            "{seen:?}"
        );
        let top = seen
            .iter()
            .position(|&h| h > 700.0)
            .expect("reaches the top");
        assert!(seen[top..].iter().any(|&h| h < 250.0), "comes back down");
    }

    #[test]
    fn noise_matches_the_sine_rms() {
        for hz in [100.0, 1000.0, 8000.0] {
            let (ctl, mut src) = source();
            ctl.loudness.store(false, Relaxed);
            ctl.hz.set(hz);
            ctl.held.store(true, Relaxed);
            let sine = rms(&render(&mut src, 1.0)[(0.2 * FS) as usize..]);
            let (ctl, mut src) = source();
            ctl.loudness.store(false, Relaxed);
            ctl.noise.store(true, Relaxed);
            ctl.hz.set(hz);
            ctl.held.store(true, Relaxed);
            let noise = rms(&render(&mut src, 4.0)[(0.2 * FS) as usize..]);
            let db = 20.0 * (noise / sine).log10();
            assert!(
                db.abs() < 1.0,
                "{hz} Hz: noise is {db:+.2} dB from the sine"
            );
        }
    }

    #[test]
    fn lets_go_of_the_device_when_idle() {
        let (ctl, mut src) = source();
        ctl.held.store(true, Relaxed);
        render(&mut src, 0.05);
        ctl.held.store(false, Relaxed);
        let mut buf = vec![0.0; ((IDLE_S + 0.5) * FS) as usize * 2];
        assert!(!src.fill(&mut buf));
        assert!(!ctl.sounding.load(Relaxed));
    }
}
