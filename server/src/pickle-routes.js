'use strict';

/**
 * Pickle G2 standalone routes (`/pickle/*`).
 *
 * Fully independent of the D-Cast relay (`/dcast/*`, which waits for the
 * D-Cast tablet to poll and answer). Here the relay server answers the glasses
 * question itself, immediately, with Gemini — so the glasses app (Pickle G2)
 * keeps working even when the tablet and D-Cast are both off.
 *
 * The server already holds the user's context in its own stores:
 *   - Google Calendar events + Google Tasks  (/cal/*  → CalStore)
 *   - recent call summaries                  (/calls  → CallStore)
 *   - NH Investment holdings                 (/nh/portfolio → PortfolioStore)
 * They are summarized into a compact context block, together with today's date
 * in Asia/Seoul, and passed to Gemini along with the question.
 *
 * Routes (all require `x-access-key: <ACCESS_KEY>` or `Authorization: Bearer <key>`):
 *
 *   GET    /pickle/state?limit=15   recent questions with their answers (newest first, max 30)
 *   POST   /pickle/ask              { text | question, source? } -> answer generated + stored
 *   POST   /pickle/ask-audio        audio (base64 JSON or raw body) -> Gemini transcription
 *                                   -> answer generated + stored (one call, no polling)
 *   DELETE /pickle/state            clear the stored history (maintenance / test cleanup)
 *
 * State persists to /tmp/pickle-db.json (PICKLE_DB_PATH overrides; free Render
 * wipes /tmp on restart, which just clears old questions).
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { URL } = require('node:url');
const { decodeBase64Audio, prepareAudioForGemini } = require('./audio');
const {
  MAX_ANSWER_CHARS,
  NO_KEY_AUDIO_MESSAGE,
  fallbackAnswer,
  geminiGenerate,
  responseText,
  transcribeWithGemini,
} = require('./ask');
const { classifyQuadrant } = require('./cal-store');

const SERVICE_NAME = 'pickle-g2-standalone';
const SERVICE_VERSION = '0.1.0';

const MAX_JSON_BYTES = 256 * 1024;
const MAX_AUDIO_BYTES = 15 * 1024 * 1024;
const MAX_QUESTION_CHARS = 2000;
const PICKLE_MAX_ANSWER_CHARS = 1000;
const MAX_QUESTIONS = 50;
const MAX_NOTICES = 10;
const DEFAULT_STATE_LIMIT = 15;
const MAX_STATE_LIMIT = 30;
const STATUSES = ['working', 'done', 'error'];

const KST_OFFSET_MS = 9 * 60 * 60 * 1000;
const WEEKDAYS = ['일', '월', '화', '수', '목', '금', '토'];
const QUADRANT_LABEL = { execute: '실행', plan: '계획', delegate: '위임', eliminate: '제거' };
const QUADRANT_ORDER = { execute: 0, plan: 1, delegate: 2, eliminate: 3 };

// Character budgets per context section (the sum stays under ~12k chars).
const CALENDAR_BUDGET = 3200;
const TASKS_BUDGET = 2400;
const PORTFOLIO_BUDGET = 2200;
const CALLS_BUDGET = 3800;
const UPCOMING_DAYS = 45;
const MAX_CONTEXT_EVENTS = 30;
const MAX_CONTEXT_TASKS = 25;
const MAX_CONTEXT_CALLS = 8;

const PICKLE_SYSTEM_PROMPT =
  "당신은 이병욱 님의 스마트 안경 앱 'Pickle G2'에서 질문에 바로 답하는 개인 비서 '백곰(피클)'입니다. " +
  '아래 규칙을 반드시 지키세요.\n' +
  '1. 결론·핵심부터 첫 줄에 답합니다. 인사말·서론·되묻기는 쓰지 않습니다.\n' +
  '2. 스마트 안경 화면에 그대로 표시되므로 평문만 씁니다. **굵게**, ## 제목, ``` 코드블록, | 표 같은 마크다운 기호를 쓰지 않습니다. 목록이 꼭 필요하면 줄마다 "· "로 시작합니다.\n' +
  '3. 전체 6줄 이내, 400자 이내로 짧고 실용적으로 답합니다. 항목이 많으면 중요한 것 2~3개만 고릅니다.\n' +
  '4. [오늘]의 날짜·시각(Asia/Seoul)을 기준으로 오늘·내일·요일·날짜를 계산합니다.\n' +
  '5. 일정·할 일·통화·보유 주식처럼 사용자 데이터에 관한 질문은 아래 [사용자 데이터]만 근거로 답합니다. 데이터에 없으면 지어내지 말고 "확인된 내용이 없어요"처럼 짧게 말합니다. 일반 상식·추천 질문은 아는 대로 짧게 답합니다.\n' +
  '6. 주식 보유 데이터에는 현재 시세가 없으므로 현재가·평가금액·수익률은 알 수 없다고 안내하고, 보유 수량·평균단가·예수금만 답합니다.\n' +
  '7. 통화 데이터는 요약만 있으므로 요약에 없는 통화 세부 내용은 없다고 말합니다.';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, x-access-key, Authorization',
  'Access-Control-Max-Age': '600',
};

function timingSafeKeyEquals(provided, expected) {
  if (typeof provided !== 'string' || provided.length === 0) return false;
  const a = crypto.createHash('sha256').update(provided, 'utf8').digest();
  const b = crypto.createHash('sha256').update(expected, 'utf8').digest();
  return crypto.timingSafeEqual(a, b);
}

function defaultAuthenticate(req, accessKey) {
  if (!accessKey) return true;
  const header = req.headers['x-access-key'];
  const provided = Array.isArray(header) ? header[0] : header;
  if (timingSafeKeyEquals(provided, accessKey)) return true;
  const auth = req.headers.authorization;
  if (typeof auth === 'string' && /^Bearer\s+/i.test(auth)) {
    return timingSafeKeyEquals(auth.replace(/^Bearer\s+/i, '').trim(), accessKey);
  }
  return false;
}

function sendJson(res, status, payload) {
  if (res.writableEnded) return;
  const data = JSON.stringify(payload);
  res.writeHead(status, {
    ...CORS_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(data),
    'Cache-Control': 'no-store',
  });
  res.end(data);
}

function readBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let aborted = false;
    req.on('data', (chunk) => {
      if (aborted) return;
      total += chunk.length;
      if (total > maxBytes) {
        aborted = true;
        const err = new Error('Payload too large');
        err.status = 413;
        reject(err);
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (aborted) return;
      resolve(Buffer.concat(chunks));
    });
    req.on('error', (err) => reject(Object.assign(err, { status: 400 })));
  });
}

function parseJsonBuffer(buffer) {
  const raw = buffer.toString('utf8').trim();
  if (!raw) {
    const err = new Error('Empty body');
    err.status = 400;
    throw err;
  }
  try {
    return JSON.parse(raw);
  } catch {
    const err = new Error('Invalid JSON');
    err.status = 400;
    throw err;
  }
}

function str(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function clip(value, max) {
  const text = typeof value === 'string' ? value : '';
  return text.length > max ? text.slice(0, max) : text;
}

function truncate(value, max) {
  const text = String(value ?? '');
  if (text.length <= max) return text;
  return text.slice(0, Math.max(0, max - 1)) + '…';
}

// ------------------------------------------------------------------ answer formatting

/**
 * Gemini answers are shown verbatim on the glasses text container, so strip the
 * markdown that would waste screen space or look like noise (`**`, `##`,
 * backticks, bullets, link syntax).
 */
