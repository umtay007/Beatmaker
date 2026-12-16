"""One short-lived process per request. VST3s are native code, loaded only on explicit request."""
import base64, hashlib, io, json, os, re, sys, wave
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parent))

def inventory():
    roots = [Path(__file__).resolve().parents[1]/'VSTS']
    if os.name == 'nt':
        roots.append(Path(os.environ['CommonProgramFiles'])/'VST3')
    else:
        roots += [Path.home()/'.vst3', Path('/usr/lib/vst3')]
    files = {}
    for root in roots:
        for folder, dirs, names in os.walk(root):
            for name in dirs[:] + names:
                if name.lower().endswith('.vst3'):
                    if name in dirs:
                        dirs.remove(name)
                    file = Path(folder)/name
                    if file.resolve().is_relative_to(root.resolve()):
                        files[hashlib.sha256(str(file).encode()).hexdigest()[:20]] = file
    return files

def tutorial(data):
    import yt_dlp
    q = str(data['query'])[:120].strip()
    link = re.fullmatch(r'[A-Za-z0-9_-]{11}',q)
    opts = dict(quiet=True,no_warnings=True,skip_download=True,socket_timeout=6,retries=0,
                extractor_retries=0,extract_flat=not link,ignoreconfig=True)
    with yt_dlp.YoutubeDL(opts) as yt:
        if not link:
            items=yt.extract_info('ytsearch5:'+q+' beat tutorial FL studio',download=False)['entries']
            return [dict(title=item['title'],id=item['id']) for item in items if item and item.get('id')]
        info=yt.extract_info('https://www.youtube.com/watch?v='+q,download=False)
        captions=''
        for field in ['subtitles','automatic_captions']:
            tracks=info.get(field) or {}
            for tr in tracks.get('en',[]) + tracks.get('en-orig',[]):
                if tr['ext']!='json3': continue
                with yt.urlopen(tr['url']) as r:
                    events=json.loads(r.read(4000000))['events']
                captions=' '.join(s['utf8'] for e in events for s in e.get('segs',[]) if 'utf8' in s)
                if captions: break
            if captions: break
        return dict(title=info['title'],description=(info.get('description') or '')[:4000],captions=captions[:80000])

def run(data):
    action=data['action']
    if action=='watch':
        from tutorial_vision import analyze
        return analyze(data)
    if action=='tutorial': return tutorial(data)
    files=inventory()
    if action=='list':
        return sorted([dict(id=k,name=p.stem,folder=p.parent.name) for k,p in files.items()],key=lambda p:p['name'].lower())
    if action not in ('inspect','render','auto') or data['id'] not in files: raise ValueError('Select a listed VST3')
    import numpy as np
    from remix_plugin import open_plugin,configure
    path=files[data['id']]
    plugin=open_plugin(path)
    if action=='auto':
        if not plugin.is_instrument: raise ValueError('Choose an instrument, not an effect')
        report=[]
    params=plugin._parameters
    if action=='inspect':
        return dict(instrument=plugin.is_instrument,params=[dict(index=i,name=p.name,value=float(p.raw_value),text=p.string_value) for i,p in enumerate(params) if p.name][:4096])
    for key,value in data.get('settings',{}).items():
        if 0<=int(key)<len(params) and 0<=float(value)<=1:
            params[int(key)].raw_value=float(value)
    sr=44100
    if plugin.is_instrument:
        duration=min(360,max(.1,float(data['duration'])))
        events=[]
        for pitch,start,end,vel in data['notes'][:100000]:
            if 0<=pitch<=127 and 0<=start<end<=duration:
                events.extend([(bytes([0x90,int(pitch),max(1,min(127,round(vel*127)))]),start),(bytes([0x80,int(pitch),0]),end)])
        events.sort(key=lambda e:(e[1],e[0][0]))
        if not events: raise ValueError('No MIDI notes in this region')
        if action=='auto':
            if data.get('target') and path.stem.lower().replace(' ','')=='serum2':
                from sound_match import optimize
                data,summary=optimize(plugin,path,data,events)
                report.append(summary)
            report.extend(configure(plugin,path,data))
        audio=plugin(events,duration=duration,sample_rate=sr,num_channels=2)
    else:
        with wave.open(io.BytesIO(base64.b64decode(data['wav']))) as w:
            if w.getnchannels()!=2 or w.getsampwidth()!=2 or w.getframerate()!=sr: raise ValueError('Expected stereo PCM')
            x=np.frombuffer(w.readframes(sr*360),dtype='<i2').reshape(-1,2).T.astype('float32')/32768
        audio=plugin(x,sr)
    if not np.isfinite(audio).all(): raise ValueError('Invalid plugin output')
    peak=float(np.max(abs(audio)))
    if peak<1e-6: raise ValueError('Silent output. Check the plugin installation, patch or license.')
    buf=io.BytesIO()
    with wave.open(buf,'wb') as w:
        w.setparams((2,2,sr,0,'NONE',''))
        w.writeframes((audio.T*(32000/max(1,peak))).astype('<i2').tobytes())
    if action=='auto':
        return dict(wav=base64.b64encode(buf.getvalue()).decode(),report=report,name=plugin.name,
                    choice=dict(controls=data.get('controls',{}),preset=data.get('preset','')))
    return buf.getvalue()

if __name__=='__main__':
    try:
        result=run(json.load(sys.stdin.buffer))
        output=result if isinstance(result,bytes) else json.dumps(result,allow_nan=False).encode()
        sys.stdout.buffer.write(b'\nBEATMAKER_OUT\n'+output)
        sys.stdout.buffer.flush()
    except Exception as e:
        print(str(e)[:600],file=sys.stderr)
        sys.exit(1)

