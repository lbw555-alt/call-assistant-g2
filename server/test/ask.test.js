'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  DEFAULT_MODEL,
  NO_KEY_AUDIO_MESSAGE,
  buildContext,
  tokenize,
  fallbackAnswer,
  extractJson,
  askWithGemini,
  askAudioWithGemini,
} = require('../src/ask');

const CALL_A = {
  id: 'a',
  fileName: '2026-12-22_최강훈과장.m4a',
  recordedAt: '2026-12-22T09:30:00.000Z',
  title: '최강훈 과장 통화',
  participants: ['이병욱', '최강훈'],
  summary: '4월 유럽 출장 일정과 항공편을 논의했다. 4월 10일 출발 예정.',
  actionItems: ['항공편 견적 회신'],
  events: [{ title: '유럽 출장 미팅', date: '2027-04-12', time: '10:00', location: '프랑크푸르트' }],
  transcript: [
    { speaker: '화자1', text: '4월 10일에 출발하는 항공편을 찾아봐 주세요.' },
    { speaker: '화자2', text: '네, 대한항공 마일리지 좌석을 확인하겠습니다.' },
  ],
};

const CALL_B = {
  id: 'b',
  fileName: '2026-12-20_가족.m4a',
  recordedAt: '2026-12-20T12:00:00.000Z',
  title: '아내와 통화',
  participants: ['송민경'],
  summary: '주말에 가족과 대관령에 눈 구경을 가기로 했다.',
  actionItems: ['차량 점검'],
  events: [{ title: '대관령 나들이', date: '2026-12-26', time: '08:00', location: '대관령' }],
  transcript: [{ speaker: '화자1', text: '토요일 아침에 일찍 출발하자.' }],
};

test('tokenize: keeps meaningful words, strips Korean particles, drops stopwords', () => {
  const tokens = tokenize('최강훈 과장이랑 항공편 알려줘');
  assert.ok(tokens.includes('최강훈'));
  assert.ok(tokens.includes('과장이랑'));
  assert.ok(tokens.includes('과장'));
  assert.ok(tokens.includes('항공편'));
  assert.ok(!tokens.includes('알려줘'));
});

test('fallbackAnswer: finds the call matching the question keywords', () => {
  const result = fallbackAnswer([CALL_B, CALL_A], '항공편은 언제 출발해?');
  assert.equal(result.usedCalls[0], 'a');
  assert.match(result.answer, /최강훈 과장 통화/);
  assert.match(result.answer, /4월 유럽 출장 일정과 항공편/);
  assert.match(result.answer, /약속: 유럽 출장 미팅/);
  assert.ok(result.answer.length <= 1200);
});

test('fallbackAnswer: matches a participant and returns the right call', () => {
  const result = fallbackAnswer([CALL_A, CALL_B], '송민경님이랑 대관령 얘기했나?');
  assert.equal(result.usedCalls[0], 'b');
  assert.match(result.answer, /아내와 통화/);
  assert.match(result.answer, /대관령/);
});

test('fallbackAnswer: when nothing matches, summarizes the most recent call', () => {
  const result = fallbackAnswer([CALL_B, CALL_A], '비트코인 시세 알려줘');
  assert.match(result.answer, /가장 최근 통화/);
  assert.match(result.answer, /최강훈 과장 통화/);
  assert.deepEqual(result.usedCalls, ['a']);
});

test('fallbackAnswer: handles an empty store', () => {
  const result = fallbackAnswer([], '아무거나');
  assert.match(result.answer, /저장된 통화 기록이 없습니다/);
  assert.deepEqual(result.usedCalls, []);
});

test('buildContext: includes call fields and respects the character budget', () => {
  const context = buildContext([CALL_A, CALL_B]);
  assert.match(context, /### 통화: 최강훈 과장 통화/);
  assert.match(context, /참석자: 이병욱, 최강훈/);
  assert.match(context, /할 일: 1\) 항공편 견적 회신/);
  assert.match(context, /약속: 유럽 출장 미팅 · 2027-04-12 10:00 · 프랑크푸르트/);
  assert.match(context, /화자1: 4월 10일에 출발하는 항공편을 찾아봐 주세요\./);

  const small = buildContext([CALL_A, CALL_B], 300);
  assert.ok(small.length <= 300);
  assert.ok(!small.includes('아내와 통화'));
});

