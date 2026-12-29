'use strict';

/**
 * Gemini helpers for the G2 Suite routes (`/suite/*`).
 *
 *   - Live conversation (text / audio): short subtitle-style answers — this is
 *     the default and the only mode the dashboard and glasses app expose
 *   - Live bidirectional translation helpers: kept only for backward
 *     compatibility with older app builds; not used by the current UI
 *   - Meeting analysis: speaker-labelled utterances with timestamps, decisions,
 *     action items (owner / due / evidence), summary, key moments
 *   - Re-summarize after excluding speakers / utterances
 *   - Meeting Q&A grounded on the transcript (with evidence timestamps)
 *   - Multi-meeting group synthesis
 *
 * Every function here only talks to Gemini and normalizes the model output.
 * Storage, HTTP and background task scheduling live in suite-routes.js.
 */

const { DEFAULT_MODEL, extractJson, responseText, geminiGenerate } = require('./ask');

const FILES_UPLOAD_URL = 'https://generativelanguage.googleapis.com/upload/v1beta/files';
const FILES_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';
// Gemini inline_data requests are capped at 20 MB of JSON; base64 inflates the
// audio by 4/3, so anything above ~12 MB is uploaded through the Files API.
const DEFAULT_UPLOAD_THRESHOLD_BYTES = 12 * 1024 * 1024;

const SUPPORTED_LANGS = ['ko', 'en', 'ja', 'zh', 'es', 'fr', 'de'];
const TTS_LANG = {
  ko: 'ko-KR',
  en: 'en-US',
  ja: 'ja-JP',
  zh: 'zh-CN',
  es: 'es-ES',
  fr: 'fr-FR',
  de: 'de-DE',
};
const LANG_LABEL = { ko: '한국어', en: '영어', ja: '일본어', zh: '중국어', es: '스페인어', fr: '프랑스어', de: '독일어' };

const MAX_LIVE_REPLY_CHARS = 400;
const MAX_TRANSLATION_CHARS = 600;
const MAX_SUMMARY_CHARS = 4000;

// ------------------------------------------------------------------ language

/** Rough language detection: ko (Hangul), ja (kana), zh (Han only), en (Latin). */
function detectLanguage(text) {
  const value = String(text ?? '');
  if (/[\uac00-\ud7a3\u1100-\u11ff\u3130-\u318f]/.test(value)) return 'ko';
  if (/[\u3040-\u309f\u30a0-\u30ff]/.test(value)) return 'ja';
  if (/[\u4e00-\u9fff]/.test(value)) return 'zh';
  if (/[A-Za-z]/.test(value)) return 'en';
  return '';
}

/** Normalize a pair like "ko-en" (order-insensitive) into two supported codes. */
function resolvePair(pair) {
  const parts = String(pair ?? '')
    .toLowerCase()
    .split(/[-_<>\s/]+/)
    .map((p) => p.trim())
    .filter(Boolean);
  const valid = [];
  for (const p of parts) {
    const code = p === 'kr' ? 'ko' : p === 'jp' ? 'ja' : p === 'cn' ? 'zh' : p;
    if (SUPPORTED_LANGS.includes(code) && !valid.includes(code)) valid.push(code);
  }
  if (valid.length >= 2) return [valid[0], valid[1]];
  if (valid.length === 1) {
    const other = valid[0] === 'ko' ? 'en' : 'ko';
    return [valid[0], other];
  }
  return ['ko', 'en'];
}

function pairLabel(pair) {
  const [a, b] = resolvePair(pair);
  return `${LANG_LABEL[a] ?? a}↔${LANG_LABEL[b] ?? b}`;
}

/** Pick translation direction for a piece of text within a pair. */
function translationDirection(text, pair) {
  const [a, b] = resolvePair(pair);
  const detected = detectLanguage(text);
  if (detected === a) return { sourceLang: a, targetLang: b, detected };
  if (detected === b) return { sourceLang: b, targetLang: a, detected };
  // Unknown or a third language: translate into the pair's second language
  // (ko-en -> English, en-ko -> Korean).
  return { sourceLang: detected || '', targetLang: b, detected };
}

function ttsLangFor(lang) {
  return TTS_LANG[lang] || 'ko-KR';
}

