import { describe, expect, it } from 'vitest'
import {
  MAX_DETAIL_BODY_CHARS,
  VOICE_ITEM,
  buildDetailLines,
  buildDetailPages,
  formatCallListItem,
  formatDateTime,
  formatDetailHeader,
  formatEventLine,
  limitChars,
  paginateLines,
  paginateText,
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

  it('stays within the 64 char list-item limit', () => {
    const long = formatCallListItem({ ...BASE_CALL, title: '가'.repeat(120) })
    expect(Array.from(long).length).toBeLessThanOrEqual(64)
    expect(long.endsWith('…')).toBe(true)
  })

  it('voice item is the documented label', () => {
    expect(VOICE_ITEM).toBe('🎤 음성 질문하기')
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

  it('keeps a short call on a single page', () => {
    expect(buildDetailPages(BASE_CALL)).toHaveLength(1)
  })

  it('paginates a long transcript so every page stays within the text-container body budget', () => {
    const transcript = Array.from({ length: 80 }, (_, i) => ({
      speaker: i % 2 === 0 ? '화자1' : '화자2',
      text: `문장 ${i + 1}: ` + '내용 '.repeat(30),
    }))
    const pages = buildDetailPages({ ...BASE_CALL, transcript })
    expect(pages.length).toBeGreaterThan(1)
    for (const page of pages) expect(Array.from(page).length).toBeLessThanOrEqual(MAX_DETAIL_BODY_CHARS)
    const joined = pages.join('\n')
    expect(joined).toContain('문장 1:')
    expect(joined).toContain('문장 80:')
  })

  it('splits an overlong single line across pages instead of overflowing', () => {
    const pages = paginateLines(['가'.repeat(2500)], 1000)
    expect(pages.length).toBe(3)
    for (const page of pages) expect(Array.from(page).length).toBeLessThanOrEqual(1000)
    expect(pages.join('')).toBe('가'.repeat(2500))
  })

  it('header includes the page counter only when needed', () => {
    expect(formatDetailHeader(BASE_CALL, 0, 1)).toBe(`${formatDateTime(BASE_CALL.recordedAt)} · 최강훈 과장 통화`)
    expect(formatDetailHeader(BASE_CALL, 1, 3)).toBe(`${formatDateTime(BASE_CALL.recordedAt)} · 최강훈 과장 통화 · 2/3`)
    expect(Array.from(formatDetailHeader({ ...BASE_CALL, title: '가'.repeat(120) }, 0, 1)).length).toBeLessThanOrEqual(60)
  })

  it('event lines include title, date, time and location', () => {
    expect(formatEventLine({ title: '미팅', date: '2027-04-12', time: '10:00', location: '프랑크푸르트' })).toBe(
      '· [약속] 미팅 · 2027-04-12 10:00 · 프랑크푸르트',
    )
    expect(formatEventLine({ title: '미팅', date: '', time: '', location: '' })).toBe('· [약속] 미팅')
  })
})

describe('paginateText and limitChars', () => {
  it('paginates an answer over multiple pages', () => {
    const pages = paginateText('첫 줄\n' + '가'.repeat(1500) + '\n마지막 줄', 1000)
    expect(pages.length).toBeGreaterThan(1)
    expect(pages.join('\n')).toContain('마지막 줄')
  })

  it('limitChars counts code points', () => {
    expect(limitChars('가나다라마', 4)).toBe('가나다…')
    expect(limitChars('abc', 4)).toBe('abc')
  })
})
