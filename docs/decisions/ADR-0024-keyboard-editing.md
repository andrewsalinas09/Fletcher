# ADR-0024 · Editing filters from the keyboard

- **Status:** Accepted (2026-11-09). Asked for by a user ("can you add keyboard arrow controls for more precision?"). Owner, after the options: arrows plus Alt for Q, Shift coarse, Ctrl fine, the plain step about the smallest audible change, Tab / Shift+Tab and Delete, a burst as one undo step.

## Decision

On the EQ page, with one or more of your filters selected:

| Key | Does |
|---|---|
| ← → | Fc (the graph's x axis) |
| ↑ ↓ | Gain (the y axis) |
| Alt + ↑ ↓ | Q (no axis of its own, like the scroll wheel on a handle) |
| Shift + the above | Coarse step |
| Ctrl + the above | Fine step |
| Tab / Shift+Tab | Select the next / previous of your filters, by frequency (wraps) |
| Delete (or Backspace) | Delete the selection |

Steps, as plain / Shift / Ctrl:

| | Plain | Shift | Ctrl |
|---|---|---|---|
| Gain | 0.5 dB | 2 dB | 0.1 dB |
| Fc | 1/12 octave | 1/3 octave | 1/48 octave |
| Q | ×1.12 | ×1.5 | ×1.02 |

- **Plain is about the smallest audible change** (about 0.5 dB for a broad change; the wheel's Q factor); **Ctrl is the shown precision** (0.1 dB, about 1 Hz at 60 Hz and 14 Hz at 1 kHz, Q to 0.01). A step that rounds back to the same shown value moves by the last digit instead, so Ctrl never stalls.
- **Fc steps in octaves, never Hz**, and Q by a factor: hearing is logarithmic, so a fixed Hz step is huge in the bass and nothing in the treble.
- **The selection moves together**, like a drag: the same dB, the same frequency ratio, the same Q factor. Filters without gain (LP, HP, notch, band pass, all pass) ignore ↑ ↓; foreign filters never move.
- **Undo:** a burst of nudges (held keys included) is one history node, recorded a second after the last key, or at once by an undo/redo. The wheel's Q scroll shares the mechanism.
- **Keys stay with whatever needs them:** text fields, a focused slider (its own arrows), buttons and links (Tab walks them), and anything open on top (the preset palette, menus, dialogs, the history panel). With nothing selected, arrows and Delete do nothing and Tab selects the first filter (Shift+Tab the last).
- **The filter editor pop-out** gets the same keys as focus-scoped OS shortcuts (Q-20 law), forwarded to main, which owns the selection; with no selection they act on the filter it shows. They're off while one of its number fields has the caret, so typing keeps its arrows and Delete.
- Side B (Flat) refuses with the usual notice, like any edit (TB-54).

## Consequences

- Precision without the mouse; the drag stays the fast way.
- Not now: a fine-drag modifier, axis lock while dragging, a value readout beside the handle while nudging, snapping to a grid (raised in the same discussion; each is separate).
- TB-69 holds the cases.
