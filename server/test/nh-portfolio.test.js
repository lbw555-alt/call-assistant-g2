'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../src/app');
const { validatePortfolio } = require('../src/nh-portfolio');

const ACCESS_KEY = 'call-assistant-test-key-1234';
const DEFAULT_FILE = path.join(__dirname, '..', 'src', 'nh-default-portfolio.json');

function tmpPath(name = 'nh-portfolio.json') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'call-assistant-nh-portfolio-'));
  return path.join(dir, name);
}

function samplePortfolio() {
  return {
    version: 1,
    source: 'test',
    accounts: [
      {
        id: 'us',
        name: '미국주식',
        currency: 'USD',
        cash: 120.5,
        holdings: [
          { symbol: 'spy', name: 'SPY S&P500', qty: 2, avgPrice: 630.5 },
          { symbol: 'EWY', name: 'EWY 한국ETF', qty: 1, avgPrice: null },
        ],
      },
      {
        id: 'kr',
        name: '국내주식',
        currency: 'KRW',
        holdings: [{ symbol: '005930.KS', name: '삼성전자', qty: 10, avgPrice: 70000 }],
      },
    ],
  };
}

function startApp(options = {}) {
  const app = createApp({
    accessKey: ACCESS_KEY,
    dbPath: tmpPath('calls-db.json'),
    portfolioDbPath: tmpPath('portfolio-db.json'),
    ...options,
  });
  return new Promise((resolve) => {
    app.server.listen(0, '127.0.0.1', () => {
      const { port } = app.server.address();
      resolve({
        base: `http://127.0.0.1:${port}`,
        close: () => new Promise((r) => app.server.close(() => r())),
      });
    });
  });
}

async function getJson(base, p, init) {
  const res = await fetch(base + p, init);
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, json, headers: res.headers };
}

function postPortfolio(base, body, key = ACCESS_KEY, method = 'POST') {
  return getJson(base, '/nh/portfolio', {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(key ? { 'x-access-key': key } : {}),
    },
    body: JSON.stringify(body),
  });
}

test('GET /nh/portfolio is public and serves the bundled default portfolio', async () => {
  const srv = await startApp();
  try {
    const res = await getJson(srv.base, '/nh/portfolio');
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
    assert.equal(res.json.ok, true);
    assert.equal(res.json.updatedAt, '2026-12-24T00:29:00+09:00');
    assert.equal(res.json.portfolio.version, 1);
    assert.equal(res.json.portfolio.accounts.length, 3);
    const us = res.json.portfolio.accounts.find((a) => a.id === 'us');
    assert.equal(us.holdings.find((h) => h.symbol === 'SPY').qty, 282);

    const bundled = JSON.parse(fs.readFileSync(DEFAULT_FILE, 'utf8'));
    assert.deepEqual(res.json.portfolio, bundled);
  } finally {
    await srv.close();
  }
});

test('POST /nh/portfolio requires the access key and saves to memory + disk', async () => {
  const dbPath = tmpPath('portfolio-db.json');
  const srv = await startApp({ portfolioDbPath: dbPath, now: () => Date.parse('2026-12-24T01:30:00+09:00') });
  try {
    const noKey = await postPortfolio(srv.base, { portfolio: samplePortfolio() }, null);
    assert.equal(noKey.status, 401);
    assert.equal(noKey.json.error, 'unauthorized');

    const badKey = await postPortfolio(srv.base, { portfolio: samplePortfolio() }, 'wrong-key');
    assert.equal(badKey.status, 401);

    const saved = await postPortfolio(srv.base, { portfolio: samplePortfolio() });
    assert.equal(saved.status, 200);
    assert.equal(saved.json.ok, true);
    assert.equal(saved.json.updatedAt, '2026-12-23T16:30:00.000Z');
    assert.equal(saved.json.portfolio.updatedAt, '2026-12-23T16:30:00.000Z');
    assert.equal(saved.json.portfolio.accounts.length, 2);
    assert.equal(saved.json.portfolio.accounts[0].holdings[0].symbol, 'SPY'); // normalized uppercase
    assert.equal(saved.json.portfolio.accounts[0].holdings[1].avgPrice, null);

    const got = await getJson(srv.base, '/nh/portfolio');
    assert.equal(got.status, 200);
    assert.equal(got.json.updatedAt, '2026-12-23T16:30:00.000Z');
    assert.deepEqual(got.json.portfolio, saved.json.portfolio);

    // Persisted on disk and survives a new app instance (container restart on the same disk).
    const onDisk = JSON.parse(fs.readFileSync(dbPath, 'utf8'));
    assert.equal(onDisk.updatedAt, '2026-12-23T16:30:00.000Z');
    assert.equal(onDisk.portfolio.accounts.length, 2);
  } finally {
    await srv.close();
  }

  const restarted = await startApp({ portfolioDbPath: dbPath });
  try {
    const got = await getJson(restarted.base, '/nh/portfolio');
    assert.equal(got.status, 200);
    assert.equal(got.json.updatedAt, '2026-12-23T16:30:00.000Z');
    assert.equal(got.json.portfolio.accounts.length, 2);
    assert.equal(got.json.portfolio.accounts[0].holdings[0].qty, 2);
  } finally {
    await restarted.close();
  }
});

