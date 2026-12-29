/**
 * Audio helpers. Even Hub microphones (glasses and phone) deliver PCM 16 kHz,
 * signed 16-bit little-endian, mono. Live questions are wrapped in a WAV
 * header; meeting recordings are streamed to the server as raw PCM chunks
 * (30 s each) and the server wraps the whole recording into one WAV file.
 */

export const PCM_SAMPLE_RATE = 16_000
export const PCM_BYTES_PER_SECOND = PCM_SAMPLE_RATE * 2
export const MAX_LIVE_SECONDS = 30
export const MAX_LIVE_BYTES = MAX_LIVE_SECONDS * PCM_BYTES_PER_SECOND
export const MIN_LIVE_BYTES = Math.floor(PCM_BYTES_PER_SECOND * 0.2) // 0.2 s
export const MEETING_CHUNK_SECONDS = 30
export const MEETING_CHUNK_BYTES = MEETING_CHUNK_SECONDS * PCM_BYTES_PER_SECOND
export const MIN_MEETING_SECONDS = 5

export function concatBytes(chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, c) => sum + c.length, 0)
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.length
  }
  return out
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  const step = 0x8000
  for (let i = 0; i < bytes.length; i += step) {
    const slice = bytes.subarray(i, Math.min(i + step, bytes.length))
    binary += String.fromCharCode.apply(null, Array.from(slice) as unknown as number[])
  }
  return btoa(binary)
}

/** Wrap 16-bit PCM in a minimal RIFF/WAVE container. */
export function pcmToWav(pcm: Uint8Array, sampleRate: number = PCM_SAMPLE_RATE, channels = 1, bitsPerSample = 16): Uint8Array {
  const blockAlign = (channels * bitsPerSample) / 8
  const byteRate = sampleRate * blockAlign
  const out = new Uint8Array(44 + pcm.length)
  const view = new DataView(out.buffer)
  const writeAscii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i += 1) out[offset + i] = text.charCodeAt(i)
  }
  writeAscii(0, 'RIFF')
  view.setUint32(4, 36 + pcm.length, true)
  writeAscii(8, 'WAVE')
  writeAscii(12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true) // PCM
  view.setUint16(22, channels, true)
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, byteRate, true)
  view.setUint16(32, blockAlign, true)
  view.setUint16(34, bitsPerSample, true)
  writeAscii(36, 'data')
  view.setUint32(40, pcm.length, true)
  out.set(pcm, 44)
  return out
}

export interface AudioPayload {
  audioBase64: string
  mimeType: string
  format: string
  sampleRate: number
  byteLength: number
}

/** Encode recorded PCM chunks as a WAV payload for POST /suite/live/audio. */
export function encodePcmRecording(chunks: Uint8Array[], sampleRate: number = PCM_SAMPLE_RATE): AudioPayload {
  const pcm = concatBytes(chunks)
  const wav = pcmToWav(pcm, sampleRate)
  return {
    audioBase64: bytesToBase64(wav),
    mimeType: 'audio/wav',
    format: 'wav',
    sampleRate,
    byteLength: wav.length,
  }
}

/** Seconds represented by a raw PCM byte count (16 kHz mono 16-bit). */
export function pcmSeconds(bytes: number, sampleRate: number = PCM_SAMPLE_RATE): number {
  return bytes / (sampleRate * 2)
}
