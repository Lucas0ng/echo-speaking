"""Recordings SQLite index & archive, progress state persistence, and Anki export.

Supports both single-user local mode (`user_id=None`) and multi-user cloud isolation
(`user_id="u_..."`), keeping each cloud learner's progress, backups, and recordings under
`data/users/<user_id>/`.
"""
from __future__ import annotations

import html
import json
import os
import re
import secrets
import sqlite3
import sys
import threading
import time
from collections import OrderedDict
from pathlib import Path

import numpy as np
from fastapi import HTTPException

from backend.audio import (
    SR,
    fluency,
    fluency_from_audio,
    stop_metrics,
    stop_spans,
    stuck_points,
    word_list,
)
from backend.config import (
    BACKUPS,
    REC_DB,
    RECS,
    STATE_PATH,
    atomic_write_bytes,
    atomic_write_text,
    user_dir,
)

# ---------------------------------------------------------------- recordings archive (SQLite-indexed)
CURVE_KINDS = {"talk", "baseline", "r432", "solo"}  # free monologues: the only kinds whose metrics go on the curves
KINDS = CURVE_KINDS | {"chat", "shadow", "chunk", "review", "pron", "course", "dictation", "words"}

_REC_LOCK = threading.Lock()
_REC_CON: sqlite3.Connection | None = None
_REC_DB_PATH: Path | None = None
_USER_CONS: "OrderedDict[str, tuple[sqlite3.Connection, Path]]" = OrderedDict()
_MAX_USER_CONS = 32


def _paths_for(user_id: str | None) -> tuple[Path, Path, Path, Path]:
    """Return (recs_dir, rec_db_path, state_path, backups_dir)."""
    if not user_id:
        return RECS, REC_DB, STATE_PATH, BACKUPS
    base = user_dir(user_id)
    return base / "recordings", base / "recordings.sqlite", base / "progress.json", base / "backups"


def rec_summary(d: dict) -> dict:
    return {k: v for k, v in d.items() if k != "words"}


def _open_rec_db(db_path: Path) -> sqlite3.Connection:
    db_path.parent.mkdir(parents=True, exist_ok=True)
    con = sqlite3.connect(str(db_path), check_same_thread=False)
    con.execute("PRAGMA journal_mode=WAL")
    con.execute("PRAGMA synchronous=NORMAL")
    con.execute(
        """
        CREATE TABLE IF NOT EXISTS recordings (
            id TEXT PRIMARY KEY,
            t INTEGER NOT NULL,
            date TEXT NOT NULL,
            kind TEXT NOT NULL,
            line TEXT NOT NULL,
            audio TEXT NOT NULL,
            summary_json TEXT NOT NULL
        )
        """
    )
    con.execute("CREATE INDEX IF NOT EXISTS idx_rec_t ON recordings(t DESC)")
    con.execute("CREATE INDEX IF NOT EXISTS idx_rec_kind_line_t ON recordings(kind, line, t DESC)")
    con.commit()
    return con


def _rec_con(user_id: str | None = None) -> sqlite3.Connection:
    """Return the recordings SQLite connection (must be called under _REC_LOCK)."""
    global _REC_CON, _REC_DB_PATH
    if not user_id:
        if _REC_CON is not None and _REC_DB_PATH == REC_DB:
            return _REC_CON
        if _REC_CON is not None:
            try:
                _REC_CON.close()
            except Exception:
                pass
        _REC_CON = _open_rec_db(REC_DB)
        _REC_DB_PATH = REC_DB
        return _REC_CON

    _, db_path, _, _ = _paths_for(user_id)
    hit = _USER_CONS.get(user_id)
    if hit is not None and hit[1] == db_path:
        _USER_CONS.move_to_end(user_id)
        return hit[0]
    if hit is not None:
        try:
            hit[0].close()
        except Exception:
            pass
        _USER_CONS.pop(user_id, None)
    con = _open_rec_db(db_path)
    _USER_CONS[user_id] = (con, db_path)
    while len(_USER_CONS) > _MAX_USER_CONS:
        _, (old_con, _) = _USER_CONS.popitem(last=False)
        try:
            old_con.close()
        except Exception:
            pass
    return con


