'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../src/app');
const { DcastStore, MAX_QUESTION_CHARS } = require('../src/dcast-routes');

const ACCESS_KEY = 'call-assistant-test-key-1234';
const AUTH = { 'x-access-key': ACCESS_KEY };

function tmpPath(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'call-assistant-dcast-'));
  return path.join(dir, name);
}

function makeFakeGemini(answered = '아이폰이 좋아요') {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init, body: JSON.parse(init.body) });
    return {
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: answered }] } }],
        }),
    };
  };
  fetchImpl.calls = calls;
  return fetchImpl;
}

function startApp(options = {}) {
  const app = createApp({
    accessKey: ACCESS_KEY,
    dbPath: tmpPath('calls-db.json'),
    portfolioDbPath: tmpPath('portfolio-db.json'),
    calDbPath: tmpPath('cal-db.json'),
    g2ControlDbPath: tmpPath('g2-control.json'),
    dcastDbPath: tmpPath('dcast-db.json'),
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

test('dcast routes require the relay access key', async () => {
  const { base, close } = await startApp();
  try {
    assert.equal((await api(base, 'GET', '/dcast/state')).status, 401);
    assert.equal((await api(base, 'POST', '/dcast/ask', { body: { text: 'hi' } })).status, 401);
    assert.equal((await api(base, 'GET', '/dcast/pending')).status, 401);
    assert.equal((await api(base, 'POST', '/dcast/messages', { body: { text: 'hi' } })).status, 401);
    // Bearer auth also works
    const bearer = await api(base, 'GET', '/dcast/state', { headers: { authorization: `Bearer ${ACCESS_KEY}` } });
    assert.equal(bearer.status, 200);
    assert.equal(bearer.json.ok, true);
    assert.equal(bearer.json.activeQuestionId, null);
  } finally {
    await close();
  }
});

test('ask -> pending(pop) -> messages(answer, conclusion) -> state round trip', async () => {
  const { base, close } = await startApp();
  try {
    const asked = await api(base, 'POST', '/dcast/ask', {
      body: { text: '오늘 점심 뭐 먹지?', source: 'glasses-voice' },
      headers: AUTH,
    });
    assert.equal(asked.status, 200);
    assert.equal(asked.json.ok, true);
    assert.equal(asked.json.questionId, 'q-1');
    assert.equal(asked.json.question.status, 'pending');
    assert.equal(asked.json.question.source, 'glasses-voice');

    // Pending returns the question and pop=1 marks it delivered (only once)
    const popped = await api(base, 'GET', '/dcast/pending?pop=1&limit=5', { headers: AUTH });
    assert.equal(popped.status, 200);
    assert.equal(popped.json.count, 1);
    assert.equal(popped.json.questions[0].text, '오늘 점심 뭐 먹지?');
    const again = await api(base, 'GET', '/dcast/pending?pop=1', { headers: AUTH });
    assert.equal(again.json.count, 0);

    // Second question stays pending until popped
    const asked2 = await api(base, 'POST', '/dcast/ask', { body: { question: '두 번째 질문' }, headers: AUTH });
    assert.equal(asked2.json.questionId, 'q-2');
    const pending2 = await api(base, 'GET', '/dcast/pending', { headers: AUTH });
    assert.equal(pending2.json.count, 1);
    assert.equal(pending2.json.questions[0].id, 'q-2');
    // without pop it remains pending
    const ack = await api(base, 'POST', '/dcast/pending/ack', { body: { ids: ['q-2'] }, headers: AUTH });
    assert.deepEqual(ack.json.acked, ['q-2']);
    assert.equal((await api(base, 'GET', '/dcast/pending', { headers: AUTH })).json.count, 0);

    // D-Cast uploads an AI answer + leader conclusion for q-1
    const a1 = await api(base, 'POST', '/dcast/messages', {
      body: { questionId: 'q-1', agentId: 'chatgpt', agentName: 'ChatGPT', kind: 'answer', text: '김치찌개 어때요?' },
      headers: AUTH,
    });
    assert.equal(a1.status, 200);
    assert.equal(a1.json.accepted, 1);
    assert.equal(a1.json.questionId, 'q-1');
    assert.equal(a1.json.question.status, 'working');

    const concl = await api(base, 'POST', '/dcast/messages', {
      body: { questionId: 'q-1', agentId: 'duet', agentName: 'Claude Duet', kind: 'conclusion', text: '📋 정리\n김치찌개 추천' },
      headers: AUTH,
    });
    assert.equal(concl.json.question.status, 'done');
    assert.equal(concl.json.question.conclusion, '📋 정리\n김치찌개 추천');

    const state = await api(base, 'GET', '/dcast/state?limit=5', { headers: AUTH });
    assert.equal(state.status, 200);
    assert.equal(state.json.activeQuestionId, 'q-2');
    assert.equal(state.json.count, 2);
    const q1 = state.json.questions.find((q) => q.id === 'q-1');
    assert.equal(q1.status, 'done');
    assert.equal(q1.answers.length, 1);
    assert.equal(q1.answers[0].agentName, 'ChatGPT');
    assert.equal(q1.answers[0].text, '김치찌개 어때요?');
    assert.equal(q1.conclusion, '📋 정리\n김치찌개 추천');
  } finally {
    await close();
  }
});

test('messages: same agent answer is replaced, append adds continuation, notices update status', async () => {
  const { base, close } = await startApp();
  try {
    await api(base, 'POST', '/dcast/ask', { body: { text: '주말에 뭐 하지' }, headers: AUTH });
    await api(base, 'POST', '/dcast/messages', {
      body: { questionId: 'q-1', agentId: 'gemini', agentName: 'Gemini', text: '첫 답' },
      headers: AUTH,
    });
    await api(base, 'POST', '/dcast/messages', {
      body: { questionId: 'q-1', agentId: 'gemini', agentName: 'Gemini', text: '고친 답' },
      headers: AUTH,
    });
    let state = await api(base, 'GET', '/dcast/state', { headers: AUTH });
    assert.equal(state.json.active.answers.length, 1);
    assert.equal(state.json.active.answers[0].text, '고친 답');

    await api(base, 'POST', '/dcast/messages', {
      body: { questionId: 'q-1', agentId: 'gemini', agentName: 'Gemini', kind: 'answer', append: true, text: '이어지는 답' },
      headers: AUTH,
    });
    state = await api(base, 'GET', '/dcast/state', { headers: AUTH });
    assert.equal(state.json.active.answers[0].text, '고친 답\n이어지는 답');

    // messages array: notice + status, and no questionId attaches to newest question
    const batch = await api(base, 'POST', '/dcast/messages', {
      body: {
        messages: [
          { kind: 'notice', text: '↪️ Claude Duet → ChatGPT: 점심 추천' },
          { status: 'error', kind: 'status', text: '⚠️ ChatGPT 앱을 열지 못했어요' },
        ],
      },
      headers: AUTH,
    });
    assert.equal(batch.json.accepted, 2);
    state = await api(base, 'GET', '/dcast/state', { headers: AUTH });
    assert.equal(state.json.active.status, 'error');
    assert.equal(state.json.active.notices.length, 2);
    assert.equal(state.json.active.notices[1].text, '⚠️ ChatGPT 앱을 열지 못했어요');
  } finally {
    await close();
  }
});

test('messages: invalid payloads are rejected with 400', async () => {
  const { base, close } = await startApp();
  try {
    const empty = await api(base, 'POST', '/dcast/ask', { body: { text: '   ' }, headers: AUTH });
    assert.equal(empty.status, 400);
    assert.equal(empty.json.error, 'text_required');

    const tooLong = await api(base, 'POST', '/dcast/ask', {
      body: { text: 'x'.repeat(MAX_QUESTION_CHARS + 1) },
      headers: AUTH,
    });
    assert.equal(tooLong.status, 400);
    assert.equal(tooLong.json.error, 'text_too_long');

    const unknownQ = await api(base, 'POST', '/dcast/messages', {
      body: { questionId: 'q-999', agentId: 'grok', text: 'hi' },
      headers: AUTH,
    });
    assert.equal(unknownQ.status, 400);
    assert.equal(unknownQ.json.error, 'question_not_found');

    const noText = await api(base, 'POST', '/dcast/messages', { body: { questionId: 'q-1' }, headers: AUTH });
    assert.equal(noText.status, 400);

    const badLimit = await api(base, 'GET', '/dcast/state?limit=abc', { headers: AUTH });
    assert.equal(badLimit.status, 400);
    assert.equal(badLimit.json.error, 'invalid_limit');
  } finally {
    await close();
  }
});

test('ask-audio: 503 without Gemini key, transcription creates a question with a key', async () => {
  const { base, close } = await startApp({ dcastGeminiApiKey: '' });
  try {
    const unavailable = await api(base, 'POST', '/dcast/ask-audio', {
      body: { audioBase64: Buffer.from('RIFFxxxxWAVE').toString('base64'), mimeType: 'audio/wav' },
      headers: AUTH,
    });
    assert.equal(unavailable.status, 503);
    assert.equal(unavailable.json.error, 'stt_unavailable');
  } finally {
    await close();
  }

  const gemini = makeFakeGemini('"내일 날씨 알려줘"');
  const second = await startApp({ dcastGeminiApiKey: 'test-gemini-key', dcastFetchImpl: gemini });
  try {
    const wav = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVEfmt ')]);
    const res = await api(second.base, 'POST', '/dcast/ask-audio', {
      body: { audioBase64: wav.toString('base64'), mimeType: 'audio/wav', sampleRate: 16000 },
      headers: AUTH,
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
    assert.equal(res.json.transcribed, true);
    assert.equal(res.json.text, '내일 날씨 알려줘');
    assert.equal(res.json.questionId, 'q-1');
    assert.equal(gemini.calls.length, 1);
    const body = gemini.calls[0].body;
    assert.equal(body.contents[0].parts[1].inline_data.mime_type, 'audio/wav');
    assert.ok(body.contents[0].parts[1].inline_data.data.length > 0);

    const pending = await api(second.base, 'GET', '/dcast/pending', { headers: AUTH });
    assert.equal(pending.json.count, 1);
    assert.equal(pending.json.questions[0].text, '내일 날씨 알려줘');
    assert.equal(pending.json.questions[0].source, 'glasses-voice');
  } finally {
    await second.close();
  }
});

test('DcastStore persists questions and answers to disk', () => {
  const dbPath = tmpPath('dcast-db.json');
  let clock = 1_700_000_000_000;
  const now = () => (clock += 1000);
  const store = new DcastStore({ dbPath, now });
  store.createQuestion({ text: '첫 질문' });
  store.applyMessage({ questionId: 'q-1', agentId: 'duet', agentName: 'Claude Duet', text: '답변입니다' });
  store.applyMessage({ questionId: 'q-1', agentId: 'duet', agentName: 'Claude Duet', kind: 'conclusion', text: '결론입니다' });
  assert.ok(fs.existsSync(dbPath));

  const reloaded = new DcastStore({ dbPath, now });
  const state = reloaded.stateResponse({ limit: 5 });
  assert.equal(state.count, 1);
  assert.equal(state.active.text, '첫 질문');
  assert.equal(state.active.answers[0].text, '답변입니다');
  assert.equal(state.active.conclusion, '결론입니다');
  assert.equal(state.active.status, 'done');

  // seq keeps counting after reload
  const next = reloaded.createQuestion({ text: '두 번째 질문' });
  assert.equal(next.question.id, 'q-2');
});
