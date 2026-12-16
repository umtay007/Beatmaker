import { separateStems, separationModelCached } from '../audio/separate';
import type { AudioEngine } from '../audio/engine';
import type { Store } from '../core/store';
import type { Actions } from './actions';
import { autoRemake, mixStems, separatedParts, type RemakeOptions, type Separator } from './studioremake';
import { encodeWav } from '../audio/render';
import { downloadBlob, h, icon, modal, toast } from './dom';

/** HTDemucs in the browser (its model downloads once, on first use). */
const separator: Separator = (buf, onProgress, signal) => separateStems(buf, { onProgress, signal });
const separatorCached = separationModelCached;

/** "Remake a song automatically": choose the original, a few options, and watch it go. */
export function showStudioRemake(store: Store, engine: AudioEngine, actions: Actions, onCompare: () => void): void {
  const opts: RemakeOptions = { separate: true, thorough: false, keepVocals: false, tidy: true, lyrics: false, sampleDrums: false, followLevels: true };
  const fileLine = h('p', { class: 'remake-file' });
  const pick = h('input', { type: 'file', accept: 'audio/*,.mp3,.wav,.m4a,.flac,.ogg,.aac', hidden: true }) as HTMLInputElement;
  const showFile = () => {
    fileLine.replaceChildren(
      engine.backingBuffer ? h('span', null, 'Original: ', h('strong', null, engine.backingName || 'the loaded reference')) : h('span', null, 'Choose the song to remake.'),
      h('button', { class: 'btn btn-ghost', hidden: start.hidden, onclick: () => pick.click() }, icon('upload', 14), engine.backingBuffer ? 'Change…' : 'Choose a song…'),
    );
    start.disabled = !engine.backingBuffer;
    instrumental.disabled = !engine.backingBuffer;
  };
  pick.addEventListener('change', async () => {
    const f = pick.files?.[0];
    if (!f) return;
    start.disabled = instrumental.disabled = true;
    fileLine.textContent = `Loading ${f.name}…`;
    try {
      await engine.loadBacking(f);
    } catch (e) {
      toast(`Couldn't read that file: ${(e as Error).message}`, 'error', 4500);
    }
    showFile();
  });
  const check = (label: string, note: string, get: () => boolean, set: (v: boolean) => void, disabled = false) => {
    const box = h('input', { type: 'checkbox', checked: get(), disabled }) as HTMLInputElement;
    box.addEventListener('change', () => set(box.checked));
    return h('label', { class: 'remake-opt' + (disabled ? ' off' : '') }, box, h('span', null, h('strong', null, label), h('small', null, note)));
  };
  const sepOpt = check('Separate the parts first', 'More accurate notes and sound matching. Demucs runs locally and downloads about 180 MB on first use.', () => opts.separate, v => {
    opts.separate = v;
    refresh();
  });
  void separatorCached().then((c) => {
    if (c) sepOpt.querySelector('small')!.textContent = 'Demucs is downloaded. Separation runs in this browser and can take a few minutes.';
  });
  const status = h('p', { class: 'remake-status' }, '');
  const bar = h('div', { style: { width: '0%' } });
  const progress = h('div', { class: 'progress', hidden: true }, bar);
  const summary = h('ul', { class: 'remake-summary', hidden: true });
  const start = h('button', { class: 'btn btn-primary btn-block' }, icon('sparkle', 15), 'Remake it') as HTMLButtonElement;
  const instrumental = h('button', { class: 'btn btn-block' }, 'Download instrumental (remove vocals)') as HTMLButtonElement;
  const compare = h('button', { class: 'btn btn-block', hidden: true, onclick: () => (m.close(), onCompare()) }, 'Compare with the original (A/B)');
  const parts = ['drums', 'bass', 'other'] as const;
  const names = ['Drums', 'Bass', 'Chords + melody'];
  const selectors = parts.map((_, i) => h('select', { class: 'select', 'aria-label': names[i] + ' source', onchange: () => refresh() },
    h('option', { value: 'notes' }, 'Rebuild notes'), h('option', { value: 'source' }, 'Keep recording')));
  const bpm = h('input', { type: 'number', min: 40, max: 240, step: 0.1, placeholder: 'Auto', 'aria-label': 'Set tempo in BPM' });
  const samples = check('Sample the drum hits', 'Save isolated hits to a playable kit in this browser. Missing sounds use built-in drums.', () => !!opts.sampleDrums, v => opts.sampleDrums = v);
  const levels = check('Follow the original mix', 'Write volume changes and dropouts into editable automation lanes.', () => !!opts.followLevels, v => opts.followLevels = v);
  const separated = h('div', null,
    h('div', { class: 'remake-sources' }, selectors.map((select, i) => h('label', null, names[i], select))),
    h('p', { class: 'section-note' }, 'Rebuild notes synthesizes drum hits, 808 slides and melodic harmonics. Keep recording plays separated audio and mutes its notes.'),
    samples, levels,
    check('Keep the original vocals', 'Add the isolated voice as its own audio track.', () => opts.keepVocals, v => opts.keepVocals = v),
    check('Write out the lyrics', 'Time the words to the video with Whisper (about 100 MB). Check the result for missed words.', () => !!opts.lyrics, v => opts.lyrics = v));
  const more = check('Try every instrument', 'Compare a wider range of sounds. This takes longer.', () => opts.thorough, v => opts.thorough = v);
  const tidy = check('Tidy repeats', 'Link closely matching patterns in a full mix.', () => opts.tidy, v => opts.tidy = v);
  function refresh() {
    tidy.hidden = opts.separate;
    separated.hidden = !opts.separate;
    samples.hidden = selectors[0].value === 'source';
    levels.hidden = more.hidden = opts.separate && selectors.every(s => s.value === 'source');
  }
  refresh();
  const options = h('div', null, sepOpt, separated,
    h('details', null, h('summary', null, 'Timing and instrument search'),
      h('label', { class: 'remake-bpm' }, 'Tempo (BPM)', bpm),
      tidy,
      more));
  const body = h('div', { class: 'remake' },
    h('p', null, 'Rebuild an editable beat or keep selected recordings. Processing stays in this browser. Starting a remake replaces the current song.'),
    fileLine, pick, options, progress, status, start, compare, instrumental,
    h('p', { class: 'section-note' }, 'Instrumental download removes vocals without rebuilding the beat. Separation can leave traces of the voice.'),
    summary);
  let ctrl: AbortController | null = null;
  const m = modal('Remake a song: studio engine', body, { wide: true, onClose: () => ctrl?.abort() });
  showFile();
  instrumental.addEventListener('click', async () => {
    const buf = engine.backingBuffer;
    if (!buf || ctrl) return;
    fileLine.querySelector('button')!.disabled = true;
    const name = engine.backingName.replace(/\.[a-z0-9]+$/i, '') || 'Song';
    ctrl = new AbortController();
    start.disabled = true;
    instrumental.disabled = true;
    body.querySelectorAll<HTMLInputElement | HTMLSelectElement>('input,select').forEach((i) => (i.disabled = true));
    progress.hidden = false;
    try {
      const stems = separatedParts(engine) ?? await separator(buf, (f, msg) => {
        status.textContent = msg;
        bar.style.width = `${Math.round(f * 100)}%`;
      }, ctrl.signal);
      if (engine.backingBuffer !== buf) throw new Error('The original changed during separation');
      engine.stems = stems;
      const saved = await downloadBlob(encodeWav(mixStems([stems.drums, stems.bass, stems.other]), true), `${name}-instrumental.wav`);
      status.textContent = saved ? 'Instrumental downloaded. No vocal stem or lyrics included.' : 'Download cancelled.';
    } catch (e) {
      status.textContent = (e as Error).name === 'AbortError' ? 'Stopped.' : `Could not create instrumental: ${(e as Error).message}`;
    } finally {
      ctrl = null;
      progress.hidden = true;
      body.querySelectorAll<HTMLInputElement | HTMLSelectElement>('input,select').forEach((i) => (i.disabled = false));
      showFile();
    }
  });
  start.addEventListener('click', async () => {
    if (ctrl) {
      ctrl.abort();
      return;
    }
    if (!bpm.reportValidity()) return;
    const run: RemakeOptions = {
      ...opts,
      bpm: bpm.valueAsNumber || undefined,
      sourceParts: opts.separate ? parts.filter((_, i) => selectors[i].value === 'source') : [],
      keepVocals: opts.separate && opts.keepVocals,
      lyrics: opts.separate && opts.lyrics,
    };
    ctrl = new AbortController();
    options.hidden = true;
    fileLine.querySelector('button')!.disabled = true;
    instrumental.disabled = true;
    start.replaceChildren(icon('close', 15), 'Stop');
    progress.hidden = false;
    summary.hidden = true;
    body.querySelectorAll<HTMLInputElement | HTMLSelectElement>('input,select').forEach((i) => (i.disabled = true));
    const t0 = performance.now();
    try {
      await engine.unlock();
      const lines = await autoRemake({ store, engine, actions, separator }, run, (label, f) => {
        status.textContent = label;
        bar.style.width = `${Math.round(f * 100)}%`;
      }, ctrl.signal);
      status.textContent = `Done in ${Math.round((performance.now() - t0) / 1000)} s. Press B while it plays to flip between the original and the remake.`;
      summary.replaceChildren(...lines.map((l) => h('li', null, l)));
      summary.hidden = false;
      compare.hidden = false;
      start.hidden = true;
      fileLine.querySelector('button')!.hidden = true;
    } catch (e) {
      status.textContent = (e as Error).name === 'AbortError' ? 'Stopped. What was done so far is kept (Ctrl+Z steps back).' : `Couldn't finish: ${(e as Error).message}`;
      options.hidden = false;
      fileLine.querySelector('button')!.disabled = false;
      start.replaceChildren(icon('sparkle', 15), 'Try again');
    } finally {
      ctrl = null;
      progress.hidden = true;
      body.querySelectorAll<HTMLInputElement | HTMLSelectElement>('input,select').forEach((i) => (i.disabled = false));
      instrumental.disabled = !engine.backingBuffer;
    }
  });
}
