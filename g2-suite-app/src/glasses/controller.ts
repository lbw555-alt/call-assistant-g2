import {
  AudioInputSource,
  CreateStartUpPageContainer,
  OsEventTypeList,
  StartUpPageCreateResult,
  TextContainerProperty,
  TextContainerUpgrade,
  type EvenAppBridge,
  type EvenHubEvent,
} from '@evenrealities/even_hub_sdk'
import { SuiteClient } from '../lib/api'
import {
  MAX_LIVE_BYTES,
  MEETING_CHUNK_BYTES,
  MIN_LIVE_BYTES,
  MIN_MEETING_SECONDS,
  PCM_SAMPLE_RATE,
  concatBytes,
  encodePcmRecording,
} from '../lib/audio'
import {
  MAX_BODY_BYTES,
  MAX_BODY_LINES,
  MENU_ITEMS,
  SEPARATOR,
  WRAP_WIDTH,
  buildLivePages,
  formatClock,
  paginateScreenLines,
  truncateToWidth,
  wrapLines,
} from '../lib/format'
import { isSettingsComplete, type LiveMessage, type LiveMode, type Settings } from '../lib/protocol'

export type SuiteScreen =
  | 'loading'
  | 'setup'
  | 'menu'
  | 'live'
  | 'live_recording'
  | 'live_thinking'
  | 'meeting'
  | 'meeting_recording'
  | 'meeting_paused'
  | 'meeting_confirm'
  | 'meeting_saving'
  | 'meeting_saved'
  | 'meeting_discarded'

export interface SuiteStatusSnapshot {
  screen: SuiteScreen
  menuIndex: number
  liveMode: LiveMode
  ttsEnabled: boolean
  recording: boolean
  bookmarks: number
  lastError: string | null
  savedMeetingId: string | null
  savedStatus: string
}

export interface SuiteControllerOptions {
  bridge: EvenAppBridge
  settings: Settings
  onStatus?: (snapshot: SuiteStatusSnapshot) => void
  now?: () => number
}

interface LiveRecording {
  chunks: Uint8Array[]
  bytes: number
  source: 'glasses' | 'phone'
}

interface MeetingSession {
  /** Empty while `streamStart` is still in flight; chunks buffer until it lands. */
  id: string
  bookmarks: Array<{ sec: number }>
  pending: Uint8Array[]
  pendingBytes: number
  chunkIndex: number
  uploadChain: Promise<void>
  uploadError: string | null
  accumulatedMs: number
  resumedAt: number
  paused: boolean
  flash: { text: string; until: number } | null
  finishing: boolean
  confirmFrom: 'meeting_recording' | 'meeting_paused'
}

const MAX_REBUILD_TEXT_CHARS = 1000
const MAX_UPGRADE_TEXT_CHARS = 2000
const ELAPSED_TICK_MS = 5000

// Page layout (same proven layout as Call Secretary G2): a transparent
// full-screen capture container (`evt`) receives every gesture and the visible
// `main` container is updated in place with textContainerUpgrade.
const MAIN_CONTAINER_ID = 2
const MAIN_CONTAINER_NAME = 'main'
const CAPTURE_CONTAINER_ID = 1
const CAPTURE_CONTAINER_NAME = 'evt'

const SETUP_TEXT =
  '설정이 필요합니다.\n\n' +
  '휴대폰의 Even 앱에서 이 앱 화면을 열어\n' +
  '서버 주소와 액세스 키를 입력하고 저장하세요.\n\n' +
  '저장하면 자동으로 연결됩니다.'

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

export class SuiteController {
  private readonly bridge: EvenAppBridge
  private readonly onStatus?: (snapshot: SuiteStatusSnapshot) => void
  private readonly now: () => number

  private settings: Settings
  private client: SuiteClient

  private screen: SuiteScreen = 'loading'
  private menuIndex = 0
  private liveMode: LiveMode = 'chat'
  private ttsEnabled = false
  private messages: LiveMessage[] = []
  private livePages: string[] = ['']
  private livePageIndex = 0
  private liveRecording: LiveRecording | null = null
  private pendingLiveRec: LiveRecording | null = null
  private liveThinking = false
  private liveNotice: string | null = null
  private meetingNotice: string | null = null
  private meeting: MeetingSession | null = null

  private savedMeetingId: string | null = null
  private savedStatus = ''
  private savedTitle = ''
  private savedSummary = ''
  private savedError = ''
  private savedPages: string[] = ['']
  private savedPageIndex = 0
  private savedPollTimer: ReturnType<typeof setTimeout> | null = null

  private lastError: string | null = null

  private started = false
  private unsubscribeHub: (() => void) | null = null
  private tickTimer: ReturnType<typeof setInterval> | null = null
  private flashTimer: ReturnType<typeof setTimeout> | null = null

  private pageCreated = false
  private lastRenderedContent: string | null = null
  private renderTimer: ReturnType<typeof setTimeout> | null = null
  private renderRetryTimer: ReturnType<typeof setTimeout> | null = null
  private renderRetryCount = 0
  private renderQueued = false
  private renderRequested = false
  private bridgeChain: Promise<unknown> = Promise.resolve()
  private eventChain: Promise<void> = Promise.resolve()
  private ttsChain: Promise<void> = Promise.resolve()

