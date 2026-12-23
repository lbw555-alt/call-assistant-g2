'use strict';

/**
 * Calendar Tasks G2 — pure-JS router module.
 *
 * Mounts under /cal/* on any Node http server (standalone `app.js` now, the
 * existing `call-assistant-g2-relay` Render service later):
 *
 *   const { createCalRoutes } = require('./cal-routes');
 *   const calRoutes = createCalRoutes({ accessKey, dbPath: process.env.CAL_DB_PATH || '/tmp/cal-db.json' });
 *   // inside the host request handler, before its own 404:
 *   if (await calRoutes.handle(req, res)) return;
 *
 * Routes (all require `x-access-key: <ACCESS_KEY>` when an access key is set;
 * the host may pass its own `authenticate(req)` instead):
 *
 *   GET  /cal/state                events + active tasks (with quadrant) + counts
 *   POST /cal/state/sync           { replace: true, events, tasks, syncedAt? } mirror sync
 *                                  (without replace: upsert by id)
 *   POST /cal/tasks/action         { id, action: complete|move|delete, quadrant? }
 *   GET  /cal/actions?status=…     pending (default) | applied | failed | all
 *   POST /cal/actions/ack          { ids: [...], status: applied|failed, error? }
 */

const crypto = require('node:crypto');
const { URL } = require('node:url');
const { CalStore, QUADRANTS, classifyQuadrant, taskWithQuadrant } = require('./cal-store');

const MAX_JSON_BYTES = 2 * 1024 * 1024;
const MAX_SYNC_BYTES = 8 * 1024 * 1024;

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

const QUADRANT_INDEX = new Map(QUADRANTS.map((q, i) => [q, i]));

function compareTasks(a, b) {
  const qa = QUADRANT_INDEX.has(a.quadrant) ? QUADRANT_INDEX.get(a.quadrant) : 9;
  const qb = QUADRANT_INDEX.has(b.quadrant) ? QUADRANT_INDEX.get(b.quadrant) : 9;
  if (qa !== qb) return qa - qb;
  const da = a.due || '9999-99-99';
  const db = b.due || '9999-99-99';
  if (da !== db) return da < db ? -1 : 1;
  return a.title.localeCompare(b.title, 'ko') || a.id.localeCompare(b.id);
}

function compareEvents(a, b) {
  if (a.start !== b.start) return a.start < b.start ? -1 : 1;
  return a.id.localeCompare(b.id);
}

/** Build the GET /cal/state response body from the store. */
function buildStateResponse(store) {
  const snap = store.snapshot();
  const active = snap.tasks.filter((t) => t.status !== 'completed').map(taskWithQuadrant);
  const quadrants = { execute: 0, plan: 0, delegate: 0, eliminate: 0 };
  for (const t of active) quadrants[classifyQuadrant(t.notes)] += 1;
  active.sort(compareTasks);
  const events = snap.events.slice().sort(compareEvents);
  return {
    ok: true,
    updatedAt: snap.updatedAt,
    syncedAt: snap.syncedAt,
    eventsCount: events.length,
    tasksCount: active.length,
    quadrants,
    events,
    tasks: active,
  };
}

function createCalRoutes(options = {}) {
  const accessKey = typeof options.accessKey === 'string' ? options.accessKey : '';
  const now = options.now || Date.now;
  const store = options.store || new CalStore({ dbPath: options.dbPath, now });
  const authenticate =
    typeof options.authenticate === 'function' ? options.authenticate : (req) => defaultAuthenticate(req, accessKey);

  function methodNotAllowed(res) {
    sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
  }

  /**
   * Handle a request when it targets /cal or /cal/*. Returns true when the
   * request was handled here and false when the host should continue routing.
   */
  async function handle(req, res) {
    let url;
    try {
      url = new URL(req.url || '/', 'http://localhost');
    } catch {
      return false;
    }
    const pathname = url.pathname;
    if (pathname !== '/cal' && !pathname.startsWith('/cal/')) return false;

    if (req.method === 'OPTIONS') {
      res.writeHead(204, CORS_HEADERS);
      res.end();
      return true;
    }

    try {
      if (!authenticate(req)) {
        sendJson(res, 401, { ok: false, error: 'unauthorized' });
        return true;
      }

      if (pathname === '/cal/state') {
        if (req.method !== 'GET') {
          methodNotAllowed(res);
          return true;
        }
        sendJson(res, 200, buildStateResponse(store));
        return true;
      }

      if (pathname === '/cal/state/sync') {
        if (req.method !== 'POST') {
          methodNotAllowed(res);
          return true;
        }
        const body = parseJsonBuffer(await readBody(req, MAX_SYNC_BYTES));
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          sendJson(res, 400, { ok: false, error: 'invalid_body' });
          return true;
        }
        const result = body.replace === true ? store.replaceState(body) : store.upsertState(body);
        sendJson(res, 200, { ok: true, ...result });
        return true;
      }

      if (pathname === '/cal/tasks/action') {
        if (req.method !== 'POST') {
          methodNotAllowed(res);
          return true;
        }
        const body = parseJsonBuffer(await readBody(req, MAX_JSON_BYTES));
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          sendJson(res, 400, { ok: false, error: 'invalid_body' });
          return true;
        }
        const result = store.applyTaskAction(body);
        sendJson(res, 200, { ok: true, action: result.action, task: result.task, ...store.counts() });
        return true;
      }

      if (pathname === '/cal/actions') {
        if (req.method !== 'GET') {
          methodNotAllowed(res);
          return true;
        }
        const status = (url.searchParams.get('status') || 'pending').toLowerCase();
        if (!['pending', 'applied', 'failed', 'all'].includes(status)) {
          sendJson(res, 400, { ok: false, error: 'invalid_status' });
          return true;
        }
        sendJson(res, 200, { ok: true, actions: store.getActions(status) });
        return true;
      }

      if (pathname === '/cal/actions/ack') {
        if (req.method !== 'POST') {
          methodNotAllowed(res);
          return true;
        }
        const body = parseJsonBuffer(await readBody(req, MAX_JSON_BYTES));
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          sendJson(res, 400, { ok: false, error: 'invalid_body' });
          return true;
        }
        const result = store.ackActions(body);
        sendJson(res, 200, { ok: true, ...result });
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
      if (status === 400 || status === 404) {
        sendJson(res, status, { ok: false, error: (err && err.code) || 'invalid_body' });
        return true;
      }
      sendJson(res, 500, { ok: false, error: 'internal_error' });
      return true;
    }
  }

  return { handle, store, buildStateResponse };
}

module.exports = {
  createCalRoutes,
  buildStateResponse,
  CORS_HEADERS,
  MAX_JSON_BYTES,
  MAX_SYNC_BYTES,
  parseJsonBuffer,
  readBody,
  sendJson,
};