def close_rec_db() -> None:
    global _REC_CON, _REC_DB_PATH
    with _REC_LOCK:
        if _REC_CON is not None:
            try:
                _REC_CON.close()
            except Exception:
                pass
            _REC_CON = None
            _REC_DB_PATH = None
        for con, _ in _USER_CONS.values():
            try:
                con.close()
            except Exception:
                pass
        _USER_CONS.clear()


def init_recordings(user_id: str | None = None) -> None:
    """Incrementally sync recordings/*.json into recordings.sqlite (O(new files) on startup)."""
    recs_dir, _, _, _ = _paths_for(user_id)
    recs_dir.mkdir(parents=True, exist_ok=True)
    with _REC_LOCK:
        con = _rec_con(user_id)
        existing = {row[0] for row in con.execute("SELECT id FROM recordings").fetchall()}
        disk_files = {p.stem: p for p in recs_dir.glob("*.json")}
        missing_in_db = [p for stem, p in disk_files.items() if stem not in existing]
        removed_from_disk = [rid for rid in existing if rid not in disk_files]

        if missing_in_db:
            rows = []
            for p in missing_in_db:
                try:
                    d = json.loads(p.read_text("utf-8"))
                    rid = str(d["id"])
                    summary = rec_summary(d)
                    rows.append(
                        (
                            rid,
                            int(d.get("t") or 0),
                            str(d.get("date") or ""),
                            str(d.get("kind") or ""),
                            str(d.get("line") or "daily"),
                            str(d.get("audio") or ""),
                            json.dumps(summary, ensure_ascii=False),
                        )
                    )
                except Exception:
                    continue
            if rows:
                con.executemany(
                    "INSERT OR REPLACE INTO recordings(id, t, date, kind, line, audio, summary_json) VALUES (?, ?, ?, ?, ?, ?, ?)",
                    rows,
                )
        if removed_from_disk:
            con.executemany("DELETE FROM recordings WHERE id = ?", [(rid,) for rid in removed_from_disk])
        if missing_in_db or removed_from_disk:
            con.commit()


def _prune_user_recordings(con: sqlite3.Connection, recs_dir: Path, keep_max: int) -> None:
    if keep_max <= 0:
        return
    rows = con.execute(
        "SELECT id, audio FROM recordings WHERE kind != 'baseline' ORDER BY t DESC LIMIT -1 OFFSET ?",
        (keep_max,),
    ).fetchall()
    if not rows:
        return
    for rid, audio_name in rows:
        (recs_dir / (rid + ".json")).unlink(missing_ok=True)
        if audio_name:
            (recs_dir / audio_name).unlink(missing_ok=True)
    con.executemany("DELETE FROM recordings WHERE id = ?", [(rid,) for rid, _ in rows])


def save_recording(
    raw: bytes,
    filename: str | None,
    samples: np.ndarray,
    res: dict,
    text: str,
    kind: str,
    line: str,
    meta: dict,
    engine: str = "local",
    user_id: str | None = None,
    use_audio_fluency: bool = False,
) -> dict:
    recs_dir, _, _, _ = _paths_for(user_id)
    recs_dir.mkdir(parents=True, exist_ok=True)
    rid = time.strftime("%Y%m%d-%H%M%S") + "-" + secrets.token_hex(2)
    suf = Path(filename or "").suffix.lower()
    ext = suf if suf in (".webm", ".m4a", ".ogg", ".wav") else ".webm"
    atomic_write_bytes(recs_dir / (rid + ext), raw)
    words = word_list(res)
    spans = stop_spans(samples) if kind in CURVE_KINDS else []
    base_metrics = (
        fluency_from_audio(samples, text)
        if (use_audio_fluency and not words and text.strip())
        else fluency(words, fallback_text=text)
    )
    d = {
        "id": rid,
        "t": int(time.time() * 1000),
        "date": time.strftime("%Y-%m-%d"),
        "kind": kind,
        "line": line,
        "engine": engine,
        "meta": meta,
        "audio": rid + ext,
        "duration": round(len(samples) / SR, 1),
        "text": text,
        "metrics": {**base_metrics, **(stop_metrics(samples, spans) if kind == "solo" else {})},
        "stuck": [],
        "words": words,
    }
    if kind in CURVE_KINDS and not d["metrics"]["garbled"]:
        d["stuck"] = stuck_points(words, spans)
    atomic_write_text(recs_dir / (rid + ".json"), json.dumps(d, ensure_ascii=False))
    summary = rec_summary(d)
    with _REC_LOCK:
        con = _rec_con(user_id)
        con.execute(
            "INSERT OR REPLACE INTO recordings(id, t, date, kind, line, audio, summary_json) VALUES (?, ?, ?, ?, ?, ?, ?)",
            (rid, d["t"], d["date"], d["kind"], d["line"], d["audio"], json.dumps(summary, ensure_ascii=False)),
        )
        if user_id:
            keep = int(os.environ.get("ECHO_MAX_USER_RECORDINGS") or 150)
            _prune_user_recordings(con, recs_dir, keep)
        con.commit()
    return d


