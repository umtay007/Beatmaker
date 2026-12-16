import { matchBuiltin, pcmTarget } from '../audio/soundmatch';
import { host } from './studiohost';
import { BAR, newNoteId, type Song, type Track } from '../core/types';
import { Timeline } from '../core/timing';
import { buildEvents } from '../audio/graph';
import { vocalTrack } from './vocaltrack';
import { previewSample } from '../audio/sampler';
import { parseRecipe, type Style } from '../beats/remix';

export type Frame={second:number;plugin:string;preset:string;bpm:number|null;controls:Record<string,number>;spoken?:Record<string,number>;estimates?:Record<string,number>;notes:{pitch:number;start:number;dur:number}[]};
export type Lesson={frames:Frame[];video:string;deep?:boolean};
export const official:Partial<Record<Style,string>>={nine:'s3IafyrM6Yo',step:'QhdZh6scgKU'};
export const defaultStart=(id:string)=>id===official.nine?36:id===official.step?112:0;

export async function localFrames(file:File,start:number,step:number,signal:AbortSignal,deep=false){
  const video=document.createElement('video');
  const canvas=document.createElement('canvas');
  const ctx=canvas.getContext('2d')!;
  const wait=(name:string)=>new Promise<void>((resolve,reject)=>{
    signal.throwIfAborted();
    const abort=()=>reject(signal.reason);
    const clean=()=>signal.removeEventListener('abort',abort);
    video.addEventListener(name,()=>{clean();resolve()},{once:true});
    video.onerror=()=>{clean();reject(Error('Choose a video this browser can decode.'))};
    signal.addEventListener('abort',abort,{once:true});
  });
  const url=URL.createObjectURL(file);
  try{
    const ready=wait('loadeddata');video.src=url;await ready;
    canvas.width=Math.min(video.videoWidth,1920);
    canvas.height=Math.round(video.videoHeight*canvas.width/video.videoWidth);
    const seek=async(time:number)=>{
      signal.throwIfAborted();
      if(time!==video.currentTime){
        const next=wait('seeked');video.currentTime=time;await next;
      }
    };
    const frames=[];
    if(deep&&(!Number.isFinite(video.duration)||video.duration>1800))throw Error('Scene scan supports up to 30 minutes.');
    const small=document.createElement('canvas');
    small.width=96;small.height=54;
    const thumb=small.getContext('2d',{willReadFrequently:true})!;
    let last:Uint8ClampedArray|undefined;
    const count=deep?Math.min(20,Math.ceil(video.duration)):12;
    for(let i=0;i<count;i++){
      let time=start+i*step;
      if(deep){
        let best=-1;
        for(let j=0;j<4;j++){
          const at=(i+(j+.5)/4)*video.duration/count;
          await seek(at);
          thumb.drawImage(video,0,0,96,54);
          const pixels=thumb.getImageData(0,0,96,54).data;
          let delta=0;
          if(last)for(let k=0;k<pixels.length;k+=4)delta+=Math.abs(pixels[k+1]-last[k+1]);
          if(delta>best){best=delta;time=at}
          last=pixels;
        }
      }
      if(time>=video.duration)break;
      await seek(time);
      ctx.drawImage(video,0,0,canvas.width,canvas.height);
      frames.push({time,jpeg:canvas.toDataURL('image/jpeg',.92).split(',')[1]});
    }
    return frames;
  }finally{URL.revokeObjectURL(url)}
}

export async function watch(video:string,start:number,step:number,signal:AbortSignal,file?:File,deep=false):Promise<Lesson>{
  const frames=file?await localFrames(file,start,step,signal,deep):undefined;
  const res=await host({action:'watch',video,start,step,frames,deep},signal);
  return {deep,frames:await res.json(),video:file?file.name:video};
}

export function observations(lesson:Lesson,at?:number){
  const frames=lesson.frames;
  const rolls=frames.filter(f=>f.notes.length);
  const patch=frames.find(f=>f.preset);
  const roll=rolls.find(r=>r.second===at)??rolls.find(r=>r.notes[0].start===0 && r.second>=(patch?.second??0))??rolls[0];
  const visible=frames.filter(f=>f.second<=(roll?.second??Infinity));
  const preset=visible.filter(f=>f.preset).at(-1);
  const plugin=preset?.plugin||visible.filter(f=>f.plugin).at(-1)?.plugin;
  const controls:Record<string,number>={};
  const moves:string[]=[];
  const previous=visible.filter(f=>f.preset&&f.preset!==preset?.preset).at(-1);
  for(const f of visible){
    if((previous && f.second<=previous.second)||(f.plugin && plugin && f.plugin!==plugin))continue;
    for(const [name,value] of Object.entries({...f.estimates,...f.spoken,...f.controls})){
      if(controls[name]!==value)moves.push(f.second+'s '+name+(name in f.controls?' ':name in (f.spoken??{})?' (caption) ':' ≈ ')+value+'%');
      controls[name]=value;
    }
  }
  return {roll,rolls,plugin,preset:preset?.preset,bpm:frames.find(f=>f.bpm)?.bpm,controls,moves};
}

