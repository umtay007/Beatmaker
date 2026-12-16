import { Timeline } from '../core/timing';
import type { Song, Track } from '../core/types';
import { fft } from './fft';
import { instrumentFor } from './instruments';
import { renderSong } from './render';
import { ensureSongSamplesStrict, recordedRange } from './samples';
import { passages } from './stemfit';

const RATE = 22050;
const SIZE = 4096;
const STEP = 1024;
const WINDOW = Float64Array.from({length:SIZE}, (_,i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / SIZE));
const BINS = Array.from({length: SIZE / 2}, (_, k) => {
  const f = k * RATE / SIZE;
  const key = 69 + 12 * Math.log2(f / 440);
  return { index: Math.round(key) - 30, weight: Math.pow(f / 440, 0.48) };
});

/** Time × pitch magnitudes. Retain absolute level, attacks and upper harmonics.
 * A broad EQ curve cannot score well if the sounding keys are wrong. */
export function pitchSpectrum(x: Float32Array) {
  const re = new Float64Array(SIZE), im = new Float64Array(SIZE);
  const result: number[] = [];
  const power = new Float64Array(96);
  for (let start = 0; start < x.length; start += STEP) {
    for (let i = 0; i < SIZE; i++) re[i] = (x[start + i - SIZE / 2] ?? 0) * WINDOW[i];
    im.fill(0);
    fft(re, im);
    power.fill(0);
    for (let k = 1; k < BINS.length; k++) {
      const {index,weight} = BINS[k];
      if (index >= 0 && index < power.length) power[index] += (re[k] ** 2 + im[k] ** 2) * weight;
    }
    for (const p of power) result.push(Math.sqrt(p));
  }
  return result;
}

function dot(a: number[], b: number[]) {
  let n = 0;
  for (let i = 0; i < a.length; i++) n += a[i] * b[i];
  return n;
}

async function measure(buf: AudioBuffer, from: number, length: number) {
  const ctx = new OfflineAudioContext(2, Math.max(1, Math.round(length * RATE)), RATE);
  const src = ctx.createBufferSource();
  src.buffer = buf;
  src.connect(ctx.destination);
  src.start(Math.max(0,-from), Math.max(0,from));
  const audio = await ctx.startRendering();
  const left = pitchSpectrum(audio.getChannelData(0));
  const right = pitchSpectrum(audio.getChannelData(1));
  return left.map((l,i) => Math.sqrt((l*l + right[i]**2)/2));
}

interface Candidate {
  id: string;
  spectrum: number[];
  norm: number;
  target: number;
}

function candidate(id: string, spectrum: number[], goal: number[]): Candidate {
  const norm = Math.sqrt(dot(spectrum,spectrum)) || 1e-9;
  return { id, spectrum, norm, target: dot(spectrum,goal) / norm };
}

/** Coordinate descent on normalized columns. Small systems let us compare every
 * chord/lead pair without rendering thousands of combinations. */
function solve(columns: Candidate[], pairs: Map<Candidate, Map<Candidate, number>>) {
  const gram = columns.map(a => columns.map(b => {
    if (a === b) return 1;
    let row = pairs.get(a);
    if (!row) pairs.set(a, row = new Map());
    let value = row.get(b) ?? pairs.get(b)?.get(a);
    if (value === undefined) {
      value = dot(a.spectrum,b.spectrum) / (a.norm * b.norm);
      row.set(b,value);
    }
    return value;
  }));
  const gains = columns.map(() => 0);
  for (let iter = 0; iter < 32; iter++) {
    for (let i = 0; i < columns.length; i++) {
      gains[i] = Math.max(0, (columns[i].target - dot(gram[i], gains) + gains[i]) / 1.015);
    }
  }
  const score = gains.reduce((sum, g, i) => sum + g * columns[i].target, 0);
  return { gains, score };
}

export function averageTone(t: Track) {
  const sums = new Array<number>(14).fill(0);
  for (const n of t.notes) n.tone?.harmonics.forEach((v,i) => sums[i] += v*v * n.vel*n.dur);
  const total = sums.reduce((a,b) => a+b,0);
  return total ? sums.map(v => Math.sqrt(v/total)) : [1];
}

/** The upper and lower voices share the same stem. Audition both against one target,
 * charging each frequency to the mixture once. A second, additive voice models the
 * overtones and phrasing a preset alone cannot reproduce. */
