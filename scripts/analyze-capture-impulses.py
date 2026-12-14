"""Compare impulse positions in two local Song Maker PCM16 WAV files."""

import argparse
from array import array
import json
import math
from pathlib import Path
import statistics
import sys
import wave


def peaks(path, channel, threshold):
    """Select the loudest frame in each pulse, merging gaps of up to 5 ms."""
    positions = []
    peak = strength = last = None
    with wave.open(str(path), "rb") as wav:
        rate, channels, frames = wav.getframerate(), wav.getnchannels(), wav.getnframes()
        if wav.getsampwidth() != 2 or not 1 <= channel <= channels:
            raise ValueError(f"{path.name}: use PCM16 and select an existing channel")
        if not 8_000 <= rate <= 192_000 or not 0 < frames <= rate * 60:
            raise ValueError(f"{path.name}: use a nonempty WAV of at most 60 s (8–192 kHz)")
        guard = round(rate * 0.005)
        limit = math.ceil(threshold * 32768)
        for begin in range(0, frames, 16384):
            count = min(16384, frames - begin)
            chunk = wav.readframes(count)
            if len(chunk) != count * channels * 2:
                raise ValueError(f"{path.name}: truncated WAV")
            data = array("h", chunk)
            if sys.byteorder != "little":
                data.byteswap()
            for offset, sample in enumerate(data[channel - 1::channels]):
                level = abs(sample)
                if level >= 32767:
                    raise ValueError(f"{path.name}: clipping on channel {channel}")
                if level < limit:
                    continue
                frame = begin + offset
                if last is None or frame - last > guard:
                    if peak is not None:
                        positions.append(peak)
                    peak, strength = frame, level
                elif level > strength:
                    peak, strength = frame, level
                last = frame
        if peak is not None:
            positions.append(peak)
    return rate, positions


def compare(args):
    sr, reference = peaks(args.reference, args.reference_channel, args.reference_threshold)
    cr, capture = peaks(args.capture, args.capture_channel, args.capture_threshold)
    if sr != cr:
        raise ValueError(f"sample rates differ ({sr} and {cr} Hz); no implicit resampling")
    if len(reference) != len(capture) or not 3 <= len(reference) <= 100:
        raise ValueError("use 3 to 100 matching impulses; extra or missing peaks make pairing ambiguous")
    gaps = [b - a for a, b in zip(reference, reference[1:])]
    # Compare against the actual limit: even one frame is too much at zero tolerance.
    spread_limit = sr * args.max_spread_ms / 1000
    if min(gaps) < sr * 0.05 or max(gaps) - min(gaps) <= 2 * spread_limit:
        raise ValueError("space impulses at least 50 ms apart and use a non-periodic pattern")
    origin = args.capture_start_frame if args.capture_start_frame is not None else 0
    shifts = [b + origin - a for a, b in zip(reference, capture)]
    if max(shifts) - min(shifts) > spread_limit:
        raise ValueError("pulse offsets disagree; check pairing, punch window, and clock drift")
    median = statistics.median(shifts)
    return {
        "scope": "file-alignment" if args.capture_start_frame is None else "placement-adjusted",
        "sample_rate_hz": sr,
        "reference_channel": args.reference_channel,
        "capture_channel": args.capture_channel,
        "capture_start_frame": args.capture_start_frame,
        "median_shift_frames": median,
        "median_shift_ms": median * 1000 / sr,
        "spread_frames": max(shifts) - min(shifts),
        "pairs": [{"reference": a, "capture": b, "shift": s} for a, b, s in zip(reference, capture, shifts)],
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("reference", type=Path)
    parser.add_argument("capture", type=Path)
    parser.add_argument("--reference-channel", type=int, default=1, help="1-based channel in reference")
    parser.add_argument("--capture-channel", type=int, default=1, help="1-based channel in capture")
    parser.add_argument("--reference-threshold", type=float, default=0.25, help="reference pulse threshold (0–1)")
    parser.add_argument("--capture-threshold", type=float, default=0.1, help="capture pulse threshold (0–1)")
    parser.add_argument("--max-spread-ms", type=float, default=2.0, help="largest accepted spread of offsets (0–20 ms)")
    parser.add_argument("--capture-start-frame", type=int, help="known capture start on the reference timeline")
    args = parser.parse_args()
    if not (0 < args.reference_threshold < 1 and 0 < args.capture_threshold < 1 and 0 <= args.max_spread_ms <= 20):
        parser.error("thresholds must be between 0 and 1 and max spread between 0 and 20 ms")
    try:
        report = compare(args)
    except (OSError, EOFError, ValueError, wave.Error) as error:
        parser.error(str(error))
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