export function applyRoll(song:Song,track:Track,roll:Frame){
  const length=BAR*Math.max(1,Math.ceil(Math.max(...roll.notes.map(n=>n.start+n.dur))/BAR));
  track.notes=[];
  for(let i=0;i<song.bars*BAR;i+=length)for(const n of roll.notes){
    const start=n.start+i;
    if(start>=song.bars*BAR)continue;
    track.notes.push({id:newNoteId(),pitch:n.pitch,start,dur:Math.min(n.dur,song.bars*BAR-start),vel:.71});
  }
}

export type MatchCache={
  key?:string;
  choice?:{controls:Record<string,number>;preset:string};
  builtin?:Pick<Track,'instrument'|'eqLow'|'eqMid'|'eqHigh'|'eqMidFreq'>;
};

export async function produce(s:Song,style:Style,text:string,lesson:Lesson|undefined,at:number|undefined,pluginId:string,engine:import('../audio/engine').AudioEngine,signal:AbortSignal,report:(msg:string)=>void,preview?:Array<()=>void>,target?:AudioBuffer,cache:MatchCache={}){
  const r=parseRecipe(text);
  const track=[...s.tracks].reverse().find(t=>!t.mute && t.name==='Countermelody');
  if(!track || r.keepMelody)return '';
  const cues=lesson?observations(lesson,at):undefined;
  if(cues?.roll)applyRoll(s,track,cues.roll);
  if(cues?.bpm && !r.bpm && !r.keepTempo){
    for(const c of s.tempoChanges)c.bpm*=cues.bpm/s.bpm;
    s.bpm=cues.bpm;
  }
  const builtin=async()=>{
    if(!target)return '';
    report('Auditioning built-in sounds and checking EQ…');
    if(cache.builtin){
      Object.assign(track,cache.builtin);
      return 'Using preview · '+track.instrument;
    }
    const message=await matchBuiltin(s,track,target,signal,!!r.lead);
    const {instrument,eqLow,eqMid,eqHigh,eqMidFreq}=track;
    cache.builtin={instrument,eqLow,eqMid,eqHigh,eqMidFreq};
    return message;
  };
  if(pluginId==='off')return builtin();
  const list:{name:string;id:string}[]=await(await host({action:'list'},signal)).json();
  const name=text.match(/\b(Serum|Pigments|Hive|Nexus|Synplant|Spire|Omnisphere|Kontakt|Zenology|Analog Lab)\b/i)?.[1]||cues?.plugin||'Serum';
  const selected=pluginId?list.find(p=>p.id===pluginId):list.find(p=>p.name.toLowerCase().startsWith(name.toLowerCase())&&!/\bfx\b/i.test(p.name));
  if(!selected)return 'No matching instrument for '+name+' · Built-in '+await builtin();
  const tl=new Timeline(s);
  const duration=tl.tickToSec((preview?Math.min(4,s.bars):s.bars)*BAR)+1;
  if(duration>360)throw Error('This host renders up to 359 seconds.');
  const controls={...cues?.controls};
  for(const [,key,val] of text.matchAll(/\b(cutoff|resonance|drive|attack|release|decay|sustain|detune|mix|reverb|feedback|width|delay)\s*(?:at|to|:|=)?\s*(100|\d{1,2})\s*%/gi))controls[key.toLowerCase()]=Number(val);
  const override=text.match(/preset\s+["“]([^"”]+)["”]/i)?.[1];
  const preset=override||cues?.preset||'';
  const notes=buildEvents({...s,tracks:[track]},tl).filter(e=>e.t<duration-1).map(e=>[e.note.pitch,e.t,Math.min(e.end,duration),e.note.vel]);
  report('Rendering '+notes.length+' MIDI notes through '+selected.name+'…');
  const match=target&&/^serum *2$/i.test(selected.name);
  if(match&&!cache.choice)report('Auditioning Serum 2 patches and adjusting the closest take…');
  const request={action:'auto',id:selected.id,style,controls,preset,duration,notes};
  let response;
  try{
    const saved=match&&cache.choice;
    const audition=saved||{lockPreset:!!override,target:match?await pcmTarget(target):undefined};
    response=await(await host({...request,...audition},signal)).json();
    if(saved)response.report.unshift('Using preview settings');
    if(match)cache.choice=response.choice;
  }catch(e){
    signal.throwIfAborted();
    if(!match)throw e;
    report('Auditions failed. Retrying the original patch…');
    response=await(await host(request,signal)).json();
    response.report.unshift('Matching unavailable');
  }
  if(target&&!match)response.report.push('Automatic matching is available for Serum 2 and built-ins');
  const raw=Uint8Array.from(atob(response.wav),c=>c.charCodeAt(0));
  const buf=await(await engine.unlock()).decodeAudioData(raw.buffer);
  signal.throwIfAborted();
  const temp=preview?previewSample(buf):undefined;
  if(temp)preview?.push(temp.release);
  const frozen=await vocalTrack(buf,s,track.color,{name:response.name+' · Lead',withOriginal:false,fileId:temp?.id});
  const samples=buf.getChannelData(0);
  let power=0;
  for(const x of samples)power+=x*x;
  frozen.volume=Math.min(1.2,.041/Math.sqrt(power/samples.length));
  frozen.reverb=.19;frozen.echo=.12;
  track.mute=true;
  s.tracks.push(frozen);
  return [response.name,...response.report].join(' · ');
}

