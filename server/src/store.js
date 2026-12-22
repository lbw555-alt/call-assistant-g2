'use strict';

/**
 * Call Assistant G2 store.
 *
 * Keeps normalized call records (transcript, summary, action items, events)
 * in a single JSON file so the free Render container can survive restarts
 * while it stays up. POST /calls/sync is an idempotent upsert keyed by call
 * id (or file name when no id is supplied), so the processor can push the
 * whole list again at any time.
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const DB_VERSION = 1;
const MAX_CALLS = 5000;
const MAX_TRANSCRIPT_LINES = 2000;
const MAX_TRANSCRIPT_CHARS = 200_000;

function str(value, max) {
  if (typeof value === 'number' && Number.isFinite(value)) value = String(value);
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!max || trimmed.length <= max) return trimmed;
  return trimmed.slice(0, max);
}

function strList(value, maxItems, maxItemChars) {
  const source = Array.isArray(value) ? value : typeof value === 'string' ? [value] : [];
  const out = [];
  for (const item of source) {
    const s = str(item, maxItemChars);
    if (!s) continue;
    out.push(s);
    if (out.length >= maxItems) break;
  }
  return out;
}

function normalizeRecordedAt(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    try {
      return new Date(value).toISOString();
    } catch {
      return '';
    }
  }
  if (typeof value === 'string') {
    const raw = value.trim();
    if (!raw) return '';
    const ms = Date.parse(raw);
    if (Number.isFinite(ms)) return new Date(ms).toISOString();
    return raw.slice(0, 64);
  }
  return '';
}

function normalizeEvent(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const title = str(raw.title ?? raw.name ?? raw.summary, 200);
  const date = str(raw.date, 40);
  const time = str(raw.time, 40);
  const location = str(raw.location ?? raw.place, 200);
  if (!title && !date && !time && !location) return null;
  return { title, date, time, location };
}

function normalizeTranscriptLine(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const speaker = str(raw.speaker ?? raw.role ?? raw.name, 80);
  const text = str(raw.text ?? raw.content ?? raw.message, 5000);
  if (!text) return null;
  return { speaker: speaker || '화자', text };
}

function deriveId(fileName) {
  return 'file_' + crypto.createHash('sha1').update(fileName, 'utf8').digest('hex').slice(0, 16);
}

/**
 * Normalize a call object coming from the processor or an API caller.
 * Returns null when there is not enough to identify the call.
 */
function normalizeCall(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const fileName = str(raw.fileName ?? raw.filename ?? raw.file, 300);
  let id = str(raw.id, 200);
  if (!id && fileName) id = deriveId(fileName);
  if (!id) return null;

  const title = str(raw.title, 200) || fileName || '제목 없는 통화';
  const participants = strList(raw.participants ?? raw.speakers, 20, 80);

  const events = [];
  if (Array.isArray(raw.events)) {
    for (const item of raw.events) {
      const event = normalizeEvent(item);
      if (event) events.push(event);
      if (events.length >= 50) break;
    }
  }

  const actionItems = strList(raw.actionItems ?? raw.action_items ?? raw.todos, 50, 500);

  const transcript = [];
  let chars = 0;
  if (Array.isArray(raw.transcript)) {
    for (const item of raw.transcript) {
      const line = normalizeTranscriptLine(item);
      if (!line) continue;
      if (transcript.length >= MAX_TRANSCRIPT_LINES) break;
      if (chars + line.text.length > MAX_TRANSCRIPT_CHARS) break;
      transcript.push(line);
      chars += line.text.length;
    }
  }

  const call = {
    id,
    fileName,
    recordedAt: normalizeRecordedAt(raw.recordedAt ?? raw.recorded_at ?? raw.date),
    title,
    participants,
    summary: str(raw.summary, 8000),
    actionItems,
    events,
    transcript,
  };
  const processedAt = str(raw.processedAt ?? raw.processed_at, 64);
  if (processedAt) call.processedAt = processedAt;
  return call;
}

function callSortKey(call) {
  const ms = Date.parse(call.recordedAt || '');
  return Number.isFinite(ms) ? ms : 0;
}

