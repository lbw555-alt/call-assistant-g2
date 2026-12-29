import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { OsEventTypeList, type EvenAppBridge } from '@evenrealities/even_hub_sdk'
import { getTextWidth, measureTextWrap } from '@evenrealities/pretext'
import { SuiteController } from './controller'
import { MAX_PAGE_BYTES, MAX_SCREEN_LINES, SCREEN_INNER_WIDTH } from '../lib/format'
import type { Settings } from '../lib/protocol'

const require = createRequire(import.meta.url)
const { createApp } = require('../../../server/src/app.js')

const ACCESS_KEY = 'g2-suite-controller-test-key'
const AUTH = { 'x-access-key': ACCESS_KEY }

// ------------------------------------------------------------------ fake bridge

class FakeBridge {
  page: any = null
  updates: any[] = []
  shutdownCalls: number[] = []
  audioControlCalls: Array<{ isOpen: boolean; source?: unknown }> = []
  audioControlResults: boolean[] = []
  private listeners: Array<(event: any) => void> = []

  async getLocalStorage(): Promise<string> {
    return ''
  }

  async setLocalStorage(): Promise<boolean> {
    return true
  }

  onEvenHubEvent(callback: (event: any) => void): () => void {
    this.listeners.push(callback)
    return () => {
      this.listeners = this.listeners.filter((l) => l !== callback)
    }
  }

  async createStartUpPageContainer(container: any): Promise<number> {
    this.page = container
    return 0
  }

  async rebuildPageContainer(container: any): Promise<boolean> {
    this.page = container
    return true
  }

  async textContainerUpgrade(container: any): Promise<boolean> {
    this.updates.push(container)
    const target = this.page?.textObject?.find((c: any) => c.containerID === container.containerID)
    if (target) target.content = container.content
    return true
  }

  async audioControl(isOpen: boolean, source?: unknown): Promise<boolean> {
    this.audioControlCalls.push({ isOpen, source })
    if (this.audioControlResults.length > 0) return this.audioControlResults.shift() as boolean
    return true
  }

  async shutDownPageContainer(exitMode?: number): Promise<boolean> {
    this.shutdownCalls.push(exitMode ?? 0)
    return true
  }

  emit(event: any): void {
    for (const listener of [...this.listeners]) listener(event)
  }

  get content(): string {
    return this.page?.textObject?.find((c: any) => c.containerName === 'main')?.content ?? ''
  }

  get capture(): any {
    return this.page?.textObject?.find((c: any) => c.containerName === 'evt') ?? null
  }
}

/** Every screen must fit the G2 576×288 text box (568×280 usable, 27px/line). */
function expectScreenFits(content: string): void {
  const lines = content.split('\n')
  expect(lines.length).toBeLessThanOrEqual(MAX_SCREEN_LINES)
  expect(new TextEncoder().encode(content).length).toBeLessThanOrEqual(MAX_PAGE_BYTES)
  for (const line of lines) {
    if (!line) continue
    expect(getTextWidth(line)).toBeLessThanOrEqual(SCREEN_INNER_WIDTH)
    expect(measureTextWrap(line, SCREEN_INNER_WIDTH).lineCount).toBe(1)
  }
}

async function waitFor(check: () => boolean, timeoutMs = 5000, label = 'condition'): Promise<void> {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (check()) return
    await new Promise((r) => setTimeout(r, 15))
  }
  throw new Error(`timed out waiting for ${label}`)
}

// ------------------------------------------------------------------ fake gemini + server

function geminiOk(text: string): Response {
  return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text }] } }] }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}

const ANALYSIS = {
  title: '주간 운영 회의',
  summary: '출시 일정과 사진 전달 담당을 확정했다.',
  speakers: ['화자 1', '화자 2'],
  utterances: [
    { start_sec: 0, end_sec: 4, speaker: '화자 1', text: '회의를 시작하겠습니다.' },
    { start_sec: 8, end_sec: 14, speaker: '화자 2', text: '제품 사진은 오늘 오후 4시까지 보내겠습니다.' },
  ],
  decisions: [{ text: '첫 번째 사진을 쓴다.', evidence_utterance_indexes: [2] }],
  action_items: [{ task: '제품 사진 전달', owner: '이서연', due: '오늘 오후 4시', evidence_utterance_indexes: [2] }],
  open_items: [],
  key_moments: [{ sec: 8, label: '사진 약속', summary: '사진을 보내기로 했다.' }],
}

