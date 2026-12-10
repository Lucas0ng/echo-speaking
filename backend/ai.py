"""LLM proxy, Bailian TTS, DeepSeek cloud ASR, shared HTTP pooling, and API cost logging."""
from __future__ import annotations

import asyncio
import base64
import contextvars
import hashlib
import json
import re
import threading
import time
from pathlib import Path

import httpx
import numpy as np
from fastapi import HTTPException

from backend.audio import SR, wav_bytes
from backend.config import (
    AI_CACHE,
    CFG,
    CFG_LOCK,
    TTS_CACHE,
    TTS_DEFAULT_MODEL,
    TTS_DEFAULT_VOICE,
    USAGE_PATH,
    atomic_write_bytes,
    atomic_write_text,
    is_cloud_mode,
    scrub_secrets,
)

CURRENT_USER_ID: contextvars.ContextVar[str | None] = contextvars.ContextVar("echo_user_id", default=None)
CURRENT_USAGE_METRIC: contextvars.ContextVar[str] = contextvars.ContextVar("echo_usage_metric", default="ai")
USER_API_KEYS: contextvars.ContextVar[dict[str, str]] = contextvars.ContextVar("echo_user_keys", default={})

# Hardcoded official upstream endpoints for user-supplied (BYOK) keys to prevent SSRF.
OFFICIAL_BYOK_URLS = {
    "deepseek": "https://api.deepseek.com",
    "omni": "https://dashscope.aliyuncs.com/compatible-mode/v1",
    "tts": "https://dashscope.aliyuncs.com/api/v1",
}


def byok_key(kind: str) -> str:
    """Return the per-request user-supplied API key ('deepseek' or 'bailian') in cloud mode, or ''."""
    if not is_cloud_mode():
        return ""
    return str((USER_API_KEYS.get() or {}).get(kind) or "").strip()


def _scrub(text: str) -> str:
    s = scrub_secrets(text)
    for k in (USER_API_KEYS.get() or {}).values():
        k = str(k or "").strip()
        if len(k) >= 6 and k in s:
            s = s.replace(k, "***")
    return s

# ---------------------------------------------------------------- shared HTTP client with proxy fallback
_HTTP_CLIENT: httpx.AsyncClient | None = None
_HTTP_TRUST_ENV = True


def _build_async_client(timeout: httpx.Timeout) -> httpx.AsyncClient:
    global _HTTP_TRUST_ENV
    if _HTTP_TRUST_ENV:
        try:
            return httpx.AsyncClient(timeout=timeout, trust_env=True)
        except ValueError:
            # Malformed NO_PROXY / proxy env (e.g. IPv6 entry): fall back cleanly without env proxy vars.
            _HTTP_TRUST_ENV = False
    return httpx.AsyncClient(timeout=timeout, trust_env=False)


def get_http_client() -> httpx.AsyncClient:
    global _HTTP_CLIENT
    if _HTTP_CLIENT is None or _HTTP_CLIENT.is_closed:
        _HTTP_CLIENT = _build_async_client(httpx.Timeout(120, connect=15))
    return _HTTP_CLIENT


async def close_http_client() -> None:
    global _HTTP_CLIENT
    if _HTTP_CLIENT is not None and not _HTTP_CLIENT.is_closed:
        await _HTTP_CLIENT.aclose()
    _HTTP_CLIENT = None


# ---------------------------------------------------------------- API usage & cost
USAGE_LOCK = threading.Lock()
# 元 per 1M tokens: (input cache miss, input cache hit, output). Official list prices read 2026-10-23;
# DeepSeek charges double in its peak hours (see is_deepseek_peak). Unknown models are logged without a cost.
PRICES = {
    "deepseek-flash": (1.0, 0.02, 4.0),
    "deepseek-v4-pro": (4.5, 0.15, 13.5),
    "qwen3.8-omni-flash": (0.8, 0.1, 2.7),
}
# Cloud metering prices a model missing from PRICES at this deliberately high rate, so it still counts
# against the shared daily budget instead of being free.
UNPRICED_FALLBACK = (4.0, 1.0, 16.0)
# Cloud limits on what one server-paid text request may send and receive.
CLOUD_MAX_PROMPT_CHARS = 40_000
CLOUD_MAX_OUTPUT_TOKENS = 8192
DEEPSEEK_ASR_YUAN_PER_HOUR = 0.4
BAILIAN_TTS_YUAN_PER_10K_CHARS = 1.0


