"""
Long-lived CosyVoice 2 TTS server for feelgood-shorts.

Why a server: CosyVoice 2 takes ~30s to load the model into memory. We
render N=12-20 scenes per workflow and each gets its own TTS call — if we
re-loaded the model per call we'd burn 6-10 extra minutes per workflow.
This server loads once on startup and stays warm.

Setup:
  1. git clone https://github.com/FunAudioLLM/CosyVoice
  2. cd CosyVoice && pip install -r requirements.txt fastapi uvicorn
  3. Download CosyVoice2-0.5B weights from ModelScope (~1.5GB):
        modelscope download iic/CosyVoice2-0.5B \\
            --local_dir CosyVoice/pretrained_models/CosyVoice2-0.5B
  4. Pick a 5-15 second reference clip of the narrator voice you want.
     yt-dlp + ffmpeg works well — find a YT video with the voice you like,
     download the audio, cut a clean 10s segment with no music.
  5. Add these to feelgood-shorts/.env:
        COSYVOICE_PATH=/absolute/path/to/CosyVoice
        COSYVOICE_MODEL=pretrained_models/CosyVoice2-0.5B
        COSYVOICE_REF_WAV=/absolute/path/to/your-reference.wav
        TTS_PROVIDER=cosyvoice
  6. Run this server:
        python3 bin/cosyvoice_server.py
  7. Render a workflow. Each scene now flows through CosyVoice 2 with
     per-mood instructions ("speak in a sad, mournful tone…" etc.) and
     the reference-clip voice.

Endpoints:
  POST /tts   { text, instruct?, speed?, output_path, ref_wav? }
              writes a WAV to output_path, returns { ok: true }
  GET  /health -> { ok: true, model_loaded: bool, sample_rate: int }

Stop with Ctrl-C.
"""
import os
import sys
from pathlib import Path

# Resolve repo paths from env before importing CosyVoice's modules. The
# user is expected to set COSYVOICE_PATH to the cloned CosyVoice repo.
COSYVOICE_PATH = os.environ.get('COSYVOICE_PATH')
COSYVOICE_MODEL = os.environ.get(
    'COSYVOICE_MODEL', 'pretrained_models/CosyVoice2-0.5B'
)
COSYVOICE_REF_WAV = os.environ.get('COSYVOICE_REF_WAV')
COSYVOICE_REF_TEXT = os.environ.get('COSYVOICE_REF_TEXT', '')
PORT = int(os.environ.get('COSYVOICE_PORT', '8333'))
HOST = os.environ.get('COSYVOICE_HOST', '127.0.0.1')

if not COSYVOICE_PATH or not os.path.isdir(COSYVOICE_PATH):
    sys.exit(
        'COSYVOICE_PATH is not set or points to a non-existent dir.\n'
        'Set it to the path of your cloned CosyVoice repo, e.g.:\n'
        '  export COSYVOICE_PATH=/Users/you/code/CosyVoice'
    )

sys.path.insert(0, COSYVOICE_PATH)
sys.path.insert(0, os.path.join(COSYVOICE_PATH, 'third_party', 'Matcha-TTS'))

# Allow Mac users to opt into MPS acceleration. CosyVoice 2 doesn't ship
# with explicit MPS support — its constructor moves modules to CUDA if
# available and CPU otherwise. We post-init nudge the heavy PyTorch
# components (llm / flow / hift) to MPS, with a try/except fallback so
# any unsupported op simply lands us back on CPU instead of crashing.
#
# Set PYTORCH_ENABLE_MPS_FALLBACK=1 so individual unsupported ops fall
# back to CPU instead of throwing.
os.environ.setdefault('PYTORCH_ENABLE_MPS_FALLBACK', '1')

COSYVOICE_DEVICE = os.environ.get('COSYVOICE_DEVICE', 'auto').lower()

