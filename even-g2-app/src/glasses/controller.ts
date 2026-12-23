import {
  AudioInputSource,
  CreateStartUpPageContainer,
  EventSourceType,
  OsEventTypeList,
  StartUpPageCreateResult,
  TextContainerProperty,
  TextContainerUpgrade,
  type EvenAppBridge,
  type EvenHubEvent,
} from '@evenrealities/even_hub_sdk'
import { CallAssistantClient } from '../lib/api'
import {
  MAX_RECORDING_BYTES,
  MIN_RECORDING_BYTES,
  PCM_SAMPLE_RATE,
  encodePcmRecording,
} from '../lib/audio'
import {
  MAX_BODY_BYTES,
  MAX_BODY_LINES,
  VOICE_ITEM,
  WRAP_WIDTH,
  buildDetailPages,
  formatCallListItem,
  formatDetailHeader,
  paginateScreenLines,
  textWidthPx,
  truncateToWidth,
  wrapLines,
} from '../lib/format'
import { isSettingsComplete, type CallRecord, type Settings } from '../lib/protocol'
import type { StorageBackend } from '../lib/storage'

export type Screen = 'loading' | 'setup' | 'list' | 'detail' | 'recording' | 'asking' | 'answer' | 'error'

export interface ControllerStatusSnapshot {
  screen: Screen
  callsCount: number
  currentCallTitle: string | null
  lastRefreshAt: number | null
  lastError: string | null
  recording: boolean
}

export interface CallAssistantControllerOptions {
  bridge: EvenAppBridge
  store: StorageBackend
  settings: Settings
  onStatus?: (snapshot: ControllerStatusSnapshot) => void
}

const PAGE_SEPARATOR = '────────────────'
// Even Hub SDK 0.0.16 limits: create/rebuild text containers accept at most
// 1,000 characters; textContainerUpgrade accepts at most 2,000.
const MAX_REBUILD_TEXT_CHARS = 1000
const MAX_UPGRADE_TEXT_CHARS = 2000
// The Render free web service sleeps after 15 minutes and its first request can
// take tens of seconds. Retry quietly in the background while the app is open
// so the glasses recover on their own once the server wakes up.
const RETRY_DELAY_MS = 8_000

// Page layout. The visible text container (`main`) never captures input: a
// transparent full-screen text container (`evt`, content ' ') is the only
// event-capture container. If the visible container captured input, the
// firmware would scroll/bounce it on every swipe while our own cursor update
// re-renders it — the screen visibly shakes.
const MAIN_CONTAINER_ID = 2
const MAIN_CONTAINER_NAME = 'main'
const CAPTURE_CONTAINER_ID = 1
const CAPTURE_CONTAINER_NAME = 'evt'

// List screen: header + separator + pinned voice item + up to 6 calls = 9 lines.
// The client fetches only the latest 100 calls (`GET /calls?limit=100`) so the
// glasses stay fast on a large store (1,000+ records).
const MAX_LIST_CALLS = 100
const LIST_ROWS = 6
const VOICE_HINT = ' · R1 길게'

const DETAIL_FOOTER = '위아래: 페이지 · R1 길게: 질문 · 탭: 목록'
const ANSWER_FOOTER = '위아래: 페이지 · R1 길게: 질문 · 탭: 목록'

const LOADING_TEXT = '통화 기록을 불러오는 중...\n\n서버 연결을 확인하고 있습니다.'
const SETUP_TEXT =
  '통화 비서 설정이 필요합니다.\n\n' +
  '휴대폰의 Even 앱에서 이 앱 화면을 열어\n' +
  '서버 주소와 액세스 키를 입력하고 저장하세요.\n\n' +
  '저장하면 잠시 후 자동으로 연결됩니다.'
const RECORDING_TEXT =
  '[음성 질문 녹음 중...]\n\n' +
  '통화 기록에 대해 궁금한 것을\n' +
  '지금 말씀하세요. (최대 30초)\n\n' +
  '탭: 질문 끝내기 · 두 번 탭: 취소'
const ASKING_TEXT = '질문을 듣고 답을 찾는 중...\n\n통화 기록에서 관련 내용을 찾고 있습니다.'

