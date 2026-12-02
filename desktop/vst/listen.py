"""Ask a music-listening model about audio: python listen.py job.json out.json

job.json: [{"audio": path, "start": seconds (optional), "dur": seconds (optional), "q": question,
"max_tokens": n (optional)}, ...]
out.json: the same list with "a": the model's answer (written after every answer).

For checking a remake by ear when nobody is listening: it describes what a clip sounds like, where a match score
only compares spectra. Its answers are a listener's impressions, not measurements: it can be wrong about exact
notes, tempo and key.

Model: NVIDIA Music Flamingo (nvidia/music-flamingo-2601-hf, 16.5 GB), licensed for non-commercial research use
only. Needs its own Python with torch (CUDA), transformers 5.25 or later, accelerate, bitsandbytes and soundfile,
and HF_HOME set to the folder the model was downloaded into (nothing is fetched here).

It runs 4-bit on the graphics card where 8 GB of it are free (about 7 GB used); otherwise on the processor, which
is many times slower. A card that is nearly full makes the 4-bit run slower than the processor.
"""
import json
import os
import sys
import tempfile
import time

os.environ.setdefault('HF_HUB_OFFLINE', '1')

import soundfile as sf  # noqa: E402
import torch  # noqa: E402
from transformers import AutoProcessor, BitsAndBytesConfig, MusicFlamingoForConditionalGeneration  # noqa: E402

MODEL = 'nvidia/music-flamingo-2601-hf'


def main():
    sys.stdout.reconfigure(encoding='utf-8')
    t0 = time.time()
    jobs = json.load(open(sys.argv[1], encoding='utf-8'))
    processor = AutoProcessor.from_pretrained(MODEL)
    free = torch.cuda.mem_get_info()[0] / 2 ** 30 if torch.cuda.is_available() else 0
    if free >= 8:
        how = dict(device_map='auto', quantization_config=BitsAndBytesConfig(load_in_4bit=True, bnb_4bit_quant_type='nf4', bnb_4bit_compute_dtype=torch.bfloat16))
    else:
        how = dict(device_map='cpu', dtype=torch.bfloat16)
        torch.set_num_threads(max(2, (os.cpu_count() or 4) // 2))  # half the cores: the computer stays usable
    # (use_kernels=False: otherwise transformers fetches compiled code from the Hub at load time)
    model = MusicFlamingoForConditionalGeneration.from_pretrained(MODEL, use_kernels=False, **how)
    print(f'loaded in {time.time() - t0:.0f} s on the {"graphics card" if free >= 8 else "processor"} ({free:.1f} GB of the card free)', flush=True)
    tmp = tempfile.mkdtemp()
    for i, job in enumerate(jobs):
        x, sr = sf.read(job['audio'], always_2d=True)
        a = int(job.get('start', 0) * sr)
        b = a + int(job['dur'] * sr) if job.get('dur') else len(x)
        clip = os.path.join(tmp, f'clip{i}.wav')
        sf.write(clip, x[a:b].mean(1), sr)
        conversation = [{'role': 'user', 'content': [{'type': 'text', 'text': job['q']}, {'type': 'audio', 'path': clip}]}]
        inputs = processor.apply_chat_template(conversation, tokenize=True, add_generation_prompt=True, return_dict=True).to(model.device)
        inputs['input_features'] = inputs['input_features'].to(torch.bfloat16)
        t1 = time.time()
        with torch.no_grad():
            out = model.generate(**inputs, max_new_tokens=int(job.get('max_tokens', 350)), do_sample=False)
        job['a'] = processor.batch_decode(out[:, inputs.input_ids.shape[1]:], skip_special_tokens=True)[0].strip()
        json.dump(jobs, open(sys.argv[2], 'w', encoding='utf-8'), indent=1, ensure_ascii=False)
        print(f'--- {os.path.basename(job["audio"])} from {job.get("start", 0)} s ({time.time() - t1:.0f} s to answer): {job["q"][:60]}', flush=True)
        print(job['a'] + '\n', flush=True)


if __name__ == '__main__':
    main()
