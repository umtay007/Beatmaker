/** Estimate a sustained sample's fundamental from overlapping cycles. */
export function sampleRoot(buf: AudioBuffer,from:number,to:number) {
  const x=buf.getChannelData(0), stride=Math.max(1,Math.floor(buf.sampleRate/8000));
  const sr=buf.sampleRate/stride;
  const estimates:number[]=[];
  for (const pos of [.1,.24,.4,.58]) {
    const start=Math.floor(buf.length*(from+(to-from)*pos));
    const n=Math.min(Math.floor((buf.length*to-start)/stride),Math.round(sr*.14));
    const limit=Math.min(n>>1,Math.floor(sr/27));
    const corr=new Float32Array(limit+1);
    for(let lag=3;lag<=limit;lag++){
      let l=0,r=0,c=0;
      for(let i=0;i<n-lag;i++){
        const a=x[start+i*stride],b=x[start+(i+lag)*stride];
        l+=a*a;r+=b*b;c+=a*b;
      }
      corr[lag]=c/Math.sqrt(l*r+1e-12);
    }
    let best=0;
    for(let i=4;i<limit;i++)if(corr[i]>.7 && corr[i]>corr[best]+.06 && corr[i]>corr[i-1] && corr[i]>=corr[i+1])best=i;
    if(best){
      const l=corr[best-1],m=corr[best],r=corr[best+1];
      const hz=sr/(best+(l-r)/(2*(l-2*m+r)));
      estimates.push(Math.round(69+12*Math.log2(hz/440)));
    }
  }
  return estimates.find(p=>p>=24 && p<=96 && estimates.filter(q=>p===q).length>=2);
}

export function trimSample(buf: AudioBuffer){
  let peak=0,start=buf.length,end=0;
  for(let c=0;c<buf.numberOfChannels;c++){
    const x=buf.getChannelData(c);
    for(const v of x)peak=Math.max(peak,Math.abs(v));
  }
  if(peak<.0001)return;
  for(let c=0;c<buf.numberOfChannels;c++){
    const x=buf.getChannelData(c);
    for(let i=0;i<x.length;i++)if(Math.abs(x[i])>peak*.008){start=Math.min(start,i);end=Math.max(end,i)}
  }
  const lo=Math.max(0,Math.min(.99,(start-buf.sampleRate*.003)/buf.length));
  return {start:lo,end:Math.min(1,Math.max(lo+.01,(end+buf.sampleRate*.02)/buf.length)),gain:Math.min(12,Math.max(-24,Math.round(-20*Math.log10(peak)-1)))};
}
