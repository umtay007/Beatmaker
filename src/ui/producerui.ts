/**
 * File → Voice memo → song…: pick a memo, check what was heard (melody or vocal, tempo, key),
 * then get several full songs in different styles to audition, keep one, and edit everything.
 */
import type { AudioEngine } from '../audio/engine';
import { autoMix } from '../audio/automix';
import { analyzeMemo, memoNotes, type MemoAnalysis } from '../audio/memo';
import { describePlan, explainVersion, loadPreferences, makeVersion, planVersions, rememberKept, type MemoInput, type VersionPlan } from '../beats/producer';
import { listKits } from '../core/library';
import type { Store } from '../core/store';
import { NOTE_NAMES } from '../core/theory';
import { Timeline } from '../core/timing';
import { BAR, cloneSong, type Song } from '../core/types';
import { h, icon, modal, pickFile, toast } from './dom';
import { showVst } from './vst';
import { vocalTrack } from './vocaltrack';

export function showProducer(store: Store, engine: AudioEngine, palette: string[]): void {
  const original = cloneSong(store.song);
  let kept = false;
  let buf: AudioBuffer | null = null;
  let memo: MemoAnalysis | null = null;
  let fileName = 'Memo';
  let versions: { plan: VersionPlan; song: Song; mixed?: boolean; why: string[]; mix?: string[] }[] = [];
  let listening = -1;

  const status = h('p', { class: 'section-note' }, 'Hum or sing a melody, or rap or sing the vocal you want a beat under. Any audio file works.');
  const choose = h('button', { class: 'btn btn-primary', onclick: () => void load() }, icon('upload', 14), 'Choose a voice memo…');
  const kind = h('select', { class: 'select' }, h('option', { value: 'melody' }, 'Melody: turn it into notes'), h('option', { value: 'vocal' }, 'Vocal: keep my voice'));
  const bpm = h('input', { class: 'input', type: 'number', min: 60, max: 200, step: 1, value: 120 }) as HTMLInputElement;
  const key = h('select', { class: 'select' }, NOTE_NAMES.map((n, i) => h('option', { value: String(i) }, n)));
  const scale = h('select', { class: 'select' }, h('option', { value: 'minor' }, 'minor'), h('option', { value: 'major' }, 'major'));
  const length = h('select', { class: 'select' }, [['2:00', 120], ['2:30', 150], ['3:00', 180], ['3:30', 210]].map(([l, v]) => h('option', { value: String(v), selected: v === 180 }, String(l))));
  const switches = h('select', { class: 'select' }, [0, 1, 2, 3].map((n) => h('option', { value: String(n), selected: n === 2 }, n === 1 ? '1 beat switch' : `${n} beat switches`)));
  const count = h('select', { class: 'select' }, [1, 2, 3, 4, 5].map((n) => h('option', { value: String(n), selected: n === 5 }, `${n} version${n > 1 ? 's' : ''}`)));
  const useKits = h('input', { type: 'checkbox', checked: true }) as HTMLInputElement;
  const doubles = h('input', { type: 'checkbox', checked: true }) as HTMLInputElement;
  const doublesRow = h('label', null, doubles, ' Vocal doubles left and right (vocal memos)');
  const settings = h('div', { class: 'producer-settings', hidden: true },
    h('label', { class: 'field' }, 'Heard as', kind),
    h('label', { class: 'field' }, 'Tempo (BPM)', bpm),
    h('label', { class: 'field' }, 'Key', h('span', { class: 'field-control' }, key, scale)),
    h('label', { class: 'field' }, 'Length', length),
    h('label', { class: 'field' }, 'Switches', switches),
    h('label', { class: 'field' }, 'Versions', count),
    h('label', null, useKits, ' Use my saved drum packs'),
    doublesRow,
    h('div', { class: 'btn-row' }, h('button', { class: 'btn btn-primary', onclick: () => void make() }, icon('sparkle', 15), 'Make the songs')));
  const list = h('div', { class: 'producer-versions' });

  async function load() {
    const file = await pickFile('audio/*,video/*,.m4a,.mp3,.wav,.ogg,.webm');
    if (!file) return;
    try {
      status.textContent = 'Listening to the memo…';
      const ctx = await engine.unlock();
      buf = await ctx.decodeAudioData(await file.arrayBuffer());
      fileName = file.name.replace(/\.[^.]+$/, '').slice(0, 40) || 'Memo';
      await new Promise((r) => setTimeout(r, 30));
      memo = analyzeMemo(buf);
      kind.value = memo.kind;
      bpm.value = String(memo.bpm);
      key.value = String(memo.key);
      scale.value = memo.scale;
      status.textContent = `${buf.duration.toFixed(1)} s · ${memo.kind === 'melody' ? `a melody of ${memo.notes.length} notes` : 'a vocal (few steady notes)'} · about ${memo.bpm} BPM · ${NOTE_NAMES[memo.key]} ${memo.scale}. Change anything that is wrong, then make the songs.`;
      settings.hidden = false;
      choose.replaceChildren(icon('upload', 14), 'Choose another memo…');
      choose.className = 'btn';
    } catch (e) {
      status.textContent = `Couldn't read that file: ${(e as Error).message}`;
    }
  }

  async function make() {
    if (!buf || !memo) return;
    const tempo = Math.max(60, Math.min(200, Number(bpm.value) || memo.bpm));
    const input: MemoInput = { kind: kind.value as MemoInput['kind'], notes: [], bpm: tempo, key: Number(key.value), scale: scale.value, name: fileName };
    if (input.kind === 'melody') {
      input.notes = memoNotes(memo.notes, tempo, memo.firstBeat);
      if (input.notes.length < 3) {
        status.textContent = 'Too few notes were heard for a melody. Try “Vocal: keep my voice”, or a clearer hum.';
        return;
      }
    } else {
      status.textContent = 'Storing the vocal…';
      const stub = { bpm: tempo, tempoChanges: [], swing: 0, audioOffset: 0, tuning: 0 } as unknown as Song;
      const t = await vocalTrack(buf, stub, '#ffffff', { name: `${fileName} vocal`, withOriginal: false });
      // Start the vocal at its first beat, so that beat lands on the bar line.
      const lead = Math.max(0, Math.min(memo.firstBeat, memo.active[0]));
      t.sampler!.start = lead / buf.duration;
      t.notes[0].dur = Math.max(1, Math.round(new Timeline(stub).secToTick(buf.duration - lead)));
      input.vocal = t;
    }
    const kits = useKits.checked ? (await listKits().catch(() => [])).map((k) => k.id) : [];
    const plans = planVersions(input, Number(count.value), Number(switches.value), Math.floor(Math.random() * 1e9), loadPreferences(), kits);

    versions = plans.map((plan) => {
      const song = makeVersion(input, plan, { seconds: Number(length.value), palette, doubles: doubles.checked });
      return { plan, song, why: explainVersion(input, plan, song) };
    });
    listening = -1;
    status.textContent = `${versions.length} songs ready. Listen to each, then keep the one you like: every note, sound and section stays editable.`;
    draw();
  }

  function draw() {
    list.replaceChildren(...versions.map((v, i) => {
      const tl = new Timeline(v.song);
      const sec = tl.tickToSec(v.song.bars * BAR);
      return h('div', { class: 'producer-version' + (i === listening ? ' active' : '') },
        h('span', null, h('b', null, `${i + 1}. `), describePlan(v.plan), h('small', null, ` · ${Math.floor(sec / 60)}:${String(Math.round(sec % 60)).padStart(2, '0')}`)),
        h('button', { class: 'btn', onclick: () => void listen(i) }, i === listening ? 'Playing' : 'Listen'),
        h('button', { class: 'btn btn-primary', onclick: () => void keep(i) }, 'Keep'),
        h('details', { class: 'producer-why' }, h('summary', null, 'Why it sounds like this'),
          h('ul', null, [...v.why, ...(v.mix?.length ? [`Mix: ${v.mix.join(', ')}.`] : [])].map((w) => h('li', null, w)))));
    }));
  }

  /** Mix a version the first time it is heard or kept. */
  async function mixed(i: number): Promise<Song> {
    const v = versions[i];
    if (!v.mixed) {
      status.textContent = `Mixing version ${i + 1}…`;
      try {
        const res = await autoMix(v.song, (f) => (status.textContent = `Mixing version ${i + 1}… ${Math.round(f * 100)}%`));
        v.song = res.song;
        v.mix = res.report;
      } catch (e) {
        console.warn('Auto mix skipped', e);
      }
      v.mixed = true;
      status.textContent = 'Mixed: every part sits against the drums. Faders stay yours to change.';
    }
    return v.song;
  }

  async function listen(i: number) {
    await mixed(i);
    listening = i;
    engine.stop();
    store.loadSong(cloneSong(versions[i].song), false);
    await engine.ensureKits();
    const hook = versions[i].song.sections?.find((s) => s.name.startsWith('Hook'));
    await engine.play(new Timeline(versions[i].song).tickToSec(hook?.tick ?? 0));
    draw();
  }

  async function keep(i: number) {
    const v = versions[i];
    await mixed(i);
    engine.stop();
    store.loadSong(original, false);
    store.loadSong(cloneSong(v.song));
    void engine.ensureKits();
    rememberKept(v.plan);
    kept = true;
    m.close();
    const melody = store.song.tracks.find((t) => t.name === 'Melody');
    toast(`Kept “${v.song.name}”. Ctrl+Z returns to your previous project.`, 'ok', 5000);
    if (melody && location.protocol !== 'file:') {
      const ask = h('div', { class: 'producer-after' },
        h('p', null, 'Render the melody with one of your plugins (Serum, for example)? The notes stay editable on the muted source track.'),
        h('div', { class: 'btn-row' },
          h('button', { class: 'btn', onclick: () => after.close() }, 'Not now'),
          h('button', { class: 'btn btn-primary', onclick: () => { after.close(); store.setUI({ selectedTrackId: melody.id }); showVst(store, engine, 'Serum'); } }, 'Choose a VST3…')));
      const after = modal('Use your plugins', ask);
    }
  }

  const body = h('div', { class: 'producer-dialog' }, status, h('div', { class: 'btn-row' }, choose), settings, list);
  const m = modal('Voice memo → song', body, {
    wide: true,
    onClose: () => {
      if (kept) return;
      engine.stop();
      if (listening >= 0) store.loadSong(original, false);
    },
  });
}
