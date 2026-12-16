# Spec: song-form

**Status (2026-12-16):** built: `src/beats/form.ts`, `src/ui/formui.ts` (File → Build full song…), `tests/song-form.html` passing.

Module of [CAPABILITY-MAP.md](CAPABILITY-MAP.md). No dependencies.

## Objective

Beatmaker can generate or remake an 8-bar loop, but a song is a form: an intro that builds, hooks
that hit, verses that leave room, switches that surprise and an outro that resolves. Today the user
marks sections and duplicates bars by hand.

`song-form` takes a short **core** `Song` and returns a new, fully editable `Song` of a target length
(default 3:00) with named sections, per-section energy, beat switches and transitions. It is used by
`producer-run`, and also on its own: **Arrange → Build full song…** on any beat.

User stories:
- As a producer with an 8-bar loop, I pick "3:00, 2 switches" and get a song I can play start to finish.
- I can open any bar afterwards and every note, track, automation point and section is ordinary,
  editable project data (no hidden render, no locked audio).
- Same core + same seed → the same song (reproducible versions).

## Behaviour

**Length.** `bars = round4(seconds × bpm / 240)`, with tempo changes taken into account (a feel switch to
half-time halves the bar rate). The result is within ±4 bars of the target length.

**Form plan.** A list of sections, each `{ name, bars, energy, switch? }`. Default template, scaled to
length (all section lengths are multiples of 4 bars):

`Intro 8 · Hook 16 · Verse 16 · Hook 16 · Verse 16 (switch 1) · Bridge 8 · Hook 16 (switch 2) · Outro 8`

Names come from the existing `SECTION_NAMES`. Sections are written as `song.sections` markers.

**Track roles.** Each core track gets a role: `drums`, `bass`, `chords`, `melody`, `counter`, `vocal`
(use the heuristic already in `remix.ts`: drum kind, Bass group or `bass|808` in the name, `chord|pad|keys` in the name, otherwise melodic).

**Energy.** Each section's energy picks which roles play:

| Energy | Plays |
|---|---|
| `intro` | melody or chords, filtered (high cut automation opening over the section) |
| `verse` | drums (sparser hats), bass, chords; melody/counter drop to every other phrase |
| `hook` | everything |
| `bridge` | chords + melody, no kick/808, half the drum voices |
| `outro` | hook material thinning out; last 4 bars chords/melody only |

Muting is done by **removing notes from the copied bars**, not by muting tracks, so each track stays
editable per section.

**Beat switches.** A section can carry `switch: 'drums' | 'feel' | 'beat'`, which applies from that section to the end of the song (or until the next switch):
- `drums`: regenerate the drum and 808 parts with a different kick pattern/kit choice (reuse
  `regeneratePart`), same chords and melody.
- `feel`: either half-time drums (each bar plays half the pattern at half speed, with the 808 following the
  new kicks; tempo unchanged) or one `tempoChanges` entry of −10% to +12%. With a kept vocal it is
  always half-time, so the vocal's timing never changes.
- `beat`: new chord progression and new instruments for chords, counter, bass and drums, in the same key, plus
  a new style from `GENRES`; the melody track keeps its notes (re-pitched only if a note clashes with
  the new chord, by the smallest move into the scale).
New or regenerated parts go on **new tracks** named `<role> · switch 1` etc. The pre-switch tracks
have no notes after the switch, so A/B and per-part editing still work.

**Transitions** at section boundaries (deterministic from the seed):
- drum fill in the last bar before a hook or switch (export and reuse `fillEnd` from `generator.ts`);
- crash on the downbeat of every hook and switch;
- **dropout**: kick and 808 removed for the last 1–2 beats before a hook;
- **riser**: a `Riser` track: a held note, with the high cut and volume rising over the 4 bars before a hook
  (automation lanes already exist). Uses an existing pad or supersaw voice (no new instrument in this module).

**Vocals to keep.** If the core contains a `vocal` track (audio, see `vocaltrack.ts`), the vocal is
never moved or stretched. The form is laid out so the vocal starts on a Verse or Hook downbeat.
`feel` switches are not allowed while the vocal is playing (they would change its timing). See Open Questions.

## Interface