function cleanAnswerForGlasses(raw) {
  if (typeof raw !== 'string') return '';
  let text = raw.replace(/\r\n?/g, '\n');
  text = text.replace(/```[a-zA-Z0-9_-]*\n?/g, '');
  text = text.replace(/^\s{0,3}#{1,6}\s*/gm, '');
  text = text.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '$1');
  text = text.replace(/^\s*[-*+]\s+/gm, '· ');
  text = text.replace(/\*\*(.+?)\*\*/g, '$1').replace(/__(.+?)__/g, '$1');
  text = text.replace(/(?<!\*)\*(?!\*)([^*\n]+?)\*(?!\*)/g, '$1');
  text = text.replace(/`([^`]+)`/g, '$1');
  text = text.replace(/^\s*>\s?/gm, '');
  text = text.replace(/[ \t]+\n/g, '\n');
  text = text.replace(/\n{3,}/g, '\n\n');
  return text.trim();
}

// ------------------------------------------------------------------ context building

function kstNowParts(ms) {
  const d = new Date(ms + KST_OFFSET_MS);
  const y = d.getUTCFullYear();
  const mo = String(d.getUTCMonth() + 1).padStart(2, '0');
  const da = String(d.getUTCDate()).padStart(2, '0');
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mi = String(d.getUTCMinutes()).padStart(2, '0');
  return {
    ymd: `${y}-${mo}-${da}`,
    label: `${y}-${mo}-${da} (${WEEKDAYS[d.getUTCDay()]}) ${hh}:${mi}`,
  };
}

function addDaysYmd(ymd, days) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(ymd || ''));
  if (!m) return ymd;
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) + days * 86_400_000;
  const d = new Date(ms);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

function weekdayOfYmd(ymd) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(ymd || ''));
  if (!m) return '';
  return WEEKDAYS[new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))).getUTCDay()];
}