function fakeGemini(): typeof fetch {
  const impl = async (url: any, init: any = {}) => {
    const body = init.body ? JSON.parse(init.body) : {}
    const system = (body.system_instruction?.parts || []).map((p: any) => p.text || '').join('\n')
    if (system.includes('실시간 통역사')) {
      return geminiOk(
        JSON.stringify({ transcript: '택시를 불러 주세요.', translation: 'Please call a taxi.', source_lang: 'ko', target_lang: 'en' }),
      )
    }
    if (system.includes('실시간 통화하듯')) {
      return geminiOk(JSON.stringify({ transcript: '오늘 날씨 어때?', reply: '오늘은 맑고 추워요.' }))
    }
    if (system.includes('회의 녹음을 정밀하게')) {
      return geminiOk(JSON.stringify(ANALYSIS))
    }
    if (system.includes('대화록을 교정해')) {
      return geminiOk(
        JSON.stringify({
          summary: '다시 정리한 요약',
          decisions: [],
          action_items: [{ task: '다시 정리한 할 일', owner: '이서연', due: '내일', evidence_utterance_ids: ['u1'] }],
          open_items: [],
        }),
      )
    }
    if (system.includes('회의록 검색 비서')) {
      return geminiOk(JSON.stringify({ answer: '이서연이 보냅니다.', evidence_utterance_ids: ['u2'] }))
    }
    return new Response(JSON.stringify({ error: { message: String(url) } }), { status: 400 })
  }
  return impl as unknown as typeof fetch
}

async function startServer() {
  const dir = mkdtempSync(join(tmpdir(), 'g2-suite-app-test-'))
  const app = createApp({
    accessKey: ACCESS_KEY,
    dbPath: join(dir, 'calls-db.json'),
    suiteDbPath: join(dir, 'suite-db.json'),
    suiteAudioDir: join(dir, 'audio'),
    geminiApiKey: 'test-gemini-key',
    suiteGeminiApiKey: 'test-gemini-key',
    suiteFetchImpl: fakeGemini(),
  })
  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', () => resolve()))
  const { port } = app.server.address() as { port: number }
  return {
    base: `http://127.0.0.1:${port}`,
    app,
    close: () => new Promise<void>((resolve) => app.server.close(() => resolve())),
  }
}

async function serverJson(base: string, path: string, init: RequestInit = {}): Promise<any> {
  const res = await fetch(`${base}${path}`, {
    ...init,
    headers: { 'content-type': 'application/json', ...AUTH, ...(init.headers || {}) },
  })
  return res.json()
}

let cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const fn of cleanups.reverse()) await fn()
  cleanups = []
})

function makeController(serverBase: string, options: { bridge?: FakeBridge; settings?: Settings; now?: () => number } = {}) {
  const bridge = options.bridge ?? new FakeBridge()
  const settings: Settings = options.settings ?? { serverUrl: serverBase, accessKey: ACCESS_KEY }
  const controller = new SuiteController({
    bridge: bridge as unknown as EvenAppBridge,
    settings,
    now: options.now,
  })
  cleanups.push(() => controller.stop())
  return { bridge, controller }
}

function emitPcm(bridge: FakeBridge, seconds: number, stepSec = 1): void {
  const step = Math.round(16000 * 2 * stepSec)
  const total = Math.round(16000 * 2 * seconds)
  for (let sent = 0; sent < total; sent += step) {
    const len = Math.min(step, total - sent)
    bridge.emit({ audioEvent: { audioPcm: new Uint8Array(len) } })
  }
}

async function click(bridge: FakeBridge): Promise<void> {
  bridge.emit({ sysEvent: {} })
}
async function doubleClick(bridge: FakeBridge): Promise<void> {
  bridge.emit({ sysEvent: { eventType: OsEventTypeList.DOUBLE_CLICK_EVENT } })
}
async function longPress(bridge: FakeBridge): Promise<void> {
  bridge.emit({ sysEvent: { eventType: OsEventTypeList.LONG_PRESS_EVENT } })
}
async function scrollDown(bridge: FakeBridge): Promise<void> {
  bridge.emit({ textEvent: { eventType: OsEventTypeList.SCROLL_BOTTOM_EVENT } })
}
async function scrollUp(bridge: FakeBridge): Promise<void> {
  bridge.emit({ textEvent: { eventType: OsEventTypeList.SCROLL_TOP_EVENT } })
}