def is_deepseek_peak(t: float) -> bool:
    """Beijing time Mon–Fri 9:00–12:00 and 14:00–18:00 (public holidays are ignored here)."""
    bj = time.gmtime(t + 8 * 3600)
    return bj.tm_wday < 5 and (9 <= bj.tm_hour < 12 or 14 <= bj.tm_hour < 18)


def _append_usage(row: dict) -> None:
    line = json.dumps(row, ensure_ascii=False) + "\n"
    with USAGE_LOCK:
        USAGE_PATH.parent.mkdir(parents=True, exist_ok=True)
        with open(USAGE_PATH, "a", encoding="utf-8") as f:
            f.write(line)


def _record_cloud_usage(
    metric: str,
    provider_label: str,
    model: str,
    in_tokens: int = 0,
    out_tokens: int = 0,
    secs: float = 0.0,
    chars: int = 0,
    cost: float | None = None,
) -> None:
    uid = CURRENT_USER_ID.get()
    if not uid or not is_cloud_mode():
        return
    from backend import accounts

    accounts.record_usage(
        uid,
        metric=metric,
        provider=provider_label,
        model=model,
        in_tokens=in_tokens,
        out_tokens=out_tokens,
        secs=secs,
        chars=chars,
        cost_yuan=cost or 0.0,
    )


def log_usage(p: dict, usage: dict | None) -> None:
    if p.get("byok"):
        return
    if not usage or not isinstance(usage, dict):
        return
    now = time.time()
    tin = max(0, int(usage.get("prompt_tokens") or 0))
    tout = max(0, int(usage.get("completion_tokens") or 0))
    cached = max(
        0,
        int(usage.get("prompt_cache_hit_tokens") or (usage.get("prompt_tokens_details") or {}).get("cached_tokens") or 0),
    )
    cached = min(cached, tin)
    model = str(p.get("model") or "")
    price = PRICES.get(model)
    if price is None and is_cloud_mode():
        price = UNPRICED_FALLBACK
    cost = None
    if price:
        k = 2 if model.startswith("deepseek") and is_deepseek_peak(now) else 1
        cost = round(((tin - cached) * price[0] + cached * price[1] + tout * price[2]) / 1e6 * k, 6)
    _append_usage(
        {
            "t": int(now),
            "month": time.strftime("%Y-%m"),
            "provider": p.get("label", ""),
            "model": model,
            "in": tin,
            "cached": cached,
            "out": tout,
            "cost": cost,
        }
    )
    _record_cloud_usage(
        CURRENT_USAGE_METRIC.get() or "ai",
        str(p.get("label") or ""),
        model,
        in_tokens=tin,
        out_tokens=tout,
        cost=cost,
    )


def log_asr_usage(seconds: float, byok: bool = False) -> None:
    if byok:
        return
    now = time.time()
    secs = max(0.0, float(seconds))
    cost = round(secs / 3600.0 * DEEPSEEK_ASR_YUAN_PER_HOUR, 6)
    _append_usage(
        {
            "t": int(now),
            "month": time.strftime("%Y-%m"),
            "provider": "DeepSeek",
            "model": "deepseek-asr",
            "in": 0,
            "cached": 0,
            "out": 0,
            "secs": round(secs, 1),
            "cost": cost,
        }
    )
    _record_cloud_usage("stt", "DeepSeek", "deepseek-asr", secs=secs, cost=cost)


def log_tts_usage(model: str, chars: int, byok: bool = False) -> None:
    if byok:
        return
    now = time.time()
    n = max(0, int(chars))
    cost = round(n / 10000.0 * BAILIAN_TTS_YUAN_PER_10K_CHARS, 6)
    _append_usage(
        {
            "t": int(now),
            "month": time.strftime("%Y-%m"),
            "provider": "Bailian text-to-speech",
            "model": model,
            "in": 0,
            "cached": 0,
            "out": 0,
            "chars": n,
            "cost": cost,
        }
    )
    _record_cloud_usage("tts", "Bailian text-to-speech", model, chars=n, cost=cost)


