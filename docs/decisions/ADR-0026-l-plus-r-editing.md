# ADR-0026 · L+R: edit one ear, and the other ear moves the same way

- **Status:** Accepted (2027-01-01). GitHub issue #22 ("Add a 'Both (L+R)' edit option while Per-Ear mode is enabled"). Builds on ADR-0017 (a chain per ear) without changing it: presets still hold two full lists.
- **Owner, settling it:** "after correction, pretend these are the same curve"; "when you adjust one side you want that same adjustment to happen on the other"; "the right side FR should move by the same amount no matter what"; partners matched exactly ("if there's two peaks near each other so be it, the designer did this on purpose"); "should it just make a new filter if the Q is different?" (yes).

## Decision

**L+R means: the other ear's frequency response moves by exactly the change you make to this one.** The difference between the ears (their correction) is frozen while you edit in L+R.

- **Where:** the ear picker, in the Both view and on the Split view's active graph, offers LEFT · RIGHT · **L+R**. In L+R you edit the ear you were on; the other follows. Left and Right views stay explicit: edits reach that ear only.
- **One place does it:** every edit on the EQ page (drag, arrows, wheel, typing, type, on/off, add, delete, duplicate, paste, undo/redo, the pop-out filter editor) goes through `pushChain`. In L+R it sends where the gesture started (both ears as the preset had them), and the backend (`set_fletcher_chain`'s `mirror_from`) computes the other ear with `fletcher_core::mirror` and writes both ears together. Every step of a gesture is mirrored from that same start, so a drag is live and never piles up; the start clears when the gesture is recorded, on undo/redo, an ear switch, a link switch, or any outside change.
- **The rule** (`mirror.rs`, 14 tests, each checking the response change is the same):
  - The edit is read as filters added, removed or changed: an alignment on identical filters, and what was replaced at the same spot counts as changed.
  - A filter's **partner** on the other ear is the one with the same type, frequency and Q (gain and on/off may differ). Exact matching, no tolerance.
  - **Added:** the same filter goes on the other ear, unless that ear holds its exact inverse, which cancels (so add-then-delete leaves nothing).
  - **Changed, identical partner:** the partner changes the same way.
  - **Changed, partner at another gain:** the partner is the shared filter plus that ear's correction. A gain change or on/off moves its heard gain by the same amount (within 0.06 dB: a peak's shape barely depends on its gain). A move, a new Q or a new type moves the shared part and leaves the correction where it was, as its own filter (left +2 dB and right +3 dB at 3 kHz, moved to 4 kHz: the right keeps +1 dB at 3 kHz).
  - **Changed or removed, no partner:** the other ear gets the new filter plus the old one's inverse (or just the inverse): its response moves by exactly the same amount. Deleting a left-only shelf puts the opposite shelf on the right; that's what "the same change" means (owner: selecting L+R for a one-sided filter is the user's choice).
  - **Why Q must match:** with another Q, the same gain delta moves the peak centers alike but not the skirts (measured: about 16% of the step for Q 1 against 1.4, two thirds for 0.7 against 4). So a different Q is a different filter, and the exact path applies.
- **Only peaks and shelves have an inverse** (the same filter with its gain negated cancels it exactly, tested for PK, LS, HS, LSC, HSC). Removing or changing a high-pass, low-pass, band-pass, notch or all-pass that only one ear has can't be mirrored: refused with a notice that names the filter and says to use Left or Right; the screen goes back to what plays. Adding one is fine.
- **The strip in L+R** tags a filter the other ear has no partner for ("L only" / "R only"), with a tooltip saying what an edit will do there.
- **History:** a gesture recorded in L+R is labeled "… · L+R". Each ear keeps its own tree (Q-28); the other ear's tree records the change as "resumed" when you next open it. Undo in L+R mirrors too (undoing a mirrored add removes both copies).

## Consequences

- Shared tweaks on a split preset without touching the ear-matching corrections, and without turning per-ear off.
- The other ear can gain compensating filters (an inverse, a kept correction). The sound is exactly right; the strip is busier. That's the price of "the same change, no matter what".
- Not now: a strip showing both ears' filters at once; picking which ear leads without switching ears.
- TB-72 holds the cases.
