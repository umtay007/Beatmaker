# Capability Map: Voice memo → full song

Goal: from one request ("take this voice memo, make a three-minute song with my kits and plugins,
two beat switches, five versions"), produce five editable projects to audition and keep.

| Module id | Responsibility | Depends on |
|---|---|---|
| `song-form` | Turn a short core beat (`Song`, ~8 bars) into a ~3-minute arrangement: sections, per-section energy, 2+ beat switches (three kinds), transitions. Pure `Song → Song`. | — |
| `memo-melody` | Voice memo → tempo, key, and either a quantized melody (hummed/sung) or a kept vocal track (rap/vocals), with a guess the user can override. | — |
| `melody-backing` | Given a melody (or a vocal's tempo/key/length), write fitted chords, drums, 808/bass and a countermelody in a named style, as an 8-bar core `Song`. | — |
| `producer-run` | One command: memo → backing → form → saved kits + Serum render → mix → five versions in five different styles; audition, keep, edit. | `memo-melody`, `melody-backing`, `song-form` |

Build order: `song-form` → `memo-melody`, `melody-backing` (parallel) → `producer-run`

## Decisions so far (2026-12-16)

- Memos can be a hummed/sung melody **or** vocals to keep; both are supported.
- Beat switches come in three kinds: **drums** (new drum + 808 pattern, same harmony),
  **feel** (half-time, double-time or a new BPM) and **beat** (new chords and sounds; the melody carries).
- Sounds: kits already saved in the app (`listKits()`), leads rendered with installed Serum through
  the existing VST3 host. Scanning the `Drumkits` folder is out of scope for this slice.
- Five versions = five different styles.

Specs: [SPEC-song-form.md](SPEC-song-form.md), [SPEC-memo-melody.md](SPEC-memo-melody.md),
[SPEC-melody-backing.md](SPEC-melody-backing.md), [SPEC-producer-run.md](SPEC-producer-run.md).
All four modules are built, and each has a test page under `tests/`.
