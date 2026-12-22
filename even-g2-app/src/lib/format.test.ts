import { describe, expect, it } from 'vitest'
import { getTextWidth, measureTextWrap } from '@evenrealities/pretext'
import {
  MAX_BODY_BYTES,
  MAX_BODY_LINES,
  MAX_SCREEN_LINES,
  SCREEN_INNER_WIDTH,
  VOICE_ITEM,
  WRAP_WIDTH,
  buildDetailLines,
  buildDetailPages,
  formatCallListItem,
  formatDateTime,
  formatDetailHeader,
  formatEventLine,
  limitChars,
  paginateScreenLines,
  paginateTextToPages,
  textWidthPx,
  truncateToWidth,
  utf8Bytes,
  wrapLines,
} from './format'
import type { CallRecord } from './protocol'

const BASE_CALL: CallRecord = {
  id: 'a',
  fileName: 'call.m4a',
  recordedAt: '2026-12-22T09:30:00.000Z',
  title: '최강훈 과장 통화',
  participants: ['이병욱', '최강훈'],
  summary: '4월 유럽 출장 일정과 항공편을 논의했다.\n4월 10일 출발 예정.',
  actionItems: ['항공편 견적 회신', '비자 확인'],
  events: [{ title: '유럽 출장 미팅', date: '2027-04-12', time: '10:00', location: '프랑크푸르트' }],
  transcript: [
    { speaker: '화자1', text: '4월 10일에 출발하는 항공편을 찾아봐 주세요.' },
    { speaker: '화자2', text: '네, 대한항공 마일리지 좌석을 확인하겠습니다.' },
  ],
}

/** Every line of a page must stay on ONE screen line (firmware metrics). */
function expectFitsScreen(page: string): void {
  const lines = page.split('\n')
  expect(lines.length).toBeLessThanOrEqual(MAX_BODY_LINES)
  expect(utf8Bytes(page)).toBeLessThanOrEqual(MAX_BODY_BYTES)
  for (const line of lines) {
    if (!line) continue
    expect(getTextWidth(line)).toBeLessThanOrEqual(SCREEN_INNER_WIDTH)
    expect(measureTextWrap(line, SCREEN_INNER_WIDTH).lineCount).toBe(1)
  }
}

