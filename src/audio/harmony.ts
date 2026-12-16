import { midiToFreq } from '../core/theory';
import { Timeline } from '../core/timing';
import { newNoteId, type Note, type Song } from '../core/types';
import { fft } from './fft';
import type { PitchNote } from './transcribe';

// A 150 ms Hann window resolves close chord tones. The shorter hop lets the
// envelope follow repeated keys. Only peak magnitudes and tuning survive analysis.
const RATE = 22050;
const N = 4096;
const HOP = 640;
const DT = HOP / RATE;
const LOW = 33;
const HIGH = 100;
const PARTIALS = 14;
const round = (v: number) => Math.round(v * 1000) / 1000;
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

interface Frame {
  amplitude: Float32Array;
  cents: Float32Array;
  prior: Float32Array;
  energy: Float32Array;
  peaks: { hz: number; level: number; side: number; owner: number }[];
  loudest: number;
}

async function readFrames(audio: AudioBuffer, held: PitchNote[], tuning: number, signal: AbortSignal) {
  const left = audio.getChannelData(0);
  const right = audio.getChannelData(audio.numberOfChannels - 1);
  const frames: Frame[] = [];
  const re = new Float64Array(N), im = new Float64Array(N);
  const mag = new Float32Array(N / 2);
  const side = new Float32Array(N / 2);
  const win = Float64Array.from(re, (_, i) => Math.max(0, Math.cos((i - N / 2) * Math.PI / 3300)) ** 2 / 825);
  let peak = 0;
  for (let center = 0; center < left.length; center += HOP) {
    if (frames.length % 256 === 0) {
      await new Promise(resolve => setTimeout(resolve, 0));
      signal.throwIfAborted();
    }
    // Pack mid and side into one complex FFT. Opposite-polarity stereo instruments
    // can disappear almost entirely when a transcriber just sums left and right.
    for (let i = 0; i < N; i++) {
      const j = center + i - N / 2;
      const l = left[j] ?? 0, r = right[j] ?? 0;
      re[i] = (l + r) * 0.5 * win[i];
      im[i] = (l - r) * 0.5 * win[i];
    }
    fft(re, im);
    let loudest = 0;
    for (let k = 1; k < N / 2; k++) {
      const m = N - k;
      side[k] = ((re[k] - re[m]) ** 2 + (im[k] + im[m]) ** 2) * 0.25;
      mag[k] = Math.sqrt(side[k] + ((re[k] + re[m]) ** 2 + (im[k] - im[m]) ** 2) * 0.25);
      if (k >= 10) loudest = Math.max(loudest, mag[k]);
    }
    peak = Math.max(peak, loudest);
    const frame: Frame = {
      amplitude: new Float32Array(HIGH + 1), cents: new Float32Array(HIGH + 1),
      prior: new Float32Array(HIGH + 1), energy: new Float32Array(HIGH + 1), peaks: [], loudest,
    };
    for (let k = 10; k < mag.length - 1; k++) {
      const level = mag[k];
      if (level < Math.max(0.00005, loudest * 0.018) || level <= mag[k-1] || level < mag[k+1]) continue;
      const left = Math.log(mag[k-1]), right = Math.log(mag[k+1]);
      const curve = left + right - 2 * Math.log(level);
      const bin = k + (Number.isFinite(curve) && curve < 0 ? (left - right) / (2 * curve) : 0);
      const hz = bin * RATE / N;
      const exact = 69 + 12 * Math.log2(hz / 440) - tuning;
      const p = Math.round(exact);
      if (p < LOW) continue;
      frame.peaks.push({ hz, level, side: side[k], owner: 0 });
      if (p <= HIGH && frame.amplitude[p] < level) {
        frame.amplitude[p] = level;
        frame.cents[p] = (exact - p) * 100;
      }
    }
    frames.push(frame);
  }
  for (const n of held) {
    if (n.pitch < LOW || n.pitch > HIGH) continue;
    const end = Math.min(frames.length, Math.ceil((n.start + n.dur) / DT));
    for (let i = Math.max(0, Math.round(n.start / DT)); i < end; i++) {
      frames[i].prior[n.pitch] = Math.max(n.amp, frames[i].prior[n.pitch]);
    }
  }
  return { frames, peak };
}

/** Assign each peak once. Prefer an independently supported fundamental over
 * an overtone of another key. Allow missing roots when several partials agree. */
