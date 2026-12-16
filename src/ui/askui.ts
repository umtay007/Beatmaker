/** "Ask the producer…": edit the song in plain words, with each change explained (see beats/commands.ts). */
import { autoMix } from '../audio/automix';
import { applyCommand, mixOffsets } from '../beats/commands';
import type { Store } from '../core/store';
import { h, icon, modal } from './dom';

const EXAMPLES = ['melody louder in the hook', 'new 808', 'add a harmony in the hook', 'more hi-hat rolls in the verses', 'mute the chords in the intro', 'transpose up 2', '150 bpm', 'more reverb on the chords', 'mix it'];
const HISTORY = 'beatmaker.ask.history';

export function showAsk(store: Store): void {
  const log = h('div', { class: 'ask-log' });
  const input = h('input', { class: 'input', type: 'text', placeholder: 'e.g. 808 louder, more hi-hat rolls in the hook', 'aria-label': 'Request' }) as HTMLInputElement;
  const say = (cls: string, text: string) => {
    log.append(h('p', { class: cls }, text));
    log.scrollTop = log.scrollHeight;
  };
  const run = async (text: string) => {
    text = text.trim();
    if (!text) return;
    input.value = '';
    say('ask-you', text);
    const res = applyCommand(store.song, text);
    if (res.done.length) store.loadSong(res.song);
    for (const d of res.done) say('ask-me', d);
    if (res.async === 'mix') {
      const { song, report } = await autoMix(store.song);
      store.update((s) => {
        for (const t of s.tracks) {
          const m = song.tracks.find((x) => x.id === t.id);
          if (m) Object.assign(t, { volume: m.volume, duck: m.duck });
        }
        s.master = song.master;
      });
      say('ask-me', `Mixed: ${report.join(', ') || 'already balanced'}.`);
    }
    if (res.notUnderstood.length) say('ask-me ask-miss', `I didn't catch “${res.notUnderstood.join('”, “')}”. Try one of the examples below.`);
    try {
      const hist = JSON.parse(localStorage.getItem(HISTORY) ?? '[]') as string[];
      localStorage.setItem(HISTORY, JSON.stringify([text, ...hist.filter((x) => x !== text)].slice(0, 30)));
    } catch {
      /* no history */
    }
  };
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') void run(input.value);
    e.stopPropagation();
  });
  const learned = Object.entries(mixOffsets()).filter(([, v]) => v);
  const body = h('div', { class: 'ask-dialog' },
    h('p', { class: 'section-note' }, 'Say what to change. Every change is one undo step (Ctrl+Z). Level corrections are remembered and steer future auto mixes.'),
    learned.length ? h('p', { class: 'section-note' }, 'Learned so far: ' + learned.map(([r, v]) => `${r} ${v! > 0 ? '+' : ''}${v} dB`).join(', ')) : null,
    log,
    h('div', { class: 'ask-row' }, input, h('button', { class: 'btn btn-primary', onclick: () => void run(input.value) }, icon('sparkle', 14), 'Do it')),
    h('div', { class: 'ask-examples' }, EXAMPLES.map((x) => h('button', { class: 'chip', onclick: () => void run(x) }, x))),
  );
  modal('Ask the producer', body, { wide: true });
  input.focus();
}
