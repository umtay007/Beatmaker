import { newNoteId, type Note } from '../core/types';
import type { Timeline } from '../core/timing';

const step = 0.0125;
const round = (v: number) => Math.round(v * 1000) / 1000;
const median = (a: number[]) => a.sort((u,v) => u-v)[a.length >> 1] || 0;

// Compare equally centred cycles so rising and falling amplitude doesn't pull
// the estimated period short. Prefer the shortest nearly equivalent period.
function period(x: Float32Array, center: number, sr: number) {
  const limit = Math.ceil(sr / 23);
  const c = new Float64Array(limit+2);
  const first = Math.floor(sr / 210);
  for (let lag=first; lag<=limit+1; lag++) {
    const a = Math.max(0,center - Math.round(0.022*sr + lag/2));
    const b = Math.min(x.length-lag,center + Math.round(0.022*sr - lag/2));
    let cross=0, left=0, right=0;
    for (let i=a; i<b; i++) {
      cross += x[i]*x[i+lag];
      left += x[i]**2;
      right += x[i+lag]**2;
    }
    c[lag] = cross / Math.sqrt(left*right+1e-15);
  }
  let best=0;
  for (let i=first+1; i<=limit; i++) {
    if (c[i]>=c[i-1] && c[i]>c[i+1] && c[i]>.48 && c[i]>c[best]+.08) best=i;
  }
  if (!best) return 0;
  const d = (c[best-1]-c[best+1]) / (2*(c[best-1]+c[best+1]-2*c[best]) || 1);
  return sr / (best+d);
}

// Measure partials on the stable body of a note. Store relative harmonic
// strengths only. A Hann window over four periods suppresses adjacent tones.
function partials(buf: AudioBuffer, time: number, hz: number) {
  const sr=buf.sampleRate, x=buf.getChannelData(0);
  const len=Math.round(sr*4/hz), start=Math.round(time*sr-len/2);
  const h=Array.from({length:14}, (_,k) => {
    let re=0, im=0;
    const w=2*Math.PI*hz*(k+1)/sr;
    for (let j=0; j<len; j+=4) {
      const y=(x[start+j] ?? 0)*(1-Math.cos(2*Math.PI*j/len));
      re+=y*Math.cos(w*j);
      im+=y*Math.sin(w*j);
    }
    return Math.hypot(re,im);
  });
  const norm=Math.hypot(...h);
  return norm ? h.map(v=>round(v/norm)) : [1];
}

