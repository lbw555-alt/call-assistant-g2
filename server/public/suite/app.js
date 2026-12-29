/* G2 Suite mobile web dashboard (vanilla JS module, no external dependencies). */

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

const CODE_KEY = 'g2suiteCode';
const TTS_LANG = { ko: 'ko-KR', en: 'en-US', ja: 'ja-JP', zh: 'zh-CN', es: 'es-ES', fr: 'fr-FR', de: 'de-DE' };
const PLAYER_RATES = [1, 1.25, 1.5, 2, 0.75];

const state = {
  code: '',
  tab: 'live',
  tick: 0,
  live: {
    settings: { mode: 'chat', pair: 'ko-en', ttsEnabled: false, pairLabel: '한국어↔영어' },
    messages: [],
    seq: 0,
    spokenSeq: 0,
    baseline: false,
    loaded: false,
    busy: false,
    dirty: false,
    mic: null,
  },
  meetings: [],
  meetingsQuery: '',
  searchQuery: '',
  searchResults: null,
  searchMode: 'keyword', // 'keyword' | 'ai' (기록몽)
  aiQuestion: '',
  aiAsk: null, // { question, answer, evidence, source, warning } | { question, pending } | { question, error }
  aiBusy: false,
  shareOptions: { content: 'all', speakers: true, times: true },
  detail: {
    id: null,
    meeting: null,
    tab: 'report',
    selected: new Set(),
    expandedEvidence: false,
    ask: null,
    askBusy: false,
    busy: false,
    audioTime: 0,
    speedIndex: 0,
    transcriptQuery: '',
    pendingSeek: null,
  },
  pendingFile: null,
  webRec: null,
  groups: [],
  groupBusy: false,
};

// ------------------------------------------------------------------ utils

function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function fmtClock(totalSec) {
  const s = Math.max(0, Math.floor(Number(totalSec) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const mm = String(m).padStart(2, '0');
  const ss = String(sec).padStart(2, '0');
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

function fmtKst(ms, withTime = true) {
  if (!ms) return '';
  const d = new Date(Number(ms) + 9 * 3600 * 1000);
  const p = (n) => String(n).padStart(2, '0');
  const date = `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}`;
  return withTime ? `${date} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}` : date;
}

/** 12월 28일 오후 3:54 (KST) */
function fmtKoreanDate(ms) {
  if (!ms) return '';
  const d = new Date(Number(ms) + 9 * 3600 * 1000);
  const h24 = d.getUTCHours();
  const ampm = h24 < 12 ? '오전' : '오후';
  let h = h24 % 12;
  if (h === 0) h = 12;
  return `${d.getUTCMonth() + 1}월 ${d.getUTCDate()}일 ${ampm} ${h}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
}

/** 2분 26초 */
function fmtKoreanDuration(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = s % 60;
  if (h > 0) return `${h}시간 ${m}분`;
  if (m > 0) return `${m}분 ${ss}초`;
  return `${ss}초`;
}

let toastTimer = null;
function toast(message, ms = 2600) {
  const el = $('#toast');
  el.textContent = message;
  el.classList.remove('hidden');
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), ms);
}

async function api(path, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  if (state.code) headers['x-access-key'] = state.code;
  let body = opts.body;
  if (opts.json !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(opts.json);
  }
  let res;
  try {
    res = await fetch(path, { method: opts.method || 'GET', headers, body });
  } catch {
    throw new Error('서버에 연결할 수 없습니다. 네트워크를 확인하세요.');
  }
  const ct = res.headers.get('content-type') || '';
  if (ct.includes('application/json')) {
    let data = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }
    if (!res.ok || (data && data.ok === false)) {
      const err = new Error((data && (data.message || data.error)) || `요청 실패 (HTTP ${res.status})`);
      err.status = res.status;
      err.code = data && data.error;
      throw err;
    }
    return data;
  }
  const text = await res.text();
  if (!res.ok) throw new Error(text.slice(0, 200) || `요청 실패 (HTTP ${res.status})`);
  return text;
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

async function downloadWithAuth(path, filename) {
  const res = await fetch(path, { headers: state.code ? { 'x-access-key': state.code } : {} });
  if (!res.ok) throw new Error(`다운로드 실패 (HTTP ${res.status})`);
  const blob = await res.blob();
  downloadBlob(blob, filename);
}

function audioUrl(id) {
  return `/suite/meetings/${encodeURIComponent(id)}/audio?code=${encodeURIComponent(state.code)}`;
}

function safeFileName(name) {
  return String(name || 'meeting').replace(/[\\/:*?"<>|]/g, '_').slice(0, 80);
}

/** Split a search query into lowercase terms (max 6), like the server. */
function searchTerms(query) {
  const out = [];
  for (const part of String(query || '').toLowerCase().split(/\s+/)) {
    const t = part.trim();
    if (t && !out.includes(t)) out.push(t);
    if (out.length >= 6) break;
  }
  return out;
}

/** Escape a string for use inside a RegExp. */
function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** HTML-escaped text with search terms wrapped in <mark>. */
function highlightText(text, query) {
  const safe = esc(text);
  const terms = searchTerms(query);
  if (terms.length === 0) return safe;
  const pattern = terms.map((t) => escapeRegExp(esc(t))).join('|');
  try {
    return safe.replace(new RegExp(`(${pattern})`, 'gi'), '<mark>$1</mark>');
  } catch {
    return safe;
  }
}

function debounce(fn, ms = 250) {
  let timer = null;
  return (...args) => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      fn(...args);
    }, ms);
  };
}

// ------------------------------------------------------------------ gate / connection

function showGate(isSettings = false) {
  const gate = $('#code-gate');
  gate.classList.remove('hidden');
  $('#btn-code-cancel').classList.toggle('hidden', !isSettings || !state.code);
  $('#code-input').value = state.code || '';
  $('#code-error').textContent = '';
  setTimeout(() => $('#code-input').focus(), 50);
}

function hideGate() {
  $('#code-gate').classList.add('hidden');
}

async function verifyAndStart(code) {
  state.code = code.trim();
  const data = await api('/suite/live/state?limit=1');
  localStorage.setItem(CODE_KEY, state.code);
  hideGate();
  state.live.settings = data.settings;
  state.live.messages = data.messages || [];
  state.live.seq = data.seq || 0;
  state.live.spokenSeq = data.seq || 0;
  state.live.baseline = true;
  state.live.loaded = true;
  renderLiveSettings();
  renderLiveMessages();
  await loadMeetings(true);
  await loadGroups();
}

async function onCodeSubmit(e) {
  e.preventDefault();
  const value = $('#code-input').value.trim();
  if (!value) {
    $('#code-error').textContent = '액세스 키를 입력하세요.';
    return;
  }
  $('#code-error').textContent = '확인 중…';
  try {
    await verifyAndStart(value);
    toast('연결되었습니다.');
  } catch (err) {
    $('#code-error').textContent = err.message || '연결하지 못했습니다.';
  }
}

// ------------------------------------------------------------------ tabs

function switchTab(tab) {
  state.tab = tab;
  $$('#tabs button').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
  $$('main > .panel').forEach((p) => p.classList.add('hidden'));
  const panel = $(`#tab-${tab}`);
  if (panel) panel.classList.remove('hidden');
  if (tab === 'live') {
    pollLive();
  } else if (tab === 'meetings') {
    if (state.detail.id) {
      $('#meetings-list-view').classList.add('hidden');
      $('#meeting-detail-view').classList.remove('hidden');
    } else {
      loadMeetings(true);
    }
    renderGroupPicker();
  } else if (tab === 'groups') {
    loadGroups();
    loadMeetings(true, { all: true });
  } else if (tab === 'backup') {
    refreshBackupStatus();
  }
}

// ------------------------------------------------------------------ Live

function renderLiveSettings() {
  const s = state.live.settings;
  const ttsBtn = $('#btn-tts');
  ttsBtn.textContent = s.ttsEnabled ? '🔊 폰 TTS: 켜짐' : '🔇 폰 TTS: 꺼짐';
  ttsBtn.classList.toggle('on', s.ttsEnabled === true);
  $('#live-status').textContent = state.live.loaded
    ? `Live AI 대화${s.ttsEnabled ? ' · 폰 TTS 켜짐' : ''}`
    : '연결 확인 중…';
}

function renderLiveMessages() {
  const box = $('#live-messages');
  if (!box) return;
  const msgs = state.live.messages;
  if (!msgs || msgs.length === 0) {
    box.innerHTML = `<div class="card muted">아직 대화가 없습니다. 아래에서 말하거나 텍스트를 보내 보세요. 안경에서 말해도 여기에 나타납니다.</div>`;
    return;
  }
  const nearBottom = window.innerHeight + window.scrollY >= document.body.scrollHeight - 220;
  box.innerHTML = msgs
    .map((m) => {
      if (m.role === 'user') {
        return `<div class="bubble user">
          <div class="meta"><span class="tag">나</span><span>${esc(fmtKst(m.createdAt).slice(11))}</span></div>
          <div class="txt">${esc(m.text)}</div>
        </div>`;
      }
      return `<div class="bubble assistant">
        <div class="meta"><span class="tag">백곰</span><span>${esc(fmtKst(m.createdAt).slice(11))}</span>
          <button type="button" class="ghost listen" data-act="listen" data-seq="${m.seq}">🔊 듣기</button>
        </div>
        <div class="txt">${esc(m.text)}</div>
      </div>`;
    })
    .join('');
  if (nearBottom) window.scrollTo({ top: document.body.scrollHeight, behavior: 'smooth' });
}

function speakText(text, lang) {
  const clean = String(text || '').trim();
  if (!clean) return false;
  if (!('speechSynthesis' in window)) {
    toast('이 브라우저에서는 TTS를 쓸 수 없습니다.');
    return false;
  }
  try {
    window.speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(clean);
    u.lang = TTS_LANG[lang] || 'ko-KR';
    u.rate = 1;
    window.speechSynthesis.speak(u);
    return true;
  } catch {
    toast('음성 출력에 실패했습니다.');
    return false;
  }
}

function replayLast() {
  const msgs = state.live.messages || [];
  for (let i = msgs.length - 1; i >= 0; i -= 1) {
    if (msgs[i].role === 'assistant' && msgs[i].text) {
      speakText(msgs[i].text, msgs[i].lang || 'ko');
      return;
    }
  }
  toast('아직 들을 답변이 없습니다.');
}

async function pollLive() {
  if (!state.code) return;
  const firstLoad = !state.live.loaded;
  try {
    const data = await api('/suite/live/state?limit=60');
    const messagesChanged =
      JSON.stringify(data.messages.map((m) => [m.seq, m.text])) !==
      JSON.stringify((state.live.messages || []).map((m) => [m.seq, m.text]));
    const settingsChanged = JSON.stringify(data.settings) !== JSON.stringify(state.live.settings);
    state.live.settings = data.settings;
    state.live.messages = data.messages || [];
    state.live.seq = data.seq || 0;
    state.live.loaded = true;
    if (firstLoad || !state.live.baseline) {
      state.live.spokenSeq = Math.max(0, ...state.live.messages.map((m) => m.seq));
      state.live.baseline = true;
    } else if (data.settings.ttsEnabled) {
      const fresh = state.live.messages.filter((m) => m.seq > state.live.spokenSeq && m.role === 'assistant' && m.speak && m.text);
      if (fresh.length > 0) {
        const latest = fresh[fresh.length - 1];
        speakText(latest.text, latest.lang || 'ko');
      }
    }
    if (state.live.messages.length) {
      state.live.spokenSeq = Math.max(state.live.spokenSeq, ...state.live.messages.map((m) => m.seq));
    }
    if (settingsChanged) renderLiveSettings();
    if (messagesChanged || firstLoad || state.live.dirty) {
      state.live.dirty = false;
      renderLiveMessages();
    }
  } catch (err) {
    $('#live-status').textContent = `연결 오류: ${err.message}`;
  }
}

async function toggleTts() {
  // Enabling TTS is a user gesture — it also unlocks speechSynthesis on mobile browsers.
  const next = !state.live.settings.ttsEnabled;
  try {
    const data = await api('/suite/live/tts', { method: 'POST', json: { enabled: next } });
    state.live.settings = data.settings;
    if (next) {
      state.live.spokenSeq = Math.max(state.live.seq, ...(state.live.messages || []).map((m) => m.seq), 0);
      speakText('음성 출력을 켰습니다.', 'ko');
      toast('폰 TTS를 켰습니다. 새 답변을 읽어 줍니다.');
    } else {
      if ('speechSynthesis' in window) window.speechSynthesis.cancel();
      toast('폰 TTS를 껐습니다.');
    }
    renderLiveSettings();
  } catch (err) {
    toast(err.message);
  }
}

async function sendLiveText(text) {
  const clean = text.trim();
  if (!clean || state.live.busy) return;
  state.live.busy = true;
  $('#live-text-input').value = '';
  try {
    await api('/suite/live/text', {
      method: 'POST',
      json: { text: clean, source: 'web' },
    });
    state.live.dirty = true;
    await pollLive();
  } catch (err) {
    toast(err.message);
    $('#live-text-input').value = clean;
  } finally {
    state.live.busy = false;
  }
}

async function startLiveMic() {
  if (state.live.mic) return;
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || !window.MediaRecorder) {
    toast('이 브라우저에서는 마이크 녹음을 쓸 수 없습니다. 텍스트로 입력해 주세요.');
    return;
  }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const chunks = [];
    const rec = new MediaRecorder(stream);
    rec.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) chunks.push(e.data);
    };
    rec.onstop = async () => {
      stream.getTracks().forEach((t) => t.stop());
      const type = rec.mimeType || 'audio/webm';
      const blob = new Blob(chunks, { type });
      state.live.mic = null;
      const btn = $('#btn-live-mic');
      btn.textContent = '🎤 말하기 시작';
      btn.classList.remove('recording');
      $('#live-mic-status').textContent = '';
      if (blob.size < 1200) {
        toast('녹음이 너무 짧습니다.');
        return;
      }
      await uploadLiveAudio(blob);
    };
    rec.start();
    state.live.mic = { rec, stream, timer: setTimeout(() => stopLiveMic(), 30_000) };
    const btn = $('#btn-live-mic');
    btn.textContent = '⏹ 말하기 끝내기';
    btn.classList.add('recording');
    $('#live-mic-status').textContent = '듣는 중… 최대 30초';
  } catch {
    toast('마이크 권한을 허용해 주세요.');
  }
}

