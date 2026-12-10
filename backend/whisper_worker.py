"""Local Whisper inference (MLX on Apple Silicon, faster-whisper on Windows/other), transcript paths, and background queue."""
from __future__ import annotations

import atexit
import gc
import hashlib
import inspect
import json
import os
import queue
import re
import subprocess
import sys
import threading
import time
from pathlib import Path

import numpy as np

from backend.audio import (
    SR,
    decode_audio,
    drop_repeats,
    speech_runs,
    to_sentences,
)
from backend.config import (
    ROOT,
    TRANS,
    atomic_write_text,
    safe_media,
    stt_backend,
    use_hf_mirror_if_needed,
    whisper_model,
)

TRANSCRIPT_V = 3  # 2: lines cut at pauses (split_at_pauses); 3: back-to-back repeats dropped (drop_repeats)
IDLE_BEFORE_BACKGROUND = 180  # seconds without live use before background transcription resumes

MODEL_LOCK = threading.Lock()
WHISPER = {"status": "idle", "error": "", "backend": "", "device": "", "compute_type": "", "model": "", "note": ""}
_FASTER: dict = {"model": None, "device": "", "force_cpu": False}
_DLL_HANDLES: list = []
_ADDED_DLL_DIRS: set[str] = set()


def stt_model_id(device: str = "") -> str:
    b = stt_backend()
    if b == "mlx":
        return whisper_model("mlx")
    eff_dev = "cpu" if (device == "cpu" or _FASTER.get("force_cpu")) else "cuda"
    return whisper_model("faster", eff_dev)


def _nvidia_dll_dirs() -> list[Path]:
    found: list[Path] = []
    seen: set[str] = set()
    if sys.platform != "win32":
        return found
    for entry in sys.path:
        base = Path(entry) / "nvidia"
        if not base.is_dir():
            continue
        for folder in base.glob("*/bin"):
            key = str(folder.resolve())
            if key not in seen and folder.is_dir() and any(folder.glob("*.dll")):
                seen.add(key)
                found.append(folder)
    return found


def _add_nvidia_dlls() -> None:
    """faster-whisper's CUDA build loads cuBLAS / cuDNN from the pip packages, which are not on PATH."""
    for folder in _nvidia_dll_dirs():
        s = str(folder)
        if s not in _ADDED_DLL_DIRS:
            try:
                _DLL_HANDLES.append(os.add_dll_directory(s))
                _ADDED_DLL_DIRS.add(s)
            except (OSError, AttributeError):
                pass
        path_env = os.environ.get("PATH", "")
        if s not in path_env.split(os.pathsep):
            os.environ["PATH"] = s + os.pathsep + path_env


def _vram_mib() -> int | None:
    try:
        out = subprocess.check_output(
            ["nvidia-smi", "--query-gpu=memory.total", "--format=csv,noheader,nounits"],
            text=True,
            timeout=8,
            stderr=subprocess.DEVNULL,
        )
        return int(out.strip().splitlines()[0].strip())
    except Exception:
        return None


def _cuda_usable() -> tuple[bool, str]:
    vram = _vram_mib()
    if vram is not None and vram < 4096:
        return False, f"GPU VRAM is {vram} MiB (under 4 GB); using CPU instead."
    _add_nvidia_dlls()
    try:
        import ctranslate2

        n = ctranslate2.get_cuda_device_count()
    except Exception as e:
        return False, f"CUDA library could not load ({type(e).__name__}: {e}); using CPU instead."
    if n < 1:
        return False, "No CUDA GPU detected; using CPU instead."
    return True, ""


def _drop_faster() -> None:
    _FASTER["model"] = None
    _FASTER["device"] = ""
    gc.collect()


def _remember_stt(backend: str, device: str, compute: str, model: str, note: str = "") -> None:
    WHISPER.update(
        status="ready",
        error="",
        backend=backend,
        device=device,
        compute_type=compute,
        model=model,
        note=note,
    )


