/**
 * Song form: turn a short core beat (usually 8 bars) into a full-length song with sections,
 * per-section energy, beat switches and transitions. Pure Song → Song: the result is ordinary,
 * editable project data and the core is never changed.
 */
import { inScale, SCALES } from '../core/theory';
import { BAR, cloneSong, newNoteId, newTrackId, STEP, type AutoPoint, type Note, type Song, type Track } from '../core/types';
import { generateSong, GENRES, mulberry32, regeneratePart, type Rng } from './generator';

export type SwitchKind = 'drums' | 'feel' | 'beat';
export type Energy = 'intro' | 'verse' | 'hook' | 'bridge' | 'outro';
export interface FormSection { name: string; bars: number; energy: Energy; switch?: SwitchKind }
export interface FormOptions {
  /** Target length in seconds (default 180). */
  seconds?: number;
  /** Beat switches, in order (default: drums, then beat). */
  switches?: SwitchKind[];
  /** A custom form (its lengths are scaled to the target). */
  template?: FormSection[];
}
export type Role = 'drums' | 'bass' | 'chords' | 'melody' | 'counter' | 'vocal';

export const DEFAULT_FORM: FormSection[] = [
  { name: 'Intro', bars: 8, energy: 'intro' },
  { name: 'Hook', bars: 16, energy: 'hook' },
  { name: 'Verse', bars: 16, energy: 'verse' },
  { name: 'Hook', bars: 16, energy: 'hook' },
  { name: 'Verse', bars: 16, energy: 'verse' },
  { name: 'Bridge', bars: 8, energy: 'bridge' },
  { name: 'Hook', bars: 16, energy: 'hook' },
  { name: 'Outro', bars: 8, energy: 'outro' },
];

const KICK = 36, SNARE = 38, CLAP = 39, CRASH = 49, HATS = new Set([42, 44, 46]);
const hasSnare = (p: { source: Note[] }) => p.source.some((n) => n.pitch === SNARE);
const pick = <T>(rng: Rng, arr: readonly T[]): T => arr[Math.floor(rng() * arr.length)];

/** Bars for a length in seconds, in whole 4-bar phrases. */
export function barsFor(seconds: number, bpm: number): number {
  return Math.max(16, Math.round((seconds * bpm) / 240 / 4) * 4);
}

/** The role a core track plays in the arrangement. */
export function roleOf(t: Track): Role {
  if (t.kind === 'drums') return 'drums';
  if (t.instrument === 'sampler' && t.notes.length === 1 && (t.notes[0].dur >= 4 * BAR || /vocal|voice|memo|vox/i.test(t.name))) return 'vocal';
  if (/\b(bass|808|sub)\b/i.test(t.name) || /^bass|^sub$|logdrum/.test(t.instrument)) return 'bass';
  if (/chord|pad|keys|piano|organ/i.test(t.name)) return 'chords';
  if (/melody|lead|hook|vocal|memo/i.test(t.name)) return 'melody';
  return 'counter';
}

/** The form for a core song: section lengths scaled to the target, switches placed. */
export function planForm(core: Song, opts: FormOptions = {}): FormSection[] {
  const total = barsFor(opts.seconds ?? 180, core.bpm);
  const tpl = (opts.template ?? DEFAULT_FORM).map((s) => ({ ...s, switch: undefined as SwitchKind | undefined }));
  const sum = tpl.reduce((a, s) => a + s.bars, 0);
  for (const s of tpl) s.bars = Math.max(4, Math.round((s.bars * total) / sum / 4) * 4);
  // Fix rounding on the longest sections (hooks and verses) so the total is exact.
  let diff = total - tpl.reduce((a, s) => a + s.bars, 0);
  const order = tpl.map((_, i) => i).sort((a, b) => tpl[b].bars - tpl[a].bars);
  for (let k = 0; diff !== 0 && k < 64; k++) {
    const s = tpl[order[k % order.length]];
    const step = diff > 0 ? 4 : -4;
    if (s.bars + step < 4) continue;
    s.bars += step;
    diff -= step;
  }
  // Switches land on the second verse, then the last hook, then any other later section.
  const switches = opts.switches ?? ['drums', 'beat'];
  const slots = preferredSlots(tpl).slice(0, switches.length).sort((a, b) => a - b);
  slots.forEach((slot, i) => (tpl[slot].switch = switches[i]));
  return tpl;
}

