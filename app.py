"""Echo · local English speaking and listening practice (backend)

Run: double-click start.command, or `.venv/bin/python app.py`
then open http://127.0.0.1:8765
"""
from __future__ import annotations

import base64
import csv
import hashlib
import io
import json
import os
import queue
import re
import secrets
import shutil
import sqlite3
import threading
import time
import wave
from functools import lru_cache
from pathlib import Path

import httpx
import numpy as np
import uvicorn
from fastapi import FastAPI, File, Form, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles

ROOT = Path(__file__).resolve().parent
DATA = ROOT / "data"
TRANS = DATA / "transcripts"
RECS = DATA / "recordings"
AI_CACHE = DATA / "ai_cache"
MEDIA_CACHE = DATA / "media"
TTS_CACHE = DATA / "tts"
for d in (DATA, TRANS, RECS, AI_CACHE, MEDIA_CACHE, TTS_CACHE):
    d.mkdir(parents=True, exist_ok=True)
CFG_PATH = ROOT / "config.json"
STATE_PATH = DATA / "progress.json"

DEFAULT_CFG = {
    "media_dir": "~/Downloads/回声课程音频",
    "whisper_model": "mlx-community/whisper-large-v3-turbo",
    "text_provider": "deepseek",
    "stt_engine": "local",
    "providers": {
        "deepseek": {"label": "DeepSeek", "base_url": "https://api.deepseek.com", "api_key": "", "model": "deepseek-flash"},
        "glm": {"label": "GLM (Zhipu)", "base_url": "https://open.bigmodel.cn/api/paas/v4", "api_key": "", "model": ""},
        "omni": {"label": "Qwen-Omni (Bailian, listens to audio)", "base_url": "https://dashscope.aliyuncs.com/compatible-mode/v1", "api_key": "", "model": "qwen3.8-omni-flash"},
        "tts": {"label": "Bailian text-to-speech", "base_url": "https://dashscope.aliyuncs.com/api/v1", "api_key": "", "model": "qwen-audio-3.1-tts-flash", "voice": "Ava_v3.1", "on": False},
    },
}

# English-only voices of qwen-audio-3.1-tts-flash, from the Bailian voice list ("精品英文音色"). American first.
TTS_VOICES = [
    {"id": "Ava_v3.1", "label": "Ava · American, female"},
    {"id": "Abby_v3.1", "label": "Abby · American, female"},
    {"id": "Annie_v3.1", "label": "Annie · American, female"},
    {"id": "Beth_v3.1", "label": "Beth · American, female"},
    {"id": "Betty_v3.1", "label": "Betty · American, female"},
    {"id": "Cally_v3.1", "label": "Cally · American, female"},
    {"id": "Cindy_v3.1", "label": "Cindy · American, female"},
    {"id": "Donna_v3.1", "label": "Donna · American, female"},
    {"id": "Andy_v3.1", "label": "Andy · American, male"},
    {"id": "Brian_v3.1", "label": "Brian · American, male"},
    {"id": "David_v3.1", "label": "David · American, male"},
    {"id": "Emily_v3.1", "label": "Emily · British, female"},
    {"id": "Luna_v3.1", "label": "Luna · British, female"},
    {"id": "Eric_v3.1", "label": "Eric · British, male"},
    {"id": "Luca_v3.1", "label": "Luca · British, male"},
]
TTS_DEFAULT_VOICE = "Ava_v3.1"
TTS_DEFAULT_MODEL = "qwen-audio-3.1-tts-flash"


def load_cfg() -> dict:
    cfg = json.loads(json.dumps(DEFAULT_CFG))
    if CFG_PATH.exists():
        try:
            user = json.loads(CFG_PATH.read_text("utf-8"))
            for k, v in user.items():
                if k == "providers":
                    for pk, pv in v.items():
                        cfg["providers"].setdefault(pk, {}).update({**pv, **({"label": DEFAULT_CFG["providers"][pk]["label"]} if pk in DEFAULT_CFG["providers"] else {})})  # names always come from the code
                else:
                    cfg[k] = v
        except Exception:
            pass
    return cfg


def save_cfg(cfg: dict) -> None:
    CFG_PATH.write_text(json.dumps(cfg, ensure_ascii=False, indent=2), "utf-8")
    try:
        CFG_PATH.chmod(0o600)
    except Exception:
        pass


CFG = load_cfg()
if not CFG_PATH.exists():
    save_cfg(CFG)


def media_dir() -> Path:
    return Path(CFG["media_dir"]).expanduser()


# ---------------------------------------------------------------- lessons
IE_DIR = "IELTS Speaking Shadowing - IELTSCast"
BB_DIR = "BBC The English We Speak"


def _clean(t: str) -> str:
    t = t.replace("’", "'")
    t = re.sub(r"[^\x20-\x7E]", "", t)
    return re.sub(r"\s+", " ", t).strip(" |:-")


def _rows(p: Path) -> list[dict]:
    with open(p, newline="", encoding="utf-8") as f:
        return list(csv.DictReader(f))


def build_lessons() -> list[dict]:
    md = media_dir()
    ie = _rows(md / IE_DIR / "manifest.csv")
    bb_manifest = md / BB_DIR / "manifest.csv"
    bb = _rows(bb_manifest) if bb_manifest.exists() else []  # the BBC feed is often unreachable from mainland China
    lessons = []
    for r in sorted(ie, key=lambda r: r["date"]):
        t = r["title"]
        m = re.search(r"Part\s*([123])", r["url"].replace("_", " ") + " " + t)
        topic = _clean(re.sub(r"^(Episode|Lesson)\s*\d+\s*\|\s*", "", t))
        topic = re.sub(r"^Part\s*[123]\s*:?\s*", "", topic)
        topic = re.sub(r"^Lesson \d+:\s*", "", topic)
        topic = re.sub(r"\s*\(.*?\)\s*$", "", topic)
        topic = re.sub(r"^(Describe|Talk about)\s+", "", topic, flags=re.I)
        topic = topic[:1].upper() + topic[1:]
        part = int(m.group(1)) if m else (2 if re.match(r"^(A|An|Someone|Something)\b", topic) else 1)
        lessons.append({"t": topic, "p": part, "w": "pauses" in r["url"], "f": f"{IE_DIR}/{r['filename']}"})
    skip = ("Beating Speaking Anxiety", "My Song, My Home", "BBC Learning English Pantomime", "IMPORTANT")
    phrases, seen = [], set()
    for r in sorted(bb, key=lambda r: r["date"], reverse=True):
        t = r["title"]
        if any(t.startswith(s) for s in skip) or t.strip().lower() == "the english we speak":
            continue
        if not (md / BB_DIR / r["filename"]).exists():
            continue
        p = _clean(re.sub(r"^The English We Speak:?\s*", "", t, flags=re.I).strip("'\" "))
        p = re.sub(r"- The English We Speak$", "", p).strip(" '-")
        if not p or p.lower() in seen:
            continue
        seen.add(p.lower())
        phrases.append({"x": p[:1].upper() + p[1:], "b": f"{BB_DIR}/{r['filename']}"})
    for i, l in enumerate(lessons):
        l["n"] = i + 1
        if i < len(phrases):
            l.update(phrases[i])
    return lessons


try:
    LESSONS = build_lessons()
    LESSON_ERR = ""
except Exception as e:  # media folder missing
    LESSONS, LESSON_ERR = [], f"Could not read the lesson audio ({e}). Double-click the download script in the project folder, then quit and reopen Echo. Meanwhile you can shadow your own audio in My Materials."


def safe_media(rel: str) -> Path:
    base = media_dir().resolve()
    p = (base / rel).resolve()
    if base not in p.parents and p != base:
        raise HTTPException(400, "That path is outside the materials folder.")
    if not p.is_file():
        raise HTTPException(404, "Could not find this audio file.")
    return p


# ---------------------------------------------------------------- audio decoding
SR = 16000


def decode_audio(src) -> np.ndarray:
    """Decode any audio (path or bytes) to mono float32 16 kHz using PyAV."""
    import av

    container = av.open(io.BytesIO(src) if isinstance(src, (bytes, bytearray)) else str(src))
    resampler = av.AudioResampler(format="s16", layout="mono", rate=SR)
    chunks = []
    for frame in container.decode(audio=0):
        for out in resampler.resample(frame):
            chunks.append(out.to_ndarray().reshape(-1))
    for out in resampler.resample(None):
        chunks.append(out.to_ndarray().reshape(-1))
    container.close()
    if not chunks:
        return np.zeros(0, dtype=np.float32)
    return np.concatenate(chunks).astype(np.float32) / 32768.0


MEDIA_LOCKS: dict[str, threading.Lock] = {}


def seekable_media(p: Path) -> Path:
    """An AAC copy of a lesson MP3 or an imported file, made once and cached in data/media/.

    The lessons are VBR MP3s. WebKit (the Mac app's window) seeks in those by estimate and lands seconds away
    from the Whisper timestamps, more the later in the episode; AAC in MP4 has a frame index and seeks exactly
    (constant +21 ms encoder delay). Imported WAV, FLAC, Ogg or video files are converted the same way so that
    every format plays, and seeks, in WebKit.
    """
    if p.suffix.lower() == ".m4a":
        return p
    import av

    out = MEDIA_CACHE / (hashlib.sha1(str(p).encode()).hexdigest()[:20] + ".m4a")
    with MEDIA_LOCKS.setdefault(str(out), threading.Lock()):
        if out.exists() and out.stat().st_mtime >= p.stat().st_mtime:
            return out
        tmp = out.with_suffix(".tmp.m4a")
        inp = av.open(str(p))
        ins = inp.streams.audio[0]
        dst = av.open(str(tmp), "w", format="mp4", options={"movflags": "faststart"})
        st = dst.add_stream("aac", rate=ins.rate, layout="mono")
        st.bit_rate = 64000
        rs = av.AudioResampler(format="fltp", layout="mono", rate=ins.rate)
        for fr in inp.decode(ins):
            for f in rs.resample(fr):
                dst.mux(st.encode(f))
        for f in rs.resample(None):
            dst.mux(st.encode(f))
        dst.mux(st.encode(None))
        dst.close()
        inp.close()
        tmp.replace(out)
        return out


def wav_bytes(samples: np.ndarray) -> bytes:
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(SR)
        w.writeframes((np.clip(samples, -1, 1) * 32767).astype(np.int16).tobytes())
    return buf.getvalue()


# ---------------------------------------------------------------- cloud ASR
DEEPSEEK_ASR_URL = "https://api.deepseek.com/v1/tools/asr"


async def cloud_asr(samples: np.ndarray) -> str:
    """DeepSeek speech recognition: 16 kHz mono float32 samples in, plain text out.

    It is faster than local Whisper and keeps the learner's grammar mistakes, but returns no word timings,
    so callers only use it where timings are not needed. Any failure raises; the caller falls back to Whisper.
    """
    key = str((CFG["providers"].get("deepseek") or {}).get("api_key") or "").strip()
    if not key:
        raise RuntimeError("No DeepSeek key")
    async with httpx.AsyncClient(timeout=httpx.Timeout(20, connect=8), trust_env=False) as c:
        r = await c.post(
            DEEPSEEK_ASR_URL,
            headers={"Authorization": f"Bearer {key}"},
            files={"file": ("audio.wav", wav_bytes(samples), "audio/wav")},
        )
    if r.status_code != 200:
        raise RuntimeError(f"DeepSeek speech recognition failed {r.status_code}: {r.text[:200]}")
    try:
        data = r.json()
    except Exception as e:
        raise RuntimeError("DeepSeek speech recognition did not return JSON") from e
    text = str(data.get("text") or "").strip() if isinstance(data, dict) else ""
    if not text:
        raise RuntimeError("DeepSeek speech recognition returned no text")
    return text


# ---------------------------------------------------------------- whisper
MODEL_LOCK = threading.Lock()
WHISPER = {"status": "idle", "error": ""}


