# Spec: memo-melody

Module of [CAPABILITY-MAP.md](CAPABILITY-MAP.md). No dependencies.
**Status (2026-12-16):** built: `src/audio/memo.ts`, `tests/memo.html` passing.

## Objective
Read a voice memo and work out what is on it: a hummed or sung melody to turn into notes, or a vocal
(rap or singing) to keep as audio. Also find its tempo, first beat and key. Every guess can be overridden in the UI.

## Behaviour
- **Pitch:** YIN on one voice at 16 kHz, 10 ms frames, 70–1000 Hz, with a 5-frame median. No model download.
- **Notes:** steady stretches within ±0.7 semitone, at least 80 ms long. A jump in level re-attacks the same pitch.
- **Kind:** `melody` when at least 45% of the voiced time sits on steady notes and there are at least 4 notes. Otherwise `vocal`.
- **Tempo:** for a melody, the beat grid (with 8th notes) that the note onsets fit best, from 60 to 180 BPM with
  a mild 85–140 preference. For a vocal, the onset tracker the remake uses.
- **Key:** for a melody, the Krumhansl key of the duration-weighted note histogram. For a vocal, the chroma of the audio.
- **Grid:** `memoNotes` quantizes to 16ths from the first beat, keeps one note at a time, and moves the melody a
  bar later when there is a pickup before the first beat.

## Interface
`analyzeMemo(buf) → { kind, steadiness, bpm, firstBeat, tempoConfidence, key, scale, notes, active }`,
`memoNotes(notes, bpm, firstBeat) → Note[]`, plus `trackPitch`, `segmentNotes`, `noteTempo`.

## Success criteria (tests/memo.html)
- A synthetic hum with vibrato reads as a melody, with every pitch found.
- Tempo is within 1 BPM at both 120 and 140, and the first beat is within 50 ms.
- Notes land on the beats, and a pickup moves the melody a bar later.
- A synthetic rap reads as a vocal.
- A 32-second memo is analysed in under 1 s.

## Limits
Real singers slide and drift: expect to fix a few notes. Very quiet memos (peak below −48 dBFS) read as silence.
