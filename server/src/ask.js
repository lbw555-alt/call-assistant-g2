'use strict';

/**
 * Question answering over stored call records.
 *
 * - With GEMINI_API_KEY: Gemini (gemini-2.5-flash) answers from a compact
 *   context built from the stored calls. For /ask-audio the audio is attached
 *   inline and Gemini both transcribes the question and answers it.
 * - Without a key: /ask falls back to a keyword search over titles,
 *   participants, summaries, action items, events and transcripts, and /ask-audio
 *   returns a guidance message.
 */

const crypto = require('node:crypto');

const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';
const DEFAULT_MODEL = 'gemini-3.5-flash-lite';
const MAX_CONTEXT_CHARS = 12_000;
const MAX_ANSWER_CHARS = 1200;

const ASK_SYSTEM_PROMPT =
  '당신은 사용자의 통화 기록 비서입니다. 아래 "통화 기록"에 있는 내용만 근거로 한국어로 간결하게 답하세요. ' +
  '기록에 없는 내용은 왜곡하지 말고 기록에서 찾을 수 없다고 말하세요. ' +
  '스마트 안경 화면에 표시되므로 3~6줄, 400자 이내의 평문으로 답하고 목록 기호 외의 마크다운은 쓰지 마세요.';

const AUDIO_PROMPT_TAIL =
  '. 반드시 아래 JSON 형식으로만 응답하세요: {"question": "받아쓴 질문", "answer": "답변"}';

const NO_KEY_AUDIO_MESSAGE =
  '음성 질문은 서버에 GEMINI_API_KEY가 설정되어야 사용할 수 있습니다. ' +
  '지금은 휴대폰 화면에서 텍스트로 질문해 주세요.';

function truncate(value, max) {
  const text = String(value ?? '');
  if (text.length <= max) return text;
  return text.slice(0, Math.max(0, max - 1)) + '…';
}

function formatEventLine(event) {
  const parts = [event.title, [event.date, event.time].filter(Boolean).join(' '), event.location].filter(Boolean);
  return parts.join(' · ');
}

function formatCallForContext(call, transcriptBudget = 4000) {
  const lines = [];
  lines.push(`### 통화: ${call.title}`);
  lines.push(`- id: ${call.id}`);
  if (call.recordedAt) lines.push(`- 일시: ${call.recordedAt}`);
  if (call.fileName) lines.push(`- 파일: ${call.fileName}`);
  if (call.participants && call.participants.length) lines.push(`- 참석자: ${call.participants.join(', ')}`);
  if (call.summary) lines.push(`- 요약: ${call.summary}`);
  if (call.actionItems && call.actionItems.length) {
    lines.push('- 할 일: ' + call.actionItems.map((item, i) => `${i + 1}) ${item}`).join(' / '));
  }
  if (call.events && call.events.length) {
    lines.push('- 약속: ' + call.events.map(formatEventLine).filter(Boolean).join(' / '));
  }
  if (call.transcript && call.transcript.length) {
    lines.push('- 전사:');
    let used = 0;
    for (const line of call.transcript) {
      const text = `${line.speaker}: ${line.text}`;
      if (used + text.length > transcriptBudget) {
        lines.push('  … (전사 이하 생략)');
        break;
      }
      lines.push('  ' + text);
      used += text.length;
    }
  }
  return lines.join('\n');
}

/** Build the context block passed to Gemini; newest calls first. */
function buildContext(calls, maxChars = MAX_CONTEXT_CHARS) {
  const blocks = [];
  let used = 0;
  for (const call of calls) {
    const block = formatCallForContext(call);
    if (used + block.length > maxChars) {
      const remaining = maxChars - used;
      if (remaining > 400) blocks.push(block.slice(0, remaining - 1) + '…');
      break;
    }
    blocks.push(block);
    used += block.length + 2;
  }
  return blocks.join('\n\n');
}

// ------------------------------------------------------------------ keyword fallback

