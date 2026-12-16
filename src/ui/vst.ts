import { buildEvents } from '../audio/graph';
import { encodeWav, renderSong } from '../audio/render';
import type { AudioEngine } from '../audio/engine';
import { Timeline } from '../core/timing';
import type { Store } from '../core/store';
import { BAR, cloneSong } from '../core/types';
import { h, modal, toast } from './dom';
import { host, previewPlayer } from './studiohost';
import { vocalTrack } from './vocaltrack';

type Plugin={id:string;name:string;folder:string};
type Info={instrument:boolean;params:{name:string;index:number;value:number;text:string}[]};
// Only map normalized percentages to uniquely identified plugin controls.
// Seconds, Hz and dB cannot be assumed to share a scale across plugins.
export function pluginSettings(text:string,params:Info['params']) {
  const found:Record<string,number>={};
  for(const [,control,percent] of text.matchAll(/\b(cutoff|resonance|drive|attack|release|decay|sustain|detune|mix|reverb|feedback|width|delay)\s*(?:at|to|:|=)?\s*(100|\d{1,2})\s*%/gi)){
    const key=control.toLowerCase();
    const candidates=params.filter(p=>p.name.toLowerCase().split(/[^a-z]+/).includes(key));
    const exact=candidates.filter(p=>p.name.toLowerCase()===key);
    const unique=exact.length?exact:candidates;
    if(unique.length===1) found[unique[0].index]=Number(percent)/100;
  }
  return found;
}
const asBase64=(wav:Blob)=>new Promise<string>((resolve,reject)=>{
  const reader=new FileReader();
  reader.onload=()=>resolve(String(reader.result).split(',')[1]);
  reader.onerror=reject;
  reader.readAsDataURL(wav);
});

