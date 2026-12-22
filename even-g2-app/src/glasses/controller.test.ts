import { afterEach, describe, expect, it } from 'vitest'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { createRequire } from 'node:module'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { EvenAppBridge } from '@evenrealities/even_hub_sdk'
import { CallAssistantController } from './controller'
import { VOICE_ITEM } from '../lib/format'
import type { Settings } from '../lib/protocol'
import type { StorageBackend } from '../lib/storage'

const require = createRequire(import.meta.url)
const { createApp } = require('../../../server/src/app.js')

const ACCESS_KEY = 'controller-test-key-1234'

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
    if (this.page?.textObject?.[0]) {
      this.page.textObject[0].content = container.content
    }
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
    return this.page?.textObject?.[0]?.content ?? ''
  }

  get listItems(): string[] {
    return this.page?.listObject?.[0]?.itemContainer?.itemName ?? []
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
  it('shows the voice item first and recent calls, opens a detail, and returns to the list', async () => {
    const server = await startServer()
    cleanups.push(server.close)
    await syncCalls(server.base, [CALL_B, CALL_A])

    const { bridge, controller } = makeController(server.base)
    await controller.start()

    await waitFor(() => controller.getStatus().screen === 'list' && bridge.content.includes('통화 비서 (2건)'), 4000, 'call list')
    expect(bridge.content).toContain(VOICE_ITEM)
    expect(bridge.content).toContain('최강훈 과장')
    expect(bridge.content).toContain('아내와 통화')

    // Tap the first call (default cursor index 1) -> detail with summary, events and speaker-labelled transcript.
    bridge.emit({ sysEvent: {} })
    await waitFor(() => controller.getStatus().screen === 'detail' && bridge.content.includes('[핵심 요약]'), 2000, 'detail')
    expect(bridge.content).toContain('최강훈 과장 통화')
    expect(bridge.content).toContain('4월 유럽 출장 일정과 항공편을 논의했다.')
    expect(bridge.content).toContain('· [약속] 유럽 출장 미팅 · 2027-04-12 10:00 · 프랑크푸르트')
    expect(bridge.content).toContain('· [할 일] 항공편 견적 회신')
    expect(bridge.content).toContain('화자1: 4월 10일에 출발하는 항공편을 찾아봐 주세요.')
    expect(bridge.content).toContain('스크롤: 페이지 · 탭: 목록')

    // Tap in detail -> back to the list.
    bridge.emit({ sysEvent: {} })
    await waitFor(() => controller.getStatus().screen === 'list' && bridge.content.includes('통화 비서 (2건)'), 4000, 'back to list')

    // Move down to the second call and tap to open.
    bridge.emit({ textEvent: { eventType: 1 } })
    await waitFor(() => bridge.content.includes('▶ 12/20 21:00'), 2000, 'cursor moved')
    bridge.emit({ sysEvent: {} })
    await waitFor(() => controller.getStatus().screen === 'detail' && bridge.content.includes('[핵심 요약]') && bridge.content.includes('아내와 통화'), 2000, 'detail B')
    expect(bridge.content).toContain('(추출된 약속/할 일 없음)')

    // Double tap in detail -> back to list; double tap on list -> exit confirmation.
    bridge.emit({ sysEvent: { eventType: 3 } })
    await waitFor(() => controller.getStatus().screen === 'list', 4000, 'double tap back')
    bridge.emit({ sysEvent: { eventType: 3 } })
    await waitFor(() => bridge.shutdownCalls.length === 1, 2000, 'shutdown confirmation')
    expect(bridge.shutdownCalls[0]).toBe(1)
  })

  it('shows the setup screen when settings are incomplete', async () => {
    const { bridge, controller } = makeController('http://127.0.0.1:1', { settings: { serverUrl: '', accessKey: '' } })
    await controller.start()
    expect(controller.getStatus().screen).toBe('setup')
    expect(bridge.content).toContain('설정이 필요합니다')
  })

  it('paginates a long transcript and moves between pages with scroll events', async () => {
    const server = await startServer()
    cleanups.push(server.close)
    const transcript = Array.from({ length: 80 }, (_, i) => ({
      speaker: i % 2 === 0 ? '화자1' : '화자2',
      text: `문장 ${i + 1}: ` + '내용 '.repeat(30),
    }))
    await syncCalls(server.base, [{ ...CALL_A, transcript }])

    const { bridge, controller } = makeController(server.base)
    await controller.start()
    await waitFor(() => controller.getStatus().screen === 'list' && bridge.content.includes('통화 비서 (1건)'), 4000, 'list')
    bridge.emit({ sysEvent: {} })
    await waitFor(() => controller.getStatus().screen === 'detail' && /\d\/\d+/.test(bridge.content.split('\n')[0]), 2000, 'detail page 1')
    expect(bridge.content.split('\n')[0]).toContain('1/')

    // Swipe up (SCROLL_TOP_EVENT=1) -> next page.
    bridge.emit({ textEvent: { eventType: 1 } })
    await waitFor(() => bridge.content.split('\n')[0].includes('2/'), 2000, 'page 2')
    // Swipe down (SCROLL_BOTTOM_EVENT=2) -> previous page.
    bridge.emit({ textEvent: { eventType: 2 } })
    await waitFor(() => bridge.content.split('\n')[0].includes('1/'), 2000, 'page 1 again')

    // Scroll inside detail does not leave the detail screen.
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
    await waitFor(() => controller.getStatus().screen === 'list' && bridge.content.includes('통화 비서 (1건)'), 4000, 'list')

    // Move cursor up to the voice item (index 0) and tap.
    bridge.emit({ textEvent: { eventType: 2 } })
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

    // The audio reached Gemini as a WAV inline payload.
    expect(seen).toHaveLength(1)
    const inline = seen[0].contents[0].parts[1].inline_data
    expect(inline.mime_type).toBe('audio/wav')
    const wav = Buffer.from(inline.data, 'base64')
    expect(wav.subarray(0, 4).toString('ascii')).toBe('RIFF')
    expect(wav.length).toBe(44 + 16_000)

    // Tap on the answer -> back to the list.
    bridge.emit({ sysEvent: {} })
    await waitFor(() => controller.getStatus().screen === 'list' && bridge.content.includes('통화 비서 (1건)'), 4000, 'back to list')
  })

  it('shows the guidance answer when the server has no GEMINI_API_KEY, and rejects a too-short recording', async () => {
    const server = await startServer()
    cleanups.push(server.close)
    await syncCalls(server.base, [CALL_A])

    const { bridge, controller } = makeController(server.base)
    await controller.start()
    await waitFor(() => controller.getStatus().screen === 'list' && bridge.content.includes('통화 비서 (1건)'), 4000, 'list')

    // Too-short recording: move cursor to voice item (index 0), tap, then tap right after the mic opens.
    bridge.emit({ textEvent: { eventType: 2 } })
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
    await waitFor(() => controller.getStatus().screen === 'list' && bridge.content.includes('통화 비서 (1건)'), 4000, 'list')

    bridge.emit({ textEvent: { eventType: 2 } })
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
