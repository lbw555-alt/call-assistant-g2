'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const {
  parseSymbolList,
  parseYahooChart,
  clampTtl,
  createQuoteService,
  buildChartUrl,
  DEFAULT_TTL_MS,
  MAX_SYMBOLS,
  MIN_TTL_MS,
  MAX_TTL_MS,
} = require('../src/quotes');

function chartJson(overrides = {}) {
  const meta = {
    currency: 'USD',
    symbol: 'SPY',
    regularMarketPrice: 729.38,
    regularMarketChangePercent: 0.093,
    regularMarketTime: 1798039919,
    shortName: 'SPDR S&P 500 ETF',
    ...overrides,
  };
  return { chart: { result: [{ meta, indicators: { quote: [{ close: [null] }] } }], error: null } };
}

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

describe('parseSymbolList', () => {
  test('splits, trims, uppercases and de-duplicates', () => {
    const res = parseSymbolList(' spy , 005930.ks ,SPY, KRW=X ,');
    assert.deepEqual(res.symbols, ['SPY', '005930.KS', 'KRW=X']);
    assert.deepEqual(res.invalid, []);
  });

  test('accepts an array (repeated query parameters)', () => {
    const res = parseSymbolList(['qqq', 'msft']);
    assert.deepEqual(res.symbols, ['QQQ', 'MSFT']);
  });

  test('rejects characters that are not ticker characters', () => {
    const res = parseSymbolList('SPY,<script>,../etc,QQQ');
    assert.deepEqual(res.symbols, ['SPY', 'QQQ']);
    assert.equal(res.invalid.length, 2);
  });

  test('caps the number of symbols and reports the overflow', () => {
    const many = Array.from({ length: MAX_SYMBOLS + 3 }, (_, i) => `S${i}`);
    const res = parseSymbolList(many.join(','));
    assert.equal(res.symbols.length, MAX_SYMBOLS);
    assert.equal(res.invalid.length, 3);
  });

  test('empty input yields no symbols and no invalid entries', () => {
    assert.deepEqual(parseSymbolList(''), { symbols: [], invalid: [] });
    assert.deepEqual(parseSymbolList(undefined), { symbols: [], invalid: [] });
  });
});

describe('parseYahooChart', () => {
  test('extracts price, change, previous close and percent', () => {
    const quote = parseYahooChart(chartJson(), 'SPY');
    assert.equal(quote.symbol, 'SPY');
    assert.equal(quote.price, 729.38);
    assert.equal(quote.changePercent, 0.093);
    assert.ok(Math.abs(quote.change - 0.677) < 0.01);
    assert.ok(Math.abs(quote.prevClose - (729.38 - quote.change)) < 1e-6);
    assert.equal(quote.currency, 'USD');
    assert.equal(quote.marketTime, 1798039919000);
    assert.equal(quote.name, 'SPDR S&P 500 ETF');
  });

  test('uses regularMarketChange when Yahoo provides it', () => {
    const quote = parseYahooChart(
      chartJson({ regularMarketPrice: 180800, regularMarketChange: 1900, regularMarketChangePercent: 1.062, currency: 'KRW', symbol: '005930.KS' }),
      '005930.KS',
    );
    assert.equal(quote.prevClose, 178900);
    assert.equal(quote.change, 1900);
    assert.equal(quote.changePercent, 1.062);
  });

  test('derives previous close from regularMarketChangePercent instead of stale daily closes', () => {
    const json = {
      chart: {
        result: [
          {
            meta: { symbol: 'SPY', regularMarketPrice: 729.16, regularMarketChangePercent: 0.063, currency: 'USD' },
            // While the US session is open the last close is null; the two closes
            // before it belong to older sessions and must NOT be used for today's change.
            indicators: { quote: [{ close: [727.0, 731.48, null] }] },
          },
        ],
      },
    }
    const quote = parseYahooChart(json, 'SPY')
    assert.equal(quote.changePercent, 0.063)
    assert.ok(quote.change > 0)
    assert.ok(Math.abs(quote.change - (729.16 - 729.16 / 1.00063)) < 0.001)
    assert.ok(Math.abs(quote.prevClose - 729.16 / 1.00063) < 0.001)
  })

  test('falls back to the last two daily closes when change fields are missing', () => {
    const json = {
      chart: {
        result: [
          {
            meta: { symbol: 'QQQ', regularMarketPrice: 671.45, currency: 'USD' },
            indicators: { quote: [{ close: [660, 665, 669.18, 671.45] }] },
          },
        ],
      },
    };
    const quote = parseYahooChart(json, 'QQQ');
    assert.equal(quote.changePercent, 0.3392);
    assert.equal(quote.change, 2.27);
    assert.equal(quote.prevClose, 669.18);
  });

  test('returns null when Yahoo returns an error or no price', () => {
    assert.equal(parseYahooChart({ chart: { result: null, error: { code: 'Not Found' } } }, 'NOPE'), null);
    assert.equal(parseYahooChart({ chart: { result: [{ meta: { symbol: 'X' } }] } }, 'X'), null);
    assert.equal(parseYahooChart(null, 'X'), null);
  });
});

