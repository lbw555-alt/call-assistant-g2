'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../src/app');
const { pcmToWav } = require('../src/audio');
const { resolvePair, translationDirection, detectLanguage, normalizeMeetingAnalysis } = require('../src/suite-gemini');

const ACCESS_KEY = 'suite-test-key-1234';
const AUTH = { 'x-access-key': ACCESS_KEY };

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'suite-test-'));
}

function jsonResponse(payload, status = 200, headers = {}) {
  return new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json', ...headers } });
}

function geminiOk(text) {
  return jsonResponse({ candidates: [{ content: { parts: [{ text }] } }] });
}

function promptOf(body) {
  return (body?.contents?.[0]?.parts || [])
    .map((p) => (typeof p?.text === 'string' ? p.text : ''))
    .join('\n');
}

const ANALYSIS_FIXTURE = {
  title: '제품 출시 회의',
  summary: '신제품 출시 일정과 사진 전달 담당을 정했다.',
  speakers: ['화자 1', '화자 2'],
  utterances: [
    { start_sec: 0, end_sec: 5, speaker: '화자 1', text: '오늘 회의를 시작하겠습니다.' },
    { start_sec: 12, end_sec: 20, speaker: '화자 2', text: '제품 사진은 제가 오늘 오후 4시까지 보내겠습니다.' },
    { start_sec: 25, end_sec: 35, speaker: '화자 1', text: '배경이 밝은 첫 번째 사진으로 쓰겠습니다.' },
  ],
  decisions: [{ text: '배경이 밝은 첫 번째 사진을 쓴다.', evidence_utterance_indexes: [3] }],
  action_items: [{ task: '제품 사진 전달', owner: '이서연', due: '오늘 오후 4시', evidence_utterance_indexes: [2] }],
  open_items: [{ text: '다음 회의 일정은 아직 미정이다.', evidence_utterance_indexes: [1] }],
  key_moments: [{ sec: 12, label: '사진 전달 약속', summary: '이서연이 오늘 오후 4시까지 사진을 보내기로 했다.' }],
};

/** Fake Gemini fetch: dispatches by system prompt / prompt text. */
function makeFakeGemini(overrides = {}) {
  const calls = [];
  const uploadCalls = [];
  const fetchImpl = async (url, init = {}) => {
    const href = String(url);
    if (href.includes('/upload/v1beta/files')) {
      uploadCalls.push({ url: href, method: init.method });
      return new Response('{}', { status: 200, headers: { 'x-goog-upload-url': 'https://upload.example/session/1' } });
    }
    if (href.startsWith('https://upload.example/')) {
      uploadCalls.push({ url: href, method: init.method, bytes: init.body?.length });
      return jsonResponse({
        file: { name: 'files/test-upload', uri: 'https://files.example/test-upload', mimeType: 'audio/wav', state: 'ACTIVE' },
      });
    }
    if (href.includes('/v1beta/files/') && init.method === 'DELETE') {
      uploadCalls.push({ url: href, method: 'DELETE' });
      return jsonResponse({});
    }
    const body = init.body ? JSON.parse(init.body) : {};
    const system = (body.system_instruction?.parts || []).map((p) => p.text || '').join('\n');
    const prompt = promptOf(body);
    const parts = body.contents?.[0]?.parts || [];
    const audioPart = parts.find((p) => p.inline_data || p.file_data) || null;
    calls.push({ url: href, system, prompt, audioPart, body });

    if (system.includes('실시간 통화하듯')) {
      if (audioPart) {
        return geminiOk(JSON.stringify({ transcript: '오늘 날씨 어때?', reply: '오늘은 맑고 추워요.' }));
      }
      return geminiOk(overrides.chatReply || '좋아요, 바로 알려드릴게요.');
    }
    if (system.includes('실시간 통역사')) {
      if (audioPart) {
        return geminiOk(JSON.stringify({ transcript: '택시를 불러 주세요.', translation: 'Please call a taxi.', source_lang: 'ko', target_lang: 'en' }));
      }
      const inputLine = /입력: (.*)/.exec(prompt)?.[1] || '';
      if (/[가-힣]/.test(inputLine)) {
        return geminiOk(JSON.stringify({ transcript: inputLine, translation: 'Hello, how are you?', source_lang: 'ko', target_lang: 'en' }));
      }
      return geminiOk(JSON.stringify({ transcript: inputLine, translation: '안녕하세요, 잘 지내시죠?', source_lang: 'en', target_lang: 'ko' }));
    }
    if (system.includes('회의 녹음을 정밀하게')) {
      if (overrides.analysisFail) return jsonResponse({ error: { message: 'analysis boom' } }, 500);
      return geminiOk(JSON.stringify(overrides.analysis || ANALYSIS_FIXTURE));
    }
    if (system.includes('대화록을 교정해')) {
      if (overrides.resummaryFail) return jsonResponse({ error: { message: 'resummary boom' } }, 500);
      const ids = [...prompt.matchAll(/\[(u\d+)\]/g)].map((m) => m[1]);
      const first = ids[0] || 'u1';
      return geminiOk(
        JSON.stringify({
          summary: overrides.resummary || '제외된 발언을 뺀 다시 정리한 요약입니다.',
          decisions: [{ text: '다시 정리한 결정', evidence_utterance_ids: [first] }],
          action_items: [{ task: '다시 정리한 할 일', owner: '이서연', due: '내일', evidence_utterance_ids: [first] }],
          open_items: [],
        }),
      );
    }
    if (system.includes('회의록 검색 비서')) {
      if (overrides.askFail) return jsonResponse({ error: { message: 'ask boom' } }, 500);
      return geminiOk(
        JSON.stringify({
          answer: overrides.askAnswer || '이서연 님이 오늘 오후 4시까지 제품 사진을 보내기로 했습니다.',
          evidence_utterance_ids: ['u2'],
        }),
      );
    }
    if (system.includes('전체 회의록에서')) {
      if (overrides.globalAskFail) return jsonResponse({ error: { message: 'global ask boom' } }, 500);
      return geminiOk(
        JSON.stringify({
          answer: overrides.globalAskAnswer || '제품 출시 회의에서 화자 2(이서연)가 오늘 오후 4시까지 제품 사진을 보내기로 했습니다.',
          references: overrides.globalAskReferences || [
            { meeting: 'M1', sec: 12, speaker: '화자 2', quote: '제품 사진은 제가 오늘 오후 4시까지 보내겠습니다.' },
          ],
        }),
      );
    }
    if (system.includes('여러 회의록을 묶어')) {
      return geminiOk(
        JSON.stringify({
          summary: '두 회의를 아우른 종합 요약입니다.',
          decisions: [{ text: '종합 결정' }],
          action_items: [{ task: '종합 할 일', owner: '김팀장', due: '금요일', source: '제품 출시 회의' }],
          open_items: [{ text: '예산 확정 미정' }],
        }),
      );
    }
    return jsonResponse({ error: { message: 'unexpected gemini request' } }, 400);
  };
  fetchImpl.calls = calls;
  fetchImpl.uploadCalls = uploadCalls;
  return fetchImpl;
}

