'use strict';

/**
 * NH Stock G2 — quote service.
 *
 * Fetches current price / previous-day change for Korean (005930.KS ...) and
 * US (SPY, QQQ ...) tickers plus the USD/KRW rate (KRW=X) from Yahoo Finance's
 * public chart API. Every symbol is cached in memory (default 2 minutes) and
 * concurrent requests for the same symbol share one upstream fetch. When an
 * upstream fetch fails, the last good quote is served (marked stale) for up to
 * STALE_MAX_AGE_MS so a short Yahoo hiccup does not blank the glasses.
 */

const SERVICE_NAME = 'nh-stock-g2-quotes';
const SERVICE_VERSION = '0.1.0';

const DEFAULT_TTL_MS = 120_000; // 2 minutes
const MIN_TTL_MS = 30_000;
const MAX_TTL_MS = 300_000;
const STALE_MAX_AGE_MS = 30 * 60_000;
const FETCH_TIMEOUT_MS = 8_000;
const MAX_SYMBOLS = 40;
const CONCURRENCY = 4;

const YAHOO_HOSTS = ['https://query1.finance.yahoo.com', 'https://query2.finance.yahoo.com'];
const SYMBOL_RE = /^[A-Za-z0-9.^=-]{1,24}$/;

const FX_SYMBOL = 'KRW=X';

const UPSTREAM_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36',
  Accept: 'application/json,text/plain,*/*',
};

function clampTtl(value) {
  const n = typeof value === 'number' ? value : Number.parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(n)) return DEFAULT_TTL_MS;
  return Math.min(MAX_TTL_MS, Math.max(MIN_TTL_MS, Math.trunc(n)));
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

/**
 * Parse the `symbols` query parameter (comma separated string or array).
 * Returns normalized, de-duplicated uppercase symbols plus any invalid entries.
 */
function parseSymbolList(input) {
  const rawList = Array.isArray(input) ? input : String(input ?? '').split(',');
  const symbols = [];
  const invalid = [];
  const seen = new Set();
  for (const raw of rawList) {
    const symbol = String(raw ?? '').trim().toUpperCase();
    if (!symbol) continue;
    if (!SYMBOL_RE.test(symbol)) {
      if (!invalid.includes(symbol)) invalid.push(symbol.slice(0, 40));
      continue;
    }
    if (seen.has(symbol)) continue;
    seen.add(symbol);
    symbols.push(symbol);
  }
  if (symbols.length > MAX_SYMBOLS) {
    for (const extra of symbols.splice(MAX_SYMBOLS)) invalid.push(extra);
  }
  return { symbols, invalid };
}

/**
 * Turn a Yahoo Finance chart response into a compact quote.
 * The chart API's `meta.regularMarketPrice` / `regularMarketChangePercent` are
 * the current regular-session price and day change. `meta.chartPreviousClose`
 * is NOT the previous day's close when range > 1d, so the previous close is
 * derived from the change instead.
 */
function parseYahooChart(json, symbol) {
  const result = json && json.chart && Array.isArray(json.chart.result) ? json.chart.result[0] : null;
  const meta = result && result.meta;
  if (!meta || typeof meta !== 'object') return null;
  const price = Number(meta.regularMarketPrice);
  if (!Number.isFinite(price)) return null;

  let changePercent = null;
  if (meta.regularMarketChangePercent !== undefined && meta.regularMarketChangePercent !== null) {
    const p = Number(meta.regularMarketChangePercent);
    if (Number.isFinite(p)) changePercent = p;
  }

  let change = null;
  if (meta.regularMarketChange !== undefined && meta.regularMarketChange !== null) {
    const c = Number(meta.regularMarketChange);
    if (Number.isFinite(c)) change = c;
  }

  let prevClose = null;
  if (change !== null) {
    prevClose = price - change;
  } else if (changePercent !== null && 1 + changePercent / 100 > 0) {
    // Yahoo usually gives price + percent but no absolute change: derive the
    // previous close from the percent (NOT from daily closes — while a session
    // is open the last daily close is null and the previous two closes are old).
    prevClose = price / (1 + changePercent / 100);
    change = price - prevClose;
  }

  // Last resort: both change fields were missing — use the last two daily closes.
  if (change === null || changePercent === null) {
    const closes = result?.indicators?.quote?.[0]?.close;
    if (Array.isArray(closes)) {
      const valid = closes.filter((c) => typeof c === 'number' && Number.isFinite(c));
      if (valid.length >= 2) {
        const prev = valid[valid.length - 2];
        const last = valid[valid.length - 1];
        if (prev > 0) {
          if (change === null) change = last - prev;
          if (changePercent === null) changePercent = ((last - prev) / prev) * 100;
          if (prevClose === null && change !== null) prevClose = price - change;
        }
      }
    }
  }

  if (changePercent === null && change !== null && prevClose !== null && prevClose > 0) {
    changePercent = (change / prevClose) * 100;
  }

  const marketTime = Number(meta.regularMarketTime);
  return {
    symbol: String(meta.symbol || symbol).toUpperCase(),
    price,
    prevClose: prevClose === null ? null : round(prevClose, 6),
    change: change === null ? null : round(change, 6),
    changePercent: changePercent === null ? null : round(changePercent, 4),
    currency: typeof meta.currency === 'string' ? meta.currency : null,
    name: String(meta.shortName || meta.longName || meta.symbol || symbol).slice(0, 80),
    marketTime: Number.isFinite(marketTime) && marketTime > 0 ? marketTime * 1000 : null,
  };
}