describe('formatDateTime', () => {
  it('formats as MM/DD HH:mm in local time', () => {
    const d = new Date('2026-12-22T09:30:00.000Z')
    const expected = `${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
    expect(formatDateTime('2026-12-22T09:30:00.000Z')).toBe(expected)
    expect(formatDateTime('')).toBe('')
  })
})

describe('formatCallListItem', () => {
  it('formats `날짜 시간 · 제목 [약속]` and marks calls with events', () => {
    const item = formatCallListItem(BASE_CALL)
    expect(item).toBe(`${formatDateTime(BASE_CALL.recordedAt)} · 최강훈 과장 통화 [약속]`)
    expect(formatCallListItem({ ...BASE_CALL, events: [] })).toBe(
      `${formatDateTime(BASE_CALL.recordedAt)} · 최강훈 과장 통화`,
    )
  })

  it('voice item is the documented label (no emoji: G2 font has none)', () => {
    expect(VOICE_ITEM).toBe('[음성 질문하기]')
  })
})

describe('G2 text measurement and wrapping', () => {
  it('never underestimates the firmware text width (ASCII, Hangul, symbols)', () => {
    for (let c = 32; c < 127; c += 1) {
      const ch = String.fromCharCode(c)
      expect(textWidthPx(ch)).toBeGreaterThanOrEqual(getTextWidth(ch))
    }
    const samples = [
      '화자1: 4월 10일에 출발하는 항공편을 찾아봐 주세요. 다음 주 미팅 일정도 확인해야 합니다.',
      'AV To: check the WAV/WebM files, quick brown fox jumps over the lazy dog.',
      '· [약속] 유럽 출장 미팅 · 2027-04-12 10:00 · 프랑크푸르트',
      '12/22 09:30 · 최강훈 과장 통화 [약속]',
      '(Q&A) hello_world@test.com ~ #1 ★☆ →',
    ]
    for (const s of samples) expect(textWidthPx(s)).toBeGreaterThanOrEqual(getTextWidth(s))
  })

  it('truncates a single line to fit the pixel budget, keeping it on one line', () => {
    const long = '가나다라마바사아자차카타파하'.repeat(4)
    const out = truncateToWidth(long, WRAP_WIDTH)
    expect(out.endsWith('…')).toBe(true)
    expect(textWidthPx(out)).toBeLessThanOrEqual(WRAP_WIDTH)
    expect(out.length).toBeLessThan(long.length)
    expect(truncateToWidth('짧은 줄', WRAP_WIDTH)).toBe('짧은 줄')
  })

  it('wraps long Korean and mixed lines without losing characters or overflowing', () => {
    const line = '화자1: ' + '이 문장은 테스트 문장입니다. '.repeat(12) + '끝.'
    const parts = wrapLines([line])
    expect(parts.length).toBeGreaterThan(1)
    for (const p of parts) {
      expect(textWidthPx(p)).toBeLessThanOrEqual(WRAP_WIDTH)
      expect(measureTextWrap(p, SCREEN_INNER_WIDTH).lineCount).toBe(1)
    }
    expect(parts.join(' ').replace(/\s+/g, '')).toBe(line.replace(/\s+/g, ''))
  })

  it('paginates wrapped lines so every page fits ≤7 lines and ≤640 bytes', () => {
    const lines = wrapLines(Array.from({ length: 20 }, (_, i) => `${i + 1}번째 줄: ` + '내용 '.repeat(15)))
    const pages = paginateScreenLines(lines, MAX_BODY_LINES, MAX_BODY_BYTES)
    expect(pages.length).toBeGreaterThan(1)
    for (const page of pages) expectFitsScreen(page)
  })
})

describe('detail formatting', () => {
  it('builds summary, events/action items and transcript sections', () => {
    const lines = buildDetailLines(BASE_CALL)
    expect(lines[0]).toBe('[핵심 요약]')
    expect(lines).toContain('4월 10일 출발 예정.')
    expect(lines).toContain('[약속 · 할 일]')
    expect(lines).toContain('· [약속] 유럽 출장 미팅 · 2027-04-12 10:00 · 프랑크푸르트')
    expect(lines).toContain('· [할 일] 항공편 견적 회신')
    expect(lines).toContain('[전사]')
    expect(lines).toContain('화자1: 4월 10일에 출발하는 항공편을 찾아봐 주세요.')
    expect(lines[lines.length - 1]).toBe('화자2: 네, 대한항공 마일리지 좌석을 확인하겠습니다.')
  })

  it('marks an empty call with placeholder lines', () => {
    const empty: CallRecord = { ...BASE_CALL, summary: '', actionItems: [], events: [], transcript: [] }
    const lines = buildDetailLines(empty)
    expect(lines).toContain('(요약 없음)')
    expect(lines).toContain('(추출된 약속/할 일 없음)')
    expect(lines).toContain('(전사 없음)')
  })

  it('splits a call into 7-line screen pages, each fitting the glasses', () => {
    const shortCall: CallRecord = {
      ...BASE_CALL,
      summary: '짧은 통화 요약입니다.',
      actionItems: [],
      events: [],
      transcript: [{ speaker: '화자1', text: '짧게 인사했습니다.' }],
    }
    const pages = buildDetailPages(shortCall)
    expect(pages.length).toBeLessThanOrEqual(2)
    for (const page of pages) expectFitsScreen(page)

    // A richer call is split into several 7-line pages, each one fitting the screen.
    const basePages = buildDetailPages(BASE_CALL)
    expect(basePages.length).toBeGreaterThan(1)
    for (const page of basePages) expectFitsScreen(page)
  })

  it('paginates a long transcript into screen-fitted pages', () => {
    const transcript = Array.from({ length: 80 }, (_, i) => ({
      speaker: i % 2 === 0 ? '화자1' : '화자2',
      text: `문장 ${i + 1}: ` + '내용 '.repeat(30),
    }))
    const pages = buildDetailPages({ ...BASE_CALL, transcript })
    expect(pages.length).toBeGreaterThan(1)
    for (const page of pages) expectFitsScreen(page)
    const joined = pages.join('\n')
    expect(joined).toContain('문장 1:')
    expect(joined).toContain('문장 80:')
  })

  it('splits an overlong single line across pages instead of overflowing', () => {
    const wrapped = wrapLines(['가'.repeat(2500)])
    const pages = paginateScreenLines(wrapped, MAX_BODY_LINES, MAX_BODY_BYTES)
    expect(pages.length).toBeGreaterThan(1)
    for (const page of pages) expectFitsScreen(page)
    expect(pages.join('').replace(/\n/g, '')).toBe('가'.repeat(2500))
  })

  it('header includes the page counter only when needed, first so truncation keeps it', () => {
    expect(formatDetailHeader(BASE_CALL, 0, 1)).toBe(`${formatDateTime(BASE_CALL.recordedAt)} · 최강훈 과장 통화`)
    expect(formatDetailHeader(BASE_CALL, 1, 3)).toBe(`2/3 · ${formatDateTime(BASE_CALL.recordedAt)} · 최강훈 과장 통화`)
    const longHeader = formatDetailHeader({ ...BASE_CALL, title: '가'.repeat(120) }, 1, 3)
    expect(textWidthPx(longHeader)).toBeLessThanOrEqual(WRAP_WIDTH)
    expect(longHeader.startsWith('2/3 · ')).toBe(true)
  })

  it('event lines include title, date, time and location', () => {
    expect(formatEventLine({ title: '미팅', date: '2027-04-12', time: '10:00', location: '프랑크푸르트' })).toBe(
      '· [약속] 미팅 · 2027-04-12 10:00 · 프랑크푸르트',
    )
    expect(formatEventLine({ title: '미팅', date: '', time: '', location: '' })).toBe('· [약속] 미팅')
  })
})

describe('answer pages and limitChars', () => {
  it('paginates an answer over multiple screen-fitted pages', () => {
    const pages = paginateTextToPages(['질문: 항공편 언제 출발해?', '', '첫 줄', '가'.repeat(1500), '마지막 줄'])
    expect(pages.length).toBeGreaterThan(1)
    for (const page of pages) expectFitsScreen(page)
    expect(pages.join('\n')).toContain('마지막 줄')
  })

  it('a full screen holds at most 10 lines of 27px within the 280px inner height', () => {
    expect(MAX_SCREEN_LINES).toBe(10)
    expect(MAX_SCREEN_LINES * 27).toBeLessThanOrEqual(288 - 2 * 4)
  })

  it('limitChars counts code points', () => {
    expect(limitChars('가나다라마', 4)).toBe('가나다…')
    expect(limitChars('abc', 4)).toBe('abc')
  })
})