def _faster_model():
    if _FASTER.get("model") is not None:
        return _FASTER["model"]
    _add_nvidia_dlls()
    from faster_whisper import WhisperModel

    note = ""
    if _FASTER.get("force_cpu"):
        device, compute, note = "cpu", "int8", WHISPER.get("note") or "Using CPU."
    else:
        ok, why = _cuda_usable()
        if ok:
            device, compute = "cuda", "float16"  # Blackwell (RTX 50) rejects int8 in CTranslate2
        else:
            device, compute, note = "cpu", "int8", why
    name = stt_model_id("cpu" if device == "cpu" else "cuda")
    use_hf_mirror_if_needed(name)
    WHISPER.update(status="loading", error="", backend="faster", device=device, compute_type=compute, model=name, note=note)
    try:
        model = WhisperModel(name, device=device, compute_type=compute)
    except Exception as e:
        if device != "cuda":
            raise
        _drop_faster()
        _FASTER["force_cpu"] = True
        device, compute = "cpu", "int8"
        name = stt_model_id("cpu")
        use_hf_mirror_if_needed(name)
        note = f"Failed to load model on CUDA ({type(e).__name__}: {e}); switched to CPU."
        WHISPER.update(status="loading", backend="faster", device=device, compute_type=compute, model=name, note=note)
        model = WhisperModel(name, device=device, compute_type=compute)
    _FASTER.update(model=model, device=device)
    _remember_stt("faster", device, compute, name, note)
    return model


def _segments_to_dict(segments) -> dict:
    segs, texts = [], []
    for seg in segments:
        words = []
        for w in getattr(seg, "words", None) or []:
            words.append(
                {
                    "word": w.word,
                    "start": float(w.start),
                    "end": float(w.end),
                    "probability": float(getattr(w, "probability", 1.0) or 1.0),
                }
            )
        text = seg.text or ""
        segs.append({"text": text, "start": float(seg.start), "end": float(seg.end), "words": words})
        if text.strip():
            texts.append(text.strip())
    return {"text": " ".join(texts), "segments": segs}


def _stt_once(audio: np.ndarray, words: bool = False, prompt: str | None = None, max_tokens: int | None = None) -> dict:
    backend = stt_backend()
    if backend == "mlx":
        import mlx_whisper

        name = stt_model_id()
        use_hf_mirror_if_needed(name)
        if WHISPER["status"] != "ready":
            WHISPER.update(status="loading", backend="mlx", device="mlx", compute_type="", model=name)
        extra = {"sample_len": max_tokens} if max_tokens else {}
        out = mlx_whisper.transcribe(
            audio,
            path_or_hf_repo=name,
            language="en",
            word_timestamps=words,
            initial_prompt=prompt,
            condition_on_previous_text=False,
            verbose=None,
            **extra,
        )
        _remember_stt("mlx", "mlx", "", name)
        return out

    model = _faster_model()
    kwargs: dict = {
        "language": "en",
        "word_timestamps": words,
        "condition_on_previous_text": False,
        "vad_filter": False,
    }
    if prompt:
        kwargs["initial_prompt"] = prompt
    if max_tokens:
        try:
            params = inspect.signature(model.transcribe).parameters
            if "max_new_tokens" in params:
                kwargs["max_new_tokens"] = max_tokens
        except (TypeError, ValueError):
            pass
    segments, _info = model.transcribe(audio, **kwargs)
    return _segments_to_dict(segments)


def stt(audio: np.ndarray, words: bool = False, prompt: str | None = None, max_tokens: int | None = None) -> dict:
    """Transcribe 16 kHz mono float32 audio with the platform Whisper engine (MLX or faster-whisper)."""
    audio = np.ascontiguousarray(audio, dtype=np.float32)
    with MODEL_LOCK:
        try:
            return _stt_once(audio, words=words, prompt=prompt, max_tokens=max_tokens)
        except Exception as e:
            if stt_backend() == "faster" and _FASTER.get("device") == "cuda" and not _FASTER.get("force_cpu"):
                _drop_faster()
                _FASTER["force_cpu"] = True
                WHISPER["note"] = f"CUDA transcription failed ({type(e).__name__}: {e}); switched to CPU."
                try:
                    return _stt_once(audio, words=words, prompt=prompt, max_tokens=max_tokens)
                except Exception as e2:
                    WHISPER["error"] = str(e2)[:300]
                    if WHISPER["status"] != "ready":
                        WHISPER["status"] = "error"
                    raise
            WHISPER["error"] = str(e)[:300]
            if WHISPER["status"] != "ready":
                WHISPER["status"] = "error"
            raise


def _trim_utf8(s: str, max_bytes: int) -> str:
    """Keep a prefix of `s` whose UTF-8 encoding is at most `max_bytes` bytes."""
    raw = s.encode("utf-8")
    if len(raw) <= max_bytes:
        return s
    return raw[:max_bytes].decode("utf-8", errors="ignore").rstrip("._-")


