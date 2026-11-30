# (Deno) Audio Transcript

Transcribes one ComfyUI `AUDIO` value locally with OpenAI Whisper or GigaAM Multilingual-v2. It returns structured transcript context, the effective transcript, and the original `AUDIO` unchanged.

## Recommended settings

- `model`: `large-v3` for quality-first lyric and difficult-speech transcription; `large-v3-turbo` for the faster default
- `language`: `auto`, or choose the known language
- `model_after_run`: `Unload after run`
- `manual_transcript` (optional socket): exact lyrics or dialogue supplied by the user

The first use of a Whisper model downloads its official checkpoint into `ComfyUI/models/stt/whisper`. `large-v3` is about 2.9 GB and uses roughly 10 GB of VRAM while running; the default `large-v3-turbo` is about 1.5 GB and uses roughly 6 GB. The official Whisper loader verifies the downloaded checkpoint checksum.

## GigaAM Multilingual-v2 on CPU

Choose `gigaam_multilingual_v2_onnx` to keep GPU memory available for the next node. Choose the known language or leave it on `auto`. GigaAM supplies formatted text. Its automatic result has unknown confidence and language and contains no segment timestamps. Connect exact lyrics or dialogue to `manual_transcript` when the wording or timing matters.

Supported languages (21): English, Russian, Armenian, Azerbaijani, Bashkir, Belarusian, Dutch, French, Georgian, German, Italian, Kazakh, Kyrgyz, Polish, Portuguese, Romanian, Spanish, Tajik, Tatar, Turkmen, and Uzbek.

GigaAM uses ONNX Runtime's CPU provider. If ONNX Runtime is missing, run `python -m pip install onnxruntime` using ComfyUI's Python, then restart ComfyUI. An existing ONNX Runtime installation with the CPU provider works as well. SentencePiece and the Hugging Face Hub client come with a standard ComfyUI installation.

The [pinned INT8 package](https://huggingface.co/ai-babai/gigaam-multilingual-v2-onnx/tree/2ba2f3882940b11703320abcbf3163b0247a57ef) is about 811 MB. Longer recordings are processed in sections. A known language hint or separate clips can help when the speaker switches languages.

### Model location and offline use

By default the model lives in `ComfyUI/models/stt/gigaam_multilingual_v2_onnx/`. The node follows ComfyUI’s active models directory, including `--models-directory` and the models folder under `--base-directory`. To keep speech models separately, add an `stt` entry to `extra_model_paths.yaml` (or a file loaded with `--extra-model-paths-config`) and restart ComfyUI. For example:

```yaml
shared_speech:
  base_path: /mnt/models
  is_default: true
  stt: speech
```

This selects `/mnt/models/speech/gigaam_multilingual_v2_onnx/`. The node searches registered `stt` directories in ComfyUI order, then the default location, and can reuse verified files from your Hugging Face Hub cache in place. It downloads missing files into the first configured `stt` directory, or the default location when none is configured. For offline use, download the model once or copy the six pinned files into the model folder. These are `config.json`, `manifest.json`, and the four `multilingual_v2_rnnt_` files ending in `encoder.int8.onnx`, `advance.onnx`, `mel.npz` and `e2e_tokenizer.model`. Start ComfyUI with `HF_HUB_OFFLINE=1` to require local files.

## Smart Swap

Before CUDA transcription, the node unloads ComfyUI-managed models and clears their cache so Whisper does not overlap with Gemma or generation models. With the default `Unload after run`, Whisper is also released after transcription or after an error.

`Keep loaded` reuses Whisper on repeated runs but is intended for advanced, high-VRAM workflows. ComfyUI-managed models are still unloaded before each CUDA transcription.

The node never trims or rewrites the source audio. It downmixes mono/stereo input to mono and resamples a temporary analysis copy to 16 kHz.

## Optional exact lyrics or dialogue

Connect a text node to `manual_transcript` when you already know the exact words. Leave it disconnected or blank to use the selected model’s transcript.

When non-empty, the user text becomes the authoritative wording and the plain `transcript` output returns that exact text. Whisper still runs so its detected language, confidence, and segment start/end times remain available as approximate timing evidence. The structured context keeps the user wording and automatic Whisper result in separate, clearly labeled data blocks.

This is not forced word alignment. Without user-supplied timestamps, Whisper segment times are only approximate anchors. Enter only lyrics or dialogue that can actually be heard in the selected audio segment.

For the beginner audio-analysis chain, connect the unchanged `audio` output to Gemma 4 E4B Text Generate. This creates a real execution dependency: Whisper performs the preflight swap and finishes first, then Gemma loads, and the Audio Analysis Finalizer releases Gemma afterward.
