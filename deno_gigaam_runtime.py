"""CPU transcription with the pinned GigaAM Multilingual-v2 INT8 ONNX release.

Inference follows the MIT-licensed ONNX client packaged by Maksim Popkov.
https://huggingface.co/ai-babai/gigaam-multilingual-v2-onnx/blob/2ba2f3882940b11703320abcbf3163b0247a57ef/multi_client.py

The model's upstream encoder includes Apache-2.0 components attributed to
Xiaomi Corp., Daniel Povey, and Zengwei Yao. See NOTICE in the pinned release.
"""

# MIT License
#
# Copyright (c) 2026 Giga
#
# Permission is hereby granted, free of charge, to any person obtaining a copy
# of this software and associated documentation files (the "Software"), to deal
# in the Software without restriction, including without limitation the rights
# to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
# copies of the Software, and to permit persons to whom the Software is
# furnished to do so, subject to the following conditions:
#
# The above copyright notice and this permission notice shall be included in all
# copies or substantial portions of the Software.
#
# THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
# IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
# FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
# AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
# LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
# OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
# SOFTWARE.

from __future__ import annotations

import hashlib
import json
from pathlib import Path
from stat import S_ISREG
from tempfile import TemporaryDirectory
from threading import Lock


MODEL_KEY = "gigaam_multilingual_v2_onnx"
MODEL_REPO_ID = "ai-babai/gigaam-multilingual-v2-onnx"
MODEL_REVISION = "2ba2f3882940b11703320abcbf3163b0247a57ef"
LANGUAGE_CODES = (
    "auto", "ru", "en", "kk", "ky", "uz", "be", "fr", "es", "ba", "ka",
    "hy", "ro", "tk", "az", "tg", "de", "it", "nl", "pl", "pt", "tt",
)
SAMPLE_RATE = 16_000
_MIN_SAMPLES = 320
_MAX_SAMPLES = 30 * SAMPLE_RATE
_PREFIX = "multilingual_v2_rnnt"
_ENCODER = f"{_PREFIX}_encoder.int8.onnx"
_ADVANCE = f"{_PREFIX}_advance.onnx"
_MEL = f"{_PREFIX}_mel.npz"
_TOKENIZER = f"{_PREFIX}_e2e_tokenizer.model"
# Size and SHA-256 from the pinned release's manifest and SHA256SUMS.
_REQUIRED_ASSETS = {
    "config.json": (3_561, "a5d0b02874ba2956558a43a230b74faa71ae4dc491c26b68caf4f6c3cc862dda"),
    "manifest.json": (2_713, "2a0d9e9b270ad855be1488befd5afc3bded88cc15c6b593609d4402f1989de5b"),
    _ENCODER: (787_823_851, "0c460231ed0d57e2f6251601d5459dd05cf55ab6a50b55ae2de9333f5bf58d3d"),
    _ADVANCE: (23_009_508, "7cba5f1245f9c14d2b9ec70c33d49b83babd864bb6753e8b6031dd4d7f1e80cc"),
    _MEL: (43_014, "8c6fe983296b38324dc41bff809d65dd9199d064f7873936d0b9e71f2e53784d"),
    _TOKENIZER: (54_214, "3b049685e51a893350452f31613b47f4bd7640857f53facdf32266de82df3c0a"),
}
_DEPENDENCY_HELP = (
    "GigaAM needs onnxruntime, sentencepiece, and huggingface_hub in ComfyUI's Python environment. "
    "See the GigaAM section in (Deno) Audio Transcript's help."
)
_ASSET_INSTALL_LOCK = Lock()


def _verified_asset(path: Path, size: int, digest: str) -> bool:
    try:
        info = path.stat()
        if not S_ISREG(info.st_mode) or info.st_size != size:
            return False
        checksum = hashlib.sha256()
        with path.open("rb") as stream:
            for block in iter(lambda: stream.read(1024 * 1024), b""):
                checksum.update(block)
    except FileNotFoundError:
        return False
    return checksum.hexdigest() == digest


def _require_verified(path: Path, name: str, size: int, digest: str) -> Path:
    if not _verified_asset(path, size, digest):
        raise RuntimeError(f"GigaAM asset {name} failed verification for revision {MODEL_REVISION}.")
    return path


