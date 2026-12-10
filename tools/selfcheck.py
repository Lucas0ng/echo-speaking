"""Check this machine's speech-to-text setup.

Writes selfcheck.log in the project folder. The log has the GPU, the backend
that was actually used, and one short transcription. It does not record API keys.
"""
from __future__ import annotations

import os
import platform
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
os.chdir(ROOT)
sys.path.insert(0, str(ROOT))

if sys.platform == "win32":
    os.environ.setdefault("PYTHONUTF8", "1")
    os.environ.setdefault("PYTHONIOENCODING", "utf-8")
    os.environ.setdefault("HF_HUB_DISABLE_SYMLINKS_WARNING", "1")

LINES: list[str] = []


def log(text: str = "") -> None:
    print(text, flush=True)
    LINES.append(text)


def shrink(text: str) -> str:
    return text.replace(str(Path.home()), "~")


def main() -> int:
    log(time.strftime("time: %Y-%m-%d %H:%M:%S"))
    log("platform: " + platform.platform())
    log("python: " + sys.version.split()[0])
    try:
        rev = subprocess.check_output(["git", "rev-parse", "--short", "HEAD"], cwd=ROOT, text=True, timeout=10).strip()
    except Exception:
        rev = "unknown"
    log("git: " + rev)
    try:
        smi = subprocess.check_output(
            ["nvidia-smi", "--query-gpu=name,driver_version,memory.total", "--format=csv,noheader"],
            text=True,
            timeout=8,
            stderr=subprocess.DEVNULL,
        ).strip()
        log("nvidia-smi: " + smi)
    except Exception as e:
        log(f"nvidia-smi: {type(e).__name__}")

    log("importing backend…")
    import numpy as np

    from backend.audio import FILLER_PROMPT, SR, decode_audio, word_list
    from backend.config import get_lessons, media_dir, stt_backend
    from backend.whisper_worker import WHISPER, _cuda_usable, _nvidia_dll_dirs, stt

    backend_name = stt_backend()
    log("backend: " + backend_name)
    if sys.platform == "win32":
        dlls = [p.parent.name for p in _nvidia_dll_dirs()]
        log("nvidia dll dirs: " + (", ".join(dlls) if dlls else "(none yet; packages may be missing)"))
    if backend_name == "faster":
        ok, why = _cuda_usable()
        log(f"cuda_usable: {ok}" + (f" ({why})" if why else ""))
    log("transcribing 1 second of silence (first run downloads the model)…")
    t0 = time.time()
    try:
        res = stt(np.zeros(SR, dtype=np.float32))
    except Exception as e:
        log(f"transcribe_error: {type(e).__name__}: {e}")
        log("result: fail")
        _write()
        return 1
    log(f"transcribe_s: {time.time() - t0:.1f}")
    log("device: " + str(WHISPER.get("device")))
    log("compute_type: " + str(WHISPER.get("compute_type")))
    log("model: " + str(WHISPER.get("model")))
    if WHISPER.get("note"):
        log("note: " + str(WHISPER.get("note")))
    if WHISPER.get("error"):
        log("error: " + str(WHISPER.get("error")))
    log("text: " + repr((res.get("text") or "")[:160]))
    speech_check(np, SR, FILLER_PROMPT, decode_audio, word_list, get_lessons, media_dir, stt)
    log("result: ok")
    _write()
    return 0


def speech_check(np, SR, FILLER_PROMPT, decode_audio, word_list, get_lessons, media_dir, stt) -> None:
    """Time 30 seconds of real speech from the lesson audio, with word timestamps like the lessons use."""
    lessons, _ = get_lessons()
    files = [media_dir() / ls["f"] for ls in lessons]
    clip = audio = None
    for clip in files[:10]:  # skip half-downloaded files
        try:
            audio = decode_audio(clip)[: 30 * SR]
            break
        except Exception:
            continue
    if audio is None:
        log("speech: no readable lesson audio yet (run 下载课程.bat or 下载课程.command), skipped")
        return
    t0 = time.time()
    try:
        res = stt(audio, words=True, prompt=FILLER_PROMPT)
    except Exception as e:
        log(f"speech_error: {type(e).__name__}: {e}")
        return
    secs = time.time() - t0
    n = len(word_list(res))
    log(f"speech: {clip.name}, {len(audio) / SR:.0f}s audio, {n} words, {secs:.1f}s to transcribe")
    log("speech_text: " + repr((res.get("text") or "")[:160]))


def _write() -> None:
    text = "\n".join(shrink(line) for line in LINES) + "\n"
    (ROOT / "selfcheck.log").write_text(text, encoding="utf-8")
    log("wrote selfcheck.log")


if __name__ == "__main__":
    sys.exit(main())
