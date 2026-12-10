"""Echo · local English speaking and listening practice (backend)

Run: double-click start.command (Mac) or start.bat (Windows), or `.venv/bin/python app.py`
then open http://127.0.0.1:8765
"""
from __future__ import annotations

import asyncio
import base64
import json
import os
import re
import shutil
import subprocess
import sys
import threading
import time
from contextlib import asynccontextmanager
from pathlib import Path

if sys.platform == "win32":
    os.environ.setdefault("PYTHONUTF8", "1")
    os.environ.setdefault("PYTHONIOENCODING", "utf-8")
    os.environ.setdefault("HF_HUB_DISABLE_SYMLINKS_WARNING", "1")

# Fast path for legacy `python app.py --transcribe <rel>`: avoid loading FastAPI or recordings.
if __name__ == "__main__" and len(sys.argv) == 3 and sys.argv[1] == "--transcribe":
    from backend.whisper_worker import transcribe_file_inproc

    transcribe_file_inproc(sys.argv[2])
    sys.exit(0)

import uvicorn
from fastapi import FastAPI, File, Form, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles

from backend.ai import (
    CJK,
    EN_RULE,
    ai_text_cached,
    chat_completion,
    close_http_client,
    cloud_asr,
    extract_json,
    list_provider_models,
    provider,
    summarize_usage,
    tts_audio,
    tts_conf,
)
from backend.audio import (
    FILLER_PROMPT,
    MAX_UPLOAD_BYTES,
    PITCH_HOP,
    SR,
    decode_audio,
    drop_repeats,
    evict_idle_media_pcm,
    looped,
    media_samples,
    pitch_track,
    seekable_media,
    speech_onset,
    speech_seconds,
    wav_bytes,
    word_list,
)
from backend.config import (
    AUDIO_EXT,
    BACKUPS,
    CFG,
    CFG_LOCK,
    MY_DIR,
    ROOT,
    STATE_PATH,
    TRANS,
    TTS_DEFAULT_VOICE,
    TTS_VOICES,
    AppError,
    atomic_write_text,
    free_name,
    get_lessons,
    masked,
    materials,
    my_dir,
    my_folders,
    my_subdir,
    safe_media,
    update_cfg,
    use_hf_mirror_if_needed,
)
from backend.dictionary import (
    dict_lookup,
    lex_build_async,
    lex_status,
    lookup_word,
    words_info,
    words_pick,
)
from backend.security import read_json_object, verify_local_request
from backend.storage import (
    CURVE_KINDS,
    KINDS,
    close_rec_db,
    export_anki,
    init_recordings,
    list_recordings,
    read_state,
    rec_path,
    save_recording,
    write_state,
)
from backend.whisper_worker import (
    LAST_ACTIVE,
    QUEUE_LOCK,
    TRANSCRIPT_V,
    WHISPER,
    enqueue,
    find_tpath,
    has_transcript,
    job_status,
    mark_active,
    queue_snapshot,
    shutdown_worker,
    split_at_pauses,
    start_worker,
    stt,
    stt_backend,
    stt_model_id,
    tpath,
    warmup,
    whisper_run,
    whisper_text,
)

# Re-exported for tools/resplit_transcripts.py compatibility:
# STATE_PATH, TRANS, TRANSCRIPT_V, BACKUPS, decode_audio, safe_media, split_at_pauses, whisper_text, drop_repeats.
__all__ = [
    "app",
    "STATE_PATH",
    "TRANS",
    "TRANSCRIPT_V",
    "BACKUPS",
    "decode_audio",
    "safe_media",
    "split_at_pauses",
    "whisper_text",
    "drop_repeats",
    "tpath",
]

CLOUD_STT_KINDS = {"course", "chat", "review", "chunk", "words"}
TIMED_STT_KINDS = {"talk", "baseline", "r432", "solo", "shadow", "pron"}

MORNING_LABEL = "local.lucas.echo.morning"
MORNING_PLIST = Path.home() / "Library" / "LaunchAgents" / (MORNING_LABEL + ".plist")


