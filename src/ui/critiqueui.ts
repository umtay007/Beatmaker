/** "Critique my song…": findings from a render, each with a one-click fix. */
import { autoMix } from '../audio/automix';
import { critique, type Finding } from '../audio/critique';
import { applyCommand } from '../beats/commands';
import type { Store } from '../core/store';
import { h, modal, toast } from './dom';

export function showCritique(store: Store): void {
  const list = h('div', { class: 'critique-list' }, h('p', { class: 'section-note' }, 'Listening to the whole song…'));
  const run = async () => {
    list.replaceChildren(h('p', { class: 'section-note' }, 'Listening to the whole song…'));
    let found: Finding[];
    try {
      found = await critique(store.song, (f) => (list.firstElementChild!.textContent = `Listening to the whole song… ${Math.round(f * 100)}%`));
    } catch (e) {
      list.replaceChildren(h('p', null, `Couldn't render the song: ${(e as Error).message}`));
      return;
    }
    list.replaceChildren(...found.map((f) => h('div', { class: `critique-item ${f.level}` },
      h('span', null, f.level === 'good' ? '✓ ' : f.level === 'warn' ? '! ' : 'i ', f.text),
      f.fix ? h('button', { class: 'btn', title: `Runs “${f.fix}”`, onclick: () => void fix(f.fix!) }, 'Try a fix') : null)));
  };
  const fix = async (cmd: string) => {
    const res = applyCommand(store.song, cmd);
    if (res.done.length) store.loadSong(res.song);
    if (res.async === 'mix') {
      const { song } = await autoMix(store.song);
      store.update((s) => {
        for (const t of s.tracks) {
          const m = song.tracks.find((x) => x.id === t.id);
          if (m) Object.assign(t, { volume: m.volume, duck: m.duck });
        }
        s.master = song.master;
      });
    }
    toast(`${[...res.done].join(' ') || 'Done.'} Checking again…`, 'ok', 3500);
    await run();
  };
  /**
   * Try each suggested fix in turn: keep it only if that warning goes away and no new warning appears;
   * otherwise put the song back. One undo step per kept fix.
   */
  const improve = async () => {
    const log: string[] = [];
    list.replaceChildren(h('p', { class: 'section-note' }, 'Trying fixes…'));
    let current = await critique(store.song);
    for (const f of current.filter((x) => x.level === 'warn' && x.fix)) {
      const before = store.song;
      const res = applyCommand(before, f.fix!);
      let next = res.song;
      if (res.async === 'mix') next = (await autoMix(next)).song;
      list.firstElementChild!.textContent = `Trying “${f.fix}”…`;
      const after = await critique(next);
      const warns = (fs: typeof current) => fs.filter((x) => x.level === 'warn').map((x) => x.text.replace(/[\d.]+/g, '#'));
      const gone = !warns(after).includes(f.text.replace(/[\d.]+/g, '#'));
      const added = warns(after).filter((w) => !warns(current).includes(w));
      if (gone && !added.length) {
        store.loadSong(next);
        current = after;
        log.push(`Kept “${f.fix}”. It fixed: ${f.text}`);
      } else {
        log.push(`Tried “${f.fix}” and put it back: ${gone ? 'it caused a new problem' : 'it did not help'}.`);
      }
    }
    await run();
    if (log.length) list.prepend(h('div', { class: 'critique-item info' }, h('span', null, log.join(' '))));
    else toast('Nothing to fix automatically', 'info');
  };
  modal('Critique', h('div', { class: 'critique-dialog' }, list, h('div', { class: 'btn-row' },
    h('button', { class: 'btn', onclick: () => void run() }, 'Check again'),
    h('button', { class: 'btn btn-primary', onclick: () => void improve() }, 'Fix what you can'))), { wide: true });
  void run();
}