const STOPWORDS = new Set([
  '통화', '관련', '내용', '알려줘', '알려', '뭐야', '무엇', '어떤', '언제', '어디', '누가', '누구',
  '했어', '했나', '있어', '있는', '있었', '그', '이', '저', '좀', '대해', '대해서', '뭐', '말해',
  '줘', '정리', '해줘', '봐', '줄', '수', '없', '나', '내', '우리', '사람', '이야기', '해준', '했던',
  '지난', '최근', '요약', '질문', '뭔데', '뭐라고', '했지', '한', '된', '할', '하는', '거', '것',
]);

const PARTICLE_SUFFIXES = [
  '이랑', '하고', '에서', '에게', '으로', '까지', '부터', '보다', '처럼', '같이', '인지', '인가',
  '은', '는', '을', '를', '의', '에', '로', '와', '과', '랑', '도', '만', '가', '이', '야', '아', '요',
];

function stripParticle(token) {
  for (const suffix of PARTICLE_SUFFIXES) {
    if (token.length > suffix.length + 1 && token.endsWith(suffix)) {
      return token.slice(0, token.length - suffix.length);
    }
  }
  return token;
}

function tokenize(question) {
  const cleaned = String(question ?? '').toLowerCase();
  const rough = cleaned.split(/[^0-9a-z가-힣]+/u).filter(Boolean);
  const tokens = new Set();
  for (const part of rough) {
    if (part.length < 2 && !/^\d$/.test(part)) continue;
    if (STOPWORDS.has(part)) continue;
    tokens.add(part);
    const stripped = stripParticle(part);
    if (stripped.length >= 2 && !STOPWORDS.has(stripped)) tokens.add(stripped);
  }
  return [...tokens];
}

function countOccurrences(haystack, needle) {
  if (!haystack || !needle) return 0;
  let count = 0;
  let index = 0;
  while (count < 3) {
    const found = haystack.indexOf(needle, index);
    if (found === -1) break;
    count += 1;
    index = found + needle.length;
  }
  return count;
}

function scoreCalls(calls, tokens) {
  const scored = [];
  for (const call of calls) {
    const titleText = `${call.title} ${(call.participants || []).join(' ')}`.toLowerCase();
    const eventText = (call.events || []).map(formatEventLine).join(' ').toLowerCase();
    const actionText = (call.actionItems || []).join(' ').toLowerCase();
    const summaryText = (call.summary || '').toLowerCase();
    const transcriptLines = (call.transcript || []).map((line) => ({
      line,
      text: `${line.speaker}: ${line.text}`.toLowerCase(),
    }));

    let score = 0;
    const matchedLines = [];
    for (const token of tokens) {
      if (titleText.includes(token)) score += 5;
      if (eventText.includes(token)) score += 4;
      if (actionText.includes(token)) score += 3;
      if (summaryText.includes(token)) score += 2;
      for (const entry of transcriptLines) {
        if (matchedLines.length >= 3) break;
        if (entry.text.includes(token) && !matchedLines.some((m) => m.text === entry.text)) {
          matchedLines.push({ line: entry.line, text: entry.text });
          score += 1;
        }
      }
    }
    scored.push({ call, score, matchedLines });
  }
  scored.sort((a, b) => b.score - a.score || compareCallDate(b.call, a.call));
  return scored;
}

function compareCallDate(a, b) {
  const da = Date.parse(a.recordedAt || '');
  const db = Date.parse(b.recordedAt || '');
  return (Number.isFinite(da) ? da : 0) - (Number.isFinite(db) ? db : 0);
}

function dateLabel(recordedAt) {
  const ms = Date.parse(recordedAt || '');
  if (!Number.isFinite(ms)) return recordedAt || '';
  const d = new Date(ms);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  return `${y}.${m}.${day} ${hh}:${mm}`;
}

/**
 * Keyword fallback answer used when GEMINI_API_KEY is not configured (or the
 * Gemini call fails). Returns { answer, usedCalls }.
 */
