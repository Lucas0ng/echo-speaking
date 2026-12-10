"""Cloud-mode accounts, cookie sessions, daily quotas, usage metering, and billing/payment slots.

Uses only the Python standard library (sqlite3, hashlib.scrypt, hmac, secrets) so the cloud
container stays minimal. Local desktop mode never touches this database.
"""
from __future__ import annotations

import contextvars
import hashlib
import hmac
import json
import os
import re
import secrets
import sqlite3
import threading
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

from backend import config as cfg_mod
from backend.config import AppError

BJ_TZ = timezone(timedelta(hours=8))
SESSION_COOKIE = "echo_session"
SESSION_TTL_SECS = 30 * 86400
GUEST_TTL_SECS = 14 * 86400
MICROS_PER_YUAN = 1_000_000

_EMAIL_RE = re.compile(r"^[^@\s]{1,64}@[^@\s]{1,255}\.[^@\s]{2,}$")
_CODE_RE = re.compile(r"^[A-Z0-9-]{4,40}$")

# Plans & purchasable SKUs (CNY / yuan, aligned with Alipay Vibe Pay / Token Pay).
PLANS: dict[str, dict] = {
    "free": {
        "id": "free",
        "name": "Free",
        "price_yuan": 0.0,
        "amount_cents": 0,
        "period": "daily",
        "summary": "Daily starter allowance, or add your own API key for unlimited practice.",
        "limits": {"ai": 8, "stt": 8, "tts": 15, "audio_ai": 1, "max_clip_secs": 90},
    },
    "guest": {
        "id": "guest",
        "name": "Guest",
        "price_yuan": 0.0,
        "amount_cents": 0,
        "period": "daily",
        "summary": "Quick trial without signing up. Save an account anytime to keep progress.",
        "limits": {"ai": 4, "stt": 4, "tts": 8, "audio_ai": 0, "max_clip_secs": 60},
    },
    "pro_monthly": {
        "id": "pro_monthly",
        "name": "Echo Pro",
        "price_yuan": 19.0,
        "amount_cents": 1900,
        "duration_days": 30,
        "period": "30 days",
        "summary": "High daily limits for intensive practice, AI pronunciation review and full history.",
        "limits": {"ai": 500, "stt": 400, "tts": 1000, "audio_ai": 60, "max_clip_secs": 240},
    },
    "credits_10": {
        "id": "credits_10",
        "name": "Practice Credits",
        "price_yuan": 9.9,
        "amount_cents": 990,
        "credits_micros": 9_900_000,
        "period": "pay as you go",
        "summary": "¥9.90 balance that never expires. Used automatically after your free daily allowance.",
        "limits": {"ai": 300, "stt": 300, "tts": 600, "audio_ai": 30, "max_clip_secs": 240},
    },
}

PURCHASABLE_SKUS = ("pro_monthly", "credits_10")

# The site owner's account (users.role = 'owner', set by hand on the server) runs on the server's own
# API keys with no daily limit (-1), and its spending is left out of the shared daily budget.
OWNER_ROLE = "owner"
PLANS["owner"] = {
    "id": "owner",
    "name": "Owner",
    "price_yuan": 0.0,
    "amount_cents": 0,
    "period": "daily",
    "summary": "Site owner: the server's own API keys, no daily limit.",
    "limits": {"ai": -1, "stt": -1, "tts": -1, "audio_ai": -1, "max_clip_secs": 240},
}

# A paid upstream call reserves its quota slot and a worst-case cost before it starts, so concurrent
# requests cannot all pass the same "used so far" count. The real usage row then replaces the estimate.
RESERVE_COST_YUAN = {"ai": 0.03, "audio_ai": 0.03, "stt": 0.03, "tts": 0.06}
RESERVED_PROVIDER = "(reserved)"
# Per-request list of reservations, set by the HTTP middleware; None outside a request.
PENDING_USAGE: contextvars.ContextVar[list | None] = contextvars.ContextVar("echo_pending_usage", default=None)

_LOCK = threading.RLock()
_CON: sqlite3.Connection | None = None
_DB_PATH: Path | None = None


def bj_today(ts: float | None = None) -> str:
    dt = datetime.fromtimestamp(time.time() if ts is None else ts, tz=BJ_TZ)
    return dt.strftime("%Y-%m-%d")


def bj_month(ts: float | None = None) -> str:
    dt = datetime.fromtimestamp(time.time() if ts is None else ts, tz=BJ_TZ)
    return dt.strftime("%Y-%m")


def _cloud_db_path() -> Path:
    return cfg_mod.DATA / "cloud.sqlite"