function sortCalls(calls: CallRecord[]): CallRecord[] {
  return [...calls].sort((a, b) => {
    const da = Date.parse(a.recordedAt || '')
    const db = Date.parse(b.recordedAt || '')
    const diff = (Number.isFinite(db) ? db : 0) - (Number.isFinite(da) ? da : 0)
    return diff !== 0 ? diff : a.id.localeCompare(b.id)
  })
}

/** Title of the answer text container, reflecting where the answer came from. */
function answerHeaderLabel(source: string): string {
  switch (source) {
    case 'fallback':
      return '답변 · 키워드 검색'
    case 'unavailable':
    case 'local':
      return '안내'
    case 'error':
      return '오류'
    default:
      return '답변'
  }
}

/**
 * Glasses-side controller. The page is created once with two full-screen text
 * containers: a transparent capture layer (`evt`, isEventCapture 1, content ' ')
 * that receives every tap/swipe, and the visible `main` container (isEventCapture
 * 0) written with `textContainerUpgrade`. Because the visible container is not
 * the capture container, the firmware never scrolls or bounces it on a swipe,
 * and every screen is pre-fitted to the 10-line G2 text area by hand.
 */
export class CallAssistantController {
  private readonly bridge: EvenAppBridge
  private readonly onStatus?: (snapshot: ControllerStatusSnapshot) => void

  private settings: Settings
  private client: CallAssistantClient

  private screen: Screen = 'loading'
  private calls: CallRecord[] = []
  private currentCallId: string | null = null
  private listIndex = 1
  private detailPages: string[] = []
  private detailPageIndex = 0
  private answerPages: string[] = []
  private answerPageIndex = 0
  private answerText = ''
  private answerQuestion = ''
  private answerSource = ''
  // shown in the answer header (`답변`, `안내`, ...)
  private lastError: string | null = null
  private lastRefreshAt: number | null = null

  private recording: { chunks: Uint8Array[]; bytes: number; source: 'glasses' | 'phone'; via: 'menu' | 'ring' } | null = null
  private stoppingRecording = false

  private started = false
  private unsubscribeHub: (() => void) | null = null

  private pageCreated = false
  private lastRenderedContent: string | null = null
  private renderTimer: ReturnType<typeof setTimeout> | null = null
  private renderQueued = false
  private renderRequested = false
  private bridgeChain: Promise<unknown> = Promise.resolve()
  private eventChain: Promise<void> = Promise.resolve()
  // Latest refresh wins: an older in-flight GET /calls (e.g. from before a
  // settings save) is discarded instead of overwriting newer state.
  private refreshSeq = 0
  private retryTimer: ReturnType<typeof setTimeout> | null = null

  constructor(options: CallAssistantControllerOptions) {
    this.bridge = options.bridge
    this.settings = options.settings
    this.onStatus = options.onStatus
    this.client = new CallAssistantClient(this.settings.serverUrl, this.settings.accessKey)
  }

  // ------------------------------------------------------------------ lifecycle

  async start(): Promise<void> {
    if (this.started) return
    this.started = true
    this.unsubscribeHub = this.bridge.onEvenHubEvent((event) => this.onEvenHubEvent(event))

    if (!isSettingsComplete(this.settings)) {
      this.screen = 'setup'
      this.lastError = null
      await this.renderNow()
      this.emitStatus()
      return
    }

    // Create the startup page immediately with the loading text (the verified
    // Kakao app does the same). Waiting for the network first leaves the
    // glasses with no page container at all, which looks like an endless
    // loading screen while the free Render server wakes up.
    this.screen = 'loading'
    this.emitStatus()
    await this.renderNow()
    await this.refreshCalls()
  }

  async applySettings(next: Settings): Promise<void> {
    await this.cancelRecording(false)
    this.refreshSeq += 1
    this.clearRetryTimer()
    this.settings = next
    this.client = new CallAssistantClient(next.serverUrl, next.accessKey)
    this.calls = []
    this.currentCallId = null
    this.listIndex = 1
    this.detailPages = []
    this.detailPageIndex = 0
    this.answerPages = []
    this.answerPageIndex = 0
    this.lastError = null
    this.lastRefreshAt = null

    if (!isSettingsComplete(next)) {
      this.screen = 'setup'
      await this.renderNow()
      this.emitStatus()
      return
    }
    this.screen = 'loading'
    await this.renderNow()
    this.emitStatus()
    // Fetch in the background so the phone's Save button is released at once;
    // the glasses show the loading page until the calls arrive.
    void this.refreshCalls()
  }

