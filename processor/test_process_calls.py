"""Unit tests for processor/process_calls.py (run with `python3 -m unittest`)."""

from __future__ import annotations

import base64
import io
import json
import subprocess
import tempfile
import unittest
import urllib.error
from pathlib import Path
from unittest import mock

import process_calls as pc


class FakeResponse:
    def __init__(self, payload: bytes | str | dict, headers: dict | None = None):
        if isinstance(payload, dict):
            payload = json.dumps(payload).encode("utf-8")
        elif isinstance(payload, str):
            payload = payload.encode("utf-8")
        self._payload = payload
        self.headers = headers or {}

    def read(self) -> bytes:
        return self._payload

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False


def completed(stdout: str = "", stderr: str = "", code: int = 0) -> subprocess.CompletedProcess:
    return subprocess.CompletedProcess(args=["gog"], returncode=code, stdout=stdout, stderr=stderr)


SAMPLE_FILE = {
    "id": "file-1",
    "name": "2026-12-22_최강훈과장.m4a",
    "mimeType": "audio/mp4",
    "modifiedTime": "2026-12-22T09:30:00.000Z",
    "createdTime": "2026-12-22T09:31:00.000Z",
}

SAMPLE_EXTRACTION = {
    "title": "최강훈 과장 통화",
    "participants": ["이병욱", "최강훈"],
    "summary": "4월 유럽 출장 일정과 항공편을 논의했다.",
    "actionItems": ["항공편 견적 회신"],
    "events": [{"title": "유럽 출장 미팅", "date": "2027-04-12", "time": "10:00", "location": "프랑크푸르트"}],
    "transcript": [
        {"speaker": "화자1", "text": "4월 10일에 출발하는 항공편을 찾아봐 주세요."},
        {"speaker": "화자2", "text": "네, 확인하겠습니다."},
    ],
}


