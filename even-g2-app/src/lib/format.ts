import type { CallEvent, CallRecord } from './protocol'

/**
 * Even G2 display geometry (Even Hub docs: 576×288 px canvas, fixed 27 px line
 * height). The text container sits at 0,0 with paddingLength 4 on every side,
 * so the usable text area is 568×280 px: 10 lines of 27 px fit on screen.
 * The firmware wraps any line that is wider than the inner width and starts
 * its own scrolling when the content is taller than the box, so every line we
 * send is pre-measured and pre-wrapped to stay inside this box.
 */
export const SCREEN_WIDTH = 576
export const SCREEN_HEIGHT = 288
export const SCREEN_PADDING = 4
export const SCREEN_INNER_WIDTH = SCREEN_WIDTH - 2 * SCREEN_PADDING // 568
export const SCREEN_INNER_HEIGHT = SCREEN_HEIGHT - 2 * SCREEN_PADDING // 280
export const SCREEN_LINE_HEIGHT = 27
export const MAX_SCREEN_LINES = Math.floor(SCREEN_INNER_HEIGHT / SCREEN_LINE_HEIGHT) // 10

/** Width budget used for wrapping/truncating: a small margin below 568 px. */
export const WRAP_WIDTH = SCREEN_INNER_WIDTH - 8 // 560

export const SEPARATOR = '────────────────'

/** textContainerUpgrade content budget (UTF-8 bytes). Well below the SDK's
 * 2,000-char limit and the simulator's 999-byte cap. */
export const MAX_PAGE_BYTES = 950

/** A detail/answer screen is: header + separator + body + footer = 10 lines. */
export const MAX_BODY_LINES = MAX_SCREEN_LINES - 3
export const MAX_BODY_BYTES = 700

/**
 * Glyph advance widths in px from the G2 firmware font (measured with
 * @evenrealities/pretext, codepoints 32..126). Kerning only ever narrows a
 * string, so summing these per-character widths never underestimates the
 * rendered width of a line.
 */
const ASCII_WIDTHS = [
  5, 4, 6, 15, 13, 14, 16, 4, 7, 7, 8, 10, 5, 10, 5, 8, 12, 8, 12, 12, 13, 12, 12, 13, 12, 12, 4, 5, 10, 10, 10,
  12, 17, 14, 12, 12, 12, 11, 11, 12, 12, 6, 9, 12, 10, 16, 12, 12, 12, 12, 12, 12, 12, 12, 14, 16, 14, 14, 13,
  7, 8, 7, 10, 9, 4, 12, 11, 11, 11, 11, 10, 11, 11, 4, 7, 10, 4, 16, 11, 11, 11, 11, 8, 11, 8, 12, 12, 16, 12,
  12, 10, 9, 4, 9, 16,
]

/** Advance width of one character in px, rounded up to stay conservative. */
export function charWidthPx(ch: string): number {
  const cp = ch.codePointAt(0) ?? 0
  if (cp >= 32 && cp <= 126) return ASCII_WIDTHS[cp - 32]
  if (cp >= 0xac00 && cp <= 0xd7a3) return 18 // Hangul syllables
  if (cp >= 0x0400 && cp <= 0x04ff) return 22 // Cyrillic (widest glyphs ~22 px)
  if (cp === 0x263a || cp === 0x2728 || cp === 0x2764) return 24
  if (cp < 32) return 0
  return 20 // CJK, kana, fullwidth punctuation, symbols
}

export function textWidthPx(value: string): number {
  let width = 0
  for (const ch of value) width += charWidthPx(ch)
  return width
}

export function limitChars(value: string, max: number): string {
  const chars = Array.from(value)
  if (chars.length <= max) return value
  return chars.slice(0, Math.max(0, max - 1)).join('') + '…'
}

/** Shorten a single line so it fits within `maxPx` pixels, appending '…'. */
export function truncateToWidth(value: string, maxPx: number = WRAP_WIDTH): string {
  if (textWidthPx(value) <= maxPx) return value
  const ellipsis = '…'
  const budget = maxPx - charWidthPx(ellipsis)
  let out = ''
  let width = 0
  for (const ch of value) {
    const cw = charWidthPx(ch)
    if (width + cw > budget) break
    out += ch
    width += cw
  }
  return out.replace(/\s+$/, '') + ellipsis
}

/**
 * Break one logical line into display lines no wider than `maxPx`, preferring
 * spaces as break points (the firmware font is proportional).
 */
