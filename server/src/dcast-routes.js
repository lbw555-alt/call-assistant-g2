'use strict';

/**
 * D-Cast G2 relay routes (`/dcast/*`).
 *
 * D-Cast runs on a spare Android phone and drives the AI assistant apps. The
 * Even G2 glasses app (D-Cast G2, `com.leebyeongug.dcastg2`) asks a question by
 * voice/text, the phone polls `/dcast/pending`, runs the question through the
 * D-Cast router (same as a Telegram message) and uploads every AI answer, the
 * leader's final conclusion and status notices to `/dcast/messages`. The
 * glasses app reads `/dcast/state` and shows them on screen.
 *
 * Routes (require `x-access-key: <ACCESS_KEY>` or `Authorization: Bearer <key>`):
 *
 *   POST /dcast/ask         { text | question, source? } -> create a pending question
 *   POST /dcast/ask-audio   audio (base64 JSON or raw body) -> Gemini transcription
 *                           -> create a pending question
 *   GET  /dcast/pending     ?pop=1&limit=10 -> pending questions for the D-Cast phone
 *                           (pop=1 / pop=true marks the returned questions delivered)
 *   POST /dcast/pending/ack { ids: [...] } -> mark delivered (ack)
 *   POST /dcast/messages    one message, an array, or { messages: [...] }:
 *                           { questionId?, agentId?, agentName?, kind?, text?, append?, final?, status? }
 *                           kind: answer | conclusion (summary alias) | notice (status alias)
 *   GET  /dcast/state       ?limit=10 (max 30) -> recent questions with AI answers,
 *                           final conclusion and status
 *
 * State persists to /tmp/dcast-db.json (DCAST_DB_PATH overrides; free Render
 * wipes /tmp on restart, which just clears old questions).
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { URL } = require('node:url');
const { decodeBase64Audio, prepareAudioForGemini } = require('./audio');
const { NO_KEY_AUDIO_MESSAGE, transcribeWithGemini } = require('./ask');

const SERVICE_NAME = 'dcast-g2-relay';
const SERVICE_VERSION = '0.1.0';

const MAX_JSON_BYTES = 256 * 1024;
const MAX_AUDIO_BYTES = 15 * 1024 * 1024;
const MAX_QUESTION_CHARS = 2000;
const MAX_TEXT_CHARS = 12_000;
const MAX_NOTICE_CHARS = 4000;
const MAX_QUESTIONS = 50;
const MAX_NOTICES = 30;
const STATUSES = ['pending', 'delivered', 'working', 'done', 'error'];

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, x-access-key, Authorization',
  'Access-Control-Max-Age': '600',
};

function timingSafeKeyEquals(provided, expected) {
  if (typeof provided !== 'string' || provided.length === 0) return false;
  const a = crypto.createHash('sha256').update(provided, 'utf8').digest();
  const b = crypto.createHash('sha256').update(expected, 'utf8').digest();
  return crypto.timingSafeEqual(a, b);
}

function defaultAuthenticate(req, accessKey) {
  if (!accessKey) return true;
  const header = req.headers['x-access-key'];
  const provided = Array.isArray(header) ? header[0] : header;
  if (timingSafeKeyEquals(provided, accessKey)) return true;
  const auth = req.headers.authorization;
  if (typeof auth === 'string' && /^Bearer\s+/i.test(auth)) {
    return timingSafeKeyEquals(auth.replace(/^Bearer\s+/i, '').trim(), accessKey);
  }
  return false;
}

function sendJson(res, status, payload) {
  if (res.writableEnded) return;
  const data = JSON.stringify(payload);
  res.writeHead(status, {
    ...CORS_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(data),
    'Cache-Control': 'no-store',
  });
  res.end(data);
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

function str(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function clip(value, max) {
  const text = typeof value === 'string' ? value : '';
  return text.length > max ? text.slice(0, max) : text;
}

function sanitizeAnswer(raw, now) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const text = clip(str(raw.text), MAX_TEXT_CHARS);
  const agentId = str(raw.agentId ?? raw.agent ?? raw.from);
  const agentName = str(raw.agentName ?? raw.name) || agentId || 'D-Cast';
  if (!text) return null;
  const createdAt = Number.isFinite(Number(raw.createdAt)) ? Number(raw.createdAt) : now;
  const updatedAt = Number.isFinite(Number(raw.updatedAt)) ? Number(raw.updatedAt) : createdAt;
  return {
    id: str(raw.id) || `a-${createdAt}-${Math.random().toString(36).slice(2, 8)}`,
    agentId: agentId || agentName,
    agentName,
    kind: raw.kind === 'conclusion' ? 'conclusion' : 'answer',
    text,
    createdAt,
    updatedAt,
  };
}

function sanitizeNotice(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const text = clip(str(raw.text), MAX_NOTICE_CHARS);
  if (!text) return null;
  const createdAt = Number.isFinite(Number(raw.createdAt)) ? Number(raw.createdAt) : Date.now();
  return { text, createdAt };
}

function sanitizeQuestion(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = str(raw.id);
  const text = clip(str(raw.text), MAX_QUESTION_CHARS);
  if (!id || !text) return null;
  const createdAt = Number.isFinite(Number(raw.createdAt)) ? Number(raw.createdAt) : Date.now();
  const updatedAt = Number.isFinite(Number(raw.updatedAt)) ? Number(raw.updatedAt) : createdAt;
  const answers = [];
  if (Array.isArray(raw.answers)) {
    for (const item of raw.answers) {
      const answer = sanitizeAnswer(item, createdAt);
      if (answer) answers.push(answer);
      if (answers.length >= 24) break;
    }
  }
  const notices = [];
  if (Array.isArray(raw.notices)) {
    for (const item of raw.notices) {
      const notice = sanitizeNotice(item);
      if (notice) notices.push(notice);
    }
  }
  return {
    id,
    text,
    source: str(raw.source) || 'glasses',
    status: STATUSES.includes(raw.status) ? raw.status : 'pending',
    createdAt,
    updatedAt,
    deliveredAt: Number.isFinite(Number(raw.deliveredAt)) && Number(raw.deliveredAt) > 0 ? Number(raw.deliveredAt) : null,
    conclusion: clip(str(raw.conclusion), MAX_TEXT_CHARS),
    conclusionAt: Number.isFinite(Number(raw.conclusionAt)) && Number(raw.conclusionAt) > 0 ? Number(raw.conclusionAt) : null,
    answers,
    notices: notices.slice(-MAX_NOTICES),
  };
}

function emptyState() {
  return { version: 1, seq: 0, updatedAt: null, questions: [] };
}

class DcastStore {
  constructor(options = {}) {
    this.dbPath = options.dbPath === undefined ? '/tmp/dcast-db.json' : options.dbPath;
    this.now = options.now || Date.now;
    this.state = emptyState();
    this.load();
  }

  load() {
    try {
      if (!this.dbPath) return;
      const raw = fs.readFileSync(this.dbPath, 'utf8');
      const parsed = JSON.parse(raw);
      const state = emptyState();
      if (parsed && typeof parsed === 'object') {
        state.seq = Number.isFinite(Number(parsed.seq)) ? Math.max(0, Math.trunc(Number(parsed.seq))) : 0;
        state.updatedAt = Number.isFinite(Number(parsed.updatedAt)) ? Number(parsed.updatedAt) : null;
        if (Array.isArray(parsed.questions)) {
          for (const item of parsed.questions) {
            const q = sanitizeQuestion(item);
            if (q) state.questions.push(q);
          }
        }
      }
      state.questions = state.questions.slice(-MAX_QUESTIONS);
      this.state = state;
    } catch {
      this.state = emptyState();
    }
  }

  persist() {
    try {
      if (!this.dbPath) return;
      fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
      const tmp = `${this.dbPath}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2));
      fs.renameSync(tmp, this.dbPath);
    } catch {
      /* best effort; memory still holds the state */
    }
  }

  touch() {
    this.state.updatedAt = this.now();
  }

  /** Deep copy of one question (what the API returns). */
  static snapshotQuestion(q, options = {}) {
    const notices = options.notices === false ? [] : q.notices.slice(-10);
    return {
      id: q.id,
      text: q.text,
      source: q.source,
      status: q.status,
      createdAt: q.createdAt,
      updatedAt: q.updatedAt,
      deliveredAt: q.deliveredAt,
      conclusion: q.conclusion,
      conclusionAt: q.conclusionAt,
      answers: q.answers.map((a) => ({ ...a })),
      notices: notices.map((n) => ({ ...n })),
      noticeCount: q.notices.length,
    };
  }

  listNewestFirst() {
    return [...this.state.questions].sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id));
  }

  find(id) {
    return this.state.questions.find((q) => q.id === id) || null;
  }

  createQuestion({ text, source = 'glasses' }) {
    const clean = str(text);
    if (!clean) return { ok: false, error: 'text_required' };
    if (clean.length > MAX_QUESTION_CHARS) return { ok: false, error: 'text_too_long' };
    this.state.seq += 1;
    const t = this.now();
    const q = {
      id: `q-${this.state.seq}`,
      text: clean,
      source: str(source) || 'glasses',
      status: 'pending',
      createdAt: t,
      updatedAt: t,
      deliveredAt: null,
      conclusion: '',
      conclusionAt: null,
      answers: [],
      notices: [],
    };
    this.state.questions.push(q);
    while (this.state.questions.length > MAX_QUESTIONS) this.state.questions.shift();
    this.touch();
    this.persist();
    return { ok: true, question: DcastStore.snapshotQuestion(q) };
  }

  /** Pending questions (status pending). pop=true marks them delivered. */
  pending({ pop = false, limit = 10 } = {}) {
    const max = Math.min(50, Math.max(1, Number.isFinite(limit) ? Math.trunc(limit) : 10));
    const list = this.listNewestFirst()
      .filter((q) => q.status === 'pending')
      .sort((a, b) => a.createdAt - b.createdAt)
      .slice(0, max);
    if (pop && list.length > 0) {
      const t = this.now();
      for (const q of list) {
        q.status = 'delivered';
        q.deliveredAt = t;
        q.updatedAt = t;
      }
      this.touch();
      this.persist();
    }
    return list.map((q) => ({
      id: q.id,
      text: q.text,
      source: q.source,
      createdAt: q.createdAt,
      deliveredAt: pop ? q.deliveredAt : null,
    }));
  }

  ack(ids) {
    const wanted = new Set((Array.isArray(ids) ? ids : []).map((v) => str(v)).filter(Boolean));
    const acked = [];
    if (wanted.size === 0) return acked;
    const t = this.now();
    for (const q of this.state.questions) {
      if (q.status === 'pending' && wanted.has(q.id)) {
        q.status = 'delivered';
        q.deliveredAt = t;
        q.updatedAt = t;
        acked.push(q.id);
      }
    }
    if (acked.length > 0) {
      this.touch();
      this.persist();
    }
    return acked;
  }

  /**
   * Attach one uploaded message (AI answer, final conclusion, status notice) to
   * a question. Missing questionId → the newest question (or a placeholder one).
   */
  applyMessage(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, error: 'invalid_message' };
    }
    const text = clip(str(raw.text), MAX_TEXT_CHARS).trim();
    let kind = str(raw.kind ?? raw.type).toLowerCase();
    const agentId = str(raw.agentId ?? raw.agent ?? raw.from);
    const agentName = str(raw.agentName ?? raw.name) || agentId || 'D-Cast';
    if (!kind) kind = agentId ? 'answer' : 'notice';
    if (kind === 'status') kind = 'notice';
    if (kind === 'summary') kind = 'conclusion';
    if (!['answer', 'conclusion', 'notice'].includes(kind)) {
      return { ok: false, error: 'invalid_kind' };
    }
    const status = str(raw.status).toLowerCase();
    if (kind !== 'notice' && !text && !STATUSES.includes(status)) {
      return { ok: false, error: 'text_required' };
    }
    if (kind === 'notice' && !text && !STATUSES.includes(status)) {
      return { ok: false, error: 'text_required' };
    }

    let q = null;
    const questionId = str(raw.questionId ?? raw.question);
    if (questionId) {
      q = this.find(questionId);
      if (!q) return { ok: false, error: 'question_not_found' };
    } else {
      q = this.listNewestFirst()[0] || null;
      if (!q) {
        const created = this.createQuestion({ text: 'D-Cast 알림', source: 'dcast' });
        q = this.find(created.question.id);
      }
    }

    const t = this.now();
    if (kind === 'answer') {
      if (text) {
        const key = agentId || agentName;
        const existing = q.answers.find((a) => a.agentId === key && a.kind === 'answer');
        const append = raw.append === true;
        if (existing && append) {
          const merged = existing.text + '\n' + text;
          existing.text = clip(merged, MAX_TEXT_CHARS);
          existing.updatedAt = t;
        } else if (existing) {
          existing.text = text;
          existing.agentName = agentName;
          existing.updatedAt = t;
        } else {
          q.answers.push({
            id: `a-${this.state.seq}-${q.answers.length + 1}`,
            agentId: key,
            agentName,
            kind: 'answer',
            text,
            createdAt: t,
            updatedAt: t,
          });
        }
        if (q.status !== 'done') q.status = 'working';
      }
    } else if (kind === 'conclusion') {
      if (text) {
        q.conclusion = raw.append === true && q.conclusion ? clip(q.conclusion + '\n' + text, MAX_TEXT_CHARS) : text;
        q.conclusionAt = t;
        q.status = 'done';
      }
    } else {
      if (text) {
        q.notices.push({ text: clip(text, MAX_NOTICE_CHARS), createdAt: t });
        if (q.notices.length > MAX_NOTICES) q.notices.splice(0, q.notices.length - MAX_NOTICES);
      }
      if (STATUSES.includes(status)) q.status = status;
      else if (q.status === 'pending' || q.status === 'delivered') q.status = 'working';
    }
    if (raw.final === true && kind !== 'conclusion') q.status = 'done';
    q.updatedAt = t;
    this.touch();
    this.persist();
    return { ok: true, question: DcastStore.snapshotQuestion(q), questionId: q.id };
  }

  applyMessages(body) {
    let messages;
    if (Array.isArray(body)) messages = body;
    else if (body && typeof body === 'object' && Array.isArray(body.messages)) messages = body.messages;
    else messages = [body];
    if (messages.length === 0) return { ok: false, error: 'messages_required' };
    if (messages.length > 100) return { ok: false, error: 'too_many_messages' };
    let accepted = 0;
    const rejected = [];
    let last = null;
    for (const message of messages) {
      const result = this.applyMessage(message);
      if (result.ok) {
        accepted += 1;
        last = result;
      } else {
        rejected.push(result.error);
      }
    }
    if (accepted === 0) {
      return { ok: false, error: rejected[0] || 'invalid_message', rejected: rejected.length };
    }
    return {
      ok: true,
      accepted,
      rejected: rejected.length,
      errors: rejected.length ? rejected : undefined,
      questionId: last.questionId,
      question: last.question,
    };
  }

  stateResponse({ limit = 10, questionId } = {}) {
    const max = Math.min(30, Math.max(1, Number.isFinite(limit) ? Math.trunc(limit) : 10));
    const newest = this.listNewestFirst();
    const active = newest[0] || null;
    const questions = newest.slice(0, max).map((q) => DcastStore.snapshotQuestion(q));
    const wanted = questionId ? this.find(questionId) : null;
    if (wanted && !questions.some((q) => q.id === wanted.id)) {
      questions.unshift(DcastStore.snapshotQuestion(wanted));
    }
    return {
      ok: true,
      service: SERVICE_NAME,
      version: SERVICE_VERSION,
      updatedAt: this.state.updatedAt,
      count: this.state.questions.length,
      activeQuestionId: active ? active.id : null,
      active: active ? DcastStore.snapshotQuestion(active) : null,
      questions,
    };
  }
}