export function showVst(store:Store,engine:AudioEngine,suggest='',instructions='') {
  const selected=store.track;
  if(!selected)return toast('Select a track first.');
  const track=selected;

  engine.stop();
  const player=previewPlayer(engine);
  const abort=new AbortController();
  let info:Info|undefined,plugins:Plugin[]=[],settings:Record<string,number>={};
  const status=h('p',{class:'section-note','aria-live':'polite'},'Looking for local VST3 plugins…');
  const select=h('select',{class:'select','aria-label':'VST3 plugin'});
  const filter=h('input',{class:'studio-text',placeholder:'Filter parameters','aria-label':'Filter parameters'});
  const controls=h('div',{class:'studio-params'});
  const macros=h('input',{class:'studio-text',placeholder:'Try cutoff 40%, drive 15%, release 25%',value:instructions,'aria-label':'Plugin instructions'});
  const map=h('button',{class:'btn',onclick:()=>{
    if(!info)return;
    const values=pluginSettings(macros.value,info.params);
    Object.assign(settings,values);
    const labels=info.params.filter(p=>p.index in values).map(p=>p.name+' '+Math.round(values[p.index]*100)+'%');
    status.textContent=labels.length?'Mapped normalized controls · '+labels.join(', '):'No unique matches. Search the parameter list below.';
    filter.value='';draw();
  }},'Map controls');
  const inspect=h('button',{class:'btn',disabled:true,onclick:()=>run('inspect')},'Load controls');
  const hear=h('button',{class:'btn',disabled:true,onclick:()=>run('preview')},'Preview 4 bars');
  const print=h('button',{class:'btn btn-primary',disabled:true,onclick:()=>run('print')},'Render to sampler');
  function draw(){
    controls.replaceChildren(...(info?.params??[]).filter(p=>p.name.toLowerCase().includes(filter.value.toLowerCase())).slice(0,80).map(p=>{
      const value=settings[p.index]??p.value;
      const display=h('output',null,value===p.value?p.text:Math.round(value*100)+'%');
      const input=h('input',{type:'range',min:0,max:1,step:.001,value,'aria-label':p.name});
      input.oninput=()=>{settings[p.index]=+input.value;display.textContent=Math.round(+input.value*100)+'%'};
      return h('label',null,h('span',null,p.name),input,display);
    }));
  }
  filter.oninput=draw;
  const reset=()=>{settings={};filter.value='';draw()};
  select.onchange=()=>{player.stop();info=undefined;reset();hear.disabled=print.disabled=true;status.textContent='Load controls to inspect this plugin.'};
  async function run(action:'list'|'inspect'|'preview'|'print') {
    player.stop();
    select.disabled=inspect.disabled=hear.disabled=print.disabled=true;
    status.textContent='Working in the local plugin host…';
    const id=select.value;
    const send=(data:object)=>host({...data,id},abort.signal);
    try {
      if(action==='list'){
        plugins=await (await send({action})).json();
        select.replaceChildren(...plugins.map(p=>h('option',{value:p.id},p.name+' · '+p.folder)));
        const choice=plugins.find(p=>suggest && p.name.toLowerCase().includes(suggest.toLowerCase()));
        if(choice)select.value=choice.id;
        status.textContent=plugins.length+' plugins found. '+(suggest&&!choice?suggest+' was not found. Choose another plugin. ':'')+'Load only plugins you trust.';
      } else if(action==='inspect'){
        info=undefined;reset();
        const result:Info=await (await send({action})).json();
        info=result;
        settings=JSON.parse(localStorage.getItem('beatmaker.vst.'+id)||'{}');
        draw();
        status.textContent=(info.instrument?'MIDI instrument':'Audio effect')+' · '+info.params.length+' parameters. Showing the first 80 matches.';
        if(instructions.includes('%'))map.click();
      } else if(info){
        const song=cloneSong(store.song);
        const tl=new Timeline(song);
        const fromTick=action==='preview'?(song.loop.enabled?song.loop.start:Math.floor((track.notes[0]?.start??0)/BAR)*BAR):0;
        const from=tl.tickToSec(fromTick);
        const to=tl.tickToSec(Math.min(song.bars*BAR,action==='preview'?fromTick+4*BAR:song.bars*BAR));
        const duration=to-from+1;
        if(duration>360)throw Error('The local host supports up to 359 seconds per track.');
        song.tracks=[{...track,mute:false,solo:false}];
        delete song.master;
        const payload:Record<string,unknown>={action:'render',settings,duration};
        if(info.instrument){
          payload.notes=buildEvents(song,tl).filter(e=>e.end>from && e.t<to).map(e=>[e.note.pitch,Math.max(0,e.t-from),Math.min(to,e.end)-from,e.note.vel]);
        } else {
          const dry=await renderSong(song,{from,to,tail:1,dynamics:false});
          payload.wav=await asBase64(encodeWav(dry,true));
        }
        const ctx=await engine.unlock();
        const out=await ctx.decodeAudioData(await (await send(payload)).arrayBuffer());
        abort.signal.throwIfAborted();
        localStorage.setItem('beatmaker.vst.'+id,JSON.stringify(settings));
        if(action==='preview'){
          await player.play(out);
          status.textContent='Playing the rendered preview. Settings saved in this browser.';
        }else{
          const plugin=plugins.find(p=>p.id===id)!;
          const t=await vocalTrack(out,song,track.color,{name:plugin.name+' · '+track.name,withOriginal:false});
          abort.signal.throwIfAborted();
          t.volume=info.instrument?track.volume:1;
          t.pan=info.instrument?track.pan:0;
          t.solo=track.solo;
          store.update(s=>{track.mute=true;track.solo=false;s.tracks.push(t)});
          store.setUI({selectedTrackId:t.id});
          m.close();
          toast('Rendered to a sampler track. Original muted. Undo restores it.','ok');
        }
      }
    }catch(e){status.textContent=(e as Error).message}
    finally{
      select.disabled=inspect.disabled=!plugins.length;
      hear.disabled=print.disabled=!info;
    }
  }
  const m=modal('VST3 · '+track.name,h('div',{class:'studio-panel'},
    h('div',{class:'studio-result'},select,inspect),status,h('div',{class:'studio-result'},macros,map),filter,controls,
    h('p',{class:'section-note'},'Instruments play MIDI notes. Effects process this track’s audio. Rendering adds a frozen audio track and mutes the original. Save a project ZIP to carry the sound.'),
    h('div',{class:'btn-row'},h('button',{class:'btn',onclick:reset},'Reset'),hear,h('button',{class:'btn',onclick:player.stop},'Stop'),print)
  ),{wide:true,onClose:()=>{abort.abort();player.stop()}});
  void run('list');
}