def _comfy_model_directories() -> tuple[Path, ...]:
    try:
        import folder_paths
    except ModuleNotFoundError as exc:
        if exc.name != "folder_paths":
            raise
        return ()

    try:
        roots = folder_paths.get_folder_paths("stt")
    except KeyError:
        roots = []
    roots = [*roots, Path(folder_paths.models_dir) / "stt"]
    return tuple(dict.fromkeys((Path(root).expanduser() / MODEL_KEY).resolve() for root in roots))


def _local_assets(directories: tuple[Path, ...]) -> dict[str, Path]:
    partial = {}
    for directory in directories:
        assets = {
            name: directory / name
            for name, (size, digest) in _REQUIRED_ASSETS.items()
            if _verified_asset(directory / name, size, digest)
        }
        if assets.keys() == _REQUIRED_ASSETS.keys():
            return assets
        for name, path in assets.items():
            partial.setdefault(name, path)
    return partial


def _install_asset(directory: Path, name: str, size: int, digest: str) -> Path:
    from huggingface_hub import hf_hub_download

    path = directory / name
    with _ASSET_INSTALL_LOCK:
        if _verified_asset(path, size, digest):
            return path
        if directory.resolve() != directory:
            raise OSError(f"GigaAM install directory redirects outside its configured path: {directory}")
        directory.mkdir(parents=True, exist_ok=True)
        # Stage beside the destination so verification comes before atomic publication.
        with TemporaryDirectory(prefix=".deno-gigaam-", dir=directory) as staging:
            replacement = Path(hf_hub_download(
                MODEL_REPO_ID, name, revision=MODEL_REVISION, local_dir=staging, force_download=True,
            ))
            _require_verified(replacement, name, size, digest)
            if directory.resolve() != directory:
                raise OSError(f"GigaAM install directory changed during download: {directory}")
            if not _verified_asset(path, size, digest):
                replacement.replace(path)
    return path


def _cached_hub_assets(names) -> dict[str, Path]:
    try:
        from huggingface_hub import try_to_load_from_cache
    except ImportError as exc:
        raise RuntimeError(_DEPENDENCY_HELP) from exc

    assets = {}
    for name in names:
        size, digest = _REQUIRED_ASSETS[name]
        cached = try_to_load_from_cache(MODEL_REPO_ID, name, revision=MODEL_REVISION)
        if isinstance(cached, str) and _verified_asset(Path(cached), size, digest):
            assets[name] = Path(cached)
    return assets


def _resolve_assets() -> dict[str, Path]:
    directories = _comfy_model_directories()
    assets = _local_assets(directories)
    missing = _REQUIRED_ASSETS.keys() - assets.keys()
    if not missing:
        return assets
    assets.update(_cached_hub_assets(sorted(missing)))
    missing -= assets.keys()
    if not missing:
        return assets

    from huggingface_hub.constants import HF_HUB_OFFLINE

    if HF_HUB_OFFLINE:
        location = f"{directories[0]} or the Hugging Face cache" if directories else "the Hugging Face cache"
        raise FileNotFoundError(
            f"GigaAM assets missing or invalid offline: {', '.join(sorted(missing))}. "
            f"Place {MODEL_REPO_ID} at revision {MODEL_REVISION} in {location}."
        )
    if not directories:
        raise RuntimeError("GigaAM needs ComfyUI's models directory to download missing assets.")
    for name in sorted(missing):
        assets[name] = _install_asset(directories[0], name, *_REQUIRED_ASSETS[name])
    return assets


def _prepared_mono_audio(waveform, sample_rate):
    import numpy as np

    audio = np.asarray(waveform)
    if sample_rate != SAMPLE_RATE or audio.ndim != 1 or audio.dtype != np.float32 or audio.size == 0:
        raise ValueError("GigaAM expects non-empty mono float32 audio at 16 kHz.")
    return audio


def _pause_cut(audio):
    import numpy as np

    frame_size = SAMPLE_RATE // 50
    limit = min(audio.size, _MAX_SAMPLES)
    frame_count = limit // frame_size
    frames = audio[:frame_count * frame_size].reshape(frame_count, frame_size)
    power = np.mean(frames**2, axis=1)

    # Keep phrases separate when a sustained, nearly silent pause is available.
    quiet = power < 0.0001**2
    starts, ends = np.flatnonzero(np.diff(quiet, prepend=False, append=False)).reshape(-1, 2).T
    centers = (starts + ends) * frame_size // 2
    pauses = centers[(ends - starts >= 25) & (starts > 0) & (ends < frame_count) & (centers >= 5 * SAMPLE_RATE)]
    if pauses.size:
        return int(pauses[0])

    if audio.size > _MAX_SAMPLES:
        # Otherwise look for a quiet 160 ms window near the hard limit.
        search_frames = 5 * SAMPLE_RATE // frame_size
        quiet = power[-search_frames:] < 0.01**2
        matches = np.flatnonzero(np.lib.stride_tricks.sliding_window_view(quiet, 8).all(axis=1))
        if matches.size:
            return int((frame_count - search_frames + matches[-1] + 4) * frame_size)
    return limit


