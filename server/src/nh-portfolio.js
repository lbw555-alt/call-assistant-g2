'use strict';

/**
 * NH Stock G2 portfolio store.
 *
 * Keeps the user's holdings (the same JSON shape the glasses app edits on the
 * phone) so every device can pull the latest portfolio from the server:
 *
 *   GET  /nh/portfolio   public   { ok, updatedAt, portfolio }
 *   POST /nh/portfolio   auth     { portfolio } -> validated + persisted
 *
 * Persistence is intentionally simple: the latest accepted portfolio lives in
 * memory and is written to a small JSON file (default /tmp/nh-portfolio.json).
 * Render's free container wipes /tmp on redeploy/restart, so loading falls back
 * to the bundled `nh-default-portfolio.json` — the default holdings never
 * disappear, even after a restart.
 */

const fs = require('node:fs');
const path = require('node:path');

const SYMBOL_RE = /^[A-Za-z0-9.^=-]{1,24}$/;
const ACCOUNT_ID_RE = /^[A-Za-z0-9_-]{1,24}$/;

const DEFAULT_PORTFOLIO_PATH = path.join(__dirname, 'nh-default-portfolio.json');
const DEFAULT_DB_PATH = '/tmp/nh-portfolio.json';

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function trimmed(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

/**
 * Validate + normalize a portfolio object exactly like the glasses app
 * (`validatePortfolio` in even-g2-app/src/lib/portfolio.ts).
 * Returns { ok, errors, portfolio? }.
 */
function validatePortfolio(input) {
  const errors = [];
  if (!isPlainObject(input)) {
    return { ok: false, errors: ['포트폴리오는 { "accounts": [ ... ] } 형태의 JSON 객체여야 합니다.'] };
  }
  const rawAccounts = input.accounts;
  if (!Array.isArray(rawAccounts) || rawAccounts.length === 0) {
    return { ok: false, errors: ['accounts 배열에 계좌가 최소 1개 있어야 합니다.'] };
  }

  const accounts = [];
  const seenAccountIds = new Set();

  rawAccounts.forEach((rawAccount, ai) => {
    const fallbackLabel = `계좌 ${ai + 1}`;
    if (!isPlainObject(rawAccount)) {
      errors.push(`${fallbackLabel}: 객체가 아닙니다.`);
      return;
    }
    const id = trimmed(rawAccount.id);
    const name = trimmed(rawAccount.name);
    const label = name || fallbackLabel;

    if (!ACCOUNT_ID_RE.test(id)) {
      errors.push(`${label}: id는 영문·숫자·_- 1~24자여야 합니다.`);
    } else if (seenAccountIds.has(id)) {
      errors.push(`${label}: id "${id}"가 중복됩니다.`);
    } else {
      seenAccountIds.add(id);
    }
    if (!name) errors.push(`${fallbackLabel}: name(계좌 이름)이 비어 있습니다.`);

    const currency = rawAccount.currency;
    if (currency !== 'USD' && currency !== 'KRW') {
      errors.push(`${label}: currency는 "USD" 또는 "KRW"여야 합니다.`);
    }

    let cash;
    if (rawAccount.cash !== undefined && rawAccount.cash !== null) {
      if (typeof rawAccount.cash !== 'number' || !Number.isFinite(rawAccount.cash) || rawAccount.cash < 0) {
        errors.push(`${label}: cash(예수금)는 0 이상의 숫자여야 합니다.`);
      } else {
        cash = rawAccount.cash;
      }
    }

    const rawHoldings = rawAccount.holdings;
    const holdings = [];
    if (!Array.isArray(rawHoldings)) {
      errors.push(`${label}: holdings 배열이 필요합니다.`);
    } else {
      const seenSymbols = new Set();
      rawHoldings.forEach((rawHolding, hi) => {
        const hLabel = `${label} ${hi + 1}번째 종목`;
        if (!isPlainObject(rawHolding)) {
          errors.push(`${hLabel}: 객체가 아닙니다.`);
          return;
        }
        const symbol = typeof rawHolding.symbol === 'string' ? rawHolding.symbol.trim().toUpperCase() : '';
        const hName = trimmed(rawHolding.name);
        const qty = rawHolding.qty;
        const avgPrice = rawHolding.avgPrice;

        if (!SYMBOL_RE.test(symbol)) {
          errors.push(`${hLabel}: symbol(야후 티커)이 올바르지 않습니다. 예) SPY, 005930.KS`);
        } else if (seenSymbols.has(symbol)) {
          errors.push(`${hLabel}: symbol "${symbol}"이 같은 계좌에 중복됩니다.`);
        } else {
          seenSymbols.add(symbol);
        }
        if (!hName) errors.push(`${hLabel}: name(종목 이름)이 비어 있습니다.`);
        if (typeof qty !== 'number' || !Number.isFinite(qty) || qty <= 0) {
          errors.push(`${hLabel}: qty(수량)는 0보다 큰 숫자여야 합니다.`);
        }
        let normalizedAvg = null;
        if (avgPrice !== undefined && avgPrice !== null) {
          if (typeof avgPrice !== 'number' || !Number.isFinite(avgPrice) || avgPrice < 0) {
            errors.push(`${hLabel}: avgPrice(평균매입가)는 0 이상의 숫자 또는 null이어야 합니다.`);
          } else {
            normalizedAvg = avgPrice;
          }
        }
        holdings.push({
          symbol,
          name: hName,
          qty: typeof qty === 'number' ? qty : 0,
          avgPrice: normalizedAvg,
          ...(typeof rawHolding.note === 'string' && rawHolding.note.trim() ? { note: rawHolding.note.trim() } : {}),
        });
      });
    }

    if (typeof currency === 'string') {
      accounts.push({
        id,
        name,
        currency,
        ...(cash !== undefined ? { cash } : {}),
        ...(typeof rawAccount.note === 'string' && rawAccount.note.trim() ? { note: rawAccount.note.trim() } : {}),
        holdings,
      });
    }
  });

  if (errors.length > 0) return { ok: false, errors };

  const version = typeof input.version === 'number' && Number.isFinite(input.version) ? input.version : 1;
  return {
    ok: true,
    errors: [],
    portfolio: {
      version,
      ...(typeof input.updatedAt === 'string' ? { updatedAt: input.updatedAt } : {}),
      ...(typeof input.source === 'string' ? { source: input.source } : {}),
      accounts,
    },
  };
}

function normalizeUpdatedAt(value, portfolio) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    try {
      return new Date(value).toISOString();
    } catch {
      return '';
    }
  }
  const raw = trimmed(value);
  if (raw) return raw;
  if (portfolio && typeof portfolio.updatedAt === 'string' && portfolio.updatedAt.trim()) {
    return portfolio.updatedAt.trim();
  }
  return '';
}