function preferredSlots(tpl: FormSection[]): number[] {
  const verses = tpl.map((s, i) => (s.energy === 'verse' ? i : -1)).filter((i) => i >= 0);
  const hooks = tpl.map((s, i) => (s.energy === 'hook' ? i : -1)).filter((i) => i >= 0);
  const first = [verses[1], hooks[hooks.length - 1]].filter((i): i is number => i !== undefined && i > 0);
  const rest = tpl.map((_, i) => i).filter((i) => i > 1 && !first.includes(i) && tpl[i].energy !== 'outro');
  return [...new Set([...first, ...rest])];
}

/** Which roles play in a bar of a section. `pos` is the bar within the section. */
function plays(role: Role, energy: Energy, pos: number, len: number): boolean {
  switch (energy) {
    case 'intro': return role === 'melody' || role === 'chords' || role === 'counter';
    case 'verse': return role === 'counter' ? false : role === 'melody' ? Math.floor(pos / 4) % 2 === 1 : true;
    case 'hook': return true;
    case 'bridge': return role !== 'bass';
    case 'outro': return pos < len - 4 ? true : role === 'melody' || role === 'chords' || role === 'counter';
  }
}

interface Part { role: Role; track: Track; source: Note[]; from: number }

/** Verses sit lower than hooks so the hooks lift: softer melodic parts and hats, full kick and snare. */
function verseLevel(role: Role, pitch: number, energy: Energy): number {
  if (energy !== 'verse') return 1;
  if (role === 'drums') return HATS.has(pitch) ? 0.65 : pitch === KICK ? 0.85 : 0.9;
  return role === 'bass' ? 0.75 : role === 'vocal' ? 1 : 0.6;
}