function stopLiveMic() {
  const mic = state.live.mic;
  if (!mic) return;
  clearTimeout(mic.timer);
  try {
    if (mic.rec.state !== 'inactive') mic.rec.stop();
  } catch {
    /* ignore */
  }
}

async function uploadLiveAudio(blob) {
  $('#live-mic-status').textContent = 'AI가 듣고 처리하는 중…';
  try {
    const qs = new URLSearchParams({ source: 'web' });
    await api(`/suite/live/audio?${qs.toString()}`, {
      method: 'POST',
      headers: { 'Content-Type': blob.type || 'audio/webm' },
      body: blob,
    });
    state.live.dirty = true;
    await pollLive();
  } catch (err) {
    toast(err.message);
  } finally {
    $('#live-mic-status').textContent = '';
  }
}

// ------------------------------------------------------------------ Meetings list

async function loadMeetings(render = true, opts = {}) {
  if (!state.code) return;
  const q = opts.all ? '' : state.meetingsQuery.trim();
  try {
    const data = await api(q ? `/suite/meetings?q=${encodeURIComponent(q)}` : '/suite/meetings');
    if (q) {
      state.searchResults = data.meetings || [];
      state.searchQuery = q;
    } else {
      state.meetings = data.meetings || [];
      state.searchResults = null;
      state.searchQuery = '';
    }
    if (render) {
      renderMeetingsList();
      renderGroupPicker();
    }
  } catch (err) {
    if (render) $('#meetings-list').innerHTML = `<div class="card error">${esc(err.message)}</div>`;
  }
}

function statusBadge(status) {
  const label = { recording: '녹음 중', processing: 'AI 정리 중…', done: '완료', error: '오류' }[status] || status;
  return `<span class="badge ${esc(status)}">${esc(label)}</span>`;
}

function matchRowHtml(meeting, mt) {
  const sec = mt.sec !== null && mt.sec !== undefined && Number.isFinite(Number(mt.sec)) ? Number(mt.sec) : null;
  const who = mt.speaker ? `<b class="match-speaker">${esc(mt.speaker)}</b> ` : '';
  return `<div class="match-row" data-meeting="${esc(meeting.id)}" ${sec !== null ? `data-sec="${sec}"` : ''}>
    <span class="match-kind">${esc(mt.label || mt.kind)}</span>
    <span class="match-text">${who}${highlightText(mt.text, state.searchQuery)}</span>
    ${sec !== null ? `<span class="match-sec">▶ ${esc(fmtClock(sec))}</span>` : ''}
  </div>`;
}

function meetingCardHtml(m, { searching = false } = {}) {
  const dur = m.durationSec ? fmtKoreanDuration(m.durationSec) : '길이 미상';
  const date = fmtKoreanDate(m.recordedAt ? Date.parse(m.recordedAt) || m.createdAt : m.createdAt);
  const folder = m.groupInfo ? `📁 ${esc(m.groupInfo.name)} · ${m.groupInfo.order}차` : '';
  const counts = [
    m.utteranceCount ? `발언 ${m.utteranceCount}` : '',
    m.decisionCount ? `결정 ${m.decisionCount}` : '',
    m.actionCount ? `할 일 ${m.actionCount}` : '',
    m.bookmarkCount ? `★ ${m.bookmarkCount}` : '',
  ]
    .filter(Boolean)
    .join(' · ');
  let body;
  if (searching) {
    const matches = m.matches || [];
    const shown = matches.slice(0, 6);
    const total = Math.max(m.matchCount || 0, matches.length);
    body = `<div class="search-matches">
      ${shown.map((mt) => matchRowHtml(m, mt)).join('')}
      ${total > shown.length ? `<div class="muted small match-more">+ ${total - shown.length}개 더 매칭</div>` : ''}
    </div>`;
  } else {
    body = m.summaryPreview
      ? `<div class="muted small">${esc(m.summaryPreview)}</div>`
      : '<div class="muted small">아직 요약이 없습니다.</div>';
  }
  return `<div class="meeting-card" data-meeting="${esc(m.id)}">
    <h3>${esc(m.title)}</h3>
    <div class="meta">${statusBadge(m.status)}<span>${esc(date)}</span><span>${esc(dur)}</span>${folder ? `<span>${folder}</span>` : ''}<span>${esc(counts)}</span></div>
    ${body}
  </div>`;
}

function renderMeetingsList() {
  const box = $('#meetings-list');
  if (!box) return;
  if (state.searchMode === 'ai') renderAiAnswer();
  const statusEl = $('#meeting-search-status');
  const clearBtn = $('#meeting-search-clear');
  const searching = Boolean(state.searchQuery);
  if (clearBtn) {
    const currentText = state.searchMode === 'ai' ? state.aiQuestion : state.meetingsQuery;
    clearBtn.classList.toggle('hidden', !String(currentText || '').trim());
  }
  const list = searching ? state.searchResults || [] : state.meetings;
  if (statusEl) {
    if (state.searchMode === 'ai') {
      statusEl.textContent = state.aiBusy
        ? 'AI가 전체 회의록을 읽고 정리하는 중…'
        : state.meetings.length
          ? `전체 ${state.meetings.length}개 회의록 — 위에 검색어나 질문을 넣으면 AI가 어떤 대화를 했는지 정리해 줍니다.`
          : '';
    } else if (searching) {
      statusEl.textContent = `“${state.searchQuery}” 검색 결과: ${list.length}개 회의`;
    } else {
      statusEl.textContent = state.meetings.length ? `전체 ${state.meetings.length}개 회의록` : '';
    }
  }
  if (list.length === 0) {
    box.innerHTML = searching
      ? `<div class="card muted">“${esc(state.searchQuery)}”와(과) 일치하는 회의록이 없습니다. 제목·묶음·요약·결정·할 일·대화록·화자를 검색합니다.</div>`
      : `<div class="card muted">저장된 회의록이 아직 없습니다. 안경에서 회의를 녹음하거나 위에서 오디오를 올려 보세요.</div>`;
    return;
  }
  box.innerHTML = list.map((m) => meetingCardHtml(m, { searching })).join('');
}

// ------------------------------------------------------------------ AI 전체 기록 검색 (기록몽)

const SEARCH_MODE_META = {
  keyword: { icon: '🔍', placeholder: '회의록 전체 검색 (제목·요약·대화록·화자)' },
  ai: { icon: '✨', placeholder: 'AI에게 묻기 (예: 어린이집 코약 얘기, 신제품 일정 어떻게 됐어?)' },
};

function setSearchMode(mode) {
  if (mode !== 'ai' && mode !== 'keyword') return;
  if (state.searchMode === mode) return;
  const input = $('#meeting-search-input');
  const raw = input ? input.value : '';
  if (state.searchMode === 'keyword') state.meetingsQuery = raw;
  else state.aiQuestion = raw;
  state.searchMode = mode;
  $$('#btn-search-mode-keyword, #btn-search-mode-ai').forEach((b) => b.classList.toggle('on', b.dataset.searchMode === mode));
  const meta = SEARCH_MODE_META[mode];
  if (input) {
    input.placeholder = meta.placeholder;
    input.value = mode === 'ai' ? state.aiQuestion : state.meetingsQuery;
  }
  const ico = $('.search-ico');
  if (ico) ico.textContent = meta.icon;
  const clearBtn = $('#meeting-search-clear');
  const goBtn = $('#meeting-search-go');
  if (clearBtn) clearBtn.classList.toggle('hidden', !input || !input.value.trim());
  if (goBtn) goBtn.classList.toggle('hidden', mode !== 'ai');
  if (mode === 'ai') {
    state.meetingsQuery = '';
    state.aiQuestion = input ? input.value.trim() : '';
  } else {
    state.meetingsQuery = input ? input.value : '';
  }
  renderAiAnswer();
  loadMeetings(true);
}

