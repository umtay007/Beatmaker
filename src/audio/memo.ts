/**
 * Voice memos: a hummed or sung melody becomes notes; a rap or a vocal to keep is recognised as
 * such. Pitch comes from YIN on the single voice (no model download), tempo from the onset
 * tracker the remake uses, key from the notes (or the audio's chroma for a rap).
 */
import { estimateKey } from '../core/theory';
import { BAR, newNoteId, PPQ, STEP, type Note } from '../core/types';
import { detectAudioKey } from './key';
import { detectTempo } from './tempo';

export type MemoKind = 'melody' | 'vocal';
export interface MemoNote { pitch: number; start: number; dur: number; vel: number }
export interface MemoAnalysis {
  /** A hummed/sung melody to turn into notes, or a vocal (rap) to keep as audio. */
  kind: MemoKind;
  /** Share of the voiced time that sits on steady pitches (0..1): high for humming, low for rap. */
  steadiness: number;
  bpm: number;
  /** Seconds into the memo of the first beat. */
  firstBeat: number;
  tempoConfidence: number;
  key: number;
  scale: 'major' | 'minor';
  /** Notes in seconds, MIDI pitches. */
  notes: MemoNote[];
  /** Seconds of the memo with sound in it: [first, last]. */
  active: [number, number];
}

const RATE = 16000;
const HOP = 160; // 10 ms
const WIN = 1024;

function mono16k(buf: AudioBuffer): Float32Array {
  const ratio = buf.sampleRate / RATE;
  const len = Math.floor(buf.length / ratio);
  const out = new Float32Array(len);
  const chans = Array.from({ length: buf.numberOfChannels }, (_, c) => buf.getChannelData(c));
  for (let i = 0; i < len; i++) {
    // Box filter over the source samples that map to this one (cheap anti-aliasing).
    const a = Math.floor(i * ratio);
    const b = Math.max(a + 1, Math.floor((i + 1) * ratio));
    let s = 0;
    for (const ch of chans) for (let j = a; j < b; j++) s += ch[j] ?? 0;
    out[i] = s / ((b - a) * chans.length);
  }
  return out;
}

/** YIN pitch per 10 ms frame: Hz, or 0 when unvoiced; plus the frame's RMS. */
export function trackPitch(x: Float32Array, sr = RATE): { hz: Float32Array; rms: Float32Array } {
  const frames = Math.max(0, Math.floor((x.length - WIN) / HOP));
  const hz = new Float32Array(frames);
  const rms = new Float32Array(frames);
  const maxLag = Math.floor(sr / 70);
  const minLag = Math.floor(sr / 1000);
  const W = WIN - maxLag;
  const d = new Float32Array(maxLag + 1);
  for (let f = 0; f < frames; f++) {
    const o = f * HOP;
    let e = 0;
    for (let i = 0; i < WIN; i++) e += x[o + i] * x[o + i];
    rms[f] = Math.sqrt(e / WIN);
    if (rms[f] < 0.004) continue;
    // Cumulative mean normalised difference.
    let run = 0;
    d[0] = 1;
    for (let lag = 1; lag <= maxLag; lag++) {
      let s = 0;
      for (let i = 0; i < W; i++) {
        const v = x[o + i] - x[o + i + lag];
        s += v * v;
      }
      run += s;
      d[lag] = run ? (s * lag) / run : 1;
    }
    let best = -1;
    for (let lag = minLag; lag < maxLag; lag++) {
      if (d[lag] < 0.15) {
        while (lag + 1 < maxLag && d[lag + 1] < d[lag]) lag++;
        best = lag;
        break;
      }
    }
    if (best < 0) continue;
    // Parabolic interpolation around the dip.
    const a = d[best - 1], b = d[best], c = d[best + 1];
    const den = a - 2 * b + c;
    const shift = den ? (0.5 * (a - c)) / den : 0;
    hz[f] = sr / (best + shift);
  }
  return { hz, rms };
}

/** Steady stretches of pitch become notes (seconds). A new attack on the same pitch splits a note. */
export function segmentNotes(hz: Float32Array, rms: Float32Array, fps = RATE / HOP): MemoNote[] {
  const midi = Array.from(hz, (f) => (f > 0 ? 69 + 12 * Math.log2(f / 440) : NaN));
  // Median of 5 frames removes octave blips.
  const med = midi.map((_, i) => {
    const w = midi.slice(Math.max(0, i - 2), i + 3).filter((v) => !Number.isNaN(v)).sort((a, b) => a - b);
    return w.length >= 3 && !Number.isNaN(midi[i]) ? w[w.length >> 1] : NaN;
  });
  const peak = rms.reduce((m, v) => Math.max(m, v), 0) || 1;
  const notes: MemoNote[] = [];
  let start = -1;
  let sum = 0;
  let count = 0;
  let loud = 0;
  const close = (end: number) => {
    if (start >= 0 && end - start >= 0.08 * fps) {
      notes.push({ pitch: Math.round(sum / count), start: start / fps, dur: (end - start) / fps, vel: Math.min(1, 0.45 + (0.55 * loud) / peak) });
    }
    start = -1;
  };
  for (let i = 0; i < med.length; i++) {
    const v = med[i];
    // Re-attack: the level jumps by 2× after a dip.
    const attack = i > 3 && rms[i] > 2 * Math.min(rms[i - 2], rms[i - 3]) && rms[i] > 0.15 * peak;
    if (Number.isNaN(v) || (start >= 0 && (Math.abs(v - sum / count) > 0.7 || attack))) {
      close(i);
      if (Number.isNaN(v)) continue;
    }
    if (start < 0) {
      start = i;
      sum = 0;
      count = 0;
      loud = 0;
    }
    sum += v;
    count++;
    loud = Math.max(loud, rms[i]);
  }
  close(med.length);
  return notes;
}

