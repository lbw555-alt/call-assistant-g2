'use strict';

/**
 * G2 Control — MacroDroid webhook relay routes (`/g2-control/*`).
 *
 * The G2 Control glasses app (and 백곰 through the server) changes the Even G2
 * display settings by calling the same MacroDroid webhook the G2-Hub web app
 * uses. Parameter names follow lbw555-alt/G2-Hub docs/index.html exactly:
 *
 *   action=display&brightness=<0-100>&height=<0-12>&distance=<near|mid|far>&auto=<0|1>
 *   action=show_notifications
 *   action=clear_notifications
 *   action=memo&memo=<text>            (dashboard memo — optional macro branch)
 *
 * Routes (require `x-access-key: <ACCESS_KEY>` when an access key is set):
 *
 *   GET  /g2-control/config     { ok, config: { webhookUrl, bright, auto, height, dist, memo, updatedAt, lastTrigger } }
 *   POST /g2-control/config     partial { webhookUrl?, bright?, auto?, height?, dist?, memo? } -> saved config
 *   POST /g2-control/trigger    { cmd, value?, ... } -> forwards to the saved MacroDroid webhook
 *                               cmd: display | bright | auto | height | dist | show_notif | clear_glass | memo
 *
 * State persists to /tmp/g2-control.json (free Render wipes /tmp on restart;
 * the phone app re-pushes its locally saved webhook URL on next sync).
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { URL } = require('node:url');

const MAX_JSON_BYTES = 64 * 1024;
const WEBHOOK_TIMEOUT_MS = 8000;
const MEMO_MAX_CHARS = 500;

const DIST_VALUES = ['near', 'mid', 'far'];
const DIST_LABELS = { near: '가깝게', mid: '보통', far: '멀리' };

const DEFAULT_CONFIG = {
  webhookUrl: '',
  bright: 50,
  auto: false,
  height: 6,
  dist: 'mid',
  memo: '',
};

const WEBHOOK_URL_RE = /^https:\/\/trigger\.macrodroid\.com\/\S+$/i;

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

function baseConfig() {
  return { ...DEFAULT_CONFIG, updatedAt: null, lastTrigger: null };
}

function sanitizeLastTrigger(raw) {
  if (!raw || typeof raw !== 'object') return null;
  return {
    cmd: typeof raw.cmd === 'string' ? raw.cmd : '',
    summary: typeof raw.summary === 'string' ? raw.summary : '',
    ok: raw.ok !== false,
    at: typeof raw.at === 'string' ? raw.at : null,
  };
}

function sanitizeConfig(raw) {
  const base = baseConfig();
  if (!raw || typeof raw !== 'object') return base;
  const webhookUrl = typeof raw.webhookUrl === 'string' && WEBHOOK_URL_RE.test(raw.webhookUrl.trim()) ? raw.webhookUrl.trim() : '';
  const bright = Number.isFinite(Number(raw.bright)) ? Math.min(100, Math.max(0, Math.round(Number(raw.bright)))) : base.bright;
  const height = Number.isFinite(Number(raw.height)) ? Math.min(12, Math.max(0, Math.round(Number(raw.height)))) : base.height;
  return {
    webhookUrl,
    bright,
    auto: raw.auto === true,
    height,
    dist: DIST_VALUES.includes(raw.dist) ? raw.dist : base.dist,
    memo: typeof raw.memo === 'string' ? raw.memo.slice(0, MEMO_MAX_CHARS) : '',
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : null,
    lastTrigger: sanitizeLastTrigger(raw.lastTrigger),
  };
}

class G2ControlStore {
  constructor(options = {}) {
    this.dbPath = options.dbPath || '/tmp/g2-control.json';
    this.now = options.now || Date.now;
    this.state = baseConfig();
    this.load();
  }

  load() {
    try {
      if (!this.dbPath) return;
      const raw = fs.readFileSync(this.dbPath, 'utf8');
      this.state = sanitizeConfig(JSON.parse(raw));
    } catch {
      this.state = baseConfig();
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
      /* persistence is best-effort; memory still holds the state */
    }
  }

  snapshot() {
    return {
      ...this.state,
      lastTrigger: this.state.lastTrigger ? { ...this.state.lastTrigger } : null,
    };
  }

  /** Validate + merge a partial config patch; returns { ok, config } or { ok:false, error, message }. */
  applyPatch(patch) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      return { ok: false, error: 'invalid_body', message: '설정은 JSON 객체로 보내야 합니다.' };
    }
    const next = { ...this.state };
    if (patch.webhookUrl !== undefined) {
      if (typeof patch.webhookUrl !== 'string') {
        return { ok: false, error: 'invalid_webhook_url', message: '웹훅 URL은 문자열이어야 합니다.' };
      }
      const url = patch.webhookUrl.trim();
      if (url && !WEBHOOK_URL_RE.test(url)) {
        return {
          ok: false,
          error: 'invalid_webhook_url',
          message: 'MacroDroid 웹훅 URL은 https://trigger.macrodroid.com/ 로 시작해야 합니다.',
        };
      }
      if (url.length > 1000) {
        return { ok: false, error: 'invalid_webhook_url', message: '웹훅 URL이 너무 깁니다.' };
      }
      next.webhookUrl = url;
    }
    if (patch.bright !== undefined) {
      const n = Number(patch.bright);
      if (typeof patch.bright === 'boolean' || patch.bright === null || !Number.isFinite(n) || n < 0 || n > 100) {
        return { ok: false, error: 'invalid_bright', message: '밝기는 0~100 사이 숫자여야 합니다.' };
      }
      next.bright = Math.round(n);
    }
    if (patch.auto !== undefined) {
      if (typeof patch.auto !== 'boolean') {
        return { ok: false, error: 'invalid_auto', message: 'auto는 true 또는 false여야 합니다.' };
      }
      next.auto = patch.auto;
    }
    if (patch.height !== undefined) {
      const n = Number(patch.height);
      if (typeof patch.height === 'boolean' || patch.height === null || !Number.isInteger(n) || n < 0 || n > 12) {
        return { ok: false, error: 'invalid_height', message: '표시 높이는 0~12 사이 정수여야 합니다.' };
      }
      next.height = n;
    }
    if (patch.dist !== undefined) {
      if (!DIST_VALUES.includes(patch.dist)) {
        return { ok: false, error: 'invalid_dist', message: 'dist는 near, mid, far 중 하나여야 합니다.' };
      }
      next.dist = patch.dist;
    }
    if (patch.memo !== undefined) {
      if (typeof patch.memo !== 'string') {
        return { ok: false, error: 'invalid_memo', message: '메모는 문자열이어야 합니다.' };
      }
      next.memo = patch.memo.trim().slice(0, MEMO_MAX_CHARS);
    }
    next.updatedAt = new Date(this.now()).toISOString();
    this.state = next;
    this.persist();
    return { ok: true, config: this.snapshot() };
  }

  recordTrigger(trigger) {
    this.state = {
      ...this.state,
      lastTrigger: { ...trigger },
    };
    this.persist();
  }
}

