"""Local-only HTTP security middleware and safe request-body helpers."""
from __future__ import annotations

from urllib.parse import urlsplit

from fastapi import HTTPException, Request
from fastapi.responses import JSONResponse

ALLOWED_HOSTS = {"127.0.0.1", "localhost", "::1"}
SAFE_METHODS = {"GET", "HEAD", "OPTIONS"}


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


def verify_local_request(request: Request) -> JSONResponse | None:
    """Block DNS rebinding (bad Host) and cross-site browser requests (Origin / Sec-Fetch-Site).

    Browser pages on http://127.0.0.1:<port> (and the Mac WKWebView) pass exact Host + Origin checks.
    Local CLI scripts (curl, tools/gen_units.py) send no Origin/Sec-Fetch-Site and still work.
    """
    host_info = _parse_host_port(request.headers.get("host", ""))
    if not host_info or host_info[0] not in ALLOWED_HOSTS:
        return JSONResponse({"error": "Blocked request with an unexpected Host header."}, status_code=403)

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
            if op.scheme != "http" or o_host not in ALLOWED_HOSTS or (o_host, o_port) != host_info:
                return JSONResponse({"error": "Cross-origin requests are blocked."}, status_code=403)
    elif request.url.path.startswith("/api/") and sfs == "cross-site":
        return JSONResponse({"error": "Cross-site API access is blocked."}, status_code=403)

    return None


async def read_json_object(req: Request) -> dict:
    """Parse a request body as a JSON object, returning 400 on malformed input."""
    try:
        body = await req.json()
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