def summarize_usage(month: str | None = None) -> dict:
    """This month's AI calls, tokens and cost per model, from data/usage.jsonl."""
    target_month = month or time.strftime("%Y-%m")
    by: dict[str, dict] = {}
    if USAGE_PATH.exists():
        for line in USAGE_PATH.read_text("utf-8").splitlines():
            try:
                r = json.loads(line)
            except Exception:
                continue
            if r.get("month") != target_month:
                continue
            model = str(r.get("model") or "")
            m = by.setdefault(
                model,
                {"model": model, "provider": r.get("provider", ""), "calls": 0, "in": 0, "out": 0, "cost": 0.0, "unpriced": 0},
            )
            m["calls"] += 1
            m["in"] += int(r.get("in") or 0)
            m["out"] += int(r.get("out") or 0)
            if r.get("cost") is None:
                m["unpriced"] += 1
            else:
                m["cost"] += float(r["cost"])
    rows = sorted(by.values(), key=lambda x: -x["cost"])
    for x in rows:
        x["cost"] = round(x["cost"], 6)
    return {"month": target_month, "models": rows, "total": round(sum(m["cost"] for m in rows), 4)}


# ---------------------------------------------------------------- LLM proxy
EN_RULE = (
    "Golden rule: write in English only. Never use Chinese or any other language, never give a translation, "
    "not even in brackets. Use simple, very common words."
)
CJK = re.compile(r"[\u3000-\u303f\u3400-\u9fff\uff00-\uffef]")


def has_cjk(x) -> bool:
    return bool(CJK.search(json.dumps(x, ensure_ascii=False) if not isinstance(x, str) else x))


def provider(name: str) -> dict:
    with CFG_LOCK:
        p = dict(CFG["providers"].get(name) or {})
    if is_cloud_mode():
        if name == "deepseek" and byok_key("deepseek"):
            p["api_key"] = byok_key("deepseek")
            p["base_url"] = OFFICIAL_BYOK_URLS["deepseek"]
            p["model"] = p.get("model") or "deepseek-flash"
            p["byok"] = True
            return p
        if name == "omni" and byok_key("bailian"):
            p["api_key"] = byok_key("bailian")
            p["base_url"] = OFFICIAL_BYOK_URLS["omni"]
            p["model"] = p.get("model") or "qwen3.8-omni-flash"
            p["byok"] = True
            return p
    if not p or not p.get("api_key") or not p.get("model"):
        if is_cloud_mode():
            raise HTTPException(503, f"{p.get('label', name)} is not enabled on this server yet.")
        raise HTTPException(400, f"Add the API key and model for {p.get('label', name)} in Settings first.")
    return p


def extract_json(text: str):
    text = str(text or "").strip()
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


def _parse_chat_content(p: dict, r: httpx.Response) -> tuple[str, dict | None]:
    try:
        data = r.json()
    except ValueError:
        raise HTTPException(502, f"{p.get('label')} did not return JSON. Try again.")
    if not isinstance(data, dict):
        raise HTTPException(502, f"{p.get('label')} returned an unexpected response.")
    if data.get("error") and not data.get("choices"):
        err_msg = _scrub(str(data["error"]))[:300]
        raise HTTPException(502, f"{p.get('label')} returned an error: {err_msg}")
    choices = data.get("choices")
    if not isinstance(choices, list) or not choices or not isinstance(choices[0], dict):
        raise HTTPException(502, f"{p.get('label')} returned an empty answer. Try again.")
    msg = choices[0].get("message")
    if not isinstance(msg, dict):
        raise HTTPException(502, f"{p.get('label')} returned a malformed message. Try again.")
    return str(msg.get("content") or ""), data.get("usage")


