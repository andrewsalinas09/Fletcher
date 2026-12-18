# ADR-0025 · Hearing a frequency on the EQ page

- **Status:** Accepted (2026-12-18). GitHub issue #16 ("the ability to hear the frequency on the EQ page … the same logic from the Clip Studio page as though it's a cursor"). Owner, after the options: Clip Studio's held C, equal loudness, Clip Studio's I / O for a sweep with Esc clearing it, sine or noise as a setting in the EQ view, and a hint for the keys on mouse-over. After trying it: Esc removes the cursor, no hint on the graph (the keys live in the settings), a straight line.

## Decision

A tone you steer with the cursor, played through your EQ:

| Key / gesture (EQ page, cursor on the graph) | Does |
|---|---|
| Hold C | Play the frequency under the cursor; move to glide it; let go to stop |
| Space while holding C | Lock the tone on at that frequency: let go of C and edit with your hands free; the readout says "locked" and its dot keeps riding the curve as you change it |
| C again (while locked) | Plays at the cursor while held and lets the lock go: letting go is silence |
| Click while holding C | Add a narrow peak (Q 4, 0 dB, selected) right there, ready for ↓ |
| I / O | Mark the start / end of a sweep (one mark alone runs to 20 Hz or 20 kHz) |
| Space (with a sweep marked, C not held) | Play / stop the sweep, back and forth between the marks; a sweep replaces a lock |
| Esc | Stop the tone, remove its cursor and the sweep (and clear the selection, as before) |
| Alt+X | Clear the sweep |

- **It plays on the shared path, so Equalizer APO applies your EQ to it.** What you hear is your headphones plus your EQ at that frequency: the classic "sweep a sine by ear" way to find resonances and check a filter. Side B (Flat) plays it flat, which is honest.
- **The keys are Clip Studio's**: C is its "cursor is the playhead" key, I / O its in and out, Esc and Alt+X clear. Learned once, they mean the same thing in both rooms.
- **Sound** (EQ view ⚙ › LISTEN): a sine (finds narrow peaks) or a third of an octave of pink noise (better for judging whether a region is too loud; pure tones in headphones are unreliable for loudness). The noise is matched to the sine's RMS.
- **Equal loudness, on by default**: the tone is leveled along the ISO 226:2003 contour at 70 phon (about headphone listening level), so a flat system would sound even across a sweep and a bump you hear is your gear plus your EQ. It's an average listener measured with loudspeakers in a free field, not your ears and not headphones, and the setting's description says so (no claims: it's a guide for spotting bumps). Source: docs/research/iso-226-equal-loudness.md.
- **Level**: −46 / −40 / −34 (default) / −28 dBFS at 1 kHz, through Windows volume. The contour's bass boost stops at the generator cap (−12 dBFS peak; a third lower for noise, whose peaks run about three times its RMS); where it stops, the readout says "capped" rather than pretending.
- **Sweep speed**: ½, 1 (default) or 2 octaves a second, on a log scale.
- **Nothing jumps** (TB-20): the frequency glides in log steps (25 ms), the level glides (10 ms), and the tone opens and closes on a 20 ms raised cosine. The stream skips the player's 300 ms opening ramp, which would swallow a short press, because the tone ramps itself (`play_ramped`).
- **What you see**: a straight, light vertical line (a wavy one was tried and dropped: busy); a pulsing dot riding the curve at that frequency; a readout `2.84k Hz · +3.1 dB · F7 -12¢` (the note and cents only with LISTEN › Note name, off by default: owner, after trying it; it helps when hunting a resonance you can whistle). It follows the audio's glide and fades with it. The sweep's marks are Clip Studio's (shaded span, edge lines, grips, IN / OUT and its width in octaves), in neutral ink rather than the boost orange, because on this graph orange means a boost. Reduced motion turns off the pulse.
- **The keys are behind a circled ? beside the EQ view's LISTEN label** (a hover tooltip, `HelpTip` in controls.tsx, which works in the pop-out window too), not on the graph: a hint over the graph was tried and dropped (the graph stays clean).
- **The lock** (owner's idea, after trying it): Space with C held means lock, always; Space without C keeps meaning the sweep, so they never collide. Clicking the graph while locked is an ordinary click (adding a filter stays tied to physically holding C). A lock survives switching to another window, because you asked for it; it still stops on Esc, when the window hides and when you leave the EQ page, so it never plays out of sight.
- **It stops** on Esc, when C is released, the cursor leaves the graph, the window loses focus (a key-up that never arrives can't leave it stuck), the window hides, or you leave the EQ page. The stream lets go of the device after five silent seconds.
- **It shares the one aux slot** with the generator preview and the reference noise, so a track starting, a blind test or the hearing profile stops it, and it refuses to start during a test or the profile. A Clip Studio track playing through the EQ pauses; one playing in bypass holds the output exclusively, so the tone refuses and says why.
- **Pop-outs (rule 10)**: the LISTEN settings are in the EQ view panel, popover and window alike. The tone itself lives on the EQ graph, which no satellite draws.

## Consequences

- An EQ page you can listen to: find it by ear, fix it with a click and the arrows, hear the fix while still holding C.
- `fletcher-core` gains `iso226` (the contours) and `probe` (the tone source; tested: gate, glide, pitch, sweep bounds, cap, noise level, idle release).
- Not now: a per-ear tone (left only / right only), the hearing profile's own contour in place of ISO 226, a phon setting.
- TB-70 holds the cases.
