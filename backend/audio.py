"""Audio decoding, seekable AAC transcoding, pitch tracking, VAD, and fluency metrics."""
from __future__ import annotations

import hashlib
import io
import re
import threading
import time
import wave
import zlib
from pathlib import Path

import numpy as np

from backend.config import MEDIA_CACHE, AppError

SR = 16000
PITCH_HOP = 160  # 10 ms at 16 kHz
SPLIT_GAP = 1.5  # s of silence inside one subtitle line that means the lesson stopped for the learner to repeat
FILLERS = {"um", "umm", "uh", "uhh", "uhm", "erm", "er", "err", "hmm", "hm", "mm", "mmm", "ah", "eh"}
PAUSE = 0.25  # s; silent-pause threshold common in L2 fluency research (de Jong & Bosker 2013)
# Whisper drops disfluencies unless the prompt itself contains them.
FILLER_PROMPT = "Umm, let me think, like, hmm... Okay, uh, so here's what I'm, um, thinking."
STOP = 2.0  # s; a silence this long in a monologue counts as getting stuck
MAX_UPLOAD_BYTES = 50 * 1024 * 1024  # 50 MB guard for recording uploads


def decode_audio(src, max_secs: float | None = None) -> np.ndarray:
    """Decode any audio (path or bytes) to mono float32 16 kHz using PyAV.

    With max_secs, decoding stops once that much audio is out, so a small file that holds hours of
    low-bitrate audio cannot exhaust memory. The result is then at most max_secs long.
    """
    import av

    limit = None if max_secs is None else int(max_secs * SR)
    container = av.open(io.BytesIO(src) if isinstance(src, (bytes, bytearray)) else str(src))
    try:
        if not container.streams.audio:
            raise ValueError("No audio stream found.")
        resampler = av.AudioResampler(format="s16", layout="mono", rate=SR)
        chunks = []
        total = 0
        for frame in container.decode(audio=0):
            for out in resampler.resample(frame):
                chunks.append(out.to_ndarray().reshape(-1))
                total += len(chunks[-1])
            if limit is not None and total >= limit:
                break
        else:
            for out in resampler.resample(None):
                chunks.append(out.to_ndarray().reshape(-1))
    finally:
        container.close()
    if not chunks:
        return np.zeros(0, dtype=np.float32)
    x = np.concatenate(chunks)
    if limit is not None:
        x = x[:limit]
    return x.astype(np.float32) / 32768.0


_MEDIA_LOCKS_GUARD = threading.Lock()
MEDIA_LOCKS: dict[str, threading.Lock] = {}


def _media_lock(key: str) -> threading.Lock:
    with _MEDIA_LOCKS_GUARD:
        lock = MEDIA_LOCKS.get(key)
        if lock is None:
            lock = threading.Lock()
            MEDIA_LOCKS[key] = lock
        return lock


def seekable_media(p: Path) -> Path:
    """An AAC copy of a lesson MP3 or an imported file, made once and cached in data/media/.

    VBR MP3s seek inaccurately in WebKit; AAC in MP4 with faststart seeks cleanly.
    """
    if p.suffix.lower() == ".m4a":
        return p
    import av

    out = MEDIA_CACHE / (hashlib.sha1(str(p).encode()).hexdigest()[:20] + ".m4a")
    with _media_lock(str(out)):
        if out.exists() and out.stat().st_mtime >= p.stat().st_mtime:
            return out
        tmp = out.with_suffix(".tmp.m4a")
        inp = dst = None
        try:
            inp = av.open(str(p))
            if not inp.streams.audio:
                raise AppError(400, "This file has no audio track.")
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
            dst = None
            inp.close()
            inp = None
            tmp.replace(out)
            return out
        except AppError:
            tmp.unlink(missing_ok=True)
            raise
        except Exception as e:
            tmp.unlink(missing_ok=True)
            raise AppError(400, f"Could not convert this audio file: {e}")
        finally:
            if dst is not None:
                try:
                    dst.close()
                except Exception:
                    pass
            if inp is not None:
                try:
                    inp.close()
                except Exception:
                    pass


def wav_bytes(samples: np.ndarray) -> bytes:
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(SR)
        w.writeframes((np.clip(samples, -1, 1) * 32767).astype(np.int16).tobytes())
    return buf.getvalue()


