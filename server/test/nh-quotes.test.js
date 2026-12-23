'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../src/app');

const ACCESS_KEY = 'call-assistant-test-key-1234';

function tmpDbPath() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'call-assistant-nh-quotes-'));
  return path.join(dir, 'calls-db.json');
}

const SPY = {
  symbol: 'SPY',
  price: 729.38,
  prevClose: 728.7,
  change: 0.68,
  changePercent: 0.0933,
  currency: 'USD',
  name: 'SPDR S&P 500 ETF',
  marketTime: 1798039919000,
};
const SAMSUNG = {
  symbol: '005930.KS',
  price: 182300,
  prevClose: 181000,
  change: 1300,
  changePercent: 0.7182,
  currency: 'KRW',
  name: '삼성전자',
  marketTime: 1798039919000,
};
const FX = {
  symbol: 'KRW=X',
  price: 1339.6,
  prevClose: 1336.7,
  change: 2.9,
  changePercent: 0.2169,
  currency: 'KRW',
  name: 'USD/KRW',
  marketTime: 1798039919000,
};

function stubQuoteService(quotes, { missing = [], stale = [] } = {}) {
  const calls = [];
  return {
    calls,
    ttlMs: 120_000,
    staleMaxAgeMs: 1_800_000,
    async getQuotes(symbols) {
      calls.push(symbols);
      return { quotes, missing, stale };
    },
    clearCache() {},
  };
}

function startApp(options = {}) {
  const dbPath = options.dbPath || tmpDbPath();
  const app = createApp({ accessKey: ACCESS_KEY, dbPath, ...options });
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

test('GET /nh/quotes is public (no access key) and returns quotes + fx block', async () => {
  const quoteService = stubQuoteService({ SPY, '005930.KS': SAMSUNG, 'KRW=X': FX });
  const srv = await startApp({ quoteService });
  try {
    const res = await getJson(srv.base, '/nh/quotes?symbols=SPY,005930.KS,KRW=X');
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
    assert.equal(res.json.quotes.SPY.price, 729.38);
    assert.equal(res.json.quotes['005930.KS'].price, 182300);
    assert.equal(res.json.fx.symbol, 'KRW=X');
    assert.equal(res.json.fx.rate, 1339.6);
    assert.equal(res.json.fx.stale, false);
    assert.equal(res.json.missing.length, 0);
    assert.equal(typeof res.json.asOf, 'number');
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
    assert.deepEqual(quoteService.calls[0], ['SPY', '005930.KS', 'KRW=X']);
  } finally {
    await srv.close();
  }
});

test('GET /nh/quotes lowercases/normalizes symbols and reports missing', async () => {
  const quoteService = stubQuoteService({ SPY }, { missing: ['NOPE'] });
  const srv = await startApp({ quoteService });
  try {
    const res = await getJson(srv.base, '/nh/quotes?symbols= spy , nope ,spy');
    assert.equal(res.status, 200);
    assert.deepEqual(quoteService.calls[0], ['SPY', 'NOPE']);
    assert.deepEqual(res.json.missing, ['NOPE']);
    assert.equal(res.json.fx, null);
  } finally {
    await srv.close();
  }
});

test('GET /nh/quotes validates symbols (400) and method (405)', async () => {
  const srv = await startApp({ quoteService: stubQuoteService({}) });
  try {
    const missing = await getJson(srv.base, '/nh/quotes');
    assert.equal(missing.status, 400);
    assert.equal(missing.json.error, 'symbols_required');

    const invalid = await getJson(srv.base, '/nh/quotes?symbols=SPY,$(id)');
    assert.equal(invalid.status, 400);
    assert.equal(invalid.json.error, 'invalid_symbol');
    assert.deepEqual(invalid.json.invalid, ['$(ID)']);

    const post = await getJson(srv.base, '/nh/quotes?symbols=SPY', { method: 'POST' });
    assert.equal(post.status, 405);
    assert.equal(post.json.error, 'method_not_allowed');
  } finally {
    await srv.close();
  }
});

test('/health still works and protected routes still require the access key', async () => {
  const srv = await startApp({ quoteService: stubQuoteService({ SPY }) });
  try {
    const health = await getJson(srv.base, '/health');
    assert.equal(health.status, 200);
    assert.equal(health.json.ok, true);
    assert.equal(typeof health.json.callsCount, 'number');

    const denied = await getJson(srv.base, '/calls');
    assert.equal(denied.status, 401);

    const allowed = await getJson(srv.base, '/calls', { headers: { 'x-access-key': ACCESS_KEY } });
    assert.equal(allowed.status, 200);
  } finally {
    await srv.close();
  }
});
