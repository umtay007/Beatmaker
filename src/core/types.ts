/** Ticks per quarter note. One 16th step = PPQ / 4 = 24 ticks. */
export const PPQ = 96;
export const STEP = PPQ / 4;
export const BEATS_PER_BAR = 4;
export const BAR = PPQ * BEATS_PER_BAR;
/** Longest song (full-length MIDI imports: 1024 bars is 13 minutes at 160 BPM). */
export const MAX_BARS = 1024;

export interface Note {
  id: number;
  /** MIDI pitch. For drum tracks this is a General MIDI drum number (36 = kick, 38 = snare, ...). */
  pitch: number;
  /** Start in ticks. */
  start: number;
  /** Duration in ticks. */
  dur: number;
  /** Velocity 0..1. */
  vel: number;
  /** Editable resynthesis parameters. The two curves span the note's duration. */
  tone?: NoteTone;
}

export interface NoteTone {
  sub?: boolean;
  harmonics: number[];
  levels: number[];
  cents: number[];
  width: number;
}

export type TrackKind = 'drums' | 'synth';
export interface DrumModel {
  bands: number[][];
  sweep?: number[];
}

/** A sound fitted to a recording (instrument 'fitted'): its overtones, and how a note swells and fades. */
export interface FittedSound {
  /** Amplitude of each harmonic; the first is the fundamental. */
  harmonics: number[];
  /** A note's level from its start, one value every `step` seconds (it rises to the first from nothing, and holds the last). */
  envelope: number[];
  step: number;
  /** Cents between the outermost of five slightly detuned voices, spread left to right (0 or absent: one voice). */
  unison?: number;
}

export interface Track {
  id: string;
  name: string;
  kind: TrackKind;
  /** Instrument id (a drum kit id for drum tracks). */
  instrument: string;
  drumMatch?: { preset: string; voices: Record<number,DrumModel>; tune?: number; decay?: number };
  /** Blend the selected preset with an additive voice, only while this preset is selected. */
  toneMatch?: { preset: string; mix: number; gain: number; harmonics: number[]; bendDepth?: number };
  color: string;
  volume: number;
  /** Fader setting at which an automatically matched volume lane plays at unity trim. */
  matchedVolume?: number;
  pan: number;
  /** Reverb send 0..1. */
  reverb: number;
  /** Echo (tempo-synced delay) send 0..1. */
  echo?: number;
  /** Fine tuning of this track in cents (synth tracks). */
  tune?: number;
  /** Synth tracks: seconds a note takes to die away once it ends, when shorter than the
   *  instrument's own tail (0 = the instrument's own). Makes a sustained or ringing sound staccato. */
  release?: number;
  /** Sidechain ducking on the song's kick drum: how far the track dips, in dB (0 = off). */
  duck?: number;
  /** How long the ducking takes to swell back, in seconds. */
  duckRelease?: number;
  /** Tone controls in dB: low shelf at 150 Hz, a bell at eqMidFreq and a high shelf at 6 kHz. */
  eqLow?: number;
  eqMid?: number;
  eqMidFreq?: number;
  eqHigh?: number;
  /** Low-cut and high-cut filter cutoffs in Hz (20 and 20000 = off). */
  hpf?: number;
  lpf?: number;
  /** Resonance of the high-cut filter 0..1. */
  res?: number;
  /** The sound and settings of a sampler track (instrument 'sampler'). */
  sampler?: SamplerSettings;
  /** The user's soundfont a track plays (instrument 'soundfont'). */
  soundfont?: SoundfontSettings;
  /** The sound of a track fitted to a recording (instrument 'fitted'). */
  fitted?: FittedSound;
  /** Colour effects after the EQ (see TrackFx). */
  fx?: TrackFx;
  /** Automation lanes: breakpoints that move a setting over time (they override its fixed value). */
  automation?: Partial<Record<AutoParam, AutoPoint[]>>;
  mute: boolean;
  solo: boolean;
  /** Whether the track is drawn by the visualizer. */
  visible: boolean;
  notes: Note[];
}

/** Per-track colour effects: amounts 0..1 (0 = off), width 0..2 (1 = unchanged). */
export interface TrackFx {
  saturation?: number;
  lofi?: number;
  comp?: number;
  chorus?: number;
  wobble?: number;
  width?: number;
}

/** Track settings that can be automated. */
export type AutoParam = 'volume' | 'pan' | 'lpf' | 'hpf' | 'reverb' | 'echo' | 'pedal';

export interface AutoPoint {
  tick: number;
  value: number;
}

/** A user's SF2 / SF3 file or SFZ instrument, kept in this browser's library. */
export interface SoundfontSettings {
  /** Library id of the .sf2/.sf3 file, or of the .sfz text. */
  file: string;
  /** Its file name. */
  name: string;
  /** Index into the soundfont's presets (sorted by bank, then program), and that preset's name. */
  preset: number;
  presetName: string;
  /** SFZ: library ids of its sample files, by path relative to the .sfz. */
  samples?: Record<string, string>;
}