function formatNumber(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '';
  const rounded = Number.isInteger(value) ? String(value) : String(Math.round(value * 100) / 100);
  const [intPart, dec] = rounded.split('.');
  const grouped = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return dec ? `${grouped}.${dec}` : grouped;
}

function fitLines(lines, budget) {
  const out = [];
  let used = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const cost = line.length + (out.length > 0 ? 1 : 0);
    if (used + cost > budget) {
      if (out.length === 0) out.push(truncate(line, budget));
      const remaining = lines.length - i;
      if (remaining > 0) out.push(`… 외 ${remaining}줄`);
      break;
    }
    out.push(line);
    used += cost;
  }
  return out.join('\n');
}

function formatEventForContext(event) {
  const start = String(event.start || '');
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}))?/.exec(start);
  if (!m) return `· ${clip(String(event.title || ''), 80)}`;
  const [, , mo, da, hh, mi] = m;
  const wd = weekdayOfYmd(start.slice(0, 10));
  let when = `${mo}/${da}(${wd})`;
  if (hh) {
    when += ` ${hh}:${mi}`;
    const em = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(String(event.end || ''));
    if (em && em[1] === m[1] && em[2] === mo && em[3] === da) when += `~${em[4]}:${em[5]}`;
  } else {
    when += ' 종일';
  }
  const title = clip(String(event.title || '(제목 없음)'), 80);
  const location = event.location ? ` (${clip(String(event.location), 40)})` : '';
  return `· ${when} · ${title}${location}`;
}

function buildCalendarLines(calStore, todayYmd) {
  if (!calStore || typeof calStore.snapshot !== 'function') return [];
  let snap;
  try {
    snap = calStore.snapshot();
  } catch {
    return [];
  }
  const events = Array.isArray(snap.events) ? snap.events : [];
  const untilYmd = addDaysYmd(todayYmd, UPCOMING_DAYS);
  const upcoming = events
    .filter((e) => {
      const ymd = String(e.start || '').slice(0, 10);
      return /^\d{4}-\d{2}-\d{2}$/.test(ymd) && ymd >= todayYmd && ymd <= untilYmd;
    })
    .sort((a, b) => String(a.start).localeCompare(String(b.start)) || String(a.id).localeCompare(String(b.id)));
  const shown = upcoming.slice(0, MAX_CONTEXT_EVENTS);
  const lines = shown.map(formatEventForContext);
  if (upcoming.length > shown.length) lines.push(`… 외 ${upcoming.length - shown.length}건`);
  return lines;
}

