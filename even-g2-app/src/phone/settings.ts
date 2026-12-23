import type { EvenAppBridge } from '@evenrealities/even_hub_sdk'
import { CallAssistantClient } from '../lib/api'
import { formatCallListItem, formatDateTime, formatDateTimeSeconds, limitChars } from '../lib/format'
import { validateSettings, type CallRecord, type Settings } from '../lib/protocol'
import { PhoneVoiceRecorder, type VoiceRecorderState } from './voice-recorder'

export interface SettingsStatus {
  server: 'checking' | 'ok' | 'error' | 'unconfigured'
  serverDetail: string
  callsCount: number | null
  updatedAt: number | null
  glassesScreen: string
  lastRefreshAt: number | null
  lastError: string | null
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function screenLabel(screen: string): string {
  switch (screen) {
    case 'loading':
      return '통화 기록 불러오는 중'
    case 'setup':
      return '설정 필요'
    case 'list':
      return '통화 목록 표시 중'
    case 'detail':
      return '통화 상세 표시 중'
    case 'recording':
      return '음성 질문 녹음 중'
    case 'asking':
      return '답변 찾는 중'
    case 'answer':
      return '답변 표시 중'
    case 'error':
      return '오류 표시 중'
    default:
      return screen
  }
}

function sourceLabel(source: string): string {
  switch (source) {
    case 'gemini':
      return 'Gemini'
    case 'fallback':
      return '키워드 검색'
    case 'unavailable':
      return '안내'
    case 'error':
      return '오류'
    case 'local':
      return '로컬'
    default:
      return source || '알 수 없음'
  }
}

export interface SettingsViewOptions {
  root: HTMLElement
  preview: boolean
  initialSettings: Settings
  defaultServerUrl: string
  bridge?: EvenAppBridge | null
  onSave: (settings: Settings) => Promise<void>
}

export class SettingsView {
  private root: HTMLElement
  private preview: boolean
  private onSave: (settings: Settings) => Promise<void>
  private recorder: PhoneVoiceRecorder
  private savedSettings: Settings
  private status: SettingsStatus = {
    server: 'unconfigured',
    serverDetail: '저장하면 연결 상태를 확인합니다.',
    callsCount: null,
    updatedAt: null,
    glassesScreen: 'setup',
    lastRefreshAt: null,
    lastError: null,
  }
  private busy = false
  private voiceBusy = false

  constructor(options: SettingsViewOptions) {
    this.root = options.root
    this.preview = options.preview
    this.onSave = options.onSave
    this.savedSettings = options.initialSettings
    this.recorder = new PhoneVoiceRecorder({
      bridge: options.bridge ?? null,
      onState: (state) => this.onRecorderState(state),
    })
    this.render(options.initialSettings, options.defaultServerUrl)
  }