export async function traceBass(buf: AudioBuffer, filtered: Float32Array, tl: Timeline, offset: number, tuning: number, signal?: AbortSignal) {
  const stride=Math.max(1,Math.floor(buf.sampleRate/3200)), sr=buf.sampleRate/stride;
  const x=Float32Array.from({length:Math.floor(filtered.length/stride)},(_,i)=>filtered[i*stride]);
  const count=Math.ceil(buf.duration/step);
  const levels=Array.from({length:count},(_,i)=>{
    let power=0;
    const center=Math.round(i*step*sr);
    for (let j=center-40; j<center+40; j++) power+=(x[j] ?? 0)**2;
    return Math.sqrt(power/80);
  });
  const peak=levels.reduce((a,b)=>Math.max(a,b),0);
  if (peak<.0005) return [];
  const raw:number[]=[];
  for (let i=0;i<count;i++) {
    if (i%800===0) {
      await new Promise(resolve=>setTimeout(resolve,0));
      signal?.throwIfAborted();
    }
    const hz=levels[i]>peak*.027 ? period(x,Math.round(i*step*sr),sr) : 0;
    raw.push(hz ? 69+12*Math.log2(hz/440)-tuning/100 : 0);
  }
  const keys=raw.map((_,i)=>median(raw.slice(Math.max(0,i-1),i+2).filter(Boolean)));
  const tick=(i:number)=>Math.max(0,Math.round(tl.secToTick(Math.max(0,i*step+offset))));
  // A kick-like initial pitch drop can be faster than the correlation window.
  // Estimate individual cycle lengths on both edges of the low-passed signal.
  const cycles:{time:number; hz:number}[]=[];
  const prev=[-Infinity,-Infinity];
  for (let j=1;j<x.length;j++) {
    if ((x[j]>0)===(x[j-1]>0)) continue;
    const side=Number(x[j]>0);
    const crossing=j-x[j]/(x[j]-x[j-1]);
    const hz=sr/(crossing-prev[side]);
    if (hz>=23 && hz<=200) cycles.push({time:(crossing+prev[side])/(2*sr)-.0025,hz});
    prev[side]=crossing;
  }
  let cursor=0;
  const line:Note[]=[];
  for (let i=0;i<count;) {
    if (levels[i]<peak*.064) { i++; continue; }
    const start=i++;
    let loud=levels[start];
    const boundaries=[start];
    let anchor=0;
    while (i<count) {
      const age=i-boundaries.at(-1)!;
      const floor=Math.max(peak*.027,loud*.052);
      if (levels[i]<floor && (levels[i+1]||0)<floor) break;
      if (age>=7 && levels[i]>.32*loud && levels[i]>2.1*Math.min(levels[i-1],levels[i-2]) && levels[i+1]>loud*.35) break;
      // Split at a stable destination, leaving the actual glide on the
      // departing key. Intermediate semitones are pitch bends, not attacks.
      if (age>=3 && keys[i] && Math.abs(keys[i]-keys[i+4])<.33 && Math.abs(keys[i]-keys[i+2])<.33) {
        if (anchor && age>=7 && Math.abs(keys[i]-anchor)>.79) boundaries.push(i);
        anchor=keys[i];
      }
      loud=Math.max(loud,levels[i++]);
    }
    boundaries.push(i);
    for (let b=1;b<boundaries.length;b++) {
      const a=boundaries[b-1], end=boundaries[b], len=end-a;
      if (len<5 || tick(end)<=tick(a)) continue;
      const valid=keys.slice(a+Math.min(3,len>>2),end).filter(Boolean);
      if (valid.length<3) continue;
      // The mode is less sensitive to long slides than a mean pitch.
      const bins=new Map<number,number>();
      for (const p of valid) bins.set(Math.round(p),(bins.get(Math.round(p))||0)+1);
      const pitch=[...bins].sort((u,v)=>v[1]-u[1])[0][0];
      let center=a, max=0, score=-1;
      for (let j=a;j<end;j++) {
        max=Math.max(max,levels[j]);
        const s=levels[j]*Math.min(1,(j-a)/6,(end-j)/5)/(1+Math.abs(keys[j]-pitch));
        if (s>score && keys[j]) { center=j; score=s; }
      }
      const harmonics=partials(buf,center*step,440*2**((keys[center]+tuning/100-69)/12));
      const bends:number[]=[], env:number[]=[];
      const points=Math.min(128,len);
      while (cursor<cycles.length && cycles[cursor].time<a*step+.004) cursor++;
      const attack=cycles.slice(cursor,cursor+12).filter(c=>c.time<a*step+.084);
      const drop=b===1 && attack.length>=3 && attack[0].hz>attack.at(-1)!.hz*1.23;
      let last=keys.slice(a,a+5).find(v=>v && Math.abs(v-pitch)<5) || pitch;
      for (let k=0;k<=points;k++) {
        const j=Math.min(end-1,a+Math.round(k*len/points));
        const p=keys[j];
        if (p && Math.abs(p-pitch)<=24 && (Math.abs(p-last)<5 || Math.abs(p-pitch)<1)) last=p;
        let key=last;
        if (drop && (j-a)*step<.075) {
          const t=j*step;
          const q=attack.findIndex(c=>c.time>=t);
          if (q>=0) {
            const u=attack[Math.max(0,q-1)],v=attack[q];
            const hz=u.hz+(v.hz-u.hz)*(t-u.time)/(v.time-u.time || 1);
            key=Math.min(pitch+24,69+12*Math.log2(hz/440)-tuning/100);
          }
        }
        bends.push(Math.round((key-pitch)*100));
        env.push(Math.min(1,round(((levels[j-1] ?? levels[j])+2*levels[j]+(levels[j+1] ?? levels[j]))/(4*max))));
      }
      line.push({id:newNoteId(),pitch,start:tick(a),dur:tick(end)-tick(a),vel:round(max/peak),
        tone:{harmonics,levels:env,cents:bends,width:0,sub:true}});
    }
  }
  return line;
}
