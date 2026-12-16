/**
 * Plain-language edits: "melody louder in the hook", "new 808", "more hi-hat rolls", "transpose
 * up 2", "150 bpm", "mute the chords in the intro"… Each request becomes edits to the song and a
 * sentence saying what changed. Level corrections are remembered and nudge the auto mix.
 */
import { SCALES } from '../core/theory';
import { BAR, newNoteId, newTrackId, STEP, type Note, type Song, type Track } from '../core/types';
import { genreOf, roleOf, type Role } from './form';
import { regeneratePart } from './generator';

export interface CommandResult { song: Song; done: string[]; notUnderstood: string[]; async?: 'mix' }

const OFFSETS = 'beatmaker.mix.offsets';
type Part = { role?: Role; drum?: number[]; name?: string; label: string };
const DRUM_PARTS: [RegExp, number[], string][] = [
  [/\b(hi-?hats?|hats?)\b/, [42, 44, 46], 'hi-hats'],
  [/\bkicks?\b/, [35, 36], 'kick'],
  [/\b(snares?|claps?)\b/, [37, 38, 39, 40], 'snare and clap'],
  [/\b(percs?|percussion|shakers?)\b/, [54, 56, 63, 64, 70], 'percussion'],
];
const ROLE_WORDS: [RegExp, Role, string][] = [
  [/\b(drums?|kit|beat drums)\b/, 'drums', 'drums'],
  [/\b(808s?|bass|sub)\b/, 'bass', 'bass'],
  [/\b(chords?|pads?|keys|piano|harmony)\b/, 'chords', 'chords'],
  [/\b(melody|melodies|lead|hook melody|tune)\b/, 'melody', 'melody'],
  [/\b(counter|counter ?melody|second melody)\b/, 'counter', 'counter part'],
  [/\b(vocals?|vox|voice|rap)\b/, 'vocal', 'vocal'],
];

/** Per-role mix offsets in dB, learned from "louder"/"quieter" requests. */
export function mixOffsets(): Partial<Record<Role, number>> {
  try {
    return JSON.parse(localStorage.getItem(OFFSETS) ?? '{}');
  } catch {
    return {};
  }
}
function learn(role: Role, db: number): void {
  const o = mixOffsets();
  // Move a third of the way each time, within ±6 dB.
  o[role] = Math.max(-6, Math.min(6, Math.round(((o[role] ?? 0) + db / 3) * 10) / 10));
  try {
    localStorage.setItem(OFFSETS, JSON.stringify(o));
  } catch {
    /* nothing remembered */
  }
}

function findPart(text: string, song: Song): Part | null {
  for (const t of song.tracks) if (t.name.length > 2 && text.includes(t.name.toLowerCase())) return { name: t.name, role: roleOf(t), label: t.name };
  for (const [re, pitches, label] of DRUM_PARTS) if (re.test(text)) return { drum: pitches, label };
  for (const [re, role, label] of ROLE_WORDS) if (re.test(text)) return { role, label };
  return null;
}

function tracksOf(song: Song, p: Part): Track[] {
  if (p.name) return song.tracks.filter((t) => t.name === p.name);
  if (p.drum) return song.tracks.filter((t) => t.kind === 'drums');
  return song.tracks.filter((t) => roleOf(t) === p.role);
}

/** The tick ranges of the sections a request names ("in the hook"), or the whole song. */
function rangesOf(text: string, song: Song): { ranges: [number, number][]; label: string } {
  const m = text.match(/\b(?:in|on|during|for) (?:the |every |each |all )?(intro|hooks?|verses?|bridge|outro|breakdown|drop|chorus(?:es)?)\b/);
  const all: { ranges: [number, number][]; label: string } = { ranges: [[0, song.bars * BAR]], label: '' };
  if (!m || !song.sections?.length) return all;
  const word = m[1].replace(/es$|s$/, '').replace('choru', 'hook').replace(/^chorus$/, 'hook');
  const name = word[0].toUpperCase() + word.slice(1);
  const ranges: [number, number][] = [];
  song.sections.forEach((s, i) => {
    if (s.name.startsWith(name)) ranges.push([s.tick, song.sections![i + 1]?.tick ?? song.bars * BAR]);
  });
  return ranges.length ? { ranges, label: ` in the ${m[1]}` } : all;
}
const inRanges = (n: Note, r: [number, number][]) => r.some(([a, b]) => n.start >= a && n.start < b);