async function runAiAsk() {
  const input = $('#meeting-search-input');
  const question = (input && input.value.trim()) || '';
  if (!question || state.aiBusy) return;
  state.aiQuestion = question;
  state.aiBusy = true;
  state.aiAsk = { question, pending: true };
  renderAiAnswer();
  renderMeetingsList();
  try {
    const data = await api('/suite/ask', { method: 'POST', json: { question } });
    state.aiAsk = {
      question,
      answer: data.answer || '',
      evidence: data.evidence || [],
      source: data.source || '',
      warning: data.warning || '',
      meetingCount: data.meetingCount || 0,
    };
  } catch (err) {
    state.aiAsk = { question, error: err.message || 'AI 검색에 실패했습니다.' };
  } finally {
    state.aiBusy = false;
    renderAiAnswer();
    renderMeetingsList();
  }
}

function groupAiEvidence(evidence) {
  const groups = [];
  const byId = new Map();
  for (const e of evidence || []) {
    if (!e || !e.meetingId) continue;
    let g = byId.get(e.meetingId);
    if (!g) {
      g = { meetingId: e.meetingId, title: e.title || '제목 없는 회의', recordedAt: e.recordedAt || '', createdAt: e.createdAt || 0, refs: [] };
      byId.set(e.meetingId, g);
      groups.push(g);
    }
    g.refs.push(e);
  }
  return groups;
}

function renderAiAnswer() {
  const box = $('#ai-answer-card');
  if (!box) return;
  const data = state.aiAsk;
  if (state.searchMode !== 'ai' || !data) {
    box.classList.add('hidden');
    box.innerHTML = '';
    return;
  }
  box.classList.remove('hidden');
  const head = `<div class="ai-answer-head"><span class="ai-answer-title">✨ 기록몽 AI 답변</span>${
    data.pending ? '' : `<button type="button" class="link small" data-ai-act="clear">답변 지우기</button>`
  }</div>`;
  const qLine = `<div class="ai-question">“${esc(data.question || '')}”</div>`;
  if (data.pending) {
    box.innerHTML = `${head}${qLine}<div class="muted small ai-pending">AI가 저장된 전체 회의록을 읽고 어떤 대화를 했는지 정리하는 중…</div>`;
    return;
  }
  if (data.error) {
    box.innerHTML = `${head}${qLine}<div class="error">${esc(data.error)}</div>`;
    return;
  }
  const sourceLabel = data.source === 'gemini' ? 'AI 정리' : data.source === 'fallback' ? '키워드 검색' : data.source === 'empty' ? '회의록 없음' : '답변';
  const groups = groupAiEvidence(data.evidence);
  const evidenceHtml = groups.length
    ? `<div class="ai-evidence">${groups
        .map((g) => {
          const when = g.recordedAt ? Date.parse(g.recordedAt) || g.createdAt : g.createdAt;
          const firstSec = g.refs.map((r) => r.sec).find((s) => s !== null && s !== undefined && Number.isFinite(Number(s)));
          return `<div class="ai-ev-group">
            <button type="button" class="ai-ev-title" data-meeting="${esc(g.meetingId)}" ${firstSec !== undefined ? `data-sec="${Number(firstSec)}"` : ''}>
              <span class="ai-ev-meeting">${esc(g.title)}</span>
              <span class="ai-ev-date">${esc(when ? fmtKoreanDate(when) : '')}</span>
              <span class="ai-ev-go">회의록 열기 ›</span>
            </button>
            ${g.refs
              .map((r) => {
                const hasSec = r.sec !== null && r.sec !== undefined && Number.isFinite(Number(r.sec));
                return `<button type="button" class="ai-ref-row" data-meeting="${esc(g.meetingId)}" ${hasSec ? `data-sec="${Number(r.sec)}"` : ''}>
                  ${hasSec ? `<span class="match-sec">▶ ${esc(fmtClock(r.sec))}</span>` : ''}
                  ${r.speaker ? `<b class="match-speaker">${esc(r.speaker)}</b>` : ''}
                  <span class="match-text">${esc(r.quote || '')}</span>
                </button>`;
              })
              .join('')}
          </div>`;
        })
        .join('')}</div>`
    : '';
  box.innerHTML = `${head}${qLine}
    <div class="ai-answer-text">${esc(data.answer || '')}</div>
    <div class="ai-answer-meta muted small"><span class="badge">${esc(sourceLabel)}</span>${
      data.meetingCount ? ` 전체 회의록 ${data.meetingCount}건을 살펴보았습니다.` : ''
    }${groups.length ? ' 근거 회의를 누르면 해당 회의록의 그 시각부터 재생합니다.' : ''}</div>
    ${evidenceHtml}
    ${data.warning ? `<div class="muted small" style="margin-top:6px">${esc(data.warning)}</div>` : ''}`;
}

function renderGroupPicker() {
  const box = $('#group-meeting-picker');
  if (!box) return;
  if (state.meetings.length === 0) {
    box.innerHTML = `<div class="muted small">묶을 회의록이 없습니다.</div>`;
    return;
  }
  box.innerHTML = state.meetings
    .map(
      (m) =>
        `<label><input type="checkbox" value="${esc(m.id)}" /> <span>${esc(m.title)}</span> <span class="muted small">${esc(fmtKst(m.createdAt, false))}</span></label>`,
    )
    .join('');
}

function showMeetingsList() {
  closeAllSheets();
  pauseAudio();
  state.detail.id = null;
  state.detail.meeting = null;
  state.detail.selected = new Set();
  state.detail.ask = null;
  state.detail.tab = 'report';
  state.detail.transcriptQuery = '';
  state.detail.pendingSeek = null;
  $('#meeting-detail-view').classList.add('hidden');
  $('#meetings-list-view').classList.remove('hidden');
  loadMeetings(true);
}

async function openMeeting(id, startSec = null) {
  if (!id) return;
  state.detail.id = id;
  state.detail.meeting = null;
  state.detail.tab = 'report';
  state.detail.selected = new Set();
  state.detail.expandedEvidence = false;
  state.detail.ask = null;
  state.detail.audioTime = 0;
  state.detail.speedIndex = 0;
  state.detail.transcriptQuery = '';
  state.detail.pendingSeek = startSec !== null && Number.isFinite(Number(startSec)) ? Number(startSec) : null;
  pauseAudio();
  $('#meetings-list-view').classList.add('hidden');
  $('#meeting-detail-view').classList.remove('hidden');
  $('#md-tab-body').innerHTML = `<div class="card muted">불러오는 중…</div>`;
  window.scrollTo({ top: 0 });
  await loadMeetingDetail(id, true);
}

async function loadMeetingDetail(id, forceRender = false) {
  try {
    const data = await api(`/suite/meetings/${encodeURIComponent(id)}`);
    if (state.detail.id !== id) return;
    const changed = JSON.stringify(data.meeting) !== JSON.stringify(state.detail.meeting);
    state.detail.meeting = data.meeting;
    if (changed || forceRender) {
      renderMeetingDetail();
      if (state.detail.pendingSeek !== null) {
        const target = state.detail.pendingSeek;
        state.detail.pendingSeek = null;
        if (data.meeting.hasAudio) seekAudio(target);
      }
    }
  } catch (err) {
    if (state.detail.id === id) {
      $('#md-tab-body').innerHTML = `<div class="card error">${esc(err.message)}</div>`;
    }
  }
}

// ------------------------------------------------------------------ Meeting detail

function currentAnalysis(m) {
  const list = (m && m.analyses) || [];
  return list.find((a) => a.id === m.primaryAnalysisId) || list[list.length - 1] || null;
}

function speakerDisplayName(m, speakerId) {
  const sp = (m.speakers || []).find((s) => s.id === speakerId);
  return (sp && sp.name) || speakerId;
}

function isExcludedUtterance(m, u) {
  if (u.excluded !== undefined) return u.excluded === true;
  const ex = m.excluded || { speakers: [], utteranceIds: [] };
  if (ex.utteranceIds.includes(u.id)) return true;
  if (ex.speakers.includes(u.speaker)) return true;
  const name = speakerDisplayName(m, u.speaker);
  return ex.speakers.includes(name);
}

function playChip(evidence) {
  const list = Array.isArray(evidence) ? evidence : [];
  if (list.length === 0) return '';
  return list
    .map((e) => `<button type="button" class="play-chip" data-act="seek" data-sec="${Number(e.sec) || 0}">▶ ${esc(fmtClock(e.sec))}</button>`)
    .join('');
}

function buildEvidenceList(m, analysis) {
  const seen = new Set();
  const out = [];
  const add = (e) => {
    if (!e) return;
    const key = e.utteranceId || `sec:${Math.round(Number(e.sec) || 0)}`;
    if (seen.has(key)) return;
    seen.add(key);
    const u = e.utteranceId ? (m.utterances || []).find((x) => x.id === e.utteranceId) : null;
    const sec = u ? u.startSec : Number(e.sec) || 0;
    const speaker = u ? u.speakerName || u.speaker : '발언';
    const text = u ? u.text : e.quote || '';
    out.push({ key, sec, speaker, text });
  };
  const items = [...(analysis?.decisions || []), ...(analysis?.actionItems || []), ...(analysis?.openItems || [])];
  for (const it of items) for (const e of it.evidence || []) add(e);
  out.sort((a, b) => a.sec - b.sec);
  return out;
}

function evidenceRowHtml(e) {
  return `<div class="evidence-row" data-act="seek" data-sec="${Number(e.sec) || 0}" role="button" tabindex="0">
    <button type="button" class="evidence-play" data-act="seek" data-sec="${Number(e.sec) || 0}" aria-label="이 발언부터 재생">▶</button>
    <div class="evidence-body">
      <div class="evidence-spk">${esc(e.speaker)}</div>
      <div class="evidence-quote"><span class="evidence-time">${esc(fmtClock(e.sec))}</span>${esc(e.text)}</div>
    </div>
    <span class="evidence-chev">›</span>
  </div>`;
}

function renderMeetingDetail() {
  const m = state.detail.meeting;
  if (!m) return;
  $('#md-group-label').innerHTML = m.groupInfo
    ? `📁 ${esc(m.groupInfo.name)} · ${m.groupInfo.order}차`
    : `📁 ${esc(m.title)}`;
  const when = fmtKoreanDate(m.recordedAt ? Date.parse(m.recordedAt) || m.createdAt : m.createdAt);
  const durLabel = m.durationSec > 0 ? fmtKoreanDuration(m.durationSec) : '길이 미상';
  $('#md-meta').textContent = `${when} · ${durLabel}`;
  $$('#md-tabs [data-mdtab]').forEach((b) => b.classList.toggle('active', b.dataset.mdtab === state.detail.tab));
  renderAnalysisRow(m);
  renderTabBody();
  setupPlayer(m);
  updateSelectionUI();
}

