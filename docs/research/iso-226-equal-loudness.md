# ISO 226:2003 equal-loudness contours

Used by the EQ page's listening tone (ADR-0025, `crates/fletcher-core/src/iso226.rs`).

## What it is

ISO 226:2003, *Acoustics — Normal equal-loudness-level contours*, gives, for pure tones from 20 Hz to 12.5 kHz, the sound pressure level that sounds as loud as a 1 kHz tone at a given loudness level (phon). The contours are averages over otologically normal listeners aged 18–25, binaural, frontal incidence in a free field (loudspeakers, not headphones). The 2003 edition replaced the 1987 one (which was largely Robinson–Dadson); a 2023 edition revised it slightly.

## What Fletcher uses

The standard's formula (section 4.1) with its table of 29 frequencies and three parameters per frequency, `af` (exponent of loudness perception), `Lu` (linear transfer magnitude normalized at 1 kHz, dB) and `Tf` (threshold of hearing, dB):

```
Af = 4.47e-3 · (10^(0.025·Ln) − 1.15) + (0.4 · 10^((Tf + Lu)/10 − 9))^af
Lp = (10/af) · log10(Af) − Lu + 94
```

Checks (the unit tests): each contour passes through its phon value at 1 kHz; at 70 phon, relative to 1 kHz, 100 Hz is +15.6 dB, 40 Hz +29.8 dB, 3.15 kHz −3.3 dB, 10 kHz +12.5 dB. Between table points Fletcher interpolates in log frequency; outside 20 Hz – 12.5 kHz, where the standard gives nothing, it holds the end values.

Relative to 1 kHz (dB), computed from the formula:

| Hz | 20 | 40 | 100 | 200 | 500 | 1k | 2k | 3.15k | 6.3k | 10k | 12.5k |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 40 phon | 59.8 | 42.6 | 24.4 | 13.4 | 3.0 | 0 | −0.8 | −4.4 | 5.8 | 14.3 | 11.5 |
| 70 phon | 44.3 | 29.8 | 15.6 | 7.9 | 1.5 | 0 | 0.3 | −3.3 | 6.6 | 12.5 | 7.0 |
| 80 phon | 39.0 | 25.3 | 12.5 | 5.9 | 0.9 | 0 | 0.6 | −2.9 | 6.8 | 11.7 | 5.4 |

## Limits, stated where the feature is

- An average ear, not yours (the spread between listeners is several dB, more at the extremes).
- Free field, frontal: the contours include the head and outer ear's own gain (the 3 kHz ear-canal resonance shows as the dip there). Headphones couple differently, so a headphone that "sounds even" on the leveled sweep is not thereby matched to any headphone target.
- The contour depends on loudness; Fletcher can't know your SPL, so it uses 70 phon, about headphone listening level. At quieter listening the real bass contour is steeper.

## Sources

- ISO 226:2003, Acoustics — Normal equal-loudness-level contours (table 1 and the formula in clause 4.1).
- Suzuki, Y. & Takeshima, H. (2004), "Equal-loudness-level contours for pure tones," J. Acoust. Soc. Am. 116(2), 918–933: the data behind the 2003 revision.
