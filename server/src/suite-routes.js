'use strict';

/**
 * G2 Suite routes (`/suite/*`) — Live (AI 대화) + 실전형 회의록 (전체 검색 포함)
 * + 모바일 웹 대시보드.
 *
 * Everything here is additive: existing routes (/calls, /pickle, /cal, /nh,
 * /g2-control, /dcast) are untouched. `handle()` returns false for every path
 * outside `/suite` so app.js can keep dispatching as before.
 *
 * Authentication: same ACCESS_KEY as the relay, sent as `x-access-key`,
 * `Authorization: Bearer <key>`, or `?code=<key>` (used by <audio src> and
 * download links in the web dashboard). The static dashboard page itself is
 * public; it asks for the code and stores it in localStorage.
 *
 * Live (`/suite/live/*`)
 *   GET    /suite/live/state?afterSeq=&limit=   settings + messages (ascending)
 *   POST   /suite/live/text     { text, source? }  (mode defaults to chat)
 *   POST   /suite/live/audio    audio (base64 JSON or raw body)
 *   POST   /suite/live/tts      { enabled? }  toggle/set phone TTS (glasses long-press)
 *   POST   /suite/live/settings { ttsEnabled? }  (legacy mode/pair still accepted)
 *   DELETE /suite/live/history
 *   Note: the legacy `translate` mode is kept for API backward compatibility
 *   only; the dashboard and glasses app no longer expose it and every call
 *   that omits `mode` runs as `chat`.
 *
 * Meetings (`/suite/meetings/*`)
 *   GET    /suite/meetings?q=keyword         list (q → full-text search with snippets)
 *   POST   /suite/meetings/upload            audio upload (JSON base64 or raw)
 *   POST   /suite/meetings/stream/start      { title?, mimeType?: audio/pcm, sampleRate? }
 *   POST   /suite/meetings/stream/:id/chunk  raw PCM / container chunk (30 s each)
 *   POST   /suite/meetings/stream/:id/finish { title?, bookmarks?: [{sec,label}], durationSec? }
 *   POST   /suite/meetings/stream/:id/cancel
 *   GET    /suite/meetings/:id
 *   PATCH  /suite/meetings/:id               { title?, bookmarks? }
 *   DELETE /suite/meetings/:id
 *   GET    /suite/meetings/:id/audio         HTTP Range supported (206)
 *   POST   /suite/meetings/:id/bookmarks     { sec, label? }
 *   PATCH  /suite/meetings/:id/speakers      rename speakers / reassign utterances
 *   POST   /suite/meetings/:id/resummarize   { excludeSpeakers?, excludeUtteranceIds? }
 *   POST   /suite/meetings/:id/ask           { question } -> answer + evidence
 *   POST   /suite/meetings/:id/analyze       retry AI analysis from the stored audio
 *   GET    /suite/meetings/:id/markdown      Markdown download
 *
 * Global AI search (기록몽)
 *   POST   /suite/ask                        { question } -> AI answer over every
 *                                            meeting + evidence [{meetingId,title,
 *                                            recordedAt,sec,speaker,quote}]
 *
 * Groups (`/suite/groups`)
 *   GET /suite/groups, POST /suite/groups, GET/PATCH/DELETE /suite/groups/:id,
 *   POST /suite/groups/:id/summarize
 *
 * Backup
 *   GET  /suite/backup?audio=1
 *   POST /suite/backup/import   { data | raw backup, mode?: merge|replace }
 *
 * State persists to SUITE_DB_PATH (default /tmp/suite-db.json); audio files to
 * SUITE_AUDIO_DIR (default /tmp/suite-audio). Render's free plan wipes /tmp on
 * restart, hence the JSON export/import backup in the dashboard.
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { pcmToWav, decodeBase64Audio, prepareAudioForGemini } = require('./audio');
const { DEFAULT_MODEL } = require('./ask');
const {
  resolvePair,
  pairLabel,
  ttsLangFor,
  detectLanguage,
  formatClock,
  liveChatWithGemini,
  liveChatAudioWithGemini,
  liveTranslateWithGemini,
  liveTranslateAudioWithGemini,
  analyzeMeetingWithGemini,
  resummarizeWithGemini,
  askMeetingWithGemini,
  fallbackMeetingAnswer,
  askAllMeetingsWithGemini,
  fallbackGlobalAnswer,
  summarizeGroupWithGemini,
} = require('./suite-gemini');

const SERVICE_NAME = 'g2-suite';
const SERVICE_VERSION = '0.1.0';

const MAX_JSON_BYTES = 512 * 1024;
const MAX_UPLOAD_JSON_BYTES = 32 * 1024 * 1024;
const MAX_AUDIO_BYTES = 24 * 1024 * 1024;
const MAX_CHUNK_BYTES = 12 * 1024 * 1024;
const MAX_STREAM_BYTES = 240 * 1024 * 1024;
const MAX_QUESTION_CHARS = 1000;
const MAX_LIVE_MESSAGES = 200;
const MAX_UTTERANCES_MARKDOWN = 2000;
const MIN_MEETING_SECONDS = 5;
const DEFAULT_SAMPLE_RATE = 16_000;

const SUITE_CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, x-access-key, Authorization, Range',
  'Access-Control-Expose-Headers': 'Content-Range, Accept-Ranges, Content-Length, Content-Disposition',
  'Access-Control-Max-Age': '600',
};

const MIME_BY_EXT = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
};

const AUDIO_EXT_BY_MIME = [
  [/wav|x-wav|wave/, 'wav'],
  [/webm/, 'webm'],
  [/ogg|opus/, 'ogg'],
  [/mpeg|mp3/, 'mp3'],
  [/mp4|m4a|aac/, 'm4a'],
  [/flac/, 'flac'],
  [/pcm/, 'pcm'],
];

const VALID_LIVE_MODES = ['chat', 'translate'];

// ------------------------------------------------------------------ helpers

function timingSafeKeyEquals(provided, expected) {
  if (!expected) return true;
  if (typeof provided !== 'string' || provided.length === 0) return false;
  const a = crypto.createHash('sha256').update(provided, 'utf8').digest();
  const b = crypto.createHash('sha256').update(expected, 'utf8').digest();
  return crypto.timingSafeEqual(a, b);
}

function genId(prefix) {
  return `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
}

function str(value, max) {
  if (typeof value === 'number' && Number.isFinite(value)) value = String(value);
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!max || trimmed.length <= max) return trimmed;
  return trimmed.slice(0, max).trim();
}

function num(value, fallback = 0) {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function roundSec(value) {
  return Math.round(Math.max(0, num(value, 0)) * 10) / 10;
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

/** 2026-12-29 21:40 in Asia/Seoul (KST), independent of the container TZ. */
function formatKst(ms) {
  const d = new Date(num(ms, 0) + 9 * 3600 * 1000);
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())} ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}`;
}

function defaultMeetingTitle(ms) {
  return `회의 ${formatKst(ms)}`;
}

function parseJsonBuffer(buffer) {
  const raw = buffer.toString('utf8').trim();
  if (!raw) {
    const err = new Error('Empty body');
    err.status = 400;
    throw err;
  }
  try {
    return JSON.parse(raw);
  } catch {
    const err = new Error('Invalid JSON');
    err.status = 400;
    throw err;
  }
}

function readBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let aborted = false;
    req.on('data', (chunk) => {
      if (aborted) return;
      total += chunk.length;
      if (total > maxBytes) {
        aborted = true;
        const err = new Error('Payload too large');
        err.status = 413;
        reject(err);
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (aborted) return;
      resolve(Buffer.concat(chunks));
    });
    req.on('error', (err) => reject(Object.assign(err, { status: 400 })));
  });
}

function isJsonContentType(contentType) {
  return String(contentType || '').split(';')[0].trim().toLowerCase() === 'application/json';
}

function extForMime(mimeType) {
  const value = String(mimeType || '').toLowerCase();
  for (const [pattern, ext] of AUDIO_EXT_BY_MIME) {
    if (pattern.test(value)) return ext;
  }
  return 'bin';
}

function normalizeMime(value) {
  const raw = String(value || '').split(';')[0].trim().toLowerCase();
  if (!raw || raw === 'application/octet-stream') return '';
  if (raw === 'audio/x-wav' || raw === 'audio/wave' || raw === 'wav') return 'audio/wav';
  if (raw === 'audio/mp3' || raw === 'mp3') return 'audio/mpeg';
  if (raw === 'audio/x-m4a' || raw === 'audio/m4a' || raw === 'm4a') return 'audio/mp4';
  if (raw === 'audio/opus' || raw === 'opus') return 'audio/ogg';
  if (raw === 'webm') return 'audio/webm';
  if (raw.startsWith('audio/')) return raw;
  return raw;
}

/** Duration of a RIFF/WAVE buffer from its header, or 0 when unknown. */
function wavDurationSeconds(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 44) return 0;
  if (buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WAVE') return 0;
  let offset = 12;
  let byteRate = 0;
  let dataSize = 0;
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString('ascii', offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    if (id === 'fmt ' && offset + 8 + 16 <= buffer.length) {
      byteRate = buffer.readUInt32LE(offset + 16);
    } else if (id === 'data') {
      dataSize = Math.min(size, buffer.length - offset - 8);
      break;
    }
    offset += 8 + size + (size % 2);
  }
  if (byteRate > 0 && dataSize > 0) return dataSize / byteRate;
  return 0;
}

function normalizeBookmarks(raw, durationSec = 0) {
  const list = Array.isArray(raw) ? raw : [];
  const out = [];
  for (const item of list) {
    if (out.length >= 200) break;
    let sec = NaN;
    let label = '';
    if (typeof item === 'number') sec = item;
    else if (typeof item === 'string') {
      const [a, ...rest] = item.split(':');
      sec = Number(a);
      if (rest.length) label = rest.join(':').trim();
    } else if (item && typeof item === 'object') {
      sec = num(item.sec ?? item.time ?? item.at ?? item.seconds, NaN);
      label = str(item.label ?? item.note ?? item.text ?? '', 80);
    }
    if (!Number.isFinite(sec) || sec < 0) continue;
    let value = Math.round(sec * 10) / 10;
    if (durationSec > 0) value = Math.min(value, Math.round(durationSec * 10) / 10);
    out.push({ id: `b${out.length + 1}`, sec: value, label: label || '중요 시점' });
  }
  return out;
}

// ------------------------------------------------------------------ store

function defaultDb() {
  return {
    version: 1,
    updatedAt: 0,
    live: {
      settings: { mode: 'chat', pair: 'ko-en', ttsEnabled: false, updatedAt: 0 },
      seq: 0,
      messages: [],
    },
    meetings: [],
    groups: [],
  };
}

function normalizeLiveSettings(raw) {
  const s = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const mode = VALID_LIVE_MODES.includes(s.mode) ? s.mode : 'chat';
  const [a, b] = resolvePair(s.pair ?? 'ko-en');
  return {
    mode,
    pair: `${a}-${b}`,
    ttsEnabled: s.ttsEnabled === true,
    updatedAt: num(s.updatedAt, 0),
  };
}

function normalizeInsightItems(list, prefix) {
  const out = [];
  if (!Array.isArray(list)) return out;
  for (const item of list) {
    if (out.length >= 100) break;
    if (!item || typeof item !== 'object') continue;
    const text = str(item.text ?? item.task ?? item.label ?? '', 500);
    if (!text) continue;
    const entry = { id: str(item.id, 16) || `${prefix}${out.length + 1}`, text };
    if (typeof item.owner === 'string' && item.owner.trim()) entry.owner = str(item.owner, 80);
    if (typeof item.due === 'string' && item.due.trim()) entry.due = str(item.due, 80);
    if (typeof item.source === 'string' && item.source.trim()) entry.source = str(item.source, 120);
    entry.evidence = Array.isArray(item.evidence)
      ? item.evidence.slice(0, 5).map((e) => ({
          utteranceId: e && e.utteranceId ? str(e.utteranceId, 16) : null,
          sec: roundSec(e?.sec ?? 0),
          quote: str(e?.quote ?? '', 240),
        }))
      : [];
    out.push(entry);
  }
  return out;
}

/** One analysis version (분석 1, 분석 2 …) kept in the meeting's analysis history. */
function normalizeAnalysisEntry(raw, index = 0) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const version = Math.max(1, Math.trunc(num(raw.version, index + 1)));
  const id = str(raw.id, 40) || `an${version}`;
  const excludedRaw = raw.excluded && typeof raw.excluded === 'object' ? raw.excluded : {};
  const source = ['audio', 'resummarize', 'import'].includes(raw.source) ? raw.source : 'audio';
  return {
    id,
    version,
    label: str(raw.label, 40) || `분석 ${version}`,
    createdAt: num(raw.createdAt, 0),
    model: str(raw.model, 80),
    source,
    summary: str(raw.summary ?? '', 8000),
    decisions: normalizeInsightItems(raw.decisions, 'd'),
    actionItems: normalizeInsightItems(raw.actionItems, 'a'),
    openItems: normalizeInsightItems(raw.openItems, 'o'),
    excluded: {
      speakers: Array.isArray(excludedRaw.speakers) ? excludedRaw.speakers.map((s) => str(s, 40)).filter(Boolean) : [],
      utteranceIds: Array.isArray(excludedRaw.utteranceIds) ? excludedRaw.utteranceIds.map((s) => str(s, 16)).filter(Boolean) : [],
    },
  };
}

function isExcludedBy(meeting, utterance, excluded) {
  if (!excluded) return false;
  if (Array.isArray(excluded.utteranceIds) && excluded.utteranceIds.includes(utterance.id)) return true;
  if (Array.isArray(excluded.speakers)) {
    if (excluded.speakers.includes(utterance.speaker)) return true;
    const sp = (meeting.speakers || []).find((s) => s.id === utterance.speaker);
    if (sp && excluded.speakers.includes(sp.name)) return true;
  }
  return false;
}

/** Point the meeting's headline fields (summary / decisions / … / excluded) at the primary analysis. */
function applyPrimaryAnalysis(meeting) {
  if (!Array.isArray(meeting.analyses) || meeting.analyses.length === 0) {
    meeting.primaryAnalysisId = '';
    return null;
  }
  let primary = meeting.analyses.find((a) => a.id === meeting.primaryAnalysisId);
  if (!primary) primary = meeting.analyses[meeting.analyses.length - 1];
  meeting.primaryAnalysisId = primary.id;
  meeting.summary = primary.summary;
  meeting.decisions = primary.decisions;
  meeting.actionItems = primary.actionItems;
  meeting.openItems = primary.openItems;
  meeting.excluded = { speakers: [...primary.excluded.speakers], utteranceIds: [...primary.excluded.utteranceIds] };
  return primary;
}

function normalizeMeetingRecord(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = str(raw.id, 80) || genId('mt');
  const utterances = [];
  if (Array.isArray(raw.utterances)) {
    for (const u of raw.utterances) {
      if (utterances.length >= 2000) break;
      if (!u || typeof u !== 'object') continue;
      const text = str(u.text, 2000);
      if (!text) continue;
      const startSec = roundSec(u.startSec ?? u.start_sec ?? 0);
      let endSec = roundSec(u.endSec ?? u.end_sec ?? startSec + 1);
      if (endSec < startSec) endSec = startSec;
      utterances.push({
        id: str(u.id, 16) || `u${utterances.length + 1}`,
        startSec,
        endSec,
        speaker: str(u.speaker, 40) || '화자 1',
        text,
      });
    }
  }
  utterances.forEach((u, i) => {
    if (!u.id) u.id = `u${i + 1}`;
  });
  const speakers = [];
  const seen = new Set();
  const addSpeaker = (id, name) => {
    const cleanId = str(id, 40);
    if (!cleanId || seen.has(cleanId)) return;
    seen.add(cleanId);
    speakers.push({ id: cleanId, name: str(name, 40) || cleanId });
  };
  if (Array.isArray(raw.speakers)) {
    for (const s of raw.speakers) {
      if (typeof s === 'string') addSpeaker(s, s);
      else if (s && typeof s === 'object') addSpeaker(s.id ?? s.label ?? s.speaker, s.name ?? s.id ?? s.label ?? s.speaker);
    }
  }
  for (const u of utterances) addSpeaker(u.speaker, u.speaker);

  const excludedRaw = raw.excluded && typeof raw.excluded === 'object' ? raw.excluded : {};
  const meeting = {
    id,
    title: str(raw.title, 120) || '제목 없는 회의',
    titleAuto: raw.titleAuto !== false,
    createdAt: num(raw.createdAt, 0),
    updatedAt: num(raw.updatedAt, num(raw.createdAt, 0)),
    recordedAt: str(raw.recordedAt, 40) || '',
    durationSec: roundSec(raw.durationSec ?? 0),
    status: ['recording', 'processing', 'done', 'error'].includes(raw.status) ? raw.status : 'done',
    error: str(raw.error ?? '', 400),
    mimeType: str(raw.mimeType, 60) || '',
    audioFile: str(raw.audioFile, 120),
    audioBytes: num(raw.audioBytes, 0),
    origin: str(raw.origin, 30) || 'upload',
    bookmarks: normalizeBookmarks(raw.bookmarks, 0),
    speakers,
    utterances,
    summary: str(raw.summary ?? '', 8000),
    decisions: normalizeInsightItems(raw.decisions, 'd'),
    actionItems: normalizeInsightItems(raw.actionItems, 'a'),
    openItems: normalizeInsightItems(raw.openItems, 'o'),
    keyMoments: Array.isArray(raw.keyMoments)
      ? raw.keyMoments.slice(0, 50).map((k) => ({
          sec: roundSec(k?.sec ?? 0),
          label: str(k?.label ?? '', 80) || '중요 시점',
          summary: str(k?.summary ?? '', 400),
        }))
      : [],
    excluded: {
      speakers: Array.isArray(excludedRaw.speakers) ? excludedRaw.speakers.map((s) => str(s, 40)).filter(Boolean) : [],
      utteranceIds: Array.isArray(excludedRaw.utteranceIds) ? excludedRaw.utteranceIds.map((s) => str(s, 16)).filter(Boolean) : [],
    },
    model: str(raw.model ?? '', 80),
    analyzedAt: num(raw.analyzedAt, 0),
    resummarizedAt: num(raw.resummarizedAt, 0),
  };

  // Analysis history: every analysis / re-summary is kept as a version.
  // Backups or records from before versioning fall back to a single version 1
  // built from the headline fields.
  const analyses = (Array.isArray(raw.analyses) ? raw.analyses : []).map(normalizeAnalysisEntry).filter(Boolean);
  if (
    analyses.length === 0 &&
    (meeting.summary || meeting.decisions.length || meeting.actionItems.length || meeting.openItems.length)
  ) {
    analyses.push({
      id: 'an1',
      version: 1,
      label: '분석 1',
      createdAt: num(raw.analyzedAt, meeting.createdAt),
      model: meeting.model,
      source: 'audio',
      summary: meeting.summary,
      decisions: meeting.decisions,
      actionItems: meeting.actionItems,
      openItems: meeting.openItems,
      excluded: { speakers: [...meeting.excluded.speakers], utteranceIds: [...meeting.excluded.utteranceIds] },
    });
  }
  meeting.analyses = analyses;
  meeting.primaryAnalysisId = '';
  const preferred = str(raw.primaryAnalysisId, 40);
  if (preferred && analyses.some((a) => a.id === preferred)) meeting.primaryAnalysisId = preferred;
  else if (analyses.length > 0) meeting.primaryAnalysisId = analyses[analyses.length - 1].id;
  applyPrimaryAnalysis(meeting);
  return meeting;
}

function normalizeGroupRecord(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = str(raw.id, 80) || genId('grp');
  const meetingIds = Array.isArray(raw.meetingIds) ? [...new Set(raw.meetingIds.map((x) => str(x, 80)).filter(Boolean))] : [];
  const items = (list, prefix) =>
    (Array.isArray(list) ? list : [])
      .filter((x) => x && typeof x === 'object' && str(x.text ?? '', 500))
      .slice(0, 100)
      .map((x, i) => {
        const entry = { id: str(x.id, 16) || `${prefix}${i + 1}`, text: str(x.text, 500) };
        if (typeof x.owner === 'string' && x.owner.trim()) entry.owner = str(x.owner, 80);
        if (typeof x.due === 'string' && x.due.trim()) entry.due = str(x.due, 80);
        if (typeof x.source === 'string' && x.source.trim()) entry.source = str(x.source, 120);
        return entry;
      });
  return {
    id,
    name: str(raw.name, 100) || '새 묶음',
    meetingIds,
    createdAt: num(raw.createdAt, 0),
    updatedAt: num(raw.updatedAt, num(raw.createdAt, 0)),
    summary: str(raw.summary ?? '', 8000),
    decisions: items(raw.decisions, 'gd'),
    actionItems: items(raw.actionItems, 'ga'),
    openItems: items(raw.openItems, 'go'),
    summarizedAt: num(raw.summarizedAt, 0),
    model: str(raw.model ?? '', 80),
  };
}

function loadDb(dbPath) {
  const db = defaultDb();
  try {
    const raw = fs.readFileSync(dbPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      db.updatedAt = num(parsed.updatedAt, 0);
      if (parsed.live && typeof parsed.live === 'object') {
        db.live.settings = normalizeLiveSettings(parsed.live.settings);
        db.live.seq = Math.max(0, Math.trunc(num(parsed.live.seq, 0)));
        const messages = Array.isArray(parsed.live.messages) ? parsed.live.messages : [];
        db.live.messages = messages
          .filter((m) => m && typeof m === 'object' && typeof m.text === 'string')
          .slice(-MAX_LIVE_MESSAGES)
          .map((m, i) => ({
            id: str(m.id, 40) || `lm_${i + 1}`,
            seq: Math.trunc(num(m.seq, i + 1)),
            role: m.role === 'assistant' ? 'assistant' : 'user',
            text: str(m.text, 1200),
            lang: str(m.lang, 10) || 'ko',
            speak: m.speak === true,
            mode: VALID_LIVE_MODES.includes(m.mode) ? m.mode : 'chat',
            pair: str(m.pair, 10) || 'ko-en',
            source: str(m.source, 30) || 'web',
            createdAt: num(m.createdAt, 0),
            ...(typeof m.transcript === 'string' && m.transcript.trim() ? { transcript: str(m.transcript, 1200) } : {}),
          }));
        db.live.seq = Math.max(db.live.seq, ...db.live.messages.map((m) => m.seq), 0);
      }
      db.meetings = (Array.isArray(parsed.meetings) ? parsed.meetings : [])
        .map(normalizeMeetingRecord)
        .filter(Boolean)
        .slice(-500);
      db.groups = (Array.isArray(parsed.groups) ? parsed.groups : []).map(normalizeGroupRecord).filter(Boolean).slice(-200);
    }
  } catch {
    /* missing or corrupted db: start empty */
  }
  return db;
}

// ------------------------------------------------------------------ serialization

function speakerNamesMap(meeting) {
  const map = new Map();
  for (const s of meeting.speakers || []) map.set(s.id, s.name || s.id);
  return map;
}

function serializeMeeting(meeting, { full = true, audioExists = true, groups = null } = {}) {
  if (!meeting) return null;
  const names = speakerNamesMap(meeting);
  let groupInfo = null;
  if (Array.isArray(groups)) {
    for (const g of groups) {
      if (!Array.isArray(g.meetingIds)) continue;
      const idx = g.meetingIds.indexOf(meeting.id);
      if (idx !== -1) {
        groupInfo = { id: g.id, name: g.name, order: idx + 1, total: g.meetingIds.length };
        break;
      }
    }
  }
  const base = {
    id: meeting.id,
    title: meeting.title,
    titleAuto: meeting.titleAuto === true,
    createdAt: meeting.createdAt,
    updatedAt: meeting.updatedAt,
    recordedAt: meeting.recordedAt,
    durationSec: meeting.durationSec,
    status: meeting.status,
    error: meeting.error,
    origin: meeting.origin,
    bookmarkCount: meeting.bookmarks.length,
    utteranceCount: meeting.utterances.length,
    speakerCount: meeting.speakers.length,
    decisionCount: meeting.decisions.length,
    actionCount: meeting.actionItems.length,
    openCount: meeting.openItems.length,
    hasAudio: Boolean(meeting.audioFile) && audioExists,
    mimeType: meeting.mimeType,
    audioBytes: meeting.audioBytes,
    groupInfo,
  };
  if (!full) {
    return {
      ...base,
      summaryPreview: meeting.summary ? meeting.summary.slice(0, 180) : '',
      speakers: meeting.speakers.map((s) => ({ ...s })),
    };
  }
  const copyItems = (list) => list.map((d) => ({ ...d, evidence: d.evidence.map((e) => ({ ...e })) }));
  return {
    ...base,
    summary: meeting.summary,
    speakers: meeting.speakers.map((s) => ({ ...s })),
    excluded: {
      speakers: [...meeting.excluded.speakers],
      utteranceIds: [...meeting.excluded.utteranceIds],
    },
    bookmarks: meeting.bookmarks.map((b) => ({ ...b })),
    keyMoments: meeting.keyMoments.map((k) => ({ ...k })),
    decisions: copyItems(meeting.decisions),
    actionItems: copyItems(meeting.actionItems),
    openItems: copyItems(meeting.openItems),
    utterances: meeting.utterances.map((u) => ({
      ...u,
      speakerName: names.get(u.speaker) || u.speaker,
      excluded: isUtteranceExcluded(meeting, u),
    })),
    primaryAnalysisId: meeting.primaryAnalysisId || '',
    analyses: (meeting.analyses || []).map((a) => {
      const excludedCount = meeting.utterances.filter((u) => isExcludedBy(meeting, u, a.excluded)).length;
      return {
        ...a,
        excluded: { speakers: [...a.excluded.speakers], utteranceIds: [...a.excluded.utteranceIds] },
        decisions: copyItems(a.decisions),
        actionItems: copyItems(a.actionItems),
        openItems: copyItems(a.openItems),
        isPrimary: a.id === meeting.primaryAnalysisId,
        includedCount: meeting.utterances.length - excludedCount,
        excludedCount,
      };
    }),
    model: meeting.model,
    analyzedAt: meeting.analyzedAt,
    resummarizedAt: meeting.resummarizedAt,
  };
}

function serializeLiveSettings(settings) {
  const [a, b] = resolvePair(settings.pair);
  return {
    mode: settings.mode,
    pair: `${a}-${b}`,
    pairLabel: pairLabel(`${a}-${b}`),
    ttsEnabled: settings.ttsEnabled === true,
    updatedAt: settings.updatedAt,
  };
}

// ------------------------------------------------------------------ meeting search

const SEARCH_MAX_TERMS = 6;
const SEARCH_SNIPPET_LEN = 120;
const SEARCH_MAX_MATCHES_PER_MEETING = 12;

function searchTermsOf(query) {
  const out = [];
  for (const part of String(query || '').toLowerCase().split(/\s+/)) {
    const term = part.trim();
    if (term && !out.includes(term)) out.push(term);
    if (out.length >= SEARCH_MAX_TERMS) break;
  }
  return out;
}

/** Trim a long text to a window around the first matching term. */
function searchSnippet(text, terms) {
  const raw = String(text || '').replace(/\s+/g, ' ').trim();
  if (!raw) return '';
  const lower = raw.toLowerCase();
  let idx = -1;
  let hitLen = 0;
  for (const term of terms) {
    const i = lower.indexOf(term);
    if (i !== -1 && (idx === -1 || i < idx)) {
      idx = i;
      hitLen = term.length;
    }
  }
  if (idx === -1) return raw.slice(0, SEARCH_SNIPPET_LEN);
  const before = 36;
  const start = Math.max(0, idx - before);
  const end = Math.min(raw.length, Math.max(idx + hitLen + 24, start + SEARCH_SNIPPET_LEN));
  return `${start > 0 ? '…' : ''}${raw.slice(start, end)}${end < raw.length ? '…' : ''}`;
}

function firstEvidenceSec(item) {
  const ev = Array.isArray(item?.evidence) ? item.evidence : [];
  const found = ev.find((e) => Number.isFinite(num(e?.sec, NaN)));
  return found ? num(found.sec, 0) : null;
}

function evidenceSpeaker(meeting, item, names) {
  const ev = Array.isArray(item?.evidence) ? item.evidence : [];
  for (const e of ev) {
    if (!e || !e.utteranceId) continue;
    const u = (meeting.utterances || []).find((x) => x.id === e.utteranceId);
    if (u) return names.get(u.speaker) || u.speaker;
  }
  return null;
}

/**
 * Full-text search over one meeting: title, folder (group) name, summary,
 * decisions, action items, open items, speaker names and every transcript
 * utterance. Case-insensitive; every whitespace-separated term must match
 * somewhere in the meeting (AND). Returns matched snippets with timestamps.
 */
function searchMeeting(meeting, terms, { groupName = '' } = {}) {
  if (!Array.isArray(terms) || terms.length === 0) return { matched: false, matchCount: 0, matches: [] };
  const names = speakerNamesMap(meeting);
  const speakerName = (id) => names.get(id) || id;
  const decisions = meeting.decisions || [];
  const actionItems = meeting.actionItems || [];
  const openItems = meeting.openItems || [];
  const utterances = meeting.utterances || [];
  const speakers = meeting.speakers || [];

  const haystackParts = [meeting.title, groupName, meeting.summary];
  for (const d of decisions) haystackParts.push(d.text, d.owner, d.due);
  for (const a of actionItems) haystackParts.push(a.text, a.owner, a.due);
  for (const o of openItems) haystackParts.push(o.text);
  for (const s of speakers) haystackParts.push(s.id, s.name, speakerName(s.id));
  for (const u of utterances) haystackParts.push(u.text, u.speaker, speakerName(u.speaker));
  const haystack = haystackParts.filter(Boolean).join('\n').toLowerCase();
  if (!terms.every((t) => haystack.includes(t))) return { matched: false, matchCount: 0, matches: [] };

  const all = [];
  const add = (kind, label, text, extra = {}) => {
    const raw = String(text || '').trim();
    if (!raw) return;
    const lower = raw.toLowerCase();
    if (!terms.some((t) => lower.includes(t))) return;
    all.push({
      kind,
      label,
      text: searchSnippet(raw, terms),
      sec: extra.sec ?? null,
      speaker: extra.speaker || null,
      utteranceId: extra.utteranceId || null,
    });
  };

  add('title', '제목', meeting.title);
  add('group', '묶음', groupName);
  add('summary', '핵심 요약', meeting.summary);
  for (const d of decisions) {
    add('decision', '결정 사항', d.text, { sec: firstEvidenceSec(d), speaker: evidenceSpeaker(meeting, d, names) });
  }
  for (const a of actionItems) {
    add('action', '할 일', [a.text, a.owner ? `담당 ${a.owner}` : '', a.due ? `기한 ${a.due}` : ''].filter(Boolean).join(' · '), {
      sec: firstEvidenceSec(a),
      speaker: evidenceSpeaker(meeting, a, names),
    });
  }
  for (const o of openItems) {
    add('open', '미결 사항', o.text, { sec: firstEvidenceSec(o), speaker: evidenceSpeaker(meeting, o, names) });
  }
  for (const s of speakers) {
    const name = speakerName(s.id);
    if (terms.some((t) => name.toLowerCase().includes(t) || String(s.id).toLowerCase().includes(t))) {
      add('speaker', '화자', name);
    }
  }
  for (const u of utterances) {
    const name = speakerName(u.speaker);
    const lowerText = String(u.text || '').toLowerCase();
    const lowerName = name.toLowerCase();
    if (!terms.some((t) => lowerText.includes(t) || lowerName.includes(t))) continue;
    all.push({
      kind: 'utterance',
      label: '대화록',
      text: searchSnippet(u.text, terms),
      sec: Number.isFinite(num(u.startSec, NaN)) ? num(u.startSec, 0) : 0,
      speaker: name,
      utteranceId: u.id || null,
    });
  }

  return {
    matched: true,
    matchCount: all.length,
    matches: all.slice(0, SEARCH_MAX_MATCHES_PER_MEETING),
  };
}

function isUtteranceExcluded(meeting, utterance) {
  return isExcludedBy(meeting, utterance, meeting.excluded);
}

function includedUtterances(meeting) {
  return meeting.utterances.filter((u) => !isUtteranceExcluded(meeting, u));
}

// ------------------------------------------------------------------ markdown

function evidenceLabel(evidence) {
  if (!Array.isArray(evidence) || evidence.length === 0) return '';
  const stamp = evidence
    .filter((e) => Number.isFinite(num(e.sec, NaN)))
    .map((e) => formatClock(e.sec))
    .filter((v, i, arr) => arr.indexOf(v) === i);
  return stamp.length ? ` (근거 ${stamp.join(', ')})` : '';
}

function buildMeetingMarkdown(meeting, { includeExcluded = false } = {}) {
  const names = speakerNamesMap(meeting);
  const lines = [];
  lines.push(`# ${meeting.title || '제목 없는 회의'}`);
  lines.push('');
  const recorded = meeting.recordedAt ? formatKst(Date.parse(meeting.recordedAt) || meeting.createdAt) : formatKst(meeting.createdAt);
  lines.push(`- 일시: ${recorded}`);
  lines.push(`- 길이: ${formatClock(meeting.durationSec)}`);
  const speakerLine = meeting.speakers
    .map((s) => (s.name && s.name !== s.id ? `${s.name} (${s.id})` : s.id))
    .join(', ');
  if (speakerLine) lines.push(`- 화자: ${speakerLine}`);
  if (meeting.excluded?.speakers?.length || meeting.excluded?.utteranceIds?.length) {
    const exSpeakers = meeting.excluded.speakers.map((id) => names.get(id) || id).join(', ');
    const parts = [];
    if (exSpeakers) parts.push(`화자 ${exSpeakers}`);
    if (meeting.excluded.utteranceIds.length) parts.push(`발언 ${meeting.excluded.utteranceIds.join(', ')}`);
    lines.push(`- 제외: ${parts.join(' / ')}`);
  }
  lines.push('');
  if (meeting.bookmarks.length) {
    lines.push('## 중요 표시(북마크)');
    for (const b of meeting.bookmarks) lines.push(`- [${formatClock(b.sec)}] ${b.label}`);
    lines.push('');
  }
  lines.push('## 요약');
  lines.push(meeting.summary || '(요약 없음)');
  lines.push('');
  if (meeting.decisions.length) {
    lines.push('## 결정 사항');
    for (const d of meeting.decisions) lines.push(`- ${d.text}${evidenceLabel(d.evidence)}`);
    lines.push('');
  }
  if (meeting.actionItems.length) {
    lines.push('## 할 일');
    for (const a of meeting.actionItems) {
      const meta = [a.owner ? `담당: ${a.owner}` : '', a.due ? `기한: ${a.due}` : ''].filter(Boolean).join(' · ');
      lines.push(`- [ ] ${a.text}${meta ? ` — ${meta}` : ''}${evidenceLabel(a.evidence)}`);
    }
    lines.push('');
  }
  if (meeting.openItems.length) {
    lines.push('## 미결 사항');
    for (const o of meeting.openItems) lines.push(`- ${o.text}${evidenceLabel(o.evidence)}`);
    lines.push('');
  }
  lines.push('## 대화록');
  let count = 0;
  for (const u of meeting.utterances) {
    if (count >= MAX_UTTERANCES_MARKDOWN) break;
    const excluded = isUtteranceExcluded(meeting, u);
    if (excluded && !includeExcluded) continue;
    const name = names.get(u.speaker) || u.speaker;
    lines.push(`- [${formatClock(u.startSec)}] ${name}: ${u.text}${excluded ? ' (제외됨)' : ''}`);
    count += 1;
  }
  if (count === 0) lines.push('(대화록 없음)');
  lines.push('');
  return lines.join('\n');
}