function fallbackAnswer(calls, question) {
  if (!calls || calls.length === 0) {
    return {
      answer: '저장된 통화 기록이 없습니다. 먼저 통화 기록을 동기화해 주세요.',
      usedCalls: [],
    };
  }
  const tokens = tokenize(question);
  const scored = tokens.length ? scoreCalls(calls, tokens) : [];
  const hits = scored.filter((entry) => entry.score > 0);
  const primary = hits[0] || null;

  if (!primary) {
    const latest = [...calls].sort(compareCallDate).reverse()[0];
    const lines = [`질문과 바로 맞는 기록은 없어 가장 최근 통화를 요약합니다.`, ''];
    lines.push(`${dateLabel(latest.recordedAt)} · ${latest.title}`);
    if (latest.summary) lines.push(latest.summary);
    const ev = (latest.events || [])[0];
    if (ev) lines.push(`약속: ${formatEventLine(ev)}`);
    return { answer: truncate(lines.join('\n'), MAX_ANSWER_CHARS), usedCalls: [latest.id] };
  }

  const call = primary.call;
  const lines = [`${dateLabel(call.recordedAt)} "${call.title}" 통화에서 찾은 내용입니다.`, ''];
  if (call.summary) lines.push(call.summary);
  for (const event of call.events || []) {
    const line = formatEventLine(event);
    if (line) lines.push(`약속: ${line}`);
  }
  if (call.actionItems && call.actionItems.length) {
    lines.push(`할 일: ${call.actionItems.slice(0, 3).join(' / ')}`);
  }
  for (const match of primary.matchedLines.slice(0, 2)) {
    lines.push(`"${truncate(match.text, 160)}"`);
  }
  if (hits.length > 1) lines.push('', `관련 통화 ${hits.length}건`);
  return {
    answer: truncate(lines.join('\n'), MAX_ANSWER_CHARS),
    usedCalls: hits.slice(0, 3).map((entry) => entry.call.id),
  };
}

// ------------------------------------------------------------------ Gemini

function extractJson(text) {
  if (typeof text !== 'string') return null;
  let raw = text.trim();
  const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(raw);
  if (fence) raw = fence[1].trim();
  try {
    return JSON.parse(raw);
  } catch {
    /* try to locate an embedded object */
  }
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start !== -1 && end > start) {
    try {
      return JSON.parse(raw.slice(start, end + 1));
    } catch {
      return null;
    }
  }
  return null;
}

function responseText(data) {
  const parts = data?.candidates?.[0]?.content?.parts;
  if (!Array.isArray(parts)) return '';
  return parts
    .map((part) => (typeof part?.text === 'string' ? part.text : ''))
    .join('')
    .trim();
}

async function geminiGenerate({ apiKey, model = DEFAULT_MODEL, body, fetchImpl = fetch, timeoutMs = 60_000 }) {
  const url = `${GEMINI_API_BASE}/${encodeURIComponent(model)}:generateContent`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('gemini_timeout')), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    if (!res.ok) {
      const detail = data?.error?.message ? `: ${data.error.message}` : '';
      const err = new Error(`Gemini request failed (HTTP ${res.status})${detail}`);
      err.status = res.status;
      throw err;
    }
    return data;
  } finally {
    clearTimeout(timer);
  }
}

async function askWithGemini({ apiKey, model = DEFAULT_MODEL, calls, question, fetchImpl = fetch, timeoutMs = 60_000 }) {
  const context = buildContext(calls);
  const prompt = `통화 기록:\n${context || '(없음)'}\n\n질문: ${question}`;
  const body = {
    system_instruction: { parts: [{ text: ASK_SYSTEM_PROMPT }] },
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    generationConfig: { temperature: 0.2, maxOutputTokens: 1024 },
  };
  const data = await geminiGenerate({ apiKey, model, body, fetchImpl, timeoutMs });
  const answer = responseText(data);
  if (!answer) throw new Error('Gemini returned an empty answer');
  return { answer: truncate(answer, MAX_ANSWER_CHARS) };
}

