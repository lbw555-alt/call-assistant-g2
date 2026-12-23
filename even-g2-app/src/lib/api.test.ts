import { afterEach, describe, expect, it } from 'vitest'
import { createRequire } from 'node:module'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ApiError, CallAssistantClient } from './api'
import { encodePcmRecording } from './audio'

const require = createRequire(import.meta.url)
const { createApp } = require('../../../server/src/app.js')

const ACCESS_KEY = 'call-api-test-key-1234'

const CALL_A = {
  id: 'drive-a',
  fileName: '2026-12-22_최강훈과장.m4a',
  recordedAt: '2026-12-22T09:30:00.000Z',
  title: '최강훈 과장 통화',
  participants: ['이병욱', '최강훈'],
  summary: '4월 유럽 출장 일정과 항공편을 논의했다.',
  actionItems: ['항공편 견적 회신'],
  events: [{ title: '유럽 출장 미팅', date: '2027-04-12', time: '10:00', location: '프랑크푸르트' }],
  transcript: [{ speaker: '화자1', text: '4월 10일에 출발하는 항공편을 찾아봐 주세요.' }],
}

function tmpDbPath(): string {
  return join(mkdtempSync(join(tmpdir(), 'call-api-test-')), 'calls-db.json')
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

let cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const fn of cleanups.reverse()) await fn()
  cleanups = []
})

describe('CallAssistantClient against the real server', () => {
  it('checks health, loads calls, and reports auth errors in Korean', async () => {
    const server = await startServer()
    cleanups.push(server.close)
    await syncCalls(server.base, [CALL_A])

    const client = new CallAssistantClient(server.base, ACCESS_KEY)
    const health = await client.health()
    expect(health).toMatchObject({ ok: true, callsCount: 1 })
    expect(health.updatedAt).toBeGreaterThan(0)

    const calls = await client.getCalls()
    expect(calls.ok).toBe(true)
    expect(calls.calls).toHaveLength(1)
    expect(calls.calls[0].title).toBe('최강훈 과장 통화')
    expect(calls.calls[0].events[0].location).toBe('프랑크푸르트')

    const wrong = new CallAssistantClient(server.base, 'wrong-key-0000')
    await expect(wrong.getCalls()).rejects.toBeInstanceOf(ApiError)
    await expect(wrong.getCalls()).rejects.toThrow('액세스 키가 맞지 않습니다.')
  })

  it('getCalls() only fetches the latest 100 calls from a large store', async () => {
    const server = await startServer()
    cleanups.push(server.close)
    const calls = Array.from({ length: 150 }, (_, i) => ({
      ...CALL_A,
      id: `c${i}`,
      fileName: `c${i}.m4a`,
      recordedAt: new Date(Date.parse('2026-12-22T09:00:00.000Z') - i * 60_000).toISOString(),
      title: `콜 ${i}`,
    }))
    await syncCalls(server.base, calls)

    const client = new CallAssistantClient(server.base, ACCESS_KEY)
    const res = await client.getCalls()
    expect(res.ok).toBe(true)
    expect(res.calls).toHaveLength(100)
    expect(res.calls[0].title).toBe('콜 0')
    expect(res.calls[99].title).toBe('콜 99')
    expect(res.callsCount).toBe(150)
  })

  it('ask() answers with the keyword fallback when no Gemini key is configured', async () => {
    const server = await startServer()
    cleanups.push(server.close)
    await syncCalls(server.base, [CALL_A])

    const client = new CallAssistantClient(server.base, ACCESS_KEY)
    const res = await client.ask('항공편은 언제 출발해?')
    expect(res.ok).toBe(true)
    expect(res.source).toBe('fallback')
    expect(res.question).toBe('항공편은 언제 출발해?')
    expect(res.answer).toContain('최강훈 과장 통화')
    expect(res.usedCalls).toContain('drive-a')
  })

  it('askAudio() returns the guidance message when the server has no GEMINI_API_KEY', async () => {
    const server = await startServer()
    cleanups.push(server.close)
    await syncCalls(server.base, [CALL_A])

    const client = new CallAssistantClient(server.base, ACCESS_KEY)
    const payload = encodePcmRecording([new Uint8Array(3200).fill(1)])
    const res = await client.askAudio(payload)
    expect(res.ok).toBe(true)
    expect(res.source).toBe('unavailable')
    expect(res.answer).toContain('GEMINI_API_KEY')
  })

  it('ask() and askAudio() use Gemini when the server is configured with a key', async () => {
    const bodies: any[] = []
    const fetchImpl = async (_url: string, init: any) => {
      bodies.push(JSON.parse(init.body))
      const isAudio = bodies.length > 1
      const text = isAudio
        ? '{"question":"항공편 언제 출발해?","answer":"4월 10일 출발 예정입니다."}'
        : '4월 10일에 출발할 예정입니다.'
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ candidates: [{ content: { parts: [{ text }] } }] }),
      }
    }
    const server = await startServer({ geminiApiKey: 'gemini-test-key', fetchImpl })
    cleanups.push(server.close)
    await syncCalls(server.base, [CALL_A])

    const client = new CallAssistantClient(server.base, ACCESS_KEY)
    const textRes = await client.ask('항공편은?')
    expect(textRes.source).toBe('gemini')
    expect(textRes.answer).toBe('4월 10일에 출발할 예정입니다.')

    const audioRes = await client.askAudio(encodePcmRecording([new Uint8Array(3200).fill(2)]))
    expect(audioRes.source).toBe('gemini')
    expect(audioRes.question).toBe('항공편 언제 출발해?')
    expect(audioRes.answer).toBe('4월 10일 출발 예정입니다.')

    const audioBody = bodies[1]
    const inline = audioBody.contents[0].parts[1].inline_data
    expect(inline.mime_type).toBe('audio/wav')
    const wav = Buffer.from(inline.data, 'base64')
    expect(wav.subarray(0, 4).toString('ascii')).toBe('RIFF')
    expect(wav.length).toBe(44 + 3200)
  })
})