// ------------------------------------------------------------------ createSuiteRoutes

function createSuiteRoutes(options = {}) {
  const accessKey = typeof options.accessKey === 'string' ? options.accessKey : '';
  const geminiApiKey = typeof options.geminiApiKey === 'string' ? options.geminiApiKey : '';
  const model = options.model || DEFAULT_MODEL;
  const now = options.now || Date.now;
  const fetchImpl = options.fetchImpl || fetch;
  const dbPath = options.dbPath || '/tmp/suite-db.json';
  const audioDir = options.audioDir || '/tmp/suite-audio';
  const publicDir = options.publicDir || path.join(__dirname, '..', 'public', 'suite');
  const liveTimeoutMs = options.liveTimeoutMs || 60_000;
  const analysisTimeoutMs = options.analysisTimeoutMs || 300_000;
  const uploadThresholdBytes = options.uploadThresholdBytes; // undefined -> gemini default

  let db = loadDb(dbPath);
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  fs.mkdirSync(audioDir, { recursive: true });

  function save() {
    db.updatedAt = now();
    try {
      const tmp = `${dbPath}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(db));
      fs.renameSync(tmp, dbPath);
    } catch (err) {
      console.error('[suite] failed to save db', err);
    }
  }

  /** id -> { meetingId, partPath, format, sampleRate, channels, bitsPerSample, bytes, chunkCount, mimeType } */
  const streams = new Map();
  const pending = new Map();

  const store = {
    get data() {
      return db;
    },
    meeting(id) {
      return db.meetings.find((m) => m.id === id) || null;
    },
    group(id) {
      return db.groups.find((g) => g.id === id) || null;
    },
    save,
    waitForIdle() {
      if (pending.size === 0) return Promise.resolve();
      return Promise.all([...pending.values()]).then(() => (pending.size ? store.waitForIdle() : undefined));
    },
  };

  // ---------------------------------------------------------------- http helpers

  function corsHeaders(extra = {}) {
    return { ...SUITE_CORS, ...extra };
  }

  function sendJson(res, status, payload) {
    if (res.writableEnded) return;
    const data = JSON.stringify(payload);
    res.writeHead(status, corsHeaders({ 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(data), 'Cache-Control': 'no-store' }));
    res.end(data);
  }

  function sendError(res, status, error, message) {
    sendJson(res, status, { ok: false, error, ...(message ? { message } : {}) });
  }

  function sendRequestError(res, err) {
    const status = err && Number.isInteger(err.status) ? err.status : 500;
    if (status === 413) return sendError(res, 413, 'payload_too_large', '보내는 데이터가 너무 큽니다.');
    if (status === 400) return sendError(res, 400, 'invalid_body', err.message);
    console.error('[suite] internal error', err);
    return sendError(res, 500, 'internal_error', '서버 내부 오류가 발생했습니다.');
  }

  function authenticate(req, url) {
    if (!accessKey) return true;
    const header = req.headers['x-access-key'];
    const provided = Array.isArray(header) ? header[0] : header;
    if (timingSafeKeyEquals(provided, accessKey)) return true;
    const auth = req.headers.authorization;
    if (typeof auth === 'string' && /^Bearer\s+/i.test(auth)) {
      if (timingSafeKeyEquals(auth.replace(/^Bearer\s+/i, '').trim(), accessKey)) return true;
    }
    const code = url?.searchParams?.get('code');
    if (code && timingSafeKeyEquals(code, accessKey)) return true;
    return false;
  }

  // ---------------------------------------------------------------- static dashboard

  function serveStatic(req, res, relPath) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendError(res, 405, 'method_not_allowed');
      return true;
    }
    const safeRel = relPath === '' || relPath === '/' ? 'index.html' : relPath.replace(/^\/+/, '');
    let decoded;
    try {
      decoded = decodeURIComponent(safeRel);
    } catch {
      sendError(res, 400, 'invalid_path');
      return true;
    }
    const filePath = path.resolve(publicDir, decoded);
    if (filePath !== publicDir && !filePath.startsWith(publicDir + path.sep)) {
      sendError(res, 404, 'not_found');
      return true;
    }
    let stat;
    try {
      stat = fs.statSync(filePath);
    } catch {
      return false;
    }
    if (!stat.isFile()) return false;
    const ext = path.extname(filePath).toLowerCase();
    const type = MIME_BY_EXT[ext] || 'application/octet-stream';
    const data = fs.readFileSync(filePath);
    res.writeHead(200, corsHeaders({ 'Content-Type': type, 'Content-Length': data.length, 'Cache-Control': 'no-store' }));
    if (req.method === 'HEAD') res.end();
    else res.end(data);
    return true;
  }

  // ---------------------------------------------------------------- live helpers

  function appendLiveMessage(fields) {
    const seq = ++db.live.seq;
    const msg = {
      id: `lm_${seq}`,
      seq,
      role: fields.role === 'assistant' ? 'assistant' : 'user',
      text: str(fields.text, 1200),
      lang: str(fields.lang, 10) || 'ko',
      speak: fields.speak === true,
      mode: VALID_LIVE_MODES.includes(fields.mode) ? fields.mode : 'chat',
      pair: str(fields.pair, 10) || db.live.settings.pair,
      source: str(fields.source, 30) || 'web',
      createdAt: now(),
    };
    if (fields.transcript && fields.transcript !== msg.text) msg.transcript = str(fields.transcript, 1200);
    db.live.messages.push(msg);
    if (db.live.messages.length > MAX_LIVE_MESSAGES) {
      db.live.messages.splice(0, db.live.messages.length - MAX_LIVE_MESSAGES);
    }
    return msg;
  }

  function liveHistory(limit = 12) {
    return db.live.messages.slice(-limit);
  }

  async function handleLiveText(req, res) {
    let body;
    try {
      body = parseJsonBuffer(await readBody(req, MAX_JSON_BYTES));
    } catch (err) {
      return sendRequestError(res, err);
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return sendError(res, 400, 'invalid_body');
    const text = str(body.text ?? body.question ?? body.message, 2000);
    if (!text) return sendError(res, 400, 'text_required', '텍스트를 입력하세요.');
    // Translation is retired: callers that omit `mode` always get a normal AI chat
    // answer. An explicit legacy `mode: 'translate'` is still honoured.
    const mode = VALID_LIVE_MODES.includes(body.mode) ? body.mode : 'chat';
    const [pa, pb] = resolvePair(body.pair || db.live.settings.pair);
    const pair = `${pa}-${pb}`;
    const source = str(body.source, 30) || 'web';

    if (!geminiApiKey) {
      return sendError(res, 503, 'gemini_unavailable', '서버에 GEMINI_API_KEY가 설정되어야 Live 대화를 할 수 있습니다.');
    }

    try {
      if (mode === 'translate') {
        const result = await liveTranslateWithGemini({ apiKey: geminiApiKey, model, text, pair, fetchImpl, timeoutMs: liveTimeoutMs });
        const user = appendLiveMessage({
          role: 'user',
          text: result.transcript || text,
          lang: result.sourceLang || detectLanguage(text) || '',
          speak: false,
          mode,
          pair,
          source,
        });
        const reply = appendLiveMessage({
          role: 'assistant',
          text: result.translation,
          transcript: result.transcript || text,
          lang: result.targetLang,
          speak: true,
          mode,
          pair,
          source: 'assistant',
        });
        save();
        return sendJson(res, 200, {
          ok: true,
          mode,
          pair,
          pairLabel: pairLabel(pair),
          transcript: result.transcript || text,
          translation: result.translation,
          sourceLang: result.sourceLang,
          targetLang: result.targetLang,
          lang: result.lang,
          user,
          reply,
        });
      }

      const result = await liveChatWithGemini({ apiKey: geminiApiKey, model, text, history: liveHistory(12), fetchImpl, timeoutMs: liveTimeoutMs });
      const user = appendLiveMessage({ role: 'user', text, lang: 'ko', speak: false, mode, pair, source });
      const reply = appendLiveMessage({ role: 'assistant', text: result.reply, lang: 'ko', speak: true, mode, pair, source: 'assistant' });
      save();
      return sendJson(res, 200, { ok: true, mode, pair, pairLabel: pairLabel(pair), transcript: text, reply, user });
    } catch (err) {
      return sendError(res, 502, 'gemini_failed', `AI 응답을 받지 못했습니다: ${String(err.message || err).slice(0, 200)}`);
    }
  }

  async function handleLiveAudio(req, res, url) {
    const contentType = String(req.headers['content-type'] || '');
    const json = isJsonContentType(contentType);
    let rawBody;
    try {
      rawBody = await readBody(req, MAX_AUDIO_BYTES);
    } catch (err) {
      return sendRequestError(res, err);
    }
    let audioBuffer = null;
    let declaredFormat = '';
    let declaredSampleRate = 0;
    let headerContentType = contentType;
    let jsonBody = null;
    if (json) {
      try {
        jsonBody = parseJsonBuffer(rawBody);
      } catch (err) {
        return sendRequestError(res, err);
      }
      if (!jsonBody || typeof jsonBody !== 'object' || Array.isArray(jsonBody)) return sendError(res, 400, 'invalid_body');
      audioBuffer = decodeBase64Audio(jsonBody.audioBase64 ?? jsonBody.audio ?? jsonBody.data);
      declaredFormat = str(jsonBody.mimeType ?? jsonBody.format ?? jsonBody.contentType ?? '', 60);
      declaredSampleRate = num(jsonBody.sampleRate, 0);
      headerContentType = '';
    } else {
      audioBuffer = rawBody;
    }
    if (!audioBuffer || audioBuffer.length === 0) return sendError(res, 400, 'invalid_audio', '오디오가 비어 있습니다.');

    const q = url.searchParams;
    const modeRaw = q.get('mode') ?? jsonBody?.mode;
    // Default to chat regardless of any legacy stored setting; explicit translate is kept for old clients.
    const mode = VALID_LIVE_MODES.includes(modeRaw) ? modeRaw : 'chat';
    const [pa, pb] = resolvePair(q.get('pair') ?? jsonBody?.pair ?? db.live.settings.pair);
    const pair = `${pa}-${pb}`;
    const source = str(q.get('source') ?? jsonBody?.source, 30) || 'glasses';

    if (!geminiApiKey) {
      return sendError(res, 503, 'gemini_unavailable', '서버에 GEMINI_API_KEY가 설정되어야 음성 처리를 할 수 있습니다.');
    }

    const prepared = prepareAudioForGemini(audioBuffer, headerContentType, declaredFormat, declaredSampleRate);

    try {
      if (mode === 'translate') {
        const result = await liveTranslateAudioWithGemini({
          apiKey: geminiApiKey,
          model,
          audioBase64: prepared.buffer.toString('base64'),
          mimeType: prepared.mimeType,
          pair,
          fetchImpl,
          timeoutMs: liveTimeoutMs * 2,
        });
        const user = appendLiveMessage({
          role: 'user',
          text: result.transcript || '(음성)',
          lang: result.sourceLang || '',
          speak: false,
          mode,
          pair,
          source,
        });
        const reply = appendLiveMessage({
          role: 'assistant',
          text: result.translation,
          transcript: result.transcript || '',
          lang: result.targetLang,
          speak: true,
          mode,
          pair,
          source: 'assistant',
        });
        save();
        return sendJson(res, 200, {
          ok: true,
          mode,
          pair,
          pairLabel: pairLabel(pair),
          transcript: result.transcript || '',
          translation: result.translation,
          sourceLang: result.sourceLang,
          targetLang: result.targetLang,
          lang: result.lang,
          user,
          reply,
          mimeType: prepared.mimeType,
        });
      }

      const result = await liveChatAudioWithGemini({
        apiKey: geminiApiKey,
        model,
        audioBase64: prepared.buffer.toString('base64'),
        mimeType: prepared.mimeType,
        history: liveHistory(12),
        fetchImpl,
        timeoutMs: liveTimeoutMs * 2,
      });
      const user = appendLiveMessage({ role: 'user', text: result.transcript || '(음성)', lang: 'ko', speak: false, mode, pair, source });
      const reply = appendLiveMessage({ role: 'assistant', text: result.reply, lang: 'ko', speak: true, mode, pair, source: 'assistant' });
      save();
      return sendJson(res, 200, {
        ok: true,
        mode,
        pair,
        pairLabel: pairLabel(pair),
        transcript: result.transcript || '',
        reply,
        user,
        mimeType: prepared.mimeType,
      });
    } catch (err) {
      return sendError(res, 502, 'gemini_failed', `AI 응답을 받지 못했습니다: ${String(err.message || err).slice(0, 200)}`);
    }
  }

  function handleLiveTts(req, res) {
    return readBody(req, MAX_JSON_BYTES).then(
      (raw) => {
        let body = {};
        if (raw.length > 0) {
          try {
            body = parseJsonBuffer(raw);
          } catch (err) {
            return sendRequestError(res, err);
          }
        }
        const enabled = typeof body?.enabled === 'boolean' ? body.enabled : !db.live.settings.ttsEnabled;
        db.live.settings.ttsEnabled = enabled;
        db.live.settings.updatedAt = now();
        save();
        return sendJson(res, 200, { ok: true, settings: serializeLiveSettings(db.live.settings) });
      },
      (err) => sendRequestError(res, err),
    );
  }

  async function handleLiveSettings(req, res) {
    let body;
    try {
      body = parseJsonBuffer(await readBody(req, MAX_JSON_BYTES));
    } catch (err) {
      return sendRequestError(res, err);
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return sendError(res, 400, 'invalid_body');
    if (body.mode !== undefined) {
      if (!VALID_LIVE_MODES.includes(body.mode)) return sendError(res, 400, 'invalid_mode');
      db.live.settings.mode = body.mode;
    }
    if (body.pair !== undefined) {
      const [a, b] = resolvePair(body.pair);
      db.live.settings.pair = `${a}-${b}`;
    }
    if (body.ttsEnabled !== undefined) {
      if (typeof body.ttsEnabled !== 'boolean') return sendError(res, 400, 'invalid_tts_enabled');
      db.live.settings.ttsEnabled = body.ttsEnabled;
    }
    db.live.settings.updatedAt = now();
    save();
    return sendJson(res, 200, { ok: true, settings: serializeLiveSettings(db.live.settings) });
  }

  function handleLiveState(res, url) {
    const afterRaw = url.searchParams.get('afterSeq');
    const limitRaw = url.searchParams.get('limit');
    let limit = 30;
    if (limitRaw !== null) {
      const parsed = Number.parseInt(limitRaw, 10);
      if (!Number.isFinite(parsed) || parsed <= 0) return sendError(res, 400, 'invalid_limit');
      limit = Math.min(parsed, MAX_LIVE_MESSAGES);
    }
    let messages;
    if (afterRaw !== null) {
      const after = Number.parseInt(afterRaw, 10);
      if (!Number.isFinite(after) || after < 0) return sendError(res, 400, 'invalid_after_seq');
      messages = db.live.messages.filter((m) => m.seq > after).slice(-limit);
    } else {
      messages = db.live.messages.slice(-limit);
    }
    return sendJson(res, 200, {
      ok: true,
      service: SERVICE_NAME,
      settings: serializeLiveSettings(db.live.settings),
      seq: db.live.seq,
      count: db.live.messages.length,
      messages,
    });
  }

  // ---------------------------------------------------------------- meeting helpers

  function audioPathFor(meeting) {
    if (!meeting?.audioFile) return '';
    const name = path.basename(meeting.audioFile);
    return path.join(audioDir, name);
  }

  function audioExists(meeting) {
    if (!meeting?.audioFile) return false;
    try {
      return fs.statSync(audioPathFor(meeting)).isFile();
    } catch {
      return false;
    }
  }

  /** Full meeting payload for the detail view (includes group/folder info). */
  function fullMeeting(meeting) {
    return serializeMeeting(meeting, { audioExists: audioExists(meeting), groups: db.groups });
  }

  function ensureSpeakers(meeting) {
    const seen = new Set(meeting.speakers.map((s) => s.id));
    for (const u of meeting.utterances) {
      if (!seen.has(u.speaker)) {
        meeting.speakers.push({ id: u.speaker, name: u.speaker });
        seen.add(u.speaker);
      }
    }
  }

  /**
   * Save meeting audio to disk.
   * - pcm: wraps raw PCM into WAV; duration is computed from the byte count.
   * - container: writes the uploaded bytes as-is; duration from `durationSec`
   *   or the WAV header when available.
   */
  function storeMeetingAudio(meeting, buffer, { pcm = false, sampleRate = DEFAULT_SAMPLE_RATE, channels = 1, bitsPerSample = 16, mimeType = '', durationSec = 0 }) {
    let data = buffer;
    let finalMime = normalizeMime(mimeType) || 'audio/webm';
    let duration = num(durationSec, 0);
    if (pcm) {
      const bytesPerSec = sampleRate * channels * (bitsPerSample / 8);
      duration = bytesPerSec > 0 ? buffer.length / bytesPerSec : 0;
      data = pcmToWav(buffer, { sampleRate, channels, bitsPerSample });
      finalMime = 'audio/wav';
    } else if (!duration || duration <= 0) {
      duration = wavDurationSeconds(buffer);
    }
    const ext = extForMime(finalMime);
    const fileName = `${meeting.id}.${ext}`;
    const filePath = path.join(audioDir, fileName);
    fs.writeFileSync(filePath, data);
    meeting.audioFile = fileName;
    meeting.mimeType = finalMime;
    meeting.audioBytes = data.length;
    meeting.durationSec = Math.round(duration * 10) / 10;
    return { filePath, bytes: data.length, durationSec: meeting.durationSec };
  }

  function scheduleAnalysis(id) {
    const task = new Promise((resolve) => setImmediate(resolve))
      .then(() => runAnalysis(id))
      .catch((err) => console.error('[suite] analysis task failed', err))
      .finally(() => pending.delete(id));
    pending.set(id, task);
    return task;
  }

  async function runAnalysis(id) {
    const meeting = store.meeting(id);
    if (!meeting) return;
    if (!geminiApiKey) {
      meeting.status = 'error';
      meeting.error = '서버에 GEMINI_API_KEY가 설정되지 않아 회의록을 분석할 수 없습니다.';
      meeting.updatedAt = now();
      save();
      return;
    }
    const filePath = audioPathFor(meeting);
    let buffer;
    try {
      buffer = fs.readFileSync(filePath);
    } catch {
      meeting.status = 'error';
      meeting.error = '음성 파일을 찾을 수 없습니다. (Render 무료 서버 재시작 시 /tmp가 비워질 수 있습니다)';
      meeting.updatedAt = now();
      save();
      return;
    }
    meeting.status = 'processing';
    meeting.error = '';
    meeting.updatedAt = now();
    save();
    try {
      const analysis = await analyzeMeetingWithGemini({
        apiKey: geminiApiKey,
        model,
        audioBuffer: buffer,
        mimeType: meeting.mimeType || 'audio/wav',
        title: meeting.title,
        durationSec: meeting.durationSec,
        bookmarks: meeting.bookmarks,
        fetchImpl,
        timeoutMs: analysisTimeoutMs,
        ...(uploadThresholdBytes !== undefined ? { uploadThresholdBytes } : {}),
      });
      const cur = store.meeting(id);
      if (!cur) return; // deleted while analysing
      const previousNames = new Map(cur.speakers.map((s) => [s.id, s.name]));
      const ts = now();
      const version = Math.max(0, ...cur.analyses.map((a) => a.version)) + 1;
      const entry = {
        id: genId('an'),
        version,
        label: `분석 ${version}`,
        createdAt: ts,
        model,
        source: 'audio',
        summary: analysis.summary,
        decisions: analysis.decisions,
        actionItems: analysis.actionItems,
        openItems: analysis.openItems,
        excluded: { speakers: [], utteranceIds: [] },
      };
      cur.analyses.push(entry);
      cur.primaryAnalysisId = entry.id;
      cur.keyMoments = analysis.keyMoments;
      cur.utterances = analysis.utterances;
      cur.speakers = analysis.speakers.map((label) => ({
        id: label,
        name: previousNames.get(label) && previousNames.get(label) !== label ? previousNames.get(label) : label,
      }));
      ensureSpeakers(cur);
      if (cur.titleAuto && analysis.title) cur.title = analysis.title.slice(0, 120);
      applyPrimaryAnalysis(cur);
      cur.status = 'done';
      cur.error = '';
      cur.model = model;
      cur.analyzedAt = ts;
      cur.updatedAt = ts;
      save();
    } catch (err) {
      const cur = store.meeting(id);
      if (!cur) return;
      cur.status = 'error';
      cur.error = String(err?.message || err).slice(0, 400);
      cur.updatedAt = now();
      save();
    }
  }

  function parseBookmarksQuery(value) {
    if (!value) return [];
    return String(value)
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean)
      .map((part) => {
        const [sec, ...label] = part.split(':');
        return { sec: Number(sec), label: label.join(':').trim() };
      })
      .filter((b) => Number.isFinite(b.sec) && b.sec >= 0);
  }

  async function handleUpload(req, res, url) {
    const contentType = String(req.headers['content-type'] || '');
    let audioBuffer;
    let mimeType = '';
    let title = '';
    let durationSec = 0;
    let bookmarksRaw = null;
    let recordedAt = '';
    try {
      if (isJsonContentType(contentType)) {
        const body = parseJsonBuffer(await readBody(req, MAX_UPLOAD_JSON_BYTES));
        if (!body || typeof body !== 'object' || Array.isArray(body)) return sendError(res, 400, 'invalid_body');
        audioBuffer = decodeBase64Audio(body.audioBase64 ?? body.audio ?? body.data);
        mimeType = str(body.mimeType ?? body.format ?? '', 60);
        title = str(body.title, 120);
        durationSec = num(body.durationSec, 0);
        bookmarksRaw = body.bookmarks ?? null;
        recordedAt = str(body.recordedAt, 40);
      } else {
        audioBuffer = await readBody(req, MAX_AUDIO_BYTES);
        mimeType = normalizeMime(contentType) || normalizeMime(url.searchParams.get('mimeType')) || '';
        title = str(url.searchParams.get('title'), 120);
        durationSec = num(url.searchParams.get('durationSec'), 0);
        bookmarksRaw = parseBookmarksQuery(url.searchParams.get('bookmarks'));
        recordedAt = str(url.searchParams.get('recordedAt'), 40);
      }
    } catch (err) {
      return sendRequestError(res, err);
    }
    if (!audioBuffer || audioBuffer.length === 0) return sendError(res, 400, 'invalid_audio', '오디오가 비어 있습니다.');
    if (!mimeType) mimeType = 'audio/webm';
    if (durationSec > 0 && durationSec <= MIN_MEETING_SECONDS) {
      return sendJson(res, 200, { ok: true, discarded: true, reason: 'too_short', message: '5초 이하 녹음은 저장하지 않았습니다.' });
    }

    const ts = now();
    const meeting = normalizeMeetingRecord({
      id: genId('mt'),
      title: title || defaultMeetingTitle(ts),
      titleAuto: !title,
      createdAt: ts,
      updatedAt: ts,
      recordedAt: recordedAt || new Date(ts).toISOString(),
      status: 'processing',
      origin: 'upload',
      bookmarks: [],
    });
    const stored = storeMeetingAudio(meeting, audioBuffer, { pcm: false, mimeType, durationSec });
    if (stored.durationSec > 0 && stored.durationSec <= MIN_MEETING_SECONDS) {
      try {
        fs.unlinkSync(audioPathFor(meeting));
      } catch {
        /* ignore */
      }
      return sendJson(res, 200, {
        ok: true,
        discarded: true,
        reason: 'too_short',
        durationSec: stored.durationSec,
        message: '5초 이하 녹음은 저장하지 않았습니다.',
      });
    }
    meeting.bookmarks = normalizeBookmarks(bookmarksRaw, meeting.durationSec);
    db.meetings.push(meeting);
    save();
    scheduleAnalysis(meeting.id);
    return sendJson(res, 200, { ok: true, discarded: false, meeting: fullMeeting(meeting) });
  }

  async function handleStreamStart(req, res) {
    let body = {};
    try {
      const raw = await readBody(req, MAX_JSON_BYTES);
      if (raw.length > 0) body = parseJsonBuffer(raw);
    } catch (err) {
      return sendRequestError(res, err);
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return sendError(res, 400, 'invalid_body');
    const format = body.mimeType === 'audio/pcm' || body.format === 'pcm' ? 'pcm' : 'container';
    const sampleRate = Math.min(48_000, Math.max(8_000, Math.trunc(num(body.sampleRate, DEFAULT_SAMPLE_RATE)) || DEFAULT_SAMPLE_RATE));
    const channels = Math.min(2, Math.max(1, Math.trunc(num(body.channels, 1)) || 1));
    const bitsPerSample = num(body.bitsPerSample, 16) === 8 ? 8 : 16;
    const ts = now();
    const title = str(body.title, 120);
    const meeting = normalizeMeetingRecord({
      id: genId('mt'),
      title: title || defaultMeetingTitle(ts),
      titleAuto: !title,
      createdAt: ts,
      updatedAt: ts,
      recordedAt: str(body.recordedAt, 40) || new Date(ts).toISOString(),
      status: 'recording',
      origin: 'glasses-stream',
    });
    const partPath = path.join(audioDir, `stream-${meeting.id}.part`);
    fs.writeFileSync(partPath, Buffer.alloc(0));
    streams.set(meeting.id, {
      meetingId: meeting.id,
      partPath,
      format,
      mimeType: normalizeMime(body.mimeType) || (format === 'pcm' ? 'audio/pcm' : 'audio/webm'),
      sampleRate,
      channels,
      bitsPerSample,
      bytes: 0,
      chunkCount: 0,
      createdAt: ts,
    });
    db.meetings.push(meeting);
    save();
    return sendJson(res, 200, {
      ok: true,
      streamId: meeting.id,
      meetingId: meeting.id,
      sampleRate,
      channels,
      bitsPerSample,
      mimeType: format === 'pcm' ? 'audio/pcm' : streams.get(meeting.id).mimeType,
    });
  }

  async function handleStreamChunk(req, res, id) {
    const stream = streams.get(id);
    if (!stream) return sendError(res, 404, 'stream_not_found', '진행 중인 녹음 스트림을 찾을 수 없습니다.');
    const contentType = String(req.headers['content-type'] || '');
    let buffer;
    try {
      const raw = await readBody(req, MAX_CHUNK_BYTES);
      if (isJsonContentType(contentType)) {
        const body = parseJsonBuffer(raw);
        buffer = decodeBase64Audio(body?.audioBase64 ?? body?.audio ?? body?.data);
      } else {
        buffer = raw;
      }
    } catch (err) {
      return sendRequestError(res, err);
    }
    if (!buffer || buffer.length === 0) return sendError(res, 400, 'invalid_audio', '청크가 비어 있습니다.');
    if (stream.bytes + buffer.length > MAX_STREAM_BYTES) {
      return sendError(res, 413, 'stream_too_large', '녹음 용량 한도를 넘었습니다.');
    }
    try {
      fs.appendFileSync(stream.partPath, buffer);
    } catch {
      return sendError(res, 500, 'stream_write_failed', '녹음 청크를 저장하지 못했습니다.');
    }
    stream.bytes += buffer.length;
    stream.chunkCount += 1;
    const meeting = store.meeting(id);
    if (meeting) {
      meeting.updatedAt = now();
      meeting.audioBytes = stream.bytes;
    }
    return sendJson(res, 200, { ok: true, streamId: id, bytes: stream.bytes, chunks: stream.chunkCount });
  }

  async function handleStreamFinish(req, res, id) {
    const stream = streams.get(id);
    if (!stream) return sendError(res, 404, 'stream_not_found', '진행 중인 녹음 스트림을 찾을 수 없습니다.');
    let body = {};
    try {
      const raw = await readBody(req, MAX_JSON_BYTES);
      if (raw.length > 0) body = parseJsonBuffer(raw);
    } catch (err) {
      return sendRequestError(res, err);
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return sendError(res, 400, 'invalid_body');
    const meeting = store.meeting(id);
    if (!meeting) return sendError(res, 404, 'meeting_not_found');

    let part;
    try {
      part = fs.readFileSync(stream.partPath);
    } catch {
      part = Buffer.alloc(0);
    }
    const providedDuration = num(body.durationSec, 0);
    let durationPreview = 0;
    if (stream.format === 'pcm') {
      const bytesPerSec = stream.sampleRate * stream.channels * (stream.bitsPerSample / 8);
      durationPreview = bytesPerSec > 0 ? part.length / bytesPerSec : 0;
    } else {
      durationPreview = providedDuration;
    }
    if (durationPreview > 0 && durationPreview <= MIN_MEETING_SECONDS) {
      discardStream(id);
      return sendJson(res, 200, {
        ok: true,
        discarded: true,
        reason: 'too_short',
        durationSec: Math.round(durationPreview * 10) / 10,
        message: '5초 이하 녹음은 저장하지 않았습니다.',
      });
    }

    const stored = storeMeetingAudio(meeting, part, {
      pcm: stream.format === 'pcm',
      sampleRate: stream.sampleRate,
      channels: stream.channels,
      bitsPerSample: stream.bitsPerSample,
      mimeType: stream.mimeType,
      durationSec: providedDuration,
    });
    try {
      fs.unlinkSync(stream.partPath);
    } catch {
      /* ignore */
    }
    streams.delete(id);

    const title = str(body.title, 120);
    if (title) {
      meeting.title = title;
      meeting.titleAuto = false;
    }
    meeting.bookmarks = normalizeBookmarks(body.bookmarks, stored.durationSec);
    meeting.status = 'processing';
    meeting.error = '';
    meeting.updatedAt = now();
    save();
    scheduleAnalysis(id);
    return sendJson(res, 200, {
      ok: true,
      discarded: false,
      meetingId: id,
      streamId: id,
      status: 'processing',
      durationSec: stored.durationSec,
      audioBytes: stored.bytes,
      bookmarks: meeting.bookmarks,
      meeting: fullMeeting(meeting),
    });
  }

  function discardStream(id) {
    const stream = streams.get(id);
    if (stream) {
      try {
        fs.unlinkSync(stream.partPath);
      } catch {
        /* ignore */
      }
      streams.delete(id);
    }
    const idx = db.meetings.findIndex((m) => m.id === id);
    if (idx !== -1) {
      const meeting = db.meetings[idx];
      try {
        if (meeting.audioFile) fs.unlinkSync(audioPathFor(meeting));
      } catch {
        /* ignore */
      }
      db.meetings.splice(idx, 1);
      save();
    }
  }

  function handleStreamCancel(res, id) {
    const stream = streams.get(id);
    const meeting = store.meeting(id);
    if (!stream && !meeting) return sendError(res, 404, 'stream_not_found');
    if (stream) {
      try {
        fs.unlinkSync(stream.partPath);
      } catch {
        /* ignore */
      }
      streams.delete(id);
    }
    if (meeting) {
      const idx = db.meetings.findIndex((m) => m.id === id);
      if (idx !== -1) db.meetings.splice(idx, 1);
      try {
        if (meeting.audioFile) fs.unlinkSync(audioPathFor(meeting));
      } catch {
        /* ignore */
      }
      save();
    }
    return sendJson(res, 200, { ok: true, cancelled: true, streamId: id });
  }

  function handleMeetingDetail(req, res, meeting, url) {
    if (req.method === 'GET') {
      const audioOk = audioExists(meeting);
      return sendJson(res, 200, { ok: true, meeting: fullMeeting(meeting), waiting: streams.has(meeting.id) });
    }
    if (req.method === 'PATCH') {
      return readBody(req, MAX_JSON_BYTES).then(
        (raw) => {
          let body;
          try {
            body = parseJsonBuffer(raw);
          } catch (err) {
            return sendRequestError(res, err);
          }
          if (!body || typeof body !== 'object' || Array.isArray(body)) return sendError(res, 400, 'invalid_body');
          if (body.title !== undefined) {
            const title = str(body.title, 120);
            if (!title) return sendError(res, 400, 'title_required');
            meeting.title = title;
            meeting.titleAuto = false;
          }
          if (body.bookmarks !== undefined) {
            meeting.bookmarks = normalizeBookmarks(body.bookmarks, meeting.durationSec);
          }
          meeting.updatedAt = now();
          save();
          return sendJson(res, 200, { ok: true, meeting: fullMeeting(meeting) });
        },
        (err) => sendRequestError(res, err),
      );
    }
    if (req.method === 'DELETE') {
      discardStream(meeting.id);
      return sendJson(res, 200, { ok: true, deleted: meeting.id });
    }
    return sendError(res, 405, 'method_not_allowed');
  }

  function handleAudio(req, res, meeting) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return sendError(res, 405, 'method_not_allowed');
    const filePath = audioPathFor(meeting);
    let stat;
    try {
      stat = fs.statSync(filePath);
    } catch {
      return sendError(res, 404, 'audio_not_found', '음성 파일이 서버에 없습니다. (무료 서버 재시작 시 /tmp가 비워질 수 있습니다)');
    }
    const total = stat.size;
    const type = meeting.mimeType || 'audio/wav';
    const headers = corsHeaders({
      'Content-Type': type,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store',
    });
    const range = req.headers.range;
    if (!range) {
      res.writeHead(200, { ...headers, 'Content-Length': total });
      if (req.method === 'HEAD') return res.end();
      fs.createReadStream(filePath)
        .on('error', () => res.destroy())
        .pipe(res);
      return;
    }
    const match = /^bytes=(\d*)-(\d*)$/.exec(String(range).trim());
    if (!match || (match[1] === '' && match[2] === '')) {
      res.writeHead(416, { ...headers, 'Content-Range': `bytes */${total}` });
      return res.end();
    }
    let start;
    let end;
    if (match[1] === '') {
      const suffix = Number.parseInt(match[2], 10);
      if (!Number.isFinite(suffix) || suffix <= 0) {
        res.writeHead(416, { ...headers, 'Content-Range': `bytes */${total}` });
        return res.end();
      }
      start = Math.max(0, total - suffix);
      end = total - 1;
    } else {
      start = Number.parseInt(match[1], 10);
      end = match[2] === '' ? total - 1 : Math.min(Number.parseInt(match[2], 10), total - 1);
    }
    if (!Number.isFinite(start) || start < 0 || start >= total || start > end) {
      res.writeHead(416, { ...headers, 'Content-Range': `bytes */${total}` });
      return res.end();
    }
    res.writeHead(206, {
      ...headers,
      'Content-Range': `bytes ${start}-${end}/${total}`,
      'Content-Length': end - start + 1,
    });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(filePath, { start, end })
      .on('error', () => res.destroy())
      .pipe(res);
  }

  async function handleSpeakersPatch(req, res, meeting) {
    let body;
    try {
      body = parseJsonBuffer(await readBody(req, MAX_JSON_BYTES));
    } catch (err) {
      return sendRequestError(res, err);
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return sendError(res, 400, 'invalid_body');
    const renames = new Map();
    const addRename = (from, to) => {
      const fromId = str(from, 40);
      if (!fromId) return;
      // Allow referencing the current display name too.
      const byName = meeting.speakers.find((s) => s.name === fromId);
      const targetId = meeting.speakers.some((s) => s.id === fromId) ? fromId : byName ? byName.id : fromId;
      renames.set(targetId, str(to, 40));
    };
    if (body.mapping && typeof body.mapping === 'object' && !Array.isArray(body.mapping)) {
      for (const [from, to] of Object.entries(body.mapping)) addRename(from, to);
    }
    if (Array.isArray(body.renames)) {
      for (const item of body.renames) {
        if (item && typeof item === 'object') addRename(item.from ?? item.id ?? item.speaker, item.to ?? item.name ?? item.newName ?? '');
      }
    }
    if (Array.isArray(body.speakers)) {
      for (const item of body.speakers) {
        if (!item || typeof item !== 'object') continue;
        addRename(item.id ?? item.speaker ?? item.from ?? item.label, item.name ?? item.to ?? item.newName ?? '');
      }
    }
    for (const [id, name] of renames) {
      let entry = meeting.speakers.find((s) => s.id === id);
      if (!entry) {
        entry = { id, name: id };
        meeting.speakers.push(entry);
      }
      entry.name = name || id;
    }
    if (Array.isArray(body.utterances)) {
      for (const item of body.utterances) {
        if (!item || typeof item !== 'object') continue;
        const u = meeting.utterances.find((x) => x.id === str(item.id, 16));
        if (!u) continue;
        // Accept either a speaker id/label or a current displayed name.
        const wanted = str(item.speaker ?? item.speakerId ?? item.label, 40);
        if (!wanted) continue;
        const byName = meeting.speakers.find((s) => s.name === wanted);
        const target = meeting.speakers.find((s) => s.id === wanted) ? wanted : byName ? byName.id : wanted;
        if (!meeting.speakers.some((s) => s.id === target)) meeting.speakers.push({ id: target, name: target });
        u.speaker = target;
      }
    }
    ensureSpeakers(meeting);
    meeting.updatedAt = now();
    save();
    return sendJson(res, 200, { ok: true, meeting: fullMeeting(meeting) });
  }

  async function handleResummarize(req, res, meeting) {
    let body = {};
    try {
      const raw = await readBody(req, MAX_JSON_BYTES);
      if (raw.length > 0) body = parseJsonBuffer(raw);
    } catch (err) {
      return sendRequestError(res, err);
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return sendError(res, 400, 'invalid_body');
    const originalSpeakers = meeting.speakers.map((s) => s.id);
    const canonicalSpeakers = [];
    if (Array.isArray(body.excludeSpeakers)) {
      for (const rawName of body.excludeSpeakers) {
        const name = str(rawName, 40);
        if (!name) continue;
        const match = meeting.speakers.find((s) => s.id === name || s.name === name);
        const id = match ? match.id : name;
        if (!canonicalSpeakers.includes(id)) canonicalSpeakers.push(id);
      }
    }
    const excludedIds = [];
    if (Array.isArray(body.excludeUtteranceIds)) {
      for (const rawId of body.excludeUtteranceIds) {
        const id = str(rawId, 16);
        if (id && meeting.utterances.some((u) => u.id === id) && !excludedIds.includes(id)) excludedIds.push(id);
      }
    }
    // Verify speaker names exist (unknown labels are ignored, keeping the request safe).
    const validSpeakers = canonicalSpeakers.filter((id) => originalSpeakers.includes(id));
    // Re-summarizing never overwrites an earlier analysis: the exclusion set is
    // evaluated against a local copy and the result becomes a new analysis
    // version (분석 N) that is set as the representative (대표).
    const trialExcluded = { speakers: validSpeakers, utteranceIds: excludedIds };
    const included = meeting.utterances.filter((u) => !isExcludedBy(meeting, u, trialExcluded));
    if (included.length === 0) {
      return sendError(res, 400, 'no_utterances_remaining', '제외하고 남은 발언이 없습니다.');
    }
    if (!geminiApiKey) {
      return sendError(res, 503, 'gemini_unavailable', '서버에 GEMINI_API_KEY가 설정되어야 재요약할 수 있습니다.');
    }
    const names = speakerNamesMap(meeting);
    try {
      const result = await resummarizeWithGemini({
        apiKey: geminiApiKey,
        model,
        title: meeting.title,
        includedUtterances: included,
        excludedSpeakers: validSpeakers.map((id) => names.get(id) || id),
        speakerNameById: (id) => names.get(id) || id,
        fetchImpl,
        timeoutMs: 150_000,
      });
      const cur = store.meeting(meeting.id);
      if (!cur) return sendError(res, 404, 'meeting_not_found');
      const ts = now();
      const version = Math.max(0, ...cur.analyses.map((a) => a.version)) + 1;
      const entry = {
        id: genId('an'),
        version,
        label: `분석 ${version}`,
        createdAt: ts,
        model,
        source: 'resummarize',
        summary: result.summary,
        decisions: result.decisions,
        actionItems: result.actionItems,
        openItems: result.openItems,
        excluded: { speakers: [...validSpeakers], utteranceIds: [...excludedIds] },
      };
      cur.analyses.push(entry);
      cur.primaryAnalysisId = entry.id;
      applyPrimaryAnalysis(cur);
      cur.resummarizedAt = ts;
      cur.updatedAt = ts;
      save();
      return sendJson(res, 200, {
        ok: true,
        meeting: fullMeeting(cur),
        includedCount: included.length,
        excludedCount: cur.utterances.length - included.length,
        analysisId: entry.id,
      });
    } catch (err) {
      return sendError(res, 502, 'resummarize_failed', `재요약에 실패했습니다: ${String(err.message || err).slice(0, 200)}`);
    }
  }

  function handleSelectAnalysis(res, meeting, analysisId) {
    const target = (meeting.analyses || []).find((a) => a.id === analysisId);
    if (!target) return sendError(res, 404, 'analysis_not_found', '분석 버전을 찾을 수 없습니다.');
    meeting.primaryAnalysisId = target.id;
    applyPrimaryAnalysis(meeting);
    meeting.updatedAt = now();
    save();
    return sendJson(res, 200, { ok: true, meeting: fullMeeting(meeting), primaryAnalysisId: target.id });
  }

  async function handleAsk(req, res, meeting) {
    let body;
    try {
      body = parseJsonBuffer(await readBody(req, MAX_JSON_BYTES));
    } catch (err) {
      return sendRequestError(res, err);
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return sendError(res, 400, 'invalid_body');
    const question = str(body.question ?? body.text, MAX_QUESTION_CHARS);
    if (!question) return sendError(res, 400, 'question_required', '질문을 입력하세요.');
    const included = includedUtterances(meeting);
    if (included.length === 0 && !meeting.summary) return sendError(res, 400, 'empty_meeting', '회의록 내용이 없습니다.');
    if (!geminiApiKey) {
      const result = fallbackMeetingAnswer(meeting, included, question);
      return sendJson(res, 200, { ok: true, question, answer: result.answer, evidence: result.evidence, source: 'fallback' });
    }
    const names = speakerNamesMap(meeting);
    try {
      const result = await askMeetingWithGemini({
        apiKey: geminiApiKey,
        model,
        title: meeting.title,
        includedUtterances: included,
        speakerNameById: (id) => names.get(id) || id,
        question,
        fetchImpl,
        timeoutMs: 90_000,
      });
      return sendJson(res, 200, { ok: true, question, answer: result.answer, evidence: result.evidence, source: 'gemini', model });
    } catch (err) {
      const result = fallbackMeetingAnswer(meeting, included, question);
      return sendJson(res, 200, {
        ok: true,
        question,
        answer: result.answer,
        evidence: result.evidence,
        source: 'fallback',
        warning: `Gemini 호출 실패로 키워드 검색 결과를 반환했습니다: ${String(err.message || err).slice(0, 200)}`,
      });
    }
  }

  function handleMeetingMarkdown(res, meeting, url) {
    const includeExcluded = url.searchParams.get('all') === '1';
    const md = buildMeetingMarkdown(meeting, { includeExcluded });
    const data = Buffer.from(md, 'utf8');
    res.writeHead(200, corsHeaders({
      'Content-Type': 'text/markdown; charset=utf-8',
      'Content-Length': data.length,
      'Content-Disposition': `inline; filename="meeting-${meeting.id}.md"`,
      'Cache-Control': 'no-store',
    }));
    res.end(data);
  }

  // ---------------------------------------------------------------- global AI record search (기록몽)

  function groupNameOf(meetingId) {
    for (const g of db.groups) {
      if (Array.isArray(g.meetingIds) && g.meetingIds.includes(meetingId)) return g.name || '';
    }
    return '';
  }

  /** Compact, AI-friendly view of one stored meeting (speaker aliases resolved). */
  function prepareMeetingForAsk(m) {
    const names = speakerNamesMap(m);
    const when = m.recordedAt ? Date.parse(m.recordedAt) || m.createdAt : m.createdAt;
    return {
      id: m.id,
      title: m.title,
      recordedAt: m.recordedAt || '',
      recordedLabel: formatKst(when),
      createdAt: m.createdAt || 0,
      durationSec: m.durationSec,
      groupName: groupNameOf(m.id),
      summary: m.summary,
      decisions: (m.decisions || []).map((d) => ({ text: d.text, owner: d.owner, due: d.due, evidence: (d.evidence || []).map((e) => ({ sec: e.sec })) })),
      actionItems: (m.actionItems || []).map((a) => ({ text: a.text, owner: a.owner, due: a.due, evidence: (a.evidence || []).map((e) => ({ sec: e.sec })) })),
      openItems: (m.openItems || []).map((o) => ({ text: o.text, evidence: (o.evidence || []).map((e) => ({ sec: e.sec })) })),
      keyMoments: (m.keyMoments || []).map((k) => ({ sec: k.sec, label: k.label, summary: k.summary })),
      utterances: includedUtterances(m).map((u) => ({
        startSec: u.startSec,
        speaker: names.get(u.speaker) || u.speaker,
        text: u.text,
      })),
    };
  }

  /** Attach meeting title / recordedAt to evidence and drop unknown or duplicate rows. */
  function finalizeGlobalEvidence(list) {
    const out = [];
    const seen = new Set();
    for (const e of Array.isArray(list) ? list : []) {
      if (out.length >= 12) break;
      const m = store.meeting(e && e.meetingId);
      if (!m) continue;
      const names = speakerNamesMap(m);
      let sec = Number.isFinite(Number(e.sec)) && e.sec !== null && e.sec !== '' ? roundSec(e.sec) : null;
      let speaker = str(e.speaker, 40);
      let quote = str(e.quote, 300);
      // Fill gaps from the utterance nearest the timestamp when the model gave only a sec.
      if (sec !== null && (!quote || !speaker)) {
        const utts = includedUtterances(m);
        const nearest = utts
          .filter((u) => u.startSec <= sec + 1)
          .sort((a, b) => b.startSec - a.startSec)[0];
        if (nearest && !quote) quote = str(nearest.text, 300);
        if (nearest && !speaker) speaker = names.get(nearest.speaker) || nearest.speaker;
      }
      const key = `${m.id}|${sec ?? ''}|${quote}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        meetingId: m.id,
        title: m.title,
        recordedAt: m.recordedAt || '',
        createdAt: m.createdAt || 0,
        sec,
        speaker,
        quote,
      });
    }
    return out;
  }

  async function handleGlobalAsk(req, res) {
    let body;
    try {
      body = parseJsonBuffer(await readBody(req, MAX_JSON_BYTES));
    } catch (err) {
      return sendRequestError(res, err);
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return sendError(res, 400, 'invalid_body');
    const question = str(body.question ?? body.query ?? body.q, MAX_QUESTION_CHARS);
    if (!question) return sendError(res, 400, 'question_required', '검색어나 질문을 입력하세요.');
    const meetings = [...db.meetings]
      .filter((m) => m.utterances.length > 0 || m.summary || m.decisions.length || m.actionItems.length || m.openItems.length)
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    if (meetings.length === 0) {
      return sendJson(res, 200, {
        ok: true,
        question,
        answer: '저장된 회의록이 아직 없습니다. 회의를 녹음하거나 올린 뒤 다시 물어보세요.',
        evidence: [],
        source: 'empty',
      });
    }
    const prepared = meetings.map(prepareMeetingForAsk);
    if (!geminiApiKey) {
      const result = fallbackGlobalAnswer(prepared, question);
      return sendJson(res, 200, {
        ok: true,
        question,
        answer: result.answer,
        evidence: finalizeGlobalEvidence(result.evidence),
        source: 'fallback',
        meetingCount: prepared.length,
      });
    }
    try {
      const result = await askAllMeetingsWithGemini({
        apiKey: geminiApiKey,
        model,
        question,
        meetings: prepared,
        fetchImpl,
        timeoutMs: 90_000,
      });
      return sendJson(res, 200, {
        ok: true,
        question,
        answer: result.answer,
        evidence: finalizeGlobalEvidence(result.evidence),
        source: 'gemini',
        model,
        meetingCount: prepared.length,
      });
    } catch (err) {
      const result = fallbackGlobalAnswer(prepared, question);
      return sendJson(res, 200, {
        ok: true,
        question,
        answer: result.answer,
        evidence: finalizeGlobalEvidence(result.evidence),
        source: 'fallback',
        meetingCount: prepared.length,
        warning: `Gemini 호출 실패로 키워드 검색 결과를 반환했습니다: ${String(err.message || err).slice(0, 200)}`,
      });
    }
  }

  // ---------------------------------------------------------------- groups

  function serializeGroup(group) {
    const meetings = group.meetingIds
      .map((id) => store.meeting(id))
      .filter(Boolean)
      .map((m) => serializeMeeting(m, { full: false, audioExists: audioExists(m) }));
    return { ...group, meetingIds: [...group.meetingIds], meetings };
  }

  async function handleGroupCreate(req, res) {
    let body;
    try {
      body = parseJsonBuffer(await readBody(req, MAX_JSON_BYTES));
    } catch (err) {
      return sendRequestError(res, err);
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return sendError(res, 400, 'invalid_body');
    const name = str(body.name, 100);
    if (!name) return sendError(res, 400, 'name_required', '묶음 이름을 입력하세요.');
    const meetingIds = Array.isArray(body.meetingIds)
      ? [...new Set(body.meetingIds.map((id) => str(id, 80)).filter((id) => store.meeting(id)))]
      : [];
    const ts = now();
    const group = normalizeGroupRecord({ id: genId('grp'), name, meetingIds, createdAt: ts, updatedAt: ts });
    db.groups.push(group);
    save();
    return sendJson(res, 200, { ok: true, group: serializeGroup(group) });
  }

  function handleGroupsList(res) {
    return sendJson(res, 200, {
      ok: true,
      count: db.groups.length,
      groups: [...db.groups].sort((a, b) => b.updatedAt - a.updatedAt).map(serializeGroup),
    });
  }

  async function handleGroupPatch(req, res, group) {
    let body;
    try {
      body = parseJsonBuffer(await readBody(req, MAX_JSON_BYTES));
    } catch (err) {
      return sendRequestError(res, err);
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return sendError(res, 400, 'invalid_body');
    if (body.name !== undefined) {
      const name = str(body.name, 100);
      if (!name) return sendError(res, 400, 'name_required');
      group.name = name;
    }
    if (Array.isArray(body.meetingIds)) {
      group.meetingIds = [...new Set(body.meetingIds.map((id) => str(id, 80)).filter((id) => store.meeting(id)))];
    }
    if (Array.isArray(body.addMeetingIds)) {
      for (const raw of body.addMeetingIds) {
        const id = str(raw, 80);
        if (id && store.meeting(id) && !group.meetingIds.includes(id)) group.meetingIds.push(id);
      }
    }
    if (Array.isArray(body.removeMeetingIds)) {
      const remove = new Set(body.removeMeetingIds.map((id) => str(id, 80)));
      group.meetingIds = group.meetingIds.filter((id) => !remove.has(id));
    }
    group.updatedAt = now();
    save();
    return sendJson(res, 200, { ok: true, group: serializeGroup(group) });
  }

  async function handleGroupSummarize(res, group) {
    const meetings = group.meetingIds.map((id) => store.meeting(id)).filter(Boolean);
    if (meetings.length === 0) return sendError(res, 400, 'no_meetings', '묶음에 회의가 없습니다.');
    if (!geminiApiKey) return sendError(res, 503, 'gemini_unavailable', '서버에 GEMINI_API_KEY가 설정되어야 종합 요약을 만들 수 있습니다.');
    try {
      const result = await summarizeGroupWithGemini({
        apiKey: geminiApiKey,
        model,
        groupName: group.name,
        meetings,
        fetchImpl,
        timeoutMs: 180_000,
      });
      group.summary = result.summary;
      group.decisions = result.decisions;
      group.actionItems = result.actionItems;
      group.openItems = result.openItems;
      group.summarizedAt = now();
      group.updatedAt = now();
      group.model = model;
      save();
      return sendJson(res, 200, { ok: true, group: serializeGroup(group) });
    } catch (err) {
      return sendError(res, 502, 'summarize_failed', `종합 요약에 실패했습니다: ${String(err.message || err).slice(0, 200)}`);
    }
  }

  // ---------------------------------------------------------------- backup

  function buildBackup(includeAudio) {
    const meetings = db.meetings.map((m) => {
      const copy = JSON.parse(JSON.stringify(m));
      if (includeAudio && m.audioFile) {
        try {
          const buf = fs.readFileSync(audioPathFor(m));
          copy.audioBase64 = buf.toString('base64');
          copy.audioMimeType = m.mimeType;
        } catch {
          /* audio not on disk */
        }
      }
      return copy;
    });
    return {
      ok: true,
      service: SERVICE_NAME,
      version: SERVICE_VERSION,
      exportedAt: new Date(now()).toISOString(),
      includesAudio: includeAudio === true,
      data: {
        live: JSON.parse(JSON.stringify(db.live)),
        meetings,
        groups: JSON.parse(JSON.stringify(db.groups)),
      },
    };
  }

  async function handleBackupImport(req, res) {
    let body;
    try {
      body = parseJsonBuffer(await readBody(req, MAX_UPLOAD_JSON_BYTES));
    } catch (err) {
      return sendRequestError(res, err);
    }
    const backup = body && typeof body === 'object' && body.data && typeof body.data === 'object' ? body : { data: body };
    const data = backup.data;
    if (!data || typeof data !== 'object' || !Array.isArray(data.meetings)) {
      return sendError(res, 400, 'invalid_backup', '백업 JSON 형식이 아닙니다.');
    }
    const mode = body.mode === 'replace' ? 'replace' : 'merge';
    if (mode === 'replace') {
      for (const m of db.meetings) {
        try {
          if (m.audioFile) fs.unlinkSync(audioPathFor(m));
        } catch {
          /* ignore */
        }
      }
      db.meetings = [];
      db.groups = [];
      if (data.live) {
        db.live = {
          settings: normalizeLiveSettings(data.live.settings),
          seq: 0,
          messages: [],
        };
      }
    }
    let meetings = 0;
    for (const raw of data.meetings) {
      const meeting = normalizeMeetingRecord(raw);
      if (!meeting) continue;
      if (!meeting.createdAt) meeting.createdAt = now();
      if (!meeting.updatedAt) meeting.updatedAt = meeting.createdAt;
      if (raw.audioBase64) {
        const buf = decodeBase64Audio(raw.audioBase64);
        if (buf && buf.length > 0) {
          storeMeetingAudio(meeting, buf, { pcm: false, mimeType: raw.audioMimeType || raw.mimeType || 'audio/wav', durationSec: meeting.durationSec });
        }
      }
      if (!meeting.audioFile || !audioExists(meeting)) {
        // Keep the record even when the audio did not survive a restart.
        if (!meeting.status) meeting.status = 'done';
      }
      const existingIdx = db.meetings.findIndex((m) => m.id === meeting.id);
      if (existingIdx !== -1) db.meetings[existingIdx] = meeting;
      else db.meetings.push(meeting);
      meetings += 1;
    }
    let groups = 0;
    for (const raw of Array.isArray(data.groups) ? data.groups : []) {
      const group = normalizeGroupRecord(raw);
      if (!group) continue;
      if (!group.createdAt) group.createdAt = now();
      if (!group.updatedAt) group.updatedAt = group.createdAt;
      const idx = db.groups.findIndex((g) => g.id === group.id);
      if (idx !== -1) db.groups[idx] = group;
      else db.groups.push(group);
      groups += 1;
    }
    if (data.live && Array.isArray(data.live.messages)) {
      const existing = new Map(db.live.messages.map((m) => [m.id, m]));
      for (const raw of data.live.messages) {
        if (!raw || typeof raw !== 'object' || typeof raw.text !== 'string') continue;
        const id = str(raw.id, 40) || `lm_${num(raw.seq, 0)}`;
        if (existing.has(id)) continue;
        const msg = {
          id,
          seq: Math.max(0, Math.trunc(num(raw.seq, 0))),
          role: raw.role === 'assistant' ? 'assistant' : 'user',
          text: str(raw.text, 1200),
          lang: str(raw.lang, 10) || 'ko',
          speak: raw.speak === true,
          mode: VALID_LIVE_MODES.includes(raw.mode) ? raw.mode : 'chat',
          pair: str(raw.pair, 10) || 'ko-en',
          source: str(raw.source, 30) || 'backup',
          createdAt: num(raw.createdAt, now()),
        };
        db.live.messages.push(msg);
        existing.set(id, msg);
      }
      db.live.messages.sort((a, b) => a.seq - b.seq);
      if (db.live.messages.length > MAX_LIVE_MESSAGES) db.live.messages = db.live.messages.slice(-MAX_LIVE_MESSAGES);
      db.live.seq = Math.max(db.live.seq, ...db.live.messages.map((m) => m.seq), 0);
    }
    save();
    return sendJson(res, 200, {
      ok: true,
      mode,
      imported: { meetings, groups, liveMessages: db.live.messages.length },
      meetings: db.meetings.length,
      groups: db.groups.length,
    });
  }

  // ---------------------------------------------------------------- router

  async function route(req, res, url, path) {
    const method = req.method || 'GET';
    const sub = path === '/suite' ? '' : path.slice('/suite'.length);

    // Dashboard static files (public). The API below enforces the access key.
    if (sub === '' || sub === '/') {
      if (method !== 'GET' && method !== 'HEAD') return sendError(res, 405, 'method_not_allowed');
      if (sub === '') {
        const qs = url.search ? url.search : '';
        res.writeHead(302, corsHeaders({ Location: `/suite/${qs}`, 'Cache-Control': 'no-store' }));
        return res.end();
      }
      if (serveStatic(req, res, 'index.html')) return;
      return sendError(res, 404, 'dashboard_not_found', '웹 대시보드 파일(public/suite)이 배포되지 않았습니다.');
    }
    if ((method === 'GET' || method === 'HEAD') && /\.(html|js|css|json|webmanifest|svg|png|ico|txt)$/i.test(sub)) {
      if (serveStatic(req, res, sub)) return;
      return sendError(res, 404, 'not_found');
    }

    if (!authenticate(req, url)) {
      return sendError(res, 401, 'unauthorized', '액세스 키가 맞지 않습니다. (?code= 또는 x-access-key)');
    }

    if (sub === '/health' && method === 'GET') {
      return sendJson(res, 200, {
        ok: true,
        service: SERVICE_NAME,
        version: SERVICE_VERSION,
        gemini: Boolean(geminiApiKey),
        model,
        meetings: db.meetings.length,
        groups: db.groups.length,
        liveMessages: db.live.messages.length,
        streams: streams.size,
        updatedAt: db.updatedAt,
      });
    }

    // ---- live
    if (sub === '/live/state' && method === 'GET') return handleLiveState(res, url);
    if (sub === '/live/text' && method === 'POST') return handleLiveText(req, res);
    if (sub === '/live/audio' && method === 'POST') return handleLiveAudio(req, res, url);
    if (sub === '/live/tts' && method === 'POST') return handleLiveTts(req, res);
    if ((sub === '/live/settings' || sub === '/live/mode') && method === 'POST') return handleLiveSettings(req, res);
    if (sub === '/live/history' && method === 'DELETE') {
      db.live.messages = [];
      db.live.seq = 0;
      save();
      return sendJson(res, 200, { ok: true, cleared: true });
    }
    if (sub.startsWith('/live/')) return sendError(res, 404, 'not_found');

    // ---- meetings (list / search / upload / streaming)
    if (sub === '/meetings' && method === 'GET') {
      const queryRaw = url.searchParams.get('q') ?? '';
      const terms = searchTermsOf(str(queryRaw, 120));
      if (terms.length > 0) {
        const matched = [];
        for (const m of db.meetings) {
          const groupName = (db.groups.find((g) => Array.isArray(g.meetingIds) && g.meetingIds.includes(m.id)) || {}).name || '';
          const result = searchMeeting(m, terms, { groupName });
          if (!result.matched) continue;
          const base = serializeMeeting(m, { full: false, audioExists: audioExists(m), groups: db.groups });
          matched.push({ ...base, matches: result.matches, matchCount: result.matchCount });
        }
        matched.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
        return sendJson(res, 200, { ok: true, count: matched.length, query: terms.join(' '), terms, meetings: matched });
      }
      const list = [...db.meetings]
        .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
        .map((m) => serializeMeeting(m, { full: false, audioExists: audioExists(m), groups: db.groups }));
      return sendJson(res, 200, { ok: true, count: list.length, meetings: list });
    }
    if (sub === '/meetings/upload' && method === 'POST') return handleUpload(req, res, url);
    if (sub === '/ask' && method === 'POST') return handleGlobalAsk(req, res);
    if (sub === '/meetings/stream/start' && method === 'POST') return handleStreamStart(req, res);

    let m = /^\/meetings\/stream\/([A-Za-z0-9_]+)\/(chunk|finish|cancel)$/.exec(sub);
    if (m && method === 'POST') {
      const id = m[1];
      if (m[2] === 'chunk') return handleStreamChunk(req, res, id);
      if (m[2] === 'finish') return handleStreamFinish(req, res, id);
      return handleStreamCancel(res, id);
    }

    // Analysis history: pick which analysis version is the representative (대표).
    m = /^\/meetings\/([A-Za-z0-9_]+)\/analyses\/([A-Za-z0-9_]+)\/select$/.exec(sub);
    if (m && method === 'POST') {
      const meeting = store.meeting(m[1]);
      if (!meeting) return sendError(res, 404, 'meeting_not_found', '회의를 찾을 수 없습니다.');
      return handleSelectAnalysis(res, meeting, m[2]);
    }

    m = /^\/meetings\/([A-Za-z0-9_]+)(\/audio|\/speakers|\/resummarize|\/ask|\/analyze|\/markdown|\/bookmarks)?$/.exec(sub);
    if (m) {
      const id = m[1];
      const action = m[2] || '';
      const meeting = store.meeting(id);
      if (!meeting) return sendError(res, 404, 'meeting_not_found', '회의를 찾을 수 없습니다.');
      if (action === '') return handleMeetingDetail(req, res, meeting, url);
      if (action === '/audio') return handleAudio(req, res, meeting);
      if (action === '/markdown' && (method === 'GET' || method === 'HEAD')) return handleMeetingMarkdown(res, meeting, url);
      if (action === '/speakers' && method === 'PATCH') return handleSpeakersPatch(req, res, meeting);
      if (action === '/resummarize' && method === 'POST') return handleResummarize(req, res, meeting);
      if (action === '/ask' && method === 'POST') return handleAsk(req, res, meeting);
      if (action === '/bookmarks' && method === 'POST') {
        let body;
        try {
          body = parseJsonBuffer(await readBody(req, MAX_JSON_BYTES));
        } catch (err) {
          return sendRequestError(res, err);
        }
        const sec = num(body?.sec ?? body?.time, NaN);
        if (!Number.isFinite(sec) || sec < 0) return sendError(res, 400, 'invalid_sec');
        const clamped = meeting.durationSec > 0 ? Math.min(sec, meeting.durationSec) : sec;
        meeting.bookmarks.push({
          id: `b${meeting.bookmarks.length + 1}`,
          sec: Math.round(clamped * 10) / 10,
          label: str(body?.label, 80) || '중요 시점',
        });
        meeting.updatedAt = now();
        save();
        return sendJson(res, 200, { ok: true, meeting: fullMeeting(meeting) });
      }
      if (action === '/analyze' && method === 'POST') {
        const file = audioPathFor(meeting);
        if (!fs.existsSync(file)) return sendError(res, 404, 'audio_not_found', '음성 파일이 없어 다시 분석할 수 없습니다.');
        meeting.status = 'processing';
        meeting.error = '';
        meeting.updatedAt = now();
        save();
        scheduleAnalysis(id);
        return sendJson(res, 202, { ok: true, meeting: fullMeeting(meeting) });
      }
      return sendError(res, 405, 'method_not_allowed');
    }

    // ---- groups
    if (sub === '/groups' && method === 'GET') return handleGroupsList(res);
    if (sub === '/groups' && method === 'POST') return handleGroupCreate(req, res);
    m = /^\/groups\/([A-Za-z0-9_]+)(\/summarize)?$/.exec(sub);
    if (m) {
      const group = store.group(m[1]);
      if (!group) return sendError(res, 404, 'group_not_found', '묶음을 찾을 수 없습니다.');
      if (m[2] === '/summarize' && method === 'POST') return handleGroupSummarize(res, group);
      if (method === 'GET') return sendJson(res, 200, { ok: true, group: serializeGroup(group) });
      if (method === 'PATCH') return handleGroupPatch(req, res, group);
      if (method === 'DELETE') {
        db.groups = db.groups.filter((g) => g.id !== group.id);
        save();
        return sendJson(res, 200, { ok: true, deleted: group.id });
      }
      return sendError(res, 405, 'method_not_allowed');
    }

    // ---- backup
    if (sub === '/backup' && method === 'GET') {
      const includeAudio = url.searchParams.get('audio') === '1';
      const backup = buildBackup(includeAudio);
      const data = Buffer.from(JSON.stringify(backup, null, 1), 'utf8');
      res.writeHead(200, corsHeaders({
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': data.length,
        'Content-Disposition': `attachment; filename="g2-suite-backup-${formatKst(now()).slice(0, 10)}.json"`,
        'Cache-Control': 'no-store',
      }));
      return res.end(data);
    }
    if (sub === '/backup/import' && method === 'POST') return handleBackupImport(req, res);

    return sendError(res, 404, 'not_found');
  }

  async function handle(req, res) {
    const url = new URL(req.url || '/', 'http://suite.local');
    const rawPath = url.pathname || '/';
    if (!(rawPath === '/suite' || rawPath.startsWith('/suite/'))) return false;
    // Keep `/suite/` distinct from `/suite` for the static redirect.
    if (rawPath === '/suite/') {
      if (req.method === 'OPTIONS') {
        res.writeHead(204, SUITE_CORS);
        res.end();
        return true;
      }
      try {
        await route(req, res, url, '/suite/');
      } catch (err) {
        sendRequestError(res, err);
      }
      return true;
    }
    const path = rawPath.replace(/\/+$/, '') || '/';
    if (req.method === 'OPTIONS') {
      res.writeHead(204, SUITE_CORS);
      res.end();
      return true;
    }
    try {
      await route(req, res, url, path);
    } catch (err) {
      sendRequestError(res, err);
    }
    return true;
  }

  return { handle, store, streams };
}

module.exports = {
  createSuiteRoutes,
  SERVICE_NAME,
  SERVICE_VERSION,
  SUITE_CORS,
  MAX_LIVE_MESSAGES,
  MIN_MEETING_SECONDS,
  normalizeMeetingRecord,
  normalizeBookmarks,
  buildMeetingMarkdown,
  serializeMeeting,
};
