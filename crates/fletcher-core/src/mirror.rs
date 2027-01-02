//! L+R editing of a split preset (ADR-0026): whatever you do to one ear's
//! chain, the other ear's response moves by the same amount.
//!
//! Given the edited ear's chain at the start of a gesture (`base`), its chain
//! now (`now`), and the other ear's chain at the start (`other`), `mirror`
//! returns the other ear's new chain. Recomputed from the same start on every
//! step of a gesture, so a drag is live and never piles up.
//!
//! The edit is read as a list of changes to filters (added, removed, changed),
//! and each is done to the other ear's *partner*: the filter of the same type,
//! frequency and Q (gain and on/off may differ). Not the Q alone: with another
//! Q, the same delta moves the peak centers alike but not the skirts (about
//! 16% of the step for Q 1 against 1.4), so a different Q is a different
//! filter (owner, 2027-01-01).
//! - Changed, with an identical partner: the partner changes the same way.
//! - Changed, with a partner at another gain: it's read as the shared filter
//!   plus the other ear's correction. A gain change or on/off moves its heard
//!   gain by the same amount (within 0.06 dB, tested); a move, a new Q or a
//!   new type moves the shared part and leaves the correction where it was,
//!   as a filter of its own.
//! - Changed, no partner: the other ear gets the new filter plus the inverse
//!   of the old one, so its response moves by exactly the same amount.
//! - Removed: the partner goes; with no partner, the other ear gets the
//!   filter's inverse (removing its effect there too).
//! - Added: the same filter goes on the other ear, unless that ear holds its
//!   exact inverse, which then cancels (both go).
//!
//! Only peaks and shelves have an inverse (the same filter, gain negated,
//! cancels it exactly: tested below). Removing or changing a one-sided
//! high-pass, low-pass, band-pass, notch or all-pass can't be mirrored: that's
//! refused, never approximated.

use crate::config::{ChainFilter, FilterKind};

/// Why an edit couldn't be mirrored.
#[derive(Debug, Clone, PartialEq)]
pub enum MirrorError {
    /// This filter has no partner on the other ear and no inverse.
    NoInverse(FilterKind),
}

/// The same filter with its gain negated cancels it exactly: peaks and shelves.
pub fn invertible(kind: FilterKind) -> bool {
    use FilterKind::*;
    matches!(
        kind,
        Peaking | LowShelf | HighShelf | LowShelfC | HighShelfC
    )
}

fn inverse(f: &ChainFilter) -> ChainFilter {
    ChainFilter {
        gain_db: -f.gain_db,
        ..*f
    }
}

/// Whether a filter changes the sound at all: off, or a peak or shelf at 0 dB,
/// doesn't (a high-pass always does, whatever its gain field says).
fn audible(f: &ChainFilter) -> bool {
    f.enabled && !(invertible(f.kind) && f.gain_db == 0.0)
}

fn same_freq(a: f64, b: f64) -> bool {
    (a - b).abs() <= 1e-6 * a.abs().max(b.abs()).max(1.0)
}

/// Same type, frequency and Q: the same filter, perhaps at another gain.
fn partners(a: &ChainFilter, b: &ChainFilter) -> bool {
    a.kind == b.kind && same_freq(a.fc_hz, b.fc_hz) && (a.q - b.q).abs() < 1e-6
}

/// Partners that also match in gain (a gain field a high-pass doesn't use
/// doesn't count) and on/off.
fn identical(a: &ChainFilter, b: &ChainFilter) -> bool {
    partners(a, b)
        && (!invertible(a.kind) || (a.gain_db - b.gain_db).abs() < 1e-9)
        && a.enabled == b.enabled
}

/// A peak's or shelf's gain as heard: nothing while it's off.
fn heard_gain(f: &ChainFilter) -> f64 {
    if f.enabled { f.gain_db } else { 0.0 }
}