def _con() -> sqlite3.Connection:
    global _CON, _DB_PATH
    path = _cloud_db_path()
    if _CON is not None and _DB_PATH == path:
        return _CON
    if _CON is not None:
        try:
            _CON.close()
        except Exception:
            pass
    path.parent.mkdir(parents=True, exist_ok=True)
    con = sqlite3.connect(str(path), check_same_thread=False)
    con.row_factory = sqlite3.Row
    con.execute("PRAGMA journal_mode=WAL")
    con.execute("PRAGMA synchronous=NORMAL")
    con.execute("PRAGMA foreign_keys=ON")
    con.executescript(
        """
        CREATE TABLE IF NOT EXISTS users (
            id TEXT PRIMARY KEY,
            email TEXT UNIQUE,
            display_name TEXT NOT NULL,
            password_hash TEXT NOT NULL DEFAULT '',
            is_guest INTEGER NOT NULL DEFAULT 0,
            plan TEXT NOT NULL DEFAULT 'free',
            plan_expires_at INTEGER NOT NULL DEFAULT 0,
            credits_micros INTEGER NOT NULL DEFAULT 0,
            role TEXT NOT NULL DEFAULT 'user',
            created_at INTEGER NOT NULL,
            last_seen_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS sessions (
            token_hash TEXT PRIMARY KEY,
            user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            created_at INTEGER NOT NULL,
            expires_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
        CREATE INDEX IF NOT EXISTS idx_sessions_exp ON sessions(expires_at);

        CREATE TABLE IF NOT EXISTS usage_events (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id TEXT NOT NULL,
            day TEXT NOT NULL,
            month TEXT NOT NULL,
            metric TEXT NOT NULL,
            provider TEXT NOT NULL DEFAULT '',
            model TEXT NOT NULL DEFAULT '',
            in_tokens INTEGER NOT NULL DEFAULT 0,
            out_tokens INTEGER NOT NULL DEFAULT 0,
            secs REAL NOT NULL DEFAULT 0,
            chars INTEGER NOT NULL DEFAULT 0,
            cost_micros INTEGER NOT NULL DEFAULT 0,
            created_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_usage_user_day ON usage_events(user_id, day, metric);
        CREATE INDEX IF NOT EXISTS idx_usage_user_month ON usage_events(user_id, month);
        CREATE INDEX IF NOT EXISTS idx_usage_day ON usage_events(day);

        CREATE TABLE IF NOT EXISTS orders (
            id TEXT PRIMARY KEY,
            user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            sku TEXT NOT NULL,
            amount_cents INTEGER NOT NULL,
            currency TEXT NOT NULL DEFAULT 'CNY',
            provider TEXT NOT NULL DEFAULT 'alipay',
            status TEXT NOT NULL DEFAULT 'pending',
            external_trade_no TEXT NOT NULL DEFAULT '',
            pay_url TEXT NOT NULL DEFAULT '',
            note TEXT NOT NULL DEFAULT '',
            created_at INTEGER NOT NULL,
            paid_at INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS idx_orders_user ON orders(user_id, created_at DESC);

        CREATE TABLE IF NOT EXISTS redeem_codes (
            code TEXT PRIMARY KEY,
            sku TEXT NOT NULL,
            max_uses INTEGER NOT NULL DEFAULT 1,
            used_count INTEGER NOT NULL DEFAULT 0,
            note TEXT NOT NULL DEFAULT '',
            created_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS code_redemptions (
            code TEXT NOT NULL,
            user_id TEXT NOT NULL,
            order_id TEXT NOT NULL,
            redeemed_at INTEGER NOT NULL,
            PRIMARY KEY (code, user_id)
        );

        CREATE TABLE IF NOT EXISTS rate_events (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            bucket TEXT NOT NULL,
            ip TEXT NOT NULL,
            created_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_rate_bucket_ip ON rate_events(bucket, ip, created_at);
        """
    )
    con.commit()
    _CON = con
    _DB_PATH = path
    return con


def init_cloud_db() -> None:
    with _LOCK:
        _con()


def close_cloud_db() -> None:
    global _CON, _DB_PATH
    with _LOCK:
        if _CON is not None:
            try:
                _CON.close()
            except Exception:
                pass
            _CON = None
            _DB_PATH = None


# ---------------------------------------------------------------- password & token helpers
def hash_password(password: str) -> str:
    salt = secrets.token_bytes(16)
    dk = hashlib.scrypt(password.encode("utf-8"), salt=salt, n=16384, r=8, p=1, dklen=32)
    return f"scrypt${salt.hex()}${dk.hex()}"


def verify_password(password: str, stored: str) -> bool:
    parts = (stored or "").split("$")
    if len(parts) != 3 or parts[0] != "scrypt":
        return False
    try:
        salt = bytes.fromhex(parts[1])
        expected = bytes.fromhex(parts[2])
    except ValueError:
        return False
    dk = hashlib.scrypt(password.encode("utf-8"), salt=salt, n=16384, r=8, p=1, dklen=len(expected))
    return hmac.compare_digest(dk, expected)