function renderAnalysisRow(m) {
  const row = $('#md-analysis-row');
  const sel = $('#analysis-select');
  const usage = $('#analysis-usage');
  const analyses = m.analyses || [];
  if (analyses.length === 0) {
    row.classList.add('hidden');
    return;
  }
  row.classList.remove('hidden');
  const cur = currentAnalysis(m);
  sel.innerHTML = analyses
    .map((a) => `<option value="${esc(a.id)}" ${a.id === cur?.id ? 'selected' : ''}>${esc(a.label)}${a.isPrimary ? ' 대표' : ''}</option>`)
    .join('');
  usage.textContent = cur ? `발언 ${cur.includedCount}개 사용 · ${cur.excludedCount}개 제외` : '';
}

function renderTabBody() {
  const m = state.detail.meeting;
  const box = $('#md-tab-body');
  if (!m || !box) return;

  let notice = '';
  if (m.status === 'processing' || m.status === 'recording') {
    notice += `<div class="card">⏳ AI가 회의록을 정리하고 있습니다… (보통 10초~1분, 긴 회의는 더 걸립니다. 화면은 자동으로 새로고침됩니다.)</div>`;
  }
  if (m.status === 'error') {
    notice += `<div class="card"><div class="error">회의록 정리 오류: ${esc(m.error || '알 수 없는 오류')}</div>
      <button type="button" class="primary small" data-act="reanalyze" style="margin-top:8px">다시 분석</button></div>`;
  }

  if (state.detail.tab === 'report') box.innerHTML = notice + buildReportTab(m);
  else if (state.detail.tab === 'transcript') box.innerHTML = notice + buildTranscriptTab(m);
  else if (state.detail.tab === 'speakers') box.innerHTML = notice + buildSpeakersTab(m);
  else box.innerHTML = notice + buildHistoryTab(m);
}

function buildReportTab(m) {
  const a = currentAnalysis(m);
  const summary = a ? a.summary : m.summary || '';
  const decisions = a ? a.decisions : m.decisions || [];
  const actionItems = a ? a.actionItems : m.actionItems || [];
  const openItems = a ? a.openItems : m.openItems || [];
  if (!summary && decisions.length === 0 && actionItems.length === 0 && openItems.length === 0) {
    return `<div class="card muted">${m.status === 'processing' ? 'AI가 회의록을 정리하고 있습니다…' : '아직 정리된 회의록이 없습니다.'}</div>`;
  }
  const evidence = buildEvidenceList(m, a);
  const expanded = state.detail.expandedEvidence;
  const shown = expanded ? evidence : evidence.slice(0, 4);

  const parts = [];
  parts.push(`<div class="card">
    <h2 class="md-h">핵심 요약</h2>
    <div class="report-summary">${esc(summary || '요약이 아직 없습니다.')}</div>
    ${
      decisions.length
        ? `<h3 class="md-h3">결정 사항</h3>` +
          decisions
            .map(
              (d) => `<div class="insight-item">
                <div class="insight-text">${esc(d.text)}</div>
                ${d.evidence?.length ? `<div class="insight-meta">${playChip(d.evidence)}</div>` : ''}
              </div>`,
            )
            .join('')
        : ''
    }
    ${
      actionItems.length
        ? `<h3 class="md-h3">할 일</h3>` +
          actionItems
            .map(
              (t) => `<div class="insight-item">
                <div class="insight-text">${esc(t.text)} ${playChip(t.evidence)}</div>
                ${
                  t.owner || t.due
                    ? `<div class="insight-meta">
                        ${t.owner ? `<span class="pill owner">담당 ${esc(t.owner)}</span>` : ''}
                        ${t.due ? `<span class="pill due">기한 ${esc(t.due)}</span>` : ''}
                      </div>`
                    : ''
                }
              </div>`,
            )
            .join('')
        : ''
    }
    ${
      openItems.length
        ? `<div class="open-card">
            <div class="open-title">🕐 미결 사항</div>
            ${openItems.map((o) => `<div class="open-text">${esc(o.text)} ${playChip(o.evidence)}</div>`).join('')}
          </div>`
        : ''
    }
    <div class="evidence-head">
      <h2 class="md-h">근거 발언 ${evidence.length}개</h2>
      ${evidence.length > 4 ? `<button type="button" class="link-green" data-act="toggle-evidence">${expanded ? '접기' : '전체 보기 ›'}</button>` : ''}
    </div>
    ${shown.length ? shown.map(evidenceRowHtml).join('') : '<div class="muted small">근거로 표시된 발언이 없습니다.</div>'}
  </div>`);
  return parts.join('');
}

function filteredUtterances(m) {
  const utterances = m.utterances || [];
  const q = state.detail.transcriptQuery.trim().toLowerCase();
  if (!q) return utterances;
  return utterances.filter((u) => {
    const name = String(u.speakerName || u.speaker || '').toLowerCase();
    const text = String(u.text || '').toLowerCase();
    return text.includes(q) || name.includes(q);
  });
}

function transcriptRowsHtml(m) {
  const utterances = m.utterances || [];
  if (utterances.length === 0) return '<div class="muted small">대화록이 아직 없습니다.</div>';
  const filtered = filteredUtterances(m);
  if (filtered.length === 0) {
    return `<div class="muted small">“${esc(state.detail.transcriptQuery.trim())}”와(과) 일치하는 발언이 없습니다.</div>`;
  }
  return filtered
    .map((u) => {
      const checked = state.detail.selected.has(u.id) ? 'checked' : '';
      const ex = isExcludedUtterance(m, u);
      const name = u.speakerName || u.speaker;
      return `<div class="utt ${ex ? 'excluded' : ''}">
        <input type="checkbox" data-utt="${esc(u.id)}" ${checked} aria-label="${esc(u.id)} 선택" />
        <button type="button" class="time" data-act="seek" data-sec="${Number(u.startSec) || 0}" aria-label="${esc(fmtClock(u.startSec))}부터 재생">▶ ${esc(fmtClock(u.startSec))}</button>
        <span class="spk">${highlightText(name, state.detail.transcriptQuery)}</span>
        <span class="txt">${highlightText(u.text, state.detail.transcriptQuery)}${ex ? '<span class="ex-badge">제외됨</span>' : ''}</span>
      </div>`;
    })
    .join('');
}

function transcriptSearchStatus(m) {
  const utterances = m.utterances || [];
  const q = state.detail.transcriptQuery.trim();
  if (!q) return `발언 ${utterances.length}개`;
  return `${filteredUtterances(m).length} / ${utterances.length}개 발언 매칭`;
}

function renderTranscriptList() {
  const m = state.detail.meeting;
  if (!m) return;
  const list = $('#transcript-list');
  if (list) list.innerHTML = transcriptRowsHtml(m);
  const status = $('#transcript-search-status');
  if (status) status.textContent = transcriptSearchStatus(m);
  updateSelectionUI();
}

function buildTranscriptTab(m) {
  const excluded = m.excluded || { speakers: [], utteranceIds: [] };
  return `<div class="card">
    <div class="transcript-search">
      <span class="search-ico" aria-hidden="true">🔍</span>
      <input id="transcript-search-input" type="search" placeholder="대화록에서 발언 검색 (내용·화자)" value="${esc(state.detail.transcriptQuery)}" autocomplete="off" enterkeyhint="search" />
      <span class="muted small" id="transcript-search-status">${esc(transcriptSearchStatus(m))}</span>
    </div>
    <div class="transcript-toolbar">
      <span class="muted small" id="sel-count">선택 ${state.detail.selected.size}개</span>
      <button type="button" class="ghost small" data-act="share-selected" data-needs-selection disabled>공유</button>
      <button type="button" class="ghost small" data-act="txt-selected" data-needs-selection disabled>TXT</button>
      <button type="button" class="ghost small" data-act="pdf-selected" data-needs-selection disabled>PDF</button>
      <button type="button" class="ghost small" data-act="md-selected" data-needs-selection disabled>MD</button>
      <button type="button" class="primary small" data-act="exclude-selected" data-needs-selection disabled>선택 발언 제외+재요약</button>
    </div>
    <div id="transcript-list">${transcriptRowsHtml(m)}</div>
    ${
      excluded.utteranceIds.length
        ? `<div class="muted small" style="margin-top:8px">개별 제외된 발언: ${excluded.utteranceIds.map(esc).join(', ')} · ‘화자’ 탭의 ‘제외 모두 해제 후 재요약’으로 되돌릴 수 있습니다.</div>`
        : ''
    }
  </div>`;
}

function buildSpeakersTab(m) {
  const excluded = m.excluded || { speakers: [], utteranceIds: [] };
  const hasAnyExcluded = excluded.speakers.length > 0 || excluded.utteranceIds.length > 0;
  const names = new Map((m.speakers || []).map((s) => [s.id, s.name || s.id]));
  const exText = excluded.speakers.map((id) => names.get(id) || id).join(', ');
  return `<div class="card">
    <h2>화자 이름 · 제외</h2>
    ${
      (m.speakers || []).length === 0
        ? '<div class="muted small">아직 화자 정보가 없습니다.</div>'
        : m.speakers
            .map((s) => {
              const isEx = excluded.speakers.includes(s.id);
              return `<div class="speaker-row">
                <span class="spk-id">${esc(s.id)}</span>
                <input type="text" data-speaker-input="${esc(s.id)}" value="${esc(s.name)}" aria-label="${esc(s.id)} 이름" />
                ${isEx ? `<span class="badge error">제외됨</span>` : `<button type="button" class="ghost small" data-act="exclude-speaker" data-speaker="${esc(s.id)}">전체 제외</button>`}
              </div>`;
            })
            .join('')
    }
    ${
      excluded.utteranceIds.length
        ? `<div class="muted small" style="margin-top:6px">개별 제외된 발언: ${excluded.utteranceIds.map(esc).join(', ')}</div>`
        : ''
    }
    <div class="row wrap" style="margin-top:8px">
      <button type="button" class="primary small" data-act="save-speakers">이름 저장</button>
      ${hasAnyExcluded ? `<button type="button" class="ghost small" data-act="reset-excluded">제외 모두 해제 후 재요약</button>` : ''}
    </div>
    <p class="hint">
      화자 라벨에 실제 이름을 넣고 저장하세요.
      ${exText ? `지금 제외된 화자: <b>${esc(exText)}</b>. ` : ''}화자를 제외하거나 대화록에서 발언을 골라 제외하면 기존 분석을 덮어쓰지 않고
      <b>새 분석 버전(분석 N)</b>이 만들어집니다. ‘분석 이력’ 탭에서 언제든 되돌릴 수 있어요.
    </p>
  </div>`;
}

