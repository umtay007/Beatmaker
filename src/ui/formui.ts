/** Arrange → Build full song…: turn the current beat into a full-length song (see beats/form.ts). */
import { buildForm, planForm, type FormSection, type SwitchKind } from '../beats/form';
import type { Store } from '../core/store';
import { Timeline } from '../core/timing';
import { BAR } from '../core/types';
import { h, icon, modal, toast } from './dom';

const LENGTHS: [string, number][] = [['2:00', 120], ['2:30', 150], ['3:00', 180], ['3:30', 210]];
const KINDS: [string, SwitchKind | ''][] = [['No switch', ''], ['New drums + 808', 'drums'], ['Feel change (half-time or tempo)', 'feel'], ['Whole new beat', 'beat']];

export function showBuildSong(store: Store): void {
  const core = store.song;
  if (!core.tracks.some((t) => t.notes.length)) {
    toast('Make or generate a beat first: it becomes the core of the song', 'error', 3500);
    return;
  }
  if (core.bars > 32) toast(`This beat is ${core.bars} bars long: the first bars of each section repeat it from the start`, 'info', 4000);
  let seed = Math.floor(Math.random() * 1e9);
  const select = (opts: [string, string | number][], value: string | number) =>
    h('select', { class: 'select', onchange: () => refresh() }, opts.map(([label, v]) => h('option', { value: String(v), selected: v === value }, label)));
  const length = select(LENGTHS, 180);
  const sw1 = select(KINDS, 'drums');
  const sw2 = select(KINDS, 'beat');
  const list = h('ol', { class: 'form-plan' });
  let plan: FormSection[] = [];
  const refresh = () => {
    const switches = [sw1.value, sw2.value].filter(Boolean) as SwitchKind[];
    plan = planForm(core, { seconds: Number(length.value), switches });
    const tl = new Timeline(core);
    let at = 0;
    list.replaceChildren(...plan.map((s) => {
      const t = tl.tickToSec(at * BAR);
      at += s.bars;
      const kind = KINDS.find(([, k]) => k === s.switch)?.[0];
      return h('li', null, h('b', null, s.name), ` · ${s.bars} bars · ${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`, kind ? h('em', null, ` · switch: ${kind}`) : null);
    }));
  };
  const build = () => {
    const song = buildForm(core, plan, seed);
    store.loadSong(song);
    m.close();
    toast(`Built a ${song.bars}-bar song: Ctrl+Z goes back to the beat`, 'ok', 3500);
  };
  const body = h('div', { class: 'form-dialog' },
    h('p', null, `Your ${core.bars}-bar beat becomes the core of a full song: an intro, hooks, verses, a bridge and an outro, with beat switches, fills, risers and drops. Every note stays editable.`),
    h('label', { class: 'field' }, 'Length ', length),
    h('label', { class: 'field' }, 'Switch 1 ', sw1),
    h('label', { class: 'field' }, 'Switch 2 ', sw2),
    list,
    h('div', { class: 'btn-row' },
      h('button', { class: 'btn', onclick: () => ((seed = Math.floor(Math.random() * 1e9)), toast('New take: switches, fills and drops will differ')) }, 'Reroll'),
      h('button', { class: 'btn btn-primary', onclick: build }, icon('sparkle', 15), 'Build song')),
  );
  const m = modal('Build full song', body);
  refresh();
}
