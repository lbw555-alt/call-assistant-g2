'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { CallStore, normalizeCall, MAX_CALLS } = require('../src/store');

function tmpDb(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'call-assistant-store-'));
  return path.join(dir, name || 'calls-db.json');
}

const SAMPLE = {
  id: 'drive-file-1',
  fileName: '2026-12-22_최강훈과장.m4a',
  recordedAt: '2026-12-22T09:30:00.000Z',
  title: '최강훈 과장 통화',
  participants: ['이병욱', '최강훈'],
  summary: '4월 유럽 출장 일정과 항공편을 논의했다.',
  actionItems: ['항공편 견적 회신', '비자 확인'],
  events: [{ title: '유럽 출장 미팅', date: '2027-04-12', time: '10:00', location: '프랑크푸르트' }],
  transcript: [
    { speaker: '화자1', text: '4월 10일에 출발하는 걸로 잡을게요.' },
    { speaker: '화자2', text: '네, 항공권은 제가 확인해 보겠습니다.' },
  ],
};

test('normalizeCall: keeps the documented call shape and trims defaults', () => {
  const call = normalizeCall(SAMPLE);
  assert.equal(call.id, 'drive-file-1');
  assert.equal(call.fileName, SAMPLE.fileName);
  assert.equal(call.recordedAt, '2026-12-22T09:30:00.000Z');
  assert.equal(call.title, '최강훈 과장 통화');
  assert.deepEqual(call.participants, ['이병욱', '최강훈']);
  assert.equal(call.summary, SAMPLE.summary);
  assert.deepEqual(call.actionItems, ['항공편 견적 회신', '비자 확인']);
  assert.deepEqual(call.events, [{ title: '유럽 출장 미팅', date: '2027-04-12', time: '10:00', location: '프랑크푸르트' }]);
  assert.equal(call.transcript.length, 2);
  assert.equal(call.transcript[0].speaker, '화자1');
});

test('normalizeCall: derives a stable id from fileName when id is missing', () => {
  const a = normalizeCall({ fileName: 'call-01.wav', title: '통화' });
  const b = normalizeCall({ fileName: 'call-01.wav', title: '다른 제목' });
  assert.ok(a.id.startsWith('file_'));
  assert.equal(a.id, b.id);
  assert.equal(a.title, '통화');
  assert.deepEqual(a.participants, []);
  assert.deepEqual(a.actionItems, []);
  assert.deepEqual(a.events, []);
  assert.deepEqual(a.transcript, []);
  assert.equal(normalizeCall({}), null);
  assert.equal(normalizeCall(null), null);
  assert.equal(normalizeCall({ foo: 'bar' }), null);
});

test('normalizeCall: drops malformed events and transcript lines, accepts numeric recordedAt', () => {
  const call = normalizeCall({
    id: 'x',
    recordedAt: 1766390400000,
    events: [{ title: '', date: '', time: '', location: '' }, null, { title: '미팅', date: '2027-01-05' }],
    transcript: [{ speaker: '화자1' }, { text: '' }, { text: '안녕하세요' }, 'bad'],
    actionItems: ['', '  할 일  ', 42],
  });
  assert.equal(call.recordedAt, new Date(1766390400000).toISOString());
  assert.deepEqual(call.events, [{ title: '미팅', date: '2027-01-05', time: '', location: '' }]);
  assert.deepEqual(call.transcript, [{ speaker: '화자', text: '안녕하세요' }]);
  assert.deepEqual(call.actionItems, ['할 일', '42']);
});