```ts
// src/beats/form.ts
export type SwitchKind = 'drums' | 'feel' | 'beat';
export type Energy = 'intro' | 'verse' | 'hook' | 'bridge' | 'outro';
export interface FormSection { name: string; bars: number; energy: Energy; switch?: SwitchKind }
export interface FormOptions { seconds?: number; switches?: SwitchKind[]; seed?: number; template?: FormSection[] }

/** Plan only: cheap, deterministic, shown to the user before building. */
export function planForm(core: Song, opts?: FormOptions): FormSection[];
/** Build the full song from a plan. Never mutates `core`. */
export function buildForm(core: Song, plan: FormSection[], seed: number): Song;
```

UI: **Arrange → Build full song…** dialog showing the plan (length, sections, switch kinds), a
**Reroll** button (new seed) and **Build** (undoable, replaces the project like other generators).

## Tech Stack

TypeScript ~6.0, Vite 8, Web Audio. No new dependencies. Reuses `core/arrange.ts`, `core/automation.ts`,
`beats/generator.ts` (`regeneratePart`, `GENRES`, `fillEnd` once exported), `core/types.ts` (`BAR`, `STEP`,
`cloneSong`, `newTrackId`).

## Commands

```
Dev:        npm run dev          → open the loopback URL
Typecheck:  npm run typecheck
Build:      npm run build
Test:       npm run dev, then open http://localhost:<port>/tests/song-form.html
```

## Project Structure

```
src/beats/form.ts        → planForm, buildForm (new)
src/beats/generator.ts   → export fillEnd (one-word change)
src/ui/…                 → "Build full song…" dialog next to the existing Arrange actions
tests/song-form.html     → assert-based test page, same pattern as tests/rhythm.html
```

## Code Style

Match the surrounding files: 2-space indent, single quotes, semicolons, small pure functions, seeded
`mulberry32` randomness, no classes. Example:

```ts
export function planForm(core: Song, opts: FormOptions = {}): FormSection[] {
  const seconds = opts.seconds ?? 180;
  const bars = Math.max(16, Math.round((seconds * core.bpm) / 240 / 4) * 4);
  return scaleTemplate(opts.template ?? DEFAULT_FORM, bars, opts.switches ?? ['drums', 'beat']);
}
```

## Testing Strategy

`tests/song-form.html` (assert, run in the browser on the dev server), using `generateSong` cores:
1. Length: a 150 BPM core with `seconds: 180` gives 112 ± 4 bars; rendered with `renderSong` it lasts 180 ± 7 s.
2. Determinism: same core + seed → identical JSON; different seed → different drums.
3. `core` is not mutated (deep-equal before/after).
4. Sections: markers on bar lines, in plan order, covering the whole song.
5. Energy: no kick or 808 notes inside the Bridge; the Intro contains only melody/chords notes.
6. Switches: `drums` adds new tracks with notes only after the switch, and the old drum track has none there;
   `feel` adds half-time drum tracks or exactly one tempo change at the switch tick; `beat` keeps melody note count and timing.
7. Transitions: a crash on every hook downbeat; a fill in the bar before each hook.
8. Vocal core: the vocal track's offset is unchanged and no `feel` switch overlaps it.
`npm run typecheck` passes. Manual check: build from three of the nine genres and listen through.

## Boundaries

- **Always:** return a new `Song` (never mutate input); keep every result ordinary editable data; seed
  all randomness; run typecheck and the test page before calling a task done.
- **Ask first:** adding a new instrument or sound; changing `Song`/`Track` types in `core/types.ts`;
  changing `generateSong`'s output; adding dependencies.
- **Never:** render to audio as part of building the form; touch the uncommitted work from
  `fix/instrumental-remake` beyond what this module needs; commit without being asked.

## Success Criteria

- From any generated 8-bar beat, **Build full song** produces a 2:50–3:10 song with ≥ 6 sections,
  2 audible beat switches and transitions into every hook, in under 1 s.
- All 8 test groups pass; typecheck passes.
- Every note in the result can be selected and edited, and undo restores the core.

## Open Questions

1. **Kept vocals shorter than the song** (e.g. a 50 s rap verse in a 3:00 song): place it once
   (default) or loop the vocal over each Verse?
2. Should the default form vary by style (drill and trap forms differ), or should there be one template for v1? (Default: one template.)
3. Riser sound: is the filtered-pad riser good enough for v1, or do you want a real noise-sweep
   instrument? That would be a new sound, which is an "ask first" change.
