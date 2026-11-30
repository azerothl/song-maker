"""Local Bandit v2 inference for Studio. The model and upstream code are installed separately."""

import contextlib
import hashlib
import os
import sys
from pathlib import Path

import numpy as np
import soundfile as sf
import torch
import yaml

RATE = 48000
STEMS = ("speech", "music", "sfx")
WINDOW = 30 * RATE
OVERLAP = 3 * RATE
WEIGHTS_SHA256 = "abcfccf65446752a057f4a302c941479a54b7560ebf8d7bca039d2ea98e64cfc"


def load_separator(runtime):
    upstream = runtime / "upstream"
    sys.path.insert(0, str(upstream))
    from src.models.bandit.bandit import Bandit
    from src.system.inference_handler import StandardTensorChunkedInferenceHandler

    weights = runtime / "checkpoint-multi.ckpt"
    with weights.open("rb") as file:
        if hashlib.file_digest(file, "sha256").hexdigest() != WEIGHTS_SHA256:
            raise ValueError("Bandit v2 checkpoint SHA-256 mismatch")

    device = "cuda" if torch.cuda.is_available() and os.environ.get("SONG_MAKER_BANDIT_DEVICE") != "cpu" else "cpu"
    torch.set_num_threads(min(8, os.cpu_count() or 1))
    torch.set_float32_matmul_precision("high")
    torch.backends.cudnn.allow_tf32 = True

    config = upstream / "configs/models/bandit-mus64.yaml"
    model = Bandit(stems=list(STEMS), fs=RATE, **yaml.safe_load(config.read_text(encoding="utf-8"))["kwargs"])
    checkpoint = torch.load(weights, map_location="cpu", weights_only=True)
    model.load_state_dict({k.removeprefix("model."): v for k, v in checkpoint["state_dict"].items() if k.startswith("model.")}, strict=True)
    del checkpoint
    model = model.to(device).eval()

    free_gib = torch.cuda.mem_get_info()[0] / (1024**3) if device == "cuda" else 0
    batch = 4 if free_gib >= 11 else 2 if free_gib >= 6 else 1
    handler = StandardTensorChunkedInferenceHandler(8.0, 1.0, batch, RATE).to(device)

    def separate(samples):
        audio = torch.from_numpy(samples.T.copy())[None].to(device)
        with torch.inference_mode():
            result = handler(audio, model)["estimates"]
        stems = {stem: result[stem]["audio"][0].T.cpu().numpy() for stem in STEMS}
        if any(s.shape != samples.shape or not np.isfinite(s).all() for s in stems.values()):
            raise ValueError("Bandit v2 returned invalid audio")
        return stems

    return separate


def render(runtime, input_wav, output):
    separate = load_separator(runtime)
    with contextlib.ExitStack() as stack:
        source = stack.enter_context(sf.SoundFile(input_wav))
        if source.samplerate != RATE or source.channels != 2 or not source.frames:
            raise ValueError("Bandit v2 requires a non-empty 48 kHz stereo WAV")
        writers = {
            stem: stack.enter_context(sf.SoundFile(output / f"{stem}-48000.wav", "w", RATE, source.channels, "FLOAT"))
            for stem in STEMS
        }
        step = WINDOW - OVERLAP
        fade = np.linspace(0, 1, OVERLAP, dtype=np.float32)[:, None]
        previous = None
        for start in range(0, source.frames, step):
            source.seek(start)
            samples = source.read(WINDOW, dtype="float32", always_2d=True)
            stems = separate(samples)
            last = start + len(samples) == source.frames
            for stem, audio in stems.items():
                if previous is not None:
                    audio[:OVERLAP] = previous[stem] * (1 - fade) + audio[:OVERLAP] * fade
                writers[stem].write(audio if last else audio[:step])
            if last:
                break
            previous = {stem: audio[step:].copy() for stem, audio in stems.items()}


if __name__ == "__main__":
    render(*map(Path, sys.argv[1:]))