  constructor(options: SuiteControllerOptions) {
    this.bridge = options.bridge
    this.settings = options.settings
    this.onStatus = options.onStatus
    this.now = options.now ?? (() => Date.now())
    this.client = new SuiteClient(options.settings.serverUrl, options.settings.accessKey)
  }

  // ------------------------------------------------------------------ lifecycle

  async start(): Promise<void> {
    if (this.started) return
    this.started = true
    this.unsubscribeHub = this.bridge.onEvenHubEvent((event) => this.onEvenHubEvent(event))
    // Elapsed-time redraws every 5 s: 1 s upgrades competed with the PCM stream
    // and the R1 ring's BLE traffic while recording. User actions still render
    // immediately through scheduleRender().
    this.tickTimer = setInterval(() => {
      if (this.screen === 'meeting_recording' || this.screen === 'meeting_paused' || this.screen === 'meeting_confirm') {
        this.scheduleRender()
      }
    }, ELAPSED_TICK_MS)

    if (!isSettingsComplete(this.settings)) {
      this.screen = 'setup'
      await this.renderNow()
      this.emitStatus()
      return
    }

    // Show the menu right away — never hold the first screen on a network call.
    // The Live state is refreshed in the background.
    this.screen = 'menu'
    this.emitStatus()
    await this.renderNow()
    void this.bootstrap()
  }

  private async bootstrap(): Promise<void> {
    try {
      await this.refreshLiveState()
      this.lastError = null
    } catch (err) {
      this.lastError = (err as Error)?.message ?? '서버 연결에 실패했습니다.'
    }
    if (this.started && this.screen === 'menu') {
      this.scheduleRender()
      this.emitStatus()
    }
  }

  private async refreshLiveState(): Promise<void> {
    const state = await this.client.getLiveState(20)
    this.ttsEnabled = state.settings.ttsEnabled
    this.messages = state.messages
    this.rebuildLivePages(true)
    this.scheduleRender()
    this.emitStatus()
  }

  async applySettings(next: Settings): Promise<void> {
    this.cancelLiveRecording(false)
    this.abortMeetingRecording()
    this.clearSavedPollTimer()
    this.settings = next
    this.client = new SuiteClient(next.serverUrl, next.accessKey)
    this.messages = []
    this.livePages = ['']
    this.livePageIndex = 0
    this.liveNotice = null
    this.meetingNotice = null
    this.lastError = null
    if (!isSettingsComplete(next)) {
      this.screen = 'setup'
      await this.renderNow()
      this.emitStatus()
      return
    }
    this.screen = 'menu'
    this.menuIndex = 0
    this.scheduleRender()
    this.emitStatus()
    void this.bootstrap()
  }

  stop(): void {
    this.started = false
    if (this.tickTimer) {
      clearInterval(this.tickTimer)
      this.tickTimer = null
    }
    if (this.flashTimer) {
      clearTimeout(this.flashTimer)
      this.flashTimer = null
    }
    if (this.renderRetryTimer) {
      clearTimeout(this.renderRetryTimer)
      this.renderRetryTimer = null
    }
    this.clearSavedPollTimer()
    if (this.liveRecording) {
      this.liveRecording = null
      void this.serialize(() => this.bridge.audioControl(false)).catch(() => undefined)
    }
    if (this.meeting) {
      const id = this.meeting.id
      this.meeting = null
      void this.serialize(() => this.bridge.audioControl(false)).catch(() => undefined)
      if (id) void this.client.streamCancel(id).catch(() => undefined)
    }
    if (this.unsubscribeHub) {
      this.unsubscribeHub()
      this.unsubscribeHub = null
    }
    if (this.renderTimer) clearTimeout(this.renderTimer)
  }

  getStatus(): SuiteStatusSnapshot {
    return {
      screen: this.screen,
      menuIndex: this.menuIndex,
      liveMode: this.liveMode,
      ttsEnabled: this.ttsEnabled,
      recording: this.meeting !== null,
      bookmarks: this.meeting ? this.meeting.bookmarks.length : 0,
      lastError: this.lastError,
      savedMeetingId: this.savedMeetingId,
      savedStatus: this.savedStatus,
    }
  }

  private emitStatus(): void {
    this.onStatus?.(this.getStatus())
  }

  // ------------------------------------------------------------------ events
  //
  // Everything inside `eventChain` is synchronous state work only. Network
  // calls (streamStart, askLiveAudio, setTts, streamFinish, …) and even slow
  // bridge calls are started in the background with `void ...` so the R1 ring,
  // temple taps and scrolls are never stuck in a queue behind a cold server.

  private onEvenHubEvent(event: EvenHubEvent): void {
    // Audio frames must be consumed synchronously so no PCM chunk is lost.
    if (event.audioEvent) this.onAudioChunk(event.audioEvent.audioPcm)
    if (event.audioEvent && !event.sysEvent && !event.textEvent && !event.listEvent) return
    this.eventChain = this.eventChain
      .then(() => this.handleHubEvent(event))
      .catch((err) => {
        console.error('[g2-suite] event handling error', err)
      })
  }