function buildHistoryTab(m) {
  const analyses = [...(m.analyses || [])].reverse();
  if (analyses.length === 0) {
    return `<div class="card muted">분석 이력이 아직 없습니다.</div>`;
  }
  return `<div class="card">
    <h2>분석 이력</h2>
    <p class="hint">재요약하거나 다시 분석할 때마다 기존 분석을 덮어쓰지 않고 새 버전(분석 N)이 쌓입니다. ‘대표’로 지정한 버전이 회의록 본문에 표시됩니다.</p>
    ${analyses
      .map((a) => {
        const source = a.source === 'resummarize' ? '제외 후 재요약' : '원본 음성 분석';
        const exParts = [];
        if (a.excluded?.speakers?.length) exParts.push(`화자 ${a.excluded.speakers.map((id) => speakerDisplayName(m, id)).join(', ')}`);
        if (a.excluded?.utteranceIds?.length) exParts.push(`발언 ${a.excluded.utteranceIds.join(', ')}`);
        return `<div class="history-card ${a.isPrimary ? 'primary' : ''}">
          <div class="row space-between wrap">
            <b>${esc(a.label)} ${a.isPrimary ? '<span class="badge primary">대표</span>' : ''}</b>
            <span class="muted small">${esc(fmtKst(a.createdAt))}</span>
          </div>
          <div class="muted small" style="margin-top:4px">${esc(source)} · 발언 ${a.includedCount}개 사용 · ${a.excludedCount}개 제외 · 결정 ${a.decisions.length} · 할 일 ${a.actionItems.length}</div>
          ${exParts.length ? `<div class="muted small">제외: ${esc(exParts.join(' / '))}</div>` : ''}
          <div class="history-summary">${esc((a.summary || '').slice(0, 220))}</div>
          ${
            !a.isPrimary
              ? `<div class="row" style="margin-top:8px"><button type="button" class="primary small" data-act="select-analysis" data-analysis="${esc(a.id)}">대표로 선택</button></div>`
              : ''
          }
        </div>`;
      })
      .join('')}
  </div>`;
}

function updateSelectionUI() {
  const n = state.detail.selected ? state.detail.selected.size : 0;
  const label = $('#sel-count');
  if (label) label.textContent = `선택 ${n}개`;
  $$('#md-tab-body [data-needs-selection]').forEach((b) => {
    b.disabled = n === 0;
  });
}

// ------------------------------------------------------------------ bottom audio player

function playerTotal() {
  const audio = $('#detail-audio');
  const m = state.detail.meeting;
  if (Number.isFinite(audio.duration) && audio.duration > 0) return audio.duration;
  return (m && m.durationSec) || 0;
}

function updatePlayerUI() {
  const audio = $('#detail-audio');
  const total = playerTotal();
  const cur = Math.max(0, Number.isFinite(audio.currentTime) ? audio.currentTime : 0);
  const pct = total > 0 ? Math.min(100, (cur / total) * 100) : 0;
  const fill = $('#player-fill');
  if (fill) fill.style.width = `${pct}%`;
  const timeEl = $('#player-time');
  if (timeEl) timeEl.textContent = `${fmtClock(cur)} / ${fmtClock(total)}`;
  const toggle = $('#player-toggle');
  if (toggle) toggle.textContent = audio && !audio.paused ? '❚❚' : '▶';
}

function updatePlayerMarkers(m) {
  const box = $('#player-markers');
  if (!box) return;
  const total = playerTotal() || (m && m.durationSec) || 0;
  if (!total) {
    box.innerHTML = '';
    return;
  }
  const marks = [];
  for (const b of m.bookmarks || []) marks.push({ sec: Number(b.sec) || 0, cls: 'bm' });
  const a = currentAnalysis(m);
  for (const e of buildEvidenceList(m, a)) marks.push({ sec: e.sec, cls: 'ev' });
  box.innerHTML = marks
    .filter((x) => x.sec >= 0 && x.sec <= total)
    .map((x) => `<span class="${x.cls}" style="left:${Math.min(99.6, (x.sec / total) * 100)}%"></span>`)
    .join('');
}

function setupPlayer(m) {
  const audio = $('#detail-audio');
  const bar = $('#player-bar');
  if (!m || !m.hasAudio) {
    bar.classList.add('hidden');
    if (audio.dataset.src) {
      audio.pause();
      audio.removeAttribute('src');
      delete audio.dataset.src;
      audio.load();
    }
    return;
  }
  bar.classList.remove('hidden');
  const src = audioUrl(m.id);
  if (audio.dataset.src !== src) {
    audio.pause();
    audio.dataset.src = src;
    audio.src = src;
    audio.load();
    state.detail.audioTime = 0;
  }
  const rate = PLAYER_RATES[state.detail.speedIndex] || 1;
  audio.playbackRate = rate;
  $('#player-speed').textContent = `${rate}×`;
  $('#player-label-text').textContent = '원본 음성';
  updatePlayerMarkers(m);
  updatePlayerUI();
}

function pauseAudio() {
  const audio = $('#detail-audio');
  if (audio) {
    try {
      audio.pause();
    } catch {
      /* ignore */
    }
  }
}

function seekAudio(sec) {
  const m = state.detail.meeting;
  const audio = $('#detail-audio');
  if (!m || !m.hasAudio || !audio.dataset.src) {
    toast('재생할 음성 파일이 서버에 남아 있지 않습니다.');
    return;
  }
  const target = Math.max(0, Number(sec) || 0);
  const apply = () => {
    const total = playerTotal();
    const clamped = total > 0 ? Math.min(target, Math.max(0, total - 0.05)) : target;
    try {
      audio.currentTime = clamped;
    } catch {
      /* ignore */
    }
    state.detail.audioTime = clamped;
    const played = audio.play();
    if (played && played.catch) played.catch(() => undefined);
    updatePlayerUI();
  };
  if (audio.readyState >= 1) apply();
  else audio.addEventListener('loadedmetadata', apply, { once: true });
}

function togglePlay() {
  const audio = $('#detail-audio');
  if (!audio.dataset.src) {
    toast('재생할 음성 파일이 없습니다.');
    return;
  }
  if (audio.paused) {
    const p = audio.play();
    if (p && p.catch) p.catch(() => toast('재생하지 못했습니다.'));
  } else {
    audio.pause();
  }
}

function cycleSpeed() {
  state.detail.speedIndex = (state.detail.speedIndex + 1) % PLAYER_RATES.length;
  const rate = PLAYER_RATES[state.detail.speedIndex];
  const audio = $('#detail-audio');
  audio.playbackRate = rate;
  $('#player-speed').textContent = `${rate}×`;
}

function seekFromTrack(e) {
  const audio = $('#detail-audio');
  if (!audio.dataset.src) return;
  const track = $('#player-track');
  const rect = track.getBoundingClientRect();
  if (rect.width <= 0) return;
  const ratio = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
  const total = playerTotal();
  if (total > 0) {
    try {
      audio.currentTime = ratio * total;
    } catch {
      /* ignore */
    }
    state.detail.audioTime = ratio * total;
    updatePlayerUI();
  }
}

// ------------------------------------------------------------------ meeting actions

function selectedUtterancesText(m, ids, { markdown = false } = {}) {
  const lines = [];
  if (markdown) lines.push(`# ${m.title} — 선택한 발언`, '');
  for (const u of m.utterances || []) {
    if (!ids.has(u.id)) continue;
    const name = u.speakerName || u.speaker;
    lines.push(markdown ? `- [${fmtClock(u.startSec)}] ${name}: ${u.text}` : `[${fmtClock(u.startSec)}] ${name}: ${u.text}`);
  }
  return lines.join('\n');
}

function shareEvidenceStamp(evidence, opts) {
  if (!opts.times) return '';
  const list = Array.isArray(evidence) ? evidence : [];
  const stamps = [...new Set(list.filter((e) => e && Number.isFinite(Number(e.sec))).map((e) => fmtClock(e.sec)))];
  return stamps.length ? ` (근거 ${stamps.join(', ')})` : '';
}

/**
 * Compose the shareable text for the options picked in the share sheet:
 *   content: 'topic' (요약·결정·할 일·미결) | 'transcript' (대화록) | 'all'
 *   speakers: include speaker names in the transcript (화자 구분(별칭) 포함)
 *   times: include [mm:ss] stamps and evidence timestamps (시간 포함)
 */
function buildShareText(m, opts = {}) {
  const o = { content: opts.content || 'all', speakers: opts.speakers !== false, times: opts.times !== false };
  const a = currentAnalysis(m);
  const summary = (a ? a.summary : m.summary) || '';
  const decisions = (a ? a.decisions : m.decisions) || [];
  const actionItems = (a ? a.actionItems : m.actionItems) || [];
  const openItems = (a ? a.openItems : m.openItems) || [];
  const lines = [];
  lines.push(m.title);
  lines.push(`${fmtKoreanDate(m.recordedAt ? Date.parse(m.recordedAt) || m.createdAt : m.createdAt)} · ${fmtKoreanDuration(m.durationSec)}`);
  if (o.content === 'all' || o.content === 'topic') {
    lines.push('', '■ 핵심 요약', summary || '(요약 없음)');
    if (decisions.length) {
      lines.push('', '■ 결정 사항');
      for (const d of decisions) lines.push(`- ${d.text}${shareEvidenceStamp(d.evidence, o)}`);
    }
    if (actionItems.length) {
      lines.push('', '■ 할 일');
      for (const t of actionItems) {
        const meta = [t.owner ? `담당 ${t.owner}` : '', t.due ? `기한 ${t.due}` : ''].filter(Boolean).join(' · ');
        lines.push(`- ${t.text}${meta ? ` — ${meta}` : ''}${shareEvidenceStamp(t.evidence, o)}`);
      }
    }
    if (openItems.length) {
      lines.push('', '■ 미결 사항');
      for (const k of openItems) lines.push(`- ${k.text}${shareEvidenceStamp(k.evidence, o)}`);
    }
  }
  if (o.content === 'all' || o.content === 'transcript') {
    lines.push('', '■ 대화록');
    let count = 0;
    for (const u of m.utterances || []) {
      if (isExcludedUtterance(m, u)) continue;
      const head = [];
      if (o.times) head.push(`[${fmtClock(u.startSec)}]`);
      if (o.speakers) head.push(`${u.speakerName || u.speaker}:`);
      lines.push(head.length ? `${head.join(' ')} ${u.text}` : u.text);
      count += 1;
    }
    if (count === 0) lines.push('(대화록 없음)');
  }
  return lines.join('\n');
}

function buildShareMarkdown(m, opts = {}) {
  const o = { content: opts.content || 'all', speakers: opts.speakers !== false, times: opts.times !== false };
  const a = currentAnalysis(m);
  const summary = (a ? a.summary : m.summary) || '';
  const decisions = (a ? a.decisions : m.decisions) || [];
  const actionItems = (a ? a.actionItems : m.actionItems) || [];
  const openItems = (a ? a.openItems : m.openItems) || [];
  const lines = [];
  lines.push(`# ${m.title}`, '');
  lines.push(`- 일시: ${fmtKoreanDate(m.recordedAt ? Date.parse(m.recordedAt) || m.createdAt : m.createdAt)}`);
  lines.push(`- 길이: ${fmtKoreanDuration(m.durationSec)}`, '');
  if (o.content === 'all' || o.content === 'topic') {
    lines.push('## 핵심 요약', summary || '(요약 없음)', '');
    if (decisions.length) {
      lines.push('## 결정 사항');
      for (const d of decisions) lines.push(`- ${d.text}${shareEvidenceStamp(d.evidence, o)}`);
      lines.push('');
    }
    if (actionItems.length) {
      lines.push('## 할 일');
      for (const t of actionItems) {
        const meta = [t.owner ? `담당 ${t.owner}` : '', t.due ? `기한 ${t.due}` : ''].filter(Boolean).join(' · ');
        lines.push(`- [ ] ${t.text}${meta ? ` — ${meta}` : ''}${shareEvidenceStamp(t.evidence, o)}`);
      }
      lines.push('');
    }
    if (openItems.length) {
      lines.push('## 미결 사항');
      for (const k of openItems) lines.push(`- ${k.text}${shareEvidenceStamp(k.evidence, o)}`);
      lines.push('');
    }
  }
  if (o.content === 'all' || o.content === 'transcript') {
    lines.push('## 대화록');
    let count = 0;
    for (const u of m.utterances || []) {
      if (isExcludedUtterance(m, u)) continue;
      const head = [];
      if (o.times) head.push(`[${fmtClock(u.startSec)}]`);
      if (o.speakers) head.push(`${u.speakerName || u.speaker}:`);
      lines.push(head.length ? `- ${head.join(' ')} ${u.text}` : `- ${u.text}`);
      count += 1;
    }
    if (count === 0) lines.push('(대화록 없음)');
    lines.push('');
  }
  return lines.join('\n');
}