function numberIn(value, fallback = 0) {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function roundSec(value) {
  return Math.round(Math.max(0, numberIn(value, 0)) * 10) / 10;
}

function cleanText(value, max) {
  const raw = typeof value === 'string' ? value : typeof value === 'number' ? String(value) : '';
  const text = raw.replace(/\r\n/g, '\n').trim();
  if (!max || text.length <= max) return text;
  return text.slice(0, Math.max(0, max - 1)).trimEnd() + '…';
}

/** Subtitle-friendly plain text: drop markdown marks and squeeze blank lines. */
function cleanSubtitle(value, max = MAX_LIVE_REPLY_CHARS) {
  let text = String(value ?? '')
    .replace(/```[\s\S]*?```/g, (block) => block.replace(/```[a-z]*\n?/gi, '').replace(/```/g, ''))
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^\s*[-*]\s+/gm, '· ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (text.length > max) text = text.slice(0, Math.max(0, max - 1)).trimEnd() + '…';
  return text;
}

function formatClock(totalSec) {
  const s = Math.max(0, Math.floor(numberIn(totalSec, 0)));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const mm = String(m).padStart(2, '0');
  const ss = String(sec).padStart(2, '0');
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

// ------------------------------------------------------------------ Live chat

const LIVE_CHAT_SYSTEM_PROMPT =
  '당신은 스마트 안경(G2)을 쓰고 있는 사용자와 실시간 통화하듯 대화하는 AI 비서입니다. ' +
  '언제나 한국어로, 친근한 구어체로 1~3문장(최대 200자)만 짧게 답하세요. ' +
  '스마트 안경 화면에 자막처럼 뜨는 답이므로 마크다운·목록 기호·이모지를 쓰지 말고 평문으로만 쓰세요. ' +
  '이전 대화 내용이 주어지면 그 흐름을 기억해 자연스럽게 이어가세요. ' +
  '모르는 것은 모른다고 솔직하게 말하세요.';

function formatLiveHistory(history, limit = 12) {
  const list = Array.isArray(history) ? history.slice(-limit) : [];
  return list
    .map((m) => `${m.role === 'user' ? '사용자' : '비서'}: ${cleanText(m.text, 500)}`)
    .filter((line) => !line.endsWith(': '))
    .join('\n');
}

/** Text conversation (Live general mode). Returns { reply }. */
async function liveChatWithGemini({ apiKey, model = DEFAULT_MODEL, text, history = [], fetchImpl = fetch, timeoutMs = 45_000 }) {
  const historyText = formatLiveHistory(history);
  const prompt =
    (historyText ? `이전 대화:\n${historyText}\n\n` : '') +
    `사용자가 말했습니다: ${text}\n\n짧고 자연스러운 한국어 구어체로 답하세요.`;
  const body = {
    system_instruction: { parts: [{ text: LIVE_CHAT_SYSTEM_PROMPT }] },
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    generationConfig: { temperature: 0.6, maxOutputTokens: 512 },
  };
  const data = await geminiGenerate({ apiKey, model, body, fetchImpl, timeoutMs });
  const reply = cleanSubtitle(responseText(data), MAX_LIVE_REPLY_CHARS);
  if (!reply) throw new Error('Gemini returned an empty chat reply');
  return { reply };
}

/** Audio conversation: transcribes the user's speech and answers in one call. */
async function liveChatAudioWithGemini({
  apiKey,
  model = DEFAULT_MODEL,
  audioBase64,
  mimeType,
  history = [],
  fetchImpl = fetch,
  timeoutMs = 90_000,
}) {
  const historyText = formatLiveHistory(history);
  const prompt =
    (historyText ? `이전 대화:\n${historyText}\n\n` : '') +
    '첨부한 오디오는 사용자가 스마트 안경 마이크로 말한 발화입니다. ' +
    '1) 사용자가 한 말을 받아쓰고(transcript) 2) 그 말에 자연스럽게 답하세요(reply). ' +
    'reply는 한국어 구어체 1~3문장(최대 200자), 평문만. ' +
    '반드시 JSON {"transcript":"받아쓴 말","reply":"답변"} 형식으로만 응답하세요.';
  const body = {
    system_instruction: { parts: [{ text: LIVE_CHAT_SYSTEM_PROMPT }] },
    contents: [
      {
        role: 'user',
        parts: [{ text: prompt }, { inline_data: { mime_type: mimeType, data: audioBase64 } }],
      },
    ],
    generationConfig: { temperature: 0.5, maxOutputTokens: 1024, responseMimeType: 'application/json' },
  };
  const data = await geminiGenerate({ apiKey, model, body, fetchImpl, timeoutMs });
  const raw = responseText(data);
  const parsed = extractJson(raw);
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const transcript = cleanText(parsed.transcript ?? parsed.text ?? '', 400);
    const reply = cleanSubtitle(parsed.reply ?? parsed.answer ?? '', MAX_LIVE_REPLY_CHARS);
    if (reply) return { transcript, reply };
  }
  if (raw) return { transcript: '', reply: cleanSubtitle(raw, MAX_LIVE_REPLY_CHARS) };
  throw new Error('Gemini returned an empty audio reply');
}

// ------------------------------------------------------------------ Live translate

function buildTranslateSystemPrompt(pair) {
  const [a, b] = resolvePair(pair);
  const la = LANG_LABEL[a] ?? a;
  const lb = LANG_LABEL[b] ?? b;
  return (
    '당신은 실시간 통역사입니다. 입력이 ' +
    `${la}이면 ${lb}로, ${lb}이면 ${la}로 번역합니다. ` +
    '반드시 상대 언어로만, 자연스럽고 간결한 입말체 한 문장으로 번역하세요. ' +
    '설명·원문 반복·따옴표·머리말·주석을 붙이지 말고 번역문만 출력하세요. ' +
    '고유명사와 숫자는 그대로 두고, 말이 중간에 끊겼으면 들린 만큼만 자연스럽게 번역하세요. ' +
    '반드시 JSON {"transcript":"원문","translation":"번역문","source_lang":"ko|en|ja|zh|es|fr|de","target_lang":"..."} 형식으로만 응답하세요.'
  );
}

/** Normalize a translate response object. */
function readTranslation(parsed, fallback, pair) {
  const [a, b] = resolvePair(pair);
  let sourceLang = typeof parsed?.source_lang === 'string' ? parsed.source_lang.trim().toLowerCase() : '';
  let targetLang = typeof parsed?.target_lang === 'string' ? parsed.target_lang.trim().toLowerCase() : '';
  if (sourceLang === 'kr') sourceLang = 'ko';
  if (targetLang === 'kr') targetLang = 'ko';
  if (!SUPPORTED_LANGS.includes(sourceLang)) sourceLang = fallback.sourceLang || '';
  if (!SUPPORTED_LANGS.includes(targetLang)) {
    if (sourceLang === a) targetLang = b;
    else if (sourceLang === b) targetLang = a;
    else targetLang = fallback.targetLang;
  }
  if (sourceLang && sourceLang === targetLang) {
    // Model echoed the source language; flip to the other language of the pair.
    targetLang = sourceLang === a ? b : sourceLang === b ? a : targetLang;
  }
  const translation = cleanText(parsed?.translation ?? parsed?.translated ?? parsed?.text ?? '', MAX_TRANSLATION_CHARS);
  const transcript = cleanText(parsed?.transcript ?? parsed?.source ?? '', 600);
  return { sourceLang, targetLang, transcript, translation, lang: ttsLangFor(targetLang) };
}

/** Text translation: only the translated sentence is returned. */
async function liveTranslateWithGemini({ apiKey, model = DEFAULT_MODEL, text, pair = 'ko-en', fetchImpl = fetch, timeoutMs = 45_000 }) {
  const direction = translationDirection(text, pair);
  const [a, b] = resolvePair(pair);
  const prompt =
    `번역 쌍: ${LANG_LABEL[a] ?? a}(${a}) ↔ ${LANG_LABEL[b] ?? b}(${b})\n` +
    `방향: ${direction.sourceLang || '?'} → ${direction.targetLang}\n` +
    `입력: ${text}\n\nJSON 형식으로 원문(transcript)과 번역문(translation)만 반환하세요.`;
  const body = {
    system_instruction: { parts: [{ text: buildTranslateSystemPrompt(pair) }] },
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    generationConfig: { temperature: 0.1, maxOutputTokens: 512, responseMimeType: 'application/json' },
  };
  const data = await geminiGenerate({ apiKey, model, body, fetchImpl, timeoutMs });
  const parsed = extractJson(responseText(data)) || {};
  const result = readTranslation(parsed, { ...direction, targetLang: direction.targetLang }, pair);
  if (!result.transcript) result.transcript = cleanText(text, 600);
  if (!result.translation) throw new Error('Gemini returned an empty translation');
  return result;
}

/** Audio translation: transcribes and translates the spoken input in one call. */
async function liveTranslateAudioWithGemini({
  apiKey,
  model = DEFAULT_MODEL,
  audioBase64,
  mimeType,
  pair = 'ko-en',
  fetchImpl = fetch,
  timeoutMs = 90_000,
}) {
  const [a, b] = resolvePair(pair);
  const prompt =
    `번역 쌍: ${LANG_LABEL[a] ?? a}(${a}) ↔ ${LANG_LABEL[b] ?? b}(${b})\n` +
    '첨부한 오디오는 사용자가 스마트 안경 마이크로 말한 발화입니다. ' +
    '1) 들린 말을 원문 그대로 받아쓰고(transcript) 2) 반대 언어로 번역하세요(translation). ' +
    '반드시 JSON 형식으로만 응답하세요.';
  const body = {
    system_instruction: { parts: [{ text: buildTranslateSystemPrompt(pair) }] },
    contents: [
      {
        role: 'user',
        parts: [{ text: prompt }, { inline_data: { mime_type: mimeType, data: audioBase64 } }],
      },
    ],
    generationConfig: { temperature: 0.1, maxOutputTokens: 1024, responseMimeType: 'application/json' },
  };
  const data = await geminiGenerate({ apiKey, model, body, fetchImpl, timeoutMs });
  const raw = responseText(data);
  const parsed = extractJson(raw) || {};
  const fallback = { sourceLang: '', targetLang: b };
  const result = readTranslation(parsed, fallback, pair);
  if (!result.transcription && !result.transcript) {
    // Some models put the transcript into translation; keep going only when a
    // translation exists.
  }
  if (!result.translation) throw new Error('Gemini returned an empty audio translation');
  if (!result.transcript) result.transcript = result.translation;
  return result;
}

// ------------------------------------------------------------------ Files API (large audio)

/**
 * Upload audio through the Gemini Files API (resumable upload) and return
 * { fileUri, mimeType, name }. The caller deletes the file afterwards.
 */
async function uploadAudioFileToGemini({ apiKey, buffer, mimeType, displayName = 'meeting-audio', fetchImpl = fetch, timeoutMs = 120_000 }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('gemini_upload_timeout')), timeoutMs);
  try {
    const startRes = await fetchImpl(FILES_UPLOAD_URL, {
      method: 'POST',
      headers: {
        'x-goog-api-key': apiKey,
        'Content-Type': 'application/json',
        'X-Goog-Upload-Protocol': 'resumable',
        'X-Goog-Upload-Command': 'start',
        'X-Goog-Upload-Header-Content-Length': String(buffer.length),
        'X-Goog-Upload-Header-Content-Type': mimeType,
      },
      body: JSON.stringify({ file: { display_name: displayName } }),
      signal: controller.signal,
    });
    if (!startRes.ok) {
      const detail = await startRes.text().catch(() => '');
      const err = new Error(`Gemini Files API start failed (HTTP ${startRes.status})`);
      err.status = startRes.status;
      err.detail = detail.slice(0, 300);
      throw err;
    }
    const uploadUrl = startRes.headers.get('x-goog-upload-url');
    if (!uploadUrl) throw new Error('Gemini Files API: missing upload URL');

    const uploadRes = await fetchImpl(uploadUrl, {
      method: 'POST',
      headers: {
        'x-goog-api-key': apiKey,
        'Content-Length': String(buffer.length),
        'X-Goog-Upload-Offset': '0',
        'X-Goog-Upload-Command': 'upload, finalize',
      },
      body: buffer,
      signal: controller.signal,
    });
    if (!uploadRes.ok) {
      const err = new Error(`Gemini Files API upload failed (HTTP ${uploadRes.status})`);
      err.status = uploadRes.status;
      throw err;
    }
    const uploadJson = await uploadRes.json();
    const file = uploadJson?.file;
    if (!file || !file.uri) throw new Error('Gemini Files API returned no file URI');

    let current = file;
    for (let attempt = 0; attempt < 20 && current.state === 'PROCESSING'; attempt += 1) {
      await new Promise((r) => setTimeout(r, 1000));
      const pollRes = await fetchImpl(`${FILES_BASE_URL}/${current.name}`, {
        method: 'GET',
        headers: { 'x-goog-api-key': apiKey },
        signal: controller.signal,
      });
      if (!pollRes.ok) break;
      const pollJson = await pollRes.json();
      if (pollJson?.name || pollJson?.uri) current = { ...current, ...pollJson };
    }
    return { fileUri: current.uri || file.uri, mimeType: current.mimeType || file.mimeType || mimeType, name: current.name || file.name };
  } finally {
    clearTimeout(timer);
  }
}

