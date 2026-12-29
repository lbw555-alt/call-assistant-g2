import { describe, expect, it } from 'vitest'
import {
  buildLivePages,
  buildTextPages,
  formatClock,
  paginateScreenLines,
  textWidthPx,
  truncateToWidth,
  wrapLines,
  MAX_BODY_BYTES,
  MAX_BODY_LINES,
  MENU_ITEMS,
  WRAP_WIDTH,
} from './format'
import {
  dashboardUrl,
  parseLiveReply,
  parseLiveState,
  parseMeetingSummary,
  parseStreamFinish,
  parseStreamStart,
  validateSettings,
  type LiveMessage,
} from './protocol'
import { bytesToBase64, concatBytes, encodePcmRecording, pcmSeconds, pcmToWav } from './audio'

function msg(over: Partial<LiveMessage>): LiveMessage {
  return {
    seq: 1,
    role: 'user',
    text: '안녕',
    lang: 'ko',
    speak: false,
    mode: 'chat',
    pair: 'ko-en',
    createdAt: 0,
    ...over,
  }
}

describe('format helpers', () => {
  it('formats clocks and truncates to the screen width', () => {
    expect(formatClock(0)).toBe('00:00')
    expect(formatClock(42.9)).toBe('00:42')
    expect(formatClock(3661)).toBe('1:01:01')
    const long = '가'.repeat(80)
    expect(textWidthPx(truncateToWidth(long, WRAP_WIDTH))).toBeLessThanOrEqual(WRAP_WIDTH)
    expect(truncateToWidth(long, WRAP_WIDTH).endsWith('…')).toBe(true)
  })

  it('wraps and paginates lines inside the G2 body budget', () => {
    const lines = wrapLines(Array.from({ length: 20 }, (_, i) => `발언 ${i + 1}: ${'내용 '.repeat(12)}`))
    const pages = paginateScreenLines(lines, MAX_BODY_LINES, MAX_BODY_BYTES)
    expect(pages.length).toBeGreaterThan(1)
    for (const page of pages) {
      expect(page.split('\n').length).toBeLessThanOrEqual(MAX_BODY_LINES)
      expect(new TextEncoder().encode(page).length).toBeLessThanOrEqual(MAX_BODY_BYTES)
      for (const line of page.split('\n')) expect(textWidthPx(line)).toBeLessThanOrEqual(WRAP_WIDTH)
    }
  })

  it('builds paired Live conversation pages from user/assistant messages', () => {
    const messages: LiveMessage[] = [
      msg({ seq: 1, role: 'user', text: '오늘 일정 알려줘' }),
      msg({ seq: 2, role: 'assistant', text: '오전에 회의 하나 있어요.', speak: true }),
      // legacy translate-mode messages still render as a normal conversation
      msg({ seq: 3, role: 'user', text: '안녕하세요', mode: 'translate' }),
      msg({ seq: 4, role: 'assistant', text: 'Hello.', mode: 'translate', lang: 'en', speak: true }),
    ]
    const pages = buildLivePages(messages)
    const all = pages.join('\n')
    expect(all).toContain('[나] 오늘 일정 알려줘')
    expect(all).toContain('[백곰] 오전에 회의 하나 있어요.')
    expect(all).toContain('[나] 안녕하세요')
    expect(all).toContain('[백곰] Hello.')
    expect(all).not.toContain('통역')
    expect(buildLivePages([])[0]).toContain('아직 대화가 없습니다.')
  })

  it('has only two menu items — Live AI chat and meeting recording (no translation)', () => {
    expect([...MENU_ITEMS]).toEqual(['Live · AI 대화', '회의록 녹음'])
  })

  it('builds paginated pages from a long summary text', () => {
    const pages = buildTextPages('회의 요약입니다. '.repeat(80))
    expect(pages.length).toBeGreaterThan(1)
    for (const page of pages) expect(page.split('\n').length).toBeLessThanOrEqual(MAX_BODY_LINES)
  })
})

describe('protocol parsers', () => {
  it('parses live state defensively', () => {
    const state = parseLiveState({
      ok: true,
      settings: { mode: 'translate', pair: 'ko-en', pairLabel: '한국어↔영어', ttsEnabled: true },
      seq: 5,
      messages: [{ seq: 1, role: 'user', text: ' hi ' }, { seq: 2, role: 'assistant', text: '안녕', mode: 'translate', speak: true, lang: 'ko' }, null],
    })
    expect(state.settings.mode).toBe('translate')
    expect(state.settings.ttsEnabled).toBe(true)
    expect(state.messages.length).toBe(2)
    expect(state.messages[0].text).toBe('hi')
    expect(state.messages[1].speak).toBe(true)
    expect(parseLiveState(null).settings.mode).toBe('chat')
  })

  it('parses live reply and fills missing user/reply', () => {
    const res = parseLiveReply({ ok: true, mode: 'translate', pair: 'ko-en', transcript: '안녕', translation: 'Hi', lang: 'en-US', reply: { text: 'Hi', role: 'assistant', lang: 'en' } })
    expect(res.translation).toBe('Hi')
    expect(res.reply.text).toBe('Hi')
    expect(res.user.text).toBe('안녕')
    expect(() => parseLiveReply(null)).toThrow()
  })

  it('parses stream start/finish and meeting summary', () => {
    expect(parseStreamStart({ ok: true, streamId: 'mt_abc' })).toBe('mt_abc')
    expect(() => parseStreamStart({ ok: true })).toThrow()
    const fin = parseStreamFinish({ ok: true, discarded: true, durationSec: 4.2 })
    expect(fin.discarded).toBe(true)
    const summary = parseMeetingSummary({ ok: true, meeting: { id: 'mt_1', title: '회의', status: 'done', summary: '요약', durationSec: 30 } })
    expect(summary.title).toBe('회의')
    expect(summary.status).toBe('done')
  })

  it('validates settings and builds the dashboard URL', () => {
    expect(validateSettings({ serverUrl: 'https://call-assistant-g2-relay.onrender.com', accessKey: 'call-assistant-g2' }).ok).toBe(true)
    expect(validateSettings({ serverUrl: 'http://example.com', accessKey: 'call-assistant-g2' }).ok).toBe(false)
    expect(validateSettings({ serverUrl: 'https://a.example', accessKey: 'ab' }).ok).toBe(false)
    expect(dashboardUrl('https://x.example/', 'key')).toBe('https://x.example/suite/?code=key')
  })
})

describe('audio helpers', () => {
  it('wraps PCM into a WAV header and encodes base64', () => {
    const pcm = new Uint8Array(32000)
    const wav = pcmToWav(pcm, 16000)
    expect(wav.length).toBe(44 + 32000)
    expect(new TextDecoder().decode(wav.subarray(0, 4))).toBe('RIFF')
    const enc = encodePcmRecording([new Uint8Array(1000), new Uint8Array(500)], 16000)
    expect(enc.mimeType).toBe('audio/wav')
    expect(enc.byteLength).toBe(44 + 1500)
    expect(atob(enc.audioBase64).length).toBe(1544)
    expect(bytesToBase64(new Uint8Array([104, 105]))).toBe('aGk=')
    expect(Array.from(concatBytes([new Uint8Array([1, 2]), new Uint8Array([3])]))).toEqual([1, 2, 3])
    expect(pcmSeconds(32000)).toBe(1)
  })
})
