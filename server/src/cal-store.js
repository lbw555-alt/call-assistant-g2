'use strict';

/**
 * Calendar Tasks G2 store.
 *
 * Keeps the calendar events synced from Google Calendar and the Google Tasks
 * list (quadrant = number of '!' in the task notes) in one JSON file so the
 * free Render container survives restarts while it stays up.
 *
 * The glasses never call Google directly: they read GET /cal/state and queue
 * POST /cal/tasks/action. Every task action is applied to the local state at
 * once (so the glasses see the result immediately) and appended to an actions
 * queue that sync_google.py drains into Google Tasks (`gog tasks done/update/delete`).
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const DB_VERSION = 1;
const MAX_EVENTS = 2000;
const MAX_TASKS = 2000;
const MAX_ACTIONS = 500;
const KST_OFFSET_MS = 9 * 60 * 60 * 1000;

const QUADRANTS = ['execute', 'plan', 'delegate', 'eliminate'];
// 실행 = !!!, 계획 = !!, 위임 = !, 제거 = no '!'
const QUADRANT_BANGS = { execute: 3, plan: 2, delegate: 1, eliminate: 0 };

function str(value, max = 0) {
  if (typeof value === 'number' && Number.isFinite(value)) value = String(value);
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (max && trimmed.length > max) return trimmed.slice(0, max);
  return trimmed;
}

function singleLine(value, max = 0) {
  return str(value, max).replace(/\s+/g, ' ').trim();
}

function httpError(status, code) {
  const err = new Error(code);
  err.status = status;
  err.code = code;
  return err;
}

// --------------------------------------------------------------------------- quadrant rules

function countBangs(notes) {
  if (typeof notes !== 'string') return 0;
  let n = 0;
  for (const ch of notes) if (ch === '!') n += 1;
  return n;
}

/** Quadrant from the number of '!' characters in the task notes. */
function classifyQuadrant(notes) {
  const n = countBangs(notes);
  if (n >= 3) return 'execute';
  if (n === 2) return 'plan';
  if (n === 1) return 'delegate';
  return 'eliminate';
}

/**
 * Rewrite the notes so the task lands in `quadrant`: the leading marker becomes
 * exactly 0..3 '!' characters (0 = no prefix) and existing '!' characters are
 * removed so the classification stays exact.
 */
function applyQuadrantToNotes(notes, quadrant) {
  if (!QUADRANTS.includes(quadrant)) throw httpError(400, 'invalid_quadrant');
  const bangs = QUADRANT_BANGS[quadrant];
  const rest = (typeof notes === 'string' ? notes : '').replace(/!/g, '').trim();
  if (bangs === 0) return rest;
  const prefix = '!'.repeat(bangs);
  return rest ? `${prefix} ${rest}` : prefix;
}

// --------------------------------------------------------------------------- normalization

function toKstIso(ms) {
  const iso = new Date(ms + KST_OFFSET_MS).toISOString();
  return `${iso.slice(0, 19)}+09:00`;
}

function dateOnly(value) {
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(typeof value === 'string' ? value.trim() : '');
  return m ? m[1] : '';
}

function startEndStrings(raw) {
  let s = raw.start ?? raw.startDateTime ?? raw.date ?? raw.startDate;
  let e = raw.end ?? raw.endDateTime ?? raw.endDate;
  if (s && typeof s === 'object') s = s.dateTime ?? s.date;
  if (e && typeof e === 'object') e = e.dateTime ?? e.date;
  return { s: typeof s === 'string' ? s.trim() : '', e: typeof e === 'string' ? e.trim() : '' };
}

/**
 * Normalize a calendar event. Timed events are stored as KST wall-clock ISO
 * strings (`YYYY-MM-DDTHH:mm:ss+09:00`), all-day events as `YYYY-MM-DD` with an
 * exclusive end date like Google Calendar.
 */