describe('clampTtl', () => {
  test('defaults to 2 minutes and clamps to 30s..300s', () => {
    assert.equal(clampTtl(undefined), DEFAULT_TTL_MS);
    assert.equal(clampTtl('abc'), DEFAULT_TTL_MS);
    assert.equal(clampTtl(1000), MIN_TTL_MS);
    assert.equal(clampTtl(999999), MAX_TTL_MS);
    assert.equal(clampTtl(60000), 60000);
  });
});

describe('createQuoteService', () => {
  test('caches a quote for the TTL and refetches after it expires', async () => {
    let current = 1_000_000;
    let calls = 0;
    const fetchImpl = async (url) => {
      calls += 1;
      assert.match(url, /\/v8\/finance\/chart\/SPY\?interval=1d&range=5d$/);
      return jsonResponse(chartJson({ regularMarketPrice: 700 + calls }));
    };
    const service = createQuoteService({ fetchImpl, now: () => current, ttlMs: 60_000 });

    const first = await service.getQuote('SPY');
    assert.equal(first.cached, false);
    assert.equal(first.quote.price, 701);
    assert.equal(calls, 1);

    current += 30_000;
    const second = await service.getQuote('SPY');
    assert.equal(second.cached, true);
    assert.equal(second.quote.price, 701);
    assert.equal(calls, 1);

    current += 31_000; // 61s since fetch
    const third = await service.getQuote('SPY');
    assert.equal(third.cached, false);
    assert.equal(third.quote.price, 702);
    assert.equal(calls, 2);
  });

  test('coalesces concurrent requests for the same symbol into one upstream fetch', async () => {
    let calls = 0;
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const fetchImpl = async () => {
      calls += 1;
      await gate;
      return jsonResponse(chartJson());
    };
    const service = createQuoteService({ fetchImpl });
    const all = Promise.all([service.getQuote('SPY'), service.getQuote('SPY'), service.getQuote('SPY')]);
    release();
    const results = await all;
    assert.equal(calls, 1);
    assert.ok(results.every((r) => r.quote.price === 729.38));
  });

  test('falls back to the stale cached quote when upstream fails, then gives up after staleMaxAge', async () => {
    let current = 1_000_000;
    let failing = false;
    const fetchImpl = async () => {
      if (failing) throw new Error('network_down');
      return jsonResponse(chartJson());
    };
    const service = createQuoteService({ fetchImpl, now: () => current, ttlMs: 30_000, staleMaxAgeMs: 100_000 });

    const good = await service.getQuote('SPY');
    assert.equal(good.quote.price, 729.38);

    failing = true;
    current += 40_000; // expired
    const stale = await service.getQuote('SPY');
    assert.equal(stale.stale, true);
    assert.equal(stale.cached, true);
    assert.equal(stale.quote.price, 729.38);

    current += 100_000; // older than staleMaxAge
    const gone = await service.getQuote('SPY');
    assert.equal(gone.quote, null);
    assert.equal(gone.stale, false);
  });

  test('retries the second Yahoo host when the first one fails', async () => {
    const urls = [];
    const fetchImpl = async (url) => {
      urls.push(url);
      if (url.startsWith('https://query1')) return jsonResponse({}, 503);
      return jsonResponse(chartJson());
    };
    const service = createQuoteService({ fetchImpl });
    const res = await service.getQuote('SPY');
    assert.equal(res.quote.price, 729.38);
    assert.equal(urls.length, 2);
    assert.ok(urls[0].startsWith('https://query1.finance.yahoo.com'));
    assert.ok(urls[1].startsWith('https://query2.finance.yahoo.com'));
  });

  test('getQuotes reports per-symbol quotes, missing symbols and stale symbols', async () => {
    const fetchImpl = async (url) => {
      if (url.includes('KRW%3DX') || url.includes('KRW=X')) {
        return jsonResponse(chartJson({ symbol: 'KRW=X', currency: 'KRW', regularMarketPrice: 1339.85, regularMarketChangePercent: 0.2304 }));
      }
      if (url.includes('BAD')) return jsonResponse({ chart: { result: null, error: { code: 'Not Found' } } });
      return jsonResponse(chartJson());
    };
    const service = createQuoteService({ fetchImpl });
    const res = await service.getQuotes(['SPY', 'BAD', 'KRW=X']);
    assert.equal(res.quotes.SPY.price, 729.38);
    assert.equal(res.quotes['KRW=X'].price, 1339.85);
    assert.deepEqual(res.missing, ['BAD']);
    assert.deepEqual(res.stale, []);
  });

  test('buildChartUrl encodes the symbol', () => {
    assert.equal(
      buildChartUrl('https://query1.finance.yahoo.com', '005930.KS'),
      'https://query1.finance.yahoo.com/v8/finance/chart/005930.KS?interval=1d&range=5d',
    );
  });
});