print(f'[cosyvoice] loading CosyVoice2 from {COSYVOICE_MODEL}…', flush=True)
from cosyvoice.cli.cosyvoice import CosyVoice2
from cosyvoice.utils.file_utils import load_wav
import torch
import torchaudio
from fastapi import FastAPI, HTTPException
from pydantic import BaseModel
import uvicorn


def pick_device():
    """Resolve the active torch device based on COSYVOICE_DEVICE + capability.

    - 'cpu'  → CPU
    - 'mps'  → Apple GPU, error if unavailable
    - 'cuda' → NVIDIA GPU, error if unavailable
    - 'auto' → CUDA > MPS > CPU
    """
    pref = COSYVOICE_DEVICE
    if pref in ('cuda', 'gpu'):
        if torch.cuda.is_available():
            return torch.device('cuda')
        print('[cosyvoice] CUDA requested but not available, falling back to CPU')
        return torch.device('cpu')
    if pref == 'mps':
        if torch.backends.mps.is_available():
            return torch.device('mps')
        print('[cosyvoice] MPS requested but not available, falling back to CPU')
        return torch.device('cpu')
    if pref == 'cpu':
        return torch.device('cpu')
    # auto
    if torch.cuda.is_available():
        return torch.device('cuda')
    if torch.backends.mps.is_available():
        return torch.device('mps')
    return torch.device('cpu')


model_path = (
    COSYVOICE_MODEL
    if os.path.isabs(COSYVOICE_MODEL)
    else os.path.join(COSYVOICE_PATH, COSYVOICE_MODEL)
)
if not os.path.isdir(model_path):
    sys.exit(
        f'CosyVoice model dir not found: {model_path}\n'
        'Did you download the weights? See setup instructions in this file.'
    )

cv = CosyVoice2(model_path, load_jit=False, load_trt=False, fp16=False)

# Move the PyTorch components of the model to the chosen device. The
# CosyVoice2.model attribute holds the actual subnets. ONNX components
# (campplus.onnx, speech_tokenizer_v2.onnx) stay on CPU — they run via
# onnxruntime, not torch, so the device move doesn't apply.
_device = pick_device()
print(f'[cosyvoice] target device: {_device}', flush=True)
try:
    if hasattr(cv, 'model') and cv.model is not None:
        # CosyVoice2Model exposes .llm, .flow, .hift as nn.Modules.
        for attr in ('llm', 'flow', 'hift'):
            sub = getattr(cv.model, attr, None)
            if sub is None:
                continue
            try:
                setattr(cv.model, attr, sub.to(_device))
                print(f'[cosyvoice]   moved {attr} → {_device}', flush=True)
            except Exception as e:  # noqa: BLE001
                print(
                    f'[cosyvoice]   keeping {attr} on CPU ({type(e).__name__}: {str(e)[:120]})',
                    flush=True,
                )
        # Some subnets cache a `.device` attribute used in forward(). Patch
        # it so internal `.to(self.device)` calls go to the new device.
        if hasattr(cv.model, 'device'):
            try:
                cv.model.device = _device
            except Exception:
                pass
except Exception as e:  # noqa: BLE001
    print(
        f'[cosyvoice] device migration failed ({type(e).__name__}: {e}); '
        f'continuing on CPU',
        flush=True,
    )
    _device = torch.device('cpu')

print(
    f'[cosyvoice] model loaded, sample_rate={cv.sample_rate}, device={_device}',
    flush=True,
)

# CosyVoice 2's inference_zero_shot / inference_instruct2 expect a PATH
# to the reference wav (their frontend re-loads it internally at the
# model's native sample rate). We just validate the path exists at
# startup and pass it through per-request.
_default_ref_path = None
if COSYVOICE_REF_WAV:
    if not os.path.isfile(COSYVOICE_REF_WAV):
        sys.exit(f'COSYVOICE_REF_WAV not found: {COSYVOICE_REF_WAV}')
    _default_ref_path = COSYVOICE_REF_WAV
    print(
        f'[cosyvoice] reference voice path set to {COSYVOICE_REF_WAV}',
        flush=True,
    )