// ------------------------------------------------------------------ tests

describe('SuiteController with the real suite server', () => {
  it('starts at the menu, scrolls the 3 items, and exits with double tap', async () => {
    const server = await startServer()
    cleanups.push(server.close)
    const { bridge, controller } = makeController(server.base)
    await controller.start()
    await waitFor(
      () => controller.getStatus().screen === 'menu' && bridge.content.includes('▶ 1. Live · 일반 대화'),
      5000,
      'menu',
    )

    expectScreenFits(bridge.content)
    expect(bridge.content).toContain('▶ 1. Live · 일반 대화')
    expect(bridge.content).toContain('  2. Live · 한↔영 통역')
    expect(bridge.content).toContain('  3. 회의록 녹음')
    // invisible capture layer exists
    expect(bridge.capture?.isEventCapture).toBe(1)
    expect(bridge.capture?.content).toBe(' ')

    await scrollDown(bridge)
    await waitFor(() => controller.getStatus().menuIndex === 1 && bridge.content.includes('▶ 2.'), 2000, 'menu 2')
    await scrollDown(bridge)
    await waitFor(() => controller.getStatus().menuIndex === 2 && bridge.content.includes('▶ 3.'), 2000, 'menu 3')
    await scrollDown(bridge)
    expect(controller.getStatus().menuIndex).toBe(2)
    await scrollUp(bridge)
    await waitFor(() => controller.getStatus().menuIndex === 1, 2000, 'menu back')
    expectScreenFits(bridge.content)

    await doubleClick(bridge)
    await waitFor(() => bridge.shutdownCalls.length === 1, 2000, 'shutdown')
    expect(bridge.shutdownCalls[0]).toBe(1)
  })

  it('Live chat: tap to talk → Gemini reply → scroll history → long-press TTS → double tap menu', async () => {
    const server = await startServer()
    cleanups.push(server.close)

    // seed a few Live turns so the conversation spans multiple pages
    for (let i = 0; i < 4; i += 1) {
      await serverJson(server.base, '/suite/live/text', {
        method: 'POST',
        body: JSON.stringify({ text: `지난 대화 ${i + 1}`, mode: 'chat' }),
      })
    }

    const { bridge, controller } = makeController(server.base)
    await controller.start()
    await waitFor(() => controller.getStatus().screen === 'menu', 5000, 'menu')
    // tap item 0 → Live 일반 대화
    await click(bridge)
    await waitFor(
      () => controller.getStatus().screen === 'live' && bridge.content.includes('Live · 일반 대화') && / \d+\/\d+/.test(bridge.content),
      4000,
      'live screen with history pages',
    )
    expectScreenFits(bridge.content)
    const headerBefore = bridge.content.split('\n')[0]
    const counterBefore = Number(/ (\d+)\/(\d+)/.exec(headerBefore)?.[1] ?? '0')
    const totalPages = Number(/ (\d+)\/(\d+)/.exec(headerBefore)?.[2] ?? '0')
    expect(totalPages).toBeGreaterThan(1)
    expect(counterBefore).toBe(totalPages)

    // scroll up shows an older page
    await scrollUp(bridge)
    await waitFor(() => bridge.content.startsWith(`Live · 일반 대화 [TTS OFF] ${totalPages - 1}/${totalPages}`), 2000, 'older page')
    expectScreenFits(bridge.content)
    await scrollDown(bridge)
    await waitFor(() => bridge.content.startsWith(`Live · 일반 대화 [TTS OFF] ${totalPages}/${totalPages}`), 2000, 'latest page')

    // tap → record
    await click(bridge)
    await waitFor(() => controller.getStatus().screen === 'live_recording' && bridge.content.includes('지금 말씀하세요'), 3000, 'live recording')
    expectScreenFits(bridge.content)
    expect(bridge.audioControlCalls.at(-1)).toEqual({ isOpen: true, source: 'glasses' }) // AudioInputSource.Glasses

    emitPcm(bridge, 1)
    // tap again → send
    await click(bridge)
    await waitFor(
      () => controller.getStatus().screen === 'live' && bridge.content.includes('백곰') && bridge.content.includes('오늘은 맑고 추워요.'),
      6000,
      'chat reply',
    )
    expectScreenFits(bridge.content)
    expect(bridge.content).toContain('[나] 오늘 날씨 어때?')
    expect(bridge.audioControlCalls.at(-1)?.isOpen).toBe(false)

    const state = await serverJson(server.base, '/suite/live/state')
    const last = state.messages.slice(-2)
    expect(last.map((m: any) => m.role)).toEqual(['user', 'assistant'])
    expect(last[0].text).toBe('오늘 날씨 어때?')
    expect(last[1].text).toBe('오늘은 맑고 추워요.')
    expect(last[1].mode).toBe('chat')

    // long press toggles phone TTS (server + header)
    await longPress(bridge)
    await waitFor(() => controller.getStatus().ttsEnabled === true && bridge.content.includes('TTS ON'), 3000, 'tts on')
    expect((await serverJson(server.base, '/suite/live/state')).settings.ttsEnabled).toBe(true)
    expectScreenFits(bridge.content)
    await longPress(bridge)
    await waitFor(() => controller.getStatus().ttsEnabled === false && bridge.content.includes('TTS OFF'), 3000, 'tts off')

    // double tap → back to menu
    await doubleClick(bridge)
    await waitFor(() => controller.getStatus().screen === 'menu', 2000, 'back to menu')
  })

  it('Live translation (한↔영): menu item 2, tap-to-talk returns translation with 통역 label', async () => {
    const server = await startServer()
    cleanups.push(server.close)
    const { bridge, controller } = makeController(server.base)
    await controller.start()
    await waitFor(() => controller.getStatus().screen === 'menu', 5000, 'menu')

    await scrollDown(bridge)
    await waitFor(() => controller.getStatus().menuIndex === 1, 2000, 'menu 2')
    await click(bridge)
    await waitFor(() => controller.getStatus().screen === 'live' && controller.getStatus().liveMode === 'translate', 3000, 'translate live')
    await waitFor(() => bridge.content.includes('Live · 한↔영 통역'), 2000, 'translate header')

    await click(bridge)
    await waitFor(() => controller.getStatus().screen === 'live_recording', 3000, 'recording')
    emitPcm(bridge, 1)
    await click(bridge)
    await waitFor(
      () => controller.getStatus().screen === 'live' && bridge.content.includes('Please call a taxi.') && bridge.content.includes('택시를 불러 주세요.'),
      6000,
      'translation reply',
    )
    expectScreenFits(bridge.content)
    expect(bridge.content).toContain('[말함] 택시를 불러 주세요.')
    expect(bridge.content).toContain('[통역] Please call a taxi.')

    const state = await serverJson(server.base, '/suite/live/state')
    const last = state.messages.slice(-2)
    expect(last[0].mode).toBe('translate')
    expect(last[0].text).toBe('택시를 불러 주세요.')
    expect(last[1].text).toBe('Please call a taxi.')
    expect(last[1].lang).toBe('en')
    expect(last[1].speak).toBe(true)

    // double tap in live → menu; double tap in live_recording cancels without sending
    await click(bridge)
    await waitFor(() => controller.getStatus().screen === 'live_recording', 3000, 'recording again')
    await doubleClick(bridge)
    await waitFor(() => controller.getStatus().screen === 'live', 2000, 'cancelled recording')
    expect(bridge.audioControlCalls.at(-1)?.isOpen).toBe(false)
    expect((await serverJson(server.base, '/suite/live/state')).messages.length).toBe(2)

    await doubleClick(bridge)
    await waitFor(() => controller.getStatus().screen === 'menu', 2000, 'menu again')
  })

  it('meeting recording: tap start, bookmark, pause/resume, confirm, save via 30 s chunks', async () => {
    const server = await startServer()
    cleanups.push(server.close)
    const clock = { v: 1_000_000 }
    const { bridge, controller } = makeController(server.base, { now: () => clock.v })
    await controller.start()
    await waitFor(() => controller.getStatus().screen === 'menu', 5000, 'menu')

    // menu item 3 → 회의록 녹음
    await scrollDown(bridge)
    await scrollDown(bridge)
    await waitFor(() => controller.getStatus().menuIndex === 2, 2000, 'menu 3')
    await click(bridge)
    await waitFor(() => controller.getStatus().screen === 'meeting' && bridge.content.includes('탭: 새 녹음 시작'), 2000, 'meeting start screen')
    expectScreenFits(bridge.content)

    // tap → start recording (stream/start)
    await click(bridge)
    await waitFor(() => controller.getStatus().screen === 'meeting_recording', 4000, 'meeting recording')
    await waitFor(() => bridge.content.includes('회의 녹음 중 00:00'), 2000, 'recording header')
    expectScreenFits(bridge.content)
    expect(bridge.audioControlCalls.at(-1)?.isOpen).toBe(true)

    const list = await serverJson(server.base, '/suite/meetings')
    expect(list.count).toBe(1)
    const id = list.meetings[0].id
    expect(list.meetings[0].status).toBe('recording')

    // 10 s pass → tap = bookmark ★ at 00:10
    clock.v += 10_000
    emitPcm(bridge, 10)
    await click(bridge)
    await waitFor(
      () => controller.getStatus().bookmarks === 1 && bridge.content.includes('★ 북마크 00:10 (1개)'),
      2000,
      'bookmark flash',
    )
    expectScreenFits(bridge.content)

    // 25 more seconds (35 s total): the pending PCM crosses 30 s → one chunk flushed to the server
    clock.v += 25_000
    emitPcm(bridge, 25)
    // poll the server until the 30 s chunk is stored
    const start = Date.now()
    let bytes = 0
    while (Date.now() - start < 4000) {
      const all = await serverJson(server.base, '/suite/meetings')
      void all
      const detail = await serverJson(server.base, `/suite/meetings/${id}`)
      bytes = detail.meeting.audioBytes || 0
      if (bytes >= 30 * 32000) break
      await new Promise((r) => setTimeout(r, 30))
    }
    expect(bytes).toBe(30 * 32000)

    // long press → pause (flushes the remaining 5 s chunk and stops the mic)
    await longPress(bridge)
    await waitFor(() => controller.getStatus().screen === 'meeting_paused' && bridge.content.includes('회의 일시정지 00:35'), 3000, 'paused')
    expectScreenFits(bridge.content)
    expect(bridge.audioControlCalls.at(-1)?.isOpen).toBe(false)
    expect(bridge.content).toContain('길게: 녹음 재개')

    // 100 s pass while paused (must NOT count toward duration)
    clock.v += 100_000
    // long press → resume
    await longPress(bridge)
    await waitFor(() => controller.getStatus().screen === 'meeting_recording', 3000, 'resumed')
    expect(bridge.audioControlCalls.at(-1)?.isOpen).toBe(true)

    // 5 more seconds (total 40 s)
    clock.v += 5_000
    emitPcm(bridge, 5)

    // double tap → confirm screen (recording still going)
    await doubleClick(bridge)
    await waitFor(() => controller.getStatus().screen === 'meeting_confirm' && bridge.content.includes('녹음 종료할까요?'), 2000, 'confirm screen')
    expectScreenFits(bridge.content)
    expect(bridge.content).toContain('길게: 저장하고 종료')
    expect(bridge.content).toContain('★ 북마크 1개 · 00:40')

    // double tap on confirm → cancel and keep recording
    await doubleClick(bridge)
    await waitFor(() => controller.getStatus().screen === 'meeting_recording', 2000, 'confirm cancelled')
    // another double tap → confirm, long press → save & finish
    await doubleClick(bridge)
    await waitFor(() => controller.getStatus().screen === 'meeting_confirm', 2000, 'confirm again')
    await longPress(bridge)
    await waitFor(() => controller.getStatus().screen === 'meeting_saved', 5000, 'saved screen')

    // wait for the saved-meeting poller to pick up the AI summary
    await waitFor(() => controller.getStatus().savedStatus === 'done' && bridge.content.includes('회의록 완료'), 6000, 'summary done')
    await waitFor(() => bridge.content.includes('주간 운영 회의') && bridge.content.includes('출시 일정과 사진 전달 담당을 확정했다.'), 2000, 'summary text')
    expectScreenFits(bridge.content)
    expect(controller.getStatus().savedMeetingId).toBe(id)

    // verify the stored meeting on the server
    const detail = (await serverJson(server.base, `/suite/meetings/${id}`)).meeting
    expect(detail.status).toBe('done')
    expect(detail.title).toBe('주간 운영 회의')
    expect(Math.abs(detail.durationSec - 40)).toBeLessThan(0.2)
    expect(detail.bookmarkCount).toBe(1)
    expect(detail.bookmarks[0].sec).toBeCloseTo(10, 1)
    expect(detail.mimeType).toBe('audio/wav')
    expect(detail.audioBytes).toBe(44 + 40 * 32000)
    expect(detail.utterances.length).toBe(2)

    // tap on saved screen → menu (stops polling)
    await click(bridge)
    await waitFor(() => controller.getStatus().screen === 'menu', 2000, 'menu from saved')
  })

  it('discards a recording of 5 seconds or less and cancels the stream', async () => {
    const server = await startServer()
    cleanups.push(server.close)
    const clock = { v: 2_000_000 }
    const { bridge, controller } = makeController(server.base, { now: () => clock.v })
    await controller.start()
    await waitFor(() => controller.getStatus().screen === 'menu', 5000, 'menu')
    await scrollDown(bridge)
    await scrollDown(bridge)
    await waitFor(() => controller.getStatus().menuIndex === 2, 2000, 'menu 3')
    await click(bridge)
    await waitFor(() => controller.getStatus().screen === 'meeting', 2000, 'meeting')
    await click(bridge)
    await waitFor(() => controller.getStatus().screen === 'meeting_recording', 4000, 'recording')
    expect((await serverJson(server.base, '/suite/meetings')).count).toBe(1)

    clock.v += 5_000 // exactly 5 s → discarded (5초 이하)
    emitPcm(bridge, 5)
    await doubleClick(bridge)
    await waitFor(() => controller.getStatus().screen === 'meeting_confirm', 2000, 'confirm')
    await longPress(bridge)
    await waitFor(() => controller.getStatus().screen === 'meeting_discarded', 3000, 'discarded screen')
    expectScreenFits(bridge.content)
    expect(bridge.content).toContain('5초 이하 녹음은')
    expect(bridge.content).toContain('저장하지 않았어요')

    const start = Date.now()
    while (Date.now() - start < 3000) {
      const l = await serverJson(server.base, '/suite/meetings')
      if (l.count === 0) break
      await new Promise((r) => setTimeout(r, 30))
    }
    expect((await serverJson(server.base, '/suite/meetings')).count).toBe(0)
    expect(bridge.audioControlCalls.at(-1)?.isOpen).toBe(false)

    // tap → back to the meeting start screen; double tap → menu
    await click(bridge)
    await waitFor(() => controller.getStatus().screen === 'meeting', 2000, 'meeting again')
    await doubleClick(bridge)
    await waitFor(() => controller.getStatus().screen === 'menu', 2000, 'menu from meeting')
  })

  it('FOREGROUND_EXIT aborts an in-progress meeting stream without leaving it on the server', async () => {
    const server = await startServer()
    cleanups.push(server.close)
    const { bridge, controller } = makeController(server.base)
    await controller.start()
    await waitFor(() => controller.getStatus().screen === 'menu', 5000, 'menu')
    await scrollDown(bridge)
    await scrollDown(bridge)
    await waitFor(() => controller.getStatus().menuIndex === 2, 2000, 'menu 3')
    await click(bridge)
    await waitFor(() => controller.getStatus().screen === 'meeting', 2000, 'meeting')
    await click(bridge)
    await waitFor(() => controller.getStatus().screen === 'meeting_recording', 4000, 'recording')
    expect((await serverJson(server.base, '/suite/meetings')).count).toBe(1)

    bridge.emit({ sysEvent: { eventType: OsEventTypeList.FOREGROUND_EXIT_EVENT } })
    const start = Date.now()
    while (Date.now() - start < 3000) {
      if ((await serverJson(server.base, '/suite/meetings')).count === 0) break
      await new Promise((r) => setTimeout(r, 30))
    }
    expect((await serverJson(server.base, '/suite/meetings')).count).toBe(0)
    expect(bridge.audioControlCalls.at(-1)?.isOpen).toBe(false)
    expect(controller.getStatus().recording).toBe(false)
  })

  it('setup screen when settings are incomplete; applySettings moves to the menu', async () => {
    const server = await startServer()
    cleanups.push(server.close)
    const { bridge, controller } = makeController(server.base, { settings: { serverUrl: '', accessKey: '' } })
    await controller.start()
    await waitFor(() => controller.getStatus().screen === 'setup', 2000, 'setup')
    expectScreenFits(bridge.content)

    await controller.applySettings({ serverUrl: server.base, accessKey: ACCESS_KEY })
    await waitFor(() => controller.getStatus().screen === 'menu', 4000, 'menu after settings')
    expectScreenFits(bridge.content)
  })
})