def _legacy_tpath(rel: str) -> Path | None:
    key = re.sub(r"[^\w\-.]+", "_", rel)[-180:]
    name = f"{key}.json"
    if len(name.encode("utf-8")) > 250:
        return None
    return TRANS / name


def _hashed_tpath(rel: str) -> Path:
    digest = hashlib.sha1(rel.encode("utf-8")).hexdigest()[:12]
    stem = re.sub(r"[^\w\-.]+", "_", rel).strip("._-")
    prefix = _trim_utf8(stem, 80) or "file"
    return TRANS / f"{prefix}_{digest}.json"


def find_tpath(rel: str) -> Path | None:
    """Return the existing transcript path for `rel` (new hashed name first, legacy fallback second)."""
    hp = _hashed_tpath(rel)
    if hp.exists():
        return hp
    lp = _legacy_tpath(rel)
    if lp is not None and lp.exists():
        return lp
    return None


def tpath(rel: str) -> Path:
    """Canonical transcript path for `rel`: existing file if present, otherwise the collision-safe hashed path."""
    return find_tpath(rel) or _hashed_tpath(rel)


def has_transcript(rel: str) -> bool:
    return find_tpath(rel) is not None


def whisper_text(samples: np.ndarray) -> str:
    res = stt(samples, words=False)
    return " ".join(s["text"].strip() for s in res.get("segments", [])).strip()


def split_at_pauses(sent: dict, audio: np.ndarray, transcribe) -> list[dict]:
    """Cut a shadowing subtitle line at learner repeat pauses and re-transcribe each speech stretch."""
    s0 = sent["s"]
    seg = audio[int(s0 * SR) : int(sent["e"] * SR)]
    runs = [r for r in speech_runs(seg) if r[1] - r[0] >= 0.3]
    if len(runs) < 2:
        return [sent]
    out = []
    for a, b in runs:
        s, e = round(s0 + max(0.0, a - 0.15), 2), round(min(sent["e"], s0 + b + 0.15), 2)
        text = transcribe(audio[int(s * SR) : int(e * SR)]).strip()
        if text:
            out.append({"s": s, "e": e, "text": text})
    return out or [sent]


def transcribe_file_inproc(rel: str) -> None:
    """Runs in a dedicated subprocess (backend.transcribe) so batch work never blocks live STT."""
    use_hf_mirror_if_needed(stt_model_id())
    p = safe_media(rel)
    audio = decode_audio(p)
    res = stt(audio, words=True)
    sents, _ = drop_repeats([part for st in to_sentences(res) for part in split_at_pauses(st, audio, whisper_text)])
    data = {"file": rel, "v": TRANSCRIPT_V, "duration": round(len(audio) / SR, 2), "sentences": sents, "created": time.time()}
    atomic_write_text(_hashed_tpath(rel), json.dumps(data, ensure_ascii=False))


# ---------------------------------------------------------------- background queue
QUEUE_LOCK = threading.Lock()
LAST_ACTIVE = [0.0]
CURRENT: dict = {}
_seq = [0]
JOBS: "queue.PriorityQueue[tuple[int, int, str]]" = queue.PriorityQueue()
QUEUED_PRIO: dict[str, int] = {}
JOB_STATE: dict[str, str] = {}
_SHUTDOWN = False
_WORKER_STARTED = False


def mark_active(preempt_all: bool = False) -> None:
    """Pause background transcription during live use.

    When `preempt_all=True` (before live local Whisper runs), also stop priority-0 background jobs and wait
    briefly for the child process to release Metal unified memory before loading/running the parent model.
    """
    proc = None
    with QUEUE_LOCK:
        LAST_ACTIVE[0] = time.time()
        cur = CURRENT.get("job")
        p = CURRENT.get("proc")
        if cur and p is not None and p.poll() is None and (preempt_all or cur[0] == 1):
            CURRENT["killed"] = True
            proc = p
    if proc is not None:
        try:
            proc.terminate()
        except OSError:
            return
        if preempt_all:
            try:
                proc.wait(timeout=3.0)
            except subprocess.TimeoutExpired:
                try:
                    proc.kill()
                    proc.wait(timeout=2.0)
                except OSError:
                    pass


