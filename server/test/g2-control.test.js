'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../src/app');

const ACCESS_KEY = 'call-assistant-test-key-1234';
const HOOK = 'https://trigger.macrodroid.com/abcdef12/g2';

function tmpPath(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'call-assistant-g2control-'));
  return path.join(dir, name);
}

function makeFakeWebhook(options = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init });
    if (options.fail) throw new Error('connect ECONNREFUSED');
    if (options.status && options.status >= 400) return { ok: false, status: options.status };
    return { ok: true, status: 200 };
  };
  fetchImpl.calls = calls;
  return fetchImpl;
}

function startApp(options = {}) {
  const g2ControlFetchImpl = options.g2ControlFetchImpl || makeFakeWebhook();
  const app = createApp({
    accessKey: ACCESS_KEY,
    dbPath: tmpPath('calls-db.json'),
    portfolioDbPath: tmpPath('portfolio-db.json'),
    calDbPath: tmpPath('cal-db.json'),
    g2ControlDbPath: tmpPath('g2-control.json'),
    ...options,
    g2ControlFetchImpl,
  });
  return new Promise((resolve) => {
    app.server.listen(0, '127.0.0.1', () => {
      const { port } = app.server.address();
      resolve({
        base: `http://127.0.0.1:${port}`,
        app,
        fetchImpl: g2ControlFetchImpl,
        close: () => new Promise((r) => app.server.close(() => r())),
      });
    });
  });
}

