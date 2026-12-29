import { SuiteClient } from '../lib/api'
import { dashboardUrl, validateSettings, type Settings } from '../lib/protocol'

export interface SettingsStatus {
  server?: { state: 'checking' | 'ok' | 'error' | 'unconfigured'; detail: string }
  glassesScreen?: string
  lastError?: string | null
}

function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

function screenLabel(screen: string | undefined): string {
  switch (screen) {
    case 'loading':
      return '서버 연결 확인 중'
    case 'setup':
      return '설정 필요'
    case 'menu':
      return '메뉴 표시 중'
    case 'live':
      return 'Live 대화·통역 화면'
    case 'live_recording':
      return 'Live 질문 녹음 중'
    case 'live_thinking':
      return 'AI 응답 기다리는 중'
    case 'meeting':
      return '회의록 녹음 시작 화면'
    case 'meeting_recording':
      return '회의 녹음 중'
    case 'meeting_paused':
      return '회의 녹음 일시정지'
    case 'meeting_confirm':
      return '녹음 종료 확인 화면'
    case 'meeting_saving':
      return '회의록 저장 중'
    case 'meeting_saved':
      return '회의록 정리 상태 표시'
    case 'meeting_discarded':
      return '5초 이하 녹음 폐기 안내'
    default:
      return screen ?? '—'
  }
}

export interface SettingsViewOptions {
  root: HTMLElement
  preview: boolean
  initialSettings: Settings
  defaultServerUrl: string
  onSave: (settings: Settings) => Promise<void>
}

export class SettingsView {
  private root: HTMLElement
  private preview: boolean
  private onSave: (settings: Settings) => Promise<void>
  private savedSettings: Settings
  private status: SettingsStatus = {}
  private testing = false

  constructor(options: SettingsViewOptions) {
    this.root = options.root
    this.preview = options.preview
    this.onSave = options.onSave
    this.savedSettings = options.initialSettings
    this.render(options.initialSettings, options.defaultServerUrl)
    this.bind()
  }

  private render(initial: Settings, defaultServerUrl: string): void {
    const serverUrlValue = initial.serverUrl || defaultServerUrl
    const dash = dashboardUrl(serverUrlValue, initial.accessKey)
    this.root.innerHTML = `
      <header class="app-header">
        <h1>Blackbear G2 Suite</h1>
        <span class="badge">v0.1.0 · Live + 회의록</span>
      </header>
      ${this.preview ? '<div class="banner">브라우저 미리보기 모드입니다. Even 앱 WebView 밖에서는 설정 저장(localStorage)과 연결 테스트만 동작합니다.</div>' : ''}
      <section class="card" aria-live="polite">
        <h2>연결 상태</h2>
        <div class="status-row"><span class="status-label">백곰 스위트 서버</span><span class="status-value" id="st-server">확인 중…</span></div>
        <div class="status-row"><span class="status-label">안경 화면</span><span class="status-value" id="st-screen">—</span></div>
        <div class="status-row" id="st-error-row" style="display:none"><span class="status-label">최근 오류</span><span class="status-value err" id="st-error"></span></div>
      </section>
      <section class="card">
        <h2>연결 설정</h2>
        <form id="settings-form" novalidate>
          <div class="field">
            <label for="in-server">서버 주소</label>
            <input id="in-server" name="serverUrl" type="url" inputmode="url" autocomplete="off" autocapitalize="off" spellcheck="false"
              value="${escapeHtml(serverUrlValue)}" placeholder="https://call-assistant-g2-relay.onrender.com" />
            <div class="hint">Relay 서버 주소 (끝에 / 없이). 기본값은 백곰 스위트 서버입니다.</div>
            <div class="error" id="err-serverUrl"></div>
          </div>
          <div class="field">
            <label for="in-access">액세스 키</label>
            <input id="in-access" name="accessKey" type="password" autocomplete="off" autocapitalize="off" spellcheck="false"
              value="${escapeHtml(initial.accessKey)}" placeholder="call-assistant-g2" minlength="4" />
            <div class="hint">Relay 서버의 <code>ACCESS_KEY</code> 값. 기본값이 채워져 있어 그대로 써도 됩니다.</div>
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
        <h2>폰 웹 대시보드 (실시간 번역 듣기 · 회의록 보기)</h2>
        <p class="hint">통역 모드에서 폰으로 번역문 소리를 들으려면 폰 브라우저에서 이 대시보드를 열어 두세요. 회의록 상세·AI 질문·백업도 여기서 합니다.</p>
        <div class="field" style="margin-top:10px">
          <input id="dash-url" type="text" readonly spellcheck="false" value="${escapeHtml(dash)}" />
        </div>
        <div class="actions">
          <button type="button" id="btn-open-dash">대시보드 열기</button>
          <button type="button" id="btn-copy-dash">주소 복사</button>
        </div>
        <div class="save-message" id="copy-message"></div>
      </section>
      <section class="card help">
        <details>
          <summary>안경 조작법 (Blackbear G2 Suite)</summary>
          <ol>
            <li><b>메뉴</b>: 위아래 스크롤로 고르고 탭으로 선택. 두 번 탭 = 앱 종료.</li>
            <li><b>Live · 일반 대화 / Live · 한↔영 통역</b>: 탭 = 말하기 시작/끝내기. 길게 = 폰 TTS 켜기/끄기. 위아래 = 이전 대화 보기. 두 번 탭 = 메뉴.</li>
            <li><b>회의록 녹음</b>: 메뉴에서 ‘회의록 녹음’ 선택 → 탭 = 새 녹음 시작.</li>
            <li>녹음 중 <b>한 번 탭 = ★ 중요 시점 북마크</b>, <b>길게 = 일시정지/재개</b>, <b>두 번 탭 = 종료 확인</b>.</li>
            <li>종료 확인 화면에서 <b>길게 = 저장하고 종료</b>, <b>두 번 탭 = 취소하고 계속 녹음</b>. 5초 이하 녹음은 자동 폐기됩니다.</li>
            <li>녹음은 30초마다 나눠 서버로 전송되고, 저장되면 AI가 화자·결정·할 일·요약을 정리합니다. 결과는 폰 대시보드에서 보세요.</li>
          </ol>
        </details>
      </section>
      <p class="footer-note">Blackbear G2 Suite ${this.preview ? '· preview' : ''}</p>
    `
  }