_MEDIA_PCM_LOCK = threading.Lock()
_MEDIA_PCM: dict = {"key": None, "samples": None, "at": 0.0}
_MEDIA_PCM_TTL = 600.0  # release ~80 MB float32 lesson buffer if unused for 10 min


def media_samples(p: Path) -> np.ndarray:
    """Decode and cache the last lesson's PCM safely across threads."""
    st = p.stat()
    key = (str(p), st.st_mtime_ns)
    with _MEDIA_PCM_LOCK:
        if _MEDIA_PCM["key"] == key and _MEDIA_PCM["samples"] is not None:
            _MEDIA_PCM["at"] = time.time()
            return _MEDIA_PCM["samples"]
    # Decode outside lock so other threads aren't blocked on slow I/O, then commit atomically.
    try:
        samples = decode_audio(p)
    except Exception as e:
        raise AppError(400, f"Could not decode this audio file: {e}")
    with _MEDIA_PCM_LOCK:
        _MEDIA_PCM["key"] = key
        _MEDIA_PCM["samples"] = samples
        _MEDIA_PCM["at"] = time.time()
        return samples


def evict_idle_media_pcm() -> None:
    with _MEDIA_PCM_LOCK:
        if _MEDIA_PCM["samples"] is not None and time.time() - _MEDIA_PCM["at"] > _MEDIA_PCM_TTL:
            _MEDIA_PCM.update(key=None, samples=None, at=0.0)


def looped(text: str) -> bool:
    """A short clip that Whisper could not make out comes back as one fragment repeated ('A,A,A,A,...')."""
    raw = text.encode("utf-8")
    return len(raw) > 40 and len(raw) / len(zlib.compress(raw)) > 2.4


def to_sentences(result: dict) -> list[dict]:
    words = []
    for seg in result.get("segments", []):
        for w in seg.get("words", []) or []:
            if w.get("word", "").strip():
                words.append(w)
    if not words:
        return [
            {"s": round(s["start"], 2), "e": round(s["end"], 2), "text": s["text"].strip()}
            for s in result.get("segments", [])
            if s["text"].strip()
        ]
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


def drop_repeats(sents: list[dict]) -> tuple[list[dict], list[int]]:
    """Drop consecutive duplicate lines in shadowing lessons; return kept lines and index map."""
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


