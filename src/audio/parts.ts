/**
 * Turn transcribed audio into song parts: pitched notes split into bass, chords and melody, and
 * drum-grid scores into drum hits, all quantized to the song's grid.
 */
import type { Timeline } from '../core/timing';
import { newNoteId, STEP, type Note } from '../core/types';
import type { DrumStep, PitchNote } from './transcribe';

export interface Parts {
  bass: Note[];
  chords: Note[];
  melody: Note[];
}

export interface PartOptions {
  /** False for an isolated harmonic stem: its low voices are polyphonic chords, not bass. */
  bass?: boolean;
  /** Song time of reference time 0 (the song's audioOffset). */
  offset: number;
  /** Grid in ticks (default a 16th). */
  grid?: number;
  /** Ignore notes quieter than this activation (0..1). */
  minAmp?: number;
  /** Ticks where a kick drum was found: short, very low "notes" there are the kick's thump. */
  kicks?: Set<number>;
  /** Seconds the model tends to hear a note late (slow attacks); starts are moved earlier by this. */
  lag?: number;
  /** Grid for chord starts (chords rarely change on off-16ths; pads are heard late). */
  chordGrid?: number;
  /**
   * The notes are one dense, polyphonic stem (a pad loop with a lead on top) rather than a few lines:
   * keep every note. Octave doublings are real there, a melody note keeps its length, and a hit's
   * chord is not cut to five notes. (Dropping the doublings alone cost Walk's pitch match 21 points.)
   */
  dense?: boolean;
}

/** Mono line: sort by start, keep one note per start (by `pick`), and cut each off at the next. */
function monophonic(notes: Note[], pick: (a: Note, b: Note) => Note, cut = true): Note[] {
  const byStart = new Map<number, Note>();
  for (const n of notes) {
    const cur = byStart.get(n.start);
    byStart.set(n.start, cur ? pick(cur, n) : n);
  }
  const line = [...byStart.values()].sort((a, b) => a.start - b.start);
  if (cut) for (let i = 0; i + 1 < line.length; i++) line[i].dur = Math.max(1, Math.min(line[i].dur, line[i + 1].start - line[i].start));
  return line;
}

/**
 * Split pitched notes into parts by where they sit against each other, not by fixed ranges (a
 * bass line can climb into a chord's register). Bass: the lowest sounding note, clear of the
 * notes above it. Melody: the highest line, unless it is just the top of a chord struck with it.
 * Chords: the rest, up to five notes per hit.
 */
