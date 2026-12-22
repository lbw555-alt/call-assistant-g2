#!/usr/bin/env python3
"""Call Assistant G2 — Google Drive CallRecordings → Gemini → server sync.

What it does (one run = one batch):

1. Lists audio files in the Drive folder `CallRecordings`
   (folder id 1QQSIgYQJ_e8x-NEWKSHZM0wgi4h779yb) with `gog drive search`.
2. Skips files already recorded in `data/call-assistant/processed_ids.json`.
3. Downloads each new file to `data/call-assistant/audio/` with `gog drive download`.
4. Sends it to Gemini (`gemini-2.5-flash`) and extracts Korean, speaker-labelled
   transcript, summary, action items and event candidates as JSON.
5. Accumulates the call records in `data/call-assistant/calls.json`.
6. If `CALL_SERVER_URL` is set, pushes all calls to `POST /calls/sync`
   (idempotent upsert keyed by call id).
7. Prints a summary JSON to stdout, including `new_events` so the assistant can
   ask the user whether to add those events to their calendar.

Environment variables:
  GEMINI_API_KEY   Gemini API key (required). Run with `vault run --secret GEMINI_API_KEY -- python3 ...`
  CALL_SERVER_URL  e.g. https://call-assistant-g2-relay.onrender.com (optional)
  CALL_ACCESS_KEY  ACCESS_KEY of the server (needed when CALL_SERVER_URL is set)
  CALL_DATA_DIR    Override the data directory (default: <workspace>/data/call-assistant)
  CALL_FORCE_INLINE  "1" to always use inline base64 audio (skip the Files API)
"""

from __future__ import annotations

import argparse
import base64
import json
import os
import re
import subprocess
import sys
import time
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Iterable

DRIVE_FOLDER_ID = "1QQSIgYQJ_e8x-NEWKSHZM0wgi4h779yb"
GOOGLE_ACCOUNT = "lbw555@gmail.com"
GEMINI_MODEL = "gemini-3.5-flash-lite"
GEMINI_API_BASE = "https://generativelanguage.googleapis.com"
INLINE_LIMIT_BYTES = 14 * 1024 * 1024  # Gemini inline_data request limit is ~20 MB
AUDIO_EXTENSIONS = {
    ".mp3",
    ".m4a",
    ".wav",
    ".ogg",
    ".oga",
    ".opus",
    ".webm",
    ".amr",
    ".aac",
    ".flac",
    ".3gp",
}
MIME_BY_EXTENSION = {
    ".mp3": "audio/mp3",
    ".m4a": "audio/mp4",
    ".wav": "audio/wav",
    ".ogg": "audio/ogg",
    ".oga": "audio/ogg",
    ".opus": "audio/ogg",
    ".webm": "audio/webm",
    ".amr": "audio/amr",
    ".aac": "audio/aac",
    ".flac": "audio/flac",
    ".3gp": "audio/3gpp",
}
MAX_TRANSCRIPT_LINES = 2000
MAX_TRANSCRIPT_CHARS = 200_000

EXTRACTION_PROMPT = """첨부한 오디오는 통화 녹음입니다. 아래 JSON 형식 하나만 출력하세요. 설명이나 마크다운 코드 펜스 없이 JSON만 출력하세요.

{{
  "title": "통화 제목 (상대방/주제를 20자 내외로)",
  "participants": ["화자1 이름 또는 역할", "화자2 이름 또는 역할"],
  "summary": "핵심 요약 3~5문장",
  "actionItems": ["할 일 (누가 무엇을 언제까지)", "..."],
  "events": [{{"title": "약속·일정 이름", "date": "YYYY-MM-DD", "time": "HH:MM", "location": "장소"}}],
  "transcript": [{{"speaker": "화자1", "text": "..."}}]
}}

규칙:
- transcript는 시간 순서대로, 화자 구분(화자1/화자2, 이름이 들리면 그 이름)해서 한국어로 전사합니다.
- 날짜는 오늘({today})을 기준으로 절대 날짜(YYYY-MM-DD)로 바꾸고, 알 수 없으면 빈 문자열로 둡니다. 시간은 24시간제 HH:MM.
- 약속·일정이 없으면 events는 [], 할 일이 없으면 actionItems는 []로 둡니다.
- 파일 이름: {file_name}
- 파일 기록 시각: {recorded_at}
"""


