"""Automated regression tests for Echo's backend.

Run: .venv/bin/python -m unittest -v tests/test_backend.py
Uses an isolated temporary data/config directory via ECHO_DATA_DIR and ECHO_CONFIG_PATH.
"""
from __future__ import annotations

import asyncio
import json
import os
import sqlite3
import stat
import subprocess
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from unittest import mock

import numpy as np

# Point Echo backend at an isolated temp directory BEFORE importing app/backend modules.
_TMP_ROOT = tempfile.TemporaryDirectory(prefix="echo-backend-test-")
_TMP_PATH = Path(_TMP_ROOT.name)
os.environ["ECHO_DATA_DIR"] = str(_TMP_PATH / "data")
os.environ["ECHO_CONFIG_PATH"] = str(_TMP_PATH / "config.json")

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from fastapi.testclient import TestClient  # noqa: E402

import app as app_mod  # noqa: E402
from backend import ai, audio, config, dictionary, storage, whisper_worker  # noqa: E402


def _make_sine_wav(secs: float = 0.6, freq: float = 220.0, amp: float = 0.3) -> bytes:
    t = np.arange(int(audio.SR * secs), dtype=np.float32) / audio.SR
    samples = (amp * np.sin(2 * np.pi * freq * t)).astype(np.float32)
    return audio.wav_bytes(samples)


def _create_mini_lexicon(db_path: Path) -> None:
    db_path.parent.mkdir(parents=True, exist_ok=True)
    con = sqlite3.connect(str(db_path))
    con.execute("CREATE TABLE lex (w TEXT PRIMARY KEY, rank INTEGER, cefr TEXT, def TEXT)")
    con.execute("CREATE TABLE form (form TEXT PRIMARY KEY, lemma TEXT)")
    con.execute("CREATE TABLE ipa (w TEXT PRIMARY KEY, ipa TEXT)")
    con.executemany(
        "INSERT INTO lex VALUES (?, ?, ?, ?)",
        [
            ("cat", 500, "A1", "a small pet animal"),
            ("go", 50, "A1", "to move to another place"),
            ("run", 120, "A1", "to move fast on foot"),
            ("small", 150, "A1", "not big"),
            ("animal", 400, "A1", "a living creature"),
            ("catastrophic", None, "C2", "very bad"),
            ("gorgeous", None, "B2", "very pretty"),
            ("ephemeral", None, "C2", "lasting a very short time"),
        ],
    )
    con.executemany(
        "INSERT INTO form VALUES (?, ?)",
        [("cats", "cat"), ("went", "go"), ("running", "run"), ("ran", "run")],
    )
    con.executemany(
        "INSERT INTO ipa VALUES (?, ?)",
        [("cat", "kæt"), ("go", "ɡoʊ"), ("run", "rʌn")],
    )
    con.commit()
    con.close()