def _audio_chunks(audio):
    if audio.size <= _MAX_SAMPLES:
        yield audio
        return
    while audio.size:
        cut = _pause_cut(audio)
        yield audio[:cut]
        audio = audio[cut:]


def _cpu_session(ort, path):
    options = ort.SessionOptions()
    options.intra_op_num_threads = 3
    options.inter_op_num_threads = 1
    options.add_session_config_entry("session.intra_op.allow_spinning", "0")
    options.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
    session = ort.InferenceSession(str(path), sess_options=options, providers=["CPUExecutionProvider"])
    session.disable_fallback()
    return session


class _GigaAMModel:
    def __init__(self):
        try:
            import numpy as np
            import onnxruntime as ort
            import sentencepiece as spm
        except (ImportError, OSError) as exc:
            raise RuntimeError(_DEPENDENCY_HELP) from exc

        assets = _resolve_assets()
        config = json.loads(assets["config.json"].read_text(encoding="utf-8"))["cfg"]
        manifest = json.loads(assets["manifest.json"].read_text(encoding="utf-8"))
        self.preprocessor = config["preprocessor"]
        conditioning = config["language_conditioning"]
        self.language_slots = {code: index for index, code in enumerate(("auto", *conditioning["languages"]))}
        self.slot_count = conditioning["num_slots"]
        self.head = manifest["head_order"].index("e2e")
        with np.load(assets[_MEL], allow_pickle=False) as mel:
            self.window = mel["window"]
            self.filterbank = mel["filterbank"]
        self.tokenizer = spm.SentencePieceProcessor(model_file=str(assets[_TOKENIZER]))
        self.encoder = _cpu_session(ort, assets[_ENCODER])
        self.encoder_inputs = [item.name for item in self.encoder.get_inputs()]
        self.advance = _cpu_session(ort, assets[_ADVANCE])

    def transcribe_clip(self, audio, language: str) -> str:
        import numpy as np

        config = self.preprocessor
        frames = np.lib.stride_tricks.sliding_window_view(audio, config["win_length"])[::config["hop_length"]]
        spectrum = np.fft.rfft(frames * self.window, n=config["n_fft"])
        power = spectrum.real**2 + spectrum.imag**2
        mel = np.log(np.clip(np.einsum("tf,fm->tm", power, self.filterbank), 1e-9, 1e9))
        features = mel.T[None, :, :].astype(np.float32, copy=False)

        lang_vector = np.zeros((1, self.slot_count), dtype=np.float32)
        lang_vector[0, self.language_slots[language]] = 1
        sizes = np.array([features.shape[-1]], dtype=np.int64)
        lengths, projected = self.encoder.run(None, dict(zip(self.encoder_inputs, (features, sizes, lang_vector), strict=True)))
        (tokens,) = self.advance.run(None, {"projected": projected, "lengths": lengths})
        row = tokens[:, self.head, 0]
        return self.tokenizer.decode(row[row >= 0].tolist())


class GigaAMRuntime:
    """Own one node's independently releasable CPU model."""

    def __init__(self):
        self._lock = Lock()
        self._model = None

    def _get_model(self):
        with self._lock:
            if self._model is None:
                self._model = _GigaAMModel()
            return self._model

    def clear_cache(self) -> None:
        with self._lock:
            self._model = None

    def transcribe(self, waveform, sample_rate, language: str = "auto") -> str:
        import numpy as np

        language = "kk" if language == "kz" else language
        if language not in LANGUAGE_CODES:
            raise ValueError(f"Unsupported GigaAM transcription language: {language!r}.")
        audio = _prepared_mono_audio(waveform, sample_rate)

        model = None
        text_parts = []
        for chunk in _audio_chunks(audio):
            if not chunk.any():
                continue
            if model is None:
                model = self._get_model()
            if chunk.size < _MIN_SAMPLES:
                chunk = np.pad(chunk, (0, _MIN_SAMPLES - chunk.size))
            text = model.transcribe_clip(chunk, language).strip()
            if text:
                text_parts.append(text)
        return " ".join(text_parts)
