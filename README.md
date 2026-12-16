# Beatmaker Studio

Make any beat from scratch in your browser, then turn it into a synced music video.

Beatmaker is a beat maker and a MIDI music-video visualizer (in the spirit of
[VIDI Studio](https://app.dozingwhale.net/vidi-studio/)) in one app. Drums and most instruments are
synthesized in real time with the Web Audio API; 39 real, recorded instruments stream in on demand
when you use them. It can also remake a finished song by itself: give it a recording and it writes
the drums, bass, chords, melody, instruments, mix and timed lyrics as a project you can edit. The visualizer draws each note of your beat as it plays, and you can export the
result as an MP4 or WebM video.

## From a voice memo to a finished song

**File → Voice memo → song…** takes a recording of you humming, singing or rapping and turns it into
several full songs to choose from. Every note, sound, section and fader in them stays editable.

1. **Choose a voice memo.** Any audio file works. The app works out whether it is a **melody** (humming
   or singing on steady notes) or a **vocal to keep** (rap, or singing you want to hear). It also finds the
   tempo and key. Change any of these if they're wrong.
2. Pick the **length** (2:00–3:30), the number of **beat switches** (0–3) and the number of **versions** (1–5).
3. **Make the songs.** Each version is in a different style.
   - A melody keeps its notes, gets chords fitted to it bar by bar, and moves to each style's own tempo.
   - A vocal keeps its tempo, comes in on the first verse, and gets a vocal chain, doubles panned left and
     right, and a beat that steps back while you sing.
   - Your saved drum packs are used when **Use my saved drum packs** is on.
4. **Listen** plays a version from its first hook, mixed. **Why it sounds like this** explains the tempo, chords,
   form, switches and mix. **Keep** loads it (Ctrl+Z goes back) and offers to render the melody with one of your
   VST3s (Serum suggested). What you keep is remembered: those styles, switch kinds and drum packs come first next time.

**File → Build full song…** does the arranging step on any beat. Your 4–16-bar loop becomes an intro, hooks,
verses, a bridge and an outro:
- **Energy:** verses are thinner so the hooks lift.
- **Transitions:** fills, crashes, a short kick-and-808 drop and a riser lead into each hook.
- **Beat switches**, in three kinds: **new drums + 808** (same chords), a **feel change** (half-time drums or a
  tempo shift, never under a kept vocal) and a **whole new beat** in another style (the melody stays, with clashing notes moved).
- Switched parts go on their own tracks (`· switch 1`), so you can compare and edit them separately.

**File → Ask the producer…** edits the song in plain words, one undo step per request. Some examples:
- *melody louder in the hook*
- *new 808*
- *more hi-hat rolls in the verses*
- *mute the chords in the intro*
- *transpose up 2*, *150 bpm*, *swing 20%*
- *more reverb on the chords*, *kick quieter*
- *add a harmony in the hook* (a third above in the key, on its own track)
- *thin the verses*
- *mix it*

Each change is explained. When you turn a part up or down, a third of that correction is remembered and
feeds future auto mixes.

**File → Auto mix** renders each part over a hook and sets its fader against the drums: 808 −1 dB, vocal +1,
melody −4, chords −8, counter −10, plus your learned corrections. Pads duck the kick, and the master gain is set
so the mix meets the limiter at a steady level. It only changes faders, so you can adjust anything afterwards.

**File → Critique my song…** renders four bars from the middle of each section and points out weak spots, each
with a **Try a fix** button:
- hooks that don't lift above the verses
- an intro as loud as the hook
- clipping
- an 808 that doesn't land with the kick
- a melody buried inside the chords
- silent bars, no sections, or a song that is too short

**Fix what you can** tries each suggested fix, renders again, and keeps it only if that warning is gone and nothing
new appears. Otherwise it puts the song back and says why.

**File → Export REAPER project** saves a ZIP with a `.rpp` project, the stems as audio tracks, each part's notes on a
muted MIDI track (drums on channel 10), plus the tempo, tempo changes and section markers. Swing is printed in the
stems; the MIDI is straight.

Run every test at once at `/tests/index.html` on the dev server.

## Remix studio and local plugins

Start with an editable beat. For a recording, run **File → Remake a song automatically**
first. Open **Remix**, type a request, then use **Before**, **Hear remix** and **Next take**
to compare four variations. **Apply remix** is undoable. The rhythm generator follows your
bass or chord notes and mutes the previous rhythm tracks. It recognizes Nine Vicious,
Step Team and Dark trap, plus instructions such as “keep my melody”, “drums only”,
“no slides”, “triplet rolls”, “154 BPM” and “20% swing”. The highlighted style is the
starting point for an unrecognized request.

On the local server, **Hear remix** and **Apply remix** can scan the
[Nine Vicious tutorial](https://www.youtube.com/watch?v=s3IafyrM6Yo) and the
[Step Team tutorial](https://www.youtube.com/watch?v=QhdZh6scgKU).
The first scan samples up to 12 video frames, normally three seconds apart.
Under **Learn from a tutorial**, change the start second or spacing and press **Watch**
to inspect another section. Search YouTube, paste a link or select **Local video**.
Public scans require FFmpeg on PATH and contact YouTube. Local videos stay on this computer.
The browser caches observations by video ID or local filename. **Clear scan** drops the active result
and switches off automatic watching. **Read cues** uses saved notes, captions or descriptions.

For a broader pass, open **Learn from a tutorial**, enable **Scan scene changes**
and press **Watch** or **Local video**. The scanner checks up to 96 positions across a
public video and reads up to 24 frames chosen by scene changes. Local scans use up to
80 positions and 20 frames. Videos up to 30 minutes are supported. This can miss brief
changes. For public videos the scanner also looks for supported percentages in nearby
English captions. Use the saved scans menu to switch lessons. Rescanning the same
video replaces the earlier observations. No tutorial audio is used in the project.

Review the detected preset, tempo, knob readings and available piano rolls before applying.
The scanner looks for labeled FL Studio keyboards and repeating bar lines. It quantizes
visible notes to sixteenths and repeats the selected phrase on the countermelody.
If the grid is unreadable, the generated pattern stays in place. Glare, scrolling,
cropping, themes and small labels can cause errors. The ≈ symbol marks a dial estimate.
The renderer uses the latest supported values through the chosen frame. It does
not replay continuous knob motion. Override values with a request like
“Nine Vicious, Serum, cutoff 45%, keep my tempo” or enter a preset name.

Automatic rendering uses a matching installed instrument, defaulting to Serum for
an unspecified instrument. Choose **Built-in instruments only** to skip native code.
The host can load matching .vstpreset files under the plugin directory. For Serum 2
it also searches the adjacent Presets folder and ZIPs in `Serum banks` for .SerumPreset
files. It transfers supported oscillator, filter and envelope controls. Custom wavetables,
routing and effects may differ. Review the render message for substitutions or skipped settings.
The VST lead plays from a frozen sampler track. Its source MIDI stays on the muted
Countermelody track. Preview uses temporary memory. Save a project ZIP to include the render.

### Match a sound

Select a source track or use **Load reference** with a short, isolated instrument.
When a separated music stem is available the studio selects it by default.
**No sound matching** skips auditions. A backing mix can bias the result toward drums
or vocals. During **Hear remix** the studio compares up to four seconds of the reference
with short renders of the new countermelody. No reference file is added to the song.

- **Serum 2** tries a shortlist of partial presets and then adjusts controls on the best
  candidate. Explicit preset overrides lock the patch choice. Supplied knob percentages
  take precedence over trial values. The local plugin process receives a short PCM excerpt.
- **Built-in instruments only** auditions seven voices including Satin reed, Opal chime
  and Cloud drift. It renders the best candidate again with fitted EQ and keeps the EQ
  only if the score improves. Name a voice in the request to lock it.

Lower distance means more similar measured tone, stereo width and dynamics. Compare
scores within a single audition. The two engines use different scales. **Apply remix**
uses the preview settings when the inputs are unchanged. It renders the entire part,
so a plugin with random modulation can sound slightly different on successive runs.

**Sampler** detects the root of pitched one-shots. **Trim & level** removes edge silence
and sets the peak near −1 dB. In **Chopped**, select a pad for individual tuning, gain
and reverse. Shift-click to split, Alt-click to merge. Write the chops to the track to
rearrange the pattern. Writing replaces that track's notes and supports undo.

**File → VST3 on selected track** and **Tools → VST3 instrument or effect** use the
local development server. Run `npm run dev` and open the loopback URL. The standalone
HTML supports remix presets, pasted notes and sampling. Live tutorial lookup and native
plugins require the local server. The server uses `tools/sep/venv/Scripts/python.exe`
when present, otherwise `python` on PATH. Install the dependencies into that interpreter
with `python -m pip install -r tools/studio-requirements.txt` if needed.

The host lists VST3 files under `VSTS` and the standard system plugin folder. Only load
trusted native plugins. **Load controls** opens a fresh plugin instance in a separate
process. Filter controls or use **Map controls** with “cutoff 40%, drive 15%”.
Percentages use normalized plugin values. Ambiguous names are skipped. The host remembers
rendered control values locally. It does not open native editors, load arbitrary preset
banks or handle plugin activation. Plugins needing a selected patch or interactive setup
may return silence or time out.

Instruments receive note pitch, velocity and timing. Effects receive the solo track audio.
**Render to sampler** freezes up to 359 seconds and mutes the source, preserving its notes.
Save the project ZIP for portable playback. Re-render after editing the source MIDI.
Open `/tests/studio.html` on the local server to check the sampler, remix and control mapping.

## Features

**Make the beat**

- **Generate a beat in one click** in 9 styles: Trap, Boom Bap, Lo-Fi, House, UK Drill,
  Reggaeton, Afrobeats, Drum & Bass and Synthwave. Each one writes drums, bass or 808 (with
  slides), voiced chord progressions and a melody built from a motif. You can edit every note
  afterwards.
- **Start blank and program your own.** Melodic tracks use a piano roll with scale highlighting,
  and drum tracks use a step grid. Both have a velocity lane, box selection, copy/paste, duplicate,
  transpose, nudge, quantize, humanize and undo/redo.
- **85 instruments** in families (Keys, Guitar, Strings, Brass, Woodwind, Bass, Pluck, Mallet, Bell,
  Pad, Lead, Vocal):
  - **39 real, sampled instruments**: grand piano (also with all 16 of its recorded velocity
    layers, so soft notes sound softer and darker), pipe organ, harmonium, acoustic, nylon and clean
    electric guitar, electric and upright bass, violin, cello, harp, trumpet, trombone, French horn,
    tuba, saxophone, flute, clarinet, bassoon and xylophone, plus ensembles and colours: a string
    section, tremolo and pizzicato strings, choir (aahs and oohs), brass section, oboe, pan flute,
    ocarina, whistle, Rhodes-style electric piano, harpsichord, music box, celesta, glockenspiel,
    tubular bells, vibraphone and marimba. Each note varies a touch in level and tuning, so repeated
    notes don't sound copy-pasted. Only the notes a song uses are downloaded; offline, a matching synth stands in, and exports retry the download first and
    warn you which instruments would still use a stand-in.
  - **Physically modelled plucked strings**: koto, sitar (with its buzzing bridge), pizzicato strings.
  - **Mallets and bells**: kalimba, marimba, vibraphone, steel drum, music box, celesta, tubular
    bells, bell and glockenspiel.
  - **Keys**: electric piano, Wurlitzer, clavinet, piano, organ, accordion.
  - **Basses**: 808, 808 Smooth, 808 Punch (with the kick built in), 808 Distorted, sub, deep, reese,
    FM, acid 303, wobble and log-drum.
  - **Synths, pads and voices**: pad, strings, wide dark strings, choir, vocal ooh, vocal chop,
    supersaw, chord stab, synth lead, sine lead, chiptune, plus flute, whistle, harmonica, pan flute
    and brass.
- **9 synthesized drum kits** (Trap 808, Florida Trap, Boom Bap, Lo-Fi Dusty, House 909, Breaks,
  Retro 80s, Acoustic Kit, Afro Percussion) with 20 voices each, including snap, tambourine, congas,
  bongo, woodblock, triangle, shaker, cowbell, toms, crash and ride.
- **Recorded drum machines**: a real **TR-808** (plus a long-kick variant for trap), **TR-909** and
  **TR-707**, streamed on demand. Voices a machine never had fall back to synthesized ones.
- **Sections and arranging**: right-click the ruler to mark sections (Intro, Verse, Hook…), then
  loop, duplicate or delete a whole section, or insert, duplicate and delete bars. These edits move
  every track's notes and automation, the markers, tempo changes and the loop together.
  Double-click the ruler to loop the section under the pointer. Sections export as MIDI markers
  (and markers from a DAW's MIDI come back as sections).
- **Automation**: the lane under the editor switches (click its name) from note velocities to a
  curve for the track's volume, pan, high cut, low cut, reverb or echo, or to a **sustain pedal**
  (notes released while it is down ring on until it comes up; MIDI's CC 64 comes in and goes out as
  this lane). Click to add points, drag
  them, right-click to delete; values move in straight lines between points (filters on a log
  scale). It plays live, in WAV/stem/video exports, and survives loops and seeks.
- A **sampler** for your own sounds (Instrument → Sampler…): play a one-shot or vocal chop across
  the keyboard, **chop** a phrase or loop at its hits (one chop per key from C3, each cutting off
  the last, and a button that writes the chops back into the track), or play a **loop** stretched to
  the song tempo. With trim, level, attack, release and reverse. Sounds stay in your browser.
- **Your own soundfonts** (Instrument → Soundfont…): open an `.sf2`, `.sf3` or `.sfz` (with its
  samples folder) and pick any preset. The file stays in your browser and saves with the project.
- **Linked loops**: right-click the ruler to make bars a linked loop (over all tracks or one), then
  fill the song with it or place copies. Edit the notes of any copy and every copy follows, like
  patterns in a loop-based DAW; unlink a copy to change just that one.
- **Vocal tracks** (Instrument → Vocal track…): the original's separated vocals, or a recording of
  your own, played in time with the song and lined up with the original or from bar 1.
- **Load your own drum packs**: pick (or drop) the folder of any sample pack you have. Files are
  matched to drum voices by name ("Kick 01.wav", "Hats/Open Hat 3.wav", "BD0025.WAV"…), you can
  change any pick with a preview, and the pack is saved in your browser as a kit. Nothing is
  uploaded.
- Swing, tempo, key and scale, a loop range, a metronome, and live input from your computer
  keyboard with recording.
- A song-wide **tuning** control (in cents) and a per-track **fine tune**, for matching recordings
  that aren't at A = 440 Hz or an 808 that sits a little sharp.
- A **"New part" button** that rewrites a single track in any style.
- A mixer with volume, pan, reverb send, a tempo-synced **echo** send (1/8, dotted 1/8, 1/4
  triplet…), mute and solo for each track.
- Per-track **FX** in the editor bar: echo, fine tune, **note tail** (cut a ringing or sustained
  instrument short once each note ends, for staccato plucks), **sidechain ducking** (the track dips on
  every kick and swells back, like a sidechained compressor, with depth and release), a 3-band
  **EQ** with a sweepable mid, a **low-cut / high-cut filter** with resonance, and **colour**:
  saturation, a compressor, chorus, tape wobble, lo-fi (a narrower band and fewer bits) and stereo
  width.

**Remake an existing beat**

- **Remake a song automatically** (File → Remake a song automatically…). Pick the recording and it
  works out the tempo, key and tuning. It checks for a sustained tempo switch and separates the
  recording into drums, bass, harmony and vocals with HTDemucs. It tracks individual drum attacks,
  follows changes in bass pitch and combines held notes with repeated attacks from Basic Pitch.
  It compares instruments across active passages, fits the chords and lead together, follows
  level changes bar by bar and checks the master against the requested mix. You can also keep the
  original vocals on a track and transcribe timed lyrics. Nothing is uploaded. The models download
  once (about 180 MB for separation,
  100 MB for the lyrics) and it takes a few minutes, longer without a GPU. Then press **B** to
  compare with the original.
- **A/B compare** (B, or the A/B button): switch between the original and your remake while both
  keep playing in sync, level-matched, with both spectra drawn over each other.
- **Instrument finder** (the search button on a track's bar): renders the track's notes with every
  instrument (or kit) and ranks them against the original, listening only where that track plays,
  so you can hear the closest few and pick one.
- **Load the original track as a reference.** *Detect tempo, key & align grid* finds its BPM,
  first beat (to the millisecond), key and tuning. The waveform then appears behind the editor, so you can program the drums and
  notes by ear while it plays. The *Shift grid* buttons (−1, −½, +½, +1 beat) fix any leftover
  offset, and *Starter beat* writes a first draft in any style on that tempo, key and length.
- **Analyze sound & match mix** measures what the original's mix engineer did: the EQ curve,
  loudness and compression, stereo width, reverb length, tempo-locked echo, bass saturation and
  sidechain pumping. It can't name plugins, only what they did. *Match my mix to it* renders your
  song, compares it with the same stretch of the original (use the loop to pick an instrumental
  part) and sets the new **Master** section: a 10-band EQ, stereo width, output level, reverb length
  and echo timing. If the original pumps, it also ducks your melodic tracks on the kick, adjusting
  the depth until your render dips as far as the original.
- **Transcribe drums & notes** writes the original out as tracks, over the loop or the whole song:
  drums from a beat detector (kick, snare and hi-hat found on every 16th, with an adaptive
  threshold per part), and bass, chords and melody from Spotify's Basic Pitch model, split into
  parts by how the notes sit against each other and quantized to the grid. The model (about 2 MB)
  downloads once and runs in the browser. It's a first draft to clean up: on test songs it gets
  about 80–90% of kicks and hats and half the bass notes, while chords and melodies come out rough,
  better on clear instruments like piano or guitar than on pads and bells.
- Files are recognized by their content, so downloads without an extension still open.
- **Import MIDI** of any song or beat. Channel 10 and tracks named like drums ("kick", "hat", …)
  become drum tracks, and GM programs are mapped to the closest instrument (the real, sampled ones
  where they exist). Imports keep tempo changes, key signatures and the sustain pedal.
- **Visualize a real recording:** import the song's MIDI and load its audio. You hear the
  recording and the video follows the MIDI notes, which is the VIDI workflow.

**Make the video**

- The notes can flow right to left or fall top to bottom. You can set the hit-line position, the
  time on screen, and "compact" or "true interval" pitch spacing. Drums get their own lane.
- Note styles: solid, outline, gradient tail, neon or thin line. Head markers: circle, diamond,
  star, heart, square or any emoji.
- Hit effects: ripple, spark burst, lens flare, pluck (a vibrating string) and pulse.
- Background particles (sparkles, dust, comets, snow, twinkle, bubbles) that react to the bass.
- A camera that punches in and shakes on the kick (or on any track).
- A WebGL post-processing pass: bloom, fisheye or pincushion lens, chromatic aberration, color
  grade, vignette, film grain and scanlines.
- Overlays: an animated title and subtitle (20 Google Fonts), live **chord detection**, an audio
  spectrum (bars, wave or ring) and a progress bar.
- **Lyrics** (Visual → Lyrics, or File → Lyrics…), line by line as they are sung: a karaoke sweep,
  word by word, or whole lines, with the next line below. Paste or load an `.lrc`, `.srt`, `.vtt`
  or plain text, then time the lines by tapping along. Once the parts are separated, speech
  recognition (OpenAI's Whisper, in your browser) can write the lyrics out from the vocals, timed,
  or time the lines you typed. Singing fools it, so check the words.
- Intro and outro transitions: iris, fade, wipe and zoom.
- 9 look presets: Neon Pulse, Aurora Flow, Candy Pop, Lo-Fi Tape, Minimal Mono, Morning Sky,
  Mystic Violet, Falling Keys and Club Spectrum. There are also 8 track-color palettes.
- **Export video** as MP4 or WebM in 16:9, 9:16, 1:1 or 4:5, at 720p up to 4K and 30 or 60 fps.
  You can export the whole song or just the loop, with lead-in and tail.
- **Export WAV** (rendered offline, sample-aligned to the grid) or **MP3** (256 kbps), **export
  stems** (a WAV per track plus the full mix, in a ZIP; stems skip the master compressor so they add
  up to the mix), **export MIDI** (the whole song, or a `.mid` per track in a ZIP), and save or open
  projects as `.json`. A project that uses your own sounds (drum packs, sampler sounds) saves as a
  `.zip` with those sounds inside, so it opens with them in any browser.

## Getting started

For the closest instrumental to a recording, use **File → Remake a song automatically… →
Download instrumental (remove vocals)**. This sums the separated drums, bass and other stems,
preserves the full recording length, and scales peaks only when needed to avoid WAV clipping.
Separation can leave vocal residue or other artifacts; editable note transcription is approximate,
not a 1:1 reconstruction. Lyrics and original vocals are off by default. Automatic remakes keep
the full reference for A/B comparison only. Selected recordings and sampled drum hits play as
project tracks and are included in audio exports.

**Choosing a remake**

- Keep the defaults for an editable project without the original recording. **Sample the drum hits**
  is optional and saves isolated one-shots as a playable kit in the browser.
- Separated drums use a synthesized kit. The studio measures each voice's attack and decay
  across 16 frequency bands and follows the kick's pitch drop. Use **Kit tuning** and
  **Kit decay** in FX to adjust the sound. Switching kits bypasses the synthesized voices.
- On separated bass, the piano roll shows the pitch curve over each 808 note. Dragging and
  stretching the note moves and scales the curve. Set **Bend depth** to 100% to follow the
  measured pitch or 0% to hold the key flat. These curves live in the Beatmaker project.
- With **Separate the parts first**, the studio checks predicted notes against both stereo
  channels, distinguishes repeated attacks from held notes and auditions chords and lead
  together. Each note can carry overtone levels, pitch movement, dynamics and stereo width.
  The oscillator layer follows edits to pitch and length. Adjust **Harmonics** in the track
  effects to blend it with the selected instrument. Zero plays the preset alone.
  Switching presets bypasses the layer. MIDI exports omit the synthesis settings.
- Select **Keep recording** for a part whose sound matters more than editing every note.
  For example, keep **Chords + melody** and rebuild the rhythm section. To switch back,
  mute the corresponding recording and unmute its note tracks. Save the project ZIP to carry
  the audio to another browser. MIDI files contain notes only.
- **Follow the original mix** adds volume automation where a part drops out or changes level.
  The track fader trims the matched curve. Edit the Volume lane to change individual bars.
- Under **Timing and instrument search**, enter a steady BPM to override automatic tempo
  detection. Automatic timing can miss gradual tempo changes or choose a different subdivision.
  **Tidy repeats** is available when working from a full mix.
- Compare versions with **B**. Repeating a remake of the same loaded recording reuses its
  separated tracks. Changing the file clears them.

Open `/tests/rhythm.html` for overlapping drum hits, rolls, 808 slides and seeking.
Open `/tests/harmony.html` to check a known electric piano and flute performance.
Append `?model` to run the pitch model too. Open `/tests/remake-fidelity.html` for synthetic checks of timing,
pitch changes, automation, partial renders and mute isolation.

Regression check: with the dev server running, open `/tests/reference-audio.html`; it should show
`PASS` for reference isolation, A/B, saved settings, stem summing and WAV peak protection.
Local generated audio belongs in `outputs/` (ignored by Git and the dev-server watcher).

```bash
npm install
npm run dev        # http://localhost:5173
```

```bash
npm run build          # static site in dist/ (deploy anywhere: GitHub Pages, Netlify, Vercel…)
npm run build:single   # one self-contained HTML file in dist-single/index.html
npm run typecheck
```

There are no runtime dependencies. The only dev dependencies are Vite and TypeScript, plus
`vite-plugin-singlefile` for the single-file build. The sampled instruments need an internet
connection the first time a song uses them.

## How to…

**Make a beat from scratch.** Open the **Beat** tab, pick a style, then click **Generate beat**.
To start empty, click **Blank beat**. Click a track on the left to edit it below. Click the grid
to add notes or drum hits, and drag to paint. Drag a note to move it, drag its right edge to
resize it, and right-click to erase.

**Remake a song automatically.** Choose **File → Remake a song automatically…**, pick the song and
press **Remake it**. When it's done, press **B** to switch between the original and the remake, use
the search button on a track to try other instruments, and fix notes in the editor (edit one pass
of a linked loop and the others follow).

**Add lyrics.** Open **File → Lyrics…**, paste the words (or load an `.lrc`), press **Tap to time…**
and press Space as each line starts. They show in the preview and the exported video.

**Remake a song by ear.** Choose **File → Load reference audio…**, then **Detect tempo, key & align
grid** under *Backing audio*. Add tracks with **+ Drums** or **+ Instrument** and program along with the
waveform. Turn *Audio volume* down to 0 before exporting if you want only your remake in the file.

**Visualize any song.** Drag its `.mid` file and its audio file onto the window together. You can
fine-tune the sync with *Audio offset*.

**Style and export.** In the **Visual** tab, pick a preset and tweak any section. Then use the
**Export** tab or the **Export video** button in the top bar. Video is recorded in real time, so
keep the tab visible while it records.

## Credits

The sampled instruments are the [tonejs-instruments](https://github.com/nbrosowsky/tonejs-instruments)
sample set by Nicholaus Brosowsky (CC BY 3.0), loaded from the jsDelivr CDN, and the Fluid R3 GM
SoundFont by Frank Wen (CC BY 3.0) in the pre-rendered notes of
[gleitz/midi-js-soundfonts](https://github.com/gleitz/midi-js-soundfonts), loaded from jsDelivr (the
soundfont-for-samplers npm mirror) where it has them, otherwise from its GitHub Pages site. Those
renders stop around 8 kHz, so a quiet high-passed violin layer can add the air back.

The recorded drum machines come from the [fluid-music/open-drums](https://github.com/fluid-music/open-drums)
packages, also loaded from jsDelivr: the TR-808 set by Michael Fischer (free, no restrictions), the
TR-909 set by Jason Baker / Rob Roy Recordings (free to use and share, not to be sold) and the
TR-707 set by Francois Dion (public domain).

The 16-velocity grand is the [Salamander Grand Piano](https://archive.org/details/SalamanderGrandPianoV3)
by Alexander Holm (CC BY 3.0), in the MP3 set that [tambien/Piano](https://github.com/tambien/Piano)
hosts on GitHub Pages.

Note transcription uses [Basic Pitch](https://github.com/spotify/basic-pitch-ts) by Spotify
(Apache-2.0): its model and TensorFlow.js (Apache-2.0) load from jsDelivr, and its inference
windowing and note extraction are ported in `src/audio/transcribe.ts`.

Separation uses [HTDemucs](https://github.com/facebookresearch/demucs) by Meta (MIT), in timcsy's
ONNX export on Hugging Face, run by [ONNX Runtime Web](https://onnxruntime.ai) (MIT). Lyrics use
[Whisper](https://github.com/openai/whisper) by OpenAI (MIT), in the onnx-community ONNX export with
word times, run by [transformers.js](https://github.com/huggingface/transformers.js) (Apache-2.0).
MP3 encoding uses [lamejs](https://github.com/zhuker/lamejs) (LGPL-3.0, the @breezystack/lamejs
build), loaded from jsDelivr when you export an MP3. All of them run in your browser.

## Keyboard shortcuts

| Keys | Action |
| --- | --- |
| Space / Enter | Play–pause / stop |
| B | A/B: switch between the original and your remake (with a reference loaded) |
| L · M · F | Loop · metronome · maximize the preview |
| K | Computer-keyboard input (Z…M and Q…U play notes, `[` `]` change octave, Esc exits) |
| R | Arm recording (notes you play while the song runs are recorded, quantized to the grid) |
| Ctrl/⌘ Z, Ctrl/⌘ Shift Z | Undo, redo |
| Ctrl/⌘ C · V · D · A | Copy · paste at the playhead · duplicate · select all |
| ↑ ↓ (Shift = octave) · ← → | Transpose · nudge the selection |
| Delete | Delete the selection |
| Shift-drag on the grid · on the ruler | Box-select · set the loop range |
| Alt-drag · Alt-click on a drum step | Duplicate notes · add a ghost note |
| Ctrl/⌘ + wheel | Zoom the editor |

## Browser support

The app runs in current Chrome, Edge, Firefox and Safari. Video export uses `MediaRecorder` and
records the canvas and the master audio bus in real time. It writes MP4 where the browser can
record it (Chrome/Edge 126+, Safari) and WebM otherwise (Firefox). WebGL is optional: without it,
the preview falls back to 2D rendering with no post effects.

## Project layout

```
src/
  core/      song model, tempo map + swing timeline, music theory & chord detection, store/undo
  audio/     drum kits (synthesized, recorded, user packs), synthesized and sampled instruments, mixer graph, lookahead
             scheduler, offline render, tempo / key / tuning detection
  beats/     genre-aware beat generator, blank/demo templates, song form (arranger), melody backing,
             producer run (memo → versions), plain-language commands
  audio/memo.ts, automix.ts, critique.ts, rpp.ts
             voice-memo pitch/tempo, auto mix, critique, REAPER export
  midi/      Standard MIDI File parser/writer and GM mapping
  visual/    Canvas2D scene, WebGL post-processing, presets/settings, preview player, video export
  ui/        top bar, track list, piano roll / step grid, inspector, keyboard, file actions
```

The visualizer is **stateless with respect to time**. Every frame is computed from the song
position, including the hit effects and the camera. Preview, scrubbing and export therefore stay
frame-for-frame consistent with the audio.