async def run_blocking(fn):
    return await asyncio.get_running_loop().run_in_executor(None, fn)


async def _read_upload_limited(upload: UploadFile, max_bytes: int = MAX_UPLOAD_BYTES) -> bytes:
    chunks = []
    total = 0
    while True:
        chunk = await upload.read(1 << 20)
        if not chunk:
            break
        total += len(chunk)
        if total > max_bytes:
            raise HTTPException(413, f"Recording is too large (limit {max_bytes // (1024 * 1024)} MB).")
        chunks.append(chunk)
    return b"".join(chunks)


@asynccontextmanager
async def lifespan(_app: FastAPI):
    use_hf_mirror_if_needed(stt_model_id())
    init_recordings()
    start_worker()
    try:
        yield
    finally:
        await close_http_client()
        shutdown_worker()
        close_rec_db()


app = FastAPI(lifespan=lifespan)


@app.middleware("http")
async def security_and_headers(request: Request, call_next):
    blocked = verify_local_request(request)
    if blocked is not None:
        return blocked
    resp = await call_next(request)
    if not request.url.path.startswith("/api/media"):
        resp.headers["Cache-Control"] = "no-cache"
    return resp


@app.exception_handler(HTTPException)
async def http_err(_, exc: HTTPException):
    return JSONResponse({"error": exc.detail}, status_code=exc.status_code)


@app.exception_handler(AppError)
async def app_err(_, exc: AppError):
    return JSONResponse({"error": exc.detail}, status_code=exc.status_code)


# ---------------------------------------------------------------- dictionary & TTS
@app.get("/api/dict")
def api_dict(w: str = ""):
    """Offline ECDICT entry for a word, with its dictionary form when inflected."""
    return dict_lookup(w)


@app.post("/api/tts")
async def api_tts(req: Request):
    mark_active()
    body = await read_json_object(req)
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


# ---------------------------------------------------------------- lessons, media & transcripts
@app.get("/api/lessons")
def api_lessons():
    lessons, err = get_lessons()
    return {"lessons": lessons, "error": err}


@app.get("/api/media")
def api_media(path: str):
    p = seekable_media(safe_media(path))
    return FileResponse(p, media_type="audio/mp4")


@app.get("/api/transcript")
def api_transcript(path: str, ensure: int = 0):
    tp = find_tpath(path)
    if tp is not None:
        try:
            return json.loads(tp.read_text("utf-8"))
        except ValueError:
            tp.unlink(missing_ok=True)
    if ensure:
        safe_media(path)
        if job_status(path) != "running":
            mark_active()
        enqueue(path, front=True)
    return {"status": job_status(path), "queue": queue_snapshot()["queue"]}


@app.post("/api/transcribe_all")
def api_transcribe_all():
    lessons, _ = get_lessons()
    n = 0
    for l in lessons:
        rel = l.get("f")
        if rel and not has_transcript(rel):
            enqueue(rel)
            n += 1
    for m in materials(job_status):
        if m["status"] == "missing":
            enqueue(m["f"])
            n += 1
    return {"queued": n}


# ---------------------------------------------------------------- learner's own materials
@app.get("/api/materials")
def api_materials():
    items = materials(job_status)
    for m in items:
        if m["status"] == "missing":
            enqueue(m["f"], front=True)
            m["status"] = job_status(m["f"])
    return {"dir": str(my_dir()), "items": items, "folders": my_folders(), "exts": sorted(AUDIO_EXT)}