  private bind(): void {
    const form = this.root.querySelector<HTMLFormElement>('#settings-form')
    form?.addEventListener('submit', (e) => {
      e.preventDefault()
      void this.handleSave()
    })
    this.root.querySelector('#btn-test')?.addEventListener('click', () => void this.testConnection())
    this.root.querySelector('#btn-open-dash')?.addEventListener('click', () => {
      const url = this.currentDashUrl()
      window.open(url, '_blank', 'noopener')
    })
    this.root.querySelector('#btn-copy-dash')?.addEventListener('click', async () => {
      const url = this.currentDashUrl()
      const msg = this.root.querySelector('#copy-message')
      try {
        await navigator.clipboard.writeText(url)
        if (msg) msg.textContent = '대시보드 주소를 복사했습니다.'
      } catch {
        if (msg) msg.textContent = '복사하지 못했습니다. 위 주소를 직접 선택해 복사하세요.'
      }
    })
  }

  private readForm(): Settings {
    const serverUrl = (this.root.querySelector<HTMLInputElement>('#in-server')?.value ?? '').trim()
    const accessKey = (this.root.querySelector<HTMLInputElement>('#in-access')?.value ?? '').trim()
    return { serverUrl, accessKey }
  }

  private currentDashUrl(): string {
    const s = this.readForm()
    return dashboardUrl(s.serverUrl || this.savedSettings.serverUrl, s.accessKey || this.savedSettings.accessKey)
  }

  private async handleSave(): Promise<void> {
    const next = this.readForm()
    const msg = this.root.querySelector('#save-message')
    const result = validateSettings(next)
    const errUrl = this.root.querySelector('#err-serverUrl')
    const errKey = this.root.querySelector('#err-accessKey')
    if (errUrl) errUrl.textContent = result.errors.serverUrl ?? ''
    if (errKey) errKey.textContent = result.errors.accessKey ?? ''
    if (!result.ok) return
    try {
      await this.onSave(next)
      this.savedSettings = next
      const dash = this.root.querySelector<HTMLInputElement>('#dash-url')
      if (dash) dash.value = dashboardUrl(next.serverUrl, next.accessKey)
      if (msg) {
        msg.className = 'save-message'
        msg.textContent = '저장했습니다.'
      }
    } catch (err) {
      if (msg) {
        msg.className = 'save-message err'
        msg.textContent = (err as Error)?.message ?? '저장하지 못했습니다.'
      }
    }
  }

  private async testConnection(): Promise<void> {
    if (this.testing) return
    this.testing = true
    const msg = this.root.querySelector('#save-message')
    const s = this.readForm()
    const client = new SuiteClient(s.serverUrl, s.accessKey)
    this.setStatus({ server: { state: 'checking', detail: '연결 확인 중…' } })
    try {
      const health = await client.health()
      this.setStatus({ server: { state: 'ok', detail: `연결됨 · 회의록 ${health.meetings ?? 0}건 · Gemini ${health.gemini ? '켜짐' : '꺼짐'}` } })
      if (msg) {
        msg.className = 'save-message'
        msg.textContent = '서버 연결에 성공했습니다.'
      }
    } catch (err) {
      this.setStatus({ server: { state: 'error', detail: (err as Error)?.message ?? '연결 실패' } })
      if (msg) {
        msg.className = 'save-message err'
        msg.textContent = (err as Error)?.message ?? '연결하지 못했습니다.'
      }
    } finally {
      this.testing = false
    }
  }

  setStatus(patch: SettingsStatus): void {
    this.status = { ...this.status, ...patch }
    this.updateStatusDom()
  }

  private updateStatusDom(): void {
    const server = this.root.querySelector('#st-server')
    if (server) {
      const s = this.status.server
      server.textContent = s ? s.detail : '확인 중…'
      server.className = `status-value ${s?.state === 'ok' ? 'ok' : s?.state === 'error' ? 'err' : s?.state === 'checking' ? '' : 'offline'}`
    }
    const screen = this.root.querySelector('#st-screen')
    if (screen) screen.textContent = screenLabel(this.status.glassesScreen)
    const errRow = this.root.querySelector<HTMLElement>('#st-error-row')
    const errText = this.root.querySelector('#st-error')
    if (errRow && errText) {
      if (this.status.lastError) {
        errRow.style.display = ''
        errText.textContent = this.status.lastError
      } else {
        errRow.style.display = 'none'
        errText.textContent = ''
      }
    }
  }
}