/// Rounded as the editor rounds (Hz to 1 below 100 Hz, else whole; dB to 0.1;
/// Q to 0.01), so a moved partner stays matchable by frequency.
fn round_like_editor(mut f: ChainFilter) -> ChainFilter {
    let r = |v: f64, d: i32| (v * 10f64.powi(d)).round() / 10f64.powi(d);
    f.fc_hz = r(
        f.fc_hz.clamp(10.0, 24000.0),
        if f.fc_hz < 100.0 { 1 } else { 0 },
    );
    f.gain_db = r(f.gain_db.clamp(-30.0, 30.0), 1);
    f.q = r(f.q.clamp(0.05, 50.0), 2);
    f
}

enum Change {
    Changed(ChainFilter, ChainFilter),
    Removed(ChainFilter),
    Added(ChainFilter),
}

/// What the edit did to this ear: a longest-common-subsequence alignment on
/// identical filters, then, between two kept filters, whatever was replaced
/// in place pairs up as changed (in order); the rest were added or removed.
/// So a drag reads as a change, and a delete plus an add elsewhere never
/// passes for one.
fn changes(base: &[ChainFilter], now: &[ChainFilter]) -> Vec<Change> {
    let (n, m) = (base.len(), now.len());
    let mut lcs = vec![vec![0usize; m + 1]; n + 1];
    for i in (0..n).rev() {
        for j in (0..m).rev() {
            lcs[i][j] = if base[i] == now[j] {
                lcs[i + 1][j + 1] + 1
            } else {
                lcs[i + 1][j].max(lcs[i][j + 1])
            };
        }
    }
    let mut out = Vec::new();
    let (mut gone, mut new): (Vec<ChainFilter>, Vec<ChainFilter>) = (Vec::new(), Vec::new());
    let flush = |gone: &mut Vec<ChainFilter>, new: &mut Vec<ChainFilter>, out: &mut Vec<Change>| {
        let k = gone.len().min(new.len());
        for (a, b) in gone.iter().zip(new.iter()).take(k) {
            out.push(Change::Changed(*a, *b));
        }
        out.extend(gone.drain(..).skip(k).map(Change::Removed));
        out.extend(new.drain(..).skip(k).map(Change::Added));
    };
    let (mut i, mut j) = (0, 0);
    while i < n || j < m {
        if i < n && j < m && base[i] == now[j] {
            flush(&mut gone, &mut new, &mut out);
            i += 1;
            j += 1;
        } else if j < m && (i == n || lcs[i][j + 1] >= lcs[i + 1][j]) {
            new.push(now[j]);
            j += 1;
        } else {
            gone.push(base[i]);
            i += 1;
        }
    }
    flush(&mut gone, &mut new, &mut out);
    out
}

