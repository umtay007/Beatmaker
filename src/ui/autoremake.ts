/**
 * Remake a song automatically: analyse the reference, reconstruct its parts and match the mix.
 *
 * 1. Tempo, first beat, key and tuning; a fresh song on that grid.
 * 2. Optionally split the original into drums, bass, other and vocals (HTDemucs in the browser).
 * 3. Transcribe each part from its own stem (drums from the beat detector, notes from Basic Pitch).
 * 4. Tidy each part by its repeats, and mark the sections.
 * 5. Find the closest instrument or kit for each part, at the original's level.
 * 6. Fit each track's EQ and level to its stem, then match the master to the original.
 */
import { detectAudioKey } from '../audio/key';
import { busiestStretch, finderCandidates, matchAcrossSong } from '../audio/finder';
import { transcribePitches, drumGrid } from '../audio/transcribe';
import { drumNotes, harmonicParts, splitParts } from '../audio/parts';
import { rebuildHarmony } from '../audio/harmony';
import { averageTone, matchHarmony } from '../audio/harmonymatch';
import { stemBass, transcribeBass } from '../audio/bassline';
import { beatSwitch, detectTempo } from '../audio/tempo';
import { detectSections } from '../audio/structure';
import { fitStem } from '../audio/stemfit';
import { sampleDrums, analyzeDrums } from '../audio/remakedrums';
import { instrumentFor } from '../audio/instruments';
import type { AudioEngine } from '../audio/engine';
import type { Store } from '../core/store';
import { tidyRepeats } from '../core/tidy';
import { makeLoop } from '../core/loops';
import { Timeline } from '../core/timing';
import { BAR, MAX_BARS, newNoteId, newTrackId, PPQ, STEP, type Note, type Song, type Track } from '../core/types';
import type { Actions } from './actions';
import { vocalTrack } from './vocaltrack';
import { transcribeLyrics } from '../audio/lyricsasr';
import { barTimes, toSongLines } from '../core/lyrics';

export type StemName = 'drums' | 'bass' | 'other' | 'vocals';
export type Separator = (buf: AudioBuffer, onProgress: (fraction: number, message: string) => void, signal: AbortSignal) => Promise<Record<StemName, AudioBuffer>>;

export interface RemakeOptions {
  /** Split the original into parts first (much better transcriptions; a big one-time download). */
  separate: boolean;
  /** Try every instrument instead of a shortlist per part. */
  thorough: boolean;
  /** Put the original's vocals on a track of their own. */
  keepVocals: boolean;
  /** Tidy each part by its repeats. */
  tidy: boolean;
  /** Write out the lyrics from the vocals, timed (needs the parts separated). */
  lyrics?: boolean;
  /** Preserve these recordings as sampler tracks, muting the corresponding MIDI. */
  sourceParts?: Exclude<StemName, 'vocals'>[];
  sampleDrums?: boolean;
  followLevels?: boolean;
  /** Optional user-supplied tempo for half-time or ambiguous beats. */
  bpm?: number;
}

export interface RemakeContext {
  store: Store;
  engine: AudioEngine;
  actions: Actions;
  separator?: Separator;
}

/** The instruments tried per part unless every one is. */
const SHORTLIST: Record<'chords' | 'melody', string[]> = {
  chords: ['strings', 'pad', 'epiano', 'piano', 'organ', 'darkstrings', 'choir', 'supersaw', 'gstrings', 'gtremolo', 'goohs', 'gchoir', 'spiano', 'gepiano', 'sharp', 'selectric', 'sguitar', 'snylon', 'sorgan', 'sharmonium', 'shorn', 'gbrass', 'gpizz', 'gmarimba', 'gvibes', 'gmusicbox', 'gcelesta', 'sviolin', 'scello', 'sflute'],
  melody: ['pluck', 'bell', 'sinelead', 'lead', 'flute', 'piano', 'epiano', 'spiano', 'gepiano', 'gmarimba', 'gvibes', 'gcelesta', 'gmusicbox', 'gglock', 'gbells', 'sxylo', 'sharp', 'selectric', 'snylon', 'sguitar', 'sflute', 'gpanflute', 'gocarina', 'gwhistle', 'sclarinet', 'goboe', 'strumpet', 'ssax', 'sviolin', 'gstrings', 'gchoir', 'goohs', 'gpizz'],
};

