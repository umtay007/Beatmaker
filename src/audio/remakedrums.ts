import { Timeline } from '../core/timing';
import { newNoteId, STEP, type Note, type Song } from '../core/types';
import { putFile, saveKit } from '../core/library';
import { registerKit } from './drums';
import { fft } from './fft';
import { userKitDef } from './packs';
import { encodeWav } from './render';

import { edges, times } from './drumvoice';
import type { DrumModel } from '../core/types';

const db = (power: number) => 10 * Math.log10(power + 1e-14);
const round = (x:number) => Math.round(x*10000)/10000;

/** Measure the attack and spectral decay of recurring hits in an isolated stem. */
export function analyzeDrums(buf: AudioBuffer, song: Song) {
  const sr=buf.sampleRate, size=sr>32000 ? 1024 : 512;
  const hop=Math.round(sr*.004), dt=hop/sr;
  const frames=Math.ceil(buf.length/hop);
  const re=new Float64Array(size), im=new Float64Array(size);
  const window=Float64Array.from(re,(_,i)=>(1-Math.cos(2*Math.PI*i/size))/size);
  const left=buf.getChannelData(0), right=buf.getChannelData(buf.numberOfChannels-1);
  const bins=edges.map(f=>Math.min(size/2,Math.max(1,Math.ceil(f*size/sr))));
  const bands=edges.slice(1).map(()=>new Float32Array(frames));
  const lanes=[[0,1],[1,9],[11,16],[9,11]].map(([a,b])=>({a,b,x:new Float32Array(frames),peak:-140}));
  for(let f=0;f<frames;f++) {
    const start=f*hop-size/2;
    for(let i=0;i<size;i++) {
      re[i]=(left[start+i] ?? 0)*window[i];
      im[i]=(right[start+i] ?? 0)*window[i];
    }
    fft(re,im);
    for(let b=0;b<bands.length;b++) {
      let sum=0;
      for(let k=bins[b]; k<bins[b+1]; k++) sum+=re[k]**2+im[k]**2+re[size-k]**2+im[size-k]**2;
      bands[b][f]=sum/6;
    }
    for(const lane of lanes) {
      let power=0;
      for(let b=lane.a;b<lane.b;b++) power+=bands[b][f];
      lane.x[f]=db(power);
      lane.peak=Math.max(lane.peak,lane.x[f]);
    }
  }
  const max=(x:Float32Array,a:number,b:number)=>{
    let value=-140;
    for(let i=Math.max(0,a);i<Math.min(frames,b);i++) value=Math.max(value,x[i]);
    return value;
  };
  const strongest=Math.max(...lanes.map(l=>l.peak));
  const events:{frame:number,pitch:number,level:number}[]=[];
  for(const [lane,{x,peak}] of lanes.entries()) {
    const gap=[17,13,7,9][lane];
    const floor=Math.max(-68,strongest-[30,34,38,34][lane],peak-[17,23,26,22][lane]);
    let last=-gap;
    for(let f=0;f<frames;f++) {
      const v=x[f];
      if(v<floor || f-last<gap || v<max(x,f-2,f+2)) continue;
      let baseline=-140;
      if(f>=5) {
        baseline=140;
        for(let k=Math.max(0,f-10);k<=f-4;k++) baseline=Math.min(baseline,x[k]);
      }
      if(v-baseline<(lane===0?6:8)) continue;
      const [low,mid,high,bright]=lanes.map(l=>max(l.x,f-3,f+5));
      let pitch=36;
      if(lane===0) {
        if(low<mid-9 || low<high-7 || low<strongest-25) continue;
      } else if(lane===1) {
        if(mid<low-12 || mid<high-8 || mid<bright-11) continue;
        // The start of a kick sweeps through the lower snare band.
        const crack = bands.slice(4,9).reduce((sum,band)=>sum+max(band,f-2,f+4),0);
        if (low>mid-7 && db(crack)<mid-12) continue;
        const body=max(bands[2],f-2,f+5)+max(bands[3],f-2,f+5)+max(bands[4],f-2,f+5);
        pitch=mid>bright+6 && x[f+10]<v-15 ? 37 : db(body)<mid-12 ? 39 : 38;
      } else if(lane===2) {
        if((mid>high-4 && mid>lanes[1].peak-20 && bright>high-10) || bright>high+9) continue;
        pitch=x[f+14]>v-11 && x[f+21]>v-15 ? 46 : 42;
      } else {
        if(bright<mid+7 || high>bright-9 || low>bright+6) continue;
        pitch=x[f+18]>v-13 ? 46 : 42;
      }
      let onset=f;
      while(onset>0 && onset>f-8 && x[onset-1]>v-14) onset--;
      // Snap to the steepest part of the attack rather than the peak of a clap.
      let rise=0;
      for(let k=onset;k<=f;k++) {
        const delta=10**(x[k]/20)-10**((x[k-2]??-140)/20);
        if(delta>rise) { rise=delta; onset=k; }
      }
      if(onset-last<gap) continue;
      last=onset;
      events.push({frame:onset,pitch,level:max(x,f,f+(lane===1 ? 11 : 4))});
    }
  }
  events.sort((a,b)=>a.frame-b.frame || b.level-a.level);
  const hits=events.filter((e,i)=>{
    for(let j=i-1;j>=0 && e.frame-events[j].frame<6;j--)
      if(e.pitch===events[j].pitch || e.pitch>=42 && events[j].pitch>=42) return false;
    return true;
  });
  const models:Record<number,DrumModel>={};
  const notes:Note[]=[];
  const tl=new Timeline(song);
  for(const pitch of new Set(hits.map(h=>h.pitch))) {
    const voices=hits.filter(e=>e.pitch===pitch);
    const peak=voices.reduce((v,e)=>Math.max(v,e.level),-140);
    const best=voices.filter(e=>e.level>peak-8).sort((a,b)=>b.level-a.level).slice(0,32);
    const rows=times.slice(0,pitch===42 ? 9 : pitch===46 ? 13 : 12);
    const median=(a:number[])=>a.sort((x,y)=>x-y)[a.length>>1] ?? 0;
    const profile=rows.map((t,j)=>bands.map((band,b)=>{
      if(pitch>=42 && b<6 || pitch!==36 && b===0) return 0;
      const values=best.map(e=>{
        const k=e.frame+Math.round(t/dt);
        const noise=(band[e.frame-5]||0)*.6;
        const power=Math.max(0,(band[k]||0)-noise);
        return Math.sqrt(power)*10**((peak-e.level)/20);
      });
      return j===rows.length-1 ? 0 : median(values);
    }));
    // Avoid baking the following hit into the tail of a short sound.
    for(let j=4;j<profile.length;j++) for(let b=0;b<bands.length;b++)
      profile[j][b]=Math.min(profile[j][b],Math.max(profile[j-1][b],profile[j-2][b])*1.1);
    const sweep=pitch===36 ? rows.map(t=>{
      const values=best.map(e=>{
        const center=Math.round(e.frame*hop+t*sr);
        const radius=Math.round(sr*.018);
        let bestHz=60, loud=0;
        for(let hz=34;hz<=170;hz+=2) {
          const step=hz*2*Math.PI/sr;
          let a=0,b=0;
          for(let j=-radius;j<radius;j+=12) {
            const y=(left[center+j]||0)*(1+Math.cos(Math.PI*j/radius));
            a+=y*Math.cos(step*j); b+=y*Math.sin(step*j);
          }
          if(a*a+b*b>loud) { loud=a*a+b*b; bestHz=hz; }
        }
        return bestHz;
      });
      return median(values);
    }) : undefined;
    models[pitch]={bands:profile.map(row=>row.map(round)),sweep};
    for(const e of voices) {
      const sec=e.frame*dt+song.audioOffset;
      if(sec<-.025) continue;
      const start=Math.max(0,Math.round(tl.secToTick(sec)));
      notes.push({id:newNoteId(),pitch,start,dur:pitch===42 ? STEP/2 : STEP,vel:round(10**((e.level-peak)/24))});
    }
  }
  notes.sort((a,b)=>a.start-b.start || a.pitch-b.pitch);
  return {notes,models};
}