async def chat_completion(
    p: dict,
    messages: list,
    want_json: bool,
    stream: bool = False,
    temperature: float = 0.6,
    think: bool = True,
) -> str:
    url = str(p["base_url"]).rstrip("/") + "/chat/completions"
    body: dict = {"model": p["model"], "messages": messages, "temperature": temperature}
    if not think and "deepseek" in str(p["base_url"]):
        # DeepSeek thinks by default; for short fixed-format tasks the hidden reasoning costs several times the answer
        body["thinking"] = {"type": "disabled"}
    if want_json and not stream:
        body["response_format"] = {"type": "json_object"}
    if stream:
        body["stream"] = True
        body["stream_options"] = {"include_usage": True}
    if is_cloud_mode() and not p.get("byok"):
        body["max_tokens"] = CLOUD_MAX_OUTPUT_TOKENS
    headers = {"Authorization": f"Bearer {p['api_key']}", "Content-Type": "application/json"}
    client = get_http_client()
    try:
        if not stream:
            r = await client.post(url, json=body, headers=headers)
            # Fall back cleanly if a custom OpenAI-compatible provider rejects response_format.
            if r.status_code == 400 and "response_format" in body and "response_format" in r.text.lower():
                body.pop("response_format", None)
                r = await client.post(url, json=body, headers=headers)
            if r.status_code >= 400:
                detail = _scrub(r.text)[:300]
                raise HTTPException(502, f"{p.get('label')} returned an error {r.status_code}: {detail}")
            content, usage = _parse_chat_content(p, r)
            log_usage(p, usage)
            return content
        parts, usage = [], None
        async with client.stream("POST", url, json=body, headers=headers) as r:
            if r.status_code >= 400:
                txt = _scrub((await r.aread()).decode("utf-8", "ignore"))[:300]
                raise HTTPException(502, f"{p.get('label')} returned an error {r.status_code}: {txt}")
            async for line in r.aiter_lines():
                if not line.startswith("data:"):
                    continue
                data_s = line[5:].strip()
                if data_s == "[DONE]":
                    break
                try:
                    chunk = json.loads(data_s)
                    usage = chunk.get("usage") or usage
                    ch = chunk.get("choices")
                    if ch and ch[0].get("delta", {}).get("content"):
                        parts.append(ch[0]["delta"]["content"])
                except Exception:
                    continue
        log_usage(p, usage)
        return "".join(parts)
    except HTTPException:
        raise
    except httpx.HTTPError as e:
        raise HTTPException(502, f"Could not reach {p.get('label')}: {e.__class__.__name__}. Check the network and the API address.")


async def ai_json_en(messages: list, temperature: float = 0.5, think: bool = False):
    """One JSON answer from the text provider; asked again once if any Chinese slipped in."""
    if is_cloud_mode() and byok_key("deepseek"):
        tp = "deepseek"
    else:
        with CFG_LOCK:
            tp = CFG.get("text_provider", "deepseek")
    p = provider(tp)
    msgs = [{"role": "system", "content": EN_RULE + "\nReply with one valid JSON value only, no markdown fences, no extra text."}] + messages
    out = extract_json(await chat_completion(p, msgs, True, temperature=temperature, think=think))
    if has_cjk(out):
        msgs = msgs + [
            {"role": "assistant", "content": json.dumps(out, ensure_ascii=False)},
            {"role": "user", "content": "That has Chinese in it. Write it again in English only, same JSON shape."},
        ]
        out = extract_json(await chat_completion(p, msgs, True, temperature=temperature, think=think))
    return out


