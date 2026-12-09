/**
 * Drums from your own sample library (desktop app, `--kits <folder>`): for each drum voice the song
 * uses a lot, every kick, snare or hat in the folder is tried alone on that voice's hits and compared
 * with the original's drum part; the best of each make one kit. The kit stays only if the drums then
 * match the original better than the best built-in kit did.
 */
import { partScore } from '../audio/compare';
import { fallTime, KIT_BY_ID, registerKit, unregisterKit, type KitDef } from '../audio/drums';
import { busyStretches, busiestStretch, findInstrument, mono, RATE, resampled } from '../audio/finder';
import { guessVoice } from '../audio/packmap';
import { encodeWav, renderSong } from '../audio/render';
import { userKitDef } from '../audio/packs';
import { putFile, saveKit } from '../core/library';
import type { Store } from '../core/store';
import { Timeline } from '../core/timing';
import { BAR, cloneSong, type Track } from '../core/types';
import { desktop } from './desktop';

export interface KitContext {
  store: Store;
  drums: Track;
  stem: AudioBuffer;
  offset: number;
  signal: AbortSignal;
  progress: (label: string, fraction: number) => void;
}

/** Most files tried per voice (spread evenly over the folder when there are more). */
const MAX_TRIED = 70;
/** A voice needs this many hits in the song to be worth a search. */
const MIN_HITS = 12;
const NAMES: Record<number, string> = { 36: 'kick', 38: 'snare', 39: 'clap', 37: 'rim', 42: 'hat', 46: 'open hat', 49: 'crash', 51: 'ride' };

const base = (p: string) => p.split('/').pop()!.replace(/\.[a-z0-9]+$/i, '');
const spread = <T>(xs: T[], n: number): T[] => (xs.length <= n ? xs : Array.from({ length: n }, (_, i) => xs[Math.floor((i * xs.length) / n)]));

/** Kits whose recordings were shaped to the original's hits: their tone is already the original's, hit by hit. */
export const shapedKits = new Set<string>();