async function startApp(options = {}) {
  const dir = tmpDir();
  const fetchImpl = options.fetchImpl || makeFakeGemini();
  const app = createApp({
    accessKey: ACCESS_KEY,
    dbPath: path.join(dir, 'calls-db.json'),
    suiteDbPath: options.suiteDbPath || path.join(dir, 'suite-db.json'),
    suiteAudioDir: options.suiteAudioDir || path.join(dir, 'audio'),
    geminiApiKey: 'test-gemini-key',
    suiteGeminiApiKey: options.suiteGeminiApiKey === undefined ? 'test-gemini-key' : options.suiteGeminiApiKey,
    suiteFetchImpl: fetchImpl,
    ...(options.appOptions || {}),
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const { port } = app.server.address();
  const base = `http://127.0.0.1:${port}`;
  return {
    base,
    app,
    dir,
    fetchImpl,
    close: () => new Promise((resolve) => app.server.close(() => resolve())),
    async req(method, p, { body, raw, headers = {}, auth = true } = {}) {
      const init = { method, headers: { ...(auth ? AUTH : {}), ...headers } };
      if (raw !== undefined) init.body = raw;
      else if (body !== undefined) {
        init.headers['content-type'] = 'application/json';
        init.body = JSON.stringify(body);
      }
      const res = await fetch(`${base}${p}`, init);
      const ct = res.headers.get('content-type') || '';
      const data = ct.includes('application/json') ? await res.json() : Buffer.from(await res.arrayBuffer());
      return { res, data };
    },
  };
}

function pcmBuffer(seconds, sampleRate = 16000) {
  const buf = Buffer.alloc(seconds * sampleRate * 2);
  // a simple ramp so range slicing is distinguishable
  for (let i = 0; i < buf.length; i += 2) {
    buf.writeInt16LE(Math.round(3000 * Math.sin(i / 40)), i);
  }
  return buf;
}

async function createMeetingByStream(app, { seconds = 30, bookmarks = [{ sec: 2, label: '중요' }] } = {}) {
  const start = await app.req('POST', '/suite/meetings/stream/start', { body: { format: 'pcm', sampleRate: 16000 } });
  assert.equal(start.res.status, 200);
  const id = start.data.streamId;
  const pcm = pcmBuffer(seconds);
  const half = Math.floor(pcm.length / 2 / 2) * 2;
  const c1 = await app.req('POST', `/suite/meetings/stream/${id}/chunk`, { raw: pcm.subarray(0, half), headers: { 'content-type': 'audio/pcm' } });
  assert.equal(c1.res.status, 200);
  const c2 = await app.req('POST', `/suite/meetings/stream/${id}/chunk`, { raw: pcm.subarray(half), headers: { 'content-type': 'audio/pcm' } });
  assert.equal(c2.res.status, 200);
  const fin = await app.req('POST', `/suite/meetings/stream/${id}/finish`, { body: { bookmarks } });
  assert.equal(fin.res.status, 200);
  await app.app.suiteRoutes.store.waitForIdle();
  const detail = await app.req('GET', `/suite/meetings/${id}`);
  return { id, detail: detail.data.meeting, finish: fin.data };
}

// ------------------------------------------------------------------ unit helpers

test('suite gemini helpers: languages, pairs and analysis normalization', () => {
  assert.equal(detectLanguage('안녕하세요'), 'ko');
  assert.equal(detectLanguage('Hello there'), 'en');
  assert.deepEqual(resolvePair('ko-en'), ['ko', 'en']);
  assert.deepEqual(resolvePair('en-ko'), ['en', 'ko']);
  assert.deepEqual(resolvePair(''), ['ko', 'en']);
  assert.deepEqual(translationDirection('안녕', 'ko-en'), { sourceLang: 'ko', targetLang: 'en', detected: 'ko' });
  assert.deepEqual(translationDirection('Hello', 'ko-en'), { sourceLang: 'en', targetLang: 'ko', detected: 'en' });

  const norm = normalizeMeetingAnalysis(
    {
      summary: '요약',
      utterances: [
        { start_sec: 10, end_sec: 5, speaker: '화자2', text: '둘째' },
        { start_sec: 0, end_sec: 4, speaker: '화자 1', text: '첫째' },
      ],
      decisions: ['결정1'],
      action_items: [{ task: '할 일', owner: '나', due: '내일', evidence_utterance_indexes: [2] }],
    },
    { durationSec: 30 },
  );
  assert.equal(norm.utterances[0].id, 'u1');
  assert.equal(norm.utterances[0].text, '첫째');
  assert.equal(norm.utterances[1].speaker, '화자 2');
  assert.equal(norm.utterances[1].startSec, 5);
  assert.equal(norm.utterances[1].endSec, 10);
  assert.equal(norm.actionItems[0].evidence[0].utteranceId, 'u2');
  assert.equal(norm.actionItems[0].evidence[0].sec, 5);
});

// ------------------------------------------------------------------ static dashboard & auth

test('GET /suite/ serves the web dashboard; /suite redirects; assets are public', async () => {
  const app = await startApp();
  try {
    const redirect = await fetch(`${app.base}/suite?code=x`, { redirect: 'manual' });
    assert.equal(redirect.status, 302);
    assert.match(redirect.headers.get('location'), /^\/suite\/\?code=x$/);

    const page = await fetch(`${app.base}/suite/`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-type'), /text\/html/);
    const html = await page.text();
    assert.match(html, /백곰 G2 스위트/);
    assert.match(html, /app\.js/);

    const js = await fetch(`${app.base}/suite/app.js`);
    assert.equal(js.status, 200);
    assert.match(js.headers.get('content-type'), /javascript/);

    const css = await fetch(`${app.base}/suite/styles.css`);
    assert.equal(css.status, 200);
  } finally {
    await app.close();
  }
});

test('suite API requires ACCESS_KEY: header, bearer, or ?code=', async () => {
  const app = await startApp();
  try {
    const noAuth = await app.req('GET', '/suite/live/state', { auth: false });
    assert.equal(noAuth.res.status, 401);
    assert.equal(noAuth.data.error, 'unauthorized');

    const viaQuery = await app.req('GET', `/suite/live/state?code=${ACCESS_KEY}`, { auth: false });
    assert.equal(viaQuery.res.status, 200);

    const viaBearer = await app.req('GET', '/suite/live/state', { auth: false, headers: { authorization: `Bearer ${ACCESS_KEY}` } });
    assert.equal(viaBearer.res.status, 200);

    const health = await app.req('GET', '/suite/health');
    assert.equal(health.data.ok, true);
    assert.equal(health.data.service, 'g2-suite');
    assert.equal(health.data.gemini, true);
  } finally {
    await app.close();
  }
});

test('existing routes keep working after mounting /suite/*', async () => {
  const app = await startApp();
  try {
    const health = await fetch(`${app.base}/health`);
    assert.equal(health.status, 200);
    const pickle = await app.req('GET', '/pickle/state?limit=1');
    assert.equal(pickle.res.status, 200);
    const calls = await app.req('GET', '/calls');
    assert.equal(calls.res.status, 200);
    const cal = await app.req('GET', '/cal/state');
    assert.equal(cal.res.status, 200);
  } finally {
    await app.close();
  }
});

// ------------------------------------------------------------------ Live

test('Live chat text: stores history and returns a subtitle answer', async () => {
  const app = await startApp();
  try {
    const r = await app.req('POST', '/suite/live/text', { body: { text: '오늘 일정 알려줘', mode: 'chat' } });
    assert.equal(r.res.status, 200);
    assert.equal(r.data.mode, 'chat');
    assert.equal(r.data.reply.text, '좋아요, 바로 알려드릴게요.');
    assert.equal(r.data.reply.role, 'assistant');
    assert.equal(r.data.reply.speak, true);
    assert.equal(r.data.user.text, '오늘 일정 알려줘');

    const state = await app.req('GET', '/suite/live/state');
    assert.equal(state.data.messages.length, 2);
    assert.equal(state.data.seq, 2);
    assert.deepEqual(state.data.messages.map((m) => m.role), ['user', 'assistant']);

    // afterSeq returns only newer messages
    const after = await app.req('GET', '/suite/live/state?afterSeq=1');
    assert.equal(after.data.messages.length, 1);
    assert.equal(after.data.messages[0].seq, 2);

    const cleared = await app.req('DELETE', '/suite/live/history');
    assert.equal(cleared.data.cleared, true);
    const empty = await app.req('GET', '/suite/live/state');
    assert.equal(empty.data.messages.length, 0);
  } finally {
    await app.close();
  }
});

test('Live translate ko→en and en→ko returns only the translation with TTS lang', async () => {
  const app = await startApp();
  try {
    const ko = await app.req('POST', '/suite/live/text', { body: { text: '안녕하세요', mode: 'translate', pair: 'ko-en' } });
    assert.equal(ko.res.status, 200);
    assert.equal(ko.data.translation, 'Hello, how are you?');
    assert.equal(ko.data.reply.text, 'Hello, how are you?');
    assert.equal(ko.data.reply.lang, 'en');
    assert.equal(ko.data.lang, 'en-US');
    assert.equal(ko.data.sourceLang, 'ko');
    assert.equal(ko.data.targetLang, 'en');

    const en = await app.req('POST', '/suite/live/text', { body: { text: 'Hello, how are you?', mode: 'translate', pair: 'ko-en' } });
    assert.equal(en.data.translation, '안녕하세요, 잘 지내시죠?');
    assert.equal(en.data.reply.lang, 'ko');
    assert.equal(en.data.lang, 'ko-KR');
    assert.equal(en.data.sourceLang, 'en');
    assert.equal(en.data.targetLang, 'ko');

    const state = await app.req('GET', '/suite/live/state');
    assert.equal(state.data.messages.length, 4);
    assert.equal(state.data.messages[1].text, 'Hello, how are you?');
    assert.equal(state.data.messages[1].mode, 'translate');
    assert.equal(state.data.messages[1].speak, true);
    assert.equal(state.data.messages[1].lang, 'en');
  } finally {
    await app.close();
  }
});

test('Live audio (base64 WAV) in translate mode: transcript + translation stored', async () => {
  const app = await startApp();
  try {
    const wav = pcmToWav(pcmBuffer(1), { sampleRate: 16000 });
    const r = await app.req('POST', '/suite/live/audio?mode=translate&pair=ko-en', {
      body: { audioBase64: wav.toString('base64'), mimeType: 'audio/wav' },
    });
    assert.equal(r.res.status, 200);
    assert.equal(r.data.transcript, '택시를 불러 주세요.');
    assert.equal(r.data.translation, 'Please call a taxi.');
    assert.equal(r.data.reply.text, 'Please call a taxi.');
    assert.equal(r.data.reply.lang, 'en');
    assert.equal(r.data.user.text, '택시를 불러 주세요.');
    // the audio was forwarded to Gemini inline as audio/wav
    const call = app.fetchImpl.calls.at(-1);
    assert.equal(call.audioPart.inline_data.mime_type, 'audio/wav');
  } finally {
    await app.close();
  }
});

test('Live audio raw body in chat mode (no key → 503; with key → transcript/reply)', async () => {
  const noKey = await startApp({ suiteGeminiApiKey: '' });
  try {
    const wav = pcmToWav(pcmBuffer(1));
    const r = await noKey.req('POST', '/suite/live/audio?mode=chat', { raw: wav, headers: { 'content-type': 'audio/wav' } });
    assert.equal(r.res.status, 503);
    assert.equal(r.data.error, 'gemini_unavailable');
    const t = await noKey.req('POST', '/suite/live/text', { body: { text: '안녕' } });
    assert.equal(t.res.status, 503);
  } finally {
    await noKey.close();
  }

  const app = await startApp();
  try {
    const wav = pcmToWav(pcmBuffer(1));
    const r = await app.req('POST', '/suite/live/audio?mode=chat&source=glasses', { raw: wav, headers: { 'content-type': 'audio/wav' } });
    assert.equal(r.res.status, 200);
    assert.equal(r.data.transcript, '오늘 날씨 어때?');
    assert.equal(r.data.reply.text, '오늘은 맑고 추워요.');
    assert.equal(r.data.mode, 'chat');
  } finally {
    await app.close();
  }
});

test('Live TTS toggle (glasses long-press) and settings persist to disk', async () => {
  const dir = tmpDir();
  const suiteDbPath = path.join(dir, 'suite-db.json');
  const app1 = await startApp({ suiteDbPath, suiteAudioDir: path.join(dir, 'audio') });
  let toggled;
  try {
    const off = await app1.req('GET', '/suite/live/state');
    assert.equal(off.data.settings.ttsEnabled, false);
    toggled = await app1.req('POST', '/suite/live/tts', { body: {} });
    assert.equal(toggled.data.settings.ttsEnabled, true);
    const on = await app1.req('POST', '/suite/live/tts', { body: { enabled: true } });
    assert.equal(on.data.settings.ttsEnabled, true);
    const offAgain = await app1.req('POST', '/suite/live/tts', { body: { enabled: false } });
    assert.equal(offAgain.data.settings.ttsEnabled, false);

    const settings = await app1.req('POST', '/suite/live/settings', { body: { mode: 'translate', pair: 'ko-ja', ttsEnabled: true } });
    assert.equal(settings.data.settings.mode, 'translate');
    assert.equal(settings.data.settings.pair, 'ko-ja');
    assert.equal(settings.data.settings.ttsEnabled, true);
    const bad = await app1.req('POST', '/suite/live/settings', { body: { mode: 'nope' } });
    assert.equal(bad.res.status, 400);
  } finally {
    await app1.close();
  }
  const app2 = await startApp({ suiteDbPath, suiteAudioDir: path.join(dir, 'audio') });
  try {
    const state = await app2.req('GET', '/suite/live/state');
    assert.equal(state.data.settings.mode, 'translate');
    assert.equal(state.data.settings.pair, 'ko-ja');
    assert.equal(state.data.settings.ttsEnabled, true);
  } finally {
    await app2.close();
  }
});

// ------------------------------------------------------------------ Meetings: streaming

test('Meeting stream: 30-s chunks → WAV audio, bookmarks, normalized analysis', async () => {
  const app = await startApp();
  try {
    const start = await app.req('POST', '/suite/meetings/stream/start', { body: { format: 'pcm', sampleRate: 16000 } });
    assert.equal(start.res.status, 200);
    assert.match(start.data.streamId, /^mt_/);
    const id = start.data.streamId;

    const pcm = pcmBuffer(30);
    const chunk = 32000 * 2; // 1 s per chunk here; the glasses sends 30 s chunks
    for (let off = 0; off < pcm.length; off += chunk) {
      const c = await app.req('POST', `/suite/meetings/stream/${id}/chunk`, {
        raw: pcm.subarray(off, Math.min(off + chunk, pcm.length)),
        headers: { 'content-type': 'audio/pcm' },
      });
      assert.equal(c.res.status, 200);
    }
    const whileRecording = await app.req('GET', `/suite/meetings/${id}`);
    assert.equal(whileRecording.data.meeting.status, 'recording');
    assert.equal(whileRecording.data.waiting, true);

    const fin = await app.req('POST', `/suite/meetings/stream/${id}/finish`, {
      body: { bookmarks: [{ sec: 2, label: '사진 약속' }, { sec: 4 }] },
    });
    assert.equal(fin.res.status, 200);
    assert.equal(fin.data.discarded, false);
    assert.ok(Math.abs(fin.data.durationSec - 30) < 0.05);
    assert.equal(fin.data.bookmarks.length, 2);
    assert.equal(fin.data.bookmarks[0].label, '사진 약속');

    await app.app.suiteRoutes.store.waitForIdle();
    const detail = (await app.req('GET', `/suite/meetings/${id}`)).data.meeting;
    assert.equal(detail.status, 'done');
    assert.equal(detail.title, '제품 출시 회의'); // auto title replaced by AI suggestion
    assert.equal(detail.summary, ANALYSIS_FIXTURE.summary);
    assert.equal(detail.durationSec, 30);
    assert.equal(detail.mimeType, 'audio/wav');
    assert.equal(detail.speakers.length, 2);
    assert.deepEqual(detail.speakers.map((s) => s.name), ['화자 1', '화자 2']);
    assert.equal(detail.utterances.length, 3);
    assert.equal(detail.utterances[1].id, 'u2');
    assert.equal(detail.utterances[1].startSec, 12);
    assert.equal(detail.utterances[1].speakerName, '화자 2');
    assert.equal(detail.decisions[0].evidence[0].utteranceId, 'u3');
    assert.equal(detail.decisions[0].evidence[0].sec, 25);
    assert.equal(detail.actionItems[0].owner, '이서연');
    assert.equal(detail.actionItems[0].due, '오늘 오후 4시');
    assert.equal(detail.actionItems[0].evidence[0].utteranceId, 'u2');
    assert.equal(detail.actionItems[0].evidence[0].sec, 12);
    assert.equal(detail.openItems[0].evidence[0].utteranceId, 'u1');
    assert.equal(detail.keyMoments[0].sec, 12);
    assert.equal(detail.bookmarkCount, 2);
    assert.equal(detail.hasAudio, true);

    // Analysis prompt included the bookmarks and metadata
    const analysisCall = app.fetchImpl.calls.find((c) => c.system.includes('회의 녹음을 정밀하게'));
    assert.match(analysisCall.prompt, /사진 약속/);
    assert.match(analysisCall.prompt, /30초/);
    assert.equal(analysisCall.audioPart.inline_data.mime_type, 'audio/wav');

    // Audio is a valid WAV of 30 s at 16 kHz mono 16-bit: 44 + 30*32000 bytes
    const audio = await fetch(`${app.base}/suite/meetings/${id}/audio?code=${ACCESS_KEY}`);
    assert.equal(audio.status, 200);
    assert.equal(audio.headers.get('content-type'), 'audio/wav');
    assert.equal(audio.headers.get('accept-ranges'), 'bytes');
    const buf = Buffer.from(await audio.arrayBuffer());
    assert.equal(buf.length, 44 + 30 * 32000);
    assert.equal(buf.toString('ascii', 0, 4), 'RIFF');
    assert.equal(buf.readUInt32LE(24), 16000);
  } finally {
    await app.close();
  }
});

test('Meeting stream: ≤5 s recording is discarded automatically; cancel removes stream', async () => {
  const app = await startApp();
  try {
    const start = await app.req('POST', '/suite/meetings/stream/start', { body: { format: 'pcm' } });
    const id = start.data.streamId;
    await app.req('POST', `/suite/meetings/stream/${id}/chunk`, { raw: pcmBuffer(4), headers: { 'content-type': 'audio/pcm' } });
    const fin = await app.req('POST', `/suite/meetings/stream/${id}/finish`, { body: { bookmarks: [{ sec: 1 }] } });
    assert.equal(fin.res.status, 200);
    assert.equal(fin.data.discarded, true);
    assert.equal(fin.data.reason, 'too_short');
    assert.ok(Math.abs(fin.data.durationSec - 4) < 0.05);
    const after = await app.req('GET', `/suite/meetings/${id}`);
    assert.equal(after.res.status, 404);
    const list = await app.req('GET', '/suite/meetings');
    assert.equal(list.data.count, 0);

    // exactly 5 s → also discarded (5초 이하)
    const s2 = await app.req('POST', '/suite/meetings/stream/start', { body: { format: 'pcm' } });
    await app.req('POST', `/suite/meetings/stream/${s2.data.streamId}/chunk`, { raw: pcmBuffer(5), headers: { 'content-type': 'audio/pcm' } });
    const f2 = await app.req('POST', `/suite/meetings/stream/${s2.data.streamId}/finish`, { body: {} });
    assert.equal(f2.data.discarded, true);

    // 5.1 s is kept
    const s3 = await app.req('POST', '/suite/meetings/stream/start', { body: { format: 'pcm' } });
    await app.req('POST', `/suite/meetings/stream/${s3.data.streamId}/chunk`, { raw: pcmBuffer(5.1), headers: { 'content-type': 'audio/pcm' } });
    const f3 = await app.req('POST', `/suite/meetings/stream/${s3.data.streamId}/finish`, { body: {} });
    assert.equal(f3.data.discarded, false);
    await app.app.suiteRoutes.store.waitForIdle();

    // cancel while recording
    const s4 = await app.req('POST', '/suite/meetings/stream/start', { body: { format: 'pcm' } });
    await app.req('POST', `/suite/meetings/stream/${s4.data.streamId}/chunk`, { raw: pcmBuffer(2), headers: { 'content-type': 'audio/pcm' } });
    const cancel = await app.req('POST', `/suite/meetings/stream/${s4.data.streamId}/cancel`);
    assert.equal(cancel.data.cancelled, true);
    assert.equal((await app.req('GET', `/suite/meetings/${s4.data.streamId}`)).res.status, 404);
    assert.equal((await app.req('GET', '/suite/meetings')).data.count, 1);
  } finally {
    await app.close();
  }
});

test('Meeting upload: JSON base64 and raw body; ≤5 s WAV discarded', async () => {
  const app = await startApp();
  try {
    const wav = pcmToWav(pcmBuffer(8));
    const r = await app.req('POST', '/suite/meetings/upload', {
      body: { audioBase64: wav.toString('base64'), mimeType: 'audio/wav', title: '주간 회의', bookmarks: [{ sec: 3, label: '결정' }] },
    });
    assert.equal(r.res.status, 200);
    assert.equal(r.data.discarded, false);
    assert.equal(r.data.meeting.title, '주간 회의');
    const id = r.data.meeting.id;
    await app.app.suiteRoutes.store.waitForIdle();
    const detail = (await app.req('GET', `/suite/meetings/${id}`)).data.meeting;
    assert.equal(detail.status, 'done');
    assert.equal(detail.title, '주간 회의'); // user-provided title is kept
    assert.ok(Math.abs(detail.durationSec - 8) < 0.05);
    assert.equal(detail.bookmarks[0].label, '결정');

    // raw body upload with title in query
    const wav2 = pcmToWav(pcmBuffer(6));
    const raw = await app.req('POST', '/suite/meetings/upload?title=%EC%9D%8C%EC%84%B1%20%ED%9A%8C%EC%9D%98&bookmarks=1:first,4', {
      raw: wav2,
      headers: { 'content-type': 'audio/wav' },
    });
    assert.equal(raw.res.status, 200);
    assert.equal(raw.data.meeting.title, '음성 회의');
    await app.app.suiteRoutes.store.waitForIdle();

    // short WAV → discarded via header duration
    const shortWav = pcmToWav(pcmBuffer(4));
    const shortRes = await app.req('POST', '/suite/meetings/upload', {
      body: { audioBase64: shortWav.toString('base64'), mimeType: 'audio/wav' },
    });
    assert.equal(shortRes.data.discarded, true);
    assert.equal((await app.req('GET', '/suite/meetings')).data.count, 2);

    // durationSec query ≤5 → discarded even when compressed
    const shortRaw = await app.req('POST', '/suite/meetings/upload?durationSec=4', {
      raw: Buffer.from('fake webm bytes'),
      headers: { 'content-type': 'audio/webm' },
    });
    assert.equal(shortRaw.data.discarded, true);
  } finally {
    await app.close();
  }
});

// ------------------------------------------------------------------ Audio Range

test('GET /suite/meetings/:id/audio supports HTTP Range (206, open-ended, suffix, 416)', async () => {
  const app = await startApp();
  try {
    const wav = pcmToWav(pcmBuffer(7));
    const up = await app.req('POST', '/suite/meetings/upload', { body: { audioBase64: wav.toString('base64'), mimeType: 'audio/wav' } });
    const id = up.data.meeting.id;
    const total = wav.length;

    const full = await fetch(`${app.base}/suite/meetings/${id}/audio`, { headers: AUTH });
    assert.equal(full.status, 200);
    assert.equal(full.headers.get('content-length'), String(total));
    assert.equal(Buffer.from(await full.arrayBuffer()).length, total);

    const head = await fetch(`${app.base}/suite/meetings/${id}/audio`, { method: 'HEAD', headers: AUTH });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get('content-length'), String(total));

    // exact range
    const part = await fetch(`${app.base}/suite/meetings/${id}/audio`, { headers: { ...AUTH, Range: 'bytes=0-43' } });
    assert.equal(part.status, 206);
    assert.equal(part.headers.get('content-range'), `bytes 0-43/${total}`);
    assert.equal(part.headers.get('content-length'), '44');
    const partBuf = Buffer.from(await part.arrayBuffer());
    assert.equal(partBuf.toString('ascii', 0, 4), 'RIFF');

    // seek to 00:15 style mid-file offset, open-ended
    const mid = 15 * 32000 + 44 <= total ? 15 * 32000 + 44 : 100000;
    const open = await fetch(`${app.base}/suite/meetings/${id}/audio`, { headers: { ...AUTH, Range: `bytes=${mid}-` } });
    assert.equal(open.status, 206);
    assert.equal(open.headers.get('content-range'), `bytes ${mid}-${total - 1}/${total}`);
    assert.equal(Buffer.from(await open.arrayBuffer()).length, total - mid);

    // suffix range
    const suffix = await fetch(`${app.base}/suite/meetings/${id}/audio`, { headers: { ...AUTH, Range: 'bytes=-10' } });
    assert.equal(suffix.status, 206);
    assert.equal(suffix.headers.get('content-range'), `bytes ${total - 10}-${total - 1}/${total}`);
    assert.equal(Buffer.from(await suffix.arrayBuffer()).length, 10);

    // outside range → 416
    const bad = await fetch(`${app.base}/suite/meetings/${id}/audio`, { headers: { ...AUTH, Range: `bytes=${total + 10}-` } });
    assert.equal(bad.status, 416);
    assert.equal(bad.headers.get('content-range'), `bytes */${total}`);

    // ?code= auth on audio
    const viaCode = await fetch(`${app.base}/suite/meetings/${id}/audio?code=${ACCESS_KEY}`, { headers: { Range: 'bytes=44-143' } });
    assert.equal(viaCode.status, 206);
    assert.equal(Buffer.from(await viaCode.arrayBuffer()).length, 100);

    // without auth → 401
    const noAuth = await fetch(`${app.base}/suite/meetings/${id}/audio`);
    assert.equal(noAuth.status, 401);
  } finally {
    await app.close();
  }
});

// ------------------------------------------------------------------ speakers / resummarize / ask

test('PATCH speakers renames speakers and reassigns individual utterances', async () => {
  const app = await startApp();
  try {
    const { id } = await createMeetingByStream(app);
    const r = await app.req('PATCH', `/suite/meetings/${id}/speakers`, {
      body: { mapping: { '화자 1': '김팀장', '화자 2': '이서연' } },
    });
    assert.equal(r.res.status, 200);
    assert.deepEqual(r.data.meeting.speakers.map((s) => s.name), ['김팀장', '이서연']);
    assert.equal(r.data.meeting.utterances[0].speakerName, '김팀장');
    assert.equal(r.data.meeting.utterances[1].speakerName, '이서연');
    // ids stay intact for evidence
    assert.equal(r.data.meeting.utterances[1].speaker, '화자 2');

    // reassign utterance u1 to the speaker currently displayed as 이서연 (id 화자 2)
    const r2 = await app.req('PATCH', `/suite/meetings/${id}/speakers`, {
      body: { utterances: [{ id: 'u1', speaker: '이서연' }] },
    });
    assert.equal(r2.data.meeting.utterances[0].speaker, '화자 2');
    assert.equal(r2.data.meeting.utterances[0].speakerName, '이서연');

    // array form for rename
    const r3 = await app.req('PATCH', `/suite/meetings/${id}/speakers`, { body: { speakers: [{ id: '화자 1', name: '박부장' }] } });
    assert.equal(r3.data.meeting.speakers.find((s) => s.id === '화자 1').name, '박부장');

    // empty name resets to the id label
    const r4 = await app.req('PATCH', `/suite/meetings/${id}/speakers`, { body: { mapping: { '화자 1': '' } } });
    assert.equal(r4.data.meeting.speakers.find((s) => s.id === '화자 1').name, '화자 1');
  } finally {
    await app.close();
  }
});

test('POST resummarize excludes a whole speaker or individual utterances and re-summarizes', async () => {
  const app = await startApp();
  try {
    const { id } = await createMeetingByStream(app);

    // exclude speaker 화자 2
    const r = await app.req('POST', `/suite/meetings/${id}/resummarize`, { body: { excludeSpeakers: ['화자 2'] } });
    assert.equal(r.res.status, 200);
    assert.equal(r.data.meeting.summary, '제외된 발언을 뺀 다시 정리한 요약입니다.');
    assert.equal(r.data.includedCount, 2);
    assert.deepEqual(r.data.meeting.excluded.speakers, ['화자 2']);
    assert.equal(r.data.meeting.utterances[1].excluded, true);
    assert.equal(r.data.meeting.utterances[0].excluded, false);
    assert.ok(r.data.meeting.resummarizedAt > 0);
    // the Gemini prompt for resummarize did not include the excluded utterance u2
    const resCall = app.fetchImpl.calls.at(-1);
    assert.match(resCall.prompt, /\[u1\]/);
    assert.doesNotMatch(resCall.prompt, /\[u2\] 제품 사진은/);
    // evidence regenerated points to an included utterance
    assert.equal(r.data.meeting.decisions[0].evidence[0].utteranceId, 'u1');
    assert.equal(r.data.meeting.decisions[0].evidence[0].sec, 0);

    // exclude individual utterance u1 (no speaker)
    const r2 = await app.req('POST', `/suite/meetings/${id}/resummarize`, { body: { excludeUtteranceIds: ['u1'] } });
    assert.equal(r2.res.status, 200);
    assert.deepEqual(r2.data.meeting.excluded.utteranceIds, ['u1']);
    assert.equal(r2.data.meeting.utterances[0].excluded, true);

    // excluding everything → 400 and previous exclusion restored
    const r3 = await app.req('POST', `/suite/meetings/${id}/resummarize`, {
      body: { excludeSpeakers: ['화자 1', '화자 2'], excludeUtteranceIds: [] },
    });
    assert.equal(r3.res.status, 400);
    assert.equal(r3.data.error, 'no_utterances_remaining');
    const after = (await app.req('GET', `/suite/meetings/${id}`)).data.meeting;
    assert.deepEqual(after.excluded.utteranceIds, ['u1']);

    // reset exclusions
    const r4 = await app.req('POST', `/suite/meetings/${id}/resummarize`, { body: { excludeSpeakers: [], excludeUtteranceIds: [] } });
    assert.equal(r4.res.status, 200);
    assert.equal(r4.data.includedCount, 3);
    assert.equal(r4.data.meeting.utterances.every((u) => u.excluded === false), true);
  } finally {
    await app.close();
  }
});

test('analysis history: every analysis / re-summary is a new version; 대표 can be switched', async () => {
  const app = await startApp();
  try {
    const { id, detail: initial } = await createMeetingByStream(app);
    // initial audio analysis → 분석 1
    assert.equal(initial.analyses.length, 1);
    assert.equal(initial.analyses[0].label, '분석 1');
    assert.equal(initial.analyses[0].isPrimary, true);
    assert.equal(initial.analyses[0].source, 'audio');
    assert.equal(initial.analyses[0].includedCount, 3);
    assert.equal(initial.analyses[0].excludedCount, 0);
    assert.equal(initial.primaryAnalysisId, initial.analyses[0].id);
    const an1 = initial.analyses[0].id;

    // re-summarize excluding one speaker → 분석 2 (대표), 분석 1 stays untouched
    const r = await app.req('POST', `/suite/meetings/${id}/resummarize`, { body: { excludeSpeakers: ['화자 2'] } });
    assert.equal(r.res.status, 200);
    const m2 = r.data.meeting;
    assert.equal(m2.analyses.length, 2);
    assert.equal(r.data.analysisId, m2.analyses[1].id);
    assert.equal(m2.analyses[1].label, '분석 2');
    assert.equal(m2.analyses[1].isPrimary, true);
    assert.equal(m2.analyses[1].source, 'resummarize');
    assert.equal(m2.analyses[1].includedCount, 2);
    assert.equal(m2.analyses[1].excludedCount, 1);
    assert.deepEqual(m2.analyses[1].excluded.speakers, ['화자 2']);
    // 분석 1 was not overwritten
    assert.equal(m2.analyses[0].isPrimary, false);
    assert.equal(m2.analyses[0].summary, ANALYSIS_FIXTURE.summary);
    assert.equal(m2.analyses[0].includedCount, 3);
    assert.equal(m2.analyses[0].excludedCount, 0);
    assert.equal(m2.analyses[0].decisions[0].text, '배경이 밝은 첫 번째 사진을 쓴다.');
    // headline fields follow 분석 2
    assert.equal(m2.summary, '제외된 발언을 뺀 다시 정리한 요약입니다.');
    assert.equal(m2.primaryAnalysisId, m2.analyses[1].id);
    const an2 = m2.analyses[1].id;

    // switch 대표 back to 분석 1
    const sel = await app.req('POST', `/suite/meetings/${id}/analyses/${an1}/select`);
    assert.equal(sel.res.status, 200);
    const m3 = sel.data.meeting;
    assert.equal(m3.primaryAnalysisId, an1);
    assert.equal(m3.analyses[0].isPrimary, true);
    assert.equal(m3.analyses[1].isPrimary, false);
    assert.equal(m3.summary, ANALYSIS_FIXTURE.summary);
    assert.deepEqual(m3.excluded, { speakers: [], utteranceIds: [] });
    assert.equal(m3.utterances.every((u) => u.excluded === false), true);

    // switching back to 분석 2 restores the exclusion view
    const sel2 = await app.req('POST', `/suite/meetings/${id}/analyses/${an2}/select`);
    assert.equal(sel2.data.primaryAnalysisId, an2);
    assert.equal(sel2.data.meeting.utterances[1].excluded, true);

    // unknown analysis id → 404
    const bad = await app.req('POST', `/suite/meetings/${id}/analyses/an_nope/select`);
    assert.equal(bad.res.status, 404);

    // re-analyzing the original audio appends 분석 3 (대표)
    await app.req('POST', `/suite/meetings/${id}/analyze`);
    await app.app.suiteRoutes.store.waitForIdle();
    const m4 = (await app.req('GET', `/suite/meetings/${id}`)).data.meeting;
    assert.equal(m4.analyses.length, 3);
    assert.equal(m4.analyses[2].label, '분석 3');
    assert.equal(m4.primaryAnalysisId, m4.analyses[2].id);
    assert.equal(m4.summary, ANALYSIS_FIXTURE.summary);
    assert.equal(m4.analyses[0].summary, ANALYSIS_FIXTURE.summary);
    assert.equal(m4.analyses[1].summary, '제외된 발언을 뺀 다시 정리한 요약입니다.');

    // persistence: versions survive a server restart
    const reopened = await startApp({ suiteDbPath: path.join(app.dir, 'suite-db.json'), suiteAudioDir: path.join(app.dir, 'audio') });
    try {
      const persisted = (await reopened.req('GET', `/suite/meetings/${id}`)).data.meeting;
      assert.equal(persisted.analyses.length, 3);
      assert.equal(persisted.primaryAnalysisId, m4.primaryAnalysisId);
    } finally {
      await reopened.close();
    }
  } finally {
    await app.close();
  }
});

test('meeting detail includes group folder info (묶음명 · 회차) when the meeting is in a group', async () => {
  const app = await startApp();
  try {
    const m1 = await createMeetingByStream(app);
    const m2 = await createMeetingByStream(app);
    assert.equal(m1.detail.groupInfo, null);
    const created = await app.req('POST', '/suite/groups', { body: { name: '어린이집 상담', meetingIds: [m1.id, m2.id] } });
    const gid = created.data.group.id;
    const d1 = (await app.req('GET', `/suite/meetings/${m1.id}`)).data.meeting;
    const d2 = (await app.req('GET', `/suite/meetings/${m2.id}`)).data.meeting;
    assert.deepEqual(d1.groupInfo, { id: gid, name: '어린이집 상담', order: 1, total: 2 });
    assert.equal(d2.groupInfo.order, 2);
    // reorder changes 회차
    await app.req('PATCH', `/suite/groups/${gid}`, { body: { meetingIds: [m2.id, m1.id] } });
    const d1b = (await app.req('GET', `/suite/meetings/${m1.id}`)).data.meeting;
    assert.equal(d1b.groupInfo.order, 2);
  } finally {
    await app.close();
  }
});

test('GET /suite/meetings?q= searches title, folder, summary, decisions, to-dos, open items, speakers and transcript', async () => {
  const app = await startApp();
  try {
    const m1 = await createMeetingByStream(app);
    const m2 = await createMeetingByStream(app);
    await app.req('PATCH', `/suite/meetings/${m2.id}`, { body: { title: 'Product Launch Review' } });
    await app.req('PATCH', `/suite/meetings/${m1.id}/speakers`, {
      body: { speakers: [{ id: '화자 2', name: '이서연' }] },
    });
    const group = await app.req('POST', '/suite/groups', { body: { name: '어린이집 상담', meetingIds: [m1.id] } });
    assert.equal(group.res.status, 200);

    // 1) transcript + summary + decision + to-do snippets with timestamps
    //    (both meetings share the same analysis fixture, so both match)
    const byPhoto = await app.req('GET', `/suite/meetings?q=${encodeURIComponent('사진')}`);
    assert.equal(byPhoto.res.status, 200);
    assert.equal(byPhoto.data.count, 2);
    assert.equal(byPhoto.data.query, '사진');
    const hit = byPhoto.data.meetings.find((m) => m.id === m1.id);
    assert.ok(hit);
    assert.ok(hit.matchCount >= 5);
    const kinds = new Set(hit.matches.map((x) => x.kind));
    for (const kind of ['summary', 'action', 'decision', 'utterance']) assert.ok(kinds.has(kind), `missing ${kind}`);
    const uttMatch = hit.matches.find((x) => x.kind === 'utterance' && /제품 사진은/.test(x.text));
    assert.equal(uttMatch.sec, 12);
    assert.equal(uttMatch.speaker, '이서연');
    assert.ok(uttMatch.utteranceId);
    const actionMatch = hit.matches.find((x) => x.kind === 'action');
    assert.equal(actionMatch.sec, 12);
    assert.equal(actionMatch.speaker, '이서연');

    // 2) case-insensitive title search (English)
    const byTitle = await app.req('GET', '/suite/meetings?q=product%20launch');
    assert.equal(byTitle.data.count, 1);
    assert.equal(byTitle.data.meetings[0].id, m2.id);
    assert.ok(byTitle.data.meetings[0].matches.some((x) => x.kind === 'title'));

    // 3) renamed speaker name is searchable
    const bySpeaker = await app.req('GET', `/suite/meetings?q=${encodeURIComponent('이서연')}`);
    assert.equal(bySpeaker.data.count, 2);
    const speakerHit = bySpeaker.data.meetings.find((m) => m.id === m1.id);
    assert.ok(speakerHit.matches.some((x) => x.kind === 'speaker' && x.text === '이서연'));
    assert.ok(speakerHit.matches.some((x) => x.kind === 'utterance' && x.speaker === '이서연'));

    // 4) folder (묶음) name is searchable
    const byGroup = await app.req('GET', `/suite/meetings?q=${encodeURIComponent('어린이집')}`);
    assert.equal(byGroup.data.count, 1);
    assert.equal(byGroup.data.meetings[0].id, m1.id);
    assert.ok(byGroup.data.meetings[0].matches.some((x) => x.kind === 'group'));

    // 5) multiple terms are AND-ed; a term that is missing excludes the meeting
    const both = await app.req('GET', `/suite/meetings?q=${encodeURIComponent('사진 4시')}`);
    assert.equal(both.data.count, 2);
    const none = await app.req('GET', `/suite/meetings?q=${encodeURIComponent('사진 없는단어')}`);
    assert.equal(none.data.count, 0);
    assert.equal(none.data.meetings.length, 0);

    // 6) plain list (no q) is unchanged and carries no search metadata
    const plain = await app.req('GET', '/suite/meetings');
    assert.equal(plain.data.count, 2);
    assert.equal(plain.data.meetings[0].matches, undefined);

    // 7) blank q behaves like no search
    const blank = await app.req('GET', '/suite/meetings?q=%20%20');
    assert.equal(blank.data.count, 2);
  } finally {
    await app.close();
  }
});

test('Live defaults to chat when mode is omitted, even with a legacy stored translate setting', async () => {
  const app = await startApp();
  try {
    // Store a legacy translate mode through the (backward-compatible) settings API
    const legacy = await app.req('POST', '/suite/live/settings', { body: { mode: 'translate', pair: 'ko-en' } });
    assert.equal(legacy.data.settings.mode, 'translate');

    // Omitting mode must still run a normal chat exchange
    const r = await app.req('POST', '/suite/live/text', { body: { text: '오늘 일정 알려줘' } });
    assert.equal(r.res.status, 200);
    assert.equal(r.data.mode, 'chat');
    assert.equal(r.data.reply.text, '좋아요, 바로 알려드릴게요.');
    assert.equal(r.data.translation, undefined);

    // Explicit legacy translate still works for old app builds
    const t = await app.req('POST', '/suite/live/text', { body: { text: '안녕하세요', mode: 'translate', pair: 'ko-en' } });
    assert.equal(t.data.mode, 'translate');
    assert.equal(t.data.translation, 'Hello, how are you?');
  } finally {
    await app.close();
  }
});

test('POST /meetings/:id/ask answers with evidence timestamps; keyword fallback without key', async () => {
  const app = await startApp();
  try {
    const { id } = await createMeetingByStream(app);
    const r = await app.req('POST', `/suite/meetings/${id}/ask`, { body: { question: '제품 사진은 누가 언제까지 보내?' } });
    assert.equal(r.res.status, 200);
    assert.equal(r.data.source, 'gemini');
    assert.equal(r.data.answer, '이서연 님이 오늘 오후 4시까지 제품 사진을 보내기로 했습니다.');
    assert.equal(r.data.evidence[0].utteranceId, 'u2');
    assert.equal(r.data.evidence[0].sec, 12);
    assert.match(r.data.evidence[0].quote, /제품 사진/);

    const bad = await app.req('POST', `/suite/meetings/${id}/ask`, { body: { question: '' } });
    assert.equal(bad.res.status, 400);

    // Gemini fails → keyword fallback (still 200)
    const failApp = await startApp({ fetchImpl: makeFakeGemini({ askFail: true }) });
    try {
      const r2 = await (await createMeetingByStream(failApp)).detail;
      const fb = await failApp.req('POST', `/suite/meetings/${r2.id}/ask`, { body: { question: '사진' } });
      assert.equal(fb.res.status, 200);
      assert.equal(fb.data.source, 'fallback');
      assert.match(fb.data.answer, /관련 발언/);
    } finally {
      await failApp.close();
    }
  } finally {
    await app.close();
  }
});

test('POST /suite/ask (기록몽): answers across every meeting with evidence; keyword fallback', async () => {
  const app = await startApp();
  try {
    const m1 = await createMeetingByStream(app);
    const m2 = await createMeetingByStream(app);
    await app.req('PATCH', `/suite/meetings/${m1.id}`, { body: { title: '어린이집 상담 회의' } });
    await app.req('PATCH', `/suite/meetings/${m2.id}`, { body: { title: '제품 출시 회의' } });

    const r = await app.req('POST', '/suite/ask', { body: { question: '제품 사진은 누가 언제까지 보내?' } });
    assert.equal(r.res.status, 200);
    assert.equal(r.data.source, 'gemini');
    assert.match(r.data.answer, /제품 사진/);
    assert.equal(r.data.evidence.length, 1);
    const ev = r.data.evidence[0];
    assert.ok([m1.id, m2.id].includes(ev.meetingId));
    assert.equal(ev.title, ev.meetingId === m2.id ? '제품 출시 회의' : '어린이집 상담 회의');
    assert.equal(typeof ev.recordedAt, 'string');
    assert.equal(ev.sec, 12);
    assert.equal(ev.speaker, '화자 2');
    assert.match(ev.quote, /제품 사진/);

    // The prompt sent to Gemini carries every meeting's context (title, summary, transcript)
    const call = app.fetchImpl.calls.at(-1);
    assert.match(call.system, /전체 회의록에서/);
    assert.match(call.prompt, /어린이집 상담 회의/);
    assert.match(call.prompt, /제품 출시 회의/);
    assert.match(call.prompt, /### \[M1\]/);
    assert.match(call.prompt, /제품 사진은 제가 오늘 오후 4시까지 보내겠습니다/);
    assert.match(call.prompt, /질문: 제품 사진은 누가 언제까지 보내\?/);

    const bad = await app.req('POST', '/suite/ask', { body: { question: '   ' } });
    assert.equal(bad.res.status, 400);
    const noAuth = await app.req('POST', '/suite/ask', { body: { question: '제품' }, auth: false });
    assert.equal(noAuth.res.status, 401);

    // Gemini fails → keyword fallback (still 200)
    const failApp = await startApp({ fetchImpl: makeFakeGemini({ globalAskFail: true }) });
    try {
      await createMeetingByStream(failApp);
      const fb = await failApp.req('POST', '/suite/ask', { body: { question: '제품 사진' } });
      assert.equal(fb.res.status, 200);
      assert.equal(fb.data.source, 'fallback');
      assert.match(fb.data.answer, /키워드 검색/);
      assert.ok(fb.data.evidence.length >= 1);
      assert.equal(fb.data.evidence[0].sec, 12);
      assert.match(fb.data.evidence[0].quote, /제품 사진/);
    } finally {
      await failApp.close();
    }

    // No Gemini key → keyword fallback; empty DB → friendly answer
    const noKeyApp = await startApp({ suiteGeminiApiKey: '' });
    try {
      const empty = await noKeyApp.req('POST', '/suite/ask', { body: { question: '어린이집 코약 얘기' } });
      assert.equal(empty.res.status, 200);
      assert.equal(empty.data.source, 'empty');
      assert.equal(empty.data.evidence.length, 0);

      await noKeyApp.req('POST', '/suite/backup/import', {
        body: {
          mode: 'merge',
          data: {
            meetings: [
              {
                id: 'mt_kids',
                title: '어린이집 상담',
                createdAt: Date.now(),
                summary: '아이 기침과 코약 처방 이야기를 나눴다.',
                utterances: [{ startSec: 5, speaker: '화자 1', text: '어린이집에서 코약을 처방받았어요.' }],
              },
            ],
            groups: [],
          },
        },
      });
      const fb = await noKeyApp.req('POST', '/suite/ask', { body: { query: '어린이집 코약 얘기' } });
      assert.equal(fb.res.status, 200);
      assert.equal(fb.data.source, 'fallback');
      assert.match(fb.data.answer, /어린이집 상담/);
      assert.equal(fb.data.evidence[0].meetingId, 'mt_kids');
      assert.equal(fb.data.evidence[0].title, '어린이집 상담');
      assert.equal(fb.data.evidence[0].sec, 5);
      assert.equal(fb.data.evidence[0].speaker, '화자 1');
      assert.match(fb.data.evidence[0].quote, /코약/);
    } finally {
      await noKeyApp.close();
    }
  } finally {
    await app.close();
  }
});

test('meeting detail PATCH title, bookmarks endpoint, markdown, delete, re-analyze', async () => {
  const app = await startApp();
  try {
    const { id } = await createMeetingByStream(app);
    const patch = await app.req('PATCH', `/suite/meetings/${id}`, { body: { title: '새 제목' } });
    assert.equal(patch.data.meeting.title, '새 제목');
    assert.equal(patch.data.meeting.titleAuto, false);

    const bm = await app.req('POST', `/suite/meetings/${id}/bookmarks`, { body: { sec: 4.2, label: '추가 표시' } });
    assert.equal(bm.data.meeting.bookmarks.at(-1).label, '추가 표시');

    const md = await app.req('GET', `/suite/meetings/${id}/markdown`);
    assert.equal(md.res.status, 200);
    const mdText = md.data.toString('utf8');
    assert.match(mdText, /^# 새 제목/);
    assert.match(mdText, /## 결정 사항/);
    assert.match(mdText, /제품 사진 전달 — 담당: 이서연 · 기한: 오늘 오후 4시/);
    assert.match(mdText, /\[00:12\] 화자 2: 제품 사진은 제가 오늘 오후 4시까지 보내겠습니다\./);

    const mdViaCode = await fetch(`${app.base}/suite/meetings/${id}/markdown?code=${ACCESS_KEY}`);
    assert.equal(mdViaCode.status, 200);

    const re = await app.req('POST', `/suite/meetings/${id}/analyze`);
    assert.equal(re.res.status, 202);
    await app.app.suiteRoutes.store.waitForIdle();
    const after = (await app.req('GET', `/suite/meetings/${id}`)).data.meeting;
    assert.equal(after.status, 'done');
    assert.equal(after.title, '새 제목'); // manual title kept on re-analysis

    const del = await app.req('DELETE', `/suite/meetings/${id}`);
    assert.equal(del.data.deleted, id);
    assert.equal((await app.req('GET', `/suite/meetings/${id}`)).res.status, 404);
    assert.equal(fs.existsSync(path.join(app.dir, 'audio', `${id}.wav`)), false);
  } finally {
    await app.close();
  }
});

test('analysis error is surfaced with status=error; no Gemini key → error message', async () => {
  const failApp = await startApp({ fetchImpl: makeFakeGemini({ analysisFail: true }) });
  try {
    const { detail } = await createMeetingByStream(failApp);
    assert.equal(detail.status, 'error');
    assert.match(detail.error, /Gemini request failed \(HTTP 500\)/);
    const retry = await failApp.req('POST', `/suite/meetings/${detail.id}/analyze`);
    assert.equal(retry.res.status, 202);
    await failApp.app.suiteRoutes.store.waitForIdle();
  } finally {
    await failApp.close();
  }

  const noKey = await startApp({ suiteGeminiApiKey: '' });
  try {
    const { detail } = await createMeetingByStream(noKey);
    assert.equal(detail.status, 'error');
    assert.match(detail.error, /GEMINI_API_KEY/);
  } finally {
    await noKey.close();
  }
});

// ------------------------------------------------------------------ Groups

test('groups: create, list, patch membership, summarize with Gemini, delete', async () => {
  const app = await startApp();
  try {
    const m1 = await createMeetingByStream(app);
    const m2 = await createMeetingByStream(app);

    const noName = await app.req('POST', '/suite/groups', { body: { name: '', meetingIds: [m1.id] } });
    assert.equal(noName.res.status, 400);

    const created = await app.req('POST', '/suite/groups', { body: { name: '4월 독일 출장', meetingIds: [m1.id, 'mt_unknown'] } });
    assert.equal(created.res.status, 200);
    assert.deepEqual(created.data.group.meetingIds, [m1.id]);
    const gid = created.data.group.id;

    const list = await app.req('GET', '/suite/groups');
    assert.equal(list.data.count, 1);
    assert.equal(list.data.groups[0].meetings.length, 1);

    const patched = await app.req('PATCH', `/suite/groups/${gid}`, { body: { addMeetingIds: [m2.id], name: '독일 출장 준비' } });
    assert.equal(patched.data.group.name, '독일 출장 준비');
    assert.equal(patched.data.group.meetingIds.length, 2);

    const sum = await app.req('POST', `/suite/groups/${gid}/summarize`);
    assert.equal(sum.res.status, 200);
    assert.equal(sum.data.group.summary, '두 회의를 아우른 종합 요약입니다.');
    assert.equal(sum.data.group.decisions[0].text, '종합 결정');
    assert.equal(sum.data.group.actionItems[0].owner, '김팀장');
    assert.equal(sum.data.group.openItems[0].text, '예산 확정 미정');
    assert.ok(sum.data.group.summarizedAt > 0);
    const prompt = app.fetchImpl.calls.at(-1).prompt;
    assert.match(prompt, /4월 독일 출장|독일 출장 준비/);
    assert.match(prompt, /제품 출시 회의/);

    const removed = await app.req('PATCH', `/suite/groups/${gid}`, { body: { removeMeetingIds: [m1.id] } });
    assert.deepEqual(removed.data.group.meetingIds, [m2.id]);

    const del = await app.req('DELETE', `/suite/groups/${gid}`);
    assert.equal(del.data.deleted, gid);
    assert.equal((await app.req('GET', '/suite/groups')).data.count, 0);
  } finally {
    await app.close();
  }
});

test('group summarize with no key → 503; empty group → 400', async () => {
  const app = await startApp({ suiteGeminiApiKey: '' });
  try {
    const m = await createMeetingByStream(app);
    const created = await app.req('POST', '/suite/groups', { body: { name: '빈 묶음', meetingIds: [] } });
    const gid = created.data.group.id;
    const empty = await app.req('POST', `/suite/groups/${gid}/summarize`);
    assert.equal(empty.res.status, 400);
    assert.equal(empty.data.error, 'no_meetings');
    await app.req('PATCH', `/suite/groups/${gid}`, { body: { addMeetingIds: [m.id] } });
    const noKey = await app.req('POST', `/suite/groups/${gid}/summarize`);
    assert.equal(noKey.res.status, 503);
  } finally {
    await app.close();
  }
});

// ------------------------------------------------------------------ Backup

test('backup export/import restores meetings, groups and live history (with optional audio)', async () => {
  const app = await startApp();
  let backup;
  let audioBackup;
  try {
    const { id } = await createMeetingByStream(app);
    await app.req('POST', '/suite/live/text', { body: { text: '안녕', mode: 'chat' } });
    await app.req('POST', '/suite/groups', { body: { name: '테스트 묶음', meetingIds: [id] } });

    const exp = await app.req('GET', '/suite/backup');
    assert.equal(exp.res.status, 200);
    backup = exp.data;
    assert.equal(backup.data.meetings.length, 1);
    assert.equal(backup.data.meetings[0].utterances.length, 3);
    assert.equal(backup.data.groups.length, 1);
    assert.equal(backup.data.live.messages.length, 2);
    assert.equal(backup.data.meetings[0].audioBase64, undefined);

    const expAudio = await app.req('GET', '/suite/backup?audio=1');
    audioBackup = expAudio.data;
    assert.ok(audioBackup.data.meetings[0].audioBase64.length > 1000);
  } finally {
    await app.close();
  }

  // restore into a fresh server (metadata only → meeting kept without audio file)
  const fresh = await startApp();
  try {
    const imp = await fresh.req('POST', '/suite/backup/import', { body: backup });
    assert.equal(imp.res.status, 200);
    assert.equal(imp.data.imported.meetings, 1);
    assert.equal(imp.data.imported.groups, 1);
    const meetings = await fresh.req('GET', '/suite/meetings');
    assert.equal(meetings.data.count, 1);
    const mid = meetings.data.meetings[0].id;
    const detail = (await fresh.req('GET', `/suite/meetings/${mid}`)).data.meeting;
    assert.equal(detail.utterances.length, 3);
    assert.equal(detail.summary, ANALYSIS_FIXTURE.summary);
    assert.equal(detail.hasAudio, false);
    const live = await fresh.req('GET', '/suite/live/state');
    assert.equal(live.data.messages.length, 2);
    const groups = await fresh.req('GET', '/suite/groups');
    assert.equal(groups.data.count, 1);
    // markdown still works from restored text
    const md = await fresh.req('GET', `/suite/meetings/${mid}/markdown`);
    assert.match(md.data.toString('utf8'), /제품 출시 회의/);

    // replace mode with audio backup → audio restored too
    const imp2 = await fresh.req('POST', '/suite/backup/import', { body: { ...audioBackup, mode: 'replace' } });
    assert.equal(imp2.data.mode, 'replace');
    const hasAudio = await fetch(`${fresh.base}/suite/meetings/${mid}/audio`, { headers: AUTH });
    assert.equal(hasAudio.status, 200);
    assert.equal(hasAudio.headers.get('content-type'), 'audio/wav');

    const bad = await fresh.req('POST', '/suite/backup/import', { body: { nope: true } });
    assert.equal(bad.res.status, 400);
  } finally {
    await fresh.close();
  }
});

// ------------------------------------------------------------------ Files API for large audio

test('large audio goes through the Gemini Files API (upload, file_data, delete)', async () => {
  const app = await startApp({ appOptions: { suiteUploadThresholdBytes: 1024 } });
  try {
    const wav = pcmToWav(pcmBuffer(6)); // 192 KB > 1 KB threshold
    const up = await app.req('POST', '/suite/meetings/upload', { body: { audioBase64: wav.toString('base64'), mimeType: 'audio/wav' } });
    assert.equal(up.data.discarded, false);
    await app.app.suiteRoutes.store.waitForIdle();
    const detail = (await app.req('GET', `/suite/meetings/${up.data.meeting.id}`)).data.meeting;
    assert.equal(detail.status, 'done');

    const genCall = app.fetchImpl.calls.find((c) => c.system.includes('회의 녹음을 정밀하게'));
    assert.equal(genCall.audioPart.file_data.file_uri, 'https://files.example/test-upload');
    assert.equal(genCall.audioPart.file_data.mime_type, 'audio/wav');
    assert.equal(genCall.audioPart.inline_data, undefined);

    assert.equal(app.fetchImpl.uploadCalls.length, 3); // start, upload, delete
    assert.equal(app.fetchImpl.uploadCalls[0].method, 'POST');
    assert.equal(app.fetchImpl.uploadCalls[1].bytes, wav.length);
    assert.equal(app.fetchImpl.uploadCalls[2].method, 'DELETE');
  } finally {
    await app.close();
  }
});

// ------------------------------------------------------------------ misc errors

test('unknown suite routes and bad requests return JSON errors', async () => {
  const app = await startApp();
  try {
    assert.equal((await app.req('GET', '/suite/nope')).res.status, 404);
    assert.equal((await app.req('POST', '/suite/live/text', { body: {} })).res.status, 400);
    assert.equal((await app.req('GET', '/suite/meetings/missing')).res.status, 404);
    assert.equal((await app.req('POST', '/suite/meetings/missing/ask', { body: { question: '?' } })).res.status, 404);
    assert.equal((await app.req('POST', '/suite/meetings/stream/missing/chunk', { raw: Buffer.from('x') })).res.status, 404);
    assert.equal((await app.req('GET', '/suite/live/state?afterSeq=abc')).res.status, 400);
    assert.equal((await app.req('GET', '/suite/live/state?limit=0')).res.status, 400);
    const opt = await fetch(`${app.base}/suite/live/text`, { method: 'OPTIONS' });
    assert.equal(opt.status, 204);
    assert.match(opt.headers.get('access-control-allow-methods'), /PATCH/);

    // path traversal in static files is refused
    const trav = await fetch(`${app.base}/suite/..%2f..%2fpackage.json`);
    assert.equal(trav.status, 404);
  } finally {
    await app.close();
  }
});