export function splitParts(raw: PitchNote[], tl: Timeline, o: PartOptions): Parts {
  const grid = o.grid ?? STEP;
  const lag = o.lag ?? 0.035;
  const q = (sec: number) => Math.max(0, Math.round(tl.unswingTick(tl.secToTick(sec + o.offset - lag)) / grid) * grid);
  const minAmp = o.minAmp ?? 0.22;
  const uniq = new Map<string, Note>();
  for (const n of raw) {
    if (n.amp < minAmp || n.pitch < 24 || n.pitch > 100) continue;
    const start = q(n.start);
    const end = Math.max(start + grid, q(n.start + n.dur));
    const note: Note = { id: 0, pitch: n.pitch, start, dur: end - start, vel: Math.max(0.35, Math.min(1, 0.4 + n.amp)) };
    // The same key twice on one step (a detection split in two): keep the longer.
    const k = `${start}:${n.pitch}`;
    const cur = uniq.get(k);
    if (!cur || note.dur > cur.dur) uniq.set(k, note);
  }
  let all = [...uniq.values()].sort((a, b) => a.start - b.start || a.pitch - b.pitch);
  // A kick's thump reads as a short low note on the kick.
  if (o.kicks) all = all.filter((n) => !(n.pitch < 40 && n.dur <= 2 * grid && o.kicks!.has(n.start)));
  // One note heard in two octaves at once (a sub's fundamental and its harmonic): keep the stronger.
  const drop = new Set<Note>();
  let lo = 0;
  for (const n of o.dense ? [] : all) {
    if (n.pitch >= 55) continue;
    while (all[lo].start < n.start - grid) lo++;
    for (let i = lo; i < all.length && all[i].start <= n.start + grid; i++) {
      const m = all[i];
      if (m === n || drop.has(m) || drop.has(n)) continue;
      const d = m.pitch - n.pitch;
      if (d === 12 || d === 24) drop.add(m.vel > n.vel + 0.1 ? n : m);
    }
  }
  all = all.filter((n) => !drop.has(n));
  // The two passes run in onset order. Maintain only the voices still sounding
  // instead of scanning the entire recording again for every detected note.
  let cursor = 0;
  let active: Note[] = [];
  const sounding = (tick: number, except: Note) => {
    active = active.filter(m => m.start + m.dur > tick);
    while (cursor < all.length && all[cursor].start <= tick) {
      const m = all[cursor++];
      if (m.start + m.dur > tick) active.push(m);
    }
    return active.filter(m => m !== except);
  };
  const bassSet = new Set<Note>();
  for (const n of all) {
    if (o.bass === false) continue;
    if (n.pitch > 64) continue;
    const others = sounding(n.start, n);
    const below = others.filter((m) => m.pitch < n.pitch && !bassSet.has(m) && m.start === n.start);
    if (below.length) continue;
    const above = others.filter((m) => m.pitch > n.pitch).map((m) => m.pitch);
    const gap = above.length ? Math.min(...above) - n.pitch : 99;
    // Low enough to be bass, or clearly under whatever else is playing.
    if (n.pitch <= 50 || gap >= 5) bassSet.add(n);
  }
  const bass = monophonic([...bassSet], (a, b) => (a.pitch <= b.pitch ? a : b));
  const inBass = new Set(bass);
  const rest = all.filter((n) => !inBass.has(n));
  cursor = 0;
  active = [];
  const melodySet = new Set<Note>();
  for (const n of rest) {
    if (n.pitch < 55) continue;
    const others = sounding(n.start, n).filter((m) => !inBass.has(m));
    const struck = others.filter(m => m.start === n.start);
    if (struck.some((m) => m.pitch > n.pitch)) continue;
    // The top of a chord struck with it is not melody unless it stands well clear of the chord.
    if (struck.length >= 2 && n.pitch - Math.max(...struck.map((m) => m.pitch)) < 5) continue;
    if (others.some((m) => m.pitch > n.pitch + 2 && m.start < n.start && !struck.includes(m) && m.dur <= n.dur)) continue;
    melodySet.add(n);
  }
  const melody = monophonic([...melodySet], (a, b) => (a.pitch >= b.pitch ? a : b), !o.dense);
  const inMelody = new Set(melody);
  const byStart = new Map<number, Note[]>();
  for (const n of rest) if (!inMelody.has(n) && n.pitch >= 40) byStart.set(n.start, [...(byStart.get(n.start) ?? []), n]);
  const chords: Note[] = [];
  for (const group of byStart.values()) chords.push(...group.sort((a, b) => b.vel - a.vel).slice(0, o.dense ? 12 : 5));
  const cg = o.chordGrid ?? grid;
  if (cg !== grid) {
    // Snap chord starts to the coarser grid (keeping their ends), one note per key per step.
    const seen = new Set<string>();
    for (let i = chords.length - 1; i >= 0; i--) {
      const n = chords[i];
      const end = n.start + n.dur;
      n.start = Math.round(n.start / cg) * cg;
      n.dur = Math.max(grid, end - n.start);
      const k = `${n.start}:${n.pitch}`;
      if (seen.has(k)) chords.splice(i, 1);
      else seen.add(k);
    }
  }
  const withIds = (list: Note[]) => list.map((n) => ({ ...n, id: newNoteId() })).sort((a, b) => a.start - b.start || a.pitch - b.pitch);
  return { bass: withIds(bass), chords: withIds(chords), melody: withIds(melody) };
}

/**
 * Held notes the transcriber chopped into pieces: the same key restruck within `mergeGap` ticks of
 * the last piece's end is one note, and a note then holds on into a gap of up to `fillGap` ticks
 * before whatever comes next. (Half of a pad or lead line's "notes" are the restarts of a note
 * that never stopped; played as separate plucks they sound like repeating notes.)
 */
export function holdNotes(notes: Note[], mergeGap: number, fillGap: number): Note[] {
  const byKey = new Map<number, Note[]>();
  for (const n of [...notes].sort((a, b) => a.start - b.start)) byKey.set(n.pitch, [...(byKey.get(n.pitch) ?? []), n]);
  const merged: Note[] = [];
  for (const list of byKey.values()) {
    let cur: Note | null = null;
    for (const n of list) {
      if (cur && n.start - (cur.start + cur.dur) <= mergeGap) {
        cur.dur = Math.max(cur.start + cur.dur, n.start + n.dur) - cur.start;
        cur.vel = Math.max(cur.vel, n.vel);
      } else {
        if (cur) merged.push(cur);
        cur = { ...n };
      }
    }
    if (cur) merged.push(cur);
  }
  merged.sort((a, b) => a.start - b.start || a.pitch - b.pitch);
  const starts = [...new Set(merged.map((n) => n.start))];
  for (const n of merged) {
    const end = n.start + n.dur;
    const next = starts.find((s) => s > n.start && s >= end);
    if (next !== undefined && next - end <= fillGap) n.dur = next - n.start;
  }
  return merged;
}