async function deleteGeminiFile({ apiKey, name, fetchImpl = fetch }) {
  if (!name) return;
  try {
    await fetchImpl(`${FILES_BASE_URL}/${name}`, { method: 'DELETE', headers: { 'x-goog-api-key': apiKey } });
  } catch {
    /* best effort cleanup */
  }
}

/**
 * generateContent with an audio payload: inline_data for small files, Files
 * API for large ones (> threshold, e.g. a 30+ minute meeting recording).
 */
async function generateWithAudio({
  apiKey,
  model = DEFAULT_MODEL,
  systemPrompt,
  prompt,
  audioBuffer,
  mimeType,
  fetchImpl = fetch,
  timeoutMs = 240_000,
  uploadThresholdBytes = DEFAULT_UPLOAD_THRESHOLD_BYTES,
  responseSchema = null,
  temperature = 0.2,
  maxOutputTokens = 8192,
  displayName = 'meeting-audio',
}) {
  const base64 = Buffer.isBuffer(audioBuffer) ? audioBuffer.toString('base64') : String(audioBuffer);
  const audioPart =
    base64.length * 0.75 > uploadThresholdBytes
      ? null
      : { inline_data: { mime_type: mimeType, data: base64 } };

  let uploaded = null;
  try {
    let part = audioPart;
    if (!part) {
      uploaded = await uploadAudioFileToGemini({
        apiKey,
        buffer: Buffer.isBuffer(audioBuffer) ? audioBuffer : Buffer.from(audioBuffer),
        mimeType,
        displayName,
        fetchImpl,
        timeoutMs: Math.min(timeoutMs, 180_000),
      });
      part = { file_data: { mime_type: uploaded.mimeType, file_uri: uploaded.fileUri } };
    }
    const body = {
      ...(systemPrompt ? { system_instruction: { parts: [{ text: systemPrompt }] } } : {}),
      contents: [{ role: 'user', parts: [{ text: prompt }, part] }],
      generationConfig: {
        temperature,
        maxOutputTokens,
        responseMimeType: 'application/json',
        ...(responseSchema ? { responseSchema } : {}),
      },
    };
    const data = await geminiGenerate({ apiKey, model, body, fetchImpl, timeoutMs });
    return responseText(data);
  } finally {
    if (uploaded) await deleteGeminiFile({ apiKey, name: uploaded.name, fetchImpl });
  }
}

// ------------------------------------------------------------------ Meeting analysis

const MEETING_SYSTEM_PROMPT =
  '당신은 회의 녹음을 정밀하게 받아써 회의록을 작성하는 전문 비서입니다. ' +
  '반드시 한국어로 작성하고, 아래 JSON 스키마에 맞는 JSON 객체만 출력하세요. 설명 문장이나 마크다운은 붙이지 마세요.';

function bookmarkLines(bookmarks) {
  const list = Array.isArray(bookmarks) ? bookmarks.filter((b) => Number.isFinite(Number(b?.sec))) : [];
  if (list.length === 0) return '(없음)';
  return list
    .map((b, i) => `${i + 1}) ${formatClock(b.sec)} (${roundSec(b.sec)}초)${b.label ? ` · ${b.label}` : ''}`)
    .join('\n');
}