def _hash_token(raw: str) -> str:
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def _norm_email(email: str) -> str:
    e = str(email or "").strip().lower()
    if not e or len(e) > 254 or not _EMAIL_RE.match(e):
        raise AppError(400, "Enter a valid email address.")
    return e


def _check_password_strength(password: str) -> str:
    p = str(password or "")
    if len(p) < 8:
        raise AppError(400, "Password must be at least 8 characters.")
    if len(p) > 128:
        raise AppError(400, "Password is too long (at most 128 characters).")
    return p


def _norm_name(name: str, fallback: str) -> str:
    n = re.sub(r"\s+", " ", str(name or "")).strip()[:40]
    return n or fallback


def _check_rate(con: sqlite3.Connection, bucket: str, ip: str, limit: int, window_secs: int, err: str) -> None:
    if limit <= 0:
        return
    now = int(time.time())
    cutoff = now - window_secs
    con.execute("DELETE FROM rate_events WHERE created_at < ?", (now - 7 * 86400,))
    count = con.execute(
        "SELECT COUNT(*) FROM rate_events WHERE bucket = ? AND ip = ? AND created_at >= ?",
        (bucket, ip or "unknown", cutoff),
    ).fetchone()[0]
    if count >= limit:
        raise AppError(429, err)


def _hit_rate(con: sqlite3.Connection, bucket: str, ip: str) -> None:
    con.execute(
        "INSERT INTO rate_events(bucket, ip, created_at) VALUES (?, ?, ?)",
        (bucket, ip or "unknown", int(time.time())),
    )


def check_byok_rate(user_id: str, ip: str = "") -> None:
    """Per-minute CPU/abuse guard for users running with their own API keys (bypasses daily quota)."""
    rpm = int(os.environ.get("ECHO_BYOK_RPM") or 30)
    if rpm <= 0:
        return
    key = f"{user_id}:{ip or 'unknown'}"
    with _LOCK:
        con = _con()
        _check_rate(con, "byok_rpm", key, rpm, 60, "Too many requests in one minute. Wait a few seconds and try again.")
        _hit_rate(con, "byok_rpm", key)
        con.commit()


def _effective_tier(row: sqlite3.Row | dict, now: int | None = None) -> str:
    t = int(time.time()) if now is None else now
    if row["role"] == OWNER_ROLE:
        return "owner"
    if row["plan"] == "pro" and int(row["plan_expires_at"] or 0) > t:
        return "pro_monthly"
    if int(row["credits_micros"] or 0) > 0:
        return "credits_10"
    return "guest" if row["is_guest"] else "free"


def public_user(row: sqlite3.Row | dict) -> dict:
    now = int(time.time())
    tier = _effective_tier(row, now)
    pro_active = row["plan"] == "pro" and int(row["plan_expires_at"] or 0) > now
    credits_micros = int(row["credits_micros"] or 0)
    return {
        "id": row["id"],
        "email": row["email"] or "",
        "display_name": row["display_name"],
        "is_guest": bool(row["is_guest"]),
        "plan": "owner" if tier == "owner" else "pro" if pro_active else ("credits" if credits_micros > 0 else ("guest" if row["is_guest"] else "free")),
        "tier": tier,
        "plan_label": PLANS[tier]["name"],
        "plan_expires_at": int(row["plan_expires_at"] or 0) if pro_active else 0,
        "credits_yuan": round(credits_micros / MICROS_PER_YUAN, 2),
        "role": row["role"],
        "created_at": int(row["created_at"] or 0),
    }


def _issue_session(con: sqlite3.Connection, user_id: str, ttl: int) -> tuple[str, int]:
    now = int(time.time())
    raw = secrets.token_urlsafe(32)
    exp = now + ttl
    con.execute("DELETE FROM sessions WHERE expires_at < ?", (now,))
    con.execute(
        "INSERT INTO sessions(token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)",
        (_hash_token(raw), user_id, now, exp),
    )
    return raw, exp


# ---------------------------------------------------------------- auth flows
def register_user(email: str, password: str, display_name: str = "", ip: str = "") -> tuple[dict, str, int]:
    em = _norm_email(email)
    pw = _check_password_strength(password)
    name = _norm_name(display_name, em.split("@", 1)[0][:24])
    signup_limit = int(os.environ.get("ECHO_SIGNUPS_PER_IP_DAY") or 12)
    with _LOCK:
        con = _con()
        _check_rate(con, "signup", ip, signup_limit, 86400, "Too many new accounts from this network today. Try again tomorrow.")
        if con.execute("SELECT 1 FROM users WHERE email = ?", (em,)).fetchone():
            raise AppError(409, "An account with this email already exists. Sign in instead.")
        uid = "u_" + secrets.token_hex(8)
        now = int(time.time())
        con.execute(
            """
            INSERT INTO users(id, email, display_name, password_hash, is_guest, plan, plan_expires_at, credits_micros, role, created_at, last_seen_at)
            VALUES (?, ?, ?, ?, 0, 'free', 0, 0, 'user', ?, ?)
            """,
            (uid, em, name, hash_password(pw), now, now),
        )
        _hit_rate(con, "signup", ip)
        token, exp = _issue_session(con, uid, SESSION_TTL_SECS)
        row = con.execute("SELECT * FROM users WHERE id = ?", (uid,)).fetchone()
        con.commit()
        return public_user(row), token, exp


