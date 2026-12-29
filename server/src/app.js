'use strict';

/**
 * Call Assistant G2 HTTP server.
 *
 *   GET  /health       public  { ok, callsCount, updatedAt }
 *   GET  /calls        auth    stored call records (newest first)
 *   POST /calls/sync   auth    idempotent upsert (array | {calls} | single call)
 *   POST /ask          auth    { question } -> { question, answer, source }
 *   POST /ask-audio    auth    base64 JSON or raw audio (WAV/WebM/PCM) ->
 *                              { question, answer, source }
 *   GET  /nh/quotes    public  ?symbols=SPY,005930.KS,KRW=X -> live quotes
 *                              (Yahoo Finance chart API, 2-min in-memory cache)
 *   GET  /nh/portfolio public  { ok, updatedAt, portfolio } for the NH Stock G2 app
 *   POST /nh/portfolio auth    { portfolio } -> validate + save (memory + disk)
 *                              (PUT is accepted as an alias)
 *   /cal/*             auth    Calendar Tasks G2 routes mounted from ./cal-routes.js
 *                              (GET /cal/state, POST /cal/state/sync, POST /cal/tasks/action,
 *                               GET /cal/actions, POST /cal/actions/ack)
 *   /g2-control/*      auth    G2 Control MacroDroid webhook relay mounted from ./g2-control-routes.js
 *                              (GET/POST /g2-control/config, POST /g2-control/trigger)
 *   /dcast/*           auth    D-Cast G2 routes mounted from ./dcast-routes.js
 *                              (POST /dcast/ask, POST /dcast/ask-audio, GET /dcast/pending,
 *                               POST /dcast/pending/ack, POST /dcast/messages, GET /dcast/state)
 *   /pickle/*          auth    Pickle G2 standalone routes mounted from ./pickle-routes.js —
 *                              answers on the server itself (no tablet / D-Cast polling)
 *                              (GET /pickle/state, POST /pickle/ask, POST /pickle/ask-audio,
 *                               GET/POST /pickle/photo (?code= or header), DELETE /pickle/state)
 *   /suite/*           mixed   G2 Suite (Live AI 통화·통역 + 실전형 회의록 + 모바일 웹 대시보드)
 *                              mounted from ./suite-routes.js. `/suite/` serves the public
 *                              dashboard page; every API requires ACCESS_KEY (header or
 *                              ?code=). Existing routes above are untouched.
 *
 * Authentication: when ACCESS_KEY is configured, requests must send
 * `x-access-key: <key>` (or `Authorization: Bearer <key>`). When ACCESS_KEY
 * is not set, the endpoints are open (local development only).
 */

const http = require('node:http');
const crypto = require('node:crypto');
const { CallStore, MAX_CALLS } = require('./store');
const {
  DEFAULT_MODEL,
  NO_KEY_AUDIO_MESSAGE,
  askWithGemini,
  askAudioWithGemini,
  fallbackAnswer,
} = require('./ask');
const { decodeBase64Audio, prepareAudioForGemini } = require('./audio');
const {
  createQuoteService,
  parseSymbolList,
  FX_SYMBOL,
  SERVICE_NAME: QUOTES_SERVICE_NAME,
  SERVICE_VERSION: QUOTES_SERVICE_VERSION,
} = require('./quotes');
const { createPortfolioStore } = require('./nh-portfolio');
const { createCalRoutes } = require('./cal-routes');
const { createG2ControlRoutes } = require('./g2-control-routes');
const { createDcastRoutes } = require('./dcast-routes');
const { createPickleRoutes } = require('./pickle-routes');
const { createSuiteRoutes } = require('./suite-routes');

const SERVICE_NAME = 'call-assistant-g2-relay';
const SERVICE_VERSION = '0.1.0';

const MAX_JSON_BYTES = 4 * 1024 * 1024;
// /calls/sync accepts the processor's chunked uploads (and a full-list resync).
const MAX_SYNC_BYTES = 16 * 1024 * 1024;
const MAX_AUDIO_BYTES = 15 * 1024 * 1024;
const MAX_QUESTION_CHARS = 2000;

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, x-access-key, Authorization, Range',
  'Access-Control-Max-Age': '600',
};

