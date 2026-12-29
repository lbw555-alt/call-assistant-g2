import type { AudioPayload } from './audio'
import {
  parseLiveReply,
  parseLiveState,
  parseMeetingSummary,
  parseSettingsResponse,
  parseStreamFinish,
  parseStreamStart,
  type LiveReplyResponse,
  type LiveSettings,
  type LiveStateResponse,
  type MeetingSummary,
  type StreamFinishResponse,
} from './protocol'

export class ApiError extends Error {
  status: number
  code?: string

  constructor(status: number, message: string, code?: string) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.code = code
  }
}

function linkAbort(external: AbortSignal | undefined, timeoutMs: number): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController()
  const onAbort = () => controller.abort(external?.reason ?? new Error('aborted'))
  if (external) {
    if (external.aborted) onAbort()
    else external.addEventListener('abort', onAbort, { once: true })
  }
  const timer = setTimeout(() => controller.abort(new Error('request_timeout')), timeoutMs)
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer)
      external?.removeEventListener('abort', onAbort)
    },
  }
}

export class SuiteClient {
  readonly baseUrl: string
  private readonly accessKey: string

  constructor(serverUrl: string, accessKey: string) {
    this.baseUrl = serverUrl.trim().replace(/\/+$/, '')
    this.accessKey = accessKey.trim()
  }

  private async request<T>(path: string, init: RequestInit = {}, timeoutMs = 20_000): Promise<T> {
    const { signal, cleanup } = linkAbort(init.signal ?? undefined, timeoutMs)
    try {
      const res = await fetch(`${this.baseUrl}${path}`, {
        ...init,
        headers: {
          ...(typeof init.body === 'string' || init.body === undefined ? { 'Content-Type': 'application/json' } : {}),
          'x-access-key': this.accessKey,
          ...(init.headers ?? {}),
        },
        signal,
      })
      const text = await res.text()
      let json: any = null
      try {
        json = text ? JSON.parse(text) : null
      } catch {
        json = null
      }
      if (!res.ok) {
        const code = json && typeof json.error === 'string' ? json.error : undefined
        const detail = json && typeof json.message === 'string' ? json.message : undefined
        throw new ApiError(res.status, detail || this.describeError(res.status, code), code)
      }
      if (json === null) throw new ApiError(res.status, '서버 응답을 해석할 수 없습니다.')
      return json as T
    } catch (err) {
      if (err instanceof ApiError) throw err
      if (init.signal?.aborted) throw err
      if ((err as Error)?.name === 'AbortError' || /request_timeout/.test(String((err as Error)?.message))) {
        throw new ApiError(0, '서버 응답 시간이 초과되었습니다.', 'timeout')
      }
      throw new ApiError(0, '서버에 연결할 수 없습니다.', 'network')
    } finally {
      cleanup()
    }
  }

  private describeError(status: number, code?: string): string {
    if (status === 401) return '액세스 키가 맞지 않습니다.'
    if (status === 413) return '전송할 데이터가 너무 큽니다.'
    if (status === 404) return '서버 주소가 올바르지 않습니다.'
    if (status === 503 && code === 'gemini_unavailable') return '서버에 GEMINI_API_KEY가 설정되지 않았습니다.'
    if (status >= 500) return '서버 내부 오류가 발생했습니다.'
    return code ? `요청 실패 (${code})` : `요청 실패 (HTTP ${status})`
  }

  async health(): Promise<{ ok: boolean; gemini?: boolean; meetings?: number }> {
    return this.request('/suite/health', { method: 'GET' }, 12_000)
  }

  /** GET /suite/live/state — recent Live messages and settings (mode, pair, TTS). */
  async getLiveState(limit = 20): Promise<LiveStateResponse> {
    const raw = await this.request<unknown>(`/suite/live/state?limit=${limit}`, { method: 'GET' }, 20_000)
    return parseLiveState(raw)
  }

  /** POST /suite/live/audio — one-shot audio question/translation (Gemini). */
  async askLiveAudio(payload: AudioPayload, mode: 'chat' | 'translate', pair = 'ko-en'): Promise<LiveReplyResponse> {
    const qs = new URLSearchParams({ mode, pair, source: 'glasses' })
    const raw = await this.request<unknown>(
      `/suite/live/audio?${qs.toString()}`,
      {
        method: 'POST',
        body: JSON.stringify({
          audioBase64: payload.audioBase64,
          mimeType: payload.mimeType,
          format: payload.format,
          sampleRate: payload.sampleRate,
          mode,
          pair,
          source: 'glasses',
        }),
      },
      90_000,
    )
    return parseLiveReply(raw)
  }

  /** POST /suite/live/tts — glasses long-press toggles the phone TTS flag. */
  async setTts(enabled?: boolean): Promise<LiveSettings> {
    const raw = await this.request<unknown>(
      '/suite/live/tts',
      { method: 'POST', body: JSON.stringify(enabled === undefined ? {} : { enabled }) },
      15_000,
    )
    return parseSettingsResponse(raw)
  }

  /** POST /suite/meetings/stream/start — create a meeting recording stream (PCM 16 kHz). */
  async streamStart(sampleRate = 16_000): Promise<string> {
    const raw = await this.request<unknown>(
      '/suite/meetings/stream/start',
      { method: 'POST', body: JSON.stringify({ format: 'pcm', mimeType: 'audio/pcm', sampleRate }) },
      25_000,
    )
    return parseStreamStart(raw)
  }

  /** POST /suite/meetings/stream/:id/chunk — append one 30 s PCM chunk. */
  async streamChunk(id: string, pcm: Uint8Array): Promise<void> {
    await this.request<unknown>(
      `/suite/meetings/stream/${encodeURIComponent(id)}/chunk`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'audio/pcm;rate=16000' },
        body: pcm as unknown as BodyInit,
      },
      30_000,
    )
  }

  /** POST /suite/meetings/stream/:id/finish — finalize with bookmarks and duration. */
  async streamFinish(id: string, body: { bookmarks: Array<{ sec: number; label?: string }>; durationSec: number }): Promise<StreamFinishResponse> {
    const raw = await this.request<unknown>(
      `/suite/meetings/stream/${encodeURIComponent(id)}/finish`,
      { method: 'POST', body: JSON.stringify(body) },
      30_000,
    )
    return parseStreamFinish(raw)
  }

  /** POST /suite/meetings/stream/:id/cancel — discard a stream (< 5 s or aborted). */
  async streamCancel(id: string): Promise<void> {
    await this.request<unknown>(
      `/suite/meetings/stream/${encodeURIComponent(id)}/cancel`,
      { method: 'POST', body: '{}' },
      15_000,
    )
  }

  /** GET /suite/meetings/:id — poll the AI meeting report status/summary. */
  async getMeeting(id: string): Promise<MeetingSummary> {
    const raw = await this.request<unknown>(`/suite/meetings/${encodeURIComponent(id)}`, { method: 'GET' }, 20_000)
    return parseMeetingSummary(raw)
  }
}