def login_user(email: str, password: str, ip: str = "") -> tuple[dict, str, int]:
    em = _norm_email(email)
    pw = str(password or "")
    if not pw:
        raise AppError(400, "Enter your password.")
    with _LOCK:
        con = _con()
        _check_rate(con, "login_fail", ip, 20, 900, "Too many sign-in attempts. Wait 15 minutes and try again.")
        row = con.execute("SELECT * FROM users WHERE email = ? AND is_guest = 0", (em,)).fetchone()
        if not row or not verify_password(pw, row["password_hash"]):
            _hit_rate(con, "login_fail", ip)
            con.commit()
            raise AppError(401, "Wrong email or password.")
        now = int(time.time())
        con.execute("UPDATE users SET last_seen_at = ? WHERE id = ?", (now, row["id"]))
        token, exp = _issue_session(con, row["id"], SESSION_TTL_SECS)
        row = con.execute("SELECT * FROM users WHERE id = ?", (row["id"],)).fetchone()
        con.commit()
        return public_user(row), token, exp


def create_guest_user(ip: str = "") -> tuple[dict, str, int]:
    guest_limit = int(os.environ.get("ECHO_GUESTS_PER_IP_DAY") or 20)
    with _LOCK:
        con = _con()
        _check_rate(con, "guest", ip, guest_limit, 86400, "Too many guest sessions from this network today. Create a free account instead.")
        uid = "g_" + secrets.token_hex(8)
        now = int(time.time())
        con.execute(
            """
            INSERT INTO users(id, email, display_name, password_hash, is_guest, plan, plan_expires_at, credits_micros, role, created_at, last_seen_at)
            VALUES (?, NULL, 'Guest', '', 1, 'free', 0, 0, 'user', ?, ?)
            """,
            (uid, now, now),
        )
        _hit_rate(con, "guest", ip)
        token, exp = _issue_session(con, uid, GUEST_TTL_SECS)
        row = con.execute("SELECT * FROM users WHERE id = ?", (uid,)).fetchone()
        con.commit()
        return public_user(row), token, exp


def upgrade_guest(user_id: str, email: str, password: str, display_name: str = "") -> tuple[dict, str, int]:
    em = _norm_email(email)
    pw = _check_password_strength(password)
    name = _norm_name(display_name, em.split("@", 1)[0][:24])
    with _LOCK:
        con = _con()
        row = con.execute("SELECT * FROM users WHERE id = ?", (user_id,)).fetchone()
        if not row:
            raise AppError(404, "Account not found.")
        if not row["is_guest"]:
            raise AppError(400, "This account is already registered.")
        if con.execute("SELECT 1 FROM users WHERE email = ?", (em,)).fetchone():
            raise AppError(409, "An account with this email already exists. Sign in to that account instead.")
        now = int(time.time())
        con.execute(
            "UPDATE users SET email = ?, display_name = ?, password_hash = ?, is_guest = 0, last_seen_at = ? WHERE id = ?",
            (em, name, hash_password(pw), now, user_id),
        )
        token, exp = _issue_session(con, user_id, SESSION_TTL_SECS)
        updated = con.execute("SELECT * FROM users WHERE id = ?", (user_id,)).fetchone()
        con.commit()
        return public_user(updated), token, exp


def get_user_by_token(raw_token: str | None) -> dict | None:
    if not raw_token or len(raw_token) > 256:
        return None
    now = int(time.time())
    th = _hash_token(raw_token)
    with _LOCK:
        con = _con()
        row = con.execute(
            """
            SELECT u.* FROM sessions s
            JOIN users u ON u.id = s.user_id
            WHERE s.token_hash = ? AND s.expires_at > ?
            """,
            (th, now),
        ).fetchone()
        if not row:
            return None
        if now - int(row["last_seen_at"] or 0) >= 300:
            con.execute("UPDATE users SET last_seen_at = ? WHERE id = ?", (now, row["id"]))
            con.commit()
        return public_user(row)


def get_user_by_id(user_id: str) -> dict | None:
    with _LOCK:
        con = _con()
        row = con.execute("SELECT * FROM users WHERE id = ?", (user_id,)).fetchone()
        return public_user(row) if row else None


def logout_token(raw_token: str | None) -> None:
    if not raw_token:
        return
    with _LOCK:
        con = _con()
        con.execute("DELETE FROM sessions WHERE token_hash = ?", (_hash_token(raw_token),))
        con.commit()