test('upsertMany: array, {calls}, {call} and single object are all accepted and idempotent', () => {
  const store = new CallStore({ dbPath: tmpDb(), now: () => 1_000 });
  let res = store.upsertMany([SAMPLE]);
  assert.equal(res.upserted, 1);
  assert.equal(res.callsCount, 1);

  // Same id again: replaces, does not duplicate.
  res = store.upsertMany({ calls: [{ ...SAMPLE, summary: '수정된 요약' }] });
  assert.equal(res.callsCount, 1);
  assert.equal(store.get('drive-file-1').summary, '수정된 요약');
  assert.equal(store.updatedAt, 1_000);

  res = store.upsertMany({ call: { ...SAMPLE, id: 'drive-file-2', title: '두 번째' } });
  assert.equal(res.callsCount, 2);
  res = store.upsertMany({ ...SAMPLE, id: 'drive-file-3' });
  assert.equal(res.callsCount, 3);

  store.upsertMany([{ foo: 'no id' }]);
  assert.equal(store.count(), 3);
});

test('list: newest recordedAt first', () => {
  const store = new CallStore({ dbPath: tmpDb(), now: () => 1 });
  store.upsertMany([
    { ...SAMPLE, id: 'old', recordedAt: '2026-12-01T00:00:00.000Z' },
    { ...SAMPLE, id: 'new', recordedAt: '2026-12-22T00:00:00.000Z' },
    { ...SAMPLE, id: 'mid', recordedAt: '2026-12-10T00:00:00.000Z' },
  ]);
  assert.deepEqual(store.list().map((c) => c.id), ['new', 'mid', 'old']);
});

test('replaceMany: mirror exactly and report removed count', () => {
  const store = new CallStore({ dbPath: '', now: () => 7 });
  store.upsertMany([
    { ...SAMPLE, id: 'a' },
    { ...SAMPLE, id: 'b' },
    { ...SAMPLE, id: 'c' },
  ]);
  const res = store.replaceMany([{ ...SAMPLE, id: 'b', title: '남은 통화' }, { ...SAMPLE, id: 'd' }]);
  assert.equal(res.replaced, true);
  assert.equal(res.callsCount, 2);
  assert.equal(res.removed, 2);
  assert.deepEqual(store.list().map((c) => c.id).sort(), ['b', 'd']);
  assert.equal(store.get('b').title, '남은 통화');
});

test('persistence: a new store instance reads the saved db back', () => {
  const dbPath = tmpDb();
  const first = new CallStore({ dbPath, now: () => 5_000 });
  first.upsertMany([SAMPLE]);
  assert.ok(fs.existsSync(dbPath));

  const second = new CallStore({ dbPath });
  assert.equal(second.count(), 1);
  assert.equal(second.updatedAt, 5_000);
  assert.equal(second.get('drive-file-1').summary, SAMPLE.summary);
  assert.equal(second.list()[0].transcript.length, 2);
});

test('MAX_CALLS is 5000 and the cap drops the oldest records first', () => {
  assert.equal(MAX_CALLS, 5000);
  const store = new CallStore({ dbPath: '', now: () => 1 });
  const items = [];
  for (let i = 0; i < 5003; i += 1) {
    const day = new Date(Date.UTC(2026, 0, 1) + i * 60_000).toISOString();
    items.push({ id: `c-${i}`, fileName: `${i}.m4a`, recordedAt: day, title: `통화 ${i}` });
  }
  const res = store.upsertMany(items);
  assert.equal(res.callsCount, 5000);
  assert.equal(store.count(), 5000);
  assert.equal(store.get('c-0'), null);
  assert.equal(store.get('c-2'), null);
  assert.ok(store.get('c-3'));
  assert.ok(store.get('c-5002'));
});

test('persistence: a corrupted db file falls back to an empty store without throwing', () => {
  const dbPath = tmpDb('broken.json');
  fs.writeFileSync(dbPath, '{not-json', 'utf8');
  const store = new CallStore({ dbPath });
  assert.equal(store.count(), 0);
  assert.equal(store.updatedAt, 0);
  store.upsertMany([SAMPLE]);
  assert.equal(store.count(), 1);
  const reloaded = new CallStore({ dbPath });
  assert.equal(reloaded.count(), 1);
});