export async function matchHarmony(song: Song, tracks: Track[], buf: AudioBuffer, ids: string[][],
  signal: AbortSignal, progress: (fraction: number, label: string) => void) {
  const spans = passages(song, tracks, 3, 2);
  const tl = new Timeline(song);
  // A brief solo may sit outside the busiest chord passages.
  for (const t of tracks) {
    if (!t.notes.some(n => spans.some(s => tl.tickToSec(n.start) >= s.from && tl.tickToSec(n.start) < s.to))) {
      spans.push(...passages(song, [t], 1, 2));
    }
  }
  const goal: number[] = [];
  for (const s of spans) goal.push(...await measure(buf, s.from - song.audioOffset, s.to - s.from));
  if (!dot(goal,goal)) return [];
  const choices: Candidate[][] = [];
  const total = ids.reduce((s, list) => s + list.length + 1, 0);
  let done = 0;
  for (const [i, track] of tracks.entries()) {
    const samples = spans.map(s => {
      const from = Math.max(0, s.from - 2);
      const notes = track.notes.filter(n => tl.tickToSec(n.start) < s.to && tl.tickToSec(n.start + n.dur) > from);
      return { ...s, pre: from, notes };
    });
    const pitch = samples.flatMap(s => s.notes.map(n => n.pitch)).sort((a,b)=>a-b);
    const poly = track.notes.some((n,j,ns) => ns[j+1] && n.start+n.dur > ns[j+1].start + 2);
    const list: Candidate[] = [];
    const pending = [...new Set(['', ...ids[i]])];
    const check = async (id: string) => {
      signal.throwIfAborted();
      progress(done++ / total, track.name + ' · ' + (id ? instrumentFor(id).label : 'Measured harmonics'));
      const def = instrumentFor(id || 'sinelead');
      if (def.mono && poly && id) return;
      const range = recordedRange(def.id);
      if (range && (pitch[Math.floor(pitch.length*0.1)] < range[0]-7 || pitch[Math.floor(pitch.length*0.9)] > range[1]+7)) return;
      const solo: Track = { ...track, instrument: def.id, volume: 1, notes: samples.flatMap(s => s.notes),
        toneMatch: id ? undefined : { preset: def.id, mix: 1, gain: 0.25, harmonics: [1] } };
      if (def.sampled && (await ensureSongSamplesStrict([solo], 1)).length) return;
      const spectrum: number[] = [];
      for (const s of samples) {
        signal.throwIfAborted();
        solo.notes = s.notes;
        const r = await renderSong({ ...song, tracks:[solo] }, { from:s.pre, to:s.to, tail:0, dynamics:false, sampleRate:RATE });
        spectrum.push(...await measure(r, s.from-s.pre, s.to-s.from));
      }
      if (dot(spectrum,spectrum) > 0) list.push(candidate(id, spectrum, goal));
    };
    await Promise.all(Array.from({length:3}, async () => {
      while (pending.length) await check(pending.shift()!);
    }));
    choices.push(list);
  }
  const pairs = new Map<Candidate, Map<Candidate, number>>();
  const results = choices.map((list,i) => {
    const synth = list.find(c => !c.id);
    const presets = list.filter(c => c.id).sort((a,b) => b.target - a.target);
    return { track: tracks[i], synth, presets };
  });
  const usable = results.filter(r => r.synth && r.presets.length);
  if (!usable.length) return [];
  let best = { score: -1, gains: [] as number[], columns: [] as Candidate[] };
  const tryPairs = (columns: Candidate[]) => {
    const r = usable[columns.length / 2];
    if (r) {
      for (const preset of r.presets) tryPairs([...columns,preset,r.synth!]);
    } else {
      const solution = solve(columns,pairs);
      // When most energy comes from the harmonic voice, favour the preset that
      // also explains the performance on its own, including its attack and decay.
      const dry = solve(columns.filter((_,i) => i % 2 === 0), pairs);
      const score = 0.72 * solution.score + 0.28 * dry.score;
      if (score > best.score) best = { ...solution, score, columns };
    }
  };
  tryPairs([]);
  return usable.map(({track},i) => {
    const [dry, wet] = best.columns.slice(i*2,i*2+2);
    const [a,b] = best.gains.slice(i*2,i*2+2);
    const mix = b*b / Math.max(1e-12,a*a+b*b);
    const gain = Math.max(0.001,Math.min(4,0.25 * dry.norm / wet.norm));
    const volume = Math.min(1.5,Math.max(0.015,Math.hypot(a,b) / dry.norm));
    return { track, instrument: dry.id, volume,
      toneMatch: { preset: dry.id, mix: Math.round(mix*100)/100, gain, harmonics: averageTone(track) } };
  });
}