# --------------------------------------------------------------------------- paths


def workspace_root() -> Path:
    """The workspace directory (parent of `data/` and `projects/`)."""
    return Path(__file__).resolve().parents[3]


def default_data_dir() -> Path:
    env = os.environ.get("CALL_DATA_DIR", "").strip()
    if env:
        return Path(env)
    return workspace_root() / "data" / "call-assistant"


def iso_now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")


# --------------------------------------------------------------------------- gog / Drive


def parse_gog_json(stdout: str) -> dict:
    """Parse gog CLI output (possibly wrapped in untrusted-content markers)."""
    text = (stdout or "").strip()
    if not text:
        raise ValueError("gog returned empty output")
    try:
        data = json.loads(text)
        if isinstance(data, dict):
            return data
    except json.JSONDecodeError:
        pass
    start = text.find("{")
    end = text.rfind("}")
    if start != -1 and end > start:
        data = json.loads(text[start : end + 1])
        if isinstance(data, dict):
            return data
    raise ValueError("could not parse gog JSON output")


def list_drive_files(
    folder_id: str = DRIVE_FOLDER_ID,
    account: str = GOOGLE_ACCOUNT,
    run: Callable[..., subprocess.CompletedProcess] = subprocess.run,
) -> list[dict]:
    query = f"'{folder_id}' in parents and trashed = false"
    cmd = ["gog", "drive", "--account", account, "search", query, "--raw-query", "--max", "200"]
    proc = run(cmd, capture_output=True, text=True, check=False)
    if proc.returncode != 0:
        raise RuntimeError(f"gog drive search failed (exit {proc.returncode}): {(proc.stderr or '').strip()[:500]}")
    envelope = parse_gog_json(proc.stdout)
    if envelope.get("ok") is False:
        raise RuntimeError(f"gog drive search error: {envelope.get('message') or envelope.get('code')}")
    payload = envelope.get("data", envelope)
    if isinstance(payload, dict) and isinstance(payload.get("raw"), str) and "files" not in payload:
        payload = parse_gog_json(payload["raw"])
    if isinstance(payload, dict) and payload.get("saved_to") and not isinstance(payload.get("files"), list):
        saved_path = workspace_root() / str(payload["saved_to"])
        if saved_path.exists():
            saved_env = parse_gog_json(saved_path.read_text(encoding="utf-8"))
            payload = saved_env.get("data", saved_env)
    files = payload.get("files") if isinstance(payload, dict) else None
    return [f for f in (files or []) if isinstance(f, dict)]


def is_audio_file(file_meta: dict) -> bool:
    mime = str(file_meta.get("mimeType") or "").lower()
    if mime.startswith("application/vnd.google-apps."):
        return False
    if mime.startswith("audio/"):
        return True
    name = str(file_meta.get("name") or "")
    return Path(name).suffix.lower() in AUDIO_EXTENSIONS


def select_new_files(files: Iterable[dict], processed_ids: set[str]) -> list[dict]:
    """Audio files not processed yet, oldest first."""
    new_files = []
    for f in files:
        if not isinstance(f, dict):
            continue
        file_id = str(f.get("id") or "").strip()
        if not file_id or file_id in processed_ids:
            continue
        if not is_audio_file(f):
            continue
        new_files.append(f)

    def sort_key(f: dict) -> str:
        return str(f.get("createdTime") or f.get("modifiedTime") or "")

    new_files.sort(key=sort_key, reverse=True)
    return new_files


