"""Read a melodic stem as held chord notes on a sound measured from it: python resynth.py other.wav out.json grid.json

Runs in the --sep folder's Python (torch; CUDA when there is one). grid.json is the song's 8th-note lines as
seconds into the recording.

1. Which pitches sound when. The stem's spectrogram is modelled as notes of one harmonic sound:
   V[band, t] ~ sum over pitches p and harmonics h of a[h] * H[p, t] * B[p, h, band], where B is what a steady
   sine at harmonic h of pitch p looks like. Fitting gives H, how loud each pitch is over time.
2. Notes. A chord part is a few keys held for beats at a time, so H is read on the song's 8th-note grid: a key is
   down through an 8th where it is among the loud pitches for most of it, and neighbouring 8ths join into one
   held note. (Reading H frame by frame instead gives thousands of flickering notes that copy the spectrogram and
   sound like nothing a person played.)
3. The sound, measured on the long notes themselves: the level of each overtone against the fundamental (leaving
   out overtones that land on another key of the same chord), how fast a note starts, how it holds, and how much
   it beats (several slightly detuned voices at once, as a pad or a unison synth has).

Nothing of the stem's audio is kept. Writes {"step": seconds per envelope point, "harmonics": [amplitude of each
harmonic, the first is 1], "envelope": [a note's level from its start], "attack": seconds a note takes to start,
"unison": cents between the outermost of the detuned voices (0 = one voice), "notes": [[pitch, start s, end s,
level 0..1]]}.
"""
import json
import sys

import numpy as np
import scipy.signal as ss
import torch

SR, N, HOP, F_LO, PER_OCT, NB = 22050, 2048, 512, 40.0, 24, 192
LOW, HIGH = 36, 96  # pitches modelled (C2..C7)
KEYS = (55, 80)  # where a chord part sits: below is the bass and its bleed, above are overtones and leads
NHARM = 16
# a key is down through an 8th where its level reaches this much of that 8th's loudest key and of the song's loud 8ths
REL, GLOB, MAX_KEYS = 0.3, 0.12, 6
WIN = 0.5 - 0.5 * np.cos(2 * np.pi * np.arange(N) / (N - 1))