  private render(initial: Settings, defaultServerUrl: string): void {
    const serverUrlValue = initial.serverUrl || defaultServerUrl
    this.root.innerHTML = `
      <header class="app-header">
        <h1>Call Secretary G2</h1>
        <span class="badge">v0.1.4 · 통화 비서</span>
      </header>
      ${
        this.preview
          ? `<div class="banner">브라우저 미리보기 모드입니다. Even 앱 WebView 밖에서는 설정 저장(localStorage)과 서버 연결·질문 테스트만 동작합니다.</div>`
          : ''
      }
      <section class="card" aria-live="polite">
        <h2>연결 상태</h2>
        <div class="status-row">
          <span class="status-label">통화 서버</span>
          <span class="status-value" id="st-server">확인 중…</span>
        </div>
        <div class="status-row">
          <span class="status-label">통화 기록</span>
          <span class="status-value" id="st-calls">—</span>
        </div>
        <div class="status-row">
          <span class="status-label">안경 화면</span>
          <span class="status-value" id="st-screen">—</span>
        </div>
        <div class="status-row">
          <span class="status-label">마지막 불러오기</span>
          <span class="status-value" id="st-refresh">—</span>
        </div>
        <div class="status-row" id="st-error-row" style="display:none">
          <span class="status-label">최근 오류</span>
          <span class="status-value err" id="st-error"></span>
        </div>
      </section>
      <section class="card">
        <h2>연결 설정</h2>
        <form id="settings-form" novalidate>
          <div class="field">
            <label for="in-server">서버 주소</label>
            <input id="in-server" name="serverUrl" type="url" inputmode="url" autocomplete="off" autocapitalize="off" spellcheck="false"
              value="${escapeHtml(serverUrlValue)}" placeholder="https://call-assistant-g2-relay.onrender.com" />
            <div class="hint">Render에 배포한 통화 서버 주소 (끝에 / 없이)</div>
            <div class="error" id="err-serverUrl"></div>
          </div>
          <div class="field">
            <label for="in-access">액세스 키</label>
            <input id="in-access" name="accessKey" type="password" autocomplete="off" autocapitalize="off" spellcheck="false"
              value="${escapeHtml(initial.accessKey)}" placeholder="Render ACCESS_KEY 값" minlength="4" />
            <div class="hint">Render 환경변수 <code>ACCESS_KEY</code> 값과 같아야 합니다.</div>
            <div class="error" id="err-accessKey"></div>
          </div>
          <div class="actions">
            <button type="submit" class="primary" id="btn-save">저장</button>
            <button type="button" id="btn-test">연결 테스트</button>
          </div>
          <div class="save-message" id="save-message"></div>
        </form>
      </section>
      <section class="card">
        <h2>최근 동기화된 통화</h2>
        <div id="call-preview" class="muted">연결 테스트를 누르면 최근 통화 요약을 불러옵니다.</div>
        <div class="actions" style="margin-top:12px">
          <button type="button" id="btn-preview">요약 새로고침</button>
        </div>
      </section>
      <section class="card">
        <h2>질문 테스트</h2>
        <div class="field">
          <label for="in-question">텍스트 질문</label>
          <textarea id="in-question" rows="2" placeholder="예: 항공편은 언제 출발하기로 했지?"></textarea>
        </div>
        <div class="actions">
          <button type="button" class="primary" id="btn-ask">질문 보내기</button>
          <button type="button" id="btn-voice">🎤 음성 질문 (폰 마이크)</button>
        </div>
        <div class="hint muted" id="voice-status" style="margin-top:8px"></div>
        <div class="ask-result" id="ask-result" hidden></div>
      </section>
      <section class="card help">
        <details>
          <summary>처음 준비하는 순서</summary>
          <ol>
            <li>GitHub의 <code>call-assistant-g2</code> 저장소로 Render Blueprint를 배포합니다(<code>render.yaml</code>). <code>ACCESS_KEY</code>와 <code>GEMINI_API_KEY</code>를 입력합니다.</li>
            <li>Google Drive <code>CallRecordings</code> 폴더에 통화 오디오를 올리고 <code>processor/process_calls.py</code>를 실행하면 전사·요약이 서버로 동기화됩니다.</li>
            <li>이 앱에 서버 주소와 액세스 키를 입력하고 <b>저장</b>합니다. <b>연결 테스트</b>로 통화 수를 확인합니다.</li>
            <li>안경에서 앱을 열면 최근 통화 목록이 나오고, 맨 위에 고정된 <b>[음성 질문하기]</b>를 탭하거나 어느 화면에서든 <b>R1 반지 길게 누르기</b>로 통화 기록에 대해 말로 물어볼 수 있습니다.</li>
          </ol>
        </details>
      </section>
      <div class="footer-note">통화 전사·요약은 사용자의 서버에만 저장됩니다.</div>
    `

    const form = this.root.querySelector<HTMLFormElement>('#settings-form')!
    form.addEventListener('submit', (event) => {
      event.preventDefault()
      void this.handleSubmit()
    })
    this.root.querySelector<HTMLButtonElement>('#btn-test')!.addEventListener('click', () => {
      void this.handleConnectionTest()
    })
    this.root.querySelector<HTMLButtonElement>('#btn-preview')!.addEventListener('click', () => {
      void this.handleConnectionTest()
    })
    this.root.querySelector<HTMLButtonElement>('#btn-ask')!.addEventListener('click', () => {
      void this.handleAskText()
    })
    this.root.querySelector<HTMLButtonElement>('#btn-voice')!.addEventListener('click', () => {
      void this.handleVoiceToggle()
    })
    this.applyStatus()
  }

  private readForm(): Settings {
    return {
      serverUrl: (this.root.querySelector<HTMLInputElement>('#in-server')?.value ?? '').trim(),
      accessKey: (this.root.querySelector<HTMLInputElement>('#in-access')?.value ?? '').trim(),
    }
  }

  private clientFromForm(): CallAssistantClient {
    const values = this.readForm()
    let url: URL
    try {
      url = new URL(values.serverUrl)
    } catch {
      throw new Error('서버 주소를 https://… 형식으로 입력하세요.')
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      throw new Error('http(s) 주소만 사용할 수 있습니다.')
    }
    return new CallAssistantClient(values.serverUrl, values.accessKey)
  }

  private showErrors(errors: Record<string, string>): void {
    for (const field of ['serverUrl', 'accessKey']) {
      const input = this.root.querySelector<HTMLInputElement>(`#in-${field === 'serverUrl' ? 'server' : 'access'}`)
      const err = this.root.querySelector<HTMLDivElement>(`#err-${field}`)
      if (err) err.textContent = errors[field] ?? ''
      if (input) input.classList.toggle('invalid', Boolean(errors[field]))
    }
  }