app = FastAPI()


class TTSReq(BaseModel):
    text: str
    instruct: str | None = None
    speed: float = 1.0
    output_path: str
    ref_wav: str | None = None
    # Optional transcript of the reference clip — improves zero-shot
    # quality when supplied. Falls back to env default or empty string.
    ref_text: str | None = None
    # Hint from the client about how many words are in `text`. Used to
    # compute expected duration so we can detect (and retry) outputs
    # that are way off (stretched repeats / hallucinations).
    word_count: int | None = None


# CosyVoice 2's instruct mode occasionally produces stretched or repeated
# audio — typical narrator pace is ~145 wpm (2.4 words/sec) so we expect
# output duration ≈ word_count / 2.4 seconds. If the actual output falls
# outside [0.5×, 1.7×] of that, treat it as a bad sample and retry.
_WORDS_PER_SEC = 2.4
_DURATION_MIN_FACTOR = 0.5
_DURATION_MAX_FACTOR = 1.7
_MAX_INSTRUCT_RETRIES = 3

# Content validation via Whisper. CosyVoice can also produce *correctly
# timed* audio that says wrong words (LLM hallucination). We transcribe
# each synthesis and require character-level similarity ≥ this threshold
# to the input text. Below threshold = retry.
_MIN_CONTENT_SIMILARITY = 0.55

# Lazy-load Whisper. The model loads on first /tts call, not at startup,
# so the server is up faster. ~150MB for 'tiny.en' — fast on CPU.
_WHISPER_MODEL_NAME = os.environ.get('COSYVOICE_WHISPER_MODEL', 'tiny.en')
_whisper = None
_whisper_lock = None


def _get_whisper():
    """Lazy-load + memoise the whisper ASR model used to verify output text."""
    global _whisper, _whisper_lock
    if _whisper is not None:
        return _whisper
    import whisper  # openai-whisper is already in the venv via requirements
    print(f'[cosyvoice] loading whisper {_WHISPER_MODEL_NAME} for content check…', flush=True)
    _whisper = whisper.load_model(_WHISPER_MODEL_NAME)
    print('[cosyvoice] whisper loaded', flush=True)
    return _whisper


def _normalise(s: str) -> str:
    """Lowercase, strip punctuation, collapse whitespace. Used for fair
    string comparison between target text and whisper transcript."""
    import re
    cleaned = re.sub(r'[^a-z0-9 ]+', ' ', (s or '').lower())
    return ' '.join(cleaned.split())


def _content_similarity(target_text: str, audio_path: str) -> float:
    """Transcribe `audio_path` with whisper and return a 0-1 similarity
    score against `target_text`. 1.0 = identical, 0.0 = totally different.
    """
    import difflib
    try:
        model = _get_whisper()
        result = model.transcribe(audio_path, fp16=False, language='en')
        spoken = _normalise(result.get('text', ''))
    except Exception as e:  # noqa: BLE001
        print(f'[cosyvoice] whisper check failed: {e}; skipping content check', flush=True)
        return 1.0
    expected = _normalise(target_text)
    if not spoken or not expected:
        return 0.0
    return difflib.SequenceMatcher(None, expected, spoken).ratio()