  private handleHubEvent(event: EvenHubEvent): void {
    if (event.menuItemClickEvent) return
    const sys = event.sysEvent
    const sysType = sys ? (sys.eventType ?? OsEventTypeList.CLICK_EVENT) : null
    const textType = event.textEvent ? (event.textEvent.eventType ?? OsEventTypeList.CLICK_EVENT) : null

    if (sysType === OsEventTypeList.SYSTEM_EXIT_EVENT || sysType === OsEventTypeList.ABNORMAL_EXIT_EVENT) {
      this.cleanupOnExit()
      return
    }
    if (sysType === OsEventTypeList.FOREGROUND_EXIT_EVENT) {
      this.abortMeetingRecording()
      if (this.liveRecording) this.cancelLiveRecording(true)
      return
    }
    if (sysType === OsEventTypeList.FOREGROUND_ENTER_EVENT) {
      this.renderRetryCount = 0
      this.scheduleRender()
      return
    }
    if (sysType === OsEventTypeList.DOUBLE_CLICK_EVENT || textType === OsEventTypeList.DOUBLE_CLICK_EVENT) {
      this.handleDoubleClick()
      return
    }
    if (sysType === OsEventTypeList.LONG_PRESS_EVENT || textType === OsEventTypeList.LONG_PRESS_EVENT) {
      this.handleLongPress()
      return
    }
    if (sysType === OsEventTypeList.LONG_PRESS_RELEASE_EVENT || textType === OsEventTypeList.LONG_PRESS_RELEASE_EVENT) {
      return
    }
    if (event.listEvent) {
      // This app draws plain text containers, not an OS list, so a listEvent is
      // unexpected. If one arrives anyway (stale list page), treat its selected
      // index as the menu cursor or as a tap, never drop it silently.
      const idx = event.listEvent.currentSelectItemIndex
      if (this.screen === 'menu' && typeof idx === 'number' && Number.isFinite(idx)) {
        this.menuIndex = clamp(idx, 0, MENU_ITEMS.length - 1)
        this.scheduleRender()
        this.emitStatus()
        return
      }
      this.handleClick()
      return
    }
    if (sysType === OsEventTypeList.SCROLL_TOP_EVENT || textType === OsEventTypeList.SCROLL_TOP_EVENT) {
      this.handleScroll(-1)
      return
    }
    if (sysType === OsEventTypeList.SCROLL_BOTTOM_EVENT || textType === OsEventTypeList.SCROLL_BOTTOM_EVENT) {
      this.handleScroll(1)
      return
    }
    if (sysType === OsEventTypeList.CLICK_EVENT || textType === OsEventTypeList.CLICK_EVENT) {
      this.handleClick()
    }
  }

  private handleClick(): void {
    switch (this.screen) {
      case 'menu': {
        if (this.menuIndex === 0) this.enterLive('chat')
        else this.enterMeeting()
        return
      }
      case 'live':
        this.startLiveRecording()
        return
      case 'live_recording':
        this.finishLiveRecording()
        return
      case 'live_thinking':
        return
      case 'meeting':
        this.startMeetingRecording()
        return
      case 'meeting_recording':
      case 'meeting_paused':
        this.addBookmark()
        return
      case 'meeting_confirm':
      case 'meeting_saving':
        return
      case 'meeting_saved':
        this.goMenu()
        return
      case 'meeting_discarded':
        this.enterMeeting()
        return
      case 'setup':
      case 'loading':
      default:
        return
    }
  }

  private handleDoubleClick(): void {
    switch (this.screen) {
      case 'menu':
        void this.serialize(() => this.bridge.shutDownPageContainer(1)).catch(() => undefined)
        return
      case 'live':
        this.goMenu()
        return
      case 'live_recording':
        this.cancelLiveRecording(true)
        return
      case 'live_thinking':
        // Abandon waiting for the answer screen and go back to Live immediately.
        this.liveThinking = false
        this.screen = 'live'
        this.scheduleRender()
        this.emitStatus()
        return
      case 'meeting':
        this.goMenu()
        return
      case 'meeting_recording':
      case 'meeting_paused':
        this.openConfirm()
        return
      case 'meeting_confirm':
        this.cancelConfirm()
        return
      case 'meeting_saving':
        return
      case 'meeting_saved':
      case 'meeting_discarded':
        this.goMenu()
        return
      default:
        return
    }
  }

  private handleLongPress(): void {
    switch (this.screen) {
      case 'live':
        this.toggleTts()
        return
      case 'meeting_recording':
        this.pauseMeetingRecording()
        return
      case 'meeting_paused':
        this.resumeMeetingRecording()
        return
      case 'meeting_confirm':
        this.finishMeetingRecording()
        return
      default:
        return
    }
  }

  private handleScroll(delta: number): void {
    if (this.screen === 'menu') {
      const next = clamp(this.menuIndex + delta, 0, MENU_ITEMS.length - 1)
      if (next !== this.menuIndex) {
        this.menuIndex = next
        this.scheduleRender()
        this.emitStatus()
      }
      return
    }
    if (this.screen === 'live') {
      if (this.livePages.length <= 1) return
      const next = clamp(this.livePageIndex + delta, 0, this.livePages.length - 1)
      if (next !== this.livePageIndex) {
        this.livePageIndex = next
        this.scheduleRender()
      }
      return
    }
    if (this.screen === 'meeting_saved') {
      if (this.savedPages.length <= 1) return
      const next = clamp(this.savedPageIndex + delta, 0, this.savedPages.length - 1)
      if (next !== this.savedPageIndex) {
        this.savedPageIndex = next
        this.scheduleRender()
      }
    }
  }

