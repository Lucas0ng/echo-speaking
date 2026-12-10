"""Configuration, paths, file utilities, lesson manifest, and learner materials."""
from __future__ import annotations

import csv
import json
import os
import platform
import re
import shutil
import sys
import threading
import time
from pathlib import Path
from urllib.parse import urlsplit

import httpx


class AppError(Exception):
    """Domain error with an HTTP status code, avoiding eager FastAPI imports in CLI workers."""

    def __init__(self, status_code: int, detail: str):
        super().__init__(detail)
        self.status_code = status_code
        self.detail = detail

ROOT = Path(__file__).resolve().parent.parent
DATA = Path(os.environ["ECHO_DATA_DIR"]).expanduser() if os.environ.get("ECHO_DATA_DIR") else ROOT / "data"
TRANS = DATA / "transcripts"
RECS = DATA / "recordings"
AI_CACHE = DATA / "ai_cache"
MEDIA_CACHE = DATA / "media"
TTS_CACHE = DATA / "tts"
BACKUPS = DATA / "backups"
LOOKUP_CACHE = DATA / "lookup"
DICT_DB = DATA / "dict" / "ecdict.sqlite"
LEX_DB = DATA / "dict" / "lexicon.sqlite"
REC_DB = DATA / "recordings.sqlite"
CFG_PATH = Path(os.environ["ECHO_CONFIG_PATH"]).expanduser() if os.environ.get("ECHO_CONFIG_PATH") else ROOT / "config.json"
STATE_PATH = DATA / "progress.json"
USAGE_PATH = DATA / "usage.jsonl"

for _d in (DATA, TRANS, RECS, AI_CACHE, MEDIA_CACHE, TTS_CACHE, LOOKUP_CACHE):
    _d.mkdir(parents=True, exist_ok=True)