test('extractJson: parses plain JSON and fenced JSON', () => {
  assert.deepEqual(extractJson('{"question":"q","answer":"a"}'), { question: 'q', answer: 'a' });
  assert.deepEqual(extractJson('```json\n{"question":"q","answer":"a"}\n```'), { question: 'q', answer: 'a' });
  assert.deepEqual(extractJson('여기 있습니다: {"question":"q","answer":"a"} 감사합니다'), { question: 'q', answer: 'a' });
  assert.equal(extractJson('not json'), null);
});

function mockFetch(capture, payload) {
  return async (url, init) => {
    capture.push({ url, init });
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify(payload),
    };
  };
}

test('askWithGemini: calls gemini-2.5-flash with call context and the question', async () => {
  const calls = [];
  const fetchImpl = mockFetch(calls, {
    candidates: [{ content: { parts: [{ text: '4월 10일 출발 예정입니다.' }] } }],
  });
  const result = await askWithGemini({
    apiKey: 'test-key',
    calls: [CALL_A, CALL_B],
    question: '항공편 언제 출발해?',
    fetchImpl,
  });
  assert.equal(result.answer, '4월 10일 출발 예정입니다.');
  assert.equal(calls.length, 1);
  const { url, init } = calls[0];
  assert.ok(url.includes(`/models/${DEFAULT_MODEL}:generateContent`));
  assert.equal(init.headers['x-goog-api-key'], 'test-key');
  const body = JSON.parse(init.body);
  const prompt = body.contents[0].parts[0].text;
  assert.match(prompt, /통화 기록:/);
  assert.match(prompt, /최강훈 과장 통화/);
  assert.match(prompt, /질문: 항공편 언제 출발해\?/);
  assert.ok(body.system_instruction.parts[0].text.includes('통화 기록 비서'));
});

test('askWithGemini: throws on HTTP error or empty response', async () => {
  await assert.rejects(
    () =>
      askWithGemini({
        apiKey: 'bad-key',
        calls: [CALL_A],
        question: 'q',
        fetchImpl: async () => ({ ok: false, status: 403, text: async () => '{"error":{"message":"denied"}}' }),
      }),
    /HTTP 403/,
  );
  await assert.rejects(
    () =>
      askWithGemini({
        apiKey: 'k',
        calls: [CALL_A],
        question: 'q',
        fetchImpl: mockFetch([], { candidates: [] }),
      }),
    /empty/,
  );
});

test('askAudioWithGemini: attaches audio inline and parses {question, answer}', async () => {
  const calls = [];
  const fetchImpl = mockFetch(calls, {
    candidates: [{ content: { parts: [{ text: '{"question":"항공편 언제 출발해?","answer":"4월 10일입니다."}' }] } }],
  });
  const result = await askAudioWithGemini({
    apiKey: 'test-key',
    calls: [CALL_A],
    audioBase64: 'UklGRg==',
    mimeType: 'audio/wav',
    fetchImpl,
  });
  assert.deepEqual(result, { question: '항공편 언제 출발해?', answer: '4월 10일입니다.' });
  const body = JSON.parse(calls[0].init.body);
  const parts = body.contents[0].parts;
  assert.equal(parts[1].inline_data.mime_type, 'audio/wav');
  assert.equal(parts[1].inline_data.data, 'UklGRg==');
  assert.equal(body.generationConfig.responseMimeType, 'application/json');
  assert.match(parts[0].text, /최강훈 과장 통화/);
});

test('askAudioWithGemini: falls back to plain text when the model ignores JSON', async () => {
  const fetchImpl = mockFetch([], {
    candidates: [{ content: { parts: [{ text: '4월 10일에 출발합니다.' }] } }],
  });
  const result = await askAudioWithGemini({
    apiKey: 'k',
    calls: [],
    audioBase64: 'AAAA',
    mimeType: 'audio/webm',
    fetchImpl,
  });
  assert.deepEqual(result, { question: '', answer: '4월 10일에 출발합니다.' });
});

test('NO_KEY_AUDIO_MESSAGE explains the missing key', () => {
  assert.match(NO_KEY_AUDIO_MESSAGE, /GEMINI_API_KEY/);
});