async def ai_text_cached(body: dict, before_call=None) -> dict:
    with CFG_LOCK:
        default_tp = CFG.get("text_provider", "deepseek")
    if is_cloud_mode():
        # The server picks the provider; a client-chosen one could switch to a model the budget does not price.
        name = "deepseek" if byok_key("deepseek") else default_tp
    else:
        name = str(body.get("provider") or default_tp)
    p = provider(name)
    raw_msgs = body.get("messages")
    if raw_msgs is None:
        msgs = [{"role": "user", "content": str(body.get("prompt") or "")}]
    else:
        if not isinstance(raw_msgs, list) or not raw_msgs or not all(isinstance(m, dict) for m in raw_msgs):
            raise HTTPException(400, "messages must be a non-empty list of message objects.")
        msgs = [{"role": str(m.get("role") or "user"), "content": m.get("content")} for m in raw_msgs]
    if is_cloud_mode() and len(json.dumps(msgs, ensure_ascii=False)) > CLOUD_MAX_PROMPT_CHARS:
        raise HTTPException(413, "This request is too long for the AI. Shorten the text and try again.")
    want_json = bool(body.get("json"))
    note = EN_RULE + ("\nReply with one valid JSON value only, no markdown fences, no extra text." if want_json else "")
    if msgs and msgs[0].get("role") == "system":
        msgs = [{"role": "system", "content": str(msgs[0].get("content") or "") + "\n\n" + note}] + msgs[1:]
    else:
        msgs = [{"role": "system", "content": note}] + msgs
    think = body.get("think", True) is not False
    temp_raw = body.get("temperature")
    try:
        temperature = 0.6 if temp_raw is None else float(temp_raw)
    except (TypeError, ValueError):
        raise HTTPException(400, "temperature must be a number.")

    key = hashlib.sha256(json.dumps([p["model"], msgs, want_json, think], ensure_ascii=False).encode()).hexdigest()[:32]
    cpath = AI_CACHE / (key + ".json")

    use_cache = bool(body.get("cache") or body.get("cache_only"))
    if use_cache and cpath.exists():
        try:
            cached_text = json.loads(cpath.read_text("utf-8"))["text"]
            if want_json:
                return {"json": extract_json(cached_text)}
            return {"text": cached_text}
        except Exception:
            # Corrupted or previously malformed cache file: evict and regenerate.
            cpath.unlink(missing_ok=True)
    if body.get("cache_only"):
        return {"miss": True}

    if before_call is not None:
        before_call()

    text = await chat_completion(p, msgs, want_json, temperature=temperature, think=think)
    if CJK.search(text):
        retry_msgs = msgs + [
            {"role": "assistant", "content": text},
            {"role": "user", "content": EN_RULE + " Write your answer again in English only, same format."},
        ]
        text = await chat_completion(p, retry_msgs, want_json, temperature=temperature, think=think)

    # Validate JSON BEFORE writing to cache so malformed model outputs can never poison future retries.
    if want_json:
        parsed = extract_json(text)
        if body.get("cache") and text.strip():
            atomic_write_text(cpath, json.dumps({"t": int(time.time()), "text": text}, ensure_ascii=False))
        return {"json": parsed}

    if body.get("cache") and text.strip():
        atomic_write_text(cpath, json.dumps({"t": int(time.time()), "text": text}, ensure_ascii=False))
    return {"text": text}


async def list_provider_models(name: str) -> dict:
    with CFG_LOCK:
        p = dict(CFG["providers"].get(name) or {})
    if not p.get("api_key"):
        raise HTTPException(400, "Enter the API key first.")
    client = get_http_client()
    try:
        r = await client.get(
            str(p["base_url"]).rstrip("/") + "/models",
            headers={"Authorization": f"Bearer {p['api_key']}"},
            timeout=20,
        )
        if r.status_code >= 400:
            raise HTTPException(502, f"Could not get the model list {r.status_code}: {scrub_secrets(r.text)[:200]}")
        try:
            data = r.json()
        except ValueError:
            raise HTTPException(502, "The provider did not return JSON for the model list.")
        items = data.get("data", []) if isinstance(data, dict) else []
        if not isinstance(items, list):
            items = []
        return {"models": sorted(m.get("id") for m in items if isinstance(m, dict) and m.get("id"))}
    except HTTPException:
        raise
    except httpx.HTTPError as e:
        raise HTTPException(502, f"Could not connect: {e.__class__.__name__}")


# ---------------------------------------------------------------- cloud ASR
DEEPSEEK_ASR_URL = "https://api.deepseek.com/v1/tools/asr"