/** Build the full song from a plan. Never mutates `core`. */
export function buildForm(core: Song, plan: FormSection[], seed: number): Song {
  const rng = mulberry32(seed);
  const song = cloneSong(core);
  const coreBars = Math.max(1, core.bars);
  const coreLen = coreBars * BAR;
  const total = plan.reduce((a, s) => a + s.bars, 0);
  const genre = genreOf(core);
  const palette = core.tracks.map((t) => t.color);

  // Every non-vocal core track is a part from bar 0; its notes are re-laid section by section.
  const parts: Part[] = [];
  for (const t of song.tracks) {
    const role = roleOf(t);
    if (role === 'vocal') continue;
    parts.push({ role, track: t, source: t.notes.filter((n) => n.start < coreLen), from: 0 });
    t.notes = [];
    t.automation = tileAutomation(t.automation, coreLen, total);
  }

  // Section starts.
  const starts: number[] = [];
  plan.reduce((at, s) => (starts.push(at), at + s.bars), 0);

  // Switches: new parts take over from the switch to the end (or the next switch).
  let switchNo = 0;
  let current = genre;
  const tempoChanges: Song['tempoChanges'] = [];
  plan.forEach((s, i) => {
    if (!s.switch) return;
    switchNo++;
    const at = starts[i];
    const live = (role: Role) => parts.filter((p) => p.role === role && p.from <= at).pop();
    const add = (role: Role, base: Track, notes: Note[], extra: Partial<Track> = {}) => {
      const t: Track = { ...cloneSong({ tracks: [base] } as Song).tracks[0], id: newTrackId(), name: `${base.name} · switch ${switchNo}`, notes: [], automation: undefined, ...extra };
      song.tracks.push(t);
      parts.push({ role, track: t, source: notes, from: at });
    };
    if (s.switch === 'drums' || s.switch === 'feel') {
      const drums = live('drums');
      const bass = live('bass');
      const vocal = core.tracks.some((t) => roleOf(t) === 'vocal');
      const tempo = s.switch === 'feel' && !vocal && rng() < 0.5;
      let newDrums: Note[] | null = null;
      if (drums) {
        if (s.switch === 'drums') newDrums = regeneratePart({ ...core, bars: coreBars }, drums.track, current, Math.floor(rng() * 1e9));
        else if (!tempo) newDrums = halfTime(drums.source, coreBars);
        if (newDrums) add('drums', drums.track, newDrums);
      }
      if (bass && newDrums) add('bass', bass.track, followKick(bass.source, newDrums, coreLen));
      if (tempo) {
        const factor = pick(rng, [0.9, 1.1, 1.12]);
        tempoChanges.push({ tick: at * BAR, bpm: Math.round(core.bpm * factor) });
      }
    } else {
      // A whole new beat in the same key: new drums, bass, chords and counter; the melody stays.
      const others = GENRES.filter((g) => g.id !== current);
      // Styles native to this tempo first, then ones that work at half or double time.
      const fits = (m: number) => others.filter((g) => core.bpm * m >= g.bpm[0] - 8 && core.bpm * m <= g.bpm[1] + 8);
      const near = fits(1).length ? fits(1) : [...fits(0.5), ...fits(2)];
      const g = pick(rng, near.length ? near : others);
      current = g.id;
      const fresh = generateSong({
        genre: g.id, seed: Math.floor(rng() * 1e9), key: core.key, scale: SCALES[core.scale]?.steps.length === 7 ? core.scale : 'minor',
        bpm: core.bpm, bars: coreBars, palette, parts: { drums: true, bass: true, chords: true, melody: false, extra: true },
      });
      for (const t of fresh.tracks) {
        const role = roleOf(t);
        add(role, { ...t, name: `${t.name} (${g.label})` }, t.notes);
      }
      const chordNotes = fresh.tracks.filter((t) => roleOf(t) === 'chords').flatMap((t) => t.notes);
      for (const p of parts) if (p.role === 'melody' && p.from < at) p.source = fitMelody(p.source, chordNotes, core);
    }
  });

  // Lay out every part, section by section, restarting the core loop at each section.
  for (const p of parts) {
    const next = parts.filter((q) => q.role === p.role && q.from > p.from).map((q) => q.from);
    const until = next.length ? Math.min(...next) : total;
    plan.forEach((s, i) => {
      for (let b = 0; b < s.bars; b++) {
        const bar = starts[i] + b;
        if (bar < p.from || bar >= until || !plays(p.role, s.energy, b, s.bars)) continue;
        const srcBar = b % coreBars;
        for (const n of p.source) {
          if (n.start < srcBar * BAR || n.start >= (srcBar + 1) * BAR) continue;
          if (p.role === 'drums' && s.energy === 'bridge' && !HATS.has(n.pitch)) continue;
          if (p.role === 'drums' && s.energy === 'verse' && HATS.has(n.pitch) && (n.start % (2 * STEP)) !== 0) continue;
          // Verses are thinner: the clap layer drops out (when a snare carries the backbeat) and the 808 plays on the beats.
          if (p.role === 'drums' && s.energy === 'verse' && n.pitch === CLAP && hasSnare(p)) continue;
          if (p.role === 'bass' && s.energy === 'verse' && n.start % (4 * STEP) !== 0) continue;
          p.track.notes.push({ ...n, id: newNoteId(), start: n.start - srcBar * BAR + bar * BAR, vel: n.vel * verseLevel(p.role, n.pitch, s.energy) });
        }
      }
    });
  }

  // Transitions into hooks and switches.
  const drumAt = (bar: number) => parts.filter((p) => p.role === 'drums' && p.from <= bar).pop()?.track;
  const riser = makeRiser(palette);
  plan.forEach((s, i) => {
    const at = starts[i] * BAR;
    if (i === 0 || !(s.energy === 'hook' || s.switch)) return;
    const drums = drumAt(starts[i]);
    if (drums) {
      fill(drums, at, rng);
      drums.notes.push({ id: newNoteId(), pitch: CRASH, start: at, dur: STEP, vel: 0.85 });
    }
    if (s.energy === 'hook') {
      dropout(parts, at, pick(rng, [1, 2]) * (BAR / 4));
      if (starts[i] >= 4) rise(riser, at, core);
    }
  });
  if (riser.notes.length) song.tracks.push(riser);

  // Intro: open the filter on the melodic parts over the intro.
  if (plan[0]?.energy === 'intro') {
    const end = plan[0].bars * BAR;
    for (const p of parts) if (p.from === 0 && p.role !== 'drums' && p.role !== 'bass' && !p.track.automation?.lpf) {
      (p.track.automation ??= {}).lpf = [{ tick: 0, value: 500 }, { tick: end - STEP, value: 20000 }];
    }
  }

  for (const t of song.tracks) t.notes.sort((a, b) => a.start - b.start || a.pitch - b.pitch);
  song.bars = total;
  song.tempoChanges = tempoChanges;
  song.sections = plan.map((s, i) => ({ tick: starts[i] * BAR, name: s.switch ? `${s.name} · switch` : s.name }));
  delete song.loops;
  const firstHook = plan.findIndex((s) => s.energy === 'hook');
  const hookAt = firstHook >= 0 ? starts[firstHook] : 0;
  song.loop = { enabled: false, start: hookAt * BAR, end: (hookAt + (plan[firstHook]?.bars ?? 8)) * BAR };
  return song;
}

