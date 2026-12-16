import type { AudioEngine } from '../audio/engine';
export async function host(data:object,signal?:AbortSignal) {
  if(location.protocol==='file:')throw Error('Open the local studio with npm run dev for native plugins and tutorial search.');
  const response=await fetch('/__studio',{method:'POST',headers:{'Content-Type':'application/json','X-Beatmaker':'local'},body:JSON.stringify(data),signal});
  if(!response.ok)throw Error(response.status===404?'Start the local studio with npm run dev.':(await response.text()).slice(-350));
  if(response.headers.get('content-type')?.includes('html'))throw Error('This feature requires the local studio server.');
  return response;
}

export function previewPlayer(engine:AudioEngine) {
  let source:AudioBufferSourceNode|undefined;
  const stop=()=>{source?.stop();source=undefined};
  return {stop,async play(buf:AudioBuffer){
    stop();
    const ctx=await engine.unlock();
    source=ctx.createBufferSource();
    source.buffer=buf;
    const volume=ctx.createGain();
    volume.gain.value=.55;
    source.connect(volume).connect(ctx.destination);
    source.start();
  }};
}