@app.post("/api/materials")
async def api_materials_add(files: list[UploadFile] = File(...), folder: str = Form("")):
    bad = [f.filename or "(unnamed)" for f in files if Path(f.filename or "").suffix.lower() not in AUDIO_EXT | {".txt"}]
    if bad:
        raise HTTPException(
            400,
            "These files are not a supported audio or text format: " + ", ".join(bad) + ". Use mp3, m4a, wav, flac, ogg, mp4 or txt.",
        )
    d = my_subdir(folder)
    d.mkdir(parents=True, exist_ok=True)
    added = []
    for f in files:
        dest = free_name(d, f.filename or "audio")
        part = dest.with_name(dest.name + ".part")

        def copy(src=f.file, part_path=part):
            try:
                with open(part_path, "wb") as out:
                    shutil.copyfileobj(src, out, 1 << 20)
            except BaseException:
                part_path.unlink(missing_ok=True)
                raise

        await run_blocking(copy)
        part.replace(dest)
        added.append(f"{MY_DIR}/{dest.relative_to(my_dir()).as_posix()}")
        if dest.suffix.lower() != ".txt":
            enqueue(added[-1], front=True)
    return {"added": added, **api_materials()}


@app.post("/api/materials/text")
async def api_materials_text(req: Request):
    body = await read_json_object(req)
    text = str(body.get("text") or "").strip()
    if not re.search(r"[A-Za-z]", text):
        raise HTTPException(400, "Paste some English text first.")
    if len(text) > 50000:
        raise HTTPException(400, "That text is too long. Paste at most 50,000 characters at a time.")
    title = str(body.get("title") or "").strip() or " ".join(re.findall(r"[A-Za-z']+", text)[:6]) or "text"
    d = my_subdir(str(body.get("folder") or ""))
    d.mkdir(parents=True, exist_ok=True)
    dest = free_name(d, title[:60] + ".txt")
    await run_blocking(lambda: atomic_write_text(dest, text))
    return {"added": [f"{MY_DIR}/{dest.relative_to(my_dir()).as_posix()}"], **api_materials()}


@app.get("/api/materials/text")
def api_materials_text_get(path: str):
    p = safe_media(path)
    if p.suffix.lower() != ".txt":
        raise HTTPException(400, "Not a text file.")
    return {"text": p.read_text("utf-8", errors="replace")}


@app.post("/api/materials/folder")
async def api_materials_folder(req: Request):
    body = await read_json_object(req)
    name = str(body.get("name") or "").strip()
    if not name:
        raise HTTPException(400, "Give the folder a name.")
    my_subdir(name).mkdir(parents=True, exist_ok=True)
    return api_materials()


@app.post("/api/materials/reveal")
def api_materials_reveal():
    d = my_dir()
    d.mkdir(parents=True, exist_ok=True)
    if sys.platform == "win32":
        os.startfile(d)  # type: ignore[attr-defined]
    else:
        subprocess.Popen(["open" if sys.platform == "darwin" else "xdg-open", str(d)])
    return {"dir": str(d)}


