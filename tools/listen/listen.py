"""Ask a music-listening model about audio: python listen.py job.json out.json

job.json: [{"audio": path, "start": seconds (optional), "dur": seconds (optional), "q": question}, ...]
out.json: the same list with "a": the model's answer.

Model: NVIDIA Music Flamingo (nvidia/music-flamingo-2601-hf), which is licensed for non-commercial research use
only. Loaded 4-bit so it fits beside other things on a 12 GB card. Its answers are a listener's impressions, not
measurements: it can be wrong about exact notes, tempo and key.
"""
import json
import os
import sys
import tempfile

os.environ.setdefault('HF_HOME', os.path.join(os.path.dirname(os.path.abspath(__file__)), 'hf'))
os.environ.setdefault('HF_HUB_OFFLINE', '1')

import soundfile as sf  # noqa: E402
import torch  # noqa: E402
from transformers import AutoProcessor, BitsAndBytesConfig, MusicFlamingoForConditionalGeneration  # noqa: E402

MODEL = 'nvidia/music-flamingo-2601-hf'


def main():
    jobs = json.load(open(sys.argv[1], encoding='utf-8'))
    processor = AutoProcessor.from_pretrained(MODEL)
    model = MusicFlamingoForConditionalGeneration.from_pretrained(
        MODEL, device_map='auto', use_kernels=False, quantization_config=BitsAndBytesConfig(load_in_4bit=True, bnb_4bit_quant_type='nf4', bnb_4bit_compute_dtype=torch.bfloat16)
    )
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
        with torch.no_grad():
            out = model.generate(**inputs, max_new_tokens=int(job.get('max_tokens', 350)), do_sample=False)
        job['a'] = processor.batch_decode(out[:, inputs.input_ids.shape[1]:], skip_special_tokens=True)[0].strip()
        print(f'--- {os.path.basename(job["audio"])} [{job.get("start", 0)}s]: {job["q"][:60]}\n{job["a"]}\n', flush=True)
        json.dump(jobs, open(sys.argv[2], 'w', encoding='utf-8'), indent=1, ensure_ascii=False)


if __name__ == '__main__':
    main()
