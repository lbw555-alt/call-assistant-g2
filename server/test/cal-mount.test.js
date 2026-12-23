'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../src/app');

const ACCESS_KEY = 'call-assistant-test-key-1234';

function tmpPath(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'call-assistant-cal-'));
  return path.join(dir, name);
}

function startApp(options = {}) {
  const app = createApp({
    accessKey: ACCESS_KEY,
    dbPath: tmpPath('calls-db.json'),
    portfolioDbPath: tmpPath('portfolio-db.json'),
    calDbPath: tmpPath('cal-db.json'),
    ...options,
  });
  return new Promise((resolve) => {
    app.server.listen(0, '127.0.0.1', () => {
      const { port } = app.server.address();
      resolve({
        base: `http://127.0.0.1:${port}`,
        app,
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

test('cal routes are mounted beside the relay app and require the relay access key', async () => {
  const { base, close } = await startApp();
  try {
    assert.equal((await api(base, 'GET', '/cal/state')).status, 401);
    const empty = await api(base, 'GET', '/cal/state', { headers: AUTH });
    assert.equal(empty.status, 200);
    assert.equal(empty.json.ok, true);
    assert.equal(empty.json.eventsCount, 0);
    assert.equal(empty.json.tasksCount, 0);
  } finally {
    await close();
  }
});

test('POST /cal/state/sync replaces the mirror and /cal/tasks/action queues an action', async () => {
  const { base, close } = await startApp();
  try {
    const sync = await api(base, 'POST', '/cal/state/sync', {
      headers: AUTH,
      body: {
        replace: true,
        events: [
          { id: 'e1', account: 'lbw555@gmail.com', calendarId: 'primary', title: '팀 회의', start: '2026-12-24T10:00:00+09:00', end: '2026-12-24T11:00:00+09:00' },
        ],
        tasks: [
          { id: 't1', listId: 'L1', account: 'lbw555@gmail.com', listTitle: '할 일', title: '견적서 보내기', notes: '!! 메모', status: 'needsAction' },
        ],
      },
    });
    assert.equal(sync.status, 200);
    assert.equal(sync.json.replaced, true);
    assert.equal(sync.json.eventsCount, 1);
    assert.equal(sync.json.tasksCount, 1);

    const state = await api(base, 'GET', '/cal/state', { headers: AUTH });
    assert.equal(state.status, 200);
    assert.equal(state.json.eventsCount, 1);
    assert.equal(state.json.tasksCount, 1);
    assert.equal(state.json.quadrants.plan, 1);
    assert.equal(state.json.tasks[0].quadrant, 'plan');

    const action = await api(base, 'POST', '/cal/tasks/action', {
      headers: AUTH,
      body: { id: 't1', action: 'move', quadrant: 'execute' },
    });
    assert.equal(action.status, 200);
    assert.equal(action.json.ok, true);
    assert.equal(action.json.action.status, 'pending');
    assert.equal(action.json.action.quadrant, 'execute');

    const pending = await api(base, 'GET', '/cal/actions?status=pending', { headers: AUTH });
    assert.equal(pending.status, 200);
    assert.equal(pending.json.actions.length, 1);

    const ack = await api(base, 'POST', '/cal/actions/ack', {
      headers: AUTH,
      body: { ids: [action.json.action.id], status: 'applied' },
    });
    assert.equal(ack.status, 200);
    assert.equal(ack.json.updated, 1);
    assert.equal(ack.json.pending, 0);
  } finally {
    await close();
  }
});

test('existing relay routes (/health, /nh/portfolio, /calls) still work after mounting /cal', async () => {
  const { base, close } = await startApp();
  try {
    const health = await api(base, 'GET', '/health');
    assert.equal(health.status, 200);
    assert.equal(health.json.ok, true);
    assert.equal(health.json.callsCount, 0);

    const portfolio = await api(base, 'GET', '/nh/portfolio');
    assert.equal(portfolio.status, 200);
    assert.equal(portfolio.json.ok, true);

    assert.equal((await api(base, 'GET', '/calls')).status, 401);
    const calls = await api(base, 'GET', '/calls', { headers: AUTH });
    assert.equal(calls.status, 200);
    assert.equal(calls.json.ok, true);

    assert.equal((await api(base, 'GET', '/cal/unknown', { headers: AUTH })).status, 404);
    assert.equal((await api(base, 'GET', '/not-a-route')).status, 404);
  } finally {
    await close();
  }
});
