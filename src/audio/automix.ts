/**
 * Auto mix: render each part on its own over a busy stretch, measure its level, and set the faders
 * so the parts sit at a producer's usual balance against the drums. Then set the master gain so
 * the mix hits the limiter at a steady level. Faders only (plus a little sidechain on pads), so
 * everything stays adjustable afterwards.
 */
import { mixOffsets } from '../beats/commands';
import { roleOf, type Role } from '../beats/form';
import { Timeline } from '../core/timing';
import { BAR, cloneSong, DEFAULT_MASTER, type Song, type Track } from '../core/types';
import { renderSong } from './render';

/** Level of each part against the drums, in dB. */
export const MIX_TARGETS: Record<Role, number> = { drums: 0, bass: -1, vocal: 1, melody: -4, chords: -8, counter: -10 };
const RISER = -12;
/** RMS of the mix into the master chain, in dBFS. */
const MASTER_TARGET = -15;

export function rmsDb(buf: AudioBuffer): number {
  let s = 0;
  let n = 0;
  for (let c = 0; c < buf.numberOfChannels; c++) {
    const x = buf.getChannelData(c);
    for (let i = 0; i < x.length; i++) s += x[i] * x[i];
    n += x.length;
  }
  return n && s ? 10 * Math.log10(s / n) : -Infinity;
}

/** Up to 8 bars where the track plays: the first hook if it plays there, else from its first note. */
function windowFor(song: Song, t: Track): [number, number] | null {
  if (!t.notes.length) return null;
  const hook = song.sections?.find((s) => s.name.startsWith('Hook'));
  const plays = (a: number, b: number) => t.notes.some((n) => n.start < b && n.start + n.dur > a);
  if (hook && plays(hook.tick, hook.tick + 8 * BAR)) return [hook.tick, hook.tick + 8 * BAR];
  const first = Math.floor(Math.min(...t.notes.map((n) => n.start)) / BAR) * BAR;
  return [first, Math.min(song.bars * BAR, first + 8 * BAR)];
}

/** A part's level against the drums: the usual balance plus what your corrections taught it. */
const target = (t: Track) => (/^riser/i.test(t.name) ? RISER : MIX_TARGETS[roleOf(t)] + (roleOf(t) === 'drums' ? 0 : mixOffsets()[roleOf(t)] ?? 0));

export interface MixResult { song: Song; report: string[] }

/** A mixed copy of the song. */
export async function autoMix(source: Song, onProgress?: (fraction: number) => void): Promise<MixResult> {
  const song = cloneSong(source);
  const tl = new Timeline(song);
  const active = song.tracks.filter((t) => !t.mute && t.notes.length);
  const levels = new Map<Track, number>();
  let done = 0;
  for (const t of active) {
    const w = windowFor(song, t);
    if (!w) continue;
    const solo = { ...song, tracks: [{ ...t, volume: 1, solo: false, automation: t.automation?.volume ? { ...t.automation, volume: undefined } : t.automation }] };
    delete solo.master;
    const buf = await renderSong(solo, { from: tl.tickToSec(w[0]), to: tl.tickToSec(w[1]), tail: 0.2, dynamics: false, sampleRate: 22050 });
    // Only count the stretches with sound, so a sparse part is not pushed up for its silences.
    levels.set(t, activeRms(buf));
    onProgress?.(++done / (active.length + 1));
  }
  const anchor = active.find((t) => roleOf(t) === 'drums' && levels.has(t)) ?? active.find((t) => levels.has(t));
  const report: string[] = [];
  if (!anchor) return { song, report: ['Nothing to mix.'] };
  const anchorVol = 0.9;
  const ref = levels.get(anchor)! + 20 * Math.log10(anchorVol) - target(anchor);
  for (const [t, level] of levels) {
    if (!Number.isFinite(level)) continue;
    const v = Math.pow(10, (ref + target(t) - level) / 20);
    const vol = Math.max(0.05, Math.min(1.5, v));
    if (Math.abs(20 * Math.log10(vol / Math.max(0.01, t.volume))) >= 1) report.push(`${t.name} ${vol > t.volume ? '+' : '−'}${Math.abs(20 * Math.log10(vol / Math.max(0.01, t.volume))).toFixed(0)} dB`);
    t.volume = Math.round(vol * 100) / 100;
    // Pads and counter parts make room for the kick.
    if ((roleOf(t) === 'chords' || roleOf(t) === 'counter') && !t.duck && song.tracks.some((d) => d.kind === 'drums' && d.notes.some((n) => n.pitch === 36))) t.duck = 3;
  }
  // Master: the hook (or the first 8 bars) of the whole mix into the master chain.
  const hook = song.sections?.find((s) => s.name.startsWith('Hook'));
  const from = hook?.tick ?? 0;
  const mix = { ...song, master: { ...(song.master ?? DEFAULT_MASTER), gain: 0 } };
  const buf = await renderSong(mix, { from: tl.tickToSec(from), to: tl.tickToSec(Math.min(song.bars * BAR, from + 8 * BAR)), tail: 0.2, dynamics: false, sampleRate: 22050 });
  const level = rmsDb(buf);
  if (Number.isFinite(level)) {
    const gain = Math.max(-12, Math.min(9, Math.round(MASTER_TARGET - level)));
    song.master = { ...(song.master ?? DEFAULT_MASTER), gain };
    report.push(`master ${gain >= 0 ? '+' : '−'}${Math.abs(gain)} dB`);
  }
  onProgress?.(1);
  return { song, report };
}

/** RMS over the 50 ms blocks that are within 30 dB of the loudest one. */
export function activeRms(buf: AudioBuffer): number {
  const block = Math.max(1, Math.round(buf.sampleRate * 0.05));
  const chans = Array.from({ length: buf.numberOfChannels }, (_, c) => buf.getChannelData(c));
  const energies: number[] = [];
  for (let i = 0; i < buf.length; i += block) {
    let s = 0;
    const end = Math.min(buf.length, i + block);
    for (const x of chans) for (let j = i; j < end; j++) s += x[j] * x[j];
    energies.push(s / ((end - i) * chans.length));
  }
  const peak = Math.max(...energies);
  if (!(peak > 0)) return -Infinity;
  const loud = energies.filter((e) => e > peak * 1e-3);
  return 10 * Math.log10(loud.reduce((a, b) => a + b, 0) / loud.length);
}
