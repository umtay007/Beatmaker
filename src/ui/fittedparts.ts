/**
 * The chords read again from the original as held notes on sounds measured from it (desktop app, where the
 * --sep tools are set up: vst/resynth.py). The built-in route hears notes with a general model and then looks
 * for the nearest ready-made instrument; this one reads which keys are held through each 8th note of the song,
 * and measures the sound those notes have: its overtones, how a note starts and holds, and how much it beats.
 * Where something else sounds above the keys (a bright layer doubling the chords two octaves up, say), that is
 * a second track with its own measured sound.
 *
 * It replaces the built-in chords and melody. It is not chosen by the match score: a version that copied the
 * original's spectrogram with thousands of short notes scored 69 of 100 and sounded bad, while held chords score
 * about 42 and are what the part is.
 */
import type { Role } from '../audio/compare';
import { encodeWav, renderSong } from '../audio/render';
import { ltas, TONE_BANDS } from '../audio/tonefit';
import { midiToFreq } from '../core/theory';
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
  const step = r.step ?? 0.01;
  const tracks: Track[] = (r.layers ?? []).map((l, i) => ({
    id: newTrackId(),
    name: i ? 'Chords (high)' : 'Chords',
    kind: 'synth',
    instrument: 'fitted',
    fitted: { harmonics: l.harmonics, envelope: l.envelope, step, unison: l.unison },
    color: c.colors[(song.tracks.length + i) % c.colors.length],
    volume: 0.8,
    pan: 0,
    reverb: 0.3, // the original's chords are wide and far back (as much at the sides as in the middle)
    mute: false,
    solo: false,
    visible: true,
    notes: l.notes
      .map((n) => {
        const start = Math.max(0, Math.round(tl.secToTick(n[1] + c.offset)));
        return { id: newNoteId(), pitch: n[0], start, dur: Math.max(1, Math.round(tl.secToTick(n[2] + c.offset)) - start), vel: Math.max(0.05, Math.min(1, n[3])) };
      })
      .filter((n) => n.start < end),
  }));
  if (!tracks.length || tracks[0].notes.length < 8) return [];

  // Each layer as loud as the stem is over the range of that layer's own notes (the stem as a whole also holds
  // what bled in from the bass and the voice). The layer above is set with the chords playing: their overtones
  // sound up there too.
  const seconds = Math.min(tl.tickToSec(end), c.stems.other.duration + c.offset);
  const power = (spectrum: number[], t: Track) => {
    const lo = midiToFreq(Math.min(...t.notes.map((n) => n.pitch))) / 2 ** (1 / 6);
    const hi = midiToFreq(Math.max(...t.notes.map((n) => n.pitch))) * 2 ** (1 / 6);
    return TONE_BANDS.reduce((sum, f, k) => (f >= lo && f <= hi ? sum + 10 ** (spectrum[k] / 10) : sum), 0);
  };
  const played = async (ts: Track[]) => ltas(await renderSong({ ...cloneSong(song), tracks: ts.map((t) => ({ ...t, mute: false, solo: false })) }, { from: 0, to: seconds, tail: 0, dynamics: false }), 0, seconds);
  const theirs = ltas(c.stems.other, -c.offset, seconds - c.offset);
  const fader = (v: number) => Math.round(Math.max(0.02, Math.min(1.5, v)) * 1000) / 1000;
  const [chords, above] = tracks;
  const ours = power(await played([chords]), chords);
  if (!(ours > 0)) return [];
  chords.volume = fader(chords.volume * Math.sqrt(power(theirs, chords) / ours));
  if (above) {
    const short = power(theirs, above) - power(await played([chords]), above);
    const alone = power(await played([above]), above);
    if (short > 0 && alone > 0) above.volume = fader(above.volume * Math.sqrt(short / alone));
    else tracks.pop(); // the chords' own overtones already fill that range
  }
  c.store.update((s) => {
    s.tracks = [...s.tracks.filter((t) => !MELODIC.includes(c.roleOf.get(t.id) as Role)), ...tracks];
  });
  for (const t of tracks) c.roleOf.set(t.id, 'chords');
  const first = r.layers![0];
  const report = [
    `Chords: read from the original as ${chords.notes.length} held notes, on a sound measured from it (${first.harmonics.filter((h) => h > 0).length - 1} overtones, notes start in ${Math.round(first.attack * 1000)} ms${first.unison ? `, voices ${Math.round(first.unison)} cents apart` : ''})${tracks.length > 1 ? `, with ${above.notes.length} notes of a second sound doubling them higher up` : ''}`,
  ];

  // The chords' notes through a preset of one of your plugins, where you have set one (--fit-plugin, --fit-preset):
  // it comes back as audio and plays in place of the measured sounds, as loud. The notes stay on their tracks
  // (muted) for the editor and the video.
  const sound = await app.fitSound?.();
  if (sound) {
    try {
      // (the render starts at song time 0: the notes' times move from the recording's clock to the song's)
      const res = await app.fitSoundRender(first.notes.map((n) => [n[0], Math.max(0, n[1] + c.offset), n[2] + c.offset, n[3]]));
      if (res.error || !res.wav) throw new Error(res.error ?? 'nothing came back');
      const buf = await new OfflineAudioContext(2, 1, 44100).decodeAudioData(res.wav.buffer.slice(res.wav.byteOffset, res.wav.byteOffset + res.wav.byteLength) as ArrayBuffer);
      const audio = await vocalTrack(buf, c.store.song, chords.color, { name: `Chords (${sound.plugin}: ${sound.name})`, withOriginal: false });
      audio.visible = false;
      const got = power(await played([audio]), chords);
      if (!(got > 0)) throw new Error('it played nothing');
      audio.volume = fader(audio.volume * Math.sqrt(power(await played(tracks), chords) / got));
      c.store.update((s) => {
        for (const t of tracks) t.mute = true;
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