def use_hf_mirror_if_needed() -> None:
    """The Whisper model downloads from Hugging Face on first use; where that site is unreachable (mainland China), use hf-mirror.com."""
    if os.environ.get("HF_ENDPOINT"):
        return
    hub = Path(os.environ.get("HF_HUB_CACHE") or Path(os.environ.get("HF_HOME") or "~/.cache/huggingface") / "hub").expanduser()
    if (hub / ("models--" + CFG["whisper_model"].replace("/", "--"))).exists():
        return
    try:
        httpx.head("https://huggingface.co", timeout=5)
    except httpx.HTTPError:
        os.environ["HF_ENDPOINT"] = "https://hf-mirror.com"


use_hf_mirror_if_needed()


def whisper_run(audio: np.ndarray, words: bool = False, prompt: str | None = None, max_tokens: int | None = None) -> dict:
    import mlx_whisper

    extra = {"sample_len": max_tokens} if max_tokens else {}

    with MODEL_LOCK:
        WHISPER["status"] = "ready"
        return mlx_whisper.transcribe(
            audio,
            path_or_hf_repo=CFG["whisper_model"],
            language="en",
            word_timestamps=words,
            initial_prompt=prompt,
            condition_on_previous_text=False,
            verbose=None,
            **extra,
        )


def looped(text: str) -> bool:
    """A short clip that Whisper could not make out comes back as one fragment repeated ("A,A,A,A,...")."""
    import zlib

    raw = text.encode("utf-8")
    return len(raw) > 40 and len(raw) / len(zlib.compress(raw)) > 2.4


def to_sentences(result: dict) -> list[dict]:
    words = []
    for seg in result.get("segments", []):
        for w in seg.get("words", []) or []:
            if w.get("word", "").strip():
                words.append(w)
    if not words:
        return [{"s": round(s["start"], 2), "e": round(s["end"], 2), "text": s["text"].strip()} for s in result.get("segments", []) if s["text"].strip()]
    out, cur = [], []

    def flush():
        if cur:
            text = "".join(w["word"] for w in cur).strip()
            out.append({"s": round(cur[0]["start"], 2), "e": round(cur[-1]["end"], 2), "text": text})
            cur.clear()

    for i, w in enumerate(words):
        if cur and (w["start"] - cur[-1]["end"] > 1.2 or len(cur) >= 32):
            flush()
        cur.append(w)
        nxt = words[i + 1] if i + 1 < len(words) else None
        end_punct = re.search(r"[.!?][\"')\]]*$", w["word"].strip())
        if end_punct and len(cur) >= 3:
            flush()
        elif re.search(r"[,;:]$", w["word"].strip()) and len(cur) >= 16 and nxt and nxt["start"] - w["end"] > 0.25:
            flush()
    flush()
    return out


TRANSCRIPT_V = 3  # 2: lines cut at the pauses left for the learner (split_at_pauses); 3: back-to-back repeats dropped (drop_repeats)
SPLIT_GAP = 1.5  # s of silence inside one subtitle line that means the lesson stopped for the learner to repeat


def speech_runs(samples: np.ndarray, gap: float = SPLIT_GAP) -> list[tuple[float, float]]:
    """(start, end) seconds of the stretches of sound in `samples` that are separated by at least `gap` s of silence."""
    loud = np.flatnonzero(_loud_frames(samples))
    if not len(loud):
        return []
    cuts = np.flatnonzero((np.diff(loud) - 1) * 0.03 >= gap)
    starts = np.concatenate(([loud[0]], loud[cuts + 1]))
    ends = np.concatenate((loud[cuts], [loud[-1]])) + 1
    return [(float(a) * 0.03, float(b) * 0.03) for a, b in zip(starts, ends)]


def split_at_pauses(sent: dict, audio: np.ndarray, transcribe) -> list[dict]:
    """Whisper stretches a word across the gap a shadowing lesson leaves for the learner, so one line can hold
    "The pace of life [4 s of silence] The pace of life". Cut such a line at each gap and re-transcribe every piece;
    its own word timings are useless for finding where the cut falls in the text. `transcribe(samples) -> str`."""
    s0 = sent["s"]
    seg = audio[int(s0 * SR): int(sent["e"] * SR)]
    runs = [r for r in speech_runs(seg) if r[1] - r[0] >= 0.3]  # shorter is a breath or a click
    if len(runs) < 2:
        return [sent]
    out = []
    for a, b in runs:
        s, e = round(s0 + max(0.0, a - 0.15), 2), round(min(sent["e"], s0 + b + 0.15), 2)
        text = transcribe(audio[int(s * SR): int(e * SR)]).strip()
        if text:
            out.append({"s": s, "e": e, "text": text})
    return out or [sent]


def drop_repeats(sents: list[dict]) -> tuple[list[dict], list[int]]:
    """A shadowing lesson says a chunk two or three times in a row so the learner can repeat it each time; in the
    sentence list one copy is enough. Returns the kept lines and, for each input line, the index of its kept line."""
    def words(t: str) -> list[str]:
        return re.sub(r"[^a-z0-9' ]+", " ", t.lower().replace("’", "'")).split()

    out, at = [], []
    for st in sents:
        if out and words(st["text"]) == words(out[-1]["text"]):
            at.append(len(out) - 1)
        else:
            at.append(len(out))
            out.append(st)
    return out, at


def whisper_text(samples: np.ndarray) -> str:
    import mlx_whisper

    res = mlx_whisper.transcribe(samples, path_or_hf_repo=CFG["whisper_model"], language="en",
                                 condition_on_previous_text=False, verbose=None)
    return " ".join(s["text"].strip() for s in res.get("segments", [])).strip()


# ---------------------------------------------------------------- fluency metrics
FILLERS = {"um", "umm", "uh", "uhh", "uhm", "erm", "er", "err", "hmm", "hm", "mm", "mmm", "ah", "eh"}
PAUSE = 0.25  # s; silent-pause threshold common in L2 fluency research (de Jong & Bosker 2013)
# Whisper drops disfluencies unless the prompt itself contains them.
FILLER_PROMPT = "Umm, let me think, like, hmm... Okay, uh, so here's what I'm, um, thinking."


def word_list(result: dict) -> list[list]:
    out = []
    for seg in result.get("segments", []):
        for w in seg.get("words", []) or []:
            if w.get("word", "").strip():
                out.append([w["word"].strip(), round(float(w["start"]), 2), round(float(w["end"]), 2), round(float(w.get("probability", 1)), 2)])
    return out


