/**
 * Shared types and defensive parsers for the Blackbear G2 Suite glasses app
 * <-> relay server API (`/suite/*`).
 */

export const DEFAULT_SERVER_URL = 'https://call-assistant-g2-relay.onrender.com'
export const DEFAULT_ACCESS_KEY = 'call-assistant-g2'

export const STORAGE_KEYS = {
  serverUrl: 'g2SuiteServerUrl',
  accessKey: 'g2SuiteAccessKey',
} as const

export interface Settings {
  serverUrl: string
  accessKey: string
}

export type LiveMode = 'chat' | 'translate'

export interface LiveSettings {
  mode: LiveMode
  pair: string
  pairLabel: string
  ttsEnabled: boolean
}

export interface LiveMessage {
  seq: number
  role: 'user' | 'assistant'
  text: string
  lang: string
  speak: boolean
  mode: LiveMode
  pair: string
  createdAt: number
  transcript?: string
}

export interface LiveStateResponse {
  ok: boolean
  settings: LiveSettings
  seq: number
  count: number
  messages: LiveMessage[]
}

export interface LiveReplyResponse {
  ok: boolean
  mode: LiveMode
  pair: string
  transcript: string
  translation: string
  lang: string
  reply: LiveMessage
  user: LiveMessage
}

export interface MeetingSummary {
  id: string
  title: string
  status: string
  error: string
  durationSec: number
  summary: string
}

export interface StreamFinishResponse {
  ok: boolean
  discarded: boolean
  meetingId?: string
  status?: string
  durationSec?: number
  message?: string
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : typeof value === 'number' ? String(value) : ''
}

function asNumber(value: unknown, fallback = 0): number {
  const n = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(n) ? n : fallback
}

function asBool(value: unknown): boolean {
  return value === true
}

function parseLiveMessage(raw: unknown): LiveMessage | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const text = asString(r.text).trim()
  if (!text) return null
  return {
    seq: asNumber(r.seq, 0),
    role: r.role === 'assistant' ? 'assistant' : 'user',
    text,
    lang: asString(r.lang).trim() || 'ko',
    speak: asBool(r.speak),
    mode: r.mode === 'translate' ? 'translate' : 'chat',
    pair: asString(r.pair).trim() || 'ko-en',
    createdAt: asNumber(r.createdAt, 0),
    ...(asString(r.transcript).trim() ? { transcript: asString(r.transcript).trim() } : {}),
  }
}

export function parseLiveState(raw: unknown): LiveStateResponse {
  const r = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const s = r.settings && typeof r.settings === 'object' ? (r.settings as Record<string, unknown>) : {}
  const settings: LiveSettings = {
    mode: s.mode === 'translate' ? 'translate' : 'chat',
    pair: asString(s.pair).trim() || 'ko-en',
    pairLabel: asString(s.pairLabel).trim() || asString(s.pair).trim() || 'ko-en',
    ttsEnabled: asBool(s.ttsEnabled),
  }
  const messages: LiveMessage[] = []
  if (Array.isArray(r.messages)) {
    for (const item of r.messages) {
      const msg = parseLiveMessage(item)
      if (msg) messages.push(msg)
    }
  }
  return {
    ok: r.ok === true,
    settings,
    seq: asNumber(r.seq, 0),
    count: asNumber(r.count, messages.length),
    messages,
  }
}

export function parseLiveReply(raw: unknown): LiveReplyResponse {
  if (!raw || typeof raw !== 'object') throw new Error('서버 응답 형식이 잘못되었습니다.')
  const r = raw as Record<string, unknown>
  const reply = parseLiveMessage(r.reply)
  const user = parseLiveMessage(r.user)
  const translation = asString(r.translation).trim() || (reply && reply.mode === 'translate' ? reply.text : '')
  const transcript = asString(r.transcript).trim() || (user ? user.text : '')
  return {
    ok: r.ok === true,
    mode: r.mode === 'translate' ? 'translate' : 'chat',
    pair: asString(r.pair).trim() || 'ko-en',
    transcript,
    translation,
    lang: asString(r.lang).trim(),
    reply:
      reply ??
      ({
        seq: 0,
        role: 'assistant',
        text: translation,
        lang: asString(r.lang).trim() || 'ko',
        speak: true,
        mode: r.mode === 'translate' ? 'translate' : 'chat',
        pair: asString(r.pair).trim() || 'ko-en',
        createdAt: Date.now(),
      } as LiveMessage),
    user:
      user ??
      ({
        seq: 0,
        role: 'user',
        text: transcript,
        lang: '',
        speak: false,
        mode: r.mode === 'translate' ? 'translate' : 'chat',
        pair: asString(r.pair).trim() || 'ko-en',
        createdAt: Date.now(),
      } as LiveMessage),
  }
}

export function parseSettingsResponse(raw: unknown): LiveSettings {
  return parseLiveState({ ...(raw as Record<string, unknown>), messages: [] }).settings
}

export function parseStreamStart(raw: unknown): string {
  const r = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const id = asString(r.streamId).trim() || asString(r.meetingId).trim()
  if (!id) throw new Error('녹음 스트림을 시작하지 못했습니다.')
  return id
}

export function parseStreamFinish(raw: unknown): StreamFinishResponse {
  const r = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  return {
    ok: r.ok === true,
    discarded: r.discarded === true,
    meetingId: asString(r.meetingId).trim() || undefined,
    status: asString(r.status).trim() || undefined,
    durationSec: asNumber(r.durationSec, 0),
    message: asString(r.message).trim() || undefined,
  }
}

export function parseMeetingSummary(raw: unknown): MeetingSummary {
  const r = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const m = r.meeting && typeof r.meeting === 'object' ? (r.meeting as Record<string, unknown>) : {}
  return {
    id: asString(m.id).trim(),
    title: asString(m.title).trim(),
    status: asString(m.status).trim() || 'processing',
    error: asString(m.error).trim(),
    durationSec: asNumber(m.durationSec, 0),
    summary: asString(m.summary).trim(),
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

/** Dashboard URL for the current server + access key. */
export function dashboardUrl(serverUrl: string, accessKey: string): string {
  const base = (serverUrl || DEFAULT_SERVER_URL).trim().replace(/\/+$/, '')
  return `${base}/suite/?code=${encodeURIComponent((accessKey || DEFAULT_ACCESS_KEY).trim())}`
}
