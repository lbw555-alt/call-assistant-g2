import type { LiveMessage } from './protocol'

/**
 * Even G2 display geometry (576×288 px canvas, fixed 27 px line height).
 * Usable text area is 568×280 px: 10 lines of 27 px fit on screen.
 */
export const SCREEN_WIDTH = 576
export const SCREEN_HEIGHT = 288
export const SCREEN_PADDING = 4
export const SCREEN_INNER_WIDTH = SCREEN_WIDTH - 2 * SCREEN_PADDING // 568
export const SCREEN_INNER_HEIGHT = SCREEN_HEIGHT - 2 * SCREEN_PADDING // 280
export const SCREEN_LINE_HEIGHT = 27
export const MAX_SCREEN_LINES = Math.floor(SCREEN_INNER_HEIGHT / SCREEN_LINE_HEIGHT) // 10
export const WRAP_WIDTH = SCREEN_INNER_WIDTH - 8 // 560
export const SEPARATOR = '────────────────'
/** textContainerUpgrade content budget: 10 lines minus header, separator, footer. */
export const MAX_PAGE_BYTES = 950
export const MAX_BODY_LINES = MAX_SCREEN_LINES - 3 // 7
export const MAX_BODY_BYTES = 700

export const MENU_ITEMS = ['Live · 일반 대화', 'Live · 한↔영 통역', '회의록 녹음'] as const

const ASCII_WIDTHS = [
  5, 4, 6, 15, 13, 14, 16, 4, 7, 7, 8, 10, 5, 10, 5, 8, 12, 8, 12, 12, 13, 12, 12, 13, 12, 12, 4, 5, 10, 10, 10,
  12, 17, 14, 12, 12, 12, 11, 11, 12, 12, 6, 9, 12, 10, 16, 12, 12, 12, 12, 12, 12, 12, 12, 14, 16, 14, 14, 13,
  7, 8, 7, 10, 9, 4, 12, 11, 11, 11, 11, 10, 11, 11, 4, 7, 10, 4, 16, 11, 11, 11, 11, 8, 11, 8, 12, 12, 16, 12,
  12, 10, 9, 4, 9, 16,
]

export function charWidthPx(ch: string): number {
  const cp = ch.codePointAt(0) ?? 0
  if (cp >= 32 && cp <= 126) return ASCII_WIDTHS[cp - 32]
  if (cp >= 0xac00 && cp <= 0xd7a3) return 18
  if (cp >= 0x0400 && cp <= 0x04ff) return 22
  if (cp === 0x263a || cp === 0x2728 || cp === 0x2764) return 24
  if (cp < 32) return 0
  return 20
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

/** 00:42 (mm:ss, or h:mm:ss for long recordings). */
export function formatClock(totalSec: number): string {
  const s = Math.max(0, Math.floor(Number.isFinite(totalSec) ? totalSec : 0))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const sec = s % 60
  const mm = String(m).padStart(2, '0')
  const ss = String(sec).padStart(2, '0')
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`
}

/**
 * Build conversation pages for the Live screen from the stored Live messages.
 * Consecutive user/assistant pairs are shown as one turn. The last page is the
 * newest; the controller starts at the last page.
 */
export function buildLivePages(messages: LiveMessage[]): string[] {
  const list = Array.isArray(messages) ? messages : []
  const turns: string[] = []
  for (let i = 0; i < list.length; i += 1) {
    const msg = list[i]
    const text = limitChars((msg.text || '').replace(/\s*\r?\n\s*/g, ' ').trim(), 260)
    if (!text) continue
    if (msg.role === 'user') {
      const next = list[i + 1]
      const uLabel = msg.mode === 'translate' ? '말함' : '나'
      if (next && next.role === 'assistant') {
        const rText = limitChars((next.text || '').replace(/\s*\r?\n\s*/g, ' ').trim(), 260)
        const rLabel = next.mode === 'translate' ? '통역' : '백곰'
        if (rText) turns.push(`[${uLabel}] ${text}\n[${rLabel}] ${rText}`)
        else turns.push(`[${uLabel}] ${text}`)
        i += 1
      } else {
        turns.push(`[${uLabel}] ${text}`)
      }
    } else {
      const rLabel = msg.mode === 'translate' ? '통역' : '백곰'
      turns.push(`[${rLabel}] ${text}`)
    }
  }
  if (turns.length === 0) return ['아직 대화가 없습니다.\n탭을 눌러 말해 보세요.']
  const lines: string[] = []
  turns.forEach((t, idx) => {
    if (idx > 0) lines.push('')
    lines.push(...t.split('\n'))
  })
  return paginateScreenLines(wrapLines(lines), MAX_BODY_LINES, MAX_BODY_BYTES)
}

/** Wrap a free-form block (e.g. the meeting summary) into screen pages. */
export function buildTextPages(text: string): string[] {
  const lines = String(text || '')
    .replace(/\r\n/g, '\n')
    .split('\n')
  return paginateScreenLines(wrapLines(lines), MAX_BODY_LINES, MAX_BODY_BYTES)
}
