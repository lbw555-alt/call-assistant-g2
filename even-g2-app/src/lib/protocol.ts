/** Shared types and parsers for the Call Secretary G2 app <-> server API. */

export const DEFAULT_SERVER_URL = 'https://call-assistant-g2-relay.onrender.com'

// Fresh keys for the new app (com.leebyeongug.callsecretaryg2) so no stale
// settings from the old Call Assistant G2 install are picked up.
export const STORAGE_KEYS = {
  serverUrl: 'callSecretaryServerUrl',
  accessKey: 'callSecretaryAccessKey',
} as const

export interface CallEvent {
  title: string
  date: string
  time: string
  location: string
}

export interface TranscriptLine {
  speaker: string
  text: string
}

export interface CallRecord {
  id: string
  fileName: string
  recordedAt: string
  title: string
  participants: string[]
  summary: string
  actionItems: string[]
  events: CallEvent[]
  transcript: TranscriptLine[]
}

export interface Settings {
  serverUrl: string
  accessKey: string
}

export interface HealthResponse {
  ok: boolean
  callsCount: number
  updatedAt: number
}

export interface CallsResponse {
  ok: boolean
  callsCount: number
  updatedAt: number
  calls: CallRecord[]
}

export interface AskResponse {
  ok: boolean
  question: string
  answer: string
  source: string
  usedCalls?: string[]
  warning?: string
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : typeof value === 'number' ? String(value) : ''
}

function asStringArray(value: unknown, maxItems = 100): string[] {
  if (!Array.isArray(value)) return []
  const out: string[] = []
  for (const item of value) {
    if (typeof item === 'string' && item.trim()) out.push(item.trim())
    if (out.length >= maxItems) break
  }
  return out
}

export function parseCall(raw: unknown): CallRecord | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  const id = asString(r.id).trim()
  if (!id) return null
  const fileName = asString(r.fileName).trim()
  const title = asString(r.title).trim() || fileName || '제목 없는 통화'
  const events: CallEvent[] = []
  if (Array.isArray(r.events)) {
    for (const item of r.events) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue
      const e = item as Record<string, unknown>
      const event: CallEvent = {
        title: asString(e.title).trim(),
        date: asString(e.date).trim(),
        time: asString(e.time).trim(),
        location: asString(e.location).trim(),
      }
      if (event.title || event.date || event.time || event.location) events.push(event)
      if (events.length >= 50) break
    }
  }
  const transcript: TranscriptLine[] = []
  if (Array.isArray(r.transcript)) {
    for (const item of r.transcript) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue
      const t = item as Record<string, unknown>
      const text = asString(t.text).trim()
      if (!text) continue
      transcript.push({ speaker: asString(t.speaker).trim() || '화자', text })
    }
  }
  const recordedAtNum = r.recordedAt
  const recordedAt =
    typeof recordedAtNum === 'number' && Number.isFinite(recordedAtNum)
      ? new Date(recordedAtNum).toISOString()
      : asString(recordedAtNum).trim()

  return {
    id,
    fileName,
    recordedAt,
    title,
    participants: asStringArray(r.participants, 20),
    summary: asString(r.summary).trim(),
    actionItems: asStringArray(r.actionItems, 50),
    events,
    transcript,
  }
}

/** Parse GET /calls response defensively. */
export function parseCallsResponse(raw: unknown): { calls: CallRecord[]; callsCount: number; updatedAt: number } {
  if (!raw || typeof raw !== 'object') return { calls: [], callsCount: 0, updatedAt: 0 }
  const r = raw as Record<string, unknown>
  const list = Array.isArray(r.calls) ? r.calls : []
  const calls: CallRecord[] = []
  for (const item of list) {
    const call = parseCall(item)
    if (call) calls.push(call)
  }
  return {
    calls,
    callsCount: typeof r.callsCount === 'number' ? r.callsCount : calls.length,
    updatedAt: typeof r.updatedAt === 'number' ? r.updatedAt : 0,
  }
}

export function parseAskResponse(raw: unknown): AskResponse {
  if (!raw || typeof raw !== 'object') throw new Error('서버 응답 형식이 잘못되었습니다.')
  const r = raw as Record<string, unknown>
  return {
    ok: r.ok === true,
    question: asString(r.question).trim(),
    answer: asString(r.answer).trim(),
    source: asString(r.source) || 'unknown',
    usedCalls: Array.isArray(r.usedCalls) ? r.usedCalls.filter((v): v is string => typeof v === 'string') : undefined,
    warning: asString(r.warning) || undefined,
  }
}

export function validateSettings(settings: Settings): { ok: boolean; errors: Record<string, string> } {
  const errors: Record<string, string> = {}
  let url: URL | null = null
  try {
    url = new URL(settings.serverUrl.trim())
  } catch {
    errors.serverUrl = '서버 주소를 https://… 형식으로 입력하세요.'
  }
  if (url) {
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      errors.serverUrl = 'http(s) 주소만 사용할 수 있습니다.'
    } else if (url.protocol === 'http:' && !['localhost', '127.0.0.1'].includes(url.hostname)) {
      errors.serverUrl = '실제 배포 서버는 https:// 주소를 사용하세요.'
    }
  }
  if (settings.accessKey.trim().length < 4) {
    errors.accessKey = '액세스 키를 4자 이상 입력하세요.'
  }
  return { ok: Object.keys(errors).length === 0, errors }
}

export function isSettingsComplete(settings: Settings): boolean {
  return validateSettings(settings).ok
}
