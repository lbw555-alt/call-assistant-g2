import { AudioInputSource, type EvenAppBridge } from '@evenrealities/even_hub_sdk'
import { MAX_RECORDING_BYTES, encodeContainerAudio, encodePcmRecording, type AudioPayload } from '../lib/audio'

export interface VoiceRecorderState {
  recording: boolean
  error?: string
}

export interface PhoneVoiceRecorderOptions {
  bridge: EvenAppBridge | null
  onState?: (state: VoiceRecorderState) => void
}

/**
 * Phone-side voice question recorder used by the settings page.
 *
 * In the Even app it opens the phone microphone through the bridge
 * (`audioControl(true, AudioInputSource.Phone)`) and collects PCM 16 kHz
 * chunks from `audioEvent`s. In a plain browser preview (vite dev) it falls
 * back to getUserMedia + MediaRecorder (WebM).
 */
export class PhoneVoiceRecorder {
  private readonly bridge: EvenAppBridge | null
  private readonly onState?: (state: VoiceRecorderState) => void

  private unsubscribe: (() => void) | null = null
  private chunks: Uint8Array[] = []
  private bytes = 0
  private recording = false
  private viaBridge = false

  private mediaRecorder: MediaRecorder | null = null
  private mediaStream: MediaStream | null = null
  private mediaChunks: Blob[] = []
  private mediaMimeType = 'audio/webm'

  constructor(options: PhoneVoiceRecorderOptions) {
    this.bridge = options.bridge
    this.onState = options.onState
  }

  get isRecording(): boolean {
    return this.recording
  }

  async start(): Promise<boolean> {
    if (this.recording) return true
    this.chunks = []
    this.bytes = 0

    if (this.bridge) {
      try {
        const ok = await this.bridge.audioControl(true, AudioInputSource.Phone)
        if (ok) {
          this.viaBridge = true
          this.unsubscribe = this.bridge.onEvenHubEvent((event) => {
            const pcm = event.audioEvent?.audioPcm
            if (!pcm || pcm.length === 0) return
            if (this.bytes >= MAX_RECORDING_BYTES) return
            const copy = new Uint8Array(pcm.length)
            copy.set(pcm)
            this.chunks.push(copy)
            this.bytes += copy.length
          })
          this.recording = true
          this.onState?.({ recording: true })
          return true
        }
      } catch {
        /* fall back to the browser microphone */
      }
    }

    if (
      typeof navigator !== 'undefined' &&
      typeof navigator.mediaDevices?.getUserMedia === 'function' &&
      typeof MediaRecorder !== 'undefined'
    ) {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
        this.mediaStream = stream
        this.mediaChunks = []
        const recorder = new MediaRecorder(stream)
        this.mediaRecorder = recorder
        this.mediaMimeType = recorder.mimeType || 'audio/webm'
        recorder.ondataavailable = (event) => {
          if (event.data && event.data.size > 0) this.mediaChunks.push(event.data)
        }
        recorder.start()
        this.viaBridge = false
        this.recording = true
        this.onState?.({ recording: true })
        return true
      } catch {
        /* reported below */
      }
    }

    this.onState?.({ recording: false, error: '마이크를 열 수 없습니다. 브라우저 마이크 권한을 확인하세요.' })
    return false
  }

  async stop(): Promise<AudioPayload | null> {
    if (!this.recording) return null
    this.recording = false

    if (this.viaBridge) {
      this.viaBridge = false
      if (this.unsubscribe) {
        this.unsubscribe()
        this.unsubscribe = null
      }
      try {
        await this.bridge?.audioControl(false)
      } catch {
        /* ignore */
      }
      this.onState?.({ recording: false })
      if (this.chunks.length === 0) return null
      const payload = encodePcmRecording(this.chunks)
      this.chunks = []
      this.bytes = 0
      return payload
    }

    const recorder = this.mediaRecorder
    this.mediaRecorder = null
    if (!recorder) {
      this.onState?.({ recording: false })
      return null
    }
    const blob = await new Promise<Blob | null>((resolve) => {
      recorder.onstop = () => {
        const merged = this.mediaChunks.length > 0 ? new Blob(this.mediaChunks, { type: this.mediaMimeType }) : null
        resolve(merged)
      }
      try {
        recorder.stop()
      } catch {
        resolve(null)
      }
    })
    this.mediaStream?.getTracks().forEach((track) => track.stop())
    this.mediaStream = null
    this.mediaChunks = []
    this.onState?.({ recording: false })
    if (!blob || blob.size === 0) return null
    const bytes = new Uint8Array(await blob.arrayBuffer())
    return encodeContainerAudio(bytes, (this.mediaMimeType || 'audio/webm').split(';')[0])
  }

  /** Cancel without producing a payload (e.g. page unload). */
  async cancel(): Promise<void> {
    if (!this.recording) return
    await this.stop()
  }
}
