import type { CallEvent, CallRecord } from './protocol'

/** G2 TextContainer limits (Even Hub SDK 0.0.16):
 *   - createStartUpPageContainer / rebuildPageContainer: max 1000 chars
 *   - textContainerUpgrade: max 2000 chars
 * The controller wraps each page with a header (max 60), two separators
 * (16 each) and a footer (max 30) plus 4 newlines = ~126 chars, so the body
 * stays within 1,870 chars to keep the whole content at 1,996 or less.
 */
export const MAX_DETAIL_BODY_CHARS = 1870
export const MAX_DETAIL_HEADER_CHARS = 60
export const MAX_LIST_ITEM_CHARS = 64

export function limitChars(value: string, max: number): string {
  const chars = Array.from(value)
  if (chars.length <= max) return value
  return chars.slice(0, Math.max(0, max - 1)).join('') + '…'
}

function charLen(value: string): number {
  return Array.from(value).length
}

/** `MM/DD HH:mm` in the device's local time. Returns the raw string when unparsable. */
export function formatDateTime(iso: string): string {
  const ms = Date.parse(iso ?? '')
  if (!Number.isFinite(ms)) return limitChars((iso ?? '').trim(), 16)
  const d = new Date(ms)
  const mm = String(d.getMonth() + 1).padStart(2, '0')
  const dd = String(d.getDate()).padStart(2, '0')
  const hh = String(d.getHours()).padStart(2, '0')
  const mi = String(d.getMinutes()).padStart(2, '0')
  return `${mm}/${dd} ${hh}:${mi}`
}

/** `MM/DD HH:mm:ss` in local time. */
export function formatDateTimeSeconds(ms: number | null | undefined): string {
  if (!ms || !Number.isFinite(ms)) return ''
  const d = new Date(ms)
  const mm = String(d.getMonth() + 1).padStart(2, '0')
  const dd = String(d.getDate()).padStart(2, '0')
  const hh = String(d.getHours()).padStart(2, '0')
  const mi = String(d.getMinutes()).padStart(2, '0')
  const ss = String(d.getSeconds()).padStart(2, '0')
  return `${mm}/${dd} ${hh}:${mi}:${ss}`
}

export const VOICE_ITEM = '[음성 질문하기]'

/**
 * One list item on the G2: `날짜 시간 · 제목/상대방 [약속]`.
 * A call with extracted events is marked with `[약속]`.
 */
export function formatCallListItem(call: CallRecord): string {
  const when = formatDateTime(call.recordedAt)
  const title = (call.title || call.participants[0] || call.fileName || '통화').trim()
  const badge = call.events.length > 0 ? ' [약속]' : ''
  const text = when ? `${when} · ${title}${badge}` : `${title}${badge}`
  return limitChars(text, MAX_LIST_ITEM_CHARS)
}

export function formatDetailHeader(call: CallRecord, page: number, pageCount: number): string {
  const when = formatDateTime(call.recordedAt)
  const pageLabel = pageCount > 1 ? ` · ${page + 1}/${pageCount}` : ''
  const prefix = when ? `${when} · ` : ''
  return limitChars(`${prefix}${call.title}${pageLabel}`, MAX_DETAIL_HEADER_CHARS)
}

export function formatEventLine(event: CallEvent): string {
  const when = [event.date, event.time].filter(Boolean).join(' ')
  const parts = [event.title || '일정', when, event.location].filter(Boolean)
  return limitChars(`· [약속] ${parts.join(' · ')}`, MAX_DETAIL_BODY_CHARS)
}

/** Flatten a call's summary, events, action items and transcript into detail lines. */
export function buildDetailLines(call: CallRecord): string[] {
  const lines: string[] = []
  lines.push('[핵심 요약]')
  const summaryLines = (call.summary || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  if (summaryLines.length === 0) lines.push('(요약 없음)')
  else lines.push(...summaryLines)

  lines.push('')
  lines.push('[약속 · 할 일]')
  if (call.events.length === 0 && call.actionItems.length === 0) {
    lines.push('(추출된 약속/할 일 없음)')
  } else {
    for (const event of call.events) lines.push(formatEventLine(event))
    for (const item of call.actionItems) {
      lines.push(limitChars(`· [할 일] ${item}`, MAX_DETAIL_BODY_CHARS))
    }
  }

  lines.push('')
  lines.push('[전사]')
  if (call.transcript.length === 0) {
    lines.push('(전사 없음)')
  } else {
    for (const line of call.transcript) {
      const text = (line.text || '').replace(/\s*\r?\n\s*/g, ' ').trim()
      if (!text) continue
      lines.push(`${line.speaker || '화자'}: ${text}`)
    }
  }
  return lines
}

/**
 * Greedy pagination of text lines into pages no longer than `maxChars`.
 * A single line that does not fit on an empty page is split by characters.
 */
export function paginateLines(lines: string[], maxChars: number = MAX_DETAIL_BODY_CHARS): string[] {
  const pages: string[] = []
  let current: string[] = []
  let used = 0

  const flush = () => {
    if (current.length > 0) {
      pages.push(current.join('\n'))
      current = []
      used = 0
    }
  }

  for (const rawLine of lines) {
    let line = rawLine
    // Hard-split an overlong single line into chunks that fit a page.
    while (charLen(line) > maxChars) {
      flush()
      const chars = Array.from(line)
      pages.push(chars.slice(0, maxChars).join(''))
      line = chars.slice(maxChars).join('')
    }
    const sep = current.length > 0 ? 1 : 0
    if (used + sep + charLen(line) > maxChars) {
      flush()
      current.push(line)
      used = charLen(line)
      continue
    }
    current.push(line)
    used += sep + charLen(line)
  }
  flush()
  return pages.length > 0 ? pages : ['']
}

/** Detail pages for one call (summary + events/action items + transcript). */
export function buildDetailPages(call: CallRecord): string[] {
  return paginateLines(buildDetailLines(call), MAX_DETAIL_BODY_CHARS)
}

/** Paginate free-form text (e.g. an answer) for the glasses. */
export function paginateText(text: string, maxChars: number = MAX_DETAIL_BODY_CHARS): string[] {
  const normalized = (text ?? '').replace(/\r\n/g, '\n').trim()
  if (!normalized) return ['(내용 없음)']
  return paginateLines(normalized.split('\n'), maxChars)
}