class GogParsingTests(unittest.TestCase):
    def test_parse_gog_json_plain_and_wrapped(self):
        envelope = {"ok": True, "code": "ok", "data": {"count": 1, "files": [SAMPLE_FILE]}}
        self.assertEqual(pc.parse_gog_json(json.dumps(envelope)), envelope)
        wrapped = "<<<EXTERNAL_UNTRUSTED_CONTENT id=\"x\">>>\nSource: gog\n---\n" + json.dumps(envelope) + "\n<<<END_EXTERNAL_UNTRUSTED_CONTENT>>>"
        self.assertEqual(pc.parse_gog_json(wrapped), envelope)
        with self.assertRaises(ValueError):
            pc.parse_gog_json("not json at all")

    def test_list_drive_files_builds_the_documented_query(self):
        captured = {}

        def fake_run(cmd, **kwargs):
            captured["cmd"] = cmd
            return completed(json.dumps({"ok": True, "data": {"files": [SAMPLE_FILE]}}))

        files = pc.list_drive_files(run=fake_run)
        self.assertEqual(files, [SAMPLE_FILE])
        self.assertEqual(captured["cmd"][:4], ["gog", "drive", "--account", "lbw555@gmail.com"])
        self.assertEqual(captured["cmd"][4], "search")
        self.assertEqual(captured["cmd"][5], "'1QQSIgYQJ_e8x-NEWKSHZM0wgi4h779yb' in parents and trashed = false")
        self.assertIn("--raw-query", captured["cmd"])

    def test_list_drive_files_raises_on_failure(self):
        with self.assertRaises(RuntimeError):
            pc.list_drive_files(run=lambda *a, **k: completed(stderr="boom", code=1))
        with self.assertRaises(RuntimeError):
            pc.list_drive_files(run=lambda *a, **k: completed(json.dumps({"ok": False, "message": "denied"})))

    def test_is_audio_file_and_select_new_files(self):
        files = [
            {**SAMPLE_FILE, "id": "a", "createdTime": "2026-12-22T08:00:00Z"},
            {**SAMPLE_FILE, "id": "b", "name": "notes.txt", "mimeType": "text/plain"},
            {**SAMPLE_FILE, "id": "c", "name": "Doc", "mimeType": "application/vnd.google-apps.document"},
            {**SAMPLE_FILE, "id": "d", "name": "call.wav", "mimeType": "application/octet-stream", "createdTime": "2026-12-21T08:00:00Z"},
            {**SAMPLE_FILE, "id": "old", "createdTime": "2026-12-01T00:00:00Z"},
        ]
        self.assertTrue(pc.is_audio_file(files[0]))
        self.assertFalse(pc.is_audio_file(files[1]))
        self.assertFalse(pc.is_audio_file(files[2]))
        self.assertTrue(pc.is_audio_file(files[3]))

        new_files = pc.select_new_files(files, {"old"})
        self.assertEqual([f["id"] for f in new_files], ["a", "d"])
        # skipped ids are excluded too
        skipped = pc.select_new_files(files, {"old"}, {"a"})
        self.assertEqual([f["id"] for f in skipped], ["d"])

    def test_list_drive_files_follows_next_page_token_until_done(self):
        calls = []

        def fake_run(cmd, **kwargs):
            calls.append(cmd)
            if "--page" not in cmd:
                page1 = {"ok": True, "data": {"files": [{**SAMPLE_FILE, "id": "p1-a"}, {**SAMPLE_FILE, "id": "p1-b"}], "has_more": True, "nextPageToken": "tok-2"}}
                return completed(json.dumps(page1))
            if cmd[cmd.index("--page") + 1] == "tok-2":
                page2 = {"ok": True, "data": {"files": [{**SAMPLE_FILE, "id": "p2-a"}, {**SAMPLE_FILE, "id": "p1-b"}], "has_more": True, "nextPageToken": "tok-3"}}
                return completed(json.dumps(page2))
            page3 = {"ok": True, "data": {"files": [{**SAMPLE_FILE, "id": "p3-a"}], "has_more": False}}
            return completed(json.dumps(page3))

        files = pc.list_drive_files(run=fake_run)
        self.assertEqual([f["id"] for f in files], ["p1-a", "p1-b", "p2-a", "p3-a"])
        self.assertEqual(len(calls), 3)
        self.assertNotIn("--page", calls[0])
        self.assertIn("tok-2", calls[1])
        self.assertIn("tok-3", calls[2])

    def test_list_drive_files_reads_saved_to_output_and_stops_without_token(self):
        with tempfile.TemporaryDirectory() as tmp:
            saved = Path(tmp) / "saved.txt"
            saved.write_text(json.dumps({"ok": True, "data": {"files": [{**SAMPLE_FILE, "id": "saved-1"}], "has_more": False}}), encoding="utf-8")
            rel = saved.relative_to(Path(tmp))

            def fake_run(cmd, **kwargs):
                envelope = {"ok": True, "data": {"saved_to": str(rel), "count": 1, "files": {"omitted": "list", "items": 1}, "has_more": False}}
                return completed(json.dumps(envelope))

            with mock.patch.object(pc, "workspace_root", return_value=Path(tmp)):
                files = pc.list_drive_files(run=fake_run)
            self.assertEqual([f["id"] for f in files], ["saved-1"])

    def test_download_file_and_sanitize_name(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "audio" / "x.m4a"
            captured = {}

            def fake_run(cmd, **kwargs):
                captured["cmd"] = cmd
                out.parent.mkdir(parents=True, exist_ok=True)
                out.write_bytes(b"abc")
                return completed(json.dumps({"ok": True}))

            result = pc.download_file(SAMPLE_FILE, out, run=fake_run)
            self.assertEqual(result, out)
            self.assertEqual(captured["cmd"][:5], ["gog", "drive", "--account", "lbw555@gmail.com", "download"])
            self.assertIn("file-1", captured["cmd"])
            self.assertIn("--out", captured["cmd"])
            self.assertIn("--overwrite", captured["cmd"])

            missing = Path(tmp) / "missing.m4a"
            with self.assertRaises(RuntimeError):
                pc.download_file(SAMPLE_FILE, missing, run=lambda *a, **k: completed())
            with self.assertRaises(RuntimeError):
                pc.download_file(SAMPLE_FILE, missing, run=lambda *a, **k: completed(stderr="x", code=2))

        self.assertEqual(pc.sanitize_file_name("2026-12-22 최강훈과장?.m4a"), "2026-12-22_최강훈과장_.m4a")
        self.assertTrue(pc.guess_mime_type("a.m4a").startswith("audio/"))
        self.assertEqual(pc.guess_mime_type("a.wav"), "audio/wav")


class GeminiTests(unittest.TestCase):
    def test_prompt_includes_today_and_file_info(self):
        prompt = pc.build_extraction_prompt(SAMPLE_FILE, today="2026-12-23")
        self.assertIn("2026-12-23", prompt)
        self.assertIn("2026-12-22_최강훈과장.m4a", prompt)
        self.assertIn('"transcript"', prompt)
        self.assertIn('"events"', prompt)

    def test_parse_model_json(self):
        self.assertEqual(pc.parse_model_json('{"a": 1}'), {"a": 1})
        self.assertEqual(pc.parse_model_json('```json\n{"a": 2}\n```'), {"a": 2})
        self.assertEqual(pc.parse_model_json('결과: {"a": 3} 입니다'), {"a": 3})
        self.assertEqual(pc.parse_model_json("no json"), {})

    def test_response_text_joins_parts(self):
        data = {"candidates": [{"content": {"parts": [{"text": "ab"}, {"text": "cd"}]}}]}
        self.assertEqual(pc._response_text(data), "abcd")
        self.assertEqual(pc._response_text({}), "")

    def test_extract_with_inline_posts_audio_base64(self):
        seen = {}

        def fake_opener(req, timeout=180):
            seen["url"] = req.full_url
            seen["headers"] = {k.lower(): v for k, v in req.header_items()}
            seen["body"] = json.loads(req.data.decode("utf-8"))
            return FakeResponse({"candidates": [{"content": {"parts": [{"text": json.dumps(SAMPLE_EXTRACTION)}]}}]})

        raw = pc.extract_with_inline("test-key", b"RIFF-audio", "audio/wav", "prompt", opener=fake_opener)
        self.assertEqual(raw["title"], "최강훈 과장 통화")
        self.assertIn(f"{pc.GEMINI_MODEL}:generateContent", seen["url"])
        self.assertEqual(seen["headers"]["x-goog-api-key"], "test-key")
        parts = seen["body"]["contents"][0]["parts"]
        self.assertEqual(parts[0]["text"], "prompt")
        self.assertEqual(parts[1]["inline_data"]["mime_type"], "audio/wav")
        self.assertEqual(base64.b64decode(parts[1]["inline_data"]["data"]), b"RIFF-audio")

    def test_extract_from_audio_uses_files_api_for_large_files(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "call.wav"
            path.write_bytes(b"RIFF" + b"\x00" * 100)
            calls = []

            def fake_opener(req, timeout=180):
                calls.append((req.get_method(), req.full_url, dict(req.header_items())))
                if req.full_url.endswith("/upload/v1beta/files"):
                    return FakeResponse({}, {"x-goog-upload-url": "https://upload.example/session"})
                if req.full_url == "https://upload.example/session":
                    return FakeResponse(
                        {"file": {"name": "files/abc", "uri": "https://generative.example/files/abc", "state": "ACTIVE", "mimeType": "audio/wav"}}
                    )
                if "generateContent" in req.full_url:
                    body = json.loads(req.data.decode("utf-8"))
                    assert body["contents"][0]["parts"][1]["file_data"]["file_uri"] == "https://generative.example/files/abc"
                    return FakeResponse({"candidates": [{"content": {"parts": [{"text": json.dumps(SAMPLE_EXTRACTION)}]}}]})
                if req.get_method() == "DELETE":
                    return FakeResponse({})
                return FakeResponse({"state": "ACTIVE"})

            with mock.patch.object(pc, "INLINE_LIMIT_BYTES", 10):
                raw = pc.extract_from_audio("k", path, SAMPLE_FILE, opener=fake_opener, sleep=lambda s: None)
            self.assertEqual(raw["title"], "최강훈 과장 통화")
            methods = [c[0] for c in calls]
            self.assertEqual(methods[0], "POST")
            self.assertEqual(methods[1], "PUT")
            self.assertIn("POST", methods)
            self.assertEqual(methods[-1], "DELETE")
            self.assertIn("files/abc", calls[-1][1])


class ModelFallbackTests(unittest.TestCase):
    def test_extract_with_model_fallback_switches_on_daily_quota_only(self):
        tried = []

        def fake_extract(api_key, audio_path, file_meta, **kwargs):
            tried.append(kwargs.get("model"))
            if kwargs.get("model") == pc.GEMINI_MODEL:
                err = urllib.error.HTTPError(
                    "https://x", 429, "Too Many Requests", None,
                    io.BytesIO(b'{"error":{"message":"Quota exceeded ... description: Generate content requests per day limit exceeded on Free Tier."}}'),
                )
                raise err
            return SAMPLE_EXTRACTION

        with mock.patch.object(pc, "extract_from_audio", side_effect=fake_extract):
            raw, model = pc.extract_with_model_fallback("k", Path("x.m4a"), SAMPLE_FILE)
        self.assertEqual(raw["title"], "최강훈 과장 통화")
        self.assertEqual(model, pc.GEMINI_FALLBACK_MODELS[0])
        self.assertEqual(tried, [pc.GEMINI_MODEL, pc.GEMINI_FALLBACK_MODELS[0]])

    def test_extract_with_model_fallback_does_not_switch_on_rpm_429(self):
        def fake_extract(api_key, audio_path, file_meta, **kwargs):
            raise urllib.error.HTTPError(
                "https://x", 429, "Too Many Requests", None,
                io.BytesIO(b'{"error":{"message":"Generate content requests per minute limit exceeded"}}'),
            )

        with mock.patch.object(pc, "extract_from_audio", side_effect=fake_extract):
            with self.assertRaises(urllib.error.HTTPError):
                pc.extract_with_model_fallback("k", Path("x.m4a"), SAMPLE_FILE)


    def test_extract_with_model_fallback_raises_daily_quota_when_all_models_exhausted(self):
        calls = []

        def fake_extract(api_key, audio_path, file_meta, **kwargs):
            calls.append(kwargs.get("model"))
            raise urllib.error.HTTPError(
                "https://x", 429, "Too Many Requests", None,
                io.BytesIO(b'{"error":{"message":"description: Generate content requests per day limit exceeded on Free Tier."}}'),
            )

        with mock.patch.object(pc, "extract_from_audio", side_effect=fake_extract):
            with self.assertRaises(pc.DailyQuotaExhausted):
                pc.extract_with_model_fallback("k", Path("x.m4a"), SAMPLE_FILE)
        self.assertEqual(calls, [pc.GEMINI_MODEL, *pc.GEMINI_FALLBACK_MODELS])


class NormalizationTests(unittest.TestCase):
    def test_normalize_extraction_builds_call_record(self):
        call = pc.normalize_extraction(SAMPLE_EXTRACTION, SAMPLE_FILE)
        self.assertEqual(call["id"], "file-1")
        self.assertEqual(call["fileName"], SAMPLE_FILE["name"])
        self.assertEqual(call["recordedAt"], SAMPLE_FILE["modifiedTime"])
        self.assertEqual(call["title"], "최강훈 과장 통화")
        self.assertEqual(call["participants"], ["이병욱", "최강훈"])
        self.assertEqual(call["events"], [{"title": "유럽 출장 미팅", "date": "2027-04-12", "time": "10:00", "location": "프랑크푸르트"}])
        self.assertEqual(len(call["transcript"]), 2)
        self.assertIn("processedAt", call)

    def test_normalize_extraction_handles_junk(self):
        call = pc.normalize_extraction({}, SAMPLE_FILE)
        self.assertEqual(call["title"], "2026-12-22_최강훈과장")
        self.assertEqual(call["participants"], [])
        self.assertEqual(call["actionItems"], [])
        self.assertEqual(call["events"], [])
        self.assertEqual(call["transcript"], [])
        self.assertEqual(call["summary"], "")

        call2 = pc.normalize_extraction(
            {"events": [{"title": ""}, "bad", {"title": "미팅", "date": "2027-01-01"}], "transcript": [{"text": ""}, {"text": "안녕"}]},
            SAMPLE_FILE,
        )
        self.assertEqual(call2["events"], [{"title": "미팅", "date": "2027-01-01", "time": "", "location": ""}])
        self.assertEqual(call2["transcript"], [{"speaker": "화자", "text": "안녕"}])

        with self.assertRaises(ValueError):
            pc.normalize_extraction({}, {"name": "x.m4a"})

    def test_event_candidates_and_upsert(self):
        call = pc.normalize_extraction(SAMPLE_EXTRACTION, SAMPLE_FILE)
        self.assertEqual(
            pc.event_candidates(call),
            [
                {
                    "callId": "file-1",
                    "fileName": SAMPLE_FILE["name"],
                    "callTitle": "최강훈 과장 통화",
                    "title": "유럽 출장 미팅",
                    "date": "2027-04-12",
                    "time": "10:00",
                    "location": "프랑크푸르트",
                }
            ],
        )
        calls = []
        pc.upsert_calls(calls, [call])
        pc.upsert_calls(calls, [{**call, "title": "수정됨"}])
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0]["title"], "수정됨")