def sanitize_file_name(name: str, max_len: int = 80) -> str:
    base = Path(str(name or "audio")).name
    stem = re.sub(r"[^0-9A-Za-z가-힣._-]+", "_", base).strip("._") or "audio"
    suffix = Path(base).suffix.lower()
    if suffix and not stem.lower().endswith(suffix):
        stem = f"{stem}{suffix}"
    return stem[:max_len]


def download_file(
    file_meta: dict,
    out_path: Path,
    account: str = GOOGLE_ACCOUNT,
    run: Callable[..., subprocess.CompletedProcess] = subprocess.run,
) -> Path:
    file_id = str(file_meta.get("id") or "").strip()
    if not file_id:
        raise ValueError("file id is missing")
    out_path.parent.mkdir(parents=True, exist_ok=True)
    cmd = [
        "gog",
        "drive",
        "--account",
        account,
        "download",
        file_id,
        "--out",
        str(out_path),
        "--overwrite",
    ]
    proc = run(cmd, capture_output=True, text=True, check=False)
    if proc.returncode != 0:
        raise RuntimeError(f"gog drive download failed (exit {proc.returncode}): {(proc.stderr or '').strip()[:500]}")
    if not out_path.exists() or out_path.stat().st_size == 0:
        raise RuntimeError(f"download produced no file: {out_path}")
    return out_path


def audio_output_path(data_dir: Path, file_meta: dict) -> Path:
    file_id = str(file_meta.get("id") or "unknown")
    name = sanitize_file_name(str(file_meta.get("name") or "audio"))
    return data_dir / "audio" / f"{file_id}_{name}"


def guess_mime_type(file_name: str) -> str:
    suffix = Path(file_name).suffix.lower()
    return MIME_BY_EXTENSION.get(suffix, "audio/mp4")


# --------------------------------------------------------------------------- state files


def load_json(path: Path, default: Any) -> Any:
    try:
        with path.open("r", encoding="utf-8") as fh:
            return json.load(fh)
    except FileNotFoundError:
        return default
    except (json.JSONDecodeError, OSError):
        return default


