'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../src/app');
const { pcmToWav } = require('../src/audio');

const ACCESS_KEY = 'call-assistant-test-key-1234';

function tmpDbPath() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'call-assistant-server-'));
  return path.join(dir, 'calls-db.json');
}

function startApp(options = {}) {
  const dbPath = options.dbPath || tmpDbPath();
  const app = createApp({ accessKey: ACCESS_KEY, dbPath, ...options });
  return new Promise((resolve) => {
    app.server.listen(0, '127.0.0.1', () => {
      const { port } = app.server.address();
      resolve({
        base: `http://127.0.0.1:${port}`,
        store: app.store,
        close: () => new Promise((r) => app.server.close(() => r())),
      });
    });
  });
}

async function api(base, method, p, { body, headers, raw } = {}) {
  const init = { method, headers: { ...(headers || {}) } };
  if (raw !== undefined) {
    init.body = raw;
  } else if (body !== undefined) {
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
  return { status: res.status, json, headers: res.headers };
}

const AUTH = { 'x-access-key': ACCESS_KEY };

const CALL_1 = {
  id: 'drive-file-1',
  fileName: '2026-12-22_최강훈과장.m4a',
  recordedAt: '2026-12-22T09:30:00.000Z',
  title: '최강훈 과장 통화',
  participants: ['이병욱', '최강훈'],
  summary: '4월 유럽 출장 일정과 항공편을 논의했다.',
  actionItems: ['항공편 견적 회신'],
  events: [{ title: '유럽 출장 미팅', date: '2027-04-12', time: '10:00', location: '프랑크푸르트' }],
  transcript: [{ speaker: '화자1', text: '4월 10일에 출발하는 항공편을 찾아봐 주세요.' }],
};

const CALL_2 = {
  id: 'drive-file-2',
  fileName: '2026-12-20_가족.m4a',
  recordedAt: '2026-12-20T12:00:00.000Z',
  title: '아내와 통화',
  participants: ['송민경'],
  summary: '주말에 가족과 대관령에 눈 구경을 가기로 했다.',
  actionItems: [],
  events: [{ title: '대관령 나들이', date: '2026-12-26', time: '08:00', location: '대관령' }],
  transcript: [{ speaker: '화자1', text: '토요일 아침에 출발하자.' }],
};

test('GET /health is public and reports the store counters', async () => {
  const srv = await startApp();
  try {
    const res = await api(srv.base, 'GET', '/health');
    assert.equal(res.status, 200);
    assert.deepEqual(res.json, { ok: true, callsCount: 0, updatedAt: 0 });
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
  } finally {
    await srv.close();
  }
});

test('authentication: x-access-key and Bearer are required when ACCESS_KEY is configured', async () => {
  const srv = await startApp();
  try {
    const noKey = await api(srv.base, 'GET', '/calls');
    assert.equal(noKey.status, 401);
    assert.equal(noKey.json.error, 'unauthorized');

    const wrong = await api(srv.base, 'GET', '/calls', { headers: { 'x-access-key': 'wrong-key-123456' } });
    assert.equal(wrong.status, 401);

    const okHeader = await api(srv.base, 'GET', '/calls', { headers: AUTH });
    assert.equal(okHeader.status, 200);

    const okBearer = await api(srv.base, 'GET', '/calls', { headers: { authorization: `Bearer ${ACCESS_KEY}` } });
    assert.equal(okBearer.status, 200);

    const askNoKey = await api(srv.base, 'POST', '/ask', { body: { question: 'hi' } });
    assert.equal(askNoKey.status, 401);
  } finally {
    await srv.close();
  }
});

test('without ACCESS_KEY the protected endpoints are open (local development)', async () => {
  const srv = await startApp({ accessKey: '' });
  try {
    const res = await api(srv.base, 'GET', '/calls');
    assert.equal(res.status, 200);
  } finally {
    await srv.close();
  }
});

test('POST /calls/sync upserts idempotently and GET /calls returns the documented fields', async () => {
  const srv = await startApp();
  try {
    let res = await api(srv.base, 'POST', '/calls/sync', { headers: AUTH, body: [CALL_1, CALL_2] });
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
    assert.equal(res.json.upserted, 2);
    assert.equal(res.json.callsCount, 2);

    // Push the same list again: idempotent.
    res = await api(srv.base, 'POST', '/calls/sync', { headers: AUTH, body: { calls: [CALL_1, CALL_2] } });
    assert.equal(res.status, 200);
    assert.equal(res.json.callsCount, 2);

    // Single call object accepted.
    res = await api(srv.base, 'POST', '/calls/sync', {
      headers: AUTH,
      body: { ...CALL_2, id: 'drive-file-3', title: '세 번째 통화' },
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.callsCount, 3);

    res = await api(srv.base, 'GET', '/calls', { headers: AUTH });
    assert.equal(res.status, 200);
    assert.equal(res.json.calls.length, 3);
    assert.equal(res.json.callsCount, 3);
    assert.ok(res.json.updatedAt > 0);

    const call = res.json.calls.find((c) => c.id === 'drive-file-1');
    assert.deepEqual(Object.keys(call).filter((k) => k !== 'processedAt').sort(), [
      'actionItems',
      'events',
      'fileName',
      'id',
      'participants',
      'recordedAt',
      'summary',
      'title',
      'transcript',
    ]);
    assert.deepEqual(call.events[0], { title: '유럽 출장 미팅', date: '2027-04-12', time: '10:00', location: '프랑크푸르트' });
    assert.deepEqual(call.transcript[0], { speaker: '화자1', text: '4월 10일에 출발하는 항공편을 찾아봐 주세요.' });
    // Newest recordedAt first.
    assert.equal(res.json.calls[0].id, 'drive-file-1');

    const health = await api(srv.base, 'GET', '/health');
    assert.equal(health.json.callsCount, 3);
  } finally {
    await srv.close();
  }
});

test('GET /calls supports optional newest-first pagination', async () => {
  const srv = await startApp();
  try {
    const calls = [
      { ...CALL_1, id: 'p-1', recordedAt: '2026-12-22T00:00:00.000Z' },
      { ...CALL_1, id: 'p-2', recordedAt: '2026-12-21T00:00:00.000Z' },
      { ...CALL_1, id: 'p-3', recordedAt: '2026-12-20T00:00:00.000Z' },
      { ...CALL_1, id: 'p-4', recordedAt: '2026-12-19T00:00:00.000Z' },
    ];
    await api(srv.base, 'POST', '/calls/sync', { headers: AUTH, body: calls });

    const page = await api(srv.base, 'GET', '/calls?offset=1&limit=2', { headers: AUTH });
    assert.equal(page.status, 200);
    assert.deepEqual(page.json.calls.map((c) => c.id), ['p-2', 'p-3']);
    assert.equal(page.json.total, 4);
    assert.equal(page.json.callsCount, 4);
    assert.equal(page.json.offset, 1);
    assert.equal(page.json.limit, 2);
    assert.equal(page.json.hasMore, true);

    const last = await api(srv.base, 'GET', '/calls?offset=3&limit=10', { headers: AUTH });
    assert.deepEqual(last.json.calls.map((c) => c.id), ['p-4']);
    assert.equal(last.json.hasMore, false);

    // No params: the full list, same shape as before.
    const full = await api(srv.base, 'GET', '/calls', { headers: AUTH });
    assert.equal(full.json.calls.length, 4);
    assert.equal(full.json.total, undefined);

    const bad = await api(srv.base, 'GET', '/calls?limit=abc', { headers: AUTH });
    assert.equal(bad.status, 400);
    assert.equal(bad.json.error, 'invalid_limit');
  } finally {
    await srv.close();
  }
});

test('POST /calls/sync accepts payloads larger than 4 MB (full-list resync)', async () => {
  const srv = await startApp();
  try {
    const bigText = '가'.repeat(200_000);
    const bulky = [];
    for (let i = 0; i < 25; i += 1) {
      bulky.push({
        ...CALL_1,
        id: `bulk-${i}`,
        recordedAt: `2026-12-${String((i % 20) + 1).padStart(2, '0')}T00:00:00.000Z`,
        transcript: [{ speaker: '화자1', text: bigText }],
      });
    }
    const raw = JSON.stringify({ calls: bulky });
    assert.ok(Buffer.byteLength(raw) > 4 * 1024 * 1024);
    const res = await api(srv.base, 'POST', '/calls/sync', { headers: { ...AUTH, 'content-type': 'application/json' }, raw });
    assert.equal(res.status, 200);
    assert.equal(res.json.upserted, 25);
    assert.equal(res.json.callsCount, 25);
  } finally {
    await srv.close();
  }
});

test('POST /calls/sync with replace:true mirrors the list and drops missing calls', async () => {
  const srv = await startApp();
  try {
    await api(srv.base, 'POST', '/calls/sync', { headers: AUTH, body: [CALL_1, CALL_2] });
    const res = await api(srv.base, 'POST', '/calls/sync', {
      headers: AUTH,
      body: { replace: true, calls: [{ ...CALL_1, title: '수정된 통화' }] },
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.replaced, true);
    assert.equal(res.json.callsCount, 1);
    assert.equal(res.json.removed, 1);

    const list = await api(srv.base, 'GET', '/calls', { headers: AUTH });
    assert.deepEqual(list.json.calls.map((c) => c.id), ['drive-file-1']);
    assert.equal(list.json.calls[0].title, '수정된 통화');

    // Plain sync stays additive.
    await api(srv.base, 'POST', '/calls/sync', { headers: AUTH, body: [CALL_2] });
    const after = await api(srv.base, 'GET', '/health');
    assert.equal(after.json.callsCount, 2);
  } finally {
    await srv.close();
  }
});

test('POST /calls/sync rejects bodies that contain no call at all', async () => {
  const srv = await startApp();
  try {
    const res = await api(srv.base, 'POST', '/calls/sync', { headers: AUTH, body: [{ foo: 'bar' }] });
    assert.equal(res.status, 400);
    assert.equal(res.json.error, 'invalid_calls');
  } finally {
    await srv.close();
  }
});

test('store survives a server restart via the db file', async () => {
  const dbPath = tmpDbPath();
  const first = await startApp({ dbPath });
  await api(first.base, 'POST', '/calls/sync', { headers: AUTH, body: [CALL_1] });
  await first.close();

  const second = await startApp({ dbPath });
  try {
    const res = await api(second.base, 'GET', '/health');
    assert.equal(res.json.callsCount, 1);
    const calls = await api(second.base, 'GET', '/calls', { headers: AUTH });
    assert.equal(calls.json.calls[0].title, '최강훈 과장 통화');
  } finally {
    await second.close();
  }
});

test('POST /ask without GEMINI_API_KEY answers with the keyword fallback', async () => {
  const srv = await startApp();
  try {
    await api(srv.base, 'POST', '/calls/sync', { headers: AUTH, body: [CALL_1, CALL_2] });
    const res = await api(srv.base, 'POST', '/ask', { headers: AUTH, body: { question: '항공편 언제 출발해?' } });
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
    assert.equal(res.json.source, 'fallback');
    assert.equal(res.json.question, '항공편 언제 출발해?');
    assert.match(res.json.answer, /최강훈 과장 통화/);
    assert.deepEqual(res.json.usedCalls, ['drive-file-1']);

    const bad = await api(srv.base, 'POST', '/ask', { headers: AUTH, body: { question: '  ' } });
    assert.equal(bad.status, 400);
    assert.equal(bad.json.error, 'question_required');
  } finally {
    await srv.close();
  }
});

test('POST /ask uses Gemini when GEMINI_API_KEY is set and falls back on failure', async () => {
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push({ url, init });
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ candidates: [{ content: { parts: [{ text: 'Gemini 답변입니다.' }] } }] }),
    };
  };
  const srv = await startApp({ geminiApiKey: 'gemini-test-key', fetchImpl });
  try {
    await api(srv.base, 'POST', '/calls/sync', { headers: AUTH, body: [CALL_1] });
    const res = await api(srv.base, 'POST', '/ask', { headers: AUTH, body: { question: '항공편은?' } });
    assert.equal(res.status, 200);
    assert.equal(res.json.source, 'gemini');
    assert.equal(res.json.answer, 'Gemini 답변입니다.');
    assert.equal(res.json.model, 'gemini-3.5-flash-lite');
    assert.equal(seen.length, 1);
    assert.match(seen[0].url, /gemini-3\.5-flash-lite:generateContent/);
    assert.equal(seen[0].init.headers['x-goog-api-key'], 'gemini-test-key');
  } finally {
    await srv.close();
  }

  const failing = await startApp({
    geminiApiKey: 'gemini-test-key',
    fetchImpl: async () => ({ ok: false, status: 503, text: async () => '{"error":{"message":"busy"}}' }),
  });
  try {
    await api(failing.base, 'POST', '/calls/sync', { headers: AUTH, body: [CALL_1] });
    const res = await api(failing.base, 'POST', '/ask', { headers: AUTH, body: { question: '항공편은?' } });
    assert.equal(res.status, 200);
    assert.equal(res.json.source, 'fallback');
    assert.match(res.json.warning, /Gemini 호출 실패/);
    assert.match(res.json.answer, /최강훈 과장 통화/);
  } finally {
    await failing.close();
  }
});

