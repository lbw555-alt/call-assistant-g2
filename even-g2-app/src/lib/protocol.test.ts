import { describe, expect, it } from 'vitest'
import { isSettingsComplete, parseAskResponse, parseCall, parseCallsResponse, validateSettings } from './protocol'

describe('parseCall', () => {
  it('normalizes a full call record', () => {
    const call = parseCall({
      id: 'a',
      fileName: 'call.m4a',
      recordedAt: '2026-12-22T09:30:00.000Z',
      title: '최강훈 과장 통화',
      participants: ['이병욱', '최강훈'],
      summary: '4월 유럽 출장 일정 논의',
      actionItems: ['견적 회신'],
      events: [{ title: '미팅', date: '2027-04-12', time: '10:00', location: '프랑크푸르트' }, null],
      transcript: [{ speaker: '화자1', text: '출발일은 4월 10일입니다.' }, { speaker: '화자2', text: '' }],
    })
    expect(call).not.toBeNull()
    expect(call!.id).toBe('a')
    expect(call!.title).toBe('최강훈 과장 통화')
    expect(call!.participants).toEqual(['이병욱', '최강훈'])
    expect(call!.events).toEqual([{ title: '미팅', date: '2027-04-12', time: '10:00', location: '프랑크푸르트' }])
    expect(call!.transcript).toEqual([{ speaker: '화자1', text: '출발일은 4월 10일입니다.' }])
  })

  it('fills defaults and rejects records without an id', () => {
    const call = parseCall({ id: 'b', fileName: 'x.m4a' })
    expect(call).not.toBeNull()
    expect(call!.title).toBe('x.m4a')
    expect(call!.participants).toEqual([])
    expect(call!.events).toEqual([])
    expect(call!.transcript).toEqual([])
    expect(parseCall({ title: 'no id' })).toBeNull()
    expect(parseCall(null)).toBeNull()
  })

  it('accepts numeric recordedAt', () => {
    const ms = Date.parse('2026-12-22T09:30:00.000Z')
    const call = parseCall({ id: 'c', recordedAt: ms })
    expect(call!.recordedAt).toBe(new Date(ms).toISOString())
  })
})

describe('parseCallsResponse', () => {
  it('parses the calls array and counters', () => {
    const parsed = parseCallsResponse({
      ok: true,
      callsCount: 2,
      updatedAt: 1234,
      calls: [{ id: 'a', title: '통화 1' }, { id: 'b', title: '통화 2' }, { bad: true }],
    })
    expect(parsed.calls.map((c) => c.id)).toEqual(['a', 'b'])
    expect(parsed.callsCount).toBe(2)
    expect(parsed.updatedAt).toBe(1234)
  })

  it('is defensive against malformed responses', () => {
    expect(parseCallsResponse(null)).toEqual({ calls: [], callsCount: 0, updatedAt: 0 })
    expect(parseCallsResponse({ calls: 'nope' }).calls).toEqual([])
  })
})

describe('parseAskResponse', () => {
  it('parses answer fields', () => {
    const res = parseAskResponse({ ok: true, question: 'q', answer: 'a', source: 'gemini', usedCalls: ['a', 1], warning: 'w' })
    expect(res).toEqual({ ok: true, question: 'q', answer: 'a', source: 'gemini', usedCalls: ['a'], warning: 'w' })
    expect(() => parseAskResponse(null)).toThrow()
  })
})

describe('validateSettings', () => {
  it('accepts an https server and a 4+ char access key', () => {
    expect(validateSettings({ serverUrl: 'https://call-assistant-g2-relay.onrender.com', accessKey: 'abcd' }).ok).toBe(true)
    expect(isSettingsComplete({ serverUrl: 'http://localhost:8787', accessKey: 'abcd' })).toBe(true)
  })

  it('rejects bad URLs and short keys', () => {
    const bad = validateSettings({ serverUrl: 'not a url', accessKey: 'ab' })
    expect(bad.ok).toBe(false)
    expect(bad.errors.serverUrl).toBeTruthy()
    expect(bad.errors.accessKey).toBeTruthy()

    const insecure = validateSettings({ serverUrl: 'http://example.com', accessKey: 'abcd' })
    expect(insecure.ok).toBe(false)
    expect(insecure.errors.serverUrl).toMatch(/https/)
  })
})