  private setSaveMessage(text: string, error: boolean): void {
    const el = this.root.querySelector<HTMLDivElement>('#save-message')
    if (!el) return
    el.textContent = text
    el.className = `save-message${error ? ' err' : ''}`
  }

  private async handleSubmit(): Promise<void> {
    if (this.busy) return
    const values = this.readForm()
    const result = validateSettings(values)
    this.showErrors(result.errors)
    if (!result.ok) {
      this.setSaveMessage('입력값을 확인해 주세요.', true)
      return
    }
    this.busy = true
    const button = this.root.querySelector<HTMLButtonElement>('#btn-save')
    if (button) button.disabled = true
    let saved = false
    try {
      await this.onSave(values)
      this.savedSettings = values
      this.setSaveMessage('저장했습니다. 안경에 연결을 시작합니다.', false)
      saved = true
    } catch (err) {
      this.setSaveMessage(`저장 실패: ${(err as Error).message}`, true)
    } finally {
      this.busy = false
      if (button) button.disabled = false
    }
    if (saved) await this.handleConnectionTest()
  }

  private async handleConnectionTest(): Promise<void> {
    if (this.busy) return
    this.busy = true
    const testButton = this.root.querySelector<HTMLButtonElement>('#btn-test')
    const previewButton = this.root.querySelector<HTMLButtonElement>('#btn-preview')
    if (testButton) testButton.disabled = true
    if (previewButton) previewButton.disabled = true
    this.setStatus({ server: 'checking' })
    try {
      const client = this.clientFromForm()
      const health = await client.health()
      const calls = await client.getCalls()
      this.setStatus({
        server: 'ok',
        serverDetail: '연결됨',
        callsCount: typeof health.callsCount === 'number' ? health.callsCount : calls.calls.length,
        updatedAt: health.updatedAt || calls.updatedAt || null,
      })
      this.renderPreview(calls.calls)
    } catch (err) {
      const message = (err as Error)?.message ?? '서버에 연결할 수 없습니다.'
      this.setStatus({ server: 'error', serverDetail: message, callsCount: null, updatedAt: null })
      const preview = this.root.querySelector<HTMLElement>('#call-preview')
      if (preview) {
        preview.innerHTML = `<span class="status-value err">${escapeHtml(message)}</span>`
      }
    } finally {
      this.busy = false
      if (testButton) testButton.disabled = false
      if (previewButton) previewButton.disabled = false
    }
  }

  private renderPreview(calls: CallRecord[]): void {
    const container = this.root.querySelector<HTMLElement>('#call-preview')
    if (!container) return
    if (calls.length === 0) {
      container.innerHTML =
        '<span class="muted">저장된 통화가 아직 없습니다. Google Drive CallRecordings에 통화를 올리고 processor를 실행하면 여기에 표시됩니다.</span>'
      return
    }
    const items = calls
      .slice(0, 5)
      .map((call) => {
        const title = escapeHtml(limitChars(call.title, 60))
        const when = escapeHtml(formatCallListItem(call).split(' · ')[0] || formatDateTime(call.recordedAt))
        const badge = call.events.length > 0 ? '<span class="pill">약속</span>' : ''
        const summary = escapeHtml(limitChars(call.summary || '(요약 없음)', 140))
        const participants = call.participants.length ? `참석: ${escapeHtml(call.participants.slice(0, 4).join(', '))}` : ''
        const eventLine = call.events[0]
          ? `${call.events[0].date || ''} ${call.events[0].time || ''} ${call.events[0].title || ''}`.trim()
          : ''
        const meta = [participants, eventLine ? `약속: ${escapeHtml(limitChars(eventLine, 60))}` : '']
          .filter(Boolean)
          .join(' · ')
        return `<li>
          <div class="call-title">${when ? `${when} · ` : ''}${title} ${badge}</div>
          <div class="call-summary">${summary}</div>
          ${meta ? `<div class="call-meta">${meta}</div>` : ''}
        </li>`
      })
      .join('')
    container.innerHTML = `<ul class="call-list">${items}</ul>`
  }

  private showAskResult(question: string, answer: string, source: string): void {
    const box = this.root.querySelector<HTMLElement>('#ask-result')
    if (!box) return
    box.hidden = false
    box.innerHTML =
      `${question ? `<div class="question">질문: ${escapeHtml(question)}</div>` : ''}` +
      `<div class="answer">${escapeHtml(answer)}</div>` +
      `<div class="meta">출처: ${escapeHtml(sourceLabel(source))}</div>`
  }