function explain(frame: Frame, freqs: number[], peak: number) {
  const { amplitude, prior, energy, loudest } = frame;
  if (loudest < peak * 0.006) return;
  const keys: { pitch: number; weight: number }[] = [];
  for (let p = LOW; p <= HIGH; p++) {
    const confidence = prior[p];
    const fundamental = amplitude[p] / loudest;
    if (!confidence && Math.abs(frame.cents[p]) > 30 && prior[p + Math.sign(frame.cents[p])] > 0.3) continue;
    if (p > 86 && confidence < 0.34 && fundamental < 0.45) continue;
    if (confidence < 0.2 && (fundamental < 0.24 || p > 91)) continue;
    if (confidence < 0.26 && fundamental < 0.075) continue;
    let weight = confidence * 1.7 + Math.sqrt(fundamental);
    if (confidence < 0.26) {
      // A strong octave, fifth or third is often already explained by a lower note.
      let parent = false;
      for (const semis of [12, 19, 24, 28, 31, 34, 36]) {
        const q = p - semis;
        if (q >= LOW && (prior[q] > 0.3 || amplitude[q] > amplitude[p] * 1.2)) parent = true;
      }
      if (parent) weight *= 0.28;
    }
    if (weight >= 0.55) keys.push({ pitch: p, weight });
  }
  keys.sort((a,b) => b.weight - a.weight);
  keys.length = Math.min(10, keys.length);
  for (const line of frame.peaks) {
    let best = 0, owner = 0;
    for (const { pitch, weight } of keys) {
      const harmonic = Math.round(line.hz / freqs[pitch]);
      if (harmonic < 1 || harmonic > PARTIALS) continue;
      const deviation = Math.abs(line.hz - harmonic * freqs[pitch]) / line.hz;
      if (deviation > 0.029) continue;
      const score = weight * (1 - 0.55 * deviation / 0.029) / Math.sqrt(harmonic);
      if (score > best) { best = score; owner = pitch; }
    }
    line.owner = owner;
    if (owner) energy[owner] += line.level ** 2;
  }
  for (const { pitch } of keys) {
    energy[pitch] = Math.sqrt(energy[pitch]);
    if (energy[pitch] < Math.max(peak * 0.009, loudest * 0.055)) energy[pitch] = 0;
  }
}

interface Run { pitch: number; start: number; end: number; }

function segments(frames: Frame[], attacks: PitchNote[]) {
  const runs: Run[] = [];
  for (let p = LOW; p <= HIGH; p++) {
    const struck = new Set(attacks.filter(n => n.pitch === p && n.amp >= 0.32).map(n => Math.round(n.start / DT)));
    const level = (i: number) => frames[i]?.energy[p] ?? 0;
    let start = -1, last = -1;
    const close = () => {
      const length = last - start + 1;
      if (start >= 0 && length >= 3) {
        let support = 0, detected = 0;
        for (let j = start; j <= last; j++) {
          if (level(j)) support++;
          if (frames[j].prior[p]) detected++;
        }
        if (support >= length * 0.5 && (detected >= 2 || support >= 6)) runs.push({pitch:p, start, end:last + 1});
      }
      start = -1;
    };
    for (let i = 0; i < frames.length; i++) {
      if (!level(i)) continue;
      if (start >= 0) {
        const gap = i - last - 1;
        const hit = struck.has(i) || struck.has(i + 1) || struck.has(i - 1);
        const rise = Math.max(level(i), level(i + 1)) > 2.4 * Math.max(level(i - 1), level(i - 2), level(i - 3));
        if (gap > (frames[i].prior[p] ? 4 : 2) || (i - start >= 4 && hit && rise && level(i + 1))) close();
      }
      if (start < 0) start = i;
      last = i;
    }
    close();
  }
  runs.sort((a,b) => a.start - b.start || a.pitch - b.pitch);
  // Bell-like attacks often produce brief detections at several integer multiples
  // of the root. Suppress only weak, much shorter voices struck with that root.
  let lo = 0;
  const clean = runs.filter(r => {
    while (runs[lo].start < r.start - 5) lo++;
    if (r.end - r.start > 13) return true;
    let confidence = 0;
    for (let i = r.start; i < r.end; i++) confidence = Math.max(confidence,frames[i].prior[r.pitch]);
    if (confidence >= 0.53) return true;
    for (let i = lo; i < runs.length && runs[i].start <= r.start + 3; i++) {
      const root = runs[i];
      if (root.end - root.start < 2 * (r.end - r.start) || root.end < r.end) continue;
      const ratio = 2 ** ((r.pitch - root.pitch) / 12);
      if (ratio < 1.99 || Math.abs(ratio - Math.round(ratio)) > 0.04) continue;
      if (frames[Math.max(root.start, r.start) + 2]?.prior[root.pitch] > confidence + 0.07) return false;
    }
    return true;
  });
  // Exclude release tails from the MIDI length. Voices have their own release and
  // otherwise a sustained preset holds the key through the following phrase.
  for (const r of clean) {
    const level = (i: number) => frames[i].energy[r.pitch];
    let peak = 0;
    for (let i = r.start; i < r.end; i++) peak = Math.max(peak, level(i));
    while (r.end - r.start > 3 && level(r.end - 1) < 0.22 * peak) r.end--;
    while (r.end - r.start > 3 && level(r.start) < 0.16 * peak) r.start++;
  }
  return clean.sort((a,b) => a.start - b.start || a.pitch - b.pitch);
}