export function wrapLineToWidth(line: string, maxPx: number = WRAP_WIDTH): string[] {
  if (!line) return ['']
  if (textWidthPx(line) <= maxPx) return [line]
  const chars = Array.from(line)
  const out: string[] = []
  let i = 0
  while (i < chars.length) {
    let width = 0
    let j = i
    let lastSpace = -1
    while (j < chars.length) {
      const cw = charWidthPx(chars[j])
      if (width + cw > maxPx && j > i) break
      width += cw
      if (chars[j] === ' ') lastSpace = j
      j += 1
    }
    if (j >= chars.length) {
      out.push(chars.slice(i).join('').replace(/\s+$/, ''))
      break
    }
    let cut = j
    if (lastSpace > i) cut = lastSpace
    out.push(chars.slice(i, cut).join('').replace(/\s+$/, ''))
    i = cut
    while (i < chars.length && chars[i] === ' ') i += 1
  }
  return out.filter((l, idx) => l.length > 0 || idx === 0)
}

/** Wrap every logical line of a text block into display lines. */
export function wrapLines(lines: string[], maxPx: number = WRAP_WIDTH): string[] {
  const out: string[] = []
  for (const line of lines) out.push(...wrapLineToWidth(line, maxPx))
  return out
}

export function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).length
}

function hardSplitByBytes(line: string, maxBytes: number): string[] {
  if (utf8Bytes(line) <= maxBytes) return [line]
  const out: string[] = []
  let cur = ''
  let bytes = 0
  for (const ch of line) {
    const cb = utf8Bytes(ch)
    if (bytes + cb > maxBytes && cur) {
      out.push(cur)
      cur = ''
      bytes = 0
    }
    cur += ch
    bytes += cb
  }
  if (cur) out.push(cur)
  return out
}

/**
 * Paginate already-wrapped display lines into screen pages that hold at most
 * `maxLines` lines and `maxBytes` UTF-8 bytes. Blank lines at a page boundary
 * are dropped so a page never starts with an empty line.
 */
export function paginateScreenLines(lines: string[], maxLines: number, maxBytes: number): string[] {
  const pages: string[] = []
  let current: string[] = []
  let usedBytes = 0

  const flush = () => {
    while (current.length > 0 && current[current.length - 1] === '') current.pop()
    if (current.length > 0) pages.push(current.join('\n'))
    current = []
    usedBytes = 0
  }

  for (const rawLine of lines) {
    for (const line of hardSplitByBytes(rawLine, maxBytes)) {
      if (current.length === 0 && line === '') continue
      const sep = current.length > 0 ? 1 : 0
      const lineBytes = utf8Bytes(line)
      if (current.length >= maxLines || usedBytes + sep + lineBytes > maxBytes) {
        flush()
        if (line === '') continue
      }
      usedBytes += (current.length > 0 ? 1 : 0) + lineBytes
      current.push(line)
    }
  }
  flush()
  return pages.length > 0 ? pages : ['']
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
 * The controller truncates the line to the screen width with `truncateToWidth`.
 */
export function formatCallListItem(call: CallRecord): string {
  const when = formatDateTime(call.recordedAt)
  const title = (call.title || call.participants[0] || call.fileName || '통화').trim()
  const badge = call.events.length > 0 ? ' [약속]' : ''
  const text = when ? `${when} · ${title}${badge}` : `${title}${badge}`
  return text.replace(/\s+/g, ' ')
}

/**
 * Detail header: `12/22 09:30 · 제목` or, for multi-page calls,
 * `2/7 · 12/22 09:30 · 제목` (page counter first so truncation keeps it).
 */
export function formatDetailHeader(call: CallRecord, page: number, pageCount: number): string {
  const when = formatDateTime(call.recordedAt)
  const prefix = when ? `${when} · ` : ''
  const title = (call.title || '통화').trim()
  const raw = pageCount > 1 ? `${page + 1}/${pageCount} · ${prefix}${title}` : `${prefix}${title}`
  return truncateToWidth(raw)
}

export function formatEventLine(event: CallEvent): string {
  const when = [event.date, event.time].filter(Boolean).join(' ')
  const parts = [event.title || '일정', when, event.location].filter(Boolean)
  return `· [약속] ${parts.join(' · ')}`.replace(/\s+/g, ' ').trim()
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
      lines.push(`· [할 일] ${item}`.replace(/\s+/g, ' ').trim())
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
 * Detail pages for one call, pre-wrapped and pre-paginated to fit the G2
 * screen (≤ 7 body lines, ≤ 640 UTF-8 bytes per page).
 */
export function buildDetailPages(call: CallRecord): string[] {
  return paginateScreenLines(wrapLines(buildDetailLines(call)), MAX_BODY_LINES, MAX_BODY_BYTES)
}

/** Paginate free-form lines (e.g. an answer) into screen-sized pages. */
export function paginateTextToPages(lines: string[]): string[] {
  return paginateScreenLines(wrapLines(lines), MAX_BODY_LINES, MAX_BODY_BYTES)
}