test('POST /ask-audio without GEMINI_API_KEY returns a guidance message', async () => {
  const srv = await startApp();
  try {
    const wav = pcmToWav(Buffer.alloc(1000));
    const res = await api(srv.base, 'POST', '/ask-audio', {
      headers: AUTH,
      body: { audioBase64: wav.toString('base64'), mimeType: 'audio/wav' },
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.source, 'unavailable');
    assert.match(res.json.answer, /GEMINI_API_KEY/);
    assert.equal(res.json.question, '');

    // Raw PCM binary path
    const raw = await api(srv.base, 'POST', '/ask-audio', {
      headers: { ...AUTH, 'content-type': 'audio/pcm; rate=16000' },
      raw: Buffer.alloc(4000, 1),
    });
    assert.equal(raw.status, 200);
    assert.equal(raw.json.source, 'unavailable');
  } finally {
    await srv.close();
  }
});

test('POST /ask-audio sends audio inline to Gemini and returns {question, answer}', async () => {
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push({ url, init });
    return {
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          candidates: [
            { content: { parts: [{ text: '{"question":"항공편 언제 출발해?","answer":"4월 10일 출발 예정입니다."}' }] } },
          ],
        }),
    };
  };
  const srv = await startApp({ geminiApiKey: 'gemini-test-key', fetchImpl });
  try {
    await api(srv.base, 'POST', '/calls/sync', { headers: AUTH, body: [CALL_1] });

    // 1) JSON base64 WAV
    const wav = pcmToWav(Buffer.alloc(640, 2));
    let res = await api(srv.base, 'POST', '/ask-audio', {
      headers: AUTH,
      body: { audioBase64: wav.toString('base64'), mimeType: 'audio/wav' },
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.source, 'gemini');
    assert.equal(res.json.question, '항공편 언제 출발해?');
    assert.equal(res.json.answer, '4월 10일 출발 예정입니다.');
    let body = JSON.parse(seen[0].init.body);
    assert.equal(body.contents[0].parts[1].inline_data.mime_type, 'audio/wav');
    assert.equal(body.contents[0].parts[1].inline_data.data, wav.toString('base64'));
    assert.match(body.contents[0].parts[0].text, /최강훈 과장 통화/);

    // 2) Raw PCM binary gets wrapped in a WAV header
    res = await api(srv.base, 'POST', '/ask-audio', {
      headers: { ...AUTH, 'content-type': 'audio/pcm; rate=16000' },
      raw: Buffer.alloc(3200, 3),
    });
    assert.equal(res.status, 200);
    body = JSON.parse(seen[1].init.body);
    assert.equal(body.contents[0].parts[1].inline_data.mime_type, 'audio/wav');
    const decoded = Buffer.from(body.contents[0].parts[1].inline_data.data, 'base64');
    assert.equal(decoded.toString('ascii', 0, 4), 'RIFF');
    assert.equal(decoded.length, 44 + 3200);

    // 3) Raw WebM stays WebM
    res = await api(srv.base, 'POST', '/ask-audio', {
      headers: { ...AUTH, 'content-type': 'audio/webm' },
      raw: Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 9, 9, 9]),
    });
    assert.equal(res.status, 200);
    body = JSON.parse(seen[2].init.body);
    assert.equal(body.contents[0].parts[1].inline_data.mime_type, 'audio/webm');
  } finally {
    await srv.close();
  }
});