class SyncTests(unittest.TestCase):
    def test_sync_to_server_posts_calls_with_access_key(self):
        seen = {}

        def fake_opener(req, timeout=30):
            seen["url"] = req.full_url
            seen["method"] = req.get_method()
            seen["headers"] = {k.lower(): v for k, v in req.header_items()}
            seen["body"] = json.loads(req.data.decode("utf-8"))
            return FakeResponse({"ok": True, "upserted": 1, "callsCount": 1})

        calls = [pc.normalize_extraction(SAMPLE_EXTRACTION, SAMPLE_FILE)]
        res = pc.sync_to_server("https://call-assistant-g2-relay.onrender.com/", "secret-key", calls, opener=fake_opener)
        self.assertEqual(res["ok"], True)
        self.assertEqual(seen["url"], "https://call-assistant-g2-relay.onrender.com/calls/sync")
        self.assertEqual(seen["method"], "POST")
        self.assertEqual(seen["headers"]["x-access-key"], "secret-key")
        self.assertEqual(seen["body"]["calls"][0]["id"], "file-1")

    def test_sync_to_server_chunks_large_lists(self):
        bodies = []

        def fake_opener(req, timeout=60):
            body = json.loads(req.data.decode("utf-8"))
            bodies.append(body)
            return FakeResponse({"ok": True, "upserted": len(body["calls"]), "callsCount": 5})

        calls = [{"id": f"c-{i}", "fileName": f"{i}.m4a", "title": "통화", "summary": "x" * 100} for i in range(5)]
        res = pc.sync_to_server(
            "https://call-assistant-g2-relay.onrender.com",
            "secret-key",
            calls,
            opener=fake_opener,
            max_chunk_bytes=400,
            max_chunk_items=3,
        )
        self.assertGreaterEqual(len(bodies), 2)
        self.assertEqual(sum(len(b["calls"]) for b in bodies), 5)
        self.assertEqual([c["id"] for b in bodies for c in b["calls"]], [f"c-{i}" for i in range(5)])
        self.assertTrue(res["ok"])
        self.assertEqual(res["upserted"], 5)
        self.assertEqual(res["chunks"], len(bodies))

    def test_sync_to_server_replace_flag_on_first_chunk_only(self):
        bodies = []

        def fake_opener(req, timeout=60):
            body = json.loads(req.data.decode("utf-8"))
            bodies.append(body)
            return FakeResponse({"ok": True, "upserted": len(body["calls"])})

        calls = [{"id": f"c-{i}", "fileName": f"{i}.m4a", "summary": "x" * 100} for i in range(4)]
        res = pc.sync_to_server("https://x", "k", calls, opener=fake_opener, max_chunk_bytes=250, replace=True)
        self.assertGreaterEqual(len(bodies), 2)
        self.assertTrue(bodies[0].get("replace"))
        self.assertNotIn("replace", bodies[1])
        self.assertTrue(res["ok"])

    def test_sync_to_server_raises_when_a_chunk_fails(self):
        def fake_opener(req, timeout=60):
            return FakeResponse({"ok": False, "error": "payload_too_large"})

        calls = [{"id": "c-1", "fileName": "1.m4a"}]
        with self.assertRaises(RuntimeError):
            pc.sync_to_server("https://x", "k", calls, opener=fake_opener)