function amountDb(text: string): number {
  const m = text.match(/(\d+(?:\.\d+)?)\s*db/);
  if (m) return Number(m[1]);
  if (/\b(a lot|much|way|really)\b/.test(text)) return 6;
  if (/\b(a (?:little|bit|touch)|slightly|tad)\b/.test(text)) return 1.5;
  return 3;
}

/** Apply one or more requests (split on "and", commas, full stops). Never mutates `source`. */
export function applyCommand(source: Song, text: string): CommandResult {
  const song: Song = JSON.parse(JSON.stringify(source));
  const done: string[] = [];
  const notUnderstood: string[] = [];
  let mix = false;
  for (const raw of text.toLowerCase().split(/\s*(?:,|;|\.|\band then\b|\band\b|\bthen\b)\s*/).filter((s) => s.trim())) {
    const t = raw.trim();
    const part = findPart(t, song);
    const { ranges, label: where } = rangesOf(t, song);
    let ok = true;
    const bpm = t.match(/\b(\d{2,3})\s*bpm\b|\btempo (?:to |of )?(\d{2,3})\b/);
    const semis = t.match(/\b(?:transpose|key|pitch|move (?:it|everything))\s*(up|down)?\s*(?:by )?([+-]?\d{1,2})?\s*(?:semitones?|steps?)?/);
    if (/\b(auto ?mix|mix it|balance)\b/.test(t)) {
      mix = true;
      done.push('Mixing: each part is measured and set against the drums.');
    } else if (bpm) {
      const v = Math.max(50, Math.min(220, Number(bpm[1] || bpm[2])));
      for (const c of song.tempoChanges) c.bpm = Math.round((c.bpm * v) / song.bpm);
      done.push(`Tempo ${song.bpm} → ${v} BPM.`);
      song.bpm = v;
    } else if (/\b(faster|speed (?:it )?up|more energy)\b/.test(t) || /\b(slower|slow (?:it )?down)\b/.test(t)) {
      const f = /faster|speed|energy/.test(t) ? 1.05 : 0.95;
      const v = Math.round(song.bpm * f);
      for (const c of song.tempoChanges) c.bpm = Math.round(c.bpm * f);
      done.push(`Tempo ${song.bpm} → ${v} BPM (${f > 1 ? '+' : '−'}5%).`);
      song.bpm = v;
    } else if (semis && (semis[1] || semis[2])) {
      let n = Number(semis[2] ?? 1);
      if (semis[1] === 'down') n = -Math.abs(n);
      for (const tr of song.tracks) if (tr.kind !== 'drums' && roleOf(tr) !== 'vocal') for (const x of tr.notes) x.pitch = Math.max(0, Math.min(127, x.pitch + n));
      song.key = (((song.key + n) % 12) + 12) % 12;
      done.push(`Transposed ${n > 0 ? 'up' : 'down'} ${Math.abs(n)} semitone${Math.abs(n) === 1 ? '' : 's'} (drums and vocals stay).`);
    } else if (/\bswing\b/.test(t)) {
      const m = t.match(/(\d{1,2})\s*%?/);
      const v = m ? Number(m[1]) / 100 : /\b(no|straight|less)\b/.test(t) ? 0 : Math.min(0.6, song.swing + 0.1);
      done.push(`Swing ${Math.round(song.swing * 100)}% → ${Math.round(v * 100)}%.`);
      song.swing = v;
    } else if (/\b(no|less|fewer|remove( the)?) (hi-?hat |hat )?rolls?\b/.test(t)) {
      let removed = 0;
      for (const tr of song.tracks.filter((x) => x.kind === 'drums')) {
        const keep = tr.notes.filter((n) => ![42, 44, 46].includes(n.pitch) || n.start % STEP === 0 || !inRanges(n, ranges));
        removed += tr.notes.length - keep.length;
        tr.notes = keep;
      }
      done.push(`Removed ${removed} roll hits${where}.`);
    } else if (/\b(more|add|with)( hi-?hat| hat)? rolls?\b/.test(t)) {
      let added = 0;
      for (const tr of song.tracks.filter((x) => x.kind === 'drums')) {
        for (let bar = 1; bar < song.bars; bar += 2) {
          const at = bar * BAR + 12 * STEP;
          if (!inRanges({ id: 0, pitch: 42, start: at, dur: 1, vel: 1 }, ranges)) continue;
          if (!tr.notes.some((n) => n.start >= bar * BAR && n.start < (bar + 1) * BAR && n.pitch === 42)) continue;
          tr.notes = tr.notes.filter((n) => !(n.pitch === 42 && n.start >= at && n.start < at + 4 * STEP));
          const hits = bar % 4 === 3 ? 8 : 6;
          for (let i = 0; i < hits; i++) tr.notes.push({ id: newNoteId(), pitch: 42, start: at + Math.round((i * 4 * STEP) / hits), dur: STEP / 2, vel: 0.45 + (0.4 * i) / hits });
          added++;
        }
        tr.notes.sort((a, b) => a.start - b.start);
      }
      done.push(added ? `Added ${added} hi-hat rolls${where}.` : 'No hi-hats to roll here.');
    } else if (/\b(thin|thinner|simpler|strip(ped)? back|lighter|sparser)\b/.test(t) && /\bverses?\b/.test(t)) {
      // Thinner verses so the hooks lift: softer melodic parts and hats, 808 on the beats, no clap layer.
      const verses = rangesOf('in the verses', song).ranges;
      if (!song.sections?.some((x) => x.name.startsWith('Verse'))) ok = false;
      else {
        let changed = 0;
        for (const tr of song.tracks) {
          const role = roleOf(tr);
          const snare = tr.notes.some((n) => n.pitch === 38);
          const before = tr.notes.length;
          tr.notes = tr.notes.filter((n) => !inRanges(n, verses) || !((role === 'bass' && n.start % (4 * STEP) !== 0) || (role === 'drums' && n.pitch === 39 && snare) || role === 'counter'));
          changed += before - tr.notes.length;
          for (const n of tr.notes) {
            if (!inRanges(n, verses)) continue;
            const f = role === 'drums' ? ([42, 44, 46].includes(n.pitch) ? 0.65 : 1) : role === 'melody' || role === 'chords' ? 0.6 : role === 'bass' ? 0.8 : 1;
            if (f < 1) (n.vel *= f), changed++;
          }
        }
        ok = changed > 0;
        if (ok) done.push('Thinned the verses: softer melody, chords and hats, the 808 on the beats, no clap layer or counter part, so the hooks lift.');
      }
    } else if (/\b(harmon(y|ies|ize|ise)|third above|double the melody)\b/.test(t)) {
      const below = /\b(below|under|lower)\b/.test(t);
      const src = song.tracks.find((x) => roleOf(x) === 'melody' && x.notes.length);
      if (!src) ok = false;
      else {
        const notes = src.notes.filter((n) => inRanges(n, ranges)).map((n) => ({ ...n, id: newNoteId(), pitch: diatonic(n.pitch, below ? -2 : 2, song), vel: n.vel * 0.75 }));
        song.tracks.splice(song.tracks.indexOf(src) + 1, 0, { ...JSON.parse(JSON.stringify(src)), id: newTrackId(), name: `${src.name} harmony`, notes, volume: Math.round(src.volume * 0.7 * 100) / 100, pan: -src.pan || -0.2 });
        done.push(`Added a harmony a third ${below ? 'below' : 'above'} the ${src.name.toLowerCase()}${where}, in the key, on its own track.`);
      }
    } else if (part && /\b(reverb|wetter|space|echo|delay)\b/.test(t)) {
      const less = /\b(less|dry|drier|no)\b/.test(t);
      const key = /echo|delay/.test(t) ? 'echo' : 'reverb';
      for (const tr of tracksOf(song, part)) tr[key] = Math.max(0, Math.min(1, Math.round(((tr[key] ?? 0) + (less ? -0.15 : 0.15)) * 100) / 100));
      done.push(`${cap(part.label)}: ${less ? 'less' : 'more'} ${key}.`);
    } else if (part && /\b(louder|up|boost|more|quieter|softer|down|lower|less|turn down)\b/.test(t)) {
      const down = /\b(quieter|softer|down|lower|less|turn down)\b/.test(t);
      const db = (down ? -1 : 1) * amountDb(t);
      const g = Math.pow(10, db / 20);
      const trs = tracksOf(song, part);
      if (!trs.length) ok = false;
      for (const tr of trs) {
        if (part.drum || where) {
          // Kick, snare or hats inside a kit, or one section: scale the velocities.
          for (const n of tr.notes) if ((!part.drum || part.drum.includes(n.pitch)) && inRanges(n, ranges)) n.vel = Math.max(0.05, Math.min(1, n.vel * g));
        } else {
          tr.volume = Math.max(0, Math.min(1.5, Math.round(tr.volume * g * 100) / 100));
        }
      }
      if (ok) {
        done.push(`${cap(part.label)} ${down ? 'down' : 'up'} ${Math.abs(db)} dB${where}.`);
        if (part.role && !where) learn(part.role, db);
      }
    } else if (part && /\b(mute|drop|remove|take out|cut|no)\b/.test(t)) {
      const trs = tracksOf(song, part);
      let n0 = 0;
      for (const tr of trs) {
        const before = tr.notes.length;
        tr.notes = tr.notes.filter((n) => !((!part.drum || part.drum.includes(n.pitch)) && inRanges(n, ranges)));
        n0 += before - tr.notes.length;
      }
      ok = n0 > 0;
      if (ok) done.push(`Took the ${part.label} out${where.replace(' in ', ' of ') || ' of the song'} (${n0} notes; Ctrl+Z brings them back).`);
    } else if (part && part.role && /\b(new|change|different|swap|another|regenerate|redo)\b/.test(t)) {
      const genre = genreOf(song);
      const trs = tracksOf(song, part).filter((x) => roleOf(x) !== 'vocal');
      for (const tr of trs) {
        // Rewrite the part, then keep it only in the bars where the old one played (the arrangement stays).
        const playing = new Set(tr.notes.map((n) => Math.floor(n.start / BAR)));
        const fresh = regeneratePart(song, tr, genre, Math.floor(Math.random() * 1e9));
        tr.notes = fresh.filter((n) => playing.has(Math.floor(n.start / BAR)) && inRanges(n, ranges));
      }
      ok = trs.length > 0;
      if (ok) done.push(`Wrote a new ${part.label} part${where} in the song's style, keeping where it plays.`);
    } else {
      ok = false;
    }
    if (!ok) notUnderstood.push(raw.trim());
  }
  return { song, done, notUnderstood, ...(mix ? { async: 'mix' as const } : {}) };
}

const cap = (s: string) => s[0].toUpperCase() + s.slice(1);

/** Move a pitch by scale steps in the song's key (a third = 2 steps); out-of-key notes snap first. */
export function diatonic(pitch: number, steps: number, song: Pick<Song, 'key' | 'scale'>): number {
  const sc = (SCALES[song.scale]?.steps.length ?? 0) >= 5 && song.scale !== 'chromatic' ? SCALES[song.scale].steps : SCALES.minor.steps;
  const rel = pitch - song.key;
  const oct = Math.floor(rel / 12);
  const pc = ((rel % 12) + 12) % 12;
  let idx = 0;
  for (let i = 0; i < sc.length; i++) if (sc[i] <= pc) idx = i;
  const target = idx + steps;
  const n = sc.length;
  return song.key + 12 * (oct + Math.floor(target / n)) + sc[((target % n) + n) % n] + (pc - sc[idx]);
}