# ---------------------------------------------------------------- STT, pitch & recordings
@app.post("/api/stt")
async def api_stt(
    audio: UploadFile = File(...),
    ref: str = Form(""),
    kind: str = Form(""),
    line: str = Form("daily"),
    meta: str = Form("{}"),
    cloud: str = Form(""),
):
    """Speech to text. With `kind`, archives audio + transcript + metrics without blocking the event loop."""
    mark_active()
    raw = await _read_upload_limited(audio)
    try:
        samples, speech_s, onset = await run_blocking(
            lambda: (lambda s: (s, speech_seconds(s), speech_onset(s)))(decode_audio(raw))
        )
    except Exception:
        raise HTTPException(400, "Could not decode this recording. Record it again.")
    if len(samples) < SR * 0.3 or speech_s < 0.25:
        return {"text": "", "words": []}
    if kind and kind not in KINDS:
        raise HTTPException(400, "Unknown recording type")
    try:
        parsed = json.loads(meta) if len(meta) < 4000 else {}
    except Exception:
        parsed = {}
    m = parsed if isinstance(parsed, dict) else {}

    with CFG_LOCK:
        stt_engine = CFG.get("stt_engine")
        ds_key = str((CFG["providers"].get("deepseek") or {}).get("api_key") or "").strip()

    secs = len(samples) / SR
    use_cloud = (
        stt_engine == "deepseek"
        and bool(ds_key)
        and secs < 115
        and (cloud == "1" or kind in CLOUD_STT_KINDS)
        and kind not in TIMED_STT_KINDS
        and not (kind == "course" and m.get("seg") == "fast")
    )

    norm_line = "academic" if line == "academic" else "daily"
    if use_cloud:
        try:
            text = await cloud_asr(samples)
        except Exception:
            text = None
        if text is not None:
            if looped(text):
                return {"text": "", "words": []}
            if not kind:
                return {"text": text, "words": [], "onset": onset, "engine": "deepseek"}
            rec = await run_blocking(
                lambda: save_recording(raw, audio.filename, samples, {"segments": []}, text, kind, norm_line, m, engine="deepseek")
            )
            return {
                "text": text,
                "words": rec["words"],
                "id": rec["id"],
                "metrics": rec["metrics"],
                "stuck": rec["stuck"],
                "duration": rec["duration"],
                "onset": onset,
                "engine": "deepseek",
            }

    prompt = FILLER_PROMPT if kind in CURVE_KINDS else None
    cap = int(secs * 6) + 12 if secs < 20 else None
    res = await run_blocking(lambda: whisper_run(samples, words=True, prompt=prompt, max_tokens=cap))
    text = " ".join(s["text"].strip() for s in res.get("segments", [])).strip()
    if looped(text):
        return {"text": "", "words": []}
    if not kind:
        return {"text": text, "words": word_list(res), "onset": onset, "engine": "local"}
    rec = await run_blocking(
        lambda: save_recording(raw, audio.filename, samples, res, text, kind, norm_line, m, engine="local")
    )
    return {
        "text": text,
        "words": rec["words"],
        "id": rec["id"],
        "metrics": rec["metrics"],
        "stuck": rec["stuck"],
        "duration": rec["duration"],
        "onset": onset,
        "engine": "local",
    }


@app.post("/api/pitch")
async def api_pitch(audio: UploadFile = File(...)):
    raw = await _read_upload_limited(audio)
    try:
        f0 = await run_blocking(lambda: pitch_track(decode_audio(raw)))
    except Exception:
        raise HTTPException(400, "Could not decode this recording. Record it again.")
    return {"hop": PITCH_HOP / SR, "f0": f0}


@app.get("/api/pitch/media")
def api_pitch_media(path: str, s: float, e: float):
    if e < s or e - s > 120:
        raise HTTPException(400, "Invalid audio segment range.")
    x = media_samples(safe_media(path))
    a, b = max(0, int((s - 0.05) * SR)), min(len(x), int((e + 0.15) * SR))
    return {"hop": PITCH_HOP / SR, "f0": pitch_track(x[a:b])}


@app.get("/api/recordings")
def api_recordings(kinds: str = "", line: str = "", limit: int | None = None, offset: int = 0):
    if limit is not None and (limit < 1 or limit > 5000):
        raise HTTPException(400, "limit must be between 1 and 5000.")
    if offset < 0:
        raise HTTPException(400, "offset must be non-negative.")
    return {"recordings": list_recordings(kinds=kinds, line=line, limit=limit, offset=offset)}


@app.get("/api/recordings/{rid}")
def api_recording(rid: str):
    return json.loads(rec_path(rid, "json").read_text("utf-8"))


@app.get("/api/recordings/{rid}/audio")
def api_recording_audio(rid: str):
    p = rec_path(rid, "audio")
    mt = {".m4a": "audio/mp4", ".ogg": "audio/ogg", ".wav": "audio/wav"}.get(p.suffix, "audio/webm")
    return FileResponse(p, media_type=mt)


# ---------------------------------------------------------------- AI proxy
@app.post("/api/ai/text")
async def api_ai_text(req: Request):
    mark_active()
    body = await read_json_object(req)
    return await ai_text_cached(body)