def bands_of(power):
    f = F_LO * 2 ** (np.arange(NB) / PER_OCT) * N / SR
    k = np.floor(f).astype(int)
    w = f - k
    a, b = power[..., k], power[..., np.minimum(k + 1, N // 2)]
    return np.maximum(a, b) * 0.5 + (a * (1 - w) + b * w) * 0.5


def spectrogram(x):
    n = 1 + (len(x) - N) // HOP
    idx = np.arange(N)[None, :] + HOP * np.arange(n)[:, None]
    return bands_of(np.abs(np.fft.rfft(x[idx] * WIN, axis=1)) ** 2)


def basis(pitches):
    """What each harmonic of each pitch looks like: a sine a little spread in pitch (chorus, vibrato)."""
    out = np.zeros((len(pitches), NHARM, NB), np.float32)
    t = np.arange(N) / SR
    for i, p in enumerate(pitches):
        f0 = 440 * 2 ** ((p - 69) / 12)
        for h in range(NHARM):
            f = f0 * (h + 1)
            if f > SR / 2 * 0.95:
                break
            acc = 0
            for k, cents in enumerate((-20, -10, 0, 10, 20)):
                acc = acc + bands_of(np.abs(np.fft.rfft(np.cos(2 * np.pi * f * 2 ** (cents / 1200) * t + 1.3 * k) * WIN)) ** 2)
            out[i, h] = acc / 5
    return out


def fit(V, device, iters=800):
    """Each pitch's power over time (and the overtone recipe that goes with it, which is not used further)."""
    pitches = np.arange(LOW, HIGH + 1)
    ref = V.max()
    B = torch.tensor(basis(pitches), device=device) / ref
    Vt = torch.tensor((V / ref).T.astype(np.float32), device=device)
    scale = float(Vt.max() / B[:, 0].max())
    a_raw = torch.zeros(NHARM, device=device, requires_grad=True)
    h_raw = torch.full((len(pitches), V.shape[0]), -4.0, device=device, requires_grad=True)
    opt = torch.optim.Adam([{'params': [h_raw], 'lr': 0.08}, {'params': [a_raw], 'lr': 0.03}])
    for _ in range(iters):
        a = torch.exp(a_raw - a_raw[0])
        H = torch.nn.functional.softplus(h_raw)
        Vh = torch.einsum('h,phb->pb', a, B).T @ (H * scale)
        root = (H + 1e-6) ** 0.5
        # the spectra compared compressed (quiet partials count), few pitches at once, and steady from frame to frame
        loss = ((Vt + 1e-7) ** 0.3 - (Vh + 1e-7) ** 0.3).pow(2).mean() + 0.2 * root.mean() + 0.05 * (root[:, 1:] - root[:, :-1]).abs().mean()
        opt.zero_grad()
        loss.backward()
        opt.step()
    return (torch.nn.functional.softplus(h_raw) * scale).detach().cpu().numpy() * ref, pitches


def chords(A, pitches, grid):
    """Held notes [pitch, start s, end s, level 0..1] from the amplitudes A[pitch, frame], on the grid's lines."""
    frame_time = (np.arange(A.shape[1]) * HOP + N / 2) / SR
    grid = np.array([g for g in grid if 0 <= g < frame_time[-1]])
    cells = len(grid) - 1
    keys = (pitches >= KEYS[0]) & (pitches <= KEYS[1])
    P, Ak = pitches[keys], A[keys]
    L = np.zeros((len(P), cells))
    for c in range(cells):
        # (the first sixth of an 8th is the change from the chord before)
        a, b = np.searchsorted(frame_time, grid[c] + 0.15 * (grid[c + 1] - grid[c])), np.searchsorted(frame_time, grid[c + 1])
        if b > a:
            L[:, c] = np.median(Ak[:, a:b], 1)
    top = np.percentile(L.max(0), 95)
    down = L >= np.maximum(REL * L.max(0)[None, :], GLOB * top)
    for c in range(cells):
        idx = np.flatnonzero(down[:, c])
        if len(idx) > MAX_KEYS:
            down[idx[np.argsort(L[idx, c])[:-MAX_KEYS]], c] = False
    notes = []
    for i, p in enumerate(P):
        row = down[i].copy()
        for c in range(1, cells - 1):  # one 8th's dip inside a held note is not a new note
            if not row[c] and row[c - 1] and row[c + 1] and L[i, c] >= 0.5 * min(L[i, c - 1], L[i, c + 1]):
                row[c] = True
        edges = np.flatnonzero(np.diff(np.concatenate([[0], row.astype(int), [0]])))
        for s, e in zip(edges[::2], edges[1::2]):
            level = L[i, s:e].mean()
            if e - s < 2 and level < 0.5 * L[:, s].max():
                continue  # a lone 8th that is not among the loudest is flicker
            notes.append([int(p), round(float(grid[s]), 4), round(float(grid[e]), 4), round(float(min(1.0, 0.5 + 0.5 * level / top)), 3)])
    notes.sort(key=lambda n: (n[1], n[0]))
    return notes


def sound(x, notes):
    """The overtones, start, hold and beating of the long notes: (harmonics, attack s, dB held per second, unison cents)."""
    long = [n for n in notes if n[2] - n[1] >= 1.2]
    if len(long) < 6:
        return [1.0, 0.2, 0.1, 0.05], 0.03, 0.0, 0.0
    ratios = [[] for _ in range(NHARM)]
    attacks, holds, spreads, beats = [], [], [], []
    for p, s, e, _ in long:
        f0 = 440 * 2 ** ((p - 69) / 12)
        a, b = int((s + 0.3) * SR), int((e - 0.1) * SR)
        seg = x[a:b]
        m = np.abs(np.fft.rfft(seg * np.hanning(len(seg)), 1 << 16))
        peak = lambda f: m[int(f * 0.985 * (1 << 16) / SR):int(f * 1.015 * (1 << 16) / SR) + 2].max()
        base = peak(f0)
        # the other keys held with it: an overtone within 0.7 semitones of one of their first six partials is theirs too
        others = [q for q, s2, e2, _ in notes if q != p and min(e, e2) - max(s, s2) > 0.3 * (e - s)]
        for h in range(2, NHARM + 1):
            if f0 * h > SR * 0.45:
                break
            mine = p + 12 * np.log2(h)
            if any(abs(mine - (q + 12 * np.log2(k))) < 0.7 for q in others for k in range(1, 7)):
                continue
            # an overtone is there only if it stands 6 dB clear of what lies just beside it (else the "peak" is the
            # top of the noise, and sixteen of those make a bright hiss of a sound)
            f = f0 * h
            beside = np.concatenate([m[int(f * 0.93 * (1 << 16) / SR):int(f * 0.97 * (1 << 16) / SR)], m[int(f * 1.03 * (1 << 16) / SR):int(f * 1.07 * (1 << 16) / SR)]])
            ratios[h - 1].append(peak(f) / (base + 1e-12) if peak(f) > 2 * np.median(beside) else 0.0)
        # the fundamental alone, for how the note starts, holds and beats
        band = ss.sosfiltfilt(ss.butter(4, [f0 * 2 ** (-0.6 / 12), f0 * 2 ** (0.6 / 12)], 'bandpass', fs=SR, output='sos'), x[int(s * SR):int(e * SR)])
        env = ss.sosfiltfilt(ss.butter(2, 25, 'lowpass', fs=SR, output='sos'), np.abs(ss.hilbert(band)))
        body = env[int(0.4 * SR):int(min(e - s - 0.1, 1.5) * SR)]
        if len(body) < 0.5 * SR:
            continue
        reach = np.flatnonzero(env >= 0.8 * np.median(body))
        attacks.append(reach[0] / SR if len(reach) else 0.03)
        third = len(body) // 3
        holds.append(20 * np.log10((np.median(body[-third:]) + 1e-12) / (np.median(body[:third]) + 1e-12)) / (2 * third / SR))
        beats.append(body.std() / (body.mean() + 1e-12))
        d = ss.resample_poly(body / body.mean() - 1, 1, 100)
        spec = np.abs(np.fft.rfft(d * np.hanning(len(d)), 2048))
        fr = np.fft.rfftfreq(2048, 100 / SR)
        rate = fr[(fr > 1.5) & (fr < 30)][np.argmax(spec[(fr > 1.5) & (fr < 30)])]
        spreads.append(1200 * np.log2(1 + rate / f0))
    harmonics = [1.0] + [round(float(np.median(r)), 4) if len(r) >= 5 else 0.0 for r in ratios[1:]]
    # under -32 dB an overtone is a stray reading on a few notes: sixteen of those make a faint ladder the song does not have
    harmonics = [h if h >= 0.025 else 0.0 for h in harmonics]
    while len(harmonics) > 4 and harmonics[-1] == 0:
        harmonics.pop()
    # beating under an eighth of the level is a steady single voice
    unison = float(np.median(spreads)) if beats and np.median(beats) >= 0.125 else 0.0
    return harmonics, float(np.clip(np.median(attacks), 0.005, 0.5)), float(np.clip(np.median(holds), -12, 0)), round(min(unison, 40.0), 1)


def main():
    import librosa
    x, _ = librosa.load(sys.argv[1], sr=SR, mono=True)
    grid = json.load(open(sys.argv[3]))
    device = 'cuda' if torch.cuda.is_available() else 'cpu'
    H, pitches = fit(spectrogram(x), device, 800 if device == 'cuda' else 300)
    notes = chords(np.sqrt(H), pitches, grid)
    if len(notes) < 8:
        print('RESULT too few notes')
        json.dump({'notes': []}, open(sys.argv[2], 'w'))
        return
    harmonics, attack, hold, unison = sound(x, notes)
    step = 0.01
    t = np.arange(int(6 / step)) * step + step
    envelope = np.minimum(1, t / attack) * 10 ** (hold * t / 20)
    json.dump({'step': step, 'harmonics': harmonics, 'envelope': [round(float(v), 4) for v in envelope], 'attack': round(attack, 4), 'unison': unison, 'notes': notes}, open(sys.argv[2], 'w'))
    print('RESULT', len(notes), 'notes; attack', round(attack, 3), 's; unison', unison, 'cents; harmonics', harmonics[:8])


if __name__ == '__main__':
    main()