def list_recordings(
    kinds: str = "",
    line: str = "",
    limit: int | None = None,
    offset: int = 0,
    user_id: str | None = None,
) -> list[dict]:
    ks = [k for k in (kinds or "").split(",") if k]
    where, params = [], []
    if ks:
        where.append("kind IN (" + ",".join("?" for _ in ks) + ")")
        params.extend(ks)
    if line:
        where.append("line = ?")
        params.append(line)
    sql = "SELECT summary_json FROM recordings"
    if where:
        sql += " WHERE " + " AND ".join(where)
    sql += " ORDER BY t DESC"
    if limit is not None:
        sql += " LIMIT ? OFFSET ?"
        params.extend([max(0, limit), max(0, offset)])
    with _REC_LOCK:
        con = _rec_con(user_id)
        rows = con.execute(sql, params).fetchall()
    return [json.loads(r[0]) for r in rows]


def rec_path(rid: str, suffix: str, user_id: str | None = None) -> Path:
    if not re.fullmatch(r"[\w-]+", rid):
        raise HTTPException(404, "Could not find this recording.")
    recs_dir, _, _, _ = _paths_for(user_id)
    with _REC_LOCK:
        con = _rec_con(user_id)
        row = con.execute("SELECT audio FROM recordings WHERE id = ?", (rid,)).fetchone()
    if not row:
        raise HTTPException(404, "Could not find this recording.")
    p = recs_dir / (row[0] if suffix == "audio" else rid + ".json")
    if not p.is_file():
        raise HTTPException(404, "Could not find this recording file on disk.")
    return p


# ---------------------------------------------------------------- progress state
BACKUP_KEEP = 30
STATE_KEYS = ("days", "lessons", "srs", "cards", "errs", "shadow", "words", "redo")
STATE_LOCK = threading.Lock()


def state_size(d: dict) -> int:
    """Rough amount of progress in a state across both legacy and Rebirth/English-only data."""
    total = sum(len(d.get(k) or {}) for k in STATE_KEYS)
    total += len((d.get("pron") or {}).get("tests") or [])
    rb = d.get("rb") if isinstance(d.get("rb"), dict) else {}
    total += len(rb.get("log") or [])
    try:
        total += max(0, int(rb.get("n") or 0))
    except (TypeError, ValueError):
        pass
    if rb.get("place"):
        total += 2
    dt = d.get("dict") if isinstance(d.get("dict"), dict) else {}
    total += len(dt.get("sessions") or [])
    if d.get("profile"):
        total += 1
    return total


def state_backup(user_id: str | None = None) -> None:
    """The first save of each day copies the previous progress.json to backups/; the newest 30 days are kept."""
    _, _, state_path, backups_dir = _paths_for(user_id)
    if not state_path.exists():
        return
    backups_dir.mkdir(parents=True, exist_ok=True)
    snap = backups_dir / f"progress-{time.strftime('%Y-%m-%d')}.json"
    if snap.exists():
        return
    atomic_write_bytes(snap, state_path.read_bytes())
    for old in sorted(backups_dir.glob("progress-[0-9]*.json"))[:-BACKUP_KEEP]:
        old.unlink(missing_ok=True)


def read_state(user_id: str | None = None) -> dict:
    _, _, state_path, _ = _paths_for(user_id)
    with STATE_LOCK:
        if not state_path.exists():
            return {}
        try:
            data = json.loads(state_path.read_text("utf-8"))
        except ValueError:
            raise HTTPException(
                500,
                "Your progress file (data/progress.json) is corrupted and could not be read. "
                "Restore a recent copy from data/backups/.",
            )
        if not isinstance(data, dict):
            raise HTTPException(500, "Your progress file (data/progress.json) has an invalid format. Check data/backups/.")
        return data


