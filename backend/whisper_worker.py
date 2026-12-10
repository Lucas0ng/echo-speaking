"""Local MLX Whisper inference, collision-safe transcript paths, and background transcription queue."""
from __future__ import annotations

import atexit
import hashlib
import json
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
    use_hf_mirror_if_needed,
    whisper_model,
)

TRANSCRIPT_V = 3  # 2: lines cut at pauses (split_at_pauses); 3: back-to-back repeats dropped (drop_repeats)
IDLE_BEFORE_BACKGROUND = 180  # seconds without live use before background transcription resumes

MODEL_LOCK = threading.Lock()
WHISPER = {"status": "idle", "error": ""}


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
    import mlx_whisper

    res = mlx_whisper.transcribe(
        samples,
        path_or_hf_repo=whisper_model(),
        language="en",
        condition_on_previous_text=False,
        verbose=None,
    )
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
    import mlx_whisper

    use_hf_mirror_if_needed()
    p = safe_media(rel)
    audio = decode_audio(p)
    res = mlx_whisper.transcribe(
        audio,
        path_or_hf_repo=whisper_model(),
        language="en",
        word_timestamps=True,
        condition_on_previous_text=False,
        verbose=None,
    )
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
    import mlx_whisper

    # Free any background Whisper subprocess before running live inference on Apple Silicon unified memory.
    mark_active(preempt_all=True)
    extra = {"sample_len": max_tokens} if max_tokens else {}

    with MODEL_LOCK:
        if WHISPER["status"] != "ready":
            WHISPER["status"] = "loading"
        try:
            out = mlx_whisper.transcribe(
                audio,
                path_or_hf_repo=whisper_model(),
                language="en",
                word_timestamps=words,
                initial_prompt=prompt,
                condition_on_previous_text=False,
                verbose=None,
                **extra,
            )
            WHISPER["status"] = "ready"
            WHISPER["error"] = ""
            return out
        except Exception as e:
            WHISPER["error"] = str(e)[:300]
            if WHISPER["status"] != "ready":
                WHISPER["status"] = "error"
            raise


def _transcribe_file(prio: int, rel: str) -> None:
    safe_media(rel)
    proc = subprocess.Popen(
        [sys.executable, "-m", "backend.transcribe", rel],
        cwd=str(ROOT),
        stdout=subprocess.DEVNULL,
        stderr=subprocess.PIPE,
        text=True,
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
        use_hf_mirror_if_needed()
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
