"""Read a melodic stem as held chord notes on sounds measured from it: python resynth.py other.wav out.json grid.json

Runs in the --sep folder's Python (torch; CUDA when there is one). grid.json is the song's 8th-note lines as
seconds into the recording.

1. Which pitches sound when. The stem's spectrogram is modelled as notes of one harmonic sound:
   V[band, t] ~ sum over pitches p and harmonics h of a[h] * H[p, t] * B[p, h, band], where B is what a steady
   sine at harmonic h of pitch p looks like. Fitting gives H, how loud each pitch is over time.
2. Notes. A chord part is a few keys held for beats at a time, so H is read on the song's 8th-note grid: a key is
   down through an 8th where it is among the loud pitches for most of it, and neighbouring 8ths join into one
   held note. (Reading H frame by frame instead gives thousands of flickering notes that copy the spectrogram and
   sound like nothing a person played.) Each note's level is then read off the stem itself, at its fundamental.
3. The sound, measured on the long notes themselves: the level of each overtone against the fundamental (leaving
   out overtones that land on another key of the same chord), how fast a note starts, how it holds, and how much
   it beats (several slightly detuned voices at once, as a pad or a unison synth has).
4. A second layer, where there is one: what sounds from A5 to G7 beyond what the keys' own overtones account for
   (a bright sound doubling the chords two octaves up, say) is read as held notes the same way, with its own
   measured sound.

Nothing of the stem's audio is kept. Writes {"step": seconds per envelope point, "layers": [{"harmonics":
[amplitude of each harmonic, the first is 1], "envelope": [a note's level from its start], "attack": seconds a
note takes to start, "unison": cents between the outermost of the detuned voices (0 = one voice), "gain": the
amplitude of its loudest notes in the recording, "notes": [[pitch, start s, end s, level 0..1 beside those]]}]}:
the chords first, then the layer above them if there is one.
"""
import json
import sys

import numpy as np
import scipy.signal as ss
import torch

SR, N, HOP, F_LO, PER_OCT, NB = 22050, 2048, 512, 40.0, 24, 192
LOW, HIGH = 36, 96  # pitches modelled (C2..C7)
KEYS = (40, 80)  # where a chord part sits: above are overtones and leads
LOW_KEY, LOW_HELD = 55, 3  # under G3 a key counts only if held for three 8ths: the bass and kick leave short blobs down there
ABOVE = (81, 103)  # where a layer above the keys is looked for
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
    return (torch.nn.functional.softplus(h_raw) * scale).detach().cpu().numpy(), pitches


def per_eighth(A, grid, frame_time):
    """The usual level of each row of A[row, frame] through each 8th of the grid: [row, 8th]."""
    L = np.zeros((A.shape[0], len(grid) - 1))
    for c in range(len(grid) - 1):
        # (the first sixth of an 8th is the change from the chord before)
        a, b = np.searchsorted(frame_time, grid[c] + 0.15 * (grid[c + 1] - grid[c])), np.searchsorted(frame_time, grid[c + 1])
        if b > a:
            L[:, c] = np.median(A[:, a:b], 1)
    return L


def chords(L, P, grid):
    """Held notes [pitch, start s, end s, level] from the levels L[pitch, 8th] of the pitches P, on the grid's lines."""
    cells = L.shape[1]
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
            if p < LOW_KEY and e - s < LOW_HELD:
                continue
            notes.append([int(p), round(float(grid[s]), 4), round(float(grid[e]), 4), float(level)])
    notes.sort(key=lambda n: (n[1], n[0]))
    return notes


def relevel(x, notes):
    """Each note's amplitude read off the stem itself: the power within 60 cents of its fundamental while it sounds.
    (The fit's own levels ran 5 dB high for the low keys of a song whose bass had bled into this stem: the fit
    spreads a pitch's level over every overtone it models.)"""
    amps = []
    for p, s, e, _ in notes:
        seg = x[int((s + 0.03) * SR):int(e * SR)]
        if len(seg) < 256:
            amps.append(0.0)
            continue
        w = np.hanning(len(seg))
        M = 1 << int(np.ceil(np.log2(max(len(seg), 1 << 14))))
        m = np.abs(np.fft.rfft(seg * w, M)) ** 2
        f0 = 440 * 2 ** ((p - 69) / 12)
        lo, hi = int(f0 * 2 ** (-60 / 1200) * M / SR), int(f0 * 2 ** (60 / 1200) * M / SR) + 1
        amps.append(float(np.sqrt(2 * m[lo:hi + 1].sum() / (M * (w ** 2).sum()))))
    return amps