function loadDefaultPortfolio(filePath = DEFAULT_PORTFOLIO_PATH) {
  const raw = fs.readFileSync(filePath, 'utf8');
  const result = validatePortfolio(JSON.parse(raw));
  if (!result.ok || !result.portfolio) {
    throw new Error(`Invalid default NH portfolio file: ${result.errors.join('; ')}`);
  }
  return result.portfolio;
}

class PortfolioStore {
  constructor(options = {}) {
    this.dbPath = options.dbPath === undefined ? DEFAULT_DB_PATH : options.dbPath;
    this.defaultPath = options.defaultPath || DEFAULT_PORTFOLIO_PATH;
    this.now = options.now || Date.now;
    this.portfolio = null;
    this.updatedAt = '';
    this.loaded = false;
  }

  /** Load persisted portfolio from disk, else fall back to the bundled default. */
  load() {
    if (this.loaded) return this;
    this.loaded = true;

    if (this.dbPath) {
      try {
        const raw = fs.readFileSync(this.dbPath, 'utf8');
        const data = JSON.parse(raw);
        const candidate = isPlainObject(data) && data.portfolio !== undefined ? data.portfolio : data;
        const result = validatePortfolio(candidate);
        if (result.ok && result.portfolio) {
          const updatedAt = normalizeUpdatedAt(isPlainObject(data) ? data.updatedAt : '', result.portfolio);
          if (updatedAt) result.portfolio.updatedAt = updatedAt;
          this.portfolio = result.portfolio;
          this.updatedAt = updatedAt;
          return this;
        }
      } catch {
        // Missing or unreadable file: fall through to the bundled default.
      }
    }

    this.portfolio = loadDefaultPortfolio(this.defaultPath);
    this.updatedAt = normalizeUpdatedAt('', this.portfolio);
    return this;
  }

  /** Current portfolio snapshot (deep-cloned so callers cannot mutate the store). */
  snapshot() {
    this.load();
    return { updatedAt: this.updatedAt, portfolio: clone(this.portfolio) };
  }

  /**
   * Validate and save a new portfolio. Stamps updatedAt with the server clock
   * (ISO 8601) both on the top-level record and inside the portfolio object.
   */
  save(input) {
    this.load();
    const result = validatePortfolio(input);
    if (!result.ok || !result.portfolio) return { ok: false, errors: result.errors };
    const iso = new Date(this.now()).toISOString();
    const portfolio = { ...result.portfolio, updatedAt: iso };
    this.portfolio = portfolio;
    this.updatedAt = iso;
    this.persist();
    return { ok: true, updatedAt: iso, portfolio: clone(portfolio) };
  }

  persist() {
    if (!this.dbPath) return false;
    try {
      fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
      const payload = JSON.stringify({ version: 1, updatedAt: this.updatedAt, portfolio: this.portfolio }, null, 0);
      const tmp = `${this.dbPath}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, payload, 'utf8');
      fs.renameSync(tmp, this.dbPath);
      return true;
    } catch (err) {
      console.error('[call-assistant-g2] failed to persist nh portfolio:', err && err.message ? err.message : err);
      return false;
    }
  }
}

function createPortfolioStore(options = {}) {
  return new PortfolioStore(options).load();
}

module.exports = {
  PortfolioStore,
  createPortfolioStore,
  validatePortfolio,
  loadDefaultPortfolio,
  DEFAULT_PORTFOLIO_PATH,
  DEFAULT_DB_PATH,
};