/// The other ear's chain after the edit `base` → `now` on this ear, mirrored.
pub fn mirror(
    base: &[ChainFilter],
    now: &[ChainFilter],
    other: &[ChainFilter],
) -> Result<Vec<ChainFilter>, MirrorError> {
    // (filter, already used by this edit)
    let mut out: Vec<(ChainFilter, bool)> = other.iter().map(|f| (*f, false)).collect();
    let find = |out: &[(ChainFilter, bool)], a: &ChainFilter| {
        out.iter()
            .position(|(f, used)| !used && identical(f, a))
            .or_else(|| out.iter().position(|(f, used)| !used && partners(f, a)))
    };
    let remove = |out: &mut Vec<(ChainFilter, bool)>, a: &ChainFilter| -> Result<(), MirrorError> {
        if let Some(i) = find(out, a) {
            out.remove(i);
        } else if audible(a) {
            // No partner: take its effect out of this ear too.
            if !invertible(a.kind) {
                return Err(MirrorError::NoInverse(a.kind));
            }
            add(out, &inverse(a));
        }
        Ok(())
    };
    fn add(out: &mut Vec<(ChainFilter, bool)>, n: &ChainFilter) {
        // Landing on its own exact inverse: the two cancel.
        if n.enabled
            && invertible(n.kind)
            && let Some(i) = out
                .iter()
                .position(|(f, used)| !used && f.enabled && identical(f, &inverse(n)))
        {
            out.remove(i);
            return;
        }
        out.push((*n, true));
    }
    for change in changes(base, now) {
        match change {
            Change::Added(n) => add(&mut out, &n),
            Change::Removed(a) => remove(&mut out, &a)?,
            Change::Changed(a, n) => match find(&out, &a) {
                Some(i) if identical(&out[i].0, &a) => out[i] = (n, true),
                Some(i) => {
                    // Same type, frequency and Q, another gain or on/off: the
                    // partner is the shared filter plus this ear's correction.
                    let p = out[i].0;
                    if !invertible(a.kind) {
                        // A high-pass and its partner differ only in on/off;
                        // nothing undoes the one that's on.
                        return Err(MirrorError::NoInverse(a.kind));
                    }
                    let correction = heard_gain(&p) - heard_gain(&a);
                    let same_shape =
                        n.kind == a.kind && same_freq(n.fc_hz, a.fc_hz) && (n.q - a.q).abs() < 1e-6;
                    if same_shape {
                        // A gain change or on/off: the partner's heard gain
                        // moves by the same amount (within 0.06 dB, tested).
                        let gain = heard_gain(&p) + heard_gain(&n) - heard_gain(&a);
                        out[i] = (
                            round_like_editor(ChainFilter {
                                enabled: true,
                                gain_db: gain,
                                ..p
                            }),
                            true,
                        );
                    } else {
                        // Moved, reshaped or retyped: the shared part goes with
                        // it, the correction stays where it was.
                        out[i] = (n, true);
                        if correction.abs() >= 0.05 {
                            let kept = round_like_editor(ChainFilter {
                                enabled: true,
                                gain_db: correction,
                                ..a
                            });
                            out.push((kept, true));
                        }
                    }
                }
                None => {
                    remove(&mut out, &a)?;
                    add(&mut out, &n);
                }
            },
        }
    }
    Ok(out.into_iter().map(|(f, _)| f).collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::dsp::{FilterSpec, chain_response_db};
    use FilterKind::*;

    fn f(kind: FilterKind, fc: f64, gain: f64, q: f64) -> ChainFilter {
        ChainFilter {
            enabled: true,
            kind,
            fc_hz: fc,
            gain_db: gain,
            q,
        }
    }

    fn freqs() -> Vec<f64> {
        (0..300)
            .map(|i| 20.0 * 1000f64.powf(i as f64 / 299.0))
            .collect()
    }

    fn response(chain: &[ChainFilter]) -> Vec<f64> {
        let specs: Vec<FilterSpec> = chain
            .iter()
            .filter(|c| c.enabled)
            .map(|c| FilterSpec {
                kind: c.kind,
                fc_hz: c.fc_hz,
                gain_db: c.gain_db,
                q: c.q,
            })
            .collect();
        chain_response_db(&specs, 0.0, 48000.0, &freqs())
    }

    /// The point of L+R: the other ear's response moves by the edited ear's
    /// change, everywhere (to `tol` dB).
    fn assert_same_move(
        base: &[ChainFilter],
        now: &[ChainFilter],
        other: &[ChainFilter],
        tol: f64,
    ) {
        let after = mirror(base, now, other).expect("mirrors");
        let (b, n, o, a) = (
            response(base),
            response(now),
            response(other),
            response(&after),
        );
        for k in 0..b.len() {
            let want = n[k] - b[k];
            let got = a[k] - o[k];
            assert!(
                (want - got).abs() <= tol,
                "at {:.0} Hz: moved {got:.3} dB, wanted {want:.3}",
                freqs()[k]
            );
        }
    }

    #[test]
    fn peaks_and_shelves_are_cancelled_by_their_inverse() {
        for kind in [Peaking, LowShelf, HighShelf, LowShelfC, HighShelfC] {
            for (fc, g, q) in [(80.0, 6.0, 0.7), (3000.0, -4.5, 2.0), (9000.0, 9.0, 0.5)] {
                let a = f(kind, fc, g, q);
                let sum = response(&[a, inverse(&a)]);
                assert!(
                    sum.iter().all(|d| d.abs() < 1e-6),
                    "{kind:?} {fc} {g} {q}: {:?}",
                    sum.iter().fold(0f64, |m, d| m.max(d.abs()))
                );
            }
        }
        assert!(!invertible(HighPass) && !invertible(Notch) && !invertible(BandPass));
    }

    #[test]
    fn identical_ears_stay_identical() {
        let both = vec![f(LowShelf, 105.0, 4.0, 0.7), f(Peaking, 3000.0, -3.0, 2.0)];
        // Drag the peak.
        let now = vec![both[0], f(Peaking, 3400.0, -1.5, 2.6)];
        assert_eq!(mirror(&both, &now, &both).unwrap(), now);
        // Add a filter, delete one.
        let added = vec![both[0], both[1], f(HighShelf, 10000.0, 2.0, 0.7)];
        assert_eq!(mirror(&both, &added, &both).unwrap(), added);
        let deleted = vec![both[1]];
        assert_eq!(mirror(&both, &deleted, &both).unwrap(), deleted);
    }

    #[test]
    fn a_partner_gets_the_same_delta_and_keeps_its_offset() {
        // Same Q, different gain: +1 dB on both moves the responses alike
        // (a peak's shape barely depends on its gain).
        let left = vec![f(Peaking, 3000.0, 2.0, 1.0)];
        let right = vec![f(Peaking, 3000.0, 9.0, 1.0)];
        let now = vec![f(Peaking, 3000.0, 3.0, 1.0)]; // +1 dB
        assert_eq!(
            mirror(&left, &now, &right).unwrap(),
            vec![f(Peaking, 3000.0, 10.0, 1.0)]
        );
        assert_same_move(&left, &now, &right, 0.06);
    }

    #[test]
    fn moving_a_partner_leaves_the_other_ears_correction_in_place() {
        // Left +2 dB, right +3 dB at 3 kHz: the right's extra +1 dB is its
        // correction. Moving the peak to 4 kHz in L+R moves the shared +2 dB
        // and leaves +1 dB at 3 kHz on the right.
        let left = vec![f(Peaking, 3000.0, 2.0, 1.0)];
        let right = vec![f(Peaking, 3000.0, 3.0, 1.0)];
        let now = vec![f(Peaking, 4000.0, 2.0, 1.0)];
        let after = mirror(&left, &now, &right).unwrap();
        assert_eq!(after, vec![now[0], f(Peaking, 3000.0, 1.0, 1.0)]);
        assert_same_move(&left, &now, &right, 0.06);
        // A new Q does the same.
        let wider = vec![f(Peaking, 3000.0, 2.0, 0.6)];
        assert_same_move(&left, &wider, &right, 0.06);
    }

    #[test]
    fn switching_off_a_partner_keeps_the_other_ears_correction_playing() {
        let left = vec![f(Peaking, 3000.0, 2.0, 1.0)];
        let right = vec![f(Peaking, 3000.0, 3.0, 1.0)];
        let off = vec![ChainFilter {
            enabled: false,
            ..left[0]
        }];
        let after = mirror(&left, &off, &right).unwrap();
        assert_eq!(after, vec![f(Peaking, 3000.0, 1.0, 1.0)]);
        assert_same_move(&left, &off, &right, 0.06);
    }

    #[test]
    fn another_q_is_another_filter_so_the_move_is_exact() {
        // Same type and frequency, different Q: not a partner. The other ear
        // gets the new filter and the old one's inverse, so its response
        // moves by exactly the same amount (the delta would miss the skirts).
        let left = vec![f(Peaking, 3000.0, 2.0, 1.0)];
        let right = vec![f(Peaking, 3000.0, 3.0, 1.4)];
        let now = vec![f(Peaking, 3000.0, 3.0, 1.0)];
        let after = mirror(&left, &now, &right).unwrap();
        assert_eq!(after.len(), 3);
        assert_eq!(after[0], right[0]);
        assert_same_move(&left, &now, &right, 1e-6);
    }

    #[test]
    fn deleting_a_one_sided_filter_takes_its_effect_out_of_the_other_ear() {
        // The owner's example: a shelf on the left, the right flat, delete in L+R.
        let left = vec![f(LowShelf, 105.0, 6.0, 0.7)];
        let right: Vec<ChainFilter> = vec![];
        let after = mirror(&left, &[], &right).unwrap();
        assert_eq!(after, vec![f(LowShelf, 105.0, -6.0, 0.7)]);
        assert_same_move(&left, &[], &right, 1e-6);
    }

    #[test]
    fn changing_a_one_sided_filter_moves_the_other_ear_exactly() {
        let left = vec![f(Peaking, 2000.0, 4.0, 2.0)];
        let right = vec![f(Peaking, 500.0, -2.0, 1.0)];
        let now = vec![f(Peaking, 2500.0, 1.0, 3.0)];
        assert_same_move(&left, &now, &right, 1e-6);
    }

    #[test]
    fn create_then_delete_leaves_nothing_behind() {
        let left = vec![f(Peaking, 1000.0, 1.0, 1.0)];
        let right = vec![f(Peaking, 1000.0, 1.0, 1.0)];
        // Delete a left-only shelf: the right gets its inverse...
        let l0 = vec![left[0], f(LowShelf, 100.0, 5.0, 0.7)];
        let r1 = mirror(&l0, &left, &right).unwrap();
        assert_eq!(r1.len(), 2);
        // ...and adding it back cancels that inverse.
        assert_eq!(mirror(&left, &l0, &r1).unwrap(), right);
    }

    #[test]
    fn a_one_sided_high_pass_cant_be_mirrored_away() {
        let left = vec![f(HighPass, 30.0, 0.0, 0.71)];
        assert_eq!(
            mirror(&left, &[], &[]),
            Err(MirrorError::NoInverse(HighPass))
        );
        // With a partner it's fine, and adding one is always fine.
        assert_eq!(mirror(&left, &[], &left).unwrap(), vec![]);
        assert_eq!(mirror(&[], &left, &[]).unwrap(), left);
    }

    #[test]
    fn on_off_follows_and_a_silent_filter_needs_no_inverse() {
        let on = vec![f(Peaking, 3000.0, 3.0, 1.0)];
        let off = vec![ChainFilter {
            enabled: false,
            ..on[0]
        }];
        // With a partner: it switches too.
        assert_eq!(mirror(&on, &off, &on).unwrap(), off);
        // Without one: switching off removes its effect (an inverse)...
        assert_same_move(&on, &off, &[], 1e-6);
        // ...and deleting one that's already off changes nothing.
        assert_eq!(mirror(&off, &[], &[]).unwrap(), vec![]);
    }

    #[test]
    fn several_filters_each_find_their_own_partner() {
        let left = vec![f(Peaking, 1000.0, 2.0, 1.0), f(Peaking, 1000.0, 2.0, 1.0)];
        let right = vec![f(Peaking, 1000.0, 2.0, 1.0), f(Peaking, 1000.0, 2.0, 1.0)];
        let now = vec![f(Peaking, 1000.0, 3.0, 1.0), f(Peaking, 1000.0, 3.0, 1.0)];
        assert_eq!(mirror(&left, &now, &right).unwrap(), now);
    }

    #[test]
    fn a_delete_and_an_add_elsewhere_are_not_a_change() {
        // Same count before and after, but B went and D came: the other ear
        // loses B's partner and gains D, nothing else moves.
        let a = f(Peaking, 100.0, 2.0, 1.0);
        let b = f(Peaking, 1000.0, 3.0, 1.0);
        let c = f(Peaking, 5000.0, -2.0, 1.0);
        let d = f(HighShelf, 10000.0, 1.5, 0.7);
        let base = vec![a, b, c];
        let now = vec![a, c, d];
        assert_eq!(mirror(&base, &now, &base).unwrap(), now);
    }

    #[test]
    fn a_duplicate_doubles_on_both_ears() {
        let left = vec![f(Peaking, 1000.0, 2.0, 1.0)];
        let right = vec![f(Peaking, 1000.0, 4.0, 1.0)];
        let now = vec![left[0], left[0]];
        assert_same_move(&left, &now, &right, 1e-6);
    }
}