def lines(x, pitches, grid):
    """How strong each pitch's own line is through each 8th of the grid (the same measure as relevel): [pitch, 8th]."""
    M, hop = 4096, 1024
    w = np.hanning(M)
    idx = np.arange(M)[None, :] + hop * np.arange(1 + (len(x) - M) // hop)[:, None]
    P = np.abs(np.fft.rfft(x[idx] * w, axis=1)) ** 2  # [frame, bin]
    rows = []
    for p in pitches:
        f0 = 440 * 2 ** ((p - 69) / 12)
        lo, hi = int(f0 * 2 ** (-60 / 1200) * M / SR), int(f0 * 2 ** (60 / 1200) * M / SR) + 1
        rows.append(np.sqrt(2 * P[:, lo:hi + 1].sum(1) / (M * (w ** 2).sum())))
    return per_eighth(np.array(rows), grid, (np.arange(P.shape[0]) * hop + M / 2) / SR)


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
        # A partial's strength is all the power within 40 cents of it, not its tallest bin: detuned voices beat four
        # times as fast at the fourth overtone as at the fundamental and smear it over many bins, so the tallest bin
        # read an overtone as loud as the fundamental 10 dB too low.
        m = m ** 2
        span = lambda f, lo, hi: m[int(f * 2 ** (lo / 1200) * (1 << 16) / SR):int(f * 2 ** (hi / 1200) * (1 << 16) / SR) + 1]
        peak = lambda f: float(np.sqrt(span(f, -40, 40).sum()))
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
            beside = np.median(np.concatenate([span(f, -125, -55), span(f, 55, 125)])) * len(span(f, -40, 40))
            ratios[h - 1].append(peak(f) / (base + 1e-12) if peak(f) ** 2 > 4 * beside else 0.0)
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
    # beating under an eighth of the level, or voices under 4 cents apart, is a steady single voice
    unison = float(np.median(spreads)) if beats and np.median(beats) >= 0.125 else 0.0
    unison = unison if unison >= 4 else 0.0
    return harmonics, float(np.clip(np.median(attacks), 0.005, 0.5)), float(np.clip(np.median(holds), -12, 0)), round(min(unison, 40.0), 1)


def layer(x, notes, amps):
    """A layer for the app: its notes with levels beside its loudest notes', and the sound measured on them."""
    top = np.percentile(amps, 95) + 1e-12
    notes = [[p, s, e, round(float(np.clip(a / top, 0.15, 1.0)), 3)] for (p, s, e, _), a in zip(notes, amps)]
    harmonics, attack, hold, unison = sound(x, notes)
    step = 0.01
    t = np.arange(int(6 / step)) * step + step
    envelope = np.minimum(1, t / attack) * 10 ** (hold * t / 20)
    return {'harmonics': harmonics, 'envelope': [round(float(v), 4) for v in envelope], 'attack': round(attack, 4), 'unison': unison, 'gain': round(float(top), 6), 'notes': notes}, top


def main():
    import librosa
    x, _ = librosa.load(sys.argv[1], sr=SR, mono=True)
    device = 'cuda' if torch.cuda.is_available() else 'cpu'
    H, pitches = fit(spectrogram(x), device, 800 if device == 'cuda' else 300)
    frame_time = (np.arange(H.shape[1]) * HOP + N / 2) / SR
    grid = np.array([g for g in json.load(open(sys.argv[3])) if 0 <= g < frame_time[-1]])
    keys = (pitches >= KEYS[0]) & (pitches <= KEYS[1])
    notes = chords(per_eighth(np.sqrt(H)[keys], grid, frame_time), pitches[keys], grid)
    if len(notes) < 8:
        print('RESULT too few notes')
        json.dump({'layers': []}, open(sys.argv[2], 'w'))
        return
    amps = relevel(x, notes)
    pad, top = layer(x, notes, amps)
    layers = [pad]
    # Above the keys: each pitch's line through each 8th, less what the held keys' own overtones put there. What is
    # left counts as a layer of its own only if it is most of what sounds up there (three times the power the keys'
    # overtones account for), and only as notes that double a held key one, two or three octaves up for at least a
    # quarter note: anything looser reads the leftovers of a separation as hundreds of short notes.
    above = np.arange(ABOVE[0], ABOVE[1] + 1)
    A2 = lines(x, above, grid) ** 2
    heard = A2.sum()
    doubled = np.zeros(A2.shape, bool)
    for (p, s, e, _), amp in zip(notes, amps):
        cells = slice(np.searchsorted(grid, s), np.searchsorted(grid, e))
        for h, a in enumerate(pad['harmonics']):
            q = p + 12 * np.log2(h + 1)
            if h and a and abs(q - round(q)) < 0.3 and ABOVE[0] <= round(q) <= ABOVE[1]:
                A2[int(round(q)) - ABOVE[0], cells] -= (a * amp) ** 2
        for q in (p + 12, p + 24, p + 36):
            if ABOVE[0] <= q <= ABOVE[1]:
                doubled[q - ABOVE[0], cells] = True
    A2 = np.maximum(A2, 0)
    if A2.sum() >= 0.75 * heard:
        high = [n for n in chords(np.sqrt(A2 * doubled), above, grid) if n[2] - n[1] >= 2 * np.median(np.diff(grid)) - 1e-6]
        if len(high) >= 16:
            upper, top2 = layer(x, high, relevel(x, high))
            # worth a sound of its own only if it is within 14 dB of the chords
            if top2 >= 0.2 * top:
                layers.append(upper)
    json.dump({'step': 0.01, 'layers': layers}, open(sys.argv[2], 'w'))
    print('RESULT', ' + '.join(f"{len(l['notes'])} notes (attack {l['attack']} s, unison {l['unison']} cents, harmonics {l['harmonics'][:8]})" for l in layers))


if __name__ == '__main__':
    main()
