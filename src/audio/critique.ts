/**
 * Critique: render the song and point out common weaknesses, each with a suggested fix written as
 * an "Ask the producer" request, so one click tries it (and Ctrl+Z takes it back).
 */
import { roleOf } from '../beats/form';
import { Timeline } from '../core/timing';
import { BAR, STEP, type Song } from '../core/types';
import { renderSong } from './render';

export interface Finding { level: 'good' | 'warn' | 'info'; text: string; fix?: string }

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[s.length >> 1] : NaN;
};

/** Checks that only need the notes (fast, no rendering). */
export function critiqueNotes(song: Song): Finding[] {
  const out: Finding[] = [];
  const tl = new Timeline(song);
  const sec = tl.tickToSec(song.bars * BAR);
  if (!song.sections?.length) out.push({ level: 'info', text: 'No sections yet: the song is one loop. Build a full song from it for intros, hooks and switches.' });
  if (sec < 90) out.push({ level: 'info', text: `It runs ${Math.round(sec)} s: short for a full song (2:30–3:30 is usual).` });
  // Silent stretches.
  const busy = new Set<number>();
  for (const t of song.tracks) if (!t.mute) for (const n of t.notes) for (let b = Math.floor(n.start / BAR); b <= Math.floor((n.start + n.dur - 1) / BAR); b++) busy.add(b);
  for (let b = 0, run = 0; b < song.bars - 1; b++) {
    run = busy.has(b) ? 0 : run + 1;
    if (run === 2) out.push({ level: 'warn', text: `Bars ${b}–${b + 1} are silent.` });
  }
  // The 808 and the kick.
  const kicks = song.tracks.filter((t) => t.kind === 'drums' && !t.mute).flatMap((t) => t.notes.filter((n) => n.pitch === 35 || n.pitch === 36).map((n) => n.start));
  const bass = song.tracks.filter((t) => roleOf(t) === 'bass' && !t.mute).flatMap((t) => t.notes);
  if (kicks.length > 8 && bass.length > 8 && bass.some((t) => t.pitch < 48)) {
    const kickSet = kicks.map((k) => Math.round(k / STEP));
    const near = bass.filter((n) => kickSet.some((k) => Math.abs(k - Math.round(n.start / STEP)) <= 1)).length / bass.length;
    if (near < 0.35) out.push({ level: 'warn', text: `Only ${Math.round(near * 100)}% of the bass notes land with a kick: the low end may feel loose.`, fix: 'new 808' });
    else out.push({ level: 'good', text: `The bass locks with the kick (${Math.round(near * 100)}% of notes).` });
  }
  // Register: melody vs chords.
  const mel = song.tracks.filter((t) => roleOf(t) === 'melody' && !t.mute).flatMap((t) => t.notes.map((n) => n.pitch));
  const ch = song.tracks.filter((t) => roleOf(t) === 'chords' && !t.mute).flatMap((t) => t.notes.map((n) => n.pitch));
  if (mel.length > 8 && ch.length > 8) {
    const gap = median(mel) - Math.max(...ch.filter((p) => p <= median(ch) + 12));
    if (gap < 0) out.push({ level: 'warn', text: 'The melody sits inside the chords’ range, so they cover each other.', fix: 'chords quieter' });
  }
  return out;
}

/** Full critique: the note checks plus renders of 4 bars from the middle of each section (levels, peaks). */
export async function critique(song: Song, onProgress?: (f: number) => void): Promise<Finding[]> {
  const out = critiqueNotes(song);
  const tl = new Timeline(song);
  const sections = song.sections?.length ? song.sections : [{ tick: 0, name: 'Song' }];
  const levels: { name: string; level: number }[] = [];
  let peak = 0;
  for (const [i, s] of sections.entries()) {
    const end = sections[i + 1]?.tick ?? song.bars * BAR;
    const len = Math.min(4 * BAR, end - s.tick);
    const from = s.tick + Math.floor((end - s.tick - len) / 2 / BAR) * BAR;
    const buf = await renderSong(song, { from: tl.tickToSec(from), to: tl.tickToSec(from + len), tail: 0.1, sampleRate: 22050 });
    const x0 = buf.getChannelData(0);
    const x1 = buf.numberOfChannels > 1 ? buf.getChannelData(1) : x0;
    let e = 0;
    for (let j = 0; j < x0.length; j++) {
      e += x0[j] * x0[j] + x1[j] * x1[j];
      peak = Math.max(peak, Math.abs(x0[j]), Math.abs(x1[j]));
    }
    levels.push({ name: s.name, level: 10 * Math.log10(e / Math.max(1, 2 * x0.length) + 1e-12) });
    onProgress?.((i + 1) / sections.length);
  }
  if (peak >= 0.999) out.push({ level: 'warn', text: 'The master hits full scale: some peaks may clip.', fix: 'mix it' });
  const avg = (re: RegExp) => {
    const l = levels.filter((s) => re.test(s.name)).map((s) => s.level);
    return l.length ? l.reduce((a, b) => a + b, 0) / l.length : NaN;
  };
  const hook = avg(/^(Hook|Drop|Chorus)/), verse = avg(/^Verse/), intro = avg(/^Intro/);
  if (Number.isFinite(hook) && Number.isFinite(verse)) {
    if (hook - verse < 1) out.push({ level: 'warn', text: `The hooks are only ${Math.max(0, hook - verse).toFixed(1)} dB louder than the verses: they won't lift.`, fix: 'thin the verses' });
    else out.push({ level: 'good', text: `The hooks lift ${(hook - verse).toFixed(1)} dB above the verses.` });
  }
  if (Number.isFinite(intro) && Number.isFinite(hook) && intro > hook - 2) out.push({ level: 'warn', text: 'The intro is nearly as loud as the hook: there is little build.', fix: 'drums quieter in the intro' });
  if (!out.some((f) => f.level === 'warn')) out.push({ level: 'good', text: 'Nothing stands out. Trust your ears next: A/B it against a reference.' });
  return out;
}