DEFAULT_CFG = {
    "media_dir": "~/Downloads/回声课程音频",
    "stt_backend": "",
    "whisper_model": "mlx-community/whisper-large-v3-turbo",
    "whisper_model_faster": "dropbox-dash/faster-whisper-large-v3-turbo",
    "whisper_model_faster_cpu": "Systran/faster-whisper-small",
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

TEXT_PROVIDERS = ("deepseek", "glm")
KNOWN_PROVIDERS = tuple(DEFAULT_CFG["providers"].keys())
LOCAL_HOSTS = {"127.0.0.1", "localhost", "::1"}
_USER_ID_RE = re.compile(r"^[a-zA-Z0-9_-]{3,64}$")

CFG_LOCK = threading.RLock()


def is_cloud_mode() -> bool:
    return str(os.environ.get("ECHO_CLOUD") or "").strip().lower() in ("1", "true", "yes", "on")


def allowed_hosts() -> set[str]:
    hosts = set(LOCAL_HOSTS)
    raw = str(os.environ.get("ECHO_ALLOWED_HOSTS") or "")
    for item in raw.split(","):
        h = item.strip().lower()
        if h:
            hosts.add(h)
    return hosts


def user_dir(user_id: str) -> Path:
    uid = str(user_id or "").strip()
    if not _USER_ID_RE.fullmatch(uid):
        raise AppError(400, "Invalid user identifier.")
    return DATA / "users" / uid


def apply_env_overrides(cfg: dict) -> dict:
    """Overlay cloud/deployment environment variables onto provider config in memory."""
    if is_cloud_mode():
        cfg["stt_engine"] = "deepseek"
    if os.environ.get("ECHO_TEXT_PROVIDER"):
        tp = os.environ["ECHO_TEXT_PROVIDER"].strip()
        if tp in TEXT_PROVIDERS:
            cfg["text_provider"] = tp
    if os.environ.get("ECHO_STT_ENGINE") and not is_cloud_mode():
        se = os.environ["ECHO_STT_ENGINE"].strip()
        if se in ("local", "deepseek"):
            cfg["stt_engine"] = se

    env_map = {
        "deepseek": ("ECHO_DEEPSEEK_API_KEY", "ECHO_DEEPSEEK_BASE_URL", "ECHO_DEEPSEEK_MODEL"),
        "glm": ("ECHO_GLM_API_KEY", "ECHO_GLM_BASE_URL", "ECHO_GLM_MODEL"),
        "omni": ("ECHO_OMNI_API_KEY", "ECHO_OMNI_BASE_URL", "ECHO_OMNI_MODEL"),
        "tts": ("ECHO_TTS_API_KEY", "ECHO_TTS_BASE_URL", "ECHO_TTS_MODEL"),
    }
    for pname, (k_env, u_env, m_env) in env_map.items():
        p = cfg["providers"].setdefault(pname, {})
        if os.environ.get(k_env):
            p["api_key"] = os.environ[k_env].strip()
        if os.environ.get(u_env):
            p["base_url"] = os.environ[u_env].strip().rstrip("/")
        if os.environ.get(m_env):
            p["model"] = os.environ[m_env].strip()
    tts_p = cfg["providers"].setdefault("tts", {})
    if os.environ.get("ECHO_TTS_VOICE"):
        tts_p["voice"] = os.environ["ECHO_TTS_VOICE"].strip()
    if os.environ.get("ECHO_TTS_ON") is not None:
        tts_p["on"] = str(os.environ["ECHO_TTS_ON"]).strip().lower() in ("1", "true", "yes", "on")
    return cfg


def atomic_write_bytes(path: Path, data: bytes, mode: int | None = None) -> None:
    """Atomically write bytes to `path` via a unique sibling temp file."""
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.parent / f".{path.name}.{os.getpid()}.{threading.get_ident()}.{time.time_ns()}.tmp"
    try:
        if mode is not None:
            flags = os.O_WRONLY | os.O_CREAT | os.O_TRUNC | getattr(os, "O_BINARY", 0)
            fd = os.open(tmp, flags, mode)
            fd_owned = True
            try:
                try:
                    os.chmod(tmp, mode)
                except OSError:
                    pass
                with os.fdopen(fd, "wb") as f:
                    fd_owned = False
                    f.write(data)
                    f.flush()
                    os.fsync(f.fileno())
            except BaseException:
                if fd_owned:
                    try:
                        os.close(fd)
                    except OSError:
                        pass
                raise
        else:
            with open(tmp, "wb") as f:
                f.write(data)
                f.flush()
                os.fsync(f.fileno())
        for attempt in range(4 if sys.platform == "win32" else 1):
            try:
                os.replace(tmp, path)
                break
            except PermissionError:
                if attempt >= 3:
                    raise
                time.sleep(0.02 * (attempt + 1))
    except BaseException:
        tmp.unlink(missing_ok=True)
        raise


def atomic_write_text(path: Path, text: str, mode: int | None = None) -> None:
    atomic_write_bytes(path, text.encode("utf-8"), mode=mode)


def validate_base_url(url: str) -> str:
    """Validate an upstream provider base URL (https everywhere, http only on loopback)."""
    u = str(url or "").strip()
    if not u:
        raise AppError(400, "API address cannot be empty.")
    if any(ch in u for ch in "\r\n\t\x00 "):
        raise AppError(400, "API address contains invalid characters.")
    parsed = urlsplit(u)
    host = (parsed.hostname or "").lower()
    if not host:
        raise AppError(400, "API address must include a host name.")
    if parsed.username or parsed.password:
        raise AppError(400, "API address must not contain embedded credentials.")
    if parsed.scheme == "https":
        return u.rstrip("/")
    if parsed.scheme == "http" and host in LOCAL_HOSTS:
        return u.rstrip("/")
    raise AppError(400, "API address must start with https:// (or http://127.0.0.1 for a local server).")


def load_cfg() -> dict:
    cfg = json.loads(json.dumps(DEFAULT_CFG))
    if CFG_PATH.exists():
        try:
            user = json.loads(CFG_PATH.read_text("utf-8"))
            if not isinstance(user, dict):
                raise ValueError("config root is not an object")
            for k, v in user.items():
                if k == "providers" and isinstance(v, dict):
                    for pk, pv in v.items():
                        if not isinstance(pv, dict):
                            continue
                        merged = dict(pv)
                        if pk in DEFAULT_CFG["providers"]:
                            merged["label"] = DEFAULT_CFG["providers"][pk]["label"]
                        cfg["providers"].setdefault(pk, {}).update(merged)
                else:
                    cfg[k] = v
        except Exception:
            # Keep a copy of an unreadable config so user keys are not silently lost.
            try:
                BACKUPS.mkdir(parents=True, exist_ok=True)
                bak = BACKUPS / f"config-unreadable-{int(time.time())}.json"
                shutil.copy2(CFG_PATH, bak)
                bak.chmod(0o600)
            except OSError:
                pass
    return apply_env_overrides(cfg)


def save_cfg(cfg: dict) -> None:
    with CFG_LOCK:
        atomic_write_text(CFG_PATH, json.dumps(cfg, ensure_ascii=False, indent=2), mode=0o600)


CFG = load_cfg()
if not CFG_PATH.exists() and not is_cloud_mode():
    save_cfg(CFG)


def get_cfg_snapshot() -> dict:
    with CFG_LOCK:
        return json.loads(json.dumps(CFG))


def masked(cfg: dict | None = None) -> dict:
    out = json.loads(json.dumps(cfg)) if cfg is not None else get_cfg_snapshot()
    omni_key = str((out["providers"].get("omni") or {}).get("api_key") or "")
    if is_cloud_mode():
        provs = {}
        for name, p in out["providers"].items():
            k = str(p.get("api_key") or "")
            if name == "tts" and not k and omni_key:
                k = omni_key
            provs[name] = {
                "label": p.get("label", name),
                "has_key": bool(k),
                "model": p.get("model", ""),
                **({"on": bool(p.get("on")), "voice": p.get("voice", TTS_DEFAULT_VOICE)} if name == "tts" else {}),
            }
        return {
            "cloud": True,
            "text_provider": out.get("text_provider", "deepseek"),
            "stt_engine": "deepseek",
            "providers": provs,
        }
    for name, p in out["providers"].items():
        k = str(p.get("api_key") or "")
        if name == "tts" and not k and omni_key:
            k = omni_key
            p["key_source"] = "omni"  # the effective key comes from Qwen-Omni, not from a separate TTS key
        p["has_key"] = bool(k)
        p["api_key"] = ("••••" + k[-4:]) if k else ""
    return out


def update_cfg(body: dict) -> dict:
    with CFG_LOCK:
        if "text_provider" in body:
            tp = str(body["text_provider"] or "").strip()
            if tp not in TEXT_PROVIDERS:
                raise AppError(400, f"Unsupported text provider: {tp or '(empty)'}.")
            CFG["text_provider"] = tp
        if "stt_engine" in body:
            CFG["stt_engine"] = body["stt_engine"] if body["stt_engine"] in ("local", "deepseek") else "local"
        providers_in = body.get("providers")
        if providers_in is not None:
            if not isinstance(providers_in, dict):
                raise AppError(400, "providers must be a JSON object.")
            for name, pv in providers_in.items():
                if name not in CFG["providers"] and name not in KNOWN_PROVIDERS:
                    raise AppError(400, f"Unknown provider: {name}.")
                if not isinstance(pv, dict):
                    raise AppError(400, f"Provider settings for {name} must be a JSON object.")
                dst = CFG["providers"].setdefault(name, {})
                if "base_url" in pv:
                    dst["base_url"] = validate_base_url(pv["base_url"])
                for k in ("model", "voice"):
                    if k in pv:
                        dst[k] = str(pv[k] or "").strip()
                if "on" in pv:
                    dst["on"] = bool(pv["on"])
                if pv.get("api_key") and not str(pv["api_key"]).startswith("••••"):
                    dst["api_key"] = str(pv["api_key"]).strip()
                if pv.get("clear_key"):
                    dst["api_key"] = ""
        save_cfg(CFG)
        return masked(CFG)


def scrub_secrets(text: str) -> str:
    """Remove API keys and Bearer tokens from upstream error messages before returning or logging."""
    s = str(text or "")
    s = re.sub(r"sk-[A-Za-z0-9_-]{6,}", "sk-***", s)
    s = re.sub(r"(?i)(Bearer\s+)[A-Za-z0-9._~+/=-]{6,}", r"\1***", s)
    with CFG_LOCK:
        for p in CFG.get("providers", {}).values():
            k = str((p or {}).get("api_key") or "").strip()
            if len(k) >= 6 and k in s:
                s = s.replace(k, "***")
    return s


def media_dir() -> Path:
    with CFG_LOCK:
        return Path(CFG["media_dir"]).expanduser()


def stt_backend() -> str:
    """Select the local Whisper engine: 'mlx' on Apple Silicon Mac, 'faster' on Windows and other platforms."""
    with CFG_LOCK:
        chosen = str(CFG.get("stt_backend") or "").strip().lower()
    if chosen in ("mlx", "faster"):
        return chosen
    if sys.platform == "darwin" and platform.machine() == "arm64":
        return "mlx"
    return "faster"


def whisper_model(backend: str | None = None, device: str = "") -> str:
    b = backend or stt_backend()
    with CFG_LOCK:
        if b == "mlx":
            return str(CFG.get("whisper_model") or DEFAULT_CFG["whisper_model"])
        if device == "cpu":
            return str(CFG.get("whisper_model_faster_cpu") or DEFAULT_CFG["whisper_model_faster_cpu"])
        return str(CFG.get("whisper_model_faster") or DEFAULT_CFG["whisper_model_faster"])


def use_hf_mirror_if_needed(model_id: str | None = None) -> None:
    """The Whisper model downloads from Hugging Face on first use; where unreachable, fall back to hf-mirror.com."""
    if os.environ.get("HF_ENDPOINT"):
        return
    repo = model_id or whisper_model()
    hub = Path(os.environ.get("HF_HUB_CACHE") or Path(os.environ.get("HF_HOME") or "~/.cache/huggingface") / "hub").expanduser()
    if (hub / ("models--" + repo.replace("/", "--"))).exists():
        return
    try:
        try:
            httpx.head("https://huggingface.co", timeout=5)
        except ValueError:
            # Malformed proxy env (e.g. NO_PROXY with IPv6): retry without reading env proxy vars.
            with httpx.Client(timeout=5, trust_env=False) as c:
                c.head("https://huggingface.co")
    except (httpx.HTTPError, OSError, ValueError):
        os.environ["HF_ENDPOINT"] = "https://hf-mirror.com"


# ---------------------------------------------------------------- lessons (hot-reloaded on manifest change)
IE_DIR = "IELTS Speaking Shadowing - IELTSCast"
_LESSONS_LOCK = threading.Lock()
_LESSONS_CACHE: dict = {"sig": None, "lessons": [], "err": ""}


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
    for i, l in enumerate(lessons):
        l["n"] = i + 1
    return lessons


def get_lessons() -> tuple[list[dict], str]:
    """Return (lessons, error), automatically reloading if manifest.csv changes on disk."""
    manifest = media_dir() / IE_DIR / "manifest.csv"
    try:
        st = manifest.stat()
        sig = (str(manifest), True, st.st_mtime_ns, st.st_size)
    except OSError:
        sig = (str(manifest), False, 0, 0)
    with _LESSONS_LOCK:
        if _LESSONS_CACHE["sig"] == sig:
            return _LESSONS_CACHE["lessons"], _LESSONS_CACHE["err"]
        try:
            lessons, err = build_lessons(), ""
        except Exception as e:
            lessons = []
            err = (
                f"Could not read the lesson audio ({e}). Double-click the download script in the project folder, "
                "then refresh Echo. Meanwhile you can shadow your own audio in Shadowing."
            )
        _LESSONS_CACHE.update(sig=sig, lessons=lessons, err=err)
        return lessons, err


def safe_media(rel: str, user_id: str | None = None) -> Path:
    if user_id:
        base = my_dir(user_id).resolve()
        sub = rel[len(MY_DIR) + 1 :] if rel.startswith(MY_DIR + "/") else rel
        p = (base / sub).resolve()
        if base not in p.parents and p != base:
            raise AppError(400, "That path is outside your materials folder.")
        if not p.is_file():
            raise AppError(404, "Could not find this file.")
        return p
    base = media_dir().resolve()
    p = (base / rel).resolve()
    if base not in p.parents and p != base:
        raise AppError(400, "That path is outside the materials folder.")
    if not p.is_file():
        raise AppError(404, "Could not find this audio file.")
    return p


# ---------------------------------------------------------------- learner's own materials
MY_DIR = "我的素材"
AUDIO_EXT = {".mp3", ".m4a", ".aac", ".wav", ".flac", ".ogg", ".opus", ".webm", ".mp4", ".mov"}
_BAD_NAME = re.compile(r'[\x00-\x1f\x7f/\\:*?"<>|]')


def my_dir(user_id: str | None = None) -> Path:
    if user_id:
        return user_dir(user_id) / "materials"
    return media_dir() / MY_DIR


def materials(status_of, user_id: str | None = None) -> list[dict]:
    """Audio and text files under <media_dir>/我的素材/ (or per-user materials in cloud mode)."""
    d = my_dir(user_id)
    if not d.is_dir():
        return []
    out = []
    for p in d.rglob("*"):
        if not p.is_file() or any(part.startswith(".") for part in p.relative_to(d).parts):
            continue
        ext = p.suffix.lower()
        if user_id and ext != ".txt":
            continue
        if ext not in AUDIO_EXT and ext != ".txt":
            continue
        rel = f"{MY_DIR}/{p.relative_to(d).as_posix()}"
        st = p.stat()
        kind = "text" if ext == ".txt" else "audio"
        out.append(
            {
                "f": rel,
                "t": re.sub(r"[\s_]+", " ", p.stem).strip() or p.stem,
                "size": st.st_size,
                "added": st.st_mtime,
                "folder": p.parent.relative_to(d).as_posix() if p.parent != d else "",
                "kind": kind,
                "status": "done" if kind == "text" else status_of(rel),
            }
        )
    return sorted(out, key=lambda m: -m["added"])


def my_folders(user_id: str | None = None) -> list[str]:
    d = my_dir(user_id)
    if not d.is_dir():
        return []
    return sorted(
        p.relative_to(d).as_posix()
        for p in d.rglob("*")
        if p.is_dir() and not any(x.startswith(".") for x in p.relative_to(d).parts)
    )


def my_subdir(folder: str, user_id: str | None = None) -> Path:
    """A subfolder of 我的素材 named by the learner; never outside it."""
    d = my_dir(user_id)
    parts = [_BAD_NAME.sub("_", x).strip(" .") for x in str(folder or "").replace("\\", "/").split("/")]
    parts = [x for x in parts if x and x != ".."]
    sub = d.joinpath(*parts) if parts else d
    if d.resolve() not in [sub.resolve(), *sub.resolve().parents]:
        raise AppError(400, "That folder is outside My Materials.")
    return sub


def free_name(d: Path, name: str) -> Path:
    stem, ext = os.path.splitext(_BAD_NAME.sub("_", Path(name or "audio").name).strip(" ."))
    p, i = d / f"{stem or 'audio'}{ext.lower()}", 2
    while p.exists():
        p, i = d / f"{stem or 'audio'} ({i}){ext.lower()}", i + 1
    return p
