/**
 * The producer run: one voice memo → several full, editable songs in different styles. A hummed
 * melody keeps its notes over fitted chords; a vocal to keep plays on a sampler track from the
 * first verse. What you keep is remembered and steers the next run (styles, switches, kits).
 */
import { BAR, cloneSong, newNoteId, newTrackId, type Note, type Song, type Track } from '../core/types';
import { backMelody } from './backing';
import { detectChord } from '../core/theory';
import { buildForm, planForm, roleOf, type SwitchKind } from './form';
import { generateSong, GENRES, GENRE_BY_ID, mulberry32 } from './generator';

export interface MemoInput {
  kind: 'melody' | 'vocal';
  /** Grid notes of the melody (kind 'melody'). */
  notes: Note[];
  bpm: number;
  key: number;
  scale: string;
  name: string;
  /** The vocal on a sampler track starting at tick 0 (kind 'vocal'). */
  vocal?: Track;
}
export interface VersionPlan { genre: string; bpm: number; switches: SwitchKind[]; seed: number; kit?: string }
export interface Preferences { genres: Record<string, number>; switches: Record<string, number>; kits: Record<string, number> }

const KEY = 'beatmaker.producer.kept';
const SWITCH_SETS: SwitchKind[][] = [['drums', 'beat'], ['feel', 'drums'], ['beat', 'feel'], ['drums', 'feel'], ['beat', 'drums'], ['feel', 'beat']];

export function loadPreferences(): Preferences {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? '');
    return { genres: v.genres ?? {}, switches: v.switches ?? {}, kits: v.kits ?? {} };
  } catch {
    return { genres: {}, switches: {}, kits: {} };
  }
}

/** Remember a kept version: its style, switch kinds and kit count towards future runs. */
export function rememberKept(plan: VersionPlan): Preferences {
  const p = loadPreferences();
  p.genres[plan.genre] = (p.genres[plan.genre] ?? 0) + 1;
  for (const s of plan.switches) p.switches[s] = (p.switches[s] ?? 0) + 1;
  if (plan.kit) p.kits[plan.kit] = (p.kits[plan.kit] ?? 0) + 1;
  try {
    localStorage.setItem(KEY, JSON.stringify(p));
  } catch {
    /* private mode: nothing remembered */
  }
  return p;
}

/** A genre's tempo for a memo: the memo's, doubled or halved, whichever falls in (or nearest) its range. */
export function tempoFor(genre: string, bpm: number): number {
  const g = GENRE_BY_ID.get(genre) ?? GENRES[0];
  const options = [bpm, bpm * 2, bpm / 2].map((b) => Math.min(g.bpm[1], Math.max(g.bpm[0], b)));
  const dist = (b: number) => Math.min(...[bpm, bpm * 2, bpm / 2].map((x) => Math.abs(Math.log2(b / x))));
  return Math.round(options.sort((a, b) => dist(a) - dist(b))[0]);
}

/** How well a genre suits a fixed tempo (0..1): 1 inside its range at 1×, ½× or 2×. */
function tempoFit(genre: string, bpm: number): number {
  const g = GENRE_BY_ID.get(genre)!;
  const d = Math.min(...[bpm, bpm * 2, bpm / 2].map((b) => (b < g.bpm[0] ? g.bpm[0] - b : b > g.bpm[1] ? b - g.bpm[1] : 0)));
  return Math.exp(-d / 12);
}

/**
 * Plan `count` versions, each in a different style. A melody can move to each style's own tempo;
 * a kept vocal fixes the tempo, so styles that fit it come first. Kept styles rank higher.
 */