/**
 * Tempo from note onsets: the beat grid (with 8th-note subdivisions) that the onsets sit closest to,
 * with a gentle preference for 85–140 BPM to choose between half and double time.
 */
export function noteTempo(onsets: number[]): { bpm: number; firstBeat: number; confidence: number } {
  if (onsets.length < 4) return { bpm: 120, firstBeat: onsets[0] ?? 0, confidence: 0 };
  let best = { bpm: 120, phase: onsets[0], score: -Infinity, fit: 0 };
  for (let bpm = 60; bpm <= 180; bpm += 0.25) {
    const beat = 60 / bpm;
    const prior = Math.exp(-0.5 * (Math.log2(bpm / 110) / 0.55) ** 2);
    for (const anchor of onsets) {
      let fit = 0;
      for (const t of onsets) {
        const b = (t - anchor) / beat;
        const d8 = Math.abs(b * 2 - Math.round(b * 2)) / 2;
        const d4 = Math.abs(b - Math.round(b));
        fit += Math.exp(-((d8 / 0.05) ** 2)) + 0.5 * Math.exp(-((d4 / 0.05) ** 2));
      }
      fit /= 1.5 * onsets.length;
      const score = fit * (0.75 + 0.25 * prior);
      if (score > best.score) best = { bpm, phase: anchor, score, fit };
    }
  }
  const beat = 60 / best.bpm;
  // The first beat: the grid beat at or just before the first onset.
  const k = Math.ceil((onsets[0] - best.phase) / beat - 0.15);
  const bpm = Math.round(best.bpm * 2) / 2;
  return { bpm, firstBeat: best.phase + k * beat, confidence: best.fit };
}

/** Analyse a voice memo: what it is, its tempo, key and (for a melody) its notes. */
export function analyzeMemo(buf: AudioBuffer): MemoAnalysis {
  const x = mono16k(buf);
  const { hz, rms } = trackPitch(x);
  const fps = RATE / HOP;
  const notes = segmentNotes(hz, rms, fps);
  const peak = rms.reduce((m, v) => Math.max(m, v), 0) || 1;
  const activeFrames = rms.reduce((n, v) => n + (v > 0.08 * peak ? 1 : 0), 0);
  const steady = notes.reduce((s, n) => s + n.dur, 0) * fps;
  const steadiness = activeFrames ? Math.min(1, steady / activeFrames) : 0;
  let first = rms.findIndex((v) => v > 0.08 * peak);
  let last = rms.length - 1;
  while (last > 0 && rms[last] <= 0.08 * peak) last--;
  if (first < 0) first = 0;
  const kind: MemoKind = steadiness >= 0.45 && notes.length >= 4 ? 'melody' : 'vocal';
  const tempo = kind === 'melody' ? noteTempo(notes.map((n) => n.start)) : detectTempo(buf);
  let key: number;
  let scale: 'major' | 'minor';
  if (kind === 'melody') {
    const hist = new Array(12).fill(0);
    for (const n of notes) hist[((n.pitch % 12) + 12) % 12] += n.dur;
    ({ key, scale } = estimateKey(hist));
  } else {
    ({ key, scale } = detectAudioKey(buf));
  }
  // A memo has no beat to lean on: a weak tempo estimate starts at the first sound instead.
  const firstBeat = tempo.confidence > 0.2 ? tempo.firstBeat : first / fps;
  return { kind, steadiness, bpm: tempo.bpm, firstBeat, tempoConfidence: tempo.confidence, key, scale, notes, active: [first / fps, last / fps] };
}

/**
 * The melody as grid notes: quantized to 16ths from the first beat, one note at a time, and moved
 * a bar later when the memo starts with a pickup before the first beat.
 */
export function memoNotes(notes: MemoNote[], bpm: number, firstBeat: number): Note[] {
  const toTick = (sec: number) => ((sec - firstBeat) * bpm * PPQ) / 60;
  const pickup = notes.some((n) => toTick(n.start) < -STEP / 2);
  const shift = pickup ? Math.ceil(-Math.min(...notes.map((n) => toTick(n.start))) / BAR) * BAR : 0;
  const out: Note[] = [];
  for (const n of notes) {
    const start = Math.max(0, Math.round((toTick(n.start) + shift) / STEP) * STEP);
    const end = Math.round((toTick(n.start + n.dur) + shift) / STEP) * STEP;
    const prev = out[out.length - 1];
    if (prev && prev.start === start) {
      // Two notes on one 16th: keep the longer.
      if (end - start > prev.dur) Object.assign(prev, { pitch: n.pitch, dur: Math.max(STEP, end - start) });
      continue;
    }
    if (prev && prev.start + prev.dur > start) prev.dur = Math.max(STEP, start - prev.start);
    out.push({ id: newNoteId(), pitch: n.pitch, start, dur: Math.max(STEP, end - start), vel: n.vel });
  }
  return out;
}