function shape(run: Run, frames: Frame[], freqs: number[], active: number[][]) {
  const {pitch, start, end} = run;
  const levels: number[] = [], cents: number[] = [];
  const harmonics = new Array<number>(PARTIALS).fill(0);
  let side = 0;
  for (let i = start; i < end; i++) {
    const f = frames[i];
    const own = f.energy[pitch];
    levels.push(own);
    cents.push(f.amplitude[pitch] >= own * 0.22 && own > 0 ? f.cents[pitch] : 0);
    if (!own) continue;
    for (const line of f.peaks) {
      if (line.owner && line.owner !== pitch && active[i].includes(line.owner)) continue;
      const k = Math.round(line.hz / freqs[pitch]);
      if (k < 1 || k > PARTIALS || Math.abs(line.hz - k * freqs[pitch]) > line.hz * 0.026) continue;
      if (k > 1 && active[i].some(q => q !== pitch && Math.abs(line.hz - freqs[q]) < line.hz * 0.03)) continue;
      harmonics[k - 1] += line.level ** 2;
      side += line.side;
    }
  }
  // Soft compression of the measured dynamics keeps quieter chord voices audible.
  const max = Math.max(...levels, 0.000001);
  const power = harmonics.reduce((a,b) => a+b,0);
  if (!power) harmonics[0] = 1;
  const smooth = (values: number[], i: number) => ((values[i-1] ?? values[i]) + 2*values[i] + (values[i+1] ?? values[i])) / 4;
  const step = Math.max(2, Math.ceil(levels.length / 128));
  const envelope: number[] = [], bends: number[] = [];
  for (let i = 0; i < levels.length; i += step) {
    envelope.push(round(Math.max(0.08, smooth(levels, i) / max) ** 0.85));
    bends.push(Math.round(clamp(smooth(cents, i), -35, 35)));
  }
  envelope.push(round(levels.at(-1)! / max));
  bends.push(bends.at(-1)!);
  return { max, tone: { harmonics: harmonics.map(v => round(Math.sqrt(v / (power || 1)))), levels: envelope, cents: bends,
    width: round(Math.min(1, 2 * side / (power || 1))) } };
}

/** Transcribe an isolated harmonic stem, retaining no samples or source waveforms. */
export async function rebuildHarmony(buf: AudioBuffer, song: Song, held: PitchNote[], attacks: PitchNote[], signal: AbortSignal) {
  const tuning = (song.tuning ?? 0) / 100;
  const freqs = Array.from({length:HIGH + 1}, (_, i) => midiToFreq(i + tuning));
  const ctx = new OfflineAudioContext(Math.min(2,buf.numberOfChannels), Math.ceil(buf.duration*RATE), RATE);
  const src = ctx.createBufferSource();
  src.buffer = buf;
  src.connect(ctx.destination);
  src.start();
  const x = await ctx.startRendering();
  signal.throwIfAborted();
  const { frames, peak } = await readFrames(x, held, tuning, signal);
  for (let i = 0; i < frames.length; i++) {
    if (i % 1200 === 0) {
      await new Promise(resolve => setTimeout(resolve, 0));
      signal.throwIfAborted();
    }
    explain(frames[i], freqs, peak);
  }
  const runs = segments(frames, attacks);
  const active: number[][] = frames.map(() => []);
  for (const r of runs) for (let i = r.start; i < r.end; i++) active[i].push(r.pitch);
  const tl = new Timeline(song);
  const tick = (i: number) => Math.max(0, Math.round(tl.secToTick(Math.max(0, (i - 0.5) * DT) + song.audioOffset)));
  const chords: Note[] = [], melody: Note[] = [];
  for (const run of runs) {
    const { pitch, start, end } = run;
    const onset = tick(start);
    const dur = tick(end) - onset;
    if (dur < 2) continue;
    const {max, tone} = shape(run, frames, freqs, active);
    const note = { id: newNoteId(), pitch, start: onset, dur, vel: round(clamp((max / peak) ** 0.8, 0.055, 1)), tone };
    // Keep block chords intact. A moving top voice may continue over new chord
    // attacks: never truncate another pitch to make room for it.
    const at = Math.min(start + 2, end - 1);
    const voices = active[at];
    const below = voices.filter(p => p < pitch);
    const high = Math.max(...voices);
    const solo = voices.length === 1;
    const independent = !below.some(p => !active[start - 3]?.includes(p));
    const lead = pitch === high && (solo || pitch >= 54 && (independent || pitch - Math.max(...below) >= 8));
    (lead ? melody : chords).push(note);
  }
  return { chords, melody };
}
