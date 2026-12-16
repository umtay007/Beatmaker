/**
 * A REAPER project (.rpp, plain text) for a song: each track's rendered stem as audio, and the
 * same notes as a muted MIDI track underneath it to edit or re-voice in the DAW. Tempo, tempo
 * changes and section markers come along. Swing is printed in the stems; the MIDI is straight.
 */
import { Timeline } from '../core/timing';
import { PPQ, type Song, type Track } from '../core/types';

const DAW_PPQ = 960;
const q = (s: string) => `"${s.replace(/"/g, "'")}"`;
const hex = (n: number) => n.toString(16).padStart(2, '0');
const sec = (s: number) => s.toFixed(6);

/** The MIDI events of a track as REAPER `E` lines (delta ticks at 960 PPQ). */
export function midiLines(t: Track): string[] {
  const ch = t.kind === 'drums' ? 9 : 0;
  const scale = DAW_PPQ / PPQ;
  const ev: { tick: number; on: boolean; pitch: number; vel: number }[] = [];
  for (const n of t.notes) {
    const v = Math.max(1, Math.min(127, Math.round(n.vel * 127)));
    ev.push({ tick: Math.round(n.start * scale), on: true, pitch: n.pitch, vel: v });
    ev.push({ tick: Math.round((n.start + n.dur) * scale), on: false, pitch: n.pitch, vel: 0 });
  }
  // Note-offs before note-ons on the same tick, so repeated notes retrigger.
  ev.sort((a, b) => a.tick - b.tick || Number(a.on) - Number(b.on));
  let last = 0;
  return ev.map((e) => {
    const line = `E ${e.tick - last} ${hex((e.on ? 0x90 : 0x80) | ch)} ${hex(e.pitch)} ${hex(e.vel)}`;
    last = e.tick;
    return line;
  });
}

export function buildRpp(song: Song, stems: { track: Track; file: string }[], length: number): string {
  const tl = new Timeline(song);
  const out: string[] = ['<REAPER_PROJECT 0.1 "7.0" 0', '  SAMPLERATE 44100 0 0', `  TEMPO ${song.bpm} 4 4`];
  if (song.tempoChanges.length) {
    out.push('  <TEMPOENVEX', '    ACT 1 -1', `    PT 0 ${song.bpm} 1`);
    for (const c of song.tempoChanges) out.push(`    PT ${sec(tl.tickToSec(c.tick))} ${c.bpm} 1`);
    out.push('  >');
  }
  (song.sections ?? []).forEach((s, i) => out.push(`  MARKER ${i + 1} ${sec(tl.tickToSec(s.tick))} ${q(s.name)} 0`));
  for (const { track, file } of stems) {
    out.push('  <TRACK', `    NAME ${q(track.name)}`, '    VOLPAN 1 0 -1 -1 1',
      '    <ITEM', '      POSITION 0', `      LENGTH ${sec(length)}`, `      NAME ${q(track.name)}`,
      '      <SOURCE WAVE', `        FILE ${q(file)}`, '      >', '    >', '  >');
  }
  for (const t of song.tracks.filter((t) => t.notes.length && t.instrument !== 'sampler')) {
    out.push('  <TRACK', `    NAME ${q(t.name + ' (MIDI)')}`, '    MUTESOLO 1 0 0',
      '    <ITEM', '      POSITION 0', `      LENGTH ${sec(length)}`, `      NAME ${q(t.name)}`,
      '      <SOURCE MIDI', `        HASDATA 1 ${DAW_PPQ} QN`, ...midiLines(t).map((l) => '        ' + l), '      >', '    >', '  >');
  }
  out.push('>');
  return out.join('\n') + '\n';
}
