"""Short, level-independent instrument auditions. Only the final take is exported."""
import base64
import io
import wave
import zipfile
from pathlib import Path

import numpy as np

from remix_plugin import configure, norm


def profile(audio, rate=44100):
    x = np.asarray(audio, dtype=float)
    if x.shape[1] < 2048 or not np.isfinite(x).all() or np.max(abs(x)) < 1e-5:
        raise ValueError('Need an audible reference or patch')
    x = x / np.max(abs(x))
    # Average channel energies so wide patches survive phase cancellation.
    frames = np.lib.stride_tricks.sliding_window_view(x, 2048, axis=1)[:, ::512]
    power = np.mean(abs(np.fft.rfft(frames * np.hanning(2048)))**2, axis=0)
    rms = np.sqrt(power.sum(axis=1))
    active = rms > rms.max() * .04
    spectrum = power[active].mean(axis=0)
    bands = np.histogram(np.fft.rfftfreq(2048, 1/rate), bins=np.geomspace(65, 15500, 18), weights=spectrum)[0]
    bands = np.sqrt(bands / max(bands.sum(), 1e-12))
    width = np.sqrt(np.mean((x[0]-x[-1])**2) / (4*np.mean(x*x)))
    env = rms[active] / rms.max()
    rise = np.percentile(np.maximum(0, np.diff(rms, prepend=0)), 95)/rms.max()
    flatness = np.exp(np.mean(np.log(spectrum+1e-15)))/max(spectrum.mean(), 1e-15)
    return np.r_[bands, width*.65, np.mean(env)*.5, rise, flatness**.25]


def shortlist(path, style):
    prefix = 'ld' if style == 'nine' else 'pl'
    factory = sorted(p.stem for p in (path.parent/'Presets').rglob('*.SerumPreset')
                     if norm(p.stem).startswith(prefix))
    banks = []
    for bank in sorted((Path(__file__).resolve().parents[1]/'Serum banks').glob('*.zip')):
        try:
            with zipfile.ZipFile(bank) as z:
                names = [Path(p).stem for p in z.namelist() if p.lower().endswith('.serumpreset')
                         and norm(Path(p).stem).startswith((prefix, 'lead' if prefix=='ld' else 'pluck'))]
                if names:
                    banks.append(names[len(names)//2])
        except zipfile.BadZipFile:
            continue
    return banks[:2] + [factory[i] for i in range(0,len(factory),max(1,len(factory)//5))][:5]


def optimize(plugin, path, data, events):
    with wave.open(io.BytesIO(base64.b64decode(data['target'],validate=True))) as w:
        if (w.getnchannels(),w.getsampwidth(),w.getframerate()) != (2,2,44100):
            raise ValueError('Expected stereo 44.1 kHz reference')
        ref = np.frombuffer(w.readframes(44100*5),dtype='<i2').reshape(-1,2).T/32768
    target = profile(ref)
    length = min(3., float(data['duration'])-events[0][1])
    phrase = [(msg,t-events[0][1]) for msg,t in events if t-events[0][1]<length]
    # Restore only the parameters touched by the previous trial. A new plugin
    # instance per take can be very slow, and untouched parameters may be read-only.
    defaults = {p.name:p.raw_value for p in plugin._parameters if p.name.startswith(('A ', 'B ', 'C ', 'Env 1 ', 'Filter 1 '))}
    tried = []
    def restore():
        for param in plugin._parameters:
            if param.name not in defaults:continue
            value=defaults[param.name]
            if abs(param.raw_value-value)>1e-6:
                param.raw_value=value
    def trial(preset, controls):
        restore()
        candidate = dict(data,preset=preset,controls=controls)
        configure(plugin,path,candidate)
        audio = plugin(phrase,duration=length,sample_rate=44100,num_channels=2,reset=True)
        score = float(np.linalg.norm(profile(audio)-target))
        tried.append((score,preset,controls))

    initial = data.get('preset','')
    fixed = data.get('controls',{})
    candidates = [initial]
    if not data.get('lockPreset'):
        candidates += shortlist(path,data.get('style'))
    for preset in dict.fromkeys(candidates):
        try:
            trial(preset,fixed)
        except (ValueError,RuntimeError,OSError):
            continue
    if not tried:
        raise ValueError('No playable candidates')
    best = min(tried,key=lambda t:t[0])
    for changes in [dict(cutoff=46,detune=9),dict(cutoff=78,drive=12),
                    dict(attack=12,release=29),dict(detune=24,width=86,release=42)]:
        controls = {**changes,**fixed}
        if controls!=fixed:
            try:
                trial(best[1],controls)
            except (ValueError,RuntimeError):
                continue
    restore()
    score,preset,controls = min(tried,key=lambda t:t[0])
    return dict(data,preset=preset,controls=controls), (
        f'{len(tried)} auditions · distance {tried[0][0]:.3f} → {score:.3f}')