@app.post("/api/ai/audio")
async def api_ai_audio(audio: UploadFile = File(...), prompt: str = Form(...), want_json: int = Form(1)):
    mark_active()
    p = provider("omni")
    raw = await _read_upload_limited(audio)

    def prep_b64() -> str:
        samples = decode_audio(raw)
        if len(samples) > SR * 240:
            samples = samples[: SR * 240]
        return base64.b64encode(wav_bytes(samples)).decode()

    try:
        b64 = await run_blocking(prep_b64)
    except Exception:
        raise HTTPException(400, "Could not decode this recording. Record it again.")
    msgs = [
        {
            "role": "user",
            "content": [
                {"type": "input_audio", "input_audio": {"data": f"data:;base64,{b64}", "format": "wav"}},
                {
                    "type": "text",
                    "text": prompt
                    + "\n"
                    + EN_RULE
                    + ("\nReply with one valid JSON value only, no markdown fences." if want_json else ""),
                },
            ],
        }
    ]
    text = await chat_completion(p, msgs, bool(want_json), stream=True, temperature=0.3)
    if CJK.search(text):
        msgs += [
            {"role": "assistant", "content": text},
            {"role": "user", "content": "Rewrite your answer in simple English only. No Chinese at all. Same format."},
        ]
        text = await chat_completion(p, msgs, bool(want_json), stream=True, temperature=0.3)
    return {"json": extract_json(text)} if want_json else {"text": text}


# ---------------------------------------------------------------- progress state & Anki export
@app.get("/api/state")
def api_state():
    return read_state()


@app.post("/api/state")
async def api_state_save(req: Request):
    with QUEUE_LOCK:
        LAST_ACTIVE[0] = time.time()
    body = await read_json_object(req)
    await run_blocking(lambda: write_state(body))
    return {"ok": True}


@app.post("/api/export/anki")
def api_export_anki():
    return export_anki()


# ---------------------------------------------------------------- config, usage & status
@app.get("/api/config")
def api_config():
    return masked()


@app.post("/api/config")
async def api_config_save(req: Request):
    body = await read_json_object(req)
    return update_cfg(body)