export type SamplerMode = 'pitch' | 'slice' | 'loop';

export interface SamplerSettings {
  /** Library file id of the sound (stored in this browser). */
  file: string;
  /** Its original file name. */
  name: string;
  mode: SamplerMode;
  /** Pitch mode: the key that plays the sound at its own pitch. */
  root: number;
  /** Trim: the part of the sound used, 0..1 of its length. */
  start: number;
  end: number;
  /** Slice mode: equal slices when `points` is empty. */
  slices: number;
  /** Slice mode: detected chop points in seconds (from the transients). */
  points?: number[];
  pads?: { tune:number; gain:number; reverse:boolean }[];
  transpose?: number;
  /** Loop mode: how many beats the trimmed sound spans (sets the playback speed). */
  beats: number;
  /** Level in dB. */
  gain: number;
  /** Attack and release in seconds. */
  attack: number;
  release: number;
  reverse: boolean;
}

export const DEFAULT_SAMPLER: Omit<SamplerSettings, 'file' | 'name'> = {
  mode: 'pitch',
  root: 60,
  start: 0,
  end: 1,
  slices: 8,
  beats: 4,
  gain: 0,
  attack: 0.002,
  release: 0.05,
  reverse: false,
};

export interface TempoChange {
  tick: number;
  bpm: number;
}

export interface Song {
  name: string;
  artist: string;
  bpm: number;
  /** Additional tempo changes after tick 0 (normally only present in imported MIDI). */
  tempoChanges: TempoChange[];
  /** Swing 0..1 (0 = straight, 1 = hard shuffle). Applied to off-beat 16ths. */
  swing: number;
  bars: number;
  /** Key root pitch class 0..11. */
  key: number;
  scale: string;
  tracks: Track[];
  loop: { enabled: boolean; start: number; end: number };
  /** Optional backing audio (not persisted; lives in the audio engine). */
  audioOffset: number;
  /** When a backing audio file is loaded: play the synths too? */
  synthsWithAudio: boolean;
  /** Keep the original for A/B only; exclude it from normal playback and exports. */
  referenceOnly?: boolean;
  /** Fine tuning of every synth, in cents (match a reference recording that is not at A = 440 Hz). */
  tuning?: number;
  /** Echo delay time in beats (0.75 = dotted 8th, 2/3 = quarter triplet). */
  echoBeats?: number;
  /** Master processing of the song's own tracks (not the reference audio). */
  master?: MasterSettings;
  /** Named parts of the song (intro, verse, hook…), each running to the next marker. */
  sections?: Section[];
  /** Linked loops: stretches whose copies stay the same (edit one, all follow). */
  loops?: LinkedLoop[];
  /** Timed lyrics, shown in the visualizer and the exported video. */
  lyrics?: LyricLine[];
}

/** A line of lyrics, shown from its tick. */
export interface LyricLine {
  tick: number;
  /** Where the singing of the line stops (else it runs to the next line, within reason). */
  end?: number;
  text: string;
}

export interface LinkedLoop {
  id: string;
  name: string;
  /** Length in ticks (whole bars). */
  length: number;
  /** Where each copy starts (ticks, on bar lines), in order. */
  starts: number[];
  /** The tracks it links; all of them when absent. */
  tracks?: string[];
}

export interface Section {
  /** Start, on a bar line. */
  tick: number;
  name: string;
}

export interface MasterSettings {
  /** Graphic EQ gains in dB for 31, 63, 125, 250, 500 Hz, 1, 2, 4, 8 and 16 kHz. */
  eq: number[];
  /** Stereo width: 0 = mono, 1 = unchanged, 2 = twice the side signal. */
  width: number;
  /** Output gain in dB (into the master compressor and limiter). */
  gain: number;
  /** Reverb length in seconds. */
  reverbSize: number;
}

/** Filter cutoffs that mean "off", and the default duck release. */
export const HPF_OFF = 20;
export const LPF_OFF = 20000;
export const DUCK_RELEASE = 0.25;

export const DEFAULT_MASTER: MasterSettings = { eq: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0], width: 1, gain: 0, reverbSize: 2.4 };

let nextNoteId = 1;
export function newNoteId(): number {
  return nextNoteId++;
}
export function bumpNoteIds(song: Song): void {
  for (const t of song.tracks) for (const n of t.notes) if (n.id >= nextNoteId) nextNoteId = n.id + 1;
}

let nextTrackId = 1;
export function newTrackId(): string {
  return 't' + (nextTrackId++).toString(36) + Math.random().toString(36).slice(2, 6);
}

export function songLengthTicks(song: Song): number {
  return song.bars * BAR;
}

export function cloneSong(song: Song): Song {
  return JSON.parse(JSON.stringify(song)) as Song;
}
