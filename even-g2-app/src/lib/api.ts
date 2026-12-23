import type { AskResponse, CallsResponse, HealthResponse } from './protocol'
import { parseAskResponse, parseCallsResponse } from './protocol'
import type { AudioPayload } from './audio'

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

export class CallAssistantClient {
  readonly baseUrl: string
  private readonly accessKey: string

  constructor(serverUrl: string, accessKey: string) {
    this.baseUrl = serverUrl.trim().replace(/\/+$/, '')
    this.accessKey = accessKey.trim()
  }

  private async request<T>(path: string, init: RequestInit = {}, timeoutMs = 15_000): Promise<T> {
    const { signal, cleanup } = linkAbort(init.signal ?? undefined, timeoutMs)
    try {
      const res = await fetch(`${this.baseUrl}${path}`, {
        ...init,
        headers: {
          'Content-Type': 'application/json',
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
        throw new ApiError(res.status, this.describeError(res.status, code), code)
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
    if (status >= 500) return '서버 내부 오류가 발생했습니다.'
    return code ? `요청 실패 (${code})` : `요청 실패 (HTTP ${status})`
  }

  async health(): Promise<HealthResponse> {
    return this.request<HealthResponse>('/health', { method: 'GET' }, 10_000)
  }

  async getCalls(): Promise<CallsResponse> {
    // The glasses only show the latest calls; the full store (1,000+ records,
    // several MB) made the app slow or time out on the free Render server.
    // Voice/text questions still search the whole store server-side.
    const raw = await this.request<unknown>('/calls?limit=100', { method: 'GET' }, 20_000)
    const parsed = parseCallsResponse(raw)
    return { ok: true, ...parsed }
  }

  async ask(question: string): Promise<AskResponse> {
    const raw = await this.request<unknown>(
      '/ask',
      { method: 'POST', body: JSON.stringify({ question }) },
      60_000,
    )
    return parseAskResponse(raw)
  }

  async askAudio(payload: AudioPayload): Promise<AskResponse> {
    const raw = await this.request<unknown>(
      '/ask-audio',
      {
        method: 'POST',
        body: JSON.stringify({
          audioBase64: payload.audioBase64,
          mimeType: payload.mimeType,
          format: payload.format,
          sampleRate: payload.sampleRate,
        }),
      },
      150_000,
    )
    return parseAskResponse(raw)
  }
}
