'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../src/app');
const {
  CAPTURE_WAIT_TIMEOUT_MESSAGE,
  CAPTURE_WINDOW_MS,
  MAX_PHOTO_BYTES,
  PHOTO_TTL_MS,
  PHOTO_WAIT_TIMEOUT_MESSAGE,
  isCaptureRequest,
  isPhotoQuestion,
  isScreenshotPath,
  isShortPhotoFollowUp,
  sniffImageMime,
} = require('../src/pickle-routes');

const ACCESS_KEY = 'call-assistant-test-key-1234';
const AUTH = { 'x-access-key': ACCESS_KEY };

// 2026-12-27 10:00 KST
const START = Date.UTC(2026, 11, 27, 1, 0, 0);

const PNG_BYTES = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from('fake-png-body'),
]);
const JPEG_BYTES = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('fake-jpeg-body')]);
const WEBP_BYTES = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBPVP8 '), Buffer.from('xx')]);
const HEIC_BYTES = Buffer.concat([Buffer.alloc(4), Buffer.from('ftypheic'), Buffer.from('heic-body')]);

function tmpPath(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'call-assistant-pickle-photo-'));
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
 * answer requests (system_instruction present) get `answers` in order (last repeats).
 */
function makeFakeGemini({ transcript = '이게 뭐야?', answers = ['사진 속은 이렇게 보여요.'], fail = false } = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    const kind = body.system_instruction ? 'answer' : 'transcribe';
    calls.push({ url: String(url), kind, body, headers: init.headers });
    if (fail) return { ok: false, status: 500, text: async () => JSON.stringify({ error: { message: 'boom' } }) };
    if (kind === 'transcribe') return geminiResponse(transcript);
    const answerCalls = calls.filter((c) => c.kind === 'answer');
    return geminiResponse(answers[Math.min(answerCalls.length - 1, answers.length - 1)]);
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

async function api(base, method, p, { body, headers, rawBody, contentType } = {}) {
  const init = { method, headers: { ...(headers || {}) } };
  if (body !== undefined) {
    init.headers['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  } else if (rawBody !== undefined) {
    if (contentType) init.headers['content-type'] = contentType;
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
  return { status: res.status, json, text };
}

function makeClock(start = START) {
  let t = start;
  const now = () => t;
  now.advance = (ms) => {
    t += ms;
  };
  return now;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(check, { timeoutMs = 2000, stepMs = 15 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await sleep(stepMs);
  }
}

test('photo classification helpers recognize capture requests, photo questions and screenshot paths', () => {
  assert.equal(isCaptureRequest('캡처 봐 줘'), true);
  assert.equal(isCaptureRequest('화면 봐'), true);
  assert.equal(isCaptureRequest('화면 봐줘'), true);
  assert.equal(isCaptureRequest('스크린샷'), true);
  assert.equal(isCaptureRequest('스크린샷 찍었어'), false);
  assert.equal(isCaptureRequest('이번 주 일정 뭐 있어?'), false);
  assert.equal(isCaptureRequest('오늘 점심 뭐 먹지?'), false);

  assert.equal(isPhotoQuestion('이게 뭐야'), true);
  assert.equal(isPhotoQuestion('이거 뭐야'), true);
  assert.equal(isPhotoQuestion('문제 풀어 줘'), true);
  assert.equal(isPhotoQuestion('얼마야?'), true);
  assert.equal(isPhotoQuestion('칼로리는?'), true);
  assert.equal(isPhotoQuestion('이거 번역해 줘'), true);
  assert.equal(isPhotoQuestion('사진 찍었어'), true);
  assert.equal(isPhotoQuestion('방금 올렸어'), true);
  assert.equal(isPhotoQuestion('이번 주 일정 뭐 있어?'), false);
  assert.equal(isPhotoQuestion('오늘 점심 뭐 먹지?'), false);
  assert.equal(isPhotoQuestion('SPY 몇 주 있어?'), false);

  assert.equal(isShortPhotoFollowUp('얼마야?'), true);
  assert.equal(isShortPhotoFollowUp('이번 주 일정 뭐 있어?'), false);
  assert.equal(isShortPhotoFollowUp('오늘 통화 내용 알려줘'), false);
  assert.equal(isShortPhotoFollowUp('주식 지금 얼마야'), false);
  assert.equal(isShortPhotoFollowUp('이게 무슨 뜻인지 아주 길게 자세하게 설명해 주는 긴 질문입니다 정말로 아주 길게'), false);

  assert.equal(isScreenshotPath('/storage/emulated/0/DCIM/Screenshots/Screenshot_20261227.png'), true);
  assert.equal(isScreenshotPath('/DCIM/Screen_capture/shot.png'), true);
  assert.equal(isScreenshotPath('/DCIM/스크린샷/캡처_1.png'), true);
  assert.equal(isScreenshotPath('/DCIM/캡처/1.png'), true);
  assert.equal(isScreenshotPath('/DCIM/Camera/IMG_20261227_101500.jpg'), false);
  assert.equal(isScreenshotPath(''), false);

  assert.equal(sniffImageMime(PNG_BYTES), 'image/png');
  assert.equal(sniffImageMime(JPEG_BYTES), 'image/jpeg');
  assert.equal(sniffImageMime(WEBP_BYTES), 'image/webp');
  assert.equal(sniffImageMime(HEIC_BYTES), 'image/heic');
  assert.equal(sniffImageMime(Buffer.from('not an image at all')), '');
});

test('GET /pickle/photo authenticates by ?code= or header and gates only screenshot paths by the capture window', async () => {
  const clock = makeClock();
  const gemini = makeFakeGemini();
  const { base, close } = await startApp({
    now: clock,
    pickleGeminiApiKey: 'test-gemini-key',
    pickleFetchImpl: gemini,
    picklePhotoWaitMs: 30,
  });
  try {
    const cameraPath = encodeURIComponent('/storage/emulated/0/DCIM/Camera/IMG_1.jpg');
    const shotPath = encodeURIComponent('/storage/emulated/0/DCIM/Screenshots/Screenshot_1.png');

    // No credentials → 401
    assert.equal((await api(base, 'GET', `/pickle/photo?path=${cameraPath}`)).status, 401);
    assert.equal((await api(base, 'GET', `/pickle/photo?code=wrong-key&path=${cameraPath}`)).status, 401);

    // ?code= matches → camera photo and empty path always "1"
    const camera = await api(base, 'GET', `/pickle/photo?code=${ACCESS_KEY}&path=${cameraPath}`);
    assert.equal(camera.status, 200);
    assert.equal(camera.text, '1');
    const noPath = await api(base, 'GET', `/pickle/photo?code=${ACCESS_KEY}`);
    assert.equal(noPath.status, 200);
    assert.equal(noPath.text, '1');

    // Header auth works too
    const header = await api(base, 'GET', `/pickle/photo?path=${cameraPath}`, { headers: AUTH });
    assert.equal(header.status, 200);
    assert.equal(header.text, '1');
    const bearer = await api(base, 'GET', `/pickle/photo?path=${cameraPath}`, {
      headers: { authorization: `Bearer ${ACCESS_KEY}` },
    });
    assert.equal(bearer.text, '1');

    // Screenshot path: "0" while no capture window is open
    const shotClosed = await api(base, 'GET', `/pickle/photo?code=${ACCESS_KEY}&path=${shotPath}`);
    assert.equal(shotClosed.status, 200);
    assert.equal(shotClosed.text, '0');

    // A capture request opens the window for CAPTURE_WINDOW_MS (2 min)
    const asked = await api(base, 'POST', '/pickle/ask', { body: { text: '캡처 봐 줘' }, headers: AUTH });
    assert.equal(asked.status, 200);
    assert.equal(asked.json.answer, CAPTURE_WAIT_TIMEOUT_MESSAGE);
    assert.equal(asked.json.source, 'timeout');

    const shotOpen = await api(base, 'GET', `/pickle/photo?code=${ACCESS_KEY}&path=${shotPath}`);
    assert.equal(shotOpen.text, '1');
    // camera photos are still allowed regardless
    const cameraOpen = await api(base, 'GET', `/pickle/photo?code=${ACCESS_KEY}&path=${cameraPath}`);
    assert.equal(cameraOpen.text, '1');

    clock.advance(CAPTURE_WINDOW_MS + 1);
    const shotExpired = await api(base, 'GET', `/pickle/photo?code=${ACCESS_KEY}&path=${shotPath}`);
    assert.equal(shotExpired.text, '0');
  } finally {
    await close();
  }
});

test('POST /pickle/photo accepts binary and JSON images, validates type and size, and keeps them in memory only', async () => {
  const clock = makeClock();
  const { base, close } = await startApp({ now: clock });
  try {
    const shotPath = encodeURIComponent('/DCIM/Screenshots/Screen_shot.png');
    const cameraPath = encodeURIComponent('/DCIM/Camera/IMG_2.jpg');

    // auth
    assert.equal((await api(base, 'POST', `/pickle/photo?path=${cameraPath}`, { rawBody: JPEG_BYTES, contentType: 'image/jpeg' })).status, 401);

    // binary JPEG
    const bin = await api(base, 'POST', `/pickle/photo?code=${ACCESS_KEY}&path=${cameraPath}`, {
      rawBody: JPEG_BYTES,
      contentType: 'image/jpeg',
    });
    assert.equal(bin.status, 200);
    assert.equal(bin.json.ok, true);
    assert.equal(bin.json.mimeType, 'image/jpeg');
    assert.equal(bin.json.bytes, JPEG_BYTES.length);
    assert.equal(bin.json.isScreenshot, false);
    assert.equal(bin.json.capturedAt, clock());

    // binary screenshot path → isScreenshot true, PNG sniffed when content type is generic
    const shot = await api(base, 'POST', `/pickle/photo?code=${ACCESS_KEY}&path=${shotPath}`, {
      rawBody: PNG_BYTES,
      contentType: 'application/octet-stream',
    });
    assert.equal(shot.status, 200);
    assert.equal(shot.json.mimeType, 'image/png');
    assert.equal(shot.json.isScreenshot, true);

    // header auth + JSON { data, mimeType }
    const json = await api(base, 'POST', `/pickle/photo?path=${cameraPath}`, {
      headers: AUTH,
      body: { data: WEBP_BYTES.toString('base64'), mimeType: 'image/webp' },
    });
    assert.equal(json.status, 200);
    assert.equal(json.json.mimeType, 'image/webp');
    assert.equal(json.json.bytes, WEBP_BYTES.length);

    // JSON data URL prefix, mimeType omitted → sniffed from the data URL
    const dataUrl = await api(base, 'POST', `/pickle/photo?code=${ACCESS_KEY}`, {
      body: { data: `data:image/png;base64,${PNG_BYTES.toString('base64')}` },
    });
    assert.equal(dataUrl.status, 200);
    assert.equal(dataUrl.json.mimeType, 'image/png');

    // JSON HEIC
    const heic = await api(base, 'POST', `/pickle/photo?code=${ACCESS_KEY}`, {
      body: { data: HEIC_BYTES.toString('base64'), mimeType: 'image/heic' },
    });
    assert.equal(heic.status, 200);
    assert.equal(heic.json.mimeType, 'image/heic');

    // unsupported type → 415
    const gif = await api(base, 'POST', `/pickle/photo?code=${ACCESS_KEY}`, {
      rawBody: Buffer.from('GIF89a-fake-gif'),
      contentType: 'image/gif',
    });
    assert.equal(gif.status, 415);
    assert.equal(gif.json.error, 'unsupported_media_type');
    const badJsonMime = await api(base, 'POST', `/pickle/photo?code=${ACCESS_KEY}`, {
      body: { data: PNG_BYTES.toString('base64'), mimeType: 'image/gif' },
    });
    assert.equal(badJsonMime.status, 415);

    // empty body → 400
    const empty = await api(base, 'POST', `/pickle/photo?code=${ACCESS_KEY}`, { rawBody: Buffer.alloc(0), contentType: 'image/jpeg' });
    assert.equal(empty.status, 400);
    assert.equal(empty.json.error, 'photo_required');

    // too big → 413
    const huge = Buffer.alloc(MAX_PHOTO_BYTES + 1, 0xff);
    const tooBig = await api(base, 'POST', `/pickle/photo?code=${ACCESS_KEY}`, { rawBody: huge, contentType: 'image/jpeg' });
    assert.equal(tooBig.status, 413);
    assert.equal(tooBig.json.error, 'payload_too_large');

    // DELETE state never touches the photo endpoints; /pickle/photo is not part of state
    const state = await api(base, 'GET', '/pickle/state', { headers: AUTH });
    assert.equal(state.json.count, 0);
  } finally {
    await close();
  }
});

test('ask-then-shoot: "이게 뭐야?" with no photo waits for POST /pickle/photo and attaches it to Gemini inline_data', async () => {
  const clock = makeClock();
  const gemini = makeFakeGemini({ answers: ['이 사진은 커피잔이에요.'] });
  const { base, close } = await startApp({
    now: clock,
    pickleGeminiApiKey: 'test-gemini-key',
    pickleFetchImpl: gemini,
    picklePhotoWaitMs: 3000,
  });
  try {
    const askPromise = api(base, 'POST', '/pickle/ask', { body: { text: '이게 뭐야?' }, headers: AUTH });
    await sleep(80);

    const uploaded = await api(base, 'POST', `/pickle/photo?code=${ACCESS_KEY}&path=${encodeURIComponent('/DCIM/Camera/IMG_3.jpg')}`, {
      rawBody: JPEG_BYTES,
      contentType: 'image/jpeg',
    });
    assert.equal(uploaded.status, 200);

    const asked = await askPromise;
    assert.equal(asked.status, 200);
    assert.equal(asked.json.ok, true);
    assert.equal(asked.json.answer, '이 사진은 커피잔이에요.');
    assert.equal(asked.json.source, 'gemini');
    assert.equal(asked.json.hasPhoto, true);
    assert.equal(asked.json.question.hasPhoto, true);
    assert.equal(asked.json.question.status, 'done');

    assert.equal(gemini.calls.length, 1);
    const parts = gemini.calls[0].body.contents[0].parts;
    assert.equal(parts.length, 2);
    assert.ok(parts[0].text.includes('[첨부 사진]'));
    assert.ok(parts[0].text.includes('질문: 이게 뭐야?'));
    assert.equal(parts[1].inline_data.mime_type, 'image/jpeg');
    assert.equal(parts[1].inline_data.data, JPEG_BYTES.toString('base64'));

    const state = await api(base, 'GET', '/pickle/state', { headers: AUTH });
    assert.equal(state.json.active.hasPhoto, true);
    assert.equal(state.json.questions[0].hasPhoto, true);
  } finally {
    await close();
  }
});

test('ask-then-shoot timeout answers with a guidance line and does not call Gemini', async () => {
  const clock = makeClock();
  const gemini = makeFakeGemini();
  const { base, close } = await startApp({
    now: clock,
    pickleGeminiApiKey: 'test-gemini-key',
    pickleFetchImpl: gemini,
    picklePhotoWaitMs: 40,
  });
  try {
    const asked = await api(base, 'POST', '/pickle/ask', { body: { text: '이게 뭐야?' }, headers: AUTH });
    assert.equal(asked.status, 200);
    assert.equal(asked.json.ok, true);
    assert.equal(asked.json.answer, PHOTO_WAIT_TIMEOUT_MESSAGE);
    assert.equal(asked.json.source, 'timeout');
    assert.equal(asked.json.hasPhoto, false);
    assert.equal(asked.json.question.status, 'done');
    assert.equal(asked.json.question.hasPhoto, false);
    assert.equal(gemini.calls.length, 0);

    const state = await api(base, 'GET', '/pickle/state', { headers: AUTH });
    assert.equal(state.json.active.conclusion, PHOTO_WAIT_TIMEOUT_MESSAGE);
    assert.equal(state.json.active.hasPhoto, false);
    assert.equal(state.json.active.status, 'done');
  } finally {
    await close();
  }
});

test('pre-shot photo: attached for photo questions and short follow-ups, skipped for other data questions, expires after TTL', async () => {
  const clock = makeClock();
  const gemini = makeFakeGemini({ answers: ['답변'] });
  const { base, close } = await startApp({
    now: clock,
    pickleGeminiApiKey: 'test-gemini-key',
    pickleFetchImpl: gemini,
    picklePhotoWaitMs: 40,
  });
  try {
    const uploaded = await api(base, 'POST', `/pickle/photo?code=${ACCESS_KEY}&path=${encodeURIComponent('/DCIM/Camera/IMG_4.png')}`, {
      rawBody: PNG_BYTES,
      contentType: 'image/png',
    });
    assert.equal(uploaded.status, 200);
    assert.equal(uploaded.json.isScreenshot, false);

    // photo question → attached immediately
    const q1 = await api(base, 'POST', '/pickle/ask', { body: { text: '이게 뭐야?' }, headers: AUTH });
    assert.equal(q1.status, 200);
    assert.equal(q1.json.hasPhoto, true);
    assert.equal(q1.json.source, 'gemini');

    // short follow-up without calendar/call/stock keywords → same photo attached
    const q2 = await api(base, 'POST', '/pickle/ask', { body: { text: '얼마야?' }, headers: AUTH });
    assert.equal(q2.status, 200);
    assert.equal(q2.json.hasPhoto, true);

    // calendar-flavored question → no photo
    const q3 = await api(base, 'POST', '/pickle/ask', { body: { text: '이번 주 일정 뭐 있어?' }, headers: AUTH });
    assert.equal(q3.status, 200);
    assert.equal(q3.json.hasPhoto, false);
    assert.equal(q3.json.source, 'gemini');

    // call question → no photo
    const q4 = await api(base, 'POST', '/pickle/ask', { body: { text: '오늘 통화 내용 알려줘' }, headers: AUTH });
    assert.equal(q4.status, 200);
    assert.equal(q4.json.hasPhoto, false);

    assert.equal(gemini.calls.length, 4);
    assert.equal(gemini.calls[0].body.contents[0].parts.length, 2);
    assert.equal(gemini.calls[0].body.contents[0].parts[1].inline_data.mime_type, 'image/png');
    assert.equal(gemini.calls[0].body.contents[0].parts[1].inline_data.data, PNG_BYTES.toString('base64'));
    assert.equal(gemini.calls[1].body.contents[0].parts.length, 2);
    assert.equal(gemini.calls[1].body.contents[0].parts[1].inline_data.data, PNG_BYTES.toString('base64'));
    assert.equal(gemini.calls[2].body.contents[0].parts.length, 1, 'calendar question goes without a photo');
    assert.equal(gemini.calls[3].body.contents[0].parts.length, 1, 'call question goes without a photo');

    const state = await api(base, 'GET', '/pickle/state', { headers: AUTH });
    const byId = Object.fromEntries(state.json.questions.map((q) => [q.id, q]));
    assert.equal(byId['p-1'].hasPhoto, true);
    assert.equal(byId['p-2'].hasPhoto, true);
    assert.equal(byId['p-3'].hasPhoto, false);
    assert.equal(byId['p-4'].hasPhoto, false);

    // After 5 minutes the photo is dropped: photo question waits and times out.
    clock.advance(PHOTO_TTL_MS + 1);
    const expired = await api(base, 'POST', '/pickle/ask', { body: { text: '이게 뭐야?' }, headers: AUTH });
    assert.equal(expired.status, 200);
    assert.equal(expired.json.answer, PHOTO_WAIT_TIMEOUT_MESSAGE);
    assert.equal(expired.json.source, 'timeout');
    assert.equal(expired.json.hasPhoto, false);
    assert.equal(gemini.calls.length, 4, 'no Gemini photo call after the photo expired');
  } finally {
    await close();
  }
});

test('capture request: waits for the screen capture, opens the GET window, and answers with the screenshot attached', async () => {
  const clock = makeClock();
  const gemini = makeFakeGemini({ answers: ['화면에 12,300원이 표시돼 있어요.'] });
  const { base, close } = await startApp({
    now: clock,
    pickleGeminiApiKey: 'test-gemini-key',
    pickleFetchImpl: gemini,
    picklePhotoWaitMs: 3000,
  });
  try {
    const shotPath = encodeURIComponent('/DCIM/Screenshots/Screenshot_20261227_1001.png');
    const askPromise = api(base, 'POST', '/pickle/ask', { body: { text: '캡처 봐 줘' }, headers: AUTH });

    // The capture window opens right away → GET answers "1" for the screenshot path.
    const allowed = await waitFor(async () => {
      const res = await api(base, 'GET', `/pickle/photo?code=${ACCESS_KEY}&path=${shotPath}`);
      return res.text === '1' ? res : null;
    });
    assert.equal(allowed.text, '1');

    const uploaded = await api(base, 'POST', `/pickle/photo?code=${ACCESS_KEY}&path=${shotPath}`, {
      rawBody: PNG_BYTES,
      contentType: 'image/png',
    });
    assert.equal(uploaded.status, 200);
    assert.equal(uploaded.json.isScreenshot, true);

    const asked = await askPromise;
    assert.equal(asked.status, 200);
    assert.equal(asked.json.answer, '화면에 12,300원이 표시돼 있어요.');
    assert.equal(asked.json.source, 'gemini');
    assert.equal(asked.json.hasPhoto, true);
    assert.equal(asked.json.question.hasPhoto, true);

    assert.equal(gemini.calls.length, 1);
    const parts = gemini.calls[0].body.contents[0].parts;
    assert.equal(parts.length, 2);
    assert.ok(parts[0].text.includes('[첨부 사진]'));
    assert.equal(parts[1].inline_data.mime_type, 'image/png');
    assert.equal(parts[1].inline_data.data, PNG_BYTES.toString('base64'));
  } finally {
    await close();
  }
});

test('capture request uses a screenshot taken within the last 2 minutes right away; older screenshots wait for a fresh one', async () => {
  const clock = makeClock();
  const gemini = makeFakeGemini({ answers: ['캡처 답변'] });
  const { base, close } = await startApp({
    now: clock,
    pickleGeminiApiKey: 'test-gemini-key',
    pickleFetchImpl: gemini,
    picklePhotoWaitMs: 40,
  });
  try {
    const shotPath = encodeURIComponent('/DCIM/Screenshots/Screen_shot_2.png');
    await api(base, 'POST', `/pickle/photo?code=${ACCESS_KEY}&path=${shotPath}`, { rawBody: PNG_BYTES, contentType: 'image/png' });

    const immediate = await api(base, 'POST', '/pickle/ask', { body: { text: '화면 봐' }, headers: AUTH });
    assert.equal(immediate.status, 200);
    assert.equal(immediate.json.answer, '캡처 답변');
    assert.equal(immediate.json.hasPhoto, true);
    assert.equal(immediate.json.source, 'gemini');

    // 2분이 지나면 그 캡처는 '최근 캡처'로 보지 않고 새 캡처를 기다린다.
    clock.advance(CAPTURE_WINDOW_MS + 1);
    const stale = await api(base, 'POST', '/pickle/ask', { body: { text: '스크린샷' }, headers: AUTH });
    assert.equal(stale.status, 200);
    assert.equal(stale.json.answer, CAPTURE_WAIT_TIMEOUT_MESSAGE);
    assert.equal(stale.json.source, 'timeout');
    assert.equal(stale.json.hasPhoto, false);
    assert.equal(gemini.calls.length, 1);
  } finally {
    await close();
  }
});

test('ask-audio also matches a photo: transcript "이게 뭐야?" waits for the photo and answers with it', async () => {
  const clock = makeClock();
  const gemini = makeFakeGemini({ transcript: '이게 뭐야?', answers: ['안경알이에요.'] });
  const { base, close } = await startApp({
    now: clock,
    pickleGeminiApiKey: 'test-gemini-key',
    pickleFetchImpl: gemini,
    picklePhotoWaitMs: 3000,
  });
  try {
    const wav = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVEfmt ')]);
    const askPromise = api(base, 'POST', '/pickle/ask-audio', {
      body: { audioBase64: wav.toString('base64'), mimeType: 'audio/wav', sampleRate: 16000, source: 'glasses-voice' },
      headers: AUTH,
    });
    await sleep(80);
    const uploaded = await api(base, 'POST', `/pickle/photo?code=${ACCESS_KEY}&path=${encodeURIComponent('/DCIM/Camera/IMG_5.jpg')}`, {
      rawBody: JPEG_BYTES,
      contentType: 'image/jpeg',
    });
    assert.equal(uploaded.status, 200);

    const res = await askPromise;
    assert.equal(res.status, 200);
    assert.equal(res.json.transcribed, true);
    assert.equal(res.json.text, '이게 뭐야?');
    assert.equal(res.json.answer, '안경알이에요.');
    assert.equal(res.json.hasPhoto, true);
    assert.equal(res.json.question.hasPhoto, true);

    // 1) transcribe (audio only), 2) answer (prompt + inline image)
    assert.equal(gemini.calls.length, 2);
    assert.equal(gemini.calls[0].kind, 'transcribe');
    assert.equal(gemini.calls[1].kind, 'answer');
    const parts = gemini.calls[1].body.contents[0].parts;
    assert.equal(parts.length, 2);
    assert.equal(parts[1].inline_data.mime_type, 'image/jpeg');
  } finally {
    await close();
  }
});

test('without GEMINI_API_KEY photo routes still validate, but ask falls back to call keywords without waiting', async () => {
  const clock = makeClock();
  const { base, close } = await startApp({ now: clock, pickleGeminiApiKey: '', picklePhotoWaitMs: 5000 });
  try {
    const started = Date.now();
    const asked = await api(base, 'POST', '/pickle/ask', { body: { text: '이게 뭐야?' }, headers: AUTH });
    assert.equal(asked.status, 200);
    assert.equal(asked.json.source, 'fallback');
    assert.equal(asked.json.hasPhoto, false);
    assert.ok(Date.now() - started < 1500, 'no 45 s wait when Gemini is not configured');

    const get = await api(base, 'GET', `/pickle/photo?code=${ACCESS_KEY}&path=${encodeURIComponent('/DCIM/Camera/a.jpg')}`);
    assert.equal(get.text, '1');
    const post = await api(base, 'POST', `/pickle/photo?code=${ACCESS_KEY}`, { rawBody: JPEG_BYTES, contentType: 'image/jpeg' });
    assert.equal(post.status, 200);
  } finally {
    await close();
  }
});

test('photo requests through the public route do not leak into /dcast/*', async () => {
  const clock = makeClock();
  const gemini = makeFakeGemini();
  const { base, close } = await startApp({
    now: clock,
    pickleGeminiApiKey: 'test-gemini-key',
    pickleFetchImpl: gemini,
    picklePhotoWaitMs: 40,
  });
  try {
    await api(base, 'POST', `/pickle/photo?code=${ACCESS_KEY}`, { rawBody: PNG_BYTES, contentType: 'image/png' });
    await api(base, 'POST', '/pickle/ask', { body: { text: '사진 봐줘' }, headers: AUTH });
    const dcastState = await api(base, 'GET', '/dcast/state', { headers: AUTH });
    assert.equal(dcastState.json.count, 0);
    const health = await api(base, 'GET', '/health');
    assert.equal(health.status, 200);
    assert.equal(health.json.ok, true);
  } finally {
    await close();
  }
});