def shutdown_worker() -> None:
    """Terminate any running background transcription subprocess when the server exits."""
    global _SHUTDOWN
    proc = None
    with QUEUE_LOCK:
        _SHUTDOWN = True
        p = CURRENT.get("proc")
        if p is not None and p.poll() is None:
            CURRENT["killed"] = True
            proc = p
    if proc is not None:
        try:
            proc.terminate()
            proc.wait(timeout=2.0)
        except subprocess.TimeoutExpired:
            try:
                proc.kill()
            except OSError:
                pass
        except OSError:
            pass


atexit.register(shutdown_worker)


def whisper_run(audio: np.ndarray, words: bool = False, prompt: str | None = None, max_tokens: int | None = None) -> dict:
    # Free any background Whisper subprocess before running live inference (saves Apple Silicon unified memory and GPU VRAM).
    mark_active(preempt_all=True)
    return stt(audio, words=words, prompt=prompt, max_tokens=max_tokens)


def _transcribe_file(prio: int, rel: str) -> None:
    safe_media(rel)
    proc = subprocess.Popen(
        [sys.executable, "-m", "backend.transcribe", rel],
        cwd=str(ROOT),
        stdout=subprocess.DEVNULL,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    with QUEUE_LOCK:
        JOB_STATE[rel] = "running"
        CURRENT.clear()
        CURRENT.update({"job": (prio, rel), "proc": proc, "killed": False})
    _, err = proc.communicate()
    with QUEUE_LOCK:
        killed = bool(CURRENT.get("killed"))
        CURRENT.clear()
        if killed:
            if not _SHUTDOWN:
                JOB_STATE[rel] = "queued"
                QUEUED_PRIO[rel] = min(prio, QUEUED_PRIO.get(rel, prio))
                _seq[0] += 1
                JOBS.put((QUEUED_PRIO[rel], _seq[0], rel))
            return
    if proc.returncode != 0 or not has_transcript(rel):
        msg = ((err or "Transcription failed").strip().splitlines() or ["Transcription failed"])[-1][:200]
        raise RuntimeError(msg)
    with QUEUE_LOCK:
        JOB_STATE[rel] = "done"


def _worker() -> None:
    while True:
        prio, seq, rel = JOBS.get()
        with QUEUE_LOCK:
            if _SHUTDOWN:
                return
            if has_transcript(rel):
                QUEUED_PRIO.pop(rel, None)
                JOB_STATE[rel] = "done"
                continue
            cur_prio = QUEUED_PRIO.get(rel)
            if cur_prio is None or cur_prio < prio:
                # Stale queue entry superseded by a higher-priority entry or already processed.
                continue
            if prio == 1 and time.time() - LAST_ACTIVE[0] < IDLE_BEFORE_BACKGROUND:
                JOBS.put((prio, seq, rel))
                should_sleep = True
            else:
                QUEUED_PRIO.pop(rel, None)
                JOB_STATE[rel] = "running"
                should_sleep = False
        if should_sleep:
            time.sleep(2)
            continue
        try:
            _transcribe_file(prio, rel)
        except Exception as e:
            with QUEUE_LOCK:
                JOB_STATE[rel] = "error: " + str(e)[:200]
            WHISPER["error"] = str(e)[:300]


def start_worker() -> None:
    global _WORKER_STARTED
    with QUEUE_LOCK:
        if _WORKER_STARTED:
            return
        _WORKER_STARTED = True
    threading.Thread(target=_worker, daemon=True, name="echo-transcribe-worker").start()


def warmup() -> None:
    try:
        use_hf_mirror_if_needed(stt_model_id())
        whisper_run(np.zeros(SR, dtype=np.float32))
    except Exception as e:
        WHISPER["error"] = str(e)[:300]


def enqueue(rel: str, front: bool = False) -> None:
    if has_transcript(rel):
        return
    prio = 0 if front else 1
    with QUEUE_LOCK:
        if JOB_STATE.get(rel) == "running":
            return
        prev = QUEUED_PRIO.get(rel)
        if prev is not None and prev <= prio:
            return
        QUEUED_PRIO[rel] = prio
        JOB_STATE[rel] = "queued"
        _seq[0] += 1
        JOBS.put((prio, _seq[0], rel))


def job_status(rel: str) -> str:
    if has_transcript(rel):
        return "done"
    with QUEUE_LOCK:
        return JOB_STATE.get(rel, "missing")


def queue_snapshot() -> dict:
    with QUEUE_LOCK:
        return {
            "queue": len(QUEUED_PRIO),
            "paused": time.time() - LAST_ACTIVE[0] < IDLE_BEFORE_BACKGROUND,
            "running": [k for k, v in JOB_STATE.items() if v == "running"],
        }
