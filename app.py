"""Echo · English speaking and listening practice (local desktop & cloud multi-user backend).

Local mode (default):
  double-click start.command (Mac) or start.bat (Windows), or `.venv/bin/python app.py`
  then open http://127.0.0.1:8765

Cloud mode (ECHO_CLOUD=1):
  Multi-user accounts, cookie sessions, per-user storage isolation, cloud-only ASR/TTS/LLM,
  daily quota enforcement, and Alipay billing / voucher slots.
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
from fastapi import FastAPI, File, Form, HTTPException, Request, Response, UploadFile
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles

from backend import accounts
from backend.ai import (
    CJK,
    CURRENT_USAGE_METRIC,
    CURRENT_USER_ID,
    EN_RULE,
    USER_API_KEYS,
    ai_text_cached,
    byok_key,
    chat_completion,
    close_http_client,
    cloud_asr,
    cloud_asr_long,
    extract_json,
    list_provider_models,
    provider,
    summarize_usage,
    test_byok_key,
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
    atomic_write_bytes,
    atomic_write_text,
    free_name,
    get_lessons,
    is_cloud_mode,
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
from backend.security import client_ip, is_https_request, read_json_object, verify_local_request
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
CLOUD_MAX_UPLOAD_BYTES = 15 * 1024 * 1024  # 15 MB audio cap in cloud mode
CLOUD_MAX_TXT_BYTES = 200 * 1024  # 200 KB per uploaded .txt file in cloud mode
CLOUD_MAX_DECODE_SECS = 250  # longest plan clip is 240 s; decoding stops past this
CLOUD_MAX_AUDIO_PROMPT_CHARS = 8000
CLOUD_MAX_MATERIAL_FILES = 100
CLOUD_MAX_MATERIAL_BYTES = 5 * 1024 * 1024
CLOUD_MAX_MATERIAL_FOLDERS = 30

MORNING_LABEL = "local.lucas.echo.morning"
MORNING_PLIST = Path.home() / "Library" / "LaunchAgents" / (MORNING_LABEL + ".plist")


async def run_blocking(fn):
    return await asyncio.get_running_loop().run_in_executor(None, fn)


async def _read_upload_limited(upload: UploadFile, max_bytes: int | None = None) -> bytes:
    limit = max_bytes if max_bytes is not None else (CLOUD_MAX_UPLOAD_BYTES if is_cloud_mode() else MAX_UPLOAD_BYTES)
    chunks = []
    total = 0
    while True:
        chunk = await upload.read(1 << 20)
        if not chunk:
            break
        total += len(chunk)
        if total > limit:
            raise HTTPException(413, f"Recording is too large (limit {max(1, limit // (1024 * 1024))} MB).")
        chunks.append(chunk)
    return b"".join(chunks)


def _current_user(request: Request) -> dict | None:
    if not is_cloud_mode():
        return None
    cached = getattr(request.state, "_echo_user_loaded", False)
    if cached:
        return getattr(request.state, "echo_user", None)
    user = accounts.get_user_by_token(request.cookies.get(accounts.SESSION_COOKIE))
    request.state._echo_user_loaded = True
    request.state.echo_user = user
    return user


def _require_uid(request: Request) -> str | None:
    """Return None in local mode; in cloud mode require an authenticated session and return user_id."""
    if not is_cloud_mode():
        return None
    user = _current_user(request)
    if not user:
        raise HTTPException(401, "Please sign in to continue.")
    return user["id"]


def _set_session_cookie(response: Response, request: Request, token: str, ttl_secs: int) -> None:
    response.set_cookie(
        key=accounts.SESSION_COOKIE,
        value=token,
        max_age=ttl_secs,
        httponly=True,
        samesite="lax",
        secure=is_https_request(request),
        path="/",
    )


def _clear_session_cookie(response: Response, request: Request) -> None:
    response.delete_cookie(
        key=accounts.SESSION_COOKIE,
        httponly=True,
        samesite="lax",
        secure=is_https_request(request),
        path="/",
    )


@asynccontextmanager
async def lifespan(_app: FastAPI):
    if is_cloud_mode():
        accounts.init_cloud_db()
        lex_build_async()
    else:
        use_hf_mirror_if_needed(stt_model_id())
        init_recordings()
        start_worker()
    try:
        yield
    finally:
        await close_http_client()
        if not is_cloud_mode():
            shutdown_worker()
        close_rec_db()
        accounts.close_cloud_db()


app = FastAPI(lifespan=lifespan)


def _extract_byok_headers(request: Request) -> dict[str, str]:
    out: dict[str, str] = {}
    for kind, header in (("deepseek", "x-user-deepseek-key"), ("bailian", "x-user-bailian-key")):
        val = (request.headers.get(header) or "").strip()
        if val and len(val) <= 256 and all(32 < ord(c) < 127 for c in val):
            out[kind] = val
    return out


@app.middleware("http")
async def security_and_headers(request: Request, call_next):
    blocked = verify_local_request(request)
    if blocked is not None:
        return blocked
    cloud = is_cloud_mode()
    uid_tok = None
    keys_tok = None
    pending_tok = None
    pending: list = []
    metric_tok = CURRENT_USAGE_METRIC.set("ai")
    if cloud:
        user = _current_user(request)
        uid_tok = CURRENT_USER_ID.set(user["id"] if user else None)
        keys_tok = USER_API_KEYS.set(_extract_byok_headers(request))
        pending_tok = accounts.PENDING_USAGE.set(pending)
    failed = True
    try:
        resp = await call_next(request)
        failed = resp.status_code >= 400
    finally:
        if failed:
            accounts.release_unfilled_reservations(pending)
        CURRENT_USAGE_METRIC.reset(metric_tok)
        if pending_tok is not None:
            accounts.PENDING_USAGE.reset(pending_tok)
        if keys_tok is not None:
            USER_API_KEYS.reset(keys_tok)
        if uid_tok is not None:
            CURRENT_USER_ID.reset(uid_tok)
    path = request.url.path
    if path.startswith("/api/auth") or path.startswith("/api/billing") or path.startswith("/api/byok"):
        resp.headers["Cache-Control"] = "private, no-store"
    elif not path.startswith("/api/media"):
        resp.headers["Cache-Control"] = "no-cache"
    if cloud:
        resp.headers["X-Content-Type-Options"] = "nosniff"
        resp.headers["X-Frame-Options"] = "DENY"
        resp.headers["Content-Security-Policy"] = "frame-ancestors 'none'"
        resp.headers["Referrer-Policy"] = "same-origin"
        resp.headers["Permissions-Policy"] = "microphone=(self), camera=(), geolocation=()"
        if is_https_request(request):
            resp.headers["Strict-Transport-Security"] = "max-age=31536000"
    return resp


@app.exception_handler(HTTPException)
async def http_err(_, exc: HTTPException):
    return JSONResponse({"error": exc.detail}, status_code=exc.status_code)


@app.exception_handler(AppError)
async def app_err(_, exc: AppError):
    payload: dict = {"error": exc.detail}
    if exc.status_code == 402:
        payload["code"] = "quota_exceeded"
    return JSONResponse(payload, status_code=exc.status_code)


# ---------------------------------------------------------------- health, auth & billing (cloud mode)
@app.get("/api/health")
def api_health():
    return {"ok": True, "cloud": is_cloud_mode()}


@app.get("/api/auth/me")
def api_auth_me(req: Request):
    if not is_cloud_mode():
        return {"cloud": False, "user": None, "quota": None}
    user = _current_user(req)
    return {
        "cloud": True,
        "user": user,
        "quota": accounts.quota_snapshot(user["id"]) if user else None,
        "billing": accounts.billing_gateway_info(),
    }


@app.post("/api/auth/register")
async def api_auth_register(req: Request):
    if not is_cloud_mode():
        raise HTTPException(404, "Accounts are only enabled in cloud mode.")
    body = await read_json_object(req)
    user, token, _exp = accounts.register_user(
        email=str(body.get("email") or ""),
        password=str(body.get("password") or ""),
        display_name=str(body.get("display_name") or ""),
        ip=client_ip(req),
    )
    resp = JSONResponse({"user": user, "quota": accounts.quota_snapshot(user["id"])})
    _set_session_cookie(resp, req, token, accounts.SESSION_TTL_SECS)
    return resp


@app.post("/api/auth/login")
async def api_auth_login(req: Request):
    if not is_cloud_mode():
        raise HTTPException(404, "Accounts are only enabled in cloud mode.")
    body = await read_json_object(req)
    user, token, _exp = accounts.login_user(
        email=str(body.get("email") or ""),
        password=str(body.get("password") or ""),
        ip=client_ip(req),
    )
    resp = JSONResponse({"user": user, "quota": accounts.quota_snapshot(user["id"])})
    _set_session_cookie(resp, req, token, accounts.SESSION_TTL_SECS)
    return resp


@app.post("/api/auth/guest")
async def api_auth_guest(req: Request):
    if not is_cloud_mode():
        raise HTTPException(404, "Accounts are only enabled in cloud mode.")
    user, token, _exp = accounts.create_guest_user(ip=client_ip(req))
    resp = JSONResponse({"user": user, "quota": accounts.quota_snapshot(user["id"])})
    _set_session_cookie(resp, req, token, accounts.GUEST_TTL_SECS)
    return resp


@app.post("/api/auth/upgrade-guest")
async def api_auth_upgrade_guest(req: Request):
    if not is_cloud_mode():
        raise HTTPException(404, "Accounts are only enabled in cloud mode.")
    uid = _require_uid(req)
    body = await read_json_object(req)
    user, token, _exp = accounts.upgrade_guest(
        user_id=uid,
        email=str(body.get("email") or ""),
        password=str(body.get("password") or ""),
        display_name=str(body.get("display_name") or ""),
    )
    resp = JSONResponse({"user": user, "quota": accounts.quota_snapshot(user["id"])})
    _set_session_cookie(resp, req, token, accounts.SESSION_TTL_SECS)
    return resp


@app.post("/api/auth/logout")
async def api_auth_logout(req: Request):
    if is_cloud_mode():
        accounts.logout_token(req.cookies.get(accounts.SESSION_COOKIE))
    resp = JSONResponse({"ok": True})
    _clear_session_cookie(resp, req)
    return resp


@app.get("/api/billing/plans")
def api_billing_plans():
    return accounts.list_plans()


@app.post("/api/billing/checkout")
async def api_billing_checkout(req: Request):
    if not is_cloud_mode():
        raise HTTPException(404, "Billing is only enabled in cloud mode.")
    uid = _require_uid(req)
    body = await read_json_object(req)
    return accounts.create_order(uid, str(body.get("sku") or ""))


@app.post("/api/billing/redeem")
async def api_billing_redeem(req: Request):
    if not is_cloud_mode():
        raise HTTPException(404, "Redeem codes are only enabled in cloud mode.")
    uid = _require_uid(req)
    body = await read_json_object(req)
    return accounts.redeem_code(uid, str(body.get("code") or ""), ip=client_ip(req))


@app.get("/api/billing/orders")
def api_billing_orders(req: Request):
    if not is_cloud_mode():
        return {"orders": []}
    uid = _require_uid(req)
    return {"orders": accounts.list_orders(uid)}


@app.post("/api/billing/webhook/payment")
async def api_billing_webhook(req: Request):
    if not is_cloud_mode():
        raise HTTPException(404, "Not found.")
    raw = await req.body()
    sig = req.headers.get("x-echo-signature") or ""
    if not accounts.verify_webhook_signature(raw, sig):
        raise HTTPException(403, "Invalid payment webhook signature.")
    try:
        body = json.loads(raw.decode("utf-8"))
    except Exception:
        raise HTTPException(400, "Invalid JSON payload.")
    if not isinstance(body, dict) or not body.get("order_id"):
        raise HTTPException(400, "order_id is required.")
    return accounts.fulfill_order(
        order_id=str(body["order_id"]),
        external_trade_no=str(body.get("trade_no") or ""),
        provider=str(body.get("provider") or "alipay"),
    )


@app.post("/api/byok/test")
async def api_byok_test(req: Request):
    if not is_cloud_mode():
        raise HTTPException(404, "BYOK test is only enabled in cloud mode.")
    uid = _require_uid(req)
    accounts.check_byok_rate(uid, client_ip(req))
    body = await read_json_object(req)
    return await test_byok_key(str(body.get("provider") or "").strip().lower())


# ---------------------------------------------------------------- dictionary & TTS
@app.get("/api/dict")
def api_dict(req: Request, w: str = ""):
    """Offline ECDICT entry for a word, with its dictionary form when inflected."""
    _require_uid(req)
    return dict_lookup(w)


@app.post("/api/tts")
async def api_tts(req: Request):
    uid = _require_uid(req)
    if not is_cloud_mode():
        mark_active()
    body = await read_json_object(req)
    text = str(body.get("text") or "").strip()
    if not text:
        raise HTTPException(400, "There is no text to read aloud.")
    if len(text) > 600:
        raise HTTPException(400, f"Read-aloud takes at most 600 characters at a time (this is {len(text)}). Split it up.")
    p = tts_conf()
    voice = str(body.get("voice") or p["voice"]).strip() or p["voice"]
    if uid and p.get("byok"):
        before = lambda: accounts.check_byok_rate(uid, client_ip(req))
    elif uid:
        before = lambda: accounts.check_quota(uid, "tts")
    else:
        before = None
    path, mime = await tts_audio(text, voice, p["model"], p["base_url"], p["api_key"], before_call=before, byok=bool(p.get("byok")))
    return FileResponse(path, media_type=mime)


@app.get("/api/tts/voices")
def api_tts_voices():
    return {"voices": TTS_VOICES}


# ---------------------------------------------------------------- lessons, media & transcripts
@app.get("/api/lessons")
def api_lessons():
    if is_cloud_mode():
        return {"lessons": [], "error": ""}
    lessons, err = get_lessons()
    return {"lessons": lessons, "error": err}


@app.get("/api/media")
def api_media(path: str):
    if is_cloud_mode():
        raise HTTPException(404, "Audio file shadowing is available in the desktop app.")
    p = seekable_media(safe_media(path))
    return FileResponse(p, media_type="audio/mp4")


@app.get("/api/transcript")
def api_transcript(path: str, ensure: int = 0):
    if is_cloud_mode():
        raise HTTPException(404, "Audio transcription is available in the desktop app.")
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
    if is_cloud_mode():
        return {"queued": 0}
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
def _cloud_materials_target(uid: str, folder: str, new_files: int, new_bytes: int) -> Path:
    """The folder to write into for a cloud user, refused when it would pass the per-user storage limits."""
    d = my_subdir(folder, user_id=uid)
    base = my_dir(user_id=uid)
    if not d.exists():
        if len(str(folder or "")) > 80:
            raise HTTPException(400, "That folder name is too long.")
        if len(my_folders(user_id=uid)) >= CLOUD_MAX_MATERIAL_FOLDERS:
            raise HTTPException(400, f"You have reached the limit of {CLOUD_MAX_MATERIAL_FOLDERS} folders. Save into an existing folder instead.")
    files = [f for f in base.rglob("*") if f.is_file()] if base.is_dir() else []
    if len(files) + new_files > CLOUD_MAX_MATERIAL_FILES:
        raise HTTPException(400, f"You have reached the limit of {CLOUD_MAX_MATERIAL_FILES} saved texts in the web version.")
    if sum(f.stat().st_size for f in files) + new_bytes > CLOUD_MAX_MATERIAL_BYTES:
        raise HTTPException(400, f"Your saved texts have reached the {CLOUD_MAX_MATERIAL_BYTES // (1024 * 1024)} MB limit of the web version.")
    return d


@app.get("/api/materials")
def api_materials(req: Request):
    uid = _require_uid(req)
    if uid:
        items = materials(lambda _: "done", user_id=uid)
        return {"dir": "", "items": items, "folders": my_folders(user_id=uid), "exts": [".txt"]}
    items = materials(job_status)
    for m in items:
        if m["status"] == "missing":
            enqueue(m["f"], front=True)
            m["status"] = job_status(m["f"])
    return {"dir": str(my_dir()), "items": items, "folders": my_folders(), "exts": sorted(AUDIO_EXT)}


@app.post("/api/materials")
async def api_materials_add(req: Request, files: list[UploadFile] = File(...), folder: str = Form("")):
    uid = _require_uid(req)
    if uid:
        if len(files) > 5:
            raise HTTPException(400, "Upload at most 5 text files at a time.")
        bad = [f.filename or "(unnamed)" for f in files if Path(f.filename or "").suffix.lower() != ".txt"]
        if bad:
            raise HTTPException(
                400,
                "Cloud Echo supports .txt files here (paste text or upload .txt). Local audio transcription is available in the desktop app.",
            )
        raws = [await _read_upload_limited(f, max_bytes=CLOUD_MAX_TXT_BYTES) for f in files]
        d = _cloud_materials_target(uid, folder, len(raws), sum(len(r) for r in raws))
        d.mkdir(parents=True, exist_ok=True)
        added = []
        for f, raw in zip(files, raws):
            dest = free_name(d, f.filename or "text.txt")
            await run_blocking(lambda dest=dest, raw=raw: atomic_write_bytes(dest, raw))
            added.append(f"{MY_DIR}/{dest.relative_to(my_dir(user_id=uid)).as_posix()}")
        return {"added": added, **api_materials(req)}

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
    return {"added": added, **api_materials(req)}


@app.post("/api/materials/text")
async def api_materials_text(req: Request):
    uid = _require_uid(req)
    body = await read_json_object(req)
    text = str(body.get("text") or "").strip()
    if not re.search(r"[A-Za-z]", text):
        raise HTTPException(400, "Paste some English text first.")
    if len(text) > 50000:
        raise HTTPException(400, "That text is too long. Paste at most 50,000 characters at a time.")
    title = str(body.get("title") or "").strip() or " ".join(re.findall(r"[A-Za-z']+", text)[:6]) or "text"
    folder = str(body.get("folder") or "")
    d = _cloud_materials_target(uid, folder, 1, len(text.encode("utf-8"))) if uid else my_subdir(folder)
    d.mkdir(parents=True, exist_ok=True)
    dest = free_name(d, title[:60] + ".txt")
    await run_blocking(lambda: atomic_write_text(dest, text))
    return {"added": [f"{MY_DIR}/{dest.relative_to(my_dir(user_id=uid)).as_posix()}"], **api_materials(req)}


@app.get("/api/materials/text")
def api_materials_text_get(req: Request, path: str):
    uid = _require_uid(req)
    p = safe_media(path, user_id=uid)
    if p.suffix.lower() != ".txt":
        raise HTTPException(400, "Not a text file.")
    return {"text": p.read_text("utf-8", errors="replace")}


@app.post("/api/materials/folder")
async def api_materials_folder(req: Request):
    uid = _require_uid(req)
    body = await read_json_object(req)
    name = str(body.get("name") or "").strip()
    if not name:
        raise HTTPException(400, "Give the folder a name.")
    d = _cloud_materials_target(uid, name, 0, 0) if uid else my_subdir(name)
    d.mkdir(parents=True, exist_ok=True)
    return api_materials(req)


@app.post("/api/materials/reveal")
def api_materials_reveal():
    if is_cloud_mode():
        raise HTTPException(400, "Opening a local folder is only available in the desktop app.")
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
    req: Request,
    audio: UploadFile = File(...),
    ref: str = Form(""),
    kind: str = Form(""),
    line: str = Form("daily"),
    meta: str = Form("{}"),
    cloud: str = Form(""),
):
    """Speech to text. With `kind`, archives audio + transcript + metrics without blocking the event loop."""
    uid = _require_uid(req)
    cloud_mode = is_cloud_mode()
    if not cloud_mode:
        mark_active()
    raw = await _read_upload_limited(audio)
    decode_cap = CLOUD_MAX_DECODE_SECS if cloud_mode else None
    try:
        samples, speech_s, onset = await run_blocking(
            lambda: (lambda s: (s, speech_seconds(s), speech_onset(s)))(decode_audio(raw, max_secs=decode_cap))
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

    secs = len(samples) / SR
    norm_line = "academic" if line == "academic" else "daily"

    if cloud_mode:
        if byok_key("deepseek"):
            accounts.check_byok_rate(uid, client_ip(req))
            max_secs = 240
        else:
            q = accounts.check_quota(uid, "stt")
            max_secs = int(q.get("max_clip_secs") or 120)
        if secs > max_secs + 5:
            raise HTTPException(400, f"Recording is too long for your current plan (limit {max_secs} s). Upgrade to Echo Pro or use your own API key for up to 4 minutes.")
        try:
            text = await cloud_asr_long(samples)
        except Exception as e:
            raise HTTPException(502, f"Cloud speech recognition failed ({e}). Try again in a moment.")
        if looped(text):
            return {"text": "", "words": []}
        if not kind:
            return {"text": text, "words": [], "onset": onset, "engine": "deepseek"}
        rec = await run_blocking(
            lambda: save_recording(
                raw,
                audio.filename,
                samples,
                {"segments": []},
                text,
                kind,
                norm_line,
                m,
                engine="deepseek",
                user_id=uid,
                use_audio_fluency=True,
            )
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

    with CFG_LOCK:
        stt_engine = CFG.get("stt_engine")
        ds_key = str((CFG["providers"].get("deepseek") or {}).get("api_key") or "").strip()

    use_cloud = (
        stt_engine == "deepseek"
        and bool(ds_key)
        and secs < 115
        and (cloud == "1" or kind in CLOUD_STT_KINDS)
        and kind not in TIMED_STT_KINDS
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
async def api_pitch(req: Request, audio: UploadFile = File(...)):
    _require_uid(req)
    raw = await _read_upload_limited(audio)
    try:
        samples = await run_blocking(lambda: decode_audio(raw, max_secs=60 if is_cloud_mode() else None))
        f0 = await run_blocking(lambda: pitch_track(samples))
    except Exception:
        raise HTTPException(400, "Could not decode this recording. Record it again.")
    return {"hop": PITCH_HOP / SR, "f0": f0}


@app.get("/api/pitch/media")
def api_pitch_media(path: str, s: float, e: float):
    if is_cloud_mode():
        raise HTTPException(404, "Audio pitch comparison is available in the desktop app.")
    if e < s or e - s > 120:
        raise HTTPException(400, "Invalid audio segment range.")
    x = media_samples(safe_media(path))
    a, b = max(0, int((s - 0.05) * SR)), min(len(x), int((e + 0.15) * SR))
    return {"hop": PITCH_HOP / SR, "f0": pitch_track(x[a:b])}


@app.get("/api/recordings")
def api_recordings(req: Request, kinds: str = "", line: str = "", limit: int | None = None, offset: int = 0):
    uid = _require_uid(req)
    if limit is not None and (limit < 1 or limit > 5000):
        raise HTTPException(400, "limit must be between 1 and 5000.")
    if offset < 0:
        raise HTTPException(400, "offset must be non-negative.")
    return {"recordings": list_recordings(kinds=kinds, line=line, limit=limit, offset=offset, user_id=uid)}


@app.get("/api/recordings/{rid}")
def api_recording(req: Request, rid: str):
    uid = _require_uid(req)
    return json.loads(rec_path(rid, "json", user_id=uid).read_text("utf-8"))


@app.get("/api/recordings/{rid}/audio")
def api_recording_audio(req: Request, rid: str):
    uid = _require_uid(req)
    p = rec_path(rid, "audio", user_id=uid)
    mt = {".m4a": "audio/mp4", ".ogg": "audio/ogg", ".wav": "audio/wav"}.get(p.suffix, "audio/webm")
    return FileResponse(p, media_type=mt)


# ---------------------------------------------------------------- AI proxy
@app.post("/api/ai/text")
async def api_ai_text(req: Request):
    uid = _require_uid(req)
    if not is_cloud_mode():
        mark_active()
    body = await read_json_object(req)
    if uid and byok_key("deepseek"):
        before = lambda: accounts.check_byok_rate(uid, client_ip(req))
    elif uid:
        before = lambda: accounts.check_quota(uid, "ai")
    else:
        before = None
    return await ai_text_cached(body, before_call=before)


@app.post("/api/ai/audio")
async def api_ai_audio(req: Request, audio: UploadFile = File(...), prompt: str = Form(...), want_json: int = Form(1)):
    uid = _require_uid(req)
    if is_cloud_mode() and len(prompt) > CLOUD_MAX_AUDIO_PROMPT_CHARS:
        raise HTTPException(413, "This request is too long for the AI. Shorten it and try again.")
    if uid:
        if byok_key("bailian"):
            accounts.check_byok_rate(uid, client_ip(req))
        else:
            accounts.check_quota(uid, "audio_ai")
    if not is_cloud_mode():
        mark_active()
    p = provider("omni")
    raw = await _read_upload_limited(audio)

    def prep_b64() -> str:
        samples = decode_audio(raw, max_secs=90 if is_cloud_mode() else 240)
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
    mtok = CURRENT_USAGE_METRIC.set("audio_ai")
    try:
        text = await chat_completion(p, msgs, bool(want_json), stream=True, temperature=0.3)
        if CJK.search(text):
            msgs += [
                {"role": "assistant", "content": text},
                {"role": "user", "content": "Rewrite your answer in simple English only. No Chinese at all. Same format."},
            ]
            text = await chat_completion(p, msgs, bool(want_json), stream=True, temperature=0.3)
    finally:
        CURRENT_USAGE_METRIC.reset(mtok)
    return {"json": extract_json(text)} if want_json else {"text": text}


# ---------------------------------------------------------------- progress state & Anki export
@app.get("/api/state")
def api_state(req: Request):
    uid = _require_uid(req)
    return read_state(user_id=uid)


@app.post("/api/state")
async def api_state_save(req: Request):
    uid = _require_uid(req)
    if not is_cloud_mode():
        with QUEUE_LOCK:
            LAST_ACTIVE[0] = time.time()
    body = await read_json_object(req)
    await run_blocking(lambda: write_state(body, user_id=uid))
    return {"ok": True}


@app.post("/api/export/anki")
def api_export_anki(req: Request):
    uid = _require_uid(req)
    return export_anki(user_id=uid, return_content=is_cloud_mode())


# ---------------------------------------------------------------- config, usage & status
@app.get("/api/config")
def api_config(req: Request):
    _require_uid(req)
    return masked()


@app.post("/api/config")
async def api_config_save(req: Request):
    if is_cloud_mode():
        raise HTTPException(403, "API settings are managed on the server in cloud mode.")
    body = await read_json_object(req)
    return update_cfg(body)


@app.post("/api/config/test")
async def api_config_test(req: Request):
    if is_cloud_mode():
        raise HTTPException(403, "API settings are managed on the server in cloud mode.")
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
    if is_cloud_mode():
        raise HTTPException(403, "API settings are managed on the server in cloud mode.")
    body = await read_json_object(req)
    return await list_provider_models(str(body.get("provider") or ""))


@app.get("/api/usage")
def api_usage(req: Request):
    uid = _require_uid(req)
    if uid:
        return accounts.summarize_user_usage(uid)
    return summarize_usage()


@app.get("/api/status")
def api_status(req: Request):
    cloud = is_cloud_mode()
    if not cloud:
        evict_idle_media_pcm()
        lessons, lesson_err = get_lessons()
        done = sum(1 for l in lessons if has_transcript(l["f"]))
        q = queue_snapshot()
    else:
        lessons, lesson_err, done = [], "", 0
        q = {"queue": 0, "paused": False, "running": []}
    with CFG_LOCK:
        tts = dict(CFG["providers"].get("tts") or {})
        omni_key = str((CFG["providers"].get("omni") or {}).get("api_key") or "").strip()
        ds_key = str((CFG["providers"].get("deepseek") or {}).get("api_key") or "").strip()
        providers = {k: bool(v.get("api_key")) and bool(v.get("model")) for k, v in CFG["providers"].items()}
        stt_engine = "deepseek" if cloud else CFG.get("stt_engine")
        text_provider = CFG.get("text_provider")
    tts_key = str(tts.get("api_key") or "").strip() or omni_key
    providers["tts"] = bool(tts_key) and bool(tts.get("model"))
    auth_info = None
    if cloud:
        user = _current_user(req)
        auth_info = {
            "user": user,
            "quota": accounts.quota_snapshot(user["id"]) if user else None,
        }
    return {
        "cloud": cloud,
        "auth": auth_info,
        "billing": accounts.billing_gateway_info() if cloud else None,
        "lessons": len(lessons),
        "ielts_transcribed": done,
        "queue": q["queue"],
        "paused": q["paused"],
        "running": q["running"],
        "whisper": {"status": "disabled"} if cloud else dict(WHISPER),
        "providers": providers,
        "tts": {"on": bool(tts.get("on")) and bool(tts_key), "voice": str(tts.get("voice") or TTS_DEFAULT_VOICE)},
        "stt": {"engine": "deepseek" if (cloud or (stt_engine == "deepseek" and ds_key)) else "local"},
        "text_provider": text_provider,
        "lesson_error": lesson_err,
        "lexicon": lex_status(),
        "morning": False if cloud else (MORNING_PLIST.exists() if sys.platform == "darwin" else False),
        "platform": "cloud" if cloud else sys.platform,
    }


# ---------------------------------------------------------------- English-only word data
@app.post("/api/lookup")
async def api_lookup(req: Request):
    uid = _require_uid(req)
    if not is_cloud_mode():
        mark_active()
    body = await read_json_object(req)
    if uid and byok_key("deepseek"):
        before = lambda: accounts.check_byok_rate(uid, client_ip(req))
    elif uid:
        before = lambda: accounts.check_quota(uid, "ai")
    else:
        before = None
    return await lookup_word(body, before_call=before)


@app.post("/api/words/info")
async def api_words_info(req: Request):
    _require_uid(req)
    body = await read_json_object(req)
    return await run_blocking(lambda: words_info(body))


@app.post("/api/words/pick")
async def api_words_pick(req: Request):
    _require_uid(req)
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
    if is_cloud_mode() or sys.platform != "darwin":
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
    if is_cloud_mode():
        raise HTTPException(400, "The 8:00 auto-open reminder is only available on macOS.")
    body = await read_json_object(req)
    on = await run_blocking(lambda: _set_morning(bool(body.get("on"))))
    return {"on": on}


# Keep static mount last so all /api/* routes take precedence.
app.mount("/", StaticFiles(directory=ROOT / "static", html=True), name="static")

if __name__ == "__main__":
    if is_cloud_mode():
        accounts.init_cloud_db()
        lex_build_async()
        uvicorn.run(app, host="127.0.0.1", port=int(os.environ.get("ECHO_PORT") or 8765), log_level="info")
    else:
        use_hf_mirror_if_needed(stt_model_id())
        init_recordings()
        start_worker()
        threading.Thread(target=warmup, daemon=True, name="echo-whisper-warmup").start()
        lex_build_async()
        api_transcribe_all()
        uvicorn.run(app, host="127.0.0.1", port=int(os.environ.get("ECHO_PORT") or 8765), log_level="warning")