  private cleanupOnExit(): void {
    this.started = false
    if (this.tickTimer) {
      clearInterval(this.tickTimer)
      this.tickTimer = null
    }
    if (this.renderRetryTimer) {
      clearTimeout(this.renderRetryTimer)
      this.renderRetryTimer = null
    }
    this.clearSavedPollTimer()
    if (this.liveRecording) {
      this.liveRecording = null
      void this.serialize(() => this.bridge.audioControl(false)).catch(() => undefined)
    }
    this.abortMeetingRecording()
  }

  // ------------------------------------------------------------------ menu / navigation

  private enterLive(mode: LiveMode): void {
    this.liveMode = mode
    this.liveNotice = null
    this.livePageIndex = -1
    this.screen = 'live'
    this.rebuildLivePages(true)
    this.scheduleRender()
    this.emitStatus()
    void this.refreshLiveState().catch(() => undefined)
  }

  private enterMeeting(): void {
    this.meetingNotice = null
    this.screen = 'meeting'
    this.scheduleRender()
    this.emitStatus()
  }

  private goMenu(): void {
    this.clearSavedPollTimer()
    this.screen = 'menu'
    this.scheduleRender()
    this.emitStatus()
  }

  private rebuildLivePages(followLatest: boolean): void {
    this.livePages = buildLivePages(this.messages)
    if (followLatest || this.livePageIndex < 0) this.livePageIndex = this.livePages.length - 1
    else this.livePageIndex = clamp(this.livePageIndex, 0, this.livePages.length - 1)
  }

  // ------------------------------------------------------------------ Live

  private startLiveRecording(): void {
    if (this.liveRecording || this.liveThinking) return
    const rec: LiveRecording = { chunks: [], bytes: 0, source: 'glasses' }
    this.liveRecording = rec
    this.liveNotice = null
    this.screen = 'live_recording'
    this.scheduleRender()
    this.emitStatus()
    void this.openMicForLive(rec)
  }

  private async openMicForLive(rec: LiveRecording): Promise<void> {
    try {
      let ok = await this.serialize(() => this.bridge.audioControl(true, AudioInputSource.Glasses))
      if (!ok && this.liveRecording === rec) {
        ok = await this.serialize(() => this.bridge.audioControl(true, AudioInputSource.Phone))
        if (ok) rec.source = 'phone'
      }
      if (!ok && this.liveRecording === rec) {
        this.liveRecording = null
        if (this.screen === 'live_recording') this.screen = 'live'
        this.liveNotice = '마이크를 열 수 없습니다.'
        this.scheduleRender()
        this.emitStatus()
      }
    } catch {
      if (this.liveRecording === rec) {
        this.liveRecording = null
        if (this.screen === 'live_recording') this.screen = 'live'
        this.liveNotice = '마이크를 열 수 없습니다.'
        this.scheduleRender()
        this.emitStatus()
      }
    }
  }

  private onAudioChunk(pcm: Uint8Array): void {
    if (!pcm || pcm.length === 0) return
    const copy = new Uint8Array(pcm.length)
    copy.set(pcm)
    if (this.liveRecording && this.screen === 'live_recording') {
      this.liveRecording.chunks.push(copy)
      this.liveRecording.bytes += copy.length
      if (this.liveRecording.bytes >= MAX_LIVE_BYTES) this.finishLiveRecording()
      return
    }
    const m = this.meeting
    if (m && !m.paused && (this.screen === 'meeting_recording' || this.screen === 'meeting_confirm')) {
      m.pending.push(copy)
      m.pendingBytes += copy.length
      if (m.pendingBytes >= MEETING_CHUNK_BYTES) this.flushMeetingChunk(m)
    }
  }

  private finishLiveRecording(): void {
    const rec = this.liveRecording
    if (!rec || this.pendingLiveRec === rec) return
    this.liveRecording = null
    if (rec.bytes < MIN_LIVE_BYTES) {
      if (this.screen === 'live_recording') this.screen = 'live'
      this.liveNotice = '녹음이 너무 짧습니다.'
      this.scheduleRender()
      this.emitStatus()
      void this.serialize(() => this.bridge.audioControl(false)).catch(() => undefined)
      return
    }

    this.pendingLiveRec = rec
    this.liveThinking = true
    this.screen = 'live_thinking'
    this.scheduleRender()
    this.emitStatus()
    void this.runLiveRequest(rec)
  }

  private async runLiveRequest(rec: LiveRecording): Promise<void> {
    try {
      await this.serialize(() => this.bridge.audioControl(false))
    } catch {
      /* ignore */
    }
    try {
      const payload = encodePcmRecording(rec.chunks, PCM_SAMPLE_RATE)
      const res = await this.client.askLiveAudio(payload, 'chat')
      const additions: LiveMessage[] = []
      if (res.user.text) additions.push(res.user)
      if (res.reply.text) additions.push(res.reply)
      this.messages = [...this.messages, ...additions].slice(-40)
      this.rebuildLivePages(true)
      this.liveThinking = false
      if (this.screen === 'live_thinking') {
        this.screen = 'live'
        this.liveNotice = null
      }
      this.scheduleRender()
      this.emitStatus()
    } catch (err) {
      this.liveThinking = false
      if (this.screen === 'live_thinking') {
        this.screen = 'live'
        this.liveNotice = `응답 실패: ${(err as Error)?.message ?? '오류'}`
      }
      this.scheduleRender()
      this.emitStatus()
    } finally {
      if (this.pendingLiveRec === rec) this.pendingLiveRec = null
    }
  }