export function stemDrums(buf: AudioBuffer, song: Song) {
  return analyzeDrums(buf,song).notes;
}


/** Pick one exposed hit per voice, trim it before the next onset and keep each lane's
 * relative gain in its MIDI velocities (recorded kits are peak-normalized on load). */
export async function sampleDrums(buf: AudioBuffer, song: Song, notes: Note[], signal: AbortSignal) {
  const tl = new Timeline(song);
  const events = notes.map(n => ({ n, time: tl.tickToSec(n.start) - song.audioOffset }));
  const files: Record<number, string> = {};
  const peaks = new Map<number, number>();
  for (const pitch of [36, 37, 38, 39, 42, 46]) {
    const max = pitch === 42 ? 0.11 : pitch === 46 ? 0.42 : 0.28;
    let best = 0, start = 0, length = 0;
    events.forEach(({ n, time }, i) => {
      if (n.pitch !== pitch || time < -0.01) return;
      const gap = (events[i + 1]?.time ?? buf.duration) - time;
      const pre = time - (events[i - 1]?.time ?? -1);
      if (pre < 0.045 || gap < Math.min(max * 0.55, 0.09)) return;
      const score = n.vel * (0.6 + 0.4 * Math.min(1, gap / max)) * Math.min(1, pre / 0.11);
      if (score <= best) return;
      best = score;
      start = Math.max(0, Math.round((time - 0.003) * buf.sampleRate));
      length = Math.min(buf.length - start, Math.floor(Math.min(max, gap - 0.009) * buf.sampleRate));
    });
    if (length <= 0 || best < 0.18) continue;
    const sample = new AudioBuffer({ numberOfChannels: buf.numberOfChannels, length, sampleRate: buf.sampleRate });
    let peak = 0;
    for (let c = 0; c < buf.numberOfChannels; c++) {
      const data = buf.getChannelData(c).subarray(start, start + length);
      for (const v of data) peak = Math.max(peak, Math.abs(v));
      sample.copyToChannel(data, c);
    }
    if (peak < 0.002) continue;
    signal.throwIfAborted();
    files[pitch] = await putFile('Hit ' + pitch + '.wav', await encodeWav(sample, true).arrayBuffer());
    peaks.set(pitch, peak);
  }
  if (!peaks.size) return null;
  signal.throwIfAborted();
  const kit = await saveKit(song.name + ' drums', files);
  registerKit(userKitDef(kit));
  const loudest = Math.max(...peaks.values());
  for (const n of notes) {
    const peak = peaks.get(n.pitch);
    if (peak) n.vel = Math.max(0.06, n.vel * (peak / loudest) ** (1 / 1.2));
  }
  return kit;
}