/** The generator genre a song was made in (from its name), else the closest by tempo. */
export function genreOf(song: Song): string {
  const named = GENRES.find((g) => new RegExp(`\\b${g.label}\\b`, 'i').test(song.name));
  if (named) return named.id;
  const dist = (g: (typeof GENRES)[number]) => Math.min(...[1, 0.5, 2].map((m) => Math.abs(song.bpm * m - (g.bpm[0] + g.bpm[1]) / 2)));
  return [...GENRES].sort((a, b) => dist(a) - dist(b))[0].id;
}

/** Repeat automation written over the core across the whole song. */
function tileAutomation(auto: Track['automation'], coreLen: number, total: number): Track['automation'] {
  if (!auto) return auto;
  const out: Track['automation'] = {};
  for (const [k, pts] of Object.entries(auto) as [keyof NonNullable<Track['automation']>, AutoPoint[]][]) {
    const inCore = pts.filter((p) => p.tick < coreLen);
    if (!inCore.length) continue;
    const tiled: AutoPoint[] = [];
    for (let at = 0; at < total * BAR; at += coreLen) for (const p of inCore) tiled.push({ tick: p.tick + at, value: p.value });
    out[k] = tiled;
  }
  return out;
}

/** Half-time feel: each bar plays half of the pattern at half speed. */
export function halfTime(notes: Note[], bars: number): Note[] {
  const out: Note[] = [];
  for (let bar = 0; bar < bars; bar++) {
    // Bars 2q and 2q+1 play the first and second half of source bar q, stretched to twice the length.
    const from = (Math.floor(bar / 2) % bars) * BAR + (bar % 2) * (BAR / 2);
    for (const n of notes) {
      if (n.start < from || n.start >= from + BAR / 2) continue;
      out.push({ ...n, id: newNoteId(), start: bar * BAR + (n.start - from) * 2, dur: n.dur * 2 });
    }
  }
  return out;
}