async function askAudioWithGemini({
  apiKey,
  model = DEFAULT_MODEL,
  calls,
  audioBase64,
  mimeType,
  fetchImpl = fetch,
  timeoutMs = 120_000,
}) {
  const context = buildContext(calls);
  const prompt =
    '첨부한 오디오는 사용자가 스마트 안경으로 녹음한 한국어 질문입니다.\n' +
    '1) 질문을 정확히 받아쓰고 2) 아래 통화 기록만 근거로 한국어로 간결하게(최대 6줄, 400자 이내) 답하세요. ' +
    '기록에 없으면 모른다고 답하세요' +
    AUDIO_PROMPT_TAIL +
    `\n\n통화 기록:\n${context || '(없음)'}`;
  const body = {
    contents: [
      {
        role: 'user',
        parts: [{ text: prompt }, { inline_data: { mime_type: mimeType, data: audioBase64 } }],
      },
    ],
    generationConfig: { temperature: 0.2, maxOutputTokens: 2048, responseMimeType: 'application/json' },
  };
  const data = await geminiGenerate({ apiKey, model, body, fetchImpl, timeoutMs });
  const text = responseText(data);
  const parsed = extractJson(text);
  if (parsed && typeof parsed === 'object') {
    const question = typeof parsed.question === 'string' ? parsed.question.trim() : '';
    const answer = typeof parsed.answer === 'string' ? parsed.answer.trim() : '';
    if (answer) return { question: truncate(question, 400), answer: truncate(answer, MAX_ANSWER_CHARS) };
  }
  if (text) {
    // Model ignored the JSON request: keep its text as the answer, no transcript.
    return { question: '', answer: truncate(text, MAX_ANSWER_CHARS) };
  }
  throw new Error('Gemini returned an empty audio answer');
}

const TRANSCRIBE_PROMPT =
  '첨부한 오디오는 사용자가 스마트 안경으로 녹음한 한국어 질문입니다. ' +
  '질문만 정확히 받아쓰세요. 설명·따옴표·머리말 없이 받아쓴 질문 한 줄만 한국어로 출력하세요. ' +
  '들리지 않거나 비어 있으면 빈 문자열만 출력하세요.';

/** Speech-to-text only (used by D-Cast G2 /dcast/ask-audio). Returns { text }. */
async function transcribeWithGemini({ apiKey, model = DEFAULT_MODEL, audioBase64, mimeType, fetchImpl = fetch, timeoutMs = 60_000 }) {
  const body = {
    contents: [
      {
        role: 'user',
        parts: [{ text: TRANSCRIBE_PROMPT }, { inline_data: { mime_type: mimeType, data: audioBase64 } }],
      },
    ],
    generationConfig: { temperature: 0, maxOutputTokens: 512 },
  };
  const data = await geminiGenerate({ apiKey, model, body, fetchImpl, timeoutMs });
  const raw = responseText(data);
  const text = raw
    .replace(/^```[\s\S]*?```$/, (m) => m.replace(/^```[a-z]*\s*/i, '').replace(/```$/, ''))
    .trim()
    .replace(/^["'“”‘’]+|["'“”‘’]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) throw new Error('Gemini returned an empty transcript');
  return { text: truncate(text, 400) };
}

function hashKey(value) {
  return crypto.createHash('sha256').update(String(value || ''), 'utf8').digest('hex').slice(0, 12);
}

module.exports = {
  DEFAULT_MODEL,
  GEMINI_API_BASE,
  MAX_ANSWER_CHARS,
  NO_KEY_AUDIO_MESSAGE,
  ASK_SYSTEM_PROMPT,
  TRANSCRIBE_PROMPT,
  buildContext,
  formatCallForContext,
  formatEventLine,
  tokenize,
  fallbackAnswer,
  extractJson,
  responseText,
  geminiGenerate,
  askWithGemini,
  askAudioWithGemini,
  transcribeWithGemini,
  hashKey,
};
