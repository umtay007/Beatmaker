"""Notes played through a preset of a VST3 plugin: python vstfit.py <plugin.vst3> <preset> <notes.json> <out.wav>

notes.json is [[pitch, start s, end s, velocity 0..1], ...]. The preset is a .h2p file (u-he synths: written
straight into the plugin's state, see jstate.py) or a .vstpreset. Writes 44.1 kHz stereo from time 0, peaks at
-1 dB. Runs in the --sep folder's Python (pedalboard, numpy, soundfile).
"""
import json
import os
import sys

import numpy as np
import soundfile as sf
from pedalboard import load_plugin

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import jstate  # noqa: E402

SR = 44100


def midi(status, a, b=0):
    return bytes([status, int(a) & 0x7F, int(b) & 0x7F])


def main(plugin_path, preset, notes_path, out):
    notes = json.load(open(notes_path))
    plugin = load_plugin(plugin_path)
    if preset.lower().endswith('.h2p'):
        plugin.raw_state = jstate.with_component(plugin.raw_state, open(preset, 'rb').read())
    else:
        plugin.load_preset(preset)
    events = []
    for pitch, start, end, vel in notes:
        events.append((midi(0x90, pitch, max(1, min(127, round(127 * vel)))), max(0.0, start)))
        events.append((midi(0x80, pitch), max(start + 0.02, end)))
    events.sort(key=lambda e: e[1])
    y = plugin(events, duration=max(e[1] for e in events) + 3.0, sample_rate=SR, num_channels=2, buffer_size=1024, reset=True)
    peak = float(np.abs(y).max())
    if peak < 1e-5:
        sys.exit('The preset played nothing.')
    sf.write(out, (y / peak * 0.89).T.astype(np.float32), SR, subtype='PCM_16')
    print('RESULT', os.path.basename(preset))


if __name__ == '__main__':
    main(*sys.argv[1:5])
