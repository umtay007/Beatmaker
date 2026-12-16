# Spec: melody-backing

Module of [CAPABILITY-MAP.md](CAPABILITY-MAP.md). No dependencies.
**Status (2026-12-16):** built: `src/beats/backing.ts`, `generateSong` options `progression`, `melody`, `intro`;
`tests/backing.html` passing.

## Objective
Write a beat around a given melody instead of writing its own: chords that fit the melody, plus drums,
808/bass and a counter part in a chosen style.

## Behaviour
- **Core length:** the melody rounded up to whole 4-bar phrases, between 4 and 16 bars.
- **Register:** the melody moves by whole octaves (never transposed) into the style's melody register.
- **Chords:** one chord per bar, chosen by Viterbi over the scale's 7 triads.
  - A melody note that is a chord tone scores +2 per beat; a semitone clash scores −1.5. Notes on beats 1 and 3 count ×1.5.
  - The tonic gets a bonus in bar 1, degrees the style uses get a small bonus, moves from the style's
    progressions get +0.6, and repeating a chord gets −0.2.
- **The rest:** `generateSong` writes drums, bass and counter parts over that progression, using the given melody, with no
  4-bar intro, because the core is a loop that song-form arranges.

## Success criteria (tests/backing.html)
- I–IV–V–vi in C and i–VI–VII–v in A minor are recovered from melodies that spell them.
- The melody's notes and timing are kept, and bar 2's chord matches the melody.
- Drums start in bar 1.
- The generator's default output is unchanged.