function buildMeetingAnalysisPrompt({ title, durationSec, bookmarks }) {
  return (
    `회의 제목: ${title || '제목 없음'}\n` +
    `오디오 길이: 약 ${Math.round(numberIn(durationSec, 0))}초 (${formatClock(durationSec)})\n` +
    `사용자가 회의 중 중요 표시(북마크)한 시각:\n${bookmarkLines(bookmarks)}\n\n` +
    '첨부한 회의 녹음을 처음부터 끝까지 분석해 다음 JSON만 출력하세요:\n' +
    '{\n' +
    '  "title": "회의 내용을 잘 나타내는 짧은 제목 제안(30자 이내)",\n' +
    '  "summary": "회의 전체 요약(핵심만 4~8문장, 600자 내외)",\n' +
    '  "speakers": ["화자 1", "화자 2"],\n' +
    '  "utterances": [\n' +
    '    {"start_sec": 0.0, "end_sec": 4.2, "speaker": "화자 1", "text": "발언 내용"}\n' +
    '  ],\n' +
    '  "decisions": [\n' +
    '    {"text": "결정 사항", "evidence_utterance_indexes": [3]}\n' +
    '  ],\n' +
    '  "action_items": [\n' +
    '    {"task": "할 일", "owner": "담당자(없으면 미정)", "due": "기한(없으면 미정)", "evidence_utterance_indexes": [5, 6]}\n' +
    '  ],\n' +
    '  "open_items": [\n' +
    '    {"text": "결정되지 않고 남은 사안", "evidence_utterance_indexes": [8]}\n' +
    '  ],\n' +
    '  "key_moments": [\n' +
    '    {"sec": 12.0, "label": "북마크 라벨/짧은 설명", "summary": "그 순간에 무슨 일이 있었는지 한두 문장"}\n' +
    '  ]\n' +
    '}\n\n' +
    '작성 규칙:\n' +
    '- utterances: 화자를 구분해 "화자 1", "화자 2"… 처럼 일관되게 라벨링하세요(이름이 분명히 들리면 이름을 써도 됩니다). ' +
    '오디오 전체를 빠짐없이, 시간 순서대로, 발화 단위로 나누세요. 한 발언은 너무 길지 않게(대략 5~30초) 끊고, 겹치는 말은 들리는 대로 정리하세요. ' +
    'start_sec/end_sec은 오디오 시작부터 초 단위 숫자로, 실제 발화 시점과 맞게 적으세요.\n' +
    '- evidence_utterance_indexes는 위 utterances 배열의 1-based 순번입니다. 결정·할 일·미결 사항마다 근거가 된 발언 번호를 반드시 1~3개 넣으세요.\n' +
    '- 사용자가 북마크한 시각 근처의 내용은 key_moments에 꼭 포함하고, summary에서도 짚어 주세요.\n' +
    '- 잡담·인사말도 생략하지 말고 받아쓰되, 결정/할 일에는 실제 업무 내용만 넣으세요. 정말로 없으면 빈 배열 []로 두세요.\n' +
    '- 모든 텍스트는 한국어로 쓰세요(원문이 다른 언어면 한국어로 옮겨 적고 필요하면 원문을 괄호에 넣으세요).'
  );
}

function normalizeSpeakerLabel(value) {
  const raw = typeof value === 'string' ? value.trim() : typeof value === 'number' ? `화자 ${value}` : '';
  if (!raw) return '';
  let label = raw.replace(/^speaker\s*/i, '화자 ');
  label = label.replace(/^화자\s*(\d+)$/i, '화자 $1');
  label = label.replace(/^화자\s+([A-Za-z0-9가-힣]+)$/i, (m, rest) => (/^\d+$/.test(rest) ? `화자 ${rest}` : m));
  return label.slice(0, 40);
}

function listEvidence(raw, utterances, byId) {
  const items = [];
  const push = (entry) => {
    if (!entry) return;
    if (!items.some((e) => (entry.utteranceId && e.utteranceId === entry.utteranceId) || (!entry.utteranceId && e.sec === entry.sec))) {
      items.push(entry);
    }
  };
  const addFrom = (value) => {
    if (value === null || value === undefined) return;
    if (Array.isArray(value)) {
      value.forEach(addFrom);
      return;
    }
    if (typeof value === 'number' && Number.isFinite(value)) {
      const u = utterances[Math.trunc(value) - 1];
      if (u) push({ utteranceId: u.id, sec: u.startSec, quote: u.text });
      else if (value >= 0) push({ utteranceId: null, sec: roundSec(value), quote: '' });
      return;
    }
    if (typeof value === 'string') {
      const idMatch = byId.get(value.trim()) || byId.get(value.trim().toLowerCase());
      if (idMatch) push({ utteranceId: idMatch.id, sec: idMatch.startSec, quote: idMatch.text });
      else if (/^\d+$/.test(value.trim())) {
        const u = utterances[Number.parseInt(value.trim(), 10) - 1];
        if (u) push({ utteranceId: u.id, sec: u.startSec, quote: u.text });
      }
      return;
    }
    if (typeof value === 'object') {
      const idCandidates = [value.utteranceId, value.utterance_id, value.utterance, value.id];
      for (const cand of idCandidates) {
        if (typeof cand === 'string' && byId.has(cand.trim())) {
          const u = byId.get(cand.trim());
          push({ utteranceId: u.id, sec: u.startSec, quote: u.text });
          return;
        }
      }
      const idxCandidates = [value.utterance_index, value.utteranceIndex, value.index, value.utterance, value.evidence_utterance_index];
      for (const cand of idxCandidates) {
        const n = numberIn(cand, NaN);
        if (Number.isFinite(n) && n >= 1 && utterances[Math.trunc(n) - 1]) {
          const u = utterances[Math.trunc(n) - 1];
          push({ utteranceId: u.id, sec: u.startSec, quote: u.text });
          return;
        }
      }
      const sec = numberIn(value.sec ?? value.start_sec ?? value.time, NaN);
      if (Number.isFinite(sec) && sec >= 0) {
        const near = utterances.find((u) => sec >= u.startSec - 1 && sec <= Math.max(u.endSec, u.startSec + 1) + 1);
        if (near) push({ utteranceId: near.id, sec: near.startSec, quote: near.text });
        else push({ utteranceId: null, sec: roundSec(sec), quote: cleanText(value.quote ?? value.text ?? '', 200) });
        return;
      }
      if (typeof value.quote === 'string' && value.quote.trim()) {
        const quote = value.quote.trim();
        const near = utterances.find((u) => u.text.includes(quote.slice(0, 20)) || quote.includes(u.text.slice(0, 20)));
        if (near) push({ utteranceId: near.id, sec: near.startSec, quote: near.text });
      }
    }
  };
  addFrom(raw);
  return items.slice(0, 5);
}

function normalizeTextEvidenceItems(rawItems, utterances, byId, prefix, textKeys) {
  const out = [];
  const list = Array.isArray(rawItems) ? rawItems : [];
  for (const item of list) {
    if (out.length >= 40) break;
    let text = '';
    let evidenceRaw = null;
    let owner = '';
    let due = '';
    if (typeof item === 'string') {
      text = item.trim();
    } else if (item && typeof item === 'object') {
      for (const key of textKeys) {
        if (typeof item[key] === 'string' && item[key].trim()) {
          text = item[key].trim();
          break;
        }
      }
      evidenceRaw =
        item.evidence ?? item.evidence_utterance_indexes ?? item.evidence_utterance_ids ?? item.utterance_indexes ?? item.evidence_utterances ?? null;
      if (typeof item.owner === 'string') owner = item.owner.trim();
      else if (typeof item.assignee === 'string') owner = item.assignee.trim();
      if (typeof item.due === 'string') due = item.due.trim();
      else if (typeof item.deadline === 'string') due = item.deadline.trim();
    }
    if (!text) continue;
    const entry = { id: `${prefix}${out.length + 1}`, text: cleanText(text, 500) };
    if (owner) entry.owner = cleanText(owner, 80);
    if (due) entry.due = cleanText(due, 80);
    entry.evidence = listEvidence(evidenceRaw, utterances, byId);
    // Deduplicate identical texts.
    if (out.some((e) => e.text === entry.text)) continue;
    out.push(entry);
  }
  return out;
}

/**
 * Turn the model's raw JSON into the stored meeting analysis shape.
 * `utterances` get ids u1..uN, evidence points at those ids and start seconds.
 */