function buildTaskLines(calStore) {
  if (!calStore || typeof calStore.snapshot !== 'function') return { lines: [], total: 0 };
  let snap;
  try {
    snap = calStore.snapshot();
  } catch {
    return { lines: [], total: 0 };
  }
  const tasks = (Array.isArray(snap.tasks) ? snap.tasks : []).filter((t) => t.status !== 'completed');
  const withQuad = tasks.map((t) => ({ ...t, quadrant: classifyQuadrant(t.notes) }));
  withQuad.sort((a, b) => {
    const qa = QUADRANT_ORDER[a.quadrant] ?? 9;
    const qb = QUADRANT_ORDER[b.quadrant] ?? 9;
    if (qa !== qb) return qa - qb;
    const da = a.due || '9999-99-99';
    const db = b.due || '9999-99-99';
    if (da !== db) return da < db ? -1 : 1;
    return String(a.title).localeCompare(String(b.title), 'ko');
  });
  const shown = withQuad.slice(0, MAX_CONTEXT_TASKS);
  const lines = shown.map((t) => {
    const due = t.due ? ` (마감 ${String(t.due).slice(5).replace('-', '/')})` : '';
    const note = String(t.notes || '')
      .replace(/!/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    const notePart = note && note !== t.title ? ` — ${clip(note, 40)}` : '';
    return `· [${QUADRANT_LABEL[t.quadrant] || t.quadrant}] ${clip(String(t.title || ''), 70)}${due}${notePart}`;
  });
  if (withQuad.length > shown.length) lines.push(`… 외 ${withQuad.length - shown.length}건`);
  return { lines, total: withQuad.length };
}

function buildPortfolioLines(portfolioStore) {
  if (!portfolioStore || typeof portfolioStore.snapshot !== 'function') return [];
  let snap;
  try {
    snap = portfolioStore.snapshot();
  } catch {
    return [];
  }
  const portfolio = snap && snap.portfolio ? snap.portfolio : null;
  const accounts = portfolio && Array.isArray(portfolio.accounts) ? portfolio.accounts : [];
  const lines = [];
  for (const acc of accounts) {
    const currency = acc.currency === 'USD' ? '$' : acc.currency === 'KRW' ? '₩' : '';
    const cash = typeof acc.cash === 'number' ? ` · 예수금 ${currency}${formatNumber(acc.cash)}` : '';
    lines.push(`[${acc.name || acc.id} · ${acc.currency}${cash}]`);
    for (const h of Array.isArray(acc.holdings) ? acc.holdings : []) {
      const avg = typeof h.avgPrice === 'number' ? ` · 평단 ${currency}${formatNumber(h.avgPrice)}` : '';
      lines.push(`· ${h.symbol} ${clip(String(h.name || ''), 30)} ${formatNumber(h.qty)}주${avg}`);
    }
  }
  return lines;
}

function formatCallDate(recordedAt) {
  const ms = Date.parse(recordedAt || '');
  if (!Number.isFinite(ms)) return String(recordedAt || '');
  const d = new Date(ms + KST_OFFSET_MS);
  const mo = String(d.getUTCMonth() + 1).padStart(2, '0');
  const da = String(d.getUTCDate()).padStart(2, '0');
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mi = String(d.getUTCMinutes()).padStart(2, '0');
  return `${mo}/${da}(${WEEKDAYS[d.getUTCDay()]}) ${hh}:${mi}`;
}

function buildCallBlocks(callStore) {
  if (!callStore || typeof callStore.list !== 'function') return [];
  let calls;
  try {
    calls = callStore.list();
  } catch {
    return [];
  }
  const blocks = [];
  for (const call of (Array.isArray(calls) ? calls : []).slice(0, MAX_CONTEXT_CALLS)) {
    const lines = [`### ${formatCallDate(call.recordedAt)} · ${clip(String(call.title || ''), 60)}`];
    if (Array.isArray(call.participants) && call.participants.length > 0) {
      lines.push(`- 참석: ${clip(call.participants.join(', '), 80)}`);
    }
    if (call.summary) lines.push(`- 요약: ${clip(String(call.summary).replace(/\s+/g, ' '), 320)}`);
    if (Array.isArray(call.actionItems) && call.actionItems.length > 0) {
      const items = call.actionItems.slice(0, 3).map((item) => clip(String(item), 80));
      lines.push(`- 할 일: ${items.join(' / ')}`);
    }
    if (Array.isArray(call.events) && call.events.length > 0) {
      const events = call.events
        .slice(0, 3)
        .map((e) => [e.title, [e.date, e.time].filter(Boolean).join(' '), e.location].filter(Boolean).join(' '))
        .filter(Boolean)
        .map((line) => clip(line, 80));
      if (events.length > 0) lines.push(`- 약속: ${events.join(' / ')}`);
    }
    blocks.push(lines.join('\n'));
  }
  return blocks;
}

/**
 * Summarize the server-side stores into the context block handed to Gemini.
 * Returns { today, todayYmd, text, sources } where sources lists the sections
 * that actually contributed data (calendar | tasks | portfolio | calls).
 */
function buildUserContext({ calStore, callStore, portfolioStore, now } = {}, nowMs = Date.now()) {
  const today = kstNowParts(nowMs);
  const sections = [];
  const sources = [];

  const calendarLines = buildCalendarLines(calStore, today.ymd);
  if (calendarLines.length > 0) {
    sections.push({ source: 'calendar', title: `구글 캘린더 (오늘부터 ${UPCOMING_DAYS}일)`, text: fitLines(calendarLines, CALENDAR_BUDGET) });
    sources.push('calendar');
  }

  const { lines: taskLines, total: taskTotal } = buildTaskLines(calStore);
  if (taskLines.length > 0) {
    sections.push({ source: 'tasks', title: `할 일 (미완료 ${taskTotal}건)`, text: fitLines(taskLines, TASKS_BUDGET) });
    sources.push('tasks');
  }

  const portfolioLines = buildPortfolioLines(portfolioStore);
  if (portfolioLines.length > 0) {
    sections.push({
      source: 'portfolio',
      title: 'NH투자증권 보유 종목 (현재 시세 없음)',
      text: fitLines(portfolioLines, PORTFOLIO_BUDGET),
    });
    sources.push('portfolio');
  }

  const callBlocks = buildCallBlocks(callStore);
  if (callBlocks.length > 0) {
    sections.push({ source: 'calls', title: '최근 통화 요약', text: fitLines(callBlocks.join('\n\n').split('\n'), CALLS_BUDGET) });
    sources.push('calls');
  }

  const text =
    sections.length > 0
      ? sections.map((s) => `=== ${s.title} ===\n${s.text}`).join('\n\n')
      : '(서버에 저장된 일정·할 일·통화·주식 데이터가 아직 없습니다.)';
  return { today: today.label, todayYmd: today.ymd, text, sources };
}

function buildAnswerPrompt(question, context) {
  return `[오늘] ${context.today} (Asia/Seoul)\n\n[사용자 데이터]\n${context.text}\n\n질문: ${question}`;
}

async function generatePickleAnswer({ apiKey, model, question, context, fetchImpl = fetch, timeoutMs = 45_000 }) {
  const body = {
    system_instruction: { parts: [{ text: PICKLE_SYSTEM_PROMPT }] },
    contents: [{ role: 'user', parts: [{ text: buildAnswerPrompt(question, context) }] }],
    generationConfig: { temperature: 0.3, maxOutputTokens: 1024 },
  };
  const data = await geminiGenerate({ apiKey, model, body, fetchImpl, timeoutMs });
  const answer = cleanAnswerForGlasses(responseText(data));
  if (!answer) throw new Error('Gemini returned an empty answer');
  return truncate(answer, PICKLE_MAX_ANSWER_CHARS);
}

// ------------------------------------------------------------------ store

function sanitizeAnswer(raw, fallbackTime) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const text = clip(str(raw.text), MAX_ANSWER_CHARS);
  if (!text) return null;
  const createdAt = Number.isFinite(Number(raw.createdAt)) ? Number(raw.createdAt) : fallbackTime;
  return {
    id: str(raw.id) || `a-${createdAt}-1`,
    agentId: str(raw.agentId) || 'pickle',
    agentName: str(raw.agentName) || '백곰(피클)',
    kind: 'answer',
    text,
    createdAt,
    updatedAt: Number.isFinite(Number(raw.updatedAt)) ? Number(raw.updatedAt) : createdAt,
  };
}

