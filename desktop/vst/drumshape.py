"""Shape drum recordings to the hits of a drum stem: python drumshape.py drums.wav job.json out.json

job.json: [{"key": any id, "times": [seconds of this drum's hits in the stem], "sample": path of the recording}, ...]
out.json: [{"key": ..., "wav": path of the shaped recording (beside out.json)}, ...]

A recording chosen from a sample pack has its own length and tone: a snare that rings for 300 ms where the song's
clap is over in 80, bright where the song's is thick. Here each recording keeps its own texture, and takes on how
the song's hits are spread over pitch and time: the typical hit of the stem (the median over the harder half of
this drum's hits, so other drums and bleed fall away) is measured in eleven bands, 2.7 ms at a time, and the recording is
turned up or down band by band and moment by moment to follow it (at most +15 and -40 dB: it cannot be made to
ring where it has nothing left). So the mids of a clap may ring on while its highs are cut short, as they do in
the song.

Runs in the --sep folder's Python (numpy, librosa, soundfile).
"""
import json
import os
import sys

import librosa
import numpy as np
import soundfile as sf

NF, HOP = 1024, 128
PRE, LEN = 0.004, 0.5  # seconds of a hit taken before and after its time
EDGES = [0, 150, 250, 400, 630, 1000, 1600, 2500, 4000, 6300, 10000, 1e9]  # band edges, Hz
UP, DOWN = 15.0, -40.0  # most a band is turned up or down, dB


def bands(S, sr):
    """Power of a spectrogram S[bin, frame] in each band: [band, frame]."""
    f = librosa.fft_frequencies(sr=sr, n_fft=NF)
    return np.array([(S[(f >= lo) & (f < hi)] ** 2).sum(0) for lo, hi in zip(EDGES[:-1], EDGES[1:])])


def start_of(x):
    """Where a recording begins: the first sample within 30 dB of its loudest."""
    loud = np.flatnonzero(np.abs(x) > np.abs(x).max() * 0.03)
    return int(loud[0]) if len(loud) else 0


def shape(stem, sr, times, sample):
    n = int((PRE + LEN) * sr)
    hits = [stem[int((t - PRE) * sr):int((t - PRE) * sr) + n] for t in times if int((t - PRE) * sr) >= 0 and int((t - PRE) * sr) + n <= len(stem)]
    if len(hits) < 4:
        return sample
    # The typical hit is taken from the harder half of the hits: they are the drum itself, where the softest may be
    # ghost notes, or another drum read as this one.
    hits.sort(key=lambda h: -float(np.sum(h[:int(0.06 * sr)] ** 2)))
    hits = hits[:max(4, len(hits) // 2)]
    target = np.median([bands(np.abs(librosa.stft(h, n_fft=NF, hop_length=HOP)), sr) for h in hits], 0)
    a = max(0, start_of(sample) - int(PRE * sr))
    s = np.zeros(n, np.float32)
    s[:min(n, len(sample) - a)] = sample[a:a + n]
    X = librosa.stft(s, n_fft=NF, hop_length=HOP)
    own = bands(np.abs(X), sr)
    # both as shares of their own energy over the first 60 ms, so the loudness of the recording is left alone
    head = int(0.06 * sr / HOP)
    target = target / (target[:, :head].sum() + 1e-20)
    own = own / (own[:, :head].sum() + 1e-20)
    # What lies 35 dB under the typical hit's loudest moment is the stem's leftover noise, not the drum: there the
    # recording is faded out instead of being turned up to match it.
    target = np.where(target > target.max() * 10 ** -3.5, target, 0)
    floor = 1e-9
    gain = np.clip(10 * np.log10((target + floor) / (own + floor)), DOWN, UP)
    # Under 250 Hz a drum that is not a kick is only ever turned down: the lows found at a clap's hits are mostly
    # the bass landing with it, and turning the clap's own lows up to match puts a thump under every hit.
    if target[:2].sum() < 0.3 * target.sum():
        gain[:2] = np.minimum(gain[:2], 0)
    gain = np.apply_along_axis(lambda g: np.convolve(np.pad(g, 1, mode='edge'), [0.25, 0.5, 0.25], 'valid'), 1, gain)  # steady from frame to frame
    # from bands to bins: a straight line in dB between band centres, on a scale of octaves
    f = librosa.fft_frequencies(sr=sr, n_fft=NF)
    centres = np.log2([75, 195, 320, 500, 800, 1270, 2000, 3150, 5000, 8000, 14000])
    G = np.array([np.interp(np.log2(np.maximum(f, 30)), centres, gain[:, t]) for t in range(gain.shape[1])]).T
    out = librosa.istft(X * 10 ** (G / 20), n_fft=NF, hop_length=HOP, length=n)
    # stop where it has died away (60 dB under its loudest), with a short fade
    env = np.abs(out)
    alive = np.flatnonzero(env > env.max() * 0.001)
    end = min(n, (int(alive[-1]) if len(alive) else n) + int(0.01 * sr))
    out = out[:end]
    fade = min(len(out), int(0.01 * sr))
    out[-fade:] *= np.linspace(1, 0, fade)
    return out / (np.abs(out).max() + 1e-12) * 0.9


def main():
    stem, sr = librosa.load(sys.argv[1], sr=None, mono=True)
    job = json.load(open(sys.argv[2], encoding='utf-8'))
    out_dir = os.path.dirname(os.path.abspath(sys.argv[3]))
    done = []
    for i, part in enumerate(job):
        sample, _ = librosa.load(part['sample'], sr=sr, mono=True)
        path = os.path.join(out_dir, f'shaped{i}.wav')
        sf.write(path, shape(stem, sr, part['times'], sample).astype(np.float32), sr)
        done.append({'key': part['key'], 'wav': path})
    json.dump(done, open(sys.argv[3], 'w', encoding='utf-8'))
    print('RESULT', len(done), 'recordings shaped')


if __name__ == '__main__':
    main()