class CallStore {
  constructor(options = {}) {
    this.dbPath = options.dbPath || '';
    this.now = options.now || Date.now;
    this.calls = new Map();
    this.updatedAt = 0;
    this.loaded = false;
  }

  load() {
    if (this.loaded) return this;
    this.loaded = true;
    if (!this.dbPath) return this;
    try {
      const raw = fs.readFileSync(this.dbPath, 'utf8');
      const data = JSON.parse(raw);
      const list = Array.isArray(data) ? data : Array.isArray(data?.calls) ? data.calls : [];
      for (const item of list) {
        const call = normalizeCall(item);
        if (call) this.calls.set(call.id, call);
      }
      const updated = Number(data?.updatedAt);
      this.updatedAt = Number.isFinite(updated) && updated > 0 ? updated : 0;
    } catch {
      // Missing or unreadable DB: start empty rather than failing boot.
      this.calls = new Map();
      this.updatedAt = 0;
    }
    return this;
  }

  save() {
    if (!this.dbPath) return false;
    try {
      fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
      const payload = JSON.stringify(
        { version: DB_VERSION, updatedAt: this.updatedAt, calls: this.list() },
        null,
        0,
      );
      const tmp = `${this.dbPath}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, payload, 'utf8');
      fs.renameSync(tmp, this.dbPath);
      return true;
    } catch (err) {
      console.error('[call-assistant-g2] failed to persist db:', err && err.message ? err.message : err);
      return false;
    }
  }

  list() {
    this.load();
    const list = [...this.calls.values()];
    list.sort((a, b) => {
      const diff = callSortKey(b) - callSortKey(a);
      if (diff !== 0) return diff;
      return a.id.localeCompare(b.id);
    });
    return list;
  }

  count() {
    this.load();
    return this.calls.size;
  }

  get(id) {
    this.load();
    return this.calls.get(id) || null;
  }

  /**
   * Idempotent upsert. Accepts an array, { calls: [...] }, { call: {...} } or a
   * single call object. Returns { upserted, callsCount, updatedAt }.
   */
  upsertMany(input) {
    this.load();
    let items = [];
    if (Array.isArray(input)) items = input;
    else if (input && typeof input === 'object') {
      if (Array.isArray(input.calls)) items = input.calls;
      else if (input.call && typeof input.call === 'object') items = [input.call];
      else items = [input];
    }

    const accepted = [];
    for (const item of items) {
      const call = normalizeCall(item);
      if (call) accepted.push(call);
    }
    if (accepted.length === 0) {
      return { upserted: 0, callsCount: this.count(), updatedAt: this.updatedAt, rejected: items.length };
    }

    for (const call of accepted) this.calls.set(call.id, call);

    // Enforce a cap: drop the oldest calls beyond MAX_CALLS.
    if (this.calls.size > MAX_CALLS) {
      const ordered = this.list();
      for (const old of ordered.slice(MAX_CALLS)) this.calls.delete(old.id);
    }

    this.updatedAt = this.now();
    this.save();
    return { upserted: accepted.length, callsCount: this.calls.size, updatedAt: this.updatedAt, rejected: items.length - accepted.length };
  }

  /**
   * Replace the whole store with the given list (used for a full mirror sync so
   * records removed locally — e.g. empty RECITATION results — disappear here too).
   */
  replaceMany(input) {
    this.load();
    const items = Array.isArray(input) ? input : [];
    const next = new Map();
    let rejected = 0;
    for (const item of items) {
      const call = normalizeCall(item);
      if (call) next.set(call.id, call);
      else rejected += 1;
    }
    let removed = 0;
    for (const id of this.calls.keys()) {
      if (!next.has(id)) removed += 1;
    }
    this.calls = next;
    if (this.calls.size > MAX_CALLS) {
      const ordered = this.list();
      for (const old of ordered.slice(MAX_CALLS)) this.calls.delete(old.id);
    }
    this.updatedAt = this.now();
    this.save();
    return {
      upserted: this.calls.size,
      removed,
      callsCount: this.calls.size,
      updatedAt: this.updatedAt,
      rejected,
      replaced: true,
    };
  }
}

module.exports = {
  CallStore,
  normalizeCall,
  normalizeRecordedAt,
  DB_VERSION,
  MAX_CALLS,
};
