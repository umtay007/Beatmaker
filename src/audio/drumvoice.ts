import type { DrumModel } from '../core/types';
import { fft } from './fft';

// Each row describes the RMS energy of broad frequency bands at one point
// in a hit's decay. No waveform, spectral phases or recorded slices are kept.
export const edges = [30,145,250,380,560,800,1100,1500,2100,3000,4400,6500,8100,10000,12500,16000,20000];
export const times = [0,.006,.012,.02,.032,.048,.07,.10,.14,.19,.26,.36,.5];
const cache = new WeakMap<DrumModel, Map<number,AudioBuffer>>();

export function drumSound(model: DrumModel, sr: number) {
  let rates = cache.get(model);
  if (!rates) cache.set(model,rates=new Map());
  const found = rates.get(sr);
  if (found) return found;
  const size = sr>32000 ? 1024 : 512;
  const hop = size/4;
  const length = Math.ceil(sr*times[model.bands.length-1]);
  const buf = new AudioBuffer({numberOfChannels:1,length,sampleRate:sr});
  const x=buf.getChannelData(0);
  const re=new Float64Array(size), im=new Float64Array(size);
  const bins=edges.map(f=>Math.min(size/2,Math.max(1,Math.ceil(f*size/sr))));
  let seed=451;
  // Overlap independent noise grains with a Hann window. Each grain is
  // synthesized from the patch controls using fresh phase for every bin.
  for (let i=-hop; i<length+hop; i+=hop) {
    re.fill(0); im.fill(0);
    const t=Math.max(0,i/sr);
    let j=1;
    while(j<model.bands.length-1 && times[j]<t) j++;
    const u=Math.min(1,(t-times[j-1])/(times[j]-times[j-1]));
    for (let b=model.sweep ? 1 : 0;b<bins.length-1;b++) {
      const level=model.bands[j-1][b]*(1-u)+model.bands[j][b]*u;
      const amp=level/Math.sqrt(3*Math.max(1,bins[b+1]-bins[b]));
      for(let k=bins[b];k<bins[b+1];k++) {
        seed=(Math.imul(seed,1664525)+1013904223)>>>0;
        const phase=seed*2*Math.PI/4294967296;
        re[k]=re[size-k]=amp*Math.cos(phase);
        im[k]=amp*Math.sin(phase);
        im[size-k]=-im[k];
      }
    }
    fft(re,im);
    for(let k=0;k<size;k++) {
      const index=i+k-size/2;
      if(index>=0 && index<length) x[index]+=re[k]*(.5-.5*Math.cos(2*Math.PI*k/size));
    }
  }
  let phase=0, j=1;
  for(let i=0;i<length;i++) {
    const t=i/sr;
    if(model.sweep) {
      while(j<model.sweep.length-1 && times[j]<t) j++;
      const u=(t-times[j-1])/(times[j]-times[j-1]);
      phase+=2*Math.PI*(model.sweep[j-1]*(1-u)+model.sweep[j]*u)/sr;
      x[i]+=Math.SQRT2*Math.sin(phase)*(model.bands[j-1][0]*(1-u)+model.bands[j][0]*u);
    }
    // Leave room for the track fader to match mastered references.
    x[i]*=3*Math.min(1,t/.0007,(length-i)/(.009*sr));
  }
  rates.set(sr,buf);
  return buf;
}