  private cancelLiveRecording(renderAfter: boolean): void {
    const had = this.liveRecording !== null
    this.liveRecording = null
    if (had) {
      void this.serialize(() => this.bridge.audioControl(false)).catch(() => undefined)
    }
    if (renderAfter && this.screen === 'live_recording') {
      this.screen = 'live'
      this.scheduleRender()
    }
    this.emitStatus()
  }

  private toggleTts(): void {
    const next = !this.ttsEnabled
    this.ttsEnabled = next
    this.liveNotice = next ? '폰 TTS 켜짐' : '폰 TTS 꺼짐'
    this.scheduleRender()
    this.emitStatus()
    // The HTTP call is queued off the event chain so a slow server never blocks the ring.
    this.ttsChain = this.ttsChain.then(async () => {
      try {
        const settings = await this.client.setTts(next)
        if (this.ttsEnabled === next) this.ttsEnabled = settings.ttsEnabled
        this.liveNotice = this.ttsEnabled ? '폰 TTS 켜짐' : '폰 TTS 꺼짐'
      } catch (err) {
        if (this.ttsEnabled === next) this.ttsEnabled = !next
        this.liveNotice = `TTS 전환 실패: ${(err as Error)?.message ?? '오류'}`
      }
      this.scheduleRender()
      this.emitStatus()
    })
  }

  // ------------------------------------------------------------------ Meeting recording

  private meetingElapsedMs(): number {
    const m = this.meeting
    if (!m) return 0
    if (m.paused) return m.accumulatedMs
    return m.accumulatedMs + (this.now() - m.resumedAt)
  }

  private startMeetingRecording(): void {
    if (this.meeting) return
    const t = this.now()
    const session: MeetingSession = {
      id: '',
      bookmarks: [],
      pending: [],
      pendingBytes: 0,
      chunkIndex: 0,
      uploadChain: Promise.resolve(),
      uploadError: null,
      accumulatedMs: 0,
      resumedAt: t,
      paused: false,
      flash: null,
      finishing: false,
      confirmFrom: 'meeting_recording',
    }
    this.meeting = session
    this.meetingNotice = null
    this.screen = 'meeting_recording'
    this.scheduleRender()
    this.emitStatus()
    void this.runStartMeeting(session)
  }

  private async runStartMeeting(session: MeetingSession): Promise<void> {
    // Open the microphone first so no speech is lost while the stream is created.
    let micOk = false
    try {
      micOk = await this.serialize(() => this.bridge.audioControl(true, AudioInputSource.Glasses))
      if (!micOk && this.meeting === session) {
        micOk = await this.serialize(() => this.bridge.audioControl(true, AudioInputSource.Phone))
      }
    } catch {
      micOk = false
    }
    if (this.meeting !== session) {
      if (micOk) void this.serialize(() => this.bridge.audioControl(false)).catch(() => undefined)
      return
    }
    if (!micOk) {
      this.failMeetingStart(session, '마이크를 열 수 없습니다.')
      return
    }
    try {
      const id = await this.client.streamStart(PCM_SAMPLE_RATE)
      if (this.meeting !== session) {
        // Cancelled while the stream was being created.
        void this.client.streamCancel(id).catch(() => undefined)
        return
      }
      session.id = id
      // Flush any PCM that was buffered while the stream id was in flight.
      this.flushMeetingChunk(session)
    } catch (err) {
      if (this.meeting === session) {
        this.failMeetingStart(session, `녹음 시작 실패: ${(err as Error)?.message ?? '오류'}`)
      }
    }
  }

  private failMeetingStart(session: MeetingSession, notice: string): void {
    if (this.meeting === session) {
      this.meeting = null
      this.screen = 'meeting'
      this.meetingNotice = notice
      this.scheduleRender()
      this.emitStatus()
    }
    void this.serialize(() => this.bridge.audioControl(false)).catch(() => undefined)
  }

  private addBookmark(): void {
    const m = this.meeting
    if (!m || m.finishing) return
    const sec = Math.round((this.meetingElapsedMs() / 1000) * 10) / 10
    m.bookmarks.push({ sec })
    m.flash = { text: `★ 북마크 ${formatClock(sec)} (${m.bookmarks.length}개)`, until: this.now() + 1600 }
    this.scheduleRender()
    this.emitStatus()
    if (this.flashTimer) clearTimeout(this.flashTimer)
    this.flashTimer = setTimeout(() => {
      this.flashTimer = null
      this.scheduleRender()
    }, 1650)
  }

  private pauseMeetingRecording(): void {
    const m = this.meeting
    if (!m || m.paused || m.finishing) return
    m.accumulatedMs += this.now() - m.resumedAt
    m.paused = true
    this.flushMeetingChunk(m)
    this.screen = 'meeting_paused'
    this.scheduleRender()
    this.emitStatus()
    void this.serialize(() => this.bridge.audioControl(false)).catch(() => undefined)
  }

  private resumeMeetingRecording(): void {
    const m = this.meeting
    if (!m || !m.paused || m.finishing) return
    // Resume optimistically; roll back if the microphone cannot be reopened.
    m.resumedAt = this.now()
    m.paused = false
    this.meetingNotice = null
    this.screen = 'meeting_recording'
    this.scheduleRender()
    this.emitStatus()
    void this.runResumeMic(m)
  }