async def cloud_asr(samples: np.ndarray) -> str:
    """DeepSeek speech recognition: 16 kHz mono float32 samples in, plain text out.

    Faster than local Whisper and preserves grammar mistakes, but returns no word timings.
    Any failure raises; the caller falls back to local Whisper.
    """
    user_key = byok_key("deepseek")
    using_byok = bool(user_key)
    if using_byok:
        key = user_key
    else:
        with CFG_LOCK:
            key = str((CFG["providers"].get("deepseek") or {}).get("api_key") or "").strip()
    if not key:
        raise RuntimeError("No DeepSeek key")
    client = get_http_client()
    r = await client.post(
        DEEPSEEK_ASR_URL,
        headers={"Authorization": f"Bearer {key}"},
        files={"file": ("audio.wav", wav_bytes(samples), "audio/wav")},
        timeout=httpx.Timeout(35, connect=10),
    )
    if r.status_code != 200:
        raise RuntimeError(f"DeepSeek speech recognition failed {r.status_code}: {_scrub(r.text)[:200]}")
    try:
        data = r.json()
    except Exception as e:
        raise RuntimeError("DeepSeek speech recognition did not return JSON") from e
    text = str(data.get("text") or "").strip() if isinstance(data, dict) else ""
    if not text:
        raise RuntimeError("DeepSeek speech recognition returned no text")
    log_asr_usage(len(samples) / SR, byok=using_byok)
    return text


async def cloud_asr_long(samples: np.ndarray, chunk_secs: float = 95.0) -> str:
    """Transcribe recordings of any length up to 4 min by splitting at quiet frames when > 105 s."""
    max_single = int(105 * SR)
    if len(samples) <= max_single:
        return await cloud_asr(samples)
    parts: list[str] = []
    pos = 0
    total = len(samples)
    step = int(chunk_secs * SR)
    win = int(SR * 0.2)
    while pos < total:
        end = min(total, pos + step)
        if end < total:
            # Search a 12-second window around `end` for the quietest 200 ms boundary.
            lo = max(pos + int(30 * SR), end - int(10 * SR))
            hi = min(total - win, end + int(2 * SR))
            if hi > lo:
                seg = samples[lo:hi]
                n_frames = len(seg) // win
                if n_frames > 0:
                    rms = np.sqrt((seg[: n_frames * win].reshape(n_frames, win) ** 2).mean(axis=1))
                    end = lo + int(np.argmin(rms)) * win + win // 2
        chunk = samples[pos:end]
        if len(chunk) >= int(SR * 0.3):
            t = await cloud_asr(chunk)
            if t:
                parts.append(t)
        pos = end
    return " ".join(parts).strip()


# ---------------------------------------------------------------- Bailian TTS
TTS_PATH = "/services/aigc/multimodal-generation/generation"

_TTS_MIME = {
    ".wav": "audio/wav",
    ".mp3": "audio/mpeg",
    ".ogg": "audio/ogg",
    ".m4a": "audio/mp4",
    ".aac": "audio/aac",
    ".webm": "audio/webm",
}
_TTS_INFLIGHT: dict[str, asyncio.Lock] = {}


def tts_conf(require_on: bool = True) -> dict:
    """The TTS provider, falling back to the Qwen-Omni key when its own key is blank."""
    with CFG_LOCK:
        p = dict(CFG["providers"].get("tts") or {})
        omni_key = str((CFG["providers"].get("omni") or {}).get("api_key") or "").strip()
    user_bailian = byok_key("bailian")
    if user_bailian:
        return {
            "api_key": user_bailian,
            "base_url": OFFICIAL_BYOK_URLS["tts"],
            "model": str(p.get("model") or TTS_DEFAULT_MODEL).strip() or TTS_DEFAULT_MODEL,
            "voice": str(p.get("voice") or TTS_DEFAULT_VOICE).strip() or TTS_DEFAULT_VOICE,
            "byok": True,
        }
    if require_on and not p.get("on"):
        raise HTTPException(400, "Bailian text-to-speech is off. Turn it on in Settings › Voices.")
    key = str(p.get("api_key") or "").strip() or omni_key
    if not key:
        raise HTTPException(400, "Bailian text-to-speech has no API key. Add one in Settings, or set up the Qwen-Omni key first.")
    return {
        "api_key": key,
        "base_url": str(p.get("base_url") or "https://dashscope.aliyuncs.com/api/v1").strip().rstrip("/"),
        "model": str(p.get("model") or TTS_DEFAULT_MODEL).strip() or TTS_DEFAULT_MODEL,
        "voice": str(p.get("voice") or TTS_DEFAULT_VOICE).strip() or TTS_DEFAULT_VOICE,
        "byok": False,
    }