test('PUT /nh/portfolio works as an alias for POST', async () => {
  const srv = await startApp();
  try {
    const res = await postPortfolio(srv.base, { portfolio: samplePortfolio() }, ACCESS_KEY, 'PUT');
    assert.equal(res.status, 200);
    assert.equal(res.json.portfolio.accounts[1].id, 'kr');
  } finally {
    await srv.close();
  }
});

test('GET /nh/portfolio falls back to the default when the disk file is missing or invalid', async () => {
  const dbPath = tmpPath('portfolio-db.json');
  fs.writeFileSync(dbPath, '{"updatedAt":"x","portfolio":{"accounts":[]}}', 'utf8');
  const srv = await startApp({ portfolioDbPath: dbPath });
  try {
    const res = await getJson(srv.base, '/nh/portfolio');
    assert.equal(res.status, 200);
    assert.equal(res.json.updatedAt, '2026-12-24T00:29:00+09:00');
    assert.equal(res.json.portfolio.accounts.length, 3);
  } finally {
    await srv.close();
  }
});

test('POST /nh/portfolio validates the body and portfolio shape', async () => {
  const srv = await startApp();
  try {
    const missing = await postPortfolio(srv.base, {});
    assert.equal(missing.status, 400);
    assert.equal(missing.json.error, 'portfolio_required');

    const empty = await postPortfolio(srv.base, { portfolio: { accounts: [] } });
    assert.equal(empty.status, 400);
    assert.equal(empty.json.error, 'invalid_portfolio');
    assert.ok(Array.isArray(empty.json.errors) && empty.json.errors.length > 0);

    const badHolding = await postPortfolio(srv.base, {
      portfolio: {
        accounts: [{ id: 'us', name: '미국주식', currency: 'USD', holdings: [{ symbol: 'bad symbol', name: '', qty: -1 }] }],
      },
    });
    assert.equal(badHolding.status, 400);
    assert.equal(badHolding.json.error, 'invalid_portfolio');
    assert.ok(badHolding.json.errors.length >= 3);

    const invalidJson = await getJson(srv.base, '/nh/portfolio', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-access-key': ACCESS_KEY },
      body: '{not json',
    });
    assert.equal(invalidJson.status, 400);
    assert.equal(invalidJson.json.error, 'invalid_body');

    // Nothing invalid was stored — still the default portfolio.
    const after = await getJson(srv.base, '/nh/portfolio');
    assert.equal(after.json.portfolio.accounts.length, 3);
  } finally {
    await srv.close();
  }
});

test('POST /nh/portfolio returns 405 for other methods and OPTIONS keeps CORS headers', async () => {
  const srv = await startApp();
  try {
    const del = await getJson(srv.base, '/nh/portfolio', { method: 'DELETE' });
    assert.equal(del.status, 405);
    assert.equal(del.json.error, 'method_not_allowed');

    const opt = await fetch(srv.base + '/nh/portfolio', { method: 'OPTIONS' });
    assert.equal(opt.status, 204);
    assert.equal(opt.headers.get('access-control-allow-origin'), '*');
    assert.match(opt.headers.get('access-control-allow-headers'), /x-access-key/);
  } finally {
    await srv.close();
  }
});

test('validatePortfolio rejects non-object input and keeps valid optional fields', () => {
  assert.equal(validatePortfolio(null).ok, false);
  assert.equal(validatePortfolio([]).ok, false);
  const ok = validatePortfolio({
    accounts: [
      {
        id: 'pension',
        name: '연금저축',
        currency: 'KRW',
        cash: 0,
        note: '메모',
        holdings: [{ symbol: '360750.KS', name: 'ACE 미국S&P500', qty: 3, avgPrice: 0, note: '평가' }],
      },
    ],
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.portfolio.accounts[0].note, '메모');
  assert.equal(ok.portfolio.accounts[0].cash, 0);
  assert.equal(ok.portfolio.accounts[0].holdings[0].note, '평가');
  assert.equal(ok.portfolio.accounts[0].holdings[0].avgPrice, 0);
});