def _loud_frames(samples: np.ndarray) -> np.ndarray:
    n = SR * 3 // 100
    if len(samples) < n:
        return np.zeros(0, dtype=bool)
    frames = samples[: len(samples) // n * n].reshape(-1, n)
    return np.sqrt((frames ** 2).mean(axis=1)) > 0.01


def speech_runs(samples: np.ndarray, gap: float = SPLIT_GAP) -> list[tuple[float, float]]:
    """(start, end) seconds of sound stretches separated by at least `gap` s of silence."""
    loud = np.flatnonzero(_loud_frames(samples))
    if not len(loud):
        return []
    cuts = np.flatnonzero((np.diff(loud) - 1) * 0.03 >= gap)
    starts = np.concatenate(([loud[0]], loud[cuts + 1]))
    ends = np.concatenate((loud[cuts], [loud[-1]])) + 1
    return [(float(a) * 0.03, float(b) * 0.03) for a, b in zip(starts, ends)]


def speech_seconds(samples: np.ndarray) -> float:
    """Seconds of 30 ms frames loud enough to be speech. Near-silent clips make Whisper invent 'Thank you.'."""
    return float(_loud_frames(samples).sum()) * 0.03


def speech_onset(samples: np.ndarray) -> float | None:
    """When speech starts: the first of 3 loud 30 ms frames in a row (a click or breath is shorter)."""
    loud = _loud_frames(samples)
    for i in range(len(loud) - 2):
        if loud[i] and loud[i + 1] and loud[i + 2]:
            return round(i * 0.03, 2)
    return None


def pitch_track(x: np.ndarray, fmin: float = 70, fmax: float = 400, win: int = 640, thresh: float = 0.25) -> list:
    """F0 in Hz every 10 ms (None when unvoiced), YIN vectorised with numpy."""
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
        if 0 < k < len(c) - 1:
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


def word_list(result: dict) -> list[list]:
    out = []
    for seg in result.get("segments", []):
        for w in seg.get("words", []) or []:
            if w.get("word", "").strip():
                out.append([w["word"].strip(), round(float(w["start"]), 2), round(float(w["end"]), 2), round(float(w.get("probability", 1)), 2)])
    return out


def text_word_count(text: str) -> int:
    """Count non-filler word tokens from plain transcript text (used when cloud ASR returns no word timings)."""
    toks = [re.sub(r"[^a-z0-9']", "", w.lower().replace("’", "'")) for w in (text or "").split()]
    return sum(1 for t in toks if t and t not in FILLERS)


def garbled(toks: list, wpm: float) -> bool:
    """Detect Whisper loops (same word 6+ times, 2–4 word phrase 4+ times, or >300 wpm)."""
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


def fluency(words: list[list], fallback_text: str = "") -> dict:
    """Speech rate, fillers per 100 words and mean length of run from Whisper word timestamps.

    When word timings are absent (e.g., cloud ASR), `words` still counts non-filler words from `fallback_text`
    so word-count milestones stay accurate, while `reliable` remains False.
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
    wpm_raw = real / span * 60 if span > 0 else 0.0
    is_garbled = garbled(toks, wpm_raw)
    counted_words = real if words else text_word_count(fallback_text)
    return {
        "words": counted_words,
        "fillers": n_fill,
        "pauses": pauses,
        "span": round(span, 1),
        "wpm": round(wpm_raw, 1) if span > 0 else 0,
        "fillers_per100": round(n_fill / real * 100, 1) if real else 0,
        "pauses_per100": round(pauses / real * 100, 1) if real else 0,
        "mlr": round(real / len(runs), 1) if runs else 0,
        "reliable": bool(words) and real >= 20 and span >= 10 and not is_garbled,
        "garbled": is_garbled,
    }


def fluency_from_audio(samples: np.ndarray, text: str) -> dict:
    """Waveform-assisted fluency metrics when cloud ASR returns plain text without word timestamps.

    Measures active speech span and >= 0.25 s silent pauses directly from the 30 ms RMS envelope,
    paired with non-filler/filler word counts from the transcript so Progress curves and 4/3/2
    Retell remain functional in cloud mode.
    """
    raw_toks = [re.sub(r"[^a-z0-9']", "", w.lower().replace("’", "'")) for w in (text or "").split()]
    toks = [t for t in raw_toks if t]
    n_fill = sum(1 for t in toks if t in FILLERS)
    real = len(toks) - n_fill

    loud = _loud_frames(samples)
    idx = np.flatnonzero(loud)
    if len(idx) >= 2:
        span = float(idx[-1] - idx[0] + 1) * 0.03
        gaps = (np.diff(idx) - 1) * 0.03
        pauses = int(np.sum(gaps >= PAUSE))
    else:
        span = 0.0
        pauses = 0

    wpm_raw = real / span * 60 if span >= 1.0 else 0.0
    is_garbled = garbled([[t] for t in toks], wpm_raw)
    n_runs = max(1, pauses + n_fill + 1) if real else 0
    return {
        "words": real,
        "fillers": n_fill,
        "pauses": pauses,
        "span": round(span, 1),
        "wpm": round(wpm_raw, 1) if span >= 1.0 else 0,
        "fillers_per100": round(n_fill / real * 100, 1) if real else 0,
        "pauses_per100": round(pauses / real * 100, 1) if real else 0,
        "mlr": round(real / n_runs, 1) if n_runs else 0,
        "reliable": real >= 20 and span >= 10.0 and not is_garbled,
        "garbled": is_garbled,
    }


def stop_spans(samples: np.ndarray) -> list[tuple[float, float]]:
    """Silences of STOP seconds or more directly from the audio waveform."""
    loud = _loud_frames(samples)
    if not len(loud):
        return []
    speech = loud & np.roll(loud, -1) & np.roll(loud, -2)
    speech[-2:] = False
    for k in (1, 2):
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
    """Stops in a monologue, including a slow start and going quiet before the end."""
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
    """Stops in the middle of a sentence, with surrounding words."""
    out = []
    for s, e in spans:
        before = [w for w in words if w[2] <= s + 0.3]
        after = [w for w in words if w[1] >= e - 0.3]
        if not before or not after or re.search(r"(?<!\.\.)[.?!]$", before[-1][0]):
            continue
        out.append({"at": s, "secs": round(e - s, 1), "before": " ".join(w[0] for w in before[-8:]), "after": " ".join(w[0] for w in after[:6])})
    return out[:8]