function meetingWholeText(m) {
  return buildShareText(m, { content: 'all', speakers: true, times: true });
}

function buildPrintHtml(m, opts) {
  const text = buildShareText(m, opts || { content: 'all', speakers: true, times: true });
  return `<h1>${esc(m.title)}</h1>` + text.split('\n').slice(1).map((line) => `<div class="print-line">${esc(line) || '&nbsp;'}</div>`).join('');
}

function readShareOptions() {
  const checked = $('#share-content input[name="share-content"]:checked');
  return {
    content: checked ? checked.value : 'all',
    speakers: $('#share-speakers') ? $('#share-speakers').checked : true,
    times: $('#share-times') ? $('#share-times').checked : true,
  };
}

function renderSharePreview() {
  const m = state.detail.meeting;
  const pre = $('#share-preview');
  if (!m || !pre) return;
  const opts = readShareOptions();
  state.shareOptions = opts;
  pre.textContent = buildShareText(m, opts);
}

function renderShareSheet() {
  const m = state.detail.meeting;
  if (!m) return;
  const opts = state.shareOptions || { content: 'all', speakers: true, times: true };
  const radio = $(`#share-content input[name="share-content"][value="${opts.content || 'all'}"]`);
  if (radio) radio.checked = true;
  const sp = $('#share-speakers');
  if (sp) sp.checked = opts.speakers !== false;
  const tm = $('#share-times');
  if (tm) tm.checked = opts.times !== false;
  renderSharePreview();
}

async function askMeeting() {
  const m = state.detail.meeting;
  const input = $('#ask-input');
  if (!m || !input || state.detail.askBusy) return;
  const question = input.value.trim();
  if (!question) return;
  state.detail.askBusy = true;
  $('#qa-result').innerHTML = `<div class="qa-answer muted">회의록에서 찾는 중…</div>`;
  try {
    const data = await api(`/suite/meetings/${encodeURIComponent(m.id)}/ask`, { method: 'POST', json: { question } });
    state.detail.ask = data;
    renderQaResult();
  } catch (err) {
    $('#qa-result').innerHTML = `<div class="qa-answer error">${esc(err.message)}</div>`;
  } finally {
    state.detail.askBusy = false;
  }
}

function renderQaResult() {
  const box = $('#qa-result');
  if (!box) return;
  const data = state.detail.ask;
  if (!data) {
    box.innerHTML = `<p class="hint">이 회의록(대화록)만 근거로 답하고, 근거 발언 시각을 함께 보여줍니다.</p>`;
    return;
  }
  box.innerHTML = `<div class="qa-answer">${esc(data.answer)}${
    data.evidence?.length
      ? `<div style="margin-top:8px">${data.evidence
          .map((e) => `<button type="button" class="play-chip" data-act="seek" data-sec="${Number(e.sec) || 0}">▶ ${esc(fmtClock(e.sec))}</button>`)
          .join('')}</div>`
      : ''
  }${data.warning ? `<div class="muted small" style="margin-top:4px">${esc(data.warning)}</div>` : ''}</div>`;
}

async function resummarize(body) {
  const m = state.detail.meeting;
  if (!m || state.detail.busy) return;
  state.detail.busy = true;
  toast('제외 설정을 반영해 새 분석을 만드는 중…', 4000);
  try {
    const data = await api(`/suite/meetings/${encodeURIComponent(m.id)}/resummarize`, { method: 'POST', json: body });
    state.detail.meeting = data.meeting;
    state.detail.selected = new Set();
    state.detail.expandedEvidence = false;
    state.detail.tab = 'report';
    renderMeetingDetail();
    const created = (data.meeting.analyses || []).find((a) => a.id === data.analysisId);
    toast(`${created ? created.label : '새 분석'}을(를) 만들었습니다. (이전 분석은 ‘분석 이력’에 남아 있어요)`);
  } catch (err) {
    toast(err.message, 4000);
  } finally {
    state.detail.busy = false;
  }
}

async function saveSpeakers() {
  const m = state.detail.meeting;
  if (!m) return;
  const speakers = $$('#md-tab-body [data-speaker-input]').map((input) => ({
    id: input.dataset.speakerInput,
    name: input.value.trim(),
  }));
  try {
    const data = await api(`/suite/meetings/${encodeURIComponent(m.id)}/speakers`, { method: 'PATCH', json: { speakers } });
    state.detail.meeting = data.meeting;
    renderMeetingDetail();
    toast('화자 이름을 저장했습니다.');
  } catch (err) {
    toast(err.message);
  }
}

async function selectAnalysis(id) {
  const m = state.detail.meeting;
  if (!m) return;
  try {
    const data = await api(`/suite/meetings/${encodeURIComponent(m.id)}/analyses/${encodeURIComponent(id)}/select`, { method: 'POST' });
    state.detail.meeting = data.meeting;
    state.detail.expandedEvidence = false;
    renderMeetingDetail();
    const a = currentAnalysis(data.meeting);
    toast(`${a ? a.label : '분석'}을(를) 대표로 선택했습니다.`);
  } catch (err) {
    toast(err.message);
  }
}

async function deleteMeeting() {
  const m = state.detail.meeting;
  if (!m) return;
  if (!window.confirm(`"${m.title}" 회의록과 음성을 삭제할까요? 되돌릴 수 없습니다.`)) return;
  try {
    await api(`/suite/meetings/${encodeURIComponent(m.id)}`, { method: 'DELETE' });
    toast('삭제했습니다.');
    showMeetingsList();
  } catch (err) {
    toast(err.message);
  }
}

async function saveTitle(title) {
  const m = state.detail.meeting;
  if (!m) return;
  try {
    const data = await api(`/suite/meetings/${encodeURIComponent(m.id)}`, { method: 'PATCH', json: { title } });
    state.detail.meeting = data.meeting;
    renderMeetingDetail();
    toast('제목을 저장했습니다.');
  } catch (err) {
    toast(err.message);
  }
}

async function reanalyze() {
  const m = state.detail.meeting;
  if (!m) return;
  try {
    await api(`/suite/meetings/${encodeURIComponent(m.id)}/analyze`, { method: 'POST' });
    await loadMeetingDetail(m.id, true);
    toast('다시 분석을 시작했습니다. 새 분석 버전이 추가됩니다.');
  } catch (err) {
    toast(err.message);
  }
}

async function handleDetailAction(act, el) {
  const m = state.detail.meeting;
  if (!m) return;
  switch (act) {
    case 'toggle-evidence':
      state.detail.expandedEvidence = !state.detail.expandedEvidence;
      renderTabBody();
      break;
    case 'select-analysis':
      await selectAnalysis(el.dataset.analysis);
      break;
    case 'reanalyze':
      await reanalyze();
      break;
    case 'save-speakers':
      await saveSpeakers();
      break;
    case 'exclude-speaker': {
      const cur = m.excluded || { speakers: [], utteranceIds: [] };
      await resummarize({ excludeSpeakers: [...new Set([...cur.speakers, el.dataset.speaker])], excludeUtteranceIds: cur.utteranceIds });
      break;
    }
    case 'reset-excluded':
      await resummarize({ excludeSpeakers: [], excludeUtteranceIds: [] });
      break;
    case 'exclude-selected': {
      const cur = m.excluded || { speakers: [], utteranceIds: [] };
      await resummarize({ excludeSpeakers: cur.speakers, excludeUtteranceIds: [...new Set([...cur.utteranceIds, ...state.detail.selected])] });
      break;
    }
    case 'share-selected': {
      const text = selectedUtterancesText(m, state.detail.selected);
      if (navigator.share) {
        try {
          await navigator.share({ title: m.title, text });
          return;
        } catch {
          /* cancelled → fall through to copy */
        }
      }
      try {
        await navigator.clipboard.writeText(`${m.title}\n\n${text}`);
        toast('선택한 발언을 클립보드에 복사했습니다.');
      } catch {
        toast('공유를 지원하지 않는 브라우저입니다. TXT로 저장해 주세요.');
      }
      break;
    }
    case 'txt-selected':
      downloadBlob(new Blob([`${m.title}\n\n${selectedUtterancesText(m, state.detail.selected)}`], { type: 'text/plain;charset=utf-8' }), `${safeFileName(m.title)}-선택발언.txt`);
      break;
    case 'md-selected':
      downloadBlob(new Blob([selectedUtterancesText(m, state.detail.selected, { markdown: true })], { type: 'text/markdown;charset=utf-8' }), `${safeFileName(m.title)}-선택발언.md`);
      break;
    case 'pdf-selected': {
      const lines = [];
      for (const u of m.utterances || []) {
        if (!state.detail.selected.has(u.id)) continue;
        lines.push(`<div class="print-line"><b>[${esc(fmtClock(u.startSec))}] ${esc(u.speakerName || u.speaker)}</b><br/>${esc(u.text)}</div>`);
      }
      $('#print-area').innerHTML = `<h1>${esc(m.title)} — 선택한 발언</h1><p>${esc(fmtKst(m.createdAt))} · ${esc(fmtKoreanDuration(m.durationSec))}</p>${lines.join('')}`;
      window.print();
      break;
    }
    default:
      break;
  }
}

// ------------------------------------------------------------------ sheets

function openSheet(name) {
  closeAllSheets();
  const overlay = $(`#${name}-overlay`);
  if (overlay) overlay.classList.remove('hidden');
  if (name === 'qa') {
    renderQaResult();
    setTimeout(() => {
      const input = $('#ask-input');
      if (input) input.focus();
    }, 60);
  }
  if (name === 'share') renderShareSheet();
}

function closeAllSheets() {
  $$('.sheet-overlay').forEach((o) => o.classList.add('hidden'));
}