function timingSafeKeyEquals(provided, expected) {
  if (typeof provided !== 'string' || provided.length === 0) return false;
  const a = crypto.createHash('sha256').update(provided, 'utf8').digest();
  const b = crypto.createHash('sha256').update(expected, 'utf8').digest();
  return crypto.timingSafeEqual(a, b);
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

function sendRequestError(res, err) {
  const status = err && Number.isInteger(err.status) ? err.status : 500;
  if (status === 413) {
    sendJson(res, 413, { ok: false, error: 'payload_too_large' });
    return;
  }
  if (status === 400) {
    sendJson(res, 400, { ok: false, error: 'invalid_body', detail: err.message });
    return;
  }
  sendJson(res, 500, { ok: false, error: 'internal_error' });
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

function createApp(options = {}) {
  const accessKey = typeof options.accessKey === 'string' ? options.accessKey : '';
  const geminiApiKey = typeof options.geminiApiKey === 'string' ? options.geminiApiKey : '';
  const model = options.model || DEFAULT_MODEL;
  const dbPath = options.dbPath || '/tmp/calls-db.json';
  const now = options.now || Date.now;
  const fetchImpl = options.fetchImpl || fetch;
  const store = new CallStore({ dbPath, now });
  store.load();
  // NH Stock G2 quote service (`GET /nh/quotes`). Kept separate from the
  // Gemini fetchImpl so the two integrations never share a mock in tests.
  const quoteService =
    options.quoteService || createQuoteService({ fetchImpl: options.quoteFetchImpl, ttlMs: options.quoteTtlMs });
  // NH Stock G2 portfolio store (`GET/POST /nh/portfolio`). Persists to
  // /tmp/nh-portfolio.json and falls back to the bundled default portfolio
  // whenever the free Render container restarts.
  const portfolioStore =
    options.portfolioStore ||
    createPortfolioStore({
      dbPath: options.portfolioDbPath === undefined ? undefined : options.portfolioDbPath,
      defaultPath: options.portfolioDefaultPath,
      now,
    });

  // Calendar Tasks G2 routes (`/cal/*`). Pure module that handles only /cal
  // paths and returns false for everything else. Shares ACCESS_KEY with the
  // relay; state persists to /tmp/cal-db.json (free Render /tmp resets on
  // restart — sync_google.py re-pushes the full mirror with replace:true).
  const calRoutes = options.calRoutes || createCalRoutes({
    accessKey,
    dbPath: options.calDbPath === undefined ? process.env.CAL_DB_PATH || '/tmp/cal-db.json' : options.calDbPath,
    now,
  });

  // G2 Control routes (`/g2-control/*`) — MacroDroid webhook relay for the G2
  // Control glasses app. Config persists to /tmp/g2-control.json; after a free
  // Render restart the phone app re-pushes its locally saved webhook URL.
  const g2ControlRoutes =
    options.g2ControlRoutes ||
    createG2ControlRoutes({
      accessKey,
      dbPath:
        options.g2ControlDbPath === undefined
          ? process.env.G2_CONTROL_DB_PATH || '/tmp/g2-control.json'
          : options.g2ControlDbPath,
      now,
      fetchImpl: options.g2ControlFetchImpl || fetch,
    });

  // D-Cast G2 routes (`/dcast/*`) — glasses app ↔ D-Cast phone relay.
  // Questions, AI answers and the leader's final conclusion persist to
  // /tmp/dcast-db.json (DCAST_DB_PATH overrides; free Render wipes /tmp on restart).
  const dcastRoutes =
    options.dcastRoutes ||
    createDcastRoutes({
      accessKey,
      dbPath: options.dcastDbPath === undefined ? process.env.DCAST_DB_PATH || '/tmp/dcast-db.json' : options.dcastDbPath,
      now,
      geminiApiKey: options.dcastGeminiApiKey === undefined ? geminiApiKey : options.dcastGeminiApiKey,
      model: options.dcastModel || model,
      fetchImpl: options.dcastFetchImpl || fetchImpl,
      audioTimeoutMs: options.audioTimeoutMs,
    });

  // Pickle G2 standalone routes (`/pickle/*`) — the server answers the glasses
  // itself with Gemini using the context already held in the stores above
  // (calendar/tasks, call summaries, NH portfolio). Fully separate from
  // `/dcast/*`. State persists to /tmp/pickle-db.json (PICKLE_DB_PATH overrides).
  const pickleRoutes =
    options.pickleRoutes ||
    createPickleRoutes({
      accessKey,
      dbPath: options.pickleDbPath === undefined ? process.env.PICKLE_DB_PATH || '/tmp/pickle-db.json' : options.pickleDbPath,
      now,
      geminiApiKey: options.pickleGeminiApiKey === undefined ? geminiApiKey : options.pickleGeminiApiKey,
      model: options.pickleModel || model,
      fetchImpl: options.pickleFetchImpl || fetchImpl,
      audioTimeoutMs: options.pickleAudioTimeoutMs,
      answerTimeoutMs: options.pickleAnswerTimeoutMs,
      photoTtlMs: options.picklePhotoTtlMs,
      captureWindowMs: options.pickleCaptureWindowMs,
      photoWaitMs: options.picklePhotoWaitMs,
      calStore: calRoutes.store,
      callStore: store,
      portfolioStore,
    });

  // G2 Suite routes (`/suite/*`) — Live 통화·통역, 회의록, 대시보드. Separate
  // store (/tmp/suite-db.json) and audio dir (/tmp/suite-audio); never touches
  // the existing stores or route prefixes.
  const suiteRoutes =
    options.suiteRoutes ||
    createSuiteRoutes({
      accessKey,
      dbPath: options.suiteDbPath === undefined ? process.env.SUITE_DB_PATH || '/tmp/suite-db.json' : options.suiteDbPath,
      audioDir: options.suiteAudioDir === undefined ? process.env.SUITE_AUDIO_DIR || '/tmp/suite-audio' : options.suiteAudioDir,
      publicDir: options.suitePublicDir,
      now,
      geminiApiKey: options.suiteGeminiApiKey === undefined ? geminiApiKey : options.suiteGeminiApiKey,
      model: options.suiteModel || model,
      fetchImpl: options.suiteFetchImpl || fetchImpl,
      liveTimeoutMs: options.suiteLiveTimeoutMs,
      analysisTimeoutMs: options.suiteAnalysisTimeoutMs,
      uploadThresholdBytes: options.suiteUploadThresholdBytes,
    });

  function fxFromQuote(quote) {
    if (!quote) return null;
    return {
      symbol: FX_SYMBOL,
      rate: quote.price,
      prevClose: quote.prevClose,
      change: quote.change,
      changePercent: quote.changePercent,
      marketTime: quote.marketTime,
      stale: quote.stale === true,
    };
  }

  function authenticate(req) {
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

  async function handleAsk(req, res) {
    const body = parseJsonBuffer(await readBody(req, MAX_JSON_BYTES));
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      sendJson(res, 400, { ok: false, error: 'invalid_body' });
      return;
    }
    const question = typeof body.question === 'string' ? body.question.trim() : '';
    if (!question) {
      sendJson(res, 400, { ok: false, error: 'question_required' });
      return;
    }
    if (question.length > MAX_QUESTION_CHARS) {
      sendJson(res, 400, { ok: false, error: 'question_too_long' });
      return;
    }
    const calls = store.list();

    if (geminiApiKey) {
      try {
        const result = await askWithGemini({ apiKey: geminiApiKey, model, calls, question, fetchImpl });
        sendJson(res, 200, {
          ok: true,
          question,
          answer: result.answer,
          source: 'gemini',
          model,
          usedCalls: calls.slice(0, 5).map((call) => call.id),
        });
        return;
      } catch (err) {
        const result = fallbackAnswer(calls, question);
        sendJson(res, 200, {
          ok: true,
          question,
          answer: result.answer,
          source: 'fallback',
          usedCalls: result.usedCalls,
          warning: `Gemini 호출 실패로 키워드 검색 결과를 반환했습니다: ${err.message}`,
        });
        return;
      }
    }

    const result = fallbackAnswer(calls, question);
    sendJson(res, 200, {
      ok: true,
      question,
      answer: result.answer,
      source: 'fallback',
      usedCalls: result.usedCalls,
    });
  }

  async function handleAskAudio(req, res) {
    const contentType = String(req.headers['content-type'] || '');
    const isJson = contentType.split(';')[0].trim().toLowerCase() === 'application/json';
    const rawBody = await readBody(req, MAX_AUDIO_BYTES);

    let audioBuffer = null;
    let declaredFormat = '';
    let declaredSampleRate = 0;
    let headerContentType = contentType;

    if (isJson) {
      const body = parseJsonBuffer(rawBody);
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        sendJson(res, 400, { ok: false, error: 'invalid_body' });
        return;
      }
      const b64 = body.audioBase64 ?? body.audio ?? body.data;
      audioBuffer = decodeBase64Audio(b64);
      declaredFormat = typeof body.mimeType === 'string' ? body.mimeType : typeof body.format === 'string' ? body.format : typeof body.contentType === 'string' ? body.contentType : '';
      declaredSampleRate = Number.isFinite(Number(body.sampleRate)) ? Number(body.sampleRate) : 0;
      headerContentType = '';
    } else {
      audioBuffer = rawBody;
    }

    if (!audioBuffer || audioBuffer.length === 0) {
      sendJson(res, 400, { ok: false, error: 'invalid_audio' });
      return;
    }

    const prepared = prepareAudioForGemini(audioBuffer, headerContentType, declaredFormat, declaredSampleRate);

    if (!geminiApiKey) {
      sendJson(res, 200, {
        ok: true,
        question: '',
        answer: NO_KEY_AUDIO_MESSAGE,
        source: 'unavailable',
        mimeType: prepared.mimeType,
      });
      return;
    }

    try {
      const result = await askAudioWithGemini({
        apiKey: geminiApiKey,
        model,
        calls: store.list(),
        audioBase64: prepared.buffer.toString('base64'),
        mimeType: prepared.mimeType,
        fetchImpl,
        timeoutMs: options.audioTimeoutMs || 120_000,
      });
      sendJson(res, 200, {
        ok: true,
        question: result.question,
        answer: result.answer,
        source: 'gemini',
        model,
        mimeType: prepared.mimeType,
      });
    } catch (err) {
      sendJson(res, 200, {
        ok: true,
        question: '',
        answer: '음성 질문을 처리하지 못했습니다. 잠시 후 다시 시도하거나 텍스트로 질문해 주세요.',
        source: 'error',
        error: err.message,
      });
    }
  }

  async function handle(req, res) {
    const url = new URL(req.url || '/', 'http://call-assistant.local');
    const path = url.pathname.replace(/\/+$/, '') || '/';

    // G2 Suite (`/suite/*`) — handles its own paths and CORS/OPTIONS; returns
    // false for everything else so the existing routes below are unaffected.
    if (path === '/suite' || path.startsWith('/suite/')) {
      if (await suiteRoutes.handle(req, res)) return;
    }

    if (req.method === 'OPTIONS') {
      res.writeHead(204, CORS_HEADERS);
      res.end();
      return;
    }

    // Calendar Tasks G2 (`/cal/*`) — handles its own paths, returns false otherwise.
    if (await calRoutes.handle(req, res)) return;

    // G2 Control (`/g2-control/*`) — handles its own paths, returns false otherwise.
    if (await g2ControlRoutes.handle(req, res)) return;

    // D-Cast G2 (`/dcast/*`) — handles its own paths, returns false otherwise.
    if (await dcastRoutes.handle(req, res)) return;

    // Pickle G2 standalone (`/pickle/*`) — handles its own paths, returns false otherwise.
    if (await pickleRoutes.handle(req, res)) return;

    if (path === '/health') {
      if (req.method !== 'GET') {
        sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
        return;
      }
      sendJson(res, 200, {
        ok: true,
        callsCount: store.count(),
        updatedAt: store.updatedAt,
      });
      return;
    }

    // Public market data for the G2 NH 주식 glasses app — no access key.
    if (path === '/nh/quotes') {
      if (req.method !== 'GET') {
        sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
        return;
      }
      const rawSymbols = url.searchParams.get('symbols');
      const { symbols, invalid } = parseSymbolList(rawSymbols ?? '');
      if (invalid.length > 0) {
        sendJson(res, 400, { ok: false, error: 'invalid_symbol', invalid });
        return;
      }
      if (symbols.length === 0) {
        sendJson(res, 400, { ok: false, error: 'symbols_required' });
        return;
      }
      try {
        const result = await quoteService.getQuotes(symbols);
        sendJson(res, 200, {
          ok: true,
          service: QUOTES_SERVICE_NAME,
          version: QUOTES_SERVICE_VERSION,
          asOf: now(),
          quotes: result.quotes,
          missing: result.missing,
          stale: result.stale,
          fx: fxFromQuote(result.quotes[FX_SYMBOL]),
        });
      } catch (err) {
        sendJson(res, 500, { ok: false, error: 'internal_error' });
      }
      return;
    }

    // NH Stock G2 portfolio — GET is public (same as /nh/quotes), writes need
    // the server access key.
    if (path === '/nh/portfolio') {
      if (req.method === 'GET') {
        const snapshot = portfolioStore.snapshot();
        sendJson(res, 200, { ok: true, updatedAt: snapshot.updatedAt, portfolio: snapshot.portfolio });
        return;
      }
      if (req.method === 'POST' || req.method === 'PUT') {
        if (!authenticate(req)) {
          sendJson(res, 401, { ok: false, error: 'unauthorized' });
          return;
        }
        try {
          const body = parseJsonBuffer(await readBody(req, MAX_JSON_BYTES));
          if (!body || typeof body !== 'object' || Array.isArray(body)) {
            sendJson(res, 400, { ok: false, error: 'invalid_body' });
            return;
          }
          if (body.portfolio === undefined || body.portfolio === null) {
            sendJson(res, 400, { ok: false, error: 'portfolio_required' });
            return;
          }
          const saved = portfolioStore.save(body.portfolio);
          if (!saved.ok) {
            sendJson(res, 400, { ok: false, error: 'invalid_portfolio', errors: saved.errors });
            return;
          }
          sendJson(res, 200, { ok: true, updatedAt: saved.updatedAt, portfolio: saved.portfolio });
        } catch (err) {
          sendRequestError(res, err);
        }
        return;
      }
      sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
      return;
    }

    const protectedPaths = ['/calls', '/calls/sync', '/ask', '/ask-audio'];
    if (!protectedPaths.includes(path)) {
      sendJson(res, 404, { ok: false, error: 'not_found' });
      return;
    }

    if (!authenticate(req)) {
      sendJson(res, 401, { ok: false, error: 'unauthorized' });
      return;
    }

    try {
      if (path === '/calls') {
        if (req.method !== 'GET') {
          sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
          return;
        }
        const all = store.list();
        const total = all.length;
        const limitRaw = url.searchParams.get('limit');
        const offsetRaw = url.searchParams.get('offset');
        if (limitRaw === null && offsetRaw === null) {
          sendJson(res, 200, {
            ok: true,
            callsCount: store.count(),
            updatedAt: store.updatedAt,
            calls: all,
          });
          return;
        }
        // Optional newest-first pagination: /calls?offset=0&limit=200
        let offset = 0;
        let limit = total;
        if (offsetRaw !== null) {
          if (!/^\d+$/.test(offsetRaw.trim())) {
            sendJson(res, 400, { ok: false, error: 'invalid_offset' });
            return;
          }
          offset = Number.parseInt(offsetRaw, 10);
        }
        if (limitRaw !== null) {
          if (!/^\d+$/.test(limitRaw.trim())) {
            sendJson(res, 400, { ok: false, error: 'invalid_limit' });
            return;
          }
          limit = Math.min(Number.parseInt(limitRaw, 10), MAX_CALLS);
        }
        const page = all.slice(offset, offset + limit);
        sendJson(res, 200, {
          ok: true,
          callsCount: store.count(),
          total,
          offset,
          limit,
          hasMore: offset + page.length < total,
          updatedAt: store.updatedAt,
          calls: page,
        });
        return;
      }

      if (path === '/calls/sync') {
        if (req.method !== 'POST') {
          sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
          return;
        }
        const parsed = parseJsonBuffer(await readBody(req, MAX_SYNC_BYTES));
        const isReplace =
          parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.replace === true && Array.isArray(parsed.calls);
        const result = isReplace ? store.replaceMany(parsed.calls) : store.upsertMany(parsed);
        if (result.upserted === 0 && result.rejected > 0) {
          sendJson(res, 400, { ok: false, error: 'invalid_calls' });
          return;
        }
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      if (path === '/ask') {
        if (req.method !== 'POST') {
          sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
          return;
        }
        await handleAsk(req, res);
        return;
      }

      if (path === '/ask-audio') {
        if (req.method !== 'POST') {
          sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
          return;
        }
        await handleAskAudio(req, res);
        return;
      }

      sendJson(res, 404, { ok: false, error: 'not_found' });
    } catch (err) {
      sendRequestError(res, err);
    }
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch(() => {
      if (!res.writableEnded) sendJson(res, 500, { ok: false, error: 'internal_error' });
    });
  });

  return { server, store, portfolioStore, calRoutes, g2ControlRoutes, dcastRoutes, pickleRoutes, suiteRoutes };
}

module.exports = {
  createApp,
  CORS_HEADERS,
  SERVICE_NAME,
  SERVICE_VERSION,
  MAX_JSON_BYTES,
  MAX_SYNC_BYTES,
  MAX_AUDIO_BYTES,
};