export function planVersions(memo: Pick<MemoInput, 'kind' | 'bpm'>, count: number, switchCount: number, seed: number, prefs: Preferences = loadPreferences(), kits: string[] = []): VersionPlan[] {
  const rng = mulberry32(seed);
  const total = Object.values(prefs.genres).reduce((a, b) => a + b, 0) || 1;
  const ranked = GENRES.map((g) => ({
    id: g.id,
    score: (memo.kind === 'vocal' ? 2 * tempoFit(g.id, memo.bpm) : 0.5 + 0.5 * tempoFit(g.id, memo.bpm)) + (prefs.genres[g.id] ?? 0) / total + 0.3 * rng(),
  })).sort((a, b) => b.score - a.score);
  // Switch sets: favourite kinds first.
  const kindScore = (set: SwitchKind[]) => set.slice(0, switchCount).reduce((s, k) => s + (prefs.switches[k] ?? 0), 0);
  const sets = [...SWITCH_SETS].sort((a, b) => kindScore(b) - kindScore(a));
  const kitOrder = [...kits].sort((a, b) => (prefs.kits[b] ?? 0) - (prefs.kits[a] ?? 0));
  return ranked.slice(0, Math.max(1, Math.min(count, GENRES.length))).map((g, i) => ({
    genre: g.id,
    bpm: memo.kind === 'vocal' ? Math.round(memo.bpm) : tempoFor(g.id, memo.bpm),
    switches: sets[i % sets.length].slice(0, switchCount),
    seed: Math.floor(rng() * 1e9),
    kit: kitOrder.length ? kitOrder[i % kitOrder.length] : undefined,
  }));
}

/** Build one version: core around the memo, full form, the kit, the vocal on the first verse. */
export function makeVersion(memo: MemoInput, plan: VersionPlan, o: { seconds: number; palette: string[]; doubles?: boolean }): Song {
  const g = GENRE_BY_ID.get(plan.genre) ?? GENRES[0];
  const scale = memo.scale;
  let core: Song;
  if (memo.kind === 'melody' && memo.notes.length) {
    core = backMelody(memo.notes, { genre: plan.genre, key: memo.key, scale, bpm: plan.bpm, palette: o.palette, seed: plan.seed });
  } else {
    core = generateSong({ genre: plan.genre, seed: plan.seed, key: memo.key, scale: scale === 'major' || scale === 'minor' ? scale : undefined, bpm: plan.bpm, bars: 8, palette: o.palette, intro: false });
  }
  if (memo.vocal) core.tracks.push(cloneSong({ tracks: [memo.vocal] } as Song).tracks[0]);
  const form = planForm(core, { seconds: o.seconds, switches: plan.switches });
  const song = buildForm(core, form, plan.seed);
  if (plan.kit) for (const t of song.tracks) if (t.kind === 'drums') t.instrument = plan.kit;
  // A kept vocal comes in on the first verse (or the first hook).
  const vocal = memo.vocal && song.tracks.find((t) => t.id === memo.vocal!.id);
  if (vocal) {
    const at = song.sections?.find((s) => s.name.startsWith('Verse')) ?? song.sections?.find((s) => s.name.startsWith('Hook'));
    vocal.notes[0].start = at?.tick ?? 0;
    const end = vocal.notes[0].start + vocal.notes[0].dur;
    if (end > song.bars * BAR) song.bars = Math.ceil(end / BAR);
    vocal.volume = 0.95;
    produceVocal(song, vocal, o.doubles ?? true);
  }
  song.name = `${memo.name} · ${g.label}`;
  return song;
}

/**
 * A vocal chain (low cut, presence, compression, space), optional doubles panned left and right,
 * and the beat making room: melodic parts drop back wherever the vocal sings. All plain track settings.
 */
export function produceVocal(song: Song, vocal: Track, doubles: boolean): void {
  Object.assign(vocal, { hpf: 100, eqLow: -1, eqMid: 2, eqMidFreq: 3000, eqHigh: 1.5, reverb: 0.18, echo: 0.12, fx: { ...vocal.fx, comp: 0.5 } });
  const span = vocal.notes[0];
  const from = span.start, to = span.start + span.dur;
  for (const t of song.tracks) {
    const role = roleOf(t);
    if (role !== 'melody' && role !== 'counter' && role !== 'chords') continue;
    for (const n of t.notes) if (n.start >= from && n.start < to) n.vel *= role === 'chords' ? 0.85 : 0.7;
  }
  if (!doubles) return;
  const at = song.tracks.indexOf(vocal) + 1;
  const copies = [-1, 1].map((side) => ({
    ...cloneSong({ tracks: [vocal] } as Song).tracks[0],
    id: newTrackId(),
    name: `${vocal.name} double ${side < 0 ? 'L' : 'R'}`,
    pan: 0.6 * side,
    tune: (vocal.tune ?? 0) + 9 * side,
    volume: 0.3,
    reverb: 0.25,
    echo: 0,
    notes: [{ ...span, id: newNoteId(), start: span.start + (side < 0 ? 2 : 3) }],
  }));
  song.tracks.splice(at, 0, ...copies);
}