test('POST /ask-audio rejects invalid audio and reports Gemini errors gracefully', async () => {
  const srv = await startApp({ geminiApiKey: 'k' });
  try {
    let res = await api(srv.base, 'POST', '/ask-audio', { headers: AUTH, body: { audioBase64: '!!!not-audio' } });
    assert.equal(res.status, 400);
    assert.equal(res.json.error, 'invalid_audio');

    res = await api(srv.base, 'POST', '/ask-audio', { headers: { ...AUTH, 'content-type': 'audio/wav' }, raw: Buffer.alloc(0) });
    assert.equal(res.status, 400);
  } finally {
    await srv.close();
  }

  const failing = await startApp({
    geminiApiKey: 'k',
    fetchImpl: async () => ({ ok: false, status: 500, text: async () => 'boom' }),
  });
  try {
    const wav = pcmToWav(Buffer.alloc(320));
    const res = await api(failing.base, 'POST', '/ask-audio', {
      headers: AUTH,
      body: { audioBase64: wav.toString('base64'), mimeType: 'audio/wav' },
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.source, 'error');
    assert.match(res.json.answer, /처리하지 못했습니다/);
  } finally {
    await failing.close();
  }
});

test('routing: 404 unknown path, 405 wrong method, OPTIONS preflight, 413 too large', async () => {
  const srv = await startApp();
  try {
    assert.equal((await api(srv.base, 'GET', '/nope')).status, 404);
    assert.equal((await api(srv.base, 'GET', '/ask', { headers: AUTH })).status, 405);
    assert.equal((await api(srv.base, 'POST', '/calls', { headers: AUTH, body: {} })).status, 405);

    const pre = await fetch(`${srv.base}/calls`, { method: 'OPTIONS' });
    assert.equal(pre.status, 204);
    assert.equal(pre.headers.get('access-control-allow-origin'), '*');
    assert.match(pre.headers.get('access-control-allow-headers'), /x-access-key/);

    const big = { question: 'x'.repeat(4 * 1024 * 1024 + 1024) };
    const res = await api(srv.base, 'POST', '/ask', { headers: AUTH, body: big });
    assert.equal(res.status, 413);
    assert.equal(res.json.error, 'payload_too_large');
  } finally {
    await srv.close();
  }
});