function aborted(signal: AbortSignal): void {
  if (signal.aborted) throw new DOMException('Cancelled', 'AbortError');
}

const pause = () => new Promise((r) => setTimeout(r, 20));

export function separatedParts(engine: AudioEngine) {
  const s = engine.stems;
  return s?.drums && s.bass && s.other && s.vocals ? { drums: s.drums, bass: s.bass, other: s.other, vocals: s.vocals } : null;
}

/** Does the recording already contain music before its first strong beat? */
function hasPickup(buf: AudioBuffer, beat: number) {
  const end = Math.min(buf.length, Math.floor((beat - 0.012) * buf.sampleRate));
  for (let c = 0; c < buf.numberOfChannels; c++) {
    const x = buf.getChannelData(c);
    for (let i = 0; i < end; i++) if (Math.abs(x[i]) > 0.006) return true;
  }
  return false;
}

export async function autoRemake(
  c: RemakeContext,
  opts: RemakeOptions,
  step: (label: string, fraction: number) => void,
  signal: AbortSignal,
): Promise<string[]> {
  const { store, engine, actions } = c;
  const buf = engine.backingBuffer;
  if (!buf) throw new Error('Load the original song first');
  engine.stop();
  engine.setAb('off');
  const report: string[] = [];
  const ready = opts.separate ? separatedParts(engine) : null;
  const weights = { grid: 3, separate: opts.separate && (c.separator || ready) ? 40 : 0, notes: 25, tidy: 2, lyrics: opts.lyrics && opts.separate && (c.separator || ready) ? 8 : 0, find: 20, tone: 5, mix: 5 };
  const total = Object.values(weights).reduce((a, b) => a + b, 0);
  let done = 0;
  const phase = (key: keyof typeof weights, label: string) => {
    const base = done;
    done += weights[key];
    return (f: number, msg = label) => step(msg, (base + weights[key] * Math.max(0, Math.min(1, f))) / total);
  };

  // 1. The grid
  const grid = phase('grid', 'Finding the tempo, first beat and key…');
  grid(0);
  await pause();
  const tempo = detectTempo(buf);
  if (opts.bpm && opts.bpm >= 40 && opts.bpm <= 240) {
    tempo.bpm = opts.bpm;
    tempo.firstBeat %= 60 / tempo.bpm;
  }
  // A beat just before time zero often wraps to one full beat. Don't lose the opening hit.
  const beat = 60 / tempo.bpm;
  if (Math.abs(tempo.firstBeat - beat) < 0.04) tempo.firstBeat -= beat;
  if (Math.abs(tempo.firstBeat) < 0.006) tempo.firstBeat = 0;
  const key = detectAudioKey(buf);
  const colors = actions.palette();
  const name = engine.backingName.replace(/\.[a-z0-9]+$/i, '') || 'Song';
  const song: Song = {
    name: `${name} (remake)`,
    artist: '',
    bpm: tempo.bpm,
    tempoChanges: [],
    swing: 0,
    bars: 4,
    key: key.key,
    scale: key.scale,
    tuning: Math.abs(key.tuning) >= 6 ? Math.round(key.tuning) : 0,
    tracks: [],
    loop: { enabled: false, start: 0, end: 4 * BAR },
    audioOffset: -Math.round(tempo.firstBeat * 1000) / 1000,
    synthsWithAudio: true,
    referenceOnly: true,
  };
  aborted(signal);

  // 2. Parts
  let stems: Record<StemName, AudioBuffer> | null = null;
  if (weights.separate) {
    const sep = phase('separate', 'Separating drums, bass, melody and vocals…');
    try {
      stems = ready ?? await c.separator!(buf, (f, msg) => sep(f, msg), signal);
      aborted(signal);
      if (engine.backingBuffer !== buf) throw new DOMException('Original changed', 'AbortError');
      engine.stems = stems;
      report.push('Separated the original into drums, bass, melody and vocals');
    } catch (e) {
      if ((e as Error).name === 'AbortError') throw e;
      report.push(`Couldn't separate the parts (${(e as Error).message}); worked from the full mix`);
    }
  }
  aborted(signal);

  const change = opts.bpm ? null : beatSwitch(buf, stems?.bass);
  if (change) {
    song.bpm = change.bpm;
    song.audioOffset = -change.firstBeat;
    song.tempoChanges = [{ tick: change.bars * BAR, bpm: change.next }];
  }
  if (hasPickup(buf, -song.audioOffset)) {
    song.audioOffset += 60 / song.bpm;
    for (const point of song.tempoChanges) point.tick += PPQ;
    report.push('Kept the pickup before the first beat');
  }
  if (change) report.push(`Tempo changes to ${change.next} BPM at ${Math.round(new Timeline(song).rawTickToSec(song.tempoChanges[0].tick))} s`);
  song.bars = Math.min(MAX_BARS, Math.max(4, Math.ceil(new Timeline(song).secToTick(buf.duration + song.audioOffset) / BAR)));
  report.unshift(`${song.bpm} BPM, ${song.bars} bars${song.tuning ? `, tuned ${song.tuning > 0 ? '+' : ''}${song.tuning} cents` : ''}`);
  const sources = new Set(stems ? opts.sourceParts : []);
  if (!stems && (opts.sourceParts?.length || opts.keepVocals)) {
    throw new Error('The requested original tracks need separation. Check the model download or turn those tracks off.');
  }

  // 3. Notes
  const notesStep = phase('notes', 'Transcribing…');
  const tl = new Timeline(song);
  const off = song.audioOffset;
  const endTick = Math.min(song.bars * BAR, Math.ceil(tl.secToTick(buf.duration + off)));
  const ticks: number[] = [];
  for (let t = 0; t < endTick; t += STEP) ticks.push(t);
  notesStep(0, 'Finding the drums…');
  await pause();
  const kitModel = stems ? analyzeDrums(stems.drums,song) : undefined;
  const drums = kitModel?.notes ?? drumNotes(drumGrid(buf, ticks.map((t) => tl.tickToSec(t) - off)), ticks);
  if (stems) report.push('Drums: ' + drums.length + ' hits timed from the recording');
  const kicks = new Set<number>(drums.filter((n) => n.pitch === 36).map((n) => n.start));
  aborted(signal);
  let bass: Note[] = [];
  let chords: Note[] = [];
  let melody: Note[] = [];
  const listen = (label: string, a: number, b: number) => (p: number) => {
    aborted(signal);
    notesStep(a + (b - a) * p, `${label} ${Math.round(p * 100)}%`);
  };
  const stepTimes = ticks.map((t) => tl.tickToSec(t) - off);
  // The bass by its own tracker (note models hardly hear an 808); the model's reading if that finds little.
  notesStep(0.05, 'Following the bass…');
  await pause();
  if (stems) {
    bass = await stemBass(stems.bass, tl, off, song.tuning, signal);
    aborted(signal);
    if (!bass.length) {
      try {
        const b = await transcribePitches(stems.bass, 0, stems.bass.duration, {}, listen('Listening to the bass…', 0.1, 0.4));
        bass = splitParts(b.struck, tl, { offset: off }).bass;
      } catch (e) {
        aborted(signal);
        report.push('Could not recover a bass line. ' + (e as Error).message);
      }
    }
    aborted(signal);
    try {
      const o = await transcribePitches(stems.other, 0, stems.other.duration,
        { sustain: true, frame: 0.21, onset: 0.4, minNote: 0.05 }, listen('Listening to the melody and chords…', 0.4, 0.87))
        .catch(e => {
          aborted(signal);
          report.push('Used spectral analysis alone because the pitch model failed. ' + e.message);
          return { sustained: [], struck: [] };
        });
      notesStep(0.88, 'Checking chord tones, attacks and pitch movement…');
      ({ chords, melody } = await rebuildHarmony(stems.other, song, o.sustained!, o.struck, signal));
      if (!chords.length && !melody.length) ({ chords, melody } = harmonicParts(o.sustained!, o.struck, tl, off));
      report.push(`Harmony: ${chords.length} chord notes and ${melody.length} lead notes`);
    } catch (e) {
      if (!sources.has('other') || signal.aborted) throw e;
      report.push('Using the harmony recording without note backups. ' + (e as Error).message);
    }
  } else {
    const tracked = await transcribeBass(buf, { stepTimes, stepTicks: ticks, tuning: song.tuning, mix: true });
    aborted(signal);
    const r = await transcribePitches(buf, 0, buf.duration, {}, listen('Listening for notes…', 0.1, 1));
    const sp = splitParts(r.notes, tl, { offset: off, kicks });
    // A sub-bass line the tracker follows is an 808 the model would mostly miss.
    const modelBass = splitParts(r.struck, tl, { offset: off, kicks }).bass;
    bass = tracked.length >= 8 && median(tracked.map((n) => n.pitch)) < 45 ? tracked : modelBass;
    chords = sp.chords;
    // Preserve lower leads too. In a full mix they can include the singer.
    melody = sp.melody;
    report.push('Working from the full mix. Some lead notes may follow the vocals.');
  }
  aborted(signal);

  // 4. Tidy and sections
  const tidyStep = phase('tidy', 'Tidying repeats and finding sections…');
  tidyStep(0);
  await pause();
  const parts: { name: string; kind: Track['kind']; instrument: string; notes: Note[]; role: 'drums' | 'bass' | 'chords' | 'melody' }[] = [
    { name: 'Drums', kind: 'drums', instrument: 'trap', notes: drums, role: 'drums' },
    { name: 'Bass', kind: 'synth', instrument: median(bass.map((n) => n.pitch)) < 43 ? 'bass808' : 'sebass', notes: bass, role: 'bass' },
    { name: 'Chords', kind: 'synth', instrument: 'gstrings', notes: chords, role: 'chords' },
    { name: 'Melody', kind: 'synth', instrument: 'spiano', notes: melody, role: 'melody' },
  ];
  const loopsOf = new Map<string, { period: number; groups: number[][] }>();
  for (const p of parts) {
    const inRange = p.notes.filter((n) => n.start < endTick);
    const keepTiming = stems && (p.role === 'drums' || p.role === 'bass' || inRange.some(n => n.tone));
    if (opts.tidy && !keepTiming && inRange.length >= 8) {
      const r = tidyRepeats(inRange, { bars: song.bars, alike: 0.72 });
      p.notes = r.notes;
      if (r.tidied) {
        report.push(`${p.name}: repeats tidied (a ${r.period}-bar loop, ${r.tidied} passes), and linked so editing one pass edits them all`);
        loopsOf.set(p.name, { period: r.period, groups: r.groups });
      }
    } else p.notes = inRange;
  }
  let sampledKit: string | undefined;
  const drumPart = parts[0];
  if (stems && !sources.has('drums') && opts.sampleDrums && drumPart.notes.length) {
    const kit = await sampleDrums(stems.drums, song, drumPart.notes, signal);
    if (kit) {
      sampledKit = drumPart.instrument = kit.id;
      report.push('Built a playable kit from isolated drum hits (' + Object.keys(kit.files).length + ' sampled voices).');
    }
  }
  const stemFor = (role: typeof parts[number]['role']) => role === 'chords' || role === 'melody' ? 'other' : role;
  song.tracks = parts
    .filter((p) => p.notes.length)
    .map((p, i) => ({
      id: newTrackId(),
      name: p.name,
      kind: p.kind,
      instrument: p.instrument,
      drumMatch: p.role === 'drums' && kitModel && !sampledKit ? { preset:p.instrument, voices:kitModel.models } : undefined,
      color: colors[i % colors.length],
      volume: 0.8,
      pan: 0,
      reverb: p.role === 'drums' || p.role === 'bass' ? 0 : 0.12,
      mute: sources.has(stemFor(p.role)),
      solo: false,
      visible: true,
      notes: p.notes.map((n) => ({ ...n, id: newNoteId() })),
    }));
  const roleOf = new Map(song.tracks.map((t) => [t.id, parts.find((p) => p.name === t.name)!.role]));
  // The tidied repeats become linked loops, one per group of alike passes.
  for (const t of song.tracks) {
    const l = loopsOf.get(t.name);
    if (!l) continue;
    l.groups.forEach((starts, gi) => {
      const ok = starts.filter((s, i) => s + l.period * BAR <= song.bars * BAR && (i === 0 || s >= starts[i - 1] + l.period * BAR));
      if (ok.length < 2) return;
      const loop = makeLoop(song, ok[0], ok[0] + l.period * BAR, [t.id], `${t.name} ${String.fromCharCode(65 + gi)}`);
      loop.starts = ok;
    });
  }
  song.sections = detectSections({ song, mix: buf, offset: off, vocals: stems?.vocals, drums: stems?.drums });
  report.push(`Sections: ${song.sections.map((s) => s.name).join(', ')}`);
  const labels = { drums: 'Drums', bass: 'Bass', other: 'Harmony + lead', vocals: 'Vocals' };
  const originals: StemName[] = [...sources];
  if (opts.keepVocals) originals.push('vocals');
  if (stems) for (const part of originals) {
    aborted(signal);
    const t = await vocalTrack(stems[part], song, colors[song.tracks.length % colors.length], { name: labels[part] + ' (original)', withOriginal: true });
    t.volume = 1;
    t.visible = part === 'vocals';
    t.sampler!.release = 0.005;
    song.tracks.push(t);
    report.push(labels[part] + ': using the separated recording' + (part === 'vocals' ? '' : ' with corresponding note tracks muted'));
  }
  if (weights.lyrics && stems?.vocals) {
    const lyr = phase('lyrics', 'Writing out the lyrics…');
    try {
      const { lines } = await transcribeLyrics(stems.vocals, { signal, bars: barTimes(song), onProgress: (msg, f) => lyr(f, msg) });
      const timed = toSongLines(song, lines);
      if (timed.length) song.lyrics = timed;
      report.push(timed.length ? `Lyrics: ${timed.length} lines written out from the vocals, timed (check the words in Visual → Lyrics)` : 'Lyrics: no singing found in the vocals');
    } catch (e) {
      if ((e as Error).name === 'AbortError') throw e;
      report.push(`Lyrics: couldn't write them out (${(e as Error).message})`);
    }
  }
  aborted(signal);
  if (!song.tracks.some(t => !t.mute)) throw new Error('No playable notes found. Try another recording or keep separated tracks.');
  store.loadSong(song);
  // The video's title follows the new song, as it does for any song opened.
  store.setVisual({ titleText: song.name, subtitleText: song.artist || store.visual.subtitleText });
  engine.applySynthMute();
  aborted(signal);

  // 5. Instruments
  const find = phase('find', 'Finding instruments…');
  const pitched = store.song.tracks.filter((t) => roleOf.has(t.id) && !t.mute);
  const harmonic = pitched.filter(t => t.notes.some(n => n.tone && !n.tone.sub));
  const sub = pitched.find(t => t.notes.some(n => n.tone?.sub));
  if (sub) {
    const slides = sub.notes.filter(n => n.tone && Math.max(...n.tone.cents) - Math.min(...n.tone.cents) > 90);
    store.update(() => {
      sub.instrument = 'bass808s';
      sub.toneMatch = { preset: sub.instrument, mix: 1, harmonics: averageTone(sub), gain: 2 };
    });
    report.push(`Bass: ${sub.notes.length} notes with measured overtones and decay, ${slides.length} bends over 90 cents.`);
  }
  const individual = pitched.filter(t => !harmonic.includes(t) && t !== sub);
  for (const [i, t] of individual.entries()) {
    aborted(signal);
    const role = roleOf.get(t.id)!;
    const stem = stems ? (role === 'drums' ? stems.drums : role === 'bass' ? stems.bass : stems.other) : undefined;
    if (t.drumMatch) {
      report.push('Synthesized drum voices from attack and decay measurements: ' + Object.keys(t.drumMatch.voices).length);
      continue;
    }
    if (role === 'drums' && sampledKit) continue;
    const span = busiestStretch(store.song, t, 4);
    const all = finderCandidates(t, false);
    const cands =
      role === 'drums' ? all.filter(x => x.group !== 'Your packs').map(x => x.id)
      : role === 'bass' ? bassCandidates(t, all.filter((x) => x.group === 'Bass').map((x) => x.id))
      : opts.thorough ? all.map((x) => x.id)
      : SHORTLIST[role];
    try {
      const { results: res, windows } = await matchAcrossSong({
        song: store.song,
        trackId: t.id,
        from: span.from,
        to: span.to,
        reference: stem ?? buf,
        offset: off,
        candidates: cands,
        signal,
        onProgress: (d, n, label) => find((i + d / Math.max(1, n)) / pitched.length, `Finding the ${t.name.toLowerCase()} sound: ${label || 'done'}`),
      }, t);
      aborted(signal);
      const best = res[0];
      if (best) {
        const gain = Math.pow(10, Math.max(-18, Math.min(18, best.levelDb)) / 20);
        store.update(() => {
          t.instrument = best.id;
          t.volume = Math.round(Math.max(0.02, Math.min(1.5, t.volume * gain)) * 1000) / 1000;
        });
        // A near tie: the numbers can't tell them apart, so say so (Find on the track lets you listen).
        const close = res[1] && res[1].score - best.score < 0.06 * best.score;
        report.push(`${t.name}: ${best.label} (checked ${windows} passage${windows === 1 ? "" : "s"})${res[1] ? (close ? ` (a close call with ${res[1].label}: try both with Find on the track)` : ` (next closest: ${res[1].label})`) : ''}`);
      }
    } catch (e) {
      if ((e as Error).name === 'AbortError') throw e;
      report.push(`${t.name}: kept ${instrumentFor(t.instrument).label} (${(e as Error).message})`);
    }
  }

  if (stems && harmonic.length) {
    const candidates = harmonic.map(t => opts.thorough ? finderCandidates(t).map(c => c.id)
      : SHORTLIST[roleOf.get(t.id) === 'chords' ? 'chords' : 'melody']);
    const choices = await matchHarmony(song, harmonic, stems.other, candidates, signal, (f,label) =>
      find((individual.length + harmonic.length*f) / pitched.length, 'Matching instruments together · ' + label));
    aborted(signal);
    store.update(() => {
      for (const {track, instrument, volume, toneMatch} of choices) {
        Object.assign(track, { instrument, volume, toneMatch });
        report.push(`${track.name}: ${instrumentFor(instrument).label} · ${Math.round(100*toneMatch.mix)}% harmonic synthesis (adjust in FX)`);
      }
    });
  }

  // 6. Tone and mix
  const tone = phase('tone', 'Fitting each part’s tone…');
  if (stems) {
    const groups = ['drums', 'bass', 'other'] as const;
    for (const [i, group] of groups.entries()) {
      aborted(signal);
      const tracks = pitched.filter(t => stemFor(roleOf.get(t.id)!) === group);
      if (!tracks.length) continue;
      tone(i / groups.length, 'Matching ' + labels[group].toLowerCase() + ' across the song…');
      const result = await fitStem(store.song, tracks, stems[group], group === 'bass', opts.followLevels !== false, signal);
      aborted(signal);
      if (!result) continue;
      store.update(() => {
        for (const t of tracks) Object.assign(t, result.tracks.find(x => x.id === t.id));
      });
      const { before, after } = result.fit;
      report.push(labels[group] + ': estimated EQ gap ' + before.toFixed(1) + ' → ' + after.toFixed(1) + ' dB' +
        (result.silent ? ', ' + result.silent + ' quiet bars gated' : ''));
    }
  }
  aborted(signal);
  const mix = phase('mix', 'Matching the mix…');
  mix(0);
  const reference = stems && !opts.keepVocals ? mixStems([stems.drums, stems.bass, stems.other]) : buf;
  const sound = actions.analyzeReference(reference);
  if (sound) {
    const focus = pitched.find(t => t.kind === 'drums') ?? pitched[0];
    const span = focus ? busiestStretch(store.song, focus, 12) : { from: 0, to: reference.duration + off };
    const changes = await actions.matchMix(sound, msg => mix(0.5, msg), { reference, ...span, signal });
    if (changes.length) report.push('Master: ' + changes.join(' · '));
  }
  aborted(signal);
  step('Done', 1);
  return report;
}

/**
 * A bass line that lives down in the sub range with held notes is an 808 (or a sub) in nearly every
 * beat that has one; choosing among those alone keeps a plucked bass from winning on a noisy match.
 */
function bassCandidates(t: Track, all: string[]): string[] {
  const pitches = t.notes.map((n) => n.pitch);
  const durs = t.notes.map((n) => n.dur);
  const sub = median(pitches) < 45 && median(durs) >= 96;
  return sub ? all.filter((id) => /^bass808|^sub$|^deepbass$/.test(id)) : all;
}

/** Sum some stems back together (the original without its vocals, say). */
export function mixStems(parts: AudioBuffer[]): AudioBuffer {
  const len = Math.max(...parts.map((p) => p.length));
  const ch = Math.max(...parts.map((p) => p.numberOfChannels));
  const out = new AudioBuffer({ length: len, numberOfChannels: ch, sampleRate: parts[0].sampleRate });
  for (let c = 0; c < ch; c++) {
    const d = out.getChannelData(c);
    for (const p of parts) {
      const s = p.getChannelData(Math.min(c, p.numberOfChannels - 1));
      for (let i = 0; i < s.length; i++) d[i] += s[i];
    }
  }
  return out;
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[s.length >> 1] : 40;
}