export async function buildKitFromLibrary(c: KitContext): Promise<string[]> {
  const app = desktop();
  if (!app?.kitFiles) return [];
  const files = (await app.kitFiles()).sort((a, b) => a.rel.localeCompare(b.rel, undefined, { numeric: true }));
  if (files.length < 20) return [];
  const read = async (p: string) => {
    const u = await app.readFile(p);
    return u.buffer.slice(u.byteOffset, u.byteOffset + u.byteLength) as ArrayBuffer;
  };
  const song = c.store.song;
  const cur = KIT_BY_ID.get(c.drums.instrument);
  const fb = cur && (cur.group === 'Synthesized' || !cur.group) ? cur : (KIT_BY_ID.get(cur?.fallback ?? 'trap') ?? KIT_BY_ID.get('trap')!);
  const counts = new Map<number, number>();
  for (const n of c.drums.notes) counts.set(n.pitch, (counts.get(n.pitch) ?? 0) + 1);
  const voices = [...counts].filter(([, n]) => n >= MIN_HITS).sort((a, b) => b[1] - a[1]).slice(0, 6).map(([p]) => p);
  const chosen = new Map<number, { path: string }>();
  // How fast each voice's hits die away in the original (the middle one of its hits): recordings that ring longer
  // are faded to match, before they are compared, so a dry snap is not replaced by a snare with a long tail.
  const tl = new Timeline(song);
  const sr = c.stem.sampleRate;
  const left = c.stem.getChannelData(0);
  const falls: Record<number, number> = {};
  const timesOf = new Map<number, number[]>();
  for (const v of voices) {
    const times = c.drums.notes.filter((n) => n.pitch === v).map((n) => tl.tickToSec(n.start) - c.offset);
    const each = times
      .map((t) => fallTime(left.subarray(Math.max(0, Math.round((t - 0.005) * sr)), Math.max(0, Math.round((t + 0.6) * sr))), sr))
      .sort((x, y) => x - y);
    if (each.length) falls[v] = Math.max(0.02, each[each.length >> 1]);
    timesOf.set(v, times);
  }

  for (const [vi, v] of voices.entries()) {
    const tried = spread(files.filter((f) => guessVoice(f.rel) === v), MAX_TRIED);
    if (tried.length < 2) continue;
    c.progress(`Trying your ${NAMES[v] ?? 'drum'} sounds (${tried.length})…`, vi / voices.length);
    // Just this voice's hits, so the comparison is about this sound alone.
    const tmp = cloneSong(song);
    tmp.tracks = tmp.tracks.filter((t) => t.id === c.drums.id);
    const track = tmp.tracks[0];
    track.notes = track.notes.filter((n) => n.pitch === v);
    track.mute = track.solo = false;
    const ids = tried.map((f, i) => {
      const id = `trykit:${v}:${i}`;
      const def: KitDef = { id, label: base(f.rel), group: 'Your packs', voices: fb.voices, fallback: fb.id, samples: { fetch: read, files: { [v]: f.path }, falls } };
      registerKit(def);
      return id;
    });
    try {
      const span = busiestStretch(tmp, track);
      const res = await findInstrument({ song: tmp, trackId: track.id, from: span.from, to: span.to, reference: c.stem, offset: c.offset, candidates: ids, signal: c.signal });
      const best = res[0];
      if (best) chosen.set(v, { path: tried[Number(best.id.split(':')[2])].path });
    } finally {
      for (const id of ids) unregisterKit(id);
    }
  }
  if (!chosen.size) return [];

  // One kit from the winners.
  c.progress('Putting the drums together…', 0.98);
  const levels: Record<number, number> = {};
  const picks: Record<number, string> = {};
  for (const [v, x] of chosen) picks[v] = x.path;
  // The winners then take on the shape of the original's hits (vst/drumshape.py, where the --sep tools are set up):
  // how each is spread over pitch and time, so a clap's mids may ring on while its highs are cut short, as in the
  // song. A recording shaped this way needs no fading.
  const shaped = new Map<string, ArrayBuffer>();
  if (app.drumShape && (await app.devocalReady())) {
    try {
      const parts = await Promise.all([...chosen].map(async ([v, x]) => ({ key: String(v), name: x.path.split(/[\\/]/).pop()!, times: timesOf.get(v) ?? [], sample: new Uint8Array(await read(x.path)) })));
      const res = await app.drumShape(new Uint8Array(await encodeWav(c.stem).arrayBuffer()), parts);
      if (res.error) console.warn('Shaping the drum sounds failed', res.error);
      for (const part of res.parts ?? []) shaped.set(picks[Number(part.key)], part.wav.buffer.slice(part.wav.byteOffset, part.wav.byteOffset + part.wav.byteLength) as ArrayBuffer);
    } catch (e) {
      console.warn('Shaping the drum sounds failed', e);
    }
  }
  const fetchPick = async (p: string) => shaped.get(p)?.slice(0) ?? read(p);
  const kitFalls = shaped.size === chosen.size ? undefined : falls;
  const trial: KitDef = { id: 'trykit:all', label: 'Your kit', group: 'Your packs', voices: fb.voices, fallback: fb.id, samples: { fetch: fetchPick, files: picks, levels, falls: kitFalls } };
  registerKit(trial);
  let report: string[] = [];
  try {
    const spans = busyStretches(song, c.drums, 8, 3);
    const solo = (instrument: string) => {
      const s = cloneSong(c.store.song);
      s.tracks = s.tracks.filter((t) => t.id === c.drums.id);
      s.tracks[0].mute = s.tracks[0].solo = false;
      s.tracks[0].instrument = instrument;
      return s;
    };
    const before = await partScore(solo(c.drums.instrument), c.stem, c.offset, 'drums', spans);
    // Each drum as loud as the original plays it: one render with every sound at full level and the fader at 1, then
    // the harder half of each drum's hits is measured against the same hits in the original, where no other drum
    // lands within 40 ms. (Nudging the levels to raise the match score left one song's snare 5 dB under the
    // original's and its hats 6 dB over; and with every hit as hard as the original plays it, only the hardest few
    // play at full strength, so a kit of recordings brought to one peak came out 3.5 dB short with the fader at
    // its stop. The levels found here are the kit's own, and may be above 1.)
    c.progress('Balancing the drums…', 0.99);
    const seconds = Math.min(tl.tickToSec(song.bars * BAR), c.stem.duration + c.offset);
    for (const v of chosen.keys()) levels[v] = 1;
    const theirs = await resampled(c.stem, -c.offset, seconds - c.offset);
    const hit = (x: Float32Array, t: number) => {
      const from = Math.max(0, Math.round((t - 0.005) * RATE));
      const to = Math.min(x.length, from + Math.round(0.06 * RATE));
      let e = 0;
      for (let i = from; i < to; i++) e += x[i] * x[i];
      return 10 * Math.log10(e / Math.max(1, to - from) + 1e-12);
    };
    const hitsOf = (v: number) => c.drums.notes.filter((n) => n.pitch === v).map((n) => ({ t: tl.tickToSec(n.start), vel: n.vel }));
    const everyHit = [...chosen.keys()].flatMap((v) => hitsOf(v).map((h) => ({ ...h, v })));
    // Twice: a drum that never plays alone (a snare with a hat on every hit) is measured with the others in it, so
    // it comes out right only once they are.
    for (let round = 0; round < 2; round++) {
      trial.samples!.levels = levels;
      registerKit(trial); // (drops the kit's cached sounds)
      const flat = solo(trial.id);
      flat.tracks[0].volume = 1;
      const mine = mono(await renderSong(flat, { from: 0, to: seconds, tail: 0, dynamics: false, sampleRate: RATE }), 0, seconds);
      for (const v of chosen.keys()) {
        const own = hitsOf(v);
        const alone = own.filter((h) => !everyHit.some((o) => o.v !== v && Math.abs(o.t - h.t) < 0.04));
        const from = alone.length >= 4 ? alone : own;
        const usual = from.map((h) => h.vel).sort((x, y) => x - y)[from.length >> 1] ?? 0;
        const short = from.filter((h) => h.vel >= usual).map((h) => hit(theirs, h.t) - hit(mine, h.t)).sort((x, y) => x - y);
        if (short.length) levels[v] *= Math.pow(10, Math.max(-30, Math.min(30, short[short.length >> 1])) / 20);
      }
    }
    trial.samples!.levels = levels;
    registerKit(trial);
    const volume = 1;
    const after = await partScore(solo(trial.id), c.stem, c.offset, 'drums', spans);
    const names = [...chosen.keys()].map((v) => `${NAMES[v] ?? v}: ${base(picks[v].replace(/\\/g, '/'))}`).join(', ');
    if (after >= before) {
      // Keep it: the recordings go into the library, so the project carries them.
      const stored: Record<number, string> = {};
      for (const [v, p] of Object.entries(picks)) stored[Number(v)] = await putFile(base(p.replace(/\\/g, '/')) + '.wav', await fetchPick(p));
      const kit = await saveKit(`${song.name} drums`, stored, levels, kitFalls);
      registerKit(userKitDef(kit));
      if (shaped.size === chosen.size) shapedKits.add(kit.id);
      const was = KIT_BY_ID.get(c.drums.instrument)?.label ?? c.drums.instrument;
      c.store.update(() => Object.assign(c.drums, { instrument: kit.id, volume }));
      report = [`Drums: your own sounds (${names})${shaped.size ? ', each shaped to the original’s hits' : ''}, matching the original ${Math.round(after)} of 100 (the best built-in kit, ${was}: ${Math.round(before)})`];
    } else {
      report = [`Drums: your own sounds (${names}) matched ${Math.round(after)} of 100, no better than the built-in kit (${Math.round(before)}), so the built-in kit stays`];
    }
  } finally {
    unregisterKit(trial.id);
  }
  return report;
}
