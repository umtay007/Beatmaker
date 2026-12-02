/**
 * The chords read again from the original as held notes on a sound measured from it (desktop app, where the
 * --sep tools are set up: vst/resynth.py). The built-in route hears notes with a general model and then looks
 * for the nearest ready-made instrument; this one reads which keys are held through each 8th note of the song,
 * and measures the sound those notes have: its overtones, how a note starts and holds, and how much it beats.
 *
 * It replaces the built-in chords and melody. It is not chosen by the match score: a version that copied the
 * original's spectrogram with thousands of short notes scored 69 of 100 and sounded bad, while held chords score
 * about 42 and are what the part is.
 */
import type { Role } from '../audio/compare';
import { mono, RATE, resampled } from '../audio/finder';
import { encodeWav, renderSong } from '../audio/render';
import { Timeline } from '../core/timing';
import { BAR, cloneSong, newNoteId, newTrackId, PPQ, type Track } from '../core/types';
import type { Store } from '../core/store';
import { desktop } from './desktop';
import { vocalTrack } from './vocaltrack';

export interface FittedContext {
  store: Store;
  roleOf: Map<string, Role>;
  stems: { drums: AudioBuffer; bass: AudioBuffer; other: AudioBuffer };
  offset: number;
  colors: string[];
}

const MELODIC: Role[] = ['chords', 'melody', 'extra'];
const rms = (x: Float32Array) => Math.sqrt(x.reduce((s, v) => s + v * v, 0) / Math.max(1, x.length));

/** Returns lines for the report (none where the tools are not set up). */
export async function fittedParts(c: FittedContext): Promise<string[]> {
  const app = desktop();
  if (!app?.resynthRun || !(await app.devocalReady())) return [];
  const song = c.store.song;
  const tl = new Timeline(song);
  const end = song.bars * BAR;
  // the song's 8th-note lines, on the recording's clock
  const grid: number[] = [];
  for (let tick = 0; tick <= end; tick += PPQ / 2) grid.push(tl.rawTickToSec(tick) - c.offset);
  const r = await app.resynthRun(new Uint8Array(await encodeWav(c.stems.other).arrayBuffer()), grid);
  if (r.error) return [`Chords read from the original: not used (${r.error})`];
  if (!r.notes?.length || !r.harmonics || !r.envelope || !r.step) return [];
  const notes = r.notes
    .map((n) => {
      const start = Math.max(0, Math.round(tl.secToTick(n[1] + c.offset)));
      return { id: newNoteId(), pitch: n[0], start, dur: Math.max(1, Math.round(tl.secToTick(n[2] + c.offset)) - start), vel: Math.max(0.05, Math.min(1, n[3])) };
    })
    .filter((n) => n.start < end);
  if (notes.length < 8) return [];
  const track: Track = {
    id: newTrackId(),
    name: 'Chords',
    kind: 'synth',
    instrument: 'fitted',
    fitted: { harmonics: r.harmonics, envelope: r.envelope, step: r.step, unison: r.unison ?? 0 },
    color: c.colors[song.tracks.length % c.colors.length],
    volume: 0.8,
    pan: 0,
    reverb: 0.3, // the original's chords are wide and far back (as much at the sides as in the middle)
    mute: false,
    solo: false,
    visible: true,
    notes,
  };
  // As loud as the stem, over the whole song (the later steps fit the tone and follow the level bar by bar).
  const seconds = Math.min(tl.tickToSec(end), c.stems.other.duration + c.offset);
  const level = async (t: Track) => rms(mono(await renderSong({ ...cloneSong(song), tracks: [{ ...t, mute: false, solo: false }] }, { from: 0, to: seconds, tail: 0, dynamics: false, sampleRate: RATE }), 0, seconds));
  const theirs = rms(await resampled(c.stems.other, -c.offset, seconds - c.offset));
  const ours = await level(track);
  if (!(ours > 0)) return [];
  track.volume = Math.round(Math.max(0.02, Math.min(1.5, (0.8 * theirs) / ours)) * 1000) / 1000;
  c.store.update((s) => {
    s.tracks = [...s.tracks.filter((t) => !MELODIC.includes(c.roleOf.get(t.id) as Role)), track];
  });
  c.roleOf.set(track.id, 'chords');
  const report = [
    `Chords: read from the original as ${notes.length} held notes, on a sound measured from it (${r.harmonics.length} overtones, notes start in ${Math.round((r.attack ?? 0) * 1000)} ms${r.unison ? `, voices ${Math.round(r.unison)} cents apart` : ''})`,
  ];

  // The same notes through a preset of one of your plugins, where you have set one (--fit-plugin, --fit-preset):
  // it comes back as audio and plays in place of the measured sound, as loud. The notes stay on the Chords track
  // (muted) for the editor and the video.
  const sound = await app.fitSound?.();
  if (sound) {
    try {
      // (the render starts at song time 0: the notes' times move from the recording's clock to the song's)
      const res = await app.fitSoundRender(r.notes.map((n) => [n[0], Math.max(0, n[1] + c.offset), n[2] + c.offset, n[3]]));
      if (res.error || !res.wav) throw new Error(res.error ?? 'nothing came back');
      const buf = await new OfflineAudioContext(2, 1, 44100).decodeAudioData(res.wav.buffer.slice(res.wav.byteOffset, res.wav.byteOffset + res.wav.byteLength) as ArrayBuffer);
      const audio = await vocalTrack(buf, c.store.song, track.color, { name: `Chords (${sound.plugin}: ${sound.name})`, withOriginal: false });
      audio.visible = false;
      const got = await level(audio);
      if (!(got > 0)) throw new Error('it played nothing');
      audio.volume = Math.round(Math.max(0.02, Math.min(1.5, (audio.volume * (await level(track))) / got)) * 1000) / 1000;
      c.store.update((s) => {
        track.mute = true;
        s.tracks.push(audio);
      });
      c.roleOf.set(audio.id, 'chords');
      report.push(`Chords played with your ${sound.plugin} preset "${sound.name}"`);
    } catch (e) {
      report.push(`Plugin sound for the chords (${sound.name}): not used (${(e as Error).message})`);
    }
  }
  return report;
}