function sanitizeNotice(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const text = clip(str(raw.text), 1000);
  if (!text) return null;
  const createdAt = Number.isFinite(Number(raw.createdAt)) ? Number(raw.createdAt) : Date.now();
  return { text, createdAt };
}

function sanitizeQuestion(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = str(raw.id);
  const text = clip(str(raw.text), MAX_QUESTION_CHARS);
  if (!id || !text) return null;
  const createdAt = Number.isFinite(Number(raw.createdAt)) ? Number(raw.createdAt) : Date.now();
  const updatedAt = Number.isFinite(Number(raw.updatedAt)) ? Number(raw.updatedAt) : createdAt;
  let status = STATUSES.includes(raw.status) ? raw.status : 'done';
  const answers = [];
  if (Array.isArray(raw.answers)) {
    for (const item of raw.answers) {
      const answer = sanitizeAnswer(item, createdAt);
      if (answer) answers.push(answer);
      if (answers.length >= 4) break;
    }
  }
  const notices = [];
  if (Array.isArray(raw.notices)) {
    for (const item of raw.notices) {
      const notice = sanitizeNotice(item);
      if (notice) notices.push(notice);
      if (notices.length >= MAX_NOTICES) break;
    }
  }
  return {
    id,
    text,
    source: str(raw.source) || 'glasses',
    status,
    createdAt,
    updatedAt,
    deliveredAt: Number.isFinite(Number(raw.deliveredAt)) && Number(raw.deliveredAt) > 0 ? Number(raw.deliveredAt) : null,
    conclusion: clip(str(raw.conclusion), MAX_ANSWER_CHARS),
    conclusionAt: Number.isFinite(Number(raw.conclusionAt)) && Number(raw.conclusionAt) > 0 ? Number(raw.conclusionAt) : null,
    answers,
    notices: notices.slice(-MAX_NOTICES),
  };
}

function emptyState() {
  return { version: 1, seq: 0, updatedAt: null, questions: [] };
}

class PickleStore {
  constructor(options = {}) {
    this.dbPath = options.dbPath === undefined ? '/tmp/pickle-db.json' : options.dbPath;
    this.now = options.now || Date.now;
    this.state = emptyState();
    this.load();
  }

  load() {
    try {
      if (!this.dbPath) return;
      const raw = fs.readFileSync(this.dbPath, 'utf8');
      const parsed = JSON.parse(raw);
      const state = emptyState();
      if (parsed && typeof parsed === 'object') {
        state.seq = Number.isFinite(Number(parsed.seq)) ? Math.max(0, Math.trunc(Number(parsed.seq))) : 0;
        state.updatedAt = Number.isFinite(Number(parsed.updatedAt)) ? Number(parsed.updatedAt) : null;
        if (Array.isArray(parsed.questions)) {
          for (const item of parsed.questions) {
            const q = sanitizeQuestion(item);
            if (!q) continue;
            if (q.status === 'working') {
              // The server restarted mid-answer: do not leave a forever-spinning row.
              q.status = 'error';
              q.notices.push({ text: '서버가 답변을 만들던 중에 중단되었습니다. 다시 물어봐 주세요.', createdAt: q.updatedAt });
            }
            state.questions.push(q);
          }
        }
      }
      state.questions = state.questions.slice(-MAX_QUESTIONS);
      this.state = state;
    } catch {
      this.state = emptyState();
    }
  }