/** Drum notes from the grid detector's hits. `ticks[i]` is the tick of step i. */
/**
 * Notes from drum hits found off the grid: each goes to the nearest 16th, 8th-triplet, 32nd or 16th-triplet
 * line, the plainer lines winning a close call. `tickOf` turns a hit's time into ticks.
 */
export function onsetNotes(onsets: { time: number; voice: 'kick' | 'snare' | 'hat'; open: boolean; vel: number }[], tickOf: (sec: number) => number): Note[] {
  // [line spacing in ticks, ticks of handicap]: at PPQ 96 a 16th is 24, an 8th triplet 32, a 32nd 12, a 16th triplet 16
  const LINES = [[STEP, 0], [(STEP * 4) / 3, 2], [STEP / 2, 4], [(STEP * 2) / 3, 4]];
  const seen = new Set<string>();
  const out: Note[] = [];
  for (const o of onsets) {
    const t = tickOf(o.time);
    let start = 0;
    let best = Infinity;
    for (const [gap, handicap] of LINES) {
      const at = Math.round(t / gap) * gap;
      if (Math.abs(at - t) + handicap < best) {
        best = Math.abs(at - t) + handicap;
        start = at;
      }
    }
    const pitch = o.voice === 'kick' ? 36 : o.voice === 'snare' ? 38 : o.open ? 46 : 42;
    if (start < 0 || seen.has(pitch + ':' + start)) continue;
    seen.add(pitch + ':' + start);
    out.push({ id: newNoteId(), pitch, start, dur: STEP / 2, vel: o.vel });
  }
  return out;
}

export function drumNotes(steps: DrumStep[], ticks: number[]): Note[] {
  const out: Note[] = [];
  const add = (pitch: number, i: number, vel: number) => out.push({ id: newNoteId(), pitch, start: ticks[i], dur: STEP, vel });
  steps.forEach((s, i) => {
    if (s.kick) add(36, i, s.kick);
    if (s.snare) add(38, i, s.snare);
    if (s.hat) add(s.open ? 46 : 42, i, s.hat);
  });
  return out;
}

/** Combine the held and onset readings of the same harmonic stem. Assign a key to
 * one voice only and restore repeated attacks inside a sustained activation. */
export function harmonicParts(held: PitchNote[], attacks: PitchNote[], tl: Timeline, offset: number): Parts {
  const byKey = new Map<number, PitchNote[]>();
  for (const n of attacks) {
    if (n.amp < 0.32) continue;
    if (!byKey.has(n.pitch)) byKey.set(n.pitch, []);
    byKey.get(n.pitch)!.push(n);
  }
  const combined: PitchNote[] = [];
  const used = new Set<PitchNote>();
  for (const n of held) {
    const end = n.start + n.dur;
    let current = { ...n };
    for (const hit of byKey.get(n.pitch) ?? []) {
      if (hit.start < n.start - 0.055 || hit.start >= end - 0.04 || used.has(hit)) continue;
      used.add(hit);
      if (hit.start - current.start < 0.12 || end - hit.start < 0.09) continue;
      // A weak onset fluctuation should not repeatedly retrigger a long pad.
      if (hit.amp < Math.max(0.42, n.amp * 0.9) || hit.dur < 0.11) continue;
      combined.push({ ...current, dur: hit.start - current.start });
      current = { ...hit, dur: end - hit.start };
    }
    combined.push(current);
  }
  for (const hit of attacks) if (!used.has(hit) && hit.amp >= 0.34) combined.push(hit);
  const parts = splitParts(combined, tl, { offset, bass: false, grid: STEP / 2, lag: 0.018 });
  // Don't double the same key where two activations overlap.
  const prev = new Map<number, Note>();
  for (const n of [...parts.chords, ...parts.melody].sort((a,b) => a.start - b.start)) {
    const last = prev.get(n.pitch);
    if (last) last.dur = Math.min(last.dur, n.start - last.start);
    prev.set(n.pitch, n);
  }
  return parts;
}
