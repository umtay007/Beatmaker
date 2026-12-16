"""Run with tools/sep/venv/Scripts/python.exe tests/test_tutorial_vision.py."""
import sys
import unittest
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tools"))
from tutorial_vision import inspect_frame, roll, scenes
from sound_match import profile


class TutorialTests(unittest.TestCase):
    def test_matching_ignores_gain_and_rejects_silence(self):
        time = np.arange(44100)/44100
        tone = np.tile(np.sin(time*2*np.pi*440), (2,1))
        np.testing.assert_allclose(profile(tone),profile(tone*.12),atol=1e-5)
        self.assertGreater(np.linalg.norm(profile(tone)-profile(tone[:,::2])),.5)
        with self.assertRaises(ValueError):
            profile(tone*0)

    def test_scene_coverage(self):
        import cv2
        import tempfile
        with tempfile.TemporaryDirectory() as folder:
            paths = []
            for i,value in enumerate([0,220,220,220,220,0,0,0]):
                paths.append(Path(folder)/f'{i}.jpg')
                cv2.imwrite(str(paths[-1]), np.full((96,160),value,dtype=np.uint8))
            self.assertEqual(scenes(paths,2),[1,5])

    def test_grid_needs_a_keyboard(self):
        image = np.full((450, 800, 3), 70, dtype=np.uint8)
        labels = [(72, 225, 'C5'), (72, 105, 'C6')]
        image[:, 100::120] = 15
        for i in range(4):
            y = 225 - i * 10
            x = 101 + i * 30
            image[y-4:y+5, x:x+15] = [158, 230, 135]
        self.assertEqual(roll(image, labels), [])
        image[:, 45:92] = 235
        self.assertEqual(roll(image, labels), [
            dict(pitch=60+i, start=96*i, dur=48) for i in range(4)
        ])

    def test_readouts(self):
        def ocr(image, use_cls):
            words = ['SERUM', 'LD - Test', '143.000', 'Cutoff 38%', 'Attack 5ms']
            return [[[[[390,y],[500,y],[500,y+15],[390,y+15]], text, .95]
                     for y,text in enumerate(words, 40)], None]
        f = inspect_frame(np.zeros((450,800,3), dtype=np.uint8), 12, ocr)
        self.assertEqual((f['plugin'],f['preset'],f['bpm']), ('Serum','LD - Test',143))
        self.assertEqual(f['controls'], {'cutoff':38})


if __name__ == '__main__':
    unittest.main()