/** Parse a 0–100 brightness value from a trigger body. */
function parseBright(value) {
  const n = Number(value);
  if (typeof value === 'boolean' || value === null || value === '' || !Number.isFinite(n) || n < 0 || n > 100) return null;
  return Math.round(n);
}

function parseHeight(value) {
  const n = Number(value);
  if (typeof value === 'boolean' || value === null || value === '' || !Number.isInteger(n) || n < 0 || n > 12) return null;
  return n;
}

function displayParams(cfg) {
  return [
    ['action', 'display'],
    ['brightness', String(cfg.bright)],
    ['height', String(cfg.height)],
    ['distance', cfg.dist],
    ['auto', cfg.auto ? '1' : '0'],
  ];
}

function displaySummary(cfg) {
  return `밝기 ${cfg.auto ? '자동' : cfg.bright}, 높이 ${cfg.height}, 거리 ${DIST_LABELS[cfg.dist] || cfg.dist}`;
}

/**
 * Turn a trigger request into { params, patch, summary }.
 * `params` are the MacroDroid webhook query parameters, `patch` the state
 * fields to save after the webhook call succeeds.
 */
function buildCommand(state, body) {
  const cmd = typeof body.cmd === 'string' ? body.cmd.trim().toLowerCase() : '';
  const merged = { bright: state.bright, auto: state.auto, height: state.height, dist: state.dist };

  if (cmd === 'display') {
    if (body.bright !== undefined || body.brightness !== undefined) {
      const raw = body.bright !== undefined ? body.bright : body.brightness;
      const bright = parseBright(raw);
      if (bright === null) return { ok: false, error: 'invalid_bright', message: '밝기는 0~100 사이 숫자여야 합니다.' };
      merged.bright = bright;
    }
    if (body.auto !== undefined) {
      if (typeof body.auto !== 'boolean') return { ok: false, error: 'invalid_auto', message: 'auto는 true 또는 false여야 합니다.' };
      merged.auto = body.auto;
    }
    if (body.height !== undefined) {
      const height = parseHeight(body.height);
      if (height === null) return { ok: false, error: 'invalid_height', message: '표시 높이는 0~12 사이 정수여야 합니다.' };
      merged.height = height;
    }
    if (body.dist !== undefined || body.distance !== undefined) {
      const dist = body.dist !== undefined ? body.dist : body.distance;
      if (!DIST_VALUES.includes(dist)) return { ok: false, error: 'invalid_dist', message: 'dist는 near, mid, far 중 하나여야 합니다.' };
      merged.dist = dist;
    }
    return { ok: true, cmd, params: displayParams(merged), patch: merged, summary: displaySummary(merged) };
  }

  if (cmd === 'bright' || cmd === 'brightness') {
    const bright = parseBright(body.value);
    if (bright === null) return { ok: false, error: 'invalid_bright', message: '밝기는 0~100 사이 숫자여야 합니다.' };
    merged.bright = bright;
    merged.auto = false; // choosing a manual brightness turns auto brightness off, like G2-Hub
    return { ok: true, cmd: 'bright', params: displayParams(merged), patch: merged, summary: displaySummary(merged) };
  }

  if (cmd === 'auto') {
    if (typeof body.value !== 'boolean') return { ok: false, error: 'invalid_auto', message: 'value는 true 또는 false여야 합니다.' };
    merged.auto = body.value;
    return { ok: true, cmd: 'auto', params: displayParams(merged), patch: merged, summary: displaySummary(merged) };
  }

  if (cmd === 'height') {
    const height = parseHeight(body.value);
    if (height === null) return { ok: false, error: 'invalid_height', message: '표시 높이는 0~12 사이 정수여야 합니다.' };
    merged.height = height;
    return { ok: true, cmd: 'height', params: displayParams(merged), patch: merged, summary: displaySummary(merged) };
  }

  if (cmd === 'dist' || cmd === 'distance') {
    if (!DIST_VALUES.includes(body.value)) return { ok: false, error: 'invalid_dist', message: 'value는 near, mid, far 중 하나여야 합니다.' };
    merged.dist = body.value;
    return { ok: true, cmd: 'dist', params: displayParams(merged), patch: merged, summary: displaySummary(merged) };
  }

  if (cmd === 'show_notif' || cmd === 'show_notifications') {
    return { ok: true, cmd: 'show_notif', params: [['action', 'show_notifications']], patch: {}, summary: '안경 알림 보기' };
  }

  if (cmd === 'clear_glass' || cmd === 'clear_notifications') {
    return { ok: true, cmd: 'clear_glass', params: [['action', 'clear_notifications']], patch: {}, summary: '안경 알림 지우기' };
  }

  if (cmd === 'memo') {
    const raw = typeof body.value === 'string' ? body.value : typeof body.memo === 'string' ? body.memo : state.memo;
    const memo = String(raw).trim().slice(0, MEMO_MAX_CHARS);
    if (!memo) return { ok: false, error: 'memo_required', message: '보낼 메모가 비어 있습니다.' };
    return { ok: true, cmd: 'memo', params: [['action', 'memo'], ['memo', memo]], patch: { memo }, summary: '대시보드 메모 보내기' };
  }

  return {
    ok: false,
    error: 'invalid_cmd',
    message: 'cmd는 display, bright, auto, height, dist, show_notif, clear_glass, memo 중 하나여야 합니다.',
  };
}