# ---------------------------------------------------------------- quotas & usage metering
def _limits_for_tier(tier: str) -> dict[str, int]:
    base = dict(PLANS.get(tier, PLANS["free"])["limits"])
    # Optional env overrides for free tier tuning without code edits.
    if tier == "free":
        for key, env_key in (("ai", "ECHO_FREE_AI_DAILY"), ("stt", "ECHO_FREE_STT_DAILY"), ("tts", "ECHO_FREE_TTS_DAILY"), ("audio_ai", "ECHO_FREE_AUDIO_AI_DAILY")):
            v = os.environ.get(env_key)
            if v and v.isdigit():
                base[key] = int(v)
    return base


def quota_snapshot(user_id: str) -> dict:
    today = bj_today()
    with _LOCK:
        con = _con()
        row = con.execute("SELECT * FROM users WHERE id = ?", (user_id,)).fetchone()
        if not row:
            raise AppError(401, "Please sign in.")
        tier = _effective_tier(row)
        limits = _limits_for_tier(tier)
        counts = {"ai": 0, "stt": 0, "tts": 0, "audio_ai": 0}
        for m, c in con.execute(
            "SELECT metric, COUNT(*) FROM usage_events WHERE user_id = ? AND day = ? GROUP BY metric",
            (user_id, today),
        ).fetchall():
            if m in counts:
                counts[m] = int(c)
        return {
            "day": today,
            "tier": tier,
            "plan": public_user(row)["plan"],
            "credits_yuan": round(int(row["credits_micros"] or 0) / MICROS_PER_YUAN, 2),
            "used": counts,
            "limits": {k: limits[k] for k in counts},
            "max_clip_secs": limits["max_clip_secs"],
        }


def check_quota(user_id: str, metric: str) -> dict:
    """Verify global safety cap and per-user daily allowance before spending upstream API tokens."""
    today = bj_today()
    global_cap_yuan = float(os.environ.get("ECHO_GLOBAL_DAILY_YUAN_CAP") or 0.5)
    with _LOCK:
        con = _con()
        row = con.execute("SELECT * FROM users WHERE id = ?", (user_id,)).fetchone()
        if not row:
            raise AppError(401, "Please sign in.")
        if global_cap_yuan > 0 and row["role"] != OWNER_ROLE:
            global_micros = con.execute(
                "SELECT COALESCE(SUM(cost_micros), 0) FROM usage_events WHERE day = ? "
                "AND user_id NOT IN (SELECT id FROM users WHERE role = ?)",
                (today, OWNER_ROLE),
            ).fetchone()[0]
            if global_micros >= int(global_cap_yuan * MICROS_PER_YUAN):
                raise AppError(
                    503,
                    "Echo has reached today's shared free budget. Add your own DeepSeek / Bailian API key in Settings to keep practising for free, or try again tomorrow.",
                )
        tier = _effective_tier(row)
        limits = _limits_for_tier(tier)
        limit = int(limits.get(metric, 0))
        used = int(
            con.execute(
                "SELECT COUNT(*) FROM usage_events WHERE user_id = ? AND day = ? AND metric = ?",
                (user_id, today, metric),
            ).fetchone()[0]
        )
        if limit >= 0 and used >= limit:
            label = {"ai": "AI replies", "stt": "speech checks", "tts": "voice generations", "audio_ai": "AI pronunciation reviews"}.get(metric, "requests")
            if limit == 0:
                raise AppError(
                    402,
                    f"{label.capitalize()} are not included in Guest mode. Create a free account or add your own API key in Settings.",
                )
            hint = (
                "Create a free account or add your own API key in Settings to continue."
                if row["is_guest"]
                else "Add your own DeepSeek / Bailian API key in Settings to keep practising today, with no daily limit."
            )
            raise AppError(402, f"You have used today's allowance ({used}/{limit} {label}). {hint}")
        pending = PENDING_USAGE.get()
        if pending is not None:
            now = int(time.time())
            est = int(RESERVE_COST_YUAN.get(metric, 0.03) * MICROS_PER_YUAN)
            cur = con.execute(
                "INSERT INTO usage_events(user_id, day, month, metric, provider, cost_micros, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
                (user_id, bj_today(now), bj_month(now), metric, RESERVED_PROVIDER, est, now),
            )
            pending.append({"id": cur.lastrowid, "user_id": user_id, "metric": metric, "filled": False})
            con.commit()
        return {"tier": tier, "used": used, "limit": limit, "max_clip_secs": limits["max_clip_secs"]}


def release_unfilled_reservations(pending: list | None) -> None:
    """Drop reservations whose upstream call never happened (the request failed before spending anything)."""
    ids = [r["id"] for r in (pending or []) if not r["filled"]]
    if not ids:
        return
    with _LOCK:
        con = _con()
        con.executemany(
            "DELETE FROM usage_events WHERE id = ? AND provider = ?",
            [(i, RESERVED_PROVIDER) for i in ids],
        )
        con.commit()
    for r in pending or []:
        r["filled"] = True