async function api(base, method, p, { body, headers } = {}) {
  const init = { method, headers: { ...(headers || {}) } };
  if (body !== undefined) {
    init.headers['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const res = await fetch(base + p, init);
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, json };
}

const AUTH = { 'x-access-key': ACCESS_KEY };

function queryOf(url) {
  const q = new URL(url).searchParams;
  return Object.fromEntries(q.entries());
}

test('g2-control routes require the relay access key', async () => {
  const { base, close } = await startApp();
  try {
    assert.equal((await api(base, 'GET', '/g2-control/config')).status, 401);
    assert.equal((await api(base, 'POST', '/g2-control/config', { body: { webhookUrl: HOOK } })).status, 401);
    assert.equal((await api(base, 'POST', '/g2-control/trigger', { body: { cmd: 'show_notif' } })).status, 401);
    // Bearer token is accepted too.
    const bearer = await api(base, 'GET', '/g2-control/config', { headers: { authorization: `Bearer ${ACCESS_KEY}` } });
    assert.equal(bearer.status, 200);
  } finally {
    await close();
  }
});

test('GET /g2-control/config returns defaults; POST saves webhook URL + display settings + memo', async () => {
  const { base, close } = await startApp();
  try {
    const initial = await api(base, 'GET', '/g2-control/config', { headers: AUTH });
    assert.equal(initial.status, 200);
    assert.equal(initial.json.ok, true);
    assert.equal(initial.json.webhookConfigured, false);
    assert.deepEqual(
      {
        webhookUrl: initial.json.config.webhookUrl,
        bright: initial.json.config.bright,
        auto: initial.json.config.auto,
        height: initial.json.config.height,
        dist: initial.json.config.dist,
        memo: initial.json.config.memo,
      },
      { webhookUrl: '', bright: 50, auto: false, height: 6, dist: 'mid', memo: '' },
    );

    const saved = await api(base, 'POST', '/g2-control/config', {
      headers: AUTH,
      body: { webhookUrl: HOOK, bright: 70, auto: true, height: 9, dist: 'far', memo: '회의 3시 · 견적서 보내기' },
    });
    assert.equal(saved.status, 200);
    assert.equal(saved.json.config.webhookUrl, HOOK);
    assert.equal(saved.json.config.bright, 70);
    assert.equal(saved.json.config.auto, true);
    assert.equal(saved.json.config.height, 9);
    assert.equal(saved.json.config.dist, 'far');
    assert.equal(saved.json.config.memo, '회의 3시 · 견적서 보내기');
    assert.equal(typeof saved.json.config.updatedAt, 'string');

    // Partial update keeps the other fields.
    const partial = await api(base, 'POST', '/g2-control/config', { headers: AUTH, body: { memo: '오후 2시 통화' } });
    assert.equal(partial.status, 200);
    assert.equal(partial.json.config.memo, '오후 2시 통화');
    assert.equal(partial.json.config.bright, 70);
    assert.equal(partial.json.config.height, 9);
    assert.equal(partial.json.config.dist, 'far');
    assert.equal(partial.json.config.auto, true);
    assert.equal(partial.json.config.webhookUrl, HOOK);

    const again = await api(base, 'GET', '/g2-control/config', { headers: AUTH });
    assert.equal(again.json.webhookConfigured, true);
    assert.equal(again.json.config.memo, '오후 2시 통화');
  } finally {
    await close();
  }
});

test('POST /g2-control/config rejects a non-MacroDroid webhook URL and out-of-range values', async () => {
  const { base, close } = await startApp();
  try {
    const badHook = await api(base, 'POST', '/g2-control/config', {
      headers: AUTH,
      body: { webhookUrl: 'https://example.com/hook' },
    });
    assert.equal(badHook.status, 400);
    assert.equal(badHook.json.error, 'invalid_webhook_url');
    assert.match(badHook.json.message, /trigger\.macrodroid\.com/);

    for (const body of [{ bright: 130 }, { height: 13 }, { dist: 'back' }, { auto: 'yes' }, { memo: 42 }]) {
      const res = await api(base, 'POST', '/g2-control/config', { headers: AUTH, body });
      assert.equal(res.status, 400, JSON.stringify(body));
    }

    // An empty webhookUrl clears it.
    await api(base, 'POST', '/g2-control/config', { headers: AUTH, body: { webhookUrl: HOOK } });
    const cleared = await api(base, 'POST', '/g2-control/config', { headers: AUTH, body: { webhookUrl: '' } });
    assert.equal(cleared.status, 200);
    assert.equal(cleared.json.config.webhookUrl, '');
  } finally {
    await close();
  }
});

test('POST /g2-control/trigger without a saved webhook URL returns a friendly 400', async () => {
  const { base, close, fetchImpl } = await startApp();
  try {
    const res = await api(base, 'POST', '/g2-control/trigger', { headers: AUTH, body: { cmd: 'show_notif' } });
    assert.equal(res.status, 400);
    assert.equal(res.json.ok, false);
    assert.equal(res.json.error, 'webhook_not_configured');
    assert.match(res.json.message, /MacroDroid 웹훅 URL/);
    assert.match(res.json.message, /\/g2-control\/config/);
    assert.equal(fetchImpl.calls.length, 0);
  } finally {
    await close();
  }
});

test('trigger forwards G2-Hub webhook parameters for display commands and updates state', async () => {
  const { base, close, fetchImpl } = await startApp();
  try {
    await api(base, 'POST', '/g2-control/config', { headers: AUTH, body: { webhookUrl: HOOK, bright: 50, height: 6, dist: 'mid', auto: false } });

    // bright 60 → action=display&brightness=60&height=6&distance=mid&auto=0
    const bright = await api(base, 'POST', '/g2-control/trigger', { headers: AUTH, body: { cmd: 'bright', value: 60 } });
    assert.equal(bright.status, 200);
    assert.equal(bright.json.ok, true);
    assert.equal(bright.json.forwarded, true);
    assert.equal(bright.json.cmd, 'bright');
    assert.equal(fetchImpl.calls.length, 1);
    assert.ok(fetchImpl.calls[0].url.startsWith(HOOK));
    assert.deepEqual(queryOf(fetchImpl.calls[0].url), {
      action: 'display',
      brightness: '60',
      height: '6',
      distance: 'mid',
      auto: '0',
    });
    assert.equal(bright.json.config.bright, 60);
    assert.equal(bright.json.config.auto, false);
    assert.equal(bright.json.config.lastTrigger.cmd, 'bright');
    assert.equal(bright.json.config.lastTrigger.ok, true);

    // auto true → auto=1, brightness kept
    const autoOn = await api(base, 'POST', '/g2-control/trigger', { headers: AUTH, body: { cmd: 'auto', value: true } });
    assert.equal(autoOn.status, 200);
    assert.deepEqual(queryOf(fetchImpl.calls[1].url), {
      action: 'display',
      brightness: '60',
      height: '6',
      distance: 'mid',
      auto: '1',
    });
    assert.equal(autoOn.json.config.auto, true);

    // Choosing a brightness preset turns auto off again.
    const manual = await api(base, 'POST', '/g2-control/trigger', { headers: AUTH, body: { cmd: 'bright', value: 30 } });
    assert.equal(manual.status, 200);
    assert.equal(queryOf(fetchImpl.calls[2].url).auto, '0');
    assert.equal(queryOf(fetchImpl.calls[2].url).brightness, '30');

    // height 12
    const height = await api(base, 'POST', '/g2-control/trigger', { headers: AUTH, body: { cmd: 'height', value: 12 } });
    assert.equal(height.status, 200);
    assert.equal(queryOf(fetchImpl.calls[3].url).height, '12');
    assert.equal(height.json.config.height, 12);

    // dist far
    const dist = await api(base, 'POST', '/g2-control/trigger', { headers: AUTH, body: { cmd: 'dist', value: 'far' } });
    assert.equal(dist.status, 200);
    assert.equal(queryOf(fetchImpl.calls[4].url).distance, 'far');
    assert.equal(dist.json.config.dist, 'far');

    // Stored state is reflected in the next trigger.
    const display = await api(base, 'POST', '/g2-control/trigger', { headers: AUTH, body: { cmd: 'display' } });
    assert.equal(display.status, 200);
    assert.deepEqual(queryOf(fetchImpl.calls[5].url), {
      action: 'display',
      brightness: '30',
      height: '12',
      distance: 'far',
      auto: '0',
    });
  } finally {
    await close();
  }
});

test('trigger forwards show_notif, clear_glass and memo commands', async () => {
  const { base, close, fetchImpl } = await startApp();
  try {
    await api(base, 'POST', '/g2-control/config', { headers: AUTH, body: { webhookUrl: `${HOOK}?src=glasses` } });

    const show = await api(base, 'POST', '/g2-control/trigger', { headers: AUTH, body: { cmd: 'show_notif' } });
    assert.equal(show.status, 200);
    const showQuery = queryOf(fetchImpl.calls[0].url);
    assert.equal(showQuery.action, 'show_notifications');
    assert.equal(showQuery.src, 'glasses'); // existing query kept

    const clear = await api(base, 'POST', '/g2-control/trigger', { headers: AUTH, body: { cmd: 'clear_glass' } });
    assert.equal(clear.status, 200);
    assert.equal(queryOf(fetchImpl.calls[1].url).action, 'clear_notifications');

    const memo = await api(base, 'POST', '/g2-control/trigger', { headers: AUTH, body: { cmd: 'memo', value: '장보기 · 은행' } });
    assert.equal(memo.status, 200);
    const memoQuery = queryOf(fetchImpl.calls[2].url);
    assert.equal(memoQuery.action, 'memo');
    assert.equal(memoQuery.memo, '장보기 · 은행');
    assert.equal(memo.json.config.memo, '장보기 · 은행');

    // memo without value uses the stored memo.
    await api(base, 'POST', '/g2-control/trigger', { headers: AUTH, body: { cmd: 'memo' } });
    assert.equal(queryOf(fetchImpl.calls[3].url).memo, '장보기 · 은행');

    // empty memo → 400
    await api(base, 'POST', '/g2-control/config', { headers: AUTH, body: { memo: '' } });
    const empty = await api(base, 'POST', '/g2-control/trigger', { headers: AUTH, body: { cmd: 'memo' } });
    assert.equal(empty.status, 400);
    assert.equal(empty.json.error, 'memo_required');

    const bad = await api(base, 'POST', '/g2-control/trigger', { headers: AUTH, body: { cmd: 'explode' } });
    assert.equal(bad.status, 400);
    assert.equal(bad.json.error, 'invalid_cmd');
  } finally {
    await close();
  }
});

test('webhook failure returns 502 and does not change display settings', async () => {
  const failing = makeFakeWebhook({ fail: true });
  const { base, close } = await startApp({ g2ControlFetchImpl: failing });
  try {
    await api(base, 'POST', '/g2-control/config', { headers: AUTH, body: { webhookUrl: HOOK, bright: 50 } });
    const res = await api(base, 'POST', '/g2-control/trigger', { headers: AUTH, body: { cmd: 'bright', value: 90 } });
    assert.equal(res.status, 502);
    assert.equal(res.json.error, 'webhook_failed');
    assert.match(res.json.message, /MacroDroid 웹훅에 전달하지 못했습니다/);

    const cfg = await api(base, 'GET', '/g2-control/config', { headers: AUTH });
    assert.equal(cfg.json.config.bright, 50);
    assert.equal(cfg.json.config.lastTrigger.ok, false);
    assert.equal(cfg.json.config.lastTrigger.cmd, 'bright');
  } finally {
    await close();
  }
});

test('config persists to disk across app instances (dbPath)', async () => {
  const dbPath = tmpPath('shared-g2-control.json');
  const first = await startApp({ g2ControlDbPath: dbPath });
  try {
    await api(first.base, 'POST', '/g2-control/config', {
      headers: AUTH,
      body: { webhookUrl: HOOK, bright: 80, dist: 'near', memo: '저장 확인' },
    });
  } finally {
    await first.close();
  }
  assert.ok(fs.existsSync(dbPath));
  const second = await startApp({ g2ControlDbPath: dbPath });
  try {
    const res = await api(second.base, 'GET', '/g2-control/config', { headers: AUTH });
    assert.equal(res.json.config.webhookUrl, HOOK);
    assert.equal(res.json.config.bright, 80);
    assert.equal(res.json.config.dist, 'near');
    assert.equal(res.json.config.memo, '저장 확인');
  } finally {
    await second.close();
  }
});

test('existing relay routes still work after mounting /g2-control', async () => {
  const { base, close } = await startApp();
  try {
    const health = await api(base, 'GET', '/health');
    assert.equal(health.status, 200);
    assert.equal(health.json.ok, true);

    const portfolio = await api(base, 'GET', '/nh/portfolio');
    assert.equal(portfolio.status, 200);

    const cal = await api(base, 'GET', '/cal/state', { headers: AUTH });
    assert.equal(cal.status, 200);
    assert.equal(cal.json.ok, true);

    assert.equal((await api(base, 'GET', '/g2-control/unknown', { headers: AUTH })).status, 404);
    assert.equal((await api(base, 'GET', '/not-a-route')).status, 404);
  } finally {
    await close();
  }
});
