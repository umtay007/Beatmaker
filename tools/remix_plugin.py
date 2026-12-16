"""Offline instrument matching for the local host. Never accept a file path from a tutorial."""
import base64, json, math, os, re, zipfile
from pathlib import Path

def open_plugin(path):
    from pedalboard import load_plugin
    if path.stem.lower().replace(' ','')=='serum2':
        binary=path/'Contents/x86_64-win'/path.name
        return load_plugin(str(binary if binary.is_file() else path),plugin_name='Serum 2')
    return load_plugin(str(path))

def norm(name):
    return re.sub('[^a-z0-9]','',name.lower())

def serum_controls(buf):
    import zstandard,cbor2
    if not buf.startswith(b'XferJson\0'):raise ValueError('Unknown Serum patch format')
    end=17+int.from_bytes(buf[9:17],'little')
    if json.loads(buf[17:end]).get('fileType')!='SerumPreset':raise ValueError('Invalid preset')
    blob=zstandard.ZstdDecompressor().stream_reader(buf[end+8:]).read(8_000_000)
    synth=cbor2.loads(blob)
    def group(name):
        p=synth.get(name,{}).get('plainParams')
        return p if isinstance(p,dict) else {}
    # Serum 2 stores physical parameters, while VST3 automation is normalized.
    # Transfer supported settings only. Wavetables, routing and FX remain native defaults.
    out={}
    for i,ch in enumerate('ABC'):
        p=group('Oscillator'+str(i))
        if not p:continue
        for key,label,fn in [
            ('Unison','Unison',lambda v:(v-1)/15),('Detune','Uni Detune',math.sqrt),
            ('DetuneWid','Uni Width',lambda v:v/100),('Volume','Level',math.sqrt),
            ('Octave','Octave',lambda v:.5+v/8),('Enable','Enable',float)]:
            v=p.get('kParam'+key)
            if isinstance(v,(float,int)):out[ch+' '+label]=fn(max(0,v) if fn==math.sqrt else v)
    env=group('Env0')
    for k in ['Attack','Decay','Release','Sustain']:
        v=env.get('kParam'+k)
        if isinstance(v,(float,int)):out['Env 1 '+k]=v if k=='Sustain' else (max(0,v)/32)**.2
    filt=group('VoiceFilter0')
    for key,name,scale in [('Enable','On',1),('Reso','Res',100),('Freq','Freq',1),('Drive','Drive',100)]:
        if 'kParam'+key in filt:out['Filter 1 '+name]=filt['kParam'+key]/scale
    return out

def find_patch(path,requested,style):
    base=path.parent
    name=norm(requested)
    if name:
        for p in base.rglob('*.vstpreset'):
            if norm(p.stem)==name and p.resolve().is_relative_to(base.resolve()):return p,None
    if norm(path.stem)!='serum2':return None,None
    factory={norm(p.stem):p for p in (base/'Presets').rglob('*') if p.suffix.lower()=='.serumpreset'}
    if name and name in factory:
        p=factory[name]
        return p,serum_controls(p.read_bytes())
    if name:
        for bank in (Path(__file__).resolve().parents[1]/'Serum banks').glob('*.zip'):
            try:
                with zipfile.ZipFile(bank) as z:
                    for entry in z.infolist():
                        p=Path(entry.filename)
                        if p.suffix.lower()=='.serumpreset' and norm(p.stem)==name and entry.file_size<8_000_000:
                            return p,serum_controls(z.read(entry))
            except zipfile.BadZipFile:continue
    p=factory.get(norm('LD - Analog Glow' if style=='nine' else 'PL - Room Shine'))
    return (p,serum_controls(p.read_bytes())) if p else (None,{})

def configure(plugin,path,data):
    requested=str(data.get('preset') or '')[:96]
    patch,values=find_patch(path,requested,data.get('style'))
    report=[]
    if patch and values is None:
        plugin.load_preset(str(patch))
        report.append('VST3 preset '+patch.stem)
    if patch and values is not None:
        match=norm(patch.stem)==norm(requested)
        report.append(('Matched ' if match else 'Substitute ')+patch.stem+' · partial Serum controls')
    if not patch and requested:
        report.append('Preset unavailable, using plugin defaults')
    params={p.name:p for p in plugin._parameters}
    if values is not None:
        if not values:
            values={'A Unison':.2,'A Uni Detune':.2,'Env 1 Release':.36,'Filter 1 On':1,'Filter 1 Freq':.7}
        for key,value in values.items():
            if key in params:params[key].raw_value=min(1,max(0,value))
    aliases={'cutoff':'Filter 1 Freq','resonance':'Filter 1 Res','drive':'Filter 1 Drive',
             'detune':'A Uni Detune','width':'A Uni Width',**{v:'Env 1 '+v.title() for v in ['attack','decay','release','sustain']}}
    for name,val in data.get('controls',{}).items():
        if not isinstance(val,(int,float)) or not 0<=val<=100:continue
        key=aliases.get(name) if norm(path.stem)=='serum2' else None
        if not key:
            matches=[p for p in params if norm(p)==norm(name)]
            if len(matches)==1:key=matches[0]
        if key in params:
            if key.startswith('Filter 1 ') and 'Filter 1 On' in params:params['Filter 1 On'].raw_value=1
            params[key].raw_value=val/100
            report.append(key+' '+str(val)+'%')
        else:report.append('Skipped '+name)
    return report

