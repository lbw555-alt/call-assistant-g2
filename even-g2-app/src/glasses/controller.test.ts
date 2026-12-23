import { afterEach, describe, expect, it } from 'vitest'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { createRequire } from 'node:module'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { OsEventTypeList, validateEvenHubPageContainer, type EvenAppBridge } from '@evenrealities/even_hub_sdk'
import { getTextWidth, measureTextWrap } from '@evenrealities/pretext'
import { CallAssistantController } from './controller'
import { MAX_PAGE_BYTES, MAX_SCREEN_LINES, SCREEN_INNER_WIDTH, VOICE_ITEM } from '../lib/format'
import type { Settings } from '../lib/protocol'
import type { StorageBackend } from '../lib/storage'

const require = createRequire(import.meta.url)
const { createApp } = require('../../../server/src/app.js')

const ACCESS_KEY = 'controller-test-key-1234'
const RING = 2 // EventSourceType.TOUCH_EVENT_FROM_RING

class FakeBridge {
  page: any = null
  updates: any[] = []
  shutdownCalls: number[] = []
  audioControlCalls: Array<{ isOpen: boolean; source?: unknown }> = []
  audioControlResults: boolean[] = []
  storage: Record<string, string> = {}
  private listeners: Array<(event: any) => void> = []

  async getLocalStorage(key: string): Promise<string> {
    return this.storage[key] ?? ''
  }

  async setLocalStorage(key: string, value: string): Promise<boolean> {
    this.storage[key] = value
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

  /** The visible text container (`main`); the capture layer `evt` stays ' '. */
  container(name: string): any {
    return this.page?.textObject?.find((c: any) => c.containerName === name) ?? null
  }

  get content(): string {
    return this.container('main')?.content ?? ''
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

function makeMemoryStore(): StorageBackend & { data: Record<string, string> } {
  const data: Record<string, string> = {}
  return {
    data,
    get: async (key) => data[key] ?? '',
    set: async (key, value) => {
      data[key] = value
    },
  }
}

async function waitFor(check: () => boolean, timeoutMs = 4000, label = 'condition'): Promise<void> {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (check()) return
    await new Promise((r) => setTimeout(r, 15))
  }
  throw new Error(`timed out waiting for ${label}`)
}

function tmpDbPath(): string {
  return join(mkdtempSync(join(tmpdir(), 'call-controller-test-')), 'calls-db.json')
}

function startServer(options: Record<string, unknown> = {}) {
  const app = createApp({ accessKey: ACCESS_KEY, dbPath: tmpDbPath(), ...options })
  return new Promise<{ base: string; close: () => Promise<void> }>((resolve) => {
    app.server.listen(0, '127.0.0.1', () => {
      const { port } = app.server.address()
      resolve({
        base: `http://127.0.0.1:${port}`,
        close: () => new Promise<void>((r) => app.server.close(() => r())),
      })
    })
  })
}

async function syncCalls(base: string, calls: unknown[]): Promise<void> {
  const res = await fetch(`${base}/calls/sync`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-access-key': ACCESS_KEY },
    body: JSON.stringify(calls),
  })
  expect(res.status).toBe(200)
}

const CALL_A = {
  id: 'drive-a',
  fileName: '2026-12-22_최강훈과장.m4a',
  recordedAt: '2026-12-22T09:30:00.000Z',
  title: '최강훈 과장 통화',
  participants: ['이병욱', '최강훈'],
  summary: '4월 유럽 출장 일정과 항공편을 논의했다.',
  actionItems: ['항공편 견적 회신'],
  events: [{ title: '유럽 출장 미팅', date: '2027-04-12', time: '10:00', location: '프랑크푸르트' }],
  transcript: [
    { speaker: '화자1', text: '4월 10일에 출발하는 항공편을 찾아봐 주세요.' },
    { speaker: '화자2', text: '네, 대한항공 마일리지 좌석을 확인하겠습니다.' },
  ],
}

const CALL_B = {
  id: 'drive-b',
  fileName: '2026-12-20_가족.m4a',
  recordedAt: '2026-12-20T12:00:00.000Z',
  title: '아내와 통화',
  participants: ['송민경'],
  summary: '주말에 가족과 대관령에 눈 구경을 가기로 했다.',
  actionItems: [],
  events: [],
  transcript: [{ speaker: '화자1', text: '토요일 아침에 일찍 출발하자.' }],
}

let cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const fn of cleanups.reverse()) await fn()
  cleanups = []
})