function round(value, digits) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function buildChartUrl(host, symbol) {
  return `${host}/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1d&range=5d`;
}

async function mapWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  const runners = new Array(Math.min(limit, items.length)).fill(null).map(async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await worker(items[index], index);
    }
  });
  await Promise.all(runners);
  return results;
}

function createQuoteService(options = {}) {
  const fetchImpl = options.fetchImpl || ((url, init) => fetch(url, init));
  const now = options.now || (() => Date.now());
  const ttlMs = clampTtl(options.ttlMs);
  const staleMaxAgeMs = options.staleMaxAgeMs ?? STALE_MAX_AGE_MS;
  const hosts = Array.isArray(options.hosts) && options.hosts.length > 0 ? options.hosts : YAHOO_HOSTS;
  const fetchTimeoutMs = options.fetchTimeoutMs ?? FETCH_TIMEOUT_MS;

  /** @type {Map<string, {quote: object, fetchedAt: number, expiresAt: number}>} */
  const cache = new Map();
  /** @type {Map<string, Promise<object>>} */
  const inflight = new Map();

  async function fetchFromUpstream(symbol) {
    let lastError = null;
    for (const host of hosts) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), fetchTimeoutMs);
      try {
        const res = await fetchImpl(buildChartUrl(host, symbol), {
          method: 'GET',
          headers: UPSTREAM_HEADERS,
          signal: controller.signal,
        });
        if (!res || !res.ok) {
          lastError = new Error(`upstream_http_${res ? res.status : 'none'}`);
          continue;
        }
        const json = await res.json();
        const quote = parseYahooChart(json, symbol);
        if (!quote) {
          lastError = new Error('upstream_no_data');
          continue;
        }
        return quote;
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err));
      } finally {
        clearTimeout(timer);
      }
    }
    throw lastError || new Error('upstream_failed');
  }

  async function getQuote(symbol) {
    const sym = String(symbol).trim().toUpperCase();
    const nowMs = now();
    const entry = cache.get(sym);
    if (entry && entry.expiresAt > nowMs) {
      return { quote: entry.quote, cached: true, stale: false };
    }
    let pending = inflight.get(sym);
    if (!pending) {
      pending = fetchFromUpstream(sym).finally(() => inflight.delete(sym));
      inflight.set(sym, pending);
    }
    try {
      const quote = await pending;
      cache.set(sym, { quote, fetchedAt: nowMs, expiresAt: nowMs + ttlMs });
      return { quote, cached: false, stale: false };
    } catch (err) {
      if (entry && nowMs - entry.fetchedAt <= staleMaxAgeMs) {
        return { quote: entry.quote, cached: true, stale: true, error: String(err?.message || err) };
      }
      return { quote: null, cached: false, stale: false, error: String(err?.message || err) };
    }
  }

  async function getQuotes(symbols) {
    const results = await mapWithConcurrency(symbols, CONCURRENCY, (symbol) => getQuote(symbol));
    const quotes = {};
    const missing = [];
    const stale = [];
    for (let i = 0; i < symbols.length; i += 1) {
      const sym = symbols[i];
      const r = results[i];
      if (r.quote) {
        quotes[sym] = r.stale ? { ...r.quote, stale: true } : r.quote;
        if (r.stale) stale.push(sym);
      } else {
        missing.push(sym);
      }
    }
    return { quotes, missing, stale };
  }

  function clearCache() {
    cache.clear();
  }

  return { getQuote, getQuotes, clearCache, ttlMs, staleMaxAgeMs };
}

module.exports = {
  SERVICE_NAME,
  SERVICE_VERSION,
  DEFAULT_TTL_MS,
  MIN_TTL_MS,
  MAX_TTL_MS,
  STALE_MAX_AGE_MS,
  MAX_SYMBOLS,
  FX_SYMBOL,
  YAHOO_HOSTS,
  SYMBOL_RE,
  clampTtl,
  parseSymbolList,
  parseYahooChart,
  buildChartUrl,
  createQuoteService,
};