def _loud_frames(samples: np.ndarray) -> np.ndarray:
    n = SR * 3 // 100
    if len(samples) < n:
        return np.zeros(0, dtype=bool)
    frames = samples[: len(samples) // n * n].reshape(-1, n)
    return np.sqrt((frames ** 2).mean(axis=1)) > 0.01


def speech_seconds(samples: np.ndarray) -> float:
    """Seconds of 30 ms frames loud enough to be speech. Near-silent clips make Whisper invent "Thank you."."""
    return float(_loud_frames(samples).sum()) * 0.03


def speech_onset(samples: np.ndarray) -> float | None:
    """When speech starts: the first of 3 loud 30 ms frames in a row (a click or breath is shorter).
    Whisper's first-word timestamp is often snapped to 0, so review grading times recall from this instead."""
    loud = _loud_frames(samples)
    for i in range(len(loud) - 2):
        if loud[i] and loud[i + 1] and loud[i + 2]:
            return round(i * 0.03, 2)
    return None


PITCH_HOP = 160  # 10 ms at 16 kHz


def pitch_track(x: np.ndarray, fmin: float = 70, fmax: float = 400, win: int = 640, thresh: float = 0.25) -> list:
    """F0 in Hz every 10 ms (None when unvoiced), YIN (de Cheveigné & Kawahara 2002) vectorised with numpy.

    A frame is voiced when its cumulative-mean-normalised difference dips under `thresh` within the speech f0 range
    and it is loud enough relative to the clip. 0.25 rather than YIN's 0.1–0.15: male TTS voices left two thirds of
    their frames unvoiced at 0.15 and a yes/no question read as flat. A 5-frame median filter removes single-frame octave jumps.
    """
    if len(x) < win + PITCH_HOP:
        return []
    frames = np.lib.stride_tricks.sliding_window_view(x.astype(np.float64), win)[::PITCH_HOP]
    tmin, tmax = int(SR / fmax), int(SR / fmin)
    w = win - tmax
    n = 1 << int(np.ceil(np.log2(2 * win)))
    head = np.zeros_like(frames)
    head[:, :w] = frames[:, :w]
    corr = np.fft.irfft(np.conj(np.fft.rfft(head, n)) * np.fft.rfft(frames, n), n)[:, : tmax + 1]
    sq = np.concatenate([np.zeros((len(frames), 1)), np.cumsum(frames ** 2, axis=1)], axis=1)
    taus = np.arange(tmax + 1)
    e_tau = sq[:, taus + w] - sq[:, taus]
    d = sq[:, [w]] + e_tau - 2 * corr
    d[:, 0] = 0
    cum = np.cumsum(d[:, 1:], axis=1)
    cmnd = np.ones_like(d)
    cmnd[:, 1:] = d[:, 1:] * taus[1:] / np.maximum(cum, 1e-12)
    rms = np.sqrt((frames ** 2).mean(axis=1))
    loud = rms > max(0.005, 0.05 * rms.max())
    out = np.full(len(frames), np.nan)
    for i in np.nonzero(loud)[0]:
        c = cmnd[i, tmin : tmax + 1]
        below = np.nonzero(c < thresh)[0]
        if not len(below):
            continue
        k = below[0]
        while k + 1 < len(c) and c[k + 1] < c[k]:
            k += 1
        t = k + tmin
        if 0 < k < len(c) - 1:  # parabolic interpolation around the dip
            a, b, cc = c[k - 1], c[k], c[k + 1]
            den = a - 2 * b + cc
            t = t + (0.5 * (a - cc) / den if den else 0)
        out[i] = SR / t
    sm = out.copy()
    for i in range(len(out)):
        win5 = out[max(0, i - 2) : i + 3]
        if not np.isnan(out[i]) and np.count_nonzero(~np.isnan(win5)) >= 3:
            sm[i] = np.nanmedian(win5)
    return [None if np.isnan(v) else round(float(v), 1) for v in sm]


MEDIA_PCM: dict = {}  # path -> samples of the last decoded lesson file (one episode is ~80 MB as float32)


def media_samples(p: Path) -> np.ndarray:
    if MEDIA_PCM.get("path") != str(p):
        MEDIA_PCM.clear()
        MEDIA_PCM.update(path=str(p), samples=decode_audio(p))
    return MEDIA_PCM["samples"]


def fluency(words: list[list]) -> dict:
    """Speech rate, fillers per 100 words and mean length of run, all from Whisper word timestamps.

    Speech rate counts words without fillers over the span from first to last word (pauses included).
    A run is a stretch of words not broken by a silent pause >= PAUSE or a filler.
    """
    toks = [(re.sub(r"[^a-z0-9']", "", w[0].lower()), w[1], w[2]) for w in words]
    toks = [t for t in toks if t[0]]
    n_fill = sum(1 for t in toks if t[0] in FILLERS)
    real = len(toks) - n_fill
    span = toks[-1][2] - toks[0][1] if toks else 0.0
    runs, cur, pauses, prev = [], 0, 0, None
    for w, s, e in toks:
        if prev is not None and s - prev >= PAUSE:
            pauses += 1
            if cur:
                runs.append(cur)
                cur = 0
        if w in FILLERS:
            if cur:
                runs.append(cur)
                cur = 0
        else:
            cur += 1
        prev = e
    if cur:
        runs.append(cur)
    return {
        "words": real,
        "fillers": n_fill,
        "pauses": pauses,
        "span": round(span, 1),
        "wpm": round(real / span * 60, 1) if span > 0 else 0,
        "fillers_per100": round(n_fill / real * 100, 1) if real else 0,
        "pauses_per100": round(pauses / real * 100, 1) if real else 0,
        "mlr": round(real / len(runs), 1) if runs else 0,
        "reliable": real >= 20 and span >= 10 and not garbled(toks, real / span * 60 if span > 0 else 0),
        "garbled": garbled(toks, real / span * 60 if span > 0 else 0),
    }


def garbled(toks: list, wpm: float) -> bool:
    """Whisper sometimes loops on bad audio ("domain domain domain ..."). Such a transcript must not reach the curves
    or the stuck-point cards: the same word 6+ times in a row, the same 2-4 word phrase 4+ times in a row,
    or a speech rate no speaker reaches (over 300 words a minute)."""
    ws = [t[0] for t in toks]
    if wpm > 300:
        return True
    for n in (1, 2, 3, 4):
        need = 6 if n == 1 else 4
        for i in range(len(ws) - n * need + 1):
            g = ws[i : i + n]
            if all(ws[i + k * n : i + k * n + n] == g for k in range(need)):
                return True
    return False


STOP = 2.0  # s; a silence this long in a monologue counts as getting stuck


def stop_spans(samples: np.ndarray) -> list[tuple[float, float]]:
    """Silences of STOP seconds or more, from the audio itself rather than Whisper's word timings, which often stretch
    over silences. Speech is 3+ loud 30 ms frames in a row (as in speech_onset), so clicks and breaths stay silence."""
    loud = _loud_frames(samples)
    if not len(loud):
        return []
    speech = loud & np.roll(loud, -1) & np.roll(loud, -2)
    speech[-2:] = False
    for k in (1, 2):  # mark all three frames of each 3-frame run, not just the first
        speech[k:] |= speech[:-k].copy() & loud[k:]
    out, i = [], 0
    while i < len(speech):
        if speech[i]:
            i += 1
            continue
        j = i
        while j < len(speech) and not speech[j]:
            j += 1
        if (j - i) * 0.03 >= STOP:
            out.append((round(i * 0.03, 2), round(j * 0.03, 2)))
        i = j
    return out


def stop_metrics(samples: np.ndarray, spans: list[tuple[float, float]]) -> dict:
    """Stops in a monologue, including a slow start and going quiet before the end. flow_s = seconds not spent stopped."""
    dur = len(samples) / SR
    stopped = sum(e - s for s, e in spans)
    longest, run_start = 0.0, 0.0
    for s, e in spans:
        longest = max(longest, s - run_start)
        run_start = e
    if run_start < dur:
        longest = max(longest, dur - run_start)
    return {"stops": len(spans), "stopped_s": round(stopped, 1), "flow_s": round(max(0.0, dur - stopped), 1), "longest_s": round(longest, 1)}


def stuck_points(words: list[list], spans: list[tuple[float, float]]) -> list[dict]:
    """Stops in the middle of a sentence (the word before has no . ? ! other than "..."), with the words around them: where the
    speaker got stuck looking for a way to say something. Stops before the first or after the last word are left out."""
    out = []
    for s, e in spans:
        before = [w for w in words if w[2] <= s + 0.3]
        after = [w for w in words if w[1] >= e - 0.3]
        # Whisper writes a trailing-off word as "the..." — that is the speaker stuck, not a sentence end
        if not before or not after or re.search(r"(?<!\.\.)[.?!]$", before[-1][0]):
            continue
        out.append({"at": s, "secs": round(e - s, 1), "before": " ".join(w[0] for w in before[-8:]), "after": " ".join(w[0] for w in after[:6])})
    return out[:8]


# ---------------------------------------------------------------- recordings archive
CURVE_KINDS = {"talk", "baseline", "r432", "solo"}  # free monologues: the only kinds whose metrics go on the curves
KINDS = CURVE_KINDS | {"chat", "shadow", "chunk", "review", "pron", "course", "dictation", "words"}
REC_INDEX: dict[str, dict] = {}


def rec_summary(d: dict) -> dict:
    return {k: v for k, v in d.items() if k != "words"}


def load_recordings() -> None:
    for p in RECS.glob("*.json"):
        try:
            d = json.loads(p.read_text("utf-8"))
            REC_INDEX[d["id"]] = rec_summary(d)
        except Exception:
            continue


def save_recording(raw: bytes, filename: str, samples: np.ndarray, res: dict, text: str, kind: str, line: str, meta: dict) -> dict:
    rid = time.strftime("%Y%m%d-%H%M%S") + "-" + secrets.token_hex(2)
    suf = Path(filename or "").suffix.lower()
    ext = suf if suf in (".webm", ".m4a", ".ogg", ".wav") else ".webm"
    (RECS / (rid + ext)).write_bytes(raw)
    words = word_list(res)
    spans = stop_spans(samples) if kind in CURVE_KINDS else []
    d = {
        "id": rid,
        "t": int(time.time() * 1000),
        "date": time.strftime("%Y-%m-%d"),
        "kind": kind,
        "line": line,
        "meta": meta,
        "audio": rid + ext,
        "duration": round(len(samples) / SR, 1),
        "text": text,
        "metrics": {**fluency(words), **(stop_metrics(samples, spans) if kind == "solo" else {})},
        "stuck": [],
        "words": words,
    }
    if kind in CURVE_KINDS and not d["metrics"]["garbled"]:
        d["stuck"] = stuck_points(words, spans)
    tmp = RECS / (rid + ".tmp")
    tmp.write_text(json.dumps(d, ensure_ascii=False), "utf-8")
    tmp.replace(RECS / (rid + ".json"))
    REC_INDEX[rid] = rec_summary(d)
    return d


def rec_path(rid: str, suffix: str) -> Path:
    if not re.fullmatch(r"[\w-]+", rid) or rid not in REC_INDEX:
        raise HTTPException(404, "Could not find this recording.")
    return RECS / (REC_INDEX[rid]["audio"] if suffix == "audio" else rid + ".json")


load_recordings()


def tpath(rel: str) -> Path:
    key = re.sub(r"[^\w\-.]+", "_", rel)[-180:]
    return TRANS / f"{key}.json"


def transcribe_file_inproc(rel: str) -> None:
    """Runs in a separate process (see __main__) so batch work never blocks live speech-to-text."""
    import mlx_whisper

    p = safe_media(rel)
    audio = decode_audio(p)
    res = mlx_whisper.transcribe(audio, path_or_hf_repo=CFG["whisper_model"], language="en", word_timestamps=True,
                                 condition_on_previous_text=False, verbose=None)
    sents, _ = drop_repeats([p for st in to_sentences(res) for p in split_at_pauses(st, audio, whisper_text)])
    data = {"file": rel, "v": TRANSCRIPT_V, "duration": round(len(audio) / SR, 2), "sentences": sents, "created": time.time()}
    tmp = tpath(rel).with_suffix(".tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False), "utf-8")
    tmp.replace(tpath(rel))


LAST_ACTIVE = [0.0]
CURRENT: dict = {}
_seq = [0]
JOBS: "queue.PriorityQueue[tuple[int, int, str]]" = queue.PriorityQueue()
JOB_STATE: dict[str, str] = {}
IDLE_BEFORE_BACKGROUND = 180  # seconds without live use before background transcription resumes


def mark_active():
    """Live use (recording, AI calls) pauses background transcription so speech-to-text stays fast."""
    LAST_ACTIVE[0] = time.time()
    cur = CURRENT.get("job")
    if cur and cur[0] == 1 and CURRENT.get("proc") and CURRENT["proc"].poll() is None:
        CURRENT["killed"] = True
        CURRENT["proc"].terminate()


def transcribe_file(prio: int, rel: str) -> None:
    import subprocess
    import sys

    safe_media(rel)
    JOB_STATE[rel] = "running"
    proc = subprocess.Popen([sys.executable, str(ROOT / "app.py"), "--transcribe", rel], stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True)
    CURRENT.update({"job": (prio, rel), "proc": proc, "killed": False})
    _, err = proc.communicate()
    killed = CURRENT.get("killed")
    CURRENT.clear()
    if killed:
        JOB_STATE[rel] = "queued"
        _seq[0] += 1
        JOBS.put((prio, _seq[0], rel))
        return
    if proc.returncode != 0 or not tpath(rel).exists():
        raise RuntimeError(((err or "Transcription failed").strip().splitlines() or ["Transcription failed"])[-1][:200])
    JOB_STATE[rel] = "done"


def worker():
    while True:
        prio, seq, rel = JOBS.get()
        if tpath(rel).exists():
            JOB_STATE[rel] = "done"
            continue
        if prio == 1 and time.time() - LAST_ACTIVE[0] < IDLE_BEFORE_BACKGROUND:
            JOBS.put((prio, seq, rel))
            time.sleep(5)
            continue
        try:
            transcribe_file(prio, rel)
        except Exception as e:  # keep going
            JOB_STATE[rel] = "error: " + str(e)[:200]
            WHISPER["error"] = str(e)[:300]


threading.Thread(target=worker, daemon=True).start()


def warmup():
    try:
        whisper_run(np.zeros(SR, dtype=np.float32))
    except Exception as e:
        WHISPER["error"] = str(e)[:300]


def enqueue(rel: str, front: bool = False):
    if tpath(rel).exists():
        return
    st = JOB_STATE.get(rel)
    if st == "running":
        return
    if st == "queued" and not front:
        return
    JOB_STATE[rel] = "queued"
    _seq[0] += 1
    JOBS.put((0 if front else 1, _seq[0], rel))


# ---------------------------------------------------------------- the learner's own audio
MY_DIR = "我的素材"
AUDIO_EXT = {".mp3", ".m4a", ".aac", ".wav", ".flac", ".ogg", ".opus", ".webm", ".mp4", ".mov"}
_BAD_NAME = re.compile(r'[\x00-\x1f\x7f/\\:*?"<>|]')


def my_dir() -> Path:
    return media_dir() / MY_DIR


def materials() -> list[dict]:
    """Audio and text files under <media_dir>/我的素材/, in subfolders too. Not lessons: they have no number, phrase or progress flags.
    folder = the subfolder they sit in ('' for the top); kind = audio | text (text needs no subtitles)."""
    d = my_dir()
    if not d.is_dir():
        return []
    out = []
    for p in d.rglob("*"):
        if not p.is_file() or any(part.startswith(".") for part in p.relative_to(d).parts):
            continue
        ext = p.suffix.lower()
        if ext not in AUDIO_EXT and ext != ".txt":
            continue
        rel = f"{MY_DIR}/{p.relative_to(d).as_posix()}"
        st = p.stat()
        kind = "text" if ext == ".txt" else "audio"
        out.append({"f": rel, "t": re.sub(r"[\s_]+", " ", p.stem).strip() or p.stem, "size": st.st_size, "added": st.st_mtime,
                    "folder": p.parent.relative_to(d).as_posix() if p.parent != d else "", "kind": kind,
                    "status": "done" if kind == "text" or tpath(rel).exists() else JOB_STATE.get(rel, "missing")})
    return sorted(out, key=lambda m: -m["added"])


def my_folders() -> list[str]:
    d = my_dir()
    if not d.is_dir():
        return []
    return sorted(p.relative_to(d).as_posix() for p in d.rglob("*") if p.is_dir() and not any(x.startswith(".") for x in p.relative_to(d).parts))


def my_subdir(folder: str) -> Path:
    """A subfolder of 我的素材 named by the learner; never outside it."""
    d = my_dir()
    parts = [_BAD_NAME.sub("_", x).strip(" .") for x in str(folder or "").replace("\\", "/").split("/")]
    parts = [x for x in parts if x and x != ".."]
    sub = d.joinpath(*parts) if parts else d
    if d.resolve() not in [sub.resolve(), *sub.resolve().parents]:
        raise HTTPException(400, "That folder is outside My Materials.")
    return sub


def free_name(d: Path, name: str) -> Path:
    stem, ext = os.path.splitext(_BAD_NAME.sub("_", Path(name).name).strip(" ."))
    p, i = d / f"{stem or 'audio'}{ext.lower()}", 2
    while p.exists():
        p, i = d / f"{stem or 'audio'} ({i}){ext.lower()}", i + 1
    return p


# ---------------------------------------------------------------- API usage & cost
USAGE_PATH = DATA / "usage.jsonl"
# 元 per 1M tokens: (input cache miss, input cache hit, output). Official list prices read 2026-10-23;
# DeepSeek charges double in its peak hours (see is_deepseek_peak). Unknown models are logged without a cost.
PRICES = {
    "deepseek-flash": (1.0, 0.02, 4.0),
    "deepseek-v4-pro": (4.5, 0.15, 13.5),
    "qwen3.8-omni-flash": (0.8, 0.1, 2.7),
}


def is_deepseek_peak(t: float) -> bool:
    """Beijing time Mon–Fri 9:00–12:00 and 14:00–18:00 (public holidays are ignored here)."""
    bj = time.gmtime(t + 8 * 3600)
    return bj.tm_wday < 5 and (9 <= bj.tm_hour < 12 or 14 <= bj.tm_hour < 18)


def log_usage(p: dict, usage: dict | None) -> None:
    if not usage:
        return
    now = time.time()
    tin, tout = int(usage.get("prompt_tokens") or 0), int(usage.get("completion_tokens") or 0)
    cached = int(usage.get("prompt_cache_hit_tokens") or (usage.get("prompt_tokens_details") or {}).get("cached_tokens") or 0)
    price = PRICES.get(p.get("model", ""))
    cost = None
    if price:
        k = 2 if p["model"].startswith("deepseek") and is_deepseek_peak(now) else 1
        cost = round(((tin - cached) * price[0] + cached * price[1] + tout * price[2]) / 1e6 * k, 6)
    row = {"t": int(now), "month": time.strftime("%Y-%m"), "provider": p.get("label", ""), "model": p.get("model", ""),
           "in": tin, "cached": cached, "out": tout, "cost": cost}
    with open(USAGE_PATH, "a", encoding="utf-8") as f:
        f.write(json.dumps(row, ensure_ascii=False) + "\n")


# ---------------------------------------------------------------- offline dictionary (ECDICT)
DICT_DB = DATA / "dict" / "ecdict.sqlite"
DICT_MISSING = "The offline dictionary is not built yet: in the project folder run .venv/bin/python tools/build_dict.py"
DICT_TAGS = {
    "zk": "zk",
    "gk": "gk",
    "cet4": "CET-4",
    "cet6": "CET-6",
    "ky": "ky",
    "toefl": "TOEFL",
    "ielts": "IELTS",
    "gre": "GRE",
}
FORM_TYPES = {
    "p": "past tense",
    "d": "past participle",
    "i": "-ing form",
    "3": "-s form",
    "s": "plural",
    "r": "comparative",
    "t": "superlative",
}
FORM_TYPE_ORDER = ("p", "d", "i", "3", "s", "r", "t")


def _dict_norm(w: str) -> str:
    """Lower case, one kind of apostrophe, no leading/trailing non-letters, no final 's."""
    w = (w or "").lower().replace("’", "'")
    while w and not w[0].isalpha():
        w = w[1:]
    while w and not w[-1].isalpha():
        w = w[:-1]
    if w.endswith("'s"):
        w = w[:-2]
    return w


def _dict_exchange(exchange: str) -> dict[str, str]:
    out = {}
    for part in (exchange or "").split("/"):
        if ":" in part:
            typ, val = part.split(":", 1)
            out.setdefault(typ.strip(), val.strip())
    return out


def _dict_types(raw: str) -> list[str]:
    got = {ch for ch in (raw or "") if ch in FORM_TYPES}
    return [t for t in FORM_TYPE_ORDER if t in got]


def _dict_summary(row) -> dict:
    zh = [x.strip() for x in (row[2] or "").split("\\n")]
    return {
        "w": row[0],
        "phonetic": row[1] or "",
        "zh": [x for x in zh if x][:6],
        "tags": [DICT_TAGS[t] for t in (row[3] or "").split() if t in DICT_TAGS],
    }


def _dict_rows(con: sqlite3.Connection, k: str) -> list:
    rows = con.execute(
        "SELECT word, phonetic, translation, tag, frq, exchange FROM words "
        "WHERE k = ? ORDER BY rowid",
        (k,),
    ).fetchall()
    # 同一个 k 下优先词本身全小写的行，再优先有词频且词频更小的行
    rows.sort(key=lambda r: (0 if r[0] == r[0].lower() else 1, 0 if (r[4] or 0) > 0 else 1, r[4] or 0))
    return rows


def _dict_from_forms(con: sqlite3.Connection, form: str):
    """The base form of `form` from the forms table; with several candidates, the most frequent base form."""
    best = None
    for lemma, types in con.execute(
        "SELECT lemma, types FROM forms WHERE form = ? ORDER BY rowid", (form,)
    ).fetchall():
        rows = _dict_rows(con, lemma.lower())
        if not rows:
            continue
        row = rows[0]
        frq = int(row[4] or 0)
        key = (0 if frq > 0 else 1, frq)
        if best is None or key < best[0]:
            best = (key, lemma, row, types)
    return best


def _dict_lookup(con: sqlite3.Connection, norm: str) -> dict:
    rows = _dict_rows(con, norm)
    direct = rows[0] if rows else None

    lemma_name, lemma_row, types_raw = "", None, ""
    if direct:
        exchange = _dict_exchange(direct[5])
        lemma_name = exchange.get("0", "")
        types_raw = exchange.get("1", "")

    if lemma_name:
        lemma_rows = _dict_rows(con, lemma_name.lower())
        if lemma_rows:
            lemma_row = lemma_rows[0]
        if lemma_name.lower() == norm:
            lemma_name, lemma_row = "", None
    else:
        hit = _dict_from_forms(con, norm)
        if hit and hit[1].lower() != norm:
            _, lemma_name, lemma_row, types_raw = hit

    if lemma_name and lemma_row is None:
        lemma_name = ""

    base = direct or lemma_row
    if base is None:
        return {"found": False}

    summary = _dict_summary(base)
    out = {
        "found": True,
        "w": summary["w"],
        "phonetic": summary["phonetic"],
        "zh": summary["zh"],
        "tags": summary["tags"],
        "frq": int(base[4] or 0),
    }

    types = _dict_types(types_raw) if lemma_name else []
    out["form_zh"] = (
        "/".join(FORM_TYPES[t] for t in types) + f" of {lemma_row[0]}" if lemma_row and types else ""
    )
    out["lemma"] = _dict_summary(lemma_row) if lemma_row else None
    return out


@lru_cache(maxsize=4096)
def _dict_cached(norm: str) -> dict:
    if not DICT_DB.exists():
        raise HTTPException(503, DICT_MISSING)
    con = sqlite3.connect(DICT_DB.resolve().as_uri() + "?mode=ro", uri=True)
    try:
        return _dict_lookup(con, norm)
    finally:
        con.close()


def dict_lookup(w: str) -> dict:
    norm = _dict_norm(w)
    if not norm:
        return {"found": False}
    return _dict_cached(norm)


# ---------------------------------------------------------------- LLM proxy
def provider(name: str) -> dict:
    p = CFG["providers"].get(name)
    if not p or not p.get("api_key") or not p.get("model"):
        raise HTTPException(400, f"Add the API key and model for {(p or {}).get('label', name)} in Settings first.")
    return p


def extract_json(text: str):
    text = text.strip()
    m = re.search(r"```(?:json)?\s*(.*?)```", text, re.S)
    if m:
        text = m.group(1).strip()
    try:
        return json.loads(text)
    except Exception:
        pass
    a = min([i for i in (text.find("{"), text.find("[")) if i >= 0], default=-1)
    b = max(text.rfind("}"), text.rfind("]"))
    if a >= 0 and b > a:
        try:
            return json.loads(text[a : b + 1])
        except Exception:
            pass
    raise HTTPException(502, "The AI answer came back in the wrong format. Try again.")


async def chat_completion(p: dict, messages: list, want_json: bool, stream: bool = False, temperature: float = 0.6, think: bool = True) -> str:
    url = p["base_url"].rstrip("/") + "/chat/completions"
    body = {"model": p["model"], "messages": messages, "temperature": temperature}
    if not think and "deepseek" in p["base_url"]:
        # DeepSeek thinks by default; for short fixed-format tasks the hidden reasoning costs several times the answer
        body["thinking"] = {"type": "disabled"}
    if stream:
        body["stream"] = True
        body["stream_options"] = {"include_usage": True}
    headers = {"Authorization": f"Bearer {p['api_key']}", "Content-Type": "application/json"}
    try:
        async with httpx.AsyncClient(timeout=httpx.Timeout(120, connect=15)) as c:
            if not stream:
                r = await c.post(url, json=body, headers=headers)
                if r.status_code >= 400:
                    raise HTTPException(502, f"{p.get('label')} returned an error {r.status_code}: {r.text[:300]}")
                data = r.json()
                log_usage(p, data.get("usage"))
                return data["choices"][0]["message"]["content"] or ""
            parts, usage = [], None
            async with c.stream("POST", url, json=body, headers=headers) as r:
                if r.status_code >= 400:
                    txt = (await r.aread()).decode("utf-8", "ignore")
                    raise HTTPException(502, f"{p.get('label')} returned an error {r.status_code}: {txt[:300]}")
                async for line in r.aiter_lines():
                    if not line.startswith("data:"):
                        continue
                    data = line[5:].strip()
                    if data == "[DONE]":
                        break
                    try:
                        chunk = json.loads(data)
                        usage = chunk.get("usage") or usage
                        ch = chunk.get("choices")
                        if ch and ch[0].get("delta", {}).get("content"):
                            parts.append(ch[0]["delta"]["content"])
                    except Exception:
                        continue
            log_usage(p, usage)
            return "".join(parts)
    except httpx.HTTPError as e:
        raise HTTPException(502, f"Could not reach {p.get('label')}: {e.__class__.__name__}. Check the network and the API address.")


# ---------------------------------------------------------------- TTS
# Qwen3-TTS 非实时 HTTP：POST {base_url}/services/aigc/multimodal-generation/generation
# body: {"model": "qwen3-tts-flash", "input": {"text": ..., "voice": ..., "language_type": "English"}}
# 返回 output.audio.url（24 小时有效，wav）或 output.audio.data（Base64）。
TTS_PATH = "/services/aigc/multimodal-generation/generation"


def tts_conf(require_on: bool = True) -> dict:
    """The TTS provider, falling back to the Qwen-Omni key when its own key is blank."""
    p = CFG["providers"].get("tts") or {}
    if require_on and not p.get("on"):
        raise HTTPException(400, "Bailian text-to-speech is off. Turn it on in Settings › Read-aloud voice.")
    key = str(p.get("api_key") or "").strip()
    if not key:
        key = str((CFG["providers"].get("omni") or {}).get("api_key") or "").strip()
    if not key:
        raise HTTPException(400, "Bailian text-to-speech has no API key. Add one in Settings, or set up the Qwen-Omni key first.")
    return {
        "api_key": key,
        "base_url": str(p.get("base_url") or "https://dashscope.aliyuncs.com/api/v1").strip().rstrip("/"),
        "model": str(p.get("model") or TTS_DEFAULT_MODEL).strip() or TTS_DEFAULT_MODEL,
        "voice": str(p.get("voice") or TTS_DEFAULT_VOICE).strip() or TTS_DEFAULT_VOICE,
    }


_TTS_MIME = {
    ".wav": "audio/wav",
    ".mp3": "audio/mpeg",
    ".ogg": "audio/ogg",
    ".m4a": "audio/mp4",
    ".aac": "audio/aac",
    ".webm": "audio/webm",
}


def _tts_audio_type(raw: bytes, content_type: str = "", url: str = "") -> tuple[str, str]:
    """Trust the bytes first, then Content-Type / URL, so a cached file gets a playable MIME type."""
    ct = (content_type or "").split(";")[0].strip().lower()
    ct_map = {
        "audio/wav": "wav", "audio/x-wav": "wav", "audio/wave": "wav",
        "audio/mpeg": "mp3", "audio/mp3": "mp3", "audio/ogg": "ogg",
        "audio/mp4": "m4a", "audio/aac": "aac", "audio/webm": "webm",
    }
    if ct in ct_map:
        ext = ct_map[ct]
    elif raw[:4] == b"RIFF" and raw[8:12] == b"WAVE":
        ext = "wav"
    elif raw[:4] == b"OggS":
        ext = "ogg"
    elif raw[:3] == b"ID3" or (len(raw) > 1 and raw[0] == 0xFF and (raw[1] & 0xE0) == 0xE0):
        ext = "mp3"
    elif raw[4:8] == b"ftyp":
        ext = "m4a"
    else:
        ext = ""
    if not ext:
        tail = url.split("?", 1)[0].rsplit(".", 1)[-1].lower() if "." in url.split("?", 1)[0] else ""
        ext = tail if tail in ("wav", "mp3", "ogg", "m4a", "aac", "webm") else "wav"
    suffix = "." + ext
    return ext, _TTS_MIME.get(suffix, "audio/wav")


def _tts_cached(digest: str) -> tuple[Path, str] | None:
    for suffix, mime in _TTS_MIME.items():
        p = TTS_CACHE / (digest + suffix)
        if p.exists() and p.stat().st_size:
            return p, mime
    return None


async def tts_audio(text: str, voice: str, model: str, base_url: str, key: str, use_cache: bool = True) -> tuple[Path, str]:
    """Synthesize via Qwen3-TTS and cache the audio under data/tts/<sha256(model+voice+text)>."""
    digest = hashlib.sha256(json.dumps([model, voice, text], ensure_ascii=False, separators=(",", ":")).encode("utf-8")).hexdigest()
    if use_cache:
        hit = _tts_cached(digest)
        if hit:
            return hit

    # Qwen-Audio-TTS (the current model) and the older Qwen3-TTS sit behind different paths and take different inputs.
    if model.startswith("qwen-audio"):
        url = base_url + "/services/audio/tts/SpeechSynthesizer"
        body = {"model": model, "input": {"text": text, "voice": voice, "format": "wav", "sample_rate": 24000}}
    else:
        url = base_url + TTS_PATH
        body = {"model": model, "input": {"text": text, "voice": voice, "language_type": "English"}}
    headers = {"Authorization": f"Bearer {key}", "Content-Type": "application/json"}
    # trust_env=False: a malformed NO_PROXY entry with IPv6 can make httpx reject every client in this environment.
    try:
        async with httpx.AsyncClient(timeout=httpx.Timeout(20, connect=10), trust_env=False) as c:
            r = await c.post(url, json=body, headers=headers)
            if r.status_code >= 400:
                detail, code = "", ""
                try:
                    j = r.json()
                    code = str(j.get("code") or "")
                    detail = str(j.get("message") or code or "")
                except Exception:
                    detail = r.text[:200]
                if code == "AllocationQuota.FreeTierOnly":
                    detail = "The free Bailian quota is used up. Top up, or turn off free-quota-only mode in the Bailian console."
                elif code == "InvalidApiKey":
                    detail = "The Bailian API key is not valid. Enter it again."
                detail = re.sub(r"sk-[A-Za-z0-9_-]+", "sk-***", detail)[:200]
                raise HTTPException(502, f"Bailian text-to-speech failed ({r.status_code}): {detail or 'the service returned an error'}")
            try:
                data = r.json()
            except ValueError:
                raise HTTPException(502, "Bailian text-to-speech did not return JSON.")
            if not isinstance(data, dict):
                raise HTTPException(502, "Bailian text-to-speech returned an unexpected format.")
            audio = (data.get("output") or {}).get("audio") or {}
            audio_url = str(audio.get("url") or "")
            b64 = str(audio.get("data") or "")
            content_type = ""
            if audio_url:
                a = await c.get(audio_url)
                if a.status_code >= 400:
                    raise HTTPException(502, f"Could not download the Bailian audio ({a.status_code}).")
                raw, content_type = a.content, a.headers.get("content-type", "")
            elif b64:
                raw = base64.b64decode(b64.split(",", 1)[-1])
            else:
                raise HTTPException(502, "Bailian returned no audio. Try again later.")
    except HTTPException:
        raise
    except httpx.TimeoutException:
        raise HTTPException(502, "Bailian text-to-speech timed out (20 s). Try again later.")
    except httpx.InvalidURL:
        raise HTTPException(502, "The Bailian text-to-speech address is wrong. Check Settings.")
    except httpx.HTTPError as e:
        raise HTTPException(502, f"Could not reach Bailian text-to-speech: {e.__class__.__name__}. Check the network and try again.")
    except (ValueError, base64.binascii.Error):
        raise HTTPException(502, "Could not decode the Bailian audio.")

    if not raw:
        raise HTTPException(502, "Bailian returned empty audio. Try again later.")
    ext, mime = _tts_audio_type(raw, content_type, audio_url)
    path = TTS_CACHE / f"{digest}.{ext}"
    tmp = TTS_CACHE / f".{digest}.{os.getpid()}.{time.time_ns()}.tmp"
    tmp.write_bytes(raw)
    tmp.replace(path)
    return path, mime


# ---------------------------------------------------------------- app
app = FastAPI()


@app.get("/api/dict")
def api_dict(w: str = ""):
    """Offline ECDICT entry for a word, with its dictionary form when it is inflected."""
    return dict_lookup(w)


@app.post("/api/tts")
async def api_tts(req: Request):
    mark_active()
    try:
        body = await req.json()
    except ValueError:
        raise HTTPException(400, "Bad request: JSON expected.")
    if not isinstance(body, dict):
        raise HTTPException(400, "Bad request: a JSON object expected.")
    text = str(body.get("text") or "").strip()
    if not text:
        raise HTTPException(400, "There is no text to read aloud.")
    if len(text) > 600:
        raise HTTPException(400, f"Read-aloud takes at most 600 characters at a time (this is {len(text)}). Split it up.")
    p = tts_conf()
    voice = str(body.get("voice") or p["voice"]).strip() or p["voice"]
    path, mime = await tts_audio(text, voice, p["model"], p["base_url"], p["api_key"])
    return FileResponse(path, media_type=mime)


@app.get("/api/tts/voices")
def api_tts_voices():
    return {"voices": TTS_VOICES}


@app.get("/api/lessons")
def api_lessons():
    return {"lessons": LESSONS, "error": LESSON_ERR}


@app.get("/api/media")
def api_media(path: str):
    p = seekable_media(safe_media(path))
    return FileResponse(p, media_type="audio/mp4")  # seekable_media always hands back an .m4a


@app.get("/api/transcript")
def api_transcript(path: str, ensure: int = 0):
    tp = tpath(path)
    if tp.exists():
        return json.loads(tp.read_text("utf-8"))
    if ensure:
        safe_media(path)
        if JOB_STATE.get(path) != "running":
            mark_active()
        enqueue(path, front=True)
    st = JOB_STATE.get(path, "missing")
    return {"status": st, "queue": JOBS.qsize()}


@app.post("/api/transcribe_all")
def api_transcribe_all():
    n = 0
    for l in LESSONS:
        for k in ("f", "b"):
            if l.get(k) and not tpath(l[k]).exists():
                enqueue(l[k])
                n += 1
    for m in materials():
        if m["status"] == "missing":
            enqueue(m["f"])
            n += 1
    return {"queued": n}


@app.get("/api/materials")
def api_materials():
    """The learner's own audio and texts. Audio dropped into the folder by hand is picked up here and queued for subtitles,
    ahead of the lesson backlog: the learner just added it and wants to practise it."""
    items = materials()
    for m in items:
        if m["status"] == "missing":
            enqueue(m["f"], front=True)
            m["status"] = JOB_STATE.get(m["f"], "missing")
    return {"dir": str(my_dir()), "items": items, "folders": my_folders(), "exts": sorted(AUDIO_EXT)}


@app.post("/api/materials")
async def api_materials_add(files: list[UploadFile] = File(...), folder: str = Form("")):
    bad = [f.filename for f in files if Path(f.filename or "").suffix.lower() not in AUDIO_EXT | {".txt"}]
    if bad:
        raise HTTPException(400, "These files are not a supported audio or text format: " + ", ".join(bad) + ". Use mp3, m4a, wav, flac, ogg, mp4 or txt.")
    d = my_subdir(folder)
    d.mkdir(parents=True, exist_ok=True)
    added = []
    for f in files:
        dest = free_name(d, f.filename)
        part = dest.with_name(dest.name + ".part")

        def copy(src=f.file, part=part):
            with open(part, "wb") as out:
                shutil.copyfileobj(src, out, 1 << 20)

        await run_blocking(copy)
        part.replace(dest)
        added.append(f"{MY_DIR}/{dest.relative_to(my_dir()).as_posix()}")
        if dest.suffix.lower() != ".txt":
            enqueue(added[-1], front=True)
    return {"added": added, **api_materials()}


@app.post("/api/materials/text")
async def api_materials_text(req: Request):
    """Paste text: saved as <title>.txt in the chosen folder, practised sentence by sentence with read-aloud."""
    body = await req.json()
    text = str(body.get("text") or "").strip()
    if not re.search(r"[A-Za-z]", text):
        raise HTTPException(400, "Paste some English text first.")
    if len(text) > 50000:
        raise HTTPException(400, "That text is too long. Paste at most 50,000 characters at a time.")
    title = str(body.get("title") or "").strip() or " ".join(re.findall(r"[A-Za-z']+", text)[:6]) or "text"
    d = my_subdir(str(body.get("folder") or ""))
    d.mkdir(parents=True, exist_ok=True)
    dest = free_name(d, title[:60] + ".txt")
    dest.write_text(text, "utf-8")
    return {"added": [f"{MY_DIR}/{dest.relative_to(my_dir()).as_posix()}"], **api_materials()}


@app.get("/api/materials/text")
def api_materials_text_get(path: str):
    p = safe_media(path)
    if p.suffix.lower() != ".txt":
        raise HTTPException(400, "Not a text file.")
    return {"text": p.read_text("utf-8", errors="replace")}


@app.post("/api/materials/folder")
async def api_materials_folder(req: Request):
    body = await req.json()
    name = str(body.get("name") or "").strip()
    if not name:
        raise HTTPException(400, "Give the folder a name.")
    my_subdir(name).mkdir(parents=True, exist_ok=True)
    return api_materials()


@app.post("/api/materials/reveal")
def api_materials_reveal():
    """Opens the folder in Finder (Explorer on Windows) so files can be dragged in."""
    import subprocess
    import sys

    d = my_dir()
    d.mkdir(parents=True, exist_ok=True)
    if sys.platform == "win32":
        os.startfile(d)  # type: ignore[attr-defined]
    else:
        subprocess.Popen(["open" if sys.platform == "darwin" else "xdg-open", str(d)])
    return {"dir": str(d)}


@app.post("/api/stt")
async def api_stt(audio: UploadFile = File(...), ref: str = Form(""), kind: str = Form(""), line: str = Form("daily"), meta: str = Form("{}"), cloud: str = Form("")):
    """Speech to text. With `kind`, the recording is archived with word timestamps and fluency metrics.

    `ref` (the sentence the learner was meant to say) is deliberately NOT given to Whisper as a prompt:
    with it, half-said words like "car" / "lang" come back as "career" / "language" and score 100%.

    DeepSeek ASR is used only where word timings are not needed: short course lines, chat, review and chunk
    recordings, or an explicit cloud=1. The 60-second course monologue (seg=fast), talk, baseline, r432, solo,
    shadow and pron always stay on local Whisper. Any cloud failure silently falls back to Whisper.
    """
    mark_active()
    raw = await audio.read()
    try:
        samples = decode_audio(raw)
    except Exception:
        raise HTTPException(400, "Could not decode this recording. Record it again.")
    if len(samples) < SR * 0.3 or speech_seconds(samples) < 0.25:
        return {"text": "", "words": []}
    if kind and kind not in KINDS:
        raise HTTPException(400, "Unknown recording type")
    try:
        parsed = json.loads(meta) if len(meta) < 4000 else {}
    except Exception:
        parsed = {}
    m = parsed if isinstance(parsed, dict) else {}

    ds_key = str((CFG["providers"].get("deepseek") or {}).get("api_key") or "").strip()
    secs = len(samples) / SR
    # Kinds that need word timings (talk, baseline, r432, solo, shadow, pron) and the course fast monologue
    # always stay local. cloud=1 lets a clip without a kind (the Chinese help box) use the cloud too.
    timed_kinds = {"talk", "baseline", "r432", "solo", "shadow", "pron"}
    use_cloud = (
        CFG.get("stt_engine") == "deepseek"
        and bool(ds_key)
        and secs < 115
        and (cloud == "1" or kind in {"course", "chat", "review", "chunk"})
        and kind not in timed_kinds
        and not (kind == "course" and m.get("seg") == "fast")
    )

    if use_cloud:
        try:
            text = await cloud_asr(samples)
        except Exception:
            text = None
        if text is not None:
            if looped(text):
                return {"text": "", "words": []}
            onset = speech_onset(samples)
            if not kind:
                return {"text": text, "words": [], "onset": onset, "engine": "deepseek"}
            rec = save_recording(raw, audio.filename, samples, {"segments": []}, text, kind,
                                 "academic" if line == "academic" else "daily", m)
            return {"text": text, "words": rec["words"], "id": rec["id"], "metrics": rec["metrics"], "stuck": rec["stuck"],
                    "duration": rec["duration"], "onset": onset, "engine": "deepseek"}

    prompt = FILLER_PROMPT if kind in CURVE_KINDS else None
    # A clip of a word or one sentence gets a token budget in proportion to its length: without it, a quiet or noisy clip
    # makes Whisper loop to the full 448 tokens (and retry at higher temperatures), which takes a minute and returns junk.
    cap = int(secs * 6) + 12 if secs < 20 else None
    res = await run_blocking(lambda: whisper_run(samples, words=True, prompt=prompt, max_tokens=cap))
    text = " ".join(s["text"].strip() for s in res.get("segments", [])).strip()
    if looped(text):
        return {"text": "", "words": []}
    onset = speech_onset(samples)
    if not kind:
        return {"text": text, "words": word_list(res), "onset": onset, "engine": "local"}
    rec = save_recording(raw, audio.filename, samples, res, text, kind, "academic" if line == "academic" else "daily", m)
    return {"text": text, "words": rec["words"], "id": rec["id"], "metrics": rec["metrics"], "stuck": rec["stuck"], "duration": rec["duration"], "onset": onset, "engine": "local"}


@app.post("/api/pitch")
async def api_pitch(audio: UploadFile = File(...)):
    """Pitch contour of a recording (the learner's shadowing attempt)."""
    raw = await audio.read()
    try:
        samples = decode_audio(raw)
    except Exception:
        raise HTTPException(400, "Could not decode this recording. Record it again.")
    return {"hop": PITCH_HOP / SR, "f0": await run_blocking(lambda: pitch_track(samples))}


@app.get("/api/pitch/media")
def api_pitch_media(path: str, s: float, e: float):
    """Pitch contour of one sentence of a lesson file, s..e seconds."""
    x = media_samples(safe_media(path))
    a, b = max(0, int((s - 0.05) * SR)), min(len(x), int((e + 0.15) * SR))
    return {"hop": PITCH_HOP / SR, "f0": pitch_track(x[a:b])}


@app.get("/api/recordings")
def api_recordings(kinds: str = "", line: str = ""):
    ks = set(filter(None, kinds.split(",")))
    out = [r for r in REC_INDEX.values() if (not ks or r["kind"] in ks) and (not line or r["line"] == line)]
    return {"recordings": sorted(out, key=lambda r: r["t"], reverse=True)}


@app.get("/api/recordings/{rid}")
def api_recording(rid: str):
    return json.loads(rec_path(rid, "json").read_text("utf-8"))


@app.get("/api/recordings/{rid}/audio")
def api_recording_audio(rid: str):
    p = rec_path(rid, "audio")
    mt = {".m4a": "audio/mp4", ".ogg": "audio/ogg", ".wav": "audio/wav"}.get(p.suffix, "audio/webm")
    return FileResponse(p, media_type=mt)


async def run_blocking(fn):
    import asyncio

    return await asyncio.get_running_loop().run_in_executor(None, fn)


@app.post("/api/ai/text")
async def api_ai_text(req: Request):
    mark_active()
    body = await req.json()
    name = body.get("provider") or CFG.get("text_provider", "deepseek")
    p = provider(name)
    msgs = body.get("messages") or [{"role": "user", "content": body.get("prompt", "")}]
    want_json = bool(body.get("json"))
    note = EN_RULE + ("\nReply with one valid JSON value only, no markdown fences, no extra text." if want_json else "")
    if msgs and msgs[0].get("role") == "system":
        msgs = [{"role": "system", "content": msgs[0]["content"] + "\n\n" + note}] + msgs[1:]
    else:
        msgs = [{"role": "system", "content": note}] + msgs
    think = body.get("think", True) is not False
    # cache: same model + prompt → same answer from disk, no second charge. cache_only: answer only if cached.
    key = hashlib.sha256(json.dumps([p["model"], msgs, want_json, think], ensure_ascii=False).encode()).hexdigest()[:32]
    cpath = AI_CACHE / (key + ".json")
    if (body.get("cache") or body.get("cache_only")) and cpath.exists():
        text = json.loads(cpath.read_text("utf-8"))["text"]
    elif body.get("cache_only"):
        return {"miss": True}
    else:
        text = await chat_completion(p, msgs, want_json, temperature=float(body.get("temperature", 0.6)), think=think)
        if CJK.search(text):  # English-only app: one more try when any Chinese slips into the answer
            text = await chat_completion(p, msgs + [{"role": "assistant", "content": text}, {"role": "user", "content": EN_RULE + " Write your answer again in English only, same format."}],
                                         want_json, temperature=float(body.get("temperature", 0.6)), think=think)
        if body.get("cache") and text.strip():
            cpath.write_text(json.dumps({"t": int(time.time()), "text": text}, ensure_ascii=False), "utf-8")
    return {"json": extract_json(text)} if want_json else {"text": text}


@app.post("/api/ai/audio")
async def api_ai_audio(audio: UploadFile = File(...), prompt: str = Form(...), want_json: int = Form(1)):
    mark_active()
    p = provider("omni")
    raw = await audio.read()
    try:
        samples = decode_audio(raw)
    except Exception:
        raise HTTPException(400, "Could not decode this recording. Record it again.")
    if len(samples) > SR * 240:
        samples = samples[: SR * 240]
    b64 = base64.b64encode(wav_bytes(samples)).decode()
    msgs = [
        {
            "role": "user",
            "content": [
                {"type": "input_audio", "input_audio": {"data": f"data:;base64,{b64}", "format": "wav"}},
                {"type": "text", "text": prompt + "\n" + EN_RULE + ("\nReply with one valid JSON value only, no markdown fences." if want_json else "")},
            ],
        }
    ]
    text = await chat_completion(p, msgs, bool(want_json), stream=True, temperature=0.3)
    if CJK.search(text):  # the audio model slipped into Chinese: ask once more for English only
        msgs += [{"role": "assistant", "content": text}, {"role": "user", "content": "Rewrite your answer in simple English only. No Chinese at all. Same format."}]
        text = await chat_completion(p, msgs, bool(want_json), stream=True, temperature=0.3)
    return {"json": extract_json(text)} if want_json else {"text": text}


BACKUPS = DATA / "backups"
BACKUP_KEEP = 30
STATE_KEYS = ("days", "lessons", "srs", "cards", "errs", "shadow", "words", "redo")


def state_size(d: dict) -> int:
    """Rough amount of progress in a state: how many days, lessons, cards, errors and shadowed files it holds."""
    return sum(len(d.get(k) or {}) for k in STATE_KEYS) + len((d.get("pron") or {}).get("tests") or [])


def state_backup() -> None:
    """The first save of each day copies the previous progress.json to data/backups/; the newest 30 days are kept."""
    if not STATE_PATH.exists():
        return
    BACKUPS.mkdir(exist_ok=True)
    snap = BACKUPS / f"progress-{time.strftime('%Y-%m-%d')}.json"
    if snap.exists():
        return
    snap.write_bytes(STATE_PATH.read_bytes())
    for old in sorted(BACKUPS.glob("progress-[0-9]*.json"))[:-BACKUP_KEEP]:
        old.unlink()


@app.get("/api/state")
def api_state():
    if STATE_PATH.exists():
        return json.loads(STATE_PATH.read_text("utf-8"))
    return {}


@app.post("/api/state")
async def api_state_save(req: Request):
    LAST_ACTIVE[0] = time.time()
    body = await req.json()
    if not isinstance(body, dict):
        raise HTTPException(400, "Progress data was malformed and was not saved.")
    try:
        cur = json.loads(STATE_PATH.read_text("utf-8")) if STATE_PATH.exists() else {}
    except ValueError:
        cur = None  # unreadable: keep it aside instead of overwriting it
        BACKUPS.mkdir(exist_ok=True)
        STATE_PATH.replace(BACKUPS / f"progress-unreadable-{int(time.time())}.json")
    # A page that failed to load the progress starts from an empty state; its first save must not wipe the file.
    # Real deletions go one card or error at a time, so losing half of a sizeable state in one save is refused.
    if cur and state_size(cur) >= 10 and state_size(body) < state_size(cur) * 0.5:
        raise HTTPException(409, "This save would lose more than half of your progress, so it was refused. Reload the page (⌘R).")
    if cur is not None:
        state_backup()
    tmp = STATE_PATH.with_suffix(".tmp")
    tmp.write_text(json.dumps(body, ensure_ascii=False), "utf-8")
    tmp.replace(STATE_PATH)
    return {"ok": True}


def anki_rows(srs: dict) -> list[list[str]]:
    """One row per card for Anki's text import: front (what the review shows), back (the English), source, tags.
    Fronts follow the app's own review: cloze sentence for word cards, the English cue plus the frame for template cards,
    the English cue for the rest. Cards with nothing to show on the front are left out."""
    def clean(s) -> str:
        return re.sub(r"\s+", " ", str(s or "")).strip().replace("\t", " ")
    rows = []
    for v in sorted(srs.values(), key=lambda v: v.get("t", 0)):
        en, cue = clean(v.get("en")), clean(v.get("cue"))
        if not en:
            continue
        if v.get("cloze"):
            w = re.escape(str(v["cloze"]))
            front = re.sub(r"(^|[^A-Za-z])" + w + r"(?![A-Za-z])", r"\1_____", en, count=1)
            tag = "kaikou::word"
        elif v.get("tpl") and cue:
            front = cue + f"<br><small>Pattern: {clean(v['tpl'])}</small>"
            tag = "kaikou::pattern"
        elif cue:
            front = cue
            tag = "kaikou::chunk"
        else:
            continue
        rows.append([front, en, clean(v.get("src")), tag])
    return rows


@app.post("/api/export/anki")
def api_export_anki():
    """Writes the chunk book to ~/Downloads as a tab-separated file Anki imports directly (File › Import).
    Written by the server rather than downloaded by the page: the Mac app's web view does not save downloads."""
    state = json.loads(STATE_PATH.read_text("utf-8")) if STATE_PATH.exists() else {}
    srs = state.get("srs") or {}
    rows = anki_rows(srs)
    if not rows:
        raise HTTPException(400, "No phrase cards to export yet. Cards get an English cue the first time you review them; only those are exported.")
    out = Path.home() / "Downloads" / f"Echo-Anki-{time.strftime('%Y%m%d-%H%M')}.txt"
    head = "#separator:tab\n#html:true\n#columns:Front\tBack\tSource\tTags\n#tags column:4\n"
    out.write_text(head + "\n".join("\t".join(r) for r in rows) + "\n", "utf-8")
    return {"path": str(out), "name": out.name, "n": len(rows), "skipped": len(srs) - len(rows)}


def masked(cfg: dict) -> dict:
    out = json.loads(json.dumps(cfg))
    omni_key = str((out["providers"].get("omni") or {}).get("api_key") or "")
    for name, p in out["providers"].items():
        k = str(p.get("api_key") or "")
        if name == "tts" and not k and omni_key:
            k = omni_key
            p["key_source"] = "omni"  # the effective key comes from Qwen-Omni, not from a separate TTS key
        p["has_key"] = bool(k)
        p["api_key"] = ("••••" + k[-4:]) if k else ""
    return out


@app.get("/api/config")
def api_config():
    return masked(CFG)


@app.post("/api/config")
async def api_config_save(req: Request):
    body = await req.json()
    if "text_provider" in body:
        CFG["text_provider"] = body["text_provider"]
    if "stt_engine" in body:
        CFG["stt_engine"] = body["stt_engine"] if body["stt_engine"] in ("local", "deepseek") else "local"
    for name, pv in (body.get("providers") or {}).items():
        dst = CFG["providers"].setdefault(name, {})
        for k in ("base_url", "model", "voice"):
            if k in pv:
                dst[k] = str(pv[k]).strip()
        if "on" in pv:
            dst["on"] = bool(pv["on"])
        if pv.get("api_key") and not str(pv["api_key"]).startswith("••••"):
            dst["api_key"] = str(pv["api_key"]).strip()
        if pv.get("clear_key"):
            dst["api_key"] = ""
    save_cfg(CFG)
    return masked(CFG)


@app.post("/api/config/test")
async def api_config_test(req: Request):
    name = (await req.json()).get("provider")
    if name == "tts":
        p = tts_conf(require_on=False)
        path, _ = await tts_audio("Hello, this is a voice test.", p["voice"], p["model"], p["base_url"], p["api_key"], use_cache=False)
        return {"ok": True, "reply": f"Speech made ({max(1, path.stat().st_size // 1024)} KB)"}
    p = provider(name)
    if name == "omni":
        # tiny audio: 0.5 s of silence
        b64 = base64.b64encode(wav_bytes(np.zeros(SR // 2, dtype=np.float32))).decode()
        msgs = [{"role": "user", "content": [{"type": "input_audio", "input_audio": {"data": f"data:;base64,{b64}", "format": "wav"}}, {"type": "text", "text": "Reply with the word OK."}]}]
        text = await chat_completion(p, msgs, False, stream=True)
    else:
        text = await chat_completion(p, [{"role": "user", "content": "Reply with the word OK."}], False)
    return {"ok": True, "reply": text[:80]}


@app.post("/api/config/models")
async def api_config_models(req: Request):
    name = (await req.json()).get("provider")
    p = CFG["providers"].get(name) or {}
    if not p.get("api_key"):
        raise HTTPException(400, "Enter the API key first.")
    try:
        async with httpx.AsyncClient(timeout=20) as c:
            r = await c.get(p["base_url"].rstrip("/") + "/models", headers={"Authorization": f"Bearer {p['api_key']}"})
        if r.status_code >= 400:
            raise HTTPException(502, f"Could not get the model list {r.status_code}: {r.text[:200]}")
        return {"models": sorted(m.get("id") for m in r.json().get("data", []) if m.get("id"))}
    except httpx.HTTPError as e:
        raise HTTPException(502, f"Could not connect: {e.__class__.__name__}")


@app.get("/api/usage")
def api_usage():
    """This month's AI calls, tokens and cost per model, from data/usage.jsonl."""
    month, by = time.strftime("%Y-%m"), {}
    if USAGE_PATH.exists():
        for line in USAGE_PATH.read_text("utf-8").splitlines():
            try:
                r = json.loads(line)
            except Exception:
                continue
            if r.get("month") != month:
                continue
            m = by.setdefault(r.get("model", ""), {"model": r.get("model", ""), "provider": r.get("provider", ""), "calls": 0, "in": 0, "out": 0, "cost": 0.0, "unpriced": 0})
            m["calls"] += 1
            m["in"] += r.get("in", 0)
            m["out"] += r.get("out", 0)
            if r.get("cost") is None:
                m["unpriced"] += 1
            else:
                m["cost"] += r["cost"]
    rows = sorted(by.values(), key=lambda m: -m["cost"])
    return {"month": month, "models": rows, "total": round(sum(m["cost"] for m in rows), 4)}


@app.get("/api/status")
def api_status():
    done = sum(1 for l in LESSONS if tpath(l["f"]).exists())
    tts = CFG["providers"].get("tts") or {}
    tts_key = str(tts.get("api_key") or "").strip() or str((CFG["providers"].get("omni") or {}).get("api_key") or "").strip()
    ds_key = str((CFG["providers"].get("deepseek") or {}).get("api_key") or "").strip()
    providers = {k: bool(v.get("api_key")) and bool(v.get("model")) for k, v in CFG["providers"].items()}
    providers["tts"] = bool(tts_key) and bool(tts.get("model"))
    return {
        "lessons": len(LESSONS),
        "ielts_transcribed": done,
        "queue": JOBS.qsize(),
        "paused": time.time() - LAST_ACTIVE[0] < IDLE_BEFORE_BACKGROUND,
        "running": [k for k, v in JOB_STATE.items() if v == "running"],
        "whisper": WHISPER,
        "providers": providers,
        "tts": {"on": bool(tts.get("on")) and bool(tts_key), "voice": str(tts.get("voice") or TTS_DEFAULT_VOICE)},
        "stt": {"engine": "deepseek" if CFG.get("stt_engine") == "deepseek" and ds_key else "local"},
        "text_provider": CFG.get("text_provider"),
        "lesson_error": LESSON_ERR,
        "lexicon": {"ready": LEX_DB.exists(), "building": LEX_STATE["building"], "error": LEX_STATE["error"]},
        "morning": MORNING_PLIST.exists(),
    }


# ---------------------------------------------------------------- English-only word data (Look Up, daily words, dictation)
LEX_DB = DATA / "dict" / "lexicon.sqlite"
LOOKUP_CACHE = DATA / "lookup"
LOOKUP_CACHE.mkdir(parents=True, exist_ok=True)
LEX_STATE = {"building": False, "error": ""}
CEFR = ["A1", "A2", "B1", "B2", "C1", "C2"]
CJK = re.compile("[\\u3000-\\u303f\\u3400-\\u9fff\\uff00-\\uffef]")
# Grammar words: never offered as words to learn, always allowed in definitions.
FUNCTION_WORDS = set("""a an the be am is are was were been being do does did done have has had having i you he she it we they me him her
us them my your his its our their mine yours hers ours theirs this that these those who whom whose which what where when why how
and or but if so because as than then of to in on at by for from with about into onto over under up down out off not no yes
can could will would shall should may might must 's 't 'd 'll 're 've 'm there here all any some each every both either neither
one two three four five six seven eight nine ten first second other another such very too also just only""".split())


def lex_build_async() -> None:
    """Build lexicon.sqlite in the background (downloads CMUdict and the CEFR lists the first time)."""
    if LEX_STATE["building"] or LEX_DB.exists():
        return

    def run():
        LEX_STATE.update(building=True, error="")
        import subprocess
        import sys

        r = subprocess.run([sys.executable, str(ROOT / "tools" / "build_lexicon.py")], capture_output=True, text=True)
        LEX_STATE.update(building=False, error="" if r.returncode == 0 else (r.stderr or r.stdout)[-300:])
        lex_con.cache_clear()

    threading.Thread(target=run, daemon=True).start()


@lru_cache(maxsize=1)
def lex_con() -> sqlite3.Connection | None:
    if not LEX_DB.exists():
        return None
    return sqlite3.connect(LEX_DB.resolve().as_uri() + "?mode=ro", uri=True, check_same_thread=False)


def lex_need() -> sqlite3.Connection:
    con = lex_con()
    if con is None:
        lex_build_async()
        raise HTTPException(503, "The word list is still being set up (about a minute, the first time only). Try again shortly.")
    return con


def _norm_word(w: str) -> str:
    w = (w or "").strip().lower().replace("’", "'").replace("‘", "'")
    w = re.sub(r"^[^a-z0-9]+|[^a-z0-9]+$", "", w)
    return re.sub(r"\s+", " ", w)


@lru_cache(maxsize=20000)
def lex_lemma(w: str) -> str:
    """Dictionary form of a word: NGSL forms first, then simple suffix rules checked against the word list."""
    w = _norm_word(w)
    con = lex_con()
    if not w or con is None:
        return w
    r = con.execute("SELECT lemma FROM form WHERE form = ?", (w,)).fetchone()
    if r:
        return r[0]
    if con.execute("SELECT 1 FROM lex WHERE w = ?", (w,)).fetchone():
        return w
    for suf, add in (("ies", "y"), ("ied", "y"), ("es", ""), ("s", ""), ("ed", ""), ("ed", "e"), ("ing", ""), ("ing", "e"), ("er", ""), ("est", ""), ("ly", "")):
        if w.endswith(suf) and len(w) - len(suf) >= 3:
            base = w[: -len(suf)] + add
            if con.execute("SELECT 1 FROM lex WHERE w = ?", (base,)).fetchone():
                return base
            if suf in ("ed", "ing") and len(base) > 3 and base[-1] == base[-2]:  # stopped -> stop
                if con.execute("SELECT 1 FROM lex WHERE w = ?", (base[:-1],)).fetchone():
                    return base[:-1]
    return w


def lex_ipa(text: str) -> str:
    con = lex_con()
    if con is None:
        return ""
    out = []
    for t in re.findall(r"[a-z']+", _norm_word(text)):
        r = con.execute("SELECT ipa FROM ipa WHERE w = ?", (t,)).fetchone()
        if not r:
            return ""
        out.append(r[0])
    return " ".join(out)


def lex_info(w: str) -> dict:
    con = lex_con()
    norm = _norm_word(w)
    lemma = lex_lemma(norm) if " " not in norm else norm
    row = con.execute("SELECT rank, cefr, def FROM lex WHERE w = ?", (lemma,)).fetchone() if con else None
    return {"w": norm, "lemma": lemma, "rank": row[0] if row else None, "cefr": row[1] if row else None,
            "def": row[2] if row else "", "ipa": lex_ipa(norm) or lex_ipa(lemma)}


def plain_word_ok(token: str, limit: int) -> bool:
    """True when a word is inside the defining vocabulary: NGSL rank <= limit, or a grammar word or number."""
    t = _norm_word(token)
    if not t or t in FUNCTION_WORDS or t.isdigit():
        return True
    con = lex_con()
    lemma = lex_lemma(t)
    r = con.execute("SELECT rank, cefr FROM lex WHERE w = ?", (lemma,)).fetchone() if con else None
    if not r:
        return False
    rank, cefr = r
    return (rank is not None and rank <= limit) or (limit >= 2000 and cefr == "A1")


def hard_words(text: str, head: str, limit: int) -> list[str]:
    """Words in an explanation that are outside the defining vocabulary (the headword and its family excepted)."""
    head_l = lex_lemma(_norm_word(head).split(" ")[0]) if head else ""
    stem = head_l[:5]
    bad = []
    for t in re.findall(r"[A-Za-z][A-Za-z']*", text or ""):
        tl = t.lower()
        con = lex_con()
        if t[0].isupper() and con and not con.execute("SELECT 1 FROM lex WHERE w = ?", (lex_lemma(tl),)).fetchone():
            continue  # names of people and places
        if stem and tl.startswith(stem):
            continue
        if not plain_word_ok(tl, limit) and tl not in bad:
            bad.append(tl)
    return bad


def has_cjk(x) -> bool:
    return bool(CJK.search(json.dumps(x, ensure_ascii=False) if not isinstance(x, str) else x))


EN_RULE = ("Golden rule: write in English only. Never use Chinese or any other language, never give a translation, "
           "not even in brackets. Use simple, very common words.")


async def ai_json_en(messages: list, temperature: float = 0.5, think: bool = False):
    """One JSON answer from the text provider; asked again once if any Chinese slipped in."""
    p = provider(CFG.get("text_provider", "deepseek"))
    msgs = [{"role": "system", "content": EN_RULE + "\nReply with one valid JSON value only, no markdown fences, no extra text."}] + messages
    out = extract_json(await chat_completion(p, msgs, True, temperature=temperature, think=think))
    if has_cjk(out):
        msgs = msgs + [{"role": "assistant", "content": json.dumps(out, ensure_ascii=False)},
                       {"role": "user", "content": "That has Chinese in it. Write it again in English only, same JSON shape."}]
        out = extract_json(await chat_completion(p, msgs, True, temperature=temperature, think=think))
    return out


def _cache_get(key: str):
    f = LOOKUP_CACHE / (hashlib.sha256(key.encode()).hexdigest()[:32] + ".json")
    return (json.loads(f.read_text("utf-8")), f) if f.exists() else (None, f)


LOOKUP_PROMPT = """Write a learner's dictionary entry for an adult learner who reads English well but is still learning to listen and speak.
Word or phrase: "{q}"
{facts}
Return JSON:
{{"word": "the headword as usually written (fix the spelling if it was misspelled; keep a phrase as a phrase)",
 "pos": "part of speech, e.g. noun, verb, adjective, phrasal verb, idiom",
 "meaning": "the one core meaning, 8 to 20 words, using only the 2,000 most common English words; do not use the word itself",
 "also": "another very common meaning in the same simple words, or an empty string",
 "picture": "one everyday scene in one sentence (8 to 20 simple words) where people naturally use this word",
 "examples": [{{"kind": "spoken", "text": "something a person would really say"}}, {{"kind": "written", "text": "a sentence from an email, a sign or an article"}}, {{"kind": "my life", "text": "a sentence about a graduate student's daily life: classes, lab work, the campus, friends, food"}}],
 "collocations": ["3 to 5 common word partners, 2 to 4 words each, containing the word"],
 "family": [{{"word": "another word in the same family (not just -s, -ed, -ing)", "pos": "its part of speech"}}],
 "synonyms": [{{"word": "a near-synonym", "diff": "how it is different, one short sentence in simple words"}}],
 "opposite": "an opposite word or short phrase, or an empty string",
 "check": {{"question": "one question that shows whether the learner really understands the meaning (not the spelling)", "options": ["three short answers"], "answer": 0, "why": "one sentence in simple words"}}}}
Give 1 or 2 synonyms and at most 4 family words. The three examples must be natural modern American English."""


async def lookup_card(q: str, sentence: str) -> dict:
    info = lex_info(q)
    facts = []
    if info["def"]:
        facts.append(f'A simple definition from our word list (you may improve it): "{info["def"]}"')
    if sentence:
        facts.append(f'The learner met it in this sentence; make the core meaning the one used there: "{sentence}"')
    msgs = [{"role": "user", "content": LOOKUP_PROMPT.format(q=q, facts="\n".join(facts))}]
    card = await ai_json_en(msgs, temperature=0.4)
    if not isinstance(card, dict) or not card.get("meaning"):
        raise HTTPException(502, "The word card came back empty. Try again.")
    head = str(card.get("word") or q)
    hard = hard_words(" ".join(str(card.get(k) or "") for k in ("meaning", "also", "picture")), head, 2000)
    if len(hard) > 1:
        msgs += [{"role": "assistant", "content": json.dumps(card, ensure_ascii=False)},
                 {"role": "user", "content": "These words in meaning, also and picture are not common enough: " + ", ".join(hard)
                  + ". Rewrite those three fields with more common words. Return the whole JSON again."}]
        again = await ai_json_en(msgs, temperature=0.3)
        if isinstance(again, dict) and again.get("meaning"):
            card = again
    card["ipa"] = lex_ipa(head) or lex_ipa(q)
    card["cefr"] = lex_info(head)["cefr"] or info["cefr"]
    card["rank"] = lex_info(head)["rank"] or info["rank"]
    card["lemma"] = lex_lemma(head) if " " not in head.strip() else _norm_word(head)
    return card


SIMPLER = {
    1: ('Explain "{w}" again for a learner who found this explanation too hard: "{meaning}". Use only the 1,000 most common English words, '
        'sentences of at most 10 words. JSON: {{"lines": ["1 or 2 short sentences: what it means", "an everyday scene in 1 or 2 short sentences"]}}', 1000),
    2: ('Show what "{w}" means ({meaning}) with a short everyday dialogue between two people, A and B, 4 lines, simple spoken English, '
        'using "{w}" naturally once or twice. Then one line that starts "So, {w} means". JSON: {{"lines": ["A: ...", "B: ...", "A: ...", "B: ...", "So, {w} means ..."]}}', 1000),
    3: ('Compare "{w}" ({meaning}) with a simpler word the learner already knows. Pick the closest word from this list if one fits, '
        'otherwise a very common word: {known}. Say how they are alike and how they are different, in 2 or 3 short sentences, '
        'with one tiny example for each. JSON: {{"compare": "the word you compared with", "lines": ["...", "..."]}}', 2000),
}


@app.post("/api/lookup")
async def api_lookup(req: Request):
    """Look Up card. body: {q, sentence?, mode: card|here|simpler|more, step?, known?, n?}. Every answer is kept on disk."""
    mark_active()
    body = await req.json()
    q = re.sub(r"\s+", " ", str(body.get("q") or "")).strip()[:60]
    if not q or not re.search(r"[A-Za-z]", q):
        raise HTTPException(400, "Type an English word or phrase.")
    if has_cjk(q):
        raise HTTPException(400, "Type the English word or phrase. To find a word you don't know yet, describe it in simple English.")
    lex_need()
    mode = str(body.get("mode") or "card")
    sentence = str(body.get("sentence") or "").strip()[:300]
    if mode == "card":
        hit, f = _cache_get("card\n" + _norm_word(q))
        if hit:
            return hit
        card = await lookup_card(q, "")
        f.write_text(json.dumps(card, ensure_ascii=False), "utf-8")
        return card
    if mode == "here":
        hit, f = _cache_get("here\n" + _norm_word(q) + "\n" + sentence)
        if hit:
            return hit
        out = await ai_json_en([{"role": "user", "content": f'What does "{q}" mean in this sentence: "{sentence}"? '
                                 'JSON: {"here": "its meaning here, at most 15 simple words", "note": "if the word is used wrongly or unnaturally in the sentence, '
                                 'one short sentence saying so and a better way; otherwise an empty string"}'}], temperature=0.3)
        f.write_text(json.dumps(out, ensure_ascii=False), "utf-8")
        return out
    if mode == "simpler":
        step = max(1, min(3, int(body.get("step") or 1)))
        meaning = str(body.get("meaning") or "")[:200]
        known = [str(k) for k in (body.get("known") or [])][:40]
        tpl, limit = SIMPLER[step]
        hit, f = _cache_get(f"simpler{step}\n{_norm_word(q)}\n" + (",".join(known) if step == 3 else ""))
        if hit:
            return hit
        msgs = [{"role": "user", "content": tpl.format(w=q, meaning=meaning, known=", ".join(known) or "(none yet)")}]
        out = await ai_json_en(msgs, temperature=0.5)
        hard = hard_words(" ".join(map(str, out.get("lines") or [])), q, limit) if isinstance(out, dict) else []
        if len(hard) > 1:
            msgs += [{"role": "assistant", "content": json.dumps(out, ensure_ascii=False)},
                     {"role": "user", "content": "Still too hard: " + ", ".join(hard) + ". Use more common words. Same JSON shape."}]
            out = await ai_json_en(msgs, temperature=0.3)
        f.write_text(json.dumps(out, ensure_ascii=False), "utf-8")
        return out
    if mode == "more":
        n = max(1, int(body.get("n") or 1))
        have = [str(x) for x in (body.get("have") or [])][:12]
        hit, f = _cache_get(f"more{n}\n{_norm_word(q)}")
        if hit:
            return hit
        out = await ai_json_en([{"role": "user", "content": f'Write 3 more natural example sentences with "{q}" in new everyday situations '
                                 '(home, work, shopping, travel, friends). Not like these: ' + json.dumps(have, ensure_ascii=False)
                                 + ' JSON: {"examples": ["...", "...", "..."]}'}], temperature=0.8)
        f.write_text(json.dumps(out, ensure_ascii=False), "utf-8")
        return out
    raise HTTPException(400, "Unknown mode.")


@app.post("/api/words/info")
async def api_words_info(req: Request):
    """Dictionary form, NGSL rank, CEFR level and IPA for each word: {words: [...]} -> {info: {word: {...}}}."""
    body = await req.json()
    lex_need()
    words = [str(w) for w in (body.get("words") or [])][:400]
    return {"info": {w: lex_info(w) for w in words}}


@app.post("/api/words/pick")
async def api_words_pick(req: Request):
    """Next words to learn. body: {list: basic1000|level, level: A1..C2, exclude: [...], n}."""
    body = await req.json()
    con = lex_need()
    exclude = {_norm_word(w) for w in (body.get("exclude") or [])}
    exclude |= {lex_lemma(w) for w in list(exclude)}
    n = max(1, min(30, int(body.get("n") or 5)))
    out = []

    def take(rows):
        for (w,) in rows:
            if len(out) >= n:
                return
            if w in exclude or w in FUNCTION_WORDS or len(w) < 3 or not re.fullmatch(r"[a-z][a-z'-]*", w):
                continue
            out.append(w)
            exclude.add(w)

    if body.get("list") == "basic1000":
        take(con.execute("SELECT w FROM lex WHERE rank <= 1000 ORDER BY rank").fetchall())
    else:
        lvl = str(body.get("level") or "B1").upper()
        start = CEFR.index(lvl) if lvl in CEFR else 2
        for L in CEFR[start:]:
            take(con.execute("SELECT w FROM lex WHERE cefr = ? ORDER BY rank IS NULL, rank, w", (L,)).fetchall())
            if len(out) >= n:
                break
    return {"words": out}


# ---------------------------------------------------------------- open Echo every morning (launchd)
MORNING_LABEL = "local.lucas.echo.morning"
MORNING_PLIST = Path.home() / "Library" / "LaunchAgents" / (MORNING_LABEL + ".plist")


@app.post("/api/morning")
async def api_morning(req: Request):
    """{on: true} adds a launchd job that opens the Echo app at 8:00 every day; {on: false} removes it."""
    import subprocess

    body = await req.json()
    uid = os.getuid()
    subprocess.run(["launchctl", "bootout", f"gui/{uid}", str(MORNING_PLIST)], capture_output=True)
    if body.get("on"):
        MORNING_PLIST.parent.mkdir(parents=True, exist_ok=True)
        MORNING_PLIST.write_text(f"""<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>{MORNING_LABEL}</string>
  <key>ProgramArguments</key><array><string>/usr/bin/open</string><string>-b</string><string>local.lucas.echo</string></array>
  <key>StartCalendarInterval</key><dict><key>Hour</key><integer>8</integer><key>Minute</key><integer>0</integer></dict>
</dict></plist>
""", "utf-8")
        r = subprocess.run(["launchctl", "bootstrap", f"gui/{uid}", str(MORNING_PLIST)], capture_output=True, text=True)
        if r.returncode != 0:
            raise HTTPException(500, "Could not set the 8:00 reminder: " + (r.stderr or "").strip()[:200])
    else:
        MORNING_PLIST.unlink(missing_ok=True)
    return {"on": MORNING_PLIST.exists()}


@app.exception_handler(HTTPException)
async def http_err(_, exc: HTTPException):
    return JSONResponse({"error": exc.detail}, status_code=exc.status_code)


@app.middleware("http")
async def no_cache(request: Request, call_next):
    resp = await call_next(request)
    if not request.url.path.startswith("/api/media"):
        resp.headers["Cache-Control"] = "no-cache"
    return resp


app.mount("/", StaticFiles(directory=ROOT / "static", html=True), name="static")

if __name__ == "__main__":
    import sys

    if len(sys.argv) == 3 and sys.argv[1] == "--transcribe":
        transcribe_file_inproc(sys.argv[2])
        sys.exit(0)
    threading.Thread(target=warmup, daemon=True).start()
    lex_build_async()
    api_transcribe_all()  # missing subtitles are generated in the background while the app sits idle
    uvicorn.run(app, host="127.0.0.1", port=int(os.environ.get("ECHO_PORT") or 8765), log_level="warning")
