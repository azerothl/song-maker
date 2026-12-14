"""Exercise the impulse analyzer through its CLI using generated PCM16 WAVs."""

import json
from pathlib import Path
import struct
import subprocess
import sys
import tempfile
import unittest
import wave


SCRIPT = Path(__file__).with_name("analyze-capture-impulses.py")
PULSES = (4800, 10080, 19680, 30240)


def fixture(path, positions, *, rate=48000, channels=1, channel=1, level=18000):
    frames = [0] * ((max(positions, default=0) + 100) * channels)
    for position in positions:
        frames[position * channels + channel - 1] = level
        frames[(position + 2) * channels + channel - 1] = -level // 2
    with wave.open(str(path), "wb") as wav:
        wav.setparams((channels, 2, rate, 0, "NONE", "not compressed"))
        wav.writeframes(struct.pack(f"<{len(frames)}h", *frames))


class CaptureImpulsesTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.ref = Path(directory.name) / "reference.wav"
        self.cap = Path(directory.name) / "capture.wav"
        fixture(self.ref, PULSES)

    def cli(self, *args):
        return subprocess.run(
            [sys.executable, str(SCRIPT), str(self.ref), str(self.cap), *args],
            text=True, capture_output=True, check=False,
        )

    def assert_rejected(self, message, *args):
        result = self.cli(*args)
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assertIn(message, result.stderr)
        self.assertEqual(result.stdout, "")

    def test_file_alignment_and_channel_selection(self):
        fixture(self.cap, [i + 720 for i in PULSES], channels=2, channel=2)
        result = self.cli("--capture-channel", "2")
        self.assertEqual(result.returncode, 0, result.stderr)
        report = json.loads(result.stdout)
        self.assertEqual(report["scope"], "file-alignment")
        self.assertEqual(report["median_shift_frames"], 720)
        self.assertEqual(report["median_shift_ms"], 15)
        self.assertEqual(report["spread_frames"], 0)
        self.assertEqual([p["shift"] for p in report["pairs"]], [720] * 4)
        self.assert_rejected("extra or missing peaks")

    def test_compares_a_punch_capture_against_its_declared_start(self):
        fixture(self.cap, [i - 3600 + 240 for i in PULSES])
        result = self.cli("--capture-start-frame", "3600")
        self.assertEqual(result.returncode, 0, result.stderr)
        report = json.loads(result.stdout)
        self.assertEqual(report["scope"], "placement-adjusted")
        self.assertEqual(report["median_shift_frames"], 240)
        self.assertEqual(report["median_shift_ms"], 5)

    def test_refuses_loss_drift_or_periodic_patterns(self):
        fixture(self.cap, PULSES[:-1])
        self.assert_rejected("extra or missing peaks")
        fixture(self.cap, [*PULSES[:-1], PULSES[-1] + 240])
        self.assert_rejected("offsets disagree")
        periodic = (4800, 9600, 14400, 19200)
        fixture(self.ref, periodic)
        fixture(self.cap, periodic)
        self.assert_rejected("non-periodic")

    def test_respects_zero_and_fractional_frame_spread_limits(self):
        fixture(self.cap, PULSES)
        exact = self.cli("--max-spread-ms", "0")
        self.assertEqual(exact.returncode, 0, exact.stderr)
        self.assertEqual(json.loads(exact.stdout)["spread_frames"], 0)

        # One frame is about 0.02083 ms at 48 kHz. Rounding up must not qualify it.
        fixture(self.cap, [*PULSES[:-1], PULSES[-1] + 1])
        for tolerance in ("0", "0.015"):
            with self.subTest(tolerance=tolerance):
                self.assert_rejected("offsets disagree", "--max-spread-ms", tolerance)
        allowed = self.cli("--max-spread-ms", "0.021")
        self.assertEqual(allowed.returncode, 0, allowed.stderr)
        self.assertEqual(json.loads(allowed.stdout)["spread_frames"], 1)

    def test_refuses_incompatible_or_clipped_wavs(self):
        fixture(self.cap, PULSES, rate=44100)
        self.assert_rejected("sample rates differ")
        fixture(self.cap, PULSES, level=32767)
        self.assert_rejected("clipping")
        self.assert_rejected("existing channel", "--capture-channel", "3")


if __name__ == "__main__":
    unittest.main()