function normalizeEvent(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const account = str(raw.account, 120);
  const calendarId = str(raw.calendarId ?? raw.calendarID, 200);
  const title = singleLine(raw.title ?? raw.summary, 200) || '(제목 없음)';
  const location = singleLine(raw.location, 200);
  const { s, e } = startEndStrings(raw);
  const allDay = raw.allDay === true || /^\d{4}-\d{2}-\d{2}$/.test(s);

  let start = '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    start = s;
  } else if (s) {
    const ms = Date.parse(s);
    if (Number.isFinite(ms)) start = allDay ? toKstIso(ms).slice(0, 10) : toKstIso(ms);
  }
  if (!start) return null;

  let end = '';
  if (allDay) {
    end = dateOnly(e) || start;
  } else if (e) {
    const ms = Date.parse(e);
    if (Number.isFinite(ms)) end = toKstIso(ms);
  }

  let id = str(raw.id, 300);
  if (!id) {
    id =
      'evt_' +
      crypto.createHash('sha1').update(`${account}|${calendarId}|${title}|${start}`, 'utf8').digest('hex').slice(0, 16);
  }
  return { id, account, calendarId, title, start, end, allDay, location };
}

function normalizeTask(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = str(raw.id ?? raw.taskId, 300);
  if (!id) return null;
  return {
    id,
    listId: str(raw.listId, 300),
    account: str(raw.account, 120),
    listTitle: singleLine(raw.listTitle, 120),
    title: singleLine(raw.title, 300) || '(제목 없음)',
    notes: str(raw.notes, 4000),
    due: dateOnly(raw.due),
    status: raw.status === 'completed' ? 'completed' : 'needsAction',
    updated: str(raw.updated, 64),
  };
}

function taskWithQuadrant(task) {
  return { ...task, quadrant: classifyQuadrant(task.notes) };
}

function normalizeActionRecord(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = str(raw.id, 100);
  const taskId = str(raw.taskId, 300);
  const type = str(raw.type, 40);
  if (!id || !taskId || !['complete', 'move', 'delete'].includes(type)) return null;
  const status = ['pending', 'applied', 'failed'].includes(raw.status) ? raw.status : 'pending';
  const record = {
    id,
    taskId,
    listId: str(raw.listId, 300),
    account: str(raw.account, 120),
    title: singleLine(raw.title, 300),
    type,
    createdAt: str(raw.createdAt, 64),
    status,
  };
  if (type === 'move') {
    record.quadrant = str(raw.quadrant, 40);
    record.notes = str(raw.notes, 4000);
  }
  if (raw.appliedAt) record.appliedAt = str(raw.appliedAt, 64);
  if (raw.error) record.error = str(raw.error, 500);
  return record;
}

// --------------------------------------------------------------------------- store

class CalStore {
  constructor(options = {}) {
    this.dbPath = options.dbPath === undefined ? '/tmp/cal-db.json' : options.dbPath;
    this.now = options.now || Date.now;
    this.state = { version: DB_VERSION, updatedAt: 0, syncedAt: 0, events: [], tasks: [], actions: [] };
    this.load();
  }

  isoNow() {
    return new Date(this.now()).toISOString();
  }