async function handleShareAction(kind) {
  const m = state.detail.meeting;
  if (!m) return;
  const opts = readShareOptions();
  state.shareOptions = opts;
  const text = buildShareText(m, opts);
  closeAllSheets();
  if (kind === 'md') {
    downloadBlob(new Blob([buildShareMarkdown(m, opts)], { type: 'text/markdown;charset=utf-8' }), `${safeFileName(m.title)}.md`);
  } else if (kind === 'txt') {
    downloadBlob(new Blob([text], { type: 'text/plain;charset=utf-8' }), `${safeFileName(m.title)}.txt`);
  } else if (kind === 'pdf') {
    $('#print-area').innerHTML = buildPrintHtml(m, opts);
    window.print();
  } else if (kind === 'system') {
    if (navigator.share) {
      try {
        await navigator.share({ title: m.title, text });
      } catch {
        /* cancelled */
      }
    } else {
      try {
        await navigator.clipboard.writeText(text);
        toast('회의록을 클립보드에 복사했습니다.');
      } catch {
        toast('공유를 지원하지 않는 브라우저입니다.');
      }
    }
  } else if (kind === 'copy') {
    try {
      await navigator.clipboard.writeText(text);
      toast('미리보기 내용을 클립보드에 복사했습니다.');
    } catch {
      toast('복사하지 못했습니다.');
    }
  }
}

async function handleMenuAction(kind) {
  const m = state.detail.meeting;
  if (!m) return;
  closeAllSheets();
  if (kind === 'rename') {
    const next = window.prompt('새 회의 제목', m.title);
    if (next !== null && next.trim() && next.trim() !== m.title) await saveTitle(next.trim());
  } else if (kind === 'reanalyze') {
    if (window.confirm('원본 음성으로 다시 분석할까요? 새 분석 버전이 추가되고 기존 분석은 이력에 남습니다.')) await reanalyze();
  } else if (kind === 'delete') {
    await deleteMeeting();
  }
}

// ------------------------------------------------------------------ meeting upload / browser recording

function showUploadMeta(file) {
  state.pendingFile = file;
  $('#upload-meta').classList.remove('hidden');
  $('#upload-file-name').textContent = `선택한 오디오: ${file.name} (${Math.round(file.size / 1024)} KB)`;
  $('#meeting-title-input').value = '';
  $('#upload-progress').textContent = '';
}

function probeAudioDuration(file) {
  return new Promise((resolve) => {
    try {
      const url = URL.createObjectURL(file);
      const a = document.createElement('audio');
      let done = false;
      const finish = (value) => {
        if (done) return;
        done = true;
        URL.revokeObjectURL(url);
        resolve(value);
      };
      a.preload = 'metadata';
      a.onloadedmetadata = () => {
        const d = a.duration;
        finish(Number.isFinite(d) && d > 0 ? Math.round(d * 10) / 10 : 0);
      };
      a.onerror = () => finish(0);
      setTimeout(() => finish(0), 4000);
      a.src = url;
    } catch {
      resolve(0);
    }
  });
}

async function uploadPendingMeeting() {
  const file = state.pendingFile;
  if (!file) return;
  const title = $('#meeting-title-input').value.trim();
  const btn = $('#btn-upload-go');
  btn.disabled = true;
  $('#upload-progress').textContent = '올리는 중… (큰 파일일수록 시간이 걸립니다)';
  try {
    const qs = new URLSearchParams({ source: 'web' });
    if (title) qs.set('title', title);
    const durationSec = await probeAudioDuration(file);
    if (durationSec > 0) qs.set('durationSec', String(durationSec));
    const data = await api(`/suite/meetings/upload?${qs.toString()}`, {
      method: 'POST',
      headers: { 'Content-Type': file.type || 'audio/webm' },
      body: file,
    });
    $('#upload-meta').classList.add('hidden');
    state.pendingFile = null;
    if (data.discarded) {
      toast(data.message || '5초 이하 녹음은 저장하지 않았습니다.', 3500);
      return;
    }
    toast('올렸습니다. AI가 회의록을 정리합니다.');
    await loadMeetings(true);
    await openMeeting(data.meeting.id);
  } catch (err) {
    $('#upload-progress').textContent = `실패: ${err.message}`;
    toast(err.message, 4000);
  } finally {
    btn.disabled = false;
  }
}

function toggleWebRec() {
  const btn = $('#btn-web-rec');
  const status = $('#web-rec-status');
  if (state.webRec) {
    try {
      if (state.webRec.rec.state !== 'inactive') state.webRec.rec.stop();
    } catch {
      /* ignore */
    }
    return;
  }
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || !window.MediaRecorder) {
    toast('이 브라우저에서는 녹음을 쓸 수 없습니다. 오디오 파일을 선택해 주세요.');
    return;
  }
  navigator.mediaDevices
    .getUserMedia({ audio: true })
    .then((stream) => {
      const chunks = [];
      const rec = new MediaRecorder(stream);
      const startedAt = Date.now();
      rec.ondataavailable = (e) => {
        if (e.data && e.data.size > 0) chunks.push(e.data);
      };
      rec.onstop = () => {
        stream.getTracks().forEach((t) => t.stop());
        state.webRec = null;
        btn.textContent = '🎙️ 이 기기로 녹음';
        status.textContent = '';
        const type = rec.mimeType || 'audio/webm';
        const blob = new Blob(chunks, { type });
        const ext = type.includes('mp4') ? 'm4a' : type.includes('ogg') ? 'ogg' : 'webm';
        const file = new File([blob], `회의-${fmtKst(Date.now()).replace(/[^0-9]/g, '')}.${ext}`, { type });
        showUploadMeta(file);
        const dur = Math.max(0, (Date.now() - startedAt) / 1000);
        if (dur <= 5) toast('5초 이하 녹음은 저장되지 않습니다.', 3000);
      };
      rec.start();
      state.webRec = { rec, stream, startedAt };
      btn.textContent = '⏹ 녹음 끝내기';
      status.textContent = '녹음 중… 끝내면 제목을 넣고 올릴 수 있습니다.';
    })
    .catch(() => toast('마이크 권한을 허용해 주세요.'));
}

// ------------------------------------------------------------------ Groups

async function loadGroups() {
  if (!state.code) return;
  try {
    const data = await api('/suite/groups');
    state.groups = data.groups || [];
    renderGroups();
  } catch (err) {
    const box = $('#groups-list');
    if (box) box.innerHTML = `<div class="card error">${esc(err.message)}</div>`;
  }
}

function renderGroups() {
  const box = $('#groups-list');
  if (!box) return;
  if (state.groups.length === 0) {
    box.innerHTML = `<div class="card muted">아직 만든 묶음이 없습니다. 회의를 같은 주제로 묶고 종합 요약을 만들어 보세요.</div>`;
    return;
  }
  box.innerHTML = state.groups
    .map((g) => {
      const titles = (g.meetings || []).map((m) => `<span class="pill">${esc(m.title)}</span>`).join('') || '<span class="muted small">회의 없음</span>';
      const body = g.summary
        ? `<div class="summary-text" style="margin-top:8px">${esc(g.summary)}</div>
           ${g.decisions?.length ? `<h3>결정 사항</h3>${g.decisions.map((d) => `<div class="list-item">${esc(d.text)}</div>`).join('')}` : ''}
           ${
             g.actionItems?.length
               ? `<h3>할 일</h3>${g.actionItems
                   .map(
                     (a) => `<div class="list-item"><div>${esc(a.text)}</div><div>
                       ${a.owner ? `<span class="pill owner">담당 ${esc(a.owner)}</span>` : ''}
                       ${a.due ? `<span class="pill due">기한 ${esc(a.due)}</span>` : ''}
                       ${a.source ? `<span class="pill">출처 ${esc(a.source)}</span>` : ''}
                     </div></div>`,
                   )
                   .join('')}`
               : ''
           }
           ${g.openItems?.length ? `<h3>미결 사항</h3>${g.openItems.map((o) => `<div class="list-item">${esc(o.text)}</div>`).join('')}` : ''}
           <div class="muted small" style="margin-top:6px">종합 요약 시각: ${esc(fmtKst(g.summarizedAt))}</div>`
        : `<div class="muted small" style="margin-top:8px">아직 종합 요약이 없습니다. ‘종합 요약’을 눌러 만드세요.</div>`;
      return `<div class="card" data-group="${esc(g.id)}">
        <div class="row space-between wrap">
          <h2 style="margin:0">📁 ${esc(g.name)}</h2>
          <span class="muted small">${esc(fmtKst(g.createdAt, false))}</span>
        </div>
        <div style="margin-top:6px">${titles}</div>
        ${body}
        <div class="row wrap" style="margin-top:10px">
          <button type="button" class="primary small" data-act="group-summarize" data-group="${esc(g.id)}" ${state.groupBusy ? 'disabled' : ''}>✨ 종합 요약</button>
          <button type="button" class="danger small" data-act="group-delete" data-group="${esc(g.id)}">삭제</button>
        </div>
      </div>`;
    })
    .join('');
}

async function createGroup() {
  const name = $('#group-name-input').value.trim();
  if (!name) {
    toast('묶음 이름(주제)을 입력하세요.');
    return;
  }
  const meetingIds = $$('#group-meeting-picker input[type="checkbox"]:checked').map((c) => c.value);
  if (meetingIds.length === 0) {
    toast('묶을 회의록을 하나 이상 선택하세요.');
    return;
  }
  try {
    await api('/suite/groups', { method: 'POST', json: { name, meetingIds } });
    $('#group-name-input').value = '';
    toast('묶음을 만들었습니다.');
    await loadGroups();
    await loadMeetings(true, { all: true });
  } catch (err) {
    toast(err.message);
  }
}

async function summarizeGroup(id) {
  if (state.groupBusy) return;
  state.groupBusy = true;
  renderGroups();
  toast('여러 회의를 종합해 정리하는 중…', 4000);
  try {
    await api(`/suite/groups/${encodeURIComponent(id)}/summarize`, { method: 'POST' });
    await loadGroups();
    toast('종합 요약을 완성했습니다.');
  } catch (err) {
    toast(err.message, 4000);
  } finally {
    state.groupBusy = false;
    renderGroups();
  }
}

async function deleteGroup(id) {
  if (!window.confirm('이 묶음을 삭제할까요? 안의 회의록은 지워지지 않습니다.')) return;
  try {
    await api(`/suite/groups/${encodeURIComponent(id)}`, { method: 'DELETE' });
    await loadGroups();
    await loadMeetings(true, { all: true });
    toast('묶음을 삭제했습니다.');
  } catch (err) {
    toast(err.message);
  }
}

// ------------------------------------------------------------------ Backup

async function refreshBackupStatus() {
  try {
    const info = await api('/suite/health');
    $('#backup-status').textContent = `서버 상태: 회의록 ${info.meetings}건 · 묶음 ${info.groups}건 · Live 메시지 ${info.liveMessages}건 · Gemini ${info.gemini ? '켜짐' : '꺼짐'}`;
  } catch (err) {
    $('#backup-status').textContent = `상태 확인 실패: ${err.message}`;
  }
}

async function backupDownload(withAudio) {
  try {
    toast(withAudio ? '오디오 포함 백업을 만드는 중… (용량이 큽니다)' : '백업을 만드는 중…', 3500);
    const path = withAudio ? '/suite/backup?audio=1' : '/suite/backup';
    await downloadWithAuth(path, `g2-suite-backup-${fmtKst(Date.now(), false)}${withAudio ? '-audio' : ''}.json`);
    toast('백업 파일을 내려받았습니다.');
  } catch (err) {
    toast(err.message);
  }
}