def save_json_atomic(path: Path, data: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    with tmp.open("w", encoding="utf-8") as fh:
        json.dump(data, fh, ensure_ascii=False, indent=2)
    tmp.replace(path)


def load_processed_ids(path: Path) -> set[str]:
    data = load_json(path, {"ids": []})
    if isinstance(data, list):
        return {str(x) for x in data if str(x).strip()}
    if isinstance(data, dict):
        ids = data.get("ids")
        if isinstance(ids, list):
            return {str(x) for x in ids if str(x).strip()}
    return set()


def save_processed_ids(path: Path, ids: set[str]) -> None:
    save_json_atomic(path, {"ids": sorted(ids), "updatedAt": iso_now()})


def load_calls(path: Path) -> list[dict]:
    data = load_json(path, [])
    if isinstance(data, dict):
        data = data.get("calls", [])
    if not isinstance(data, list):
        return []
    return [c for c in data if isinstance(c, dict) and c.get("id")]


def upsert_calls(calls: list[dict], new_calls: Iterable[dict]) -> list[dict]:
    index = {str(c.get("id")): i for i, c in enumerate(calls)}
    for call in new_calls:
        call_id = str(call.get("id") or "")
        if not call_id:
            continue
        if call_id in index:
            calls[index[call_id]] = call
        else:
            index[call_id] = len(calls)
            calls.append(call)
    calls.sort(key=lambda c: str(c.get("recordedAt") or ""), reverse=True)
    return calls


# --------------------------------------------------------------------------- Gemini


def parse_model_json(text: str) -> dict:
    raw = (text or "").strip()
    if not raw:
        return {}
    fence = re.match(r"^```(?:json)?\s*(.*?)\s*```$", raw, re.S | re.I)
    if fence:
        raw = fence.group(1).strip()
    try:
        data = json.loads(raw)
        if isinstance(data, dict):
            return data
    except json.JSONDecodeError:
        pass
    start = raw.find("{")
    end = raw.rfind("}")
    if start != -1 and end > start:
        try:
            data = json.loads(raw[start : end + 1])
            if isinstance(data, dict):
                return data
        except json.JSONDecodeError:
            return {}
    return {}


def _response_text(response: dict) -> str:
    candidates = response.get("candidates") or []
    if not candidates:
        return ""
    parts = ((candidates[0] or {}).get("content") or {}).get("parts") or []
    return "".join(str(p.get("text") or "") for p in parts if isinstance(p, dict)).strip()


def _open_json(
    url: str,
    *,
    method: str = "POST",
    headers: dict | None = None,
    body: Any = None,
    timeout: int = 180,
    opener: Callable[..., Any] = urllib.request.urlopen,
) -> tuple[dict, dict]:
    """Send a JSON request; return (parsed_json, response_headers)."""
    data = None
    if body is not None:
        data = body if isinstance(body, (bytes, bytearray)) else json.dumps(body).encode("utf-8")
    req = urllib.request.Request(url, data=data, method=method, headers=headers or {})
    with opener(req, timeout=timeout) as resp:
        raw = resp.read()
        resp_headers = {str(k).lower(): v for k, v in dict(getattr(resp, "headers", {}) or {}).items()}
        parsed = json.loads(raw.decode("utf-8") or "{}") if raw else {}
        if not isinstance(parsed, dict):
            parsed = {"result": parsed}
        return parsed, resp_headers


def build_extraction_prompt(file_meta: dict, today: str | None = None) -> str:
    today = today or datetime.now().strftime("%Y-%m-%d")
    return EXTRACTION_PROMPT.format(
        today=today,
        file_name=str(file_meta.get("name") or ""),
        recorded_at=str(file_meta.get("modifiedTime") or file_meta.get("createdTime") or ""),
    )


def build_generate_body(prompt: str, audio_part: dict) -> dict:
    return {
        "contents": [{"role": "user", "parts": [{"text": prompt}, audio_part]}],
        "generationConfig": {"temperature": 0.2, "maxOutputTokens": 8192, "responseMimeType": "application/json"},
    }


def extract_with_inline(
    api_key: str,
    audio_bytes: bytes,
    mime_type: str,
    prompt: str,
    *,
    opener: Callable[..., Any] = urllib.request.urlopen,
    model: str = GEMINI_MODEL,
) -> dict:
    url = f"{GEMINI_API_BASE}/v1beta/models/{model}:generateContent"
    audio_part = {
        "inline_data": {
            "mime_type": mime_type,
            "data": base64.b64encode(audio_bytes).decode("ascii"),
        }
    }
    body = build_generate_body(prompt, audio_part)
    response, _ = _open_json(
        url,
        headers={"Content-Type": "application/json", "x-goog-api-key": api_key},
        body=body,
        timeout=300,
        opener=opener,
    )
    return parse_model_json(_response_text(response))


def upload_file_to_gemini(
    api_key: str,
    audio_path: Path,
    mime_type: str,
    *,
    opener: Callable[..., Any] = urllib.request.urlopen,
) -> dict:
    """Resumable upload via the Gemini Files API. Returns the file object."""
    size = audio_path.stat().st_size
    start_url = f"{GEMINI_API_BASE}/upload/v1beta/files"
    start_headers = {
        "Content-Type": "application/json",
        "x-goog-api-key": api_key,
        "X-Goog-Upload-Protocol": "resumable",
        "X-Goog-Upload-Command": "start",
        "X-Goog-Upload-Header-Content-Length": str(size),
        "X-Goog-Upload-Header-Content-Type": mime_type,
    }
    req = urllib.request.Request(
        start_url,
        data=json.dumps({"file": {"displayName": audio_path.name}}).encode("utf-8"),
        method="POST",
        headers=start_headers,
    )
    with opener(req, timeout=60) as resp:
        headers = {str(k).lower(): v for k, v in dict(getattr(resp, "headers", {}) or {}).items()}
        resp.read()
    upload_url = headers.get("x-goog-upload-url")
    if not upload_url:
        raise RuntimeError("Gemini Files API did not return an upload URL")

    audio_bytes = audio_path.read_bytes()
    upload_req = urllib.request.Request(
        upload_url,
        data=audio_bytes,
        method="PUT",
        headers={
            "Content-Type": mime_type,
            "Content-Length": str(len(audio_bytes)),
            "x-goog-api-key": api_key,
            "X-Goog-Upload-Offset": "0",
            "X-Goog-Upload-Command": "upload, finalize",
        },
    )
    with opener(upload_req, timeout=300) as resp:
        raw = resp.read()
        data = json.loads(raw.decode("utf-8") or "{}") if raw else {}
    file_obj = data.get("file") if isinstance(data, dict) else None
    if not isinstance(file_obj, dict):
        raise RuntimeError("Gemini Files API upload returned no file object")
    return file_obj


def wait_for_file_active(
    api_key: str,
    file_obj: dict,
    *,
    opener: Callable[..., Any] = urllib.request.urlopen,
    sleep: Callable[[float], None] = time.sleep,
    max_wait_s: float = 90.0,
    poll_s: float = 2.0,
) -> dict:
    name = str(file_obj.get("name") or "")
    state = str(file_obj.get("state") or "ACTIVE").upper()
    waited = 0.0
    while state != "ACTIVE" and name and waited < max_wait_s:
        sleep(poll_s)
        waited += poll_s
        url = f"{GEMINI_API_BASE}/v1beta/{name}"
        req = urllib.request.Request(url, method="GET", headers={"x-goog-api-key": api_key})
        with opener(req, timeout=60) as resp:
            raw = resp.read()
            data = json.loads(raw.decode("utf-8") or "{}") if raw else {}
        state = str(data.get("state") or "ACTIVE").upper()
        if state == "FAILED":
            raise RuntimeError("Gemini file processing failed")
        file_obj = {**file_obj, **data}
    return file_obj


def delete_gemini_file(
    api_key: str,
    file_name: str,
    *,
    opener: Callable[..., Any] = urllib.request.urlopen,
) -> None:
    if not file_name:
        return
    try:
        url = f"{GEMINI_API_BASE}/v1beta/{file_name}"
        req = urllib.request.Request(url, method="DELETE", headers={"x-goog-api-key": api_key})
        with opener(req, timeout=30) as resp:
            resp.read()
    except Exception:  # cleanup is best-effort
        pass


def extract_from_audio(
    api_key: str,
    audio_path: Path,
    file_meta: dict,
    *,
    opener: Callable[..., Any] = urllib.request.urlopen,
    sleep: Callable[[float], None] = time.sleep,
    force_inline: bool | None = None,
    model: str = GEMINI_MODEL,
    today: str | None = None,
) -> dict:
    """Send one audio file to Gemini and return the raw extraction dict."""
    prompt = build_extraction_prompt(file_meta, today=today)
    mime_type = guess_mime_type(audio_path.name)
    size = audio_path.stat().st_size
    if force_inline is None:
        force_inline = os.environ.get("CALL_FORCE_INLINE", "").strip() == "1"

    if force_inline or size <= INLINE_LIMIT_BYTES:
        audio_bytes = audio_path.read_bytes()
        return extract_with_inline(api_key, audio_bytes, mime_type, prompt, opener=opener, model=model)

    file_obj = upload_file_to_gemini(api_key, audio_path, mime_type, opener=opener)
    file_name = str(file_obj.get("name") or "")
    try:
        file_obj = wait_for_file_active(api_key, file_obj, opener=opener, sleep=sleep)
        audio_part = {
            "file_data": {
                "mime_type": file_obj.get("mimeType") or mime_type,
                "file_uri": file_obj.get("uri") or "",
            }
        }
        url = f"{GEMINI_API_BASE}/v1beta/models/{model}:generateContent"
        body = build_generate_body(prompt, audio_part)
        response, _ = _open_json(
            url,
            headers={"Content-Type": "application/json", "x-goog-api-key": api_key},
            body=body,
            timeout=300,
            opener=opener,
        )
        return parse_model_json(_response_text(response))
    finally:
        delete_gemini_file(api_key, file_name, opener=opener)


# --------------------------------------------------------------------------- normalization


def _clean_str(value: Any, max_len: int = 8000) -> str:
    if isinstance(value, bool):
        return ""
    if isinstance(value, (int, float)):
        return str(value)[:max_len]
    if not isinstance(value, str):
        return ""
    return value.strip()[:max_len]


def _clean_list(value: Any, max_items: int = 50, max_len: int = 500) -> list[str]:
    if isinstance(value, str):
        value = [value]
    if not isinstance(value, list):
        return []
    out = []
    for item in value:
        s = _clean_str(item, max_len)
        if s:
            out.append(s)
        if len(out) >= max_items:
            break
    return out


def _file_timestamp(file_meta: dict) -> str:
    raw = _clean_str(file_meta.get("modifiedTime") or file_meta.get("createdTime") or "", 64)
    if raw:
        return raw
    return iso_now()


def normalize_extraction(raw: dict, file_meta: dict, now: datetime | None = None) -> dict:
    """Turn Gemini's JSON (or partial junk) into the server's call record shape."""
    raw = raw if isinstance(raw, dict) else {}
    file_id = _clean_str(file_meta.get("id"), 200)
    file_name = _clean_str(file_meta.get("name"), 300)
    if not file_id:
        raise ValueError("file id is required to build a call record")
    processed_at = (now or datetime.now(timezone.utc)).strftime("%Y-%m-%dT%H:%M:%S.000Z")

    title = _clean_str(raw.get("title"), 200)
    if not title:
        title = Path(file_name).stem if file_name else "제목 없는 통화"

    participants = []
    raw_participants = raw.get("participants", raw.get("speakers", []))
    if isinstance(raw_participants, str):
        raw_participants = [raw_participants]
    if isinstance(raw_participants, list):
        for p in raw_participants[:20]:
            s = _clean_str(p, 80)
            if s:
                participants.append(s)

    action_items = _clean_list(raw.get("actionItems", raw.get("action_items", [])), 50, 500)

    events = []
    raw_events = raw.get("events", [])
    if isinstance(raw_events, list):
        for item in raw_events[:50]:
            if not isinstance(item, dict):
                continue
            event = {
                "title": _clean_str(item.get("title", item.get("name", "")), 200),
                "date": _clean_str(item.get("date", ""), 40),
                "time": _clean_str(item.get("time", ""), 40),
                "location": _clean_str(item.get("location", item.get("place", "")), 200),
            }
            if any(event.values()):
                events.append(event)

    transcript = []
    chars = 0
    raw_transcript = raw.get("transcript", [])
    if isinstance(raw_transcript, list):
        for item in raw_transcript:
            if len(transcript) >= MAX_TRANSCRIPT_LINES or chars >= MAX_TRANSCRIPT_CHARS:
                break
            if not isinstance(item, dict):
                continue
            text = _clean_str(item.get("text", item.get("content", "")), 5000)
            if not text:
                continue
            speaker = _clean_str(item.get("speaker", item.get("role", "")), 80) or "화자"
            transcript.append({"speaker": speaker, "text": text})
            chars += len(text)

    return {
        "id": file_id,
        "fileName": file_name,
        "recordedAt": _file_timestamp(file_meta),
        "title": title,
        "participants": participants,
        "summary": _clean_str(raw.get("summary"), 8000),
        "actionItems": action_items,
        "events": events,
        "transcript": transcript,
        "processedAt": processed_at,
    }


def event_candidates(call: dict) -> list[dict]:
    out = []
    for event in call.get("events", []):
        if not isinstance(event, dict):
            continue
        out.append(
            {
                "callId": call.get("id", ""),
                "fileName": call.get("fileName", ""),
                "callTitle": call.get("title", ""),
                "title": event.get("title", ""),
                "date": event.get("date", ""),
                "time": event.get("time", ""),
                "location": event.get("location", ""),
            }
        )
    return out


# --------------------------------------------------------------------------- server sync


def sync_to_server(
    server_url: str,
    access_key: str,
    calls: list[dict],
    *,
    opener: Callable[..., Any] = urllib.request.urlopen,
    timeout: int = 30,
) -> dict:
    url = server_url.rstrip("/") + "/calls/sync"
    body = json.dumps({"calls": calls}, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=body,
        method="POST",
        headers={"Content-Type": "application/json", "x-access-key": access_key},
    )
    with opener(req, timeout=timeout) as resp:
        raw = resp.read()
        return json.loads(raw.decode("utf-8") or "{}") if raw else {}


# --------------------------------------------------------------------------- main flow


def run(env: dict | None = None, *, limit: int | None = None) -> dict:
    env = dict(os.environ) if env is None else env
    api_key = str(env.get("GEMINI_API_KEY", "")).strip()
    server_url = str(env.get("CALL_SERVER_URL", "")).strip()
    access_key = str(env.get("CALL_ACCESS_KEY", "")).strip()
    data_dir = Path(env.get("CALL_DATA_DIR", "").strip() or default_data_dir())

    result: dict[str, Any] = {
        "ok": True,
        "processed": [],
        "skipped": 0,
        "new_events": [],
        "errors": [],
        "calls_total": 0,
        "synced": False,
    }

    if not api_key:
        result["ok"] = False
        result["errors"].append({"stage": "config", "error": "GEMINI_API_KEY is not set"})
        return result

    calls_path = data_dir / "calls.json"
    processed_path = data_dir / "processed_ids.json"
    calls = load_calls(calls_path)
    processed_ids = load_processed_ids(processed_path)

    try:
        files = list_drive_files(DRIVE_FOLDER_ID, GOOGLE_ACCOUNT)
    except Exception as exc:  # noqa: BLE001 - report and stop
        result["ok"] = False
        result["errors"].append({"stage": "drive_list", "error": str(exc)})
        result["calls_total"] = len(calls)
        return result

    audio_files = [f for f in files if isinstance(f, dict) and is_audio_file(f)]
    new_files = select_new_files(files, processed_ids)
    if limit is not None:
        new_files = new_files[: max(0, limit)]
    result["skipped"] = max(0, len(audio_files) - len(new_files))

    for file_meta in new_files:
        file_id = str(file_meta.get("id") or "")
        file_name = str(file_meta.get("name") or "")
        try:
            out_path = audio_output_path(data_dir, file_meta)
            download_file(file_meta, out_path, account=GOOGLE_ACCOUNT)
            try:
                raw = extract_from_audio(api_key, out_path, file_meta)
            finally:
                try:
                    out_path.unlink()
                except OSError:
                    pass
            call = normalize_extraction(raw, file_meta)
            upsert_calls(calls, [call])
            processed_ids.add(file_id)
            save_json_atomic(processed_path, {"ids": sorted(processed_ids), "updatedAt": iso_now()})
            save_json_atomic(calls_path, calls)
            result["processed"].append({"id": call["id"], "fileName": call["fileName"], "title": call["title"]})
            result["new_events"].extend(event_candidates(call))
        except Exception as exc:  # noqa: BLE001 - one bad file must not stop the batch
            result["ok"] = False
            result["errors"].append({"stage": "process", "id": file_id, "fileName": file_name, "error": str(exc)})

    result["calls_total"] = len(calls)

    if server_url and calls:
        try:
            sync_resp = sync_to_server(server_url, access_key, calls)
            result["synced"] = True
            result["server"] = sync_resp
        except Exception as exc:  # noqa: BLE001
            result["ok"] = False
            result["errors"].append({"stage": "sync", "error": str(exc)})

    return result


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Process Google Drive CallRecordings and sync them to the Call Assistant server.")
    parser.add_argument("--limit", type=int, default=None, help="Process at most N new files this run")
    args = parser.parse_args(argv)

    result = run(limit=args.limit)
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0 if result.get("ok") else 1


if __name__ == "__main__":
    sys.exit(main())