def write_state(body: dict, user_id: str | None = None) -> None:
    _, _, state_path, backups_dir = _paths_for(user_id)
    with STATE_LOCK:
        try:
            cur = json.loads(state_path.read_text("utf-8")) if state_path.exists() else {}
        except ValueError:
            cur = None  # unreadable: keep it aside instead of overwriting it
            backups_dir.mkdir(parents=True, exist_ok=True)
            state_path.replace(backups_dir / f"progress-unreadable-{int(time.time())}.json")
        if cur and state_size(cur) >= 10 and state_size(body) < state_size(cur) * 0.5:
            reload_key = "⌘R" if sys.platform == "darwin" else "Ctrl+R"
            raise HTTPException(409, f"This save would lose more than half of your progress, so it was refused. Reload the page ({reload_key}).")
        if cur is not None:
            state_backup(user_id)
        atomic_write_text(state_path, json.dumps(body, ensure_ascii=False))


# ---------------------------------------------------------------- Anki export
_CJK_RE = re.compile(r"[\u3400-\u9fff]")


def _clean_cell(s) -> str:
    return re.sub(r"\s+", " ", str(s or "")).strip().replace("\t", " ")


def _en_only(s) -> str:
    t = _clean_cell(s)
    return t if t and not _CJK_RE.search(t) else ""


def anki_rows(srs: dict) -> list[list[str]]:
    """One row per card for Anki's text import: Front, Back, Source, Tags.

    Matches the frontend's cue resolution (`cue` -> `nf.cue` -> English `zh`) and HTML-escapes text fields.
    """
    rows = []
    for v in sorted(srs.values(), key=lambda x: x.get("t", 0)):
        if not isinstance(v, dict):
            continue
        en = _clean_cell(v.get("en"))
        if not en:
            continue
        nf = v.get("nf") if isinstance(v.get("nf"), dict) else {}
        cue = _en_only(v.get("cue")) or _en_only(nf.get("cue")) or _en_only(v.get("zh"))
        en_html = html.escape(en, quote=False)
        cue_html = html.escape(cue, quote=False)
        src_html = html.escape(_clean_cell(v.get("src")), quote=False)
        if v.get("cloze"):
            w = re.escape(str(v["cloze"]))
            cloze_text = re.sub(r"(^|[^A-Za-z])" + w + r"(?![A-Za-z])", r"\1_____", en, count=1)
            front = html.escape(cloze_text, quote=False)
            if cue_html:
                front += f"<br><small>{cue_html}</small>"
            tag = "kaikou::word"
        elif v.get("tpl") and cue_html:
            tpl_html = html.escape(_clean_cell(v["tpl"]), quote=False)
            front = cue_html + f"<br><small>Pattern: {tpl_html}</small>"
            tag = "kaikou::pattern"
        elif v.get("pat") and cue_html:
            frame_html = html.escape(_clean_cell(v.get("frame")), quote=False)
            front = cue_html + (f"<br><small>Pattern: {frame_html}</small>" if frame_html else "")
            tag = "kaikou::pattern"
        elif cue_html:
            front = cue_html
            tag = "kaikou::noun" if nf else "kaikou::chunk"
        else:
            continue
        rows.append([front, en_html, src_html, tag])
    return rows


def export_anki(downloads_dir: Path | None = None, user_id: str | None = None, return_content: bool = False) -> dict:
    """Export the chunk book as a tab-separated file Anki imports directly."""
    state = read_state(user_id=user_id)
    srs = state.get("srs") or {}
    rows = anki_rows(srs)
    if not rows:
        raise HTTPException(400, "No phrase cards to export yet. Cards get an English cue the first time you review them; only those are exported.")
    name = f"Echo-Anki-{time.strftime('%Y%m%d-%H%M%S')}.txt"
    head = "#separator:tab\n#html:true\n#columns:Front\tBack\tSource\tTags\n#tags column:4\n"
    content = head + "\n".join("\t".join(r) for r in rows) + "\n"
    if return_content:
        return {"name": name, "n": len(rows), "skipped": len(srs) - len(rows), "content": content}
    dst_dir = downloads_dir or (Path.home() / "Downloads")
    dst_dir.mkdir(parents=True, exist_ok=True)
    out = dst_dir / name
    atomic_write_text(out, content)
    return {"path": str(out), "name": out.name, "n": len(rows), "skipped": len(srs) - len(rows)}