  private async runResumeMic(m: MeetingSession): Promise<void> {
    let ok = false
    try {
      ok = await this.serialize(() => this.bridge.audioControl(true, AudioInputSource.Glasses))
      if (!ok) ok = await this.serialize(() => this.bridge.audioControl(true, AudioInputSource.Phone))
    } catch {
      ok = false
    }
    if (this.meeting !== m || m.paused || m.finishing) {
      // Paused / finished / exited while the mic was opening: make sure it is closed.
      void this.serialize(() => this.bridge.audioControl(false)).catch(() => undefined)
      return
    }
    if (!ok) {
      m.accumulatedMs += this.now() - m.resumedAt
      m.paused = true
      this.screen = 'meeting_paused'
      this.meetingNotice = '마이크를 열 수 없습니다.'
      this.scheduleRender()
      this.emitStatus()
    }
  }

  private openConfirm(): void {
    const m = this.meeting
    if (!m || m.finishing) return
    m.confirmFrom = this.screen === 'meeting_paused' ? 'meeting_paused' : 'meeting_recording'
    this.screen = 'meeting_confirm'
    this.scheduleRender()
    this.emitStatus()
  }

  private cancelConfirm(): void {
    const m = this.meeting
    if (!m) return
    this.screen = m.confirmFrom
    this.scheduleRender()
    this.emitStatus()
  }

  private flushMeetingChunk(m: MeetingSession): void {
    if (m.pending.length === 0) return
    if (!m.id) return // stream id not ready yet — keep buffering PCM
    const all = concatBytes(m.pending)
    m.pending = []
    m.pendingBytes = 0
    for (let off = 0; off < all.length; off += MEETING_CHUNK_BYTES) {
      const chunk = all.subarray(off, Math.min(off + MEETING_CHUNK_BYTES, all.length))
      m.chunkIndex += 1
      const id = m.id
      m.uploadChain = m.uploadChain.then(async () => {
        try {
          await this.client.streamChunk(id, chunk)
        } catch (err) {
          if (!m.uploadError) m.uploadError = (err as Error)?.message ?? '청크 업로드 실패'
        }
      })
    }
  }

  private finishMeetingRecording(): void {
    const m = this.meeting
    if (!m || m.finishing) return
    m.finishing = true
    const durationSec = Math.round((this.meetingElapsedMs() / 1000) * 10) / 10

    // 5초 이하 녹음은 저장하지 않고 스트림을 취소한다.
    if (durationSec <= MIN_MEETING_SECONDS) {
      this.meeting = null
      this.screen = 'meeting_discarded'
      this.scheduleRender()
      this.emitStatus()
      void this.serialize(() => this.bridge.audioControl(false)).catch(() => undefined)
      if (m.id) void this.client.streamCancel(m.id).catch(() => undefined)
      return
    }

    this.screen = 'meeting_saving'
    this.scheduleRender()
    this.emitStatus()
    void this.runFinishMeeting(m, durationSec)
  }

  private async runFinishMeeting(m: MeetingSession, durationSec: number): Promise<void> {
    try {
      await this.serialize(() => this.bridge.audioControl(false))
    } catch {
      /* ignore */
    }

    // The stream may still be starting (streamStart in flight); give it a moment.
    if (!m.id) await this.waitForStreamId(m, 8000)
    if (this.meeting !== m) return

    if (!m.id) {
      this.meeting = null
      this.savedMeetingId = null
      this.savedStatus = 'error'
      this.savedError = '녹음 시작을 기다리다 시간이 초과되었습니다.'
      this.savedPages = this.buildSavedPages()
      this.savedPageIndex = 0
      this.screen = 'meeting_saved'
      this.scheduleRender()
      this.emitStatus()
      return
    }

    this.flushMeetingChunk(m)
    try {
      await m.uploadChain
      if (m.uploadError) throw new Error(m.uploadError)
      const res = await this.client.streamFinish(m.id, {
        bookmarks: m.bookmarks.map((b) => ({ sec: b.sec })),
        durationSec,
      })
      if (res.discarded) {
        this.meeting = null
        this.screen = 'meeting_discarded'
        this.scheduleRender()
        this.emitStatus()
        return
      }
      this.meeting = null
      this.savedMeetingId = m.id
      this.savedStatus = 'processing'
      this.savedTitle = ''
      this.savedSummary = ''
      this.savedError = ''
      this.savedPages = this.buildSavedPages()
      this.savedPageIndex = 0
      this.screen = 'meeting_saved'
      this.scheduleRender()
      this.emitStatus()
      this.scheduleSavedPoll(0)
    } catch (err) {
      this.meeting = null
      this.savedMeetingId = null
      this.savedStatus = 'error'
      this.savedError = (err as Error)?.message ?? '저장하지 못했습니다.'
      this.savedPages = this.buildSavedPages()
      this.savedPageIndex = 0
      this.screen = 'meeting_saved'
      this.scheduleRender()
      this.emitStatus()
    }
  }

