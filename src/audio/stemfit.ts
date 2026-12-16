import { Timeline } from '../core/timing';
import { BAR, cloneSong, type AutoPoint, type Song, type Track } from '../core/types';
import { renderSong } from './render';
import { fitTone, ltas } from './tonefit';

const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(max, n));
const gain = (db: number) => 10 ** (db / 20);

/** Stereo power, including out-of-phase content. */
function level(buf: AudioBuffer, from: number, to: number) {
  const start = Math.max(0, Math.round(buf.sampleRate * from));
  const end = Math.min(buf.length, Math.round(buf.sampleRate * to));
  let power = 0;
  for (let c = 0; c < buf.numberOfChannels; c++) {
    const x = buf.getChannelData(c);
    for (let i = start; i < end; i++) power += x[i] ** 2;
  }
  return 10 * Math.log10(power / Math.max(1, (end - start) * buf.numberOfChannels) + 1e-12);
}

/** Compare active passages from different parts of the arrangement, avoiding silent intros. */
export function passages(song: Song, tracks: Track[], count = 3, length = 4) {
  const tl = new Timeline(song);
  const density = new Float32Array(song.bars);
  for (const t of tracks) for (const n of t.notes) {
    const bar = Math.floor(n.start / BAR);
    if (bar < song.bars) density[bar] += n.vel;
  }
  const spans: { from: number; to: number }[] = [];
  const pieces = Math.max(1, Math.min(count, Math.floor(song.bars / length)));
  for (let j = 0; j < pieces; j++) {
    const start = Math.floor(j * song.bars / pieces);
    const end = Math.floor((j + 1) * song.bars / pieces);
    let best = start, score = 0;
    for (let i = start; i < end; i++) {
      let s = 0;
      for (let k = i; k < Math.min(end, i + length); k++) s += density[k];
      if (s > score) { score = s; best = i; }
    }
    if (score > 0) spans.push({ from: tl.rawTickToSec(best * BAR), to: tl.rawTickToSec(Math.min(end, best + length) * BAR) });
  }
  return spans;
}

/** Short ramps at bar boundaries avoid clicks while retaining sharp arrangement drops. */
export function followLevels(target: number[], rendered: number[], volume: number): AutoPoint[] {
  const loud = Math.max(...target);
  if (loud < -72) return [];
  const points: AutoPoint[] = [];
  let prev = volume;
  for (let i = 0; i < target.length; i++) {
    const delta = target[i] - rendered[i];
    const silent = target[i] < loud - 36;
    // Avoid boosting bleed or a missing part. Leave near-matches alone.
    const db = rendered[i] < -75 || Math.abs(delta) < 1.5 ? 0 : clamp(delta * 0.85, -12, target[i] < loud - 22 ? 0 : 5);
    const value = silent ? 0 : Math.round(Math.min(1.5, volume * gain(db)) * 1000) / 1000;
    if (Math.abs(value - prev) < 0.002) continue;
    if (i > 0) points.push({ tick: i * BAR - 4, value: prev });
    points.push({ tick: i * BAR, value });
    prev = value;
  }
  return points;
}

/** Fit an entire stem together (in particular, chord and lead share one energy budget).
 * The render is chunked so a long recording never needs another full-length stereo copy. */
export async function fitStem(song: Song, tracks: Track[], stem: AudioBuffer, bass: boolean, follow: boolean, signal: AbortSignal) {
  const copy = cloneSong(song);
  delete copy.master;
  copy.tracks = copy.tracks.filter(t => tracks.some(src => t.id === src.id));
  const tl = new Timeline(copy);
  const off = copy.audioOffset;
  const target: number[][] = [], mine: number[][] = [];
  for (const { from, to } of passages(song, tracks)) {
    signal.throwIfAborted();
    if (level(stem, from - off, to - off) < -72) continue;
    const pre = Math.max(0, from - 4);
    const r = await renderSong(copy, { from: pre, to, tail: 0, dynamics: false });
    if (level(r, from - pre, to - pre) < -75) continue;
    target.push(ltas(stem, from - off, to - off));
    mine.push(ltas(r, from - pre, to - pre));
  }
  if (!target.length) return null;
  const mean = (rows: number[][]) => rows[0].map((_, i) => rows.reduce((s, r) => s + r[i], 0) / rows.length);
  const fit = fitTone(mean(target), mean(mine), bass ? 30 : 60, bass ? 2000 : 12000);
  const { eqLow, eqMid, eqMidFreq, eqHigh } = fit;
  for (const t of copy.tracks) {
    Object.assign(t, { eqLow, eqMid, eqMidFreq, eqHigh });
    // Broadband EQ fitting overweights quiet upper partials of a measured sub.
    if (bass && t.toneMatch) {
      t.eqLow = clamp(eqLow,-1,1);
      t.eqMid = clamp(eqMid,-1,1);
    }
    t.volume = clamp(t.volume * gain(clamp(fit.volumeDb, -10, 10)), 0.015, 1.5);
  }
  const ref: number[] = [], levels: number[] = [];
  const time = (bar: number) => tl.rawTickToSec(bar * BAR);
  if (follow) {
    for (let b = 0; b < song.bars; b += 12) {
      signal.throwIfAborted();
      const end = Math.min(song.bars, b + 12);
      const from = Math.max(0, time(b) - 4);
      const r = await renderSong(copy, { from, to: time(end), tail: 0, dynamics: false, sampleRate: tracks.some(t=>t.drumMatch) ? 44100 : 24000 });
      for (let i = b; i < end; i++) {
        const to = Math.min(time(i + 1), stem.duration + off);
        ref.push(level(stem, time(i) - off, to - off));
        levels.push(level(r, time(i) - from, to - from));
      }
    }
  }
  // A single broadband correction keeps faders useful. Only automate residual changes.
  const peak = Math.max(...ref);
  const gaps = ref.flatMap((v, i) => v > peak - 18 && levels[i] > -70 ? [v - levels[i]] : []).sort((a,b) => a - b);
  const correction = clamp(gaps[gaps.length >> 1] ?? 0, -8, 8);
  for (const t of copy.tracks) {
    const v = Math.min(1.5, t.volume * gain(correction));
    const actual = 20 * Math.log10(v / t.volume);
    t.volume = v;
    const volume = followLevels(ref, levels.map(x => x + actual), v);
    if (volume.length) {
      t.matchedVolume = v;
      t.automation = { ...t.automation, volume };
    }
  }
  return { tracks: copy.tracks, fit, windows: target.length, silent: ref.filter(v => v < peak - 36).length };
}
