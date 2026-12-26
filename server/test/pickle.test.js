'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../src/app');
const {
  PickleStore,
  cleanAnswerForGlasses,
  buildUserContext,
  buildAnswerPrompt,
  MAX_QUESTION_CHARS,
  PICKLE_MAX_ANSWER_CHARS,
  PICKLE_SYSTEM_PROMPT,
} = require('../src/pickle-routes');

const ACCESS_KEY = 'call-assistant-test-key-1234';
const AUTH = { 'x-access-key': ACCESS_KEY };
// 2026-12-26 21:35 KST
const FIXED_NOW = Date.UTC(2026, 11, 26, 12, 35);

function tmpPath(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'call-assistant-pickle-'));
  return path.join(dir, name);
}

function geminiResponse(text) {
  return {
    ok: true,
    status: 200,
    text: async () => JSON.stringify({ candidates: [{ content: { parts: [{ text }] } }] }),
  };
}

/**
 * Fake Gemini: transcription requests (no system_instruction) get `transcript`,
 * answer requests (system_instruction present) get `answers` in order (the last
 * one repeats).
 */
function makeFakeGemini({ transcript = '내일 일정 알려줘', answers = ['서버가 바로 답합니다.'], fail = false } = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    const kind = body.system_instruction ? 'answer' : 'transcribe';
    calls.push({ url: String(url), kind, body, headers: init.headers });
    if (fail) return { ok: false, status: 500, text: async () => JSON.stringify({ error: { message: 'boom' } }) };
    if (kind === 'transcribe') return geminiResponse(transcript);
    const index = Math.min(calls.filter((c) => c.kind === 'answer').length - 1, answers.length - 1);
    return geminiResponse(answers[index]);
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
    pickleDbPath: tmpPath('pickle-db.json'),
    now: () => FIXED_NOW,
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

async function api(base, method, p, { body, headers, rawBody } = {}) {
  const init = { method, headers: { ...(headers || {}) } };
  if (body !== undefined) {
    init.headers['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  } else if (rawBody !== undefined) {
    init.body = rawBody;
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

async function seedStores(base) {
  const cal = await api(base, 'POST', '/cal/state/sync', {
    headers: AUTH,
    body: {
      replace: true,
      events: [
        { id: 'e1', account: 'lbw555@gmail.com', calendarId: 'primary', title: '울산 아파트 청소', start: '2026-12-29T10:00:00+09:00', end: '2026-12-29T11:00:00+09:00' },
        { id: 'e2', account: 'lbw555@gmail.com', calendarId: 'primary', title: '오래된 지난 일정', start: '2026-12-01T09:00:00+09:00', end: '2026-12-01T10:00:00+09:00' },
      ],
      tasks: [
        { id: 't1', listId: 'L1', account: 'lbw555@gmail.com', listTitle: '기본 목록', title: '보일러 수리', notes: '!!! 긴급', status: 'needsAction', due: '2026-12-28' },
        { id: 't2', listId: 'L1', account: 'lbw555@gmail.com', listTitle: '기본 목록', title: '이미 끝낸 일', notes: '', status: 'completed' },
      ],
    },
  });
  assert.equal(cal.status, 200);

  const calls = await api(base, 'POST', '/calls/sync', {
    headers: AUTH,
    body: {
      replace: true,
      calls: [
        {
          id: 'c1',
          fileName: 'call-1.m4a',
          recordedAt: '2026-12-24T10:24:56.283Z',
          title: '통화 임준',
          participants: ['화자1', '화자2'],
          summary: '운전면허 갱신을 위해 대구에 방문할 예정입니다.',
          actionItems: ['운전면허 갱신을 위해 대구 방문 예정'],
        },
      ],
    },
  });
  assert.equal(calls.status, 200);

  const portfolio = await api(base, 'POST', '/nh/portfolio', {
    headers: AUTH,
    body: {
      portfolio: {
        accounts: [
          {
            id: 'us',
            name: '미국주식',
            currency: 'USD',
            cash: 709.46,
            holdings: [{ symbol: 'SPY', name: 'SPY S&P500', qty: 282, avgPrice: 630.5 }],
          },
        ],
      },
    },
  });
  assert.equal(portfolio.status, 200);
}

test('pickle routes require the relay access key and start with an empty standalone state', async () => {
  const { base, close } = await startApp();
  try {
    assert.equal((await api(base, 'GET', '/pickle/state')).status, 401);
    assert.equal((await api(base, 'POST', '/pickle/ask', { body: { text: 'hi' } })).status, 401);
    assert.equal((await api(base, 'POST', '/pickle/ask-audio', { body: { audioBase64: 'AAAA' } })).status, 401);

    const bearer = await api(base, 'GET', '/pickle/state', { headers: { authorization: `Bearer ${ACCESS_KEY}` } });
    assert.equal(bearer.status, 200);
    assert.equal(bearer.json.ok, true);
    assert.equal(bearer.json.mode, 'standalone');
    assert.equal(bearer.json.count, 0);
    assert.equal(bearer.json.activeQuestionId, null);
    assert.equal(bearer.json.active, null);
    assert.deepEqual(bearer.json.questions, []);

    assert.equal((await api(base, 'GET', '/pickle/state?limit=abc', { headers: AUTH })).status, 400);
    assert.equal((await api(base, 'GET', '/pickle/state?limit=abc', { headers: AUTH })).json.error, 'invalid_limit');
    assert.equal((await api(base, 'GET', '/pickle/unknown', { headers: AUTH })).status, 404);
    assert.equal((await api(base, 'GET', '/pickle/ask', { headers: AUTH })).status, 405);
  } finally {
    await close();
  }
});

test('POST /pickle/ask answers immediately from the server stores, without D-Cast or any polling', async () => {
  const gemini = makeFakeGemini({ answers: ['12월 29일 화요일 오전 10시에 울산 아파트 청소 일정이 있어요.'] });
  const { base, close } = await startApp({ pickleGeminiApiKey: 'test-gemini-key', pickleFetchImpl: gemini });
  try {
    await seedStores(base);

    const asked = await api(base, 'POST', '/pickle/ask', {
      body: { text: '이번 주 일정 뭐 있어?', source: 'glasses-voice' },
      headers: AUTH,
    });
    assert.equal(asked.status, 200);
    assert.equal(asked.json.ok, true);
    assert.equal(asked.json.questionId, 'p-1');
    assert.equal(asked.json.source, 'gemini');
    assert.equal(asked.json.transcribed, false);
    assert.equal(asked.json.answer, '12월 29일 화요일 오전 10시에 울산 아파트 청소 일정이 있어요.');
    assert.equal(asked.json.question.status, 'done');
    assert.equal(asked.json.question.conclusion, asked.json.answer);
    assert.equal(asked.json.question.answers[0].agentId, 'pickle');
    assert.equal(asked.json.question.answers[0].text, asked.json.answer);
    assert.equal(asked.json.question.source, 'glasses-voice');
    assert.deepEqual(asked.json.contextSources, ['calendar', 'tasks', 'portfolio', 'calls']);

    // Gemini got the today line (Asia/Seoul), the question and every server-side context section.
    assert.equal(gemini.calls.length, 1);
    const sent = gemini.calls[0];
    assert.equal(sent.kind, 'answer');
    assert.equal(sent.headers['x-goog-api-key'], 'test-gemini-key');
    assert.equal(sent.body.system_instruction.parts[0].text, PICKLE_SYSTEM_PROMPT);
    const prompt = sent.body.contents[0].parts[0].text;
    assert.match(prompt, /^\[오늘\] 2026-12-26 \(토\) 21:35 \(Asia\/Seoul\)/);
    assert.ok(prompt.includes('질문: 이번 주 일정 뭐 있어?'));
    assert.ok(prompt.includes('=== 구글 캘린더 (오늘부터 45일) ==='));
    assert.ok(prompt.includes('12/29(화) 10:00~11:00 · 울산 아파트 청소'));
    assert.ok(!prompt.includes('오래된 지난 일정'), 'past events are not sent');
    assert.ok(prompt.includes('=== 할 일 (미완료 1건) ==='));
    assert.ok(prompt.includes('· [실행] 보일러 수리 (마감 12/28) — 긴급'));
    assert.ok(!prompt.includes('이미 끝낸 일'), 'completed tasks are not sent');
    assert.ok(prompt.includes('=== NH투자증권 보유 종목 (현재 시세 없음) ==='));
    assert.ok(prompt.includes('· SPY SPY S&P500 282주 · 평단 $630.5'));
    assert.ok(prompt.includes('예수금 $709.46'));
    assert.ok(prompt.includes('=== 최근 통화 요약 ==='));
    assert.ok(prompt.includes('운전면허 갱신을 위해 대구에 방문할 예정입니다.'));
    assert.ok(prompt.includes('12/24(목) 19:24 · 통화 임준'));

    // The answer is already stored: GET /pickle/state reads it back; D-Cast state stays untouched.
    const state = await api(base, 'GET', '/pickle/state?limit=15', { headers: AUTH });
    assert.equal(state.status, 200);
    assert.equal(state.json.count, 1);
    assert.equal(state.json.activeQuestionId, 'p-1');
    assert.equal(state.json.active.status, 'done');
    assert.equal(state.json.active.conclusion, asked.json.answer);
    assert.equal(state.json.questions[0].text, '이번 주 일정 뭐 있어?');

    const dcastState = await api(base, 'GET', '/dcast/state', { headers: AUTH });
    assert.equal(dcastState.json.count, 0);
    const pending = await api(base, 'GET', '/dcast/pending', { headers: AUTH });
    assert.equal(pending.json.count, 0);
    assert.equal(gemini.calls.length, 1, 'no second Gemini call — one request, one answer');

    // { question } alias is accepted too.
    const asked2 = await api(base, 'POST', '/pickle/ask', { body: { question: '두 번째 질문' }, headers: AUTH });
    assert.equal(asked2.status, 200);
    assert.equal(asked2.json.questionId, 'p-2');
    assert.equal(asked2.json.question.text, '두 번째 질문');
    assert.equal(asked2.json.question.source, 'glasses');

    const limited = await api(base, 'GET', '/pickle/state?limit=1', { headers: AUTH });
    assert.equal(limited.json.questions.length, 1);
    assert.equal(limited.json.questions[0].id, 'p-2');
    assert.equal(limited.json.count, 2);
  } finally {
    await close();
  }
});

test('Gemini answers are cleaned for the glasses screen (no markdown symbols)', async () => {
  const messy = '## 추천 메뉴\n**김치찌개**가 좋아요.\n- 곁들임: *계란말이*\n```\n코드\n```\n[링크](https://example.com)';
  const gemini = makeFakeGemini({ answers: [messy] });
  const { base, close } = await startApp({ pickleGeminiApiKey: 'test-gemini-key', pickleFetchImpl: gemini });
  try {
    const asked = await api(base, 'POST', '/pickle/ask', { body: { text: '점심 뭐 먹지?' }, headers: AUTH });
    assert.equal(asked.status, 200);
    const answer = asked.json.answer;
    assert.ok(!answer.includes('**'));
    assert.ok(!answer.includes('##'));
    assert.ok(!answer.includes('```'));
    assert.ok(!answer.includes('*'));
    assert.ok(answer.includes('추천 메뉴'));
    assert.ok(answer.includes('김치찌개가 좋아요.'));
    assert.ok(answer.includes('· 곁들임: 계란말이'));
    assert.ok(answer.includes('링크'));
    assert.ok(!answer.includes('https://example.com'));

    assert.equal(cleanAnswerForGlasses('**굵게**\n### 제목\n- 항목'), '굵게\n제목\n· 항목');
    assert.equal(cleanAnswerForGlasses('   '), '');
    assert.equal(cleanAnswerForGlasses(null), '');
  } finally {
    await close();
  }
});

test('POST /pickle/ask-audio transcribes and answers in the same request', async () => {
  const gemini = makeFakeGemini({ transcript: '이번 주 일정 뭐 있어?', answers: ['12월 29일 울산 아파트 청소 일정이 있어요.'] });
  const { base, close } = await startApp({ pickleGeminiApiKey: 'test-gemini-key', pickleFetchImpl: gemini });
  try {
    await seedStores(base);
    const wav = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVEfmt ')]);
    const res = await api(base, 'POST', '/pickle/ask-audio', {
      body: { audioBase64: wav.toString('base64'), mimeType: 'audio/wav', sampleRate: 16000, source: 'glasses-voice' },
      headers: AUTH,
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
    assert.equal(res.json.transcribed, true);
    assert.equal(res.json.text, '이번 주 일정 뭐 있어?');
    assert.equal(res.json.questionId, 'p-1');
    assert.equal(res.json.source, 'gemini');
    assert.equal(res.json.answer, '12월 29일 울산 아파트 청소 일정이 있어요.');
    assert.equal(res.json.question.status, 'done');
    assert.equal(res.json.question.source, 'glasses-voice');
    assert.equal(res.json.question.conclusion, res.json.answer);

    // 1) transcription with the audio attached, 2) answer with the transcribed question
    assert.equal(gemini.calls.length, 2);
    assert.equal(gemini.calls[0].kind, 'transcribe');
    assert.equal(gemini.calls[0].body.contents[0].parts[1].inline_data.mime_type, 'audio/wav');
    assert.ok(gemini.calls[0].body.contents[0].parts[1].inline_data.data.length > 0);
    assert.equal(gemini.calls[1].kind, 'answer');
    assert.ok(gemini.calls[1].body.contents[0].parts[0].text.includes('질문: 이번 주 일정 뭐 있어?'));
    assert.ok(gemini.calls[1].body.contents[0].parts[0].text.includes('울산 아파트 청소'));

    const state = await api(base, 'GET', '/pickle/state', { headers: AUTH });
    assert.equal(state.json.active.text, '이번 주 일정 뭐 있어?');
    assert.equal(state.json.active.status, 'done');
    assert.equal(state.json.active.source, 'glasses-voice');
  } finally {
    await close();
  }
});

test('ask-audio returns 503 without a Gemini key; /pickle/ask falls back to call-record keywords', async () => {
  const { base, close } = await startApp({ pickleGeminiApiKey: '' });
  try {
    await seedStores(base);
    const audio = await api(base, 'POST', '/pickle/ask-audio', {
      body: { audioBase64: Buffer.from('RIFFxxxxWAVE').toString('base64'), mimeType: 'audio/wav' },
      headers: AUTH,
    });
    assert.equal(audio.status, 503);
    assert.equal(audio.json.error, 'stt_unavailable');
    assert.match(audio.json.message, /GEMINI_API_KEY/);

    const asked = await api(base, 'POST', '/pickle/ask', { body: { text: '운전면허 갱신 얘기 있었지?' }, headers: AUTH });
    assert.equal(asked.status, 200);
    assert.equal(asked.json.source, 'fallback');
    assert.equal(asked.json.question.status, 'done');
    assert.ok(asked.json.answer.includes('대구'));
    assert.equal(asked.json.question.conclusion, asked.json.answer);
  } finally {
    await close();
  }
});

test('a Gemini failure stores an error question and answers 502 answer_failed', async () => {
  const gemini = makeFakeGemini({ fail: true });
  const { base, close } = await startApp({ pickleGeminiApiKey: 'test-gemini-key', pickleFetchImpl: gemini });
  try {
    const failed = await api(base, 'POST', '/pickle/ask', { body: { text: '오늘 일정 알려줘' }, headers: AUTH });
    assert.equal(failed.status, 502);
    assert.equal(failed.json.ok, false);
    assert.equal(failed.json.error, 'answer_failed');
    assert.equal(failed.json.questionId, 'p-1');
    assert.equal(failed.json.question.status, 'error');

    const state = await api(base, 'GET', '/pickle/state', { headers: AUTH });
    assert.equal(state.json.active.id, 'p-1');
    assert.equal(state.json.active.status, 'error');
    assert.equal(state.json.active.conclusion, '');
    assert.match(state.json.active.notices[0].text, /Gemini 호출 실패/);
  } finally {
    await close();
  }
});

test('invalid pickle payloads are rejected with 400', async () => {
  const { base, close } = await startApp({ pickleGeminiApiKey: 'test-gemini-key', pickleFetchImpl: makeFakeGemini() });
  try {
    const empty = await api(base, 'POST', '/pickle/ask', { body: { text: '   ' }, headers: AUTH });
    assert.equal(empty.status, 400);
    assert.equal(empty.json.error, 'text_required');

    const tooLong = await api(base, 'POST', '/pickle/ask', { body: { text: 'x'.repeat(MAX_QUESTION_CHARS + 1) }, headers: AUTH });
    assert.equal(tooLong.status, 400);
    assert.equal(tooLong.json.error, 'text_too_long');

    const badJson = await api(base, 'POST', '/pickle/ask', { headers: { ...AUTH, 'content-type': 'application/json' }, rawBody: '{oops' });
    assert.equal(badJson.status, 400);
    assert.equal(badJson.json.error, 'invalid_body');

    const noAudio = await api(base, 'POST', '/pickle/ask-audio', { body: { audioBase64: '' }, headers: AUTH });
    assert.equal(noAudio.status, 400);
    assert.equal(noAudio.json.error, 'invalid_audio');
  } finally {
    await close();
  }
});

test('DELETE /pickle/state clears the stored history', async () => {
  const gemini = makeFakeGemini();
  const { base, close } = await startApp({ pickleGeminiApiKey: 'test-gemini-key', pickleFetchImpl: gemini });
  try {
    await api(base, 'POST', '/pickle/ask', { body: { text: '첫 질문' }, headers: AUTH });
    await api(base, 'POST', '/pickle/ask', { body: { text: '두 번째 질문' }, headers: AUTH });
    assert.equal((await api(base, 'GET', '/pickle/state', { headers: AUTH })).json.count, 2);

    const cleared = await api(base, 'DELETE', '/pickle/state', { headers: AUTH });
    assert.equal(cleared.status, 200);
    assert.equal(cleared.json.ok, true);
    assert.equal(cleared.json.cleared, 2);

    const state = await api(base, 'GET', '/pickle/state', { headers: AUTH });
    assert.equal(state.json.count, 0);
    assert.equal(state.json.activeQuestionId, null);
  } finally {
    await close();
  }
});

test('existing /dcast and relay routes still work beside /pickle', async () => {
  const { base, close } = await startApp();
  try {
    const health = await api(base, 'GET', '/health');
    assert.equal(health.status, 200);
    assert.equal(health.json.ok, true);

    const asked = await api(base, 'POST', '/dcast/ask', { body: { text: 'D-Cast 질문' }, headers: AUTH });
    assert.equal(asked.status, 200);
    assert.equal(asked.json.questionId, 'q-1');
    const pending = await api(base, 'GET', '/dcast/pending', { headers: AUTH });
    assert.equal(pending.json.count, 1);

    const pickleState = await api(base, 'GET', '/pickle/state', { headers: AUTH });
    assert.equal(pickleState.json.count, 0, 'D-Cast questions never appear in the pickle store');
  } finally {
    await close();
  }
});

test('PickleStore persists to disk and turns interrupted working questions into errors on reload', () => {
  const dbPath = tmpPath('pickle-db.json');
  let clock = 1_700_000_000_000;
  const now = () => (clock += 1000);
  const store = new PickleStore({ dbPath, now });
  store.beginQuestion({ text: '첫 질문' });
  store.finishAnswer('p-1', { answer: '답변입니다' });
  store.beginQuestion({ text: '중간에 끊긴 질문' }); // stays 'working'
  assert.ok(fs.existsSync(dbPath));

  const reloaded = new PickleStore({ dbPath, now });
  const state = reloaded.stateResponse({ limit: 5 });
  assert.equal(state.count, 2);
  assert.equal(state.active.text, '중간에 끊긴 질문');
  assert.equal(state.active.status, 'error');
  assert.match(state.active.notices[0].text, /중단/);
  const first = state.questions.find((q) => q.id === 'p-1');
  assert.equal(first.status, 'done');
  assert.equal(first.conclusion, '답변입니다');
  assert.equal(first.answers[0].text, '답변입니다');

  const next = reloaded.beginQuestion({ text: '다음 질문' });
  assert.equal(next.question.id, 'p-3');
  assert.ok(next.question.text.length > 0);
  assert.equal(PICKLE_MAX_ANSWER_CHARS, 1000);
});

test('buildUserContext uses the Asia/Seoul date, keeps only upcoming events, and builds the prompt', () => {
  // 2026-12-26 15:30 UTC = 2026-12-27 00:30 KST (Sunday)
  const nowMs = Date.UTC(2026, 11, 26, 15, 30);
  const calStore = {
    snapshot: () => ({
      events: [
        { id: 'a', title: '오늘 일정', start: '2026-12-27T09:00:00+09:00', end: '2026-12-27T10:00:00+09:00', location: '사무실' },
        { id: 'b', title: '어제 일정', start: '2026-12-26T09:00:00+09:00', end: '2026-12-26T10:00:00+09:00' },
        { id: 'c', title: '먼 일정', start: '2027-03-01T09:00:00+09:00', end: '2027-03-01T10:00:00+09:00' },
        { id: 'd', title: '생일', start: '2027-01-27', end: '2027-01-28', allDay: true },
      ],
      tasks: [{ id: 't', title: '할 일 하나', notes: '!! 메모', status: 'needsAction', due: '' }],
    }),
  };
  const callStore = { list: () => [] };
  const portfolioStore = { snapshot: () => ({ portfolio: { accounts: [] } }) };

  const ctx = buildUserContext({ calStore, callStore, portfolioStore }, nowMs);
  assert.equal(ctx.today, '2026-12-27 (일) 00:30');
  assert.equal(ctx.todayYmd, '2026-12-27');
  assert.deepEqual(ctx.sources, ['calendar', 'tasks']);
  assert.ok(ctx.text.includes('12/27(일) 09:00~10:00 · 오늘 일정 (사무실)'));
  assert.ok(ctx.text.includes('01/27(수) 종일 · 생일'));
  assert.ok(!ctx.text.includes('어제 일정'));
  assert.ok(!ctx.text.includes('먼 일정'));
  assert.ok(ctx.text.includes('· [계획] 할 일 하나 — 메모'));

  const prompt = buildAnswerPrompt('오늘 뭐 있어?', ctx);
  assert.ok(prompt.startsWith('[오늘] 2026-12-27 (일) 00:30 (Asia/Seoul)'));
  assert.ok(prompt.endsWith('질문: 오늘 뭐 있어?'));

  // Empty stores still produce a usable context block.
  const empty = buildUserContext({ calStore: null, callStore: null, portfolioStore: null }, nowMs);
  assert.deepEqual(empty.sources, []);
  assert.ok(empty.text.includes('데이터가 아직 없습니다'));
});