function buildWebhookUrl(webhookUrl, params) {
  const url = new URL(webhookUrl);
  for (const [key, value] of params) url.searchParams.set(key, String(value));
  return url.toString();
}

async function forwardWebhook(fetchImpl, url, timeoutMs = WEBHOOK_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, { method: 'GET', signal: controller.signal, redirect: 'follow' });
    if (res && res.ok === false) {
      throw new Error(`HTTP ${res.status}`);
    }
    return { status: res && typeof res.status === 'number' ? res.status : 200 };
  } catch (err) {
    if (err && (err.name === 'AbortError' || /aborted/i.test(String(err.message)))) {
      throw new Error('웹훅 응답 시간 초과');
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function createG2ControlRoutes(options = {}) {
  const accessKey = typeof options.accessKey === 'string' ? options.accessKey : '';
  const now = options.now || Date.now;
  const fetchImpl = options.fetchImpl || fetch;
  const timeoutMs = Number.isFinite(options.webhookTimeoutMs) ? options.webhookTimeoutMs : WEBHOOK_TIMEOUT_MS;
  const authenticate =
    typeof options.authenticate === 'function' ? options.authenticate : (req) => defaultAuthenticate(req, accessKey);
  const store =
    options.store ||
    new G2ControlStore({
      dbPath: options.dbPath === undefined ? process.env.G2_CONTROL_DB_PATH || '/tmp/g2-control.json' : options.dbPath,
      now,
    });

  /** Basic cross-origin preflight (the relay app also answers OPTIONS globally). */
  function handleOptions(res) {
    res.writeHead(204, CORS_HEADERS);
    res.end();
  }

  /**
   * Handle a request when it targets /g2-control or /g2-control/*. Returns true
   * when the request was handled here and false when the host keeps routing.
   */
  async function handle(req, res) {
    let url;
    try {
      url = new URL(req.url || '/', 'http://localhost');
    } catch {
      return false;
    }
    const pathname = url.pathname.replace(/\/+$/, '') || '/';
    if (pathname !== '/g2-control' && !pathname.startsWith('/g2-control/')) return false;

    if (req.method === 'OPTIONS') {
      handleOptions(res);
      return true;
    }

    try {
      if (!authenticate(req)) {
        sendJson(res, 401, { ok: false, error: 'unauthorized', message: '액세스 키가 올바르지 않습니다.' });
        return true;
      }

      if (pathname === '/g2-control/config') {
        if (req.method === 'GET') {
          const config = store.snapshot();
          sendJson(res, 200, { ok: true, webhookConfigured: Boolean(config.webhookUrl), config });
          return true;
        }
        if (req.method === 'POST') {
          const body = parseJsonBuffer(await readBody(req, MAX_JSON_BYTES));
          const result = store.applyPatch(body);
          if (!result.ok) {
            sendJson(res, 400, { ok: false, error: result.error, message: result.message });
            return true;
          }
          sendJson(res, 200, {
            ok: true,
            webhookConfigured: Boolean(result.config.webhookUrl),
            config: result.config,
          });
          return true;
        }
        sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
        return true;
      }

      if (pathname === '/g2-control/trigger') {
        if (req.method !== 'POST') {
          sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
          return true;
        }
        const body = parseJsonBuffer(await readBody(req, MAX_JSON_BYTES));
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          sendJson(res, 400, { ok: false, error: 'invalid_body', message: '명령은 JSON 객체로 보내야 합니다.' });
          return true;
        }
        const state = store.snapshot();
        if (!state.webhookUrl) {
          sendJson(res, 400, {
            ok: false,
            error: 'webhook_not_configured',
            message:
              'MacroDroid 웹훅 URL이 아직 설정되지 않았어요. 폰의 G2 Control 설정 화면에서 웹훅 주소를 입력해 저장하거나, POST /g2-control/config 로 webhookUrl을 먼저 저장해 주세요.',
            webhookUrl: '',
          });
          return true;
        }
        const built = buildCommand(state, body);
        if (!built.ok) {
          sendJson(res, 400, { ok: false, error: built.error, message: built.message });
          return true;
        }

        let webhookUrl;
        try {
          webhookUrl = buildWebhookUrl(state.webhookUrl, built.params);
        } catch (err) {
          sendJson(res, 400, {
            ok: false,
            error: 'invalid_webhook_url',
            message: '저장된 MacroDroid 웹훅 URL을 해석할 수 없습니다. 설정에서 다시 입력해 주세요.',
          });
          return true;
        }

        const at = new Date(now()).toISOString();
        try {
          const forwarded = await forwardWebhook(fetchImpl, webhookUrl, timeoutMs);
          const patchResult = store.applyPatch({ ...built.patch });
          // applyPatch bumps updatedAt; restore the trigger record + timestamp in one state write.
          store.state = {
            ...(patchResult.ok ? patchResult.config : store.state),
            lastTrigger: { cmd: built.cmd, summary: built.summary, ok: true, at },
            updatedAt: at,
          };
          store.persist();
          const config = store.snapshot();
          sendJson(res, 200, {
            ok: true,
            forwarded: true,
            cmd: built.cmd,
            summary: built.summary,
            params: Object.fromEntries(built.params),
            webhookStatus: forwarded.status,
            triggeredAt: at,
            webhookConfigured: true,
            config,
          });
        } catch (err) {
          store.state = {
            ...store.state,
            lastTrigger: { cmd: built.cmd, summary: built.summary, ok: false, at },
          };
          store.persist();
          sendJson(res, 502, {
            ok: false,
            error: 'webhook_failed',
            message: `MacroDroid 웹훅에 전달하지 못했습니다. 웹훅 주소와 인터넷 연결을 확인해 주세요. (${err.message})`,
            config: store.snapshot(),
          });
        }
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
  createG2ControlRoutes,
  G2ControlStore,
  buildCommand,
  buildWebhookUrl,
  displayParams,
  CORS_HEADERS,
  MAX_JSON_BYTES,
  DEFAULT_CONFIG,
};