  private showAskError(message: string): void {
    const box = this.root.querySelector<HTMLElement>('#ask-result')
    if (!box) return
    box.hidden = false
    box.innerHTML = `<span class="status-value err">${escapeHtml(message)}</span>`
  }

  private async handleAskText(): Promise<void> {
    const input = this.root.querySelector<HTMLTextAreaElement>('#in-question')
    const question = (input?.value ?? '').trim()
    if (!question) {
      this.showAskError('질문을 입력하세요.')
      return
    }
    const button = this.root.querySelector<HTMLButtonElement>('#btn-ask')
    if (button) button.disabled = true
    try {
      const client = this.clientFromForm()
      const res = await client.ask(question)
      this.showAskResult(res.question || question, res.answer, res.source)
    } catch (err) {
      this.showAskError(`질문 실패: ${(err as Error).message}`)
    } finally {
      if (button) button.disabled = false
    }
  }

  private onRecorderState(state: VoiceRecorderState): void {
    const button = this.root.querySelector<HTMLButtonElement>('#btn-voice')
    if (button) {
      button.textContent = state.recording ? '⏹ 녹음 중지하고 질문하기' : '🎤 음성 질문 (폰 마이크)'
    }
    const status = this.root.querySelector<HTMLElement>('#voice-status')
    if (status) {
      if (state.error) status.textContent = state.error
      else if (state.recording) status.textContent = '녹음 중… 질문을 말한 뒤 버튼을 다시 누르세요. (최대 30초)'
      else status.textContent = ''
    }
  }

  private async handleVoiceToggle(): Promise<void> {
    if (this.voiceBusy) return
    if (!this.recorder.isRecording) {
      this.voiceBusy = true
      try {
        await this.recorder.start()
      } finally {
        this.voiceBusy = false
      }
      return
    }
    this.voiceBusy = true
    const status = this.root.querySelector<HTMLElement>('#voice-status')
    if (status) status.textContent = '질문을 보내는 중…'
    try {
      const payload = await this.recorder.stop()
      if (!payload) {
        if (status) status.textContent = '녹음된 소리가 없습니다. 다시 시도해 주세요.'
        return
      }
      const client = this.clientFromForm()
      const res = await client.askAudio(payload)
      this.showAskResult(res.question, res.answer, res.source)
      if (status) status.textContent = ''
    } catch (err) {
      const message = `음성 질문 실패: ${(err as Error).message}`
      if (status) status.textContent = message
      this.showAskError(message)
    } finally {
      this.voiceBusy = false
    }
  }

  setStatus(partial: Partial<SettingsStatus>): void {
    this.status = { ...this.status, ...partial }
    this.applyStatus()
  }

  private applyStatus(): void {
    const serverEl = this.root.querySelector<HTMLElement>('#st-server')
    if (serverEl) {
      if (this.status.server === 'ok') {
        serverEl.textContent = '연결됨'
        serverEl.className = 'status-value ok'
      } else if (this.status.server === 'checking') {
        serverEl.textContent = '확인 중…'
        serverEl.className = 'status-value'
      } else if (this.status.server === 'error') {
        serverEl.textContent = this.status.serverDetail
        serverEl.className = 'status-value err'
      } else {
        serverEl.textContent = '설정 필요'
        serverEl.className = 'status-value offline'
      }
    }

    const callsEl = this.root.querySelector<HTMLElement>('#st-calls')
    if (callsEl) {
      if (this.status.callsCount === null) {
        callsEl.textContent = '—'
        callsEl.className = 'status-value'
      } else {
        const updated = this.status.updatedAt ? ` · 갱신 ${formatDateTimeSeconds(this.status.updatedAt)}` : ''
        callsEl.textContent = `${this.status.callsCount}건${updated}`
        callsEl.className = 'status-value ok'
      }
    }

    const screenEl = this.root.querySelector<HTMLElement>('#st-screen')
    if (screenEl) screenEl.textContent = screenLabel(this.status.glassesScreen)

    const refreshEl = this.root.querySelector<HTMLElement>('#st-refresh')
    if (refreshEl) refreshEl.textContent = formatDateTimeSeconds(this.status.lastRefreshAt) || '아직 없음'

    const errRow = this.root.querySelector<HTMLElement>('#st-error-row')
    const errEl = this.root.querySelector<HTMLElement>('#st-error')
    if (errRow && errEl) {
      if (this.status.lastError) {
        errRow.style.display = ''
        errEl.textContent = this.status.lastError
      } else {
        errRow.style.display = 'none'
      }
    }
  }

  /** Exposed for tests: the saved settings after the last successful save. */
  getSavedSettings(): Settings {
    return this.savedSettings
  }
}
