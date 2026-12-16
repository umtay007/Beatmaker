# Spec: producer-run

Module of [CAPABILITY-MAP.md](CAPABILITY-MAP.md). Depends on `memo-melody`, `melody-backing`, `song-form`.
**Status (2026-12-16):** built: `src/beats/producer.ts`, `src/ui/producerui.ts` (File → Voice memo → song…),
`tests/producer.html` passing.

## Objective
"Take this voice memo, turn it into a full three-minute song, use my drum kits and plugins, give it two beat
switches and let me hear five versions." All in one dialog, with every result an ordinary editable project.

## Behaviour
1. Pick a memo. It is analysed (memo-melody), and kind, tempo, key and scale are shown as editable fields.
2. Choose the length (2:00–3:30), 0–3 beat switches, 1–5 versions, and whether to use saved drum packs.
3. **Styles:** each version is a different style.
   - A melody moves to each style's own tempo (the memo's tempo, doubled or halved, clamped to the style's range).
   - A kept vocal fixes the tempo, so the styles that fit it rank first.
4. **Switches:** the versions cycle through six switch sets, so all three kinds are heard.
5. **Building a version:**
   - Melody memos get a core from melody-backing. Vocal memos get a generated 8-bar core plus the vocal on a
     sampler track that starts at the memo's first beat.
   - song-form then builds the full song, and the vocal is moved to the first verse.
   - Drum tracks use a saved pack (rotating; packs you kept before come first).
6. **Listen** plays a version from its first hook. **Keep** loads it (Ctrl+Z returns to the previous project), remembers
   the style, switch kinds and kit, and offers to render the melody with a VST3 (Serum suggested) using the existing host.
   Closing without keeping restores the previous project.
7. **Remembering:** kept choices (`localStorage` `beatmaker.producer.kept`) raise those styles, switch kinds and
   kits in later runs.

## Success criteria (tests/producer.html)
- Five versions in five different styles, with every switch kind used.
- Tempo choice is right (trap at 72 → 144, lo-fi at 160 → 80).
- Every version runs 2:45–3:15, has 2 switches, and keeps the melody in key throughout.
- A vocal keeps the memo's tempo, starts on the first verse, and never has a tempo change under it.
- Kept style, kit and switch kind come first in the next run.