async function backupImport(file) {
  try {
    const text = await file.text();
    const parsed = JSON.parse(text);
    const mode = $('#backup-import-mode').value;
    const payload = parsed && parsed.data ? { ...parsed, mode } : { data: parsed, mode };
    $('#backup-status').textContent = '불러오는 중…';
    const data = await api('/suite/backup/import', { method: 'POST', json: payload });
    $('#backup-status').textContent = `불러오기 완료: 회의록 ${data.imported.meetings}건, 묶음 ${data.imported.groups}건 (${data.mode})`;
    toast('백업을 불러왔습니다.');
    await loadMeetings(true);
    await loadGroups();
  } catch (err) {
    $('#backup-status').textContent = `불러오기 실패: ${err.message}`;
    toast(err.message, 4000);
  }
}

// ------------------------------------------------------------------ events

function bindEvents() {
  $('#code-form').addEventListener('submit', onCodeSubmit);
  $('#btn-code-cancel').addEventListener('click', () => hideGate());
  $('#btn-settings').addEventListener('click', () => showGate(true));

  $$('#tabs button').forEach((b) => b.addEventListener('click', () => switchTab(b.dataset.tab)));

  // Live
  $('#btn-tts').addEventListener('click', toggleTts);
  $('#btn-live-replay').addEventListener('click', replayLast);
  $('#btn-live-mic').addEventListener('click', () => {
    if (state.live.mic) stopLiveMic();
    else startLiveMic();
  });
  $('#live-text-form').addEventListener('submit', (e) => {
    e.preventDefault();
    sendLiveText($('#live-text-input').value);
  });
  $('#btn-live-clear').addEventListener('click', async () => {
    if (!window.confirm('Live 대화 이력을 지울까요?')) return;
    try {
      await api('/suite/live/history', { method: 'DELETE' });
      state.live.messages = [];
      state.live.spokenSeq = 0;
      state.live.baseline = true;
      state.live.dirty = true;
      renderLiveMessages();
      toast('대화 이력을 지웠습니다.');
    } catch (err) {
      toast(err.message);
    }
  });
  $('#live-messages').addEventListener('click', (e) => {
    const el = e.target.closest('[data-act="listen"]');
    if (!el) return;
    const msg = state.live.messages.find((m) => m.seq === Number(el.dataset.seq));
    if (msg) speakText(msg.text, msg.lang || 'ko');
  });

  // Meetings list
  $('#meeting-file').addEventListener('change', (e) => {
    const file = e.target.files && e.target.files[0];
    if (file) showUploadMeta(file);
    e.target.value = '';
  });
  $('#btn-web-rec').addEventListener('click', toggleWebRec);
  $('#btn-upload-go').addEventListener('click', uploadPendingMeeting);
  $('#btn-upload-cancel').addEventListener('click', () => {
    state.pendingFile = null;
    $('#upload-meta').classList.add('hidden');
  });
  $('#meetings-list').addEventListener('click', (e) => {
    const card = e.target.closest('[data-meeting]');
    if (card) openMeeting(card.dataset.meeting, card.dataset.sec ?? null);
  });

  // Meetings search: keyword full-text search OR AI (기록몽) question over all meetings
  const meetingSearchInput = $('#meeting-search-input');
  const meetingSearchClear = $('#meeting-search-clear');
  const meetingSearchGo = $('#meeting-search-go');
  const runMeetingSearch = debounce(() => loadMeetings(true), 260);
  if (meetingSearchInput) {
    meetingSearchInput.addEventListener('input', () => {
      meetingSearchClear.classList.toggle('hidden', !meetingSearchInput.value.trim());
      if (state.searchMode === 'ai') {
        state.aiQuestion = meetingSearchInput.value;
        return;
      }
      state.meetingsQuery = meetingSearchInput.value;
      runMeetingSearch();
    });
    meetingSearchInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        if (state.searchMode === 'ai') {
          runAiAsk();
        } else {
          state.meetingsQuery = meetingSearchInput.value;
          loadMeetings(true);
        }
      }
    });
  }
  if (meetingSearchClear) {
    meetingSearchClear.addEventListener('click', () => {
      meetingSearchInput.value = '';
      meetingSearchClear.classList.add('hidden');
      if (state.searchMode === 'ai') {
        state.aiQuestion = '';
        state.aiAsk = null;
        renderAiAnswer();
        renderMeetingsList();
      } else {
        state.meetingsQuery = '';
        loadMeetings(true);
      }
      meetingSearchInput.focus();
    });
  }
  if (meetingSearchGo) meetingSearchGo.addEventListener('click', runAiAsk);
  $$('#btn-search-mode-keyword, #btn-search-mode-ai').forEach((b) =>
    b.addEventListener('click', () => setSearchMode(b.dataset.searchMode)),
  );
  const aiCard = $('#ai-answer-card');
  if (aiCard) {
    aiCard.addEventListener('click', (e) => {
      const clearBtn = e.target.closest('[data-ai-act="clear"]');
      if (clearBtn) {
        state.aiAsk = null;
        renderAiAnswer();
        return;
      }
      const refEl = e.target.closest('[data-meeting]');
      if (refEl) openMeeting(refEl.dataset.meeting, refEl.dataset.sec ?? null);
    });
  }
  $('#btn-back-meetings').addEventListener('click', showMeetingsList);

  // Meeting detail shell
  const detailView = $('#meeting-detail-view');
  detailView.addEventListener('click', (e) => {
    const mdt = e.target.closest('[data-mdtab]');
    if (mdt) {
      state.detail.tab = mdt.dataset.mdtab;
      $$('#md-tabs [data-mdtab]').forEach((b) => b.classList.toggle('active', b === mdt));
      renderTabBody();
      updateSelectionUI();
      return;
    }
    const mdact = e.target.closest('[data-mdact]');
    if (mdact) {
      if (mdact.dataset.mdact === 'qa') openSheet('qa');
      if (mdact.dataset.mdact === 'share') openSheet('share');
      if (mdact.dataset.mdact === 'menu') openSheet('menu');
      return;
    }
    const el = e.target.closest('[data-act]');
    if (!el || el.disabled) return;
    if (el.dataset.act === 'seek') return; // handled by the document-level seek handler
    e.preventDefault();
    handleDetailAction(el.dataset.act, el);
  });
  detailView.addEventListener('change', (e) => {
    if (e.target.id === 'analysis-select') {
      selectAnalysis(e.target.value);
      return;
    }
    const cb = e.target.closest('input[data-utt]');
    if (!cb) return;
    if (cb.checked) state.detail.selected.add(cb.dataset.utt);
    else state.detail.selected.delete(cb.dataset.utt);
    updateSelectionUI();
  });
  detailView.addEventListener('input', (e) => {
    if (e.target.id === 'transcript-search-input') {
      state.detail.transcriptQuery = e.target.value;
      renderTranscriptList();
    }
  });
  detailView.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && e.target.closest('[data-act="seek"]')) {
      e.preventDefault();
      seekAudio(Number(e.target.closest('[data-act="seek"]').dataset.sec));
    }
  });

  // document-level seek (works in report tab, qa sheet and anywhere with data-act="seek")
  document.addEventListener('click', (e) => {
    const el = e.target.closest('[data-act="seek"]');
    if (!el) return;
    e.preventDefault();
    seekAudio(Number(el.dataset.sec));
  });

  // Player controls
  const audio = $('#detail-audio');
  audio.addEventListener('loadedmetadata', () => {
    updatePlayerMarkers(state.detail.meeting);
    updatePlayerUI();
  });
  audio.addEventListener('timeupdate', () => {
    state.detail.audioTime = audio.currentTime;
    updatePlayerUI();
  });
  audio.addEventListener('play', updatePlayerUI);
  audio.addEventListener('pause', updatePlayerUI);
  audio.addEventListener('ended', updatePlayerUI);
  $('#player-toggle').addEventListener('click', togglePlay);
  $('#player-speed').addEventListener('click', cycleSpeed);
  $('#player-track').addEventListener('click', seekFromTrack);

  // Sheets
  document.addEventListener('click', (e) => {
    if (e.target.closest('[data-close-sheet]')) {
      closeAllSheets();
      return;
    }
    if (e.target.classList && e.target.classList.contains('sheet-overlay')) {
      closeAllSheets();
    }
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeAllSheets();
    if (e.key === 'Enter' && e.target.id === 'ask-input') {
      e.preventDefault();
      askMeeting();
    }
  });
  $('#qa-overlay').addEventListener('click', (e) => {
    const el = e.target.closest('[data-qa-act="ask"]');
    if (el) askMeeting();
  });
  $('#share-overlay').addEventListener('click', (e) => {
    const el = e.target.closest('[data-share]');
    if (el) handleShareAction(el.dataset.share);
  });
  $('#share-overlay').addEventListener('change', (e) => {
    if (e.target.closest('.share-options')) renderSharePreview();
  });
  $('#menu-overlay').addEventListener('click', (e) => {
    const el = e.target.closest('[data-menu]');
    if (el) handleMenuAction(el.dataset.menu);
  });

  // Groups
  $('#btn-group-create').addEventListener('click', createGroup);
  $('#groups-list').addEventListener('click', (e) => {
    const el = e.target.closest('[data-act]');
    if (!el) return;
    if (el.dataset.act === 'group-summarize') summarizeGroup(el.dataset.group);
    if (el.dataset.act === 'group-delete') deleteGroup(el.dataset.group);
  });

  // Backup
  $('#btn-backup-download').addEventListener('click', () => backupDownload(false));
  $('#btn-backup-download-audio').addEventListener('click', () => backupDownload(true));
  $('#backup-file').addEventListener('change', (e) => {
    const file = e.target.files && e.target.files[0];
    if (file) backupImport(file);
    e.target.value = '';
  });

  // Polling tick (3 s)
  setInterval(() => {
    state.tick += 1;
    if (!state.code) return;
    if (state.tab === 'live') {
      pollLive();
    } else if (state.tab === 'meetings') {
      const m = state.detail.meeting;
      if (state.detail.id && m && (m.status === 'processing' || m.status === 'recording')) {
        loadMeetingDetail(state.detail.id);
      } else if (!state.detail.id && state.tick % 4 === 0) {
        const hasProcessing = state.meetings.some((x) => x.status === 'processing' || x.status === 'recording');
        if (hasProcessing) loadMeetings(true);
      }
    }
  }, 3000);
}

// ------------------------------------------------------------------ boot

async function boot() {
  bindEvents();
  const params = new URLSearchParams(window.location.search);
  const codeFromUrl = params.get('code');
  let saved = '';
  try {
    saved = localStorage.getItem(CODE_KEY) || '';
  } catch {
    saved = '';
  }
  const code = codeFromUrl || saved;
  if (code) {
    $('#code-input').value = code;
    try {
      await verifyAndStart(code);
    } catch (err) {
      showGate(true);
      $('#code-error').textContent = err.message || '연결하지 못했습니다.';
    }
  } else {
    showGate(false);
  }
  switchTab('live');
}

boot();
