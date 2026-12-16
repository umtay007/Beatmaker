/**
 * Melody-first beats: fit a chord progression under a melody (one chord per bar, chosen by a
 * small Viterbi search over the scale's triads), then let the generator write drums, bass, chords
 * and a counter part around it. The melody keeps its notes (moved by whole octaves at most).
 */
import { degreeToPitch } from '../core/theory';
import { BAR, PPQ, type Note, type Song } from '../core/types';
import { generateSong, GENRE_BY_ID } from './generator';

export interface BackingOptions {
  genre: string;
  key: number;
  scale: string;
  bpm: number;
  palette: string[];
  seed?: number;
  /** Longest core in bars (the melody is cut there). */
  maxBars?: number;
}

const pcsOf = (deg: number, key: number, scale: string) => [0, 2, 4].map((d) => degreeToPitch(deg + d, key, scale, 4) % 12);

/** One scale degree (0..6) per bar that fits the melody, favouring the genre's usual moves. */
export function fitProgression(melody: Note[], key: number, scale: string, bars: number, genre: string): number[] {
  const g = GENRE_BY_ID.get(genre);
  const common = new Set<string>();
  for (const p of g?.progressions ?? []) p.forEach((d, i) => common.add(`${d}>${p[(i + 1) % p.length]}`));
  const used = new Set((g?.progressions ?? []).flat());
  const emit = (bar: number, deg: number) => {
    const chord = pcsOf(deg, key, scale);
    let s = 0;
    for (const n of melody) {
      const a = Math.max(n.start, bar * BAR);
      const b = Math.min(n.start + n.dur, (bar + 1) * BAR);
      if (b <= a) continue;
      const strong = n.start % (2 * PPQ) === 0 ? 1.5 : 1;
      const w = ((b - a) / PPQ) * strong;
      const pc = ((n.pitch % 12) + 12) % 12;
      if (chord.includes(pc)) s += 2 * w;
      else if (chord.some((c) => (pc - c + 12) % 12 === 1 || (c - pc + 12) % 12 === 1)) s -= 1.5 * w;
    }
    if (used.has(deg)) s += 0.2;
    if (deg === 0) s += bar === 0 ? 0.8 : 0.2;
    return s;
  };
  const trans = (a: number, b: number) => (common.has(`${a}>${b}`) ? 0.6 : a === b ? -0.2 : 0);
  // Viterbi over 7 degrees.
  let score = Array.from({ length: 7 }, (_, d) => emit(0, d));
  const back: number[][] = [];
  for (let bar = 1; bar < bars; bar++) {
    const next: number[] = [];
    const from: number[] = [];
    for (let d = 0; d < 7; d++) {
      let best = -Infinity, arg = 0;
      for (let p = 0; p < 7; p++) {
        const v = score[p] + trans(p, d);
        if (v > best) (best = v), (arg = p);
      }
      next.push(best + emit(bar, d));
      from.push(arg);
    }
    back.push(from);
    score = next;
  }
  let d = score.indexOf(Math.max(...score));
  const out = [d];
  for (let bar = bars - 1; bar > 0; bar--) out.unshift((d = back[bar - 1][d]));
  return out;
}

/** Move a melody by whole octaves so it sits in the genre's melody register. */
export function placeMelody(melody: Note[], genre: string, key: number): Note[] {
  if (!melody.length) return melody;
  const oct = GENRE_BY_ID.get(genre)?.melody.octave ?? 5;
  const target = 12 * (oct + 1) + key + 5;
  const sorted = melody.map((n) => n.pitch).sort((a, b) => a - b);
  const median = sorted[sorted.length >> 1];
  const shift = 12 * Math.round((target - median) / 12);
  return melody.map((n) => ({ ...n, pitch: n.pitch + shift }));
}

/** Core length for a melody: whole 4-bar phrases, 4 to `max` bars. */
export function coreBars(melody: Note[], max = 16): number {
  const end = melody.reduce((m, n) => Math.max(m, n.start + n.dur), 0);
  return Math.max(4, Math.min(max, Math.ceil(end / BAR / 4) * 4));
}

/** A core beat built around a melody: fitted chords, drums, bass and a counter part in a style. */
export function backMelody(melody: Note[], o: BackingOptions): Song {
  const bars = coreBars(melody, o.maxBars ?? 16);
  const scale = ['major', 'minor', 'dorian', 'phrygian', 'harmonic', 'mixolydian', 'lydian'].includes(o.scale) ? o.scale : 'minor';
  const placed = placeMelody(melody.filter((n) => n.start < bars * BAR).map((n) => ({ ...n, dur: Math.min(n.dur, bars * BAR - n.start) })), o.genre, o.key);
  const progression = fitProgression(placed, o.key, scale, bars, o.genre);
  const song = generateSong({ genre: o.genre, seed: o.seed, key: o.key, scale, bpm: o.bpm, bars, palette: o.palette, progression, melody: placed, intro: false });
  return song;
}