  load() {
    if (!this.dbPath) return;
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(this.dbPath, 'utf8'));
    } catch (err) {
      if (err && err.code !== 'ENOENT') {
        console.warn('[calendar-tasks-g2] store load failed:', err && err.message ? err.message : err);
      }
      return;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;

    const events = [];
    for (const raw of Array.isArray(parsed.events) ? parsed.events : []) {
      const ev = normalizeEvent(raw);
      if (ev) events.push(ev);
    }
    const tasks = [];
    for (const raw of Array.isArray(parsed.tasks) ? parsed.tasks : []) {
      const t = normalizeTask(raw);
      if (t) tasks.push(t);
    }
    const actions = [];
    for (const raw of Array.isArray(parsed.actions) ? parsed.actions : []) {
      const a = normalizeActionRecord(raw);
      if (a) actions.push(a);
    }
    this.state = {
      version: DB_VERSION,
      updatedAt: Number.isFinite(parsed.updatedAt) ? parsed.updatedAt : 0,
      syncedAt: Number.isFinite(parsed.syncedAt) ? parsed.syncedAt : 0,
      events: events.slice(0, MAX_EVENTS),
      tasks: tasks.slice(0, MAX_TASKS),
      actions: actions.slice(-MAX_ACTIONS),
    };
  }

  save() {
    if (!this.dbPath) return false;
    try {
      fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
      const tmp = `${this.dbPath}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.state), 'utf8');
      fs.renameSync(tmp, this.dbPath);
      return true;
    } catch (err) {
      console.warn('[calendar-tasks-g2] store save failed:', err && err.message ? err.message : err);
      return false;
    }
  }

  snapshot() {
    return {
      updatedAt: this.state.updatedAt,
      syncedAt: this.state.syncedAt,
      events: this.state.events.map((e) => ({ ...e })),
      tasks: this.state.tasks.map((t) => ({ ...t })),
      actions: this.state.actions.map((a) => ({ ...a })),
    };
  }

  counts() {
    const active = this.state.tasks.filter((t) => t.status !== 'completed');
    const quadrants = { execute: 0, plan: 0, delegate: 0, eliminate: 0 };
    for (const t of active) quadrants[classifyQuadrant(t.notes)] += 1;
    return { eventsCount: this.state.events.length, tasksCount: active.length, quadrants };
  }

  parseSyncedAt(value) {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
    if (typeof value === 'string') {
      const ms = Date.parse(value);
      if (Number.isFinite(ms)) return ms;
    }
    return 0;
  }

  collectEvents(rawList) {
    const events = [];
    const indexById = new Map();
    let rejected = 0;
    for (const raw of Array.isArray(rawList) ? rawList : []) {
      if (events.length >= MAX_EVENTS) break;
      const ev = normalizeEvent(raw);
      if (!ev) {
        rejected += 1;
        continue;
      }
      if (indexById.has(ev.id)) events[indexById.get(ev.id)] = ev;
      else {
        indexById.set(ev.id, events.length);
        events.push(ev);
      }
    }
    return { events, rejected };
  }

  collectTasks(rawList) {
    const tasks = [];
    const indexById = new Map();
    let rejected = 0;
    for (const raw of Array.isArray(rawList) ? rawList : []) {
      if (tasks.length >= MAX_TASKS) break;
      const t = normalizeTask(raw);
      if (!t) {
        rejected += 1;
        continue;
      }
      if (indexById.has(t.id)) tasks[indexById.get(t.id)] = t;
      else {
        indexById.set(t.id, tasks.length);
        tasks.push(t);
      }
    }
    return { tasks, rejected };
  }

  /** Mirror sync: replace the stored events and tasks with the pushed lists. */
  replaceState(payload = {}) {
    const { events, rejected: rejectedEvents } = this.collectEvents(payload.events);
    const { tasks, rejected: rejectedTasks } = this.collectTasks(payload.tasks);
    const ts = this.now();
    this.state.events = events;
    this.state.tasks = tasks;
    this.state.updatedAt = ts;
    this.state.syncedAt = this.parseSyncedAt(payload.syncedAt) || ts;
    this.save();
    return {
      replaced: true,
      eventsCount: events.length,
      tasksCount: tasks.filter((t) => t.status !== 'completed').length,
      rejectedEvents,
      rejectedTasks,
      updatedAt: this.state.updatedAt,
      syncedAt: this.state.syncedAt,
    };
  }

  /** Incremental sync: merge incoming events and tasks by id. */
  upsertState(payload = {}) {
    const { events: incomingEvents, rejected: rejectedEvents } = this.collectEvents(payload.events);
    const { tasks: incomingTasks, rejected: rejectedTasks } = this.collectTasks(payload.tasks);
    const eventIndex = new Map(this.state.events.map((e, i) => [e.id, i]));
    for (const ev of incomingEvents) {
      if (eventIndex.has(ev.id)) this.state.events[eventIndex.get(ev.id)] = ev;
      else {
        eventIndex.set(ev.id, this.state.events.length);
        this.state.events.push(ev);
      }
    }
    const taskIndex = new Map(this.state.tasks.map((t, i) => [t.id, i]));
    for (const t of incomingTasks) {
      if (taskIndex.has(t.id)) this.state.tasks[taskIndex.get(t.id)] = t;
      else {
        taskIndex.set(t.id, this.state.tasks.length);
        this.state.tasks.push(t);
      }
    }
    if (this.state.events.length > MAX_EVENTS) this.state.events = this.state.events.slice(0, MAX_EVENTS);
    if (this.state.tasks.length > MAX_TASKS) this.state.tasks = this.state.tasks.slice(0, MAX_TASKS);
    const ts = this.now();
    this.state.updatedAt = ts;
    this.state.syncedAt = this.parseSyncedAt(payload.syncedAt) || ts;
    this.save();
    return {
      replaced: false,
      upsertedEvents: incomingEvents.length,
      upsertedTasks: incomingTasks.length,
      eventsCount: this.state.events.length,
      tasksCount: this.state.tasks.filter((t) => t.status !== 'completed').length,
      rejectedEvents,
      rejectedTasks,
      updatedAt: this.state.updatedAt,
      syncedAt: this.state.syncedAt,
    };
  }

  /**
   * Apply a glasses action (complete / move / delete) to the local state and
   * queue it for the next sync_google.py run.
   */
  applyTaskAction(payload = {}) {
    const id = str(payload.id ?? payload.taskId, 300);
    const type = str(payload.action ?? payload.type, 40).toLowerCase();
    if (!id) throw httpError(400, 'task_id_required');
    if (!['complete', 'move', 'delete'].includes(type)) throw httpError(400, 'unknown_action');

    const idx = this.state.tasks.findIndex((t) => t.id === id && t.status !== 'completed');
    if (idx === -1) throw httpError(404, 'task_not_found');
    const task = this.state.tasks[idx];

    let targetQuadrant = null;
    let updatedTask = null;
    if (type === 'move') {
      targetQuadrant = str(payload.quadrant, 40).toLowerCase();
      if (!QUADRANTS.includes(targetQuadrant)) throw httpError(400, 'invalid_quadrant');
      task.notes = applyQuadrantToNotes(task.notes, targetQuadrant);
      updatedTask = taskWithQuadrant(task);
    } else if (type === 'complete') {
      task.status = 'completed';
      task.completedAt = this.isoNow();
      updatedTask = taskWithQuadrant(task);
    } else {
      this.state.tasks.splice(idx, 1);
    }

    const record = {
      id: 'act_' + crypto.randomBytes(6).toString('hex'),
      taskId: task.id,
      listId: task.listId,
      account: task.account,
      title: task.title,
      type,
      createdAt: this.isoNow(),
      status: 'pending',
    };
    if (type === 'move') {
      record.quadrant = targetQuadrant;
      record.notes = task.notes;
    }
    this.state.actions.push(record);
    while (this.state.actions.length > MAX_ACTIONS) {
      const finished = this.state.actions.findIndex((a) => a.status !== 'pending');
      this.state.actions.splice(finished === -1 ? 0 : finished, 1);
    }

    this.state.updatedAt = this.now();
    this.save();
    return { action: { ...record }, task: updatedTask };
  }

  getActions(status = 'pending') {
    return this.state.actions
      .filter((a) => status === 'all' || a.status === status)
      .map((a) => ({ ...a }));
  }

  ackActions(payload = {}) {
    const ids = Array.isArray(payload.ids) ? payload.ids.filter((v) => typeof v === 'string' && v.trim()) : [];
    const status = str(payload.status, 20).toLowerCase();
    if (ids.length === 0) throw httpError(400, 'ids_required');
    if (status !== 'applied' && status !== 'failed') throw httpError(400, 'invalid_status');
    const error = str(payload.error, 500);
    const at = this.isoNow();
    let updated = 0;
    for (const a of this.state.actions) {
      if (a.status === 'pending' && ids.includes(a.id)) {
        a.status = status;
        a.appliedAt = at;
        if (status === 'failed') a.error = error || 'sync_failed';
        updated += 1;
      }
    }
    if (updated > 0) this.save();
    return { updated, pending: this.state.actions.filter((a) => a.status === 'pending').length };
  }
}

module.exports = {
  CalStore,
  DB_VERSION,
  MAX_ACTIONS,
  MAX_EVENTS,
  MAX_TASKS,
  QUADRANTS,
  QUADRANT_BANGS,
  applyQuadrantToNotes,
  classifyQuadrant,
  countBangs,
  normalizeActionRecord,
  normalizeEvent,
  normalizeTask,
  taskWithQuadrant,
};
