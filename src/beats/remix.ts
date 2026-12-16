import { BAR, STEP, cloneSong, newNoteId, newTrackId, type Note, type Song, type Track } from '../core/types';
import { SCALES } from '../core/theory';
import { instrumentFor } from '../audio/instruments';

export const styles = {
  nine: {name:'Nine Vicious', bpm:152, swing:.045, lead:'supersaw', bass:'bass808d', kit:'trap',
    kicks:[[0,5,7,11,14],[0,3,6,10,11,14],[0,6,7,12,15],[0,3,5,10,14]], accents:[3,7,10,14]},
  step: {name:'Step Team', bpm:154, swing:.18, lead:'bell', bass:'bass808s', kit:'florida',
    kicks:[[0,3,6,10,13],[1,4,7,11,14],[0,5,9,12,15],[0,3,7,10,12]], accents:[1,6,9,13,15]},
  dark: {name:'Dark trap', bpm:138, swing:.08, lead:'pluck', bass:'bass808s', kit:'trap',
    kicks:[[0,6,11],[0,7,12,15],[0,5,10],[0,6,13]], accents:[3,10,14]},
};
export type Style = keyof typeof styles;
export function parseRecipe(text:string) {
  const t=text.toLowerCase();
  const style:Style|undefined=/\b(?:nine|9)\s*vicious/.test(t)?'nine':/\bs?step[ -]*team/.test(t)?'step':/\bdark trap/.test(t)?'dark':undefined;
  const bpm=Number(t.match(/\b(\d{2,3})\s*bpm\b|\bbpm(?: is| of| to)?\s*[:=]?\s*(\d{2,3})\b/)?.slice(1).find(Boolean));
  const lead=[['chime',/opal chime|fm chime/],['reed',/satin reed|reed lead/],['cloud',/cloud drift|cloud pad/],['bloom',/bloom lead/],['prism',/prism pluck/],['haze',/haze pad/],['velvet',/velvet keys/],['supersaw',/super ?saw|saw lead/],['bell',/\bbells?\b/],['pluck',/\bplucks?\b/],['flute',/flute/],['epiano',/electric piano/],['piano',/piano/],['strings',/strings/],['choir',/choir/]].find(([,pattern])=>(pattern as RegExp).test(t))?.[0] as string|undefined;
  const bass=/distort\w* (?:the )?(?:808|bass)|clipped 808|808.{0,40}distort/.test(t)?'bass808d':/smooth (?:808|bass)|big sub/.test(t)?'bass808s':/punchy 808/.test(t)?'bass808p':undefined;
  const swing=t.match(/(?:swing\s*(?:at|to|:)?\s*(\d{1,2})|(\d{1,2})\s*%? swing)/);
  return {style,bpm:bpm>=60&&bpm<=220?bpm:undefined,lead,bass,
    swing:swing?Number(swing[1]||swing[2])/100:undefined,
    rolls:/no (?:hat )?rolls/.test(t)?false:/rolls|triplets/.test(t)?true:undefined,
    slides:/no slides/.test(t)?false:/slides?|glides?/.test(t)?true:undefined,
    keepMelody:/keep (?:the |my |original )?(?:melody|melodies|loop)|drums only/.test(t),
    keepTempo:/keep (?:the |my |original )?(?:tempo|bpm)/.test(t),drumsOnly:/drums only/.test(t)};
}