def record_usage(
    user_id: str,
    metric: str,
    provider: str = "",
    model: str = "",
    in_tokens: int = 0,
    out_tokens: int = 0,
    secs: float = 0.0,
    chars: int = 0,
    cost_yuan: float | None = None,
) -> None:
    now = int(time.time())
    day = bj_today(now)
    month = bj_month(now)
    cost_micros = max(0, int(round(float(cost_yuan or 0.0) * MICROS_PER_YUAN)))
    values = (provider, model, int(in_tokens), int(out_tokens), round(float(secs), 2), int(chars), cost_micros, now)
    slot = next(
        (r for r in (PENDING_USAGE.get() or []) if not r["filled"] and r["user_id"] == user_id and r["metric"] == metric),
        None,
    )
    with _LOCK:
        con = _con()
        if slot is not None:
            slot["filled"] = True
            con.execute(
                "UPDATE usage_events SET provider = ?, model = ?, in_tokens = ?, out_tokens = ?, secs = ?, chars = ?, cost_micros = ?, created_at = ? WHERE id = ?",
                (*values, slot["id"]),
            )
        else:
            con.execute(
                """
                INSERT INTO usage_events(user_id, day, month, metric, provider, model, in_tokens, out_tokens, secs, chars, cost_micros, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (user_id, day, month, metric, *values),
            )
        # Token-Pay credit deduction: only when the user is paying from credits (not active Pro)
        # and has passed the free daily allowance for this metric.
        if cost_micros > 0:
            row = con.execute("SELECT is_guest, plan, plan_expires_at, credits_micros FROM users WHERE id = ?", (user_id,)).fetchone()
            if row and int(row["credits_micros"] or 0) > 0:
                pro_active = row["plan"] == "pro" and int(row["plan_expires_at"] or 0) > now
                if not pro_active:
                    free_limit = _limits_for_tier("guest" if row["is_guest"] else "free").get(metric, 0)
                    today_count = int(
                        con.execute(
                            "SELECT COUNT(*) FROM usage_events WHERE user_id = ? AND day = ? AND metric = ?",
                            (user_id, day, metric),
                        ).fetchone()[0]
                    )
                    if today_count > free_limit:
                        con.execute(
                            "UPDATE users SET credits_micros = MAX(0, credits_micros - ?) WHERE id = ?",
                            (cost_micros, user_id),
                        )
        con.commit()


def summarize_user_usage(user_id: str, month: str | None = None) -> dict:
    target_month = month or bj_month()
    with _LOCK:
        con = _con()
        rows = con.execute(
            """
            SELECT model, provider, COUNT(*) AS calls,
                   SUM(in_tokens) AS tin, SUM(out_tokens) AS tout,
                   SUM(cost_micros) AS cm
            FROM usage_events
            WHERE user_id = ? AND month = ?
            GROUP BY model, provider
            ORDER BY cm DESC
            """,
            (user_id, target_month),
        ).fetchall()
    models = [
        {
            "model": r["model"],
            "provider": r["provider"],
            "calls": int(r["calls"]),
            "in": int(r["tin"] or 0),
            "out": int(r["tout"] or 0),
            "cost": round(int(r["cm"] or 0) / MICROS_PER_YUAN, 6),
            "unpriced": 0,
        }
        for r in rows
    ]
    return {
        "month": target_month,
        "models": models,
        "total": round(sum(m["cost"] for m in models), 4),
        "quota": quota_snapshot(user_id),
    }


# ---------------------------------------------------------------- billing, Alipay slot & redeem codes
def billing_gateway_info() -> dict:
    checkout_tpl = str(os.environ.get("ECHO_ALIPAY_CHECKOUT_URL") or "").strip()
    app_id = str(os.environ.get("ECHO_ALIPAY_APP_ID") or "").strip()
    return {
        "provider": "alipay",
        "ready": bool(checkout_tpl or app_id),
        "mode": "live" if (checkout_tpl or app_id) else "slot",
    }


def list_plans() -> dict:
    return {
        "currency": "CNY",
        "gateway": billing_gateway_info(),
        "plans": [PLANS["free"], PLANS["pro_monthly"], PLANS["credits_10"]],
    }


def create_order(user_id: str, sku: str) -> dict:
    sku = str(sku or "").strip()
    if sku not in PURCHASABLE_SKUS:
        raise AppError(400, "Choose a valid plan (Echo Pro or Practice Credits).")
    plan = PLANS[sku]
    now = int(time.time())
    oid = f"ord_{time.strftime('%Y%m%d%H%M%S', time.gmtime(now))}_{secrets.token_hex(4)}"
    gw = billing_gateway_info()
    pay_url = ""
    tpl = str(os.environ.get("ECHO_ALIPAY_CHECKOUT_URL") or "").strip()
    if tpl:
        pay_url = (
            tpl.replace("{order_id}", oid)
            .replace("{sku}", sku)
            .replace("{amount_cents}", str(plan["amount_cents"]))
            .replace("{amount_yuan}", f"{plan['price_yuan']:.2f}")
        )
    with _LOCK:
        con = _con()
        user = con.execute("SELECT is_guest FROM users WHERE id = ?", (user_id,)).fetchone()
        if not user:
            raise AppError(401, "Please sign in.")
        if user["is_guest"]:
            raise AppError(400, "Save your account with an email and password before purchasing, so your plan is never lost.")
        con.execute(
            """
            INSERT INTO orders(id, user_id, sku, amount_cents, currency, provider, status, pay_url, created_at)
            VALUES (?, ?, ?, ?, 'CNY', 'alipay', 'pending', ?, ?)
            """,
            (oid, user_id, sku, plan["amount_cents"], pay_url, now),
        )
        con.commit()
    return {
        "order_id": oid,
        "sku": sku,
        "plan_name": plan["name"],
        "amount_yuan": plan["price_yuan"],
        "currency": "CNY",
        "status": "pending",
        "gateway": gw,
        "pay_url": pay_url,
        "message": (
            "Order created. Complete payment in Alipay to activate."
            if pay_url
            else "Order recorded. Alipay checkout will activate automatically as soon as merchant payment keys are connected—or enter a redeem code below."
        ),
    }


def fulfill_order(order_id: str, external_trade_no: str = "", provider: str | None = None) -> dict:
    """Idempotently mark an order paid and grant its entitlement."""
    now = int(time.time())
    with _LOCK:
        con = _con()
        order = con.execute("SELECT * FROM orders WHERE id = ?", (order_id,)).fetchone()
        if not order:
            raise AppError(404, "Order not found.")
        if order["status"] == "paid":
            user = con.execute("SELECT * FROM users WHERE id = ?", (order["user_id"],)).fetchone()
            return {"order_id": order_id, "status": "paid", "already_paid": True, "user": public_user(user)}
        sku = order["sku"]
        plan = PLANS.get(sku)
        if not plan:
            raise AppError(400, f"Unknown plan SKU: {sku}")
        user = con.execute("SELECT * FROM users WHERE id = ?", (order["user_id"],)).fetchone()
        if sku == "pro_monthly":
            base = max(now, int(user["plan_expires_at"] or 0))
            new_exp = base + int(plan["duration_days"]) * 86400
            con.execute("UPDATE users SET plan = 'pro', plan_expires_at = ? WHERE id = ?", (new_exp, user["id"]))
        elif sku == "credits_10":
            con.execute(
                "UPDATE users SET credits_micros = credits_micros + ? WHERE id = ?",
                (int(plan["credits_micros"]), user["id"]),
            )
        con.execute(
            "UPDATE orders SET status = 'paid', external_trade_no = ?, provider = COALESCE(?, provider), paid_at = ? WHERE id = ?",
            (external_trade_no or order["external_trade_no"], provider, now, order_id),
        )
        updated = con.execute("SELECT * FROM users WHERE id = ?", (order["user_id"],)).fetchone()
        con.commit()
        return {"order_id": order_id, "status": "paid", "already_paid": False, "user": public_user(updated)}


def verify_webhook_signature(raw_body: bytes, signature: str) -> bool:
    secret = str(os.environ.get("ECHO_PAYMENT_WEBHOOK_SECRET") or "").strip()
    if not secret or not signature:
        return False
    expected = hmac.new(secret.encode("utf-8"), raw_body, hashlib.sha256).hexdigest()
    return hmac.compare_digest(expected, signature.strip().lower())


def create_redeem_code(sku: str, max_uses: int = 1, note: str = "", code: str | None = None) -> dict:
    if sku not in PURCHASABLE_SKUS:
        raise AppError(400, f"SKU must be one of: {', '.join(PURCHASABLE_SKUS)}")
    c = (code or ("ECHO-" + secrets.token_hex(4))).strip().upper()
    if not _CODE_RE.match(c):
        raise AppError(400, "Code must be 4-40 uppercase letters, digits, or hyphens.")
    now = int(time.time())
    with _LOCK:
        con = _con()
        con.execute(
            "INSERT INTO redeem_codes(code, sku, max_uses, used_count, note, created_at) VALUES (?, ?, ?, 0, ?, ?)",
            (c, sku, max(1, int(max_uses)), str(note or "")[:200], now),
        )
        con.commit()
    return {"code": c, "sku": sku, "max_uses": max(1, int(max_uses)), "note": note}


def redeem_code(user_id: str, code: str, ip: str = "") -> dict:
    c = str(code or "").strip().upper()
    if not c or not _CODE_RE.match(c):
        raise AppError(400, "Enter a valid redeem code.")
    now = int(time.time())
    rate_keys = (f"u:{user_id}", f"ip:{ip or 'unknown'}")
    with _LOCK:
        con = _con()
        for k in rate_keys:
            _check_rate(con, "redeem_fail", k, 10, 3600, "Too many wrong redeem codes. Wait an hour and try again.")
        row = con.execute("SELECT * FROM redeem_codes WHERE code = ?", (c,)).fetchone()
        if not row:
            for k in rate_keys:
                _hit_rate(con, "redeem_fail", k)
            con.commit()
            raise AppError(404, "That redeem code is not valid.")
        if int(row["used_count"]) >= int(row["max_uses"]):
            raise AppError(400, "That redeem code has already been used.")
        if con.execute("SELECT 1 FROM code_redemptions WHERE code = ? AND user_id = ?", (c, user_id)).fetchone():
            raise AppError(400, "You have already redeemed this code.")
        sku = row["sku"]
        plan = PLANS[sku]
        oid = f"rdm_{time.strftime('%Y%m%d%H%M%S', time.gmtime(now))}_{secrets.token_hex(4)}"
        con.execute(
            """
            INSERT INTO orders(id, user_id, sku, amount_cents, currency, provider, status, external_trade_no, note, created_at, paid_at)
            VALUES (?, ?, ?, ?, 'CNY', 'redeem', 'pending', ?, ?, ?, 0)
            """,
            (oid, user_id, sku, plan["amount_cents"], c, row["note"], now),
        )
        con.execute("UPDATE redeem_codes SET used_count = used_count + 1 WHERE code = ?", (c,))
        con.execute(
            "INSERT INTO code_redemptions(code, user_id, order_id, redeemed_at) VALUES (?, ?, ?, ?)",
            (c, user_id, oid, now),
        )
        con.commit()
    res = fulfill_order(oid, external_trade_no=c, provider="redeem")
    return {
        "ok": True,
        "code": c,
        "sku": sku,
        "plan_name": PLANS[sku]["name"],
        "user": res["user"],
        "quota": quota_snapshot(user_id),
    }


def list_orders(user_id: str, limit: int = 20) -> list[dict]:
    with _LOCK:
        con = _con()
        rows = con.execute(
            "SELECT id, sku, amount_cents, currency, provider, status, external_trade_no, pay_url, created_at, paid_at "
            "FROM orders WHERE user_id = ? ORDER BY created_at DESC LIMIT ?",
            (user_id, max(1, min(100, int(limit)))),
        ).fetchall()
    return [
        {
            "id": r["id"],
            "sku": r["sku"],
            "plan_name": PLANS.get(r["sku"], {}).get("name", r["sku"]),
            "amount_yuan": round(int(r["amount_cents"]) / 100.0, 2),
            "currency": r["currency"],
            "provider": r["provider"],
            "status": r["status"],
            "pay_url": r["pay_url"],
            "created_at": int(r["created_at"]),
            "paid_at": int(r["paid_at"]),
        }
        for r in rows
    ]


def admin_stats() -> dict:
    today = bj_today()
    month = bj_month()
    with _LOCK:
        con = _con()
        total_users = con.execute("SELECT COUNT(*) FROM users WHERE is_guest = 0").fetchone()[0]
        total_guests = con.execute("SELECT COUNT(*) FROM users WHERE is_guest = 1").fetchone()[0]
        pro_users = con.execute("SELECT COUNT(*) FROM users WHERE plan = 'pro' AND plan_expires_at > ?", (int(time.time()),)).fetchone()[0]
        today_calls, today_micros = con.execute(
            "SELECT COUNT(*), COALESCE(SUM(cost_micros), 0) FROM usage_events WHERE day = ?", (today,)
        ).fetchone()
        month_calls, month_micros = con.execute(
            "SELECT COUNT(*), COALESCE(SUM(cost_micros), 0) FROM usage_events WHERE month = ?", (month,)
        ).fetchone()
        paid_orders, paid_cents = con.execute(
            "SELECT COUNT(*), COALESCE(SUM(amount_cents), 0) FROM orders WHERE status = 'paid' AND provider != 'redeem'"
        ).fetchone()
    return {
        "today": today,
        "users_registered": int(total_users),
        "users_guest": int(total_guests),
        "users_pro": int(pro_users),
        "today_calls": int(today_calls),
        "today_cost_yuan": round(int(today_micros) / MICROS_PER_YUAN, 4),
        "month_calls": int(month_calls),
        "month_cost_yuan": round(int(month_micros) / MICROS_PER_YUAN, 4),
        "paid_orders": int(paid_orders),
        "paid_revenue_yuan": round(int(paid_cents) / 100.0, 2),
    }