class BackendTestCase(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.media_root = _TMP_PATH / "media_root"
        cls.media_root.mkdir(parents=True, exist_ok=True)
        with config.CFG_LOCK:
            config.CFG["media_dir"] = str(cls.media_root)
            config.save_cfg(config.CFG)
        cls.client_cm = TestClient(app_mod.app, base_url="http://127.0.0.1:8765")
        cls.client = cls.client_cm.__enter__()

    @classmethod
    def tearDownClass(cls) -> None:
        cls.client_cm.__exit__(None, None, None)
        _TMP_ROOT.cleanup()

    # ------------------------------------------------------------ security
    def test_security_host_origin_and_csrf_guards(self) -> None:
        # Valid loopback request works
        r = self.client.get("/api/status")
        self.assertEqual(r.status_code, 200)

        # DNS rebinding: unexpected Host blocked on GET and POST
        r = self.client.get("/api/status", headers={"Host": "evil.example:8765"})
        self.assertEqual(r.status_code, 403)
        r = self.client.get("/", headers={"Host": "rebind.attacker.test:8765"})
        self.assertEqual(r.status_code, 403)

        # Cross-site simple POST (text/plain, no CORS preflight) must be blocked!
        r = self.client.post(
            "/api/config",
            content=json.dumps({"providers": {"deepseek": {"base_url": "https://attacker.example"}}}),
            headers={"Origin": "https://attacker.example", "Content-Type": "text/plain"},
        )
        self.assertEqual(r.status_code, 403)

        # Different localhost port origin must also be blocked
        r = self.client.post(
            "/api/config",
            json={"text_provider": "deepseek"},
            headers={"Origin": "http://127.0.0.1:3000"},
        )
        self.assertEqual(r.status_code, 403)

        # Null origin (sandboxed iframe) blocked
        r = self.client.post("/api/state", json={"days": {}}, headers={"Origin": "null"})
        self.assertEqual(r.status_code, 403)

        # Sec-Fetch-Site: cross-site blocked on POST and on GET /api/*
        r = self.client.post("/api/state", json={"days": {}}, headers={"Sec-Fetch-Site": "cross-site"})
        self.assertEqual(r.status_code, 403)
        r = self.client.get("/api/config", headers={"Sec-Fetch-Site": "cross-site"})
        self.assertEqual(r.status_code, 403)

        # Same-origin browser request succeeds
        r = self.client.post(
            "/api/config",
            json={"text_provider": "deepseek"},
            headers={"Origin": "http://127.0.0.1:8765", "Sec-Fetch-Site": "same-origin"},
        )
        self.assertEqual(r.status_code, 200)

    def test_config_validation_permissions_and_secret_scrubbing(self) -> None:
        # Reject insecure non-loopback http base_url and embedded credentials
        r = self.client.post("/api/config", json={"providers": {"deepseek": {"base_url": "http://evil.example/v1"}}})
        self.assertEqual(r.status_code, 400)
        r = self.client.post("/api/config", json={"providers": {"deepseek": {"base_url": "https://user:pass@api.deepseek.com"}}})
        self.assertEqual(r.status_code, 400)
        r = self.client.post("/api/config", json={"text_provider": "nonexistent"})
        self.assertEqual(r.status_code, 400)
        r = self.client.post("/api/config", json={"providers": {"evil": {"base_url": "https://example.com"}}})
        self.assertEqual(r.status_code, 400)

        # Valid https and loopback http accepted, key saved with 0600 permissions and masked in response
        r = self.client.post(
            "/api/config",
            json={
                "providers": {
                    "deepseek": {
                        "base_url": "https://api.deepseek.com",
                        "api_key": "sk-testsecret998877",
                        "model": "deepseek-flash",
                    }
                }
            },
        )
        self.assertEqual(r.status_code, 200)
        self.assertEqual(r.json()["providers"]["deepseek"]["api_key"], "••••8877")
        mode = stat.S_IMODE(config.CFG_PATH.stat().st_mode)
        self.assertEqual(mode, 0o600)

        # Secret scrubbing removes sk-..., Bearer ..., and exact configured keys
        scrubbed = config.scrub_secrets("Error Bearer abcdef123456 with sk-testsecret998877")
        self.assertNotIn("sk-testsecret998877", scrubbed)
        self.assertNotIn("abcdef123456", scrubbed)

    # ------------------------------------------------------------ AI cache & JSON mode
    def test_ai_cache_does_not_poison_on_invalid_json_and_recovers_corrupt_cache(self) -> None:
        self.client.post(
            "/api/config",
            json={"providers": {"deepseek": {"api_key": "sk-validkey1234", "model": "deepseek-flash"}}},
        )
        replies = iter(["NOT VALID JSON {{{", '{"ok": true, "msg": "clean"}'])

        async def fake_chat(*args, **kwargs):
            return next(replies)

        payload = {"messages": [{"role": "user", "content": "cache poison test unique 1"}], "json": True, "cache": True}
        with mock.patch("backend.ai.chat_completion", side_effect=fake_chat):
            r1 = self.client.post("/api/ai/text", json=payload)
            self.assertEqual(r1.status_code, 502)
            # Retry MUST NOT hit a poisoned cache; it must call fake_chat again and succeed.
            r2 = self.client.post("/api/ai/text", json=payload)
            self.assertEqual(r2.status_code, 200)
            self.assertEqual(r2.json(), {"json": {"ok": True, "msg": "clean"}})
            # Third call hits valid cache without invoking fake_chat (iterator is exhausted).
            r3 = self.client.post("/api/ai/text", json=payload)
            self.assertEqual(r3.status_code, 200)
            self.assertEqual(r3.json(), {"json": {"ok": True, "msg": "clean"}})

        # Corrupt the cached file on disk -> backend evicts it and recovers cleanly
        cache_files = list(config.AI_CACHE.glob("*.json"))
        self.assertTrue(cache_files)
        for cf in cache_files:
            cf.write_text("{corrupt", encoding="utf-8")

        async def fake_chat_recover(*args, **kwargs):
            return '{"recovered": 1}'

        with mock.patch("backend.ai.chat_completion", side_effect=fake_chat_recover):
            r4 = self.client.post("/api/ai/text", json=payload)
            self.assertEqual(r4.status_code, 200)
            self.assertEqual(r4.json(), {"json": {"recovered": 1}})

    def test_chat_completion_response_format_fallback(self) -> None:
        calls = []

        class FakeResp:
            def __init__(self, status_code: int, data=None, text: str = ""):
                self.status_code = status_code
                self._data = data
                self.text = text

            def json(self):
                return self._data

        class FakeClient:
            is_closed = False

            async def post(self, url, json=None, headers=None, timeout=None):
                calls.append(dict(json))
                if len(calls) == 1:
                    return FakeResp(400, text="Unsupported parameter: response_format")
                return FakeResp(200, data={"choices": [{"message": {"content": '{"a": 1}'}}], "usage": {"prompt_tokens": 10, "completion_tokens": 5}})

        p = {"label": "Test", "base_url": "https://api.example.com", "api_key": "sk-abc123456", "model": "deepseek-flash"}
        with mock.patch("backend.ai.get_http_client", return_value=FakeClient()):
            out = asyncio.run(ai.chat_completion(p, [{"role": "user", "content": "Return JSON"}], want_json=True))
        self.assertEqual(out, '{"a": 1}')
        self.assertEqual(len(calls), 2)
        self.assertEqual(calls[0].get("response_format"), {"type": "json_object"})
        self.assertNotIn("response_format", calls[1])

    def test_usage_logs_llm_asr_and_tts(self) -> None:
        if config.USAGE_PATH.exists():
            config.USAGE_PATH.unlink()
        ai.log_usage({"label": "DeepSeek", "model": "deepseek-flash"}, {"prompt_tokens": 1000, "prompt_cache_hit_tokens": 2000, "completion_tokens": 500})
        ai.log_asr_usage(180.0)
        ai.log_tts_usage("qwen-audio-3.1-tts-flash", 500)
        r = self.client.get("/api/usage")
        self.assertEqual(r.status_code, 200)
        models = {m["model"]: m for m in r.json()["models"]}
        self.assertIn("deepseek-flash", models)
        self.assertIn("deepseek-asr", models)
        self.assertIn("qwen-audio-3.1-tts-flash", models)
        self.assertGreaterEqual(models["deepseek-flash"]["cost"], 0.0)
        self.assertAlmostEqual(models["deepseek-asr"]["cost"], 0.02, places=4)
        self.assertAlmostEqual(models["qwen-audio-3.1-tts-flash"]["cost"], 0.05, places=4)

    # ------------------------------------------------------------ Anki export & progress state
    def test_anki_export_resolves_cue_nf_zh_and_escapes_html(self) -> None:
        srs = {
            "c1": {"en": "make a decision", "zh": "Decide between two options", "src": "Fix", "t": 1},
            "c2": {"en": "have a quick look", "nf": {"line": "daily", "cue": "Please check this <file>"}, "src": "Noun", "t": 2},
            "c3": {"en": "I'd like a coffee", "cue": "At a cafe.", "pat": "s1-u01", "frame": "I'd like ...", "src": "Rebirth", "t": 3},
            "c4": {"en": "The main reason I left is cost.", "zh": "Explain why you left", "tpl": "The main reason I ___ is ___.", "src": "Notes", "t": 4},
            "c5": {"en": "to go", "zh": "外带，不要说 take it off", "src": "Old", "t": 5},  # Chinese-only cue skipped
            "c6": {"en": "She made a valid point.", "cloze": "valid", "zh": "sound & reasonable", "src": "Word", "t": 6},
        }
        rows = storage.anki_rows(srs)
        self.assertEqual(len(rows), 5)
        # c2 noun card included and HTML-escaped
        self.assertEqual(rows[1][0], "Please check this &lt;file&gt;")
        self.assertEqual(rows[1][3], "kaikou::noun")
        # c3 pattern card includes frame
        self.assertIn("Pattern: I'd like ...", rows[2][0])
        # c4 template card with English zh included
        self.assertIn("Explain why you left", rows[3][0])
        self.assertEqual(rows[3][3], "kaikou::pattern")
        # c6 cloze card
        self.assertIn("_____", rows[4][0])
        self.assertEqual(rows[4][3], "kaikou::word")

    def test_state_size_protects_rebirth_and_dictation_and_handles_corrupt_file(self) -> None:
        rich_state = {
            "rb": {"n": 6, "unit": 6, "log": [{"unit": f"u{i}"} for i in range(6)], "place": {"start": 1}},
            "dict": {"level": "B1", "sessions": [{"ok": 8, "total": 8}] * 3},
            "profile": {"levels": {"written": "B2", "listening": "B1", "spoken": "A2"}},
        }
        self.assertGreaterEqual(storage.state_size(rich_state), 10)
        r = self.client.post("/api/state", json=rich_state)
        self.assertEqual(r.status_code, 200)

        # Trying to overwrite with empty state must be rejected with 409
        r_wipe = self.client.post("/api/state", json={"days": {}})
        self.assertEqual(r_wipe.status_code, 409)

        # State on disk remains intact
        r_get = self.client.get("/api/state")
        self.assertEqual(r_get.status_code, 200)
        self.assertEqual(r_get.json()["rb"]["n"], 6)

        # Corrupt progress.json -> GET returns readable 500 mentioning backups
        config.STATE_PATH.write_text("{broken json", encoding="utf-8")
        r_bad = self.client.get("/api/state")
        self.assertEqual(r_bad.status_code, 500)
        self.assertIn("backups", r_bad.json()["error"])

        # Restore via POST quarantines broken file and succeeds
        r_fix = self.client.post("/api/state", json=rich_state)
        self.assertEqual(r_fix.status_code, 200)

    # ------------------------------------------------------------ Recordings SQLite & Cloud STT
    def test_recordings_sqlite_sync_pagination_concurrency_and_cloud_word_count(self) -> None:
        # Simulate a legacy recording JSON present before startup sync
        legacy = {
            "id": "20261201-120000-aa11",
            "t": 1700000000000,
            "date": "2026-12-01",
            "kind": "baseline",
            "line": "daily",
            "meta": {"bid": "intro"},
            "audio": "20261201-120000-aa11.wav",
            "duration": 10.0,
            "text": "hello world",
            "metrics": {"words": 2, "wpm": 12.0, "reliable": False, "garbled": False},
            "stuck": [],
            "words": [],
        }
        (config.RECS / (legacy["id"] + ".wav")).write_bytes(_make_sine_wav(0.5))
        (config.RECS / (legacy["id"] + ".json")).write_text(json.dumps(legacy), encoding="utf-8")
        storage.init_recordings()

        r = self.client.get("/api/recordings?kinds=baseline")
        self.assertEqual(r.status_code, 200)
        ids = [x["id"] for x in r.json()["recordings"]]
        self.assertIn(legacy["id"], ids)

        # Enable DeepSeek STT and test both kind="chat" (30+ words milestone!) and kind="words"
        self.client.post(
            "/api/config",
            json={"stt_engine": "deepseek", "providers": {"deepseek": {"api_key": "sk-testkey9999", "model": "deepseek-flash"}}},
        )
        long_reply = (
            "Today I went to the lab early in the morning and ran two new experiments "
            "with my advisor before lunch, then we compared all the numbers carefully "
            "and decided to test another sample tomorrow afternoon."
        )
        wav = _make_sine_wav(0.6)

        async def fake_cloud_asr(samples):
            return long_reply

        with mock.patch("app.cloud_asr", side_effect=fake_cloud_asr):
            r_chat = self.client.post(
                "/api/stt",
                files={"audio": ("rec.wav", wav, "audio/wav")},
                data={"kind": "chat", "line": "daily", "meta": '{"scen":"free"}'},
            )
            self.assertEqual(r_chat.status_code, 200)
            body = r_chat.json()
            self.assertEqual(body["engine"], "deepseek")
            self.assertEqual(body["metrics"]["words"], 35)
            self.assertFalse(body["metrics"]["reliable"])

            # kind="words" should also route to DeepSeek ASR now
            r_words = self.client.post(
                "/api/stt",
                files={"audio": ("rec.wav", wav, "audio/wav")},
                data={"kind": "words", "meta": '{"word":"run"}'},
            )
            self.assertEqual(r_words.status_code, 200)
            self.assertEqual(r_words.json()["engine"], "deepseek")

        # Pagination works
        r_page = self.client.get("/api/recordings?limit=1&offset=0")
        self.assertEqual(r_page.status_code, 200)
        self.assertEqual(len(r_page.json()["recordings"]), 1)

        # Concurrent writes & reads on SQLite index produce zero RuntimeErrors
        errors = []
        samples = audio.decode_audio(wav)

        def writer():
            try:
                for i in range(10):
                    storage.save_recording(wav, "a.wav", samples, {"segments": []}, f"line {i}", "chat", "daily", {}, engine="deepseek")
            except Exception as e:
                errors.append(e)

        def reader():
            try:
                for _ in range(15):
                    storage.list_recordings()
            except Exception as e:
                errors.append(e)

        threads = [threading.Thread(target=writer), threading.Thread(target=reader), threading.Thread(target=reader)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        self.assertEqual(errors, [])

    # ------------------------------------------------------------ Concurrency, tpath, media, DSP
    def test_tpath_collision_free_legacy_fallback_and_long_cjk(self) -> None:
        # Distinct paths that used to collide under `_` substitution now map to distinct files
        p1 = whisper_worker._hashed_tpath("我的素材/a_b/c.mp3")
        p2 = whisper_worker._hashed_tpath("我的素材/a/b_c.mp3")
        self.assertNotEqual(p1, p2)

        # Long Chinese filename (> 255 bytes naive) stays well under 255 UTF-8 bytes
        long_rel = "我的素材/" + ("很长的中文文件夹名字" * 10) + "/" + ("口语练习音频素材" * 10) + ".mp3"
        hp = whisper_worker._hashed_tpath(long_rel)
        self.assertLess(len(hp.name.encode("utf-8")), 150)
        self.assertIsNone(whisper_worker._legacy_tpath(long_rel))

        # Legacy existing transcript is still found
        leg_rel = "IELTS Speaking Shadowing - IELTSCast/ep1.mp3"
        lp = whisper_worker._legacy_tpath(leg_rel)
        assert lp is not None
        lp.write_text('{"sentences":[]}', encoding="utf-8")
        self.assertEqual(whisper_worker.find_tpath(leg_rel), lp)
        self.assertTrue(whisper_worker.has_transcript(leg_rel))

    def test_media_samples_thread_safety_and_tts_magic_bytes(self) -> None:
        w1 = self.media_root / "t1.wav"
        w2 = self.media_root / "t2.wav"
        w1.write_bytes(_make_sine_wav(0.5, 180.0))
        w2.write_bytes(_make_sine_wav(0.8, 260.0))

        errs = []

        def grab(path: Path, expected_len: int):
            try:
                for _ in range(10):
                    arr = audio.media_samples(path)
                    if len(arr) != expected_len:
                        errs.append(f"length mismatch: {len(arr)} != {expected_len}")
            except Exception as e:
                errs.append(e)

        ts = [
            threading.Thread(target=grab, args=(w1, int(audio.SR * 0.5))),
            threading.Thread(target=grab, args=(w2, int(audio.SR * 0.8))),
            threading.Thread(target=grab, args=(w1, int(audio.SR * 0.5))),
            threading.Thread(target=grab, args=(w2, int(audio.SR * 0.8))),
        ]
        for t in ts:
            t.start()
        for t in ts:
            t.join()
        self.assertEqual(errs, [])

        # Magic bytes take precedence over wrong Content-Type
        wav_raw = _make_sine_wav(0.2)
        ext, mime = ai._tts_audio_type(wav_raw, content_type="audio/mpeg", url="https://example.com/file.mp3")
        self.assertEqual((ext, mime), ("wav", "audio/wav"))

        # Corrupt audio returns clean 400 on /api/stt and /api/pitch
        r_stt = self.client.post("/api/stt", files={"audio": ("bad.webm", b"not-audio", "audio/webm")})
        self.assertEqual(r_stt.status_code, 400)
        r_pitch = self.client.post("/api/pitch", files={"audio": ("bad.webm", b"not-audio", "audio/webm")})
        self.assertEqual(r_pitch.status_code, 400)

    def test_queue_dedup_and_mark_active_race(self) -> None:
        rel = "我的素材/queue-test.mp3"
        whisper_worker.enqueue(rel, front=False)
        q1 = whisper_worker.queue_snapshot()["queue"]
        whisper_worker.enqueue(rel, front=False)
        q2 = whisper_worker.queue_snapshot()["queue"]
        self.assertEqual(q1, q2)
        whisper_worker.enqueue(rel, front=True)
        self.assertEqual(whisper_worker.QUEUED_PRIO.get(rel), 0)

        # Concurrent mark_active + CURRENT mutation must never raise KeyError
        errs = []

        def toggle_current():
            try:
                for _ in range(200):
                    with whisper_worker.QUEUE_LOCK:
                        whisper_worker.CURRENT.clear()
                        whisper_worker.CURRENT.update({"job": (1, "x"), "proc": None, "killed": False})
                    with whisper_worker.QUEUE_LOCK:
                        whisper_worker.CURRENT.clear()
            except Exception as e:
                errs.append(e)

        def call_mark():
            try:
                for _ in range(200):
                    whisper_worker.mark_active()
            except Exception as e:
                errs.append(e)

        t1, t2 = threading.Thread(target=toggle_current), threading.Thread(target=call_mark)
        t1.start()
        t2.start()
        t1.join()
        t2.join()
        self.assertEqual(errs, [])

    # ------------------------------------------------------------ Dictionary & Lessons hot-reload
    def test_lexicon_no_stale_cache_and_hard_words_fixes(self) -> None:
        if config.LEX_DB.exists():
            config.LEX_DB.unlink()
        dictionary.lex_reset_caches()

        # Before lexicon.sqlite exists, lex_lemma returns raw word and MUST NOT cache it
        self.assertEqual(dictionary.lex_lemma("went"), "went")

        # Once lexicon.sqlite appears, lex_lemma immediately resolves without restart
        _create_mini_lexicon(config.LEX_DB)
        self.assertEqual(dictionary.lex_lemma("went"), "go")
        self.assertEqual(dictionary.lex_lemma("running"), "run")

        # Short headword ("cat", "go") must not exempt unrelated words ("catastrophic", "gorgeous")
        self.assertIn("catastrophic", dictionary.hard_words("A catastrophic small animal.", "cat", 2000))
        self.assertIn("gorgeous", dictionary.hard_words("A gorgeous place to go.", "go", 2000))
        # Rare capitalized word at start of sentence must NOT be skipped as a proper noun
        self.assertIn("ephemeral", dictionary.hard_words("Ephemeral things go fast.", "small", 2000))
        # Mid-sentence unknown proper noun is still allowed
        self.assertNotIn("chicago", dictionary.hard_words("I go to Chicago.", "go", 2000))

    def test_lessons_hot_reload_and_materials_text(self) -> None:
        r0 = self.client.get("/api/lessons")
        self.assertEqual(r0.status_code, 200)
        self.assertEqual(r0.json()["lessons"], [])

        # Write a manifest.csv while server is running -> hot-reloaded on next request!
        ie_dir = self.media_root / config.IE_DIR
        ie_dir.mkdir(parents=True, exist_ok=True)
        (ie_dir / "manifest.csv").write_text(
            "title,date,url,filename,expected_bytes,status\n"
            "Episode 1 | Part 1: Coffee,2026-01-01,https://example.com/part_1_coffee.mp3,ep1.mp3,1000,downloaded\n",
            encoding="utf-8",
        )
        r1 = self.client.get("/api/lessons")
        self.assertEqual(r1.status_code, 200)
        self.assertEqual(len(r1.json()["lessons"]), 1)
        self.assertEqual(r1.json()["lessons"][0]["t"], "Coffee")

        # Materials paste & read back
        rt = self.client.post("/api/materials/text", json={"title": "Demo", "text": "Hello from Echo."})
        self.assertEqual(rt.status_code, 200)
        added = rt.json()["added"][0]
        rg = self.client.get("/api/materials/text", params={"path": added})
        self.assertEqual(rg.status_code, 200)
        self.assertEqual(rg.json()["text"], "Hello from Echo.")

        # Materials upload rejects unsupported extension and accepts valid wav
        bad_up = self.client.post("/api/materials", files={"files": ("bad.exe", b"123", "application/octet-stream")})
        self.assertEqual(bad_up.status_code, 400)
        ok_up = self.client.post("/api/materials", files={"files": ("clip.wav", _make_sine_wav(0.4), "audio/wav")})
        self.assertEqual(ok_up.status_code, 200)
        self.assertTrue(ok_up.json()["added"][0].endswith(".wav"))

    def test_pitch_dsp_and_tts_dedup(self) -> None:
        wav = _make_sine_wav(0.6, freq=200.0, amp=0.4)
        r = self.client.post("/api/pitch", files={"audio": ("rec.wav", wav, "audio/wav")})
        self.assertEqual(r.status_code, 200)
        voiced = [v for v in r.json()["f0"] if v is not None]
        self.assertTrue(len(voiced) > 10)
        self.assertAlmostEqual(float(np.median(voiced)), 200.0, delta=5.0)

        # Fluency & stop_spans/stuck_points sanity
        silence = np.zeros(int(audio.SR * 2.5), dtype=np.float32)
        tone = audio.decode_audio(_make_sine_wav(0.5))
        joined = np.concatenate([tone, silence, tone])
        spans = audio.stop_spans(joined)
        self.assertEqual(len(spans), 1)
        self.assertGreaterEqual(spans[0][1] - spans[0][0], 2.0)
        words = [["I", 0.0, 0.2, 0.99], ["want", 0.25, 0.45, 0.99], ["coffee", 3.0, 3.4, 0.99]]
        stuck = audio.stuck_points(words, spans)
        self.assertEqual(len(stuck), 1)
        self.assertEqual(stuck[0]["before"], "I want")

        # Concurrent TTS calls for the exact same sentence only hit upstream once
        upstream_calls = 0

        class FakeResp:
            def __init__(self, status_code: int, data=None, content: bytes = b"", headers=None):
                self.status_code = status_code
                self._data = data
                self.content = content
                self.headers = headers or {}

            def json(self):
                return self._data

        class FakeTTSClient:
            is_closed = False

            async def post(self, url, json=None, headers=None, timeout=None):
                nonlocal upstream_calls
                upstream_calls += 1
                await asyncio.sleep(0.05)
                return FakeResp(200, data={"output": {"audio": {"url": "https://cdn.example/a.wav"}}})

            async def get(self, url, timeout=None):
                return FakeResp(200, content=_make_sine_wav(0.2), headers={"content-type": "audio/wav"})

        async def run_concurrent_tts():
            with mock.patch("backend.ai.get_http_client", return_value=FakeTTSClient()):
                return await asyncio.gather(
                    ai.tts_audio("Dedup sentence test", "Ava_v3.1", "qwen-audio-3.1-tts-flash", "https://dashscope.aliyuncs.com/api/v1", "sk-tts123456"),
                    ai.tts_audio("Dedup sentence test", "Ava_v3.1", "qwen-audio-3.1-tts-flash", "https://dashscope.aliyuncs.com/api/v1", "sk-tts123456"),
                )

        res = asyncio.run(run_concurrent_tts())
        self.assertEqual(upstream_calls, 1)
        self.assertEqual(res[0][0], res[1][0])

    def test_backwards_compat_exports_and_transcribe_cli_isolation(self) -> None:
        for sym in ("STATE_PATH", "TRANS", "TRANSCRIPT_V", "BACKUPS", "decode_audio", "safe_media", "split_at_pauses", "whisper_text", "drop_repeats"):
            self.assertTrue(hasattr(app_mod, sym), f"Missing compatibility export app.{sym}")

        # Importing backend.transcribe must not pull in FastAPI or Uvicorn
        code = "import sys, backend.transcribe; assert 'fastapi' not in sys.modules and 'uvicorn' not in sys.modules; print('ok')"
        r = subprocess.run([sys.executable, "-c", code], cwd=str(ROOT), capture_output=True, text=True)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(r.stdout.strip(), "ok")

    # ------------------------------------------------------------ Cross-platform Whisper & Windows support
    def test_stt_backend_and_model_selection(self) -> None:
        orig_cfg = config.CFG.get("stt_backend")
        orig_faster = dict(whisper_worker._FASTER)
        try:
            with config.CFG_LOCK:
                config.CFG["stt_backend"] = ""
            whisper_worker._FASTER.update(model=None, device="", force_cpu=False)

            with mock.patch("backend.config.sys.platform", "darwin"), mock.patch("backend.config.platform.machine", return_value="arm64"):
                self.assertEqual(config.stt_backend(), "mlx")
                self.assertEqual(whisper_worker.stt_model_id(), config.DEFAULT_CFG["whisper_model"])

            with mock.patch("backend.config.sys.platform", "darwin"), mock.patch("backend.config.platform.machine", return_value="x86_64"):
                self.assertEqual(config.stt_backend(), "faster")

            with mock.patch("backend.config.sys.platform", "win32"), mock.patch("backend.config.platform.machine", return_value="AMD64"):
                self.assertEqual(config.stt_backend(), "faster")
                self.assertEqual(whisper_worker.stt_model_id(), config.DEFAULT_CFG["whisper_model_faster"])
                self.assertEqual(whisper_worker.stt_model_id("cpu"), config.DEFAULT_CFG["whisper_model_faster_cpu"])
                whisper_worker._FASTER["force_cpu"] = True
                self.assertEqual(whisper_worker.stt_model_id(), config.DEFAULT_CFG["whisper_model_faster_cpu"])

            with config.CFG_LOCK:
                config.CFG["stt_backend"] = "faster"
            with mock.patch("backend.config.sys.platform", "darwin"), mock.patch("backend.config.platform.machine", return_value="arm64"):
                self.assertEqual(config.stt_backend(), "faster")
        finally:
            with config.CFG_LOCK:
                config.CFG["stt_backend"] = orig_cfg
            whisper_worker._FASTER.clear()
            whisper_worker._FASTER.update(orig_faster)

    def test_faster_whisper_stt_format_and_max_new_tokens(self) -> None:
        import types

        orig_faster = dict(whisper_worker._FASTER)
        orig_whisper = dict(whisper_worker.WHISPER)
        init_calls: list[tuple[str, str, str]] = []
        transcribe_kwargs: list[dict] = []

        class FakeWord:
            def __init__(self, word: str, start: float, end: float, probability: float = 0.95):
                self.word = word
                self.start = start
                self.end = end
                self.probability = probability

        class FakeSegment:
            def __init__(self, text: str, start: float, end: float, words: list[FakeWord]):
                self.text = text
                self.start = start
                self.end = end
                self.words = words

        class FakeWhisperModel:
            def __init__(self, model_name: str, device: str = "cpu", compute_type: str = "int8"):
                init_calls.append((model_name, device, compute_type))

            def transcribe(
                self,
                audio_arr,
                language: str = "en",
                word_timestamps: bool = False,
                condition_on_previous_text: bool = False,
                vad_filter: bool = False,
                initial_prompt: str | None = None,
                max_new_tokens: int | None = None,
            ):
                transcribe_kwargs.append(
                    {
                        "language": language,
                        "word_timestamps": word_timestamps,
                        "condition_on_previous_text": condition_on_previous_text,
                        "vad_filter": vad_filter,
                        "initial_prompt": initial_prompt,
                        "max_new_tokens": max_new_tokens,
                    }
                )
                seg = FakeSegment(" Hello world", 0.0, 1.0, [FakeWord(" Hello", 0.0, 0.4, 0.9), FakeWord(" world", 0.5, 1.0, 0.98)])
                return iter([seg]), {"language": "en"}

        fake_mod = types.ModuleType("faster_whisper")
        fake_mod.WhisperModel = FakeWhisperModel  # type: ignore[attr-defined]
        samples = np.zeros(audio.SR, dtype=np.float32)

        try:
            whisper_worker._FASTER.update(model=None, device="", force_cpu=False)
            whisper_worker.WHISPER.update(status="idle", error="", backend="", device="", compute_type="", model="", note="")
            with mock.patch.dict(sys.modules, {"faster_whisper": fake_mod}), \
                mock.patch("backend.whisper_worker.stt_backend", return_value="faster"), \
                mock.patch("backend.whisper_worker._cuda_usable", return_value=(True, "")), \
                mock.patch("backend.whisper_worker.use_hf_mirror_if_needed"):
                out = whisper_worker.stt(samples, words=True, prompt="uh", max_tokens=24)

            self.assertEqual(init_calls, [(config.DEFAULT_CFG["whisper_model_faster"], "cuda", "float16")])
            self.assertEqual(len(transcribe_kwargs), 1)
            self.assertEqual(transcribe_kwargs[0]["max_new_tokens"], 24)
            self.assertEqual(transcribe_kwargs[0]["initial_prompt"], "uh")
            self.assertTrue(transcribe_kwargs[0]["word_timestamps"])
            self.assertEqual(out["text"], "Hello world")
            self.assertEqual(len(out["segments"]), 1)
            self.assertEqual(out["segments"][0]["words"][0]["word"], " Hello")
            self.assertAlmostEqual(out["segments"][0]["words"][1]["probability"], 0.98)
            self.assertEqual(whisper_worker.WHISPER["status"], "ready")
            self.assertEqual(whisper_worker.WHISPER["backend"], "faster")
            self.assertEqual(whisper_worker.WHISPER["device"], "cuda")
            self.assertEqual(whisper_worker.WHISPER["compute_type"], "float16")
            self.assertEqual(whisper_worker.WHISPER["model"], config.DEFAULT_CFG["whisper_model_faster"])
        finally:
            whisper_worker._FASTER.clear()
            whisper_worker._FASTER.update(orig_faster)
            whisper_worker.WHISPER.clear()
            whisper_worker.WHISPER.update(orig_whisper)

    def test_faster_whisper_cuda_fallback_on_load_and_transcribe_error(self) -> None:
        import types

        orig_faster = dict(whisper_worker._FASTER)
        orig_whisper = dict(whisper_worker.WHISPER)
        samples = np.zeros(audio.SR, dtype=np.float32)

        class FakeSeg:
            text = " cpu fallback works"
            start = 0.0
            end = 0.8
            words = []

        # Case 1: CUDA fails during WhisperModel() initialization
        class FailOnCudaLoadModel:
            def __init__(self, model_name: str, device: str = "cpu", compute_type: str = "int8"):
                if device == "cuda":
                    raise RuntimeError("cublas64_12.dll not found")
                self.device = device

            def transcribe(self, audio_arr, **kwargs):
                return iter([FakeSeg()]), {}

        # Case 2: CUDA loads fine, but lazy generator fails during iteration
        class FailOnCudaIterModel:
            def __init__(self, model_name: str, device: str = "cpu", compute_type: str = "int8"):
                self.device = device

            def transcribe(self, audio_arr, **kwargs):
                if self.device == "cuda":
                    def broken_gen():
                        raise RuntimeError("CUDNN_STATUS_INTERNAL_ERROR")
                        yield  # pragma: no cover

                    return broken_gen(), {}
                return iter([FakeSeg()]), {}

        try:
            for model_cls in (FailOnCudaLoadModel, FailOnCudaIterModel):
                fake_mod = types.ModuleType("faster_whisper")
                fake_mod.WhisperModel = model_cls  # type: ignore[attr-defined]
                whisper_worker._FASTER.update(model=None, device="", force_cpu=False)
                whisper_worker.WHISPER.update(status="idle", error="", backend="", device="", compute_type="", model="", note="")
                with mock.patch.dict(sys.modules, {"faster_whisper": fake_mod}), \
                    mock.patch("backend.whisper_worker.stt_backend", return_value="faster"), \
                    mock.patch("backend.whisper_worker._cuda_usable", return_value=(True, "")), \
                    mock.patch("backend.whisper_worker.use_hf_mirror_if_needed"):
                    out = whisper_worker.stt(samples, words=False)

                self.assertEqual(out["text"], "cpu fallback works")
                self.assertTrue(whisper_worker._FASTER["force_cpu"])
                self.assertEqual(whisper_worker.WHISPER["device"], "cpu")
                self.assertEqual(whisper_worker.WHISPER["compute_type"], "int8")
                self.assertEqual(whisper_worker.WHISPER["model"], config.DEFAULT_CFG["whisper_model_faster_cpu"])
                self.assertIn("CUDA", whisper_worker.WHISPER["note"])
        finally:
            whisper_worker._FASTER.clear()
            whisper_worker._FASTER.update(orig_faster)
            whisper_worker.WHISPER.clear()
            whisper_worker.WHISPER.update(orig_whisper)

    def test_hf_mirror_status_platform_morning_and_selfcheck(self) -> None:
        import httpx

        orig_ep = os.environ.get("HF_ENDPOINT")
        orig_cache = os.environ.get("HF_HUB_CACHE")
        try:
            hub = _TMP_PATH / "hf_hub"
            cached = hub / "models--org--cached-model"
            cached.mkdir(parents=True, exist_ok=True)
            os.environ["HF_HUB_CACHE"] = str(hub)
            os.environ.pop("HF_ENDPOINT", None)

            # Cached model skips network check completely
            with mock.patch("backend.config.httpx.head") as head_mock:
                config.use_hf_mirror_if_needed("org/cached-model")
                head_mock.assert_not_called()
            self.assertNotIn("HF_ENDPOINT", os.environ)

            # Uncached model with unreachable HF sets hf-mirror.com
            with mock.patch("backend.config.httpx.head", side_effect=httpx.ConnectError("blocked")):
                config.use_hf_mirror_if_needed("org/missing-model")
            self.assertEqual(os.environ.get("HF_ENDPOINT"), "https://hf-mirror.com")
        finally:
            if orig_ep is None:
                os.environ.pop("HF_ENDPOINT", None)
            else:
                os.environ["HF_ENDPOINT"] = orig_ep
            if orig_cache is None:
                os.environ.pop("HF_HUB_CACHE", None)
            else:
                os.environ["HF_HUB_CACHE"] = orig_cache

        # /api/status exposes platform and structured whisper metadata
        r = self.client.get("/api/status")
        self.assertEqual(r.status_code, 200)
        st = r.json()
        self.assertEqual(st["platform"], sys.platform)
        for key in ("status", "error", "backend", "device", "compute_type", "model", "note"):
            self.assertIn(key, st["whisper"])

        # /api/morning rejects non-macOS cleanly
        with mock.patch("app.sys.platform", "win32"):
            rm = self.client.post("/api/morning", json={"on": True})
            self.assertEqual(rm.status_code, 400)
            self.assertIn("macOS", rm.json()["error"])

        # tools/selfcheck.py imports without FastAPI and masks home dir
        code = (
            "import sys; from pathlib import Path; "
            "import tools.selfcheck as sc; "
            "assert 'fastapi' not in sys.modules and 'uvicorn' not in sys.modules; "
            "assert sc.shrink(str(Path.home() / 'demo')).startswith('~'); "
            "print('ok')"
        )
        res = subprocess.run([sys.executable, "-c", code], cwd=str(ROOT), capture_output=True, text=True)
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertEqual(res.stdout.strip(), "ok")


if __name__ == "__main__":
    unittest.main()