  persist() {
    try {
      if (!this.dbPath) return;
      fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
      const tmp = `${this.dbPath}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2));
      fs.renameSync(tmp, this.dbPath);
    } catch {
      /* best effort; memory still holds the state */
    }
  }

  touch() {
    this.state.updatedAt = this.now();
  }

  static snapshotQuestion(q) {
    return {
      id: q.id,
      text: q.text,
      source: q.source,
      status: q.status,
      createdAt: q.createdAt,
      updatedAt: q.updatedAt,
      deliveredAt: q.deliveredAt,
      conclusion: q.conclusion,
      conclusionAt: q.conclusionAt,
      answers: q.answers.map((a) => ({ ...a })),
      notices: q.notices.slice(-10).map((n) => ({ ...n })),
      noticeCount: q.notices.length,
    };
  }

  listNewestFirst() {
    return [...this.state.questions].sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id));
  }

  find(id) {
    return this.state.questions.find((q) => q.id === id) || null;
  }

  /** Store the question as 'working' before the Gemini call starts. */
  beginQuestion({ text, source = 'glasses' }) {
    const clean = str(text);
    if (!clean) return { ok: false, error: 'text_required' };
    if (clean.length > MAX_QUESTION_CHARS) return { ok: false, error: 'text_too_long' };
    this.state.seq += 1;
    const t = this.now();
    const q = {
      id: `p-${this.state.seq}`,
      text: clean,
      source: str(source) || 'glasses',
      status: 'working',
      createdAt: t,
      updatedAt: t,
      deliveredAt: t,
      conclusion: '',
      conclusionAt: null,
      answers: [],
      notices: [],
    };
    this.state.questions.push(q);
    while (this.state.questions.length > MAX_QUESTIONS) this.state.questions.shift();
    this.touch();
    this.persist();
    return { ok: true, question: PickleStore.snapshotQuestion(q) };
  }

  finishAnswer(id, { answer }) {
    const q = this.find(id);
    if (!q) return null;
    const t = this.now();
    const text = clip(str(answer), MAX_ANSWER_CHARS);
    q.status = 'done';
    q.conclusion = text;
    q.conclusionAt = t;
    q.answers = [
      {
        id: `a-${q.id}-1`,
        agentId: 'pickle',
        agentName: '백곰(피클)',
        kind: 'answer',
        text,
        createdAt: t,
        updatedAt: t,
      },
    ];
    q.updatedAt = t;
    this.touch();
    this.persist();
    return PickleStore.snapshotQuestion(q);
  }

  failAnswer(id, { message }) {
    const q = this.find(id);
    if (!q) return null;
    const t = this.now();
    q.status = 'error';
    q.notices.push({ text: clip(str(message) || '답변을 만들지 못했습니다.', 1000), createdAt: t });
    if (q.notices.length > MAX_NOTICES) q.notices.splice(0, q.notices.length - MAX_NOTICES);
    q.updatedAt = t;
    this.touch();
    this.persist();
    return PickleStore.snapshotQuestion(q);
  }

  clear() {
    const cleared = this.state.questions.length;
    this.state = emptyState();
    this.touch();
    this.persist();
    return cleared;
  }

  stateResponse({ limit = DEFAULT_STATE_LIMIT } = {}) {
    const max = Math.min(MAX_STATE_LIMIT, Math.max(1, Number.isFinite(limit) ? Math.trunc(limit) : DEFAULT_STATE_LIMIT));
    const newest = this.listNewestFirst();
    const active = newest[0] || null;
    return {
      ok: true,
      service: SERVICE_NAME,
      version: SERVICE_VERSION,
      mode: 'standalone',
      updatedAt: this.state.updatedAt,
      count: this.state.questions.length,
      activeQuestionId: active ? active.id : null,
      active: active ? PickleStore.snapshotQuestion(active) : null,
      questions: newest.slice(0, max).map((q) => PickleStore.snapshotQuestion(q)),
    };
  }
}

// ------------------------------------------------------------------ routes

function parseLimit(raw, fallback) {
  if (raw === null || raw === undefined || raw === '') return fallback;
  if (!/^\d+$/.test(String(raw).trim())) return null;
  return Number.parseInt(String(raw), 10);
}

function createPickleRoutes(options = {}) {
  const accessKey = typeof options.accessKey === 'string' ? options.accessKey : '';
  const now = options.now || Date.now;
  const geminiApiKey = typeof options.geminiApiKey === 'string' ? options.geminiApiKey : '';
  const model = options.model || 'gemini-3.5-flash-lite';
  const fetchImpl = options.fetchImpl || fetch;
  const audioTimeoutMs = Number.isFinite(options.audioTimeoutMs) ? options.audioTimeoutMs : 60_000;
  const answerTimeoutMs = Number.isFinite(options.answerTimeoutMs) ? options.answerTimeoutMs : 45_000;
  const authenticate =
    typeof options.authenticate === 'function' ? options.authenticate : (req) => defaultAuthenticate(req, accessKey);
  const store =
    options.store ||
    new PickleStore({
      dbPath: options.dbPath === undefined ? process.env.PICKLE_DB_PATH || '/tmp/pickle-db.json' : options.dbPath,
      now,
    });
  const calStore = options.calStore || null;
  const callStore = options.callStore || null;
  const portfolioStore = options.portfolioStore || null;

  function handleOptions(res) {
    res.writeHead(204, CORS_HEADERS);
    res.end();
  }

  /**
   * Generate the answer for a question already stored as 'working'.
   * Returns { ok: true, question, answer, source } or { ok: false, question, message, detail }.
   */
  async function answerStoredQuestion(questionId, questionText) {
    const context = buildUserContext({ calStore, callStore, portfolioStore }, now());
    if (geminiApiKey) {
      try {
        const answer = await generatePickleAnswer({
          apiKey: geminiApiKey,
          model,
          question: questionText,
          context,
          fetchImpl,
          timeoutMs: answerTimeoutMs,
        });
        const question = store.finishAnswer(questionId, { answer });
        return { ok: true, question, answer, source: 'gemini', contextSources: context.sources };
      } catch (err) {
        const detail = err && err.message ? err.message : 'gemini_error';
        const question = store.failAnswer(questionId, { message: `Gemini 호출 실패: ${detail}` });
        return {
          ok: false,
          question,
          status: 502,
          code: 'answer_failed',
          message: '백곰이 답을 만들지 못했어요. 잠시 후 다시 물어봐 주세요.',
          detail,
        };
      }
    }
    // No GEMINI_API_KEY (local development): keyword search over the call records,
    // same fallback as POST /ask.
    const calls = callStore && typeof callStore.list === 'function' ? callStore.list() : [];
    const result = fallbackAnswer(calls, questionText);
    const question = store.finishAnswer(questionId, { answer: result.answer });
    return { ok: true, question, answer: result.answer, source: 'fallback', contextSources: context.sources };
  }

  async function handleAsk(req, res) {
    const body = parseJsonBuffer(await readBody(req, MAX_JSON_BYTES));
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      sendJson(res, 400, { ok: false, error: 'invalid_body' });
      return;
    }
    const text = str(body.text ?? body.question);
    if (!text) {
      sendJson(res, 400, { ok: false, error: 'text_required', message: '질문 내용이 비어 있습니다.' });
      return;
    }
    if (text.length > MAX_QUESTION_CHARS) {
      sendJson(res, 400, { ok: false, error: 'text_too_long', message: '질문이 너무 깁니다.' });
      return;
    }
    const created = store.beginQuestion({ text, source: str(body.source) || 'glasses' });
    if (!created.ok) {
      sendJson(res, 400, { ok: false, error: created.error });
      return;
    }
    const questionId = created.question.id;
    const result = await answerStoredQuestion(questionId, created.question.text);
    if (!result.ok) {
      sendJson(res, result.status || 502, {
        ok: false,
        error: result.code || 'answer_failed',
        message: result.message,
        detail: result.detail,
        questionId,
        question: result.question,
      });
      return;
    }
    sendJson(res, 200, {
      ok: true,
      questionId,
      question: result.question,
      text: result.question.text,
      answer: result.answer,
      transcribed: false,
      source: result.source,
      model,
      contextSources: result.contextSources,
    });
  }

  async function handleAskAudio(req, res) {
    const contentType = String(req.headers['content-type'] || '');
    const isJson = contentType.split(';')[0].trim().toLowerCase() === 'application/json';
    const rawBody = await readBody(req, MAX_AUDIO_BYTES);
    let audioBuffer = null;
    let declaredFormat = '';
    let declaredSampleRate = 0;
    let declaredSource = '';
    if (isJson) {
      const body = parseJsonBuffer(rawBody);
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        sendJson(res, 400, { ok: false, error: 'invalid_body' });
        return;
      }
      const b64 = body.audioBase64 ?? body.audio ?? body.data;
      audioBuffer = decodeBase64Audio(b64);
      declaredFormat = typeof body.mimeType === 'string' ? body.mimeType : typeof body.format === 'string' ? body.format : '';
      declaredSampleRate = Number.isFinite(Number(body.sampleRate)) ? Number(body.sampleRate) : 0;
      declaredSource = str(body.source);
    } else {
      audioBuffer = rawBody;
    }
    if (!audioBuffer || audioBuffer.length === 0) {
      sendJson(res, 400, { ok: false, error: 'invalid_audio', message: '녹음된 오디오가 없습니다.' });
      return;
    }
    const prepared = prepareAudioForGemini(audioBuffer, isJson ? '' : contentType, declaredFormat, declaredSampleRate);
    if (!geminiApiKey) {
      sendJson(res, 503, { ok: false, error: 'stt_unavailable', message: NO_KEY_AUDIO_MESSAGE });
      return;
    }
    let transcript;
    try {
      const stt = await transcribeWithGemini({
        apiKey: geminiApiKey,
        model,
        audioBase64: prepared.buffer.toString('base64'),
        mimeType: prepared.mimeType,
        fetchImpl,
        timeoutMs: audioTimeoutMs,
      });
      transcript = stt.text;
    } catch (err) {
      sendJson(res, 502, {
        ok: false,
        error: 'stt_failed',
        message: `음성 인식에 실패했습니다. 다시 말해 주세요. (${err && err.message ? err.message : 'stt_error'})`,
      });
      return;
    }
    const created = store.beginQuestion({ text: transcript, source: declaredSource || 'glasses-voice' });
    if (!created.ok) {
      sendJson(res, 400, { ok: false, error: created.error });
      return;
    }
    const questionId = created.question.id;
    const result = await answerStoredQuestion(questionId, created.question.text);
    if (!result.ok) {
      sendJson(res, result.status || 502, {
        ok: false,
        error: result.code || 'answer_failed',
        message: result.message,
        detail: result.detail,
        transcribed: true,
        text: created.question.text,
        questionId,
        question: result.question,
      });
      return;
    }
    sendJson(res, 200, {
      ok: true,
      transcribed: true,
      text: result.question.text,
      questionId,
      question: result.question,
      answer: result.answer,
      source: result.source,
      model,
      mimeType: prepared.mimeType,
      contextSources: result.contextSources,
    });
  }

  async function handle(req, res) {
    let url;
    try {
      url = new URL(req.url || '/', 'http://localhost');
    } catch {
      return false;
    }
    const pathname = url.pathname.replace(/\/+$/, '') || '/';
    if (pathname !== '/pickle' && !pathname.startsWith('/pickle/')) return false;

    if (req.method === 'OPTIONS') {
      handleOptions(res);
      return true;
    }

    try {
      if (!authenticate(req)) {
        sendJson(res, 401, { ok: false, error: 'unauthorized', message: '액세스 키가 올바르지 않습니다.' });
        return true;
      }

      if (pathname === '/pickle/state') {
        if (req.method === 'GET') {
          const limit = parseLimit(url.searchParams.get('limit'), DEFAULT_STATE_LIMIT);
          if (limit === null) {
            sendJson(res, 400, { ok: false, error: 'invalid_limit' });
            return true;
          }
          sendJson(res, 200, store.stateResponse({ limit }));
          return true;
        }
        if (req.method === 'DELETE') {
          const cleared = store.clear();
          sendJson(res, 200, { ok: true, cleared });
          return true;
        }
        sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
        return true;
      }

      if (pathname === '/pickle/ask') {
        if (req.method !== 'POST') {
          sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
          return true;
        }
        await handleAsk(req, res);
        return true;
      }

      if (pathname === '/pickle/ask-audio') {
        if (req.method !== 'POST') {
          sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
          return true;
        }
        await handleAskAudio(req, res);
        return true;
      }

      sendJson(res, 404, { ok: false, error: 'not_found' });
      return true;
    } catch (err) {
      const status = err && Number.isInteger(err.status) ? err.status : 500;
      if (status === 413) {
        sendJson(res, 413, { ok: false, error: 'payload_too_large' });
        return true;
      }
      if (status === 400) {
        sendJson(res, 400, { ok: false, error: 'invalid_body', message: '요청 본문이 올바른 JSON이 아닙니다.' });
        return true;
      }
      sendJson(res, 500, { ok: false, error: 'internal_error' });
      return true;
    }
  }

  return { handle, store };
}

module.exports = {
  createPickleRoutes,
  PickleStore,
  cleanAnswerForGlasses,
  buildUserContext,
  buildAnswerPrompt,
  generatePickleAnswer,
  PICKLE_SYSTEM_PROMPT,
  CORS_HEADERS,
  MAX_JSON_BYTES,
  MAX_AUDIO_BYTES,
  MAX_QUESTION_CHARS,
  PICKLE_MAX_ANSWER_CHARS,
  DEFAULT_STATE_LIMIT,
  MAX_STATE_LIMIT,
  SERVICE_NAME,
  SERVICE_VERSION,
};