function normalizeMeetingAnalysis(raw, { durationSec = 0 } = {}) {
  const parsed = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const cap = Number.isFinite(durationSec) && durationSec > 0 ? durationSec : 0;

  const rawUtterances = Array.isArray(parsed.utterances) ? parsed.utterances : [];
  const utterances = [];
  let prevStart = 0;
  for (const item of rawUtterances) {
    if (utterances.length >= 800) break;
    if (!item || typeof item !== 'object') continue;
    const text = cleanText(item.text ?? item.content ?? item.utterance ?? item.sample ?? '', 2000);
    if (!text) continue;
    let start = roundSec(item.start_sec ?? item.start ?? item.startSec ?? item.start_time ?? prevStart);
    let end = roundSec(item.end_sec ?? item.end ?? item.endSec ?? item.end_time ?? start);
    if (end < start) [start, end] = [end, start];
    if (cap > 0) {
      start = clamp(start, 0, cap);
      end = clamp(end, 0, cap);
    }
    if (end <= start) end = roundSec(start + 1);
    prevStart = start;
    const speaker = normalizeSpeakerLabel(item.speaker ?? item.speaker_name ?? item.speakerName ?? item.speaker_id) || '화자 1';
    utterances.push({ id: `u${utterances.length + 1}`, startSec: start, endSec: end, speaker, text });
  }
  // Keep chronological order and re-number ids afterwards.
  utterances.sort((a, b) => a.startSec - b.startSec);
  utterances.forEach((u, i) => {
    u.id = `u${i + 1}`;
  });
  const byId = new Map();
  for (const u of utterances) {
    byId.set(u.id, u);
    byId.set(u.id.toUpperCase(), u);
  }

  const speakers = [];
  const addSpeaker = (label) => {
    const clean = normalizeSpeakerLabel(label);
    if (clean && !speakers.includes(clean)) speakers.push(clean);
  };
  if (Array.isArray(parsed.speakers)) {
    for (const s of parsed.speakers) {
      if (typeof s === 'string') addSpeaker(s);
      else if (s && typeof s === 'object') addSpeaker(s.name ?? s.id ?? s.label ?? '');
    }
  }
  for (const u of utterances) addSpeaker(u.speaker);

  const decisions = normalizeTextEvidenceItems(parsed.decisions ?? parsed.key_decisions, utterances, byId, 'd', ['text', 'decision', 'content', 'title']);
  const actionItems = normalizeTextEvidenceItems(
    parsed.action_items ?? parsed.actionItems ?? parsed.todos ?? parsed.tasks,
    utterances,
    byId,
    'a',
    ['task', 'todo', 'action', 'item', 'text', 'content', 'title'],
  );
  const openItems = normalizeTextEvidenceItems(parsed.open_items ?? parsed.openItems ?? parsed.pending, utterances, byId, 'o', [
    'text',
    'item',
    'content',
    'title',
  ]);

  const keyMoments = [];
  if (Array.isArray(parsed.key_moments ?? parsed.keyMoments ?? parsed.highlights)) {
    for (const km of parsed.key_moments ?? parsed.keyMoments ?? parsed.highlights) {
      if (!km || typeof km !== 'object') continue;
      const sec = roundSec(km.sec ?? km.start_sec ?? km.time ?? km.start ?? 0);
      keyMoments.push({
        sec,
        label: cleanText(km.label ?? km.title ?? '', 80) || '중요 시점',
        summary: cleanText(km.summary ?? km.text ?? km.description ?? '', 400),
      });
      if (keyMoments.length >= 30) break;
    }
  }

  return {
    title: cleanText(parsed.title ?? '', 80),
    summary: cleanText(parsed.summary ?? parsed.overview ?? '', MAX_SUMMARY_CHARS),
    speakers,
    utterances,
    decisions,
    actionItems,
    openItems,
    keyMoments,
  };
}

function parseModelJson(text) {
  const parsed = extractJson(text);
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  if (parsed && Array.isArray(parsed)) return { summary: '', utterances: parsed };
  return {};
}

/** Analyze a meeting recording (audio) with Gemini. */
async function analyzeMeetingWithGemini({
  apiKey,
  model = DEFAULT_MODEL,
  audioBuffer,
  mimeType,
  title = '',
  durationSec = 0,
  bookmarks = [],
  fetchImpl = fetch,
  timeoutMs = 300_000,
  uploadThresholdBytes = DEFAULT_UPLOAD_THRESHOLD_BYTES,
}) {
  const prompt = buildMeetingAnalysisPrompt({ title, durationSec, bookmarks });
  const raw = await generateWithAudio({
    apiKey,
    model,
    systemPrompt: MEETING_SYSTEM_PROMPT,
    prompt,
    audioBuffer,
    mimeType,
    fetchImpl,
    timeoutMs,
    uploadThresholdBytes,
    maxOutputTokens: 16_384,
    displayName: title || 'meeting-audio',
  });
  const parsed = parseModelJson(raw);
  const analysis = normalizeMeetingAnalysis(parsed, { durationSec });
  if (analysis.utterances.length === 0 && !analysis.summary) {
    throw new Error('Gemini가 회의록을 만들지 못했습니다. (빈 분석 결과)');
  }
  return analysis;
}

// ------------------------------------------------------------------ Re-summarize

const RESUMMARY_SYSTEM_PROMPT =
  '당신은 회의 대화록을 교정해 회의록을 다시 정리하는 전문 비서입니다. ' +
  '제공된 대화록만 근거로, 반드시 한국어 JSON 객체만 출력하세요. 설명은 붙이지 마세요.';

function utteranceLine(u, speakerName, withId = true) {
  const name = speakerName || u.speaker;
  return `${withId ? `[${u.id}] ` : ''}[${formatClock(u.startSec)}] ${name}: ${u.text}`;
}

function buildTranscriptText(utterances, speakerNameById, maxChars = 120_000) {
  const lines = [];
  let used = 0;
  for (const u of utterances) {
    const line = utteranceLine(u, speakerNameById?.(u.speaker));
    if (used + line.length > maxChars) {
      lines.push('… (이하 대화록 생략)');
      break;
    }
    lines.push(line);
    used += line.length + 1;
  }
  return lines.join('\n');
}

async function resummarizeWithGemini({
  apiKey,
  model = DEFAULT_MODEL,
  title = '',
  includedUtterances,
  excludedSpeakers = [],
  speakerNameById,
  fetchImpl = fetch,
  timeoutMs = 120_000,
}) {
  const transcript = buildTranscriptText(includedUtterances, speakerNameById);
  const prompt =
    `회의 제목: ${title || '제목 없음'}\n` +
    (excludedSpeakers.length ? `제외한 화자: ${excludedSpeakers.join(', ')} (이들의 발언은 대화록에서 빠져 있습니다)\n` : '') +
    `\n[대화록]\n${transcript}\n\n` +
    '위 대화록만 근거로 회의록을 다시 정리해 다음 JSON만 출력하세요:\n' +
    '{\n' +
    '  "summary": "회의 전체 요약(4~8문장)",\n' +
    '  "decisions": [{"text": "결정 사항", "evidence_utterance_ids": ["u3"]}],\n' +
    '  "action_items": [{"task": "할 일", "owner": "담당자 또는 미정", "due": "기한 또는 미정", "evidence_utterance_ids": ["u5"]}],\n' +
    '  "open_items": [{"text": "미결 사항", "evidence_utterance_ids": ["u8"]}]\n' +
    '}\n' +
    '규칙: 대화록에 없는 사실을 지어내지 마세요. evidence_utterance_ids는 대화록 각 줄 앞의 [uN] id를 쓰세요. ' +
    '제외된 화자의 발언은 결정·할 일의 근거로 쓰지 마세요.';
  const body = {
    system_instruction: { parts: [{ text: RESUMMARY_SYSTEM_PROMPT }] },
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    generationConfig: { temperature: 0.2, maxOutputTokens: 4096, responseMimeType: 'application/json' },
  };
  const data = await geminiGenerate({ apiKey, model, body, fetchImpl, timeoutMs });
  const parsed = parseModelJson(responseText(data));
  const byId = new Map(includedUtterances.map((u) => [u.id, u]));
  for (const u of includedUtterances) byId.set(u.id.toUpperCase(), u);
  const decisions = normalizeTextEvidenceItems(parsed.decisions, includedUtterances, byId, 'd', ['text', 'decision', 'content', 'title']);
  const actionItems = normalizeTextEvidenceItems(parsed.action_items ?? parsed.actionItems, includedUtterances, byId, 'a', [
    'task',
    'todo',
    'action',
    'item',
    'text',
    'content',
  ]);
  const openItems = normalizeTextEvidenceItems(parsed.open_items ?? parsed.openItems, includedUtterances, byId, 'o', [
    'text',
    'item',
    'content',
    'title',
  ]);
  const summary = cleanText(parsed.summary ?? '', MAX_SUMMARY_CHARS);
  if (!summary && decisions.length === 0 && actionItems.length === 0) {
    throw new Error('Gemini가 재요약 결과를 만들지 못했습니다.');
  }
  return { summary, decisions, actionItems, openItems };
}