@app.post("/api/config/test")
async def api_config_test(req: Request):
    body = await read_json_object(req)
    name = str(body.get("provider") or "")
    if name == "tts":
        p = tts_conf(require_on=False)
        path, _ = await tts_audio("Hello, this is a voice test.", p["voice"], p["model"], p["base_url"], p["api_key"], use_cache=False)
        return {"ok": True, "reply": f"Speech made ({max(1, path.stat().st_size // 1024)} KB)"}
    p = provider(name)
    if name == "omni":
        import numpy as np

        b64 = base64.b64encode(wav_bytes(np.zeros(SR // 2, dtype=np.float32))).decode()
        msgs = [
            {
                "role": "user",
                "content": [
                    {"type": "input_audio", "input_audio": {"data": f"data:;base64,{b64}", "format": "wav"}},
                    {"type": "text", "text": "Reply with the word OK."},
                ],
            }
        ]
        text = await chat_completion(p, msgs, False, stream=True)
    else:
        text = await chat_completion(p, [{"role": "user", "content": "Reply with the word OK."}], False)
    return {"ok": True, "reply": text[:80]}


@app.post("/api/config/models")
async def api_config_models(req: Request):
    body = await read_json_object(req)
    return await list_provider_models(str(body.get("provider") or ""))


@app.get("/api/usage")
def api_usage():
    return summarize_usage()


@app.get("/api/status")
def api_status():
    evict_idle_media_pcm()
    lessons, lesson_err = get_lessons()
    done = sum(1 for l in lessons if has_transcript(l["f"]))
    with CFG_LOCK:
        tts = dict(CFG["providers"].get("tts") or {})
        omni_key = str((CFG["providers"].get("omni") or {}).get("api_key") or "").strip()
        ds_key = str((CFG["providers"].get("deepseek") or {}).get("api_key") or "").strip()
        providers = {k: bool(v.get("api_key")) and bool(v.get("model")) for k, v in CFG["providers"].items()}
        stt_engine = CFG.get("stt_engine")
        text_provider = CFG.get("text_provider")
    tts_key = str(tts.get("api_key") or "").strip() or omni_key
    providers["tts"] = bool(tts_key) and bool(tts.get("model"))
    q = queue_snapshot()
    return {
        "lessons": len(lessons),
        "ielts_transcribed": done,
        "queue": q["queue"],
        "paused": q["paused"],
        "running": q["running"],
        "whisper": dict(WHISPER),
        "providers": providers,
        "tts": {"on": bool(tts.get("on")) and bool(tts_key), "voice": str(tts.get("voice") or TTS_DEFAULT_VOICE)},
        "stt": {"engine": "deepseek" if stt_engine == "deepseek" and ds_key else "local"},
        "text_provider": text_provider,
        "lesson_error": lesson_err,
        "lexicon": lex_status(),
        "morning": MORNING_PLIST.exists() if sys.platform == "darwin" else False,
        "platform": sys.platform,
    }


# ---------------------------------------------------------------- English-only word data
@app.post("/api/lookup")
async def api_lookup(req: Request):
    mark_active()
    body = await read_json_object(req)
    return await lookup_word(body)


@app.post("/api/words/info")
async def api_words_info(req: Request):
    body = await read_json_object(req)
    return await run_blocking(lambda: words_info(body))


@app.post("/api/words/pick")
async def api_words_pick(req: Request):
    body = await read_json_object(req)
    return await run_blocking(lambda: words_pick(body))


# ---------------------------------------------------------------- open Echo every morning (launchd)
def _echo_app_installed() -> bool:
    for candidate in (Path("/Applications/Echo.app"), Path.home() / "Applications" / "Echo.app", ROOT / "dist" / "Echo.app"):
        if candidate.is_dir():
            return True
    try:
        r = subprocess.run(
            ["/usr/bin/mdfind", "kMDItemCFBundleIdentifier == 'local.lucas.echo'"],
            capture_output=True,
            text=True,
            timeout=5,
        )
        return bool((r.stdout or "").strip())
    except Exception:
        return False


def _set_morning(on: bool) -> bool:
    if sys.platform != "darwin":
        raise HTTPException(400, "The 8:00 auto-open reminder is only available on macOS.")
    uid = os.getuid()
    subprocess.run(["launchctl", "bootout", f"gui/{uid}", str(MORNING_PLIST)], capture_output=True)
    if on:
        if not _echo_app_installed():
            raise HTTPException(
                400,
                "Echo.app is not installed yet. Build it with mac/build.sh and drag Echo.app to Applications first.",
            )
        MORNING_PLIST.parent.mkdir(parents=True, exist_ok=True)
        atomic_write_text(
            MORNING_PLIST,
            f"""<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>{MORNING_LABEL}</string>
  <key>ProgramArguments</key><array><string>/usr/bin/open</string><string>-b</string><string>local.lucas.echo</string></array>
  <key>StartCalendarInterval</key><dict><key>Hour</key><integer>8</integer><key>Minute</key><integer>0</integer></dict>
</dict></plist>
""",
        )
        r = subprocess.run(["launchctl", "bootstrap", f"gui/{uid}", str(MORNING_PLIST)], capture_output=True, text=True)
        if r.returncode != 0:
            MORNING_PLIST.unlink(missing_ok=True)
            raise HTTPException(500, "Could not set the 8:00 reminder: " + (r.stderr or "").strip()[:200])
    else:
        MORNING_PLIST.unlink(missing_ok=True)
    return MORNING_PLIST.exists()


@app.post("/api/morning")
async def api_morning(req: Request):
    body = await read_json_object(req)
    on = await run_blocking(lambda: _set_morning(bool(body.get("on"))))
    return {"on": on}


# Keep static mount last so all /api/* routes take precedence.
app.mount("/", StaticFiles(directory=ROOT / "static", html=True), name="static")

if __name__ == "__main__":
    use_hf_mirror_if_needed(stt_model_id())
    init_recordings()
    start_worker()
    threading.Thread(target=warmup, daemon=True, name="echo-whisper-warmup").start()
    lex_build_async()
    api_transcribe_all()
    uvicorn.run(app, host="127.0.0.1", port=int(os.environ.get("ECHO_PORT") or 8765), log_level="warning")