  stop(): void {
    this.started = false
    this.refreshSeq += 1
    this.clearRetryTimer()
    if (this.recording) {
      this.recording = null
      void this.serialize(() => this.bridge.audioControl(false)).catch(() => undefined)
    }
    if (this.unsubscribeHub) {
      this.unsubscribeHub()
      this.unsubscribeHub = null
    }
    if (this.renderTimer) clearTimeout(this.renderTimer)
  }

  getStatus(): ControllerStatusSnapshot {
    const call = this.getCurrentCall()
    return {
      screen: this.screen,
      callsCount: this.calls.length,
      currentCallTitle: call ? call.title : null,
      lastRefreshAt: this.lastRefreshAt,
      lastError: this.lastError,
      recording: this.recording !== null,
    }
  }

  private emitStatus(): void {
    this.onStatus?.(this.getStatus())
  }

  // ------------------------------------------------------------------ data

  private clearRetryTimer(): void {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer)
      this.retryTimer = null
    }
  }

  private scheduleRetry(): void {
    if (!this.started || this.retryTimer) return
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null
      if (!this.started) return
      if (this.screen === 'loading' || this.screen === 'error' || this.screen === 'list') {
        void this.refreshCalls()
      }
    }, RETRY_DELAY_MS)
  }

  private async refreshCalls(): Promise<void> {
    if (!isSettingsComplete(this.settings)) {
      this.screen = 'setup'
      this.scheduleRender()
      this.emitStatus()
      return
    }
    this.clearRetryTimer()
    const seq = ++this.refreshSeq
    try {
      const res = await this.client.getCalls()
      if (seq !== this.refreshSeq || !this.started) return
      this.calls = sortCalls(res.calls)
      this.lastRefreshAt = Date.now()
      this.lastError = null
      if (this.screen === 'loading' || this.screen === 'error') this.screen = 'list'
      this.emitStatus()
      if (this.screen === 'list') await this.renderNow()
    } catch (err) {
      if (seq !== this.refreshSeq || !this.started) return
      this.lastError = (err as Error)?.message ?? '통화 기록을 불러오지 못했습니다.'
      if (this.screen === 'loading') this.screen = 'error'
      this.emitStatus()
      await this.renderNow().catch(() => undefined)
      this.scheduleRetry()
    }
  }

  // ------------------------------------------------------------------ events

  private onEvenHubEvent(event: EvenHubEvent): void {
    // Audio frames must be consumed synchronously so no PCM chunk is lost.
    if (event.audioEvent) this.onAudioChunk(event.audioEvent.audioPcm)
    if (event.audioEvent && !event.sysEvent && !event.textEvent && !event.listEvent) return
    this.eventChain = this.eventChain
      .then(() => this.handleHubEvent(event))
      .catch((err) => {
        console.error('[call-secretary] event handling error', err)
      })
  }

  private async handleHubEvent(event: EvenHubEvent): Promise<void> {
    if (event.menuItemClickEvent) return
    const sys = event.sysEvent
    const sysType = sys ? (sys.eventType ?? OsEventTypeList.CLICK_EVENT) : null
    const sysSource = sys?.eventSource
    const textType = event.textEvent ? (event.textEvent.eventType ?? OsEventTypeList.CLICK_EVENT) : null

    if (sysType === OsEventTypeList.SYSTEM_EXIT_EVENT || sysType === OsEventTypeList.ABNORMAL_EXIT_EVENT) {
      this.cleanupOnExit()
      return
    }
    if (sysType === OsEventTypeList.FOREGROUND_EXIT_EVENT) {
      if (this.recording) await this.cancelRecording(true)
      return
    }
    if (sysType === OsEventTypeList.FOREGROUND_ENTER_EVENT) {
      this.scheduleRender()
      return
    }
    // Even G2 delivers taps and double taps on the capturing TextContainer
    // (`evt`) through `textEvent` as well as `sysEvent`; both must be handled.
    if (sysType === OsEventTypeList.DOUBLE_CLICK_EVENT || textType === OsEventTypeList.DOUBLE_CLICK_EVENT) {
      await this.handleDoubleClick()
      return
    }
    if (sysType === OsEventTypeList.LONG_PRESS_EVENT || textType === OsEventTypeList.LONG_PRESS_EVENT) {
      if (sysSource === EventSourceType.TOUCH_EVENT_FROM_RING) await this.startVoiceQuestion('ring')
      return
    }
    if (
      sysType === OsEventTypeList.LONG_PRESS_RELEASE_EVENT ||
      textType === OsEventTypeList.LONG_PRESS_RELEASE_EVENT
    ) {
      if (sysSource === EventSourceType.TOUCH_EVENT_FROM_RING) await this.finishVoiceQuestion()
      return
    }
    if (event.listEvent) {
      const index = event.listEvent.currentSelectItemIndex ?? 0
      await this.handleListSelect(index, event.listEvent.currentSelectItemName)
      return
    }
    // R1 ring scroll (and temple swipes on some firmware) arrives through
    // `sysEvent` rather than `textEvent`, so check both. On the G2, rolling the
    // ring up reports SCROLL_TOP_EVENT: it moves the cursor up / to the
    // previous page (-1), and rolling down reports SCROLL_BOTTOM_EVENT, which
    // moves the cursor down / to the next page (+1).
    if (sysType === OsEventTypeList.SCROLL_TOP_EVENT || textType === OsEventTypeList.SCROLL_TOP_EVENT) {
      this.handleScroll(-1) // ring up -> cursor up / previous page
      return
    }
    if (sysType === OsEventTypeList.SCROLL_BOTTOM_EVENT || textType === OsEventTypeList.SCROLL_BOTTOM_EVENT) {
      this.handleScroll(1) // ring down -> cursor down / next page
      return
    }
    if (sysType === OsEventTypeList.CLICK_EVENT || textType === OsEventTypeList.CLICK_EVENT) {
      await this.handleClick()
    }
  }

  private async handleDoubleClick(): Promise<void> {
    if (this.recording) {
      await this.cancelRecording(true)
      return
    }
    switch (this.screen) {
      case 'list':
        // Root-level exit: show the OS confirmation dialog; cleanup happens on SYSTEM_EXIT_EVENT.
        await this.serialize(() => this.bridge.shutDownPageContainer(1))
        return
      case 'detail':
      case 'answer':
        this.returnToList()
        return
      case 'error':
        if (this.calls.length > 0) this.returnToList()
        else await this.serialize(() => this.bridge.shutDownPageContainer(1))
        return
      default:
        return
    }
  }

  private async handleClick(): Promise<void> {
    switch (this.screen) {
      case 'list': {
        if (this.calls.length === 0) {
          await this.refreshCalls()
          return
        }
        const items = this.listItems()
        const idx = Math.min(items.length - 1, Math.max(0, this.listIndex))
        if (idx === 0) {
          await this.startVoiceQuestion('menu')
          return
        }
        const call = this.listCalls()[idx - 1]
        if (call) this.openDetail(call)
        return
      }
      case 'detail':
      case 'answer':
        this.returnToList()
        return
      case 'recording':
        await this.finishVoiceQuestion()
        return
      case 'error':
        this.screen = 'loading'
        this.lastError = null
        this.scheduleRender()
        this.emitStatus()
        await this.refreshCalls()
        return
      default:
        return
    }
  }

  private async handleListSelect(index: number, itemName?: string): Promise<void> {
    if (this.screen !== 'list') return
    const items = this.listItems()
    let selectedIndex = index
    if (selectedIndex < 0 || selectedIndex >= items.length) {
      if (!itemName) return
      selectedIndex = items.indexOf(itemName)
    }
    const selected = items[selectedIndex] ?? itemName ?? ''
    if (selectedIndex === 0 || selected === VOICE_ITEM) {
      await this.startVoiceQuestion('menu')
      return
    }
    const call = this.listCalls()[selectedIndex - 1]
    if (call) this.openDetail(call)
  }

  private handleScroll(delta: number): void {
    if (this.screen === 'list') {
      const items = this.listItems()
      if (items.length <= 1) return
      const next = Math.min(items.length - 1, Math.max(0, this.listIndex + delta))
      if (next === this.listIndex) return
      this.listIndex = next
      this.scheduleRender()
      return
    }
    if (this.screen === 'detail') {
      if (this.detailPages.length <= 1) return
      const next = Math.min(this.detailPages.length - 1, Math.max(0, this.detailPageIndex + delta))
      if (next === this.detailPageIndex) return
      this.detailPageIndex = next
      this.scheduleRender()
      return
    }
    if (this.screen === 'answer') {
      if (this.answerPages.length <= 1) return
      const next = Math.min(this.answerPages.length - 1, Math.max(0, this.answerPageIndex + delta))
      if (next === this.answerPageIndex) return
      this.answerPageIndex = next
      this.scheduleRender()
    }
  }

  private openDetail(call: CallRecord): void {
    this.currentCallId = call.id
    this.detailPages = buildDetailPages(call)
    this.detailPageIndex = 0
    this.screen = 'detail'
    this.scheduleRender()
    this.emitStatus()
  }

  private returnToList(): void {
    this.screen = 'list'
    this.scheduleRender()
    this.emitStatus()
    // Refresh quietly so newly synced calls appear without a loading flash.
    void this.refreshCalls()
  }

  private getCurrentCall(): CallRecord | null {
    if (!this.currentCallId) return null
    return this.calls.find((c) => c.id === this.currentCallId) ?? null
  }

  /** The calls shown on the glasses list (most recent first, up to 200). */
  private listCalls(): CallRecord[] {
    return this.calls.slice(0, MAX_LIST_CALLS)
  }

  private listItems(): string[] {
    return [VOICE_ITEM, ...this.listCalls().map(formatCallListItem)]
  }

  // ------------------------------------------------------------------ voice question

  private async startVoiceQuestion(via: 'menu' | 'ring'): Promise<void> {
    if (this.recording || !this.pageCreated) return
    // The R1 ring long-press works from the list, a call detail and an answer.
    if (this.screen !== 'list' && this.screen !== 'detail' && this.screen !== 'answer') return
    this.recording = { chunks: [], bytes: 0, source: 'glasses', via }
    this.screen = 'recording'
    this.scheduleRender()
    this.emitStatus()
    try {
      let ok = await this.serialize(() => this.bridge.audioControl(true, AudioInputSource.Glasses))
      if (!ok) {
        // Glasses mic unavailable (e.g. not worn): fall back to the phone mic.
        ok = await this.serialize(() => this.bridge.audioControl(true, AudioInputSource.Phone))
        if (this.recording) this.recording.source = 'phone'
      }
      if (!ok) {
        this.recording = null
        this.showAnswer('', '마이크를 열 수 없습니다.\n안경이나 휴대폰 마이크 상태를 확인하세요.', 'local')
      }
    } catch {
      this.recording = null
      this.showAnswer('', '마이크를 열 수 없습니다.', 'local')
    }
  }

  private onAudioChunk(pcm: Uint8Array): void {
    if (!this.recording) return
    if (!pcm || pcm.length === 0) return
    const copy = new Uint8Array(pcm.length)
    copy.set(pcm)
    this.recording.chunks.push(copy)
    this.recording.bytes += copy.length
    if (this.recording.bytes >= MAX_RECORDING_BYTES) {
      void this.finishVoiceQuestion()
    }
  }

  private async finishVoiceQuestion(): Promise<void> {
    if (!this.recording || this.stoppingRecording) return
    this.stoppingRecording = true
    const rec = this.recording
    this.recording = null
    try {
      await this.serialize(() => this.bridge.audioControl(false))
    } catch {
      /* ignore */
    }
    if (rec.bytes < MIN_RECORDING_BYTES) {
      this.stoppingRecording = false
      this.showAnswer('', '녹음이 너무 짧습니다.\n목록에서 음성 질문을 다시 선택해 주세요.', 'local')
      return
    }

    this.screen = 'asking'
    this.scheduleRender()
    this.emitStatus()
    try {
      const payload = encodePcmRecording(rec.chunks, PCM_SAMPLE_RATE)
      const res = await this.client.askAudio(payload)
      this.showAnswer(res.question, res.answer, res.source)
    } catch (err) {
      this.showAnswer('', `질문을 보내지 못했습니다.\n${(err as Error)?.message ?? '오류'}`, 'error')
    } finally {
      this.stoppingRecording = false
    }
  }

  private async cancelRecording(renderAfter: boolean): Promise<void> {
    const had = this.recording !== null
    this.recording = null
    if (had) {
      try {
        await this.serialize(() => this.bridge.audioControl(false))
      } catch {
        /* ignore */
      }
    }
    if (renderAfter && this.screen === 'recording') {
      this.screen = 'list'
      this.scheduleRender()
    }
    this.emitStatus()
  }

  private showAnswer(question: string, answer: string, source: string): void {
    this.answerQuestion = question.trim()
    this.answerText = answer.trim() || '(답변 없음)'
    this.answerSource = source
    this.answerPages = this.buildAnswerPages()
    this.answerPageIndex = 0
    this.screen = 'answer'
    this.scheduleRender()
    this.emitStatus()
  }

  private buildAnswerPages(): string[] {
    const lines: string[] = []
    if (this.answerQuestion) {
      lines.push(`질문: ${this.answerQuestion}`)
      lines.push('')
    }
    lines.push(...this.answerText.replace(/\r\n/g, '\n').split('\n'))
    return paginateScreenLines(wrapLines(lines), MAX_BODY_LINES, MAX_BODY_BYTES)
  }

  private cleanupOnExit(): void {
    this.started = false
    this.refreshSeq += 1
    this.clearRetryTimer()
    if (this.recording) {
      this.recording = null
      void this.serialize(() => this.bridge.audioControl(false)).catch(() => undefined)
    }
  }

  // ------------------------------------------------------------------ rendering

  private computeScreenContent(): string {
    const call = this.getCurrentCall()
    switch (this.screen) {
      case 'setup':
        return SETUP_TEXT
      case 'loading':
        return LOADING_TEXT
      case 'error':
        return `${this.lastError ?? '오류가 발생했습니다.'}\n\n탭: 다시 불러오기 · 두 번 탭: 종료`
      case 'list': {
        const calls = this.listCalls()
        if (calls.length === 0) {
          return (
            '저장된 통화 기록이 없습니다.\n\n' +
            '통화가 동기화되면 여기에 표시됩니다.\n' +
            '탭: 새로고침 · 두 번 탭: 종료'
          )
        }
        const total = calls.length
        // 0 = the pinned voice item, 1..total = calls
        const idx = Math.min(total, Math.max(0, this.listIndex))
        this.listIndex = idx
        const callIdx = idx - 1
        const maxStart = Math.max(0, total - LIST_ROWS)
        const centered = callIdx < 0 ? 0 : callIdx - Math.floor(LIST_ROWS / 2)
        const start = Math.min(maxStart, Math.max(0, centered))
        const header =
          idx === 0 ? `통화 비서 ${total}건 · 음성 질문 선택` : `통화 비서 ${idx}/${total} · 탭: 열기`
        const voicePrefix = idx === 0 ? '▶ ' : '  '
        const rows: string[] = [
          `${voicePrefix}${truncateToWidth(`${VOICE_ITEM}${VOICE_HINT}`, WRAP_WIDTH - textWidthPx(voicePrefix))}`,
        ]
        for (let offset = 0; offset < LIST_ROWS; offset += 1) {
          const item = calls[start + offset]
          if (!item) break
          const prefix = start + offset + 1 === idx ? '▶ ' : '  '
          rows.push(`${prefix}${truncateToWidth(formatCallListItem(item), WRAP_WIDTH - textWidthPx(prefix))}`)
        }
        return `${truncateToWidth(header, WRAP_WIDTH)}\n${PAGE_SEPARATOR}\n${rows.join('\n')}`
      }
      case 'detail': {
        if (!call) return '통화를 찾을 수 없습니다.\n\n탭: 목록'
        if (this.detailPages.length === 0) {
          this.detailPages = buildDetailPages(call)
        }
        const pageText = this.detailPages[this.detailPageIndex] ?? this.detailPages[0] ?? ''
        const header = formatDetailHeader(call, this.detailPageIndex, this.detailPages.length)
        return `${header}\n${PAGE_SEPARATOR}\n${pageText}\n${DETAIL_FOOTER}`
      }
      case 'recording':
        return RECORDING_TEXT
      case 'asking':
        return ASKING_TEXT
      case 'answer': {
        if (this.answerPages.length === 0) {
          this.answerPages = this.buildAnswerPages()
        }
        const pageText = this.answerPages[this.answerPageIndex] ?? this.answerPages[0] ?? ''
        const pageLabel = this.answerPages.length > 1 ? ` · ${this.answerPageIndex + 1}/${this.answerPages.length}` : ''
        const header = truncateToWidth(`${answerHeaderLabel(this.answerSource)}${pageLabel}`, WRAP_WIDTH)
        return `${header}\n${PAGE_SEPARATOR}\n${pageText}\n${ANSWER_FOOTER}`
      }
      default:
        return '...'
    }
  }

  private buildCreateContainer(content: string): CreateStartUpPageContainer {
    // Two text containers, both full screen:
    //   1. `evt`  — transparent (' ') input surface, the only isEventCapture: 1
    //               container. It has nothing to scroll, so a temple swipe is
    //               always a clean scroll event and the firmware never scrolls
    //               or bounces the screen content.
    //   2. `main` — the visible text, isEventCapture: 0, updated in place with
    //               textContainerUpgrade.
    const capture = new TextContainerProperty({
      xPosition: 0,
      yPosition: 0,
      width: 576,
      height: 288,
      borderWidth: 0,
      paddingLength: 0,
      containerID: CAPTURE_CONTAINER_ID,
      containerName: CAPTURE_CONTAINER_NAME,
      isEventCapture: 1,
      zOrderIndex: 1,
      content: ' ',
    })
    const main = this.mainTextContainer(content)
    return new CreateStartUpPageContainer({ containerTotalNum: 2, textObject: [capture, main] })
  }

  private mainTextContainer(content: string): TextContainerProperty {
    return new TextContainerProperty({
      xPosition: 0,
      yPosition: 0,
      width: 576,
      height: 288,
      borderWidth: 0,
      paddingLength: 4,
      containerID: MAIN_CONTAINER_ID,
      containerName: MAIN_CONTAINER_NAME,
      isEventCapture: 0,
      zOrderIndex: 2,
      content: content.slice(0, MAX_REBUILD_TEXT_CHARS),
    })
  }

  private upgradeMainText(content: string): Promise<boolean> {
    return this.bridge.textContainerUpgrade(
      new TextContainerUpgrade({
        containerID: MAIN_CONTAINER_ID,
        containerName: MAIN_CONTAINER_NAME,
        content: content.slice(0, MAX_UPGRADE_TEXT_CHARS),
        contentOffset: 0,
        contentLength: 0,
      }),
    )
  }

  private serialize<T>(task: () => Promise<T>): Promise<T> {
    const next = this.bridgeChain.then(task, task)
    this.bridgeChain = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  private scheduleRender(): void {
    if (this.renderTimer) return
    this.renderTimer = setTimeout(() => {
      this.renderTimer = null
      void this.renderNow().catch((err) => console.error('[call-secretary] render error', err))
    }, 60)
  }

  private async renderNow(): Promise<void> {
    if (this.renderQueued) {
      this.renderRequested = true
      return
    }
    this.renderQueued = true
    try {
      do {
        this.renderRequested = false
        await this.renderOnce()
      } while (this.renderRequested)
    } finally {
      this.renderQueued = false
    }
  }

  private async renderOnce(): Promise<void> {
    const content = this.computeScreenContent()
    await this.serialize(async () => {
      if (!this.pageCreated) {
        const result = await this.bridge.createStartUpPageContainer(this.buildCreateContainer(content))
        if (result !== StartUpPageCreateResult.success) {
          // Leave pageCreated false so the next render tries creating it again.
          console.error('[call-secretary] createStartUpPageContainer failed', result)
          return
        }
        this.pageCreated = true
        this.lastRenderedContent = content
        // createStartUpPageContainer accepts at most 1,000 characters, so longer
        // text is finished in place with a 2,000-char upgrade.
        if (content.length > MAX_REBUILD_TEXT_CHARS) {
          await this.upgradeMainText(content)
        }
        return
      }
      // Sending the very same text again only makes the firmware redraw (and
      // snap any scroll position back), so no-op renders are skipped.
      if (content === this.lastRenderedContent) return
      const ok = await this.upgradeMainText(content)
      if (ok) this.lastRenderedContent = content
    })
  }
}

/** Helper used by the phone settings screen to format the last refresh time. */
export function formatLastRefresh(ms: number | null): string {
  if (!ms) return '아직 없음'
  const d = new Date(ms)
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  const ss = String(d.getSeconds()).padStart(2, '0')
  return `${hh}:${mm}:${ss}`
}

export { ANSWER_FOOTER, DETAIL_FOOTER, LOADING_TEXT, RECORDING_TEXT, SETUP_TEXT }