function parseLimit(raw, fallback) {
  if (raw === null || raw === undefined || raw === '') return fallback;
  if (!/^\d+$/.test(String(raw).trim())) return null;
  return Number.parseInt(String(raw), 10);
}

function createDcastRoutes(options = {}) {
  const accessKey = typeof options.accessKey === 'string' ? options.accessKey : '';
  const now = options.now || Date.now;
  const geminiApiKey = typeof options.geminiApiKey === 'string' ? options.geminiApiKey : '';
  const model = options.model || 'gemini-3.5-flash-lite';
  const fetchImpl = options.fetchImpl || fetch;
  const audioTimeoutMs = Number.isFinite(options.audioTimeoutMs) ? options.audioTimeoutMs : 60_000;
  const authenticate =
    typeof options.authenticate === 'function' ? options.authenticate : (req) => defaultAuthenticate(req, accessKey);
  const store =
    options.store ||
    new DcastStore({
      dbPath: options.dbPath === undefined ? process.env.DCAST_DB_PATH || '/tmp/dcast-db.json' : options.dbPath,
      now,
    });

  function handleOptions(res) {
    res.writeHead(204, CORS_HEADERS);
    res.end();
  }

  async function handleAsk(req, res) {
    const body = parseJsonBuffer(await readBody(req, MAX_JSON_BYTES));
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      sendJson(res, 400, { ok: false, error: 'invalid_body' });
      return;
    }
    const text = str(body.text ?? body.question);
    if (!text) {
      sendJson(res, 400, { ok: false, error: 'text_required', message: '질문 내용이 비어 있습니다.' });
      return;
    }
    if (text.length > MAX_QUESTION_CHARS) {
      sendJson(res, 400, { ok: false, error: 'text_too_long', message: '질문이 너무 깁니다.' });
      return;
    }
    const result = store.createQuestion({ text, source: str(body.source) || 'glasses' });
    sendJson(res, 200, { ok: true, questionId: result.question.id, question: result.question });
  }

  async function handleAskAudio(req, res) {
    const contentType = String(req.headers['content-type'] || '');
    const isJson = contentType.split(';')[0].trim().toLowerCase() === 'application/json';
    const rawBody = await readBody(req, MAX_AUDIO_BYTES);
    let audioBuffer = null;
    let declaredFormat = '';
    let declaredSampleRate = 0;
    if (isJson) {
      const body = parseJsonBuffer(rawBody);
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        sendJson(res, 400, { ok: false, error: 'invalid_body' });
        return;
      }
      const b64 = body.audioBase64 ?? body.audio ?? body.data;
      audioBuffer = decodeBase64Audio(b64);
      declaredFormat = typeof body.mimeType === 'string' ? body.mimeType : typeof body.format === 'string' ? body.format : '';
      declaredSampleRate = Number.isFinite(Number(body.sampleRate)) ? Number(body.sampleRate) : 0;
    } else {
      audioBuffer = rawBody;
    }
    if (!audioBuffer || audioBuffer.length === 0) {
      sendJson(res, 400, { ok: false, error: 'invalid_audio', message: '녹음된 오디오가 없습니다.' });
      return;
    }
    const prepared = prepareAudioForGemini(audioBuffer, isJson ? '' : contentType, declaredFormat, declaredSampleRate);
    if (!geminiApiKey) {
      sendJson(res, 503, {
        ok: false,
        error: 'stt_unavailable',
        message: NO_KEY_AUDIO_MESSAGE,
      });
      return;
    }
    try {
      const result = await transcribeWithGemini({
        apiKey: geminiApiKey,
        model,
        audioBase64: prepared.buffer.toString('base64'),
        mimeType: prepared.mimeType,
        fetchImpl,
        timeoutMs: audioTimeoutMs,
      });
      const created = store.createQuestion({ text: result.text, source: 'glasses-voice' });
      sendJson(res, 200, {
        ok: true,
        transcribed: true,
        text: created.question.text,
        questionId: created.question.id,
        question: created.question,
        source: 'gemini',
        model,
      });
    } catch (err) {
      sendJson(res, 502, {
        ok: false,
        error: 'stt_failed',
        message: `음성 인식에 실패했습니다. 다시 말해 주세요. (${err.message})`,
      });
    }
  }

  async function handle(req, res) {
    let url;
    try {
      url = new URL(req.url || '/', 'http://localhost');
    } catch {
      return false;
    }
    const pathname = url.pathname.replace(/\/+$/, '') || '/';
    if (pathname !== '/dcast' && !pathname.startsWith('/dcast/')) return false;

    if (req.method === 'OPTIONS') {
      handleOptions(res);
      return true;
    }

    try {
      if (!authenticate(req)) {
        sendJson(res, 401, { ok: false, error: 'unauthorized', message: '액세스 키가 올바르지 않습니다.' });
        return true;
      }

      if (pathname === '/dcast/ask') {
        if (req.method !== 'POST') {
          sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
          return true;
        }
        await handleAsk(req, res);
        return true;
      }

      if (pathname === '/dcast/ask-audio') {
        if (req.method !== 'POST') {
          sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
          return true;
        }
        await handleAskAudio(req, res);
        return true;
      }

      if (pathname === '/dcast/pending') {
        if (req.method !== 'GET') {
          sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
          return true;
        }
        const limit = parseLimit(url.searchParams.get('limit'), 10);
        if (limit === null) {
          sendJson(res, 400, { ok: false, error: 'invalid_limit' });
          return true;
        }
        const popRaw = (url.searchParams.get('pop') || '').toLowerCase();
        const pop = popRaw === '1' || popRaw === 'true' || popRaw === 'yes';
        const questions = store.pending({ pop, limit });
        sendJson(res, 200, { ok: true, count: questions.length, questions });
        return true;
      }

      if (pathname === '/dcast/pending/ack') {
        if (req.method !== 'POST') {
          sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
          return true;
        }
        const body = parseJsonBuffer(await readBody(req, MAX_JSON_BYTES));
        const ids = Array.isArray(body) ? body : body && Array.isArray(body.ids) ? body.ids : body && body.id ? [body.id] : [];
        const acked = store.ack(ids);
        sendJson(res, 200, { ok: true, acked, count: acked.length });
        return true;
      }

      if (pathname === '/dcast/messages') {
        if (req.method !== 'POST') {
          sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
          return true;
        }
        const body = parseJsonBuffer(await readBody(req, MAX_JSON_BYTES));
        const result = store.applyMessages(body);
        if (!result.ok) {
          sendJson(res, 400, { ok: false, error: result.error, message: '메시지를 처리할 수 없습니다.' });
          return true;
        }
        sendJson(res, 200, {
          ok: true,
          accepted: result.accepted,
          rejected: result.rejected,
          ...(result.errors ? { errors: result.errors } : {}),
          questionId: result.questionId,
          question: result.question,
        });
        return true;
      }

      if (pathname === '/dcast/state') {
        if (req.method !== 'GET') {
          sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
          return true;
        }
        const limit = parseLimit(url.searchParams.get('limit'), 10);
        if (limit === null) {
          sendJson(res, 400, { ok: false, error: 'invalid_limit' });
          return true;
        }
        const questionId = str(url.searchParams.get('questionId')) || undefined;
        sendJson(res, 200, store.stateResponse({ limit, questionId }));
        return true;
      }

      sendJson(res, 404, { ok: false, error: 'not_found' });
      return true;
    } catch (err) {
      const status = err && Number.isInteger(err.status) ? err.status : 500;
      if (status === 413) {
        sendJson(res, 413, { ok: false, error: 'payload_too_large' });
        return true;
      }
      if (status === 400) {
        sendJson(res, 400, { ok: false, error: 'invalid_body', message: '요청 본문이 올바른 JSON이 아닙니다.' });
        return true;
      }
      sendJson(res, 500, { ok: false, error: 'internal_error' });
      return true;
    }
  }

  return { handle, store };
}

module.exports = {
  createDcastRoutes,
  DcastStore,
  CORS_HEADERS,
  MAX_JSON_BYTES,
  MAX_AUDIO_BYTES,
  MAX_QUESTION_CHARS,
  MAX_TEXT_CHARS,
  STATUSES,
  SERVICE_NAME,
  SERVICE_VERSION,
};