@app.post('/tts')
def tts(req: TTSReq):
    # Resolve the reference voice path for this request. Per-request override
    # > env default. If neither is provided, error out — CosyVoice 2 needs
    # a reference speaker.
    if req.ref_wav:
        if not os.path.isfile(req.ref_wav):
            raise HTTPException(400, f'ref_wav not found: {req.ref_wav}')
        ref_path = req.ref_wav
    elif _default_ref_path is not None:
        ref_path = _default_ref_path
    else:
        raise HTTPException(
            400,
            'No reference voice configured. Set COSYVOICE_REF_WAV in the env '
            'or pass ref_wav in the request.',
        )

    ref_text = req.ref_text or COSYVOICE_REF_TEXT or ''

    speed = float(req.speed) if req.speed else 1.0
    expected_sec = (
        (req.word_count / _WORDS_PER_SEC) if req.word_count else None
    )

    def synth_instruct():
        chunks = []
        gen = cv.inference_instruct2(
            req.text, req.instruct, ref_path, stream=False, speed=speed
        )
        for chunk in gen:
            chunks.append(chunk['tts_speech'])
        return chunks

    def synth_zero_shot():
        chunks = []
        gen = cv.inference_zero_shot(
            req.text, ref_text, ref_path, stream=False, speed=speed
        )
        for chunk in gen:
            chunks.append(chunk['tts_speech'])
        return chunks

    def duration_ok(audio_tensor):
        if expected_sec is None:
            return True
        dur = audio_tensor.shape[-1] / cv.sample_rate
        lo = expected_sec * _DURATION_MIN_FACTOR
        hi = expected_sec * _DURATION_MAX_FACTOR
        return lo <= dur <= hi

    def write_temp_wav(audio_tensor):
        """Save a candidate to a temp WAV so whisper can read it from disk.
        Whisper accepts both paths and arrays, but the path API is the
        most stable across whisper versions."""
        import tempfile
        clean = torch.nan_to_num(audio_tensor, nan=0.0, posinf=0.0, neginf=0.0).clamp(-1.0, 1.0)
        clean = clean.detach().to('cpu')
        tf = tempfile.NamedTemporaryFile(suffix='.wav', delete=False)
        tf.close()
        torchaudio.save(tf.name, clean, cv.sample_rate)
        return tf.name

    def is_good_sample(audio_tensor):
        """Combined duration + content check. Returns (ok, reason, sim)."""
        if not duration_ok(audio_tensor):
            dur = audio_tensor.shape[-1] / cv.sample_rate
            ratio = dur / expected_sec if expected_sec else float('nan')
            return False, f'duration {dur:.1f}s vs expected {expected_sec:.1f}s ({ratio:.2f}×)', None
        tmp_path = None
        try:
            tmp_path = write_temp_wav(audio_tensor)
            sim = _content_similarity(req.text, tmp_path)
            if sim < _MIN_CONTENT_SIMILARITY:
                return False, f'content match {sim:.2f} < {_MIN_CONTENT_SIMILARITY}', sim
            return True, f'content match {sim:.2f}', sim
        finally:
            if tmp_path:
                try: os.remove(tmp_path)
                except Exception: pass

    chunks = []
    mode_used = 'unknown'
    retries = 0
    last_sim = None
    if req.instruct and req.instruct.strip():
        # Try instruct mode up to N times. Each attempt is validated for
        # duration AND content (whisper-verified against the input text).
        # If every attempt fails, fall back to plain zero-shot — losing
        # per-mood inflection on that one scene is worse than shipping
        # gibberish.
        for attempt in range(_MAX_INSTRUCT_RETRIES):
            ch = synth_instruct()
            if not ch:
                continue
            audio_try = torch.cat(ch, dim=1)
            ok, reason, sim = is_good_sample(audio_try)
            last_sim = sim if sim is not None else last_sim
            if ok:
                chunks = ch
                mode_used = 'instruct' if attempt == 0 else f'instruct-retry-{attempt}'
                print(f'[cosyvoice] instruct attempt {attempt+1} OK · {reason}', flush=True)
                break
            print(
                f'[cosyvoice] instruct attempt {attempt+1} bad · {reason} — retry',
                flush=True,
            )
            retries = attempt + 1
        if not chunks:
            print('[cosyvoice] instruct retries exhausted, falling back to zero-shot', flush=True)
            ch = synth_zero_shot()
            # Validate the fallback too — and if even zero-shot is bad, ship
            # it anyway (better gibberish than no audio at all; user can
            # re-narrate the scene by hand).
            if ch:
                audio_try = torch.cat(ch, dim=1)
                ok, reason, sim = is_good_sample(audio_try)
                last_sim = sim if sim is not None else last_sim
                print(f'[cosyvoice] zero-shot fallback · {reason} · ok={ok}', flush=True)
            chunks = ch
            mode_used = 'zero-shot-fallback'
    else:
        # Zero-shot path. The community + our own runs show this ALSO
        # produces gibberish on ~10-15% of long scenes, just less often
        # than instruct mode. Same retry-on-anomaly logic applies.
        best_chunks = None
        best_sim = -1.0
        for attempt in range(_MAX_INSTRUCT_RETRIES):
            ch = synth_zero_shot()
            if not ch:
                continue
            audio_try = torch.cat(ch, dim=1)
            ok, reason, sim = is_good_sample(audio_try)
            last_sim = sim if sim is not None else last_sim
            print(
                f'[cosyvoice] zero-shot attempt {attempt+1} · {reason} · ok={ok}',
                flush=True,
            )
            # Track the BEST sample so far — if all attempts fail, we
            # ship the one with highest similarity rather than the last.
            if sim is not None and sim > best_sim:
                best_sim = sim
                best_chunks = ch
            if ok:
                best_chunks = ch
                mode_used = 'zero-shot' if attempt == 0 else f'zero-shot-retry-{attempt}'
                break
            retries = attempt + 1
        else:
            # for-else: ran full retry loop without break — all failed.
            mode_used = 'zero-shot-best-effort'
            print(
                f'[cosyvoice] zero-shot exhausted retries, shipping best sample (sim={best_sim:.2f})',
                flush=True,
            )
        chunks = best_chunks if best_chunks else []

    if not chunks:
        raise HTTPException(500, 'CosyVoice returned no audio')

    audio = torch.cat(chunks, dim=1)

    # Sanitize: MPS occasionally emits NaN / +Inf / -Inf samples for ops
    # that are numerically stable on CPU. LAME's psymodel asserts on these
    # in the downstream MP3 encode, killing the whole pipeline. Replace
    # any non-finite samples with 0 and clamp to [-1, 1] before writing.
    if not torch.isfinite(audio).all():
        n_bad = int((~torch.isfinite(audio)).sum().item())
        print(
            f'[cosyvoice] WARNING: {n_bad} non-finite samples in output, replacing with 0',
            flush=True,
        )
        audio = torch.nan_to_num(audio, nan=0.0, posinf=0.0, neginf=0.0)
    audio = audio.clamp(-1.0, 1.0)
    # Also bring back to CPU before saving — torchaudio.save with sox / soundfile
    # backend wants a CPU tensor.
    audio = audio.detach().to('cpu')

    # Ensure the output dir exists, then write WAV at the model's native
    # sample rate. The Node side transcodes to mp3 (48 kHz) afterwards.
    out_dir = os.path.dirname(os.path.abspath(req.output_path))
    if out_dir:
        os.makedirs(out_dir, exist_ok=True)
    torchaudio.save(req.output_path, audio, cv.sample_rate)

    return {
        'ok': True,
        'output_path': req.output_path,
        'sample_rate': cv.sample_rate,
        'mode_used': mode_used,
        'retries': retries,
        'duration_sec': audio.shape[-1] / cv.sample_rate,
        'content_similarity': last_sim,
    }


@app.get('/health')
def health():
    return {
        'ok': True,
        'model_loaded': True,
        'sample_rate': cv.sample_rate,
        'default_ref_loaded': _default_ref_path is not None,
    }


if __name__ == '__main__':
    print(
        f'[cosyvoice] server listening on http://{HOST}:{PORT}',
        flush=True,
    )
    uvicorn.run(app, host=HOST, port=PORT, log_level='warning')
