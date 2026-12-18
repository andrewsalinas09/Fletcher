//! ISO 226:2003 equal-loudness contours (docs/research/iso-226-equal-loudness.md).
//!
//! The tone you hear on the EQ page can be leveled along a contour (ADR-0025):
//! a pure tone at the returned offset sounds as loud as the same tone at 1 kHz
//! to an average listener. An average, measured with loudspeakers in a free
//! field, so it's a reference for spotting bumps, never a claim about your ears.

/// The standard's 29 preferred frequencies (Hz) and its three parameters:
/// exponent of loudness perception `af`, magnitude of the linear transfer
/// function normalized at 1 kHz `lu` (dB), and hearing threshold `tf` (dB).
const F: [f64; 29] = [
    20.0, 25.0, 31.5, 40.0, 50.0, 63.0, 80.0, 100.0, 125.0, 160.0, 200.0, 250.0, 315.0, 400.0,
    500.0, 630.0, 800.0, 1000.0, 1250.0, 1600.0, 2000.0, 2500.0, 3150.0, 4000.0, 5000.0, 6300.0,
    8000.0, 10000.0, 12500.0,
];
const AF: [f64; 29] = [
    0.532, 0.506, 0.480, 0.455, 0.432, 0.409, 0.387, 0.367, 0.349, 0.330, 0.315, 0.301, 0.288,
    0.276, 0.267, 0.259, 0.253, 0.250, 0.246, 0.244, 0.243, 0.243, 0.243, 0.242, 0.242, 0.245,
    0.254, 0.271, 0.301,
];
const LU: [f64; 29] = [
    -31.6, -27.2, -23.0, -19.1, -15.9, -13.0, -10.3, -8.1, -6.2, -4.5, -3.1, -2.0, -1.1, -0.4, 0.0,
    0.3, 0.5, 0.0, -2.7, -4.1, -1.0, 1.7, 2.5, 1.2, -2.1, -7.1, -11.2, -10.7, -3.1,
];
const TF: [f64; 29] = [
    78.5, 68.7, 59.5, 51.1, 44.0, 37.5, 31.5, 26.5, 22.1, 17.9, 14.4, 11.4, 8.6, 6.2, 4.4, 3.0,
    2.2, 2.4, 3.5, 1.7, -1.3, -4.2, -6.0, -5.4, -1.5, 6.0, 12.6, 13.9, 12.3,
];
const I_1K: usize = 17;

/// Sound pressure level (dB SPL) of the contour `phon` at table point `i`
/// (the standard's formula, section 4.1).
fn spl_at(i: usize, phon: f64) -> f64 {
    let a = 4.47e-3 * (10f64.powf(0.025 * phon) - 1.15)
        + (0.4 * 10f64.powf((TF[i] + LU[i]) / 10.0 - 9.0)).powf(AF[i]);
    (10.0 / AF[i]) * a.log10() - LU[i] + 94.0
}

/// How much louder (dB) a tone at `hz` must be than one at 1 kHz to sound as
/// loud, on the `phon` contour. Interpolated in log frequency between the
/// standard's points; outside 20 Hz – 12.5 kHz (where it gives nothing) the
/// end values hold.
pub fn relative_db(hz: f64, phon: f64) -> f64 {
    let r1k = spl_at(I_1K, phon);
    if !hz.is_finite() || hz <= F[0] {
        return spl_at(0, phon) - r1k;
    }
    if hz >= F[28] {
        return spl_at(28, phon) - r1k;
    }
    let j = F.iter().position(|&f| f > hz).unwrap_or(28);
    let (f0, f1) = (F[j - 1], F[j]);
    let t = (hz / f0).ln() / (f1 / f0).ln();
    let (l0, l1) = (spl_at(j - 1, phon), spl_at(j, phon));
    l0 + t * (l1 - l0) - r1k
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_contour_passes_through_its_phon_at_1k() {
        for phon in [20.0, 40.0, 70.0, 90.0] {
            assert!((spl_at(I_1K, phon) - phon).abs() < 0.05, "{phon}");
            assert!(relative_db(1000.0, phon).abs() < 1e-9);
        }
    }

    #[test]
    fn known_points_of_the_70_phon_contour() {
        // ISO 226:2003 table values (70 phon), relative to 1 kHz.
        for (hz, want) in [(100.0, 15.6), (40.0, 29.8), (3150.0, -3.3), (10000.0, 12.5)] {
            let got = relative_db(hz, 70.0);
            assert!((got - want).abs() < 0.15, "{hz} Hz: {got:.2} vs {want}");
        }
    }

    #[test]
    fn interpolates_between_points_and_holds_at_the_ends() {
        let mid = relative_db(112.0, 70.0);
        assert!(mid < relative_db(100.0, 70.0) && mid > relative_db(125.0, 70.0));
        assert_eq!(relative_db(10.0, 70.0), relative_db(20.0, 70.0));
        assert_eq!(relative_db(20000.0, 70.0), relative_db(12500.0, 70.0));
    }
}