/** An 808 line re-rhythmed to a drum pattern's kicks, keeping the pitch sounding at each kick. */
export function followKick(bass: Note[], drums: Note[], len: number): Note[] {
  const kicks = [...new Set(drums.filter((n) => n.pitch === KICK).map((n) => n.start))].sort((a, b) => a - b);
  if (!kicks.length || !bass.length) return bass.map((n) => ({ ...n, id: newNoteId() }));
  const sorted = [...bass].sort((a, b) => a.start - b.start);
  const pitchAt = (tick: number) => {
    let p = sorted[0];
    for (const n of sorted) if (n.start <= tick) p = n;
    return p;
  };
  return kicks.map((k, i) => {
    const end = i + 1 < kicks.length ? kicks[i + 1] : len;
    const src = pitchAt(k);
    return { id: newNoteId(), pitch: src.pitch, start: k, dur: Math.max(STEP, Math.min(end - k, 2 * BAR) - 4), vel: src.vel };
  });
}

/** Move melody notes that clash (a semitone from a chord tone) onto the nearest chord tone. */
export function fitMelody(melody: Note[], chords: Note[], core: Song): Note[] {
  return melody.map((n) => {
    const sounding = chords.filter((c) => c.start <= n.start % (core.bars * BAR) && c.start + c.dur > n.start % (core.bars * BAR));
    const pcs = new Set(sounding.map((c) => c.pitch % 12));
    const pc = n.pitch % 12;
    if (!pcs.size || pcs.has(pc)) return n;
    const clash = [...pcs].some((c) => (pc - c + 12) % 12 === 1 || (c - pc + 12) % 12 === 1);
    if (!clash) return n;
    for (const d of [1, -1, 2, -2]) if (pcs.has((pc + d + 12) % 12) && (inScale(n.pitch + d, core.key, core.scale) || !SCALES[core.scale])) return { ...n, pitch: n.pitch + d };
    return n;
  });
}

/** A drum fill over the last beat before `at`: the hits there are replaced by a rising snare roll. */
function fill(drums: Track, at: number, rng: Rng): void {
  const from = at - BAR / 4;
  drums.notes = drums.notes.filter((n) => n.start < from || n.start >= at || n.pitch === KICK);
  const hits = pick(rng, [4, 6, 8]);
  for (let i = 0; i < hits; i++) {
    drums.notes.push({ id: newNoteId(), pitch: SNARE, start: from + Math.round((i * BAR) / 4 / hits), dur: STEP / 2, vel: 0.5 + (0.45 * i) / (hits - 1) });
  }
}

/** Silence kick and bass for a moment before a hook lands. */
function dropout(parts: Part[], at: number, len: number): void {
  for (const p of parts) {
    if (p.role === 'drums') p.track.notes = p.track.notes.filter((n) => n.pitch !== KICK || n.start < at - len || n.start >= at);
    if (p.role === 'bass') {
      p.track.notes = p.track.notes.filter((n) => n.start < at - len || n.start >= at);
      for (const n of p.track.notes) if (n.start < at - len && n.start + n.dur > at - len) n.dur = Math.max(STEP, at - len - n.start);
    }
  }
}

function makeRiser(palette: string[]): Track {
  return {
    id: newTrackId(), name: 'Riser', kind: 'synth', instrument: 'supersaw', color: palette[palette.length - 1] ?? '#9ad',
    volume: 0.45, pan: 0, reverb: 0.5, echo: 0.2, mute: false, solo: false, visible: false, notes: [], automation: { lpf: [], volume: [] },
  };
}

/** A held chord swelling up through the filter over the 4 bars before `at`. */
function rise(riser: Track, at: number, core: Song): void {
  const from = at - 4 * BAR;
  const root = 48 + core.key;
  for (const p of [root, root + 7, root + 12]) riser.notes.push({ id: newNoteId(), pitch: p, start: from, dur: 4 * BAR - STEP, vel: 0.6 });
  const auto = riser.automation!;
  auto.lpf!.push({ tick: from, value: 250 }, { tick: at - STEP, value: 12000 }, { tick: at, value: 250 });
  auto.volume!.push({ tick: from, value: 0 }, { tick: at - STEP, value: 0.6 }, { tick: at, value: 0 });
}
