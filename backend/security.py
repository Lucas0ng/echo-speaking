"""HTTP security middleware (local loopback + cloud allowed-hosts/HTTPS CSRF guards) and helpers."""
from __future__ import annotations

import json
from urllib.parse import urlsplit

from fastapi import HTTPException, Request
from fastapi.responses import JSONResponse

from backend.config import LOCAL_HOSTS, allowed_hosts, is_cloud_mode

ALLOWED_HOSTS = LOCAL_HOSTS
SAFE_METHODS = {"GET", "HEAD", "OPTIONS"}
MAX_JSON_BYTES = 2 * 1024 * 1024  # 2 MB cap prevents memory exhaustion in cloud mode


def _parse_host_port(raw: str) -> tuple[str, int | None] | None:
    raw = (raw or "").strip()
    if not raw or any(ch in raw for ch in " \t\r\n/@?"):
        return None
    try:
        parsed = urlsplit("//" + raw)
        host = (parsed.hostname or "").lower()
        port = parsed.port
    except ValueError:
        return None
    if not host or parsed.username or parsed.password or parsed.path:
        return None
    return host, port


def is_https_request(request: Request) -> bool:
    if request.url.scheme == "https":
        return True
    proto = (request.headers.get("x-forwarded-proto") or "").split(",", 1)[0].strip().lower()
    return proto == "https"


def client_ip(request: Request) -> str:
    """Return real client IP, using the proxy-appended rightmost X-Forwarded-For entry behind loopback."""
    peer = request.client.host if request.client else ""
    if peer in ("127.0.0.1", "::1", "localhost"):
        xff = request.headers.get("x-forwarded-for") or ""
        parts = [p.strip() for p in xff.split(",") if p.strip()]
        if parts:
            return parts[-1]
    return peer or "unknown"


def verify_local_request(request: Request) -> JSONResponse | None:
    """Block DNS rebinding (bad Host) and cross-site browser requests (Origin / Sec-Fetch-Site).

    In local mode, only loopback hosts over http are allowed.
    In cloud mode, hosts listed in ECHO_ALLOWED_HOSTS are also allowed over https (behind Caddy/reverse proxy).
    """
    cloud = is_cloud_mode()
    valid_hosts = allowed_hosts() if cloud else ALLOWED_HOSTS
    host_info = _parse_host_port(request.headers.get("host", ""))
    if not host_info or host_info[0] not in valid_hosts:
        return JSONResponse({"error": "Blocked request with an unexpected Host header."}, status_code=403)

    path = request.url.path
    if cloud and path == "/api/health":
        return None
    if cloud and path.startswith("/api/billing/webhook/"):
        return None

    method = request.method.upper()
    sfs = (request.headers.get("sec-fetch-site") or "").strip().lower()
    origin = (request.headers.get("origin") or "").strip()

    if method not in SAFE_METHODS:
        if sfs and sfs not in ("same-origin", "same-site", "none"):
            return JSONResponse({"error": "Cross-site requests are blocked."}, status_code=403)
        if origin:
            if origin.lower() == "null":
                return JSONResponse({"error": "Requests from a null origin are blocked."}, status_code=403)
            try:
                op = urlsplit(origin)
                o_host = (op.hostname or "").lower()
                o_port = op.port
            except ValueError:
                return JSONResponse({"error": "Invalid Origin header."}, status_code=403)
            if o_host not in valid_hosts or (o_host, o_port) != host_info:
                return JSONResponse({"error": "Cross-origin requests are blocked."}, status_code=403)
            if cloud and o_host not in ALLOWED_HOSTS:
                if op.scheme != "https":
                    return JSONResponse({"error": "Cross-origin requests are blocked."}, status_code=403)
            else:
                if op.scheme not in (("http", "https") if cloud else ("http",)):
                    return JSONResponse({"error": "Cross-origin requests are blocked."}, status_code=403)
    elif path.startswith("/api/") and sfs == "cross-site":
        return JSONResponse({"error": "Cross-site API access is blocked."}, status_code=403)

    return None


async def read_json_object(req: Request, max_bytes: int = MAX_JSON_BYTES) -> dict:
    """Parse a request body as a JSON object with a size limit, returning 400/413 on bad input."""
    raw = await req.body()
    if len(raw) > max_bytes:
        raise HTTPException(413, f"Request body is too large (limit {max_bytes // (1024 * 1024)} MB).")
    try:
        body = json.loads(raw.decode("utf-8"))
    except Exception:
        raise HTTPException(400, "Bad request: valid JSON expected.")
    if not isinstance(body, dict):
        raise HTTPException(400, "Bad request: a JSON object expected.")
    return body


def parse_int(value, default: int, lo: int | None = None, hi: int | None = None) -> int:
    if value is None or value == "":
        n = default
    else:
        try:
            n = int(value)
        except (TypeError, ValueError):
            raise HTTPException(400, "Bad request: an integer value was expected.")
    if lo is not None:
        n = max(lo, n)
    if hi is not None:
        n = min(hi, n)
    return n