  private async waitForStreamId(m: MeetingSession, timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs
    while (!m.id && this.meeting === m && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
  }

  private abortMeetingRecording(): void {
    const m = this.meeting
    if (!m) return
    this.meeting = null
    void this.serialize(() => this.bridge.audioControl(false)).catch(() => undefined)
    if (m.id) void this.client.streamCancel(m.id).catch(() => undefined)
  }

  // ------------------------------------------------------------------ saved meeting polling

  private clearSavedPollTimer(): void {
    if (this.savedPollTimer) {
      clearTimeout(this.savedPollTimer)
      this.savedPollTimer = null
    }
  }

  private buildSavedPages(): string[] {
    if (this.savedStatus === 'done') {
      const lines: string[] = []
      if (this.savedTitle) {
        lines.push(this.savedTitle)
        lines.push('')
      }
      const summary = this.savedSummary || '(요약 없음)'
      lines.push(...summary.replace(/\r\n/g, '\n').split('\n'))
      return paginateScreenLines(wrapLines(lines), MAX_BODY_LINES, MAX_BODY_BYTES)
    }
    if (this.savedStatus === 'error') {
      const msg = this.savedError || '회의록을 정리하지 못했습니다.'
      return paginateScreenLines(wrapLines(msg.split('\n')), MAX_BODY_LINES, MAX_BODY_BYTES)
    }
    return paginateScreenLines(
      wrapLines(['AI가 회의록을 정리하고 있어요.', '', '잠시만 기다려 주세요.', '완료되면 요약이 여기에 표시돼요.']),
      MAX_BODY_LINES,
      MAX_BODY_BYTES,
    )
  }

  private scheduleSavedPoll(attempt: number): void {
    this.clearSavedPollTimer()
    const id = this.savedMeetingId
    if (!id) return
    this.savedPollTimer = setTimeout(() => {
      this.savedPollTimer = null
      void (async () => {
        if (!this.started || this.screen !== 'meeting_saved' || this.savedMeetingId !== id) return
        try {
          const meeting = await this.client.getMeeting(id)
          if (this.savedMeetingId !== id) return
          this.savedStatus = meeting.status
          this.savedTitle = meeting.title
          this.savedSummary = meeting.summary
          this.savedError = meeting.error
          this.savedPages = this.buildSavedPages()
          if (this.savedPageIndex >= this.savedPages.length) this.savedPageIndex = 0
          this.scheduleRender()
          this.emitStatus()
          if (meeting.status === 'processing' || meeting.status === 'recording') {
            if (attempt < 60) this.scheduleSavedPoll(attempt + 1)
          }
        } catch {
          if (attempt < 60) this.scheduleSavedPoll(attempt + 1)
        }
      })()
    }, attempt === 0 ? 800 : 2500)
  }

  // ------------------------------------------------------------------ rendering

  private liveHeader(): string {
    return `Live · AI 대화 [${this.ttsEnabled ? 'TTS ON' : 'TTS OFF'}]`
  }

  private computeScreenContent(): string {
    switch (this.screen) {
      case 'loading':
        return '백곰 G2 스위트\n\n연결하는 중...'
      case 'setup':
        return SETUP_TEXT
      case 'menu': {
        const rows = MENU_ITEMS.map((item, i) => `${i === this.menuIndex ? '▶ ' : '  '}${i + 1}. ${item}`)
        const footer = this.lastError ? '서버 연결 확인 필요 · 탭: 다시 연결' : '탭: 선택 · 두 번 탭: 종료'
        return `${truncateToWidth('백곰 G2 스위트', WRAP_WIDTH)}\n${SEPARATOR}\n${rows.join('\n')}\n${truncateToWidth(footer, WRAP_WIDTH)}`
      }
      case 'live': {
        const pages = this.livePages.length > 0 ? this.livePages : ['']
        const idx = clamp(this.livePageIndex, 0, pages.length - 1)
        this.livePageIndex = idx
        const counter = pages.length > 1 ? ` ${idx + 1}/${pages.length}` : ''
        const header = truncateToWidth(`${this.liveHeader()}${counter}`, WRAP_WIDTH)
        const footer = truncateToWidth(this.liveNotice ? this.liveNotice : '탭: 말하기 · 길게: TTS · 두번: 메뉴', WRAP_WIDTH)
        return `${header}\n${SEPARATOR}\n${pages[idx] ?? ''}\n${footer}`
      }
      case 'live_recording': {
        const header = truncateToWidth('대화 녹음 중 [듣는 중]', WRAP_WIDTH)
        return `${header}\n${SEPARATOR}\n지금 말씀하세요.\n\n탭: 말하기 끝내기\n두 번 탭: 취소\n${truncateToWidth('최대 30초까지 녹음돼요', WRAP_WIDTH)}`
      }
      case 'live_thinking': {
        const header = truncateToWidth(`${this.liveHeader()} · 생각 중`, WRAP_WIDTH)
        return `${header}\n${SEPARATOR}\nAI가 듣고 답하는 중...\n\n잠시만 기다려 주세요.\n${truncateToWidth('두 번 탭: Live 화면으로', WRAP_WIDTH)}`
      }
      case 'meeting': {
        const lines = this.meetingNotice
          ? [truncateToWidth(this.meetingNotice, WRAP_WIDTH), '', '탭: 새 녹음 시작', '두 번 탭: 메뉴']
          : [
              '탭: 새 녹음 시작',
              '',
              '녹음 중 한 번 탭 = ★ 중요 표시',
              '길게 = 일시정지 / 재개',
              '두 번 탭 = 종료 확인',
              '',
              '두 번 탭(지금): 메뉴',
            ]
        return `회의록 녹음\n${SEPARATOR}\n${lines.join('\n')}`
      }
      case 'meeting_recording': {
        const m = this.meeting
        const elapsed = formatClock(this.meetingElapsedMs() / 1000)
        const star = m && m.bookmarks.length > 0 ? ` · ★${m.bookmarks.length}` : ''
        const header = truncateToWidth(`회의 녹음 중 ${elapsed}${star}`, WRAP_WIDTH)
        const lines: string[] = []
        if (m?.flash && this.now() < m.flash.until) {
          lines.push(m.flash.text)
          lines.push('')
        }
        lines.push('탭: ★ 중요 표시', '길게: 일시정지', '두 번: 종료 확인')
        return `${header}\n${SEPARATOR}\n${lines.join('\n')}\n${truncateToWidth('녹음 중… (30초마다 서버로 전송)', WRAP_WIDTH)}`
      }
      case 'meeting_paused': {
        const m = this.meeting
        const elapsed = formatClock(this.meetingElapsedMs() / 1000)
        const star = m && m.bookmarks.length > 0 ? ` · ★${m.bookmarks.length}` : ''
        const header = truncateToWidth(`회의 일시정지 ${elapsed}${star}`, WRAP_WIDTH)
        const lines: string[] = []
        if (this.meetingNotice) {
          lines.push(truncateToWidth(this.meetingNotice, WRAP_WIDTH))
          lines.push('')
        }
        lines.push('길게: 녹음 재개', '탭: ★ 중요 표시', '두 번: 종료 확인')
        return `${header}\n${SEPARATOR}\n${lines.join('\n')}\n${truncateToWidth('일시정지 중…', WRAP_WIDTH)}`
      }
      case 'meeting_confirm': {
        const m = this.meeting
        const elapsed = formatClock(this.meetingElapsedMs() / 1000)
        const count = m ? m.bookmarks.length : 0
        return (
          `녹음 종료할까요?\n${SEPARATOR}\n` +
          `길게: 저장하고 종료\n두 번: 취소하고 계속\n\n` +
          `${truncateToWidth(`★ 북마크 ${count}개 · ${elapsed}`, WRAP_WIDTH)}\n` +
          `녹음은 계속되고 있어요.`
        )
      }
      case 'meeting_saving':
        return '저장하는 중...\n\n녹음을 서버로 올리고 있어요.\n잠시만 기다려 주세요.'
      case 'meeting_saved': {
        const pages = this.savedPages.length > 0 ? this.savedPages : ['']
        const idx = clamp(this.savedPageIndex, 0, pages.length - 1)
        this.savedPageIndex = idx
        const base = this.savedStatus === 'done' ? '회의록 완료' : this.savedStatus === 'error' ? '회의록 오류' : '회의록 정리 중'
        const counter = pages.length > 1 ? ` ${idx + 1}/${pages.length}` : ''
        const header = truncateToWidth(`${base}${counter}`, WRAP_WIDTH)
        const footer = truncateToWidth(pages.length > 1 ? '탭: 메뉴 · 위아래: 넘기기' : '탭: 메뉴', WRAP_WIDTH)
        return `${header}\n${SEPARATOR}\n${pages[idx] ?? ''}\n${footer}`
      }
      case 'meeting_discarded':
        return '5초 이하 녹음은\n저장하지 않았어요.\n\n탭: 새 녹음 시작\n두 번 탭: 메뉴'
      default:
        return '...'
    }
  }

  private buildCreateContainer(content: string): CreateStartUpPageContainer {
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
      void this.renderNow().catch((err) => console.error('[g2-suite] render error', err))
    }, 60)
  }

  /** The visible container failed: recreate the whole page on the next render. */
  private recoverPage(): void {
    this.pageCreated = false
    this.lastRenderedContent = null
    this.scheduleRenderRetry()
  }

  private scheduleRenderRetry(): void {
    if (this.renderRetryTimer) return
    if (!this.started) return
    if (this.renderRetryCount >= 8) return
    this.renderRetryCount += 1
    this.renderRetryTimer = setTimeout(() => {
      this.renderRetryTimer = null
      if (!this.started) return
      this.scheduleRender()
    }, 500)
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
      try {
        if (!this.pageCreated) {
          const result = await this.bridge.createStartUpPageContainer(this.buildCreateContainer(content))
          if (result !== StartUpPageCreateResult.success) {
            // Leave pageCreated false so the next (retried) render tries again.
            console.error('[g2-suite] createStartUpPageContainer failed', result)
            this.scheduleRenderRetry()
            return
          }
          this.pageCreated = true
          this.renderRetryCount = 0
          this.lastRenderedContent = content
          if (content.length > MAX_REBUILD_TEXT_CHARS) {
            const ok = await this.upgradeMainText(content)
            if (!ok) {
              console.error('[g2-suite] initial textContainerUpgrade failed — rebuilding page')
              this.recoverPage()
            }
          }
          return
        }
        if (content === this.lastRenderedContent) return
        const ok = await this.upgradeMainText(content)
        if (ok) {
          this.lastRenderedContent = content
          this.renderRetryCount = 0
        } else {
          // The container is gone (page closed / expired): rebuild it on retry.
          console.error('[g2-suite] textContainerUpgrade failed — rebuilding page')
          this.recoverPage()
        }
      } catch (err) {
        console.error('[g2-suite] render bridge error', err)
        this.recoverPage()
      }
    })
  }
}
