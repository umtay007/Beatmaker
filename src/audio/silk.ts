import { VoiceKit } from './voice';
import type { InstrumentDef } from './instruments';

// Smooth spectra with independent phase for the sides. The centre stays in tune
// and the sides thin out above the upper register to avoid beating on high keys.
const tables=new WeakMap<BaseAudioContext,Map<string,PeriodicWave>>();
function table(ctx:BaseAudioContext,kind:string,side:number){
  let bank=tables.get(ctx);
  if(!bank)tables.set(ctx,bank=new Map());
  const id=kind+side, cached=bank.get(id);
  if(cached)return cached;
  const real=new Float32Array(49),imag=new Float32Array(49);
  for(let k=1;k<49;k++){
    const profile=kind==='keys'?[1,.31,.21,.05,.08,.03,.012]:kind==='glass'?[1,.21,.09,.26,.045,.16,.02,.009]:null;
    const amp=profile?(profile[k-1]??0):Math.exp(-k/19)*(k%2?1:.73)/Math.pow(k,kind==='air'?1.38:1.13);
    const phase=k*k*(.49+.13*side)+side*1.65;
    real[k]=Math.sin(phase)*amp;
    imag[k]=Math.cos(phase)*amp;
  }
  const wave=ctx.createPeriodicWave(real,imag);
  bank.set(id,wave);
  return wave;
}

function patch(id:string,label:string,kind:'air'|'lead'|'glass'|'keys'):InstrumentDef{
  const pad=kind==='air',lead=kind==='lead',glass=kind==='glass';
  return {id,label,group:pad?'Pad':lead?'Lead':glass?'Pluck':'Keys',octave:4,build(ctx,out,a){
    const v=new VoiceKit(ctx,out,a,pad?.23:glass?.095:.13);
    const t=a.time;
    const softness=Math.min(1,560/v.f);
    const peak=(lead?.39:pad?.28:.46)*a.vel*(.69+.31*softness);
    const attack=pad?.09:lead?.017:.004;
    for(const side of [-1,0,1]){
      const cents=side*(pad?6.4:lead?4.7:2.9)*(.56+.44*softness);
      const osc=v.osc('sine',1,cents,table(ctx,kind,side));
      const lp=v.filter('lowpass',1000,.43);
      const bright=Math.min(7500,Math.max(1100,v.f*(pad?5:lead?8:13))*(.57+.53*a.vel));
      lp.frequency.setValueAtTime(bright*.64,t);
      lp.frequency.exponentialRampToValueAtTime(bright,t+attack*1.35);
      lp.frequency.setTargetAtTime(Math.max(450,v.f*(pad?2.8:lead?3.6:1.4)),t+attack*1.4,pad?.73:lead?.29:.102);
      osc.detune.setValueAtTime(cents+(glass?9:side*3),t);
      osc.detune.setTargetAtTime(cents,t+.002,.028);
      v.lfo(osc.detune,(lead?4.7:.67)+side*.13,lead?4.5:1.65,.16);
      const amp=v.gain(0);
      v.adsr(amp.gain,attack,glass?.118:pad?.65:.35,glass?.028:lead?.64:pad?.81:.19,peak*(side?.34:.72));
      osc.connect(lp).connect(amp).connect(side?v.panned(side*.68):v.rel);
    }
    if(glass||kind==='keys'){
      const hammer=v.gain(0);
      v.adsr(hammer.gain,.002,.047,0,peak*.27*a.vel);
      v.osc('sine',glass?2.006:3.013).connect(hammer).connect(v.rel);
    }
    return v.finish();
  }};
}
export const SILK=[patch('velvet','Velvet keys','keys'),patch('haze','Haze pad','air'),patch('prism','Prism pluck','glass'),patch('bloom','Bloom lead','lead')];


/** Crossfade two phase-aligned spectra, then let a short FM attack decay into the body. */
function motion(id:string,label:string,mode:'reed'|'chime'|'cloud'):InstrumentDef{
  const pad=mode==='cloud',bell=mode==='chime';
  return {id,label,group:pad?'Pad':bell?'Pluck':'Lead',octave:4,build(ctx,out,a){
    const v=new VoiceKit(ctx,out,a,pad?.32:bell?.18:.09);
    const t=a.time,attack=pad?.13:bell?.003:.021;
    const vel=a.vel, brightness=Math.min(1,800/v.f)*(.35+.65*vel);
    for(const side of [-1,1]){
      const detune=side*(pad?5:bell?1.7:3.3);
      const body=v.osc('sine',1,detune,table(ctx,'keys',side));
      const edge=v.osc('sine',1,detune,table(ctx,bell?'glass':pad?'air':'lead',side));
      const dry=v.gain(.8),wet=v.gain(.2);
      const amount=(pad?.35:bell?.55:.72)*brightness;
      for(const [node,sign] of [[dry,-1],[wet,1]] as const){
        const base=sign===1?0:1;
        node.gain.setValueAtTime(base+sign*amount,t);
        node.gain.setTargetAtTime(base+sign*amount*.34,t+attack,pad?.9:.17);
        v.lfo(node.gain,(pad?.19:.65)+side*.04,sign*amount*.18,.28);
      }
      const lp=v.filter('lowpass',Math.min(9300,Math.max(1300,v.f*9)),.46);
      const env=v.gain(0);
      v.adsr(env.gain,attack,pad?.71:bell?.23:.29,pad?.76:bell?.035:.61,.29*vel);
      if(!pad&&v.f<1800){
        const mod=v.osc('sine',bell?2.991:2,detune);
        const depth=v.gain(0);
        v.adsr(depth.gain,.002,bell?.085:.045,0,v.f*brightness*(bell?1.06:.38));
        mod.connect(depth).connect(body.frequency);
      }
      body.connect(dry).connect(lp);
      edge.connect(wet).connect(lp);
      lp.connect(env).connect(v.panned(side*(pad?.83:.54)));
    }
    return v.finish();
  }};
}
SILK.push(motion('reed','Satin reed','reed'),motion('chime','Opal chime','chime'),motion('cloud','Cloud drift','cloud'));
