import type { AudioEngine } from '../audio/engine';
import type { Store } from '../core/store';
import { pcName, SCALES } from '../core/theory';
import { formatTime } from '../core/timing';
import { BAR, PPQ, songLengthTicks } from '../core/types';
import { h } from './dom';
import type { Editor } from './editor';

/** A bar-aligned overview. Only the playhead moves between edits. */
export class SongOverview {
  private title = h('strong');
  private info = h('span');
  private canvas = h('canvas', { 'aria-hidden': 'true' });
  private hint = h('span', { hidden: true, 'aria-hidden': 'true' });
  private head = h('i', null, this.hint);
  private rail = h('div', {
    class: 'song-rail', role: 'slider', tabindex: 0, 'aria-label': 'Song position',
    'aria-valuemin': 0, title: 'Seek in song · Arrow keys move by beat · Shift moves by bar',
  }, this.canvas, this.head);
  readonly el = h('div', { class: 'song-overview' }, h('div', { class: 'song-meta' }, this.title, this.info), this.rail);
  private dirty = true;
  private pending: number | null = null;
  private lastTick = -1;

  constructor(private store: Store, private engine: AudioEngine, private editor: Editor) {
    new ResizeObserver(() => this.dirty = true).observe(this.rail);
    store.on('song', () => {
      this.dirty = true;
      this.pending = null;
    });
    const drag = (e: PointerEvent) => {
      const rect = this.rail.getBoundingClientRect();
      const total = songLengthTicks(store.song);
      this.pending = Math.max(0, Math.min(total - 1, Math.round(total * (e.clientX - rect.left) / rect.width)));
    };
    this.rail.onpointerdown = (e) => {
      if (!e.isPrimary || e.button !== 0) return;
      this.rail.setPointerCapture(e.pointerId);
      drag(e);
    };
    this.rail.onpointermove = (e) => {
      if (this.rail.hasPointerCapture(e.pointerId)) drag(e);
    };
    // Commit once on release so dragging does not repeatedly restart the audio engine.
    this.rail.onpointerup = (e) => {
      if (this.rail.hasPointerCapture(e.pointerId) && this.pending !== null) this.jump(this.pending);
    };
    this.rail.onlostpointercapture = () => {
      this.pending = null;
      this.hint.hidden = true;
    };
    this.rail.onkeydown = (e) => {
      const step = e.shiftKey ? BAR : PPQ;
      const tick = engine.positionTicks();
      const targets: Record<string, number> = {
        Home: 0, End: songLengthTicks(store.song) - 1,
        ArrowLeft: tick - step, ArrowRight: tick + step, ArrowDown: tick - step, ArrowUp: tick + step,
      };
      if (!Object.hasOwn(targets, e.key)) return;
      e.preventDefault();
      e.stopPropagation();
      this.jump(targets[e.key]);
    };
  }

  private jump(target: number): void {
    this.pending = null;
    const tick = Math.max(0, Math.min(songLengthTicks(this.store.song) - 1, target));
    this.engine.seek(this.engine.timeline.rawTickToSec(tick));
    this.editor.revealTick(tick);
  }

  frame(): void {
    if (this.dirty) {
      this.draw();
      this.dirty = false;
      this.lastTick = -1;
    }
    const total = songLengthTicks(this.store.song);
    const tick = Math.max(0, Math.min(total - 1, Math.floor(this.pending ?? this.engine.positionTicks())));
    if (this.pending !== null) {
      this.hint.hidden = false;
      this.hint.style.right = tick > total / 2 ? '0' : 'auto';
      this.hint.textContent = 'Bar ' + (1 + Math.floor(tick / BAR)) + ' · ' + formatTime(this.engine.timeline.rawTickToSec(tick));
    }
    if (tick === this.lastTick) return;
    this.head.style.left = (100 * tick / total) + '%';
    if (this.lastTick < 0 || Math.floor(tick / PPQ) !== Math.floor(this.lastTick / PPQ) || !this.engine.playing) {
      this.rail.setAttribute('aria-valuenow', String(tick));
      this.rail.setAttribute('aria-valuetext', 'Bar ' + (1 + Math.floor(tick / BAR)) + ', ' + formatTime(this.engine.timeline.rawTickToSec(tick)));
    }
    this.lastTick = tick;
  }

  private draw(): void {
    const song = this.store.song;
    this.title.textContent = this.title.title = song.name;
    this.info.textContent = pcName(song.key) + ' ' + (SCALES[song.scale]?.label ?? song.scale) + ' · ' + song.bars + (song.bars === 1 ? ' bar' : ' bars');
    const total = songLengthTicks(song);
    this.rail.setAttribute('aria-valuemax', String(total - 1));
    const w = this.rail.clientWidth;
    const h = this.rail.clientHeight;
    const ratio = Math.min(2, window.devicePixelRatio);
    this.canvas.width = w * ratio;
    this.canvas.height = h * ratio;
    const ctx = this.canvas.getContext('2d')!;
    ctx.scale(ratio, ratio);
    const x = (tick: number) => tick * w / total;
    if (song.loop.enabled) {
      ctx.fillStyle = '#3de0ff22';
      ctx.fillRect(x(song.loop.start), 0, x(song.loop.end - song.loop.start), h);
    }
    ctx.fillStyle = '#ffffff30';
    const stride = Math.max(1, Math.ceil(15 * song.bars / w));
    for (let bar = 0; bar < song.bars; bar += stride) ctx.fillRect(Math.floor(x(bar * BAR)), 0, 1, h);
    const tracks = song.tracks.filter(t => t.notes.length);
    const solo = song.tracks.some(t => t.solo);
    const lane = (h - 6) / Math.max(1, tracks.length);
    tracks.forEach((t, i) => {
      ctx.fillStyle = t.color;
      const level = t.mute || (solo && !t.solo) ? 0.18 : 1;
      for (const n of t.notes) {
        ctx.globalAlpha = level * (0.4 + 0.6 * n.vel);
        ctx.fillRect(x(n.start), 3 + i * lane, Math.max(1, x(n.dur) - 1), Math.max(1, lane - 2));
      }
    });
  }
}