class RunFlowTests(unittest.TestCase):
    def test_run_processes_new_files_saves_state_and_syncs(self):
        with tempfile.TemporaryDirectory() as tmp:
            data_dir = Path(tmp)
            pc.save_json_atomic(data_dir / "processed_ids.json", {"ids": ["already-done"]})
            files = [
                {**SAMPLE_FILE, "id": "file-1"},
                {**SAMPLE_FILE, "id": "already-done", "name": "old.m4a"},
                {**SAMPLE_FILE, "id": "notes", "name": "notes.txt", "mimeType": "text/plain"},
            ]

            def fake_download(file_meta, out_path, account=pc.GOOGLE_ACCOUNT, run=subprocess.run):
                out_path.parent.mkdir(parents=True, exist_ok=True)
                out_path.write_bytes(b"RIFF")
                return out_path

            sync_calls = []

            def fake_sync(server_url, access_key, calls, **kwargs):
                sync_calls.append((server_url, access_key, calls))
                return {"ok": True, "upserted": len(calls), "callsCount": len(calls)}

            env = {
                "GEMINI_API_KEY": "k",
                "CALL_SERVER_URL": "https://call-assistant-g2-relay.onrender.com",
                "CALL_ACCESS_KEY": "access-key-1234",
                "CALL_DATA_DIR": str(data_dir),
            }
            with mock.patch.object(pc, "list_drive_files", return_value=files), \
                 mock.patch.object(pc, "download_file", side_effect=fake_download), \
                 mock.patch.object(pc, "extract_from_audio", return_value=SAMPLE_EXTRACTION), \
                 mock.patch.object(pc, "sync_to_server", side_effect=fake_sync):
                result = pc.run(env=env)

            self.assertTrue(result["ok"], result)
            self.assertEqual([p["id"] for p in result["processed"]], ["file-1"])
            self.assertEqual(result["calls_total"], 1)
            self.assertEqual(len(result["new_events"]), 1)
            self.assertEqual(result["new_events"][0]["title"], "유럽 출장 미팅")
            self.assertTrue(result["synced"])
            self.assertEqual(len(sync_calls), 1)
            self.assertEqual(sync_calls[0][1], "access-key-1234")
            self.assertEqual(len(sync_calls[0][2]), 1)

            saved_calls = json.loads((data_dir / "calls.json").read_text(encoding="utf-8"))
            self.assertEqual(saved_calls[0]["id"], "file-1")
            self.assertEqual(saved_calls[0]["title"], "최강훈 과장 통화")
            saved_ids = json.loads((data_dir / "processed_ids.json").read_text(encoding="utf-8"))["ids"]
            self.assertEqual(saved_ids, ["already-done", "file-1"])
            # Downloaded temp audio is removed after processing.
            self.assertFalse((data_dir / "audio" / f"file-1_{pc.sanitize_file_name(SAMPLE_FILE['name'])}").exists())

            # Second run: nothing new to process.
            with mock.patch.object(pc, "list_drive_files", return_value=files), \
                 mock.patch.object(pc, "download_file", side_effect=fake_download), \
                 mock.patch.object(pc, "extract_from_audio", return_value=SAMPLE_EXTRACTION), \
                 mock.patch.object(pc, "sync_to_server", side_effect=fake_sync):
                second = pc.run(env=env)
            self.assertTrue(second["ok"])
            self.assertEqual(second["processed"], [])
            self.assertEqual(second["new_events"], [])
            self.assertEqual(second["calls_total"], 1)

    def test_run_skips_and_records_oversized_files(self):
        with tempfile.TemporaryDirectory() as tmp:
            data_dir = Path(tmp)
            big = {**SAMPLE_FILE, "id": "big", "name": "big.m4a", "size": str(pc.MAX_DOWNLOAD_BYTES + 1)}
            small = {**SAMPLE_FILE, "id": "small", "name": "small.m4a", "modifiedTime": "2026-12-21T00:00:00.000Z", "size": "1000"}

            def fake_download(file_meta, out_path, **kwargs):
                out_path.parent.mkdir(parents=True, exist_ok=True)
                out_path.write_bytes(b"RIFF")
                return out_path

            env = {"GEMINI_API_KEY": "k", "CALL_DATA_DIR": str(data_dir)}
            with mock.patch.object(pc, "list_drive_files", return_value=[big, small]), \
                 mock.patch.object(pc, "download_file", side_effect=fake_download), \
                 mock.patch.object(pc, "extract_from_audio", return_value=SAMPLE_EXTRACTION):
                result = pc.run(env=env)
            self.assertTrue(result["ok"], result)
            self.assertEqual([p["id"] for p in result["processed"]], ["small"])
            self.assertEqual(result["oversized_skipped"], 1)
            skipped = json.loads((data_dir / "skipped_oversized.json").read_text(encoding="utf-8"))
            self.assertEqual(skipped["ids"], ["big"])
            # Next run does not attempt the oversized file again.
            with mock.patch.object(pc, "list_drive_files", return_value=[big, small]), \
                 mock.patch.object(pc, "download_file", side_effect=fake_download), \
                 mock.patch.object(pc, "extract_from_audio", return_value=SAMPLE_EXTRACTION):
                second = pc.run(env=env)
            self.assertEqual(second["oversized_skipped"], 0)
            self.assertEqual(second["processed"], [])

    def test_run_merges_records_written_to_disk_by_a_concurrent_run(self):
        with tempfile.TemporaryDirectory() as tmp:
            data_dir = Path(tmp)
            other = {"id": "other", "fileName": "other.m4a", "recordedAt": "2026-12-22T10:00:00.000Z", "title": "동시 실행", "summary": "", "actionItems": [], "events": [], "transcript": []}

            def fake_extract(api_key, audio_path, file_meta, **kwargs):
                # Another run saves a record while this one is waiting on Gemini.
                pc.save_json_atomic(data_dir / "calls.json", [other])
                return SAMPLE_EXTRACTION

            def fake_download(file_meta, out_path, **kwargs):
                out_path.parent.mkdir(parents=True, exist_ok=True)
                out_path.write_bytes(b"RIFF")
                return out_path

            env = {"GEMINI_API_KEY": "k", "CALL_DATA_DIR": str(data_dir)}
            with mock.patch.object(pc, "list_drive_files", return_value=[SAMPLE_FILE]), \
                 mock.patch.object(pc, "download_file", side_effect=fake_download), \
                 mock.patch.object(pc, "extract_from_audio", side_effect=fake_extract):
                result = pc.run(env=env)
            self.assertTrue(result["ok"], result)
            saved = json.loads((data_dir / "calls.json").read_text(encoding="utf-8"))
            self.assertEqual({c["id"] for c in saved}, {"other", "file-1"})
            self.assertEqual(result["calls_total"], 2)

    def test_run_skips_empty_extraction_and_excludes_after_two_attempts(self):
        with tempfile.TemporaryDirectory() as tmp:
            data_dir = Path(tmp)
            source = {**SAMPLE_FILE, "id": "src", "name": "src.m4a", "size": "1000"}

            def fake_download(file_meta, out_path, **kwargs):
                out_path.parent.mkdir(parents=True, exist_ok=True)
                out_path.write_bytes(b"RIFF")
                return out_path

            env = {"GEMINI_API_KEY": "k", "CALL_DATA_DIR": str(data_dir)}
            with mock.patch.object(pc, "list_drive_files", return_value=[source]), \
                 mock.patch.object(pc, "download_file", side_effect=fake_download), \
                 mock.patch.object(pc, "extract_with_model_fallback", return_value=({}, "m")):
                first = pc.run(env=env)
            self.assertTrue(first["ok"], first)
            self.assertEqual(first["processed"], [])
            self.assertEqual(first["empty_skipped"], 1)
            self.assertEqual(pc.load_calls(data_dir / "calls.json"), [])
            failed = pc.load_failed_records(data_dir / "failed_records.json")["files"]
            self.assertEqual(failed["src"]["attempts"], 1)

            with mock.patch.object(pc, "list_drive_files", return_value=[source]), \
                 mock.patch.object(pc, "download_file", side_effect=fake_download), \
                 mock.patch.object(pc, "extract_with_model_fallback", return_value=({}, "m")):
                second = pc.run(env=env)
            self.assertEqual(second["empty_skipped"], 1)
            failed = pc.load_failed_records(data_dir / "failed_records.json")["files"]
            self.assertEqual(failed["src"]["attempts"], 2)

            # Third run: the id is skipped without calling Gemini again.
            with mock.patch.object(pc, "list_drive_files", return_value=[source]), \
                 mock.patch.object(pc, "download_file", side_effect=fake_download), \
                 mock.patch.object(pc, "extract_with_model_fallback", side_effect=AssertionError("should not be called")):
                third = pc.run(env=env)
            self.assertEqual(third["empty_skipped"], 0)
            self.assertEqual(third["processed"], [])

    def test_run_stops_quietly_when_all_models_are_daily_exhausted(self):
        with tempfile.TemporaryDirectory() as tmp:
            data_dir = Path(tmp)
            f1 = {**SAMPLE_FILE, "id": "f1", "size": "1000"}
            f2 = {**SAMPLE_FILE, "id": "f2", "name": "b.m4a", "modifiedTime": "2026-12-21T00:00:00.000Z", "size": "1000"}

            def fake_download(file_meta, out_path, **kwargs):
                out_path.parent.mkdir(parents=True, exist_ok=True)
                out_path.write_bytes(b"RIFF")
                return out_path

            env = {"GEMINI_API_KEY": "k", "CALL_DATA_DIR": str(data_dir)}
            with mock.patch.object(pc, "list_drive_files", return_value=[f1, f2]), \
                 mock.patch.object(pc, "download_file", side_effect=fake_download), \
                 mock.patch.object(pc, "extract_with_model_fallback", side_effect=pc.DailyQuotaExhausted("all")) as ex:
                result = pc.run(env=env)
            self.assertTrue(result["ok"], result)
            self.assertTrue(result["quota_exhausted"])
            self.assertEqual(result["errors"], [])
            self.assertEqual(result["processed"], [])
            self.assertEqual(ex.call_count, 1)

    def test_run_requires_gemini_key(self):
        result = pc.run(env={"CALL_DATA_DIR": "/tmp/does-not-matter"})
        self.assertFalse(result["ok"])
        self.assertEqual(result["errors"][0]["stage"], "config")

    def test_run_reports_per_file_errors_and_continues(self):
        with tempfile.TemporaryDirectory() as tmp:
            data_dir = Path(tmp)
            files = [{**SAMPLE_FILE, "id": "bad"}, {**SAMPLE_FILE, "id": "good", "name": "good.m4a"}]

            def fake_download(file_meta, out_path, **kwargs):
                out_path.parent.mkdir(parents=True, exist_ok=True)
                out_path.write_bytes(b"RIFF")
                return out_path

            def fake_extract(api_key, audio_path, file_meta, **kwargs):
                if file_meta["id"] == "bad":
                    raise RuntimeError("gemini exploded")
                return SAMPLE_EXTRACTION

            env = {"GEMINI_API_KEY": "k", "CALL_DATA_DIR": str(data_dir)}
            with mock.patch.object(pc, "list_drive_files", return_value=files), \
                 mock.patch.object(pc, "download_file", side_effect=fake_download), \
                 mock.patch.object(pc, "extract_from_audio", side_effect=fake_extract):
                result = pc.run(env=env)
            self.assertFalse(result["ok"])
            self.assertEqual([p["id"] for p in result["processed"]], ["good"])
            self.assertEqual(result["errors"][0]["id"], "bad")
            self.assertEqual(result["calls_total"], 1)
            self.assertFalse(result["synced"])


if __name__ == "__main__":
    unittest.main()
