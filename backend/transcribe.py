"""Lightweight CLI entry point for background subtitle transcription.

Invoked as `python -m backend.transcribe <rel_path>`. Avoids importing FastAPI, loading recordings,
or spawning worker threads inside every background transcription child process.
"""
from __future__ import annotations

import os
import sys

if sys.platform == "win32":
    os.environ.setdefault("PYTHONUTF8", "1")
    os.environ.setdefault("PYTHONIOENCODING", "utf-8")
    os.environ.setdefault("HF_HUB_DISABLE_SYMLINKS_WARNING", "1")

from backend.whisper_worker import transcribe_file_inproc


def main() -> int:
    if len(sys.argv) != 2:
        print("Usage: python -m backend.transcribe <relative_media_path>", file=sys.stderr)
        return 2
    transcribe_file_inproc(sys.argv[1])
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