/** Plain sentences on why a version sounds as it does: tempo, chords, form, switches, vocal. */
export function explainVersion(memo: Pick<MemoInput, 'kind' | 'bpm'>, plan: VersionPlan, song: Song): string[] {
  const g = GENRE_BY_ID.get(plan.genre) ?? GENRES[0];
  const out: string[] = [];
  if (memo.kind === 'vocal') out.push(`Tempo ${plan.bpm}: your vocal's own tempo, so it stays in time.`);
  else if (Math.abs(plan.bpm - memo.bpm) < 1) out.push(`Tempo ${plan.bpm}: the tempo you hummed at, which suits ${g.label} (${g.bpm[0]}–${g.bpm[1]}).`);
  else out.push(`Tempo ${plan.bpm}: your memo is about ${Math.round(memo.bpm)} BPM; ${g.label} lives at ${g.bpm[0]}–${g.bpm[1]}, so it was ${plan.bpm > memo.bpm * 1.5 ? 'doubled' : plan.bpm < memo.bpm / 1.5 ? 'halved' : 'nudged'} into that range.`);
  const chords = song.tracks.find((t) => roleOf(t) === 'chords');
  const hook = song.sections?.find((x) => x.name.startsWith('Hook'));
  if (chords && hook) {
    const names: string[] = [];
    for (let b = 0; b < 4; b++) {
      const at = hook.tick + b * BAR;
      // The chord held over the downbeat, or else the first one struck in the bar (stabs, off-beat chords).
      let held = chords.notes.filter((n) => n.start <= at && n.start + n.dur > at);
      if (!held.length) {
        const first = Math.min(...chords.notes.filter((n) => n.start >= at && n.start < at + BAR).map((n) => n.start));
        held = chords.notes.filter((n) => n.start === first);
      }
      const c = detectChord(held.map((n) => n.pitch));
      if (c) names.push(c.name);
    }
    if (names.length) out.push(`Chords ${names.join(' – ')}: ${memo.kind === 'melody' ? 'chosen bar by bar so your melody lands on chord tones' : `a ${g.label} progression in the key of your vocal`}.`);
  }
  if (song.sections?.length) out.push(`Form: ${song.sections.map((x) => x.name.replace(' · switch', '*')).join(', ')} (* = beat switch). Verses are thinner so the hooks lift; fills, crashes and a short drop lead into each hook.`);
  const words: Record<SwitchKind, string> = { drums: 'a new drum pattern with the 808 following the new kicks', feel: 'a feel change (half-time drums or a tempo shift)', beat: 'a whole new beat in another style, your melody on top' };
  song.sections?.filter((x) => x.name.includes('switch')).forEach((x, i) => {
    const kind = plan.switches[i];
    const tempo = song.tempoChanges.find((c) => c.tick === x.tick);
    const what = kind === 'feel' ? (tempo ? `a tempo shift to ${tempo.bpm} BPM` : 'half-time drums, with the 808 following the new kicks') : kind && words[kind];
    if (what) out.push(`Switch ${i + 1} at bar ${x.tick / BAR + 1}: ${what}.`);
  });
  if (plan.kit) out.push('Drums use one of your saved packs.');
  if (song.tracks.some((t) => /double [LR]$/.test(t.name))) out.push('Vocal: low cut, presence and compression, doubles panned left and right, and the melody steps back wherever you sing.');
  return out;
}

/** A short label for a plan, e.g. "Trap · 142 BPM · switches: new drums, new beat". */
export function describePlan(plan: VersionPlan): string {
  const words: Record<SwitchKind, string> = { drums: 'new drums', feel: 'feel change', beat: 'new beat' };
  const g = GENRE_BY_ID.get(plan.genre);
  return `${g?.label ?? plan.genre} · ${plan.bpm} BPM${plan.switches.length ? ' · ' + plan.switches.map((s) => words[s]).join(', ') : ''}`;
}
