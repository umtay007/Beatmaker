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
import { spectralGap } from '../audio/tonepass';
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
  const chosen = new Map<number, { path: string; levelDb: number }>();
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
      if (best) chosen.set(v, { path: tried[Number(best.id.split(':')[2])].path, levelDb: best.levelDb });
    } finally {
      for (const id of ids) unregisterKit(id);
    }
  }
  if (!chosen.size) return [];

  // One kit from the winners, each voice as loud as the original has it relative to the others.
  c.progress('Putting the drums together…', 0.98);
  const top = Math.max(...[...chosen.values()].map((x) => x.levelDb));
  const levels: Record<number, number> = {};
  const picks: Record<number, string> = {};
  for (const [v, x] of chosen) {
    levels[v] = Math.max(0.12, Math.min(1, Math.pow(10, (x.levelDb - top) / 20)));
    picks[v] = x.path;
  }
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
    // Balance the voices: each level is nudged up or down while the drums match the original better.
    const levelsNow = trial.samples!.levels!;
    const score = async (lv: Record<number, number>) => {
      trial.samples!.levels = lv;
      registerKit(trial); // (drops the kit's cached sounds)
      // The match of the hits and levels, less 1.5 points for every dB the average spectrum is off.
      const s = solo(trial.id);
      return (await partScore(s, c.stem, c.offset, 'drums', spans)) - 1.5 * (await spectralGap(s, c.stem, c.offset, spans, 60, 12000));
    };
    const scoreNow = await score(levelsNow);
    let after = scoreNow;
    let lv = { ...levelsNow };
    for (let round = 0; round < 2; round++) {
      for (const v of chosen.keys()) {
        c.progress('Balancing the drums…', 0.98 + 0.02 * ((round * chosen.size + [...chosen.keys()].indexOf(v)) / (2 * chosen.size)));
        for (const f of [0.6, 1.6]) {
          const next = { ...lv, [v]: Math.max(0.08, Math.min(1.5, lv[v] * f)) };
          const s = await score(next);
          if (s > after + 0.4) {
            after = s;
            lv = next;
          }
        }
      }
    }
    trial.samples!.levels = lv;
    Object.assign(levels, lv);
    registerKit(trial);
    // Back to the plain match for the comparison with the built-in kit.
    after = await partScore(solo(trial.id), c.stem, c.offset, 'drums', spans);
    const names = [...chosen.keys()].map((v) => `${NAMES[v] ?? v}: ${base(picks[v].replace(/\\/g, '/'))}`).join(', ');
    if (after >= before) {
      // As loud as the original's drums, with the fader at 1 or under: the fader stops at 1.5 and the steps after this
      // one need room to move it, so what the fader cannot give goes into the kit's own levels. (With every hit as
      // hard as the original plays it, only the hardest few play at full strength, and a kit of recordings brought
      // to one peak was 3.5 dB short with the fader at its stop.)
      const seconds = Math.min(tl.tickToSec(song.bars * BAR), c.stem.duration + c.offset);
      const rms = (x: Float32Array) => Math.sqrt(x.reduce((sum, v) => sum + v * v, 0) / Math.max(1, x.length));
      const ours = rms(mono(await renderSong(solo(trial.id), { from: 0, to: seconds, tail: 0, dynamics: false, sampleRate: RATE }), 0, seconds));
      const theirs = rms(await resampled(c.stem, -c.offset, seconds - c.offset));
      let volume = c.drums.volume;
      if (ours > 0 && theirs > 0) {
        const want = (c.drums.volume * theirs) / ours;
        volume = Math.round(Math.max(0.02, Math.min(1, want)) * 1000) / 1000;
        for (const v of Object.keys(levels)) levels[Number(v)] *= want / volume;
      }
      // Keep it: the recordings go into the library, so the project carries them.
      const stored: Record<number, string> = {};
      for (const [v, p] of Object.entries(picks)) stored[Number(v)] = await putFile(base(p.replace(/\\/g, '/')) + '.wav', await fetchPick(p));
      const kit = await saveKit(`${song.name} drums`, stored, levels, kitFalls);
      registerKit(userKitDef(kit));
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