// ------------------------------------------------------------------ Meeting Q&A

async function askMeetingWithGemini({
  apiKey,
  model = DEFAULT_MODEL,
  title = '',
  includedUtterances,
  speakerNameById,
  question,
  fetchImpl = fetch,
  timeoutMs = 90_000,
}) {
  const transcript = buildTranscriptText(includedUtterances, speakerNameById);
  const prompt =
    `회의 제목: ${title || '제목 없음'}\n\n[대화록]\n${transcript}\n\n질문: ${question}\n\n` +
    '대화록만 근거로 한국어로 간결하게 답하고, 근거가 된 발화의 [uN] id를 evidence_utterance_ids에 넣으세요. ' +
    '대화록에 없으면 지어내지 말고 "회의록에서 찾을 수 없습니다"라고 답하세요. ' +
    '반드시 JSON {"answer":"답변","evidence_utterance_ids":["u1"]} 형식으로만 응답하세요.';
  const body = {
    system_instruction: {
      parts: [
        {
          text: '당신은 회의록 검색 비서입니다. 주어진 회의 대화록만 근거로 질문에 답하고, 답변에 근거 발화 id를 붙이세요. JSON만 출력하세요.',
        },
      ],
    },
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    generationConfig: { temperature: 0.2, maxOutputTokens: 1024, responseMimeType: 'application/json' },
  };
  const data = await geminiGenerate({ apiKey, model, body, fetchImpl, timeoutMs });
  const raw = responseText(data);
  const parsed = extractJson(raw);
  const byId = new Map(includedUtterances.map((u) => [u.id, u]));
  for (const u of includedUtterances) byId.set(u.id.toUpperCase(), u);
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const answer = cleanText(parsed.answer ?? parsed.text ?? '', 2000);
    const ids = parsed.evidence_utterance_ids ?? parsed.evidence_ids ?? parsed.evidence ?? [];
    const evidence = listEvidence(ids, includedUtterances, byId);
    if (answer) return { answer, evidence };
  }
  return { answer: cleanText(raw, 2000) || '답변을 만들지 못했습니다.', evidence: [] };
}

/** Keyword fallback for POST /suite/meetings/:id/ask without a Gemini key. */
function fallbackMeetingAnswer(meeting, includedUtterances, question) {
  const tokens = String(question ?? '')
    .toLowerCase()
    .split(/[^0-9a-z가-힣]+/u)
    .filter((t) => t.length >= 2);
  const hits = [];
  for (const u of includedUtterances) {
    const lower = u.text.toLowerCase();
    if (tokens.some((t) => lower.includes(t))) hits.push(u);
  }
  if (hits.length === 0) {
    return { answer: '회의록에서 질문과 맞는 발언을 찾지 못했습니다. (키워드 검색)', evidence: [] };
  }
  const lines = hits.slice(0, 3).map((u) => `[${formatClock(u.startSec)}] ${u.text}`);
  return {
    answer: `관련 발언 ${hits.length}건:\n` + lines.join('\n'),
    evidence: hits.slice(0, 3).map((u) => ({ utteranceId: u.id, sec: u.startSec, quote: u.text })),
  };
}

// ------------------------------------------------------------------ Group synthesis

async function summarizeGroupWithGemini({
  apiKey,
  model = DEFAULT_MODEL,
  groupName,
  meetings,
  fetchImpl = fetch,
  timeoutMs = 150_000,
}) {
  const blocks = [];
  for (const m of meetings) {
    const lines = [`### 회의: ${m.title} (${new Date(m.createdAt || 0).toISOString().slice(0, 10)}, ${formatClock(m.durationSec)})`];
    if (m.summary) lines.push(`요약: ${m.summary}`);
    if (m.decisions?.length) lines.push(`결정: ${m.decisions.map((d) => d.text).join(' / ')}`);
    if (m.actionItems?.length) {
      lines.push(
        `할 일: ${m.actionItems.map((a) => `${a.task}${a.owner ? ` (담당 ${a.owner})` : ''}${a.due ? ` (기한 ${a.due})` : ''}`).join(' / ')}`,
      );
    }
    if (m.openItems?.length) lines.push(`미결: ${m.openItems.map((o) => o.text).join(' / ')}`);
    blocks.push(lines.join('\n'));
  }
  const prompt =
    `회의 묶음 주제: ${groupName}\n\n아래 여러 회의의 요약·결정·할 일·미결 사항을 종합해 하나의 종합 회의록을 만드세요.\n\n` +
    blocks.join('\n\n') +
    '\n\n다음 JSON만 출력하세요:\n' +
    '{\n' +
    '  "summary": "여러 회의를 아우르는 종합 요약(핵심 흐름, 진행 상황, 5~10문장)",\n' +
    '  "decisions": [{"text": "통합 결정 사항"}],\n' +
    '  "action_items": [{"task": "할 일", "owner": "담당자 또는 미정", "due": "기한 또는 미정", "source": "어느 회의에서 나왔는지"}],\n' +
    '  "open_items": [{"text": "아직 결론이 나지 않은 사안"}]\n' +
    '}\n' +
    '중복은 합치고, 서로 다르거나 바뀐 내용은 최신 회의 기준으로 정리하세요. 모든 내용은 한국어로.';
  const body = {
    system_instruction: {
      parts: [{ text: '당신은 여러 회의록을 묶어 종합 회의록을 만드는 비서입니다. 반드시 한국어 JSON만 출력하세요.' }],
    },
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    generationConfig: { temperature: 0.2, maxOutputTokens: 4096, responseMimeType: 'application/json' },
  };
  const data = await geminiGenerate({ apiKey, model, body, fetchImpl, timeoutMs });
  const parsed = parseModelJson(responseText(data));
  const toTextItems = (list, keys, withSource = false) => {
    const out = [];
    for (const item of Array.isArray(list) ? list : []) {
      if (out.length >= 50) break;
      const obj = typeof item === 'string' ? { text: item } : item && typeof item === 'object' ? item : null;
      if (!obj) continue;
      let text = '';
      for (const k of keys) {
        if (typeof obj[k] === 'string' && obj[k].trim()) {
          text = obj[k].trim();
          break;
        }
      }
      if (!text) continue;
      const entry = { id: `${withSource ? 'ga' : 'g'}${out.length + 1}`, text: cleanText(text, 500) };
      if (obj.owner) entry.owner = cleanText(obj.owner, 80);
      if (obj.due) entry.due = cleanText(obj.due, 80);
      if (withSource && obj.source) entry.source = cleanText(obj.source, 120);
      out.push(entry);
    }
    return out;
  };
  return {
    summary: cleanText(parsed.summary ?? '', MAX_SUMMARY_CHARS) || '종합 요약을 만들지 못했습니다.',
    decisions: toTextItems(parsed.decisions, ['text', 'decision', 'content']).map((x, i) => ({ id: `gd${i + 1}`, text: x.text })),
    actionItems: toTextItems(parsed.action_items ?? parsed.actionItems, ['task', 'todo', 'action', 'item', 'text'], true),
    openItems: toTextItems(parsed.open_items ?? parsed.openItems, ['text', 'item', 'content']).map((x, i) => ({ id: `go${i + 1}`, text: x.text })),
  };
}