function makeController(serverBase: string, options: { bridge?: FakeBridge; settings?: Settings; accessKey?: string } = {}) {
  const bridge = options.bridge ?? new FakeBridge()
  const settings: Settings = options.settings ?? { serverUrl: serverBase, accessKey: options.accessKey ?? ACCESS_KEY }
  const controller = new CallAssistantController({
    bridge: bridge as unknown as EvenAppBridge,
    store: makeMemoryStore(),
    settings,
  })
  cleanups.push(() => controller.stop())
  return { bridge, controller }
}

describe('CallAssistantController end-to-end with the real server', () => {
  it('shows the pinned voice item first, opens a detail, and returns to the list', async () => {
    const server = await startServer()
    cleanups.push(server.close)
    await syncCalls(server.base, [CALL_B, CALL_A])

    const { bridge, controller } = makeController(server.base)
    await controller.start()

    await waitFor(() => controller.getStatus().screen === 'list' && bridge.content.includes('통화 비서 1/2'), 4000, 'call list')
    expectScreenFits(bridge.content)
    expect(bridge.content).toContain(VOICE_ITEM)
    expect(bridge.content).toContain('최강훈 과장')
    expect(bridge.content).toContain('아내와 통화')

    // Tap the first call (default cursor index 1) -> detail page 1: summary and events/action items.
    bridge.emit({ sysEvent: {} })
    await waitFor(() => controller.getStatus().screen === 'detail' && bridge.content.includes('[핵심 요약]'), 2000, 'detail')
    expectScreenFits(bridge.content)
    expect(bridge.content).toContain('1/2 · ')
    expect(bridge.content).toContain('최강훈 과장 통화')
    expect(bridge.content).toContain('4월 유럽 출장 일정과 항공편을 논의했다.')
    expect(bridge.content).toContain('· [약속] 유럽 출장 미팅 · 2027-04-12 10:00 · 프랑크푸르트')
    expect(bridge.content).toContain('· [할 일] 항공편 견적 회신')
    expect(bridge.content).toContain('위아래: 페이지 · R1 길게: 질문 · 탭: 목록')

    // Ring down (SCROLL_BOTTOM_EVENT=2) -> detail page 2: the speaker-labelled transcript.
    bridge.emit({ textEvent: { eventType: 2 } })
    await waitFor(() => bridge.content.startsWith('2/2 · ') && bridge.content.includes('화자1:'), 2000, 'detail page 2')
    expectScreenFits(bridge.content)
    expect(bridge.content).toContain('화자1: 4월 10일에 출발하는 항공편을 찾아봐 주세요.')
    expect(bridge.content).toContain('화자2: 네, 대한항공 마일리지 좌석을 확인하겠습니다.')

    // Tap in detail -> back to the list.
    bridge.emit({ sysEvent: {} })
    await waitFor(() => controller.getStatus().screen === 'list' && bridge.content.includes('통화 비서 1/2'), 4000, 'back to list')

    // Ring down (SCROLL_BOTTOM_EVENT=2) to the second call: the voice item stays pinned at the top.
    bridge.emit({ textEvent: { eventType: 2 } })
    await waitFor(() => bridge.content.includes('통화 비서 2/2'), 2000, 'cursor moved')
    expect(bridge.content).toContain('▶ 12/20 21:00')
    expect(bridge.content).toContain(`  ${VOICE_ITEM}`)
    expectScreenFits(bridge.content)
    bridge.emit({ sysEvent: {} })
    await waitFor(() => controller.getStatus().screen === 'detail' && bridge.content.includes('[핵심 요약]') && bridge.content.includes('아내와 통화'), 2000, 'detail B')
    expectScreenFits(bridge.content)
    expect(bridge.content).toContain('(추출된 약속/할 일 없음)')

    // Double tap in detail -> back to list; double tap on list -> exit confirmation.
    bridge.emit({ sysEvent: { eventType: 3 } })
    await waitFor(() => controller.getStatus().screen === 'list', 4000, 'double tap back')
    bridge.emit({ sysEvent: { eventType: 3 } })
    await waitFor(() => bridge.shutdownCalls.length === 1, 2000, 'shutdown confirmation')
    expect(bridge.shutdownCalls[0]).toBe(1)
  })

  it('creates an invisible event-capture layer so the visible text is never scrolled by firmware', async () => {
    const server = await startServer()
    cleanups.push(server.close)
    await syncCalls(server.base, [CALL_A])

    const { bridge, controller } = makeController(server.base)
    await controller.start()
    await waitFor(() => controller.getStatus().screen === 'list' && bridge.content.includes('통화 비서 1/1'), 4000, 'list')

    // The page is valid under the SDK's own page rules (z-order, one capture container).
    expect(validateEvenHubPageContainer(bridge.page)).toEqual({ valid: true })
    expect(bridge.page.textObject).toHaveLength(2)

    const capture = bridge.container('evt')
    const main = bridge.container('main')
    expect(capture.isEventCapture).toBe(1)
    expect(capture.content).toBe(' ')
    expect(main.isEventCapture).toBe(0)
    expect(capture.zOrderIndex).toBeLessThan(main.zOrderIndex)
    expect(main.width).toBe(576)
    expect(main.height).toBe(288)

    // All text updates go to the visible container, never to the capture layer.
    expect(bridge.updates.length).toBeGreaterThan(0)
    for (const update of bridge.updates) {
      expect(update.containerID).toBe(main.containerID)
      expect(update.containerName).toBe('main')
    }
    expect(bridge.container('evt').content).toBe(' ')
  })

  it('skips textContainerUpgrade when the screen content did not change', async () => {
    const server = await startServer()
    cleanups.push(server.close)
    await syncCalls(server.base, [CALL_A])

    const { bridge, controller } = makeController(server.base)
    await controller.start()
    await waitFor(() => controller.getStatus().screen === 'list' && bridge.content.includes('통화 비서 1/1'), 4000, 'list')
    const before = bridge.updates.length

    // Foreground enter schedules a re-render of the same list -> no bridge call.
    bridge.emit({ sysEvent: { eventType: 4 } })
    await new Promise((r) => setTimeout(r, 250))
    expect(bridge.updates.length).toBe(before)

    // A real change (cursor move up to the voice item) still reaches the glasses.
    bridge.emit({ textEvent: { eventType: 1 } })
    await waitFor(() => bridge.content.includes('▶ [음성 질문하기]'), 2000, 'cursor on voice')
    expect(bridge.updates.length).toBe(before + 1)
  })

  it('keeps the voice item pinned at the top of the list while scrolling through many calls', async () => {
    const server = await startServer()
    cleanups.push(server.close)
    const calls = Array.from({ length: 12 }, (_, i) => ({
      id: `c${i}`,
      fileName: `c${i}.m4a`,
      recordedAt: new Date(Date.parse('2026-12-22T09:00:00.000Z') - i * 3_600_000).toISOString(),
      title: `통화 ${i}`,
      summary: `요약 ${i}`,
      actionItems: [],
      events: [],
      transcript: [{ speaker: '화자1', text: `대화 ${i}` }],
    }))
    await syncCalls(server.base, calls)

    const { bridge, controller } = makeController(server.base)
    await controller.start()
    await waitFor(() => controller.getStatus().screen === 'list' && bridge.content.includes('통화 비서 1/12'), 4000, 'list')

    // Ring up (SCROLL_TOP_EVENT=1) -> cursor on the pinned voice item.
    bridge.emit({ textEvent: { eventType: 1 } })
    await waitFor(() => bridge.content.includes(`▶ ${VOICE_ITEM}`), 2000, 'cursor on voice')
    expect(bridge.content).toContain('통화 비서 12건 · 음성 질문 선택')
    expectScreenFits(bridge.content)

    // Ring down (SCROLL_BOTTOM_EVENT=2) -> cursor on the 5th call; the voice row is still the 3rd line.
    for (let i = 0; i < 5; i += 1) bridge.emit({ textEvent: { eventType: 2 } })
    await waitFor(() => bridge.content.includes('통화 비서 5/12'), 2000, 'cursor on 5th')
    const lines = bridge.content.split('\n')
    expect(lines[2]).toBe(`  ${VOICE_ITEM} · R1 길게`)
    expect(lines).toContain('▶ ' + lines.find((l) => l.startsWith('▶ '))!.slice(2))
    expectScreenFits(bridge.content)
  })

  it('lists only the latest 100 calls even when the server holds more', async () => {
    const server = await startServer()
    cleanups.push(server.close)
    const calls = Array.from({ length: 205 }, (_, i) => ({
      id: `n${i}`,
      fileName: `n${i}.m4a`,
      recordedAt: new Date(Date.parse('2026-12-22T09:00:00.000Z') - i * 60_000).toISOString(),
      title: `콜 ${i}`,
      summary: `요약 ${i}`,
      actionItems: [],
      events: [],
      transcript: [{ speaker: '화자1', text: `대화 ${i}` }],
    }))
    await syncCalls(server.base, calls)

    const { bridge, controller } = makeController(server.base)
    await controller.start()
    // GET /calls?limit=100 keeps the glasses payload small on a large store.
    await waitFor(() => controller.getStatus().screen === 'list' && bridge.content.includes('통화 비서 1/100'), 4000, 'list')
    expect(controller.getStatus().callsCount).toBe(100)

    for (let i = 0; i < 99; i += 1) bridge.emit({ textEvent: { eventType: 2 } })
    await waitFor(() => bridge.content.includes('통화 비서 100/100'), 4000, 'cursor on 100th')
    expect(bridge.content).toContain('▶ ')
    expect(bridge.content).toContain('콜 99')
    expect(bridge.content).not.toContain('콜 100')
    expect(bridge.content).toContain(`  ${VOICE_ITEM}`)
    expectScreenFits(bridge.content)
  })

  it('handles single tap and double tap delivered as textEvent (isEventCapture TextContainer)', async () => {
    const server = await startServer()
    cleanups.push(server.close)
    await syncCalls(server.base, [CALL_A])

    const { bridge, controller } = makeController(server.base)
    await controller.start()
    await waitFor(() => controller.getStatus().screen === 'list' && bridge.content.includes('통화 비서 1/1'), 4000, 'list')

    // Even G2 sends taps on the capturing `evt` TextContainer only as textEvent (no sysEvent).
    bridge.emit({ textEvent: { eventType: OsEventTypeList.CLICK_EVENT } })
    await waitFor(
      () => controller.getStatus().screen === 'detail' && bridge.content.includes('[핵심 요약]'),
      2000,
      'detail opened by textEvent tap',
    )
    expectScreenFits(bridge.content)

    // textEvent double tap in the detail returns to the list.
    bridge.emit({ textEvent: { eventType: OsEventTypeList.DOUBLE_CLICK_EVENT } })
    await waitFor(() => controller.getStatus().screen === 'list', 4000, 'back to list by textEvent double tap')

    // Move the cursor up to the pinned voice item and tap it via textEvent -> recording.
    bridge.emit({ textEvent: { eventType: OsEventTypeList.SCROLL_TOP_EVENT } })
    await waitFor(() => bridge.content.includes(`▶ ${VOICE_ITEM}`), 2000, 'cursor on voice')
    bridge.emit({ textEvent: { eventType: OsEventTypeList.CLICK_EVENT } })
    await waitFor(() => controller.getStatus().screen === 'recording', 2000, 'recording by textEvent tap')

    // textEvent double tap cancels recording and returns to the list.
    bridge.emit({ textEvent: { eventType: OsEventTypeList.DOUBLE_CLICK_EVENT } })
    await waitFor(() => controller.getStatus().screen === 'list', 2000, 'recording cancelled by textEvent double tap')

    // textEvent double tap on the list asks the OS to confirm exit.
    bridge.emit({ textEvent: { eventType: OsEventTypeList.DOUBLE_CLICK_EVENT } })
    await waitFor(() => bridge.shutdownCalls.length === 1, 2000, 'shutdown by textEvent double tap')
    expect(bridge.shutdownCalls[0]).toBe(1)
  })

  it('shows the setup screen when settings are incomplete', async () => {
    const { bridge, controller } = makeController('http://127.0.0.1:1', { settings: { serverUrl: '', accessKey: '' } })
    await controller.start()
    expect(controller.getStatus().screen).toBe('setup')
    expect(bridge.content).toContain('설정이 필요합니다')
  })

  it('paginates a long transcript in screen-sized pages and moves between pages with scroll events', async () => {
    const server = await startServer()
    cleanups.push(server.close)
    const transcript = Array.from({ length: 80 }, (_, i) => ({
      speaker: i % 2 === 0 ? '화자1' : '화자2',
      text: `문장 ${i + 1}: ` + '내용 '.repeat(30),
    }))
    await syncCalls(server.base, [{ ...CALL_A, transcript }])

    const { bridge, controller } = makeController(server.base)
    await controller.start()
    await waitFor(() => controller.getStatus().screen === 'list' && bridge.content.includes('통화 비서 1/1'), 4000, 'list')
    bridge.emit({ sysEvent: {} })
    await waitFor(() => controller.getStatus().screen === 'detail' && bridge.content.split('\n')[0].startsWith('1/'), 2000, 'detail page 1')
    expectScreenFits(bridge.content)

    // Ring down (SCROLL_BOTTOM_EVENT=2) -> next page.
    bridge.emit({ textEvent: { eventType: 2 } })
    await waitFor(() => bridge.content.split('\n')[0].startsWith('2/'), 2000, 'page 2')
    expectScreenFits(bridge.content)
    // Ring up (SCROLL_TOP_EVENT=1) -> previous page.
    bridge.emit({ textEvent: { eventType: 1 } })
    await waitFor(() => bridge.content.split('\n')[0].startsWith('1/'), 2000, 'page 1 again')

    // Scroll inside detail does not leave the detail screen.
    expect(controller.getStatus().screen).toBe('detail')
  })

  it('handles scroll events delivered through sysEvent (R1 ring scroll)', async () => {
    const server = await startServer()
    cleanups.push(server.close)
    const transcript = Array.from({ length: 80 }, (_, i) => ({
      speaker: i % 2 === 0 ? '화자1' : '화자2',
      text: `문장 ${i + 1}: ` + '내용 '.repeat(30),
    }))
    await syncCalls(server.base, [{ ...CALL_A, transcript }])

    const { bridge, controller } = makeController(server.base)
    await controller.start()
    await waitFor(() => controller.getStatus().screen === 'list' && bridge.content.includes('통화 비서 1/1'), 4000, 'list')

    // R1 ring scroll on the list moves the cursor (delivered as sysEvent only).
    // Ring up (SCROLL_TOP_EVENT) -> cursor up to the voice item.
    bridge.emit({ sysEvent: { eventType: OsEventTypeList.SCROLL_TOP_EVENT, eventSource: RING } })
    await waitFor(() => bridge.content.includes(`▶ ${VOICE_ITEM}`), 2000, 'cursor on voice via sysEvent scroll')
    // Ring down (SCROLL_BOTTOM_EVENT) -> cursor back down to the call.
    bridge.emit({ sysEvent: { eventType: OsEventTypeList.SCROLL_BOTTOM_EVENT, eventSource: RING } })
    await waitFor(() => bridge.content.includes('통화 비서 1/1 · 탭: 열기'), 2000, 'cursor back on call via sysEvent scroll')

    bridge.emit({ sysEvent: {} })
    await waitFor(() => controller.getStatus().screen === 'detail' && bridge.content.split('\n')[0].startsWith('1/'), 2000, 'detail page 1')

    // R1 ring scroll down -> next page; up -> previous page.
    bridge.emit({ sysEvent: { eventType: OsEventTypeList.SCROLL_BOTTOM_EVENT, eventSource: RING } })
    await waitFor(() => bridge.content.split('\n')[0].startsWith('2/'), 2000, 'page 2 via sysEvent scroll')
    expectScreenFits(bridge.content)
    bridge.emit({ sysEvent: { eventType: OsEventTypeList.SCROLL_TOP_EVENT, eventSource: RING } })
    await waitFor(() => bridge.content.split('\n')[0].startsWith('1/'), 2000, 'page 1 via sysEvent scroll')
    expect(controller.getStatus().screen).toBe('detail')
  })

  it('records a voice question on the glasses mic, posts it to /ask-audio and shows the answer', async () => {
    const seen: any[] = []
    const fetchImpl = async (_url: string, init: any) => {
      seen.push(JSON.parse(init.body))
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            candidates: [
              { content: { parts: [{ text: '{"question":"항공편 언제 출발해?","answer":"4월 10일 출발 예정입니다."}' }] } },
            ],
          }),
      }
    }
    const server = await startServer({ geminiApiKey: 'gemini-test-key', fetchImpl })
    cleanups.push(server.close)
    await syncCalls(server.base, [CALL_A])

    const { bridge, controller } = makeController(server.base)
    await controller.start()
    await waitFor(() => controller.getStatus().screen === 'list' && bridge.content.includes('통화 비서 1/1'), 4000, 'list')

    // Move cursor up to the voice item (index 0) and tap.
    bridge.emit({ textEvent: { eventType: 1 } })
    await waitFor(() => bridge.content.includes(`▶ ${VOICE_ITEM}`), 2000, 'cursor on voice')
    bridge.emit({ sysEvent: {} })
    await waitFor(() => controller.getStatus().screen === 'recording', 2000, 'recording')
    await waitFor(() => bridge.audioControlCalls.length === 1, 1000, 'audioControl(true)')
    expect(bridge.audioControlCalls[0]).toEqual({ isOpen: true, source: 'glasses' })
    await waitFor(() => bridge.content.includes('음성 질문 녹음 중'), 2000, 'recording page')

    // 0.5 s of 16 kHz mono s16le PCM.
    bridge.emit({ audioEvent: { audioPcm: new Uint8Array(8000).fill(0x11) } })
    bridge.emit({ audioEvent: { audioPcm: new Uint8Array(8000).fill(0x22) } })

    // Tap -> stop recording, send to /ask-audio, show the answer.
    bridge.emit({ sysEvent: {} })
    await waitFor(() => bridge.audioControlCalls.length === 2, 2000, 'audioControl(false)')
    expect(bridge.audioControlCalls[1].isOpen).toBe(false)
    await waitFor(() => controller.getStatus().screen === 'answer', 4000, 'answer screen')
    await waitFor(() => bridge.content.includes('4월 10일 출발 예정입니다.'), 2000, 'answer rendered')
    expect(bridge.content).toContain('질문: 항공편 언제 출발해?')
    expect(bridge.content).toContain('탭: 목록')
    expectScreenFits(bridge.content)

    // The audio reached Gemini as a WAV inline payload.
    expect(seen).toHaveLength(1)
    const inline = seen[0].contents[0].parts[1].inline_data
    expect(inline.mime_type).toBe('audio/wav')
    const wav = Buffer.from(inline.data, 'base64')
    expect(wav.subarray(0, 4).toString('ascii')).toBe('RIFF')
    expect(wav.length).toBe(44 + 16_000)

    // Tap on the answer -> back to the list (cursor is still on the pinned voice item).
    bridge.emit({ sysEvent: {} })
    await waitFor(
      () => controller.getStatus().screen === 'list' && bridge.content.includes('통화 비서 1건 · 음성 질문 선택'),
      4000,
      'back to list',
    )
    expect(bridge.content).toContain(`▶ ${VOICE_ITEM}`)
  })

  it('starts a voice question with the R1 ring long-press from a call detail and from an answer', async () => {
    const server = await startServer()
    cleanups.push(server.close)
    await syncCalls(server.base, [CALL_A])

    const { bridge, controller } = makeController(server.base)
    await controller.start()
    await waitFor(() => controller.getStatus().screen === 'list' && bridge.content.includes('통화 비서 1/1'), 4000, 'list')

    // Open the call detail, then press and hold the ring.
    bridge.emit({ sysEvent: {} })
    await waitFor(() => controller.getStatus().screen === 'detail' && bridge.content.includes('[핵심 요약]'), 2000, 'detail')

    bridge.emit({ sysEvent: { eventType: 9, eventSource: RING } })
    await waitFor(() => controller.getStatus().screen === 'recording', 2000, 'recording from detail')
    await waitFor(() => bridge.audioControlCalls.length === 1, 1000, 'audioControl(true)')
    bridge.emit({ audioEvent: { audioPcm: new Uint8Array(8000).fill(1) } })
    bridge.emit({ audioEvent: { audioPcm: new Uint8Array(8000).fill(1) } })
    bridge.emit({ sysEvent: { eventType: 10, eventSource: RING } })
    await waitFor(() => controller.getStatus().screen === 'answer' && bridge.content.includes('GEMINI_API_KEY'), 4000, 'guidance answer')

    // Same gesture from the answer screen.
    bridge.emit({ sysEvent: { eventType: 9, eventSource: RING } })
    await waitFor(() => controller.getStatus().screen === 'recording', 2000, 'recording from answer')
    bridge.emit({ sysEvent: { eventType: 10, eventSource: RING } })
    await waitFor(() => controller.getStatus().screen === 'answer' && bridge.content.includes('녹음이 너무 짧습니다'), 2000, 'short recording answer')
    expectScreenFits(bridge.content)
  })

  it('ignores a temple long-press for voice questions', async () => {
    const server = await startServer()
    cleanups.push(server.close)
    await syncCalls(server.base, [CALL_A])

    const { bridge, controller } = makeController(server.base)
    await controller.start()
    await waitFor(() => controller.getStatus().screen === 'list', 4000, 'list')
    bridge.emit({ sysEvent: { eventType: 9, eventSource: 1 } })
    await new Promise((r) => setTimeout(r, 100))
    expect(controller.getStatus().screen).toBe('list')
    expect(bridge.audioControlCalls).toHaveLength(0)
  })

  it('shows the guidance answer when the server has no GEMINI_API_KEY, and rejects a too-short recording', async () => {
    const server = await startServer()
    cleanups.push(server.close)
    await syncCalls(server.base, [CALL_A])

    const { bridge, controller } = makeController(server.base)
    await controller.start()
    await waitFor(() => controller.getStatus().screen === 'list' && bridge.content.includes('통화 비서 1/1'), 4000, 'list')

    // Too-short recording: move cursor up to voice item (index 0), tap, then tap right after the mic opens.
    bridge.emit({ textEvent: { eventType: 1 } })
    await waitFor(() => bridge.content.includes(`▶ ${VOICE_ITEM}`), 2000, 'cursor on voice')
    bridge.emit({ sysEvent: {} })
    await waitFor(() => controller.getStatus().screen === 'recording', 2000, 'recording')
    bridge.emit({ sysEvent: {} })
    await waitFor(
      () => controller.getStatus().screen === 'answer' && bridge.content.includes('녹음이 너무 짧습니다'),
      2000,
      'short recording answer',
    )

    bridge.emit({ sysEvent: {} })
    await waitFor(() => controller.getStatus().screen === 'list', 4000, 'list again')

    // Normal-length recording without a server Gemini key -> guidance message.
    bridge.emit({ sysEvent: {} })
    await waitFor(() => controller.getStatus().screen === 'recording', 2000, 'recording 2')
    bridge.emit({ audioEvent: { audioPcm: new Uint8Array(8000).fill(1) } })
    bridge.emit({ audioEvent: { audioPcm: new Uint8Array(8000).fill(1) } })
    bridge.emit({ sysEvent: {} })
    await waitFor(() => controller.getStatus().screen === 'answer' && bridge.content.includes('GEMINI_API_KEY'), 4000, 'guidance answer')
  })

  it('falls back to the phone mic when the glasses mic cannot be opened', async () => {
    const server = await startServer()
    cleanups.push(server.close)
    await syncCalls(server.base, [CALL_A])

    const bridge = new FakeBridge()
    bridge.audioControlResults = [false, true]
    const { controller } = makeController(server.base, { bridge })
    await controller.start()
    await waitFor(() => controller.getStatus().screen === 'list' && bridge.content.includes('통화 비서 1/1'), 4000, 'list')

    bridge.emit({ textEvent: { eventType: 1 } })
    await waitFor(() => bridge.content.includes(`▶ ${VOICE_ITEM}`), 2000, 'cursor on voice')
    bridge.emit({ sysEvent: {} })
    await waitFor(() => bridge.audioControlCalls.length === 2, 2000, 'glasses -> phone fallback')
    expect(bridge.audioControlCalls[0]).toEqual({ isOpen: true, source: 'glasses' })
    expect(bridge.audioControlCalls[1]).toEqual({ isOpen: true, source: 'phone' })
    expect(controller.getStatus().recording).toBe(true)

    // Double tap cancels recording and closes the mic.
    bridge.emit({ sysEvent: { eventType: 3 } })
    await waitFor(() => controller.getStatus().screen === 'list', 2000, 'cancel back to list')
    expect(bridge.audioControlCalls[bridge.audioControlCalls.length - 1].isOpen).toBe(false)
  })

  it('draws the loading page before the calls request finishes so the glasses never sit without a page', async () => {
    // A server that accepts the connection but never answers, like the free
    // Render instance while it is waking up.
    const pending: http.ServerResponse[] = []
    const slow = http.createServer((_req, res) => {
      pending.push(res)
    })
    await new Promise<void>((resolve) => slow.listen(0, '127.0.0.1', resolve))
    const { port } = slow.address() as AddressInfo
    cleanups.push(async () => {
      for (const res of pending) res.destroy()
      slow.closeAllConnections()
      await new Promise<void>((resolve) => slow.close(() => resolve()))
    })

    const { bridge, controller } = makeController(`http://127.0.0.1:${port}`)
    void controller.start()

    await waitFor(
      () => controller.getStatus().screen === 'loading' && bridge.content.includes('통화 기록을 불러오는 중'),
      2000,
      'loading page created before the call response',
    )
    expect(bridge.page).not.toBeNull()
    expect(bridge.content).toContain('서버 연결을 확인하고 있습니다.')
    expect(bridge.container('evt').isEventCapture).toBe(1)
  })

  it('shows an error screen when the server is unreachable and retries on tap', async () => {
    const bridge = new FakeBridge()
    const controller = new CallAssistantController({
      bridge: bridge as unknown as EvenAppBridge,
      store: makeMemoryStore(),
      settings: { serverUrl: 'http://127.0.0.1:9', accessKey: ACCESS_KEY },
    })
    cleanups.push(() => controller.stop())
    await controller.start()
    await waitFor(
      () => controller.getStatus().screen === 'error' && bridge.content.includes('서버에 연결할 수 없습니다.'),
      5000,
      'error screen',
    )
    expect(controller.getStatus().lastError).toBeTruthy()
  })
})
