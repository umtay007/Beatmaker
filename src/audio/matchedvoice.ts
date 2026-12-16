import type { NoteTone, Track } from '../core/types';
import type { InstrumentDef } from './instruments';
import { VoiceKit, type Voice, type VoiceArgs } from './voice';

/** Rebuild the partials from oscillators. Note lengths scale both curves, and the
 * entire spectrum follows transposition. New notes use the track's mean spectrum. */
export function matchedVoice(ctx: BaseAudioContext, out: AudioNode, inst: InstrumentDef, a: VoiceArgs,
  match: NonNullable<Track['toneMatch']>, tone?: NoteTone, elapsed = 0): Voice {
  const { mix } = match;
  const voices: Voice[] = [];
  if (mix < 1) {
    const dry = ctx.createGain();
    dry.gain.value = Math.sqrt(1 - mix);
    dry.connect(out);
    voices.push(inst.build(ctx, dry, a));
  }
  if (mix > 0) {
    const v = new VoiceKit(ctx, out, tone?.sub ? {...a, glideFrom: undefined} : a, tone?.sub ? 0.006 : 0.045);
    const level = a.vel * match.gain * Math.sqrt(mix);
    const amp = v.gain(0);
    amp.connect(v.rel);
    const harmonics = tone?.harmonics ?? match.harmonics;
    const oscillators: OscillatorNode[] = [];
    const bank = (detune: number, gain: number, dest: AudioNode, channel = 0) => {
      const real = new Float32Array(harmonics.length + 1);
      const imag = new Float32Array(real.length);
      // Independent starting phases and a few cents of spread model an ensemble.
      for (let k = 1; k < real.length; k++) {
        const phase = k * k * (1.77 + detune) + a.pitch * k * 0.37;
        real[k] = Math.cos(phase) * harmonics[k - 1] * gain;
        imag[k] = Math.sin(phase) * harmonics[k - 1] * gain;
      }
      const wave = ctx.createPeriodicWave(real, imag, { disableNormalization: true });
      const osc = v.osc('sine', 2 ** (detune / 1200), 0, wave);
      osc.connect(dest, 0, channel);
      oscillators.push(osc);
    };
    const width = tone?.width ?? 0;
    if (width < 1) bank(0, Math.sqrt(1-width), amp);
    if (width > 0.01) {
      const stereo = ctx.createChannelMerger(2);
      bank(-4, Math.sqrt(width), stereo);
      bank(4, Math.sqrt(width), stereo, 1);
      stereo.connect(amp);
    }
    const t = a.time;
    if (tone && a.dur !== null) {
      const duration = a.dur + elapsed;
      const curve = (param: AudioParam, points: number[], scale: number, attack: number) => {
        const step = duration / (points.length - 1);
        const first = Math.min(points.length - 1, Math.floor(elapsed / step));
        param.setValueAtTime(attack ? 0 : points[first] * scale, t);
        if (attack) param.linearRampToValueAtTime(points[first] * scale, t + attack);
        for (let i = first + 1; i < points.length; i++) {
          const time = i * step - elapsed;
          if (time > attack) param.linearRampToValueAtTime(points[i] * scale, t + time);
        }
      };
      curve(amp.gain, tone.levels, level, Math.min(a.dur / 3, elapsed || tone.sub ? 0.003 : 0.012));
      for (const osc of oscillators) curve(osc.detune, tone.cents, tone.sub ? match.bendDepth ?? 1 : 1, 0);
    } else v.adsr(amp.gain, 0.025, 0.24, 0.72, level);
    voices.push(v.finish());
  }
  return {
    release: t => voices.forEach(voice => voice.release(t)),
    kill: t => voices.forEach(voice => voice.kill(t)),
  };
}