// ------------------------------------------------------------------ Global AI record search (기록몽)

const GLOBAL_ASK_MAX_TOTAL_CHARS = 120_000;
const GLOBAL_ASK_MAX_PER_MEETING_CHARS = 24_000;
const GLOBAL_ASK_MAX_REFERENCES = 12;

function clockList(evidence) {
  if (!Array.isArray(evidence)) return '';
  const stamps = evidence
    .filter((e) => e && Number.isFinite(Number(e.sec)))
    .map((e) => formatClock(e.sec))
    .filter((v, i, arr) => arr.indexOf(v) === i);
  return stamps.length ? ` (근거 ${stamps.join(', ')})` : '';
}

/**
 * Render one meeting as a compact context block for the global AI search.
 * `ref` is the short key the model cites back (M1, M2, …).
 */
function buildGlobalMeetingBlock(m, ref, maxChars = GLOBAL_ASK_MAX_PER_MEETING_CHARS) {
  const head = [];
  head.push(`### [${ref}] id=${m.id}`);
  head.push(`제목: ${m.title || '제목 없는 회의'}`);
  if (m.recordedLabel) head.push(`일시: ${m.recordedLabel}`);
  if (m.groupName) head.push(`묶음: ${m.groupName}`);
  if (m.durationSec) head.push(`길이: ${formatClock(m.durationSec)}`);
  if (m.summary) head.push(`요약: ${m.summary}`);
  if (m.decisions?.length) {
    head.push(`결정 사항:\n${m.decisions.map((d) => `- ${d.text}${clockList(d.evidence)}`).join('\n')}`);
  }
  if (m.actionItems?.length) {
    head.push(
      `할 일:\n${m.actionItems
        .map((a) => {
          const meta = [a.owner ? `담당 ${a.owner}` : '', a.due ? `기한 ${a.due}` : ''].filter(Boolean).join(', ');
          return `- ${a.text}${meta ? ` (${meta})` : ''}${clockList(a.evidence)}`;
        })
        .join('\n')}`,
    );
  }
  if (m.openItems?.length) {
    head.push(`미결 사항:\n${m.openItems.map((o) => `- ${o.text}${clockList(o.evidence)}`).join('\n')}`);
  }
  if (m.keyMoments?.length) {
    head.push(
      `주요 시점:\n${m.keyMoments
        .slice(0, 20)
        .map((k) => `- [${formatClock(k.sec)}] ${k.label}${k.summary ? ` — ${k.summary}` : ''}`)
        .join('\n')}`,
    );
  }
  let block = head.join('\n');
  const utterances = Array.isArray(m.utterances) ? m.utterances : [];
  if (utterances.length) {
    const lines = [];
    let used = 0;
    const budget = Math.max(0, maxChars - block.length);
    for (const u of utterances) {
      const name = u.speaker || '화자';
      const line = `[${formatClock(u.startSec)}] ${name}: ${u.text}`;
      if (used + line.length + 1 > budget) {
        lines.push('… (이하 대화록 생략)');
        break;
      }
      lines.push(line);
      used += line.length + 1;
    }
    block += `\n대화록:\n${lines.join('\n')}`;
  }
  return block;
}

/** Concatenate meeting blocks within a total character budget (most recent first). */
function buildGlobalMeetingContext(meetings, { maxTotalChars = GLOBAL_ASK_MAX_TOTAL_CHARS, maxPerMeetingChars = GLOBAL_ASK_MAX_PER_MEETING_CHARS } = {}) {
  const blocks = [];
  const refs = [];
  let used = 0;
  for (let i = 0; i < meetings.length; i += 1) {
    const m = meetings[i];
    const ref = `M${i + 1}`;
    const remaining = maxTotalChars - used;
    if (remaining < 400) break;
    refs.push({ ref, meeting: m });
    const block = buildGlobalMeetingBlock(m, ref, Math.min(maxPerMeetingChars, remaining));
    blocks.push(block);
    used += block.length + 2;
  }
  return { text: blocks.join('\n\n'), refs };
}

function locateUtteranceByQuote(m, quote) {
  const q = String(quote || '').trim().toLowerCase();
  if (!q) return null;
  for (const u of m.utterances || []) {
    const t = String(u.text || '').toLowerCase();
    if (!t) continue;
    if (t.includes(q) || (q.length >= 4 && q.includes(t))) return u;
  }
  return null;
}

function toSec(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.round(n * 10) / 10;
}

/**
 * Ask a natural-language question across every stored meeting.
 * Returns { answer, evidence: [{ meetingId, sec, speaker, quote }] }.
 */
async function askAllMeetingsWithGemini({
  apiKey,
  model = DEFAULT_MODEL,
  question,
  meetings,
  fetchImpl = fetch,
  timeoutMs = 150_000,
}) {
  const { text: context, refs } = buildGlobalMeetingContext(meetings);
  const prompt =
    `아래는 저장된 전체 회의록 ${meetings.length}건이다. 각 회의는 [M1], [M2] … 번호가 붙어 있다.\n\n` +
    `${context}\n\n` +
    `질문: ${question}\n\n` +
    '위 전체 회의록을 근거로 질문에 답하세요. 어떤 회의에서 누가 어떤 대화를 했는지 회의별로 묶어 한국어로 정리하고, ' +
    '관련된 발화의 원문(quote)과 시각(sec, 초 단위 숫자)을 references에 넣으세요. ' +
    '해당 내용이 회의록에 없으면 지어내지 말고 "회의록에서 찾을 수 없습니다"라고 답하세요. ' +
    '반드시 아래 JSON 형식으로만 응답하세요.\n' +
    '{\n' +
    '  "answer": "질문에 대한 정리",\n' +
    '  "references": [{"meeting": "M1", "sec": 12, "speaker": "화자 2", "quote": "근거가 된 발화 원문"}]\n' +
    '}';
  const body = {
    system_instruction: {
      parts: [
        {
          text: '당신은 저장된 전체 회의록에서 사용자의 질문과 관련된 대화를 찾아 정리하는 검색 비서입니다. 회의록만 근거로 답하고, 근거 회의와 발화 시각을 붙이세요. 반드시 한국어 JSON만 출력하세요.',
        },
      ],
    },
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    generationConfig: { temperature: 0.2, maxOutputTokens: 2048, responseMimeType: 'application/json' },
  };
  const data = await geminiGenerate({ apiKey, model, body, fetchImpl, timeoutMs });
  const raw = responseText(data);
  const parsed = extractJson(raw);
  const byRef = new Map();
  for (const { ref, meeting } of refs) {
    byRef.set(ref, meeting);
    byRef.set(meeting.id, meeting);
  }
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const answer = cleanText(parsed.answer ?? parsed.text ?? '', 4000);
    const list = Array.isArray(parsed.references) ? parsed.references : Array.isArray(parsed.evidence) ? parsed.evidence : [];
    const evidence = [];
    const seen = new Set();
    for (const r of list) {
      if (evidence.length >= GLOBAL_ASK_MAX_REFERENCES) break;
      const obj = typeof r === 'string' ? { meeting: r } : r && typeof r === 'object' ? r : null;
      if (!obj) continue;
      const key = String(obj.meeting ?? obj.meeting_id ?? obj.meetingId ?? obj.id ?? '').trim();
      const m = byRef.get(key) || byRef.get(key.toUpperCase());
      if (!m) continue;
      const quote = cleanText(obj.quote ?? obj.text ?? '', 300);
      const u = locateUtteranceByQuote(m, quote);
      let sec = toSec(obj.sec ?? obj.startSec ?? obj.time);
      if (sec === null && u) sec = toSec(u.startSec);
      const speaker = cleanText(obj.speaker ?? '', 40) || (u ? u.speaker : '');
      const dedupe = `${m.id}|${sec ?? ''}|${quote || (u ? u.text : '')}`;
      if (seen.has(dedupe)) continue;
      seen.add(dedupe);
      evidence.push({ meetingId: m.id, sec, speaker, quote: quote || (u ? cleanText(u.text, 300) : '') });
    }
    if (answer) return { answer, evidence };
  }
  return { answer: cleanText(raw, 4000) || '답변을 만들지 못했습니다.', evidence: [] };
}