def _tts_audio_type(raw: bytes, content_type: str = "", url: str = "") -> tuple[str, str]:
    """Trust the audio magic bytes first, then Content-Type, then URL extension."""
    ext = ""
    if raw[:4] == b"RIFF" and raw[8:12] == b"WAVE":
        ext = "wav"
    elif raw[:4] == b"OggS":
        ext = "ogg"
    elif raw[:3] == b"ID3" or (len(raw) > 1 and raw[0] == 0xFF and (raw[1] & 0xE0) == 0xE0):
        ext = "mp3"
    elif raw[4:8] == b"ftyp":
        ext = "m4a"
    elif raw[:4] == b"\x1a\x45\xdf\xa3":
        ext = "webm"
    if not ext:
        ct = (content_type or "").split(";")[0].strip().lower()
        ct_map = {
            "audio/wav": "wav",
            "audio/x-wav": "wav",
            "audio/wave": "wav",
            "audio/mpeg": "mp3",
            "audio/mp3": "mp3",
            "audio/ogg": "ogg",
            "audio/mp4": "m4a",
            "audio/aac": "aac",
            "audio/webm": "webm",
        }
        ext = ct_map.get(ct, "")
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


async def tts_audio(text: str, voice: str, model: str, base_url: str, key: str, use_cache: bool = True, before_call=None, byok: bool = False) -> tuple[Path, str]:
    """Synthesize via Bailian TTS and cache under data/tts/<sha256(model+voice+text)>."""
    digest = hashlib.sha256(json.dumps([model, voice, text], ensure_ascii=False, separators=(",", ":")).encode("utf-8")).hexdigest()
    if use_cache:
        hit = _tts_cached(digest)
        if hit:
            return hit

    # Deduplicate concurrent synthesis requests for the same digest.
    lock = _TTS_INFLIGHT.get(digest)
    if lock is None:
        if len(_TTS_INFLIGHT) > 256:
            for k in [k for k, v in _TTS_INFLIGHT.items() if not v.locked()]:
                _TTS_INFLIGHT.pop(k, None)
        lock = asyncio.Lock()
        _TTS_INFLIGHT[digest] = lock

    async with lock:
        if use_cache:
            hit = _tts_cached(digest)
            if hit:
                return hit

        if before_call is not None:
            before_call()

        if model.startswith("qwen-audio"):
            url = base_url + "/services/audio/tts/SpeechSynthesizer"
            body = {"model": model, "input": {"text": text, "voice": voice, "format": "wav", "sample_rate": 24000}}
        else:
            url = base_url + TTS_PATH
            body = {"model": model, "input": {"text": text, "voice": voice, "language_type": "English"}}
        headers = {"Authorization": f"Bearer {key}", "Content-Type": "application/json"}
        client = get_http_client()
        try:
            r = await client.post(url, json=body, headers=headers, timeout=httpx.Timeout(20, connect=10))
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
                detail = _scrub(detail)[:200]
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
                a = await client.get(audio_url, timeout=httpx.Timeout(20, connect=10))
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
        atomic_write_bytes(path, raw)
        log_tts_usage(model, len(text), byok=byok)
        return path, mime


async def test_byok_key(kind: str) -> dict:
    """Validate a user-supplied BYOK key against hardcoded official DeepSeek or Bailian endpoints."""
    if kind == "deepseek":
        if not byok_key("deepseek"):
            raise HTTPException(400, "Enter your DeepSeek API key first.")
        p = provider("deepseek")
        reply = await chat_completion(p, [{"role": "user", "content": "Reply with the word OK."}], False, think=False)
        return {"ok": True, "provider": "deepseek", "reply": (reply or "OK").strip()[:60]}
    if kind == "bailian":
        if not byok_key("bailian"):
            raise HTTPException(400, "Enter your Alibaba Cloud Bailian API key first.")
        p = tts_conf(require_on=False)
        path, _ = await tts_audio("Hello.", p["voice"], p["model"], p["base_url"], p["api_key"], use_cache=False, byok=True)
        return {"ok": True, "provider": "bailian", "reply": f"Bailian connected ({max(1, path.stat().st_size // 1024)} KB voice sample)"}
    raise HTTPException(400, "Choose deepseek or bailian.")
