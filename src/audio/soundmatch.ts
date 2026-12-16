import { renderSong, encodeWav } from './render';
import { fitTone, ltas } from './tonefit';
import { Timeline } from '../core/timing';
import type { Song, Track } from '../core/types';
import { SILK } from './silk';

// Use the most energetic short section, skipping silence and long intros.
export async function excerpt(source:AudioBuffer){
  const size=Math.min(source.length,4*source.sampleRate);
  let start=0,peak=0;
  for(let i=0;i+size<=source.length;i+=Math.floor(size/2)||1){
    let power=0;
    for(let c=0;c<source.numberOfChannels;c++){
      const x=source.getChannelData(c);
      for(let j=i;j<i+size;j+=16)power+=x[j]*x[j];
    }
    if(power>peak){peak=power;start=i}
  }
  if(peak<1e-7)throw Error('Choose an audible reference.');
  const ctx=new OfflineAudioContext(2,Math.max(16384,Math.ceil(size*44100/source.sampleRate)),44100);
  const src=ctx.createBufferSource();
  src.buffer=source;src.connect(ctx.destination);src.start(0,start/source.sampleRate,size/source.sampleRate);
  return ctx.startRendering();
}

export async function pcmTarget(buf:AudioBuffer){
  const bytes=new Uint8Array(await encodeWav(buf,true).arrayBuffer());
  let binary='';
  for(let i=0;i<bytes.length;i+=16384)binary+=String.fromCharCode(...bytes.subarray(i,i+16384));
  return btoa(binary);
}

export function describe(buf:AudioBuffer){
  const bands=ltas(buf,0,buf.duration);
  const peak=Math.max(...bands);
  const shape=bands.map(v=>Math.max(-40,v-peak));
  const l=buf.getChannelData(0),r=buf.getChannelData(buf.numberOfChannels-1);
  let energy=0,side=0,prev=0,rise=0;
  for(let i=0;i<buf.length;i+=512){
    let block=0;
    for(let j=i;j<Math.min(buf.length,i+512);j++){
      block+=l[j]**2+r[j]**2;
      side+=(l[j]-r[j])**2;
    }
    energy+=block;
    rise+=Math.max(0,block-prev);prev=block;
  }
  if(!(energy>1e-8))throw Error('No sound to compare.');
  return {bands,shape,width:Math.sqrt(side/(2*energy)),rise:rise/energy};
}

export function distance(a:ReturnType<typeof describe>,b:ReturnType<typeof describe>){
  return Math.sqrt(a.shape.reduce((s,v,i)=>s+(v-b.shape[i])**2,0)/a.shape.length+
    64*(a.width-b.width)**2+100*(a.rise-b.rise)**2);
}

export async function matchBuiltin(song:Song,lead:Track,target:AudioBuffer,signal:AbortSignal,locked:boolean){
  const ref=describe(target);
  const tl=new Timeline(song);
  const from=tl.tickToSec(lead.notes[0]?.start??0);
  const render=async(track:Track)=>{
    signal.throwIfAborted();
    const buf=await renderSong({...song,master:undefined,tracks:[track]},{from,to:from+3,tail:.2,dynamics:false});
    const profile=describe(buf);
    return {track,profile,score:distance(ref,profile)};
  };
  const initial=await render(lead);
  let best=initial;
  if(!locked)for(const patch of SILK){
    if(patch.id===lead.instrument)continue;
    const next=await render({...lead,instrument:patch.id});
    if(next.score<best.score)best=next;
  }
  const {eqLow,eqMid,eqMidFreq,eqHigh}=fitTone(ref.bands,best.profile.bands);
  const refined=await render({...best.track,eqLow,eqMid,eqMidFreq,eqHigh});
  if(refined.score<best.score)best=refined;
  signal.throwIfAborted();
  Object.assign(lead,best.track);
  return lead.instrument+' · distance '+initial.score.toFixed(2)+' → '+best.score.toFixed(2);
}
