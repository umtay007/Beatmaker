import { excerpt } from '../audio/soundmatch';
import type { AudioEngine } from '../audio/engine';
import { renderSong } from '../audio/render';
import { parseRecipe, remix, styles, type Style } from '../beats/remix';
import type { Store } from '../core/store';
import { BAR } from '../core/types';
import { Timeline } from '../core/timing';
import { h, modal, toast, pickFile } from './dom';
import { defaultStart, observations, official, produce, watch, type MatchCache, type Lesson } from './tutorial';

import { host, previewPlayer } from './studiohost';

const tutorials=[
  {title:'Nine Vicious · aggressive leads and drums',id:'s3IafyrM6Yo'},
  {title:'Step Team · SXPRANO & REXV2',id:'QhdZh6scgKU'},
];
const notes:Record<string,string>={
  s3IafyrM6Yo:'Serum, arpeggio, triplet rolls, distorted 808',
  QhdZh6scgKU:'154 BPM, smooth 808, hat rolls',
};
export function showRemix(store:Store,engine:AudioEngine) {
  engine.stop();
  const original=store.song;
  const player=previewPlayer(engine);
  let cancel=new AbortController();
  let seed=0, style:Style='nine',revision=0;
  const prompt=h('textarea',{class:'studio-text',rows:2,placeholder:'Turn this into a Step Team beat, keep the melody, add slides', 'aria-label':'Remix request'});
  const plan=h('div',{class:'studio-plan'});
  const status=h('p',{class:'section-note','aria-live':'polite'});
  const auto=h('input',{type:'checkbox',checked:location.protocol!=='file:'});
  const native=h('select',{'aria-label':'Automatic instrument'},h('option',{value:''},'Match VST3 · default Serum 2'),h('option',{value:'off'},'Built-in instruments only'));
  const deep=h('input',{type:'checkbox'});
  const saved=h('select',{'aria-label':'Saved tutorial scans'});
  const prefix='beatmaker.frames.v2.';
  const library=()=>{
    const keys=Object.keys(localStorage).filter(k=>k.startsWith(prefix));
    saved.replaceChildren(new Option('Saved tutorial scans ('+keys.length+')',''),...keys.map(k=>{
      const id=k.slice(prefix.length);
      const entry=cached(id);
      return new Option((tutorials.find(t=>t.id===id)?.title||entry?.video||id)+(entry?.deep?' · scenes':''),id);
    }));
  };
  saved.onchange=()=>{
    if(!saved.value)return;
    lesson=cached(saved.value);
    query.value='';
    showFrames();refresh();
    status.textContent='Loaded saved observations.';
  };
  const startAt=h('input',{class:'studio-text',type:'number',min:0,value:36,'aria-label':'Start second'});
  const interval=h('select',{'aria-label':'Frame spacing'},...[.5,1,3,6,10].map(n=>h('option',{value:n,selected:n===3},n+' s / frame')));
  const evidence=h('div',{class:'studio-results'});
  const take=h('select',{'aria-label':'Piano roll frame',hidden:true});
  const reference=h('select',{'aria-label':'Sound reference'},
    ...(engine.stems?.other?[h('option',{value:'stem'},'Match separated music')]:[]),
    h('option',{value:'off'},'No sound matching'),
    ...(engine.backingBuffer?[h('option',{value:'mix'},'Match backing mix')]:[]),
    ...original.tracks.filter(t=>t.kind==='synth'&&t.notes.length).map(t=>h('option',{value:'track:'+t.id},'Match track · '+t.name)));
  let uploaded:AudioBuffer|undefined;
  let cache:MatchCache={};
  const choose=h('button',{class:'btn',onclick:async()=>{
    const file=await pickFile('audio/*');
    if(!file||working)return;
    busy(true);
    try{
      uploaded=await excerpt(await (await engine.unlock()).decodeAudioData(await file.arrayBuffer()));
      cache={};
      const option=reference.querySelector('option[value=file]')??reference.appendChild(new Option('','file'));
      option.textContent=file.name;reference.value='file';
      status.textContent='Reference ready. Only a short excerpt is used for comparison.';
    }catch(e){error(e)}finally{busy(false)}
  }},'Load reference');
  const soundTarget=async()=>{
    if(reference.value==='file')return uploaded;
    if(reference.value==='stem'&&engine.stems?.other)return excerpt(engine.stems.other);
    if(reference.value==='mix'&&engine.backingBuffer)return excerpt(engine.backingBuffer);
    const t=original.tracks.find(t=>'track:'+t.id===reference.value);
    if(!t)return;
    const from=new Timeline(original).tickToSec(Math.min(...t.notes.map(n=>n.start)));
    return excerpt(await renderSong({...original,tracks:[{...t,mute:false,solo:false}]},{from,to:from+4,tail:0,dynamics:false}));
  };
  const patch=h('input',{class:'studio-text',placeholder:'Optional exact preset name','aria-label':'Preset override'});
  const cached=(id:string):Lesson|undefined=>JSON.parse(localStorage.getItem('beatmaker.frames.v2.'+id)||'null')??undefined;
  let lesson:Lesson|undefined=official[style]?cached(official[style]!):undefined;
  let working=false;
  const clear=h('button',{class:'btn',onclick:()=>{
    if(lesson)localStorage.removeItem(prefix+lesson.video);
    library();
    lesson=undefined;auto.checked=false;showFrames();refresh();
    status.textContent='Scan cleared. Automatic watching is off.';
  }},'Clear scan');
  const busy=(value:boolean)=>{
    working=value;
    for(const el of body.querySelectorAll<HTMLInputElement>('input,textarea,button,select')){
      if(el.textContent!=='Stop')el.disabled=value;
    }
  };
  const showFrames=()=>{
    evidence.replaceChildren();clear.hidden=!lesson;
    take.hidden=true;
    if(!lesson)return;
    const cues=observations(lesson);
    take.replaceChildren(...cues.rolls.map(f=>h('option',{value:f.second,selected:f===cues.roll},f.second+' s · '+f.notes.length+' visible notes')));
    take.hidden=!cues.rolls.length;
    const details=observations(lesson,Number(take.value));
    evidence.textContent=[lesson.video,details.plugin,details.preset,details.bpm&&details.bpm+' BPM',...details.moves,details.roll?details.roll.notes.length+' notes':'No calibrated piano roll'].filter(Boolean).join(' · ');
  };
  take.onchange=()=>{
    if(!lesson)return;
    const cues=observations(lesson,Number(take.value));
    evidence.textContent=[lesson.video,cues.plugin,cues.preset,...cues.moves,cues.roll?.notes.length+' notes'].filter(Boolean).join(' · ');
  };
  const scan=async(id:string,start:number,file?:File)=>{
    status.textContent=deep.checked?'Finding scene changes across the tutorial and reading key frames…':'Reading 12 tutorial frames locally. This may take a few minutes…';
    const signal=cancel.signal;
    const result=await watch(id,start,Number(interval.value),signal,file,deep.checked);
    if(signal.aborted)return;
    lesson=result;cache={};
    let stored=true;
    try{localStorage.setItem(prefix+result.video,JSON.stringify(result));library()}catch{stored=false}
    showFrames();
    refresh(false);
    status.textContent=result.frames.length+' frames read. '+(stored?'Observations saved on this device.':'Browser storage full. Using this scan in memory.');
  };
  const manual=async(id:string,file?:File)=>{
    if(working)return;
    busy(true);
    player.stop();revision++;
    try{await scan(id,Number(startAt.value),file)}
    catch(e){status.textContent=(e as Error).message}
    finally{busy(false)}
  };
  const switchStyle=(id:Style)=>{
    if(style===id)return;
    style=id;
    const video=official[id]||'';
    startAt.value=String(defaultStart(video));
    lesson=video?cached(video):undefined;
    showFrames();
  };
  const recipe=h('textarea',{class:'studio-text',rows:2,'aria-label':'Tutorial settings',placeholder:'Paste tutorial notes, captions or settings here'});
  const query=h('input',{class:'studio-text',placeholder:'Search tutorials or paste a YouTube link','aria-label':'Tutorial search'});
  const results=h('div',{class:'studio-results'});
  const names=Object.keys(styles) as Style[];
  const buttons=names.map(id=>h('button',{class:'btn',onclick:()=>{
    switchStyle(id);prompt.value=styles[id].name+' beat';refresh();
  }},styles[id].name));
  const text=()=>prompt.value+' '+recipe.value;
  const current=()=>remix(original,style,text(),seed);
  const refresh=(invalidate=true)=>{
    if(invalidate){player.stop();revision++}
    switchStyle(parseRecipe(prompt.value).style??style);
    buttons.forEach((b,i)=>b.setAttribute('aria-pressed',String(names[i]===style)));
    const s=current(),r=parseRecipe(text());
    const bpm=(!r.keepMelody&&!r.bpm&&!r.keepTempo&&lesson&&observations(lesson).bpm)||s.bpm;
    plan.replaceChildren(h('b',null,styles[style].name+' · '+bpm+' BPM · '+Math.round(s.swing*100)+'% swing · Take '+(seed+1)),
      h('div',null,s.tracks.slice(original.tracks.length).map(t=>t.name+' ('+t.instrument+')').join('  /  ')),
      h('small',null,r.keepMelody?'Existing melodies kept.':'Existing MIDI carries the harmony. Lead and chord sounds change.', ' Previous rhythm tracks stay muted and recoverable.'));
  };
  for(const field of [prompt,recipe])field.oninput=()=>refresh();
  const request=async(query:string)=>{
    status.textContent='Looking up public tutorial information…';
    return (await host({action:'tutorial',query},cancel.signal)).json();
  };
  const error=(e:unknown)=>{status.textContent=(e as Error).message};
  const learn=async(id:string)=>{
    try{
      const info=notes[id]?{title:tutorials.find(t=>t.id===id)?.title,captions:notes[id]}:await request(id);
      if(working||cancel.signal.aborted)return;
      const transcript=info.captions||info.description||'';
      const r=parseRecipe(transcript);
      const settings=[r.bpm&&r.bpm+' BPM',r.lead==='epiano'?'electric piano':r.lead, r.bass==='bass808d'?'distorted 808':r.bass==='bass808s'?'smooth 808':r.bass==='bass808p'?'punchy 808':'',
        ...(transcript.match(/\b(?:cutoff|resonance|drive|attack|release|decay|sustain|detune|mix|reverb|feedback|width|delay)\s*(?:at|to|:|=)?\s*(?:100|\d{1,2})\s*%/gi)??[]).slice(0,8),
        transcript.match(/\b(Serum|Omnisphere|Kontakt|Hive|Pigments|Analog Lab|Zenology|Nexus|Spire|Bazille)\b/i)?.[1],
        r.swing!==undefined&&Math.round(r.swing*100)+'% swing',r.rolls===true?'hat rolls':r.rolls===false?'no rolls':'',
        r.slides===true?'slides':r.slides===false?'no slides':'',/arpegg/i.test(transcript)&&'arpeggio'].filter(Boolean);
      if(!prompt.value.trim())switchStyle(parseRecipe(info.title).style??style);
      if(settings.length){
        recipe.value=settings.join(', ');
        recipe.closest('details')!.open=true;
      }
      status.textContent=info.title+' · '+(notes[id]?'Saved tutorial notes':info.captions?'English captions':'Description only')+' · '+(settings.length?settings.length+' cues extracted. Review below.':'No supported cues. Paste notes manually.');
      refresh();
    }catch(e){error(e)}
  };
  const list=(items:typeof tutorials)=>results.replaceChildren(...items.filter(i=>/^[\w-]{11}$/.test(i.id)).map(i=>
    h('div',{class:'studio-result'},h('a',{href:'https://www.youtube.com/watch?v='+i.id,target:'_blank',rel:'noopener noreferrer'},i.title),
      h('button',{class:'btn',onclick:()=>learn(i.id)},'Read cues'),
      h('button',{class:'btn',onclick:()=>manual(i.id)},'Watch'))));
  list(tutorials);
  const search=async()=>{
    const id=query.value.match(/(?:v=|youtu\.be\/|shorts\/)([\w-]{11})/)?.[1];
    if(id)return manual(id);
    try{
      const items=await request(query.value.trim()||styles[style].name);
      list(items);status.textContent=items.length?'Choose a tutorial to read its production cues.':'No results.';
    }catch(e){error(e)}
  };
  const preview=async()=>{
    const rev=++revision;
    try{
      player.stop();
      await engine.unlock();
      const s=original;
      const tl=new Timeline(s);
      const start=s.loop.enabled?s.loop.start:0;
      const buf=await renderSong(s,{from:tl.tickToSec(start),to:tl.tickToSec(Math.min(start+4*BAR,s.bars*BAR)),tail:.3});
      if(rev===revision)await player.play(buf);
    }catch(e){error(e)}
  };
  const build=async(audition:boolean)=>{
    if(working)return;
    busy(true);
    const rev=++revision;
    player.stop();
    const s=current(), chosen=style, input=text(), v=native.value;
    const reports:string[]=[];
    const release:Array<()=>void>=[];
    try{
      await engine.unlock();
      if(rev!==revision)return;
      const link=(query.value+' '+input).match(/(?:v=|youtu\.be\/|shorts\/)([\w-]{11})/)?.[1];
      const id=link||official[chosen];
      if(!parseRecipe(input).keepMelody && auto.checked && id && (!lesson||link&&lesson.video!==id||deep.checked&&!lesson.deep&&lesson.video===id)){
        lesson=undefined;
        try{await scan(id,Number(startAt.value))}
        catch(e){reports.push('Frame analysis unavailable. '+(e as Error).message)}
      }
      if(rev!==revision)return;
      const instructions=patch.value.trim()?'preset "'+patch.value.trim()+'" '+input:input;
      if(lesson&&!parseRecipe(input).keepMelody&&!observations(lesson).roll)reports.push('No calibrated piano roll. Used generated MIDI.');
      try{
        const target=parseRecipe(input).keepMelody?undefined:await soundTarget();
        if(rev!==revision)return;
        const key=JSON.stringify([instructions,chosen,seed,v,reference.value,lesson?.video,take.value]);
        if(cache.key!==key)cache={key};
        const msg=await produce(s,chosen,instructions,lesson,Number(take.value),v,engine,cancel.signal,msg=>status.textContent=msg,audition?release:undefined,target,cache);
        if(msg)reports.push(msg);
      }catch(e){reports.push('Used built-in sound. '+(e as Error).message)}
      if(rev!==revision||cancel.signal.aborted)return;
      if(audition){
        const tl=new Timeline(s);
        const buf=await renderSong(s,{from:0,to:tl.tickToSec(Math.min(4,s.bars)*BAR),tail:.4});
        if(rev===revision)await player.play(buf);
        status.textContent=reports.join(' · ')||'Playing four bars.';
      }else{
        store.loadSong(s);engine.setAb('off');m.close();toast(reports.join(' · ')||'Remix applied. Ctrl+Z restores the original.','info',9000);
      }
    }catch(e){error(e)}finally{release.forEach(fn=>fn());busy(false)}
  };
  const body=h('div',{class:'studio-panel'},prompt,h('div',{class:'btn-row'},buttons),plan,
    h('label',null,auto,' Watch the selected style tutorial on first use · YouTube'),
    h('div',{class:'studio-result'},native,h('button',{class:'btn',onclick:async()=>{
      try{
        const plugins:{id:string;name:string}[]=await(await host({action:'list'},cancel.signal)).json();
        for(const p of plugins)if(!Array.from(native.options).some(o=>o.value===p.id))native.add(new Option(p.name,p.id));
        status.textContent='Choose a trusted instrument in the list.';
      }catch(e){error(e)}
    }},'List VST3s')),patch,
    h('div',{class:'studio-result'},reference,choose),evidence,h('div',{class:'studio-result'},take,clear),
    h('details',null,h('summary',null,'Learn from a tutorial'),h('p',{class:'section-note'},'Watch reads 12 frames from the start second. Scene scans also check English YouTube captions for knob values. Saved scans store observations locally.'),
      h('label',null,deep,' Scan scene changes across the whole video (up to 30 min). Ignores start and spacing.'),saved,
      h('div',{class:'studio-result'},h('label',null,'Start second',startAt),interval,h('button',{class:'btn',onclick:async()=>{
        const file=await pickFile('video/*');if(file)await manual('',file);
      }},'Local video')),
      h('div',{class:'studio-result'},query,h('button',{class:'btn',onclick:search},'Find tutorials')),results),
    h('details',null,h('summary',null,'Production notes'),recipe,
    h('div',{class:'btn-row'},
      h('button',{class:'btn',onclick:()=>{localStorage.setItem('beatmaker.recipe.'+style,recipe.value);status.textContent='Saved notes for '+styles[style].name;}},'Save notes'),
      h('button',{class:'btn',onclick:()=>{const v=localStorage.getItem('beatmaker.recipe.'+style);if(v===null){status.textContent='No saved notes for this style yet.';return}recipe.value=v;refresh()}},'Recall notes'))),
    h('div',{class:'remix-footer'},status,h('div',{class:'btn-row'},
      h('button',{class:'btn',onclick:()=>{seed=(seed+1)%4;refresh()}},'Next take'),
      h('button',{class:'btn',onclick:()=>preview()},'Before'),
      h('button',{class:'btn',onclick:()=>build(true)},'Hear remix'),
      h('button',{class:'btn',onclick:()=>{revision++;player.stop();cancel.abort();cancel=new AbortController();status.textContent='Stopped.'}},'Stop'),
      h('button',{class:'btn btn-primary',onclick:()=>build(false)},'Apply remix'))));
  const m=modal('Remix studio',body,{wide:true,onClose:()=>{revision++;player.stop();cancel.abort()}});
  if(location.protocol==='file:')native.value='off';
  library();showFrames();refresh();prompt.focus();
}


