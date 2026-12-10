"""Automated tests for Echo Cloud mode (accounts, multi-user isolation, quotas, billing/Alipay slot).

Run: .venv/bin/python -m unittest -v tests/test_cloud.py
"""
from __future__ import annotations

import hashlib
import hmac
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import numpy as np

_TMP_ROOT = tempfile.TemporaryDirectory(prefix="echo-cloud-test-")
_TMP_PATH = Path(_TMP_ROOT.name)
os.environ["ECHO_CLOUD"] = "1"
os.environ["ECHO_ALLOWED_HOSTS"] = "echo.ch12d.ccwu.cc"
os.environ["ECHO_DATA_DIR"] = str(_TMP_PATH / "data")
os.environ["ECHO_CONFIG_PATH"] = str(_TMP_PATH / "config.json")
os.environ["ECHO_DEEPSEEK_API_KEY"] = "sk-cloud-secret-9999"
os.environ["ECHO_OMNI_API_KEY"] = "sk-omni-secret-8888"
os.environ["ECHO_TTS_ON"] = "1"
os.environ["ECHO_PAYMENT_WEBHOOK_SECRET"] = "whsec_test_123456"
os.environ["ECHO_FREE_AI_DAILY"] = "3"
os.environ["ECHO_FREE_STT_DAILY"] = "3"

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from fastapi.testclient import TestClient  # noqa: E402

import app as app_mod  # noqa: E402
from backend import accounts, audio  # noqa: E402


def _make_speech_wav(secs: float = 12.0, amp: float = 0.25) -> bytes:
    """Synthetic speech-like wav with short voiced bursts and 0.4s pauses."""
    n = int(audio.SR * secs)
    t = np.arange(n, dtype=np.float32) / audio.SR
    sig = (amp * np.sin(2 * np.pi * 200.0 * t)).astype(np.float32)
    # Insert 3 pauses of 0.4 s
    for p in (3.0, 6.0, 9.0):
        sig[int(p * audio.SR) : int((p + 0.4) * audio.SR)] = 0.0
    return audio.wav_bytes(sig)