const GLOBAL_ASK_STOPWORDS = new Set([
  '어떤', '어떻게', '어디서', '누가', '언제', '뭐라고', '관련', '대화', '얘기', '이야기', '회의', '회의록', '내용',
  '알려줘', '알려', '해줘', '있었어', '있어', '했어', '됐어', '대해', '에서', '으로', '그리고', '그거', '저거', '무슨',
]);

/** Keyword fallback for POST /suite/ask (no Gemini key or Gemini failure). */
function fallbackGlobalAnswer(meetings, question) {
  const tokens = String(question ?? '')
    .toLowerCase()
    .split(/[^0-9a-z가-힣]+/u)
    .filter((t) => t.length >= 2 && !GLOBAL_ASK_STOPWORDS.has(t));
  if (tokens.length === 0) {
    return { answer: '검색할 단어를 찾지 못했습니다. 더 구체적인 검색어를 넣어 보세요. (키워드 검색)', evidence: [] };
  }
  const hits = [];
  for (const m of meetings) {
    const hayParts = [m.title, m.groupName, m.summary];
    for (const d of m.decisions || []) hayParts.push(d.text, d.owner, d.due);
    for (const a of m.actionItems || []) hayParts.push(a.text, a.owner, a.due);
    for (const o of m.openItems || []) hayParts.push(o.text);
    for (const u of m.utterances || []) hayParts.push(u.text, u.speaker);
    const hay = hayParts.filter(Boolean).join('\n').toLowerCase();
    const matchedTokens = tokens.filter((t) => hay.includes(t));
    if (matchedTokens.length === 0) continue;
    let score = matchedTokens.length * 10;
    const uttHits = [];
    for (const u of m.utterances || []) {
      const lower = String(u.text || '').toLowerCase();
      const toks = matchedTokens.filter((t) => lower.includes(t));
      if (toks.length) uttHits.push({ u, toks: toks.length, len: toks.join('').length });
    }
    for (const d of m.decisions || []) if (matchedTokens.some((t) => String(d.text || '').toLowerCase().includes(t))) score += 3;
    for (const a of m.actionItems || []) if (matchedTokens.some((t) => String(a.text || '').toLowerCase().includes(t))) score += 3;
    for (const o of m.openItems || []) if (matchedTokens.some((t) => String(o.text || '').toLowerCase().includes(t))) score += 2;
    if (matchedTokens.some((t) => String(m.summary || '').toLowerCase().includes(t))) score += 3;
    if (matchedTokens.some((t) => String(m.title || '').toLowerCase().includes(t))) score += 3;
    uttHits.sort((a, b) => b.toks - a.toks || b.len - a.len || a.u.startSec - b.u.startSec);
    for (const h of uttHits) score += 1 + h.toks;
    hits.push({ m, score, matchedTokens, uttHits: uttHits.slice(0, 3) });
  }
  hits.sort((a, b) => b.score - a.score || (b.m.createdAt || 0) - (a.m.createdAt || 0));
  if (hits.length === 0) {
    return { answer: '회의록에서 질문과 맞는 내용을 찾지 못했습니다. (키워드 검색)', evidence: [] };
  }
  const evidence = [];
  const lines = [`질문과 관련된 회의록 ${hits.length}건을 찾았습니다. (키워드 검색)`];
  for (const hit of hits.slice(0, 5)) {
    const { m } = hit;
    lines.push('');
    lines.push(`• ${m.title}${m.recordedLabel ? ` (${m.recordedLabel})` : ''} — ${hit.matchedTokens.join(', ')}`);
    if (hit.uttHits.length) {
      for (const h of hit.uttHits.slice(0, 2)) {
        const quote = cleanText(h.u.text, 200);
        lines.push(`   - [${formatClock(h.u.startSec)}] ${h.u.speaker || '화자'}: ${quote}`);
        evidence.push({ meetingId: m.id, sec: toSec(h.u.startSec), speaker: h.u.speaker || '', quote });
      }
      continue;
    }
    // No transcript hit: cite the decision / action item that matched, if any.
    const item = [...(m.decisions || []), ...(m.actionItems || []), ...(m.openItems || [])].find((it) =>
      hit.matchedTokens.some((t) => String(it.text || '').toLowerCase().includes(t)),
    );
    if (item) {
      const ev = Array.isArray(item.evidence) ? item.evidence.find((e) => Number.isFinite(Number(e?.sec))) : null;
      lines.push(`   - ${cleanText(item.text, 200)}`);
      evidence.push({
        meetingId: m.id,
        sec: ev ? toSec(ev.sec) : null,
        speaker: '',
        quote: cleanText(item.text, 300),
      });
    } else if (m.summary) {
      lines.push(`   - ${cleanText(m.summary, 200)}`);
      evidence.push({ meetingId: m.id, sec: null, speaker: '', quote: cleanText(m.summary, 300) });
    }
  }
  return { answer: lines.join('\n'), evidence: evidence.slice(0, GLOBAL_ASK_MAX_REFERENCES) };
}

module.exports = {
  SUPPORTED_LANGS,
  MAX_LIVE_REPLY_CHARS,
  MAX_TRANSLATION_CHARS,
  DEFAULT_UPLOAD_THRESHOLD_BYTES,
  detectLanguage,
  resolvePair,
  pairLabel,
  translationDirection,
  ttsLangFor,
  cleanSubtitle,
  formatClock,
  liveChatWithGemini,
  liveChatAudioWithGemini,
  liveTranslateWithGemini,
  liveTranslateAudioWithGemini,
  uploadAudioFileToGemini,
  generateWithAudio,
  analyzeMeetingWithGemini,
  normalizeMeetingAnalysis,
  resummarizeWithGemini,
  askMeetingWithGemini,
  fallbackMeetingAnswer,
  askAllMeetingsWithGemini,
  fallbackGlobalAnswer,
  buildGlobalMeetingContext,
  summarizeGroupWithGemini,
  buildMeetingAnalysisPrompt,
};