export function remix(source:Song, style:Style, prompt:string, seed:number) {
  const song=cloneSong(source), cfg=styles[style], r=parseRecipe(prompt);
  const step=style==='step', dark=style==='dark';
  const rhythm=source.tracks.filter(t=>!t.mute && t.kind==='drums');
  const bass=source.tracks.filter(t=>!t.mute && t.kind==='synth' && (instrumentFor(t.instrument).group==='Bass'||/\b(bass|808)\b/i.test(t.name)));
  const music=source.tracks.filter(t=>!t.mute && t.kind==='synth' && !bass.includes(t) && t.instrument!=='sampler');
  const changed=new Set([...rhythm,...(r.drumsOnly?[]:bass)].map(t=>t.id));
  for(const t of song.tracks) {
    if(changed.has(t.id)) t.mute=true;
    t.solo=false;
    if(!r.keepMelody && music.some(m=>m.id===t.id)) {
      t.instrument=/chord|pad|keys/i.test(t.name)?(step?'velvet':'haze'):r.lead||(step?'prism':'bloom');
      t.volume=Math.min(t.volume,.48);
      t.reverb=step?.16:.1;
      delete t.toneMatch;
    }
  }
  if(!r.keepTempo && !r.drumsOnly) {
    const tempo=r.bpm||cfg.bpm;
    for(const c of song.tempoChanges)c.bpm=Math.min(240,c.bpm*tempo/song.bpm);
    song.bpm=tempo;
  }
  song.swing=r.drumsOnly?source.swing:r.swing??cfg.swing;
  song.referenceOnly=true;
  song.synthsWithAudio=true;
  song.name=source.name+' · '+cfg.name;
  const add=(name:string, instrument:string, color:string, volume:number, kind:Track['kind']='synth')=>{
    const t:Track={id:newTrackId(),name,kind,instrument,color,volume,pan:0,reverb:0,visible:true,mute:false,solo:false,notes:[]};
    song.tracks.push(t);
    return t;
  };
  const kit=add(cfg.name+' drums',cfg.kit,'#ff7fa8',.8,'drums');
  const sub=r.drumsOnly?null:add('Remix 808',r.bass||cfg.bass,'#e7af59',.73);
  const top=r.keepMelody?null:add('Countermelody',r.lead||(step?'velvet':dark?'haze':'prism'),'#60d7e2',.27);
  const arp=!r.keepMelody && (style==='nine'||/arpegg|\barp\b/i.test(prompt)) ? add('Broken chords','velvet','#ac8cff',.19) : null;
  if(top){top.echo=.18;top.reverb=.19}
  const roots=bass.flatMap(t=>t.notes).sort((a,b)=>a.start-b.start);
  const chords=music.flatMap(t=>t.notes).sort((a,b)=>a.start-b.start||a.pitch-b.pitch);
  const scale=(SCALES[song.scale]||SCALES.minor).steps;
  const root=(tick:number)=>{
    const nearby=(notes:Note[])=>notes.find(n=>n.start<=tick+STEP && n.start+n.dur>tick-STEP);
    const n=nearby(roots)||nearby(chords);
    return 24+((n?.pitch??song.key)+12)%12;
  };
  for(let bar=0;bar<song.bars;bar++) {
    const variant=(bar+seed)%4;
    const fill=bar%4===3;
    const drop=bar%8===7;
    const hit=(t:Track,pitch:number,pos:number,steps:number,vel:number)=>{
      const start=bar*BAR+Math.round(pos*STEP);
      if(start<song.bars*BAR)t.notes.push({id:newNoteId(),pitch,start,dur:Math.min(song.bars*BAR-start,Math.round(steps*STEP)),vel});
    };
    const kicks=cfg.kicks[variant].filter(p=>!drop||p<11);
    for(const [i,p] of kicks.entries()) {
      if(!step||i%3!==1)hit(kit,36,p,1,i===0?.96:.79);
      if(!sub)continue;
      const len=(kicks[i+1]??(drop?12:16))-p;
      const slide=(r.slides??!dark) && len>=2 && (i===kicks.length-1||i===1&&fill);
      const pitch=root(bar*BAR+p*STEP);
      hit(sub,pitch,p,slide?len-.42:len*(step?.72:.94),i===0?.94:.81);
      if(slide)hit(sub,pitch+(variant%2?12:7),p+len-.65,.62,.74);
    }
    hit(kit,step?39:38,8,1,.94);
    if(!dark)hit(kit,step?38:39,step?6.5:8.08,.5,step?.44:.64);
    if(step)for(const p of [3,11,fill?14:15])if(!drop||p<11)hit(kit,37,p,.5,p===11?.72:.52);
    if(fill&&!drop)for(const p of [14,15.5])hit(kit,38,p,.5,.48);
    for(let p=0;p<(drop?12:16);p+=2) {
      if(step && (p+variant)%6===0)continue;
      const roll=(r.rolls??!dark) && p===(fill?10:6) && (r.rolls||bar%2===seed%2);
      const count=roll?(style==='nine' && fill?6:3):1;
      for(let j=0;j<count;j++)hit(kit,42,p+j*2/count,.35,(p%4?.48:.68)-j*.065);
    }
    hit(kit,46,step?4.5:3,1,.48);
    if(arp && !drop)for(let p=0;p<16;p+=2) {
      const tick=bar*BAR+p*STEP;
      const active=chords.filter(n=>n.start<=tick && n.start+n.dur>tick).map(n=>n.pitch).sort((a,b)=>a-b);
      const degrees=[0,2,4,2];
      const pitch=active.length?active[(p/2+seed)%active.length]:48+song.key+scale[degrees[p/2%4]];
      if(!music.length || p%4 || bar%2)hit(arp,Math.min(84,pitch+12),p,1.6,p%4?.48:.69);
    }
    if(top && (!music.length || bar%4!==2)) {
      const motif=step?[4,2,5,4,1]:[0,4,3,1];
      cfg.accents.forEach((p,i)=>{
        const index=motif[(i+seed)%motif.length]%scale.length;
        const tick=bar*BAR+p*STEP;
        const sounding=chords.filter(n=>n.start<=tick && n.start+n.dur>tick);
        const target=sounding.length ? 60+sounding[index%sounding.length].pitch%12 : 60+song.key+scale[index];
        if((!drop||p<11) && (!sounding.length || i%2===bar%2))hit(top,target+(fill&&i===2?12:0),p,step?1.3:1.75,.65-i*.04);
      });
    }
  }
  for(const t of [kit,sub,top])t?.notes.sort((a,b)=>a.start-b.start);
  // Existing linked loops must never overwrite the new fills.
  for(const l of song.loops??[])l.tracks??=source.tracks.map(t=>t.id);
  return song;
}