class CloudModeTestCase(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.base_url = "https://echo.ch12d.ccwu.cc"
        cls.client_cm = TestClient(app_mod.app, base_url=cls.base_url)
        cls.client = cls.client_cm.__enter__()

    @classmethod
    def tearDownClass(cls) -> None:
        cls.client_cm.__exit__(None, None, None)
        _TMP_ROOT.cleanup()

    def _new_client(self) -> TestClient:
        return TestClient(app_mod.app, base_url=self.base_url)

    def test_host_guard_and_public_endpoints(self) -> None:
        r = self.client.get("/api/health")
        self.assertEqual(r.status_code, 200)
        self.assertEqual(r.json(), {"ok": True, "cloud": True})

        # Unexpected host blocked
        r = self.client.get("/api/status", headers={"Host": "evil.example"})
        self.assertEqual(r.status_code, 403)

        # Public status works unauthenticated and exposes NO secrets
        r = self.client.get("/api/status")
        self.assertEqual(r.status_code, 200)
        st = r.json()
        self.assertTrue(st["cloud"])
        self.assertIsNone(st["auth"]["user"])
        self.assertEqual(st["lessons"], 0)
        self.assertNotIn("sk-cloud-secret", r.text)

        # Private endpoints require auth
        self.assertEqual(self.client.get("/api/state").status_code, 401)
        self.assertEqual(self.client.get("/api/recordings").status_code, 401)
        self.assertEqual(self.client.post("/api/ai/text", json={"prompt": "hi"}).status_code, 401)

        # Server config mutation is forbidden in cloud mode
        self.assertEqual(self.client.post("/api/config", json={"text_provider": "glm"}).status_code, 403)

    def test_register_login_multiuser_isolation_and_anki_download(self) -> None:
        c1 = self._new_client()
        c2 = self._new_client()

        r1 = c1.post("/api/auth/register", json={"email": "alice@example.com", "password": "password123", "display_name": "Alice"})
        self.assertEqual(r1.status_code, 200)
        self.assertEqual(r1.json()["user"]["display_name"], "Alice")

        r2 = c2.post("/api/auth/register", json={"email": "bob@example.com", "password": "password456", "display_name": "Bob"})
        self.assertEqual(r2.status_code, 200)

        # Config endpoint in cloud mode never returns key tails
        cfg_r = c1.get("/api/config")
        self.assertEqual(cfg_r.status_code, 200)
        self.assertNotIn("9999", cfg_r.text)
        self.assertNotIn("8888", cfg_r.text)

        # Save distinct progress states for Alice and Bob
        alice_state = {
            "days": {"2026-12-10": {"rb": True}},
            "srs": {"c1": {"en": "make a decision", "cue": "When you finally choose something.", "src": "Lesson 1", "t": 1}},
        }
        self.assertEqual(c1.post("/api/state", json=alice_state).status_code, 200)
        self.assertEqual(c2.post("/api/state", json={"days": {"2026-12-09": {"wd": True}}, "srs": {}}).status_code, 200)

        self.assertEqual(c1.get("/api/state").json()["days"], {"2026-12-10": {"rb": True}})
        self.assertEqual(c2.get("/api/state").json()["days"], {"2026-12-09": {"wd": True}})

        # Cloud Anki export returns downloadable TSV content
        anki = c1.post("/api/export/anki", json={})
        self.assertEqual(anki.status_code, 200)
        self.assertEqual(anki.json()["n"], 1)
        self.assertIn("make a decision", anki.json()["content"])

        # Materials isolation (only .txt allowed in cloud mode)
        self.assertEqual(c1.post("/api/materials/text", json={"title": "Alice Note", "text": "Hello world. This is Alice."}).status_code, 200)
        self.assertEqual(len(c1.get("/api/materials").json()["items"]), 1)
        self.assertEqual(len(c2.get("/api/materials").json()["items"]), 0)

        # Audio upload rejected in cloud mode
        bad_up = c1.post("/api/materials", files={"files": ("clip.mp3", b"fake", "audio/mpeg")}, data={"folder": ""})
        self.assertEqual(bad_up.status_code, 400)

        # Recordings isolation + cloud waveform-assisted fluency metrics
        wav = _make_speech_wav(12.0)
        transcript = " ".join(["today", "I", "went", "to", "the", "market", "and", "bought", "some", "fresh", "apples", "um", "then", "I", "walked", "home", "slowly", "while", "listening", "to", "an", "interesting", "english", "story", "about", "travel"])
        with mock.patch("app.cloud_asr_long", new=mock.AsyncMock(return_value=transcript)):
            stt_r = c1.post("/api/stt", files={"audio": ("rec.wav", wav, "audio/wav")}, data={"kind": "solo", "line": "daily"})
        self.assertEqual(stt_r.status_code, 200)
        rec_j = stt_r.json()
        self.assertTrue(rec_j["metrics"]["reliable"])
        self.assertGreater(rec_j["metrics"]["wpm"], 50)
        self.assertGreater(rec_j["metrics"]["fillers_per100"], 0)
        rid = rec_j["id"]

        # Alice can play her recording, Bob gets 404
        self.assertEqual(c1.get(f"/api/recordings/{rid}/audio").status_code, 200)
        self.assertEqual(c2.get(f"/api/recordings/{rid}/audio").status_code, 404)
        self.assertEqual(len(c2.get("/api/recordings").json()["recordings"]), 0)

        # Logout invalidates session
        self.assertEqual(c1.post("/api/auth/logout").status_code, 200)
        self.assertEqual(c1.get("/api/state").status_code, 401)

        # Re-login works
        r_login = c1.post("/api/auth/login", json={"email": "alice@example.com", "password": "password123"})
        self.assertEqual(r_login.status_code, 200)
        self.assertEqual(c1.get("/api/state").json()["days"], {"2026-12-10": {"rb": True}})

    def test_guest_upgrade_keeps_progress(self) -> None:
        cg = self._new_client()
        rg = cg.post("/api/auth/guest")
        self.assertEqual(rg.status_code, 200)
        self.assertTrue(rg.json()["user"]["is_guest"])
        uid = rg.json()["user"]["id"]

        self.assertEqual(cg.post("/api/state", json={"days": {"2026-12-10": {"dt": True}}}).status_code, 200)
        # Guest cannot create paid order before saving account
        self.assertEqual(cg.post("/api/billing/checkout", json={"sku": "pro_monthly"}).status_code, 400)

        # Upgrade guest -> registered, same user_id, same data!
        ru = cg.post("/api/auth/upgrade-guest", json={"email": "guest2pro@example.com", "password": "strongpassword1", "display_name": "GuestTurnedUser"})
        self.assertEqual(ru.status_code, 200)
        self.assertEqual(ru.json()["user"]["id"], uid)
        self.assertFalse(ru.json()["user"]["is_guest"])
        self.assertEqual(cg.get("/api/state").json()["days"], {"2026-12-10": {"dt": True}})

    def test_quota_402_redeem_code_and_payment_webhook(self) -> None:
        cu = self._new_client()
        cu.post("/api/auth/register", json={"email": "quota@example.com", "password": "password123", "display_name": "QuotaUser"})

        async def fake_chat(p, msgs, want_json, **kwargs):
            from backend import ai

            ai.log_usage(p, {"prompt_tokens": 200, "completion_tokens": 50})
            return '{"ok": true}' if want_json else "Hello there."

        # Free limit set to 3 AI calls in env for this test
        with mock.patch("backend.ai.chat_completion", side_effect=fake_chat):
            for i in range(3):
                r = cu.post("/api/ai/text", json={"messages": [{"role": "user", "content": f"unique prompt {i}"}], "cache": True})
                self.assertEqual(r.status_code, 200)

            # Cached repeat still succeeds (0 quota cost)!
            r_cached = cu.post("/api/ai/text", json={"messages": [{"role": "user", "content": "unique prompt 0"}], "cache": True})
            self.assertEqual(r_cached.status_code, 200)

            # 4th uncached call hits 402 quota_exceeded
            r4 = cu.post("/api/ai/text", json={"messages": [{"role": "user", "content": "unique prompt 3"}]})
            self.assertEqual(r4.status_code, 402)
            self.assertEqual(r4.json()["code"], "quota_exceeded")

        # Redeem a Pro voucher code -> lifts limit immediately!
        code_info = accounts.create_redeem_code("pro_monthly", max_uses=1, note="test judge")
        rd = cu.post("/api/billing/redeem", json={"code": code_info["code"]})
        self.assertEqual(rd.status_code, 200)
        self.assertEqual(rd.json()["user"]["plan"], "pro")

        with mock.patch("backend.ai.chat_completion", side_effect=fake_chat):
            r5 = cu.post("/api/ai/text", json={"messages": [{"role": "user", "content": "unique prompt 3"}]})
            self.assertEqual(r5.status_code, 200)

        # Create a Practice Credits order and fulfill via signed webhook
        co = cu.post("/api/billing/checkout", json={"sku": "credits_10"})
        self.assertEqual(co.status_code, 200)
        oid = co.json()["order_id"]

        payload = json.dumps({"order_id": oid, "trade_no": "20261210ALIPAY001", "provider": "alipay"}).encode("utf-8")
        # Bad signature rejected
        self.assertEqual(self.client.post("/api/billing/webhook/payment", content=payload, headers={"X-Echo-Signature": "deadbeef"}).status_code, 403)
        # Valid HMAC signature fulfills order idempotently
        sig = hmac.new(b"whsec_test_123456", payload, hashlib.sha256).hexdigest()
        wh = self.client.post("/api/billing/webhook/payment", content=payload, headers={"X-Echo-Signature": sig})
        self.assertEqual(wh.status_code, 200)
        self.assertEqual(wh.json()["status"], "paid")
        self.assertAlmostEqual(wh.json()["user"]["credits_yuan"], 9.9, places=2)

        # Duplicate webhook call is idempotent (does not double credit)
        wh2 = self.client.post("/api/billing/webhook/payment", content=payload, headers={"X-Echo-Signature": sig})
        self.assertEqual(wh2.status_code, 200)
        self.assertTrue(wh2.json()["already_paid"])
        self.assertAlmostEqual(wh2.json()["user"]["credits_yuan"], 9.9, places=2)

    def test_byok_bypasses_quota_locks_official_url_and_scrubs_user_key(self) -> None:
        cb = self._new_client()
        cb.post("/api/auth/register", json={"email": "byok@example.com", "password": "password123", "display_name": "ByokUser"})

        seen_providers = []

        async def fake_chat(p, msgs, want_json, **kwargs):
            from backend import ai

            seen_providers.append(dict(p))
            ai.log_usage(p, {"prompt_tokens": 300, "completion_tokens": 100})
            return "OK"

        # Exhaust free daily allowance (3 calls) first
        with mock.patch("backend.ai.chat_completion", side_effect=fake_chat):
            for i in range(3):
                r = cb.post("/api/ai/text", json={"messages": [{"role": "user", "content": f"byok exhaust {i}"}]})
                self.assertEqual(r.status_code, 200)
            r_over = cb.post("/api/ai/text", json={"messages": [{"role": "user", "content": "byok over"}]})
            self.assertEqual(r_over.status_code, 402)

            # Supplying user's own DeepSeek key bypasses 402, uses official DeepSeek URL, and does NOT bill server quota
            byok_hdr = {"X-User-DeepSeek-Key": "sk-user-own-key-778899"}
            r_byok = cb.post(
                "/api/ai/text",
                json={"messages": [{"role": "user", "content": "byok over"}]},
                headers=byok_hdr,
            )
            self.assertEqual(r_byok.status_code, 200)
            self.assertEqual(seen_providers[-1]["api_key"], "sk-user-own-key-778899")
            self.assertEqual(seen_providers[-1]["base_url"], "https://api.deepseek.com")
            self.assertTrue(seen_providers[-1]["byok"])

            # Explicit GLM request cannot piggyback on DeepSeek BYOK header to bypass quota
            r_glm = cb.post(
                "/api/ai/text",
                json={"provider": "glm", "messages": [{"role": "user", "content": "try glm"}]},
                headers=byok_hdr,
            )
            self.assertIn(r_glm.status_code, (402, 503))

            # BYOK test endpoint validates DeepSeek key
            r_test = cb.post("/api/byok/test", json={"provider": "deepseek"}, headers=byok_hdr)
            self.assertEqual(r_test.status_code, 200)
            self.assertTrue(r_test.json()["ok"])

        # Usage count stayed at 3 (BYOK calls not charged to user's daily free quota)
        usage = cb.get("/api/usage").json()
        self.assertEqual(usage["quota"]["used"]["ai"], 3)

        # User BYOK key is scrubbed from upstream errors
        from backend import ai as ai_mod

        tok = ai_mod.USER_API_KEYS.set({"deepseek": "custom-non-sk-token-998877"})
        try:
            scrubbed = ai_mod._scrub("Upstream failed for custom-non-sk-token-998877")
            self.assertNotIn("custom-non-sk-token-998877", scrubbed)
        finally:
            ai_mod.USER_API_KEYS.reset(tok)

    def test_frontend_scripts_have_no_global_const_or_function_collisions(self) -> None:
        """All classic scripts in static/index.html share global scope; catch duplicate top-level declarations."""
        import re

        html_text = (ROOT / "static" / "index.html").read_text("utf-8")
        scripts = re.findall(r'<script\s+src="([^"]+)"', html_text)
        self.assertTrue(scripts)
        seen_lexical: dict[str, str] = {}
        seen_any: dict[str, str] = {}
        decl_re = re.compile(r"^(?:async\s+)?(const|let|class|function)\s+([A-Za-z_$][\w$]*)", re.M)
        for rel in scripts:
            src = (ROOT / "static" / rel).read_text("utf-8")
            for kind, name in decl_re.findall(src):
                if kind in ("const", "let", "class"):
                    if name in seen_any:
                        self.fail(f"Duplicate global declaration `{name}` in {rel} (already declared in {seen_any[name]})")
                    seen_lexical[name] = rel
                else:
                    if name in seen_lexical:
                        self.fail(f"Function `{name}` in {rel} collides with lexical declaration in {seen_lexical[name]}")
                seen_any.setdefault(name, rel)


if __name__ == "__main__":
    unittest.main()
