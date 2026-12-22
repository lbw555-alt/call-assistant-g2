import { describe, expect, it } from 'vitest'
import {
  MAX_RECORDING_BYTES,
  MIN_RECORDING_BYTES,
  PCM_SAMPLE_RATE,
  bytesToBase64,
  concatBytes,
  encodeContainerAudio,
  encodePcmRecording,
  pcmToWav,
} from './audio'

describe('pcmToWav', () => {
  it('writes a 16 kHz mono 16-bit RIFF/WAVE header', () => {
    const pcm = new Uint8Array(3200).fill(1)
    const wav = pcmToWav(pcm, PCM_SAMPLE_RATE)
    expect(wav.length).toBe(44 + pcm.length)
    const view = new DataView(wav.buffer)
    expect(String.fromCharCode(...wav.subarray(0, 4))).toBe('RIFF')
    expect(view.getUint32(4, true)).toBe(36 + pcm.length)
    expect(String.fromCharCode(...wav.subarray(8, 12))).toBe('WAVE')
    expect(view.getUint16(20, true)).toBe(1)
    expect(view.getUint16(22, true)).toBe(1)
    expect(view.getUint32(24, true)).toBe(16_000)
    expect(view.getUint32(28, true)).toBe(32_000)
    expect(view.getUint16(32, true)).toBe(2)
    expect(view.getUint16(34, true)).toBe(16)
    expect(String.fromCharCode(...wav.subarray(36, 40))).toBe('data')
    expect(view.getUint32(40, true)).toBe(pcm.length)
    expect(wav[44]).toBe(1)
  })
})

describe('base64 and chunk helpers', () => {
  it('bytesToBase64 matches Buffer base64', () => {
    const bytes = new Uint8Array([0, 1, 2, 250, 251, 252, 253, 254, 255])
    expect(bytesToBase64(bytes)).toBe(Buffer.from(bytes).toString('base64'))
  })

  it('concatBytes joins chunks in order', () => {
    expect(Array.from(concatBytes([new Uint8Array([1, 2]), new Uint8Array([3]), new Uint8Array([4, 5])]))).toEqual([1, 2, 3, 4, 5])
  })
})

describe('encodePcmRecording', () => {
  it('returns a WAV payload for POST /ask-audio', () => {
    const payload = encodePcmRecording([new Uint8Array(1000).fill(2), new Uint8Array(1000).fill(3)])
    expect(payload.mimeType).toBe('audio/wav')
    expect(payload.format).toBe('wav')
    expect(payload.sampleRate).toBe(16_000)
    expect(payload.byteLength).toBe(44 + 2000)
    const decoded = Buffer.from(payload.audioBase64, 'base64')
    expect(decoded.subarray(0, 4).toString('ascii')).toBe('RIFF')
    expect(decoded.length).toBe(44 + 2000)
  })

  it('encodes container audio (browser MediaRecorder webm) as-is', () => {
    const payload = encodeContainerAudio(new Uint8Array([0x1a, 0x45, 0xdf, 0xa3]), 'audio/webm')
    expect(payload.mimeType).toBe('audio/webm')
    expect(payload.format).toBe('webm')
    expect(Buffer.from(payload.audioBase64, 'base64')[0]).toBe(0x1a)
  })

  it('exposes the 30 s recording limits', () => {
    expect(MAX_RECORDING_BYTES).toBe(30 * 16_000 * 2)
    expect(MIN_RECORDING_BYTES).toBe(Math.floor(16_000 * 2 * 0.2))
  })
})
